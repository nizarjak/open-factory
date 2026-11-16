/** Adds a task to a benchmark suite (from a finished run, or from scratch) or edits one. */
import { useState, type FormEvent } from 'react';
import type { BenchmarkSuiteView, BenchmarkTaskRequest, BenchmarkTaskView, FactoryView, Run } from '../../types';
import { api } from '../../api/api';
import { ApiProblems } from '../../components/Diagnostics';
import { EmptyState, ErrorState, Loading } from '../../components/ui';
import { useAction } from '../../hooks/useAction';
import { useNow } from '../../hooks/misc';
import { useApi } from '../../hooks/useApi';
import { parseTime, relativeTime, shortId } from '../../lib/format';

type Mode = 'run' | 'scratch';

function runLabel(run: Run, now: number): string {
  const title = (run.title || run.prompt || '').replace(/\s+/g, ' ').trim();
  const short = title.length > 70 ? `${title.slice(0, 67)}…` : title;
  return `${short || 'Untitled run'} · ${relativeTime(run.endedAt ?? run.createdAt, now)} · ${shortId(run.id)}`;
}

export function TaskForm({
  factory,
  suite,
  task,
  onSaved,
  onCancel,
}: {
  factory: FactoryView;
  suite: BenchmarkSuiteView;
  /** Present when editing. */
  task?: BenchmarkTaskView;
  onSaved: (suite: BenchmarkSuiteView) => void;
  onCancel: () => void;
}) {
  const editing = task !== undefined;
  const now = useNow();
  const [mode, setMode] = useState<Mode>('run');
  const [sourceRunId, setSourceRunId] = useState('');
  const [title, setTitle] = useState(task?.title ?? '');
  const [prompt, setPrompt] = useState(task?.prompt ?? '');
  const [criteria, setCriteria] = useState(task?.successCriteria ?? '');
  const [tags, setTags] = useState((task?.tags ?? []).join(', '));
  const [problem, setProblem] = useState('');

  // Finished production runs of the suite's agent are the candidates to reproduce.
  const fromRun = !editing && mode === 'run';
  const runsQuery = useApi(fromRun ? `benchmark-source-runs:${factory.uid}:${suite.agent}` : null, async (signal) => {
    const res = await api.runs({ factory: factory.uid, state: 'SUCCEEDED', limit: 200 }, signal);
    return (res.runs ?? [])
      .filter((r) => r.agentName === suite.agent && r.source?.kind !== 'benchmark')
      .sort((a, b) => (parseTime(b.endedAt ?? b.createdAt) ?? 0) - (parseTime(a.endedAt ?? a.createdAt) ?? 0));
  });
  const runs = runsQuery.data ?? [];
  const used = new Set(suite.tasks.map((t) => t.sourceRunId).filter(Boolean));

  const pickRun = (id: string) => {
    setSourceRunId(id);
    const run = runs.find((r) => r.id === id);
    // The prompt is the point of picking a run; keep it editable afterwards.
    if (run) {
      setTitle(run.title || '');
      setPrompt(run.prompt || '');
    }
  };

  const save = useAction((body: BenchmarkTaskRequest) =>
    task ? api.updateBenchmarkTask(factory.uid, suite.slug, task.slug, body) : api.addBenchmarkTask(factory.uid, suite.slug, body),
  );

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (fromRun && !sourceRunId) return setProblem('Pick the run this task should reproduce.');
    if (!title.trim()) return setProblem('Give the task a title.');
    if (!prompt.trim()) return setProblem('The task needs a prompt: it is what the agent is asked to do.');
    if (!criteria.trim()) return setProblem('Write the success criteria: Correctness grades each trial against them, not against the prompt.');
    setProblem('');
    const tagList = tags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const body: BenchmarkTaskRequest = { title: title.trim(), prompt: prompt.trim(), successCriteria: criteria.trim() };
    if (fromRun) body.sourceRunId = sourceRunId;
    if (tagList.length > 0 || editing) body.tags = tagList;
    const updated = await save.run(body);
    if (updated) onSaved(updated);
  };

  const showFields = editing || mode === 'scratch' || sourceRunId !== '';

  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)} noValidate>
      {!editing && (
        <div className="seg" role="group" aria-label="How to create the task">
          <button type="button" className={mode === 'run' ? 'seg__btn seg__btn--active' : 'seg__btn'} aria-pressed={mode === 'run'} onClick={() => setMode('run')}>
            From a finished run
          </button>
          <button
            type="button"
            className={mode === 'scratch' ? 'seg__btn seg__btn--active' : 'seg__btn'}
            aria-pressed={mode === 'scratch'}
            onClick={() => {
              setMode('scratch');
              setSourceRunId('');
            }}
          >
            From scratch
          </button>
        </div>
      )}

      {fromRun &&
        (runsQuery.data === undefined ? (
          runsQuery.error ? (
            <ErrorState error={runsQuery.error} onRetry={runsQuery.refetch} title="Could not load finished runs" />
          ) : (
            <Loading label="Loading finished runs" />
          )
        ) : runs.length === 0 ? (
          <EmptyState compact title={`No finished ${suite.agent} runs to copy from`}>
            Only succeeded production runs of <code>{suite.agent}</code> are offered. Use From scratch, or come back once it has finished some work.
          </EmptyState>
        ) : (
          <label className="field">
            <span className="field__label">Run to reproduce</span>
            <select className="input" value={sourceRunId} onChange={(e) => pickRun(e.target.value)}>
              <option value="">Choose a succeeded {suite.agent} run</option>
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  {runLabel(r, now)}
                  {used.has(r.id) ? ' (already a task)' : ''}
                </option>
              ))}
            </select>
            <span className="field__hint">Its prompt is copied below, and its starting commit is recorded when known, so every trial starts where that run did.</span>
          </label>
        ))}

      {showFields && (
        <>
          <label className="field">
            <span className="field__label">Title</span>
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Fix the flaky pagination test" />
          </label>
          <label className="field">
            <span className="field__label">Prompt</span>
            <textarea className="input input--mono" rows={6} spellCheck={false} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="What the agent is asked to do, exactly as it would be asked in real work." />
          </label>
          <label className="field">
            <span className="field__label">Success criteria</span>
            <textarea
              className="input"
              rows={4}
              value={criteria}
              onChange={(e) => setCriteria(e.target.value)}
              placeholder="What must be true for a trial to count as correct. Be concrete: files changed, behavior, tests that pass."
            />
            <span className="field__hint">The built-in Correctness scorer grades every trial against this. The prompt is only context for the judge.</span>
          </label>
          <label className="field">
            <span className="field__label">
              Tags <span className="field__optional">optional, comma separated</span>
            </span>
            <input className="input" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="bugfix, backend" />
          </label>
        </>
      )}

      {problem && (
        <p className="form-error" role="alert">
          {problem}
        </p>
      )}
      <ApiProblems error={save.error} factoryUid={factory.uid} />
      <div className="form__actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={save.busy || !showFields}>
          {save.busy ? 'Saving…' : editing ? 'Save task' : 'Add task'}
        </button>
        <button type="button" className="btn btn--sm btn--ghost" disabled={save.busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
