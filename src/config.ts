/**
 * Server configuration: an optional wf.config.yaml, overridden by WF_* environment variables,
 * overridden by CLI flags. Everything a cloud deployment needs is settable through env.
 */
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export interface RepoSource {
  /** Local git repository; workspaces are created as worktrees of it. */
  path?: string;
  /** Clone URL, used when no local path is configured. */
  url?: string;
  /** Create `path` as an empty sandbox repository at startup if it does not exist. */
  init?: boolean;
}

export interface Config {
  mode: 'local' | 'cloud';
  host: string;
  port: number;
  /** URL agents and workers use to reach this server. */
  publicUrl: string;
  dataDir: string;
  /** When set, every API call needs `Authorization: Bearer <apiKey>`. */
  apiKey?: string;
  /** Token remote workers authenticate with (defaults to apiKey). */
  workerToken?: string;
  /** Definition roots (directories containing factory.yaml). */
  definitions: string[];
  /** Where to get each `owner/name` repository. */
  repositories: Record<string, RepoSource>;
  embeddedWorker: boolean;
  concurrency: number;
  githubWebhookSecret?: string;
  harness: {
    /** What the definition's platform harness (`oz`) and `auto` models run on here. */
    default: string;
    /** Run every agent on this harness regardless of the definition (e.g. `mock`). */
    force?: string;
    defaultModel: string;
    /** Model for scorer judges when neither the scorer nor scorerDefaults names one. */
    judgeModel: string;
    claude: {
      bin: string;
      permissionMode: string;
      allowedTools: string[];
      maxBudgetUsd?: number;
      /** Extra CLI flags, e.g. ["--setting-sources", "project"] to ignore the operator's personal settings. */
      extraArgs: string[];
    };
    /** Pause between scripted steps of the mock harness, so runs are watchable. */
    mockDelayMs: number;
  };
}

export type ConfigOverrides = Partial<Pick<Config, 'host' | 'port' | 'dataDir' | 'publicUrl' | 'mode' | 'embeddedWorker' | 'concurrency'>> & {
  definitions?: string[];
  harness?: string;
  configFile?: string;
};

const bool = (v: string | undefined) => (v === undefined ? undefined : !['0', 'false', 'no', ''].includes(v.toLowerCase()));
const num = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number(v));

