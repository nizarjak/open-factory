/**
 * Factory metrics, computed on demand from stored runs, tasks and artifacts.
 *
 * As in Warp, the unit is the pull request a factory's runs produced, not the task: autonomy,
 * cycle time and cost are all per pull request. Two things differ from Warp, because this
 * server has no code-host webhooks feeding it pull request facts yet:
 *  - a branch handed off without a pull request counts as one (provider LOCAL), so a factory
 *    working on a repository without a remote still has numbers;
 *  - what people did on a pull request is read from the factory's own records (reviews through
 *    the dashboard's hand-off, follow-up messages) unless an integration reported more.
 * Only inference is costed; compute and platform are zero on a self-hosted server.
 */
import type { RunRecord, Store } from './store.js';
import type { Artifact, AttentionItem, Task } from './types.js';

export type Period = 'day' | 'week' | 'month';

export interface Range {
  start: string;
  end: string;
  by?: Period;
  /** Period labels (dates; weeks by their Sunday, months by their first day). Empty when `by` is unset. */
  list: string[];
  inRange(ts: string | undefined): boolean;
  /** Index into `list` of the period containing `ts`, or -1. */
  index(ts: string | undefined): number;
}

const DAY = 86_400_000;
const label = (ts: string, by: Period): string => {
  const d = new Date(ts);
  if (by === 'month') return `${d.toISOString().slice(0, 7)}-01`;
  if (by === 'week') return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - d.getUTCDay())).toISOString().slice(0, 10);
  return d.toISOString().slice(0, 10);
};

/** Throws a plain Error when the range is invalid or would produce more than 365 periods. */
export function range(startDate: string | undefined, endDate: string | undefined, by?: Period): Range {
  const end = endDate ?? new Date().toISOString();
  const start = startDate ?? new Date(Date.parse(end) - 30 * DAY).toISOString();
  if (!(start < end)) throw new Error('`start_date` must be before `end_date`');
  const list: string[] = [];
  if (by) {
    for (let t = Date.parse(label(start, by)); t < Date.parse(end); ) {
      list.push(new Date(t).toISOString().slice(0, 10));
      if (list.length > 365) throw new Error('the range spans more than 365 periods; use a coarser `group_by_period` or a shorter range');
      const d = new Date(t);
      t = by === 'month' ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) : t + (by === 'week' ? 7 : 1) * DAY;
    }
  }
  const at = new Map(list.map((l, i) => [l, i]));
  const inRange = (ts: string | undefined) => !!ts && ts >= start && ts < end;
  return { start, end, by, list, inRange, index: (ts) => (by && inRange(ts) ? at.get(label(ts!, by)) ?? -1 : -1) };
}

export const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

export interface Interactions {
  opened: number; code_push: number; review_approved: number; review_changes_requested: number; review_commented: number;
  comment: number; review_comment: number; pr_action: number; follow_up_message: number; total: number;
}

/** One pull request (or local branch) produced by a factory's runs. */
export interface PullRequest {
  artifact: Artifact;
  task: Task;
  provider: 'GITHUB' | 'GITLAB' | 'AZURE_DEVOPS' | 'LOCAL';
  repoFullName: string;
  number: number;
  url: string;
  title: string | null;
  state: 'open' | 'draft' | 'merged' | 'closed';
  openedAt: string;
  firstHumanReviewAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  updatedAt: string;
  interactions: Interactions;
  humanCodeChange: boolean;
  historyComplete: boolean;
  /** Runs that reported it, earliest first. */
  runs: RunRecord[];
  kickoffAt: string | null;
  cycle: { kickoffToPr: number | null; prToFirstReview: number | null; firstReviewToMerge: number | null; kickoffToMerge: number | null };
  /** Share of its run tree's cost: the tree's cost split evenly across the pull requests it produced. */
  costUsd: number;
  size: 'S' | 'M' | 'L' | 'XL' | null;
}

const seconds = (from: string | null | undefined, to: string | null | undefined) => (from && to ? Math.max(0, (Date.parse(to) - Date.parse(from)) / 1000) : null);

