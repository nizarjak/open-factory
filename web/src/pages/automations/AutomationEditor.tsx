/**
 * One automation: its settings (what starts it, which agent, the prompt) and its runs.
 * Saving rewrites `automations/<name>/automation.md`; a new automation is created the same way.
 */
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { AutomationFire, AutomationView, DefinitionFile, Factory, FactoryDefinitionView } from '../../types';
import { api, type IntegrationsStatus } from '../../api/api';
import { ApiProblems, definitionLink } from '../../components/Diagnostics';
import { Icon } from '../../components/Icon';
import { Menu } from '../../components/Menu';
import { Pill } from '../../components/StatePill';
import { ConfirmButton, EmptyState, FormError, Loading, Section, Tabs, TimeAgo, type TabDef } from '../../components/ui';
import { useAction } from '../../hooks/useAction';
import { nameProblem } from '../../hooks/useDefinitionFiles';
import { useUrlState } from '../../hooks/useUrlState';
import { isMap, readDoc, writeDoc, type Yaml, type YamlMap } from '../../lib/frontmatter';
import { shortId } from '../../lib/format';
import { buildCron, cronProblem, describeCron, eventLabel, parseCron, PROVIDER_EVENTS, PROVIDERS, providerConnected, providerLabel, WEEKDAYS, type ScheduleParts, type SchedulePreset } from '../../lib/triggers';

type TabId = 'settings' | 'runs';

// ---------------------------------------------------------------- drafts

interface FilterRow {
  id: number;
  key: string;
  text: string;
  /** The value as loaded, written back untouched unless the row is edited. */
  original?: { key: string; text: string; value: Yaml };
}

interface TriggerDraft {
  id: number;
  provider: string;
  event: string;
  schedule: ScheduleParts;
  scheduleName: string;
  /** For webhook triggers: the one webhook they listen to. */
  webhook: string;
  filters: FilterRow[];
  /** Keys of the loaded trigger this form does not know; written back as they were. */
  extra: YamlMap;
}

let nextId = 1;
const id = () => nextId++;

