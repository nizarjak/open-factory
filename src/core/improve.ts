/**
 * Measure and improve: scorer management and dispatch, benchmark suites / runs / results, and
 * self-improvement. Behaviour follows Warp's Platform API and definition schemas; where those
 * are silent the choice made here is called out in a comment.
 *
 * Like the engine's `_` methods, everything here that mutates state expects the engine lock to
 * be held; the public entry points take it themselves.
 */
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { resolveHarness, resolveModel } from '../config.js';
import { harnessForCustom, resolveInference } from './inference.js';
import type { JudgeJob, JudgeResult } from './job.js';
import { type Definition, type LoadedBenchmarkSuite, type LoadedScorer, SELF_IMPROVEMENT_AGENT, foremanOf, spawnableAgents } from '../definition/load.js';
import { agentFor } from './agents.js';
import { ApiError, type Engine, KNOWN_HARNESSES } from './engine.js';
import { taskBranch } from './prompts.js';
import { type BenchmarkRecord, type RunRecord, type ScoreRecord, type ScorerSpec, type TrialRecord, newId, now } from './store.js';
import { mintUid, resourceUid } from './uid.js';
import {
  type BenchmarkConfiguration, type BenchmarkProgress, type BenchmarkResults, type BenchmarkRun, type BenchmarkRunDetail, type BenchmarkSuiteView,
  type BenchmarkTaskRequest, type BenchmarkTrial, CORRECTNESS_SCORER, type LaunchBenchmarkRunRequest, type ScorerRequest, type ScoringDispatchResult,
  type Principal, type SelfImprovementRun, type SelfImprovementStatus, type TrialScoring,
} from './types.js';

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'item';
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const bad = (message: string): never => {
  throw new ApiError(400, 'invalid_request', message);
};
const missing = (what: string): never => {
  throw new ApiError(404, 'resource_not_found', `${what} not found`);
};
const TRIAL_DONE = ['SUCCEEDED', 'BLOCKED', 'FAILED', 'CANCELLED'];
const RUN_DONE = ['COMPLETED', 'FAILED', 'CANCELLED'];
/** Scheduled self-improvement starts at this many unreviewed failures per agent, or when the oldest is this old. */
const DEFAULT_FAILURE_THRESHOLD = 25;
const MAX_FAILURE_AGE_DAYS = 7;

export class Improve {
  private lastTick = 0;
  constructor(private e: Engine) {}

  // ================================================================ scorers

  judgeModel(def: Definition, model?: string): string {
    return resolveModel(this.e.cfg, model ?? def.factory.scorerDefaults?.model ?? this.e.cfg.harness.judgeModel).model;
  }

  /** UID of a scorer by name. The managed Correctness scorer has one too, so benchmark results can refer to it. */
  scorerUid(factoryUid: string, name: string, kind: ScorerSpec['kind'] = 'user'): string {
    return resourceUid(factoryUid, 'scorer', kind === 'benchmark_task_correctness' ? '__correctness__' : name);
  }

  spec(def: Definition, s: LoadedScorer, agentName?: string): ScorerSpec {
    const entry = (s.doc.agents ?? []).find((a) => (typeof a === 'string' ? a : a.name) === agentName);
    return {
      name: s.name, kind: 'user', rubric: s.rubric, labels: s.doc.labels, passingScore: s.doc.passingScore, model: this.judgeModel(def, s.doc.model),
      // `scope_mode: task` judges the whole run tree of a work item.
      includeDescendants: s.doc.scope_mode === 'task' || (typeof entry === 'object' && !!entry.includeDescendants),
      // A scorer that declares secrets or MCP servers judges as an agent that can use them.
      agent: s.doc.secrets?.length || Object.keys(s.doc.mcpServers ?? {}).length ? { secrets: s.doc.secrets ?? [], mcpServers: s.doc.mcpServers ?? {}, runner: s.doc.runner ?? def.factory.scorerDefaults?.runner ?? undefined } : undefined,
    };
  }

  /** Does `scorer` evaluate this run? Task scope applies to the run that owns a work item. */
  applies(s: LoadedScorer, run: RunRecord): boolean {
    if (s.doc.scope_mode === 'task') return !run.parentRunId;
    return (s.doc.agents ?? []).some((a) => (typeof a === 'string' ? a : a.name) === run.agentName);
  }

  /** Automatic scoring of a finished production run, subject to each scorer's sampling rate. */
  async autoScore(run: RunRecord) {
    if (run.source.kind === 'benchmark') return;
    const def = this.e.factory(run.factoryUid).definition;
    for (const s of def?.scorers ?? []) {
      if (this.applies(s, run) && Math.random() * 100 < (s.doc.samplingRate ?? 10)) await this.queueScore(run, this.spec(def!, s, run.agentName), { trigger: 'automatic' });
    }
  }

  /** Scoring a run again with the same scorer replaces its previous result. */
  async queueScore(run: RunRecord, spec: ScorerSpec, extra: Partial<ScoreRecord>): Promise<ScoreRecord> {
    for (const old of await this.e.store.scores.list({ runId: run.id, scorer: spec.name })) await this.e.store.scores.delete(old.id);
    const score = await this.e.store.scores.insert({ id: newId('score'), factoryUid: run.factoryUid, runId: run.id, scorer: spec.name, state: 'PENDING', createdAt: now(), spec, ...extra });
    this.e.emit({ type: 'score', score: publicScore(score) });
    return score;
  }

  /** Manual dispatch: skips sampling (including 0%) and works on older or already-scored runs. */
  dispatch(uid: string, pairs: { scorer: string; runId: string }[]): Promise<ScoringDispatchResult[]> {
    return this.e.lock(async () => {
      const def = this.e.def(uid);
      if (pairs.length < 1 || pairs.length > 100) bad('provide between 1 and 100 scorer/run pairs');
      // Invalid selections reject the whole request before any scoring starts.
      const plan = [];
      for (const p of pairs) {
        const scorer = def.scorers.find((s) => s.name === p.scorer) ?? missing(`scorer "${p.scorer}"`);
        const run = (await this.e.store.runs.get(p.runId)) ?? missing(`run "${p.runId}"`);
        if (run.factoryUid !== uid) bad(`run ${run.id} belongs to another factory`);
        if (!this.applies(scorer, run)) bad(`scorer "${scorer.name}" is not configured for the ${run.agentName} agent`);
        plan.push({ scorer, run });
      }
      const results: ScoringDispatchResult[] = [];
      for (const { scorer, run } of plan) {
        const base = { scorer: scorer.name, runId: run.id };
        const live = (await this.e.store.scores.list({ runId: run.id, scorer: scorer.name })).find((s) => s.state === 'PENDING' || s.state === 'RUNNING');
        if (live) results.push({ ...base, status: 'already_in_flight', scoreId: live.id });
        else if ((await this.e.store.listEvents(run.id)).length === 0) results.push({ ...base, status: 'failed_no_transcript' });
        else results.push({ ...base, status: 'dispatched', scoreId: (await this.queueScore(run, this.spec(def, scorer, run.agentName), { trigger: 'manual' })).id });
      }
      return results;
    });
  }

