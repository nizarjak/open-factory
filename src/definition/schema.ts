/**
 * Schemas for the factory definition format (schemaVersion v1alpha1).
 *
 * The file layout and field names follow the publicly documented Warp Factories
 * definition syntax so existing definitions load unchanged. Unknown keys are rejected.
 * Fields this implementation accepts but does not act on yet are listed in UNSUPPORTED_FIELDS.
 */
import { z } from 'zod';

const strList = z.array(z.string());

export const mcpServerSchema = z
  .strictObject({
    warpId: z.string().optional(),
    command: z.string().optional(),
    args: strList.optional(),
    env: z.record(z.string(), z.string()).optional(),
    url: z.string().url().optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .superRefine((v, ctx) => {
    const transports = [v.warpId, v.command, v.url].filter((x) => x !== undefined).length;
    if (transports !== 1) ctx.addIssue({ code: 'custom', message: 'set exactly one of warpId, command, or url' });
    if (v.command === undefined && (v.args || v.env)) ctx.addIssue({ code: 'custom', message: 'args/env require command' });
    if (v.url === undefined && v.headers) ctx.addIssue({ code: 'custom', message: 'headers require url' });
  });
export const mcpServersSchema = z.record(z.string(), mcpServerSchema);

const hostSchema = z.string().regex(/^[A-Za-z0-9.\-:]+$/, 'hosts must be bare hostnames or IP addresses (no URLs, ports, CIDRs, or wildcards)');
export const networkPolicySchema = z.strictObject({
  allowedHosts: z.array(hostSchema).optional(),
  deniedHosts: z.array(hostSchema).optional(),
  extends: z.union([z.string(), strList]).optional(),
});

const harnessAuthSchema = z
  .strictObject({ source: z.enum(['managedSecret', 'workerEnvironment']), secretName: z.string().optional() })
  .superRefine((v, ctx) => {
    if (v.source === 'managedSecret' && !v.secretName) ctx.addIssue({ code: 'custom', message: 'secretName is required for managedSecret' });
    if (v.source === 'workerEnvironment' && v.secretName) ctx.addIssue({ code: 'custom', message: 'secretName is not allowed for workerEnvironment' });
  });

/** `mock` is a local extension: a scripted harness for developing the factory itself. */
const harnessType = z.enum(['oz', 'claude', 'claude-code', 'codex', 'mock']);
const reasoningLevel = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

export const harnessSchema = z.strictObject({
  type: harnessType,
  model: z.string().min(1),
  reasoningLevel: reasoningLevel.optional(),
  auth: harnessAuthSchema.nullable().optional(),
});
/** Agent- and automation-level harness blocks are sparse overrides of the inherited one. */
export const harnessOverrideSchema = z.strictObject({
  type: harnessType.optional(),
  model: z.string().min(1).optional(),
  reasoningLevel: reasoningLevel.optional(),
  auth: harnessAuthSchema.nullable().optional(),
});

const codeForge = z.enum(['GITHUB', 'GITLAB', 'AZURE_DEVOPS']);
const repoRef = z.strictObject({ codeForge: codeForge.optional(), owner: z.string().min(1), name: z.string().min(1) });
const cloudProviders = z.strictObject({
  gcp: z
    .strictObject({
      projectNumber: z.string(),
      workloadIdentityFederationPoolId: z.string(),
      workloadIdentityFederationProviderId: z.string(),
      serviceAccountEmail: z.string().optional(),
    })
    .optional(),
  aws: z.strictObject({ roleArn: z.string() }).optional(),
});

const executionFields = {
  runner: z.string().nullable().optional(),
  environmentId: z.string().nullable().optional(),
  secrets: strList.nullable().optional(),
  mcpServers: mcpServersSchema.nullable().optional(),
  workerHost: z.string().nullable().optional(),
  computerUseModel: z.string().nullable().optional(),
};

const modelXorHarness = (v: { model?: unknown; harness?: unknown }, ctx: z.RefinementCtx, required: boolean) => {
  const n = (v.model != null ? 1 : 0) + (v.harness != null ? 1 : 0);
  if (n > 1) ctx.addIssue({ code: 'custom', message: '`model` and `harness` are mutually exclusive' });
  if (required && n === 0) ctx.addIssue({ code: 'custom', message: 'set exactly one of `model` or `harness`' });
};

export const factorySchema = z.strictObject({
  schemaVersion: z.literal('v1alpha1'),
  name: z.string().min(1),
  description: z.string().optional(),
  alias: z
    .string()
    .max(60)
    .regex(/^[A-Za-z0-9 ._-]+$/, 'alias accepts letters, numbers, spaces, ".", "_" and "-"')
    .optional(),
  credentialStrategy: z.enum(['EXECUTOR', 'CREATOR']).optional(),
  restrictFollowupsToStarter: z.boolean().optional(),
  allowServiceAccountFollowups: z.boolean().optional(),
  automations: z.strictObject({ githubOnboardingNotices: z.boolean().optional() }).optional(),
  github: z.strictObject({ factoryConfigChecks: z.enum(['main', 'all']).optional() }).optional(),
  codeForges: z.array(codeForge).optional(),
  repositories: z.array(repoRef),
  benchmarkRepoSubstitutions: z.array(z.strictObject({ source: repoRef, target: repoRef })).optional(),
  secrets: strList.optional(),
  networkPolicy: networkPolicySchema.nullable().optional(),
  mcpServers: mcpServersSchema.optional(),
  cloudProviders: cloudProviders.optional(),
  providers: cloudProviders.optional(),
  integrations: z
    .array(
      z.strictObject({
        type: z.enum(['slack', 'microsoft-teams', 'linear', 'jira']),
        slack: z.strictObject({ autoRespondToThreadReplies: z.boolean().optional() }).optional(),
        'microsoft-teams': z.strictObject({ autoRespondToThreadReplies: z.boolean().optional() }).optional(),
        linear: z.strictObject({ teamIds: strList.optional() }).optional(),
        jira: z.strictObject({ projectKeys: strList.optional() }).optional(),
      }),
    )
    .optional(),
  scorerDefaults: z
    .strictObject({ model: z.string().min(1).optional(), runner: z.string().optional(), secrets: strList.optional(), mcpServers: mcpServersSchema.optional() })
    .optional(),
  selfImprovement: z
    .strictObject({
      failedRunThreshold: z.number().int().min(1).max(50).optional(),
      /** Deprecated: put the model in self-improvement/agent.md. */
      model: z.string().min(1).optional(),
      reviewerType: z.enum(['admins', 'team', 'custom', 'none']).optional(),
      reviewerEmails: strList.optional(),
    })
    .optional(),
  experimental: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  compactOnCacheTTLExpiry: z.boolean().optional(),
  agentDefaults: z
    .strictObject({ model: z.string().min(1).optional(), harness: harnessSchema.optional(), ...executionFields })
    .superRefine((v, ctx) => modelXorHarness(v, ctx, true)),
});
export type FactoryDoc = z.infer<typeof factorySchema>;

export const AGENT_TYPES = ['CUSTOM', 'FOREMAN', 'MAIN', 'TRIAGE', 'SPEC', 'IMPLEMENT', 'REVIEW', 'VERIFY'] as const;

export const agentSchema = z
  .strictObject({
    description: z.string().optional(),
    agentType: z.enum(AGENT_TYPES).optional(),
    credentialStrategy: z.enum(['EXECUTOR', 'CREATOR']).optional(),
    spawnableBy: strList.optional(),
    networkPolicy: networkPolicySchema.nullable().optional(),
    model: z.string().min(1).nullable().optional(),
    harness: harnessOverrideSchema.nullable().optional(),
    idleTimeoutMinutes: z.number().int().min(1).max(60).nullable().optional(),
    // Accepted so upstream definitions load; not acted on here.
    extends: z.unknown().optional(),
    params: z.unknown().optional(),
    prewarmedPool: z.unknown().optional(),
    required_repos: z.unknown().optional(),
    ...executionFields,
  })
  .superRefine((v, ctx) => modelXorHarness(v, ctx, false));

/** `self-improvement/agent.md`: resources for the platform-managed self-improvement agent. The body is optional guidance. */
export const selfImprovementAgentSchema = z.strictObject({
  model: z.string().min(1).optional(),
  runner: z.string().optional(),
  secrets: strList.optional(),
  mcpServers: mcpServersSchema.optional(),
});
export type SelfImprovementAgentDoc = z.infer<typeof selfImprovementAgentSchema>;
export type AgentDoc = z.infer<typeof agentSchema>;

const matcher = z.union([
  z.array(z.union([z.string(), z.number(), z.boolean()])),
  z.strictObject({
    in: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
    not_in: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  }),
  z.string(),
  z.null(),
]);

export const triggerSchema = z.strictObject({
  provider: z.string().min(1),
  event: z.string().min(1),
  filter: z.record(z.string(), z.unknown()).nullable().optional(),
  schedule: z.strictObject({ name: z.string().optional(), cron: z.string().min(1) }).optional(),
});
export type TriggerDoc = z.infer<typeof triggerSchema>;
export { matcher as matcherSchema };

export const automationSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    agent: z.string().optional(),
    displayName: z.string().nullable().optional(),
    triggers: z.array(triggerSchema).min(1),
    model: z.string().min(1).nullable().optional(),
    harness: harnessOverrideSchema.nullable().optional(),
    idleTimeoutMinutes: z.number().int().min(1).max(60).nullable().optional(),
    ...executionFields,
  })
  .superRefine((v, ctx) => modelXorHarness(v, ctx, false));
