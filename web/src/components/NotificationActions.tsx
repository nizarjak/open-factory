/**
 * Notifications: the places the factory pauses for a human (question, spec
 * review, change review, a proposed change to its own definition) plus
 * blocked/failed notices. Used on Home and on the task page so the actions
 * are identical everywhere.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import type { ArtifactItem, DefinitionChange, FactoryInboxItem, ResolveNotificationRequest } from '../types';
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

/** What a notification is, for labels and styling. A definition change arrives as a `spec_review` with `x_wf.definition_change`. */
export type NotificationFlavor = 'question' | 'spec_review' | 'pr_review' | 'definition_review' | 'blocked' | 'failed';

export function notificationFlavor(item: Pick<FactoryInboxItem, 'kind' | 'x_wf'>): NotificationFlavor {
  if (item.x_wf?.definition_change) return 'definition_review';
  return item.kind === 'answer_question' ? 'question' : item.kind;
}

const FLAVOR_LABEL: Record<NotificationFlavor, string> = {
  question: 'Question',
  spec_review: 'Spec review',
  pr_review: 'Change review',
  definition_review: 'Definition change',
  blocked: 'Blocked',
  failed: 'Failed',
};

export function notificationLabel(item: Pick<FactoryInboxItem, 'kind' | 'x_wf'>): string {
  return FLAVOR_LABEL[notificationFlavor(item)] ?? item.kind;
}

export function isOpen(item: FactoryInboxItem): boolean {
  return item.x_wf.status === 'OPEN';
}

const RESOLUTION_TEXT: Record<string, string> = {
  answer: 'Answer sent',
  approve: 'Spec approved',
  request_changes: 'Changes requested',
  merged: 'Marked as merged',
  closed: 'Closed without merging',
  dismiss: 'Marked as resolved',
};

function resolutionText(item: FactoryInboxItem): string {
  const action = item.x_wf.resolution?.action ?? '';
  if (item.x_wf.definition_change) {
    if (action === 'approve' || action === 'merged') return 'Definition change merged';
    if (action === 'dismiss') return 'Definition change dismissed';
  }
  return RESOLUTION_TEXT[action] ?? 'Resolved';
}

/** Merging a definition change rewrites the definition; reopening the notification would not take that back. */
function canUndo(item: FactoryInboxItem): boolean {
  const action = item.x_wf.resolution?.action;
  return !(item.x_wf.definition_change && (action === 'approve' || action === 'merged'));
}

// Read receipts are sent once per item per page load, however many times a card mounts.
const readSent = new Set<string>();

/** After "mark unread": opening the notification again counts as reading it again. */
export function forgetRead(uid: string): void {
  readSent.delete(uid);
}

