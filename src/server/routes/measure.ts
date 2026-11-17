/**
 * Warp Platform API: scorers and benchmarks. The engine (core/improve.ts) works with names and
 * its own records; this module translates to and from Warp's UID-addressed shapes.
 */
import type { Context, Hono } from 'hono';
import type * as W from '../../api/types.js';
import { ApiError, type LoadedFactory } from '../../core/engine.js';
import { computeResults } from '../../core/improve.js';
import type { ScoreRecord } from '../../core/store.js';
import { now } from '../../core/store.js';
import {
  type BenchmarkConfiguration, type BenchmarkProgress, type BenchmarkRun, type BenchmarkSuiteView, type BenchmarkTaskView, type BenchmarkTrial, CORRECTNESS_SCORER,
  type ScorerRequest,
} from '../../core/types.js';
import { resourceUid } from '../../core/uid.js';
import type { LoadedScorer } from '../../definition/load.js';
import { bad, flag, isoDuration, json, many, manyOf, need, paginate } from '../http.js';
import { runScoreWire, runState } from '../wire.js';
import { periods } from './metrics.js';
import type { RouteContext } from './platform.js';

const lower = <T extends string>(s: T) => s.toLowerCase() as Lowercase<T>;
const credits = '0';

export function measureRoutes(api: Hono, { engine, principal }: RouteContext) {
  const { store } = engine;
  const imp = engine.improve;
  const factoryOf = (c: Context): LoadedFactory => engine.factory(c.req.param('uid') ?? c.req.param('factory_uid') ?? '');
  const agentUid = (f: LoadedFactory, name: string) => resourceUid(f.uid, 'agent', name);
  const agentName = (f: LoadedFactory, uidOrName: string) =>
    need(engine.def(f.uid).agents.find((a) => agentUid(f, a.name) === uidOrName || a.name === uidOrName), `agent "${uidOrName}"`).name;

  // ================================================================ scorers

  const scorerOf = (f: LoadedFactory, uidOrName: string): LoadedScorer =>
    need(engine.def(f.uid).scorers.find((s) => imp.scorerUid(f.uid, s.name) === uidOrName || s.name === uidOrName), 'scorer');
  /** Name of a scorer UID, including scorers that have since been deleted but still have scores. */
  const scorerUidOf = (f: LoadedFactory, name: string) => imp.scorerUid(f.uid, name, name === CORRECTNESS_SCORER ? 'benchmark_task_correctness' : 'user');

  const scorerBase = (f: LoadedFactory, s: LoadedScorer) => {
    const def = engine.def(f.uid);
    return {
      scorer_uid: imp.scorerUid(f.uid, s.name), factory_uid: f.uid, name: s.name, description: s.doc.description ?? '', scoring_prompt: s.rubric,
      allowed_classifications: s.doc.labels.map((l) => ({ value: l.value, description: l.description ?? null, score: l.score })), threshold: s.doc.passingScore,
      scorer_kind: 'user' as const, scope_mode: s.doc.scope_mode === 'task' ? ('task' as const) : ('selected_agents' as const), stages: [],
      sampling_rate: s.doc.samplingRate ?? 10, model_id: s.doc.model ?? '',
      agent_config: {
        model_id: s.doc.model ?? null, default_runner_uid: s.doc.runner ? resourceUid(f.uid, 'runner', s.doc.runner) : null,
        secrets: s.doc.secrets ? s.doc.secrets.map((name) => ({ name })) : null, mcp_servers: null,
      },
      self_improvement_enabled: !!s.doc.selfImprovement, created_at: f.createdAt, updated_at: f.loadedAt,
      x_wf: { resolved_model: imp.judgeModel(def, s.doc.model), file: s.file },
    };
  };
  const scopeAgents = (f: LoadedFactory, s: LoadedScorer) =>
    (s.doc.agents ?? []).map((a) => (typeof a === 'string' ? { uid: agentUid(f, a), name: a, include_descendants: false } : { uid: agentUid(f, a.name), name: a.name, include_descendants: !!a.includeDescendants }));
  const scorerResponse = (f: LoadedFactory, s: LoadedScorer): W.ScorerResponse => {
    const agents = scopeAgents(f, s);
    return { ...scorerBase(f, s), agent_uids: agents.map((a) => a.uid), agents: agents.map(({ uid, include_descendants }) => ({ uid, include_descendants })) };
  };

  /** Warp's request fields onto the engine's. Only fields present in `b` are returned. */
  const scorerRequest = (f: LoadedFactory, b: W.UpdateScorerRequest): Partial<ScorerRequest> => {
    const out: Partial<ScorerRequest> = {};
    if (b.scope_mode === 'selected_stages') bad('scope_mode "selected_stages" applies to blueprint factories, which this server does not have; use selected_agents, all_agents or task');
    if (b.scope_mode !== undefined && !['selected_agents', 'all_agents', 'task'].includes(b.scope_mode)) bad(`unknown scope_mode "${b.scope_mode}"`);
    // A definition file has no "every agent" form, so `all_agents` is written as the factory's agents as they are now.
    if (b.scope_mode === 'all_agents') {
      if (b.agents?.length || b.agent_uids?.length) bad('`agents` and `agent_uids` must be empty for scope_mode all_agents');
      out.agents = (f.definition?.agents ?? []).map((a) => ({ name: a.name }));
      out.scopeMode = 'selected_agents';
    }
    if (b.name !== undefined) out.name = b.name;
    if (b.description !== undefined) out.description = b.description ?? undefined;
    if (b.scoring_prompt !== undefined) out.rubric = b.scoring_prompt;
    if (b.allowed_classifications !== undefined) {
      if (!Array.isArray(b.allowed_classifications)) bad('`allowed_classifications` must be a list');
      out.labels = b.allowed_classifications.map((l) => ({ value: l.value, description: l.description ?? undefined, score: l.score }));
    }
    if (b.threshold !== undefined) out.passingScore = b.threshold;
    if (b.sampling_rate !== undefined) out.samplingRate = b.sampling_rate ?? 100;
    const model = b.agent_config?.model_id ?? b.model_id;
    if (b.model_id !== undefined && b.agent_config?.model_id != null && b.model_id !== b.agent_config.model_id) bad('`model_id` and `agent_config.model_id` must be equal when both are given');
    if (model !== undefined || b.agent_config?.model_id === null) out.model = model ?? undefined;
    if (b.self_improvement_enabled !== undefined) out.selfImprovement = b.self_improvement_enabled;
    if (b.scope_mode !== 'all_agents' && (b.agents !== undefined || b.agent_uids !== undefined)) {
      if (b.agents && b.agent_uids) bad('give `agents` or `agent_uids`, not both');
      out.agents = b.agents ? b.agents.map((a) => ({ name: agentName(f, a.uid), includeDescendants: !!a.include_descendants })) : b.agent_uids!.map((u) => ({ name: agentName(f, u) }));
      out.scopeMode = b.scope_mode === 'task' ? 'task' : 'selected_agents';
    }
    if (b.scope_mode === 'task' || b.scope_mode === 'selected_agents') out.scopeMode = b.scope_mode;
    return out;
  };

  api.get('/factory/:uid/scorers', async (c) => {
    const f = factoryOf(c);
    const scores = (await store.scores.list({ factoryUid: f.uid })).filter((s) => !s.benchmarkRunId && s.state === 'DONE');
    const res: W.ListScorersResponse = {
      scorers: (f.definition?.scorers ?? []).map((s) => {
        const mine = scores.filter((x) => x.scorer === s.name);
        return { ...scorerBase(f, s), agents: scopeAgents(f, s), result_count: mine.length, last_scored_at: mine.map((x) => x.finishedAt ?? x.createdAt).sort().at(-1) ?? null };
      }),
    };
    return c.json(res);
  });
  api.post('/factory/:uid/scorers', async (c) => {
    const f = factoryOf(c);
    const b = await json<W.CreateScorerRequest>(c);
    for (const k of ['name', 'scoring_prompt'] as const) if (typeof b[k] !== 'string' || !b[k].trim()) bad(`\`${k}\` is required`);
    if (!Array.isArray(b.allowed_classifications) || typeof b.threshold !== 'number' || !b.scope_mode) bad('`allowed_classifications`, `threshold` and `scope_mode` are required');
    const r = scorerRequest(f, b) as ScorerRequest;
    if (r.scopeMode === 'selected_agents' && !r.agents?.length) bad('`agents` or `agent_uids` is required for scope_mode selected_agents');
    // Omitting sampling_rate scores every eligible run.
    imp.createScorer(f.uid, { ...r, samplingRate: b.sampling_rate ?? 100 }, principal(c));
    return c.json(scorerResponse(engine.factory(f.uid), scorerOf(engine.factory(f.uid), b.name.trim())), 201);
  });
  api.patch('/factory/:uid/scorers/:scorer_uid', async (c) => {
    const f = factoryOf(c);
    const s = scorerOf(f, c.req.param('scorer_uid'));
    const b = await json<W.UpdateScorerRequest>(c);
    const patch = scorerRequest(f, b);
    imp.patchScorer(f.uid, s.name, patch, principal(c));
    return c.json(scorerResponse(engine.factory(f.uid), scorerOf(engine.factory(f.uid), patch.name?.trim() ?? s.name)));
  });
  api.delete('/factory/:uid/scorers/:scorer_uid', async (c) => {
    const f = factoryOf(c);
    await imp.deleteScorer(f.uid, scorerOf(f, c.req.param('scorer_uid')).name, principal(c));
    return c.body(null, 204);
  });

  const resultWire = async (f: LoadedFactory, s: ScoreRecord, reasons: boolean): Promise<W.ScorerResult> => {
    const run = await store.runs.get(s.runId);
    const inFlight = s.state === 'PENDING' || s.state === 'RUNNING';
    return {
      scope_mode: s.spec.includeDescendants && run && !run.parentRunId ? 'task' : 'agent', agent_uid: run ? agentUid(f, run.agentName) : undefined, factory_task_uid: run?.taskId,
      run_id: s.runId, conversation_id: run?.conversationId ?? null, conversation_title: run?.title ?? null,
      status: s.state === 'DONE' ? 'scored' : s.state === 'ERROR' ? 'failed' : 'in_flight',
      reason_status: reasons ? (s.reasoning ? 'available' : 'absent') : undefined, reason: reasons ? s.reasoning : undefined,
      classification: s.label ?? null, attempted_at: s.createdAt, scored_at: s.state === 'DONE' ? s.finishedAt ?? null : null, scoring_run_id: s.id,
      scoring_run_usage: s.costUsd === undefined ? undefined : { inference_cost_usd: s.costUsd, compute_cost_usd: 0, platform_cost_usd: 0 },
      scoring_run_time: s.finishedAt ? isoDuration(Date.parse(s.finishedAt) - Date.parse(s.createdAt)) : null,
      score: s.score ?? null, outcome: s.passed === undefined ? null : s.passed ? 'pass' : 'fail', is_in_flight: inFlight,
      x_wf: { error: s.error, agent_name: run?.agentName },
    };
  };
  api.get('/factory/:uid/scorers/:scorer_uid/results', async (c) => {
    const f = factoryOf(c);
    const s = scorerOf(f, c.req.param('scorer_uid'));
    const reasons = flag(c, 'include_reasons');
    const runIds = many(c, 'run_id');
    if (runIds.length && (c.req.query('cursor') || c.req.query('limit'))) bad('`run_id` cannot be combined with `cursor` or `limit`');
    const scores = (await store.scores.list({ factoryUid: f.uid, scorer: s.name })).filter((x) => !x.benchmarkRunId && (!runIds.length || runIds.includes(x.runId)));
    if (runIds.length) return c.json({ results: await Promise.all(scores.reverse().map((x) => resultWire(f, x, reasons))), page_info: { has_next_page: false } });
    const page = paginate(scores, { c, sortBy: 'attempted_at', desc: true, key: (x) => x.createdAt, id: (x) => x.id });
    const res: W.ListScorerResultsResponse = { results: await Promise.all(page.items.map((x) => resultWire(f, x, reasons))), page_info: page.page_info };
    return c.json(res);
  });
  api.get('/factory/:uid/scorers/:scorer_uid/metrics', async (c) => {
    const f = factoryOf(c);
    const s = scorerOf(f, c.req.param('scorer_uid'));
    const p = periods(c, 'day');
    const withCost = flag(c, 'include_cost');
    const scores = (await store.scores.list({ factoryUid: f.uid, scorer: s.name, state: 'DONE' })).filter((x) => !x.benchmarkRunId && p.inRange(x.finishedAt ?? x.createdAt));
    // The verdict follows the scorer's current threshold, so editing it re-reads past scores.
    const passed = (x: ScoreRecord) => (x.score ?? 0) >= s.doc.passingScore;
    const pass = p.list.map(() => 0);
    const fail = p.list.map(() => 0);
    const cost = p.list.map(() => 0);
    for (const x of scores) {
      const i = p.index(x.finishedAt ?? x.createdAt);
      if (i < 0) continue;
      (passed(x) ? pass : fail)[i]++;
      cost[i] += x.costUsd ?? 0;
    }
    const [np, nf] = [scores.filter(passed).length, scores.filter((x) => !passed(x)).length];
    const res: W.ScorerMetricsResponse = {
      group_by_period: p.by, period_list: p.list, pass_count: np, fail_count: nf, pass_rate: np + nf ? np / (np + nf) : null,
      pass_count_series: pass, fail_count_series: fail, pass_rate_series: pass.map((n, i) => (n + fail[i] ? n / (n + fail[i]) : null)),
      cost_usd_series: withCost ? cost : undefined, total_cost_usd: withCost ? (await store.scores.list({ factoryUid: f.uid, scorer: s.name })).reduce((a, x) => a + (x.costUsd ?? 0), 0) : undefined,
    };
    return c.json(res);
  });

  const dispatchWire = (f: LoadedFactory, results: Awaited<ReturnType<typeof imp.dispatch>>): W.ManualScoringDispatchResponse => ({
    results: results.map((r) => ({ scorer_uid: imp.scorerUid(f.uid, r.scorer), run_id: r.runId, status: r.status, scoring_run_id: r.scoreId ?? null, error: r.error ?? null })),
  });
  api.post('/factory/:uid/runs/:run_id/scorer_dispatch', async (c) => {
    const f = factoryOf(c);
    const uids = (await json<{ scorer_uids: string[] }>(c)).scorer_uids;
    if (!Array.isArray(uids) || !uids.length) bad('`scorer_uids` must list at least one scorer');
    return c.json(dispatchWire(f, await imp.dispatch(f.uid, uids.map((u) => ({ scorer: scorerOf(f, u).name, runId: c.req.param('run_id') })))), 202);
  });
  api.post('/factory/:uid/scorers/:scorer_uid/dispatch', async (c) => {
    const f = factoryOf(c);
    const s = scorerOf(f, c.req.param('scorer_uid'));
    const ids = (await json<{ run_ids: string[] }>(c)).run_ids;
    if (!Array.isArray(ids) || !ids.length) bad('`run_ids` must list at least one run');
    return c.json(dispatchWire(f, await imp.dispatch(f.uid, ids.map((runId) => ({ scorer: s.name, runId })))), 202);
  });
  api.get('/factory/runs/:run_id/scores', async (c) => {
    const run = need(await store.runs.get(c.req.param('run_id')), 'run');
    const res: W.GetRunScoresResponse = { run_id: run.id, scores: (await store.scores.list({ runId: run.id }, { desc: true })).map((s) => runScoreWire(engine, s, run)) };
    return c.json(res);
  });

  // ================================================================ benchmark suites

  const taskUid = (f: LoadedFactory, suite: string, slug: string) => resourceUid(f.uid, 'benchmark_task', `${suite}/${slug}`);
  const configUid = (runId: string, name: string) => resourceUid(runId, 'benchmark_configuration', name);
  const repoRefs = (refs: string[]): W.BenchmarkRepoRef[] => refs.map((r) => {
    const [repo, ref] = r.split('@');
    const [owner, name] = repo.split('/');
    return { code_forge: 'GITHUB', owner, repo: name, ref };
  });
  const taskWire = (f: LoadedFactory, suite: string, t: BenchmarkTaskView): W.BenchmarkSuiteTask => ({
    uid: taskUid(f, suite, t.slug), title: t.title, prompt: t.prompt, success_criteria: t.successCriteria, source_run_id: t.sourceRunId ?? null, tags: t.tags,
    starting_repo_refs: repoRefs(t.startingRepoRefs), x_wf: { slug: t.slug, file: t.file },
  });
  const configIn = (f: LoadedFactory, c: BenchmarkConfiguration): W.BenchmarkConfigurationInput => ({
    display_name: c.name, harness: c.harness, model: c.model, x_wf_effort: c.effort,
    agent_configs: c.agents.map((p) => ({ agent_uid: agentUid(f, p.agent), agent_name: p.agent, harness: p.harness ?? '', model: p.model, x_wf_effort: p.effort })),
  });
  const suiteWire = async (f: LoadedFactory, s: BenchmarkSuiteView): Promise<W.BenchmarkSuite> => {
    const agent = engine.def(f.uid).agents.find((a) => a.name === s.agent);
    return {
      scope_mode: s.scopeMode, correctness_scorer: s.correctnessModel ? { model_id: s.correctnessModel } : undefined, uid: s.slug, factory_uid: f.uid, name: s.name, description: s.description,
      agent_uid: agentUid(f, s.agent), factory_agent_type: agent?.agentType ?? 'CUSTOM', created_at: f.createdAt, updated_at: f.loadedAt,
      configurations: s.configurations.length ? s.configurations.map((c) => configIn(f, c)) : undefined,
      x_wf: { agent_name: s.agent, file: s.file, task_count: s.tasks.length, last_run: s.lastRun ? await runWire(f, s.lastRun) : undefined },
    };
  };
  const suiteOf = async (f: LoadedFactory, uid: string) => need((await imp.suites(f.uid)).find((s) => s.slug === uid), 'benchmark suite');
  const suiteDetail = async (f: LoadedFactory, s: BenchmarkSuiteView): Promise<W.BenchmarkSuiteDetail> => ({
    ...(await suiteWire(f, s)), tasks: s.tasks.map((t) => taskWire(f, s.slug, t)), spawnable_descendant_agent_uids: imp.descendants(f.uid, s.agent).map((n) => agentUid(f, n)).sort(),
  });
  const taskSlug = (f: LoadedFactory, s: BenchmarkSuiteView, uidOrSlug: string) => need(s.tasks.find((t) => taskUid(f, s.slug, t.slug) === uidOrSlug || t.slug === uidOrSlug), 'benchmark task').slug;

  api.get('/factory/:factory_uid/benchmarks', async (c) => {
    const f = factoryOf(c);
    const page = paginate(await imp.suites(f.uid), { c, sortBy: 'name', desc: false, key: (s) => s.name.toLowerCase(), id: (s) => s.slug });
    const res: W.ListBenchmarkSuitesResponse = { data: await Promise.all(page.items.map((s) => suiteWire(f, s))), page_info: page.page_info };
    return c.json(res);
  });
  api.post('/factory/:factory_uid/benchmarks', async (c) => {
    const f = factoryOf(c);
    const b = await json<W.BenchmarkSuiteCreateRequest>(c);
    const created = imp.createSuite(f.uid, { name: b.name, description: b.description, slug: b.uid, scopeMode: b.scope_mode === 'task' ? 'task' : undefined, agent: b.agent_uid ? agentName(f, b.agent_uid) : undefined }, principal(c));
    return c.json(await suiteDetail(engine.factory(f.uid), await suiteOf(f, created.slug)), 201);
  });
  api.get('/factory/:factory_uid/benchmarks/:suite_uid', async (c) => c.json(await suiteDetail(factoryOf(c), await suiteOf(factoryOf(c), c.req.param('suite_uid')))));
  api.patch('/factory/:factory_uid/benchmarks/:suite_uid', async (c) => {
    const f = factoryOf(c);
    const b = await json<W.BenchmarkSuitePatchRequest & { scope_mode?: string; agent_uid?: string; tasks?: unknown }>(c);
    if (b.scope_mode !== undefined || b.agent_uid !== undefined || b.tasks !== undefined) bad('the suite\'s agent, scope and tasks cannot be changed here; edit tasks through the task endpoints');
    imp.patchSuite(f.uid, c.req.param('suite_uid'), {
      name: b.name, description: b.description,
      correctnessModel: b.correctness_scorer === null ? null : b.correctness_scorer && 'model_id' in b.correctness_scorer ? b.correctness_scorer.model_id ?? null : undefined,
    }, principal(c));
    return c.json(await suiteDetail(engine.factory(f.uid), await suiteOf(f, c.req.param('suite_uid'))));
  });
  api.delete('/factory/:factory_uid/benchmarks/:suite_uid', (c) => {
    imp.deleteSuite(factoryOf(c).uid, c.req.param('suite_uid'), principal(c));
    return c.body(null, 204);
  });

  const taskBody = (b: W.BenchmarkSuiteTaskPatchRequest) => ({ title: b.title, prompt: b.prompt, successCriteria: b.success_criteria, sourceRunId: b.source_run_id ?? (b.source_run_id === null ? '' : undefined), tags: b.tags });
  api.post('/factory/:factory_uid/benchmarks/:suite_uid/tasks', async (c) => {
    const f = factoryOf(c);
    const b = await json<W.BenchmarkSuiteTaskCreateRequest>(c);
    const before = await suiteOf(f, c.req.param('suite_uid'));
    const after = await imp.addTask(f.uid, before.slug, { ...taskBody(b), title: b.title, prompt: b.prompt, successCriteria: b.success_criteria, sourceRunId: b.source_run_id ?? undefined }, principal(c));
    const task = need(after.tasks.find((t) => t.title === b.title?.trim()), 'benchmark task');
    return c.json(taskWire(f, after.slug, task), 201);
  });
  api.get('/factory/:factory_uid/benchmarks/:suite_uid/tasks/:task_uid', async (c) => {
    const f = factoryOf(c);
    const s = await suiteOf(f, c.req.param('suite_uid'));
    const slug = taskSlug(f, s, c.req.param('task_uid'));
    return c.json(taskWire(f, s.slug, s.tasks.find((t) => t.slug === slug)!));
  });
  api.patch('/factory/:factory_uid/benchmarks/:suite_uid/tasks/:task_uid', async (c) => {
    const f = factoryOf(c);
    const s = await suiteOf(f, c.req.param('suite_uid'));
    const slug = taskSlug(f, s, c.req.param('task_uid'));
    const after = imp.patchTask(f.uid, s.slug, slug, taskBody(await json<W.BenchmarkSuiteTaskPatchRequest>(c)), principal(c));
    return c.json(taskWire(f, s.slug, after.tasks.find((t) => t.slug === slug)!));
  });
  api.delete('/factory/:factory_uid/benchmarks/:suite_uid/tasks/:task_uid', async (c) => {
    const f = factoryOf(c);
    const s = await suiteOf(f, c.req.param('suite_uid'));
    imp.deleteTask(f.uid, s.slug, taskSlug(f, s, c.req.param('task_uid')), principal(c));
    return c.body(null, 204);
  });

  // ================================================================ benchmark runs

  const progressWire = (p: BenchmarkProgress, total: number): W.BenchmarkExecutionProgress => ({
    planned_total: p.plannedTotal, total, pending: p.pending, running: p.running, succeeded: p.succeeded + p.blocked, failed: p.failed, cancelled: p.cancelled, completed: p.completed, x_wf_blocked: p.blocked,
  });
  const scoringWire = (trials: BenchmarkTrial[]): W.BenchmarkRunScoring => {
    const pairs = trials.flatMap((t) => t.scoring);
    const n = (s: string) => pairs.filter((p) => p.state === s).length;
    const done = (t: BenchmarkTrial) => t.state === 'SUCCEEDED' || t.state === 'BLOCKED';
    const counts = { awaiting_trial: n('awaiting_trial'), pending: n('pending'), judging: n('judging'), scored: n('scored'), finished_unscored: n('finished_unscored'), not_scoreable: n('not_scoreable') };
    return {
      total: pairs.length, ...counts, received: counts.scored, expected: counts.pending + counts.judging + counts.scored + counts.finished_unscored,
      settled: counts.scored + counts.finished_unscored + counts.not_scoreable,
      trials_being_judged: trials.filter((t) => done(t) && t.scoring.some((p) => p.state === 'pending' || p.state === 'judging')).length,
      trials_scoring_finished: trials.filter((t) => done(t) && t.scoring.every((p) => p.state === 'scored' || p.state === 'finished_unscored')).length,
    };
  };
  const spend = (s: { executionUsd: number; judgingUsd: number; combinedUsd: number }): W.BenchmarkSpend => ({
    execution: { cost_usd: s.executionUsd, total_credits: credits }, judging: { cost_usd: s.judgingUsd, total_credits: credits }, combined: { cost_usd: s.combinedUsd, total_credits: credits },
  });
  const frozenTaskUid = (f: LoadedFactory, run: BenchmarkRun, slug: string) => taskUid(f, run.suite, slug);

  const summaryWire = (f: LoadedFactory, run: BenchmarkRun, trials: BenchmarkTrial[], incomplete?: string): W.BenchmarkResultsSummary => {
    const r = computeResults(run, trials, incomplete);
    const sc = scoringWire(trials);
    return {
      scope_mode: run.scopeMode, factory_uid: f.uid, suite_uid: run.suite, run_uid: run.id, state: lower(run.state), as_of: now(), provisional: r.provisional, incomplete_reason: r.incompleteReason ?? null,
      coverage: { execution: { planned_trial_count: run.execution.plannedTotal, materialized_trial_count: trials.length }, scoring: { effective_scored_pair_count: sc.scored, expected_pair_count: sc.expected } },
      compute_credits: credits, platform_credits: credits, spend: trials.length ? spend(r.spend) : null, elapsed_s: r.elapsedS ?? null, task_count: run.tasks.length, scorer_count: run.scorers.length,
      narrative: run.narrative?.state === 'DONE' ? { availability: 'available', text: run.narrative.text ?? null } : run.narrative?.state === 'PENDING' || run.narrative?.state === 'RUNNING' ? { availability: 'pending', text: null } : { availability: 'unavailable', text: null },
    };
  };

  async function runWire(f: LoadedFactory, run: BenchmarkRun, include: string[] = []): Promise<W.BenchmarkRun> {
    const needTrials = true;
    const detail = needTrials ? await imp.detail(f.uid, run.id) : undefined;
    const trials = detail?.trials ?? [];
    const out: W.BenchmarkRun = {
      scope_mode: run.scopeMode, display_name: run.displayName, uid: run.id, factory_uid: f.uid, suite_uid: run.suite, suite_name: run.suiteName,
      agent_uid: agentUid(f, run.agent), agent_name: run.agent, state: lower(run.state), created_at: run.createdAt, updated_at: run.completedAt ?? run.startedAt ?? run.createdAt,
      started_at: run.startedAt ?? null, completed_at: run.completedAt ?? null,
      creator: { type: 'user', uid: run.createdBy?.uid ?? engine.owner.uid, display_name: include.includes('creator_display_name') ? run.createdBy?.displayName ?? engine.owner.displayName ?? null : undefined },
      execution: progressWire(run.execution, trials.length), scoring: scoringWire(trials),
    };
    if (include.includes('details')) {
      const tags = [...new Set(run.tasks.flatMap((t) => t.tags))].sort();
      out.details = {
        configurations: run.configurations.map((c) => ({
          uid: configUid(run.id, c.name), display_name: c.name, harness: c.harness ?? null, model: c.model ?? null, runner_id: null, harness_auth_secret_name: null, x_wf_effort: c.effort,
          agent_configs: c.agents.map((p) => ({ agent_uid: agentUid(f, p.agent), agent_name: p.agent, harness: p.harness ?? null, model: p.model, harness_auth_secret_name: null, x_wf_effort: p.effort })),
        })),
        task_uids: run.tasks.map((t) => frozenTaskUid(f, run, t.slug)), repetition_count: run.repetitionCount,
        scorer_selection: { mode: run.scorerSelection.mode, scorer_uids: run.scorerSelection.mode === 'selected' ? run.scorerSelection.scorers.map((n) => scorerUidOf(f, n)) : [] },
        scorers: run.scorers.map((s) => ({ scorer_uid: scorerUidOf(f, s.name), name: s.name, kind: s.kind, output_type: 'classification', output_labels: s.labels })),
        tags: tags.map((tag) => ({ tag, task_uids: run.tasks.filter((t) => t.tags.includes(tag)).map((t) => frozenTaskUid(f, run, t.slug)) })),
        x_wf_tasks: run.tasks.map((t) => ({ uid: frozenTaskUid(f, run, t.slug), title: t.title, prompt: t.prompt, success_criteria: t.successCriteria, tags: t.tags })),
      };
    }
    if (include.includes('summary_results')) out.summary_results = summaryWire(f, run, trials, detail?.results.incompleteReason);
    return out;
  }

  const INCLUDE_RUN = ['details', 'summary_results', 'creator_display_name'] as const;
  api.post('/factory/:factory_uid/benchmarks/:suite_uid/runs', async (c) => {
    const f = factoryOf(c);
    const s = await suiteOf(f, c.req.param('suite_uid'));
    const b = await json<W.LaunchBenchmarkRunRequest>(c);
    const run = await imp.launch(f.uid, s.slug, {
      displayName: b.display_name, repetitionCount: b.repetition_count,
      configurations: b.configurations?.map((cfg, i) => ({
        name: cfg.display_name?.trim() || `Configuration ${i + 1}`, harness: cfg.harness || undefined, model: cfg.model || undefined, effort: cfg.x_wf_effort,
        agents: (cfg.agent_configs ?? []).map((a) => ({ agent: agentName(f, a.agent_uid), harness: a.harness || undefined, model: a.model, effort: a.x_wf_effort })),
      })),
      scorerSelection: b.scorer_selection?.map((u) => scorerOf(f, u).name), tasks: b.tasks?.map((u) => taskSlug(f, s, u)),
    }, principal(c));
    const res: W.BenchmarkRunLaunchResponse = { uid: run.id, state: lower(run.state) };
    return c.json(res, 201);
  });
  api.get('/factory/:factory_uid/benchmarks/:suite_uid/runs', async (c) => {
    const f = factoryOf(c);
    const include = manyOf(c, 'include', INCLUDE_RUN);
    const states = manyOf(c, 'state', ['pending', 'running', 'scoring', 'completed', 'failed', 'cancelled'] as const);
    // Runs stay readable after their suite is deleted; an unknown suite lists nothing.
    const runs = (await imp.runs(f.uid, c.req.param('suite_uid'))).filter((r) => !states.length || states.includes(lower(r.state)));
    const page = paginate(runs, { c, sortBy: 'created_at', desc: true, key: (r) => r.createdAt, id: (r) => r.id });
    const res: W.BenchmarkRunList = { data: await Promise.all(page.items.map((r) => runWire(f, r, include))), page_info: page.page_info };
    return c.json(res);
  });
  const benchOf = async (c: Context) => {
    const f = factoryOf(c);
    const d = await imp.detail(f.uid, c.req.param('run_uid') ?? '');
    if (d.run.suite !== c.req.param('suite_uid')) throw new ApiError(404, 'resource_not_found', 'benchmark run not found in this suite');
    return { f, ...d };
  };
  api.get('/factory/:factory_uid/benchmarks/:suite_uid/runs/:run_uid', async (c) => {
    const { f, run } = await benchOf(c);
    return c.json(await runWire(f, run, manyOf(c, 'include', INCLUDE_RUN)));
  });
  api.post('/factory/:factory_uid/benchmarks/:suite_uid/runs/:run_uid/cancel', async (c) => {
    const { f, run } = await benchOf(c);
    return c.json(await runWire(f, await imp.cancel(f.uid, run.id)));
  });

  /** Narrows a run to the tasks selected by `task_uid` and `tag`, as Warp's result and trial filters do. */
  const select = (c: Context, f: LoadedFactory, run: BenchmarkRun, trials: BenchmarkTrial[]) => {
    const [uids, tags] = [many(c, 'task_uid'), many(c, 'tag')];
    const tasks = run.tasks.filter((t) => (!uids.length || uids.includes(frozenTaskUid(f, run, t.slug)) || uids.includes(t.slug)) && (!tags.length || t.tags.some((x) => tags.includes(x))));
    const slugs = new Set(tasks.map((t) => t.slug));
    return { run: { ...run, tasks }, trials: trials.filter((t) => slugs.has(t.task)) };
  };

  api.get('/factory/:factory_uid/benchmarks/:suite_uid/runs/:run_uid/results', async (c) => {
    const { f, run: whole, trials: all, results: wholeResults } = await benchOf(c);
    const include = manyOf(c, 'include', ['configuration_metrics', 'scorer_configuration_metrics', 'task_scorer_configuration_metrics', 'agent_metrics'] as const);
    const { run, trials } = select(c, f, whole, all);
    const r = computeResults(run, trials, wholeResults.incompleteReason);
    const [onlyConfigs, onlyScorers] = [many(c, 'configuration_uid'), many(c, 'scorer_uid')];
    const cu = (name: string) => configUid(run.id, name);
    const showConfig = (name: string) => !onlyConfigs.length || onlyConfigs.includes(cu(name));
    const showScorer = (name: string) => !onlyScorers.length || onlyScorers.includes(scorerUidOf(f, name));
    const planned = run.tasks.length * run.repetitionCount;
    const res: W.BenchmarkResults = {
      ...summaryWire(f, run, trials, wholeResults.incompleteReason),
      execution: progressWire({ ...whole.execution, plannedTotal: planned * run.configurations.length }, trials.length), scoring: scoringWire(trials),
      x_wf_recommendations: r.recommendations.map((x) => ({ kind: x.kind, configuration_uid: cu(x.configuration), reason: x.reason })),
    };
    if (include.includes('configuration_metrics'))
      res.configuration_metrics = r.configurations.filter((x) => showConfig(x.configuration)).map((x) => {
        const scored = Object.values(x.scorers);
        const [pass, fail] = [scored.reduce((a, s) => a + s.pass, 0), scored.reduce((a, s) => a + s.fail, 0)];
        const mine = trials.filter((t) => t.configuration === x.configuration);
        return {
          configuration_uid: cu(x.configuration), execution: progressWire(x.execution, trials.filter((t) => t.configuration === x.configuration).length),
          metrics: {
            avg_agent_runs: x.avgAgentRuns, avg_agent_executions: x.avgAgentRuns, compute_credits: credits, platform_credits: credits, inference_credits: credits, total_credits: credits,
            cost_usd: x.costUsd, avg_total_credits_per_trial: credits, avg_total_credits_per_task: credits, avg_wall_time_s: x.avgWallTimeS ?? 0, avg_cost_usd_per_trial: x.avgCostUsdPerTrial ?? 0,
            avg_input_tokens: x.avgInputTokens ?? undefined, avg_output_tokens: x.avgOutputTokens ?? undefined,
          },
          scoring: { pass, fail, pass_rate: pass + fail ? pass / (pass + fail) : null }, retried_trial_count: mine.filter((t) => t.attempts.length).length, retry_count: mine.reduce((n, t) => n + t.attempts.length, 0), overall_mean: x.overallMean,
        };
      });
    if (include.includes('scorer_configuration_metrics'))
      res.scorer_configuration_metrics = r.configurations.filter((x) => showConfig(x.configuration)).flatMap((x) => run.scorers.filter((s) => showScorer(s.name)).map((s) => {
        const agg = x.scorers[s.name];
        const mine = trials.filter((t) => t.configuration === x.configuration).flatMap((t) => t.scoring.filter((p) => p.scorer === s.name));
        const n = (...states: string[]) => mine.filter((p) => states.includes(p.state)).length;
        const cells = r.cells.filter((cell) => cell.configuration === x.configuration && cell.scorer === s.name);
        return {
          scorer_uid: scorerUidOf(f, s.name), configuration_uid: cu(x.configuration), scored: agg.scored, pending: n('awaiting_trial', 'pending', 'judging'), failed: n('not_scoreable'), unscored: n('finished_unscored'),
          no_result: agg.scored ? null : 'No trial of this configuration has been scored by this scorer.',
          outcomes: { pass: agg.pass, fail: agg.fail, pass_rate: agg.passRate }, labels: Object.entries(agg.labels).map(([label, count]) => ({ label, count })), mean: agg.mean,
          expected_task_count: run.tasks.length, scored_task_count: cells.filter((cell) => cell.mean !== null).length,
          comparable: r.configurations.some((other) => (other.scorers[s.name]?.scored ?? 0) > 0),
        };
      }));
    if (include.includes('task_scorer_configuration_metrics'))
      res.task_scorer_configuration_metrics = r.cells.filter((cell) => showConfig(cell.configuration) && showScorer(cell.scorer)).map((cell) => {
        const siblings = r.cells.filter((o) => o.task === cell.task && o.configuration === cell.configuration && o.mean !== null).map((o) => o.mean!);
        return {
          task_uid: frozenTaskUid(f, run, cell.task), task_title: run.tasks.find((t) => t.slug === cell.task)?.title ?? null, configuration_uid: cu(cell.configuration), scorer_uid: scorerUidOf(f, cell.scorer),
          expected_repetition_count: run.repetitionCount, scored_repetition_count: cell.pass + cell.fail, mean: cell.mean,
          task_overall_mean: siblings.length ? siblings.reduce((a, b) => a + b, 0) / siblings.length : null, x_wf: { pass: cell.pass, fail: cell.fail },
        };
      });
    return c.json(res);
  });

  const TRIAL_STATE: Record<BenchmarkTrial['state'], W.BenchmarkTrialState> = { PENDING: 'pending', RUNNING: 'running', SUCCEEDED: 'succeeded', BLOCKED: 'succeeded', FAILED: 'failed', CANCELLED: 'cancelled' };
  const trialWire = async (f: LoadedFactory, run: BenchmarkRun, t: BenchmarkTrial, include: string[]): Promise<W.BenchmarkTrial> => {
    const out: W.BenchmarkTrial = {
      uid: t.id, run_uid: run.id, task_uid: frozenTaskUid(f, run, t.task), task_title: t.taskTitle, task_tags: run.tasks.find((x) => x.slug === t.task)?.tags ?? [],
      configuration_uid: configUid(run.id, t.configuration), repetition_index: t.repetitionIndex, state: TRIAL_STATE[t.state], terminal_reason: t.state === 'FAILED' ? 'failure' : null,
      current_agent_run_id: t.runId, attempt_count: t.attempts.length + 1,
      scoring: t.scoring.map((p) => ({ scorer_uid: scorerUidOf(f, p.scorer), state: p.state, error_message: p.error })),
      x_wf: { factory_task_uid: t.taskId, blocked: t.state === 'BLOCKED', diff: include.includes('results') ? t.diff : undefined },
    };
    if (include.includes('results'))
      out.results = {
        scoring: t.scoring.map((p) => ({
          scope_mode: run.scopeMode, factory_task_uid: t.taskId, scorer_uid: scorerUidOf(f, p.scorer), state: p.state, name: p.scorer, kind: p.kind, score: p.score ?? null, label: p.label ?? null,
          outcome: p.outcome ?? null, latest_judge_run_id: p.scoreId ?? null, x_wf: { reason: p.reasoning, error: p.error },
        })),
        metrics: {
          agent_runs: t.agentRuns, agent_executions: t.agentRuns, compute_credits: credits, platform_credits: credits, inference_credits: credits, total_credits: credits, wall_time_s: t.wallTimeS ?? 0,
          compute_cost_usd: 0, platform_cost_usd: 0, inference_cost_usd: t.spend.executionUsd, cost_usd: t.spend.executionUsd, input_tokens: t.inputTokens, output_tokens: t.outputTokens,
        },
        spend: spend(t.spend),
      };
    if (include.includes('details')) {
      const root = await store.runs.get(t.runId);
      out.details = {
        status_message: t.error, started_at: root?.startedAt ?? null, completed_at: t.state === 'PENDING' || t.state === 'RUNNING' ? null : root?.endedAt ?? root?.updatedAt ?? null,
        attempts: [...t.attempts.map((a, i) => ({ attempt_number: i + 1, agent_run_id: a.runId, state: 'FAILED' as const })), ...(root ? [{ attempt_number: t.attempts.length + 1, agent_run_id: root.id, state: runState(root.state) }] : [])],
        judge_runs: t.scoring.filter((p) => p.scoreId).map((p) => ({ scorer_uid: scorerUidOf(f, p.scorer), name: p.scorer, kind: p.kind, agent_run_id: p.scoreId!, state: p.state === 'scored' ? 'SUCCEEDED' as const : p.state === 'finished_unscored' ? 'FAILED' as const : 'INPROGRESS' as const })),
      };
    }
    return out;
  };
  const INCLUDE_TRIAL = ['results', 'details'] as const;
  api.get('/factory/:factory_uid/benchmarks/:suite_uid/runs/:run_uid/trials', async (c) => {
    const { f, run: whole, trials: all } = await benchOf(c);
    const include = manyOf(c, 'include', INCLUDE_TRIAL);
    const agentRun = c.req.query('agent_run_id');
    if (agentRun) {
      // Finds the trial a primary execution belongs to: zero or one row, never paginated.
      if (c.req.query('cursor') || many(c, 'task_uid').length || many(c, 'tag').length || many(c, 'configuration_uid').length || many(c, 'state').length) bad('`agent_run_id` cannot be combined with other filters or a cursor');
      const hit = all.find((t) => t.runId === agentRun);
      return c.json({ data: hit ? [{ ...(await trialWire(f, whole, hit, include)), matched_attempt_number: 1 }] : [], page_info: { has_next_page: false } });
    }
    const { run, trials } = select(c, f, whole, all);
    const configs = many(c, 'configuration_uid');
    const states = manyOf(c, 'state', ['pending', 'running', 'succeeded', 'failed', 'cancelled'] as const);
    const shown = trials.filter((t) => (!configs.length || configs.includes(configUid(run.id, t.configuration))) && (!states.length || states.includes(TRIAL_STATE[t.state])));
    const order = new Map(run.tasks.map((t, i) => [t.slug, i]));
    const page = paginate(shown, { c, sortBy: 'matrix', desc: false, id: (t) => t.id, key: (t) => `${String(order.get(t.task) ?? 0).padStart(4, '0')}:${t.configuration}:${String(t.repetitionIndex).padStart(3, '0')}` });
    const res: W.BenchmarkTrialList = { data: await Promise.all(page.items.map((t) => trialWire(f, run, t, include))), page_info: page.page_info };
    return c.json(res);
  });
  api.get('/factory/:factory_uid/benchmarks/:suite_uid/runs/:run_uid/trials/:trial_uid', async (c) => {
    const { f, run, trials } = await benchOf(c);
    return c.json(await trialWire(f, run, need(trials.find((t) => t.id === c.req.param('trial_uid')), 'trial'), manyOf(c, 'include', INCLUDE_TRIAL)));
  });

}
