/** The trials of one configuration, grouped by task and ordered by repetition. */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { DiffView } from '../../components/DiffView';
import { Icon } from '../../components/Icon';
import { RunStatePill, TrialScoringPill, TrialStatePill } from '../../components/StatePill';
import { trialsByTask, type BenchmarkRunWithDetails, type BenchmarkTrialWithResults } from '../../lib/benchmarks';
import { formatCompact, formatCost, formatDuration, plural } from '../../lib/format';

function Trial({ trial }: { trial: BenchmarkTrialWithResults }) {
  const [open, setOpen] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const { scoring, metrics, spend } = trial.results;
  const diff = trial.x_wf.diff ?? '';
  const hasDiff = Boolean(diff.trim());
  const error = trial.details?.status_message;
  // Every time the trial was run: a failed trial is run again from the start before it counts as failed.
  const attempts = trial.details?.attempts ?? [];
  const attemptCount = Math.max(trial.attempt_count ?? 1, attempts.length);
  return (
    <li className="trial">
      <div className="trial__row">
        <button type="button" className="trial__toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
          <span className="trial__rep">Repetition {trial.repetition_index + 1}</span>
        </button>
        <TrialStatePill state={trial.state} blocked={trial.x_wf.blocked} />
        <span className="trial__scores">
          {scoring.map((s) => (
            <span key={s.scorer_uid} className="trial__score">
              <span className="muted">{s.name}</span>
              <TrialScoringPill scoring={s} />
              {s.label && <code>{s.label}</code>}
            </span>
          ))}
        </span>
        <span className="trial__facts">
          <span className="num" title={`Execution ${formatCost(spend.execution.cost_usd)} + judging ${formatCost(spend.judging.cost_usd)}`}>
            {formatCost(spend.combined.cost_usd)}
          </span>
          <span className="num" title="Wall time">
            {/* The API sends 0 until the trial's run has a duration. */}
            {metrics.wall_time_s > 0 ? formatDuration(metrics.wall_time_s * 1000) : '—'}
          </span>
          <span title={`${formatCompact(metrics.input_tokens)} input / ${formatCompact(metrics.output_tokens)} output tokens`}>{plural(metrics.agent_runs ?? 0, 'agent run')}</span>
          {attemptCount > 1 && <span title="The trial failed and was run again from the start; open it to see each attempt">{plural(attemptCount, 'attempt')}</span>}
          {trial.current_agent_run_id && <Link to={`/runs/${encodeURIComponent(trial.current_agent_run_id)}`}>open run</Link>}
        </span>
      </div>
      {open && (
        <div className="trial__body">
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          {trial.x_wf.blocked && <p className="muted">The agent stopped at a human gate. What it had produced by then was scored.</p>}
          {(attemptCount > 1 || attempts.length > 0) && (
            <div className="trial__attempts">
              <span className="eyebrow">{plural(attemptCount, 'attempt')}</span>
              {attempts.length === 0 ? (
                <span className="muted">The runs of the attempts are not listed.</span>
              ) : (
                <ol className="plain-list trial__attempt-list">
                  {attempts.map((a) => (
                    <li key={`${a.attempt_number}:${a.agent_run_id}`}>
                      <span className="muted">Attempt {a.attempt_number}</span>
                      <RunStatePill state={a.state} />
                      <Link to={`/runs/${encodeURIComponent(a.agent_run_id)}`} title={a.agent_run_id}>
                        open run
                      </Link>
                      {a.agent_run_id === trial.current_agent_run_id && attempts.length > 1 && <span className="muted">the one that counts</span>}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}
          {scoring.length === 0 ? (
            <p className="muted">No scorer is attached to this trial.</p>
          ) : (
            <ul className="trial__reasons">
              {scoring.map((s) => (
                <li key={s.scorer_uid}>
                  <div className="trial__reason-head">
                    <strong>{s.name}</strong>
                    <TrialScoringPill scoring={s} />
                    {s.label && <code className="tag">{s.label}</code>}
                    {s.score != null && (
                      <span className="num" title="Score">
                        {s.score}
                      </span>
                    )}
                  </div>
                  {s.x_wf.reason && <p className="trial__reasoning">{s.x_wf.reason}</p>}
                  {s.x_wf.error && <p className="trial__reasoning form-error">{s.x_wf.error}</p>}
                  {!s.x_wf.reason && !s.x_wf.error && s.state === 'not_scoreable' && (
                    <p className="trial__reasoning muted">Not scoreable: the trial failed or was cancelled, so there is nothing to judge.</p>
                  )}
                </li>
              ))}
            </ul>
          )}
          {hasDiff ? (
            <>
              <button type="button" className="btn btn--sm" aria-expanded={showDiff} onClick={() => setShowDiff((d) => !d)}>
                {showDiff ? 'Hide diff' : 'View what it changed'}
              </button>
              {showDiff && (
                <div className="trial__diff">
                  <DiffView diff={diff} />
                </div>
              )}
            </>
          ) : (
            <p className="muted">{trial.state === 'pending' || trial.state === 'running' ? 'The diff is captured when the trial is judged.' : 'This trial left no changes in its workspace.'}</p>
          )}
        </div>
      )}
    </li>
  );
}

export function TrialList({ run, trials, configurationUid }: { run: BenchmarkRunWithDetails; trials: readonly BenchmarkTrialWithResults[]; configurationUid: string }) {
  const byTask = trialsByTask(trials, configurationUid);
  if (byTask.size === 0) return <p className="muted trial-empty">No trials have been created for this configuration yet.</p>;
  const tasks = run.details.x_wf_tasks;
  // Tasks in the order the run lists them; anything unexpected goes last.
  const order = [...tasks.map((t) => t.uid).filter((uid) => byTask.has(uid)), ...[...byTask.keys()].filter((uid) => !tasks.some((t) => t.uid === uid))];
  return (
    <div className="trial-groups">
      {order.map((taskUid) => {
        const list = byTask.get(taskUid) ?? [];
        const title = tasks.find((t) => t.uid === taskUid)?.title || list[0]?.task_title || 'Untitled task';
        return (
          <section key={taskUid} className="trial-group" aria-label={`Task: ${title}`}>
            <h4 className="trial-group__title">{title}</h4>
            <ul className="trial-list">
              {list.map((t) => (
                <Trial key={t.uid} trial={t} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
