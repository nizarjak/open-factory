/**
 * The control plane's own records and the types its modules exchange. What goes over HTTP is
 * defined separately in src/api/types.ts and produced from these by src/server/wire.ts.
 */

/**
 * Internal run states. On the wire these become Warp's RunState: WAITING (idle while child
 * runs work) is reported as INPROGRESS, and BLOCKED means a person has to answer or approve.
 */
export type RunState = 'QUEUED' | 'INPROGRESS' | 'WAITING' | 'BLOCKED' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';

/** Warp's FactoryTaskStage. A task starts in TRIAGE; a handed-off change waits in REVIEW. */
export type Stage = 'TRIAGE' | 'SPEC' | 'IMPLEMENT' | 'REVIEW' | 'COMPLETE' | 'CANCELLED';
export const STAGES: Stage[] = ['TRIAGE', 'SPEC', 'IMPLEMENT', 'REVIEW', 'COMPLETE', 'CANCELLED'];
export const TERMINAL_STAGES: Stage[] = ['COMPLETE', 'CANCELLED'];

/** Who is acting: a person, or an API key acting for the team. */
export interface Principal {
  type: 'user' | 'service_account';
  uid: string;
  displayName?: string;
  email?: string;
}

export type AgentType = 'FOREMAN' | 'TRIAGE' | 'SPEC' | 'IMPLEMENT' | 'REVIEW' | 'VERIFY' | 'CUSTOM';

/** Where a piece of work came from. */
export interface Source {
  /** `benchmark` work is a trial of a benchmark run; it is kept out of Home, work-item lists and work-item metrics. */
  kind: 'chat' | 'api' | 'cli' | 'mcp' | 'automation' | 'benchmark';
  provider?: string;
  event?: string;
  automation?: string;
  /** Stable reference to the originating object, e.g. `github:acme/api#42`. */
  ref?: string;
  url?: string;
  actor?: string;
}

/** A factory task (the docs' "work item"): one request, bound to the conversation of its root run. */
export interface Task {
  /** Public UID. */
  id: string;
  factoryUid: string;
  /** Conversation of the root run. */
  conversationId: string;
  /** The run the task was created from. Never changes; `rootRunId` is the current top-level run. */
  runId: string;
  rootRunId: string;
  title: string;
  description?: string;
  prompt: string;
  stage: Stage;
  source: Source;
  /** `<source>:<id>`, e.g. `linear:PAY-123`; minted as `adhoc:<id>` when the caller gave none. */
  ticketRef?: string;
  ticketUrl?: string;
  createdBy?: Principal;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  /** Soft delete: hidden from reads, the conversation may be bound to a new task. */
  deletedAt?: string;
  /** Set when the task took over the conversation of a deleted one: it keeps that task's workspace and branch. */
  workspaceId?: string;
}

export interface Run {
  id: string;
  factoryUid: string;
  taskId: string;
  /** One conversation per run: follow-ups continue it. */
  conversationId: string;
  parentRunId?: string;
  /** Top-level run of the orchestration tree (its own id for a root run). */
  rootRunId: string;
  createdBy?: Principal;
  agentName: string;
  agentType: AgentType;
  title: string;
  prompt: string;
  state: RunState;
  harness: string;
  model: string;
  effort?: string;
  sessionId?: string;
  turns: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  result?: string;
  error?: string;
  metadata: Record<string, string>;
  source: Source;
  workerId?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  endedAt?: string;
}

export interface RunEvent {
  id: number;
  runId: string;
  ts: string;
  type: 'user' | 'assistant' | 'thinking' | 'tool_call' | 'tool_result' | 'status' | 'error' | 'system';
  text?: string;
  tool?: { id?: string; name: string; input?: unknown; output?: string; isError?: boolean };
}
export type NewRunEvent = Omit<RunEvent, 'id' | 'runId' | 'ts'> & { ts?: string };

/** The human-facing conversation of a work item (requester <-> foreman). */
export interface ThreadMessage {
  id: string;
  taskId: string;
  ts: string;
  role: 'human' | 'agent' | 'system';
  author: string;
  kind: 'message' | 'update' | 'question' | 'handoff' | 'event';
  text: string;
  runId?: string;
}

export type AttentionKind = 'QUESTION' | 'SPEC_REVIEW' | 'PR_REVIEW' | 'DEFINITION_REVIEW' | 'BLOCKED' | 'FAILED';

/**
 * A change to the factory's own definition that an agent proposes on a branch of the definition
 * repository. It takes effect only when a person approves it and the branch is merged.
 */
export interface DefinitionProposal {
  summary: string;
  branch: string;
  branchUid: string;
  baseSha: string | null;
  headSha: string | null;
  /** Pull request carrying the change, when the definition is managed in GitHub. */
  pullRequestUrl?: string;
  files: { path: string; status: 'added' | 'modified' | 'deleted' }[];
  /** Unified diff against the production branch. */
  diff: string;
}

