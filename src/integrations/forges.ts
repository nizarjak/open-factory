/**
 * GitLab and Azure DevOps as code hosts: their events start and continue factory work, the
 * factory answers where it was asked, a merge or close reaches the task, and agents get
 * credentials to clone, push and open merge or pull requests.
 *
 * What differs from Warp is how the host is connected. Warp provisions identities itself: a
 * manager and one bot service account per factory in a GitLab group (with a group webhook), and
 * a Microsoft Entra identity per factory for Azure DevOps. Here the operator supplies one
 * access token per host and points the host's webhook at this server, so every factory acts as
 * that token's account:
 *
 *   GitLab         a project, group or service-account token with `api` scope; a webhook for
 *                  merge request, comment and push events with a secret token
 *   Azure DevOps   a personal access token (Code read & write, Work Items read & write);
 *                  service hooks for pull request, work item and push events
 *
 * A repository belongs to a factory when the factory's definition lists it with
 * `codeForge: GITLAB` (`owner` is the group path) or `codeForge: AZURE_DEVOPS` (`owner` is the
 * project). Events and filters are Warp's.
 */
import { timingSafeEqual } from 'node:crypto';
import type { FactoryEvent } from '../core/automations.js';
import type { Engine, LoadedFactory } from '../core/engine.js';
import type { Artifact, AttentionItem, Task, ThreadMessage } from '../core/types.js';
import { TERMINAL_STAGES } from '../core/types.js';
import type { RunRecord } from '../core/store.js';
import { factoryLabel } from '../definition/template.js';

type Json = Record<string, any>;
type Forge = 'GITLAB' | 'AZURE_DEVOPS';

export interface GitlabConfig { url: string; token?: string; webhookSecret?: string; /** The token's account; looked up when not set. */ username?: string }
export interface AzureDevopsConfig {
  /** `https://dev.azure.com/<organization>`. */
  url?: string;
  token?: string;
  webhookSecret?: string;
  /** How the token's account appears in events: its display name, sign-in name or identity id. Mentions of it start work; its own activity is ignored. */
  identity?: string[];
}

