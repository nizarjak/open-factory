/** Drives whole work items through the control plane, an in-process worker and the mock harness. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import type { Engine } from '../src/core/engine.js';
import type { WorkItemDetail } from '../src/core/types.js';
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
});

after(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
};
const detail = async (id: string) => (await call('GET', `/work-items/${id}`)).body as WorkItemDetail;
async function until(id: string, done: (d: WorkItemDetail) => boolean, what: string): Promise<WorkItemDetail> {
  for (let i = 0; i < 400; i++) {
    const d = await detail(id);
    if (done(d)) return d;
    await new Promise((r) => setTimeout(r, 25));
  }
  const d = await detail(id);
  throw new Error(`timed out waiting for ${what}: stage ${d.workItem.stage}, runs ${d.runs.map((r) => `${r.agentName}:${r.state}`).join(' ')}`);
}
const openGate = (d: WorkItemDetail, kind: string) => d.attention.find((a) => a.kind === kind && a.status === 'OPEN');
const settled = (d: WorkItemDetail) => d.runs.every((r) => r.state !== 'QUEUED' && r.state !== 'INPROGRESS');

test('a request goes triage -> spec approval -> implement -> review -> handoff -> complete', async () => {
  const { status, body } = await call('POST', '/factory/demo/runs', { prompt: 'Add a health endpoint; write a spec first' });
  assert.equal(status, 201);
  let d = await until(body.work_item_id, (x) => !!openGate(x, 'SPEC_REVIEW') && settled(x), 'spec review');
  assert.equal(d.workItem.stage, 'SPEC');
  assert.deepEqual(d.runs.map((r) => r.agentName), ['foreman', 'triage', 'spec']);
  assert.equal(d.runs[0].state, 'WAITING');
  assert.ok(d.artifacts.some((a) => a.kind === 'SPEC' && a.path));

  assert.equal((await call('POST', `/attention/${openGate(d, 'SPEC_REVIEW')!.id}/resolve`, { action: 'approve' })).status, 200);
  d = await until(body.work_item_id, (x) => !!openGate(x, 'PR_REVIEW') && settled(x), 'handoff');
  assert.equal(d.workItem.stage, 'HANDOFF');
  assert.deepEqual(d.runs.map((r) => r.agentName), ['foreman', 'triage', 'spec', 'implement', 'review']);
  const branch = d.artifacts.find((a) => a.kind === 'BRANCH')!;
  const diff = (await call('GET', `/artifacts/${branch.id}/diff`)).body;
  assert.ok(diff.available && diff.diff.includes('FACTORY_CHANGELOG.md'), 'the diff of the work item branch is served');

  await call('POST', `/attention/${openGate(d, 'PR_REVIEW')!.id}/resolve`, { action: 'merged' });
  d = await until(body.work_item_id, (x) => x.workItem.stage === 'COMPLETE' && settled(x), 'completion');
  assert.equal(d.runs[0].state, 'SUCCEEDED');
  assert.equal(d.artifacts.find((a) => a.kind === 'BRANCH')!.state, 'MERGED');
  assert.ok(d.thread.some((m) => m.kind === 'handoff'));
  const home = (await call('GET', '/home?status=COMPLETE')).body;
  assert.ok(home.rows.some((r: any) => r.workItem.id === body.work_item_id));
});

test('a question pauses the work item until it is answered', async () => {
  const { body } = await call('POST', '/factory/demo/runs', { prompt: 'ask me before renaming the config module' });
  let d = await until(body.work_item_id, (x) => !!openGate(x, 'QUESTION') && settled(x), 'question');
  assert.equal(d.runs.length, 1, 'nothing is dispatched before the answer');
  const q = openGate(d, 'QUESTION')!;
  assert.equal((await call('POST', `/attention/${q.id}/resolve`, { action: 'answer' })).status, 400, 'an answer needs a message');
  await call('POST', `/attention/${q.id}/resolve`, { action: 'answer', message: 'Minimal change' });
  d = await until(body.work_item_id, (x) => !!openGate(x, 'PR_REVIEW') && settled(x), 'handoff');
  assert.ok(d.thread.some((m) => m.role === 'human' && m.text === 'Minimal change'));
});

test('review feedback after handoff goes back to the same implement run', async () => {
  const { body } = await call('POST', '/factory/demo/runs', { prompt: 'Tidy the README' });
  let d = await until(body.work_item_id, (x) => !!openGate(x, 'PR_REVIEW') && settled(x), 'handoff');
  await call('POST', `/attention/${openGate(d, 'PR_REVIEW')!.id}/resolve`, { action: 'request_changes', message: 'Also fix the typo in the title' });
  d = await until(body.work_item_id, (x) => x.runs.some((r) => r.agentName === 'implement' && r.turns === 2) && !!openGate(x, 'PR_REVIEW') && settled(x), 'revised handoff');
  assert.equal(d.runs.filter((r) => r.agentName === 'implement').length, 1, 'the revision continues the existing run');
  assert.equal(d.runs.filter((r) => r.agentName === 'review').length, 1, 'review runs once per work item');
});

test('a failing child run reaches the foreman, and cancelling stops the work item', async () => {
  const { body } = await call('POST', '/factory/demo/runs', { prompt: 'make the implement step fail' });
  let d = await until(body.work_item_id, (x) => !!openGate(x, 'QUESTION') && settled(x), 'failure question');
  assert.equal(d.runs.find((r) => r.agentName === 'implement')!.state, 'FAILED');
  const cancelled = (await call('POST', `/work-items/${body.work_item_id}/cancel`)).body;
  assert.equal(cancelled.stage, 'CANCELLED');
  d = await detail(body.work_item_id);
  assert.equal(d.runs[0].state, 'CANCELLED');
  assert.ok(d.attention.every((a) => a.status === 'RESOLVED'));
  assert.equal((await call('POST', `/work-items/${body.work_item_id}/messages`, { message: 'hello?' })).status, 409);
});

test('automations start work from matching events and continue work the factory already owns', async () => {
  const event = { provider: 'github', event: 'issue_labeled', ref: 'github:demo/sandbox#7', summary: 'Labeled issue #7', attrs: { repos: 'demo/sandbox', labels: ['factory-ready'], labels_added: ['factory-ready'] } };
  const first = (await call('POST', '/factory/demo/events', event)).body.fires;
  assert.equal(first.length, 1);
  assert.equal(first[0].automation, 'factory-ready');
  await until(first[0].workItemId, (x) => !!openGate(x, 'PR_REVIEW') && settled(x), 'handoff');
  const again = (await call('POST', '/factory/demo/events', event)).body.fires;
  assert.equal(again[0].workItemId, first[0].workItemId);
  assert.equal(again[0].continued, true);
  assert.deepEqual((await call('POST', '/factory/demo/events', { ...event, attrs: { ...event.attrs, labels_added: ['bug'] } })).body.fires, []);
});

test('custom webhooks authenticate, filter on payload and deduplicate', async () => {
  const hook = (payload: unknown, headers: Record<string, string>) => call('POST', '/webhooks/demo/ci', payload, headers);
  assert.equal((await hook({ status: 'failed', branch: 'feat' }, { authorization: 'Bearer wrong' })).status, 401);
  const auth = { authorization: 'Bearer hook-secret' };
  const ok = await hook({ status: 'failed', branch: 'feat' }, { ...auth, 'x-ci-run-id': 'run-1' });
  assert.equal(ok.status, 202);
  assert.equal(ok.body.started_runs.length, 1);
  assert.equal((await hook({ status: 'failed', branch: 'feat' }, { ...auth, 'x-ci-run-id': 'run-1' })).body.status, 'deduplicated');
  assert.equal((await hook({ status: 'passed', branch: 'feat' }, auth)).body.started_runs.length, 0, 'payload filter');
  assert.equal((await hook({ status: 'failed', branch: 'main' }, auth)).body.started_runs.length, 0, 'not_in filter');
});

test('scheduled automations fire when due and scorers judge finished runs', async () => {
  const def = engine.def('demo');
  const audit = def.automations.find((a) => a.name === 'weekly-dependency-audit')!;
  audit.doc.enabled = true;
  await engine.tickSchedules(new Date('2026-11-09T07:59:00Z')); // first sighting only records the schedule
  await engine.tickSchedules(new Date('2026-11-09T08:00:30Z'));
  const fires = (await call('GET', '/factory/demo/automation-fires')).body.fires;
  assert.ok(fires.some((f: any) => f.automation === 'weekly-dependency-audit' && f.provider === 'schedule'));
  audit.doc.enabled = false;

  const runs = (await call('GET', '/agent/runs?factory=demo&state=SUCCEEDED')).body.runs;
  const impl = runs.find((r: any) => r.agentName === 'implement');
  const dispatched = await call('POST', `/factory/demo/runs/${impl.id}/scorer_dispatch`, { scorers: ['tests-run'] });
  assert.equal(dispatched.status, 202);
  assert.equal(dispatched.body.results[0].status, 'dispatched');
  let done: any;
  for (let i = 0; i < 200 && !done; i++) {
    await new Promise((r) => setTimeout(r, 25));
    done = (await call('GET', `/factory/runs/${impl.id}/scores`)).body.scores.find((s: any) => s.id === dispatched.body.results[0].scoreId && s.state === 'DONE');
  }
  assert.ok(done && typeof done.passed === 'boolean' && done.reasoning && done.trigger === 'manual');
  assert.equal(done.spec, undefined, 'the frozen scorer definition is internal');
  const triage = runs.find((r: any) => r.agentName === 'triage');
  assert.equal((await call('POST', `/factory/demo/scorers/tests-run/dispatch`, { runIds: [triage.id] })).status, 400, 'a scorer only judges agents it is configured for');
  const metrics = (await call('GET', '/factory/demo/metrics?days=7')).body;
  assert.ok(metrics.totalRuns > 5 && metrics.workItemsCompleted >= 1 && metrics.scorers.length === 1);
});

test('definition edits are validated before they are written', async () => {
  const bad = await call('PUT', '/factory/demo/files', { files: [{ path: 'agents/review/agent.md', content: '---\nrunner: missing\n---\nReview.' }] });
  assert.equal(bad.status, 422);
  assert.ok(bad.body.diagnostics.some((x: any) => /runner "missing"/.test(x.message)));
  assert.ok((await call('GET', '/factory/demo')).body.valid, 'the active definition is untouched');
  assert.equal((await call('PUT', '/factory/demo/files', { files: [{ path: '../escape.md', content: 'x' }] })).status, 400);
});

test('the MCP endpoint scopes tools to the run and rejects unknown tokens when an API key is set', async () => {
  const rpc = async (token: string | undefined, method: string, params?: unknown) =>
    (await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params }, token ? { authorization: `Bearer ${token}` } : {})).body;
  const runs = await engine.store.runs.list({ factoryUid: 'demo' });
  const names = async (agent: string) => (await rpc(runs.find((r) => r.agentName === agent)!.token, 'tools/list')).result.tools.map((t: any) => t.name);
  assert.ok((await names('foreman')).includes('run_agents') && (await names('foreman')).includes('handoff'));
  assert.deepEqual((await names('triage')).sort(), ['get_run', 'get_work_item', 'report_artifact']);
  const denied = await rpc(runs.find((r) => r.agentName === 'triage')!.token, 'tools/call', { name: 'handoff', arguments: { summary: 'x' } });
  assert.equal(denied.result.isError, true);
  assert.ok((await rpc(undefined, 'tools/list')).result.tools.some((t: any) => t.name === 'dispatch_work'), 'outside agents get intake tools');
  assert.equal((await rpc(undefined, 'initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'factory');
});

const poll = async <T>(what: string, get: () => Promise<T | undefined | false>): Promise<T> => {
  for (let i = 0; i < 600; i++) {
    const v = await get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

test('scorers can be created, edited and deleted through the API as definition files', async () => {
  const created = await call('POST', '/factory/demo/scorers', {
    name: 'Report quality', scopeMode: 'selected_agents', agents: [{ name: 'review' }], rubric: 'Is the review report specific?',
    labels: [{ value: 'specific', score: 1 }, { value: 'vague', score: 0 }], passingScore: 1, samplingRate: 0,
  });
  assert.equal(created.status, 201);
  const scorer = created.body.scorers.find((s: any) => s.name === 'Report quality');
  assert.deepEqual([scorer.file, scorer.scopeMode, scorer.samplingRate, scorer.selfImprovement, scorer.model], ['scorers/report-quality/scorer.md', 'selected_agents', 0, false, '']);
  assert.ok(fs.existsSync(path.join(tmp, 'factory', scorer.file)));
  const patched = await call('PATCH', '/factory/demo/scorers/Report%20quality', { selfImprovement: true, samplingRate: 50 });
  assert.deepEqual(patched.body.scorers.find((s: any) => s.name === 'Report quality').selfImprovement, true);
  assert.equal((await call('POST', '/factory/demo/scorers', { ...created.body.scorers[0], name: 'Report quality', rubric: 'x', scopeMode: 'task' })).status, 409);
  const invalid = await call('POST', '/factory/demo/scorers', { name: 'Bad', scopeMode: 'selected_agents', agents: [{ name: 'ghost' }], rubric: 'x', labels: [{ value: 'a', score: 1 }, { value: 'b', score: 0 }], passingScore: 1 });
  assert.equal(invalid.status, 422);
  const removed = await call('DELETE', '/factory/demo/scorers/Report%20quality');
  assert.ok(!removed.body.scorers.some((s: any) => s.name === 'Report quality'));
});

test('a benchmark runs every task under each configuration and compares the results', async () => {
  const suite = (await call('POST', '/factory/demo/benchmarks', { name: 'Implement changes', agent: 'implement' })).body;
  assert.equal(suite.slug, 'implement-changes');
  assert.equal((await call('POST', '/factory/demo/benchmarks/implement-changes/runs', { repetitionCount: 1 })).status, 400, 'a suite without tasks cannot launch');
  const task = { title: 'Add a changelog entry', prompt: 'Add an entry to the changelog for the retry fix.', successCriteria: 'FACTORY_CHANGELOG.md gains exactly one new line.' };
  const withTask = await call('POST', '/factory/demo/benchmarks/implement-changes/tasks', task);
  assert.equal(withTask.status, 201);
  assert.equal(withTask.body.tasks[0].slug, 'add-a-changelog-entry');
  assert.equal((await call('POST', '/factory/demo/benchmarks/implement-changes/tasks', task)).body.tasks.length, 1, 'adding the same task twice is a no-op');
  assert.equal((await call('POST', '/factory/demo/benchmarks/implement-changes/tasks', { ...task, prompt: 'different' })).status, 409);
  await call('POST', '/factory/demo/benchmarks/implement-changes/tasks', { title: 'Stops for a question', prompt: 'Rename the module.', successCriteria: 'The module is renamed.' });
  assert.equal((await call('POST', '/factory/demo/benchmarks/implement-changes/runs', { repetitionCount: 1 })).status, 400, 'no configurations to compare');

  const launched = await call('POST', '/factory/demo/benchmarks/implement-changes/runs', {
    displayName: 'haiku vs opus', repetitionCount: 2, tasks: ['add-a-changelog-entry'],
    configurations: [{ name: 'Opus', model: 'claude-opus-5-5', agents: [] }, { name: 'Haiku', harness: 'mock', model: 'claude-haiku-5-5', agents: [] }],
  });
  assert.equal(launched.status, 201);
  assert.equal(launched.body.execution.plannedTotal, 4);
  assert.deepEqual(launched.body.scorers.map((x: any) => x.name), ['Correctness', 'tests-run'], 'all applicable scorers run when none are selected');
  const url = `/factory/demo/benchmarks/implement-changes/runs/${launched.body.id}`;
  const detail = await poll('benchmark completion', async () => {
    const d = (await call('GET', url)).body;
    return d.run.state === 'COMPLETED' && d;
  });
  assert.equal(detail.trials.length, 4);
  for (const t of detail.trials) {
    assert.equal(t.state, 'SUCCEEDED');
    assert.deepEqual(t.scoring.map((x: any) => x.state), ['scored', 'scored']);
    assert.ok(t.diff.includes('FACTORY_CHANGELOG.md'), 'the judge is shown what the trial changed');
  }
  const models = Object.fromEntries(await Promise.all(detail.trials.map(async (t: any) => [t.configuration, (await call('GET', `/agent/runs/${t.runId}`)).body.run.model])));
  assert.deepEqual(models, { Opus: 'claude-opus-5-5', Haiku: 'claude-haiku-5-5' }, 'each configuration runs on its pinned model');
  assert.equal(detail.results.provisional, false);
  assert.equal(detail.results.configurations.length, 2);
  for (const c of detail.results.configurations) {
    assert.equal(c.execution.succeeded, 2);
    assert.equal(c.scorers.Correctness.scored, 2);
    assert.ok(c.overallMean !== null && c.overallMean >= 0 && c.overallMean <= 1);
  }
  assert.equal(detail.results.cells.length, 4, 'one cell per task, configuration and scorer');

  // Trials are not production work, and their workspaces and branches are removed afterwards.
  assert.ok(!(await call('GET', '/work-items?factory=demo')).body.workItems.some((w: any) => w.source.kind === 'benchmark'));
  await poll('trial cleanup', async () => !fs.existsSync(path.join(tmp, 'data', 'workspaces', detail.trials[0].workItemId)));
  const branches = execFileSync('git', ['branch', '--list', `factory/${detail.trials[0].workItemId.replace(/_/g, '-')}`], { cwd: path.join(tmp, 'repo') }).toString();
  assert.equal(branches.trim(), '');

  const list = (await call('GET', '/factory/demo/benchmarks')).body.suites.find((x: any) => x.slug === 'implement-changes');
  assert.equal(list.lastRun.id, launched.body.id);
});

test('a benchmark run can be cancelled, keeping what finished', async () => {
  await call('POST', '/factory/demo/benchmarks', { name: 'Whole task', scopeMode: 'task' });
  await call('POST', '/factory/demo/benchmarks/whole-task/tasks', { title: 'Needs an answer', prompt: 'ask me which module to rename', successCriteria: 'The module is renamed.' });
  const launched = (await call('POST', '/factory/demo/benchmarks/whole-task/runs', { repetitionCount: 1, configurations: [{ name: 'Current settings', agents: [] }] })).body;
  assert.equal(launched.agent, 'foreman', 'task scope enters through the foreman');
  const url = `/factory/demo/benchmarks/whole-task/runs/${launched.id}`;
  // The foreman asks a question nobody answers: the trial is blocked, and is still scored.
  const blocked = await poll('blocked trial', async () => {
    const d = (await call('GET', url)).body;
    return d.run.state === 'COMPLETED' && d;
  });
  assert.equal(blocked.trials[0].state, 'BLOCKED');
  assert.equal(blocked.trials[0].scoring[0].state, 'scored');
  assert.equal((await call('GET', '/home')).body.rows.filter((r: any) => r.workItem.id === blocked.trials[0].workItemId).length, 0, 'trial questions never reach Home');

  const second = (await call('POST', '/factory/demo/benchmarks/whole-task/runs', { repetitionCount: 3, configurations: [{ name: 'Current settings', agents: [] }] })).body;
  const cancelled = (await call('POST', `/factory/demo/benchmarks/whole-task/runs/${second.id}/cancel`)).body;
  assert.equal(cancelled.state, 'CANCELLED');
  const after = (await call('GET', `/factory/demo/benchmarks/whole-task/runs/${second.id}`)).body;
  assert.ok(after.results.incompleteReason);
  assert.ok(after.trials.every((t: any) => ['CANCELLED', 'BLOCKED', 'SUCCEEDED'].includes(t.state)));
});

test('self-improvement turns scorer failures into a definition change that applies only when approved', async () => {
  assert.deepEqual((await call('POST', '/factory/demo/self-improvement/run')).body.started, [], 'no scorer feeds self-improvement yet');
  await call('PATCH', '/factory/demo/scorers/tests-run', { selfImprovement: true });

  // Two implement runs that the scorer marked as failing.
  const impl = (await engine.store.runs.list({ factoryUid: 'demo' })).filter((r) => r.agentName === 'implement' && r.state === 'SUCCEEDED' && r.source.kind !== 'benchmark').slice(0, 2);
  const def = engine.def('demo');
  for (const run of impl) {
    const score = await engine.improve.queueScore(run, engine.improve.spec(def, def.scorers.find((s) => s.name === 'tests-run')!, 'implement'), { trigger: 'manual' });
    await engine.store.scores.update(score.id, { state: 'DONE', label: 'tests_skipped', score: 0, passed: false, reasoning: 'No check command appears in the transcript.' });
  }
  const status = (await call('GET', '/factory/demo/self-improvement')).body;
  assert.deepEqual(status.enabledScorers, ['tests-run']);
  const row = status.agents.find((a: any) => a.agent === 'implement');
  assert.ok(row.unreviewedFailures >= 2 && row.unreviewedFailures < status.threshold && !row.due, 'a few failures are below the scheduled threshold');
  assert.deepEqual(await engine.improve.start('demo', 'scheduled'), []);

  const started = (await call('POST', '/factory/demo/self-improvement/run')).body.started;
  assert.equal(started.length, 1);
  for (const r of impl) assert.ok(started[0].failingRunIds.includes(r.id));
  const d = await until(started[0].workItemId, (x) => !!openGate(x, 'DEFINITION_REVIEW') && settled(x), 'definition review');
  assert.equal(d.runs[0].agentName, 'self-improvement');
  const review = openGate(d, 'DEFINITION_REVIEW')!;
  assert.deepEqual(review.proposal!.files.map((f) => f.path), ['agents/implement/agent.md']);
  assert.match(review.proposal!.diff, /^\+- Run the repository's checks before reporting/m);
  assert.match(review.body, /Regressions addressed/);
  const file = path.join(tmp, 'factory', 'agents/implement/agent.md');
  assert.ok(!fs.readFileSync(file, 'utf8').includes('Lessons from scored runs'), 'nothing is applied before approval');
  assert.equal((await call('GET', '/factory/demo/self-improvement')).body.agents.length, 0, 'the failures are now under review');

  assert.equal((await call('POST', `/attention/${review.id}/resolve`, { action: 'approve' })).status, 200);
  assert.ok(fs.readFileSync(file, 'utf8').includes('Lessons from scored runs'));
  assert.ok(engine.def('demo').agents.find((a) => a.name === 'implement')!.instructions.includes('Lessons from scored runs'), 'the applied change is live');
  const closed = await until(started[0].workItemId, (x) => x.workItem.stage === 'COMPLETE' && settled(x), 'completion');
  assert.equal(closed.attention.filter((a) => a.status === 'OPEN').length, 0, 'the applied change is not proposed again');
  const runs = (await call('GET', '/factory/demo/self-improvement')).body.runs;
  assert.equal(runs[0].proposals[0].status, 'RESOLVED');
});

test('an invalid edit to the definition goes back to the agent instead of to a reviewer', async () => {
  const run = (await engine.store.runs.list({ factoryUid: 'demo' })).find((r) => r.agentName === 'foreman' && r.state === 'SUCCEEDED' && r.source.kind !== 'benchmark')!;
  const before = (await engine.store.attention.list({ workItemId: run.workItemId })).length;
  await engine.lock(() => engine._definitionChanges(run, { files: [{ path: 'agents/review/agent.md', content: '---\nrunner: nowhere\n---\nReview.' }], deleted: [] }));
  assert.equal((await engine.store.attention.list({ workItemId: run.workItemId })).length, before);
  const inbox = await engine.store.inbox.list({ runId: run.id });
  assert.match(inbox.at(-1)!.text, /do not validate[\s\S]*runner "nowhere"/);
});