export interface AttentionItem {
  id: string;
  factoryUid: string;
  taskId: string;
  runId: string;
  kind: AttentionKind;
  title: string;
  body: string;
  options?: string[];
  links?: { label: string; url: string }[];
  artifactIds?: string[];
  /** Present on DEFINITION_REVIEW items. */
  proposal?: DefinitionProposal;
  status: 'OPEN' | 'RESOLVED';
  resolution?: { action: string; message?: string; by?: string };
  createdAt: string;
  resolvedAt?: string;
  readAt?: string;
}

export interface Artifact {
  id: string;
  factoryUid: string;
  taskId: string;
  runId: string;
  /** SCREENSHOT and FILE are evidence an agent uploaded (a recording is a FILE); their bytes are in the blob store under the artifact's id. */
  kind: 'PULL_REQUEST' | 'BRANCH' | 'SPEC' | 'LINK' | 'SCREENSHOT' | 'FILE';
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
  description?: string;
  /** Readable without signing in (the "embed" attachment mode). */
  public?: boolean;
  title: string;
  url?: string;
  /** `owner/name` of a factory repository. */
  repo?: string;
  branch?: string;
  base?: string;
  path?: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  /** A pull request that is not ready for review yet. */
  draft?: boolean;
  createdAt: string;
  mergedAt?: string;
  closedAt?: string;
  /** What the code host reported about a pull request. Absent until an integration fills it in. */
  facts?: PullRequestFacts;
}

/** Pull request details collected from code-host webhooks; everything is optional because events arrive piecemeal. */
export interface PullRequestFacts {
  title?: string;
  authorLogin?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  commits?: number;
  firstHumanReviewAt?: string;
  updatedAt?: string;
  /** Counts of what people did on the pull request, keyed as in Warp's human_interactions. */
  interactions?: Partial<Record<'opened' | 'code_push' | 'review_approved' | 'review_changes_requested' | 'review_commented' | 'comment' | 'review_comment' | 'pr_action', number>>;
  /** False when the pull request existed before this server started watching it. */
  historyComplete?: boolean;
}

export interface Score {
  id: string;
  factoryUid: string;
  runId: string;
  scorer: string;
  state: 'PENDING' | 'RUNNING' | 'DONE' | 'ERROR';
  label?: string;
  score?: number;
  passed?: boolean;
  reasoning?: string;
  error?: string;
  /** Cost of the judge call, when the harness reports it. */
  costUsd?: number;
  /** Tool calls the judge made, when it worked as an agent. */
  toolCalls?: number;
  trigger?: 'automatic' | 'manual' | 'benchmark';
  /** Set when the score belongs to a benchmark trial rather than production work. */
  benchmarkRunId?: string;
  trialId?: string;
  /** Work item of the self-improvement run that picked up this failure. */
  reviewedBy?: string;
  createdAt: string;
  finishedAt?: string;
}

export interface WebhookDelivery {
  id: string;
  factoryUid: string;
  webhook: string;
  ts: string;
  status: 'accepted' | 'rejected' | 'deduplicated';
  reason?: string;
  deliveryId?: string;
  body?: unknown;
  startedRuns: string[];
}

export interface AutomationFire {
  id: string;
  factoryUid: string;
  automation: string;
  provider: string;
  event: string;
  ts: string;
  summary: string;
  runId?: string;
  taskId?: string;
  /** True when the event continued an existing work item instead of starting one. */
  continued?: boolean;
}

// ---------------------------------------------------------------- definitions

export interface Diagnostic {
  severity: 'error' | 'warning';
  file: string;
  path?: string;
  message: string;
}

export interface DefinitionFile {
  path: string;
  content: string;
}

// ---------------------------------------------------------------- benchmarks
// Names, states and semantics follow Warp's Platform API (docs.warp.dev/openapi.json); field casing is this API's own.

/** Pins one agent to a harness and model for a benchmark configuration. */
export interface AgentPin {
  agent: string;
  /** claude | mock | oz. Omit to keep the agent's harness and change only the model. */
  harness?: string;
  model: string;
  effort?: string;
}
export interface BenchmarkConfiguration {
  name: string;
  /** Root override: harness/model for the agent the suite evaluates. */
  harness?: string;
  model?: string;
  effort?: string;
  /** Per-agent overrides for the rest of the trial tree. Agents not listed run with their current settings. */
  agents: AgentPin[];
}
export interface BenchmarkTaskView {
  slug: string;
  title: string;
  prompt: string;
  /** What the built-in Correctness scorer grades each trial against; the prompt is context only. */
  successCriteria: string;
  sourceRunId?: string;
  tags: string[];
  /** `owner/name@ref` for each repository pinned to a starting commit. */
  startingRepoRefs: string[];
  file: string;
}
export interface BenchmarkSuiteView {
  slug: string;
  name: string;
  description?: string;
  /** `agent`: every task runs as `agent`. `task`: every task enters through the foreman, as real work does. */
  scopeMode: 'agent' | 'task';
  /** The factory agent every task dispatches as (the foreman when scopeMode is `task`). */
  agent: string;
  /** Model override for the Correctness judge. */
  correctnessModel?: string;
  /** Preset configurations used when a launch does not supply its own. */
  configurations: BenchmarkConfiguration[];
  tasks: BenchmarkTaskView[];
  file: string;
  lastRun?: BenchmarkRun;
}

