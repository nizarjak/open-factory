/**
 * Typed bindings for every REST route the dashboard uses.
 *
 * Paths without `/app` are Warp's Platform API; `/app/...` is this project's own
 * (threads, human gates, definition files). Lists are cursor-paginated: bindings
 * that the UI shows "in full" follow `next_cursor` to the end (see `fetchAll`),
 * the others return one page with its `page_info`.
 */
import type {
  AgentTemplatesResponse,
  ApiKeyView,
  ArtifactDiff,
  AuditEntry,
  AutomationFire,
  BenchmarkResults,
  BenchmarkRun,
  BenchmarkRunLaunchResponse,
  BenchmarkRunList,
  BenchmarkSuiteCreateRequest,
  BenchmarkSuiteDetail,
  BenchmarkSuitePatchRequest,
  BenchmarkSuiteTask,
  BenchmarkSuiteTaskCreateRequest,
  BenchmarkSuiteTaskPatchRequest,
  BenchmarkTrial,
  BenchmarkTrialList,
  BudgetRequest,
  BudgetStatus,
  ConnectedSelfHostedWorker,
  CostBreakdownGroupBy,
  CreateScorerRequest,
  DefaultFactoryRoleResponse,
  DefinitionCommit,
  DefinitionFile,
  Factory,
  FactoryCostBreakdownResponse,
  FactoryCostPerPRResponse,
  FactoryDefinitionView,
  FactoryInboxItem,
  FactoryInboxMutationResponse,
  FactoryMetricsResponse,
  FactoryPullRequest,
  FactoryPullRequestsResponse,
  FactoryRunBreakdownResponse,
  FactoryRunRequest,
  FactoryRunResponse,
  FactoryTask,
  FactoryTaskStage,
  FactoryTopPRsResponse,
  FactoryUserRoleResponse,
  FactoryUserRolesResponse,
  FileArtifactResponse,
  GetRunScoresResponse,
  HomeResponse,
  HomeStatus,
  InsightView,
  LaunchBenchmarkRunRequest,
  ListBenchmarkSuitesResponse,
  ListFactoriesResponse,
  ListFactoryInboxResponse,
  ListFactoryTasksResponse,
  ListModelsResponse,
  ListRunsResponse,
  ListScorerResultsResponse,
  ListScorersResponse,
  ManualScoringDispatchResponse,
  MemoryRequest,
  MemoryStoreView,
  MemoryView,
  MeResponse,
  MetricsPeriod,
  PageInfo,
  ResolveNotificationRequest,
  RunBreakdownGroupBy,
  RunDetail,
  RunFollowupResponse,
  RunItem,
  RunState,
  ScorerListItem,
  ScorerMetricsResponse,
  ScorerResponse,
  SecretView,
  SelfImprovementStatus,
  ServerInfo,
  TaskDetail,
  TeamPolicyView,
  UpdateScorerRequest,
  UserRequest,
  UserView,
  WebhookDelivery,
} from '../types';
import { request } from './client';

const enc = encodeURIComponent;

/** Largest page the list endpoints accept (runs and pull requests accept more, see their bindings). */
const MAX_LIMIT = 100;
/** Safety stop for `fetchAll`: 50 pages of 100 is far beyond what a page can usefully show. */
const MAX_PAGES = 50;

/** Follows `next_cursor` until the listing ends, concatenating the pages. */
async function fetchAll<R extends { page_info: PageInfo }, T>(page: (cursor: string | undefined) => Promise<R>, items: (res: R) => T[]): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const res = await page(cursor);
    out.push(...(items(res) ?? []));
    cursor = res.page_info?.has_next_page ? res.page_info.next_cursor : undefined;
    if (!cursor) break;
  }
  return out;
}

/** A date range for the metrics endpoints. With `group_by_period` the response carries series. */
export interface MetricsRange {
  start_date?: string;
  end_date?: string;
  group_by_period?: MetricsPeriod;
}

export interface SimulateEventRequest {
  provider: string;
  event: string;
  attrs?: Record<string, unknown>;
  payload?: Record<string, unknown>;
}

