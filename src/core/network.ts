/**
 * Outbound network policy for runs, as Warp defines it (docs: factory-as-code › networkPolicy).
 * A run is unrestricted until the factory or the agent declares a policy. Once either does,
 * only the hosts allowed by the two scopes together are reachable, minus any host either scope
 * denies, plus what the run needs to function at all (the control plane, the repositories'
 * code host, its MCP servers, its model provider).
 *
 * The built-in policies have Warp's names and version scheme; the host lists are this
 * project's, since Warp only serves its own to signed-in clients.
 */
import type { Definition, LoadedAgent } from '../definition/load.js';

export interface BuiltinPolicy { name: string; version: string; allowedHosts: string[] }

export const BUILTIN_POLICIES: BuiltinPolicy[] = [
  { name: 'warp/claude-code', version: '1.0.0', allowedHosts: ['api.anthropic.com', 'claude.ai', 'console.anthropic.com', 'platform.claude.com', 'statsig.anthropic.com'] },
  { name: 'warp/codex', version: '1.0.0', allowedHosts: ['api.openai.com', 'auth.openai.com', 'chatgpt.com'] },
  {
    name: 'warp/package-registries', version: '1.0.0',
    allowedHosts: [
      'registry.npmjs.org', 'registry.yarnpkg.com', 'nodejs.org', 'pypi.org', 'files.pythonhosted.org', 'crates.io', 'index.crates.io', 'static.crates.io', 'static.rust-lang.org',
      'proxy.golang.org', 'sum.golang.org', 'go.dev', 'rubygems.org', 'repo.maven.apache.org', 'repo1.maven.org', 'plugins.gradle.org', 'services.gradle.org', 'api.nuget.org',
      'github.com', 'codeload.github.com', 'objects.githubusercontent.com', 'raw.githubusercontent.com', 'release-assets.githubusercontent.com', 'deb.debian.org', 'security.debian.org',
      'archive.ubuntu.com', 'security.ubuntu.com', 'dl-cdn.alpinelinux.org',
    ],
  },
];

const parts = (v: string) => v.split('.').map(Number);
const newer = (a: string, b: string) => { const [x, y] = [parts(a), parts(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

/** Hosts of `<name>@<selector>`: an exact version, a caret range (`^1`), or `latest`. Undefined when nothing matches. */
export function builtinHosts(ref: string): string[] | undefined {
  const [name, selector = 'latest'] = ref.split('@');
  const versions = BUILTIN_POLICIES.filter((p) => p.name === name).sort((a, b) => newer(b.version, a.version));
  const hit = selector === 'latest' ? versions[0]
    : selector.startsWith('^') ? versions.find((p) => parts(p.version)[0] === Number(selector.slice(1).split('.')[0]) && newer(p.version, `${selector.slice(1)}.0.0`.split('.').slice(0, 3).join('.')) >= 0)
    : versions.find((p) => p.version === selector);
  return hit?.allowedHosts;
}

type Policy = { allowedHosts?: string[]; deniedHosts?: string[]; extends?: string | string[] } | null | undefined;

export interface ResolvedPolicy {
  /** False: no scope declared a policy, so outbound access is unrestricted. */
  restricted: boolean;
  /** Reachable hosts, lower-case. Meaningful only when `restricted`. */
  allowed: string[];
  /** `extends` references that match no built-in policy. */
  unknown: string[];
}

/**
 * Combines the factory's and the agent's policy. `required` are the hosts the run cannot
 * function without; a policy cannot block them.
 */
export function resolvePolicy(def: Definition, agent: LoadedAgent, required: string[]): ResolvedPolicy {
  const scopes: Policy[] = [def.factory.networkPolicy, (agent.doc as { networkPolicy?: Policy }).networkPolicy];
  // An omitted or null policy contributes no restriction; `{}` does.
  if (scopes.every((p) => p === undefined || p === null)) return { restricted: false, allowed: [], unknown: [] };
  const allowed = new Set<string>();
  const denied = new Set<string>();
  const unknown: string[] = [];
  for (const p of scopes) {
    if (!p) continue;
    for (const h of p.allowedHosts ?? []) allowed.add(h.toLowerCase());
    for (const ref of p.extends === undefined ? [] : Array.isArray(p.extends) ? p.extends : [p.extends]) {
      const hosts = builtinHosts(ref);
      if (hosts) for (const h of hosts) allowed.add(h);
      else unknown.push(ref);
    }
    for (const h of p.deniedHosts ?? []) denied.add(h.toLowerCase());
  }
  // A denial at either scope wins over an allowance at either scope.
  for (const h of denied) allowed.delete(h);
  for (const h of required) if (h) allowed.add(h.toLowerCase());
  return { restricted: true, allowed: [...allowed].sort(), unknown };
}

export const hostOf = (url: string | undefined): string | undefined => {
  try {
    return url ? new URL(url).hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
};
