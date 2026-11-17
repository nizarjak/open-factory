/** Warp Platform API: factory metrics, costs and pull requests. */
import type { Context, Hono } from 'hono';
import type * as W from '../../api/types.js';
import { type LoadedFactory } from '../../core/engine.js';
import { type PullRequest, type Range, median, pullRequests, range, series } from '../../core/metrics.js';
import type { RunRecord } from '../../core/store.js';
import { now } from '../../core/store.js';
import { bad, manyOf, oneOf, paginate, time } from '../http.js';
import { creator, runState, sourceType } from '../wire.js';
import type { RouteContext } from './platform.js';

const PERIODS = ['day', 'week', 'month'] as const;

/** Parses `start_date`, `end_date` and `group_by_period`. `fallback` makes the series mandatory. */
export function periods(c: Context, fallback?: W.MetricsPeriod): Range & { by: W.MetricsPeriod } {
  const by = oneOf(c, 'group_by_period', PERIODS) ?? fallback;
  try {
    return range(time(c, 'start_date'), time(c, 'end_date'), by) as Range & { by: W.MetricsPeriod };
  } catch (e) {
    return bad((e as Error).message);
  }
}

const dollars = (inference: number): W.DollarsBreakdown => ({ compute: 0, platform: 0, inference, total: inference });
const dollarSeries = (inference: number[]): W.DollarsBreakdownSeries => ({ compute: inference.map(() => 0), platform: inference.map(() => 0), inference, total: inference });
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function metricsRoutes(api: Hono, { engine }: RouteContext) {
  const { store, cfg } = engine;
  const factoryOf = (c: Context): LoadedFactory => engine.factory(c.req.param('uid') ?? '');
  const envelope = (f: LoadedFactory): W.MetricsEnvelope => ({ as_of: now(), team_uid: engine.teamUid, factory_uid: f.uid });
  const grouped = (r: Range) => (r.by ? { group_by_period: r.by, period_list: r.list } : {});
  const prs = (f: LoadedFactory) => pullRequests(store, f.uid, cfg.publicUrl);

  const prWire = (f: LoadedFactory, p: PullRequest): W.FactoryPullRequest => ({
    provider: p.provider, repo_full_name: p.repoFullName, pr_number: p.number, url: p.url, title: p.title, author_login: p.artifact.facts?.authorLogin ?? null,
    factory_uid: f.uid, team_uid: engine.teamUid, state: p.state, opened_at: p.openedAt, first_human_review_at: p.firstHumanReviewAt, merged_at: p.mergedAt, closed_at: p.closedAt, updated_at: p.updatedAt,
    additions: p.artifact.facts?.additions ?? null, deletions: p.artifact.facts?.deletions ?? null, changed_files: p.artifact.facts?.changedFiles ?? null, num_commits: p.artifact.facts?.commits ?? null,
    human_interactions: p.interactions, human_code_change: p.humanCodeChange, history_complete: p.historyComplete,
    runs: p.runs.map((r) => ({ run_id: r.id, root_run_id: r.rootRunId, created_at: r.createdAt })), kickoff_at: p.kickoffAt,
    cycle_time: { kickoff_to_pr: p.cycle.kickoffToPr, pr_to_first_review: p.cycle.prToFirstReview, first_review_to_merge: p.cycle.firstReviewToMerge, kickoff_to_merge: p.cycle.kickoffToMerge },
    x_wf: { task_uid: p.task.id, artifact_uid: p.artifact.id },
  });

  api.get('/factory/:uid/metrics', async (c) => {
    const f = factoryOf(c);
    const r = periods(c);
    const all = await prs(f);
    const runs = (await store.runs.list({ factoryUid: f.uid })).filter((x) => r.inRange(x.createdAt));
    const opened = all.filter((p) => r.inRange(p.openedAt));
    const merged = all.filter((p) => r.inRange(p.mergedAt ?? undefined));
    const stage = (pick: (p: PullRequest) => number | null): W.LatencyStage => {
      const xs = merged.map(pick).filter((x): x is number => x !== null);
      return { median_seconds: median(xs), measured_pr_count: xs.length };
    };
    const repos = (f.definition?.factory.repositories ?? []).map((x) => `${x.owner}/${x.name}`.toLowerCase());
    const otherMerged = repos.length ? (await store.otherPulls.list({ repo: repos })).filter((p) => r.inRange(p.mergedAt)).length : 0;
    const measured = merged.filter((p) => p.size !== null);
    const observed = merged.filter((p) => p.historyComplete);
    const count = <T>(items: T[], ts: (x: T) => string | undefined): W.MetricCount => ({ total: items.length, series: r.by ? series(r, items, ts) : undefined });
    const interactionSeries = r.by ? r.list.map((_, i) => mean(opened.filter((p) => r.index(p.openedAt) === i).map((p) => p.interactions.total)) ?? 0) : undefined;
    const res: W.FactoryMetricsResponse = {
      ...envelope(f), ...grouped(r),
      data: {
        run_count: count(runs, (x) => x.createdAt),
        pr_count: count(opened, (p) => p.openedAt),
        // Bucketed by the day the pull request was opened, so it reads as a cohort of pr_count.
        merged_pr_count: count(opened.filter((p) => p.state === 'merged'), (p) => p.openedAt),
        autonomy_funnel: {
          // Everything that merged in the factory's repositories: its own pull requests and the ones people opened by hand.
          total_merged: merged.length + otherMerged, factory_merged: merged.length, factory_merged_observed: observed.length,
          merged_without_human_code_change: observed.filter((p) => !p.humanCodeChange).length,
          repos: (f.definition?.factory.repositories ?? []).map((x) => `${x.owner}/${x.name}`),
        },
        impact: {
          additions: measured.reduce((a, p) => a + (p.artifact.facts?.additions ?? 0), 0), deletions: measured.reduce((a, p) => a + (p.artifact.facts?.deletions ?? 0), 0),
          merged_pr_count: merged.length, measured_pr_count: measured.length,
        },
        pr_latency: {
          merged_pr_count: merged.length, kickoff_to_pr: stage((p) => p.cycle.kickoffToPr), pr_to_first_review: stage((p) => p.cycle.prToFirstReview),
          first_review_to_merge: stage((p) => p.cycle.firstReviewToMerge), kickoff_to_merge: stage((p) => p.cycle.kickoffToMerge),
        },
        average_human_interactions_per_pr: { average: mean(opened.map((p) => p.interactions.total)) ?? 0, series: interactionSeries },
      },
    };
    return c.json(res);
  });

  api.get('/factory/:uid/costs/per-pr', async (c) => {
    const f = factoryOf(c);
    const r = periods(c);
    const opened = (await prs(f)).filter((p) => r.inRange(p.openedAt));
    const total = opened.reduce((a, p) => a + p.costUsd, 0);
    const per = r.list.map((_, i) => opened.filter((p) => r.index(p.openedAt) === i));
    const means = per.map((ps) => mean(ps.map((p) => p.costUsd)));
    const res: W.FactoryCostPerPRResponse = {
      ...envelope(f), ...grouped(r),
      data: {
        pr_count: opened.length, dollars: dollars(total), mean: mean(opened.map((p) => p.costUsd)),
        series: r.by ? {
          pr_count: per.map((ps) => ps.length), dollars: dollarSeries(per.map((ps) => ps.reduce((a, p) => a + p.costUsd, 0))), mean: means,
          compute_mean: means.map((m) => (m === null ? null : 0)), platform_mean: means.map((m) => (m === null ? null : 0)), inference_mean: means,
        } : undefined,
      },
    };
    return c.json(res);
  });

  api.get('/factory/:uid/costs/breakdown', async (c) => {
    const f = factoryOf(c);
    const by = oneOf(c, 'group_by', ['source', 'user', 'agent', 'model'] as const) ?? bad('`group_by` is required: source, user, agent or model');
    const r = periods(c);
    const runs = (await store.runs.list({ factoryUid: f.uid })).filter((x) => r.inRange(x.createdAt));
    const roots = new Map((await store.runs.list({ factoryUid: f.uid })).filter((x) => !x.parentRunId).map((x) => [x.id, x]));
    // Source and user attribute a whole run tree to its root; agent and model keep each run's own cost.
    const keyOf = (x: RunRecord): { key: string; label?: string } => {
      const root = roots.get(x.rootRunId) ?? x;
      if (by === 'source') return { key: sourceType(root.source) };
      if (by === 'user') return root.createdBy ? { key: root.createdBy.uid, label: root.createdBy.displayName ?? root.createdBy.email } : { key: 'UNKNOWN' };
      if (by === 'agent') return { key: x.agentName, label: x.agentName };
      return { key: x.model || 'UNKNOWN' };
    };
    const groups = new Map<string, { key: string; label?: string; total: number; series: number[] }>();
    for (const x of runs) {
      if (!x.costUsd) continue;
      const k = keyOf(x);
      const g = groups.get(k.key) ?? { ...k, total: 0, series: r.list.map(() => 0) };
      g.total += x.costUsd;
      const i = r.index(x.createdAt);
      if (i >= 0) g.series[i] += x.costUsd;
      groups.set(k.key, g);
    }
    const ordered = [...groups.values()].sort((a, b) => (a.key === 'UNKNOWN' ? 1 : b.key === 'UNKNOWN' ? -1 : b.total - a.total || a.key.localeCompare(b.key)));
    const res: W.FactoryCostBreakdownResponse = {
      ...envelope(f), group_by: by, ...grouped(r),
      data: {
        total: dollars(ordered.reduce((a, g) => a + g.total, 0)),
        groups: ordered.map((g) => ({ key: g.key, label: g.label, deleted: by === 'agent' && !f.definition?.agents.some((a) => a.name === g.key), dollars: dollars(g.total), series: r.by ? dollarSeries(g.series) : undefined })),
      },
    };
    return c.json(res);
  });

  api.get('/factory/:uid/metrics/run-breakdown', async (c) => {
    const f = factoryOf(c);
    const by = oneOf(c, 'group_by', ['agent_type', 'status', 'source', 'root_vs_subrun', 'model', 'harness'] as const) ?? bad('`group_by` is required');
    const r = periods(c);
    const all = (await store.runs.list({ factoryUid: f.uid })).filter((x) => r.inRange(x.createdAt));
    // The source of a run tree is its root's, so that dimension counts top-level runs only.
    const counted = by === 'source' ? all.filter((x) => !x.parentRunId) : all;
    const keyOf = (x: RunRecord) => (by === 'agent_type' ? x.agentType : by === 'status' ? runState(x.state) : by === 'source' ? sourceType(x.source) : by === 'root_vs_subrun' ? (x.parentRunId ? 'SUBRUN' : 'ROOT') : by === 'model' ? x.model || 'UNKNOWN' : x.harness || 'UNKNOWN');
    const groups = new Map<string, { key: string; total: number; series: number[] }>();
    for (const x of counted) {
      const key = keyOf(x);
      const g = groups.get(key) ?? { key, total: 0, series: r.list.map(() => 0) };
      g.total++;
      const i = r.index(x.createdAt);
      if (i >= 0) g.series[i]++;
      groups.set(key, g);
    }
    const res: W.FactoryRunBreakdownResponse = {
      ...envelope(f), group_by: by, ...grouped(r),
      data: {
        total: counted.length, root_run_count: all.filter((x) => !x.parentRunId).length, root_runs_only: by === 'source' ? true : undefined,
        groups: [...groups.values()].sort((a, b) => (a.key === 'UNKNOWN' ? 1 : b.key === 'UNKNOWN' ? -1 : b.total - a.total || a.key.localeCompare(b.key))).map((g) => ({ key: g.key, total: g.total, series: r.by ? g.series : undefined })),
      },
    };
    return c.json(res);
  });

  api.get('/factory/:uid/costs/per-pr/top', async (c) => {
    const f = factoryOf(c);
    const r = periods(c);
    const raw = c.req.query('limit');
    const limit = raw ? Number(raw) : 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) bad('`limit` must be an integer between 1 and 50');
    const top = (await prs(f)).filter((p) => r.inRange(p.openedAt)).sort((a, b) => b.costUsd - a.costUsd).slice(0, limit);
    const data: W.FactoryTopPR[] = [];
    for (const p of top) {
      const root = await store.runs.get(p.task.rootRunId);
      const tree = await store.runs.list({ rootRunId: p.task.rootRunId });
      const byModel = new Map<string, number>();
      for (const x of tree) byModel.set(x.model, (byModel.get(x.model) ?? 0) + x.costUsd);
      const share = tree.reduce((a, x) => a + x.costUsd, 0) ? p.costUsd / tree.reduce((a, x) => a + x.costUsd, 0) : 0;
      data.push({
        ...prWire(f, p), dollars: dollars(p.costUsd), creator: creator(root?.createdBy) ?? null, source: root ? sourceType(root.source) : null, requested_model_id: root?.model ?? null,
        models: [...byModel].map(([model_id, cost]) => ({ model_id, inference_dollars: cost * share })).filter((m) => m.inference_dollars > 0).sort((a, b) => b.inference_dollars - a.inference_dollars),
      });
    }
    const res: W.FactoryTopPRsResponse = { ...envelope(f), data };
    return c.json(res);
  });

  api.get('/factory/:uid/costs/per-pr/by-size', async (c) => {
    const f = factoryOf(c);
    const r = periods(c);
    const opened = (await prs(f)).filter((p) => r.inRange(p.openedAt));
    const res: W.FactoryCostByPRSizeResponse = {
      ...envelope(f), ...grouped(r),
      data: {
        pr_count: opened.length, sized_pr_count: opened.filter((p) => p.size).length,
        buckets: (['S', 'M', 'L', 'XL'] as const).map((size) => {
          const mine = opened.filter((p) => p.size === size);
          return { size, pr_count: mine.length, mean: mean(mine.map((p) => p.costUsd)), mean_series: r.by ? r.list.map((_, i) => mean(mine.filter((p) => r.index(p.openedAt) === i).map((p) => p.costUsd))) : undefined };
        }),
      },
    };
    return c.json(res);
  });

  api.get('/factory/:uid/pull-requests', async (c) => {
    const f = factoryOf(c);
    const repo = c.req.query('repo')?.toLowerCase();
    const states = manyOf(c, 'state', ['open', 'draft', 'merged', 'closed'] as const);
    const [openedAfter, openedBefore, mergedAfter, mergedBefore, updatedAfter] = [time(c, 'opened_after'), time(c, 'opened_before'), time(c, 'merged_after'), time(c, 'merged_before'), time(c, 'updated_after')];
    const list = (await prs(f)).filter((p) =>
      (!repo || p.repoFullName.toLowerCase() === repo) && (!states.length || states.includes(p.state)) && (!openedAfter || p.openedAt > openedAfter) && (!openedBefore || p.openedAt < openedBefore) &&
      (!mergedAfter || (p.mergedAt ?? '') > mergedAfter) && (!mergedBefore || (!!p.mergedAt && p.mergedAt < mergedBefore)) && (!updatedAfter || p.updatedAt > updatedAfter));
    const page = paginate(list, { c, sortBy: 'opened_at', desc: true, maxLimit: 500, key: (p) => p.openedAt, id: (p) => p.artifact.id });
    const res: W.FactoryPullRequestsResponse = { ...envelope(f), data: page.items.map((p) => prWire(f, p)), page_info: page.page_info };
    return c.json(res);
  });
}
