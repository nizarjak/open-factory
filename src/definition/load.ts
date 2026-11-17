/**
 * Loads a factory definition (a tree of YAML and Markdown files rooted at factory.yaml)
 * and validates it as one unit. Pure with respect to its input files, so the same code
 * validates edits before they are written to disk.
 */
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type { z } from 'zod';
import type { AgentType, DefinitionFile, Diagnostic } from '../core/types.js';
import { builtinHosts } from '../core/network.js';
import { validateCron } from './cron.js';
import {
  agentSchema, automationSchema, benchmarkSuiteSchema, benchmarkTaskSchema, factorySchema, routerSchema, runnerSchema, scorerSchema, selfImprovementAgentSchema, webhookSchema,
  PROVIDER_EVENTS, UNCONNECTED_PROVIDERS, UNSUPPORTED_FACTORY_FIELDS,
  type AgentDoc, type AutomationDoc, type BenchmarkSuiteDoc, type BenchmarkTaskDoc, type FactoryDoc, type RunnerDoc, type ScorerDoc, type RouterDoc, type SelfImprovementAgentDoc, type WebhookDoc,
} from './schema.js';

/** Name of the platform-managed agent that investigates scorer failures. */
export const SELF_IMPROVEMENT_AGENT = 'self-improvement';

export interface SkillDef {
  name: string;
  /** `shared` or the owning agent's name. */
  scope: string;
  description?: string;
  /** Path of SKILL.md relative to the definition root. */
  file: string;
  /** Every file in the skill directory, with paths relative to that directory. */
  files: DefinitionFile[];
}
export interface LoadedAgent { name: string; file: string; doc: AgentDoc; agentType: AgentType; instructions: string; skills: SkillDef[] }
export interface LoadedAutomation { name: string; file: string; doc: AutomationDoc; prompt: string }
export interface LoadedRunner { name: string; file: string; doc: RunnerDoc }
export interface LoadedScorer { slug: string; name: string; file: string; doc: ScorerDoc; rubric: string }
export interface LoadedWebhook { name: string; file: string; doc: WebhookDoc }
export interface LoadedRouter { name: string; file: string; doc: RouterDoc }
export interface LoadedBenchmarkTask {
  slug: string;
  file: string;
  doc: BenchmarkTaskDoc;
  /** Starting commit per repository, keyed by `owner/name`. */
  refs: Record<string, string>;
}
export interface LoadedBenchmarkSuite { slug: string; file: string; doc: BenchmarkSuiteDoc; tasks: LoadedBenchmarkTask[] }

export interface Definition {
  factory: FactoryDoc;
  agents: LoadedAgent[];
  automations: LoadedAutomation[];
  runners: LoadedRunner[];
  scorers: LoadedScorer[];
  webhooks: LoadedWebhook[];
  routers: LoadedRouter[];
  benchmarks: LoadedBenchmarkSuite[];
  /** self-improvement/agent.md, when present. */
  selfImprovement?: { file: string; doc: SelfImprovementAgentDoc; guidance: string };
  sharedSkills: SkillDef[];
}

export interface LoadResult {
  /** Present only when there are no error diagnostics. */
  definition?: Definition;
  diagnostics: Diagnostic[];
}

const MAX_FILE_BYTES = 512 * 1024;
const SKIP_DIRS = new Set(['node_modules', '.git']);

/** Reads every text file under a definition root. */
export function readDefinitionDir(root: string): DefinitionFile[] {
  const out: DefinitionFile[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && fs.statSync(abs).size <= MAX_FILE_BYTES) {
        const buf = fs.readFileSync(abs);
        if (!buf.includes(0)) out.push({ path: path.relative(root, abs).split(path.sep).join('/'), content: buf.toString('utf8') });
      }
    }
  };
  walk(root);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export function splitFrontmatter(content: string): { frontmatter: string; body: string } {
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n?---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!m) return { frontmatter: '', body: content.trim() };
  return { frontmatter: m[1], body: content.slice(m[0].length).trim() };
}

