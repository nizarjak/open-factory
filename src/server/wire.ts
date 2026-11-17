/**
 * Maps the control plane's records onto the API's response shapes (see src/api/types.ts).
 * Nothing here changes state; anything it needs beyond the record is read from the store.
 */
import type * as W from '../api/types.js';
import { resolveHarness, resolveModel } from '../config.js';
import { nextFire } from '../definition/cron.js';
import { type Definition, type LoadedAgent, SELF_IMPROVEMENT_AGENT, foremanOf, resolveExecution } from '../definition/load.js';
import { agentFor } from '../core/agents.js';
import type { Engine, LoadedFactory } from '../core/engine.js';
import type { RunRecord, ScoreRecord } from '../core/store.js';
import type { Artifact, AttentionItem, AutomationFire, Principal, RunEvent, Source, Task, ThreadMessage, WebhookDelivery } from '../core/types.js';
import { resourceUid } from '../core/uid.js';
import { isoDuration } from './http.js';

export const creator = (p: Principal | undefined): W.RunCreatorInfo | undefined =>
  p ? { type: p.type, uid: p.uid, display_name: p.displayName, email: p.email } : undefined;

export function runState(s: RunRecord['state']): W.RunState {
  // A run idling while its child runs work is, to a client, still in progress.
  return s === 'WAITING' ? 'INPROGRESS' : s;
}

/** Internal run states matching a wire state filter. */
export function internalStates(states: W.RunState[]): RunRecord['state'][] {
  const out = new Set<RunRecord['state']>();
  for (const s of states) {
    if (s === 'INPROGRESS') (['INPROGRESS', 'WAITING'] as const).forEach((x) => out.add(x));
    else if (s === 'QUEUED' || s === 'BLOCKED' || s === 'SUCCEEDED' || s === 'FAILED' || s === 'CANCELLED') out.add(s);
  }
  return [...out];
}

const PROVIDER_SOURCES: Record<string, W.RunSourceType> = {
  github: 'GITHUB_WEBHOOK', gitlab: 'GITLAB_WEBHOOK', azure_devops: 'AZURE_DEVOPS_WEBHOOK', webhook: 'CUSTOM_WEBHOOK', schedule: 'SCHEDULED_AGENT',
  slack: 'SLACK', linear: 'LINEAR', jira: 'JIRA', 'microsoft-teams': 'TEAMS', teams: 'TEAMS', self_improvement: 'SELF_IMPROVEMENT',
};
export function sourceType(source: Source, child = false): W.RunSourceType {
  if (child) return 'ORCHESTRATION';
  switch (source.kind) {
    case 'chat': return 'WEB_APP';
    case 'cli': return 'CLI';
    case 'mcp': return 'MCP';
    case 'benchmark': return 'BENCHMARK_TRIAL';
    case 'automation': return PROVIDER_SOURCES[source.provider ?? ''] ?? 'API';
    default: return 'API';
  }
}

// ---------------------------------------------------------------- artifacts

export function artifactWire(e: Engine, a: Artifact): W.ArtifactItem {
  const x_wf: W.ArtifactExt = { uid: a.id, run_id: a.runId, task_uid: a.taskId, title: a.title, repo: a.repo, branch: a.branch, base: a.base, path: a.path, merged_at: a.mergedAt };
  const local = `${e.cfg.publicUrl}/tasks/${a.taskId}?artifact=${a.id}`;
  if (a.kind === 'PULL_REQUEST')
    return { artifact_type: 'PULL_REQUEST', created_at: a.createdAt, data: { url: a.url ?? local, branch: a.branch ?? '', status: a.state === 'MERGED' ? 'merged' : a.state === 'CLOSED' ? 'closed' : a.draft ? 'draft' : 'open' }, x_wf };
  if (a.kind === 'SCREENSHOT') return { artifact_type: 'SCREENSHOT', created_at: a.createdAt, data: { artifact_uid: a.id, mime_type: a.mimeType ?? 'image/png', description: a.description }, x_wf };
  if (a.kind === 'FILE')
    return {
      artifact_type: 'FILE', created_at: a.createdAt, x_wf,
      data: { artifact_uid: a.id, filepath: a.filename ?? a.title, filename: a.filename ?? a.title, title: a.title, description: a.description, mime_type: a.mimeType ?? 'application/octet-stream', size_bytes: a.sizeBytes },
    };
  if (a.kind === 'SPEC') return { artifact_type: 'PLAN', created_at: a.createdAt, data: { artifact_uid: a.id, document_uid: a.id, url: a.url ?? local, title: a.title }, x_wf };
  // A branch without a pull request, or a plain link.
  return {
    artifact_type: 'EXTERNAL_REFERENCE', created_at: a.createdAt, x_wf,
    data: { reference_type: a.kind === 'BRANCH' ? 'branch' : 'link', url: a.url ?? local, title: a.title, metadata: a.kind === 'BRANCH' ? { state: a.state.toLowerCase(), repo: a.repo, branch: a.branch, base: a.base } : undefined },
  };
}

