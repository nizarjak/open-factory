/**
 * The HTTP API's request and response bodies, shared with the web UI (type-only import).
 *
 * Everything in the "Warp Platform API" half follows Warp's published OpenAPI spec
 * (https://docs.warp.dev/openapi.json): same paths, field names, enums and nullability, so a
 * client written against Warp's API reads these responses. Where this server has something
 * to say that Warp's schema has no field for, it goes in one extension member, `x_wf`, which
 * Warp clients ignore.
 *
 * The "App API" half (`/api/v1/app/…`) is this project's own: it serves what Warp's web app
 * gets from endpoints Warp does not publish (threads, live events, definition views, human
 * gates). It uses the same snake_case and embeds the Warp shapes above wherever one exists.
 */

// ====================================================================== Warp Platform API

/** RFC 7807 problem document (`application/problem+json`), with Warp's extension members. */
export interface ApiErrorBody {
  /** `https://docs.warp.dev/factories/api-and-sdk/troubleshooting/errors/<code>`. */
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  /** Title and detail combined, for older clients. */
  error: string;
  retryable?: boolean;
  /** Machine-readable reason some 409/422 responses carry. */
  reason?: string;
  /** Extension: validation problems of a rejected definition change. */
  diagnostics?: Diagnostic[];
}

export type PlatformErrorCode =
  | 'insufficient_credits' | 'feature_not_available' | 'external_authentication_required' | 'not_authorized' | 'invalid_request'
  | 'resource_not_found' | 'budget_exceeded' | 'integration_disabled' | 'integration_not_configured' | 'operation_not_supported'
  | 'environment_setup_failed' | 'content_policy_violation' | 'conflict' | 'authentication_required' | 'resource_unavailable' | 'internal_error';

export interface PageInfo {
  has_next_page: boolean;
  next_cursor?: string;
}

export type RunState = 'QUEUED' | 'PENDING' | 'CLAIMED' | 'INPROGRESS' | 'SUCCEEDED' | 'FAILED' | 'BLOCKED' | 'ERROR' | 'CANCELLED';
export const ACTIVE_RUN_STATES: RunState[] = ['QUEUED', 'PENDING', 'CLAIMED', 'INPROGRESS', 'BLOCKED'];
/** States in which an agent is working or about to, as opposed to waiting for a person. */
export const WORKING_RUN_STATES: RunState[] = ['QUEUED', 'PENDING', 'CLAIMED', 'INPROGRESS'];

export type FactoryTaskStage = 'TRIAGE' | 'SPEC' | 'IMPLEMENT' | 'REVIEW' | 'COMPLETE' | 'CANCELLED';
export const STAGES: FactoryTaskStage[] = ['TRIAGE', 'SPEC', 'IMPLEMENT', 'REVIEW', 'COMPLETE', 'CANCELLED'];

export type RunSourceType =
  | 'LINEAR' | 'API' | 'MCP' | 'SLACK' | 'TEAMS' | 'LOCAL' | 'SCHEDULED_AGENT' | 'WEB_APP' | 'GITHUB_ACTION' | 'CLOUD_MODE' | 'CLI' | 'JIRA'
  | 'SELF_IMPROVEMENT' | 'GITHUB_WEBHOOK' | 'GITLAB_WEBHOOK' | 'AZURE_DEVOPS_WEBHOOK' | 'AUTOFIX' | 'RUN_SCORER' | 'ORCHESTRATION'
  | 'BENCHMARK_TRIAL' | 'CREATE_BENCHMARK_TASK' | 'CUSTOM_WEBHOOK';

export type AgentType = 'FOREMAN' | 'TRIAGE' | 'SPEC' | 'IMPLEMENT' | 'REVIEW' | 'VERIFY' | 'CUSTOM';

export interface RunCreatorInfo {
  type?: 'user' | 'service_account';
  uid?: string;
  display_name?: string;
  email?: string;
  photo_url?: string;
}

export interface SecretRef { name: string }
export interface MCPServerConfig {
  warp_id?: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}
export interface Harness {
  /** `oz` is Warp's built-in harness; here it resolves to the server's default. */
  type?: string;
  model_id?: string;
  reasoning_level?: string;
}

// ---------------------------------------------------------------------- factories

export interface FactoryRepository {
  owner: string;
  repo: string;
  code_forge: 'GITHUB' | 'GITLAB' | 'AZURE_DEVOPS';
  provider_metadata?: Record<string, string>;
}

export interface Factory {
  uid: string;
  team_uid: string;
  name: string;
  description: string | null;
  alias: string | null;
  avatar_url: string | null;
  code_forge: 'GITHUB' | 'GITLAB' | 'AZURE_DEVOPS' | 'NONE';
  code_forges: ('GITHUB' | 'GITLAB' | 'AZURE_DEVOPS')[];
  repositories: FactoryRepository[];
  default_environment: string | null;
  default_model: string | null;
  scoring: { default_model: string | null };
  self_improvement?: { reviewer_type?: string; failed_run_threshold?: number; reviewer_emails?: string[]; model?: string };
  self_improvement_defaults: { reviewer_type: 'none' | 'admins' | 'team'; model: string; failed_run_threshold: number };
  credential_strategy: 'CREATOR' | 'EXECUTOR';
  restrict_followups_to_starter?: boolean;
  allow_service_account_followups?: boolean;
  integrations: { type: string }[] | null;
  agent_defaults: {
    harness?: Harness;
    default_runner_uid: string;
    secrets: SecretRef[];
    mcp_servers: Record<string, MCPServerConfig>;
    worker_host: string;
  };
  scorer_defaults: { model_id?: string; default_runner_uid?: string; secrets?: SecretRef[]; mcp_servers?: Record<string, MCPServerConfig> };
  creator?: { uid: string; email?: string | null };
  created_at: string;
  updated_at: string;
  x_wf: {
    /** False when the files failed validation; the last valid definition stays active. */
    valid: boolean;
    /** Where the definition lives. `github` definitions are read-only here ("Managed in GitHub"). */
    definition_source: DefinitionSource;
    error_count: number;
    warning_count: number;
  };
}

export interface ListFactoriesResponse { factories: Factory[]; page_info: PageInfo }

export interface FactoryRunRequest {
  prompt: string;
  title?: string;
  /** `<source>:<id>`, e.g. `linear:PAY-123`. */
  ticket_ref?: string;
  ticket_url?: string;
  /** A tracked non-production branch of the definition to run against. */
  branch?: string | null;
  /** Extension: dispatch to this agent instead of the foreman. */
  x_wf_agent?: string;
}
export interface FactoryConfigSource { branch: string; branch_uid: string; source_generation: string }
export interface FactoryRunResponse {
  config_source?: FactoryConfigSource;
  run_id: string;
  run_url: string;
  state: RunState;
  factory_uid: string;
  foreman_agent: string;
  ticket_ref: string;
  /** Extension: the task is created with the run here, so it does not have to be resolved afterwards. */
  x_wf: { task_uid: string };
}

