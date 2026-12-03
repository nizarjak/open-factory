/**
 * Server configuration: an optional wf.config.yaml, overridden by WF_* environment variables,
 * overridden by CLI flags. Everything a cloud deployment needs is settable through env.
 */
import type { AzureDevopsConfig, GitlabConfig } from './integrations/forges.js';
import type { TeamsConfig } from './integrations/teams.js';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type { GithubConfig } from './integrations/github-client.js';
import type { SlackConfig } from './integrations/slack.js';
import type { JiraConfig, LinearConfig } from './integrations/trackers.js';

export interface RepoSource {
  /** Local git repository; workspaces are created as worktrees of it. */
  path?: string;
  /** Clone URL, used when no local path is configured. */
  url?: string;
  /** Create `path` as an empty sandbox repository at startup if it does not exist. */
  init?: boolean;
}

/** One factory definition: a directory this server manages, or a git repository it follows. */
export interface DefinitionConfig {
  /** Managed: directory containing factory.yaml. */
  path?: string;
  /** Managed in git: the definition is read from `branch` of this repository and is read-only here. */
  git?: { url: string; branch?: string; directory?: string; /** `owner/name` on GitHub, for links and pull requests. */ repo?: string };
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
  /** Where each factory's definition lives. */
  definitions: DefinitionConfig[];
  /** How often definitions kept in a git repository are checked for changes nobody announced. */
  definitionSyncSeconds: number;
  /** Where to get each `owner/name` repository. */
  repositories: Record<string, RepoSource>;
  embeddedWorker: boolean;
  concurrency: number;
  /** How a worker isolates agent processes. */
  worker: {
    backend: 'direct' | 'docker' | 'kubernetes';
    /** For the kubernetes backend: the worker runs in the cluster and starts a pod per turn. */
    kubernetes: {
      bin: string;
      namespace: string;
      /** Image used when the job's runner names none. */
      image: string;
      /** The ReadWriteMany claim mounted at the worker's data directory; task pods mount it at the same path. */
      dataClaim: string;
      serviceAccount?: string;
      /** How long a pod may take to start before the turn fails, e.g. `5m`. */
      startTimeout: string;
      /** Merged into every task pod (node selectors, tolerations, image pull secrets, security context). */
      podOverrides?: Record<string, unknown>;
    };
    /**
     * Variables of the worker's own environment handed to agents that run in a container: the
     * harness's credentials (`auth.source: workerEnvironment`). Directly started agents inherit
     * the whole environment.
     */
    passEnv: string[];
    docker: {
      bin: string;
      /** Image used when the job's runner names none. It must contain the harness (`claude`) and git. */
      image: string;
      /** Docker network for task containers; an `--internal` one leaves the egress proxy as the only way out. */
      network?: string;
      extraArgs: string[];
    };
  };
  /** The Microsoft Teams bot (an Azure Bot registration of the operator's own). */
  teams: TeamsConfig;
  /** GitLab and Azure DevOps as code hosts (one access token each). */
  gitlab: GitlabConfig;
  azureDevops: AzureDevopsConfig;
  /**
   * Where the control plane keeps its state. Unset: a SQLite file in the data directory.
   * `postgres://…` for a Postgres server; `pglite://<dir>` for Postgres inside this process.
   */
  databaseUrl?: string;
  /** How many times a benchmark trial is run before it counts as failed. */
  benchmarks: { maxAttempts: number };
  /** Custom inference endpoints; a definition selects one of their models as `custom:<model>`. */
  inference: { endpoints: InferenceEndpoint[] };
  /** Agent memory. Without `embeddings`, vectors are computed on this server. */
  memory: { embeddings?: { /** OpenAI-compatible `/embeddings` endpoint. */ url: string; model: string; apiKeySecret?: string } };
  /** Evidence files agents attach to tasks. */
  artifacts: {
    /** `link`: pull requests get permission-checked links. `embed`: images are shown inline, which makes them readable by anyone with the URL. */
    attachmentMode: 'link' | 'embed';
    maxBytes: number;
  };
  /** Models offered in pickers and listed by `GET /agent/models`. */
  models: { id: string; label: string; provider?: 'OPENAI' | 'ANTHROPIC' | 'GOOGLE' | 'XAI' | 'UNKNOWN' }[];
  /** The person who runs this server: shown as the author of their requests. Optional. */
  owner?: { name?: string; email?: string };
  /** Deprecated alias of `github.webhookSecret`. */
  githubWebhookSecret?: string;
  /** The GitHub App (or token) this server acts as. */
  github: GithubConfig;
  /** Slack apps, one per factory. */
  slack: SlackConfig;
  linear: LinearConfig;
  jira: JiraConfig;
  harness: {
    /** What the definition's platform harness (`oz`) and `auto` models run on here. */
    default: string;
    /** Run every agent on this harness regardless of the definition (e.g. `mock`). */
    force?: string;
    defaultModel: string;
    /** Model for scorer judges when neither the scorer nor scorerDefaults names one. */
    judgeModel: string;
    /** Model that classifies a request for a model router: a small, fast one. */
    routerModel: string;
    claude: {
      bin: string;
      permissionMode: string;
      allowedTools: string[];
      maxBudgetUsd?: number;
      /** Extra CLI flags, e.g. ["--setting-sources", "project"] to ignore the operator's personal settings. */
      extraArgs: string[];
      /**
       * Keep the agent's input open (`--input-format stream-json`), so follow-ups reach a turn in
       * progress and an interrupt stops it cleanly. Off by default until it has been proven with
       * the installed Claude Code: without it, follow-ups wait for the turn to end and an
       * interrupt ends the process, to be resumed by the next message.
       */
      liveSteering: boolean;
    };
    codex: {
      bin: string;
      /** Codex's own sandbox for the commands it runs: read-only, workspace-write or danger-full-access. */
      sandbox: string;
      extraArgs: string[];
    };
    /** This server's own agent, for OpenAI-compatible endpoints. */
    native: {
      /** Model calls a turn may make before it is stopped. */
      maxSteps: number;
      /** Characters of conversation kept before the oldest tool output is dropped. */
      contextChars: number;
      shellTimeoutSeconds: number;
    };
    /** Pause between scripted steps of the mock harness, so runs are watchable. */
    mockDelayMs: number;
    /**
     * Computer use: a browser the agent drives through an MCP server, to verify a change as a
     * user would and capture evidence. `verify` (default) gives it to VERIFY agents and to agents
     * that set `computerUseModel`; `all` to every agent; `off` to none.
     */
    computerUse: { mode: 'off' | 'verify' | 'all'; mcp: { command: string; args: string[] } };
  };
}

