/** Drives whole tasks through the HTTP API, the control plane, an in-process worker and the mock harness. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import type { Engine } from '../src/core/engine.js';
import type * as W from '../src/api/types.js';
import { SqliteStore } from '../src/core/store.js';
import { callTool } from '../src/core/tools.js';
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
/** UID of the demo factory. */
let F: string;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-e2e-'));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# sandbox\n');
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-m', 'init');

  // Tests edit the definition (scorers, suites, approved proposals), so they work on a copy.
  fs.cpSync(path.resolve(import.meta.dirname, '../examples/demo-factory'), path.join(tmp, 'factory'), { recursive: true });
  // The demo turns self-improvement on and scores every run; the tests start from the quieter defaults.
  const scorerFile = path.join(tmp, 'factory', 'scorers/tests-run/scorer.md');
  fs.writeFileSync(scorerFile, fs.readFileSync(scorerFile, 'utf8').replace('samplingRate: 100\nselfImprovement: true', 'samplingRate: 25'));
  const cfg = loadConfig({ configFile: path.join(tmp, 'none.yaml'), port: await freePort(), dataDir: path.join(tmp, 'data'), harness: 'mock',
    definitions: [path.join(tmp, 'factory')] }, { WF_MOCK_DELAY_MS: '1', WF_SECRET_DEMO_CI_WEBHOOK_SECRET: 'hook-secret' });
  cfg.repositories['demo/sandbox'] = { path: repo };
  process.env.WF_SECRET_DEMO_CI_WEBHOOK_SECRET = 'hook-secret';
  const log = console.log;
  console.log = () => {};
  app = await start(cfg, { watch: false });
  console.log = log;
  engine = app.engine;
  base = `${cfg.publicUrl}/api/v1`;
  F = engine.factory('demo').uid;
});

after(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, type: res.headers.get('content-type') ?? '', headers: res.headers, body: (text ? JSON.parse(text) : undefined) as any };
};
const dispatch = async (prompt: string, extra: Record<string, unknown> = {}) => {
  const res = await call('POST', `/factory/${F}/runs`, { prompt, ...extra });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body as W.FactoryRunResponse;
};
const detail = async (id: string) => (await call('GET', `/app/tasks/${id}`)).body as W.TaskDetail;
async function until(id: string, done: (d: W.TaskDetail) => boolean, what: string): Promise<W.TaskDetail> {
  for (let i = 0; i < 400; i++) {
    const d = await detail(id);
    if (done(d)) return d;
    await new Promise((r) => setTimeout(r, 25));
  }
  const d = await detail(id);
  throw new Error(`timed out waiting for ${what}: stage ${d.task.stage}, runs ${d.runs.map((r) => `${r.agent_config?.name}:${r.state}`).join(' ')}`);
}
type Gate = 'question' | 'spec_review' | 'pr_review' | 'definition_review';
/** The open notification of a kind. A definition review is a spec review that carries a definition change. */
const openGate = (d: W.TaskDetail, kind: Gate) =>
  d.notifications.find((n) => n.x_wf.status === 'OPEN' && (kind === 'definition_review' ? !!n.x_wf.definition_change : n.kind === kind && !n.x_wf.definition_change));
