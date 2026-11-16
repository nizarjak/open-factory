/** One benchmark run: progress, recommendations, the overall table with its trials, comparison chart, scorer grid. */
import { Fragment, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { BenchmarkConfigurationResult, BenchmarkRunDetail, FactoryView } from '../../types';
import { api } from '../../api/api';
import { Icon } from '../../components/Icon';
import { BenchmarkStatePill } from '../../components/StatePill';
import { Async, ConfirmButton, FormError, PageHeader, Section, TimeAgo } from '../../components/ui';
import { useAction } from '../../hooks/useAction';
import { useDebouncedCallback, useTitle } from '../../hooks/misc';
import { useApi } from '../../hooks/useApi';
import { bestOverall, describeConfiguration, isBenchmarkActive, normalizeRunDetail, plannedTrials } from '../../lib/benchmarks';
import { formatCost, formatCount, formatDuration, formatPercent, plural } from '../../lib/format';
import { useLiveEvent } from '../../live/hooks';
import { ComparisonChart } from './ComparisonChart';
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

function ResultsTable({ detail, best }: { detail: BenchmarkRunDetail; best: string | undefined }) {
  const { run, trials, results } = detail;
  const [open, setOpen] = useState<Set<string>>(new Set());
  const scorers = run.scorers.map((s) => s.name);
  const columns = 6 + scorers.length;

  const toggle = (name: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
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
              <th key={s} scope="col" className="num">
                {s}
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
          </tr>
        </thead>
        <tbody>
          {run.configurations.map((config) => {
            const r: BenchmarkConfigurationResult | undefined = results.configurations.find((x) => x.configuration === config.name);
            const isOpen = open.has(config.name);
            const isBest = best === config.name;
            const overrides = describeConfiguration(config, run.agent);
            const e = r?.execution;
            return (
              <Fragment key={config.name}>
                <tr className={isBest ? 'results-table__best' : undefined}>
                  <th scope="row">
                    <button type="button" className="results-table__toggle" aria-expanded={isOpen} onClick={() => toggle(config.name)}>
                      <Icon name={isOpen ? 'chevronDown' : 'chevronRight'} size={12} />
                      <span className="results-table__name">{config.name}</span>
                      {isBest && <span className="best-tag">Best overall</span>}
                    </button>
                    <div className="results-table__overrides">{overrides.length === 0 ? 'Agents as currently defined' : overrides.join(' · ')}</div>
                  </th>
                  <td className="num results-table__overall">{formatPercent(r?.overallMean)}</td>
                  {scorers.map((s) => {
                    const sr = r?.scorers[s];
                    return (
                      <td key={s} className="num" title={sr ? `${sr.scored} scored` : undefined}>
                        <div>{formatPercent(sr?.mean)}</div>
                        <div className="muted">{sr ? `${sr.pass} pass · ${sr.fail} fail` : '—'}</div>
                      </td>
                    );
                  })}
                  <td className="num" title={r ? `Total ${formatCost(r.costUsd)}` : undefined}>
                    {formatCost(r?.avgCostUsdPerTrial)}
                  </td>
                  <td className="num">{r?.avgWallTimeS == null ? '—' : formatDuration(r.avgWallTimeS * 1000)}</td>
                  <td className="num">{average(r?.avgAgentRuns)}</td>
                  <td
                    className="num"
                    title={e ? `${e.succeeded} succeeded, ${e.blocked} blocked, ${e.failed} failed, ${e.cancelled} cancelled, ${e.running} running, ${e.pending} pending` : undefined}
                  >
                    {e ? `${formatCount(e.completed)} / ${formatCount(e.plannedTotal)}` : '—'}
                  </td>
                </tr>
                {isOpen && (
                  <tr className="results-table__detail">
                    <td colSpan={columns}>
                      <TrialList run={run} trials={trials} configuration={config.name} />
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

function Detail({ detail, factory, onCancelled }: { detail: BenchmarkRunDetail; factory: FactoryView; onCancelled: (run: BenchmarkRunDetail['run']) => void }) {
  const { run, results } = detail;
  const active = isBenchmarkActive(run);
  const planned = plannedTrials(run);
  const title = run.displayName || `${run.suiteName || run.suite} run`;
  useTitle(`${title} · Benchmarks`);

  const cancel = useAction(() => api.cancelBenchmarkRun(factory.uid, run.suite, run.id));
  const overallPick = results.recommendations.find((r) => r.kind === 'overall')?.configuration ?? bestOverall(results.configurations)?.configuration;
  const hasResults = results.configurations.some((c) => c.execution.completed > 0);
  const progress = planned > 0 ? Math.min(1, run.execution.completed / planned) : 0;

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link to={`/f/${encodeURIComponent(factory.uid)}`}>{factory.name}</Link>
            <span aria-hidden="true"> / </span>
            <Link to={benchmarksPath(factory.uid)}>Benchmarks</Link>
            <span aria-hidden="true"> / </span>
            <Link to={suiteLink(factory.uid, run.suite)}>{run.suiteName || run.suite}</Link>
          </>
        }
        title={title}
        meta={
          <>
            <BenchmarkStatePill state={run.state} />
            <span>
              {formatCount(run.execution.completed)} of {plural(planned, 'trial')} finished
            </span>
            <span title={`${run.scoring.pending} waiting, ${run.scoring.finishedUnscored} finished without a score, ${run.scoring.notScoreable} not scoreable`}>
              {formatCount(run.scoring.scored)} of {plural(run.scoring.total, 'score')} in
            </span>
            <span className="num" title={`Execution ${formatCost(results.spend.executionUsd)} + judging ${formatCost(results.spend.judgingUsd)}`}>
              {formatCost(results.spend.combinedUsd)} total
            </span>
            {results.elapsedS != null && <span>{formatDuration(results.elapsedS * 1000)} elapsed</span>}
            <span>
              evaluates <code>{run.agent}</code>
            </span>
            <span>
              launched <TimeAgo ts={run.createdAt} />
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

      {(run.state === 'FAILED' || run.state === 'CANCELLED') && (
        <div className={run.state === 'FAILED' ? 'banner banner--error' : 'banner banner--warn'} role="status">
          <Icon name="warning" size={14} />
          <span>
            This run {run.state === 'FAILED' ? 'failed' : 'was cancelled'} before every trial finished, so the results below cover only what did.
            {results.incompleteReason ? ` ${results.incompleteReason}` : ''}
          </span>
        </div>
      )}
      {active && results.provisional && (
        <div className="banner" role="status">
          <Icon name="clock" size={14} />
          <span>Provisional: trials are still running or being judged, so every number here can still change.</span>
        </div>
      )}

      {results.recommendations.length > 0 && (
        <ul className="recs" aria-label="Recommendations">
          {results.recommendations.map((rec) => (
            <li key={`${rec.kind}:${rec.configuration}`} className={rec.kind === 'overall' ? 'rec rec--overall' : 'rec'}>
              <div className="rec__kind">{RECOMMENDATION_LABEL[rec.kind] ?? rec.kind}</div>
              <div className="rec__config">{rec.configuration}</div>
              <p className="rec__reason">{rec.reason}</p>
            </li>
          ))}
        </ul>
      )}

      <Section title="Results by configuration" count={run.configurations.length} flush>
        <ResultsTable detail={detail} best={overallPick} />
      </Section>
      <p className="table-note table-note--tight">Open a configuration to see its trials, each scorer's verdict and reasoning, and what the trial changed.</p>

      {hasResults && run.configurations.length > 0 && (
        <Section title="Comparison">
          <ComparisonChart results={run.configurations.map((c) => results.configurations.find((r) => r.configuration === c.name)).filter((r): r is BenchmarkConfigurationResult => !!r)} />
        </Section>
      )}

      <Section title="Scorer grid">
        <ScorerGrid detail={detail} />
      </Section>

      <Section title="Launch settings">
        <dl className="facts">
          <div className="facts__row">
            <dt>Repetitions</dt>
            <dd>{run.repetitionCount}</dd>
          </div>
          <div className="facts__row">
            <dt>Scorers</dt>
            <dd>
              {run.scorers.map((s) => s.name).join(', ') || '—'}
              <span className="muted"> ({run.scorerSelection.mode === 'selected' ? 'selected at launch' : 'all applicable'})</span>
            </dd>
          </div>
          <div className="facts__row">
            <dt>Tasks</dt>
            <dd>
              <ul className="plain-list">
                {run.tasks.map((t) => (
                  <li key={t.slug}>
                    <details>
                      <summary>{t.title || t.slug}</summary>
                      <div className="launch-task">
                        <div className="eyebrow">Success criteria</div>
                        <p className="launch-task__text">{t.successCriteria}</p>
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

export function BenchmarkRunView({ factory, suite, runId }: { factory: FactoryView; suite: string; runId: string }) {
  // Poll while the run is moving; the live event usually gets there first.
  const [pollMs, setPollMs] = useState<number | undefined>(ACTIVE_POLL_MS);
  const query = useApi(`benchmark-run:${factory.uid}:${suite}:${runId}`, async (signal) => normalizeRunDetail(await api.benchmarkRun(factory.uid, suite, runId, signal)), {
    pollMs,
  });
  const active = query.data ? isBenchmarkActive(query.data.run) : true;
  useEffect(() => {
    setPollMs(active ? ACTIVE_POLL_MS : undefined);
  }, [active]);

  const refetchSoon = useDebouncedCallback(query.refetch, 400);
  useLiveEvent((event) => {
    if (event.type === 'benchmark' && event.benchmarkRunId === runId) refetchSoon();
  });

  return (
    <Async query={query} label="Loading benchmark run">
      {(detail) => (
        <Detail
          detail={detail}
          factory={factory}
          onCancelled={(run) => {
            query.setData((d) => normalizeRunDetail({ ...d, run }));
            query.refetch();
          }}
        />
      )}
    </Async>
  );
}