export type AutomationDoc = z.infer<typeof automationSchema>;

export const runnerSchema = z.strictObject({
  description: z.string().optional(),
  setupCommands: strList.optional(),
  failureSessionRetentionMinutes: z.number().int().min(1).max(60).optional(),
  instanceShape: z.strictObject({ vcpus: z.number().positive(), memoryGb: z.number().positive() }).optional(),
  platform: z.strictObject({
    os: z.enum(['linux', 'macos', 'windows']).optional(),
    arch: z.enum(['x86_64', 'aarch64']).optional(),
    linux: z.strictObject({ dockerImage: z.string(), registryCredentialSecretName: z.string().optional() }).optional(),
    mac: z.strictObject({ version: z.enum(['14', '15', '26', '27']).optional() }).optional(),
  }),
});
export type RunnerDoc = z.infer<typeof runnerSchema>;

export const scorerSchema = z
  .strictObject({
    /** Defaults to the scorer's directory name. */
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    output: z.literal('classification').optional(),
    passingScore: z.number().min(0).max(1),
    samplingRate: z.number().min(0).max(100).optional(),
    /** Omit to inherit scorerDefaults.model, then the server's judge default. */
    model: z.string().min(1).optional(),
    selfImprovement: z.boolean().optional(),
    /** `task` evaluates a work item's whole run tree instead of selected agents. Mutually exclusive with `agents`. */
    scope_mode: z.literal('task').optional(),
    agents: z
      .array(z.union([z.string(), z.strictObject({ name: z.string(), includeDescendants: z.boolean().optional() })]))
      .min(1)
      .optional(),
    labels: z
      .array(z.strictObject({ value: z.string().min(1), description: z.string().optional(), score: z.number().min(0).max(1) }))
      .min(1)
      .max(20),
    runner: z.string().optional(),
    secrets: strList.optional(),
    mcpServers: mcpServersSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if (!!v.agents === !!v.scope_mode) ctx.addIssue({ code: 'custom', message: 'set exactly one of `agents` or `scope_mode: task`' });
    const values = v.labels.map((l) => l.value);
    if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', path: ['labels'], message: 'label values must be unique' });
    if (!v.labels.some((l) => l.score >= v.passingScore)) ctx.addIssue({ code: 'custom', path: ['labels'], message: 'at least one label must meet passingScore' });
    if (!v.labels.some((l) => l.score < v.passingScore)) ctx.addIssue({ code: 'custom', path: ['labels'], message: 'at least one label must fall below passingScore' });
  });