const settled = (d: W.TaskDetail) => d.runs.every((r) => r.state !== 'QUEUED' && r.state !== 'INPROGRESS');
const agents = (d: W.TaskDetail) => d.runs.map((r) => r.agent_config?.name);
const resolve = (n: W.FactoryInboxItem, body: W.ResolveNotificationRequest) => call('POST', `/app/notifications/${n.notification_uid}/resolve`, body);
const poll = async <T>(what: string, get: () => Promise<T | undefined | false>): Promise<T> => {
  for (let i = 0; i < 600; i++) {
    const v = await get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

test('a request goes triage -> spec approval -> implement -> review -> handoff -> complete', async () => {
  const run = await dispatch('Add a health endpoint; write a spec first', { ticket_ref: 'linear:PAY-1', ticket_url: 'https://linear.example/PAY-1' });
  assert.deepEqual([run.factory_uid, run.foreman_agent, run.ticket_ref, run.state], [F, 'foreman', 'linear:PAY-1', 'QUEUED']);
  const id = run.x_wf.task_uid;
  assert.equal((await call('GET', `/factory/${F}/task-by-run?run_id=${run.run_id}`)).body.uid, id, 'the task of a run is found through the run');

  let d = await until(id, (x) => !!openGate(x, 'spec_review') && settled(x), 'spec review');
  assert.equal(d.task.stage, 'SPEC');
  assert.deepEqual(agents(d), ['foreman', 'triage', 'spec']);
  assert.equal(d.runs[0].state, 'BLOCKED', 'a run waiting for a person is blocked');
  assert.ok(d.artifacts.some((a) => a.artifact_type === 'PLAN' && a.x_wf.path));
  assert.deepEqual([d.task.ticket_source, d.task.ticket_id, d.task.x_wf.ticket_url], ['linear', 'PAY-1', 'https://linear.example/PAY-1']);

  assert.equal((await resolve(openGate(d, 'spec_review')!, { action: 'approve' })).status, 200);
  d = await until(id, (x) => !!openGate(x, 'pr_review') && settled(x), 'handoff');
  assert.equal(d.task.stage, 'REVIEW', 'a handed-off change waits in REVIEW');
  assert.deepEqual(agents(d), ['foreman', 'triage', 'spec', 'implement', 'review']);
  const branch = d.artifacts.find((a) => a.artifact_type === 'EXTERNAL_REFERENCE' && a.data.reference_type === 'branch')!;
  const diff = (await call('GET', `/app/artifacts/${branch.x_wf.uid}/diff`)).body;
  assert.ok(diff.available && diff.diff.includes('FACTORY_CHANGELOG.md'), 'the diff of the task branch is served');
  assert.ok(d.task.outputs!.some((o) => o.x_wf.uid === branch.x_wf.uid), 'outputs list what the task produced');

  await resolve(openGate(d, 'pr_review')!, { action: 'merged' });
  d = await until(id, (x) => x.task.stage === 'COMPLETE' && settled(x), 'completion');
  assert.equal(d.runs[0].state, 'SUCCEEDED');
  assert.equal((d.artifacts.find((a) => a.x_wf.uid === branch.x_wf.uid) as W.ExternalReferenceArtifact).data.metadata!.state, 'merged');
  assert.ok(d.thread.some((m) => m.kind === 'handoff'));
  const home = (await call('GET', '/app/home?status=COMPLETE')).body as W.HomeResponse;
  assert.ok(home.rows.some((r) => r.task.uid === id));

  // The run as Warp's RunItem.
  const item = (await call('GET', `/agent/runs/${run.run_id}`)).body as W.RunItem;
  assert.deepEqual([item.run_id, item.task_id, item.root_run_id, item.source, item.factory_uid, item.conversation_id], [run.run_id, run.run_id, run.run_id, 'API', F, d.task.conversation_id]);
  assert.ok(item.finished_at && item.run_time!.startsWith('PT') && item.agent_config!.name === 'foreman' && item.x_wf.task_uid === id);
  const child = d.runs.find((r) => r.agent_config?.name === 'implement')!;
  assert.deepEqual([child.parent_run_id, child.root_run_id, child.source], [run.run_id, run.run_id, 'ORCHESTRATION']);
  const conv = (await call('GET', `/agent/runs/${run.run_id}/conversation`)).body as W.ConversationResponse;
  assert.ok(conv.steps[0].messages.some((m) => m.content[0].type === 'action') && conv.steps[0].messages[0].role === 'user');
  assert.equal((await call('GET', `/agent/runs/${run.run_id}/conversation?scope=final_message`)).body.steps[0].messages.length, 1);
  assert.ok((await call('GET', `/agent/runs/${run.run_id}/timeline`)).body.events.some((e: W.TimelineEvent) => e.event_type === 'oz_run_done'));
  assert.equal((await call('GET', `/agent/runs/${run.run_id}/transcript`)).status, 302);
});

test('a question pauses the task until it is answered', async () => {
  const id = (await dispatch('ask me before renaming the config module')).x_wf.task_uid;
  let d = await until(id, (x) => !!openGate(x, 'question') && settled(x), 'question');
  assert.equal(d.runs.length, 1, 'nothing is dispatched before the answer');
  const q = openGate(d, 'question')!;
  assert.deepEqual(q.questions![0].options, ['Minimal change', 'Update the documentation too']);
  assert.equal((await resolve(q, { action: 'answer' })).status, 400, 'an answer needs a message');
  await resolve(q, { action: 'answer', message: 'Minimal change' });
  d = await until(id, (x) => !!openGate(x, 'pr_review') && settled(x), 'handoff');
  assert.ok(d.thread.some((m) => m.role === 'human' && m.text === 'Minimal change'));
});

test('review feedback after handoff goes back to the same implement run', async () => {
  const id = (await dispatch('Tidy the README')).x_wf.task_uid;
  let d = await until(id, (x) => !!openGate(x, 'pr_review') && settled(x), 'handoff');
  await resolve(openGate(d, 'pr_review')!, { action: 'request_changes', message: 'Also fix the typo in the title' });
  d = await until(id, (x) => x.runs.some((r) => r.agent_config?.name === 'implement' && r.x_wf.turns === 2) && !!openGate(x, 'pr_review') && settled(x), 'revised handoff');
  assert.equal(agents(d).filter((a) => a === 'implement').length, 1, 'the revision continues the existing run');
  assert.equal(agents(d).filter((a) => a === 'review').length, 1, 'review runs once per task');
});

test('a failing child run reaches the foreman, and cancelling stops the task', async () => {
  const id = (await dispatch('make the implement step fail')).x_wf.task_uid;
  let d = await until(id, (x) => !!openGate(x, 'question') && settled(x), 'failure question');
  assert.equal(d.runs.find((r) => r.agent_config?.name === 'implement')!.state, 'FAILED');
  const cancelled = await call('POST', `/factory/${F}/tasks/${id}/cancel`);
  assert.deepEqual([cancelled.status, cancelled.body.stage, cancelled.body.current_run.state], [200, 'CANCELLED', 'CANCELLED']);
  d = await detail(id);
  assert.equal(d.runs[0].state, 'CANCELLED');
  assert.ok(d.notifications.every((a) => a.x_wf.status === 'RESOLVED'));
  assert.equal((await call('POST', `/app/tasks/${id}/messages`, { message: 'hello?' })).status, 409);
  assert.equal((await call('POST', `/factory/${F}/tasks/${id}/cancel`)).status, 400, 'a task whose run already ended cannot be stopped again');

  // Cancelling a task's top-level run cancels the task.
  const other = await dispatch('ask me which file to change');
  await until(other.x_wf.task_uid, (x) => !!openGate(x, 'question') && settled(x), 'question');
  assert.equal((await call('POST', `/agent/runs/${other.run_id}/cancel`)).body, 'Run cancelled successfully');
  assert.equal((await detail(other.x_wf.task_uid)).task.stage, 'CANCELLED');
  assert.equal((await call('POST', `/agent/runs/${other.run_id}/cancel`)).status, 400);
});

test('a running turn can be steered with a follow-up and interrupted without ending the run', async () => {
  const run = await dispatch('take your time with this one');
  await poll('turn in progress', async () => (await call('GET', `/agent/runs/${run.run_id}`)).body.state === 'INPROGRESS');
  const steered = await call('POST', `/agent/runs/${run.run_id}/followups`, { message: 'Use the staging database.' });
  assert.deepEqual([steered.status, steered.body.outcome], [200, 'live_session'], 'the message goes to the turn in progress');
  let d = await until(run.x_wf.task_uid, (x) => x.runs[0].state === 'SUCCEEDED', 'steered turn');
  assert.match(d.runs[0].x_wf.result!, /Steered while working: \[human\]\nUse the staging database\./);
  assert.equal(d.runs[0].x_wf.turns, 1, 'it was the same turn');

  const second = await dispatch('take your time again');
  await poll('turn in progress', async () => (await call('GET', `/agent/runs/${second.run_id}`)).body.state === 'INPROGRESS');
  assert.equal((await call('POST', `/agent/runs/${second.run_id}/interrupt`)).status, 202);
  d = await until(second.x_wf.task_uid, (x) => x.runs[0].state === 'SUCCEEDED', 'interrupted turn');
  assert.ok(d.thread.some((m) => m.role === 'system' && m.text.includes('interrupted')));
  assert.ok(!d.notifications.some((n) => n.kind === 'failed' || n.kind === 'blocked'), 'an interrupt is not a failure');
  assert.notEqual(d.task.stage, 'CANCELLED', 'the task goes on');
  const refused = await call('POST', `/agent/runs/${second.run_id}/interrupt`);
  assert.deepEqual([refused.status, refused.body.reason], [409, 'no_live_session'], 'nothing is running to interrupt');
  // The run still takes follow-ups afterwards.
  assert.equal((await call('POST', `/agent/runs/${second.run_id}/followups`, { message: 'Carry on.' })).body.outcome, 'handoff_execution');
  await call('POST', `/factory/${F}/tasks/${second.x_wf.task_uid}/cancel`);
});

test('the API speaks Warp\'s shapes: problem+json errors, cursors, task and run filters', async () => {
  const missing = await call('GET', '/factory/nope');
  assert.equal(missing.status, 404);
  assert.match(missing.type, /application\/problem\+json/);
  assert.deepEqual([missing.body.status, missing.body.title, missing.body.instance], [404, 'Resource not found', '/api/v1/factory/nope']);
  assert.match(missing.body.type, /errors\/resource-not-found$/);
  assert.ok(missing.body.error.includes(missing.body.detail));
  assert.equal((await call('POST', `/factory/${F}/runs`, { prompt: '  ' })).status, 400);
  assert.equal((await call('POST', `/factory/${F}/runs`, { prompt: 'x', ticket_ref: 'no-colon' })).status, 400);
  assert.equal((await call('GET', `/factory/${F}/tasks?stage=NOPE`)).status, 400);

  const factories = (await call('GET', '/factory?search=DEM')).body as W.ListFactoriesResponse;
  assert.deepEqual([factories.factories.length, factories.factories[0].uid, factories.page_info.has_next_page], [1, F, false]);
  const factory = (await call('GET', `/factory/${F}`)).body as W.Factory;
  assert.deepEqual([factory.name, factory.code_forge, factory.repositories[0].repo, factory.credential_strategy, factory.x_wf.definition_source.mode], ['demo', 'GITHUB', 'sandbox', 'EXECUTOR', 'managed']);
  assert.equal((await call('GET', '/factory/demo')).body.uid, F, 'a factory can also be addressed by its name');
  assert.equal(F.length, 22, 'factory UIDs are opaque');

  // Cursor pagination walks every task exactly once, in the requested order.
  const all = (await call('GET', `/factory/${F}/tasks?limit=100`)).body as W.ListFactoryTasksResponse;
  assert.ok(all.tasks.length >= 4 && all.tasks.every((t) => t.outputs === undefined && t.current_run === undefined && t.ticket_id === undefined), 'lists are lean by default');
  const seen: string[] = [];
  for (let cursor: string | undefined, guard = 0; guard < 20; guard++) {
    const page = (await call('GET', `/factory/${F}/tasks?limit=2&sort_by=created_at&sort_order=asc${cursor ? `&cursor=${cursor}` : ''}`)).body as W.ListFactoryTasksResponse;
    seen.push(...page.tasks.map((t) => t.uid));
    assert.ok(page.tasks.length <= 2);
    if (!page.page_info.has_next_page) break;
    cursor = page.page_info.next_cursor;
  }
  assert.deepEqual(seen, [...all.tasks].sort((a, b) => a.created_at.localeCompare(b.created_at)).map((t) => t.uid));
  const first = (await call('GET', `/factory/${F}/tasks?limit=1`)).body.page_info.next_cursor;
  assert.equal((await call('GET', `/factory/${F}/tasks?limit=1&sort_by=updated_at&cursor=${first}`)).status, 400, 'a cursor is only valid for the sort it was issued under');
  const full = (await call('GET', `/factory/${F}/tasks?stage=COMPLETE&full_list=true&include_current_run=true`)).body as W.ListFactoryTasksResponse;
  assert.ok(full.tasks.length >= 1 && full.tasks.every((t) => t.stage === 'COMPLETE' && t.outputs && t.current_run && t.ticket_source));
  assert.equal((await call('GET', `/factory/${F}/tasks?q=HEALTH`)).body.tasks.length, 1, 'q searches titles case-insensitively');

  const blocked = (await call('GET', `/agent/runs?factory_uid=${F}&state=BLOCKED&limit=500`)).body as W.ListRunsResponse;
  assert.ok(blocked.runs.length >= 1 && blocked.runs.every((r) => r.state === 'BLOCKED') && blocked.team_uid && blocked.as_of);
  const kids = (await call('GET', `/agent/runs?ancestor_run_id=${full.tasks[0].run_id}&limit=500`)).body.runs as W.RunItem[];
  assert.ok(kids.length >= 2 && kids.every((r) => r.root_run_id === full.tasks[0].run_id && r.parent_run_id));
  assert.equal((await call('GET', `/agent/runs?source=ORCHESTRATION&limit=1`)).body.page_info.has_next_page, true);
  assert.equal((await call('GET', '/agent/runs?limit=501')).status, 400);
  const batch = (await call('POST', '/agent/runs/batch-get', { run_ids: [full.tasks[0].run_id, 'missing'] })).body;
  assert.ok(batch[0].run.run_id === full.tasks[0].run_id && batch[1].error.status === 404);
  const models = (await call('GET', '/agent/models')).body as W.ListModelsResponse;
  assert.ok(models.default_model_id && models.models.some((m) => m.id === 'claude-opus-5-5'));
  const identities = (await call('GET', `/agent/identities?factory_uid=${F}`)).body.agents as W.AgentResponse[];
  assert.deepEqual(identities.map((a) => a.name).sort(), ['foreman', 'implement', 'review', 'spec', 'triage']);
  assert.equal((await call('GET', `/agent/identities/${identities[0].uid}`)).body.name, identities[0].name);
  const schema = await call('GET', '/factory-files/schemas/v1alpha1/factory.schema.json');
  assert.ok(schema.body.properties.agentDefaults && schema.headers.get('etag'));
  assert.equal((await call('GET', '/factory-files/schemas/v1alpha1/factory.schema.json', undefined, { 'if-none-match': schema.headers.get('etag')! })).status, 304);
});

test('tasks can be renamed, moved between stages, deleted and bound again', async () => {
  const run = await dispatch('ask me how to proceed');
  const id = run.x_wf.task_uid;
  await until(id, (x) => !!openGate(x, 'question') && settled(x), 'question');
  const url = `/factory/${F}/tasks/${id}`;
  const patched = (await call('PATCH', url, { title: 'Renamed', description: 'Why it matters', stage: 'IMPLEMENT' })).body as W.FactoryTask;
  assert.deepEqual([patched.title, patched.description, patched.stage], ['Renamed', 'Why it matters', 'IMPLEMENT'], 'any stage can be written');
  assert.equal((await call('PATCH', url, { description: '' })).body.description, null, 'an empty description clears it');
  assert.equal((await call('PATCH', url, { title: ' ' })).status, 400);
  assert.equal((await call('GET', `/factory/${F}/task-by-conversation?conversation_id=${patched.conversation_id}`)).body.uid, id);
  assert.equal((await call('POST', `/factory/${F}/tasks`, { title: 'Again', conversation_id: patched.conversation_id })).status, 409, 'a conversation has one live task');

  assert.equal((await call('DELETE', url)).status, 204);
  assert.equal((await call('GET', url)).status, 404);
  assert.ok(!(await call('GET', `/factory/${F}/tasks?limit=100`)).body.tasks.some((t: W.FactoryTask) => t.uid === id));
  assert.equal((await call('GET', `/agent/runs/${run.run_id}`)).status, 200, 'deleting a task keeps its runs');
  const bound = await call('POST', `/factory/${F}/tasks`, { title: 'Again', conversation_id: patched.conversation_id, stage: 'SPEC' });
  assert.deepEqual([bound.status, bound.body.title, bound.body.stage, bound.body.run_id], [201, 'Again', 'SPEC', run.run_id]);
  assert.notEqual(bound.body.uid, id);
  assert.equal((await call('GET', `/factory/${F}/task-by-run?run_id=${run.run_id}`)).body.uid, bound.body.uid, 'the runs belong to the new task');
  await call('POST', `/factory/${F}/tasks/${bound.body.uid}/cancel`);
});

test('the inbox lists what is waiting on a person, with per-user read state', async () => {
  const id = (await dispatch('ask me about the inbox')).x_wf.task_uid;
  await until(id, (x) => !!openGate(x, 'question') && settled(x), 'question');
  const mine = (await call('GET', `/factory-inbox?factory_uid=${F}&limit=100`)).body as W.ListFactoryInboxResponse;
  const item = mine.items.find((i) => i.factory_task_uid === id)!;
  assert.deepEqual([item.kind, item.is_read, item.stage, item.recipients.length], ['question', false, 'TRIAGE', 1]);
  assert.ok(mine.items.every((i) => i.x_wf.status === 'OPEN'), 'only unresolved notifications are listed');
  assert.equal((await call('GET', '/factory-inbox?scope=team&limit=100')).body.items.find((i: W.FactoryInboxItem) => i.notification_uid === item.notification_uid).is_read, undefined, 'team scope has no read state');
  const read = (await call('POST', '/factory-inbox/notifications/read', { notification_uids: [item.notification_uid, 'gone'] })).body;
  assert.deepEqual(read.outcomes, [{ notification_uid: item.notification_uid, ok: true }, { notification_uid: 'gone', ok: true }]);
  assert.equal((await call('GET', `/factory-inbox?factory_uid=${F}&limit=100`)).body.items.find((i: W.FactoryInboxItem) => i.notification_uid === item.notification_uid).is_read, true);
  await call('POST', '/factory-inbox/notifications/unread', { notification_uids: [item.notification_uid] });
  assert.equal((await call('GET', `/factory-inbox?factory_uid=${F}&limit=100`)).body.items.find((i: W.FactoryInboxItem) => i.notification_uid === item.notification_uid).is_read, false);
  await resolve(item, { action: 'dismiss' });
  assert.ok(!(await call('GET', '/factory-inbox?limit=100')).body.items.some((i: W.FactoryInboxItem) => i.notification_uid === item.notification_uid));
  assert.deepEqual((await call('POST', '/factory-inbox/notifications/read', { notification_uids: [item.notification_uid] })).body.outcomes[0].ok, false, 'a resolved notification cannot be marked');
  await call('POST', `/factory/${F}/tasks/${id}/cancel`);
});

test('factory roles: the owner is admin, other roles are assignable per factory and team-wide', async () => {
  const me = (await call('GET', '/app/info')).body.user.uid as string;
  const team = (await call('GET', '/app/info')).body.team_uid as string;
  const roles = (await call('GET', `/factory/${F}/factory-roles`)).body as W.FactoryUserRolesResponse;
  assert.deepEqual(roles, { roles: [{ user_uid: me, effective_role: 'ADMIN', assigned_role: null }], can_manage: true });
  const member = await engine.store.users.insert({ id: 'member-1', displayName: 'Member', admin: false, createdAt: new Date().toISOString() });
  assert.equal((await call('GET', `/factory/${F}/factory-roles/${member.id}`)).body.effective_role, 'EDITOR', 'the system default is EDITOR');
  assert.equal((await call('PUT', `/team/${team}/default-factory-role`, { stored_default_role: 'USER' })).body.source, 'TEAM_DEFAULT');
  assert.equal((await call('GET', `/factory/${F}/factory-roles/${member.id}`)).body.effective_role, 'USER');
  assert.equal((await call('PUT', `/factory/${F}/factory-roles/${member.id}`, { role: 'ADMIN' })).status, 400, 'ADMIN cannot be assigned');
  assert.deepEqual((await call('PUT', `/factory/${F}/factory-roles/${member.id}`, { role: 'EDITOR' })).body, { user_uid: member.id, effective_role: 'EDITOR', assigned_role: 'EDITOR', can_manage: true });
  assert.equal((await call('GET', `/team/${team}/factory-roles/${member.id}`)).body.assigned_role, null, 'a factory role is not a team-wide role');
  await call('PATCH', `/team/${team}/factory-roles`, { user_uids: [member.id], role: 'USER' });
  assert.equal((await call('GET', `/team/${team}/factory-roles/${member.id}`)).body.assigned_role, 'USER');
  assert.equal((await call('GET', `/factory/${F}/factory-roles/${member.id}`)).body.effective_role, 'EDITOR', 'the factory role wins over the team-wide one');
  assert.equal((await call('PUT', `/team/${team}/default-factory-role`, { stored_default_role: null })).body.source, 'SYSTEM_DEFAULT');
  assert.equal((await call('GET', '/team/other/factory-roles')).status, 404);
  await engine.store.users.delete(member.id);
});

test('automations start work from matching events and continue work the factory already owns', async () => {
  const event = { provider: 'github', event: 'issue_labeled', ref: 'github:demo/sandbox#7', summary: 'Labeled issue #7', attrs: { repos: 'demo/sandbox', labels: ['factory-ready'], labels_added: ['factory-ready'] } };
  const first = (await call('POST', `/app/factory/${F}/events`, event)).body.fires as W.AutomationFire[];
  assert.equal(first.length, 1);
  assert.equal(first[0].automation, 'factory-ready');
  const d = await until(first[0].task_uid!, (x) => !!openGate(x, 'pr_review') && settled(x), 'handoff');
  assert.deepEqual([d.runs[0].source, d.task.ticket_source, d.task.ticket_id], ['GITHUB_WEBHOOK', 'github', 'demo/sandbox#7']);
  const again = (await call('POST', `/app/factory/${F}/events`, event)).body.fires;
  assert.equal(again[0].task_uid, first[0].task_uid);
  assert.equal(again[0].continued, true);
  assert.deepEqual((await call('POST', `/app/factory/${F}/events`, { ...event, attrs: { ...event.attrs, labels_added: ['bug'] } })).body.fires, []);
});

test('custom webhooks authenticate, filter on payload and deduplicate', async () => {
  const hook = (payload: unknown, headers: Record<string, string>) => call('POST', `/webhooks/${F}/ci`, payload, headers);
  const denied = await hook({ status: 'failed', branch: 'feat' }, { authorization: 'Bearer wrong' });
  assert.equal(denied.status, 401);
  assert.match(denied.type, /problem\+json/);
  const auth = { authorization: 'Bearer hook-secret' };
  const ok = await hook({ status: 'failed', branch: 'feat' }, { ...auth, 'x-ci-run-id': 'run-1' });
  assert.equal(ok.status, 202);
  assert.equal(ok.body.started_runs.length, 1);
  assert.equal((await call('GET', `/agent/runs/${ok.body.started_runs[0]}`)).body.source, 'CUSTOM_WEBHOOK');
  assert.equal((await hook({ status: 'failed', branch: 'feat' }, { ...auth, 'x-ci-run-id': 'run-1' })).body.status, 'deduplicated');
  assert.equal((await hook({ status: 'passed', branch: 'feat' }, auth)).body.started_runs.length, 0, 'payload filter');
  assert.equal((await hook({ status: 'failed', branch: 'main' }, auth)).body.started_runs.length, 0, 'not_in filter');
  assert.equal((await call('POST', '/webhooks/demo/ci', { status: 'passed' }, auth)).status, 202, 'the factory name works in a webhook URL too');
});

test('scheduled automations fire when due and scorers judge finished runs', async () => {
  const def = engine.def(F);
  const audit = def.automations.find((a) => a.name === 'weekly-dependency-audit')!;
  audit.doc.enabled = true;
  await engine.tickSchedules(new Date('2026-11-09T07:59:00Z')); // first sighting only records the schedule
  await engine.tickSchedules(new Date('2026-11-09T08:00:30Z'));
  const fires = (await call('GET', `/app/factory/${F}/automation-fires`)).body.fires;
  assert.ok(fires.some((f: W.AutomationFire) => f.automation === 'weekly-dependency-audit' && f.provider === 'schedule'));
  audit.doc.enabled = false;

  const scorers = (await call('GET', `/factory/${F}/scorers`)).body.scorers as W.ScorerListItem[];
  const testsRun = scorers.find((s) => s.name === 'tests-run')!;
  assert.deepEqual([testsRun.scope_mode, testsRun.agents.map((a) => a.name), testsRun.threshold, testsRun.scorer_kind], ['selected_agents', ['implement'], 1, 'user']);
  const runs = (await call('GET', `/agent/runs?factory_uid=${F}&state=SUCCEEDED&limit=500`)).body.runs as W.RunItem[];
  const impl = runs.find((r) => r.agent_config?.name === 'implement')!;
  const dispatched = await call('POST', `/factory/${F}/runs/${impl.run_id}/scorer_dispatch`, { scorer_uids: [testsRun.scorer_uid] });
  assert.equal(dispatched.status, 202);
  assert.deepEqual([dispatched.body.results[0].status, dispatched.body.results[0].scorer_uid], ['dispatched', testsRun.scorer_uid]);
  const done = await poll('score', async () => ((await call('GET', `/factory/runs/${impl.run_id}/scores`)).body as W.GetRunScoresResponse).scores.find((s) => s.scoring_run_id === dispatched.body.results[0].scoring_run_id && s.attempt_status === 'scored'));
  assert.ok(done.classification && done.x_wf.reason && done.trigger_source === 'manual' && done.scorer_uid === testsRun.scorer_uid);
  assert.equal((done as any).spec, undefined, 'the frozen scorer definition is internal');
  const triage = runs.find((r) => r.agent_config?.name === 'triage')!;
  assert.equal((await call('POST', `/factory/${F}/scorers/${testsRun.scorer_uid}/dispatch`, { run_ids: [triage.run_id] })).status, 400, 'a scorer only judges agents it is configured for');
  const results = (await call('GET', `/factory/${F}/scorers/${testsRun.scorer_uid}/results?include_reasons=true`)).body as W.ListScorerResultsResponse;
  assert.ok(results.results.some((r) => r.run_id === impl.run_id && r.status === 'scored' && r.reason_status === 'available' && r.outcome));
  const sm = (await call('GET', `/factory/${F}/scorers/${testsRun.scorer_uid}/metrics?include_cost=true`)).body as W.ScorerMetricsResponse;
  assert.ok(sm.pass_count + sm.fail_count >= 1 && sm.period_list.length === sm.pass_rate_series.length && sm.group_by_period === 'day');
});

test('metrics are measured per pull request', async () => {
  const m = (await call('GET', `/factory/${F}/metrics?group_by_period=day`)).body as W.FactoryMetricsResponse;
  assert.deepEqual([m.factory_uid, m.group_by_period, m.data.run_count.series!.length], [F, 'day', m.period_list!.length]);
  assert.ok(m.data.run_count.total > 5 && m.data.pr_count.total >= 3 && m.data.merged_pr_count.total >= 1);
  assert.equal(m.data.autonomy_funnel.merged_without_human_code_change, m.data.autonomy_funnel.factory_merged_observed);
  assert.ok(m.data.pr_latency.kickoff_to_merge.median_seconds! >= 0 && m.data.pr_latency.pr_to_first_review.measured_pr_count >= 1);
  assert.equal(m.data.run_count.series!.reduce((a, b) => a + b, 0), m.data.run_count.total);
  assert.equal((await call('GET', `/factory/${F}/metrics`)).body.period_list, undefined, 'series are only returned when asked for');
  assert.equal((await call('GET', `/factory/${F}/metrics?start_date=2026-01-01T00:00:00Z&end_date=2025-01-01T00:00:00Z`)).status, 400);

  const prs = (await call('GET', `/factory/${F}/pull-requests?limit=500`)).body as W.FactoryPullRequestsResponse;
  const merged = prs.data.filter((p) => p.state === 'merged');
  assert.ok(merged.length >= 1 && merged.every((p) => p.merged_at && p.first_human_review_at && p.human_interactions.review_approved === 1 && p.cycle_time.kickoff_to_merge !== null && p.runs.length >= 1));
  assert.ok(prs.data.every((p) => p.provider === 'LOCAL'), 'without a remote, a handed-off branch stands in for a pull request');
  const changed = prs.data.find((p) => p.human_interactions.review_changes_requested === 1);
  assert.ok(changed, 'requested changes count as a review');
  assert.equal((await call('GET', `/factory/${F}/pull-requests?state=merged&limit=500`)).body.data.length, merged.length);

  const perPr = (await call('GET', `/factory/${F}/costs/per-pr`)).body as W.FactoryCostPerPRResponse;
  assert.deepEqual([perPr.data.pr_count, perPr.data.dollars.compute, perPr.data.dollars.platform], [m.data.pr_count.total, 0, 0]);
  const byAgent = (await call('GET', `/factory/${F}/costs/breakdown?group_by=agent`)).body as W.FactoryCostBreakdownResponse;
  assert.equal(byAgent.group_by, 'agent');
  assert.equal((await call('GET', `/factory/${F}/costs/breakdown`)).status, 400, 'group_by is required');
  const byType = (await call('GET', `/factory/${F}/metrics/run-breakdown?group_by=agent_type`)).body as W.FactoryRunBreakdownResponse;
  assert.ok(byType.data.groups.some((g) => g.key === 'FOREMAN') && byType.data.groups.reduce((a, g) => a + g.total, 0) === byType.data.total);
  const bySource = (await call('GET', `/factory/${F}/metrics/run-breakdown?group_by=source`)).body as W.FactoryRunBreakdownResponse;
  assert.deepEqual([bySource.data.root_runs_only, bySource.data.total], [true, bySource.data.root_run_count]);
  assert.ok((await call('GET', `/factory/${F}/costs/per-pr/top?limit=3`)).body.data.length <= 3);
  assert.deepEqual((await call('GET', `/factory/${F}/costs/per-pr/by-size`)).body.data.buckets.map((b: { size: string }) => b.size), ['S', 'M', 'L', 'XL']);
});

test('definition edits are validated, committed, listed in the history and can be rolled back', async () => {
  const bad = await call('PUT', `/app/factory/${F}/files`, { files: [{ path: 'agents/review/agent.md', content: '---\nrunner: missing\n---\nReview.' }] });
  assert.equal(bad.status, 422);
  assert.ok(bad.body.diagnostics.some((x: W.Diagnostic) => /runner "missing"/.test(x.message)));
  assert.ok((await call('GET', `/factory/${F}`)).body.x_wf.valid, 'the active definition is untouched');
  assert.equal((await call('PUT', `/app/factory/${F}/files`, { files: [{ path: '../escape.md', content: 'x' }] })).status, 400);

  const before = (await call('GET', `/app/factory/${F}/history`)).body.commits as W.DefinitionCommit[];
  assert.equal(before.at(-1)!.message, 'Initial definition');
  const file = path.join(tmp, 'factory', 'skills/repository-conventions/SKILL.md');
  const original = fs.readFileSync(file, 'utf8');
  const saved = await call('PUT', `/app/factory/${F}/files`, { files: [{ path: 'skills/repository-conventions/SKILL.md', content: `${original}\nAlways sign commits.\n` }], message: 'Require signed commits' });
  assert.equal(saved.status, 200);
  const after = (await call('GET', `/app/factory/${F}/history`)).body.commits as W.DefinitionCommit[];
  assert.deepEqual([after.length, after[0].message, after[0].files], [before.length + 1, 'Require signed commits', ['skills/repository-conventions/SKILL.md']]);
  assert.equal(saved.body.factory.x_wf.definition_source.head_sha, after[0].sha);
  assert.match((await call('GET', `/app/factory/${F}/history/${after[0].sha}`)).body.diff, /^\+Always sign commits\./m);

  // An edit made with an editor is committed when it is loaded.
  fs.writeFileSync(file, `${original}\nEdited on disk.\n`);
  await call('POST', `/app/factory/${F}/reload`);
  assert.equal((await call('GET', `/app/factory/${F}/history`)).body.commits[0].message, 'Edit definition files');

  const restored = await call('POST', `/app/factory/${F}/history/${before[0].sha}/restore`);
  assert.equal(restored.status, 200);
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'rolling back rewrites the files');
  assert.match((await call('GET', `/app/factory/${F}/history`)).body.commits[0].message, /^Restore the definition as of /);
});

test('agents can be created, changed, renamed and deleted through the API as definition files', async () => {
  const runner = ((await call('GET', `/app/factory/${F}/definition`)).body as W.FactoryDefinitionView).runners[0];
  assert.equal((await call('POST', '/agent/identities', { name: 'Bad Name', prompt: 'x' })).status, 400);
  assert.equal((await call('POST', '/agent/identities', { name: 'docs-writer' })).status, 400, 'an agent needs instructions');
  const made = await call('POST', '/agent/identities', {
    name: 'docs-writer', description: 'Keeps the docs in step with the code.', prompt: 'Update the documentation the change affects.\nNever touch source files.',
    base_model: 'claude-5-5-sonnet-high', default_runner_uid: runner.uid, secrets: [{ name: 'DEMO_CI_WEBHOOK_SECRET' }], mcp_servers: { docs: { url: 'https://docs.example.com/mcp' } },
    x_wf: { factory_uid: F, spawnable_by: ['foreman'] },
  } satisfies W.AgentWriteRequest);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const agent = made.body as W.AgentResponse;
  assert.deepEqual([agent.name, agent.description, agent.base_model, agent.x_wf.resolved_model, agent.x_wf.effort, agent.x_wf.runner, agent.secrets.map((x) => x.name).includes('DEMO_CI_WEBHOOK_SECRET'), agent.mcp_servers!.docs.url, agent.x_wf.file],
    ['docs-writer', 'Keeps the docs in step with the code.', 'claude-5-5-sonnet-high', 'claude-sonnet-5-5', 'high', runner.name, true, 'https://docs.example.com/mcp', 'agents/docs-writer/agent.md']);
  assert.equal((await call('POST', '/agent/identities', { name: 'docs-writer', prompt: 'x', x_wf: { factory_uid: F } })).status, 409);
  const file = () => call('GET', `/app/factory/${F}/files`).then((r) => (r.body.files as W.DefinitionFile[]).find((f) => /^agents\/docs-(writer|author)\/agent\.md$/.test(f.path)));
  assert.match((await file())!.content, /^---\n[\s\S]*model: claude-5-5-sonnet-high[\s\S]*---\nUpdate the documentation the change affects\.\nNever touch source files\.\n$/);
  assert.equal((await call('GET', `/app/factory/${F}/history`)).body.commits[0].message, 'Add agent docs-writer');

  // An update leaves out what it does not change, clears what it sends empty, and can move to another harness.
  const changed = await call('PUT', `/agent/identities/${agent.uid}`, { description: '', secrets: [], harness: { type: 'codex', model_id: 'gpt-5.3-codex', reasoning_level: 'high' } });
  assert.deepEqual([changed.status, changed.body.description, changed.body.harness, changed.body.prompt.startsWith('Update the documentation'), changed.body.mcp_servers.docs.url],
    [200, null, { type: 'codex', model_id: 'gpt-5.3-codex', reasoning_level: 'high' }, true, 'https://docs.example.com/mcp']);
  assert.ok(!/^model:/m.test((await file())!.content), 'a harness replaces the model');
  const renamed = await call('PUT', `/agent/identities/${agent.uid}`, { name: 'docs-author', prompt: 'Write the docs.' });
  assert.deepEqual([renamed.status, renamed.body.name, renamed.body.prompt, (await file())!.path], [200, 'docs-author', 'Write the docs.', 'agents/docs-author/agent.md']);
  assert.equal((await call('GET', `/agent/identities/${agent.uid}`)).status, 404, 'a renamed agent has a new UID');

  const foreman = ((await call('GET', `/agent/identities?factory_uid=${F}`)).body.agents as W.AgentResponse[]).find((a) => a.x_wf.agent_type === 'FOREMAN')!;
  assert.equal((await call('DELETE', `/agent/identities/${foreman.uid}`)).status, 400, 'the main agent stays');
  assert.equal((await call('DELETE', `/agent/identities/${renamed.body.uid}`)).status, 204);
  assert.equal(await file(), undefined);
});

test('Warp\'s standalone endpoints map onto the factory: run an agent, scheduled agents, environments', async () => {
  // Running one agent with a prompt, on another model for this run only.
  const triageUid = ((await call('GET', `/agent/identities?factory_uid=${F}`)).body.agents as W.AgentResponse[]).find((a) => a.name === 'triage')!.uid;
  assert.equal((await call('POST', '/agent/runs', {})).status, 400);
  const started = await call('POST', '/agent/runs', { prompt: 'Where does the retry limit live?', title: 'Find the retry limit', agent_identity_uid: triageUid, config: { model_id: 'claude-5-5-haiku-low' }, metadata: { ticket: 'OPS-7' } } satisfies W.RunAgentRequest);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const res = started.body as W.RunAgentResponse;
  assert.equal(res.task_id, res.run_id);
  const run = await poll('the agent\'s run', async () => { const r = (await call('GET', `/agent/runs/${res.run_id}`)).body as W.RunItem; return r.state === 'SUCCEEDED' && r; });
  assert.deepEqual([run.agent_config?.name, run.title, run.x_wf.model, run.x_wf.effort, run.metadata, run.parent_run_id ?? null], ['triage', 'Find the retry limit', 'claude-haiku-5-5', 'low', { ticket: 'OPS-7' }, null]);
  // A conversation id continues that conversation.
  const more = await call('POST', '/agent/run', { prompt: 'And where is it documented?', conversation_id: run.conversation_id });
  assert.deepEqual([more.status, more.body.run_id], [200, res.run_id]);
  await poll('the follow-up turn', async () => (await engine.store.runs.get(res.run_id))!.turns >= 2);
  await call('POST', `/agent/runs/${res.run_id}/cancel`);

  // A scheduled agent is an automation file with a schedule trigger.
  assert.equal((await call('POST', '/agent/schedules', { name: 'Nightly', cron_schedule: 'every night', prompt: 'x', x_wf: { factory_uid: F } })).status, 400);
  const made = await call('POST', '/agent/schedules', { name: 'Nightly dependency check', cron_schedule: '0 3 * * *', prompt: 'Check for outdated dependencies and report.', agent_uid: triageUid } satisfies W.ScheduledAgentRequest);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const sched = made.body as W.ScheduledAgentItem;
  assert.deepEqual([sched.name, sched.cron_schedule, sched.enabled, sched.agent_uid, sched.x_wf.file, sched.history.last_ran, !!sched.history.next_run],
    ['Nightly dependency check', '0 3 * * *', true, triageUid, 'automations/nightly-dependency-check/automation.md', null, true]);
  const def = (await call('GET', `/app/factory/${F}/definition`)).body as W.FactoryDefinitionView;
  assert.ok(def.automations.some((a) => a.name === 'nightly-dependency-check'), 'it is an automation of the factory');
  const listed = ((await call('GET', '/agent/schedules')).body as W.ListScheduledAgentsResponse).schedules.map((x) => x.name);
  assert.ok(listed.includes('Nightly dependency check') && listed.includes('Weekly dependency audit'), 'schedules written in the definition are listed too');
  const paused = await call('POST', `/agent/schedules/${sched.id}/pause`);
  assert.deepEqual([paused.body.enabled, paused.body.history.next_run, paused.body.prompt], [false, null, 'Check for outdated dependencies and report.']);
  const updated = await call('PUT', `/agent/schedules/${sched.id}`, { name: 'Nightly dependency check', cron_schedule: '30 4 * * 1-5', prompt: 'Check dependencies.', enabled: true });
  assert.deepEqual([updated.status, updated.body.cron_schedule, updated.body.prompt, updated.body.enabled, updated.body.id], [200, '30 4 * * 1-5', 'Check dependencies.', true, sched.id]);
  assert.equal((await call('DELETE', `/agent/schedules/${sched.id}`)).status, 204);
  assert.equal((await call('GET', `/agent/schedules/${sched.id}`)).status, 404);

  // A factory's runners are its environments.
  const envs = ((await call('GET', '/agent/environments?sort_by=name')).body as W.ListEnvironmentsResponse).environments;
  const env = envs.find((x) => x.x_wf.factory_uid === F)!;
  assert.deepEqual([env.uid, env.config.github_repos, env.config.name], [def.runners[0].uid, [{ owner: 'demo', repo: 'sandbox' }], `${def.factory.name} / ${def.runners[0].name}`]);
});

test('`workerHost` sends a run to a named worker pool', async () => {
  const triage = (await call('GET', `/app/factory/${F}/files`)).body.files.find((f: W.DefinitionFile) => f.path === 'agents/triage/agent.md') as W.DefinitionFile;
  assert.equal((await call('PUT', `/app/factory/${F}/files`, { files: [{ path: triage.path, content: triage.content.replace('agentType: TRIAGE', 'agentType: TRIAGE\nworkerHost: gpu-pool') }] })).status, 200);
  const uid = ((await call('GET', `/agent/identities?factory_uid=${F}`)).body.agents as W.AgentResponse[]).find((a) => a.name === 'triage')!.uid;
  const started = (await call('POST', '/agent/runs', { prompt: 'Look at the GPU job.', agent_identity_uid: uid })).body as W.RunAgentResponse;
  // The server's own worker is not in that pool, so the run waits.
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await engine.store.runs.get(started.run_id))!.state, 'QUEUED');
  assert.equal(await engine.claim('cpu-1', { host: 'cpu-pool', os: 'linux' }), undefined);
  // Two workers of the pool connect; one of them takes it.
  const job = await engine.claim('gpu-1', { host: 'gpu-pool', os: 'linux' });
  assert.equal(await engine.claim('gpu-2', { host: 'gpu-pool', os: 'linux' }), undefined);
  assert.deepEqual([job?.kind, job?.kind === 'turn' && job.runId], ['turn', started.run_id]);
  const pools = (await call('GET', '/agent/connected-self-hosted-workers')).body.workers as W.ConnectedSelfHostedWorker[];
  const gpu = pools.find((w) => w.worker_host === 'gpu-pool')!;
  assert.deepEqual([gpu.connection_count, gpu.x_wf.os, pools.some((w) => w.worker_host === 'cpu-pool')], [2, 'linux', true]);
  await engine.finishTurn(started.run_id, { ok: true, result: 'Looked at it.' });
  assert.equal((await engine.store.runs.get(started.run_id))!.state, 'SUCCEEDED');
  await call('PUT', `/app/factory/${F}/files`, { files: [triage] });
});

