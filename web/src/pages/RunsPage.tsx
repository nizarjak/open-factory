/** All runs across factories, children grouped under their parent run. */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { RunItem, RunState } from '../types';
import { api } from '../api/api';
import { AgentTypeTag, BenchmarkTag } from '../components/RunsTree';
import { RunStatePill, runStateLabel } from '../components/StatePill';
import { Async, EmptyState, FormError, Page, PageHeader, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useTicker, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { formatCost, formatCount, formatDuration, isWorkingRun, runDurationMs, shortId } from '../lib/format';
import { flattenRunTree, isBenchmarkRun, runAgent, runCost } from '../lib/runs';
import { useLiveEvent } from '../live/hooks';
import { useFactories } from '../state/factories';

const STATES: RunState[] = ['QUEUED', 'INPROGRESS', 'BLOCKED', 'SUCCEEDED', 'FAILED', 'CANCELLED'];
/** Runs fetched per page; "Load more" follows the cursor. */
const PAGE = 200;

function parseState(value: string | null): RunState | '' {
  return STATES.find((s) => s === value) ?? '';
}

function RunsTable({ runs, showFactory }: { runs: RunItem[]; showFactory: boolean }) {
  const { nameOf } = useFactories();
  const nodes = useMemo(() => flattenRunTree(runs, 'desc'), [runs]);
  const now = useTicker(runs.some(isWorkingRun));
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">State</th>
            {showFactory && <th scope="col">Factory</th>}
            <th scope="col">Task</th>
            <th scope="col" className="num">
              Turns
            </th>
            <th scope="col" className="num">
              Cost
            </th>
            <th scope="col" className="num">
              Duration
            </th>
            <th scope="col">Started</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map(({ run, depth }) => (
            <tr key={run.run_id} className={depth > 0 ? 'table__child' : undefined}>
              <td>
                <div className="run-cell" style={{ paddingLeft: Math.min(depth, 6) * 18 }}>
                  {depth > 0 && <span className="run-node__elbow" aria-hidden="true" />}
                  <div className="run-cell__text">
                    <Link to={`/runs/${encodeURIComponent(run.run_id)}`} className="run-cell__link">
                      <span className="run-cell__agent">{runAgent(run)}</span>
                      <AgentTypeTag type={run.x_wf.agent_type} />
                      <BenchmarkTag run={run} />
                    </Link>
                    {run.title && <div className="run-cell__title">{run.title}</div>}
                  </div>
                </div>
              </td>
              <td>
                <RunStatePill state={run.state} />
              </td>
              {showFactory && (
                <td>
                  {run.factory_uid ? <Link to={`/f/${encodeURIComponent(run.factory_uid)}`}>{nameOf(run.factory_uid)}</Link> : <span className="muted">—</span>}
                </td>
              )}
              <td>
                {run.x_wf.task_uid ? (
                  <Link to={`/tasks/${encodeURIComponent(run.x_wf.task_uid)}`} title={run.x_wf.task_uid}>
                    <code>{shortId(run.x_wf.task_uid)}</code>
                  </Link>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td className="num">{formatCount(run.x_wf.turns)}</td>
              <td className="num">{formatCost(runCost(run))}</td>
              <td className="num">{formatDuration(runDurationMs(run, now))}</td>
              <td>
                <TimeAgo ts={run.started_at ?? run.created_at} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function RunsPage() {
  useTitle('Runs');
  const { factories } = useFactories();
  const [params, update] = useUrlState();
  const factory = params.get('factory') ?? '';
  const state = parseState(params.get('state'));
  // Benchmark trials are synthetic work; they stay out of the way unless asked for.
  const showBenchmarks = params.get('benchmarks') === 'show';

  const query = useApi(
    `runs:${factory}:${state}`,
    async (signal) => {
      const res = await api.runs({ factory_uid: factory, state: state || undefined, limit: PAGE }, signal);
      return { runs: res.runs ?? [], next: res.page_info?.has_next_page ? res.page_info.next_cursor : undefined };
    },
    { keepPrevious: true },
  );
  const { setData } = query;
  // Older pages loaded with "Load more". They belong to one filter; a refetch of the first page keeps them.
  const [older, setOlder] = useState<{ key: string; runs: RunItem[]; next: string | undefined }>({ key: '', runs: [], next: undefined });
  const filterKey = `${factory}:${state}`;
  const extra = older.key === filterKey ? older : undefined;
  const nextCursor = extra ? extra.next : query.data?.next;
  const more = useAction(async (cursor: string) => {
    const res = await api.runs({ factory_uid: factory, state: state || undefined, limit: PAGE, cursor });
    setOlder((prev) => ({
      key: filterKey,
      runs: [...(prev.key === filterKey ? prev.runs : []), ...(res.runs ?? [])],
      next: res.page_info?.has_next_page ? res.page_info.next_cursor : undefined,
    }));
  });

  const refetchSoon = useDebouncedCallback(query.refetch, 700);
  useLiveEvent((event) => {
    if (event.type !== 'run') return;
    const run = event.run;
    // Patch rows already on screen right away; let a refetch sort out membership.
    const patch = (list: RunItem[]) => (list.some((r) => r.run_id === run.run_id) ? list.map((r) => (r.run_id === run.run_id ? run : r)) : list);
    setData((d) => ({ ...d, runs: patch(d.runs) }));
    setOlder((prev) => ({ ...prev, runs: patch(prev.runs) }));
    refetchSoon();
  });

  return (
    <Page wide>
      <PageHeader title="Runs" meta={<span className="muted">Every agent execution, newest first. Sub-agent runs sit under the run that started them.</span>} />
      <div className="toolbar">
        <label className="toolbar__field">
          <span className="toolbar__label">Factory</span>
          <select className="input input--sm" value={factory} onChange={(e) => update({ factory: e.target.value })}>
            <option value="">All factories</option>
            {factories.map((f) => (
              <option key={f.uid} value={f.uid}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        <div className="chips" role="group" aria-label="State">
          <button type="button" className={state === '' ? 'chip chip--active' : 'chip'} aria-pressed={state === ''} onClick={() => update({ state: null })}>
            All
          </button>
          {STATES.map((s) => (
            <button key={s} type="button" className={state === s ? 'chip chip--active' : 'chip'} aria-pressed={state === s} onClick={() => update({ state: s })}>
              {runStateLabel(s)}
            </button>
          ))}
        </div>
        <div className="toolbar__spacer" />
        <label className="check">
          <input type="checkbox" checked={!showBenchmarks} onChange={(e) => update({ benchmarks: e.target.checked ? null : 'show' })} />
          Hide benchmark runs
        </label>
      </div>

      <div className={query.stale ? 'is-refreshing' : undefined}>
        <Async query={query} label="Loading runs">
          {(data) => {
            // The first page is refetched live; older pages may repeat a run that moved, so the first copy wins.
            const seen = new Set<string>();
            const all = [...data.runs, ...(extra?.runs ?? [])].filter((r) => (seen.has(r.run_id) ? false : (seen.add(r.run_id), true)));
            // A trial's sub-agent runs belong to the same hidden task, so hide by task.
            const benchmarkTasks = new Set(all.filter(isBenchmarkRun).map((r) => r.x_wf.task_uid));
            const runs = showBenchmarks ? all : all.filter((r) => !benchmarkTasks.has(r.x_wf.task_uid));
            const hidden = all.length - runs.length;
            const loadMore = nextCursor && (
              <button type="button" className="btn btn--sm" disabled={more.busy} onClick={() => void more.run(nextCursor)}>
                {more.busy ? 'Loading…' : 'Load more'}
              </button>
            );
            if (runs.length === 0 && hidden > 0) {
              return (
                <EmptyState
                  icon="runs"
                  title="Only benchmark runs match"
                  action={
                    <>
                      <button type="button" className="btn btn--sm" onClick={() => update({ benchmarks: 'show' })}>
                        Show benchmark runs
                      </button>
                      {loadMore}
                    </>
                  }
                >
                  {hidden === 1 ? '1 benchmark run is' : `${hidden} benchmark runs are`} hidden. Benchmark trials are listed with their benchmark run under each factory.
                </EmptyState>
              );
            }
            return runs.length === 0 ? (
              <EmptyState
                icon="runs"
                title={state || factory ? 'No runs match these filters' : 'No runs yet'}
                action={
                  state || factory ? (
                    <button type="button" className="btn btn--sm" onClick={() => update({ state: null, factory: null })}>
                      Clear filters
                    </button>
                  ) : (
                    <Link to="/new" className="btn btn--sm">
                      New request
                    </Link>
                  )
                }
              >
                {state || factory ? 'Try another state or factory.' : 'A run starts when you send a request or an automation fires.'}
              </EmptyState>
            ) : (
              <>
                <RunsTable runs={runs} showFactory={!factory} />
                {(nextCursor || hidden > 0) && (
                  <p className="table-note">
                    {nextCursor ? `Showing the most recent ${all.length} runs. ` : ''}
                    {hidden > 0 ? `${hidden} benchmark ${hidden === 1 ? 'run is' : 'runs are'} hidden. ` : ''}
                    {loadMore}
                  </p>
                )}
                <FormError error={more.error} />
              </>
            );
          }}
        </Async>
      </div>
    </Page>
  );
}
