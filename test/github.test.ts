/** The GitHub integration, end to end against a stand-in for GitHub's API. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type * as W from '../src/api/types.js';
import { loadConfig } from '../src/config.js';
import { matchTrigger, normalizeGithub } from '../src/core/automations.js';
import type { Engine } from '../src/core/engine.js';
import { callTool } from '../src/core/tools.js';
import { scaffold, writeFiles } from '../src/definition/template.js';
import { ATTRIBUTION_END, ATTRIBUTION_START, factoryLabel } from '../src/integrations/github.js';
import { start } from '../src/server/start.js';

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** What the stand-in recorded, and what it serves. */
const gh = {
  requests: [] as { method: string; path: string; auth: string; body: any }[],
  comments: new Map<string, { id: number; body: string }[]>(),
  labels: new Set<string>(),
  pulls: new Map<string, Record<string, unknown>>(),
  files: new Map<string, string[]>(),
};
let fake: http.Server;
let app: Awaited<ReturnType<typeof start>>;
let engine: Engine;
let base: string;
let tmp: string;
let F: string;
const SECRET = 'whsec-test';
const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const REPO = 'demo/sandbox';

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-gh-'));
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
      const body = raw ? JSON.parse(raw) : undefined;
      const url = req.url!.split('?')[0];
      gh.requests.push({ method: req.method!, path: url, auth: req.headers.authorization ?? '', body });
      const send = (status: number, data: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      let m: RegExpExecArray | null;
      if (/^\/repos\/[^/]+\/[^/]+\/installation$/.test(url)) return url.includes('/nobody/') ? send(404, { message: 'Not Found' }) : send(200, { id: 7 });
      if (url === '/app/installations/7/access_tokens') return send(201, { token: 'ghs_installation', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/labels$/.exec(url))) {
        if (gh.labels.has(`${m[1]}:${body.name}`)) return send(422, { message: 'Validation Failed' });
        gh.labels.add(`${m[1]}:${body.name}`);
        return send(201, body);
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/labels$/.exec(url))) return send(200, body.labels);
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(url))) {
        const key = `${m[1]}#${m[2]}`;
        if (req.method === 'GET') return send(200, gh.comments.get(key) ?? []);
        const c = { id: gh.requests.length, body: body.body };
        gh.comments.set(key, [...(gh.comments.get(key) ?? []), c]);
        return send(201, c);
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/.exec(url))) {
        for (const list of gh.comments.values()) for (const c of list) if (c.id === Number(m[2])) c.body = body.body;
        return send(200, {});
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/files$/.exec(url))) return send(200, (gh.files.get(`${m[1]}#${m[2]}`) ?? []).map((filename) => ({ filename })));
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(url))) return gh.pulls.has(`${m[1]}#${m[2]}`) ? send(200, gh.pulls.get(`${m[1]}#${m[2]}`)) : send(404, { message: 'Not Found' });
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(url))) return send(201, { html_url: `https://github.com/${m[1]}/pull/77`, number: 77 });
      if (/^\/repos\/[^/]+\/[^/]+\/check-runs$/.test(url)) return send(201, { id: 1 });
      if (url === '/app-manifests/one-time-code/conversions') return send(201, { id: 99, slug: 'fresh-app', pem: KEY, webhook_secret: 'fresh-secret', html_url: 'https://github.com/apps/fresh-app' });
      send(404, { message: `no route for ${url}` });
    });
  });
  const ghPort = await freePort();
  await new Promise<void>((r) => fake.listen(ghPort, '127.0.0.1', r));

  // A factory from the default template, as "create factory" writes it for this repository.
  writeFiles(path.join(tmp, 'factory'), scaffold({ name: 'Acme', repositories: [REPO], handles: ['acme-factory'] }));
  const cfg = loadConfig({ configFile: path.join(tmp, 'none.yaml'), port: await freePort(), dataDir: path.join(tmp, 'data'), harness: 'mock', definitions: [path.join(tmp, 'factory')] }, { WF_MOCK_DELAY_MS: '1' });
  cfg.repositories[REPO] = { path: repo };
  cfg.github = {
    apiUrl: `http://127.0.0.1:${ghPort}`, webUrl: 'https://github.com', appId: '4242', slug: 'acme-factory', webhookSecret: SECRET, mentionHandles: [],
    privateKey: KEY,
  };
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
let delivery = 0;
const hook = async (event: string, payload: Record<string, unknown>, o: { secret?: string; id?: string } = {}) => {
  const raw = JSON.stringify({ repository: { full_name: REPO }, sender: { login: 'alice', type: 'User' }, ...payload });
  const res = await fetch(`${base}/integrations/github/webhook`, {
    method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': o.id ?? `d-${++delivery}`, 'x-hub-signature-256': `sha256=${createHmac('sha256', o.secret ?? SECRET).update(raw).digest('hex')}` },
  });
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
const open = (d: W.TaskDetail, kind: string) => d.notifications.find((n) => n.kind === kind && n.x_wf.status === 'OPEN');
const commentsOn = (n: number) => (gh.comments.get(`${REPO}#${n}`) ?? []).map((c) => c.body);
const sent = (method: string, re: RegExp) => gh.requests.filter((r) => r.method === method && re.test(r.path));
const pr = (n: number, extra: Record<string, unknown> = {}) => ({
  number: n, html_url: `https://github.com/${REPO}/pull/${n}`, title: `Change ${n}`, user: { login: 'acme-factory[bot]', type: 'Bot' }, draft: false, labels: [{ name: 'factory:Acme' }],
  head: { ref: `factory/change-${n}`, sha: 'a'.repeat(40), repo: { full_name: REPO } }, base: { ref: 'main' }, additions: 120, deletions: 30, changed_files: 4, commits: 2, updated_at: new Date().toISOString(), ...extra,
});

test('labels, mentions and bot filters follow Warp\'s rules', () => {
  assert.equal(factoryLabel('  Acme   Payments\t'), 'factory:Acme Payments');
  assert.equal([...factoryLabel('x'.repeat(60))].length, 'factory:'.length + 42, 'long aliases are cut to 42 characters');
  const self = { botLogin: 'acme-factory[bot]', handles: ['acme-factory'] };
  const comment = (body: string, sender = { login: 'alice', type: 'User' }) =>
    normalizeGithub('issue_comment', { action: 'created', repository: { full_name: REPO }, sender, issue: { number: 1, title: 't', labels: [] }, comment: { body, user: sender } }, self);
  const mention = comment('Hey @acme-factory, see `@ignored` and\n```\n@also-ignored\n```\nand mail a@b.co').find((e) => e.event === 'issue_mentioned')!;
  assert.deepEqual([mention.attrs.mentioned, mention.attrs.mentions_factory], [['acme-factory'], true], 'mentions in code and e-mail addresses do not count');
  assert.equal(comment('no mention here').some((e) => e.event === 'issue_mentioned'), false);
  assert.equal(normalizeGithub('issues', { action: 'edited', repository: { full_name: REPO }, issue: { number: 1, title: 't', body: '@acme-factory' } }, self).length, 0, 'edits never mention');

  const byBot = comment('@acme-factory go', { login: 'dependabot[bot]', type: 'Bot' }).find((e) => e.event === 'issue_mentioned')!;
  const bySelf = comment('@acme-factory go', { login: 'acme-factory[bot]', type: 'Bot' }).find((e) => e.event === 'issue_mentioned')!;
  const trig = (skip_bots?: string) => ({ provider: 'github', event: 'issue_mentioned', filter: skip_bots ? { skip_bots } : {} });
  assert.deepEqual([matchTrigger(trig(), byBot), matchTrigger(trig('self'), byBot), matchTrigger(trig('self'), bySelf), matchTrigger(trig('none'), bySelf)], [false, true, false, true]);
});

test('webhook deliveries are verified and processed once', async () => {
  const payload = { action: 'created', issue: { number: 1, title: 't', labels: [] }, comment: { body: 'hello', user: { login: 'alice' } } };
  assert.equal((await hook('issue_comment', payload, { secret: 'wrong' })).status, 401);
  assert.deepEqual((await hook('issue_comment', payload, { id: 'same' })).body, { fires: 0 });
  assert.equal((await hook('issue_comment', payload, { id: 'same' })).body.duplicate, true);
});

test('a mention on an issue starts work, labels the issue and answers on it', async () => {
  const issue = { number: 5, title: 'Typo in README', html_url: `https://github.com/${REPO}/issues/5`, labels: [], user: { login: 'alice' } };
  const res = await hook('issue_comment', { action: 'created', issue, comment: { body: '@acme-factory ask me which typo you should fix', html_url: `${issue.html_url}#c1`, user: { login: 'alice' } } });
  assert.equal(res.body.fires, 1, 'the only factory in the repository takes an unlabelled mention');
  const task = await poll('task', async () => (await call('GET', `/factory/${F}/tasks?full_list=true`)).body.tasks.find((t: W.FactoryTask) => t.ticket_id === `${REPO}#5`));
  const d = await poll('question', async () => { const x = await detail(task.uid); return open(x, 'question') && settled(x) && x; });
  assert.deepEqual([d.runs[0].source, d.task.ticket_source, d.runs[0].trigger_url], ['GITHUB_WEBHOOK', 'github', `${issue.html_url}#c1`]);
  assert.ok(gh.labels.has(`${REPO}:factory:Acme`), 'the routing label is created');
  assert.ok(sent('POST', /issues\/5\/labels$/).some((r) => r.body.labels[0] === 'factory:Acme'), 'and applied to the issue');
  assert.ok(sent('POST', /issues\/5\/labels$/).every((r) => r.auth === 'Bearer ghs_installation'), 'the server acts with the installation token');
  assert.match(sent('GET', /installation$/)[0].auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/, 'which it gets as the app');

  // The foreman's question is posted where the request was made, with a link back.
  const posted = await poll('reply on the issue', async () => commentsOn(5).find((c) => c.includes('Before I start')));
  assert.match(posted, /\[View in factory\]\(http:\/\/127\.0\.0\.1:\d+\/runs\/[0-9a-f-]+\)$/);
  assert.ok(!commentsOn(5).some((c) => c.startsWith('On it')), 'progress updates stay in the factory');

  // A reply on the same issue continues the same task.
  const again = await hook('issue_comment', { action: 'created', issue: { ...issue, labels: [{ name: 'factory:Acme' }] }, comment: { body: '@acme-factory the one in the title', html_url: `${issue.html_url}#c2`, user: { login: 'alice' } } });
  assert.equal(again.body.fires, 1);
  assert.equal((await call('GET', `/factory/${F}/tasks?full_list=true`)).body.tasks.filter((t: W.FactoryTask) => t.ticket_id === `${REPO}#5`).length, 1);
  await call('POST', `/factory/${F}/tasks/${task.uid}/cancel`);
});

test('a reported pull request is labelled and annotated once, and what happens to it on GitHub reaches the task', async () => {
  const run = (await call('POST', `/factory/${F}/runs`, { prompt: 'Add retry to the uploader' })).body as W.FactoryRunResponse;
  const id = run.x_wf.task_uid;
  let d = await poll('handoff', async () => { const x = await detail(id); return open(x, 'pr_review') && settled(x) && x; });
  const root = (await engine.store.runs.get(run.run_id))!;
  gh.pulls.set(`${REPO}#9`, pr(9));
  const url = `https://github.com/${REPO}/pull/9`;
  await callTool(engine, root, 'report_pr', { url, branch: 'factory/change-9' });
  await poll('attribution comment', async () => commentsOn(9).length === 1);
  const [attribution] = commentsOn(9);
  assert.ok(attribution.startsWith(ATTRIBUTION_START) && attribution.endsWith(ATTRIBUTION_END));
  assert.match(attribution, new RegExp(`\\[View run\\]\\(.*/runs/${run.run_id}\\) · \\[View conversation\\]\\(.*/tasks/${id}\\)`));
  assert.ok(sent('POST', /issues\/9\/labels$/).length === 1);
  await callTool(engine, root, 'report_pr', { url, branch: 'factory/change-9' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(commentsOn(9).length, 1, 'reporting it again does not duplicate the comment');
  // Hand the pull request off for review.
  await callTool(engine, root, 'handoff', { summary: 'Ready.', pull_request_urls: [url] });
  d = await detail(id);
  const gate = open(d, 'pr_review')!;
  assert.ok(gate.urls!.includes(url));

  // A person asks for changes: the feedback goes to the foreman and the review is counted.
  await hook('pull_request_review', { action: 'submitted', pull_request: pr(9), review: { state: 'changes_requested', body: 'Please cover the timeout case.', html_url: `${url}#r1`, submitted_at: new Date().toISOString(), user: { login: 'alice' } } });
  d = await poll('revised handoff', async () => { const x = await detail(id); return x.thread.some((m) => m.text.includes('cover the timeout case')) && open(x, 'pr_review') && settled(x) && x; });
  assert.equal(d.notifications.find((n) => n.notification_uid === gate.notification_uid)!.x_wf.resolution!.action, 'request_changes');
  await hook('pull_request', { action: 'synchronize', pull_request: pr(9, { additions: 150 }), sender: { login: 'acme-factory[bot]', type: 'Bot' } });
  await hook('issue_comment', { action: 'created', issue: { number: 9, title: 'Change 9', labels: [], pull_request: { html_url: url } }, comment: { body: 'thanks', user: { login: 'alice' } } });

  // Approval clears the review without closing the task, which now waits for the merge.
  await hook('pull_request_review', { action: 'submitted', pull_request: pr(9), review: { state: 'approved', body: '', submitted_at: new Date().toISOString(), user: { login: 'alice' } } });
  d = await poll('approval', async () => { const x = await detail(id); return !open(x, 'pr_review') && settled(x) && x; });
  assert.deepEqual([d.task.stage, d.notifications.some((n) => n.kind === 'blocked')], ['REVIEW', false], 'an approved pull request waiting to be merged is not "stuck"');

  // The merge reaches the foreman, which closes the task out.
  await hook('pull_request', { action: 'closed', pull_request: pr(9, { merged: true, merged_at: new Date().toISOString(), closed_at: new Date().toISOString(), additions: 150 }) });
  d = await poll('completion', async () => { const x = await detail(id); return x.task.stage === 'COMPLETE' && settled(x) && x; });
  assert.ok(d.thread.some((m) => m.role === 'system' && m.text.includes('@alice merged pull request')));

  const listed = ((await call('GET', `/factory/${F}/pull-requests`)).body as W.FactoryPullRequestsResponse).data.find((p) => p.url === url)!;
  assert.deepEqual(
    [listed.provider, listed.repo_full_name, listed.pr_number, listed.state, listed.author_login, listed.additions, listed.deletions, listed.changed_files, listed.num_commits],
    ['GITHUB', REPO, 9, 'merged', 'acme-factory[bot]', 150, 30, 4, 2]);
  assert.deepEqual(
    [listed.human_interactions.review_changes_requested, listed.human_interactions.review_approved, listed.human_interactions.comment, listed.human_interactions.code_push, listed.human_interactions.pr_action, listed.human_code_change, listed.history_complete],
    [1, 1, 1, 0, 1, false, true], 'the bot\'s own pushes are not a person changing the code');
  assert.ok(listed.first_human_review_at && listed.merged_at && listed.cycle_time.first_review_to_merge !== null);
  const metrics = (await call('GET', `/factory/${F}/metrics`)).body as W.FactoryMetricsResponse;
  assert.deepEqual([metrics.data.impact.additions, metrics.data.impact.deletions, metrics.data.impact.measured_pr_count, metrics.data.autonomy_funnel.merged_without_human_code_change], [150, 30, 1, 1]);
  assert.equal((await call('GET', `/factory/${F}/costs/per-pr/by-size`)).body.data.buckets.find((b: { size: string }) => b.size === 'M').pr_count, 1);

  // A pull request someone opened by hand is counted among what merged, and is not the factory's.
  const before = metrics.data.autonomy_funnel;
  const byHand = { number: 77, html_url: `https://github.com/${REPO}/pull/77`, user: { login: 'dana', type: 'User' }, created_at: new Date().toISOString(), state: 'open', merged: false, labels: [] };
  await hook('pull_request', { action: 'opened', repository: { full_name: REPO }, sender: { login: 'dana', type: 'User' }, pull_request: byHand });
  assert.equal(((await call('GET', `/factory/${F}/metrics`)).body as W.FactoryMetricsResponse).data.autonomy_funnel.total_merged, before.total_merged, 'an open one is not merged');
  await hook('pull_request', { action: 'closed', repository: { full_name: REPO }, sender: { login: 'dana', type: 'User' }, pull_request: { ...byHand, state: 'closed', merged: true, merged_at: new Date().toISOString(), closed_at: new Date().toISOString() } });
  // The webhook is acknowledged before it is processed.
  const funnel = await poll('the merged pull request to be counted', async () => {
    const x = ((await call('GET', `/factory/${F}/metrics`)).body as W.FactoryMetricsResponse).data.autonomy_funnel;
    return x.total_merged > before.total_merged && x;
  });
  assert.deepEqual([funnel.total_merged, funnel.factory_merged], [before.total_merged + 1, before.factory_merged]);
  assert.ok(!((await call('GET', `/factory/${F}/pull-requests`)).body as W.FactoryPullRequestsResponse).data.some((p) => p.pr_number === 77), 'it is not listed as the factory\'s work');
});

test('approving the spec\'s pull request approves the spec', async () => {
  const run = (await call('POST', `/factory/${F}/runs`, { prompt: 'ask me first, then plan the cache' })).body as W.FactoryRunResponse;
  const id = run.x_wf.task_uid;
  await poll('question', async () => { const x = await detail(id); return open(x, 'question') && settled(x); });
  const root = (await engine.store.runs.get(run.run_id))!;
  const url = `https://github.com/${REPO}/pull/21`;
  gh.pulls.set(`${REPO}#21`, pr(21, { draft: true }));
  await callTool(engine, root, 'request_spec_approval', { title: 'Cache design', summary: 'Two-level cache.', pull_request_url: url });
  let d = await detail(id);
  const spec = d.notifications.find((n) => n.kind === 'spec_review' && n.x_wf.status === 'OPEN')!;
  assert.equal(d.artifacts.find((a) => a.artifact_type === 'PULL_REQUEST')!.data.url, url);

  // Someone else commenting does not approve it.
  await hook('pull_request_review', { action: 'submitted', pull_request: pr(21, { draft: true }), review: { state: 'commented', body: 'nit', submitted_at: new Date().toISOString(), user: { login: 'bob' } } });
  assert.equal((await detail(id)).notifications.find((n) => n.notification_uid === spec.notification_uid)!.x_wf.status, 'OPEN');
  await hook('pull_request_review', { action: 'submitted', pull_request: pr(21, { draft: true }), review: { state: 'approved', body: 'LGTM', submitted_at: new Date().toISOString(), user: { login: 'alice' } }, sender: { login: 'alice', type: 'User' } });
  d = await poll('spec approval', async () => { const x = await detail(id); return x.notifications.find((n) => n.notification_uid === spec.notification_uid)!.x_wf.status === 'RESOLVED' && x; });
  assert.deepEqual(d.notifications.find((n) => n.notification_uid === spec.notification_uid)!.x_wf.resolution, { action: 'approve', message: 'Approved on GitHub by @alice. LGTM', by: 'factory' });
  assert.ok(d.thread.some((m) => m.text.includes('The spec is approved')));
  await call('POST', `/factory/${F}/tasks/${id}/cancel`);
});

test('agents get the app\'s credentials and identity', async () => {
  const env = await engine.github.client.agentEnv([REPO]);
  assert.deepEqual([env.GH_TOKEN, env.GIT_AUTHOR_NAME, env.GIT_CONFIG_COUNT, env.GIT_CONFIG_VALUE_0], ['ghs_installation', 'acme-factory[bot]', '1', 'https://github.com/']);
  assert.equal(env.GIT_CONFIG_KEY_0, 'url.https://x-access-token:ghs_installation@github.com/.insteadOf');
  assert.deepEqual(await engine.github.client.agentEnv(['nobody/else']), {}, 'no credentials where the app is not installed');
  const status = (await call('GET', '/app/integrations')).body.github;
  assert.deepEqual([status.mode, status.bot_login, status.webhook_secret_configured, status.repositories], ['app', 'acme-factory[bot]', true, [{ repo: REPO, accessible: true }]]);
});

test('a definition kept on GitHub follows pushes, and pull requests against it get the factory-config check', async () => {
  const src = path.join(tmp, 'config-repo');
  writeFiles(path.join(src, 'ops'), scaffold({ name: 'Remote', repositories: [REPO] }));
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { cwd: src, stdio: 'ignore' });
  const sha = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: src }).toString().trim();
  git('init', '-b', 'main');
  git('add', '.');
  git('commit', '-m', 'definition');
  const f = engine.loadFactory({ git: { url: src, repo: 'acme/factory-config', directory: 'ops' } });
  assert.ok(f.valid);
  const checks = () => sent('POST', /acme\/factory-config\/check-runs$/).map((r) => r.body);
  const event = (number: number, head: string, extra: Record<string, unknown> = {}) =>
    hook('pull_request', { action: 'opened', repository: { full_name: 'acme/factory-config' }, pull_request: { number, base: { ref: 'main' }, head: { ref: head, sha: sha(), repo: { full_name: 'acme/factory-config' } }, ...extra } });

  // A valid change: the check passes and says what merging would do.
  git('checkout', '-q', '-b', 'tune-review');
  fs.appendFileSync(path.join(src, 'ops/agents/review/agent.md'), '\nBe strict about tests.\n');
  fs.rmSync(path.join(src, 'ops/automations/github-labeled'), { recursive: true });
  git('commit', '-qam', 'tune review');
  gh.files.set('acme/factory-config#3', ['ops/agents/review/agent.md', 'ops/automations/github-labeled/automation.md']);
  await event(3, 'tune-review');
  let check = await poll('check', async () => checks()[0]);
  assert.deepEqual([check.name, check.conclusion, check.head_sha], ['warp/factory-config (ops)', 'success', sha()]);
  assert.match(check.output.summary, /update: `agents\/review\/agent\.md`\n- delete: `automations\/github-labeled\/automation\.md`/);

  // A broken one fails with the fields to fix.
  git('checkout', '-q', '-b', 'broken', 'main');
  fs.writeFileSync(path.join(src, 'ops/agents/review/agent.md'), '---\nrunner: nowhere\n---\nReview.\n');
  git('commit', '-qam', 'break');
  gh.files.set('acme/factory-config#4', ['ops/agents/review/agent.md']);
  await event(4, 'broken');
  check = await poll('failing check', async () => checks()[1]);
  assert.equal(check.conclusion, 'failure');
  assert.match(check.output.summary, /runner "nowhere"/);

  // A pull request that leaves the definition alone passes immediately; one from a fork is not checked.
  gh.files.set('acme/factory-config#5', ['README.md']);
  await event(5, 'tune-review');
  assert.equal((await poll('unchanged check', async () => checks()[2])).output.title, 'Definition unchanged');
  await event(6, 'tune-review', { head: { ref: 'tune-review', sha: sha(), repo: { full_name: 'stranger/factory-config' } }, base: { ref: 'main' } });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(checks().length, 3);

  // Merging to the production branch updates the factory as soon as the push arrives.
  git('checkout', '-q', 'main');
  git('merge', '-q', 'tune-review');
  await hook('push', { repository: { full_name: 'acme/factory-config' }, ref: 'refs/heads/main', commits: [] });
  await poll('sync', async () => engine.def(f.uid).agents.find((a) => a.name === 'review')!.instructions.includes('Be strict about tests.'));
  assert.equal(engine.def(f.uid).automations.some((a) => a.name === 'github-labeled'), false);
});

