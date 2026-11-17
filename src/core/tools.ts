/**
 * The tools a running agent uses to act on the factory: dispatching other agents, the human
 * gates, and task bookkeeping. Served to agents over MCP (see server/mcp.ts) and called
 * directly by the mock harness.
 *
 * `report_pr` and `complete_task` are the names Warp's own agents use (see the default foreman
 * prompt and the GitHub skill in warp-factory-examples). The rest are this project's: Warp does
 * not publish the tools its harness gives agents for dispatching, questions and hand-offs.
 */
import { type Definition, type LoadedAgent, spawnableAgents } from '../definition/load.js';
import { agentFor } from './agents.js';
import type { Engine } from './engine.js';
import type { RunRecord } from './store.js';
import type { AgentType, Artifact, Stage } from './types.js';
import { STAGES, TERMINAL_STAGES as TERMINAL } from './types.js';

type Args = Record<string, any>;
interface Ctx { engine: Engine; run: RunRecord; def: Definition; agent: LoadedAgent }

export interface ToolDef {
  name: string;
  /** One line for the system prompt. */
  summary: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** root: only the run that owns the work item. spawn: only agents allowed to dispatch others. */
  scope: 'all' | 'root' | 'spawn';
  /** Offered only when this integration is connected to the factory. */
  needs?: 'slack' | 'tracker';
  handler(ctx: Ctx, args: Args): Promise<unknown>;
}

const STAGE_FOR_AGENT: Partial<Record<AgentType, Stage>> = { TRIAGE: 'TRIAGE', SPEC: 'SPEC', IMPLEMENT: 'IMPLEMENT', REVIEW: 'REVIEW', VERIFY: 'REVIEW' };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description: string) => ({ type: 'string', description });
const fail = (message: string): never => {
  throw new Error(message);
};
const END_TURN = 'End your turn now; you will receive a message when there is something to act on.';

async function advance(ctx: Ctx, stage: Stage | undefined) {
  if (!stage) return;
  const wi = await ctx.engine.store.tasks.get(ctx.run.taskId);
  if (wi && !TERMINAL.includes(wi.stage)) await ctx.engine._setStage(wi, stage);
}

function checkMetadata(meta: Record<string, unknown>): Record<string, string> {
  const entries = Object.entries(meta);
  if (entries.length > 20) fail('a run can carry at most 20 metadata keys');
  for (const [k, v] of entries) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(k)) fail(`invalid metadata key "${k}"`);
    if (typeof v !== 'string' || Buffer.byteLength(v) > 256 || v.includes('\0')) fail(`metadata value for "${k}" must be a string of at most 256 bytes`);
  }
  return meta as Record<string, string>;
}

