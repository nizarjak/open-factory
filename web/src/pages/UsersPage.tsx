/** Team members: users and service accounts, their API keys, team-wide factory roles and monthly budgets. */
import { useState, type FormEvent, type ReactNode } from 'react';
import type { ApiKeyView, BudgetStatus, DefaultFactoryRoleResponse, FactoryUserRole, MeResponse, UserView } from '../types';
import { api, type IssuedApiKey } from '../api/api';
import { AdminNotice } from '../components/AdminNotice';
import { Meter } from '../components/charts';
import { Icon } from '../components/Icon';
import { ROLE_HINT, ROLE_LABEL, RolePill } from '../components/Roles';
import { Pill } from '../components/StatePill';
import { Async, ConfirmButton, CopyButton, EmptyState, Fact, Facts, FormError, Page, PageHeader, Section, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { isAdmin, useMe, useUsers } from '../hooks/useTeam';
import { formatCost } from '../lib/format';

// ---------------------------------------------------------------- API keys

type KeyOwner = { kind: 'me' } | { kind: 'user'; uid: string };

/** The token of a new key: shown this once, with a copy button, until dismissed. */
function NewKeyNotice({ issued, onDismiss }: { issued: IssuedApiKey; onDismiss: () => void }) {
  return (
    <div className="key-once" role="status">
      <div className="key-once__head">
        <Icon name="key" size={14} />
        <strong>Copy this key now.</strong>
        <span>It is shown only this once; the server keeps just its hash.</span>
      </div>
      <div className="key-once__row">
        <code className="key-once__token">{issued.token}</code>
        <CopyButton text={issued.token} label="Copy key" />
        <button type="button" className="btn btn--sm btn--ghost" onClick={onDismiss}>
          Done
        </button>
      </div>
    </div>
  );
}

export function ApiKeys({ owner, canManage }: { owner: KeyOwner; canManage: boolean }) {
  const cacheKey = owner.kind === 'me' ? 'keys:me' : `keys:${owner.uid}`;
  const query = useApi(cacheKey, (signal) => (owner.kind === 'me' ? api.myKeys(signal) : api.userKeys(owner.uid, signal)));
  const [name, setName] = useState('');
  const [issued, setIssued] = useState<IssuedApiKey | undefined>(undefined);
  const issue = useAction((keyName: string) => (owner.kind === 'me' ? api.issueMyKey(keyName) : api.issueUserKey(owner.uid, keyName)));
  const revoke = useAction(async (id: string) => {
    if (owner.kind === 'me') await api.revokeMyKey(id);
    else await api.revokeUserKey(owner.uid, id);
    return true;
  });

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (issue.busy) return;
    const key = await issue.run(name.trim());
    if (!key) return;
    setIssued(key);
    setName('');
    query.refetch();
  };

  return (
    <div className="keys">
      {issued && <NewKeyNotice issued={issued} onDismiss={() => setIssued(undefined)} />}
      {query.data === undefined ? (
        query.error ? (
          <FormError error={query.error} />
        ) : (
          <span className="muted">Loading keys…</span>
        )
      ) : query.data.length === 0 ? (
        <p className="muted keys__empty">No API keys.</p>
      ) : (
        <table className="table table--compact">
          <thead>
            <tr>
              <th scope="col">Key</th>
              <th scope="col">Starts with</th>
              <th scope="col">Created</th>
              <th scope="col">Last used</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {query.data.map((k: ApiKeyView) => (
              <tr key={k.id}>
                <td>{k.name || 'API key'}</td>
                <td>
                  <code>{k.prefix}…</code>
                </td>
                <td>
                  <TimeAgo ts={k.created_at} />
                </td>
                <td>{k.last_used_at ? <TimeAgo ts={k.last_used_at} /> : <span className="muted">Never</span>}</td>
                <td className="row-actions">
                  <ConfirmButton
                    confirmLabel="Confirm revoke"
                    busy={revoke.busy}
                    disabled={!canManage}
                    onConfirm={async () => {
                      if (await revoke.run(k.id)) {
                        if (issued?.id === k.id) setIssued(undefined);
                        query.refetch();
                      }
                    }}
                  >
                    Revoke
                  </ConfirmButton>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <FormError error={revoke.error} />
      <form className="inline-form" onSubmit={(e) => void onSubmit(e)}>
        <label>
          <span className="sr-only">Name of the new key</span>
          <input className="input input--sm keys__name" placeholder="Key name, e.g. laptop CLI" value={name} disabled={!canManage} onChange={(e) => setName(e.target.value)} />
        </label>
        <button type="submit" className="btn btn--sm" disabled={!canManage || issue.busy}>
          <Icon name="plus" size={14} /> {issue.busy ? 'Issuing…' : 'Issue key'}
        </button>
      </form>
      <FormError error={issue.error} />
    </div>
  );
}

// ---------------------------------------------------------------- users

function UserForm({ user, onSaved, onCancel, disabled, soleAdmin }: { user?: UserView; onSaved: (user: UserView) => void; onCancel?: () => void; disabled?: boolean; /** Editing the only admin: the server refuses to demote them. */ soleAdmin?: boolean }) {
  const [displayName, setDisplayName] = useState(user?.display_name ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [admin, setAdmin] = useState(user?.admin ?? false);
  const [serviceAccount, setServiceAccount] = useState(user?.service_account ?? false);
  const save = useAction(() =>
    user
      ? api.updateUser(user.uid, { display_name: displayName.trim(), email: email.trim() || null, admin })
      : api.createUser({ display_name: displayName.trim(), email: email.trim() || undefined, admin, service_account: serviceAccount }),
  );

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!displayName.trim() || save.busy) return;
    const saved = await save.run();
    if (!saved) return;
    if (!user) {
      setDisplayName('');
      setEmail('');
      setAdmin(false);
      setServiceAccount(false);
    }
    onSaved(saved);
  };

  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)}>
      <div className="form__row">
        <label className="field">
          <span className="field__label">Display name</span>
          <input className="input" required disabled={disabled} value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder={serviceAccount ? 'CI bot' : 'Ada Lovelace'} />
        </label>
        <label className="field">
          <span className="field__label">
            Email <span className="field__optional">optional</span>
          </span>
          <input className="input" type="email" disabled={disabled} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ada@example.com" />
        </label>
      </div>
      <div className="check-list">
        <label className="check" title={soleAdmin ? 'The team needs at least one admin' : undefined}>
          <input type="checkbox" checked={admin} disabled={disabled || soleAdmin} onChange={(e) => setAdmin(e.target.checked)} />
          <span>
            Team admin <span className="muted">— {ROLE_HINT.ADMIN.toLowerCase()}, on every factory</span>
          </span>
        </label>
        {!user && (
          <label className="check">
            <input type="checkbox" checked={serviceAccount} disabled={disabled} onChange={(e) => setServiceAccount(e.target.checked)} />
            <span>
              Service account <span className="muted">— a non-person identity for CI and scripts; it signs in with an API key</span>
            </span>
          </label>
        )}
      </div>
      <FormError error={save.error} />
      <div className="form__actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={disabled || !displayName.trim() || save.busy}>
          {save.busy ? 'Saving…' : user ? 'Save' : serviceAccount ? 'Create service account' : 'Create user'}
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

function BudgetField({ label, limit, disabled, onSave }: { label: string; limit: number | null; disabled: boolean; onSave: (limit: number | null) => Promise<unknown> }) {
  const [text, setText] = useState(limit === null ? '' : String(limit));
  const save = useAction(onSave);
  const parsed = text.trim() === '' ? null : Number(text);
  const valid = parsed === null || (Number.isFinite(parsed) && parsed >= 0);
  const changed = valid && parsed !== limit;
  return (
    <form
      className="inline-form budget-field"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed && !save.busy) void save.run(parsed);
      }}
    >
      <label className="budget-field__input">
        <span className="sr-only">{label}</span>
        <span aria-hidden="true">$</span>
        <input
          className="input input--sm"
          inputMode="decimal"
          placeholder="No limit"
          aria-invalid={!valid || undefined}
          disabled={disabled}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <span className="muted">per month</span>
      </label>
      {changed && (
        <button type="submit" className="btn btn--sm" disabled={disabled || save.busy}>
          {save.busy ? 'Saving…' : parsed === null ? 'Remove limit' : 'Set limit'}
        </button>
      )}
      {!valid && <span className="form-error">Enter a number of dollars, or leave empty for no limit.</span>}
      <FormError error={save.error} />
    </form>
  );
}

