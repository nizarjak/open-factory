/** A factory's agents: list on the left; the selected agent's prompt, automations and settings on the right. */
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { AgentResponse, AutomationView, DefinitionFile, Factory, FactoryDefinitionView, RouterView } from '../types';
import { api, type AgentTemplate } from '../api/api';
import { Composer } from '../components/Composer';
import { ApiProblems, definitionLink } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { ManagedInGitHubNotice } from '../components/ManagedNotice';
import { Menu } from '../components/Menu';
import { ModelPicker } from '../components/ModelPicker';
import { AgentTypeTag } from '../components/RunsTree';
import { Pill } from '../components/StatePill';
import { EmptyState, ErrorState, Fact, Facts, FormError, Loading, Page, PageHeader, Section, TagList, Tabs, type TabDef } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { fileAt, nameProblem, useDefinitionFiles } from '../hooks/useDefinitionFiles';
import { useModels, useServerInfo } from '../hooks/useServerInfo';
import { useUrlState } from '../hooks/useUrlState';
import { isMap, readDoc, writeDoc, type FrontmatterDoc, type Yaml, type YamlMap } from '../lib/frontmatter';
import { describeCron, providerLabel } from '../lib/triggers';
import { isManagedInGitHub } from '../state/factories';
import { useDefinition, useDefinitionControls, useFactory } from './FactoryLayout';

type TabId = 'prompt' | 'automations' | 'settings';

/** Foreman first, then by name. */
function sortAgents(agents: readonly AgentResponse[]): AgentResponse[] {
  return agents.slice().sort((a, b) => {
    const fa = a.x_wf.agent_type === 'FOREMAN' ? 0 : 1;
    const fb = b.x_wf.agent_type === 'FOREMAN' ? 0 : 1;
    return fa - fb || a.name.localeCompare(b.name);
  });
}

/** Shows the value as written and, when the server will run something else, what it resolves to. */
function Resolved({ defined, resolved }: { defined: string; resolved: string }) {
  if (!defined && !resolved) return <span className="muted">—</span>;
  if (!resolved || defined === resolved) return <code>{defined || resolved}</code>;
  return (
    <span className="resolved">
      <code>{defined || 'inherited'}</code>
      <span className="muted">runs as</span>
      <code>{resolved}</code>
    </span>
  );
}

/** `data` with some keys replaced (in place) or removed (`undefined`); new keys go to the end. */
function withKeys(data: YamlMap, changes: Record<string, Yaml | undefined>): YamlMap {
  const out: YamlMap = {};
  for (const [k, v] of Object.entries(data)) {
    if (!(k in changes)) out[k] = v;
    else if (changes[k] !== undefined) out[k] = changes[k] as Yaml;
  }
  for (const [k, v] of Object.entries(changes)) if (!(k in data) && v !== undefined) out[k] = v;
  return out;
}

const str = (v: Yaml | undefined): string => (typeof v === 'string' ? v : '');

// ---------------------------------------------------------------- prompt

