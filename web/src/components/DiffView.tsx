/** Unified diff rendering, plus the lazy loader for an artifact's diff. */
import { Fragment, useMemo, useState } from 'react';
import { api } from '../api/api';
import { useApi } from '../hooks/useApi';
import { parseDiff, type DiffFile } from '../lib/diff';
import { plural } from '../lib/format';
import { Icon } from './Icon';
import { EmptyState, ErrorState, Loading } from './ui';

/** Files longer than this start collapsed so a huge diff does not freeze the page. */
const AUTO_COLLAPSE_LINES = 800;

const STATUS_LABEL: Record<DiffFile['status'], string> = {
  added: 'new',
  deleted: 'deleted',
  renamed: 'renamed',
  modified: '',
  binary: 'binary',
};

function DiffFileView({ file }: { file: DiffFile }) {
  const lineCount = file.hunks.reduce((n, h) => n + h.lines.length, 0);
  const [open, setOpen] = useState(lineCount <= AUTO_COLLAPSE_LINES);
  const label = STATUS_LABEL[file.status];
  return (
    <div className="diff-file">
      <button type="button" className="diff-file__head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        <span className="diff-file__path">
          {file.status === 'renamed' && file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ` : ''}
          {file.path}
        </span>
        {label && <span className="diff-file__status">{label}</span>}
        <span className="diff-file__stat">
          <span className="diff-add-text">+{file.added}</span>
          <span className="diff-del-text">−{file.removed}</span>
        </span>
      </button>
      {open && (
        <div className="diff-file__body">
          {file.hunks.length === 0 && (
            <div className="diff-note">
              {file.status === 'binary'
                ? 'Binary file: no text diff.'
                : file.meta.length > 0
                  ? file.meta.join(' · ')
                  : 'No content changes.'}
            </div>
          )}
          {file.hunks.length > 0 && (
            // One table per file so every row is as wide as the longest line.
            <div className="diff-table">
              {file.hunks.map((hunk, hi) => (
                <Fragment key={hi}>
                  <div className="diff-line diff-line--hunk">
                    <span className="diff-no" />
                    <span className="diff-no" />
                    <span className="diff-text">{hunk.header}</span>
                  </div>
                  {hunk.lines.map((line, li) => (
                    <div key={li} className={`diff-line diff-line--${line.type}`}>
                      <span className="diff-no">{line.oldNo ?? ''}</span>
                      <span className="diff-no">{line.newNo ?? ''}</span>
                      <span className="diff-text">
                        <span className="diff-sign">{line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}</span>
                        {line.type === 'note' ? `\\ ${line.text}` : line.text}
                      </span>
                    </div>
                  ))}
                </Fragment>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function DiffView({ diff }: { diff: string }) {
  const files = useMemo(() => parseDiff(diff), [diff]);
  if (files.length === 0) {
    if (!diff.trim()) return <EmptyState compact title="The diff is empty">No changes between the branch and its base.</EmptyState>;
    // Not a unified diff we understand: show the raw text rather than nothing.
    return (
      <pre className="code-block" tabIndex={0}>
        {diff}
      </pre>
    );
  }
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  return (
    <div className="diff">
      <div className="diff__summary">
        {plural(files.length, 'file')} changed
        <span className="diff-add-text">+{added}</span>
        <span className="diff-del-text">−{removed}</span>
      </div>
      {files.map((file, i) => (
        <DiffFileView key={`${file.path}:${i}`} file={file} />
      ))}
    </div>
  );
}

/** Fetches and renders the diff of one artifact. Mount it only when expanded. */
export function ArtifactDiff({ artifactId }: { artifactId: string }) {
  const query = useApi(`artifact-diff:${artifactId}`, (signal) => api.artifactDiff(artifactId, signal));
  if (query.data === undefined) {
    if (query.error) return <ErrorState error={query.error} onRetry={query.refetch} title="Could not load the diff" />;
    return <Loading label="Loading diff" />;
  }
  if (!query.data.available || query.data.diff === undefined) {
    return (
      <EmptyState compact title="No diff available">
        {query.data.reason ?? 'The server could not produce a diff for this artifact.'}
      </EmptyState>
    );
  }
  return <DiffView diff={query.data.diff} />;
}
