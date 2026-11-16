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
import type { JudgeResult, TurnResult, TurnTask } from '../core/task.js';
import { type Harness, extractJson } from './harness.js';

/** Variables that mark "running inside Claude Code"; a nested CLI must not inherit them. */
const STRIP_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'];
const childEnv = (extra: Record<string, string> = {}) => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const k of STRIP_ENV) delete env[k];
  return env;
};
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… [${s.length - n} more characters]` : s);

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b?.type === 'text' ? b.text : `[${b?.type ?? 'content'}]`)).join('\n');
  return content == null ? '' : JSON.stringify(content);
}

function mcpConfig(task: TurnTask) {
  const servers: Record<string, unknown> = {
    factory: { type: 'http', url: task.mcp.url, headers: { Authorization: `Bearer ${task.mcp.token}` } },
  };
  for (const [name, s] of Object.entries(task.mcpServers as Record<string, { url?: string; headers?: unknown; command?: string; args?: unknown; env?: unknown }>)) {
    if (name === 'factory') continue;
    servers[name] = s.url ? { type: 'http', url: s.url, headers: s.headers } : { command: s.command, args: s.args ?? [], env: s.env };
  }
  return { mcpServers: servers };
}

export const claudeHarness: Harness = {
  async runTurn(task, ctx): Promise<TurnResult> {
    const c = ctx.cfg.harness.claude;
    const meta = path.join(ctx.cwd, '.factory');
    fs.mkdirSync(meta, { recursive: true });
    const mcpFile = path.join(meta, `mcp-${task.runId}.json`);
    const promptFile = path.join(meta, `system-${task.runId}.md`);
    fs.writeFileSync(mcpFile, JSON.stringify(mcpConfig(task)), { mode: 0o600 });
    fs.writeFileSync(promptFile, task.systemPrompt);

    const args = [
      '-p', '--output-format', 'stream-json', '--verbose',
      '--model', task.model,
      '--permission-mode', c.permissionMode,
      '--mcp-config', mcpFile, '--strict-mcp-config',
      '--append-system-prompt-file', promptFile,
    ];
    if (task.effort) args.push('--effort', task.effort);
    if (task.sessionId) args.push('--resume', task.sessionId);
    if (c.maxBudgetUsd) args.push('--max-budget-usd', String(c.maxBudgetUsd));
    if (c.allowedTools.length) args.push('--allowedTools', c.allowedTools.join(','));
    args.push(...c.extraArgs);

    const child = spawn(c.bin, args, { cwd: ctx.cwd, env: childEnv(task.env), stdio: ['pipe', 'pipe', 'pipe'] });
    const onAbort = () => child.kill('SIGTERM');
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    child.stdin.end(task.prompt);

    let sessionId = task.sessionId;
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
    fs.rmSync(mcpFile, { force: true });

    const usage = final?.usage ?? {};
    const stats = {
      sessionId,
      costUsd: typeof final?.total_cost_usd === 'number' ? final.total_cost_usd : undefined,
      inputTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
      outputTokens: usage.output_tokens ?? 0,
    };
    if (ctx.signal.aborted) return { ok: false, error: 'the turn was cancelled', ...stats };
    if (final && !final.is_error && final.subtype === 'success') return { ok: true, result: String(final.result ?? ''), ...stats };
    const reason = final ? `${final.subtype ?? 'error'}: ${String(final.result ?? final.error ?? '').slice(0, 1500)}` : `claude exited with code ${code}: ${stderr.trim().slice(-1500) || 'no output'}`;
    return { ok: false, error: reason, ...stats };
  },

  async judge(task, { signal, cfg }): Promise<JudgeResult> {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-judge-'));
    const args = ['-p', '--output-format', 'json', '--model', task.model, '--system-prompt', task.system, '--tools', '', '--strict-mcp-config', '--no-session-persistence'];
    const child = spawn(cfg.harness.claude.bin, args, { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const onAbort = () => child.kill('SIGTERM');
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdin.end(task.prompt);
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
