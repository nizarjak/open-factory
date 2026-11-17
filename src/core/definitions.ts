/**
 * Where factory definitions live and how they change.
 *
 * Following Warp, a definition is either **managed** — this server keeps it in a repository of
 * its own, the dashboard edits it, and every save is a commit — or **managed in GitHub** — it
 * lives in the team's repository, changes arrive by merging to the production branch, and it is
 * read-only here. In both, an agent proposes a change on a branch that a person reviews, and a
 * non-production branch can be tracked so runs can be dispatched against it before it merges
 * (Warp's "Factory Branches").
 *
 * What is this project's own: a managed definition's files also sit in a plain directory, so
 * they can be edited with any editor while `wf dev` runs; edits found there are committed as
 * they are loaded. Warp hides its managed repository entirely.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DefinitionConfig } from '../config.js';
import { type Definition, loadDefinition, readDefinitionDir } from '../definition/load.js';
import { ApiError, type Engine, type LoadedFactory } from './engine.js';
import { type FileChange, type GitAuthor, type GitCommit, GitStore } from './gitstore.js';
import { taskBranch } from './prompts.js';
import { type RunRecord, now } from './store.js';
import type { DefinitionFile, DefinitionProposal, Diagnostic, Principal, Task } from './types.js';
import { resourceUid } from './uid.js';

export interface DefinitionOrigin {
  mode: 'managed' | 'github';
  /** Identity of the source; a factory keeps its UID for as long as this stays the same. */
  key: string;
  /** Managed: directory holding the files. */
  dir?: string;
  /** GitHub-managed: URL git fetches from. */
  remote?: string;
  /** `owner/name`, when the remote is a GitHub repository. */
  repo?: string;
  /** Production branch. */
  branch: string;
  /** Directory of the definition inside the repository. */
  directory?: string;
}

export type SyncTrigger = 'webhook' | 'explicit_apply' | 'anti_entropy' | 'source_link';

/** One attempt to bring a branch's definition into effect (Warp's FactorySyncItem). */
export interface SyncRecord {
  id: string;
  seq: number;
  factoryUid: string;
  branchUid: string;
  branch: string;
  targetSha: string;
  trigger: SyncTrigger;
  status: 'running' | 'success' | 'failed' | 'noop';
  planSummary?: string;
  /** JSON list of diagnostics, when the definition did not validate. */
  diagnostics?: string;
  createdAt: string;
  updatedAt: string;
}

/** A non-production branch whose definition this server keeps loaded. */
export interface BranchRecord {
  /** Branch UID. */
  id: string;
  factoryUid: string;
  branch: string;
  sourceGeneration: string;
  lastSuccessSha?: string;
  lastSyncedAt?: string;
  lastError?: string;
  /** The task whose agent proposed this branch, if any. */
  taskId?: string;
  createdAt: string;
  /** Tracking retired. */
  deletedAt?: string;
}

const same = (a: DefinitionFile[], b: DefinitionFile[]) => a.length === b.length && a.every((f, i) => f.path === b[i].path && f.content === b[i].content);
const authorOf = (p: Principal | undefined, fallback: Principal): GitAuthor => {
  const who = p ?? fallback;
  return { name: who.displayName ?? who.uid, email: who.email ?? `${who.uid}@users.factory.invalid` };
};
const FACTORY: GitAuthor = { name: 'factory', email: 'factory@factory.invalid' };

export function originOf(cfg: DefinitionConfig): DefinitionOrigin {
  if (cfg.git) {
    const directory = cfg.git.directory?.replace(/^\/+|\/+$/g, '') || undefined;
    return { mode: 'github', key: `git:${cfg.git.url}#${directory ?? ''}`, remote: cfg.git.url, repo: cfg.git.repo, branch: cfg.git.branch ?? 'main', directory };
  }
  const dir = path.resolve(cfg.path!);
  // The key of a managed definition is its directory, as it was before origins existed.
  return { mode: 'managed', key: dir, dir, branch: 'main' };
}

export class Definitions {
  private repos = new Map<string, GitStore>();
  /** Loaded definitions of tracked non-production branches, by branch UID. */
  private branchDefs = new Map<string, { definition: Definition; sha: string; files: DefinitionFile[] }>();
  private seq = 0;
  private lastCheck = 0;

