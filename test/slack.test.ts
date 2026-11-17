/** The Slack integration, end to end against a stand-in for Slack's Web API. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type * as W from '../src/api/types.js';
import { loadConfig } from '../src/config.js';
import type { Engine } from '../src/core/engine.js';
import { callTool } from '../src/core/tools.js';
import { scaffold, writeFiles } from '../src/definition/template.js';
import { toMrkdwn } from '../src/integrations/slack.js';
import { start } from '../src/server/start.js';

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** What the stand-in recorded. */
const slack = { calls: [] as { method: string; token: string; body: any }[], threads: new Map<string, any[]>() };
let fake: http.Server;
let app: Awaited<ReturnType<typeof start>>;
let engine: Engine;
let base: string;
let tmp: string;
let F: string;
const SIGNING = 'signing-secret';

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-slack-'));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# sandbox\n');
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-m', 'init');

  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const method = req.url!.slice(1);
      const token = (req.headers.authorization ?? '').replace('Bearer ', '');
      slack.calls.push({ method, token, body });
      const send = (data: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (token === 'xoxb-bad') return send({ ok: false, error: 'invalid_auth' });
      switch (method) {
        case 'auth.test': return send({ ok: true, team: 'Acme', team_id: 'T1', user_id: 'UBOT', bot_id: 'BBOT', url: 'https://acme.slack.com/' });
        case 'conversations.info': return send({ ok: true, channel: { id: body.channel, name: body.channel.startsWith('D') ? undefined : 'engineering', is_im: body.channel.startsWith('D') } });
        case 'conversations.list': return send({ ok: true, channels: [{ id: 'C1', name: 'engineering' }] });
        case 'users.info': return send({ ok: true, user: { id: body.user, name: 'alice', real_name: 'Alice', profile: { email: 'alice@example.com' } } });
        case 'chat.getPermalink': return send({ ok: true, permalink: `https://acme.slack.com/archives/${body.channel}/p${String(body.message_ts).replace('.', '')}` });
        case 'chat.postMessage': return send({ ok: true, channel: body.channel, ts: `9${slack.calls.length}.0` });
        case 'conversations.replies': return send({ ok: true, messages: slack.threads.get(`${body.channel}:${body.ts}`) ?? [] });
        case 'conversations.history': return send({ ok: true, messages: [{ ts: body.latest ?? '1.0', user: 'U2', text: 'the build is broken again' }] });
        default: return send({ ok: true });
      }
    });
  });
  const slackPort = await freePort();
  await new Promise<void>((r) => fake.listen(slackPort, '127.0.0.1', r));

  const dir = path.join(tmp, 'factory');
  writeFiles(dir, scaffold({ name: 'Acme', repositories: ['demo/sandbox'], integrations: ['slack'] }));
  writeFiles(dir, [{ path: 'automations/slack-ticket/automation.md', content: '---\ntriggers:\n  - provider: slack\n    event: reaction_added\n    filter:\n      channels: [engineering]\n      emojis: [ticket]\n---\nSomeone reacted with :ticket:. File it.\n' }]);
  writeFiles(path.join(tmp, 'other'), scaffold({ name: 'Other', repositories: [] }));
  const cfg = loadConfig({ configFile: path.join(tmp, 'none.yaml'), port: await freePort(), dataDir: path.join(tmp, 'data'), harness: 'mock', definitions: [dir, path.join(tmp, 'other')] }, { WF_MOCK_DELAY_MS: '1' });
  cfg.repositories['demo/sandbox'] = { path: repo };
  cfg.slack = { apiUrl: `http://127.0.0.1:${slackPort}`, apps: [{ factory: 'Acme', botToken: 'xoxb-acme', signingSecret: SIGNING }] };
  const log = console.log;
  console.log = () => {};
  app = await start(cfg, { watch: false });
  console.log = log;
  engine = app.engine;
  base = `${cfg.publicUrl}/api/v1`;
  F = engine.factory('Acme').uid;
});

