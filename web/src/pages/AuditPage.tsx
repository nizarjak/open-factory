/** The audit trail: every change made through the API, who made it, and whether the server accepted it. */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { AuditEntry } from '../types';
import { api, type AuditPage as AuditPageData } from '../api/api';
import { Pill } from '../components/StatePill';
import { Async, EmptyState, FormError, Page, PageHeader } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { isAdmin, useMe, useUsers } from '../hooks/useTeam';
import { useUrlState } from '../hooks/useUrlState';
import { absoluteTime, formatCount } from '../lib/format';
import { useFactories } from '../state/factories';

/** Entries fetched per page; "Load more" follows the cursor. */
const PAGE = 100;

const ACTOR_TYPE: Record<string, string> = { service_account: 'service account', agent: 'agent' };

const STATUS_TEXT: Record<number, string> = {
  400: 'Invalid request',
  401: 'Not signed in',
  402: 'Budget used up',
  403: 'Not authorized',
  404: 'Not found',
  409: 'Conflict',
  422: 'Rejected as invalid',
  429: 'Rate limited',
};

/** An entry is a refusal when the server answered with an error: the change did not happen. */
const refused = (e: AuditEntry) => e.status >= 400;

function Status({ entry }: { entry: AuditEntry }) {
  if (!refused(entry)) {
    return (
      <Pill tone="ok" title="The server accepted the change">
        {entry.status}
      </Pill>
    );
  }
  const why = STATUS_TEXT[entry.status] ?? (entry.status >= 500 ? 'Server error' : 'Refused');
  return (
    <Pill tone="fail" title="The server refused this request: nothing was changed">
      {entry.status} · {why}
    </Pill>
  );
}

