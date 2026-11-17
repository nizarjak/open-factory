/**
 * A minimal, stateless MCP server over Streamable HTTP (JSON responses only).
 *
 * Two audiences share the endpoint, told apart by the bearer token:
 *  - a run token  -> the factory tools of that run (what agents inside the factory use);
 *  - the API key  -> Factory MCP: the tools an outside coding agent uses to send work to a
 *    factory, pull a task down to continue it locally, and hand it back.
 *
 * Factory MCP follows Warp's (docs.warp.dev/factories/factory-mcp): same tool names and roles.
 * Warp publishes the tool list but not the input schemas, so the parameters here are this
 * project's. The onboarding tools that set up Warp accounts, billing and OAuth connections
 * exist so a client written for Warp gets a truthful answer, not because there is anything to
 * set up: this server has one team and no billing.
 */
import { agentFor } from '../core/agents.js';
import { ApiError, type Engine } from '../core/engine.js';
import { taskBranch } from '../core/prompts.js';
import type { RunRecord } from '../core/store.js';
import { callTool, callableTools } from '../core/tools.js';
import type { Stage, Task } from '../core/types.js';
import { STAGES } from '../core/types.js';
import { SCHEMA_FILES, SCHEMA_VERSION, schemaDocuments } from '../definition/jsonschema.js';
import { loadDefinition } from '../definition/load.js';
import { OPTIONAL_AGENTS, TEMPLATE_AGENTS } from '../definition/template.js';
import { factoryWire, inboxWire, runWire, taskDetailWire, taskWire, threadWire } from './wire.js';

interface Rpc { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: any }
interface ToolSpec { name: string; description: string; inputSchema: unknown; hidden?: boolean; run(args: any): Promise<unknown> }

