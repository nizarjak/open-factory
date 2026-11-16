/** Artifacts of a work item (PRs, branches, specs, links), each with an expandable diff. */
import { useState } from 'react';
import type { Artifact } from '../types';
import { ArtifactDiff } from './DiffView';
import { Icon, type IconName } from './Icon';
import { ArtifactStatePill } from './StatePill';
import { ExternalLink, isSafeUrl, TimeAgo } from './ui';

const KIND: Record<Artifact['kind'], { icon: IconName; label: string }> = {
  PULL_REQUEST: { icon: 'pr', label: 'Pull request' },
  BRANCH: { icon: 'branch', label: 'Branch' },
  SPEC: { icon: 'doc', label: 'Spec' },
  LINK: { icon: 'link', label: 'Link' },
};

/** Links cannot have a diff; everything else might (the server says if not). */
function canDiff(artifact: Artifact): boolean {
  return artifact.kind !== 'LINK';
}

export function ArtifactRow({ artifact, defaultOpen = false }: { artifact: Artifact; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const kind = KIND[artifact.kind] ?? KIND.LINK;
  return (
    <li className="artifact">
      <div className="artifact__row">
        <span className="artifact__kind" title={kind.label}>
          <Icon name={kind.icon} />
          <span className="sr-only">{kind.label}</span>
        </span>
        <div className="artifact__main">
          <div className="artifact__title">
            {isSafeUrl(artifact.url) ? <ExternalLink href={artifact.url}>{artifact.title || artifact.url}</ExternalLink> : artifact.title || kind.label}
          </div>
          <div className="artifact__meta">
            <span>{kind.label}</span>
            {artifact.repo && <code>{artifact.repo}</code>}
            {artifact.branch && (
              <code>
                {artifact.branch}
                {artifact.base ? ` → ${artifact.base}` : ''}
              </code>
            )}
            {artifact.path && <code>{artifact.path}</code>}
            <TimeAgo ts={artifact.mergedAt ?? artifact.createdAt} prefix={artifact.mergedAt ? 'merged ' : ''} />
          </div>
        </div>
        {artifact.kind !== 'SPEC' && artifact.kind !== 'LINK' && <ArtifactStatePill state={artifact.state} />}
        {canDiff(artifact) && (
          <button type="button" className="btn btn--sm" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide diff' : 'View diff'}
          </button>
        )}
      </div>
      {open && (
        <div className="artifact__diff">
          <ArtifactDiff artifactId={artifact.id} />
        </div>
      )}
    </li>
  );
}

export function ArtifactList({ artifacts }: { artifacts: readonly Artifact[] }) {
  return (
    <ul className="artifact-list">
      {artifacts.map((a) => (
        <ArtifactRow key={a.id} artifact={a} />
      ))}
    </ul>
  );
}
