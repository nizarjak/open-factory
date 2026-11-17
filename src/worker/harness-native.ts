/**
 * This server's own agent: a tool loop over any OpenAI-compatible chat completions endpoint
 * (Fireworks, Together, OpenRouter, vLLM, Ollama, an OpenAI key of your own). It is what runs
 * `custom:<model>` models, where Warp would run its own Warp Agent, which is not available
 * outside Warp. The agent has a shell and file tools in the task's workspace, and the factory's
 * tools and the definition's MCP servers under the names Claude Code gives them
 * (`mcp__<server>__<tool>`), so the same agent instructions work on either harness.
 *
 * The conversation is kept in the workspace (`.factory/sessions/`), which is how a later turn
 * continues it. Messages sent while a turn runs are picked up before the next model call.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Inference } from '../core/inference.js';
import type { JudgeResult, TurnJob, TurnResult } from '../core/job.js';
import { commandBlocked } from '../core/policy.js';
import { proxyEnv, startEgressProxy } from './egress.js';
import { type Harness, type TurnContext, extractJson, routePrompt } from './harness.js';
import { type McpClient, McpHttp, McpStdio } from './mcp-client.js';
import { childEnv, clip } from './proc.js';
import { containerized, isDocker, launch, reachable, workerAddress, workspacePath } from './sandbox.js';

interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
interface Message { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string }
interface ToolDef { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }
interface Usage { input: number; output: number }

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required });
const BUILTIN: ToolDef[] = [
  { type: 'function', function: { name: 'shell', description: 'Run a bash command in the workspace and return its output and exit code. Use it for git, builds, tests and searching (grep, find).', parameters: obj({ command: { type: 'string' }, timeout_seconds: { type: 'integer', description: 'Default 120, at most 600.' } }, ['command']) } },
  { type: 'function', function: { name: 'read_file', description: 'Read a text file, with line numbers. `offset` is the first line (1-based) and `limit` the number of lines.', parameters: obj({ path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, ['path']) } },
  { type: 'function', function: { name: 'write_file', description: 'Create or replace a file with the given content.', parameters: obj({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']) } },
  { type: 'function', function: { name: 'edit_file', description: 'Replace an exact string in a file. `old_string` must occur exactly once unless `replace_all` is true.', parameters: obj({ path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, ['path', 'old_string', 'new_string']) } },
];

/** One chat completion, retried on overload and server errors. */
async function complete(inf: Inference, body: Record<string, unknown>, signal: AbortSignal): Promise<{ message: Message & { reasoning_content?: string }; usage: Usage }> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${inf.baseUrl}/chat/completions`, {
      method: 'POST', signal, headers: { 'content-type': 'application/json', ...(inf.apiKey ? { authorization: `Bearer ${inf.apiKey}` } : {}) },
      body: JSON.stringify({ model: inf.model, ...body }),
    });
    if (res.ok) {
      const data = (await res.json()) as { choices?: { message: Message & { reasoning_content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
      const message = data.choices?.[0]?.message;
      if (!message) throw new Error('the endpoint returned no message');
      return { message, usage: { input: data.usage?.prompt_tokens ?? 0, output: data.usage?.completion_tokens ?? 0 } };
    }
    const text = (await res.text()).slice(0, 600);
    if ((res.status !== 429 && res.status < 500) || attempt >= 4) throw new Error(`the inference endpoint "${inf.endpoint}" answered ${res.status}: ${text}`);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 500 * 2 ** attempt);
      signal.addEventListener('abort', () => (clearTimeout(t), reject(new Error('aborted'))), { once: true });
    });
  }
}

const costOf = (inf: Inference, u: Usage) => (inf.pricing ? (u.input * inf.pricing.input + u.output * inf.pricing.output) / 1_000_000 : undefined);

/** Drops the oldest tool outputs once the conversation outgrows the budget. */
function trim(messages: Message[], budget: number) {
  let total = messages.reduce((n, m) => n + (m.content?.length ?? 0) + JSON.stringify(m.tool_calls ?? '').length, 0);
  for (const m of messages) {
    if (total <= budget) return;
    if (m.role !== 'tool' || (m.content?.length ?? 0) < 400) continue;
    total -= m.content!.length;
    m.content = '[output dropped to save context]';
  }
}

class Workspace {
  constructor(private job: TurnJob, private ctx: TurnContext, private env: Record<string, string>) {}

  /** A path the agent named, as a path on this machine. In a container the agent only has the workspace. */
  private at(p: string): string {
    const docker = containerized(this.ctx.cfg);
    const mapped = isDocker(this.ctx.cfg) && (p === '/workspace' || p.startsWith('/workspace/')) ? path.join(this.ctx.cwd, p.slice('/workspace'.length)) : p;
    const abs = path.resolve(this.ctx.cwd, mapped);
    if (docker && abs !== this.ctx.cwd && !abs.startsWith(`${this.ctx.cwd}${path.sep}`)) throw new Error('that path is outside the workspace');
    return abs;
  }

  read(a: { path: string; offset?: number; limit?: number }): string {
    const lines = fs.readFileSync(this.at(a.path), 'utf8').split('\n');
    const from = Math.max(1, Number(a.offset) || 1);
    const count = Math.min(2000, Math.max(1, Number(a.limit) || 2000));
    const out = lines.slice(from - 1, from - 1 + count).map((l, i) => `${String(from + i).padStart(5)}\t${l}`).join('\n');
    return from - 1 + count < lines.length ? `${out}\n… [${lines.length - (from - 1 + count)} more lines]` : out;
  }
  write(a: { path: string; content: string }): string {
    const file = this.at(a.path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, String(a.content ?? ''));
    return `wrote ${a.path}`;
  }
  edit(a: { path: string; old_string: string; new_string: string; replace_all?: boolean }): string {
    const file = this.at(a.path);
    const text = fs.readFileSync(file, 'utf8');
    const n = a.old_string ? text.split(a.old_string).length - 1 : 0;
    if (!n) throw new Error('`old_string` was not found in the file');
    if (n > 1 && !a.replace_all) throw new Error(`\`old_string\` occurs ${n} times; add context to make it unique, or set replace_all`);
    fs.writeFileSync(file, a.replace_all ? text.split(a.old_string).join(a.new_string) : text.replace(a.old_string, () => a.new_string));
    return `edited ${a.path} (${n} replacement${n === 1 ? '' : 's'})`;
  }
  /** Runs a command where the agent's processes run: here, or in a container that sees only the workspace. */
  shell(a: { command: string; timeout_seconds?: number }, signal: AbortSignal): Promise<{ text: string; isError: boolean }> {
    const blocked = this.job.commands && commandBlocked(this.job.commands, String(a.command ?? ''));
    if (blocked) return Promise.resolve({ text: blocked, isError: true });
    const seconds = Math.min(600, Math.max(1, Number(a.timeout_seconds) || this.ctx.cfg.harness.native.shellTimeoutSeconds));
    const how = launch(this.ctx.cfg, this.job, this.ctx.cwd, 'bash', ['-lc', String(a.command ?? '')], this.env);
    return new Promise((resolve) => {
      const child = spawn(how.command, how.args, { cwd: how.cwd, env: childEnv(how.env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let out = '';
      let timedOut = false;
      const add = (d: Buffer) => (out = (out + d).slice(-60_000));
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      const stop = () => {
        try {
          process.kill(-child.pid!, 'SIGTERM');
        } catch { /* already gone */ }
        if (how.kill) spawn(how.kill.command, how.kill.args, { stdio: 'ignore' }).on('error', () => undefined);
      };
      const timer = setTimeout(() => ((timedOut = true), stop()), seconds * 1000);
      signal.addEventListener('abort', stop, { once: true });
      const done = (code: number | null, note = '') => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        resolve({ text: `${clip(out.trim(), 30_000)}${note}\n[exit code ${code ?? 'none'}]`.trim(), isError: code !== 0 });
      };
      child.on('error', (e) => done(-1, `\n${e.message}`));
      child.on('close', (code) => done(code, timedOut ? `\n[stopped after ${seconds}s]` : ''));
    });
  }
}

/** The MCP servers of a job and the tools they offer, under `mcp__<server>__<tool>` names. */
async function connectMcp(job: TurnJob, ctx: TurnContext, env: Record<string, string>) {
  const clients: McpClient[] = [];
  const tools: ToolDef[] = [];
  const route = new Map<string, { client: McpClient; tool: string }>();
  const servers: [string, McpClient][] = [['factory', new McpHttp(job.mcp.url, { authorization: `Bearer ${job.mcp.token}` })]];
  for (const [name, s] of Object.entries(job.mcpServers as Record<string, { url?: string; headers?: Record<string, string>; command?: string; args?: string[]; env?: Record<string, string> }>)) {
    if (name === 'factory') continue;
    if (s.url) servers.push([name, new McpHttp(s.url, s.headers ?? {})]);
    else if (s.command && !containerized(ctx.cfg)) servers.push([name, new McpStdio(s.command, s.args ?? [], childEnv({ ...env, ...(s.env ?? {}) }), ctx.cwd)]);
    else ctx.emit({ type: 'system', text: `MCP server "${name}" is started by a command, which this harness only does outside a container; skipped` });
  }
  for (const [name, client] of servers) {
    clients.push(client);
    try {
      for (const t of await client.listTools()) {
        const full = `mcp__${name}__${t.name}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
        route.set(full, { client, tool: t.name });
        tools.push({ type: 'function', function: { name: full, description: (t.description ?? '').slice(0, 1024), parameters: t.inputSchema ?? { type: 'object', properties: {} } } });
      }
    } catch (e) {
      ctx.emit({ type: 'system', text: `MCP server "${name}" could not be reached: ${(e as Error).message}` });
    }
  }
  return { tools, route, close: () => clients.forEach((c) => c.close()) };
}

const ENVIRONMENT = (cwd: string) =>
  `## Environment\nYou work in the directory ${cwd} with the tools \`shell\`, \`read_file\`, \`write_file\` and \`edit_file\`. Paths are relative to it. Work until the task is done; your last message, sent without a tool call, is your report.`;

export const nativeHarness: Harness = {
  async runTurn(job, ctx): Promise<TurnResult> {
    const cfg = ctx.cfg.harness.native;
    if (!job.inference) return { ok: false, error: `the model "${job.model}" is not served by an inference endpoint on this server; the native harness runs \`custom:<model>\` models` };
    let inf = job.inference;
    const used: Usage = { input: 0, output: 0 };
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    ctx.interrupt.addEventListener('abort', onAbort, { once: true });

    // A model router decides the run's model with one small call before the turn.
    let routed: TurnResult['routed'];
    if (job.route) {
      const q = routePrompt(job);
      const verdict = await this.judge({ kind: 'judge', scoreId: '', harness: 'native', model: inf.model, system: q.system, prompt: q.prompt, labels: job.route.routes.map((r) => r.label), inference: inf }, { signal: stop.signal, cfg: ctx.cfg });
      const hit = job.route.routes.find((r) => r.label === verdict.label);
      if (hit?.inference) {
        routed = { label: hit.label, model: hit.model, effort: hit.effort, inference: hit.inference };
        inf = hit.inference;
      }
    }

    const sessionId = job.sessionId ?? randomUUID();
    const file = path.join(ctx.cwd, '.factory', 'sessions', `${sessionId}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let messages: Message[] = [];
    if (job.sessionId && fs.existsSync(file)) messages = JSON.parse(fs.readFileSync(file, 'utf8')).messages;
    if (!messages.length) messages.push({ role: 'system', content: `${job.systemPrompt}\n\n${ENVIRONMENT(workspacePath(ctx.cfg, ctx.cwd))}` });
    messages.push({ role: 'user', content: job.prompt });
    const save = () => fs.writeFileSync(file, JSON.stringify({ model: inf.model, messages }));

    const proxy = job.network ? await startEgressProxy(job.network.allowed, (host) => ctx.emit({ type: 'system', text: `Network policy: blocked a request to ${host}` })) : undefined;
    const env: Record<string, string> = { ...job.env, ...(proxy ? proxyEnv(workerAddress(ctx.cfg), proxy.port, containerized(ctx.cfg) ? [workerAddress(ctx.cfg)] : []) : {}) };
    if (env.FACTORY_API_URL) env.FACTORY_API_URL = reachable(ctx.cfg, env.FACTORY_API_URL);
    const ws = new Workspace(job, ctx, env);
    const mcp = await connectMcp(job, ctx, env);
    const tools = [...BUILTIN, ...mcp.tools];
    const steered: string[] = [];
    ctx.onSteer((text) => steered.push(text));

    const finish = async (r: Omit<TurnResult, 'sessionId' | 'inputTokens' | 'outputTokens' | 'costUsd' | 'routed'>): Promise<TurnResult> => {
      save();
      mcp.close();
      await proxy?.close();
      ctx.signal.removeEventListener('abort', onAbort);
      ctx.interrupt.removeEventListener('abort', onAbort);
      return { ...r, sessionId, routed, inputTokens: used.input, outputTokens: used.output, costUsd: costOf(inf, used) };
    };
    /** Every tool call of an assistant message needs an answer before the conversation can go on. */
    const settle = (calls: ToolCall[], note: string) => {
      for (const c of calls) if (!messages.some((m) => m.role === 'tool' && m.tool_call_id === c.id)) messages.push({ role: 'tool', tool_call_id: c.id, content: note });
    };
    const stopped = () => (ctx.signal.aborted ? finish({ ok: false, error: 'the turn was cancelled' }) : finish({ ok: true, interrupted: true, result: '' }));

    let last = '';
    try {
      for (let step = 0; step < cfg.maxSteps; step++) {
        for (const text of steered.splice(0)) messages.push({ role: 'user', content: text });
        trim(messages, cfg.contextChars);
        let reply: Awaited<ReturnType<typeof complete>>;
        try {
          reply = await complete(inf, { messages, tools }, stop.signal);
        } catch (e) {
          if (stop.signal.aborted) return await stopped();
          return await finish({ ok: false, error: (e as Error).message });
        }
        used.input += reply.usage.input;
        used.output += reply.usage.output;
        const m = reply.message;
        const calls = m.tool_calls ?? [];
        messages.push({ role: 'assistant', content: m.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
        if (m.reasoning_content?.trim()) ctx.emit({ type: 'thinking', text: m.reasoning_content });
        if (m.content?.trim()) ctx.emit({ type: 'assistant', text: m.content });
        if (!calls.length) {
          last = m.content ?? '';
          // A message that arrived while the agent was finishing gets its own answer.
          if (steered.length) continue;
          return await finish({ ok: true, result: last });
        }
        for (const call of calls) {
          let args: Record<string, any> = {};
          let out: { text: string; isError: boolean };
          const name = call.function.name;
          try {
            args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
            ctx.emit({ type: 'tool_call', tool: { id: call.id, name, input: args } });
            const remote = mcp.route.get(name);
            if (remote) out = await remote.client.callTool(remote.tool, args, stop.signal);
            else if (name === 'shell') out = await ws.shell(args as { command: string }, stop.signal);
            else if (name === 'read_file') out = { text: ws.read(args as { path: string }), isError: false };
            else if (name === 'write_file') out = { text: ws.write(args as { path: string; content: string }), isError: false };
            else if (name === 'edit_file') out = { text: ws.edit(args as { path: string; old_string: string; new_string: string }), isError: false };
            else out = { text: `there is no tool named ${name}`, isError: true };
          } catch (e) {
            if (!Object.keys(args).length && call.function.arguments) ctx.emit({ type: 'tool_call', tool: { id: call.id, name, input: { arguments: call.function.arguments } } });
            out = { text: (e as Error).message, isError: true };
          }
          if (stop.signal.aborted) {
            settle(calls, 'The turn was interrupted before this tool finished.');
            return await stopped();
          }
          ctx.emit({ type: 'tool_result', tool: { id: call.id, name, output: clip(out.text, 8000), isError: out.isError } });
          messages.push({ role: 'tool', tool_call_id: call.id, content: clip(out.text, 30_000) || '(no output)' });
        }
        save();
      }
      return await finish({ ok: false, error: `the turn was stopped after ${cfg.maxSteps} model calls without finishing` });
    } catch (e) {
      return await finish({ ok: false, error: (e as Error).message });
    }
  },

  async judge(job, { signal }): Promise<JudgeResult> {
    if (!job.inference) return { ok: false, error: `the model "${job.model}" is not served by an inference endpoint on this server` };
    try {
      const { message, usage } = await complete(job.inference, { messages: [{ role: 'system', content: job.system }, { role: 'user', content: job.prompt }] }, signal);
      const verdict = extractJson(message.content ?? '');
      if (!verdict || typeof verdict.label !== 'string') return { ok: false, error: `the judge did not return a JSON verdict: ${String(message.content).slice(0, 400)}` };
      return { ok: true, label: verdict.label, reasoning: typeof verdict.reasoning === 'string' ? verdict.reasoning : undefined, costUsd: costOf(job.inference, usage) };
    } catch (e) {
      return { ok: false, error: `judge call failed: ${(e as Error).message}` };
    }
  },
};
