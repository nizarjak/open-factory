/**
 * A minimal, stateless MCP server over Streamable HTTP (JSON responses only).
 *
 * Two audiences share the endpoint, told apart by the bearer token:
 *  - a run token  -> the factory tools of that run (what agents inside the factory use);
 *  - the API key  -> intake tools for an outside coding agent to send work into a factory.
 */
import { agentFor } from '../core/agents.js';
import { ApiError, type Engine, publicRun } from '../core/engine.js';
import type { RunRecord } from '../core/store.js';
import { callTool, toolsFor } from '../core/tools.js';

interface Rpc { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: any }
interface ToolSpec { name: string; description: string; inputSchema: unknown; run(args: any): Promise<unknown> }

const str = (description: string) => ({ type: 'string', description });

function externalTools(engine: Engine): ToolSpec[] {
  return [
    {
      name: 'list_factories', description: 'Lists the factories on this server.',
      inputSchema: { type: 'object', properties: { search: str('Filter by name or alias.') } },
      run: async (a) => engine.listFactories(a.search).map((f) => ({ uid: f.uid, name: f.definition?.factory.name ?? f.uid, alias: f.definition?.factory.alias, description: f.definition?.factory.description, valid: f.valid })),
    },
    {
      name: 'dispatch_work', description: 'Sends a request to a factory\'s foreman. Returns the run and work item IDs.',
      inputSchema: { type: 'object', properties: { factory: str('Factory UID.'), prompt: str('The request.'), title: str('Optional title.'), ticket_ref: str('Originating ticket, as <source>:<id>.') }, required: ['factory', 'prompt'] },
      run: async (a) => {
        const { run, workItem } = await engine.dispatch(a.factory, { prompt: a.prompt, title: a.title, ticketRef: a.ticket_ref, source: { kind: 'mcp' } });
        return { run_id: run.id, work_item_id: workItem.id, state: run.state };
      },
    },
    {
      name: 'get_work_item', description: 'Returns a work item with its stage, runs, open human gates and artifacts.',
      inputSchema: { type: 'object', properties: { work_item_id: str('Work item ID.') }, required: ['work_item_id'] },
      run: async (a) => {
        const s = engine.store;
        const workItem = await s.workItems.get(a.work_item_id);
        if (!workItem) throw new Error(`work item "${a.work_item_id}" not found`);
        return {
          work_item: workItem,
          runs: (await s.runs.list({ workItemId: workItem.id })).map((r) => ({ run_id: r.id, agent: r.agentName, state: r.state, result: r.result })),
          waiting_on_human: (await s.attention.list({ workItemId: workItem.id, status: 'OPEN' })).map((x) => ({ id: x.id, kind: x.kind, title: x.title, body: x.body })),
          artifacts: await s.artifacts.list({ workItemId: workItem.id }),
          thread: (await s.thread.list({ workItemId: workItem.id })).slice(-20),
        };
      },
    },
    {
      name: 'get_run', description: 'Returns a run\'s state and latest result.',
      inputSchema: { type: 'object', properties: { run_id: str('Run ID.') }, required: ['run_id'] },
      run: async (a) => {
        const r = await engine.store.runs.get(a.run_id);
        if (!r) throw new Error(`run "${a.run_id}" not found`);
        return publicRun(r);
      },
    },
    {
      name: 'send_followup', description: 'Sends a follow-up message to a run (usually a work item\'s foreman run).',
      inputSchema: { type: 'object', properties: { run_id: str('Run ID.'), message: str('The message.') }, required: ['run_id', 'message'] },
      run: async (a) => {
        await engine.followUp(a.run_id, a.message);
        return { delivered: true };
      },
    },
  ];
}

function runTools(engine: Engine, run: RunRecord): ToolSpec[] {
  const def = engine.def(run.factoryUid);
  const agent = agentFor(def, run.agentName);
  if (!agent) return [];
  return toolsFor(def, agent, run).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, run: (args) => callTool(engine, run, t.name, args) }));
}

export async function handleMcp(engine: Engine, token: string | undefined, body: unknown, version: string): Promise<{ status: number; json?: unknown }> {
  let tools: ToolSpec[];
  const run = token ? (await engine.store.runs.list({ token }))[0] : undefined;
  if (run) tools = runTools(engine, run);
  else if (!engine.cfg.apiKey || token === engine.cfg.apiKey) tools = externalTools(engine);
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
        return reply({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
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
