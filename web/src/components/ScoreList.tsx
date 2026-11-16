/** Scorer results as rows: verdict, label, reasoning. Shared by the run page and Scorers. */
import { Link } from 'react-router-dom';
import type { Score } from '../types';
import { formatCost, parseTime, shortId } from '../lib/format';
import { ScorePill } from './StatePill';
import { TimeAgo } from './ui';

export function ScoreList({ scores, showRun = true, showScorer = true }: { scores: readonly Score[]; showRun?: boolean; showScorer?: boolean }) {
  const sorted = scores.slice().sort((a, b) => (parseTime(b.createdAt) ?? 0) - (parseTime(a.createdAt) ?? 0));
  return (
    <ul className="score-list">
      {sorted.map((s) => (
        <li key={s.id} className="score">
          <div className="score__head">
            <ScorePill score={s} />
            {s.label && <code className="tag">{s.label}</code>}
            {s.score !== undefined && s.score !== null && (
              <span className="num" title="Score">
                {s.score}
              </span>
            )}
            {showScorer && <span className="score__scorer">{s.scorer}</span>}
            {showRun && (
              <Link to={`/runs/${encodeURIComponent(s.runId)}?tab=scores`} title={s.runId}>
                run <code>{shortId(s.runId)}</code>
              </Link>
            )}
            {s.benchmarkRunId && (
              <Link className="type-tag type-tag--bench" to={`/f/${encodeURIComponent(s.factoryUid)}/benchmarks?run=${encodeURIComponent(s.benchmarkRunId)}`}>
                benchmark
              </Link>
            )}
            {s.trigger === 'manual' && <span className="type-tag">manual</span>}
            {s.reviewedBy && (
              <Link to={`/work/${encodeURIComponent(s.reviewedBy)}`} title="A self-improvement run picked up this failure">
                picked up by self-improvement
              </Link>
            )}
            {s.costUsd !== undefined && s.costUsd !== null && (
              <span className="num" title="Cost of the judge call">
                {formatCost(s.costUsd)}
              </span>
            )}
            <TimeAgo ts={s.finishedAt ?? s.createdAt} />
          </div>
          {s.reasoning && <p className="score__reasoning">{s.reasoning}</p>}
          {s.error && <p className="score__reasoning score__reasoning--error">{s.error}</p>}
        </li>
      ))}
    </ul>
  );
}
