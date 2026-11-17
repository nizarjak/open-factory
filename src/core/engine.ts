/**
 * The control plane. Owns factories, work items, runs and the human gates between them.
 * It never executes agents: workers claim tasks from it and report back (see task.ts).
 *
 * Concurrency: every mutating public method runs under one in-process lock, and methods
 * prefixed with `_` assume the lock is held. Running several control-plane replicas needs
 * these sections turned into database transactions.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type * as W from '../api/types.js';
import { type Config, type DefinitionConfig, resolveHarness, resolveModel } from '../config.js';
import { nextFire } from '../definition/cron.js';
import { type Definition, type LoadedAgent, type LoadedAutomation, foremanOf, resolveExecution, spawnableAgents } from '../definition/load.js';
import { OPTIONAL_AGENTS, type ScaffoldOptions, TEMPLATE_AGENTS, scaffold, writeFiles } from '../definition/template.js';
import { agentFor } from './agents.js';
import { builtinHosts, hostOf, resolvePolicy } from './network.js';
import { type BlobStore, LocalBlobStore } from './blobs.js';
import { type DefinitionOrigin, Definitions } from './definitions.js';
import { type FactoryEvent, matchTrigger } from './automations.js';
import { unifiedDiff } from './diff.js';
import { GithubIntegration } from '../integrations/github.js';
import { SlackIntegration } from '../integrations/slack.js';
import { Forges } from '../integrations/forges.js';
import { TeamsIntegration } from '../integrations/teams.js';
import { Trackers } from '../integrations/trackers.js';
import { Improve, publicScore } from './improve.js';
import { buildSystemPrompt, eventPrompt, judgePrompt, renderTranscript, taskBranch } from './prompts.js';
import { type Inference, harnessForCustom, isCustom, resolveInference } from './inference.js';
import { Insights } from './insights.js';
import { Memory } from './memory.js';
import { DEFAULT_POLICY, type TeamPolicy, hasCommandPolicy, modelAllowed } from './policy.js';
import { Secrets, redact } from './secrets.js';
import { type RunRecord, type ScoreRecord, type Store, newId, newUuid, now } from './store.js';
import { mintUid } from './uid.js';
import type { CleanupJob, JudgeResult, JudgeJob, Job, TurnControl, TurnResult, TurnJob, WorkerApi } from './job.js';
import { toolsFor } from './tools.js';
import type {
  AgentType, Artifact, AttentionItem, AttentionKind, AutomationFire, DefinitionFile, DefinitionProposal, Diagnostic, HomeRow, LiveEvent,
  NewRunEvent, Principal, ResolveAttentionRequest, Run, Source, Stage, ThreadMessage, WebhookDelivery, Task,
} from './types.js';
import { TERMINAL_STAGES } from './types.js';
import { verifyWebhook } from './webhooks.js';

export class ApiError extends Error {
  /** Machine-readable reason some conflict responses carry (Warp's `reason`). */
  reason?: string;
  retryable?: boolean;
  constructor(public status: number, public code: string, message: string, public details?: unknown, extra: { reason?: string; retryable?: boolean } = {}) {
    super(message);
    Object.assign(this, extra);
  }
}
const notFound = (what: string) => new ApiError(404, 'resource_not_found', `${what} not found`);

export interface LoadedFactory {
  uid: string;
  /** Where the definition lives: a managed directory, or a git repository. */
  origin: DefinitionOrigin;
  /** The managed directory, or the repository URL; for messages. */
  path: string;
  /** Commit of the definition repository the running definition was read from. */
  headSha: string | null;
  /** When this server first loaded the factory. */
  createdAt: string;
  /** The last valid definition; undefined if the files have never validated. */
  definition?: Definition;
  valid: boolean;
  diagnostics: Diagnostic[];
  loadedAt: string;
}

export const KNOWN_HARNESSES = ['claude', 'codex', 'native', 'mock'];
/** The variable each harness reads its API key from. */
const HARNESS_KEY_ENV: Record<string, string> = { claude: 'ANTHROPIC_API_KEY', codex: 'CODEX_API_KEY' };
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.webm': 'video/webm', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.txt': 'text/plain', '.log': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.html': 'text/html', '.pdf': 'application/pdf', '.zip': 'application/zip',
};
const GATING: AttentionKind[] = ['QUESTION', 'SPEC_REVIEW', 'PR_REVIEW', 'DEFINITION_REVIEW'];
const ACTIVE = ['QUEUED', 'INPROGRESS', 'WAITING', 'BLOCKED'] as const;
const STAGE_FOR_AGENT: Partial<Record<AgentType, Stage>> = { TRIAGE: 'TRIAGE', SPEC: 'SPEC', IMPLEMENT: 'IMPLEMENT', REVIEW: 'REVIEW', VERIFY: 'REVIEW' };

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'factory';
/** Identity used when nobody is signed in: the server's owner. Replaced by Engine.init with the stored one. */
const LOCAL_OWNER: Principal = { type: 'user', uid: 'owner', displayName: 'Owner' };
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
  /** Who asked. Defaults to the server's owner. */
  by?: Principal;
  /** Run against this non-production branch of the definition instead of production. */
  branch?: string | null;
  automation?: string;
  /** Shown in the thread instead of the full prompt (used for automation events). */
  threadText?: string;
  /** Key/values recorded on the run. */
  metadata?: Record<string, string>;
  /** Harness and model for named agents in this task's runs, instead of the definition's. */
  pins?: RunRecord['pins'];
}

export class Engine implements WorkerApi {
  readonly live = new EventEmitter();
  readonly workers = new Map<string, { connectedAt: string; lastSeenAt: string; active: number; host?: string; os?: string }>();
  private factories = new Map<string, LoadedFactory>();
  private queue: Promise<unknown> = Promise.resolve();
  /** Scorers, benchmarks and self-improvement. */
  readonly improve = new Improve(this);
  /** Definition repositories: history, proposals, tracked branches. */
  readonly defs = new Definitions(this);
  readonly github: GithubIntegration;
  readonly slack: SlackIntegration;
  /** Linear and Jira. */
  readonly trackers: Trackers;
  /** GitLab and Azure DevOps. */
  readonly forges: Forges;
  readonly teams: TeamsIntegration;
  /** Bytes of the files agents attach as evidence. */
  readonly blobs: BlobStore;
  /** Managed secrets. */
  readonly secrets: Secrets;
  /** What the factory's agents remember across tasks. */
  readonly memory = new Memory(this);
  readonly insights = new Insights(this);
  /** Secret values each active run was given, to redact them from what it records. */
  private redactions = new Map<string, [string, string][]>();
  /** Signs artifact download URLs, so they work without credentials for a limited time. */
  private signingKey = '';
  /** Workspaces waiting to be removed by a worker. */
  readonly cleanups: CleanupJob[] = [];

  /** The single team this server serves, and the person who runs it. */
  teamUid = 'team';
  owner: Principal = LOCAL_OWNER;
  /** Definition source (its directory) -> factory UID and first-seen time, remembered across restarts. */
  private known = new Map<string, { uid: string; createdAt: string }>();
  /** Factory UIDs that existing records already use (databases created before UIDs were opaque used the name). */
  private legacyUids = new Set<string>();

  constructor(readonly store: Store, readonly cfg: Config) {
    this.live.setMaxListeners(0);
    this.github = new GithubIntegration(this);
    this.slack = new SlackIntegration(this);
    this.trackers = new Trackers(this);
    this.forges = new Forges(this);
    this.teams = new TeamsIntegration(this);
    this.blobs = new LocalBlobStore(path.join(cfg.dataDir, 'artifacts'));
    this.secrets = new Secrets(store, cfg.dataDir);
  }

  /** Loads what must be known before the first definition is read: the team, the owner and factory UIDs. */
  async init(): Promise<this> {
    await this.secrets.init();
    const kv = await this.store.listKv('identity:');
    this.teamUid = kv['identity:team'] ?? mintUid();
    if (!kv['identity:team']) await this.store.setKv('identity:team', this.teamUid);
    let owner = (await this.store.users.list()).find((u) => u.admin);
    owner ??= await this.store.users.insert({ id: mintUid(), displayName: this.cfg.owner?.name ?? 'Owner', email: this.cfg.owner?.email, admin: true, createdAt: now() });
    if (this.cfg.owner && (owner.displayName !== (this.cfg.owner.name ?? owner.displayName) || owner.email !== (this.cfg.owner.email ?? owner.email)))
      owner = await this.store.users.update(owner.id, { displayName: this.cfg.owner.name ?? owner.displayName, email: this.cfg.owner.email ?? owner.email });
    this.owner = { type: 'user', uid: owner.id, displayName: owner.displayName, email: owner.email };
    for (const [key, value] of Object.entries(await this.store.listKv('factory:'))) this.known.set(key.slice('factory:'.length), JSON.parse(value));
    for (const t of await this.store.tasks.list()) this.legacyUids.add(t.factoryUid);
    this.created = Object.keys(await this.store.listKv('definition:')).map((k) => ({ path: k.slice('definition:'.length) }));
    await this.defs.init();
    await this.github.init();
    await this.slack.init();
    this.signingKey = (await this.store.getKv('artifacts:signing')) ?? randomBytes(32).toString('hex');
    await this.store.setKv('artifacts:signing', this.signingKey);
    return this;
  }

  /** Definitions of factories created through this server (rather than listed in its configuration). */
  created: DefinitionConfig[] = [];