export function loadConfig(overrides: ConfigOverrides = {}, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Config {
  const file = overrides.configFile ?? env.WF_CONFIG ?? path.join(cwd, 'wf.config.yaml');
  const fileDir = path.dirname(path.resolve(cwd, file));
  const raw: any = fs.existsSync(file) ? (YAML.parse(fs.readFileSync(file, 'utf8')) ?? {}) : {};
  const rel = (p: string) => path.resolve(fileDir, p);

  const mode = (overrides.mode ?? env.WF_MODE ?? raw.mode ?? 'local') as Config['mode'];
  const host = overrides.host ?? env.WF_HOST ?? raw.host ?? (mode === 'cloud' ? '0.0.0.0' : '127.0.0.1');
  const port = overrides.port ?? num(env.WF_PORT ?? env.PORT) ?? raw.port ?? 4400;
  const apiKey = env.WF_API_KEY ?? raw.apiKey;

  const repositories: Record<string, RepoSource> = {};
  for (const [name, src] of Object.entries((raw.repositories ?? {}) as Record<string, RepoSource | string>)) {
    const s = typeof src === 'string' ? (/^(https?:|git@|ssh:)/.test(src) ? { url: src } : { path: src }) : src;
    repositories[name] = { ...s, path: s.path ? rel(s.path) : undefined };
  }

  const fromFile: string[] = (raw.definitions ?? raw.factories ?? []).map((d: string | { path: string; seedFrom?: string }) => {
    if (typeof d === 'string') return rel(d);
    // `seedFrom` copies a starting definition into place once, so edits made while running never touch the original.
    if (d.seedFrom && !fs.existsSync(path.join(rel(d.path), 'factory.yaml'))) fs.cpSync(rel(d.seedFrom), rel(d.path), { recursive: true });
    return rel(d.path);
  });
  const fromEnv = (env.WF_DEFINITIONS ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((d) => path.resolve(cwd, d));
  const definitions = [...new Set([...(overrides.definitions ?? []).map((d) => path.resolve(cwd, d)), ...fromEnv, ...fromFile])];

  const h = raw.harness ?? {};
  const forced = overrides.harness ?? env.WF_HARNESS ?? h.force;
  return {
    mode, host, port,
    publicUrl: (overrides.publicUrl ?? env.WF_PUBLIC_URL ?? raw.publicUrl ?? `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`).replace(/\/$/, ''),
    // Paths in the config file are relative to that file; flags and environment are relative to the working directory.
    dataDir: overrides.dataDir ?? env.WF_DATA_DIR ? path.resolve(cwd, (overrides.dataDir ?? env.WF_DATA_DIR)!) : raw.dataDir ? rel(raw.dataDir) : path.resolve(cwd, '.wf'),
    apiKey,
    workerToken: env.WF_WORKER_TOKEN ?? raw.workerToken ?? apiKey,
    definitions,
    repositories,
    embeddedWorker: overrides.embeddedWorker ?? bool(env.WF_EMBEDDED_WORKER) ?? raw.embeddedWorker ?? true,
    concurrency: overrides.concurrency ?? num(env.WF_CONCURRENCY) ?? raw.concurrency ?? 4,
    githubWebhookSecret: env.WF_GITHUB_WEBHOOK_SECRET ?? raw.githubWebhookSecret,
    harness: {
      default: env.WF_DEFAULT_HARNESS ?? h.default ?? 'claude',
      force: forced || undefined,
      defaultModel: env.WF_DEFAULT_MODEL ?? h.defaultModel ?? 'claude-opus-5-5',
      judgeModel: env.WF_JUDGE_MODEL ?? h.judgeModel ?? env.WF_DEFAULT_MODEL ?? h.defaultModel ?? 'claude-opus-5-5',
      claude: {
        bin: env.WF_CLAUDE_BIN ?? h.claude?.bin ?? 'claude',
        permissionMode: env.WF_CLAUDE_PERMISSION_MODE ?? h.claude?.permissionMode ?? 'acceptEdits',
        allowedTools: h.claude?.allowedTools ?? ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'mcp__factory'],
        maxBudgetUsd: num(env.WF_CLAUDE_MAX_BUDGET_USD) ?? h.claude?.maxBudgetUsd,
        extraArgs: h.claude?.extraArgs ?? [],
      },
      mockDelayMs: num(env.WF_MOCK_DELAY_MS) ?? h.mockDelayMs ?? 400,
    },
  };
}

/** Which harness actually runs for a harness type written in a definition. */
export function resolveHarness(cfg: Config, type: string): string {
  if (cfg.harness.force) return cfg.harness.force;
  return type === 'oz' ? cfg.harness.default : type;
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Maps a definition's model id onto a Claude model id.
 * `auto*` selects the server default; `claude-5-5-sonnet-high` style ids become
 * `claude-sonnet-5-5` with effort `high`; anything else passes through unchanged.
 */
export function resolveModel(cfg: Config, model: string, effort?: string): { model: string; effort?: string } {
  if (/^auto(-|$)/.test(model)) return { model: cfg.harness.defaultModel, effort };
  const m = /^claude-(\d+)(?:-(\d+))?-(opus|sonnet|haiku|fable|mythos)(?:-([a-z-]+))?$/.exec(model);
  if (m) {
    const suffix = (m[4] ?? '').split('-')[0];
    return { model: `claude-${m[3]}-${m[1]}${m[2] ? `-${m[2]}` : ''}`, effort: effort ?? (EFFORTS.includes(suffix) ? suffix : undefined) };
  }
  return { model, effort };
}

/** Managed secrets come from the environment: `NAME`, or `WF_SECRET_NAME` to keep them namespaced. */
export function resolveSecret(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`WF_SECRET_${name}`] ?? env[name];
}
