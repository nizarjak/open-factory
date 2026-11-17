/** Artifacts of a task (PRs, branches, specs, links, evidence files), each with an expandable diff or its file. */
import { useState, type ReactNode } from 'react';
import type { ArtifactItem } from '../types';
import { ArtifactDiff } from './DiffView';
import { ArtifactMedia, formatBytes, isEvidence, isImage, isVideo } from './Evidence';
import { Icon, type IconName } from './Icon';
import { ArtifactStatePill } from './StatePill';
import { ExternalLink, isSafeUrl, TimeAgo } from './ui';

export type ArtifactKind = 'PULL_REQUEST' | 'BRANCH' | 'SPEC' | 'LINK' | 'SCREENSHOT' | 'RECORDING' | 'FILE';
type Kind = ArtifactKind;

const KIND: Record<Kind, { icon: IconName; label: string }> = {
  PULL_REQUEST: { icon: 'pr', label: 'Pull request' },
  BRANCH: { icon: 'branch', label: 'Branch' },
  SPEC: { icon: 'doc', label: 'Spec' },
  LINK: { icon: 'link', label: 'Link' },
  SCREENSHOT: { icon: 'image', label: 'Screenshot' },
  RECORDING: { icon: 'film', label: 'Recording' },
  FILE: { icon: 'doc', label: 'File' },
};

/** Warp's artifact types onto the things this UI shows. */
export function artifactKind(a: ArtifactItem): Kind {
  switch (a.artifact_type) {
    case 'PULL_REQUEST':
      return 'PULL_REQUEST';
    case 'PLAN':
      return 'SPEC';
    case 'EXTERNAL_REFERENCE':
      return a.data.reference_type === 'branch' ? 'BRANCH' : 'LINK';
    default:
      return isVideo(a) ? 'RECORDING' : isImage(a) ? 'SCREENSHOT' : 'FILE';
  }
}

/** `open`, `draft`, `merged` or `closed` for a pull request or a branch; undefined for the rest. */
export function artifactState(a: ArtifactItem): string | undefined {
  if (a.artifact_type === 'PULL_REQUEST') return a.data.status;
  if (a.artifact_type === 'EXTERNAL_REFERENCE' && a.data.reference_type === 'branch') {
    const state = a.data.metadata?.state;
    return typeof state === 'string' ? state : 'open';
  }
  return undefined;
}

/**
 * The artifact's address outside this app. The server fills `data.url` with a link back to the
 * task page when an artifact has no URL of its own; that one is not worth a link from the task page.
 */
export function artifactUrl(a: ArtifactItem): string | undefined {
  const url = 'url' in a.data ? a.data.url : undefined;
  if (!url || !isSafeUrl(url)) return undefined;
  try {
    const u = new URL(url);
    if (u.pathname.startsWith('/tasks/') && u.searchParams.get('artifact') === a.x_wf.uid) return undefined;
  } catch {
    return undefined;
  }
  return url;
}

export function ArtifactRow({ artifact, defaultOpen = false, note }: { artifact: ArtifactItem; defaultOpen?: boolean; /** Extra fact for the meta line (e.g. the run that produced it). */ note?: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  const kindId = artifactKind(artifact);
  const kind = KIND[kindId];
  const x = artifact.x_wf;
  const url = artifactUrl(artifact);
  const state = artifactState(artifact);
  const evidence = isEvidence(artifact) ? artifact : undefined;
  // Links and files have nothing to diff; everything else might (the server says if not).
  const canDiff = kindId !== 'LINK' && !evidence;
  const filename = artifact.artifact_type === 'FILE' ? artifact.data.filename : undefined;
  const size = artifact.artifact_type === 'FILE' ? formatBytes(artifact.data.size_bytes) : '';
  return (
    <li className="artifact">
      <div className="artifact__row">
        <span className="artifact__kind" title={kind.label}>
          <Icon name={kind.icon} />
          <span className="sr-only">{kind.label}</span>
        </span>
        <div className="artifact__main">
          <div className="artifact__title">{url ? <ExternalLink href={url}>{x.title || url}</ExternalLink> : x.title || filename || kind.label}</div>
          <div className="artifact__meta">
            <span>{kind.label}</span>
            {x.repo && <code>{x.repo}</code>}
            {x.branch && (
              <code>
                {x.branch}
                {x.base ? ` → ${x.base}` : ''}
              </code>
            )}
            {x.path && <code>{x.path}</code>}
            {filename && filename !== x.title && <code>{filename}</code>}
            {size && <span>{size}</span>}
            {note}
            <TimeAgo ts={x.merged_at ?? artifact.created_at} prefix={x.merged_at ? 'merged ' : ''} />
          </div>
        </div>
        {state && <ArtifactStatePill state={state} />}
        {canDiff && (
          <button type="button" className="btn btn--sm" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide diff' : 'View diff'}
          </button>
        )}
      </div>
      {open && (
        <div className="artifact__diff">
          <ArtifactDiff artifactId={x.uid} />
        </div>
      )}
      {evidence && (
        <div className="artifact__media">
          <ArtifactMedia artifact={evidence} />
        </div>
      )}
    </li>
  );
}

export function ArtifactList({
  artifacts,
  openUid,
  noteOf,
}: {
  artifacts: readonly ArtifactItem[];
  /** Artifact whose diff starts expanded (`?artifact=` links). */
  openUid?: string;
  noteOf?: (artifact: ArtifactItem) => ReactNode;
}) {
  return (
    <ul className="artifact-list">
      {artifacts.map((a) => (
        <ArtifactRow key={a.x_wf.uid} artifact={a} defaultOpen={a.x_wf.uid === openUid} note={noteOf?.(a)} />
      ))}
    </ul>
  );
}
