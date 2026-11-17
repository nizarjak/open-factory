/** Resolves `/f/:uid` to a factory, loads its definition, and hands both to the nested page. */
import { useCallback, useMemo } from 'react';
import { Link, Outlet, useOutletContext, useParams } from 'react-router-dom';
import type { Factory, FactoryDefinitionView } from '../types';
import { api } from '../api/api';
import { EmptyState, ErrorState, Loading, Page } from '../components/ui';
import { useDebouncedCallback } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useLiveEvent } from '../live/hooks';
import { useFactories } from '../state/factories';

interface FactoryContext {
  definition: FactoryDefinitionView;
  /** Put a fresher definition on screen (the response of a save, reload or restore). */
  setDefinition: (view: FactoryDefinitionView) => void;
  refetchDefinition: () => void;
}

/** Fill in lists the server might omit so pages can iterate without guards. */
function normalize(d: FactoryDefinitionView): FactoryDefinitionView {
  return {
    ...d,
    diagnostics: d.diagnostics ?? [],
    agents: d.agents ?? [],
    automations: d.automations ?? [],
    runners: d.runners ?? [],
    webhooks: d.webhooks ?? [],
    skills: d.skills ?? [],
    routers: d.routers ?? [],
    repositories: d.repositories ?? [],
  };
}

export function FactoryLayout() {
  const { uid } = useParams();
  const { byUid, loading, error, refetch, upsert } = useFactories();
  const listed = byUid(uid);

  const query = useApi(listed ? `definition:${listed.uid}` : null, async (signal) => normalize(await api.definition(listed?.uid ?? '', signal)));
  const refetchSoon = useDebouncedCallback(query.refetch, 300);
  useLiveEvent((event) => {
    if (event.type === 'factory' && event.uid === listed?.uid) refetchSoon();
  });

  const { setData, refetch: refetchDefinition } = query;
  const setDefinition = useCallback(
    (view: FactoryDefinitionView) => {
      const fresh = normalize(view);
      setData(() => fresh);
      upsert(fresh.factory);
    },
    [setData, upsert],
  );
  const context = useMemo<FactoryContext | undefined>(
    () => (query.data ? { definition: query.data, setDefinition, refetchDefinition } : undefined),
    [query.data, setDefinition, refetchDefinition],
  );

  if (!listed) {
    return (
      <Page>
        {loading ? (
          <Loading label="Loading factory" />
        ) : error ? (
          <ErrorState error={error} onRetry={refetch} title="Could not load factories" />
        ) : (
          <EmptyState
            icon="factory"
            title="This factory is not loaded"
            action={
              <Link to="/" className="btn btn--sm">
                Go to Home
              </Link>
            }
          >
            No factory with id <code>{uid}</code> is known to this server. Start it with <code>wf dev --definition &lt;dir&gt;</code>.
          </EmptyState>
        )}
      </Page>
    );
  }
  if (!context) {
    return <Page>{query.error ? <ErrorState error={query.error} onRetry={query.refetch} title="Could not load the factory's definition" /> : <Loading label="Loading factory" />}</Page>;
  }
  // Keyed so page state (tabs, drafts) never leaks from one factory to another.
  return <Outlet key={listed.uid} context={context} />;
}

/** The factory of the current `/f/:uid/...` route. */
export function useFactory(): Factory {
  return useOutletContext<FactoryContext>().definition.factory;
}

/** Its definition: agents, automations, runners, webhooks, skills, diagnostics. */
export function useDefinition(): FactoryDefinitionView {
  return useOutletContext<FactoryContext>().definition;
}

export function useDefinitionControls(): Pick<FactoryContext, 'setDefinition' | 'refetchDefinition'> {
  const { setDefinition, refetchDefinition } = useOutletContext<FactoryContext>();
  return { setDefinition, refetchDefinition };
}
