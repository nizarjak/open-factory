/** One benchmark suite: its tasks, its settings, launching a run, and past runs. */
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { BenchmarkSuiteDetail, BenchmarkSuiteTask, Factory } from '../../types';
import { api } from '../../api/api';
import { ApiProblems, definitionLink } from '../../components/Diagnostics';
import { Icon } from '../../components/Icon';
import { ManagedInGitHubNotice } from '../../components/ManagedNotice';
import { ModelPicker } from '../../components/ModelPicker';
import { Async, ConfirmButton, EmptyState, ErrorState, FormError, Loading, PageHeader, Section } from '../../components/ui';
import { useAction } from '../../hooks/useAction';
import { useDebouncedCallback, useTitle } from '../../hooks/misc';
import { useApi } from '../../hooks/useApi';
import { useModels } from '../../hooks/useServerInfo';
import { useUrlState } from '../../hooks/useUrlState';
import { CORRECTNESS_NAME, formatRepoRef, normalizeRun, normalizeSuiteDetail } from '../../lib/benchmarks';
import { shortId } from '../../lib/format';
import { isManagedInGitHub } from '../../state/factories';
import { useLiveEvent } from '../../live/hooks';
import { LaunchForm } from './LaunchForm';
import { BenchmarkRunsTable, benchmarksPath } from './RunsTable';
import { TaskForm } from './TaskForm';

