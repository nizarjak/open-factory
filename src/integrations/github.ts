/**
 * The GitHub integration, following Warp's (docs.warp.dev/factories/integrations/github):
 *
 *  - work the factory opens or adopts carries its `factory:<alias>` label, and a pull request
 *    gets one managed attribution comment linking back to the run and the conversation;
 *  - mentioning the app on a labelled issue or pull request starts or continues work, and an
 *    unlabelled mention is routed when exactly one factory works in the repository;
 *  - what happens to a pull request on GitHub is recorded on the task (the facts behind the
 *    metrics), a merge or close reaches the foreman, and reviewing the spec's pull request
 *    approves the spec or sends the requested changes back;
 *  - a pull request that changes a definition kept in GitHub gets a `warp/factory-config` check.
 *
 * This project's own: the foreman's messages for a task that started on GitHub are posted back
 * to the issue or pull request by the server. Warp's agents post their own comments with a
 * skill; here the foreman's turn-ending message is the reply, wherever the request came from.
 */
import { loadDefinition } from '../definition/load.js';
import { factoryLabel } from '../definition/template.js';
import type { FactoryEvent } from '../core/automations.js';
import { normalizeGithub } from '../core/automations.js';
import type { Engine, LoadedFactory } from '../core/engine.js';
import type { RunRecord } from '../core/store.js';
import { now } from '../core/store.js';
import type { Artifact, AttentionItem, Diagnostic, PullRequestFacts, Task, ThreadMessage } from '../core/types.js';
import { TERMINAL_STAGES } from '../core/types.js';
import { GithubClient } from './github-client.js';

type Json = Record<string, any>;

export { factoryLabel };
const EVIDENCE_START = '<!-- factory:evidence start -->';
const EVIDENCE_END = '<!-- factory:evidence end -->';
export const ATTRIBUTION_START = '<!-- warp:pr-artifacts-comment start -->';
export const ATTRIBUTION_END = '<!-- warp:pr-artifacts-comment end -->';

const isBot = (user: Json | undefined) => user?.type === 'Bot' || /\[bot\]$/.test(user?.login ?? '');

export class GithubIntegration {
  readonly client: GithubClient;
  /** Recently handled delivery IDs, so a redelivery is not processed twice. */
  private seen = new Set<string>();

  constructor(private e: Engine) {
    this.client = new GithubClient(e.cfg.github);
  }

  /**
   * Credentials of an app created through this server (see `connect`) are kept in its database
   * and used unless the configuration names an app itself.
   */
  async init(): Promise<void> {
    const saved = await this.e.store.getKv('github:app');
    if (!saved || this.e.cfg.github.appId) return;
    const app = JSON.parse(saved) as { id: number; slug: string; pem: string; webhook_secret: string };
    Object.assign(this.e.cfg.github, { appId: String(app.id), slug: app.slug, privateKey: app.pem, webhookSecret: this.e.cfg.github.webhookSecret ?? app.webhook_secret });
  }

  /** Where GitHub delivers events. */
  get webhookUrl(): string {
    return this.e.cfg.github.webhookUrl ?? `${this.e.cfg.publicUrl}/api/v1/integrations/github/webhook`;
  }

  /** Finishes creating the app: trades GitHub's one-time code for the credentials and starts using them. */
  async connect(code: string): Promise<{ slug: string; installUrl: string }> {
    const app = await this.client.convertManifest(code);
    await this.e.store.setKv('github:app', JSON.stringify({ id: app.id, slug: app.slug, pem: app.pem, webhook_secret: app.webhook_secret, html_url: app.html_url }));
    Object.assign(this.e.cfg.github, { appId: String(app.id), slug: app.slug, privateKey: app.pem, webhookSecret: app.webhook_secret });
    return { slug: app.slug, installUrl: `${app.html_url}/installations/new` };
  }

