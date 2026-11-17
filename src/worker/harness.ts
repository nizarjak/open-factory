import type { Config } from '../config.js';
import type { JudgeResult, JudgeJob, TurnResult, TurnJob } from '../core/job.js';
import type { NewRunEvent } from '../core/types.js';
import { claudeHarness } from './harness-claude.js';
import { codexHarness } from './harness-codex.js';
import { mockHarness } from './harness-mock.js';
import { nativeHarness } from './harness-native.js';

export interface TurnContext {
  /** The work item's workspace directory. */
  cwd: string;
  signal: AbortSignal;
  /** Aborted when the turn should stop but the run goes on (an interrupt). */
  interrupt: AbortSignal;
  /** Registers the function that hands a message to the agent while the turn runs. Harnesses that cannot take one do not call it. */
  onSteer(handler: (text: string) => void): void;
  emit(event: NewRunEvent): void;
  cfg: Config;
}

/** A harness runs one agent turn: it takes the job, drives a model with tools, and returns the final message. */
export interface Harness {
  runTurn(job: TurnJob, ctx: TurnContext): Promise<TurnResult>;
  /** Classifies a transcript; used by scorers. */
  judge(job: JudgeJob, ctx: { signal: AbortSignal; cfg: Config }): Promise<JudgeResult>;
}

export const HARNESSES: Record<string, Harness> = { claude: claudeHarness, codex: codexHarness, native: nativeHarness, mock: mockHarness };

/** Name a scorer's agent judge runs under. */
export const JUDGE_AGENT = 'scorer-judge';

/** The question a model router asks: which of the routes fits this request. */
export function routePrompt(job: TurnJob): { system: string; prompt: string } {
  const r = job.route!;
  return {
    system: 'You route a software task to the model best suited to it. Read the request and choose exactly one route. Respond with a single JSON object {"label": "<route label>"} and nothing else.',
    prompt: `## Routes\n${r.routes.map((x) => `- \`${x.label}\`: ${x.description}`).join('\n')}\n\n## Request\n${job.prompt.slice(0, 6000)}\n\nReturn the JSON object now.`,
  };
}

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
