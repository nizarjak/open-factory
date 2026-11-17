import type {
  BenchmarkConfigurationAggregate,
  BenchmarkExecutionProgress,
  BenchmarkRecordedConfiguration,
  BenchmarkRepoRef,
  BenchmarkResults,
  BenchmarkRun,
  BenchmarkRunDetails,
  BenchmarkRunScoring,
  BenchmarkScorerConfigurationAggregate,
  BenchmarkSpend,
  BenchmarkSuite,
  BenchmarkSuiteDetail,
  BenchmarkTaskScorerConfigurationAggregate,
  BenchmarkTrial,
  BenchmarkTrialMetrics,
  BenchmarkTrialScoringResult,
} from '../types';

/** Name of the built-in scorer (`kind: benchmark_task_correctness`) that grades a trial against its task's success criteria. */
export const CORRECTNESS_NAME = 'Correctness';

/** A run with its frozen launch settings. They are empty when the run was read without `include=details`. */
export type BenchmarkRunWithDetails = BenchmarkRun & { details: BenchmarkRunDetails };
/** A trial with its scoring results, metrics and spend (`include=results`). */
export type BenchmarkTrialWithResults = BenchmarkTrial & { results: NonNullable<BenchmarkTrial['results']> };
/** A run's results with every metric array present and a spend that is never null. */
export interface BenchmarkRunResults extends Omit<BenchmarkResults, 'spend' | 'configuration_metrics' | 'scorer_configuration_metrics' | 'task_scorer_configuration_metrics'> {
  spend: BenchmarkSpend;
  configuration_metrics: BenchmarkConfigurationAggregate[];
  scorer_configuration_metrics: BenchmarkScorerConfigurationAggregate[];
  task_scorer_configuration_metrics: BenchmarkTaskScorerConfigurationAggregate[];
}

/**
 * Everything a run view shows. The API answers it in three calls (the run, its trials,
 * its results); configurations, tasks and scorers are joined by UID through `run.details`.
 */
export interface BenchmarkRunData {
  run: BenchmarkRunWithDetails;
  trials: BenchmarkTrialWithResults[];
  results: BenchmarkRunResults;
}

const EMPTY_PROGRESS: BenchmarkExecutionProgress = { planned_total: 0, total: 0, pending: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0, completed: 0, x_wf_blocked: 0 };
const EMPTY_SCORING: BenchmarkRunScoring = {
  total: 0,
  awaiting_trial: 0,
  pending: 0,
  judging: 0,
  scored: 0,
  finished_unscored: 0,
  not_scoreable: 0,
  received: 0,
  expected: 0,
  settled: 0,
  trials_being_judged: 0,
  trials_scoring_finished: 0,
};
const NO_SPEND = { cost_usd: 0, total_credits: '0' };
const EMPTY_METRICS: BenchmarkTrialMetrics = {
  agent_runs: null,
  agent_executions: null,
  compute_credits: '0',
  platform_credits: '0',
  inference_credits: '0',
  total_credits: '0',
  wall_time_s: 0,
  compute_cost_usd: 0,
  platform_cost_usd: 0,
  inference_cost_usd: 0,
  cost_usd: 0,
};

export function isBenchmarkActive(run: Pick<BenchmarkRun, 'state'>): boolean {
  return run.state === 'pending' || run.state === 'running' || run.state === 'scoring';
}

// The normalizers fill in every list and counter the server might omit, so
// pages can render partial or early results without guarding each access.

function normalizeSpend(s: BenchmarkSpend | null | undefined): BenchmarkSpend {
  return { execution: { ...NO_SPEND, ...s?.execution }, judging: { ...NO_SPEND, ...s?.judging }, combined: { ...NO_SPEND, ...s?.combined } };
}

export function normalizeRun(r: BenchmarkRun): BenchmarkRunWithDetails {
  const d = r.details;
  return {
    ...r,
    execution: { ...EMPTY_PROGRESS, ...r.execution },
    scoring: { ...EMPTY_SCORING, ...r.scoring },
    details: {
      configurations: (d?.configurations ?? []).map((c) => ({ ...c, agent_configs: c.agent_configs ?? [] })),
      task_uids: d?.task_uids ?? [],
      repetition_count: d?.repetition_count ?? 1,
      scorer_selection: d?.scorer_selection ?? { mode: 'all_applicable', scorer_uids: [] },
      scorers: d?.scorers ?? [],
      tags: d?.tags ?? [],
      x_wf_tasks: d?.x_wf_tasks ?? [],
    },
  };
}

