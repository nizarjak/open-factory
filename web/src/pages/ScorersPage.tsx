/** Scorers: the LLM judges of a factory, their configuration and recent verdicts. */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { FactoryView, Score, ScorerView } from '../types';
import { api } from '../api/api';
import { Meter } from '../components/charts';
import { ApiProblems, definitionLink } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { ScoreList } from '../components/ScoreList';
import { ConfirmButton, EmptyState, Fact, Facts, Loading, Page, PageHeader, Section } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useDebouncedCallback, useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { formatPercent, upsertById } from '../lib/format';
import { useLiveEvent } from '../live/hooks';
import { useFactories } from '../state/factories';
import { useFactory } from './FactoryLayout';
import { ScorerForm } from './scorers/ScorerForm';

const RECENT = 15;

/** A score names its scorer; accept either the scorer's name or its slug. */
function belongsTo(score: Score, scorer: ScorerView): boolean {
  return score.scorer === scorer.name || score.scorer === scorer.slug;
}

/** Inline editor for the share of finished runs a scorer judges. Saves with PATCH. */
function SamplingEditor({ scorer, factoryUid }: { scorer: ScorerView; factoryUid: string }) {
  const { upsert } = useFactories();
  const current = String(scorer.samplingRate ?? 0);
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? current;
  const pct = Number(value);
  const valid = value.trim() !== '' && Number.isFinite(pct) && pct >= 0 && pct <= 100;
  const save = useAction(() => api.updateScorer(factoryUid, scorer.name, { samplingRate: pct }));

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
              const updated = await save.run();
              if (updated) {
                upsert(updated);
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

function SelfImprovementToggle({ scorer, factoryUid }: { scorer: ScorerView; factoryUid: string }) {
  const { upsert } = useFactories();
  const toggle = useAction((on: boolean) => api.updateScorer(factoryUid, scorer.name, { selfImprovement: on }));
  return (
    <>
      <label className="check" title="When on, this scorer's failures are collected per agent and start self-improvement work">
        <input
          type="checkbox"
          checked={Boolean(scorer.selfImprovement)}
          disabled={toggle.busy}
          onChange={async (e) => {
            const updated = await toggle.run(e.target.checked);
            if (updated) upsert(updated);
          }}
        />
        Feeds self-improvement
      </label>
      <ApiProblems error={toggle.error} factoryUid={factoryUid} />
    </>
  );
}

function ScorerCard({ scorer, scores, loading, factory }: { scorer: ScorerView; scores: Score[]; loading: boolean; factory: FactoryView }) {
  const factoryUid = factory.uid;
  const { upsert } = useFactories();
  const [editing, setEditing] = useState(false);
  const remove = useAction(() => api.deleteScorer(factoryUid, scorer.name));
  const done = scores.filter((s) => s.state === 'DONE' && s.passed !== undefined);
  const passRate = done.length > 0 ? done.filter((s) => s.passed).length / done.length : null;
  const labels = scorer.labels ?? [];
  const agents = scorer.agents ?? [];
  const file = scorer.file || `scorers/${scorer.slug}/scorer.md`;

  if (editing) {
    return (
      <article className="def-card" id={`scorer-${scorer.slug || scorer.name}`}>
        <header className="def-card__head">
          <h3 className="def-card__title">Edit {scorer.name}</h3>
        </header>
        <ScorerForm factory={factory} scorer={scorer} onDone={() => setEditing(false)} />
      </article>
    );
  }

  return (
    <article className="def-card" id={`scorer-${scorer.slug || scorer.name}`}>
      <header className="def-card__head">
        <h3 className="def-card__title">{scorer.name}</h3>
        {scorer.slug && scorer.slug !== scorer.name && <code>{scorer.slug}</code>}
        <span className="def-card__spacer" />
        <SelfImprovementToggle scorer={scorer} factoryUid={factoryUid} />
        <button type="button" className="btn btn--sm" onClick={() => setEditing(true)}>
          Edit
        </button>
        <ConfirmButton
          className="btn btn--sm btn--ghost"
          confirmLabel="Confirm: delete scorer"
          busy={remove.busy}
          onConfirm={async () => {
            const updated = await remove.run();
            if (updated) upsert(updated);
          }}
        >
          <Icon name="trash" size={14} /> Delete
        </ConfirmButton>
      </header>
      <ApiProblems error={remove.error} factoryUid={factoryUid} />
      {scorer.description && <p className="def-card__desc">{scorer.description}</p>}

      <div className="scorer-grid">
        <Facts>
          <Fact label="Judges">
            {scorer.scopeMode === 'task' ? (
              <span title="Judged once per work item, over its whole run tree">Whole tasks</span>
            ) : agents.length === 0 ? (
              <span className="muted">No agents: this scorer never runs</span>
            ) : (
              <span className="tag-list">
                {agents.map((a) => (
                  <code key={a.name} className="tag" title={a.includeDescendants ? 'Also judges runs started by this agent' : undefined}>
                    {a.name}
                    {a.includeDescendants ? ' + sub-agents' : ''}
                  </code>
                ))}
              </span>
            )}
          </Fact>
          <Fact label="Passing score">
            <span className="num">{scorer.passingScore}</span> or higher
          </Fact>
          <Fact label="Sampling">
            <SamplingEditor key={scorer.samplingRate} scorer={scorer} factoryUid={factoryUid} />
          </Fact>
          <Fact label="Judge model">
            <code>{scorer.resolvedModel || scorer.model || '—'}</code>
            {(!scorer.model || scorer.model === 'auto') && <span className="muted"> default</span>}
          </Fact>
          <Fact label="File">
            <Link to={definitionLink(factoryUid, file)}>
              <code>{file}</code>
            </Link>
          </Fact>
          <Fact label="Recent pass rate">
            <span className="scorer-rate">
              <span className="num">{formatPercent(passRate)}</span>
              <Meter ratio={passRate} label={`${scorer.name} recent pass rate`} />
              <span className="muted">{done.length} scored</span>
            </span>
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
                    <td>{l.score >= scorer.passingScore ? 'pass' : 'fail'}</td>
                    <td className="muted">{l.description ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {scorer.rubric?.trim() && (
        <details className="def-card__details">
          <summary>Rubric</summary>
          <pre className="prose-block" tabIndex={0}>
            {scorer.rubric}
          </pre>
        </details>
      )}

      <div className="def-card__sub">
        <div className="eyebrow">Recent results</div>
        {loading ? (
          <Loading label="Loading results" />
        ) : scores.length === 0 ? (
          <p className="muted">
            No results from production runs yet. Finished runs of the agents above are sampled automatically, or open a run and use Score now.
          </p>
        ) : (
          <ScoreList scores={scores.slice(0, RECENT)} showScorer={false} />
        )}
      </div>
    </article>
  );
}

export function ScorersPage() {
  const factory = useFactory();
  useTitle(`Scorers · ${factory.name}`);

  const query = useApi(`scores:${factory.uid}`, async (signal) => (await api.scores(factory.uid, undefined, signal)).scores ?? []);
  const refetchSoon = useDebouncedCallback(query.refetch, 2000);
  const { setData } = query;
  useLiveEvent((event) => {
    if (event.type !== 'score' || event.score.factoryUid !== factory.uid) return;
    setData((list) => upsertById(list, event.score, true));
    refetchSoon();
  });

  // Benchmark trials are judged too, but they are not production results; they live on the Benchmarks page.
  const scores = (query.data ?? [])
    .filter((s) => !s.benchmarkRunId && s.trigger !== 'benchmark')
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const [creating, setCreating] = useState(false);

  return (
    <Page>
      <PageHeader
        eyebrow={factory.name}
        title="Scorers"
        meta={<span className="muted">LLM judges that read a finished run and classify it against a rubric.</span>}
        actions={
          !creating && (
            <button type="button" className="btn btn--sm" onClick={() => setCreating(true)}>
              <Icon name="plus" size={14} /> New scorer
            </button>
          )
        }
      />
      {creating && (
        <Section title="New scorer">
          <ScorerForm factory={factory} onDone={() => setCreating(false)} />
        </Section>
      )}
      {query.error && (
        <div className="banner banner--error" role="alert">
          <Icon name="warning" size={14} />
          <span>Could not load recent results: {query.error.message}</span>
          <button type="button" className="btn btn--sm btn--ghost" onClick={query.refetch}>
            Retry
          </button>
        </div>
      )}
      {factory.scorers.length === 0 ? (
        !creating && (
          <EmptyState
            icon="gauge"
            title="No scorers defined"
            action={
              <button type="button" className="btn btn--sm" onClick={() => setCreating(true)}>
                <Icon name="plus" size={14} /> New scorer
              </button>
            }
          >
            A scorer names the agents to judge, the labels it can give and a rubric. Results then appear here and on the dashboard.
          </EmptyState>
        )
      ) : (
        <div className="def-cards">
          {factory.scorers.map((s) => (
            <ScorerCard key={s.name} scorer={s} loading={query.loading} factory={factory} scores={scores.filter((score) => belongsTo(score, s))} />
          ))}
        </div>
      )}
    </Page>
  );
}
