/** Benchmark runs as a table; each row opens the run. */
import { Link } from 'react-router-dom';
import type { BenchmarkRun } from '../../types';
import { BenchmarkStatePill } from '../../components/StatePill';
import { TimeAgo } from '../../components/ui';
import { plannedTrials } from '../../lib/benchmarks';
import { formatCount } from '../../lib/format';

export function benchmarksPath(factoryUid: string): string {
  return `/f/${encodeURIComponent(factoryUid)}/benchmarks`;
}

export function suiteLink(factoryUid: string, suite: string): string {
  return `${benchmarksPath(factoryUid)}?suite=${encodeURIComponent(suite)}`;
}

export function benchmarkRunLink(factoryUid: string, run: Pick<BenchmarkRun, 'id' | 'suite'>): string {
  return `${suiteLink(factoryUid, run.suite)}&run=${encodeURIComponent(run.id)}`;
}

export function BenchmarkRunsTable({ runs, factoryUid }: { runs: readonly BenchmarkRun[]; factoryUid: string }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">State</th>
            <th scope="col">Configurations</th>
            <th scope="col">Scorers</th>
            <th scope="col" className="num">
              Trials
            </th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => {
            const planned = plannedTrials(run);
            return (
              <tr key={run.id}>
                <td>
                  <Link to={benchmarkRunLink(factoryUid, run)} className="table__primary">
                    {run.displayName || 'Run'}
                  </Link>
                  <div className="muted">
                    <TimeAgo ts={run.createdAt} />
                  </div>
                </td>
                <td>
                  <BenchmarkStatePill state={run.state} />
                </td>
                <td>{run.configurations.map((c) => c.name).join(', ') || <span className="muted">—</span>}</td>
                <td>{run.scorers.map((s) => s.name).join(', ') || <span className="muted">—</span>}</td>
                <td className="num" title={`${run.configurations.length} configurations × ${run.tasks.length} tasks × ${run.repetitionCount} repetitions`}>
                  {formatCount(run.execution.completed)} / {formatCount(planned)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
