/**
 * Who is calling, and what their factory role lets them do.
 *
 * Without an API key configured the server is a single person's: every request is the owner.
 * With `WF_API_KEY` set, a request must carry that key (the owner) or a key issued to a user or
 * service account, and Warp's roles apply (docs.warp.dev/factories/permissions):
 *
 *   Factory user   view the factory and run work
 *   Editor         also edit the definition, agents, automations, scorers, benchmarks; create factories
 *   Admin          also manage roles, users, secrets, budgets and integrations
 *
 * A person's role on a factory is the one assigned for it, else their team-wide role, else the
 * team default, else Editor. Team admins are Admin everywhere.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { ApiError, type Engine } from '../core/engine.js';
import { now } from '../core/store.js';
import type { Principal } from '../core/types.js';

export type Level = 'USER' | 'EDITOR' | 'ADMIN';
const RANK: Record<Level, number> = { USER: 0, EDITOR: 1, ADMIN: 2 };

export const hashKey = (token: string) => createHash('sha256').update(token).digest('hex');

export class Access {
  constructor(private e: Engine) {}

  /** Resolves the caller from a bearer token. Undefined: the token is not one this server knows. */
  async authenticate(token: string | undefined): Promise<Principal | undefined> {
    const { apiKey } = this.e.cfg;
    if (!apiKey) return this.e.owner;
    if (!token) return undefined;
    if (token === apiKey) return this.e.owner;
    const key = (await this.e.store.apiKeys.list({ hash: hashKey(token) }))[0];
    const user = key && (await this.e.store.users.get(key.userUid));
    if (!key || !user) return undefined;
    // Touched at most once a minute, so reads do not turn into writes.
    if (!key.lastUsedAt || Date.now() - Date.parse(key.lastUsedAt) > 60_000) void this.e.store.apiKeys.update(key.id, { lastUsedAt: now() }).catch(() => undefined);
    return { type: user.serviceAccount ? 'service_account' : 'user', uid: user.id, displayName: user.displayName, email: user.email };
  }

  /** The caller's effective role on a factory (`*`: team-wide). */
  async role(p: Principal, factoryUid: string): Promise<Level> {
    const user = await this.e.store.users.get(p.uid);
    if (!user) return 'USER';
    if (user.admin) return 'ADMIN';
    const assigned = factoryUid === '*' ? undefined : await this.e.store.roles.get(`${factoryUid}:${p.uid}`);
    const teamWide = await this.e.store.roles.get(`*:${p.uid}`);
    return assigned?.role ?? teamWide?.role ?? ((await this.e.store.getKv('roles:team_default')) as Level | undefined) ?? 'EDITOR';
  }

  async require(p: Principal, factoryUid: string, level: Level, what: string): Promise<void> {
    if (RANK[await this.role(p, factoryUid)] < RANK[level])
      throw new ApiError(403, 'not_authorized', `${what} needs the ${level === 'ADMIN' ? 'Admin' : level === 'EDITOR' ? 'Editor' : 'Factory user'} role${factoryUid === '*' ? '' : ' on this factory'}`);
  }

  /** Issues a key for a user. The token is returned once and only its hash is kept. */
  async issueKey(userUid: string, name: string): Promise<{ id: string; token: string; prefix: string }> {
    const token = `wfk_${randomBytes(24).toString('base64url')}`;
    const id = randomBytes(8).toString('hex');
    await this.e.store.apiKeys.insert({ id, userUid, name: name.trim() || 'API key', hash: hashKey(token), prefix: token.slice(0, 9), createdAt: now() });
    return { id, token, prefix: token.slice(0, 9) };
  }
}

/**
 * What each write needs beyond being signed in. Reads and running work (dispatching, following
 * up, answering) need only the Factory user role, which every member has. First match wins.
 */
const RULES: [method: RegExp, path: RegExp, level: Level, what: string][] = [
  [/^(POST|PUT|PATCH|DELETE)$/, /^\/app\/(secrets|budgets|users|policy)(\/|$)/, 'ADMIN', 'Managing secrets, budgets, users and team policy'],
  [/^(PUT|DELETE)$/, /^\/app\/factory\/[^/]+\/integrations\//, 'ADMIN', 'Connecting an integration'],
  [/^(PUT|PATCH|DELETE)$/, /^\/(factory\/[^/]+|team\/[^/]+)\/(factory-roles|default-factory-role)/, 'ADMIN', 'Managing factory roles'],
  [/^(POST|PUT|PATCH|DELETE)$/, /^\/app\/factory\/[^/]+\/(files|reload|history\/)/, 'EDITOR', 'Editing the definition'],
  [/^(POST|PUT|DELETE)$/, /^\/app\/(factory\/[^/]+\/)?memory(-stores)?(\/|$)/, 'EDITOR', 'Editing memory'],
  [/^(POST|PATCH|DELETE)$/, /^\/factory\/[^/]+\/scorers(\/[^/]+)?$/, 'EDITOR', 'Editing scorers'],
  [/^(POST|PATCH|DELETE)$/, /^\/factory\/[^/]+\/benchmarks(\/[^/]+)?(\/tasks(\/[^/]+)?)?$/, 'EDITOR', 'Editing benchmark suites'],
  [/^(POST|DELETE)$/, /^\/factory\/[^/]+\/branches\//, 'EDITOR', 'Managing definition branches'],
];

/** The role a request needs, and the factory it concerns (`*` when it is not about one). */
export function requirement(method: string, path: string): { level: Level; what: string; factory: string } | undefined {
  for (const [m, p, level, what] of RULES) {
    if (!m.test(method) || !p.test(path)) continue;
    return { level, what, factory: /^\/(?:app\/)?factory\/([^/]+)/.exec(path)?.[1] ?? '*' };
  }
  return undefined;
}

export const principalOf = (c: Context): Principal => c.get('principal' as never) as Principal;