function PromptTab({ agent, doc, readOnly, factoryUid, save }: { agent: AgentResponse; doc: FrontmatterDoc | undefined; readOnly: boolean; factoryUid: string; save: SaveAgent }) {
  const original = doc?.body ?? agent.prompt ?? '';
  const [text, setText] = useState(original);
  const dirty = text.trim() !== original.trim();
  // The body can be rewritten without understanding the frontmatter: it is kept as it is.
  const canEdit = !readOnly && doc !== undefined;

  return (
    <div className="form">
      <div className="detail__bar">
        <span className="muted">{readOnly ? 'Instructions are read-only here.' : 'The agent’s instructions: the Markdown body of its file.'}</span>
        <Link to={definitionLink(factoryUid, agent.x_wf.file)} className="btn btn--sm btn--ghost">
          <Icon name="file" size={14} /> {readOnly ? 'View in Definition' : 'Open in Definition'}
        </Link>
      </div>
      <label className="field">
        <span className="sr-only">Instructions of {agent.name}</span>
        <textarea className="input input--mono prompt-editor" spellCheck={false} readOnly={!canEdit} value={text} onChange={(e) => setText(e.target.value)} placeholder="Describe what the agent does, what it must report back, and what it must never do." />
      </label>
      {text.trim() === '' && <p className="form-error">An agent needs instructions: the server refuses an empty body.</p>}
      <ApiProblems error={save.action.error} factoryUid={factoryUid} />
      {canEdit && (
        <div className="form__actions">
          <button
            type="button"
            className="btn btn--sm btn--primary"
            disabled={!dirty || text.trim() === '' || save.action.busy}
            onClick={() => doc && void save.run(`---\n${doc.raw.trim()}\n---\n${text.trim()}\n`.replace(/^---\n\n---\n/, ''), `Edit ${agent.name} prompt`)}
          >
            {save.action.busy ? 'Saving…' : 'Save prompt'}
          </button>
          {dirty && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => setText(original)}>
              Discard changes
            </button>
          )}
          {dirty && <span className="muted">Unsaved changes</span>}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- automations

function triggerSummary(a: AutomationView): string {
  const triggers = a.triggers ?? [];
  if (triggers.length === 0) return 'No triggers';
  return triggers.map((t) => (t.schedule ? describeCron(t.schedule.cron) : `${providerLabel(t.provider)} · ${t.event}`)).join('; ');
}

function AutomationsTab({ agent, automations, factoryUid }: { agent: AgentResponse; automations: readonly AutomationView[]; factoryUid: string }) {
  const mine = automations.filter((a) => a.agent === agent.name);
  const base = `/f/${encodeURIComponent(factoryUid)}/automations`;
  if (mine.length === 0) {
    return (
      <EmptyState
        compact
        title="No automation starts this agent"
        action={
          <Link to={`${base}?automation=new&agent=${encodeURIComponent(agent.name)}`} className="btn btn--sm">
            <Icon name="plus" size={14} /> New automation
          </Link>
        }
      >
        {agent.x_wf.agent_type === 'FOREMAN' ? 'Requests reach it directly; automations can start it on a schedule or an event.' : 'It runs when the foreman dispatches it, or when you start a chat with it.'}
      </EmptyState>
    );
  }
  return (
    <>
      <ul className="link-rows">
        {mine.map((a) => (
          <li key={a.name}>
            <Link to={`${base}?automation=${encodeURIComponent(a.name)}`} className="link-row">
              <span className="link-row__main">
                <strong>{a.display_name || a.name}</strong>
                <span className="muted">{triggerSummary(a)}</span>
              </span>
              {a.enabled ? <Pill tone="ok">Enabled</Pill> : <Pill tone="muted">Paused</Pill>}
              <Icon name="chevronRight" size={12} />
            </Link>
          </li>
        ))}
      </ul>
      <p className="tab-foot">
        <Link to={`${base}?automation=new&agent=${encodeURIComponent(agent.name)}`} className="btn btn--sm">
          <Icon name="plus" size={14} /> New automation
        </Link>
      </p>
    </>
  );
}

// ---------------------------------------------------------------- settings

interface SettingsState {
  description: string;
  harness: string;
  model: string;
  effort: string;
  runner: string;
  secrets: string;
  mcp: string;
}

function initialSettings(data: YamlMap): SettingsState {
  const harness = isMap(data.harness) ? data.harness : {};
  // A top-level `model` selects the platform's own harness, whatever was inherited.
  const topLevelModel = str(data.model);
  return {
    description: str(data.description),
    harness: topLevelModel ? 'oz' : str(harness.type),
    model: topLevelModel || str(harness.model),
    effort: topLevelModel ? '' : str(harness.reasoningLevel),
    runner: str(data.runner),
    secrets: Array.isArray(data.secrets) ? data.secrets.map(String).join(', ') : '',
    mcp: isMap(data.mcpServers) && Object.keys(data.mcpServers).length > 0 ? JSON.stringify(data.mcpServers, null, 2) : '',
  };
}

function parseMcp(text: string): { value?: YamlMap; error?: string } {
  if (!text.trim()) return {};
  try {
    const v: unknown = JSON.parse(text);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return { error: 'MCP servers must be a JSON object keyed by server name.' };
    return { value: v as YamlMap };
  } catch (e) {
    return { error: `Not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Only the fields that were edited are rewritten; everything else in the frontmatter stays as it is. */
function applySettings(data: YamlMap, was: SettingsState, now: SettingsState): YamlMap {
  const changes: Record<string, Yaml | undefined> = {};
  if (now.description !== was.description) changes.description = now.description.trim() || undefined;
  if (now.harness !== was.harness || now.model !== was.model || now.effort !== was.effort) {
    const previous = isMap(data.harness) ? data.harness : {};
    const harness: YamlMap = {};
    if (now.harness) harness.type = now.harness;
    if (now.model) harness.model = now.model;
    if (now.effort) harness.reasoningLevel = now.effort;
    if ('auth' in previous) harness.auth = previous.auth as Yaml;
    // `model` and `harness` are mutually exclusive. Keep the short form where the file used it and it still says everything.
    const shortForm = typeof data.model === 'string' && now.model !== '' && !now.effort && (now.harness === '' || now.harness === 'oz') && !('auth' in previous);
    changes.model = shortForm ? now.model : undefined;
    changes.harness = !shortForm && Object.keys(harness).length > 0 ? harness : undefined;
  }
  if (now.runner !== was.runner) changes.runner = now.runner || undefined;
  if (now.secrets !== was.secrets) {
    const names = now.secrets.split(/[\s,]+/).filter(Boolean);
    changes.secrets = names.length > 0 ? [...new Set(names)] : undefined;
  }
  if (now.mcp !== was.mcp) changes.mcpServers = parseMcp(now.mcp).value;
  return withKeys(data, changes);
}

function Defaults({ factory, definition }: { factory: Factory; definition: FactoryDefinitionView }) {
  const d = factory.agent_defaults;
  const runner = definition.runners.find((r) => r.uid === d.default_runner_uid);
  const servers = Object.keys(d.mcp_servers ?? {});
  return (
    <details className="def-card__details defaults">
      <summary>View defaults</summary>
      <p className="muted defaults__intro">
        What an agent inherits when a setting is left empty. Defined under <code>agentDefaults</code> in{' '}
        <Link to={definitionLink(factory.uid, 'factory.yaml')}>
          <code>factory.yaml</code>
        </Link>
        .
      </p>
      <Facts>
        <Fact label="Harness">{d.harness?.type ? <code>{d.harness.type}</code> : <span className="muted">Server default</span>}</Fact>
        <Fact label="Model">{d.harness?.model_id || factory.default_model ? <code>{d.harness?.model_id ?? factory.default_model}</code> : <span className="muted">Server default</span>}</Fact>
        <Fact label="Effort">{d.harness?.reasoning_level ? <code>{d.harness.reasoning_level}</code> : <span className="muted">Harness default</span>}</Fact>
        <Fact label="Runner">{runner ? <code>{runner.name}</code> : d.default_runner_uid ? <code title="Runner uid">{d.default_runner_uid}</code> : <span className="muted">Server default</span>}</Fact>
        <Fact label="Secrets">
          <TagList items={(d.secrets ?? []).map((s) => s.name)} />
        </Fact>
        <Fact label="MCP servers">
          <TagList items={servers} />
        </Fact>
        {d.worker_host && (
          <Fact label="Worker host">
            <code>{d.worker_host}</code>
          </Fact>
        )}
      </Facts>
    </details>
  );
}

function SettingsTab({ agent, doc, readOnly, save }: { agent: AgentResponse; doc: FrontmatterDoc | undefined; readOnly: boolean; save: SaveAgent }) {
  const factory = useFactory();
  const definition = useDefinition();
  const info = useServerInfo();
  const { models } = useModels();
  const secrets = useApi('secrets', (signal) => api.secrets(signal));
  const x = agent.x_wf;

  const data = doc?.data;
  const [was] = useState(() => initialSettings(data ?? {}));
  const [now, setNow] = useState(was);
  const set = <K extends keyof SettingsState>(key: K, value: SettingsState[K]) => setNow((s) => ({ ...s, [key]: value }));
  const dirty = (Object.keys(was) as (keyof SettingsState)[]).some((k) => was[k] !== now[k]);
  const mcp = parseMcp(now.mcp);
  const editable = !readOnly && data !== undefined;
  const harnesses = info.data?.harnesses ?? [];
  const efforts = info.data?.efforts ?? [];
  const picked = new Set(now.secrets.split(/[\s,]+/).filter(Boolean));
  const known = (secrets.data ?? []).map((s) => s.name).filter((n) => !picked.has(n));

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!data || !doc || !dirty || mcp.error || save.action.busy) return;
    void save.run(writeDoc(applySettings(data, was, now), doc.body), `Edit ${agent.name} settings`);
  };

  return (
    <form className="form" onSubmit={onSubmit}>
      {!readOnly && doc && data === undefined && (
        <div className="banner banner--warn" role="note">
          <Icon name="warning" size={14} />
          <span>
            This file’s frontmatter uses YAML the form cannot rewrite safely ({doc.problem}). Edit it in <Link to={definitionLink(factory.uid, x.file)}>Definition</Link>; the values below are what is running.
          </span>
        </div>
      )}
      {editable && doc?.hasComments && <p className="muted">Comments in this file’s frontmatter are not kept when the form saves it.</p>}

      <label className="field">
        <span className="field__label">Description</span>
        <input className="input" disabled={!editable} value={editable ? now.description : (agent.description ?? '')} onChange={(e) => set('description', e.target.value)} placeholder="What this agent is for, in a sentence" />
        <span className="field__hint">Other agents read this to decide when to dispatch it.</span>
      </label>

      <div className="form__row form__row--3">
        <label className="field">
          <span className="field__label">Harness</span>
          <select className="input" disabled={!editable} value={editable ? now.harness : (agent.harness?.type ?? '')} onChange={(e) => set('harness', e.target.value)}>
            <option value="">Inherit from defaults</option>
            {[...new Set([...harnesses, ...(now.harness ? [now.harness] : [])])].map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
          <span className="field__hint">
            Runs as <code>{x.resolved_harness || '—'}</code>
          </span>
        </label>
        <div className="field">
          <span className="field__label">Model</span>
          {editable ? (
            <ModelPicker value={now.model} onChange={(m) => set('model', m)} models={models} routers={definition.routers} label="Model" emptyLabel="Inherit from defaults" />
          ) : (
            <span>
              <Resolved defined={agent.base_model ?? agent.harness?.model_id ?? ''} resolved={x.resolved_model} />
            </span>
          )}
          {editable && (
            <span className="field__hint">
              Runs as <code>{x.resolved_model || '—'}</code>
            </span>
          )}
        </div>
        <label className="field">
          <span className="field__label">Effort</span>
          <select className="input" disabled={!editable} value={editable ? now.effort : (x.effort ?? '')} onChange={(e) => set('effort', e.target.value)}>
            <option value="">Inherit from defaults</option>
            {[...new Set([...efforts, ...(now.effort ? [now.effort] : [])])].map((ef) => (
              <option key={ef} value={ef}>
                {ef}
              </option>
            ))}
          </select>
          <span className="field__hint">Reasoning level, where the harness supports one.</span>
        </label>
      </div>

      <label className="field">
        <span className="field__label">Runner</span>
        <select className="input" disabled={!editable} value={editable ? now.runner : (x.runner ?? '')} onChange={(e) => set('runner', e.target.value)}>
          <option value="">Inherit from defaults</option>
          {[...new Set([...definition.runners.map((r) => r.name), ...(now.runner ? [now.runner] : [])])].map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
        <span className="field__hint">
          The environment the agent works in. Runners are defined under <code>runners/</code>; see <Link to={`/f/${encodeURIComponent(factory.uid)}/settings`}>Settings</Link>.
        </span>
      </label>

      <label className="field">
        <span className="field__label">Secrets</span>
        <input
          className="input input--mono"
          disabled={!editable}
          spellCheck={false}
          value={editable ? now.secrets : (agent.secrets ?? []).map((s) => s.name).join(', ')}
          onChange={(e) => set('secrets', e.target.value)}
          placeholder="Inherit from defaults"
        />
        <span className="field__hint">
          Names of team <Link to="/secrets">secrets</Link> this agent may read, separated by commas. They replace the default list; the factory’s own secrets always apply.
        </span>
      </label>
      {editable && known.length > 0 && (
        <div className="suggest" role="group" aria-label="Add a secret">
          <span className="muted">Add:</span>
          {known.slice(0, 12).map((n) => (
            <button key={n} type="button" className="chip chip--sm" onClick={() => set('secrets', [...picked, n].join(', '))}>
              <code>{n}</code>
            </button>
          ))}
        </div>
      )}

      <label className="field">
        <span className="field__label">
          MCP servers <span className="field__optional">JSON object keyed by server name</span>
        </span>
        <textarea
          className="input input--mono"
          rows={now.mcp ? Math.min(14, now.mcp.split('\n').length + 1) : 3}
          spellCheck={false}
          disabled={!editable}
          aria-invalid={!!mcp.error || undefined}
          value={editable ? now.mcp : Object.keys(agent.mcp_servers ?? {}).length ? JSON.stringify(agent.mcp_servers, null, 2) : ''}
          onChange={(e) => set('mcp', e.target.value)}
          placeholder={'Inherit from defaults. Example:\n{ "linear": { "url": "https://mcp.linear.app/sse" } }'}
        />
        <span className="field__hint">
          Each server sets exactly one of <code>url</code> (with optional <code>headers</code>), <code>command</code> (with <code>args</code>, <code>env</code>) or <code>warpId</code>.
        </span>
        {mcp.error && <span className="form-error">{mcp.error}</span>}
      </label>

      <Facts>
        <Fact label="Skills">
          <TagList items={agent.skills} />
        </Fact>
        <Fact label="Spawnable by">
          <TagList items={x.spawnable_by} empty={x.agent_type === 'FOREMAN' ? 'Started by requests and automations' : 'The foreman'} />
        </Fact>
        <Fact label="File">
          <Link to={definitionLink(factory.uid, x.file)}>
            <code>{x.file}</code>
          </Link>
        </Fact>
      </Facts>

      <ApiProblems error={save.action.error} factoryUid={factory.uid} />
      {editable && (
        <div className="form__actions">
          <button type="submit" className="btn btn--sm btn--primary" disabled={!dirty || !!mcp.error || save.action.busy}>
            {save.action.busy ? 'Saving…' : 'Save settings'}
          </button>
          {dirty && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => setNow(was)}>
              Discard changes
            </button>
          )}
          {dirty && <span className="muted">Unsaved changes</span>}
        </div>
      )}

      <Defaults factory={factory} definition={definition} />
    </form>
  );
}

// ---------------------------------------------------------------- detail

interface SaveAgent {
  run: (content: string, message: string) => Promise<unknown>;
  action: { busy: boolean; error: ReturnType<typeof useAction>['error'] };
}

function NewChat({ agent, factoryUid, onClose }: { agent: AgentResponse; factoryUid: string; onClose: () => void }) {
  const navigate = useNavigate();
  return (
    <div className="new-chat">
      <div className="detail__bar">
        <span>
          <strong>New chat with {agent.name}.</strong> <span className="muted">Starts a run with this agent directly, without going through the foreman.</span>
        </span>
        <button type="button" className="btn btn--sm btn--ghost btn--icon" aria-label="Close" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <Composer
        label={`Message to ${agent.name}`}
        placeholder={`What should ${agent.name} do?`}
        sendLabel="Start chat"
        rows={3}
        onSend={async (message) => {
          const res = await api.createRun(factoryUid, { prompt: message, x_wf_agent: agent.name });
          navigate(`/runs/${encodeURIComponent(res.run_id)}`);
        }}
      />
    </div>
  );
}

function AgentDetail({
  agent,
  file,
  filesLoading,
  filesError,
  readOnly,
  onSaved,
}: {
  agent: AgentResponse;
  file: DefinitionFile | undefined;
  filesLoading: boolean;
  filesError: ReturnType<typeof useAction>['error'];
  readOnly: boolean;
  onSaved: (file: DefinitionFile, view: FactoryDefinitionView) => void;
}) {
  const factory = useFactory();
  const { automations } = useDefinition();
  const x = agent.x_wf;
  const [params, update] = useUrlState();
  const [chat, setChat] = useState(false);
  const mine = automations.filter((a) => a.agent === agent.name).length;
  const tabs: TabDef<TabId>[] = [
    { id: 'prompt', label: 'Prompt' },
    { id: 'automations', label: 'Automations', count: mine },
    { id: 'settings', label: 'Settings' },
  ];
  const tab = tabs.find((t) => t.id === params.get('tab'))?.id ?? 'prompt';

  const action = useAction(async (content: string, message: string) => {
    const next = { path: x.file, content };
    const view = await api.saveFiles(factory.uid, [next], [], message);
    onSaved(next, view);
    return view;
  });
  const save: SaveAgent = { run: action.run, action };
  const doc = file ? readDoc(file.content) : undefined;
  // Remount the forms when the file changes, so they start from what is saved.
  const formKey = `${agent.name}:${file?.content.length ?? 0}:${file?.content ?? ''}`;

  return (
    <div className="detail">
      <div className="detail__head detail__head--row">
        <div>
          <h2 className="detail__title">
            {agent.name} <AgentTypeTag type={x.agent_type} />
          </h2>
          {agent.description && <p className="detail__desc">{agent.description}</p>}
        </div>
        <button type="button" className="btn btn--sm" aria-expanded={chat} onClick={() => setChat((c) => !c)}>
          <Icon name="message" size={14} /> New chat
        </button>
      </div>
      {chat && <NewChat agent={agent} factoryUid={factory.uid} onClose={() => setChat(false)} />}
      <Tabs tabs={tabs} value={tab} onChange={(id) => update({ tab: id === 'prompt' ? null : id })} label="Agent sections" />
      <div role="tabpanel" className="tab-panel">
        {!readOnly && !file && tab !== 'automations' && (filesError ? <FormError error={filesError} /> : filesLoading ? <Loading label="Loading the agent’s file" /> : null)}
        {tab === 'prompt' && (readOnly || file || !filesLoading) && <PromptTab key={formKey} agent={agent} doc={doc} readOnly={readOnly} factoryUid={factory.uid} save={save} />}
        {tab === 'automations' && <AutomationsTab agent={agent} automations={automations} factoryUid={factory.uid} />}
        {tab === 'settings' && (readOnly || file || !filesLoading) && <SettingsTab key={formKey} agent={agent} doc={doc} readOnly={readOnly} save={save} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- new agent

/** The menu's labels, in Warp's order. `kind` is the template's agent type. */
const NEW_AGENT_KINDS = ['TRIAGE', 'SPEC', 'IMPLEMENT', 'REVIEW', 'VERIFY', 'CUSTOM'];

function NewAgentForm({ template, taken, factoryUid, onCreated, onCancel }: { template: AgentTemplate; taken: string[]; factoryUid: string; onCreated: (name: string, view: FactoryDefinitionView) => void; onCancel: () => void }) {
  // Suggest the template's name, or the next free one (`review-2`).
  const suggestion = (() => {
    if (!taken.includes(template.suggested_name)) return template.suggested_name;
    for (let i = 2; i < 100; i++) if (!taken.includes(`${template.suggested_name}-${i}`)) return `${template.suggested_name}-${i}`;
    return '';
  })();
  const [name, setName] = useState(suggestion);
  const problem = nameProblem(name, taken);
  const create = useAction(() => api.saveFiles(factoryUid, [{ path: `agents/${name}/agent.md`, content: template.content }], [], `Add ${template.label.toLowerCase()} agent ${name}`));

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name || problem || create.busy) return;
    const view = await create.run();
    if (view) onCreated(name, view);
  };

  return (
    <form className="panel new-item" onSubmit={(e) => void onSubmit(e)}>
      <div className="panel__head">
        <h2 className="panel__title">New {template.label.toLowerCase()} agent</h2>
        <div className="panel__actions">
          <button type="button" className="btn btn--sm btn--ghost btn--icon" aria-label="Cancel" onClick={onCancel}>
            <Icon name="x" />
          </button>
        </div>
      </div>
      <div className="panel__body form">
        <label className="field">
          <span className="field__label">Name</span>
          <input className="input input--mono new-item__name" autoFocus required spellCheck={false} aria-invalid={!!problem || undefined} value={name} onChange={(e) => setName(e.target.value.trim())} placeholder={template.suggested_name} />
          <span className="field__hint">
            {problem ? <span className="form-error">{problem}</span> : (
              <>
                The agent is saved as <code>agents/{name || '<name>'}/agent.md</code>, starting from the {template.label} template. Edit its prompt and settings afterwards.
              </>
            )}
          </span>
        </label>
        <ApiProblems error={create.error} factoryUid={factoryUid} />
        <div className="form__actions">
          <button type="submit" className="btn btn--sm btn--primary" disabled={!name || !!problem || create.busy}>
            {create.busy ? 'Creating…' : 'Create agent'}
          </button>
          <button type="button" className="btn btn--sm btn--ghost" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- model routers

const ROUTER_TYPE: Record<RouterView['type'], { label: string; hint: string }> = {
  complexity: { label: 'By complexity', hint: 'A small model rates the request easy, medium or hard, and the run gets the model for that level' },
  prompt: { label: 'By description', hint: 'A small model reads the request and picks the route whose description fits it best' },
};

/** The factory's model routers, read-only: they are edited as files under `routers/`. */
function Routers({ routers, agents, factoryUid }: { routers: readonly RouterView[]; agents: readonly AgentResponse[]; factoryUid: string }) {
  return (
    <Section title="Model routers" count={routers.length} flush={routers.length > 0} id="routers">
      {routers.length === 0 ? (
        <p className="muted routers__empty">
          No model routers. A router picks a model per request, on the run’s first turn; its name can stand wherever an agent’s model is set. Add one at <code>routers/&lt;name&gt;.yaml</code> in{' '}
          <Link to={definitionLink(factoryUid)}>Definition</Link>.
        </p>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table table--top">
              <thead>
                <tr>
                  <th scope="col">Router</th>
                  <th scope="col">Type</th>
                  <th scope="col" title="The model a run starts on, and keeps when no route fits">
                    Default
                  </th>
                  <th scope="col">Routes</th>
                  <th scope="col">Used by</th>
                </tr>
              </thead>
              <tbody>
                {routers.map((r) => {
                  const type = ROUTER_TYPE[r.type] ?? { label: r.type, hint: '' };
                  const users = agents.filter((a) => a.base_model === r.name || a.harness?.model_id === r.name);
                  return (
                    <tr key={r.uid}>
                      <td>
                        <code className="secret-name">{r.name}</code>
                        {r.display_name && r.display_name !== r.name && <div>{r.display_name}</div>}
                        <div>
                          <Link to={definitionLink(factoryUid, r.file)}>
                            <code>{r.file}</code>
                          </Link>
                        </div>
                      </td>
                      <td className="routers__nowrap" title={type.hint}>
                        {type.label}
                      </td>
                      <td className="routers__nowrap">
                        <code>{r.default}</code>
                      </td>
                      <td>
                        {(r.routes ?? []).length === 0 ? (
                          <span className="muted">None: every run stays on the default</span>
                        ) : (
                          <ul className="plain-list routers__routes">
                            {r.routes.map((route, i) => (
                              <li key={`${route.label}:${i}`}>
                                <span className="type-tag">{route.label}</span> <code>{route.model}</code>
                                {route.description && <span className="muted"> — {route.description}</span>}
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                      <td className="routers__nowrap">
                        {users.length === 0 ? (
                          <span className="muted">No agent</span>
                        ) : (
                          <span className="tag-list">
                            {users.map((a) => (
                              <Link key={a.name} to={`/f/${encodeURIComponent(factoryUid)}/agents?agent=${encodeURIComponent(a.name)}`}>
                                <code className="tag">{a.name}</code>
                              </Link>
                            ))}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="table-note routers__note">
            Read-only here: a router is a file under <code>routers/</code>. Set a router’s name as an agent’s model to use it; the run starts on the default and the router chooses on its first turn.
          </p>
        </>
      )}
    </Section>
  );
}

export function AgentsPage() {
  const factory = useFactory();
  useTitle(`Agents · ${factory.name}`);
  const [params, update] = useUrlState();
  const definition = useDefinition();
  const { setDefinition } = useDefinitionControls();
  const agents = sortAgents(definition.agents);
  const readOnly = isManagedInGitHub(factory);
  const selected = agents.find((a) => a.name === params.get('agent')) ?? agents[0];

  const files = useDefinitionFiles(factory.uid, definition.loaded_at);
  const templates = useApi(readOnly ? null : 'agent-templates', (signal) => api.agentTemplates(signal));
  const [creating, setCreating] = useState<AgentTemplate | undefined>(undefined);
  const offered = NEW_AGENT_KINDS.flatMap((kind) => (templates.data ?? []).filter((t) => t.kind === kind));

  return (
    <Page wide>
      <PageHeader
        eyebrow={factory.name}
        title="Agents"
        meta={<span className="muted">The foreman coordinates; the others are started by it for one stage of the work.</span>}
        actions={
          <Menu
            label={
              <>
                <Icon name="plus" size={14} /> New agent
              </>
            }
            className="btn btn--sm btn--primary"
            align="right"
            disabled={readOnly || templates.data === undefined}
            items={offered.map((t) => ({ id: t.kind, label: t.label }))}
            onPick={(kind) => setCreating(offered.find((t) => t.kind === kind))}
          />
        }
      />
      <ManagedInGitHubNotice factory={factory}>Agents are part of the definition, so they cannot be created or edited here.</ManagedInGitHubNotice>
      {templates.error && !readOnly && <FormError error={templates.error} />}
      {creating && (
        <NewAgentForm
          key={creating.kind}
          template={creating}
          taken={agents.map((a) => a.name)}
          factoryUid={factory.uid}
          onCancel={() => setCreating(undefined)}
          onCreated={(name, view) => {
            setCreating(undefined);
            setDefinition(view);
            update({ agent: name, tab: null }, { push: true });
          }}
        />
      )}
      {agents.length === 0 ? (
        <EmptyState
          icon="agent"
          title="This factory defines no agents"
          action={
            <Link to={definitionLink(factory.uid)} className="btn btn--sm">
              Open Definition
            </Link>
          }
        >
          Add one with New agent, or at <code>agents/&lt;name&gt;/agent.md</code>. A factory needs at least a foreman.
        </EmptyState>
      ) : (
        <div className="master-detail">
          <ul className="master" aria-label="Agents">
            {agents.map((a) => (
              <li key={a.name}>
                <button
                  type="button"
                  className={a.name === selected?.name ? 'master__item master__item--active' : 'master__item'}
                  aria-current={a.name === selected?.name ? 'true' : undefined}
                  onClick={() => update({ agent: a.name, tab: null }, { push: true })}
                >
                  <span className="master__top">
                    <span className="master__name">{a.name}</span>
                    <AgentTypeTag type={a.x_wf.agent_type} />
                  </span>
                  {a.description && <span className="master__desc">{a.description}</span>}
                  <span className="master__meta">
                    <code>{a.x_wf.resolved_harness || a.harness?.type || '—'}</code>
                    <code>{a.x_wf.resolved_model || a.base_model || '—'}</code>
                    {a.x_wf.runner && <span>runner {a.x_wf.runner}</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {selected &&
            (files.error && files.data === undefined && !readOnly ? (
              <div className="detail">
                <ErrorState error={files.error} onRetry={files.refetch} title="Could not load the definition’s files" />
              </div>
            ) : (
              <AgentDetail
                key={selected.name}
                agent={selected}
                file={fileAt(files.data, selected.x_wf.file)}
                filesLoading={files.data === undefined}
                filesError={files.data === undefined ? files.error : undefined}
                readOnly={readOnly}
                onSaved={(file, view) => {
                  // Show what was saved at once; the fresh listing follows the reloaded definition.
                  files.setData((list) => (list.some((f) => f.path === file.path) ? list.map((f) => (f.path === file.path ? file : f)) : [...list, file]));
                  setDefinition(view);
                }}
              />
            ))}
        </div>
      )}
      <Routers routers={definition.routers} agents={agents} factoryUid={factory.uid} />
    </Page>
  );
}