export function loadDefinition(files: DefinitionFile[]): LoadResult {
  const diagnostics: Diagnostic[] = [];
  const err = (file: string, message: string, p?: string) => diagnostics.push({ severity: 'error', file, message, path: p });
  const warn = (file: string, message: string, p?: string) => diagnostics.push({ severity: 'warning', file, message, path: p });

  const parse = <S extends z.ZodType>(file: string, text: string, schema: S): z.infer<S> | undefined => {
    let data: unknown;
    try {
      data = YAML.parse(text) ?? {};
    } catch (e) {
      err(file, `invalid YAML: ${(e as Error).message.split('\n')[0]}`);
      return undefined;
    }
    const res = schema.safeParse(data);
    if (res.success) return res.data;
    for (const issue of res.error.issues) err(file, issue.message, issue.path.join('.') || undefined);
    return undefined;
  };

  const byPath = new Map(files.map((f) => [f.path, f]));
  const rootFile = byPath.get('factory.yaml');
  if (!rootFile) {
    err('factory.yaml', 'factory.yaml is missing');
    return { diagnostics };
  }
  const factory = parse('factory.yaml', rootFile.content, factorySchema);

  const skillsUnder = (prefix: string, scope: string): SkillDef[] => {
    const names = new Set<string>();
    for (const f of files) if (f.path.startsWith(prefix)) names.add(f.path.slice(prefix.length).split('/')[0]);
    const out: SkillDef[] = [];
    for (const name of [...names].sort()) {
      const dir = `${prefix}${name}/`;
      const main = byPath.get(`${dir}SKILL.md`);
      if (!main) {
        if (files.some((f) => f.path.startsWith(dir))) warn(`${dir}`, 'skill directory has no SKILL.md');
        continue;
      }
      let description: string | undefined;
      try {
        description = (YAML.parse(splitFrontmatter(main.content).frontmatter) ?? {}).description;
      } catch { /* a skill's frontmatter is free-form */ }
      out.push({
        name, scope, description, file: main.path,
        files: files.filter((f) => f.path.startsWith(dir)).map((f) => ({ path: f.path.slice(dir.length), content: f.content })),
      });
    }
    return out;
  };

  const agents: LoadedAgent[] = [];
  const automations: LoadedAutomation[] = [];
  const runners: LoadedRunner[] = [];
  const scorers: LoadedScorer[] = [];
  const webhooks: LoadedWebhook[] = [];
  const routers: LoadedRouter[] = [];
  const suites: { slug: string; file: string; doc: BenchmarkSuiteDoc }[] = [];
  const benchTasks: (LoadedBenchmarkTask & { suite: string })[] = [];
  let selfImprovement: Definition['selfImprovement'];
  const seenOther = new Set<string>();

  for (const f of files) {
    const seg = f.path.split('/');
    let m: RegExpExecArray | null;
    if ((m = /^agents\/([^/]+)\/agent\.md$/.exec(f.path))) {
      const { frontmatter, body } = splitFrontmatter(f.content);
      const doc = parse(f.path, frontmatter, agentSchema);
      if (!body) err(f.path, 'agent instructions (the Markdown body) are empty');
      if (doc) {
        const t = doc.agentType ?? 'CUSTOM';
        agents.push({ name: m[1], file: f.path, doc, agentType: t === 'MAIN' ? 'FOREMAN' : t, instructions: body, skills: skillsUnder(`agents/${m[1]}/skills/`, m[1]) });
      }
    } else if ((m = /^automations\/([^/]+)\/automation\.md$/.exec(f.path))) {
      const { frontmatter, body } = splitFrontmatter(f.content);
      const doc = parse(f.path, frontmatter, automationSchema);
      if (doc) automations.push({ name: m[1], file: f.path, doc, prompt: body });
    } else if ((m = /^runners\/([^/]+)\.ya?ml$/.exec(f.path))) {
      const doc = parse(f.path, f.content, runnerSchema);
      if (doc) runners.push({ name: m[1], file: f.path, doc });
    } else if ((m = /^scorers\/([^/]+)\/scorer\.md$/.exec(f.path))) {
      const { frontmatter, body } = splitFrontmatter(f.content);
      const doc = parse(f.path, frontmatter, scorerSchema);
      if (doc) scorers.push({ slug: m[1], name: doc.name ?? m[1], file: f.path, doc, rubric: body });
    } else if ((m = /^webhooks\/([^/]+)\.ya?ml$/.exec(f.path))) {
      const doc = parse(f.path, f.content, webhookSchema);
      if (doc) webhooks.push({ name: m[1], file: f.path, doc });
    } else if (f.path === 'self-improvement/agent.md') {
      const { frontmatter, body } = splitFrontmatter(f.content);
      const doc = parse(f.path, frontmatter, selfImprovementAgentSchema);
      if (Buffer.byteLength(body) > 16_384) err(f.path, 'the guidance body is limited to 16,384 bytes');
      if (doc) selfImprovement = { file: f.path, doc, guidance: body };
    } else if ((m = /^benchmarks\/([^/]+)\/suite\.ya?ml$/.exec(f.path))) {
      const doc = parse(f.path, f.content, benchmarkSuiteSchema);
      if (doc) suites.push({ slug: m[1], file: f.path, doc });
    } else if ((m = /^benchmarks\/([^/]+)\/tasks\/([^/]+)\.ya?ml$/.exec(f.path))) {
      const doc = parse(f.path, f.content, benchmarkTaskSchema);
      if (doc) {
        const refs: Record<string, string> = {};
        for (const r of doc.startingRepoRefs ?? []) {
          const [repo, ref] = typeof r === 'string' ? [r.slice(r.indexOf(':') + 1, r.lastIndexOf('@')), r.slice(r.lastIndexOf('@') + 1)] : [`${r.owner}/${r.repo}`, r.ref];
          refs[repo] = ref;
          if (!/^[0-9a-f]{40}$/.test(ref)) warn(f.path, `starting ref "${ref}" is not a full commit SHA, so the task's starting state can drift`, 'startingRepoRefs');
        }
        benchTasks.push({ suite: m[1], slug: m[2], file: f.path, doc, refs });
      }
    } else if ((m = /^routers\/([^/]+)\.ya?ml$/.exec(f.path))) {
      const doc = parse(f.path, f.content, routerSchema);
      if (doc) routers.push({ name: m[1], file: f.path, doc });
    }
  }

  if (!factory) return { diagnostics };

  // ---- cross-file checks
  const agentNames = new Set(agents.map((a) => a.name));
  const runnerNames = new Set(runners.map((r) => r.name));
  const webhookNames = new Set(webhooks.map((w) => w.name));
  // A router's targets are concrete models: not Auto models, and not other routers.
  for (const r of routers) {
    const targets = [r.doc.default, ...(r.doc.type === 'prompt' ? (r.doc.routing ?? []).map((x) => x.model) : Object.values(r.doc.routing ?? {}).filter((x): x is string => !!x))];
    for (const t of targets) if (/^auto(-|$)/.test(t) || routers.some((o) => o.name === t)) err(r.file, `"${t}" is not a concrete model; a router cannot target Auto models or other routers`);
  }
  const foremen = agents.filter((a) => a.agentType === 'FOREMAN');

  if (agents.length === 0 && !diagnostics.some((d) => d.severity === 'error' && d.file.startsWith('agents/')))
    err('factory.yaml', 'a definition needs at least one agent (agents/<name>/agent.md)');
  if (foremen.length > 1) err(foremen[1].file, `only one agent can be the foreman (also declared in ${foremen[0].file})`);
  if (foremen.length === 0 && agents.length > 0)
    warn('factory.yaml', 'no agent has agentType FOREMAN; direct requests need a foreman, so only automations that name an agent can start work');

  for (const key of UNSUPPORTED_FACTORY_FIELDS) if (factory[key] != null) warn('factory.yaml', `\`${key}\` is accepted but not enforced by this server`, key);
  if ((factory.codeForges?.length ?? 0) > 1 && factory.repositories.some((r) => !r.codeForge))
    err('factory.yaml', 'with multiple codeForges every repository needs codeForge', 'repositories');
  if (factory.codeForges && factory.codeForges.length === 0 && factory.repositories.length > 0)
    err('factory.yaml', 'an empty codeForges list requires empty repositories', 'codeForges');
  if ((factory.integrations ?? []).filter((i) => i.type === 'linear' || i.type === 'jira').length > 1)
    err('factory.yaml', 'declare at most one issue tracker (linear or jira)', 'integrations');
  for (const i of factory.integrations ?? []) warn('factory.yaml', `the ${i.type} integration is not implemented on this server`, 'integrations');

  const checkRunner = (file: string, runner: string | null | undefined) => {
    if (runner && !runnerNames.has(runner)) err(file, `runner "${runner}" is not defined under runners/`, 'runner');
  };
  const checkHarness = (file: string, h: { type?: string } | null | undefined) => {
    if (h?.type === 'codex') warn(file, 'the codex harness is not implemented on this server; runs for this agent will fail', 'harness.type');
  };
  checkRunner('factory.yaml', factory.agentDefaults.runner);
  checkRunner('factory.yaml', factory.scorerDefaults?.runner);
  checkHarness('factory.yaml', factory.agentDefaults.harness);
  if (selfImprovement) checkRunner(selfImprovement.file, selfImprovement.doc.runner);
  if (agentNames.has(SELF_IMPROVEMENT_AGENT)) err(`agents/${SELF_IMPROVEMENT_AGENT}/agent.md`, `"${SELF_IMPROVEMENT_AGENT}" is reserved for the platform-managed agent; configure it in self-improvement/agent.md`);

  for (const a of agents) {
    checkRunner(a.file, a.doc.runner);
    checkHarness(a.file, a.doc.harness);
    for (const s of a.doc.spawnableBy ?? []) if (!agentNames.has(s)) warn(a.file, `spawnableBy names unknown agent "${s}"`, 'spawnableBy');
    for (const ref of [a.doc.networkPolicy?.extends ?? []].flat()) if (!builtinHosts(ref)) warn(a.file, `no built-in network policy matches "${ref}"`, 'networkPolicy.extends');
  }

  for (const au of automations) {
    const target = au.doc.agent ?? foremen[0]?.name;
    if (!target) err(au.file, 'no `agent` is set and the factory has no foreman to default to', 'agent');
    else if (!agentNames.has(target)) err(au.file, `agent "${target}" is not defined under agents/`, 'agent');
    checkRunner(au.file, au.doc.runner);
    checkHarness(au.file, au.doc.harness);
    const scheduleNames = new Set<string>();
    au.doc.triggers.forEach((t, i) => {
      const at = `triggers.${i}`;
      const known = PROVIDER_EVENTS[t.provider];
      if (known) {
        if (!known.includes(t.event)) err(au.file, `unknown ${t.provider} event "${t.event}"`, `${at}.event`);
      } else if (UNCONNECTED_PROVIDERS.includes(t.provider)) {
        warn(au.file, `the ${t.provider} integration is not implemented on this server; this trigger never fires`, `${at}.provider`);
      } else {
        err(au.file, `unknown provider "${t.provider}"`, `${at}.provider`);
      }
      if (t.provider === 'schedule') {
        if (!t.schedule) err(au.file, 'schedule triggers require `schedule.cron`', `${at}.schedule`);
        else {
          const bad = validateCron(t.schedule.cron);
          if (bad) err(au.file, bad, `${at}.schedule.cron`);
          const key = t.schedule.name ?? '';
          if (scheduleNames.has(key)) err(au.file, key ? `duplicate schedule name "${key}"` : 'at most one schedule can omit `name`', `${at}.schedule.name`);
          scheduleNames.add(key);
        }
        if (t.filter && Object.keys(t.filter).length) err(au.file, 'schedule triggers accept no filters', `${at}.filter`);
      } else if (t.schedule) {
        err(au.file, '`schedule` is only valid for schedule / cron_fired triggers', `${at}.schedule`);
      }
      if (t.provider === 'webhook') {
        const ids = (t.filter as { webhook_ids?: unknown } | null | undefined)?.webhook_ids;
        const list = Array.isArray(ids) ? ids : (ids as { in?: unknown[] } | undefined)?.in;
        if (!Array.isArray(list) || list.length !== 1) err(au.file, 'webhook triggers require `filter.webhook_ids` with exactly one webhook', `${at}.filter.webhook_ids`);
        else if (!webhookNames.has(String(list[0])))
          warn(au.file, `webhook "${list[0]}" is not defined under webhooks/ (on this server a webhook's ID is its file name)`, `${at}.filter.webhook_ids`);
      }
    });
  }

  const scorerNames = new Set<string>();
  for (const s of scorers) {
    if (scorerNames.has(s.name)) err(s.file, `duplicate scorer name "${s.name}"`, 'name');
    scorerNames.add(s.name);
    for (const a of s.doc.agents ?? []) {
      const n = typeof a === 'string' ? a : a.name;
      if (!agentNames.has(n)) err(s.file, `agent "${n}" is not defined under agents/`, 'agents');
    }
    checkRunner(s.file, s.doc.runner);
    if (!s.rubric) err(s.file, 'the scorer rubric (the Markdown body) is empty');
  }

  const repoNames = new Set(factory.repositories.map((r) => `${r.owner}/${r.name}`));
  const suiteNames = new Set<string>();
  const benchmarks: LoadedBenchmarkSuite[] = suites.map((su) => {
    if (suiteNames.has(su.doc.name)) err(su.file, `duplicate benchmark suite name "${su.doc.name}"`, 'name');
    suiteNames.add(su.doc.name);
    if (su.doc.agent && !agentNames.has(su.doc.agent)) err(su.file, `agent "${su.doc.agent}" is not defined under agents/`, 'agent');
    if (su.doc.scope_mode === 'task' && foremen.length === 0) err(su.file, '`scope_mode: task` needs a foreman to enter through', 'scope_mode');
    for (const c of su.doc.configurations ?? []) {
      for (const pin of c.agents ?? []) {
        if (!agentNames.has(pin.agent)) err(su.file, `configuration "${c.name}" pins unknown agent "${pin.agent}"`, 'configurations');
        checkHarness(su.file, pin.harness);
      }
    }
    const mine = benchTasks.filter((t) => t.suite === su.slug);
    const tasks: LoadedBenchmarkTask[] = [];
    for (const slug of su.doc.tasks ?? []) {
      const t = mine.find((x) => x.slug === slug);
      if (t) tasks.push(t);
      else if (!diagnostics.some((d) => d.severity === 'error' && d.file.startsWith(`benchmarks/${su.slug}/tasks/${slug}.`))) err(su.file, `task "${slug}" has no file under benchmarks/${su.slug}/tasks/`, 'tasks');
    }
    for (const t of mine) {
      if (!(su.doc.tasks ?? []).includes(t.slug)) warn(t.file, `task is not listed in ${su.file}, so it never runs`);
      for (const repo of Object.keys(t.refs)) if (!repoNames.has(repo)) err(t.file, `startingRepoRefs names ${repo}, which is not one of the factory's repositories`, 'startingRepoRefs');
    }
    return { slug: su.slug, file: su.file, doc: su.doc, tasks };
  });
  for (const t of benchTasks) if (!suites.some((su) => su.slug === t.suite)) warn(t.file, `benchmarks/${t.suite}/suite.yaml is missing, so this task belongs to no suite`);

  if (diagnostics.some((d) => d.severity === 'error')) return { diagnostics };
  return {
    diagnostics,
    definition: { factory, agents, automations, runners, scorers, webhooks, routers, benchmarks, selfImprovement, sharedSkills: skillsUnder('skills/', 'shared') },
  };
}

