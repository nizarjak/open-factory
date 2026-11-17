/** History of a managed definition: its commits, each commit's diff, and restoring an earlier version. */
import { useState } from 'react';
import type { DefinitionCommit, FactoryDefinitionView } from '../../types';
import { api } from '../../api/api';
import { ApiProblems } from '../../components/Diagnostics';
import { DiffView } from '../../components/DiffView';
import { Icon } from '../../components/Icon';
import { Async, ConfirmButton, EmptyState, ErrorState, Loading, TimeAgo } from '../../components/ui';
import { useAction } from '../../hooks/useAction';
import { useApi } from '../../hooks/useApi';
import { useUrlState } from '../../hooks/useUrlState';
import { absoluteTime, plural } from '../../lib/format';

function subject(message: string): string {
  return message.split('\n')[0]?.trim() || 'No message';
}

function CommitDetail({
  factoryUid,
  commit,
  isCurrent,
  blocked,
  onRestored,
}: {
  factoryUid: string;
  commit: DefinitionCommit;
  /** The running definition was read from this commit. */
  isCurrent: boolean;
  /** Why restoring is unavailable right now (unsaved edits), if it is. */
  blocked?: string;
  onRestored: (view: FactoryDefinitionView) => void;
}) {
  const detail = useApi(`commit:${factoryUid}:${commit.sha}`, (signal) => api.commit(factoryUid, commit.sha, signal));
  const restore = useAction(() => api.restoreCommit(factoryUid, commit.sha));
  const body = commit.message.split('\n').slice(1).join('\n').trim();

  return (
    <div className="detail">
      <div className="detail__head">
        <h2 className="detail__title">{subject(commit.message)}</h2>
        {body && <p className="detail__desc history__body">{body}</p>}
        <p className="detail__desc">
          <code title={commit.sha}>{commit.sha.slice(0, 8)}</code> · {commit.author || 'unknown author'} · <span title={absoluteTime(commit.committed_at)}>{absoluteTime(commit.committed_at)}</span> ·{' '}
          {plural(commit.files.length, 'file')}
        </p>
      </div>
      <div className="detail__bar">
        {isCurrent ? (
          <span className="saved">
            <Icon name="check" size={12} /> This is the version that is running.
          </span>
        ) : (
          <span className="muted">{blocked ?? 'Restoring writes the files as they were at this commit, as a new commit. Nothing is lost.'}</span>
        )}
        {!isCurrent && (
          <ConfirmButton
            className="btn btn--sm"
            confirmLabel="Confirm: restore this version"
            busy={restore.busy}
            disabled={Boolean(blocked)}
            onConfirm={async () => {
              const view = await restore.run();
              if (view) onRestored(view);
            }}
          >
            <Icon name="undo" size={14} /> {restore.busy ? 'Restoring…' : 'Restore this version'}
          </ConfirmButton>
        )}
      </div>
      <ApiProblems error={restore.error} factoryUid={factoryUid} />
      {detail.data === undefined ? (
        detail.error ? (
          <ErrorState error={detail.error} onRetry={detail.refetch} title="Could not load this commit" />
        ) : (
          <Loading label="Loading diff" />
        )
      ) : detail.data.diff?.trim() ? (
        <DiffView diff={detail.data.diff} />
      ) : (
        <EmptyState compact title="No changes to the definition files">
          This commit did not change any file of the definition.
        </EmptyState>
      )}
    </div>
  );
}

export function HistoryView({
  factoryUid,
  headSha,
  unsavedChanges,
  onRestored,
}: {
  factoryUid: string;
  /** Commit the running definition was read from. */
  headSha: string | null;
  /** Edits in the Files view that a restore would silently go around. */
  unsavedChanges: number;
  onRestored: (view: FactoryDefinitionView) => void;
}) {
  const [params, update] = useUrlState();
  const query = useApi(`history:${factoryUid}`, async (signal) => (await api.history(factoryUid, signal)).commits ?? []);
  const [restoredFrom, setRestoredFrom] = useState<string | undefined>(undefined);

  return (
    <div className="history">
      <Async query={query} label="Loading history">
        {(commits) => {
          if (commits.length === 0) {
            return (
              <EmptyState icon="file" title="No history yet">
                Every save, restore and merged definition change is recorded here as a commit.
              </EmptyState>
            );
          }
          const selected = commits.find((c) => c.sha === params.get('commit')) ?? commits[0];
          // The newest commit is the running one unless the server says another is.
          const currentSha = commits.some((c) => c.sha === headSha) ? headSha : commits[0]?.sha;
          return (
            <>
              {restoredFrom && (
                <div className="banner" role="status">
                  <Icon name="check" size={14} />
                  <span>
                    Restored the definition as of <code>{restoredFrom.slice(0, 8)}</code>. The restore is the newest commit below.
                  </span>
                  <button type="button" className="btn btn--sm btn--ghost btn--icon" aria-label="Hide" onClick={() => setRestoredFrom(undefined)}>
                    <Icon name="x" size={14} />
                  </button>
                </div>
              )}
              <div className="master-detail">
                <ul className="master" aria-label="Commits">
                  {commits.map((c) => (
                    <li key={c.sha}>
                      <button
                        type="button"
                        className={c.sha === selected?.sha ? 'master__item master__item--active' : 'master__item'}
                        aria-current={c.sha === selected?.sha ? 'true' : undefined}
                        onClick={() => update({ commit: c.sha }, { push: true })}
                      >
                        <span className="master__top">
                          <span className="master__name history__subject">{subject(c.message)}</span>
                          {c.sha === currentSha && <span className="type-tag">current</span>}
                        </span>
                        <span className="master__meta">
                          <code>{c.sha.slice(0, 8)}</code>
                          <span>{c.author}</span>
                          <TimeAgo ts={c.committed_at} />
                          <span>{plural(c.files.length, 'file')}</span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                {selected && (
                  <CommitDetail
                    key={selected.sha}
                    factoryUid={factoryUid}
                    commit={selected}
                    isCurrent={selected.sha === currentSha}
                    blocked={unsavedChanges > 0 ? `Save or discard your ${plural(unsavedChanges, 'unsaved change')} in Files before restoring.` : undefined}
                    onRestored={(view) => {
                      setRestoredFrom(selected.sha);
                      update({ commit: null });
                      onRestored(view);
                      query.refetch();
                    }}
                  />
                )}
              </div>
            </>
          );
        }}
      </Async>
    </div>
  );
}
