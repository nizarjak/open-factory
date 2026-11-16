/**
 * The control plane. Owns factories, work items, runs and the human gates between them.
 * It never executes agents: workers claim tasks from it and report back (see task.ts).
 *
 * Concurrency: every mutating public method runs under one in-process lock, and methods
 * prefixed with `_` assume the lock is held. Running several control-plane replicas needs
 * these sections turned into database transactions.
 */
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { type Config, resolveHarness, resolveModel, resolveSecret } from '../config.js';
import { nextFire } from '../definition/cron.js';
import {
  type Definition, type LoadedAgent, type LoadedAutomation, SELF_IMPROVEMENT_AGENT,
  foremanOf, loadDefinition, readDefinitionDir, resolveExecution, spawnableAgents,
} from '../definition/load.js';
import { agentFor } from './agents.js';
import { type FactoryEvent, matchTrigger } from './automations.js';
import { unifiedDiff } from './diff.js';
import { Improve, publicScore } from './improve.js';
import { buildSystemPrompt, eventPrompt, judgePrompt, renderTranscript, workItemBranch } from './prompts.js';
import { type RunRecord, type ScoreRecord, type Store, newId, now } from './store.js';
import type { CleanupTask, JudgeResult, JudgeTask, Task, TurnResult, TurnTask, WorkerApi } from './task.js';
import { toolsFor } from './tools.js';
import type {
  AgentType, Artifact, AttentionItem, AttentionKind, AutomationFire, DefinitionFile, Diagnostic, FactoryView, HomeRow, LiveEvent,
  NewRunEvent, ResolveAttentionRequest, Run, Source, Stage, ThreadMessage, WebhookDelivery, WorkItem,
} from './types.js';
import { verifyWebhook } from './webhooks.js';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}
const notFound = (what: string) => new ApiError(404, 'resource_not_found', `${what} not found`);

export interface LoadedFactory {
  uid: string;
  path: string;
  /** The last valid definition; undefined if the files have never validated. */
  definition?: Definition;
  valid: boolean;
  diagnostics: Diagnostic[];
  loadedAt: string;
}

export const KNOWN_HARNESSES = ['claude', 'mock'];
const GATING: AttentionKind[] = ['QUESTION', 'SPEC_REVIEW', 'PR_REVIEW', 'DEFINITION_REVIEW'];
const ACTIVE = ['QUEUED', 'INPROGRESS', 'WAITING'] as const;
const TERMINAL_STAGES: Stage[] = ['COMPLETE', 'CANCELLED'];
const STAGE_FOR_AGENT: Partial<Record<AgentType, Stage>> = { TRIAGE: 'TRIAGE', SPEC: 'SPEC', IMPLEMENT: 'IMPLEMENT', REVIEW: 'REVIEW', VERIFY: 'REVIEW' };

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'factory';
const titleOf = (prompt: string) => {
  const line = prompt.trim().split('\n')[0].trim();
  return line.length > 80 ? `${line.slice(0, 77)}…` : line || 'Untitled request';
};
export const publicRun = (r: RunRecord): Run => {
  const { token: _t, automation: _a, pins: _p, refs: _r, trialId: _i, ...rest } = r;
  return rest;
};

export interface DispatchRequest {
  prompt: string;
  title?: string;
  ticketRef?: string;
  ticketUrl?: string;
  agent?: string;
  source: Source;
  automation?: string;
  /** Shown in the thread instead of the full prompt (used for automation events). */
  threadText?: string;
}

export class Engine implements WorkerApi {
  readonly live = new EventEmitter();
  readonly workers = new Map<string, { lastSeenAt: string; active: number }>();
  private factories = new Map<string, LoadedFactory>();
  private queue: Promise<unknown> = Promise.resolve();
  /** Scorers, benchmarks and self-improvement. */
  readonly improve = new Improve(this);
  /** Workspaces waiting to be removed by a worker. */
  readonly cleanups: CleanupTask[] = [];

  constructor(readonly store: Store, readonly cfg: Config) {
    this.live.setMaxListeners(0);
  }

