/** Home: the personal inbox. Tasks grouped by what they are waiting for. */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { HomeRow, HomeStatus } from '../types';
import { api } from '../api/api';
import { isOpen, notificationFlavor, notificationLabel, NotificationPanel } from '../components/NotificationActions';
import { Composer } from '../components/Composer';
import { Icon } from '../components/Icon';
import { parseScope, ScopeToggle } from '../components/ScopeToggle';
import { RunStatePill, StageTag } from '../components/StatePill';
import { StageTracker } from '../components/StageTracker';
import { Thread } from '../components/Thread';
import { Async, EmptyState, ErrorState, Loading, Page, PageHeader, TimeAgo } from '../components/ui';
import { useDebouncedCallback, useEscape, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { useTaskDetail } from '../hooks/useTaskDetail';
import { formatCost } from '../lib/format';
import { runAgent, runError } from '../lib/runs';
import { useLiveEvent } from '../live/hooks';
import { useFactories } from '../state/factories';

const STATUSES: { id: HomeStatus; label: string }[] = [
  { id: 'WAITING_ON_YOU', label: 'Waiting on you' },
  { id: 'ACTIVE', label: 'Active' },
  { id: 'COMPLETE', label: 'Complete' },
  { id: 'BLOCKED', label: 'Blocked' },
  { id: 'FAILED', label: 'Failed' },
];

const EMPTY: Record<HomeStatus, { title: string; text: string }> = {
  WAITING_ON_YOU: {
    title: 'Nothing is waiting on you',
    text: 'When an agent has a question, a spec to approve or a finished change to hand off, it shows up here.',
  },
  ACTIVE: { title: 'No work in progress', text: 'Start a request and the factory will pick it up.' },
  COMPLETE: { title: 'Nothing completed yet', text: 'Tasks land here once their change is merged or closed.' },
  BLOCKED: { title: 'Nothing is blocked', text: 'Tasks that cannot continue without outside help are listed here.' },
  FAILED: { title: 'No failures', text: 'Tasks whose runs failed are listed here so you can retry or dismiss them.' },
};

function parseStatus(value: string | null): HomeStatus {
  return STATUSES.find((s) => s.id === value)?.id ?? 'WAITING_ON_YOU';
}

function WaitingFor({ row }: { row: HomeRow }) {
  const open = (row.notifications ?? []).filter(isOpen);
  if (open.length > 0) {
    return (
      <ul className="inbox-row__waiting">
        {open.map((n) => (
          <li key={n.notification_uid} className={`waiting waiting--${notificationFlavor(n)}`}>
            <span className="waiting__kind">{notificationLabel(n)}</span>
            <span className="waiting__title">{n.title}</span>
          </li>
        ))}
      </ul>
    );
  }
  const summary = row.task.description;
  if (row.status === 'COMPLETE') {
    return <div className="inbox-row__summary">{summary || 'Completed.'}</div>;
  }
  const error = row.root_run ? runError(row.root_run) : undefined;
  if (error && (row.status === 'FAILED' || row.status === 'BLOCKED')) {
    return <div className="inbox-row__summary">{error}</div>;
  }
  if (summary) return <div className="inbox-row__summary">{summary}</div>;
  return null;
}

function Row({ row, selected, onSelect }: { row: HomeRow; selected: boolean; onSelect: () => void }) {
  const { nameOf } = useFactories();
  const task = row.task;
  const unread = (row.notifications ?? []).some((n) => isOpen(n) && n.is_read === false);
  return (
    <li>
      <button
        type="button"
        className={`inbox-row${selected ? ' inbox-row--selected' : ''}${unread ? ' inbox-row--unread' : ''}`}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <span className="inbox-row__marker" aria-hidden="true" />
        <span className="inbox-row__main">
          <span className="inbox-row__title">
            {task.title || 'Untitled request'}
            {unread && <span className="sr-only"> (unread)</span>}
          </span>
          <WaitingFor row={row} />
        </span>
        <span className="inbox-row__facts">
          <span className="inbox-row__factory">{nameOf(task.factory_uid)}</span>
          <StageTag stage={task.stage} />
          {row.status === 'ACTIVE' && row.root_run && <RunStatePill state={row.root_run.state} />}
          <span className="num" title="Cost so far">
            {formatCost(row.cost_usd)}
          </span>
          <TimeAgo ts={task.updated_at ?? task.created_at} />
        </span>
      </button>
    </li>
  );
}

function TaskPane({ uid, onClose, onChanged }: { uid: string; onClose: () => void; onChanged: () => void }) {
  const query = useTaskDetail(uid);
  const { nameOf } = useFactories();
  useEscape(onClose);
  const detail = query.data;
  const rootRunId = detail?.task.current_run?.run_id ?? detail?.task.run_id;
  const lead = detail?.runs.find((r) => r.run_id === rootRunId);

  return (
    <aside className="pane" aria-label="Task">
      <div className="pane__bar">
        <Link to={`/tasks/${encodeURIComponent(uid)}`} className="btn btn--sm">
          Open task
        </Link>
        <button type="button" className="btn btn--sm btn--ghost btn--icon" aria-label="Close pane" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      {detail === undefined ? (
        query.error ? (
          <ErrorState error={query.error} onRetry={query.refetch} />
        ) : (
          <Loading label="Loading task" />
        )
      ) : (
        <div className="pane__body">
          <div className="pane__head">
            <div className="eyebrow">{nameOf(detail.task.factory_uid)}</div>
            <h2 className="pane__title">{detail.task.title || 'Untitled request'}</h2>
            <StageTracker stage={detail.task.stage} compact />
          </div>
          <NotificationPanel
            items={detail.notifications}
            artifacts={detail.artifacts}
            onChanged={(item) => {
              query.patchNotification(item);
              onChanged();
            }}
          />
          <div className="pane__section">
            <h3 className="eyebrow">Conversation</h3>
            <Thread messages={detail.thread} />
            <Composer
              label="Follow-up message"
              placeholder={`Send a follow-up to ${(lead && runAgent(lead)) || 'the foreman'}…`}
              rows={2}
              onSend={async (message) => {
                await api.sendTaskMessage(uid, message);
                query.refetch();
              }}
            />
          </div>
        </div>
      )}
    </aside>
  );
}

export function HomePage() {
  useTitle('Home');
  const { factories } = useFactories();
  const [params, update] = useUrlState();
  const status = parseStatus(params.get('status'));
  const factory = params.get('factory') ?? '';
  const q = params.get('q') ?? '';
  const selected = params.get('item') ?? '';
  // Home is personal, as in Warp: the work you started. "Team" shows everyone's.
  const scope = parseScope(params.get('scope'));

  // The search box is local state, written to the URL after a pause in typing.
  const [search, setSearch] = useState(q);
  useEffect(() => {
    if (search === q) return;
    const t = setTimeout(() => update({ q: search.trim() }), 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const query = useApi(`home:${scope}:${status}:${factory}:${q}`, (signal) => api.home({ status, factory_uid: factory, q, scope }, signal), {
    keepPrevious: true,
  });
  const refetchSoon = useDebouncedCallback(query.refetch, 500);
  useLiveEvent((event) => {
    if (event.type === 'notification' || event.type === 'task' || event.type === 'run') refetchSoon();
  });

  const counts = query.data?.counts ?? {};

  return (
    <Page fill>
      <div className="inbox">
        <div className="inbox__top">
          <PageHeader
            title="Home"
            meta={<span className="muted">{scope === 'mine' ? 'Work you started: what needs you, and everything else in flight.' : 'Everyone’s work on this team: what needs a person, and everything else in flight.'}</span>}
          />
          <div className="toolbar">
            <ScopeToggle value={scope} onChange={(s) => update({ scope: s === 'mine' ? null : s, item: null })} label="Whose work" />
            <div className="chips" role="group" aria-label="Status">
              {STATUSES.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className={s.id === status ? 'chip chip--active' : 'chip'}
                  aria-pressed={s.id === status}
                  onClick={() => update({ status: s.id === 'WAITING_ON_YOU' ? null : s.id, item: null })}
                >
                  {s.label}
                  <span className="chip__count">{counts[s.id] ?? (query.data ? 0 : '·')}</span>
                </button>
              ))}
            </div>
            <div className="toolbar__spacer" />
            <label className="search">
              <Icon name="search" size={14} />
              <span className="sr-only">Search tasks</span>
              <input
                type="search"
                className="search__input"
                placeholder="Search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
            <label>
              <span className="sr-only">Factory</span>
              <select className="input input--sm" value={factory} onChange={(e) => update({ factory: e.target.value, item: null })}>
                <option value="">All factories</option>
                {factories.map((f) => (
                  <option key={f.uid} value={f.uid}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>

        <div className="inbox__split">
          <div className={query.stale ? 'inbox__list is-refreshing' : 'inbox__list'}>
            <Async query={query} label="Loading inbox">
              {(data) => {
                const rows = data.rows ?? [];
                if (rows.length === 0) {
                  const filtered = Boolean(q || factory);
                  const elsewhere = !filtered && scope === 'mine';
                  return (
                    <EmptyState
                      icon="inbox"
                      title={filtered ? 'No tasks match these filters' : EMPTY[status].title}
                      action={
                        filtered ? (
                          <button
                            type="button"
                            className="btn btn--sm"
                            onClick={() => {
                              setSearch('');
                              update({ q: null, factory: null });
                            }}
                          >
                            Clear filters
                          </button>
                        ) : (
                          <Link to="/new" className="btn btn--sm">
                            <Icon name="plus" size={14} /> New request
                          </Link>
                        )
                      }
                    >
                      {filtered ? 'Try a different search or factory.' : EMPTY[status].text}
                      {elsewhere && (
                        <>
                          {' '}
                          This is your own work;{' '}
                          <button type="button" className="link-btn" onClick={() => update({ scope: 'team', item: null })}>
                            show the team’s
                          </button>
                          .
                        </>
                      )}
                    </EmptyState>
                  );
                }
                return (
                  <ul className="inbox-list">
                    {rows.map((row) => (
                      <Row
                        key={row.task.uid}
                        row={row}
                        selected={row.task.uid === selected}
                        onSelect={() => update({ item: row.task.uid === selected ? null : row.task.uid })}
                      />
                    ))}
                  </ul>
                );
              }}
            </Async>
          </div>
          {selected && <TaskPane key={selected} uid={selected} onClose={() => update({ item: null })} onChanged={refetchSoon} />}
        </div>
      </div>
    </Page>
  );
}
