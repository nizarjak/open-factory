/**
 * App API (`/api/v1/app/…`): what the dashboard needs beyond Warp's published Platform API —
 * threads, live events, human gates, definition files and their history, automation activity.
 * Warp's own web app gets these from endpoints it does not document, so the shapes here are
 * this project's; they embed the Platform API's objects wherever one exists.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type * as W from '../../api/types.js';
import { ApiError, KNOWN_HARNESSES, type LoadedFactory } from '../../core/engine.js';
import type { MemoryRecord } from '../../core/memory.js';
import { type TeamPolicy, parsePolicy } from '../../core/policy.js';
import type { UserRecord } from '../../core/store.js';
import { mintUid } from '../../core/uid.js';
import type { RunRecord } from '../../core/store.js';
import type { LiveEvent } from '../../core/types.js';
import { CORRECTNESS_SCORER } from '../../core/types.js';
import { resolveExecution } from '../../definition/load.js';
import { OPTIONAL_AGENTS, TEMPLATE_AGENTS, scaffold } from '../../definition/template.js';
import { git, workspaceDir } from '../../worker/workspace.js';
import { bad, json, need, oneOf, paginate } from '../http.js';
import {
  artifactWire, creator, definitionWire, deliveryWire, eventWire, fireWire, inboxWire, runScoreWire, runWire, taskDetailWire, taskWire, threadWire,
} from '../wire.js';
import type { RouteContext } from './platform.js';

export function appRoutes(api: Hono, { engine, version, principal, access }: RouteContext) {
  const { store, cfg } = engine;
  const factoryOf = (c: Context): LoadedFactory => engine.factory(c.req.param('uid') ?? '');

  api.get('/app/info', (c) => {
    const info: W.ServerInfo = {
      version, mode: cfg.mode, team_uid: engine.teamUid, user: creator(principal(c))!, harnesses: KNOWN_HARNESSES, efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      default_harness: cfg.harness.force ?? cfg.harness.default, auth_required: !!cfg.apiKey,
    };
    return c.json(info);
  });
  // ================================================================ users and API keys

  const userView = (u: UserRecord): W.UserView => ({ uid: u.id, display_name: u.displayName, email: u.email, admin: u.admin, service_account: !!u.serviceAccount, created_at: u.createdAt });
  api.get('/app/me', async (c) => {
    const me = principal(c);
    const res: W.MeResponse = { user: creator(me)!, team_uid: engine.teamUid, team_role: await access.role(me, '*'), auth_required: !!cfg.apiKey };
    return c.json(res);
  });
  api.get('/app/users', async (c) => c.json({ users: (await store.users.list()).map(userView) }));
  api.post('/app/users', async (c) => {
    const b = await json<W.UserRequest>(c);
    if (!b.display_name?.trim()) bad('`display_name` is required');
    const email = b.email?.trim().toLowerCase() || undefined;
    if (email && (await store.users.list({ email })).length) throw new ApiError(409, 'conflict', `a user with the email ${email} already exists`);
    return c.json(userView(await store.users.insert({ id: mintUid(), displayName: b.display_name!.trim(), email, admin: !!b.admin, serviceAccount: !!b.service_account, createdAt: new Date().toISOString() })), 201);
  });
  api.patch('/app/users/:uid', async (c) => {
    const u = need(await store.users.get(c.req.param('uid')), 'user');
    const b = await json<W.UserRequest>(c);
    if (b.admin === false && u.admin && (await store.users.list()).filter((x) => x.admin).length === 1) throw new ApiError(409, 'conflict', 'the team needs at least one admin');
    return c.json(userView(await store.users.update(u.id, { displayName: b.display_name?.trim() || u.displayName, email: b.email === undefined ? u.email : b.email?.trim().toLowerCase() || undefined, admin: b.admin ?? u.admin })));
  });
  api.delete('/app/users/:uid', async (c) => {
    const u = need(await store.users.get(c.req.param('uid')), 'user');
    if (u.id === engine.owner.uid) throw new ApiError(409, 'conflict', 'the owner of the server cannot be removed');
    for (const k of await store.apiKeys.list({ userUid: u.id })) await store.apiKeys.delete(k.id);
    for (const r of await store.roles.list({ userUid: u.id })) await store.roles.delete(r.id);
    await store.users.delete(u.id);
    return c.body(null, 204);
  });
  // Keys: an admin manages anyone's (the rule above); `me` is the caller's own.
  const keysOf = async (uid: string) => (await store.apiKeys.list({ userUid: uid })).map((k): W.ApiKeyView => ({ id: k.id, name: k.name, prefix: k.prefix, created_at: k.createdAt, last_used_at: k.lastUsedAt }));
  api.get('/app/users/:uid/api-keys', async (c) => c.json({ keys: await keysOf(need(await store.users.get(c.req.param('uid')), 'user').id) }));
  api.post('/app/users/:uid/api-keys', async (c) => {
    const u = need(await store.users.get(c.req.param('uid')), 'user');
    const k = await access.issueKey(u.id, (await json<{ name?: string }>(c)).name ?? '');
    // The token is shown once; only its hash is kept.
    return c.json({ id: k.id, prefix: k.prefix, token: k.token }, 201);
  });
  api.delete('/app/users/:uid/api-keys/:id', async (c) => {
    const k = need(await store.apiKeys.get(c.req.param('id')), 'API key');
    if (k.userUid !== c.req.param('uid')) throw new ApiError(404, 'resource_not_found', 'API key not found');
    await store.apiKeys.delete(k.id);
    return c.body(null, 204);
  });
  api.get('/app/me/api-keys', async (c) => c.json({ keys: await keysOf(principal(c).uid) }));
  api.post('/app/me/api-keys', async (c) => {
    const k = await access.issueKey(principal(c).uid, (await json<{ name?: string }>(c)).name ?? '');
    return c.json({ id: k.id, prefix: k.prefix, token: k.token }, 201);
  });
  api.delete('/app/me/api-keys/:id', async (c) => {
    const k = need(await store.apiKeys.get(c.req.param('id')), 'API key');
    if (k.userUid !== principal(c).uid) throw new ApiError(404, 'resource_not_found', 'API key not found');
    await store.apiKeys.delete(k.id);
    return c.body(null, 204);
  });

  /** What is connected: the GitHub App for the whole server, and a Slack app per factory. */
  api.get('/app/integrations', async (c) => c.json({
    github: await engine.github.status(), ...engine.trackers.status(), ...engine.forges.status(), ...engine.teams.status(),
    slack: await Promise.all(engine.listFactories().map(async (f) => ({ factory_uid: f.uid, factory_name: f.definition?.factory.name ?? f.uid, ...(await engine.slack.statusOf(f)) }))),
  }));
  api.get('/app/factory/:uid/integrations/slack', async (c) => c.json(await engine.slack.statusOf(factoryOf(c))));
  api.put('/app/factory/:uid/integrations/slack', async (c) => {
    const body = await json<{ bot_token: string; signing_secret: string }>(c);
    return c.json(await engine.slack.connect(factoryOf(c), body.bot_token, body.signing_secret));
  });
  api.delete('/app/factory/:uid/integrations/slack', async (c) => {
    await engine.slack.disconnect(factoryOf(c));
    return c.body(null, 204);
  });

  // ================================================================ memory

  const memoryView = (m: MemoryRecord, store: string, relevance?: number): W.MemoryView => ({
    id: m.id, store_uid: m.storeUid, store, title: m.title, text: m.text, tags: m.tags, run_id: m.runId, agent: m.agent, author: m.author, created_at: m.createdAt, updated_at: m.updatedAt,
    relevance: relevance === undefined ? undefined : Math.round(relevance * 100) / 100,
  });
  const storeViews = async (uid: string): Promise<W.MemoryStoreView[]> =>
    (await engine.memory.stores(uid)).map((s) => ({ uid: s.store.id, name: s.store.name, description: s.store.description, access: s.access, instructions: s.instructions, automatic: s.automatic, owner_type: s.store.ownerType }));
  /** A factory's memory: its stores and what is in them; `q` searches instead of listing. */
  api.get('/app/factory/:uid/memory', async (c) => {
    const f = factoryOf(c);
    const q = c.req.query('q');
    const memories = q ? (await engine.memory.search(f.uid, q, Number(c.req.query('limit')) || 10)).map((h) => memoryView(h.memory, h.store, h.score)) : (await engine.memory.list(f.uid)).map((x) => memoryView(x.memory, x.store));
    return c.json({ stores: await storeViews(f.uid), memories });
  });
  api.post('/app/factory/:uid/memory', async (c) => {
    const f = factoryOf(c);
    const b = await json<W.MemoryRequest>(c);
    const m = await engine.memory.write(f.uid, { text: b.text, title: b.title, tags: b.tags, storeUid: b.store_uid, author: principal(c).displayName ?? principal(c).uid });
    return c.json(memoryView(m, ''), 201);
  });
  api.delete('/app/factory/:uid/memory/:id', async (c) => {
    await engine.memory.delete(factoryOf(c).uid, c.req.param('id'));
    return c.body(null, 204);
  });
  // Team stores, shared between factories by attaching them with an access level and instructions.
  api.get('/app/memory-stores', async (c) => c.json({ stores: (await store.memoryStores.list()).filter((s) => !s.factoryUid).map((s) => ({ uid: s.id, name: s.name, description: s.description, created_at: s.createdAt })) }));
  api.post('/app/memory-stores', async (c) => {
    const b = await json<{ name: string; description?: string }>(c);
    const s = await engine.memory.createStore(b.name, b.description);
    return c.json({ uid: s.id, name: s.name, description: s.description, created_at: s.createdAt }, 201);
  });
  api.put('/app/factory/:uid/memory-stores/:store_uid', async (c) => {
    const f = factoryOf(c);
    const b = await json<{ access: 'read_write' | 'read_only'; instructions: string }>(c);
    await engine.memory.attach(f.uid, c.req.param('store_uid'), b.access ?? 'read_write', b.instructions);
    return c.json({ stores: await storeViews(f.uid) });
  });
  api.delete('/app/factory/:uid/memory-stores/:store_uid', async (c) => {
    await engine.memory.detach(factoryOf(c).uid, c.req.param('store_uid'));
    return c.body(null, 204);
  });

  // ================================================================ insights and audit

  api.get('/app/factory/:uid/insights', async (c) => {
    const insights = (await engine.insights.list(factoryOf(c).uid)).map((i): W.InsightView => ({ id: i.id, kind: i.kind, severity: i.severity, title: i.title, detail: i.detail, run_ids: i.runIds, fix: i.fix }));
    return c.json({ insights });
  });
  /** "Auto-fix": starts the work that addresses an insight (a self-improvement run, or a task). */
  api.post('/app/factory/:uid/insights/:id/fix', async (c) => {
    const r = await engine.insights.fix(factoryOf(c).uid, c.req.param('id'), principal(c));
    return c.json({ kind: r.kind, task_uids: r.taskIds }, 201);
  });
  /** The audit trail, newest first. Admins see everyone's; others see their own. */
  api.get('/app/audit', async (c) => {
    const me = principal(c);
    const admin = (await access.role(me, '*')) === 'ADMIN';
    const only = c.req.query('factory_uid');
    const actor = admin ? c.req.query('actor_uid') : me.uid;
    const rows = await store.audit.list({ actorUid: actor || undefined, factoryUid: only ? engine.factory(only).uid : undefined }, { desc: true, limit: 2000 });
    const page = paginate(rows, { c, sortBy: 'at', desc: true, key: (x) => x.ts, id: (x) => x.id });
    return c.json({ entries: page.items.map((a): W.AuditEntry => ({ id: a.id, at: a.ts, actor: { uid: a.actorUid, display_name: a.actorName, type: a.actorType }, method: a.method, path: a.path, status: a.status, factory_uid: a.factoryUid })), page_info: page.page_info });
  });

  // ================================================================ team policy

  const policyView = (p: TeamPolicy): W.TeamPolicyView => ({ disabled_harnesses: p.disabledHarnesses, allowed_models: p.allowedModels, denied_models: p.deniedModels, commands: p.commands, retention_days: p.retentionDays, harnesses: KNOWN_HARNESSES.filter((h) => h !== 'mock' || cfg.harness.force === 'mock') });
  api.get('/app/policy', async (c) => c.json(policyView(await engine.policy())));
  api.put('/app/policy', async (c) => {
    const next = parsePolicy(await json<Record<string, any>>(c), await engine.policy());
    const unknown = next.disabledHarnesses.filter((h) => !KNOWN_HARNESSES.includes(h));
    if (unknown.length) bad(`unknown harness: ${unknown.join(', ')} (this server has ${KNOWN_HARNESSES.join(', ')})`);
    await engine.setPolicy(next);
    // A shorter retention applies to what is already there.
    await engine.sweepRetention();
    return c.json(policyView(next));
  });

  // ================================================================ secrets and budgets

  /** Every secret this server keeps, plus the names definitions refer to that live in the environment or nowhere. */
  api.get('/app/secrets', (c) => {
    const uses = new Map<string, W.SecretView['used_by']>();
    const use = (name: string, u: W.SecretView['used_by'][number]) => uses.set(name, [...(uses.get(name) ?? []), u]);
    for (const f of engine.listFactories()) {
      const d = f.definition;
      if (!d) continue;
      const where = { factory_uid: f.uid, factory_name: d.factory.name };
      for (const n of d.factory.secrets ?? []) use(n, { ...where, kind: 'factory', name: 'every agent' });
      for (const a of d.agents) for (const n of resolveExecution(d, a).secrets.filter((x) => !(d.factory.secrets ?? []).includes(x))) use(n, { ...where, kind: 'agent', name: a.name });
      for (const w of d.webhooks) use(w.doc.secretName, { ...where, kind: 'webhook', name: w.name });
    }
    const stored = engine.secrets.list();
    const secrets: W.SecretView[] = [
      ...stored.map((s) => ({ name: s.id, description: s.description, source: 'store' as const, created_at: s.createdAt, updated_at: s.updatedAt, used_by: uses.get(s.id) ?? [] })),
      ...[...uses].filter(([name]) => !stored.some((s) => s.id === name)).map(([name, used_by]) => ({ name, source: engine.secrets.source(name) ?? ('missing' as const), used_by })),
    ];
    return c.json({ secrets: secrets.sort((a, b) => a.name.localeCompare(b.name)) });
  });
  api.put('/app/secrets/:name', async (c) => {
    const body = await json<W.SecretRequest>(c);
    if (body.value !== undefined && typeof body.value !== 'string') bad('`value` must be a string');
    const rec = await engine.secrets.set(c.req.param('name'), body.value, { description: body.description, by: principal(c).uid });
    return c.json({ name: rec.id, description: rec.description, source: 'store', created_at: rec.createdAt, updated_at: rec.updatedAt, used_by: [] } satisfies W.SecretView);
  });
  api.delete('/app/secrets/:name', async (c) => {
    await engine.secrets.delete(c.req.param('name'));
    return c.body(null, 204);
  });

  const budgetStatus = async (): Promise<W.BudgetStatus> => {
    const b = await engine.budgets();
    return { period_start: b.periodStart, team: { limit_usd: b.team.limit, spent_usd: b.team.spent }, users: b.users.map((u) => ({ uid: u.uid, display_name: u.displayName, limit_usd: u.limit, spent_usd: u.spent })) };
  };
  api.get('/app/budgets', async (c) => c.json(await budgetStatus()));
  api.put('/app/budgets', async (c) => {
    const body = await json<W.BudgetRequest>(c);
    await engine.setBudgets({ team: body.team_monthly_usd, users: body.users });
    return c.json(await budgetStatus());
  });

  // ================================================================ live events

  const live = async (e: LiveEvent): Promise<W.LiveEvent | undefined> => {
    switch (e.type) {
      case 'run': return { type: 'run', run: runWire(engine, e.run as RunRecord) };
      case 'run_event': return { type: 'run_event', run_id: e.runId, event: eventWire(e.event) };
      case 'task': return e.task.source.kind === 'benchmark' ? undefined : { type: 'task', task: taskWire(engine, e.task), deleted: e.task.deletedAt ? true : undefined };
      case 'thread': return { type: 'thread', message: threadWire(e.message) };
      case 'attention': return { type: 'notification', item: await inboxWire(engine, e.item) };
      case 'artifact': return { type: 'artifact', artifact: artifactWire(engine, e.artifact) };
      case 'score': return { type: 'score', run_id: e.score.runId, factory_uid: e.score.factoryUid, scorer_uid: engine.improve.scorerUid(e.score.factoryUid, e.score.scorer, e.score.scorer === CORRECTNESS_SCORER ? 'benchmark_task_correctness' : 'user') };
      case 'benchmark': return { type: 'benchmark', factory_uid: e.factoryUid, benchmark_run_uid: e.benchmarkRunId };
      case 'self_improvement': return { type: 'self_improvement', factory_uid: e.factoryUid };
      case 'factory': return { type: 'factory', uid: e.uid };
    }
  };
  api.get('/app/events', (c) =>
    streamSSE(c, async (stream) => {
      const pending: LiveEvent[] = [];
      let wake: (() => void) | undefined;
      const onLive = (e: LiveEvent) => {
        pending.push(e);
        wake?.();
      };
      engine.live.on('live', onLive);
      let open = true;
      stream.onAbort(() => {
        open = false;
        wake?.();
      });
      await stream.writeSSE({ event: 'ready', data: '{}' });
      while (open) {
        if (!pending.length) await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, 15_000); });
        wake = undefined;
        if (!open) break;
        if (!pending.length) await stream.writeSSE({ event: 'ping', data: '{}' });
        for (const e of pending.splice(0)) {
          const out = await live(e).catch(() => undefined);
          if (out) await stream.writeSSE({ data: JSON.stringify(out) });
        }
      }
      engine.live.off('live', onLive);
    }),
  );

  // ================================================================ home, tasks, runs

  api.get('/app/home', async (c) => {
    const only = c.req.query('factory_uid');
    // Home is personal, as in Warp: the work you started. `scope=team` shows everyone's.
    const mine = oneOf(c, 'scope', ['mine', 'team'] as const, 'mine') === 'mine' ? principal(c).uid : undefined;
    const { rows, counts } = await engine.home({ status: c.req.query('status') || undefined, factory: only ? engine.factory(only).uid : undefined, q: c.req.query('q') || undefined, createdBy: mine });
    const res: W.HomeResponse = {
      counts,
      rows: await Promise.all(rows.map(async (r) => ({
        task: taskWire(engine, r.task, { ticket: true }), root_run: runWire(engine, r.rootRun as RunRecord), status: r.status, cost_usd: r.costUsd,
        notifications: await Promise.all(r.attention.map((a) => inboxWire(engine, a, { task: r.task }))),
      }))),
    };
    return c.json(res);
  });

  api.get('/app/tasks/:task_uid', async (c) => {
    const task = await engine.liveTask(c.req.param('task_uid'));
    const artifacts = await store.artifacts.list({ taskId: task.id });
    const res: W.TaskDetail = {
      task: await taskDetailWire(engine, task),
      runs: (await store.runs.list({ taskId: task.id })).map((r) => runWire(engine, r)),
      thread: (await store.thread.list({ taskId: task.id })).map(threadWire),
      notifications: await Promise.all((await store.attention.list({ taskId: task.id })).map((a) => inboxWire(engine, a, { task }))),
      artifacts: artifacts.map((a) => artifactWire(engine, a)),
    };
    return c.json(res);
  });
  api.post('/app/tasks/:task_uid/messages', async (c) => {
    const out = await engine.taskMessage(c.req.param('task_uid'), (await json<{ message: string }>(c)).message, principal(c));
    return c.json({ followup_id: out.followupId, outcome: out.outcome });
  });

  api.get('/app/runs/:run_id', async (c) => {
    const run = need(await store.runs.get(c.req.param('run_id')), 'run');
    const task = await store.tasks.get(run.taskId);
    const res: W.RunDetail = {
      run: runWire(engine, run, (await store.artifacts.list({ taskId: run.taskId })).filter((a) => a.runId === run.id)),
      task: task && !task.deletedAt ? await taskDetailWire(engine, task) : null,
      children: (await store.runs.list({ parentRunId: run.id })).map((r) => runWire(engine, r)),
      events: (await store.listEvents(run.id, Number(c.req.query('since') ?? 0) || 0)).map(eventWire),
      scores: (await store.scores.list({ runId: run.id }, { desc: true })).map((s) => runScoreWire(engine, s, run)),
    };
    return c.json(res);
  });

  // ================================================================ notifications (human gates)

  api.get('/app/notifications', async (c) => {
    const status = oneOf(c, 'status', ['OPEN', 'RESOLVED'] as const);
    const only = c.req.query('factory_uid');
    const items = await store.attention.list({ status, factoryUid: only ? engine.factory(only).uid : undefined }, { desc: true, limit: 500 });
    const out: W.FactoryInboxItem[] = [];
    for (const a of items) {
      const task = await store.tasks.get(a.taskId);
      if (task && !task.deletedAt && task.source.kind !== 'benchmark') out.push(await inboxWire(engine, a, { task }));
    }
    return c.json({ items: out });
  });
  api.post('/app/notifications/:uid/resolve', async (c) => {
    const body = await json<W.ResolveNotificationRequest>(c);
    if (!body.action) bad('`action` is required');
    return c.json(await inboxWire(engine, await engine.resolveAttention(c.req.param('uid'), body, principal(c))));
  });
  api.post('/app/notifications/:uid/reopen', async (c) => c.json(await inboxWire(engine, await engine.markAttention(c.req.param('uid'), 'reopen'))));

  // ================================================================ definition

  /** Starting files for a new agent of each kind (the default template's), for "create agent". */
  api.get('/app/templates/agents', (c) => {
    const files = scaffold({ name: 'factory', repositories: [], agents: [...TEMPLATE_AGENTS, ...OPTIONAL_AGENTS] });
    const of = (name: string) => files.find((f) => f.path === `agents/${name}/agent.md`)?.content ?? '';
    return c.json({
      agents: [
        { kind: 'TRIAGE', label: 'Triage', suggested_name: 'triage', content: of('triage') }, { kind: 'SPEC', label: 'Spec', suggested_name: 'spec', content: of('spec') },
        { kind: 'IMPLEMENT', label: 'Code', suggested_name: 'implement', content: of('implement') }, { kind: 'REVIEW', label: 'Review', suggested_name: 'review', content: of('review') },
        { kind: 'VERIFY', label: 'Verify', suggested_name: 'verify', content: of('verify') },
        { kind: 'CUSTOM', label: 'Custom', suggested_name: 'custom-agent', content: '---\ndescription: What this agent is for\nagentType: CUSTOM\n---\nDescribe what the agent does, what it must report back, and what it must never do.\n' },
      ],
    });
  });

  api.get('/app/factory/:uid/definition', (c) => c.json(definitionWire(engine, factoryOf(c))));
  api.post('/app/factory/:uid/reload', (c) => c.json(definitionWire(engine, engine.defs.reload(factoryOf(c), { by: principal(c) }))));
  api.get('/app/factory/:uid/files', (c) => {
    const f = factoryOf(c);
    const ref = c.req.query('ref');
    return c.json({ files: ref ? engine.defs.filesAt(f, ref) : engine.listFiles(f.uid) });
  });
  /** Rejects with 422 and `diagnostics` when the result would not validate; nothing is written then. */
  api.put('/app/factory/:uid/files', async (c) => {
    const body = await json<{ files?: W.DefinitionFile[]; deleted?: string[]; message?: string }>(c);
    const f = engine.saveFiles(factoryOf(c).uid, body.files ?? [], body.deleted ?? [], { by: principal(c), message: body.message });
    return c.json(definitionWire(engine, f));
  });
  const commitWire = (x: { sha: string; message: string; author: string; committedAt: string; files: string[] }): W.DefinitionCommit => ({ sha: x.sha, message: x.message, author: x.author, committed_at: x.committedAt, files: x.files });
  api.get('/app/factory/:uid/history', (c) => {
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 50) || 50));
    return c.json({ commits: engine.defs.history(factoryOf(c), limit).map(commitWire) });
  });
  api.get('/app/factory/:uid/history/:sha', (c) => {
    const f = factoryOf(c);
    return c.json({ sha: c.req.param('sha'), diff: engine.defs.diffOf(f, c.req.param('sha')), files: engine.defs.filesAt(f, c.req.param('sha')) });
  });
  api.post('/app/factory/:uid/history/:sha/restore', (c) => c.json(definitionWire(engine, engine.defs.restore(factoryOf(c), c.req.param('sha'), principal(c)))));
  /** Tracked branches of the definition. Warp's API reads one branch at a time and has no listing. */
  api.get('/app/factory/:uid/branches', async (c) => {
    const f = factoryOf(c);
    const out = [];
    for (const rec of await store.branches.list({ factoryUid: f.uid }, { desc: true })) {
      const { state, head } = await engine.defs.observe(f, rec);
      out.push({ uid: rec.id, branch: rec.branch, state, current_head_sha: head, last_success_sha: rec.lastSuccessSha ?? null, last_synced_at: rec.lastSyncedAt ?? null, task_uid: rec.taskId, created_at: rec.createdAt });
    }
    return c.json({ branches: out });
  });

  // ================================================================ automations and webhooks

  api.post('/app/factory/:uid/events', async (c) => {
    const f = factoryOf(c);
    const b = await json(c);
    if (!b.provider || !b.event) bad('`provider` and `event` are required');
    engine.def(f.uid);
    const fires = await engine.handleEvent(f.uid, {
      provider: b.provider, event: b.event, attrs: b.attrs ?? {}, payload: b.payload, ref: b.ref, url: b.url, actor: b.actor,
      summary: b.summary ?? `Test event ${b.provider} · ${b.event}`,
    });
    return c.json({ fires: fires.map(fireWire) });
  });
  api.post('/app/factory/:uid/automations/:name/run', async (c) => {
    const f = factoryOf(c);
    const au = need(engine.def(f.uid).automations.find((a) => a.name === c.req.param('name')), 'automation');
    const fire = await engine.lock(() => engine._fireAutomation(f.uid, au, { provider: 'manual', event: 'run_now', attrs: {}, summary: `Automation "${au.name}" started manually` }));
    return c.json({ fire: fireWire(fire) });
  });
  api.get('/app/factory/:uid/automation-fires', async (c) =>
    c.json({ fires: (await store.fires.list({ factoryUid: factoryOf(c).uid, automation: c.req.query('automation') || undefined }, { desc: true, limit: 100 })).map(fireWire) }));
  api.get('/app/factory/:uid/webhook-deliveries', async (c) =>
    c.json({ deliveries: (await store.deliveries.list({ factoryUid: factoryOf(c).uid, webhook: c.req.query('webhook') || undefined }, { desc: true, limit: 100 })).map(deliveryWire) }));

  // ================================================================ self-improvement

  api.get('/app/factory/:uid/self-improvement', async (c) => {
    const s = await engine.improve.status(factoryOf(c).uid);
    const res: W.SelfImprovementStatus = {
      threshold: s.threshold, max_age_days: s.maxAgeDays, enabled_scorers: s.enabledScorers,
      agents: s.agents.map((a) => ({ agent: a.agent, unreviewed_failures: a.unreviewedFailures, oldest_failure_at: a.oldestFailureAt, due: a.due, scorers: a.scorers })),
      runs: await Promise.all(s.runs.map(async (r) => ({
        uid: r.id, factory_uid: r.factoryUid, agent: r.agent, trigger: r.trigger, task_uid: r.taskId, run_id: r.runId, failing_run_ids: r.failingRunIds, scorers: r.scorers, created_at: r.createdAt,
        task: r.task ? taskWire(engine, r.task) : undefined, proposals: await Promise.all(r.proposals.map((a) => inboxWire(engine, a, { task: r.task }))), artifacts: r.artifacts.map((a) => artifactWire(engine, a)),
      }))),
    };
    return c.json(res);
  });
  api.post('/app/factory/:uid/self-improvement/run', async (c) => c.json({ started: (await engine.improve.start(factoryOf(c).uid, 'manual')).map((r) => ({ uid: r.id, agent: r.agent, task_uid: r.taskId, run_id: r.runId })) }));

  // ================================================================ artifacts

  api.get('/app/artifacts/:uid/diff', async (c) => {
    const a = need(await store.artifacts.get(c.req.param('uid')), 'artifact');
    const no = (reason: string): W.ArtifactDiff => ({ available: false, reason });
    if (!a.repo || !a.branch) return c.json(no(a.url ? 'This change lives in a pull request; open the link to review it.' : 'The artifact has no branch recorded.'));
    const task = await store.tasks.get(a.taskId);
    const root = workspaceDir(cfg.dataDir, task?.workspaceId ?? a.taskId);
    const name = a.repo.split('/').pop()!;
    const checkout = path.join(root, name);
    const dir = fs.existsSync(checkout) ? checkout : cfg.repositories[a.repo]?.path;
    if (!dir || !fs.existsSync(dir)) return c.json(no('The repository is not available on this server; review the branch in your code host.'));
    let base = a.base;
    if (!base) base = await fs.promises.readFile(path.join(root, '.factory', `base-${name}`), 'utf8').then((s) => s.trim(), () => undefined);
    try {
      const diff = base ? await git(dir, 'diff', `${base}...${a.branch}`, ...(a.path ? ['--', a.path] : [])) : await git(dir, 'show', '--format=', a.branch, ...(a.path ? ['--', a.path] : []));
      const res: W.ArtifactDiff = { available: true, diff };
      return c.json(res);
    } catch (e) {
      return c.json(no(`git could not produce the diff: ${(e as Error).message.split('\n')[0]}`));
    }
  });

}
