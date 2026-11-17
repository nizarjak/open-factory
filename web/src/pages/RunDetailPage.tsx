/** One run: what the agent did, its sub-agents, the artifacts of its task, scores, prompt, result and metadata. */
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { ArtifactItem, ManualScoringDispatchResult, ManualScoringDispatchStatus, RunDetail } from '../types';
import { api } from '../api/api';
import { ArtifactList, artifactKind, type ArtifactKind } from '../components/ArtifactList';
import { Composer } from '../components/Composer';
import { Icon } from '../components/Icon';
import { Markdown } from '../components/Markdown';
import { AgentTypeTag, BenchmarkTag, RunsTree } from '../components/RunsTree';
import { ScoreList, scoreRowOfRun } from '../components/ScoreList';
import { Pill, RunStatePill, StageTag, type Tone } from '../components/StatePill';
import { RunTimelineChart } from '../components/RunTimelineChart';
import { Timeline } from '../components/Timeline';
import { Async, ConfirmButton, CopyButton, EmptyState, ErrorState, ExternalLink, Fact, Facts, FormError, isSafeUrl, Loading, Page, PageHeader, Section, Tabs, TimeAgo, type TabDef } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useTicker, useTitle } from '../hooks/misc';
import { useApi, type QueryState } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { absoluteTime, describeSource, formatCompact, formatCost, formatCount, formatDuration, isActiveRun, isWorkingRun, runDurationMs, shortId, upsertBy, upsertById } from '../lib/format';
import { artifactKey, runAgent, runCost, runError, runKey } from '../lib/runs';
import { useLiveEvent } from '../live/hooks';
import { useFactories } from '../state/factories';

type TabId = 'timeline' | 'agents' | 'artifacts' | 'scores' | 'prompt' | 'metadata';

function normalize(d: RunDetail): RunDetail {
  return { ...d, children: d.children ?? [], events: d.events ?? [], scores: d.scores ?? [] };
}

function useRunDetail(id: string | undefined): QueryState<RunDetail> {
  const query = useApi(id ? `run:${id}` : null, async (signal) => normalize(await api.run(id ?? '', signal)));
  const { setData } = query;
  const refetchSoon = useDebouncedCallback(query.refetch, 400);
  useLiveEvent((event) => {
    if (!id) return;
    switch (event.type) {
      case 'run':
        if (event.run.run_id === id) {
          // The event carries the list shape; keep the artifacts the detail read added.
          setData((d) => ({ ...d, run: { ...event.run, artifacts: d.run.artifacts } }));
        } else if (event.run.parent_run_id === id) {
          setData((d) => ({ ...d, children: upsertBy(d.children, event.run, runKey) }));
        } else {
          // A deeper descendant we already list: keep its row current.
          setData((d) => (d.children.some((c) => c.run_id === event.run.run_id) ? { ...d, children: upsertBy(d.children, event.run, runKey) } : d));
        }
        break;
      case 'run_event':
        if (event.run_id === id) setData((d) => ({ ...d, events: upsertById(d.events, event.event) }));
        break;
      case 'score':
        // Score events only say which run was scored; the scores themselves are read again.
        if (event.run_id === id) refetchSoon();
        break;
      case 'task':
        setData((d) => (d.task?.uid === event.task.uid ? { ...d, task: { ...d.task, ...event.task, outputs: d.task.outputs, current_run: d.task.current_run } } : d));
        break;
      default:
        break;
    }
  });
  return query;
}

const DISPATCH_STATUS: Record<ManualScoringDispatchStatus, { tone: Tone; label: string }> = {
  dispatched: { tone: 'progress', label: 'Dispatched' },
  already_in_flight: { tone: 'queued', label: 'Already in flight' },
  failed_no_transcript: { tone: 'fail', label: 'No transcript to judge' },
  failed_run_tree_not_ready: { tone: 'fail', label: 'The run tree is not ready' },
  failed_run_tree_incomplete: { tone: 'fail', label: 'The run tree is incomplete' },
  failed_run_tree_too_large: { tone: 'fail', label: 'The run tree is too large to judge' },
  failed_to_dispatch: { tone: 'fail', label: 'Could not dispatch' },
};

