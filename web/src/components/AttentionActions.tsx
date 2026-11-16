/**
 * Attention items: the places the factory pauses for a human (question, spec
 * review, change review, a proposed change to its own definition) plus
 * blocked/failed notices. Used on Home and on the work item page so the actions
 * are identical everywhere.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import type { Artifact, AttentionItem, AttentionKind, DefinitionProposal, ResolveAttentionRequest } from '../types';
import { api } from '../api/api';
import { diagnosticsOf } from '../api/client';
import { useAction } from '../hooks/useAction';
import { useFactories } from '../state/factories';
import { ArtifactRow } from './ArtifactList';
import { DiagnosticItem } from './Diagnostics';
import { ArtifactDiff, DiffView } from './DiffView';
import { Icon } from './Icon';
import { Markdown } from './Markdown';
import { ExternalLink, FormError, isSafeUrl, TimeAgo } from './ui';

export const ATTENTION_LABEL: Record<AttentionKind, string> = {
  QUESTION: 'Question',
  SPEC_REVIEW: 'Spec review',
  PR_REVIEW: 'Change review',
  DEFINITION_REVIEW: 'Definition change',
  BLOCKED: 'Blocked',
  FAILED: 'Failed',
};

const RESOLUTION_TEXT: Record<string, string> = {
  answer: 'Answer sent',
  approve: 'Spec approved',
  request_changes: 'Changes requested',
  merged: 'Marked as merged',
  closed: 'Closed without merging',
  dismiss: 'Marked as resolved',
};

function resolutionText(item: AttentionItem): string {
  const action = item.resolution?.action ?? '';
  if (item.kind === 'DEFINITION_REVIEW') {
    if (action === 'approve') return 'Definition change applied';
    if (action === 'dismiss') return 'Definition change dismissed';
  }
  return RESOLUTION_TEXT[action] ?? 'Resolved';
}

/** Applying a definition change writes files; reopening the item would not take them back. */
function canUndo(item: AttentionItem): boolean {
  return !(item.kind === 'DEFINITION_REVIEW' && item.resolution?.action === 'approve');
}

// Read receipts are sent once per item per page load, however many times a card mounts.
const readSent = new Set<string>();

type Action = ResolveAttentionRequest['action'];

function ArtifactById({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="artifact">
      <div className="artifact__row">
        <span className="artifact__kind">
          <Icon name="doc" />
        </span>
        <div className="artifact__main">
          <div className="artifact__title">Linked artifact</div>
          <div className="artifact__meta">
            <code title={id}>{id}</code>
          </div>
        </div>
        <button type="button" className="btn btn--sm" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? 'Hide diff' : 'View diff'}
        </button>
      </div>
      {open && (
        <div className="artifact__diff">
          <ArtifactDiff artifactId={id} />
        </div>
      )}
    </li>
  );
}

