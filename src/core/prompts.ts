/** Text the control plane assembles for agents: the runtime section of system prompts and judge transcripts. */
import type { Definition, LoadedAgent, SkillDef } from '../definition/load.js';
import type { ScorerSpec } from './store.js';
import type { FactoryEvent } from './automations.js';
import type { Run, RunEvent, Task } from './types.js';

/** Branch every agent of a task works on. `workspaceId` is the task's UID unless it took over another task's workspace. */
export const taskBranch = (workspaceId: string) => `factory/${workspaceId.replace(/_/g, '-')}`;

export function buildSystemPrompt(opts: {
  def: Definition;
  agent: LoadedAgent;
  run: Run;
  task: Task;
  spawnable: LoadedAgent[];
  skills: SkillDef[];
  tools: { name: string; summary: string }[];
  /** The run has a browser to drive (the `browser` MCP server). */
  computerUse?: boolean;
  /** The memory section: how to use it and what was recalled for this request. */
  memory?: string[];
}): string {
  const { def, agent, run, task, spawnable, skills, tools } = opts;
  const f = def.factory;
  const isRoot = !run.parentRunId;
  const lines: string[] = [agent.instructions, '', '---', '', '# Factory runtime', ''];

  lines.push(
    `You are the \`${agent.name}\` agent (${agent.agentType.toLowerCase()}) of the "${f.name}" factory${f.alias ? ` (handle @${f.alias})` : ''}.`,
    `This is run \`${run.id}\` on task \`${task.id}\`: "${task.title}".`,
    '',
    '## Workspace',
  );
  if (f.repositories.length) {
    lines.push('Your working directory contains a checkout of each factory repository:');
    for (const r of f.repositories) lines.push(`- \`./${r.name}\` — ${r.owner}/${r.name}`);
    lines.push(
      `Each checkout is on the task's branch \`${taskBranch(task.workspaceId ?? task.id)}\`, shared by every agent working on this task. ` +
        'Commit your changes there. Never commit to, merge into, or push to the default branch, and never merge a pull request.',
    );
  } else {
    lines.push('This factory has no repositories; your working directory starts empty.');
  }

  lines.push('', '## Factory tools', 'Act on the factory through the `factory` MCP server (tools are named `mcp__factory__<tool>`):');
  for (const t of tools) lines.push(`- \`${t.name}\` — ${t.summary}`);

  if (isRoot) {
    lines.push(
      '',
      'You are the only agent that talks to the requester. The final message of each of your turns is posted to their thread, so write it for them: short, in one voice, no internal mechanics.',
      'Human gates pause the task until a person responds: after `ask_human`, `request_spec_approval` or `handoff`, end your turn. The response arrives as a new message.',
      'The factory never merges. When you are told the change landed, call `complete_task` with your own run id.',
    );
  } else {
    lines.push(
      '',
      `You were dispatched by run \`${run.parentRunId}\` and do not talk to the requester. Your final message is returned to the agent that dispatched you, so make it a complete report: what you did, the evidence, the branch or pull request, and any open questions. If you need a human decision, state the question in your report instead of guessing.`,
      'Record a pull request with `report_pr` as soon as it exists, and any other branch or spec you produce with `report_artifact`.',
    );
  }

  if (spawnable.length) {
    lines.push('', '## Agents you can dispatch');
    for (const a of spawnable) lines.push(`- \`${a.name}\` (${a.agentType})${a.doc.description ? ` — ${a.doc.description}` : ''}`);
    lines.push(
      'Dispatched agents run asynchronously and keep their conversation. After `run_agents` or `send_message`, end your turn; you are woken with a message when a run finishes. Do not poll.',
      'Send revisions and answers to the run that already has the context (`send_message`) rather than dispatching a new one. Give each brief everything the agent needs: the request in its exact words, links, earlier findings, decisions already made.',
    );
  }

  if (opts.memory?.length) lines.push('', ...opts.memory);

  lines.push(
    '',
    '## Evidence',
    'Attach files that show what you did or verified (a screenshot, a screen recording, a log) to the task. They appear with the task\'s outputs, and on its pull request once one is reported:',
    '```',
    'curl -fsS -H "Authorization: Bearer $FACTORY_RUN_TOKEN" -F "file=@<path>" -F "title=<what it shows>" "$FACTORY_API_URL/api/v1/agent/runs/$FACTORY_RUN_ID/artifacts"',
    '```',
    'The response has a `url` to cite in your report. Never attach credentials or sensitive data.',
  );
  if (opts.computerUse)
    lines.push(
      'You have a browser (the `browser` MCP server). Use it to exercise the change as a user would: start the app, go through the changed flow, and capture each state the acceptance criteria name. ' +
        'Captures are saved under `.factory/captures`; upload the ones that are evidence. If the app, the browser or a capture is unavailable, report what remains unverified. Do not infer success from missing proof.',
    );

  lines.push(
    '',
    '## The factory definition',
    'The files that define this factory (agent instructions, skills, automations, scorers) are checked out at `./factory-definition`. ' +
      'Leave them alone unless your task is to change how the factory works. If you do edit them, the change is validated when your turn ends and sent to a person for review; it takes effect only once approved.',
  );

  if (skills.length) {
    lines.push('', '## Skills', 'Read a skill before your first operation in its area:');
    for (const s of skills) lines.push(`- \`${s.name}\` (\`.agents/skills/${s.name}/SKILL.md\`)${s.description ? ` — ${s.description}` : ''}`);
  }
  return lines.join('\n');
}

