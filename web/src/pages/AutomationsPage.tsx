/** Automations (what starts runs without a human) and the custom webhooks that feed them. */
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { AutomationFire, AutomationView, FactoryView, TriggerView, WebhookDelivery, WebhookView } from '../types';
import { api, type SimulateEventRequest } from '../api/api';
import { definitionLink } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { DeliveryPill, Pill } from '../components/StatePill';
import { Async, CopyButton, EmptyState, FormError, JsonBlock, Loading, Page, PageHeader, Section, Tabs, TimeAgo, type TabDef } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { parseTime, shortId } from '../lib/format';
import { useLiveEvent } from '../live/hooks';
import { useFactory } from './FactoryLayout';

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
      {trigger.nextRunAt && (
        <span className="trigger__next">
          <Icon name="clock" size={12} /> next run <TimeAgo ts={trigger.nextRunAt} />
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
        {fire.workItemId && <Link to={`/work/${encodeURIComponent(fire.workItemId)}`}>work item</Link>}
        {fire.runId && (
          <Link to={`/runs/${encodeURIComponent(fire.runId)}`} title={fire.runId}>
            run <code>{shortId(fire.runId)}</code>
          </Link>
        )}
      </span>
    </li>
  );
}

function AutomationCard({ automation, factoryUid, fires }: { automation: AutomationView; factoryUid: string; fires: AutomationFire[] }) {
  const triggers = automation.triggers ?? [];
  return (
    <article className="def-card">
      <header className="def-card__head">
        <h3 className="def-card__title">{automation.displayName || automation.name}</h3>
        {automation.displayName && automation.displayName !== automation.name && <code>{automation.name}</code>}
        {automation.enabled ? <Pill tone="ok">Enabled</Pill> : <Pill tone="muted">Disabled</Pill>}
        <span className="def-card__spacer" />
        <Link to={definitionLink(factoryUid, automation.file)} className="def-card__file">
          <code>{automation.file}</code>
        </Link>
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
        <span className="def-card__label">Last fired</span>
        {fires.length === 0 ? <span className="muted">Not in recent history</span> : <TimeAgo ts={fires[0]?.ts} />}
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

function TestEventForm({ factory, onFired }: { factory: FactoryView; onFired: () => void }) {
  const triggers = factory.automations.flatMap((a) => a.triggers ?? []);
  const providers = [...new Set(triggers.map((t) => t.provider).filter(Boolean))];
  const [provider, setProvider] = useState(providers[0] ?? 'github');
  const events = [...new Set(triggers.filter((t) => t.provider === provider).map((t) => t.event).filter(Boolean))];
  const [event, setEvent] = useState(triggers.find((t) => t.provider === (providers[0] ?? 'github'))?.event ?? '');
  const [attrs, setAttrs] = useState('');
  const [payload, setPayload] = useState('');
  const [parseError, setParseError] = useState('');
  const [result, setResult] = useState<AutomationFire[] | undefined>(undefined);
  const send = useAction((body: SimulateEventRequest) => api.simulateEvent(factory.uid, body));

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
  const runs = delivery.startedRuns ?? [];
  return (
    <li className="delivery">
      <details>
        <summary className="delivery__summary">
          <Icon name="chevronRight" size={12} className="tl__caret" />
          <DeliveryPill status={delivery.status} />
          <TimeAgo ts={delivery.ts} />
          {delivery.reason && <span className="delivery__reason">{delivery.reason}</span>}
          {delivery.deliveryId && <code title="Delivery id">{delivery.deliveryId}</code>}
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
    webhook.authMode === 'signature'
      ? `Signed payload${webhook.signatureScheme ? ` (${webhook.signatureScheme})` : ''}`
      : webhook.authMode === 'url_token'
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
      {webhook.authMode === 'url_token' && (
        <div className="def-card__row">
          <span className="def-card__label" />
          <span className="muted">The secret token is part of the real URL and is not shown here.</span>
        </div>
      )}
      <div className="def-card__row">
        <span className="def-card__label">Auth</span>
        <span>{auth}</span>
        <code>{webhook.authMode}</code>
      </div>
      <div className="def-card__row">
        <span className="def-card__label">Secret</span>
        <code>{webhook.secretName || '—'}</code>
        {webhook.secretConfigured ? (
          <Pill tone="ok">Configured</Pill>
        ) : (
          <Pill tone="fail" title="Deliveries are rejected until this secret is set on the server">
            Not configured
          </Pill>
        )}
      </div>
      {webhook.deliveryIdHeader && (
        <div className="def-card__row">
          <span className="def-card__label">Dedup header</span>
          <code>{webhook.deliveryIdHeader}</code>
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
  useTitle(`Automations · ${factory.name}`);
  const [params, update] = useUrlState();
  const tabs: TabDef<TabId>[] = [
    { id: 'automations', label: 'Automations', count: factory.automations.length },
    { id: 'webhooks', label: 'Webhooks', count: factory.webhooks.length },
  ];
  const tab = tabs.find((t) => t.id === params.get('tab'))?.id ?? 'automations';

  const fires = useApi(`fires:${factory.uid}`, async (signal) => ((await api.automationFires(factory.uid, signal)).fires ?? []).sort(byNewest));
  const deliveries = useApi(tab === 'webhooks' ? `deliveries:${factory.uid}` : null, async (signal) =>
    ((await api.webhookDeliveries(factory.uid, undefined, signal)).deliveries ?? []).sort(byNewest),
  );
  // There is no live event for fires or deliveries; new runs are the best hint that one happened.
  const refetchSoon = useDebouncedCallback(() => {
    fires.refetch();
    deliveries.refetch();
  }, 1500);
  useLiveEvent((event) => {
    if (event.type === 'run' && event.run.factoryUid === factory.uid && event.run.source?.kind === 'automation') refetchSoon();
  });

  return (
    <Page>
      <PageHeader
        eyebrow={factory.name}
        title="Automations"
        meta={<span className="muted">Schedules, GitHub events and custom webhooks that start runs without anyone asking.</span>}
      />
      <Tabs tabs={tabs} value={tab} onChange={(id) => update({ tab: id === 'automations' ? null : id })} label="Automation sections" />
      <div role="tabpanel" className="tab-panel">
        {tab === 'automations' ? (
          <>
            {factory.automations.length === 0 ? (
              <EmptyState
                icon="bolt"
                title="No automations defined"
                action={
                  <Link to={definitionLink(factory.uid)} className="btn btn--sm">
                    Open Definition
                  </Link>
                }
              >
                Create <code>automations/&lt;name&gt;/automation.md</code> with a trigger and a prompt to start runs from a schedule or an event.
              </EmptyState>
            ) : (
              <div className="def-cards">
                {factory.automations.map((a) => (
                  <AutomationCard key={a.name} automation={a} factoryUid={factory.uid} fires={(fires.data ?? []).filter((f) => f.automation === a.name)} />
                ))}
              </div>
            )}

            <Section title="Send test event">
              <TestEventForm factory={factory} onFired={fires.refetch} />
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
        ) : factory.webhooks.length === 0 ? (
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
              {factory.webhooks.map((w) => (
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
    </Page>
  );
}
