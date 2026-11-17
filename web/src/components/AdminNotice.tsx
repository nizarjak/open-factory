/** Shown on team pages when the signed-in person may look but not change. */
import type { MeResponse } from '../types';
import { Icon } from './Icon';

export function AdminNotice({ me, what }: { me: MeResponse | undefined; /** e.g. "manage secrets" */ what: string }) {
  if (!me || me.team_role === 'ADMIN') return null;
  return (
    <div className="banner" role="note">
      <Icon name="lock" size={14} />
      <span>
        Only a team admin can {what}. You are signed in as <strong>{me.user.display_name || me.user.email || me.user.uid}</strong> ({me.team_role === 'EDITOR' ? 'Editor' : 'Factory user'}), so this page is
        read-only.
      </span>
    </div>
  );
}
