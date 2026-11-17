/** What the factory is connected to: GitHub (one connection for the server), Slack (one app per factory), issue trackers. */
import { useState, type FormEvent } from 'react';
import type { Factory } from '../../types';
import { api, type GitHubIntegrationStatus, type SlackIntegrationStatus, type TrackerIntegrationStatus } from '../../api/api';
import { Icon } from '../../components/Icon';
import { Pill } from '../../components/StatePill';
import { ConfirmButton, CopyButton, ErrorState, ExternalLink, Fact, Facts, FormError, isSafeUrl, JsonBlock, Loading, Section, TagList } from '../../components/ui';
import { useAction } from '../../hooks/useAction';
import { useApi } from '../../hooks/useApi';
import { prettyJson } from '../../lib/format';

const GITHUB_MODE: Record<string, string> = { app: 'GitHub App', token: 'Access token', none: 'Not connected' };

function GitHub({ status, factory }: { status: GitHubIntegrationStatus; factory: Factory }) {
  const connected = status.mode !== 'none';
  // The server reports every factory's repositories; this page is about one factory.
  const mine = new Set(factory.repositories.filter((r) => r.code_forge === 'GITHUB').map((r) => `${r.owner}/${r.repo}`.toLowerCase()));
  const repositories = (status.repositories ?? []).filter((r) => mine.has(r.repo.toLowerCase()));
  return (
    <>
      <Facts>
        <Fact label="Connection">
          {connected ? <Pill tone="ok">{GITHUB_MODE[status.mode] ?? status.mode}</Pill> : <Pill tone="muted">Not connected</Pill>}{' '}
          {isSafeUrl(status.app_url) && <ExternalLink href={status.app_url}>App on GitHub</ExternalLink>}
        </Fact>
        <Fact label="Acts as">{status.bot_login ? <code>{status.bot_login}</code> : <span className="muted">—</span>}</Fact>
        {(status.mention_handles ?? []).length > 0 && (
          <Fact label="Answers to">
            <TagList items={(status.mention_handles ?? []).map((h) => `@${h}`)} />
          </Fact>
        )}
        <Fact label="Webhook URL">
          <code>{status.webhook_url}</code> <CopyButton text={status.webhook_url} />{' '}
          {status.webhook_secret_configured ? <Pill tone="ok">Secret configured</Pill> : <Pill tone="waiting" title="Deliveries are not verified until a webhook secret is set on the server">No secret</Pill>}
        </Fact>
        <Fact label="Repositories">
          {repositories.length === 0 ? (
            <span className="muted">This factory has no GitHub repositories.</span>
          ) : (
            <ul className="plain-list">
              {repositories.map((r) => (
                <li key={r.repo}>
                  <code>{r.repo}</code>{' '}
                  {r.accessible ? (
                    <Pill tone="ok">Reachable</Pill>
                  ) : (
                    <Pill tone="fail" title={connected ? 'The connection has no access to this repository: install the app on it, or widen the token' : 'GitHub is not connected'}>
                      Not reachable
                    </Pill>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Fact>
      </Facts>
      {isSafeUrl(status.create_app_url) && (
        <p className="integration__action">
          {/* A plain link: GitHub walks through creating the app and sends the browser back with its credentials. */}
          <a className="btn btn--sm" href={status.create_app_url} target="_blank" rel="noreferrer noopener">
            <Icon name="plus" size={14} /> Create GitHub App <Icon name="external" size={12} />
          </a>
          <span className="muted">Opens GitHub to create an app for this server (one app serves every factory), then returns here with its credentials.</span>
        </p>
      )}
    </>
  );
}

function SlackForm({ factoryUid, connected, onConnected }: { factoryUid: string; connected: boolean; onConnected: (status: SlackIntegrationStatus) => void }) {
  const [botToken, setBotToken] = useState('');
  const [signingSecret, setSigningSecret] = useState('');
  const connect = useAction(() => api.connectSlack(factoryUid, { bot_token: botToken.trim(), signing_secret: signingSecret.trim() }));
  const ready = Boolean(botToken.trim() && signingSecret.trim());

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || connect.busy) return;
    const status = await connect.run();
    if (!status) return;
    // The credentials are stored on the server; do not keep them in the page.
    setBotToken('');
    setSigningSecret('');
    onConnected(status);
  };

  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)} autoComplete="off">
      <div className="form__row">
        <label className="field">
          <span className="field__label">Bot token</span>
          <input
            className="input input--mono"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="xoxb-…"
            value={botToken}
            onChange={(e) => setBotToken(e.target.value)}
          />
          <span className="field__hint">“Bot User OAuth Token” on the app’s OAuth &amp; Permissions page, after installing it to the workspace.</span>
        </label>
        <label className="field">
          <span className="field__label">Signing secret</span>
          <input className="input input--mono" type="password" autoComplete="off" spellCheck={false} value={signingSecret} onChange={(e) => setSigningSecret(e.target.value)} />
          <span className="field__hint">On the app’s Basic Information page. Used to verify that events come from Slack.</span>
        </label>
      </div>
      <FormError error={connect.error} />
      <div className="form__actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={!ready || connect.busy}>
          {connect.busy ? 'Checking with Slack…' : connected ? 'Replace credentials' : 'Connect Slack'}
        </button>
        <span className="muted">The server checks the token with Slack before storing it.</span>
      </div>
    </form>
  );
}

function Slack({ factory }: { factory: Factory }) {
  const query = useApi(`slack:${factory.uid}`, (signal) => api.slackIntegration(factory.uid, signal));
  const disconnect = useAction(async () => {
    await api.disconnectSlack(factory.uid);
    return true;
  });

  if (query.data === undefined) return query.error ? <ErrorState error={query.error} onRetry={query.refetch} title="Could not load the Slack status" /> : <Loading label="Loading Slack status" />;
  const status = query.data;
  const manifest = prettyJson(status.manifest);
  return (
    <>
      <Facts>
        <Fact label="Connection">
          {status.connected ? status.error ? <Pill tone="fail">Connected, but failing</Pill> : <Pill tone="ok">Connected</Pill> : <Pill tone="muted">Not connected</Pill>}{' '}
          {status.connected && (
            <ConfirmButton
              className="btn btn--sm btn--ghost"
              confirmLabel="Confirm: disconnect Slack"
              busy={disconnect.busy}
              onConfirm={async () => {
                if (await disconnect.run()) query.refetch();
              }}
            >
              {disconnect.busy ? 'Disconnecting…' : 'Disconnect'}
            </ConfirmButton>
          )}
        </Fact>
        {status.error && (
          <Fact label="Problem">
            <span className="form-error">{status.error}</span>
          </Fact>
        )}
        {status.connected && (
          <Fact label="Workspace">
            {status.team ?? <span className="muted">—</span>} {isSafeUrl(status.workspace_url) && <ExternalLink href={status.workspace_url}>open</ExternalLink>}
          </Fact>
        )}
        <Fact label="Events URL">
          <code>{status.events_url}</code> <CopyButton text={status.events_url} />
        </Fact>
      </Facts>
      <FormError error={disconnect.error} />

      <details className="def-card__details" open={!status.connected}>
        <summary>{status.connected ? 'Replace the credentials' : 'Connect a Slack app'}</summary>
        {!status.connected && (
          <p className="form__intro">
            Each factory has its own Slack app, so it can be mentioned by name. Create the app in Slack from the manifest below, install it to your workspace, then paste its
            credentials here.
          </p>
        )}
        <SlackForm factoryUid={factory.uid} connected={status.connected} onConnected={(next) => query.setData(() => next)} />
      </details>

      <details className="def-card__details">
        <summary>App manifest</summary>
        <div className="detail__bar">
          <span className="muted">In Slack: Create New App → From a manifest → paste this JSON.</span>
          <CopyButton text={manifest} label="Copy manifest" />
        </div>
        <JsonBlock value={status.manifest} maxHeight={360} />
      </details>
    </>
  );
}

function Tracker({ name, status }: { name: string; status: TrackerIntegrationStatus | undefined }) {
  if (!status) return null;
  return (
    <Fact label={name}>
      {status.configured ? <Pill tone="ok">Configured</Pill> : <Pill tone="muted">Not configured</Pill>} {status.site && <code>{status.site}</code>}{' '}
      <span className="muted">webhook</span> <code>{status.webhook_url}</code> <CopyButton text={status.webhook_url} />
    </Fact>
  );
}

export function Integrations({ factory }: { factory: Factory }) {
  const query = useApi('integrations', (signal) => api.integrations(signal), { pollMs: 30_000 });
  const declared = (factory.integrations ?? []).map((i) => i.type);
  return (
    <>
      <Section title="GitHub">
        {query.data === undefined ? (
          query.error ? (
            <ErrorState error={query.error} onRetry={query.refetch} title="Could not load the integrations" />
          ) : (
            <Loading label="Loading integrations" />
          )
        ) : (
          <GitHub status={query.data.github} factory={factory} />
        )}
      </Section>

      <Section title="Slack">
        <Slack factory={factory} />
      </Section>

      <Section title="Other integrations">
        <Facts>
          <Fact label="Declared in factory.yaml">
            <TagList items={declared} empty="None" />
          </Fact>
          <Tracker name="Linear" status={query.data?.linear} />
          <Tracker name="Jira" status={query.data?.jira} />
        </Facts>
      </Section>
    </>
  );
}
