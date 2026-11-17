/**
 * Issue trackers: Linear and Jira. As in Warp, an issue assigned to the factory or a comment
 * that mentions it starts work with the issue as context, progress goes back to the issue,
 * issue activity can trigger automations, and agents of a factory that declares the tracker
 * (`integrations: [{type: linear}]`) get tools to read, create and update issues, so a request
 * that started in Slack ends up with a ticket that is linked and kept current.
 *
 * What differs from Warp is how the tracker is connected. Warp is an OAuth app in Linear (with
 * native "agent sessions") and a Forge app in Jira (a Rovo agent). Here the server uses an API
 * key or token and receives the tracker's ordinary webhooks:
 *  - Linear: `agent_session_created` fires for Linear's own agent-session webhooks when the key
 *    belongs to an agent app, and otherwise when an issue is assigned to the key's user or a
 *    comment mentions that user. Replies are comments rather than session activities, and a
 *    comment on an issue the factory is already working on continues that task.
 *  - Jira: `agent_session_created` fires when a work item is assigned to the configured
 *    account or a comment mentions it. Jira shows no session status.
 * Tracker accounts are not linked to users, so everything is done as the configured account.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FactoryEvent } from '../core/automations.js';
import { ApiError, type Engine, type LoadedFactory } from '../core/engine.js';
import type { Task, ThreadMessage } from '../core/types.js';

type Json = Record<string, any>;

export interface LinearConfig { apiUrl: string; apiKey?: string; webhookSecret?: string }
export interface JiraConfig { baseUrl?: string; email?: string; apiToken?: string; webhookSecret?: string; /** Account the factory acts as; assigning or mentioning it starts work. */ accountId?: string }

const safeEq = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};
/** Plain text of an Atlassian Document Format value (or of a string). */
function adfText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  const n = node as Json;
  if (n.type === 'text') return n.text ?? '';
  if (n.type === 'mention') return `@${n.attrs?.text?.replace(/^@/, '') ?? n.attrs?.id ?? ''}`;
  const inner = (n.content ?? []).map(adfText).join('');
  return ['paragraph', 'heading', 'listItem', 'codeBlock'].includes(n.type) ? `${inner}\n` : inner;
}
const adfMentions = (node: unknown): string[] => {
  if (typeof node === 'string') return [...node.matchAll(/\[~accountid:([^\]]+)\]/g)].map((m) => m[1]);
  if (!node || typeof node !== 'object') return [];
  const n = node as Json;
  return [...(n.type === 'mention' && n.attrs?.id ? [String(n.attrs.id)] : []), ...(n.content ?? []).flatMap(adfMentions)];
};
const adf = (text: string) => ({ type: 'doc', version: 1, content: text.split(/\n{2,}/).map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p }] })) });

export class Trackers {
  private linearUser?: Promise<{ id: string; name?: string } | undefined>;
  private seen = new Set<string>();

  constructor(private e: Engine) {}

