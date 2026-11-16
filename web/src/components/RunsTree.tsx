/** Runs as an indented tree: the foreman's run with its children beneath it. */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import type { Run } from '../types';
import { useTicker } from '../hooks/misc';
import { formatCost, formatDuration, isActiveRun, plural, runDurationMs } from '../lib/format';
import { flattenRunTree } from '../lib/runs';
import { RunStatePill } from './StatePill';

export function AgentTypeTag({ type }: { type: string }) {
  return <span className="type-tag">{type.toLowerCase()}</span>;
}

/** Marks runs that are benchmark trials, so they are never mistaken for production work. */
export function BenchmarkTag({ run }: { run: Pick<Run, 'source'> }) {
  if (run.source?.kind !== 'benchmark') return null;
  return (
    <span className="type-tag type-tag--bench" title="This run is a benchmark trial, not production work">
      benchmark
    </span>
  );
}

export function RunsTree({ runs, currentRunId }: { runs: readonly Run[]; currentRunId?: string }) {
  const nodes = useMemo(() => flattenRunTree(runs), [runs]);
  const now = useTicker(runs.some(isActiveRun));
  return (
    <ul className="run-tree">
      {nodes.map(({ run, depth }) => (
        <li key={run.id}>
          <Link
            to={`/runs/${encodeURIComponent(run.id)}`}
            className={run.id === currentRunId ? 'run-node run-node--current' : 'run-node'}
            style={{ paddingLeft: 12 + Math.min(depth, 6) * 16 }}
            aria-current={run.id === currentRunId ? 'page' : undefined}
          >
            {depth > 0 && <span className="run-node__elbow" aria-hidden="true" />}
            <span className="run-node__main">
              <span className="run-node__top">
                <span className="run-node__agent">{run.agentName}</span>
                <AgentTypeTag type={run.agentType} />
                <BenchmarkTag run={run} />
              </span>
              {run.title && <span className="run-node__title">{run.title}</span>}
              <span className="run-node__stats">
                {plural(run.turns ?? 0, 'turn')} · {formatCost(run.costUsd)} · {formatDuration(runDurationMs(run, now))}
              </span>
            </span>
            <RunStatePill state={run.state} />
          </Link>
        </li>
      ))}
    </ul>
  );
}