  label(f: LoadedFactory): string {
    return factoryLabel(f.definition?.factory.alias ?? f.definition?.factory.name ?? f.uid);
  }
  private factoriesFor(repo: string | undefined): LoadedFactory[] {
    return repo ? this.e.listFactories().filter((f) => f.definition?.factory.repositories.some((r) => `${r.owner}/${r.name}`.toLowerCase() === repo.toLowerCase())) : [];
  }
  private note(runId: string, text: string) {
    return this.e.appendEvents(runId, [{ type: 'system', text }]).catch(() => undefined);
  }

  // ================================================================ outbound

  /** An agent reported a pull request: label it, post the attribution comment, and record what GitHub knows about it. */
  async adopt(run: RunRecord, artifact: Artifact): Promise<void> {
    const at = this.client.parseUrl(artifact.url);
    if (!at || at.kind !== 'pull' || this.client.mode === 'none') return;
    const f = this.e.factory(run.factoryUid);
    const task = await this.e.store.tasks.get(run.taskId);
    try {
      const pr = await this.client.pull(at.repo, at.number);
      const ours = pr.user?.login === this.client.botLogin;
      const facts: PullRequestFacts = {
        ...artifact.facts, ...prFacts(pr),
        // A pull request somebody else opened was not watched from the start.
        historyComplete: artifact.facts?.historyComplete ?? (ours || this.client.mode === 'token'),
        interactions: { ...artifact.facts?.interactions, ...(!ours && !isBot(pr.user) && this.client.mode === 'app' ? { opened: 1 } : {}) },
      };
      this.e.emit({ type: 'artifact', artifact: await this.e.store.artifacts.update(artifact.id, { facts, draft: !!pr.draft, branch: artifact.branch ?? pr.head?.ref, base: artifact.base ?? pr.base?.ref, repo: artifact.repo ?? at.repo, title: artifact.title === artifact.url ? pr.title : artifact.title }) });

      const label = this.label(f);
      await this.client.ensureLabel(at.repo, label, `Work of the ${f.definition?.factory.name ?? 'factory'} factory`);
      await this.client.addLabels(at.repo, at.number, [label]);
      if (!(await this.client.comments(at.repo, at.number)).some((c) => c.body.includes(ATTRIBUTION_START) && c.body.includes(ATTRIBUTION_END)))
        await this.client.comment(at.repo, at.number, this.attribution(f, task, run));
      // Evidence attached before the pull request existed belongs on it too.
      await this.evidence(run.taskId);
    } catch (err) {
      await this.note(run.id, `GitHub: could not label or annotate ${artifact.url}: ${(err as Error).message}`);
    }
  }

  private attribution(f: LoadedFactory, task: Task | undefined, run: RunRecord): string {
    const root = task?.rootRunId ?? run.rootRunId;
    return [
      ATTRIBUTION_START,
      `Opened by the **${f.definition?.factory.name ?? 'factory'}** factory${task ? ` for "${task.title}"` : ''}.`,
      '',
      `[View run](${this.e.cfg.publicUrl}/runs/${root}) · [View conversation](${this.e.cfg.publicUrl}/tasks/${task?.id ?? run.taskId})`,
      ATTRIBUTION_END,
    ].join('\n');
  }

