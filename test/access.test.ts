/** Accounts, API keys and Warp's factory roles, on a server that requires signing in. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import type * as W from '../src/api/types.js';
import { loadConfig } from '../src/config.js';
import type { Engine } from '../src/core/engine.js';
import { claudeSettings, commandBlocked } from '../src/core/policy.js';
import { scaffold, writeFiles } from '../src/definition/template.js';
import { start } from '../src/server/start.js';

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

let app: Awaited<ReturnType<typeof start>>;
let engine: Engine;
let base: string;
let tmp: string;
let F: string;
const OWNER = 'owner-key';

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-access-'));
  const files = scaffold({ name: 'Guarded', repositories: [] });
  writeFiles(path.join(tmp, 'factory'), files.map((f) => (f.path === 'factory.yaml' ? { ...f, content: `${f.content}\nrestrictFollowupsToStarter: true\nallowServiceAccountFollowups: true\n` } : f)));
  const cfg = loadConfig({ configFile: path.join(tmp, 'none.yaml'), port: await freePort(), dataDir: path.join(tmp, 'data'), harness: 'mock', definitions: [path.join(tmp, 'factory')] }, { WF_MOCK_DELAY_MS: '1', WF_API_KEY: OWNER });
  const log = console.log;
  console.log = () => {};
  app = await start(cfg, { watch: false });
  console.log = log;
  engine = app.engine;
  base = `${cfg.publicUrl}/api/v1`;
  F = engine.factory('Guarded').uid;
});

after(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const call = async (key: string | undefined, method: string, url: string, body?: unknown) => {
  const res = await fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as any };
};
const member = async (name: string, extra: Record<string, unknown> = {}) => {
  const user = (await call(OWNER, 'POST', '/app/users', { display_name: name, email: `${name.toLowerCase()}@example.com`, ...extra })).body as W.UserView;
  const key = (await call(OWNER, 'POST', `/app/users/${user.uid}/api-keys`, { name: 'laptop' })).body as { id: string; token: string };
  return { ...user, key: key.token, keyId: key.id };
};

test('a request needs a key this server issued', async () => {
  assert.equal((await call(undefined, 'GET', '/factory')).status, 401);
  assert.equal((await call('wfk_made-up', 'GET', '/factory')).status, 401);
  assert.equal((await call(OWNER, 'GET', '/factory')).status, 200);
  assert.equal((await call(undefined, 'GET', '/health')).status, 200);
  const me = (await call(OWNER, 'GET', '/app/me')).body;
  assert.deepEqual([me.team_role, me.auth_required], ['ADMIN', true]);
});

test('roles decide what a member can do: users run work, editors change the factory, admins manage the team', async () => {
  const ana = await member('Ana');
  assert.match(ana.key, /^wfk_/);
  assert.ok(!JSON.stringify(await engine.store.apiKeys.list()).includes(ana.key), 'only the key\'s hash is stored');
  assert.deepEqual((await call(ana.key, 'GET', '/app/me')).body.user.display_name, 'Ana');
  assert.equal((await call(OWNER, 'POST', '/app/users', { display_name: 'Ana again', email: 'ana@example.com' })).status, 409);

  // With the team default set to Factory user, Ana can see the factory and run work, nothing more.
  await call(OWNER, 'PUT', `/team/${engine.teamUid}/default-factory-role`, { stored_default_role: 'USER' });
  assert.equal((await call(ana.key, 'GET', `/factory/${F}`)).status, 200);
  const run = await call(ana.key, 'POST', `/factory/${F}/runs`, { prompt: 'ask me which module' });
  assert.equal(run.status, 201);
  assert.equal((await call(ana.key, 'GET', `/agent/runs/${run.body.run_id}`)).body.creator.display_name, 'Ana', 'work is attributed to whoever asked for it');
  const edit = { files: [{ path: 'skills/repository-conventions/SKILL.md', content: '---\nname: repository-conventions\ndescription: x\n---\nBe kind.\n' }] };
  const denied = await call(ana.key, 'PUT', `/app/factory/${F}/files`, edit);
  assert.deepEqual([denied.status, denied.body.title], [403, 'Not authorized']);
  assert.match(denied.body.detail, /Editing the definition needs the Editor role on this factory/);
  assert.equal((await call(ana.key, 'POST', `/factory/${F}/scorers`, {})).status, 403);
  assert.equal((await call(ana.key, 'PUT', '/app/secrets/TOKEN', { value: 'x' })).status, 403);
  assert.equal((await call(ana.key, 'PUT', `/factory/${F}/factory-roles/${ana.uid}`, { role: 'EDITOR' })).status, 403, 'nobody promotes themselves');

  // An admin makes her an Editor of this factory.
  assert.equal((await call(OWNER, 'PUT', `/factory/${F}/factory-roles/${ana.uid}`, { role: 'EDITOR' })).body.effective_role, 'EDITOR');
  assert.equal((await call(ana.key, 'PUT', `/app/factory/${F}/files`, { ...edit, message: 'Kindness' })).status, 200);
  assert.equal((await call(OWNER, 'GET', `/app/factory/${F}/history`)).body.commits[0].author, 'Ana', 'her edit is committed under her name');
  assert.equal((await call(ana.key, 'PUT', '/app/secrets/TOKEN', { value: 'x' })).status, 403, 'secrets stay with admins');
  assert.equal((await call(ana.key, 'GET', '/app/secrets')).status, 200);

  // Home and the inbox are personal.
  const task = run.body.x_wf.task_uid;
  for (let i = 0; i < 200 && !(await call(ana.key, 'GET', '/factory-inbox')).body.items.length; i++) await new Promise((r) => setTimeout(r, 25));
  const inbox = (await call(ana.key, 'GET', '/factory-inbox')).body.items as W.FactoryInboxItem[];
  assert.deepEqual([inbox.length, inbox[0].factory_task_uid, inbox[0].recipients[0].uid], [1, task, ana.uid]);
  assert.equal((await call(OWNER, 'GET', '/factory-inbox')).body.items.length, 0, 'her question is not in the owner\'s inbox');
  assert.equal((await call(OWNER, 'GET', '/factory-inbox?scope=team')).body.items.length, 1);
  assert.deepEqual([(await call(ana.key, 'GET', '/app/home')).body.rows.length, (await call(OWNER, 'GET', '/app/home')).body.rows.length, (await call(OWNER, 'GET', '/app/home?scope=team')).body.rows.length], [1, 0, 1]);

  // Only the starter may steer the run in this factory; a service account may when the factory allows it.
  const ben = await member('Ben');
  const bot = await member('Deploy bot', { service_account: true });
  const follow = (key: string) => call(key, 'POST', `/agent/runs/${run.body.run_id}/followups`, { message: 'The billing module.' });
  assert.equal((await follow(ben.key)).status, 403);
  assert.equal((await follow(bot.key)).status, 200);
  assert.equal((await follow(ana.key)).status, 200);

  // The MCP endpoint takes personal keys too.
  const mcp = await call(ben.key, 'POST', '/mcp/factory', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(mcp.body.result.tools.some((t: { name: string }) => t.name === 'send_task'));
  assert.equal((await call('wfk_nope', 'POST', '/mcp/factory', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);

  // A revoked key stops working; removing a user removes their keys.
  assert.equal((await call(OWNER, 'DELETE', `/app/users/${ben.uid}/api-keys/${ben.keyId}`)).status, 204);
  assert.equal((await call(ben.key, 'GET', '/factory')).status, 401);
  assert.equal((await call(OWNER, 'DELETE', `/app/users/${bot.uid}`)).status, 204);
  assert.equal((await call(bot.key, 'GET', '/factory')).status, 401);
  assert.equal((await call(OWNER, 'DELETE', `/app/users/${engine.owner.uid}`)).status, 409);
  await call(OWNER, 'POST', `/factory/${F}/tasks/${task}/cancel`);
});

test('an admin sets team policy: harnesses, models, command lists and retention', async () => {
  const ana = await member('Policy Ana');
  assert.equal((await call(ana.key, 'PUT', '/app/policy', { disabled_harnesses: ['codex'] })).status, 403, 'policy is for admins');
  assert.equal((await call(OWNER, 'PUT', '/app/policy', { commands: { deny: ['rm -rf ('] } })).status, 400, 'a broken regular expression is refused');
  assert.equal((await call(OWNER, 'PUT', '/app/policy', { disabled_harnesses: ['telepathy'] })).status, 400);
  const set = await call(OWNER, 'PUT', '/app/policy', { disabled_harnesses: ['codex'], denied_models: ['claude-haiku-*'], commands: { deny: ['\\brm\\s+-rf\\b', 'curl .*\\| *sh'], allow: [] } });
  assert.deepEqual([set.status, set.body.disabled_harnesses, set.body.retention_days], [200, ['codex'], null]);
  assert.deepEqual((await call(ana.key, 'GET', '/app/policy')).body.commands.deny.length, 2, 'everyone can read the policy');
  const models = (await call(ana.key, 'GET', '/agent/models')).body.models.map((m: { id: string }) => m.id) as string[];
  assert.ok(models.length && !models.some((m) => /haiku/.test(m)), 'denied models leave the catalogue');

  // The command lists are the same check wherever they are enforced.
  const p = (await engine.policy()).commands;
  assert.match(commandBlocked(p, 'cd build && rm -rf /')!, /denylist/);
  assert.equal(commandBlocked(p, 'npm test'), undefined);
  assert.match(commandBlocked({ deny: [], allow: ['npm (test|run [a-z:-]+)', 'git .*'] }, 'npm test && curl x')!, /allowlist/);
  assert.equal(commandBlocked({ deny: [], allow: ['npm (test|run [a-z:-]+)', 'git .*'] }, 'git status'), undefined);
  // Claude Code gets it as a hook on its Bash tool: exit 2 blocks the call and tells the agent why.
  const hook = claudeSettings(p).hooks.PreToolUse[0];
  const run = (command: string) => spawnSync('sh', ['-c', hook.hooks[0].command], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8' });
  assert.equal(hook.matcher, 'Bash');
  const blocked = run('rm -rf node_modules');
  assert.deepEqual([blocked.status, /denylist/.test(blocked.stderr)], [2, true], blocked.stderr);
  assert.equal(run('ls -la').status, 0);
  // A run is handed the lists.
  const started = await call(OWNER, 'POST', `/factory/${F}/runs`, { prompt: 'ask me something' });
  const rec = (await engine.store.runs.get(started.body.run_id))!;
  assert.deepEqual((await engine._buildJob(rec)).commands, p);

  // Models and harnesses: a run that would use a denied model is refused.
  await call(OWNER, 'PUT', '/app/policy', { allowed_models: ['gpt-*'], denied_models: [] });
  const cfg = engine.cfg.harness;
  const forced = cfg.force;
  cfg.force = undefined;
  const refused = await call(OWNER, 'POST', `/factory/${F}/runs`, { prompt: 'x' });
  cfg.force = forced;
  assert.deepEqual([refused.status, refused.body.type.split('/').pop()], [403, 'model-not-allowed'], JSON.stringify(refused.body));
  await call(OWNER, 'PUT', '/app/policy', { allowed_models: [] });

  // Retention: once a task has been finished for longer than the team keeps things, its transcript goes.
  const task = started.body.x_wf.task_uid;
  await call(OWNER, 'POST', `/factory/${F}/tasks/${task}/cancel`);
  for (let i = 0; i < 200 && (await engine.store.runs.get(rec.id))!.state !== 'CANCELLED'; i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok((await engine.store.listEvents(rec.id)).length > 0);
  await call(OWNER, 'PUT', '/app/policy', { retention_days: 30 });
  assert.ok((await engine.store.listEvents(rec.id)).length > 0, 'still within the retention period');
  assert.ok((await engine.sweepRetention(Date.now() + 31 * 86_400_000)) >= 1);
  const after = (await engine.store.runs.get(rec.id))!;
  assert.deepEqual([(await engine.store.listEvents(rec.id)).length, after.prompt, !!after.purgedAt, after.state], [0, '', true, 'CANCELLED'], 'the transcript is gone; the run and its numbers stay');
  await call(OWNER, 'PUT', '/app/policy', { retention_days: null, disabled_harnesses: [], commands: { deny: [], allow: [] } });
});

test('changes made through the API are in the audit trail, and insights point at what needs attention', async () => {
  const eve = await member('Eve');
  await call(eve.key, 'PUT', '/app/secrets/NOPE', { value: 'x' });
  await call(eve.key, 'POST', `/factory/${F}/runs`, { prompt: 'ask me which one' });
  const mine = (await call(eve.key, 'GET', '/app/audit')).body.entries as W.AuditEntry[];
  assert.deepEqual(mine.map((e) => [e.method, e.path.replace(F, ':f'), e.status, e.actor.display_name]), [['POST', '/factory/:f/runs', 201, 'Eve'], ['PUT', '/app/secrets/NOPE', 403, 'Eve']], 'refused changes are recorded too; reads are not');
  assert.equal(mine[0].factory_uid, F);
  const all = (await call(OWNER, 'GET', '/app/audit?limit=100')).body.entries as W.AuditEntry[];
  assert.ok(all.length > mine.length && all.some((e) => e.path === '/app/users' && e.status === 201), 'admins see everyone\'s');
  assert.ok(((await call(eve.key, 'GET', `/app/audit?actor_uid=${engine.owner.uid}`)).body.entries as W.AuditEntry[]).every((e) => e.actor.uid === eve.uid), 'others see only their own');
  assert.ok(!JSON.stringify(all).includes('"value"'), 'request bodies are not kept');

  // Insights: the same failure twice from one agent is worth a look, and can be turned into a task.
  const before = (await call(OWNER, 'GET', `/app/factory/${F}/insights`)).body.insights as W.InsightView[];
  assert.ok(!before.some((i) => i.kind === 'repeated_failure'));
  for (const id of ['a', 'b']) {
    const r = await call(OWNER, 'POST', `/factory/${F}/runs`, { prompt: `ask me (${id})` });
    await engine.store.runs.update(r.body.run_id, { state: 'FAILED', error: `claude exited with code 1: connection reset at 10.0.0.${id === 'a' ? 7 : 9}:4431`, endedAt: new Date().toISOString() });
  }
  const found = ((await call(OWNER, 'GET', `/app/factory/${F}/insights`)).body.insights as W.InsightView[]).find((i) => i.kind === 'repeated_failure')!;
  assert.deepEqual([found.title, found.run_ids.length, found.fix?.kind, found.severity], ['foreman failed 2 times the same way', 2, 'task', 'medium']);
  const fixed = await call(OWNER, 'POST', `/app/factory/${F}/insights/${found.id}/fix`);
  assert.deepEqual([fixed.status, fixed.body.kind, fixed.body.task_uids.length], [201, 'task', 1]);
  const task = (await call(OWNER, 'GET', `/factory/${F}/tasks/${fixed.body.task_uids[0]}`)).body;
  assert.match(JSON.stringify(task), /foreman failed 2 times the same way/);
  assert.equal((await call(OWNER, 'POST', `/app/factory/${F}/insights/no-such/fix`)).status, 404);
});

test('a download link opened in a browser uses the key cookie, and each visit signs a fresh ten-minute URL', async () => {
  const { run } = await engine.dispatch(F, { prompt: 'attach a file', source: { kind: 'api' } });
  const a = await engine.attachFile(run.id, { filename: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('hello') });
  const open = (headers: Record<string, string>, method = 'GET') => fetch(`${base}/agent/artifacts/${a.id}/download`, { method, headers, redirect: 'manual' });
  assert.equal((await open({})).status, 401);
  assert.equal((await open({ cookie: 'wf_key=wfk_made-up' })).status, 401);
  const first = await open({ cookie: `wf_key=${OWNER}` });
  assert.equal(first.status, 302);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const exp = Number(new URL(first.headers.get('location')!).searchParams.get('exp'));
  assert.ok(Math.abs(exp - (Date.now() / 1000 + 600)) < 30, 'the signed URL lasts about ten minutes');
  assert.equal(await (await fetch(first.headers.get('location')!)).text(), 'hello');
  await new Promise((r) => setTimeout(r, 1100));
  assert.notEqual((await open({ cookie: `wf_key=${OWNER}` })).headers.get('location'), first.headers.get('location'), 'another visit, another URL');
  // The cookie is honoured on that route only.
  assert.equal((await call(undefined, 'GET', '/factory')).status, 401);
  assert.equal((await fetch(`${base}/factory`, { headers: { cookie: `wf_key=${OWNER}` } })).status, 401);
  await engine.cancelRun(run.id);
});
