/** A factory's tasks as a stage board, or as a table; filterable by stage and title. */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { FactoryTask, FactoryTaskStage } from '../types';
import { STAGES } from '../types';
import { api } from '../api/api';
import { Icon } from '../components/Icon';
import { StageTag } from '../components/StatePill';
import { Async, EmptyState, Page, PageHeader, TimeAgo } from '../components/ui';
import { useDebouncedCallback, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { describeSource, parseTime, plural, shortId } from '../lib/format';
import { STAGE_LABEL, ticketRef } from '../lib/stages';
import { useLiveEvent } from '../live/hooks';
import { useFactory } from './FactoryLayout';

/** Finished stages start collapsed so the board shows what is in flight. */
const TERMINAL: FactoryTaskStage[] = ['COMPLETE', 'CANCELLED'];

function byUpdated(a: FactoryTask, b: FactoryTask): number {
  return (parseTime(b.updated_at) ?? 0) - (parseTime(a.updated_at) ?? 0);
}

function parseStage(value: string | null): FactoryTaskStage | '' {
  return STAGES.find((s) => s === value) ?? '';
}

function Card({ task }: { task: FactoryTask }) {
  const ticket = ticketRef(task);
  return (
    <li>
      <Link to={`/tasks/${encodeURIComponent(task.uid)}`} className="card">
        <span className="card__title">{task.title || 'Untitled request'}</span>
        <span className="card__meta">
          <code title={task.uid}>{shortId(task.uid)}</code>
          {ticket && <code>{ticket}</code>}
          <span>{describeSource(task.x_wf.source)}</span>
          <TimeAgo ts={task.updated_at ?? task.created_at} />
        </span>
      </Link>
    </li>
  );
}

function Board({ tasks, only }: { tasks: FactoryTask[]; /** The stage filter: only this column is shown. */ only: FactoryTaskStage | '' }) {
  const [expanded, setExpanded] = useState<Set<FactoryTaskStage>>(new Set());
  const groups = new Map<FactoryTaskStage, FactoryTask[]>(STAGES.map((s) => [s, []]));
  for (const task of tasks) groups.get(task.stage)?.push(task);
  const columns = only ? [only] : STAGES;

  return (
    <div className={only ? 'board board--single' : 'board'}>
      {columns.map((stage) => {
        const list = (groups.get(stage) ?? []).sort(byUpdated);
        const label = STAGE_LABEL[stage];
        const collapsible = !only && TERMINAL.includes(stage);
        const open = !collapsible || expanded.has(stage);
        if (!open) {
          return (
            <button
              key={stage}
              type="button"
              className="board__col board__col--collapsed"
              aria-expanded={false}
              aria-label={`Show ${label} (${list.length})`}
              onClick={() => setExpanded((prev) => new Set(prev).add(stage))}
            >
              <span className="board__count">{list.length}</span>
              <span className="board__vlabel">{label}</span>
            </button>
          );
        }
        return (
          <section key={stage} className="board__col" aria-label={`${label}, ${plural(list.length, 'task')}`}>
            <header className="board__head">
              <span className="board__stage">{label}</span>
              <span className="board__count">{list.length}</span>
              {collapsible && (
                <button
                  type="button"
                  className="btn btn--ghost btn--icon btn--sm"
                  aria-label={`Collapse ${label}`}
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
                {list.map((task) => (
                  <Card key={task.uid} task={task} />
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

function TasksTable({ tasks }: { tasks: FactoryTask[] }) {
  const sorted = tasks.slice().sort(byUpdated);
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Task</th>
            <th scope="col">Stage</th>
            <th scope="col">Source</th>
            <th scope="col">Ticket</th>
            <th scope="col">Opened</th>
            <th scope="col">Updated</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((task) => {
            const ticket = ticketRef(task);
            return (
              <tr key={task.uid}>
                <td>
                  <Link to={`/tasks/${encodeURIComponent(task.uid)}`} className="table__primary">
                    {task.title || 'Untitled request'}
                  </Link>
                </td>
                <td>
                  <StageTag stage={task.stage} />
                </td>
                <td>{describeSource(task.x_wf.source)}</td>
                <td>{ticket ? <code>{ticket}</code> : <span className="muted">—</span>}</td>
                <td>
                  <TimeAgo ts={task.created_at} />
                </td>
                <td>
                  <TimeAgo ts={task.updated_at} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function TasksPage() {
  const factory = useFactory();
  useTitle(`Tasks · ${factory.name}`);
  const [params, update] = useUrlState();
  const view = params.get('view') === 'table' ? 'table' : 'board';
  const stage = parseStage(params.get('stage'));
  const q = params.get('q') ?? '';

  // The search box is local state, written to the URL after a pause in typing.
  const [search, setSearch] = useState(q);
  useEffect(() => {
    if (search.trim() === q) return;
    const t = setTimeout(() => update({ q: search.trim() }), 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const query = useApi(`tasks:${factory.uid}:${stage}:${q}`, (signal) => api.tasks(factory.uid, { stage: stage ? [stage] : undefined, q }, signal), {
    keepPrevious: true,
  });
  const refetchSoon = useDebouncedCallback(query.refetch, 1500);
  const { setData } = query;
  useLiveEvent((event) => {
    if (event.type !== 'task' || event.task.factory_uid !== factory.uid) return;
    const task = event.task;
    // Patch what is on screen right away; the refetch settles which tasks match the filters.
    setData((list) => (event.deleted ? list.filter((t) => t.uid !== task.uid) : list.map((t) => (t.uid === task.uid ? { ...t, ...task, outputs: t.outputs } : t))));
    refetchSoon();
  });

  const filtered = Boolean(stage || q);
  const newRequest = (
    <Link to={`/new?factory=${encodeURIComponent(factory.uid)}`} className="btn btn--sm">
      <Icon name="plus" size={14} /> New request
    </Link>
  );

  return (
    <Page wide fill={view === 'board'}>
      <div className={view === 'board' ? 'board-page' : undefined}>
        <PageHeader
          eyebrow={factory.name}
          title="Tasks"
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
              {newRequest}
            </>
          }
        />
        <div className="toolbar">
          <div className="chips" role="group" aria-label="Stage">
            <button type="button" className={stage === '' ? 'chip chip--active' : 'chip'} aria-pressed={stage === ''} onClick={() => update({ stage: null })}>
              All stages
            </button>
            {STAGES.map((s) => (
              <button key={s} type="button" className={stage === s ? 'chip chip--active' : 'chip'} aria-pressed={stage === s} onClick={() => update({ stage: stage === s ? null : s })}>
                {STAGE_LABEL[s]}
              </button>
            ))}
          </div>
          <div className="toolbar__spacer" />
          <label className="search">
            <Icon name="search" size={14} />
            <span className="sr-only">Search tasks by title</span>
            <input type="search" className="search__input" placeholder="Search titles" value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
        </div>
        <div className={`${view === 'board' ? 'board-page__body' : ''}${query.stale ? ' is-refreshing' : ''}`}>
          <Async query={query} label="Loading tasks">
            {(tasks) =>
              tasks.length === 0 ? (
                filtered ? (
                  <EmptyState
                    icon="board"
                    title="No tasks match these filters"
                    action={
                      <button
                        type="button"
                        className="btn btn--sm"
                        onClick={() => {
                          setSearch('');
                          update({ stage: null, q: null });
                        }}
                      >
                        Clear filters
                      </button>
                    }
                  >
                    Try another stage or a different search.
                  </EmptyState>
                ) : (
                  <EmptyState icon="board" title="This factory has no tasks yet" action={newRequest}>
                    A task is created for each request, whether you send it here or an automation starts it.
                  </EmptyState>
                )
              ) : view === 'board' ? (
                <Board tasks={tasks} only={stage} />
              ) : (
                <>
                  <TasksTable tasks={tasks} />
                  <p className="table-note">{plural(tasks.length, 'task')}</p>
                </>
              )
            }
          </Async>
        </div>
      </div>
    </Page>
  );
}