  constructor(private e: Engine) {}

  async init() {
    this.seq = (await this.e.store.syncs.list({}, { desc: true, limit: 1 }))[0]?.seq ?? 0;
  }

  repo(f: { uid: string }): GitStore {
    let r = this.repos.get(f.uid);
    if (!r) this.repos.set(f.uid, (r = GitStore.open(path.join(this.e.cfg.dataDir, 'definitions', `${f.uid}.git`))));
    return r;
  }
  branchUid(f: { uid: string }, branch: string) {
    return resourceUid(f.uid, 'branch', branch);
  }
  /** Changes when the factory is pointed at another repository, branch or directory. */
  sourceGeneration(o: DefinitionOrigin) {
    return createHash('sha256').update(`${o.mode}\n${o.key}\n${o.branch}`).digest('hex').slice(0, 16);
  }
  webUrl(o: DefinitionOrigin, branch = o.branch): string | undefined {
    return o.repo ? `https://github.com/${o.repo}/tree/${branch}${o.directory ? `/${o.directory}` : ''}` : undefined;
  }

  // ================================================================ loading

  /** Loads or reloads the definition at `cfg`. An invalid definition keeps the last valid one active. */
  load(cfg: DefinitionConfig, o: { trigger?: SyncTrigger; message?: string; by?: Principal } = {}): LoadedFactory {
    const origin = originOf(cfg);
    return origin.mode === 'managed' ? this.loadManaged(origin, o) : this.loadRemote(origin, o.trigger ?? 'source_link');
  }

  reload(f: LoadedFactory, o: { trigger?: SyncTrigger; message?: string; by?: Principal } = {}): LoadedFactory {
    return f.origin.mode === 'managed' ? this.loadManaged(f.origin, o) : this.loadRemote(f.origin, o.trigger ?? 'explicit_apply');
  }

  private loadManaged(origin: DefinitionOrigin, o: { trigger?: SyncTrigger; message?: string; by?: Principal }): LoadedFactory {
    let files: DefinitionFile[] = [];
    let diagnostics: Diagnostic[];
    let definition: Definition | undefined;
    try {
      files = readDefinitionDir(origin.dir!);
      ({ definition, diagnostics } = loadDefinition(files));
    } catch (e) {
      diagnostics = [{ severity: 'error', file: 'factory.yaml', message: `cannot read ${origin.dir}: ${(e as Error).message}` }];
    }
    const f = this.e._register(origin, definition, diagnostics);
    const repo = this.repo(f);
    const head = repo.branchHead('main');
    if (definition) {
      // Every valid state of the files is a commit, whether it came from the dashboard or an editor.
      if (!head || !same(repo.files(head), files)) {
        const sha = repo.commit('main', files, { message: o.message ?? (head ? 'Edit definition files' : 'Initial definition'), author: authorOf(o.by, this.e.owner) });
        this.record(f, origin.branch, sha, o.trigger ?? (head ? 'anti_entropy' : 'source_link'), 'success', `${repo.changes(head, sha).length} file(s) changed`);
        f.headSha = sha;
      } else f.headSha = head;
    } else {
      f.headSha = head;
      this.record(f, origin.branch, head ?? '', o.trigger ?? 'anti_entropy', 'failed', undefined, diagnostics);
    }
    return f;
  }

  private loadRemote(origin: DefinitionOrigin, trigger: SyncTrigger): LoadedFactory {
    // The UID has to be known before the repository can be opened, and it only depends on the origin.
    const id = this.e._identify(origin.key);
    const repo = this.repo(id);
    let diagnostics: Diagnostic[] = [];
    let definition: Definition | undefined;
    let head: string | null = null;
    try {
      repo.fetch(this.remote(origin));
      head = repo.branchHead(origin.branch);
      if (!head) throw new Error(`branch "${origin.branch}" does not exist in ${origin.remote}`);
      ({ definition, diagnostics } = loadDefinition(repo.files(head, origin.directory)));
    } catch (e) {
      diagnostics = [{ severity: 'error', file: 'factory.yaml', message: `cannot read the definition from ${origin.remote}: ${(e as Error).message.split('\n')[0]}` }];
    }
    const before = this.e._peek(id.uid);
    const f = this.e._register(origin, definition, diagnostics);
    if (definition) {
      const changed = before?.headSha !== head;
      this.record(f, origin.branch, head!, trigger, changed ? 'success' : 'noop', changed ? `${repo.changes(before?.headSha ?? null, head, origin.directory).length} file(s) changed` : undefined);
      f.headSha = head;
    } else {
      f.headSha = before?.headSha ?? null;
      this.record(f, origin.branch, head ?? '', trigger, 'failed', undefined, diagnostics);
    }
    return f;
  }

