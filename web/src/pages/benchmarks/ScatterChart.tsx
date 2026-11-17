/**
 * Configurations as points on two measures of your choice: overall score, one scorer's mean,
 * average cost, average time, or input tokens per trial. Each axis has its own scale, so
 * trade-offs (quality against cost, say) read as position. Every point is labelled by name;
 * hover or use the arrow keys for the exact values. The results table above is its table twin.
 */
import { useId, useState, type KeyboardEvent } from 'react';
import type { BenchmarkScorer } from '../../types';
import { useWidth } from '../../components/charts';
import { avgCostPerTrial, avgWallTimeS } from '../../lib/benchmarks';
import { formatCompact, formatCost, formatDuration, formatPercent } from '../../lib/format';
import type { ComparisonRow } from './ComparisonChart';

export interface Measure {
  id: string;
  label: string;
  /** Short form for the tooltip and the axis title. */
  short: string;
  better: 'higher' | 'lower';
  kind: 'score' | 'cost' | 'time' | 'count';
  value: (row: ComparisonRow) => number | null;
  format: (v: number) => string;
}

const finite = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Per-trial averages cover succeeded trials only; with none of those, 0 means "no data", not "free". */
function hasAverages(row: ComparisonRow): boolean {
  const e = row.metrics.execution;
  return e.succeeded - e.x_wf_blocked > 0;
}

export function buildMeasures(scorers: readonly BenchmarkScorer[], scorerMean: (configurationUid: string, scorerUid: string) => number | null | undefined): Measure[] {
  return [
    { id: 'overall', label: 'Overall score', short: 'Overall score', better: 'higher', kind: 'score', value: (r) => finite(r.metrics.overall_mean), format: formatPercent },
    ...scorers.map(
      (s): Measure => ({
        id: `scorer:${s.scorer_uid}`,
        label: `${s.name} (scorer mean)`,
        short: s.name,
        better: 'higher',
        kind: 'score',
        value: (r) => finite(scorerMean(r.uid, s.scorer_uid)),
        format: formatPercent,
      }),
    ),
    { id: 'cost', label: 'Average cost per trial', short: 'Avg cost', better: 'lower', kind: 'cost', value: (r) => finite(avgCostPerTrial(r.metrics)), format: formatCost },
    { id: 'time', label: 'Average time per trial', short: 'Avg time', better: 'lower', kind: 'time', value: (r) => finite(avgWallTimeS(r.metrics)), format: (v) => formatDuration(v * 1000) },
    {
      id: 'input_tokens',
      label: 'Input tokens per trial (average)',
      short: 'Input tokens',
      better: 'lower',
      kind: 'count',
      value: (r) => (hasAverages(r) ? finite(r.metrics.metrics.avg_input_tokens) : null),
      format: formatCompact,
    },
  ];
}

// ---------------------------------------------------------------- scales

const TIME_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14_400, 28_800, 86_400];

/** A round step that splits `max` into about four intervals. */
export function niceStep(max: number, kind: Measure['kind']): number {
  const rough = max / 4;
  if (kind === 'time') return TIME_STEPS.find((s) => s >= rough) ?? Math.ceil(rough / 86_400) * 86_400;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const unit = rough / pow;
  const step = (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10) * pow;
  return kind === 'count' ? Math.max(1, step) : step;
}

/** Ticks from zero: scores run 0–100%, everything else to a round number above the largest value. */
export function ticksFor(measure: Pick<Measure, 'kind'>, values: readonly number[]): number[] {
  if (measure.kind === 'score') return [0, 0.25, 0.5, 0.75, 1];
  const max = Math.max(0, ...values);
  if (max <= 0) return [0, 1];
  const step = niceStep(max, measure.kind);
  const out: number[] = [];
  for (let i = 0; i * step < max + step - 1e-9 && out.length < 8; i++) out.push(i * step);
  return out;
}