function locate(a: Artifact, publicUrl: string): Pick<PullRequest, 'provider' | 'repoFullName' | 'number' | 'url'> {
  const m = /^https?:\/\/([^/]+)\/(.+?)\/(?:-\/)?(?:pull|pulls|merge_requests|pullrequest)\/(\d+)/.exec(a.url ?? '');
  if (a.kind === 'PULL_REQUEST' && m) {
    const host = m[1].toLowerCase();
    const provider = host.includes('gitlab') ? 'GITLAB' : host.includes('azure') || host.includes('visualstudio') ? 'AZURE_DEVOPS' : 'GITHUB';
    return { provider, repoFullName: m[2].replace(/\/_git\//, '/'), number: Number(m[3]), url: a.url! };
  }
  if (a.kind === 'PULL_REQUEST') return { provider: 'GITHUB', repoFullName: a.repo ?? '', number: 0, url: a.url ?? '' };
  return { provider: 'LOCAL', repoFullName: a.repo ?? '', number: 0, url: `${publicUrl}/tasks/${a.taskId}?artifact=${a.id}` };
}

/** Every pull request the factory's runs produced, deduplicated by URL at first appearance, oldest first. */
export async function pullRequests(store: Store, factoryUid: string, publicUrl: string): Promise<PullRequest[]> {
  const artifacts = (await store.artifacts.list({ factoryUid })).filter((a) => a.kind === 'PULL_REQUEST' || a.kind === 'BRANCH');
  const runs = await store.runs.list({ factoryUid });
  const runById = new Map(runs.map((r) => [r.id, r]));
  const treeCost = new Map<string, number>();
  for (const r of runs) treeCost.set(r.rootRunId, (treeCost.get(r.rootRunId) ?? 0) + r.costUsd);

  const byKey = new Map<string, { first: Artifact; reporters: Set<string> }>();
  const byTask = new Map<string, Artifact[]>();
  for (const a of artifacts) byTask.set(a.taskId, [...(byTask.get(a.taskId) ?? []), a]);
  for (const a of artifacts) {
    // A branch that became a pull request is that pull request.
    if (a.kind === 'BRANCH' && byTask.get(a.taskId)!.some((b) => b.kind === 'PULL_REQUEST' && (!b.branch || b.branch === a.branch))) continue;
    const key = a.kind === 'PULL_REQUEST' ? a.url ?? a.id : `branch:${a.taskId}:${a.repo}:${a.branch}`;
    const hit = byKey.get(key) ?? { first: a, reporters: new Set<string>() };
    hit.reporters.add(a.runId);
    byKey.set(key, hit);
  }
  const perTree = new Map<string, number>();
  const tasks = new Map<string, Task | undefined>();
  const gates = new Map<string, AttentionItem[]>();
  const out: PullRequest[] = [];
  for (const { first: a, reporters } of byKey.values()) {
    if (!tasks.has(a.taskId)) {
      tasks.set(a.taskId, await store.tasks.get(a.taskId));
      gates.set(a.taskId, await store.attention.list({ taskId: a.taskId }));
    }
    const task = tasks.get(a.taskId);
    if (!task || task.source.kind === 'benchmark') continue;
    const reviews = gates.get(a.taskId)!.filter((g) => g.kind === 'PR_REVIEW' && g.resolution?.by === 'you' && g.resolution.action !== 'dismiss' && (!g.artifactIds || g.artifactIds.includes(a.id)));
    const count = (action: string) => reviews.filter((g) => g.resolution!.action === action).length;
    const thread = (await store.thread.list({ taskId: a.taskId })).filter((m) => m.role === 'human' && m.ts > a.createdAt);
    const f = a.facts ?? {};
    const local = {
      // Confirming the merge is the person's approval; closing is a pull request action.
      review_approved: count('merged'), review_changes_requested: count('request_changes'), pr_action: count('closed'),
      // Each review above also posts one message to the thread; the rest are follow-ups.
      follow_up_message: Math.max(0, thread.length - reviews.length),
    };
    const i = f.interactions ?? {};
    const interactions: Interactions = {
      opened: i.opened ?? 0, code_push: i.code_push ?? 0, review_approved: i.review_approved ?? local.review_approved, review_changes_requested: i.review_changes_requested ?? local.review_changes_requested,
      review_commented: i.review_commented ?? 0, comment: i.comment ?? 0, review_comment: i.review_comment ?? 0, pr_action: i.pr_action ?? local.pr_action, follow_up_message: local.follow_up_message, total: 0,
    };
    interactions.total = Object.values(interactions).reduce((x, y) => x + y, 0);
    const firstReview = f.firstHumanReviewAt ?? reviews.map((g) => g.resolvedAt!).sort()[0] ?? null;
    const root = runById.get(task.rootRunId);
    const producers = [...reporters].map((id) => runById.get(id)).filter((r): r is RunRecord => !!r).sort((x, y) => x.createdAt.localeCompare(y.createdAt));
    const kickoff = root?.createdAt ?? producers[0]?.createdAt ?? null;
    const mergedAt = a.state === 'MERGED' ? a.mergedAt ?? null : null;
    const lines = f.additions === undefined && f.deletions === undefined ? null : (f.additions ?? 0) + (f.deletions ?? 0);
    out.push({
      artifact: a, task, ...locate(a, publicUrl), title: f.title ?? a.title ?? null,
      state: a.state === 'MERGED' ? 'merged' : a.state === 'CLOSED' ? 'closed' : a.draft ? 'draft' : 'open',
      openedAt: a.createdAt, firstHumanReviewAt: firstReview, mergedAt, closedAt: a.state === 'OPEN' ? null : a.closedAt ?? a.mergedAt ?? null,
      updatedAt: [f.updatedAt, a.mergedAt, a.closedAt, firstReview, a.createdAt].filter((x): x is string => !!x).sort().at(-1)!,
      interactions, humanCodeChange: interactions.opened + interactions.code_push > 0, historyComplete: f.historyComplete ?? true, runs: producers, kickoffAt: kickoff,
      cycle: { kickoffToPr: seconds(kickoff, a.createdAt), prToFirstReview: seconds(a.createdAt, firstReview), firstReviewToMerge: seconds(firstReview, mergedAt), kickoffToMerge: seconds(kickoff, mergedAt) },
      costUsd: 0, size: lines === null ? null : lines < 100 ? 'S' : lines < 500 ? 'M' : lines < 1000 ? 'L' : 'XL',
    });
    perTree.set(task.rootRunId, (perTree.get(task.rootRunId) ?? 0) + 1);
  }
  for (const pr of out) pr.costUsd = (treeCost.get(pr.task.rootRunId) ?? 0) / (perTree.get(pr.task.rootRunId) ?? 1);
  return out.sort((x, y) => x.openedAt.localeCompare(y.openedAt));
}

/** `values` summed into the periods of `r`, zero-filled. */
export function series<T>(r: Range, items: T[], ts: (x: T) => string | undefined, value: (x: T) => number = () => 1): number[] {
  const out = r.list.map(() => 0);
  for (const x of items) {
    const i = r.index(ts(x));
    if (i >= 0) out[i] += value(x);
  }
  return out;
}