export type ScorerDoc = z.infer<typeof scorerSchema>;

const concreteModel = z.string().min(1);
/** `routers/<name>.yaml`: a factory-owned model router, usable wherever a model is accepted. */
export const routerSchema = z.discriminatedUnion('type', [
  z.strictObject({
    name: z.string().min(1).optional(), type: z.literal('complexity'), default: concreteModel,
    routing: z.strictObject({ easy: concreteModel.nullable().optional(), medium: concreteModel.nullable().optional(), hard: concreteModel.nullable().optional() }).nullable().optional(),
  }),
  z.strictObject({
    name: z.string().min(1).optional(), type: z.literal('prompt'), default: concreteModel,
    routing: z.array(z.strictObject({ description: z.string().min(1), model: concreteModel })).nullable().optional(),
  }),
]);
export type RouterDoc = z.infer<typeof routerSchema>;

export const SIGNATURE_SCHEMES = ['github', 'pagerduty', 'sentry', 'standard_webhooks', 'stripe', 'vercel'] as const;
export const webhookSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    authMode: z.enum(['token', 'url_token', 'signature']).optional(),
    signatureScheme: z.enum(SIGNATURE_SCHEMES).optional(),
    secretName: z.string().min(1),
    deliveryIdHeader: z
      .string()
      .max(64)
      .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, 'must be a valid HTTP header name')
      .optional(),
  })
  .superRefine((v, ctx) => {
    const mode = v.authMode ?? 'token';
    if (mode === 'signature' && !v.signatureScheme) ctx.addIssue({ code: 'custom', path: ['signatureScheme'], message: 'required when authMode is signature' });
    if (mode !== 'signature' && v.signatureScheme) ctx.addIssue({ code: 'custom', path: ['signatureScheme'], message: 'only valid when authMode is signature' });
    if (v.deliveryIdHeader && /^(authorization|cookie|x-hub-signature.*|stripe-signature|x-vercel-signature|webhook-signature)$/i.test(v.deliveryIdHeader))
      ctx.addIssue({ code: 'custom', path: ['deliveryIdHeader'], message: 'credential-bearing headers cannot be used as the delivery ID' });
  });
