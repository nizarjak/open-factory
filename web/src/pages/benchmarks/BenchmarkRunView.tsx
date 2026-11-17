/** One benchmark run: progress, recommendations, the overall table with its trials, comparison chart, scorer grid. */
import { Fragment, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { BenchmarkRun, Factory } from '../../types';
import { api } from '../../api/api';
import { Icon } from '../../components/Icon';
import { Markdown } from '../../components/Markdown';
import { BenchmarkStatePill } from '../../components/StatePill';
import { Async, ConfirmButton, FormError, PageHeader, Section, TimeAgo } from '../../components/ui';
import { useAction } from '../../hooks/useAction';
import { useDebouncedCallback, useTitle } from '../../hooks/misc';
import { useApi } from '../../hooks/useApi';
import {
  avgCostPerTrial,
  avgWallTimeS,
  bestConfigurationUid,
  configurationMetrics,
  configurationName,
  describeConfiguration,
  isBenchmarkActive,
  normalizeRunData,
  plannedTrials,
  scorerMetrics,
  type BenchmarkRunData,
} from '../../lib/benchmarks';
import { formatCost, formatCount, formatDuration, formatPercent, plural } from '../../lib/format';
import { useLiveEvent } from '../../live/hooks';
import { ComparisonChart, type ComparisonRow } from './ComparisonChart';
import { ScatterChart } from './ScatterChart';
import { benchmarksPath, suiteLink } from './RunsTable';
import { ScorerGrid } from './ScorerGrid';
import { TrialList } from './TrialList';

const ACTIVE_POLL_MS = 5000;

const RECOMMENDATION_LABEL: Record<string, string> = {
  overall: 'Best overall',
  most_efficient: 'Most efficient',
  lowest_cost: 'Lowest cost',
};

function average(n: number | null | undefined, digits = 1): string {
  return n == null || !Number.isFinite(n) ? '—' : n.toFixed(digits);
}

/** `best` is the UID of the configuration to mark. */
function ResultsTable({ detail, best }: { detail: BenchmarkRunData; best: string | undefined }) {
  const { run, trials, results } = detail;
  /** UIDs of the configurations whose trials are on show. */
  const [open, setOpen] = useState<Set<string>>(new Set());
  const { scorers, configurations } = run.details;
  const columns = 7 + scorers.length;

  const toggle = (uid: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });

  return (
    <div className="table-wrap">
      <table className="table results-table">
        <thead>
          <tr>
            <th scope="col">Configuration</th>
            <th scope="col" className="num" title="Unweighted mean of the scorer means">
              Overall
            </th>
            {scorers.map((s) => (
              <th key={s.scorer_uid} scope="col" className="num">
                {s.name}
              </th>
            ))}
            <th scope="col" className="num">
              Cost / trial
            </th>
            <th scope="col" className="num">
              Time / trial
            </th>
            <th scope="col" className="num" title="Average number of agent runs in a trial">
              Agent runs
            </th>
            <th scope="col" className="num">
              Trials
            </th>
            <th scope="col" className="num" title="A trial that fails is run again from the start, in a workspace of its own, before it counts as failed">
              Retries
            </th>
          </tr>
        </thead>
        <tbody>
          {configurations.map((config) => {
            const r = configurationMetrics(results, config.uid);
            const isOpen = open.has(config.uid);
            const isBest = best === config.uid;
            const overrides = describeConfiguration(config, run.agent_name ?? 'suite agent');
            const e = r?.execution;
            const wallTime = avgWallTimeS(r);
            return (
              <Fragment key={config.uid}>
                <tr className={isBest ? 'results-table__best' : undefined}>
                  <th scope="row">
                    <button type="button" className="results-table__toggle" aria-expanded={isOpen} onClick={() => toggle(config.uid)}>
                      <Icon name={isOpen ? 'chevronDown' : 'chevronRight'} size={12} />
                      <span className="results-table__name">{config.display_name}</span>
                      {isBest && <span className="best-tag">Best overall</span>}
                    </button>
                    <div className="results-table__overrides">{overrides.length === 0 ? 'Agents as currently defined' : overrides.join(' · ')}</div>
                  </th>
                  <td className="num results-table__overall">{formatPercent(r?.overall_mean)}</td>
                  {scorers.map((s) => {
                    const sr = scorerMetrics(results, config.uid, s.scorer_uid);
                    return (
                      <td key={s.scorer_uid} className="num" title={sr ? `${sr.scored} scored` : undefined}>
                        <div>{formatPercent(sr?.mean)}</div>
                        <div className="muted">{sr ? `${sr.outcomes.pass} pass · ${sr.outcomes.fail} fail` : '—'}</div>
                      </td>
                    );
                  })}
                  <td className="num" title={r ? `Total ${formatCost(r.metrics.cost_usd)}` : undefined}>
                    {formatCost(avgCostPerTrial(r))}
                  </td>
                  <td className="num">{wallTime === null ? '—' : formatDuration(wallTime * 1000)}</td>
                  <td className="num">{average(r?.metrics.avg_agent_runs)}</td>
                  <td
                    className="num"
                    title={
                      // The API counts trials that stopped at a human gate as succeeded; name them apart here.
                      e
                        ? `${e.succeeded - e.x_wf_blocked} succeeded, ${e.x_wf_blocked} blocked, ${e.failed} failed, ${e.cancelled} cancelled, ${e.running} running, ${e.pending} pending`
                        : undefined
                    }
                  >
                    {e ? `${formatCount(e.completed)} / ${formatCount(e.planned_total)}` : '—'}
                  </td>
                  <td className="num" title={r ? `${plural(r.retried_trial_count ?? 0, 'trial')} ran more than once; ${plural(r.retry_count ?? 0, 'extra attempt')} in all` : undefined}>
                    {!r ? (
                      '—'
                    ) : (r.retry_count ?? 0) === 0 ? (
                      <span className="muted">0</span>
                    ) : (
                      <>
                        <div>{formatCount(r.retry_count)}</div>
                        <div className="muted">in {plural(r.retried_trial_count ?? 0, 'trial')}</div>
                      </>
                    )}
                  </td>
                </tr>
                {isOpen && (
                  <tr className="results-table__detail">
                    <td colSpan={columns}>
                      <TrialList run={run} trials={trials} configurationUid={config.uid} />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Detail({ detail, factory, onCancelled }: { detail: BenchmarkRunData; factory: Factory; onCancelled: (run: BenchmarkRun) => void }) {
  const { run, results } = detail;
  const { configurations, scorers, x_wf_tasks: tasks } = run.details;
  const active = isBenchmarkActive(run);
  const planned = plannedTrials(run);
  const suiteName = run.suite_name || run.suite_uid;
  const title = run.display_name || `${suiteName} run`;
  useTitle(`${title} · Benchmarks`);

  const cancel = useAction(() => api.cancelBenchmarkRun(factory.uid, run.suite_uid, run.uid));
  const overallPick = bestConfigurationUid(results);
  const hasResults = results.configuration_metrics.some((c) => c.execution.completed > 0);
  const progress = planned > 0 ? Math.min(1, run.execution.completed / planned) : 0;
  const waiting = run.scoring.awaiting_trial + run.scoring.pending + run.scoring.judging;
  // The written summary: asked for with the run (`summary_results`); the results resource carries the same field.
  const narrative = run.summary_results?.narrative ?? results.narrative;
  const comparison = configurations.flatMap((c): ComparisonRow[] => {
    const metrics = configurationMetrics(results, c.uid);
    return metrics ? [{ uid: c.uid, name: c.display_name, metrics }] : [];
  });

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link to={`/f/${encodeURIComponent(factory.uid)}`}>{factory.name}</Link>
            <span aria-hidden="true"> / </span>
            <Link to={benchmarksPath(factory.uid)}>Benchmarks</Link>
            <span aria-hidden="true"> / </span>
            <Link to={suiteLink(factory.uid, run.suite_uid)}>{suiteName}</Link>
          </>
        }
        title={title}
        meta={
          <>
            <BenchmarkStatePill state={run.state} />
            <span>
              {formatCount(run.execution.completed)} of {plural(planned, 'trial')} finished
            </span>
            <span title={`${waiting} waiting, ${run.scoring.finished_unscored} finished without a score, ${run.scoring.not_scoreable} not scoreable`}>
              {formatCount(run.scoring.scored)} of {plural(run.scoring.total ?? 0, 'score')} in
            </span>
            <span className="num" title={`Execution ${formatCost(results.spend.execution.cost_usd)} + judging ${formatCost(results.spend.judging.cost_usd)}`}>
              {formatCost(results.spend.combined.cost_usd)} total
            </span>
            {results.elapsed_s != null && <span>{formatDuration(results.elapsed_s * 1000)} elapsed</span>}
            {run.agent_name && (
              <span>
                evaluates <code>{run.agent_name}</code>
              </span>
            )}
            <span>
              launched <TimeAgo ts={run.created_at} />
            </span>
          </>
        }
        actions={
          active && (
            <ConfirmButton
              confirmLabel="Confirm cancel"
              busy={cancel.busy}
              onConfirm={async () => {
                const updated = await cancel.run();
                if (updated) onCancelled(updated);
              }}
            >
              {cancel.busy ? 'Cancelling…' : 'Cancel run'}
            </ConfirmButton>
          )
        }
      />
      <FormError error={cancel.error} />

      {active && (
        <div className="progress" role="progressbar" aria-label="Trials finished" aria-valuemin={0} aria-valuemax={planned} aria-valuenow={run.execution.completed}>
          <span className="progress__fill" style={{ width: `${progress * 100}%` }} />
        </div>
      )}

      {(run.state === 'failed' || run.state === 'cancelled') && (
        <div className={run.state === 'failed' ? 'banner banner--error' : 'banner banner--warn'} role="status">
          <Icon name="warning" size={14} />
          <span>
            This run {run.state === 'failed' ? 'failed' : 'was cancelled'} before every trial finished, so the results below cover only what did.
            {results.incomplete_reason ? ` ${results.incomplete_reason}` : ''}
          </span>
        </div>
      )}
      {active && results.provisional && (
        <div className="banner" role="status">
          <Icon name="clock" size={14} />
          <span>Provisional: trials are still running or being judged, so every number here can still change.</span>
        </div>
      )}

      {results.x_wf_recommendations.length > 0 && (
        <ul className="recs" aria-label="Recommendations">
          {results.x_wf_recommendations.map((rec) => (
            <li key={`${rec.kind}:${rec.configuration_uid}`} className={rec.kind === 'overall' ? 'rec rec--overall' : 'rec'}>
              <div className="rec__kind">{RECOMMENDATION_LABEL[rec.kind] ?? rec.kind}</div>
              <div className="rec__config">{configurationName(run, rec.configuration_uid)}</div>
              <p className="rec__reason">{rec.reason}</p>
            </li>
          ))}
        </ul>
      )}

      {narrative?.availability === 'available' && narrative.text?.trim() ? (
        <Section title="Summary">
          <Markdown text={narrative.text} className="bench-summary" />
          <p className="chart-note">Written by the judge model from this run’s results once it finished.</p>
        </Section>
      ) : narrative?.availability === 'pending' ? (
        <Section title="Summary">
          <p className="muted bench-summary__pending" role="status">
            <Icon name="clock" size={14} /> The summary is being written. It appears here when it is ready.
          </p>
        </Section>
      ) : null}

      <Section title="Results by configuration" count={configurations.length} flush>
        <ResultsTable detail={detail} best={overallPick} />
      </Section>
      <p className="table-note table-note--tight">Open a configuration to see its trials, each scorer's verdict and reasoning, and what the trial changed.</p>

      {hasResults && comparison.length > 0 && (
        <Section title="Comparison">
          <ComparisonChart results={comparison} />
        </Section>
      )}

      {hasResults && comparison.length > 0 && (
        <Section title="Trade-offs">
          <ScatterChart rows={comparison} scorers={scorers} scorerMean={(configurationUid, scorerUid) => scorerMetrics(results, configurationUid, scorerUid)?.mean} best={overallPick} />
        </Section>
      )}

      <Section title="Scorer grid">
        <ScorerGrid detail={detail} />
      </Section>

      <Section title="Launch settings">
        <dl className="facts">
          <div className="facts__row">
            <dt>Repetitions</dt>
            <dd>{run.details.repetition_count}</dd>
          </div>
          <div className="facts__row">
            <dt>Scorers</dt>
            <dd>
              {scorers.map((s) => s.name).join(', ') || '—'}
              <span className="muted"> ({run.details.scorer_selection.mode === 'selected' ? 'selected at launch' : 'all applicable'})</span>
            </dd>
          </div>
          <div className="facts__row">
            <dt>Tasks</dt>
            <dd>
              <ul className="plain-list">
                {tasks.map((t) => (
                  <li key={t.uid}>
                    <details>
                      <summary>{t.title || 'Untitled task'}</summary>
                      <div className="launch-task">
                        <div className="eyebrow">Success criteria</div>
                        <p className="launch-task__text">{t.success_criteria}</p>
                        <div className="eyebrow">Prompt</div>
                        <pre className="prose-block">{t.prompt}</pre>
                      </div>
                    </details>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        </dl>
        <p className="table-note">These are frozen copies of the suite at launch; editing the suite later does not change this run.</p>
      </Section>
    </>
  );
}

export function BenchmarkRunView({ factory, suite, runId }: { factory: Factory; /** UID of the run's suite. */ suite: string; runId: string }) {
  // Poll while the run is moving; the live event usually gets there first.
  const [pollMs, setPollMs] = useState<number | undefined>(ACTIVE_POLL_MS);
  // The run, its trials and its results are separate resources; read together they are one view.
  const query = useApi(
    `benchmark-run:${factory.uid}:${suite}:${runId}`,
    async (signal) => {
      const [run, trials, results] = await Promise.all([
        api.benchmarkRun(factory.uid, suite, runId, signal),
        api.benchmarkTrials(factory.uid, suite, runId, signal),
        api.benchmarkResults(factory.uid, suite, runId, signal),
      ]);
      return normalizeRunData({ run, trials, results });
    },
    { pollMs },
  );
  // A finished run still has its written summary coming: keep reading until it is there.
  const summaryPending = (query.data?.run.summary_results?.narrative ?? query.data?.results.narrative)?.availability === 'pending';
  const active = query.data ? isBenchmarkActive(query.data.run) || summaryPending : true;
  useEffect(() => {
    setPollMs(active ? ACTIVE_POLL_MS : undefined);
  }, [active]);

  // The event only names the run; what changed has to be read again.
  const refetchSoon = useDebouncedCallback(query.refetch, 400);
  useLiveEvent((event) => {
    if (event.type === 'benchmark' && event.benchmark_run_uid === runId) refetchSoon();
  });

  return (
    <Async query={query} label="Loading benchmark run">
      {(detail) => (
        <Detail
          detail={detail}
          factory={factory}
          onCancelled={(run) => {
            // The answer carries the run's new state and counts, not its launch settings: keep those.
            query.setData((d) => normalizeRunData({ ...d, run: { ...d.run, ...run } }));
            query.refetch();
          }}
        />
      )}
    </Async>
  );
}
