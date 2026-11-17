import type { ArtifactItem, FactoryInboxItem, RunEvent, RunItem } from '../types';
import { parseTime } from './format';

// The wire shapes are Warp's; these accessors name the fields the UI reads all over.

/** Name of the factory agent that ran. */
export function runAgent(run: RunItem): string {
  return run.agent_config?.name ?? '';
}

/** Cost of a run in dollars: inference plus (on Warp) compute and platform. */
export function runCost(run: RunItem): number {
  const u = run.request_usage;
  return (u?.inference_cost_usd ?? 0) + (u?.compute_cost_usd ?? 0) + (u?.platform_cost_usd ?? 0);
}

/** Why a failed run failed. BLOCKED runs carry a status message too; that one is not an error. */
export function runError(run: RunItem): string | undefined {
  return run.state === 'FAILED' ? run.status_message?.message : undefined;
}

/** True for the root run of a benchmark trial (its sub-agent runs report ORCHESTRATION). */
export function isBenchmarkRun(run: Pick<RunItem, 'source'>): boolean {
  return run.source === 'BENCHMARK_TRIAL';
}

export const runKey = (run: RunItem): string => run.run_id;
export const notificationKey = (item: FactoryInboxItem): string => item.notification_uid;
export const artifactKey = (artifact: ArtifactItem): string => artifact.x_wf.uid;

export interface RunNode {
  run: RunItem;
  depth: number;
  hasChildren: boolean;
}

/**
 * Flattens runs into display order: each root followed by its descendants,
 * indented by depth. A run whose parent is not in the list is treated as a root
 * (this happens when a filter or a page boundary hides the parent).
 */
export function flattenRunTree(runs: readonly RunItem[], rootOrder: 'asc' | 'desc' = 'asc'): RunNode[] {
  const byId = new Map(runs.map((r) => [r.run_id, r]));
  const children = new Map<string, RunItem[]>();
  const roots: RunItem[] = [];
  for (const run of runs) {
    if (run.parent_run_id && run.parent_run_id !== run.run_id && byId.has(run.parent_run_id)) {
      const list = children.get(run.parent_run_id);
      if (list) list.push(run);
      else children.set(run.parent_run_id, [run]);
    } else {
      roots.push(run);
    }
  }
  const created = (r: RunItem) => parseTime(r.created_at) ?? 0;
  const asc = (a: RunItem, b: RunItem) => created(a) - created(b);
  roots.sort(rootOrder === 'asc' ? asc : (a, b) => asc(b, a));

  const out: RunNode[] = [];
  const seen = new Set<string>();
  const visit = (run: RunItem, depth: number) => {
    if (seen.has(run.run_id)) return;
    seen.add(run.run_id);
    const kids = (children.get(run.run_id) ?? []).sort(asc);
    out.push({ run, depth, hasChildren: kids.length > 0 });
    for (const kid of kids) visit(kid, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  return out;
}

export type TimelineItem =
  | { kind: 'event'; key: string; event: RunEvent }
  | { kind: 'tool'; key: string; call: RunEvent; result?: RunEvent };

/** Orders events and folds each tool_result into its tool_call. */
export function buildTimeline(events: readonly RunEvent[]): TimelineItem[] {
  const sorted = events.slice().sort((a, b) => a.id - b.id);
  const items: TimelineItem[] = [];
  const openById = new Map<string, Extract<TimelineItem, { kind: 'tool' }>>();
  const open: Extract<TimelineItem, { kind: 'tool' }>[] = [];

  for (const event of sorted) {
    if (event.type === 'tool_call') {
      const item: Extract<TimelineItem, { kind: 'tool' }> = { kind: 'tool', key: `e${event.id}`, call: event };
      items.push(item);
      // A call that already carries its output needs no separate result.
      if (event.tool?.output === undefined) {
        open.push(item);
        if (event.tool?.id) openById.set(event.tool.id, item);
      }
      continue;
    }
    if (event.type === 'tool_result') {
      const id = event.tool?.id;
      let match = id ? openById.get(id) : undefined;
      if (!match && !id) {
        match = open.find((c) => !c.call.tool?.id && c.call.tool?.name === event.tool?.name) ?? open[0];
      }
      if (match) {
        match.result = event;
        open.splice(open.indexOf(match), 1);
        if (match.call.tool?.id) openById.delete(match.call.tool.id);
        continue;
      }
    }
    items.push({ kind: 'event', key: `e${event.id}`, event });
  }
  return items;
}

const SUMMARY_KEYS = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt', 'name', 'title'];

/** One line describing a tool call's input, for the collapsed timeline row. */
export function summarizeToolInput(input: unknown): string {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return oneLine(input);
  if (typeof input !== 'object') return String(input);
  const record = input as Record<string, unknown>;
  for (const key of SUMMARY_KEYS) {
    const v = record[key];
    if (typeof v === 'string' && v.trim()) return oneLine(v);
  }
  for (const v of Object.values(record)) {
    if (typeof v === 'string' && v.trim()) return oneLine(v);
  }
  try {
    return oneLine(JSON.stringify(input));
  } catch {
    return '';
  }
}

function oneLine(s: string): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}…` : flat;
}
