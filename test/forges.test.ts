/** GitLab and Azure DevOps, against stand-ins for their APIs. */
import assert from 'node:assert/strict';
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

let app: Awaited<ReturnType<typeof start>>;
let engine: Engine;
let base: string;
let tmp: string;
let fake: http.Server;
let hostUrl: string;
let G: string;
let A: string;
const requests: { method: string; path: string; auth?: string; token?: string; body: any }[] = [];
const MR = 'acme/platform/api';

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-forges-'));
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      requests.push({ method: req.method!, path: decodeURIComponent(req.url!), auth: req.headers.authorization, token: req.headers['private-token'] as string, body: raw ? JSON.parse(raw) : undefined });
      const send = (data: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (req.url === '/api/v4/user') return send({ username: 'acme-factory-bot' });
      send({ id: 1 }, 201);
    });
  });
  const port = await freePort();
  await new Promise<void>((r) => fake.listen(port, '127.0.0.1', r));
  hostUrl = `http://127.0.0.1:${port}`;

  writeFiles(path.join(tmp, 'gl'), scaffold({ name: 'OnGitLab', alias: 'Platform crew', repositories: [`gitlab:${MR}`] }));
  writeFiles(path.join(tmp, 'gl'), [{ path: 'automations/gitlab-new-mrs/automation.md', content: '---\ntriggers:\n  - provider: gitlab\n    event: merge_request\n    filter:\n      repos: [acme/platform/api]\n      actions: [open]\n      base_branches: [main]\n---\nReview newly opened merge requests.\n' }]);
  writeFiles(path.join(tmp, 'az'), scaffold({ name: 'OnAzure', repositories: ['azure_devops:Payments/ledger'] }));
  const cfg = loadConfig({ configFile: path.join(tmp, 'none.yaml'), port: await freePort(), dataDir: path.join(tmp, 'data'), harness: 'mock', definitions: [path.join(tmp, 'gl'), path.join(tmp, 'az')] }, { WF_MOCK_DELAY_MS: '1' });
  cfg.gitlab = { url: hostUrl, token: 'glpat-test', webhookSecret: 'gl-secret' };
  cfg.azureDevops = { url: `${hostUrl}/acme`, token: 'az-pat', webhookSecret: 'az-secret', identity: ['Factory Bot', 'factory-bot@acme.test'] };
  const log = console.log;
  console.log = () => {};
  app = await start(cfg, { watch: false });
  console.log = log;
  engine = app.engine;
  base = `${cfg.publicUrl}/api/v1`;
  G = engine.factory('OnGitLab').uid;
  A = engine.factory('OnAzure').uid;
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
const fromGitlab = async (payload: Record<string, unknown>, secret = 'gl-secret') => {
  const res = await fetch(`${base}/integrations/gitlab/webhook`, { method: 'POST', body: JSON.stringify({ user: { username: 'dana', name: 'Dana' }, project: { path_with_namespace: MR }, ...payload }), headers: { 'content-type': 'application/json', 'x-gitlab-token': secret } });
  return { status: res.status, body: (await res.json()) as any };
};
const fromAzure = async (payload: Record<string, unknown>, password = 'az-secret') => {
  const res = await fetch(`${base}/integrations/azure-devops/webhook`, { method: 'POST', body: JSON.stringify(payload), headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`hook:${password}`).toString('base64')}` } });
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
const detail = async (id: string) => (await call('GET', `/app/tasks/${id}`)).body as W.TaskDetail;
const taskOf = (f: string, ref: string) => poll(`task ${ref}`, async () => (await engine.store.tasks.list({ factoryUid: f, ticketRef: ref }))[0]);
const settled = (d: W.TaskDetail) => d.runs.every((r) => r.state !== 'QUEUED' && r.state !== 'INPROGRESS');

test('the definitions name their hosts, and agents get that host\'s credentials', async () => {
  const gl = engine.factory(G).definition!;
  assert.deepEqual(gl.factory.repositories, [{ codeForge: 'GITLAB', owner: 'acme/platform', name: 'api' }]);
  assert.deepEqual(gl.automations.map((a) => a.name).sort(), ['gitlab-bot-mentions', 'gitlab-new-mrs'], 'the GitLab default automation comes with a GitLab repository; the GitHub ones do not');
  assert.ok(!engine.factory(G).diagnostics.some((d) => /never fires/.test(d.message)));
  assert.deepEqual(engine.factory(A).definition!.automations.map((a) => a.name), ['azure-devops-mentions-assign']);
  const status = (await call('GET', '/app/integrations')).body as W.IntegrationsStatus;
  assert.deepEqual([status.gitlab.configured, status.gitlab.webhook_url.endsWith('/integrations/gitlab/webhook'), status.azure_devops.configured], [true, true, true]);

  const started = await call('POST', `/factory/${G}/runs`, { prompt: 'ask me something' });
  const job = await engine._buildJob((await engine.store.runs.get(started.body.run_id))!);
  assert.deepEqual([job.env.GITLAB_TOKEN, job.env.GITLAB_HOST, job.env.GIT_CONFIG_COUNT, job.env.GIT_CONFIG_VALUE_0], ['glpat-test', new URL(hostUrl).host, '1', `${hostUrl}/`]);
  assert.match(job.env.GIT_CONFIG_KEY_0, /^url\.http:\/\/oauth2:glpat-test@127\.0\.0\.1:\d+\/\.insteadOf$/);
  assert.equal(job.workspace.repositories[0].url, `${hostUrl}/acme/platform/api.git`);
  const az = await call('POST', `/factory/${A}/runs`, { prompt: 'ask me something' });
  const azJob = await engine._buildJob((await engine.store.runs.get(az.body.run_id))!);
  assert.deepEqual([azJob.env.AZURE_DEVOPS_EXT_PAT, azJob.workspace.repositories[0].url, azJob.env.GIT_CONFIG_VALUE_0], ['az-pat', `${hostUrl}/acme/Payments/_git/ledger`, `Authorization: Basic ${Buffer.from(':az-pat').toString('base64')}`]);
  for (const id of [started.body.x_wf.task_uid, az.body.x_wf.task_uid]) await call('POST', `/factory/${id === started.body.x_wf.task_uid ? G : A}/tasks/${id}/cancel`);
});

test('GitLab: a mention starts work, the thread carries the conversation, and a merge reaches the task', async () => {
  const mr = { iid: 12, title: 'Retry failed uploads', url: `${hostUrl}/${MR}/-/merge_requests/12` };
  const note = (text: string, extra: Record<string, unknown> = {}) => fromGitlab({ object_kind: 'note', object_attributes: { note: text, noteable_type: 'MergeRequest', url: `${mr.url}#note_1` }, merge_request: mr, ...extra });
  assert.equal((await note('@acme-factory-bot please review', {}).then(() => fromGitlab({ object_kind: 'note' }, 'wrong'))).status, 401);
  // The first mention started a task.
  const task = await taskOf(G, `gitlab:${MR}!12`);
  const d1 = await poll('the foreman to answer', async () => { const d = await detail(task.id); return settled(d) && d.thread.some((m) => m.role === 'agent') && d; });
  assert.match(d1.task.x_wf.prompt, /@dana mentioned the factory on merge request !12 "Retry failed uploads"/);
  // A comment that does not mention the bot starts nothing elsewhere, and the bot's own comments are ignored.
  assert.equal((await fromGitlab({ object_kind: 'note', object_attributes: { note: 'unrelated', noteable_type: 'MergeRequest', url: 'x' }, merge_request: { iid: 99, title: 'Other' } })).body.fires, 0);
  assert.equal((await note('@acme-factory-bot again', { user: { username: 'acme-factory-bot' } })).body.fires, 0);
  // Replies went back to the merge request as the token's account.
  const posted = await poll('a note on the merge request', async () => requests.find((r) => r.method === 'POST' && r.path === `/api/v4/projects/${MR}/merge_requests/12/notes`));
  assert.deepEqual([posted.token, /View in factory/.test(posted.body.body)], ['glpat-test', true]);
  // A new comment on the same merge request continues the task instead of starting another.
  const before = (await engine.store.tasks.list({ factoryUid: G })).length;
  assert.equal((await note('Also cover the timeout case.')).body.fires, 0);
  await poll('the reply in the thread', async () => (await detail(task.id)).thread.some((m) => m.text.includes('Also cover the timeout case.')));
  assert.equal((await engine.store.tasks.list({ factoryUid: G })).length, before);

  // Merge request events fire automations by action and base branch.
  const event = (action: string, target = 'main', iid = 30) => fromGitlab({ object_kind: 'merge_request', object_attributes: { iid, title: 'Add rate limits', description: 'Limits per key.', action, source_branch: 'rate-limits', target_branch: target, url: `${hostUrl}/${MR}/-/merge_requests/${iid}` }, labels: [] });
  assert.deepEqual([(await event('open')).body.fires, (await event('open', 'release', 31)).body.fires, (await event('update', 'main', 32)).body.fires], [1, 0, 0]);
  assert.match((await taskOf(G, `gitlab:${MR}!30`)).prompt, /@dana opened merge request !30 "Add rate limits"/);

  // A merge request the factory reports is labelled, and its merge is recorded and told to the task.
  const url = `${hostUrl}/${MR}/-/merge_requests/40`;
  const run = (await engine.store.runs.get(task.rootRunId))!;
  const art = await engine._artifact(run, { kind: 'PULL_REQUEST', title: 'Retry uploads', url });
  const labelled = await poll('the label on the merge request', async () => requests.find((r) => r.method === 'PUT' && r.path === `/api/v4/projects/${MR}/merge_requests/40`));
  assert.equal(labelled.body.add_labels, 'factory:Platform crew');
  await fromGitlab({ object_kind: 'merge_request', object_attributes: { iid: 40, title: 'Retry uploads', action: 'merge', source_branch: 'x', target_branch: 'main', url } });
  await poll('the merge to be recorded', async () => (await engine.store.artifacts.get(art.id))!.state === 'MERGED');
  await poll('the task to hear of the merge', async () => (await detail(task.id)).thread.some((m) => m.text.includes(`@dana merged ${url}`)));
  await call('POST', `/factory/${G}/tasks/${task.id}/cancel`);
});

