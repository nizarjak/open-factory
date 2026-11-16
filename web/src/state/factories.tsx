/** The list of factories, loaded once and shared by the sidebar and every factory page. */
import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import type { FactoryView } from '../types';
import { api } from '../api/api';
import type { ApiError } from '../api/client';
import { useDebouncedCallback } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useLiveEvent } from '../live/hooks';

export interface FactoriesValue {
  factories: FactoryView[];
  loading: boolean;
  error: ApiError | undefined;
  refetch: () => void;
  byUid: (uid: string | undefined) => FactoryView | undefined;
  /** Display name for a factory uid; falls back to the uid itself. */
  nameOf: (uid: string | undefined) => string;
  /** Replace one factory with a fresher copy (after reload or save). */
  upsert: (factory: FactoryView) => void;
}

const FactoriesContext = createContext<FactoriesValue | null>(null);

/** Fill in arrays the server might omit so pages can iterate without guards. */
function normalize(f: FactoryView): FactoryView {
  return {
    ...f,
    diagnostics: f.diagnostics ?? [],
    repositories: f.repositories ?? [],
    agents: f.agents ?? [],
    automations: f.automations ?? [],
    runners: f.runners ?? [],
    scorers: f.scorers ?? [],
    webhooks: f.webhooks ?? [],
    benchmarks: f.benchmarks ?? [],
    skills: f.skills ?? [],
    integrations: f.integrations ?? [],
  };
}

export function FactoriesProvider({ children }: { children: ReactNode }) {
  const query = useApi('factories', async (signal) => {
    const res = await api.factories(undefined, signal);
    return (res?.factories ?? []).map(normalize);
  });
  const refetchSoon = useDebouncedCallback(query.refetch, 300);
  useLiveEvent((event) => {
    if (event.type === 'factory') refetchSoon();
  });

  const { data, loading, error, refetch, setData } = query;
  const upsert = useCallback(
    (factory: FactoryView) => {
      const fresh = normalize(factory);
      setData((list) => (list.some((f) => f.uid === fresh.uid) ? list.map((f) => (f.uid === fresh.uid ? fresh : f)) : [...list, fresh]));
    },
    [setData],
  );

  const value = useMemo<FactoriesValue>(() => {
    const factories = data ?? [];
    const map = new Map(factories.map((f) => [f.uid, f]));
    return {
      factories,
      loading,
      error,
      refetch,
      upsert,
      byUid: (uid) => (uid ? map.get(uid) : undefined),
      nameOf: (uid) => (uid ? (map.get(uid)?.name ?? uid) : ''),
    };
  }, [data, loading, error, refetch, upsert]);

  return <FactoriesContext.Provider value={value}>{children}</FactoriesContext.Provider>;
}

export function useFactories(): FactoriesValue {
  const value = useContext(FactoriesContext);
  if (!value) throw new Error('useFactories must be used inside <FactoriesProvider>');
  return value;
}

export function factoryHasProblems(f: FactoryView): boolean {
  return !f.valid || f.diagnostics.some((d) => d.severity === 'error');
}
