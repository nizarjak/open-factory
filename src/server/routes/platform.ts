/**
 * Warp Platform API: factories, tasks, runs, inbox, roles, definition branches and the
 * definition-file schemas. Paths, parameters and bodies follow docs.warp.dev/openapi.json.
 */
import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import type * as W from '../../api/types.js';
import { STAGES } from '../../api/types.js';
import { ApiError, type Engine, type LoadedFactory } from '../../core/engine.js';
import type { RunRecord, RoleRecord } from '../../core/store.js';
import { now } from '../../core/store.js';
import type { AttentionItem, Principal, Task } from '../../core/types.js';
import { BUILTIN_POLICIES } from '../../core/network.js';
import { byUid } from '../../core/uid.js';
import { schemaDocuments } from '../../definition/jsonschema.js';
import { resolveModel } from '../../config.js';
import { modelAllowed } from '../../core/policy.js';
import YAML from 'yaml';
import { splitFrontmatter } from '../../definition/load.js';
import type { Access } from '../access.js';
import { bad, flag, json, many, manyOf, need, oneOf, paginate, problemBody, time } from '../http.js';
import {
  agentWire, artifactWire, conversationWire, eventWire, factoryWire, inboxWire, internalStates, runWire, sourceType, taskDetailWire, taskWire, timelineWire,
} from '../wire.js';

export interface RouteContext {
  engine: Engine;
  version: string;
  /** Who is making the request. */
  principal(c: Context): Principal;
  access: Access;
}

const RUN_STATES: W.RunState[] = ['QUEUED', 'PENDING', 'CLAIMED', 'INPROGRESS', 'SUCCEEDED', 'FAILED', 'BLOCKED', 'ERROR', 'CANCELLED'];
const TERMINAL_RUN = ['SUCCEEDED', 'FAILED', 'CANCELLED'];

