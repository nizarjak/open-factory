import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { type FactoryEvent, globToRegExp, matchPayload, matchTrigger, normalizeGithub } from '../src/core/automations.js';
import { verifyWebhook } from '../src/core/webhooks.js';

const ev = (event: string, attrs: Record<string, unknown>, payload?: unknown): FactoryEvent => ({ provider: 'github', event, attrs, payload, summary: '' });
const trig = (event: string, filter?: Record<string, unknown>) => ({ provider: 'github', event, filter });

test('filters combine with AND; lists match any value; not_in excludes', () => {
  const t = trig('pull_request_opened', { repos: ['acme/api'], base_branches: ['main'], labels: { not_in: ['wip'] } });
  assert.ok(matchTrigger(t, ev('pull_request_opened', { repos: 'acme/api', base_branches: 'main', labels: ['bug'] })));
  assert.ok(!matchTrigger(t, ev('pull_request_opened', { repos: 'acme/api', base_branches: 'dev', labels: [] })));
  assert.ok(!matchTrigger(t, ev('pull_request_opened', { repos: 'acme/api', base_branches: 'main', labels: ['WIP'] })), 'labels compare case-insensitively');
  assert.ok(!matchTrigger(t, ev('pull_request_closed', { repos: 'acme/api', base_branches: 'main' })));
  assert.ok(matchTrigger(trig('push', { baseBranches: [] }), ev('push', {})), 'empty filters add no restriction');
});

test('labeled events include on the added label and exclude on the current set', () => {
  const t = trig('issue_labeled', { labels: { in: ['factory-ready'], not_in: ['blocked'] } });
  assert.ok(matchTrigger(t, ev('issue_labeled', { labels: ['bug', 'factory-ready'], labels_added: ['factory-ready'] })));
  assert.ok(!matchTrigger(t, ev('issue_labeled', { labels: ['bug', 'factory-ready'], labels_added: ['bug'] })));
  assert.ok(!matchTrigger(t, ev('issue_labeled', { labels: ['blocked', 'factory-ready'], labels_added: ['factory-ready'] })));
});

test('bots are skipped by default, keywords are substrings, paths are globs', () => {
  assert.ok(!matchTrigger(trig('push'), ev('push', { is_bot: true })));
  assert.ok(matchTrigger(trig('push', { skip_bots: 'none' }), ev('push', { is_bot: true })));
  assert.ok(matchTrigger(trig('issue_commented', { keywords: ['retest'] }), ev('issue_commented', { text: 'please ReTest this' })));
  assert.ok(matchTrigger(trig('push', { paths: ['src/**'] }), ev('push', { paths: ['docs/a.md', 'src/x/y.ts'] })));
  assert.ok(!matchTrigger(trig('push', { paths: ['src/*.ts'] }), ev('push', { paths: ['src/x/y.ts'] })));
  assert.ok(globToRegExp('**/*.md').test('a/b/c.md'));
});

test('webhook payload patterns', () => {
  const pattern = { action: ['opened', 'reopened'], pull_request: { draft: [false] }, sender: { type: { not_in: ['Bot'] } } };
  assert.ok(matchPayload(pattern, { action: 'opened', pull_request: { draft: false }, sender: { type: 'User' } }));
  assert.ok(!matchPayload(pattern, { action: 'opened', pull_request: { draft: true }, sender: { type: 'User' } }));
  assert.ok(!matchPayload(pattern, { action: 'opened', pull_request: { draft: false }, sender: { type: 'Bot' } }));
  assert.ok(!matchPayload(pattern, { action: 'opened', sender: { type: 'User' } }), 'a nested pattern requires its key');
  assert.ok(matchPayload({ env: { not_in: ['dev'] } }, {}), 'a missing key passes not_in');
  assert.ok(!matchPayload({ env: ['prod'] }, {}), 'a missing key fails in');
  assert.ok(matchPayload({ n: [1] }, { n: 1.0 }));
  assert.ok(!matchPayload({ n: ['1'] }, { n: 1 }), 'values match by type');
  assert.ok(matchPayload({ items: { kind: ['x'] } }, { items: [{ kind: 'y' }, { kind: 'x' }] }), 'any array element may match');
  assert.ok(matchPayload({ tags: ['b'] }, { tags: ['a', 'b'] }));
  assert.ok(matchPayload({ a: { exists: false } }, {}));
  assert.ok(!matchPayload({ a: { exists: true, in: [1] } }, { a: 2 }));
  assert.ok(matchTrigger({ provider: 'webhook', event: 'received', filter: { webhook_ids: ['ci'], payload: { status: ['failed'] } } },
    { provider: 'webhook', event: 'received', attrs: { webhook_ids: 'ci' }, payload: { status: 'failed' }, summary: '' }));
});

test('GitHub deliveries are normalised into factory events', () => {
  const repository = { full_name: 'acme/api' };
  const labeled = normalizeGithub('issues', { action: 'labeled', label: { name: 'factory-ready' }, repository, sender: { login: 'alex', type: 'User' },
    issue: { number: 7, title: 'Crash', body: 'boom', html_url: 'u', labels: [{ name: 'bug' }, { name: 'factory-ready' }], user: { login: 'sam' } } });
  assert.equal(labeled.length, 1);
  assert.equal(labeled[0].event, 'issue_labeled');
  assert.equal(labeled[0].ref, 'github:acme/api#7');
  assert.ok(matchTrigger(trig('issue_labeled', { repos: ['acme/api'], labels: ['factory-ready'] }), labeled[0]));

  const merged = normalizeGithub('pull_request', { action: 'closed', repository, sender: { login: 'alex' },
    pull_request: { number: 9, title: 'Fix', merged: true, html_url: 'p', base: { ref: 'main' }, user: { login: 'bot' } } });
  assert.deepEqual(merged.map((e) => e.event), ['pull_request_closed', 'pull_request_merged']);

  const bot = normalizeGithub('push', { ref: 'refs/heads/main', repository, sender: { login: 'dependabot[bot]', type: 'Bot' }, commits: [{ added: ['a.ts'], modified: [], removed: [] }] });
  assert.equal(bot[0].attrs.is_bot, true);
  assert.deepEqual(bot[0].attrs.paths, ['a.ts']);
});

test('webhook authentication modes', () => {
  const body = '{"ok":true}';
  assert.equal(verifyWebhook({ secretName: 'S' }, 'tok', { headers: { authorization: 'Bearer tok' }, rawBody: body }), null);
  assert.ok(verifyWebhook({ secretName: 'S' }, 'tok', { headers: { authorization: 'Bearer nope' }, rawBody: body }));
  assert.equal(verifyWebhook({ secretName: 'S', authMode: 'url_token' }, 'tok', { headers: {}, rawBody: body, urlToken: 'tok' }), null);
  const sig = `sha256=${createHmac('sha256', 'shh').update(body).digest('hex')}`;
  assert.equal(verifyWebhook({ secretName: 'S', authMode: 'signature', signatureScheme: 'github' }, 'shh', { headers: { 'x-hub-signature-256': sig }, rawBody: body }), null);
  assert.ok(verifyWebhook({ secretName: 'S', authMode: 'signature', signatureScheme: 'github' }, 'shh', { headers: { 'x-hub-signature-256': sig }, rawBody: body + ' ' }));
});