  lock<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => undefined);
    return p;
  }
  emit(e: LiveEvent) {
    this.live.emit('live', e);
  }

  // ================================================================ factories

  /** Loads or reloads a definition root. An invalid definition keeps the last valid one active. */
  loadFactory(dir: string): LoadedFactory {
    const abs = path.resolve(dir);
    let files: DefinitionFile[] = [];
    let diagnostics: Diagnostic[];
    let definition: Definition | undefined;
    try {
      files = readDefinitionDir(abs);
      ({ definition, diagnostics } = loadDefinition(files));
    } catch (e) {
      diagnostics = [{ severity: 'error', file: 'factory.yaml', message: `cannot read ${abs}: ${(e as Error).message}` }];
    }
    const existing = [...this.factories.values()].find((f) => f.path === abs);
    let loaded: LoadedFactory;
    if (!definition) {
      loaded = existing
        ? { ...existing, valid: false, diagnostics, loadedAt: now() }
        : { uid: slug(path.basename(abs)), path: abs, valid: false, diagnostics, loadedAt: now() };
    } else {
      const uid = slug(definition.factory.name);
      const clash = this.factories.get(uid);
      if (clash && clash.path !== abs) throw new ApiError(409, 'conflict', `two definitions are named "${definition.factory.name}" (${clash.path} and ${abs})`);
      loaded = { uid, path: abs, definition, valid: true, diagnostics, loadedAt: now() };
    }
    if (existing && existing.uid !== loaded.uid) this.factories.delete(existing.uid);
    this.factories.set(loaded.uid, loaded);
    this.emit({ type: 'factory', uid: loaded.uid });
    return loaded;
  }

  listFactories(search?: string): LoadedFactory[] {
    const q = search?.toLowerCase();
    return [...this.factories.values()].filter((f) => !q || f.uid.includes(q) || f.definition?.factory.name.toLowerCase().includes(q) || f.definition?.factory.alias?.toLowerCase().includes(q));
  }
  factory(uid: string): LoadedFactory {
    const f = this.factories.get(uid);
    if (!f) throw notFound(`factory "${uid}"`);
    return f;
  }
  def(uid: string): Definition {
    const f = this.factory(uid);
    if (!f.definition) throw new ApiError(409, 'invalid_definition', `factory "${uid}" has no valid definition; fix the errors in ${f.path}`, f.diagnostics);
    return f.definition;
  }

  listFiles(uid: string): DefinitionFile[] {
    return readDefinitionDir(this.factory(uid).path);
  }

  /** Validates the definition with the given edits applied and writes them only if it is valid. */
  saveFiles(uid: string, changed: DefinitionFile[], deleted: string[] = []): LoadedFactory {
    const f = this.factory(uid);
    const safe = (p: string) => {
      const abs = path.resolve(f.path, p);
      if (!abs.startsWith(f.path + path.sep) || p.split('/').some((s) => s.startsWith('.'))) throw new ApiError(400, 'invalid_request', `invalid path "${p}"`);
      return abs;
    };
    const merged = new Map(readDefinitionDir(f.path).map((x) => [x.path, x.content]));
    for (const d of deleted) { safe(d); merged.delete(d); }
    for (const c of changed) { safe(c.path); merged.set(c.path, c.content); }
    const res = loadDefinition([...merged].map(([p, content]) => ({ path: p, content })));
    if (!res.definition) throw new ApiError(422, 'invalid_definition', 'the definition did not validate; nothing was saved', res.diagnostics);
    for (const d of deleted) fs.rmSync(safe(d), { force: true });
    for (const c of changed) {
      fs.mkdirSync(path.dirname(safe(c.path)), { recursive: true });
      fs.writeFileSync(safe(c.path), c.content);
    }
    return this.loadFactory(f.path);
  }

  factoryView(f: LoadedFactory): FactoryView {
    const d = f.definition;
    const base = { uid: f.uid, path: f.path, valid: f.valid, loadedAt: f.loadedAt, diagnostics: f.diagnostics };
    const noAgent = { model: 'auto', resolvedModel: this.cfg.harness.defaultModel, resolvedHarness: resolveHarness(this.cfg, 'oz'), guidance: '' };
    if (!d) return { ...base, name: f.uid, repositories: [], agents: [], automations: [], runners: [], scorers: [], webhooks: [], benchmarks: [], selfImprovementAgent: noAgent, skills: [], integrations: [] };
    const si = agentFor(d, SELF_IMPROVEMENT_AGENT)!;
    const siExec = resolveExecution(d, si);
    const foreman = foremanOf(d);
    const order = (a: LoadedAgent) => (a.agentType === 'FOREMAN' ? 0 : 1);
    return {
      ...base,
      name: d.factory.name,
      alias: d.factory.alias,
      description: d.factory.description,
      repositories: d.factory.repositories.map((r) => {
        const src = this.cfg.repositories[`${r.owner}/${r.name}`] ?? {};
        return { owner: r.owner, name: r.name, codeForge: r.codeForge ?? 'GITHUB', localPath: src.path, url: src.url ?? (src.path ? undefined : `https://github.com/${r.owner}/${r.name}.git`) };
      }),
      agents: [...d.agents].sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name)).map((a) => {
        const ex = resolveExecution(d, a);
        const m = resolveModel(this.cfg, ex.model, ex.effort);
        return {
          name: a.name, agentType: a.agentType, description: a.doc.description, harness: ex.harness, model: ex.model,
          resolvedHarness: resolveHarness(this.cfg, ex.harness), resolvedModel: m.model, effort: m.effort, runner: ex.runner,
          secrets: ex.secrets, mcpServers: Object.keys(ex.mcpServers), skills: [...d.sharedSkills, ...a.skills].map((s) => s.name),
          spawnableBy: a.doc.spawnableBy, instructions: a.instructions, file: a.file,
        };
      }),
      automations: d.automations.map((au) => ({
        name: au.name, displayName: au.doc.displayName ?? undefined, enabled: au.doc.enabled !== false, agent: au.doc.agent ?? foreman?.name ?? '',
        prompt: au.prompt, file: au.file,
        triggers: au.doc.triggers.map((t) => ({
          provider: t.provider, event: t.event, filter: t.filter ?? undefined, schedule: t.schedule,
          nextRunAt: t.schedule ? nextFire(t.schedule.cron, new Date())?.toISOString() : undefined,
        })),
      })),
      runners: d.runners.map((r) => ({
        name: r.name, description: r.doc.description, os: r.doc.platform.os ?? 'linux', arch: r.doc.platform.arch ?? 'x86_64',
        dockerImage: r.doc.platform.linux?.dockerImage, setupCommands: r.doc.setupCommands ?? [], instanceShape: r.doc.instanceShape,
      })),
      scorers: d.scorers.map((s) => ({
        name: s.name, slug: s.slug, description: s.doc.description,
        agents: (s.doc.agents ?? []).map((a) => (typeof a === 'string' ? { name: a, includeDescendants: false } : { name: a.name, includeDescendants: !!a.includeDescendants })),
        labels: s.doc.labels, passingScore: s.doc.passingScore, samplingRate: s.doc.samplingRate ?? 10, model: s.doc.model ?? '', rubric: s.rubric,
        resolvedModel: this.improve.judgeModel(d, s.doc.model), scopeMode: s.doc.scope_mode === 'task' ? ('task' as const) : ('selected_agents' as const),
        selfImprovement: !!s.doc.selfImprovement, file: s.file,
      })),
      benchmarks: d.benchmarks.map((su) => this.improve.suiteView(f.uid, su)),
      selfImprovementAgent: {
        model: si.doc.model ?? 'auto', resolvedModel: resolveModel(this.cfg, siExec.model, siExec.effort).model, resolvedHarness: resolveHarness(this.cfg, siExec.harness),
        guidance: d.selfImprovement?.guidance ?? '', file: d.selfImprovement?.file,
      },
      webhooks: d.webhooks.map((w) => ({
        name: w.name, enabled: w.doc.enabled !== false, authMode: w.doc.authMode ?? 'token', signatureScheme: w.doc.signatureScheme,
        secretName: w.doc.secretName, secretConfigured: resolveSecret(w.doc.secretName) !== undefined, deliveryIdHeader: w.doc.deliveryIdHeader,
        path: `/api/v1/webhooks/${f.uid}/${w.name}${w.doc.authMode === 'url_token' ? '/<token>' : ''}`,
      })),
      skills: [...d.sharedSkills, ...d.agents.flatMap((a) => a.skills)].map((s) => ({ name: s.name, scope: s.scope, description: s.description, file: s.file })),
      integrations: (d.factory.integrations ?? []).map((i) => i.type),
    };
  }

  // ================================================================ intake

  dispatch(uid: string, req: DispatchRequest) {
    return this.lock(() => this._dispatch(uid, req));
  }

  async _dispatch(uid: string, req: DispatchRequest): Promise<{ run: RunRecord; workItem: WorkItem }> {
    const def = this.def(uid);
    if (!req.prompt?.trim()) throw new ApiError(400, 'invalid_request', '`prompt` is required');
    const agent = req.agent ? agentFor(def, req.agent) : foremanOf(def);
    if (!agent) throw new ApiError(400, 'invalid_request', req.agent ? `agent "${req.agent}" is not defined in this factory` : 'this factory has no foreman; name an `agent`');
    const title = req.title?.trim() || titleOf(req.threadText ?? req.prompt);
    const workItemId = newId('wi');
    const run = await this._createRun({ uid, workItemId, agent, prompt: req.prompt, title, source: req.source, automation: req.automation });
    const ts = now();
    const workItem = await this.store.workItems.insert({
      id: workItemId, factoryUid: uid, title, prompt: req.prompt, stage: 'INTAKE', source: req.source,
      ticketRef: req.ticketRef ?? req.source.ref, ticketUrl: req.ticketUrl ?? req.source.url, rootRunId: run.id, createdAt: ts, updatedAt: ts,
    });
    this.emit({ type: 'work_item', workItem });
    const fromHuman = req.source.kind !== 'automation';
    await this._say(workItemId, fromHuman ? 'human' : 'system', req.source.actor ?? (fromHuman ? 'you' : `${req.source.provider}:${req.source.event}`), fromHuman ? 'message' : 'event', req.threadText ?? req.prompt);
    return { run, workItem };
  }

  async _createRun(o: {
    uid: string; workItemId: string; agent: LoadedAgent; prompt: string; title: string; source: Source;
    parentRunId?: string; metadata?: Record<string, string>; automation?: string;
    pins?: RunRecord['pins']; refs?: RunRecord['refs']; trialId?: string;
  }): Promise<RunRecord> {
    const def = this.def(o.uid);
    const automation = o.automation ? def.automations.find((a) => a.name === o.automation) : undefined;
    const ex = resolveExecution(def, o.agent, automation);
    // A benchmark configuration can pin this agent to another harness and model.
    const pin = o.pins?.[o.agent.name];
    if (pin) Object.assign(ex, { harness: pin.harness ?? ex.harness, model: pin.model, effort: pin.effort });
    const m = resolveModel(this.cfg, ex.model, ex.effort);
    const ts = now();
    const run = await this.store.runs.insert({
      id: newId('run'), factoryUid: o.uid, workItemId: o.workItemId, parentRunId: o.parentRunId, agentName: o.agent.name, agentType: o.agent.agentType,
      title: o.title, prompt: o.prompt, state: 'QUEUED', harness: resolveHarness(this.cfg, ex.harness), model: m.model, effort: m.effort,
      turns: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, metadata: o.metadata ?? {}, source: o.source, createdAt: ts, updatedAt: ts,
      token: randomBytes(24).toString('hex'), automation: o.automation, pins: o.pins, refs: o.refs, trialId: o.trialId,
    });
    await this.store.inbox.insert({ id: newId('msg'), runId: run.id, sender: '', text: o.prompt, createdAt: ts, consumed: 0 });
    this.emit({ type: 'run', run: publicRun(run) });
    return run;
  }

  /** Posts a message to the work item's human-facing thread. */
  async _say(workItemId: string, role: ThreadMessage['role'], author: string, kind: ThreadMessage['kind'], text: string, runId?: string) {
    const message = await this.store.thread.insert({ id: newId('tm'), workItemId, ts: now(), role, author, kind, text, runId });
    this.emit({ type: 'thread', message });
    return message;
  }

  /** Delivers a message to a run; an idle run is queued for another turn. */
  async _post(runId: string, sender: string, text: string): Promise<RunRecord> {
    let run = await this.store.runs.get(runId);
    if (!run) throw notFound(`run "${runId}"`);
    if (run.state === 'CANCELLED') throw new ApiError(409, 'conflict', `run ${runId} was cancelled and cannot be continued`);
    await this.store.inbox.insert({ id: newId('msg'), runId, sender, text, createdAt: now(), consumed: 0 });
    if (run.state !== 'INPROGRESS' && run.state !== 'QUEUED') {
      run = await this.store.runs.update(runId, { state: 'QUEUED', error: undefined, endedAt: undefined, updatedAt: now() });
      this.emit({ type: 'run', run: publicRun(run) });
    }
    return run;
  }

  followUp(runId: string, text: string, sender = 'human') {
    return this.lock(async () => {
      if (!text?.trim()) throw new ApiError(400, 'invalid_request', '`message` is required');
      const run = await this._post(runId, sender, text);
      if (!run.parentRunId) await this._say(run.workItemId, 'human', 'you', 'message', text);
    });
  }

  workItemMessage(workItemId: string, text: string) {
    return this.lock(async () => {
      const wi = await this.store.workItems.get(workItemId);
      if (!wi) throw notFound(`work item "${workItemId}"`);
      if (!text?.trim()) throw new ApiError(400, 'invalid_request', '`message` is required');
      await this._post(wi.rootRunId, 'human', text);
      await this._say(workItemId, 'human', 'you', 'message', text);
    });
  }

  // ================================================================ worker API

  claim(workerId: string): Promise<Task | undefined> {
    return this.lock(async () => {
      const w = this.workers.get(workerId) ?? { lastSeenAt: now(), active: 0 };
      this.workers.set(workerId, { ...w, lastSeenAt: now() });
      const cleanup = this.cleanups.shift();
      if (cleanup) return cleanup;
      for (;;) {
        const run = await this.store.claimRun(workerId);
        if (!run) break;
        try {
          const task = await this._buildTask(run);
          this.emit({ type: 'run', run: publicRun(run) });
          await this.improve.onRunSettled(run);
          return task;
        } catch (e) {
          await this._finishTurn(run.id, { ok: false, error: (e as Error).message });
        }
      }
      const score = await this.store.claimScore();
      if (score) {
        try {
          return await this._buildJudgeTask(score);
        } catch (e) {
          await this._finishJudge(score.id, { ok: false, error: (e as Error).message });
        }
      }
      return undefined;
    });
  }

  async _buildTask(run: RunRecord): Promise<TurnTask> {
    const def = this.def(run.factoryUid);
    const agent = agentFor(def, run.agentName);
    if (!agent) throw new Error(`agent "${run.agentName}" no longer exists in the factory definition`);
    if (!KNOWN_HARNESSES.includes(run.harness)) throw new Error(`harness "${run.harness}" is not available on this server (available: ${KNOWN_HARNESSES.join(', ')})`);
    const workItem = (await this.store.workItems.get(run.workItemId))!;
    const automation = run.automation ? def.automations.find((a) => a.name === run.automation) : undefined;
    const ex = resolveExecution(def, agent, automation);

    const pending = await this.store.inbox.list({ runId: run.id, consumed: 0 });
    for (const m of pending) await this.store.inbox.update(m.id, { consumed: 1 });
    const prompt = pending.map((m) => (m.sender ? `[${m.sender}]\n${m.text}` : m.text)).join('\n\n---\n\n') || 'Continue.';
    await this.appendEvents(run.id, [{ type: 'user', text: prompt }]);

    const env: Record<string, string> = {
      FACTORY_API_URL: this.cfg.publicUrl, FACTORY_RUN_ID: run.id, FACTORY_WORK_ITEM_ID: run.workItemId, FACTORY_UID: run.factoryUid, FACTORY_AGENT: run.agentName,
    };
    const missing: string[] = [];
    for (const name of ex.secrets) {
      const v = resolveSecret(name);
      if (v === undefined) missing.push(name);
      else env[name] = v;
    }
    if (missing.length) await this.appendEvents(run.id, [{ type: 'system', text: `Secrets not configured on this server: ${missing.join(', ')} (set them in the environment or as WF_SECRET_<NAME>)` }]);
    for (const [k, v] of Object.entries(run.metadata)) env[`FACTORY_METADATA_${k.toUpperCase().replace(/[.-]/g, '_')}`] = v;

    const substitute = (v: unknown): unknown =>
      typeof v === 'string' ? v.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, n) => resolveSecret(n) ?? '')
        : Array.isArray(v) ? v.map(substitute)
        : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x)])) : v;
    const mcpServers: Record<string, unknown> = {};
    for (const [name, server] of Object.entries(ex.mcpServers)) {
      if ((server as { warpId?: string }).warpId) await this.appendEvents(run.id, [{ type: 'system', text: `MCP server "${name}" references a hosted server ID, which this server cannot resolve; skipped` }]);
      else mcpServers[name] = substitute(server);
    }

    const runner = ex.runner ? def.runners.find((r) => r.name === ex.runner) : undefined;
    const skills = [...def.sharedSkills, ...agent.skills];
    return {
      kind: 'turn', runId: run.id, factoryUid: run.factoryUid, workItemId: run.workItemId, agentName: run.agentName, agentType: run.agentType,
      harness: run.harness, model: run.model, effort: run.effort, prompt, sessionId: run.sessionId,
      systemPrompt: buildSystemPrompt({
        def, agent, run, workItem, spawnable: spawnableAgents(def, agent), skills,
        tools: toolsFor(def, agent, run).map((t) => ({ name: t.name, summary: t.summary })),
      }),
      workspace: {
        repositories: def.factory.repositories.map((r) => {
          const src = this.cfg.repositories[`${r.owner}/${r.name}`] ?? {};
          return { owner: r.owner, name: r.name, path: src.path, url: src.url ?? `https://github.com/${r.owner}/${r.name}.git`, ref: run.refs?.[`${r.owner}/${r.name}`] };
        }),
        definition: this.listFiles(run.factoryUid),
        branch: workItemBranch(run.workItemId),
        setupCommands: runner?.doc.setupCommands ?? [],
        skills: skills.map((s) => ({ name: s.name, files: s.files })),
      },
      env, mcp: { url: `${this.cfg.publicUrl}/api/v1/mcp`, token: run.token }, mcpServers,
    };
  }

  async appendEvents(runId: string, events: NewRunEvent[]): Promise<{ cancel: boolean }> {
    const stored = await this.store.appendEvents(runId, events);
    for (const event of stored) this.emit({ type: 'run_event', runId, event });
    const run = await this.store.runs.get(runId);
    if (run?.workerId) {
      const w = this.workers.get(run.workerId);
      if (w) w.lastSeenAt = now();
    }
    return { cancel: !run || run.state === 'CANCELLED' };
  }

  finishTurn(runId: string, result: TurnResult): Promise<void> {
    return this.lock(() => this._finishTurn(runId, result));
  }

  async _finishTurn(runId: string, r: TurnResult): Promise<void> {
    const cur = await this.store.runs.get(runId);
    if (!cur) return;
    const usage = {
      turns: cur.turns + 1, costUsd: cur.costUsd + (r.costUsd ?? 0), inputTokens: cur.inputTokens + (r.inputTokens ?? 0),
      outputTokens: cur.outputTokens + (r.outputTokens ?? 0), sessionId: r.sessionId ?? cur.sessionId, updatedAt: now(),
    };
    if (cur.state === 'CANCELLED') {
      this.emit({ type: 'run', run: publicRun(await this.store.runs.update(runId, usage)) });
      return;
    }
    const benchmark = cur.source.kind === 'benchmark';
    if (!r.ok) {
      const error = r.error ?? 'the turn failed';
      const run = await this.store.runs.update(runId, { ...usage, state: 'FAILED', error, endedAt: now() });
      await this.appendEvents(runId, [{ type: 'error', text: error }]);
      this.emit({ type: 'run', run: publicRun(run) });
      if (run.parentRunId) await this._post(run.parentRunId, `run ${run.id} · agent "${run.agentName}" FAILED`, error).catch(() => undefined);
      else if (!benchmark) {
        await this._attention(run, 'FAILED', `The ${run.agentName} run failed`, error);
        await this._say(run.workItemId, 'system', 'factory', 'event', `The ${run.agentName} run failed: ${error}`, run.id);
      }
      await this.improve.onRunSettled(run);
      return;
    }
    const base = await this.store.runs.update(runId, { ...usage, result: r.result ?? '', error: undefined });
    if (!base.parentRunId && r.result?.trim()) await this._say(base.workItemId, 'agent', base.agentName, 'message', r.result.trim(), base.id);
    if (r.definitionChanges && !benchmark) await this._definitionChanges(base, r.definitionChanges);
    const state = await this._idleState(base);
    const run = await this.store.runs.update(runId, { state, endedAt: state === 'SUCCEEDED' ? now() : undefined });
    this.emit({ type: 'run', run: publicRun(run) });
    if (state === 'SUCCEEDED') await this._onSucceeded(run);
    await this.improve.onRunSettled(run);
  }

  /**
   * An agent edited the factory's own definition in its workspace. A valid change becomes a
   * proposal a person must approve before it is applied; an invalid one goes back to the agent.
   */
  async _definitionChanges(run: RunRecord, ch: NonNullable<TurnResult['definitionChanges']>) {
    const f = this.factory(run.factoryUid);
    const current = new Map(this.listFiles(f.uid).map((x) => [x.path, x.content]));
    const files = ch.files.filter((x) => current.get(x.path) !== x.content);
    const deleted = ch.deleted.filter((p) => current.has(p));
    if (!files.length && !deleted.length) return;

    const merged = new Map(current);
    for (const d of deleted) merged.delete(d);
    for (const x of files) merged.set(x.path, x.content);
    const check = loadDefinition([...merged].map(([p, content]) => ({ path: p, content })));
    if (!check.definition) {
      const errors = check.diagnostics.filter((d) => d.severity === 'error').map((d) => `- ${d.file}${d.path ? ` (${d.path})` : ''}: ${d.message}`);
      await this._post(run.id, 'factory', `Your changes under ./factory-definition do not validate, so they were not submitted for review:\n${errors.join('\n')}\nFix them, or revert the files if you did not mean to change the definition.`);
      return;
    }
    const wi = (await this.store.workItems.get(run.workItemId))!;
    const root = (await this.store.runs.get(wi.rootRunId)) ?? run;
    for (const old of (await this.store.attention.list({ workItemId: wi.id, status: 'OPEN' })).filter((a) => a.kind === 'DEFINITION_REVIEW')) {
      this.emit({ type: 'attention', item: await this.store.attention.update(old.id, { status: 'RESOLVED', resolvedAt: now(), resolution: { action: 'dismiss', by: 'factory' } }) });
    }
    const diff = [...files.map((x) => unifiedDiff(x.path, current.get(x.path), x.content)), ...deleted.map((p) => unifiedDiff(p, current.get(p), undefined))].join('\n');
    const summary = run.result?.trim() || `The ${run.agentName} agent proposes a change to the factory definition.`;
    await this._attention(root, 'DEFINITION_REVIEW', `Definition change: ${wi.title}`, summary, { proposal: { summary, files, deleted, diff } });
    await this._say(wi.id, 'agent', run.agentName, 'question', `I am proposing a change to the factory definition (${[...files.map((x) => x.path), ...deleted].join(', ')}). It needs your review before it takes effect.`, run.id);
  }

  async _idleState(run: RunRecord): Promise<'QUEUED' | 'WAITING' | 'SUCCEEDED'> {
    if ((await this.store.inbox.list({ runId: run.id, consumed: 0 })).length) return 'QUEUED';
    const gates = (await this.store.attention.list({ runId: run.id, status: 'OPEN' })).filter((a) => GATING.includes(a.kind));
    const kids = await this.store.runs.list({ parentRunId: run.id, state: [...ACTIVE] });
    return gates.length || kids.length ? 'WAITING' : 'SUCCEEDED';
  }

  /** A WAITING run with nothing left to wait for is done. */
  async _settle(runId: string) {
    const run = await this.store.runs.get(runId);
    if (!run || run.state !== 'WAITING') return;
    const state = await this._idleState(run);
    if (state === 'WAITING') return;
    const next = await this.store.runs.update(runId, { state, endedAt: state === 'SUCCEEDED' ? now() : undefined, updatedAt: now() });
    this.emit({ type: 'run', run: publicRun(next) });
    if (state === 'SUCCEEDED') await this._onSucceeded(next);
    await this.improve.onRunSettled(next);
  }

  async _onSucceeded(run: RunRecord) {
    if (run.parentRunId) {
      await this._post(run.parentRunId, `run ${run.id} · agent "${run.agentName}" finished`, run.result?.trim() || '(the agent returned no report)').catch(() => undefined);
    } else if (run.source.kind !== 'benchmark') {
      // The root agent stopped mid-pipeline without handing off or asking anything: flag it.
      const wi = await this.store.workItems.get(run.workItemId);
      const open = await this.store.attention.list({ workItemId: run.workItemId, status: 'OPEN' });
      if (wi && ['TRIAGE', 'SPEC', 'IMPLEMENT', 'REVIEW'].includes(wi.stage) && open.length === 0)
        await this._attention(run, 'BLOCKED', `Work stopped during ${wi.stage.toLowerCase()}`, 'The run ended without handing off, asking a question, or completing the work item. Send a follow-up to continue, or mark this resolved.');
    }
    await this.improve.autoScore(run);
  }

  cancelRun(runId: string) {
    return this.lock(async () => {
      const run = await this.store.runs.get(runId);
      if (!run) throw notFound(`run "${runId}"`);
      await this._cancel(run, true);
      return publicRun((await this.store.runs.get(runId))!);
    });
  }

  async _cancel(run: RunRecord, notifyParent: boolean) {
    if (!(ACTIVE as readonly string[]).includes(run.state)) return;
    const next = await this.store.runs.update(run.id, { state: 'CANCELLED', endedAt: now(), updatedAt: now() });
    await this.appendEvents(run.id, [{ type: 'status', text: 'Run cancelled' }]);
    this.emit({ type: 'run', run: publicRun(next) });
    for (const child of await this.store.runs.list({ parentRunId: run.id, state: [...ACTIVE] })) await this._cancel(child, false);
    if (notifyParent && run.parentRunId) await this._post(run.parentRunId, `run ${run.id} · agent "${run.agentName}" was cancelled`, 'A person stopped this run.').catch(() => undefined);
    await this.improve.onRunSettled(next);
  }

  cancelWorkItem(workItemId: string) {
    return this.lock(async () => {
      const wi = await this.store.workItems.get(workItemId);
      if (!wi) throw notFound(`work item "${workItemId}"`);
      for (const run of await this.store.runs.list({ workItemId, state: [...ACTIVE] })) await this._cancel(run, false);
      return this._setStage(wi, 'CANCELLED');
    });
  }

  /** Re-queues work that was in flight when the previous process stopped. */
  async recover() {
    for (const run of await this.store.runs.list({ state: 'INPROGRESS' })) {
      await this.store.inbox.insert({ id: newId('msg'), runId: run.id, sender: 'system', text: 'The previous turn was interrupted by a server restart. Check the state of your work and continue.', createdAt: now(), consumed: 0 });
      await this.store.runs.update(run.id, { state: 'QUEUED', updatedAt: now() });
    }
    for (const s of await this.store.scores.list({ state: 'RUNNING' })) await this.store.scores.update(s.id, { state: 'PENDING' });
  }

  // ================================================================ work items, attention, artifacts

  async _setStage(wi: WorkItem, stage: Stage): Promise<WorkItem> {
    if (wi.stage === stage) return wi;
    const terminal = TERMINAL_STAGES.includes(stage);
    const next = await this.store.workItems.update(wi.id, { stage, updatedAt: now(), completedAt: terminal ? now() : undefined });
    this.emit({ type: 'work_item', workItem: next });
    if (terminal) {
      for (const item of await this.store.attention.list({ workItemId: wi.id, status: 'OPEN' })) {
        const closed = await this.store.attention.update(item.id, { status: 'RESOLVED', resolvedAt: now(), resolution: { action: 'dismiss', by: 'factory' } });
        this.emit({ type: 'attention', item: closed });
      }
    }
    if (wi.source.provider !== 'factory' && wi.source.kind !== 'benchmark' && stage !== 'INTAKE' && stage !== 'HANDOFF') {
      await this._handleEvent(wi.factoryUid, {
        provider: 'factory', event: 'work_item_stage_changed', attrs: { stages: stage },
        summary: `Work item ${wi.id} "${wi.title}" moved to ${stage}`, payload: { work_item_id: wi.id, title: wi.title, stage, previous_stage: wi.stage },
      });
    }
    return next;
  }

  async _attention(run: RunRecord, kind: AttentionKind, title: string, body: string, extra: Partial<AttentionItem> = {}) {
    const item = await this.store.attention.insert({
      id: newId('att'), factoryUid: run.factoryUid, workItemId: run.workItemId, runId: run.id, kind, title, body, status: 'OPEN', createdAt: now(), ...extra,
    });
    this.emit({ type: 'attention', item });
    return item;
  }

  async _artifact(run: RunRecord, a: Pick<Artifact, 'kind' | 'title'> & Partial<Artifact>): Promise<Artifact> {
    const existing = (await this.store.artifacts.list({ workItemId: run.workItemId })).find(
      (x) => x.kind === a.kind && ((a.url && x.url === a.url) || (!a.url && a.repo && x.repo === a.repo && x.branch === a.branch && x.path === a.path)),
    );
    const artifact = existing
      ? await this.store.artifacts.update(existing.id, { ...a, id: existing.id })
      : await this.store.artifacts.insert({ id: newId('art'), factoryUid: run.factoryUid, workItemId: run.workItemId, runId: run.id, state: 'OPEN', createdAt: now(), ...a });
    this.emit({ type: 'artifact', artifact });
    return artifact;
  }

  resolveAttention(id: string, req: ResolveAttentionRequest): Promise<AttentionItem> {
    return this.lock(async () => {
      const item = await this.store.attention.get(id);
      if (!item) throw notFound(`attention item "${id}"`);
      if (item.status === 'RESOLVED') return item;
      const msg = req.message?.trim();
      const allowed: Record<AttentionKind, string[]> = {
        QUESTION: ['answer', 'dismiss'], SPEC_REVIEW: ['approve', 'request_changes', 'dismiss'],
        PR_REVIEW: ['merged', 'request_changes', 'closed', 'dismiss'], DEFINITION_REVIEW: ['approve', 'request_changes', 'dismiss'], BLOCKED: ['dismiss'], FAILED: ['dismiss'],
      };
      if (!allowed[item.kind].includes(req.action)) throw new ApiError(400, 'invalid_request', `action "${req.action}" does not apply to a ${item.kind} item`);
      if ((req.action === 'answer' || req.action === 'request_changes') && !msg) throw new ApiError(400, 'invalid_request', '`message` is required for this action');

      let reply: string | undefined;
      if (req.action === 'answer') reply = `Answer to "${item.title}":\n${msg}`;
      else if (req.action === 'approve' && item.kind === 'DEFINITION_REVIEW') {
        // Validates against the definition as it is now; a 422 leaves the item open.
        this.saveFiles(item.factoryUid, item.proposal?.files ?? [], item.proposal?.deleted ?? []);
        reply = `The definition change was approved and applied.${msg ? `\nNote from the approver: ${msg}` : ''}`;
      } else if (req.action === 'approve') reply = `The spec is approved. Proceed with implementation.${msg ? `\nNote from the approver: ${msg}` : ''}`;
      else if (req.action === 'request_changes')
        reply = `${item.kind === 'SPEC_REVIEW' ? 'Changes requested on the spec' : item.kind === 'DEFINITION_REVIEW' ? 'Changes requested on the definition change' : 'Changes requested on the delivered change'}:\n${msg}`;
      else if (req.action === 'merged') reply = `A person confirmed the change was merged.${msg ? ` ${msg}` : ''} Close out the work item.`;
      else if (req.action === 'closed') reply = `A person closed the change without merging.${msg ? ` Reason: ${msg}` : ''} Close out the work item.`;

      if (req.action === 'merged' || req.action === 'closed') {
        for (const aid of item.artifactIds ?? []) {
          const a = await this.store.artifacts.get(aid);
          if (a && a.state === 'OPEN' && a.kind !== 'SPEC') {
            const next = await this.store.artifacts.update(aid, req.action === 'merged' ? { state: 'MERGED', mergedAt: now() } : { state: 'CLOSED' });
            this.emit({ type: 'artifact', artifact: next });
          }
        }
      }
      const resolved = await this.store.attention.update(id, { status: 'RESOLVED', resolvedAt: now(), resolution: { action: req.action, message: msg, by: 'you' } });
      this.emit({ type: 'attention', item: resolved });
      if (reply) {
        await this._say(item.workItemId, 'human', 'you', 'message', req.action === 'answer' ? msg! : reply);
        const run = await this.store.runs.get(item.runId);
        if (run && run.state !== 'CANCELLED') await this._post(item.runId, 'human', reply);
      } else {
        await this._settle(item.runId);
      }
      return resolved;
    });
  }

  async markAttention(id: string, patch: 'read' | 'reopen'): Promise<AttentionItem> {
    const item = await this.store.attention.get(id);
    if (!item) throw notFound(`attention item "${id}"`);
    const next = await this.store.attention.update(id, patch === 'read' ? { readAt: item.readAt ?? now() } : { status: 'OPEN', resolvedAt: undefined, resolution: undefined });
    this.emit({ type: 'attention', item: next });
    return next;
  }

  async home(q: { status?: string; factory?: string; q?: string }): Promise<{ rows: HomeRow[]; counts: Record<string, number> }> {
    const items = await this.store.workItems.list(q.factory ? { factoryUid: q.factory } : {}, { desc: true, limit: 500 });
    const counts: Record<string, number> = { WAITING_ON_YOU: 0, ACTIVE: 0, COMPLETE: 0, BLOCKED: 0, FAILED: 0 };
    const rows: HomeRow[] = [];
    const needle = q.q?.toLowerCase();
    for (const workItem of items) {
      if (workItem.source.kind === 'benchmark') continue;
      if (needle && !`${workItem.title} ${workItem.prompt} ${workItem.id}`.toLowerCase().includes(needle)) continue;
      const runs = await this.store.runs.list({ workItemId: workItem.id });
      const rootRun = runs.find((r) => r.id === workItem.rootRunId);
      if (!rootRun) continue;
      const attention = await this.store.attention.list({ workItemId: workItem.id, status: 'OPEN' });
      const active = runs.some((r) => (ACTIVE as readonly string[]).includes(r.state));
      const status: HomeRow['status'] = attention.some((a) => GATING.includes(a.kind)) ? 'WAITING_ON_YOU'
        : attention.some((a) => a.kind === 'FAILED') || (rootRun.state === 'FAILED' && !active) ? 'FAILED'
        : attention.some((a) => a.kind === 'BLOCKED') ? 'BLOCKED'
        : TERMINAL_STAGES.includes(workItem.stage) || !active ? 'COMPLETE' : 'ACTIVE';
      counts[status]++;
      if (!q.status || q.status === status) rows.push({ workItem, rootRun: publicRun(rootRun), attention, status, costUsd: runs.reduce((s, r) => s + r.costUsd, 0) });
    }
    return { rows, counts };
  }

  // ================================================================ automations

  handleEvent(uid: string, ev: FactoryEvent) {
    return this.lock(() => this._handleEvent(uid, ev));
  }

  async _handleEvent(uid: string, ev: FactoryEvent): Promise<AutomationFire[]> {
    const f = this.factories.get(uid);
    const def = f?.definition;
    if (!def) return [];
    const fires: AutomationFire[] = [];
    const foreman = foremanOf(def);
    for (const au of def.automations) {
      if (au.doc.enabled === false || !au.doc.triggers.some((t) => matchTrigger(t, ev))) continue;
      const target = au.doc.agent ?? foreman?.name;
      if (!target) continue;
      const fire: AutomationFire = { id: newId('fire'), factoryUid: uid, automation: au.name, provider: ev.provider, event: ev.event, ts: now(), summary: ev.summary };
      try {
        const existing = await this._openWorkItemFor(uid, ev);
        const root = existing ? await this.store.runs.get(existing.rootRunId) : undefined;
        if (existing && root && root.agentName === target && root.state !== 'CANCELLED') {
          // The event is about work the factory already owns: continue it instead of starting over.
          await this._post(root.id, `${ev.provider}:${ev.event}`, eventPrompt(au.prompt, ev));
          await this._say(existing.id, 'system', `${ev.provider}:${ev.event}`, 'event', ev.summary);
          Object.assign(fire, { runId: root.id, workItemId: existing.id, continued: true });
        } else {
          const { run, workItem } = await this._dispatch(uid, {
            prompt: eventPrompt(au.prompt, ev), agent: target, automation: au.name, threadText: ev.summary,
            source: { kind: 'automation', provider: ev.provider, event: ev.event, automation: au.name, ref: ev.ref, url: ev.url, actor: ev.actor },
          });
          Object.assign(fire, { runId: run.id, workItemId: workItem.id });
        }
      } catch (e) {
        fire.summary = `${ev.summary} — failed to start: ${(e as Error).message}`;
      }
      fires.push(await this.store.fires.insert(fire));
    }
    return fires;
  }

  async _openWorkItemFor(uid: string, ev: FactoryEvent): Promise<WorkItem | undefined> {
    const open = (w: WorkItem | undefined) => (w && !TERMINAL_STAGES.includes(w.stage) ? w : undefined);
    if (ev.ref) {
      const hit = (await this.store.workItems.list({ factoryUid: uid, ticketRef: ev.ref }, { desc: true })).find((w) => open(w));
      if (hit) return hit;
    }
    if (ev.url) {
      for (const a of await this.store.artifacts.list({ factoryUid: uid, url: ev.url })) {
        const w = open(await this.store.workItems.get(a.workItemId));
        if (w) return w;
      }
    }
    return undefined;
  }

  /** Fires schedule triggers that came due. Schedules missed while the server was down are skipped. */
  async tickSchedules(at = new Date()): Promise<void> {
    for (const f of this.factories.values()) {
      for (const au of f.definition?.automations ?? []) {
        if (au.doc.enabled === false) continue;
        for (const [i, t] of au.doc.triggers.entries()) {
          if (t.provider !== 'schedule' || !t.schedule) continue;
          const key = `schedule:${f.uid}:${au.name}:${t.schedule.name ?? i}:${t.schedule.cron}`;
          const last = await this.store.getKv(key);
          if (!last) {
            await this.store.setKv(key, at.toISOString());
            continue;
          }
          const due = nextFire(t.schedule.cron, new Date(last));
          if (!due || due > at) continue;
          await this.store.setKv(key, at.toISOString());
          await this.lock(() => this._fireAutomation(f.uid, au, {
            provider: 'schedule', event: 'cron_fired', attrs: {}, summary: `Schedule ${t.schedule!.name ?? t.schedule!.cron} fired for automation "${au.name}"`,
          }));
        }
      }
    }
  }

  /** Starts one automation directly, bypassing trigger matching (schedules, "run now"). */
  async _fireAutomation(uid: string, au: LoadedAutomation, ev: FactoryEvent): Promise<AutomationFire> {
    const def = this.def(uid);
    const target = au.doc.agent ?? foremanOf(def)?.name;
    const fire: AutomationFire = { id: newId('fire'), factoryUid: uid, automation: au.name, provider: ev.provider, event: ev.event, ts: now(), summary: ev.summary };
    try {
      const { run, workItem } = await this._dispatch(uid, {
        prompt: eventPrompt(au.prompt, ev), agent: target, automation: au.name, threadText: ev.summary, title: au.doc.displayName ?? au.name,
        source: { kind: 'automation', provider: ev.provider, event: ev.event, automation: au.name },
      });
      Object.assign(fire, { runId: run.id, workItemId: workItem.id });
    } catch (e) {
      fire.summary = `${ev.summary} — failed to start: ${(e as Error).message}`;
    }
    return this.store.fires.insert(fire);
  }

  /** Authenticates and records a custom-webhook delivery, then offers it to automations. */
  async receiveWebhook(uid: string, name: string, req: { headers: Record<string, string>; rawBody: string; urlToken?: string }): Promise<{ status: number; delivery?: WebhookDelivery; error?: string }> {
    const hook = this.def(uid).webhooks.find((w) => w.name === name);
    if (!hook) return { status: 404, error: 'unknown webhook' };
    const record = async (d: Partial<WebhookDelivery> & Pick<WebhookDelivery, 'status'>) =>
      this.store.deliveries.insert({ id: newId('dlv'), factoryUid: uid, webhook: name, ts: now(), startedRuns: [], ...d });
    if (hook.doc.enabled === false) return { status: 403, error: 'webhook is disabled', delivery: await record({ status: 'rejected', reason: 'webhook is disabled' }) };
    const secret = resolveSecret(hook.doc.secretName);
    if (!secret) return { status: 503, error: 'webhook secret is not configured', delivery: await record({ status: 'rejected', reason: `secret ${hook.doc.secretName} is not configured` }) };
    const authError = verifyWebhook(hook.doc, secret, req);
    if (authError) return { status: 401, error: authError, delivery: await record({ status: 'rejected', reason: authError }) };
    let body: unknown;
    try {
      body = JSON.parse(req.rawBody || 'null');
    } catch {
      return { status: 400, error: 'body is not valid JSON', delivery: await record({ status: 'rejected', reason: 'body is not valid JSON' }) };
    }
    const deliveryId = hook.doc.deliveryIdHeader ? req.headers[hook.doc.deliveryIdHeader.toLowerCase()] : undefined;
    if (deliveryId && (await this.store.deliveries.list({ factoryUid: uid, webhook: name, deliveryId })).some((d) => d.status === 'accepted'))
      return { status: 200, delivery: await record({ status: 'deduplicated', deliveryId, body }) };
    const delivery = await record({ status: 'accepted', deliveryId, body });
    const fires = await this.handleEvent(uid, { provider: 'webhook', event: 'received', attrs: { webhook_ids: name }, payload: body, summary: `Webhook "${name}" received a delivery` });
    return { status: 202, delivery: await this.store.deliveries.update(delivery.id, { startedRuns: fires.flatMap((x) => (x.runId ? [x.runId] : [])) }) };
  }

  // ================================================================ scorers

  async _buildJudgeTask(score: ScoreRecord): Promise<JudgeTask> {
    const run = await this.store.runs.get(score.runId);
    if (!run) throw new Error('the scored run no longer exists');
    const parts = [renderTranscript(run, await this.store.listEvents(run.id))];
    if (score.spec.includeDescendants) {
      const all = await this.store.runs.list({ workItemId: run.workItemId });
      const descendants = (parent: string): RunRecord[] => all.filter((r) => r.parentRunId === parent).flatMap((r) => [r, ...descendants(r.id)]);
      for (const child of descendants(run.id)) parts.push(renderTranscript(child, await this.store.listEvents(child.id), 20_000));
    }
    const harness = resolveHarness(this.cfg, 'oz');
    const def = this.factories.get(score.factoryUid)?.definition;
    return {
      kind: 'judge', scoreId: score.id, harness: KNOWN_HARNESSES.includes(harness) ? harness : 'claude', model: score.spec.model,
      labels: score.spec.labels.map((l) => l.value), ...judgePrompt(score.spec, parts.join('\n\n')),
      // Benchmark trials have a workspace of their own, so the judge also sees what changed in it.
      workspace: score.trialId ? { workItemId: run.workItemId, repositories: (def?.factory.repositories ?? []).map((r) => r.name) } : undefined,
    };
  }

  finishJudge(scoreId: string, result: JudgeResult): Promise<void> {
    return this.lock(() => this._finishJudge(scoreId, result));
  }

  async _finishJudge(scoreId: string, r: JudgeResult) {
    const score = await this.store.scores.get(scoreId);
    if (!score) return;
    const label = score.spec.labels.find((l) => l.value === r.label);
    const done = { finishedAt: now(), costUsd: r.costUsd };
    const next = !r.ok || !label
      ? await this.store.scores.update(scoreId, { ...done, state: 'ERROR', error: r.error ?? `the judge returned an unknown label "${r.label}"` })
      : await this.store.scores.update(scoreId, { ...done, state: 'DONE', label: label.value, score: label.score, passed: label.score >= score.spec.passingScore, reasoning: r.reasoning });
    this.emit({ type: 'score', score: publicScore(next) });
    await this.improve.onScore(next, r.evidence);
  }
}