// ---------------------------------------------------------------------- tasks

export interface FactoryTask {
  config_source?: FactoryConfigSource;
  uid: string;
  factory_uid: string;
  conversation_id: string;
  /** The run the task was created from; `current_run` is the live one. */
  run_id: string;
  author?: RunCreatorInfo;
  title: string;
  ticket_source?: string;
  ticket_id?: string;
  description?: string | null;
  stage: FactoryTaskStage;
  created_at: string;
  updated_at: string;
  /** Present on single-task reads and on lists with `full_list=true`. */
  outputs?: ArtifactItem[];
  /** Present on single-task reads and on lists with `include_current_run=true`. */
  current_run?: { run_id: string; state: RunState; is_run_type_cancellable: boolean };
  x_wf: {
    prompt: string;
    source: RunSourceType;
    ticket_url?: string;
    completed_at?: string;
  };
}
export interface ListFactoryTasksResponse { tasks: FactoryTask[]; page_info: PageInfo }
export interface FactoryTaskCreateRequest { title: string; conversation_id: string; description?: string | null; stage?: FactoryTaskStage }
export interface FactoryTaskPatchRequest { title?: string; description?: string | null; stage?: FactoryTaskStage }

// ---------------------------------------------------------------------- artifacts

export type PullRequestStatus = 'open' | 'draft' | 'merged' | 'closed' | 'unknown';
export interface PullRequestArtifact { artifact_type: 'PULL_REQUEST'; created_at: string; data: { url: string; branch: string; status: PullRequestStatus }; x_wf: ArtifactExt }
export interface PlanArtifact { artifact_type: 'PLAN'; created_at: string; data: { artifact_uid?: string; document_uid: string; url?: string; title?: string }; x_wf: ArtifactExt }
export interface ScreenshotArtifact { artifact_type: 'SCREENSHOT'; created_at: string; data: { artifact_uid: string; mime_type: string; description?: string }; x_wf: ArtifactExt }
export interface FileArtifact {
  artifact_type: 'FILE';
  created_at: string;
  data: { artifact_uid: string; filepath: string; filename: string; title?: string; description?: string; mime_type: string; size_bytes?: number };
  x_wf: ArtifactExt;
}
export interface ExternalReferenceArtifact {
  artifact_type: 'EXTERNAL_REFERENCE';
  created_at: string;
  /** `reference_type` is free-form; this server uses `branch` for a branch without a pull request and `link` for other links. */
  data: { reference_type: string; url: string; title?: string; metadata?: Record<string, unknown> };
  x_wf: ArtifactExt;
}
export type ArtifactItem = PlanArtifact | PullRequestArtifact | ScreenshotArtifact | FileArtifact | ExternalReferenceArtifact;
/** What this server knows about an artifact beyond Warp's schema; `uid` addresses it under `/app/artifacts`. */
export interface ArtifactExt {
  uid: string;
  run_id: string;
  task_uid: string;
  title: string;
  /** `owner/name` of a factory repository. */
  repo?: string;
  branch?: string;
  base?: string;
  path?: string;
  merged_at?: string;
}

// ---------------------------------------------------------------------- runs

export interface RequestUsage {
  inference_cost?: number;
  compute_cost?: number;
  platform_cost?: number;
  inference_cost_usd?: number;
  compute_cost_usd?: number;
  platform_cost_usd?: number;
  platform_duration_seconds?: number;
  total_tokens?: number;
}

export interface AmbientAgentConfig {
  /** The factory agent's name. */
  name?: string;
  model_id?: string;
  runner_id?: string;
  secrets?: SecretRef[];
  mcp_servers?: Record<string, MCPServerConfig>;
  worker_host?: string;
  harness?: Harness;
}

export interface RunStatusMessage { message: string; error_code?: PlatformErrorCode; retryable?: boolean }

export interface RunItem {
  run_id: string;
  /** Deprecated by Warp; equals `run_id`. The factory task is `x_wf.task_uid`. */
  task_id: string;
  title: string;
  state: RunState;
  execution_location?: 'LOCAL' | 'REMOTE';
  prompt: string;
  submitted_prompt?: string;
  created_at: string;
  updated_at: string;
  /** ISO 8601 duration. */
  run_time?: string;
  started_at?: string | null;
  finished_at: string | null;
  status_message?: RunStatusMessage;
  source?: RunSourceType;
  session_id?: string;
  session_link?: string;
  trigger_url?: string;
  creator?: RunCreatorInfo;
  executor?: RunCreatorInfo;
  factory_uid?: string;
  request_usage?: RequestUsage;
  agent_config?: AmbientAgentConfig;
  conversation_id?: string;
  parent_run_id?: string;
  root_run_id: string;
  metadata?: Record<string, string>;
  is_sandbox_running?: boolean;
  is_run_type_cancellable?: boolean;
  artifacts?: ArtifactItem[];
  x_wf: {
    task_uid: string;
    agent_type: AgentType;
    /** Harness and model that actually ran, after resolving `oz` and `auto`. */
    harness: string;
    model: string;
    effort?: string;
    turns: number;
    input_tokens: number;
    output_tokens: number;
    /** The agent's final message of its last turn. */
    result?: string;
    worker_id?: string;
    /** True when a message sent now reaches the turn in progress, and an interrupt stops it. */
    live_session?: boolean;
    /** A model router that has yet to choose this run's model. */
    router?: string;
    /** Set when the transcript was removed under the team's retention policy. */
    transcript_removed_at?: string;
  };
}
export interface ListRunsResponse { runs: RunItem[]; page_info: PageInfo; as_of: string; team_uid: string | null }

export interface RunFollowupRequest { message?: string }
export type RunFollowupOutcome = 'live_session' | 'queued_prompt' | 'handoff_execution' | 'queue_pending';
export interface RunFollowupResponse { followup_id: string | null; outcome: RunFollowupOutcome }

export type BatchGetRunResult = { run_id: string; run: RunItem } | { run_id: string; error: ApiErrorBody };

export interface TimelineEvent { event_uuid: string; run_id: string; event_type: string; occurred_at: string; payload?: Record<string, unknown> }

export type ConversationContentBlock =
  | { type: 'text'; message_id?: string; text: string }
  | { type: 'action'; message_id?: string; id: string; category: string; name: string; input: Record<string, unknown> }
  | { type: 'action_result'; message_id?: string; action_id: string; category: string; name: string; state: 'running' | 'completed' | 'failed' | 'denied'; output: Record<string, unknown> }
  | { type: 'event'; message_id?: string; name: string; data: Record<string, unknown> };
export interface ConversationMessage { message_ids?: string[]; role: 'user' | 'assistant' | 'tool' | 'system'; timestamp?: string; content: ConversationContentBlock[] }
export interface ConversationStep { id: string; description?: string; summary?: string; started_at?: string; completed_at?: string; messages: ConversationMessage[]; steps: ConversationStep[] }
export interface ConversationResponse { conversation_id: string; steps: ConversationStep[] }

