import type { Config } from '../config.js';
import type { JudgeResult, JudgeTask, TurnResult, TurnTask } from '../core/task.js';
import type { NewRunEvent } from '../core/types.js';
import { claudeHarness } from './harness-claude.js';
import { mockHarness } from './harness-mock.js';

export interface TurnContext {
  /** The work item's workspace directory. */
  cwd: string;
  signal: AbortSignal;
  emit(event: NewRunEvent): void;
  cfg: Config;
}

/** A harness runs one agent turn: it takes the task, drives a model with tools, and returns the final message. */
export interface Harness {
  runTurn(task: TurnTask, ctx: TurnContext): Promise<TurnResult>;
  /** Classifies a transcript; used by scorers. */
  judge(task: JudgeTask, ctx: { signal: AbortSignal; cfg: Config }): Promise<JudgeResult>;
}

export const HARNESSES: Record<string, Harness> = { claude: claudeHarness, mock: mockHarness };

/** Pulls the first JSON object out of a model reply. */
export function extractJson(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}