test('managed secrets are encrypted at rest, reach runs and webhooks, and are redacted from what runs record', async () => {
  const before = (await call('GET', '/app/secrets')).body.secrets as W.SecretView[];
  const hookSecret = before.find((x) => x.name === 'DEMO_CI_WEBHOOK_SECRET')!;
  assert.deepEqual([hookSecret.source, hookSecret.used_by[0].kind], ['environment', 'webhook'], 'names that definitions use are listed even when their value lives in the environment');
  assert.equal((await call('PUT', '/app/secrets/bad-name', { value: 'x' })).status, 400);
  assert.equal((await call('PUT', '/app/secrets/NEW_ONE', {})).status, 400, 'a new secret needs a value');
  const created = await call('PUT', '/app/secrets/DEMO_CI_WEBHOOK_SECRET', { value: 'rotated-webhook-secret', description: 'CI webhook' });
  assert.deepEqual([created.status, created.body.source, created.body.value], [200, 'store', undefined], 'the value is never returned');
  const raw = JSON.stringify(await engine.store.secrets.list());
  assert.ok(!raw.includes('rotated-webhook-secret'), 'the database holds ciphertext');

  // The stored value replaces the one from the environment.
  const hook = (token: string) => call('POST', `/webhooks/${F}/ci`, { status: 'passed', branch: 'feat' }, { authorization: `Bearer ${token}` });
  assert.deepEqual([(await hook('hook-secret')).status, (await hook('rotated-webhook-secret')).status], [401, 202]);
  // Rotating keeps the name and description.
  assert.equal((await call('PUT', '/app/secrets/DEMO_CI_WEBHOOK_SECRET', { value: 'hook-secret' })).body.description, 'CI webhook');
  assert.equal((await hook('hook-secret')).status, 202);
  assert.equal((await call('DELETE', '/app/secrets/DEMO_CI_WEBHOOK_SECRET')).status, 204);
  assert.equal((await call('DELETE', '/app/secrets/DEMO_CI_WEBHOOK_SECRET')).status, 404);
  assert.equal((await hook('hook-secret')).status, 202, 'without a stored secret the environment applies again');

  // Whatever a run was handed is redacted from its transcript and its report.
  const run = await dispatch('ask me about secrets');
  const rec = await poll('run', async () => { const r = await engine.store.runs.get(run.run_id); return r?.state === 'BLOCKED' && r; });
  await engine.appendEvents(rec.id, [{ type: 'assistant', text: `I found the token ${rec.token} in the environment.` }, { type: 'tool_result', tool: { name: 'Bash', output: `FACTORY_RUN_TOKEN=${rec.token}` } }]);
  const events = (await call('GET', `/app/runs/${rec.id}`)).body.events as W.RunEvent[];
  assert.ok(!JSON.stringify(events).includes(rec.token));
  assert.ok(events.some((e) => e.text === 'I found the token [REDACTED:FACTORY_RUN_TOKEN] in the environment.') && events.some((e) => e.tool?.output === 'FACTORY_RUN_TOKEN=[REDACTED:FACTORY_RUN_TOKEN]'));
  await call('POST', `/factory/${F}/tasks/${run.x_wf.task_uid}/cancel`);
});

