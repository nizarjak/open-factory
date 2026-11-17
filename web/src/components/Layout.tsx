/** App shell: sidebar navigation, the scrolling main area, and the API key prompt. */
import { createContext, useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { Link, NavLink, Outlet, useLocation, useMatch } from 'react-router-dom';
import type { Factory } from '../types';
import { api } from '../api/api';
import { auth, useAuth } from '../api/auth';
import { useDebouncedCallback, useEscape } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useServerInfo } from '../hooks/useServerInfo';
import { useLiveEvent, useLiveStatus } from '../live/hooks';
import { factoryHasProblems, useFactories } from '../state/factories';
import { ApiKeyPrompt } from './ApiKeyPrompt';
import { Icon, Logo, type IconName } from './Icon';

const MainScrollContext = createContext<RefObject<HTMLElement | null>>({ current: null });

/** The element that scrolls page content (used for timeline auto-scroll). */
export function useMainScroll(): RefObject<HTMLElement | null> {
  return useContext(MainScrollContext);
}

const FACTORY_LINKS: { path: string; label: string; icon: IconName; end?: boolean }[] = [
  { path: '', label: 'Dashboard', icon: 'dashboard', end: true },
  { path: '/tasks', label: 'Tasks', icon: 'board' },
  { path: '/agents', label: 'Agents', icon: 'agent' },
  { path: '/automations', label: 'Automations', icon: 'bolt' },
  { path: '/scorers', label: 'Scorers', icon: 'gauge' },
  { path: '/benchmarks', label: 'Benchmarks', icon: 'scale' },
  { path: '/self-improvement', label: 'Self-improvement', icon: 'cycle' },
  { path: '/definition', label: 'Definition', icon: 'file' },
  { path: '/memory', label: 'Memory', icon: 'memory' },
  { path: '/settings', label: 'Settings', icon: 'sliders' },
];

const EXPANDED_KEY = 'wf.sidebar.expanded';
/** Pinned factories are listed first. Kept per browser, like the expanded state. */
const PINNED_KEY = 'wf.sidebar.pinned';