function Spend({ spent, limit }: { spent: number; limit: number | null }) {
  if (limit === null) return <span className="num">{formatCost(spent)}</span>;
  const over = spent >= limit;
  return (
    <span className={over ? 'spend spend--over' : 'spend'}>
      <span className={over ? 'num spend__over' : 'num'}>
        {formatCost(spent)} <span className="muted">of {formatCost(limit)}</span>
      </span>
      <Meter ratio={limit > 0 ? Math.min(1, spent / limit) : 1} label={`${formatCost(spent)} of ${formatCost(limit)} spent`} />
      {over && <Pill tone="fail">Budget used up</Pill>}
    </span>
  );
}

function MemberDetail({
  user,
  role,
  budget,
  admin,
  isSelf,
  soleAdmin,
  onUserSaved,
  onRemoved,
  onRoleChanged,
  onBudgetChanged,
  teamUid,
}: {
  user: UserView;
  role: FactoryUserRole | undefined;
  budget: BudgetStatus['users'][number] | undefined;
  admin: boolean;
  isSelf: boolean;
  soleAdmin: boolean;
  onUserSaved: () => void;
  onRemoved: () => void;
  onRoleChanged: () => void;
  onBudgetChanged: (next: BudgetStatus) => void;
  teamUid: string | undefined;
}) {
  const remove = useAction(async () => {
    await api.deleteUser(user.uid);
    return true;
  });
  const setRole = useAction((next: 'USER' | 'EDITOR') => api.setTeamRoles(teamUid ?? '', [user.uid], next));
  const unsetRole = useAction(() => api.unsetTeamRole(teamUid ?? '', user.uid));
  return (
    <div className="member-detail">
      <div className="member-detail__col">
        <h3 className="eyebrow">Profile</h3>
        <UserForm user={user} disabled={!admin} soleAdmin={soleAdmin} onSaved={onUserSaved} />
        <h3 className="eyebrow eyebrow--spaced">Team-wide factory role</h3>
        {user.admin ? (
          <p className="muted">Team admins are Admin on every factory.</p>
        ) : (
          <div className="inline-form">
            <label>
              <span className="sr-only">Team-wide role of {user.display_name}</span>
              <select
                className="input input--sm"
                value={role?.assigned_role ?? ''}
                disabled={!admin || !teamUid || setRole.busy || unsetRole.busy}
                onChange={async (e) => {
                  const next = e.target.value;
                  if (next !== 'USER' && next !== 'EDITOR') return;
                  if (await setRole.run(next)) onRoleChanged();
                }}
              >
                {!role?.assigned_role && <option value="">Team default{role ? ` (${ROLE_LABEL[role.effective_role]})` : ''}</option>}
                <option value="USER">{ROLE_LABEL.USER}</option>
                <option value="EDITOR">{ROLE_LABEL.EDITOR}</option>
              </select>
            </label>
            {role?.assigned_role && (
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                disabled={!admin || !teamUid || setRole.busy || unsetRole.busy}
                title="Take the team-wide role away: the team default applies again"
                onClick={async () => {
                  if (await unsetRole.run()) onRoleChanged();
                }}
              >
                {unsetRole.busy ? 'Unassigning…' : 'Unassign'}
              </button>
            )}
            <span className="muted">Applies on every factory that does not assign this person a role of its own (see a factory’s Settings → Access).</span>
          </div>
        )}
        <FormError error={setRole.error} />
        <FormError error={unsetRole.error} />
        <h3 className="eyebrow eyebrow--spaced">Monthly budget</h3>
        <BudgetField
          key={`${user.uid}:${budget?.limit_usd ?? 'none'}`}
          label={`Monthly budget of ${user.display_name}`}
          limit={budget?.limit_usd ?? null}
          disabled={!admin}
          onSave={async (limit) => onBudgetChanged(await api.setBudgets({ users: { [user.uid]: limit } }))}
        />
      </div>
      <div className="member-detail__col">
        <h3 className="eyebrow">API keys</h3>
        <ApiKeys owner={{ kind: 'user', uid: user.uid }} canManage={admin} />
        <h3 className="eyebrow eyebrow--spaced">Remove</h3>
        <div className="inline-form">
          <ConfirmButton
            confirmLabel={`Confirm: remove ${user.display_name}`}
            busy={remove.busy}
            disabled={!admin || isSelf}
            onConfirm={async () => {
              if (await remove.run()) onRemoved();
            }}
          >
            <Icon name="trash" size={14} /> {remove.busy ? 'Removing…' : user.service_account ? 'Remove service account' : 'Remove user'}
          </ConfirmButton>
          <span className="muted">{isSelf ? 'You cannot remove yourself.' : 'Revokes their API keys and role assignments. Work they started stays.'}</span>
        </div>
        <FormError error={remove.error} />
      </div>
    </div>
  );
}

