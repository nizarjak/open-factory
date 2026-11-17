import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unifiedDiff } from '../src/core/diff.js';
import { computeResults } from '../src/core/improve.js';
import type { BenchmarkRun, BenchmarkTrial } from '../src/core/types.js';
import { loadDefinition } from '../src/definition/load.js';

test('unified diff of a changed, a new and a deleted file', () => {
  const changed = unifiedDiff('a.md', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n', 'one\ntwo\nthree\nfour\nFIVE\nsix\nseven\neight\n');
  assert.match(changed, /^diff --git a\/a\.md b\/a\.md\n--- a\/a\.md\n\+\+\+ b\/a\.md\n@@ -2,7 \+2,7 @@\n two\n three\n four\n-five\n\+FIVE\n six\n seven\n eight$/);
  assert.match(unifiedDiff('n.md', undefined, 'hello\n'), /new file mode[\s\S]*--- \/dev\/null\n\+\+\+ b\/n\.md\n@@ -0,0 \+1,1 @@\n\+hello$/);
  assert.match(unifiedDiff('d.md', 'bye\n', undefined), /deleted file mode[\s\S]*\+\+\+ \/dev\/null\n@@ -1,1 \+0,0 @@\n-bye$/);
  assert.equal(unifiedDiff('same.md', 'x', 'x'), '');
});

const trial = (configuration: string, task: string, rep: number, correct: boolean | null, cost: number, state: BenchmarkTrial['state'] = 'SUCCEEDED'): BenchmarkTrial => ({
  id: `${configuration}-${task}-${rep}`, benchmarkRunId: 'b', factoryUid: 'f', configuration, task, taskTitle: task, repetitionIndex: rep, runId: 'r', taskId: 'w', state, attempts: [],
  agentRuns: 1, wallTimeS: 10, inputTokens: 100, outputTokens: 10, spend: { executionUsd: cost, judgingUsd: 0.01, combinedUsd: cost + 0.01 },
  scoring: [correct === null
    ? { scorer: 'Correctness', kind: 'benchmark_task_correctness', state: 'not_scoreable' }
    : { scorer: 'Correctness', kind: 'benchmark_task_correctness', state: 'scored', score: correct ? 1 : 0, label: correct ? 'correct' : 'incorrect', outcome: correct ? 'pass' : 'fail' }],
});
const run = (state: BenchmarkRun['state']): BenchmarkRun => ({
  id: 'b', factoryUid: 'f', suite: 's', suiteName: 'S', agent: 'implement', scopeMode: 'agent', state, configurations: [{ name: 'A', agents: [] }, { name: 'B', agents: [] }], repetitionCount: 2,
  scorerSelection: { mode: 'all_applicable', scorers: [] }, scorers: [{ name: 'Correctness', kind: 'benchmark_task_correctness', labels: ['correct', 'incorrect'] }],
  tasks: [{ slug: 't1', title: 't1', prompt: '', successCriteria: '', tags: [] }, { slug: 't2', title: 't2', prompt: '', successCriteria: '', tags: [] }],
  execution: { plannedTotal: 8, pending: 0, running: 0, succeeded: 8, blocked: 0, failed: 0, cancelled: 0, completed: 8 },
  scoring: { total: 8, scored: 8, pending: 0, finishedUnscored: 0, notScoreable: 0 }, createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:00Z',
});

test('benchmark results: scorer means are per task cell, and recommendations need a real difference', () => {
  const trials = [
    // A: t1 passes twice, t2 passes once in two; one extra failed trial is not scoreable.
    trial('A', 't1', 0, true, 0.4), trial('A', 't1', 1, true, 0.4), trial('A', 't2', 0, true, 0.4), trial('A', 't2', 1, false, 0.4),
    // B: cheaper, but only t1 passes.
    trial('B', 't1', 0, true, 0.1), trial('B', 't1', 1, true, 0.1), trial('B', 't2', 0, false, 0.1), trial('B', 't2', 1, null, 0.1, 'FAILED'),
  ];
  const r = computeResults(run('COMPLETED'), trials);
  const [a, b] = r.configurations;
  assert.equal(a.scorers.Correctness.mean, 0.75, 'mean of the task cells 1.0 and 0.5');
  assert.deepEqual([a.scorers.Correctness.pass, a.scorers.Correctness.fail, a.scorers.Correctness.passRate], [3, 1, 0.75]);
  assert.equal(b.scorers.Correctness.mean, 0.5);
  assert.deepEqual(b.scorers.Correctness.labels, { correct: 2, incorrect: 1 });
  assert.equal(b.execution.failed, 1);
  assert.ok(Math.abs(b.avgCostUsdPerTrial! - 0.1) < 1e-9, 'averages cover succeeded trials');
  assert.equal(r.cells.find((c) => c.configuration === 'A' && c.task === 't2')!.mean, 0.5);
  assert.deepEqual(r.recommendations.map((x) => [x.kind, x.configuration]), [['overall', 'A'], ['lowest_cost', 'B'], ['most_efficient', 'B']]);
  assert.equal(r.provisional, false);
  assert.equal(r.elapsedS, 60);
  assert.ok(Math.abs(r.spend.combinedUsd - 2.08) < 1e-9);

  const tie = computeResults(run('RUNNING'), [trial('A', 't1', 0, true, 0), trial('B', 't1', 0, true, 0)]);
  assert.deepEqual(tie.recommendations, [], 'no recommendation when configurations do not differ');
  assert.equal(tie.provisional, true);
});

test('benchmark and self-improvement definition files are validated', () => {
  const base = [
    { path: 'factory.yaml', content: 'schemaVersion: v1alpha1\nname: x\nrepositories: [{owner: a, name: b}]\nagentDefaults: {model: auto}\n' },
    { path: 'agents/foreman/agent.md', content: '---\nagentType: FOREMAN\n---\nLead.' },
  ];
  const errs = (extra: { path: string; content: string }[]) => loadDefinition([...base, ...extra]).diagnostics.filter((d) => d.severity === 'error').map((d) => d.message);
  const task = { path: 'benchmarks/s/tasks/t.yaml', content: 'title: T\nprompt: P\nsuccessCriteria: C\nstartingRepoRefs: ["github.com:a/b@0123456789abcdef0123456789abcdef01234567"]\n' };
  const ok = loadDefinition([...base, { path: 'benchmarks/s/suite.yaml', content: 'name: S\nscope_mode: task\ntasks: [t]\n' }, task, { path: 'self-improvement/agent.md', content: '---\nmodel: claude-haiku-5-5\n---\nBe brief.' }]);
  assert.deepEqual(ok.diagnostics.filter((d) => d.severity === 'error'), []);
  assert.deepEqual(ok.definition!.benchmarks[0].tasks[0].refs, { 'a/b': '0123456789abcdef0123456789abcdef01234567' });
  assert.equal(ok.definition!.selfImprovement!.guidance, 'Be brief.');
  assert.match(errs([{ path: 'benchmarks/s/suite.yaml', content: 'name: S\nagent: foreman\nscope_mode: task\n' }])[0], /exactly one of `agent` or `scope_mode: task`/);
  assert.match(errs([{ path: 'benchmarks/s/suite.yaml', content: 'name: S\nagent: foreman\ntasks: [missing]\n' }])[0], /task "missing" has no file/);
  assert.match(errs([{ path: 'benchmarks/s/suite.yaml', content: 'name: S\nagent: ghost\n' }])[0], /agent "ghost"/);
  assert.match(errs([{ path: 'benchmarks/s/suite.yaml', content: 'name: S\nagent: foreman\ntasks: [t]\n' }, { ...task, content: task.content.replace('a/b', 'other/repo') }])[0], /not one of the factory's repositories/);
  assert.match(errs([{ path: 'agents/self-improvement/agent.md', content: 'Mine.' }])[0], /reserved/);
  assert.match(errs([{ path: 'scorers/s/scorer.md', content: '---\nscope_mode: task\nagents: [foreman]\nlabels: [{value: a, score: 1}, {value: b, score: 0}]\npassingScore: 1\n---\nR.' }])[0], /exactly one of `agents` or `scope_mode: task`/);
});