after(async () => {
  await app.close();
  await new Promise((r) => fake.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const call = async (method: string, url: string, body?: unknown) => {
  const res = await fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as any };
};
let seq = 0;
const deliver = async (payload: Record<string, unknown>, o: { secret?: string; at?: number } = {}) => {
  const raw = JSON.stringify(payload);
  const ts = String(Math.floor((o.at ?? Date.now()) / 1000));
  const res = await fetch(`${base}/integrations/slack/events`, {
    method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': ts, 'x-slack-signature': `v0=${createHmac('sha256', o.secret ?? SIGNING).update(`v0:${ts}:${raw}`).digest('hex')}` },
  });
  return { status: res.status, body: (await res.json()) as any };
};
const event = (ev: Record<string, unknown>, id = `Ev${++seq}`) => deliver({ type: 'event_callback', event_id: id, team_id: 'T1', event: ev });
const detail = async (id: string) => (await call('GET', `/app/tasks/${id}`)).body as W.TaskDetail;
const poll = async <T>(what: string, get: () => Promise<T | undefined | false | null>): Promise<T> => {
  for (let i = 0; i < 400; i++) {
    const v = await get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};
const settled = (d: W.TaskDetail) => d.runs.every((r) => r.state !== 'QUEUED' && r.state !== 'INPROGRESS');
const open = (d: W.TaskDetail, kind: string) => d.notifications.find((n) => n.kind === kind && n.x_wf.status === 'OPEN');
const taskAt = (ref: string) => poll(`task ${ref}`, async () => (await call('GET', `/factory/${F}/tasks?full_list=true&limit=100`)).body.tasks.find((t: W.FactoryTask) => `${t.ticket_source}:${t.ticket_id}` === ref) as W.FactoryTask | undefined);
const posts = (channel: string, thread?: string) => slack.calls.filter((c) => c.method === 'chat.postMessage' && c.body.channel === channel && (!thread || c.body.thread_ts === thread)).map((c) => c.body);

test('markdown becomes Slack mrkdwn', () => {
  assert.equal(toMrkdwn('## Done\n**Merged** [the PR](https://x.test/pr/1)\n- one\n- two'), '*Done*\n*Merged* <https://x.test/pr/1|the PR>\n• one\n• two');
});

test('deliveries are verified by the app\'s signing secret', async () => {
  assert.deepEqual((await deliver({ type: 'url_verification', challenge: 'abc' })).body, { challenge: 'abc' });
  assert.equal((await deliver({ type: 'url_verification', challenge: 'abc' }, { secret: 'wrong' })).status, 401);
  assert.equal((await deliver({ type: 'url_verification', challenge: 'abc' }, { at: Date.now() - 10 * 60_000 })).status, 401, 'old requests are refused');
});

test('a mention starts work, is acknowledged, and the thread carries the whole conversation', async () => {
  const mention = { type: 'app_mention', channel: 'C1', user: 'U1', ts: '100.1', text: '<@UBOT> ask me which typo you should fix' };
  assert.equal((await event(mention, 'Ev-mention')).status, 200);
  await event(mention, 'Ev-mention'); // Slack retries deliveries; the same event is handled once
  const task = await taskAt('slack:T1:C1:100.1');
  let d = await poll('question', async () => { const x = await detail(task.uid); return open(x, 'question') && settled(x) && x; });
  assert.deepEqual([d.runs[0].source, d.task.x_wf.ticket_url, d.task.x_wf.prompt.includes('ask me which typo')], ['SLACK', 'https://acme.slack.com/archives/C1/p1001', true]);
  assert.ok(!d.task.x_wf.prompt.includes('<@UBOT>'), 'the mention itself is not part of the request');
  assert.equal((await call('GET', `/factory/${F}/tasks?limit=100`)).body.tasks.length, 1, 'the retried delivery did not start a second task');
  assert.ok(slack.calls.some((c) => c.method === 'reactions.add' && c.body.name === 'eyes' && c.body.timestamp === '100.1'), 'the request is acknowledged with 👀');

  // Progress and the question are posted in the thread, with a link back.
  const inThread = await poll('replies in the thread', async () => { const p = posts('C1', '100.1'); return p.length >= 2 && p; });
  assert.ok(inThread[0].text.startsWith('On it'));
  assert.ok(inThread.some((p) => p.text.includes('Before I start')));
  assert.match(inThread[0].blocks[1].elements[0].text, /^<http:\/\/127\.0\.0\.1:\d+\/runs\/[0-9a-f-]+\|View in factory>$/);
  assert.ok(slack.calls.every((c) => c.token === 'xoxb-acme'));

  // A plain reply in the thread answers the question; Slack also sends it as a mention when it names the app.
  const reply = { type: 'message', channel: 'C1', channel_type: 'channel', user: 'U1', ts: '100.2', thread_ts: '100.1', text: '<@UBOT> Minimal change' };
  await event(reply);
  await event({ ...reply, type: 'app_mention' });
  d = await poll('handoff', async () => { const x = await detail(task.uid); return open(x, 'pr_review') && settled(x) && x; });
  assert.equal(d.thread.filter((m) => m.role === 'human' && m.text === 'Minimal change').length, 1, 'the reply is delivered once');
  assert.deepEqual(d.notifications.find((n) => n.kind === 'question')!.x_wf.resolution, { action: 'answer', message: 'Minimal change', by: 'you' });
  await poll('result in the thread', async () => posts('C1', '100.1').some((p) => p.text.includes('ready for your review')));

  // The app's own posts and edited messages never start anything.
  const before = (await call('GET', `/factory/${F}/tasks?limit=100`)).body.tasks.length;
  await event({ type: 'message', channel: 'C1', channel_type: 'channel', user: 'UBOT', ts: '100.3', text: 'my own post' });
  await event({ type: 'message', subtype: 'message_changed', channel: 'C1', channel_type: 'channel', ts: '100.4', message: { text: 'edited' } });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await call('GET', `/factory/${F}/tasks?limit=100`)).body.tasks.length, before);
});

test('a spec is approved by saying so in the thread', async () => {
  slack.threads.set('C1:200.1', [{ ts: '200.1', user: 'U1', text: 'we need a cache' }, { ts: '200.2', user: 'U1', text: '<@UBOT> write a spec first for the cache' }]);
  await event({ type: 'app_mention', channel: 'C1', user: 'U1', ts: '200.2', thread_ts: '200.1', text: '<@UBOT> write a spec first for the cache' });
  const task = await taskAt('slack:T1:C1:200.1');
  let d = await poll('spec review', async () => { const x = await detail(task.uid); return open(x, 'spec_review') && settled(x) && x; });
  assert.match(d.task.x_wf.prompt, /we need a cache/, 'the thread so far is part of the request');
  await poll('spec in the thread', async () => posts('C1', '200.1').some((p) => p.text.includes('Spec ready for your approval')));

  await event({ type: 'message', channel: 'C1', channel_type: 'channel', user: 'U1', ts: '200.3', thread_ts: '200.1', text: 'Looks good, approved.' });
  d = await poll('implementation', async () => { const x = await detail(task.uid); return x.runs.some((r) => r.agent_config?.name === 'implement') && open(x, 'pr_review') && settled(x) && x; });
  assert.equal(d.notifications.find((n) => n.kind === 'spec_review')!.x_wf.resolution!.action, 'reply');
  assert.ok(d.thread.some((m) => m.role === 'human' && m.author === 'Alice' && m.text === 'Looks good, approved.'));
});

test('direct messages start work and keep one conversation', async () => {
  await event({ type: 'message', channel: 'D1', channel_type: 'im', user: 'U1', ts: '300.1', text: 'ask me how big the change may be' });
  const task = await taskAt('slack:T1:D1:300.1');
  await poll('question', async () => { const x = await detail(task.uid); return open(x, 'question') && settled(x); });
  assert.ok(posts('D1', '300.1').length >= 1, 'the reply goes to the direct message');
  // The next message in the same DM, without a thread, continues that task.
  await event({ type: 'message', channel: 'D1', channel_type: 'im', user: 'U1', ts: '300.2', text: 'Keep it minimal' });
  const d = await poll('handoff', async () => { const x = await detail(task.uid); return open(x, 'pr_review') && settled(x) && x; });
  assert.ok(d.thread.some((m) => m.text === 'Keep it minimal'));
  assert.equal((await call('GET', `/factory/${F}/tasks?full_list=true&limit=100`)).body.tasks.filter((t: W.FactoryTask) => t.ticket_id?.startsWith('T1:D1:')).length, 1);
});

test('reactions match automations by channel name and emoji', async () => {
  const count = async () => (await call('GET', `/app/factory/${F}/automation-fires`)).body.fires.filter((f: W.AutomationFire) => f.automation === 'slack-ticket').length;
  await event({ type: 'reaction_added', user: 'U1', reaction: 'eyes', item_user: 'U2', item: { type: 'message', channel: 'C1', ts: '400.1' } });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await count(), 0, 'another emoji does not match');
  await event({ type: 'reaction_added', user: 'U1', reaction: 'ticket', item_user: 'U2', item: { type: 'message', channel: 'C1', ts: '400.1' } });
  const fire = await poll('fire', async () => (await call('GET', `/app/factory/${F}/automation-fires`)).body.fires.find((f: W.AutomationFire) => f.automation === 'slack-ticket'));
  assert.match((await detail(fire.task_uid)).task.x_wf.prompt, /the build is broken again/, 'the reacted-to message is the request');
  await call('POST', `/factory/${F}/tasks/${fire.task_uid}/cancel`);
});

