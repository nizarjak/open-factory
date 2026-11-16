/** Resolves `/f/:uid` to a factory and hands it to the nested page. */
import { Link, Outlet, useOutletContext, useParams } from 'react-router-dom';
import type { FactoryView } from '../types';
import { EmptyState, ErrorState, Loading, Page } from '../components/ui';
import { useFactories } from '../state/factories';

export function FactoryLayout() {
  const { uid } = useParams();
  const { byUid, loading, error, refetch } = useFactories();
  const factory = byUid(uid);

  if (!factory) {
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
  // Keyed so page state (tabs, drafts) never leaks from one factory to another.
  return <Outlet key={factory.uid} context={factory} />;
}

/** The factory of the current `/f/:uid/...` route. */
export function useFactory(): FactoryView {
  return useOutletContext<FactoryView>();
}
