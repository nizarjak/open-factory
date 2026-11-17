/** Scorers: the LLM judges of a factory, their configuration and recent verdicts. */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Factory, PageInfo, ScorerListItem, ScorerResponse, ScorerResult } from '../types';
import { api } from '../api/api';
import { Meter, PeriodChart, type ChartSeries } from '../components/charts';
import { ApiProblems, definitionLink } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { ManagedInGitHubNotice } from '../components/ManagedNotice';
import { ScoreList, scoreRowOfResult, type ScoreRow } from '../components/ScoreList';
import { Async, ConfirmButton, EmptyState, Fact, Facts, FormError, Loading, Page, PageHeader, Section } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useNow, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useUrlState } from '../hooks/useUrlState';
import { formatCost, formatCount, formatPercent, upsertBy } from '../lib/format';
import { useLiveEvent } from '../live/hooks';
import { isManagedInGitHub } from '../state/factories';
import { PRESETS, presetRange, type DashboardRange } from './dashboard/range';
import { useDefinition, useDefinitionControls, useFactory } from './FactoryLayout';
import { ScorerForm } from './scorers/ScorerForm';

/** Results shown per scorer at first, and fetched by each "Load more". */
const RECENT = 15;
const MORE = 30;

const nextCursorOf = (info: PageInfo | undefined) => (info?.has_next_page ? info.next_cursor : undefined);

/** Folder of a scorer under `scorers/`, read from its file path. Shown when it differs from the name. */
function folderOf(file: string): string {
  return /^scorers\/([^/]+)\//.exec(file)?.[1] ?? '';
}

/**
 * A saved scorer as a row of the list. The response names agents by UID only, so
 * their names come from `agentName`; the result counters carry over from the row it replaces.
 */
function listItemOf(saved: ScorerResponse, previous: ScorerListItem | undefined, agentName: (uid: string) => string): ScorerListItem {
  const { agent_uids: _uids, agents, ...base } = saved;
  return {
    ...base,
    agents: (agents ?? []).map((a) => ({ uid: a.uid, name: agentName(a.uid), include_descendants: Boolean(a.include_descendants) })),
    result_count: previous?.result_count ?? 0,
    last_scored_at: previous?.last_scored_at ?? null,
  };
}