/** Task outputs in Warp's sense: pull requests, external references, screenshots and files, newest first. */
export const outputs = (e: Engine, arts: Artifact[]): W.ArtifactItem[] => [...arts].reverse().map((a) => artifactWire(e, a));

// ---------------------------------------------------------------- runs

export function runWire(e: Engine, r: RunRecord, arts?: Artifact[]): W.RunItem {
  const end = r.endedAt ?? (r.state === 'INPROGRESS' ? new Date().toISOString() : r.updatedAt);
  return {
    run_id: r.id, task_id: r.id, title: r.title, state: runState(r.state), execution_location: 'REMOTE', prompt: r.prompt, submitted_prompt: r.prompt,
    created_at: r.createdAt, updated_at: r.updatedAt, started_at: r.startedAt ?? null, finished_at: r.endedAt ?? null,
    run_time: r.startedAt ? isoDuration(Date.parse(end) - Date.parse(r.startedAt)) : undefined,
    status_message: r.state === 'FAILED' ? { message: r.error ?? 'The run failed', error_code: 'internal_error', retryable: true }
      : r.state === 'BLOCKED' ? { message: 'Waiting for a person to answer or approve' } : undefined,
    source: sourceType(r.source, !!r.parentRunId), session_id: r.sessionId, session_link: `${e.cfg.publicUrl}/runs/${r.id}`, trigger_url: r.source.url,
    creator: creator(r.createdBy), executor: creator(r.createdBy), factory_uid: r.factoryUid,
    request_usage: { inference_cost_usd: r.costUsd, compute_cost_usd: 0, platform_cost_usd: 0, total_tokens: r.inputTokens + r.outputTokens },
    agent_config: { name: r.agentName, model_id: r.model, harness: { type: r.harness, model_id: r.model, reasoning_level: r.effort }, worker_host: r.workerId },
    conversation_id: r.conversationId, parent_run_id: r.parentRunId, root_run_id: r.rootRunId, metadata: r.metadata,
    is_sandbox_running: r.state === 'INPROGRESS', is_run_type_cancellable: true,
    artifacts: arts?.map((a) => artifactWire(e, a)),
    x_wf: { task_uid: r.taskId, agent_type: r.agentType, harness: r.harness, model: r.model, effort: r.effort, turns: r.turns, input_tokens: r.inputTokens, output_tokens: r.outputTokens, result: r.result, worker_id: r.workerId, live_session: r.state === 'INPROGRESS' ? e.liveHarness(r.harness) : undefined, router: r.router, transcript_removed_at: r.purgedAt },
  };
}

export function eventWire(ev: RunEvent): W.RunEvent {
  return { id: ev.id, run_id: ev.runId, ts: ev.ts, type: ev.type, text: ev.text, tool: ev.tool ? { id: ev.tool.id, name: ev.tool.name, input: ev.tool.input, output: ev.tool.output, is_error: ev.tool.isError } : undefined };
}

const ACTION_CATEGORY: [RegExp, string][] = [
  [/^(bash|shell|run_command)/i, 'command'], [/^(read|edit|write|multiedit|notebook)/i, 'files'], [/^(glob|grep|search|websearch|webfetch)/i, 'search'],
  [/^(skill)/i, 'skill'], [/computer/i, 'computer'], [/^mcp__/i, 'integration'],
];
const category = (tool: string) => ACTION_CATEGORY.find(([re]) => re.test(tool))?.[1] ?? 'integration';

