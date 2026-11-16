/** Home: the personal inbox. Work items grouped by what they are waiting for. */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { HomeRow } from '../types';
import { api, type HomeStatus } from '../api/api';
import { ATTENTION_LABEL, AttentionPanel } from '../components/AttentionActions';
import { Composer } from '../components/Composer';
import { Icon } from '../components/Icon';
import { RunStatePill, StageTag } from '../components/StatePill';
import { StageTracker } from '../components/StageTracker';
import { Thread } from '../components/Thread';
import { Async, EmptyState, ErrorState, Loading, Page, PageHeader, TimeAgo } from '../components/ui';
import { useDebouncedCallback, useEscape, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { useWorkItemDetail } from '../hooks/useWorkItemDetail';
import { formatCost } from '../lib/format';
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
  COMPLETE: { title: 'Nothing completed yet', text: 'Work items land here once their change is merged or closed.' },
  BLOCKED: { title: 'Nothing is blocked', text: 'Work items that cannot continue without outside help are listed here.' },
  FAILED: { title: 'No failures', text: 'Work items whose runs failed are listed here so you can retry or dismiss them.' },
};

function parseStatus(value: string | null): HomeStatus {
  return STATUSES.find((s) => s.id === value)?.id ?? 'WAITING_ON_YOU';
}

function WaitingFor({ row }: { row: HomeRow }) {
  const open = (row.attention ?? []).filter((a) => a.status === 'OPEN');
  if (open.length > 0) {
    return (
      <ul className="inbox-row__waiting">
        {open.map((a) => (
          <li key={a.id} className={`waiting waiting--${a.kind.toLowerCase()}`}>
            <span className="waiting__kind">{ATTENTION_LABEL[a.kind] ?? a.kind}</span>
            <span className="waiting__title">{a.title}</span>
          </li>
        ))}
      </ul>
    );
  }
  if (row.status === 'COMPLETE') {
    return <div className="inbox-row__summary">{row.workItem.summary || 'Completed.'}</div>;
  }
  if (row.rootRun?.error && (row.status === 'FAILED' || row.status === 'BLOCKED')) {
    return <div className="inbox-row__summary">{row.rootRun.error}</div>;
  }
  if (row.workItem.summary) return <div className="inbox-row__summary">{row.workItem.summary}</div>;
  return null;
}

function Row({ row, selected, onSelect }: { row: HomeRow; selected: boolean; onSelect: () => void }) {
  const { nameOf } = useFactories();
  const item = row.workItem;
  const unread = (row.attention ?? []).some((a) => a.status === 'OPEN' && !a.readAt);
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
            {item.title || 'Untitled request'}
            {unread && <span className="sr-only"> (unread)</span>}
          </span>
          <WaitingFor row={row} />
        </span>
        <span className="inbox-row__facts">
          <span className="inbox-row__factory">{nameOf(item.factoryUid)}</span>
          <StageTag stage={item.stage} />
          {row.status === 'ACTIVE' && row.rootRun && <RunStatePill state={row.rootRun.state} />}
          <span className="num" title="Cost so far">
            {formatCost(row.costUsd)}
          </span>
          <TimeAgo ts={item.updatedAt ?? item.createdAt} />
        </span>
      </button>
    </li>
  );
}

function WorkItemPane({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const query = useWorkItemDetail(id);
  const { nameOf } = useFactories();
  useEscape(onClose);

  return (
    <aside className="pane" aria-label="Work item">
      <div className="pane__bar">
        <Link to={`/work/${encodeURIComponent(id)}`} className="btn btn--sm">
          Open work item
        </Link>
        <button type="button" className="btn btn--sm btn--ghost btn--icon" aria-label="Close pane" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      {query.data === undefined ? (
        query.error ? (
          <ErrorState error={query.error} onRetry={query.refetch} />
        ) : (
          <Loading label="Loading work item" />
        )
      ) : (
        <div className="pane__body">
          <div className="pane__head">
            <div className="eyebrow">{nameOf(query.data.workItem.factoryUid)}</div>
            <h2 className="pane__title">{query.data.workItem.title || 'Untitled request'}</h2>
            <StageTracker stage={query.data.workItem.stage} compact />
          </div>
          <AttentionPanel
            items={query.data.attention}
            artifacts={query.data.artifacts}
            onChanged={(item) => {
              query.patchAttention(item);
              onChanged();
            }}
          />
          <div className="pane__section">
            <h3 className="eyebrow">Conversation</h3>
            <Thread messages={query.data.thread} />
            <Composer
              label="Follow-up message"
              placeholder={`Send a follow-up to ${query.data.runs.find((r) => r.id === query.data?.workItem.rootRunId)?.agentName ?? 'the foreman'}…`}
              rows={2}
              onSend={async (message) => {
                await api.sendWorkItemMessage(id, message);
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

  // The search box is local state, written to the URL after a pause in typing.
  const [search, setSearch] = useState(q);
  useEffect(() => {
    if (search === q) return;
    const t = setTimeout(() => update({ q: search.trim() }), 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const query = useApi(`home:${status}:${factory}:${q}`, (signal) => api.home({ status, factory, q }, signal), {
    keepPrevious: true,
  });
  const refetchSoon = useDebouncedCallback(query.refetch, 500);
  useLiveEvent((event) => {
    if (event.type === 'attention' || event.type === 'work_item' || event.type === 'run') refetchSoon();
  });

  const counts = query.data?.counts ?? {};

  return (
    <Page fill>
      <div className="inbox">
        <div className="inbox__top">
          <PageHeader title="Home" meta={<span className="muted">Work that needs you, and everything else in flight.</span>} />
          <div className="toolbar">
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
              <span className="sr-only">Search work items</span>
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
                  return (
                    <EmptyState
                      icon="inbox"
                      title={filtered ? 'No work items match these filters' : EMPTY[status].title}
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
                    </EmptyState>
                  );
                }
                return (
                  <ul className="inbox-list">
                    {rows.map((row) => (
                      <Row
                        key={row.workItem.id}
                        row={row}
                        selected={row.workItem.id === selected}
                        onSelect={() => update({ item: row.workItem.id === selected ? null : row.workItem.id })}
                      />
                    ))}
                  </ul>
                );
              }}
            </Async>
          </div>
          {selected && <WorkItemPane key={selected} id={selected} onClose={() => update({ item: null })} onChanged={refetchSoon} />}
        </div>
      </div>
    </Page>
  );
}