  /** Git URL of a remote definition, carrying the GitHub App's token when one is at hand. */
  private remote(o: DefinitionOrigin): string {
    const token = o.repo ? this.e.github.client.cachedToken(o.repo) : undefined;
    return token && /^https:\/\//.test(o.remote!) ? o.remote!.replace(/^https:\/\//, `https://x-access-token:${token}@`) : o.remote!;
  }

  /** The production branch moved (a webhook said so): load it, and close reviews whose branch has landed. */
  async follow(f: LoadedFactory, trigger: SyncTrigger): Promise<void> {
    this.loadRemote(f.origin, trigger);
    await this.settleMerged(this.e.factory(f.uid));
  }

  /** The definition files at `sha` of `branch`, and what they change against production. For pull request checks. */
  inspect(f: LoadedFactory, branch: string, sha: string): { files: DefinitionFile[]; changes: FileChange[] } {
    const repo = this.repo(f);
    repo.fetch(this.remote(f.origin));
    const head = repo.head(sha) ?? repo.branchHead(branch);
    if (!head) throw new Error(`commit ${sha} of ${branch} is not in ${f.origin.remote}`);
    return { files: repo.files(head, f.origin.directory), changes: repo.changes(repo.branchHead(f.origin.branch), head, f.origin.directory) };
  }

  /**
   * Periodic check ("anti-entropy"): picks up merges to a GitHub-managed production branch that
   * no webhook announced, and closes definition reviews whose branch has landed.
   */
  async tick(force = false) {
    const every = this.e.cfg.definitionSyncSeconds * 1000;
    if (!force && Date.now() - this.lastCheck < every) return;
    this.lastCheck = Date.now();
    for (const f of this.e.listFactories()) {
      if (f.origin.mode !== 'github') continue;
      try {
        const repo = this.repo(f);
        repo.fetch(this.remote(f.origin));
        if (repo.branchHead(f.origin.branch) !== f.headSha) this.loadRemote(f.origin, 'anti_entropy');
        await this.settleMerged(this.e.factory(f.uid));
      } catch (e) {
        console.error(`[definitions] ${f.uid}: ${(e as Error).message.split('\n')[0]}`);
      }
    }
  }

  private record(f: LoadedFactory, branch: string, targetSha: string, trigger: SyncTrigger, status: SyncRecord['status'], planSummary?: string, diagnostics?: Diagnostic[]) {
    const ts = now();
    const seq = ++this.seq;
    void this.e.store.syncs.insert({
      id: String(seq), seq, factoryUid: f.uid, branchUid: this.branchUid(f, branch), branch, targetSha, trigger, status, planSummary,
      diagnostics: diagnostics?.length ? JSON.stringify(diagnostics) : undefined, createdAt: ts, updatedAt: ts,
    }).catch((e) => console.error(`[definitions] could not record a sync: ${(e as Error).message}`));
  }

  // ================================================================ files, history

  /** The files of the running definition (or of a tracked branch). */
  files(f: LoadedFactory, branchUid?: string): DefinitionFile[] {
    if (branchUid) {
      const b = this.branchDefs.get(branchUid);
      if (b) return b.files;
    }
    if (f.origin.mode === 'managed') return readDefinitionDir(f.origin.dir!);
    return f.headSha ? this.repo(f).files(f.headSha, f.origin.directory) : [];
  }

  private assertEditable(f: LoadedFactory) {
    if (f.origin.mode !== 'managed')
      throw new ApiError(409, 'operation_not_supported', `this factory's definition is managed in ${f.origin.repo ?? f.origin.remote}; change it there through a pull request`, undefined, { reason: 'managed_in_github' });
  }