function formatTick(measure: Measure, v: number): string {
  if (measure.kind === 'cost') return v === 0 ? '$0' : v < 0.01 ? `$${v.toFixed(3)}` : formatCost(v);
  // Round steps of time read better without the zero remainder ("2m", not "2m 0s").
  if (measure.kind === 'time' && v >= 60 && v % 60 === 0) return v % 3600 === 0 ? `${v / 3600}h` : v < 3600 ? `${v / 60}m` : `${Math.floor(v / 3600)}h ${(v % 3600) / 60}m`;
  return measure.format(v);
}

// ---------------------------------------------------------------- layout

const HEIGHT = 320;
const PAD = { top: 18, right: 22, bottom: 44, left: 58 };
const R = 5;
const LABEL_H = 14;
const CHAR_W = 6.2;
const MAX_LABEL = 26;

interface Point {
  uid: string;
  name: string;
  best: boolean;
  xv: number;
  yv: number;
  cx: number;
  cy: number;
}

interface Label {
  x: number;
  y: number;
  anchor: 'start' | 'end';
  text: string;
  /** Box the text is expected to cover, to keep labels off each other. */
  box: { x0: number; x1: number; y0: number; y1: number };
}

function overlaps(a: Label['box'], b: Label['box']): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

/**
 * Puts each name beside its point: to the right unless that runs off the chart, and nudged up
 * or down when it would cover a label or a point already there.
 */
function placeLabels(points: readonly Point[], svgWidth: number): Label[] {
  const placed: Label[] = [];
  const dots = points.map((p) => ({ x0: p.cx - R - 1, x1: p.cx + R + 1, y0: p.cy - R - 1, y1: p.cy + R + 1 }));
  points.forEach((p, i) => {
    const text = p.name.length > MAX_LABEL ? `${p.name.slice(0, MAX_LABEL - 1)}…` : p.name;
    const w = text.length * CHAR_W;
    const candidates: Label[] = [];
    for (const dy of [0, -LABEL_H, LABEL_H, -2 * LABEL_H, 2 * LABEL_H]) {
      for (const anchor of ['start', 'end'] as const) {
        const x = anchor === 'start' ? p.cx + R + 6 : p.cx - R - 6;
        const x0 = anchor === 'start' ? x : x - w;
        const y = p.cy + 4 + dy;
        candidates.push({ x, y, anchor, text, box: { x0, x1: x0 + w, y0: y - LABEL_H + 3, y1: y + 3 } });
      }
    }
    const inside = candidates.filter((c) => c.box.x0 >= 2 && c.box.x1 <= svgWidth - 2 && c.box.y0 >= 0);
    const pool = inside.length > 0 ? inside : candidates;
    const free = pool.find((c) => !placed.some((l) => overlaps(l.box, c.box)) && !dots.some((d, j) => j !== i && overlaps(d, c.box)));
    placed.push(free ?? pool[0]!);
  });
  return placed;
}

export interface ScatterLayout {
  points: Point[];
  labels: Label[];
  /** Configurations with no value on one of the axes. */
  missing: ComparisonRow[];
  xTicks: number[];
  yTicks: number[];
  plotW: number;
  plotH: number;
  sx: (v: number) => number;
  sy: (v: number) => number;
}

/** Where everything goes for a chart `width` pixels wide. Pure, so the drawing is the same wherever it is measured. */
export function layoutScatter(rows: readonly ComparisonRow[], x: Measure, y: Measure, width: number, best?: string): ScatterLayout {
  const plotted = rows.flatMap((r) => {
    const xv = x.value(r);
    const yv = y.value(r);
    return xv === null || yv === null ? [] : [{ row: r, xv, yv }];
  });
  const xTicks = ticksFor(x, plotted.map((p) => p.xv));
  const yTicks = ticksFor(y, plotted.map((p) => p.yv));
  const xMax = xTicks[xTicks.length - 1] || 1;
  const yMax = yTicks[yTicks.length - 1] || 1;
  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const sx = (v: number) => PAD.left + (v / xMax) * plotW;
  const sy = (v: number) => PAD.top + plotH - (v / yMax) * plotH;
  const points: Point[] = plotted.map((p) => ({ uid: p.row.uid, name: p.row.name, best: p.row.uid === best, xv: p.xv, yv: p.yv, cx: sx(p.xv), cy: sy(p.yv) }));
  return {
    points,
    labels: width > 0 ? placeLabels(points, width) : [],
    missing: rows.filter((r) => x.value(r) === null || y.value(r) === null),
    xTicks,
    yTicks,
    plotW,
    plotH,
    sx,
    sy,
  };
}

