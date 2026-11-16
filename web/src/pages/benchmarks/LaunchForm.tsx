/**
 * Launch settings for a benchmark run: the configurations to compare, which
 * scorers judge the trials, which tasks run, and how many times each.
 */
import { useState, type FormEvent } from 'react';
import type { BenchmarkConfiguration, BenchmarkRun, BenchmarkSuiteView, FactoryView, LaunchBenchmarkRunRequest, ServerInfo } from '../../types';
import { CORRECTNESS_SCORER } from '../../types';
import { api } from '../../api/api';
import { ApiProblems } from '../../components/Diagnostics';
import { Icon } from '../../components/Icon';
import { ModelPicker } from '../../components/ModelPicker';
import { useAction } from '../../hooks/useAction';
import { useServerInfo } from '../../hooks/useServerInfo';
import { plural } from '../../lib/format';

const MAX_CONFIGURATIONS = 6;
const MAX_REPETITIONS = 10;

interface Override {
  harness: string;
  model: string;
  effort: string;
}
interface PinDraft extends Override {
  key: number;
  agent: string;
}
interface ConfigDraft extends Override {
  key: number;
  name: string;
  pins: PinDraft[];
}

let nextKey = 1;

function draftsFrom(presets: readonly BenchmarkConfiguration[], suiteAgent: string): ConfigDraft[] {
  if (presets.length === 0) return [{ key: nextKey++, name: 'Current settings', harness: '', model: '', effort: '', pins: [] }];
  return presets.slice(0, MAX_CONFIGURATIONS).map((c) => {
    // A preset may pin the suite's own agent in `agents`; that is the same thing as the root
    // override, so show it on the suite-agent row instead of as a second row for one agent.
    const own = (c.agents ?? []).find((p) => p.agent === suiteAgent);
    const rootSet = Boolean(c.harness || c.model || c.effort);
    const root = own && !rootSet ? own : c;
    return {
      key: nextKey++,
      name: c.name,
      harness: root.harness ?? '',
      model: root.model ?? '',
      effort: root.effort ?? '',
      pins: (c.agents ?? [])
        .filter((p) => p !== own || rootSet)
        .map((p) => ({ key: nextKey++, agent: p.agent, harness: p.harness ?? '', model: p.model ?? '', effort: p.effort ?? '' })),
    };
  });
}

function OverrideFields({
  value,
  onChange,
  info,
  label,
  modelRequired,
}: {
  value: Override;
  onChange: (change: Partial<Override>) => void;
  info: ServerInfo | undefined;
  /** Whose settings these are, for accessible names. */
  label: string;
  modelRequired?: boolean;
}) {
  const harnesses = info?.harnesses ?? [];
  const efforts = info?.efforts ?? [];
  return (
    <>
      <select className="input input--sm" aria-label={`${label}: harness`} value={value.harness} onChange={(e) => onChange({ harness: e.target.value })}>
        <option value="">Keep agent's harness</option>
        {/* A preset may name a harness this server does not list; keep it selectable. */}
        {[...new Set([...harnesses, value.harness].filter(Boolean))].map((h) => (
          <option key={h} value={h}>
            {h}
          </option>
        ))}
      </select>
      <ModelPicker
        small
        label={`${label}: model`}
        value={value.model}
        onChange={(model) => onChange({ model })}
        models={info?.models ?? []}
        emptyLabel={modelRequired ? undefined : "Keep agent's model"}
      />
      <select className="input input--sm" aria-label={`${label}: effort`} value={value.effort} onChange={(e) => onChange({ effort: e.target.value })}>
        <option value="">Keep agent's effort</option>
        {[...new Set([...efforts, value.effort].filter(Boolean))].map((x) => (
          <option key={x} value={x}>
            {x}
          </option>
        ))}
      </select>
    </>
  );
}