export function normalizeSuite<T extends BenchmarkSuite>(s: T): T {
  return {
    ...s,
    configurations: (s.configurations ?? []).map((c) => ({ ...c, agent_configs: c.agent_configs ?? [] })),
    x_wf: { ...s.x_wf, last_run: s.x_wf.last_run ? normalizeRun(s.x_wf.last_run) : undefined },
  };
}

export function normalizeSuiteDetail(s: BenchmarkSuiteDetail): BenchmarkSuiteDetail {
  return {
    ...normalizeSuite(s),
    tasks: (s.tasks ?? []).map((t) => ({ ...t, tags: t.tags ?? [], starting_repo_refs: t.starting_repo_refs ?? [] })),
    spawnable_descendant_agent_uids: s.spawnable_descendant_agent_uids ?? [],
  };
}

function normalizeTrial(t: BenchmarkTrial, scorerNames: ReadonlyMap<string, string>): BenchmarkTrialWithResults {
  const statuses = t.scoring ?? [];
  // Without `include=results` only the per-scorer states are known; show those rather than nothing.
  const scoring: BenchmarkTrialScoringResult[] =
    t.results?.scoring ??
    statuses.map((s) => ({ scorer_uid: s.scorer_uid, state: s.state, name: '', kind: 'user', score: null, label: null, outcome: null, latest_judge_run_id: null, x_wf: { error: s.error_message } }));
  return {
    ...t,
    task_tags: t.task_tags ?? [],
    scoring: statuses,
    results: {
      scoring: scoring.map((s) => ({ ...s, name: s.name || scorerNames.get(s.scorer_uid) || 'Scorer', x_wf: s.x_wf ?? {} })),
      metrics: { ...EMPTY_METRICS, ...t.results?.metrics },
      spend: normalizeSpend(t.results?.spend),
    },
  };
}

export function normalizeRunData(d: { run: BenchmarkRun; trials: BenchmarkTrial[]; results: BenchmarkResults }): BenchmarkRunData {
  const run = normalizeRun(d.run);
  const scorerNames = new Map(run.details.scorers.map((s) => [s.scorer_uid, s.name]));
  const results = d.results ?? ({} as Partial<BenchmarkResults>);
  return {
    run,
    trials: (d.trials ?? []).map((t) => normalizeTrial(t, scorerNames)),
    results: {
      ...(results as BenchmarkResults),
      provisional: results.provisional ?? true,
      incomplete_reason: results.incomplete_reason ?? null,
      elapsed_s: results.elapsed_s ?? null,
      spend: normalizeSpend(results.spend),
      execution: { ...EMPTY_PROGRESS, ...results.execution },
      scoring: { ...EMPTY_SCORING, ...results.scoring },
      configuration_metrics: (results.configuration_metrics ?? []).map((c) => ({ ...c, execution: { ...EMPTY_PROGRESS, ...c.execution } })),
      scorer_configuration_metrics: results.scorer_configuration_metrics ?? [],
      task_scorer_configuration_metrics: results.task_scorer_configuration_metrics ?? [],
      x_wf_recommendations: results.x_wf_recommendations ?? [],
    },
  };
}

/** Planned trials: configurations × tasks × repetitions (the server's own count when it gives one). */
export function plannedTrials(run: BenchmarkRunWithDetails): number {
  const d = run.details;
  return run.execution.planned_total || d.configurations.length * d.x_wf_tasks.length * (d.repetition_count || 1);
}

// ---------------------------------------------------------------- joins by UID

export function configurationName(run: BenchmarkRunWithDetails, configurationUid: string): string {
  return run.details.configurations.find((c) => c.uid === configurationUid)?.display_name || 'Unknown configuration';
}

export function configurationMetrics(results: BenchmarkRunResults, configurationUid: string): BenchmarkConfigurationAggregate | undefined {
  return results.configuration_metrics.find((c) => c.configuration_uid === configurationUid);
}

