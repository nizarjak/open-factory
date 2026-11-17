/** Creates a scorer (an LLM judge) in the factory definition, or edits an existing one. */
import { useState, type FormEvent } from 'react';
import type { CreateScorerRequest, Factory, ScorerListItem, ScorerResponse } from '../../types';
import { api } from '../../api/api';
import { ApiProblems } from '../../components/Diagnostics';
import { Icon } from '../../components/Icon';
import { ModelPicker } from '../../components/ModelPicker';
import { useAction } from '../../hooks/useAction';
import { useModels } from '../../hooks/useServerInfo';
import { useDefinition } from '../FactoryLayout';

interface LabelDraft {
  value: string;
  description: string;
  score: string;
}

/** The scopes a definition file can express; the form offers only these. */
type WritableScope = 'selected_agents' | 'task';

const DEFAULT_LABELS: LabelDraft[] = [
  { value: 'pass', description: '', score: '1' },
  { value: 'fail', description: '', score: '0' },
];

function parseUnit(text: string): number | undefined {
  if (!text.trim()) return undefined;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : undefined;
}

export function ScorerForm({
  factory,
  scorer,
  scorers,
  onSaved,
  onDone,
}: {
  factory: Factory;
  /** Present when editing. */
  scorer?: ScorerListItem;
  /** The factory's scorers, to catch a duplicate name before asking the server. */
  scorers: readonly ScorerListItem[];
  /** Called with the server's copy once it is written to the definition. */
  onSaved: (saved: ScorerResponse) => void;
  onDone: () => void;
}) {
  const definition = useDefinition();
  const { models } = useModels();
  const editing = scorer !== undefined;

  // Agents are picked by UID. A scorer may still name an agent the definition no longer has; keep it listed so it can be unticked.
  const agentOptions = [
    ...definition.agents.map((a) => ({ uid: a.uid, name: a.name })),
    ...(scorer?.agents ?? []).filter((a) => !definition.agents.some((d) => d.uid === a.uid)).map((a) => ({ uid: a.uid, name: a.name })),
  ];

  const [name, setName] = useState(scorer?.name ?? '');
  const [description, setDescription] = useState(scorer?.description ?? '');
  const [scopeMode, setScopeMode] = useState<WritableScope>(scorer?.scope_mode === 'task' ? 'task' : 'selected_agents');
  /** Agent UID → whether runs it starts are judged too. */
  const [agents, setAgents] = useState<Map<string, boolean>>(new Map((scorer?.agents ?? []).map((a) => [a.uid, Boolean(a.include_descendants)])));
  const [model, setModel] = useState(scorer?.model_id ?? '');
  const [rubric, setRubric] = useState(scorer?.scoring_prompt ?? '');
  const [labels, setLabels] = useState<LabelDraft[]>(
    scorer?.allowed_classifications?.length
      ? scorer.allowed_classifications.map((l) => ({ value: l.value, description: l.description ?? '', score: String(l.score) }))
      : DEFAULT_LABELS,
  );
  const [passingScore, setPassingScore] = useState(String(scorer?.threshold ?? 1));
  const [samplingPct, setSamplingPct] = useState(String(scorer?.sampling_rate ?? 10));
  const [selfImprovement, setSelfImprovement] = useState(Boolean(scorer?.self_improvement_enabled));
  const [problem, setProblem] = useState('');

  const save = useAction((body: CreateScorerRequest) => {
    if (!scorer) return api.createScorer(factory.uid, body);
    // The name is the scorer's identity (and its folder); it is not changed here.
    const { name: _name, ...changes } = body;
    return api.updateScorer(factory.uid, scorer.scorer_uid, changes);
  });

  const setLabel = (index: number, change: Partial<LabelDraft>) =>
    setLabels((list) => list.map((l, i) => (i === index ? { ...l, ...change } : l)));

  const setAgent = (uid: string, on: boolean, includeDescendants = false) =>
    setAgents((prev) => {
      const next = new Map(prev);
      if (on) next.set(uid, includeDescendants);
      else next.delete(uid);
      return next;
    });

  const passing = parseUnit(passingScore);

  const validate = (): CreateScorerRequest | string => {
    const trimmedName = name.trim();
    if (!trimmedName) return 'Give the scorer a name.';
    if (!editing && scorers.some((s) => s.name === trimmedName)) return 'A scorer with this name already exists.';
    if (scopeMode === 'selected_agents' && agents.size === 0) return 'Pick at least one agent whose runs this scorer judges.';
    if (!rubric.trim()) return 'Write a rubric: it is the whole instruction the judge gets.';
    const cleaned = labels.map((l) => ({ value: l.value.trim(), description: l.description.trim(), score: parseUnit(l.score) }));
    if (cleaned.length < 2) return 'Define at least two labels, so the judge has a choice to make.';
    if (cleaned.some((l) => !l.value)) return 'Every label needs a value.';
    if (new Set(cleaned.map((l) => l.value)).size !== cleaned.length) return 'Label values must be unique.';
    if (cleaned.some((l) => l.score === undefined)) return 'Label scores must be numbers from 0 to 1.';
    if (passing === undefined) return 'The passing score must be a number from 0 to 1.';
    if (!cleaned.some((l) => (l.score ?? 0) >= passing)) return 'No label reaches the passing score, so every run would fail.';
    const pct = Number(samplingPct);
    if (!samplingPct.trim() || !Number.isFinite(pct) || pct < 0 || pct > 100) return 'The sample rate must be between 0 and 100%.';
    return {
      name: trimmedName,
      // `null` clears a description that was there before.
      description: description.trim() || null,
      scope_mode: scopeMode,
      ...(scopeMode === 'selected_agents' ? { agents: [...agents].map(([uid, include_descendants]) => ({ uid, include_descendants })) } : {}),
      scoring_prompt: rubric.trim(),
      allowed_classifications: cleaned.map((l) => ({ value: l.value, ...(l.description ? { description: l.description } : {}), score: l.score ?? 0 })),
      threshold: passing,
      sampling_rate: pct,
      // An empty id means "the default judge model"; it is sent so that an edit can go back to the default.
      model_id: model.trim(),
      self_improvement_enabled: selfImprovement,
    };
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const body = validate();
    if (typeof body === 'string') {
      setProblem(body);
      return;
    }
    setProblem('');
    const saved = await save.run(body);
    if (saved) {
      onSaved(saved);
      onDone();
    }
  };

  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)} noValidate>
      <div className="form__row">
        <label className="field">
          <span className="field__label">Name</span>
          <input className="input" value={name} disabled={editing} onChange={(e) => setName(e.target.value)} placeholder="Spec quality" autoFocus={!editing} />
          {!editing && <span className="field__hint">Also names its folder under scorers/.</span>}
        </label>
        <label className="field">
          <span className="field__label">
            Description <span className="field__optional">optional</span>
          </span>
          <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What a passing run looks like, in one line" />
        </label>
      </div>

      <fieldset className="fieldset">
        <legend className="field__label">What it judges</legend>
        <div className="check-list check-list--stack">
          <label className="check">
            <input type="radio" name="scorer-scope" checked={scopeMode === 'selected_agents'} onChange={() => setScopeMode('selected_agents')} />
            <span>
              Runs of selected agents <span className="muted">(each finished run of the agents you pick)</span>
            </span>
          </label>
          <label className="check">
            <input type="radio" name="scorer-scope" checked={scopeMode === 'task'} onChange={() => setScopeMode('task')} />
            <span>
              Whole tasks <span className="muted">(a task's entire run tree, judged once)</span>
            </span>
          </label>
        </div>
        {scopeMode === 'selected_agents' &&
          (agentOptions.length === 0 ? (
            <span className="muted">This factory defines no agents yet.</span>
          ) : (
            <ul className="agent-picks">
              {agentOptions.map((a) => {
                const picked = agents.has(a.uid);
                return (
                  <li key={a.uid}>
                    <label className="check">
                      <input type="checkbox" checked={picked} onChange={(e) => setAgent(a.uid, e.target.checked)} />
                      <code>{a.name}</code>
                    </label>
                    {picked && (
                      <label className="check muted">
                        <input type="checkbox" checked={agents.get(a.uid) ?? false} onChange={(e) => setAgent(a.uid, true, e.target.checked)} />
                        and the runs it starts
                      </label>
                    )}
                  </li>
                );
              })}
            </ul>
          ))}
      </fieldset>

      <div className="form__row">
        <div className="field">
          <span className="field__label">Judge model</span>
          <ModelPicker value={model} onChange={setModel} models={models} label="Judge model" emptyLabel="Default judge model" />
        </div>
        <div className="form__row">
          <label className="field">
            <span className="field__label">Passing score</span>
            <input className="input" type="number" min={0} max={1} step={0.05} value={passingScore} onChange={(e) => setPassingScore(e.target.value)} />
            <span className="field__hint">A label passes at this score or higher.</span>
          </label>
          <label className="field">
            <span className="field__label">Sample rate, %</span>
            <input className="input" type="number" min={0} max={100} step={1} value={samplingPct} onChange={(e) => setSamplingPct(e.target.value)} />
            <span className="field__hint">Share of eligible runs judged automatically. 0 leaves only manual scoring.</span>
          </label>
        </div>
      </div>

      <label className="field">
        <span className="field__label">Rubric</span>
        <textarea
          className="input input--mono"
          rows={8}
          spellCheck={false}
          value={rubric}
          onChange={(e) => setRubric(e.target.value)}
          placeholder={'Read the run and decide which label fits.\n\n- pass: …\n- fail: …'}
        />
      </label>

      <fieldset className="fieldset">
        <legend className="field__label">Labels</legend>
        <div className="label-editor">
          <div className="label-editor__head" aria-hidden="true">
            <span>Value</span>
            <span>Meaning</span>
            <span>Score 0–1</span>
            <span>Verdict</span>
            <span />
          </div>
          {labels.map((l, i) => {
            const score = parseUnit(l.score);
            return (
              <div key={i} className="label-editor__row">
                <input className="input input--mono" aria-label={`Label ${i + 1} value`} value={l.value} onChange={(e) => setLabel(i, { value: e.target.value })} />
                <input
                  className="input"
                  aria-label={`Label ${i + 1} meaning`}
                  placeholder="When the judge should pick it"
                  value={l.description}
                  onChange={(e) => setLabel(i, { description: e.target.value })}
                />
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={1}
                  step={0.05}
                  aria-label={`Label ${i + 1} score`}
                  value={l.score}
                  onChange={(e) => setLabel(i, { score: e.target.value })}
                />
                <span className="muted">{score === undefined || passing === undefined ? '—' : score >= passing ? 'pass' : 'fail'}</span>
                <button
                  type="button"
                  className="btn btn--sm btn--ghost btn--icon"
                  aria-label={`Remove label ${l.value || i + 1}`}
                  disabled={labels.length <= 2}
                  onClick={() => setLabels((list) => list.filter((_, j) => j !== i))}
                >
                  <Icon name="x" size={14} />
                </button>
              </div>
            );
          })}
        </div>
        <button type="button" className="btn btn--sm" onClick={() => setLabels((list) => [...list, { value: '', description: '', score: '0.5' }])}>
          <Icon name="plus" size={14} /> Add label
        </button>
      </fieldset>

      <label className="check">
        <input type="checkbox" checked={selfImprovement} onChange={(e) => setSelfImprovement(e.target.checked)} />
        <span>
          Feed self-improvement <span className="muted">(failures from this scorer start follow-up work that proposes a fix)</span>
        </span>
      </label>

      {problem && (
        <p className="form-error" role="alert">
          {problem}
        </p>
      )}
      <ApiProblems error={save.error} factoryUid={factory.uid} />
      <div className="form__actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={save.busy}>
          {save.busy ? 'Saving…' : editing ? 'Save scorer' : 'Create scorer'}
        </button>
        <button type="button" className="btn btn--sm btn--ghost" disabled={save.busy} onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}
