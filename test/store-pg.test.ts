/** The Postgres store, on Postgres running inside the test process (PGlite), held to the same behaviour as SQLite. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type * as W from '../src/api/types.js';
import { loadConfig } from '../src/config.js';
import { PgStore } from '../src/core/store-pg.js';
import { type RunRecord, SqliteStore, type Store, now } from '../src/core/store.js';
import { scaffold, writeFiles } from '../src/definition/template.js';
import { start } from '../src/server/start.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-pg-'));
const closers: (() => Promise<unknown> | unknown)[] = [];
after(async () => {
  for (const c of closers) await c();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const run = (id: string, extra: Partial<RunRecord> = {}): RunRecord => ({
  id, factoryUid: 'f', taskId: 't1', conversationId: `c-${id}`, rootRunId: id, agentName: 'foreman', agentType: 'FOREMAN', title: id, prompt: 'Do it', state: 'QUEUED', harness: 'mock', model: 'm',
  turns: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, metadata: {}, source: { kind: 'api' }, createdAt: now(), updatedAt: now(), token: `tok-${id}`, ...extra,
} as RunRecord);

async function contract(store: Store) {
  await store.runs.insert(run('r1'));
  await store.runs.insert(run('r2', { taskId: 't2', endedAt: 'earlier', startedAt: '2026-01-01T00:00:00.000Z' }));
  await store.runs.insert(run('r3', { state: 'SUCCEEDED' }));
  assert.equal((await store.runs.get('r1'))!.token, 'tok-r1');
  assert.equal(await store.runs.get('nope'), undefined);
  await assert.rejects(store.runs.insert(run('r1')), 'ids are unique');
  assert.deepEqual((await store.runs.list({ taskId: 't1' })).map((r) => r.id), ['r1', 'r3']);
  assert.deepEqual((await store.runs.list({ state: ['QUEUED', 'SUCCEEDED'] }, { desc: true, limit: 2 })).map((r) => r.id), ['r3', 'r2']);
  assert.deepEqual(await store.runs.list({ state: [] }), []);
  await assert.rejects(store.runs.list({ title: 'x' } as never), /not an indexed column/);
  // A patch replaces fields, removes the ones set to undefined, and keeps the indexed columns in step.
  const patched = await store.runs.update('r3', { state: 'FAILED', error: 'boom', result: undefined, metadata: { a: 'b' } });
  assert.deepEqual([patched.state, patched.error, 'result' in patched, patched.metadata], ['FAILED', 'boom', false, { a: 'b' }]);
  assert.deepEqual((await store.runs.list({ state: 'FAILED' })).map((r) => r.id), ['r3']);
  await assert.rejects(store.runs.update('nope', {}), /not found/);

  // Work is claimed oldest first, once.
  const [a, b, c] = [await store.claimRun('w1'), await store.claimRun('w2'), await store.claimRun('w3')];
  assert.deepEqual([a!.id, a!.state, a!.workerId, !!a!.startedAt, b!.id, c], ['r1', 'INPROGRESS', 'w1', true, 'r2', undefined]);
  assert.deepEqual([b!.startedAt, 'endedAt' in b!], ['2026-01-01T00:00:00.000Z', false], 'a resumed run keeps when it first started and is no longer ended');
  assert.deepEqual((await store.runs.list({ state: 'INPROGRESS' })).map((r) => [r.id, r.workerId]), [['r1', 'w1'], ['r2', 'w2']]);
  const racing = await Promise.all([store.runs.insert(run('r4')).then(() => store.claimRun('x')), store.claimRun('y'), store.claimRun('z')]);
  assert.equal(racing.filter(Boolean).length <= 1, true);

  // A run pinned to a worker pool or to an operating system waits for a worker that fits.
  await store.runs.insert(run('r5', { workerHost: 'gpu-pool' }));
  await store.runs.insert(run('r6', { runnerOs: 'windows' }));
  assert.equal(await store.claimRun('anyone', { os: 'linux' }), undefined);
  assert.equal(await store.claimRun('other-pool', { host: 'cpu-pool', os: 'linux' }), undefined);
  assert.equal((await store.claimRun('gpu-1', { host: 'gpu-pool', os: 'linux' }))!.id, 'r5');
  assert.equal((await store.claimRun('win-1', { os: 'windows' }))!.id, 'r6');

  // Transcripts keep their order and can be read from a point on.
  const events = await store.appendEvents('r1', [{ type: 'assistant', text: 'one' }, { type: 'tool_call', tool: { id: 'x', name: 'shell', input: { command: 'ls' } } }, { type: 'assistant', text: 'three "quoted" ünïcode' }]);
  assert.deepEqual(events.map((e) => typeof e.id), ['number', 'number', 'number']);
  assert.ok(events[0].id < events[1].id && events[1].id < events[2].id && events[0].ts);
  assert.deepEqual((await store.listEvents('r1', events[0].id)).map((e) => e.text ?? e.tool?.name), ['shell', 'three "quoted" ünïcode']);
  await store.deleteEvents('r1');
  assert.deepEqual(await store.listEvents('r1'), []);

  await store.setKv('policy:team', '{"a":1}');
  await store.setKv('policy:team', '{"a":2}');
  await store.setKv('other', 'x');
  assert.deepEqual([await store.getKv('policy:team'), await store.listKv('policy:'), await store.getKv('missing')], ['{"a":2}', { 'policy:team': '{"a":2}' }, undefined]);
  await store.deleteKv('other');
  assert.deepEqual(await store.listKv('other'), {});
  await store.inbox.insert({ id: 'm1', runId: 'r1', sender: 'you', text: 'hi', createdAt: now(), consumed: 0 });
  assert.equal((await store.inbox.list({ runId: 'r1', consumed: 0 })).length, 1, 'numbers filter too');
  await store.runs.delete('r3');
  assert.equal(await store.runs.get('r3'), undefined);
}

test('the SQLite store keeps the store contract', async () => {
  const store = new SqliteStore(':memory:');
  await contract(store);
  store.close();
});

test('the Postgres store keeps the same contract, and reopening a database finds what was there', async () => {
  const dir = path.join(tmp, 'pg-contract');
  const store = await PgStore.open(`pglite://${dir}`);
  await contract(store);
  store.close();
  await new Promise((r) => setTimeout(r, 100));
  const again = await PgStore.open(`pglite://${dir}`);
  closers.push(() => again.close());
  assert.deepEqual([(await again.runs.get('r1'))!.state, await again.getKv('policy:team')], ['INPROGRESS', '{"a":2}']);
});

test('a factory runs end to end on Postgres', async () => {
  const dir = path.join(tmp, 'e2e');
  writeFiles(path.join(dir, 'factory'), scaffold({ name: 'On Postgres', repositories: [] }));
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
  const cfg = loadConfig({ configFile: path.join(dir, 'none.yaml'), port, dataDir: path.join(dir, 'data'), harness: 'mock', definitions: [path.join(dir, 'factory')] }, { WF_MOCK_DELAY_MS: '1', WF_DATABASE_URL: 'pglite://memory' });
  assert.equal(cfg.databaseUrl, 'pglite://memory');
  const log = console.log;
  console.log = () => {};
  const app = await start(cfg, { watch: false });
  console.log = log;
  closers.push(() => app.close());
  assert.ok(app.engine.store instanceof PgStore && !fs.existsSync(path.join(dir, 'data', 'factory.db')));
  const api = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${cfg.publicUrl}/api/v1${url}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return (await res.json()) as any;
  };
  const F = app.engine.factory('On Postgres').uid;
  const started = (await api('POST', `/factory/${F}/runs`, { prompt: 'Add a short note to the changelog.' })) as W.FactoryRunResponse;
  let detail: W.TaskDetail | undefined;
  for (let i = 0; i < 600; i++) {
    detail = (await api('GET', `/app/tasks/${started.x_wf.task_uid}`)) as W.TaskDetail;
    // The scripted pipeline stops for a person once the implement and review agents have run.
    if (detail.notifications.some((n) => n.x_wf.status === 'OPEN') && detail.runs.every((r) => r.state !== 'QUEUED' && r.state !== 'INPROGRESS')) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(detail!.runs.length >= 3 && detail!.runs.every((r) => r.state !== 'FAILED'), JSON.stringify(detail!.runs.map((r) => [r.agent_config?.name, r.state])));
  assert.ok((await app.engine.store.listEvents(started.run_id)).length > 3);
  assert.ok(((await api('GET', `/factory/${F}/tasks`)).tasks as W.FactoryTask[]).some((t) => t.uid === started.x_wf.task_uid));
});
