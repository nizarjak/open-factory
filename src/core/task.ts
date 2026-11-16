/**
 * The contract between the control plane and workers. A task is self-contained: a worker
 * needs nothing but the task and network access to the control plane to execute it, which
 * is what lets the same worker run in-process locally and in a container in the cloud.
 */
import type { AgentType, DefinitionFile, NewRunEvent } from './types.js';

export interface TaskRepository {
  owner: string;
  name: string;
  /** Local repository on the control plane's machine (only meaningful to a co-located worker). */
  path?: string;
  url?: string;
  /** Commit to start from instead of the repository's current head (benchmark tasks). */
  ref?: string;
}

export interface TurnTask {
  kind: 'turn';
  runId: string;
  factoryUid: string;
  workItemId: string;
  agentName: string;
  agentType: AgentType;
  harness: string;
  model: string;
  effort?: string;
  systemPrompt: string;
  /** The messages delivered to the agent this turn. */
  prompt: string;
  /** Present when continuing an earlier conversation of this run. */
  sessionId?: string;
  workspace: {
    repositories: TaskRepository[];
    /** Branch created for this work item in every repository. */
    branch: string;
    setupCommands: string[];
    skills: { name: string; files: DefinitionFile[] }[];
    /**
     * The factory's own definition files, checked out as ./factory-definition so an agent can
     * propose changes to them. Edits found there when a turn ends go to a person for review.
     */
    definition: DefinitionFile[];
  };
  env: Record<string, string>;
  /** Factory tools endpoint and the run's bearer token. */
  mcp: { url: string; token: string };
  /** Additional MCP servers granted by the definition. */
  mcpServers: Record<string, unknown>;
}

export interface JudgeTask {
  kind: 'judge';
  scoreId: string;
  harness: string;
  model: string;
  system: string;
  prompt: string;
  labels: string[];
  /** When set, the worker appends what changed in this workspace to the evidence and returns it. */
  workspace?: { workItemId: string; repositories: string[] };
}

/** Removes a finished benchmark trial's workspace and its branches. */
export interface CleanupTask {
  kind: 'cleanup';
  workItemId: string;
  repositories: TaskRepository[];
  branch: string;
}

export type Task = TurnTask | JudgeTask | CleanupTask;

export interface TurnResult {
  ok: boolean;
  result?: string;
  error?: string;
  sessionId?: string;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Files under ./factory-definition that differ from what the workspace was given. */
  definitionChanges?: { files: DefinitionFile[]; deleted: string[] };
}

export interface JudgeResult {
  ok: boolean;
  label?: string;
  reasoning?: string;
  error?: string;
  costUsd?: number;
  /** Workspace diff the judge was shown, kept with the trial. */
  evidence?: string;
}

export interface WorkerApi {
  claim(workerId: string): Promise<Task | undefined>;
  /** Returns `cancel: true` when the run was cancelled and the worker should abort it. */
  appendEvents(runId: string, events: NewRunEvent[]): Promise<{ cancel: boolean }>;
  finishTurn(runId: string, result: TurnResult): Promise<void>;
  finishJudge(scoreId: string, result: JudgeResult): Promise<void>;
}