test('memory is shared by a factory\'s agents and recalled when a related request starts', async () => {
  const any = (await engine.store.runs.list({ factoryUid: F }))[0];
  const wrote = (await callTool(engine, any, 'memory_write', { title: 'Running the tests', text: 'The sandbox repository has no test runner. Verify changes by reading FACTORY_CHANGELOG.md after committing.', tags: ['testing'] })) as { id: string };
  await callTool(engine, any, 'memory_write', { text: 'Deployments go out on Tuesdays; never propose a Friday release.' });
  const found = (await callTool(engine, any, 'memory_search', { query: 'how do I run tests in the sandbox?' })) as { memories: { id: string; title?: string; relevance: number }[] };
  assert.deepEqual([found.memories[0].id, found.memories[0].title], [wrote.id, 'Running the tests'], 'the closest memory comes first');
  assert.equal(((await callTool(engine, any, 'memory_search', { query: 'quantum chromodynamics lattice' })) as { memories: unknown[] }).memories.length, 0);

  // A new run that asks about a related thing starts with it in its instructions.
  const run = await dispatch('ask me before you run the tests for the sandbox change');
  const rec = await poll('run', async () => { const r = await engine.store.runs.get(run.run_id); return r?.state === 'BLOCKED' && r; });
  const fresh = await engine._buildJob({ ...rec, sessionId: undefined });
  assert.match(fresh.systemPrompt, /## Memory[\s\S]*Recalled for this request:\n- \*\*Running the tests\*\* — The sandbox repository has no test runner/);
  assert.ok(!/Recalled for this request/.test((await engine._buildJob(rec)).systemPrompt), 'a conversation that is already under way is not briefed again');
  await call('POST', `/factory/${F}/tasks/${run.x_wf.task_uid}/cancel`);

  // People can read, search, add and remove memories; a team store can be attached read-only.
  const listed = (await call('GET', `/app/factory/${F}/memory`)).body as { stores: W.MemoryStoreView[]; memories: W.MemoryView[] };
  assert.deepEqual([listed.stores.length, listed.stores[0].automatic, listed.memories.length, listed.memories.find((m) => m.id === wrote.id)!.agent], [1, true, 2, any.agentName]);
  assert.equal((await call('GET', `/app/factory/${F}/memory?q=friday%20release`)).body.memories[0].text.startsWith('Deployments go out'), true);
  const team = (await call('POST', '/app/memory-stores', { name: 'Engineering handbook' })).body;
  assert.equal((await call('PUT', `/app/factory/${F}/memory-stores/${team.uid}`, { access: 'read_only' })).status, 400, 'an attached store needs instructions');
  assert.equal((await call('PUT', `/app/factory/${F}/memory-stores/${team.uid}`, { access: 'read_only', instructions: 'Company-wide conventions. Read before proposing a new dependency.' })).body.stores.length, 2);
  assert.equal((await call('POST', `/app/factory/${F}/memory`, { text: 'x', store_uid: team.uid })).status, 403, 'a read-only store cannot be written through this factory');
  const mine = await call('POST', `/app/factory/${F}/memory`, { text: 'Prefer small pull requests.' });
  assert.equal(mine.status, 201);
  assert.equal((await call('DELETE', `/app/factory/${F}/memory/${mine.body.id}`)).status, 204);
  assert.equal((await call('GET', `/app/factory/${F}/memory`)).body.memories.length, 2);
  await call('DELETE', `/app/factory/${F}/memory-stores/${team.uid}`);
});

test('a model router picks a run\'s model from its request', async () => {
  const router = 'name: By task\ntype: prompt\ndefault: claude-5-5-sonnet-high\nrouting:\n  - description: Routine documentation changes\n    model: claude-5-5-haiku-low\n  - description: Complex implementation or debugging\n    model: claude-5-5-opus-high\n';
  const triage = (await call('GET', `/app/factory/${F}/files`)).body.files.find((f: W.DefinitionFile) => f.path === 'agents/triage/agent.md') as W.DefinitionFile;
  const nested = await call('PUT', `/app/factory/${F}/files`, { files: [{ path: 'routers/by-task.yaml', content: router }, { path: 'routers/outer.yaml', content: 'type: complexity\ndefault: by-task\n' }] });
  assert.equal(nested.status, 422, 'a router cannot target another router');
  const saved = await call('PUT', `/app/factory/${F}/files`, { files: [{ path: 'routers/by-task.yaml', content: router }, { path: triage.path, content: triage.content.replace('agentType: TRIAGE', 'agentType: TRIAGE\nmodel: by-task') }] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.routers.map((r: W.RouterView) => [r.name, r.display_name, r.type, r.default, r.routes.length]), [['by-task', 'By task', 'prompt', 'claude-5-5-sonnet-high', 2]]);

  const routedRun = async (prompt: string) => {
    const { x_wf } = await dispatch(prompt);
    const d = await until(x_wf.task_uid, (x) => x.runs.some((r) => r.agent_config?.name === 'triage' && r.state === 'SUCCEEDED'), 'triage');
    const rec = (await engine.store.runs.get(d.runs.find((r) => r.agent_config?.name === 'triage')!.run_id))!;
    const said = (await engine.store.listEvents(rec.id)).filter((e) => e.type === 'system').map((e) => e.text).join('\n');
    await call('POST', `/factory/${F}/tasks/${x_wf.task_uid}/cancel`);
    return { model: rec.model, effort: rec.effort, router: rec.router, said };
  };
  const docs = await routedRun('Routine documentation changes for the changelog');
  assert.deepEqual([docs.model, docs.effort, docs.router], ['claude-haiku-5-5', 'low', undefined]);
  assert.match(docs.said, /Model router "by-task" chose claude-haiku-5-5 \(route_1\)/);
  const other = await routedRun('Rename the widget');
  assert.deepEqual([other.model, other.effort], ['claude-sonnet-5-5', 'high'], 'nothing matched: the router\'s default');
  assert.match(other.said, /chose claude-sonnet-5-5 \(its default\)/);

  await call('PUT', `/app/factory/${F}/files`, { files: [triage], deleted: ['routers/by-task.yaml'] });
});

test('a monthly budget stops new work when it is used up', async () => {
  const me = (await call('GET', '/app/info')).body.user.uid as string;
  const start = (await call('GET', '/app/budgets')).body as W.BudgetStatus;
  assert.deepEqual([start.team.limit_usd, start.users.find((u) => u.uid === me)!.limit_usd], [null, null]);
  assert.equal((await call('PUT', '/app/budgets', { team_monthly_usd: -1 })).status, 400);
  // Scripted agents cost nothing, so a budget of zero is the one that is already used up.
  assert.equal((await call('PUT', '/app/budgets', { team_monthly_usd: 0 })).body.team.limit_usd, 0);
  const refused = await call('POST', `/factory/${F}/runs`, { prompt: 'one more thing' });
  assert.equal(refused.status, 403);
  assert.match(refused.body.type, /errors\/budget-exceeded$/);
  assert.match(refused.body.detail, /team's budget of \$0\.00 for this month is used up/);
  await call('PUT', '/app/budgets', { team_monthly_usd: null, users: { [me]: 0 } });
  assert.match((await call('POST', `/factory/${F}/runs`, { prompt: 'one more thing' })).body.detail, /your budget/);
  await call('PUT', '/app/budgets', { users: { [me]: null } });
  const ok = await dispatch('ask me, the budget is back');
  await call('POST', `/factory/${F}/tasks/${ok.x_wf.task_uid}/cancel`);
});

test('the MCP endpoint scopes tools to the run and rejects unknown tokens when an API key is set', async () => {
  const rpc = async (token: string | undefined, method: string, params?: unknown) =>
    (await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params }, token ? { authorization: `Bearer ${token}` } : {})).body;
  const runs = await engine.store.runs.list({ factoryUid: F });
  const names = async (agent: string) => (await rpc(runs.find((r) => r.agentName === agent)!.token, 'tools/list')).result.tools.map((t: any) => t.name);
  assert.ok((await names('foreman')).includes('run_agents') && (await names('foreman')).includes('handoff') && (await names('foreman')).includes('complete_task'));
  assert.deepEqual((await names('triage')).sort(), ['get_run', 'get_task', 'get_work_item', 'memory_search', 'memory_write', 'report_artifact', 'report_pr'], 'child runs get read, report and memory tools, with the old alias');
  const denied = await rpc(runs.find((r) => r.agentName === 'triage')!.token, 'tools/call', { name: 'handoff', arguments: { summary: 'x' } });
  assert.equal(denied.result.isError, true);
  assert.equal((await rpc(undefined, 'initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'factory');
});

test('Factory MCP: an outside agent sends work in, continues a task locally and hands it back', async () => {
  const tool = async (name: string, args: unknown = {}) => {
    const res = (await call('POST', '/mcp/factory', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).body.result;
    return { error: !!res.isError, data: res.isError ? res.content[0].text : JSON.parse(res.content[0].text) };
  };
  const listed = (await call('POST', '/mcp/factory', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result.tools.map((t: { name: string }) => t.name);
  assert.deepEqual(listed, [
    'list_factories', 'get_factory_file_schema', 'validate_factory_files', 'list_teams', 'create_team', 'join_team', 'get_team_funding_status', 'list_forge_repositories',
    'list_tracker_scopes', 'start_connection', 'get_connection_status', 'create_factory', 'list_tasks', 'search_task', 'get_task', 'message_foreman', 'get_conversation',
    'send_task', 'list_notification_routes', 'complete_task',
  ], 'the tools of Warp\'s Factory MCP, in its order');
  assert.equal((await tool('list_factories', { search: 'demo' })).data[0].uid, F);

  const sent = (await tool('send_task', { factory: 'demo', title: 'Config rename', note: 'ask me before renaming the config module' })).data;
  assert.ok(sent.task.uid && sent.run_id && sent.task.url.endsWith(`/tasks/${sent.task.uid}`));
  await until(sent.task.uid, (x) => !!openGate(x, 'question') && settled(x), 'question');
  assert.equal((await call('GET', `/agent/runs/${sent.run_id}`)).body.source, 'MCP');
  assert.ok((await tool('list_tasks', { factory: F, stage: ['TRIAGE'] })).data.tasks.some((t: W.FactoryTask) => t.uid === sent.task.uid));
  assert.equal((await tool('search_task', { query: 'config rename' })).data.tasks[0].uid, sent.task.uid);

  // The task is found from a run URL or its branch name, and comes with local setup guidance.
  const got = (await tool('get_task', { task: `http://anywhere/runs/${sent.run_id}`, start_working: true })).data;
  assert.equal(got.task.uid, sent.task.uid);
  assert.deepEqual([got.runs[0].agent, got.runs[0].state, got.waiting_on_a_person[0].kind], ['foreman', 'BLOCKED', 'question']);
  const setup = got.local_setup.repositories[0];
  assert.equal(setup.repository, 'demo/sandbox');
  assert.match(setup.commands.join('\n'), /git worktree add -b local\//);
  assert.equal((await tool('get_task', { task: setup.branch })).data.task.uid, sent.task.uid);
  assert.equal((await tool('get_task', { task: sent.task.uid })).data.local_setup, undefined);
  assert.ok((await tool('get_task', { task: 'no-such-thing' })).error);

  assert.equal((await tool('message_foreman', { task: sent.task.uid, message: 'I am picking this up locally.' })).data.delivered, true);
  const back = (await tool('send_task', { task_id: sent.task.uid, note: 'Renamed the module; tests pass.', branch: 'local/rename', pull_request_url: 'https://github.com/demo/sandbox/pull/12' })).data;
  assert.equal(back.handed_back, true);
  const d = await detail(sent.task.uid);
  assert.ok(d.artifacts.some((a) => a.artifact_type === 'PULL_REQUEST' && a.data.url.endsWith('/pull/12')), 'the handed-back pull request is an output of the task');
  assert.ok((await tool('get_conversation', { task: sent.task.uid })).data.messages.some((m: W.ThreadMessage) => m.text.includes('handed back')));
  assert.equal((await tool('complete_task', { task: sent.task.uid })).data.task.stage, 'COMPLETE');
  await call('POST', `/agent/runs/${sent.run_id}/cancel`);

  const catalog = (await tool('get_factory_file_schema')).data;
  assert.ok(catalog.documents.some((x: { name: string }) => x.name === 'agent.schema.json'));
  assert.ok((await tool('get_factory_file_schema', { document: 'scorer.schema.json' })).data.properties.passingScore);
  const invalid = (await tool('validate_factory_files', { files: [{ path: 'factory.yaml', content: 'schemaVersion: v1alpha1\nname: x\n' }] })).data;
  assert.deepEqual([invalid.valid, invalid.diagnostics.length > 0], [false, true]);
  assert.equal((await tool('validate_factory_files', { files: engine.listFiles(F) })).data.valid, true);
  assert.deepEqual((await tool('list_notification_routes', { factory: F })).data.routes.map((r: { id: string }) => r.id), ['inbox']);
  assert.equal((await tool('get_connection_status', { provider: 'slack' })).data.status, 'not_available');

  const created = (await tool('create_factory', { name: 'Billing', repositories: ['demo/sandbox'], agents: ['implement'] })).data;
  assert.ok(created.factory.uid && created.factory.name === 'Billing' && created.factory.x_wf.valid);
  assert.deepEqual(((await call('GET', `/agent/identities?factory_uid=${created.factory.uid}`)).body.agents as W.AgentResponse[]).map((x) => x.name).sort(), ['foreman', 'implement']);
  assert.ok(engine.created.some((x) => x.path === created.definition_directory), 'the new factory is loaded again on the next start');
  assert.ok((await tool('create_factory', { name: 'billing' })).error, 'factory names are unique');
});

test('scorers can be created, edited and deleted through the API as definition files', async () => {
  const agentUid = async (name: string) => ((await call('GET', `/agent/identities?factory_uid=${F}`)).body.agents as W.AgentResponse[]).find((a) => a.name === name)!.uid;
  const body: W.CreateScorerRequest = {
    name: 'Report quality', scope_mode: 'selected_agents', agent_uids: [await agentUid('review')], scoring_prompt: 'Is the review report specific?',
    allowed_classifications: [{ value: 'specific', score: 1 }, { value: 'vague', score: 0 }], threshold: 1, sampling_rate: 0,
  };
  const created = await call('POST', `/factory/${F}/scorers`, body);
  assert.equal(created.status, 201);
  const scorer = created.body as W.ScorerResponse;
  assert.deepEqual([scorer.x_wf.file, scorer.scope_mode, scorer.sampling_rate, scorer.self_improvement_enabled, scorer.model_id, scorer.agent_uids], ['scorers/report-quality/scorer.md', 'selected_agents', 0, false, '', body.agent_uids]);
  assert.match(scorer.scorer_uid, /^[0-9a-f-]{36}$/);
  assert.ok(fs.existsSync(path.join(tmp, 'factory', scorer.x_wf.file)));
  const patched = await call('PATCH', `/factory/${F}/scorers/${scorer.scorer_uid}`, { self_improvement_enabled: true, sampling_rate: 50 });
  assert.deepEqual([patched.body.self_improvement_enabled, patched.body.sampling_rate, patched.body.scorer_uid], [true, 50, scorer.scorer_uid]);
  assert.equal((await call('POST', `/factory/${F}/scorers`, { ...body, scope_mode: 'task', agent_uids: undefined })).status, 409);
  // `all_agents` has no form in a definition file: it is written as every agent the factory has now.
  const everywhere = await call('POST', `/factory/${F}/scorers`, { ...body, name: 'Everywhere', scope_mode: 'all_agents', agent_uids: undefined });
  assert.deepEqual([everywhere.status, everywhere.body.scope_mode, everywhere.body.agent_uids.length], [201, 'selected_agents', 5]);
  assert.equal((await call('DELETE', `/factory/${F}/scorers/${everywhere.body.scorer_uid}`)).status, 204);
  assert.equal((await call('POST', `/factory/${F}/scorers`, { ...body, name: 'Staged', scope_mode: 'selected_stages', agent_uids: undefined, stages: ['build'] })).status, 400, 'stages belong to blueprint factories');
  assert.equal((await call('POST', `/factory/${F}/scorers`, { ...body, name: 'Bad', agent_uids: ['ghost'] })).status, 404);
  const invalid = await call('POST', `/factory/${F}/scorers`, { ...body, name: 'Bad', allowed_classifications: [{ value: 'a', score: 1 }, { value: 'b', score: 1 }] });
  assert.equal(invalid.status, 422);
  assert.ok(invalid.body.diagnostics.length);
  assert.ok((await call('GET', `/app/factory/${F}/history`)).body.commits.some((x: W.DefinitionCommit) => x.message === 'Update scorer "Report quality"'));
  assert.equal((await call('DELETE', `/factory/${F}/scorers/${scorer.scorer_uid}`)).status, 204);
  assert.ok(!(await call('GET', `/factory/${F}/scorers`)).body.scorers.some((s: W.ScorerListItem) => s.name === 'Report quality'));
});

test('a benchmark runs every task under each configuration and compares the results', async () => {
  const agentUid = ((await call('GET', `/agent/identities?factory_uid=${F}`)).body.agents as W.AgentResponse[]).find((a) => a.name === 'implement')!.uid;
  const suite = (await call('POST', `/factory/${F}/benchmarks`, { name: 'Implement changes', agent_uid: agentUid, factory_agent_type: 'IMPLEMENT' })).body as W.BenchmarkSuiteDetail;
  assert.deepEqual([suite.uid, suite.agent_uid, suite.scope_mode, suite.factory_agent_type], ['implement-changes', agentUid, 'agent', 'IMPLEMENT']);
  const B = `/factory/${F}/benchmarks/implement-changes`;
  assert.equal((await call('POST', `${B}/runs`, { repetition_count: 1 })).status, 400, 'a suite without tasks cannot launch');
  const task = { title: 'Add a changelog entry', prompt: 'Add an entry to the changelog for the retry fix.', success_criteria: 'FACTORY_CHANGELOG.md gains exactly one new line.' };
  const withTask = await call('POST', `${B}/tasks`, task);
  assert.equal(withTask.status, 201);
  assert.equal(withTask.body.x_wf.slug, 'add-a-changelog-entry');
  assert.equal((await call('POST', `${B}/tasks`, task)).body.uid, withTask.body.uid, 'adding the same task twice is a no-op');
  assert.equal((await call('GET', B)).body.tasks.length, 1);
  assert.equal((await call('POST', `${B}/tasks`, { ...task, prompt: 'different' })).status, 409);
  await call('POST', `${B}/tasks`, { title: 'Stops for a question', prompt: 'Rename the module.', success_criteria: 'The module is renamed.' });
  assert.equal((await call('PATCH', `${B}/tasks/${withTask.body.uid}`, { tags: ['docs'] })).body.tags[0], 'docs');
  assert.equal((await call('POST', `${B}/runs`, { repetition_count: 1 })).status, 400, 'no configurations to compare');

  const launched = await call('POST', `${B}/runs`, {
    display_name: 'haiku vs opus', repetition_count: 2, tasks: [withTask.body.uid],
    configurations: [{ display_name: 'Opus', model: 'claude-opus-5-5' }, { display_name: 'Haiku', harness: 'mock', model: 'claude-haiku-5-5' }],
  } satisfies W.LaunchBenchmarkRunRequest);
  assert.equal(launched.status, 201);
  assert.equal(launched.body.state, 'pending');
  const url = `${B}/runs/${launched.body.uid}`;
  const run = await poll('benchmark completion', async () => {
    const d = (await call('GET', `${url}?include=details&include=summary_results`)).body as W.BenchmarkRun;
    return d.state === 'completed' && d;
  });
  assert.deepEqual([run.execution.planned_total, run.execution.succeeded, run.scoring.scored, run.scoring.total, run.agent_name, run.display_name], [4, 4, 8, 8, 'implement', 'haiku vs opus']);
  assert.deepEqual(run.details!.scorers.map((x) => x.name), ['Correctness', 'tests-run'], 'all applicable scorers run when none are selected');
  assert.deepEqual([run.details!.configurations.map((c) => c.display_name), run.details!.task_uids, run.details!.tags], [['Opus', 'Haiku'], [withTask.body.uid], [{ tag: 'docs', task_uids: [withTask.body.uid] }]]);
  assert.deepEqual([run.summary_results!.provisional, run.summary_results!.task_count, run.summary_results!.scorer_count], [false, 1, 2]);

  const trials = (await call('GET', `${url}/trials?include=results&include=details`)).body as W.BenchmarkTrialList;
  assert.equal(trials.data.length, 4);
  for (const t of trials.data) {
    assert.equal(t.state, 'succeeded');
    assert.deepEqual(t.scoring.map((x) => x.state), ['scored', 'scored']);
    assert.ok(t.x_wf.diff!.includes('FACTORY_CHANGELOG.md'), 'the judge is shown what the trial changed');
    assert.ok(t.results!.scoring.every((x) => x.outcome && x.label) && t.details!.attempts[0].agent_run_id === t.current_agent_run_id);
  }
  const configName = new Map(run.details!.configurations.map((c) => [c.uid, c.display_name]));
  const models = Object.fromEntries(await Promise.all(trials.data.map(async (t) => [configName.get(t.configuration_uid), (await call('GET', `/agent/runs/${t.current_agent_run_id}`)).body.x_wf.model])));
  assert.deepEqual(models, { Opus: 'claude-opus-5-5', Haiku: 'claude-haiku-5-5' }, 'each configuration runs on its pinned model');
  assert.equal((await call('GET', `${url}/trials?agent_run_id=${trials.data[0].current_agent_run_id}`)).body.data[0].matched_attempt_number, 1);
  assert.equal((await call('GET', `${url}/trials?configuration_uid=${run.details!.configurations[0].uid}&limit=1`)).body.page_info.has_next_page, true);
  assert.equal((await call('GET', `${url}/trials/${trials.data[0].uid}`)).body.uid, trials.data[0].uid);

  const bare = (await call('GET', `${url}/results`)).body as W.BenchmarkResults;
  assert.equal(bare.configuration_metrics, undefined, 'metric arrays are opt-in');
  const results = (await call('GET', `${url}/results?include=configuration_metrics&include=scorer_configuration_metrics&include=task_scorer_configuration_metrics`)).body as W.BenchmarkResults;
  assert.equal(results.configuration_metrics!.length, 2);
  for (const c of results.configuration_metrics!) {
    assert.equal(c.execution.succeeded, 2);
    assert.ok(c.overall_mean !== null && c.overall_mean >= 0 && c.overall_mean <= 1);
  }
  assert.ok(results.scorer_configuration_metrics!.every((x) => x.scored === 2 && x.comparable));
  assert.equal(results.task_scorer_configuration_metrics!.length, 4, 'one cell per task, configuration and scorer');

  // Trials are not production work, and their workspaces and branches are removed afterwards.
  const trialTask = trials.data[0].x_wf.factory_task_uid;
  assert.ok(!(await call('GET', `/factory/${F}/tasks?limit=100`)).body.tasks.some((w: W.FactoryTask) => w.uid === trialTask));
  assert.equal((await call('GET', `/agent/runs/${trials.data[0].current_agent_run_id}`)).body.source, 'BENCHMARK_TRIAL');
  await poll('trial cleanup', async () => !fs.existsSync(path.join(tmp, 'data', 'workspaces', trialTask)));
  const branches = execFileSync('git', ['branch', '--list', `factory/${trialTask.replace(/_/g, '-')}`], { cwd: path.join(tmp, 'repo') }).toString();
  assert.equal(branches.trim(), '');

  const list = ((await call('GET', `/factory/${F}/benchmarks`)).body as W.ListBenchmarkSuitesResponse).data.find((x) => x.uid === 'implement-changes')!;
  assert.equal(list.x_wf.last_run!.uid, launched.body.uid);
  assert.equal((await call('GET', `${B}/runs`)).body.data[0].uid, launched.body.uid);
});

test('a failed trial is tried again, judges can work as agents and see the reference pull request, and a finished run is summarised', async () => {
  const REF = 'https://github.com/demo/sandbox/pull/7';
  const saved = await call('PUT', `/app/factory/${F}/files`, { files: [
    { path: 'benchmarks/retries/suite.yaml', content: 'name: Retries\nagent: implement\nconfigurations:\n  - name: Haiku\n    agents:\n      - agent: implement\n        model: claude-haiku-5-5\ntasks:\n  - flaky-entry\n' },
    { path: 'benchmarks/retries/tasks/flaky-entry.yaml', content: `title: Flaky entry\nprompt: This one is flaky. Add an entry to the changelog for the cache fix.\nsuccessCriteria: FACTORY_CHANGELOG.md gains one new line.\nreferencePr: ${REF}\n` },
    // A scorer that declares secrets (or MCP servers) judges as an agent with tools.
    { path: 'scorers/checks-ci/scorer.md', content: '---\nname: checks-ci\nagents:\n  - implement\nlabels:\n  - value: verified\n    score: 1\n  - value: unverified\n    score: 0\npassingScore: 1\nsamplingRate: 0\nmodel: claude-haiku-5-5\nsecrets:\n  - DEMO_CI_WEBHOOK_SECRET\n---\nCheck the change against CI before deciding.\n' },
  ] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const B = `/factory/${F}/benchmarks/retries`;
  const launched = await call('POST', `${B}/runs`, { repetition_count: 1 });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const url = `${B}/runs/${launched.body.uid}`;
  await poll('benchmark completion', async () => (await call('GET', url)).body.state === 'completed');

  // The first attempt failed and the trial was run again from the start.
  const [trial] = ((await call('GET', `${url}/trials?include=results&include=details`)).body as W.BenchmarkTrialList).data;
  assert.deepEqual([trial.state, trial.attempt_count, trial.details!.attempts.map((a) => [a.attempt_number, a.state])], ['succeeded', 2, [[1, 'FAILED'], [2, 'SUCCEEDED']]]);
  assert.notEqual(trial.details!.attempts[0].agent_run_id, trial.current_agent_run_id);
  const metrics = ((await call('GET', `${url}/results?include=configuration_metrics`)).body as W.BenchmarkResults).configuration_metrics![0];
  assert.deepEqual([metrics.retried_trial_count, metrics.retry_count, metrics.execution.succeeded], [1, 1, 1]);

  // Every scorer was shown the reference pull request; the agent doing the trial was not.
  const scores = await engine.store.scores.list({ trialId: trial.uid });
  assert.deepEqual(scores.map((x) => x.scorer).sort(), ['Correctness', 'checks-ci', 'tests-run']);
  for (const x of scores) assert.ok(x.spec.rubric.includes(`### Reference pull request\n${REF}`), x.scorer);
  const attempt = (await engine.store.runs.get(trial.current_agent_run_id!))!;
  assert.ok(!attempt.prompt.includes(REF) && !(await engine._buildJob({ ...attempt, sessionId: undefined })).systemPrompt.includes(REF));

  // The scorer with secrets judged as an agent: it used its tools, and its access ended with its verdict.
  const agentic = scores.find((x) => x.scorer === 'checks-ci')!;
  assert.deepEqual([agentic.state, agentic.toolCalls, agentic.reasoning], ['DONE', 1, 'Mock agent judge: read the run with its tools, then chose a label.'], agentic.error ?? '');
  assert.equal(scores.find((x) => x.scorer === 'tests-run')!.toolCalls, undefined, 'a plain scorer is a single model call');
  assert.deepEqual(await engine.store.listKv('judge:'), {});

  // A finished run gets a written summary.
  const summary = await poll('the written summary', async () => {
    const n = ((await call('GET', `${url}?include=summary_results`)).body as W.BenchmarkRun).summary_results!.narrative;
    return n.availability === 'available' && n;
  });
  assert.match(summary.text!, /Mock judge/);
  await call('PUT', `/app/factory/${F}/files`, { deleted: ['benchmarks/retries/suite.yaml', 'benchmarks/retries/tasks/flaky-entry.yaml', 'scorers/checks-ci/scorer.md'] });
});

test('a benchmark run can be cancelled, keeping what finished', async () => {
  const created = (await call('POST', `/factory/${F}/benchmarks`, { name: 'Whole task', uid: 'whole-task', scope_mode: 'task' })).body as W.BenchmarkSuiteDetail;
  assert.equal(created.x_wf.agent_name, 'foreman', 'task scope enters through the foreman');
  const B = `/factory/${F}/benchmarks/whole-task`;
  await call('POST', `${B}/tasks`, { title: 'Needs an answer', prompt: 'ask me which module to rename', success_criteria: 'The module is renamed.' });
  const launched = (await call('POST', `${B}/runs`, { repetition_count: 1, configurations: [{ display_name: 'Current settings' }] })).body;
  // The foreman asks a question nobody answers: the trial is blocked, and is still scored.
  await poll('blocked trial', async () => (await call('GET', `${B}/runs/${launched.uid}`)).body.state === 'completed');
  const blocked = (await call('GET', `${B}/runs/${launched.uid}/trials`)).body.data[0] as W.BenchmarkTrial;
  assert.deepEqual([blocked.state, blocked.x_wf.blocked, blocked.scoring[0].state], ['succeeded', true, 'scored']);
  assert.equal((await call('GET', '/app/home')).body.rows.filter((r: W.HomeRow) => r.task.uid === blocked.x_wf.factory_task_uid).length, 0, 'trial questions never reach Home');
  assert.ok(!(await call('GET', '/factory-inbox?limit=100')).body.items.some((i: W.FactoryInboxItem) => i.factory_task_uid === blocked.x_wf.factory_task_uid));

  const second = (await call('POST', `${B}/runs`, { repetition_count: 3, configurations: [{ display_name: 'Current settings' }] })).body;
  const cancelled = (await call('POST', `${B}/runs/${second.uid}/cancel`)).body as W.BenchmarkRun;
  assert.equal(cancelled.state, 'cancelled');
  assert.ok((await call('GET', `${B}/runs/${second.uid}/results`)).body.incomplete_reason);
  assert.ok((await call('GET', `${B}/runs/${second.uid}/trials`)).body.data.every((t: W.BenchmarkTrial) => ['cancelled', 'succeeded'].includes(t.state)));
  assert.equal((await call('DELETE', B)).status, 204);
  assert.equal((await call('GET', `${B}/runs`)).body.data.length, 2, 'runs stay readable after their suite is deleted');
});

test('self-improvement turns scorer failures into a definition branch that is merged only when approved', async () => {
  assert.deepEqual((await call('POST', `/app/factory/${F}/self-improvement/run`)).body.started, [], 'no scorer feeds self-improvement yet');
  const testsRun = ((await call('GET', `/factory/${F}/scorers`)).body.scorers as W.ScorerListItem[]).find((s) => s.name === 'tests-run')!;
  await call('PATCH', `/factory/${F}/scorers/${testsRun.scorer_uid}`, { self_improvement_enabled: true });

  // Two implement runs that the scorer marked as failing.
  const impl = (await engine.store.runs.list({ factoryUid: F })).filter((r) => r.agentName === 'implement' && r.state === 'SUCCEEDED' && r.source.kind !== 'benchmark').slice(0, 2);
  const def = engine.def(F);
  for (const run of impl) {
    const score = await engine.improve.queueScore(run, engine.improve.spec(def, def.scorers.find((s) => s.name === 'tests-run')!, 'implement'), { trigger: 'manual' });
    await engine.store.scores.update(score.id, { state: 'DONE', label: 'tests_skipped', score: 0, passed: false, reasoning: 'No check command appears in the transcript.' });
  }
  const status = (await call('GET', `/app/factory/${F}/self-improvement`)).body as W.SelfImprovementStatus;
  assert.deepEqual(status.enabled_scorers, ['tests-run']);
  const row = status.agents.find((a) => a.agent === 'implement')!;
  assert.ok(row.unreviewed_failures >= 2 && row.unreviewed_failures < status.threshold && !row.due, 'a few failures are below the scheduled threshold');
  assert.deepEqual(await engine.improve.start(F, 'scheduled'), []);

  const started = (await call('POST', `/app/factory/${F}/self-improvement/run`)).body.started;
  assert.equal(started.length, 1);
  const d = await until(started[0].task_uid, (x) => !!openGate(x, 'definition_review') && settled(x), 'definition review');
  assert.deepEqual([d.runs[0].agent_config?.name, d.runs[0].source], ['self-improvement', 'SELF_IMPROVEMENT']);
  const review = openGate(d, 'definition_review')!;
  const change = review.x_wf.definition_change!;
  assert.equal(review.kind, 'spec_review', 'a definition change is reviewed as a spec review of its branch');
  assert.deepEqual(change.files, [{ path: 'agents/implement/agent.md', status: 'modified' }]);
  assert.match(change.diff, /^\+- Run the repository's checks before reporting/m);
  assert.match(review.description!, /Regressions addressed/);
  assert.match(change.branch, /^factory\//);
  const file = path.join(tmp, 'factory', 'agents/implement/agent.md');
  assert.ok(!fs.readFileSync(file, 'utf8').includes('Lessons from scored runs'), 'nothing is applied before approval');
  assert.equal((await call('GET', `/app/factory/${F}/self-improvement`)).body.agents.length, 0, 'the failures are now under review');

  // The branch is tracked, and a run can be dispatched against it before it merges.
  const tracked = (await call('GET', `/factory/${F}/branches/${change.branch_uid}`)).body as W.FactoryBranchStatus;
  assert.deepEqual([tracked.branch, tracked.state, tracked.current_head_sha, tracked.last_success_sha], [change.branch, 'FRESH', change.head_sha, change.head_sha]);
  assert.equal((await call('GET', `/factory/${F}/branches/unknown`)).status, 404);
  const onBranch = await dispatch('ask me whether the new lessons read well', { branch: change.branch });
  assert.deepEqual(onBranch.config_source, { branch: change.branch, branch_uid: change.branch_uid, source_generation: tracked.source_generation });
  const branchRun = await poll('run on the branch', async () => {
    const r = await engine.store.runs.get(onBranch.run_id);
    return r?.state === 'BLOCKED' && r;
  });
  assert.ok(engine.defFor(branchRun).agents.find((a) => a.name === 'implement')!.instructions.includes('Lessons from scored runs'), 'the run sees the branch\'s definition');
  assert.ok(!engine.def(F).agents.find((a) => a.name === 'implement')!.instructions.includes('Lessons from scored runs'), 'production does not');
  assert.equal((await call('DELETE', `/factory/${F}/branches/${change.branch_uid}`)).status, 204, 'a blocked run does not hold the branch');
  assert.equal((await call('GET', `/factory/${F}/branches/${change.branch_uid}`)).body.state, 'DELETED');
  assert.equal((await call('POST', `/factory/${F}/runs`, { prompt: 'x', branch: 'no-such-branch' })).status, 400);
  await call('POST', `/factory/${F}/tasks/${onBranch.x_wf.task_uid}/cancel`);

  assert.equal((await resolve(review, { action: 'approve' })).status, 200);
  assert.ok(fs.readFileSync(file, 'utf8').includes('Lessons from scored runs'));
  assert.ok(engine.def(F).agents.find((a) => a.name === 'implement')!.instructions.includes('Lessons from scored runs'), 'the merged change is live');
  assert.match((await call('GET', `/app/factory/${F}/history`)).body.commits[0].message, /^Merge factory\//);
  const closed = await until(started[0].task_uid, (x) => x.task.stage === 'COMPLETE' && settled(x), 'completion');
  assert.equal(closed.notifications.filter((a) => a.x_wf.status === 'OPEN').length, 0, 'the applied change is not proposed again');
  const runs = (await call('GET', `/app/factory/${F}/self-improvement`)).body.runs as W.SelfImprovementRunView[];
  assert.equal(runs[0].proposals[0].x_wf.status, 'RESOLVED');
  for (const r of impl) assert.ok(runs[0].failing_run_ids.includes(r.id));
});

test('an invalid edit to the definition goes back to the agent instead of to a reviewer', async () => {
  const run = (await engine.store.runs.list({ factoryUid: F })).find((r) => r.agentName === 'foreman' && r.state === 'SUCCEEDED' && r.source.kind !== 'benchmark')!;
  const before = (await engine.store.attention.list({ taskId: run.taskId })).length;
  await engine.lock(() => engine._definitionChanges(run, { files: [{ path: 'agents/review/agent.md', content: '---\nrunner: nowhere\n---\nReview.' }], deleted: [] }));
  assert.equal((await engine.store.attention.list({ taskId: run.taskId })).length, before);
  const inbox = await engine.store.inbox.list({ runId: run.id });
  assert.match(inbox.at(-1)!.text, /do not validate[\s\S]*runner "nowhere"/);
});

test('a definition change that conflicts with newer edits is not merged', async () => {
  const run = (await engine.store.runs.list({ factoryUid: F })).find((r) => r.agentName === 'foreman' && r.state === 'SUCCEEDED' && r.source.kind !== 'benchmark')!;
  const rel = 'agents/triage/agent.md';
  const original = fs.readFileSync(path.join(tmp, 'factory', rel), 'utf8');
  await engine.lock(() => engine._definitionChanges(run, { files: [{ path: rel, content: original.replace(/\n$/, '') + '\nProposed by the agent.\n' }], deleted: [] }));
  const review = (await detail(run.taskId)).notifications.find((n) => n.x_wf.status === 'OPEN' && n.x_wf.definition_change)!;
  // Meanwhile a person edits the same lines.
  await call('PUT', `/app/factory/${F}/files`, { files: [{ path: rel, content: original.replace(/\n$/, '') + '\nEdited by a person.\n' }] });
  const refused = await resolve(review, { action: 'approve' });
  assert.deepEqual([refused.status, refused.body.reason], [409, 'merge_conflict']);
  assert.equal((await detail(run.taskId)).notifications.find((n) => n.notification_uid === review.notification_uid)!.x_wf.status, 'OPEN', 'the review stays open');
  await resolve(review, { action: 'dismiss' });
  await call('PUT', `/app/factory/${F}/files`, { files: [{ path: rel, content: original }] });
});

test('a definition kept in a git repository is read-only here and follows its production branch', async () => {
  const src = path.join(tmp, 'remote-src');
  fs.cpSync(path.resolve(import.meta.dirname, '../examples/demo-factory'), path.join(src, 'ops/factory'), { recursive: true });
  const yaml = path.join(src, 'ops/factory/factory.yaml');
  fs.writeFileSync(yaml, fs.readFileSync(yaml, 'utf8').replace('name: demo', 'name: remote demo'));
  fs.writeFileSync(path.join(src, 'README.md'), '# config\n');
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { cwd: src, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('add', '.');
  git('commit', '-m', 'factory definition');
  const f = engine.loadFactory({ git: { url: src, directory: 'ops/factory' } });
  assert.ok(f.valid && f.uid !== F);
  const wire = (await call('GET', `/factory/${f.uid}`)).body as W.Factory;
  assert.deepEqual([wire.name, wire.x_wf.definition_source.mode, wire.x_wf.definition_source.path, wire.x_wf.definition_source.branch], ['remote demo', 'github', 'ops/factory', 'main']);
  assert.ok((await call('GET', `/app/factory/${f.uid}/files`)).body.files.some((x: W.DefinitionFile) => x.path === 'factory.yaml'));
  const refused = await call('PUT', `/app/factory/${f.uid}/files`, { files: [{ path: 'skills/x/SKILL.md', content: 'x' }] });
  assert.deepEqual([refused.status, refused.body.reason], [409, 'managed_in_github']);

  // A merge to the production branch reaches the factory on the next check.
  fs.writeFileSync(yaml, fs.readFileSync(yaml, 'utf8').replace('description: Turns', 'description: Now turns'));
  git('commit', '-am', 'reword');
  await engine.defs.tick(true);
  assert.match((await call('GET', `/factory/${f.uid}`)).body.description, /^Now turns/);
  // A broken commit keeps the last valid definition running.
  fs.writeFileSync(yaml, 'schemaVersion: v1alpha1\nname: remote demo\n');
  git('commit', '-am', 'break it');
  await engine.defs.tick(true);
  const broken = (await call('GET', `/factory/${f.uid}`)).body as W.Factory;
  assert.deepEqual([broken.x_wf.valid, broken.description?.startsWith('Now turns')], [false, true]);
  const history = (await call('GET', `/app/factory/${f.uid}/history`)).body.commits as W.DefinitionCommit[];
  assert.deepEqual(history.map((c) => c.message), ['break it', 'reword', 'factory definition']);
});

test('a database from before tasks is migrated in place', async () => {
  const file = path.join(tmp, 'legacy.db');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE work_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, "factoryUid", "stage", "ticketRef", data TEXT NOT NULL);
    CREATE INDEX work_items_stage ON work_items ("stage");
    CREATE TABLE runs (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, "factoryUid", "workItemId", "parentRunId", "state", "token", "trialId", data TEXT NOT NULL);
    CREATE INDEX runs_workItemId ON runs ("workItemId");
    CREATE TABLE attention (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, "factoryUid", "workItemId", "runId", "status", data TEXT NOT NULL);`);
  const put = (table: string, doc: Record<string, unknown>, cols: string[]) =>
    db.prepare(`INSERT INTO ${table} (id, ${cols.map((c) => `"${c}"`).join(', ')}, data) VALUES (?, ${cols.map(() => '?').join(', ')}, ?)`).run(doc.id as string, ...cols.map((c) => (doc[c] ?? null) as string | null), JSON.stringify(doc));
  put('work_items', { id: 'wi_1', factoryUid: 'demo', title: 'Old', prompt: 'p', stage: 'HANDOFF', source: { kind: 'api' }, rootRunId: 'run_1', summary: 'what happened', createdAt: 't', updatedAt: 't' }, ['factoryUid', 'stage']);
  put('work_items', { id: 'wi_2', factoryUid: 'demo', title: 'New', prompt: 'p', stage: 'INTAKE', source: { kind: 'api' }, rootRunId: 'run_3', createdAt: 't', updatedAt: 't' }, ['factoryUid', 'stage']);
  put('runs', { id: 'run_1', factoryUid: 'demo', workItemId: 'wi_1', state: 'WAITING', agentName: 'foreman', source: { kind: 'api' }, token: 'a' }, ['factoryUid', 'workItemId', 'state', 'token']);
  put('runs', { id: 'run_2', factoryUid: 'demo', workItemId: 'wi_1', parentRunId: 'run_1', state: 'SUCCEEDED', agentName: 'implement', source: { kind: 'api' }, token: 'b' }, ['factoryUid', 'workItemId', 'parentRunId', 'state', 'token']);
  put('runs', { id: 'run_3', factoryUid: 'demo', workItemId: 'wi_2', state: 'QUEUED', agentName: 'foreman', source: { kind: 'api' }, token: 'c' }, ['factoryUid', 'workItemId', 'state', 'token']);
  put('attention', { id: 'att_1', factoryUid: 'demo', workItemId: 'wi_1', runId: 'run_1', kind: 'PR_REVIEW', status: 'OPEN', title: 'Review', body: '' }, ['factoryUid', 'workItemId', 'runId', 'status']);
  db.close();

  const store = new SqliteStore(file);
  const [old, fresh] = [await store.tasks.get('wi_1'), await store.tasks.get('wi_2')];
  assert.deepEqual([old!.stage, old!.description, old!.runId, fresh!.stage], ['REVIEW', 'what happened', 'run_1', 'TRIAGE']);
  assert.equal((await store.tasks.list({ stage: 'REVIEW' })).length, 1, 'indexed columns follow the documents');
  const runs = await store.runs.list({ taskId: 'wi_1' });
  assert.deepEqual(runs.map((r) => [r.id, r.state, r.rootRunId]), [['run_1', 'BLOCKED', 'run_1'], ['run_2', 'SUCCEEDED', 'run_1']]);
  assert.ok(runs[0].conversationId && runs[0].conversationId === old!.conversationId);
  assert.equal((await store.attention.list({ taskId: 'wi_1' }))[0].runId, 'run_1');
  assert.ok(fs.existsSync(`${file}.before-tasks.bak`), 'a copy of the old database is kept');
  store.close();
  // Opening it again changes nothing.
  const again = new SqliteStore(file);
  assert.equal((await again.tasks.list()).length, 2);
  again.close();
});

test('a migration that was interrupted halfway is finished on the next start', async () => {
  // The state a crash between the renames leaves behind: the table is renamed, but the other
  // tables have both the old column and an empty new one, and documents still use the old key.
  const file = path.join(tmp, 'interrupted.db');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE tasks (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, "factoryUid", "stage", "ticketRef", data TEXT NOT NULL);
    CREATE TABLE runs (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, "factoryUid", "workItemId", "parentRunId", "state", "token", "trialId", data TEXT NOT NULL, "taskId");
    CREATE INDEX runs_workItemId ON runs ("workItemId");
    CREATE INDEX runs_taskId ON runs ("taskId");
    CREATE TABLE thread (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, "workItemId", data TEXT NOT NULL, "taskId");
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO kv VALUES ('schema_version', '2');`);
  const task = { id: 'wi_9', factoryUid: 'demo', title: 'Half', prompt: 'p', stage: 'COMPLETE', source: { kind: 'api' }, rootRunId: 'run_9', createdAt: 't', updatedAt: 't' };
  db.prepare('INSERT INTO tasks (id, "factoryUid", "stage", data) VALUES (?, ?, ?, ?)').run(task.id, 'demo', 'COMPLETE', JSON.stringify(task));
  const run = { id: 'run_9', factoryUid: 'demo', workItemId: 'wi_9', state: 'SUCCEEDED', agentName: 'foreman', source: { kind: 'api' }, token: 'z' };
  db.prepare('INSERT INTO runs (id, "factoryUid", "workItemId", "state", "token", data) VALUES (?, ?, ?, ?, ?, ?)').run(run.id, 'demo', 'wi_9', 'SUCCEEDED', 'z', JSON.stringify(run));
  db.prepare('INSERT INTO thread (id, "workItemId", data) VALUES (?, ?, ?)').run('tm_9', 'wi_9', JSON.stringify({ id: 'tm_9', workItemId: 'wi_9', role: 'human', text: 'hi' }));
  db.close();

  const store = new SqliteStore(file);
  const runs = await store.runs.list({ taskId: 'wi_9' });
  assert.deepEqual(runs.map((r) => [r.id, r.taskId, r.rootRunId]), [['run_9', 'wi_9', 'run_9']]);
  assert.equal((runs[0] as unknown as { workItemId?: string }).workItemId, undefined);
  assert.equal((await store.thread.list({ taskId: 'wi_9' })).length, 1);
  const healed = (await store.tasks.get('wi_9'))!;
  assert.deepEqual([healed.runId, healed.conversationId], ['run_9', runs[0].conversationId]);
  store.close();
});
