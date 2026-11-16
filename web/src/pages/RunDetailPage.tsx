/** One run: what the agent did, its sub-agents, scores, prompt and result. */
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { RunDetail, ScoringDispatchResult } from '../types';
import { api } from '../api/api';
import { Composer } from '../components/Composer';
import { Markdown } from '../components/Markdown';
import { AgentTypeTag, BenchmarkTag, RunsTree } from '../components/RunsTree';
import { ScoreList } from '../components/ScoreList';
import { Pill, RunStatePill, StageTag, type Tone } from '../components/StatePill';
import { Timeline } from '../components/Timeline';
import { Async, ConfirmButton, EmptyState, Fact, Facts, FormError, Page, PageHeader, Section, Tabs, TimeAgo, type TabDef } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useTicker, useTitle } from '../hooks/misc';
import { useApi, type QueryState } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { formatCompact, formatCost, formatCount, formatDuration, isActiveRun, runDurationMs, shortId, upsertById } from '../lib/format';
import { useLiveEvent } from '../live/hooks';
import { useFactories } from '../state/factories';

type TabId = 'timeline' | 'subagents' | 'scores' | 'prompt';

function normalize(d: RunDetail): RunDetail {
  return { ...d, children: d.children ?? [], events: d.events ?? [], scores: d.scores ?? [] };
}

function useRunDetail(id: string | undefined): QueryState<RunDetail> {
  const query = useApi(id ? `run:${id}` : null, async (signal) => normalize(await api.run(id ?? '', signal)));
  const { setData } = query;
  useLiveEvent((event) => {
    if (!id) return;
    switch (event.type) {
      case 'run':
        if (event.run.id === id) {
          setData((d) => ({ ...d, run: event.run }));
        } else if (event.run.parentRunId === id) {
          setData((d) => ({ ...d, children: upsertById(d.children, event.run) }));
        } else {
          // A deeper descendant we already list: keep its row current.
          setData((d) => (d.children.some((c) => c.id === event.run.id) ? { ...d, children: upsertById(d.children, event.run) } : d));
        }
        break;
      case 'run_event':
        if (event.runId === id) setData((d) => ({ ...d, events: upsertById(d.events, event.event) }));
        break;
      case 'score':
        if (event.score.runId === id) setData((d) => ({ ...d, scores: upsertById(d.scores, event.score) }));
        break;
      case 'work_item':
        setData((d) => (d.workItem?.id === event.workItem.id ? { ...d, workItem: event.workItem } : d));
        break;
      default:
        break;
    }
  });
  return query;
}

const DISPATCH_STATUS: Record<ScoringDispatchResult['status'], { tone: Tone; label: string }> = {
  dispatched: { tone: 'progress', label: 'Dispatched' },
  already_in_flight: { tone: 'queued', label: 'Already in flight' },
  failed_no_transcript: { tone: 'fail', label: 'No transcript to judge' },
  failed_to_dispatch: { tone: 'fail', label: 'Could not dispatch' },
};

