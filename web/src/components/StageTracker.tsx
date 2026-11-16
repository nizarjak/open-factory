/** Progress of a work item along the stage line, drawn as stations on a rail. */
import type { Stage } from '../types';
import { STAGES } from '../types';

const LINE: Stage[] = STAGES.filter((s) => s !== 'CANCELLED');

export function StageTracker({ stage, compact }: { stage: Stage; compact?: boolean }) {
  const cancelled = stage === 'CANCELLED';
  const index = LINE.indexOf(stage);
  return (
    <ol
      className={`tracker${compact ? ' tracker--compact' : ''}${cancelled ? ' tracker--cancelled' : ''}`}
      aria-label={cancelled ? 'Stage: cancelled' : `Stage: ${stage}`}
    >
      {LINE.map((s, i) => {
        // A cancelled item no longer has a position on the line; nothing is marked done.
        const status = cancelled ? 'todo' : stage === 'COMPLETE' || i < index ? 'done' : i === index ? 'current' : 'todo';
        return (
          <li key={s} className={`tracker__step tracker__step--${status}`} aria-current={status === 'current' ? 'step' : undefined}>
            <span className="tracker__mark" aria-hidden="true" />
            <span className="tracker__label">{s}</span>
          </li>
        );
      })}
      {cancelled && (
        <li className="tracker__step tracker__step--cancelled" aria-current="step">
          <span className="tracker__mark" aria-hidden="true" />
          <span className="tracker__label">CANCELLED</span>
        </li>
      )}
    </ol>
  );
}