test('agents of a connected factory can read and post in Slack; others cannot', async () => {
  const run = (await engine.store.runs.list({ factoryUid: F }))[0];
  const posted = (await callTool(engine, run, 'slack_post_message', { channel: '#engineering', text: 'Nightly **digest**' })) as { channel: string; ts: string };
  assert.equal(posted.channel, 'C1', 'channel names are resolved');
  assert.equal(posts('C1').at(-1)!.text, 'Nightly *digest*');
  slack.threads.set('C1:500.1', [{ ts: '500.1', user: 'U1', text: 'first' }, { ts: '500.2', user: 'U1', text: 'second' }]);
  assert.deepEqual(((await callTool(engine, run, 'slack_read_thread', { channel: 'C1', thread_ts: '500.1' })) as { messages: { user: string; text: string }[] }).messages.map((m) => [m.user, m.text]), [['Alice', 'first'], ['Alice', 'second']]);

  const other = engine.factory('Other');
  const { run: elsewhere } = await engine.dispatch(other.uid, { prompt: 'ask me something', source: { kind: 'api' } });
  await assert.rejects(() => callTool(engine, elsewhere, 'slack_post_message', { channel: 'C1', text: 'x' }), /not available to this run/);
  await engine.cancelRun(elsewhere.id);
});

