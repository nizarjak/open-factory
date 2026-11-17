/** Benchmark runs as a table; each row opens the run. */
import { Link } from 'react-router-dom';
import type { BenchmarkRun } from '../../types';
import { BenchmarkStatePill } from '../../components/StatePill';
import { TimeAgo } from '../../components/ui';
import { plannedTrials, type BenchmarkRunWithDetails } from '../../lib/benchmarks';
import { formatCount } from '../../lib/format';

export function benchmarksPath(factoryUid: string): string {
  return `/f/${encodeURIComponent(factoryUid)}/benchmarks`;
}

/** A suite's UID is the `?suite=` of its page. */
export function suiteLink(factoryUid: string, suiteUid: string): string {
  return `${benchmarksPath(factoryUid)}?suite=${encodeURIComponent(suiteUid)}`;
}

export function benchmarkRunLink(factoryUid: string, run: Pick<BenchmarkRun, 'uid' | 'suite_uid'>): string {
  return `${suiteLink(factoryUid, run.suite_uid)}&run=${encodeURIComponent(run.uid)}`;
}

/** `runs` are read with their launch settings (`details`). */
export function BenchmarkRunsTable({ runs, factoryUid }: { runs: readonly BenchmarkRunWithDetails[]; factoryUid: string }) {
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
            const { configurations, scorers, x_wf_tasks: tasks, repetition_count: repetitions } = run.details;
            return (
              <tr key={run.uid}>
                <td>
                  <Link to={benchmarkRunLink(factoryUid, run)} className="table__primary">
                    {run.display_name || 'Run'}
                  </Link>
                  <div className="muted">
                    <TimeAgo ts={run.created_at} />
                  </div>
                </td>
                <td>
                  <BenchmarkStatePill state={run.state} />
                </td>
                <td>{configurations.map((c) => c.display_name).join(', ') || <span className="muted">—</span>}</td>
                <td>{scorers.map((s) => s.name).join(', ') || <span className="muted">—</span>}</td>
                <td className="num" title={`${configurations.length} configurations × ${tasks.length} tasks × ${repetitions} repetitions`}>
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