  private scorerFile(r: ScorerRequest): string {
    const front: Record<string, unknown> = { name: r.name.trim(), description: r.description?.trim() || undefined };
    if (r.scopeMode === 'task') front.scope_mode = 'task';
    else front.agents = (r.agents ?? []).map((a) => (a.includeDescendants ? { name: a.name, includeDescendants: true } : a.name));
    Object.assign(front, {
      labels: r.labels.map((l) => ({ value: l.value, description: l.description?.trim() || undefined, score: l.score })),
      passingScore: r.passingScore, samplingRate: r.samplingRate ?? 10, model: r.model?.trim() || undefined, selfImprovement: r.selfImprovement || undefined,
    });
    return `---\n${YAML.stringify(front)}---\n${r.rubric.trim()}\n`;
  }

  createScorer(uid: string, r: ScorerRequest, by?: Principal) {
    if (!r.name?.trim() || !r.rubric?.trim()) bad('`name` and `rubric` are required');
    const def = this.e.def(uid);
    if (def.scorers.some((s) => s.name === r.name.trim())) throw new ApiError(409, 'conflict', `a scorer named "${r.name.trim()}" already exists`);
    let slug = slugify(r.name);
    while (def.scorers.some((s) => s.slug === slug)) slug += '-2';
    return this.e.saveFiles(uid, [{ path: `scorers/${slug}/scorer.md`, content: this.scorerFile(r) }], [], { by, message: `Add scorer "${r.name.trim()}"` });
  }

  patchScorer(uid: string, name: string, patch: Partial<ScorerRequest>, by?: Principal) {
    const s = this.e.def(uid).scorers.find((x) => x.name === name) ?? missing(`scorer "${name}"`);
    const cur: ScorerRequest = {
      name: s.name, description: s.doc.description, scopeMode: s.doc.scope_mode === 'task' ? 'task' : 'selected_agents',
      agents: (s.doc.agents ?? []).map((a) => (typeof a === 'string' ? { name: a } : a)), rubric: s.rubric, labels: s.doc.labels,
      passingScore: s.doc.passingScore, samplingRate: s.doc.samplingRate, model: s.doc.model, selfImprovement: s.doc.selfImprovement,
    };
    if (Object.keys(patch).length === 0) bad('provide at least one field to update');
    return this.e.saveFiles(uid, [{ path: s.file, content: this.scorerFile({ ...cur, ...patch }) }], [], { by, message: `Update scorer "${name}"` });
  }

  /** Permanently deletes a scorer along with its scores. */
  async deleteScorer(uid: string, name: string, by?: Principal) {
    const s = this.e.def(uid).scorers.find((x) => x.name === name) ?? missing(`scorer "${name}"`);
    for (const score of await this.e.store.scores.list({ factoryUid: uid, scorer: name })) if (!score.benchmarkRunId) await this.e.store.scores.delete(score.id);
    return this.e.saveFiles(uid, [], this.e.listFiles(uid).filter((f) => f.path.startsWith(`scorers/${s.slug}/`)).map((f) => f.path), { by, message: `Delete scorer "${name}"` });
  }

  // ================================================================ benchmark suites

  suiteView(uid: string, su: LoadedBenchmarkSuite): BenchmarkSuiteView {
    const def = this.e.def(uid);
    return {
      slug: su.slug, name: su.doc.name, description: su.doc.description, file: su.file,
      scopeMode: su.doc.scope_mode === 'task' ? 'task' : 'agent',
      agent: su.doc.agent ?? foremanOf(def)?.name ?? '',
      correctnessModel: su.doc.correctnessScorer?.model,
      configurations: (su.doc.configurations ?? []).map((c) => ({
        name: c.name,
        // In a suite file `model` alone is shorthand for the platform harness; `harness` names both.
        agents: (c.agents ?? []).map((p) => (p.harness ? { agent: p.agent, harness: p.harness.type === 'claude-code' ? 'claude' : p.harness.type, model: p.harness.model, effort: p.harness.reasoningLevel } : { agent: p.agent, harness: 'oz', model: p.model! })),
      })),
      tasks: su.tasks.map((t) => ({
        slug: t.slug, title: t.doc.title, prompt: t.doc.prompt, successCriteria: t.doc.successCriteria, sourceRunId: t.doc.sourceRunId,
        tags: t.doc.tags ?? [], startingRepoRefs: Object.entries(t.refs).map(([repo, ref]) => `${repo}@${ref}`), file: t.file,
      })),
    };
  }

  private suite(uid: string, slug: string): LoadedBenchmarkSuite {
    return this.e.def(uid).benchmarks.find((s) => s.slug === slug) ?? missing(`benchmark suite "${slug}"`);
  }

  async suites(uid: string): Promise<BenchmarkSuiteView[]> {
    const out: BenchmarkSuiteView[] = [];
    for (const su of this.e.def(uid).benchmarks) {
      const last = (await this.e.store.benchmarks.list({ factoryUid: uid, suite: su.slug }, { desc: true, limit: 1 }))[0];
      out.push({ ...this.suiteView(uid, su), lastRun: last ? await this.runView(last) : undefined });
    }
    return out;
  }