function filterText(value: Yaml): string {
  if (Array.isArray(value) && value.every((v) => typeof v === 'string' && !/[,[\]{}]/.test(v) && v.trim() === v && v !== '')) return value.join(', ');
  if (typeof value === 'string' && !/^[[{]/.test(value) && !value.includes(',')) return value;
  return JSON.stringify(value);
}

/** Keys whose values are numbers; everything else typed without JSON is text. */
const NUMERIC_KEYS = new Set(['pr_numbers', 'prNumbers']);
/** Keys that take one word, not a list. */
const SCALAR_KEYS = new Set(['skip_bots']);

function filterValue(key: string, text: string): { value?: Yaml; error?: string } {
  const t = text.trim();
  if (/^[[{]/.test(t)) {
    try {
      return { value: JSON.parse(t) as Yaml };
    } catch (e) {
      return { error: `Not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  const tokens = t.split(',').map((s) => s.trim()).filter(Boolean);
  if (tokens.length === 0) return { error: 'Enter at least one value.' };
  if (SCALAR_KEYS.has(key) && tokens.length === 1) return { value: tokens[0] as string };
  return { value: tokens.map((s) => (NUMERIC_KEYS.has(key) && /^-?\d+$/.test(s) ? Number(s) : s)) };
}

const DEFAULT_SCHEDULE: ScheduleParts = { preset: 'daily', minute: 0, hour: 9, weekday: 1, cron: '0 9 * * *' };

function newTrigger(provider: string, webhooks: readonly string[]): TriggerDraft {
  return { id: id(), provider, event: PROVIDER_EVENTS[provider]?.[0] ?? '', schedule: DEFAULT_SCHEDULE, scheduleName: '', webhook: webhooks[0] ?? '', filters: [], extra: {} };
}

function draftOf(raw: Yaml): TriggerDraft {
  const t = isMap(raw) ? raw : {};
  const { provider, event, filter, schedule, ...extra } = t;
  const p = typeof provider === 'string' ? provider : '';
  const sched = isMap(schedule) ? schedule : {};
  const filters: FilterRow[] = [];
  let webhook = '';
  for (const [key, value] of Object.entries(isMap(filter) ? filter : {})) {
    if (p === 'webhook' && key === 'webhook_ids' && !webhook) {
      const list = Array.isArray(value) ? value : isMap(value) && Array.isArray(value.in) ? value.in : [];
      if (list.length === 1 && typeof list[0] === 'string') {
        webhook = list[0];
        continue;
      }
    }
    const text = filterText(value);
    filters.push({ id: id(), key, text, original: { key, text, value } });
  }
  return {
    id: id(),
    provider: p,
    event: typeof event === 'string' ? event : '',
    schedule: typeof sched.cron === 'string' ? parseCron(sched.cron) : DEFAULT_SCHEDULE,
    scheduleName: typeof sched.name === 'string' ? sched.name : '',
    webhook,
    filters,
    extra,
  };
}

function triggerProblem(t: TriggerDraft): string | undefined {
  if (!t.provider) return 'Choose what starts this automation.';
  if (!t.event) return 'Choose an event.';
  if (t.provider === 'schedule') return cronProblem(buildCron(t.schedule));
  if (t.provider === 'webhook' && !t.webhook) return 'Choose the webhook this trigger listens to.';
  for (const f of t.filters) {
    if (!f.key.trim() && !f.text.trim()) continue;
    if (!f.key.trim()) return 'A filter needs a key.';
    if (!f.original || f.original.text !== f.text) {
      const parsed = filterValue(f.key.trim(), f.text);
      if (parsed.error) return `Filter "${f.key}": ${parsed.error}`;
    }
  }
  const keys = t.filters.map((f) => f.key.trim()).filter(Boolean);
  if (new Set(keys).size !== keys.length) return 'Each filter key can be used once per trigger.';
  return undefined;
}

function triggerYaml(t: TriggerDraft): YamlMap {
  const out: YamlMap = { provider: t.provider, event: t.event };
  if (t.provider === 'schedule') {
    out.schedule = { ...(t.scheduleName.trim() ? { name: t.scheduleName.trim() } : {}), cron: buildCron(t.schedule) };
  } else {
    const filter: YamlMap = {};
    if (t.provider === 'webhook' && t.webhook) filter.webhook_ids = [t.webhook];
    for (const f of t.filters) {
      const key = f.key.trim();
      if (!key) continue;
      filter[key] = f.original && f.original.text === f.text ? f.original.value : (filterValue(key, f.text).value ?? []);
    }
    if (Object.keys(filter).length > 0) out.filter = filter;
  }
  return { ...out, ...t.extra };
}

// ---------------------------------------------------------------- trigger editor

function ScheduleEditor({ value, name, disabled, onChange, onName }: { value: ScheduleParts; name: string; disabled: boolean; onChange: (next: ScheduleParts) => void; onName: (name: string) => void }) {
  const set = (patch: Partial<ScheduleParts>) => onChange({ ...value, ...patch });
  const time = `${String(value.hour).padStart(2, '0')}:${String(value.minute).padStart(2, '0')}`;
  const cron = buildCron(value);
  return (
    <div className="trigger-edit__grid">
      <label className="field">
        <span className="field__label">Repeats</span>
        <select
          className="input"
          disabled={disabled}
          value={value.preset}
          onChange={(e) => {
            const preset = e.target.value as SchedulePreset;
            // Going custom starts from the expression the preset stood for.
            set(preset === 'custom' ? { preset, cron } : { preset });
          }}
        >
          <option value="hourly">Hourly</option>
          <option value="daily">Daily</option>
          <option value="weekly">Weekly</option>
          <option value="custom">Custom cron</option>
        </select>
      </label>
      {value.preset === 'hourly' && (
        <label className="field">
          <span className="field__label">At minute</span>
          <input className="input" type="number" min={0} max={59} disabled={disabled} value={value.minute} onChange={(e) => set({ minute: Math.max(0, Math.min(59, Number(e.target.value) || 0)) })} />
        </label>
      )}
      {value.preset === 'weekly' && (
        <label className="field">
          <span className="field__label">On</span>
          <select className="input" disabled={disabled} value={value.weekday} onChange={(e) => set({ weekday: Number(e.target.value) })}>
            {WEEKDAYS.map((d, i) => (
              <option key={d} value={i}>
                {d}
              </option>
            ))}
          </select>
        </label>
      )}
      {(value.preset === 'daily' || value.preset === 'weekly') && (
        <label className="field">
          <span className="field__label">
            At <span className="field__optional">UTC</span>
          </span>
          <input
            className="input"
            type="time"
            disabled={disabled}
            value={time}
            onChange={(e) => {
              const m = /^(\d{1,2}):(\d{2})/.exec(e.target.value);
              if (m) set({ hour: Number(m[1]), minute: Number(m[2]) });
            }}
          />
        </label>
      )}
      {value.preset === 'custom' && (
        <label className="field">
          <span className="field__label">Cron expression</span>
          <input className="input input--mono" spellCheck={false} disabled={disabled} value={value.cron} onChange={(e) => set({ cron: e.target.value })} placeholder="0 8 * * 1-5" aria-invalid={!!cronProblem(value.cron) || undefined} />
        </label>
      )}
      <label className="field">
        <span className="field__label">
          Schedule name <span className="field__optional">optional</span>
        </span>
        <input className="input input--mono" spellCheck={false} disabled={disabled} value={name} onChange={(e) => onName(e.target.value)} placeholder="monday-morning" />
      </label>
      <p className="field__hint trigger-edit__wide">
        {describeCron(cron)} · <code>{cron || '—'}</code>. Schedules are evaluated in UTC; minute, hour, day of month, month, day of week. Descriptors such as <code>@daily</code> or <code>@every 2h</code> work as
        custom cron.
      </p>
    </div>
  );
}

function FiltersEditor({ rows, disabled, onChange, provider }: { rows: FilterRow[]; disabled: boolean; onChange: (rows: FilterRow[]) => void; provider: string }) {
  const patch = (rowId: number, change: Partial<FilterRow>) => onChange(rows.map((r) => (r.id === rowId ? { ...r, ...change } : r)));
  const example = provider === 'github' ? 'repos, labels, base_branches, skip_bots' : provider === 'slack' ? 'channels, users, keywords' : provider === 'linear' ? 'teams, labels, states' : provider === 'jira' ? 'projects, labels' : 'payload';
  return (
    <div className="trigger-edit__wide">
      <div className="field__label">
        Filters <span className="field__optional">the event must match every one</span>
      </div>
      {rows.length > 0 && (
        <ul className="filter-rows">
          {rows.map((r) => {
            const edited = !r.original || r.original.text !== r.text;
            const problem = r.key.trim() && edited ? filterValue(r.key.trim(), r.text).error : undefined;
            return (
              <li key={r.id} className="filter-row">
                <input className="input input--mono filter-row__key" aria-label="Filter key" spellCheck={false} disabled={disabled} value={r.key} onChange={(e) => patch(r.id, { key: e.target.value })} placeholder="labels" />
                <input
                  className="input input--mono"
                  aria-label={`Values for ${r.key || 'the filter'}`}
                  aria-invalid={!!problem || undefined}
                  title={problem}
                  spellCheck={false}
                  disabled={disabled}
                  value={r.text}
                  onChange={(e) => patch(r.id, { text: e.target.value })}
                  placeholder="factory-ready, urgent"
                />
                <button type="button" className="btn btn--sm btn--ghost btn--icon" aria-label={`Remove filter ${r.key}`} disabled={disabled} onClick={() => onChange(rows.filter((x) => x.id !== r.id))}>
                  <Icon name="x" size={14} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="inline-form">
        <button type="button" className="btn btn--sm" disabled={disabled} onClick={() => onChange([...rows, { id: id(), key: '', text: '' }])}>
          <Icon name="plus" size={14} /> Add filter
        </button>
        <span className="field__hint">
          Any key, e.g. <code>{example}</code>. Values are a comma-separated list, or JSON for anything else, like <code>{'{"not_in": ["main"]}'}</code>.
        </span>
      </div>
    </div>
  );
}

function TriggerEditor({
  trigger,
  index,
  disabled,
  integrations,
  factory,
  webhooks,
  onChange,
  onRemove,
  removable,
}: {
  trigger: TriggerDraft;
  index: number;
  disabled: boolean;
  integrations: IntegrationsStatus | undefined;
  factory: Factory;
  webhooks: readonly string[];
  onChange: (next: TriggerDraft) => void;
  onRemove: () => void;
  removable: boolean;
}) {
  const known = PROVIDERS.some((p) => p.id === trigger.provider);
  const connected = providerConnected(trigger.provider, integrations, factory.uid);
  const events = PROVIDER_EVENTS[trigger.provider] ?? [];
  const problem = triggerProblem(trigger);
  const settings = `/f/${encodeURIComponent(factory.uid)}/settings`;

  const pickProvider = (provider: string) => {
    if (provider === trigger.provider) return;
    // Filters belong to a provider's events; they do not carry over.
    onChange({ ...trigger, provider, event: PROVIDER_EVENTS[provider]?.[0] ?? '', filters: [], webhook: trigger.webhook || (webhooks[0] ?? '') });
  };

  return (
    <li className="trigger-edit">
      <div className="trigger-edit__head">
        <span className="trigger-edit__n">Trigger {index + 1}</span>
        <Menu
          ariaLabel={`Provider of trigger ${index + 1}`}
          label={<strong>{trigger.provider ? providerLabel(trigger.provider) : 'Choose a provider'}</strong>}
          disabled={disabled}
          items={PROVIDERS.map((p) => {
            const ok = providerConnected(p.id, integrations, factory.uid);
            return {
              id: p.id,
              label: p.label,
              note: p.unavailable || ok === false ? 'not connected' : undefined,
              disabled: p.unavailable,
              title: p.unavailable ? `${p.label} is not available on this server` : ok === false ? `${p.label} is not connected yet; connect it in Settings for this trigger to fire` : undefined,
            };
          })}
          onPick={pickProvider}
        />
        {connected === false && <Pill tone="waiting">Not connected</Pill>}
        <span className="def-card__spacer" />
        {removable && (
          <button type="button" className="btn btn--sm btn--ghost" disabled={disabled} onClick={onRemove}>
            <Icon name="trash" size={14} /> Remove
          </button>
        )}
      </div>

      {connected === false && trigger.provider && (
        <p className="field__hint field__hint--warn">
          {PROVIDERS.find((p) => p.id === trigger.provider)?.unavailable ? (
            <>The {providerLabel(trigger.provider)} integration is not available on this server, so this trigger never fires.</>
          ) : (
            <>
              {providerLabel(trigger.provider)} is not connected, so this trigger will not fire until it is. Connect it in <Link to={settings}>Settings</Link>.
            </>
          )}
        </p>
      )}

      {trigger.provider === 'schedule' ? (
        <ScheduleEditor value={trigger.schedule} name={trigger.scheduleName} disabled={disabled} onChange={(schedule) => onChange({ ...trigger, schedule })} onName={(scheduleName) => onChange({ ...trigger, scheduleName })} />
      ) : trigger.provider ? (
        <div className="trigger-edit__grid">
          {trigger.provider === 'webhook' ? (
            <label className="field">
              <span className="field__label">Webhook</span>
              <select className="input" disabled={disabled} value={trigger.webhook} onChange={(e) => onChange({ ...trigger, webhook: e.target.value })}>
                {!trigger.webhook && <option value="">Choose a webhook</option>}
                {[...new Set([...webhooks, ...(trigger.webhook ? [trigger.webhook] : [])])].map((w) => (
                  <option key={w} value={w}>
                    {w}
                    {webhooks.includes(w) ? '' : ' (not defined)'}
                  </option>
                ))}
              </select>
              <span className="field__hint">
                {webhooks.length === 0 ? (
                  <>
                    This factory defines no webhooks. Add <code>webhooks/&lt;name&gt;.yaml</code> in <Link to={definitionLink(factory.uid)}>Definition</Link> first.
                  </>
                ) : (
                  'Fires on every delivery this webhook accepts.'
                )}
              </span>
            </label>
          ) : (
            <label className="field">
              <span className="field__label">Event</span>
              {known || events.length > 0 ? (
                <select className="input" disabled={disabled} value={trigger.event} onChange={(e) => onChange({ ...trigger, event: e.target.value })}>
                  {[...new Set([...events, ...(trigger.event ? [trigger.event] : [])])].map((ev) => (
                    <option key={ev} value={ev}>
                      {eventLabel(ev)} ({ev})
                    </option>
                  ))}
                </select>
              ) : (
                <input className="input input--mono" disabled={disabled} value={trigger.event} onChange={(e) => onChange({ ...trigger, event: e.target.value })} />
              )}
            </label>
          )}
          <FiltersEditor rows={trigger.filters} disabled={disabled} provider={trigger.provider} onChange={(filters) => onChange({ ...trigger, filters })} />
        </div>
      ) : null}
      {problem && trigger.provider && <p className="form-error">{problem}</p>}
    </li>
  );
}

// ---------------------------------------------------------------- settings

interface Draft {
  name: string;
  displayName: string;
  agent: string;
  triggers: TriggerDraft[];
  prompt: string;
}

function initialDraft(data: YamlMap | undefined, body: string, presetAgent: string): Draft {
  const triggers = Array.isArray(data?.triggers) ? data.triggers.map(draftOf) : [];
  return {
    name: '',
    displayName: typeof data?.displayName === 'string' ? data.displayName : '',
    agent: typeof data?.agent === 'string' ? data.agent : presetAgent,
    triggers,
    prompt: body,
  };
}

/** The running automation as frontmatter-shaped data, for showing it when the file itself cannot be used. */
function viewData(a: AutomationView): YamlMap {
  return {
    ...(a.display_name ? { displayName: a.display_name } : {}),
    agent: a.agent,
    triggers: (a.triggers ?? []).map((t) => ({
      provider: t.provider,
      event: t.event,
      ...(t.filter && Object.keys(t.filter).length > 0 ? { filter: t.filter as YamlMap } : {}),
      ...(t.schedule ? { schedule: { ...(t.schedule.name ? { name: t.schedule.name } : {}), cron: t.schedule.cron } } : {}),
    })),
  };
}

/** A comparable snapshot: ids are per mount and say nothing about content. */
function fingerprint(d: Draft): string {
  return JSON.stringify({ ...d, triggers: d.triggers.map((t) => ({ ...t, id: 0, filters: t.filters.map((f) => ({ key: f.key, text: f.text })) })) });
}

function SettingsForm({
  factory,
  definition,
  automation,
  file,
  presetAgent,
  integrations,
  readOnly,
  onSaved,
  onDeleted,
}: {
  factory: Factory;
  definition: FactoryDefinitionView;
  /** Absent when creating. */
  automation: AutomationView | undefined;
  file: DefinitionFile | undefined;
  presetAgent: string;
  integrations: IntegrationsStatus | undefined;
  readOnly: boolean;
  onSaved: (name: string, file: DefinitionFile, view: FactoryDefinitionView) => void;
  onDeleted: (view: FactoryDefinitionView) => void;
}) {
  const creating = !automation;
  const doc = file ? readDoc(file.content) : undefined;
  // What the form may rewrite. Without it (a GitHub-managed definition, or YAML this form does not rewrite) the running values are shown read-only.
  const parsed = creating ? {} : doc?.data;
  const data = parsed ?? (automation ? viewData(automation) : {});
  const webhooks = definition.webhooks.map((w) => w.name);
  const [was] = useState(() => {
    const d = initialDraft(data, doc?.body ?? automation?.prompt ?? '', presetAgent);
    return creating && d.triggers.length === 0 ? { ...d, triggers: [newTrigger('schedule', webhooks)] } : d;
  });
  const [now, setNow] = useState(was);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setNow((d) => ({ ...d, [key]: value }));
  const editable = !readOnly && parsed !== undefined;
  const dirty = fingerprint(now) !== fingerprint(was);

  const taken = definition.automations.map((a) => a.name);
  const nameError = creating ? nameProblem(now.name, taken) : undefined;
  const triggerError = now.triggers.length === 0 ? 'An automation needs at least one trigger.' : now.triggers.map(triggerProblem).find(Boolean);
  const foreman = definition.agents.find((a) => a.x_wf.agent_type === 'FOREMAN')?.name;
  const name = creating ? now.name : automation.name;
  const path = creating ? `automations/${now.name}/automation.md` : automation.file;

  const save = useAction(async () => {
    const changes: YamlMap = { ...(parsed ?? {}) };
    if (now.displayName.trim()) changes.displayName = now.displayName.trim();
    else delete changes.displayName;
    if (now.agent) changes.agent = now.agent;
    else delete changes.agent;
    changes.triggers = now.triggers.map(triggerYaml);
    // Triggers read best after the settings they belong with.
    const { triggers, ...rest } = changes;
    const next = { path, content: writeDoc({ ...rest, triggers: triggers as Yaml }, now.prompt) };
    const view = await api.saveFiles(factory.uid, [next], [], creating ? `Add automation ${name}` : `Edit automation ${name}`);
    onSaved(name, next, view);
    return view;
  });
  const remove = useAction(async () => {
    const view = await api.saveFiles(factory.uid, [], [path], `Delete automation ${name}`);
    onDeleted(view);
    return view;
  });

  const ready = editable && (creating ? now.name !== '' && !nameError : dirty) && !triggerError;
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (ready && !save.busy) void save.run();
  };

  return (
    <form className="form" onSubmit={onSubmit}>
      {!readOnly && !creating && doc && parsed === undefined && (
        <div className="banner banner--warn" role="note">
          <Icon name="warning" size={14} />
          <span>
            This file’s frontmatter uses YAML the form cannot rewrite safely ({doc.problem}). Edit it in <Link to={definitionLink(factory.uid, path)}>Definition</Link>.
          </span>
        </div>
      )}
      {editable && doc?.hasComments && <p className="muted">Comments in this file’s frontmatter are not kept when the form saves it.</p>}

      <div className="form__row">
        {creating ? (
          <label className="field">
            <span className="field__label">Name</span>
            <input className="input input--mono" autoFocus required spellCheck={false} disabled={!editable} aria-invalid={!!nameError || undefined} value={now.name} onChange={(e) => set('name', e.target.value.trim())} placeholder="nightly-triage" />
            <span className="field__hint">{nameError ? <span className="form-error">{nameError}</span> : <>Saved as <code>automations/{now.name || '<name>'}/automation.md</code>.</>}</span>
          </label>
        ) : (
          <label className="field">
            <span className="field__label">
              Display name <span className="field__optional">optional</span>
            </span>
            <input className="input" disabled={!editable} value={now.displayName} onChange={(e) => set('displayName', e.target.value)} placeholder={automation.name} />
          </label>
        )}
        <label className="field">
          <span className="field__label">Agent</span>
          <select className="input" disabled={!editable} value={now.agent} onChange={(e) => set('agent', e.target.value)}>
            <option value="">{foreman ? `The foreman (${foreman})` : 'The foreman'}</option>
            {[...new Set([...definition.agents.map((a) => a.name), ...(now.agent ? [now.agent] : [])])].map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
          <span className="field__hint">The agent each fire starts.</span>
        </label>
      </div>
      {creating && (
        <label className="field">
          <span className="field__label">
            Display name <span className="field__optional">optional</span>
          </span>
          <input className="input" disabled={!editable} value={now.displayName} onChange={(e) => set('displayName', e.target.value)} placeholder="Nightly triage" />
        </label>
      )}

      <div>
        <div className="field__label trigger-list__label">Triggers</div>
        <ul className="trigger-edit-list">
          {now.triggers.map((t, i) => (
            <TriggerEditor
              key={t.id}
              trigger={t}
              index={i}
              disabled={!editable}
              integrations={integrations}
              factory={factory}
              webhooks={webhooks}
              removable={now.triggers.length > 1}
              onChange={(next) => set('triggers', now.triggers.map((x) => (x.id === t.id ? next : x)))}
              onRemove={() => set('triggers', now.triggers.filter((x) => x.id !== t.id))}
            />
          ))}
        </ul>
        {editable && (
          <Menu
            label={
              <>
                <Icon name="plus" size={14} /> Add trigger
              </>
            }
            items={PROVIDERS.map((p) => {
              const ok = providerConnected(p.id, integrations, factory.uid);
              return { id: p.id, label: p.label, note: p.unavailable || ok === false ? 'not connected' : undefined, disabled: p.unavailable };
            })}
            onPick={(provider) => set('triggers', [...now.triggers, newTrigger(provider, webhooks)])}
          />
        )}
      </div>

      <label className="field">
        <span className="field__label">
          Prompt <span className="field__optional">what the agent is told on each fire; the event is attached</span>
        </span>
        <textarea className="input input--mono" rows={8} spellCheck={false} disabled={!editable} value={now.prompt} onChange={(e) => set('prompt', e.target.value)} placeholder="Triage the issue that was just labeled and report what you find." />
      </label>

      {triggerError && editable && now.triggers.length === 0 && <p className="form-error">{triggerError}</p>}
      <ApiProblems error={save.error} factoryUid={factory.uid} />
      <ApiProblems error={remove.error} factoryUid={factory.uid} />
      {editable && (
        <div className="form__actions">
          <button type="submit" className="btn btn--sm btn--primary" disabled={!ready || save.busy}>
            {save.busy ? 'Saving…' : creating ? 'Create automation' : 'Save automation'}
          </button>
          {!creating && dirty && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => setNow(was)}>
              Discard changes
            </button>
          )}
          {!creating && dirty && <span className="muted">Unsaved changes</span>}
          <span className="def-card__spacer" />
          {!creating && (
            <ConfirmButton confirmLabel={`Confirm: delete ${name}`} busy={remove.busy} onConfirm={() => void remove.run()}>
              <Icon name="trash" size={14} /> {remove.busy ? 'Deleting…' : 'Delete automation'}
            </ConfirmButton>
          )}
        </div>
      )}
    </form>
  );
}

// ---------------------------------------------------------------- runs

function RunsTab({ fires, loading, error }: { fires: AutomationFire[] | undefined; loading: boolean; error: ReturnType<typeof useAction>['error'] }) {
  if (fires === undefined) return error ? <FormError error={error} /> : loading ? <Loading label="Loading runs" /> : null;
  if (fires.length === 0) {
    return (
      <EmptyState compact title="This automation has not fired yet">
        Each fire is listed here with the run it started. Use Run now to try it, or wait for its trigger. The list holds this automation’s 100 most recent fires.
      </EmptyState>
    );
  }
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">When</th>
            <th scope="col">Trigger</th>
            <th scope="col">What happened</th>
            <th scope="col">Run</th>
            <th scope="col">Task</th>
          </tr>
        </thead>
        <tbody>
          {fires.map((f) => (
            <tr key={f.id}>
              <td>
                <TimeAgo ts={f.ts} />
              </td>
              <td>
                <code>
                  {f.provider} · {f.event}
                </code>
              </td>
              <td>
                {f.summary || <span className="muted">—</span>} {f.continued && <span className="type-tag">continued</span>}
              </td>
              <td>
                {f.run_id ? (
                  <Link to={`/runs/${encodeURIComponent(f.run_id)}`} title={f.run_id}>
                    <code>{shortId(f.run_id)}</code>
                  </Link>
                ) : (
                  <span className="muted">No run</span>
                )}
              </td>
              <td>{f.task_uid ? <Link to={`/tasks/${encodeURIComponent(f.task_uid)}`}>Open</Link> : <span className="muted">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- the editor

export function AutomationEditor({
  factory,
  definition,
  automation,
  file,
  filesLoading,
  filesError,
  fires,
  firesLoading,
  firesError,
  integrations,
  presetAgent,
  readOnly,
  onClose,
  onSaved,
  onDeleted,
  onFired,
  toggle,
}: {
  factory: Factory;
  definition: FactoryDefinitionView;
  /** Absent when creating a new automation. */
  automation: AutomationView | undefined;
  file: DefinitionFile | undefined;
  filesLoading: boolean;
  filesError: ReturnType<typeof useAction>['error'];
  /** This automation's fires, newest first. */
  fires: AutomationFire[] | undefined;
  firesLoading: boolean;
  firesError: ReturnType<typeof useAction>['error'];
  integrations: IntegrationsStatus | undefined;
  presetAgent: string;
  readOnly: boolean;
  onClose: () => void;
  onSaved: (name: string, file: DefinitionFile, view: FactoryDefinitionView) => void;
  onDeleted: (view: FactoryDefinitionView) => void;
  onFired: () => void;
  /** The pause / resume control for this automation (shared with the list). */
  toggle: ReactNode;
}) {
  const [params, update] = useUrlState();
  const tabs: TabDef<TabId>[] = [
    { id: 'settings', label: 'Settings' },
    { id: 'runs', label: 'Runs', count: fires?.length },
  ];
  const tab = automation ? (tabs.find((t) => t.id === params.get('view'))?.id ?? 'settings') : 'settings';
  const runNow = useAction(() => api.runAutomation(factory.uid, automation?.name ?? ''));

  return (
    <>
      <div className="editor-head">
        <button type="button" className="btn btn--sm btn--ghost" onClick={onClose}>
          <Icon name="chevronRight" size={12} className="icon--flip" /> All automations
        </button>
        <h2 className="editor-head__title">{automation ? automation.display_name || automation.name : 'New automation'}</h2>
        {automation && automation.display_name && automation.display_name !== automation.name && <code>{automation.name}</code>}
        {automation && (automation.enabled ? <Pill tone="ok">Enabled</Pill> : <Pill tone="muted">Paused</Pill>)}
        <span className="def-card__spacer" />
        {automation && (
          <>
            <button
              type="button"
              className="btn btn--sm"
              disabled={runNow.busy}
              title="Fire this automation once, now, whatever its triggers say"
              onClick={async () => {
                if (await runNow.run()) {
                  onFired();
                  update({ view: 'runs' });
                }
              }}
            >
              <Icon name="play" size={14} /> {runNow.busy ? 'Starting…' : 'Run now'}
            </button>
            {toggle}
          </>
        )}
      </div>
      <FormError error={runNow.error} />
      {automation && <Tabs tabs={tabs} value={tab} onChange={(t) => update({ view: t === 'settings' ? null : t })} label="Automation sections" />}
      <div role="tabpanel" className="tab-panel">
        {tab === 'runs' ? (
          <Section title="Runs" count={fires?.length} flush={!!fires && fires.length > 0}>
            <RunsTab fires={fires} loading={firesLoading} error={firesError} />
          </Section>
        ) : (
          <Section title={automation ? 'Settings' : 'New automation'}>
            {automation && !file && !readOnly ? (
              filesError ? (
                <FormError error={filesError} />
              ) : filesLoading ? (
                <Loading label="Loading the automation’s file" />
              ) : (
                <EmptyState compact title="The automation’s file was not found">
                  <code>{automation.file}</code> is not among the definition’s files.
                </EmptyState>
              )
            ) : (
              <SettingsForm
                key={`${automation?.name ?? 'new'}:${file?.content ?? ''}`}
                factory={factory}
                definition={definition}
                automation={automation}
                file={file}
                presetAgent={presetAgent}
                integrations={integrations}
                readOnly={readOnly}
                onSaved={onSaved}
                onDeleted={onDeleted}
              />
            )}
          </Section>
        )}
      </div>
    </>
  );
}