  /**
   * Keeps one comment on each of the task's pull requests listing the evidence its agents
   * attached. Links are permission-checked; with `artifacts.attachmentMode: embed` images are
   * shown inline instead, which makes them readable by anyone who has the URL.
   */
  async evidence(taskId: string): Promise<void> {
    if (this.client.mode === 'none') return;
    const arts = await this.e.store.artifacts.list({ taskId });
    const files = arts.filter((a) => a.kind === 'SCREENSHOT' || a.kind === 'FILE');
    if (!files.length) return;
    const base = `${this.e.cfg.publicUrl}/api/v1/agent/artifacts`;
    const embed = this.e.cfg.artifacts.attachmentMode === 'embed';
    const lines = files.map((a) => {
      const note = a.description ? ` — ${a.description.replace(/\s+/g, ' ')}` : '';
      return embed && a.kind === 'SCREENSHOT' && a.public ? `**${a.title}**${note}\n\n![${a.title}](${base}/${a.id}/content)` : `- [${a.title}](${base}/${a.id}/download)${a.kind === 'FILE' && a.mimeType?.startsWith('video/') ? ' (recording)' : ''}${note}`;
    });
    const body = [EVIDENCE_START, `**Evidence** · ${files.length} file${files.length > 1 ? 's' : ''} attached by the factory's agents`, '', ...lines, '', `[View conversation](${this.e.cfg.publicUrl}/tasks/${taskId})`, EVIDENCE_END].join('\n');
    for (const pr of arts.filter((a) => a.kind === 'PULL_REQUEST' && a.state === 'OPEN')) {
      const at = this.client.parseUrl(pr.url);
      if (!at || at.kind !== 'pull') continue;
      try {
        const existing = (await this.client.comments(at.repo, at.number)).find((c) => c.body.includes(EVIDENCE_START));
        if (existing) await this.client.updateComment(at.repo, existing.id, body);
        else await this.client.comment(at.repo, at.number, body);
      } catch (err) {
        await this.note(pr.runId, `GitHub: could not list the evidence on ${pr.url}: ${(err as Error).message}`);
      }
    }
  }