  /** `slug` is the suite's UID, chosen by the caller as in Warp's API; it defaults to one derived from the name. */
  createSuite(uid: string, r: { name: string; description?: string; agent?: string; scopeMode?: string; slug?: string }, by?: Principal): BenchmarkSuiteView {
    if (!r.name?.trim()) bad('`name` is required');
    const def = this.e.def(uid);
    let slug = r.slug?.trim() || slugify(r.name);
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) bad('`uid` must be lowercase letters, digits and dashes');
    if (r.slug && def.benchmarks.some((s) => s.slug === slug)) throw new ApiError(409, 'conflict', `a benchmark suite with uid "${slug}" already exists`);
    while (def.benchmarks.some((s) => s.slug === slug)) slug += '-2';
    const doc: Record<string, unknown> = { name: r.name.trim(), description: r.description?.trim() || undefined };
    if (r.scopeMode === 'task') doc.scope_mode = 'task';
    else doc.agent = r.agent ?? bad('choose the `agent` to evaluate, or set scopeMode to `task`');
    doc.tasks = [];
    this.e.saveFiles(uid, [{ path: `benchmarks/${slug}/suite.yaml`, content: YAML.stringify(doc) }], [], { by, message: `Add benchmark suite "${r.name.trim()}"` });
    return this.suiteView(uid, this.suite(uid, slug));
  }

  /** Agents reachable from `agent` through `spawnableBy`, at any depth. */
  descendants(uid: string, agent: string): string[] {
    const def = this.e.def(uid);
    const seen = new Set<string>();
    const walk = (name: string) => {
      const a = def.agents.find((x) => x.name === name);
      for (const child of a ? spawnableAgents(def, a) : []) if (!seen.has(child.name) && child.name !== agent) { seen.add(child.name); walk(child.name); }
    };
    walk(agent);
    return [...seen];
  }

  private editSuite(uid: string, slug: string, edit: (doc: Record<string, any>) => void, extra: { path: string; content: string }[] = [], deleted: string[] = [], o: { by?: Principal; message?: string } = {}) {
    const su = this.suite(uid, slug);
    const file = this.e.listFiles(uid).find((f) => f.path === su.file)!;
    const doc = (YAML.parse(file.content) ?? {}) as Record<string, any>;
    edit(doc);
    this.e.saveFiles(uid, [{ path: su.file, content: YAML.stringify(doc) }, ...extra], deleted, { by: o.by, message: o.message ?? `Update benchmark suite "${slug}"` });
    return this.suiteView(uid, this.suite(uid, slug));
  }

  patchSuite(uid: string, slug: string, p: { name?: string; description?: string; correctnessModel?: string | null }, by?: Principal) {
    return this.editSuite(uid, slug, (doc) => {
      if (p.name !== undefined) doc.name = p.name.trim() || bad('`name` cannot be empty');
      if (p.description !== undefined) doc.description = p.description.trim() || undefined;
      if (p.correctnessModel !== undefined) {
        if (p.correctnessModel) doc.correctnessScorer = { ...(doc.correctnessScorer ?? {}), model: p.correctnessModel };
        else if (doc.correctnessScorer) {
          delete doc.correctnessScorer.model;
          if (!Object.keys(doc.correctnessScorer).length) delete doc.correctnessScorer;
        }
      }
    }, [], [], { by });
  }

  /** Removes the suite's files. Past runs stay readable. */
  deleteSuite(uid: string, slug: string, by?: Principal) {
    this.suite(uid, slug);
    this.e.saveFiles(uid, [], this.e.listFiles(uid).filter((f) => f.path.startsWith(`benchmarks/${slug}/`)).map((f) => f.path), { by, message: `Delete benchmark suite "${slug}"` });
  }

  async addTask(uid: string, slug: string, r: BenchmarkTaskRequest, by?: Principal): Promise<BenchmarkSuiteView> {
    const su = this.suite(uid, slug);
    for (const k of ['title', 'prompt', 'successCriteria'] as const) if (!r[k]?.trim()) bad(`\`${k}\` is required`);
    // Adding the exact same task twice returns the existing one; reusing a title with other content is a conflict.
    const same = su.tasks.find((t) => t.doc.title === r.title.trim());
    if (same) {
      if (same.doc.prompt === r.prompt.trim() && same.doc.successCriteria === r.successCriteria.trim()) return this.suiteView(uid, su);
      throw new ApiError(409, 'conflict', `the suite already has a different task titled "${r.title.trim()}"`);
    }
    let task = slugify(r.title);
    while (su.tasks.some((t) => t.slug === task)) task += '-2';
    const doc: Record<string, unknown> = { title: r.title.trim(), prompt: r.prompt.trim(), successCriteria: r.successCriteria.trim(), sourceRunId: r.sourceRunId || undefined, tags: r.tags?.length ? r.tags : undefined };
    if (r.sourceRunId) {
      const run = (await this.e.store.runs.get(r.sourceRunId)) ?? bad(`source run "${r.sourceRunId}" does not exist`);
      // Reproduce the run's starting state when this server still has its workspace.
      const refs = this.e.def(uid).factory.repositories.flatMap((repo) => {
        const base = path.join(this.e.cfg.dataDir, 'workspaces', run.taskId, '.factory', `base-${repo.name}`);
        const sha = fs.existsSync(base) ? fs.readFileSync(base, 'utf8').trim() : '';
        return /^[0-9a-f]{40}$/.test(sha) ? [`github.com:${repo.owner}/${repo.name}@${sha}`] : [];
      });
      if (refs.length) doc.startingRepoRefs = refs;
    }
    return this.editSuite(uid, slug, (s) => { s.tasks = [...(s.tasks ?? []), task]; }, [{ path: `benchmarks/${slug}/tasks/${task}.yaml`, content: YAML.stringify(doc) }], [], { by, message: `Add benchmark task "${r.title.trim()}"` });
  }

  patchTask(uid: string, slug: string, task: string, p: Partial<BenchmarkTaskRequest>, by?: Principal) {
    const t = this.suite(uid, slug).tasks.find((x) => x.slug === task) ?? missing(`task "${task}"`);
    const doc = YAML.parse(this.e.listFiles(uid).find((f) => f.path === t.file)!.content) as Record<string, unknown>;
    for (const k of ['title', 'prompt', 'successCriteria'] as const) {
      if (p[k] === undefined) continue;
      doc[k] = p[k]!.trim() || bad(`\`${k}\` cannot be empty`);
    }
    if (p.sourceRunId !== undefined) doc.sourceRunId = p.sourceRunId || undefined;
    if (p.tags !== undefined) doc.tags = p.tags.length ? p.tags : undefined;
    this.e.saveFiles(uid, [{ path: t.file, content: YAML.stringify(doc) }], [], { by, message: `Update benchmark task "${task}"` });
    return this.suiteView(uid, this.suite(uid, slug));
  }

  deleteTask(uid: string, slug: string, task: string, by?: Principal) {
    const t = this.suite(uid, slug).tasks.find((x) => x.slug === task) ?? missing(`task "${task}"`);
    return this.editSuite(uid, slug, (s) => { s.tasks = (s.tasks ?? []).filter((x: string) => x !== task); }, [], [t.file], { by, message: `Delete benchmark task "${task}"` });
  }

  // ================================================================ benchmark runs

  /** Each call creates a new run; launch is deliberately not idempotent. */
  launch(uid: string, slug: string, r: LaunchBenchmarkRunRequest, by?: Principal): Promise<BenchmarkRun> {
    return this.e.lock(async () => {
      const def = this.e.def(uid);
      const su = this.suite(uid, slug);
      const view = this.suiteView(uid, su);
      const agent = def.agents.find((a) => a.name === view.agent) ?? bad(`the suite's agent "${view.agent}" no longer exists`);

      const tasks = r.tasks ? r.tasks.map((s) => su.tasks.find((t) => t.slug === s) ?? bad(`task "${s}" is not in this suite`)) : su.tasks;
      if (r.tasks && (r.tasks.length === 0 || new Set(r.tasks).size !== r.tasks.length)) bad('`tasks` must be a non-empty list of distinct task slugs');
      if (tasks.length === 0) bad('the suite has no tasks; add one before launching');

      const configurations = r.configurations ?? view.configurations;
      if (configurations.length === 0) bad('no configurations: supply `configurations` or define presets in the suite file');
      if (configurations.length > 6) bad('a run compares at most six configurations');
      if (new Set(configurations.map((c) => c.name)).size !== configurations.length) bad('configuration names must be unique');
      for (const c of configurations) {
        if (!c.name?.trim()) bad('every configuration needs a name');
        for (const pin of [...(c.agents ?? []), ...(c.model ? [{ agent: agent.name, harness: c.harness, model: c.model }] : [])]) {
          if (!def.agents.some((a) => a.name === pin.agent)) bad(`configuration "${c.name}" pins unknown agent "${pin.agent}"`);
          if (!pin.model?.trim()) bad(`configuration "${c.name}" needs a model for agent "${pin.agent}"`);
          const h = pin.harness ? resolveHarness(this.e.cfg, pin.harness) : undefined;
          if (h && !KNOWN_HARNESSES.includes(h)) bad(`harness "${pin.harness}" is not available on this server`);
        }
        if (c.harness && !c.model) bad(`configuration "${c.name}" sets a harness without a model`);
      }
      const repetitionCount = Number(r.repetitionCount ?? 1);
      if (!Number.isInteger(repetitionCount) || repetitionCount < 1 || repetitionCount > 10) bad('`repetitionCount` must be between 1 and 10');

      // Empty or absent selection means every scorer that applies to the tested agent.
      const selected = r.scorerSelection?.length ? r.scorerSelection.map((n) => def.scorers.find((s) => s.name === n) ?? bad(`scorer "${n}" does not exist`)) : undefined;
      const root = { agentName: agent.name, parentRunId: undefined } as RunRecord;
      const userScorers = (selected ?? def.scorers).filter((s) => this.applies(s, root) || su.doc.scope_mode === 'task');
      if (selected && userScorers.length !== selected.length) bad(`scorer "${selected.find((s) => !userScorers.includes(s))!.name}" is not configured for the ${agent.name} agent`);

      const ts = now();
      const bench = await this.e.store.benchmarks.insert({
        id: newId('bench'), factoryUid: uid, suite: su.slug, suiteName: su.doc.name, displayName: r.displayName?.trim() || undefined, agent: agent.name, state: 'PENDING',
        scopeMode: view.scopeMode, createdBy: by ?? this.e.owner,
        configurations: configurations.map((c) => ({ ...c, agents: c.agents ?? [] })), repetitionCount,
        scorerSelection: { mode: selected ? 'selected' : 'all_applicable', scorers: userScorers.map((s) => s.name) },
        scorerSpecs: userScorers.map((s) => ({ ...this.spec(def, s, agent.name), agents: [], task: s.doc.scope_mode === 'task' })),
        correctnessModel: this.judgeModel(def, su.doc.correctnessScorer?.model),
        tasks: tasks.map((t) => ({ slug: t.slug, title: t.doc.title, prompt: t.doc.prompt, successCriteria: t.doc.successCriteria, tags: t.doc.tags ?? [] })),
        references: Object.fromEntries(tasks.flatMap((t) => (t.doc.referencePr ? [[t.slug, t.doc.referencePr]] : []))),
        createdAt: ts,
      });

      for (const c of bench.configurations) {
        const pins: NonNullable<RunRecord['pins']> = {};
        for (const p of c.agents) pins[p.agent] = { harness: p.harness, model: p.model, effort: p.effort };
        if (c.model) pins[agent.name] = { harness: c.harness, model: c.model, effort: c.effort };
        for (const t of tasks) {
          for (let rep = 0; rep < repetitionCount; rep++) {
            const taskId = mintUid();
            const trialId = newId('trial');
            const title = `${t.doc.title} · ${c.name}${repetitionCount > 1 ? ` · #${rep + 1}` : ''}`;
            const source = { kind: 'benchmark' as const, ref: bench.id };
            const run = await this.e._createRun({ uid, taskId, agent, prompt: t.doc.prompt, title, source, pins, refs: t.refs, trialId, by });
            await this.e.store.tasks.insert({ id: taskId, factoryUid: uid, title, prompt: t.doc.prompt, stage: 'TRIAGE', source, conversationId: run.conversationId, runId: run.id, rootRunId: run.id, createdAt: ts, updatedAt: ts });
            await this.e.store.trials.insert({ id: trialId, benchmarkRunId: bench.id, factoryUid: uid, configuration: c.name, task: t.slug, taskTitle: t.doc.title, repetitionIndex: rep, runId: run.id, taskId, state: 'PENDING' });
          }
        }
      }
      this.e.emit({ type: 'benchmark', factoryUid: uid, benchmarkRunId: bench.id });
      return this.runView(bench);
    });
  }

  cancel(uid: string, id: string): Promise<BenchmarkRun> {
    return this.e.lock(async () => {
      const bench = await this.bench(uid, id);
      if (RUN_DONE.includes(bench.state)) return this.runView(bench);
      await this.e.store.benchmarks.update(id, { state: 'CANCELLED', completedAt: now(), incompleteReason: 'The run was cancelled; only trials that finished scoring are included.' });
      for (const t of await this.e.store.trials.list({ benchmarkRunId: id })) {
        const run = await this.e.store.runs.get(t.runId);
        if (run) await this.e._cancel(run, false);
        if (!TRIAL_DONE.includes(t.state)) await this.e.store.trials.update(t.id, { state: 'CANCELLED', scoringStarted: true });
      }
      for (const s of await this.e.store.scores.list({ benchmarkRunId: id, state: 'PENDING' })) await this.e.store.scores.delete(s.id);
      await this.cleanup(id);
      this.e.emit({ type: 'benchmark', factoryUid: uid, benchmarkRunId: id });
      return this.runView((await this.e.store.benchmarks.get(id))!);
    });
  }

  private async bench(uid: string, id: string): Promise<BenchmarkRecord> {
    const b = await this.e.store.benchmarks.get(id);
    return b && b.factoryUid === uid ? b : missing(`benchmark run "${id}"`);
  }

  /** Called whenever a run's state settles; advances the trial it is the root of, if any. */
  async onRunSettled(run: RunRecord) {
    if (!run.trialId || run.parentRunId) return;
    const trial = await this.e.store.trials.get(run.trialId);
    if (!trial || trial.scoringStarted) return;
    const bench = await this.e.store.benchmarks.get(trial.benchmarkRunId);
    if (!bench) return;

    let state: TrialRecord['state'] | undefined;
    if (run.state === 'SUCCEEDED') state = 'SUCCEEDED';
    else if (run.state === 'FAILED') state = 'FAILED';
    else if (run.state === 'CANCELLED') state = 'CANCELLED';
    else if (run.state === 'BLOCKED') {
      // Stopped at a human gate with nothing else in flight: the trial is blocked, and stays that way.
      const active = await this.e.store.runs.list({ parentRunId: run.id, state: ['QUEUED', 'INPROGRESS', 'WAITING', 'BLOCKED'] });
      if (active.length === 0) state = 'BLOCKED';
    }
    if (!state) {
      if (trial.state === 'PENDING') {
        await this.e.store.trials.update(trial.id, { state: 'RUNNING' });
        if (bench.state === 'PENDING') await this.e.store.benchmarks.update(bench.id, { state: 'RUNNING', startedAt: now() });
        this.e.emit({ type: 'benchmark', factoryUid: bench.factoryUid, benchmarkRunId: bench.id });
      }
      return;
    }
    // A trial that failed is run again from the start, in a workspace of its own, before it counts as failed.
    const earlier = trial.attempts ?? [];
    if (state === 'FAILED' && earlier.length + 1 < this.e.cfg.benchmarks.maxAttempts && !RUN_DONE.includes(bench.state)) {
      const agent = this.e.factory(bench.factoryUid).definition?.agents.find((a) => a.name === bench.agent);
      if (agent) {
        const taskId = mintUid();
        const ts = now();
        const next = await this.e._createRun({ uid: bench.factoryUid, taskId, agent, prompt: run.prompt, title: run.title, source: run.source, pins: run.pins, refs: run.refs, trialId: trial.id, by: run.createdBy });
        await this.e.store.tasks.insert({ id: taskId, factoryUid: bench.factoryUid, title: run.title, prompt: run.prompt, stage: 'TRIAGE', source: run.source, conversationId: next.conversationId, runId: next.id, rootRunId: next.id, createdAt: ts, updatedAt: ts });
        await this.e.store.trials.update(trial.id, { runId: next.id, taskId, state: 'PENDING', attempts: [...earlier, { runId: run.id, taskId: run.taskId, error: run.error }] });
        this.e.emit({ type: 'benchmark', factoryUid: bench.factoryUid, benchmarkRunId: bench.id });
        return;
      }
    }
    const wallTimeS = run.startedAt ? (Date.parse(run.endedAt ?? now()) - Date.parse(run.startedAt)) / 1000 : undefined;
    await this.e.store.trials.update(trial.id, { state, wallTimeS, error: run.error, scoringStarted: true });
    // Failed and cancelled trials are not scoreable; a blocked trial's evidence still is.
    if ((state === 'SUCCEEDED' || state === 'BLOCKED') && !RUN_DONE.includes(bench.state)) {
      const task = bench.tasks.find((t) => t.slug === trial.task)!;
      const extra = { benchmarkRunId: bench.id, trialId: trial.id, trigger: 'benchmark' as const };
      // Every scorer sees the task's reference pull request; the agent that did the trial never does.
      const reference = await this.reference(bench.references?.[trial.task]);
      const withRef = (spec: ScorerSpec): ScorerSpec => (reference ? { ...spec, rubric: `${spec.rubric}\n\n${reference}` } : spec);
      await this.queueScore(run, withRef(correctnessSpec(task, bench.correctnessModel)), extra);
      for (const s of bench.scorerSpecs) {
        const { agents: _a, task: _t, ...spec } = s;
        await this.queueScore(run, withRef(spec), extra);
      }
    }
    await this.check(bench.id);
  }

  /** What a judge is told about a task's reference pull request: its changes when they can be fetched, else its address. */
  private async reference(url: string | undefined): Promise<string | undefined> {
    if (!url) return undefined;
    const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
    const patch = m ? await this.e.github.client.pullPatch(m[1], Number(m[2])).catch(() => undefined) : undefined;
    return `### Reference pull request\n${url}\nThis is work a person previously accepted for the same task. Use it as a guideline for what a good result looks like; a trial does not have to match it to be right.${patch ? `\n\n\`\`\`diff\n${patch.slice(0, 40_000)}\n\`\`\`` : ''}`;
  }

  /** Called when a judge finishes a score that belongs to a benchmark. */
  async onScore(score: ScoreRecord, evidence?: string) {
    if (!score.benchmarkRunId) return;
    if (evidence && score.trialId && score.spec.kind === 'benchmark_task_correctness') await this.e.store.trials.update(score.trialId, { diff: evidence });
    await this.check(score.benchmarkRunId);
  }

  private async check(id: string) {
    const bench = await this.e.store.benchmarks.get(id);
    if (!bench || RUN_DONE.includes(bench.state)) return;
    const trials = await this.e.store.trials.list({ benchmarkRunId: id });
    const scores = await this.e.store.scores.list({ benchmarkRunId: id });
    const executing = trials.some((t) => !TRIAL_DONE.includes(t.state));
    const judging = scores.some((s) => s.state === 'PENDING' || s.state === 'RUNNING');
    let patch: Partial<BenchmarkRecord> | undefined;
    if (!executing && !judging) {
      const allFailed = trials.every((t) => t.state === 'FAILED');
      patch = allFailed
        ? { state: 'FAILED', completedAt: now(), incompleteReason: 'Every trial failed before it could be scored.' }
        // A finished run gets a written summary, produced by the judge model.
        : { state: 'COMPLETED', completedAt: now(), narrative: { state: 'PENDING' } };
    } else if (!executing && bench.state !== 'SCORING') patch = { state: 'SCORING' };
    else if (executing && bench.state === 'PENDING' && trials.some((t) => t.state !== 'PENDING')) patch = { state: 'RUNNING', startedAt: now() };
    if (patch) {
      await this.e.store.benchmarks.update(id, { startedAt: bench.startedAt ?? now(), ...patch });
      if (patch.completedAt) await this.cleanup(id);
    }
    this.e.emit({ type: 'benchmark', factoryUid: bench.factoryUid, benchmarkRunId: id });
  }

  /** Stops blocked trial runs and asks the worker to remove trial workspaces and their branches. */
  private async cleanup(id: string) {
    const bench = (await this.e.store.benchmarks.get(id))!;
    const def = this.e.factory(bench.factoryUid).definition;
    for (const t of await this.e.store.trials.list({ benchmarkRunId: id })) {
      const run = await this.e.store.runs.get(t.runId);
      if (run) await this.e._cancel(run, false);
      for (const taskId of [t.taskId, ...(t.attempts ?? []).map((a) => a.taskId)])
        this.e.cleanups.push({
          kind: 'cleanup', workspaceId: taskId, branch: taskBranch(taskId),
          repositories: (def?.factory.repositories ?? []).map((r) => ({ owner: r.owner, name: r.name, ...this.e.cfg.repositories[`${r.owner}/${r.name}`] })),
        });
    }
  }

  async runView(b: BenchmarkRecord): Promise<BenchmarkRun> {
    const trials = await this.e.store.trials.list({ benchmarkRunId: b.id });
    const scores = await this.e.store.scores.list({ benchmarkRunId: b.id });
    const scoreable = trials.filter((t) => t.state === 'SUCCEEDED' || t.state === 'BLOCKED').length;
    const perTrial = 1 + b.scorerSpecs.length;
    const { scorerSpecs, correctnessModel: _m, incompleteReason: _i, references: _r, ...rest } = b;
    return {
      ...rest, scopeMode: b.scopeMode ?? 'agent',
      scorers: [{ name: CORRECTNESS_SCORER, kind: 'benchmark_task_correctness', labels: ['correct', 'incorrect'] }, ...scorerSpecs.map((s) => ({ name: s.name, kind: s.kind, labels: s.labels.map((l) => l.value) }))],
      execution: progress(trials, b.tasks.length * b.configurations.length * b.repetitionCount),
      scoring: {
        total: trials.length * perTrial,
        scored: scores.filter((s) => s.state === 'DONE').length,
        pending: scores.filter((s) => s.state === 'PENDING' || s.state === 'RUNNING').length + trials.filter((t) => !TRIAL_DONE.includes(t.state)).length * perTrial,
        finishedUnscored: scores.filter((s) => s.state === 'ERROR').length,
        notScoreable: (trials.filter((t) => TRIAL_DONE.includes(t.state)).length - scoreable) * perTrial,
      },
    };
  }

  async runs(uid: string, slug: string): Promise<BenchmarkRun[]> {
    return Promise.all((await this.e.store.benchmarks.list({ factoryUid: uid, suite: slug }, { desc: true, limit: 100 })).map((b) => this.runView(b)));
  }

  async trialViews(b: BenchmarkRecord): Promise<BenchmarkTrial[]> {
    const out: BenchmarkTrial[] = [];
    const names = [CORRECTNESS_SCORER, ...b.scorerSpecs.map((s) => s.name)];
    for (const t of await this.e.store.trials.list({ benchmarkRunId: b.id })) {
      const runs = await this.e.store.runs.list({ taskId: t.taskId });
      const scores = await this.e.store.scores.list({ trialId: t.id });
      const scoring: TrialScoring[] = names.map((scorer) => {
        const s = scores.find((x) => x.scorer === scorer);
        const kind = scorer === CORRECTNESS_SCORER ? 'benchmark_task_correctness' : 'user';
        if (!s) return { scorer, kind, state: t.state === 'FAILED' || t.state === 'CANCELLED' || RUN_DONE.includes(b.state) ? 'not_scoreable' : 'awaiting_trial' };
        const state = s.state === 'DONE' ? 'scored' : s.state === 'ERROR' ? 'finished_unscored' : s.state === 'RUNNING' ? 'judging' : 'pending';
        return { scorer, kind, state, score: s.score, label: s.label, outcome: s.passed === undefined ? undefined : s.passed ? 'pass' : 'fail', reasoning: s.reasoning, error: s.error, scoreId: s.id };
      });
      const executionUsd = runs.reduce((a, r) => a + r.costUsd, 0);
      const judgingUsd = scores.reduce((a, s) => a + (s.costUsd ?? 0), 0);
      out.push({
        id: t.id, benchmarkRunId: t.benchmarkRunId, factoryUid: t.factoryUid, configuration: t.configuration, task: t.task, taskTitle: t.taskTitle,
        repetitionIndex: t.repetitionIndex, runId: t.runId, taskId: t.taskId, state: t.state, error: t.error, attempts: t.attempts ?? [], scoring, agentRuns: runs.length,
        wallTimeS: t.wallTimeS, inputTokens: runs.reduce((a, r) => a + r.inputTokens, 0), outputTokens: runs.reduce((a, r) => a + r.outputTokens, 0),
        spend: { executionUsd, judgingUsd, combinedUsd: executionUsd + judgingUsd }, diff: t.diff,
      });
    }
    return out;
  }

  async detail(uid: string, id: string): Promise<BenchmarkRunDetail> {
    const b = await this.bench(uid, id);
    const [run, trials] = [await this.runView(b), await this.trialViews(b)];
    return { run, trials, results: computeResults(run, trials, b.incompleteReason) };
  }

  /** The next finished benchmark run waiting for its written summary, claimed for writing. */
  async claimNarrative(): Promise<JudgeJob | undefined> {
    const b = (await this.e.store.benchmarks.list({ state: 'COMPLETED' }, { desc: true, limit: 50 })).find((x) => x.narrative?.state === 'PENDING');
    if (!b) return undefined;
    await this.e.store.benchmarks.update(b.id, { narrative: { state: 'RUNNING' } });
    const { results } = await this.detail(b.factoryUid, b.id);
    const harness = this.e.cfg.harness.force ?? harnessForCustom(this.e.cfg, b.correctnessModel) ?? resolveHarness(this.e.cfg, 'oz');
    return {
      kind: 'judge', scoreId: `narrative:${b.id}`, harness, model: b.correctnessModel.replace(/^custom:/, ''), labels: ['summary'],
      inference: harness === 'native' ? resolveInference(this.e.cfg, b.correctnessModel, (n) => this.e.secrets.get(n)) : undefined,
      system:
        'You write the summary of a benchmark that compared configurations of one software agent on the same tasks. Write four to six plain sentences for the engineer deciding which configuration to use: ' +
        'which configuration did best on quality and by how much, what the cheaper or faster ones give up, anything the numbers do not support (few trials, failed or blocked trials, close results), and what you would do next. ' +
        'Use only the numbers given. Respond with a single JSON object {"label": "summary", "reasoning": "<the summary>"} and nothing else.',
      prompt: `## Benchmark\nSuite: ${b.suiteName}. Agent: ${b.agent}. Tasks: ${b.tasks.map((t) => t.title).join('; ')}. Repetitions: ${b.repetitionCount}.\n\n## Results\n\`\`\`json\n${JSON.stringify(results, null, 1).slice(0, 30_000)}\n\`\`\`\n\nReturn the JSON object now.`,
    };
  }
  async finishNarrative(id: string, r: JudgeResult): Promise<void> {
    const b = await this.e.store.benchmarks.get(id);
    if (!b) return;
    await this.e.store.benchmarks.update(id, { narrative: r.ok && r.reasoning?.trim() ? { state: 'DONE', text: r.reasoning.trim() } : { state: 'ERROR' } });
    this.e.emit({ type: 'benchmark', factoryUid: b.factoryUid, benchmarkRunId: id });
  }

  // ================================================================ self-improvement

  private async failures(uid: string) {
    const def = this.e.def(uid);
    const enabled = def.scorers.filter((s) => s.doc.selfImprovement).map((s) => s.name);
    const byAgent = new Map<string, { score: ScoreRecord; run: RunRecord }[]>();
    for (const score of await this.e.store.scores.list({ factoryUid: uid, state: 'DONE' })) {
      if (score.passed !== false || score.benchmarkRunId || score.reviewedBy || !enabled.includes(score.scorer)) continue;
      const run = await this.e.store.runs.get(score.runId);
      if (!run || run.agentName === SELF_IMPROVEMENT_AGENT) continue;
      byAgent.set(run.agentName, [...(byAgent.get(run.agentName) ?? []), { score, run }]);
    }
    return { def, enabled, byAgent, threshold: def.factory.selfImprovement?.failedRunThreshold ?? DEFAULT_FAILURE_THRESHOLD };
  }

  async status(uid: string): Promise<SelfImprovementStatus> {
    const { enabled, byAgent, threshold } = await this.failures(uid);
    const runs = await this.e.store.improvements.list({ factoryUid: uid }, { desc: true, limit: 50 });
    return {
      threshold, maxAgeDays: MAX_FAILURE_AGE_DAYS, enabledScorers: enabled,
      agents: [...byAgent].map(([agent, list]) => {
        const distinct = new Set(list.map((f) => f.run.id)).size;
        const oldest = list.map((f) => f.score.createdAt).sort()[0];
        return { agent, unreviewedFailures: distinct, oldestFailureAt: oldest, due: isDue(distinct, oldest, threshold), scorers: [...new Set(list.map((f) => f.score.scorer))] };
      }),
      runs: await Promise.all(runs.map(async (r) => ({
        ...r,
        task: await this.e.store.tasks.get(r.taskId),
        proposals: (await this.e.store.attention.list({ taskId: r.taskId })).filter((a) => a.kind === 'DEFINITION_REVIEW'),
        artifacts: await this.e.store.artifacts.list({ taskId: r.taskId }),
      }))),
    };
  }

  /**
   * Starts one investigation per agent. A scheduled check only takes agents that are due; a
   * manual one takes any agent with at least one unreviewed failure.
   */
  start(uid: string, trigger: 'scheduled' | 'manual'): Promise<SelfImprovementRun[]> {
    return this.e.lock(async () => {
      const { def, byAgent, threshold } = await this.failures(uid);
      const started: SelfImprovementRun[] = [];
      for (const [agent, all] of byAgent) {
        const distinct = new Set(all.map((f) => f.run.id)).size;
        if (trigger === 'scheduled' && !isDue(distinct, all.map((f) => f.score.createdAt).sort()[0], threshold)) continue;
        // One run triages at most `threshold` failing runs.
        const runIds = [...new Set(all.map((f) => f.run.id))].slice(0, Math.min(threshold, 50));
        const list = all.filter((f) => runIds.includes(f.run.id));
        const scorers = [...new Set(list.map((f) => f.score.scorer))];
        const { run, task } = await this.e._dispatch(uid, {
          agent: SELF_IMPROVEMENT_AGENT, title: `Self-improvement: ${agent} (${runIds.length} failing run${runIds.length > 1 ? 's' : ''})`,
          prompt: brief(def, agent, list), threadText: `${runIds.length} run${runIds.length > 1 ? 's' : ''} of the ${agent} agent failed ${scorers.join(', ')}; investigating.`,
          source: { kind: 'automation', provider: 'self_improvement', event: trigger },
        });
        for (const f of list) await this.e.store.scores.update(f.score.id, { reviewedBy: task.id });
        started.push(await this.e.store.improvements.insert({
          id: newId('si'), factoryUid: uid, agent, trigger, taskId: task.id, runId: run.id, scoreIds: list.map((f) => f.score.id), failingRunIds: runIds, scorers, createdAt: now(),
        }));
      }
      if (started.length) this.e.emit({ type: 'self_improvement', factoryUid: uid });
      return started;
    });
  }

  /** The scheduled check, throttled to once a minute. */
  async tick() {
    if (Date.now() - this.lastTick < 60_000) return;
    this.lastTick = Date.now();
    for (const f of this.e.listFactories()) if (f.definition?.scorers.some((s) => s.doc.selfImprovement)) await this.start(f.uid, 'scheduled').catch(() => undefined);
  }
}