/** A run's events as Warp's normalized conversation: one root step holding the messages in order. */
export function conversationWire(r: RunRecord, events: RunEvent[], scope: 'full' | 'final_message'): W.ConversationResponse {
  const messages: W.ConversationMessage[] = [];
  const names = new Map<string, string>();
  for (const ev of events) {
    const id = String(ev.id);
    if (ev.type === 'user' || ev.type === 'assistant') messages.push({ message_ids: [id], role: ev.type, timestamp: ev.ts, content: [{ type: 'text', message_id: id, text: ev.text ?? '' }] });
    else if (ev.type === 'tool_call' && ev.tool) {
      const actionId = ev.tool.id ?? id;
      names.set(actionId, ev.tool.name);
      messages.push({ message_ids: [id], role: 'assistant', timestamp: ev.ts, content: [{ type: 'action', message_id: id, id: actionId, category: category(ev.tool.name), name: ev.tool.name, input: (ev.tool.input ?? {}) as Record<string, unknown> }] });
    } else if (ev.type === 'tool_result' && ev.tool) {
      const actionId = ev.tool.id ?? id;
      const name = names.get(actionId) ?? ev.tool.name;
      messages.push({ message_ids: [id], role: 'tool', timestamp: ev.ts, content: [{ type: 'action_result', message_id: id, action_id: actionId, category: category(name), name, state: ev.tool.isError ? 'failed' : 'completed', output: { text: ev.tool.output ?? '' } }] });
    } else if (ev.type === 'status' || ev.type === 'error' || ev.type === 'system')
      messages.push({ message_ids: [id], role: 'system', timestamp: ev.ts, content: [{ type: 'event', message_id: id, name: ev.type, data: { text: ev.text ?? '' } }] });
  }
  let shown = messages;
  if (scope === 'final_message') {
    const lastUser = messages.findLastIndex((m) => m.role === 'user');
    const final = messages.slice(lastUser + 1).findLast((m) => m.role === 'assistant' && m.content[0]?.type === 'text');
    // A harness may return its final message without streaming it as an event.
    shown = final ? [final] : r.result ? [{ role: 'assistant', timestamp: r.updatedAt, content: [{ type: 'text', text: r.result }] }] : [];
  }
  return {
    conversation_id: r.conversationId,
    steps: [{ id: r.id, description: r.prompt, summary: r.result, started_at: events[0]?.ts, completed_at: events.at(-1)?.ts, messages: shown, steps: [] }],
  };
}

/** Lifecycle events in Warp's timeline vocabulary, derived from the run record and its status events. */
export function timelineWire(r: RunRecord, events: RunEvent[]): W.TimelineEvent[] {
  const out: W.TimelineEvent[] = [];
  const add = (event_type: string, occurred_at: string | undefined, payload?: Record<string, unknown>) => {
    if (occurred_at) out.push({ event_uuid: `${r.id}:${event_type}:${out.length}`, run_id: r.id, event_type, occurred_at, payload });
  };
  add('oz_run_created', r.createdAt);
  add('oz_run_claimed', r.startedAt, r.workerId ? { worker_host: r.workerId } : undefined);
  for (const ev of events) {
    if (ev.type === 'system' && /^(Checked out|Cloned)/.test(ev.text ?? '')) add('worker_container_ready', ev.ts, { message: ev.text });
    if (ev.type === 'user') add('agent_started', ev.ts);
  }
  if (r.state === 'SUCCEEDED') add('oz_run_done', r.endedAt);
  if (r.state === 'BLOCKED') add('oz_run_blocked', r.updatedAt);
  if (r.state === 'CANCELLED') add('oz_run_cancelled', r.endedAt ?? r.updatedAt);
  if (r.state === 'FAILED') add('oz_run_failed', r.endedAt ?? r.updatedAt, { message: r.error });
  return out.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
}

// ---------------------------------------------------------------- tasks

export function taskWire(e: Engine, t: Task, extra: { artifacts?: Artifact[]; currentRun?: RunRecord; ticket?: boolean } = {}): W.FactoryTask {
  const sep = t.ticketRef?.indexOf(':') ?? -1;
  const ticket = extra.ticket && t.ticketRef && sep > 0;
  return {
    uid: t.id, factory_uid: t.factoryUid, conversation_id: t.conversationId, run_id: t.runId, author: creator(t.createdBy), title: t.title,
    ticket_source: ticket ? t.ticketRef!.slice(0, sep) : undefined, ticket_id: ticket ? t.ticketRef!.slice(sep + 1) : undefined,
    description: t.description ?? null, stage: t.stage, created_at: t.createdAt, updated_at: t.updatedAt,
    outputs: extra.artifacts ? outputs(e, extra.artifacts.filter((a) => a.kind !== 'SPEC')) : undefined,
    current_run: extra.currentRun ? { run_id: extra.currentRun.id, state: runState(extra.currentRun.state), is_run_type_cancellable: true } : undefined,
    x_wf: { prompt: t.prompt, source: sourceType(t.source), ticket_url: t.ticketUrl, completed_at: t.completedAt },
  };
}

