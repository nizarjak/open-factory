/** Runs as an indented tree: the foreman's run with its children beneath it. */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import type { RunItem } from '../types';
import { useTicker } from '../hooks/misc';
import { formatCost, formatDuration, isWorkingRun, plural, runDurationMs } from '../lib/format';
import { flattenRunTree, isBenchmarkRun, runAgent, runCost } from '../lib/runs';
import { RunStatePill } from './StatePill';

export function AgentTypeTag({ type }: { type: string }) {
  return <span className="type-tag">{type.toLowerCase()}</span>;
}

/** Marks runs that are benchmark trials, so they are never mistaken for production work. */
export function BenchmarkTag({ run }: { run: Pick<RunItem, 'source'> }) {
  if (!isBenchmarkRun(run)) return null;
  return (
    <span className="type-tag type-tag--bench" title="This run is a benchmark trial, not production work">
      benchmark
    </span>
  );
}

export function RunsTree({ runs, currentRunId }: { runs: readonly RunItem[]; currentRunId?: string }) {
  const nodes = useMemo(() => flattenRunTree(runs), [runs]);
  const now = useTicker(runs.some(isWorkingRun));
  return (
    <ul className="run-tree">
      {nodes.map(({ run, depth }) => (
        <li key={run.run_id}>
          <Link
            to={`/runs/${encodeURIComponent(run.run_id)}`}
            className={run.run_id === currentRunId ? 'run-node run-node--current' : 'run-node'}
            style={{ paddingLeft: 12 + Math.min(depth, 6) * 16 }}
            aria-current={run.run_id === currentRunId ? 'page' : undefined}
          >
            {depth > 0 && <span className="run-node__elbow" aria-hidden="true" />}
            <span className="run-node__main">
              <span className="run-node__top">
                <span className="run-node__agent">{runAgent(run)}</span>
                <AgentTypeTag type={run.x_wf.agent_type} />
                <BenchmarkTag run={run} />
              </span>
              {run.title && <span className="run-node__title">{run.title}</span>}
              <span className="run-node__stats">
                {plural(run.x_wf.turns ?? 0, 'turn')} · {formatCost(runCost(run))} · {formatDuration(runDurationMs(run, now))}
              </span>
            </span>
            <RunStatePill state={run.state} />
          </Link>
        </li>
      ))}
    </ul>
  );
}