  /** Validates the definition with the given edits applied, then writes and commits them. Nothing is written when it is invalid. */
  save(f: LoadedFactory, changed: DefinitionFile[], deleted: string[] = [], o: { message?: string; by?: Principal; trigger?: SyncTrigger } = {}): LoadedFactory {
    this.assertEditable(f);
    const dir = f.origin.dir!;
    const safe = (p: string) => {
      const abs = path.resolve(dir, p);
      if (!abs.startsWith(dir + path.sep) || p.split('/').some((s) => s.startsWith('.'))) throw new ApiError(400, 'invalid_request', `invalid path "${p}"`);
      return abs;
    };
    const merged = new Map(readDefinitionDir(dir).map((x) => [x.path, x.content]));
    for (const d of deleted) { safe(d); merged.delete(d); }
    for (const c of changed) { safe(c.path); merged.set(c.path, c.content); }
    const res = loadDefinition([...merged].map(([p, content]) => ({ path: p, content })));
    if (!res.definition) throw new ApiError(422, 'invalid_definition', 'the definition did not validate; nothing was saved', res.diagnostics);
    for (const d of deleted) fs.rmSync(safe(d), { force: true });
    for (const c of changed) {
      fs.mkdirSync(path.dirname(safe(c.path)), { recursive: true });
      fs.writeFileSync(safe(c.path), c.content);
    }
    const names = [...changed.map((c) => c.path), ...deleted];
    return this.loadManaged(f.origin, { trigger: o.trigger ?? 'explicit_apply', by: o.by, message: o.message?.trim() || `Update ${names.length === 1 ? names[0] : `${names.length} files`}` });
  }

  history(f: LoadedFactory, limit = 50): GitCommit[] {
    const repo = this.repo(f);
    return repo.branchHead(f.origin.branch) ? repo.log(`refs/heads/${f.origin.branch}`, limit, f.origin.directory) : [];
  }

  filesAt(f: LoadedFactory, sha: string): DefinitionFile[] {
    const repo = this.repo(f);
    if (!repo.head(sha)) throw new ApiError(404, 'resource_not_found', `commit "${sha}" not found`);
    return repo.files(sha, f.origin.directory);
  }

  diffOf(f: LoadedFactory, sha: string): string {
    const repo = this.repo(f);
    const commit = repo.log(sha, 1)[0];
    if (!commit) throw new ApiError(404, 'resource_not_found', `commit "${sha}" not found`);
    return repo.diff(commit.parents[0] ?? null, commit.sha, f.origin.directory);
  }

  /** Rolls the definition back to how it was at `sha`, as a new commit. */
  restore(f: LoadedFactory, sha: string, by?: Principal): LoadedFactory {
    this.assertEditable(f);
    const target = this.filesAt(f, sha);
    const current = readDefinitionDir(f.origin.dir!);
    const keep = new Set(target.map((x) => x.path));
    return this.save(f, target, current.filter((x) => !keep.has(x.path)).map((x) => x.path), { by, message: `Restore the definition as of ${sha.slice(0, 7)}` });
  }

  // ================================================================ proposals

