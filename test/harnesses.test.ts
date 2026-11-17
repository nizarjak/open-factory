/** The Codex and native harnesses, against a stand-in CLI and a stand-in OpenAI-compatible endpoint. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type * as W from '../src/api/types.js';
import { loadConfig } from '../src/config.js';
import type { TurnJob } from '../src/core/job.js';
import type { NewRunEvent } from '../src/core/types.js';
import { scaffold, writeFiles } from '../src/definition/template.js';
import { start } from '../src/server/start.js';
import { codexHarness } from '../src/worker/harness-codex.js';
import type { TurnContext } from '../src/worker/harness.js';
import { nativeHarness } from '../src/worker/harness-native.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-harness-'));
const closers: (() => Promise<unknown> | unknown)[] = [];
after(async () => {
  for (const c of closers) await c();
  fs.rmSync(tmp, { recursive: true, force: true });
});
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
const serve = async (handler: (body: any, req: http.IncomingMessage) => unknown) => {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', async () => {
      const out = await handler(raw ? JSON.parse(raw) : undefined, req);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out ?? {}));
    });
  });
  const port = await freePort();
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return `http://127.0.0.1:${port}`;
};
const context = (cfg: ReturnType<typeof loadConfig>, cwd: string) => {
  const events: NewRunEvent[] = [];
  const interrupt = new AbortController();
  let steer: (text: string) => void = () => undefined;
  const ctx: TurnContext = { cwd, cfg, signal: new AbortController().signal, interrupt: interrupt.signal, emit: (e) => events.push(e), onSteer: (h) => (steer = h) };
  return { ctx, events, interrupt, steer: (text: string) => steer(text) };
};
const job = (extra: Partial<TurnJob>): TurnJob => ({
  kind: 'turn', runId: 'run-1', factoryUid: 'f', taskId: 't', workspaceId: 't', agentName: 'implement', agentType: 'IMPLEMENT', harness: 'x', model: 'm',
  systemPrompt: 'You are the implement agent.\nUse "care".', prompt: 'Add a changelog.', workspace: { repositories: [], branch: 'factory/t', setupCommands: [], skills: [], definition: [] },
  env: { FACTORY_RUN_ID: 'run-1' }, mcp: { url: 'http://127.0.0.1:1/api/v1/mcp', token: 'run-token' }, mcpServers: {}, ...extra,
} as TurnJob);
const baseCfg = () => loadConfig({ configFile: path.join(tmp, 'none.yaml'), dataDir: path.join(tmp, 'data') }, {});

test('the Codex harness drives `codex exec --json`, maps its events and resumes the thread', async () => {
  const cwd = fs.mkdtempSync(path.join(tmp, 'codex-'));
  const log = path.join(cwd, 'calls.jsonl');
  const bin = path.join(tmp, 'fake-codex.mjs');
  // A stand-in for the CLI: records how it was called and prints the event stream Codex documents.
  fs.writeFileSync(bin, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', (d) => (prompt += d)).on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, prompt, token: process.env.FACTORY_MCP_TOKEN, key: process.env.CODEX_API_KEY ?? null }) + '\\n');
  const out = (o) => console.log(JSON.stringify(o));
  out({ type: 'thread.started', thread_id: 'thread-42' });
  out({ type: 'turn.started' });
  if (prompt.includes('explode')) { out({ type: 'turn.failed', error: { message: 'model overloaded' } }); return; }
  out({ type: 'item.completed', item: { id: 'i0', type: 'reasoning', text: 'Look at the repo first.' } });
  out({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'bash -lc ls', status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'bash -lc ls', aggregated_output: 'README.md\\n', exit_code: 0, status: 'completed' } });
  out({ type: 'item.started', item: { id: 'i2', type: 'mcp_tool_call', server: 'factory', tool: 'get_task', arguments: {}, status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'i2', type: 'mcp_tool_call', server: 'factory', tool: 'get_task', arguments: {}, result: { content: [{ type: 'text', text: '{"stage":"IMPLEMENT"}' }] }, status: 'completed' } });
  out({ type: 'item.completed', item: { id: 'i3', type: 'file_change', changes: [{ path: 'CHANGELOG.md', kind: 'add' }], status: 'completed' } });
  out({ type: 'item.completed', item: { id: 'i4', type: 'agent_message', text: 'Added CHANGELOG.md.' } });
  out({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 200, output_tokens: 90 } });
});
`, { mode: 0o755 });
  const cfg = baseCfg();
  cfg.harness.codex.bin = bin;

  const first = context(cfg, cwd);
  const r1 = await codexHarness.runTurn(job({ harness: 'codex', model: 'gpt-5.3-codex', effort: 'high', env: { FACTORY_RUN_ID: 'run-1', CODEX_API_KEY: 'sk-codex' }, mcpServers: { docs: { url: 'https://docs.example.com/mcp', headers: { 'x-team': 'core' } }, files: { command: 'npx', args: ['-y', 'files-mcp'] } } }), first.ctx);
  assert.deepEqual([r1.ok, r1.result, r1.sessionId, r1.inputTokens, r1.outputTokens, r1.costUsd], [true, 'Added CHANGELOG.md.', 'thread-42', 1200, 90, undefined]);
  assert.deepEqual(first.events.map((e) => [e.type, e.tool?.name ?? e.text]), [
    ['thinking', 'Look at the repo first.'], ['tool_call', 'shell'], ['tool_result', 'shell'], ['tool_call', 'mcp__factory__get_task'], ['tool_result', 'mcp__factory__get_task'],
    ['tool_call', 'apply_patch'], ['tool_result', 'apply_patch'], ['assistant', 'Added CHANGELOG.md.'],
  ]);
  assert.equal(first.events[4].tool!.output, '{"stage":"IMPLEMENT"}');

  const r2 = await codexHarness.runTurn(job({ harness: 'codex', model: 'gpt-5.3-codex', sessionId: 'thread-42', prompt: 'Also mention the date.' }), context(cfg, cwd).ctx);
  assert.equal(r2.ok, true);
  const failed = await codexHarness.runTurn(job({ harness: 'codex', model: 'gpt-5.3-codex', prompt: 'explode' }), context(cfg, cwd).ctx);
  assert.deepEqual([failed.ok, failed.error], [false, 'model overloaded']);

  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) as { args: string[]; prompt: string; token: string; key: string | null }[];
  const a = calls[0].args;
  assert.deepEqual(a.slice(0, 3), ['exec', '--json', '--skip-git-repo-check']);
  const cfgOf = (args: string[]) => Object.fromEntries(args.flatMap((x, i) => (x === '-c' ? [[args[i + 1].slice(0, args[i + 1].indexOf('=')), args[i + 1].slice(args[i + 1].indexOf('=') + 1)]] : [])));
  const c = cfgOf(a);
  assert.deepEqual([c.model, c.approval_policy, c.sandbox_mode, c.model_reasoning_effort], ['"gpt-5.3-codex"', '"never"', '"workspace-write"', '"high"']);
  assert.equal(JSON.parse(c.developer_instructions), 'You are the implement agent.\nUse "care".', 'the agent\'s instructions survive quoting');
  assert.deepEqual([c['mcp_servers.factory.url'], c['mcp_servers.factory.bearer_token_env_var'], calls[0].token], ['"http://127.0.0.1:1/api/v1/mcp"', '"FACTORY_MCP_TOKEN"', 'run-token'], 'the run token travels in the environment, not on the command line');
  assert.deepEqual([c['mcp_servers.docs.url'], c['mcp_servers.docs.http_headers'], c['mcp_servers.files.command'], c['mcp_servers.files.args']], ['"https://docs.example.com/mcp"', '{ "x-team" = "core" }', '"npx"', '["-y","files-mcp"]']);
  assert.deepEqual([a.at(-1), calls[0].prompt, calls[0].key], ['-', 'Add a changelog.', 'sk-codex'], 'the prompt goes in on stdin');
  assert.deepEqual(calls[1].args.slice(-3), ['resume', 'thread-42', '-'], 'a later turn resumes the thread');
});

test('the native harness runs a tool loop on an OpenAI-compatible endpoint and keeps the conversation', async () => {
  const cwd = fs.mkdtempSync(path.join(tmp, 'native-'));
  const requests: any[] = [];
  const mcpCalls: any[] = [];
  const mcp = await serve((b, req) => {
    mcpCalls.push({ method: b.method, params: b.params, auth: req.headers.authorization });
    if (b.method === 'initialize') return { jsonrpc: '2.0', id: b.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'factory', version: '1' } } };
    if (b.method === 'tools/list') return { jsonrpc: '2.0', id: b.id, result: { tools: [{ name: 'report_artifact', description: 'Report an artifact', inputSchema: { type: 'object', properties: { title: { type: 'string' } } } }] } };
    if (b.method === 'tools/call') return { jsonrpc: '2.0', id: b.id, result: { content: [{ type: 'text', text: `recorded ${b.params.arguments.title}` }] } };
    return {};
  });
  const call = (id: string, name: string, args: unknown) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  // The stand-in model: writes a file, checks it, reports it, then answers; it answers follow-ups from memory.
  const llm = await serve((b, req) => {
    requests.push({ ...b, auth: req.headers.authorization });
    const msgs = b.messages as { role: string; content: string | null }[];
    const turns = msgs.filter((m) => m.role === 'assistant').length;
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')!.content!;
    const say = (message: object) => ({ choices: [{ message: { role: 'assistant', ...message } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } });
    if (lastUser.includes('what did you write')) return say({ content: `I wrote ${msgs.some((m) => m.role === 'tool' && m.content?.includes('wrote notes.md')) ? 'notes.md' : 'nothing'}.` });
    if (msgs.at(-1)!.role === 'user' && lastUser.includes('one more thing')) return say({ content: 'Noted the extra request.' });
    if (turns === 0) return say({ content: 'Writing the notes.', reasoning_content: 'Start with the file.', tool_calls: [call('c1', 'write_file', { path: 'notes.md', content: 'alpha\nbeta\n' }), call('c2', 'edit_file', { path: 'notes.md', old_string: 'beta', new_string: 'gamma' })] });
    if (turns === 1) return say({ content: null, tool_calls: [call('c3', 'shell', { command: 'cat notes.md && echo "run=$FACTORY_RUN_ID" && exit 3' }), call('c4', 'read_file', { path: 'missing.md' })] });
    if (turns === 2) return say({ content: null, tool_calls: [call('c5', 'mcp__factory__report_artifact', { title: 'notes' })] });
    midTurn();
    return say({ content: 'Done: notes.md is written.' });
  });
  let midTurn = () => {};
  const cfg = baseCfg();
  const inference = { endpoint: 'local', protocol: 'openai' as const, baseUrl: `${llm}/v1`, apiKey: 'sk-endpoint', model: 'glm-test', pricing: { input: 1, output: 4 } };
  const base = { harness: 'native', model: 'glm-test', inference, mcp: { url: mcp, token: 'run-token' } };

  const t1 = context(cfg, cwd);
  // A message sent while the turn runs is answered before the turn ends.
  midTurn = () => ((midTurn = () => {}), t1.steer('one more thing: mention the date'));
  const r1 = await nativeHarness.runTurn(job(base), t1.ctx);
  assert.deepEqual([r1.ok, r1.result, r1.inputTokens, r1.outputTokens], [true, 'Noted the extra request.', 5000, 500], JSON.stringify(r1));
  assert.equal(r1.costUsd, (5000 * 1 + 500 * 4) / 1_000_000, 'the endpoint\'s prices cost the run');
  assert.equal(fs.readFileSync(path.join(cwd, 'notes.md'), 'utf8'), 'alpha\ngamma\n');
  const byId = (id: string) => t1.events.find((e) => e.type === 'tool_result' && e.tool!.id === id)!.tool!;
  assert.match(byId('c3').output!, /alpha\ngamma\nrun=run-1\n\[exit code 3\]/);
  assert.deepEqual([byId('c3').isError, byId('c4').isError, byId('c5').output], [true, true, 'recorded notes']);
  assert.deepEqual(t1.events.filter((e) => e.type !== 'tool_call' && e.type !== 'tool_result').map((e) => [e.type, e.text]), [
    ['thinking', 'Start with the file.'], ['assistant', 'Writing the notes.'], ['assistant', 'Done: notes.md is written.'], ['assistant', 'Noted the extra request.'],
  ]);
  assert.deepEqual([requests[0].model, requests[0].auth, requests[0].messages[0].role], ['glm-test', 'Bearer sk-endpoint', 'system']);
  assert.match(requests[0].messages[0].content, /^You are the implement agent\.[\s\S]*## Environment/);
  assert.deepEqual(requests[0].tools.map((t: any) => t.function.name), ['shell', 'read_file', 'write_file', 'edit_file', 'mcp__factory__report_artifact']);
  assert.deepEqual(mcpCalls.filter((c) => c.method === 'tools/call').map((c) => [c.params.name, c.auth]), [['report_artifact', 'Bearer run-token']]);

  // The next turn continues the same conversation.
  const r2 = await nativeHarness.runTurn(job({ ...base, sessionId: r1.sessionId, prompt: 'what did you write?' }), context(cfg, cwd).ctx);
  assert.deepEqual([r2.ok, r2.result, r2.sessionId], [true, 'I wrote notes.md.', r1.sessionId]);

  const noModel = await nativeHarness.runTurn(job({ harness: 'native', model: 'claude-opus-5-5' }), context(cfg, cwd).ctx);
  assert.match(noModel.error!, /not served by an inference endpoint/);
});

test('a `custom:` model runs a factory on a configured endpoint, end to end', async () => {
  const seen: string[] = [];
  const llm = await serve((b) => {
    const msgs = b.messages as { role: string; content: string | null }[];
    seen.push(b.model);
    const say = (message: object) => ({ choices: [{ message: { role: 'assistant', ...message } }], usage: { prompt_tokens: 2000, completion_tokens: 50 } });
    if (b.tools === undefined) return say({ content: '{"label":"pass","reasoning":"ok"}' });
    if (msgs.filter((m) => m.role === 'assistant').length === 0) return say({ content: null, tool_calls: [{ id: 'g1', type: 'function', function: { name: 'mcp__factory__get_task', arguments: '{}' } }] });
    return say({ content: `The task is in ${/"stage":\s*"(\w+)"/.exec(msgs.find((m) => m.role === 'tool')!.content!)?.[1]}.` });
  });
  const dir = path.join(tmp, 'e2e');
  writeFiles(path.join(dir, 'factory'), scaffold({ name: 'Open weights', repositories: [] }));
  fs.writeFileSync(path.join(dir, 'config.yaml'), `inference:\n  endpoints:\n    - name: local\n      protocol: openai\n      baseUrl: ${llm}/v1\n      apiKeySecret: LOCAL_LLM_KEY\n      models: [glm-test]\n      pricing: { input: 0.5, output: 2 }\n`);
  const cfg = loadConfig({ configFile: path.join(dir, 'config.yaml'), port: await freePort(), dataDir: path.join(dir, 'data'), definitions: [path.join(dir, 'factory')] }, { WF_DEFAULT_MODEL: 'custom:glm-test', WF_SECRET_LOCAL_LLM_KEY: 'sk-local' });
  process.env.WF_SECRET_LOCAL_LLM_KEY = 'sk-local';
  const log = console.log;
  console.log = () => {};
  const app = await start(cfg, { watch: false });
  console.log = log;
  closers.push(() => app.close());
  const api = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${cfg.publicUrl}/api/v1${url}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return (await res.json()) as any;
  };
  const F = app.engine.factory('Open weights').uid;
  assert.ok((await api('GET', '/agent/models')).models.some((m: { id: string }) => m.id === 'custom:glm-test'), 'custom models are in the catalogue');
  const started = (await api('POST', `/factory/${F}/runs`, { prompt: 'Where is this task?' })) as W.FactoryRunResponse;
  let run: any;
  for (let i = 0; i < 400; i++) {
    run = await app.engine.store.runs.get(started.run_id);
    if (run.turns >= 1 && run.state !== 'INPROGRESS' && run.state !== 'QUEUED') break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.deepEqual([run.harness, run.model, run.result, run.state === 'FAILED'], ['native', 'custom:glm-test', 'The task is in TRIAGE.', false], run.error);
  assert.equal(run.costUsd, (4000 * 0.5 + 100 * 2) / 1_000_000);
  assert.deepEqual([...new Set(seen)], ['glm-test'], 'the endpoint is asked for its own model name');
  assert.ok(!JSON.stringify(await app.engine.store.listEvents(run.id)).includes('sk-local'));
});