function ScoresTab({ detail, onDispatched }: { detail: RunDetail; onDispatched: () => void }) {
  const { run, scores } = detail;
  const factoryUid = run.factory_uid ?? '';
  const agent = runAgent(run);
  const scorers = useApi(factoryUid ? `scorers:${factoryUid}` : null, (signal) => api.scorers(factoryUid, signal));

  // Which scorers can judge this run. A scorer that covers "an agent and the runs it starts"
  // may apply to a sub-agent run; the run alone does not say which agent started it, so those are offered unchecked.
  const options = (scorers.data ?? []).flatMap((s) => {
    const entries = s.agents ?? [];
    if (s.scope_mode === 'task') return run.parent_run_id ? [] : [{ scorer: s, certain: true, note: 'whole task' }];
    if (s.scope_mode === 'all_agents') return [{ scorer: s, certain: true, note: '' }];
    if (entries.some((a) => a.name === agent)) return [{ scorer: s, certain: true, note: '' }];
    const viaParent = entries.filter((a) => a.include_descendants).map((a) => a.name);
    if (run.parent_run_id && viaParent.length > 0) return [{ scorer: s, certain: false, note: `if started by ${viaParent.join(' or ')}` }];
    return [];
  });
  const nameOfScorer = (uid: string) => scorers.data?.find((s) => s.scorer_uid === uid)?.name ?? uid;
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const selected = picked ?? new Set(options.filter((o) => o.certain).map((o) => o.scorer.scorer_uid));
  const [results, setResults] = useState<ManualScoringDispatchResult[] | undefined>(undefined);
  const dispatch = useAction((uids: string[]) => api.dispatchScorers(factoryUid, run.run_id, uids));

  const toggle = (uid: string) => {
    const next = new Set(selected);
    if (next.has(uid)) next.delete(uid);
    else next.add(uid);
    setPicked(next);
  };

  return (
    <>
      <Section title="Score now">
        {scorers.data === undefined ? (
          scorers.error ? (
            <FormError error={scorers.error} />
          ) : (
            <span className="muted">Loading scorers…</span>
          )
        ) : options.length === 0 ? (
          <EmptyState compact title="No scorer covers this run">
            Add <code>{agent}</code> to a scorer in <Link to={`/f/${encodeURIComponent(factoryUid)}/scorers`}>Scorers</Link> to judge runs like this one.
          </EmptyState>
        ) : (
          <div className="form">
            <div className="check-list" role="group" aria-label="Scorers to run">
              {options.map(({ scorer, note }) => (
                <label key={scorer.scorer_uid} className="check">
                  <input type="checkbox" checked={selected.has(scorer.scorer_uid)} onChange={() => toggle(scorer.scorer_uid)} />
                  <span>
                    {scorer.name}
                    {note && <span className="muted"> ({note})</span>}
                  </span>
                </label>
              ))}
            </div>
            <div className="inline-form">
              <button
                type="button"
                className="btn btn--sm btn--primary"
                disabled={selected.size === 0 || dispatch.busy}
                onClick={async () => {
                  setResults(undefined);
                  const res = await dispatch.run([...selected]);
                  if (res) {
                    setResults(res.results ?? []);
                    onDispatched();
                  }
                }}
              >
                {dispatch.busy ? 'Dispatching…' : selected.size > 1 ? `Score with ${selected.size} scorers` : 'Score now'}
              </button>
              {isActiveRun(run) && <span className="muted">This run is still going; a judge sees only what exists so far.</span>}
            </div>
            <FormError error={dispatch.error} />
            {results && (
              <ul className="dispatch-results" role="status">
                {results.length === 0 && <li className="muted">The server dispatched nothing.</li>}
                {results.map((r) => {
                  const status = DISPATCH_STATUS[r.status] ?? { tone: 'muted' as Tone, label: String(r.status) };
                  return (
                    <li key={`${r.scorer_uid}:${r.run_id}`}>
                      <Pill tone={status.tone}>{status.label}</Pill>
                      <span>{nameOfScorer(r.scorer_uid)}</span>
                      {r.error && <span className="form-error">{r.error}</span>}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </Section>
      <Section title="Scores" count={scores.length} flush>
        {scores.length === 0 ? (
          <EmptyState compact title="This run has not been scored">
            Scorers sample finished runs automatically. Use Score now to judge this one on demand.
          </EmptyState>
        ) : (
          <ScoreList scores={scores.map((s) => scoreRowOfRun(run.run_id, s))} showRun={false} />
        )}
      </Section>
    </>
  );
}

function PromptTab({ detail }: { detail: RunDetail }) {
  const { run } = detail;
  const error = runError(run);
  const result = run.x_wf.result;
  return (
    <>
      <Section title="Prompt">
        {run.prompt ? <pre className="prose-block">{run.prompt}</pre> : <span className="muted">This run has no prompt text.</span>}
      </Section>
      <Section title="Result">
        {error && (
          <div className="banner banner--error" role="alert">
            {error}
          </div>
        )}
        {result ? (
          <Markdown text={result} />
        ) : (
          !error && <span className="muted">{isActiveRun(run) ? 'The run has not finished yet.' : 'The run ended without a result.'}</span>
        )}
      </Section>
    </>
  );
}

const ARTIFACT_GROUPS: { id: string; title: string; kinds: ArtifactKind[]; empty?: string }[] = [
  { id: 'prs', title: 'Pull requests', kinds: ['PULL_REQUEST'] },
  { id: 'plans', title: 'Plans and specs', kinds: ['SPEC'] },
  { id: 'branches', title: 'Branches', kinds: ['BRANCH'] },
  { id: 'links', title: 'Links', kinds: ['LINK'] },
  { id: 'evidence', title: 'Evidence', kinds: ['SCREENSHOT', 'RECORDING', 'FILE'] },
];

/** Everything the run's task produced. Without a task (it was deleted), what this run itself produced. */
function useTaskArtifacts(detail: RunDetail): { artifacts: ArtifactItem[] | undefined; error: QueryState<unknown>['error']; refetch: () => void } {
  const taskUid = detail.task?.uid;
  const query = useApi(taskUid ? `task-artifacts:${taskUid}` : null, async (signal) => (await api.task(taskUid ?? '', signal)).artifacts ?? []);
  const { setData } = query;
  useLiveEvent((event) => {
    if (event.type === 'artifact' && event.artifact.x_wf.task_uid === taskUid) setData((list) => upsertBy(list, event.artifact, artifactKey));
  });
  if (!taskUid) return { artifacts: detail.run.artifacts ?? [], error: undefined, refetch: () => {} };
  return { artifacts: query.data, error: query.error, refetch: query.refetch };
}

function ArtifactsTab({ detail }: { detail: RunDetail }) {
  const { run, task } = detail;
  const { artifacts, error, refetch } = useTaskArtifacts(detail);
  if (artifacts === undefined) return error ? <ErrorState error={error} onRetry={refetch} title="Could not load the artifacts" /> : <Loading label="Loading artifacts" />;
  if (artifacts.length === 0) {
    return (
      <EmptyState icon="doc" title="No artifacts yet">
        Pull requests, plans, branches, links, screenshots and recordings appear here as the agents of this {task ? 'task' : 'run'} produce them.
      </EmptyState>
    );
  }
  const noteOf = (a: ArtifactItem): ReactNode =>
    a.x_wf.run_id === run.run_id ? (
      <span className="type-tag">this run</span>
    ) : a.x_wf.run_id ? (
      <Link to={`/runs/${encodeURIComponent(a.x_wf.run_id)}`} title={a.x_wf.run_id}>
        run <code>{shortId(a.x_wf.run_id)}</code>
      </Link>
    ) : null;
  return (
    <>
      {task && (
        <p className="muted tab-note">
          Everything produced for the task <Link to={`/tasks/${encodeURIComponent(task.uid)}`}>{task.title || shortId(task.uid)}</Link>, by this run and the others.
        </p>
      )}
      {ARTIFACT_GROUPS.map((group) => {
        const list = artifacts.filter((a) => group.kinds.includes(artifactKind(a)));
        if (list.length === 0) return null;
        return (
          <Section key={group.id} title={group.title} count={list.length} flush>
            <ArtifactList artifacts={list} noteOf={noteOf} />
          </Section>
        );
      })}
    </>
  );
}

function Person({ who }: { who: RunDetail['run']['creator'] }) {
  if (!who || (!who.display_name && !who.email && !who.uid)) return <span className="muted">—</span>;
  return (
    <>
      {who.display_name || who.email || <code>{who.uid}</code>}
      {who.display_name && who.email ? <span className="muted"> · {who.email}</span> : null}
      {who.type === 'service_account' && <> <span className="type-tag">service account</span></>}
    </>
  );
}

function Id({ value }: { value: string | undefined | null }) {
  if (!value) return <span className="muted">—</span>;
  return (
    <>
      <code>{value}</code> <CopyButton text={value} />
    </>
  );
}

function When({ ts }: { ts: string | null | undefined }) {
  if (!ts) return <span className="muted">—</span>;
  return (
    <>
      {absoluteTime(ts)} <span className="muted">(</span>
      <TimeAgo ts={ts} />
      <span className="muted">)</span>
    </>
  );
}

function MetadataTab({ detail }: { detail: RunDetail }) {
  const { run, task } = detail;
  const x = run.x_wf;
  const usage = run.request_usage;
  const config = run.agent_config;
  const metadata = Object.entries(run.metadata ?? {});
  return (
    <>
      <Section title="Identifiers">
        <Facts>
          <Fact label="Run ID">
            <Id value={run.run_id} />
          </Fact>
          <Fact label="Conversation ID">
            <Id value={run.conversation_id} />
          </Fact>
          <Fact label="Task">
            {task ? (
              <>
                <Link to={`/tasks/${encodeURIComponent(task.uid)}`}>{task.title || shortId(task.uid)}</Link> <code>{task.uid}</code>
              </>
            ) : x.task_uid ? (
              <code>{x.task_uid}</code>
            ) : (
              <span className="muted">—</span>
            )}
          </Fact>
          <Fact label="Root run">
            {run.root_run_id && run.root_run_id !== run.run_id ? (
              <Link to={`/runs/${encodeURIComponent(run.root_run_id)}`}>
                <code>{run.root_run_id}</code>
              </Link>
            ) : (
              <span className="muted">This run is the root</span>
            )}
          </Fact>
          {run.parent_run_id && (
            <Fact label="Parent run">
              <Link to={`/runs/${encodeURIComponent(run.parent_run_id)}`}>
                <code>{run.parent_run_id}</code>
              </Link>
            </Fact>
          )}
          {run.session_id && (
            <Fact label="Session">
              <code>{run.session_id}</code> {isSafeUrl(run.session_link) && <ExternalLink href={run.session_link}>open</ExternalLink>}
            </Fact>
          )}
          <Fact label="Factory">
            <code>{run.factory_uid ?? '—'}</code>
          </Fact>
        </Facts>
      </Section>

      <Section title="Origin">
        <Facts>
          <Fact label="Source">
            {describeSource(run.source)} {run.source && <code>{run.source}</code>}
          </Fact>
          <Fact label="Trigger URL">{isSafeUrl(run.trigger_url) ? <ExternalLink href={run.trigger_url}>{run.trigger_url}</ExternalLink> : run.trigger_url ? <code>{run.trigger_url}</code> : <span className="muted">—</span>}</Fact>
          <Fact label="Creator">
            <Person who={run.creator} />
          </Fact>
          {run.executor && (
            <Fact label="Executor">
              <Person who={run.executor} />
            </Fact>
          )}
          <Fact label="Created">
            <When ts={run.created_at} />
          </Fact>
          <Fact label="Started">
            <When ts={run.started_at} />
          </Fact>
          <Fact label="Ended">
            <When ts={run.finished_at} />
          </Fact>
        </Facts>
      </Section>

      <Section title="Execution">
        <Facts>
          <Fact label="Agent">
            {runAgent(run) || <span className="muted">—</span>} <AgentTypeTag type={x.agent_type} />
          </Fact>
          <Fact label="Harness">
            <code>{x.harness || '—'}</code>
            {config?.harness?.type && config.harness.type !== x.harness ? <span className="muted"> (defined as {config.harness.type})</span> : null}
          </Fact>
          <Fact label="Model">
            <code>{x.model || '—'}</code>
            {config?.model_id && config.model_id !== x.model ? <span className="muted"> (defined as {config.model_id})</span> : null}
            {x.router && (
              <div>
                <RouterNote router={x.router} factoryUid={run.factory_uid} />
              </div>
            )}
          </Fact>
          {x.transcript_removed_at && (
            <Fact label="Transcript">
              Removed under the retention policy <TimeAgo ts={x.transcript_removed_at} />
            </Fact>
          )}
          <Fact label="Effort">{x.effort ? <code>{x.effort}</code> : <span className="muted">Default</span>}</Fact>
          <Fact label="Worker">{x.worker_id ? <code>{x.worker_id}</code> : <span className="muted">Not claimed</span>}</Fact>
          {config?.worker_host && (
            <Fact label="Worker host">
              <code>{config.worker_host}</code>
            </Fact>
          )}
          {config?.runner_id && (
            <Fact label="Runner">
              <code>{config.runner_id}</code>
            </Fact>
          )}
          {run.execution_location && <Fact label="Location">{run.execution_location === 'LOCAL' ? 'Local' : 'Remote'}</Fact>}
        </Facts>
      </Section>

      <Section title="Usage">
        <Facts>
          <Fact label="Turns">{formatCount(x.turns)}</Fact>
          <Fact label="Input tokens">{formatCount(x.input_tokens)}</Fact>
          <Fact label="Output tokens">{formatCount(x.output_tokens)}</Fact>
          {usage?.total_tokens !== undefined && <Fact label="Total tokens">{formatCount(usage.total_tokens)}</Fact>}
          <Fact label="Cost">
            <span className="num">{formatCost(runCost(run))}</span>
            {usage && (usage.compute_cost_usd || usage.platform_cost_usd) ? (
              <span className="muted">
                {' '}
                · inference {formatCost(usage.inference_cost_usd ?? 0)} · compute {formatCost(usage.compute_cost_usd ?? 0)} · platform {formatCost(usage.platform_cost_usd ?? 0)}
              </span>
            ) : null}
          </Fact>
          {run.run_time && (
            <Fact label="Run time">
              <code>{run.run_time}</code>
            </Fact>
          )}
        </Facts>
      </Section>

      <Section title="Run metadata" count={metadata.length}>
        {metadata.length === 0 ? (
          <span className="muted">This run carries no metadata keys.</span>
        ) : (
          <Facts>
            {metadata.map(([k, v]) => (
              <Fact key={k} label={k}>
                <code>{String(v)}</code>
              </Fact>
            ))}
          </Facts>
        )}
      </Section>
    </>
  );
}

/** Shown while a model router has yet to choose: the run is on the router's default until its first turn. */
function RouterNote({ router, factoryUid }: { router: string; factoryUid: string | undefined }) {
  return (
    <span className="muted" title="A model router reads the request when the run takes its first turn and picks the model for the rest of the conversation. Until then the run is on the router's default model.">
      model chosen by router{' '}
      {factoryUid ? (
        <Link to={`/f/${encodeURIComponent(factoryUid)}/agents#routers`}>
          <code>{router}</code>
        </Link>
      ) : (
        <code>{router}</code>
      )}{' '}
      on its first turn
    </span>
  );
}

function Detail({ detail, query }: { detail: RunDetail; query: QueryState<RunDetail> }) {
  const { run, task, children, events, scores } = detail;
  const agent = runAgent(run);
  const error = runError(run);
  const x = run.x_wf;
  const { nameOf } = useFactories();
  const [params, update] = useUrlState();
  const active = isActiveRun(run);
  // Blocked runs can still be stopped or continued, but nothing is happening in them.
  const working = isWorkingRun(run);
  const now = useTicker(working);
  useTitle(`${agent} run`);

  const tabs: TabDef<TabId>[] = [
    { id: 'timeline', label: 'Timeline' },
    { id: 'agents', label: 'Agents', count: children.length },
    { id: 'artifacts', label: 'Artifacts', count: task?.outputs?.length ?? run.artifacts?.length },
    { id: 'scores', label: 'Scores', count: scores.length },
    { id: 'prompt', label: 'Prompt' },
    { id: 'metadata', label: 'Metadata' },
  ];
  // `subagents` is the tab's old id; links to it keep working.
  const wanted = params.get('tab') === 'subagents' ? 'agents' : params.get('tab');
  const tab = tabs.find((t) => t.id === wanted)?.id ?? 'timeline';

  const stop = useAction(() => api.cancelRun(run.run_id));
  const interrupt = useAction(() => api.interruptRun(run.run_id));
  const [interrupted, setInterrupted] = useState(false);
  // 409 `no_live_session`: the turn ended between the page rendering and the click.
  const nothingRunning = interrupt.error?.status === 409 && interrupt.error.reason === 'no_live_session';
  const factoryPath = `/f/${encodeURIComponent(run.factory_uid ?? '')}`;

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link to={factoryPath}>{nameOf(run.factory_uid)}</Link>
            <span aria-hidden="true"> / </span>
            <Link to="/runs">Runs</Link>
            <span aria-hidden="true"> / </span>
            <code title={run.run_id}>{shortId(run.run_id)}</code>
          </>
        }
        title={
          <>
            {agent} <AgentTypeTag type={x.agent_type} /> <BenchmarkTag run={run} />
          </>
        }
        meta={
          <>
            <RunStatePill state={run.state} />
            <span title="Harness and model">
              <code>{x.harness || '—'}</code> · <code>{x.model || '—'}</code>
              {x.effort ? ` · ${x.effort}` : ''}
            </span>
            {x.router && <RouterNote router={x.router} factoryUid={run.factory_uid} />}
            <span>{formatCount(x.turns)} turns</span>
            <span title={`${formatCount(x.input_tokens)} input / ${formatCount(x.output_tokens)} output tokens`}>
              {formatCompact(x.input_tokens)} in / {formatCompact(x.output_tokens)} out
            </span>
            <span className="num">{formatCost(runCost(run))}</span>
            <span>
              {run.started_at ? (
                <>
                  started <TimeAgo ts={run.started_at} /> · {formatDuration(runDurationMs(run, now))}
                </>
              ) : (
                <>
                  queued <TimeAgo ts={run.created_at} />
                </>
              )}
            </span>
          </>
        }
        actions={
          active && (
            <>
              {/* Only a harness with a live session can be interrupted mid-turn; the others would answer 409. */}
              {x.live_session === true && (
                <button
                  type="button"
                  className="btn btn--sm"
                  disabled={interrupt.busy}
                  title="Stop the agent's current turn. The run stays and takes follow-ups."
                  onClick={async () => {
                    setInterrupted(false);
                    if ((await interrupt.run()) !== undefined) setInterrupted(true);
                  }}
                >
                  <Icon name="pause" size={14} /> {interrupt.busy ? 'Interrupting…' : 'Interrupt'}
                </button>
              )}
              <ConfirmButton
                confirmLabel="Confirm stop"
                busy={stop.busy}
                onConfirm={async () => {
                  // The server answers with a confirmation only; read the run again for its new state.
                  if ((await stop.run()) !== undefined) query.refetch();
                }}
              >
                {stop.busy ? 'Stopping…' : 'Stop run'}
              </ConfirmButton>
            </>
          )
        }
      />
      <FormError error={stop.error} />
      {nothingRunning ? (
        <p className="muted action-note" role="status">
          Nothing is running in this run right now, so there is nothing to interrupt.
        </p>
      ) : (
        <FormError error={interrupt.error} />
      )}
      {interrupted && !interrupt.error && (
        <p className="muted action-note" role="status">
          Interrupt requested. The agent stops its current turn and waits; send a follow-up to continue.
        </p>
      )}

      <div className="context-bar">
        {task && (
          <span>
            Task <Link to={`/tasks/${encodeURIComponent(task.uid)}`}>{task.title || shortId(task.uid)}</Link> <StageTag stage={task.stage} />
          </span>
        )}
        {run.parent_run_id && (
          <span>
            Started by <Link to={`/runs/${encodeURIComponent(run.parent_run_id)}`}>parent run {shortId(run.parent_run_id)}</Link>
          </span>
        )}
        {run.title && <span className="context-bar__title">{run.title}</span>}
      </div>

      <Tabs tabs={tabs} value={tab} onChange={(id) => update({ tab: id === 'timeline' ? null : id })} label="Run sections" />

      <div role="tabpanel" className="tab-panel">
        {tab === 'timeline' && (
          <>
            {error && (
              <div className="banner banner--error" role="alert">
                {error}
              </div>
            )}
            {run.state === 'BLOCKED' && task && (
              <div className="banner" role="status">
                <span>
                  This run is waiting for a person. <Link to={`/tasks/${encodeURIComponent(task.uid)}`}>Open the task</Link> to answer or approve.
                </span>
              </div>
            )}
            {x.transcript_removed_at && (
              <div className="banner" role="note">
                <Icon name="clock" size={14} />
                <span>
                  The transcript of this run was removed under the team’s retention policy <TimeAgo ts={x.transcript_removed_at} />. Its state, cost, scores and artifacts are kept. See <Link to="/policy">Policy</Link>.
                </span>
              </div>
            )}
            <RunTimelineChart run={run} />
            {/* With the transcript removed there are no events to list, and the notice above says why. */}
            {!(x.transcript_removed_at && events.length === 0) && <Timeline events={events} active={working} />}
            <Section title="Send follow-up">
              <Composer
                label="Follow-up message to this run"
                placeholder={working ? 'Add instructions for this agent…' : 'Send a follow-up to continue this run…'}
                rows={2}
                sendLabel="Send follow-up"
                onSend={async (message) => {
                  await api.sendFollowup(run.run_id, message);
                  query.refetch();
                }}
              />
            </Section>
          </>
        )}
        {tab === 'agents' &&
          (children.length === 0 ? (
            <EmptyState icon="agent" title="No sub-agents">
              This run has not started any other agents. The foreman's run is where sub-agents usually appear.
            </EmptyState>
          ) : (
            <Section title="Sub-agents" count={children.length} flush>
              <RunsTree runs={children} />
            </Section>
          ))}
        {tab === 'artifacts' && <ArtifactsTab detail={detail} />}
        {tab === 'scores' && <ScoresTab detail={detail} onDispatched={query.refetch} />}
        {tab === 'prompt' && <PromptTab detail={detail} />}
        {tab === 'metadata' && <MetadataTab detail={detail} />}
      </div>
    </>
  );
}

export function RunDetailPage() {
  const { id } = useParams();
  const query = useRunDetail(id);
  return (
    <Page wide>
      <Async query={query} label="Loading run">
        {(detail) => <Detail key={detail.run.run_id} detail={detail} query={query} />}
      </Async>
    </Page>
  );
}