type Action = ResolveNotificationRequest['action'];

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
  item: FactoryInboxItem;
  busy: boolean;
  resolve: (action: Action, message?: string) => void;
}) {
  const flavor = notificationFlavor(item);
  const options = (item.questions ?? []).flatMap((q) => q.options ?? []);
  const change = item.x_wf.definition_change;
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

  if (flavor === 'question') {
    return (
      <div className="attn__controls">
        {options.length > 0 && (
          <div className="attn__options" role="group" aria-label="Suggested answers">
            {options.map((option) => (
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

  if (flavor === 'spec_review' || flavor === 'pr_review' || flavor === 'definition_review') {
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
          {flavor === 'spec_review' ? (
            <button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={() => resolve('approve')}>
              <Icon name="check" size={14} /> Approve
            </button>
          ) : flavor === 'definition_review' ? (
            isSafeUrl(change?.pull_request_url) ? (
              // A GitHub-managed definition changes by pull request; merging it there closes this review.
              <a className="btn btn--primary btn--sm" href={change.pull_request_url} target="_blank" rel="noreferrer noopener">
                Review pull request <Icon name="external" size={12} />
              </a>
            ) : (
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={busy}
                title={`Merges ${change?.branch ? `branch ${change.branch}` : 'the proposed change'} into the factory's definition`}
                onClick={() => resolve('approve')}
              >
                <Icon name="check" size={14} /> {busy ? 'Merging…' : 'Approve & merge'}
              </button>
            )
          ) : (
            <button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={() => resolve('merged')}>
              <Icon name="check" size={14} /> Mark as merged
            </button>
          )}
          <button type="button" className="btn btn--sm" disabled={busy} onClick={() => setCommenting(true)}>
            Request changes
          </button>
          {flavor === 'pr_review' && (
            <button type="button" className="btn btn--sm btn--ghost" disabled={busy} onClick={() => resolve('closed')}>
              Closed without merging
            </button>
          )}
          {flavor === 'definition_review' && (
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

const FILE_STATUS: Record<DefinitionChange['files'][number]['status'], { label: string; mod: string }> = {
  added: { label: 'add', mod: 'added' },
  modified: { label: 'edit', mod: 'modified' },
  deleted: { label: 'delete', mod: 'deleted' },
};

/** What a definition change proposes: a summary, the branch, the files it touches, and the diff. */
function DefinitionChangeView({ change, body }: { change: DefinitionChange; /** The notification's description, to avoid printing the same text twice. */ body?: string }) {
  const files = change.files ?? [];
  return (
    <div className="proposal">
      {change.summary && change.summary.trim() !== body?.trim() && <Markdown text={change.summary} className="proposal__summary" />}
      {change.branch && (
        <p className="muted">
          Proposed on branch <code>{change.branch}</code>
          {isSafeUrl(change.pull_request_url) && (
            <>
              {' · '}
              <ExternalLink href={change.pull_request_url}>pull request</ExternalLink>
            </>
          )}
        </p>
      )}
      {files.length > 0 && (
        <ul className="proposal__files" aria-label="Files in this change">
          {files.map((f) => {
            const status = FILE_STATUS[f.status] ?? FILE_STATUS.modified;
            return (
              <li key={f.path}>
                <span className={`tree__status tree__status--${status.mod}`}>{status.label}</span>
                <code>{f.path}</code>
              </li>
            );
          })}
        </ul>
      )}
      {change.diff?.trim() ? (
        <DiffView diff={change.diff} />
      ) : (
        <p className="muted">This change came without a diff. Approving merges the files listed above as the agent proposed them.</p>
      )}
    </div>
  );
}

export function NotificationCard({
  item,
  artifacts,
  onResolved,
  onRead,
}: {
  item: FactoryInboxItem;
  /** Artifacts of the task, to resolve `x_wf.artifact_uids` into full rows. */
  artifacts?: readonly ArtifactItem[];
  onResolved: (item: FactoryInboxItem) => void;
  /** Called once the read receipt is recorded. */
  onRead?: (item: FactoryInboxItem) => void;
}) {
  const uid = item.notification_uid;
  const flavor = notificationFlavor(item);
  const change = item.x_wf.definition_change;
  const resolve = useAction((req: ResolveNotificationRequest) => api.resolveNotification(uid, req));

  // Opening a notification marks it read.
  const onReadRef = useRef(onRead);
  const itemRef = useRef(item);
  useEffect(() => {
    onReadRef.current = onRead;
    itemRef.current = item;
  });
  const open = isOpen(item);
  useEffect(() => {
    if (!open || item.is_read !== false || readSent.has(uid)) return;
    readSent.add(uid);
    api.markNotificationsRead([uid]).then(
      (res) => {
        if (res?.outcomes?.some((o) => o.notification_uid === uid && o.ok)) onReadRef.current?.({ ...itemRef.current, is_read: true });
      },
      () => {
        readSent.delete(uid);
      },
    );
  }, [uid, open, item.is_read]);

  const { refetch: refetchFactories } = useFactories();
  const onResolve = async (action: Action, message?: string) => {
    const resolved = await resolve.run(message ? { action, message } : { action });
    if (!resolved) return;
    // A merged change rewrote the definition every factory page reads from.
    if (change && action === 'approve') refetchFactories();
    onResolved(resolved);
  };
  // Merging a definition change is refused if the result would no longer validate.
  const diagnostics = diagnosticsOf(resolve.error);

  const links = (item.artifacts ?? []).filter((l) => isSafeUrl(l.url));
  const artifactUids = item.x_wf.artifact_uids ?? [];
  const label = notificationLabel(item);

  return (
    <article className={`attn attn--${flavor}`} aria-label={`${label}: ${item.title}`}>
      <header className="attn__head">
        <span className="attn__kind">{label}</span>
        <h3 className="attn__title">{item.title}</h3>
        <span className="attn__meta">
          <TimeAgo ts={item.created_at} />
          {item.run_id && <Link to={`/runs/${encodeURIComponent(item.run_id)}`}>view run</Link>}
        </span>
      </header>
      {item.description && <Markdown text={item.description} className="attn__body" />}
      {change && <DefinitionChangeView change={change} body={item.description} />}
      {links.length > 0 && (
        <ul className="attn__links">
          {links.map((l) => (
            <li key={l.url}>
              <ExternalLink href={l.url}>{l.title || l.url}</ExternalLink>
            </li>
          ))}
        </ul>
      )}
      {artifactUids.length > 0 && (
        <ul className="artifact-list artifact-list--inset">
          {artifactUids.map((id) => {
            const artifact = artifacts?.find((a) => a.x_wf.uid === id);
            return artifact ? <ArtifactRow key={id} artifact={artifact} /> : <ArtifactById key={id} id={id} />;
          })}
        </ul>
      )}
      <Controls item={item} busy={resolve.busy} resolve={(action, message) => void onResolve(action, message)} />
      <FormError error={resolve.error} />
      {diagnostics.length > 0 && (
        <div className="attn__diagnostics" role="alert">
          <strong>Nothing was merged.</strong> The server refused this change to the definition:
          <ul className="diag-list">
            {diagnostics.map((d, i) => (
              <DiagnosticItem key={i} diagnostic={d} factoryUid={item.factory_uid} />
            ))}
          </ul>
        </div>
      )}
    </article>
  );
}

function ResolvedStrip({ item, onReopened, onDismiss }: { item: FactoryInboxItem; onReopened: (item: FactoryInboxItem) => void; onDismiss: () => void }) {
  const reopen = useAction(() => api.reopenNotification(item.notification_uid));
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
        <Link className="btn btn--sm btn--ghost" to={`/f/${encodeURIComponent(item.factory_uid)}/definition`}>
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
 * Open notifications with their actions. Those resolved here stay visible as
 * a one-line strip with Undo until dismissed, even after the parent refetches.
 */
export function NotificationPanel({
  items,
  artifacts,
  onChanged,
}: {
  items: readonly FactoryInboxItem[];
  artifacts?: readonly ArtifactItem[];
  /** Called with the fresh copy after a read, resolve or reopen, so the parent can patch its state. */
  onChanged: (item: FactoryInboxItem) => void;
}) {
  const [justResolved, setJustResolved] = useState<FactoryInboxItem[]>([]);
  const open = items.filter(isOpen);
  const openIds = new Set(open.map((i) => i.notification_uid));
  // If a notification came back open (undo, or reopened elsewhere), its strip is stale.
  const strips = justResolved.filter((i) => !openIds.has(i.notification_uid));

  if (open.length === 0 && strips.length === 0) return null;

  return (
    <div className="attn-panel">
      {strips.map((item) => (
        <ResolvedStrip
          key={item.notification_uid}
          item={item}
          onDismiss={() => setJustResolved((list) => list.filter((i) => i.notification_uid !== item.notification_uid))}
          onReopened={(reopened) => {
            setJustResolved((list) => list.filter((i) => i.notification_uid !== item.notification_uid));
            onChanged(reopened);
          }}
        />
      ))}
      {open.map((item) => (
        <NotificationCard
          key={item.notification_uid}
          item={item}
          artifacts={artifacts}
          onRead={onChanged}
          onResolved={(resolved) => {
            setJustResolved((list) => [...list.filter((i) => i.notification_uid !== resolved.notification_uid), resolved]);
            onChanged(resolved);
          }}
        />
      ))}
    </div>
  );
}
