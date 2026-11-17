import type { RunItem, RunSourceType } from '../types';
import { ACTIVE_RUN_STATES, WORKING_RUN_STATES } from '../types';

export const DASH = '—';

export function formatCost(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return DASH;
  if (value > 0 && value < 0.01) return '<$0.01';
  if (value >= 1000) return `$${Math.round(value).toLocaleString('en-US')}`;
  return `$${value.toFixed(2)}`;
}

/** `1m 12s`, `45s`, `2h 5m`, `3d 4h`. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return DASH;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

export function parseTime(ts: string | null | undefined): number | undefined {
  if (!ts) return undefined;
  const t = Date.parse(ts);
  return Number.isNaN(t) ? undefined : t;
}

/** `3m ago`, `in 2h`, or a short date once it is more than a month away. */
export function relativeTime(ts: string | null | undefined, now: number): string {
  const t = parseTime(ts);
  if (t === undefined) return DASH;
  const diff = now - t;
  const abs = Math.abs(diff);
  const wrap = (s: string) => (diff >= 0 ? `${s} ago` : `in ${s}`);
  // Also covers small clock skew between server and browser, which would otherwise read as the future.
  if (abs < 45_000) return 'just now';
  const m = Math.round(abs / 60_000);
  if (m < 60) return wrap(`${m}m`);
  const h = Math.round(m / 60);
  if (h < 24) return wrap(`${h}h`);
  const d = Math.round(h / 24);
  if (d < 31) return wrap(`${d}d`);
  return new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function absoluteTime(ts: string | null | undefined): string {
  const t = parseTime(ts);
  if (t === undefined) return '';
  return new Date(t).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function clockTime(ts: string | null | undefined): string {
  const t = parseTime(ts);
  if (t === undefined) return '';
  return new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatCount(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return DASH;
  return n.toLocaleString('en-US');
}

/** `1.2k`, `3.4M` for token counts. */
export function formatCompact(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return DASH;
  if (Math.abs(n) < 1000) return String(Math.round(n));
  if (Math.abs(n) < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatPercent(ratio: number | null | undefined): string {
  if (ratio == null || !Number.isFinite(ratio)) return DASH;
  return `${Math.round(ratio * 100)}%`;
}

/** Queued, running, or waiting on a person: anything that has not ended. */
export function isActiveRun(run: Pick<RunItem, 'state'>): boolean {
  return ACTIVE_RUN_STATES.includes(run.state);
}

/** An agent is working or about to, as opposed to the run waiting for a person (BLOCKED). */
export function isWorkingRun(run: Pick<RunItem, 'state'>): boolean {
  return WORKING_RUN_STATES.includes(run.state);
}

/** Wall-clock duration of a run so far (or in total once it ended). A blocked run's clock stops at its last update. */
export function runDurationMs(run: RunItem, now: number): number | undefined {
  const start = parseTime(run.started_at);
  if (start === undefined) return undefined;
  const end = parseTime(run.finished_at) ?? (isWorkingRun(run) ? now : parseTime(run.updated_at));
  if (end === undefined) return undefined;
  return Math.max(0, end - start);
}

/** `1h 4m` for a number of seconds (metrics report latencies in seconds). */
/** Milliseconds of an ISO 8601 duration as the API writes it (`PT1H2M3S`, `PT4.5S`); `undefined` when it is not one. */
export function parseIsoDuration(value: string | null | undefined): number | undefined {
  const m = value ? /^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(value) : null;
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return undefined;
  return (Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 1000;
}

export function formatSeconds(seconds: number | null | undefined): string {
  return seconds == null ? DASH : formatDuration(seconds * 1000);
}

/** Long opaque ids are shortened for display; the full id stays in `title`. */
export function shortId(id: string | null | undefined): string {
  if (!id) return '';
  return id.length > 12 ? id.slice(0, 8) : id;
}

export function titleCase(s: string): string {
  const lower = s.replace(/_/g, ' ').toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

const SOURCE_LABEL: Partial<Record<RunSourceType, string>> = {
  WEB_APP: 'Web app',
  API: 'API',
  CLI: 'CLI',
  MCP: 'MCP',
  LOCAL: 'Local',
  SLACK: 'Slack',
  TEAMS: 'Microsoft Teams',
  LINEAR: 'Linear',
  JIRA: 'Jira',
  SCHEDULED_AGENT: 'Schedule',
  GITHUB_ACTION: 'GitHub Action',
  GITHUB_WEBHOOK: 'GitHub',
  GITLAB_WEBHOOK: 'GitLab',
  AZURE_DEVOPS_WEBHOOK: 'Azure DevOps',
  CUSTOM_WEBHOOK: 'Webhook',
  SELF_IMPROVEMENT: 'Self-improvement',
  ORCHESTRATION: 'Started by an agent',
  BENCHMARK_TRIAL: 'Benchmark trial',
  RUN_SCORER: 'Scorer',
  AUTOFIX: 'Autofix',
};

/** Where a task or run came from, in words. */
export function describeSource(source: RunSourceType | undefined): string {
  if (!source) return DASH;
  return SOURCE_LABEL[source] ?? titleCase(source);
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

/** Stable JSON for display; never throws. */
export function prettyJson(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return value;
      }
    }
    return value;
  }
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Replaces the item with the same key, or adds it (at the end unless `prepend`). */
export function upsertBy<T>(list: readonly T[], item: T, keyOf: (x: T) => string | number, prepend = false): T[] {
  const key = keyOf(item);
  const i = list.findIndex((x) => keyOf(x) === key);
  if (i === -1) return prepend ? [item, ...list] : [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

export function upsertById<T extends { id: string | number }>(list: readonly T[], item: T, prepend = false): T[] {
  return upsertBy(list, item, (x) => x.id, prepend);
}