  /**
   * Records an agent's edits to the definition as a branch and returns the proposal a person
   * reviews. `changed` and `deleted` are relative to the production definition. Throws
   * `invalid_definition` (with diagnostics) when the result does not validate.
   */
  async propose(f: LoadedFactory, task: Task, run: RunRecord, changed: DefinitionFile[], deleted: string[], summary: string): Promise<DefinitionProposal | undefined> {
    const repo = this.repo(f);
    const base = f.headSha ?? repo.branchHead(f.origin.branch);
    const current = new Map(this.files(f).map((x) => [x.path, x.content]));
    const files = changed.filter((x) => current.get(x.path) !== x.content);
    const gone = deleted.filter((p) => current.has(p));
    if (!files.length && !gone.length) return undefined;
    const merged = new Map(current);
    for (const d of gone) merged.delete(d);
    for (const x of files) merged.set(x.path, x.content);
    const next = [...merged].map(([p, content]) => ({ path: p, content })).sort((a, b) => a.path.localeCompare(b.path));
    const check = loadDefinition(next);
    if (!check.definition) throw new ApiError(422, 'invalid_definition', 'the proposed definition does not validate', check.diagnostics);

    const branch = taskBranch(task.workspaceId ?? task.id);
    const tip = repo.branchHead(branch);
    // Later proposals of the same task stack on its branch, unless that branch has already landed.
    const from = tip && base && !repo.isAncestor(tip, base) ? tip : base;
    const headSha = repo.commit(branch, next, { message: `${summary.split('\n')[0].slice(0, 120)}\n\nProposed by the ${run.agentName} agent in run ${run.id}.`, author: { name: `${run.agentName} agent`, email: FACTORY.email }, from, prefix: f.origin.directory });
    const rec = await this.track(f, branch, task.id);
    this.branchDefs.set(rec.id, { definition: check.definition, sha: headSha, files: next });
    await this.e.store.branches.update(rec.id, { lastSuccessSha: headSha, lastSyncedAt: now(), lastError: undefined });
    this.record(f, branch, headSha, 'source_link', 'success', `${files.length + gone.length} file(s) changed`);

    let pullRequestUrl: string | undefined;
    if (f.origin.mode === 'github') {
      repo.push(this.remote(f.origin), branch);
      pullRequestUrl = await this.openPullRequest(f, branch, summary);
    }
    return { summary, branch, branchUid: rec.id, baseSha: base, headSha, pullRequestUrl, files: repo.changes(base, headSha, f.origin.directory), diff: repo.diff(base, headSha, f.origin.directory) };
  }

