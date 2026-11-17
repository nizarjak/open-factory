/** "Mine / Team": whose work a list shows. */
import type { InboxScope } from '../api/api';

export function parseScope(value: string | null): InboxScope {
  return value === 'team' ? 'team' : 'mine';
}

export function ScopeToggle({ value, onChange, label = 'Scope' }: { value: InboxScope; onChange: (scope: InboxScope) => void; label?: string }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {(['mine', 'team'] as const).map((s) => (
        <button key={s} type="button" className={s === value ? 'segmented__btn segmented__btn--active' : 'segmented__btn'} aria-pressed={s === value} onClick={() => onChange(s)}>
          {s === 'mine' ? 'Mine' : 'Team'}
        </button>
      ))}
    </div>
  );
}
