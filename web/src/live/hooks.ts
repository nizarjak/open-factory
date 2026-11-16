import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { LiveEvent } from '../types';
import { live, type LiveStatus } from './store';

/** Runs `handler` for every LiveEvent while the component is mounted. */
export function useLiveEvent(handler: (event: LiveEvent) => void): void {
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => live.subscribe((event) => ref.current(event)), []);
}

export function useLiveStatus(): LiveStatus {
  return useSyncExternalStore(live.subscribeStatus, live.getStatus);
}