  /** Best effort: opens a pull request for a pushed proposal, as the GitHub App when there is one, else with the `gh` CLI. */
  private async openPullRequest(f: LoadedFactory, branch: string, summary: string): Promise<string | undefined> {
    if (!f.origin.repo) return undefined;
    const title = summary.split('\n')[0].slice(0, 120);
    if (this.e.github.client.mode !== 'none') {
      try {
        return (await this.e.github.client.createPull(f.origin.repo, { title, head: branch, base: f.origin.branch, body: summary })).html_url;
      } catch (e) {
        console.error(`[definitions] could not open a pull request for ${branch}: ${(e as Error).message}`);
        return undefined;
      }
    }
    try {
      const out = execFileSync('gh', ['pr', 'create', '--repo', f.origin.repo, '--head', branch, '--base', f.origin.branch, '--title', title, '--body', summary], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }).toString();
      return /https?:\/\/\S+/.exec(out)?.[0];
    } catch (e) {
      // An existing pull request for the branch is fine; anything else is reported in the review.
      const text = String((e as { stderr?: Buffer }).stderr ?? (e as Error).message);
      return /https?:\/\/\S+\/pull\/\d+/.exec(text)?.[0];
    }
  }

  /** Approve & merge: merges a proposal's branch into production and applies the result. */
  merge(f: LoadedFactory, p: DefinitionProposal, by: Principal | undefined, note?: string): LoadedFactory {
    const repo = this.repo(f);
    const prod = repo.branchHead(f.origin.branch);
    const tip = repo.branchHead(p.branch);
    if (!tip || !prod) throw new ApiError(409, 'conflict', `branch "${p.branch}" no longer exists`);
    if (repo.isAncestor(tip, prod)) return f;
    const merged = repo.mergeTree(prod, tip);
    if ('conflicts' in merged)
      throw new ApiError(409, 'conflict', `the change conflicts with newer edits to ${merged.conflicts.join(', ')}; ask the agent to update its proposal`, undefined, { reason: 'merge_conflict' });
    const files = repo.treeFiles(merged.tree, f.origin.directory);
    const check = loadDefinition(files);
    if (!check.definition) throw new ApiError(422, 'invalid_definition', 'merged with the current definition, the change no longer validates; nothing was applied', check.diagnostics);
    const message = `Merge ${p.branch}: ${p.summary.split('\n')[0].slice(0, 100)}${note ? `\n\n${note}` : ''}`;
    if (f.origin.mode === 'github') {
      // Without a pull request there is nowhere else to merge, so the merge is pushed to production.
      if (p.pullRequestUrl) throw new ApiError(409, 'operation_not_supported', `this change is a pull request; review and merge it at ${p.pullRequestUrl}`, undefined, { reason: 'managed_in_github' });
      repo.commitMerge(f.origin.branch, merged.tree, [prod, tip], { message, author: authorOf(by, this.e.owner) });
      repo.push(this.remote(f.origin), f.origin.branch);
      return this.loadRemote(f.origin, 'explicit_apply');
    }
    // The directory may hold edits made since the last load; a merge must not silently discard them.
    const onDisk = readDefinitionDir(f.origin.dir!);
    if (!same(onDisk, repo.files(prod))) this.loadManaged(f.origin, {});
    const sha = repo.commitMerge('main', merged.tree, [repo.branchHead('main')!, tip], { message, author: authorOf(by, this.e.owner) });
    const target = repo.files(sha);
    const keep = new Set(target.map((x) => x.path));
    for (const old of readDefinitionDir(f.origin.dir!)) if (!keep.has(old.path)) fs.rmSync(path.join(f.origin.dir!, old.path), { force: true });
    for (const x of target) {
      const abs = path.join(f.origin.dir!, x.path);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, x.content);
    }
    this.record(f, f.origin.branch, sha, 'explicit_apply', 'success', `merged ${p.branch}`);
    return this.loadManaged(f.origin, { trigger: 'explicit_apply', by });
  }

  /** Closes open definition reviews whose branch is now part of production (merged on the code host). */
  private async settleMerged(f: LoadedFactory) {
    const repo = this.repo(f);
    const prod = repo.branchHead(f.origin.branch);
    if (!prod) return;
    for (const item of await this.e.store.attention.list({ factoryUid: f.uid, status: 'OPEN' })) {
      const p = item.proposal;
      if (item.kind !== 'DEFINITION_REVIEW' || !p?.headSha || !('branch' in p) || !repo.head(p.headSha) || !repo.isAncestor(p.headSha, prod)) continue;
      await this.e.resolveAttention(item.id, { action: 'merged', message: 'The definition change was merged.' }, undefined, true);
    }
  }

  // ================================================================ tracked branches

  /** Starts (or resumes) tracking a branch. */
  private async track(f: LoadedFactory, branch: string, taskId?: string): Promise<BranchRecord> {
    const id = this.branchUid(f, branch);
    const sourceGeneration = this.sourceGeneration(f.origin);
    const old = await this.e.store.branches.get(id);
    if (old) return this.e.store.branches.update(id, { deletedAt: undefined, taskId: taskId ?? old.taskId, sourceGeneration });
    return this.e.store.branches.insert({ id, factoryUid: f.uid, branch, sourceGeneration, taskId, createdAt: now() });
  }

  /**
   * Resolves the branch a run was dispatched against, tracking it on first use, and loads its
   * definition. The production branch resolves to `undefined`.
   */
  async resolveBranch(f: LoadedFactory, name: string): Promise<BranchRecord | undefined> {
    const branch = name.replace(/^refs\/heads\//, '');
    if (!branch || /[\s~^:?*\[\\]|\.\.|@\{/.test(branch)) throw new ApiError(400, 'invalid_request', '`branch` must be the exact name of a branch of the definition repository');
    if (branch === f.origin.branch) return undefined;
    const repo = this.repo(f);
    if (f.origin.mode === 'github') repo.fetch(this.remote(f.origin));
    if (!repo.branchHead(branch)) throw new ApiError(400, 'invalid_request', `branch "${branch}" does not exist in the definition repository`);
    const id = this.branchUid(f, branch);
    let rec = await this.e.store.branches.get(id);
    if (!rec || rec.deletedAt) rec = await this.track(f, branch);
    await this.syncBranch(f, rec, 'source_link');
    if (!this.branchDefs.has(id)) throw new ApiError(409, 'conflict', `the definition on branch "${branch}" does not validate; fix it before running against it`);
    return (await this.e.store.branches.get(id))!;
  }

  /** Reads the branch head, validates it and makes it the branch's loaded definition. */
  async syncBranch(f: LoadedFactory, rec: BranchRecord, trigger: SyncTrigger): Promise<void> {
    const repo = this.repo(f);
    try {
      if (f.origin.mode === 'github') repo.fetch(this.remote(f.origin));
      const head = repo.branchHead(rec.branch);
      if (!head) throw new Error(`branch "${rec.branch}" no longer exists`);
      if (this.branchDefs.get(rec.id)?.sha === head && rec.lastSuccessSha === head) return this.record(f, rec.branch, head, trigger, 'noop');
      const files = repo.files(head, f.origin.directory);
      const res = loadDefinition(files);
      if (!res.definition) {
        this.record(f, rec.branch, head, trigger, 'failed', undefined, res.diagnostics);
        await this.e.store.branches.update(rec.id, { lastError: res.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.file}: ${d.message}`).join('; ') });
        return;
      }
      this.branchDefs.set(rec.id, { definition: res.definition, sha: head, files });
      this.record(f, rec.branch, head, trigger, 'success');
      await this.e.store.branches.update(rec.id, { lastSuccessSha: head, lastSyncedAt: now(), lastError: undefined });
    } catch (e) {
      await this.e.store.branches.update(rec.id, { lastError: (e as Error).message.split('\n')[0] }).catch(() => undefined);
    }
  }

  /** The definition a run executes with: its branch's when it was dispatched against one, else production's. */
  definitionFor(run: Pick<RunRecord, 'factoryUid' | 'configSource'>): Definition {
    if (!run.configSource) return this.e.def(run.factoryUid);
    const loaded = this.branchDefs.get(run.configSource.branchUid);
    if (loaded) return loaded.definition;
    // After a restart the branch is read again on first use.
    const f = this.e.factory(run.factoryUid);
    const repo = this.repo(f);
    const head = repo.branchHead(run.configSource.branch);
    const files = head ? repo.files(head, f.origin.directory) : [];
    const res = head ? loadDefinition(files) : undefined;
    if (!res?.definition) throw new ApiError(409, 'conflict', `the definition on branch "${run.configSource.branch}" is gone or no longer validates`);
    this.branchDefs.set(run.configSource.branchUid, { definition: res.definition, sha: head!, files });
    return res.definition;
  }

  async branch(f: LoadedFactory, branchUid: string): Promise<BranchRecord> {
    const rec = await this.e.store.branches.get(branchUid);
    if (!rec || rec.factoryUid !== f.uid) throw new ApiError(404, 'resource_not_found', `branch "${branchUid}" is not tracked by this factory`);
    return rec;
  }

  /** What is currently known about a tracked branch. Reads the repository; changes nothing. */
  async observe(f: LoadedFactory, rec: BranchRecord) {
    const attempts = await this.e.store.syncs.list({ factoryUid: f.uid, branchUid: rec.id }, { desc: true, limit: 1 });
    let head: string | null = null;
    let readable = true;
    try {
      head = this.repo(f).branchHead(rec.branch);
    } catch {
      readable = false;
    }
    const state = rec.deletedAt ? 'DELETED' as const
      : !readable ? 'UNKNOWN' as const
      : attempts[0]?.status === 'running' ? 'SYNCING' as const
      : attempts[0]?.status === 'failed' && attempts[0].targetSha === head ? 'FAILED' as const
      : !rec.lastSuccessSha ? 'UNSYNCED' as const
      : rec.lastSuccessSha === head ? 'FRESH' as const : 'STALE' as const;
    return { rec, state, head, latest: attempts[0] as SyncRecord | undefined };
  }

  async untrack(f: LoadedFactory, branchUid: string): Promise<void> {
    const rec = await this.e.store.branches.get(branchUid);
    if (!rec || rec.factoryUid !== f.uid) return;
    const active = (await this.e.store.runs.list({ factoryUid: f.uid, state: ['QUEUED', 'INPROGRESS'] })).some((r) => r.configSource?.branchUid === branchUid);
    if (active) throw new ApiError(409, 'conflict', 'runs are still executing against this branch', undefined, { retryable: true });
    await this.e.store.branches.update(branchUid, { deletedAt: now() });
    this.branchDefs.delete(branchUid);
  }

  /** Files and changes of a proposal recorded before proposals were branches. */
  static legacyChanges(p: { files?: unknown[]; deleted?: string[] }): FileChange[] {
    return [...(p.files ?? []).map((x) => ({ path: (x as DefinitionFile).path, status: 'modified' as const })), ...(p.deleted ?? []).map((d) => ({ path: d, status: 'deleted' as const }))];
  }
}
