/**
 * One EventSource for the whole app. Views subscribe to LiveEvents and patch or
 * refetch what they show. If the stream drops we reconnect with backoff and tell
 * subscribers to resync, since events were missed while it was down.
 */
import type { LiveEvent } from '../types';
import { auth } from '../api/auth';
import { buildUrl } from '../api/client';

export type LiveStatus = 'connecting' | 'open' | 'offline';

type EventListener = (event: LiveEvent) => void;
type Listener = () => void;

const MAX_BACKOFF_MS = 30_000;
/** A tab hidden for this long gives up its stream; browsers allow only ~6 per host across all tabs. */
const HIDDEN_GRACE_MS = 60_000;

class LiveStore {
  private source: EventSource | null = null;
  private readonly eventListeners = new Set<EventListener>();
  private readonly statusListeners = new Set<Listener>();
  private readonly resyncListeners = new Set<Listener>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private everOpened = false;
  private started = false;
  private lastKey = '';
  private status: LiveStatus = 'connecting';

  /** Idempotent; called once from the app root. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.lastKey = auth.getKey();
    auth.subscribe(() => {
      const key = auth.getKey();
      if (key !== this.lastKey) {
        this.lastKey = key;
        this.reconnectNow();
      }
    });
    window.addEventListener('online', () => this.reconnectNow());
    // A page kept in the back/forward cache would otherwise hold its stream
    // open, and a handful of those exhaust the browser's connections per host.
    window.addEventListener('pagehide', () => this.disconnect());
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) this.reconnectNow();
    });
    document.addEventListener('visibilitychange', () => {
      clearTimeout(this.hiddenTimer);
      if (document.hidden) {
        this.hiddenTimer = setTimeout(() => {
          this.disconnect();
          this.setStatus('connecting');
        }, HIDDEN_GRACE_MS);
      } else if (!this.source) {
        // Coming back: reconnect, which also tells views to resync.
        this.reconnectNow();
      }
    });
    this.connect();
  }

  getStatus = (): LiveStatus => this.status;

  subscribe(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  subscribeStatus = (listener: Listener): (() => void) => {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  };

  /** Fires when the stream comes back after a drop: anything on screen may be stale. */
  onResync(listener: Listener): () => void {
    this.resyncListeners.add(listener);
    return () => {
      this.resyncListeners.delete(listener);
    };
  }

  private setStatus(status: LiveStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const l of this.statusListeners) l();
  }

  private disconnect(): void {
    clearTimeout(this.retryTimer);
    this.source?.close();
    this.source = null;
  }

  private reconnectNow(): void {
    if (!this.started) return;
    this.disconnect();
    this.attempts = 0;
    this.connect();
  }

  private connect(): void {
    if (typeof EventSource === 'undefined') {
      this.setStatus('offline');
      return;
    }
    let source: EventSource;
    try {
      source = new EventSource(buildUrl('/app/events', { token: auth.getKey() }));
    } catch {
      this.setStatus('offline');
      return;
    }
    this.source = source;

    source.onopen = () => {
      if (this.source !== source) return;
      this.attempts = 0;
      this.setStatus('open');
      if (this.everOpened) for (const l of this.resyncListeners) l();
      this.everOpened = true;
    };

    source.onmessage = (message) => {
      let event: LiveEvent | undefined;
      try {
        event = JSON.parse(String(message.data)) as LiveEvent;
      } catch {
        return;
      }
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') return;
      for (const l of this.eventListeners) {
        try {
          l(event);
        } catch (e) {
          console.error('live event listener failed', e);
        }
      }
    };

    source.onerror = () => {
      if (this.source !== source) return;
      // Take over from the browser's own retry so backoff and status are predictable.
      source.close();
      this.source = null;
      this.attempts += 1;
      this.setStatus(this.attempts > 2 ? 'offline' : 'connecting');
      const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(this.attempts - 1, 5));
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => this.connect(), delay);
    };
  }
}

export const live = new LiveStore();
