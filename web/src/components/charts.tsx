/**
 * Hand-rolled dashboard figures: stat tiles, ranked bar lists, a meter, and the
 * chart of measures over time. Measures with different scales are drawn as small
 * multiples on a shared time axis, never on one y-axis; measures that are meant
 * to be compared (opened vs merged) share a scale by naming the same `scale`.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import type { MetricsPeriod } from '../types';
import { formatCount } from '../lib/format';
import type { Tone } from './StatePill';

// ---------------------------------------------------------------- figures

export function StatTile({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="stat">
      <div className="stat__label">{label}</div>
      <div className="stat__value">{value}</div>
      {hint && <div className="stat__hint">{hint}</div>}
    </div>
  );
}

export interface BarRow {
  key: string;
  label: ReactNode;
  value: number;
  /** Color by state; omit for the neutral series color. */
  tone?: Tone;
  /** Text shown instead of the raw number (e.g. a cost). */
  display?: string;
}

/** Ranked horizontal bars: one row per category on a shared baseline. */
export function BarList({ rows }: { rows: BarRow[] }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="bar-list">
      {rows.map((r) => (
        <li key={r.key} className="bar-list__row">
          <span className="bar-list__label">{r.label}</span>
          <span className="bar-list__track" aria-hidden="true">
            <span
              className={r.tone ? `bar-list__fill bar-list__fill--${r.tone}` : 'bar-list__fill'}
              style={{ width: `${(r.value / max) * 100}%` }}
            />
          </span>
          <span className="bar-list__value">{r.display ?? formatCount(r.value)}</span>
        </li>
      ))}
    </ul>
  );
}

/** A single ratio against its whole. */
export function Meter({ ratio, label }: { ratio: number | null; label: string }) {
  const pct = ratio === null ? 0 : Math.max(0, Math.min(1, ratio)) * 100;
  return (
    <div
      className="meter"
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={ratio === null ? undefined : Math.round(pct)}
      aria-valuetext={ratio === null ? 'no data' : `${Math.round(pct)}%`}
    >
      <span className="meter__fill" style={{ width: `${pct}%` }} />
    </div>
  );
}

// ---------------------------------------------------------------- measures over time

/** One row of the chart: a measure with a value per period (`null` where there is nothing to measure). */
export interface ChartSeries {
  key: string;
  label: string;
  values: readonly (number | null | undefined)[];
  /** How a value reads in ticks, the tooltip and the table. Defaults to a count. */
  format?: (value: number) => string;
  /** Text after the row title, e.g. the total over the range. */
  summary?: string;
  /** Rows naming the same scale share one y-maximum, so their bars compare. */
  scale?: string;
  /** Fixed y-maximum (1 for a ratio). Defaults to the largest value of the row or its scale group. */
  max?: number;
  /** Listed in the tooltip and the table only, not drawn as a row. */
  detailOnly?: boolean;
}

const ROW_H = 52;
const ROW_HEAD = 32;
const AXIS_H = 22;
const PAD_R = 44;
const MAX_BAR = 24;

