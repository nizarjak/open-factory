/** Automations (what starts runs without a human) and the custom webhooks that feed them. */
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { AutomationFire, AutomationView, DefinitionFile, FactoryDefinitionView, TriggerView, WebhookDelivery, WebhookView } from '../types';
import { api, type SimulateEventRequest } from '../api/api';
import { ApiProblems, definitionLink } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { ManagedInGitHubNotice } from '../components/ManagedNotice';
import { DeliveryPill, Pill } from '../components/StatePill';
import { Async, CopyButton, EmptyState, FormError, JsonBlock, Loading, Page, PageHeader, Section, Tabs, TimeAgo, type TabDef } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { fileAt, useDefinitionFiles } from '../hooks/useDefinitionFiles';
import { useUrlState } from '../hooks/useUrlState';
import { parseTime, plural, shortId } from '../lib/format';
import { joinFrontmatter, splitFrontmatter } from '../lib/frontmatter';
import { describeCron } from '../lib/triggers';
import { useLiveEvent } from '../live/hooks';
import { isManagedInGitHub } from '../state/factories';
import { AutomationEditor } from './automations/AutomationEditor';
import { useDefinition, useDefinitionControls, useFactory } from './FactoryLayout';

type TabId = 'automations' | 'webhooks';

function filterValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(filterValue).join(', ');
  if (value !== null && typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** `github · issue_labeled · repos: acme/api · labels: factory-ready` */
function triggerParts(trigger: TriggerView): string[] {
  const parts = [trigger.provider, trigger.event].filter(Boolean);
  if (trigger.schedule) {
    parts.push(`cron: ${trigger.schedule.cron}`);
    if (trigger.schedule.name) parts.push(trigger.schedule.name);
  }
  for (const [key, value] of Object.entries(trigger.filter ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${key}: ${filterValue(value)}`);
  }
  return parts;
}

function Trigger({ trigger }: { trigger: TriggerView }) {
  return (
    <li className="trigger">
      <code className="trigger__text">{triggerParts(trigger).join(' · ')}</code>
      {trigger.schedule && <span className="muted">{describeCron(trigger.schedule.cron)}</span>}
      {trigger.next_run_at && (
        <span className="trigger__next">
          <Icon name="clock" size={12} /> next run <TimeAgo ts={trigger.next_run_at} />
        </span>
      )}
    </li>
  );
}

function FireRow({ fire }: { fire: AutomationFire }) {
  return (
    <li className="fire">
      <span className="fire__when">
        <TimeAgo ts={fire.ts} />
      </span>
      <span className="fire__main">
        <span className="fire__name">{fire.automation}</span>
        <code>
          {fire.provider} · {fire.event}
        </code>
        {fire.continued && <span className="type-tag">continued</span>}
        {fire.summary && <span className="fire__summary">{fire.summary}</span>}
      </span>
      <span className="fire__links">
        {fire.task_uid && <Link to={`/tasks/${encodeURIComponent(fire.task_uid)}`}>task</Link>}
        {fire.run_id && (
          <Link to={`/runs/${encodeURIComponent(fire.run_id)}`} title={fire.run_id}>
            run <code>{shortId(fire.run_id)}</code>
          </Link>
        )}
      </span>
    </li>
  );
}

/**
 * Pausing is `enabled: false` in the automation's frontmatter. Only that one line is touched,
 * so the rest of the file (comments included) stays exactly as written.
 */
function withEnabled(content: string, enabled: boolean): string {
  const { frontmatter, body } = splitFrontmatter(content);
  const line = `enabled: ${enabled}`;
  const next = /^enabled:.*$/m.test(frontmatter) ? frontmatter.replace(/^enabled:.*$/m, line) : `${line}\n${frontmatter}`;
  return joinFrontmatter(next, body);
}

type Saved = (file: DefinitionFile, view: FactoryDefinitionView) => void;

function PauseToggle({ automation, file, factoryUid, readOnly, onSaved }: { automation: AutomationView; file: DefinitionFile | undefined; factoryUid: string; readOnly: boolean; onSaved: Saved }) {
  const toggle = useAction(async () => {
    if (!file) return undefined;
    const next = { path: file.path, content: withEnabled(file.content, !automation.enabled) };
    const view = await api.saveFiles(factoryUid, [next], [], `${automation.enabled ? 'Pause' : 'Resume'} automation ${automation.name}`);
    onSaved(next, view);
    return view;
  });
  return (
    <>
      <button
        type="button"
        className="btn btn--sm"
        disabled={readOnly || !file || toggle.busy}
        title={readOnly ? 'This definition is managed in GitHub' : automation.enabled ? 'Stop this automation from firing (sets enabled: false)' : 'Let this automation fire again'}
        onClick={() => void toggle.run()}
      >
        <Icon name={automation.enabled ? 'pause' : 'play'} size={14} /> {toggle.busy ? 'Saving…' : automation.enabled ? 'Pause' : 'Resume'}
      </button>
      {toggle.error && <ApiProblems error={toggle.error} factoryUid={factoryUid} />}
    </>
  );
}

function AutomationCard({ automation, factoryUid, fires, toggle, onOpen }: { automation: AutomationView; factoryUid: string; fires: AutomationFire[]; toggle: ReactNode; onOpen: (view?: 'runs') => void }) {
  const triggers = automation.triggers ?? [];
  return (
    <article className={automation.enabled ? 'def-card' : 'def-card def-card--paused'}>
      <header className="def-card__head">
        <h3 className="def-card__title">
          <button type="button" className="link-btn" onClick={() => onOpen()}>
            {automation.display_name || automation.name}
          </button>
        </h3>
        {automation.display_name && automation.display_name !== automation.name && <code>{automation.name}</code>}
        {automation.enabled ? <Pill tone="ok">Enabled</Pill> : <Pill tone="muted">Paused</Pill>}
        <span className="def-card__spacer" />
        {toggle}
        <button type="button" className="btn btn--sm" onClick={() => onOpen()}>
          <Icon name="edit" size={14} /> Edit
        </button>
      </header>
      <div className="def-card__row">
        <span className="def-card__label">Starts</span>
        <Link to={`/f/${encodeURIComponent(factoryUid)}/agents?agent=${encodeURIComponent(automation.agent)}`}>
          <code>{automation.agent}</code>
        </Link>
      </div>
      <div className="def-card__row">
        <span className="def-card__label">When</span>
        {triggers.length === 0 ? (
          <span className="muted">No triggers: this automation never fires on its own.</span>
        ) : (
          <ul className="trigger-list">
            {triggers.map((t, i) => (
              <Trigger key={i} trigger={t} />
            ))}
          </ul>
        )}
      </div>
      {automation.prompt?.trim() && (
        <details className="def-card__details">
          <summary>Prompt</summary>
          <pre className="prose-block" tabIndex={0}>
            {automation.prompt}
          </pre>
        </details>
      )}
      <div className="def-card__row">
        <span className="def-card__label">Runs</span>
        {fires.length === 0 ? (
          <span className="muted">Not in recent history</span>
        ) : (
          <>
            <button type="button" className="link-btn" onClick={() => onOpen('runs')}>
              {plural(fires.length, 'recent fire')}
            </button>
            <span className="muted">
              last <TimeAgo ts={fires[0]?.ts} />
            </span>
          </>
        )}
        <span className="def-card__spacer" />
        <Link to={definitionLink(factoryUid, automation.file)} className="def-card__file">
          <code>{automation.file}</code>
        </Link>
      </div>
    </article>
  );
}

function parseJsonObject(text: string, label: string): Record<string, unknown> | undefined {
  if (!text.trim()) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new Error(`${label} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object, like {"labels": ["factory-ready"]}.`);
  }
  return value as Record<string, unknown>;
}

function TestEventForm({ factoryUid, automations, onFired }: { factoryUid: string; automations: readonly AutomationView[]; onFired: () => void }) {
  const triggers = automations.flatMap((a) => a.triggers ?? []);
  const providers = [...new Set(triggers.map((t) => t.provider).filter(Boolean))];
  const [provider, setProvider] = useState(providers[0] ?? 'github');
  const events = [...new Set(triggers.filter((t) => t.provider === provider).map((t) => t.event).filter(Boolean))];
  const [event, setEvent] = useState(triggers.find((t) => t.provider === (providers[0] ?? 'github'))?.event ?? '');
  const [attrs, setAttrs] = useState('');
  const [payload, setPayload] = useState('');
  const [parseError, setParseError] = useState('');
  const [result, setResult] = useState<AutomationFire[] | undefined>(undefined);
  const send = useAction((body: SimulateEventRequest) => api.simulateEvent(factoryUid, body));

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setParseError('');
    setResult(undefined);
    const body: SimulateEventRequest = { provider: provider.trim(), event: event.trim() };
    try {
      const a = parseJsonObject(attrs, 'Attributes');
      const p = parseJsonObject(payload, 'Payload');
      if (a) body.attrs = a;
      if (p) body.payload = p;
    } catch (err) {
      setParseError(err instanceof Error ? err.message : String(err));
      return;
    }
    const res = await send.run(body);
    if (res) {
      setResult(res.fires ?? []);
      onFired();
    }
  };

  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)}>
      <p className="form__intro">
        Simulates an incoming event so you can check which automations match. Matching automations really fire and start runs.
      </p>
      <div className="form__row">
        <label className="field">
          <span className="field__label">Provider</span>
          <input className="input input--mono" list="test-event-providers" required value={provider} onChange={(e) => setProvider(e.target.value)} placeholder="github" />
          <datalist id="test-event-providers">
            {providers.map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>
        </label>
        <label className="field">
          <span className="field__label">Event</span>
          <input className="input input--mono" list="test-event-events" required value={event} onChange={(e) => setEvent(e.target.value)} placeholder="issue_labeled" />
          <datalist id="test-event-events">
            {events.map((ev) => (
              <option key={ev} value={ev} />
            ))}
          </datalist>
        </label>
      </div>
      <div className="form__row">
        <label className="field">
          <span className="field__label">
            Attributes <span className="field__optional">JSON object, matched against trigger filters</span>
          </span>
          <textarea
            className="input input--mono"
            rows={5}
            spellCheck={false}
            value={attrs}
            onChange={(e) => setAttrs(e.target.value)}
            placeholder={'{\n  "repo": "acme/api",\n  "labels": ["factory-ready"]\n}'}
          />
        </label>
        <label className="field">
          <span className="field__label">
            Payload <span className="field__optional">JSON object, passed to the prompt</span>
          </span>
          <textarea
            className="input input--mono"
            rows={5}
            spellCheck={false}
            value={payload}
            onChange={(e) => setPayload(e.target.value)}
            placeholder={'{\n  "issue": { "number": 42, "title": "Fix login" }\n}'}
          />
        </label>
      </div>
      {parseError && (
        <p className="form-error" role="alert">
          {parseError}
        </p>
      )}
      <FormError error={send.error} />
      <div className="form__actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={send.busy || !provider.trim() || !event.trim()}>
          <Icon name="play" size={14} /> {send.busy ? 'Sending…' : 'Send test event'}
        </button>
      </div>
      {result && (
        <div className="form__result" role="status">
          {result.length === 0 ? (
            <EmptyState compact title="No automation fired">
              No enabled automation has a trigger matching <code>{provider}</code> · <code>{event}</code> with these attributes.
            </EmptyState>
          ) : (
            <>
              <div className="eyebrow">Fired {result.length === 1 ? '1 automation' : `${result.length} automations`}</div>
              <ul className="fire-list">
                {result.map((f) => (
                  <FireRow key={f.id} fire={f} />
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </form>
  );
}

function DeliveryRow({ delivery }: { delivery: WebhookDelivery }) {
  const runs = delivery.started_runs ?? [];
  return (
    <li className="delivery">
      <details>
        <summary className="delivery__summary">
          <Icon name="chevronRight" size={12} className="tl__caret" />
          <DeliveryPill status={delivery.status} />
          <TimeAgo ts={delivery.ts} />
          {delivery.reason && <span className="delivery__reason">{delivery.reason}</span>}
          {delivery.delivery_id && <code title="Delivery id">{delivery.delivery_id}</code>}
          <span className="delivery__runs">{runs.length === 0 ? 'no runs started' : `${runs.length} run${runs.length === 1 ? '' : 's'} started`}</span>
        </summary>
        <div className="delivery__body">
          {runs.length > 0 && (
            <div className="delivery__links">
              {runs.map((id) => (
                <Link key={id} to={`/runs/${encodeURIComponent(id)}`} title={id}>
                  run <code>{shortId(id)}</code>
                </Link>
              ))}
            </div>
          )}
          {delivery.body === undefined || delivery.body === null ? (
            <span className="muted">The body of this delivery was not stored.</span>
          ) : (
            <JsonBlock value={delivery.body} maxHeight={320} />
          )}
        </div>
      </details>
    </li>
  );
}

function WebhookCard({ webhook, deliveries, loading }: { webhook: WebhookView; deliveries: WebhookDelivery[]; loading: boolean }) {
  let url = webhook.path;
  try {
    url = new URL(webhook.path, window.location.origin).toString();
  } catch {
    // Keep the raw path.
  }
  const auth =
    webhook.auth_mode === 'signature'
      ? `Signed payload${webhook.signature_scheme ? ` (${webhook.signature_scheme})` : ''}`
      : webhook.auth_mode === 'url_token'
        ? 'Token in URL'
        : 'Shared token';
  return (
    <article className="def-card">
      <header className="def-card__head">
        <h3 className="def-card__title">{webhook.name}</h3>
        {webhook.enabled ? <Pill tone="ok">Enabled</Pill> : <Pill tone="muted">Disabled</Pill>}
      </header>
      <div className="def-card__row">
        <span className="def-card__label">POST to</span>
        <code className="def-card__url">{webhook.path}</code>
        <CopyButton text={url} label="Copy URL" />
      </div>
      {webhook.auth_mode === 'url_token' && (
        <div className="def-card__row">
          <span className="def-card__label" />
          <span className="muted">The secret token is part of the real URL and is not shown here.</span>
        </div>
      )}
      <div className="def-card__row">
        <span className="def-card__label">Auth</span>
        <span>{auth}</span>
        <code>{webhook.auth_mode}</code>
      </div>
      <div className="def-card__row">
        <span className="def-card__label">Secret</span>
        <code>{webhook.secret_name || '—'}</code>
        {webhook.secret_configured ? (
          <Pill tone="ok">Configured</Pill>
        ) : (
          <Pill tone="fail" title="Deliveries are rejected until this secret is set on the server">
            Not configured
          </Pill>
        )}
      </div>
      {webhook.delivery_id_header && (
        <div className="def-card__row">
          <span className="def-card__label">Dedup header</span>
          <code>{webhook.delivery_id_header}</code>
        </div>
      )}
      <div className="def-card__sub">
        <div className="eyebrow">Recent deliveries</div>
        {loading ? (
          <Loading label="Loading deliveries" />
        ) : deliveries.length === 0 ? (
          <p className="muted">Nothing delivered yet. POST a JSON body to the URL above to try it.</p>
        ) : (
          <ul className="delivery-list">
            {deliveries.slice(0, 20).map((d) => (
              <DeliveryRow key={d.id} delivery={d} />
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}

function byNewest<T extends { ts: string }>(a: T, b: T): number {
  return (parseTime(b.ts) ?? 0) - (parseTime(a.ts) ?? 0);
}

export function AutomationsPage() {
  const factory = useFactory();
  const definition = useDefinition();
  const { automations, webhooks } = definition;
  const { setDefinition } = useDefinitionControls();
  const readOnly = isManagedInGitHub(factory);
  useTitle(`Automations · ${factory.name}`);
  const [params, update] = useUrlState();
  const tabs: TabDef<TabId>[] = [
    { id: 'automations', label: 'Automations', count: automations.length },
    { id: 'webhooks', label: 'Webhooks', count: webhooks.length },
  ];
  const tab = tabs.find((t) => t.id === params.get('tab'))?.id ?? 'automations';
  // `?automation=<name>` opens one automation's editor; `new` starts one.
  const openName = tab === 'automations' ? (params.get('automation') ?? '') : '';
  const creating = openName === 'new' && !automations.some((a) => a.name === 'new');
  const opened = creating ? undefined : automations.find((a) => a.name === openName);
  const editing = creating || opened !== undefined;

  const files = useDefinitionFiles(factory.uid, definition.loaded_at);
  const integrations = useApi(editing ? 'integrations' : null, (signal) => api.integrations(signal));
  const onSaved: Saved = (file, view) => {
    // Show what was saved at once; the fresh listing follows the reloaded definition.
    files.setData((list) => (list.some((f) => f.path === file.path) ? list.map((f) => (f.path === file.path ? file : f)) : [...list, file]));
    setDefinition(view);
  };
  const toggleFor = (a: AutomationView) => <PauseToggle automation={a} file={fileAt(files.data, a.file)} factoryUid={factory.uid} readOnly={readOnly} onSaved={onSaved} />;

  const fires = useApi(`fires:${factory.uid}`, async (signal) => ((await api.automationFires(factory.uid, signal)).fires ?? []).sort(byNewest));
  // The Runs tab of one automation reads that automation's own fires: the factory-wide list above
  // holds only the 100 most recent of all automations, which a busy neighbour can fill.
  const ownFires = useApi(opened ? `fires:${factory.uid}:${opened.name}` : null, async (signal) => ((await api.automationFires(factory.uid, signal, opened?.name)).fires ?? []).sort(byNewest));
  const deliveries = useApi(tab === 'webhooks' ? `deliveries:${factory.uid}` : null, async (signal) =>
    ((await api.webhookDeliveries(factory.uid, undefined, signal)).deliveries ?? []).sort(byNewest),
  );
  // There is no live event for fires or deliveries; a new top-level run is the best hint that one happened.
  const refetchSoon = useDebouncedCallback(() => {
    fires.refetch();
    ownFires.refetch();
    deliveries.refetch();
  }, 1500);
  useLiveEvent((event) => {
    if (event.type === 'run' && event.run.factory_uid === factory.uid && !event.run.parent_run_id) refetchSoon();
  });

  return (
    <Page>
      <PageHeader
        eyebrow={factory.name}
        title="Automations"
        meta={<span className="muted">Schedules, GitHub events and custom webhooks that start runs without anyone asking.</span>}
        actions={
          !editing &&
          tab === 'automations' && (
            <button type="button" className="btn btn--sm btn--primary" disabled={readOnly} onClick={() => update({ automation: 'new', view: null }, { push: true })}>
              <Icon name="plus" size={14} /> New automation
            </button>
          )
        }
      />
      <ManagedInGitHubNotice factory={factory}>Automations are part of the definition, so they cannot be created, paused or edited here.</ManagedInGitHubNotice>
      {editing ? (
        <AutomationEditor
          key={creating ? 'new' : opened?.name}
          factory={factory}
          definition={definition}
          automation={opened}
          file={opened ? fileAt(files.data, opened.file) : undefined}
          filesLoading={files.data === undefined}
          filesError={files.data === undefined ? files.error : undefined}
          fires={opened ? ownFires.data : undefined}
          firesLoading={ownFires.loading}
          firesError={ownFires.data === undefined ? ownFires.error : undefined}
          integrations={integrations.data}
          presetAgent={creating ? (params.get('agent') ?? '') : ''}
          readOnly={readOnly}
          toggle={opened ? toggleFor(opened) : null}
          onClose={() => update({ automation: null, view: null, agent: null }, { push: true })}
          onFired={() => {
            fires.refetch();
            ownFires.refetch();
          }}
          onSaved={(name, file, view) => {
            onSaved(file, view);
            if (creating) update({ automation: name, view: null, agent: null });
          }}
          onDeleted={(view) => {
            setDefinition(view);
            update({ automation: null, view: null, agent: null });
          }}
        />
      ) : (
        <>
      <Tabs tabs={tabs} value={tab} onChange={(id) => update({ tab: id === 'automations' ? null : id })} label="Automation sections" />
      <div role="tabpanel" className="tab-panel">
        {tab === 'automations' ? (
          <>
            {automations.length === 0 ? (
              <EmptyState
                icon="bolt"
                title="No automations defined"
                action={
                  <button type="button" className="btn btn--sm" disabled={readOnly} onClick={() => update({ automation: 'new', view: null }, { push: true })}>
                    <Icon name="plus" size={14} /> New automation
                  </button>
                }
              >
                An automation starts an agent from a schedule or an event. It is saved as <code>automations/&lt;name&gt;/automation.md</code>.
              </EmptyState>
            ) : (
              <div className="def-cards">
                {automations.map((a) => (
                  <AutomationCard
                    key={a.name}
                    automation={a}
                    factoryUid={factory.uid}
                    fires={(fires.data ?? []).filter((f) => f.automation === a.name)}
                    toggle={toggleFor(a)}
                    onOpen={(view) => update({ automation: a.name, view: view ?? null }, { push: true })}
                  />
                ))}
              </div>
            )}

            <Section title="Send test event">
              <TestEventForm factoryUid={factory.uid} automations={automations} onFired={fires.refetch} />
            </Section>

            <Section title="Recent fires" count={fires.data?.length} flush>
              <Async query={fires} label="Loading fires">
                {(list) =>
                  list.length === 0 ? (
                    <EmptyState compact title="No automation has fired yet">
                      Fires are listed here when a schedule comes due or a matching event arrives. Use the test event form above to try one.
                    </EmptyState>
                  ) : (
                    <ul className="fire-list">
                      {list.slice(0, 50).map((f) => (
                        <FireRow key={f.id} fire={f} />
                      ))}
                    </ul>
                  )
                }
              </Async>
            </Section>
          </>
        ) : webhooks.length === 0 ? (
          <EmptyState
            icon="webhook"
            title="No webhooks defined"
            action={
              <Link to={definitionLink(factory.uid)} className="btn btn--sm">
                Open Definition
              </Link>
            }
          >
            Add <code>webhooks/&lt;name&gt;.yaml</code> to accept events from other systems, then reference it from an automation trigger.
          </EmptyState>
        ) : (
          <>
            {deliveries.error && (
              <div className="banner banner--error" role="alert">
                <Icon name="warning" size={14} />
                <span>Could not load recent deliveries: {deliveries.error.message}</span>
                <button type="button" className="btn btn--sm btn--ghost" onClick={deliveries.refetch}>
                  Retry
                </button>
              </div>
            )}
            <div className="def-cards">
              {webhooks.map((w) => (
                <WebhookCard
                  key={w.name}
                  webhook={w}
                  loading={deliveries.loading}
                  deliveries={(deliveries.data ?? []).filter((d) => d.webhook === w.name)}
                />
              ))}
            </div>
          </>
        )}
      </div>
        </>
      )}
    </Page>
  );
}
