import type {
  BenchmarkConfiguration,
  BenchmarkConfigurationResult,
  BenchmarkProgress,
  BenchmarkRun,
  BenchmarkRunDetail,
  BenchmarkSuiteView,
  BenchmarkTrial,
  TrialScoring,
} from '../types';

const EMPTY_PROGRESS: BenchmarkProgress = { plannedTotal: 0, pending: 0, running: 0, succeeded: 0, blocked: 0, failed: 0, cancelled: 0, completed: 0 };
const EMPTY_SCORING: BenchmarkRun['scoring'] = { total: 0, scored: 0, pending: 0, finishedUnscored: 0, notScoreable: 0 };
const EMPTY_SPEND = { executionUsd: 0, judgingUsd: 0, combinedUsd: 0 };

export function isBenchmarkActive(run: Pick<BenchmarkRun, 'state'>): boolean {
  return run.state === 'PENDING' || run.state === 'RUNNING' || run.state === 'SCORING';
}

// The normalizers fill in every list and counter the server might omit, so
// pages can render partial or early results without guarding each access.

export function normalizeSuite(s: BenchmarkSuiteView): BenchmarkSuiteView {
  return {
    ...s,
    configurations: (s.configurations ?? []).map((c) => ({ ...c, agents: c.agents ?? [] })),
    tasks: (s.tasks ?? []).map((t) => ({ ...t, tags: t.tags ?? [], startingRepoRefs: t.startingRepoRefs ?? [] })),
    lastRun: s.lastRun ? normalizeRun(s.lastRun) : undefined,
  };
}

export function normalizeRun(r: BenchmarkRun): BenchmarkRun {
  return {
    ...r,
    configurations: (r.configurations ?? []).map((c) => ({ ...c, agents: c.agents ?? [] })),
    scorers: r.scorers ?? [],
    tasks: r.tasks ?? [],
    scorerSelection: r.scorerSelection ?? { mode: 'all_applicable', scorers: [] },
    execution: { ...EMPTY_PROGRESS, ...r.execution },
    scoring: { ...EMPTY_SCORING, ...r.scoring },
  };
}

export function normalizeRunDetail(d: BenchmarkRunDetail): BenchmarkRunDetail {
  const results = d.results ?? ({} as Partial<BenchmarkRunDetail['results']>);
  return {
    run: normalizeRun(d.run),
    trials: (d.trials ?? []).map((t) => ({ ...t, scoring: t.scoring ?? [], spend: { ...EMPTY_SPEND, ...t.spend } })),
    results: {
      ...results,
      provisional: results.provisional ?? true,
      spend: { ...EMPTY_SPEND, ...results.spend },
      configurations: (results.configurations ?? []).map((c) => ({ ...c, scorers: c.scorers ?? {}, execution: { ...EMPTY_PROGRESS, ...c.execution } })),
      cells: results.cells ?? [],
      recommendations: results.recommendations ?? [],
    },
  };
}

/** Planned trials: configurations × tasks × repetitions (the server's own count when it gives one). */
export function plannedTrials(run: BenchmarkRun): number {
  return run.execution.plannedTotal || run.configurations.length * run.tasks.length * (run.repetitionCount || 1);
}

/**
 * The configuration with the highest overall mean. Only meaningful when at
 * least two configurations have a score to compare; otherwise undefined.
 */
export function bestOverall(results: readonly BenchmarkConfigurationResult[]): BenchmarkConfigurationResult | undefined {
  const scored = results.filter((r) => r.overallMean !== null && r.overallMean !== undefined);
  if (scored.length < 2) return undefined;
  return scored.reduce((best, r) => ((r.overallMean ?? 0) > (best.overallMean ?? 0) ? r : best));
}

/** What a configuration overrides, one line per agent. Empty when it runs everything as defined. */
export function describeConfiguration(config: BenchmarkConfiguration, suiteAgent: string): string[] {
  const lines: string[] = [];
  const root = [config.harness, config.model, config.effort].filter(Boolean);
  if (root.length > 0) lines.push(`${suiteAgent}: ${root.join(' · ')}`);
  for (const p of config.agents ?? []) lines.push(`${p.agent}: ${[p.harness, p.model, p.effort].filter(Boolean).join(' · ')}`);
  return lines;
}

export function trialScoring(trial: BenchmarkTrial, scorer: string): TrialScoring | undefined {
  return trial.scoring.find((s) => s.scorer === scorer);
}

/** Trials of one configuration, keyed by task slug and ordered by repetition. */
export function trialsByTask(trials: readonly BenchmarkTrial[], configuration: string): Map<string, BenchmarkTrial[]> {
  const map = new Map<string, BenchmarkTrial[]>();
  for (const t of trials) {
    if (t.configuration !== configuration) continue;
    const list = map.get(t.task);
    if (list) list.push(t);
    else map.set(t.task, [t]);
  }
  for (const list of map.values()) list.sort((a, b) => a.repetitionIndex - b.repetitionIndex);
  return map;
}
