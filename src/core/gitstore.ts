/**
 * A bare git repository holding a factory definition's history.
 *
 * Warp keeps every definition in a repository: its own hidden one for a Warp-managed factory,
 * the team's for a GitHub-managed one. Saving is a commit, an agent's proposal is a branch, and
 * approving merges it. This class is that repository. It needs no working tree: commits are
 * written with `git fast-import` and read back with `git cat-file`, so the tree always holds
 * exactly the files the definition loader was given.
 *
 * Git runs with the user's and the system's configuration switched off, so settings such as
 * commit signing or a global ignore file cannot change what gets stored.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DefinitionFile } from './types.js';

export interface GitAuthor { name: string; email: string }
export interface GitCommit { sha: string; message: string; author: string; committedAt: string; files: string[]; parents: string[] }
export interface FileChange { path: string; status: 'added' | 'modified' | 'deleted' }

const MAX_BUFFER = 64 * 1024 * 1024;
const join = (prefix: string | undefined, p: string) => (prefix ? `${prefix.replace(/\/+$/, '')}/${p}` : p);

export class GitStore {
  constructor(readonly dir: string) {}

  /** Opens the repository, creating it (with `main` as its first branch) when it does not exist. */
  static open(dir: string): GitStore {
    const store = new GitStore(dir);
    if (!fs.existsSync(path.join(dir, 'HEAD'))) {
      fs.mkdirSync(dir, { recursive: true });
      store.git(['init', '--quiet', '--bare', '--initial-branch=main']);
    }
    return store;
  }

  git(args: string[], input?: string | Buffer, extraEnv: Record<string, string> = {}): string {
    return execFileSync('git', args, {
      cwd: this.dir, input, maxBuffer: MAX_BUFFER, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_DIR: this.dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...extraEnv },
    }).toString('utf8');
  }
  private try(args: string[]): string | undefined {
    try {
      return this.git(args).trim();
    } catch {
      return undefined;
    }
  }

  /** Commit a ref points at, or null when the ref does not exist. */
  head(ref: string): string | null {
    return this.try(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) || null;
  }
  branchHead(branch: string): string | null {
    return this.head(`refs/heads/${branch}`);
  }
  branches(): string[] {
    return (this.try(['for-each-ref', '--format=%(refname:short)', 'refs/heads']) ?? '').split('\n').filter(Boolean);
  }

  /** The text files at `ref`, optionally only those under `prefix` (returned relative to it). */
  files(ref: string, prefix?: string): DefinitionFile[] {
    const base = prefix ? `${prefix.replace(/\/+$/, '')}/` : '';
    const listing = this.try(['ls-tree', '-r', '-z', ref, ...(base ? ['--', base] : [])]);
    if (!listing) return [];
    const entries = listing.split('\0').filter(Boolean).map((line) => {
      const [meta, file] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)];
      const [, type, sha] = meta.split(' ');
      return { type, sha, file };
    }).filter((x) => x.type === 'blob');
    if (!entries.length) return [];
    const out = execFileSync('git', ['cat-file', '--batch'], {
      cwd: this.dir, input: entries.map((x) => x.sha).join('\n') + '\n', maxBuffer: MAX_BUFFER,
      env: { ...process.env, GIT_DIR: this.dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    const files: DefinitionFile[] = [];
    let at = 0;
    for (const entry of entries) {
      const eol = out.indexOf(0x0a, at);
      const size = Number(out.subarray(at, eol).toString('utf8').split(' ')[2]);
      const body = out.subarray(eol + 1, eol + 1 + size);
      at = eol + 1 + size + 1;
      if (!body.includes(0)) files.push({ path: entry.file.slice(base.length), content: body.toString('utf8') });
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Writes one commit on `branch` and returns its SHA. `from` is its first parent (default: the
   * branch's current head). Without `prefix` the commit's tree is exactly `files`; with it, only
   * the files under that directory are replaced and the rest of the tree is kept.
   */
  commit(branch: string, files: DefinitionFile[], o: { message: string; author: GitAuthor; from?: string | null; mergeOf?: string; prefix?: string; at?: Date }): string {
    const ref = `refs/heads/${branch}`;
    const parent = o.from === undefined ? this.branchHead(branch) : o.from;
    const when = `${Math.floor((o.at ?? new Date()).getTime() / 1000)} +0000`;
    const who = `${o.author.name.replace(/[<>\n]/g, '')} <${o.author.email.replace(/[<>\n\s]/g, '')}>`;
    const chunks: Buffer[] = [];
    const line = (s: string) => chunks.push(Buffer.from(`${s}\n`));
    const data = (s: string) => {
      const b = Buffer.from(s, 'utf8');
      line(`data ${b.length}`);
      chunks.push(b, Buffer.from('\n'));
    };
    line(`commit ${ref}`);
    line(`author ${who} ${when}`);
    line(`committer ${who} ${when}`);
    data(o.message);
    if (parent) line(`from ${parent}`);
    if (o.mergeOf) line(`merge ${o.mergeOf}`);
    if (o.prefix && parent) for (const old of this.files(parent, o.prefix)) line(`D ${quote(join(o.prefix, old.path))}`);
    else line('deleteall');
    for (const f of files) {
      line(`M 100644 inline ${quote(join(o.prefix, f.path))}`);
      data(f.content);
    }
    line('done');
    this.git(['fast-import', '--quiet', '--force', '--done'], Buffer.concat(chunks));
    return this.branchHead(branch)!;
  }

  /** Newest first. `files` lists the paths each commit changed (relative to `prefix` when given). */
  log(ref: string, limit = 50, prefix?: string): GitCommit[] {
    const base = prefix ? `${prefix.replace(/\/+$/, '')}/` : '';
    const out = this.try(['log', `--max-count=${limit}`, '--format=%x1e%H%x1f%P%x1f%an%x1f%cI%x1f%B%x1f', '--name-only', '--no-renames', '-m', '--first-parent', ref, ...(base ? ['--', base] : [])]);
    if (!out) return [];
    return out.split('\x1e').filter((s) => s.trim()).map((rec) => {
      const [sha, parents, author, committedAt, message, names] = rec.split('\x1f');
      return {
        sha: sha.trim(), parents: parents.split(' ').filter(Boolean), author, committedAt, message: message.trim(),
        files: (names ?? '').split('\n').map((s) => s.trim()).filter(Boolean).map((p) => (base && p.startsWith(base) ? p.slice(base.length) : p)),
      };
    });
  }

  /** Unified diff of `to` against `from` (either may be a commit, or null for an empty tree). */
  diff(from: string | null, to: string | null, prefix?: string): string {
    const empty = this.git(['hash-object', '-t', 'tree', '/dev/null']).trim();
    return this.git(['diff', '--no-color', '--no-renames', from ?? empty, to ?? empty, ...(prefix ? ['--', prefix] : [])]);
  }
  changes(from: string | null, to: string | null, prefix?: string): FileChange[] {
    const empty = this.git(['hash-object', '-t', 'tree', '/dev/null']).trim();
    const base = prefix ? `${prefix.replace(/\/+$/, '')}/` : '';
    return this.git(['diff', '--name-status', '--no-renames', '-z', from ?? empty, to ?? empty, ...(prefix ? ['--', prefix] : [])]).split('\0').filter(Boolean)
      .reduce<FileChange[]>((acc, part, i, all) => {
        if (i % 2 === 0) acc.push({ status: part === 'A' ? 'added' : part === 'D' ? 'deleted' : 'modified', path: (all[i + 1] ?? '').slice(base.length) });
        return acc;
      }, []);
  }

  mergeBase(a: string, b: string): string | null {
    return this.try(['merge-base', a, b]) || null;
  }
  isAncestor(ancestor: string, of: string): boolean {
    try {
      this.git(['merge-base', '--is-ancestor', ancestor, of]);
      return true;
    } catch {
      return false;
    }
  }

  /** Three-way merge of two commits without a working tree. Returns the merged tree, or the conflicting paths. */
  mergeTree(ours: string, theirs: string): { tree: string } | { conflicts: string[] } {
    try {
      return { tree: this.git(['merge-tree', '--write-tree', '--no-messages', ours, theirs]).trim().split('\n')[0] };
    } catch (e) {
      const out = String((e as { stdout?: Buffer }).stdout ?? '');
      const conflicts = [...new Set(out.split('\n').slice(1).map((l) => l.split('\t')[1]).filter(Boolean))];
      if (!conflicts.length) throw e;
      return { conflicts };
    }
  }
  /** Files of a tree object (as returned by mergeTree). */
  treeFiles(tree: string, prefix?: string): DefinitionFile[] {
    return this.files(tree, prefix);
  }
  /** Records a merge commit for an already merged tree and moves `branch` to it. */
  commitMerge(branch: string, tree: string, parents: string[], o: { message: string; author: GitAuthor }): string {
    const env = { GIT_AUTHOR_NAME: o.author.name, GIT_AUTHOR_EMAIL: o.author.email, GIT_COMMITTER_NAME: o.author.name, GIT_COMMITTER_EMAIL: o.author.email };
    const sha = this.git(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', o.message], undefined, env).trim();
    this.git(['update-ref', `refs/heads/${branch}`, sha]);
    return sha;
  }

  deleteBranch(branch: string) {
    this.try(['update-ref', '-d', `refs/heads/${branch}`]);
  }

  // ---------------------------------------------------------------- remotes (GitHub-managed definitions)

  /** Mirrors every branch of `url` into this repository. Throws when the remote cannot be reached. */
  fetch(url: string) {
    this.git(['fetch', '--quiet', '--prune', '--force', url, '+refs/heads/*:refs/heads/*']);
  }
  push(url: string, branch: string) {
    this.git(['push', '--quiet', '--force', url, `refs/heads/${branch}:refs/heads/${branch}`]);
  }
}

/** fast-import path quoting: only needed for paths with special characters. */
function quote(p: string): string {
  return /^"|[\n\\]/.test(p) ? `"${p.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')}"` : p;
}
