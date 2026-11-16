/** All runs across factories, children grouped under their parent run. */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import type { Run, RunState } from '../types';
import { api } from '../api/api';
import { AgentTypeTag, BenchmarkTag } from '../components/RunsTree';
import { RunStatePill, runStateLabel } from '../components/StatePill';
import { Async, EmptyState, Page, PageHeader, TimeAgo } from '../components/ui';
import { useDebouncedCallback, useTicker, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { formatCost, formatCount, formatDuration, isActiveRun, runDurationMs, shortId } from '../lib/format';
import { flattenRunTree } from '../lib/runs';
import { useLiveEvent } from '../live/hooks';
import { useFactories } from '../state/factories';

const STATES: RunState[] = ['QUEUED', 'INPROGRESS', 'WAITING', 'SUCCEEDED', 'FAILED', 'CANCELLED'];
const LIMIT = 200;

function parseState(value: string | null): RunState | '' {
  return STATES.find((s) => s === value) ?? '';
}

function RunsTable({ runs, showFactory }: { runs: Run[]; showFactory: boolean }) {
  const { nameOf } = useFactories();
  const nodes = useMemo(() => flattenRunTree(runs, 'desc'), [runs]);
  const now = useTicker(runs.some(isActiveRun));
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">State</th>
            {showFactory && <th scope="col">Factory</th>}
            <th scope="col">Work item</th>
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
            <tr key={run.id} className={depth > 0 ? 'table__child' : undefined}>
              <td>
                <div className="run-cell" style={{ paddingLeft: Math.min(depth, 6) * 18 }}>
                  {depth > 0 && <span className="run-node__elbow" aria-hidden="true" />}
                  <div className="run-cell__text">
                    <Link to={`/runs/${encodeURIComponent(run.id)}`} className="run-cell__link">
                      <span className="run-cell__agent">{run.agentName}</span>
                      <AgentTypeTag type={run.agentType} />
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
                  <Link to={`/f/${encodeURIComponent(run.factoryUid)}`}>{nameOf(run.factoryUid)}</Link>
                </td>
              )}
              <td>
                {run.workItemId ? (
                  <Link to={`/work/${encodeURIComponent(run.workItemId)}`} title={run.workItemId}>
                    <code>{shortId(run.workItemId)}</code>
                  </Link>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td className="num">{formatCount(run.turns)}</td>
              <td className="num">{formatCost(run.costUsd)}</td>
              <td className="num">{formatDuration(runDurationMs(run, now))}</td>
              <td>
                <TimeAgo ts={run.startedAt ?? run.createdAt} />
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
    async (signal) => (await api.runs({ factory, state: state || undefined, limit: LIMIT }, signal)).runs ?? [],
    { keepPrevious: true },
  );
  const refetchSoon = useDebouncedCallback(query.refetch, 700);
  const { setData } = query;
  useLiveEvent((event) => {
    if (event.type !== 'run') return;
    const run = event.run;
    // Patch rows already on screen right away; let a refetch sort out membership.
    setData((list) => (list.some((r) => r.id === run.id) ? list.map((r) => (r.id === run.id ? run : r)) : list));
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
          {(all) => {
            // A trial's sub-agent runs belong to the same hidden work item, so hide by work item.
            const benchmarkWorkItems = new Set(all.filter((r) => r.source?.kind === 'benchmark').map((r) => r.workItemId));
            const runs = showBenchmarks ? all : all.filter((r) => !benchmarkWorkItems.has(r.workItemId));
            const hidden = all.length - runs.length;
            if (runs.length === 0 && hidden > 0) {
              return (
                <EmptyState
                  icon="runs"
                  title="Only benchmark runs match"
                  action={
                    <button type="button" className="btn btn--sm" onClick={() => update({ benchmarks: 'show' })}>
                      Show benchmark runs
                    </button>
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
                {(all.length >= LIMIT || hidden > 0) && (
                  <p className="table-note">
                    {all.length >= LIMIT ? `Showing the most recent ${LIMIT} runs. Filter to narrow down. ` : ''}
                    {hidden > 0 ? `${hidden} benchmark ${hidden === 1 ? 'run is' : 'runs are'} hidden.` : ''}
                  </p>
                )}
              </>
            );
          }}
        </Async>
      </div>
    </Page>
  );
}
