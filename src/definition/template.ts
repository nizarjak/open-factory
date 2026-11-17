/** Starting definitions: what `wf init` and "create factory" write. */
import fs from 'node:fs';
import path from 'node:path';
import type { DefinitionFile } from '../core/types.js';
import { readDefinitionDir } from './load.js';

/** `factory:<alias>`: whitespace collapsed, at most 42 characters, as Warp derives its routing label. */
export function factoryLabel(alias: string): string {
  let a = alias.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if ([...a].length > 42) a = `${[...a].slice(0, 41).join('')}…`;
  return `factory:${a}`;
}

const TEMPLATE = path.resolve(import.meta.dirname, '..', '..', 'templates', 'default');
/** Warp's default stage agents; the foreman is always included. */
export const TEMPLATE_AGENTS = ['triage', 'spec', 'implement', 'review'] as const;
/** Agents the template can add on request: `verify` drives the app and captures evidence (Warp's UI verification recipe). */
export const OPTIONAL_AGENTS = ['verify'] as const;

export interface ScaffoldOptions {
  name: string;
  description?: string;
  alias?: string;
  /**
   * `owner/name` of each repository the factory works in. A repository on another host is
   * written `gitlab:group/project` or `azure_devops:project/repository`.
   */
  repositories: string[];
  /** Which stage agents to include. Defaults to all of them. */
  agents?: string[];
  /** GitHub handles people mention or assign to reach the factory. Defaults to `factory`. */
  handles?: string[];
  /** Chat and tracker integrations to attach (`slack`, …); their default automations are included. */
  integrations?: string[];
}

/** The default definition (foreman, triage, spec, implement, review) for a new factory. */
export function scaffold(o: ScaffoldOptions): DefinitionFile[] {
  const wanted = new Set(['foreman', ...(o.agents ?? TEMPLATE_AGENTS)]);
  const repos = o.repositories.map((r) => {
    const forge = /^(gitlab|azure_devops):/i.exec(r)?.[1].toUpperCase();
    const path = forge ? r.slice(forge.length + 1) : r;
    // A GitLab project can sit in nested groups: everything before the last segment is its owner.
    const cut = path.lastIndexOf('/');
    return { forge: forge ?? 'GITHUB', owner: path.slice(0, cut), name: path.slice(cut + 1), full: path };
  });
  const on = (forge: string) => repos.filter((r) => r.forge === forge).map((r) => r.full);
  const repositories = repos.length ? `repositories:\n${repos.map((r) => `  - ${r.forge === 'GITHUB' ? '' : `codeForge: ${r.forge}\n    `}owner: ${r.owner}\n    name: ${r.name}`).join('\n')}` : 'repositories: []';
  const out: DefinitionFile[] = [];
  const label = factoryLabel(o.alias ?? o.name);
  for (const f of readDefinitionDir(TEMPLATE)) {
    const agent = /^agents\/([^/]+)\//.exec(f.path)?.[1];
    if (agent && !wanted.has(agent)) continue;
    // The GitHub automations route by repository; a factory without one has nothing to route.
    if (f.path.startsWith('automations/github-') && !on('GITHUB').length) continue;
    if (f.path.startsWith('automations/gitlab-') && !on('GITLAB').length) continue;
    if (f.path.startsWith('automations/azure-devops-') && !on('AZURE_DEVOPS').length) continue;
    // Automations of an integration come with the integration.
    const integration = /^automations\/(slack|linear|jira|teams)-/.exec(f.path)?.[1];
    if (integration && !(o.integrations ?? []).includes(integration)) continue;
    // The template's scorer judges the implement agent.
    if (f.path.startsWith('scorers/') && !wanted.has('implement')) continue;
    let content = f.content.replaceAll('__FACTORY_NAME__', o.name).replaceAll('__REPOSITORIES__', repositories).replaceAll('__REPO__', repos[0]?.full ?? 'owner/name')
      .replaceAll('__GITLAB_REPOS__', on('GITLAB').join(', ')).replaceAll('__AZURE_REPOS__', on('AZURE_DEVOPS').join(', ')).replaceAll('__REPOS__', on('GITHUB').join(', ')).replaceAll('__HANDLES__', (o.handles?.length ? o.handles : ['factory']).join(', ')).replaceAll('__FACTORY_LABEL__', label);
    if (f.path === 'factory.yaml') {
      if (o.description) content = content.replace(/^description: .*$/m, `description: ${JSON.stringify(o.description)}`);
      if (o.alias) content = content.replace(/^(name: .*)$/m, `$1\nalias: ${JSON.stringify(o.alias)}`);
      const declared = (o.integrations ?? []).map((i) => (i === 'teams' ? 'microsoft-teams' : i));
      if (declared.length) content = content.replace(/^agentDefaults:/m, `integrations:\n${declared.map((i) => `  - type: ${i}`).join('\n')}\nagentDefaults:`);
    }
    out.push({ path: f.path, content });
  }
  return out;
}

export function writeFiles(dir: string, files: DefinitionFile[]) {
  for (const f of files) {
    const dest = path.join(dir, f.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.content);
  }
}