export interface ModelInfo { id: string; display_name: string; provider: 'OPENAI' | 'ANTHROPIC' | 'GOOGLE' | 'XAI' | 'UNKNOWN'; vision_supported: boolean; description?: string; reasoning_level?: string }
export interface ListModelsResponse { default_model_id: string; models: ModelInfo[] }

/** A factory agent, as Warp's agent identity. */
export interface AgentResponse {
  uid: string;
  name: string;
  description?: string | null;
  prompt?: string | null;
  default_runner_uid: string;
  available: boolean;
  created_at: string;
  updated_at: string;
  secrets: SecretRef[];
  skills: string[];
  base_model?: string;
  /** Every agent of a factory shares the factory's automatic store; team stores are attached per factory (`/app/factory/:uid/memory`). */
  memory: { auto_memory: { enabled: boolean }; attached_stores: { uid: string; access: 'read_write' | 'read_only'; instructions: string }[] };
  mcp_servers?: Record<string, MCPServerConfig>;
  harness?: Harness;
  worker_host?: string;
  x_wf: {
    factory_uid: string;
    agent_type: AgentType;
    /** What will actually run on this server. */
    resolved_harness: string;
    resolved_model: string;
    effort?: string;
    runner?: string;
    spawnable_by?: string[];
    /** Path of the agent's file in the definition. */
    file: string;
  };
}

export interface ConnectedSelfHostedWorker { worker_host: string; connection_count: number; connected_at: string; last_seen_at: string; x_wf: { active_runs: number; os?: string } }

// ---------------------------------------------------------------------- inbox

export type FactoryTaskNotificationKind = 'question' | 'answer_question' | 'spec_review' | 'pr_review' | 'blocked' | 'failed';
export interface FactoryAttentionQuestion { id: string; question: string; type: 'single_select' | 'multi_select'; options: string[]; recommended_option_index?: number }

export interface FactoryInboxItem {
  notification_uid: string;
  factory_uid: string;
  factory_task_uid: string;
  title: string;
  stage: FactoryTaskStage;
  kind: FactoryTaskNotificationKind;
  /** Present in `mine` scope only. */
  is_read?: boolean;
  description?: string;
  questions?: FactoryAttentionQuestion[];
  origin_link?: string;
  url?: string;
  urls?: string[];
  artifacts?: { url: string; title?: string }[];
  run_id?: string;
  created_at: string;
  recipients: { uid: string; email?: string }[];
  x_wf: {
    status: 'OPEN' | 'RESOLVED';
    /** A spec review of a change to the factory's own definition. */
    definition_change?: DefinitionChange;
    artifact_uids?: string[];
    resolution?: { action: string; message?: string; by?: string };
    resolved_at?: string;
  };
}
export interface ListFactoryInboxResponse { items: FactoryInboxItem[]; page_info: PageInfo }
export interface FactoryInboxMutationRequest { notification_uids: string[] }
export interface FactoryInboxMutationResponse { outcomes: { notification_uid: string; ok: boolean }[] }

// ---------------------------------------------------------------------- roles

export type FactoryRole = 'USER' | 'EDITOR' | 'ADMIN';
export interface FactoryUserRole { user_uid: string; effective_role: FactoryRole; assigned_role: FactoryRole | null }
export interface FactoryUserRoleResponse extends FactoryUserRole { can_manage: boolean }
export interface FactoryUserRolesResponse { roles: FactoryUserRole[]; can_manage: boolean }
export interface DefaultFactoryRoleResponse {
  stored_default_role: FactoryRole | null;
  effective_default_role: FactoryRole;
  source: 'TEAM_DEFAULT' | 'WORKSPACE_DEFAULT' | 'SYSTEM_DEFAULT';
  can_edit: boolean;
}

// ---------------------------------------------------------------------- definition branches

export type FactoryBranchState = 'UNSYNCED' | 'SYNCING' | 'FRESH' | 'STALE' | 'FAILED' | 'UNKNOWN' | 'DELETED';
export interface FactorySyncItem {
  id: number;
  factory_uid: string;
  target_sha: string;
  trigger: 'webhook' | 'explicit_apply' | 'anti_entropy' | 'source_link';
  status: 'running' | 'success' | 'failed' | 'noop';
  plan_summary?: string | null;
  diagnostics?: string;
  created_at: string;
  updated_at: string;
}
export interface FactoryBranchStatus {
  uid: string;
  factory_uid: string;
  branch: string;
  source_generation: string;
  state: FactoryBranchState;
  last_success_sha: string | null;
  current_head_sha: string | null;
  last_synced_at: string | null;
  latest_attempt: FactorySyncItem | null;
  freshness_checked_at: string;
  last_error: ApiErrorBody | null;
}

// ---------------------------------------------------------------------- scorers

export type ScorerScopeMode = 'all_agents' | 'selected_agents' | 'selected_stages' | 'task';
export interface ScorerClassification { value: string; description?: string | null; score: number }
export interface ScorerAgentConfig { model_id?: string | null; default_runner_uid?: string | null; secrets?: SecretRef[] | null; mcp_servers?: Record<string, MCPServerConfig> | null }

interface ScorerBase {
  scorer_uid: string;
  factory_uid: string;
  name: string;
  description: string;
  scoring_prompt: string;
  allowed_classifications: ScorerClassification[];
  /** A run passes when its label's score is at least this (0 to 1). */
  threshold: number;
  scorer_kind: 'user' | 'benchmark_task_correctness';
  scope_mode: ScorerScopeMode;
  stages: string[];
  /** Percent of eligible runs scored automatically. */
  sampling_rate: number;
  /** The judge model as written; `x_wf.resolved_model` is what runs. */
  model_id: string;
  agent_config: ScorerAgentConfig;
  self_improvement_enabled: boolean;
  created_at: string;
  updated_at: string;
  x_wf: { resolved_model: string; file: string };
}
export interface ScorerResponse extends ScorerBase { agent_uids: string[]; agents: { uid: string; include_descendants?: boolean }[] }
export interface ScorerListItem extends ScorerBase {
  agents: { uid: string; name: string; include_descendants: boolean }[];
  result_count: number;
  last_scored_at?: string | null;
}
export interface ListScorersResponse { scorers: ScorerListItem[] }

export interface CreateScorerRequest {
  name: string;
  description?: string | null;
  scoring_prompt: string;
  allowed_classifications: ScorerClassification[];
  threshold: number;
  scope_mode: ScorerScopeMode;
  agent_uids?: string[];
  agents?: { uid: string; include_descendants?: boolean }[];
  /** Omit to score every eligible run; 0 stops automatic scoring. */
  sampling_rate?: number | null;
  model_id?: string;
  self_improvement_enabled?: boolean;
  agent_config?: ScorerAgentConfig;
}
export type UpdateScorerRequest = Partial<CreateScorerRequest>;

