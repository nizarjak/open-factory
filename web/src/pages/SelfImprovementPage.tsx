/**
 * Self-improvement: scorer failures are collected per agent and, once there are
 * enough (or they are old enough), start a follow-up task that proposes a fix.
 * This page leads with what it proposed (needs review, approved, rejected; each
 * as Problem / Solution), then shows what feeds it, what is pending, and its runs.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { FactoryInboxItem, SelfImprovementRunView, SelfImprovementStatus } from '../types';
import { api, type StartedSelfImprovementRun } from '../api/api';
import { ArtifactList } from '../components/ArtifactList';
import { definitionLink } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { StatTile } from '../components/charts';
import { isOpen, notificationFlavor, notificationLabel } from '../components/NotificationActions';
import { Pill, StageTag } from '../components/StatePill';
import { Async, EmptyState, Fact, Facts, FormError, Page, PageHeader, Section, TagList, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useNow, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { parseTime, plural, shortId } from '../lib/format';
import { isFinishedStage } from '../lib/stages';
import { useLiveEvent } from '../live/hooks';
import { isManagedInGitHub } from '../state/factories';
import { useDefinition, useFactory } from './FactoryLayout';
import { collectProposals, countProposals, proposalAnchor, ProposalGroups, proposalState, ReviewBar, type ProposalState } from './selfimprovement/Proposals';

const DAY_MS = 86_400_000;

function normalize(s: SelfImprovementStatus): SelfImprovementStatus {
  return {
    ...s,
    enabled_scorers: s.enabled_scorers ?? [],
    agents: (s.agents ?? []).map((a) => ({ ...a, scorers: a.scorers ?? [] })),
    runs: (s.runs ?? []).map((r) => ({
      ...r,
      failing_run_ids: r.failing_run_ids ?? [],
      scorers: r.scorers ?? [],
      proposals: r.proposals ?? [],
      artifacts: r.artifacts ?? [],
    })),
  };
}

function ProposalStatus({ item }: { item: FactoryInboxItem }) {
  if (isOpen(item)) return <Pill tone="waiting">Waiting for review</Pill>;
  const action = item.x_wf.resolution?.action;
  // Approving a definition change merges its branch into the definition.
  if (action === 'approve') return <Pill tone="ok">{notificationFlavor(item) === 'definition_review' ? 'Merged' : 'Approved'}</Pill>;
  if (action === 'merged') return <Pill tone="ok">Merged</Pill>;
  if (action === 'request_changes') return <Pill tone="progress">Changes requested</Pill>;
  if (action === 'dismiss') return <Pill tone="muted">Dismissed</Pill>;
  if (action === 'closed') return <Pill tone="muted">Closed</Pill>;
  return <Pill tone="muted">Resolved</Pill>;
}

/** The built-in agent that does the investigating. It is managed by the platform, not listed under Agents. */
function InvestigatorCard() {
  const factory = useFactory();
  const agent = useDefinition().self_improvement_agent;
  if (!agent) return null;
  const managed = isManagedInGitHub(factory);
  return (
    <Section title="The self-improvement agent">
      <p className="si-agent__intro">
        A built-in agent, separate from the foreman, investigates the failures. It delivers either a code change (a branch or pull request, handed off like any other work) or
        a change to this factory's definition, which waits for your review.
      </p>
      <Facts>
        <Fact label="Harness">
          <code>{agent.resolved_harness || '—'}</code>
        </Fact>
        <Fact label="Model">
          <code>{agent.resolved_model || agent.model || '—'}</code>
          {(!agent.model || agent.model === 'auto') && <span className="muted"> server default</span>}
        </Fact>
        <Fact label="Configured by">
          {agent.file ? (
            <Link to={definitionLink(factory.uid, agent.file)}>
              <code>{agent.file}</code>
            </Link>
          ) : (
            <span>
              Defaults. {managed ? 'Add' : 'Create'} <code>self-improvement/agent.md</code>{' '}
              {managed ? (
                <>
                  to the <Link to={definitionLink(factory.uid)}>definition</Link> in GitHub
                </>
              ) : (
                <>
                  in <Link to={definitionLink(factory.uid)}>Definition</Link>
                </>
              )}{' '}
              to set its model or add guidance.
            </span>
          )}
        </Fact>
      </Facts>
      {agent.guidance?.trim() && (
        <details className="def-card__details">
          <summary>Guidance</summary>
          <pre className="prose-block" tabIndex={0}>
            {agent.guidance}
          </pre>
        </details>
      )}
    </Section>
  );
}

