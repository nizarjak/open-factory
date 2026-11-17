/** Insights: findings in a factory's recent work that deserve attention, each with a way to act on it when there is one. */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { InsightView } from '../../types';
import { api, type InsightFixResponse } from '../../api/api';
import { Icon } from '../../components/Icon';
import { Pill, type Tone } from '../../components/StatePill';
import { ConfirmButton, FormError, Section } from '../../components/ui';
import { useAction } from '../../hooks/useAction';
import { useDebouncedCallback } from '../../hooks/misc';
import { useApi } from '../../hooks/useApi';
import { plural, shortId } from '../../lib/format';
import { useLiveEvent } from '../../live/hooks';

/** Runs linked per insight before "and N more". */
const MAX_RUNS = 6;

const SEVERITY: Record<InsightView['severity'], { tone: Tone; label: string }> = {
  high: { tone: 'fail', label: 'High' },
  medium: { tone: 'waiting', label: 'Medium' },
  low: { tone: 'queued', label: 'Low' },
};

const COMPUTED_NOTE =
  'These findings are computed by this server from what it recorded over the last two weeks (runs, scores, notifications, costs). No model is involved, and the rules are this project’s own: Warp does not publish what its Insights panel computes.';

function Started({ result, factoryUid }: { result: InsightFixResponse; factoryUid: string }) {
  const tasks = result.task_uids ?? [];
  return (
    <p className="insight__started" role="status">
      <Icon name="check" size={14} />
      <span>
        Started {result.kind === 'self_improvement' ? plural(tasks.length, 'self-improvement run') : plural(tasks.length, 'task')}:{' '}
        {tasks.map((uid, i) => (
          <span key={uid}>
            {i > 0 && ', '}
            <Link to={`/tasks/${encodeURIComponent(uid)}`} title={uid}>
              {tasks.length === 1 ? 'open the task' : `task ${i + 1}`}
            </Link>
          </span>
        ))}
        {result.kind === 'self_improvement' && (
          <>
            . Its proposals will appear under <Link to={`/f/${encodeURIComponent(factoryUid)}/self-improvement`}>Self-improvement</Link>
          </>
        )}
        .
      </span>
    </p>
  );
}

function Insight({ insight, factoryUid, onFixed }: { insight: InsightView; factoryUid: string; onFixed: () => void }) {
  const [started, setStarted] = useState<InsightFixResponse | undefined>(undefined);
  const fix = useAction(() => api.fixInsight(factoryUid, insight.id));
  const severity = SEVERITY[insight.severity] ?? { tone: 'muted' as Tone, label: insight.severity };
  const runs = insight.run_ids ?? [];
  return (
    <li className={`insight insight--${insight.severity}`}>
      <div className="insight__head">
        <Pill tone={severity.tone} title={`Severity: ${severity.label.toLowerCase()}`}>
          {severity.label}
        </Pill>
        <strong className="insight__title">{insight.title}</strong>
      </div>
      <p className="insight__detail">{insight.detail}</p>
      {runs.length > 0 && (
        <div className="insight__runs">
          <span className="muted">{runs.length === 1 ? 'Run' : 'Runs'}</span>
          {runs.slice(0, MAX_RUNS).map((id) => (
            <Link key={id} to={`/runs/${encodeURIComponent(id)}`} title={id}>
              <code>{shortId(id)}</code>
            </Link>
          ))}
          {runs.length > MAX_RUNS && <span className="muted">and {runs.length - MAX_RUNS} more</span>}
        </div>
      )}
      {insight.fix && !started && (
        <div className="insight__actions">
          <ConfirmButton
            confirmLabel={`Confirm: ${insight.fix.label.charAt(0).toLowerCase()}${insight.fix.label.slice(1)}`}
            busy={fix.busy}
            onConfirm={async () => {
              const result = await fix.run();
              if (!result) return;
              setStarted(result);
              onFixed();
            }}
          >
            <Icon name="play" size={14} /> {fix.busy ? 'Starting…' : insight.fix.label}
          </ConfirmButton>
          <span className="muted">{insight.fix.kind === 'self_improvement' ? 'Starts a self-improvement run on these failures.' : 'Starts a task that looks for the cause and fixes it.'}</span>
        </div>
      )}
      <FormError error={fix.error} />
      {started && <Started result={started} factoryUid={factoryUid} />}
    </li>
  );
}

/** The panel at the top of a factory's dashboard. Renders nothing while there is nothing to report. */
export function InsightsPanel({ factoryUid }: { factoryUid: string }) {
  const query = useApi(`insights:${factoryUid}`, (signal) => api.insights(factoryUid, signal), { pollMs: 120_000 });
  const refetchSoon = useDebouncedCallback(query.refetch, 4000);
  useLiveEvent((event) => {
    if ((event.type === 'run' && event.run.factory_uid === factoryUid) || (event.type === 'score' && event.factory_uid === factoryUid) || event.type === 'notification') refetchSoon();
  });
  // What "fix" started stays on screen even when the finding it answered stops holding.
  const [fixed, setFixed] = useState<InsightView[]>([]);
  const current = query.data ?? [];
  const insights = [...current, ...fixed.filter((f) => !current.some((i) => i.id === f.id))];
  if (insights.length === 0) return null;

  return (
    <Section
      title="Insights"
      count={insights.length}
      flush
      actions={
        <span className="insights__note" title={COMPUTED_NOTE} tabIndex={0}>
          <Icon name="info" size={12} /> Computed by this server
        </span>
      }
    >
      <ul className="insights">
        {insights.map((i) => (
          <Insight
            key={i.id}
            insight={i}
            factoryUid={factoryUid}
            onFixed={() => {
              setFixed((list) => (list.some((x) => x.id === i.id) ? list : [...list, i]));
              query.refetch();
            }}
          />
        ))}
      </ul>
    </Section>
  );
}
