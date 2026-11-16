import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { parseEvery, nextFire, validateCron } from '../src/definition/cron.js';
import { loadDefinition, readDefinitionDir, resolveExecution, spawnableAgents, splitFrontmatter } from '../src/definition/load.js';
import { loadConfig, resolveModel } from '../src/config.js';

const demo = () => readDefinitionDir(path.resolve(import.meta.dirname, '../examples/demo-factory'));
const withFile = (p: string, content: string) => [...demo().filter((f) => f.path !== p), { path: p, content }];
const errors = (files: ReturnType<typeof demo>) => loadDefinition(files).diagnostics.filter((d) => d.severity === 'error');

test('the demo factory loads without errors', () => {
  const { definition, diagnostics } = loadDefinition(demo());
  assert.deepEqual(diagnostics.filter((d) => d.severity === 'error'), []);
  assert.equal(definition!.factory.name, 'demo');
  assert.deepEqual(definition!.agents.map((a) => a.name).sort(), ['foreman', 'implement', 'review', 'spec', 'triage']);
  assert.equal(definition!.sharedSkills[0].name, 'repository-conventions');
});

test('frontmatter is split from the body', () => {
  assert.deepEqual(splitFrontmatter('---\na: 1\n---\n\nBody\n'), { frontmatter: 'a: 1', body: 'Body' });
  assert.deepEqual(splitFrontmatter('No frontmatter'), { frontmatter: '', body: 'No frontmatter' });
});

test('unknown keys, missing files and bad references are errors', () => {
  assert.match(errors(withFile('factory.yaml', 'schemaVersion: v1alpha1\nname: x\nrepositories: []\nagentDefaults: {model: auto}\nbogus: 1\n'))[0].message, /bogus|Unrecognized/i);
  assert.match(errors(demo().filter((f) => f.path !== 'factory.yaml'))[0].message, /missing/);
  assert.match(errors(withFile('agents/implement/agent.md', '---\nrunner: nope\n---\nDo it.'))[0].message, /runner "nope"/);
  assert.match(errors(withFile('automations/x/automation.md', '---\nagent: ghost\ntriggers: [{provider: github, event: push}]\n---\nGo.'))[0].message, /agent "ghost"/);
  assert.match(errors(withFile('automations/x/automation.md', '---\ntriggers: [{provider: github, event: nope}]\n---\nGo.'))[0].message, /unknown github event/);
  assert.match(errors(withFile('automations/x/automation.md', '---\ntriggers: [{provider: schedule, event: cron_fired, schedule: {cron: "61 * * * *"}}]\n---\nGo.'))[0].message, /cron/);
  assert.match(errors(withFile('agents/second/agent.md', '---\nagentType: FOREMAN\n---\nAlso foreman.'))[0].message, /only one agent can be the foreman/);
  assert.match(errors(withFile('factory.yaml', 'schemaVersion: v1alpha1\nname: x\nrepositories: []\nagentDefaults: {model: auto, harness: {type: claude, model: m}, runner: local}\n'))[0].message, /mutually exclusive/);
});

test('scorers need a passing and a failing label', () => {
  const bad = '---\nagents: [implement]\nlabels: [{value: a, score: 1}]\npassingScore: 1\nmodel: m\n---\nRubric.';
  assert.match(errors(withFile('scorers/tests-run/scorer.md', bad))[0].message, /below passingScore/);
});

test('execution settings inherit agentDefaults -> agent -> automation', () => {
  const files = withFile('factory.yaml', 'schemaVersion: v1alpha1\nname: demo\nrepositories: []\nsecrets: [SHARED]\nagentDefaults: {model: auto, runner: local, secrets: [DEFAULT_ONLY]}\n')
    .filter((f) => f.path !== 'agents/review/agent.md')
    .concat({ path: 'agents/review/agent.md', content: '---\nagentType: REVIEW\nharness: {type: claude, model: claude-sonnet-5-5, reasoningLevel: high}\nsecrets: [REVIEW_TOKEN]\n---\nReview.' });
  const def = loadDefinition(files).definition!;
  const review = resolveExecution(def, def.agents.find((a) => a.name === 'review')!);
  assert.deepEqual([review.harness, review.model, review.effort, review.runner], ['claude', 'claude-sonnet-5-5', 'high', 'local']);
  assert.deepEqual(review.secrets, ['SHARED', 'REVIEW_TOKEN']);
  const impl = resolveExecution(def, def.agents.find((a) => a.name === 'implement')!);
  assert.deepEqual([impl.harness, impl.model, impl.secrets], ['oz', 'auto', ['SHARED', 'DEFAULT_ONLY']]);
});

test('only the foreman can dispatch agents unless spawnableBy says otherwise', () => {
  const def = loadDefinition(withFile('agents/review/agent.md', '---\nagentType: REVIEW\nspawnableBy: [implement]\n---\nReview.')).definition!;
  const by = (n: string) => spawnableAgents(def, def.agents.find((a) => a.name === n)!).map((a) => a.name).sort();
  assert.deepEqual(by('foreman'), ['implement', 'spec', 'triage']);
  assert.deepEqual(by('implement'), ['review']);
  assert.deepEqual(by('triage'), []);
});

test('schedules', () => {
  assert.equal(parseEvery('@every 1h30m'), 5_400_000);
  assert.equal(validateCron('0 9 * * 1-5'), null);
  assert.equal(validateCron('@daily'), null);
  assert.ok(validateCron('0 9 * *'));
  assert.equal(nextFire('0 9 * * *', new Date('2026-01-01T10:00:00Z'))!.toISOString(), '2026-01-02T09:00:00.000Z');
  assert.equal(nextFire('@every 15m', new Date('2026-01-01T10:00:00Z'))!.toISOString(), '2026-01-01T10:15:00.000Z');
});

test('model ids map onto Claude models', () => {
  const cfg = loadConfig({ configFile: '/nonexistent' }, {});
  assert.deepEqual(resolveModel(cfg, 'auto'), { model: 'claude-opus-5-5', effort: undefined });
  assert.deepEqual(resolveModel(cfg, 'auto-efficient'), { model: 'claude-opus-5-5', effort: undefined });
  assert.deepEqual(resolveModel(cfg, 'claude-5-5-sonnet-high'), { model: 'claude-sonnet-5-5', effort: 'high' });
  assert.deepEqual(resolveModel(cfg, 'claude-5-opus-xhigh-fast'), { model: 'claude-opus-5', effort: 'xhigh' });
  assert.deepEqual(resolveModel(cfg, 'claude-haiku-5-5'), { model: 'claude-haiku-5-5', effort: undefined });
});