function parseDay(date: string): Date | undefined {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00`) : new Date(date);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Axis label of a period, which the API names by its first day (`2026-11-01`). */
function shortPeriod(date: string, period: MetricsPeriod): string {
  const d = parseDay(date);
  if (!d) return date;
  return period === 'month' ? d.toLocaleDateString(undefined, { month: 'short', year: '2-digit' }) : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function longPeriod(date: string, period: MetricsPeriod): string {
  const d = parseDay(date);
  if (!d) return date;
  if (period === 'month') return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const day = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  return period === 'week' ? `Week of ${day}` : day;
}

/** Column with a rounded data end and a square foot on the baseline. */
function barPath(x: number, baseline: number, w: number, h: number): string {
  const r = Math.min(4, w / 2, h);
  return `M${x} ${baseline}V${baseline - h + r}a${r} ${r} 0 0 1 ${r} ${-r}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}V${baseline}z`;
}

/** Tracks an element's content width, for charts that draw to measured pixels. */
export function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w !== undefined) setWidth(Math.round(w));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

const num = (v: number | null | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const has = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

/** True when no drawn series has a value above zero in any period. */
export function isEmptyChart(series: readonly ChartSeries[]): boolean {
  return !series.some((s) => !s.detailOnly && s.values.some((v) => num(v) > 0));
}

/**
 * Measures per period as small multiples on a shared time axis. Hover or use the
 * arrow keys to read one period; `PeriodTable` is its table twin.
 */
export function PeriodChart({ periods, period, series, label }: { periods: readonly string[]; period: MetricsPeriod; series: readonly ChartSeries[]; /** What the chart shows, for assistive technology. */ label: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const tipId = useId();
  const n = periods.length;
  const rows = series.filter((s) => !s.detailOnly);

  const innerW = Math.max(0, width - PAD_R);
  const band = n > 0 ? innerW / n : 0;
  const barW = Math.max(1, Math.min(MAX_BAR, band - 2));
  const height = rows.length * (ROW_HEAD + ROW_H) + AXIS_H;
  const tickStep = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(innerW / 90))));

  // Rows that name the same scale are drawn against the same maximum.
  const scaleMax = new Map<string, number>();
  for (const s of rows) {
    if (!s.scale) continue;
    scaleMax.set(s.scale, Math.max(scaleMax.get(s.scale) ?? 0, ...s.values.map(num)));
  }
  const maxOf = (s: ChartSeries): number => s.max ?? ((s.scale ? scaleMax.get(s.scale) : undefined) || Math.max(...s.values.map(num)) || 1);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (n === 0) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      setHover((h) => {
        const start = h ?? (e.key === 'ArrowLeft' ? n : -1);
        return Math.max(0, Math.min(n - 1, start + (e.key === 'ArrowRight' ? 1 : -1)));
      });
    } else if (e.key === 'Escape') {
      setHover(null);
    }
  };

  const hovered = hover !== null && hover < n ? hover : null;
  const tipX = hovered !== null ? Math.max(92, Math.min(Math.max(92, width - 92), hovered * band + band / 2)) : 0;
  const unit = period === 'day' ? 'day' : period;

  return (
    <div
      ref={ref}
      className="daily"
      tabIndex={0}
      role="group"
      aria-label={`${label}. Use the left and right arrow keys to read each ${unit}.`}
      aria-describedby={hovered !== null ? tipId : undefined}
      onKeyDown={onKeyDown}
      onBlur={() => setHover(null)}
    >
      {width > 0 && n > 0 && (
        <svg
          width={width}
          height={height}
          className="daily__svg"
          role="img"
          aria-label={`${rows.map((s) => s.label).join(', ')} per ${unit} over ${n} ${unit}s`}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const i = Math.floor((e.clientX - rect.left) / band);
            setHover(i >= 0 && i < n ? i : null);
          }}
          onPointerLeave={() => setHover(null)}
        >
          {hovered !== null && <rect className="daily__band" x={hovered * band} y={ROW_HEAD} width={band} height={height - AXIS_H - ROW_HEAD} />}
          {rows.map((s, row) => {
            const top = row * (ROW_HEAD + ROW_H) + ROW_HEAD;
            const baseline = top + ROW_H;
            const max = maxOf(s);
            const format = s.format ?? formatCount;
            return (
              <g key={s.key}>
                <text className="daily__title" x={0} y={top - 10}>
                  {s.label}
                  {s.summary && <tspan className="daily__total"> {s.summary}</tspan>}
                </text>
                <line className="daily__grid" x1={0} x2={innerW} y1={top + 0.5} y2={top + 0.5} />
                <text className="daily__tick" x={innerW + 6} y={top + 4}>
                  {format(max)}
                </text>
                {s.values.slice(0, n).map((raw, i) => {
                  const v = num(raw);
                  if (v <= 0) return null;
                  const h = Math.max(2, Math.min(1, v / max) * ROW_H);
                  const x = i * band + (band - barW) / 2;
                  return <path key={i} className={i === hovered ? 'daily__bar daily__bar--hover' : 'daily__bar'} d={barPath(x, baseline, barW, h)} />;
                })}
                <line className="daily__axis" x1={0} x2={innerW} y1={baseline + 0.5} y2={baseline + 0.5} />
              </g>
            );
          })}
          {periods.map((p, i) => {
            if (i % tickStep !== 0) return null;
            const x = i * band + band / 2;
            // Keep the first and last labels inside the plot.
            const anchor = x < 24 ? 'start' : x > innerW - 24 ? 'end' : 'middle';
            return (
              <text key={p} className="daily__tick" x={anchor === 'start' ? 0 : anchor === 'end' ? innerW : x} y={height - 6} textAnchor={anchor}>
                {shortPeriod(p, period)}
              </text>
            );
          })}
        </svg>
      )}
      {hovered !== null && (
        <div className="daily__tip" id={tipId} role="status" style={{ left: tipX }}>
          <div className="daily__tip-date">{longPeriod(periods[hovered] ?? '', period)}</div>
          {series.map((s) => {
            const v = s.values[hovered];
            return (
              <div key={s.key} className="daily__tip-row">
                <strong>{has(v) ? (s.format ?? formatCount)(v) : '—'}</strong>
                <span>{s.label}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** The chart's table twin: every value, no hovering required. Newest period first. */
export function PeriodTable({ periods, period, series }: { periods: readonly string[]; period: MetricsPeriod; series: readonly ChartSeries[] }) {
  return (
    <div className="table-wrap table-wrap--scroll">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">{period === 'day' ? 'Day' : period === 'week' ? 'Week' : 'Month'}</th>
            {series.map((s) => (
              <th key={s.key} scope="col" className="num">
                {s.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {periods
            .map((p, i) => ({ p, i }))
            .reverse()
            .map(({ p, i }) => (
              <tr key={p}>
                <td>{longPeriod(p, period)}</td>
                {series.map((s) => {
                  const v = s.values[i];
                  return (
                    <td key={s.key} className="num">
                      {has(v) ? (s.format ?? formatCount)(v) : '—'}
                    </td>
                  );
                })}
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}
