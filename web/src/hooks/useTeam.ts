/** Who is signed in, and the team's members. Shared by the team-level pages and the access controls. */
import type { FactoryRole, MeResponse, UserView } from '../types';
import { api } from '../api/api';
import { useApi, type QueryState } from './useApi';

export function useMe(): QueryState<MeResponse> {
  return useApi('me', (signal) => api.me(signal));
}

export function useUsers(): QueryState<UserView[]> {
  return useApi('users', (signal) => api.users(signal));
}

/**
 * Whether to offer admin controls. While `/app/me` is loading the answer is yes: a non-admin's
 * write is refused by the server anyway (403 `not_authorized`) and the error shows inline.
 */
export function isAdmin(me: MeResponse | undefined): boolean {
  return me === undefined || me.team_role === 'ADMIN';
}

/**
 * The caller's role on one factory, and whether to offer its editing controls (Editor or Admin).
 * As with `isAdmin`, the answer is yes until the role is known: the server refuses the write anyway.
 */
export function useFactoryRole(factoryUid: string): { role: FactoryRole | undefined; canEdit: boolean; me: MeResponse | undefined } {
  const me = useMe();
  const userUid = me.data?.user.uid;
  const query = useApi(userUid ? `my-role:${factoryUid}:${userUid}` : null, (signal) => api.factoryRole(factoryUid, userUid ?? '', signal));
  const role = query.data?.effective_role;
  return { role, canEdit: role === undefined || role !== 'USER', me: me.data };
}