/** Inline editor for the share of finished runs a scorer judges. Saves with PATCH. */
function SamplingEditor({ scorer, factoryUid, onSaved }: { scorer: ScorerListItem; factoryUid: string; onSaved: (saved: ScorerResponse) => void }) {
  const current = String(scorer.sampling_rate ?? 0);
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? current;
  const pct = Number(value);
  const valid = value.trim() !== '' && Number.isFinite(pct) && pct >= 0 && pct <= 100;
  const save = useAction(() => api.updateScorer(factoryUid, scorer.scorer_uid, { sampling_rate: pct }));

  return (
    <span className="inline-edit">
      <input
        className="input input--sm inline-edit__num"
        type="number"
        min={0}
        max={100}
        step={1}
        aria-label={`Sample rate of ${scorer.name}, percent`}
        aria-invalid={!valid || undefined}
        value={value}
        onChange={(e) => setDraft(e.target.value === current ? null : e.target.value)}
      />
      <span>% of eligible runs{pct === 0 && draft === null ? ' (manual scoring only)' : ''}</span>
      {draft !== null && (
        <>
          <button
            type="button"
            className="btn btn--sm"
            disabled={!valid || save.busy}
            onClick={async () => {
              const saved = await save.run();
              if (saved) {
                onSaved(saved);
                setDraft(null);
              }
            }}
          >
            {save.busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="btn btn--sm btn--ghost" disabled={save.busy} onClick={() => setDraft(null)}>
            Cancel
          </button>
        </>
      )}
      <ApiProblems error={save.error} factoryUid={factoryUid} />
    </span>
  );
}

function SelfImprovementToggle({
  scorer,
  factoryUid,
  readOnly,
  onSaved,
}: {
  scorer: ScorerListItem;
  factoryUid: string;
  readOnly: boolean;
  onSaved: (saved: ScorerResponse) => void;
}) {
  const toggle = useAction((on: boolean) => api.updateScorer(factoryUid, scorer.scorer_uid, { self_improvement_enabled: on }));
  return (
    <>
      <label
        className="check"
        title={
          readOnly
            ? 'Managed in GitHub: change it in the scorer’s file'
            : "When on, this scorer's failures are collected per agent and start self-improvement work"
        }
      >
        <input
          type="checkbox"
          checked={Boolean(scorer.self_improvement_enabled)}
          disabled={readOnly || toggle.busy}
          onChange={async (e) => {
            const saved = await toggle.run(e.target.checked);
            if (saved) onSaved(saved);
          }}
        />
        Feeds self-improvement
      </label>
      <ApiProblems error={toggle.error} factoryUid={factoryUid} />
    </>
  );
}

interface ResultsPage {
  results: ScorerResult[];
  next: string | undefined;
}

function ScorerCard({
  scorer,
  scorers,
  factory,
  range,
  readOnly,
  onSaved,
  onDeleted,
}: {
  scorer: ScorerListItem;
  /** The days the trends and the pass rate cover. */
  range: DashboardRange;
  /** Every scorer of the factory, for the edit form. */
  scorers: readonly ScorerListItem[];
  factory: Factory;
  /** The definition is managed in GitHub: nothing here can be changed. */
  readOnly: boolean;
  onSaved: (saved: ScorerResponse) => void;
  onDeleted: (scorerUid: string) => void;
}) {
  const factoryUid = factory.uid;
  const scorerUid = scorer.scorer_uid;
  const [editing, setEditing] = useState(false);
  // Delete answers 204 with no body; `true` tells success from a failed call.
  const remove = useAction(async () => {
    await api.deleteScorer(factoryUid, scorerUid);
    return true;
  });

  // The newest results. Benchmark trials are judged too, but the server keeps those on the Benchmarks page.
  const results = useApi(`scorer-results:${factoryUid}:${scorerUid}`, async (signal): Promise<ResultsPage> => {
    const res = await api.scorerResults(factoryUid, scorerUid, { limit: RECENT }, signal);
    return { results: res.results ?? [], next: nextCursorOf(res.page_info) };
  });
  // Older pages loaded with "Load more". A refetch of the first page keeps them.
  const [older, setOlder] = useState<ResultsPage | undefined>(undefined);
  const nextCursor = older ? older.next : results.data?.next;
  const more = useAction(async (cursor: string) => {
    const res = await api.scorerResults(factoryUid, scorerUid, { limit: MORE, cursor });
    setOlder((prev) => ({ results: [...(prev?.results ?? []), ...(res.results ?? [])], next: nextCursorOf(res.page_info) }));
  });

  // Verdicts and judging cost per day over the chosen range. The verdict follows the current
  // threshold, so the key carries it: a new passing score re-reads the rate.
  const metrics = useApi(
    `scorer-metrics:${factoryUid}:${scorerUid}:${scorer.threshold}:${range.key}`,
    (signal) => api.scorerMetrics(factoryUid, scorerUid, { ...range.totals, group_by_period: 'day' }, signal),
    { keepPrevious: true },
  );

  // A score event only says which run was judged, not by which scorer: reload this scorer's numbers.
  const refetchSoon = useDebouncedCallback(() => {
    results.refetch();
    metrics.refetch();
  }, 2000);
  useLiveEvent((event) => {
    if (event.type === 'score' && event.factory_uid === factoryUid) refetchSoon();
  });

  // The first page is refetched live, so it may overlap an older page: the first copy wins.
  const seen = new Set<string>();
  const rows: ScoreRow[] = [...(results.data?.results ?? []), ...(older?.results ?? [])]
    .map(scoreRowOfResult)
    .filter((r) => (seen.has(r.key) ? false : (seen.add(r.key), true)));

  const scored = metrics.data ? metrics.data.pass_count + metrics.data.fail_count : undefined;
  const passRate = metrics.data?.pass_rate ?? null;
  const costSeries = metrics.data?.cost_usd_series;
  const rangeCost = costSeries?.reduce((a, b) => a + (b ?? 0), 0);
  const totalCost = metrics.data?.total_cost_usd;
  const trends: ChartSeries[] = metrics.data
    ? [
        { key: 'rate', label: 'Pass rate', values: metrics.data.pass_rate_series ?? [], format: formatPercent, max: 1, summary: `${formatPercent(passRate)} over ${range.label}` },
        // Drawn too: a day whose runs all failed has a pass rate of 0%, which is no bar at all.
        { key: 'scored', label: 'Scored runs', values: (metrics.data.pass_count_series ?? []).map((n, i) => n + (metrics.data?.fail_count_series?.[i] ?? 0)), summary: `${formatCount(scored)} over ${range.label}` },
        { key: 'pass', label: 'Passed', values: metrics.data.pass_count_series ?? [], detailOnly: true },
        { key: 'fail', label: 'Failed', values: metrics.data.fail_count_series ?? [], detailOnly: true },
        ...(costSeries ? [{ key: 'cost', label: 'Judging cost per day', values: costSeries, format: formatCost, summary: `${formatCost(rangeCost)} over ${range.label}` }] : []),
      ]
    : [];
  const hasTrend = (scored ?? 0) > 0 || (rangeCost ?? 0) > 0;
  const labels = scorer.allowed_classifications ?? [];
  const agents = scorer.agents ?? [];
  const file = scorer.x_wf.file;
  const folder = folderOf(file);

  if (editing && !readOnly) {
    return (
      <article className="def-card" id={`scorer-${scorerUid}`}>
        <header className="def-card__head">
          <h3 className="def-card__title">Edit {scorer.name}</h3>
        </header>
        <ScorerForm factory={factory} scorer={scorer} scorers={scorers} onSaved={onSaved} onDone={() => setEditing(false)} />
      </article>
    );
  }

  return (
    <article className="def-card" id={`scorer-${scorerUid}`}>
      <header className="def-card__head">
        <h3 className="def-card__title">{scorer.name}</h3>
        {folder && folder !== scorer.name && <code>{folder}</code>}
        <span className="def-card__spacer" />
        <SelfImprovementToggle scorer={scorer} factoryUid={factoryUid} readOnly={readOnly} onSaved={onSaved} />
        {!readOnly && (
          <>
            <button type="button" className="btn btn--sm" onClick={() => setEditing(true)}>
              Edit
            </button>
            <ConfirmButton
              className="btn btn--sm btn--ghost"
              confirmLabel="Confirm: delete scorer"
              busy={remove.busy}
              onConfirm={async () => {
                if (await remove.run()) onDeleted(scorerUid);
              }}
            >
              <Icon name="trash" size={14} /> Delete
            </ConfirmButton>
          </>
        )}
      </header>
      <ApiProblems error={remove.error} factoryUid={factoryUid} />
      {scorer.description && <p className="def-card__desc">{scorer.description}</p>}

      <div className="scorer-grid">
        <Facts>
          <Fact label="Judges">
            {scorer.scope_mode === 'task' ? (
              <span title="Judged once per task, over its whole run tree">Whole tasks</span>
            ) : agents.length === 0 ? (
              <span className="muted">No agents: this scorer never runs</span>
            ) : (
              <span className="tag-list">
                {agents.map((a) => (
                  <code key={a.uid} className="tag" title={a.include_descendants ? 'Also judges runs started by this agent' : undefined}>
                    {a.name}
                    {a.include_descendants ? ' + sub-agents' : ''}
                  </code>
                ))}
              </span>
            )}
          </Fact>
          <Fact label="Passing score">
            <span className="num">{scorer.threshold}</span> or higher
          </Fact>
          <Fact label="Sampling">
            {readOnly ? (
              <span>
                <span className="num">{scorer.sampling_rate ?? 0}</span>% of eligible runs{!scorer.sampling_rate ? ' (manual scoring only)' : ''}
              </span>
            ) : (
              <SamplingEditor key={scorer.sampling_rate} scorer={scorer} factoryUid={factoryUid} onSaved={onSaved} />
            )}
          </Fact>
          <Fact label="Judge model">
            <code>{scorer.x_wf.resolved_model || scorer.model_id || '—'}</code>
            {(!scorer.model_id || scorer.model_id === 'auto') && <span className="muted"> default</span>}
          </Fact>
          <Fact label="File">
            <Link to={definitionLink(factoryUid, file)}>
              <code>{file}</code>
            </Link>
          </Fact>
          <Fact label="Recent pass rate">
            <span className="scorer-rate">
              <span className="num">{formatPercent(passRate)}</span>
              <Meter ratio={passRate} label={`${scorer.name} pass rate over ${range.label}`} />
              <span className="muted" title={metrics.error?.message}>
                {scored !== undefined ? `${formatCount(scored)} scored in ${range.label}` : metrics.error ? 'Could not load' : 'Loading…'}
              </span>
            </span>
          </Fact>
          <Fact label="Judging cost">
            {totalCost === undefined ? (
              <span className="muted" title={metrics.error?.message}>
                {metrics.data ? '—' : metrics.error ? 'Could not load' : 'Loading…'}
              </span>
            ) : (
              <span title="What this scorer's judge runs have cost: every result it ever gave, benchmark trials included">
                <span className="num">{formatCost(totalCost)}</span> in total
                {rangeCost !== undefined && (
                  <span className="muted">
                    {' '}
                    · <span className="num">{formatCost(rangeCost)}</span> on production runs in {range.label}
                  </span>
                )}
              </span>
            )}
          </Fact>
        </Facts>

        <div>
          <div className="eyebrow">Labels</div>
          {labels.length === 0 ? (
            <span className="muted">No labels defined.</span>
          ) : (
            <table className="table table--compact">
              <thead>
                <tr>
                  <th scope="col">Label</th>
                  <th scope="col" className="num">
                    Score
                  </th>
                  <th scope="col">Verdict</th>
                  <th scope="col">Meaning</th>
                </tr>
              </thead>
              <tbody>
                {labels.map((l) => (
                  <tr key={l.value}>
                    <td>
                      <code>{l.value}</code>
                    </td>
                    <td className="num">{l.score}</td>
                    <td>{l.score >= scorer.threshold ? 'pass' : 'fail'}</td>
                    <td className="muted">{l.description ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {scorer.scoring_prompt?.trim() && (
        <details className="def-card__details">
          <summary>Rubric</summary>
          <pre className="prose-block" tabIndex={0}>
            {scorer.scoring_prompt}
          </pre>
        </details>
      )}

      <div className={metrics.stale ? 'def-card__sub is-refreshing' : 'def-card__sub'}>
        <div className="eyebrow">Trends · {range.label}</div>
        {metrics.data === undefined ? (
          metrics.error ? (
            <FormError error={metrics.error} />
          ) : (
            <Loading label="Loading trends" />
          )
        ) : !hasTrend ? (
          <p className="muted">No production run was scored in {range.label}, so there is no trend to draw.</p>
        ) : (
          <>
            <PeriodChart periods={metrics.data.period_list ?? []} period={metrics.data.group_by_period ?? 'day'} series={trends} label={`${scorer.name}: pass rate and judging cost per day over ${range.label}`} />
            <p className="chart-note">Days in UTC. Only production runs count here; benchmark trials are judged too, and their cost is in the total above. Hover or use the arrow keys for a day’s numbers.</p>
          </>
        )}
      </div>

      <div className="def-card__sub">
        <div className="eyebrow">Recent results</div>
        {results.error && (
          <div className="banner banner--error" role="alert">
            <Icon name="warning" size={14} />
            <span>Could not load recent results: {results.error.message}</span>
            <button type="button" className="btn btn--sm btn--ghost" onClick={results.refetch}>
              Retry
            </button>
          </div>
        )}
        {results.data === undefined ? (
          !results.error && <Loading label="Loading results" />
        ) : rows.length === 0 ? (
          <p className="muted">
            No results from production runs yet. Finished runs of the agents above are sampled automatically, or open a run and use Score now.
          </p>
        ) : (
          <>
            <ScoreList scores={rows} showScorer={false} />
            {nextCursor && (
              <div className="table-note">
                Showing the most recent {formatCount(rows.length)} results.{' '}
                <button type="button" className="btn btn--sm" disabled={more.busy} onClick={() => void more.run(nextCursor)}>
                  {more.busy ? 'Loading…' : 'Load more'}
                </button>
              </div>
            )}
            <FormError error={more.error} />
          </>
        )}
      </div>
    </article>
  );
}

export function ScorersPage() {
  const factory = useFactory();
  const definition = useDefinition();
  const { refetchDefinition } = useDefinitionControls();
  useTitle(`Scorers · ${factory.name}`);
  const readOnly = isManagedInGitHub(factory);

  const query = useApi(`scorers:${factory.uid}`, (signal) => api.scorers(factory.uid, signal));
  const { setData, refetch } = query;
  const refetchSoon = useDebouncedCallback(refetch, 300);
  useLiveEvent((event) => {
    // Scorers are part of the definition: any change to it may have changed them.
    if (event.type === 'factory' && event.uid === factory.uid) refetchSoon();
  });

  const [creating, setCreating] = useState(false);
  const scorers = query.data ?? [];

  // The range of the trends lives in the URL (`days`), as on the dashboard. Only the calendar day
  // matters, so the range (and every query keyed on it) changes at most once a day.
  const [params, update] = useUrlState();
  const days = PRESETS.find((r) => String(r) === params.get('days')) ?? 30;
  const today = Math.floor(useNow() / 86_400_000);
  const range = useMemo(() => presetRange(days, today * 86_400_000), [days, today]);

  // A mutation answers with the one scorer it touched: show that right away, then reread the list
  // (and the definition, whose diagnostics may have changed with it).
  const onSaved = (saved: ScorerResponse) => {
    setData((list) => {
      const previous = list.find((s) => s.scorer_uid === saved.scorer_uid);
      const agentName = (uid: string) => definition.agents.find((a) => a.uid === uid)?.name ?? previous?.agents.find((a) => a.uid === uid)?.name ?? uid;
      return upsertBy(list, listItemOf(saved, previous, agentName), (s) => s.scorer_uid);
    });
    refetch();
    refetchDefinition();
  };
  const onDeleted = (scorerUid: string) => {
    setData((list) => list.filter((s) => s.scorer_uid !== scorerUid));
    refetch();
    refetchDefinition();
  };

  const newScorerButton = !readOnly && !creating && query.data !== undefined && (
    <button type="button" className="btn btn--sm" onClick={() => setCreating(true)}>
      <Icon name="plus" size={14} /> New scorer
    </button>
  );

  return (
    <Page>
      <PageHeader
        eyebrow={factory.name}
        title="Scorers"
        meta={<span className="muted">LLM judges that read a finished run and classify it against a rubric.</span>}
        actions={newScorerButton}
      />
      <ManagedInGitHubNotice factory={factory}>Scorers are part of the definition, so they cannot be created, edited or deleted here.</ManagedInGitHubNotice>
      {creating && !readOnly && (
        <Section title="New scorer">
          <ScorerForm factory={factory} scorers={scorers} onSaved={onSaved} onDone={() => setCreating(false)} />
        </Section>
      )}
      <Async query={query} label="Loading scorers">
        {(list) =>
          list.length === 0 ? (
            !creating && (
              <EmptyState icon="gauge" title="No scorers defined" action={newScorerButton || undefined}>
                A scorer names the agents to judge, the labels it can give and a rubric. Results then appear here and on the dashboard.
              </EmptyState>
            )
          ) : (
            <>
              <div className="toolbar">
                <span className="toolbar__label">Trends over</span>
                <div className="chips" role="group" aria-label="Range of the trends">
                  {PRESETS.map((r) => (
                    <button key={r} type="button" className={r === days ? 'chip chip--active' : 'chip'} aria-pressed={r === days} onClick={() => update({ days: r === 30 ? null : String(r) })}>
                      Last {r} days
                    </button>
                  ))}
                </div>
              </div>
              <div className="def-cards">
                {list.map((s) => (
                  <ScorerCard key={s.scorer_uid} scorer={s} scorers={list} factory={factory} range={range} readOnly={readOnly} onSaved={onSaved} onDeleted={onDeleted} />
                ))}
              </div>
            </>
          )
        }
      </Async>
    </Page>
  );
}
