/** Factory dashboard: throughput, autonomy, cost and quality over a selectable range. */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { FactoryMetrics, RunState } from '../types';
import { STAGES } from '../types';
import { api } from '../api/api';
import { BarList, DailyChart, DailyTable, Meter, StatTile, type BarRow } from '../components/charts';
import { DiagnosticsBanner } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { runStateLabel, runStateTone, StageTag } from '../components/StatePill';
import { Async, EmptyState, Page, PageHeader, Section, TimeAgo } from '../components/ui';
import { useDebouncedCallback, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { DASH, formatCost, formatCount, formatDuration, formatPercent, titleCase } from '../lib/format';
import { useLiveEvent } from '../live/hooks';
import { useFactory } from './FactoryLayout';

const RANGES = [7, 30, 90];
const STATE_ORDER: RunState[] = ['QUEUED', 'INPROGRESS', 'WAITING', 'SUCCEEDED', 'FAILED', 'CANCELLED'];

/** Known keys first in their natural order, then anything unexpected. */
function orderedEntries(record: Record<string, number> | undefined, order: readonly string[]): [string, number][] {
  const entries = Object.entries(record ?? {});
  const rank = (k: string) => {
    const i = order.indexOf(k);
    return i === -1 ? order.length : i;
  };
  return entries.sort((a, b) => rank(a[0]) - rank(b[0]));
}

function Metrics({ metrics, factoryUid }: { metrics: FactoryMetrics; factoryUid: string }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const daily = metrics.daily ?? [];
  const hasActivity = daily.some((d) => d.runs > 0 || d.opened > 0 || d.completed > 0);

  const byAgent: BarRow[] = Object.entries(metrics.runsByAgent ?? {})
    .sort((a, b) => b[1] - a[1])
    .map(([agent, value]) => ({ key: agent, label: agent, value }));
  const byState: BarRow[] = orderedEntries(metrics.runsByState, STATE_ORDER).map(([state, value]) => ({
    key: state,
    label: runStateLabel(state),
    value,
    tone: runStateTone(state),
  }));
  const byStage: BarRow[] = orderedEntries(metrics.workItemsByStage, STAGES).map(([stage, value]) => ({
    key: stage,
    label: titleCase(stage),
    value,
  }));
  const expensive = metrics.mostExpensive ?? [];
  const selfImprovement = metrics.selfImprovement ?? [];
  const scorers = metrics.scorers ?? [];
  const mergeRate = metrics.changesOpened > 0 ? metrics.changesMerged / metrics.changesOpened : null;

  return (
    <>
      <div className="stats">
        <StatTile label="Work items opened" value={formatCount(metrics.workItemsOpened)} />
        <StatTile label="Work items completed" value={formatCount(metrics.workItemsCompleted)} />
        <StatTile label="Changes opened" value={formatCount(metrics.changesOpened)} />
        <StatTile
          label="Changes merged"
          value={formatCount(metrics.changesMerged)}
          hint={mergeRate === null ? undefined : `${formatPercent(mergeRate)} of opened`}
        />
        <StatTile label="Autonomy" value={formatPercent(metrics.autonomy)} hint="completed with no human follow-up" />
        <StatTile label="Median cycle time" value={metrics.medianCycleTimeMs == null ? DASH : formatDuration(metrics.medianCycleTimeMs)} />
        <StatTile label="Median cost per work item" value={formatCost(metrics.medianCostPerWorkItemUsd)} />
        <StatTile label="Total cost" value={formatCost(metrics.totalCostUsd)} />
        <StatTile label="Total runs" value={formatCount(metrics.totalRuns)} />
      </div>

      <Section
        title="Daily activity"
        actions={
          <div className="seg" role="group" aria-label="View">
            <button type="button" className={view === 'chart' ? 'seg__btn seg__btn--active' : 'seg__btn'} aria-pressed={view === 'chart'} onClick={() => setView('chart')}>
              <Icon name="dashboard" size={14} /> Chart
            </button>
            <button type="button" className={view === 'table' ? 'seg__btn seg__btn--active' : 'seg__btn'} aria-pressed={view === 'table'} onClick={() => setView('table')}>
              <Icon name="table" size={14} /> Table
            </button>
          </div>
        }
        flush={view === 'table' && daily.length > 0}
      >
        {daily.length === 0 || !hasActivity ? (
          <EmptyState compact title="No activity in this range">
            Runs and work items show up here per day once the factory has done some work.
          </EmptyState>
        ) : view === 'chart' ? (
          <DailyChart days={daily} />
        ) : (
          <DailyTable days={daily} />
        )}
      </Section>

      <div className="grid-3">
        <Section title="Runs by agent">
          {byAgent.length === 0 ? <span className="muted">No runs in this range.</span> : <BarList rows={byAgent} />}
        </Section>
        <Section title="Runs by state">
          {byState.length === 0 ? <span className="muted">No runs in this range.</span> : <BarList rows={byState} />}
        </Section>
        <Section title="Work items by stage">
          {byStage.length === 0 ? <span className="muted">No work items in this range.</span> : <BarList rows={byStage} />}
        </Section>
      </div>

      <div className="grid-2">
        <div>
        <Section title="Most expensive work items" flush={expensive.length > 0}>
          {expensive.length === 0 ? (
            <span className="muted">No work items in this range.</span>
          ) : (
            <ol className="rank-list">
              {expensive.map((w) => (
                <li key={w.workItemId}>
                  <Link to={`/work/${encodeURIComponent(w.workItemId)}`} className="rank-list__row">
                    <span className="rank-list__title">{w.title || w.workItemId}</span>
                    <span className="num">{formatCost(w.costUsd)}</span>
                  </Link>
                </li>
              ))}
            </ol>
          )}
        </Section>

        <Section
          title="Self-improvement"
          flush={selfImprovement.length > 0}
          actions={
            <Link className="panel__link" to={`/f/${encodeURIComponent(factoryUid)}/self-improvement`}>
              Open
            </Link>
          }
        >
          {selfImprovement.length === 0 ? (
            <EmptyState compact title="No self-improvement runs yet">
              When scorers that feed it fail an agent's runs, follow-up work that proposes a fix is listed here.
            </EmptyState>
          ) : (
            <ul className="rank-list">
              {selfImprovement.map((run) => (
                <li key={run.id}>
                  <Link to={`/work/${encodeURIComponent(run.workItemId)}`} className="rank-list__row">
                    <span className="rank-list__title">
                      <code>{run.agent}</code> {run.workItem?.title ?? ''}
                    </span>
                    <span className="si-mini">
                      {run.workItem && <StageTag stage={run.workItem.stage} />}
                      <TimeAgo ts={run.createdAt} />
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Section>
        </div>

        <Section
          title="Scorers"
          actions={
            <Link className="panel__link" to={`/f/${encodeURIComponent(factoryUid)}/scorers`}>
              All scorers
            </Link>
          }
        >
          {scorers.length === 0 ? (
            <EmptyState compact title="No scores in this range">
              Scorers are LLM judges that classify finished runs. Define one under <code>scorers/&lt;name&gt;/scorer.md</code>.
            </EmptyState>
          ) : (
            <div className="scorer-cards">
              {scorers.map((s) => {
                const rate = s.scored > 0 ? s.passed / s.scored : null;
                const labels: BarRow[] = Object.entries(s.labels ?? {})
                  .sort((a, b) => b[1] - a[1])
                  .map(([label, value]) => ({ key: label, label: <code>{label}</code>, value }));
                return (
                  <div key={s.scorer} className="scorer-card">
                    <div className="scorer-card__head">
                      <span className="scorer-card__name">{s.scorer}</span>
                      <span className="scorer-card__rate">{formatPercent(rate)}</span>
                    </div>
                    <Meter ratio={rate} label={`${s.scorer} pass rate`} />
                    <div className="scorer-card__sub">
                      {formatCount(s.passed)} of {formatCount(s.scored)} scored runs passed
                    </div>
                    {labels.length > 0 && <BarList rows={labels} />}
                  </div>
                );
              })}
            </div>
          )}
        </Section>
      </div>
    </>
  );
}

export function FactoryDashboardPage() {
  const factory = useFactory();
  useTitle(factory.name);
  const [params, update] = useUrlState();
  const days = RANGES.find((r) => String(r) === params.get('days')) ?? 30;

  const query = useApi(`metrics:${factory.uid}:${days}`, (signal) => api.metrics(factory.uid, days, signal), {
    keepPrevious: true,
    pollMs: 60_000,
  });
  const refetchSoon = useDebouncedCallback(query.refetch, 3000);
  useLiveEvent((event) => {
    if (
      (event.type === 'run' && event.run.factoryUid === factory.uid) ||
      (event.type === 'work_item' && event.workItem.factoryUid === factory.uid) ||
      (event.type === 'score' && event.score.factoryUid === factory.uid)
    ) {
      refetchSoon();
    }
  });

  return (
    <Page wide>
      <PageHeader
        eyebrow={factory.alias ? `@${factory.alias}` : 'Factory'}
        title={factory.name}
        meta={
          <>
            {factory.description && <span className="muted">{factory.description}</span>}
            {factory.benchmarks.length > 0 && (
              <Link to={`/f/${encodeURIComponent(factory.uid)}/benchmarks`}>
                {factory.benchmarks.length === 1 ? '1 benchmark suite' : `${factory.benchmarks.length} benchmark suites`}
              </Link>
            )}
          </>
        }
        actions={
          <Link to={`/new?factory=${encodeURIComponent(factory.uid)}`} className="btn btn--sm">
            <Icon name="plus" size={14} /> New request
          </Link>
        }
      />
      <DiagnosticsBanner factory={factory} />
      <div className="toolbar">
        <div className="chips" role="group" aria-label="Date range">
          {RANGES.map((r) => (
            <button key={r} type="button" className={r === days ? 'chip chip--active' : 'chip'} aria-pressed={r === days} onClick={() => update({ days: r === 30 ? null : String(r) })}>
              Last {r} days
            </button>
          ))}
        </div>
      </div>
      <div className={query.stale ? 'is-refreshing' : undefined}>
        <Async query={query} label="Loading metrics">
          {(metrics) => <Metrics metrics={metrics} factoryUid={factory.uid} />}
        </Async>
      </div>
    </Page>
  );
}
