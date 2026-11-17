/** Adds a task to a benchmark suite (from a finished run, or from scratch) or edits one. */
import { useState, type FormEvent } from 'react';
import type { BenchmarkSuiteDetail, BenchmarkSuiteTask, BenchmarkSuiteTaskCreateRequest, Factory, RunItem } from '../../types';
import { api } from '../../api/api';
import { ApiProblems } from '../../components/Diagnostics';
import { EmptyState, ErrorState, Loading } from '../../components/ui';
import { useAction } from '../../hooks/useAction';
import { useNow } from '../../hooks/misc';
import { useApi } from '../../hooks/useApi';
import { parseTime, relativeTime, shortId } from '../../lib/format';
import { isBenchmarkRun, runAgent } from '../../lib/runs';

type Mode = 'run' | 'scratch';

/** The most recent runs searched for candidates (the server's largest page). */
const SOURCE_RUNS_LIMIT = 500;

function runLabel(run: RunItem, now: number): string {
  const title = (run.title || run.prompt || '').replace(/\s+/g, ' ').trim();
  const short = title.length > 70 ? `${title.slice(0, 67)}…` : title;
  return `${short || 'Untitled run'} · ${relativeTime(run.finished_at ?? run.created_at, now)} · ${shortId(run.run_id)}`;
}

export function TaskForm({
  factory,
  suite,
  task,
  onSaved,
  onCancel,
}: {
  factory: Factory;
  suite: BenchmarkSuiteDetail;
  /** Present when editing. */
  task?: BenchmarkSuiteTask;
  /** The task as the server saved it; the caller reads the suite again. */
  onSaved: (task: BenchmarkSuiteTask) => void;
  onCancel: () => void;
}) {
  const editing = task !== undefined;
  const now = useNow();
  const [mode, setMode] = useState<Mode>('run');
  const [sourceRunId, setSourceRunId] = useState('');
  const [title, setTitle] = useState(task?.title ?? '');
  const [prompt, setPrompt] = useState(task?.prompt ?? '');
  const [criteria, setCriteria] = useState(task?.success_criteria ?? '');
  const [tags, setTags] = useState((task?.tags ?? []).join(', '));
  const [problem, setProblem] = useState('');

  // Finished production runs of the suite's agent are the candidates to reproduce.
  const agent = suite.x_wf.agent_name;
  const fromRun = !editing && mode === 'run';
  const runsQuery = useApi(fromRun ? `benchmark-source-runs:${factory.uid}:${suite.agent_uid}` : null, async (signal) => {
    const all = (await api.runs({ factory_uid: factory.uid, limit: SOURCE_RUNS_LIMIT }, signal)).runs ?? [];
    // Only a trial's root run says it is one; the runs it spawned are told apart by the trial's task.
    const trialTasks = new Set(all.filter(isBenchmarkRun).map((r) => r.x_wf.task_uid));
    return all
      .filter((r) => r.state === 'SUCCEEDED' && runAgent(r) === agent && !trialTasks.has(r.x_wf.task_uid))
      .sort((a, b) => (parseTime(b.finished_at ?? b.created_at) ?? 0) - (parseTime(a.finished_at ?? a.created_at) ?? 0));
  });
  const runs = runsQuery.data ?? [];
  const used = new Set(suite.tasks.map((t) => t.source_run_id).filter(Boolean));

  const pickRun = (id: string) => {
    setSourceRunId(id);
    const run = runs.find((r) => r.run_id === id);
    // The prompt is the point of picking a run; keep it editable afterwards.
    if (run) {
      setTitle(run.title || '');
      setPrompt(run.prompt || '');
    }
  };

  const save = useAction((body: BenchmarkSuiteTaskCreateRequest) =>
    task ? api.updateBenchmarkTask(factory.uid, suite.uid, task.uid, body) : api.addBenchmarkTask(factory.uid, suite.uid, body),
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
    const body: BenchmarkSuiteTaskCreateRequest = { title: title.trim(), prompt: prompt.trim(), success_criteria: criteria.trim() };
    if (fromRun) body.source_run_id = sourceRunId;
    if (tagList.length > 0 || editing) body.tags = tagList;
    const saved = await save.run(body);
    if (saved) onSaved(saved);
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
          <EmptyState compact title={`No finished ${agent} runs to copy from`}>
            Only succeeded production runs of <code>{agent}</code> are offered. Use From scratch, or come back once it has finished some work.
          </EmptyState>
        ) : (
          <label className="field">
            <span className="field__label">Run to reproduce</span>
            <select className="input" value={sourceRunId} onChange={(e) => pickRun(e.target.value)}>
              <option value="">Choose a succeeded {agent} run</option>
              {runs.map((r) => (
                <option key={r.run_id} value={r.run_id}>
                  {runLabel(r, now)}
                  {used.has(r.run_id) ? ' (already a task)' : ''}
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
