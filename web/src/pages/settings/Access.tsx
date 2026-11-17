/** Who may do what on this factory: each member's effective role and the one assigned for this factory. */
import { Link } from 'react-router-dom';
import type { Factory, FactoryUserRole } from '../../types';
import { api } from '../../api/api';
import { Async, FormError, Section } from '../../components/ui';
import { useAction } from '../../hooks/useAction';
import { useApi } from '../../hooks/useApi';
import { useMe, useUsers } from '../../hooks/useTeam';
import { ROLE_HINT, ROLE_LABEL, RolePill } from '../../components/Roles';

function Row({ role, name, email, isAdminUser, isSelf, canManage, onAssign, onUnassign, busy }: { role: FactoryUserRole; name: string; email?: string; isAdminUser: boolean; isSelf: boolean; canManage: boolean; onAssign: (role: 'USER' | 'EDITOR') => void; onUnassign: () => void; busy: boolean }) {
  return (
    <tr>
      <td>
        <strong>{name}</strong> {isSelf && <span className="type-tag">you</span>}
        {email && <div className="muted">{email}</div>}
      </td>
      <td>
        <RolePill role={role.effective_role} />
      </td>
      <td>
        {isAdminUser ? (
          <span className="muted">Team admin: Admin everywhere</span>
        ) : (
          <span className="inline-form">
            <label>
              <span className="sr-only">Role of {name} on this factory</span>
              <select
                className="input input--sm"
                value={role.assigned_role === 'USER' || role.assigned_role === 'EDITOR' ? role.assigned_role : ''}
                disabled={!canManage || busy}
                onChange={(e) => {
                  if (e.target.value === 'USER' || e.target.value === 'EDITOR') onAssign(e.target.value);
                }}
              >
                {!role.assigned_role && <option value="">Not assigned (inherits {ROLE_LABEL[role.effective_role]})</option>}
                <option value="USER">{ROLE_LABEL.USER}</option>
                <option value="EDITOR">{ROLE_LABEL.EDITOR}</option>
              </select>
            </label>
            {role.assigned_role && (
              <button type="button" className="btn btn--sm btn--ghost" disabled={!canManage || busy} title="Take this factory’s role away: the person’s team-wide role, or the team default, applies again" onClick={onUnassign}>
                Unassign
              </button>
            )}
          </span>
        )}
      </td>
    </tr>
  );
}

export function Access({ factory }: { factory: Factory }) {
  const me = useMe();
  const users = useUsers();
  const query = useApi(`factory-roles:${factory.uid}`, (signal) => api.factoryRoles(factory.uid, signal));
  const { setData } = query;
  const assign = useAction(async (userUid: string, role: 'USER' | 'EDITOR') => {
    const next = await api.setFactoryRole(factory.uid, userUid, role);
    setData((d) => ({ ...d, roles: d.roles.map((r) => (r.user_uid === userUid ? { user_uid: next.user_uid, effective_role: next.effective_role, assigned_role: next.assigned_role } : r)) }));
    return next;
  });
  const unassign = useAction(async (userUid: string) => {
    const next = await api.unsetFactoryRole(factory.uid, userUid);
    setData((d) => ({ ...d, roles: d.roles.map((r) => (r.user_uid === userUid ? { user_uid: next.user_uid, effective_role: next.effective_role, assigned_role: next.assigned_role } : r)) }));
    return next;
  });
  const byUid = new Map((users.data ?? []).map((u) => [u.uid, u]));

  return (
    <Section title="Access" count={query.data?.roles.length} flush={!!query.data}>
      <Async query={query} label="Loading roles">
        {(data) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Member</th>
                    <th scope="col" title="What this person can actually do here">
                      Effective role
                    </th>
                    <th scope="col" title="The role assigned for this factory; without one, the team-wide role or the team default applies">
                      Assigned on this factory
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.roles.map((r) => {
                    const u = byUid.get(r.user_uid);
                    return (
                      <Row
                        key={r.user_uid}
                        role={r}
                        name={u?.display_name ?? r.user_uid}
                        email={u?.email}
                        isAdminUser={u?.admin ?? r.effective_role === 'ADMIN'}
                        isSelf={me.data?.user.uid === r.user_uid}
                        canManage={data.can_manage}
                        busy={assign.busy || unassign.busy}
                        onAssign={(role) => void assign.run(r.user_uid, role)}
                        onUnassign={() => void unassign.run(r.user_uid)}
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="access-note">
              <FormError error={assign.error} />
              <FormError error={unassign.error} />
              {users.error && <FormError error={users.error} />}
              <p className="muted">
                {ROLE_LABEL.USER}: {ROLE_HINT.USER.toLowerCase()}. {ROLE_LABEL.EDITOR}: {ROLE_HINT.EDITOR.toLowerCase()}. A role assigned here wins over the person’s team-wide role and the team default, which
                are set under <Link to="/users">Users</Link>.{!data.can_manage && ' Only a team admin can change roles.'}
              </p>
            </div>
          </>
        )}
      </Async>
    </Section>
  );
}
