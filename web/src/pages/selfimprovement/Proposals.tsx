/**
 * What self-improvement proposed, grouped by where each proposal stands (needs review,
 * approved, rejected). A proposal reads as Problem / Solution: the runs that failed and the
 * scorers that failed them on one side, the change to the definition and its diff on the other.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { DefinitionChange, FactoryInboxItem, RunScoreItem, SelfImprovementRunView } from '../../types';
import { api } from '../../api/api';
import { definitionLink } from '../../components/Diagnostics';
import { DiffView } from '../../components/DiffView';
import { Markdown } from '../../components/Markdown';
import { isOpen, NotificationCard } from '../../components/NotificationActions';
import { Pill, type Tone } from '../../components/StatePill';
import { EmptyState, ExternalLink, FormError, isSafeUrl, TagList, Tabs, TimeAgo, type TabDef } from '../../components/ui';
import { useApi } from '../../hooks/useApi';
import { shortId } from '../../lib/format';

export type ProposalState = 'pending' | 'approved' | 'rejected';

/**
 * Where a proposal stands. Approving a definition change merges it (`approve`; `merged` when the
 * pull request was merged on the code host). Every other way of closing one — changes requested,
 * dismissed, closed — means it was not adopted as proposed.
 */
export function proposalState(item: FactoryInboxItem): ProposalState {
  if (isOpen(item)) return 'pending';
  const action = item.x_wf.resolution?.action;
  return action === 'approve' || action === 'merged' ? 'approved' : 'rejected';
}

export interface ProposalEntry {
  run: SelfImprovementRunView;
  item: FactoryInboxItem;
  state: ProposalState;
}

/** The `id` of a proposal's card on the page, for links that go to it. */
export function proposalAnchor(notificationUid: string): string {
  return `proposal-${notificationUid}`;
}

/** Every proposal of every run, newest first. */
export function collectProposals(runs: readonly SelfImprovementRunView[]): ProposalEntry[] {
  return runs
    .flatMap((run) => run.proposals.map((item) => ({ run, item, state: proposalState(item) })))
    .sort((a, b) => b.item.created_at.localeCompare(a.item.created_at));
}

export function countProposals(entries: readonly ProposalEntry[]): Record<ProposalState, number> {
  const counts: Record<ProposalState, number> = { pending: 0, approved: 0, rejected: 0 };
  for (const e of entries) counts[e.state] += 1;
  return counts;
}

const STATE_LABEL: Record<ProposalState, string> = { approved: 'approved', rejected: 'rejected', pending: 'pending' };
const BAR_ORDER: ProposalState[] = ['approved', 'rejected', 'pending'];

