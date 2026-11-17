/** One task: stage, conversation, pending decisions, runs and artifacts. */
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom';
import type { TaskDetail } from '../types';
import { api } from '../api/api';
import { ArtifactList } from '../components/ArtifactList';
import { Composer } from '../components/Composer';
import { Markdown } from '../components/Markdown';
import { NotificationPanel } from '../components/NotificationActions';
import { RunsTree } from '../components/RunsTree';
import { StageTag } from '../components/StatePill';
import { StageTracker } from '../components/StageTracker';
import { Thread } from '../components/Thread';
import { Async, ConfirmButton, EmptyState, ExternalLink, Fact, Facts, FormError, isSafeUrl, Page, PageHeader, Section, TimeAgo } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useTitle } from '../hooks/misc';
import { useTaskDetail, type TaskQuery } from '../hooks/useTaskDetail';
import { describeSource, formatCost, shortId } from '../lib/format';
import { runAgent, runCost } from '../lib/runs';
import { isFinishedStage, ticketRef } from '../lib/stages';
import { useFactories } from '../state/factories';

function Detail({ detail, query }: { detail: TaskDetail; query: TaskQuery }) {
  const { task, runs, thread, notifications, artifacts } = detail;
  const { nameOf } = useFactories();
  const [params] = useSearchParams();
  useTitle(task.title || 'Task');

  const cancel = useAction(() => api.cancelTask(task.factory_uid, task.uid));
  const finished = isFinishedStage(task.stage);
  const cost = runs.reduce((sum, r) => sum + runCost(r), 0);
  const factoryPath = `/f/${encodeURIComponent(task.factory_uid)}`;
  // Usually the foreman; self-improvement work is led by its own agent.
  const rootRun = runs.find((r) => r.run_id === (task.current_run?.run_id ?? task.run_id)) ?? runs.find((r) => !r.parent_run_id);
  const lead = (rootRun && runAgent(rootRun)) || 'the foreman';
  const source = describeSource(task.x_wf.source);
  const ticket = ticketRef(task);
  const ticketUrl = task.x_wf.ticket_url;

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link to={factoryPath}>{nameOf(task.factory_uid)}</Link>
            <span aria-hidden="true"> / </span>
            <Link to={`${factoryPath}/tasks`}>Tasks</Link>
            <span aria-hidden="true"> / </span>
            <code title={task.uid}>{shortId(task.uid)}</code>
          </>
        }
        title={task.title || 'Untitled request'}
        meta={
          <>
            <StageTag stage={task.stage} />
            <span>{source}</span>
            {isSafeUrl(rootRun?.trigger_url) && <ExternalLink href={rootRun.trigger_url}>source</ExternalLink>}
            {(ticket || isSafeUrl(ticketUrl)) && (isSafeUrl(ticketUrl) ? <ExternalLink href={ticketUrl}>{ticket ?? 'ticket'}</ExternalLink> : <code>{ticket}</code>)}
            <span className="num" title="Total cost of all runs">
              {formatCost(cost)}
            </span>
            <span>
              opened <TimeAgo ts={task.created_at} />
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
                if (updated) query.setData((d) => ({ ...d, task: updated }));
              }}
            >
              {cancel.busy ? 'Cancelling…' : 'Cancel task'}
            </ConfirmButton>
          )
        }
      />
      <FormError error={cancel.error} />

      <StageTracker stage={task.stage} />

      <div className="work-grid">
        <div className="work-grid__main">
          <NotificationPanel items={notifications} artifacts={artifacts} onChanged={query.patchNotification} />

          <Section title="Artifacts" count={artifacts.length} flush>
            {artifacts.length === 0 ? (
              <EmptyState compact title="No artifacts yet">
                Specs, branches and pull requests appear here as the agents produce them.
              </EmptyState>
            ) : (
              <ArtifactList artifacts={artifacts} openUid={params.get('artifact') ?? undefined} />
            )}
          </Section>

          <Section title="Conversation" count={thread.length}>
            <Thread messages={thread} />
            <Composer
              label={`Follow-up message to ${lead}`}
              placeholder={`Send a follow-up to ${lead}…`}
              disabled={task.stage === 'CANCELLED'}
              disabledReason="This task was cancelled."
              onSend={async (message) => {
                await api.sendTaskMessage(task.uid, message);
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
            <Markdown text={task.x_wf.prompt} className="md--prompt" />
            {task.description && (
              <>
                <h3 className="eyebrow eyebrow--spaced">Summary</h3>
                <Markdown text={task.description} />
              </>
            )}
            <Facts>
              <Fact label="Source">{source}</Fact>
              {task.author?.display_name && <Fact label="Requested by">{task.author.display_name}</Fact>}
              {ticket && (
                <Fact label="Ticket">
                  <code>{ticket}</code>
                </Fact>
              )}
              <Fact label="Updated">
                <TimeAgo ts={task.updated_at} />
              </Fact>
              {task.x_wf.completed_at && (
                <Fact label="Completed">
                  <TimeAgo ts={task.x_wf.completed_at} />
                </Fact>
              )}
              <Fact label="ID">
                <code>{task.uid}</code>
              </Fact>
            </Facts>
          </Section>
        </aside>
      </div>
    </>
  );
}

export function TaskPage() {
  const { uid } = useParams();
  const query = useTaskDetail(uid);
  return (
    <Page wide>
      <Async query={query} label="Loading task">
        {(detail) => <Detail detail={detail} query={query} />}
      </Async>
    </Page>
  );
}

/** Old `/work/:id` links keep working. */
export function WorkItemRedirect() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const qs = params.toString();
  return <Navigate replace to={`/tasks/${encodeURIComponent(id ?? '')}${qs ? `?${qs}` : ''}`} />;
}

/** Old `/f/:uid/work` links keep working. */
export function WorkItemsRedirect() {
  const { uid } = useParams();
  const [params] = useSearchParams();
  const qs = params.toString();
  return <Navigate replace to={`/f/${encodeURIComponent(uid ?? '')}/tasks${qs ? `?${qs}` : ''}`} />;
}