/** One scorer's aggregate over every task of one configuration. */
export function scorerMetrics(results: BenchmarkRunResults, configurationUid: string, scorerUid: string): BenchmarkScorerConfigurationAggregate | undefined {
  return results.scorer_configuration_metrics.find((s) => s.configuration_uid === configurationUid && s.scorer_uid === scorerUid);
}

/** One scorer's aggregate over the repetitions of one task under one configuration. */
export function cellMetrics(results: BenchmarkRunResults, taskUid: string, configurationUid: string, scorerUid: string): BenchmarkTaskScorerConfigurationAggregate | undefined {
  return results.task_scorer_configuration_metrics.find((c) => c.task_uid === taskUid && c.configuration_uid === configurationUid && c.scorer_uid === scorerUid);
}

export function trialScoring(trial: BenchmarkTrialWithResults, scorerUid: string): BenchmarkTrialScoringResult | undefined {
  return trial.results.scoring.find((s) => s.scorer_uid === scorerUid);
}

/** Trials of one configuration, keyed by task UID and ordered by repetition. */
export function trialsByTask(trials: readonly BenchmarkTrialWithResults[], configurationUid: string): Map<string, BenchmarkTrialWithResults[]> {
  const map = new Map<string, BenchmarkTrialWithResults[]>();
  for (const t of trials) {
    if (t.configuration_uid !== configurationUid) continue;
    const list = map.get(t.task_uid);
    if (list) list.push(t);
    else map.set(t.task_uid, [t]);
  }
  for (const list of map.values()) list.sort((a, b) => a.repetition_index - b.repetition_index);
  return map;
}

// ---------------------------------------------------------------- reading the aggregates

/**
 * A configuration's per-trial averages cover its succeeded trials only (trials that stopped at a
 * human gate are not among them), and the API sends 0 where there is nothing to average. So
 * "no data yet" is read from the counts, not from the value.
 */
function hasAverages(m: BenchmarkConfigurationAggregate): boolean {
  return m.execution.succeeded - m.execution.x_wf_blocked > 0;
}

export function avgCostPerTrial(m: BenchmarkConfigurationAggregate | undefined): number | null {
  return m && hasAverages(m) ? m.metrics.avg_cost_usd_per_trial : null;
}

/** A zero average wall time is never real, so it also counts as "no data". */
export function avgWallTimeS(m: BenchmarkConfigurationAggregate | undefined): number | null {
  return m && hasAverages(m) && m.metrics.avg_wall_time_s > 0 ? m.metrics.avg_wall_time_s : null;
}

/**
 * The configuration with the highest overall mean. Only meaningful when at
 * least two configurations have a score to compare; otherwise undefined.
 */
export function bestOverall(results: readonly BenchmarkConfigurationAggregate[]): BenchmarkConfigurationAggregate | undefined {
  const scored = results.filter((r) => r.overall_mean !== null && r.overall_mean !== undefined);
  if (scored.length < 2) return undefined;
  return scored.reduce((best, r) => ((r.overall_mean ?? 0) > (best.overall_mean ?? 0) ? r : best));
}

/** UID of the configuration to call "best overall": the server's recommendation, else the highest overall mean. */
export function bestConfigurationUid(results: Pick<BenchmarkRunResults, 'x_wf_recommendations' | 'configuration_metrics'>): string | undefined {
  return results.x_wf_recommendations.find((r) => r.kind === 'overall')?.configuration_uid ?? bestOverall(results.configuration_metrics)?.configuration_uid;
}

/** What a configuration overrides, one line per agent. Empty when it runs everything as defined. */
export function describeConfiguration(config: BenchmarkRecordedConfiguration, suiteAgent: string): string[] {
  const lines: string[] = [];
  const root = [config.harness, config.model, config.x_wf_effort].filter(Boolean);
  if (root.length > 0) lines.push(`${suiteAgent}: ${root.join(' · ')}`);
  for (const p of config.agent_configs) lines.push(`${p.agent_name || 'agent'}: ${[p.harness, p.model, p.x_wf_effort].filter(Boolean).join(' · ')}`);
  return lines;
}

/** `owner/repo@ref`, as a task's starting point is written in the definition. */
export function formatRepoRef(r: BenchmarkRepoRef): string {
  return `${r.owner}/${r.repo}${r.ref ? `@${r.ref}` : ''}`;
}
