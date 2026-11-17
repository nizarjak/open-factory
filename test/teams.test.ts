/** Microsoft Teams, against stand-ins for the Bot Framework's key service, sign-in and connector. */
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type * as W from '../src/api/types.js';
import { loadConfig } from '../src/config.js';
import type { Engine } from '../src/core/engine.js';
import { scaffold, writeFiles } from '../src/definition/template.js';
import { start } from '../src/server/start.js';

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const APP = '11111111-2222-3333-4444-555555555555';
const BOT = `28:${APP}`;
const CHANNEL = '19:abc@thread.tacv2';
const TEAM = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

let app: Awaited<ReturnType<typeof start>>;
let engine: Engine;
let base: string;
let tmp: string;
let fake: http.Server;
let ms: string;
let F: string;
const sent: { path: string; auth?: string; body: any }[] = [];
let tokensIssued = 0;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-teams-'));
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const send = (data: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (req.url === '/openid') return send({ issuer: 'https://api.botframework.com', jwks_uri: `${ms}/keys` });
      if (req.url === '/keys') return send({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }] });
      if (req.url === '/botframework.com/oauth2/v2.0/token') {
        tokensIssued++;
        return send(new URLSearchParams(raw).get('client_secret') === 'bot-secret' ? { access_token: 'bot-token', expires_in: 3600 } : { error: 'invalid_client' }, new URLSearchParams(raw).get('client_secret') === 'bot-secret' ? 200 : 401);
      }
      sent.push({ path: decodeURIComponent(req.url!), auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
      send({ id: 'reply-1' }, 201);
    });
  });
  const port = await freePort();
  await new Promise<void>((r) => fake.listen(port, '127.0.0.1', r));
  ms = `http://127.0.0.1:${port}`;

  writeFiles(path.join(tmp, 'f'), scaffold({ name: 'TeamsCo', repositories: [], integrations: ['teams'] }));
  writeFiles(path.join(tmp, 'f'), [{ path: 'automations/teams-incidents/automation.md', content: `---\ntriggers:\n  - provider: teams\n    event: message_posted\n    filter:\n      team_ids: [${TEAM}]\n      channel_ids: ["19:incidents@thread.tacv2"]\n      keywords: [outage]\n---\nAn incident was reported.\n` }]);
  const cfg = loadConfig({ configFile: path.join(tmp, 'none.yaml'), port: await freePort(), dataDir: path.join(tmp, 'data'), harness: 'mock', definitions: [path.join(tmp, 'f')] }, { WF_MOCK_DELAY_MS: '1' });
  cfg.teams = { appId: APP, appPassword: 'bot-secret', openIdMetadataUrl: `${ms}/openid`, loginUrl: ms };
  const log = console.log;
  console.log = () => {};
  app = await start(cfg, { watch: false });
  console.log = log;
  engine = app.engine;
  base = `${cfg.publicUrl}/api/v1`;
  F = engine.factory('TeamsCo').uid;
});
after(async () => {
  await app.close();
  await new Promise((r) => fake.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const jwt = (claims: Record<string, unknown>, key = privateKey, kid = 'k1') => {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${enc({ alg: 'RS256', typ: 'JWT', kid })}.${enc({ iss: 'https://api.botframework.com', aud: APP, exp: Math.floor(Date.now() / 1000) + 600, ...claims })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(key).toString('base64url')}`;
};
let n = 0;
const activity = (text: string, o: { root?: string; channel?: string; mention?: boolean; from?: Record<string, unknown> } = {}) => {
  const id = `msg-${++n}`;
  const channel = o.channel ?? CHANNEL;
  return {
    type: 'message', id, text: o.mention === false ? text : `<at>Factory</at> ${text}`, serviceUrl: `${ms}/connector/`,
    from: { id: '29:alice', name: 'Alice Wong', aadObjectId: 'aad-alice', ...o.from }, recipient: { id: BOT, name: 'Factory' },
    conversation: { id: `${channel};messageid=${o.root ?? id}`, conversationType: 'channel' },
    channelData: { team: { id: '19:team@thread.tacv2', aadGroupId: TEAM }, channel: { id: channel }, tenant: { id: 'tenant-1' } },
    entities: o.mention === false ? [] : [{ type: 'mention', mentioned: { id: BOT, name: 'Factory' }, text: '<at>Factory</at>' }],
  };
};
const deliver = async (a: object, token = jwt({})) => {
  const res = await fetch(`${base}/integrations/teams/messages`, { method: 'POST', body: JSON.stringify(a), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json()) as any };
};
const poll = async <T>(what: string, get: () => Promise<T | undefined | false | null>): Promise<T> => {
  for (let i = 0; i < 400; i++) {
    const v = await get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};
const detail = async (id: string) => (await (await fetch(`${base}/app/tasks/${id}`)).json()) as W.TaskDetail;

test('only activities signed for this bot are accepted', async () => {
  const a = activity('hello');
  assert.equal((await deliver(a, 'not-a-token')).status, 401);
  assert.equal((await deliver(a, jwt({ aud: 'another-bot' }))).status, 401, 'issued for another bot');
  assert.equal((await deliver(a, jwt({ exp: Math.floor(Date.now() / 1000) - 3600 }))).status, 401, 'expired');
  assert.equal((await deliver(a, jwt({}, other.privateKey))).status, 401, 'signed by someone else');
  assert.equal((await deliver(a, jwt({ iss: 'https://evil.example' }))).status, 401);
  const status = ((await (await fetch(`${base}/app/integrations`)).json()) as W.IntegrationsStatus).teams;
  assert.deepEqual([status.configured, status.app_id, status.messaging_endpoint.endsWith('/integrations/teams/messages')], [true, APP, true]);
  assert.ok(!engine.factory(F).diagnostics.some((d) => /never fires/.test(d.message)), 'Teams triggers are live');
});

test('a mention starts work, the factory answers in the thread, and replies there continue the task', async () => {
  const first = activity('the export button does nothing, ask me for details');
  const started = await deliver(first);
  assert.deepEqual([started.status, started.body.fires], [200, 1]);
  const thread = `${CHANNEL};messageid=${first.id}`;
  const task = await poll('the task', async () => (await engine.store.tasks.list({ factoryUid: F, ticketRef: `teams:${thread}` }))[0]);
  assert.match(task.prompt, /Alice Wong in Microsoft Teams: the export button does nothing/);
  assert.ok(!task.prompt.includes('<at>'), 'the mention markup is not part of the request');

  // The foreman's question is posted in the same thread, as the bot.
  const reply = await poll('a reply in the thread', async () => sent.find((s) => s.path === `/connector/v3/conversations/${thread}/activities`));
  assert.deepEqual([reply.auth, reply.body.type, /View in factory/.test(reply.body.text)], ['Bearer bot-token', 'message', true]);

  // A plain reply in that thread answers it, without another mention, and starts nothing new.
  const before = (await engine.store.tasks.list({ factoryUid: F })).length;
  assert.equal((await deliver(activity('It happens on the reports page.', { root: first.id, mention: false }))).body.fires, 0);
  await poll('the reply to reach the task', async () => (await detail(task.id)).thread.some((m) => m.text.includes('It happens on the reports page.')));
  assert.equal((await engine.store.tasks.list({ factoryUid: F })).length, before);
  await poll('more than one post', async () => sent.filter((s) => s.path.includes(first.id)).length >= 2);
  assert.equal(tokensIssued, 1, 'the bot\'s token is reused until it expires');

  // The same activity delivered twice, and the bot's own messages, do nothing.
  assert.equal((await deliver(first)).body.fires, 0);
  assert.equal((await deliver(activity('me again', { from: { id: BOT, name: 'Factory' } }))).body.fires, 0);
  // Direct messages are not supported.
  assert.equal((await deliver({ ...activity('hi'), conversation: { id: 'a:1', conversationType: 'personal' } })).body.fires, 0);
  await fetch(`${base}/factory/${F}/tasks/${task.id}/cancel`, { method: 'POST' });
});

test('message_posted fires without a mention, by team, channel and keyword', async () => {
  const post = (text: string, channel: string) => deliver(activity(text, { channel, mention: false }));
  assert.equal((await post('there is an outage in billing', '19:incidents@thread.tacv2')).body.fires, 1);
  assert.equal((await post('lunch?', '19:incidents@thread.tacv2')).body.fires, 0, 'no keyword');
  assert.equal((await post('there is an outage', CHANNEL)).body.fires, 0, 'another channel');
});
