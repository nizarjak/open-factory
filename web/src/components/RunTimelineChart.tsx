/**
 * The run tree on a time axis: one bar per run from when it started to when it ended (or now),
 * labelled with its agent and coloured by state. Shows what ran in parallel and what waited.
 */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import type { RunItem } from '../types';
import { api } from '../api/api';
import { useTicker } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { absoluteTime, clockTime, formatDuration, isWorkingRun, parseTime, upsertBy } from '../lib/format';
import { flattenRunTree, runAgent, runKey } from '../lib/runs';
import { useLiveEvent } from '../live/hooks';
import { runStateLabel, runStateTone } from './StatePill';

const TICKS = 4;

/** Durations with a decimal under ten seconds, where whole seconds would all read alike. */
function span(ms: number): string {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : formatDuration(ms);
}

/** The root run and every run under it. `current` is the run on screen; it is used as is when it is the root. */
function useRunTree(current: RunItem): { runs: RunItem[]; loading: boolean; error: string | undefined } {
  const rootId = current.root_run_id || current.run_id;
  const query = useApi(`run-tree:${rootId}`, async (signal) => {
    const [root, rest] = await Promise.all([rootId === current.run_id ? Promise.resolve(undefined) : api.runItem(rootId, signal), api.runDescendants(rootId, signal)]);
    return [...(root ? [root] : []), ...rest];
  });
  const { setData } = query;
  useLiveEvent((event) => {
    if (event.type !== 'run') return;
    const run = event.run;
    if (run.root_run_id === rootId || run.run_id === rootId) setData((list) => upsertBy(list, run, runKey));
  });
  const runs = useMemo(() => {
    // The page's own copy of the current run is the freshest one.
    const others = (query.data ?? []).filter((r) => r.run_id !== current.run_id);
    return [...others, current];
  }, [query.data, current]);
  return { runs, loading: query.loading, error: query.data === undefined ? query.error?.message : undefined };
}

interface Span {
  run: RunItem;
  depth: number;
  start: number;
  end: number;
  /** Not started yet: drawn as a mark at the time it was queued. */
  queued: boolean;
}

export function RunTimelineChart({ run }: { run: RunItem }) {
  const { runs, loading, error } = useRunTree(run);
  const now = useTicker(runs.some(isWorkingRun));

  const spans = useMemo<Span[]>(() => {
    return flattenRunTree(runs).map(({ run: r, depth }) => {
      const started = parseTime(r.started_at);
      const start = started ?? parseTime(r.created_at) ?? now;
      const end = started === undefined ? start : (parseTime(r.finished_at) ?? (isWorkingRun(r) ? now : (parseTime(r.updated_at) ?? start)));
      return { run: r, depth, start, end: Math.max(start, end), queued: started === undefined };
    });
  }, [runs, now]);

  if (spans.length === 0) return null;
  const min = Math.min(...spans.map((s) => s.start));
  const max = Math.max(...spans.map((s) => s.end), min + 1000);
  const total = max - min;
  const pct = (t: number) => ((t - min) / total) * 100;

  return (
    <section className="panel run-gantt" aria-label="Timeline of the run tree">
      <div className="panel__head">
        <h2 className="panel__title">
          Run tree
          <span className="panel__count">{spans.length}</span>
        </h2>
        <div className="panel__actions run-gantt__range">
          <span title={absoluteTime(new Date(min).toISOString())}>{clockTime(new Date(min).toISOString())}</span>
          <span aria-hidden="true">→</span>
          <span title={absoluteTime(new Date(max).toISOString())}>{clockTime(new Date(max).toISOString())}</span>
          <span className="muted">· {span(total)}</span>
        </div>
      </div>
      <div className="panel__body panel__body--flush">
        {error && (
          <p className="form-error run-gantt__note" role="alert">
            Could not load the other runs of this tree: {error}
          </p>
        )}
        <ol className="run-gantt__rows">
          {spans.map((s) => {
            const tone = runStateTone(s.run.state);
            const left = pct(s.start);
            const width = Math.max(0, pct(s.end) - left);
            const agent = runAgent(s.run) || 'run';
            const duration = s.queued ? 'not started' : span(s.end - s.start);
            const isCurrent = s.run.run_id === run.run_id;
            return (
              <li key={s.run.run_id}>
                <Link
                  to={`/runs/${encodeURIComponent(s.run.run_id)}`}
                  className={isCurrent ? 'run-gantt__row run-gantt__row--current' : 'run-gantt__row'}
                  aria-current={isCurrent ? 'page' : undefined}
                  title={`${agent} · ${runStateLabel(s.run.state)} · ${duration}${s.run.title ? ` · ${s.run.title}` : ''}`}
                >
                  <span className="run-gantt__label" style={{ paddingLeft: Math.min(s.depth, 5) * 10 }}>
                    {agent}
                  </span>
                  <span className="run-gantt__track">
                    {Array.from({ length: TICKS - 1 }, (_, i) => (
                      <span key={i} className="run-gantt__grid" style={{ left: `${((i + 1) / TICKS) * 100}%` }} aria-hidden="true" />
                    ))}
                    <span
                      className={`run-gantt__bar run-gantt__bar--${tone}${s.queued ? ' run-gantt__bar--mark' : ''}${isWorkingRun(s.run) && !s.queued ? ' run-gantt__bar--live' : ''}`}
                      style={{ left: `${Math.min(left, 99.5)}%`, width: s.queued ? undefined : `${width}%` }}
                    />
                  </span>
                  <span className="run-gantt__dur">
                    {duration}
                    <span className="sr-only"> · {runStateLabel(s.run.state)}</span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ol>
        <div className="run-gantt__axis" aria-hidden="true">
          <span />
          <span className="run-gantt__ticks">
            {Array.from({ length: TICKS + 1 }, (_, i) => (
              <span key={i} style={{ left: `${(i / TICKS) * 100}%` }} className={i === TICKS ? 'run-gantt__tick run-gantt__tick--end' : i === 0 ? 'run-gantt__tick run-gantt__tick--start' : 'run-gantt__tick'}>
                +{total < 10_000 ? span((total * i) / TICKS) : formatDuration((total * i) / TICKS)}
              </span>
            ))}
          </span>
          <span />
        </div>
        {loading && <p className="muted run-gantt__note">Loading the rest of the tree…</p>}
      </div>
    </section>
  );
}
