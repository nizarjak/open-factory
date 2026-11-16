/** Typed bindings for every REST route the dashboard uses. */
import type {
  AttentionItem,
  AutomationFire,
  BenchmarkRun,
  BenchmarkRunDetail,
  BenchmarkSuiteView,
  BenchmarkTaskRequest,
  CreateRunRequest,
  CreateRunResponse,
  DefinitionFile,
  FactoryMetrics,
  FactoryView,
  HomeRow,
  LaunchBenchmarkRunRequest,
  ResolveAttentionRequest,
  Run,
  RunDetail,
  RunState,
  Score,
  ScorerRequest,
  ScoringDispatchResult,
  SelfImprovementRun,
  SelfImprovementStatus,
  ServerInfo,
  Stage,
  WebhookDelivery,
  WorkItem,
  WorkItemDetail,
} from '../types';
import { request } from './client';

const enc = encodeURIComponent;

export type HomeStatus = HomeRow['status'];

export interface HomeResponse {
  rows: HomeRow[];
  counts: Partial<Record<HomeStatus, number>>;
}

export interface ArtifactDiff {
  available: boolean;
  diff?: string;
  reason?: string;
}

export interface SimulateEventRequest {
  provider: string;
  event: string;
  attrs?: Record<string, unknown>;
  payload?: Record<string, unknown>;
}