export function eventPrompt(automationPrompt: string, ev: FactoryEvent): string {
  const parts = [automationPrompt.trim(), '', '## Triggering event', `${ev.provider} · ${ev.event}`, ev.summary];
  if (ev.url) parts.push(`Link: ${ev.url}`);
  if (ev.payload !== undefined) {
    const json = JSON.stringify(ev.payload, null, 2);
    parts.push('', '```json', json.length > 8000 ? `${json.slice(0, 8000)}\n… (truncated)` : json, '```');
  }
  return parts.join('\n').trim();
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… [${s.length - n} more chars]` : s);

/** Renders a run's events as a transcript a judge model can read. */
export function renderTranscript(run: Run, events: RunEvent[], budget = 60_000): string {
  const out: string[] = [`### Run ${run.id} — agent "${run.agentName}" (${run.agentType}), state ${run.state}`];
  for (const e of events) {
    if (e.type === 'user') out.push(`USER:\n${clip(e.text ?? '', 4000)}`);
    else if (e.type === 'assistant') out.push(`AGENT:\n${clip(e.text ?? '', 4000)}`);
    else if (e.type === 'tool_call') out.push(`TOOL CALL ${e.tool?.name}: ${clip(JSON.stringify(e.tool?.input ?? {}), 1200)}`);
    else if (e.type === 'tool_result') out.push(`TOOL RESULT${e.tool?.isError ? ' (error)' : ''}: ${clip(e.tool?.output ?? '', 1500)}`);
    else if (e.type === 'error') out.push(`ERROR: ${e.text}`);
  }
  const text = out.join('\n\n');
  // Keep the start (the task) and the end (the outcome) when a transcript is too long.
  return text.length <= budget ? text : `${text.slice(0, budget * 0.3)}\n\n… [transcript truncated] …\n\n${text.slice(-budget * 0.7)}`;
}

export function judgePrompt(scorer: ScorerSpec, transcript: string): { system: string; prompt: string } {
  const labels = scorer.labels.map((l) => `- \`${l.value}\`${l.description ? `: ${l.description}` : ''}`).join('\n');
  return {
    system:
      'You are an evaluator of AI agent runs. Judge only against the rubric you are given, using only evidence in the transcript. ' +
      'Respond with a single JSON object: {"label": "<one of the allowed labels>", "reasoning": "<two or three sentences citing the evidence>"} and nothing else.',
    prompt: `## Rubric\n${scorer.rubric}\n\n## Allowed labels\n${labels}\n\n## Transcript\n${transcript}\n\nReturn the JSON object now.`,
  };
}
