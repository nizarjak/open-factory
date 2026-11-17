/**
 * A scripted harness for developing the factory itself. It follows the default workflow
 * (triage -> optional spec -> implement -> review -> handoff -> complete) without calling a
 * model, using the same factory tools over the same MCP endpoint as a real agent, and makes
 * real commits in the workspace so branches and diffs are exercised too.
 *
 * Request text steers it: mention "spec", "plan" or "design" to go through spec approval,
 * "ask me" to get a clarifying question first, "fail" to make the implement step fail.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { JudgeResult, TurnResult, TurnJob } from '../core/job.js';
import type { Harness, TurnContext } from './harness.js';
import { baseCommit, git } from './workspace.js';

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new Error('cancelled'));
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('cancelled')); }, { once: true });
  });

let rpcId = 0;
/** Calls a factory tool over MCP, exactly as a real agent's MCP client would. */
export async function mcpCall(mcp: { url: string; token: string }, name: string, args: unknown): Promise<any> {
  const res = await fetch(mcp.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${mcp.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json()) as any;
  if (body.error) throw new Error(body.error.message);
  const text = body.result?.content?.[0]?.text ?? '';
  if (body.result?.isError) throw new Error(text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

class Script {
  constructor(readonly job: TurnJob, readonly ctx: TurnContext) {}
  pause = () => sleep(this.ctx.cfg.harness.mockDelayMs, this.ctx.signal);
  async say(text: string) {
    this.ctx.emit({ type: 'assistant', text });
    await this.pause();
  }
  async tool(name: string, args: Record<string, unknown> = {}) {
    const id = `mock_${++rpcId}`;
    this.ctx.emit({ type: 'tool_call', tool: { id, name: `mcp__factory__${name}`, input: args } });
    await this.pause();
    try {
      const out = await mcpCall(this.job.mcp, name, args);
      this.ctx.emit({ type: 'tool_result', tool: { id, name: `mcp__factory__${name}`, output: typeof out === 'string' ? out : JSON.stringify(out, null, 2) } });
      return out;
    } catch (e) {
      this.ctx.emit({ type: 'tool_result', tool: { id, name: `mcp__factory__${name}`, output: (e as Error).message, isError: true } });
      throw e;
    }
  }
  async shell(label: string, fn: () => Promise<string>) {
    const id = `mock_${++rpcId}`;
    this.ctx.emit({ type: 'tool_call', tool: { id, name: 'Bash', input: { command: label } } });
    await this.pause();
    const output = await fn();
    this.ctx.emit({ type: 'tool_result', tool: { id, name: 'Bash', output } });
    return output;
  }
  repo() {
    const r = this.job.workspace.repositories[0];
    return r ? { ...r, dir: path.join(this.ctx.cwd, r.name), full: `${r.owner}/${r.name}` } : undefined;
  }
  async commit(dir: string, file: string, content: string, message: string, append = false) {
    const abs = path.join(dir, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (append) fs.appendFileSync(abs, content);
    else fs.writeFileSync(abs, content);
    return this.shell(`git add ${file} && git commit -m "${message}"`, async () => {
      await git(dir, 'add', file);
      return git(dir, '-c', 'user.name=Factory Mock', '-c', 'user.email=mock@factory.invalid', 'commit', '-m', message);
    });
  }
}

/** `- \`name\` (TYPE)` lines of the "Agents you can dispatch" section of the system prompt. */
function dispatchable(systemPrompt: string): Record<string, string> {
  const section = systemPrompt.split('## Agents you can dispatch')[1]?.split('\n## ')[0] ?? '';
  return Object.fromEntries([...section.matchAll(/^- `([^`]+)` \(([A-Z]+)\)/gm)].map((m) => [m[2], m[1]]));
}

/** Thrown out of a script when the turn is interrupted. */
class Interrupted extends Error {}

async function foreman(s: Script): Promise<string> {
  const { job } = s;
  const wi = await s.tool('get_task');
  // "take your time": a long turn that only ends when it is steered or interrupted (for trying live steering).
  if (/take your time/i.test(String(wi.request ?? '')) && !job.sessionId) {
    const steered: string[] = [];
    s.ctx.onSteer((text) => steered.push(text));
    for (let i = 0; i < 2000 && !steered.length; i++) {
      if (s.ctx.interrupt.aborted) throw new Interrupted();
      await sleep(10, s.ctx.signal);
    }
    return steered.length ? `Steered while working: ${steered.join(' / ')}` : 'Finished without being steered.';
  }
  const agents = dispatchable(job.systemPrompt);
  const request = String(wi.request ?? '').toLowerCase();
  const prompt = job.prompt;
  const runOf = (agent: string | undefined) => [...(wi.runs as any[])].reverse().find((r) => r.agent === agent && r.parent === job.runId);
  const dispatch = async (type: string, brief: string) => {
    await s.tool('run_agents', { summary: `Dispatch ${type.toLowerCase()}`, agent_run_configs: [{ agent: agents[type], name: `${type.toLowerCase()}: ${wi.title}`, prompt: `${brief}\n\nRequest, verbatim:\n${wi.request}` }] });
    return '';
  };
  const begin = async () => {
    if (agents.TRIAGE) return dispatch('TRIAGE', 'Investigate this request and report scope, complexity and open questions.');
    if (agents.IMPLEMENT) return dispatch('IMPLEMENT', 'Implement this request and report the branch.');
    await s.tool('complete_task', { summary: 'Answered directly.' });
    return `Here is what I found for "${wi.title}". (Mock foreman: no stage agents are configured, so I answered directly.)`;
  };
  const handoff = async (report: string) => {
    await s.tool('handoff', { summary: `The change for "${wi.title}" is ready for your review.\n\n${report}` });
    return 'The change is ready for your review. I will close this out once it lands.';
  };

  if (!job.sessionId) {
    await s.tool('post_update', { message: `On it — looking into "${wi.title}".` });
    if (request.includes('ask me')) {
      await s.tool('ask_human', { question: 'Before I start: should this be a minimal change, or should I also update the documentation?', options: ['Minimal change', 'Update the documentation too'] });
      return '';
    }
    return begin();
  }

  const finished = /agent "([^"]+)" (finished|FAILED|was cancelled)\]\n([\s\S]*)/.exec(prompt);
  if (finished) {
    const [, name, outcome, report] = finished;
    const type = Object.entries(agents).find(([, n]) => n === name)?.[0];
    if (outcome !== 'finished') {
      await s.tool('ask_human', { question: `The ${name} step did not finish (${report.trim().slice(0, 300)}). Should I retry it?`, options: ['Retry', 'Stop here'] });
      return '';
    }
    if (type === 'TRIAGE') {
      if (/\b(spec|plan|design)\b/.test(request) && agents.SPEC) return dispatch('SPEC', `Write a spec for this request.\n\nTriage findings:\n${report}`);
      if (agents.IMPLEMENT) return dispatch('IMPLEMENT', `Implement this request.\n\nTriage findings:\n${report}`);
      await s.tool('complete_task', { summary: report.slice(0, 400) });
      return report;
    }
    if (type === 'SPEC') {
      const spec = (wi.artifacts as any[]).find((a) => a.kind === 'SPEC');
      await s.tool('request_spec_approval', { title: `Spec: ${wi.title}`, summary: 'Please review the proposed behaviour and validation criteria.', spec_markdown: report, repo: spec?.repo, branch: spec?.branch, path: spec?.path });
      return '';
    }
    if (type === 'IMPLEMENT') {
      const reviewed = runOf(agents.REVIEW);
      if (agents.REVIEW && !reviewed) return dispatch('REVIEW', `Review the change on the work item branch.\n\nImplementation report:\n${report}`);
      return handoff(report);
    }
    if (type === 'REVIEW' || type === 'VERIFY') return handoff(`Review: ${report}`);
    return `${name} reported: ${report}`;
  }

  // A reply in the thread where the spec was presented: approval in words, or changes to make.
  if (/Reply on the spec review/i.test(prompt)) {
    if (/\b(approved?|lgtm|looks good|ship it|go ahead)\b/i.test(prompt.split('\n').slice(1).join('\n'))) return agents.IMPLEMENT ? dispatch('IMPLEMENT', 'The spec is approved. Implement it on the task branch.') : 'Approved.';
    if (runOf(agents.SPEC)) {
      await s.tool('send_message', { run_id: runOf(agents.SPEC).run_id, message: prompt });
      return '';
    }
  }
  if (/spec is approved/i.test(prompt)) return agents.IMPLEMENT ? dispatch('IMPLEMENT', 'The spec is approved. Implement it on the work item branch.') : 'Approved — there is no implement agent configured, so nothing further to do.';
  if (/Changes requested on the spec/i.test(prompt) && runOf(agents.SPEC)) {
    await s.tool('send_message', { run_id: runOf(agents.SPEC).run_id, message: prompt });
    return '';
  }
  if (/confirmed the change was merged|closed the change without merging|merged pull request|closed pull request/i.test(prompt)) {
    await s.tool('complete_task', { summary: `Closed out "${wi.title}".` });
    return 'All done — I have closed this out.';
  }
  if (/^\[[^\]]+\]\nAnswer to /m.test(prompt)) return begin();
  const impl = runOf(agents.IMPLEMENT);
  if (impl) {
    await s.tool('send_message', { run_id: impl.run_id, message: `Please revise the change:\n${prompt}` });
    return 'Got it — revising the change.';
  }
  return `Noted: ${prompt.replace(/^\[[^\]]*\]\n/, '').slice(0, 300)}`;
}

async function stageAgent(s: Script): Promise<string> {
  const { job } = s;
  const repo = s.repo();
  const title = /task `[^`]+`: "([^"]*)"/.exec(job.systemPrompt)?.[1] ?? job.taskId;
  const { branch } = job.workspace;
  const revision = !!job.sessionId;

  if (job.agentType === 'TRIAGE') {
    await s.say('Reading the request and checking the repository.');
    const head = repo ? await s.shell('git log --oneline -1', () => git(repo.dir, 'log', '--oneline', '-1').catch(() => '(empty repository)')) : '(no repository)';
    return `Scope: small, self-contained change. Complexity: low. Open questions: none.\nRepository: ${repo?.full ?? 'none'} at ${head}.`;
  }
  if (job.agentType === 'SPEC') {
    await s.say(revision ? 'Revising the spec.' : 'Drafting the spec.');
    const spec = `# ${title}\n\n## Behaviour\nThe change described in the request, kept to the smallest surface that satisfies it.\n\n## Technical approach\nOne focused commit on \`${branch}\`.\n\n## Validation\n- Existing checks pass.\n- The new behaviour is covered by a test or a documented manual check.\n${revision ? `\n## Revision notes\n${job.prompt.slice(0, 500)}\n` : ''}`;
    if (repo) {
      const file = `specs/${job.taskId}.md`;
      await s.commit(repo.dir, file, spec, `spec: ${title}`);
      await s.tool('report_artifact', { kind: 'spec', title: `Spec: ${title}`, repo: repo.full, branch, path: file });
    }
    return spec;
  }
  if (job.agentType === 'IMPLEMENT') {
    if (/\bfail\b/i.test(job.prompt) && !revision) throw new Error('mock implement agent was asked to fail');
    // "flaky": fails the first time a prompt is seen, then works.
    if (/\bflaky\b/i.test(job.prompt) && !flakySeen.has(job.prompt)) {
      flakySeen.add(job.prompt);
      throw new Error('mock implement agent failed once (flaky)');
    }
    await s.say(revision ? 'Applying the requested revision.' : 'Making the change.');
    if (!repo) return 'No repository is configured for this factory, so there is nothing to change. (Mock implement agent.)';
    await s.commit(repo.dir, 'FACTORY_CHANGELOG.md', `- ${title}${revision ? ' (revised)' : ''} — ${job.taskId}\n`, `${revision ? 'revise' : 'implement'}: ${title}`, true);
    await s.tool('report_artifact', { kind: 'branch', title, repo: repo.full, branch, base: baseCommit(s.ctx.cwd, repo.name) });
    const stat = await s.shell('git show --stat --oneline HEAD', () => git(repo.dir, 'show', '--stat', '--oneline', 'HEAD'));
    return `${revision ? 'Revised' : 'Implemented'} on branch \`${branch}\` of ${repo.full}.\nValidation: no test suite is configured in this mock run.\n\n${stat}`;
  }
  if (job.agentType === 'REVIEW' || job.agentType === 'VERIFY') {
    await s.say('Reviewing the change against the request.');
    if (repo) await s.shell('git log --oneline -3', () => git(repo.dir, 'log', '--oneline', '-3').catch(() => ''));
    return 'No blocking findings. The change matches the request and is limited to the expected files. Recommendation: accept.';
  }
  await s.say('Working on the request.');
  return `Done. (Mock ${job.agentName} agent; request was: ${job.prompt.slice(0, 200)})`;
}

/** The built-in self-improvement agent: edits the reviewed agent's instructions in ./factory-definition. */
async function selfImprovement(s: Script): Promise<string> {
  const { job } = s;
  if (/definition change was approved and applied|confirmed the change was merged/i.test(job.prompt)) {
    await s.tool('complete_task', { summary: 'The proposed fix was adopted.' });
    return 'The fix is in place; closing this out.';
  }
  const file = /instructions: `\.\/factory-definition\/([^`]+)`/.exec(job.prompt)?.[1] ?? /factory-definition\/(agents\/[^\s`]+agent\.md)/.exec(job.systemPrompt)?.[1];
  const runs = [...job.prompt.matchAll(/^### Run (\S+)/gm)].map((m) => m[1]);
  await s.say('Reading the failing runs and looking for what they have in common.');
  const abs = file ? path.join(s.ctx.cwd, 'factory-definition', file) : undefined;
  if (!abs || !fs.existsSync(abs)) {
    await s.tool('complete_task', { summary: 'No shared cause found.' });
    return 'The failures do not point at one cause I can fix. (Mock self-improvement agent: the agent file was not found.)';
  }
  const revision = !!job.sessionId;
  await s.shell(`edit factory-definition/${file}`, async () => {
    const heading = '\n\n## Lessons from scored runs\n';
    const text = fs.readFileSync(abs, 'utf8').trimEnd();
    const line = revision ? '- State explicitly when a check could not be run, and why.' : '- Run the repository\'s checks before reporting, and quote each command with its result.';
    fs.writeFileSync(abs, `${text}${text.includes(heading.trim()) ? '\n' : heading}${line}\n`);
    return `updated ${file}`;
  });
  return `The failing runs share one pattern: the agent reported without evidence that checks were run. I added an explicit instruction to \`${file}\`.\n\n**Regressions addressed**\n${runs.map((r) => `- ${r}`).join('\n') || '- (none listed)'}`;
}

const flakySeen = new Set<string>();

/** Scripted routing: the route whose description shares the most words with the request, when any does. */
function route(job: TurnJob): TurnResult['routed'] {
  const r = job.route;
  if (!r) return undefined;
  const words = (s: string) => new Set(s.toLowerCase().match(/[a-z]{4,}/g) ?? []);
  const asked = words(job.prompt);
  const scored = r.routes.map((x) => ({ x, n: [...words(`${x.label} ${x.description}`)].filter((w) => asked.has(w)).length })).sort((a, b) => b.n - a.n);
  return scored[0]?.n ? { label: scored[0].x.label, model: scored[0].x.model, effort: scored[0].x.effort } : undefined;
}

export const mockHarness: Harness = {
  async runTurn(job, ctx): Promise<TurnResult> {
    const s = new Script(job, ctx);
    const sessionId = job.sessionId ?? `mock-${job.runId}`;
    const routed = route(job);
    // A scorer's agent judge: look at the task through the factory tools, then give the scripted verdict.
    if (job.judge) {
      await s.tool('get_task', {});
      const verdict = await this.judge({ kind: 'judge', scoreId: '', harness: 'mock', model: job.model, system: '', prompt: job.prompt, labels: job.judge.labels }, { signal: ctx.signal, cfg: ctx.cfg });
      return { ok: true, result: JSON.stringify({ label: verdict.label, reasoning: 'Mock agent judge: read the run with its tools, then chose a label.' }), sessionId, costUsd: 0, inputTokens: 0, outputTokens: 0 };
    }
    try {
      const result = job.agentName === 'self-improvement' ? await selfImprovement(s) : job.agentType === 'FOREMAN' ? await foreman(s) : await stageAgent(s);
      return { ok: true, result, sessionId, routed, costUsd: 0, inputTokens: 0, outputTokens: 0 };
    } catch (e) {
      if (e instanceof Interrupted) return { ok: true, interrupted: true, result: '', sessionId };
      return { ok: false, error: ctx.signal.aborted ? 'the turn was cancelled' : (e as Error).message, sessionId };
    }
  },
  async judge(job): Promise<JudgeResult> {
    // Deterministic: pick a label from a checksum of the evidence so both passing and failing labels show up.
    let sum = 0;
    for (let i = 0; i < job.prompt.length; i += 7) sum = (sum + job.prompt.charCodeAt(i)) % 9973;
    const label = job.labels[sum % job.labels.length];
    return { ok: true, label, reasoning: `Mock judge: chose "${label}" without reading the transcript.` };
  },
};