export function platformRoutes(api: Hono, { engine, principal, access }: RouteContext) {
  const { store, cfg } = engine;
  const factoryOf = (c: Context): LoadedFactory => engine.factory(c.req.param('uid') ?? c.req.param('factory_uid') ?? '');
  const runOf = async (c: Context): Promise<RunRecord> => need(await store.runs.get(c.req.param('runId') ?? ''), 'run');

  // ================================================================ factories

  api.get('/factory', (c) => {
    const team = c.req.query('team_uid');
    const sortBy = oneOf(c, 'sort_by', ['updated_at', 'created_at', 'title'] as const, 'updated_at');
    const desc = oneOf(c, 'sort_order', ['asc', 'desc'] as const, 'desc') === 'desc';
    const all = team && team !== engine.teamUid ? [] : engine.listFactories(c.req.query('search')).map((f) => factoryWire(engine, f));
    const page = paginate(all, { c, sortBy, desc, key: (f) => (sortBy === 'title' ? f.name.toLowerCase() : f[sortBy]), id: (f) => f.uid });
    const res: W.ListFactoriesResponse = { factories: page.items, page_info: page.page_info };
    return c.json(res);
  });
  api.get('/factory/:uid', (c) => c.json(factoryWire(engine, factoryOf(c))));

  api.post('/factory/:uid/runs', async (c) => {
    const f = factoryOf(c);
    const body = await json<W.FactoryRunRequest>(c);
    if (typeof body.prompt !== 'string') bad('`prompt` is required');
    const via = c.req.header('x-wf-source');
    const { run, task } = await engine.dispatch(f.uid, {
      prompt: body.prompt, title: body.title, ticketRef: body.ticket_ref, ticketUrl: body.ticket_url, agent: body.x_wf_agent, branch: body.branch,
      source: { kind: via === 'chat' ? 'chat' : via === 'cli' ? 'cli' : 'api' }, by: principal(c),
    });
    const res: W.FactoryRunResponse = {
      config_source: run.configSource ? { branch: run.configSource.branch, branch_uid: run.configSource.branchUid, source_generation: run.configSource.sourceGeneration } : undefined,
      run_id: run.id, run_url: `${cfg.publicUrl}/runs/${run.id}`, state: run.state === 'WAITING' ? 'INPROGRESS' : run.state, factory_uid: f.uid,
      foreman_agent: run.agentName, ticket_ref: task.ticketRef!, x_wf: { task_uid: task.id },
    };
    return c.json(res, 201);
  });

  // ================================================================ tasks

  const liveTasks = async (uid: string) => (await store.tasks.list({ factoryUid: uid })).filter((t) => !t.deletedAt && t.source.kind !== 'benchmark');

  api.get('/factory/:uid/tasks', async (c) => {
    const f = factoryOf(c);
    const stages = manyOf(c, 'stage', STAGES);
    const authors = many(c, 'created_by').map((s) => s.toLowerCase());
    const q = c.req.query('q')?.toLowerCase();
    const [createdAfter, createdBefore, updatedAfter] = [time(c, 'created_after'), time(c, 'created_before'), time(c, 'updated_after')];
    const sortBy = oneOf(c, 'sort_by', ['created_at', 'updated_at'] as const, 'created_at');
    const desc = oneOf(c, 'sort_order', ['asc', 'desc'] as const, 'desc') === 'desc';
    const [full, withRun] = [flag(c, 'full_list'), flag(c, 'include_current_run')];
    const tasks = (await liveTasks(f.uid)).filter((t) =>
      (!stages.length || stages.includes(t.stage)) && (!authors.length || authors.includes(t.createdBy?.email?.toLowerCase() ?? '')) && (!q || t.title.toLowerCase().includes(q)) &&
      (!createdAfter || t.createdAt > createdAfter) && (!createdBefore || t.createdAt < createdBefore) && (!updatedAfter || t.updatedAt > updatedAfter));
    const page = paginate(tasks, { c, sortBy, desc, key: (t) => (sortBy === 'created_at' ? t.createdAt : t.updatedAt), id: (t) => t.id });
    const res: W.ListFactoryTasksResponse = {
      page_info: page.page_info,
      tasks: await Promise.all(page.items.map(async (t) => taskWire(engine, t, {
        ticket: full, artifacts: full ? await store.artifacts.list({ taskId: t.id }) : undefined, currentRun: withRun ? await store.runs.get(t.rootRunId) : undefined,
      }))),
    };
    return c.json(res);
  });

  api.post('/factory/:uid/tasks', async (c) => {
    const f = factoryOf(c);
    const body = await json<W.FactoryTaskCreateRequest>(c);
    if (body.stage !== undefined && !STAGES.includes(body.stage)) bad(`\`stage\` must be one of ${STAGES.join(', ')}`);
    const task = await engine.bindTask(f.uid, { title: body.title, conversationId: body.conversation_id, description: body.description, stage: body.stage }, principal(c));
    return c.json(await taskDetailWire(engine, task), 201);
  });

  api.get('/factory/:uid/tasks/:task_uid', async (c) => c.json(await taskDetailWire(engine, await engine.liveTask(c.req.param('task_uid'), factoryOf(c).uid))));
  api.patch('/factory/:uid/tasks/:task_uid', async (c) => {
    const body = await json<W.FactoryTaskPatchRequest>(c);
    if (body.title !== undefined && typeof body.title !== 'string') bad('`title` must be a string');
    if (body.stage !== undefined && !STAGES.includes(body.stage)) bad(`\`stage\` must be one of ${STAGES.join(', ')}`);
    return c.json(await taskDetailWire(engine, await engine.updateTask(c.req.param('task_uid'), body, factoryOf(c).uid)));
  });
  api.delete('/factory/:uid/tasks/:task_uid', async (c) => {
    await engine.deleteTask(c.req.param('task_uid'), factoryOf(c).uid);
    return c.body(null, 204);
  });
  api.post('/factory/:uid/tasks/:task_uid/cancel', async (c) => c.json(await taskDetailWire(engine, await engine.cancelTask(c.req.param('task_uid'), factoryOf(c).uid))));

  api.get('/factory/:uid/task-by-conversation', async (c) => {
    const f = factoryOf(c);
    const id = c.req.query('conversation_id') || bad('`conversation_id` is required');
    const task = (await store.tasks.list({ conversationId: id })).find((t) => !t.deletedAt && t.factoryUid === f.uid);
    return c.json(await taskDetailWire(engine, need(task, 'a task bound to this conversation')));
  });
  api.get('/factory/:uid/task-by-run', async (c) => {
    const f = factoryOf(c);
    const run = need(await store.runs.get(c.req.query('run_id') || bad('`run_id` is required')), 'run');
    const task = await store.tasks.get(run.taskId);
    return c.json(await taskDetailWire(engine, need(task && !task.deletedAt && task.factoryUid === f.uid ? task : undefined, 'a task owning this run')));
  });

  // ================================================================ runs

  api.get('/agent/runs', async (c) => {
    const states = manyOf(c, 'state', RUN_STATES);
    const statuses = manyOf(c, 'task_status', ['running', 'failed', 'blocked', 'cancelled', 'complete'] as const);
    const sources = many(c, 'source');
    const factories = many(c, 'factory_uid').map((u) => engine._peek(u)?.uid ?? u);
    const sortBy = oneOf(c, 'sort_by', ['updated_at', 'created_at', 'title', 'agent'] as const, 'updated_at');
    const desc = oneOf(c, 'sort_order', ['asc', 'desc'] as const, 'desc') === 'desc';
    const [createdAfter, createdBefore, updatedAfter] = [time(c, 'created_after'), time(c, 'created_before'), time(c, 'updated_after')];
    const [name, model, by, q] = [c.req.query('name'), c.req.query('model_id'), c.req.query('creator'), c.req.query('q')?.toLowerCase()];
    const ancestor = c.req.query('ancestor_run_id');
    const artifactType = oneOf(c, 'artifact_type', ['PLAN', 'PULL_REQUEST', 'SCREENSHOT', 'FILE', 'EXTERNAL_REFERENCE'] as const);
    const metadata = Object.entries(c.req.queries()).flatMap(([k, v]) => (/^metadata\[(.+)\]$/.test(k) ? [[/^metadata\[(.+)\]$/.exec(k)![1], v[0]] as const] : []));
    if (metadata.length > 5) bad('at most 5 metadata filters are allowed');

    let runs = factories.length ? (await Promise.all(factories.map((u) => store.runs.list({ factoryUid: u })))).flat() : await store.runs.list({});
    if (ancestor) {
      need(await store.runs.get(ancestor), 'ancestor run');
      const byParent = new Map<string, RunRecord[]>();
      for (const r of runs) if (r.parentRunId) byParent.set(r.parentRunId, [...(byParent.get(r.parentRunId) ?? []), r]);
      const under = (id: string): RunRecord[] => (byParent.get(id) ?? []).flatMap((r) => [r, ...under(r.id)]);
      runs = under(ancestor);
    }
    const internal = internalStates(states);
    const activeRoots = statuses.includes('running') ? new Set(runs.filter((r) => r.state === 'QUEUED' || r.state === 'INPROGRESS').map((r) => r.rootRunId)) : undefined;
    const taskStatus = (r: RunRecord) => {
      if (r.parentRunId) return false;
      return statuses.some((s) => (s === 'running' ? activeRoots!.has(r.id) : s === 'failed' ? r.state === 'FAILED' : s === 'blocked' ? r.state === 'BLOCKED' : s === 'cancelled' ? r.state === 'CANCELLED' : r.state === 'SUCCEEDED'));
    };
    const withArtifact = artifactType ? new Set((await store.artifacts.list({})).filter((a) => artifactWire(engine, a).artifact_type === artifactType).map((a) => a.runId)) : undefined;
    runs = runs.filter((r) =>
      (!states.length || internal.includes(r.state)) && (!statuses.length || taskStatus(r)) && (!sources.length || sources.includes(sourceType(r.source, !!r.parentRunId))) &&
      (!name || r.agentName === name) && (!model || r.model === model) && (!by || r.createdBy?.uid === by) &&
      (!createdAfter || r.createdAt > createdAfter) && (!createdBefore || r.createdAt < createdBefore) && (!updatedAfter || r.updatedAt > updatedAfter) &&
      metadata.every(([k, v]) => r.metadata[k] === v) && (!withArtifact || withArtifact.has(r.id)) &&
      (!q || r.id === q || q.endsWith(`/runs/${r.id}`) || `${r.title}\n${r.prompt}`.toLowerCase().includes(q)));
    const page = paginate(runs, {
      c, sortBy, desc, defaultLimit: 20, maxLimit: 500, id: (r) => r.id,
      key: (r) => (sortBy === 'title' ? r.title.toLowerCase() : sortBy === 'agent' ? r.agentName : sortBy === 'created_at' ? r.createdAt : r.updatedAt),
    });
    const res: W.ListRunsResponse = { runs: page.items.map((r) => runWire(engine, r)), page_info: page.page_info, as_of: now(), team_uid: engine.teamUid };
    return c.json(res);
  });

  const runDetail = async (r: RunRecord) => runWire(engine, r, (await store.artifacts.list({ taskId: r.taskId })).filter((a) => a.runId === r.id));
  api.get('/agent/runs/:runId', async (c) => c.json(await runDetail(await runOf(c))));
  api.post('/agent/runs/batch-get', async (c) => {
    const ids = (await json<{ run_ids: string[] }>(c)).run_ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100) bad('`run_ids` must list between 1 and 100 run IDs');
    const out: W.BatchGetRunResult[] = [];
    for (const id of ids) {
      const r = await store.runs.get(String(id));
      out.push(r ? { run_id: r.id, run: await runDetail(r) } : { run_id: String(id), error: problemBody(new ApiError(404, 'resource_not_found', 'run not found'), `/api/v1/agent/runs/${id}`) });
    }
    return c.json(out);
  });
  api.get('/agent/run-by-external-reference', async (c) => {
    const url = c.req.query('url') || bad('`url` is required');
    const hit = (await store.artifacts.list({ url }))[0];
    return c.json({ run_id: need(hit, 'a run that produced this reference').runId });
  });

  /** `restrictFollowupsToStarter`: only whoever started the work may steer it (a service account may too, when the factory allows). */
  const mayFollowUp = async (run: RunRecord, who: Principal) => {
    const f = engine._peek(run.factoryUid)?.definition?.factory;
    if (!f?.restrictFollowupsToStarter) return;
    const starter = (await store.runs.get(run.rootRunId))?.createdBy?.uid;
    if (who.uid === starter || (who.type === 'service_account' && f.allowServiceAccountFollowups)) return;
    throw new ApiError(403, 'not_authorized', 'this factory only accepts follow-ups from the person who started the run');
  };
  api.post('/agent/runs/:runId/followups', async (c) => {
    const run = await runOf(c);
    await mayFollowUp(run, principal(c));
    const body = await json<W.RunFollowupRequest>(c);
    const out = await engine.followUp(run.id, body.message ?? '', principal(c));
    const res: W.RunFollowupResponse = { followup_id: out.followupId, outcome: out.outcome };
    return c.json(res);
  });
  api.post('/agent/runs/:runId/cancel', async (c) => {
    const run = await runOf(c);
    if (TERMINAL_RUN.includes(run.state)) bad(`run ${run.id} is already ${run.state.toLowerCase()}`);
    await engine.cancelRun(run.id);
    return c.json('Run cancelled successfully');
  });
  // 202: accepted. The agent applies it asynchronously; the run stays and takes follow-ups afterwards.
  api.post('/agent/runs/:runId/interrupt', async (c) => {
    await engine.interruptRun((await runOf(c)).id, principal(c));
    return c.json({}, 202);
  });
  api.post('/agent/conversations/:conversationId/interrupt', async (c) => {
    const run = need((await store.runs.list({ conversationId: c.req.param('conversationId') }))[0], 'conversation');
    await engine.interruptRun(run.id, principal(c));
    return c.json({ run_id: run.id }, 202);
  });

  api.get('/agent/runs/:runId/conversation', async (c) => {
    const run = await runOf(c);
    return c.json(conversationWire(run, await store.listEvents(run.id), oneOf(c, 'scope', ['full', 'final_message'] as const, 'full')));
  });
  api.get('/agent/conversations/:conversationId', async (c) => {
    const run = need((await store.runs.list({ conversationId: c.req.param('conversationId') }))[0], 'conversation');
    return c.json(conversationWire(run, await store.listEvents(run.id), oneOf(c, 'scope', ['full', 'final_message'] as const, 'full')));
  });
  api.post('/agent/conversations/:conversationId/followups', async (c) => {
    const run = need((await store.runs.list({ conversationId: c.req.param('conversationId') }))[0], 'conversation');
    const out = await engine.followUp(run.id, (await json<W.RunFollowupRequest>(c)).message ?? '', principal(c));
    return c.json({ followup_id: out.followupId, outcome: out.outcome, run_id: run.id });
  });
  // Warp answers with a redirect to a download URL; here the transcript is the run's stored events.
  api.get('/agent/runs/:runId/transcript', async (c) => c.redirect(`/api/v1/agent/runs/${(await runOf(c)).id}/transcript/download`, 302));
  api.get('/agent/runs/:runId/transcript/download', async (c) => {
    const run = await runOf(c);
    return c.json({ run_id: run.id, conversation_id: run.conversationId, events: (await store.listEvents(run.id)).map(eventWire) });
  });
  api.get('/agent/runs/:runId/timeline', async (c) => {
    const run = await runOf(c);
    return c.json({ events: timelineWire(run, await store.listEvents(run.id)) });
  });
  api.get('/agent/runs/:runId/diagnostics', async (c) => {
    const run = await runOf(c);
    // Non-fatal notes the control plane and the worker recorded on the run.
    const notes = (await store.listEvents(run.id)).filter((e) => e.type === 'system');
    return c.json({ diagnostics: notes.map((e) => ({ message: e.text ?? '', code: 'run_note', timestamp: e.ts, created_at: e.ts })) });
  });

  // ---------------------------------------------------------------- evidence files

  /**
   * Upload of an evidence file by the run's own agent (bearer: the run's token) or by an API
   * client. Multipart form with `file`, `title`, `description`; or the raw bytes with the name
   * in `x-filename`. Warp does not publish its upload endpoint, so this one is this project's.
   */
  api.post('/agent/runs/:runId/artifacts', async (c) => {
    const run = await runOf(c);
    const token = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    if (token !== run.token && cfg.apiKey && token !== cfg.apiKey) throw new ApiError(401, 'authentication_required', 'the run\'s token or an API key is required');
    let file: { filename: string; mimeType?: string; data: Buffer; title?: string; description?: string };
    if ((c.req.header('content-type') ?? '').startsWith('multipart/form-data')) {
      const form = await c.req.parseBody();
      const f = form.file;
      if (!(f instanceof File)) return bad('send the file in a form field named `file`');
      file = { filename: f.name, mimeType: f.type || undefined, data: Buffer.from(await f.arrayBuffer()), title: typeof form.title === 'string' ? form.title : undefined, description: typeof form.description === 'string' ? form.description : undefined };
    } else {
      file = { filename: c.req.header('x-filename') ?? 'file', mimeType: c.req.header('content-type'), data: Buffer.from(await c.req.arrayBuffer()), title: c.req.query('title'), description: c.req.query('description') };
    }
    const a = await engine.attachFile(run.id, file);
    return c.json({ artifact: artifactWire(engine, a), url: `${cfg.publicUrl}/api/v1/agent/artifacts/${a.id}/download` }, 201);
  });
  const fileOf = async (c: Context) => {
    const a = need(await store.artifacts.get(c.req.param('artifactUid') ?? ''), 'artifact');
    if (a.kind !== 'SCREENSHOT' && a.kind !== 'FILE') throw new ApiError(404, 'resource_not_found', 'this artifact has no file to download');
    return a;
  };
  api.get('/agent/artifacts/:artifactUid', async (c) => {
    const a = need(await store.artifacts.get(c.req.param('artifactUid')), 'artifact');
    if (a.kind === 'SCREENSHOT' || a.kind === 'FILE') {
      const { url, expiresAt } = engine.artifactUrl(a);
      return c.json({
        artifact_uid: a.id, artifact_type: a.kind, created_at: a.createdAt,
        data: { download_url: url, expires_at: expiresAt, content_type: a.mimeType, filepath: a.filename, filename: a.filename, title: a.title, description: a.description, size_bytes: a.sizeBytes },
      });
    }
    if (a.kind === 'SPEC') return c.json({ artifact_uid: a.id, artifact_type: 'PLAN', created_at: a.createdAt, data: { document_uid: a.id, title: a.title, url: a.url ?? `${cfg.publicUrl}/tasks/${a.taskId}?artifact=${a.id}` } });
    throw new ApiError(404, 'resource_not_found', 'unsupported artifact type');
  });
  // Each visit signs a fresh URL valid for ten minutes; the link to this endpoint itself never expires.
  api.get('/agent/artifacts/:artifactUid/download', async (c) => {
    c.header('cache-control', 'no-store');
    return c.redirect(engine.artifactUrl(await fileOf(c), 600).url, 302);
  });
  // The signed URL the two endpoints above hand out; a public artifact needs no signature.
  api.get('/agent/artifacts/:artifactUid/content', async (c) => {
    const a = await fileOf(c);
    if (!a.public && !engine.verifyArtifactUrl(a.id, c.req.query('exp'), c.req.query('sig'))) throw new ApiError(403, 'not_authorized', 'the download link is invalid or has expired');
    const data = need(await engine.blobs.get(a.id), 'the artifact\'s file');
    return c.body(new Uint8Array(data), 200, { 'content-type': a.mimeType ?? 'application/octet-stream', 'content-disposition': `inline; filename="${a.filename ?? 'file'}"`, 'cache-control': 'private, max-age=3600' });
  });

  api.get('/agent/models', async (c) => {
    const policy = await engine.policy();
    const res: W.ListModelsResponse = {
      default_model_id: cfg.harness.defaultModel,
      models: [
        { id: 'auto', display_name: `Server default (${cfg.harness.defaultModel})`, provider: 'UNKNOWN', vision_supported: true, description: 'Resolved by this server to its default model' },
        ...cfg.models.map((m) => ({ id: m.id, display_name: m.label, provider: m.provider ?? ('UNKNOWN' as const), vision_supported: true })),
        // Models on the server's custom inference endpoints, selected as `custom:<model-name>`.
        ...cfg.inference.endpoints.flatMap((e) => e.models.map((m) => ({ id: `custom:${m}`, display_name: `${m} (${e.name})`, provider: 'UNKNOWN' as const, vision_supported: false, description: `Served by the ${e.name} endpoint` }))),
      ],
    };
    // Only what the team allows is offered.
    res.models = res.models.filter((m) => m.id === 'auto' || modelAllowed(policy, resolveModel(cfg, m.id).model));
    return c.json(res);
  });

  api.get('/agent/identities', async (c) => {
    const only = c.req.query('factory_uid');
    const branchUid = c.req.query('branch_uid');
    if (branchUid && !only) bad('`branch_uid` requires `factory_uid`');
    const agents: W.AgentResponse[] = [];
    for (const f of only ? [engine.factory(only)] : engine.listFactories()) {
      const def = branchUid ? engine.defFor({ factoryUid: f.uid, configSource: { branchUid, branch: (await engine.defs.branch(f, branchUid)).branch, sourceGeneration: '' } }) : f.definition;
      for (const a of def?.agents ?? []) agents.push(agentWire(engine, f, def!, a));
    }
    return c.json({ agents });
  });
  api.get('/agent/identities/:uid', (c) => {
    for (const f of engine.listFactories()) {
      const a = f.definition && byUid(f.uid, 'agent', f.definition.agents, c.req.param('uid'));
      if (a) return c.json(agentWire(engine, f, f.definition!, a));
    }
    throw new ApiError(404, 'resource_not_found', 'agent not found');
  });
  // Agents are files in a factory's definition, so writing one through the API writes its
  // `agents/<name>/agent.md`. Warp's agents belong to a team; here the request says which
  // factory (`x_wf.factory_uid` or `?factory_uid=`), unless the server has only one.
  const agentFile = (name: string) => `agents/${name}/agent.md`;
  const renderAgent = (front: Record<string, unknown>, prompt: string) => `---\n${YAML.stringify(front).trimEnd()}\n---\n${prompt.trim()}\n`;
  /** Applies the fields of a create or update request to an agent file's frontmatter. `clear`: an empty value removes the field (update semantics). */
  const applyAgentFields = (f: LoadedFactory, front: Record<string, any>, b: W.AgentWriteRequest, clear: boolean) => {
    const empty = (v: unknown) => v === '' || (Array.isArray(v) && !v.length) || (!!v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
    const set = (key: string, v: unknown, to: () => unknown) => {
      if (v === undefined || v === null) return;
      if (empty(v)) { if (clear) delete front[key]; return; }
      front[key] = to();
    };
    set('description', b.description, () => String(b.description).trim());
    set('runner', b.default_runner_uid, () => need(byUid(f.uid, 'runner', f.definition?.runners ?? [], b.default_runner_uid!) ?? f.definition?.runners.find((r) => r.name === b.default_runner_uid), 'runner').name);
    set('secrets', b.secrets, () => {
      const names = b.secrets!.map((x) => x.name);
      if (new Set(names).size !== names.length) bad('`secrets` lists a name twice');
      return names;
    });
    set('mcpServers', b.mcp_servers, () => Object.fromEntries(Object.entries(b.mcp_servers!).map(([n, m]) => [n, Object.fromEntries(Object.entries({ warpId: m.warp_id, command: m.command, args: m.args, url: m.url, env: m.env, headers: m.headers }).filter(([, v]) => v !== undefined && v !== null))])));
    // One of `model` (the platform's harness) or `harness`, never both.
    const harness = b.harness && Object.keys(b.harness).length ? b.harness : undefined;
    if (harness) {
      if (!harness.type || !harness.model_id) bad('`harness` needs `type` and `model_id`');
      if (b.base_harness && b.base_harness !== harness.type) bad('`base_harness` conflicts with `harness.type`');
      front.harness = { type: harness.type, model: harness.model_id, ...(harness.reasoning_level ? { reasoningLevel: harness.reasoning_level } : {}) };
      delete front.model;
    } else if (b.harness && clear) delete front.harness;
    if (b.base_model !== undefined && b.base_model !== null && !harness) {
      if (b.base_model === '') { if (clear) delete front.model; }
      else { front.model = b.base_model; delete front.harness; }
    }
    if (b.x_wf?.agent_type) front.agentType = b.x_wf.agent_type;
    if (b.x_wf?.spawnable_by) front.spawnableBy = b.x_wf.spawnable_by;
  };
  const agentAnywhere = (uid: string) => {
    for (const f of engine.listFactories()) {
      const a = f.definition && byUid(f.uid, 'agent', f.definition.agents, uid);
      if (a) return { f, a };
    }
    throw new ApiError(404, 'resource_not_found', 'agent not found');
  };
  const agentName = (name: unknown) => {
    const n = String(name ?? '').trim();
    if (!n) bad('`name` is required');
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(n)) bad('an agent\'s name is its directory in the definition: lowercase letters, digits and hyphens');
    return n;
  };
  api.post('/agent/identities', async (c) => {
    const b = await json<W.AgentWriteRequest>(c);
    const where = b.x_wf?.factory_uid ?? c.req.query('factory_uid');
    const all = engine.listFactories();
    const f = where ? engine.factory(where) : all.length === 1 ? all[0] : bad('say which factory the agent belongs to with `x_wf.factory_uid` (this server has several)');
    await access.require(principal(c), f.uid, 'EDITOR', 'Creating an agent');
    const name = agentName(b.name);
    if (f.definition?.agents.some((a) => a.name === name)) throw new ApiError(409, 'conflict', `this factory already has an agent named ${name}`);
    const front: Record<string, any> = { agentType: 'CUSTOM' };
    applyAgentFields(f, front, b, false);
    if (!b.prompt?.trim()) bad('`prompt` is required: an agent\'s instructions are the body of its file');
    const saved = engine.saveFiles(f.uid, [{ path: agentFile(name), content: renderAgent(front, b.prompt!) }], [], { by: principal(c), message: `Add agent ${name}` });
    return c.json(agentWire(engine, saved, saved.definition!, saved.definition!.agents.find((a) => a.name === name)!), 201);
  });
  api.put('/agent/identities/:uid', async (c) => {
    const { f, a } = agentAnywhere(c.req.param('uid'));
    await access.require(principal(c), f.uid, 'EDITOR', 'Editing an agent');
    const b = await json<W.AgentWriteRequest>(c);
    const files = engine.defs.files(f);
    const cur = need(files.find((x) => x.path === a.file), 'the agent\'s file');
    const { frontmatter, body } = splitFrontmatter(cur.content);
    const front = (YAML.parse(frontmatter) ?? {}) as Record<string, any>;
    applyAgentFields(f, front, b, true);
    const name = b.name === undefined ? a.name : agentName(b.name);
    if (name !== a.name && f.definition!.agents.some((x) => x.name === name)) throw new ApiError(409, 'conflict', `this factory already has an agent named ${name}`);
    const prompt = b.prompt === undefined || b.prompt === null ? body : b.prompt;
    if (!prompt.trim()) bad('an agent needs instructions; `prompt` cannot be cleared');
    // A rename moves everything under the agent's directory (its skills go with it).
    const prefix = `agents/${a.name}/`;
    const moved = name === a.name ? [] : files.filter((x) => x.path.startsWith(prefix) && x.path !== a.file);
    const saved = engine.saveFiles(f.uid, [{ path: agentFile(name), content: renderAgent(front, prompt) }, ...moved.map((x) => ({ path: `agents/${name}/${x.path.slice(prefix.length)}`, content: x.content }))],
      name === a.name ? [] : [a.file, ...moved.map((x) => x.path)], { by: principal(c), message: name === a.name ? `Update agent ${name}` : `Rename agent ${a.name} to ${name}` });
    return c.json(agentWire(engine, saved, saved.definition!, saved.definition!.agents.find((x) => x.name === name)!));
  });
  api.delete('/agent/identities/:uid', async (c) => {
    const { f, a } = agentAnywhere(c.req.param('uid'));
    await access.require(principal(c), f.uid, 'EDITOR', 'Deleting an agent');
    if (a.agentType === 'FOREMAN') bad('the factory\'s main agent cannot be deleted');
    const prefix = `agents/${a.name}/`;
    engine.saveFiles(f.uid, [], engine.defs.files(f).filter((x) => x.path.startsWith(prefix)).map((x) => x.path), { by: principal(c), message: `Delete agent ${a.name}` });
    return c.body(null, 204);
  });

  // Workers that share a `--worker-host` are one pool; a worker without one is listed under its own id.
  api.get('/agent/connected-self-hosted-workers', (c) => {
    const pools = new Map<string, W.ConnectedSelfHostedWorker>();
    for (const [id, w] of engine.workers) {
      const key = w.host ?? id;
      const p = pools.get(key);
      pools.set(key, {
        worker_host: key, connection_count: (p?.connection_count ?? 0) + 1, connected_at: p && p.connected_at < w.connectedAt ? p.connected_at : w.connectedAt,
        last_seen_at: p && p.last_seen_at > w.lastSeenAt ? p.last_seen_at : w.lastSeenAt, x_wf: { active_runs: (p?.x_wf.active_runs ?? 0) + w.active, os: w.os },
      });
    }
    return c.json({ workers: [...pools.values()] });
  });

  // ================================================================ inbox

  api.get('/factory-inbox', async (c) => {
    const scope = oneOf(c, 'scope', ['mine', 'team'] as const, 'mine');
    const me = principal(c);
    const only = c.req.query('factory_uid');
    const recipient = c.req.query('recipient_uid');
    let items: AttentionItem[] = await store.attention.list({ status: 'OPEN', factoryUid: only ? engine.factory(only).uid : undefined });
    const tasks = new Map<string, Task | undefined>();
    for (const id of new Set(items.map((a) => a.taskId))) tasks.set(id, await store.tasks.get(id));
    // Questions asked inside benchmark trials are evidence for the judge, not work for a person.
    items = items.filter((a) => tasks.get(a.taskId) && !tasks.get(a.taskId)!.deletedAt && tasks.get(a.taskId)!.source.kind !== 'benchmark');
    // A notification is addressed to whoever started the task. `mine` is the caller's; `team` is everyone's.
    const recipientOf = (a: AttentionItem) => tasks.get(a.taskId)!.createdBy?.uid ?? engine.owner.uid;
    if (scope === 'mine') items = items.filter((a) => recipientOf(a) === me.uid);
    if (recipient) items = items.filter((a) => recipientOf(a) === recipient);
    const page = paginate(items, { c, sortBy: 'created_at', desc: true, key: (a) => a.createdAt, id: (a) => a.id });
    const res: W.ListFactoryInboxResponse = { items: await Promise.all(page.items.map((a) => inboxWire(engine, a, { task: tasks.get(a.taskId), scope, userUid: me.uid }))), page_info: page.page_info };
    return c.json(res);
  });

  const markRead = (read: boolean) => async (c: Context) => {
    const me = principal(c);
    const uids = (await json<W.FactoryInboxMutationRequest>(c)).notification_uids;
    if (!Array.isArray(uids) || uids.some((u) => typeof u !== 'string')) bad('`notification_uids` must be a list of notification UIDs');
    const outcomes: W.FactoryInboxMutationResponse['outcomes'] = [];
    for (const uid of uids) {
      const item = await store.attention.get(uid);
      // A missing notification is a successful no-op; one that is no longer active is not.
      if (!item) outcomes.push({ notification_uid: uid, ok: true });
      else if (item.status !== 'OPEN') outcomes.push({ notification_uid: uid, ok: false });
      else {
        const id = `${uid}:${me.uid}`;
        if (read && !(await store.reads.get(id))) await store.reads.insert({ id, notificationUid: uid, userUid: me.uid, readAt: now() });
        if (!read) await store.reads.delete(id);
        const next = await store.attention.update(uid, { readAt: read ? item.readAt ?? now() : undefined });
        engine.emit({ type: 'attention', item: next });
        outcomes.push({ notification_uid: uid, ok: true });
      }
    }
    return c.json({ outcomes });
  };
  api.post('/factory-inbox/notifications/read', markRead(true));
  api.post('/factory-inbox/notifications/unread', markRead(false));

  // ================================================================ roles

  const ASSIGNABLE = ['USER', 'EDITOR'] as const;
  const isAdmin = async (p: Principal) => !!(await store.users.get(p.uid))?.admin;
  const teamDefault = async () => (await store.getKv('roles:team_default')) as 'USER' | 'EDITOR' | undefined;
  const roleOf = async (userUid: string, factoryUid: string): Promise<W.FactoryUserRole> => {
    const user = need(await store.users.get(userUid), 'user');
    const onFactory = factoryUid === '*' ? undefined : await store.roles.get(`${factoryUid}:${userUid}`);
    const teamWide = await store.roles.get(`*:${userUid}`);
    const assigned = factoryUid === '*' ? teamWide : onFactory;
    return { user_uid: userUid, effective_role: user.admin ? 'ADMIN' : onFactory?.role ?? teamWide?.role ?? (await teamDefault()) ?? 'EDITOR', assigned_role: assigned?.role ?? null };
  };
  const setRole = async (userUid: string, factoryUid: string, role: unknown) => {
    if (!ASSIGNABLE.includes(role as 'USER')) bad('`role` must be USER or EDITOR; ADMIN cannot be assigned');
    need(await store.users.get(userUid), 'user');
    const rec: RoleRecord = { id: `${factoryUid}:${userUid}`, factoryUid, userUid, role: role as 'USER' | 'EDITOR', updatedAt: now() };
    if (await store.roles.get(rec.id)) await store.roles.update(rec.id, rec);
    else await store.roles.insert(rec);
  };
  const manage = async (c: Context) => {
    if (!(await isAdmin(principal(c)))) throw new ApiError(403, 'not_authorized', 'only a team admin can change Factory roles');
  };
  const allRoles = async (scope: string, c: Context): Promise<W.FactoryUserRolesResponse> => ({
    roles: await Promise.all((await store.users.list()).sort((a, b) => a.id.localeCompare(b.id)).map((u) => roleOf(u.id, scope))), can_manage: await isAdmin(principal(c)),
  });
  const team = (c: Context) => {
    if (c.req.param('team_uid') !== engine.teamUid) throw new ApiError(404, 'resource_not_found', 'team not found');
    return '*';
  };

  for (const [prefix, scope] of [['/factory/:uid', (c: Context) => factoryOf(c).uid], ['/team/:team_uid', team]] as const) {
    api.get(`${prefix}/factory-roles`, async (c) => c.json(await allRoles(scope(c), c)));
    api.patch(`${prefix}/factory-roles`, async (c) => {
      await manage(c);
      const body = await json<{ user_uids: string[]; role: string }>(c);
      if (!Array.isArray(body.user_uids) || !body.user_uids.length) bad('`user_uids` must list at least one user');
      for (const u of new Set(body.user_uids)) await setRole(u, scope(c), body.role);
      return c.json(await allRoles(scope(c), c));
    });
    api.get(`${prefix}/factory-roles/:user_uid`, async (c) => c.json({ ...(await roleOf(c.req.param('user_uid'), scope(c))), can_manage: await isAdmin(principal(c)) }));
    api.put(`${prefix}/factory-roles/:user_uid`, async (c) => {
      await manage(c);
      await setRole(c.req.param('user_uid'), scope(c), (await json<{ role: string }>(c)).role);
      return c.json({ ...(await roleOf(c.req.param('user_uid'), scope(c))), can_manage: true });
    });
    // Not in Warp's API: takes an assigned role away, so the next scope's applies again.
    api.delete(`${prefix}/factory-roles/:user_uid`, async (c) => {
      await manage(c);
      await store.roles.delete(`${scope(c)}:${c.req.param('user_uid')}`);
      return c.json({ ...(await roleOf(c.req.param('user_uid'), scope(c))), can_manage: true });
    });
  }
  const defaultRole = async (c: Context): Promise<W.DefaultFactoryRoleResponse> => {
    const stored = (await teamDefault()) ?? null;
    return { stored_default_role: stored, effective_default_role: stored ?? 'EDITOR', source: stored ? 'TEAM_DEFAULT' : 'SYSTEM_DEFAULT', can_edit: await isAdmin(principal(c)) };
  };
  api.get('/team/:team_uid/default-factory-role', async (c) => (team(c), c.json(await defaultRole(c))));
  api.put('/team/:team_uid/default-factory-role', async (c) => {
    team(c);
    await manage(c);
    const body = await json<{ stored_default_role?: string | null }>(c);
    if (!('stored_default_role' in body)) bad('`stored_default_role` is required; send null to remove the team default');
    if (body.stored_default_role === null) await store.deleteKv('roles:team_default');
    else if (ASSIGNABLE.includes(body.stored_default_role as 'USER')) await store.setKv('roles:team_default', body.stored_default_role!);
    else bad('`stored_default_role` must be USER, EDITOR or null');
    return c.json(await defaultRole(c));
  });

  // ================================================================ definition branches

  const branchStatus = async (f: LoadedFactory, branchUid: string, syncing = false): Promise<W.FactoryBranchStatus> => {
    const { rec, state, head, latest } = await engine.defs.observe(f, await engine.defs.branch(f, branchUid));
    return {
      uid: rec.id, factory_uid: f.uid, branch: rec.branch, source_generation: rec.sourceGeneration, state: syncing ? 'SYNCING' : state,
      last_success_sha: rec.lastSuccessSha ?? null, current_head_sha: head, last_synced_at: rec.lastSyncedAt ?? null,
      latest_attempt: latest ? {
        id: latest.seq, factory_uid: f.uid, target_sha: latest.targetSha, trigger: latest.trigger, status: latest.status, plan_summary: latest.planSummary ?? null,
        diagnostics: latest.diagnostics ?? '', created_at: latest.createdAt, updated_at: latest.updatedAt,
      } : null,
      freshness_checked_at: now(),
      last_error: rec.lastError ? problemBody(new ApiError(409, 'conflict', rec.lastError), `/api/v1/factory/${f.uid}/branches/${rec.id}`) : null,
    };
  };
  api.get('/factory/:uid/branches/:branch_uid', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await branchStatus(factoryOf(c), c.req.param('branch_uid')));
  });
  api.delete('/factory/:uid/branches/:branch_uid', async (c) => {
    await engine.defs.untrack(factoryOf(c), c.req.param('branch_uid'));
    return c.body(null, 204);
  });
  api.post('/factory/:uid/branches/:branch_uid/apply', async (c) => {
    const f = factoryOf(c);
    const rec = await engine.defs.branch(f, c.req.param('branch_uid'));
    if (rec.deletedAt) throw new ApiError(409, 'conflict', 'tracking of this branch was retired; it cannot be revived');
    // Accepted now, reconciled right after: read the branch status to observe the outcome.
    setImmediate(() => void engine.defs.syncBranch(f, rec, 'explicit_apply'));
    return c.json(await branchStatus(f, rec.id, true), 202);
  });

  // ================================================================ definition-file schemas

  const documents = schemaDocuments;
  const cached = (c: Context, body: unknown) => {
    const etag = `"${createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 32)}"`;
    c.header('ETag', etag);
    return c.req.header('if-none-match') === etag ? c.body(null, 304) : c.json(body as object);
  };
  api.get('/factory-files/schemas', (c) => cached(c, { current_version: 'v1alpha1', versions: [{ schema_version: 'v1alpha1', schema_url: '/api/v1/factory-files/schemas/v1alpha1' }] }));
  api.get('/factory-files/schemas/:version', (c) => {
    if (c.req.param('version') !== 'v1alpha1') throw new ApiError(404, 'resource_not_found', 'unknown schema version');
    return cached(c, { schema_version: 'v1alpha1', documents: documents() });
  });
  api.get('/factory-files/schemas/:version/:document', (c) => {
    if (c.req.param('version') !== 'v1alpha1') throw new ApiError(404, 'resource_not_found', 'unknown schema version');
    return cached(c, need(documents()[c.req.param('document')], 'schema document'));
  });

  // ================================================================ networking

  api.get('/networking/policies', (c) => {
    const names = [...new Set(BUILTIN_POLICIES.map((p) => p.name))];
    return c.json({
      policies: names.map((name) => {
        const versions = BUILTIN_POLICIES.filter((p) => p.name === name);
        const latest = versions.at(-1)!.version;
        return { name, latest_version: latest, versions: versions.map((p) => ({ name, version: p.version, allowed_hosts: p.allowedHosts, is_latest: p.version === latest })) };
      }),
    });
  });
  // Warp publishes the address ranges its hosted agents call from; a self-hosted server has none of its own.
  api.get('/networking/egress-ranges', (c) => c.json({ cidrs: [] }));

  // Not offered by this server.
  api.post('/factory/:uid/blueprint-proposal', () => {
    throw new ApiError(403, 'feature_not_available', 'blueprint factories are not available on this server');
  });

}
