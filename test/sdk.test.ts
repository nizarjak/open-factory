/** The TypeScript client, against a running server and against failures it should retry. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { scaffold, writeFiles } from '../src/definition/template.js';
import { FactoryApiError, FactoryClient, FactoryConnectionError } from '../src/sdk/index.js';
import { start } from '../src/server/start.js';

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
let app: Awaited<ReturnType<typeof start>>;
let tmp: string;
let wf: FactoryClient;
let url: string;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-sdk-'));
  writeFiles(path.join(tmp, 'factory'), scaffold({ name: 'SDK', repositories: [] }));
  const cfg = loadConfig({ configFile: path.join(tmp, 'none.yaml'), port: await freePort(), dataDir: path.join(tmp, 'data'), harness: 'mock', definitions: [path.join(tmp, 'factory')] }, { WF_MOCK_DELAY_MS: '1', WF_API_KEY: 'sdk-key' });
  const log = console.log;
  console.log = () => {};
  app = await start(cfg, { watch: false });
  console.log = log;
  url = cfg.publicUrl;
  wf = new FactoryClient({ baseUrl: url, apiKey: 'sdk-key' });
});
after(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('the client sends work in, waits for it, answers what it asks, and reads results', async () => {
  const [factory] = await wf.factories.list();
  assert.equal((await wf.factories.get('SDK')).uid, factory.uid);
  const started = await wf.factories.run(factory.uid, { prompt: 'ask me which file, then add a note to it' });
  // The run stops for a person; the wait returns then, so a program can answer.
  const blocked = await wf.runs.wait(started.run_id, { intervalMs: 20, timeoutMs: 20_000 });
  assert.equal(blocked.state, 'BLOCKED');
  const waiting: string[] = [];
  let question;
  for await (const item of wf.inbox.list({ scope: 'mine' })) {
    waiting.push(item.kind);
    question = item;
  }
  assert.deepEqual(waiting, ['question']);
  await wf.inbox.resolve(question!.notification_uid, { action: 'answer', message: 'README.md' });
  const detail = await wf.tasks.get(started.x_wf.task_uid);
  assert.ok(detail.thread.some((m) => m.text.includes('README.md')));

  // Lists are walked page by page behind one loop.
  for (let i = 0; i < 3; i++) await wf.factories.run(factory.uid, { prompt: `ask me (${i})` });
  const titles: string[] = [];
  for await (const t of wf.tasks.list(factory.uid, { limit: 2 })) titles.push(t.uid);
  assert.equal(new Set(titles).size, 4, 'every task once, across pages of two');
  const runs: string[] = [];
  for await (const r of wf.runs.list({ limit: 3 })) runs.push(r.run_id);
  assert.ok(runs.length >= 4 && new Set(runs).size === runs.length);

  // One agent, a schedule for it, and the rest of the surface.
  const agents = await wf.agents.list(factory.uid);
  const triage = agents.find((a) => a.name === 'triage')!;
  const one = await wf.runs.start({ prompt: 'Look into the flaky test.', agent_identity_uid: triage.uid });
  assert.equal((await wf.runs.wait(one.run_id, { intervalMs: 20 })).state, 'SUCCEEDED');
  const sched = await wf.schedules.create({ name: 'Weekly look', cron_schedule: '0 9 * * 1', prompt: 'Look for flaky tests.', agent_uid: triage.uid });
  assert.equal((await wf.schedules.pause(sched.id)).enabled, false);
  await wf.schedules.delete(sched.id);
  assert.ok(!(await wf.schedules.list()).some((s) => s.id === sched.id));
  assert.equal(typeof (await wf.factories.metrics(factory.uid)).data.run_count.total, 'number');
});

test('errors carry the API\'s code, and only what is safe to repeat is retried', async () => {
  const missing = await wf.runs.get('no-such-run').catch((e) => e);
  assert.ok(missing instanceof FactoryApiError);
  assert.deepEqual([missing.status, missing.code, missing.retryable, missing.problem?.instance], [404, 'resource_not_found', false, '/api/v1/agent/runs/no-such-run']);
  const denied = await new FactoryClient({ baseUrl: `${url}/api/v1/`, apiKey: 'wrong' }).factories.list().catch((e) => e);
  assert.deepEqual([denied.status, denied.code], [401, 'authentication_required']);
  const invalid = await wf.factories.run('SDK', {} as never).catch((e) => e);
  assert.deepEqual([invalid.status, invalid.code], [400, 'invalid_request']);

  // A server that fails twice, then answers.
  const seen: string[] = [];
  const flaky = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const n = seen.filter((x) => x === `${req.method} ${req.url}`).length;
    if (req.url === '/api/v1/slow') return void setTimeout(() => res.end('{}'), 500);
    if (n <= 2) return void res.writeHead(503, { 'content-type': 'application/problem+json' }).end(JSON.stringify({ type: 'https://x/errors/resource-unavailable', title: 'Unavailable', status: 503, retryable: true }));
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ factories: [], page_info: { has_next_page: false } }));
  });
  const port = await freePort();
  await new Promise<void>((r) => flaky.listen(port, '127.0.0.1', r));
  const client = new FactoryClient({ baseUrl: `http://127.0.0.1:${port}`, maxRetries: 2 });
  assert.deepEqual(await client.factories.list(), [], 'a read is retried until it works');
  assert.equal(seen.filter((x) => x === 'GET /api/v1/factory').length, 3);
  const post = await client.factories.run('f', { prompt: 'x' }).catch((e) => e);
  assert.deepEqual([post.status, post.code, post.retryable, seen.filter((x) => x.startsWith('POST')).length], [503, 'resource_unavailable', true, 1], 'starting work is never sent twice');
  const slow = await client.request('GET', '/slow', { timeoutMs: 50, maxRetries: 0 }).catch((e) => e);
  assert.ok(slow instanceof FactoryConnectionError && /timeout/.test(slow.message));
  const raw = await client.raw('GET', '/factory', { maxRetries: 0 });
  assert.equal(raw.status, 200);
  flaky.closeAllConnections();
  await new Promise((r) => flaky.close(r));
  assert.ok((await client.factories.list().catch((e) => e)) instanceof FactoryConnectionError);
});
