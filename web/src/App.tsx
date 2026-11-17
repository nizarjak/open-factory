import { createBrowserRouter, createRoutesFromElements, Link, Outlet, Route, RouterProvider, useRouteError } from 'react-router-dom';
import { Layout } from './components/Layout';
import { EmptyState, Loading, Page } from './components/ui';
import { FactoryDashboardPage } from './pages/FactoryDashboardPage';
import { FactoryLayout } from './pages/FactoryLayout';
import { HomePage } from './pages/HomePage';
import { InboxPage } from './pages/InboxPage';
import { NewRequestPage } from './pages/NewRequestPage';
import { RunDetailPage } from './pages/RunDetailPage';
import { RunsPage } from './pages/RunsPage';
import { TaskPage, WorkItemRedirect, WorkItemsRedirect } from './pages/TaskPage';
import { TasksPage } from './pages/TasksPage';
import { FactoriesProvider } from './state/factories';

function NotFound() {
  return (
    <Page>
      <EmptyState
        icon="info"
        title="There is nothing at this address"
        action={
          <Link to="/" className="btn btn--sm">
            Go to Home
          </Link>
        }
      >
        The link may be old, or the page may have moved.
      </EmptyState>
    </Page>
  );
}

/** Last line of defense: a render error in a page should not blank the whole console. */
function RouteError() {
  const error = useRouteError();
  const message = error instanceof Error ? error.message : String(error);
  return (
    <Page>
      <div className="state state--error" role="alert">
        <div className="state__title">This page hit an unexpected error</div>
        <p className="state__text">{message}</p>
        <button type="button" className="btn btn--sm" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    </Page>
  );
}

/** Shown for a moment when the first page opened is one that loads on demand. */
function StartingUp() {
  return (
    <Page>
      <Loading />
    </Page>
  );
}

function Root() {
  return (
    <FactoriesProvider>
      <Layout />
    </FactoriesProvider>
  );
}

const router = createBrowserRouter(
  createRoutesFromElements(
    <Route element={<Root />} errorElement={<RouteError />} hydrateFallbackElement={<StartingUp />}>
      <Route element={<Outlet />} errorElement={<RouteError />}>
        <Route index element={<HomePage />} />
        <Route path="new" element={<NewRequestPage />} />
        <Route path="tasks/:uid" element={<TaskPage />} />
        <Route path="work/:id" element={<WorkItemRedirect />} />
        <Route path="runs" element={<RunsPage />} />
        <Route path="runs/:id" element={<RunDetailPage />} />
        <Route path="inbox" element={<InboxPage />} />
        {/* Team administration loads on demand. */}
        <Route path="secrets" lazy={async () => ({ Component: (await import('./pages/SecretsPage')).SecretsPage })} />
        <Route path="users" lazy={async () => ({ Component: (await import('./pages/UsersPage')).UsersPage })} />
        <Route path="policy" lazy={async () => ({ Component: (await import('./pages/PolicyPage')).PolicyPage })} />
        <Route path="audit" lazy={async () => ({ Component: (await import('./pages/AuditPage')).AuditPage })} />
        <Route path="f/:uid" element={<FactoryLayout />}>
          <Route index element={<FactoryDashboardPage />} />
          <Route path="tasks" element={<TasksPage />} />
          <Route path="work" element={<WorkItemsRedirect />} />
          {/* The configuration pages load on demand; the inbox, runs and dashboard ship in the first chunk. */}
          <Route path="agents" lazy={async () => ({ Component: (await import('./pages/AgentsPage')).AgentsPage })} />
          <Route path="automations" lazy={async () => ({ Component: (await import('./pages/AutomationsPage')).AutomationsPage })} />
          <Route path="scorers" lazy={async () => ({ Component: (await import('./pages/ScorersPage')).ScorersPage })} />
          <Route path="benchmarks" lazy={async () => ({ Component: (await import('./pages/BenchmarksPage')).BenchmarksPage })} />
          <Route path="self-improvement" lazy={async () => ({ Component: (await import('./pages/SelfImprovementPage')).SelfImprovementPage })} />
          <Route path="memory" lazy={async () => ({ Component: (await import('./pages/MemoryPage')).MemoryPage })} />
          <Route path="definition" lazy={async () => ({ Component: (await import('./pages/DefinitionPage')).DefinitionPage })} />
          <Route path="settings" lazy={async () => ({ Component: (await import('./pages/SettingsPage')).SettingsPage })} />
        </Route>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Route>,
  ),
);

export function App() {
  return <RouterProvider router={router} />;
}