/** A single-task read: with outputs, ticket metadata and the current run, as Warp returns it. */
export async function taskDetailWire(e: Engine, t: Task): Promise<W.FactoryTask> {
  return taskWire(e, t, { artifacts: await e.store.artifacts.list({ taskId: t.id }), currentRun: await e.store.runs.get(t.rootRunId), ticket: true });
}

export const threadWire = (m: ThreadMessage): W.ThreadMessage => ({ id: m.id, task_uid: m.taskId, ts: m.ts, role: m.role, author: m.author, kind: m.kind, text: m.text, run_id: m.runId });

// ---------------------------------------------------------------- inbox

const KINDS: Record<AttentionItem['kind'], W.FactoryTaskNotificationKind> = {
  QUESTION: 'question', SPEC_REVIEW: 'spec_review', DEFINITION_REVIEW: 'spec_review', PR_REVIEW: 'pr_review', BLOCKED: 'blocked', FAILED: 'failed',
};

export async function inboxWire(e: Engine, a: AttentionItem, o: { task?: Task; scope?: 'mine' | 'team'; userUid?: string } = {}): Promise<W.FactoryInboxItem> {
  const task = o.task ?? (await e.store.tasks.get(a.taskId));
  const links = a.links ?? [];
  const read = o.scope === 'team' ? undefined : !!a.readAt || (await e.store.reads.list({ notificationUid: a.id, userUid: o.userUid ?? e.owner.uid })).length > 0;
  return {
    notification_uid: a.id, factory_uid: a.factoryUid, factory_task_uid: a.taskId, title: a.title, stage: task?.stage ?? 'TRIAGE', kind: KINDS[a.kind], is_read: read,
    description: a.body || undefined,
    questions: a.kind === 'QUESTION' ? [{ id: a.id, question: a.body || a.title, type: 'single_select', options: a.options ?? [] }] : undefined,
    origin_link: task?.ticketUrl, url: links[0]?.url, urls: links.length ? links.map((l) => l.url) : undefined,
    artifacts: links.length ? links.map((l) => ({ url: l.url, title: l.label })) : undefined,
    run_id: a.runId, created_at: a.createdAt, recipients: [{ uid: task?.createdBy?.uid ?? e.owner.uid, email: task?.createdBy ? task.createdBy.email : e.owner.email }],
    x_wf: { status: a.status, definition_change: a.proposal ? e.definitionChangeWire(a.proposal) : undefined, artifact_uids: a.artifactIds, resolution: a.resolution, resolved_at: a.resolvedAt },
  };
}

// ---------------------------------------------------------------- factories and definitions

const uidOf = (f: LoadedFactory, kind: Parameters<typeof resourceUid>[1], name: string | undefined | null) => (name ? resourceUid(f.uid, kind, name) : '');
const mcpWire = (servers: Record<string, any> | null | undefined): Record<string, W.MCPServerConfig> =>
  Object.fromEntries(Object.entries(servers ?? {}).map(([name, s]) => [name, { warp_id: s.warpId, command: s.command, args: s.args, url: s.url, env: s.env, headers: s.headers }]));
const harnessName = (type: string) => (type === 'claude-code' ? 'claude' : type);

