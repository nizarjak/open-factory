/**
 * Hand-rolled dashboard figures: stat tiles, ranked bar lists, a meter, and the
 * daily activity chart. The three daily measures have very different scales, so
 * they are drawn as small multiples on a shared time axis, never on one y-axis.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import type { FactoryMetrics } from '../types';
import { formatCost, formatCount } from '../lib/format';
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

// ---------------------------------------------------------------- daily chart

type Day = FactoryMetrics['daily'][number];
type SeriesKey = 'runs' | 'opened' | 'completed';

const SERIES: { key: SeriesKey; label: string }[] = [
  { key: 'runs', label: 'Runs' },
  { key: 'opened', label: 'Work items opened' },
  { key: 'completed', label: 'Work items completed' },
];

const ROW_H = 52;
const ROW_HEAD = 32;
const AXIS_H = 22;
const PAD_R = 30;
const MAX_BAR = 24;

function parseDay(date: string): Date | undefined {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00`) : new Date(date);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function shortDay(date: string): string {
  return parseDay(date)?.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) ?? date;
}

function longDay(date: string): string {
  return parseDay(date)?.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) ?? date;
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

export function DailyChart({ days }: { days: Day[] }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const tipId = useId();
  const n = days.length;

  const innerW = Math.max(0, width - PAD_R);
  const band = n > 0 ? innerW / n : 0;
  const barW = Math.max(1, Math.min(MAX_BAR, band - 2));
  const height = SERIES.length * (ROW_HEAD + ROW_H) + AXIS_H;
  const tickStep = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(innerW / 90))));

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

  const hovered = hover !== null ? days[hover] : undefined;
  const tipX = hover !== null ? Math.max(92, Math.min(Math.max(92, width - 92), hover * band + band / 2)) : 0;

  return (
    <div
      ref={ref}
      className="daily"
      tabIndex={0}
      role="group"
      aria-label="Daily activity chart. Use the left and right arrow keys to read each day."
      aria-describedby={hovered ? tipId : undefined}
      onKeyDown={onKeyDown}
      onBlur={() => setHover(null)}
    >
      {width > 0 && n > 0 && (
        <svg
          width={width}
          height={height}
          className="daily__svg"
          role="img"
          aria-label={`Runs, work items opened and work items completed per day over ${n} days`}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const i = Math.floor((e.clientX - rect.left) / band);
            setHover(i >= 0 && i < n ? i : null);
          }}
          onPointerLeave={() => setHover(null)}
        >
          {hover !== null && <rect className="daily__band" x={hover * band} y={ROW_HEAD} width={band} height={height - AXIS_H - ROW_HEAD} />}
          {SERIES.map((series, row) => {
            const top = row * (ROW_HEAD + ROW_H) + ROW_HEAD;
            const baseline = top + ROW_H;
            const values = days.map((d) => Number(d[series.key]) || 0);
            const max = Math.max(1, ...values);
            const total = values.reduce((a, b) => a + b, 0);
            return (
              <g key={series.key}>
                <text className="daily__title" x={0} y={top - 10}>
                  {series.label}
                  <tspan className="daily__total"> {formatCount(total)} total</tspan>
                </text>
                <line className="daily__grid" x1={0} x2={innerW} y1={top + 0.5} y2={top + 0.5} />
                <text className="daily__tick" x={innerW + 6} y={top + 4}>
                  {formatCount(max)}
                </text>
                {values.map((v, i) => {
                  if (v <= 0) return null;
                  const h = Math.max(2, (v / max) * ROW_H);
                  const x = i * band + (band - barW) / 2;
                  return <path key={i} className={i === hover ? 'daily__bar daily__bar--hover' : 'daily__bar'} d={barPath(x, baseline, barW, h)} />;
                })}
                <line className="daily__axis" x1={0} x2={innerW} y1={baseline + 0.5} y2={baseline + 0.5} />
              </g>
            );
          })}
          {days.map((d, i) => {
            if (i % tickStep !== 0) return null;
            const x = i * band + band / 2;
            // Keep the first and last labels inside the plot.
            const anchor = x < 24 ? 'start' : x > innerW - 24 ? 'end' : 'middle';
            return (
              <text key={d.date} className="daily__tick" x={anchor === 'start' ? 0 : anchor === 'end' ? innerW : x} y={height - 6} textAnchor={anchor}>
                {shortDay(d.date)}
              </text>
            );
          })}
        </svg>
      )}
      {hovered && (
        <div className="daily__tip" id={tipId} role="status" style={{ left: tipX }}>
          <div className="daily__tip-date">{longDay(hovered.date)}</div>
          {SERIES.map((s) => (
            <div key={s.key} className="daily__tip-row">
              <strong>{formatCount(Number(hovered[s.key]) || 0)}</strong>
              <span>{s.label}</span>
            </div>
          ))}
          <div className="daily__tip-row">
            <strong>{formatCost(hovered.costUsd)}</strong>
            <span>Cost</span>
          </div>
        </div>
      )}
    </div>
  );
}

/** The chart's table twin: every value, no hovering required. */
export function DailyTable({ days }: { days: Day[] }) {
  return (
    <div className="table-wrap table-wrap--scroll">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col" className="num">
              Runs
            </th>
            <th scope="col" className="num">
              Opened
            </th>
            <th scope="col" className="num">
              Completed
            </th>
            <th scope="col" className="num">
              Cost
            </th>
          </tr>
        </thead>
        <tbody>
          {days
            .slice()
            .reverse()
            .map((d) => (
              <tr key={d.date}>
                <td>{longDay(d.date)}</td>
                <td className="num">{formatCount(d.runs)}</td>
                <td className="num">{formatCount(d.opened)}</td>
                <td className="num">{formatCount(d.completed)}</td>
                <td className="num">{formatCost(d.costUsd)}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}
