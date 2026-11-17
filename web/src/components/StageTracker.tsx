/** Progress of a task along the stage line, drawn as stations on a rail. */
import type { FactoryTaskStage } from '../types';
import { STAGES } from '../types';
import { STAGE_LABEL } from '../lib/stages';

const LINE: FactoryTaskStage[] = STAGES.filter((s) => s !== 'CANCELLED');

export function StageTracker({ stage, compact }: { stage: FactoryTaskStage; compact?: boolean }) {
  const cancelled = stage === 'CANCELLED';
  const index = LINE.indexOf(stage);
  return (
    <ol
      className={`tracker${compact ? ' tracker--compact' : ''}${cancelled ? ' tracker--cancelled' : ''}`}
      aria-label={cancelled ? 'Stage: cancelled' : `Stage: ${STAGE_LABEL[stage] ?? stage}`}
    >
      {LINE.map((s, i) => {
        // A cancelled task no longer has a position on the line; nothing is marked done.
        const status = cancelled ? 'todo' : stage === 'COMPLETE' || i < index ? 'done' : i === index ? 'current' : 'todo';
        return (
          <li key={s} className={`tracker__step tracker__step--${status}`} aria-current={status === 'current' ? 'step' : undefined}>
            <span className="tracker__mark" aria-hidden="true" />
            <span className="tracker__label">{STAGE_LABEL[s]}</span>
          </li>
        );
      })}
      {cancelled && (
        <li className="tracker__step tracker__step--cancelled" aria-current="step">
          <span className="tracker__mark" aria-hidden="true" />
          <span className="tracker__label">{STAGE_LABEL.CANCELLED}</span>
        </li>
      )}
    </ol>
  );
}
