import type { FactoryTask, FactoryTaskStage } from '../types';

/** Stage names as Warp's dashboard shows them. The wire values stay TRIAGE, SPEC, ... */
export const STAGE_LABEL: Record<FactoryTaskStage, string> = {
  TRIAGE: 'Triage',
  SPEC: 'Planning',
  IMPLEMENT: 'Building',
  REVIEW: 'Reviewing',
  COMPLETE: 'Complete',
  CANCELLED: 'Cancelled',
};

export function stageLabel(stage: string): string {
  return STAGE_LABEL[stage as FactoryTaskStage] ?? stage;
}

export function isFinishedStage(stage: string): boolean {
  return stage === 'COMPLETE' || stage === 'CANCELLED';
}

/** `linear:PAY-123` for a task that came from a ticket. The server files every other task under an `adhoc` reference, which is not a ticket. */
export function ticketRef(task: Pick<FactoryTask, 'ticket_source' | 'ticket_id'>): string | undefined {
  if (!task.ticket_source || !task.ticket_id || task.ticket_source === 'adhoc') return undefined;
  return `${task.ticket_source}:${task.ticket_id}`;
}
