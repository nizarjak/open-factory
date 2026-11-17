/** Team policy: which harnesses, models and shell commands runs may use, and how long transcripts are kept. */
import { useState, type FormEvent, type ReactNode } from 'react';
import type { TeamPolicyView } from '../types';
import { api } from '../api/api';
import type { ApiError } from '../api/client';
import { AdminNotice } from '../components/AdminNotice';
import { Async, ConfirmButton, FormError, Page, PageHeader, Section } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { isAdmin, useMe } from '../hooks/useTeam';
import { plural } from '../lib/format';

type FieldName = 'harnesses' | 'allowed_models' | 'denied_models' | 'deny' | 'allow' | 'retention';

interface Draft {
  disabled: string[];
  allowedModels: string;
  deniedModels: string;
  deny: string;
  allow: string;
  retention: string;
}

const lines = (text: string): string[] => [...new Set(text.split('\n').map((l) => l.trim()).filter(Boolean))];
const text = (list: readonly string[] | undefined): string => (list ?? []).join('\n');

function draftOf(p: TeamPolicyView): Draft {
  return {
    disabled: [...(p.disabled_harnesses ?? [])],
    allowedModels: text(p.allowed_models),
    deniedModels: text(p.denied_models),
    deny: text(p.commands?.deny),
    allow: text(p.commands?.allow),
    retention: p.retention_days === null || p.retention_days === undefined ? '' : String(p.retention_days),
  };
}