/** One bar split by outcome, with the counts spelled out so the colors are never the only cue. */
export function ReviewBar({ counts }: { counts: Record<ProposalState, number> }) {
  const total = counts.approved + counts.rejected + counts.pending;
  const text = BAR_ORDER.map((s) => `${counts[s]} ${STATE_LABEL[s]}`).join(', ');
  return (
    <div className="review-bar">
      <div className="review-bar__track" role="img" aria-label={total === 0 ? 'No proposals yet' : `Proposals: ${text}`}>
        {total > 0 &&
          BAR_ORDER.filter((s) => counts[s] > 0).map((s) => (
            <span key={s} className={`review-bar__seg review-bar__seg--${s}`} style={{ flexGrow: counts[s] }} title={`${counts[s]} ${STATE_LABEL[s]}`} />
          ))}
      </div>
      <ul className="review-bar__legend">
        {BAR_ORDER.map((s) => (
          <li key={s}>
            <span className={`review-bar__key review-bar__seg--${s}`} aria-hidden="true" />
            <span className="num">{counts[s]}</span> {STATE_LABEL[s]}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------- problem

const RUNS_SHOWN = 8;
const REASONS_FOR = 6;

/** What the judges said about the failing runs. Mounted on demand: it reads each run's scores. */
function FailureReasons({ runIds, scorers }: { runIds: readonly string[]; scorers: readonly string[] }) {
  const ids = runIds.slice(0, REASONS_FOR);
  const query = useApi(`si-reasons:${ids.join(',')}`, async (signal) => {
    const all = await Promise.all(ids.map((id) => api.runScores(id, signal).then((r) => r.scores ?? [], () => [] as RunScoreItem[])));
    return ids.map((id, i) => ({
      id,
      failures: (all[i] ?? []).filter((s) => s.x_wf?.outcome === 'fail' && (scorers.length === 0 || scorers.includes(s.scorer_name))),
    }));
  });
  if (query.data === undefined) return query.error ? <FormError error={query.error} /> : <p className="muted">Loading what the judges said…</p>;
  const rows = query.data.filter((r) => r.failures.length > 0);
  if (rows.length === 0) return <p className="muted">The judges' reasons for these runs are no longer available.</p>;
  return (
    <ul className="ps-reasons">
      {rows.map((r) => (
        <li key={r.id}>
          <Link to={`/runs/${encodeURIComponent(r.id)}?tab=scores`} title={r.id}>
            run <code>{shortId(r.id)}</code>
          </Link>
          <ul>
            {r.failures.map((s) => (
              <li key={`${s.scorer_uid}:${s.attempted_at}`}>
                <code>{s.scorer_name}</code>
                {s.classification ? <span className="muted"> · {s.classification}</span> : null}
                {s.x_wf.reason ? <p className="ps-reasons__text">{s.x_wf.reason}</p> : <span className="muted"> · no reason recorded</span>}
              </li>
            ))}
          </ul>
        </li>
      ))}
      {runIds.length > ids.length && <li className="muted">Showing the first {ids.length} runs.</li>}
    </ul>
  );
}

function Problem({ run }: { run: SelfImprovementRunView }) {
  const failing = run.failing_run_ids;
  const [allRuns, setAllRuns] = useState(false);
  const [reasons, setReasons] = useState(false);
  const shown = allRuns ? failing : failing.slice(0, RUNS_SHOWN);
  return (
    <div className="ps__col ps__col--problem">
      <h4 className="ps__label">Problem</h4>
      <p className="ps__lead">
        <span className="ps__count num">{failing.length}</span>
        <span>
          {failing.length === 1 ? 'run' : 'runs'} of <code>{run.agent}</code> failed
          {run.scorers.length > 0 ? (run.scorers.length === 1 ? ' a scorer' : ` ${run.scorers.length} scorers`) : ''}
        </span>
      </p>
      <dl className="ps__facts">
        <div>
          <dt>Scorers</dt>
          <dd>
            <TagList items={run.scorers} empty="None recorded" />
          </dd>
        </div>
        <div>
          <dt>Failed runs</dt>
          <dd>
            {failing.length === 0 ? (
              <span className="muted">None recorded</span>
            ) : (
              <span className="link-row">
                {shown.map((id) => (
                  <Link key={id} to={`/runs/${encodeURIComponent(id)}?tab=scores`} title={id}>
                    run <code>{shortId(id)}</code>
                  </Link>
                ))}
                {failing.length > RUNS_SHOWN && (
                  <button type="button" className="link-btn" onClick={() => setAllRuns((v) => !v)}>
                    {allRuns ? 'Show fewer' : `and ${failing.length - RUNS_SHOWN} more`}
                  </button>
                )}
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>Investigated by</dt>
          <dd>
            <span className="link-row">
              <Link to={`/tasks/${encodeURIComponent(run.task_uid)}`}>{run.task?.title || `task ${shortId(run.task_uid)}`}</Link>
              {run.run_id && (
                <Link to={`/runs/${encodeURIComponent(run.run_id)}`} title={run.run_id}>
                  run <code>{shortId(run.run_id)}</code>
                </Link>
              )}
            </span>
          </dd>
        </div>
      </dl>
      {failing.length > 0 && (
        <div className="ps__reasons">
          <button type="button" className="btn btn--sm" aria-expanded={reasons} onClick={() => setReasons((v) => !v)}>
            {reasons ? 'Hide the judges’ reasons' : 'Show the judges’ reasons'}
          </button>
          {reasons && <FailureReasons runIds={failing} scorers={run.scorers} />}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- solution

const FILE_STATUS: Record<DefinitionChange['files'][number]['status'], { label: string; mod: string }> = {
  added: { label: 'add', mod: 'added' },
  modified: { label: 'edit', mod: 'modified' },
  deleted: { label: 'delete', mod: 'deleted' },
};

function resolutionPill(item: FactoryInboxItem): { tone: Tone; label: string } {
  switch (item.x_wf.resolution?.action) {
    case 'approve':
    case 'merged':
      return { tone: 'ok', label: item.x_wf.definition_change ? 'Merged' : 'Approved' };
    case 'request_changes':
      return { tone: 'fail', label: 'Changes requested' };
    case 'dismiss':
      return { tone: 'muted', label: 'Dismissed' };
    case 'closed':
      return { tone: 'muted', label: 'Closed' };
    default:
      return { tone: 'muted', label: 'Resolved' };
  }
}

/** A proposal that was already decided: what it changed, and what was decided. */
function ResolvedSolution({ item, state }: { item: FactoryInboxItem; state: ProposalState }) {
  const change = item.x_wf.definition_change;
  const resolution = item.x_wf.resolution;
  const pill = resolutionPill(item);
  const files = change?.files ?? [];
  const summary = change?.summary?.trim();
  return (
    <div className="ps-solution">
      <div className="ps-solution__head">
        <Pill tone={pill.tone}>{pill.label}</Pill>
        <strong className="ps-solution__title">{item.title}</strong>
      </div>
      <p className="ps-solution__meta muted">
        {item.x_wf.resolved_at ? (
          <>
            decided <TimeAgo ts={item.x_wf.resolved_at} />
          </>
        ) : (
          <>
            proposed <TimeAgo ts={item.created_at} />
          </>
        )}
        {resolution?.by ? ` by ${resolution.by}` : ''}
        {state === 'approved' && (
          <>
            {' · '}
            <Link to={definitionLink(item.factory_uid)}>now part of the definition</Link>
          </>
        )}
      </p>
      {resolution?.message && (
        <blockquote className="ps-solution__note">
          <Markdown text={resolution.message} />
        </blockquote>
      )}
      {item.description && <Markdown text={item.description} />}
      {summary && summary !== item.description?.trim() && <Markdown text={summary} />}
      {change?.branch && (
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
      {change?.diff?.trim() ? (
        <details className="ps-solution__diff">
          <summary>Diff of the proposed change</summary>
          <DiffView diff={change.diff} />
        </details>
      ) : (
        <p className="muted">{change ? 'This change came without a diff.' : 'The proposed change is no longer recorded.'}</p>
      )}
    </div>
  );
}

function ProposalCard({ entry, onChanged }: { entry: ProposalEntry; onChanged: (item: FactoryInboxItem) => void }) {
  const { run, item, state } = entry;
  return (
    <li className={`ps ps--${state}`} id={proposalAnchor(item.notification_uid)} tabIndex={-1}>
      <div className="ps__head">
        <code className="ps__agent">{run.agent}</code>
        <span className="type-tag">{run.trigger}</span>
        <span className="muted">
          proposed <TimeAgo ts={item.created_at} />
        </span>
      </div>
      <div className="ps__grid">
        <Problem run={run} />
        <div className="ps__col ps__col--solution">
          <h4 className="ps__label">Solution</h4>
          {state === 'pending' ? (
            // The same card as on Home and the task page: approve and merge, request changes, or dismiss.
            <NotificationCard item={item} artifacts={run.artifacts} onResolved={onChanged} onRead={onChanged} />
          ) : (
            <ResolvedSolution item={item} state={state} />
          )}
        </div>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------- groups

const GROUP_LABEL: Record<ProposalState, string> = { pending: 'Needs review', approved: 'Approved', rejected: 'Rejected' };
const GROUPS: ProposalState[] = ['pending', 'approved', 'rejected'];

const EMPTY: Record<ProposalState, { title: string; text: string }> = {
  pending: { title: 'Nothing needs your review', text: 'A proposed change to the definition appears here and waits until someone approves or rejects it.' },
  approved: { title: 'No proposal has been approved yet', text: 'Approved changes are merged into the definition and listed here.' },
  rejected: { title: 'No proposal has been rejected', text: 'Proposals that were dismissed, closed or sent back for changes are listed here.' },
};

export function ProposalGroups({
  entries,
  group,
  onGroup,
  onChanged,
}: {
  entries: readonly ProposalEntry[];
  group: ProposalState;
  onGroup: (group: ProposalState) => void;
  /** Called with the fresh copy after a proposal was resolved or read. */
  onChanged: (item: FactoryInboxItem) => void;
}) {
  const counts = countProposals(entries);
  const tabs: TabDef<ProposalState>[] = GROUPS.map((id) => ({ id, label: GROUP_LABEL[id], count: counts[id] }));
  const shown = entries.filter((e) => e.state === group);
  /** Where the proposal resolved a moment ago went, so it does not seem to vanish from "Needs review". */
  const [moved, setMoved] = useState<{ title: string; to: ProposalState } | undefined>(undefined);

  return (
    <section className="ps-groups" aria-label="Proposals">
      <Tabs
        tabs={tabs}
        value={group}
        onChange={(id) => {
          setMoved(undefined);
          onGroup(id);
        }}
        label="Proposals by review state"
      />
      {moved && moved.to !== group && (
        <div className="banner" role="status">
          <span>
            <strong>{moved.title}</strong> is now under {GROUP_LABEL[moved.to]}.
          </span>
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => {
              onGroup(moved.to);
              setMoved(undefined);
            }}
          >
            Show {GROUP_LABEL[moved.to].toLowerCase()}
          </button>
        </div>
      )}
      {shown.length === 0 ? (
        <EmptyState compact title={EMPTY[group].title}>
          {EMPTY[group].text}
        </EmptyState>
      ) : (
        <ul className="ps-list">
          {shown.map((entry) => (
            <ProposalCard
              key={entry.item.notification_uid}
              entry={entry}
              onChanged={(item) => {
                const to = proposalState(item);
                if (to !== entry.state) setMoved({ title: item.title, to });
                onChanged(item);
              }}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