export type BenchmarkRunState = 'PENDING' | 'RUNNING' | 'SCORING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
/** BLOCKED: the agent stopped at a human gate. The evidence it produced is still scored. */
export type TrialState = 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'BLOCKED' | 'FAILED' | 'CANCELLED';
export type TrialScoringState = 'awaiting_trial' | 'pending' | 'judging' | 'scored' | 'finished_unscored' | 'not_scoreable';

export interface TrialScoring {
  scorer: string;
  kind: 'user' | 'benchmark_task_correctness';
  state: TrialScoringState;
  score?: number;
  label?: string;
  outcome?: 'pass' | 'fail';
  reasoning?: string;
  error?: string;
  scoreId?: string;
}

/** One task under one configuration, for one repetition. */
export interface BenchmarkTrial {
  id: string;
  benchmarkRunId: string;
  factoryUid: string;
  configuration: string;
  /** Task slug. */
  task: string;
  taskTitle: string;
  /** Zero-based. */
  repetitionIndex: number;
  /** The agent run executing the trial. */
  runId: string;
  taskId: string;
  state: TrialState;
  error?: string;
  /** Earlier attempts that failed and were tried again, oldest first. */
  attempts: { runId: string; taskId: string; error?: string }[];
  scoring: TrialScoring[];
  /** Number of agent runs in the trial tree. */
  agentRuns: number;
  wallTimeS?: number;
  inputTokens: number;
  outputTokens: number;
  spend: { executionUsd: number; judgingUsd: number; combinedUsd: number };
  /** What the trial changed in its workspace (unified diff), captured when it was judged. */
  diff?: string;
}

/** Name of the built-in scorer that judges each trial against its task's success criteria. */
export const CORRECTNESS_SCORER = 'Correctness';

export interface BenchmarkProgress {
  plannedTotal: number;
  pending: number;
  running: number;
  succeeded: number;
  blocked: number;
  failed: number;
  cancelled: number;
  /** succeeded + blocked + failed + cancelled. */
  completed: number;
}

