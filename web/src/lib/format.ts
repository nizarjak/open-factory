import type { Run, Source } from '../types';
import { ACTIVE_RUN_STATES } from '../types';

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

export function isActiveRun(run: Pick<Run, 'state'>): boolean {
  return ACTIVE_RUN_STATES.includes(run.state);
}

/** Wall-clock duration of a run so far (or in total once it ended). */
export function runDurationMs(run: Run, now: number): number | undefined {
  const start = parseTime(run.startedAt);
  if (start === undefined) return undefined;
  const end = parseTime(run.endedAt) ?? (isActiveRun(run) ? now : parseTime(run.updatedAt));
  if (end === undefined) return undefined;
  return Math.max(0, end - start);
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

export function describeSource(source: Source | undefined): string {
  if (!source) return DASH;
  const parts: string[] = [];
  if (source.kind === 'automation') {
    parts.push(source.automation ? `automation ${source.automation}` : 'automation');
    if (source.provider) parts.push([source.provider, source.event].filter(Boolean).join(' '));
  } else {
    parts.push(source.kind);
  }
  if (source.actor) parts.push(`by ${source.actor}`);
  return parts.join(' · ');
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

export function upsertById<T extends { id: string | number }>(list: readonly T[], item: T, prepend = false): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return prepend ? [item, ...list] : [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}
