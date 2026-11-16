/** Dashboard metrics, computed on demand from stored work items, runs, artifacts and scores. */
import type { Store } from './store.js';
import type { FactoryMetrics } from './types.js';

const production = <T extends { source: { kind: string } }>(xs: T[]) => xs.filter((x) => x.source.kind !== 'benchmark');

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const count = (keys: string[]) => keys.reduce<Record<string, number>>((acc, k) => ((acc[k] = (acc[k] ?? 0) + 1), acc), {});

export async function computeMetrics(store: Store, factoryUid: string, rangeDays: number): Promise<FactoryMetrics> {
  const since = new Date(Date.now() - rangeDays * 86_400_000).toISOString();
  const inRange = (ts?: string) => !!ts && ts >= since;

  // Benchmark trials are measurement, not production work: they count as runs but not as work items.
  const allItems = production(await store.workItems.list({ factoryUid }));
  const allRuns = await store.runs.list({ factoryUid });
  const runs = allRuns.filter((r) => inRange(r.createdAt));
  const items = allItems.filter((w) => inRange(w.createdAt));
  const completed = allItems.filter((w) => w.stage === 'COMPLETE' && inRange(w.completedAt));
  const artifacts = (await store.artifacts.list({ factoryUid })).filter((a) => a.kind === 'PULL_REQUEST' || a.kind === 'BRANCH');
  const thread = new Map<string, number>();

  const costByItem = new Map<string, number>();
  for (const r of allRuns) costByItem.set(r.workItemId, (costByItem.get(r.workItemId) ?? 0) + r.costUsd);

  // Autonomy: completed work items where no person had to step in beyond the configured gates
  // (the original request, approvals and the merge confirmation don't count; other human messages do).
  let autonomous = 0;
  for (const w of completed) {
    const msgs = await store.thread.list({ workItemId: w.id });
    const gates = (await store.attention.list({ workItemId: w.id })).filter((a) => a.resolution?.by === 'you' && a.resolution.action !== 'dismiss').length;
    const human = msgs.filter((m) => m.role === 'human').length;
    thread.set(w.id, human);
    const first = w.source.kind === 'automation' ? 0 : 1;
    const changes = (await store.attention.list({ workItemId: w.id })).some((a) => a.resolution?.action === 'request_changes');
    if (human - first - gates <= 0 && !changes) autonomous++;
  }

  const days = new Map<string, { date: string; runs: number; opened: number; completed: number; costUsd: number }>();
  for (let i = rangeDays - 1; i >= 0; i--) {
    const date = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    days.set(date, { date, runs: 0, opened: 0, completed: 0, costUsd: 0 });
  }
  for (const r of runs) {
    const d = days.get(r.createdAt.slice(0, 10));
    if (d) { d.runs++; d.costUsd += r.costUsd; }
  }
  for (const w of items) { const d = days.get(w.createdAt.slice(0, 10)); if (d) d.opened++; }
  for (const w of completed) { const d = days.get(w.completedAt!.slice(0, 10)); if (d) d.completed++; }

  const scores = (await store.scores.list({ factoryUid })).filter((s) => s.state === 'DONE' && !s.benchmarkRunId && inRange(s.createdAt));
  const improvements = await store.improvements.list({ factoryUid }, { desc: true, limit: 3 });
  const scorerNames = [...new Set(scores.map((s) => s.scorer))];

  return {
    rangeDays,
    totalRuns: runs.length,
    runsByState: count(runs.map((r) => r.state)),
    runsByAgent: count(runs.map((r) => r.agentName)),
    workItemsByStage: count(allItems.map((w) => w.stage)),
    workItemsOpened: items.length,
    workItemsCompleted: completed.length,
    changesOpened: artifacts.filter((a) => inRange(a.createdAt)).length,
    changesMerged: artifacts.filter((a) => a.state === 'MERGED' && inRange(a.mergedAt)).length,
    autonomy: completed.length ? autonomous / completed.length : null,
    medianCycleTimeMs: median(completed.map((w) => Date.parse(w.completedAt!) - Date.parse(w.createdAt))),
    medianCostPerWorkItemUsd: median(completed.map((w) => costByItem.get(w.id) ?? 0)),
    totalCostUsd: runs.reduce((s, r) => s + r.costUsd, 0),
    daily: [...days.values()],
    mostExpensive: items.map((w) => ({ workItemId: w.id, title: w.title, costUsd: costByItem.get(w.id) ?? 0 })).filter((x) => x.costUsd > 0).sort((a, b) => b.costUsd - a.costUsd).slice(0, 5),
    scorers: scorerNames.map((scorer) => {
      const mine = scores.filter((s) => s.scorer === scorer);
      return { scorer, scored: mine.length, passed: mine.filter((s) => s.passed).length, labels: count(mine.map((s) => s.label ?? 'unknown')) };
    }),
    selfImprovement: await Promise.all(improvements.map(async (r) => ({ ...r, workItem: await store.workItems.get(r.workItemId) }))),
  };
}