test('agents attach evidence; it becomes an output of the task and is listed on its pull request', async () => {
  const run = (await call('POST', `/factory/${F}/runs`, { prompt: 'ask me before verifying the checkout form' })).body as W.FactoryRunResponse;
  const root = await poll('run', async () => { const r = await engine.store.runs.get(run.run_id); return r?.state === 'BLOCKED' && r; });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const upload = async (token: string, name: string, data: Buffer, type: string, title: string) => {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(data)], { type }), name);
    form.set('title', title);
    const res = await fetch(`${base}/agent/runs/${run.run_id}/artifacts`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
    return { status: res.status, body: (await res.json()) as any };
  };
  // The server has no API key here, so only show that the run's own token is what the agent uses.
  const shot = await upload(root.token, 'error-state.png', png, 'image/png', 'Invalid postal code shows the message');
  assert.equal(shot.status, 201);
  assert.deepEqual([shot.body.artifact.artifact_type, shot.body.artifact.data.mime_type, shot.body.artifact.x_wf.title], ['SCREENSHOT', 'image/png', 'Invalid postal code shows the message']);
  const uid = shot.body.artifact.data.artifact_uid;

  // Warp's artifact endpoints: details with a signed URL, and a redirecting download.
  const info = (await call('GET', `/agent/artifacts/${uid}`)).body;
  assert.deepEqual([info.artifact_type, info.data.content_type, info.data.filename], ['SCREENSHOT', 'image/png', 'error-state.png']);
  const bytes = Buffer.from(await (await fetch(info.data.download_url)).arrayBuffer());
  assert.ok(bytes.equals(png), 'the signed URL returns the file');
  assert.equal((await fetch(info.data.download_url.replace(/sig=\w{6}/, 'sig=000000'))).status, 403, 'a tampered link is refused');
  assert.equal((await fetch(`${base}/agent/artifacts/${uid}/download`, { redirect: 'manual' })).status, 302);
  const d = await detail(run.x_wf.task_uid);
  assert.ok(d.task.outputs!.some((o) => o.artifact_type === 'SCREENSHOT'), 'evidence is an output of the task');

  // Once the task has a pull request, the evidence is listed on it, in one comment that is kept current.
  gh.pulls.set(`${REPO}#30`, pr(30));
  await callTool(engine, root, 'report_pr', { url: `https://github.com/${REPO}/pull/30`, branch: 'factory/change-30' });
  const evidence = () => commentsOn(30).filter((c) => c.includes('factory:evidence'));
  await poll('evidence comment', async () => evidence().length === 1);
  assert.match(evidence()[0], new RegExp(`- \\[Invalid postal code shows the message\\]\\(.*/agent/artifacts/${uid}/download\\)`));
  const video = await upload(root.token, 'flow.webm', Buffer.from('not really a video'), 'video/webm', 'Checkout flow');
  assert.equal(video.body.artifact.artifact_type, 'FILE', 'a recording is a file artifact');
  await poll('updated comment', async () => evidence()[0]?.includes('Checkout flow'));
  assert.deepEqual([evidence().length, evidence()[0].includes('(recording)'), evidence()[0].includes('2 files')], [1, true, true]);
  await call('POST', `/factory/${F}/tasks/${run.x_wf.task_uid}/cancel`);
});