export const api = {
  info: (signal?: AbortSignal) => request<ServerInfo>('GET', '/info', { signal }),

  // ------------------------------------------------------------ factories
  factories: (search?: string, signal?: AbortSignal) =>
    request<{ factories: FactoryView[] }>('GET', '/factory', { query: { search }, signal }),
  factory: (uid: string, signal?: AbortSignal) => request<FactoryView>('GET', `/factory/${enc(uid)}`, { signal }),
  reloadFactory: (uid: string) => request<FactoryView>('POST', `/factory/${enc(uid)}/reload`),
  files: (uid: string, signal?: AbortSignal) =>
    request<{ files: DefinitionFile[] }>('GET', `/factory/${enc(uid)}/files`, { signal }),
  /** Rejects with a 422 ApiError whose `body.diagnostics` lists the problems; nothing is written. */
  saveFiles: (uid: string, files: DefinitionFile[], deleted: string[]) =>
    request<FactoryView>('PUT', `/factory/${enc(uid)}/files`, {
      body: deleted.length > 0 ? { files, deleted } : { files },
    }),
  createRun: (uid: string, body: CreateRunRequest) =>
    request<CreateRunResponse>('POST', `/factory/${enc(uid)}/runs`, { body }),
  metrics: (uid: string, days: number, signal?: AbortSignal) =>
    request<FactoryMetrics>('GET', `/factory/${enc(uid)}/metrics`, { query: { days }, signal }),
  simulateEvent: (uid: string, body: SimulateEventRequest) =>
    request<{ fires: AutomationFire[] }>('POST', `/factory/${enc(uid)}/events`, { body }),
  automationFires: (uid: string, signal?: AbortSignal) =>
    request<{ fires: AutomationFire[] }>('GET', `/factory/${enc(uid)}/automation-fires`, { signal }),
  webhookDeliveries: (uid: string, webhook?: string, signal?: AbortSignal) =>
    request<{ deliveries: WebhookDelivery[] }>('GET', `/factory/${enc(uid)}/webhook-deliveries`, {
      query: { webhook },
      signal,
    }),
  scores: (uid: string, scorer?: string, signal?: AbortSignal) =>
    request<{ scores: Score[] }>('GET', `/factory/${enc(uid)}/scores`, { query: { scorer }, signal }),

  // ------------------------------------------------------------ scorers
  /** 422 carries `diagnostics` when the scorer would make the definition invalid. */
  createScorer: (uid: string, body: ScorerRequest) => request<FactoryView>('POST', `/factory/${enc(uid)}/scorers`, { body }),
  updateScorer: (uid: string, name: string, body: Partial<ScorerRequest>) =>
    request<FactoryView>('PATCH', `/factory/${enc(uid)}/scorers/${enc(name)}`, { body }),
  deleteScorer: (uid: string, name: string) => request<FactoryView>('DELETE', `/factory/${enc(uid)}/scorers/${enc(name)}`),
  /** Ask scorers to judge one run now. Each scorer answers with its own status. */
  dispatchScorers: (uid: string, runId: string, scorers: string[]) =>
    request<{ results: ScoringDispatchResult[] }>('POST', `/factory/${enc(uid)}/runs/${enc(runId)}/scorer_dispatch`, { body: { scorers } }),

  // ------------------------------------------------------------ benchmarks
  benchmarks: (uid: string, signal?: AbortSignal) =>
    request<{ suites: BenchmarkSuiteView[] }>('GET', `/factory/${enc(uid)}/benchmarks`, { signal }),
  createBenchmark: (uid: string, body: { name: string; description?: string; agent?: string; scopeMode?: 'task' }) =>
    request<BenchmarkSuiteView>('POST', `/factory/${enc(uid)}/benchmarks`, { body }),
  updateBenchmark: (uid: string, suite: string, body: { name?: string; description?: string; correctnessModel?: string | null }) =>
    request<BenchmarkSuiteView>('PATCH', `/factory/${enc(uid)}/benchmarks/${enc(suite)}`, { body }),
  deleteBenchmark: (uid: string, suite: string) => request<void>('DELETE', `/factory/${enc(uid)}/benchmarks/${enc(suite)}`),
  addBenchmarkTask: (uid: string, suite: string, body: BenchmarkTaskRequest) =>
    request<BenchmarkSuiteView>('POST', `/factory/${enc(uid)}/benchmarks/${enc(suite)}/tasks`, { body }),
  updateBenchmarkTask: (uid: string, suite: string, task: string, body: Partial<BenchmarkTaskRequest>) =>
    request<BenchmarkSuiteView>('PATCH', `/factory/${enc(uid)}/benchmarks/${enc(suite)}/tasks/${enc(task)}`, { body }),
  deleteBenchmarkTask: (uid: string, suite: string, task: string) =>
    request<BenchmarkSuiteView>('DELETE', `/factory/${enc(uid)}/benchmarks/${enc(suite)}/tasks/${enc(task)}`),
  launchBenchmark: (uid: string, suite: string, body: LaunchBenchmarkRunRequest) =>
    request<BenchmarkRun>('POST', `/factory/${enc(uid)}/benchmarks/${enc(suite)}/runs`, { body }),
  benchmarkRuns: (uid: string, suite: string, signal?: AbortSignal) =>
    request<{ runs: BenchmarkRun[] }>('GET', `/factory/${enc(uid)}/benchmarks/${enc(suite)}/runs`, { signal }),
  benchmarkRun: (uid: string, suite: string, run: string, signal?: AbortSignal) =>
    request<BenchmarkRunDetail>('GET', `/factory/${enc(uid)}/benchmarks/${enc(suite)}/runs/${enc(run)}`, { signal }),
  cancelBenchmarkRun: (uid: string, suite: string, run: string) =>
    request<BenchmarkRun>('POST', `/factory/${enc(uid)}/benchmarks/${enc(suite)}/runs/${enc(run)}/cancel`),

  // ------------------------------------------------------------ self-improvement
  selfImprovement: (uid: string, signal?: AbortSignal) =>
    request<SelfImprovementStatus>('GET', `/factory/${enc(uid)}/self-improvement`, { signal }),
  runSelfImprovement: (uid: string) =>
    request<{ started: SelfImprovementRun[] }>('POST', `/factory/${enc(uid)}/self-improvement/run`),

  // ------------------------------------------------------------ home & work items
  home: (q: { status?: HomeStatus; factory?: string; q?: string }, signal?: AbortSignal) =>
    request<HomeResponse>('GET', '/home', { query: q, signal }),
  workItems: (q: { factory?: string; stage?: Stage }, signal?: AbortSignal) =>
    request<{ workItems: WorkItem[] }>('GET', '/work-items', { query: q, signal }),
  workItem: (id: string, signal?: AbortSignal) => request<WorkItemDetail>('GET', `/work-items/${enc(id)}`, { signal }),
  sendWorkItemMessage: (id: string, message: string) =>
    request<{ ok: true }>('POST', `/work-items/${enc(id)}/messages`, { body: { message } }),
  cancelWorkItem: (id: string) => request<WorkItem>('POST', `/work-items/${enc(id)}/cancel`),

  // ------------------------------------------------------------ runs
  runs: (q: { factory?: string; state?: RunState; work_item?: string; limit?: number }, signal?: AbortSignal) =>
    request<{ runs: Run[] }>('GET', '/agent/runs', { query: q, signal }),
  run: (id: string, signal?: AbortSignal) => request<RunDetail>('GET', `/agent/runs/${enc(id)}`, { signal }),
  sendFollowup: (id: string, message: string) =>
    request<{ ok: true }>('POST', `/agent/runs/${enc(id)}/followups`, { body: { message } }),
  cancelRun: (id: string) => request<Run>('POST', `/agent/runs/${enc(id)}/cancel`),

  // ------------------------------------------------------------ attention
  attention: (q: { status?: AttentionItem['status']; factory?: string }, signal?: AbortSignal) =>
    request<{ items: AttentionItem[] }>('GET', '/attention', { query: q, signal }),
  resolveAttention: (id: string, body: ResolveAttentionRequest) =>
    request<AttentionItem>('POST', `/attention/${enc(id)}/resolve`, { body }),
  readAttention: (id: string) => request<AttentionItem>('POST', `/attention/${enc(id)}/read`),
  reopenAttention: (id: string) => request<AttentionItem>('POST', `/attention/${enc(id)}/reopen`),

  // ------------------------------------------------------------ artifacts
  artifactDiff: (id: string, signal?: AbortSignal) =>
    request<ArtifactDiff>('GET', `/artifacts/${enc(id)}/diff`, { signal }),
};