/** The drawing: grid and ticks, axis titles, a guide to the hovered point, names, and the points on top. */
export function ScatterSvg({ layout, x, y, width, hover, onHover }: { layout: ScatterLayout; x: Measure; y: Measure; width: number; hover: number | null; onHover: (index: number | null) => void }) {
  const { points, labels, xTicks, yTicks, plotW, plotH, sx, sy } = layout;
  const hovered = hover !== null ? points[hover] : undefined;
  const summary = points.map((p) => `${p.name}: ${x.short} ${x.format(p.xv)}, ${y.short} ${y.format(p.yv)}`).join('; ');
  return (
    <svg width={width} height={HEIGHT} className="scatter__svg" role="img" aria-label={`${y.label} against ${x.label}. ${summary}`} onPointerLeave={() => onHover(null)}>
      {yTicks.map((t) => (
        <g key={`y${t}`}>
          <line className={t === 0 ? 'daily__axis' : 'daily__grid'} x1={PAD.left} x2={PAD.left + plotW} y1={Math.round(sy(t)) + 0.5} y2={Math.round(sy(t)) + 0.5} />
          <text className="daily__tick" x={PAD.left - 8} y={sy(t) + 3.5} textAnchor="end">
            {formatTick(y, t)}
          </text>
        </g>
      ))}
      {xTicks.map((t, i) => (
        <g key={`x${t}`}>
          <line className={t === 0 ? 'daily__axis' : 'daily__grid'} x1={Math.round(sx(t)) + 0.5} x2={Math.round(sx(t)) + 0.5} y1={PAD.top} y2={PAD.top + plotH} />
          <text className="daily__tick" x={sx(t)} y={PAD.top + plotH + 15} textAnchor={i === xTicks.length - 1 ? 'end' : 'middle'}>
            {formatTick(x, t)}
          </text>
        </g>
      ))}
      <text className="scatter__axis-title" x={PAD.left + plotW} y={HEIGHT - 6} textAnchor="end">
        {x.label} →
      </text>
      <text className="scatter__axis-title" x={PAD.left} y={11} textAnchor="start">
        ↑ {y.label}
      </text>

      {hovered && (
        <g className="scatter__guide">
          <line x1={PAD.left} x2={hovered.cx} y1={hovered.cy} y2={hovered.cy} />
          <line x1={hovered.cx} x2={hovered.cx} y1={hovered.cy} y2={PAD.top + plotH} />
        </g>
      )}

      {points.map((p, i) => {
        const l = labels[i];
        return (
          l && (
            <text key={`l${p.uid}`} className={`scatter__label${p.best ? ' scatter__label--best' : ''}${hover === i ? ' scatter__label--hover' : ''}`} x={l.x} y={l.y} textAnchor={l.anchor}>
              {l.text}
            </text>
          )
        );
      })}
      {points.map((p, i) => (
        <g key={p.uid} onPointerEnter={() => onHover(i)}>
          {/* The hit target is larger than the mark. */}
          <circle cx={p.cx} cy={p.cy} r={14} fill="transparent" />
          <circle className={`scatter__dot${p.best ? ' scatter__dot--best' : ''}${hover === i ? ' scatter__dot--hover' : ''}`} cx={p.cx} cy={p.cy} r={hover === i ? R + 1.5 : R} />
        </g>
      ))}
    </svg>
  );
}