// ---------------------------------------------------------------- execution settings

export interface ResolvedExecution {
  /** Harness type as written (oz | claude | codex | mock). */
  harness: string;
  model: string;
  effort?: string;
  runner?: string;
  secrets: string[];
  mcpServers: Record<string, unknown>;
  /** The worker pool that must run this (`warp` and absent: any worker). */
  workerHost?: string;
  /** Where the harness's credentials come from; absent means the worker's own environment. */
  auth?: { source: 'managedSecret' | 'workerEnvironment'; secretName?: string };
}

type ExecOverride = Pick<AgentDoc, 'model' | 'harness' | 'runner' | 'secrets' | 'mcpServers' | 'workerHost'>;

/** Applies agentDefaults -> agent -> automation inheritance. */
export function resolveExecution(def: Definition, agent: LoadedAgent, automation?: LoadedAutomation): ResolvedExecution {
  const d = def.factory.agentDefaults;
  let harness: { type: string; model: string; reasoningLevel?: string; auth?: ResolvedExecution['auth'] } = d.harness
    ? { type: d.harness.type, model: d.harness.model, reasoningLevel: d.harness.reasoningLevel, auth: d.harness.auth ?? undefined }
    : { type: 'oz', model: d.model! };
  let runner = d.runner ?? undefined;
  let workerHost = d.workerHost || undefined;
  let secrets = d.secrets ?? [];
  let mcp: Record<string, unknown> = d.mcpServers ?? {};

  const apply = (o: ExecOverride) => {
    // A top-level `model` selects the platform's own agent harness, whatever was inherited.
    if (o.model != null) harness = { type: 'oz', model: o.model };
    // Credentials belong to the harness they were declared for: another harness type does not inherit them.
    else if (o.harness != null) harness = { ...harness, ...(o.harness.type && o.harness.type !== harness.type ? { auth: undefined } : {}), ...Object.fromEntries(Object.entries(o.harness).filter(([, v]) => v != null)) } as typeof harness;
    if (o.runner !== undefined) runner = o.runner ?? undefined;
    // `null` or an empty string clears an inherited host.
    if (o.workerHost !== undefined) workerHost = o.workerHost || undefined;
    if (o.secrets != null) secrets = o.secrets;
    if (o.mcpServers != null) mcp = o.mcpServers;
  };
  apply(agent.doc);
  if (automation) apply(automation.doc);

  return {
    harness: harness.type === 'claude-code' ? 'claude' : harness.type,
    model: harness.model,
    effort: harness.reasoningLevel,
    auth: harness.auth,
    workerHost,
    runner,
    secrets: [...new Set([...(def.factory.secrets ?? []), ...secrets])],
    mcpServers: { ...(def.factory.mcpServers ?? {}), ...mcp },
  };
}

export function foremanOf(def: Definition): LoadedAgent | undefined {
  return def.agents.find((a) => a.agentType === 'FOREMAN');
}

/** Agents that `caller` is allowed to dispatch. Omitted spawnableBy means "only the foreman". */
export function spawnableAgents(def: Definition, caller: LoadedAgent): LoadedAgent[] {
  return def.agents.filter((a) => {
    if (a.name === caller.name || a.agentType === 'FOREMAN') return false;
    return a.doc.spawnableBy ? a.doc.spawnableBy.includes(caller.name) : caller.agentType === 'FOREMAN';
  });
}
