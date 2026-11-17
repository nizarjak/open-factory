/**
 * GitHub API access for the factory's GitHub App.
 *
 * With an app configured (`github.appId` + private key), the server acts as the app's bot
 * account: it mints short-lived installation tokens for its own calls and for the agents'
 * `gh` and `git`, so pull requests are opened by the bot rather than by whoever runs the
 * server. A personal access token (`github.token`) is the fallback for trying things out; the
 * "bot" is then that token's user.
 */
import { createSign } from 'node:crypto';

export interface GithubConfig {
  /** REST API root. `https://api.github.com`, or an Enterprise Server's `/api/v3`. */
  apiUrl: string;
  /** Web root, for links: `https://github.com`. */
  webUrl: string;
  appId?: string;
  /** PEM-encoded private key of the app. */
  privateKey?: string;
  /** The app's slug; its bot account is `<slug>[bot]` and people mention it as `@<slug>`. */
  slug?: string;
  /** Personal access token used when no app is configured. */
  token?: string;
  webhookSecret?: string;
  /** Extra handles that count as mentioning the factory (besides the app's slug). */
  mentionHandles: string[];
  /** Where GitHub should deliver events, when this server is not reachable at its public URL (a tunnel, for local use). */
  webhookUrl?: string;
}

/** Permissions and events the app asks for: the ones Warp's GitHub App lists, minus what this server never uses. */
export const APP_PERMISSIONS = {
  actions: 'write', administration: 'read', checks: 'write', contents: 'write', issues: 'write', metadata: 'read', pull_requests: 'write', statuses: 'read', workflows: 'write', members: 'read',
} as const;
export const APP_EVENTS = [
  'issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'push', 'check_suite', 'check_run', 'workflow_run', 'status',
] as const;

/**
 * The manifest GitHub turns into an app in one step (docs.github.com: "Registering a GitHub App
 * from a manifest"). `callback` receives the temporary code that is exchanged for the credentials.
 */
export function appManifest(o: { name: string; publicUrl: string; webhookUrl: string; callback: string }) {
  return {
    name: o.name, url: o.publicUrl, hook_attributes: { url: o.webhookUrl, active: true }, redirect_url: o.callback, public: false,
    description: 'Lets a self-hosted software factory work in your repositories: it opens pull requests, replies on issues and reads CI.',
    default_permissions: APP_PERMISSIONS, default_events: APP_EVENTS,
  };
}

export class GithubError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');

export class GithubClient {
  private installations = new Map<string, number>();
  private tokens = new Map<number, { token: string; expiresAt: number }>();

  constructor(public cfg: GithubConfig) {}

  /** Exchanges the code GitHub hands back after an app was created from a manifest for the app's credentials. */
  async convertManifest(code: string): Promise<{ id: number; slug: string; pem: string; webhook_secret: string; html_url: string }> {
    const res = await fetch(`${this.cfg.apiUrl}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: 'POST', headers: { accept: 'application/vnd.github+json', 'user-agent': 'factory-server' } });
    if (!res.ok) throw new GithubError(res.status, `GitHub did not accept the code (${res.status}); it is valid for one hour and can be used once`);
    return (await res.json()) as { id: number; slug: string; pem: string; webhook_secret: string; html_url: string };
  }

  /** `app`: acting as a GitHub App. `token`: acting as a user. `none`: no credentials of its own. */
  get mode(): 'app' | 'token' | 'none' {
    return this.cfg.appId && this.cfg.privateKey ? 'app' : this.cfg.token ? 'token' : 'none';
  }
  /** Login whose actions are the factory's own (so its events can be told apart from people's). */
  get botLogin(): string | undefined {
    return this.mode === 'app' && this.cfg.slug ? `${this.cfg.slug}[bot]` : undefined;
  }
  /** Handles that address the factory in a comment, lower-case, without `@`. */
  get handles(): string[] {
    return [...new Set([this.cfg.slug, ...this.cfg.mentionHandles].filter((h): h is string => !!h).map((h) => h.toLowerCase()))];
  }

  /** A JSON Web Token identifying the app itself, valid for a few minutes. */
  private appJwt(): string {
    const nowS = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const body = b64url(JSON.stringify({ iat: nowS - 60, exp: nowS + 540, iss: this.cfg.appId }));
    const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(this.cfg.privateKey!);
    return `${head}.${body}.${b64url(sig)}`;
  }

  private async raw(method: string, path: string, auth: string, body?: unknown): Promise<any> {
    const res = await fetch(`${this.cfg.apiUrl}${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'factory-server', authorization: auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    });
    const text = await res.text();
    const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : undefined;
    if (!res.ok) throw new GithubError(res.status, `GitHub ${method} ${path}: ${res.status} ${typeof data === 'object' ? data?.message ?? '' : String(data).slice(0, 200)}`.trim());
    return data;
  }

  /** A token that can act on `repo` (`owner/name`), or undefined when the server has no credentials for it. */
  async tokenFor(repo: string): Promise<string | undefined> {
    if (this.mode === 'token') return this.cfg.token;
    if (this.mode !== 'app') return undefined;
    let id = this.installations.get(repo);
    if (id === undefined) {
      try {
        id = (await this.raw('GET', `/repos/${repo}/installation`, `Bearer ${this.appJwt()}`)).id as number;
      } catch (e) {
        if (e instanceof GithubError && e.status === 404) return undefined; // the app is not installed on this repository
        throw e;
      }
      this.installations.set(repo, id);
    }
    const cached = this.tokens.get(id);
    if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
    const t = await this.raw('POST', `/app/installations/${id}/access_tokens`, `Bearer ${this.appJwt()}`, {});
    this.tokens.set(id, { token: t.token, expiresAt: Date.parse(t.expires_at) });
    return t.token;
  }