export interface ScorerResult {
  scope_mode?: 'task' | 'agent' | 'stage';
  agent_uid?: string;
  factory_task_uid?: string;
  run_id: string;
  conversation_id?: string | null;
  conversation_title?: string | null;
  status: 'scored' | 'failed' | 'in_flight';
  reason_status?: 'available' | 'absent' | 'unavailable';
  reason?: string;
  classification?: string | null;
  attempted_at: string;
  scored_at?: string | null;
  scoring_run_id?: string | null;
  scoring_run_usage?: RequestUsage;
  scoring_run_time?: string | null;
  score?: number | null;
  outcome?: 'pass' | 'fail' | null;
  is_in_flight: boolean;
  x_wf: { error?: string; agent_name?: string };
}
export interface ListScorerResultsResponse { results: ScorerResult[]; page_info: PageInfo }

export type MetricsPeriod = 'day' | 'week' | 'month';
export interface ScorerMetricsResponse {
  group_by_period: MetricsPeriod;
  period_list: string[];
  pass_count: number;
  fail_count: number;
  pass_rate: number | null;
  pass_count_series: number[];
  fail_count_series: number[];
  pass_rate_series: (number | null)[];
  cost_usd_series?: number[];
  total_cost_usd?: number;
}

export type ManualScoringDispatchStatus = 'dispatched' | 'already_in_flight' | 'failed_no_transcript' | 'failed_run_tree_not_ready' | 'failed_run_tree_incomplete' | 'failed_run_tree_too_large' | 'failed_to_dispatch';
export interface ManualScoringDispatchResult { scorer_uid: string; run_id: string; status: ManualScoringDispatchStatus; scoring_run_id?: string | null; error?: string | null }
export interface ManualScoringDispatchResponse { results: ManualScoringDispatchResult[] }

export interface RunScoreItem {
  scope_mode?: 'task' | 'agent' | 'stage';
  agent_uid?: string;
  factory_task_uid?: string;
  scorer_uid: string;
  scorer_name: string;
  attempt_status: 'in_flight' | 'scored' | 'failed';
  is_in_flight: boolean;
  trigger_source: 'automatic' | 'manual';
  classification?: string | null;
  attempted_at: string;
  scored_at?: string | null;
  scoring_run_id?: string | null;
  x_wf: { score?: number; outcome?: 'pass' | 'fail'; reason?: string; error?: string; cost_usd?: number };
}
export interface GetRunScoresResponse { run_id: string; scores: RunScoreItem[] }

// ---------------------------------------------------------------------- benchmarks

export type EvaluationScopeMode = 'task' | 'agent' | 'stage';
export interface BenchmarkRepoRef { code_forge: string; owner: string; repo: string; ref?: string }
export interface BenchmarkAgentConfigInput { agent_uid: string; agent_name?: string; harness: string; model: string; harness_auth_secret_name?: string | null; x_wf_effort?: string }
export interface BenchmarkConfigurationInput {
  display_name?: string;
  harness?: string;
  model?: string;
  runner_id?: string | null;
  harness_auth_secret_name?: string | null;
  agent_configs?: BenchmarkAgentConfigInput[];
  /** Extension: reasoning effort for the root override. */
  x_wf_effort?: string;
}
export interface BenchmarkSuiteTask {
  uid: string;
  title: string;
  prompt: string;
  success_criteria: string;
  source_run_id?: string | null;
  tags?: string[];
  starting_repo_refs?: BenchmarkRepoRef[];
  x_wf: { slug: string; file: string };
}
export interface BenchmarkSuite {
  scope_mode?: EvaluationScopeMode;
  correctness_scorer?: { runner_uid?: string; model_id?: string };
  uid: string;
  factory_uid: string;
  name: string;
  description?: string;
  agent_uid: string;
  factory_agent_type: string;
  created_at: string;
  updated_at: string;
  configurations?: BenchmarkConfigurationInput[];
  x_wf: { agent_name: string; file: string; task_count: number; last_run?: BenchmarkRun };
}
export interface BenchmarkSuiteDetail extends BenchmarkSuite { tasks: BenchmarkSuiteTask[]; spawnable_descendant_agent_uids: string[] }
export interface ListBenchmarkSuitesResponse { data: BenchmarkSuite[]; page_info: PageInfo }
export interface BenchmarkSuiteCreateRequest { uid?: string; name: string; description?: string; scope_mode?: EvaluationScopeMode; agent_uid?: string; factory_agent_type?: string }
export interface BenchmarkSuitePatchRequest { name?: string; description?: string; correctness_scorer?: { model_id?: string | null; runner_uid?: string | null } | null }
export interface BenchmarkSuiteTaskCreateRequest { title: string; prompt: string; success_criteria: string; source_run_id?: string | null; tags?: string[]; starting_repo_refs?: BenchmarkRepoRef[] }
export type BenchmarkSuiteTaskPatchRequest = Partial<BenchmarkSuiteTaskCreateRequest>;

export interface LaunchBenchmarkRunRequest {
  display_name?: string;
  /** Omit to use the suite's presets. An explicit empty list is rejected, as is a suite with neither. */
  configurations?: BenchmarkConfigurationInput[];
  /** 1..10. */
  repetition_count: number;
  /** Scorer UIDs. Empty or absent means all applicable scorers. Correctness always runs. */
  scorer_selection?: string[];
  /** Task UIDs. Omit to run every task in the suite. */
  tasks?: string[];
}
export interface BenchmarkRunLaunchResponse { uid: string; state: BenchmarkRunState }

export type BenchmarkRunState = 'pending' | 'running' | 'scoring' | 'completed' | 'failed' | 'cancelled';
export type BenchmarkTrialState = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type BenchmarkTrialScoringState = 'awaiting_trial' | 'pending' | 'judging' | 'scored' | 'finished_unscored' | 'not_scoreable';