  private get linearCfg() { return this.e.cfg.linear; }
  private get jiraCfg() { return this.e.cfg.jira; }
  /** Which tracker a factory uses: the one its definition declares, when this server has credentials for it. */
  tracker(factoryUid: string): 'linear' | 'jira' | undefined {
    const declared = (this.e._peek(factoryUid)?.definition?.factory.integrations ?? []).map((i) => i.type);
    if (declared.includes('linear') && this.linearCfg.apiKey) return 'linear';
    if (declared.includes('jira') && this.jiraCfg.baseUrl && this.jiraCfg.apiToken) return 'jira';
    return undefined;
  }
  private factories(type: 'linear' | 'jira', scope: string | undefined): LoadedFactory[] {
    return this.e.listFactories().filter((f) => {
      if (this.tracker(f.uid) !== type) return false;
      const decl = f.definition!.factory.integrations!.find((i) => i.type === type)!;
      const allowed: string[] | undefined = type === 'linear' ? decl.linear?.teamIds : decl.jira?.projectKeys;
      return !allowed?.length || (!!scope && allowed.includes(scope));
    });
  }
  private once(id: string | undefined): boolean {
    if (!id) return true;
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value!);
    return true;
  }

  // ================================================================ Linear

  private async linear<T = Json>(query: string, variables: Json = {}): Promise<T> {
    if (!this.linearCfg.apiKey) throw new ApiError(409, 'integration_not_configured', 'Linear is not connected: set linear.apiKey (WF_LINEAR_API_KEY)');
    const res = await fetch(`${this.linearCfg.apiUrl}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: this.linearCfg.apiKey }, body: JSON.stringify({ query, variables }) });
    const data = (await res.json().catch(() => ({}))) as Json;
    if (!res.ok || data.errors?.length) throw new Error(`Linear: ${data.errors?.[0]?.message ?? res.status}`);
    return data.data as T;
  }
  private me() {
    return (this.linearUser ??= this.linear<{ viewer: { id: string; name?: string } }>('query { viewer { id name } }').then((d) => d.viewer, () => undefined));
  }
  private static ISSUE = 'id identifier title description url team { id key name } project { id name } state { id name } labels { nodes { id name } } assignee { id name email } creator { id name }';

  verifyLinear(raw: string, signature: string | undefined): boolean {
    const secret = this.linearCfg.webhookSecret;
    return !!secret && !!signature && safeEq(signature, createHmac('sha256', secret).update(raw).digest('hex'));
  }

  async receiveLinear(p: Json): Promise<{ fires: number }> {
    if (!this.once(p.webhookId && p.webhookTimestamp ? `${p.webhookId}:${p.webhookTimestamp}:${p.data?.id ?? p.agentSession?.id}` : undefined)) return { fires: 0 };
    const me = await this.me();
    // The factory's own activity never triggers automations.
    if (me && (p.actor?.id === me.id || p.data?.userId === me.id && p.type === 'Comment')) return { fires: 0 };
    const events: { event: string; issue: Json; extra?: Record<string, unknown>; text?: string; session?: string; who?: string }[] = [];
    const mentionsMe = (text: string | undefined) => !!me && !!text && (text.includes(me.id) || (!!me.name && text.toLowerCase().includes(`@${me.name.toLowerCase()}`)));

    if (p.type === 'AgentSessionEvent' && p.agentSession) {
      const s = p.agentSession;
      const text = p.agentActivity?.content?.body ?? s.comment?.body ?? s.issue?.description ?? '';
      if (p.action === 'prompted') {
        // A reply in a session continues its task.
        const task = await this.taskFor(`linear:${s.issue?.identifier}`);
        if (task) await this.e.replyToTask(task.id, text, { author: p.actor?.name ?? s.creator?.name ?? 'someone', gates: 'all', sender: 'linear' });
        return { fires: 0 };
      }
      if (p.action === 'created' && s.issue) events.push({ event: 'agent_session_created', issue: s.issue, text, session: s.id, who: s.creator?.name, extra: { creator_ids: s.creator?.id } });
    } else if (p.type === 'Issue' && p.data) {
      const i = p.data;
      const from = p.updatedFrom ?? {};
      if (p.action === 'create') {
        events.push({ event: 'issue_created', issue: i });
        if ((i.labels ?? []).length) events.push({ event: 'issue_labeled', issue: i, extra: { labels_added: i.labels.map((l: Json) => l.name) } });
        if (me && i.assigneeId === me.id) events.push({ event: 'agent_session_created', issue: i, text: i.description });
      } else if (p.action === 'update') {
        if (from.labelIds) {
          const added = (i.labels ?? []).filter((l: Json) => !from.labelIds.includes(l.id)).map((l: Json) => l.name);
          if (added.length) events.push({ event: 'issue_labeled', issue: i, extra: { labels_added: added } });
        }
        if ('stateId' in from && from.stateId !== i.stateId) events.push({ event: 'issue_state_changed', issue: i });
        if ('assigneeId' in from && i.assigneeId && from.assigneeId !== i.assigneeId) {
          events.push({ event: 'issue_assigned', issue: i });
          if (me && i.assigneeId === me.id) events.push({ event: 'agent_session_created', issue: i, text: i.description });
        }
      }
    } else if (p.type === 'Comment' && p.action === 'create' && p.data?.issue) {
      const issue = await this.linearIssue(p.data.issue.id).catch(() => p.data.issue as Json);
      // A comment on an issue the factory is working on is a reply in that conversation.
      const task = await this.taskFor(`linear:${issue.identifier}`);
      if (task) {
        await this.e.replyToTask(task.id, p.data.body ?? '', { author: p.data.user?.name ?? p.actor?.name ?? 'someone', gates: 'all', sender: 'linear' });
        return { fires: 0 };
      }
      events.push({ event: 'comment_created', issue, text: p.data.body, who: p.data.user?.name, extra: { creator_ids: p.data.userId, mentioned_user_ids: me && mentionsMe(p.data.body) ? [me.id] : [] } });
      if (mentionsMe(p.data.body)) events.push({ event: 'agent_session_created', issue, text: p.data.body, who: p.data.user?.name, extra: { creator_ids: p.data.userId } });
    }

    let fires = 0;
    for (const x of events) {
      const i = x.issue;
      const team = i.team ?? {};
      const labels = (i.labels?.nodes ?? i.labels ?? []).map((l: Json) => l.name);
      const text = x.text ?? `${i.title}\n${i.description ?? ''}`;
      const ev: FactoryEvent = {
        provider: 'linear', event: x.event, ref: `linear:${i.identifier}`, url: i.url, actor: x.who ?? p.actor?.name,
        summary: `${x.who ?? p.actor?.name ?? 'Someone'} · ${x.event.replace(/_/g, ' ')} · ${i.identifier} "${i.title}"${x.text ? `: ${x.text.slice(0, 400)}` : ''}`,
        attrs: {
          // IDs for the native keys, names for the authoring aliases (teams, projects, states).
          team_ids: [i.teamId ?? team.id, team.key, team.name].filter(Boolean), project_ids: [i.projectId ?? i.project?.id, i.project?.name].filter(Boolean),
          state_ids: [i.stateId ?? i.state?.id, i.state?.name].filter(Boolean), assignee_ids: [i.assigneeId ?? i.assignee?.id].filter(Boolean), creator_ids: i.creatorId ?? i.creator?.id,
          issue_ids: [i.id, i.number].filter((v) => v !== undefined), labels, text, ...x.extra,
        },
        payload: { issue: { identifier: i.identifier, title: i.title, description: i.description, url: i.url, team: team.name ?? team.key, project: i.project?.name, state: i.state?.name, labels, assignee: i.assignee?.name }, request: x.text, agent_session_id: x.session },
      };
      for (const f of this.factories('linear', i.teamId ?? team.id)) fires += (await this.e.handleEvent(f.uid, ev)).length;
    }
    return { fires };
  }

  private async linearIssue(idOrIdentifier: string): Promise<Json> {
    const d = await this.linear<{ issue: Json | null }>(`query($id: String!) { issue(id: $id) { ${Trackers.ISSUE} } }`, { id: idOrIdentifier });
    if (!d.issue) throw new Error(`Linear issue "${idOrIdentifier}" not found`);
    return d.issue;
  }

  // ================================================================ Jira

  private async jira<T = Json>(method: string, path: string, body?: unknown): Promise<T> {
    const c = this.jiraCfg;
    if (!c.baseUrl || !c.apiToken) throw new ApiError(409, 'integration_not_configured', 'Jira is not connected: set jira.baseUrl, jira.email and jira.apiToken');
    const res = await fetch(`${c.baseUrl}/rest/api/3${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${c.email}:${c.apiToken}`).toString('base64')}` },
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Jira ${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Jira signs with the webhook's secret (`X-Hub-Signature`); a `token` query parameter is accepted where signing is not available. */
  verifyJira(raw: string, signature: string | undefined, token: string | undefined): boolean {
    const secret = this.jiraCfg.webhookSecret;
    if (!secret) return false;
    if (signature) return safeEq(signature, `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`);
    return !!token && safeEq(token, secret);
  }

  async receiveJira(p: Json): Promise<{ fires: number }> {
    const issue: Json | undefined = p.issue;
    if (!issue?.key || !this.once(p.timestamp ? `${p.webhookEvent}:${issue.key}:${p.timestamp}` : undefined)) return { fires: 0 };
    const me = this.jiraCfg.accountId;
    const actor: Json | undefined = p.comment?.author ?? p.user;
    if (me && actor?.accountId === me) return { fires: 0 };
    const fld = issue.fields ?? {};
    const project: string = fld.project?.key ?? issue.key.split('-')[0];
    const changes: Json[] = p.changelog?.items ?? [];
    const events: { event: string; extra?: Record<string, unknown>; text?: string }[] = [];
    const description = adfText(fld.description).trim();

    if (p.webhookEvent === 'jira:issue_created') {
      events.push({ event: 'issue_created' });
      if ((fld.labels ?? []).length) events.push({ event: 'issue_labeled', extra: { labels_added: fld.labels } });
      if (me && fld.assignee?.accountId === me) events.push({ event: 'agent_session_created', text: description });
    } else if (p.webhookEvent === 'jira:issue_updated') {
      for (const c of changes) {
        if (c.field === 'labels') {
          const before = String(c.fromString ?? '').split(/\s+/).filter(Boolean);
          const added = String(c.toString ?? '').split(/\s+/).filter((l) => l && !before.includes(l));
          if (added.length) events.push({ event: 'issue_labeled', extra: { labels_added: added } });
        } else if (c.field === 'status') events.push({ event: 'status_changed', extra: { status_ids: String(c.to) } });
        else if (c.field === 'assignee' && me && c.to === me) events.push({ event: 'agent_session_created', text: description });
      }
    } else if (p.webhookEvent === 'comment_created' && p.comment) {
      const text = adfText(p.comment.body).trim();
      const task = await this.taskFor(`jira:${issue.key}`);
      // A comment on a work item the factory is working on is a reply in that conversation.
      if (task) {
        await this.e.replyToTask(task.id, text, { author: actor?.displayName ?? 'someone', gates: 'all', sender: 'jira' });
        return { fires: 0 };
      }
      if (me && adfMentions(p.comment.body).includes(me)) events.push({ event: 'agent_session_created', text });
    }

    let fires = 0;
    for (const x of events) {
      const ev: FactoryEvent = {
        provider: 'jira', event: x.event, ref: `jira:${issue.key}`, url: `${this.jiraCfg.baseUrl}/browse/${issue.key}`, actor: actor?.displayName,
        summary: `${actor?.displayName ?? 'Someone'} · ${x.event.replace(/_/g, ' ')} · ${issue.key} "${fld.summary}"${x.text ? `: ${x.text.slice(0, 400)}` : ''}`,
        attrs: { project_keys: project, labels: fld.labels ?? [], status_ids: String(fld.status?.id ?? ''), text: x.text ?? `${fld.summary}\n${description}`, ...x.extra },
        payload: { issue: { key: issue.key, summary: fld.summary, description, status: fld.status?.name, labels: fld.labels, assignee: fld.assignee?.displayName, type: fld.issuetype?.name }, request: x.text },
      };
      for (const f of this.factories('jira', project)) fires += (await this.e.handleEvent(f.uid, ev)).length;
    }
    return { fires };
  }

  // ================================================================ shared

  private async taskFor(ref: string): Promise<Task | undefined> {
    return (await this.e.store.tasks.list({ ticketRef: ref }, { desc: true })).find((t) => !t.deletedAt && t.stage !== 'COMPLETE' && t.stage !== 'CANCELLED');
  }

  /** Posts the foreman's replies on the issue a task came from. */
  async mirror(task: Task, m: ThreadMessage): Promise<void> {
    const at = /^(linear|jira):(.+)$/.exec(task.ticketRef ?? '');
    if (!at || this.tracker(task.factoryUid) !== at[1] || m.role !== 'agent' || m.kind === 'update' || m.kind === 'event' || !m.text.trim()) return;
    const link = `${this.e.cfg.publicUrl}/runs/${m.runId ?? task.rootRunId}`;
    try {
      await this.comment(task.factoryUid, at[2], at[1] === 'linear' ? `${m.text.trim()}\n\n[View in factory](${link})` : `${m.text.trim()}\n\nView in factory: ${link}`);
    } catch (err) {
      if (m.runId) await this.e.appendEvents(m.runId, [{ type: 'system', text: `${at[1]}: could not post on ${at[2]}: ${(err as Error).message}` }]).catch(() => undefined);
    }
  }

  private need(factoryUid: string): 'linear' | 'jira' {
    const t = this.tracker(factoryUid);
    if (!t) throw new Error('no issue tracker is connected to this factory');
    return t;
  }

  // ---------------------------------------------------------------- tools for agents

  async getIssue(factoryUid: string, key: string) {
    if (this.need(factoryUid) === 'linear') {
      const i = await this.linearIssue(key);
      return { key: i.identifier, title: i.title, description: i.description, url: i.url, status: i.state?.name, team: i.team?.key, project: i.project?.name, labels: i.labels.nodes.map((l: Json) => l.name), assignee: i.assignee?.name };
    }
    const i = await this.jira('GET', `/issue/${encodeURIComponent(key)}?fields=summary,description,status,labels,assignee,project,issuetype,comment`);
    const transitions = await this.jira('GET', `/issue/${encodeURIComponent(key)}/transitions`).then((r) => (r.transitions as Json[]).map((t) => t.name), () => []);
    return {
      key: i.key, title: i.fields.summary, description: adfText(i.fields.description).trim(), url: `${this.jiraCfg.baseUrl}/browse/${i.key}`, status: i.fields.status?.name, project: i.fields.project?.key,
      labels: i.fields.labels, assignee: i.fields.assignee?.displayName, available_transitions: transitions,
      comments: (i.fields.comment?.comments ?? []).slice(-20).map((c: Json) => ({ author: c.author?.displayName, body: adfText(c.body).trim() })),
    };
  }

  async createIssue(factoryUid: string, a: { title: string; description?: string; team?: string; project?: string; type?: string }) {
    if (!a.title?.trim()) throw new Error('title is required');
    if (this.need(factoryUid) === 'linear') {
      const teams = (await this.linear<{ teams: { nodes: Json[] } }>('query { teams { nodes { id key name } } }')).teams.nodes;
      const scoped = this.e._peek(factoryUid)?.definition?.factory.integrations?.find((i) => i.type === 'linear')?.linear?.teamIds;
      const team = a.team ? teams.find((t) => [t.id, t.key, t.name].includes(a.team)) : teams.find((t) => !scoped?.length || scoped.includes(t.id));
      if (!team) throw new Error(`no Linear team ${a.team ? `"${a.team}"` : 'is available'}; teams: ${teams.map((t) => t.key).join(', ')}`);
      const r = await this.linear<{ issueCreate: { issue: Json } }>('mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { id identifier url } } }', { input: { teamId: team.id, title: a.title.trim(), description: a.description } });
      return { key: r.issueCreate.issue.identifier, url: r.issueCreate.issue.url };
    }
    const scoped = this.e._peek(factoryUid)?.definition?.factory.integrations?.find((i) => i.type === 'jira')?.jira?.projectKeys;
    const project = a.project ?? scoped?.[0];
    if (!project) throw new Error('give the Jira project key');
    const r = await this.jira('POST', '/issue', { fields: { project: { key: project }, summary: a.title.trim(), description: a.description ? adf(a.description) : undefined, issuetype: { name: a.type ?? 'Task' } } });
    return { key: r.key, url: `${this.jiraCfg.baseUrl}/browse/${r.key}` };
  }

  async comment(factoryUid: string, key: string, body: string) {
    if (!body?.trim()) throw new Error('the comment is empty');
    if (this.need(factoryUid) === 'linear') {
      const issue = await this.linearIssue(key);
      await this.linear('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }', { input: { issueId: issue.id, body } });
    } else await this.jira('POST', `/issue/${encodeURIComponent(key)}/comment`, { body: adf(body) });
    return { commented: true };
  }

  /** Moves an issue to a workflow state (Linear) or through the transition with that name (Jira). */
  async setStatus(factoryUid: string, key: string, status: string) {
    const want = status.trim().toLowerCase();
    if (this.need(factoryUid) === 'linear') {
      const issue = await this.linearIssue(key);
      const states = (await this.linear<{ workflowStates: { nodes: Json[] } }>('query($team: ID!) { workflowStates(filter: { team: { id: { eq: $team } } }) { nodes { id name type } } }', { team: issue.team.id })).workflowStates.nodes;
      const state = states.find((s) => s.name.toLowerCase() === want) ?? states.find((s) => s.type === want);
      if (!state) throw new Error(`no workflow state "${status}"; states: ${states.map((s) => s.name).join(', ')}`);
      await this.linear('mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }', { id: issue.id, input: { stateId: state.id } });
      return { key: issue.identifier, status: state.name };
    }
    const { transitions } = await this.jira<{ transitions: Json[] }>('GET', `/issue/${encodeURIComponent(key)}/transitions`);
    const t = transitions.find((x) => x.name.toLowerCase() === want || x.to?.name?.toLowerCase() === want);
    if (!t) throw new Error(`no transition to "${status}" is available; transitions: ${transitions.map((x) => x.name).join(', ')}`);
    await this.jira('POST', `/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: t.id } });
    return { key, status: t.to?.name ?? t.name };
  }

  /** Attaches a link (a pull request, a spec) to an issue. */
  async link(factoryUid: string, key: string, url: string, title: string) {
    if (this.need(factoryUid) === 'linear') {
      const issue = await this.linearIssue(key);
      await this.linear('mutation($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }', { input: { issueId: issue.id, url, title } });
    } else await this.jira('POST', `/issue/${encodeURIComponent(key)}/remotelink`, { object: { url, title } });
    return { linked: true };
  }

  status() {
    return {
      linear: { configured: !!this.linearCfg.apiKey, webhook_url: `${this.e.cfg.publicUrl}/api/v1/integrations/linear/webhook`, webhook_secret_configured: !!this.linearCfg.webhookSecret },
      jira: { configured: !!(this.jiraCfg.baseUrl && this.jiraCfg.apiToken), site: this.jiraCfg.baseUrl ?? null, webhook_url: `${this.e.cfg.publicUrl}/api/v1/integrations/jira/webhook`, webhook_secret_configured: !!this.jiraCfg.webhookSecret, account_id: this.jiraCfg.accountId ?? null },
    };
  }
}