function AuditTable({ entries, showFactory }: { entries: AuditEntry[]; showFactory: boolean }) {
  const { byUid, nameOf } = useFactories();
  return (
    <div className="table-wrap">
      <table className="table audit-table">
        <thead>
          <tr>
            <th scope="col">When</th>
            <th scope="col">Who</th>
            <th scope="col">Method</th>
            <th scope="col">Path</th>
            <th scope="col">Status</th>
            {showFactory && <th scope="col">Factory</th>}
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.id} className={refused(e) ? 'row--flag audit-row--refused' : undefined}>
              <td className="audit-table__when">
                <time dateTime={e.at}>{absoluteTime(e.at)}</time>
              </td>
              <td>
                {e.actor.display_name || <code title={e.actor.uid}>{e.actor.uid}</code>}
                {e.actor.type !== 'user' && <span className="type-tag audit-table__type">{ACTOR_TYPE[e.actor.type] ?? e.actor.type}</span>}
              </td>
              <td>
                <code className={`audit-method audit-method--${e.method.toLowerCase()}`}>{e.method}</code>
              </td>
              <td className="audit-table__path">
                <code>{e.path}</code>
              </td>
              <td>
                <Status entry={e} />
              </td>
              {showFactory && (
                <td>
                  {e.factory_uid ? (
                    byUid(e.factory_uid) ? (
                      <Link to={`/f/${encodeURIComponent(e.factory_uid)}`}>{nameOf(e.factory_uid)}</Link>
                    ) : (
                      <code title="This factory is no longer loaded">{e.factory_uid}</code>
                    )
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AuditPage() {
  useTitle('Audit');
  const me = useMe();
  const admin = isAdmin(me.data);
  const { factories } = useFactories();
  // Only an admin can read other people's entries (the server ignores `actor_uid` from anyone else), so only an admin gets the filter.
  const knownAdmin = me.data?.team_role === 'ADMIN';
  const users = useUsers();
  const [params, update] = useUrlState();
  const factory = params.get('factory') ?? '';
  const actor = knownAdmin ? (params.get('actor') ?? '') : '';
  const onlyRefused = params.get('refused') === 'only';

  const filterKey = `${factory}:${actor}`;
  const query = useApi(`audit:${filterKey}`, (signal) => api.audit({ limit: PAGE, factory_uid: factory || undefined, actor_uid: actor || undefined }, signal), { keepPrevious: true });
  // Older pages, loaded with "Load more". They belong to one set of filters and are dropped with it.
  const [older, setOlder] = useState<{ key: string; entries: AuditEntry[]; next: string | undefined } | undefined>(undefined);
  const extra = older?.key === filterKey ? older : undefined;
  const nextCursor = extra ? extra.next : query.data?.page_info?.has_next_page ? query.data.page_info.next_cursor : undefined;
  const more = useAction(async (cursor: string, key: string) => {
    const res: AuditPageData = await api.audit({ limit: PAGE, cursor, factory_uid: factory || undefined, actor_uid: actor || undefined });
    setOlder((prev) => ({
      key,
      entries: [...(prev?.key === key ? prev.entries : []), ...(res.entries ?? [])],
      next: res.page_info?.has_next_page ? res.page_info.next_cursor : undefined,
    }));
  });

  return (
    <Page wide>
      <PageHeader
        title="Audit"
        meta={
          <span className="muted">
            Every change asked of this server through its API, newest first: who asked, what for, and whether it was accepted. Request bodies are not recorded.
            {me.data && !admin && ' You see your own entries; a team admin sees everyone’s.'}
          </span>
        }
      />
      <div className="toolbar">
        <label className="toolbar__field">
          <span className="toolbar__label">Factory</span>
          <select className="input input--sm" value={factory} onChange={(e) => update({ factory: e.target.value || null })}>
            <option value="">All factories</option>
            {factory && !factories.some((f) => f.uid === factory) && <option value={factory}>{factory}</option>}
            {factories.map((f) => (
              <option key={f.uid} value={f.uid}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        {knownAdmin && (
          <label className="toolbar__field">
            <span className="toolbar__label">Who</span>
            <select className="input input--sm" value={actor} onChange={(e) => update({ actor: e.target.value || null })}>
              <option value="">Everyone</option>
              {actor && !(users.data ?? []).some((u) => u.uid === actor) && <option value={actor}>{actor}</option>}
              {(users.data ?? []).map((u) => (
                <option key={u.uid} value={u.uid}>
                  {u.display_name}
                  {u.service_account ? ' (service account)' : ''}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="toolbar__spacer" />
        <label className="check" title="Filters the entries already loaded; use Load more to look further back">
          <input type="checkbox" checked={onlyRefused} onChange={(e) => update({ refused: e.target.checked ? 'only' : null })} />
          Refused only
        </label>
      </div>

      <div className={query.stale ? 'is-refreshing' : undefined}>
        <Async query={query} label="Loading the audit trail">
          {(data) => {
            // The first page is refetched in the background; an older page may repeat an entry, so the first copy wins.
            const seen = new Set<string>();
            const all = [...(data.entries ?? []), ...(extra?.entries ?? [])].filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
            const entries = onlyRefused ? all.filter(refused) : all;
            const refusedCount = all.filter(refused).length;
            const loadMore = nextCursor && (
              <button type="button" className="btn btn--sm" disabled={more.busy} onClick={() => void more.run(nextCursor, filterKey)}>
                {more.busy ? 'Loading…' : 'Load more'}
              </button>
            );
            if (entries.length === 0) {
              return (
                <>
                  <EmptyState
                    icon="info"
                    title={onlyRefused && all.length > 0 ? `None of the ${formatCount(all.length)} loaded entries was refused` : factory || actor ? 'No changes match these filters' : 'No changes recorded yet'}
                    action={
                      <>
                        {(factory || actor || onlyRefused) && (
                          <button type="button" className="btn btn--sm" onClick={() => update({ factory: null, actor: null, refused: null })}>
                            Clear filters
                          </button>
                        )}
                        {loadMore}
                      </>
                    }
                  >
                    An entry is written for each request that creates, changes or deletes something. Reading is not recorded.
                  </EmptyState>
                  <FormError error={more.error} />
                </>
              );
            }
            return (
              <>
                <AuditTable entries={entries} showFactory={!factory} />
                <p className="table-note">
                  {formatCount(all.length)} {all.length === 1 ? 'entry' : 'entries'} loaded{nextCursor ? ' (the most recent)' : ''}, {formatCount(refusedCount)} refused.{' '}
                  <span className="audit-legend">
                    <span className="audit-legend__mark" aria-hidden="true" /> A marked row was refused by the server: nothing changed.
                  </span>{' '}
                  {loadMore}
                </p>
                <FormError error={more.error} />
              </>
            );
          }}
        </Async>
      </div>
    </Page>
  );
}
