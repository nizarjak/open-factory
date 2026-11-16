/** One scorer at a time: tasks down, configurations across, a verdict per repetition in each cell. */
import { useState } from 'react';
import type { BenchmarkRunDetail } from '../../types';
import { Mark, scoringMark } from '../../components/StatePill';
import { trialScoring } from '../../lib/benchmarks';
import { formatPercent } from '../../lib/format';

export function ScorerGrid({ detail }: { detail: BenchmarkRunDetail }) {
  const { run, trials, results } = detail;
  const scorers = run.scorers.map((s) => s.name);
  const [choice, setChoice] = useState('');
  const scorer = scorers.includes(choice) ? choice : (scorers[0] ?? '');
  const configs = run.configurations.map((c) => c.name);

  if (!scorer) return <p className="muted">This run has no scorers.</p>;

  return (
    <div className="grid-view">
      <div className="chips" role="group" aria-label="Scorer">
        {scorers.map((s) => (
          <button key={s} type="button" className={s === scorer ? 'chip chip--active' : 'chip'} aria-pressed={s === scorer} onClick={() => setChoice(s)}>
            {s}
          </button>
        ))}
      </div>
      <div className="table-wrap">
        <table className="table grid-table">
          <caption className="sr-only">
            {scorer}: one mark per repetition and the mean score, for each task under each configuration
          </caption>
          <thead>
            <tr>
              <th scope="col">Task</th>
              {configs.map((c) => (
                <th key={c} scope="col">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {run.tasks.map((task) => (
              <tr key={task.slug}>
                <th scope="row" className="grid-table__task">
                  {task.title || task.slug}
                </th>
                {configs.map((config) => {
                  const cell = results.cells.find((c) => c.task === task.slug && c.configuration === config && c.scorer === scorer);
                  const reps = trials.filter((t) => t.task === task.slug && t.configuration === config).sort((a, b) => a.repetitionIndex - b.repetitionIndex);
                  return (
                    <td key={config}>
                      <span className="grid-cell">
                        <span className="grid-cell__marks">
                          {reps.length === 0 && <span className="muted">—</span>}
                          {reps.map((t) => {
                            const s = trialScoring(t, scorer);
                            const m = scoringMark(s);
                            return <Mark key={t.id} tone={m.tone} pulse={m.pulse} label={`Repetition ${t.repetitionIndex + 1}: ${m.label}${s?.reasoning ? `. ${s.reasoning}` : ''}`} />;
                          })}
                        </span>
                        <span className="num grid-cell__mean" title={cell ? `${cell.pass} passed, ${cell.fail} failed` : undefined}>
                          {formatPercent(cell?.mean)}
                        </span>
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">All tasks</th>
              {configs.map((config) => {
                const r = results.configurations.find((x) => x.configuration === config)?.scorers[scorer];
                return (
                  <td key={config}>
                    <span className="grid-cell">
                      <span className="muted">{r ? `${r.pass} pass · ${r.fail} fail` : '—'}</span>
                      <span className="num grid-cell__mean">{formatPercent(r?.mean)}</span>
                    </span>
                  </td>
                );
              })}
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="table-note">One mark per repetition, hover for its verdict; the number is the mean score for that task. Every verdict and its reasoning is also listed with the trials above.</p>
    </div>
  );
}