function readSet(key: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(key);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

/** A set of factory uids in `localStorage`, with a toggle. */
function useStoredSet(key: string): [Set<string>, (uid: string) => void] {
  const [value, setValue] = useState(() => readSet(key));
  const toggle = (uid: string) => {
    setValue((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      try {
        window.localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        // Not persisted; fine.
      }
      return next;
    });
  };
  return [value, toggle];
}

function navClass({ isActive }: { isActive: boolean }): string {
  return isActive ? 'nav-link nav-link--active' : 'nav-link';
}

function FactoryNav({
  factory,
  expanded,
  alwaysOpen,
  pinned,
  onToggle,
  onPin,
}: {
  factory: Factory;
  expanded: boolean;
  /** The only factory there is: nothing to collapse it for. */
  alwaysOpen: boolean;
  pinned: boolean;
  onToggle: () => void;
  onPin: () => void;
}) {
  const base = `/f/${encodeURIComponent(factory.uid)}`;
  const active = useMatch(`${base}/*`) !== null;
  // The factory you are in is always open; others open only when asked to.
  const open = active || alwaysOpen || expanded;
  const problems = factoryHasProblems(factory);
  return (
    <li className="nav-factory">
      <div className={active ? 'nav-factory__head nav-factory__head--active' : 'nav-factory__head'}>
        <button
          type="button"
          className="nav-factory__toggle"
          aria-expanded={open}
          aria-label={`${open ? 'Collapse' : 'Expand'} ${factory.name}`}
          disabled={active || alwaysOpen}
          onClick={onToggle}
        >
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        </button>
        <Link to={base} className="nav-factory__name" title={factory.description ?? factory.name}>
          {factory.name}
        </Link>
        {problems && (
          <span className="warn-dot" title={factory.x_wf.valid ? 'Definition has errors' : 'The latest definition is invalid; the last valid version is active'}>
            <span className="sr-only">Definition has problems</span>
          </span>
        )}
        <button
          type="button"
          className={pinned ? 'nav-factory__pin nav-factory__pin--on' : 'nav-factory__pin'}
          aria-pressed={pinned}
          aria-label={pinned ? `Unpin ${factory.name}` : `Pin ${factory.name} to the top`}
          title={pinned ? 'Unpin' : 'Pin to the top'}
          onClick={onPin}
        >
          <Icon name="pin" size={12} />
        </button>
      </div>
      {open && (
        <ul className="nav-sub">
          {FACTORY_LINKS.map((l) => (
            <li key={l.path}>
              <NavLink to={`${base}${l.path}`} end={l.end} className={navClass}>
                <Icon name={l.icon} size={14} />
                <span>{l.label}</span>
              </NavLink>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function useWaitingCount(): number | undefined {
  const query = useApi('home-waiting-count', (signal) => api.home({ status: 'WAITING_ON_YOU' }, signal));
  const refetchSoon = useDebouncedCallback(query.refetch, 800);
  useLiveEvent((event) => {
    if (event.type === 'notification' || event.type === 'task') refetchSoon();
  });
  if (!query.data) return undefined;
  return query.data.counts?.WAITING_ON_YOU ?? query.data.rows?.length ?? 0;
}

/** Open notifications addressed to the caller that they have not opened yet. */
function useUnreadCount(): number | undefined {
  const query = useApi('inbox-unread-count', (signal) => api.inbox('mine', undefined, signal));
  const refetchSoon = useDebouncedCallback(query.refetch, 800);
  useLiveEvent((event) => {
    if (event.type === 'notification') refetchSoon();
  });
  return query.data?.filter((i) => i.is_read === false).length;
}

function Badge({ count, what }: { count: number | undefined; what: string }) {
  if (count === undefined || count <= 0) return null;
  return (
    <span className="nav-badge" title={`${count} ${what}`}>
      {count > 99 ? '99+' : count}
      <span className="sr-only"> {what}</span>
    </span>
  );
}

function Sidebar({ open }: { open: boolean }) {
  const { factories, loading, error, refetch } = useFactories();
  const waiting = useWaitingCount();
  const unread = useUnreadCount();
  const liveStatus = useLiveStatus();
  const authState = useAuth();
  const info = useServerInfo();
  const [expanded, toggle] = useStoredSet(EXPANDED_KEY);
  const [pinned, togglePin] = useStoredSet(PINNED_KEY);
  const factoryMatch = useMatch('/f/:uid/*');
  const currentUid = factoryMatch?.params.uid;
  // Pinned first; within each group the server's order (by name) stays.
  const ordered = [...factories.filter((f) => pinned.has(f.uid)), ...factories.filter((f) => !pinned.has(f.uid))];

  return (
    <nav className={open ? 'sidebar sidebar--open' : 'sidebar'} aria-label="Main">
      <Link to="/" className="brand">
        <Logo />
        <span className="brand__name">Factories</span>
      </Link>

      <Link to={currentUid ? `/new?factory=${encodeURIComponent(currentUid)}` : '/new'} className="btn btn--primary sidebar__new">
        <Icon name="plus" /> New request
      </Link>

      <ul className="nav">
        <li>
          <NavLink to="/" end className={navClass}>
            <Icon name="home" size={14} />
            <span>Home</span>
            <Badge count={waiting} what="waiting on you" />
          </NavLink>
        </li>
        <li>
          <NavLink to="/inbox" className={navClass}>
            <Icon name="inbox" size={14} />
            <span>Inbox</span>
            <Badge count={unread} what="unread" />
          </NavLink>
        </li>
        <li>
          <NavLink to="/runs" className={navClass}>
            <Icon name="runs" size={14} />
            <span>Runs</span>
          </NavLink>
        </li>
        <li>
          <NavLink to="/secrets" className={navClass}>
            <Icon name="key" size={14} />
            <span>Secrets</span>
          </NavLink>
        </li>
        <li>
          <NavLink to="/users" className={navClass}>
            <Icon name="users" size={14} />
            <span>Users</span>
          </NavLink>
        </li>
        <li>
          <NavLink to="/policy" className={navClass}>
            <Icon name="shield" size={14} />
            <span>Policy</span>
          </NavLink>
        </li>
        <li>
          <NavLink to="/audit" className={navClass}>
            <Icon name="history" size={14} />
            <span>Audit</span>
          </NavLink>
        </li>
      </ul>

      <div className="nav-heading">Factories</div>
      <ul className="nav nav--factories">
        {ordered.map((f) => (
          <FactoryNav
            key={f.uid}
            factory={f}
            expanded={expanded.has(f.uid)}
            alwaysOpen={factories.length === 1}
            pinned={pinned.has(f.uid)}
            onToggle={() => toggle(f.uid)}
            onPin={() => togglePin(f.uid)}
          />
        ))}
      </ul>
      {loading && <div className="sidebar__note">Loading factories…</div>}
      {error && factories.length === 0 && (
        <div className="sidebar__note sidebar__note--error">
          Could not load factories.{' '}
          <button type="button" className="link-btn" onClick={refetch}>
            Retry
          </button>
        </div>
      )}
      {!loading && !error && factories.length === 0 && (
        <div className="sidebar__note">
          No factories yet. Run <code>wf init &lt;dir&gt;</code>, then <code>wf dev --definition &lt;dir&gt;</code>.
        </div>
      )}

      <div className="sidebar__foot">
        <span className={`live live--${liveStatus}`} title="Live updates stream">
          <span className="live__dot" aria-hidden="true" />
          {liveStatus === 'open' ? 'Live' : liveStatus === 'connecting' ? 'Connecting…' : 'Offline · polling'}
        </span>
        {(authState.required || authState.key) && (
          <button type="button" className="link-btn" onClick={() => auth.openPrompt()}>
            {authState.required ? 'Set API key' : 'API key'}
          </button>
        )}
        {info.data && (
          <span className="sidebar__version" title={`Server ${info.data.version} (${info.data.mode})`}>
            v{info.data.version}
          </span>
        )}
      </div>
    </nav>
  );
}

export function Layout() {
  const mainRef = useRef<HTMLElement | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const { pathname } = useLocation();

  // Navigating closes the drawer and starts the new page at the top.
  useEffect(() => {
    setNavOpen(false);
    mainRef.current?.scrollTo({ top: 0 });
  }, [pathname]);
  useEscape(() => setNavOpen(false), navOpen);

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <button
          type="button"
          className="btn btn--ghost btn--icon"
          aria-label={navOpen ? 'Close navigation' : 'Open navigation'}
          aria-expanded={navOpen}
          onClick={() => setNavOpen((o) => !o)}
        >
          <Icon name={navOpen ? 'x' : 'menu'} />
        </button>
        <Link to="/" className="brand">
          <Logo size={20} />
          <span className="brand__name">Factories</span>
        </Link>
        <Link to="/new" className="btn btn--primary btn--sm topbar__new">
          <Icon name="plus" size={14} /> New request
        </Link>
      </header>
      <Sidebar open={navOpen} />
      {navOpen && <div className="scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />}
      <main id="main" className="main" ref={mainRef} tabIndex={-1}>
        <MainScrollContext.Provider value={mainRef}>
          <Outlet />
        </MainScrollContext.Provider>
      </main>
      <ApiKeyPrompt />
    </div>
  );
}
