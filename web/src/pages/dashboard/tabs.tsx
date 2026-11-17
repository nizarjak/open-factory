/** The three tabs of the factory dashboard, each on the metrics endpoints of Warp's Platform API. */
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { DollarsBreakdownSeries, FactoryCostBreakdownResponse, FactoryRunBreakdownResponse, FactoryTopPR, MetricsPeriod, ScorerListItem } from '../../types';
import { api } from '../../api/api';
import { BarList, isEmptyChart, Meter, PeriodChart, PeriodTable, StatTile, type BarRow, type ChartSeries } from '../../components/charts';
import { Icon } from '../../components/Icon';
import { AgentTypeTag } from '../../components/RunsTree';
import { ArtifactStatePill, runStateLabel, runStateTone } from '../../components/StatePill';
import { Async, EmptyState, ErrorState, ExternalLink, isSafeUrl, Loading, Section, TimeAgo } from '../../components/ui';
import { useDebouncedCallback } from '../../hooks/misc';
import { useApi, type QueryState } from '../../hooks/useApi';
import { DASH, formatCost, formatCount, formatPercent, formatSeconds, plural } from '../../lib/format';
import { useLiveEvent } from '../../live/hooks';
import type { DashboardRange } from './range';

interface TabProps {
  factoryUid: string;
  range: DashboardRange;
}

/** A metrics read: keeps the previous range on screen while the next loads, and follows the factory's activity. */
function useMetric<T>(name: string, factoryUid: string, range: DashboardRange, fetcher: (signal: AbortSignal) => Promise<T>): QueryState<T> {
  const query = useApi(`${name}:${factoryUid}:${range.key}`, fetcher, { keepPrevious: true, pollMs: 60_000 });
  const refetchSoon = useDebouncedCallback(query.refetch, 3000);
  useLiveEvent((event) => {
    if (
      (event.type === 'run' && event.run.factory_uid === factoryUid) ||
      (event.type === 'task' && event.task.factory_uid === factoryUid) ||
      (event.type === 'score' && event.factory_uid === factoryUid) ||
      event.type === 'artifact'
    ) {
      refetchSoon();
    }
  });
  return query;
}

/** A secondary panel: its own loading and error states, so one slow or failing read does not blank the tab. */
function Part<T>({ query, children }: { query: QueryState<T>; children: (data: T) => ReactNode }) {
  if (query.data === undefined) return query.error ? <ErrorState error={query.error} onRetry={query.refetch} /> : <Loading />;
  return <div className={query.stale ? 'is-refreshing' : undefined}>{children(query.data)}</div>;
}