export function ScatterChart({
  rows,
  scorers,
  scorerMean,
  best,
}: {
  rows: readonly ComparisonRow[];
  scorers: readonly BenchmarkScorer[];
  /** One scorer's mean over every task of one configuration; null while it has none. */
  scorerMean: (configurationUid: string, scorerUid: string) => number | null | undefined;
  /** Configuration to draw in the accent (the run's "best overall"). */
  best?: string;
}) {
  const measures = buildMeasures(scorers, scorerMean);
  const [xId, setXId] = useState('cost');
  const [yId, setYId] = useState('overall');
  const x = measures.find((m) => m.id === xId) ?? measures[0]!;
  const y = measures.find((m) => m.id === yId) ?? measures[0]!;

  const [ref, width] = useWidth<HTMLDivElement>();
  const [hoverIndex, setHover] = useState<number | null>(null);
  const tipId = useId();
  const xSelect = useId();
  const ySelect = useId();

  const layout = layoutScatter(rows, x, y, width, best);
  const { points, missing } = layout;
  const hover = hoverIndex !== null && hoverIndex < points.length ? hoverIndex : null;
  const hovered = hover !== null ? points[hover] : undefined;
  const direction = `${y.better === 'higher' ? 'up' : 'down'} and to the ${x.better === 'higher' ? 'right' : 'left'}`;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const n = points.length;
    if (n === 0) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const forward = e.key === 'ArrowRight' || e.key === 'ArrowDown';
      setHover((h) => (h === null || h >= n ? (forward ? 0 : n - 1) : (h + (forward ? 1 : n - 1)) % n));
    } else if (e.key === 'Escape') {
      setHover(null);
    }
  };

  const select = (id: string, value: string, onChange: (v: string) => void, label: string) => (
    <span className="toolbar__field">
      <label className="toolbar__label" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className="input input--sm"
        value={value}
        onChange={(e) => {
          setHover(null);
          onChange(e.target.value);
        }}
      >
        {measures.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
    </span>
  );

  return (
    <div className="scatter">
      <div className="toolbar scatter__controls">
        {select(xSelect, x.id, setXId, 'X axis')}
        {select(ySelect, y.id, setYId, 'Y axis')}
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          title="Swap the two axes"
          onClick={() => {
            setHover(null);
            setXId(y.id);
            setYId(x.id);
          }}
        >
          Swap axes
        </button>
      </div>

      <div
        ref={ref}
        className="scatter__plot"
        tabIndex={points.length > 0 ? 0 : undefined}
        role="group"
        aria-label={`${y.label} against ${x.label}, one point per configuration. Use the arrow keys to read each point.`}
        aria-describedby={hovered ? tipId : undefined}
        onKeyDown={onKeyDown}
        onBlur={() => setHover(null)}
      >
        {width > 0 && points.length === 0 && (
          <div className="state state--compact scatter__empty">
            <div className="state__title">Nothing to plot on these axes yet</div>
            <div className="state__text">
              No configuration has both {x.label.toLowerCase()} and {y.label.toLowerCase()}. Scores appear once trials are judged; averages once a trial finishes.
            </div>
          </div>
        )}
        {width > 0 && points.length > 0 && <ScatterSvg layout={layout} x={x} y={y} width={width} hover={hover} onHover={setHover} />}
        {hovered && (
          <div
            className="daily__tip"
            id={tipId}
            role="status"
            style={{ left: Math.max(96, Math.min(Math.max(96, width - 96), hovered.cx)), bottom: HEIGHT - hovered.cy + 12 }}
          >
            <div className="daily__tip-date">
              {hovered.name}
              {hovered.best ? ' · best overall' : ''}
            </div>
            <div className="daily__tip-row">
              <strong>{y.format(hovered.yv)}</strong>
              <span>{y.short}</span>
            </div>
            <div className="daily__tip-row">
              <strong>{x.format(hovered.xv)}</strong>
              <span>{x.short}</span>
            </div>
          </div>
        )}
      </div>

      {points.length > 0 && (
        <p className="chart-note">
          Better is {direction}.{points.some((p) => p.best) ? ' The accented point is the run’s best overall configuration.' : ''}
          {missing.length > 0 ? ` Not plotted, no value on one of the axes yet: ${missing.map((r) => r.name).join(', ')}.` : ''}
        </p>
      )}
    </div>
  );
}