export type ConfigOverrides = Partial<Pick<Config, 'host' | 'port' | 'dataDir' | 'publicUrl' | 'mode' | 'embeddedWorker' | 'concurrency'>> & {
  definitions?: string[];
  harness?: string;
  configFile?: string;
};

/**
 * The database as separate settings, the way a secret manager hands out a generated database
 * credential (AWS ECS injects each field of an RDS secret as its own variable). (Not in Warp.)
 */
export function databaseUrlFromParts(env: NodeJS.ProcessEnv): string | undefined {
  if (!env.WF_DATABASE_HOST) return undefined;
  const enc = encodeURIComponent;
  const auth = env.WF_DATABASE_USER ? `${enc(env.WF_DATABASE_USER)}${env.WF_DATABASE_PASSWORD ? `:${enc(env.WF_DATABASE_PASSWORD)}` : ''}@` : '';
  const query = env.WF_DATABASE_SSLMODE ? `?sslmode=${enc(env.WF_DATABASE_SSLMODE)}` : '';
  return `postgres://${auth}${env.WF_DATABASE_HOST}:${env.WF_DATABASE_PORT || 5432}/${enc(env.WF_DATABASE_NAME || 'postgres')}${query}`;
}

const bool = (v: string | undefined) => (v === undefined ? undefined : !['0', 'false', 'no', ''].includes(v.toLowerCase()));
const num = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number(v));