export function LaunchForm({
  factory,
  suite,
  onLaunched,
  onCancel,
}: {
  factory: FactoryView;
  suite: BenchmarkSuiteView;
  onLaunched: (run: BenchmarkRun) => void;
  onCancel: () => void;
}) {
  const info = useServerInfo();
  const [configs, setConfigs] = useState<ConfigDraft[]>(() => draftsFrom(suite.configurations, suite.agent));
  const [displayName, setDisplayName] = useState('');
  const [repetitions, setRepetitions] = useState('1');
  const [scorerMode, setScorerMode] = useState<'all' | 'selected'>('all');
  const [scorers, setScorers] = useState<Set<string>>(new Set());
  const [skippedTasks, setSkippedTasks] = useState<Set<string>>(new Set());
  const [problem, setProblem] = useState('');

  const otherAgents = factory.agents.map((a) => a.name).filter((n) => n !== suite.agent);
  const taskSlugs = suite.tasks.map((t) => t.slug).filter((slug) => !skippedTasks.has(slug));
  const reps = Number(repetitions);
  const repsValid = Number.isInteger(reps) && reps >= 1 && reps <= MAX_REPETITIONS;
  const trialCount = configs.length * taskSlugs.length * (repsValid ? reps : 0);
  const scorerCount = scorerMode === 'selected' ? scorers.size + 1 : undefined;

  const patchConfig = (key: number, change: Partial<ConfigDraft>) => setConfigs((list) => list.map((c) => (c.key === key ? { ...c, ...change } : c)));
  const patchPin = (configKey: number, pinKey: number, change: Partial<PinDraft>) =>
    setConfigs((list) => list.map((c) => (c.key === configKey ? { ...c, pins: c.pins.map((p) => (p.key === pinKey ? { ...p, ...change } : p)) } : c)));

  const addPin = (config: ConfigDraft) => {
    const free = otherAgents.find((a) => !config.pins.some((p) => p.agent === a));
    if (!free) return;
    const view = factory.agents.find((a) => a.name === free);
    patchConfig(config.key, { pins: [...config.pins, { key: nextKey++, agent: free, harness: '', model: view?.resolvedModel || view?.model || '', effort: '' }] });
  };

  const launch = useAction((body: LaunchBenchmarkRunRequest) => api.launchBenchmark(factory.uid, suite.slug, body));

  const build = (): LaunchBenchmarkRunRequest | string => {
    if (taskSlugs.length === 0) return 'Select at least one task to run.';
    if (!repsValid) return `Repetitions must be a whole number from 1 to ${MAX_REPETITIONS}.`;
    const names = configs.map((c) => c.name.trim());
    if (names.some((n) => !n)) return 'Every configuration needs a name; results are reported under it.';
    if (new Set(names).size !== names.length) return 'Configuration names must be different from each other.';
    for (const c of configs) {
      if (c.pins.some((p) => !p.model.trim())) return `In "${c.name.trim()}", every pinned agent needs a model.`;
      if (new Set(c.pins.map((p) => p.agent)).size !== c.pins.length) return `In "${c.name.trim()}", an agent is pinned twice.`;
    }
    // Two configurations that override nothing differently would run the same thing twice.
    const signature = (c: ConfigDraft) =>
      JSON.stringify([c.harness, c.model.trim(), c.effort, c.pins.map((p) => [p.agent, p.harness, p.model.trim(), p.effort]).sort()]);
    const seen = new Map<string, string>();
    for (const c of configs) {
      const twin = seen.get(signature(c));
      if (twin !== undefined) return `"${c.name.trim()}" and "${twin}" have the same settings. Change one of them or remove it.`;
      seen.set(signature(c), c.name.trim());
    }
    if (scorerMode === 'selected' && scorers.size === 0) {
      return 'Pick at least one scorer, or switch to all applicable scorers. An empty selection means all of them to the server.';
    }
    const body: LaunchBenchmarkRunRequest = {
      configurations: configs.map((c) => ({
        name: c.name.trim(),
        ...(c.harness ? { harness: c.harness } : {}),
        ...(c.model.trim() ? { model: c.model.trim() } : {}),
        ...(c.effort ? { effort: c.effort } : {}),
        agents: c.pins.map((p) => ({ agent: p.agent, ...(p.harness ? { harness: p.harness } : {}), model: p.model.trim(), ...(p.effort ? { effort: p.effort } : {}) })),
      })),
      repetitionCount: reps,
    };
    if (displayName.trim()) body.displayName = displayName.trim();
    if (scorerMode === 'selected') body.scorerSelection = [...scorers];
    if (skippedTasks.size > 0) body.tasks = taskSlugs;
    return body;
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const body = build();
    if (typeof body === 'string') {
      setProblem(body);
      return;
    }
    setProblem('');
    const run = await launch.run(body);
    if (run) onLaunched(run);
  };

  const toggle = (set: Set<string>, value: string): Set<string> => {
    const next = new Set(set);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return next;
  };

  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)} noValidate>
      <fieldset className="fieldset">
        <legend className="field__label">
          Configurations <span className="field__optional">{configs.length} of up to {MAX_CONFIGURATIONS}</span>
        </legend>
        <p className="field__hint">
          Every task runs once per repetition under each configuration. A configuration with nothing overridden runs all agents as the factory defines them now.
        </p>
        {info.error && <p className="field__hint field__hint--warn">Could not load the model and harness lists; type model ids by hand.</p>}
        <div className="cfg-list">
          {configs.map((c, index) => {
            const canPin = otherAgents.some((a) => !c.pins.some((p) => p.agent === a));
            return (
              <div key={c.key} className="cfg">
                <div className="cfg__head">
                  <input
                    className="input cfg__name"
                    aria-label={`Configuration ${index + 1} name`}
                    placeholder="Configuration name"
                    value={c.name}
                    onChange={(e) => patchConfig(c.key, { name: e.target.value })}
                  />
                  <button
                    type="button"
                    className="btn btn--sm btn--ghost"
                    disabled={configs.length <= 1}
                    onClick={() => setConfigs((list) => list.filter((x) => x.key !== c.key))}
                  >
                    <Icon name="x" size={14} /> Remove
                  </button>
                </div>
                <div className="cfg__grid">
                  <span className="cfg__agent" title="The agent this suite evaluates">
                    <code>{suite.agent}</code>
                    <span className="muted">suite agent</span>
                  </span>
                  <OverrideFields value={c} onChange={(change) => patchConfig(c.key, change)} info={info.data} label={`${c.name || `Configuration ${index + 1}`}, ${suite.agent}`} />
                  <span />
                  {c.pins.map((p) => (
                    <PinRow
                      key={p.key}
                      pin={p}
                      agents={otherAgents.filter((a) => a === p.agent || !c.pins.some((x) => x.agent === a))}
                      info={info.data}
                      configName={c.name || `Configuration ${index + 1}`}
                      onChange={(change) => patchPin(c.key, p.key, change)}
                      onRemove={() => patchConfig(c.key, { pins: c.pins.filter((x) => x.key !== p.key) })}
                    />
                  ))}
                </div>
                {canPin && (
                  <button type="button" className="btn btn--sm btn--ghost" onClick={() => addPin(c)}>
                    <Icon name="plus" size={14} /> Pin another agent
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <button
          type="button"
          className="btn btn--sm"
          disabled={configs.length >= MAX_CONFIGURATIONS}
          onClick={() => setConfigs((list) => [...list, { key: nextKey++, name: `Configuration ${list.length + 1}`, harness: '', model: '', effort: '', pins: [] }])}
        >
          <Icon name="plus" size={14} /> Add configuration
        </button>
      </fieldset>

      <div className="form__row">
        <fieldset className="fieldset">
          <legend className="field__label">Scorers</legend>
          <div className="check-list check-list--stack">
            <label className="check">
              <input type="checkbox" checked disabled />
              <span>
                {CORRECTNESS_SCORER} <span className="muted">(always on: grades each trial against its task's success criteria)</span>
              </span>
            </label>
            <label className="check">
              <input type="radio" name="launch-scorers" checked={scorerMode === 'all'} onChange={() => setScorerMode('all')} />
              <span>
                All applicable scorers <span className="muted">(every factory scorer that covers an agent in the trial)</span>
              </span>
            </label>
            <label className="check">
              <input type="radio" name="launch-scorers" checked={scorerMode === 'selected'} onChange={() => setScorerMode('selected')} />
              Only these
            </label>
          </div>
          {scorerMode === 'selected' &&
            (factory.scorers.length === 0 ? (
              <p className="field__hint">This factory defines no scorers, so only {CORRECTNESS_SCORER} can run. Choose all applicable scorers.</p>
            ) : (
              <div className="check-list check-list--indent">
                {factory.scorers.map((s) => (
                  <label key={s.name} className="check">
                    <input type="checkbox" checked={scorers.has(s.name)} onChange={() => setScorers((prev) => toggle(prev, s.name))} />
                    {s.name}
                  </label>
                ))}
              </div>
            ))}
        </fieldset>

        <fieldset className="fieldset">
          <legend className="field__label">
            Tasks <span className="field__optional">{taskSlugs.length} of {suite.tasks.length}</span>
          </legend>
          <div className="check-list check-list--stack">
            {suite.tasks.map((t) => (
              <label key={t.slug} className="check">
                <input type="checkbox" checked={!skippedTasks.has(t.slug)} onChange={() => setSkippedTasks((prev) => toggle(prev, t.slug))} />
                {t.title || t.slug}
              </label>
            ))}
          </div>
        </fieldset>
      </div>

      <div className="form__row">
        <label className="field">
          <span className="field__label">Repetitions</span>
          <input
            className="input"
            type="number"
            min={1}
            max={MAX_REPETITIONS}
            step={1}
            value={repetitions}
            aria-invalid={!repsValid || undefined}
            onChange={(e) => setRepetitions(e.target.value)}
          />
          <span className="field__hint">Runs of each task per configuration, 1 to {MAX_REPETITIONS}. More repetitions separate real differences from luck.</span>
        </label>
        <label className="field">
          <span className="field__label">
            Run name <span className="field__optional">optional</span>
          </span>
          <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="e.g. Opus vs Sonnet on the implementer" />
        </label>
      </div>

      <div className="launch-summary" role="status">
        <strong>{plural(trialCount, 'trial')}</strong>
        <span>
          {plural(configs.length, 'configuration')} × {plural(taskSlugs.length, 'task')} × {repsValid ? plural(reps, 'repetition') : '? repetitions'}
        </span>
        <span className="muted">
          Each trial is a full agent run, and then {scorerCount === undefined ? 'every applicable scorer judges it' : `${plural(scorerCount, 'scorer')} judge it`}. Both cost tokens.
        </span>
      </div>

      {problem && (
        <p className="form-error" role="alert">
          {problem}
        </p>
      )}
      <ApiProblems error={launch.error} factoryUid={factory.uid} />
      <div className="form__actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={launch.busy || trialCount === 0}>
          <Icon name="play" size={14} /> {launch.busy ? 'Starting…' : `Start ${plural(trialCount, 'trial')}`}
        </button>
        <button type="button" className="btn btn--sm btn--ghost" disabled={launch.busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function PinRow({
  pin,
  agents,
  info,
  configName,
  onChange,
  onRemove,
}: {
  pin: PinDraft;
  /** Agents this row may choose: its own, plus those not pinned elsewhere in the configuration. */
  agents: string[];
  info: ServerInfo | undefined;
  configName: string;
  onChange: (change: Partial<PinDraft>) => void;
  onRemove: () => void;
}) {
  return (
    <>
      <select className="input input--sm" aria-label={`${configName}: pinned agent`} value={pin.agent} onChange={(e) => onChange({ agent: e.target.value })}>
        {/* A preset may pin an agent that no longer exists; keep it visible rather than silently changing it. */}
        {[...new Set([pin.agent, ...agents])].map((a) => (
          <option key={a} value={a}>
            {a}
          </option>
        ))}
      </select>
      <OverrideFields value={pin} onChange={onChange} info={info} label={`${configName}, ${pin.agent}`} modelRequired />
      <button type="button" className="btn btn--sm btn--ghost btn--icon" aria-label={`Unpin ${pin.agent}`} onClick={onRemove}>
        <Icon name="x" size={14} />
      </button>
    </>
  );
}