const str = (description: string) => ({ type: 'string', description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const fail = (message: string): never => {
  throw new Error(message);
};

function factoryMcp(engine: Engine): ToolSpec[] {
  const { store, cfg } = engine;
  const taskUrl = (t: Task) => `${cfg.publicUrl}/tasks/${t.id}`;
  const runUrl = (id: string) => `${cfg.publicUrl}/runs/${id}`;
  const summary = (t: Task) => ({ ...taskWire(engine, t, { ticket: true }), url: taskUrl(t) });
  const visible = (t: Task | undefined): t is Task => !!t && !t.deletedAt && t.source.kind !== 'benchmark';

  /** A task from its UID or anything that points at it: a task or run URL, a run ID, a pull request, a ticket, a branch. */
  const resolveTask = async (ref: string, factory?: string): Promise<Task> => {
    const r = String(ref ?? '').trim() || fail('give a task ID or a reference to one');
    const scope = factory ? engine.factory(factory).uid : undefined;
    const ok = (t: Task | undefined) => (visible(t) && (!scope || t.factoryUid === scope) ? t : undefined);
    const fromUrl = /\/tasks\/([^/?#]+)/.exec(r)?.[1];
    const direct = ok(await store.tasks.get(fromUrl ?? r));
    if (direct) return direct;
    const run = await store.runs.get(/\/runs\/([^/?#]+)/.exec(r)?.[1] ?? r);
    const viaRun = run && ok(await store.tasks.get(run.taskId));
    if (viaRun) return viaRun;
    for (const a of await store.artifacts.list({ url: r })) {
      const t = ok(await store.tasks.get(a.taskId));
      if (t) return t;
    }
    const all = (await store.tasks.list(scope ? { factoryUid: scope } : {}, { desc: true })).filter(visible);
    const byTicket = all.find((t) => t.ticketRef === r || t.ticketUrl === r);
    if (byTicket) return byTicket;
    const byBranch = all.find((t) => taskBranch(t.workspaceId ?? t.id) === r);
    if (byBranch) return byBranch;
    for (const t of all) if ((await store.artifacts.list({ taskId: t.id })).some((a) => a.branch === r)) return t;
    return fail(`no task matches "${r}"`);
  };

  /** Commands that set up an isolated worktree of the task's branch. The server changes nothing on the caller's machine. */
  const localSetup = async (t: Task) => {
    const def = engine.factory(t.factoryUid).definition;
    const branch = taskBranch(t.workspaceId ?? t.id);
    const artifacts = await store.artifacts.list({ taskId: t.id });
    const repositories = (def?.factory.repositories ?? []).map((repo) => {
      const full = `${repo.owner}/${repo.name}`;
      const local = cfg.repositories[full]?.path;
      const dir = `../${repo.name}-${t.id.slice(0, 8)}`;
      const reported = artifacts.find((a) => a.repo === full && a.branch)?.branch ?? branch;
      return {
        repository: full, branch: reported,
        commands: [
          `git fetch origin ${reported} || true   # the branch may only exist in the factory's clone${local ? ` at ${local}` : ''}`,
          `git worktree add -b local/${t.id.slice(0, 8)} ${dir} ${reported}   # use origin/${reported} when it was fetched`,
          `cd ${dir}`,
        ],
      };
    });
    return {
      repositories,
      guidance: [
        'Picking up a task does not claim, lock or pause it: check its runs below and tell the foreman with message_foreman before you start, so the factory does not keep working on the same change.',
        'Commit and push your branch (or open a pull request) before handing back; the factory cannot see uncommitted or unpushed work.',
        'Hand back with send_task, giving this task_id, the branch or pull request URL, and a note on what changed, what was validated and what remains.',
      ],
    };
  };

  const send = async (a: any) => {
    const note = String(a.note ?? a.prompt ?? '').trim() || fail('`note` is required: it is what the foreman starts from');
    const refs = [a.branch && `Branch: ${a.branch}`, a.pull_request_url && `Pull request: ${a.pull_request_url}`].filter(Boolean).join('\n');
    if (a.task_id) {
      // Handing work back to an existing task: it returns to the same foreman conversation.
      const t = await resolveTask(a.task_id, a.factory);
      const root = (await store.runs.get(t.rootRunId)) ?? fail('the task has no run to hand back to');
      if (a.pull_request_url) await engine.lock(() => engine._artifact(root, { kind: 'PULL_REQUEST', title: a.title ?? a.pull_request_url, url: a.pull_request_url, branch: a.branch }));
      const out = await engine.followUp(root.id, `Work on this task was continued outside the factory and is handed back to you.\n\n${note}${refs ? `\n\n${refs}` : ''}\n\nDecide the next step: review, revise, hand off, or complete.`);
      return { task: summary((await store.tasks.get(t.id))!), run_id: root.id, run_url: runUrl(root.id), outcome: out.outcome, handed_back: true };
    }
    const f = engine.factory(a.factory ?? fail('`factory` is required to create a task'));
    const { run, task } = await engine.dispatch(f.uid, { prompt: refs ? `${note}\n\n${refs}` : note, title: a.title, ticketRef: a.ticket_ref, ticketUrl: a.ticket_url, source: { kind: 'mcp' } });
    return { task: summary(task), run_id: run.id, run_url: runUrl(run.id), state: run.state };
  };

  const tools: ToolSpec[] = [
    {
      name: 'list_factories', description: 'Lists the factories you can access.',
      inputSchema: obj({ search: str('Filter by name or alias (case-insensitive substring).') }),
      run: async (a) => engine.listFactories(a.search).map((f) => ({ ...factoryWire(engine, f), url: `${cfg.publicUrl}/f/${f.uid}` })),
    },
    {
      name: 'get_factory_file_schema', description: 'Returns the JSON Schema documents for factory definition files, as a catalog or one document at a time.',
      inputSchema: obj({ document: str('Document name, e.g. factory.schema.json. Omit for the catalog.') }),
      run: async (a) => {
        const docs = schemaDocuments();
        if (!a.document) return { schema_version: SCHEMA_VERSION, documents: Object.keys(docs).map((name) => ({ name, describes: SCHEMA_FILES[name], url: `${cfg.publicUrl}/api/v1/factory-files/schemas/${SCHEMA_VERSION}/${name}` })) };
        return docs[a.document] ?? fail(`unknown schema document "${a.document}"; available: ${Object.keys(docs).join(', ')}`);
      },
    },
    {
      name: 'validate_factory_files', description: 'Validates a complete factory definition tree without saving or applying it.',
      inputSchema: obj({ files: { type: 'array', description: 'Every file of the definition, with paths relative to its root (factory.yaml, agents/<name>/agent.md, …).', items: obj({ path: str('Relative path.'), content: str('File content.') }, ['path', 'content']) } }, ['files']),
      run: async (a) => {
        if (!Array.isArray(a.files) || !a.files.length) fail('`files` must list the definition files');
        const res = loadDefinition(a.files.map((f: any) => ({ path: String(f.path), content: String(f.content ?? '') })));
        return { valid: !!res.definition, diagnostics: res.diagnostics };
      },
    },
    {
      name: 'list_teams', description: 'Lists current memberships and first-time joinable team choices.', inputSchema: obj({}),
      run: async () => ({ teams: [{ uid: engine.teamUid, name: 'This server', member: true }], joinable: [] }),
    },
    {
      name: 'create_team', description: 'Creates the authenticated user\'s first team with a confirmed name.', inputSchema: obj({ name: str('Team name.') }),
      run: async () => fail(`this server has exactly one team (${engine.teamUid}) and you are already in it; use it as the team for create_factory`),
    },
    {
      name: 'join_team', description: 'Joins a team selected from the first-time discovery choices.', inputSchema: obj({ team_uid: str('Team UID.') }),
      run: async (a) => (a.team_uid === engine.teamUid ? { team_uid: engine.teamUid, joined: true, already_member: true } : fail(`unknown team "${a.team_uid}"; this server has one team, ${engine.teamUid}`)),
    },
    {
      name: 'get_team_funding_status', description: 'Checks first-team credit readiness and returns the browser checkout step when required.', inputSchema: obj({ team_uid: str('Team UID.') }),
      run: async () => ({ ready: true, checkout_url: null, note: 'This server is self-hosted: there are no credits to buy. Runs are billed by the model provider behind its harness.' }),
    },
    {
      name: 'list_forge_repositories', description: 'Lists repositories available through a team\'s connected GitHub or GitLab account.', inputSchema: obj({ search: str('Filter by owner/name.') }),
      run: async (a) => ({
        // Repositories this server has been told where to find; a factory may name others, which are cloned from GitHub by URL.
        repositories: Object.entries(cfg.repositories).filter(([name]) => !a.search || name.toLowerCase().includes(String(a.search).toLowerCase()))
          .map(([name, src]) => ({ full_name: name, code_forge: 'GITHUB', source: src.path ? 'local_clone' : 'url', url: src.url })),
      }),
    },
    {
      name: 'list_tracker_scopes', description: 'Lists the Linear teams or Jira projects that can be scoped to route issues to a new factory.', inputSchema: obj({ tracker: { type: 'string', enum: ['linear', 'jira'] } }),
      run: async (a) => ({ tracker: a.tracker ?? null, scopes: [], note: 'No issue tracker is connected to this server.' }),
    },
    {
      name: 'start_connection', description: 'Starts or checks setup for GitHub, GitLab, Slack, Linear, or Jira.', inputSchema: obj({ provider: { type: 'string', enum: ['github', 'gitlab', 'slack', 'linear', 'jira'] } }, ['provider']),
      run: async (a) => connection(engine, a.provider),
    },
    {
      name: 'get_connection_status', description: 'Checks whether a browser authorization flow completed.', inputSchema: obj({ provider: { type: 'string', enum: ['github', 'gitlab', 'slack', 'linear', 'jira'] } }, ['provider']),
      run: async (a) => connection(engine, a.provider),
    },
    {
      name: 'create_factory', description: 'Creates a factory with the selected repositories, integrations, and optional factory agents.',
      inputSchema: obj({
        name: str('Display name of the factory.'), description: str('What the factory is for.'), alias: str('Handle used to mention the factory.'),
        repositories: { type: 'array', items: { type: 'string' }, description: 'Repositories it works in, as owner/name.' },
        agents: { type: 'array', items: { type: 'string', enum: [...TEMPLATE_AGENTS, ...OPTIONAL_AGENTS] }, description: 'Agents to include besides the foreman. Defaults to triage, spec, implement and review; `verify` adds UI verification.' },
      }, ['name']),
      run: async (a) => {
        const f = await engine.createFactory({ name: a.name, description: a.description, alias: a.alias, repositories: Array.isArray(a.repositories) ? a.repositories.map(String) : [], agents: Array.isArray(a.agents) ? a.agents.map(String) : undefined });
        return { factory: factoryWire(engine, f), url: `${cfg.publicUrl}/f/${f.uid}`, definition_directory: f.path, diagnostics: f.diagnostics };
      },
    },
    {
      name: 'list_tasks', description: 'Lists the tasks in one factory, with filters such as creator, stage, and date.',
      inputSchema: obj({
        factory: str('Factory UID, name or alias.'), stage: { type: 'array', items: { type: 'string', enum: STAGES } }, creator: str('Email of the person who started the task.'),
        created_after: str('RFC 3339 timestamp.'), created_before: str('RFC 3339 timestamp.'), limit: { type: 'integer', minimum: 1, maximum: 100 },
      }, ['factory']),
      run: async (a) => {
        const f = engine.factory(a.factory);
        const stages: Stage[] = Array.isArray(a.stage) ? a.stage : a.stage ? [a.stage] : [];
        const tasks = (await store.tasks.list({ factoryUid: f.uid }, { desc: true })).filter((t) =>
          visible(t) && (!stages.length || stages.includes(t.stage)) && (!a.creator || t.createdBy?.email?.toLowerCase() === String(a.creator).toLowerCase()) &&
          (!a.created_after || t.createdAt > new Date(a.created_after).toISOString()) && (!a.created_before || t.createdAt < new Date(a.created_before).toISOString()));
        return { tasks: tasks.slice(0, Math.min(100, Number(a.limit) || 50)).map(summary), total: tasks.length };
      },
    },
    {
      name: 'search_task', description: 'Searches task titles across all factories you can access.', inputSchema: obj({ query: str('Text to look for in task titles.') }, ['query']),
      run: async (a) => {
        const q = String(a.query ?? '').toLowerCase().trim() || fail('`query` is required');
        return { tasks: (await store.tasks.list({}, { desc: true })).filter((t) => visible(t) && t.title.toLowerCase().includes(q)).slice(0, 50).map(summary) };
      },
    },
    {
      name: 'get_task',
      description: 'Reads a task\'s status, run history, and outputs. Accepts a task ID or a reference such as a URL, issue, pull request, or branch. With start_working=true, also returns local setup guidance.',
      inputSchema: obj({ task: str('Task ID, task or run URL, pull request URL, ticket reference (linear:PAY-1) or URL, or branch name.'), factory: str('Limit the lookup to one factory.'), start_working: { type: 'boolean', description: 'Also return commands for continuing the task in a local worktree.' } }, ['task']),
      run: async (a) => {
        const t = await resolveTask(a.task ?? a.task_id ?? a.work_item_id, a.factory);
        const runs = await store.runs.list({ taskId: t.id });
        return {
          task: { ...(await taskDetailWire(engine, t)), url: taskUrl(t) },
          runs: runs.map((r) => { const w = runWire(engine, r); return { run_id: w.run_id, agent: w.agent_config?.name, state: w.state, parent_run_id: w.parent_run_id, started_at: w.started_at, finished_at: w.finished_at, result: r.result?.slice(0, 1200), url: runUrl(r.id) }; }),
          waiting_on_a_person: await Promise.all((await store.attention.list({ taskId: t.id, status: 'OPEN' })).map((x) => inboxWire(engine, x, { task: t, scope: 'team' }))),
          local_setup: a.start_working ? await localSetup(t) : undefined,
        };
      },
    },
    {
      name: 'message_foreman', description: 'Sends a message to a task\'s foreman.', inputSchema: obj({ task: str('Task ID or reference.'), message: str('Progress, a question, or a blocker.') }, ['task', 'message']),
      run: async (a) => {
        const t = await resolveTask(a.task ?? a.task_id);
        const out = await engine.taskMessage(t.id, String(a.message ?? ''));
        return { delivered: true, outcome: out.outcome, url: taskUrl(t) };
      },
    },
    {
      name: 'get_conversation', description: 'Reads a task\'s foreman conversation.', inputSchema: obj({ task: str('Task ID or reference.'), limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Most recent messages to return (default 50).' } }, ['task']),
      run: async (a) => {
        const t = await resolveTask(a.task ?? a.task_id);
        return { task_uid: t.id, url: taskUrl(t), messages: (await store.thread.list({ taskId: t.id })).slice(-Math.min(200, Number(a.limit) || 50)).map(threadWire) };
      },
    },
    {
      name: 'send_task', description: 'Creates a new task, or hands work back to an existing one.',
      inputSchema: obj({
        factory: str('Factory UID, name or alias. Required for a new task.'), title: str('Title of the task.'),
        note: str('What the foreman starts from: the goal, the relevant context and constraints, and any work already done.'),
        task_id: str('Hand work back to this existing task instead of creating one.'), branch: str('Pushed branch holding work the factory should see.'), pull_request_url: str('Pull request holding that work.'),
        ticket_ref: str('Originating ticket as <source>:<id>.'), ticket_url: str('URL of that ticket.'),
        notification_route: str('Where to tell you when the task needs attention or finishes; an id from list_notification_routes.'),
      }, ['note']),
      run: send,
    },
    {
      name: 'list_notification_routes', description: 'Lists the notification destinations available to you in a factory.', inputSchema: obj({ factory: str('Factory UID, name or alias.') }, ['factory']),
      run: async (a) => {
        engine.factory(a.factory);
        // Chat and tracker destinations appear here once those integrations are connected.
        return { routes: [{ id: 'inbox', kind: 'factory_inbox', description: `The Home page of this server (${cfg.publicUrl}), under "Waiting on you".`, default: true }] };
      },
    },
    {
      name: 'complete_task', description: 'Marks a task complete.', inputSchema: obj({ task: str('Task ID or reference.') }, ['task']),
      run: async (a) => {
        const t = await resolveTask(a.task ?? a.task_id);
        return { task: summary(await engine.updateTask(t.id, { stage: 'COMPLETE' })) };
      },
    },
    // Names from before this endpoint followed Warp's Factory MCP; still callable, no longer advertised.
    { name: 'dispatch_work', hidden: true, description: 'Deprecated: use send_task.', inputSchema: obj({}), run: (a) => send({ ...a, note: a.prompt }) },
    { name: 'send_followup', hidden: true, description: 'Deprecated: use message_foreman.', inputSchema: obj({}), run: async (a) => ({ delivered: true, ...(await engine.followUp(a.run_id, a.message)) }) },
    { name: 'get_run', hidden: true, description: 'Deprecated: use get_task.', inputSchema: obj({}), run: async (a) => runWire(engine, (await store.runs.get(a.run_id)) ?? fail(`run "${a.run_id}" not found`)) },
  ];
  tools.push({ ...tools.find((t) => t.name === 'get_task')!, name: 'get_work_item', hidden: true });
  return tools;
}

/** What this server can say about an integration: there is no browser authorization to run. */
function connection(engine: Engine, provider: string) {
  if (provider === 'github')
    return engine.cfg.githubWebhookSecret
      ? { provider, status: 'connected', detail: 'GitHub events are accepted at /api/v1/integrations/github/webhook with the configured webhook secret.' }
      : { provider, status: 'not_configured', detail: 'Set WF_GITHUB_WEBHOOK_SECRET and point a repository webhook at /api/v1/integrations/github/webhook.' };
  return { provider, status: 'not_available', detail: `The ${provider} integration is not implemented on this server yet.` };
}

function runTools(engine: Engine, run: RunRecord): ToolSpec[] {
  const def = engine.defFor(run);
  const agent = agentFor(def, run.agentName);
  if (!agent) return [];
  return callableTools(def, agent, run, engine.capabilities(run.factoryUid)).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, run: (args) => callTool(engine, run, t.name, args) }));
}

/** What a scorer's agent judge may do in the factory: read the run it is judging and the task around it. */
async function judgeTools(engine: Engine, scoreId: string): Promise<ToolSpec[]> {
  const score = await engine.store.scores.get(scoreId);
  const run = score && (await engine.store.runs.get(score.runId));
  if (!run) return [];
  return runTools(engine, run).filter((t) => ['get_run', 'get_task', 'memory_search'].includes(t.name));
}

/** `signedIn`: the bearer token belongs to the owner, a user or a service account (always true when the server has no API key). */
export async function handleMcp(engine: Engine, token: string | undefined, body: unknown, version: string, signedIn = !engine.cfg.apiKey || token === engine.cfg.apiKey): Promise<{ status: number; json?: unknown }> {
  let tools: ToolSpec[];
  const run = token ? (await engine.store.runs.list({ token }))[0] : undefined;
  const judged = !run && token ? await engine.store.getKv(`judge:${token}`) : undefined;
  if (run) tools = runTools(engine, run);
  else if (judged) tools = await judgeTools(engine, judged);
  else if (signedIn) tools = factoryMcp(engine);
  else return { status: 401, json: { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'invalid or missing bearer token' } } };

  const one = async (req: Rpc): Promise<unknown | undefined> => {
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: req.id, result });
    if (req.id === undefined || req.id === null) return undefined; // notifications get no response
    switch (req.method) {
      case 'initialize':
        return reply({ protocolVersion: req.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'factory', version } });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: tools.filter((t) => !t.hidden).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case 'tools/call': {
        const tool = tools.find((t) => t.name === req.params?.name);
        if (!tool) return reply({ content: [{ type: 'text', text: `Unknown tool "${req.params?.name}".` }], isError: true });
        try {
          const out = await tool.run(req.params?.arguments ?? {});
          return reply({ content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 2) }] });
        } catch (e) {
          const msg = e instanceof ApiError || e instanceof Error ? e.message : String(e);
          return reply({ content: [{ type: 'text', text: msg }], isError: true });
        }
      }
      default:
        return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `method not found: ${req.method}` } };
    }
  };

  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((r) => one(r as Rpc)))).filter((x) => x !== undefined);
    return out.length ? { status: 200, json: out } : { status: 202 };
  }
  if (!body || typeof body !== 'object' || typeof (body as Rpc).method !== 'string') return { status: 400, json: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } } };
  const out = await one(body as Rpc);
  return out === undefined ? { status: 202 } : { status: 200, json: out };
}