function SettingsForm({ factory, suite, onSaved, onCancel }: { factory: Factory; suite: BenchmarkSuiteDetail; onSaved: (suite: BenchmarkSuiteDetail) => void; onCancel: () => void }) {
  const { models } = useModels();
  const [name, setName] = useState(suite.name);
  const [description, setDescription] = useState(suite.description ?? '');
  const [model, setModel] = useState(suite.correctness_scorer?.model_id ?? '');
  const save = useAction(() =>
    api.updateBenchmark(factory.uid, suite.uid, { name: name.trim(), description: description.trim(), correctness_scorer: model.trim() ? { model_id: model.trim() } : null }),
  );
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const updated = await save.run();
    if (updated) onSaved(updated);
  };
  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)}>
      <div className="form__row">
        <label className="field">
          <span className="field__label">Name</span>
          <input className="input" required value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="field">
          <span className="field__label">
            Description <span className="field__optional">optional</span>
          </span>
          <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
      </div>
      <div className="field">
        <span className="field__label">{CORRECTNESS_NAME} judge model</span>
        <ModelPicker value={model} onChange={setModel} models={models} label={`${CORRECTNESS_NAME} judge model`} emptyLabel="Default judge model" />
        <span className="field__hint">The model that grades each trial against its task's success criteria.</span>
      </div>
      <ApiProblems error={save.error} factoryUid={factory.uid} />
      <div className="form__actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={save.busy || !name.trim()}>
          {save.busy ? 'Saving…' : 'Save settings'}
        </button>
        <button type="button" className="btn btn--sm btn--ghost" disabled={save.busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function TaskRow({
  task,
  factoryUid,
  readOnly,
  onEdit,
  onDelete,
  busy,
}: {
  task: BenchmarkSuiteTask;
  factoryUid: string;
  /** The definition is managed in GitHub: tasks are shown, not changed. */
  readOnly: boolean;
  onEdit: () => void;
  onDelete: () => void;
  busy: boolean;
}) {
  const tags = task.tags ?? [];
  const refs = task.starting_repo_refs ?? [];
  return (
    <li className="task">
      <div className="task__head">
        <h3 className="task__title">{task.title || task.x_wf.slug}</h3>
        {tags.map((t) => (
          <span key={t} className="type-tag">
            {t}
          </span>
        ))}
        <span className="def-card__spacer" />
        {!readOnly && (
          <>
            <button type="button" className="btn btn--sm btn--ghost" onClick={onEdit}>
              Edit
            </button>
            <ConfirmButton className="btn btn--sm btn--ghost" confirmLabel="Confirm: delete task" busy={busy} onConfirm={onDelete}>
              <Icon name="trash" size={14} /> Delete
            </ConfirmButton>
          </>
        )}
      </div>
      <div className="task__criteria">
        <span className="eyebrow">Success criteria</span>
        <p>{task.success_criteria || <span className="muted">None written: Correctness has nothing to grade against.</span>}</p>
      </div>
      <details className="def-card__details">
        <summary>Prompt</summary>
        <pre className="prose-block" tabIndex={0}>
          {task.prompt}
        </pre>
      </details>
      <div className="task__meta">
        {task.source_run_id && (
          <span>
            reproduces{' '}
            <Link to={`/runs/${encodeURIComponent(task.source_run_id)}`} title={task.source_run_id}>
              run <code>{shortId(task.source_run_id)}</code>
            </Link>
          </span>
        )}
        {refs.length > 0 && (
          <span>
            starts at{' '}
            {refs.map((r) => (
              <code key={formatRepoRef(r)}>{formatRepoRef(r)} </code>
            ))}
          </span>
        )}
        {task.x_wf.file && (
          <Link to={definitionLink(factoryUid, task.x_wf.file)}>
            <code>{task.x_wf.file}</code>
          </Link>
        )}
      </div>
    </li>
  );
}

/** Loads the suite (with its tasks) by UID; the list on the Benchmarks page only has the summary. */
export function SuiteDetail({
  factory,
  suiteUid,
  onChanged,
  onDeleted,
}: {
  factory: Factory;
  suiteUid: string;
  /** The suite or its tasks changed: the list of suites is stale. */
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const query = useApi(`benchmark:${factory.uid}:${suiteUid}`, async (signal) => normalizeSuiteDetail(await api.benchmark(factory.uid, suiteUid, signal)));
  const refetchSoon = useDebouncedCallback(query.refetch, 800);
  useLiveEvent((event) => {
    // The suite lives in the definition, which can change under this page.
    if (event.type === 'factory' && event.uid === factory.uid) refetchSoon();
  });
  const [, update] = useUrlState();

  if (query.data === undefined) {
    if (query.error?.status === 404) {
      return (
        <EmptyState
          icon="scale"
          title="That suite does not exist"
          action={
            <button type="button" className="btn btn--sm" onClick={() => update({ suite: null, run: null })}>
              All suites
            </button>
          }
        >
          No benchmark suite with id <code>{suiteUid}</code> is defined in this factory.
        </EmptyState>
      );
    }
    return query.error ? <ErrorState error={query.error} onRetry={query.refetch} title="Could not load the suite" /> : <Loading label="Loading suite" />;
  }
  return (
    <Suite
      factory={factory}
      suite={query.data}
      onSaved={(suite) => {
        query.setData(() => normalizeSuiteDetail(suite));
        onChanged();
      }}
      onTasksChanged={() => {
        query.refetch();
        onChanged();
      }}
      onDeleted={onDeleted}
    />
  );
}

function Suite({
  factory,
  suite,
  onSaved,
  onTasksChanged,
  onDeleted,
}: {
  factory: Factory;
  suite: BenchmarkSuiteDetail;
  onSaved: (suite: BenchmarkSuiteDetail) => void;
  onTasksChanged: () => void;
  onDeleted: () => void;
}) {
  useTitle(`${suite.name} · Benchmarks`);
  const [, update] = useUrlState();
  const readOnly = isManagedInGitHub(factory);
  const [panel, setPanel] = useState<'none' | 'launch' | 'settings'>('none');
  /** 'new', the UID of a task being edited, or nothing. */
  const [taskForm, setTaskForm] = useState<string | null>(null);

  const runs = useApi(`benchmark-runs:${factory.uid}:${suite.uid}`, async (signal) => (await api.benchmarkRuns(factory.uid, suite.uid, signal)).map(normalizeRun));
  const refetchSoon = useDebouncedCallback(runs.refetch, 1000);
  useLiveEvent((event) => {
    if (event.type === 'benchmark' && event.factory_uid === factory.uid) refetchSoon();
  });

  // Deletes answer 204 with no body; `true` tells success from a failed call.
  const removeTask = useAction(async (taskUid: string) => {
    await api.deleteBenchmarkTask(factory.uid, suite.uid, taskUid);
    return true;
  });
  const removeSuite = useAction(async () => {
    await api.deleteBenchmark(factory.uid, suite.uid);
    return true;
  });
  const noTasks = suite.tasks.length === 0;
  const editingTask = taskForm && taskForm !== 'new' ? suite.tasks.find((t) => t.uid === taskForm) : undefined;
  const agent = suite.x_wf.agent_name;
  const correctnessModel = suite.correctness_scorer?.model_id;

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link to={`/f/${encodeURIComponent(factory.uid)}`}>{factory.name}</Link>
            <span aria-hidden="true"> / </span>
            <Link to={benchmarksPath(factory.uid)}>Benchmarks</Link>
          </>
        }
        title={suite.name}
        meta={
          <>
            {suite.scope_mode === 'task' ? (
              <span>
                Evaluates whole tasks, entering through <code>{agent}</code>
              </span>
            ) : (
              <span>
                Evaluates <code>{agent}</code>
              </span>
            )}
            {suite.description && <span className="muted">{suite.description}</span>}
            {correctnessModel && (
              <span>
                {CORRECTNESS_NAME} judged by <code>{correctnessModel}</code>
              </span>
            )}
            {suite.x_wf.file && (
              <Link to={definitionLink(factory.uid, suite.x_wf.file)}>
                <code>{suite.x_wf.file}</code>
              </Link>
            )}
          </>
        }
        actions={
          <>
            {!readOnly && (
              <button type="button" className="btn btn--sm" onClick={() => setPanel(panel === 'settings' ? 'none' : 'settings')}>
                <Icon name="sliders" size={14} /> Settings
              </button>
            )}
            <button
              type="button"
              className="btn btn--sm btn--primary"
              disabled={noTasks}
              title={noTasks ? 'Add a task first: a suite with no tasks has nothing to run' : undefined}
              onClick={() => setPanel(panel === 'launch' ? 'none' : 'launch')}
            >
              <Icon name="play" size={14} /> Run benchmark
            </button>
          </>
        }
      />

      <ManagedInGitHubNotice factory={factory}>The suite and its tasks are part of the definition and cannot be changed here; running the benchmark still works.</ManagedInGitHubNotice>

      {panel === 'launch' && !noTasks && (
        <Section title="Run benchmark">
          <LaunchForm factory={factory} suite={suite} onCancel={() => setPanel('none')} onLaunched={(runUid) => update({ run: runUid }, { push: true })} />
        </Section>
      )}

      {panel === 'settings' && !readOnly && (
        <Section
          title="Suite settings"
          actions={
            <ConfirmButton
              className="btn btn--sm btn--ghost"
              confirmLabel="Confirm: delete suite and its tasks"
              busy={removeSuite.busy}
              onConfirm={async () => {
                if (await removeSuite.run()) onDeleted();
              }}
            >
              <Icon name="trash" size={14} /> Delete suite
            </ConfirmButton>
          }
        >
          <FormError error={removeSuite.error} />
          <SettingsForm
            factory={factory}
            suite={suite}
            onCancel={() => setPanel('none')}
            onSaved={(s) => {
              onSaved(s);
              setPanel('none');
            }}
          />
        </Section>
      )}

      <Section
        title="Tasks"
        count={suite.tasks.length}
        flush={suite.tasks.length > 0 && taskForm === null}
        actions={
          taskForm === null &&
          !readOnly && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => setTaskForm('new')}>
              <Icon name="plus" size={14} /> Add task
            </button>
          )
        }
      >
        {taskForm !== null && !readOnly ? (
          <TaskForm
            key={taskForm}
            factory={factory}
            suite={suite}
            task={editingTask}
            onCancel={() => setTaskForm(null)}
            onSaved={() => {
              onTasksChanged();
              setTaskForm(null);
            }}
          />
        ) : noTasks ? (
          <EmptyState
            compact
            title="This suite has no tasks, so it cannot be run yet"
            action={
              !readOnly && (
                <button type="button" className="btn btn--sm" onClick={() => setTaskForm('new')}>
                  <Icon name="plus" size={14} /> Add task
                </button>
              )
            }
          >
            A task is a fixed prompt plus the success criteria a trial is graded against. Copy one from a finished run of <code>{agent}</code>, or write it from scratch.
          </EmptyState>
        ) : (
          <>
            <FormError error={removeTask.error} />
            <ul className="task-list">
              {suite.tasks.map((t) => (
                <TaskRow
                  key={t.uid}
                  task={t}
                  factoryUid={factory.uid}
                  readOnly={readOnly}
                  busy={removeTask.busy}
                  onEdit={() => setTaskForm(t.uid)}
                  onDelete={async () => {
                    if (await removeTask.run(t.uid)) onTasksChanged();
                  }}
                />
              ))}
            </ul>
          </>
        )}
      </Section>

      <Section title="Runs" count={runs.data?.length} flush={(runs.data?.length ?? 0) > 0}>
        <Async query={runs} label="Loading runs">
          {(list) =>
            list.length === 0 ? (
              <EmptyState compact title="This suite has not been run">
                {noTasks ? 'Add a task, then use Run benchmark.' : 'Use Run benchmark to compare configurations on these tasks.'}
              </EmptyState>
            ) : (
              <BenchmarkRunsTable runs={list} factoryUid={factory.uid} />
            )
          }
        </Async>
      </Section>
    </>
  );
}