function ScoresTab({ detail, onDispatched }: { detail: RunDetail; onDispatched: () => void }) {
  const { byUid } = useFactories();
  const { run, scores } = detail;
  const factory = byUid(run.factoryUid);

  // Which scorers can judge this run. A scorer that covers "an agent and the runs it starts"
  // may apply to a sub-agent run; the run alone does not say which agent started it, so those are offered unchecked.
  const options = (factory?.scorers ?? []).flatMap((s) => {
    const entries = s.agents ?? [];
    if (s.scopeMode === 'task') return run.parentRunId ? [] : [{ scorer: s, certain: true, note: 'whole task' }];
    if (entries.some((a) => a.name === run.agentName)) return [{ scorer: s, certain: true, note: '' }];
    const viaParent = entries.filter((a) => a.includeDescendants).map((a) => a.name);
    if (run.parentRunId && viaParent.length > 0) return [{ scorer: s, certain: false, note: `if started by ${viaParent.join(' or ')}` }];
    return [];
  });
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const selected = picked ?? new Set(options.filter((o) => o.certain).map((o) => o.scorer.name));
  const [results, setResults] = useState<ScoringDispatchResult[] | undefined>(undefined);
  const dispatch = useAction((names: string[]) => api.dispatchScorers(run.factoryUid, run.id, names));

  const toggle = (name: string) => {
    const next = new Set(selected);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setPicked(next);
  };

  return (
    <>
      <Section title="Score now">
        {options.length === 0 ? (
          <EmptyState compact title="No scorer covers this run">
            Add <code>{run.agentName}</code> to a scorer in <Link to={`/f/${encodeURIComponent(run.factoryUid)}/scorers`}>Scorers</Link> to judge runs like this one.
          </EmptyState>
        ) : (
          <div className="form">
            <div className="check-list" role="group" aria-label="Scorers to run">
              {options.map(({ scorer, note }) => (
                <label key={scorer.name} className="check">
                  <input type="checkbox" checked={selected.has(scorer.name)} onChange={() => toggle(scorer.name)} />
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
                    <li key={`${r.scorer}:${r.runId}`}>
                      <Pill tone={status.tone}>{status.label}</Pill>
                      <span>{r.scorer}</span>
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
          <ScoreList scores={scores} showRun={false} />
        )}
      </Section>
    </>
  );
}

function PromptTab({ detail }: { detail: RunDetail }) {
  const { run } = detail;
  const metadata = Object.entries(run.metadata ?? {});
  return (
    <>
      <Section title="Prompt">
        {run.prompt ? <pre className="prose-block">{run.prompt}</pre> : <span className="muted">This run has no prompt text.</span>}
      </Section>
      <Section title="Result">
        {run.error && (
          <div className="banner banner--error" role="alert">
            {run.error}
          </div>
        )}
        {run.result ? (
          <Markdown text={run.result} />
        ) : (
          !run.error && <span className="muted">{isActiveRun(run) ? 'The run has not finished yet.' : 'The run ended without a result.'}</span>
        )}
      </Section>
      <Section title="Details">
        <Facts>
          <Fact label="Run ID">
            <code>{run.id}</code>
          </Fact>
          {run.sessionId && (
            <Fact label="Session">
              <code>{run.sessionId}</code>
            </Fact>
          )}
          {run.workerId && (
            <Fact label="Worker">
              <code>{run.workerId}</code>
            </Fact>
          )}
          <Fact label="Created">
            <TimeAgo ts={run.createdAt} />
          </Fact>
          {run.endedAt && (
            <Fact label="Ended">
              <TimeAgo ts={run.endedAt} />
            </Fact>
          )}
          {metadata.map(([k, v]) => (
            <Fact key={k} label={k}>
              <code>{String(v)}</code>
            </Fact>
          ))}
        </Facts>
      </Section>
    </>
  );
}

function Detail({ detail, query }: { detail: RunDetail; query: QueryState<RunDetail> }) {
  const { run, workItem, children, events, scores } = detail;
  const { nameOf } = useFactories();
  const [params, update] = useUrlState();
  const active = isActiveRun(run);
  const now = useTicker(active);
  useTitle(`${run.agentName} run`);

  const tabs: TabDef<TabId>[] = [
    { id: 'timeline', label: 'Timeline' },
    { id: 'subagents', label: 'Sub-agents', count: children.length },
    { id: 'scores', label: 'Scores', count: scores.length },
    { id: 'prompt', label: 'Prompt' },
  ];
  const tab = tabs.find((t) => t.id === params.get('tab'))?.id ?? 'timeline';

  const stop = useAction(() => api.cancelRun(run.id));
  const factoryPath = `/f/${encodeURIComponent(run.factoryUid)}`;

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link to={factoryPath}>{nameOf(run.factoryUid)}</Link>
            <span aria-hidden="true"> / </span>
            <Link to="/runs">Runs</Link>
            <span aria-hidden="true"> / </span>
            <code title={run.id}>{shortId(run.id)}</code>
          </>
        }
        title={
          <>
            {run.agentName} <AgentTypeTag type={run.agentType} /> <BenchmarkTag run={run} />
          </>
        }
        meta={
          <>
            <RunStatePill state={run.state} />
            <span title="Harness and model">
              <code>{run.harness || '—'}</code> · <code>{run.model || '—'}</code>
              {run.effort ? ` · ${run.effort}` : ''}
            </span>
            <span>{formatCount(run.turns)} turns</span>
            <span title={`${formatCount(run.inputTokens)} input / ${formatCount(run.outputTokens)} output tokens`}>
              {formatCompact(run.inputTokens)} in / {formatCompact(run.outputTokens)} out
            </span>
            <span className="num">{formatCost(run.costUsd)}</span>
            <span>
              {run.startedAt ? (
                <>
                  started <TimeAgo ts={run.startedAt} /> · {formatDuration(runDurationMs(run, now))}
                </>
              ) : (
                <>
                  queued <TimeAgo ts={run.createdAt} />
                </>
              )}
            </span>
          </>
        }
        actions={
          active && (
            <ConfirmButton
              confirmLabel="Confirm stop"
              busy={stop.busy}
              onConfirm={async () => {
                const updated = await stop.run();
                if (updated) query.setData((d) => ({ ...d, run: updated }));
              }}
            >
              {stop.busy ? 'Stopping…' : 'Stop run'}
            </ConfirmButton>
          )
        }
      />
      <FormError error={stop.error} />

      <div className="context-bar">
        {workItem && (
          <span>
            Work item{' '}
            <Link to={`/work/${encodeURIComponent(workItem.id)}`}>{workItem.title || shortId(workItem.id)}</Link> <StageTag stage={workItem.stage} />
          </span>
        )}
        {run.parentRunId && (
          <span>
            Started by <Link to={`/runs/${encodeURIComponent(run.parentRunId)}`}>parent run {shortId(run.parentRunId)}</Link>
          </span>
        )}
        {run.title && <span className="context-bar__title">{run.title}</span>}
      </div>

      <Tabs tabs={tabs} value={tab} onChange={(id) => update({ tab: id === 'timeline' ? null : id })} label="Run sections" />

      <div role="tabpanel" className="tab-panel">
        {tab === 'timeline' && (
          <>
            {run.error && (
              <div className="banner banner--error" role="alert">
                {run.error}
              </div>
            )}
            <Timeline events={events} active={active} />
            <Section title="Send follow-up">
              <Composer
                label="Follow-up message to this run"
                placeholder={active ? 'Add instructions for this agent…' : 'Send a follow-up to continue this run…'}
                rows={2}
                sendLabel="Send follow-up"
                onSend={async (message) => {
                  await api.sendFollowup(run.id, message);
                  query.refetch();
                }}
              />
            </Section>
          </>
        )}
        {tab === 'subagents' &&
          (children.length === 0 ? (
            <EmptyState icon="agent" title="No sub-agents">
              This run has not started any other agents. The foreman's run is where sub-agents usually appear.
            </EmptyState>
          ) : (
            <Section title="Sub-agents" count={children.length} flush>
              <RunsTree runs={children} />
            </Section>
          ))}
        {tab === 'scores' && <ScoresTab detail={detail} onDispatched={query.refetch} />}
        {tab === 'prompt' && <PromptTab detail={detail} />}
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
        {(detail) => <Detail key={detail.run.id} detail={detail} query={query} />}
      </Async>
    </Page>
  );
}
