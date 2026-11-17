/**
 * Insights: things in a factory's recent work that deserve a person's attention, each with a
 * way to act on it when there is one.
 *
 * Warp shows an "Insights" panel with "Auto-fix PRs" on its dashboard but does not document
 * what it computes, so the findings and thresholds here are this project's own. They are
 * computed from what the server already records; nothing is stored and no model is called.
 */
import { ApiError, type Engine } from './engine.js';
import type { RunRecord } from './store.js';
import type { Principal } from './types.js';

export interface Insight {
  /** Stable for as long as the finding holds, so it can be acted on by id. */
  id: string;
  kind: 'scorer_failing' | 'repeated_failure' | 'waiting_on_people' | 'costly_agent';
  severity: 'high' | 'medium' | 'low';
  title: string;
  detail: string;
  /** Runs that show it. */
  runIds: string[];
  /** What "Auto-fix" does for this finding, when it can do something. */
  fix?: { kind: 'self_improvement' | 'task'; label: string };
}

const WINDOW_DAYS = 14;
const SEP = '\u0000';
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
/** An error message without what differs between occurrences (ids and numbers). */
const shape = (error: string) => error.split('\n')[0].replace(/[0-9a-f]{8,}/gi, '#').replace(/\d+/g, 'N').slice(0, 160);

export class Insights {
  constructor(private e: Engine) {}

  async list(factoryUid: string, nowMs = Date.now()): Promise<Insight[]> {
    const since = new Date(nowMs - WINDOW_DAYS * 86_400_000).toISOString();
    const def = this.e.factory(factoryUid).definition;
    const runs = (await this.e.store.runs.list({ factoryUid })).filter((r) => r.createdAt >= since && r.source.kind !== 'benchmark');
    const out: Insight[] = [];

    // A scorer many of whose recent results fail.
    const scores = (await this.e.store.scores.list({ factoryUid })).filter((s) => s.createdAt >= since && !s.benchmarkRunId && s.state === 'DONE');
    for (const name of new Set(scores.map((s) => s.scorer))) {
      const mine = scores.filter((s) => s.scorer === name);
      const failed = mine.filter((s) => s.passed === false);
      if (mine.length < 3 || failed.length / mine.length < 0.3) continue;
      const improvable = !!def?.scorers.find((s) => s.name === name)?.doc.selfImprovement;
      out.push({
        id: `scorer-failing-${slug(name)}`, kind: 'scorer_failing', severity: failed.length / mine.length >= 0.6 ? 'high' : 'medium',
        title: `${name} fails ${Math.round((failed.length / mine.length) * 100)}% of the time`,
        detail: `${failed.length} of the last ${mine.length} scored runs did not pass. Most common verdict: ${mode(failed.map((s) => s.label ?? 'unknown'))}.`,
        runIds: failed.slice(-10).map((s) => s.runId),
        fix: improvable ? { kind: 'self_improvement', label: 'Propose a fix to the agent\'s instructions' } : undefined,
      });
    }

    // The same failure, several times, from the same agent.
    const failures = new Map<string, RunRecord[]>();
    for (const r of runs) {
      if (r.state !== 'FAILED' || !r.error) continue;
      const key = `${r.agentName}${SEP}${shape(r.error)}`;
      failures.set(key, [...(failures.get(key) ?? []), r]);
    }
    for (const [key, group] of failures) {
      if (group.length < 2) continue;
      const [agent, error] = key.split(SEP);
      out.push({
        id: `repeated-failure-${slug(agent)}-${slug(error)}`, kind: 'repeated_failure', severity: group.length >= 4 ? 'high' : 'medium',
        title: `${agent} failed ${group.length} times the same way`, detail: error, runIds: group.slice(-10).map((r) => r.id),
        fix: { kind: 'task', label: 'Start a task to find and fix the cause' },
      });
    }

    // Work that has been waiting on a person for more than a day.
    const waiting = (await this.e.store.attention.list({ status: 'OPEN', factoryUid })).filter((a) => nowMs - Date.parse(a.createdAt) > 86_400_000);
    if (waiting.length)
      out.push({
        id: 'waiting-on-people', kind: 'waiting_on_people', severity: waiting.length >= 5 ? 'high' : 'low',
        title: `${waiting.length} ${waiting.length === 1 ? 'request has' : 'requests have'} waited on a person for over a day`,
        detail: `The oldest has been open since ${waiting.map((a) => a.createdAt).sort()[0].slice(0, 10)}. Agents stay blocked until someone answers in the inbox.`,
        runIds: waiting.map((a) => a.runId).slice(0, 10),
      });

    // An agent that costs far more per run than the rest.
    const finished = runs.filter((r) => r.costUsd > 0 && (r.state === 'SUCCEEDED' || r.state === 'FAILED'));
    const mean = (xs: RunRecord[]) => xs.reduce((a, r) => a + r.costUsd, 0) / xs.length;
    if (finished.length >= 6) {
      for (const agent of new Set(finished.map((r) => r.agentName))) {
        const mine = finished.filter((r) => r.agentName === agent);
        const rest = finished.filter((r) => r.agentName !== agent);
        if (mine.length < 3 || rest.length < 3 || mean(mine) < 2 * mean(rest)) continue;
        out.push({
          id: `costly-agent-${slug(agent)}`, kind: 'costly_agent', severity: 'low',
          title: `${agent} costs ${(mean(mine) / mean(rest)).toFixed(1)}× what other agents do per run`,
          detail: `$${mean(mine).toFixed(2)} a run on ${mode(mine.map((r) => r.model))}, against $${mean(rest).toFixed(2)} for the others. A benchmark can show whether a cheaper model does the job.`,
          runIds: mine.slice(-10).map((r) => r.id),
        });
      }
    }
    const rank = { high: 0, medium: 1, low: 2 };
    return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
  }

  /** Acts on a finding: starts the work that would address it. */
  async fix(factoryUid: string, id: string, by?: Principal): Promise<{ kind: 'self_improvement' | 'task'; taskIds: string[] }> {
    const insight = (await this.list(factoryUid)).find((i) => i.id === id);
    if (!insight) throw new ApiError(404, 'resource_not_found', 'that insight no longer applies');
    if (!insight.fix) throw new ApiError(409, 'conflict', 'there is nothing to start for this insight');
    if (insight.fix.kind === 'self_improvement') {
      const started = await this.e.improve.start(factoryUid, 'manual');
      if (!started.length) throw new ApiError(409, 'conflict', 'self-improvement found nothing new to review (a run for these failures may already be open)');
      return { kind: 'self_improvement', taskIds: started.map((s) => s.taskId) };
    }
    const prompt = [
      'Runs in this factory keep failing the same way.', '', `${insight.title}:`, insight.detail, '',
      `Example runs: ${insight.runIds.slice(0, 5).join(', ')} (read them with get_run).`, '',
      'Find the cause. If it is in a repository, fix it and open a pull request. If it is in this factory\'s own definition (an agent\'s instructions, a runner\'s setup, a missing secret), propose the change to the definition or say exactly what an administrator has to do.',
    ].join('\n');
    const { task } = await this.e.dispatch(factoryUid, { title: insight.title, prompt, source: { kind: 'api', ref: `insight:${insight.id}` }, by });
    return { kind: 'task', taskIds: [task.id] };
  }
}

function mode(xs: string[]): string {
  const counts = new Map<string, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'none';
}