test('Azure DevOps: mentions and assignments start work, replies go back, and pull request events fire', async () => {
  assert.equal((await fromAzure({ eventType: 'workitem.created', resource: {} }, 'wrong')).status, 401);
  const item = { 'System.TeamProject': 'Payments', 'System.WorkItemType': 'Bug', 'System.Title': 'Ledger totals drift', 'System.Description': '<div>Totals are off by a cent.</div>', 'System.Tags': 'ledger; rounding', 'System.CreatedBy': 'Dana Reed <dana@acme.test>', 'System.ChangedBy': 'Dana Reed <dana@acme.test>' };
  // Created and assigned to someone else: nothing for the default automation.
  assert.equal((await fromAzure({ eventType: 'workitem.created', resource: { id: 7, fields: { ...item, 'System.AssignedTo': 'Eli Park <eli@acme.test>' } } })).body.fires, 0);
  // Assigned to the factory's identity: work starts with the work item as the request.
  const assigned = await fromAzure({ eventType: 'workitem.updated', resource: { workItemId: 7, fields: { 'System.AssignedTo': { oldValue: 'Eli Park <eli@acme.test>', newValue: 'Factory Bot <factory-bot@acme.test>' } }, revision: { fields: { ...item, 'System.AssignedTo': 'Factory Bot <factory-bot@acme.test>' } } } });
  assert.equal(assigned.body.fires, 1);
  const task = await taskOf(A, 'azure_devops:Payments#7');
  assert.match(task.prompt, /Bug #7 "Ledger totals drift" was assigned to Factory Bot[\s\S]*Totals are off by a cent\./);
  await poll('the foreman to answer', async () => { const d = await detail(task.id); return settled(d) && d.thread.some((m) => m.role === 'agent'); });
  const comment = await poll('a comment on the work item', async () => requests.find((r) => r.method === 'POST' && r.path.startsWith('/acme/Payments/_apis/wit/workItems/7/comments')));
  assert.deepEqual([comment.auth, /View in factory/.test(comment.body.text)], [`Basic ${Buffer.from(':az-pat').toString('base64')}`, true]);
  // A comment on that work item is a reply; the factory's own comments are not.
  await fromAzure({ eventType: 'workitem.commented', resource: { id: 7, fields: { ...item, 'System.History': '<div>It only happens for refunds.</div>' } } });
  await poll('the reply in the thread', async () => (await detail(task.id)).thread.some((m) => m.text.includes('It only happens for refunds.')));
  assert.equal((await fromAzure({ eventType: 'workitem.commented', resource: { id: 8, fields: { ...item, 'System.ChangedBy': 'Factory Bot', 'System.History': '@Factory Bot hello' } } })).body.fires, 0);
  await call('POST', `/factory/${A}/tasks/${task.id}/cancel`);

  // Pull requests: a mention in a comment starts work and the answer is a thread on the pull request.
  const pr = { pullRequestId: 5, title: 'Fix rounding', description: 'Rounds half up.', status: 'active', sourceRefName: 'refs/heads/fix-rounding', targetRefName: 'refs/heads/main', repository: { name: 'ledger', project: { name: 'Payments' } }, createdBy: { displayName: 'Dana Reed' }, _links: { web: { href: `${hostUrl}/acme/Payments/_git/ledger/pullrequest/5` } } };
  assert.equal((await fromAzure({ eventType: 'git.pullrequest.created', resource: pr })).body.fires, 0, 'no automation asks for created pull requests');
  const mentioned = await fromAzure({ eventType: 'ms.vss-code.git-pullrequest-comment-event', resource: { comment: { content: '@<Factory Bot> can you check the negative case?', author: { displayName: 'Dana Reed' } }, pullRequest: pr } });
  assert.equal(mentioned.body.fires, 1);
  const prTask = await taskOf(A, 'azure_devops:Payments/ledger!5');
  await poll('a thread on the pull request', async () => requests.find((r) => r.method === 'POST' && r.path.startsWith('/acme/Payments/_apis/git/repositories/ledger/pullRequests/5/threads')));
  assert.match(prTask.prompt, /mentioned the factory on pull request !5 "Fix rounding"/);
  await call('POST', `/factory/${A}/tasks/${prTask.id}/cancel`);

  // The events a definition can ask for, with Warp's filters.
  const fires = async (file: string, trigger: string, send: () => Promise<{ body: { fires: number } }>) => {
    const saved = await call('PUT', `/app/factory/${A}/files`, { files: [{ path: `automations/${file}/automation.md`, content: `---\ntriggers:\n${trigger}\n---\nHandle it.\n` }] });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const n = (await send()).body.fires;
    await call('PUT', `/app/factory/${A}/files`, { deleted: [`automations/${file}/automation.md`] });
    return n;
  };
  const merged = () => fromAzure({ eventType: 'git.pullrequest.updated', resource: { ...pr, pullRequestId: 6, status: 'completed' } });
  assert.equal(await fires('merged', '  - provider: azure_devops\n    event: pull_request_merged\n    filter:\n      repos: [Payments/ledger]\n      base_branches: [main]', merged), 1);
  assert.equal(await fires('merged-elsewhere', '  - provider: azure_devops\n    event: pull_request_merged\n    filter:\n      base_branches: [release]', merged), 0);
  assert.equal(await fires('labeled', '  - provider: azure_devops\n    event: work_item_labeled\n    filter:\n      work_item_types: [Bug]\n      labels: [regression]',
    () => fromAzure({ eventType: 'workitem.updated', resource: { workItemId: 9, fields: { 'System.Tags': { oldValue: 'ledger', newValue: 'ledger; regression' } }, revision: { fields: { ...item, 'System.Tags': 'ledger; regression' } } } })), 1);
  assert.equal(await fires('pushed', '  - provider: azure_devops\n    event: push\n    filter:\n      repos: [Payments/ledger]\n      branches: [main]',
    () => fromAzure({ eventType: 'git.push', resource: { refUpdates: [{ name: 'refs/heads/main' }], repository: { name: 'ledger', project: { name: 'Payments' } }, pushedBy: { displayName: 'Dana Reed' }, commits: [{ comment: 'Fix' }] } })), 1);
});
