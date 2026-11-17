/** Linear and Jira, end to end against stand-ins for their APIs. */
import assert from 'node:assert/strict';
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
import { start } from '../src/server/start.js';

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

const ISSUE = { id: 'i-42', identifier: 'ENG-42', number: 42, title: 'Typo in the docs', description: 'ask me which page before changing anything', url: 'https://linear.app/acme/issue/ENG-42', teamId: 'team-1', team: { id: 'team-1', key: 'ENG', name: 'Engineering' }, state: { id: 's1', name: 'Todo' }, stateId: 's1', labels: { nodes: [] as { id: string; name: string }[] } };
const linear = { mutations: [] as { name: string; vars: any }[] };
const jira = { requests: [] as { method: string; path: string; body: any }[] };
let fake: http.Server;
let app: Awaited<ReturnType<typeof start>>;
let engine: Engine;
let base: string;
let tmp: string;
let L: string;
let J: string;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-trackers-'));
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const send = (data: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (req.url === '/graphql') {
        const q: string = body.query;
        if (req.headers.authorization !== 'lin_api_test') return send({ errors: [{ message: 'unauthenticated' }] }, 401);
        if (q.includes('viewer')) return send({ data: { viewer: { id: 'app-user', name: 'factory' } } });
        if (q.includes('workflowStates')) return send({ data: { workflowStates: { nodes: [{ id: 's1', name: 'Todo', type: 'unstarted' }, { id: 's2', name: 'In Progress', type: 'started' }, { id: 's3', name: 'Done', type: 'completed' }] } } });
        if (q.includes('teams {')) return send({ data: { teams: { nodes: [{ id: 'team-1', key: 'ENG', name: 'Engineering' }] } } });
        const m = /mutation[^{]*\{\s*(\w+)/.exec(q);
        if (m) {
          linear.mutations.push({ name: m[1], vars: body.variables });
          return send({ data: { [m[1]]: m[1] === 'issueCreate' ? { issue: { id: 'i-100', identifier: 'ENG-100', url: 'https://linear.app/acme/issue/ENG-100' } } : { success: true } } });
        }
        if (q.includes('issue(id')) return send({ data: { issue: ['i-42', 'ENG-42'].includes(body.variables.id) ? ISSUE : null } });
        return send({ errors: [{ message: 'unknown query' }] });
      }
      const url = req.url!.split('?')[0];
      jira.requests.push({ method: req.method!, path: url, body });
      if (/\/issue\/PAY-7\/transitions$/.test(url)) return req.method === 'GET' ? send({ transitions: [{ id: '31', name: 'Start progress', to: { name: 'In Progress' } }, { id: '41', name: 'Done', to: { name: 'Done' } }] }) : send({}, 204);
      if (/\/issue\/PAY-7$/.test(url)) return send({ key: 'PAY-7', fields: { summary: 'Refund is wrong', description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Refunds over 100 are wrong.' }] }] }, status: { id: '1', name: 'To Do' }, labels: ['billing'], project: { key: 'PAY' }, comment: { comments: [{ author: { displayName: 'Bob' }, body: 'seen it too' }] } } });
      if (url.endsWith('/rest/api/3/issue') && req.method === 'POST') return send({ key: 'PAY-8' }, 201);
      send({}, 201);
    });
  });
  const port = await freePort();
  await new Promise<void>((r) => fake.listen(port, '127.0.0.1', r));

  writeFiles(path.join(tmp, 'lin'), scaffold({ name: 'LinearCo', repositories: [], integrations: ['linear'] }));
  writeFiles(path.join(tmp, 'lin'), [{ path: 'automations/linear-ready/automation.md', content: '---\ntriggers:\n  - provider: linear\n    event: issue_labeled\n    filter:\n      teams: [Engineering]\n      labels: [factory-ready]\n---\nA Linear issue is ready for the factory.\n' }]);
  writeFiles(path.join(tmp, 'jira'), scaffold({ name: 'JiraCo', repositories: [], integrations: ['jira'] }));
  writeFiles(path.join(tmp, 'jira'), [{ path: 'automations/jira-in-progress/automation.md', content: '---\ntriggers:\n  - provider: jira\n    event: status_changed\n    filter:\n      project_keys: [PAY]\n      status_ids: ["3"]\n---\nA work item moved to In Progress.\n' }]);
  const cfg = loadConfig({ configFile: path.join(tmp, 'none.yaml'), port: await freePort(), dataDir: path.join(tmp, 'data'), harness: 'mock', definitions: [path.join(tmp, 'lin'), path.join(tmp, 'jira')] }, { WF_MOCK_DELAY_MS: '1' });
  cfg.linear = { apiUrl: `http://127.0.0.1:${port}`, apiKey: 'lin_api_test', webhookSecret: 'lin-secret' };
  cfg.jira = { baseUrl: `http://127.0.0.1:${port}`, email: 'bot@acme.test', apiToken: 'jira-token', webhookSecret: 'jira-secret', accountId: 'acct-factory' };
  const log = console.log;
  console.log = () => {};
  app = await start(cfg, { watch: false });
  console.log = log;
  engine = app.engine;
  base = `${cfg.publicUrl}/api/v1`;
  L = engine.factory('LinearCo').uid;
  J = engine.factory('JiraCo').uid;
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
let n = 0;
const fromLinear = async (payload: Record<string, unknown>, secret = 'lin-secret') => {
  const raw = JSON.stringify({ webhookId: 'wh', webhookTimestamp: Date.now() + ++n, actor: { id: 'u-alice', name: 'Alice' }, ...payload });
  const res = await fetch(`${base}/integrations/linear/webhook`, { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'linear-signature': createHmac('sha256', secret).update(raw).digest('hex') } });
  return { status: res.status, body: (await res.json()) as any };
};
const fromJira = async (payload: Record<string, unknown>, token = 'jira-secret') => {
  const res = await fetch(`${base}/integrations/jira/webhook?token=${token}`, { method: 'POST', body: JSON.stringify({ timestamp: Date.now() + ++n, user: { accountId: 'acct-alice', displayName: 'Alice' }, ...payload }), headers: { 'content-type': 'application/json' } });
  return { status: res.status, body: (await res.json()) as any };
};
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
const open = (d: W.TaskDetail, kind: string) => d.notifications.find((x) => x.kind === kind && x.x_wf.status === 'OPEN');
const taskOf = (f: string, ref: string) => poll(`task ${ref}`, async () => (await call('GET', `/factory/${f}/tasks?full_list=true&limit=100`)).body.tasks.find((t: W.FactoryTask) => `${t.ticket_source}:${t.ticket_id}` === ref) as W.FactoryTask | undefined);

test('Linear: an issue assigned to the factory starts work, and the issue carries the conversation', async () => {
  assert.equal((await fromLinear({ type: 'Issue', action: 'update', data: ISSUE }, 'wrong')).status, 401);
  const assigned = await fromLinear({ type: 'Issue', action: 'update', data: { ...ISSUE, assigneeId: 'app-user', labels: [] }, updatedFrom: { assigneeId: null } });
  assert.deepEqual(assigned.body, { fires: 1 }, 'the agent-session automation takes it; no issue_assigned automation exists');
  const task = await taskOf(L, 'linear:ENG-42');
  let d = await poll('question', async () => { const x = await detail(task.uid); return open(x, 'question') && settled(x) && x; });
  assert.deepEqual([d.runs[0].source, d.task.x_wf.ticket_url], ['LINEAR', ISSUE.url]);
  assert.match(d.task.x_wf.prompt, /ask me which page/);
  const asked = await poll('question on the issue', async () => linear.mutations.find((m) => m.name === 'commentCreate' && m.vars.input.body.includes('Before I start')));
  assert.equal(asked.vars.input.issueId, 'i-42');
  assert.match(asked.vars.input.body, /\[View in factory\]\(http/);

  // The factory's own comment does not come back as work; a person's comment answers the question.
  assert.deepEqual((await fromLinear({ type: 'Comment', action: 'create', actor: { id: 'app-user' }, data: { id: 'c0', body: 'Before I start…', issue: { id: 'i-42' }, userId: 'app-user' } })).body, { fires: 0 });
  await fromLinear({ type: 'Comment', action: 'create', data: { id: 'c1', body: 'The install page.', issue: { id: 'i-42' }, userId: 'u-alice', user: { name: 'Alice' } } });
  d = await poll('handoff', async () => { const x = await detail(task.uid); return open(x, 'pr_review') && settled(x) && x; });
  assert.ok(d.thread.some((m) => m.role === 'human' && m.author === 'Alice' && m.text === 'The install page.'));
  await call('POST', `/factory/${L}/tasks/${task.uid}/cancel`);
});

test('Linear: issue events match automations by label and team name', async () => {
  const labeled = (name: string, team = ISSUE.team) => fromLinear({ type: 'Issue', action: 'update', data: { ...ISSUE, id: 'i-50', identifier: `${team.key}-50`, team, teamId: team.id, labels: [{ id: 'l1', name }] }, updatedFrom: { labelIds: [] } });
  assert.deepEqual((await labeled('bug')).body, { fires: 0 });
  assert.deepEqual((await labeled('Factory-Ready', { id: 'team-2', key: 'OPS', name: 'Operations' })).body, { fires: 0 }, 'another team');
  assert.deepEqual((await labeled('Factory-Ready')).body, { fires: 1 }, 'label names match case-insensitively');
  const task = await taskOf(L, 'linear:ENG-50');
  await call('POST', `/factory/${L}/tasks/${task.uid}/cancel`);
});

test('Linear: agents create the ticket for work that started elsewhere, and keep it current', async () => {
  const run = (await call('POST', `/factory/${L}/runs`, { prompt: 'ask me about the flaky test' })).body as W.FactoryRunResponse;
  const root = await poll('run', async () => { const r = await engine.store.runs.get(run.run_id); return r?.state === 'BLOCKED' && r; });
  assert.match(run.ticket_ref, /^adhoc:/);
  assert.deepEqual(await callTool(engine, root, 'tracker_create_issue', { title: 'Flaky retry test', description: 'Fails one run in five.' }), { key: 'ENG-100', url: 'https://linear.app/acme/issue/ENG-100' });
  assert.equal(linear.mutations.find((m) => m.name === 'issueCreate')!.vars.input.teamId, 'team-1');
  const d = await detail(run.x_wf.task_uid);
  assert.deepEqual([d.task.ticket_source, d.task.ticket_id, d.task.x_wf.ticket_url], ['linear', 'ENG-100', 'https://linear.app/acme/issue/ENG-100'], 'the task is now linked to its ticket');
  assert.deepEqual(await callTool(engine, root, 'tracker_set_status', { key: 'ENG-42', status: 'in progress' }), { key: 'ENG-42', status: 'In Progress' });
  assert.equal(linear.mutations.find((m) => m.name === 'issueUpdate')!.vars.input.stateId, 's2');
  await callTool(engine, root, 'tracker_link', { key: 'ENG-42', url: 'https://github.com/acme/api/pull/3', title: 'Fix' });
  assert.equal(linear.mutations.find((m) => m.name === 'attachmentCreate')!.vars.input.url, 'https://github.com/acme/api/pull/3');
  assert.equal(((await callTool(engine, root, 'tracker_get_issue', { key: 'ENG-42' })) as { status: string }).status, 'Todo');
  await assert.rejects(() => callTool(engine, root, 'tracker_set_status', { key: 'ENG-42', status: 'Shipped' }), /no workflow state "Shipped"; states: Todo, In Progress, Done/);
  await call('POST', `/factory/${L}/tasks/${run.x_wf.task_uid}/cancel`);
});

test('Jira: mentioning the factory on a work item starts work; comments continue it', async () => {
  const issue = { key: 'PAY-7', fields: { summary: 'Refund is wrong', description: 'Refunds over 100 are wrong.', status: { id: '1', name: 'To Do' }, labels: ['billing'], project: { key: 'PAY' } } };
  const mention = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'acct-factory', text: '@Factory' } }, { type: 'text', text: ' ask me how refunds should round' }] }] };
  assert.equal((await fromJira({ webhookEvent: 'comment_created', issue, comment: { body: mention, author: { accountId: 'acct-alice', displayName: 'Alice' } } }, 'wrong')).status, 401);
  assert.deepEqual((await fromJira({ webhookEvent: 'comment_created', issue, comment: { body: 'no mention', author: { accountId: 'acct-alice' } } })).body, { fires: 0 });
  assert.deepEqual((await fromJira({ webhookEvent: 'comment_created', issue, comment: { body: mention, author: { accountId: 'acct-alice', displayName: 'Alice' } } })).body, { fires: 1 });
  const task = await taskOf(J, 'jira:PAY-7');
  let d = await poll('question', async () => { const x = await detail(task.uid); return open(x, 'question') && settled(x) && x; });
  assert.equal(d.runs[0].source, 'JIRA');
  assert.match(d.task.x_wf.prompt, /@Factory ask me how refunds should round/);
  const posted = await poll('comment on the work item', async () => jira.requests.find((r) => r.method === 'POST' && r.path.endsWith('/issue/PAY-7/comment') && JSON.stringify(r.body).includes('Before I start')));
  assert.equal(posted.body.body.type, 'doc', 'comments are sent in Atlassian Document Format');

  await fromJira({ webhookEvent: 'comment_created', issue, comment: { body: 'Round half up.', author: { accountId: 'acct-alice', displayName: 'Alice' } } });
  d = await poll('handoff', async () => { const x = await detail(task.uid); return open(x, 'pr_review') && settled(x) && x; });
  assert.ok(d.thread.some((m) => m.role === 'human' && m.text === 'Round half up.'));
  // The factory's own comments are ignored.
  assert.deepEqual((await fromJira({ webhookEvent: 'comment_created', issue, comment: { body: 'x', author: { accountId: 'acct-factory' } } })).body, { fires: 0 });
  await call('POST', `/factory/${J}/tasks/${task.uid}/cancel`);
});

