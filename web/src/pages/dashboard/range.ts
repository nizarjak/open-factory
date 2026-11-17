/** The dashboard's date range: a preset of the last N days, or two dates. Periods are bucketed in UTC, as the API does. */
import type { MetricsPeriod } from '../../types';
import type { MetricsRange } from '../../api/api';

export const PRESETS = [7, 30, 90] as const;
const DAY = 86_400_000;

export interface DashboardRange {
  /** Stable identity for query keys. */
  key: string;
  /** What the range is called in copy: "the last 30 days", "Nov 1 – Nov 14". */
  label: string;
  /** For endpoints that return totals only. */
  totals: MetricsRange;
  /** The same range with series per day, week or month. */
  series: MetricsRange & { group_by_period: MetricsPeriod };
  period: MetricsPeriod;
  /** Set when the two dates do not form a range. */
  error?: string;
}

function periodFor(days: number): MetricsPeriod {
  return days <= 31 ? 'day' : days <= 183 ? 'week' : 'month';
}

const utcDay = (t: number): string => new Date(t).toISOString().slice(0, 10);

function build(key: string, label: string, start: string, end: string | undefined, days: number, error?: string): DashboardRange {
  const period = periodFor(days);
  const totals: MetricsRange = { start_date: start, end_date: end };
  return { key, label, totals, series: { ...totals, group_by_period: period }, period, error };
}

/** The last `days` days including today (UTC). `today` only keys the memo so the range rolls over at midnight. */
export function presetRange(days: number, now: number): DashboardRange {
  const start = `${utcDay(now - (days - 1) * DAY)}T00:00:00.000Z`;
  return build(`last:${days}:${utcDay(now)}`, `the last ${days} days`, start, undefined, days);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isDate(value: string | null): value is string {
  return !!value && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/** Both dates are inclusive. Falls back to the 30-day preset (with `error` set) when they do not form a range. */
export function customRange(from: string, to: string, now: number): DashboardRange {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`) + DAY;
  if (!(start < end)) return { ...presetRange(30, now), error: 'The start date must not be after the end date. Showing the last 30 days.' };
  const days = Math.round((end - start) / DAY);
  const fmt = (t: number) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return build(`custom:${from}:${to}`, from === to ? fmt(start) : `${fmt(start)} – ${fmt(end - DAY)}`, new Date(start).toISOString(), new Date(end).toISOString(), days);
}

export function defaultCustomDates(now: number): { from: string; to: string } {
  return { from: utcDay(now - 29 * DAY), to: utcDay(now) };
}