function repoName(def: Definition, repo: string | undefined): string | undefined {
  if (!repo) return def.factory.repositories.length === 1 ? `${def.factory.repositories[0].owner}/${def.factory.repositories[0].name}` : undefined;
  const hit = def.factory.repositories.find((r) => `${r.owner}/${r.name}` === repo || r.name === repo.replace(/^\.\//, ''));
  return hit ? `${hit.owner}/${hit.name}` : repo;
}

const TOOLS: ToolDef[] = [
  {
    name: 'run_agents', scope: 'spawn',
    summary: 'dispatch one or more factory agents on this task (asynchronous)',
    description: 'Starts child runs for configured factory agents. The runs execute asynchronously and report back to you as messages when they finish.',
    inputSchema: obj({
      summary: str('Why you are dispatching these agents.'),
      base_prompt: str('Text prepended to every child prompt.'),
      metadata: { type: 'object', description: 'String key/values applied to every child run (exposed as FACTORY_METADATA_* env vars).', additionalProperties: { type: 'string' } },
      agent_run_configs: {
        type: 'array', minItems: 1, maxItems: 8,
        items: obj({
          agent: str('Name of the factory agent to run.'),
          name: str('Label for this child run.'),
          prompt: str('The complete brief for this agent.'),
          metadata: { type: 'object', additionalProperties: { type: 'string' } },
        }, ['agent', 'prompt']),
      },
    }, ['agent_run_configs']),
    async handler(ctx, a) {
      const allowed = spawnableAgents(ctx.def, ctx.agent);
      const configs: Args[] = Array.isArray(a.agent_run_configs) ? a.agent_run_configs : fail('agent_run_configs must be a non-empty list');
      if (configs.length === 0 || configs.length > 8) fail('dispatch between 1 and 8 agents per call');
      const wi = (await ctx.engine.store.tasks.get(ctx.run.taskId))!;
      const plan = configs.map((c) => {
        const name = c.agent ?? c.agent_identity_uid;
        const target = allowed.find((x) => x.name === name) ?? fail(`agent "${name}" cannot be dispatched by you. Available: ${allowed.map((x) => x.name).join(', ') || '(none)'}`);
        if (!c.prompt?.trim()) fail(`the brief for "${name}" is empty`);
        return { target, label: c.name as string | undefined, prompt: [a.base_prompt, c.prompt].filter(Boolean).join('\n\n'), metadata: checkMetadata({ ...ctx.run.metadata, ...(a.metadata ?? {}), ...(c.metadata ?? {}) }) };
      });
      const runs = [];
      for (const p of plan) {
        const child = await ctx.engine._createRun({
          uid: ctx.run.factoryUid, taskId: ctx.run.taskId, agent: p.target, prompt: p.prompt, title: p.label ?? `${p.target.name}: ${wi.title}`,
          parentRunId: ctx.run.id, metadata: p.metadata, source: ctx.run.source, automation: undefined, pins: ctx.run.pins, refs: ctx.run.refs,
        });
        runs.push({ run_id: child.id, agent: p.target.name, name: p.label });
      }
      await advance(ctx, plan.map((p) => STAGE_FOR_AGENT[p.target.agentType]).find(Boolean));
      return { runs, next: END_TURN };
    },
  },
  {
    name: 'send_message', scope: 'spawn',
    summary: 'continue the conversation of a run you dispatched (revisions, answers, follow-ups)',
    description: 'Sends a follow-up message to a run you dispatched earlier. The run keeps its context and reports back when it finishes again.',
    inputSchema: obj({ run_id: str('ID of a run you dispatched.'), message: str('The message.') }, ['run_id', 'message']),
    async handler(ctx, a) {
      const target = await ctx.engine.store.runs.get(String(a.run_id));
      if (!target || target.parentRunId !== ctx.run.id) fail(`run "${a.run_id}" is not one of your dispatched runs`);
      if (!a.message?.trim()) fail('message is empty');
      await ctx.engine._post(target!.id, `run ${ctx.run.id} · agent "${ctx.run.agentName}"`, a.message);
      await advance(ctx, STAGE_FOR_AGENT[target!.agentType]);
      return { delivered: true, next: END_TURN };
    },
  },
  {
    name: 'get_run', scope: 'all',
    summary: 'read the state and latest report of a run on this task',
    description: 'Returns the state and most recent result of a run that belongs to this task.',
    inputSchema: obj({ run_id: str('Run ID.') }, ['run_id']),
    async handler(ctx, a) {
      const r = await ctx.engine.store.runs.get(String(a.run_id));
      if (!r || r.taskId !== ctx.run.taskId) fail(`run "${a.run_id}" is not part of this task`);
      return { run_id: r!.id, agent: r!.agentName, state: r!.state, turns: r!.turns, result: r!.result, error: r!.error };
    },
  },
  {
    name: 'get_task', scope: 'all',
    summary: 'read the task: stage, runs, open human gates, recorded outputs',
    description: 'Returns the current state of the task you are working on.',
    inputSchema: obj({}),
    async handler(ctx) {
      const s = ctx.engine.store;
      const wi = (await s.tasks.get(ctx.run.taskId))!;
      return {
        uid: wi.id, id: wi.id, title: wi.title, description: wi.description, stage: wi.stage, request: wi.prompt, ticket_ref: wi.ticketRef, ticket_url: wi.ticketUrl,
        runs: (await s.runs.list({ taskId: wi.id })).map((r) => ({ run_id: r.id, agent: r.agentName, state: r.state, parent: r.parentRunId, report: r.result?.slice(0, 600) })),
        waiting_on_human: (await s.attention.list({ taskId: wi.id, status: 'OPEN' })).map((x) => ({ kind: x.kind, title: x.title })),
        artifacts: (await s.artifacts.list({ taskId: wi.id })).map((x) => ({ id: x.id, kind: x.kind, title: x.title, url: x.url, repo: x.repo, branch: x.branch, path: x.path, state: x.state })),
      };
    },
  },
  {
    name: 'report_artifact', scope: 'all',
    summary: 'record a branch, pull request or spec you produced so people can find and review it',
    description: 'Records an output of your work on the task. Use kind "branch" for commits on a branch (give repo, branch and the base it forked from), "pull_request" for an opened PR (give url), "spec" for a spec document (give repo, branch and path).',
    inputSchema: obj({
      kind: { type: 'string', enum: ['pull_request', 'branch', 'spec', 'link'] },
      title: str('Short human-readable title.'),
      url: str('URL of the pull request or link.'),
      repo: str('Repository, as owner/name or the checkout directory name.'),
      branch: str('Branch holding the work.'),
      base: str('Branch or commit the work is based on.'),
      path: str('Path of the spec file inside the repository.'),
    }, ['kind']),
    async handler(ctx, a) {
      const kind = ({ pull_request: 'PULL_REQUEST', branch: 'BRANCH', spec: 'SPEC', link: 'LINK' } as Record<string, Artifact['kind']>)[a.kind] ?? fail(`unknown artifact kind "${a.kind}"`);
      const repo = repoName(ctx.def, a.repo);
      if ((kind === 'PULL_REQUEST' || kind === 'LINK') && !a.url) fail('url is required for this kind');
      if (kind === 'BRANCH' && !(repo && a.branch)) fail('repo and branch are required for kind "branch"');
      if (kind === 'SPEC' && !a.path && !a.url) fail('give the spec path (with repo and branch) or a url');
      const art = await ctx.engine._artifact(ctx.run, { kind, title: a.title ?? a.url ?? a.path ?? `${repo}@${a.branch}`, url: a.url, repo, branch: a.branch, base: a.base, path: a.path });
      return { artifact_id: art.id };
    },
  },
  {
    name: 'report_pr', scope: 'all',
    summary: 'record a pull request as soon as it exists, so it shows up as an output of the task',
    description: 'Records a pull or merge request you opened or adopted. Call it right after the request exists and before labeling it: an event about a pull request that is not yet reported starts a duplicate task instead of continuing yours.',
    inputSchema: obj({ url: str('HTTPS URL of the pull request.'), branch: str('Its head branch.'), title: str('Title of the pull request.') }, ['url']),
    async handler(ctx, a) {
      const url = String(a.url ?? '').trim();
      if (!/^https?:\/\//.test(url)) fail('url must be the HTTPS URL of the pull request');
      const art = await ctx.engine._artifact(ctx.run, { kind: 'PULL_REQUEST', title: a.title?.trim() || url, url, branch: a.branch?.trim() || undefined, repo: repoName(ctx.def, undefined) });
      return { artifact_id: art.id };
    },
  },
  {
    name: 'post_update', scope: 'root',
    summary: 'post a short progress update to the requester without ending your turn',
    description: 'Posts a progress update to the requester\'s thread. Use it to acknowledge new work and when a step takes long.',
    inputSchema: obj({ message: str('The update, written for the requester.') }, ['message']),
    async handler(ctx, a) {
      if (!a.message?.trim()) fail('message is empty');
      await ctx.engine._say(ctx.run.taskId, 'agent', ctx.run.agentName, 'update', a.message.trim(), ctx.run.id);
      return { posted: true };
    },
  },
  {
    name: 'ask_human', scope: 'root',
    summary: 'ask the requester a question and pause until they answer (human gate)',
    description: 'Asks a person a question. The task waits; the answer arrives as a new message.',
    inputSchema: obj({ question: str('The question, with the context needed to answer it.'), options: { type: 'array', items: { type: 'string' }, description: 'Suggested answers, if the choice is among a few.' } }, ['question']),
    async handler(ctx, a) {
      const q = String(a.question ?? '').trim() || fail('question is empty');
      const first = q.split('\n')[0];
      await ctx.engine._attention(ctx.run, 'QUESTION', first.length > 140 ? `${first.slice(0, 137)}…` : first, q, { options: Array.isArray(a.options) && a.options.length ? a.options.map(String) : undefined });
      await ctx.engine._say(ctx.run.taskId, 'agent', ctx.run.agentName, 'question', q, ctx.run.id);
      return { asked: true, next: END_TURN };
    },
  },
  {
    name: 'request_spec_approval', scope: 'root',
    summary: 'submit a spec for human approval and pause implementation until it is approved (human gate)',
    description: 'Presents a spec to a person for approval. Do not start implementation until the approval message arrives.',
    inputSchema: obj({
      title: str('Title of the spec.'),
      summary: str('What the spec proposes and the decisions the approver should check.'),
      spec_markdown: str('The spec itself, in Markdown, so it can be read without opening the repository.'),
      pull_request_url: str('Draft pull request containing the spec, if any.'),
      repo: str('Repository holding the spec file.'), branch: str('Branch holding the spec file.'), path: str('Path of the spec file.'),
    }, ['title', 'summary']),
    async handler(ctx, a) {
      if (!a.title?.trim() || !a.summary?.trim()) fail('title and summary are required');
      const artifactIds: string[] = [];
      const links: { label: string; url: string }[] = [];
      if (a.pull_request_url) {
        artifactIds.push((await ctx.engine._artifact(ctx.run, { kind: 'PULL_REQUEST', title: `Spec: ${a.title}`, url: a.pull_request_url, draft: true })).id);
        links.push({ label: 'Draft pull request', url: a.pull_request_url });
      }
      if (a.path) artifactIds.push((await ctx.engine._artifact(ctx.run, { kind: 'SPEC', title: a.title, repo: repoName(ctx.def, a.repo), branch: a.branch, path: a.path })).id);
      await ctx.engine._attention(ctx.run, 'SPEC_REVIEW', a.title.trim(), [a.summary.trim(), a.spec_markdown?.trim()].filter(Boolean).join('\n\n---\n\n'), { links, artifactIds });
      await advance(ctx, 'SPEC');
      await ctx.engine._say(ctx.run.taskId, 'agent', ctx.run.agentName, 'question', `Spec ready for your approval: ${a.title.trim()}\n\n${a.summary.trim()}`, ctx.run.id);
      return { submitted: true, next: END_TURN };
    },
  },
  {
    name: 'handoff', scope: 'root',
    summary: 'hand the finished change to a person for review and merge (human gate)',
    description: 'Presents the finished change with its evidence to a person. The factory never merges; the task stays in REVIEW and is completed later, when you are told the change landed.',
    inputSchema: obj({
      summary: str('What changed, how it was validated, and any review findings that need human judgment.'),
      pull_request_urls: { type: 'array', items: { type: 'string' }, description: 'Pull requests to review.' },
    }, ['summary']),
    async handler(ctx, a) {
      const summary = String(a.summary ?? '').trim() || fail('summary is empty');
      for (const url of a.pull_request_urls ?? []) await ctx.engine._artifact(ctx.run, { kind: 'PULL_REQUEST', title: url, url });
      const arts = (await ctx.engine.store.artifacts.list({ taskId: ctx.run.taskId })).filter((x) => x.state === 'OPEN' && (x.kind === 'PULL_REQUEST' || x.kind === 'BRANCH'));
      const wi = (await ctx.engine.store.tasks.get(ctx.run.taskId))!;
      for (const old of (await ctx.engine.store.attention.list({ taskId: wi.id, status: 'OPEN' })).filter((x) => x.kind === 'PR_REVIEW')) {
        ctx.engine.emit({ type: 'attention', item: await ctx.engine.store.attention.update(old.id, { status: 'RESOLVED', resolvedAt: new Date().toISOString(), resolution: { action: 'dismiss', by: 'factory' } }) });
      }
      await ctx.engine._attention(ctx.run, 'PR_REVIEW', `Ready for review: ${wi.title}`, summary, {
        artifactIds: arts.map((x) => x.id), links: arts.filter((x) => x.url).map((x) => ({ label: x.title, url: x.url! })),
      });
      await advance(ctx, 'REVIEW');
      await ctx.engine._say(wi.id, 'agent', ctx.run.agentName, 'handoff', summary, ctx.run.id);
      return { handed_off: true, artifacts: arts.length, next: END_TURN };
    },
  },
  {
    name: 'update_task', scope: 'root',
    summary: 'set the task stage, title or description',
    description: `Updates the task. Stages: ${STAGES.join(', ')}. Stages also advance automatically when you dispatch stage agents.`,
    inputSchema: obj({ stage: { type: 'string', enum: STAGES }, title: str('New title.'), description: str('One-paragraph description of the work.'), summary: str('Deprecated name of `description`.') }),
    async handler(ctx, a) {
      let wi = (await ctx.engine.store.tasks.get(ctx.run.taskId))!;
      if (a.stage && !STAGES.includes(a.stage)) fail(`unknown stage "${a.stage}"`);
      const description = (a.description ?? a.summary)?.trim();
      if (a.title || description) {
        wi = await ctx.engine.store.tasks.update(wi.id, { title: a.title?.trim() || wi.title, description: description || wi.description, updatedAt: new Date().toISOString() });
        ctx.engine.emit({ type: 'task', task: wi });
      }
      if (a.stage) wi = await ctx.engine._setStage(wi, a.stage);
      return { stage: wi.stage, title: wi.title };
    },
  },
  {
    name: 'complete_task', scope: 'root',
    summary: 'close the task once the change has landed (or the request is fully answered)',
    description: 'Moves the task to its terminal COMPLETE stage. Idempotent, and it only ever sets COMPLETE. Nothing else completes a task, so call it whenever you close work out.',
    inputSchema: obj({ run_id: str('Your own run ID.'), summary: str('Final one-paragraph summary.') }),
    async handler(ctx, a) {
      let wi = (await ctx.engine.store.tasks.get(ctx.run.taskId))!;
      if (a.run_id && a.run_id !== ctx.run.id) fail('run_id must be your own run id');
      if (a.summary?.trim()) wi = await ctx.engine.store.tasks.update(wi.id, { description: a.summary.trim() });
      wi = await ctx.engine._setStage(wi, 'COMPLETE');
      return { stage: wi.stage };
    },
  },
];
// Integration-provided tools: as in Warp, agents of a factory with Slack connected can read and
// post there without a separate Slack MCP server. The app has to be in the channel.
TOOLS.push(
  {
    name: 'slack_read_thread', scope: 'all', needs: 'slack',
    summary: 'read the messages of a Slack thread the factory\'s app can access',
    description: 'Returns the messages of a Slack thread, oldest first.',
    inputSchema: obj({ channel: str('Channel ID, e.g. C0123456789.'), thread_ts: str('Timestamp of the thread\'s first message.') }, ['channel', 'thread_ts']),
    handler: (ctx, a) => ctx.engine.slack.readThread(ctx.run.factoryUid, String(a.channel), String(a.thread_ts)),
  },
  {
    name: 'slack_read_channel', scope: 'all', needs: 'slack',
    summary: 'read recent messages of a Slack channel the factory\'s app has joined',
    description: 'Returns the most recent messages of a Slack channel, newest first.',
    inputSchema: obj({ channel: str('Channel ID or name.'), limit: { type: 'integer', minimum: 1, maximum: 100 } }, ['channel']),
    handler: (ctx, a) => ctx.engine.slack.readChannel(ctx.run.factoryUid, String(a.channel), Number(a.limit) || 30),
  },
  {
    name: 'slack_post_message', scope: 'all', needs: 'slack',
    summary: 'post a message to a Slack channel, or reply in a thread',
    description: 'Posts a message as the factory\'s Slack app: a new top-level message, or a reply when thread_ts is given. Slack mrkdwn formatting. The app must be a member of the channel.',
    inputSchema: obj({ channel: str('Channel ID or name.'), text: str('The message.'), thread_ts: str('Reply in this thread instead of posting a new message.') }, ['channel', 'text']),
    handler: (ctx, a) => ctx.engine.slack.post(ctx.run.factoryUid, String(a.channel), String(a.text ?? ''), a.thread_ts ? String(a.thread_ts) : undefined),
  },
);

// Memory shared by the factory's agents.
TOOLS.push(
  {
    name: 'memory_search', scope: 'all',
    summary: 'search what the factory\'s agents have recorded across earlier tasks',
    description: 'Returns the memories most relevant to a query, best first.',
    inputSchema: obj({ query: str('What you want to know.'), limit: { type: 'integer', minimum: 1, maximum: 20 } }, ['query']),
    async handler(ctx, a) {
      const hits = await ctx.engine.memory.search(ctx.run.factoryUid, String(a.query ?? ''), Number(a.limit) || 5);
      return { memories: hits.map((h) => ({ id: h.memory.id, title: h.memory.title, text: h.memory.text, store: h.store, tags: h.memory.tags, recorded_at: h.memory.createdAt, relevance: Math.round(h.score * 100) / 100 })) };
    },
  },
  {
    name: 'memory_write', scope: 'all',
    summary: 'record something durable for future tasks (a convention, a pitfall, how to build or test)',
    description: 'Adds a memory every agent of the factory can recall later. A few self-contained sentences; no details of this one task and never secrets.',
    inputSchema: obj({ text: str('The memory.'), title: str('A short label.'), tags: { type: 'array', items: { type: 'string' } }, store: str('UID of an attached team store to write to instead of the factory\'s own.') }, ['text']),
    async handler(ctx, a) {
      const m = await ctx.engine.memory.write(ctx.run.factoryUid, { text: String(a.text ?? ''), title: a.title, tags: Array.isArray(a.tags) ? a.tags : undefined, storeUid: a.store, runId: ctx.run.id, agent: ctx.run.agentName });
      return { id: m.id, recorded: true };
    },
  },
);

// The connected issue tracker (Linear or Jira): one set of tools, whichever it is.
TOOLS.push(
  {
    name: 'tracker_get_issue', scope: 'all', needs: 'tracker',
    summary: 'read an issue from the connected issue tracker (Linear or Jira)',
    description: 'Returns an issue\'s title, description, status, labels and assignee; for Jira also its comments and the transitions available.',
    inputSchema: obj({ key: str('Issue key, e.g. ENG-42.') }, ['key']),
    handler: (ctx, a) => ctx.engine.trackers.getIssue(ctx.run.factoryUid, String(a.key)),
  },
  {
    name: 'tracker_create_issue', scope: 'all', needs: 'tracker',
    summary: 'create the tracking issue for this work in the connected issue tracker',
    description: 'Creates an issue and records it as the task\'s ticket when the task has none. Give the Linear team (key or name) or the Jira project key unless the factory is scoped to one.',
    inputSchema: obj({ title: str('Issue title.'), description: str('Issue description (Markdown for Linear, plain text for Jira).'), team: str('Linear team key or name.'), project: str('Jira project key.'), type: str('Jira issue type; defaults to Task.') }, ['title']),
    async handler(ctx, a) {
      const kind = ctx.engine.trackers.tracker(ctx.run.factoryUid)!;
      const issue = await ctx.engine.trackers.createIssue(ctx.run.factoryUid, { title: String(a.title ?? ''), description: a.description, team: a.team, project: a.project, type: a.type });
      const task = (await ctx.engine.store.tasks.get(ctx.run.taskId))!;
      // The task now has a real ticket instead of an ad-hoc reference.
      if (!task.ticketRef || task.ticketRef.startsWith('adhoc:')) ctx.engine.emit({ type: 'task', task: await ctx.engine.store.tasks.update(task.id, { ticketRef: `${kind}:${issue.key}`, ticketUrl: task.ticketUrl ?? issue.url, updatedAt: new Date().toISOString() }) });
      await ctx.engine._artifact(ctx.run, { kind: 'LINK', title: `${issue.key}: ${String(a.title).trim()}`, url: issue.url });
      return issue;
    },
  },
  {
    name: 'tracker_comment', scope: 'all', needs: 'tracker',
    summary: 'comment on an issue in the connected issue tracker',
    description: 'Posts a comment on an issue as the factory.',
    inputSchema: obj({ key: str('Issue key.'), body: str('The comment.') }, ['key', 'body']),
    handler: (ctx, a) => ctx.engine.trackers.comment(ctx.run.factoryUid, String(a.key), String(a.body ?? '')),
  },
  {
    name: 'tracker_set_status', scope: 'all', needs: 'tracker',
    summary: 'move an issue to another status in the connected issue tracker',
    description: 'Moves an issue to the named workflow state (Linear) or through the transition with that name (Jira).',
    inputSchema: obj({ key: str('Issue key.'), status: str('Target status, e.g. "In Progress" or "Done".') }, ['key', 'status']),
    handler: (ctx, a) => ctx.engine.trackers.setStatus(ctx.run.factoryUid, String(a.key), String(a.status ?? '')),
  },
  {
    name: 'tracker_link', scope: 'all', needs: 'tracker',
    summary: 'attach a pull request or other link to an issue in the connected issue tracker',
    description: 'Attaches a link to an issue, so the pull request or spec is reachable from the ticket.',
    inputSchema: obj({ key: str('Issue key.'), url: str('The link.'), title: str('What it is.') }, ['key', 'url']),
    handler: (ctx, a) => ctx.engine.trackers.link(ctx.run.factoryUid, String(a.key), String(a.url), String(a.title ?? a.url)),
  },
);

// Names used before work items were called tasks; definitions written then keep working.
const ALIASES: Record<string, string> = { get_work_item: 'get_task', update_work_item: 'update_task', complete_work_item: 'complete_task' };

export function toolsFor(def: Definition, agent: LoadedAgent, run: { parentRunId?: string }, caps: Set<string> = new Set()): ToolDef[] {
  const canSpawn = spawnableAgents(def, agent).length > 0;
  return TOOLS.filter((t) => (!t.needs || caps.has(t.needs)) && (t.scope === 'all' || (t.scope === 'root' && !run.parentRunId) || (t.scope === 'spawn' && canSpawn)));
}

/** `toolsFor` plus the deprecated aliases, which are callable but not advertised in the system prompt. */
export function callableTools(def: Definition, agent: LoadedAgent, run: { parentRunId?: string }, caps: Set<string> = new Set()): ToolDef[] {
  const tools = toolsFor(def, agent, run, caps);
  const aliases = Object.entries(ALIASES).flatMap(([alias, name]) => {
    const t = tools.find((x) => x.name === name);
    return t ? [{ ...t, name: alias, summary: `deprecated alias of ${name}`, description: `Deprecated alias of \`${name}\`. ${t.description}` }] : [];
  });
  return [...tools, ...aliases];
}

/** Executes a factory tool on behalf of a run. Throws with a message the agent can act on. */
export function callTool(engine: Engine, run: RunRecord, name: string, args: Args): Promise<unknown> {
  return engine.lock(async () => {
    const fresh = await engine.store.runs.get(run.id);
    if (!fresh || fresh.state === 'CANCELLED') throw new Error('this run was cancelled; stop working');
    const def = engine.defFor(fresh);
    const agent = agentFor(def, fresh.agentName) ?? fail(`agent "${fresh.agentName}" no longer exists`);
    const tool = callableTools(def, agent, fresh, engine.capabilities(fresh.factoryUid)).find((t) => t.name === name) ?? fail(`tool "${name}" is not available to this run`);
    return tool.handler({ engine, run: fresh, def, agent }, args ?? {});
  });
}
