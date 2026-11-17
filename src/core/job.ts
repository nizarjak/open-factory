/**
 * The contract between the control plane and workers. A job is self-contained: a worker
 * needs nothing but the job and network access to the control plane to execute it, which
 * is what lets the same worker run in-process locally and in a container in the cloud.
 */
import type { Inference } from './inference.js';
import type { CommandPolicy } from './policy.js';
import type { AgentType, DefinitionFile, NewRunEvent } from './types.js';

export interface JobRepository {
  owner: string;
  name: string;
  /** Local repository on the control plane's machine (only meaningful to a co-located worker). */
  path?: string;
  url?: string;
  /** Commit to start from instead of the repository's current head (benchmark tasks). */
  ref?: string;
}

export interface TurnJob {
  kind: 'turn';
  runId: string;
  factoryUid: string;
  taskId: string;
  /** Names the workspace directory. The task's UID, unless the task took over another task's conversation. */
  workspaceId: string;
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
    repositories: JobRepository[];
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
  /** The endpoint that serves the model, when it is not the harness's own provider. */
  inference?: Inference;
  /** Set when the turn is a scorer's agent judge: the labels its verdict may carry. */
  judge?: { labels: string[] };
  /** The team's rules for shell commands, when it has any. */
  commands?: CommandPolicy;
  /**
   * Set on a run's first turn when its model is a router: the harness classifies the request
   * into one of `routes` and runs on that route's model (`fallback` when it cannot decide).
   */
  route?: { router: string; kind: 'complexity' | 'prompt'; routes: { label: string; description: string; model: string; effort?: string; inference?: Inference }[]; fallback: { model: string; effort?: string } };
  /** From the job's runner: the container image and size for sandboxed backends. */
  sandbox?: { image?: string; vcpus?: number; memoryGb?: number };
  /** Present when a network policy applies: the only hosts the run may reach. */
  network?: { allowed: string[] };
  env: Record<string, string>;
  /** Factory tools endpoint and the run's bearer token. */
  mcp: { url: string; token: string };
  /** Additional MCP servers granted by the definition. */
  mcpServers: Record<string, unknown>;
}

export interface JudgeJob {
  kind: 'judge';
  scoreId: string;
  harness: string;
  model: string;
  system: string;
  prompt: string;
  labels: string[];
  inference?: Inference;
  /**
   * Present when the scorer gives its judge tools: the judge then runs as an agent turn with
   * these, and with read-only factory tools for the run it is judging.
   */
  agent?: { env: Record<string, string>; mcpServers: Record<string, unknown>; mcp: { url: string; token: string }; sandbox?: TurnJob['sandbox'] };
  /** When set, the worker appends what changed in this workspace to the evidence and returns it. */
  workspace?: { workspaceId: string; repositories: string[] };
}

/** Removes a finished benchmark trial's workspace and its branches. */
export interface CleanupJob {
  kind: 'cleanup';
  workspaceId: string;
  repositories: JobRepository[];
  branch: string;
}

export type Job = TurnJob | JudgeJob | CleanupJob;

export interface TurnResult {
  ok: boolean;
  result?: string;
  error?: string;
  sessionId?: string;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** The route a model router chose for this run, when the job carried one. */
  routed?: { label: string; model: string; effort?: string; inference?: Inference };
  /** The turn was stopped on request (`interrupt`) without ending the run. */
  interrupted?: boolean;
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
  /** Tool calls an agent judge made. */
  toolCalls?: number;
}

/** What the control plane tells a worker each time it reports on a running turn. */
export interface TurnControl {
  /** The run was cancelled: abort it. */
  cancel: boolean;
  /** Stop the current turn but keep the run. */
  interrupt?: boolean;
  /** Messages a person sent while the turn runs, to hand to the agent now (live steering). */
  messages?: string[];
}

export interface WorkerApi {
  /** `worker`: the pool the worker belongs to and its operating system, which decide what it may take. */
  claim(workerId: string, worker?: { host?: string; os?: string }): Promise<Job | undefined>;
  appendEvents(runId: string, events: NewRunEvent[]): Promise<TurnControl>;
  finishTurn(runId: string, result: TurnResult): Promise<void>;
  finishJudge(scoreId: string, result: JudgeResult): Promise<void>;
}