  /** The token most recently minted for `repo`, if it is still valid. For callers that cannot wait. */
  cachedToken(repo: string): string | undefined {
    if (this.mode === 'token') return this.cfg.token;
    const id = this.installations.get(repo);
    const cached = id === undefined ? undefined : this.tokens.get(id);
    return cached && cached.expiresAt - Date.now() > 60_000 ? cached.token : undefined;
  }

  /** Calls the API as the factory's bot. Throws when the server has no credentials for the repository. */
  async api<T = any>(repo: string, method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.tokenFor(repo);
    if (!token) throw new GithubError(403, `no GitHub credentials for ${repo}: ${this.mode === 'app' ? 'the app is not installed on it' : 'configure a GitHub App or a token'}`);
    return this.raw(method, path.startsWith('/') ? path : `/repos/${repo}/${path}`, `Bearer ${token}`, body);
  }

  /** Whether the app is installed on (or the token can see) the repository. */
  async canAccess(repo: string): Promise<boolean> {
    try {
      if (this.mode === 'app') return (await this.tokenFor(repo)) !== undefined;
      if (this.mode === 'token') return !!(await this.raw('GET', `/repos/${repo}`, `Bearer ${this.cfg.token}`));
    } catch { /* unreachable or forbidden */ }
    return false;
  }

  // ---------------------------------------------------------------- operations

  /** Creates the label when it does not exist. */
  async ensureLabel(repo: string, name: string, description: string): Promise<void> {
    try {
      await this.api(repo, 'POST', 'labels', { name, color: '5b6cff', description: description.slice(0, 100) });
    } catch (e) {
      if (!(e instanceof GithubError) || e.status !== 422) throw e; // 422: it already exists
    }
  }
  addLabels(repo: string, number: number, labels: string[]) {
    return this.api(repo, 'POST', `issues/${number}/labels`, { labels });
  }
  async comments(repo: string, number: number): Promise<{ id: number; body: string; user?: { login: string } }[]> {
    return this.api(repo, 'GET', `issues/${number}/comments?per_page=100`);
  }
  comment(repo: string, number: number, body: string) {
    return this.api(repo, 'POST', `issues/${number}/comments`, { body });
  }
  updateComment(repo: string, id: number, body: string) {
    return this.api(repo, 'PATCH', `issues/comments/${id}`, { body });
  }
  pull(repo: string, number: number) {
    return this.api(repo, 'GET', `pulls/${number}`);
  }
  createPull(repo: string, o: { title: string; head: string; base: string; body: string; draft?: boolean }) {
    return this.api(repo, 'POST', 'pulls', o);
  }
  /** A pull request's changes as one patch, for showing to a judge. */
  async pullPatch(repo: string, number: number): Promise<string> {
    const files = await this.api<{ filename: string; status: string; patch?: string }[]>(repo, 'GET', `pulls/${number}/files?per_page=100`);
    return files.map((f) => `--- ${f.filename} (${f.status})\n${f.patch ?? '(binary or too large)'}`).join('\n\n');
  }
  async pullFiles(repo: string, number: number): Promise<string[]> {
    const files = await this.api<{ filename: string }[]>(repo, 'GET', `pulls/${number}/files?per_page=100`);
    return files.map((f) => f.filename);
  }
  checkRun(repo: string, o: { name: string; head_sha: string; conclusion: 'success' | 'failure' | 'neutral'; title: string; summary: string }) {
    return this.api(repo, 'POST', 'check-runs', { name: o.name, head_sha: o.head_sha, status: 'completed', conclusion: o.conclusion, output: { title: o.title, summary: o.summary.slice(0, 60_000) } });
  }

  /**
   * Environment for an agent's `gh` and `git`: a token for the repositories, https remotes
   * rewritten to carry it, and the bot's commit identity. Empty when there are no credentials.
   */
  async agentEnv(repos: string[]): Promise<Record<string, string>> {
    let token: string | undefined;
    for (const repo of repos) if ((token = await this.tokenFor(repo).catch(() => undefined))) break;
    if (!token) return {};
    const host = new URL(this.cfg.webUrl).host;
    const env: Record<string, string> = {
      GH_TOKEN: token, GITHUB_TOKEN: token,
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.https://x-access-token:${token}@${host}/.insteadOf`, GIT_CONFIG_VALUE_0: `https://${host}/`,
    };
    if (host !== 'github.com') env.GH_HOST = host;
    if (this.botLogin) {
      const email = `${this.cfg.slug}[bot]@users.noreply.${host}`;
      Object.assign(env, { GIT_AUTHOR_NAME: this.botLogin, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: this.botLogin, GIT_COMMITTER_EMAIL: email });
    }
    return env;
  }

  /** `owner/name` and number of a pull request or issue URL on this GitHub host. */
  parseUrl(url: string | undefined): { repo: string; number: number; kind: 'pull' | 'issue' } | undefined {
    const m = new RegExp(`^${this.cfg.webUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+/[^/]+)/(pull|issues)/(\\d+)`).exec(url ?? '');
    return m ? { repo: m[1], number: Number(m[3]), kind: m[2] === 'pull' ? 'pull' : 'issue' } : undefined;
  }
}
