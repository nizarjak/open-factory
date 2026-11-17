/**
 * The "direct" runner backend: a work item's workspace is a directory on this machine holding
 * a checkout of each factory repository (a git worktree when the repository is local, a clone
 * otherwise). A container backend would implement the same function against a sandbox.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Config } from '../config.js';
import type { CleanupJob, TurnJob } from '../core/job.js';
import { launch } from './sandbox.js';
import type { DefinitionFile } from '../core/types.js';
import { readDefinitionDir } from '../definition/load.js';

const exec = promisify(execFile);
export const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd, maxBuffer: 32 * 1024 * 1024 })).stdout.trim();

export const workspaceDir = (dataDir: string, workspaceId: string) => path.join(dataDir, 'workspaces', workspaceId);

/** Creates (or reuses) the workspace for the job's work item and returns its directory. */
export async function prepareWorkspace(job: TurnJob, dataDir: string, log: (text: string) => void, cfg?: Config): Promise<string> {
  const root = workspaceDir(dataDir, job.workspaceId);
  const meta = path.join(root, '.factory');
  fs.mkdirSync(meta, { recursive: true });
  const { branch } = job.workspace;

  for (const repo of job.workspace.repositories) {
    const dest = path.join(root, repo.name);
    if (fs.existsSync(path.join(dest, '.git'))) continue;
    if (repo.path && fs.existsSync(repo.path)) {
      await git(repo.path, 'worktree', 'prune');
      const exists = await git(repo.path, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).then(() => true, () => false);
      await git(repo.path, 'worktree', 'add', ...(exists ? [dest, branch] : ['-b', branch, dest, ...(repo.ref ? [repo.ref] : [])]));
      log(`Checked out ${repo.owner}/${repo.name} from ${repo.path} on branch ${branch}${repo.ref ? ` at ${repo.ref.slice(0, 12)}` : ''}`);
    } else if (repo.url) {
      // The job's environment carries the factory's GitHub credentials, when it has any.
      await exec('git', ['clone', '--quiet', repo.url, dest], { maxBuffer: 32 * 1024 * 1024, env: { ...process.env, ...job.env } });
      await git(dest, 'checkout', '-b', branch, ...(repo.ref ? [repo.ref] : []));
      log(`Cloned ${repo.url} on branch ${branch}${repo.ref ? ` at ${repo.ref.slice(0, 12)}` : ''}`);
    } else {
      throw new Error(`no source configured for repository ${repo.owner}/${repo.name}`);
    }
    const base = await git(dest, 'rev-parse', 'HEAD').catch(() => '');
    fs.writeFileSync(path.join(meta, `base-${repo.name}`), base);
  }

  // Skills are written where both generic agents (.agents) and Claude Code (.claude) look for them.
  for (const skill of job.workspace.skills) {
    for (const dir of ['.agents', '.claude']) {
      for (const f of skill.files) {
        const dest = path.join(root, dir, 'skills', skill.name, f.path);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, f.content);
      }
    }
  }

  // The factory's own definition, editable by agents; `.factory/definition-base` remembers what was handed out.
  const defDir = path.join(root, DEFINITION_DIR);
  const baseDir = path.join(meta, 'definition-base');
  const untouched = !fs.existsSync(defDir) || sameFiles(readDefinitionDir(defDir), fs.existsSync(baseDir) ? readDefinitionDir(baseDir) : []);
  if (untouched) {
    // Nobody has edited the checkout, so refresh it to the definition as it is now.
    for (const dir of [defDir, baseDir]) {
      fs.rmSync(dir, { recursive: true, force: true });
      for (const f of job.workspace.definition) {
        const dest = path.join(dir, f.path);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, f.content);
      }
    }
  }

  const marker = path.join(meta, 'setup-done');
  if (job.workspace.setupCommands.length && !fs.existsSync(marker)) {
    for (const cmd of job.workspace.setupCommands) {
      log(`Setup: ${cmd}`);
      try {
        // Setup runs where the agent will: in the runner's container when the backend is sandboxed.
        const how = cfg ? launch(cfg, job, root, 'sh', ['-c', cmd], job.env) : { command: 'sh', args: ['-c', cmd], env: job.env, cwd: root };
        await exec(how.command, how.args, { cwd: how.cwd, env: { ...process.env, ...how.env }, maxBuffer: 32 * 1024 * 1024, timeout: 15 * 60_000 });
      } catch (e) {
        const err = e as { stderr?: string; message: string };
        throw new Error(`environment setup failed at \`${cmd}\`: ${(err.stderr || err.message).trim().slice(-800)}`);
      }
    }
    fs.writeFileSync(marker, new Date().toISOString());
  }
  return root;
}

/** Commit the work item's branch started from, for a repository in the workspace. */
export function baseCommit(root: string, repoName: string): string | undefined {
  try {
    return fs.readFileSync(path.join(root, '.factory', `base-${repoName}`), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

export const DEFINITION_DIR = 'factory-definition';

const sameFiles = (a: DefinitionFile[], b: DefinitionFile[]) => a.length === b.length && a.every((f, i) => f.path === b[i].path && f.content === b[i].content);

/** What the agents changed under ./factory-definition, relative to what the workspace was given. */
export function definitionChanges(root: string): { files: DefinitionFile[]; deleted: string[] } | undefined {
  const defDir = path.join(root, DEFINITION_DIR);
  const baseDir = path.join(root, '.factory', 'definition-base');
  if (!fs.existsSync(defDir) || !fs.existsSync(baseDir)) return undefined;
  const base = new Map(readDefinitionDir(baseDir).map((f) => [f.path, f.content]));
  const now = readDefinitionDir(defDir);
  const files = now.filter((f) => base.get(f.path) !== f.content);
  const deleted = [...base.keys()].filter((p) => !now.some((f) => f.path === p));
  return files.length || deleted.length ? { files, deleted } : undefined;
}

const diffLocks = new Map<string, Promise<string>>();

/** Everything a work item changed in its repositories since it started, committed or not. */
export function workspaceDiff(root: string, repoNames: string[], limit = 60_000): Promise<string> {
  // Several judges may ask about the same workspace at once, and staging takes git's index lock.
  const next = (diffLocks.get(root) ?? Promise.resolve('')).then(() => computeDiff(root, repoNames, limit));
  diffLocks.set(root, next.catch(() => ''));
  return next;
}

async function computeDiff(root: string, repoNames: string[], limit: number): Promise<string> {
  const parts: string[] = [];
  for (const name of repoNames) {
    const dir = path.join(root, name);
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    const base = baseCommit(root, name);
    try {
      await git(dir, 'add', '-A');
      parts.push(await git(dir, 'diff', '--cached', ...(base ? [base] : [])));
    } catch { /* an unreadable repository contributes no evidence */ }
  }
  const diff = parts.filter(Boolean).join('\n');
  return diff.length > limit ? `${diff.slice(0, limit)}\n… [diff truncated]` : diff;
}

/** Removes a workspace, its worktrees and the branch created for it. */
export async function cleanupWorkspace(job: CleanupJob, dataDir: string): Promise<void> {
  const root = workspaceDir(dataDir, job.workspaceId);
  for (const repo of job.repositories) {
    if (!repo.path || !fs.existsSync(repo.path)) continue;
    await git(repo.path, 'worktree', 'remove', '--force', path.join(root, repo.name)).catch(() => undefined);
    await git(repo.path, 'worktree', 'prune').catch(() => undefined);
    await git(repo.path, 'branch', '-D', job.branch).catch(() => undefined);
  }
  fs.rmSync(root, { recursive: true, force: true });
}