function Members({ me, users, roles, budgets, admin, refetchAll, onBudgetChanged }: { me: MeResponse | undefined; users: UserView[]; roles: FactoryUserRole[]; budgets: BudgetStatus | undefined; admin: boolean; refetchAll: () => void; onBudgetChanged: (next: BudgetStatus) => void }) {
  const [openUid, setOpenUid] = useState<string | undefined>(undefined);
  const admins = users.filter((u) => u.admin).length;
  return (
    <div className="table-wrap">
      <table className="table table--top">
        <thead>
          <tr>
            <th scope="col">Member</th>
            <th scope="col">Type</th>
            <th scope="col">Team-wide role</th>
            <th scope="col">Spend this month</th>
            <th scope="col">Added</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {users.map((u) => {
            const role = roles.find((r) => r.user_uid === u.uid);
            const budget = budgets?.users.find((b) => b.uid === u.uid);
            const open = openUid === u.uid;
            const isSelf = me?.user.uid === u.uid;
            return (
              <MemberRows key={u.uid}>
                <tr>
                  <td>
                    <strong>{u.display_name}</strong> {isSelf && <span className="type-tag">you</span>}
                    <div className="muted">{u.email || <code title={u.uid}>{u.uid}</code>}</div>
                  </td>
                  <td>{u.service_account ? 'Service account' : 'User'}</td>
                  <td>
                    <RolePill role={u.admin ? 'ADMIN' : (role?.effective_role ?? 'EDITOR')} />{' '}
                    {!u.admin && <span className="muted">{role?.assigned_role ? 'assigned' : 'team default'}</span>}
                  </td>
                  <td>{budget ? <Spend spent={budget.spent_usd} limit={budget.limit_usd} /> : <span className="muted">—</span>}</td>
                  <td>
                    <TimeAgo ts={u.created_at} />
                  </td>
                  <td className="row-actions">
                    <button type="button" className="btn btn--sm" aria-expanded={open} onClick={() => setOpenUid(open ? undefined : u.uid)}>
                      {open ? 'Close' : admin ? 'Manage' : 'View'}
                    </button>
                  </td>
                </tr>
                {open && (
                  <tr className="row--detail">
                    <td colSpan={6}>
                      <MemberDetail
                        user={u}
                        role={role}
                        budget={budget}
                        admin={admin}
                        isSelf={isSelf}
                        soleAdmin={u.admin && admins === 1}
                        teamUid={me?.team_uid}
                        onUserSaved={refetchAll}
                        onRoleChanged={refetchAll}
                        onBudgetChanged={onBudgetChanged}
                        onRemoved={() => {
                          setOpenUid(undefined);
                          refetchAll();
                        }}
                      />
                    </td>
                  </tr>
                )}
              </MemberRows>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** A fragment with a key: two table rows per member. */
function MemberRows({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

// ---------------------------------------------------------------- team default role and budget

const SOURCE_LABEL: Record<DefaultFactoryRoleResponse['source'], string> = {
  TEAM_DEFAULT: 'set for this team',
  WORKSPACE_DEFAULT: 'the workspace default',
  SYSTEM_DEFAULT: 'the system default',
};

function DefaultRole({ teamUid, admin }: { teamUid: string; admin: boolean }) {
  const query = useApi(`default-role:${teamUid}`, (signal) => api.teamDefaultRole(teamUid, signal));
  const { setData } = query;
  const save = useAction(async (role: 'USER' | 'EDITOR' | null) => {
    const next = await api.setTeamDefaultRole(teamUid, role);
    setData(() => next);
    return next;
  });
  return (
    <Async query={query} label="Loading the default role">
      {(d) => (
        <>
          <div className="inline-form">
            <label>
              <span className="sr-only">Default factory role</span>
              <select
                className="input input--sm"
                value={d.stored_default_role ?? ''}
                disabled={!admin || !d.can_edit || save.busy}
                onChange={(e) => {
                  const v = e.target.value;
                  void save.run(v === 'USER' || v === 'EDITOR' ? v : null);
                }}
              >
                <option value="">System default (Editor)</option>
                <option value="USER">{ROLE_LABEL.USER}</option>
                <option value="EDITOR">{ROLE_LABEL.EDITOR}</option>
              </select>
            </label>
            <span>
              Members without a role of their own are <RolePill role={d.effective_default_role} /> <span className="muted">({SOURCE_LABEL[d.source] ?? d.source})</span>
            </span>
          </div>
          <FormError error={save.error} />
          <ul className="plain-list role-legend">
            {(['USER', 'EDITOR', 'ADMIN'] as const).map((r) => (
              <li key={r}>
                <strong>{ROLE_LABEL[r]}</strong> <span className="muted">— {ROLE_HINT[r].charAt(0).toLowerCase() + ROLE_HINT[r].slice(1)}.</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Async>
  );
}

function monthName(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return 'this month';
  return new Date(t).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export function UsersPage() {
  useTitle('Users');
  const me = useMe();
  const admin = isAdmin(me.data);
  const users = useUsers();
  const teamUid = me.data?.team_uid;
  const roles = useApi(teamUid ? `team-roles:${teamUid}` : null, (signal) => api.teamRoles(teamUid ?? '', signal));
  const budgets = useApi('budgets', (signal) => api.budgets(signal));
  const refetchAll = () => {
    users.refetch();
    roles.refetch();
    budgets.refetch();
  };

  return (
    <Page>
      <PageHeader title="Users" meta={<span className="muted">Who can sign in to this server, what they may do, and how much they may spend.</span>} />
      <AdminNotice me={me.data} what="add or change users, roles and budgets" />

      <Section title="You">
        <Async query={me} label="Loading your account">
          {(m) => (
            <>
              <Facts>
                <Fact label="Signed in as">
                  <strong>{m.user.display_name || m.user.email || m.user.uid}</strong> {m.user.email && <span className="muted">{m.user.email}</span>}{' '}
                  {m.user.type === 'service_account' && <span className="type-tag">service account</span>}
                </Fact>
                <Fact label="Team role">
                  <RolePill role={m.team_role} /> <span className="muted">{ROLE_HINT[m.team_role]}</span>
                </Fact>
                <Fact label="Sign-in">{m.auth_required ? 'This server requires an API key.' : 'This server has no API key configured: every request is the owner.'}</Fact>
              </Facts>
              <h3 className="eyebrow eyebrow--spaced">My keys</h3>
              <ApiKeys owner={{ kind: 'me' }} canManage />
            </>
          )}
        </Async>
      </Section>

      <Section title="Members" count={users.data?.length} flush>
        <Async query={users} label="Loading users">
          {(list) =>
            list.length === 0 ? (
              <EmptyState compact title="No users" />
            ) : (
              <Members me={me.data} users={list} roles={roles.data?.roles ?? []} budgets={budgets.data} admin={admin} refetchAll={refetchAll} onBudgetChanged={(next) => budgets.setData(() => next)} />
            )
          }
        </Async>
      </Section>

      <Section title="Add a member">
        <UserForm disabled={!admin} onSaved={refetchAll} />
      </Section>

      <Section title="Default factory role">{teamUid ? <DefaultRole teamUid={teamUid} admin={admin} /> : <span className="muted">Loading…</span>}</Section>

      <Section title={`Monthly budget · ${budgets.data ? monthName(budgets.data.period_start) : 'this month'}`}>
        <Async query={budgets} label="Loading budgets">
          {(b) => (
            <>
              <Facts>
                <Fact label="Team spend">
                  <Spend spent={b.team.spent_usd} limit={b.team.limit_usd} />
                </Fact>
                <Fact label="Team limit">
                  <BudgetField
                    key={`team:${b.team.limit_usd ?? 'none'}`}
                    label="Team monthly budget"
                    limit={b.team.limit_usd}
                    disabled={!admin}
                    onSave={async (limit) => {
                      const next = await api.setBudgets({ team_monthly_usd: limit });
                      budgets.setData(() => next);
                    }}
                  />
                </Fact>
              </Facts>
              <p className="muted table-note">
                When a limit is used up, new runs are refused with <code>budget_exceeded</code> until the next calendar month (UTC). Per-person limits are set under Manage in the members table.
              </p>
            </>
          )}
        </Async>
      </Section>
    </Page>
  );
}
