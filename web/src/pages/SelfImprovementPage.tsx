/**
 * Self-improvement: scorer failures are collected per agent and, once there are
 * enough (or they are old enough), start a follow-up work item that proposes a
 * fix. This page shows what feeds it, what is pending, and what it produced.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { AttentionItem, FactoryView, SelfImprovementRun, SelfImprovementStatus } from '../types';
import { api } from '../api/api';
import { ArtifactList } from '../components/ArtifactList';
import { definitionLink } from '../components/Diagnostics';
import { ATTENTION_LABEL } from '../components/AttentionActions';
import { Icon } from '../components/Icon';
import { Pill, StageTag } from '../components/StatePill';
import { Async, EmptyState, Fact, Facts, FormError, Page, PageHeader, Section, TagList, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useNow, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { parseTime, plural, shortId } from '../lib/format';
import { useLiveEvent } from '../live/hooks';
import { useFactory } from './FactoryLayout';

const DAY_MS = 86_400_000;

function normalize(s: SelfImprovementStatus): SelfImprovementStatus {
  return {
    ...s,
    enabledScorers: s.enabledScorers ?? [],
    agents: s.agents ?? [],
    runs: (s.runs ?? []).map((r) => ({
      ...r,
      scoreIds: r.scoreIds ?? [],
      failingRunIds: r.failingRunIds ?? [],
      scorers: r.scorers ?? [],
      proposals: r.proposals ?? [],
      artifacts: r.artifacts ?? [],
    })),
  };
}

function ProposalStatus({ item }: { item: AttentionItem }) {
  if (item.status === 'OPEN') return <Pill tone="waiting">Waiting for review</Pill>;
  const action = item.resolution?.action;
  if (action === 'approve') return <Pill tone="ok">{item.kind === 'DEFINITION_REVIEW' ? 'Applied' : 'Approved'}</Pill>;
  if (action === 'merged') return <Pill tone="ok">Merged</Pill>;
  if (action === 'request_changes') return <Pill tone="progress">Changes requested</Pill>;
  if (action === 'dismiss') return <Pill tone="muted">Dismissed</Pill>;
  if (action === 'closed') return <Pill tone="muted">Closed</Pill>;
  return <Pill tone="muted">Resolved</Pill>;
}

/** The built-in agent that does the investigating. It is managed by the platform, not listed under Agents. */
function InvestigatorCard({ factory }: { factory: FactoryView }) {
  const agent = factory.selfImprovementAgent;
  if (!agent) return null;
  return (
    <Section title="The self-improvement agent">
      <p className="si-agent__intro">
        A built-in agent, separate from the foreman, investigates the failures. It delivers either a code change (a branch or pull request, handed off like any other work) or
        a change to this factory's definition, which waits for your review.
      </p>
      <Facts>
        <Fact label="Harness">
          <code>{agent.resolvedHarness || '—'}</code>
        </Fact>
        <Fact label="Model">
          <code>{agent.resolvedModel || agent.model || '—'}</code>
          {(!agent.model || agent.model === 'auto') && <span className="muted"> server default</span>}
        </Fact>
        <Fact label="Configured by">
          {agent.file ? (
            <Link to={definitionLink(factory.uid, agent.file)}>
              <code>{agent.file}</code>
            </Link>
          ) : (
            <span>
              Defaults. Create <code>self-improvement/agent.md</code> in <Link to={definitionLink(factory.uid)}>Definition</Link> to set its model or add guidance.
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
            const oldest = parseTime(a.oldestFailureAt);
            const ageDays = oldest === undefined ? undefined : (now - oldest) / DAY_MS;
            const overCount = a.unreviewedFailures >= status.threshold;
            const overAge = ageDays !== undefined && ageDays >= status.maxAgeDays;
            return (
              <tr key={a.agent}>
                <td>
                  <code>{a.agent}</code>
                </td>
                <td>
                  <span className={overCount ? 'num over' : 'num'}>{a.unreviewedFailures}</span>
                  <span className="muted"> of {status.threshold} needed</span>
                </td>
                <td>
                  {a.oldestFailureAt ? (
                    <>
                      <span className={overAge ? 'over' : undefined}>
                        <TimeAgo ts={a.oldestFailureAt} />
                      </span>
                      <span className="muted"> · limit {plural(status.maxAgeDays, 'day')}</span>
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
                  ) : a.unreviewedFailures > 0 ? (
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

function RunCard({ run }: { run: SelfImprovementStatus['runs'][number] }) {
  const failing = run.failingRunIds;
  return (
    <li className="si-run">
      <div className="si-run__head">
        <code className="si-run__agent">{run.agent}</code>
        <span className="type-tag">{run.trigger}</span>
        <TimeAgo ts={run.createdAt} />
        <span className="si-run__spacer" />
        {run.workItem ? (
          <>
            <StageTag stage={run.workItem.stage} />
            <Link to={`/work/${encodeURIComponent(run.workItemId)}`} className="si-run__work">
              {run.workItem.title || `Work item ${shortId(run.workItemId)}`}
            </Link>
          </>
        ) : (
          <Link to={`/work/${encodeURIComponent(run.workItemId)}`}>
            work item <code>{shortId(run.workItemId)}</code>
          </Link>
        )}
        {run.runId && (
          <Link to={`/runs/${encodeURIComponent(run.runId)}`} title={run.runId}>
            run <code>{shortId(run.runId)}</code>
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
                {run.workItem && (run.workItem.stage === 'COMPLETE' || run.workItem.stage === 'CANCELLED') ? 'It finished without proposing a change.' : 'Nothing proposed yet.'}
              </span>
            ) : (
              <ul className="si-proposals">
                {run.proposals.map((p) => (
                  <li key={p.id}>
                    <ProposalStatus item={p} />
                    <span className="muted">{ATTENTION_LABEL[p.kind] ?? p.kind}</span>
                    <span className="si-proposals__title">{p.title}</span>
                    {p.status === 'OPEN' && (
                      <Link to={`/work/${encodeURIComponent(p.workItemId)}`} className="btn btn--sm">
                        Review
                      </Link>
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

  const query = useApi(`self-improvement:${factory.uid}`, async (signal) => normalize(await api.selfImprovement(factory.uid, signal)));
  const refetchSoon = useDebouncedCallback(query.refetch, 800);
  useLiveEvent((event) => {
    if (
      (event.type === 'self_improvement' && event.factoryUid === factory.uid) ||
      (event.type === 'score' && event.score.factoryUid === factory.uid) ||
      (event.type === 'attention' && event.item.factoryUid === factory.uid) ||
      (event.type === 'work_item' && event.workItem.factoryUid === factory.uid) ||
      (event.type === 'factory' && event.uid === factory.uid)
    ) {
      refetchSoon();
    }
  });

  const [started, setStarted] = useState<SelfImprovementRun[] | undefined>(undefined);
  const runNow = useAction(() => api.runSelfImprovement(factory.uid));

  return (
    <Page>
      <PageHeader
        eyebrow={factory.name}
        title="Self-improvement"
        meta={
          <span className="muted">
            When scorers fail an agent's runs, a follow-up work item investigates and proposes a fix to the code or to this factory's own definition. Nothing is
            adopted without your review.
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
                <span key={r.id}>
                  {i > 0 ? ', ' : ''}
                  <Link to={`/work/${encodeURIComponent(r.workItemId)}`}>{r.agent}</Link>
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
            <Section title="Scorers that feed it" count={status.enabledScorers.length}>
              {status.enabledScorers.length === 0 ? (
                <EmptyState
                  compact
                  title="No scorer feeds self-improvement yet"
                  action={
                    <Link to={scorersPath} className="btn btn--sm">
                      Open Scorers
                    </Link>
                  }
                >
                  Turn on "Feeds self-improvement" for a scorer. From then on its failures are collected here, per agent.
                </EmptyState>
              ) : (
                <p className="si-feed">
                  <TagList items={status.enabledScorers} />
                  <span className="muted">
                    A run starts for an agent at {plural(status.threshold, 'unreviewed failure')}, or when its oldest one is {plural(status.maxAgeDays, 'day')} old.{' '}
                    <Link to={scorersPath}>Change which scorers feed it</Link>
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

            <InvestigatorCard factory={factory} />

            <Section title="Runs" count={status.runs.length} flush={status.runs.length > 0}>
              {status.runs.length === 0 ? (
                <EmptyState compact title="Self-improvement has not run yet">
                  It starts on its own when an agent is due, or use Run now to start it for every agent with unreviewed failures.
                </EmptyState>
              ) : (
                <ul className="si-runs">
                  {status.runs.map((run) => (
                    <RunCard key={run.id} run={run} />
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
