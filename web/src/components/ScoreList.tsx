/** Scorer results as rows: verdict, label, reasoning. Shared by the run page and Scorers. */
import { Link } from 'react-router-dom';
import type { RunScoreItem, ScorerResult } from '../types';
import { formatCost, formatDuration, parseIsoDuration, parseTime, shortId } from '../lib/format';
import { ScorePill } from './StatePill';
import { TimeAgo } from './ui';

/** One row, whichever endpoint it came from (a run's scores, or a scorer's results). */
export interface ScoreRow {
  key: string;
  status: 'scored' | 'failed' | 'in_flight';
  outcome?: 'pass' | 'fail' | null;
  label?: string | null;
  score?: number | null;
  scorerName?: string;
  runId?: string;
  /** Agent and title of the judged run, when known. */
  agentName?: string;
  runTitle?: string | null;
  manual?: boolean;
  costUsd?: number;
  /** How long the judge took, from being asked to its verdict. */
  judgeMs?: number;
  at: string;
  reason?: string;
  error?: string | null;
}

/** A row of `GET /factory/runs/:run_id/scores` (also embedded in the run detail). */
export function scoreRowOfRun(runId: string, s: RunScoreItem): ScoreRow {
  return {
    key: s.scoring_run_id ?? `${s.scorer_uid}:${s.attempted_at}`,
    status: s.attempt_status,
    outcome: s.x_wf.outcome,
    label: s.classification,
    score: s.x_wf.score,
    scorerName: s.scorer_name,
    runId,
    manual: s.trigger_source === 'manual',
    costUsd: s.x_wf.cost_usd,
    at: s.scored_at ?? s.attempted_at,
    reason: s.x_wf.reason,
    error: s.x_wf.error,
  };
}

/** A row of `GET /factory/:uid/scorers/:scorer_uid/results`. */
export function scoreRowOfResult(r: ScorerResult): ScoreRow {
  return {
    key: r.scoring_run_id ?? `${r.run_id}:${r.attempted_at}`,
    status: r.status,
    outcome: r.outcome,
    label: r.classification,
    score: r.score,
    runId: r.run_id,
    agentName: r.x_wf.agent_name,
    runTitle: r.conversation_title,
    // The judge's own run: what it cost (inference, plus compute and platform where a server charges them) and how long it took.
    costUsd: judgeCost(r.scoring_run_usage),
    judgeMs: parseIsoDuration(r.scoring_run_time),
    at: r.scored_at ?? r.attempted_at,
    reason: r.reason,
    error: r.x_wf.error,
  };
}

function judgeCost(usage: ScorerResult['scoring_run_usage']): number | undefined {
  if (!usage) return undefined;
  const parts = [usage.inference_cost_usd, usage.compute_cost_usd, usage.platform_cost_usd].filter((v): v is number => typeof v === 'number');
  return parts.length ? parts.reduce((a, b) => a + b, 0) : undefined;
}

export function ScoreList({ scores, showRun = true, showScorer = true }: { scores: readonly ScoreRow[]; showRun?: boolean; showScorer?: boolean }) {
  const sorted = scores.slice().sort((a, b) => (parseTime(b.at) ?? 0) - (parseTime(a.at) ?? 0));
  return (
    <ul className="score-list">
      {sorted.map((s) => (
        <li key={s.key} className="score">
          <div className="score__head">
            <ScorePill status={s.status} outcome={s.outcome} error={s.error} />
            {s.label && <code className="tag">{s.label}</code>}
            {s.score !== undefined && s.score !== null && (
              <span className="num" title="Score">
                {s.score}
              </span>
            )}
            {showScorer && s.scorerName && <span className="score__scorer">{s.scorerName}</span>}
            {showRun && s.runId && (
              <Link to={`/runs/${encodeURIComponent(s.runId)}?tab=scores`} title={s.runTitle ? `${s.runTitle} (${s.runId})` : s.runId}>
                {s.agentName ? `${s.agentName} ` : ''}run <code>{shortId(s.runId)}</code>
              </Link>
            )}
            {s.manual && <span className="type-tag">manual</span>}
            {s.judgeMs !== undefined && (
              <span className="num score__judge" title="Judging time: from the judge being asked to its verdict">
                judged in {formatDuration(s.judgeMs)}
              </span>
            )}
            {s.costUsd !== undefined && s.costUsd !== null && (
              <span className="num score__judge" title="Judging cost: what the judge's run cost">
                {s.judgeMs !== undefined ? 'for ' : ''}
                {formatCost(s.costUsd)}
              </span>
            )}
            <TimeAgo ts={s.at} />
          </div>
          {s.reason && <p className="score__reasoning">{s.reason}</p>}
          {s.error && <p className="score__reasoning score__reasoning--error">{s.error}</p>}
        </li>
      ))}
    </ul>
  );
}
