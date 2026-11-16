/**
 * Benchmarks: suites of fixed tasks, run under several configurations and judged
 * by Correctness plus the factory's scorers. `?suite=` opens a suite, `?run=` a run.
 */
import { useState, type FormEvent } from 'react';
import { Link, Navigate } from 'react-router-dom';
import type { BenchmarkRun, BenchmarkSuiteView, FactoryView } from '../types';
import { CORRECTNESS_SCORER } from '../types';
import { api } from '../api/api';
import { ApiProblems } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { BenchmarkStatePill } from '../components/StatePill';
import { Async, EmptyState, ErrorState, Loading, Page, PageHeader, Section, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { bestOverall, normalizeRunDetail, normalizeSuite } from '../lib/benchmarks';
import { formatPercent, plural } from '../lib/format';
import { useLiveEvent } from '../live/hooks';
import { useFactories } from '../state/factories';
import { BenchmarkRunView } from './benchmarks/BenchmarkRunView';
import { benchmarkRunLink, suiteLink } from './benchmarks/RunsTable';
import { SuiteDetail } from './benchmarks/SuiteDetail';
import { useFactory } from './FactoryLayout';

function NewSuiteForm({ factory, onCreated, onCancel }: { factory: FactoryView; onCreated: (suite: BenchmarkSuiteView) => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [scope, setScope] = useState<'agent' | 'task'>('agent');
  const [agent, setAgent] = useState('');
  const [problem, setProblem] = useState('');
  const create = useAction(() =>
    api.createBenchmark(factory.uid, {
      name: name.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(scope === 'task' ? { scopeMode: 'task' as const } : { agent }),
    }),
  );

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setProblem('Give the suite a name.');
    if (scope === 'agent' && !agent) return setProblem('Choose the agent this suite evaluates.');
    setProblem('');
    const suite = await create.run();
    if (suite) onCreated(suite);
  };

  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)} noValidate>
      <div className="form__row">
        <label className="field">
          <span className="field__label">Name</span>
          <input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Implementer regression set" />
        </label>
        <label className="field">
          <span className="field__label">
            Description <span className="field__optional">optional</span>
          </span>
          <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What this suite is meant to catch" />
        </label>
      </div>
      <fieldset className="fieldset">
        <legend className="field__label">What it evaluates</legend>
        <div className="check-list check-list--stack">
          <label className="check">
            <input type="radio" name="suite-scope" checked={scope === 'agent'} onChange={() => setScope('agent')} />
            <span>
              One agent <span className="muted">(every task is given straight to that agent)</span>
            </span>
          </label>
          <label className="check">
            <input type="radio" name="suite-scope" checked={scope === 'task'} onChange={() => setScope('task')} />
            <span>
              Whole tasks <span className="muted">(every task enters through the foreman, as real work does)</span>
            </span>
          </label>
        </div>
        {scope === 'agent' && (
          <select className="input input--narrow" aria-label="Agent to evaluate" value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="">Choose an agent</option>
            {factory.agents.map((a) => (
              <option key={a.name} value={a.name}>
                {a.name} ({a.agentType.toLowerCase()})
              </option>
            ))}
          </select>
        )}
      </fieldset>
      {problem && (
        <p className="form-error" role="alert">
          {problem}
        </p>
      )}
      <ApiProblems error={create.error} factoryUid={factory.uid} />
      <div className="form__actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={create.busy}>
          {create.busy ? 'Creating…' : 'Create suite'}
        </button>
        <button type="button" className="btn btn--sm btn--ghost" disabled={create.busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** The best configuration of a suite's last run. Needs the run's results, so it loads them on its own. */
function LastRunWinner({ factoryUid, run }: { factoryUid: string; run: BenchmarkRun }) {
  const comparable = run.state === 'COMPLETED' && run.configurations.length >= 2;
  const query = useApi(comparable ? `benchmark-run:${factoryUid}:${run.suite}:${run.id}` : null, async (signal) =>
    normalizeRunDetail(await api.benchmarkRun(factoryUid, run.suite, run.id, signal)),
  );
  if (!comparable) return <span className="muted">—</span>;
  if (!query.data) return <span className="muted">{query.error ? '—' : '…'}</span>;
  const { results } = query.data;
  const name = results.recommendations.find((r) => r.kind === 'overall')?.configuration ?? bestOverall(results.configurations)?.configuration;
  if (!name) return <span className="muted">No clear winner</span>;
  const overall = results.configurations.find((c) => c.configuration === name)?.overallMean;
  return (
    <span>
      {name} <span className="muted num">{formatPercent(overall)}</span>
    </span>
  );
}

function SuitesTable({ suites, factoryUid }: { suites: BenchmarkSuiteView[]; factoryUid: string }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Suite</th>
            <th scope="col">Evaluates</th>
            <th scope="col" className="num">
              Tasks
            </th>
            <th scope="col">Last run</th>
            <th scope="col">Best overall</th>
          </tr>
        </thead>
        <tbody>
          {suites.map((s) => (
            <tr key={s.slug}>
              <td>
                <Link to={suiteLink(factoryUid, s.slug)} className="table__primary">
                  {s.name}
                </Link>
                {s.description && <div className="muted">{s.description}</div>}
              </td>
              <td>
                {s.scopeMode === 'task' ? (
                  <span title={`Tasks enter through ${s.agent}`}>whole tasks</span>
                ) : (
                  <code>{s.agent}</code>
                )}
              </td>
              <td className="num">{s.tasks.length === 0 ? <span className="over" title="A suite with no tasks cannot be run">0</span> : s.tasks.length}</td>
              <td>
                {s.lastRun ? (
                  <Link to={benchmarkRunLink(factoryUid, s.lastRun)} className="last-run">
                    <BenchmarkStatePill state={s.lastRun.state} />
                    <TimeAgo ts={s.lastRun.createdAt} />
                  </Link>
                ) : (
                  <span className="muted">Never run</span>
                )}
              </td>
              <td>{s.lastRun ? <LastRunWinner factoryUid={factoryUid} run={s.lastRun} /> : <span className="muted">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A link that names only the run (from a score, or a live event): find the suite it belongs to. */
function RunResolver({ factoryUid, runId, suites }: { factoryUid: string; runId: string; suites: BenchmarkSuiteView[] }) {
  const slugs = suites.map((s) => s.slug);
  const query = useApi(`benchmark-run-suite:${factoryUid}:${runId}:${slugs.join(',')}`, async (signal) => {
    const known = suites.find((s) => s.lastRun?.id === runId);
    if (known) return known.slug;
    for (const slug of slugs) {
      const res = await api.benchmarkRuns(factoryUid, slug, signal);
      if ((res.runs ?? []).some((r) => r.id === runId)) return slug;
    }
    return '';
  });
  if (query.data === undefined) return query.error ? <ErrorState error={query.error} onRetry={query.refetch} /> : <Loading label="Finding the benchmark run" />;
  if (!query.data) {
    return (
      <EmptyState icon="scale" title="That benchmark run is not in this factory">
        No suite here has a run with id <code>{runId}</code>. It may belong to a suite that was deleted.
      </EmptyState>
    );
  }
  return <Navigate replace to={benchmarkRunLink(factoryUid, { id: runId, suite: query.data })} />;
}

export function BenchmarksPage() {
  const factory = useFactory();
  const { refetch: refetchFactories } = useFactories();
  const [params, update] = useUrlState();
  const suiteSlug = params.get('suite') ?? '';
  const runId = params.get('run') ?? '';
  // A suite or run view names the page itself.
  useTitle(suiteSlug || runId ? null : `Benchmarks · ${factory.name}`);
  const [creating, setCreating] = useState(false);

  const query = useApi(`benchmarks:${factory.uid}`, async (signal) => ((await api.benchmarks(factory.uid, signal)).suites ?? []).map(normalizeSuite));
  const refetchSoon = useDebouncedCallback(query.refetch, 1200);
  useLiveEvent((event) => {
    if ((event.type === 'benchmark' && event.factoryUid === factory.uid) || (event.type === 'factory' && event.uid === factory.uid)) refetchSoon();
  });
  const { setData } = query;

  // Suites live in the definition, so the factory (sidebar, dashboard count) changes with them.
  const onSuiteChanged = (suite: BenchmarkSuiteView) => {
    const fresh = normalizeSuite(suite);
    setData((list) => (list.some((s) => s.slug === fresh.slug) ? list.map((s) => (s.slug === fresh.slug ? { ...fresh, lastRun: fresh.lastRun ?? s.lastRun } : s)) : [...list, fresh]));
    refetchFactories();
  };

  if (runId && suiteSlug) {
    return (
      <Page wide>
        <BenchmarkRunView key={runId} factory={factory} suite={suiteSlug} runId={runId} />
      </Page>
    );
  }

  if (runId) {
    return (
      <Page>
        <Async query={query} label="Loading benchmarks">
          {(suites) => <RunResolver factoryUid={factory.uid} runId={runId} suites={suites} />}
        </Async>
      </Page>
    );
  }

  if (suiteSlug) {
    return (
      <Page wide>
        <Async query={query} label="Loading suite">
          {(suites) => {
            const suite = suites.find((s) => s.slug === suiteSlug);
            if (!suite) {
              return (
                <EmptyState
                  icon="scale"
                  title="That suite does not exist"
                  action={
                    <button type="button" className="btn btn--sm" onClick={() => update({ suite: null })}>
                      All suites
                    </button>
                  }
                >
                  No benchmark suite named <code>{suiteSlug}</code> is defined in this factory.
                </EmptyState>
              );
            }
            return (
              <SuiteDetail
                key={suite.slug}
                factory={factory}
                suite={suite}
                onChanged={onSuiteChanged}
                onDeleted={() => {
                  setData((list) => list.filter((s) => s.slug !== suite.slug));
                  refetchFactories();
                  update({ suite: null });
                }}
              />
            );
          }}
        </Async>
      </Page>
    );
  }

  return (
    <Page>
      <PageHeader
        eyebrow={factory.name}
        title="Benchmarks"
        meta={
          <span className="muted">
            A suite is a set of fixed tasks. A run executes every task under each configuration you want to compare, then judges each trial with {CORRECTNESS_SCORER}{' '}
            and your scorers.
          </span>
        }
        actions={
          !creating && (
            <button type="button" className="btn btn--sm" onClick={() => setCreating(true)}>
              <Icon name="plus" size={14} /> New suite
            </button>
          )
        }
      />
      {creating && (
        <Section title="New suite">
          <NewSuiteForm
            factory={factory}
            onCancel={() => setCreating(false)}
            onCreated={(suite) => {
              onSuiteChanged(suite);
              setCreating(false);
              update({ suite: suite.slug }, { push: true });
            }}
          />
        </Section>
      )}
      <Async query={query} label="Loading benchmarks">
        {(suites) =>
          suites.length === 0 ? (
            !creating && (
              <EmptyState
                icon="scale"
                title="No benchmark suites yet"
                action={
                  <button type="button" className="btn btn--sm" onClick={() => setCreating(true)}>
                    <Icon name="plus" size={14} /> New suite
                  </button>
                }
              >
                Create a suite, add a few tasks from runs that went well, and run it whenever you change a model, a harness or a prompt to see what that did to quality,
                cost and speed.
              </EmptyState>
            )
          ) : (
            <>
              <SuitesTable suites={suites} factoryUid={factory.uid} />
              <p className="table-note">{plural(suites.length, 'suite')}. Open one to edit its tasks or run it.</p>
            </>
          )
        }
      </Async>
    </Page>
  );
}