test('VERIFY agents get a browser to drive, and every agent is told how to attach evidence', async () => {
  writeFiles(path.join(tmp, 'factory'), [{ path: 'agents/verify/agent.md', content: '---\ndescription: Verifies user-facing changes without editing code\nagentType: VERIFY\n---\nVerify the commit and acceptance criteria supplied by the foreman.\n' }]);
  engine.loadFactory(path.join(tmp, 'factory'));
  const { run } = await engine.dispatch(F, { prompt: 'verify the checkout form', agent: 'verify', source: { kind: 'api' } });
  const job = await engine._buildJob((await engine.store.runs.get(run.id))!);
  assert.deepEqual((job.mcpServers.browser as { command: string }).command, 'npx');
  assert.ok(job.env.FACTORY_RUN_TOKEN && /## Evidence[\s\S]*You have a browser/.test(job.systemPrompt));
  const { run: other } = await engine.dispatch(F, { prompt: 'triage this', agent: 'triage', source: { kind: 'api' } });
  const plain = await engine._buildJob((await engine.store.runs.get(other.id))!);
  assert.equal(plain.mcpServers.browser, undefined);
  assert.ok(/## Evidence/.test(plain.systemPrompt) && !/You have a browser/.test(plain.systemPrompt));
  await engine.cancelRun(run.id);
  await engine.cancelRun(other.id);
});

test('the GitHub App can be created from a manifest; its credentials are kept and used', async () => {
  const page = await (await fetch(`${base}/integrations/github/app/new?name=Acme%20factory`)).text();
  const action = /<form action="([^"]+)"/.exec(page)![1];
  const manifest = JSON.parse(/name="manifest" value="([^"]+)"/.exec(page)![1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  assert.match(action, /^https:\/\/github\.com\/settings\/apps\/new\?state=[0-9a-f]{32}$/);
  assert.deepEqual([manifest.name, manifest.public, manifest.default_permissions.pull_requests, manifest.default_permissions.checks, manifest.hook_attributes.url], ['Acme factory', false, 'write', 'write', `${base}/integrations/github/webhook`]);
  assert.ok(manifest.default_events.includes('pull_request_review') && manifest.redirect_url.endsWith('/integrations/github/app/callback'));
  const state = action.split('state=')[1];

  assert.equal((await fetch(`${base}/integrations/github/app/callback?code=one-time-code&state=forged`)).status, 400, 'a callback this server did not start is refused');
  const done = await fetch(`${base}/integrations/github/app/callback?code=one-time-code&state=${state}`);
  assert.equal(done.status, 200);
  assert.match(await done.text(), /https:\/\/github\.com\/apps\/fresh-app\/installations\/new/);
  assert.equal((await fetch(`${base}/integrations/github/app/callback?code=one-time-code&state=${state}`)).status, 400, 'the link works once');
  const status = (await call('GET', '/app/integrations')).body.github;
  assert.deepEqual([status.bot_login, status.app_url, status.create_app_url], ['fresh-app[bot]', 'https://github.com/apps/fresh-app', null]);
  assert.equal(JSON.parse((await engine.store.getKv('github:app'))!).slug, 'fresh-app', 'the credentials survive a restart');
  // Deliveries are now verified with the new app's secret.
  const payload = { action: 'created', issue: { number: 1, title: 't', labels: [] }, comment: { body: 'x', user: { login: 'alice' } } };
  assert.deepEqual([(await hook('issue_comment', payload)).status, (await hook('issue_comment', payload, { secret: 'fresh-secret' })).status], [401, 200]);
});