export interface BenchmarkExecutionProgress {
  planned_total: number;
  total: number;
  pending: number;
  running: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  completed: number;
  /** Extension: trials that stopped at a human gate. Counted in `succeeded` above, as their evidence is scored. */
  x_wf_blocked: number;
}
export interface BenchmarkRunScoring {
  total: number | null;
  awaiting_trial: number;
  pending: number;
  judging: number;
  scored: number;
  finished_unscored: number;
  not_scoreable: number;
  received: number;
  expected: number | null;
  settled: number;
  trials_being_judged: number;
  trials_scoring_finished: number;
}
export interface BenchmarkRecordedAgentConfiguration { agent_uid: string; agent_name: string | null; harness: string | null; model: string | null; harness_auth_secret_name: string | null; x_wf_effort?: string }
export interface BenchmarkRecordedConfiguration {
  uid: string;
  display_name: string;
  harness: string | null;
  model: string | null;
  runner_id: string | null;
  harness_auth_secret_name: string | null;
  agent_configs: BenchmarkRecordedAgentConfiguration[];
  x_wf_effort?: string;
}
export interface BenchmarkScorer { scorer_uid: string; name: string; kind: 'user' | 'benchmark_task_correctness'; output_type: 'classification'; output_labels: string[] }
export interface BenchmarkRunDetails {
  configurations: BenchmarkRecordedConfiguration[];
  task_uids: string[];
  repetition_count: number;
  scorer_selection: { mode: 'all_applicable' | 'selected'; scorer_uids: string[] };
  scorers: BenchmarkScorer[];
  tags: { tag: string; task_uids: string[] }[];
  /** Extension: the frozen tasks themselves, so a run stays readable after its suite changes. */
  x_wf_tasks: { uid: string; title: string; prompt: string; success_criteria: string; tags: string[] }[];
}
export interface BenchmarkSpendTotal { cost_usd: number; total_credits: string }
export interface BenchmarkSpend { execution: BenchmarkSpendTotal; judging: BenchmarkSpendTotal; combined: BenchmarkSpendTotal }
export interface BenchmarkResultsSummary {
  scope_mode?: EvaluationScopeMode;
  factory_uid: string;
  suite_uid: string;
  run_uid: string;
  state: BenchmarkRunState;
  as_of: string;
  provisional: boolean;
  incomplete_reason: string | null;
  coverage: {
    execution: { planned_trial_count: number; materialized_trial_count: number };
    scoring: { effective_scored_pair_count: number; expected_pair_count: number | null };
  };
  compute_credits: string;
  platform_credits: string;
  spend: BenchmarkSpend | null;
  elapsed_s: number | null;
  task_count: number;
  scorer_count: number | null;
  narrative: { availability: 'pending' | 'available' | 'unavailable'; text: string | null };
}
export interface BenchmarkRun {
  scope_mode?: EvaluationScopeMode;
  display_name?: string;
  uid: string;
  factory_uid: string;
  suite_uid: string;
  suite_name: string | null;
  agent_uid: string | null;
  agent_name: string | null;
  state: BenchmarkRunState;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
  creator: { type: 'user' | 'agent'; uid: string; display_name?: string | null } | null;
  execution: BenchmarkExecutionProgress;
  scoring: BenchmarkRunScoring;
  /** With `include=details`. */
  details?: BenchmarkRunDetails;
  /** With `include=summary_results`. */
  summary_results?: BenchmarkResultsSummary;
}
export interface BenchmarkRunList { data: BenchmarkRun[]; page_info: PageInfo }

export interface BenchmarkOutcomeCounts { pass: number; fail: number; pass_rate: number | null }
export interface BenchmarkConfigurationAggregate {
  configuration_uid: string;
  execution: BenchmarkExecutionProgress;
  metrics: {
    avg_agent_runs: number | null;
    avg_agent_executions: number | null;
    compute_credits: string;
    platform_credits: string;
    inference_credits: string;
    total_credits: string;
    cost_usd: number;
    avg_total_credits_per_trial: string;
    avg_total_credits_per_task: string;
    avg_wall_time_s: number;
    avg_cost_usd_per_trial: number;
    avg_input_tokens?: number;
    avg_cached_input_tokens?: number;
    avg_output_tokens?: number;
    avg_tool_calls?: number;
  };
  scoring: BenchmarkOutcomeCounts;
  retried_trial_count: number;
  retry_count: number;
  overall_mean: number | null;
}
export interface BenchmarkScorerConfigurationAggregate {
  scorer_uid: string;
  configuration_uid: string;
  scored: number;
  pending: number;
  failed: number;
  unscored: number;
  no_result: string | null;
  outcomes: BenchmarkOutcomeCounts;
  labels: { label: string; count: number }[];
  mean: number | null;
  expected_task_count: number;
  scored_task_count: number;
  comparable: boolean;
}
export interface BenchmarkTaskScorerConfigurationAggregate {
  task_uid: string;
  task_title: string | null;
  configuration_uid: string;
  scorer_uid: string;
  expected_repetition_count: number;
  scored_repetition_count: number;
  mean: number | null;
  task_overall_mean: number | null;
  /** Extension: pass and fail counts of the cell. */
  x_wf: { pass: number; fail: number };
}
export interface BenchmarkResults extends BenchmarkResultsSummary {
  execution: BenchmarkExecutionProgress;
  scoring: BenchmarkRunScoring;
  /** Each array is present with the `include` value of the same name. */
  configuration_metrics?: BenchmarkConfigurationAggregate[];
  scorer_configuration_metrics?: BenchmarkScorerConfigurationAggregate[];
  task_scorer_configuration_metrics?: BenchmarkTaskScorerConfigurationAggregate[];
  /**
   * Extension: which configuration to prefer. Warp shows recommendations in its app but does
   * not publish how "most efficient" is decided; here it is quality per dollar.
   */
  x_wf_recommendations: { kind: 'overall' | 'most_efficient' | 'lowest_cost'; configuration_uid: string; reason: string }[];
}

export interface BenchmarkTrialScoringStatus { scorer_uid: string; state: BenchmarkTrialScoringState | null; error_message?: string }
export interface BenchmarkTrialScoringResult {
  scope_mode?: EvaluationScopeMode;
  factory_task_uid?: string;
  scorer_uid: string;
  state: BenchmarkTrialScoringState | null;
  name: string;
  kind: 'user' | 'benchmark_task_correctness';
  score: number | null;
  label: string | null;
  outcome: 'pass' | 'fail' | null;
  latest_judge_run_id: string | null;
  x_wf: { reason?: string; error?: string };
}
export interface BenchmarkTrialMetrics {
  agent_runs: number | null;
  agent_executions: number | null;
  compute_credits: string;
  platform_credits: string;
  inference_credits: string;
  total_credits: string;
  wall_time_s: number;
  compute_cost_usd: number;
  platform_cost_usd: number;
  inference_cost_usd: number;
  cost_usd: number;
  input_tokens?: number;
  output_tokens?: number;
}
export interface BenchmarkTrial {
  uid: string;
  run_uid: string;
  task_uid: string;
  task_title: string | null;
  task_tags: string[];
  configuration_uid: string;
  repetition_index: number;
  state: BenchmarkTrialState;
  terminal_reason: 'timeout' | 'failure' | null;
  current_agent_run_id: string | null;
  attempt_count: number;
  scoring: BenchmarkTrialScoringStatus[];
  matched_attempt_number?: number;
  /** With `include=results`. */
  results?: { scoring: BenchmarkTrialScoringResult[]; metrics: BenchmarkTrialMetrics; spend: BenchmarkSpend };
  /** With `include=details`. */
  details?: {
    status_message?: string;
    started_at: string | null;
    completed_at: string | null;
    attempts: { attempt_number: number; agent_run_id: string; state: RunState }[];
    judge_runs: { scorer_uid: string; name: string; kind: 'user' | 'benchmark_task_correctness'; agent_run_id: string; state?: RunState }[];
  };
  x_wf: {
    factory_task_uid: string;
    /** The agent stopped at a human gate; what it produced is still scored. */
    blocked: boolean;
    /** What the trial changed in its workspace (unified diff), with `include=results`. */
    diff?: string;
  };
}
export interface BenchmarkTrialList { data: BenchmarkTrial[]; page_info: PageInfo }

