/**
 * Warp's standalone agent endpoints: run an agent with a prompt, scheduled agents, environments.
 *
 * In Warp these exist beside factories: an agent identity, an environment (image, repositories,
 * setup) and a schedule are team resources of their own. This server has only factories, so
 * each is mapped onto what a factory already has, and nothing new is stored:
 *
 *   POST /agent/runs        runs one agent of a factory with the prompt, without its foreman
 *   /agent/schedules        an automation file with one `schedule` trigger
 *   /agent/environments     a factory's runners (image and setup) with its repositories; read-only
 */
import type { Context, Hono } from 'hono';
import YAML from 'yaml';
import type * as W from '../../api/types.js';
import { ApiError, type LoadedFactory } from '../../core/engine.js';
import { byUid, resourceUid } from '../../core/uid.js';
import { nextFire, validateCron } from '../../definition/cron.js';
import { type LoadedAgent, type LoadedAutomation, foremanOf, splitFrontmatter } from '../../definition/load.js';
import { bad, json, need } from '../http.js';
import { creator } from '../wire.js';
import type { RouteContext } from './platform.js';

export function standaloneRoutes(api: Hono, { engine, principal, access }: RouteContext) {
  const { store, cfg } = engine;

  /** The agent a request means: by identity UID, else the main agent of the named (or only) factory. */
  const agentFor = (agentUid: string | undefined, factoryUid: string | undefined): { f: LoadedFactory; agent: LoadedAgent } => {
    const all = engine.listFactories();
    if (agentUid) {
      for (const f of all) {
        const agent = f.definition && byUid(f.uid, 'agent', f.definition.agents, agentUid);
        if (agent) return { f, agent };
      }
      throw new ApiError(404, 'resource_not_found', 'agent not found');
    }
    const f = factoryUid ? engine.factory(factoryUid) : all.length === 1 ? all[0] : bad('say which agent to run with `agent_identity_uid` (this server has several factories)');
    return { f, agent: need(f.definition && foremanOf(f.definition), 'the factory\'s main agent') };
  };

  // ================================================================ runs

  const runAgent = async (c: Context) => {
    const b = await json<W.RunAgentRequest>(c);
    const me = principal(c);
    // Continuing a conversation is a follow-up to the run that owns it.
    if (b.conversation_id) {
      const run = need((await store.runs.list({ conversationId: b.conversation_id }))[0], 'conversation');
      if (b.prompt?.trim()) await engine.followUp(run.id, b.prompt, me);
      const cur = (await store.runs.get(run.id))!;
      return c.json({ run_id: cur.id, task_id: cur.id, state: cur.state === 'WAITING' ? 'INPROGRESS' : cur.state, at_capacity: false } satisfies W.RunAgentResponse);
    }
    if (typeof b.prompt !== 'string' || !b.prompt.trim()) bad('`prompt` is required (skills as the prompt are not supported here)');
    if (b.parent_run_id) bad('`parent_run_id` is not supported: agents here start child runs with their own tools');
    const { f, agent } = agentFor(b.agent_identity_uid, b.x_wf?.factory_uid);
    const cfgIn = b.config ?? {};
    // A run-level model or harness overrides the agent's for this run only.
    const harness = cfgIn.harness?.type ? { harness: cfgIn.harness.type, model: cfgIn.harness.model_id ?? cfgIn.model_id, effort: cfgIn.harness.reasoning_level } : cfgIn.model_id ? { harness: 'oz', model: cfgIn.model_id } : undefined;
    if (harness && !harness.model) bad('`config.harness` needs `model_id`');
    const { run } = await engine.dispatch(f.uid, {
      prompt: b.prompt!, title: b.title ?? cfgIn.name, agent: agent.agentType === 'FOREMAN' ? undefined : agent.name, source: { kind: 'api' }, by: me,
      metadata: b.metadata, pins: harness ? { [agent.name]: harness as { harness?: string; model: string; effort?: string } } : undefined,
    });
    return c.json({ run_id: run.id, task_id: run.id, state: run.state === 'WAITING' ? 'INPROGRESS' : run.state, at_capacity: false } satisfies W.RunAgentResponse);
  };
  api.post('/agent/runs', runAgent);
  api.post('/agent/run', runAgent);

  // ================================================================ schedules

  const scheduleOf = (au: LoadedAutomation) => au.doc.triggers.find((t) => t.provider === 'schedule' && t.schedule)?.schedule;
  const scheduled = () => engine.listFactories().flatMap((f) => (f.definition?.automations ?? []).filter(scheduleOf).map((au) => ({ f, au })));
  const findSchedule = (id: string) => need(scheduled().find((x) => resourceUid(x.f.uid, 'automation', x.au.name) === id), 'schedule');
  const scheduleWire = async (f: LoadedFactory, au: LoadedAutomation): Promise<W.ScheduledAgentItem> => {
    const s = scheduleOf(au)!;
    const index = au.doc.triggers.findIndex((t) => t.schedule === s);
    const last = await store.getKv(`schedule:${f.uid}:${au.name}:${s.name ?? index}:${s.cron}`);
    const fires = await store.fires.list({ factoryUid: f.uid, automation: au.name }, { desc: true, limit: 1 });
    const agent = f.definition!.agents.find((a) => a.name === au.doc.agent) ?? foremanOf(f.definition!);
    const enabled = au.doc.enabled !== false;
    return {
      id: resourceUid(f.uid, 'automation', au.name), name: au.doc.displayName ?? au.name, cron_schedule: s.cron, enabled, prompt: au.prompt, last_spawn_error: null,
      agent_uid: agent ? resourceUid(f.uid, 'agent', agent.name) : undefined, agent_config: { name: au.name, model_id: au.doc.model ?? undefined },
      created_at: f.createdAt, updated_at: f.loadedAt, created_by: creator(engine.owner), scope: { type: 'Team', uid: engine.teamUid },
      history: { last_ran: fires[0]?.ts ?? null, next_run: enabled ? nextFire(s.cron, new Date(last ?? Date.now()))?.toISOString() ?? null : null },
      x_wf: { factory_uid: f.uid, automation: au.name, file: au.file },
    };
  };
  const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'schedule';
  const render = (front: Record<string, unknown>, prompt: string) => `---\n${YAML.stringify(front).trimEnd()}\n---\n${prompt.trim()}\n`;
  const checkSchedule = (b: W.ScheduledAgentRequest) => {
    if (!b.name?.trim()) bad('`name` is required');
    if (typeof b.cron_schedule !== 'string') bad('`cron_schedule` is required');
    const wrong = validateCron(b.cron_schedule!);
    if (wrong) bad(`\`cron_schedule\`: ${wrong}`);
    if (!b.prompt?.trim()) bad('`prompt` is required (skills as the prompt are not supported here)');
  };

  api.get('/agent/schedules', async (c) => c.json({ schedules: await Promise.all(scheduled().map((x) => scheduleWire(x.f, x.au))) } satisfies W.ListScheduledAgentsResponse));
  api.get('/agent/schedules/:scheduleId', async (c) => {
    const { f, au } = findSchedule(c.req.param('scheduleId'));
    return c.json(await scheduleWire(f, au));
  });
  api.post('/agent/schedules', async (c) => {
    const b = await json<W.ScheduledAgentRequest>(c);
    checkSchedule(b);
    const { f, agent } = agentFor(b.agent_uid, b.x_wf?.factory_uid);
    await access.require(principal(c), f.uid, 'EDITOR', 'Creating a schedule');
    const cron = b.cron_schedule!;
    let name = slug(b.name!);
    for (let i = 2; f.definition!.automations.some((a) => a.name === name); i++) name = `${slug(b.name!)}-${i}`;
    const front = { enabled: b.enabled !== false, displayName: b.name!.trim(), agent: agent.name, ...(b.agent_config?.model_id ? { model: b.agent_config.model_id } : {}), triggers: [{ provider: 'schedule', event: 'cron_fired', schedule: { cron } }] };
    const saved = engine.saveFiles(f.uid, [{ path: `automations/${name}/automation.md`, content: render(front, b.prompt!) }], [], { by: principal(c), message: `Add schedule ${b.name!.trim()}` });
    return c.json(await scheduleWire(saved, saved.definition!.automations.find((a) => a.name === name)!), 201);
  });
  /** Rewrites a schedule's automation file with `change` applied to its frontmatter. */
  const rewrite = async (c: Context, change: (front: Record<string, any>) => string | undefined, message: (name: string) => string) => {
    const { f, au } = findSchedule(c.req.param('scheduleId')!);
    await access.require(principal(c), f.uid, 'EDITOR', 'Changing a schedule');
    const cur = need(engine.defs.files(f).find((x) => x.path === au.file), 'the schedule\'s file');
    const { frontmatter, body } = splitFrontmatter(cur.content);
    const front = (YAML.parse(frontmatter) ?? {}) as Record<string, any>;
    const prompt = change(front) ?? body;
    const saved = engine.saveFiles(f.uid, [{ path: au.file, content: render(front, prompt) }], [], { by: principal(c), message: message(au.doc.displayName ?? au.name) });
    return c.json(await scheduleWire(saved, saved.definition!.automations.find((a) => a.name === au.name)!));
  };
  api.put('/agent/schedules/:scheduleId', async (c) => {
    const b = await json<W.ScheduledAgentRequest>(c);
    checkSchedule(b);
    if (typeof b.enabled !== 'boolean') bad('`enabled` is required');
    const target = b.agent_uid ? agentFor(b.agent_uid, undefined) : undefined;
    if (target && target.f.uid !== findSchedule(c.req.param('scheduleId')).f.uid) bad('`agent_uid` must be an agent of the factory the schedule belongs to');
    return rewrite(c, (front) => {
      front.enabled = b.enabled;
      front.displayName = b.name!.trim();
      if (target) front.agent = target.agent.name;
      if (b.agent_config?.model_id) front.model = b.agent_config.model_id;
      else delete front.model;
      const t = (front.triggers as { provider: string; schedule?: { cron: string } }[]).find((x) => x.provider === 'schedule' && x.schedule)!;
      t.schedule!.cron = b.cron_schedule!;
      return b.prompt!;
    }, (n) => `Update schedule ${n}`);
  });
  api.post('/agent/schedules/:scheduleId/pause', (c) => rewrite(c, (front) => { front.enabled = false; return undefined; }, (n) => `Pause schedule ${n}`));
  api.post('/agent/schedules/:scheduleId/resume', (c) => rewrite(c, (front) => { front.enabled = true; return undefined; }, (n) => `Resume schedule ${n}`));
  api.delete('/agent/schedules/:scheduleId', async (c) => {
    const { f, au } = findSchedule(c.req.param('scheduleId'));
    await access.require(principal(c), f.uid, 'EDITOR', 'Deleting a schedule');
    engine.saveFiles(f.uid, [], [au.file], { by: principal(c), message: `Delete schedule ${au.doc.displayName ?? au.name}` });
    return c.body(null, 204);
  });

  // ================================================================ environments

  api.get('/agent/environments', async (c) => {
    const environments: W.CloudEnvironment[] = [];
    for (const f of engine.listFactories()) {
      const d = f.definition;
      if (!d) continue;
      const last = (await store.runs.list({ factoryUid: f.uid }, { desc: true, limit: 1 }))[0];
      for (const r of d.runners) {
        environments.push({
          uid: resourceUid(f.uid, 'runner', r.name), last_updated: f.loadedAt, last_task_run_timestamp: last?.startedAt ?? null, setup_failed: false,
          config: {
            name: `${d.factory.name} / ${r.name}`, description: r.doc.description ?? null, docker_image: r.doc.platform?.linux?.dockerImage ?? cfg.worker.docker.image,
            github_repos: d.factory.repositories.filter((x) => (x.codeForge ?? 'GITHUB') === 'GITHUB').map((x) => ({ owner: x.owner, repo: x.name })), setup_commands: r.doc.setupCommands ?? [],
            secrets: (d.factory.secrets ?? []).map((name) => ({ name })),
          },
          scope: { type: 'Team', uid: engine.teamUid }, creator: creator(engine.owner),
          x_wf: { factory_uid: f.uid, runner: r.name, file: r.file },
        });
      }
    }
    const byName = c.req.query('sort_by') === 'name';
    environments.sort((a, b) => (byName ? a.config.name.localeCompare(b.config.name) : b.last_updated.localeCompare(a.last_updated)));
    return c.json({ environments } satisfies W.ListEnvironmentsResponse);
  });
}