// ---------------------------------------------------------------- pure helpers

export const publicScore = (s: ScoreRecord) => {
  const { spec: _spec, ...rest } = s;
  return rest;
};

const isDue = (count: number, oldest: string | undefined, threshold: number) =>
  count >= threshold || (!!oldest && Date.now() - Date.parse(oldest) >= MAX_FAILURE_AGE_DAYS * 86_400_000);

function correctnessSpec(task: BenchmarkRecord['tasks'][number], model: string): ScorerSpec {
  return {
    name: CORRECTNESS_SCORER, kind: 'benchmark_task_correctness', model, passingScore: 1, includeDescendants: true,
    labels: [
      { value: 'correct', score: 1, description: 'Every success criterion is met by what the trial produced.' },
      { value: 'incorrect', score: 0, description: 'At least one success criterion is not met, or there is no evidence that it is.' },
    ],
    rubric: `Decide whether this benchmark trial did what its task required. The success criteria are the authoritative requirements; the task prompt is context only. Judge what was actually produced (the changes and the transcript), not what the agent says it did.\n\n### Success criteria\n${task.successCriteria}\n\n### Task prompt (context)\n${task.prompt}`,
  };
}

function brief(def: Definition, agent: string, failures: { score: ScoreRecord; run: RunRecord }[]): string {
  const clip = (s: string | undefined, n: number) => ((s ?? '').length > n ? `${s!.slice(0, n)}…` : s ?? '');
  const rubrics = [...new Set(failures.map((f) => f.score.scorer))].map((name) => {
    const s = def.scorers.find((x) => x.name === name);
    return `### ${name}\n${s?.rubric ?? '(scorer no longer defined)'}`;
  });
  const runs = new Map<string, { run: RunRecord; scores: ScoreRecord[] }>();
  for (const f of failures) runs.set(f.run.id, { run: f.run, scores: [...(runs.get(f.run.id)?.scores ?? []), f.score] });
  const target = agentFor(def, agent);
  return [
    '# Self-improvement request',
    `Agent under review: \`${agent}\`${target ? ` (instructions: \`./factory-definition/${target.file}\`)` : ''}`,
    `${runs.size} of its recent runs were scored as failing. Find the common cause and propose one fix, following your procedure.`,
    '## Scorer rubrics', ...rubrics,
    '## Failing runs',
    ...[...runs.values()].map(({ run, scores }) => [
      `### Run ${run.id}`,
      `Request: ${clip(run.prompt, 700)}`,
      `Final report: ${clip(run.result || run.error, 700) || '(none)'}`,
      ...scores.map((s) => `Scorer "${s.scorer}" → ${s.label}: ${clip(s.reasoning, 600)}`),
    ].join('\n')),
  ].join('\n\n');
}