function Controls({
  item,
  busy,
  resolve,
}: {
  item: AttentionItem;
  busy: boolean;
  resolve: (action: Action, message?: string) => void;
}) {
  const [text, setText] = useState('');
  /** Which action the comment box is collecting a message for, if any. */
  const [commenting, setCommenting] = useState(false);
  const message = text.trim();

  const submitOnShortcut = (action: Action) => (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && message && !busy) {
      e.preventDefault();
      resolve(action, message);
    }
  };

  if (item.kind === 'QUESTION') {
    return (
      <div className="attn__controls">
        {item.options && item.options.length > 0 && (
          <div className="attn__options" role="group" aria-label="Suggested answers">
            {item.options.map((option) => (
              <button
                key={option}
                type="button"
                className={text === option ? 'chip chip--active' : 'chip'}
                aria-pressed={text === option}
                onClick={() => setText(option)}
              >
                {option}
              </button>
            ))}
          </div>
        )}
        <textarea
          className="input"
          rows={3}
          aria-label="Your answer"
          placeholder="Type your answer…"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={submitOnShortcut('answer')}
        />
        <div className="attn__buttons">
          <button type="button" className="btn btn--primary btn--sm" disabled={!message || busy} onClick={() => resolve('answer', message)}>
            {busy ? 'Sending…' : 'Send answer'}
          </button>
        </div>
      </div>
    );
  }

  if (item.kind === 'SPEC_REVIEW' || item.kind === 'PR_REVIEW' || item.kind === 'DEFINITION_REVIEW') {
    if (commenting) {
      return (
        <div className="attn__controls">
          <textarea
            className="input"
            rows={3}
            autoFocus
            aria-label="What should change?"
            placeholder="What should change? The agent gets this comment and continues."
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={submitOnShortcut('request_changes')}
          />
          <div className="attn__buttons">
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={!message || busy}
              onClick={() => resolve('request_changes', message)}
            >
              {busy ? 'Sending…' : 'Send change request'}
            </button>
            <button type="button" className="btn btn--sm btn--ghost" disabled={busy} onClick={() => setCommenting(false)}>
              Cancel
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="attn__controls">
        <div className="attn__buttons">
          {item.kind === 'SPEC_REVIEW' ? (
            <button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={() => resolve('approve')}>
              <Icon name="check" size={14} /> Approve
            </button>
          ) : item.kind === 'DEFINITION_REVIEW' ? (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={busy}
              title="Writes the proposed files to the factory definition"
              onClick={() => resolve('approve')}
            >
              <Icon name="check" size={14} /> {busy ? 'Applying…' : 'Approve & apply'}
            </button>
          ) : (
            <button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={() => resolve('merged')}>
              <Icon name="check" size={14} /> Mark as merged
            </button>
          )}
          <button type="button" className="btn btn--sm" disabled={busy} onClick={() => setCommenting(true)}>
            Request changes
          </button>
          {item.kind === 'PR_REVIEW' && (
            <button type="button" className="btn btn--sm btn--ghost" disabled={busy} onClick={() => resolve('closed')}>
              Closed without merging
            </button>
          )}
          {item.kind === 'DEFINITION_REVIEW' && (
            <button type="button" className="btn btn--sm btn--ghost" disabled={busy} onClick={() => resolve('dismiss')}>
              Dismiss
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="attn__controls">
      <div className="attn__buttons">
        <button type="button" className="btn btn--sm" disabled={busy} onClick={() => resolve('dismiss')}>
          <Icon name="check" size={14} /> Mark as resolved
        </button>
      </div>
    </div>
  );
}

/** What a DEFINITION_REVIEW item proposes: a summary, the files it touches, and the diff. */
function ProposalView({ proposal, body }: { proposal: DefinitionProposal; /** The item's body, to avoid printing the same text twice. */ body?: string }) {
  const files = proposal.files ?? [];
  const deleted = proposal.deleted ?? [];
  return (
    <div className="proposal">
      {proposal.summary && proposal.summary.trim() !== body?.trim() && <Markdown text={proposal.summary} className="proposal__summary" />}
      {files.length + deleted.length > 0 && (
        <ul className="proposal__files" aria-label="Files in this proposal">
          {files.map((f) => (
            <li key={`c:${f.path}`}>
              <span className="tree__status tree__status--modified">write</span>
              <code>{f.path}</code>
            </li>
          ))}
          {deleted.map((path) => (
            <li key={`d:${path}`}>
              <span className="tree__status tree__status--deleted">delete</span>
              <code>{path}</code>
            </li>
          ))}
        </ul>
      )}
      {proposal.diff?.trim() ? (
        <DiffView diff={proposal.diff} />
      ) : (
        <p className="muted">This proposal came without a diff. Approving writes the files listed above with their proposed content.</p>
      )}
    </div>
  );
}

export function AttentionCard({
  item,
  artifacts,
  onResolved,
  onRead,
}: {
  item: AttentionItem;
  /** Artifacts of the work item, to resolve `artifactIds` into full rows. */
  artifacts?: readonly Artifact[];
  onResolved: (item: AttentionItem) => void;
  /** Called with the server's copy once the read receipt is recorded. */
  onRead?: (item: AttentionItem) => void;
}) {
  const resolve = useAction((req: ResolveAttentionRequest) => api.resolveAttention(item.id, req));

  // Opening an item marks it read.
  const onReadRef = useRef(onRead);
  useEffect(() => {
    onReadRef.current = onRead;
  });
  useEffect(() => {
    if (item.status !== 'OPEN' || item.readAt || readSent.has(item.id)) return;
    readSent.add(item.id);
    api.readAttention(item.id).then(
      (read) => {
        if (read?.id === item.id) onReadRef.current?.(read);
      },
      () => {
        readSent.delete(item.id);
      },
    );
  }, [item.id, item.status, item.readAt]);

  const { refetch: refetchFactories } = useFactories();
  const onResolve = async (action: Action, message?: string) => {
    const resolved = await resolve.run(message ? { action, message } : { action });
    if (!resolved) return;
    // An applied proposal changed the definition every factory page reads from.
    if (item.kind === 'DEFINITION_REVIEW' && action === 'approve') refetchFactories();
    onResolved(resolved);
  };
  // Approving a definition change can be refused (422) if the definition moved on meanwhile.
  const diagnostics = diagnosticsOf(resolve.error);

  const links = (item.links ?? []).filter((l) => isSafeUrl(l.url));
  const artifactIds = item.artifactIds ?? [];

  return (
    <article className={`attn attn--${item.kind.toLowerCase()}`} aria-label={`${ATTENTION_LABEL[item.kind] ?? item.kind}: ${item.title}`}>
      <header className="attn__head">
        <span className="attn__kind">{ATTENTION_LABEL[item.kind] ?? item.kind}</span>
        <h3 className="attn__title">{item.title}</h3>
        <span className="attn__meta">
          <TimeAgo ts={item.createdAt} />
          {item.runId && <Link to={`/runs/${encodeURIComponent(item.runId)}`}>view run</Link>}
        </span>
      </header>
      {item.body && <Markdown text={item.body} className="attn__body" />}
      {item.kind === 'DEFINITION_REVIEW' &&
        (item.proposal ? (
          <ProposalView proposal={item.proposal} body={item.body} />
        ) : (
          <p className="muted">The proposal's contents are missing from this item. Open the run to see what the agent intended.</p>
        ))}
      {links.length > 0 && (
        <ul className="attn__links">
          {links.map((l) => (
            <li key={l.url}>
              <ExternalLink href={l.url}>{l.label || l.url}</ExternalLink>
            </li>
          ))}
        </ul>
      )}
      {artifactIds.length > 0 && (
        <ul className="artifact-list artifact-list--inset">
          {artifactIds.map((id) => {
            const artifact = artifacts?.find((a) => a.id === id);
            return artifact ? <ArtifactRow key={id} artifact={artifact} /> : <ArtifactById key={id} id={id} />;
          })}
        </ul>
      )}
      <Controls item={item} busy={resolve.busy} resolve={(action, message) => void onResolve(action, message)} />
      <FormError error={resolve.error} />
      {diagnostics.length > 0 && (
        <div className="attn__diagnostics" role="alert">
          <strong>Nothing was applied.</strong> The server refused this change to the definition:
          <ul className="diag-list">
            {diagnostics.map((d, i) => (
              <DiagnosticItem key={i} diagnostic={d} factoryUid={item.factoryUid} />
            ))}
          </ul>
        </div>
      )}
    </article>
  );
}

function ResolvedStrip({ item, onReopened, onDismiss }: { item: AttentionItem; onReopened: (item: AttentionItem) => void; onDismiss: () => void }) {
  const reopen = useAction(() => api.reopenAttention(item.id));
  return (
    <div className="attn-resolved" role="status">
      <Icon name="check" size={14} />
      <span className="attn-resolved__text">
        <strong>{resolutionText(item)}</strong> · {item.title}
      </span>
      <FormError error={reopen.error} />
      {canUndo(item) ? (
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          disabled={reopen.busy}
          onClick={async () => {
            const reopened = await reopen.run();
            if (reopened) onReopened(reopened);
          }}
        >
          <Icon name="undo" size={14} /> {reopen.busy ? 'Undoing…' : 'Undo'}
        </button>
      ) : (
        <Link className="btn btn--sm btn--ghost" to={`/f/${encodeURIComponent(item.factoryUid)}/definition`}>
          Open Definition
        </Link>
      )}
      <button type="button" className="btn btn--sm btn--ghost btn--icon" aria-label="Hide" onClick={onDismiss}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

/**
 * Open attention items with their actions. Items resolved here stay visible as
 * a one-line strip with Undo until dismissed, even after the parent refetches.
 */
export function AttentionPanel({
  items,
  artifacts,
  onChanged,
}: {
  items: readonly AttentionItem[];
  artifacts?: readonly Artifact[];
  /** Called with the server's copy after a read, resolve or reopen, so the parent can patch its state. */
  onChanged: (item: AttentionItem) => void;
}) {
  const [justResolved, setJustResolved] = useState<AttentionItem[]>([]);
  const open = items.filter((i) => i.status === 'OPEN');
  const openIds = new Set(open.map((i) => i.id));
  // If an item came back open (undo, or reopened elsewhere), its strip is stale.
  const strips = justResolved.filter((i) => !openIds.has(i.id));

  if (open.length === 0 && strips.length === 0) return null;

  return (
    <div className="attn-panel">
      {strips.map((item) => (
        <ResolvedStrip
          key={item.id}
          item={item}
          onDismiss={() => setJustResolved((list) => list.filter((i) => i.id !== item.id))}
          onReopened={(reopened) => {
            setJustResolved((list) => list.filter((i) => i.id !== item.id));
            onChanged(reopened);
          }}
        />
      ))}
      {open.map((item) => (
        <AttentionCard
          key={item.id}
          item={item}
          artifacts={artifacts}
          onRead={onChanged}
          onResolved={(resolved) => {
            setJustResolved((list) => [...list.filter((i) => i.id !== resolved.id), resolved]);
            onChanged(resolved);
          }}
        />
      ))}
    </div>
  );
}