export function factoryWire(e: Engine, f: LoadedFactory): W.Factory {
  const d = f.definition?.factory;
  const forges = d?.codeForges ?? [...new Set((d?.repositories ?? []).map((r) => r.codeForge ?? 'GITHUB'))];
  const ad = d?.agentDefaults;
  const errors = f.diagnostics.filter((x) => x.severity === 'error').length;
  return {
    uid: f.uid, team_uid: e.teamUid, name: d?.name ?? f.uid, description: d?.description ?? null, alias: d?.alias ?? null, avatar_url: null,
    code_forge: forges[0] ?? 'NONE', code_forges: forges,
    repositories: (d?.repositories ?? []).map((r) => ({ owner: r.owner, repo: r.name, code_forge: r.codeForge ?? 'GITHUB' })),
    default_environment: null, default_model: ad?.model ?? ad?.harness?.model ?? null,
    scoring: { default_model: d?.scorerDefaults?.model ?? null },
    self_improvement: d?.selfImprovement ? { reviewer_type: d.selfImprovement.reviewerType, failed_run_threshold: d.selfImprovement.failedRunThreshold, reviewer_emails: d.selfImprovement.reviewerEmails, model: d.selfImprovement.model } : undefined,
    self_improvement_defaults: { reviewer_type: 'none', model: e.cfg.harness.defaultModel, failed_run_threshold: 25 },
    credential_strategy: d?.credentialStrategy ?? 'EXECUTOR',
    restrict_followups_to_starter: d?.restrictFollowupsToStarter, allow_service_account_followups: d?.allowServiceAccountFollowups,
    integrations: d?.integrations ? d.integrations.map((i) => ({ type: i.type })) : null,
    agent_defaults: {
      harness: ad?.harness ? { type: harnessName(ad.harness.type), model_id: ad.harness.model, reasoning_level: ad.harness.reasoningLevel } : undefined,
      default_runner_uid: uidOf(f, 'runner', ad?.runner), secrets: (ad?.secrets ?? []).map((name) => ({ name })), mcp_servers: mcpWire(ad?.mcpServers), worker_host: ad?.workerHost ?? '',
    },
    scorer_defaults: {
      model_id: d?.scorerDefaults?.model, default_runner_uid: d?.scorerDefaults?.runner ? uidOf(f, 'runner', d.scorerDefaults.runner) : undefined,
      secrets: d?.scorerDefaults?.secrets?.map((name) => ({ name })), mcp_servers: d?.scorerDefaults?.mcpServers ? mcpWire(d.scorerDefaults.mcpServers) : undefined,
    },
    creator: { uid: e.owner.uid, email: e.owner.email ?? null },
    created_at: f.createdAt, updated_at: f.loadedAt,
    x_wf: { valid: f.valid, definition_source: e.definitionSource(f), error_count: errors, warning_count: f.diagnostics.length - errors },
  };
}

export function agentWire(e: Engine, f: LoadedFactory, def: Definition, a: LoadedAgent): W.AgentResponse {
  const ex = resolveExecution(def, a);
  const m = resolveModel(e.cfg, ex.model, ex.effort);
  return {
    uid: resourceUid(f.uid, 'agent', a.name), name: a.name, description: a.doc.description ?? null, prompt: a.instructions,
    default_runner_uid: uidOf(f, 'runner', ex.runner), available: true, created_at: f.createdAt, updated_at: f.loadedAt,
    secrets: ex.secrets.map((name) => ({ name })), skills: [...def.sharedSkills, ...a.skills].map((s) => s.name), base_model: ex.model,
    memory: { auto_memory: { enabled: true }, attached_stores: [] }, mcp_servers: mcpWire(ex.mcpServers as Record<string, any>),
    harness: { type: harnessName(ex.harness), model_id: ex.model, reasoning_level: ex.effort },
    x_wf: {
      factory_uid: f.uid, agent_type: a.agentType, resolved_harness: resolveHarness(e.cfg, ex.harness), resolved_model: m.model, effort: m.effort,
      runner: ex.runner, spawnable_by: a.doc.spawnableBy, file: a.file,
    },
  };
}