// ---------------------------------------------------------------------- metrics

export interface MetricsEnvelope { as_of: string; team_uid: string; factory_uid: string }
export interface MetricCount { total: number; series?: number[] }
export interface LatencyStage { median_seconds: number | null; measured_pr_count: number }
export interface FactoryMetricsData {
  run_count: MetricCount;
  pr_count: MetricCount;
  merged_pr_count: MetricCount;
  autonomy_funnel: { total_merged: number; factory_merged: number; factory_merged_observed: number; merged_without_human_code_change: number; repos: string[] };
  impact: { additions: number; deletions: number; merged_pr_count: number; measured_pr_count: number };
  pr_latency: { merged_pr_count: number; kickoff_to_pr: LatencyStage; pr_to_first_review: LatencyStage; first_review_to_merge: LatencyStage; kickoff_to_merge: LatencyStage };
  average_human_interactions_per_pr: { average: number; series?: number[] };
}
export interface FactoryMetricsResponse extends MetricsEnvelope { group_by_period?: MetricsPeriod; period_list?: string[]; data: FactoryMetricsData }

export interface DollarsBreakdown { compute: number; platform: number; inference: number; total: number }
export interface DollarsBreakdownSeries { compute: number[]; platform: number[]; inference: number[]; total: number[] }
export interface FactoryCostPerPRResponse extends MetricsEnvelope {
  group_by_period?: MetricsPeriod;
  period_list?: string[];
  data: {
    pr_count: number;
    dollars: DollarsBreakdown;
    mean: number | null;
    series?: { pr_count: number[]; dollars: DollarsBreakdownSeries; mean: (number | null)[]; compute_mean: (number | null)[]; platform_mean: (number | null)[]; inference_mean: (number | null)[] };
  };
}
export type CostBreakdownGroupBy = 'source' | 'user' | 'agent' | 'model';
export interface FactoryCostBreakdownResponse extends MetricsEnvelope {
  group_by: CostBreakdownGroupBy;
  group_by_period?: MetricsPeriod;
  period_list?: string[];
  data: { total: DollarsBreakdown; groups: { key: string; label?: string; deleted: boolean; dollars: DollarsBreakdown; series?: DollarsBreakdownSeries }[] };
}
export type RunBreakdownGroupBy = 'agent_type' | 'status' | 'source' | 'root_vs_subrun' | 'model' | 'harness';
export interface FactoryRunBreakdownResponse extends MetricsEnvelope {
  group_by: RunBreakdownGroupBy;
  group_by_period?: MetricsPeriod;
  period_list?: string[];
  data: { total: number; root_run_count: number; root_runs_only?: boolean; groups: { key: string; label?: string; total: number; series?: number[] }[] };
}

export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed';
export interface PullRequestHumanInteractions {
  opened: number;
  code_push: number;
  review_approved: number;
  review_changes_requested: number;
  review_commented: number;
  comment: number;
  review_comment: number;
  pr_action: number;
  follow_up_message: number;
  total: number;
}
export interface PullRequestCycleTime { kickoff_to_pr: number | null; pr_to_first_review: number | null; first_review_to_merge: number | null; kickoff_to_merge: number | null }
export interface FactoryPullRequest {
  /** `LOCAL` is this server's extension for a branch handed off without a pull request. */
  provider: 'GITHUB' | 'GITLAB' | 'AZURE_DEVOPS' | 'LOCAL';
  repo_full_name: string;
  pr_number: number;
  url: string;
  title: string | null;
  author_login: string | null;
  factory_uid: string;
  team_uid: string;
  state: PullRequestState;
  opened_at: string | null;
  first_human_review_at: string | null;
  merged_at: string | null;
  closed_at: string | null;
  updated_at: string;
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  num_commits: number | null;
  human_interactions: PullRequestHumanInteractions;
  human_code_change: boolean;
  history_complete: boolean;
  runs: { run_id: string; root_run_id: string; created_at: string }[];
  kickoff_at: string | null;
  cycle_time: PullRequestCycleTime;
  x_wf: { task_uid: string; artifact_uid: string };
}
export interface FactoryPullRequestsResponse extends MetricsEnvelope { data: FactoryPullRequest[]; page_info: PageInfo }
export interface FactoryTopPR extends Omit<FactoryPullRequest, 'x_wf'> {
  dollars: DollarsBreakdown;
  creator: RunCreatorInfo | null;
  source: string | null;
  requested_model_id: string | null;
  models: { model_id: string; inference_dollars: number }[];
  x_wf: { task_uid: string; artifact_uid: string };
}
export interface FactoryTopPRsResponse extends MetricsEnvelope { data: FactoryTopPR[] }
export interface FactoryCostByPRSizeResponse extends MetricsEnvelope {
  group_by_period?: MetricsPeriod;
  period_list?: string[];
  data: { pr_count: number; sized_pr_count: number; buckets: { size: 'S' | 'M' | 'L' | 'XL'; pr_count: number; mean: number | null; mean_series?: (number | null)[] }[] };
}

// ====================================================================== App API (this project's own)

export interface Diagnostic { severity: 'error' | 'warning'; file: string; path?: string; message: string }
export interface DefinitionFile { path: string; content: string }

/**
 * Where a factory's definition lives, in Warp's terms. `managed`: this server keeps it in a
 * repository of its own and the UI edits it. `github`: it lives in the team's repository, is
 * changed by pull request, and is read-only here.
 */
export interface DefinitionSource {
  mode: 'managed' | 'github';
  /** Production branch: merges to it update the factory. */
  branch: string;
  /** `owner/name` of the repository holding a GitHub-managed definition. */
  repo?: string;
  /** Directory of the definition inside that repository. */
  path?: string;
  /** Link to the files on the code host. */
  url?: string;
  /** Commit the running definition was read from. */
  head_sha: string | null;
}

/** A change to the factory's own definition proposed on a branch; merged only when a person approves it. */
export interface DefinitionChange {
  summary: string;
  branch: string;
  branch_uid: string;
  base_sha: string | null;
  head_sha: string | null;
  /** Pull request carrying the change, for a GitHub-managed definition. */
  pull_request_url?: string;
  files: { path: string; status: 'added' | 'modified' | 'deleted' }[];
  /** Unified diff against the production branch. */
  diff: string;
}

export interface DefinitionCommit { sha: string; message: string; author: string; committed_at: string; files: string[] }

export interface TriggerView { provider: string; event: string; filter?: Record<string, unknown>; schedule?: { name?: string; cron: string }; next_run_at?: string }
export interface AutomationView { uid: string; name: string; display_name?: string; enabled: boolean; agent: string; triggers: TriggerView[]; prompt: string; file: string }
export interface RunnerView { uid: string; name: string; description?: string; os: string; arch: string; docker_image?: string; setup_commands: string[]; instance_shape?: { vcpus: number; memory_gb: number } }
export interface WebhookView {
  uid: string;
  name: string;
  enabled: boolean;
  auth_mode: 'token' | 'url_token' | 'signature';
  signature_scheme?: string;
  secret_name: string;
  secret_configured: boolean;
  delivery_id_header?: string;
  /** Path to POST deliveries to (url_token secrets are not included). */
  path: string;
}
/**
 * Body of `POST /agent/identities` and `PUT /agent/identities/:uid` (Warp's CreateAgentRequest
 * and UpdateAgentRequest, less what has no meaning here). On update a field left out or null is
 * unchanged and an empty value clears it. The agent is written as `agents/<name>/agent.md`.
 */