export type WebhookDoc = z.infer<typeof webhookSchema>;

const benchmarkPin = z
  .strictObject({ agent: z.string().min(1), model: z.string().min(1).optional(), harness: harnessSchema.optional() })
  .superRefine((v, ctx) => modelXorHarness(v, ctx, true));

export const benchmarkSuiteSchema = z
  .strictObject({
    name: z.string().min(1),
    description: z.string().optional(),
    /** The factory agent every task dispatches as. Mutually exclusive with `scope_mode: task`. */
    agent: z.string().min(1).optional(),
    /** Evaluate the complete task tree through the normal factory entry (the foreman). */
    scope_mode: z.literal('task').optional(),
    correctnessScorer: z.strictObject({ runner: z.string().min(1).optional(), model: z.string().min(1).optional() }).optional(),
    configurations: z
      .array(z.strictObject({ name: z.string().min(1), role: z.string().optional(), agents: z.array(benchmarkPin).optional() }))
      .min(1)
      .max(6)
      .optional(),
    tasks: strList.optional(),
  })
  .superRefine((v, ctx) => {
    if (!!v.agent === !!v.scope_mode) ctx.addIssue({ code: 'custom', message: 'set exactly one of `agent` or `scope_mode: task`' });
    const names = (v.configurations ?? []).map((c) => c.name);
    if (new Set(names).size !== names.length) ctx.addIssue({ code: 'custom', path: ['configurations'], message: 'configuration names must be unique' });
    (v.configurations ?? []).forEach((c, i) => {
      const agents = (c.agents ?? []).map((a) => a.agent);
      if (new Set(agents).size !== agents.length) ctx.addIssue({ code: 'custom', path: ['configurations', i, 'agents'], message: 'list each agent once per configuration' });
    });
    if (new Set(v.tasks ?? []).size !== (v.tasks ?? []).length) ctx.addIssue({ code: 'custom', path: ['tasks'], message: 'task slugs must be unique' });
  });
