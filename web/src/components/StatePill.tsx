/**
 * The one visual language for state. Every status in the app maps onto six
 * tones, each with its own glyph so state never depends on color alone.
 */
import type { ReactNode } from 'react';
import type { Artifact, BenchmarkRunState, RunState, Score, Stage, TrialScoring, TrialState, WebhookDelivery } from '../types';
import { titleCase } from '../lib/format';

export type Tone = 'queued' | 'progress' | 'waiting' | 'ok' | 'fail' | 'muted';

function Glyph({ tone, pulse }: { tone: Tone; pulse?: boolean }) {
  const common = {
    className: 'pill__glyph',
    width: 10,
    height: 10,
    viewBox: '0 0 10 10',
    'aria-hidden': true,
    focusable: false,
  } as const;
  switch (tone) {
    case 'queued':
      return (
        <svg {...common}>
          <circle cx="5" cy="5" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case 'progress':
      return (
        <svg {...common} className={pulse ? 'pill__glyph pill__glyph--pulse' : 'pill__glyph'}>
          <circle cx="5" cy="5" r="3.4" fill="currentColor" />
        </svg>
      );
    case 'waiting':
      return (
        <svg {...common}>
          <path d="M3.2 2v6M6.8 2v6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'ok':
      return (
        <svg {...common}>
          <path d="M1.8 5.4 4 7.6 8.2 2.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'fail':
      return (
        <svg {...common}>
          <path d="M2.3 2.3l5.4 5.4M7.7 2.3 2.3 7.7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case 'muted':
      return (
        <svg {...common}>
          <path d="M2 5h6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
  }
}

export function Pill({
  tone,
  children,
  title,
  pulse,
}: {
  tone: Tone;
  children: ReactNode;
  title?: string;
  /** Animate the glyph: reserved for work that is happening right now. */
  pulse?: boolean;
}) {
  return (
    <span className={`pill pill--${tone}`} title={title}>
      <Glyph tone={tone} pulse={pulse} />
      <span>{children}</span>
    </span>
  );
}

const RUN_STATE: Record<RunState, { tone: Tone; label: string }> = {
  QUEUED: { tone: 'queued', label: 'Queued' },
  INPROGRESS: { tone: 'progress', label: 'In progress' },
  WAITING: { tone: 'waiting', label: 'Waiting' },
  SUCCEEDED: { tone: 'ok', label: 'Succeeded' },
  FAILED: { tone: 'fail', label: 'Failed' },
  CANCELLED: { tone: 'muted', label: 'Cancelled' },
};

export function runStateTone(state: string): Tone {
  return RUN_STATE[state as RunState]?.tone ?? 'queued';
}

export function runStateLabel(state: string): string {
  return RUN_STATE[state as RunState]?.label ?? titleCase(state);
}

export function RunStatePill({ state }: { state: RunState }) {
  return (
    <Pill tone={runStateTone(state)} pulse={state === 'INPROGRESS'}>
      {runStateLabel(state)}
    </Pill>
  );
}

export function ScorePill({ score }: { score: Pick<Score, 'state' | 'passed' | 'error'> }) {
  if (score.state === 'PENDING') return <Pill tone="queued">Pending</Pill>;
  if (score.state === 'RUNNING') return <Pill tone="progress" pulse>Scoring</Pill>;
  if (score.state === 'ERROR') return <Pill tone="fail" title={score.error}>Error</Pill>;
  if (score.passed === true) return <Pill tone="ok">Pass</Pill>;
  if (score.passed === false) return <Pill tone="fail">Fail</Pill>;
  return <Pill tone="muted">Done</Pill>;
}

export function ArtifactStatePill({ state }: { state: Artifact['state'] }) {
  if (state === 'MERGED') return <Pill tone="ok">Merged</Pill>;
  if (state === 'CLOSED') return <Pill tone="muted">Closed</Pill>;
  return <Pill tone="progress">Open</Pill>;
}

export function DeliveryPill({ status }: { status: WebhookDelivery['status'] }) {
  if (status === 'accepted') return <Pill tone="ok">Accepted</Pill>;
  if (status === 'rejected') return <Pill tone="fail">Rejected</Pill>;
  return <Pill tone="muted">Deduplicated</Pill>;
}

const TRIAL_STATE: Record<TrialState, { tone: Tone; label: string; title?: string }> = {
  PENDING: { tone: 'queued', label: 'Pending' },
  RUNNING: { tone: 'progress', label: 'Running' },
  SUCCEEDED: { tone: 'ok', label: 'Succeeded' },
  BLOCKED: { tone: 'waiting', label: 'Blocked', title: 'The agent stopped at a human gate. What it produced is still scored.' },
  FAILED: { tone: 'fail', label: 'Failed', title: 'The trial failed, so there is nothing to score.' },
  CANCELLED: { tone: 'muted', label: 'Cancelled', title: 'The trial was cancelled, so there is nothing to score.' },
};

export function TrialStatePill({ state }: { state: TrialState }) {
  const s = TRIAL_STATE[state] ?? { tone: 'queued' as Tone, label: titleCase(String(state)) };
  return (
    <Pill tone={s.tone} pulse={state === 'RUNNING'} title={s.title}>
      {s.label}
    </Pill>
  );
}

const BENCHMARK_STATE: Record<BenchmarkRunState, { tone: Tone; label: string }> = {
  PENDING: { tone: 'queued', label: 'Pending' },
  RUNNING: { tone: 'progress', label: 'Running' },
  SCORING: { tone: 'progress', label: 'Scoring' },
  COMPLETED: { tone: 'ok', label: 'Completed' },
  FAILED: { tone: 'fail', label: 'Failed' },
  CANCELLED: { tone: 'muted', label: 'Cancelled' },
};

export function BenchmarkStatePill({ state }: { state: BenchmarkRunState }) {
  const s = BENCHMARK_STATE[state] ?? { tone: 'queued' as Tone, label: titleCase(String(state)) };
  return (
    <Pill tone={s.tone} pulse={state === 'RUNNING' || state === 'SCORING'}>
      {s.label}
    </Pill>
  );
}

/** How one scorer stands on one trial: its verdict once scored, otherwise why there is none (yet). */
export function scoringMark(s: Pick<TrialScoring, 'state' | 'outcome' | 'label'> | undefined): { tone: Tone; label: string; pulse?: boolean } {
  if (!s) return { tone: 'muted', label: 'Not scored' };
  switch (s.state) {
    case 'scored':
      if (s.outcome === 'pass') return { tone: 'ok', label: s.label ? `Pass: ${s.label}` : 'Pass' };
      if (s.outcome === 'fail') return { tone: 'fail', label: s.label ? `Fail: ${s.label}` : 'Fail' };
      return { tone: 'muted', label: s.label ?? 'Scored' };
    case 'judging':
      return { tone: 'progress', label: 'Judging', pulse: true };
    case 'pending':
      return { tone: 'queued', label: 'Waiting for a judge' };
    case 'awaiting_trial':
      return { tone: 'queued', label: 'Waiting for the trial to finish' };
    case 'finished_unscored':
      return { tone: 'waiting', label: 'Judge finished without a score' };
    case 'not_scoreable':
      return { tone: 'muted', label: 'Not scoreable: the trial failed or was cancelled' };
    default:
      return { tone: 'muted', label: String(s.state) };
  }
}

export function TrialScoringPill({ scoring }: { scoring: Pick<TrialScoring, 'state' | 'outcome' | 'label'> }) {
  const m = scoringMark(scoring);
  const short =
    scoring.state === 'scored'
      ? scoring.outcome === 'pass'
        ? 'Pass'
        : scoring.outcome === 'fail'
          ? 'Fail'
          : 'Scored'
      : scoring.state === 'judging'
        ? 'Judging'
        : scoring.state === 'not_scoreable'
          ? 'Not scoreable'
          : scoring.state === 'finished_unscored'
            ? 'No score'
            : 'Waiting';
  return (
    <Pill tone={m.tone} pulse={m.pulse} title={m.label}>
      {short}
    </Pill>
  );
}

/** A bare state glyph for dense grids (one per repetition). Always carries a text alternative. */
export function Mark({ tone, label, pulse }: { tone: Tone; label: string; pulse?: boolean }) {
  return (
    <span className={`mark pill--${tone}`} title={label}>
      <Glyph tone={tone} pulse={pulse} />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** Stages are positions, not states: a quiet tag, with terminal stages tinted. */
export function StageTag({ stage }: { stage: Stage }) {
  const mod = stage === 'COMPLETE' ? ' stage-tag--done' : stage === 'CANCELLED' ? ' stage-tag--cancelled' : '';
  return <span className={`stage-tag${mod}`}>{stage}</span>;
}