export function definitionWire(e: Engine, f: LoadedFactory): W.FactoryDefinitionView {
  const d = f.definition;
  const base = { factory: factoryWire(e, f), path: f.path, loaded_at: f.loadedAt, diagnostics: f.diagnostics };
  const none = { model: 'auto', resolved_model: e.cfg.harness.defaultModel, resolved_harness: resolveHarness(e.cfg, 'oz'), guidance: '' };
  if (!d) return { ...base, agents: [], automations: [], runners: [], webhooks: [], skills: [], routers: [], self_improvement_agent: none, repositories: [] };
  const si = agentFor(d, SELF_IMPROVEMENT_AGENT)!;
  const siExec = resolveExecution(d, si);
  const foreman = foremanOf(d);
  const order = (a: LoadedAgent) => (a.agentType === 'FOREMAN' ? 0 : 1);
  return {
    ...base,
    agents: [...d.agents].sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name)).map((a) => agentWire(e, f, d, a)),
    automations: d.automations.map((au) => ({
      uid: resourceUid(f.uid, 'automation', au.name), name: au.name, display_name: au.doc.displayName ?? undefined, enabled: au.doc.enabled !== false,
      agent: au.doc.agent ?? foreman?.name ?? '', prompt: au.prompt, file: au.file,
      triggers: au.doc.triggers.map((t) => ({
        provider: t.provider, event: t.event, filter: t.filter ?? undefined, schedule: t.schedule,
        next_run_at: t.schedule ? nextFire(t.schedule.cron, new Date())?.toISOString() : undefined,
      })),
    })),
    runners: d.runners.map((r) => ({
      uid: resourceUid(f.uid, 'runner', r.name), name: r.name, description: r.doc.description, os: r.doc.platform.os ?? 'linux', arch: r.doc.platform.arch ?? 'x86_64',
      docker_image: r.doc.platform.linux?.dockerImage, setup_commands: r.doc.setupCommands ?? [],
      instance_shape: r.doc.instanceShape ? { vcpus: r.doc.instanceShape.vcpus, memory_gb: r.doc.instanceShape.memoryGb } : undefined,
    })),
    webhooks: d.webhooks.map((w) => ({
      uid: resourceUid(f.uid, 'webhook', w.name), name: w.name, enabled: w.doc.enabled !== false, auth_mode: w.doc.authMode ?? 'token', signature_scheme: w.doc.signatureScheme,
      secret_name: w.doc.secretName, secret_configured: e.secrets.get(w.doc.secretName) !== undefined, delivery_id_header: w.doc.deliveryIdHeader,
      path: `/api/v1/webhooks/${f.uid}/${w.name}${w.doc.authMode === 'url_token' ? '/<token>' : ''}`,
    })),
    routers: d.routers.map((r) => ({
      uid: resourceUid(f.uid, 'runner', `router:${r.name}`), name: r.name, display_name: r.doc.name, type: r.doc.type, default: r.doc.default, file: r.file,
      routes: r.doc.type === 'prompt' ? (r.doc.routing ?? []).map((x, i) => ({ label: `route_${i + 1}`, description: x.description, model: x.model }))
        : Object.entries(r.doc.routing ?? {}).flatMap(([label, model]) => (model ? [{ label, model }] : [])),
    })),
    skills: [...d.sharedSkills, ...d.agents.flatMap((a) => a.skills)].map((s) => ({ name: s.name, scope: s.scope, description: s.description, file: s.file })),
    self_improvement_agent: {
      model: si.doc.model ?? 'auto', resolved_model: resolveModel(e.cfg, siExec.model, siExec.effort).model, resolved_harness: resolveHarness(e.cfg, siExec.harness),
      guidance: d.selfImprovement?.guidance ?? '', file: d.selfImprovement?.file,
    },
    repositories: d.factory.repositories.map((r) => {
      const src = e.cfg.repositories[`${r.owner}/${r.name}`] ?? {};
      return { owner: r.owner, repo: r.name, code_forge: r.codeForge ?? 'GITHUB', local_path: src.path, url: src.url ?? (src.path ? undefined : `https://github.com/${r.owner}/${r.name}.git`) };
    }),
  };
}

// ---------------------------------------------------------------- scores

export function runScoreWire(e: Engine, s: ScoreRecord, run?: RunRecord): W.RunScoreItem {
  const inFlight = s.state === 'PENDING' || s.state === 'RUNNING';
  return {
    scope_mode: s.spec.includeDescendants && run && !run.parentRunId ? 'task' : 'agent',
    agent_uid: run ? resourceUid(s.factoryUid, 'agent', run.agentName) : undefined, factory_task_uid: run?.taskId,
    scorer_uid: e.improve.scorerUid(s.factoryUid, s.scorer, s.spec.kind), scorer_name: s.scorer,
    attempt_status: s.state === 'DONE' ? 'scored' : s.state === 'ERROR' ? 'failed' : 'in_flight', is_in_flight: inFlight,
    trigger_source: s.trigger === 'manual' ? 'manual' : 'automatic', classification: s.label ?? null,
    attempted_at: s.createdAt, scored_at: s.state === 'DONE' ? s.finishedAt ?? null : null, scoring_run_id: s.id,
    x_wf: { score: s.score, outcome: s.passed === undefined ? undefined : s.passed ? 'pass' : 'fail', reason: s.reasoning, error: s.error, cost_usd: s.costUsd },
  };
}

// ---------------------------------------------------------------- automations and webhooks

export const fireWire = (x: AutomationFire): W.AutomationFire => ({
  id: x.id, factory_uid: x.factoryUid, automation: x.automation, provider: x.provider, event: x.event, ts: x.ts, summary: x.summary, run_id: x.runId, task_uid: x.taskId, continued: x.continued,
});
export const deliveryWire = (d: WebhookDelivery): W.WebhookDelivery => ({
  id: d.id, factory_uid: d.factoryUid, webhook: d.webhook, ts: d.ts, status: d.status, reason: d.reason, delivery_id: d.deliveryId, body: d.body, started_runs: d.startedRuns,
});