export interface AgentWriteRequest {
  name?: string;
  description?: string | null;
  prompt?: string | null;
  default_runner_uid?: string | null;
  secrets?: { name: string }[] | null;
  base_model?: string | null;
  base_harness?: string | null;
  harness?: { type?: string; model_id?: string; reasoning_level?: string } | null;
  mcp_servers?: Record<string, MCPServerConfig> | null;
  x_wf?: { factory_uid?: string; agent_type?: string; spawnable_by?: string[] };
}
export interface SkillView { name: string; scope: string; description?: string; file: string }
/** A factory-owned model router: its name can be used wherever a model is accepted. */
export interface RouterView { uid: string; name: string; display_name?: string; type: 'complexity' | 'prompt'; default: string; routes: { label: string; description?: string; model: string }[]; file: string }

/** Everything the dashboard shows about a factory's definition. */
export interface FactoryDefinitionView {
  factory: Factory;
  /** Directory the definition is read from. */
  path: string;
  loaded_at: string;
  diagnostics: Diagnostic[];
  agents: AgentResponse[];
  automations: AutomationView[];
  runners: RunnerView[];
  webhooks: WebhookView[];
  skills: SkillView[];
  routers: RouterView[];
  self_improvement_agent: { model: string; resolved_model: string; resolved_harness: string; guidance: string; file?: string };
  repositories: (FactoryRepository & { local_path?: string; url?: string })[];
}

export interface RunEvent {
  id: number;
  run_id: string;
  ts: string;
  type: 'user' | 'assistant' | 'thinking' | 'tool_call' | 'tool_result' | 'status' | 'error' | 'system';
  text?: string;
  tool?: { id?: string; name: string; input?: unknown; output?: string; is_error?: boolean };
}

/** The human-facing conversation of a task (requester <-> foreman). */
export interface ThreadMessage {
  id: string;
  task_uid: string;
  ts: string;
  role: 'human' | 'agent' | 'system';
  author: string;
  kind: 'message' | 'update' | 'question' | 'handoff' | 'event';
  text: string;
  run_id?: string;
}

export interface TaskDetail { task: FactoryTask; runs: RunItem[]; thread: ThreadMessage[]; notifications: FactoryInboxItem[]; artifacts: ArtifactItem[] }
export interface RunDetail { run: RunItem; task: FactoryTask | null; children: RunItem[]; events: RunEvent[]; scores: RunScoreItem[] }

export type HomeStatus = 'WAITING_ON_YOU' | 'ACTIVE' | 'COMPLETE' | 'BLOCKED' | 'FAILED';
export interface HomeRow { task: FactoryTask; root_run: RunItem; notifications: FactoryInboxItem[]; status: HomeStatus; cost_usd: number }
export interface HomeResponse { rows: HomeRow[]; counts: Partial<Record<HomeStatus, number>> }

/** How a person responds to a notification. `dismiss` marks it resolved without telling the agent anything. */
export interface ResolveNotificationRequest {
  /** question: `answer`. spec_review: `approve` | `request_changes`. pr_review: `merged` | `request_changes` | `closed`. Any: `dismiss`. */
  action: 'answer' | 'approve' | 'request_changes' | 'merged' | 'closed' | 'dismiss';
  message?: string;
}

export interface AutomationFire {
  id: string;
  factory_uid: string;
  automation: string;
  provider: string;
  event: string;
  ts: string;
  summary: string;
  run_id?: string;
  task_uid?: string;
  /** True when the event continued an existing task instead of starting one. */
  continued?: boolean;
}
export interface WebhookDelivery { id: string; factory_uid: string; webhook: string; ts: string; status: 'accepted' | 'rejected' | 'deduplicated'; reason?: string; delivery_id?: string; body?: unknown; started_runs: string[] }

export interface SelfImprovementRunView {
  uid: string;
  factory_uid: string;
  /** The agent whose failures this run investigates. */
  agent: string;
  trigger: 'scheduled' | 'manual';
  task_uid: string;
  run_id: string;
  failing_run_ids: string[];
  scorers: string[];
  created_at: string;
  task?: FactoryTask;
  /** Definition changes it proposed, open or resolved. */
  proposals: FactoryInboxItem[];
  artifacts: ArtifactItem[];
}
export interface SelfImprovementStatus {
  /** Unreviewed failures per agent that trigger a scheduled run. */
  threshold: number;
  /** A scheduled run also starts when an agent's oldest unreviewed failure is this old. */
  max_age_days: number;
  enabled_scorers: string[];
  agents: { agent: string; unreviewed_failures: number; oldest_failure_at?: string; due: boolean; scorers: string[] }[];
  runs: SelfImprovementRunView[];
}

/** `GET /app/factory/:uid/integrations/slack`: the factory's Slack app. */
export interface SlackStatus {
  connected: boolean;
  team: string | null;
  bot_user_id: string | null;
  workspace_url: string | null;
  error: string | null;
  events_url: string;
  /** Paste into Slack's "create an app from a manifest". */
  manifest: Record<string, unknown>;
}
/** `GET /app/integrations`: what this server is connected to. */
export interface IntegrationsStatus {
  github: {
    mode: 'app' | 'token' | 'none';
    bot_login: string | null;
    mention_handles: string[];
    webhook_url: string;
    app_url: string | null;
    /** Opening this in a browser creates the GitHub App. Null once an app is configured. */
    create_app_url: string | null;
    webhook_secret_configured: boolean;
    repositories: { repo: string; accessible: boolean }[];
  };
  linear: { configured: boolean; webhook_url: string; webhook_secret_configured: boolean };
  jira: { configured: boolean; site: string | null; webhook_url: string; webhook_secret_configured: boolean; account_id: string | null };
  teams: { configured: boolean; app_id: string | null; messaging_endpoint: string };
  gitlab: { configured: boolean; url: string; webhook_url: string; webhook_secret_configured: boolean };
  azure_devops: { configured: boolean; url: string | null; webhook_url: string; webhook_secret_configured: boolean };
  slack: (SlackStatus & { factory_uid: string; factory_name: string })[];
}