/** Measures over time as a chart, with its table twin one click away. */
function ChartPanel({ title, periods, period, series, empty, note }: { title: string; periods: readonly string[]; period: MetricsPeriod; series: ChartSeries[]; empty: ReactNode; note?: ReactNode }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const nothing = periods.length === 0 || isEmptyChart(series);
  return (
    <Section
      title={title}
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
      flush={view === 'table' && !nothing}
    >
      {nothing ? (
        <EmptyState compact title="Nothing in this range">
          {empty}
        </EmptyState>
      ) : view === 'chart' ? (
        <>
          <PeriodChart periods={periods} period={period} series={series} label={title} />
          {note && <p className="chart-note">{note}</p>}
        </>
      ) : (
        <PeriodTable periods={periods} period={period} series={series} />
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- productivity

const STATUS_ORDER = ['QUEUED', 'PENDING', 'CLAIMED', 'INPROGRESS', 'BLOCKED', 'SUCCEEDED', 'FAILED', 'ERROR', 'CANCELLED'];

function runGroups(res: FactoryRunBreakdownResponse): FactoryRunBreakdownResponse['data']['groups'] {
  return res.data?.groups ?? [];
}

export function ProductivityTab({ factoryUid, range }: TabProps) {
  const metrics = useMetric('metrics', factoryUid, range, (signal) => api.metrics(factoryUid, range.series, signal));
  const byType = useMetric('runs-by-type', factoryUid, range, (signal) => api.runBreakdown(factoryUid, 'agent_type', range.totals, signal));
  const byStatus = useMetric('runs-by-status', factoryUid, range, (signal) => api.runBreakdown(factoryUid, 'status', range.totals, signal));

  return (
    <>
      <div className={metrics.stale ? 'is-refreshing' : undefined}>
        <Async query={metrics} label="Loading metrics">
          {(res) => {
            const d = res.data;
            const funnel = d.autonomy_funnel;
            const autonomy = funnel.factory_merged_observed > 0 ? funnel.merged_without_human_code_change / funnel.factory_merged_observed : null;
            const latency = d.pr_latency;
            const measured = (n: number) => (n > 0 ? `median of ${plural(n, 'merged PR')}` : 'no merged PRs to measure');
            const mergeRate = d.pr_count.total > 0 ? d.merged_pr_count.total / d.pr_count.total : null;
            const series: ChartSeries[] = [
              { key: 'opened', label: 'PRs opened', values: d.pr_count.series ?? [], scale: 'prs', summary: `${formatCount(d.pr_count.total)} total` },
              // The API buckets merged PRs by the day they were opened, so the two rows read as one cohort.
              { key: 'merged', label: 'Of those, merged', values: d.merged_pr_count.series ?? [], scale: 'prs', summary: `${formatCount(d.merged_pr_count.total)} total` },
              { key: 'runs', label: 'Runs', values: d.run_count.series ?? [], summary: `${formatCount(d.run_count.total)} total` },
              { key: 'interactions', label: 'Human interactions per PR', values: d.average_human_interactions_per_pr.series ?? [], format: (v) => v.toFixed(1), detailOnly: true },
            ];
            return (
              <>
                <div className="stats">
                  <StatTile
                    label="Autonomy"
                    value={formatPercent(autonomy)}
                    hint={
                      funnel.factory_merged_observed > 0
                        ? `${formatCount(funnel.merged_without_human_code_change)} of ${plural(funnel.factory_merged_observed, 'merged PR')} without a human code change`
                        : 'no merged PRs observed'
                    }
                  />
                  <StatTile label="PR cycle time" value={formatSeconds(latency.kickoff_to_merge.median_seconds)} hint={`kickoff to merge, ${measured(latency.kickoff_to_merge.measured_pr_count)}`} />
                  <StatTile label="Kickoff → PR" value={formatSeconds(latency.kickoff_to_pr.median_seconds)} hint={measured(latency.kickoff_to_pr.measured_pr_count)} />
                  <StatTile label="PR → first human review" value={formatSeconds(latency.pr_to_first_review.median_seconds)} hint={measured(latency.pr_to_first_review.measured_pr_count)} />
                  <StatTile label="First review → merge" value={formatSeconds(latency.first_review_to_merge.median_seconds)} hint={measured(latency.first_review_to_merge.measured_pr_count)} />
                  <StatTile
                    label="Human interactions per PR"
                    value={d.pr_count.total > 0 ? d.average_human_interactions_per_pr.average.toFixed(1) : DASH}
                    hint="average: reviews, comments, pushes, follow-ups"
                  />
                  <StatTile label="PRs opened" value={formatCount(d.pr_count.total)} />
                  <StatTile label="PRs merged" value={formatCount(d.merged_pr_count.total)} hint={mergeRate === null ? undefined : `${formatPercent(mergeRate)} of opened`} />
                  <StatTile label="Total runs" value={formatCount(d.run_count.total)} />
                </div>
                <ChartPanel
                  title="PRs opened vs merged"
                  periods={res.period_list ?? []}
                  period={res.group_by_period ?? range.period}
                  series={series}
                  empty={`No runs and no pull requests in ${range.label}.`}
                  note="Branches handed off without a pull request count as PRs. Merged PRs are counted in the period they were opened."
                />
              </>
            );
          }}
        </Async>
      </div>

      <div className="grid-2">
        <Section title="Total runs by agent type">
          <Part query={byType}>
            {(res) => {
              const rows: BarRow[] = runGroups(res).map((g) => ({ key: g.key, label: <AgentTypeTag type={g.label ?? g.key} />, value: g.total }));
              return rows.length === 0 ? <span className="muted">No runs in this range.</span> : <BarList rows={rows} />;
            }}
          </Part>
        </Section>
        <Section title="Runs by status">
          <Part query={byStatus}>
            {(res) => {
              const rank = (k: string) => (STATUS_ORDER.indexOf(k) === -1 ? STATUS_ORDER.length : STATUS_ORDER.indexOf(k));
              const rows: BarRow[] = runGroups(res)
                .slice()
                .sort((a, b) => rank(a.key) - rank(b.key))
                .map((g) => ({ key: g.key, label: runStateLabel(g.key), value: g.total, tone: runStateTone(g.key) }));
              return rows.length === 0 ? <span className="muted">No runs in this range.</span> : <BarList rows={rows} />;
            }}
          </Part>
        </Section>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- spending

const allZero = (values: readonly (number | null)[] | undefined): boolean => !(values ?? []).some((v) => (v ?? 0) > 0);

function costRows(res: FactoryCostBreakdownResponse, mono: boolean): BarRow[] {
  return (res.data?.groups ?? []).map((g) => ({
    key: g.key,
    label: (
      <>
        {mono ? <code>{g.label ?? g.key}</code> : (g.label ?? g.key)}
        {g.deleted && <span className="muted"> (removed)</span>}
      </>
    ),
    value: g.dollars.total,
    display: formatCost(g.dollars.total),
  }));
}

function prName(pr: FactoryTopPR): string {
  // An untitled pull request comes back with its URL as the title.
  if (pr.title && pr.title !== pr.url) return pr.title;
  return pr.provider === 'LOCAL' ? pr.repo_full_name : `${pr.repo_full_name}#${pr.pr_number}`;
}

function TopPrs({ prs }: { prs: FactoryTopPR[] }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Pull request</th>
            <th scope="col">State</th>
            <th scope="col">Models</th>
            <th scope="col">Opened</th>
            <th scope="col" className="num">
              Cost
            </th>
          </tr>
        </thead>
        <tbody>
          {prs.map((pr) => (
            <tr key={pr.x_wf.artifact_uid}>
              <td>
                <Link to={`/tasks/${encodeURIComponent(pr.x_wf.task_uid)}`} className="table__primary">
                  {prName(pr)}
                </Link>
                <div className="muted">
                  {pr.provider === 'LOCAL' ? (
                    // Handed off as a branch, without a pull request.
                    <>
                      <span className="type-tag">branch</span> <code>{pr.repo_full_name}</code>
                    </>
                  ) : isSafeUrl(pr.url) ? (
                    <ExternalLink href={pr.url}>{prName(pr) === `${pr.repo_full_name}#${pr.pr_number}` ? 'Open pull request' : `${pr.repo_full_name}#${pr.pr_number}`}</ExternalLink>
                  ) : (
                    <code>
                      {pr.repo_full_name}#{pr.pr_number}
                    </code>
                  )}
                </div>
              </td>
              <td>
                <ArtifactStatePill state={pr.state} />
              </td>
              <td>
                {(pr.models ?? []).length === 0 ? (
                  <span className="muted">—</span>
                ) : (
                  pr.models.map((m) => (
                    <div key={m.model_id}>
                      <code>{m.model_id}</code> <span className="muted">{formatCost(m.inference_dollars)}</span>
                    </div>
                  ))
                )}
              </td>
              <td>
                <TimeAgo ts={pr.opened_at} />
              </td>
              <td className="num">{formatCost(pr.dollars.total)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SpendingTab({ factoryUid, range }: TabProps) {
  const perPr = useMetric('cost-per-pr', factoryUid, range, (signal) => api.costPerPr(factoryUid, range.series, signal));
  const byAgent = useMetric('cost-by-agent', factoryUid, range, (signal) => api.costBreakdown(factoryUid, 'agent', range.totals, signal));
  const byModel = useMetric('cost-by-model', factoryUid, range, (signal) => api.costBreakdown(factoryUid, 'model', range.totals, signal));
  const top = useMetric('top-prs', factoryUid, range, (signal) => api.topPrs(factoryUid, range.totals, 10, signal));
  const totalSpend = byAgent.data?.data?.total.total;

  return (
    <>
      <div className={perPr.stale ? 'is-refreshing' : undefined}>
        <Async query={perPr} label="Loading costs">
          {(res) => {
            const d = res.data;
            const s = d.series;
            const dollars: DollarsBreakdownSeries | undefined = s?.dollars;
            // Self-hosted runs report inference only; then the split has nothing to draw beyond the mean itself.
            const inferenceOnly = allZero(s?.compute_mean) && allZero(s?.platform_mean);
            const series: ChartSeries[] = [
              { key: 'mean', label: 'Cost per PR (mean)', values: s?.mean ?? [], format: formatCost, scale: 'usd', summary: d.mean === null ? undefined : `${formatCost(d.mean)} over the range` },
              { key: 'inference', label: 'Inference', values: s?.inference_mean ?? [], format: formatCost, scale: 'usd', detailOnly: inferenceOnly },
              { key: 'compute', label: 'Compute', values: s?.compute_mean ?? [], format: formatCost, scale: 'usd', detailOnly: inferenceOnly },
              { key: 'platform', label: 'Platform', values: s?.platform_mean ?? [], format: formatCost, scale: 'usd', detailOnly: inferenceOnly },
              { key: 'prs', label: 'PRs opened', values: s?.pr_count ?? [], detailOnly: true },
              { key: 'total', label: 'Spend on those PRs', values: dollars?.total ?? [], format: formatCost, detailOnly: true },
            ];
            return (
              <>
                <div className="stats">
                  <StatTile label="Cost per PR" value={formatCost(d.mean)} hint={d.pr_count > 0 ? `mean of ${plural(d.pr_count, 'PR')} opened` : 'no PRs opened'} />
                  <StatTile label="Spend on PRs" value={formatCost(d.dollars.total)} hint="all runs of the tasks behind them" />
                  <StatTile label="Inference" value={formatCost(d.dollars.inference)} hint="of the spend on PRs" />
                  <StatTile label="Compute" value={formatCost(d.dollars.compute)} hint="of the spend on PRs" />
                  <StatTile label="Platform" value={formatCost(d.dollars.platform)} hint="of the spend on PRs" />
                  <StatTile label="Total spend" value={formatCost(totalSpend)} hint="every run in the range" />
                </div>
                <ChartPanel
                  title="Cost per PR"
                  periods={res.period_list ?? []}
                  period={res.group_by_period ?? range.period}
                  series={series}
                  empty={`No pull requests were opened in ${range.label}.`}
                  note={
                    inferenceOnly
                      ? 'All of it is inference: no compute or platform cost was reported in this range. The split per period is in the tooltip and the table.'
                      : 'Mean cost of the PRs opened in each period, and its inference, compute and platform parts on the same scale.'
                  }
                />
              </>
            );
          }}
        </Async>
      </div>

      <div className="grid-2">
        <Section title="Spend by agent">
          <Part query={byAgent}>
            {(res) => {
              const rows = costRows(res, true);
              return rows.length === 0 ? <span className="muted">No spend in this range.</span> : <BarList rows={rows} />;
            }}
          </Part>
        </Section>
        <Section title="Spend by model">
          <Part query={byModel}>
            {(res) => {
              const rows = costRows(res, true);
              return rows.length === 0 ? <span className="muted">No spend in this range.</span> : <BarList rows={rows} />;
            }}
          </Part>
        </Section>
      </div>

      <Section title="Most expensive PRs" flush={(top.data?.data?.length ?? 0) > 0}>
        <Part query={top}>
          {(res) =>
            (res.data ?? []).length === 0 ? (
              <EmptyState compact title="No pull requests in this range">
                Pull requests (and branches handed off without one) are ranked here by what their task cost.
              </EmptyState>
            ) : (
              <TopPrs prs={res.data} />
            )
          }
        </Part>
      </Section>
    </>
  );
}

// ---------------------------------------------------------------- scorers

function ScorerTrend({ factoryUid, scorer, range }: { factoryUid: string; scorer: ScorerListItem; range: DashboardRange }) {
  const query = useMetric(`scorer-metrics:${scorer.scorer_uid}`, factoryUid, range, (signal) => api.scorerMetrics(factoryUid, scorer.scorer_uid, range.series, signal));
  return (
    <Section
      title={scorer.name}
      actions={
        <Link className="panel__link" to={`/f/${encodeURIComponent(factoryUid)}/scorers`}>
          Results
        </Link>
      }
    >
      <Part query={query}>
        {(m) => {
          const scored = m.pass_count + m.fail_count;
          const series: ChartSeries[] = [
            { key: 'rate', label: 'Pass rate', values: m.pass_rate_series ?? [], format: formatPercent, max: 1 },
            { key: 'pass', label: 'Passed', values: m.pass_count_series ?? [], detailOnly: true },
            { key: 'fail', label: 'Failed', values: m.fail_count_series ?? [], detailOnly: true },
            ...(m.cost_usd_series ? [{ key: 'cost', label: 'Judge cost', values: m.cost_usd_series, format: formatCost, detailOnly: true }] : []),
          ];
          return (
            <div className="scorer-card">
              <div className="scorer-card__head">
                <span className="scorer-card__name">Pass rate</span>
                <span className="scorer-card__rate">{formatPercent(m.pass_rate)}</span>
              </div>
              <Meter ratio={m.pass_rate} label={`${scorer.name} pass rate`} />
              <div className="scorer-card__sub">
                {scored === 0
                  ? `No runs were scored in ${range.label}.`
                  : `${formatCount(m.pass_count)} of ${plural(scored, 'scored run')} passed (a run passes at a score of ${scorer.threshold} or more)`}
                {m.total_cost_usd !== undefined && m.total_cost_usd > 0 ? ` · judging has cost ${formatCost(m.total_cost_usd)} in total` : ''}
              </div>
              {scored > 0 && <PeriodChart periods={m.period_list ?? []} period={m.group_by_period ?? range.period} series={series} label={`${scorer.name} pass rate over time`} />}
            </div>
          );
        }}
      </Part>
    </Section>
  );
}

export function ScorersTab({ factoryUid, range }: TabProps) {
  const scorers = useApi(`scorers:${factoryUid}`, (signal) => api.scorers(factoryUid, signal));
  const refetchSoon = useDebouncedCallback(scorers.refetch, 500);
  useLiveEvent((event) => {
    if (event.type === 'factory' && event.uid === factoryUid) refetchSoon();
  });
  return (
    <Async query={scorers} label="Loading scorers">
      {(list) =>
        list.length === 0 ? (
          <EmptyState
            icon="gauge"
            title="This factory has no scorers"
            action={
              <Link to={`/f/${encodeURIComponent(factoryUid)}/scorers`} className="btn btn--sm">
                Open Scorers
              </Link>
            }
          >
            Scorers are LLM judges that classify finished runs. Each one gets a pass-rate trend here.
          </EmptyState>
        ) : (
          <div className="grid-2">
            {list.map((s) => (
              <ScorerTrend key={s.scorer_uid} factoryUid={factoryUid} scorer={s} range={range} />
            ))}
          </div>
        )
      }
    </Async>
  );
}