const safeEq = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};
const branchOf = (ref: string | undefined) => (ref ?? '').replace(/^refs\/heads\//, '');
const strip = (html: string | undefined) => (html ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

export class Forges {
  private gitlabUser?: Promise<string | undefined>;
  constructor(private e: Engine) {}

  private get gl() { return this.e.cfg.gitlab; }
  private get az() { return this.e.cfg.azureDevops; }

  status() {
    return {
      gitlab: { configured: !!this.gl.token, url: this.gl.url, webhook_url: `${this.e.cfg.publicUrl}/api/v1/integrations/gitlab/webhook`, webhook_secret_configured: !!this.gl.webhookSecret },
      azure_devops: { configured: !!(this.az.token && this.az.url), url: this.az.url ?? null, webhook_url: `${this.e.cfg.publicUrl}/api/v1/integrations/azure-devops/webhook`, webhook_secret_configured: !!this.az.webhookSecret },
    };
  }

  /** Where to clone a repository of a factory from, for hosts other than GitHub. */
  cloneUrl(r: { codeForge?: string; owner: string; name: string }): string | undefined {
    if (r.codeForge === 'GITLAB') return `${this.gl.url}/${r.owner}/${r.name}.git`;
    if (r.codeForge === 'AZURE_DEVOPS' && this.az.url) return `${this.az.url}/${encodeURIComponent(r.owner)}/_git/${encodeURIComponent(r.name)}`;
    return undefined;
  }

  /** Credentials for a run's git and for the hosts' command-line tools, for the forges its factory uses. */
  agentEnv(forges: Set<string>): { env: Record<string, string>; gitConfig: [string, string][] } {
    const env: Record<string, string> = {};
    const gitConfig: [string, string][] = [];
    if (forges.has('GITLAB') && this.gl.token) {
      const { host, protocol } = new URL(this.gl.url);
      Object.assign(env, { GITLAB_TOKEN: this.gl.token, GITLAB_HOST: host });
      gitConfig.push([`url.${protocol}//oauth2:${this.gl.token}@${host}/.insteadOf`, `${protocol}//${host}/`]);
    }
    if (forges.has('AZURE_DEVOPS') && this.az.token && this.az.url) {
      Object.assign(env, { AZURE_DEVOPS_EXT_PAT: this.az.token, AZURE_DEVOPS_ORG_URL: this.az.url });
      gitConfig.push([`http.${this.az.url}/.extraheader`, `Authorization: Basic ${Buffer.from(`:${this.az.token}`).toString('base64')}`]);
    }
    return { env, gitConfig };
  }

  private factoriesFor(forge: Forge, repo: string): LoadedFactory[] {
    return this.e.listFactories().filter((f) => f.definition?.factory.repositories.some((r) => r.codeForge === forge && `${r.owner}/${r.name}`.toLowerCase() === repo.toLowerCase()));
  }
  /** Factories that use a forge at all: a work item is not in a repository. */
  private factoriesUsing(forge: Forge, project: string): LoadedFactory[] {
    return this.e.listFactories().filter((f) => f.definition?.factory.repositories.some((r) => r.codeForge === forge && r.owner.toLowerCase() === project.toLowerCase()));
  }
  private async liveTask(ref: string): Promise<Task | undefined> {
    return (await this.e.store.tasks.list({ ticketRef: ref }, { desc: true })).find((t) => !t.deletedAt && !TERMINAL_STAGES.includes(t.stage));
  }
  private async fire(factories: LoadedFactory[], ev: FactoryEvent): Promise<number> {
    let fires = 0;
    for (const f of factories) fires += (await this.e.handleEvent(f.uid, ev)).length;
    return fires;
  }

  /** A merge or close of a pull request the factory reported: recorded on the artifact and told to its task. */
  private async settle(url: string, merged: boolean, who: string, host: string): Promise<void> {
    for (const art of await this.e.store.artifacts.list({ url })) {
      if (art.kind !== 'PULL_REQUEST') continue;
      const ts = new Date().toISOString();
      this.e.emit({ type: 'artifact', artifact: await this.e.store.artifacts.update(art.id, merged ? { state: 'MERGED', mergedAt: ts, closedAt: ts } : { state: 'CLOSED', closedAt: ts }) });
      const task = await this.e.store.tasks.get(art.taskId);
      if (!task || task.deletedAt || TERMINAL_STAGES.includes(task.stage)) continue;
      const open = await this.e.store.attention.list({ taskId: task.id, status: 'OPEN' });
      const about = (a: AttentionItem) => a.artifactIds?.includes(art.id) || a.links?.some((l) => l.url === url);
      const review = open.find((a) => a.kind === 'PR_REVIEW' && (about(a) || !a.artifactIds?.length));
      const what = merged ? `merged ${url}` : `closed ${url} without merging`;
      if (review) await this.e.resolveAttention(review.id, { action: merged ? 'merged' : 'closed', message: `${who} ${what} on ${host}.` }, undefined, true);
      else if (!open.some((a) => a.kind === 'SPEC_REVIEW' && about(a))) await this.e.notifyRun(task.rootRunId, host.toLowerCase().replace(/\s+/g, '_'), `${who} ${what}. ${merged ? 'The change has landed: close out the task.' : 'Decide whether anything is left to do, then close out the task.'}`, `${who} ${what}.`);
    }
  }

  /** A pull or merge request the factory reported carries the factory's label, as on GitHub. */
  async adopt(run: RunRecord, artifact: Artifact): Promise<void> {
    const m = this.gl.token && artifact.url?.startsWith(`${this.gl.url}/`) ? /^(.+?)\/-\/merge_requests\/(\d+)/.exec(artifact.url.slice(this.gl.url.length + 1)) : undefined;
    if (!m) return;
    const f = this.e.factory(run.factoryUid);
    const label = factoryLabel(f.definition?.factory.alias ?? f.definition?.factory.name ?? f.uid);
    await this.gitlab('PUT', `projects/${encodeURIComponent(m[1])}/merge_requests/${m[2]}`, { add_labels: label }).catch((err) => this.e.appendEvents(run.id, [{ type: 'system', text: `GitLab: could not label the merge request: ${(err as Error).message}` }]));
  }

  /** Posts the foreman's replies where the request was made. */
  async mirror(task: Task, m: ThreadMessage): Promise<void> {
    const at = /^(gitlab|azure_devops):(.+)$/.exec(task.ticketRef ?? '');
    if (!at || m.role !== 'agent' || m.kind === 'update' || m.kind === 'event' || !m.text.trim()) return;
    const text = `${m.text.trim()}\n\n[View in factory](${this.e.cfg.publicUrl}/runs/${m.runId ?? task.rootRunId})`;
    try {
      if (at[1] === 'gitlab') {
        const [, project, kind, iid] = /^(.+)([!#])(\d+)$/.exec(at[2]) ?? [];
        if (project) await this.gitlab('POST', `projects/${encodeURIComponent(project)}/${kind === '!' ? 'merge_requests' : 'issues'}/${iid}/notes`, { body: text });
      } else {
        const pr = /^(.+?)\/(.+)!(\d+)$/.exec(at[2]);
        const item = /^(.+)#(\d+)$/.exec(at[2]);
        if (pr) await this.azure('POST', `${encodeURIComponent(pr[1])}/_apis/git/repositories/${encodeURIComponent(pr[2])}/pullRequests/${pr[3]}/threads?api-version=7.1`, { comments: [{ parentCommentId: 0, content: text, commentType: 1 }], status: 1 });
        else if (item) await this.azure('POST', `${encodeURIComponent(item[1])}/_apis/wit/workItems/${item[2]}/comments?api-version=7.1-preview.4`, { text });
      }
    } catch (err) {
      if (m.runId) await this.e.appendEvents(m.runId, [{ type: 'system', text: `${at[1] === 'gitlab' ? 'GitLab' : 'Azure DevOps'}: could not post the reply: ${(err as Error).message}` }]).catch(() => undefined);
    }
  }

  // ================================================================ GitLab

  private async gitlab<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.gl.token) throw new Error('GitLab is not configured on this server (gitlab.token)');
    const res = await fetch(`${this.gl.url}/api/v4/${path}`, { method, headers: { 'private-token': this.gl.token, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) throw new Error(`GitLab answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }
  /** The account the token acts as: the name people mention, and whose activity is the factory's own. */
  private botUsername(): Promise<string | undefined> {
    if (this.gl.username) return Promise.resolve(this.gl.username);
    return (this.gitlabUser ??= this.gitlab<{ username?: string }>('GET', 'user').then((u) => u.username).catch(() => undefined));
  }
  /** GitLab sends the secret the webhook was created with in a header. */
  verifyGitlab(token: string | undefined): boolean {
    return !!this.gl.webhookSecret && !!token && safeEq(token, this.gl.webhookSecret);
  }

  async receiveGitlab(p: Json): Promise<{ fires: number }> {
    const repo: string | undefined = p.project?.path_with_namespace;
    if (!repo) return { fires: 0 };
    const bot = await this.botUsername();
    const actor: string = p.user?.username ?? p.user_username ?? 'someone';
    // The factory's own activity never starts work.
    if (bot && actor === bot) return { fires: 0 };
    const factories = this.factoriesFor('GITLAB', repo);

    if (p.object_kind === 'merge_request' && p.object_attributes) {
      const mr = p.object_attributes;
      if (mr.action === 'merge' || mr.action === 'close') await this.settle(mr.url, mr.action === 'merge', `@${actor}`, 'GitLab');
      return {
        fires: await this.fire(factories, {
          provider: 'gitlab', event: 'merge_request', ref: `gitlab:${repo}!${mr.iid}`, url: mr.url, actor, payload: p,
          attrs: { repos: repo, actions: mr.action, base_branches: mr.target_branch, branches: mr.source_branch, labels: (p.labels ?? []).map((l: Json) => l.title), text: `${mr.title ?? ''}\n${mr.description ?? ''}` },
          summary: `@${actor} ${mr.action === 'open' ? 'opened' : mr.action === 'merge' ? 'merged' : mr.action === 'close' ? 'closed' : mr.action === 'reopen' ? 'reopened' : mr.action === 'approved' ? 'approved' : 'updated'} merge request !${mr.iid} "${mr.title}" in ${repo}\n${mr.url}\n\n${mr.description ?? ''}`.trim(),
        }),
      };
    }
    if (p.object_kind === 'note' && p.object_attributes) {
      const note = p.object_attributes;
      const on = note.noteable_type === 'MergeRequest' && p.merge_request ? { ref: `gitlab:${repo}!${p.merge_request.iid}`, what: `merge request !${p.merge_request.iid} "${p.merge_request.title}"` }
        : note.noteable_type === 'Issue' && p.issue ? { ref: `gitlab:${repo}#${p.issue.iid}`, what: `issue #${p.issue.iid} "${p.issue.title}"` } : undefined;
      // Mentions count in new comments only; an edit is not a new request.
      if (!on || (p.object_attributes.action && p.object_attributes.action !== 'create')) return { fires: 0 };
      const text: string = note.note ?? '';
      // A comment where the factory is already at work is a reply in that conversation.
      const task = await this.liveTask(on.ref);
      if (task) {
        await this.e.replyToTask(task.id, text, { author: p.user?.name ?? actor, gates: 'all', sender: 'gitlab' });
        return { fires: 0 };
      }
      if (!bot || !new RegExp(`(^|[^\\w])@${bot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(text)) return { fires: 0 };
      return {
        fires: await this.fire(factories, {
          provider: 'gitlab', event: 'bot_mentioned', ref: on.ref, url: note.url, actor, payload: p, attrs: { repos: repo, mentioned: bot, text },
          summary: `@${actor} mentioned the factory on ${on.what} in ${repo}\n${note.url}\n\n${text}`,
        }),
      };
    }
    if (p.object_kind === 'push') {
      const branch = branchOf(p.ref);
      return {
        fires: await this.fire(factories, {
          provider: 'gitlab', event: 'push', actor, payload: p, attrs: { repos: repo, branches: branch, text: (p.commits ?? []).map((c: Json) => c.message).join('\n') },
          summary: `@${actor} pushed ${(p.commits ?? []).length} commit(s) to ${branch} in ${repo}`,
        }),
      };
    }
    return { fires: 0 };
  }

  // ================================================================ Azure DevOps

  private async azure<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.az.token || !this.az.url) throw new Error('Azure DevOps is not configured on this server (azureDevops.url and token)');
    const res = await fetch(`${this.az.url}/${path}`, { method, headers: { authorization: `Basic ${Buffer.from(`:${this.az.token}`).toString('base64')}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) throw new Error(`Azure DevOps answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }
  /** A service hook authenticates with the basic-auth password, or a token in the URL, it was created with. */
  verifyAzure(authorization: string | undefined, token: string | undefined): boolean {
    const secret = this.az.webhookSecret;
    if (!secret) return false;
    const basic = /^Basic (.+)$/i.exec(authorization ?? '')?.[1];
    const password = basic ? Buffer.from(basic, 'base64').toString().split(':').slice(1).join(':') : undefined;
    return (!!password && safeEq(password, secret)) || (!!token && safeEq(token, secret));
  }
  private isSelf(who: Json | undefined): boolean {
    const mine = (this.az.identity ?? []).map((x) => x.toLowerCase());
    return !!who && [who.displayName, who.uniqueName, who.id].some((x) => typeof x === 'string' && mine.includes(x.toLowerCase()));
  }
  private mentionsSelf(text: string): boolean {
    const t = text.toLowerCase();
    return (this.az.identity ?? []).some((x) => t.includes(`@<${x.toLowerCase()}>`) || t.includes(`@${x.toLowerCase()}`) || t.includes(`data-vss-mention="version:2.0,${x.toLowerCase()}"`));
  }

  async receiveAzure(p: Json): Promise<{ fires: number }> {
    const r: Json = p.resource ?? {};
    const type = String(p.eventType ?? '');

    if (type.startsWith('git.pullrequest') || type === 'ms.vss-code.git-pullrequest-comment-event') {
      const pr: Json = r.pullRequest ?? r;
      const project: string = pr.repository?.project?.name ?? '';
      const repo = `${project}/${pr.repository?.name ?? ''}`;
      const url: string = pr._links?.web?.href ?? `${this.az.url ?? ''}/${encodeURIComponent(project)}/_git/${encodeURIComponent(pr.repository?.name ?? '')}/pullrequest/${pr.pullRequestId}`;
      const ref = `azure_devops:${repo}!${pr.pullRequestId}`;
      const base = { repos: repo, source_repos: pr.forkSource?.repository?.name ? `${pr.forkSource.repository.project?.name ?? project}/${pr.forkSource.repository.name}` : repo, base_branches: branchOf(pr.targetRefName), branches: branchOf(pr.sourceRefName) };
      const factories = this.factoriesFor('AZURE_DEVOPS', repo);
      if (r.comment) {
        const who: Json = r.comment.author ?? {};
        if (this.isSelf(who)) return { fires: 0 };
        const text = String(r.comment.content ?? '');
        const task = await this.liveTask(ref);
        if (task) {
          await this.e.replyToTask(task.id, text, { author: who.displayName ?? 'someone', gates: 'all', sender: 'azure_devops' });
          return { fires: 0 };
        }
        const common = { ref, url, actor: who.displayName, payload: p };
        let fires = await this.fire(factories, { ...common, provider: 'azure_devops', event: 'pull_request_commented', attrs: { ...base, text }, summary: `${who.displayName ?? 'Someone'} commented on pull request !${pr.pullRequestId} "${pr.title}" in ${repo}\n${url}\n\n${text}` });
        if (this.mentionsSelf(text)) fires += await this.fire(factories, { ...common, provider: 'azure_devops', event: 'pull_request_mentioned', attrs: { ...base, mentioned: this.az.identity ?? [], text }, summary: `${who.displayName ?? 'Someone'} mentioned the factory on pull request !${pr.pullRequestId} "${pr.title}" in ${repo}\n${url}\n\n${text}` });
        return { fires };
      }
      const who: Json = (type === 'git.pullrequest.created' ? pr.createdBy : pr.closedBy ?? p.resource?.lastMergeCommit?.author ?? pr.createdBy) ?? {};
      if (this.isSelf(who) && type === 'git.pullrequest.created') return { fires: 0 };
      const event = type === 'git.pullrequest.created' ? 'pull_request_created' : type === 'git.pullrequest.merged' || pr.status === 'completed' ? 'pull_request_merged' : pr.status === 'abandoned' ? 'pull_request_closed' : 'pull_request_updated';
      if (event === 'pull_request_merged' || event === 'pull_request_closed') await this.settle(url, event === 'pull_request_merged', who.displayName ?? 'Someone', 'Azure DevOps');
      return {
        fires: await this.fire(factories, {
          provider: 'azure_devops', event, ref, url, actor: who.displayName, payload: p, attrs: { ...base, text: `${pr.title ?? ''}\n${pr.description ?? ''}` },
          summary: `Pull request !${pr.pullRequestId} "${pr.title}" in ${repo} was ${event.replace('pull_request_', '')}\n${url}\n\n${pr.description ?? ''}`.trim(),
        }),
      };
    }

    if (type.startsWith('workitem.')) {
      const fields: Json = r.revision?.fields ?? r.fields ?? {};
      const id = r.workItemId ?? r.id;
      const project: string = fields['System.TeamProject'] ?? '';
      const person = (v: unknown) => (typeof v === 'string' ? v.replace(/\s*<[^>]*>$/, '') : (v as Json | undefined)?.displayName ?? '');
      const ref = `azure_devops:${project}#${id}`;
      const url: string = r._links?.html?.href ?? `${this.az.url ?? ''}/${encodeURIComponent(project)}/_workitems/edit/${id}`;
      const labels = String(fields['System.Tags'] ?? '').split(';').map((t) => t.trim()).filter(Boolean);
      const attrs = { work_item_types: fields['System.WorkItemType'], labels, assignees: person(fields['System.AssignedTo']), authors: person(fields['System.CreatedBy']), text: `${fields['System.Title'] ?? ''}\n${strip(fields['System.Description'])}` };
      const title = `${fields['System.WorkItemType'] ?? 'Work item'} #${id} "${fields['System.Title'] ?? ''}"`;
      const factories = this.factoriesUsing('AZURE_DEVOPS', project);
      const ev = (event: string, summary: string, extra: Record<string, unknown> = {}): FactoryEvent => ({ provider: 'azure_devops', event, ref, url, actor: person(fields['System.ChangedBy']), payload: p, attrs: { ...attrs, ...extra }, summary: `${summary}\n${url}\n\n${strip(fields['System.Description'])}`.trim() });
      const assignedToSelf = (v: unknown) => this.isSelf(typeof v === 'string' ? { displayName: person(v), uniqueName: /<([^>]+)>$/.exec(v)?.[1] } : (v as Json));

      if (type === 'workitem.created') {
        let fires = await this.fire(factories, ev('work_item_created', `${title} was created`));
        if (fields['System.AssignedTo']) fires += await this.fire(factories, ev('work_item_assigned', `${title} was assigned to ${attrs.assignees}`, { assigned_to_factory: assignedToSelf(fields['System.AssignedTo']) }));
        return { fires };
      }
      if (type === 'workitem.commented') {
        const text = strip(r.fields?.['System.History'] ?? fields['System.History']);
        const raw = String(r.fields?.['System.History'] ?? fields['System.History'] ?? '');
        if (this.isSelf({ displayName: person(fields['System.ChangedBy']) })) return { fires: 0 };
        const task = await this.liveTask(ref);
        if (task) {
          await this.e.replyToTask(task.id, text, { author: person(fields['System.ChangedBy']) || 'someone', gates: 'all', sender: 'azure_devops' });
          return { fires: 0 };
        }
        return { fires: this.mentionsSelf(raw) || this.mentionsSelf(text) ? await this.fire(factories, ev('work_item_mentioned', `The factory was mentioned on ${title}`, { mentioned: this.az.identity ?? [], text })) : 0 };
      }
      if (type === 'workitem.updated') {
        const changed: Json = r.fields ?? {};
        let fires = 0;
        const to = changed['System.AssignedTo'];
        if (to?.newValue && person(to.newValue) !== person(to.oldValue)) fires += await this.fire(factories, ev('work_item_assigned', `${title} was assigned to ${person(to.newValue)}`, { assignees: person(to.newValue), assigned_to_factory: assignedToSelf(to.newValue) }));
        const tags = changed['System.Tags'];
        if (tags) {
          const before = new Set(String(tags.oldValue ?? '').split(';').map((t) => t.trim().toLowerCase()));
          const added = String(tags.newValue ?? '').split(';').map((t) => t.trim()).filter((t) => t && !before.has(t.toLowerCase()));
          if (added.length) fires += await this.fire(factories, ev('work_item_labeled', `${title} was labeled ${added.join(', ')}`, { labels_added: added }));
        }
        return { fires };
      }
    }

    if (type === 'git.push') {
      const repo = `${r.repository?.project?.name ?? ''}/${r.repository?.name ?? ''}`;
      const branches = (r.refUpdates ?? []).map((u: Json) => branchOf(u.name));
      return {
        fires: await this.fire(this.factoriesFor('AZURE_DEVOPS', repo), {
          provider: 'azure_devops', event: 'push', actor: r.pushedBy?.displayName, payload: p, attrs: { repos: repo, branches, text: (r.commits ?? []).map((c: Json) => c.comment).join('\n') },
          summary: `${r.pushedBy?.displayName ?? 'Someone'} pushed to ${branches.join(', ')} in ${repo}`,
        }),
      };
    }
    return { fires: 0 };
  }
}