test('the Home tab lists the factory\'s tasks by stage', async () => {
  await event({ type: 'app_home_opened', user: 'U1', tab: 'home' });
  const view = await poll('home view', async () => slack.calls.find((c) => c.method === 'views.publish')?.body);
  const text = JSON.stringify(view.view.blocks);
  assert.ok(view.user_id === 'U1' && text.includes('*Reviewing*') && text.includes('/tasks/'));
});

test('a factory\'s Slack app is connected with its bot token and signing secret', async () => {
  const other = engine.factory('Other').uid;
  const status = (await call('GET', `/app/factory/${other}/integrations/slack`)).body;
  assert.equal(status.connected, false);
  assert.deepEqual([status.manifest.display_information.name, status.manifest.settings.event_subscriptions.request_url], ['Other', `${base}/integrations/slack/events`]);
  assert.ok(status.manifest.oauth_config.scopes.bot.includes('app_mentions:read') && status.manifest.settings.event_subscriptions.bot_events.includes('message.im'));
  assert.equal((await call('PUT', `/app/factory/${other}/integrations/slack`, { bot_token: 'xoxb-bad', signing_secret: 's' })).status, 400, 'a token Slack rejects is not stored');
  const connected = await call('PUT', `/app/factory/${other}/integrations/slack`, { bot_token: 'xoxb-other', signing_secret: 'other-secret' });
  assert.deepEqual([connected.status, connected.body.connected, connected.body.team], [200, true, 'Acme']);
  // Deliveries signed with that secret now reach that factory.
  assert.equal((await deliver({ type: 'url_verification', challenge: 'x' }, { secret: 'other-secret' })).status, 200);
  const all = (await call('GET', '/app/integrations')).body.slack as { factory_name: string; connected: boolean }[];
  assert.deepEqual(all.map((s) => [s.factory_name, s.connected]).sort(), [['Acme', true], ['Other', true]]);
  assert.equal((await call('DELETE', `/app/factory/${other}/integrations/slack`)).status, 204);
  assert.equal((await deliver({ type: 'url_verification', challenge: 'x' }, { secret: 'other-secret' })).status, 401);
});
