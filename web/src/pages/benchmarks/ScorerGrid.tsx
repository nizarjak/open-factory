/** One scorer at a time: tasks down, configurations across, a verdict per repetition in each cell. */
import { useState } from 'react';
import { Mark, scoringMark } from '../../components/StatePill';
import { cellMetrics, scorerMetrics, trialScoring, type BenchmarkRunData } from '../../lib/benchmarks';
import { formatPercent } from '../../lib/format';

export function ScorerGrid({ detail }: { detail: BenchmarkRunData }) {
  const { run, trials, results } = detail;
  const { scorers, configurations: configs, x_wf_tasks: tasks } = run.details;
  /** UID of the scorer on show. */
  const [choice, setChoice] = useState('');
  const scorer = scorers.find((s) => s.scorer_uid === choice) ?? scorers[0];

  if (!scorer) return <p className="muted">This run has no scorers.</p>;

  return (
    <div className="grid-view">
      <div className="chips" role="group" aria-label="Scorer">
        {scorers.map((s) => (
          <button
            key={s.scorer_uid}
            type="button"
            className={s.scorer_uid === scorer.scorer_uid ? 'chip chip--active' : 'chip'}
            aria-pressed={s.scorer_uid === scorer.scorer_uid}
            onClick={() => setChoice(s.scorer_uid)}
          >
            {s.name}
          </button>
        ))}
      </div>
      <div className="table-wrap">
        <table className="table grid-table">
          <caption className="sr-only">
            {scorer.name}: one mark per repetition and the mean score, for each task under each configuration
          </caption>
          <thead>
            <tr>
              <th scope="col">Task</th>
              {configs.map((c) => (
                <th key={c.uid} scope="col">
                  {c.display_name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {tasks.map((task) => (
              <tr key={task.uid}>
                <th scope="row" className="grid-table__task">
                  {task.title || 'Untitled task'}
                </th>
                {configs.map((config) => {
                  const cell = cellMetrics(results, task.uid, config.uid, scorer.scorer_uid);
                  const reps = trials.filter((t) => t.task_uid === task.uid && t.configuration_uid === config.uid).sort((a, b) => a.repetition_index - b.repetition_index);
                  return (
                    <td key={config.uid}>
                      <span className="grid-cell">
                        <span className="grid-cell__marks">
                          {reps.length === 0 && <span className="muted">—</span>}
                          {reps.map((t) => {
                            const s = trialScoring(t, scorer.scorer_uid);
                            const m = scoringMark(s);
                            return <Mark key={t.uid} tone={m.tone} pulse={m.pulse} label={`Repetition ${t.repetition_index + 1}: ${m.label}${s?.x_wf.reason ? `. ${s.x_wf.reason}` : ''}`} />;
                          })}
                        </span>
                        <span className="num grid-cell__mean" title={cell ? `${cell.x_wf.pass} passed, ${cell.x_wf.fail} failed` : undefined}>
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
                const r = scorerMetrics(results, config.uid, scorer.scorer_uid);
                return (
                  <td key={config.uid}>
                    <span className="grid-cell">
                      <span className="muted">{r ? `${r.outcomes.pass} pass · ${r.outcomes.fail} fail` : '—'}</span>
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
