/**
 * Definition: the factory's files. A definition this server manages is edited
 * in the browser: edits live in local drafts until Save, which sends only what
 * changed (with an optional commit message); a rejected save (422) writes nothing
 * and keeps every draft, with the problems shown per file. Its History lists the
 * commits and can restore one. A definition managed in GitHub is read-only here.
 * The files are a tree with collapsible folders and a search over paths and contents
 * (drafts included); opening a search result scrolls the editor to the first match.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useBlocker } from 'react-router-dom';
import type { DefinitionFile, Diagnostic, FactoryDefinitionView } from '../types';
import { api } from '../api/api';
import { diagnosticsOf } from '../api/client';
import { ApiProblems, DiagnosticItem } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { ManagedInGitHubNotice } from '../components/ManagedNotice';
import { ConfirmButton, EmptyState, ErrorState, FormError, Loading, Page, PageHeader, Tabs, TimeAgo, type TabDef } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { plural } from '../lib/format';
import { isManagedInGitHub } from '../state/factories';
import { ancestorsOf, buildTree, FileTree, folderPaths, searchFiles } from './definition/FileTree';
import { HistoryView } from './definition/HistoryView';
import { useDefinition, useDefinitionControls, useFactory } from './FactoryLayout';

/** Diagnostics name files relative to the factory; tolerate absolute or prefixed forms. */
function diagnosticMatches(d: Diagnostic, path: string): boolean {
  if (!d.file) return false;
  const file = d.file.replace(/\\/g, '/').replace(/^\.\//, '');
  return file === path || file.endsWith(`/${path}`);
}

/** Folders closed in the file tree, remembered per factory in this browser. */
function collapsedKey(factoryUid: string): string {
  return `wf.definition.collapsed.${factoryUid}`;
}

function readCollapsed(factoryUid: string): Set<string> {
  try {
    const list: unknown = JSON.parse(window.localStorage.getItem(collapsedKey(factoryUid)) ?? '[]');
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

// ---------------------------------------------------------------- editor

interface Jump {
  path: string;
  /** Character range to bring into view. */
  start: number;
  end: number;
  /** Changes with every request, so asking for the same place twice scrolls again. */
  seq: number;
}

function Editor({ path, value, readOnly, deleted, jump, onChange, onSave }: { path: string; value: string; readOnly: boolean; /** Marked for deletion on save. */ deleted?: boolean; /** A search result to scroll to. */ jump?: Jump; onChange: (value: string) => void; onSave: () => void }) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  // Opening a file from a search result scrolls to the match and selects it, without taking focus from the tree.
  const jumpSeq = jump && jump.path === path ? jump.seq : undefined;
  useEffect(() => {
    const ta = ref.current;
    if (!ta || !jump || jumpSeq === undefined) return;
    const lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 19;
    const line = ta.value.slice(0, jump.start).split('\n').length - 1;
    ta.setSelectionRange(jump.start, Math.min(jump.end, ta.value.length));
    ta.scrollTop = Math.max(0, (line - 3) * lineHeight);
    ta.scrollLeft = 0;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpSeq, path]);

  /** Replaces [start, end) with `text` (empty text deletes the range). */
  const replaceRange = (ta: HTMLTextAreaElement, text: string, start: number, end: number) => {
    ta.setSelectionRange(start, end);
    // execCommand keeps the browser's undo history intact; fall back if it is unavailable.
    const done = text === '' ? document.execCommand('delete') : document.execCommand('insertText', false, text);
    if (!done) {
      ta.setRangeText(text, start, end, 'end');
      onChange(ta.value);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const ta = e.currentTarget;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      onSave();
      return;
    }
    if (e.key === 'Escape') {
      // Tab is captured for indentation, so Escape is the keyboard way out of the editor.
      ta.blur();
      return;
    }
    if (e.key !== 'Tab' || e.altKey || e.metaKey || e.ctrlKey || readOnly) return;
    e.preventDefault();
    const { selectionStart: start, selectionEnd: end, value: text } = ta;
    if (!e.shiftKey) {
      replaceRange(ta, '  ', start, end);
      return;
    }
    // Shift+Tab: remove up to two leading spaces from the current line.
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    const lead = /^ {1,2}/.exec(text.slice(lineStart))?.[0].length ?? 0;
    if (lead === 0) return;
    replaceRange(ta, '', lineStart, lineStart + lead);
    const caret = Math.max(lineStart, start - lead);
    ta.setSelectionRange(caret, Math.max(caret, end - lead));
  };

  return (
    <textarea
      key={path}
      ref={ref}
      className={deleted ? 'editor__textarea editor__textarea--deleted' : 'editor__textarea'}
      aria-label={`Contents of ${path}`}
      aria-describedby="editor-hint"
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      wrap="off"
      readOnly={readOnly}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
    />
  );
}

// ---------------------------------------------------------------- page

function validateNewPath(path: string, existing: Set<string>): string {
  if (!path) return 'Enter a path, for example agents/reviewer/agent.md.';
  if (path.startsWith('/') || path.includes('\\')) return 'Use a relative path with forward slashes.';
  if (path.split('/').some((p) => p === '..' || p === '.' || p === '')) return 'The path cannot contain empty, "." or ".." segments.';
  if (existing.has(path)) return 'A file with this path already exists.';
  return '';
}

type ViewId = 'files' | 'history';
const VIEWS: TabDef<ViewId>[] = [
  { id: 'files', label: 'Files' },
  { id: 'history', label: 'History' },
];

export function DefinitionPage() {
  const factory = useFactory();
  const definition = useDefinition();
  const { setDefinition } = useDefinitionControls();
  useTitle(`Definition · ${factory.name}`);
  const [params, update] = useUrlState();
  /** Managed in GitHub: shown as it is, changed there by pull request. */
  const readOnly = isManagedInGitHub(factory);
  const source = factory.x_wf.definition_source;
  const valid = factory.x_wf.valid;
  // History (and restoring from it) is for definitions this server keeps.
  const view: ViewId = !readOnly && params.get('view') === 'history' ? 'history' : 'files';

  const query = useApi(`files:${factory.uid}`, async (signal) => (await api.files(factory.uid, signal)).files ?? []);
  const originals = useMemo(() => new Map((query.data ?? []).map((f) => [f.path, f.content])), [query.data]);

  /** Edited or new content by path. A path is dirty only while it differs from the original. */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [deleted, setDeleted] = useState<Set<string>>(new Set());
  /** Diagnostics from the last rejected save; they describe the drafts, not the disk. */
  const [rejected, setRejected] = useState<Diagnostic[] | undefined>(undefined);
  const [savedAt, setSavedAt] = useState<string | undefined>(undefined);
  /** Optional commit message for the next save. */
  const [message, setMessage] = useState('');
  const [newPath, setNewPath] = useState<string | null>(null);
  const [newPathError, setNewPathError] = useState('');

  const dirty = useMemo(() => {
    const set = new Set<string>();
    for (const [path, content] of Object.entries(drafts)) {
      if (originals.get(path) !== content) set.add(path);
    }
    return set;
  }, [drafts, originals]);
  const added = useMemo(() => new Set([...dirty].filter((p) => !originals.has(p))), [dirty, originals]);
  const allPaths = useMemo(() => [...new Set([...originals.keys(), ...added])], [originals, added]);
  const tree = useMemo(() => buildTree(allPaths), [allPaths]);
  const changeCount = new Set([...dirty, ...deleted]).size;

  // Selection: ?file= if it exists, else factory.yaml, else the first file.
  // Links from diagnostics may carry an absolute or differently-cased path; match loosely.
  const requested = (params.get('file') ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  const selected =
    allPaths.find((p) => p === requested) ??
    allPaths.find((p) => requested.endsWith(`/${p}`)) ??
    allPaths.find((p) => p.toLowerCase() === requested.toLowerCase()) ??
    '';
  const fallback = allPaths.includes('factory.yaml') ? 'factory.yaml' : (allPaths.slice().sort()[0] ?? '');
  const current = selected || (requested ? '' : fallback);

  // ---- tree: folders the user closed, and the search over paths and contents
  const [collapsed, setCollapsed] = useState(() => readCollapsed(factory.uid));
  const changeCollapsed = (change: (prev: Set<string>) => Set<string>) => {
    setCollapsed((prev) => {
      const next = change(prev);
      try {
        window.localStorage.setItem(collapsedKey(factory.uid), JSON.stringify([...next]));
      } catch {
        // Not persisted; fine.
      }
      return next;
    });
  };
  const toggleFolder = (folder: string) =>
    changeCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(folder)) next.delete(folder);
      else next.add(folder);
      return next;
    });
  const folders = useMemo(() => folderPaths(tree), [tree]);
  // "Collapse all" leaves the open file's folders open, so those do not count against it.
  const closable = folders.filter((f) => !ancestorsOf(current).includes(f));
  const allCollapsed = closable.length > 0 && closable.every((f) => collapsed.has(f));
  // The open file is never hidden inside a closed folder.
  useEffect(() => {
    const parents = ancestorsOf(current);
    if (!parents.some((p) => collapsed.has(p))) return;
    changeCollapsed((prev) => new Set([...prev].filter((p) => !parents.includes(p))));
    // Only when the selection changes: closing the open file's folder by hand afterwards is allowed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  const [search, setSearch] = useState('');
  const searchText = search.trim();
  const hits = useMemo(
    () => searchFiles(allPaths, (p) => drafts[p] ?? originals.get(p) ?? '', searchText),
    [allPaths, drafts, originals, searchText],
  );
  const matchTotal = hits ? [...hits.values()].reduce((n, h) => n + h.count, 0) : 0;
  const [jump, setJump] = useState<Jump | undefined>(undefined);

  const select = (path: string) => {
    const hit = hits?.get(path);
    // From a search result, the editor scrolls to the first match; otherwise it opens at the top as usual.
    const at = hit?.index;
    setJump((j) => (at === undefined ? undefined : { path, start: at, end: at + searchText.length, seq: (j?.seq ?? 0) + 1 }));
    update({ file: path }, { push: true });
  };

  // Once every edit is saved, reverted or discarded, the rejection no longer describes anything.
  const activeRejected = changeCount > 0 ? rejected : undefined;
  const diagnostics = activeRejected ?? definition.diagnostics;
  const problems = (path: string): 'error' | 'warning' | undefined => {
    const list = diagnostics.filter((d) => diagnosticMatches(d, path));
    if (list.length === 0) return undefined;
    return list.some((d) => d.severity === 'error') ? 'error' : 'warning';
  };
  const currentDiagnostics = current ? diagnostics.filter((d) => diagnosticMatches(d, current)) : [];
  const otherDiagnostics = diagnostics.filter((d) => !current || !diagnosticMatches(d, current));

  // Leaving the page with unsaved edits should not be silent.
  useEffect(() => {
    if (changeCount === 0) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [changeCount]);

  // The same goes for navigating elsewhere in the app. Switching files only
  // changes the query string, which is not blocked.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => changeCount > 0 && currentLocation.pathname !== nextLocation.pathname,
  );

  const save = useAction(async () => {
    const files: DefinitionFile[] = [...dirty].filter((p) => !deleted.has(p)).map((path) => ({ path, content: drafts[path] ?? '' }));
    // Deleting a file that was never saved is just dropping its draft.
    const removed = [...deleted].filter((p) => originals.has(p));
    return api.saveFiles(factory.uid, files, removed, message);
  });

  const onSave = async () => {
    if (readOnly || changeCount === 0 || save.busy) return;
    const updated = await save.run();
    if (!updated) return;
    setDefinition(updated);
    setMessage('');
    // Fold the saved drafts into the cached files so the editor does not flash old content.
    const savedDrafts = drafts;
    const savedDeleted = deleted;
    query.setData((files) => {
      const map = new Map(files.map((f) => [f.path, f.content]));
      for (const [path, content] of Object.entries(savedDrafts)) map.set(path, content);
      for (const path of savedDeleted) map.delete(path);
      return [...map].map(([path, content]) => ({ path, content }));
    });
    setDrafts({});
    setDeleted(new Set());
    setRejected(undefined);
    setSavedAt(new Date().toISOString());
    query.refetch();
  };

  // A rejected definition carries diagnostics; keep the drafts and show them.
  const saveError = save.error;
  const saveRejected = saveError ? diagnosticsOf(saveError) : [];
  useEffect(() => {
    if (!saveError) return;
    const list = diagnosticsOf(saveError);
    if (list.length > 0) {
      setRejected(list);
      setSavedAt(undefined);
    }
  }, [saveError]);

  const reload = useAction(() => api.reloadFactory(factory.uid));
  const onReload = async () => {
    const updated = await reload.run();
    if (!updated) return;
    setDefinition(updated);
    setRejected(undefined);
    query.refetch();
  };

  /** A restore replaced the files on the server: drop what the editor has cached. */
  const onRestored = (updated: FactoryDefinitionView) => {
    setDefinition(updated);
    setRejected(undefined);
    setSavedAt(undefined);
    query.refetch();
  };

  const onChange = (value: string) => {
    if (!current || readOnly) return;
    setSavedAt(undefined);
    setDrafts((d) => ({ ...d, [current]: value }));
  };

  const onDelete = () => {
    if (!current) return;
    if (originals.has(current)) {
      setDeleted((prev) => new Set(prev).add(current));
    } else {
      setDrafts((d) => {
        const next = { ...d };
        delete next[current];
        return next;
      });
      update({ file: null });
    }
  };

  const onRestore = () => {
    setDeleted((prev) => {
      const next = new Set(prev);
      next.delete(current);
      return next;
    });
  };

  const onRevertFile = () => {
    setDrafts((d) => {
      const next = { ...d };
      delete next[current];
      return next;
    });
  };

  const onDiscardAll = () => {
    setDrafts({});
    setDeleted(new Set());
    setRejected(undefined);
    save.reset();
  };

  const onCreate = (e: FormEvent) => {
    e.preventDefault();
    const path = (newPath ?? '').trim().replace(/^\.\//, '');
    const problem = validateNewPath(path, new Set(allPaths));
    if (problem) {
      setNewPathError(problem);
      return;
    }
    setDrafts((d) => ({ ...d, [path]: '' }));
    setNewPath(null);
    setNewPathError('');
    select(path);
  };

  const isDeleted = deleted.has(current);
  const content = current ? (drafts[current] ?? originals.get(current) ?? '') : '';
  const rejectedCount = activeRejected?.length ?? 0;

  let body;
  if (query.data === undefined) {
    body = query.error ? <ErrorState error={query.error} onRetry={query.refetch} title="Could not load the definition files" /> : <Loading label="Loading files" />;
  } else {
    body = (
      <div className="definition">
        <div className="definition__tree">
          <div className="definition__tree-head">
            <span className="eyebrow">Files</span>
            {!readOnly && (
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={() => {
                  setNewPath(newPath === null ? '' : null);
                  setNewPathError('');
                }}
              >
                <Icon name="plus" size={14} /> New file
              </button>
            )}
          </div>
          {!readOnly && newPath !== null && (
            <form className="definition__new" onSubmit={onCreate}>
              <input
                className="input input--sm input--mono"
                autoFocus
                aria-label="Path of the new file"
                aria-invalid={newPathError ? true : undefined}
                placeholder="agents/reviewer/agent.md"
                value={newPath}
                onChange={(e) => {
                  setNewPath(e.target.value);
                  setNewPathError('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setNewPath(null);
                }}
              />
              <button type="submit" className="btn btn--sm">
                Create
              </button>
              {newPathError && (
                <p className="form-error" role="alert">
                  {newPathError}
                </p>
              )}
            </form>
          )}
          {allPaths.length > 0 && (
            <div className="definition__search">
              <label className="tree-search">
                <Icon name="search" size={14} />
                <span className="sr-only">Search file names and contents</span>
                <input
                  className="tree-search__input"
                  type="search"
                  placeholder="Search names and contents"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && search) {
                      e.preventDefault();
                      setSearch('');
                    }
                  }}
                />
              </label>
              {hits ? (
                <button type="button" className="btn btn--sm btn--ghost btn--icon" aria-label="Clear search" title="Clear search" onClick={() => setSearch('')}>
                  <Icon name="x" size={14} />
                </button>
              ) : (
                closable.length > 0 && (
                  <button
                    type="button"
                    className="btn btn--sm btn--ghost btn--icon"
                    aria-label={allCollapsed ? 'Expand all folders' : 'Collapse all folders'}
                    title={allCollapsed ? 'Expand all folders' : 'Collapse all folders'}
                    // The open file's folders stay open: it should not vanish from the tree.
                    onClick={() => changeCollapsed(() => new Set(allCollapsed ? [] : closable))}
                  >
                    <Icon name={allCollapsed ? 'chevronDown' : 'chevronRight'} size={14} />
                  </button>
                )
              )}
              {hits && (
                <p className="definition__search-count" role="status">
                  {hits.size === 0
                    ? 'No file matches.'
                    : `${plural(hits.size, 'file')}${matchTotal > 0 ? ` · ${plural(matchTotal, 'match', 'matches')} in contents` : ', by name'}`}
                </p>
              )}
            </div>
          )}
          {allPaths.length === 0 ? (
            <EmptyState compact title="No files">
              {readOnly ? 'No definition files were found at this location in the repository.' : (
                <>
                  This factory folder is empty. Use New file to add <code>factory.yaml</code>.
                </>
              )}
            </EmptyState>
          ) : (
            hits?.size !== 0 && (
              <FileTree
                nodes={tree}
                selected={current}
                dirty={dirty}
                added={added}
                deleted={deleted}
                problems={problems}
                collapsed={collapsed}
                onToggle={toggleFolder}
                hits={hits}
                queryLength={searchText.length}
                onSelect={select}
              />
            )
          )}
        </div>

        <div className="definition__editor">
          {!current ? (
            <EmptyState icon="file" title={requested ? 'That file is not part of this definition' : 'Select a file'}>
              {requested ? (
                <>
                  <code>{requested}</code> does not exist here. Pick a file on the left{readOnly ? '' : ', or create it with New file'}.
                </>
              ) : (
                `Pick a file on the left to view ${readOnly ? '' : 'or edit '}it.`
              )}
            </EmptyState>
          ) : (
            <>
              <div className="editor__bar">
                <code className="editor__path">{current}</code>
                {isDeleted ? (
                  <span className="tree__status tree__status--deleted">will be deleted on save</span>
                ) : added.has(current) ? (
                  <span className="tree__status tree__status--new">new, not saved</span>
                ) : dirty.has(current) ? (
                  <span className="tree__status tree__status--modified">modified</span>
                ) : null}
                <span className="editor__spacer" />
                {readOnly ? (
                  <span className="muted">Read-only</span>
                ) : isDeleted ? (
                  <button type="button" className="btn btn--sm" onClick={onRestore}>
                    <Icon name="undo" size={14} /> Restore
                  </button>
                ) : (
                  <>
                    {dirty.has(current) && originals.has(current) && (
                      <button type="button" className="btn btn--sm btn--ghost" onClick={onRevertFile}>
                        <Icon name="undo" size={14} /> Revert file
                      </button>
                    )}
                    <ConfirmButton className="btn btn--sm btn--ghost" confirmLabel={originals.has(current) ? 'Confirm: delete on save' : 'Confirm: discard file'} onConfirm={onDelete}>
                      <Icon name="trash" size={14} /> Delete
                    </ConfirmButton>
                  </>
                )}
              </div>
              <Editor path={current} value={content} readOnly={readOnly || isDeleted} deleted={isDeleted} jump={jump} onChange={onChange} onSave={() => void onSave()} />
              <div className="editor__hint" id="editor-hint">
                {readOnly ? (
                  'This file is managed in GitHub. Change it there through a pull request.'
                ) : (
                  <>
                    <kbd>Tab</kbd> indents two spaces · <kbd>Esc</kbd> leaves the editor · <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>S</kbd> saves
                  </>
                )}
              </div>
              {currentDiagnostics.length > 0 && (
                <ul className="diag-list diag-list--editor" aria-label={`Problems in ${current}`}>
                  {currentDiagnostics.map((d, i) => (
                    <DiagnosticItem key={i} diagnostic={d} />
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <Page fill wide>
      <div className="definition-page">
        <PageHeader
          eyebrow={factory.name}
          title="Definition"
          meta={
            <>
              {readOnly ? (
                <span>
                  <code>{source.repo ?? 'GitHub'}</code>
                  {source.path ? (
                    <>
                      {' '}
                      / <code>{source.path}</code>
                    </>
                  ) : null}{' '}
                  @ <code>{source.branch}</code>
                </span>
              ) : (
                <code>{definition.path}</code>
              )}
              {source.head_sha && (
                <span>
                  commit <code title={source.head_sha}>{source.head_sha.slice(0, 8)}</code>
                </span>
              )}
              <span>
                loaded <TimeAgo ts={definition.loaded_at} />
              </span>
              {changeCount > 0 ? (
                <span className="unsaved">{plural(changeCount, 'unsaved change')}</span>
              ) : savedAt ? (
                <span className="saved">
                  <Icon name="check" size={12} /> Saved
                </span>
              ) : null}
            </>
          }
          actions={
            <>
              <button
                type="button"
                className="btn btn--sm"
                disabled={reload.busy}
                onClick={() => void onReload()}
                title={readOnly ? 'Read the definition from the repository again and re-validate' : 'Re-read the files from disk and re-validate'}
              >
                <Icon name="refresh" size={14} /> {reload.busy ? 'Reloading…' : readOnly ? 'Sync from GitHub' : 'Reload from disk'}
              </button>
              {!readOnly && changeCount > 0 && (
                <ConfirmButton className="btn btn--sm" confirmLabel="Confirm: discard all edits" onConfirm={onDiscardAll}>
                  Discard changes
                </ConfirmButton>
              )}
              {!readOnly && changeCount > 0 && (
                <input
                  className="input input--sm definition__message"
                  aria-label="Commit message (optional)"
                  placeholder="Describe this change (optional)"
                  maxLength={200}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void onSave();
                  }}
                />
              )}
              {!readOnly && (
                <button type="button" className="btn btn--sm btn--primary" disabled={changeCount === 0 || save.busy} onClick={() => void onSave()}>
                  {save.busy ? 'Saving…' : changeCount > 0 ? `Save ${plural(changeCount, 'change')}` : 'Save'}
                </button>
              )}
            </>
          }
        />

        <ManagedInGitHubNotice factory={factory}>The files below are shown as they are on the production branch and cannot be edited here.</ManagedInGitHubNotice>
        {!readOnly && <Tabs tabs={VIEWS} value={view} onChange={(id) => update({ view: id === 'files' ? null : id, commit: null }, { push: true })} label="Definition views" />}

        {blocker.state === 'blocked' && (
          <div className="banner banner--warn" role="alertdialog" aria-label="Unsaved changes">
            <Icon name="warning" size={14} />
            <span>You have {plural(changeCount, 'unsaved change')}. Leaving this page discards them.</span>
            <button type="button" className="btn btn--sm btn--primary" autoFocus onClick={() => blocker.reset()}>
              Stay and keep editing
            </button>
            <button type="button" className="btn btn--sm" onClick={() => blocker.proceed()}>
              Discard and leave
            </button>
          </div>
        )}
        <ApiProblems error={reload.error} factoryUid={factory.uid} />
        {saveError && !(saveRejected.length > 0 && rejectedCount > 0) && <FormError error={saveError} />}

        {view === 'files' && (activeRejected !== undefined || otherDiagnostics.length > 0 || !valid) && (
          <section className={activeRejected !== undefined || !valid ? 'diag-banner diag-banner--error' : 'diag-banner'} aria-label="Definition diagnostics">
            <div className="diag-banner__head">
              <Icon name="warning" />
              <strong>
                {activeRejected !== undefined
                  ? `Save rejected: nothing was written. Fix ${plural(rejectedCount, 'problem')} and save again; your edits are kept.`
                  : !valid
                    ? `The files ${readOnly ? 'in the repository' : 'on disk'} are invalid. The last valid definition is still running.`
                    : otherDiagnostics.some((d) => d.severity === 'error')
                      ? 'The definition has errors.'
                      : 'The definition has warnings.'}
              </strong>
            </div>
            {otherDiagnostics.length > 0 && (
              <ul className="diag-list">
                {otherDiagnostics.map((d, i) => (
                  <DiagnosticItem key={i} diagnostic={d} onOpenFile={(file) => select(allPaths.find((p) => diagnosticMatches({ ...d, file }, p)) ?? file)} />
                ))}
              </ul>
            )}
          </section>
        )}

        {view === 'history' ? <HistoryView factoryUid={factory.uid} headSha={source.head_sha} unsavedChanges={changeCount} onRestored={onRestored} /> : body}
      </div>
    </Page>
  );
}
