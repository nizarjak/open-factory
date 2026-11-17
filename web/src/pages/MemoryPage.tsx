/** What a factory's agents remember across tasks: its stores, the memories in them, and search. */
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { MemoryStoreView, MemoryView } from '../types';
import { api, type TeamMemoryStore } from '../api/api';
import { Icon } from '../components/Icon';
import { ROLE_LABEL } from '../components/Roles';
import { Pill } from '../components/StatePill';
import { Async, ConfirmButton, EmptyState, FormError, Page, PageHeader, Section, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useFactoryRole } from '../hooks/useTeam';
import { useUrlState } from '../hooks/useUrlState';
import { plural, shortId } from '../lib/format';
import { useFactory } from './FactoryLayout';

type Access = MemoryStoreView['access'];
const ACCESS_LABEL: Record<Access, string> = { read_write: 'Read and write', read_only: 'Read-only' };

function AccessPill({ access }: { access: Access }) {
  return (
    <Pill tone={access === 'read_write' ? 'ok' : 'queued'} title={access === 'read_write' ? 'Agents of this factory can search it and add to it' : 'Agents of this factory can search it but not change it'}>
      {ACCESS_LABEL[access] ?? access}
    </Pill>
  );
}

// ---------------------------------------------------------------- stores

/** Access and instructions of a team store on this factory: attaching it, or changing how it is attached. */
function AttachmentFields({
  access,
  instructions,
  disabled,
  onAccess,
  onInstructions,
}: {
  access: Access;
  instructions: string;
  disabled: boolean;
  onAccess: (a: Access) => void;
  onInstructions: (s: string) => void;
}) {
  return (
    <>
      <label className="field">
        <span className="field__label">Access</span>
        <select className="input" value={access} disabled={disabled} onChange={(e) => onAccess(e.target.value === 'read_only' ? 'read_only' : 'read_write')}>
          <option value="read_write">{ACCESS_LABEL.read_write}: agents search it and add to it</option>
          <option value="read_only">{ACCESS_LABEL.read_only}: agents search it</option>
        </select>
      </label>
      <label className="field">
        <span className="field__label">Instructions</span>
        <textarea
          className="input"
          rows={3}
          required
          disabled={disabled}
          value={instructions}
          onChange={(e) => onInstructions(e.target.value)}
          placeholder="How agents should use this store, e.g. “Company-wide engineering conventions. Search it before choosing a library; do not record task details.”"
        />
        <span className="field__hint">Required. Every run of this factory is told this next to the store’s name.</span>
      </label>
    </>
  );
}