  /** Posts the foreman's message on the issue or pull request the task came from. */
  async mirror(task: Task, m: ThreadMessage): Promise<void> {
    if (m.role !== 'agent' || m.kind === 'update' || m.kind === 'event' || this.client.mode === 'none') return;
    const ref = /^github:([^#]+)#(\d+)$/.exec(task.source.provider === 'github' ? task.ticketRef ?? '' : '');
    if (!ref || !m.text.trim()) return;
    const footer = `[View in factory](${this.e.cfg.publicUrl}/runs/${m.runId ?? task.rootRunId})`;
    try {
      await this.client.comment(ref[1], Number(ref[2]), `${m.text.trim()}\n\n${footer}`);
    } catch (err) {
      if (m.runId) await this.note(m.runId, `GitHub: could not post the reply on ${task.ticketRef}: ${(err as Error).message}`);
    }
  }

  // ================================================================ inbound

  /** Handles one webhook delivery. */
  async receive(eventName: string, p: Json, deliveryId?: string): Promise<{ fires: number; duplicate?: boolean }> {
    if (deliveryId) {
      if (this.seen.has(deliveryId)) return { fires: 0, duplicate: true };
      this.seen.add(deliveryId);
      if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value!);
    }
    const repo: string | undefined = p.repository?.full_name;
    await this.definitionEvent(eventName, p, repo).catch((err) => console.error(`[github] definition event: ${(err as Error).message}`));
    const settled = await this.pullRequestEvent(eventName, p).catch((err) => { console.error(`[github] pull request event: ${(err as Error).message}`); return new Set<string>(); });

    let fires = 0;
    const factories = this.factoriesFor(repo);
    for (const ev of normalizeGithub(eventName, p, { botLogin: this.client.botLogin, handles: this.client.handles })) {
      const routed = await this.routeMention(ev, p, repo!, factories);
      for (const f of routed) {
        const started = await this.e.handleEvent(f.uid, ev, { skipTasks: settled });
        fires += started.length;
        // An issue the factory picks up carries its label from then on.
        const issue = p.issue && !p.issue.pull_request ? p.issue : undefined;
        if (issue && started.some((x) => x.taskId && !x.continued) && this.client.mode !== 'none') {
          const label = this.label(f);
          await this.client.ensureLabel(repo!, label, `Work of the ${f.definition?.factory.name} factory`).then(() => this.client.addLabels(repo!, issue.number, [label])).catch(() => undefined);
        }
      }
    }
    return { fires };
  }

  /**
   * A mention of the factory on an issue or pull request without any `factory:` label: one
   * factory in the repository takes it (and the label is added); several ask for the label.
   */
  private async routeMention(ev: FactoryEvent, p: Json, repo: string, factories: LoadedFactory[]): Promise<LoadedFactory[]> {
    if (!/_mentioned$/.test(ev.event) || !ev.attrs.mentions_factory) return factories;
    const subject = p.issue ?? p.pull_request;
    const labels: string[] = (subject?.labels ?? []).map((l: Json) => l.name);
    if (!subject || labels.some((l) => l.startsWith('factory:'))) return factories;
    if (factories.length === 1) {
      const label = this.label(factories[0]);
      ev.attrs.labels = [...labels, label];
      if (this.client.mode !== 'none')
        await this.client.ensureLabel(repo, label, `Work of the ${factories[0].definition?.factory.name} factory`).then(() => this.client.addLabels(repo, subject.number, [label])).catch(() => undefined);
      return factories;
    }
    if (this.client.mode !== 'none') {
      const body = factories.length
        ? `Several factories work in this repository. Add the label of the one you mean (${factories.map((f) => `\`${this.label(f)}\``).join(', ')}) and mention me again.`
        : 'No factory is connected to this repository yet. Add it to a factory\'s repositories, then mention me again.';
      await this.client.comment(repo, subject.number, body).catch(() => undefined);
    }
    return [];
  }

  /**
   * Records what happened to a pull request the factory reported, and passes on what the
   * task is waiting for. Returns the tasks that were told about a merge or close here, so the
   * same event is not delivered to them a second time through an automation.
   */
  private async pullRequestEvent(eventName: string, p: Json): Promise<Set<string>> {
    const told = new Set<string>();
    const pr: Json | undefined = p.pull_request ?? (p.issue?.pull_request ? p.issue : undefined);
    const url: string | undefined = p.pull_request?.html_url ?? p.issue?.pull_request?.html_url ?? p.issue?.html_url;
    if (!pr || !url || !['pull_request', 'pull_request_review', 'pull_request_review_comment', 'issue_comment'].includes(eventName)) return told;
    const human = !!p.sender && !isBot(p.sender);
    const login: string = p.sender?.login ?? 'someone';

    const known = (await this.e.store.artifacts.list({ url })).filter((a) => a.kind === 'PULL_REQUEST');
    // A pull request the factory did not open is only counted: it is what the factory's share of merges is measured against.
    if (!known.length && eventName === 'pull_request' && p.repository?.full_name && typeof pr.number === 'number') {
      const rec = {
        id: url, repo: String(p.repository.full_name).toLowerCase(), number: pr.number, author: pr.user?.login, openedAt: pr.created_at ?? now(),
        mergedAt: pr.merged ? pr.merged_at ?? now() : undefined, closedAt: pr.state === 'closed' ? pr.closed_at ?? now() : undefined,
      };
      if (await this.e.store.otherPulls.get(url)) await this.e.store.otherPulls.update(url, rec);
      else await this.e.store.otherPulls.insert(rec);
    }
    for (const art of known) {
      const facts: PullRequestFacts = { ...art.facts, interactions: { ...art.facts?.interactions } };
      const bump = (k: keyof NonNullable<PullRequestFacts['interactions']>, by = 1) => { facts.interactions![k] = Math.max(0, (facts.interactions![k] ?? 0) + by); };
      const patch: Partial<Artifact> = {};

      if (eventName === 'pull_request') {
        Object.assign(facts, prFacts(pr));
        patch.draft = !!pr.draft;
        if (p.action === 'closed') {
          Object.assign(patch, pr.merged ? { state: 'MERGED', mergedAt: pr.merged_at ?? now(), closedAt: pr.closed_at ?? now() } : { state: 'CLOSED', closedAt: pr.closed_at ?? now() });
          if (human) bump('pr_action');
        } else if (p.action === 'reopened') {
          Object.assign(patch, { state: 'OPEN', mergedAt: undefined, closedAt: undefined });
          if (human) bump('pr_action');
        } else if (p.action === 'ready_for_review' || p.action === 'converted_to_draft') {
          if (human) bump('pr_action');
        } else if (p.action === 'synchronize' && human) bump('code_push');
      } else if (eventName === 'pull_request_review' && human) {
        const kind = ({ approved: 'review_approved', changes_requested: 'review_changes_requested', commented: 'review_commented' } as const)[String(p.review?.state).toLowerCase() as 'approved'];
        if (p.action === 'submitted' && kind) {
          bump(kind);
          facts.firstHumanReviewAt ??= p.review?.submitted_at ?? now();
        } else if (p.action === 'dismissed' && kind) bump(kind, -1); // a dismissed review is not counted
      } else if (eventName === 'issue_comment' && p.action === 'created' && human) bump('comment');
      else if (eventName === 'pull_request_review_comment' && p.action === 'created' && human) bump('review_comment');

      const next = await this.e.store.artifacts.update(art.id, { ...patch, facts });
      this.e.emit({ type: 'artifact', artifact: next });

      const task = await this.e.store.tasks.get(art.taskId);
      if (!task || task.deletedAt || TERMINAL_STAGES.includes(task.stage)) continue;
      const open = await this.e.store.attention.list({ taskId: task.id, status: 'OPEN' });
      const about = (a: AttentionItem) => a.artifactIds?.includes(art.id) || a.links?.some((l) => l.url === url);
      const specReview = open.find((a) => a.kind === 'SPEC_REVIEW' && about(a));
      const prReview = open.find((a) => a.kind === 'PR_REVIEW' && (about(a) || !a.artifactIds?.length));

      if (eventName === 'pull_request' && p.action === 'closed') {
        const what = pr.merged ? `merged pull request ${url}` : `closed pull request ${url} without merging`;
        // The spec's own pull request closing is not the change landing.
        if (specReview && !prReview) continue;
        if (prReview) await this.e.resolveAttention(prReview.id, { action: pr.merged ? 'merged' : 'closed', message: `@${login} ${what} on GitHub.` }, undefined, true);
        else await this.e.notifyRun(task.rootRunId, 'github', `@${login} ${what}. ${pr.merged ? 'The change has landed: close out the task.' : 'Decide whether anything is left to do, then close out the task.'}`, `@${login} ${what}.`);
        told.add(task.id);
      } else if (eventName === 'pull_request_review' && p.action === 'submitted' && human) {
        const state = String(p.review?.state).toLowerCase();
        const body: string = (p.review?.body ?? '').trim();
        const where = p.review?.html_url ?? url;
        if (specReview && state === 'approved') {
          // Approving the spec's pull request approves the spec.
          await this.e.resolveAttention(specReview.id, { action: 'approve', message: `Approved on GitHub by @${login}.${body ? ` ${body}` : ''}` }, undefined, true);
        } else if (state === 'changes_requested' && (specReview || prReview)) {
          await this.e.resolveAttention((specReview ?? prReview)!.id, { action: 'request_changes', message: `@${login} requested changes on GitHub (${where})${body ? `:\n${body}` : '. Read the review comments on the pull request.'}` }, undefined, true);
        } else if (prReview && state === 'approved') {
          // Reviewed: nothing more is asked of a person here. The task now waits for the merge.
          await this.e.resolveAttention(prReview.id, { action: 'dismiss', message: `Approved on GitHub by @${login}.` }, undefined, true);
        }
      }
    }
    return told;
  }

  /** Events on the repository holding a GitHub-managed definition: follow the production branch, and check pull requests against it. */
  private async definitionEvent(eventName: string, p: Json, repo: string | undefined): Promise<void> {
    for (const f of this.e.listFactories()) {
      const o = f.origin;
      if (o.mode !== 'github' || !o.repo || o.repo.toLowerCase() !== repo?.toLowerCase()) continue;
      await this.client.tokenFor(o.repo).catch(() => undefined);
      if (eventName === 'push' && p.ref === `refs/heads/${o.branch}`) {
        await this.e.defs.follow(f, 'webhook');
      } else if (eventName === 'pull_request' && ['opened', 'synchronize', 'reopened', 'ready_for_review'].includes(p.action)) {
        const pr = p.pull_request;
        const everyBranch = f.definition?.factory.github?.factoryConfigChecks === 'all';
        if (pr.base?.ref !== o.branch && !everyBranch) continue;
        if (pr.head?.repo?.full_name?.toLowerCase() !== o.repo.toLowerCase()) continue; // forks are not checked
        await this.configCheck(f, pr);
      }
    }
  }

  /** The `warp/factory-config` check: validates the definition at the pull request's head and reports what merging would change. */
  private async configCheck(f: LoadedFactory, pr: Json): Promise<void> {
    const o = f.origin;
    const name = `warp/factory-config${o.directory ? ` (${o.directory})` : ''}`;
    const head: string = pr.head.sha;
    const prefix = o.directory ? `${o.directory}/` : '';
    try {
      const touched = (await this.client.pullFiles(o.repo!, pr.number)).filter((file) => file.startsWith(prefix));
      if (!touched.length) {
        await this.client.checkRun(o.repo!, { name, head_sha: head, conclusion: 'success', title: 'Definition unchanged', summary: 'This pull request does not change the factory definition.' });
        return;
      }
      const { files, changes } = this.e.defs.inspect(f, pr.head.ref, head);
      const res = loadDefinition(files);
      const errors = res.diagnostics.filter((d) => d.severity === 'error');
      const line = (d: Diagnostic) => `- \`${d.file}\`${d.path ? ` › \`${d.path}\`` : ''}: ${d.message}`;
      if (errors.length) {
        await this.client.checkRun(o.repo!, { name, head_sha: head, conclusion: 'failure', title: `${errors.length} problem${errors.length > 1 ? 's' : ''} in the factory definition`, summary: errors.map(line).join('\n') });
      } else {
        const by = (status: string) => changes.filter((c) => c.status === status).map((c) => `\`${c.path}\``);
        const warnings = res.diagnostics.filter((d) => d.severity === 'warning');
        await this.client.checkRun(o.repo!, {
          name, head_sha: head, conclusion: 'success', title: 'The factory definition is valid',
          summary: [
            `Merging into \`${pr.base.ref}\` would:`,
            `- create: ${by('added').join(', ') || 'nothing'}`, `- update: ${by('modified').join(', ') || 'nothing'}`, `- delete: ${by('deleted').join(', ') || 'nothing'}`,
            ...(warnings.length ? ['', 'Warnings:', ...warnings.map(line)] : []),
          ].join('\n'),
        });
      }
    } catch (err) {
      console.error(`[github] ${name} on ${o.repo}#${pr.number}: ${(err as Error).message}`);
    }
  }

  /** How GitHub is connected, for the dashboard and for Factory MCP's connection tools. */
  async status() {
    const repos = [...new Set(this.e.listFactories().flatMap((f) => (f.definition?.factory.repositories ?? []).filter((r) => (r.codeForge ?? 'GITHUB') === 'GITHUB').map((r) => `${r.owner}/${r.name}`)))];
    return {
      mode: this.client.mode, bot_login: this.client.botLogin ?? null, mention_handles: this.client.handles, webhook_url: this.webhookUrl,
      app_url: this.client.cfg.slug && this.client.mode === 'app' ? `${this.e.cfg.github.webUrl}/apps/${this.client.cfg.slug}` : null,
      // Opening this in a browser creates the app on GitHub and returns here with its credentials.
      create_app_url: this.client.mode === 'app' ? null : `${this.e.cfg.publicUrl}/api/v1/integrations/github/app/new`,
      webhook_secret_configured: !!this.e.cfg.github.webhookSecret,
      repositories: await Promise.all(repos.map(async (repo) => ({ repo, accessible: this.client.mode === 'none' ? false : await this.client.canAccess(repo) }))),
    };
  }
}

/** The fields of a pull request payload that are kept as facts. */
function prFacts(pr: Json): PullRequestFacts {
  const out: PullRequestFacts = { title: pr.title, authorLogin: pr.user?.login, updatedAt: pr.updated_at };
  for (const [key, from] of [['additions', 'additions'], ['deletions', 'deletions'], ['changedFiles', 'changed_files'], ['commits', 'commits']] as const)
    if (typeof pr[from] === 'number') out[key] = pr[from];
  return out;
}
