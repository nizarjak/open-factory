/**
 * Domain and API types shared by the control plane, the worker and the web UI.
 * The web app imports this file type-only, so keep it free of runtime imports.
 */

export type RunState = 'QUEUED' | 'INPROGRESS' | 'WAITING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
export const ACTIVE_RUN_STATES: RunState[] = ['QUEUED', 'INPROGRESS', 'WAITING'];

export type Stage = 'INTAKE' | 'TRIAGE' | 'SPEC' | 'IMPLEMENT' | 'REVIEW' | 'HANDOFF' | 'COMPLETE' | 'CANCELLED';
export const STAGES: Stage[] = ['INTAKE', 'TRIAGE', 'SPEC', 'IMPLEMENT', 'REVIEW', 'HANDOFF', 'COMPLETE', 'CANCELLED'];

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

export interface WorkItem {
  id: string;
  factoryUid: string;
  title: string;
  prompt: string;
  stage: Stage;
  source: Source;
  ticketRef?: string;
  ticketUrl?: string;
  rootRunId: string;
  summary?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface Run {
  id: string;
  factoryUid: string;
  workItemId: string;
  parentRunId?: string;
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
  workItemId: string;
  ts: string;
  role: 'human' | 'agent' | 'system';
  author: string;
  kind: 'message' | 'update' | 'question' | 'handoff' | 'event';
  text: string;
  runId?: string;
}

export type AttentionKind = 'QUESTION' | 'SPEC_REVIEW' | 'PR_REVIEW' | 'DEFINITION_REVIEW' | 'BLOCKED' | 'FAILED';

/** A change to the factory's own definition files that an agent proposes; applied only when a person approves it. */
export interface DefinitionProposal {
  summary: string;
  /** New or changed files, with their full new content. */
  files: DefinitionFile[];
  deleted: string[];
  /** Unified diff against the definition as it was when the proposal was made. */
  diff: string;
}

export interface AttentionItem {
  id: string;
  factoryUid: string;
  workItemId: string;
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
  workItemId: string;
  runId: string;
  kind: 'PULL_REQUEST' | 'BRANCH' | 'SPEC' | 'LINK';
  title: string;
  url?: string;
  /** `owner/name` of a factory repository. */
  repo?: string;
  branch?: string;
  base?: string;
  path?: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  createdAt: string;
  mergedAt?: string;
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
  workItemId?: string;
  /** True when the event continued an existing work item instead of starting one. */
  continued?: boolean;
}

// ---------------------------------------------------------------- definition views

export interface Diagnostic {
  severity: 'error' | 'warning';
  file: string;
  path?: string;
  message: string;
}

export interface AgentView {
  name: string;
  agentType: AgentType;
  description?: string;
  /** Harness/model exactly as written in the definition (after inheriting agentDefaults). */
  harness: string;
  model: string;
  /** What will actually run on this server. */
  resolvedHarness: string;
  resolvedModel: string;
  effort?: string;
  runner?: string;
  secrets: string[];
  mcpServers: string[];
  skills: string[];
  spawnableBy?: string[];
  instructions: string;
  file: string;
}

export interface TriggerView {
  provider: string;
  event: string;
  filter?: Record<string, unknown>;
  schedule?: { name?: string; cron: string };
  nextRunAt?: string;
}

export interface AutomationView {
  name: string;
  displayName?: string;
  enabled: boolean;
  agent: string;
  triggers: TriggerView[];
  prompt: string;
  file: string;
}

export interface RunnerView {
  name: string;
  description?: string;
  os: string;
  arch: string;
  dockerImage?: string;
  setupCommands: string[];
  instanceShape?: { vcpus: number; memoryGb: number };
}

export interface ScorerView {
  name: string;
  slug: string;
  description?: string;
  agents: { name: string; includeDescendants: boolean }[];
  labels: { value: string; description?: string; score: number }[];
  passingScore: number;
  samplingRate: number;
  /** As written; empty when inherited. */
  model: string;
  resolvedModel: string;
  rubric: string;
  scopeMode: 'selected_agents' | 'task';
  /** When true, this scorer's failures feed self-improvement. */
  selfImprovement: boolean;
  file: string;
}

export interface WebhookView {
  name: string;
  enabled: boolean;
  authMode: 'token' | 'url_token' | 'signature';
  signatureScheme?: string;
  secretName: string;
  secretConfigured: boolean;
  deliveryIdHeader?: string;
  /** Path to POST deliveries to (url_token secrets are not included). */
  path: string;
}

export interface FactoryView {
  uid: string;
  name: string;
  alias?: string;
  description?: string;
  /** Directory containing factory.yaml. */
  path: string;
  /** False when the files on disk failed validation; the last valid definition stays active. */
  valid: boolean;
  loadedAt: string;
  diagnostics: Diagnostic[];
  repositories: { owner: string; name: string; codeForge: string; localPath?: string; url?: string }[];
  agents: AgentView[];
  automations: AutomationView[];
  runners: RunnerView[];
  scorers: ScorerView[];
  webhooks: WebhookView[];
  benchmarks: BenchmarkSuiteView[];
  /** The platform-managed agent that investigates scorer failures (configured by self-improvement/agent.md). */
  selfImprovementAgent: { model: string; resolvedModel: string; resolvedHarness: string; guidance: string; file?: string };
  skills: { name: string; scope: string; description?: string; file: string }[];
  integrations: string[];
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
  workItemId: string;
  state: TrialState;
  error?: string;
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
  /** Suite slug. The launch settings below are frozen copies, so later edits to the suite do not change past results. */
  suite: string;
  suiteName: string;
  displayName?: string;
  agent: string;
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
  workItemId: string;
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
  runs: (SelfImprovementRun & { workItem?: WorkItem; proposals: AttentionItem[]; artifacts: Artifact[] })[];
}

// ---------------------------------------------------------------- API payloads

export interface CreateRunRequest {
  prompt: string;
  title?: string;
  ticket_ref?: string;
  ticket_url?: string;
  /** Defaults to the factory's foreman. */
  agent?: string;
}
export interface CreateRunResponse {
  run_id: string;
  work_item_id: string;
  state: RunState;
  run_url: string;
}

export interface WorkItemDetail {
  workItem: WorkItem;
  runs: Run[];
  thread: ThreadMessage[];
  attention: AttentionItem[];
  artifacts: Artifact[];
}

export interface RunDetail {
  run: Run;
  workItem: WorkItem;
  children: Run[];
  events: RunEvent[];
  scores: Score[];
}

/** One row of the Home page: a work item plus what it is waiting for. */
export interface HomeRow {
  workItem: WorkItem;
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

export interface FactoryMetrics {
  rangeDays: number;
  totalRuns: number;
  runsByState: Record<string, number>;
  runsByAgent: Record<string, number>;
  workItemsByStage: Record<string, number>;
  workItemsOpened: number;
  workItemsCompleted: number;
  changesOpened: number;
  changesMerged: number;
  /** Share of completed work items that needed no human follow-up besides approvals. */
  autonomy: number | null;
  medianCycleTimeMs: number | null;
  medianCostPerWorkItemUsd: number | null;
  totalCostUsd: number;
  daily: { date: string; runs: number; opened: number; completed: number; costUsd: number }[];
  mostExpensive: { workItemId: string; title: string; costUsd: number }[];
  scorers: { scorer: string; scored: number; passed: number; labels: Record<string, number> }[];
  /** The three newest self-improvement runs, regardless of the date range. */
  selfImprovement: (SelfImprovementRun & { workItem?: WorkItem })[];
}

export interface ServerInfo {
  version: string;
  /** Models and harnesses offered in pickers (benchmark configurations, scorer judge model). */
  models: { id: string; label: string }[];
  harnesses: string[];
  efforts: string[];
  mode: 'local' | 'cloud';
  defaultHarness: string;
  authRequired: boolean;
  workers: { id: string; lastSeenAt: string; active: number }[];
}

/** Server-sent event payloads on GET /api/v1/events. */
export type LiveEvent =
  | { type: 'run'; run: Run }
  | { type: 'run_event'; runId: string; event: RunEvent }
  | { type: 'work_item'; workItem: WorkItem }
  | { type: 'thread'; message: ThreadMessage }
  | { type: 'attention'; item: AttentionItem }
  | { type: 'artifact'; artifact: Artifact }
  | { type: 'score'; score: Score }
  /** A benchmark run or one of its trials changed; refetch it. */
  | { type: 'benchmark'; factoryUid: string; benchmarkRunId: string }
  | { type: 'self_improvement'; factoryUid: string }
  | { type: 'factory'; uid: string };
