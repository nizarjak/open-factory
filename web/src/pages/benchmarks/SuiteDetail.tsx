/** One benchmark suite: its tasks, its settings, launching a run, and past runs. */
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { BenchmarkSuiteView, BenchmarkTaskView, FactoryView } from '../../types';
import { CORRECTNESS_SCORER } from '../../types';
import { api } from '../../api/api';
import { ApiProblems, definitionLink } from '../../components/Diagnostics';
import { Icon } from '../../components/Icon';
import { ModelPicker } from '../../components/ModelPicker';
import { Async, ConfirmButton, EmptyState, FormError, PageHeader, Section } from '../../components/ui';
import { useAction } from '../../hooks/useAction';
import { useDebouncedCallback, useTitle } from '../../hooks/misc';
import { useApi } from '../../hooks/useApi';
import { useServerInfo } from '../../hooks/useServerInfo';
import { useUrlState } from '../../hooks/useUrlState';
import { normalizeRun, normalizeSuite } from '../../lib/benchmarks';
import { shortId } from '../../lib/format';
import { useLiveEvent } from '../../live/hooks';
import { LaunchForm } from './LaunchForm';
import { BenchmarkRunsTable, benchmarksPath } from './RunsTable';
import { TaskForm } from './TaskForm';

function SettingsForm({ factory, suite, onSaved, onCancel }: { factory: FactoryView; suite: BenchmarkSuiteView; onSaved: (suite: BenchmarkSuiteView) => void; onCancel: () => void }) {
  const info = useServerInfo();
  const [name, setName] = useState(suite.name);
  const [description, setDescription] = useState(suite.description ?? '');
  const [model, setModel] = useState(suite.correctnessModel ?? '');
  const save = useAction(() =>
    api.updateBenchmark(factory.uid, suite.slug, { name: name.trim(), description: description.trim(), correctnessModel: model.trim() || null }),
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
        <span className="field__label">{CORRECTNESS_SCORER} judge model</span>
        <ModelPicker value={model} onChange={setModel} models={info.data?.models ?? []} label={`${CORRECTNESS_SCORER} judge model`} emptyLabel="Default judge model" />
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

function TaskRow({ task, factoryUid, onEdit, onDelete, busy }: { task: BenchmarkTaskView; factoryUid: string; onEdit: () => void; onDelete: () => void; busy: boolean }) {
  return (
    <li className="task">
      <div className="task__head">
        <h3 className="task__title">{task.title || task.slug}</h3>
        {task.tags.map((t) => (
          <span key={t} className="type-tag">
            {t}
          </span>
        ))}
        <span className="def-card__spacer" />
        <button type="button" className="btn btn--sm btn--ghost" onClick={onEdit}>
          Edit
        </button>
        <ConfirmButton className="btn btn--sm btn--ghost" confirmLabel="Confirm: delete task" busy={busy} onConfirm={onDelete}>
          <Icon name="trash" size={14} /> Delete
        </ConfirmButton>
      </div>
      <div className="task__criteria">
        <span className="eyebrow">Success criteria</span>
        <p>{task.successCriteria || <span className="muted">None written: Correctness has nothing to grade against.</span>}</p>
      </div>
      <details className="def-card__details">
        <summary>Prompt</summary>
        <pre className="prose-block" tabIndex={0}>
          {task.prompt}
        </pre>
      </details>
      <div className="task__meta">
        {task.sourceRunId && (
          <span>
            reproduces{' '}
            <Link to={`/runs/${encodeURIComponent(task.sourceRunId)}`} title={task.sourceRunId}>
              run <code>{shortId(task.sourceRunId)}</code>
            </Link>
          </span>
        )}
        {task.startingRepoRefs.length > 0 && (
          <span>
            starts at{' '}
            {task.startingRepoRefs.map((r) => (
              <code key={r}>{r} </code>
            ))}
          </span>
        )}
        {task.file && (
          <Link to={definitionLink(factoryUid, task.file)}>
            <code>{task.file}</code>
          </Link>
        )}
      </div>
    </li>
  );
}

export function SuiteDetail({
  factory,
  suite,
  onChanged,
  onDeleted,
}: {
  factory: FactoryView;
  suite: BenchmarkSuiteView;
  onChanged: (suite: BenchmarkSuiteView) => void;
  onDeleted: () => void;
}) {
  useTitle(`${suite.name} · Benchmarks`);
  const [, update] = useUrlState();
  const [panel, setPanel] = useState<'none' | 'launch' | 'settings'>('none');
  /** 'new', a task slug being edited, or nothing. */
  const [taskForm, setTaskForm] = useState<string | null>(null);

  const runs = useApi(`benchmark-runs:${factory.uid}:${suite.slug}`, async (signal) => ((await api.benchmarkRuns(factory.uid, suite.slug, signal)).runs ?? []).map(normalizeRun));
  const refetchSoon = useDebouncedCallback(runs.refetch, 1000);
  useLiveEvent((event) => {
    if (event.type === 'benchmark' && event.factoryUid === factory.uid) refetchSoon();
  });

  const changed = (s: BenchmarkSuiteView) => onChanged(normalizeSuite(s));
  const removeTask = useAction((slug: string) => api.deleteBenchmarkTask(factory.uid, suite.slug, slug));
  const removeSuite = useAction(async () => {
    await api.deleteBenchmark(factory.uid, suite.slug);
    return true;
  });
  const noTasks = suite.tasks.length === 0;
  const editingTask = taskForm && taskForm !== 'new' ? suite.tasks.find((t) => t.slug === taskForm) : undefined;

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
            {suite.scopeMode === 'task' ? (
              <span>
                Evaluates whole tasks, entering through <code>{suite.agent}</code>
              </span>
            ) : (
              <span>
                Evaluates <code>{suite.agent}</code>
              </span>
            )}
            {suite.description && <span className="muted">{suite.description}</span>}
            {suite.correctnessModel && (
              <span>
                {CORRECTNESS_SCORER} judged by <code>{suite.correctnessModel}</code>
              </span>
            )}
            {suite.file && (
              <Link to={definitionLink(factory.uid, suite.file)}>
                <code>{suite.file}</code>
              </Link>
            )}
          </>
        }
        actions={
          <>
            <button type="button" className="btn btn--sm" onClick={() => setPanel(panel === 'settings' ? 'none' : 'settings')}>
              <Icon name="sliders" size={14} /> Settings
            </button>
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

      {panel === 'launch' && !noTasks && (
        <Section title="Run benchmark">
          <LaunchForm factory={factory} suite={suite} onCancel={() => setPanel('none')} onLaunched={(run) => update({ run: run.id }, { push: true })} />
        </Section>
      )}

      {panel === 'settings' && (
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
              changed(s);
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
          taskForm === null && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => setTaskForm('new')}>
              <Icon name="plus" size={14} /> Add task
            </button>
          )
        }
      >
        {taskForm !== null ? (
          <TaskForm
            key={taskForm}
            factory={factory}
            suite={suite}
            task={editingTask}
            onCancel={() => setTaskForm(null)}
            onSaved={(s) => {
              changed(s);
              setTaskForm(null);
            }}
          />
        ) : noTasks ? (
          <EmptyState
            compact
            title="This suite has no tasks, so it cannot be run yet"
            action={
              <button type="button" className="btn btn--sm" onClick={() => setTaskForm('new')}>
                <Icon name="plus" size={14} /> Add task
              </button>
            }
          >
            A task is a fixed prompt plus the success criteria a trial is graded against. Copy one from a finished run of <code>{suite.agent}</code>, or write it from scratch.
          </EmptyState>
        ) : (
          <>
            <FormError error={removeTask.error} />
            <ul className="task-list">
              {suite.tasks.map((t) => (
                <TaskRow
                  key={t.slug}
                  task={t}
                  factoryUid={factory.uid}
                  busy={removeTask.busy}
                  onEdit={() => setTaskForm(t.slug)}
                  onDelete={async () => {
                    const updated = await removeTask.run(t.slug);
                    if (updated) changed(updated);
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
