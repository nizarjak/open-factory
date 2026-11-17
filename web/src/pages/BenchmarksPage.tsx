/**
 * Benchmarks: suites of fixed tasks, run under several configurations and judged
 * by Correctness plus the factory's scorers. `?suite=` opens a suite, `?run=` a run.
 */
import { useState, type FormEvent } from 'react';
import { Link, Navigate } from 'react-router-dom';
import type { AgentResponse, BenchmarkRun, BenchmarkSuite, BenchmarkSuiteDetail, Factory } from '../types';
import { api } from '../api/api';
import { ApiProblems } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { ManagedInGitHubNotice } from '../components/ManagedNotice';
import { BenchmarkStatePill } from '../components/StatePill';
import { Async, EmptyState, ErrorState, Loading, Page, PageHeader, Section, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { bestConfigurationUid, configurationMetrics, configurationName, CORRECTNESS_NAME, normalizeRunData, normalizeSuite } from '../lib/benchmarks';
import { formatPercent, plural } from '../lib/format';
import { useLiveEvent } from '../live/hooks';
import { isManagedInGitHub } from '../state/factories';
import { BenchmarkRunView } from './benchmarks/BenchmarkRunView';
import { benchmarkRunLink, suiteLink } from './benchmarks/RunsTable';
import { SuiteDetail } from './benchmarks/SuiteDetail';
import { useDefinition, useFactory } from './FactoryLayout';

function NewSuiteForm({ factory, agents, onCreated, onCancel }: { factory: Factory; agents: readonly AgentResponse[]; onCreated: (suite: BenchmarkSuiteDetail) => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [scope, setScope] = useState<'agent' | 'task'>('agent');
  /** UID of the agent the suite evaluates. */
  const [agent, setAgent] = useState('');
  const [problem, setProblem] = useState('');
  const create = useAction(() =>
    api.createBenchmark(factory.uid, {
      name: name.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(scope === 'task' ? { scope_mode: 'task' as const } : { agent_uid: agent }),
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
            {agents.map((a) => (
              <option key={a.uid} value={a.uid}>
                {a.name} ({a.x_wf.agent_type.toLowerCase()})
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

/** The best configuration of a suite's last run. Needs the run's settings and results, so it loads them on its own. */
function LastRunWinner({ factoryUid, run }: { factoryUid: string; run: BenchmarkRun }) {
  const completed = run.state === 'completed';
  const query = useApi(completed ? `benchmark-winner:${factoryUid}:${run.suite_uid}:${run.uid}` : null, async (signal) => {
    const [detail, results] = await Promise.all([api.benchmarkRun(factoryUid, run.suite_uid, run.uid, signal), api.benchmarkResults(factoryUid, run.suite_uid, run.uid, signal)]);
    return normalizeRunData({ run: detail, trials: [], results });
  });
  if (!completed) return <span className="muted">—</span>;
  if (!query.data) return <span className="muted">{query.error ? '—' : '…'}</span>;
  const { run: detail, results } = query.data;
  // One configuration has nothing to be the best of.
  if (detail.details.configurations.length < 2) return <span className="muted">—</span>;
  const uid = bestConfigurationUid(results);
  if (!uid) return <span className="muted">No clear winner</span>;
  return (
    <span>
      {configurationName(detail, uid)} <span className="muted num">{formatPercent(configurationMetrics(results, uid)?.overall_mean)}</span>
    </span>
  );
}

function SuitesTable({ suites, factoryUid }: { suites: BenchmarkSuite[]; factoryUid: string }) {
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
          {suites.map((s) => {
            const lastRun = s.x_wf.last_run;
            const taskCount = s.x_wf.task_count;
            return (
              <tr key={s.uid}>
                <td>
                  <Link to={suiteLink(factoryUid, s.uid)} className="table__primary">
                    {s.name}
                  </Link>
                  {s.description && <div className="muted">{s.description}</div>}
                </td>
                <td>{s.scope_mode === 'task' ? <span title={`Tasks enter through ${s.x_wf.agent_name}`}>whole tasks</span> : <code>{s.x_wf.agent_name}</code>}</td>
                <td className="num">{taskCount === 0 ? <span className="over" title="A suite with no tasks cannot be run">0</span> : taskCount}</td>
                <td>
                  {lastRun ? (
                    <Link to={benchmarkRunLink(factoryUid, lastRun)} className="last-run">
                      <BenchmarkStatePill state={lastRun.state} />
                      <TimeAgo ts={lastRun.created_at} />
                    </Link>
                  ) : (
                    <span className="muted">Never run</span>
                  )}
                </td>
                <td>{lastRun ? <LastRunWinner factoryUid={factoryUid} run={lastRun} /> : <span className="muted">—</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** A link that names only the run (from a live event, or an old URL): find the suite it belongs to. */
function RunResolver({ factoryUid, runId, suites }: { factoryUid: string; runId: string; suites: BenchmarkSuite[] }) {
  const uids = suites.map((s) => s.uid);
  const query = useApi(`benchmark-run-suite:${factoryUid}:${runId}:${uids.join(',')}`, async (signal) => {
    const known = suites.find((s) => s.x_wf.last_run?.uid === runId);
    if (known) return known.uid;
    for (const uid of uids) {
      const runs = await api.benchmarkRuns(factoryUid, uid, signal);
      if (runs.some((r) => r.uid === runId)) return uid;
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
  return <Navigate replace to={benchmarkRunLink(factoryUid, { uid: runId, suite_uid: query.data })} />;
}

export function BenchmarksPage() {
  const factory = useFactory();
  const { agents } = useDefinition();
  const readOnly = isManagedInGitHub(factory);
  const [params, update] = useUrlState();
  const suiteUid = params.get('suite') ?? '';
  const runId = params.get('run') ?? '';
  // A suite or run view names the page itself.
  useTitle(suiteUid || runId ? null : `Benchmarks · ${factory.name}`);
  const [creating, setCreating] = useState(false);

  const query = useApi(`benchmarks:${factory.uid}`, async (signal) => (await api.benchmarks(factory.uid, signal)).map(normalizeSuite));
  const refetchSoon = useDebouncedCallback(query.refetch, 1200);
  useLiveEvent((event) => {
    // Suites live in the definition; their last run changes with every benchmark event.
    if ((event.type === 'benchmark' && event.factory_uid === factory.uid) || (event.type === 'factory' && event.uid === factory.uid)) refetchSoon();
  });

  if (runId && suiteUid) {
    return (
      <Page wide>
        <BenchmarkRunView key={runId} factory={factory} suite={suiteUid} runId={runId} />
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

  if (suiteUid) {
    return (
      <Page wide>
        <SuiteDetail
          key={suiteUid}
          factory={factory}
          suiteUid={suiteUid}
          onChanged={query.refetch}
          onDeleted={() => {
            query.refetch();
            update({ suite: null });
          }}
        />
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
            A suite is a set of fixed tasks. A run executes every task under each configuration you want to compare, then judges each trial with {CORRECTNESS_NAME}{' '}
            and your scorers.
          </span>
        }
        actions={
          !creating &&
          !readOnly && (
            <button type="button" className="btn btn--sm" onClick={() => setCreating(true)}>
              <Icon name="plus" size={14} /> New suite
            </button>
          )
        }
      />
      <ManagedInGitHubNotice factory={factory}>Benchmark suites and their tasks are part of the definition and cannot be changed here; running them still works.</ManagedInGitHubNotice>
      {creating && !readOnly && (
        <Section title="New suite">
          <NewSuiteForm
            factory={factory}
            agents={agents}
            onCancel={() => setCreating(false)}
            onCreated={(suite) => {
              query.refetch();
              setCreating(false);
              update({ suite: suite.uid }, { push: true });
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
                  !readOnly && (
                    <button type="button" className="btn btn--sm" onClick={() => setCreating(true)}>
                      <Icon name="plus" size={14} /> New suite
                    </button>
                  )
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