export function loadConfig(overrides: ConfigOverrides = {}, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Config {
  // wf.config.local.yaml (gitignored) takes the place of the checked-in wf.config.yaml when present, so a
  // machine's own factories and repositories stay out of the repository. (Not in Warp.)
  const local = path.join(cwd, 'wf.config.local.yaml');
  const file = overrides.configFile ?? env.WF_CONFIG ?? (fs.existsSync(local) ? local : path.join(cwd, 'wf.config.yaml'));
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

  type RawDefinition = string | { path?: string; seedFrom?: string; github?: string | { repo: string; branch?: string; directory?: string }; git?: { url: string; branch?: string; directory?: string; repo?: string } };
  const fromFile: DefinitionConfig[] = (raw.definitions ?? raw.factories ?? []).map((d: RawDefinition): DefinitionConfig => {
    if (typeof d === 'string') return { path: rel(d) };
    // `github: owner/name` keeps the definition in that repository ("Managed in GitHub").
    if (d.github) {
      const g = typeof d.github === 'string' ? { repo: d.github } : d.github;
      return { git: { url: `https://github.com/${g.repo}.git`, repo: g.repo, branch: (g as { branch?: string }).branch, directory: (g as { directory?: string }).directory } };
    }
    if (d.git) return { git: { ...d.git, url: /^(https?:|git@|ssh:|file:)/.test(d.git.url) ? d.git.url : rel(d.git.url) } };
    // `seedFrom` copies a starting definition into place once, so edits made while running never touch the original.
    if (d.seedFrom && !fs.existsSync(path.join(rel(d.path!), 'factory.yaml'))) fs.cpSync(rel(d.seedFrom), rel(d.path!), { recursive: true });
    return { path: rel(d.path!) };
  });
  const fromEnv = (env.WF_DEFINITIONS ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((d) => path.resolve(cwd, d));
  const paths = [...new Set([...(overrides.definitions ?? []).map((d) => path.resolve(cwd, d)), ...fromEnv])];
  const definitions = [...paths.map((p) => ({ path: p })), ...fromFile.filter((d) => !d.path || !paths.includes(d.path))];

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
    definitionSyncSeconds: num(env.WF_DEFINITION_SYNC_SECONDS) ?? raw.definitionSyncSeconds ?? 60,
    repositories,
    embeddedWorker: overrides.embeddedWorker ?? bool(env.WF_EMBEDDED_WORKER) ?? raw.embeddedWorker ?? true,
    concurrency: overrides.concurrency ?? num(env.WF_CONCURRENCY) ?? raw.concurrency ?? 4,
    worker: {
      backend: ((b) => (b === 'docker' || b === 'kubernetes' ? b : 'direct'))(env.WF_WORKER_BACKEND ?? raw.worker?.backend),
      kubernetes: {
        bin: env.WF_KUBECTL_BIN ?? raw.worker?.kubernetes?.bin ?? 'kubectl', namespace: env.WF_K8S_NAMESPACE ?? raw.worker?.kubernetes?.namespace ?? 'default',
        image: env.WF_K8S_IMAGE ?? raw.worker?.kubernetes?.image ?? env.WF_DOCKER_IMAGE ?? 'open-factory:latest', dataClaim: env.WF_K8S_DATA_CLAIM ?? raw.worker?.kubernetes?.dataClaim ?? 'open-factory-data',
        serviceAccount: raw.worker?.kubernetes?.serviceAccount, startTimeout: raw.worker?.kubernetes?.startTimeout ?? '5m', podOverrides: raw.worker?.kubernetes?.podOverrides,
      },
      passEnv: raw.worker?.passEnv ?? DEFAULT_PASS_ENV,
      docker: {
        bin: env.WF_DOCKER_BIN ?? raw.worker?.docker?.bin ?? 'docker', image: env.WF_DOCKER_IMAGE ?? raw.worker?.docker?.image ?? 'open-factory:latest',
        network: env.WF_DOCKER_NETWORK ?? raw.worker?.docker?.network, extraArgs: raw.worker?.docker?.extraArgs ?? [],
      },
    },
    githubWebhookSecret: env.WF_GITHUB_WEBHOOK_SECRET ?? raw.github?.webhookSecret ?? raw.githubWebhookSecret,
    github: {
      apiUrl: (env.WF_GITHUB_API_URL ?? raw.github?.apiUrl ?? 'https://api.github.com').replace(/\/$/, ''),
      webUrl: (env.WF_GITHUB_WEB_URL ?? raw.github?.webUrl ?? 'https://github.com').replace(/\/$/, ''),
      appId: env.WF_GITHUB_APP_ID ?? (raw.github?.appId !== undefined ? String(raw.github.appId) : undefined),
      privateKey: privateKey(env.WF_GITHUB_APP_PRIVATE_KEY ?? raw.github?.privateKey, env.WF_GITHUB_APP_PRIVATE_KEY_FILE ?? (raw.github?.privateKeyFile ? rel(raw.github.privateKeyFile) : undefined)),
      slug: env.WF_GITHUB_APP_SLUG ?? raw.github?.slug,
      token: env.WF_GITHUB_TOKEN ?? raw.github?.token,
      webhookSecret: env.WF_GITHUB_WEBHOOK_SECRET ?? raw.github?.webhookSecret ?? raw.githubWebhookSecret,
      mentionHandles: raw.github?.mentionHandles ?? [],
      webhookUrl: env.WF_GITHUB_WEBHOOK_URL ?? raw.github?.webhookUrl,
    },
    slack: {
      apiUrl: (env.WF_SLACK_API_URL ?? raw.slack?.apiUrl ?? 'https://slack.com/api').replace(/\/$/, ''),
      apps: [
        ...((raw.slack?.apps ?? []) as { factory: string; botToken: string; signingSecret: string }[]),
        // One app from the environment, for the factory named by WF_SLACK_FACTORY.
        ...(env.WF_SLACK_BOT_TOKEN && env.WF_SLACK_SIGNING_SECRET && env.WF_SLACK_FACTORY ? [{ factory: env.WF_SLACK_FACTORY, botToken: env.WF_SLACK_BOT_TOKEN, signingSecret: env.WF_SLACK_SIGNING_SECRET }] : []),
      ],
    },
    linear: {
      apiUrl: (env.WF_LINEAR_API_URL ?? raw.linear?.apiUrl ?? 'https://api.linear.app').replace(/\/$/, ''),
      apiKey: env.WF_LINEAR_API_KEY ?? raw.linear?.apiKey, webhookSecret: env.WF_LINEAR_WEBHOOK_SECRET ?? raw.linear?.webhookSecret,
    },
    jira: {
      baseUrl: (env.WF_JIRA_BASE_URL ?? raw.jira?.baseUrl)?.replace(/\/$/, ''), email: env.WF_JIRA_EMAIL ?? raw.jira?.email, apiToken: env.WF_JIRA_API_TOKEN ?? raw.jira?.apiToken,
      webhookSecret: env.WF_JIRA_WEBHOOK_SECRET ?? raw.jira?.webhookSecret, accountId: env.WF_JIRA_ACCOUNT_ID ?? raw.jira?.accountId,
    },
    teams: {
      appId: env.WF_TEAMS_APP_ID ?? raw.teams?.appId, appPassword: env.WF_TEAMS_APP_PASSWORD ?? raw.teams?.appPassword, tenantId: env.WF_TEAMS_TENANT_ID ?? raw.teams?.tenantId,
      openIdMetadataUrl: raw.teams?.openIdMetadataUrl ?? 'https://login.botframework.com/v1/.well-known/openidconfiguration',
      loginUrl: (raw.teams?.loginUrl ?? 'https://login.microsoftonline.com').replace(/\/$/, ''),
    },
    gitlab: {
      url: (env.WF_GITLAB_URL ?? raw.gitlab?.url ?? 'https://gitlab.com').replace(/\/$/, ''), token: env.WF_GITLAB_TOKEN ?? raw.gitlab?.token,
      webhookSecret: env.WF_GITLAB_WEBHOOK_SECRET ?? raw.gitlab?.webhookSecret, username: env.WF_GITLAB_USERNAME ?? raw.gitlab?.username,
    },
    azureDevops: {
      url: (env.WF_AZURE_DEVOPS_URL ?? raw.azureDevops?.url)?.replace(/\/$/, ''), token: env.WF_AZURE_DEVOPS_TOKEN ?? raw.azureDevops?.token,
      webhookSecret: env.WF_AZURE_DEVOPS_WEBHOOK_SECRET ?? raw.azureDevops?.webhookSecret,
      identity: env.WF_AZURE_DEVOPS_IDENTITY?.split(',').map((x) => x.trim()).filter(Boolean) ?? (raw.azureDevops?.identity ? [raw.azureDevops.identity].flat().map(String) : undefined),
    },
    databaseUrl: env.WF_DATABASE_URL ?? env.DATABASE_URL ?? databaseUrlFromParts(env) ?? raw.database?.url ?? raw.databaseUrl,
    benchmarks: { maxAttempts: Math.max(1, Number(env.WF_BENCHMARK_MAX_ATTEMPTS ?? raw.benchmarks?.maxAttempts ?? 2) || 2) },
    inference: {
      endpoints: ((raw.inference?.endpoints ?? []) as Record<string, any>[]).map((e) => ({
        name: String(e.name), protocol: e.protocol === 'anthropic' ? 'anthropic' : 'openai', baseUrl: String(e.baseUrl ?? e.url ?? ''), apiKeySecret: e.apiKeySecret,
        models: (e.models ?? []).map(String), pricing: e.pricing ? { input: Number(e.pricing.input) || 0, output: Number(e.pricing.output) || 0 } : undefined,
      })),
    },
    memory: { embeddings: raw.memory?.embeddings?.url ? { url: raw.memory.embeddings.url, model: raw.memory.embeddings.model ?? 'text-embedding-3-small', apiKeySecret: raw.memory.embeddings.apiKeySecret } : undefined },
    artifacts: { attachmentMode: env.WF_ARTIFACT_ATTACHMENT_MODE === 'embed' || raw.artifacts?.attachmentMode === 'embed' ? 'embed' : 'link', maxBytes: raw.artifacts?.maxBytes ?? 100 * 1024 * 1024 },
    models: raw.models ?? [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'ANTHROPIC' }, { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', provider: 'ANTHROPIC' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'ANTHROPIC' }, { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', provider: 'ANTHROPIC' },
    ],
    owner: env.WF_OWNER_NAME || env.WF_OWNER_EMAIL || raw.owner ? { name: env.WF_OWNER_NAME ?? raw.owner?.name, email: env.WF_OWNER_EMAIL ?? raw.owner?.email } : undefined,
    harness: {
      default: env.WF_DEFAULT_HARNESS ?? h.default ?? 'claude',
      force: forced || undefined,
      defaultModel: env.WF_DEFAULT_MODEL ?? h.defaultModel ?? 'claude-opus-5-5',
      judgeModel: env.WF_JUDGE_MODEL ?? h.judgeModel ?? env.WF_DEFAULT_MODEL ?? h.defaultModel ?? 'claude-opus-5-5',
      routerModel: env.WF_ROUTER_MODEL ?? h.routerModel ?? 'claude-haiku-5-5',
      claude: {
        bin: env.WF_CLAUDE_BIN ?? h.claude?.bin ?? 'claude',
        permissionMode: env.WF_CLAUDE_PERMISSION_MODE ?? h.claude?.permissionMode ?? 'acceptEdits',
        allowedTools: h.claude?.allowedTools ?? ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'mcp__factory'],
        maxBudgetUsd: num(env.WF_CLAUDE_MAX_BUDGET_USD) ?? h.claude?.maxBudgetUsd,
        extraArgs: h.claude?.extraArgs ?? [],
        liveSteering: bool(env.WF_CLAUDE_LIVE_STEERING) ?? h.claude?.liveSteering ?? false,
      },
      codex: { bin: env.WF_CODEX_BIN ?? h.codex?.bin ?? 'codex', sandbox: env.WF_CODEX_SANDBOX ?? h.codex?.sandbox ?? 'workspace-write', extraArgs: h.codex?.extraArgs ?? [] },
      native: { maxSteps: h.native?.maxSteps ?? 300, contextChars: h.native?.contextChars ?? 400_000, shellTimeoutSeconds: h.native?.shellTimeoutSeconds ?? 120 },
      mockDelayMs: num(env.WF_MOCK_DELAY_MS) ?? h.mockDelayMs ?? 400,
      computerUse: {
        mode: env.WF_COMPUTER_USE ?? h.computerUse?.mode ?? 'verify',
        mcp: h.computerUse?.mcp ?? { command: 'npx', args: ['-y', '@playwright/mcp@latest', '--headless', '--output-dir', '.factory/captures'] },
      },
    },
  };
}

/** The app's private key: given inline (with `\n` for line breaks, as environment variables carry it) or as a file. */
function privateKey(inline: string | undefined, file: string | undefined): string | undefined {
  if (inline) return inline.includes('\\n') ? inline.replace(/\\n/g, '\n') : inline;
  return file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
}

/** Which harness actually runs for a harness type written in a definition. */
const DEFAULT_PASS_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  // Claude models through a cloud provider.
  'CLAUDE_CODE_USE_BEDROCK', 'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'GOOGLE_APPLICATION_CREDENTIALS',
  'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
];

export interface InferenceEndpoint {
  name: string;
  /** `openai`: chat completions. `anthropic`: the Messages API. */
  protocol: 'openai' | 'anthropic';
  baseUrl: string;
  /** Name of the managed secret holding the endpoint's API key. */
  apiKeySecret?: string;
  /** Exact model names the endpoint serves. */
  models: string[];
  /** USD per million tokens, to cost runs (and so budgets) on endpoints that do not report cost. */
  pricing?: { input: number; output: number };
}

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
