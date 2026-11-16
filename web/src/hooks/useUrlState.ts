import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';

export type UrlChanges = Record<string, string | null | undefined>;

/** Search params as view state. Empty values are removed so URLs stay short. */
export function useUrlState(): [URLSearchParams, (changes: UrlChanges, options?: { push?: boolean }) => void] {
  const [params, setParams] = useSearchParams();
  const update = useCallback(
    (changes: UrlChanges, options?: { push?: boolean }) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(changes)) {
            if (v) next.set(k, v);
            else next.delete(k);
          }
          return next;
        },
        { replace: !options?.push },
      );
    },
    [setParams],
  );
  return [params, update];
}
