/** Team secrets: what agents and webhooks may read at run time. Values are write-only. */
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { SecretView } from '../types';
import { api } from '../api/api';
import { AdminNotice } from '../components/AdminNotice';
import { Icon } from '../components/Icon';
import { Pill, type Tone } from '../components/StatePill';
import { Async, ConfirmButton, EmptyState, FormError, Page, PageHeader, Section, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { isAdmin, useMe } from '../hooks/useTeam';
import { plural } from '../lib/format';

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SOURCE: Record<SecretView['source'], { tone: Tone; label: string; title: string }> = {
  store: { tone: 'ok', label: 'Stored', title: 'Kept encrypted by this server' },
  environment: { tone: 'queued', label: 'Environment', title: "Supplied by the server's environment; it cannot be changed here unless you store a value, which then takes precedence" },
  missing: { tone: 'fail', label: 'Missing', title: 'A definition refers to this secret, but it is not set anywhere' },
};

const USE_LABEL: Record<SecretView['used_by'][number]['kind'], string> = { agent: 'agent', webhook: 'webhook', factory: 'factory' };

function UsedBy({ secret }: { secret: SecretView }) {
  const uses = secret.used_by ?? [];
  if (uses.length === 0) return <span className="muted">Not referenced</span>;
  return (
    <ul className="plain-list secret-uses">
      {uses.map((u, i) => {
        const base = `/f/${encodeURIComponent(u.factory_uid)}`;
        const to = u.kind === 'agent' ? `${base}/agents?agent=${encodeURIComponent(u.name)}` : u.kind === 'webhook' ? `${base}/automations?tab=webhooks` : `${base}/settings`;
        return (
          <li key={`${u.factory_uid}:${u.kind}:${u.name}:${i}`}>
            <span className="type-tag">{USE_LABEL[u.kind] ?? u.kind}</span>{' '}
            <Link to={to}>{u.kind === 'factory' ? u.name : <code>{u.name}</code>}</Link> <span className="muted">in {u.factory_name}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Create, set a missing one, or rotate. The value never comes back from the server, so the field always starts empty. */
function SecretForm({
  secret,
  presetName,
  onSaved,
  onCancel,
  disabled,
}: {
  /** The secret being rotated or set; absent when creating. */
  secret?: SecretView;
  presetName?: string;
  onSaved: () => void;
  onCancel?: () => void;
  disabled?: boolean;
}) {
  const stored = secret?.source === 'store';
  const [name, setName] = useState(secret?.name ?? presetName ?? '');
  const [value, setValue] = useState('');
  const [description, setDescription] = useState(secret?.description ?? '');
  const [show, setShow] = useState(false);
  const save = useAction(() =>
    api.putSecret(name.trim(), {
      // Rotating with an empty value changes only the description.
      ...(value ? { value } : {}),
      description: description.trim() ? description.trim() : stored ? null : undefined,
    }),
  );
  const nameOk = NAME_RE.test(name.trim());
  const ready = nameOk && (stored ? value !== '' || description.trim() !== (secret?.description ?? '') : value !== '');

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || save.busy) return;
    if ((await save.run()) === undefined) return;
    // Do not keep the value in the page once the server has it.
    setValue('');
    if (!secret) {
      setName('');
      setDescription('');
    }
    onSaved();
  };

  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)} autoComplete="off">
      <div className="form__row">
        <label className="field">
          <span className="field__label">Name</span>
          <input
            className="input input--mono"
            required
            spellCheck={false}
            disabled={disabled || !!secret}
            aria-invalid={(name !== '' && !nameOk) || undefined}
            placeholder="GITHUB_TOKEN"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          {!secret && <span className="field__hint">Letters, digits and underscores; the name agents and webhooks refer to.</span>}
        </label>
        <label className="field">
          <span className="field__label">
            {stored ? 'New value' : 'Value'} {stored && <span className="field__optional">leave empty to keep the current one</span>}
          </span>
          <span className="secret-value">
            <input
              className="input input--mono"
              type={show ? 'text' : 'password'}
              autoComplete="new-password"
              spellCheck={false}
              disabled={disabled}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => setShow((s) => !s)} aria-pressed={show}>
              {show ? 'Hide' : 'Show'}
            </button>
          </span>
          <span className="field__hint">Write-only: once saved, the value cannot be read back here.</span>
        </label>
      </div>
      <label className="field">
        <span className="field__label">
          Description <span className="field__optional">optional</span>
        </span>
        <input className="input" disabled={disabled} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What it is for, and where it comes from" />
      </label>
      <FormError error={save.error} />
      <div className="form__actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={disabled || !ready || save.busy}>
          {save.busy ? 'Saving…' : stored ? (value ? 'Rotate secret' : 'Save') : secret ? 'Set value' : 'Create secret'}
        </button>
        {onCancel && (
          <button type="button" className="btn btn--sm btn--ghost" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

function SecretRow({ secret, admin, onChanged }: { secret: SecretView; admin: boolean; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const remove = useAction(async () => {
    await api.deleteSecret(secret.name);
    return true;
  });
  const source = SOURCE[secret.source] ?? { tone: 'muted' as Tone, label: secret.source, title: '' };
  const stored = secret.source === 'store';
  const stillUsed = (secret.used_by ?? []).length;
  return (
    <>
      <tr className={secret.source === 'missing' ? 'row--flag' : undefined}>
        <td>
          <code className="secret-name">{secret.name}</code>
          {secret.description && <div className="muted">{secret.description}</div>}
        </td>
        <td>
          <Pill tone={source.tone} title={source.title}>
            {source.label}
          </Pill>
        </td>
        <td>
          <UsedBy secret={secret} />
        </td>
        <td>{secret.updated_at ? <TimeAgo ts={secret.updated_at} /> : <span className="muted">—</span>}</td>
        <td className="row-actions">
          <button type="button" className="btn btn--sm" disabled={!admin} aria-expanded={editing} onClick={() => setEditing((e) => !e)}>
            {stored ? 'Rotate' : 'Set value'}
          </button>
          {stored && (
            <ConfirmButton
              confirmLabel={stillUsed ? `Delete (used in ${plural(stillUsed, 'place')})` : 'Confirm delete'}
              busy={remove.busy}
              disabled={!admin}
              onConfirm={async () => {
                if (await remove.run()) onChanged();
              }}
            >
              <Icon name="trash" size={14} /> Delete
            </ConfirmButton>
          )}
        </td>
      </tr>
      {(editing || remove.error) && (
        <tr className="row--detail">
          <td colSpan={5}>
            <FormError error={remove.error} />
            {editing && (
              <SecretForm
                secret={secret}
                onCancel={() => setEditing(false)}
                onSaved={() => {
                  setEditing(false);
                  onChanged();
                }}
              />
            )}
          </td>
        </tr>
      )}
    </>
  );
}

export function SecretsPage() {
  useTitle('Secrets');
  const me = useMe();
  const admin = isAdmin(me.data);
  const query = useApi('secrets', (signal) => api.secrets(signal));
  const missing = (query.data ?? []).filter((s) => s.source === 'missing');

  return (
    <Page>
      <PageHeader
        title="Secrets"
        meta={<span className="muted">Credentials agents and webhooks read by name at run time. They belong to the team; every factory can refer to them.</span>}
      />
      <AdminNotice me={me.data} what="create, rotate and delete secrets" />
      {missing.length > 0 && (
        <div className="banner banner--error" role="alert">
          <Icon name="warning" size={14} />
          <span>
            {plural(missing.length, 'secret')} {missing.length === 1 ? 'is' : 'are'} referenced by a definition but not set: {missing.map((s) => s.name).join(', ')}. Runs and deliveries that need{' '}
            {missing.length === 1 ? 'it' : 'them'} will fail.
          </span>
        </div>
      )}

      <Section title="Secrets" count={query.data?.length} flush>
        <Async query={query} label="Loading secrets">
          {(secrets) =>
            secrets.length === 0 ? (
              <EmptyState compact title="No secrets yet">
                Create one below, then name it under <code>secrets</code> in an agent or in <code>factory.yaml</code>.
              </EmptyState>
            ) : (
              <div className="table-wrap">
                <table className="table table--top">
                  <thead>
                    <tr>
                      <th scope="col">Name</th>
                      <th scope="col">Source</th>
                      <th scope="col">Used by</th>
                      <th scope="col">Updated</th>
                      <th scope="col">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {secrets.map((s) => (
                      <SecretRow key={s.name} secret={s} admin={admin} onChanged={query.refetch} />
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
        </Async>
      </Section>

      <Section title="New secret">
        <SecretForm onSaved={query.refetch} disabled={!admin} />
      </Section>
    </Page>
  );
}
