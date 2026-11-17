/** Inbox: every open notification (questions, reviews, blocked and failed work), yours or the team's. */
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { FactoryInboxItem } from '../types';
import { api, type InboxScope } from '../api/api';
import { Icon } from '../components/Icon';
import { forgetRead, isOpen, notificationFlavor, notificationLabel, NotificationPanel } from '../components/NotificationActions';
import { parseScope, ScopeToggle } from '../components/ScopeToggle';
import { StageTag } from '../components/StatePill';
import { Async, EmptyState, FormError, Page, PageHeader, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useEscape, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUsers } from '../hooks/useTeam';
import { useUrlState } from '../hooks/useUrlState';
import { plural, upsertBy } from '../lib/format';
import { notificationKey } from '../lib/runs';
import { useLiveEvent } from '../live/hooks';
import { useFactories } from '../state/factories';

function Row({ item, scope, selected, onSelect, userName }: { item: FactoryInboxItem; scope: InboxScope; selected: boolean; onSelect: () => void; userName: (uid: string) => string | undefined }) {
  const { nameOf } = useFactories();
  // Read state exists per person, so only the personal view has it.
  const unread = scope === 'mine' && item.is_read === false;
  return (
    <li>
      <button type="button" className={`inbox-row${selected ? ' inbox-row--selected' : ''}${unread ? ' inbox-row--unread' : ''}`} aria-pressed={selected} onClick={onSelect}>
        <span className="inbox-row__marker" aria-hidden="true" />
        <span className="inbox-row__main">
          <span className="inbox-row__title">
            {item.title || 'Untitled'}
            {unread && <span className="sr-only"> (unread)</span>}
          </span>
          <span className={`waiting waiting--${notificationFlavor(item)}`}>
            <span className="waiting__kind">{notificationLabel(item)}</span>
            {item.description && <span className="waiting__title">{item.description.replace(/\s+/g, ' ').slice(0, 200)}</span>}
          </span>
        </span>
        <span className="inbox-row__facts">
          <span className="inbox-row__factory">{nameOf(item.factory_uid)}</span>
          <StageTag stage={item.stage} />
          {scope === 'team' && (item.recipients ?? []).length > 0 && <span title="Addressed to">{item.recipients.map((r) => userName(r.uid) || r.email || r.uid.slice(0, 8)).join(', ')}</span>}
          <TimeAgo ts={item.created_at} />
        </span>
      </button>
    </li>
  );
}

function ItemPane({
  item,
  scope,
  onClose,
  onChanged,
  onToggleRead,
  toggling,
}: {
  item: FactoryInboxItem;
  scope: InboxScope;
  onClose: () => void;
  onChanged: (item: FactoryInboxItem) => void;
  onToggleRead: (item: FactoryInboxItem, read: boolean) => void | Promise<void>;
  toggling: boolean;
}) {
  const { nameOf } = useFactories();
  useEscape(onClose);
  return (
    <aside className="pane" aria-label="Notification">
      <div className="pane__bar">
        <Link to={`/tasks/${encodeURIComponent(item.factory_task_uid)}`} className="btn btn--sm">
          Open task
        </Link>
        {item.run_id && (
          <Link to={`/runs/${encodeURIComponent(item.run_id)}`} className="btn btn--sm btn--ghost">
            Open run
          </Link>
        )}
        <span className="toolbar__spacer" />
        {scope === 'mine' && isOpen(item) && (
          <button type="button" className="btn btn--sm btn--ghost" disabled={toggling} onClick={() => void onToggleRead(item, item.is_read === false)}>
            {item.is_read === false ? 'Mark read' : 'Mark unread'}
          </button>
        )}
        <button type="button" className="btn btn--sm btn--ghost btn--icon" aria-label="Close pane" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <div className="pane__body">
        <div className="pane__head">
          <div className="eyebrow">{nameOf(item.factory_uid)}</div>
          <h2 className="pane__title">{item.title || 'Untitled'}</h2>
        </div>
        <NotificationPanel items={[item]} onChanged={onChanged} />
        {!isOpen(item) && (
          <p className="muted">
            This notification is resolved and leaves the inbox. <Link to={`/tasks/${encodeURIComponent(item.factory_task_uid)}`}>Open the task</Link> to follow the work.
          </p>
        )}
      </div>
    </aside>
  );
}

