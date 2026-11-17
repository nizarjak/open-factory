/** Evidence files of a run: screenshots as images, recordings as video, anything else as a download. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ArtifactItem, FileArtifact, FileArtifactResponse, ScreenshotArtifact } from '../types';
import { api } from '../api/api';
import { toApiError, type ApiError } from '../api/client';
import { Icon } from './Icon';

export type EvidenceArtifact = ScreenshotArtifact | FileArtifact;

export function isEvidence(a: ArtifactItem): a is EvidenceArtifact {
  return a.artifact_type === 'SCREENSHOT' || a.artifact_type === 'FILE';
}

export function isVideo(a: ArtifactItem): boolean {
  return a.artifact_type === 'FILE' && /^video\//i.test(a.data.mime_type ?? '');
}

export function isImage(a: ArtifactItem): boolean {
  return a.artifact_type === 'SCREENSHOT' || (a.artifact_type === 'FILE' && /^image\//i.test(a.data.mime_type ?? ''));
}

/** `1.2 MB`, `340 kB`. */
export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '';
  if (n < 1000) return `${n} B`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)} kB`;
  return `${(n / 1_000_000).toFixed(1)} MB`;
}

/**
 * The server signs links with its public URL. When that link points at this API, use its path on
 * the page's own origin instead, so it also works through a proxy or another hostname.
 */
function usableUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url, window.location.origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    if (u.pathname.startsWith('/api/v1/')) return `${u.pathname}${u.search}`;
    return u.toString();
  } catch {
    return undefined;
  }
}

interface SignedFile {
  file: FileArtifactResponse | undefined;
  url: string | undefined;
  error: ApiError | undefined;
  /** Ask for a fresh link (the old one expired). */
  renew: () => void;
}

/**
 * A signed link to the artifact's bytes, fetched when the component renders and never stored:
 * it expires. `renew` fetches another, at most once per failure.
 */
function useSignedFile(artifactUid: string): SignedFile {
  const [state, setState] = useState<{ file?: FileArtifactResponse; error?: ApiError }>({});
  const [attempt, setAttempt] = useState(0);
  const renewed = useRef(0);

  useEffect(() => {
    const ctrl = new AbortController();
    api.artifactFile(artifactUid, ctrl.signal).then(
      (file) => setState({ file }),
      (e: unknown) => {
        if (!ctrl.signal.aborted) setState({ error: toApiError(e) });
      },
    );
    return () => ctrl.abort();
  }, [artifactUid, attempt]);

  const renew = useCallback(() => {
    // One retry per link: a file that is really gone must not loop.
    if (renewed.current > 2) return;
    renewed.current += 1;
    setAttempt((n) => n + 1);
  }, []);

  return { file: state.file, url: usableUrl(state.file?.data.download_url), error: state.error, renew };
}

/** The file itself: an image, a video player, or a download link. */
export function ArtifactMedia({ artifact }: { artifact: EvidenceArtifact }) {
  const { file, url, error, renew } = useSignedFile(artifact.x_wf.uid);
  const [broken, setBroken] = useState(false);
  const title = artifact.x_wf.title || ('filename' in artifact.data ? artifact.data.filename : '') || 'Evidence';
  const description = artifact.data.description;

  if (error) {
    return (
      <p className="form-error" role="alert">
        Could not load this file: {error.message}
      </p>
    );
  }
  if (!file) return <span className="muted">Loading file…</span>;
  if (!url) return <span className="muted">The server did not return a link for this file.</span>;

  const onError = () => {
    // Most likely the signed link expired while the page was open.
    setBroken(true);
    renew();
  };
  const onLoad = () => setBroken(false);

  return (
    <figure className="evidence">
      {isVideo(artifact) ? (
        <video className="evidence__video" controls preload="metadata" src={url} onError={onError} onLoadedMetadata={onLoad}>
          <a href={url}>Download the recording</a>
        </video>
      ) : isImage(artifact) ? (
        <a href={url} target="_blank" rel="noreferrer noopener" title="Open full size">
          <img className="evidence__img" src={url} alt={description || title} loading="lazy" onError={onError} onLoad={onLoad} />
        </a>
      ) : null}
      <figcaption className="evidence__caption">
        {description && <span>{description}</span>}
        <a className="ext-link" href={url} target="_blank" rel="noreferrer noopener" download={isImage(artifact) || isVideo(artifact) ? undefined : file.data.filename || true}>
          <Icon name="external" size={12} /> {isImage(artifact) || isVideo(artifact) ? 'Open' : 'Download'}
        </a>
        {broken && <span className="muted">The file did not load; asking the server for a fresh link.</span>}
      </figcaption>
    </figure>
  );
}
