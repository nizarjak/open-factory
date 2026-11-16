/**
 * Definition editor: the factory's files, edited in the browser. Edits live in
 * local drafts until Save, which sends only what changed. A rejected save (422)
 * writes nothing and keeps every draft, with the problems shown per file.
 */
import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useBlocker } from 'react-router-dom';
import type { DefinitionFile, Diagnostic } from '../types';
import { api } from '../api/api';
import { DiagnosticItem } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { ConfirmButton, EmptyState, ErrorState, FormError, Loading, Page, PageHeader, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { plural } from '../lib/format';
import { useFactories } from '../state/factories';
import { useFactory } from './FactoryLayout';

// ---------------------------------------------------------------- file tree

interface TreeNode {
  name: string;
  path: string;
  children: TreeNode[];
  isFile: boolean;
}

function buildTree(paths: readonly string[]): TreeNode[] {
  const root: TreeNode = { name: '', path: '', children: [], isFile: false };
  for (const path of paths) {
    const parts = path.split('/').filter(Boolean);
    let node = root;
    parts.forEach((part, i) => {
      const isFile = i === parts.length - 1;
      const childPath = parts.slice(0, i + 1).join('/');
      let child = node.children.find((c) => c.name === part && c.isFile === isFile);
      if (!child) {
        child = { name: part, path: childPath, children: [], isFile };
        node.children.push(child);
      }
      node = child;
    });
  }
  const sort = (nodes: TreeNode[]) => {
    // Folders first, then files; factory.yaml leads because everything hangs off it.
    nodes.sort((a, b) => {
      if (a.isFile !== b.isFile) return a.isFile ? 1 : -1;
      if (a.name === 'factory.yaml') return -1;
      if (b.name === 'factory.yaml') return 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) sort(n.children);
  };
  sort(root.children);
  return root.children;
}

/** Diagnostics name files relative to the factory; tolerate absolute or prefixed forms. */
function diagnosticMatches(d: Diagnostic, path: string): boolean {
  if (!d.file) return false;
  const file = d.file.replace(/\\/g, '/').replace(/^\.\//, '');
  return file === path || file.endsWith(`/${path}`);
}

interface TreeProps {
  nodes: TreeNode[];
  depth: number;
  selected: string;
  dirty: Set<string>;
  added: Set<string>;
  deleted: Set<string>;
  problems: (path: string) => 'error' | 'warning' | undefined;
  onSelect: (path: string) => void;
}

function Tree({ nodes, depth, ...rest }: TreeProps) {
  const { selected, dirty, added, deleted, problems, onSelect } = rest;
  return (
    <ul className="tree" aria-label={depth === 0 ? 'Definition files' : undefined}>
      {nodes.map((node) => {
        if (!node.isFile) {
          return (
            <li key={`d:${node.path}`}>
              <div className="tree__dir" style={{ paddingLeft: 10 + depth * 14 }}>
                <Icon name="folder" size={14} />
                {node.name}
              </div>
              <Tree nodes={node.children} depth={depth + 1} {...rest} />
            </li>
          );
        }
        const isDeleted = deleted.has(node.path);
        const severity = problems(node.path);
        const status = isDeleted ? 'deleted' : added.has(node.path) ? 'new' : dirty.has(node.path) ? 'modified' : '';
        return (
          <li key={`f:${node.path}`}>
            <button
              type="button"
              aria-current={node.path === selected ? 'true' : undefined}
              className={`tree__file${node.path === selected ? ' tree__file--active' : ''}${isDeleted ? ' tree__file--deleted' : ''}`}
              style={{ paddingLeft: 10 + depth * 14 }}
              title={node.path}
              onClick={() => onSelect(node.path)}
            >
              <Icon name="file" size={14} />
              <span className="tree__name">{node.name}</span>
              {severity && (
                <span className={severity === 'error' ? 'warn-dot' : 'warn-dot warn-dot--warning'}>
                  <span className="sr-only">has {severity}s</span>
                </span>
              )}
              {status && (
                <span className={`tree__status tree__status--${status}`} title={status}>
                  {status === 'new' ? 'N' : status === 'deleted' ? 'D' : 'M'}
                  <span className="sr-only"> {status}</span>
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- editor

function Editor({ path, value, readOnly, onChange, onSave }: { path: string; value: string; readOnly: boolean; onChange: (value: string) => void; onSave: () => void }) {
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
      className="editor__textarea"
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

export function DefinitionPage() {
  const factory = useFactory();
  const { upsert } = useFactories();
  useTitle(`Definition · ${factory.name}`);
  const [params, update] = useUrlState();

  const query = useApi(`files:${factory.uid}`, async (signal) => (await api.files(factory.uid, signal)).files ?? []);
  const originals = useMemo(() => new Map((query.data ?? []).map((f) => [f.path, f.content])), [query.data]);

  /** Edited or new content by path. A path is dirty only while it differs from the original. */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [deleted, setDeleted] = useState<Set<string>>(new Set());
  /** Diagnostics from the last rejected save; they describe the drafts, not the disk. */
  const [rejected, setRejected] = useState<Diagnostic[] | undefined>(undefined);
  const [savedAt, setSavedAt] = useState<string | undefined>(undefined);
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
  const select = (path: string) => update({ file: path }, { push: true });

  // Once every edit is saved, reverted or discarded, the rejection no longer describes anything.
  const activeRejected = changeCount > 0 ? rejected : undefined;
  const diagnostics = activeRejected ?? factory.diagnostics;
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
    return api.saveFiles(factory.uid, files, removed);
  });

  const onSave = async () => {
    if (changeCount === 0 || save.busy) return;
    const updated = await save.run();
    if (!updated) return;
    upsert(updated);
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

  // A 422 carries diagnostics; keep the drafts and show them.
  const saveError = save.error;
  useEffect(() => {
    if (!saveError) return;
    const body = saveError.body as { diagnostics?: Diagnostic[] } | undefined;
    if (saveError.status === 422 && Array.isArray(body?.diagnostics)) {
      setRejected(body.diagnostics);
      setSavedAt(undefined);
    }
  }, [saveError]);

  const reload = useAction(() => api.reloadFactory(factory.uid));
  const onReload = async () => {
    const updated = await reload.run();
    if (!updated) return;
    upsert(updated);
    setRejected(undefined);
    query.refetch();
  };

  const onChange = (value: string) => {
    if (!current) return;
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
          </div>
          {newPath !== null && (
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
          {allPaths.length === 0 ? (
            <EmptyState compact title="No files">
              This factory folder is empty. Use New file to add <code>factory.yaml</code>.
            </EmptyState>
          ) : (
            <Tree nodes={tree} depth={0} selected={current} dirty={dirty} added={added} deleted={deleted} problems={problems} onSelect={select} />
          )}
        </div>

        <div className="definition__editor">
          {!current ? (
            <EmptyState icon="file" title={requested ? 'That file is not part of this definition' : 'Select a file'}>
              {requested ? (
                <>
                  <code>{requested}</code> does not exist here. Pick a file on the left, or create it with New file.
                </>
              ) : (
                'Pick a file on the left to view or edit it.'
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
                {isDeleted ? (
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
              <Editor path={current} value={content} readOnly={isDeleted} onChange={onChange} onSave={() => void onSave()} />
              <div className="editor__hint" id="editor-hint">
                <kbd>Tab</kbd> indents two spaces · <kbd>Esc</kbd> leaves the editor · <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>S</kbd> saves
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
              <code>{factory.path}</code>
              <span>
                loaded <TimeAgo ts={factory.loadedAt} />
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
              <button type="button" className="btn btn--sm" disabled={reload.busy} onClick={() => void onReload()} title="Re-read the files from disk and re-validate">
                <Icon name="refresh" size={14} /> {reload.busy ? 'Reloading…' : 'Reload from disk'}
              </button>
              {changeCount > 0 && (
                <ConfirmButton className="btn btn--sm" confirmLabel="Confirm: discard all edits" onConfirm={onDiscardAll}>
                  Discard changes
                </ConfirmButton>
              )}
              <button type="button" className="btn btn--sm btn--primary" disabled={changeCount === 0 || save.busy} onClick={() => void onSave()}>
                {save.busy ? 'Saving…' : changeCount > 0 ? `Save ${plural(changeCount, 'change')}` : 'Save'}
              </button>
            </>
          }
        />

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
        <FormError error={reload.error} />
        {saveError && !(saveError.status === 422 && rejectedCount > 0) && <FormError error={saveError} />}

        {(activeRejected !== undefined || otherDiagnostics.length > 0 || !factory.valid) && (
          <section className={activeRejected !== undefined || !factory.valid ? 'diag-banner diag-banner--error' : 'diag-banner'} aria-label="Definition diagnostics">
            <div className="diag-banner__head">
              <Icon name="warning" />
              <strong>
                {activeRejected !== undefined
                  ? `Save rejected: nothing was written. Fix ${plural(rejectedCount, 'problem')} and save again; your edits are kept.`
                  : !factory.valid
                    ? 'The files on disk are invalid. The last valid definition is still running.'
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

        {body}
      </div>
    </Page>
  );
}
