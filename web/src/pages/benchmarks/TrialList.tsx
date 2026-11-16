/** The trials of one configuration, grouped by task and ordered by repetition. */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { BenchmarkRun, BenchmarkTrial } from '../../types';
import { DiffView } from '../../components/DiffView';
import { Icon } from '../../components/Icon';
import { TrialScoringPill, TrialStatePill } from '../../components/StatePill';
import { trialsByTask } from '../../lib/benchmarks';
import { formatCompact, formatCost, formatDuration, plural } from '../../lib/format';

function Trial({ trial }: { trial: BenchmarkTrial }) {
  const [open, setOpen] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const hasDiff = Boolean(trial.diff?.trim());
  return (
    <li className="trial">
      <div className="trial__row">
        <button type="button" className="trial__toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
          <span className="trial__rep">Repetition {trial.repetitionIndex + 1}</span>
        </button>
        <TrialStatePill state={trial.state} />
        <span className="trial__scores">
          {trial.scoring.map((s) => (
            <span key={s.scorer} className="trial__score">
              <span className="muted">{s.scorer}</span>
              <TrialScoringPill scoring={s} />
              {s.label && <code>{s.label}</code>}
            </span>
          ))}
        </span>
        <span className="trial__facts">
          <span className="num" title={`Execution ${formatCost(trial.spend.executionUsd)} + judging ${formatCost(trial.spend.judgingUsd)}`}>
            {formatCost(trial.spend.combinedUsd)}
          </span>
          <span className="num" title="Wall time">
            {trial.wallTimeS == null ? '—' : formatDuration(trial.wallTimeS * 1000)}
          </span>
          <span title={`${formatCompact(trial.inputTokens)} input / ${formatCompact(trial.outputTokens)} output tokens`}>{plural(trial.agentRuns ?? 0, 'agent run')}</span>
          {trial.runId && <Link to={`/runs/${encodeURIComponent(trial.runId)}`}>open run</Link>}
        </span>
      </div>
      {open && (
        <div className="trial__body">
          {trial.error && (
            <p className="form-error" role="alert">
              {trial.error}
            </p>
          )}
          {trial.state === 'BLOCKED' && <p className="muted">The agent stopped at a human gate. What it had produced by then was scored.</p>}
          {trial.scoring.length === 0 ? (
            <p className="muted">No scorer is attached to this trial.</p>
          ) : (
            <ul className="trial__reasons">
              {trial.scoring.map((s) => (
                <li key={s.scorer}>
                  <div className="trial__reason-head">
                    <strong>{s.scorer}</strong>
                    <TrialScoringPill scoring={s} />
                    {s.label && <code className="tag">{s.label}</code>}
                    {s.score != null && (
                      <span className="num" title="Score">
                        {s.score}
                      </span>
                    )}
                  </div>
                  {s.reasoning && <p className="trial__reasoning">{s.reasoning}</p>}
                  {s.error && <p className="trial__reasoning form-error">{s.error}</p>}
                  {!s.reasoning && !s.error && s.state === 'not_scoreable' && <p className="trial__reasoning muted">Not scoreable: the trial failed or was cancelled, so there is nothing to judge.</p>}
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
                  <DiffView diff={trial.diff ?? ''} />
                </div>
              )}
            </>
          ) : (
            <p className="muted">{trial.state === 'PENDING' || trial.state === 'RUNNING' ? 'The diff is captured when the trial is judged.' : 'This trial left no changes in its workspace.'}</p>
          )}
        </div>
      )}
    </li>
  );
}

export function TrialList({ run, trials, configuration }: { run: BenchmarkRun; trials: readonly BenchmarkTrial[]; configuration: string }) {
  const byTask = trialsByTask(trials, configuration);
  if (byTask.size === 0) return <p className="muted trial-empty">No trials have been created for this configuration yet.</p>;
  // Tasks in the order the run lists them; anything unexpected goes last.
  const order = [...run.tasks.map((t) => t.slug).filter((slug) => byTask.has(slug)), ...[...byTask.keys()].filter((slug) => !run.tasks.some((t) => t.slug === slug))];
  return (
    <div className="trial-groups">
      {order.map((slug) => {
        const list = byTask.get(slug) ?? [];
        const title = run.tasks.find((t) => t.slug === slug)?.title || list[0]?.taskTitle || slug;
        return (
          <section key={slug} className="trial-group" aria-label={`Task: ${title}`}>
            <h4 className="trial-group__title">{title}</h4>
            <ul className="trial-list">
              {list.map((t) => (
                <Trial key={t.id} trial={t} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