export interface BenchmarkRun {
  id: string;
  factoryUid: string;
  /** The written summary, produced once the run has completed. */
  narrative?: { state: 'PENDING' | 'RUNNING' | 'DONE' | 'ERROR'; text?: string };
  /** Suite slug. The launch settings below are frozen copies, so later edits to the suite do not change past results. */
  suite: string;
  suiteName: string;
  displayName?: string;
  agent: string;
  scopeMode: 'agent' | 'task';
  createdBy?: Principal;
  state: BenchmarkRunState;
  configurations: BenchmarkConfiguration[];
  repetitionCount: number;
  /** `all_applicable`: every factory scorer that applies to an agent in the trial tree. */
  scorerSelection: { mode: 'all_applicable' | 'selected'; scorers: string[] };
  /** Resolved scorers for this run, Correctness first. */
  scorers: { name: string; kind: 'user' | 'benchmark_task_correctness'; labels: string[] }[];
  tasks: Pick<BenchmarkTaskView, 'slug' | 'title' | 'prompt' | 'successCriteria' | 'tags'>[];
  execution: BenchmarkProgress;
  scoring: { total: number; scored: number; pending: number; finishedUnscored: number; notScoreable: number };
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface BenchmarkConfigurationResult {
  configuration: string;
  execution: BenchmarkProgress;
  /** Per scorer: mean score over task cells, pass/fail counts over scored trials, label distribution. */
  scorers: Record<string, { mean: number | null; pass: number; fail: number; passRate: number | null; scored: number; labels: Record<string, number> }>;
  /** Unweighted mean of the scorer means. */
  overallMean: number | null;
  costUsd: number;
  avgCostUsdPerTrial: number | null;
  avgWallTimeS: number | null;
  avgInputTokens: number | null;
  avgOutputTokens: number | null;
  avgAgentRuns: number | null;
}

/** One cell of the scorer grid: a task under a configuration, across repetitions. */
export interface BenchmarkTaskCell {
  task: string;
  configuration: string;
  scorer: string;
  mean: number | null;
  pass: number;
  fail: number;
}

export interface BenchmarkResults {
  /** True while the run is still executing or scoring. */
  provisional: boolean;
  /** Why a failed or cancelled run has only partial results. */
  incompleteReason?: string;
  spend: { executionUsd: number; judgingUsd: number; combinedUsd: number };
  elapsedS?: number;
  configurations: BenchmarkConfigurationResult[];
  cells: BenchmarkTaskCell[];
  /** Present only when at least two configurations have comparable results. */
  recommendations: { kind: 'overall' | 'most_efficient' | 'lowest_cost'; configuration: string; reason: string }[];
}

export interface BenchmarkRunDetail {
  run: BenchmarkRun;
  trials: BenchmarkTrial[];
  results: BenchmarkResults;
}

export interface LaunchBenchmarkRunRequest {
  displayName?: string;
  /** Omit to use the suite's presets. An explicit empty list is rejected, as is a suite with neither. */
  configurations?: BenchmarkConfiguration[];
  /** 1..10. */
  repetitionCount: number;
  /** Scorer names. Empty or absent means all applicable scorers. Correctness always runs. */
  scorerSelection?: string[];
  /** Task slugs. Omit to run every task in the suite. */
  tasks?: string[];
}

export interface BenchmarkTaskRequest {
  title: string;
  prompt: string;
  successCriteria: string;
  /** Provenance: the finished run this task reproduces. Its starting commit is recorded when known. */
  sourceRunId?: string;
  tags?: string[];
}

export interface ScorerRequest {
  name: string;
  description?: string;
  /** `selected_agents` scores runs of `agents`; `task` scores a work item's whole run tree. */
  scopeMode: 'selected_agents' | 'task';
  agents?: { name: string; includeDescendants?: boolean }[];
  rubric: string;
  labels: { value: string; description?: string; score: number }[];
  passingScore: number;
  /** Percent of eligible runs, default 10. 0 stops automatic scoring; manual dispatch still works. */
  samplingRate?: number;
  /** Omit to use scorerDefaults.model, then the server's judge default. */
  model?: string;
  selfImprovement?: boolean;
}

export interface ScoringDispatchResult {
  scorer: string;
  runId: string;
  status: 'dispatched' | 'already_in_flight' | 'failed_no_transcript' | 'failed_to_dispatch';
  scoreId?: string;
  error?: string;
}

// ---------------------------------------------------------------- self-improvement

export interface SelfImprovementRun {
  id: string;
  factoryUid: string;
  /** The agent whose failures this run investigates. */
  agent: string;
  trigger: 'scheduled' | 'manual';
  taskId: string;
  runId: string;
  scoreIds: string[];
  failingRunIds: string[];
  scorers: string[];
  createdAt: string;
}

export interface SelfImprovementStatus {
  /** Unreviewed failures per agent that trigger a scheduled run. */
  threshold: number;
  /** A scheduled run also starts when an agent's oldest unreviewed failure is this old. */
  maxAgeDays: number;
  /** Scorers with selfImprovement turned on. */
  enabledScorers: string[];
  agents: { agent: string; unreviewedFailures: number; oldestFailureAt?: string; due: boolean; scorers: string[] }[];
  /** Newest first, each with the current state of its work item and what it proposed. */
  runs: (SelfImprovementRun & { task?: Task; proposals: AttentionItem[]; artifacts: Artifact[] })[];
}

// ---------------------------------------------------------------- home, human gates, live events

/** One row of the Home page: a work item plus what it is waiting for. */
export interface HomeRow {
  task: Task;
  rootRun: Run;
  attention: AttentionItem[];
  status: 'WAITING_ON_YOU' | 'ACTIVE' | 'COMPLETE' | 'BLOCKED' | 'FAILED';
  costUsd: number;
}

export interface ResolveAttentionRequest {
  /** QUESTION: `answer`. SPEC_REVIEW and DEFINITION_REVIEW: `approve` | `request_changes`. PR_REVIEW: `merged` | `request_changes` | `closed`. Any: `dismiss`. */
  action: 'answer' | 'approve' | 'request_changes' | 'merged' | 'closed' | 'dismiss';
  message?: string;
}

/** What the engine announces as it happens; the server turns these into the API's live events. */
export type LiveEvent =
  | { type: 'run'; run: Run }
  | { type: 'run_event'; runId: string; event: RunEvent }
  | { type: 'task'; task: Task }
  | { type: 'thread'; message: ThreadMessage }
  | { type: 'attention'; item: AttentionItem }
  | { type: 'artifact'; artifact: Artifact }
  | { type: 'score'; score: Score }
  /** A benchmark run or one of its trials changed; refetch it. */
  | { type: 'benchmark'; factoryUid: string; benchmarkRunId: string }
  | { type: 'self_improvement'; factoryUid: string }
  | { type: 'factory'; uid: string };
