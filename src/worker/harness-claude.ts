/**
 * Runs agent turns on Claude Code in headless mode (`claude -p`). The agent gets Claude Code's
 * built-in tools in the workspace plus the factory tools over MCP; a run's conversation is
 * continued across turns with `--resume`.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { JudgeResult, TurnResult, TurnJob } from '../core/job.js';
import { claudeSettings } from '../core/policy.js';
import { proxyEnv, startEgressProxy } from './egress.js';
import { type Harness, extractJson, routePrompt } from './harness.js';
import { childEnv, clip } from './proc.js';
import { containerized, isDocker, launch, reachable, workerAddress, workspacePath } from './sandbox.js';

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b?.type === 'text' ? b.text : `[${b?.type ?? 'content'}]`)).join('\n');
  return content == null ? '' : JSON.stringify(content);
}

function mcpConfig(job: TurnJob, url: string) {
  const servers: Record<string, unknown> = {
    factory: { type: 'http', url, headers: { Authorization: `Bearer ${job.mcp.token}` } },
  };
  for (const [name, s] of Object.entries(job.mcpServers as Record<string, { url?: string; headers?: unknown; command?: string; args?: unknown; env?: unknown }>)) {
    if (name === 'factory') continue;
    servers[name] = s.url ? { type: 'http', url: s.url, headers: s.headers } : { command: s.command, args: s.args ?? [], env: s.env };
  }
  return { mcpServers: servers };
}

export const claudeHarness: Harness = {
  async runTurn(job, ctx): Promise<TurnResult> {
    const c = ctx.cfg.harness.claude;
    // A model router decides the run's model with one small classification call before the turn.
    let routed: TurnResult['routed'];
    if (job.route) {
      const q = routePrompt(job);
      const verdict = await this.judge({ kind: 'judge', scoreId: '', harness: 'claude', model: ctx.cfg.harness.routerModel, system: q.system, prompt: q.prompt, labels: job.route.routes.map((r) => r.label) }, { signal: ctx.signal, cfg: ctx.cfg });
      const hit = job.route.routes.find((r) => r.label === verdict.label);
      routed = hit ? { label: hit.label, model: hit.model, effort: hit.effort } : undefined;
      job = { ...job, model: (hit ?? job.route.fallback).model, effort: (hit ?? job.route.fallback).effort };
    }
    const meta = path.join(ctx.cwd, '.factory');
    fs.mkdirSync(meta, { recursive: true });
    const mcpFile = path.join(meta, `mcp-${job.runId}.json`);
    const promptFile = path.join(meta, `system-${job.runId}.md`);
    fs.writeFileSync(mcpFile, JSON.stringify(mcpConfig(job, reachable(ctx.cfg, job.mcp.url))), { mode: 0o600 });
    fs.writeFileSync(promptFile, job.systemPrompt);

    // With live steering the prompt and every later message go in as stream-json lines, and the input stays open.
    const live = c.liveSteering;
    const userLine = (text: string) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`;
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose', ...(live ? ['--input-format', 'stream-json'] : []),
      '--model', job.model,
      '--permission-mode', c.permissionMode,
      '--mcp-config', mcpFile, '--strict-mcp-config',
      '--append-system-prompt-file', promptFile,
    ];
    // The team's command lists are enforced by a hook on the Bash tool.
    if (job.commands) args.push('--settings', JSON.stringify(claudeSettings(job.commands)));
    if (job.effort) args.push('--effort', job.effort);
    if (job.sessionId) args.push('--resume', job.sessionId);
    if (c.maxBudgetUsd) args.push('--max-budget-usd', String(c.maxBudgetUsd));
    if (c.allowedTools.length) args.push('--allowedTools', c.allowedTools.join(','));
    args.push(...c.extraArgs);

    // A network policy is enforced by a proxy that only lets the allowed hosts through.
    const proxy = job.network ? await startEgressProxy(job.network.allowed, (host) => ctx.emit({ type: 'system', text: `Network policy: blocked a request to ${host}` })) : undefined;
    const env: Record<string, string> = { ...job.env, ...(proxy ? proxyEnv(workerAddress(ctx.cfg), proxy.port, containerized(ctx.cfg) ? [workerAddress(ctx.cfg)] : []) : {}) };
    if (env.FACTORY_API_URL) env.FACTORY_API_URL = reachable(ctx.cfg, env.FACTORY_API_URL);
    const how = launch(ctx.cfg, job, ctx.cwd, c.bin, args, env);
    const child = spawn(how.command, how.args, { cwd: how.cwd, env: childEnv(how.env), stdio: ['pipe', 'pipe', 'pipe'] });
    const onAbort = () => {
      child.kill('SIGTERM');
      if (how.kill) spawn(how.kill.command, how.kill.args, { stdio: 'ignore' }).on('error', () => undefined);
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    let interrupted = false;
    /** Messages handed to the agent that it has not finished answering yet. */
    let awaiting = 1;
    const onInterrupt = () => {
      interrupted = true;
      // Live: ask the agent to stop the request it is on. Otherwise the process is the only handle on the turn.
      if (live && child.stdin.writable) child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: `interrupt-${Date.now()}`, request: { subtype: 'interrupt' } })}\n`);
      else child.kill('SIGINT');
    };
    ctx.interrupt.addEventListener('abort', onInterrupt, { once: true });
    if (live) {
      child.stdin.write(userLine(job.prompt));
      ctx.onSteer((text) => {
        if (!child.stdin.writable) return;
        awaiting++;
        child.stdin.write(userLine(text));
      });
    } else child.stdin.end(job.prompt);

    let sessionId = job.sessionId;
    let final: Record<string, any> | undefined;
    let stderr = '';
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));

    const lines = readline.createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.session_id) sessionId = msg.session_id;
      if (msg.type === 'assistant') {
        for (const b of msg.message?.content ?? []) {
          if (b.type === 'text' && b.text?.trim()) ctx.emit({ type: 'assistant', text: b.text });
          else if (b.type === 'thinking' && b.thinking?.trim()) ctx.emit({ type: 'thinking', text: b.thinking });
          else if (b.type === 'tool_use') ctx.emit({ type: 'tool_call', tool: { id: b.id, name: b.name, input: b.input } });
        }
      } else if (msg.type === 'user') {
        for (const b of Array.isArray(msg.message?.content) ? msg.message.content : []) {
          if (b.type === 'tool_result') ctx.emit({ type: 'tool_result', tool: { id: b.tool_use_id, name: '', output: clip(toolResultText(b.content), 8000), isError: !!b.is_error } });
        }
      } else if (msg.type === 'result') {
        final = msg;
        // Each message gets its own result; the turn is over when none is outstanding.
        if (live && (--awaiting <= 0 || interrupted)) child.stdin.end();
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
    fs.rmSync(mcpFile, { force: true });
    await proxy?.close();

    const usage = final?.usage ?? {};
    const stats = {
      sessionId,
      costUsd: typeof final?.total_cost_usd === 'number' ? final.total_cost_usd : undefined,
      inputTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
      outputTokens: usage.output_tokens ?? 0,
    };
    if (ctx.signal.aborted) return { ok: false, error: 'the turn was cancelled', routed, ...stats };
    // Stopped on request: the conversation is kept and resumed by the next message.
    if (interrupted) return { ok: true, interrupted: true, result: '', routed, ...stats };
    if (final && !final.is_error && final.subtype === 'success') return { ok: true, result: String(final.result ?? ''), routed, ...stats };
    const reason = final ? `${final.subtype ?? 'error'}: ${String(final.result ?? final.error ?? '').slice(0, 1500)}` : `claude exited with code ${code}: ${stderr.trim().slice(-1500) || 'no output'}`;
    return { ok: false, error: reason, routed, ...stats };
  },

  async judge(job, { signal, cfg }): Promise<JudgeResult> {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-judge-'));
    const args = ['-p', '--output-format', 'json', '--model', job.model, '--system-prompt', job.system, '--tools', '', '--strict-mcp-config', '--no-session-persistence'];
    const child = spawn(cfg.harness.claude.bin, args, { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const onAbort = () => child.kill('SIGTERM');
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdin.end(job.prompt);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    const code = await new Promise((resolve) => {
      child.on('error', (e) => {
        err += e.message;
        resolve(-1);
      });
      child.on('close', resolve);
    });
    signal.removeEventListener('abort', onAbort);
    fs.rmSync(cwd, { recursive: true, force: true });
    let reply: Record<string, any> | undefined;
    try {
      reply = JSON.parse(out);
    } catch { /* handled below */ }
    if (!reply || reply.is_error) return { ok: false, error: `judge call failed (exit ${code}): ${String(reply?.result ?? err).slice(0, 800)}` };
    const verdict = extractJson(String(reply.result ?? ''));
    if (!verdict || typeof verdict.label !== 'string') return { ok: false, error: `the judge did not return a JSON verdict: ${String(reply.result).slice(0, 400)}` };
    return { ok: true, label: verdict.label, reasoning: typeof verdict.reasoning === 'string' ? verdict.reasoning : undefined, costUsd: typeof reply.total_cost_usd === 'number' ? reply.total_cost_usd : undefined };
  },
};
