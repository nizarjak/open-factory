import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

/** Returns a stable function that runs `fn` once, `ms` after the last call. */
export function useDebouncedCallback(fn: () => void, ms: number): () => void {
  const fnRef = useRef(fn);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    fnRef.current = fn;
  });
  useEffect(() => () => clearTimeout(timer.current), []);
  return useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => fnRef.current(), ms);
  }, [ms]);
}

// A single shared clock so every relative time on screen ticks together.
const TICK_MS = 15_000;
let now = Date.now();
const tickListeners = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | undefined;

function subscribeNow(listener: () => void): () => void {
  tickListeners.add(listener);
  if (tickTimer === undefined) {
    now = Date.now();
    tickTimer = setInterval(() => {
      now = Date.now();
      for (const l of tickListeners) l();
    }, TICK_MS);
  }
  return () => {
    tickListeners.delete(listener);
    if (tickListeners.size === 0) {
      clearInterval(tickTimer);
      tickTimer = undefined;
    }
  };
}

/** Current time, refreshed every 15s. */
export function useNow(): number {
  return useSyncExternalStore(subscribeNow, () => now);
}

/** A faster clock (1s) for live durations; only ticks while `active`. */
export function useTicker(active: boolean): number {
  const ref = useRef(Date.now());
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!active) return () => {};
      const t = setInterval(() => {
        ref.current = Date.now();
        listener();
      }, 1000);
      return () => clearInterval(t);
    },
    [active],
  );
  return useSyncExternalStore(subscribe, () => ref.current);
}

/** Sets the document title. Pass `null` to leave it to a nested component. */
export function useTitle(title: string | undefined | null): void {
  useEffect(() => {
    if (title === null) return;
    document.title = title ? `${title} · Factories` : 'Factories';
  }, [title]);
}

/** Calls `handler` when Escape is pressed. */
export function useEscape(handler: () => void, enabled = true): void {
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') ref.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled]);
}