export interface DefinitionCommitDetail {
  sha: string;
  /** Unified diff of the commit against its parent. */
  diff: string;
  /** The definition files as of the commit. */
  files: DefinitionFile[];
}

export interface StartedSelfImprovementRun {
  uid: string;
  agent: string;
  task_uid: string;
  run_id: string;
}

/** GitHub connection of the whole server (`GET /app/integrations`). Not in `src/api/types.ts` yet. */
export interface GitHubIntegrationStatus {
  /** `app`: a GitHub App; `token`: a personal access token; `none`: not connected. */
  mode: string;
  bot_login: string | null;
  mention_handles?: string[];
  webhook_url: string;
  app_url: string | null;
  /** Opening this in a browser creates the app on GitHub and returns with its credentials. */
  create_app_url: string | null;
  webhook_secret_configured: boolean;
  /** Every GitHub repository of every factory, and whether the connection can reach it. */
  repositories: { repo: string; accessible: boolean }[];
}

/** Slack app of one factory (`GET /app/factory/:uid/integrations/slack`). */
export interface SlackIntegrationStatus {
  connected: boolean;
  team: string | null;
  bot_user_id?: string | null;
  workspace_url?: string | null;
  error: string | null;
  events_url: string;
  /** App manifest to paste into Slack's "create app from manifest". */
  manifest: unknown;
}

export interface TrackerIntegrationStatus {
  configured: boolean;
  webhook_url: string;
  webhook_secret_configured: boolean;
  site?: string | null;
}

export interface IntegrationsStatus {
  github: GitHubIntegrationStatus;
  linear?: TrackerIntegrationStatus;
  jira?: TrackerIntegrationStatus;
  slack: (SlackIntegrationStatus & { factory_uid: string; factory_name: string })[];
}

/** A newly issued API key. `token` is returned this once; the server keeps only its hash. */
export interface IssuedApiKey {
  id: string;
  prefix: string;
  token: string;
}

/** A starting file for "New agent" (`GET /app/templates/agents`). */
export type AgentTemplate = AgentTemplatesResponse['agents'][number];

/** A team memory store (`GET /app/memory-stores`). Not in `src/api/types.ts` yet. */
export interface TeamMemoryStore {
  uid: string;
  name: string;
  description?: string;
  created_at: string;
}

/** `GET /app/factory/:uid/memory`: the factory's stores and what is in them (or the search hits). */
export interface FactoryMemoryResponse {
  stores: MemoryStoreView[];
  memories: MemoryView[];
}

/** What `POST …/insights/:id/fix` started. Not in `src/api/types.ts` yet. */
export interface InsightFixResponse {
  kind: 'self_improvement' | 'task';
  task_uids: string[];
}

export interface AuditPage {
  entries: AuditEntry[];
  page_info: PageInfo;
}

export type InboxScope = 'mine' | 'team';

