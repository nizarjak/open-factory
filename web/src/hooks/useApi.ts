/**
 * Minimal data-fetching hook: one request per `key`, aborts stale requests,
 * keeps data while refreshing, refetches on window focus, on SSE reconnect, and
 * on a light poll whenever the live stream is not connected.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../api/auth';
import { toApiError, type ApiError } from '../api/client';
import { live } from '../live/store';

export interface QueryState<T> {
  data: T | undefined;
  error: ApiError | undefined;
  /** No data yet and a request is in flight. */
  loading: boolean;
  /** Data is on screen and a newer copy is being fetched. */
  refreshing: boolean;
  /** The data on screen belongs to the previous key (see `keepPrevious`); dim it. */
  stale: boolean;
  refetch: () => void;
  /** Patch the cached data in place (used for live updates). No-op before the first load. */
  setData: (update: (prev: T) => T) => void;
}

export interface UseApiOptions {
  /** Poll at this interval even while the live stream is connected. */
  pollMs?: number;
  /** Keep showing the previous key's data while the new key loads (filters, ranges). */
  keepPrevious?: boolean;
}

interface Slot<T> {
  /** Key of the latest request. */
  key: string | null;
  data?: T;
  /** Key the data was fetched for (differs from `key` while a new key loads). */
  dataKey?: string | null;
  error?: ApiError;
  pending: boolean;
}

const FALLBACK_POLL_MS = 20_000;
const FOCUS_STALE_MS = 4_000;

export function useApi<T>(
  key: string | null,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options: UseApiOptions = {},
): QueryState<T> {
  const { epoch } = useAuth();
  const [slot, setSlot] = useState<Slot<T>>({ key, pending: key !== null });

  const fetcherRef = useRef(fetcher);
  const keyRef = useRef(key);
  useEffect(() => {
    fetcherRef.current = fetcher;
    keyRef.current = key;
  });

  const seq = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const lastSettledAt = useRef(0);

  const run = useCallback((forKey: string | null) => {
    if (forKey === null) return;
    controller.current?.abort();
    const ctrl = new AbortController();
    controller.current = ctrl;
    const id = ++seq.current;
    setSlot((s) =>
      s.key === forKey ? { ...s, pending: true } : { key: forKey, data: s.data, dataKey: s.dataKey, pending: true },
    );
    fetcherRef.current(ctrl.signal).then(
      (data) => {
        if (id !== seq.current) return;
        lastSettledAt.current = Date.now();
        setSlot({ key: forKey, data, dataKey: forKey, pending: false });
      },
      (e: unknown) => {
        if (id !== seq.current || ctrl.signal.aborted) return;
        lastSettledAt.current = Date.now();
        setSlot((s) => ({ key: forKey, data: s.data, dataKey: s.dataKey, error: toApiError(e), pending: false }));
      },
    );
  }, []);

  // Fetch when the key (or the API key) changes. The fetcher closes over the
  // inputs that make up `key`, so sync the ref before running.
  useEffect(() => {
    fetcherRef.current = fetcher;
    keyRef.current = key;
    if (key === null) {
      controller.current?.abort();
      seq.current += 1;
      setSlot({ key: null, pending: false });
      return;
    }
    run(key);
    return () => {
      controller.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, epoch, run]);

  const refetch = useCallback(() => run(keyRef.current), [run]);

  // Refetch on focus / tab visible, on SSE reconnect, and by polling when SSE is down.
  const pollMs = options.pollMs;
  useEffect(() => {
    const onFocus = () => {
      if (document.hidden) return;
      if (Date.now() - lastSettledAt.current > FOCUS_STALE_MS) run(keyRef.current);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    const offResync = live.onResync(() => run(keyRef.current));
    const timer = setInterval(() => {
      if (document.hidden) return;
      if (pollMs === undefined && live.getStatus() === 'open') return;
      run(keyRef.current);
    }, pollMs ?? FALLBACK_POLL_MS);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
      offResync();
      clearInterval(timer);
    };
  }, [run, pollMs]);

  const setData = useCallback((update: (prev: T) => T) => {
    setSlot((s) => (s.data === undefined ? s : { ...s, data: update(s.data) }));
  }, []);

  const sameKey = slot.key === key;
  const fresh = sameKey && slot.dataKey === key;
  const data = fresh || options.keepPrevious ? slot.data : undefined;
  const error = sameKey ? slot.error : undefined;
  const pending = key !== null && (!sameKey || slot.pending);

  return {
    data: key === null ? undefined : data,
    error,
    loading: pending && data === undefined,
    refreshing: pending && data !== undefined,
    stale: key !== null && !fresh && data !== undefined,
    refetch,
    setData,
  };
}