/** `POST /agent/runs` (Warp's RunAgentRequest, less skills, attachments and environments). */
export interface RunAgentRequest {
  prompt?: string;
  title?: string;
  /** The agent to run. Without it: the main agent of `x_wf.factory_uid`, or of the only factory. */
  agent_identity_uid?: string;
  /** Continue this conversation instead of starting a run. */
  conversation_id?: string;
  parent_run_id?: string;
  metadata?: Record<string, string>;
  config?: { name?: string; model_id?: string; harness?: { type?: string; model_id?: string; reasoning_level?: string } };
  x_wf?: { factory_uid?: string };
}
export interface RunAgentResponse { run_id: string; /** Deprecated by Warp; equals `run_id`. */ task_id: string; state: RunState; at_capacity: boolean }
/** Body of `POST /agent/schedules` and `PUT /agent/schedules/:id`. A schedule is an automation file with a schedule trigger. */
export interface ScheduledAgentRequest {
  name?: string;
  cron_schedule?: string;
  prompt?: string;
  enabled?: boolean;
  agent_uid?: string;
  agent_config?: { model_id?: string };
  x_wf?: { factory_uid?: string };
}
export interface ScheduledAgentItem {
  id: string; name: string; cron_schedule: string; enabled: boolean; prompt: string; last_spawn_error: string | null;
  agent_uid?: string; agent_config?: { name?: string; model_id?: string }; created_at: string; updated_at: string; created_by?: RunCreatorInfo;
  history: { last_ran: string | null; next_run: string | null }; scope: { type: 'User' | 'Team'; uid?: string };
  x_wf: { factory_uid: string; automation: string; file: string };
}
export interface ListScheduledAgentsResponse { schedules: ScheduledAgentItem[] }
/** A factory's runner seen as one of Warp's environments: an image, repositories and setup commands. Read-only. */
export interface CloudEnvironment {
  uid: string; last_updated: string; last_task_run_timestamp: string | null; setup_failed: boolean;
  config: { name: string; description: string | null; docker_image: string; github_repos: { owner: string; repo: string }[]; setup_commands: string[]; secrets: { name: string }[] };
  scope: { type: 'User' | 'Team'; uid?: string }; creator?: RunCreatorInfo;
  x_wf: { factory_uid: string; runner: string; file: string };
}
export interface ListEnvironmentsResponse { environments: CloudEnvironment[] }

/** `GET /app/me`: who the caller is. */
export interface MeResponse { user: RunCreatorInfo; team_uid: string; team_role: 'USER' | 'EDITOR' | 'ADMIN'; auth_required: boolean }
/** `GET /app/templates/agents`: starting files for a new agent of each kind. */
export interface AgentTemplatesResponse { agents: { kind: string; label: string; suggested_name: string; content: string }[] }
/** `GET /agent/artifacts/:uid` for a screenshot or file: where to fetch it, for a limited time. */
export interface FileArtifactResponse {
  artifact_uid: string; artifact_type: 'SCREENSHOT' | 'FILE'; created_at: string;
  data: { download_url: string; expires_at: string; content_type?: string; filepath?: string; filename?: string; title?: string; description?: string; size_bytes?: number };
}
export interface UserView { uid: string; display_name: string; email?: string; admin: boolean; service_account: boolean; created_at: string }
export interface UserRequest { display_name?: string; email?: string | null; admin?: boolean; service_account?: boolean }
export interface ApiKeyView { id: string; name: string; prefix: string; created_at: string; last_used_at?: string }

/** A memory store a factory's agents use. `automatic`: the factory's own, shared by all its agents. */
export interface MemoryStoreView { uid: string; name: string; description?: string; access: 'read_write' | 'read_only'; instructions: string; automatic: boolean; owner_type: 'team' | 'service_account' }
export interface MemoryView { id: string; store_uid: string; store: string; title?: string; text: string; tags: string[]; run_id?: string; agent?: string; author?: string; created_at: string; updated_at: string; /** Present on search results. */ relevance?: number }
export interface MemoryRequest { text: string; title?: string; tags?: string[]; store_uid?: string }

/** Something in a factory's recent work that deserves attention. The findings are this server's own. */
export interface InsightView {
  id: string;
  kind: 'scorer_failing' | 'repeated_failure' | 'waiting_on_people' | 'costly_agent';
  severity: 'high' | 'medium' | 'low';
  title: string;
  detail: string;
  run_ids: string[];
  /** Present when `POST …/insights/<id>/fix` can start work on it. */
  fix?: { kind: 'self_improvement' | 'task'; label: string };
}
/** One change made through the API. */
export interface AuditEntry { id: string; at: string; actor: { uid: string; display_name?: string; type: string }; method: string; path: string; status: number; factory_uid?: string }

/** Team-wide controls. Every field is optional in a request; what is left out is unchanged. */
export interface TeamPolicyView {
  disabled_harnesses: string[];
  /** Model ids with `*` wildcards; empty allows every model. */
  allowed_models: string[];
  denied_models: string[];
  /** Regular expressions for shell commands: `deny` blocks a match anywhere; with `allow` set, a command must match one in full. */
  commands: { deny: string[]; allow: string[] };
  /** Days a finished task's transcripts and evidence are kept; null keeps them. */
  retention_days: number | null;
  /** Harnesses this server has, for the controls to list. */
  harnesses: string[];
}

/** A managed secret. Its value is never returned. */
export interface SecretView {
  name: string;
  description?: string;
  /** `store`: kept by this server. `environment`: supplied by the server's environment. `missing`: referenced by a definition but not set anywhere. */
  source: 'store' | 'environment' | 'missing';
  created_at?: string;
  updated_at?: string;
  /** Agents, webhooks and scorers whose definition names this secret. */
  used_by: { factory_uid: string; factory_name: string; kind: 'agent' | 'webhook' | 'factory'; name: string }[];
}
export interface SecretRequest { value?: string; description?: string | null }

/** Spending limits for the current calendar month (UTC), in US dollars. `null` means no limit. */
export interface BudgetStatus {
  period_start: string;
  team: { limit_usd: number | null; spent_usd: number };
  users: { uid: string; display_name?: string; limit_usd: number | null; spent_usd: number }[];
}
export interface BudgetRequest { team_monthly_usd?: number | null; users?: Record<string, number | null> }

export interface ArtifactDiff { available: boolean; diff?: string; reason?: string }

export interface ServerInfo {
  version: string;
  mode: 'local' | 'cloud';
  team_uid: string;
  user: RunCreatorInfo;
  harnesses: string[];
  efforts: string[];
  default_harness: string;
  auth_required: boolean;
}

/** Server-sent event payloads on `GET /api/v1/app/events`. */
export type LiveEvent =
  | { type: 'run'; run: RunItem }
  | { type: 'run_event'; run_id: string; event: RunEvent }
  | { type: 'task'; task: FactoryTask; deleted?: boolean }
  | { type: 'thread'; message: ThreadMessage }
  | { type: 'notification'; item: FactoryInboxItem }
  | { type: 'artifact'; artifact: ArtifactItem }
  | { type: 'score'; run_id: string; factory_uid: string; scorer_uid: string }
  /** A benchmark run or one of its trials changed; refetch it. */
  | { type: 'benchmark'; factory_uid: string; benchmark_run_uid: string }
  | { type: 'self_improvement'; factory_uid: string }
  | { type: 'factory'; uid: string };