export const api = {
  info: (signal?: AbortSignal) => request<ServerInfo>('GET', '/app/info', { signal }),
  models: (signal?: AbortSignal) => request<ListModelsResponse>('GET', '/agent/models', { signal }),
  workers: (signal?: AbortSignal) => request<{ workers: ConnectedSelfHostedWorker[] }>('GET', '/agent/connected-self-hosted-workers', { signal }),

  // ------------------------------------------------------------ integrations
  integrations: (signal?: AbortSignal) => request<IntegrationsStatus>('GET', '/app/integrations', { signal }),
  slackIntegration: (uid: string, signal?: AbortSignal) => request<SlackIntegrationStatus>('GET', `/app/factory/${enc(uid)}/integrations/slack`, { signal }),
  /** The server checks the token with Slack before storing it; a rejected token answers 400. */
  connectSlack: (uid: string, body: { bot_token: string; signing_secret: string }) =>
    request<SlackIntegrationStatus>('PUT', `/app/factory/${enc(uid)}/integrations/slack`, { body }),
  disconnectSlack: (uid: string) => request<void>('DELETE', `/app/factory/${enc(uid)}/integrations/slack`),

  // ------------------------------------------------------------ team: users, keys, roles, secrets, budgets
  me: (signal?: AbortSignal) => request<MeResponse>('GET', '/app/me', { signal }),
  users: async (signal?: AbortSignal): Promise<UserView[]> => (await request<{ users: UserView[] }>('GET', '/app/users', { signal })).users ?? [],
  /** Writes under users, secrets and budgets need the Admin role; others answer 403 `not_authorized`. */
  createUser: (body: UserRequest) => request<UserView>('POST', '/app/users', { body }),
  updateUser: (uid: string, body: UserRequest) => request<UserView>('PATCH', `/app/users/${enc(uid)}`, { body }),
  deleteUser: (uid: string) => request<void>('DELETE', `/app/users/${enc(uid)}`),
  userKeys: async (uid: string, signal?: AbortSignal): Promise<ApiKeyView[]> =>
    (await request<{ keys: ApiKeyView[] }>('GET', `/app/users/${enc(uid)}/api-keys`, { signal })).keys ?? [],
  issueUserKey: (uid: string, name: string) => request<IssuedApiKey>('POST', `/app/users/${enc(uid)}/api-keys`, { body: { name } }),
  revokeUserKey: (uid: string, id: string) => request<void>('DELETE', `/app/users/${enc(uid)}/api-keys/${enc(id)}`),
  myKeys: async (signal?: AbortSignal): Promise<ApiKeyView[]> => (await request<{ keys: ApiKeyView[] }>('GET', '/app/me/api-keys', { signal })).keys ?? [],
  issueMyKey: (name: string) => request<IssuedApiKey>('POST', '/app/me/api-keys', { body: { name } }),
  revokeMyKey: (id: string) => request<void>('DELETE', `/app/me/api-keys/${enc(id)}`),

  teamDefaultRole: (teamUid: string, signal?: AbortSignal) =>
    request<DefaultFactoryRoleResponse>('GET', `/team/${enc(teamUid)}/default-factory-role`, { signal }),
  /** `null` removes the team default (the system default, Editor, applies again). */
  setTeamDefaultRole: (teamUid: string, role: 'USER' | 'EDITOR' | null) =>
    request<DefaultFactoryRoleResponse>('PUT', `/team/${enc(teamUid)}/default-factory-role`, { body: { stored_default_role: role } }),
  teamRoles: (teamUid: string, signal?: AbortSignal) => request<FactoryUserRolesResponse>('GET', `/team/${enc(teamUid)}/factory-roles`, { signal }),
  setTeamRoles: (teamUid: string, userUids: string[], role: 'USER' | 'EDITOR') =>
    request<FactoryUserRolesResponse>('PATCH', `/team/${enc(teamUid)}/factory-roles`, { body: { user_uids: userUids, role } }),
  factoryRoles: (uid: string, signal?: AbortSignal) => request<FactoryUserRolesResponse>('GET', `/factory/${enc(uid)}/factory-roles`, { signal }),
  setFactoryRole: (uid: string, userUid: string, role: 'USER' | 'EDITOR') =>
    request<FactoryUserRoleResponse>('PUT', `/factory/${enc(uid)}/factory-roles/${enc(userUid)}`, { body: { role } }),

  /** One person's role on a factory (assigned there, else team-wide, else the team default). */
  factoryRole: (uid: string, userUid: string, signal?: AbortSignal) =>
    request<FactoryUserRoleResponse>('GET', `/factory/${enc(uid)}/factory-roles/${enc(userUid)}`, { signal }),
  /** Takes an assigned role away, so the next scope's applies again (team-wide role, then the team default). */
  unsetFactoryRole: (uid: string, userUid: string) => request<FactoryUserRoleResponse>('DELETE', `/factory/${enc(uid)}/factory-roles/${enc(userUid)}`),
  unsetTeamRole: (teamUid: string, userUid: string) => request<FactoryUserRoleResponse>('DELETE', `/team/${enc(teamUid)}/factory-roles/${enc(userUid)}`),

  secrets: async (signal?: AbortSignal): Promise<SecretView[]> => (await request<{ secrets: SecretView[] }>('GET', '/app/secrets', { signal })).secrets ?? [],
  /** Creates or rotates. `value` is write-only; omit it to change only the description. */
  putSecret: (name: string, body: { value?: string; description?: string | null }) => request<SecretView>('PUT', `/app/secrets/${enc(name)}`, { body }),
  deleteSecret: (name: string) => request<void>('DELETE', `/app/secrets/${enc(name)}`),

  budgets: (signal?: AbortSignal) => request<BudgetStatus>('GET', '/app/budgets', { signal }),
  setBudgets: (body: BudgetRequest) => request<BudgetStatus>('PUT', '/app/budgets', { body }),

  /** Team-wide controls. Reading is open to everyone; `PUT` needs the Admin role and answers 400 with the reason for a bad value. */
  policy: (signal?: AbortSignal) => request<TeamPolicyView>('GET', '/app/policy', { signal }),
  setPolicy: (body: Partial<Omit<TeamPolicyView, 'harnesses'>>) => request<TeamPolicyView>('PUT', '/app/policy', { body }),
  /** One page of the audit trail, newest first. Admins see everyone's changes; others see their own. */
  audit: (q: { limit?: number; cursor?: string; factory_uid?: string; actor_uid?: string } = {}, signal?: AbortSignal) =>
    request<AuditPage>('GET', '/app/audit', { query: { ...q }, signal }),

  // ------------------------------------------------------------ memory
  /** A factory's stores and memories; with `q` the memories are the best search hits (the server returns at most 20), carrying `relevance`. */
  memory: (uid: string, q?: string, signal?: AbortSignal) =>
    request<FactoryMemoryResponse>('GET', `/app/factory/${enc(uid)}/memory`, { query: { q, limit: q ? 20 : undefined }, signal }),
  /** Writes under memory need the Editor role (403 `not_authorized` otherwise). */
  addMemory: (uid: string, body: MemoryRequest) => request<MemoryView>('POST', `/app/factory/${enc(uid)}/memory`, { body }),
  deleteMemory: (uid: string, id: string) => request<void>('DELETE', `/app/factory/${enc(uid)}/memory/${enc(id)}`),
  memoryStores: async (signal?: AbortSignal): Promise<TeamMemoryStore[]> =>
    (await request<{ stores: TeamMemoryStore[] }>('GET', '/app/memory-stores', { signal })).stores ?? [],
  createMemoryStore: (body: { name: string; description?: string }) => request<TeamMemoryStore>('POST', '/app/memory-stores', { body }),
  /** Attaches a team store to the factory, or changes how it is attached. `instructions` are required. */
  attachMemoryStore: (uid: string, storeUid: string, body: { access: MemoryStoreView['access']; instructions: string }) =>
    request<{ stores: MemoryStoreView[] }>('PUT', `/app/factory/${enc(uid)}/memory-stores/${enc(storeUid)}`, { body }),
  detachMemoryStore: (uid: string, storeUid: string) => request<void>('DELETE', `/app/factory/${enc(uid)}/memory-stores/${enc(storeUid)}`),

  // ------------------------------------------------------------ insights
  insights: async (uid: string, signal?: AbortSignal): Promise<InsightView[]> =>
    (await request<{ insights: InsightView[] }>('GET', `/app/factory/${enc(uid)}/insights`, { signal })).insights ?? [],
  /** Starts the work that addresses an insight: a self-improvement run, or a task. */
  fixInsight: (uid: string, id: string) => request<InsightFixResponse>('POST', `/app/factory/${enc(uid)}/insights/${enc(id)}/fix`),

  // ------------------------------------------------------------ factories
  factories: (signal?: AbortSignal) =>
    fetchAll(
      (cursor) => request<ListFactoriesResponse>('GET', '/factory', { query: { limit: MAX_LIMIT, sort_by: 'title', sort_order: 'asc', cursor }, signal }),
      (res) => res.factories,
    ),
  factory: (uid: string, signal?: AbortSignal) => request<Factory>('GET', `/factory/${enc(uid)}`, { signal }),
  /** New request to the factory's foreman. The task is created with the run: `x_wf.task_uid`. */
  createRun: (uid: string, body: FactoryRunRequest) =>
    request<FactoryRunResponse>('POST', `/factory/${enc(uid)}/runs`, { body, headers: { 'x-wf-source': 'chat' } }),
  /** Starting files for a new agent of each kind (Triage, Spec, Code, Review, Verify, Custom). */
  agentTemplates: async (signal?: AbortSignal): Promise<AgentTemplate[]> =>
    (await request<AgentTemplatesResponse>('GET', '/app/templates/agents', { signal })).agents ?? [],

  // ------------------------------------------------------------ definition
  definition: (uid: string, signal?: AbortSignal) => request<FactoryDefinitionView>('GET', `/app/factory/${enc(uid)}/definition`, { signal }),
  reloadFactory: (uid: string) => request<FactoryDefinitionView>('POST', `/app/factory/${enc(uid)}/reload`),
  /** The files of the running definition, or of a commit when `ref` is given. */
  files: (uid: string, signal?: AbortSignal, ref?: string) =>
    request<{ files: DefinitionFile[] }>('GET', `/app/factory/${enc(uid)}/files`, { query: { ref }, signal }),
  /**
   * Rejects with a 422 ApiError whose `body.diagnostics` lists the problems; nothing is written.
   * A definition managed in GitHub answers 409 with `reason: managed_in_github`.
   */
  saveFiles: (uid: string, files: DefinitionFile[], deleted: string[], message?: string) =>
    request<FactoryDefinitionView>('PUT', `/app/factory/${enc(uid)}/files`, {
      body: { files, deleted, ...(message?.trim() ? { message: message.trim() } : {}) },
    }),
  history: (uid: string, signal?: AbortSignal, limit = 100) =>
    request<{ commits: DefinitionCommit[] }>('GET', `/app/factory/${enc(uid)}/history`, { query: { limit }, signal }),
  commit: (uid: string, sha: string, signal?: AbortSignal) =>
    request<DefinitionCommitDetail>('GET', `/app/factory/${enc(uid)}/history/${enc(sha)}`, { signal }),
  restoreCommit: (uid: string, sha: string) => request<FactoryDefinitionView>('POST', `/app/factory/${enc(uid)}/history/${enc(sha)}/restore`),

  // ------------------------------------------------------------ metrics, costs, pull requests
  metrics: (uid: string, range: MetricsRange, signal?: AbortSignal) =>
    request<FactoryMetricsResponse>('GET', `/factory/${enc(uid)}/metrics`, { query: { ...range }, signal }),
  runBreakdown: (uid: string, groupBy: RunBreakdownGroupBy, range: MetricsRange, signal?: AbortSignal) =>
    request<FactoryRunBreakdownResponse>('GET', `/factory/${enc(uid)}/metrics/run-breakdown`, { query: { group_by: groupBy, ...range }, signal }),
  costPerPr: (uid: string, range: MetricsRange, signal?: AbortSignal) =>
    request<FactoryCostPerPRResponse>('GET', `/factory/${enc(uid)}/costs/per-pr`, { query: { ...range }, signal }),
  costBreakdown: (uid: string, groupBy: CostBreakdownGroupBy, range: MetricsRange, signal?: AbortSignal) =>
    request<FactoryCostBreakdownResponse>('GET', `/factory/${enc(uid)}/costs/breakdown`, { query: { group_by: groupBy, ...range }, signal }),
  /** The most expensive pull requests opened in the range (at most 50). */
  topPrs: (uid: string, range: Pick<MetricsRange, 'start_date' | 'end_date'>, limit = 10, signal?: AbortSignal) =>
    request<FactoryTopPRsResponse>('GET', `/factory/${enc(uid)}/costs/per-pr/top`, { query: { ...range, limit }, signal }),
  pullRequests: (uid: string, q: { state?: FactoryPullRequest['state'][]; opened_after?: string; opened_before?: string; limit?: number }, signal?: AbortSignal) =>
    request<FactoryPullRequestsResponse>('GET', `/factory/${enc(uid)}/pull-requests`, { query: { ...q }, signal }),

  // ------------------------------------------------------------ automations and webhooks
  simulateEvent: (uid: string, body: SimulateEventRequest) =>
    request<{ fires: AutomationFire[] }>('POST', `/app/factory/${enc(uid)}/events`, { body }),
  runAutomation: (uid: string, name: string) =>
    request<{ fire: AutomationFire }>('POST', `/app/factory/${enc(uid)}/automations/${enc(name)}/run`),
  /** The 100 most recent fires, of one automation when it is named. */
  automationFires: (uid: string, signal?: AbortSignal, automation?: string) =>
    request<{ fires: AutomationFire[] }>('GET', `/app/factory/${enc(uid)}/automation-fires`, { query: { automation }, signal }),
  /** The 100 most recent deliveries. */
  webhookDeliveries: (uid: string, webhook?: string, signal?: AbortSignal) =>
    request<{ deliveries: WebhookDelivery[] }>('GET', `/app/factory/${enc(uid)}/webhook-deliveries`, { query: { webhook }, signal }),

  // ------------------------------------------------------------ scorers
  scorers: async (uid: string, signal?: AbortSignal): Promise<ScorerListItem[]> =>
    (await request<ListScorersResponse>('GET', `/factory/${enc(uid)}/scorers`, { signal })).scorers ?? [],
  /** 422 carries `diagnostics` when the scorer would make the definition invalid; 409 `managed_in_github` when it is read-only. */
  createScorer: (uid: string, body: CreateScorerRequest) => request<ScorerResponse>('POST', `/factory/${enc(uid)}/scorers`, { body }),
  updateScorer: (uid: string, scorerUid: string, body: UpdateScorerRequest) =>
    request<ScorerResponse>('PATCH', `/factory/${enc(uid)}/scorers/${enc(scorerUid)}`, { body }),
  deleteScorer: (uid: string, scorerUid: string) => request<void>('DELETE', `/factory/${enc(uid)}/scorers/${enc(scorerUid)}`),
  /** One page of a scorer's results, newest first, with the judge's reasoning. */
  scorerResults: (uid: string, scorerUid: string, q: { limit?: number; cursor?: string } = {}, signal?: AbortSignal) =>
    request<ListScorerResultsResponse>('GET', `/factory/${enc(uid)}/scorers/${enc(scorerUid)}/results`, {
      query: { include_reasons: true, limit: q.limit ?? 50, cursor: q.cursor },
      signal,
    }),
  /** Pass/fail trend of one scorer. `group_by_period` defaults to `day` on the server. */
  scorerMetrics: (uid: string, scorerUid: string, range: MetricsRange, signal?: AbortSignal) =>
    request<ScorerMetricsResponse>('GET', `/factory/${enc(uid)}/scorers/${enc(scorerUid)}/metrics`, { query: { ...range, include_cost: true }, signal }),
  /** Ask scorers to judge one run now. Each scorer answers with its own status. */
  dispatchScorers: (uid: string, runId: string, scorerUids: string[]) =>
    request<ManualScoringDispatchResponse>('POST', `/factory/${enc(uid)}/runs/${enc(runId)}/scorer_dispatch`, { body: { scorer_uids: scorerUids } }),
  runScores: (runId: string, signal?: AbortSignal) => request<GetRunScoresResponse>('GET', `/factory/runs/${enc(runId)}/scores`, { signal }),

  // ------------------------------------------------------------ benchmarks
  benchmarks: (uid: string, signal?: AbortSignal) =>
    fetchAll(
      (cursor) => request<ListBenchmarkSuitesResponse>('GET', `/factory/${enc(uid)}/benchmarks`, { query: { limit: MAX_LIMIT, cursor }, signal }),
      (res) => res.data,
    ),
  /** A suite with its tasks. */
  benchmark: (uid: string, suiteUid: string, signal?: AbortSignal) =>
    request<BenchmarkSuiteDetail>('GET', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}`, { signal }),
  createBenchmark: (uid: string, body: BenchmarkSuiteCreateRequest) =>
    request<BenchmarkSuiteDetail>('POST', `/factory/${enc(uid)}/benchmarks`, { body }),
  updateBenchmark: (uid: string, suiteUid: string, body: BenchmarkSuitePatchRequest) =>
    request<BenchmarkSuiteDetail>('PATCH', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}`, { body }),
  deleteBenchmark: (uid: string, suiteUid: string) => request<void>('DELETE', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}`),
  addBenchmarkTask: (uid: string, suiteUid: string, body: BenchmarkSuiteTaskCreateRequest) =>
    request<BenchmarkSuiteTask>('POST', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}/tasks`, { body }),
  updateBenchmarkTask: (uid: string, suiteUid: string, taskUid: string, body: BenchmarkSuiteTaskPatchRequest) =>
    request<BenchmarkSuiteTask>('PATCH', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}/tasks/${enc(taskUid)}`, { body }),
  deleteBenchmarkTask: (uid: string, suiteUid: string, taskUid: string) =>
    request<void>('DELETE', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}/tasks/${enc(taskUid)}`),
  /** Answers with the new run's `uid` only; read the run to show it. */
  launchBenchmark: (uid: string, suiteUid: string, body: LaunchBenchmarkRunRequest) =>
    request<BenchmarkRunLaunchResponse>('POST', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}/runs`, { body }),
  /** Every run of a suite, newest first, with its frozen launch settings (`details`). */
  benchmarkRuns: (uid: string, suiteUid: string, signal?: AbortSignal) =>
    fetchAll(
      (cursor) =>
        request<BenchmarkRunList>('GET', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}/runs`, {
          query: { include: ['details'], limit: MAX_LIMIT, cursor },
          signal,
        }),
      (res) => res.data,
    ),
  benchmarkRun: (uid: string, suiteUid: string, runUid: string, signal?: AbortSignal) =>
    request<BenchmarkRun>('GET', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}/runs/${enc(runUid)}`, {
      query: { include: ['details', 'summary_results'] },
      signal,
    }),
  /** Every trial of a run with its scoring results, metrics and attempts. */
  benchmarkTrials: (uid: string, suiteUid: string, runUid: string, signal?: AbortSignal) =>
    fetchAll<BenchmarkTrialList, BenchmarkTrial>(
      (cursor) =>
        request<BenchmarkTrialList>('GET', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}/runs/${enc(runUid)}/trials`, {
          query: { include: ['results', 'details'], limit: MAX_LIMIT, cursor },
          signal,
        }),
      (res) => res.data,
    ),
  benchmarkResults: (uid: string, suiteUid: string, runUid: string, signal?: AbortSignal) =>
    request<BenchmarkResults>('GET', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}/runs/${enc(runUid)}/results`, {
      query: { include: ['configuration_metrics', 'scorer_configuration_metrics', 'task_scorer_configuration_metrics'] },
      signal,
    }),
  cancelBenchmarkRun: (uid: string, suiteUid: string, runUid: string) =>
    request<BenchmarkRun>('POST', `/factory/${enc(uid)}/benchmarks/${enc(suiteUid)}/runs/${enc(runUid)}/cancel`),

  // ------------------------------------------------------------ self-improvement
  selfImprovement: (uid: string, signal?: AbortSignal) =>
    request<SelfImprovementStatus>('GET', `/app/factory/${enc(uid)}/self-improvement`, { signal }),
  runSelfImprovement: (uid: string) =>
    request<{ started: StartedSelfImprovementRun[] }>('POST', `/app/factory/${enc(uid)}/self-improvement/run`),

  // ------------------------------------------------------------ home and tasks
  home: (q: { status?: HomeStatus; factory_uid?: string; q?: string; scope?: InboxScope }, signal?: AbortSignal) =>
    request<HomeResponse>('GET', '/app/home', { query: q, signal }),
  /** Every task of a factory matching the filters, newest first. */
  tasks: (uid: string, q: { stage?: FactoryTaskStage[]; q?: string } = {}, signal?: AbortSignal) =>
    fetchAll(
      (cursor) =>
        request<ListFactoryTasksResponse>('GET', `/factory/${enc(uid)}/tasks`, {
          query: { stage: q.stage, q: q.q, full_list: true, sort_by: 'updated_at', limit: MAX_LIMIT, cursor },
          signal,
        }),
      (res) => res.tasks,
    ),
  /** A task with its runs, thread, notifications and artifacts. */
  task: (taskUid: string, signal?: AbortSignal) => request<TaskDetail>('GET', `/app/tasks/${enc(taskUid)}`, { signal }),
  sendTaskMessage: (taskUid: string, message: string) =>
    request<RunFollowupResponse>('POST', `/app/tasks/${enc(taskUid)}/messages`, { body: { message } }),
  cancelTask: (factoryUid: string, taskUid: string) => request<FactoryTask>('POST', `/factory/${enc(factoryUid)}/tasks/${enc(taskUid)}/cancel`),

  // ------------------------------------------------------------ runs
  /** One page of runs, most recently created first. The server accepts `limit` up to 500. */
  runs: (q: { factory_uid?: string; state?: RunState; limit?: number; cursor?: string }, signal?: AbortSignal) =>
    request<ListRunsResponse>('GET', '/agent/runs', { query: { ...q, sort_by: 'created_at', sort_order: 'desc' }, signal }),
  /** A run with its task, child runs, events and scores. */
  run: (runId: string, signal?: AbortSignal) => request<RunDetail>('GET', `/app/runs/${enc(runId)}`, { signal }),
  sendFollowup: (runId: string, message: string) =>
    request<RunFollowupResponse>('POST', `/agent/runs/${enc(runId)}/followups`, { body: { message } }),
  /** Answers with a confirmation string, not the run; refetch (or wait for the live event) to see the new state. */
  cancelRun: (runId: string) => request<string>('POST', `/agent/runs/${enc(runId)}/cancel`),
  /** 202: the agent stops its current turn and waits for a follow-up. 409 `no_live_session` when nothing is running. */
  interruptRun: (runId: string) => request<unknown>('POST', `/agent/runs/${enc(runId)}/interrupt`),
  /** Every run under `rootRunId` (not the root itself), at most 500. */
  runDescendants: async (rootRunId: string, signal?: AbortSignal): Promise<RunItem[]> =>
    (await request<ListRunsResponse>('GET', '/agent/runs', { query: { ancestor_run_id: rootRunId, limit: 500, sort_by: 'created_at', sort_order: 'asc' }, signal })).runs ?? [],
  /** One run in Warp's shape (with its own artifacts). */
  runItem: (runId: string, signal?: AbortSignal) => request<RunItem>('GET', `/agent/runs/${enc(runId)}`, { signal }),

  // ------------------------------------------------------------ notifications (human gates)
  /** Up to the 500 newest notifications. */
  notifications: (q: { status?: 'OPEN' | 'RESOLVED'; factory_uid?: string }, signal?: AbortSignal) =>
    request<{ items: FactoryInboxItem[] }>('GET', '/app/notifications', { query: q, signal }),
  resolveNotification: (uid: string, body: ResolveNotificationRequest) =>
    request<FactoryInboxItem>('POST', `/app/notifications/${enc(uid)}/resolve`, { body }),
  reopenNotification: (uid: string) => request<FactoryInboxItem>('POST', `/app/notifications/${enc(uid)}/reopen`),
  markNotificationsRead: (uids: string[]) =>
    request<FactoryInboxMutationResponse>('POST', '/factory-inbox/notifications/read', { body: { notification_uids: uids } }),
  markNotificationsUnread: (uids: string[]) =>
    request<FactoryInboxMutationResponse>('POST', '/factory-inbox/notifications/unread', { body: { notification_uids: uids } }),
  /** Open notifications, newest first. `mine`: addressed to the caller (with `is_read`); `team`: everyone's. */
  inbox: (scope: InboxScope, factoryUid?: string, signal?: AbortSignal) =>
    fetchAll(
      (cursor) => request<ListFactoryInboxResponse>('GET', '/factory-inbox', { query: { scope, factory_uid: factoryUid, limit: MAX_LIMIT, cursor }, signal }),
      (res) => res.items,
    ),

  // ------------------------------------------------------------ artifacts
  artifactDiff: (artifactUid: string, signal?: AbortSignal) => request<ArtifactDiff>('GET', `/app/artifacts/${enc(artifactUid)}/diff`, { signal }),
  /** A screenshot's or file's metadata with a signed `download_url` (valid about an hour: fetch it when rendering). */
  artifactFile: (artifactUid: string, signal?: AbortSignal) => request<FileArtifactResponse>('GET', `/agent/artifacts/${enc(artifactUid)}`, { signal }),
};