  /**
   * Creates a managed factory from the default template and loads it. Its files live under the
   * data directory, and it is loaded again on every start.
   */
  async createFactory(o: ScaffoldOptions, by?: Principal): Promise<LoadedFactory> {
    const name = o.name?.trim();
    if (!name) throw new ApiError(400, 'invalid_request', '`name` is required');
    if (this.listFactories().some((f) => f.definition?.factory.name.toLowerCase() === name.toLowerCase())) throw new ApiError(409, 'conflict', `a factory named "${name}" already exists`);
    for (const r of o.repositories) if (!/^[^/\s]+\/[^/\s]+$/.test(r)) throw new ApiError(400, 'invalid_request', `repository "${r}" must be given as owner/name`);
    const known: readonly string[] = [...TEMPLATE_AGENTS, ...OPTIONAL_AGENTS];
    const unknown = (o.agents ?? []).filter((a) => !known.includes(a));
    if (unknown.length) throw new ApiError(400, 'invalid_request', `unknown agents: ${unknown.join(', ')}; choose from ${known.join(', ')}`);
    let dir = path.join(this.cfg.dataDir, 'factories', slug(name));
    for (let n = 2; fs.existsSync(dir); n++) dir = path.join(this.cfg.dataDir, 'factories', `${slug(name)}-${n}`);
    writeFiles(dir, scaffold({ handles: this.github.client.handles, ...o, name }));
    await this.store.setKv(`definition:${dir}`, '1');
    this.created.push({ path: dir });
    return this.loadFactory(dir, { by, message: 'Create factory' });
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

  /** Loads or reloads a definition. An invalid definition keeps the last valid one active. */
  loadFactory(src: string | DefinitionConfig, o: { message?: string; by?: Principal } = {}): LoadedFactory {
    return this.defs.load(typeof src === 'string' ? { path: src } : src, o);
  }

  /** Records what was read from `origin` as the factory's current state. Called by Definitions. */
  _register(origin: DefinitionOrigin, definition: Definition | undefined, diagnostics: Diagnostic[]): LoadedFactory {
    const existing = [...this.factories.values()].find((f) => f.origin.key === origin.key);
    const id = this._identify(origin.key, definition?.factory.name);
    const where = origin.dir ?? origin.remote ?? origin.key;
    if (definition) {
      const clash = [...this.factories.values()].find((f) => f.origin.key !== origin.key && f.definition?.factory.name === definition.factory.name);
      if (clash) throw new ApiError(409, 'conflict', `two definitions are named "${definition.factory.name}" (${clash.path} and ${where})`);
    }
    const loaded: LoadedFactory = {
      ...id, origin, path: where, headSha: existing?.headSha ?? null, diagnostics, loadedAt: now(),
      definition: definition ?? existing?.definition, valid: !!definition,
    };
    this.factories.set(loaded.uid, loaded);
    this.emit({ type: 'factory', uid: loaded.uid });
    return loaded;
  }
  _peek(uid: string): LoadedFactory | undefined {
    return this.factories.get(uid);
  }

  /**
   * The UID of the definition at `source`. Minted on first sight and remembered, so renaming
   * the factory keeps its UID. A factory whose records predate opaque UIDs keeps the name-based one.
   */
  _identify(source: string, name?: string): { uid: string; createdAt: string } {
    let id = this.known.get(source);
    const legacy = slug(name ?? path.basename(source));
    // Records filed under the name-based UID win over a minted UID that nothing refers to yet;
    // otherwise the factory would be cut off from its own history.
    const orphaned = !!id && id.uid !== legacy && this.legacyUids.has(legacy) && !this.legacyUids.has(id.uid);
    if (!id || orphaned) {
      id = { uid: this.legacyUids.has(legacy) ? legacy : mintUid(), createdAt: id?.createdAt ?? now() };
      this.known.set(source, id);
      void this.store.setKv(`factory:${source}`, JSON.stringify(id)).catch((e) => console.error(`could not remember the UID of ${source}: ${(e as Error).message}`));
    }
    return id;
  }

  /** Case-insensitive substring match on name or alias, as Warp's `GET /factory?search=`. */
  listFactories(search?: string): LoadedFactory[] {
    const q = search?.toLowerCase();
    return [...this.factories.values()].filter((f) => !q || (f.definition?.factory.name ?? f.uid).toLowerCase().includes(q) || f.definition?.factory.alias?.toLowerCase().includes(q));
  }
  /** Resolves a factory by UID. A unique name or alias is accepted as well, for the CLI and hand-written URLs. */
  factory(uid: string): LoadedFactory {
    const f = this.factories.get(uid) ?? this.findByName(uid);
    if (!f) throw notFound(`factory "${uid}"`);
    return f;
  }
  private findByName(name: string): LoadedFactory | undefined {
    const q = name.toLowerCase();
    const hits = [...this.factories.values()].filter((f) => f.definition && (slug(f.definition.factory.name) === q || f.definition.factory.name.toLowerCase() === q || f.definition.factory.alias?.toLowerCase() === q));
    return hits.length === 1 ? hits[0] : undefined;
  }
  def(uid: string): Definition {
    const f = this.factory(uid);
    if (!f.definition) throw new ApiError(409, 'invalid_definition', `factory "${uid}" has no valid definition; fix the errors in ${f.path}`, f.diagnostics);
    return f.definition;
  }

  listFiles(uid: string): DefinitionFile[] {
    return this.defs.files(this.factory(uid));
  }

  /** The choices a run's model router offers, with models resolved for this server. */
  private routeFor(def: Definition, run: RunRecord): TurnJob['route'] {
    const r = run.router ? def.routers.find((x) => x.name === run.router) : undefined;
    if (!r) return undefined;
    // A route to a custom model carries its endpoint; one that needs another harness than the run's is left out.
    const to = (model: string) => {
      const m = resolveModel(this.cfg, model);
      const inference = isCustom(m.model) && run.harness !== 'mock' ? resolveInference(this.cfg, m.model, (n) => this.secrets.get(n)) : undefined;
      return { ...m, inference };
    };
    const runs = (r: { model: string }) => run.harness === 'mock' || (harnessForCustom(this.cfg, r.model) ?? (run.harness === 'native' ? 'claude' : run.harness)) === run.harness;
    const routes = r.doc.type === 'prompt'
      ? (r.doc.routing ?? []).map((x, i) => ({ label: `route_${i + 1}`, description: x.description, ...to(x.model) }))
      : ([['easy', 'A small, well-understood change or a simple question: one file, no design decisions.'], ['medium', 'An ordinary change: a few files, some judgment, clear requirements.'], ['hard', 'A complex change or investigation: unclear cause, several components, or design decisions.']] as const)
          .flatMap(([label, description]) => { const model = r.doc.type === 'complexity' ? r.doc.routing?.[label] : undefined; return model ? [{ label, description, ...to(model) }] : []; });
    const usable = routes.filter(runs);
    return usable.length ? { router: r.name, kind: r.doc.type, routes: usable, fallback: to(r.doc.default) } : undefined;
  }

  /** Integrations connected to a factory, which decide the integration-provided tools its agents get. */
  capabilities(factoryUid: string): Set<string> {
    const tracker = this.trackers.tracker(factoryUid);
    return new Set([...(this.slack.connected(factoryUid) ? ['slack'] : []), ...(tracker ? [tracker, 'tracker'] : [])]);
  }

  /** The definition a run executes with (its branch's, when it was dispatched against one). */
  defFor(run: Pick<RunRecord, 'factoryUid' | 'configSource'>): Definition {
    return this.defs.definitionFor(run);
  }

  definitionSource(f: LoadedFactory): W.DefinitionSource {
    const o = f.origin;
    return { mode: o.mode, branch: o.branch, repo: o.repo ?? (o.mode === 'github' ? o.remote : undefined), path: o.directory, url: this.defs.webUrl(o), head_sha: f.headSha };
  }

  /** A stored proposal as the API shows it. Proposals recorded before they were branches have no branch. */
  definitionChangeWire(p: DefinitionProposal): W.DefinitionChange {
    const legacy = !('branch' in p);
    return {
      summary: p.summary, branch: p.branch ?? '', branch_uid: p.branchUid ?? '', base_sha: p.baseSha ?? null, head_sha: p.headSha ?? null,
      pull_request_url: p.pullRequestUrl, diff: p.diff,
      files: legacy ? Definitions.legacyChanges(p as unknown as { files?: unknown[]; deleted?: string[] }) : p.files,
    };
  }

  /** Validates the definition with the given edits applied; writes and commits them only if it is valid. */
  saveFiles(uid: string, changed: DefinitionFile[], deleted: string[] = [], o: { message?: string; by?: Principal } = {}): LoadedFactory {
    return this.defs.save(this.factory(uid), changed, deleted, o);
  }

  // ================================================================ intake

  dispatch(uid: string, req: DispatchRequest) {
    return this.lock(() => this._dispatch(uid, req));
  }

  async _dispatch(uidOrName: string, req: DispatchRequest): Promise<{ run: RunRecord; task: Task }> {
    const f = this.factory(uidOrName);
    const uid = f.uid;
    if (!req.prompt?.trim()) throw new ApiError(400, 'invalid_request', '`prompt` is required and must not be empty');
    const tracked = req.branch ? await this.defs.resolveBranch(f, req.branch) : undefined;
    const configSource = tracked ? { branch: tracked.branch, branchUid: tracked.id, sourceGeneration: tracked.sourceGeneration } : undefined;
    const def = this.defFor({ factoryUid: uid, configSource });
    const agent = req.agent ? agentFor(def, req.agent) : foremanOf(def);
    if (!agent && !req.agent) throw new ApiError(409, 'conflict', 'the factory has no foreman agent to receive work');
    if (!agent) throw new ApiError(400, 'invalid_request', `agent "${req.agent}" is not defined in this factory`);
    const ticketRef = req.ticketRef?.trim() || req.source.ref;
    if (req.ticketRef !== undefined && !/^[A-Za-z0-9_.-]+:.+$/.test(ticketRef ?? '')) throw new ApiError(400, 'invalid_request', '`ticket_ref` must have the form <source>:<id>, for example linear:PAY-123');
    const title = req.title?.trim() || titleOf(req.threadText ?? req.prompt);
    const taskId = mintUid();
    const by = req.by ?? this.owner;
    // Measurement runs are launched deliberately and checked when their turns start.
    if (req.source.kind !== 'benchmark') await this._checkBudget(by);
    const run = await this._createRun({ uid, taskId, agent, prompt: req.prompt, title, source: req.source, automation: req.automation, by, configSource, metadata: req.metadata, pins: req.pins });
    const ts = now();
    const task = await this.store.tasks.insert({
      id: taskId, factoryUid: uid, conversationId: run.conversationId, runId: run.id, rootRunId: run.id, title, prompt: req.prompt, stage: 'TRIAGE', source: req.source,
      // Without a ticket the work still gets a reference, as Warp mints an adhoc one.
      ticketRef: ticketRef ?? `adhoc:${taskId}`, ticketUrl: req.ticketUrl ?? req.source.url, createdBy: by, createdAt: ts, updatedAt: ts,
    });
    this.emit({ type: 'task', task });
    const fromHuman = req.source.kind !== 'automation';
    await this._say(taskId, fromHuman ? 'human' : 'system', req.source.actor ?? (fromHuman ? 'you' : `${req.source.provider}:${req.source.event}`), fromHuman ? 'message' : 'event', req.threadText ?? req.prompt);
    return { run, task };
  }

  async _createRun(o: {
    uid: string; taskId: string; agent: LoadedAgent; prompt: string; title: string; source: Source;
    parentRunId?: string; metadata?: Record<string, string>; automation?: string;
    pins?: RunRecord['pins']; refs?: RunRecord['refs']; trialId?: string; by?: Principal; configSource?: RunRecord['configSource'];
  }): Promise<RunRecord> {
    const parent = o.parentRunId ? await this.store.runs.get(o.parentRunId) : undefined;
    const configSource = o.configSource ?? parent?.configSource;
    const def = this.defFor({ factoryUid: o.uid, configSource });
    const automation = o.automation ? def.automations.find((a) => a.name === o.automation) : undefined;
    const ex = resolveExecution(def, o.agent, automation);
    // A benchmark configuration can pin this agent to another harness and model.
    const pin = o.pins?.[o.agent.name];
    if (pin) Object.assign(ex, { harness: pin.harness ?? ex.harness, model: pin.model, effort: pin.effort });
    // A router's name stands wherever a model does. The run starts on the router's default and
    // gets its model when its first turn classifies the request.
    const router = def.routers.find((r) => r.name === ex.model);
    const m = resolveModel(this.cfg, router ? router.doc.default : ex.model, ex.effort);
    // Where the run may execute: a named worker pool, and the operating system its runner asks for.
    const workerHost = ex.workerHost && ex.workerHost !== 'warp' ? ex.workerHost : undefined;
    // Linux is what every runner asks for by default and what a container gives on any host, so
    // only a runner that needs macOS or Windows restricts which worker may take the run.
    const os = (ex.runner ? def.runners.find((r) => r.name === ex.runner) : undefined)?.doc.platform?.os;
    const runnerOs = os === 'macos' || os === 'windows' ? os : undefined;
    // A custom model runs on whatever speaks its endpoint's protocol.
    const harness = this.cfg.harness.force ?? harnessForCustom(this.cfg, m.model) ?? resolveHarness(this.cfg, ex.harness);
    // The team's controls on harnesses and models apply to every run, however it was started.
    const policy = await this.policy();
    if (policy.disabledHarnesses.includes(harness)) throw new ApiError(403, 'harness_disabled', `the ${harness} harness is disabled for this team (agent "${o.agent.name}")`);
    if (harness !== 'mock' && !modelAllowed(policy, m.model)) throw new ApiError(403, 'model_not_allowed', `the model ${m.model} is not allowed for this team (agent "${o.agent.name}")`);
    const ts = now();
    const id = newUuid();
    const run = await this.store.runs.insert({
      id, factoryUid: o.uid, taskId: o.taskId, conversationId: newUuid(), parentRunId: o.parentRunId, rootRunId: parent?.rootRunId ?? id,
      createdBy: o.by ?? parent?.createdBy ?? this.owner, agentName: o.agent.name, agentType: o.agent.agentType,
      title: o.title, prompt: o.prompt, state: 'QUEUED', harness, model: m.model, effort: m.effort,
      turns: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, metadata: o.metadata ?? {}, source: o.source, createdAt: ts, updatedAt: ts,
      token: randomBytes(24).toString('hex'), automation: o.automation, pins: o.pins, refs: o.refs, trialId: o.trialId, configSource, router: router?.name, workerHost, runnerOs,
    });
    await this.store.inbox.insert({ id: newId('msg'), runId: run.id, sender: '', text: o.prompt, createdAt: ts, consumed: 0 });
    this.emit({ type: 'run', run: publicRun(run) });
    return run;
  }

  /** Posts a message to the work item's human-facing thread. */
  async _say(taskId: string, role: ThreadMessage['role'], author: string, kind: ThreadMessage['kind'], text: string, runId?: string) {
    const message = await this.store.thread.insert({ id: newId('tm'), taskId, ts: now(), role, author, kind, text, runId });
    this.emit({ type: 'thread', message });
    // A task that started on GitHub or in Slack gets the foreman's replies where the request was made.
    if (role === 'agent') void this.store.tasks.get(taskId).then((task) => (task ? Promise.all([this.github.mirror(task, message), this.slack.mirror(task, message), this.trackers.mirror(task, message), this.forges.mirror(task, message), this.teams.mirror(task, message)]) : undefined)).catch(() => undefined);
    return message;
  }

  // ================================================================ budgets

  /** Spend since the start of the month against the team's and each person's limit. */
  async budgets(): Promise<{ periodStart: string; team: { limit: number | null; spent: number }; users: { uid: string; displayName?: string; limit: number | null; spent: number }[] }> {
    const t = new Date();
    const periodStart = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1)).toISOString();
    const limits = await this.store.listKv('budget:');
    const num = (v: string | undefined) => (v === undefined ? null : Number(v));
    const runs = (await this.store.runs.list({})).filter((r) => r.createdAt >= periodStart);
    const judging = (await this.store.scores.list({})).filter((s) => s.createdAt >= periodStart).reduce((a, s) => a + (s.costUsd ?? 0), 0);
    const byUser = new Map<string, number>();
    for (const r of runs) if (r.createdBy) byUser.set(r.createdBy.uid, (byUser.get(r.createdBy.uid) ?? 0) + r.costUsd);
    return {
      periodStart, team: { limit: num(limits['budget:team']), spent: runs.reduce((a, r) => a + r.costUsd, 0) + judging },
      users: (await this.store.users.list()).map((u) => ({ uid: u.id, displayName: u.displayName, limit: num(limits[`budget:user:${u.id}`]), spent: byUser.get(u.id) ?? 0 })),
    };
  }

  async setBudgets(o: { team?: number | null; users?: Record<string, number | null> }): Promise<void> {
    const put = async (key: string, v: number | null) => {
      if (v !== null && !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) throw new ApiError(400, 'invalid_request', 'a budget is a non-negative number of US dollars, or null for no limit');
      if (v === null) await this.store.deleteKv(key);
      else await this.store.setKv(key, String(v));
    };
    if (o.team !== undefined) await put('budget:team', o.team);
    for (const [uid, v] of Object.entries(o.users ?? {})) {
      if (!(await this.store.users.get(uid))) throw notFound(`user "${uid}"`);
      await put(`budget:user:${uid}`, v);
    }
  }

  /** The team's controls. */
  async policy(): Promise<TeamPolicy> {
    const raw = await this.store.getKv('policy:team');
    return raw ? { ...DEFAULT_POLICY, ...(JSON.parse(raw) as Partial<TeamPolicy>) } : DEFAULT_POLICY;
  }
  async setPolicy(p: TeamPolicy): Promise<TeamPolicy> {
    await this.store.setKv('policy:team', JSON.stringify(p));
    return p;
  }

  /**
   * Removes the transcripts and evidence files of tasks that ended longer ago than the team
   * keeps them. The tasks, their runs, artifacts' records, scores and costs stay.
   */
  async sweepRetention(nowMs = Date.now()): Promise<number> {
    const { retentionDays } = await this.policy();
    if (retentionDays === null) return 0;
    const cutoff = new Date(nowMs - retentionDays * 86_400_000).toISOString();
    let purged = 0;
    for (const task of await this.store.tasks.list()) {
      if (!TERMINAL_STAGES.includes(task.stage) || task.updatedAt > cutoff) continue;
      for (const run of await this.store.runs.list({ taskId: task.id })) {
        if (run.purgedAt) continue;
        await this.store.deleteEvents(run.id);
        await this.store.runs.update(run.id, { purgedAt: now(), prompt: '', result: run.result ? '[removed under the retention policy]' : run.result });
        purged++;
      }
      for (const a of await this.store.artifacts.list({ taskId: task.id })) if (a.kind === 'SCREENSHOT' || a.kind === 'FILE') await this.blobs.delete(a.id).catch(() => undefined);
      for (const m of await this.store.thread.list({ taskId: task.id })) if (m.text !== '[removed]') await this.store.thread.update(m.id, { text: '[removed]' });
    }
    return purged;
  }

  /** Throws `budget_exceeded` when the team's or the person's budget for the month is used up. */
  async _checkBudget(by: Principal | undefined): Promise<void> {
    const b = await this.budgets();
    if (b.team.limit !== null && b.team.spent >= b.team.limit) throw new ApiError(403, 'budget_exceeded', `the team's budget of $${b.team.limit.toFixed(2)} for this month is used up ($${b.team.spent.toFixed(2)} spent)`);
    const mine = b.users.find((u) => u.uid === by?.uid);
    if (mine && mine.limit !== null && mine.spent >= mine.limit) throw new ApiError(403, 'budget_exceeded', `your budget of $${mine.limit.toFixed(2)} for this month is used up ($${mine.spent.toFixed(2)} spent)`);
  }

  /** Tells a run about something that happened outside the factory, and notes it in the task's thread. */
  notifyRun(runId: string, sender: string, text: string, threadText = text): Promise<void> {
    return this.lock(async () => {
      const run = await this._post(runId, sender, text);
      if (!run.parentRunId) await this._say(run.taskId, 'system', sender, 'event', threadText);
    });
  }

  /** Delivers a message to a run; an idle run is queued for another turn. */
  async _post(runId: string, sender: string, text: string): Promise<RunRecord> {
    return (await this._deliver(runId, sender, text)).run;
  }

  async _deliver(runId: string, sender: string, text: string) {
    let run = await this.store.runs.get(runId);
    if (!run) throw notFound(`run "${runId}"`);
    if (run.state === 'CANCELLED') throw new ApiError(409, 'conflict', `run ${runId} was cancelled and cannot be continued`);
    const message = await this.store.inbox.insert({ id: newId('msg'), runId, sender, text, createdAt: now(), consumed: 0 });
    if (run.state !== 'INPROGRESS' && run.state !== 'QUEUED') {
      run = await this.store.runs.update(runId, { state: 'QUEUED', error: undefined, endedAt: undefined, updatedAt: now() });
      this.emit({ type: 'run', run: publicRun(run) });
    }
    return { message, run };
  }

  /**
   * Sends a follow-up to a run. The outcome says how it was routed, in Warp's terms: appended to
   * a prompt that has not started (`queued_prompt`), queued for a run that is mid-turn
   * (`queue_pending`), or starting a new execution of a run that had stopped (`handoff_execution`).
   */
  followUp(runId: string, text: string, by?: Principal): Promise<{ followupId: string | null; outcome: 'queued_prompt' | 'queue_pending' | 'handoff_execution' | 'live_session' }> {
    return this.lock(async () => {
      if (!text?.trim()) throw new ApiError(400, 'invalid_request', '`message` is required');
      const before = await this.store.runs.get(runId);
      if (!before) throw notFound(`run "${runId}"`);
      const outcome = before.state === 'QUEUED' && before.turns === 0 ? 'queued_prompt'
        : before.state === 'INPROGRESS' && this.liveHarness(before.harness) ? 'live_session'
        : before.state === 'INPROGRESS' || before.state === 'QUEUED' ? 'queue_pending' : 'handoff_execution';
      const { message, run } = await this._deliver(runId, 'human', text);
      if (!run.parentRunId) await this._say(run.taskId, 'human', (by ?? this.owner).displayName ?? 'you', 'message', text);
      return { followupId: outcome === 'queued_prompt' ? null : message.id, outcome };
    });
  }

  /** A message typed in the dashboard. It also answers a question the task is waiting on. */
  async taskMessage(taskId: string, text: string, by?: Principal) {
    const task = await this.liveTask(taskId);
    const asked = (await this.store.attention.list({ taskId, status: 'OPEN' })).some((a) => a.kind === 'QUESTION');
    if (asked && text?.trim()) {
      await this.replyToTask(taskId, text, { author: (by ?? this.owner).displayName ?? 'you', gates: 'questions' });
      return { followupId: null, outcome: 'handoff_execution' as const };
    }
    return this.followUp(task.rootRunId, text, by);
  }

  /**
   * A person replied where the conversation happens (a Slack thread, an issue, the dashboard).
   * The reply goes to the foreman, and it settles what the task was waiting for: an open
   * question is answered by it, and with `gates: 'all'` so is a pending review, which the
   * foreman then reads as approval or as changes to make. That is how Warp's factories take a
   * written "approved" in the thread.
   */
  replyToTask(taskId: string, text: string, o: { author: string; gates: 'questions' | 'all'; sender?: string }): Promise<void> {
    return this.lock(async () => {
      const task = await this.liveTask(taskId);
      const msg = text.trim();
      if (!msg) return;
      const open = (await this.store.attention.list({ taskId, status: 'OPEN' })).filter((a) => (o.gates === 'all' ? GATING.includes(a.kind) && a.kind !== 'DEFINITION_REVIEW' : a.kind === 'QUESTION'));
      const lead: string[] = [];
      for (const item of open) {
        this.emit({ type: 'attention', item: await this.store.attention.update(item.id, { status: 'RESOLVED', resolvedAt: now(), resolution: { action: item.kind === 'QUESTION' ? 'answer' : 'reply', message: msg, by: 'you' } }) });
        lead.push(item.kind === 'QUESTION' ? `Answer to "${item.title}":` : item.kind === 'SPEC_REVIEW' ? `Reply on the spec review "${item.title}" (read it as approval or as changes to make):` : `Reply on the hand-off "${item.title}" (read it as changes to make, or as confirmation that the change landed):`);
      }
      await this._say(taskId, 'human', o.author, 'message', msg);
      await this._post(task.rootRunId, o.sender ?? 'human', lead.length ? `${lead.join('\n')}\n${msg}` : msg);
    });
  }

  /** A task that exists and has not been deleted. */
  async liveTask(taskId: string, factoryUid?: string): Promise<Task> {
    const task = await this.store.tasks.get(taskId);
    if (!task || task.deletedAt || (factoryUid && task.factoryUid !== factoryUid)) throw notFound(`task "${taskId}"`);
    return task;
  }

  // ================================================================ worker API

  claim(workerId: string, traits: { host?: string; os?: string } = {}): Promise<Job | undefined> {
    return this.lock(async () => {
      const w = this.workers.get(workerId) ?? { connectedAt: now(), lastSeenAt: now(), active: 0 };
      this.workers.set(workerId, { ...w, lastSeenAt: now(), host: traits.host, os: traits.os });
      const cleanup = this.cleanups.shift();
      if (cleanup) return cleanup;
      for (;;) {
        const run = await this.store.claimRun(workerId, traits);
        if (!run) break;
        try {
          // A budget that ran out stops work that was already queued, as well as new requests.
          await this._checkBudget(run.createdBy);
          const task = await this._buildJob(run);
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
          return await this._buildJudgeJob(score);
        } catch (e) {
          await this._finishJudge(score.id, { ok: false, error: (e as Error).message });
        }
      }
      // Last: the written summary of a benchmark run that has finished.
      const narrative = await this.improve.claimNarrative().catch(() => undefined);
      if (narrative) return narrative;
      return undefined;
    });
  }

  async _buildJob(run: RunRecord): Promise<TurnJob> {
    const def = this.defFor(run);
    const agent = agentFor(def, run.agentName);
    if (!agent) throw new Error(`agent "${run.agentName}" no longer exists in the factory definition`);
    if (!KNOWN_HARNESSES.includes(run.harness)) throw new Error(`harness "${run.harness}" is not available on this server (available: ${KNOWN_HARNESSES.join(', ')})`);
    const task = (await this.store.tasks.get(run.taskId))!;
    const automation = run.automation ? def.automations.find((a) => a.name === run.automation) : undefined;
    const ex = resolveExecution(def, agent, automation);

    const pending = await this.store.inbox.list({ runId: run.id, consumed: 0 });
    for (const m of pending) await this.store.inbox.update(m.id, { consumed: 1 });
    const prompt = pending.map((m) => (m.sender ? `[${m.sender}]\n${m.text}` : m.text)).join('\n\n---\n\n') || 'Continue.';
    await this.appendEvents(run.id, [{ type: 'user', text: prompt }]);

    const workspaceId = task.workspaceId ?? task.id;
    const env: Record<string, string> = {
      FACTORY_API_URL: this.cfg.publicUrl, FACTORY_RUN_ID: run.id, FACTORY_TASK_ID: run.taskId, FACTORY_WORK_ITEM_ID: run.taskId, FACTORY_UID: run.factoryUid, FACTORY_AGENT: run.agentName,
    };
    const missing: string[] = [];
    for (const name of ex.secrets) {
      const v = this.secrets.get(name);
      if (v === undefined) missing.push(name);
      else env[name] = v;
    }
    if (missing.length) await this.appendEvents(run.id, [{ type: 'system', text: `Secrets not configured on this server: ${missing.join(', ')} (create them on the Secrets page, or set WF_SECRET_<NAME> in the environment)` }]);
    // The harness's own credentials: a managed secret named by the definition, else whatever the worker has.
    const secretValues: [string, string][] = [];
    if (ex.auth?.source === 'managedSecret' && ex.auth.secretName && HARNESS_KEY_ENV[run.harness]) {
      const v = this.secrets.get(ex.auth.secretName);
      if (v === undefined) missing.push(ex.auth.secretName);
      // A Claude subscription token is not an API key and goes in under its own name.
      else secretValues.push([run.harness === 'claude' && v.startsWith('sk-ant-oat') ? 'CLAUDE_CODE_OAUTH_TOKEN' : HARNESS_KEY_ENV[run.harness], v]);
    }
    // A model served by a custom endpoint: Claude Code is pointed at it, the native harness is handed it.
    let inference: Inference | undefined;
    if (run.harness !== 'mock' && (isCustom(run.model) || run.harness === 'native')) {
      inference = resolveInference(this.cfg, run.model, (n) => this.secrets.get(n));
      if (inference.protocol === 'anthropic') secretValues.push(['ANTHROPIC_BASE_URL', inference.baseUrl], ...(inference.apiKey ? [['ANTHROPIC_AUTH_TOKEN', inference.apiKey] as [string, string]] : []));
      if ((run.harness === 'claude') !== (inference.protocol === 'anthropic')) throw new Error(`the model "${inference.model}" is served over the ${inference.protocol} protocol, which the ${run.harness} harness does not speak`);
    }
    for (const [k, v] of secretValues) env[k] = v;
    for (const [k, v] of Object.entries(run.metadata)) env[`FACTORY_METADATA_${k.toUpperCase().replace(/[.-]/g, '_')}`] = v;
    // With a GitHub App configured, agents use its bot account instead of whoever runs the worker.
    const githubRepos = def.factory.repositories.filter((r) => (r.codeForge ?? 'GITHUB') === 'GITHUB').map((r) => `${r.owner}/${r.name}`);
    Object.assign(env, await this.github.client.agentEnv(githubRepos).catch(() => ({})));
    // Repositories on GitLab or Azure DevOps: the server's token for that host, for git and for the host's own tools.
    const otherForges = this.forges.agentEnv(new Set(def.factory.repositories.map((r) => r.codeForge ?? 'GITHUB')));
    Object.assign(env, otherForges.env);
    for (const [key, value] of otherForges.gitConfig) {
      const n = Number(env.GIT_CONFIG_COUNT ?? 0);
      Object.assign(env, { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: key, [`GIT_CONFIG_VALUE_${n}`]: value });
    }
    env.FACTORY_LABEL = this.github.label(this.factory(run.factoryUid));
    // Lets the agent attach evidence files to the task with a plain HTTP upload.
    env.FACTORY_RUN_TOKEN = run.token;
    // Everything secret the run was handed is redacted from what it records.
    this.redactions.set(run.id, [...ex.secrets.flatMap((n): [string, string][] => (env[n] ? [[n, env[n]]] : [])), ...secretValues.filter(([k]) => k !== 'ANTHROPIC_BASE_URL'), ...(inference?.apiKey ? [['INFERENCE_API_KEY', inference.apiKey] as [string, string]] : []), ...(env.GH_TOKEN ? [['GH_TOKEN', env.GH_TOKEN] as [string, string]] : []), ...(['GITLAB_TOKEN', 'AZURE_DEVOPS_EXT_PAT'] as const).flatMap((k): [string, string][] => (env[k] ? [[k, env[k]]] : [])), ['FACTORY_RUN_TOKEN', run.token]]);

    const substitute = (v: unknown): unknown =>
      typeof v === 'string' ? v.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, n) => this.secrets.get(n) ?? '')
        : Array.isArray(v) ? v.map(substitute)
        : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x)])) : v;
    const mcpServers: Record<string, unknown> = {};
    for (const [name, server] of Object.entries(ex.mcpServers)) {
      if ((server as { warpId?: string }).warpId) await this.appendEvents(run.id, [{ type: 'system', text: `MCP server "${name}" references a hosted server ID, which this server cannot resolve; skipped` }]);
      else mcpServers[name] = substitute(server);
    }

    // Computer use: a browser the agent drives, for agents that verify changes as a user would.
    const cu = this.cfg.harness.computerUse;
    const computerUse = cu.mode === 'all' || (cu.mode === 'verify' && (agent.agentType === 'VERIFY' || !!agent.doc.computerUseModel));
    if (computerUse && !mcpServers.browser) mcpServers.browser = { command: cu.mcp.command, args: cu.mcp.args };
    const runner = ex.runner ? def.runners.find((r) => r.name === ex.runner) : undefined;
    // What the run cannot function without stays reachable under any network policy.
    const required = [
      hostOf(this.cfg.publicUrl), 'host.docker.internal', ...(env.GITLAB_TOKEN ? [hostOf(this.cfg.gitlab.url)] : []), ...(env.AZURE_DEVOPS_EXT_PAT ? [hostOf(this.cfg.azureDevops.url)] : []), ...(githubRepos.length ? [hostOf(this.cfg.github.webUrl), hostOf(this.cfg.github.apiUrl)] : []),
      ...Object.values(mcpServers).map((s) => hostOf((s as { url?: string }).url)), ...(inference ? [hostOf(inference.baseUrl)] : run.harness === 'claude' ? builtinHosts('warp/claude-code@latest') ?? [] : run.harness === 'codex' ? builtinHosts('warp/codex@latest') ?? [] : []),
    ].filter((h): h is string => !!h);
    const policy = resolvePolicy(def, agent, required);
    if (policy.unknown.length) await this.appendEvents(run.id, [{ type: 'system', text: `Network policy: no built-in policy matches ${policy.unknown.join(', ')}; it adds no hosts` }]);
    const skills = [...def.sharedSkills, ...agent.skills];
    const teamCommands = (await this.policy()).commands;
    const commands = hasCommandPolicy(teamCommands) ? teamCommands : undefined;
    if (commands && run.harness === 'codex' && !run.sessionId) await this.appendEvents(run.id, [{ type: 'system', text: 'The team\'s command lists cannot be enforced on the Codex harness, which has no hook for them; this run is limited only by Codex\'s own sandbox' }]);
    return {
      kind: 'turn', runId: run.id, factoryUid: run.factoryUid, taskId: run.taskId, workspaceId, agentName: run.agentName, agentType: run.agentType,
      harness: run.harness, model: inference?.model ?? run.model, effort: run.effort, prompt, sessionId: run.sessionId, inference, commands,
      systemPrompt: buildSystemPrompt({
        def, agent, run, task, spawnable: spawnableAgents(def, agent), skills, computerUse,
        // Recalled once, when the conversation starts; later turns already carry it.
        memory: run.source.kind === 'benchmark' ? undefined : await this.memory.briefing(run.factoryUid, run.sessionId ? '' : run.prompt),
        tools: toolsFor(def, agent, run, this.capabilities(run.factoryUid)).map((t) => ({ name: t.name, summary: t.summary })),
      }),
      workspace: {
        repositories: def.factory.repositories.map((r) => {
          const src = this.cfg.repositories[`${r.owner}/${r.name}`] ?? {};
          return { owner: r.owner, name: r.name, path: src.path, url: src.url ?? this.forges.cloneUrl(r) ?? `https://github.com/${r.owner}/${r.name}.git`, ref: run.refs?.[`${r.owner}/${r.name}`] };
        }),
        definition: this.defs.files(this.factory(run.factoryUid), run.configSource?.branchUid),
        branch: taskBranch(workspaceId),
        setupCommands: runner?.doc.setupCommands ?? [],
        skills: skills.map((s) => ({ name: s.name, files: s.files })),
      },
      route: this.routeFor(def, run),
      sandbox: runner ? { image: runner.doc.platform.linux?.dockerImage, vcpus: runner.doc.instanceShape?.vcpus, memoryGb: runner.doc.instanceShape?.memoryGb } : undefined,
      network: policy.restricted ? { allowed: policy.allowed } : undefined,
      env, mcp: { url: `${this.cfg.publicUrl}/api/v1/mcp`, token: run.token }, mcpServers,
    };
  }

  /** Whether follow-ups can be handed to a turn of this harness while it runs. */
  liveHarness(harness: string): boolean {
    return harness === 'mock' || harness === 'native' || (harness === 'claude' && this.cfg.harness.claude.liveSteering);
  }

  /** A worker's report on a running turn. The answer carries what the turn should do next: stop, pause, or take a new message. */
  /** Removes the secret values a run was given from text it produced. */
  private clean(runId: string, text: string | undefined): string | undefined {
    const known = this.redactions.get(runId);
    return text && known ? redact(text, known) : text;
  }

  async appendEvents(runId: string, events: NewRunEvent[]): Promise<TurnControl> {
    const known = this.redactions.get(runId);
    if (known) {
      events = events.map((e) => ({
        ...e, text: this.clean(runId, e.text),
        tool: e.tool ? { ...e.tool, output: this.clean(runId, e.tool.output), input: e.tool.input === undefined ? undefined : JSON.parse(redact(JSON.stringify(e.tool.input), known)) } : undefined,
      }));
    }
    const stored = await this.store.appendEvents(runId, events);
    for (const event of stored) this.emit({ type: 'run_event', runId, event });
    let run = await this.store.runs.get(runId);
    if (run?.workerId) {
      const w = this.workers.get(run.workerId);
      if (w) w.lastSeenAt = now();
    }
    if (!run || run.state === 'CANCELLED') return { cancel: true };
    const control: TurnControl = { cancel: false };
    if (run.interruptRequested) {
      run = await this.store.runs.update(runId, { interruptRequested: undefined });
      control.interrupt = true;
    } else if (run.state === 'INPROGRESS' && this.liveHarness(run.harness)) {
      // Live steering: messages sent during the turn go to the agent now instead of waiting for the next turn.
      const pending = await this.store.inbox.list({ runId, consumed: 0 });
      if (pending.length) {
        for (const m of pending) await this.store.inbox.update(m.id, { consumed: 1 });
        control.messages = pending.map((m) => (m.sender ? `[${m.sender}]\n${m.text}` : m.text));
        for (const event of await this.store.appendEvents(runId, control.messages.map((text) => ({ type: 'user' as const, text })))) this.emit({ type: 'run_event', runId, event });
      }
    }
    return control;
  }

  /**
   * Stops the turn a run is working on without ending the run (Warp's interrupt). The worker
   * applies it the next time it reports, so this returns before the turn has stopped.
   */
  interruptRun(runId: string, by?: Principal): Promise<void> {
    return this.lock(async () => {
      const run = await this.store.runs.get(runId);
      if (!run) throw notFound(`run "${runId}"`);
      if (run.state !== 'INPROGRESS') throw new ApiError(409, 'conflict', `run ${runId} is not working on anything right now`, undefined, { reason: 'no_live_session' });
      // Recorded directly: reporting through appendEvents would hand the request back to this caller instead of the worker.
      for (const event of await this.store.appendEvents(runId, [{ type: 'status', text: `Interrupt requested by ${(by ?? this.owner).displayName ?? 'a person'}` }])) this.emit({ type: 'run_event', runId, event });
      await this.store.runs.update(runId, { interruptRequested: true });
    });
  }

  finishTurn(runId: string, result: TurnResult): Promise<void> {
    return this.lock(() => this._finishTurn(runId, result));
  }

  async _finishTurn(runId: string, r: TurnResult): Promise<void> {
    const cur = await this.store.runs.get(runId);
    if (!cur) return;
    r = { ...r, result: this.clean(runId, r.result), error: this.clean(runId, r.error) };
    if (cur.router) {
      // The router has spoken (or could not): the run keeps this model for the rest of its conversation.
      const chosen = r.routed ?? { label: 'default', model: cur.model, effort: cur.effort };
      await this.store.runs.update(runId, { model: chosen.inference ? `custom:${chosen.inference.model}` : chosen.model, effort: chosen.effort, router: undefined });
      await this.appendEvents(runId, [{ type: 'system', text: `Model router "${cur.router}" chose ${chosen.model}${r.routed ? ` (${chosen.label})` : ' (its default)'}` }]);
    }
    const usage = {
      turns: cur.turns + 1, costUsd: cur.costUsd + (r.costUsd ?? 0), inputTokens: cur.inputTokens + (r.inputTokens ?? 0),
      outputTokens: cur.outputTokens + (r.outputTokens ?? 0), sessionId: r.sessionId ?? cur.sessionId, updatedAt: now(),
    };
    if (cur.state === 'CANCELLED') {
      this.emit({ type: 'run', run: publicRun(await this.store.runs.update(runId, usage)) });
      return;
    }
    const benchmark = cur.source.kind === 'benchmark';
    if (r.ok && r.interrupted) {
      // The turn was stopped on request: the run keeps its conversation and waits for the next message.
      await this.appendEvents(runId, [{ type: 'status', text: 'Turn interrupted' }]);
      const waiting = (await this.store.inbox.list({ runId, consumed: 0 })).length > 0;
      const run = await this.store.runs.update(runId, { ...usage, state: waiting ? 'QUEUED' : 'SUCCEEDED', endedAt: waiting ? undefined : now(), interruptRequested: undefined });
      this.emit({ type: 'run', run: publicRun(run) });
      if (!run.parentRunId && !benchmark) await this._say(run.taskId, 'system', 'factory', 'event', 'The run was interrupted. Send a message to continue.', run.id);
      await this.improve.onRunSettled(run);
      return;
    }
    if (!r.ok) {
      const error = r.error ?? 'the turn failed';
      const run = await this.store.runs.update(runId, { ...usage, state: 'FAILED', error, endedAt: now() });
      await this.appendEvents(runId, [{ type: 'error', text: error }]);
      this.emit({ type: 'run', run: publicRun(run) });
      if (run.parentRunId) await this._post(run.parentRunId, `run ${run.id} · agent "${run.agentName}" FAILED`, error).catch(() => undefined);
      else if (!benchmark) {
        await this._attention(run, 'FAILED', `The ${run.agentName} run failed`, error);
        await this._say(run.taskId, 'system', 'factory', 'event', `The ${run.agentName} run failed: ${error}`, run.id);
      }
      await this.improve.onRunSettled(run);
      return;
    }
    const base = await this.store.runs.update(runId, { ...usage, result: r.result ?? '', error: undefined });
    if (!base.parentRunId && r.result?.trim()) await this._say(base.taskId, 'agent', base.agentName, 'message', r.result.trim(), base.id);
    if (r.definitionChanges && !benchmark) await this._definitionChanges(base, r.definitionChanges);
    const state = await this._idleState(base);
    const run = await this.store.runs.update(runId, { state, endedAt: state === 'SUCCEEDED' ? now() : undefined });
    this.emit({ type: 'run', run: publicRun(run) });
    if (state === 'SUCCEEDED') await this._onSucceeded(run);
    // A parent that was blocked or waiting may have nothing left to wait for.
    await this.improve.onRunSettled(run);
  }

  /**
   * An agent edited the factory's own definition in its workspace. A valid change becomes a
   * branch of the definition repository and a review for a person; an invalid one goes back to
   * the agent.
   */
  async _definitionChanges(run: RunRecord, ch: NonNullable<TurnResult['definitionChanges']>) {
    const f = this.factory(run.factoryUid);
    const wi = (await this.store.tasks.get(run.taskId))!;
    const summary = run.result?.trim() || `The ${run.agentName} agent proposes a change to the factory definition.`;
    let proposal: DefinitionProposal | undefined;
    try {
      proposal = await this.defs.propose(f, wi, run, ch.files, ch.deleted, summary);
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'invalid_definition') throw e;
      const errors = (e.details as Diagnostic[]).filter((d) => d.severity === 'error').map((d) => `- ${d.file}${d.path ? ` (${d.path})` : ''}: ${d.message}`);
      await this._post(run.id, 'factory', `Your changes under ./factory-definition do not validate, so they were not submitted for review:\n${errors.join('\n')}\nFix them, or revert the files if you did not mean to change the definition.`);
      return;
    }
    if (!proposal) return;
    const root = (await this.store.runs.get(wi.rootRunId)) ?? run;
    for (const old of (await this.store.attention.list({ taskId: wi.id, status: 'OPEN' })).filter((a) => a.kind === 'DEFINITION_REVIEW')) {
      this.emit({ type: 'attention', item: await this.store.attention.update(old.id, { status: 'RESOLVED', resolvedAt: now(), resolution: { action: 'dismiss', by: 'factory' } }) });
    }
    const links = proposal.pullRequestUrl ? [{ label: 'Pull request', url: proposal.pullRequestUrl }] : undefined;
    await this._attention(root, 'DEFINITION_REVIEW', `Definition change: ${wi.title}`, summary, { proposal, links });
    await this._say(wi.id, 'agent', run.agentName, 'question', `I am proposing a change to the factory definition (${proposal.files.map((x) => x.path).join(', ')})${proposal.pullRequestUrl ? ` in ${proposal.pullRequestUrl}` : ''}. It needs your review before it takes effect.`, run.id);
  }

  /** What an idle run is waiting for: a person (BLOCKED), its child runs (WAITING), or nothing. */
  async _idleState(run: RunRecord): Promise<'QUEUED' | 'WAITING' | 'BLOCKED' | 'SUCCEEDED'> {
    if ((await this.store.inbox.list({ runId: run.id, consumed: 0 })).length) return 'QUEUED';
    const gates = (await this.store.attention.list({ runId: run.id, status: 'OPEN' })).filter((a) => GATING.includes(a.kind));
    if (gates.length) return 'BLOCKED';
    const kids = await this.store.runs.list({ parentRunId: run.id, state: [...ACTIVE] });
    return kids.length ? 'WAITING' : 'SUCCEEDED';
  }

  /** Re-evaluates an idle run: one with nothing left to wait for is done. */
  async _settle(runId: string) {
    const run = await this.store.runs.get(runId);
    if (!run || (run.state !== 'WAITING' && run.state !== 'BLOCKED')) return;
    const state = await this._idleState(run);
    if (state === run.state) return;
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
      const wi = await this.store.tasks.get(run.taskId);
      const open = await this.store.attention.list({ taskId: run.taskId, status: 'OPEN' });
      // A reviewed change that only waits to be merged is not stuck.
      const awaitingMerge = wi?.stage === 'REVIEW' && (await this.store.artifacts.list({ taskId: run.taskId })).some((a) => a.kind === 'PULL_REQUEST' && a.state === 'OPEN' && a.facts?.firstHumanReviewAt);
      if (wi && ['TRIAGE', 'SPEC', 'IMPLEMENT', 'REVIEW'].includes(wi.stage) && open.length === 0 && !awaitingMerge)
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
    // Cancelling a task's top-level run cancels the task, whatever agent that run belongs to.
    if (!run.parentRunId && run.source.kind !== 'benchmark') {
      const task = await this.store.tasks.get(run.taskId);
      if (task && task.rootRunId === run.id && !TERMINAL_STAGES.includes(task.stage)) await this._setStage(task, 'CANCELLED');
    }
    await this.improve.onRunSettled(next);
  }

  /** Stops a task: cancels its current top-level run with every descendant and moves it to CANCELLED. */
  cancelTask(taskId: string, factoryUid?: string): Promise<Task> {
    return this.lock(async () => {
      const task = await this.liveTask(taskId, factoryUid);
      const root = await this.store.runs.get(task.rootRunId);
      if (!root) throw notFound(`the current run of task "${taskId}"`);
      if (!(ACTIVE as readonly string[]).includes(root.state) && TERMINAL_STAGES.includes(task.stage)) throw new ApiError(400, 'invalid_request', `the task's current run is already ${root.state.toLowerCase()}`);
      for (const run of await this.store.runs.list({ taskId, state: [...ACTIVE] })) await this._cancel(run, false);
      return this._setStage((await this.store.tasks.get(taskId))!, 'CANCELLED');
    });
  }

  /** Title, description and stage can be written freely; any stage-to-stage move is allowed. */
  updateTask(taskId: string, patch: { title?: string; description?: string | null; stage?: Stage }, factoryUid?: string): Promise<Task> {
    return this.lock(async () => {
      let task = await this.liveTask(taskId, factoryUid);
      if (patch.title !== undefined && !patch.title.trim()) throw new ApiError(400, 'invalid_request', '`title` must not be empty');
      if (patch.title !== undefined || patch.description !== undefined) {
        task = await this.store.tasks.update(taskId, {
          title: patch.title?.trim() ?? task.title, updatedAt: now(),
          description: patch.description === undefined ? task.description : patch.description?.trim() || undefined,
        });
        this.emit({ type: 'task', task });
      }
      return patch.stage ? this._setStage(task, patch.stage) : task;
    });
  }

  /** Soft delete. Runs, artifacts and the conversation stay; the conversation can be bound to a new task. */
  deleteTask(taskId: string, factoryUid?: string): Promise<void> {
    return this.lock(async () => {
      const task = await this.liveTask(taskId, factoryUid);
      const next = await this.store.tasks.update(task.id, { deletedAt: now(), updatedAt: now() });
      for (const item of await this.store.attention.list({ taskId, status: 'OPEN' }))
        this.emit({ type: 'attention', item: await this.store.attention.update(item.id, { status: 'RESOLVED', resolvedAt: now(), resolution: { action: 'dismiss', by: 'factory' } }) });
      this.emit({ type: 'task', task: next });
    });
  }

  /**
   * Binds a task to an existing conversation (Warp's `POST /factory/{uid}/tasks`). Dispatching a
   * run already creates its task, so this is for a conversation whose task was deleted. The new
   * task takes over the conversation's runs and keeps working in the same workspace.
   */
  bindTask(factoryUid: string, req: { title: string; conversationId: string; description?: string | null; stage?: Stage }, by?: Principal): Promise<Task> {
    return this.lock(async () => {
      if (!req.title?.trim()) throw new ApiError(400, 'invalid_request', '`title` is required and must not be empty');
      if (!req.conversationId) throw new ApiError(400, 'invalid_request', '`conversation_id` is required');
      const root = (await this.store.runs.list({ conversationId: req.conversationId }))[0];
      if (!root || root.factoryUid !== factoryUid || root.parentRunId) throw new ApiError(400, 'invalid_request', `conversation "${req.conversationId}" is not a top-level conversation of this factory`);
      const bound = await this.store.tasks.list({ conversationId: req.conversationId });
      if (bound.some((t) => !t.deletedAt)) throw new ApiError(409, 'conflict', 'the conversation is already bound to a live task');
      const previous = bound.at(-1);
      const ts = now();
      const task = await this.store.tasks.insert({
        id: mintUid(), factoryUid, conversationId: req.conversationId, runId: root.id, rootRunId: root.id, title: req.title.trim(),
        description: req.description?.trim() || undefined, prompt: root.prompt, stage: req.stage ?? 'TRIAGE', source: root.source,
        ticketRef: previous?.ticketRef, ticketUrl: previous?.ticketUrl, workspaceId: previous ? previous.workspaceId ?? previous.id : undefined,
        createdBy: by ?? this.owner, createdAt: ts, updatedAt: ts,
      });
      if (!task.ticketRef) await this.store.tasks.update(task.id, { ticketRef: `adhoc:${task.id}` });
      for (const run of await this.store.runs.list({ rootRunId: root.id })) await this.store.runs.update(run.id, { taskId: task.id });
      if (previous) {
        for (const m of await this.store.thread.list({ taskId: previous.id })) await this.store.thread.update(m.id, { taskId: task.id });
        for (const a of await this.store.artifacts.list({ taskId: previous.id })) await this.store.artifacts.update(a.id, { taskId: task.id });
      }
      const fresh = (await this.store.tasks.get(task.id))!;
      this.emit({ type: 'task', task: fresh });
      return fresh;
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

  async _setStage(wi: Task, stage: Stage): Promise<Task> {
    if (wi.stage === stage) return wi;
    const terminal = TERMINAL_STAGES.includes(stage);
    const next = await this.store.tasks.update(wi.id, { stage, updatedAt: now(), completedAt: terminal ? now() : undefined });
    this.emit({ type: 'task', task: next });
    if (terminal) {
      for (const item of await this.store.attention.list({ taskId: wi.id, status: 'OPEN' })) {
        const closed = await this.store.attention.update(item.id, { status: 'RESOLVED', resolvedAt: now(), resolution: { action: 'dismiss', by: 'factory' } });
        this.emit({ type: 'attention', item: closed });
      }
    }
    if (wi.source.provider !== 'factory' && wi.source.kind !== 'benchmark') {
      await this._handleEvent(wi.factoryUid, {
        provider: 'factory', event: 'work_item_stage_changed', attrs: { stages: stage },
        summary: `Task ${wi.id} "${wi.title}" moved to ${stage}`, payload: { task_uid: wi.id, work_item_id: wi.id, title: wi.title, stage, previous_stage: wi.stage },
      });
    }
    return next;
  }

  async _attention(run: RunRecord, kind: AttentionKind, title: string, body: string, extra: Partial<AttentionItem> = {}) {
    const item = await this.store.attention.insert({
      id: newId('att'), factoryUid: run.factoryUid, taskId: run.taskId, runId: run.id, kind, title, body, status: 'OPEN', createdAt: now(), ...extra,
    });
    this.emit({ type: 'attention', item });
    // A run that was only waiting for its child runs is now waiting for a person.
    if (GATING.includes(kind) && run.state === 'WAITING') this.emit({ type: 'run', run: publicRun(await this.store.runs.update(run.id, { state: 'BLOCKED', updatedAt: now() })) });
    return item;
  }

  async _artifact(run: RunRecord, a: Pick<Artifact, 'kind' | 'title'> & Partial<Artifact>): Promise<Artifact> {
    const existing = (await this.store.artifacts.list({ taskId: run.taskId })).find(
      (x) => x.kind === a.kind && ((a.url && x.url === a.url) || (!a.url && a.repo && x.repo === a.repo && x.branch === a.branch && x.path === a.path)),
    );
    const artifact = existing
      ? await this.store.artifacts.update(existing.id, { ...a, id: existing.id })
      : await this.store.artifacts.insert({ id: newId('art'), factoryUid: run.factoryUid, taskId: run.taskId, runId: run.id, state: 'OPEN', createdAt: now(), ...a });
    this.emit({ type: 'artifact', artifact });
    if (!existing && artifact.kind === 'PULL_REQUEST') void Promise.all([this.github.adopt(run, artifact), this.forges.adopt(run, artifact)]).catch(() => undefined);
    return artifact;
  }

  /**
   * Evidence an agent uploaded: a screenshot (any image) or a file such as a screen recording.
   * It becomes an output of the task, and is listed on the task's pull request.
   */
  attachFile(runId: string, f: { filename: string; mimeType?: string; data: Buffer; title?: string; description?: string }): Promise<Artifact> {
    return this.lock(async () => {
      const run = await this.store.runs.get(runId);
      if (!run) throw notFound(`run "${runId}"`);
      if (!f.data.length) throw new ApiError(400, 'invalid_request', 'the file is empty');
      if (f.data.length > this.cfg.artifacts.maxBytes) throw new ApiError(400, 'invalid_request', `the file is larger than ${Math.round(this.cfg.artifacts.maxBytes / 1024 / 1024)} MB`);
      const filename = path.basename(f.filename || 'file').replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'file';
      const mimeType = f.mimeType && f.mimeType !== 'application/octet-stream' ? f.mimeType : MIME_BY_EXT[path.extname(filename).toLowerCase()] ?? 'application/octet-stream';
      const id = newUuid();
      await this.blobs.put(id, f.data);
      const artifact = await this.store.artifacts.insert({
        id, factoryUid: run.factoryUid, taskId: run.taskId, runId: run.id, kind: mimeType.startsWith('image/') ? 'SCREENSHOT' : 'FILE', title: f.title?.trim() || filename, description: f.description?.trim() || undefined,
        filename, mimeType, sizeBytes: f.data.length, public: this.cfg.artifacts.attachmentMode === 'embed', state: 'OPEN', createdAt: now(),
      });
      this.emit({ type: 'artifact', artifact });
      void this.github.evidence(run.taskId).catch(() => undefined);
      return artifact;
    });
  }

  /** A URL that downloads an evidence file without credentials until it expires. */
  artifactUrl(a: Artifact, ttlSeconds = 3600): { url: string; expiresAt: string } {
    const base = `${this.cfg.publicUrl}/api/v1/agent/artifacts/${a.id}/content`;
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    return { url: `${base}?exp=${exp}&sig=${createHmac('sha256', this.signingKey).update(`${a.id}:${exp}`).digest('hex')}`, expiresAt: new Date(exp * 1000).toISOString() };
  }
  verifyArtifactUrl(id: string, exp: string | undefined, sig: string | undefined): boolean {
    if (!exp || !sig || Number(exp) * 1000 < Date.now()) return false;
    const want = createHmac('sha256', this.signingKey).update(`${id}:${exp}`).digest('hex');
    return want.length === sig.length && timingSafeEqual(Buffer.from(want), Buffer.from(sig));
  }

  /** `system` is set when the factory itself settles an item (a definition change merged on the code host). */
  resolveAttention(id: string, req: ResolveAttentionRequest, by?: Principal, system = false): Promise<AttentionItem> {
    return this.lock(async () => {
      const who = system ? 'factory' : (by ?? this.owner).displayName ?? 'you';
      const item = await this.store.attention.get(id);
      if (!item) throw notFound(`attention item "${id}"`);
      if (item.status === 'RESOLVED') return item;
      const msg = req.message?.trim();
      const allowed: Record<AttentionKind, string[]> = {
        QUESTION: ['answer', 'dismiss'], SPEC_REVIEW: ['approve', 'request_changes', 'dismiss'],
        PR_REVIEW: ['merged', 'request_changes', 'closed', 'dismiss'], DEFINITION_REVIEW: ['approve', 'request_changes', 'dismiss', ...(system ? ['merged'] : [])], BLOCKED: ['dismiss'], FAILED: ['dismiss'],
      };
      if (!allowed[item.kind].includes(req.action)) throw new ApiError(400, 'invalid_request', `action "${req.action}" does not apply to a ${item.kind} item`);
      if ((req.action === 'answer' || req.action === 'request_changes') && !msg) throw new ApiError(400, 'invalid_request', '`message` is required for this action');

      let reply: string | undefined;
      if (req.action === 'answer') reply = `Answer to "${item.title}":\n${msg}`;
      else if (req.action === 'approve' && item.kind === 'DEFINITION_REVIEW') {
        // "Approve & merge": the branch is merged into production. A conflict or a 422 leaves the item open.
        const p = item.proposal!;
        if ('branch' in p) this.defs.merge(this.factory(item.factoryUid), p, by, msg);
        else {
          const legacy = p as unknown as { files: DefinitionFile[]; deleted: string[] };
          this.saveFiles(item.factoryUid, legacy.files ?? [], legacy.deleted ?? [], { by, message: `Apply definition change: ${item.title}` });
        }
        reply = `The definition change was approved and merged.${msg ? `\nNote from the approver: ${msg}` : ''}`;
      } else if (req.action === 'merged' && item.kind === 'DEFINITION_REVIEW') reply = 'The definition change was merged and is now in effect.';
      else if (req.action === 'approve') reply = `The spec is approved. Proceed with implementation.${msg ? `\nNote from the approver: ${msg}` : ''}`;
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
      const resolved = await this.store.attention.update(id, { status: 'RESOLVED', resolvedAt: now(), resolution: { action: req.action, message: msg, by: system ? 'factory' : 'you' } });
      this.emit({ type: 'attention', item: resolved });
      if (reply) {
        await this._say(item.taskId, system ? 'system' : 'human', who, system ? 'event' : 'message', req.action === 'answer' ? msg! : reply);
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

  async home(q: { status?: string; factory?: string; q?: string; createdBy?: string }): Promise<{ rows: HomeRow[]; counts: Record<string, number> }> {
    const items = await this.store.tasks.list(q.factory ? { factoryUid: q.factory } : {}, { desc: true, limit: 500 });
    const counts: Record<string, number> = { WAITING_ON_YOU: 0, ACTIVE: 0, COMPLETE: 0, BLOCKED: 0, FAILED: 0 };
    const rows: HomeRow[] = [];
    const needle = q.q?.toLowerCase();
    for (const task of items) {
      if (task.source.kind === 'benchmark' || task.deletedAt) continue;
      // Work nobody in particular started (an automation, a webhook) belongs to the owner's Home.
      if (q.createdBy && (task.createdBy?.uid ?? this.owner.uid) !== q.createdBy) continue;
      if (needle && !`${task.title} ${task.prompt} ${task.id}`.toLowerCase().includes(needle)) continue;
      const runs = await this.store.runs.list({ taskId: task.id });
      const rootRun = runs.find((r) => r.id === task.rootRunId);
      if (!rootRun) continue;
      const attention = await this.store.attention.list({ taskId: task.id, status: 'OPEN' });
      const active = runs.some((r) => (ACTIVE as readonly string[]).includes(r.state));
      const status: HomeRow['status'] = attention.some((a) => GATING.includes(a.kind)) ? 'WAITING_ON_YOU'
        : attention.some((a) => a.kind === 'FAILED') || (rootRun.state === 'FAILED' && !active) ? 'FAILED'
        : attention.some((a) => a.kind === 'BLOCKED') ? 'BLOCKED'
        : TERMINAL_STAGES.includes(task.stage) || !active ? 'COMPLETE' : 'ACTIVE';
      counts[status]++;
      if (!q.status || q.status === status) rows.push({ task, rootRun: publicRun(rootRun), attention, status, costUsd: runs.reduce((s, r) => s + r.costUsd, 0) });
    }
    return { rows, counts };
  }

  // ================================================================ automations

  /** `skipTasks`: tasks that were already told about this event and must not be continued by it again. */
  handleEvent(uid: string, ev: FactoryEvent, o: { skipTasks?: Set<string> } = {}) {
    return this.lock(() => this._handleEvent(uid, ev, o.skipTasks));
  }

  async _handleEvent(uid: string, ev: FactoryEvent, skipTasks?: Set<string>): Promise<AutomationFire[]> {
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
        const existing = await this._openTaskFor(uid, ev);
        if (existing && skipTasks?.has(existing.id)) continue;
        const root = existing ? await this.store.runs.get(existing.rootRunId) : undefined;
        if (existing && root && root.agentName === target && root.state !== 'CANCELLED') {
          // The event is about work the factory already owns: continue it instead of starting over.
          await this._post(root.id, `${ev.provider}:${ev.event}`, eventPrompt(au.prompt, ev));
          await this._say(existing.id, 'system', `${ev.provider}:${ev.event}`, 'event', ev.summary);
          // A person's comment on the thread is the answer to a question the task was waiting on.
          if (ev.attrs.is_bot !== true && typeof ev.attrs.text === 'string' && ev.attrs.text.trim()) {
            for (const item of (await this.store.attention.list({ taskId: existing.id, status: 'OPEN' })).filter((a) => a.kind === 'QUESTION'))
              this.emit({ type: 'attention', item: await this.store.attention.update(item.id, { status: 'RESOLVED', resolvedAt: now(), resolution: { action: 'answer', message: ev.attrs.text.trim(), by: 'you' } }) });
          }
          Object.assign(fire, { runId: root.id, taskId: existing.id, continued: true });
        } else {
          const { run, task } = await this._dispatch(uid, {
            prompt: eventPrompt(au.prompt, ev), agent: target, automation: au.name, threadText: ev.summary,
            source: { kind: 'automation', provider: ev.provider, event: ev.event, automation: au.name, ref: ev.ref, url: ev.url, actor: ev.actor },
          });
          Object.assign(fire, { runId: run.id, taskId: task.id });
        }
      } catch (e) {
        fire.summary = `${ev.summary} — failed to start: ${(e as Error).message}`;
      }
      fires.push(await this.store.fires.insert(fire));
    }
    return fires;
  }

  async _openTaskFor(uid: string, ev: FactoryEvent): Promise<Task | undefined> {
    const open = (w: Task | undefined) => (w && !TERMINAL_STAGES.includes(w.stage) ? w : undefined);
    if (ev.ref) {
      const hit = (await this.store.tasks.list({ factoryUid: uid, ticketRef: ev.ref }, { desc: true })).find((w) => open(w));
      if (hit) return hit;
    }
    if (ev.url) {
      for (const a of await this.store.artifacts.list({ factoryUid: uid, url: ev.url })) {
        const w = open(await this.store.tasks.get(a.taskId));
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
      const { run, task } = await this._dispatch(uid, {
        prompt: eventPrompt(au.prompt, ev), agent: target, automation: au.name, threadText: ev.summary, title: au.doc.displayName ?? au.name,
        source: { kind: 'automation', provider: ev.provider, event: ev.event, automation: au.name },
      });
      Object.assign(fire, { runId: run.id, taskId: task.id });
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
    const secret = this.secrets.get(hook.doc.secretName);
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

  async _buildJudgeJob(score: ScoreRecord): Promise<JudgeJob> {
    const run = await this.store.runs.get(score.runId);
    if (!run) throw new Error('the scored run no longer exists');
    const parts = [renderTranscript(run, await this.store.listEvents(run.id))];
    if (score.spec.includeDescendants) {
      const all = await this.store.runs.list({ taskId: run.taskId });
      const descendants = (parent: string): RunRecord[] => all.filter((r) => r.parentRunId === parent).flatMap((r) => [r, ...descendants(r.id)]);
      for (const child of descendants(run.id)) parts.push(renderTranscript(child, await this.store.listEvents(child.id), 20_000));
    }
    const custom = this.cfg.harness.force ? undefined : harnessForCustom(this.cfg, score.spec.model);
    const harness = custom ?? resolveHarness(this.cfg, 'oz');
    const def = this.factories.get(score.factoryUid)?.definition;
    const inference = custom || (harness === 'native' && !this.cfg.harness.force) ? resolveInference(this.cfg, score.spec.model, (n) => this.secrets.get(n)) : undefined;
    // A scorer with secrets or MCP servers judges as an agent: it gets those, and read-only factory tools for this run.
    let agent: JudgeJob['agent'];
    if (score.spec.agent) {
      const token = randomBytes(24).toString('hex');
      await this.store.setKv(`judge:${token}`, score.id);
      const env: Record<string, string> = {};
      for (const name of score.spec.agent.secrets) {
        const v = this.secrets.get(name);
        if (v !== undefined) env[name] = v;
      }
      const substitute = (v: unknown): unknown =>
        typeof v === 'string' ? v.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, n) => this.secrets.get(n) ?? '')
          : Array.isArray(v) ? v.map(substitute)
          : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x)])) : v;
      const runner = score.spec.agent.runner ? def?.runners.find((r) => r.name === score.spec.agent!.runner) : undefined;
      agent = {
        env, mcpServers: substitute(Object.fromEntries(Object.entries(score.spec.agent.mcpServers).filter(([, s]) => !(s as { warpId?: string }).warpId))) as Record<string, unknown>,
        mcp: { url: `${this.cfg.publicUrl}/api/v1/mcp`, token },
        sandbox: runner ? { image: runner.doc.platform?.linux?.dockerImage ?? undefined } : undefined,
      };
    }
    return {
      kind: 'judge', scoreId: score.id, harness: KNOWN_HARNESSES.includes(harness) ? harness : 'claude', model: inference?.model ?? score.spec.model, inference, agent,
      labels: score.spec.labels.map((l) => l.value), ...judgePrompt(score.spec, parts.join('\n\n')),
      // Benchmark trials have a workspace of their own, so the judge also sees what changed in it.
      workspace: score.trialId ? { workspaceId: run.taskId, repositories: (def?.factory.repositories ?? []).map((r) => r.name) } : undefined,
    };
  }

  finishJudge(scoreId: string, result: JudgeResult): Promise<void> {
    return this.lock(() => this._finishJudge(scoreId, result));
  }

  async _finishJudge(scoreId: string, r: JudgeResult) {
    if (scoreId.startsWith('narrative:')) return this.improve.finishNarrative(scoreId.slice('narrative:'.length), r);
    const score = await this.store.scores.get(scoreId);
    if (!score) return;
    // An agent judge's access to the factory ends with its verdict.
    for (const key of Object.keys(await this.store.listKv('judge:'))) if ((await this.store.getKv(key)) === scoreId) await this.store.deleteKv(key);
    const label = score.spec.labels.find((l) => l.value === r.label);
    const done = { finishedAt: now(), costUsd: r.costUsd, toolCalls: r.toolCalls };
    const next = !r.ok || !label
      ? await this.store.scores.update(scoreId, { ...done, state: 'ERROR', error: r.error ?? `the judge returned an unknown label "${r.label}"` })
      : await this.store.scores.update(scoreId, { ...done, state: 'DONE', label: label.value, score: label.score, passed: label.score >= score.spec.passingScore, reasoning: r.reasoning });
    this.emit({ type: 'score', score: publicScore(next) });
    await this.improve.onScore(next, r.evidence);
  }
}