test('Jira: status changes and labels trigger automations; agents read and move work items', async () => {
  const issue = { key: 'PAY-9', fields: { summary: 'Slow export', status: { id: '3', name: 'In Progress' }, labels: [], project: { key: 'PAY' } } };
  const changed = (to: string, key = 'PAY-9') => fromJira({ webhookEvent: 'jira:issue_updated', issue: { ...issue, key }, changelog: { items: [{ field: 'status', from: '1', to }] } });
  assert.deepEqual((await changed('5')).body, { fires: 0 });
  assert.deepEqual((await changed('3')).body, { fires: 1 });
  const task = await taskOf(J, 'jira:PAY-9');
  const root = (await engine.store.runs.get(task.run_id))!;

  const got = (await callTool(engine, root, 'tracker_get_issue', { key: 'PAY-7' })) as { title: string; description: string; available_transitions: string[]; comments: { author: string }[] };
  assert.deepEqual([got.title, got.description, got.available_transitions, got.comments[0].author], ['Refund is wrong', 'Refunds over 100 are wrong.', ['Start progress', 'Done'], 'Bob']);
  assert.deepEqual(await callTool(engine, root, 'tracker_set_status', { key: 'PAY-7', status: 'In Progress' }), { key: 'PAY-7', status: 'In Progress' });
  assert.deepEqual(jira.requests.find((r) => r.method === 'POST' && r.path.endsWith('/transitions'))!.body, { transition: { id: '31' } });
  assert.deepEqual(await callTool(engine, root, 'tracker_create_issue', { title: 'Follow-up', project: 'PAY' }), { key: 'PAY-8', url: `${engine.cfg.jira.baseUrl}/browse/PAY-8` });
  const names = (await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body; // outside agents do not get tracker tools
  assert.ok(!JSON.stringify(names).includes('tracker_get_issue'));
  const status = (await call('GET', '/app/integrations')).body;
  assert.deepEqual([status.linear.configured, status.jira.configured, status.jira.account_id], [true, true, 'acct-factory']);
  await call('POST', `/factory/${J}/tasks/${task.uid}/cancel`);
});
