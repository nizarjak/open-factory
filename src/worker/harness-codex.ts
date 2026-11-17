/**
 * Runs agent turns on the Codex CLI in non-interactive mode (`codex exec --json`). The agent
 * gets Codex's own tools in the workspace plus the factory tools over MCP; a run's conversation
 * is continued across turns with `codex exec resume <thread>`.
 *
 * Everything is passed as `-c` configuration overrides, so the operator's own Codex
 * configuration and sign-in keep working. Codex has no flag to append to its system prompt, so
 * the agent's instructions go in as `developer_instructions`.
 */
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import type { JudgeResult, TurnJob, TurnResult } from '../core/job.js';
import { proxyEnv, startEgressProxy } from './egress.js';
import { type Harness, extractJson, routePrompt } from './harness.js';
import { childEnv, clip } from './proc.js';
import { containerized, isDocker, launch, reachable, workerAddress, workspacePath } from './sandbox.js';

/** A `-c key=value` pair; values are TOML, and a JSON string or array of strings is valid TOML. */
const set = (key: string, value: unknown) => ['-c', `${key}=${JSON.stringify(value)}`];
const table = (v: Record<string, string>) => `{ ${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)} = ${JSON.stringify(x)}`).join(', ')} }`;

function mcpArgs(job: TurnJob, url: string): string[] {
  const args = [...set('mcp_servers.factory.url', url), ...set('mcp_servers.factory.bearer_token_env_var', 'FACTORY_MCP_TOKEN')];
  for (const [name, s] of Object.entries(job.mcpServers as Record<string, { url?: string; headers?: Record<string, string>; command?: string; args?: string[]; env?: Record<string, string> }>)) {
    if (name === 'factory' || !/^[A-Za-z0-9_-]+$/.test(name)) continue;
    if (s.url) {
      args.push(...set(`mcp_servers.${name}.url`, s.url));
      if (s.headers && Object.keys(s.headers).length) args.push('-c', `mcp_servers.${name}.http_headers=${table(s.headers)}`);
    } else if (s.command) {
      args.push(...set(`mcp_servers.${name}.command`, s.command), ...set(`mcp_servers.${name}.args`, s.args ?? []));
      if (s.env && Object.keys(s.env).length) args.push('-c', `mcp_servers.${name}.env=${table(s.env)}`);
    }
  }
  return args;
}

export const codexHarness: Harness = {
  async runTurn(job, ctx): Promise<TurnResult> {
    const c = ctx.cfg.harness.codex;
    let routed: TurnResult['routed'];
    if (job.route) {
      const q = routePrompt(job);
      const verdict = await this.judge({ kind: 'judge', scoreId: '', harness: 'codex', model: job.route.fallback.model, system: q.system, prompt: q.prompt, labels: job.route.routes.map((r) => r.label) }, { signal: ctx.signal, cfg: ctx.cfg });
      const hit = job.route.routes.find((r) => r.label === verdict.label);
      routed = hit ? { label: hit.label, model: hit.model, effort: hit.effort } : undefined;
      job = { ...job, model: (hit ?? job.route.fallback).model, effort: (hit ?? job.route.fallback).effort };
    }
    const sandboxed = containerized(ctx.cfg);
    const args = [
      'exec', '--json', '--skip-git-repo-check',
      ...set('model', job.model), ...set('approval_policy', 'never'),
      // In a container the container is the sandbox; Codex's own would need privileges it does not have there.
      ...set('sandbox_mode', sandboxed ? 'danger-full-access' : c.sandbox),
      ...(job.effort ? set('model_reasoning_effort', job.effort) : []),
      ...set('developer_instructions', job.systemPrompt),
      ...mcpArgs(job, reachable(ctx.cfg, job.mcp.url)), ...c.extraArgs,
      ...(job.sessionId ? ['resume', job.sessionId] : []), '-',
    ];
    const proxy = job.network ? await startEgressProxy(job.network.allowed, (host) => ctx.emit({ type: 'system', text: `Network policy: blocked a request to ${host}` })) : undefined;
    const env: Record<string, string> = { ...job.env, FACTORY_MCP_TOKEN: job.mcp.token, ...(proxy ? proxyEnv(workerAddress(ctx.cfg), proxy.port, containerized(ctx.cfg) ? [workerAddress(ctx.cfg)] : []) : {}) };
    if (env.FACTORY_API_URL) env.FACTORY_API_URL = reachable(ctx.cfg, env.FACTORY_API_URL);
    const how = launch(ctx.cfg, job, ctx.cwd, c.bin, args, env);
    const child = spawn(how.command, how.args, { cwd: how.cwd, env: childEnv(how.env), stdio: ['pipe', 'pipe', 'pipe'] });
    const kill = (signal: NodeJS.Signals) => {
      child.kill(signal);
      if (how.kill) spawn(how.kill.command, how.kill.args, { stdio: 'ignore' }).on('error', () => undefined);
    };
    const onAbort = () => kill('SIGTERM');
    let interrupted = false;
    // Codex takes no input while it works: stopping the process is the only handle, and the thread is resumed later.
    const onInterrupt = () => ((interrupted = true), kill('SIGINT'));
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    ctx.interrupt.addEventListener('abort', onInterrupt, { once: true });
    child.stdin.end(job.prompt);

    let sessionId = job.sessionId;
    let result = '';
    let failure: string | undefined;
    let completed = false;
    const usage = { input: 0, output: 0 };
    let stderr = '';
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let ev: Record<string, any>;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      const item = ev.item as Record<string, any> | undefined;
      if (ev.type === 'thread.started') sessionId = ev.thread_id ?? sessionId;
      else if (ev.type === 'turn.completed') {
        completed = true;
        usage.input += ev.usage?.input_tokens ?? 0;
        usage.output += ev.usage?.output_tokens ?? 0;
      } else if (ev.type === 'turn.failed') failure = String(ev.error?.message ?? 'the turn failed');
      else if (ev.type === 'error') failure ??= String(ev.message ?? 'error');
      else if (ev.type === 'item.started' && item) {
        if (item.type === 'command_execution') ctx.emit({ type: 'tool_call', tool: { id: item.id, name: 'shell', input: { command: item.command } } });
        else if (item.type === 'mcp_tool_call') ctx.emit({ type: 'tool_call', tool: { id: item.id, name: `mcp__${item.server}__${item.tool}`, input: item.arguments ?? {} } });
      } else if (ev.type === 'item.completed' && item) {
        if (item.type === 'agent_message' && item.text?.trim()) {
          result = item.text;
          ctx.emit({ type: 'assistant', text: item.text });
        } else if (item.type === 'reasoning' && item.text?.trim()) ctx.emit({ type: 'thinking', text: item.text });
        else if (item.type === 'command_execution') ctx.emit({ type: 'tool_result', tool: { id: item.id, name: 'shell', output: clip(String(item.aggregated_output ?? ''), 8000), isError: item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0) } });
        else if (item.type === 'mcp_tool_call') {
          const text = item.error?.message ?? (item.result?.content ?? []).map((b: { type: string; text?: string }) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n');
          ctx.emit({ type: 'tool_result', tool: { id: item.id, name: `mcp__${item.server}__${item.tool}`, output: clip(String(text ?? ''), 8000), isError: item.status === 'failed' || !!item.error } });
        } else if (item.type === 'file_change') {
          ctx.emit({ type: 'tool_call', tool: { id: item.id, name: 'apply_patch', input: { changes: item.changes } } });
          ctx.emit({ type: 'tool_result', tool: { id: item.id, name: 'apply_patch', output: (item.changes ?? []).map((x: { kind: string; path: string }) => `${x.kind} ${x.path}`).join('\n'), isError: item.status === 'failed' } });
        } else if (item.type === 'web_search') ctx.emit({ type: 'tool_call', tool: { id: item.id, name: 'web_search', input: { query: item.query } } });
        else if (item.type === 'error') ctx.emit({ type: 'system', text: `Codex: ${item.message}` });
      }
    });

    const code: number | null = await new Promise((resolve) => {
      child.on('error', (e) => {
        stderr += `\n${e.message}`;
        resolve(-1);
      });
      child.on('close', resolve);
    });
    ctx.signal.removeEventListener('abort', onAbort);
    ctx.interrupt.removeEventListener('abort', onInterrupt);
    await proxy?.close();

    // Codex does not report what a turn cost.
    const stats = { sessionId, routed, inputTokens: usage.input, outputTokens: usage.output };
    if (ctx.signal.aborted) return { ok: false, error: 'the turn was cancelled', ...stats };
    if (interrupted) return { ok: true, interrupted: true, result: '', ...stats };
    if (completed && !failure) return { ok: true, result, ...stats };
    return { ok: false, error: failure ?? `codex exited with code ${code}: ${stderr.trim().slice(-1500) || 'no output'}`, ...stats };
  },

  async judge(job, { signal, cfg }): Promise<JudgeResult> {
    const args = ['exec', '--json', '--skip-git-repo-check', '--ephemeral', ...set('model', job.model), ...set('approval_policy', 'never'), ...set('sandbox_mode', 'read-only'), ...set('developer_instructions', job.system), '-'];
    const child = spawn(cfg.harness.codex.bin, args, { env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const onAbort = () => child.kill('SIGTERM');
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdin.end(job.prompt);
    let reply = '';
    let failure: string | undefined;
    let err = '';
    child.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const ev = JSON.parse(line);
        if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') reply = ev.item.text ?? reply;
        else if (ev.type === 'turn.failed') failure = String(ev.error?.message ?? 'the turn failed');
        else if (ev.type === 'error') failure ??= String(ev.message ?? 'error');
      } catch { /* not an event */ }
    });
    const code = await new Promise((resolve) => {
      child.on('error', (e) => {
        err += e.message;
        resolve(-1);
      });
      child.on('close', resolve);
    });
    signal.removeEventListener('abort', onAbort);
    if (failure || !reply) return { ok: false, error: `judge call failed (exit ${code}): ${(failure ?? err).slice(0, 800)}` };
    const verdict = extractJson(reply);
    if (!verdict || typeof verdict.label !== 'string') return { ok: false, error: `the judge did not return a JSON verdict: ${reply.slice(0, 400)}` };
    return { ok: true, label: verdict.label, reasoning: typeof verdict.reasoning === 'string' ? verdict.reasoning : undefined };
  },
};
