/** A factory's work items as a stage board, or as a table. */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { Stage, WorkItem } from '../types';
import { STAGES } from '../types';
import { api } from '../api/api';
import { Icon } from '../components/Icon';
import { StageTag } from '../components/StatePill';
import { Async, EmptyState, Page, PageHeader, TimeAgo } from '../components/ui';
import { useDebouncedCallback, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { describeSource, parseTime, shortId } from '../lib/format';
import { useLiveEvent } from '../live/hooks';
import { useFactory } from './FactoryLayout';

/** Finished stages start collapsed so the board shows what is in flight. */
const TERMINAL: Stage[] = ['COMPLETE', 'CANCELLED'];

function byUpdated(a: WorkItem, b: WorkItem): number {
  return (parseTime(b.updatedAt) ?? 0) - (parseTime(a.updatedAt) ?? 0);
}

function Card({ item }: { item: WorkItem }) {
  return (
    <li>
      <Link to={`/work/${encodeURIComponent(item.id)}`} className="card">
        <span className="card__title">{item.title || 'Untitled request'}</span>
        <span className="card__meta">
          <code title={item.id}>{shortId(item.id)}</code>
          {item.ticketRef && <code>{item.ticketRef}</code>}
          <span>{item.source?.kind ?? ''}</span>
          <TimeAgo ts={item.updatedAt ?? item.createdAt} />
        </span>
      </Link>
    </li>
  );
}

function Board({ items }: { items: WorkItem[] }) {
  const [expanded, setExpanded] = useState<Set<Stage>>(new Set());
  const groups = new Map<Stage, WorkItem[]>(STAGES.map((s) => [s, []]));
  for (const item of items) groups.get(item.stage)?.push(item);

  return (
    <div className="board">
      {STAGES.map((stage) => {
        const list = (groups.get(stage) ?? []).sort(byUpdated);
        const collapsible = TERMINAL.includes(stage);
        const open = !collapsible || expanded.has(stage);
        if (!open) {
          return (
            <button
              key={stage}
              type="button"
              className="board__col board__col--collapsed"
              aria-expanded={false}
              aria-label={`Show ${stage} (${list.length})`}
              onClick={() => setExpanded((prev) => new Set(prev).add(stage))}
            >
              <span className="board__count">{list.length}</span>
              <span className="board__vlabel">{stage}</span>
            </button>
          );
        }
        return (
          <section key={stage} className="board__col" aria-label={`${stage}, ${list.length} work items`}>
            <header className="board__head">
              <span className="board__stage">{stage}</span>
              <span className="board__count">{list.length}</span>
              {collapsible && (
                <button
                  type="button"
                  className="btn btn--ghost btn--icon btn--sm"
                  aria-label={`Collapse ${stage}`}
                  aria-expanded
                  onClick={() =>
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      next.delete(stage);
                      return next;
                    })
                  }
                >
                  <Icon name="x" size={12} />
                </button>
              )}
            </header>
            {list.length === 0 ? (
              <div className="board__empty">Nothing here</div>
            ) : (
              <ul className="board__cards">
                {list.map((item) => (
                  <Card key={item.id} item={item} />
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

function ItemsTable({ items }: { items: WorkItem[] }) {
  const sorted = items.slice().sort(byUpdated);
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Work item</th>
            <th scope="col">Stage</th>
            <th scope="col">Source</th>
            <th scope="col">Ticket</th>
            <th scope="col">Opened</th>
            <th scope="col">Updated</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((item) => (
            <tr key={item.id}>
              <td>
                <Link to={`/work/${encodeURIComponent(item.id)}`} className="table__primary">
                  {item.title || 'Untitled request'}
                </Link>
              </td>
              <td>
                <StageTag stage={item.stage} />
              </td>
              <td>{describeSource(item.source)}</td>
              <td>{item.ticketRef ? <code>{item.ticketRef}</code> : <span className="muted">—</span>}</td>
              <td>
                <TimeAgo ts={item.createdAt} />
              </td>
              <td>
                <TimeAgo ts={item.updatedAt} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function WorkItemsPage() {
  const factory = useFactory();
  useTitle(`Work items · ${factory.name}`);
  const [params, update] = useUrlState();
  const view = params.get('view') === 'table' ? 'table' : 'board';

  const query = useApi(`work-items:${factory.uid}`, async (signal) => (await api.workItems({ factory: factory.uid }, signal)).workItems ?? []);
  const refetchSoon = useDebouncedCallback(query.refetch, 1500);
  const { setData } = query;
  useLiveEvent((event) => {
    if (event.type !== 'work_item' || event.workItem.factoryUid !== factory.uid) return;
    const item = event.workItem;
    setData((list) => (list.some((w) => w.id === item.id) ? list.map((w) => (w.id === item.id ? item : w)) : [item, ...list]));
    refetchSoon();
  });

  return (
    <Page wide fill={view === 'board'}>
      <div className={view === 'board' ? 'board-page' : undefined}>
        <PageHeader
          eyebrow={factory.name}
          title="Work items"
          actions={
            <>
              <div className="seg" role="group" aria-label="View">
                <button type="button" className={view === 'board' ? 'seg__btn seg__btn--active' : 'seg__btn'} aria-pressed={view === 'board'} onClick={() => update({ view: null })}>
                  <Icon name="board" size={14} /> Board
                </button>
                <button type="button" className={view === 'table' ? 'seg__btn seg__btn--active' : 'seg__btn'} aria-pressed={view === 'table'} onClick={() => update({ view: 'table' })}>
                  <Icon name="table" size={14} /> Table
                </button>
              </div>
              <Link to={`/new?factory=${encodeURIComponent(factory.uid)}`} className="btn btn--sm">
                <Icon name="plus" size={14} /> New request
              </Link>
            </>
          }
        />
        <Async query={query} label="Loading work items">
          {(items) =>
            items.length === 0 ? (
              <EmptyState
                icon="board"
                title="This factory has no work items yet"
                action={
                  <Link to={`/new?factory=${encodeURIComponent(factory.uid)}`} className="btn btn--sm">
                    <Icon name="plus" size={14} /> New request
                  </Link>
                }
              >
                A work item is created for each request, whether you send it here or an automation starts it.
              </EmptyState>
            ) : view === 'board' ? (
              <Board items={items} />
            ) : (
              <ItemsTable items={items} />
            )
          }
        </Async>
      </div>
    </Page>
  );
}