/** `undefined` when the text is not a number of days; `null` when it is empty (keep everything). */
function retentionOf(value: string): number | null | undefined {
  const t = value.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** The first line that is not a valid regular expression, with the engine's reason. */
function badPattern(value: string): string | undefined {
  for (const re of lines(value)) {
    try {
      new RegExp(re);
    } catch (e) {
      return `“${re}” is not a valid regular expression: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  return undefined;
}

/**
 * Which field a refused save (400) is about. The server answers with a sentence, not a field
 * name, so this reads the sentence: it names the request field, or quotes the bad pattern.
 */
function fieldOfError(error: ApiError | undefined, draft: Draft): FieldName | undefined {
  if (!error || error.status !== 400) return undefined;
  const m = error.message;
  if (m.includes('commands.deny')) return 'deny';
  if (m.includes('commands.allow')) return 'allow';
  if (m.includes('retention_days')) return 'retention';
  if (m.includes('allowed_models')) return 'allowed_models';
  if (m.includes('denied_models')) return 'denied_models';
  if (m.includes('disabled_harnesses') || m.includes('unknown harness')) return 'harnesses';
  const quoted = /^"(.*)" is not a valid regular expression/.exec(m)?.[1];
  if (quoted !== undefined) {
    if (lines(draft.deny).includes(quoted)) return 'deny';
    if (lines(draft.allow).includes(quoted)) return 'allow';
  }
  return undefined;
}

function FieldError({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <span className="form-error" role="alert">
      {children}
    </span>
  );
}

function ListField({
  label,
  hint,
  value,
  onChange,
  disabled,
  placeholder,
  error,
}: {
  label: string;
  hint: ReactNode;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
  placeholder: string;
  error?: ReactNode;
}) {
  const count = lines(value).length;
  return (
    <label className="field">
      <span className="field__label">
        {label} <span className="field__optional">{count === 0 ? 'none' : plural(count, 'entry', 'entries')}</span>
      </span>
      <textarea
        className="input input--mono policy-list"
        rows={Math.min(10, Math.max(3, value.split('\n').length))}
        spellCheck={false}
        disabled={disabled}
        aria-invalid={!!error || undefined}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <FieldError>{error}</FieldError>
      <span className="field__hint">{hint}</span>
    </label>
  );
}

function PolicyForm({ policy, admin, onSaved }: { policy: TeamPolicyView; admin: boolean; onSaved: (next: TeamPolicyView) => void }) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(policy));
  const [saved, setSaved] = useState(false);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setSaved(false);
    setDraft((d) => ({ ...d, [key]: value }));
  };

  const retention = retentionOf(draft.retention);
  const denyProblem = badPattern(draft.deny);
  const allowProblem = badPattern(draft.allow);
  const valid = retention !== undefined && !denyProblem && !allowProblem;
  const initial = draftOf(policy);
  const same = (a: string, b: string) => lines(a).join('\n') === lines(b).join('\n');
  const dirty =
    [...draft.disabled].sort().join('\n') !== [...initial.disabled].sort().join('\n') ||
    !same(draft.allowedModels, initial.allowedModels) ||
    !same(draft.deniedModels, initial.deniedModels) ||
    !same(draft.deny, initial.deny) ||
    !same(draft.allow, initial.allow) ||
    (retention ?? null) !== (policy.retention_days ?? null);
  // A shorter retention removes what is already older than it, as soon as it is saved.
  const shortens = typeof retention === 'number' && (policy.retention_days === null || policy.retention_days === undefined || retention < policy.retention_days);

  const save = useAction(() =>
    api.setPolicy({
      disabled_harnesses: draft.disabled,
      allowed_models: lines(draft.allowedModels),
      denied_models: lines(draft.deniedModels),
      commands: { deny: lines(draft.deny), allow: lines(draft.allow) },
      retention_days: retention ?? null,
    }),
  );
  const submit = async () => {
    if (!valid || !dirty || save.busy) return;
    const next = await save.run();
    if (!next) return;
    setDraft(draftOf(next));
    setSaved(true);
    onSaved(next);
  };
  const errorField = fieldOfError(save.error, draft);
  const serverError = (field: FieldName) => (errorField === field ? save.error?.message : undefined);

  // Harnesses the server has, plus any disabled one it no longer lists (so it can be enabled again).
  const harnesses = [...new Set([...(policy.harnesses ?? []), ...draft.disabled])];
  const allDisabled = harnesses.length > 0 && harnesses.every((h) => draft.disabled.includes(h));
  const disabled = !admin;

  return (
    <form
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (!shortens) void submit();
      }}
    >
      <Section title="Harnesses">
        <fieldset className="fieldset policy-fieldset" disabled={disabled}>
          <legend className="field__label">Disabled harnesses</legend>
          <div className="check-list check-list--stack">
            {harnesses.map((h) => (
              <label key={h} className="check">
                <input
                  type="checkbox"
                  checked={draft.disabled.includes(h)}
                  onChange={(e) => set('disabled', e.target.checked ? [...draft.disabled, h] : draft.disabled.filter((x) => x !== h))}
                />
                <span>
                  Disable <code>{h}</code>
                  {!(policy.harnesses ?? []).includes(h) && <span className="muted"> — not offered by this server any more</span>}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <FieldError>{serverError('harnesses')}</FieldError>
        {allDisabled && <span className="field__hint field__hint--warn">Every harness is disabled: no run can start.</span>}
        <p className="field__hint policy-hint">Runs can only start with a harness that is not disabled here. An agent configured for a disabled harness fails to start with the reason.</p>
      </Section>

      <Section title="Models">
        <div className="form__row">
          <ListField
            label="Allowed models"
            value={draft.allowedModels}
            onChange={(v) => set('allowedModels', v)}
            disabled={disabled}
            placeholder={'claude-*\ngpt-5*'}
            error={serverError('allowed_models')}
            hint={
              <>
                One model id per line; <code>*</code> matches any run of characters. Empty allows every model.
              </>
            }
          />
          <ListField
            label="Denied models"
            value={draft.deniedModels}
            onChange={(v) => set('deniedModels', v)}
            disabled={disabled}
            placeholder={'*-preview\ncustom:*'}
            error={serverError('denied_models')}
            hint={
              <>
                One per line, with <code>*</code> as above. A denied model is refused even when it is also allowed.
              </>
            }
          />
        </div>
        <p className="field__hint policy-hint">The pattern is compared with the model a run resolves to (after <code>auto</code> and a model router have chosen). Model pickers only offer what is allowed.</p>
      </Section>

      <Section title="Shell commands">
        <div className="form__row">
          <ListField
            label="Denylist"
            value={draft.deny}
            onChange={(v) => set('deny', v)}
            disabled={disabled}
            placeholder={'rm\\s+-rf\\s+/\ngit\\s+push\\s+.*--force'}
            error={denyProblem ?? serverError('deny')}
            hint="One regular expression per line. A command is blocked when any of them matches anywhere in it."
          />
          <ListField
            label="Allowlist"
            value={draft.allow}
            onChange={(v) => set('allow', v)}
            disabled={disabled}
            placeholder={'npm (test|run [\\w:-]+)\ngit (status|diff|add|commit)( .*)?'}
            error={allowProblem ?? serverError('allow')}
            hint="One regular expression per line. When there are any, a command must match one of them in full (from its first to its last character); everything else is blocked."
          />
        </div>
        <ul className="plain-list policy-notes">
          <li>The denylist is checked first: a denied command is blocked even if the allowlist matches it.</li>
          <li>Nobody approves commands in an unattended run, so a blocked command does not run and the agent is told why.</li>
          <li>
            <strong>Not enforceable on the Codex harness</strong>, which has no hook that sees a command before it runs. Disable that harness above if these lists must hold for every run.
          </li>
        </ul>
      </Section>

      <Section title="Retention">
        <label className="field policy-retention">
          <span className="field__label">Keep transcripts and evidence for</span>
          <span className="inline-form">
            <input
              className="input input--narrow"
              inputMode="numeric"
              placeholder="forever"
              disabled={disabled}
              aria-invalid={retention === undefined || !!serverError('retention') || undefined}
              value={draft.retention}
              onChange={(e) => set('retention', e.target.value)}
            />
            <span>days after a task ends</span>
          </span>
          <FieldError>{retention === undefined ? 'Enter a number of days, or leave empty to keep everything.' : serverError('retention')}</FieldError>
          <span className="field__hint">Empty keeps everything. Tasks, runs, scores and costs stay; only transcripts and evidence files are removed.</span>
        </label>
        {shortens && dirty && (
          <div className="banner banner--warn" role="note">
            <span>
              Saving removes the transcripts and evidence of every task that ended more than {plural(retention, 'day')} ago, right away. This cannot be undone.
            </span>
          </div>
        )}
      </Section>

      <div className="policy-save">
        {!errorField && <FormError error={save.error} />}
        {errorField && <span className="form-error">Not saved: see the message by the field above.</span>}
        <div className="form__actions">
          {shortens ? (
            <ConfirmButton className="btn btn--sm btn--primary" confirmLabel={`Confirm: save and remove what is older than ${plural(retention, 'day')}`} busy={save.busy} disabled={disabled || !valid || !dirty} onConfirm={() => void submit()}>
              {save.busy ? 'Saving…' : 'Save policy'}
            </ConfirmButton>
          ) : (
            <button type="submit" className="btn btn--sm btn--primary" disabled={disabled || !valid || !dirty || save.busy}>
              {save.busy ? 'Saving…' : 'Save policy'}
            </button>
          )}
          {dirty && (
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              disabled={save.busy}
              onClick={() => {
                setDraft(initial);
                save.reset();
              }}
            >
              Discard changes
            </button>
          )}
          {saved && !dirty && (
            <span className="muted" role="status">
              Saved. It applies to runs that start from now on.
            </span>
          )}
        </div>
      </div>
    </form>
  );
}

export function PolicyPage() {
  useTitle('Policy');
  const me = useMe();
  const admin = isAdmin(me.data);
  const query = useApi('policy', (signal) => api.policy(signal));
  const { setData } = query;

  return (
    <Page>
      <PageHeader title="Policy" meta={<span className="muted">Team-wide limits on what runs may use. They apply to every factory on this server.</span>} />
      <AdminNotice me={me.data} what="change the team policy" />
      <Async query={query} label="Loading the policy">
        {(policy) => (
          // The form keeps its own draft, so a background refresh of the policy does not overwrite what is being typed.
          <PolicyForm policy={policy} admin={admin} onSaved={(next) => setData(() => next)} />
        )}
      </Async>
    </Page>
  );
}