export type BenchmarkSuiteDoc = z.infer<typeof benchmarkSuiteSchema>;

export const benchmarkTaskSchema = z.strictObject({
  title: z.string().min(1),
  prompt: z.string().min(1),
  successCriteria: z.string().min(1),
  sourceRunId: z.string().optional(),
  tags: strList.optional(),
  referencePr: z.string().max(2048).optional(),
  linearSeed: z.unknown().optional(),
  /** `github.com:OWNER/REPO@COMMIT` or an object; the commit each repository starts from. */
  startingRepoRefs: z
    .array(z.union([z.string().regex(/^(github|gitlab)\.com:[^@\s]+\/[^@\s]+@\S+$/, 'expected github.com:OWNER/REPO@COMMIT_SHA'), z.strictObject({ codeForge: z.enum(['GITHUB', 'GITLAB']), owner: z.string(), repo: z.string(), ref: z.string() })]))
    .optional(),
});
export type BenchmarkTaskDoc = z.infer<typeof benchmarkTaskSchema>;

/** Events each provider can emit. Providers not listed here are accepted but never fire on this server. */
export const PROVIDER_EVENTS: Record<string, string[]> = {
  github: [
    'issue_created', 'issue_labeled', 'issue_assigned', 'pull_request_assigned', 'issue_commented', 'pull_request_commented',
    'issue_mentioned', 'pull_request_mentioned', 'pull_request_opened', 'pull_request_ready', 'pull_request_reopened',
    'pull_request_closed', 'pull_request_dequeued', 'pull_request_enqueued', 'pull_request_labeled', 'pull_request_merged',
    'pull_request_synchronized', 'pull_request_review_requested', 'pull_request_review_submitted', 'push',
    'check_suite_completed', 'workflow_run_completed', 'commit_status', 'check_run_rerequested', 'check_suite_rerequested',
  ],
  teams: ['app_mention', 'message_posted'],
  gitlab: ['merge_request', 'bot_mentioned', 'push'],
  azure_devops: [
    'pull_request_created', 'pull_request_updated', 'pull_request_merged', 'pull_request_closed', 'pull_request_commented', 'pull_request_mentioned', 'push',
    'work_item_created', 'work_item_assigned', 'work_item_labeled', 'work_item_mentioned',
  ],
  linear: ['issue_created', 'issue_labeled', 'issue_assigned', 'issue_state_changed', 'comment_created', 'agent_session_created'],
  jira: ['issue_created', 'issue_labeled', 'status_changed', 'agent_session_created'],
  slack: ['app_mention', 'message_dm', 'message_im', 'message_mpim', 'message_posted', 'reaction_added', 'member_joined_channel'],
  schedule: ['cron_fired'],
  webhook: ['received'],
  factory: ['work_item_stage_changed'],
};
/** Recognised providers whose integrations are not implemented here. */
export const UNCONNECTED_PROVIDERS: string[] = [];

/** Definition fields that validate but have no effect on this server (reported as warnings). */
export const UNSUPPORTED_FACTORY_FIELDS = [
  'credentialStrategy', 'cloudProviders',
  'providers', 'benchmarkRepoSubstitutions',
] as const;