function StoreRow({ store, factoryUid, canEdit, onChanged }: { store: MemoryStoreView; factoryUid: string; canEdit: boolean; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [access, setAccess] = useState<Access>(store.access);
  const [instructions, setInstructions] = useState(store.instructions);
  const save = useAction(() => api.attachMemoryStore(factoryUid, store.uid, { access, instructions: instructions.trim() }));
  const detach = useAction(async () => {
    await api.detachMemoryStore(factoryUid, store.uid);
    return true;
  });
  return (
    <>
      <tr>
        <td>
          <strong>{store.name}</strong>{' '}
          {store.automatic ? (
            <span className="type-tag" title="Created with the factory and shared by all its agents">
              automatic
            </span>
          ) : (
            <span className="type-tag" title="A team store, attached to this factory">
              {store.owner_type === 'service_account' ? 'service account store' : 'team store'}
            </span>
          )}
          {store.description && <div className="muted">{store.description}</div>}
        </td>
        <td>
          <AccessPill access={store.access} />
        </td>
        <td className="memory-instructions">{store.instructions || <span className="muted">—</span>}</td>
        <td className="row-actions">
          {!store.automatic && (
            <>
              <button
                type="button"
                className="btn btn--sm"
                disabled={!canEdit}
                aria-expanded={editing}
                onClick={() => {
                  setAccess(store.access);
                  setInstructions(store.instructions);
                  save.reset();
                  setEditing((e) => !e);
                }}
              >
                {editing ? 'Close' : 'Edit'}
              </button>
              <ConfirmButton
                confirmLabel="Confirm detach"
                busy={detach.busy}
                disabled={!canEdit}
                onConfirm={async () => {
                  if (await detach.run()) onChanged();
                }}
              >
                Detach
              </ConfirmButton>
            </>
          )}
        </td>
      </tr>
      {(editing || detach.error) && (
        <tr className="row--detail">
          <td colSpan={4}>
            <FormError error={detach.error} />
            {editing && (
              <form
                className="form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!instructions.trim() || save.busy) return;
                  if (await save.run()) {
                    setEditing(false);
                    onChanged();
                  }
                }}
              >
                <AttachmentFields access={access} instructions={instructions} disabled={!canEdit} onAccess={setAccess} onInstructions={setInstructions} />
                <FormError error={save.error} />
                <div className="form__actions">
                  <button type="submit" className="btn btn--sm btn--primary" disabled={!canEdit || !instructions.trim() || save.busy}>
                    {save.busy ? 'Saving…' : 'Save'}
                  </button>
                  <button type="button" className="btn btn--sm btn--ghost" onClick={() => setEditing(false)}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

/** Attach one of the team's stores to this factory; a new team store can be created on the way. */
function AttachStore({ factoryUid, attached, canEdit, onChanged }: { factoryUid: string; attached: readonly MemoryStoreView[]; canEdit: boolean; onChanged: () => void }) {
  const teamStores = useApi('memory-stores', (signal) => api.memoryStores(signal));
  const { setData } = teamStores;
  const available = (teamStores.data ?? []).filter((s) => !attached.some((a) => a.uid === s.uid));
  const [picked, setPicked] = useState('');
  const storeUid = available.some((s) => s.uid === picked) ? picked : (available[0]?.uid ?? '');
  const [access, setAccess] = useState<Access>('read_write');
  const [instructions, setInstructions] = useState('');
  const attach = useAction(() => api.attachMemoryStore(factoryUid, storeUid, { access, instructions: instructions.trim() }));

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const create = useAction(() => api.createMemoryStore({ name: name.trim(), description: description.trim() || undefined }));

  const onAttach = async (e: FormEvent) => {
    e.preventDefault();
    if (!storeUid || !instructions.trim() || attach.busy) return;
    if (!(await attach.run())) return;
    setInstructions('');
    setAccess('read_write');
    onChanged();
  };
  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || create.busy) return;
    const store: TeamMemoryStore | undefined = await create.run();
    if (!store) return;
    setData((list) => [...list.filter((s) => s.uid !== store.uid), store]);
    setPicked(store.uid);
    setName('');
    setDescription('');
  };

  return (
    <div className="memory-attach">
      <form className="form" onSubmit={(e) => void onAttach(e)}>
        <h3 className="eyebrow">Attach a team store</h3>
        <label className="field">
          <span className="field__label">Store</span>
          <select className="input" value={storeUid} disabled={!canEdit || available.length === 0} onChange={(e) => setPicked(e.target.value)}>
            {available.length === 0 && <option value="">{teamStores.data === undefined ? 'Loading…' : (teamStores.data.length === 0 ? 'No team stores yet: create one' : 'Every team store is attached')}</option>}
            {available.map((s) => (
              <option key={s.uid} value={s.uid}>
                {s.name}
                {s.description ? ` — ${s.description}` : ''}
              </option>
            ))}
          </select>
        </label>
        <AttachmentFields access={access} instructions={instructions} disabled={!canEdit || !storeUid} onAccess={setAccess} onInstructions={setInstructions} />
        <FormError error={teamStores.error} />
        <FormError error={attach.error} />
        <div className="form__actions">
          <button type="submit" className="btn btn--sm btn--primary" disabled={!canEdit || !storeUid || !instructions.trim() || attach.busy}>
            {attach.busy ? 'Attaching…' : 'Attach store'}
          </button>
        </div>
      </form>
      <form className="form" onSubmit={(e) => void onCreate(e)}>
        <h3 className="eyebrow">New team store</h3>
        <label className="field">
          <span className="field__label">Name</span>
          <input className="input" required disabled={!canEdit} value={name} onChange={(e) => setName(e.target.value)} placeholder="engineering-conventions" />
        </label>
        <label className="field">
          <span className="field__label">
            Description <span className="field__optional">optional</span>
          </span>
          <input className="input" disabled={!canEdit} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What belongs in it" />
        </label>
        <span className="field__hint">A team store belongs to the team, not to this factory: attach it to each factory that should use it.</span>
        <FormError error={create.error} />
        <div className="form__actions">
          <button type="submit" className="btn btn--sm" disabled={!canEdit || !name.trim() || create.busy}>
            <Icon name="plus" size={14} /> {create.busy ? 'Creating…' : 'Create store'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- memories

/** Who wrote a memory: an agent during a run, or a person through this page or the API. */
function WrittenBy({ memory, factoryUid }: { memory: MemoryView; factoryUid: string }) {
  if (memory.agent || memory.run_id) {
    return (
      <span>
        {memory.agent ? (
          <>
            agent <Link to={`/f/${encodeURIComponent(factoryUid)}/agents?agent=${encodeURIComponent(memory.agent)}`}>{memory.agent}</Link>
          </>
        ) : (
          'an agent'
        )}
        {memory.run_id && (
          <>
            {' '}
            in run{' '}
            <Link to={`/runs/${encodeURIComponent(memory.run_id)}`} title={memory.run_id}>
              <code>{shortId(memory.run_id)}</code>
            </Link>
          </>
        )}
      </span>
    );
  }
  return <span>{memory.author || 'unknown'}</span>;
}

function MemoryItem({ memory, factoryUid, writable, canEdit, onDeleted }: { memory: MemoryView; factoryUid: string; /** Its store is read and write for this factory. */ writable: boolean; canEdit: boolean; onDeleted: () => void }) {
  const remove = useAction(async () => {
    await api.deleteMemory(factoryUid, memory.id);
    return true;
  });
  return (
    <li className="memory">
      <div className="memory__head">
        <strong className="memory__title">{memory.title || <span className="muted">Untitled</span>}</strong>
        {memory.relevance !== undefined && (
          <span className="type-tag" title="How close this memory is to the search text: the cosine similarity of their embeddings, from 0 to 1">
            relevance {memory.relevance.toFixed(2)}
          </span>
        )}
        <span className="memory__spacer" />
        <ConfirmButton
          className="btn btn--sm btn--ghost"
          confirmLabel="Confirm delete"
          busy={remove.busy}
          disabled={!canEdit || !writable}
          onConfirm={async () => {
            if (await remove.run()) onDeleted();
          }}
        >
          <Icon name="trash" size={14} /> Delete
        </ConfirmButton>
      </div>
      <p className="memory__text">{memory.text}</p>
      <div className="memory__meta">
        {(memory.tags ?? []).length > 0 && (
          <span className="tag-list">
            {memory.tags.map((t) => (
              <code key={t} className="tag">
                {t}
              </code>
            ))}
          </span>
        )}
        <span className="muted">
          Written by <WrittenBy memory={memory} factoryUid={factoryUid} /> · <TimeAgo ts={memory.created_at} />
          {memory.updated_at !== memory.created_at && (
            <>
              {' '}
              · updated <TimeAgo ts={memory.updated_at} />
            </>
          )}
          {memory.store && <> · in {memory.store}</>}
          {!writable && ' (read-only here)'}
        </span>
      </div>
      <FormError error={remove.error} />
    </li>
  );
}

function AddMemory({ factoryUid, stores, canEdit, onAdded }: { factoryUid: string; stores: readonly MemoryStoreView[]; canEdit: boolean; onAdded: () => void }) {
  const writable = stores.filter((s) => s.access === 'read_write');
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [tags, setTags] = useState('');
  const [picked, setPicked] = useState('');
  const storeUid = writable.some((s) => s.uid === picked) ? picked : (writable[0]?.uid ?? '');
  const tagList = tags
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const add = useAction(() => api.addMemory(factoryUid, { text: text.trim(), title: title.trim() || undefined, tags: tagList.length ? tagList : undefined, store_uid: storeUid || undefined }));

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim() || add.busy) return;
    if (!(await add.run())) return;
    setText('');
    setTitle('');
    setTags('');
    onAdded();
  };

  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)}>
      <label className="field">
        <span className="field__label">Memory</span>
        <textarea
          className="input"
          rows={4}
          required
          maxLength={8000}
          disabled={!canEdit}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="A durable fact in a few self-contained sentences: how the repository is built and tested, a convention, a pitfall, a decision and its reason."
        />
        <span className="field__hint">Agents find it by meaning when they search, and the closest ones are recalled at the start of a run. Never put secrets here.</span>
      </label>
      <div className="form__row">
        <label className="field">
          <span className="field__label">
            Title <span className="field__optional">optional</span>
          </span>
          <input className="input" disabled={!canEdit} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Integration tests need the database container" />
        </label>
        <label className="field">
          <span className="field__label">
            Tags <span className="field__optional">optional, comma-separated</span>
          </span>
          <input className="input" disabled={!canEdit} value={tags} onChange={(e) => setTags(e.target.value)} placeholder="testing, ci" />
        </label>
        {writable.length > 1 && (
          <label className="field">
            <span className="field__label">Store</span>
            <select className="input" value={storeUid} disabled={!canEdit} onChange={(e) => setPicked(e.target.value)}>
              {writable.map((s) => (
                <option key={s.uid} value={s.uid}>
                  {s.name}
                  {s.automatic ? ' (automatic)' : ''}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {tagList.length > 10 && <span className="field__hint field__hint--warn">Only the first 10 tags are kept.</span>}
      <FormError error={add.error} />
      <div className="form__actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={!canEdit || !text.trim() || add.busy}>
          {add.busy ? 'Adding…' : 'Add memory'}
        </button>
      </div>
    </form>
  );
}

export function MemoryPage() {
  const factory = useFactory();
  useTitle(`Memory · ${factory.name}`);
  const { role, canEdit, me } = useFactoryRole(factory.uid);
  const [params, update] = useUrlState();
  const q = params.get('q')?.trim() ?? '';
  // The box follows typing at once; the URL (and the search) follow a moment later.
  const [draft, setDraft] = useState(q);
  // Follow the URL when it changes from elsewhere (back, a link), but not while it only catches up with typing.
  useEffect(() => setDraft((d) => (d.trim() === q ? d : q)), [q]);
  const commit = useDebouncedCallback(() => update({ q: draft.trim() || null }), 350);

  const query = useApi(`memory:${factory.uid}:${q}`, (signal) => api.memory(factory.uid, q || undefined, signal), { keepPrevious: true });
  const stores = query.data?.stores ?? [];
  const writableUids = new Set(stores.filter((s) => s.access === 'read_write').map((s) => s.uid));

  return (
    <Page>
      <PageHeader
        eyebrow={factory.name}
        title="Memory"
        meta={<span className="muted">What this factory’s agents have learned and carry from one task to the next. Agents search it and add to it during runs; you can do both here.</span>}
      />
      {role === 'USER' && (
        <div className="banner" role="note">
          <Icon name="lock" size={14} />
          <span>
            Editing memory needs the {ROLE_LABEL.EDITOR} role on this factory. You are signed in as <strong>{me?.user.display_name || me?.user.email || me?.user.uid}</strong> ({ROLE_LABEL.USER}), so this page is
            read-only.
          </span>
        </div>
      )}

      <Section title="Stores" count={query.data ? stores.length : undefined} flush={!!query.data}>
        <Async query={query} label="Loading memory">
          {(data) => (
            <>
              <div className="table-wrap">
                <table className="table table--top">
                  <thead>
                    <tr>
                      <th scope="col">Store</th>
                      <th scope="col">Access</th>
                      <th scope="col">Instructions to agents</th>
                      <th scope="col">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.stores.map((s) => (
                      <StoreRow key={`${s.uid}:${s.access}:${s.instructions}`} store={s} factoryUid={factory.uid} canEdit={canEdit} onChanged={query.refetch} />
                    ))}
                  </tbody>
                </table>
              </div>
              <AttachStore factoryUid={factory.uid} attached={data.stores} canEdit={canEdit} onChanged={query.refetch} />
            </>
          )}
        </Async>
      </Section>

      <Section
        title={q ? 'Search results' : 'Memories'}
        count={query.data?.memories.length}
        flush={!!query.data}
        actions={
          <label className="search memory-search">
            <Icon name="search" size={14} />
            <span className="sr-only">Search memory by meaning</span>
            <input
              className="search__input"
              type="search"
              placeholder="Search by meaning…"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                commit();
              }}
            />
          </label>
        }
      >
        <Async query={query} label="Loading memory">
          {(data) =>
            data.memories.length === 0 ? (
              q ? (
                <EmptyState compact title="Nothing in memory is close to that">
                  Search compares meaning, not exact words. Try describing the situation an agent would be in.{' '}
                  <button type="button" className="link-btn" onClick={() => update({ q: null })}>
                    Show everything
                  </button>
                </EmptyState>
              ) : (
                <EmptyState compact title="Nothing remembered yet">
                  Agents record durable facts here as they work. You can add one below.
                </EmptyState>
              )
            ) : (
              <>
                <ul className={query.stale ? 'memory-list is-refreshing' : 'memory-list'}>
                  {data.memories.map((m) => (
                    <MemoryItem key={m.id} memory={m} factoryUid={factory.uid} writable={writableUids.has(m.store_uid)} canEdit={canEdit} onDeleted={query.refetch} />
                  ))}
                </ul>
                {q && (
                  <p className="muted memory-note">
                    The {plural(data.memories.length, 'closest memory', 'closest memories')} to “{q}”, best first (at most 20).{' '}
                    <button type="button" className="link-btn" onClick={() => update({ q: null })}>
                      Show everything
                    </button>
                  </p>
                )}
              </>
            )
          }
        </Async>
      </Section>

      <Section title="Add a memory">
        <AddMemory
          factoryUid={factory.uid}
          stores={stores}
          canEdit={canEdit}
          onAdded={() => {
            // Leave the search so the new memory is on screen, at the top of the list.
            if (q) update({ q: null });
            else query.refetch();
          }}
        />
      </Section>
    </Page>
  );
}