function AgentsTable({ status }: { status: SelfImprovementStatus }) {
  const now = useNow();
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Agent</th>
            <th scope="col">Unreviewed failures</th>
            <th scope="col">Oldest failure</th>
            <th scope="col">Scorers</th>
            <th scope="col">Next run</th>
          </tr>
        </thead>
        <tbody>
          {status.agents.map((a) => {
            const oldest = parseTime(a.oldest_failure_at);
            const ageDays = oldest === undefined ? undefined : (now - oldest) / DAY_MS;
            const overCount = a.unreviewed_failures >= status.threshold;
            const overAge = ageDays !== undefined && ageDays >= status.max_age_days;
            return (
              <tr key={a.agent}>
                <td>
                  <code>{a.agent}</code>
                </td>
                <td>
                  <span className={overCount ? 'num over' : 'num'}>{a.unreviewed_failures}</span>
                  <span className="muted"> of {status.threshold} needed</span>
                </td>
                <td>
                  {a.oldest_failure_at ? (
                    <>
                      <span className={overAge ? 'over' : undefined}>
                        <TimeAgo ts={a.oldest_failure_at} />
                      </span>
                      <span className="muted"> · limit {plural(status.max_age_days, 'day')}</span>
                    </>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td>
                  <TagList items={a.scorers} empty="—" />
                </td>
                <td>
                  {a.due ? (
                    <Pill tone="waiting" title={overCount ? 'Enough unreviewed failures' : 'The oldest failure passed the age limit'}>
                      Due
                    </Pill>
                  ) : a.unreviewed_failures > 0 ? (
                    <span className="muted">Not yet due</span>
                  ) : (
                    <span className="muted">Nothing to review</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The numbers at the top: how many runs failed, and how the proposals made from them fared. */
function Summary({ status }: { status: SelfImprovementStatus }) {
  const investigated = new Set(status.runs.flatMap((r) => r.failing_run_ids)).size;
  const waiting = status.agents.reduce((n, a) => n + a.unreviewed_failures, 0);
  const counts = countProposals(collectProposals(status.runs));
  const total = counts.pending + counts.approved + counts.rejected;
  return (
    <div className="stats si-summary">
      <StatTile
        label="Failed runs"
        value={investigated + waiting}
        hint={
          <>
            {investigated} investigated in {plural(status.runs.length, 'run')} · {waiting} waiting
          </>
        }
      />
      <StatTile
        label="Needs review"
        value={counts.pending}
        hint={counts.pending === 0 ? 'No proposal is waiting for you' : `${plural(counts.pending, 'proposal')} waiting for a decision`}
      />
      <div className="stat si-summary__bar">
        <div className="stat__label">Proposals</div>
        <div className="stat__value">{total}</div>
        <ReviewBar counts={counts} />
      </div>
    </div>
  );
}

const PROPOSAL_GROUPS: ProposalState[] = ['pending', 'approved', 'rejected'];

function RunCard({ run, onReview }: { run: SelfImprovementRunView; /** Go to this proposal's card at the top of the page. */ onReview: (item: FactoryInboxItem) => void }) {
  const failing = run.failing_run_ids;
  const taskPath = `/tasks/${encodeURIComponent(run.task_uid)}`;
  return (
    <li className="si-run">
      <div className="si-run__head">
        <code className="si-run__agent">{run.agent}</code>
        <span className="type-tag">{run.trigger}</span>
        <TimeAgo ts={run.created_at} />
        <span className="si-run__spacer" />
        {run.task ? (
          <>
            <StageTag stage={run.task.stage} />
            <Link to={taskPath} className="si-run__work">
              {run.task.title || `Task ${shortId(run.task_uid)}`}
            </Link>
          </>
        ) : (
          <Link to={taskPath}>
            task <code>{shortId(run.task_uid)}</code>
          </Link>
        )}
        {run.run_id && (
          <Link to={`/runs/${encodeURIComponent(run.run_id)}`} title={run.run_id}>
            run <code>{shortId(run.run_id)}</code>
          </Link>
        )}
      </div>

      <dl className="si-run__facts">
        <div>
          <dt>Scorers</dt>
          <dd>
            <TagList items={run.scorers} empty="—" />
          </dd>
        </div>
        <div>
          <dt>Regressions addressed</dt>
          <dd>
            {failing.length === 0 ? (
              <span className="muted">None recorded</span>
            ) : (
              <span className="link-row">
                {failing.map((id) => (
                  <Link key={id} to={`/runs/${encodeURIComponent(id)}?tab=scores`} title={id}>
                    run <code>{shortId(id)}</code>
                  </Link>
                ))}
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>Proposals</dt>
          <dd>
            {run.proposals.length === 0 ? (
              <span className="muted">
                {run.task && isFinishedStage(run.task.stage) ? 'It finished without proposing a change.' : 'Nothing proposed yet.'}
              </span>
            ) : (
              <ul className="si-proposals">
                {run.proposals.map((p) => (
                  <li key={p.notification_uid}>
                    <ProposalStatus item={p} />
                    <span className="muted">{notificationLabel(p)}</span>
                    <span className="si-proposals__title">{p.title}</span>
                    {isOpen(p) && (
                      <button type="button" className="btn btn--sm" title="Go to this proposal’s card above" onClick={() => onReview(p)}>
                        Review
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </dd>
        </div>
      </dl>

      {run.artifacts.length > 0 && (
        <div className="si-run__artifacts">
          <ArtifactList artifacts={run.artifacts} />
        </div>
      )}
    </li>
  );
}

export function SelfImprovementPage() {
  const factory = useFactory();
  useTitle(`Self-improvement · ${factory.name}`);
  const scorersPath = `/f/${encodeURIComponent(factory.uid)}/scorers`;
  // A GitHub-managed definition is changed in its repository; reading and starting a run still work here.
  const managed = isManagedInGitHub(factory);

  const query = useApi(`self-improvement:${factory.uid}`, async (signal) => normalize(await api.selfImprovement(factory.uid, signal)));
  const refetchSoon = useDebouncedCallback(query.refetch, 800);
  useLiveEvent((event) => {
    if (
      (event.type === 'self_improvement' && event.factory_uid === factory.uid) ||
      (event.type === 'score' && event.factory_uid === factory.uid) ||
      (event.type === 'notification' && event.item.factory_uid === factory.uid) ||
      (event.type === 'task' && event.task.factory_uid === factory.uid) ||
      (event.type === 'factory' && event.uid === factory.uid)
    ) {
      refetchSoon();
    }
  });

  const [params, update] = useUrlState();
  const group = PROPOSAL_GROUPS.find((g) => g === params.get('proposals')) ?? 'pending';
  /** A proposal was resolved or read here: show the fresh copy without waiting for the refetch. */
  const { setData } = query;
  const patchProposal = (item: FactoryInboxItem) => {
    setData((s) => ({ ...s, runs: s.runs.map((r) => ({ ...r, proposals: r.proposals.map((p) => (p.notification_uid === item.notification_uid ? item : p)) })) }));
    refetchSoon();
  };

  // "Review" in the runs list goes to the proposal's card: open the group it is in, then bring the card into view.
  const [target, setTarget] = useState<{ uid: string; at: number } | undefined>(undefined);
  const reviewProposal = (item: FactoryInboxItem) => {
    const g = proposalState(item);
    update({ proposals: g === 'pending' ? null : g });
    setTarget({ uid: item.notification_uid, at: Date.now() });
  };
  useEffect(() => {
    if (!target) return;
    const el = document.getElementById(proposalAnchor(target.uid));
    if (!el) return;
    el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    el.focus({ preventScroll: true });
    el.classList.add('ps--target');
    const timer = setTimeout(() => el.classList.remove('ps--target'), 2400);
    return () => {
      clearTimeout(timer);
      el.classList.remove('ps--target');
    };
  }, [target, group]);

  const [started, setStarted] = useState<StartedSelfImprovementRun[] | undefined>(undefined);
  const runNow = useAction(() => api.runSelfImprovement(factory.uid));

  return (
    <Page>
      <PageHeader
        eyebrow={factory.name}
        title="Self-improvement"
        meta={
          <span className="muted">
            When scorers fail an agent's runs, a follow-up task investigates and proposes a fix to the code or to this factory's own definition. Nothing is adopted
            without your review.
          </span>
        }
        actions={
          <button
            type="button"
            className="btn btn--sm btn--primary"
            disabled={runNow.busy}
            title="Start a run now for every agent with unreviewed failures, without waiting for the threshold"
            onClick={async () => {
              setStarted(undefined);
              const res = await runNow.run();
              if (res) {
                setStarted(res.started ?? []);
                query.refetch();
              }
            }}
          >
            <Icon name="play" size={14} /> {runNow.busy ? 'Starting…' : 'Run now'}
          </button>
        }
      />

      <FormError error={runNow.error} />
      {started && (
        <div className="banner" role="status">
          {started.length === 0 ? (
            <span>Nothing to do: no agent has an unreviewed failure.</span>
          ) : (
            <span>
              Started {plural(started.length, 'run')}:{' '}
              {started.map((r, i) => (
                <span key={r.uid}>
                  {i > 0 ? ', ' : ''}
                  <Link to={`/tasks/${encodeURIComponent(r.task_uid)}`}>{r.agent}</Link>
                </span>
              ))}
              .
            </span>
          )}
          <button type="button" className="btn btn--sm btn--ghost btn--icon" aria-label="Hide" onClick={() => setStarted(undefined)}>
            <Icon name="x" size={14} />
          </button>
        </div>
      )}

      <Async query={query} label="Loading self-improvement">
        {(status) => (
          <>
            <Summary status={status} />

            <ProposalGroups
              entries={collectProposals(status.runs)}
              group={group}
              onGroup={(g) => update({ proposals: g === 'pending' ? null : g })}
              onChanged={patchProposal}
            />

            <Section title="Scorers that feed it" count={status.enabled_scorers.length}>
              {status.enabled_scorers.length === 0 ? (
                <EmptyState
                  compact
                  title="No scorer feeds self-improvement yet"
                  action={
                    <Link to={scorersPath} className="btn btn--sm">
                      Open Scorers
                    </Link>
                  }
                >
                  {managed ? (
                    <>
                      Set <code>selfImprovement: true</code> in a scorer's file in GitHub.
                    </>
                  ) : (
                    'Turn on "Feeds self-improvement" for a scorer.'
                  )}{' '}
                  From then on its failures are collected here, per agent.
                </EmptyState>
              ) : (
                <p className="si-feed">
                  <TagList items={status.enabled_scorers} />
                  <span className="muted">
                    A run starts for an agent at {plural(status.threshold, 'unreviewed failure')}, or when its oldest one is {plural(status.max_age_days, 'day')} old.{' '}
                    <Link to={scorersPath}>{managed ? 'See which scorers feed it' : 'Change which scorers feed it'}</Link>
                  </span>
                </p>
              )}
            </Section>

            <Section title="Agents" count={status.agents.length} flush={status.agents.length > 0}>
              {status.agents.length === 0 ? (
                <EmptyState compact title="No agent has unreviewed failures">
                  An agent is listed here while runs of it that failed a feeding scorer are waiting to be investigated.
                </EmptyState>
              ) : (
                <AgentsTable status={status} />
              )}
            </Section>

            <InvestigatorCard />

            <Section title="Runs" count={status.runs.length} flush={status.runs.length > 0}>
              {status.runs.length === 0 ? (
                <EmptyState compact title="Self-improvement has not run yet">
                  It starts on its own when an agent is due, or use Run now to start it for every agent with unreviewed failures.
                </EmptyState>
              ) : (
                <ul className="si-runs">
                  {status.runs.map((run) => (
                    <RunCard key={run.uid} run={run} onReview={reviewProposal} />
                  ))}
                </ul>
              )}
            </Section>
          </>
        )}
      </Async>
    </Page>
  );
}
