/** Warp's three factory roles, in words. */
import type { FactoryRole } from '../types';
import { Pill } from './StatePill';

export const ROLE_LABEL: Record<FactoryRole, string> = { USER: 'Factory user', EDITOR: 'Editor', ADMIN: 'Admin' };
export const ROLE_HINT: Record<FactoryRole, string> = {
  USER: 'View the factory and run work',
  EDITOR: 'Also edit the definition, agents, automations, scorers and benchmarks',
  ADMIN: 'Also manage roles, users, secrets, budgets and integrations',
};

export function RolePill({ role }: { role: FactoryRole }) {
  return (
    <Pill tone={role === 'ADMIN' ? 'progress' : role === 'EDITOR' ? 'ok' : 'queued'} title={ROLE_HINT[role]}>
      {ROLE_LABEL[role] ?? role}
    </Pill>
  );
}