export function InboxPage() {
  useTitle('Inbox');
  const { factories } = useFactories();
  const [params, update] = useUrlState();
  const scope = parseScope(params.get('scope'));
  const factory = params.get('factory') ?? '';
  const selectedUid = params.get('item') ?? '';

  const query = useApi(`inbox:${scope}:${factory}`, (signal) => api.inbox(scope, factory || undefined, signal), { keepPrevious: true });
  const { setData } = query;
  const refetchSoon = useDebouncedCallback(query.refetch, 500);
  useLiveEvent((event) => {
    if (event.type === 'notification' || event.type === 'task') refetchSoon();
  });

  // A notification resolved from the pane drops out of the listing; keep showing it until the pane closes.
  const seen = useRef(new Map<string, FactoryInboxItem>());
  const [patched, setPatched] = useState<FactoryInboxItem | undefined>(undefined);
  useEffect(() => {
    for (const i of query.data ?? []) seen.current.set(i.notification_uid, i);
  }, [query.data]);
  useEffect(() => setPatched(undefined), [selectedUid]);

  const items = query.data ?? [];
  const listed = items.find((i) => i.notification_uid === selectedUid);
  const selected = selectedUid ? (patched?.notification_uid === selectedUid ? patched : (listed ?? seen.current.get(selectedUid))) : undefined;
  const unread = scope === 'mine' ? items.filter((i) => i.is_read === false) : [];

  const patch = (item: FactoryInboxItem) => {
    seen.current.set(item.notification_uid, item);
    if (item.notification_uid === selectedUid) setPatched(item);
    setData((list) => (isOpen(item) ? upsertBy(list, { ...list.find((i) => i.notification_uid === item.notification_uid), ...item }, notificationKey) : list.filter((i) => i.notification_uid !== item.notification_uid)));
    refetchSoon();
  };

  // The team view says whose each notification is; names come from the member list.
  const users = useUsers();
  const userName = (uid: string) => users.data?.find((u) => u.uid === uid)?.display_name;

  const mark = useAction(async (uids: string[], read: boolean) => {
    const res = read ? await api.markNotificationsRead(uids) : await api.markNotificationsUnread(uids);
    const ok = new Set((res.outcomes ?? []).filter((o) => o.ok).map((o) => o.notification_uid));
    if (!read) for (const uid of ok) forgetRead(uid);
    setData((list) => list.map((i) => (ok.has(i.notification_uid) ? { ...i, is_read: read } : i)));
    setPatched((p) => (p && ok.has(p.notification_uid) ? { ...p, is_read: read } : p));
    return res;
  });

  return (
    <Page fill>
      <div className="inbox">
        <div className="inbox__top">
          <PageHeader title="Inbox" meta={<span className="muted">Questions, reviews and stuck work waiting for a person. Resolving one removes it from the inbox.</span>} />
          <div className="toolbar">
            <ScopeToggle value={scope} onChange={(s) => update({ scope: s === 'mine' ? null : s, item: null })} label="Whose notifications" />
            <span className="muted">
              {query.data === undefined
                ? ''
                : scope === 'mine'
                  ? `${plural(items.length, 'open notification')} · ${unread.length} unread`
                  : `${plural(items.length, 'open notification')} across the team`}
            </span>
            <div className="toolbar__spacer" />
            {scope === 'mine' && unread.length > 0 && (
              <button type="button" className="btn btn--sm" disabled={mark.busy} onClick={() => void mark.run(unread.map((i) => i.notification_uid), true)}>
                <Icon name="check" size={14} /> Mark all read
              </button>
            )}
            <label>
              <span className="sr-only">Factory</span>
              <select className="input input--sm" value={factory} onChange={(e) => update({ factory: e.target.value, item: null })}>
                <option value="">All factories</option>
                {factories.map((f) => (
                  <option key={f.uid} value={f.uid}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <FormError error={mark.error} />
        </div>

        <div className="inbox__split">
          <div className={query.stale ? 'inbox__list is-refreshing' : 'inbox__list'}>
            <Async query={query} label="Loading inbox">
              {(list) =>
                list.length === 0 ? (
                  <EmptyState
                    icon="inbox"
                    title={scope === 'mine' ? 'Nothing is waiting for you' : 'Nothing is waiting for anyone'}
                    action={
                      scope === 'mine' ? (
                        <button type="button" className="btn btn--sm" onClick={() => update({ scope: 'team', item: null })}>
                          Show the team's inbox
                        </button>
                      ) : undefined
                    }
                  >
                    {scope === 'mine'
                      ? 'Notifications are addressed to whoever started the task. When an agent asks a question or hands off a review on your work, it appears here.'
                      : 'No agent is waiting on a question, a review or a decision.'}
                  </EmptyState>
                ) : (
                  <ul className="inbox-list">
                    {list.map((item) => (
                      <Row
                        key={item.notification_uid}
                        item={item}
                        scope={scope}
                        userName={userName}
                        selected={item.notification_uid === selectedUid}
                        onSelect={() => update({ item: item.notification_uid === selectedUid ? null : item.notification_uid })}
                      />
                    ))}
                  </ul>
                )
              }
            </Async>
          </div>
          {selected && (
            <ItemPane
              key={selected.notification_uid}
              item={selected}
              scope={scope}
              toggling={mark.busy}
              onClose={() => update({ item: null })}
              onChanged={patch}
              onToggleRead={async (item, read) => {
                // An unread notification cannot sit open (opening is what marks it read), so the pane closes first.
                if (!read) update({ item: null });
                await mark.run([item.notification_uid], read);
              }}
            />
          )}
        </div>
      </div>
    </Page>
  );
}
