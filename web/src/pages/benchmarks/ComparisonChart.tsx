/**
 * Configurations compared on quality, cost and speed. The three measures have
 * different units, so each gets its own small bar chart with its own scale;
 * the configuration that does best on a measure is the one in the accent.
 */
import type { BenchmarkConfigurationAggregate } from '../../types';
import { useWidth } from '../../components/charts';
import { avgCostPerTrial, avgWallTimeS } from '../../lib/benchmarks';
import { formatCost, formatDuration, formatPercent } from '../../lib/format';

/** One configuration of the run with its aggregate; the name comes from the run's launch settings. */
export interface ComparisonRow {
  uid: string;
  name: string;
  metrics: BenchmarkConfigurationAggregate;
}

interface Metric {
  key: string;
  title: string;
  hint: string;
  better: 'higher' | 'lower';
  value: (r: ComparisonRow) => number | null;
  format: (v: number) => string;
  /** Fixed top of the scale, when the measure has one. */
  max?: number;
}

const METRICS: Metric[] = [
  { key: 'quality', title: 'Overall quality', hint: 'mean of scorer means, higher is better', better: 'higher', value: (r) => r.metrics.overall_mean, format: (v) => formatPercent(v), max: 1 },
  { key: 'cost', title: 'Cost per trial', hint: 'average, lower is better', better: 'lower', value: (r) => avgCostPerTrial(r.metrics), format: (v) => formatCost(v) },
  { key: 'time', title: 'Duration per trial', hint: 'average wall time, lower is better', better: 'lower', value: (r) => avgWallTimeS(r.metrics), format: (v) => formatDuration(v * 1000) },
];

const ROW_H = 26;
const BAR_H = 10;
const VALUE_W = 64;

/** Horizontal bar with a square foot on the baseline and a rounded data end. */
function barPath(x: number, y: number, w: number, h: number): string {
  const r = Math.min(4, h / 2, w);
  return `M${x} ${y}h${w - r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}H${x}z`;
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1))}…` : text;
}

function MetricBars({ metric, results }: { metric: Metric; results: readonly ComparisonRow[] }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const values = results.map((r) => metric.value(r));
  const present = values.filter((v): v is number => v !== null && v !== undefined && Number.isFinite(v));
  const max = metric.max ?? Math.max(0, ...present);
  // Emphasis only says something when there is a difference to point at.
  const comparable = present.length >= 2 && new Set(present).size > 1;
  const best = comparable ? (metric.better === 'higher' ? Math.max(...present) : Math.min(...present)) : undefined;

  const labelW = Math.min(150, Math.max(70, Math.round(width * 0.34)));
  const trackW = Math.max(0, width - labelW - VALUE_W);
  const height = results.length * ROW_H;
  const summary = results.map((r, i) => `${r.name}: ${values[i] == null ? 'no data' : metric.format(values[i] as number)}`).join('; ');

  return (
    <div className="cmp" ref={ref}>
      <div className="cmp__title">
        {metric.title} <span className="muted">{metric.hint}</span>
      </div>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={`${metric.title} by configuration. ${summary}`} className="cmp__svg">
          <line className="daily__axis" x1={labelW + 0.5} x2={labelW + 0.5} y1={0} y2={height} />
          {results.map((r, i) => {
            const v = values[i];
            const y = i * ROW_H + (ROW_H - BAR_H) / 2;
            const has = v !== null && v !== undefined && Number.isFinite(v);
            const w = has && max > 0 ? Math.max(2, (v / max) * trackW) : 0;
            const isBest = has && best !== undefined && v === best;
            return (
              <g key={r.uid}>
                <title>{`${r.name}: ${has ? metric.format(v) : 'no data yet'}`}</title>
                {/* The whole row is the hover target, not just the painted bar. */}
                <rect x={0} y={i * ROW_H} width={width} height={ROW_H} fill="transparent" />
                <text className={isBest ? 'cmp__label cmp__label--best' : 'cmp__label'} x={labelW - 8} y={i * ROW_H + ROW_H / 2 + 4} textAnchor="end">
                  {truncate(r.name, Math.floor((labelW - 8) / 6.3))}
                </text>
                {has && w > 0 && <path className={isBest ? 'cmp__bar cmp__bar--best' : 'cmp__bar'} d={barPath(labelW + 1, y, w, BAR_H)} />}
                <text className={isBest ? 'cmp__value cmp__value--best' : 'cmp__value'} x={labelW + 1 + w + 6} y={i * ROW_H + ROW_H / 2 + 4}>
                  {has ? metric.format(v) : '—'}
                </text>
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
}

export function ComparisonChart({ results }: { results: readonly ComparisonRow[] }) {
  return (
    <div className="cmp-grid">
      {METRICS.map((m) => (
        <MetricBars key={m.key} metric={m} results={results} />
      ))}
    </div>
  );
}
