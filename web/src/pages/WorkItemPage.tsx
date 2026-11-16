/** One work item: stage, conversation, pending decisions, runs and artifacts. */
import { Link, useParams } from 'react-router-dom';
import type { WorkItemDetail } from '../types';
import { api } from '../api/api';
import { ArtifactList } from '../components/ArtifactList';
import { AttentionPanel } from '../components/AttentionActions';
import { Composer } from '../components/Composer';
import { Markdown } from '../components/Markdown';
import { RunsTree } from '../components/RunsTree';
import { StageTag } from '../components/StatePill';
import { StageTracker } from '../components/StageTracker';
import { Thread } from '../components/Thread';
import { Async, ConfirmButton, EmptyState, ExternalLink, Fact, Facts, FormError, isSafeUrl, Page, PageHeader, Section, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useTitle } from '../hooks/misc';
import { useWorkItemDetail, type WorkItemQuery } from '../hooks/useWorkItemDetail';
import { describeSource, formatCost, shortId } from '../lib/format';
import { useFactories } from '../state/factories';

function isFinished(stage: string): boolean {
  return stage === 'COMPLETE' || stage === 'CANCELLED';
}

function Detail({ detail, query }: { detail: WorkItemDetail; query: WorkItemQuery }) {
  const { workItem, runs, thread, attention, artifacts } = detail;
  const { nameOf } = useFactories();
  useTitle(workItem.title || 'Work item');

  const cancel = useAction(() => api.cancelWorkItem(workItem.id));
  const finished = isFinished(workItem.stage);
  const cost = runs.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);
  const factoryPath = `/f/${encodeURIComponent(workItem.factoryUid)}`;
  // Usually the foreman; self-improvement work is led by its own agent.
  const lead = runs.find((r) => r.id === workItem.rootRunId)?.agentName ?? 'the foreman';

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link to={factoryPath}>{nameOf(workItem.factoryUid)}</Link>
            <span aria-hidden="true"> / </span>
            <Link to={`${factoryPath}/work`}>Work items</Link>
            <span aria-hidden="true"> / </span>
            <code title={workItem.id}>{shortId(workItem.id)}</code>
          </>
        }
        title={workItem.title || 'Untitled request'}
        meta={
          <>
            <StageTag stage={workItem.stage} />
            <span>{describeSource(workItem.source)}</span>
            {isSafeUrl(workItem.source?.url) && <ExternalLink href={workItem.source.url}>{workItem.source.ref ?? 'source'}</ExternalLink>}
            {(workItem.ticketRef || isSafeUrl(workItem.ticketUrl)) &&
              (isSafeUrl(workItem.ticketUrl) ? (
                <ExternalLink href={workItem.ticketUrl}>{workItem.ticketRef ?? 'ticket'}</ExternalLink>
              ) : (
                <code>{workItem.ticketRef}</code>
              ))}
            <span className="num" title="Total cost of all runs">
              {formatCost(cost)}
            </span>
            <span>
              opened <TimeAgo ts={workItem.createdAt} />
            </span>
          </>
        }
        actions={
          !finished && (
            <ConfirmButton
              confirmLabel="Confirm cancel"
              busy={cancel.busy}
              onConfirm={async () => {
                const updated = await cancel.run();
                if (updated) query.setData((d) => ({ ...d, workItem: updated }));
              }}
            >
              {cancel.busy ? 'Cancelling…' : 'Cancel work item'}
            </ConfirmButton>
          )
        }
      />
      <FormError error={cancel.error} />

      <StageTracker stage={workItem.stage} />

      <div className="work-grid">
        <div className="work-grid__main">
          <AttentionPanel items={attention} artifacts={artifacts} onChanged={query.patchAttention} />

          <Section title="Artifacts" count={artifacts.length} flush>
            {artifacts.length === 0 ? (
              <EmptyState compact title="No artifacts yet">
                Specs, branches and pull requests appear here as the agents produce them.
              </EmptyState>
            ) : (
              <ArtifactList artifacts={artifacts} />
            )}
          </Section>

          <Section title="Conversation" count={thread.length}>
            <Thread messages={thread} />
            <Composer
              label={`Follow-up message to ${lead}`}
              placeholder={`Send a follow-up to ${lead}…`}
              disabled={workItem.stage === 'CANCELLED'}
              disabledReason="This work item was cancelled."
              onSend={async (message) => {
                await api.sendWorkItemMessage(workItem.id, message);
                query.refetch();
              }}
            />
          </Section>
        </div>

        <aside className="work-grid__side">
          <Section title="Runs" count={runs.length} flush>
            {runs.length === 0 ? (
              <EmptyState compact title="No runs yet">
                The foreman's run starts as soon as a worker picks this up.
              </EmptyState>
            ) : (
              <RunsTree runs={runs} />
            )}
          </Section>

          <Section title="Request">
            <Markdown text={workItem.prompt} className="md--prompt" />
            {workItem.summary && (
              <>
                <h3 className="eyebrow eyebrow--spaced">Summary</h3>
                <Markdown text={workItem.summary} />
              </>
            )}
            <Facts>
              <Fact label="Source">{describeSource(workItem.source)}</Fact>
              {workItem.source?.ref && (
                <Fact label="Reference">
                  <code>{workItem.source.ref}</code>
                </Fact>
              )}
              <Fact label="Updated">
                <TimeAgo ts={workItem.updatedAt} />
              </Fact>
              {workItem.completedAt && (
                <Fact label="Completed">
                  <TimeAgo ts={workItem.completedAt} />
                </Fact>
              )}
              <Fact label="ID">
                <code>{workItem.id}</code>
              </Fact>
            </Facts>
          </Section>
        </aside>
      </div>
    </>
  );
}

export function WorkItemPage() {
  const { id } = useParams();
  const query = useWorkItemDetail(id);
  return (
    <Page wide>
      <Async query={query} label="Loading work item">
        {(detail) => <Detail detail={detail} query={query} />}
      </Async>
    </Page>
  );
}