function progress(trials: { state: string }[], plannedTotal: number): BenchmarkProgress {
  const n = (s: string) => trials.filter((t) => t.state === s).length;
  const p = { plannedTotal, pending: n('PENDING'), running: n('RUNNING'), succeeded: n('SUCCEEDED'), blocked: n('BLOCKED'), failed: n('FAILED'), cancelled: n('CANCELLED') };
  return { ...p, completed: p.succeeded + p.blocked + p.failed + p.cancelled };
}

export function computeResults(run: BenchmarkRun, trials: BenchmarkTrial[], incompleteReason?: string): BenchmarkResults {
  const scorers = run.scorers.map((s) => s.name);
  const cells: BenchmarkResults['cells'] = [];
  const configurations = run.configurations.map((c) => {
    const mine = trials.filter((t) => t.configuration === c.name);
    const succeeded = mine.filter((t) => t.state === 'SUCCEEDED');
    const perScorer: BenchmarkResults['configurations'][number]['scorers'] = {};
    for (const scorer of scorers) {
      const cellMeans: number[] = [];
      const labels: Record<string, number> = Object.fromEntries((run.scorers.find((s) => s.name === scorer)?.labels ?? []).map((l) => [l, 0]));
      let pass = 0;
      let fail = 0;
      for (const task of run.tasks) {
        const scored = mine.filter((t) => t.task === task.slug).flatMap((t) => t.scoring.filter((s) => s.scorer === scorer && s.state === 'scored'));
        const m = mean(scored.map((s) => s.score ?? 0));
        const p = scored.filter((s) => s.outcome === 'pass').length;
        cells.push({ task: task.slug, configuration: c.name, scorer, mean: m, pass: p, fail: scored.length - p });
        if (m !== null) cellMeans.push(m);
        pass += p;
        fail += scored.length - p;
        for (const s of scored) if (s.label) labels[s.label] = (labels[s.label] ?? 0) + 1;
      }
      // A scorer's mean is the unweighted mean of its task cells, so repetitions don't outweigh tasks.
      perScorer[scorer] = { mean: mean(cellMeans), pass, fail, passRate: pass + fail ? pass / (pass + fail) : null, scored: pass + fail, labels };
    }
    const means = Object.values(perScorer).flatMap((s) => (s.mean === null ? [] : [s.mean]));
    return {
      configuration: c.name, execution: progress(mine, run.tasks.length * run.repetitionCount), scorers: perScorer, overallMean: mean(means),
      costUsd: mine.reduce((a, t) => a + t.spend.executionUsd, 0),
      // Averages cover succeeded trials only, as failed and cancelled ones would skew them.
      avgCostUsdPerTrial: mean(succeeded.map((t) => t.spend.executionUsd)), avgWallTimeS: mean(succeeded.flatMap((t) => (t.wallTimeS === undefined ? [] : [t.wallTimeS]))),
      avgInputTokens: mean(succeeded.map((t) => t.inputTokens)), avgOutputTokens: mean(succeeded.map((t) => t.outputTokens)), avgAgentRuns: mean(succeeded.map((t) => t.agentRuns)),
    };
  });

  const recommendations: BenchmarkResults['recommendations'] = [];
  const comparable = configurations.filter((c) => c.overallMean !== null);
  if (comparable.length >= 2) {
    const pct = (x: number) => `${Math.round(x * 100)}%`;
    const byQuality = [...comparable].sort((a, b) => b.overallMean! - a.overallMean!);
    if (byQuality[0].overallMean! > byQuality[1].overallMean!)
      recommendations.push({ kind: 'overall', configuration: byQuality[0].configuration, reason: `Highest overall quality: ${pct(byQuality[0].overallMean!)} against ${pct(byQuality[1].overallMean!)} for ${byQuality[1].configuration}.` });
    const costed = comparable.filter((c) => c.avgCostUsdPerTrial !== null && c.avgCostUsdPerTrial > 0);
    if (costed.length >= 2) {
      const byCost = [...costed].sort((a, b) => a.avgCostUsdPerTrial! - b.avgCostUsdPerTrial!);
      if (byCost[0].avgCostUsdPerTrial! < byCost[1].avgCostUsdPerTrial!)
        recommendations.push({ kind: 'lowest_cost', configuration: byCost[0].configuration, reason: `Lowest cost: $${byCost[0].avgCostUsdPerTrial!.toFixed(2)} per trial on average.` });
      // "Most efficient" is not defined in the public documentation; here it is quality per dollar.
      const byValue = [...costed].sort((a, b) => b.overallMean! / b.avgCostUsdPerTrial! - a.overallMean! / a.avgCostUsdPerTrial!);
      if (byValue[0].overallMean! > 0 && byValue[0].overallMean! / byValue[0].avgCostUsdPerTrial! > byValue[1].overallMean! / byValue[1].avgCostUsdPerTrial!)
        recommendations.push({ kind: 'most_efficient', configuration: byValue[0].configuration, reason: `Most quality per dollar: ${pct(byValue[0].overallMean!)} at $${byValue[0].avgCostUsdPerTrial!.toFixed(2)} per trial.` });
    }
  }

  const executionUsd = trials.reduce((a, t) => a + t.spend.executionUsd, 0);
  const judgingUsd = trials.reduce((a, t) => a + t.spend.judgingUsd, 0);
  return {
    provisional: !RUN_DONE.includes(run.state), incompleteReason, configurations, cells, recommendations,
    spend: { executionUsd, judgingUsd, combinedUsd: executionUsd + judgingUsd },
    elapsedS: run.startedAt ? (Date.parse(run.completedAt ?? now()) - Date.parse(run.startedAt)) / 1000 : undefined,
  };
}
