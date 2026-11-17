/** What can start an automation: the providers, their events, and schedule presets. */
import type { IntegrationsStatus } from '../api/api';

/**
 * Events each provider can emit. Copied from `PROVIDER_EVENTS` in `src/definition/schema.ts`
 * (the web app imports only types from the server); keep the two in step.
 */
export const PROVIDER_EVENTS: Record<string, string[]> = {
  github: [
    'issue_created', 'issue_labeled', 'issue_assigned', 'pull_request_assigned', 'issue_commented', 'pull_request_commented',
    'issue_mentioned', 'pull_request_mentioned', 'pull_request_opened', 'pull_request_ready', 'pull_request_reopened',
    'pull_request_closed', 'pull_request_dequeued', 'pull_request_enqueued', 'pull_request_labeled', 'pull_request_merged',
    'pull_request_synchronized', 'pull_request_review_requested', 'pull_request_review_submitted', 'push',
    'check_suite_completed', 'workflow_run_completed', 'commit_status', 'check_run_rerequested', 'check_suite_rerequested',
  ],
  linear: ['issue_created', 'issue_labeled', 'issue_assigned', 'issue_state_changed', 'comment_created', 'agent_session_created'],
  jira: ['issue_created', 'issue_labeled', 'status_changed', 'agent_session_created'],
  slack: ['app_mention', 'message_dm', 'message_im', 'message_mpim', 'message_posted', 'reaction_added', 'member_joined_channel'],
  schedule: ['cron_fired'],
  webhook: ['received'],
  factory: ['work_item_stage_changed'],
};

export interface ProviderOption {
  id: string;
  label: string;
  /** Recognised by the definition format but not implemented on this server: never selectable. */
  unavailable?: boolean;
}

/** The provider menu, in Warp's order. */
export const PROVIDERS: ProviderOption[] = [
  { id: 'schedule', label: 'Scheduled' },
  { id: 'webhook', label: 'Webhook' },
  { id: 'github', label: 'GitHub' },
  { id: 'slack', label: 'Slack' },
  { id: 'linear', label: 'Linear' },
  { id: 'jira', label: 'Jira' },
  { id: 'teams', label: 'Microsoft Teams', unavailable: true },
  { id: 'gitlab', label: 'GitLab', unavailable: true },
  { id: 'azure_devops', label: 'Azure DevOps', unavailable: true },
];

export function providerLabel(id: string): string {
  return PROVIDERS.find((p) => p.id === id)?.label ?? id;
}

/**
 * Whether events from a provider can reach this factory. Schedules and webhooks need no
 * connection. `undefined`: the integrations have not loaded yet.
 */
export function providerConnected(id: string, integrations: IntegrationsStatus | undefined, factoryUid: string): boolean | undefined {
  if (id === 'schedule' || id === 'webhook' || id === 'factory') return true;
  if (PROVIDERS.find((p) => p.id === id)?.unavailable) return false;
  if (!integrations) return undefined;
  switch (id) {
    case 'github':
      return integrations.github?.mode !== undefined && integrations.github.mode !== 'none';
    case 'slack':
      return (integrations.slack ?? []).some((s) => s.factory_uid === factoryUid && s.connected);
    case 'linear':
      return !!integrations.linear?.configured;
    case 'jira':
      return !!integrations.jira?.configured;
    default:
      return false;
  }
}

/** `issue_labeled` → `Issue labeled`. */
export function eventLabel(event: string): string {
  const text = event.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// ---------------------------------------------------------------- schedules

export type SchedulePreset = 'hourly' | 'daily' | 'weekly' | 'custom';

export interface ScheduleParts {
  preset: SchedulePreset;
  minute: number;
  hour: number;
  /** 0 = Sunday. */
  weekday: number;
  /** The expression as written, for `custom`. */
  cron: string;
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const int = (s: string | undefined, max: number): number | undefined => (s !== undefined && /^\d{1,2}$/.test(s) && Number(s) <= max ? Number(s) : undefined);

/** Reads a cron expression back into a preset when it has that exact shape; anything else is `custom`. */
export function parseCron(cron: string): ScheduleParts {
  const expr = cron.trim();
  const custom: ScheduleParts = { preset: 'custom', minute: 0, hour: 9, weekday: 1, cron: expr };
  if (expr === '@hourly') return { ...custom, preset: 'hourly' };
  if (expr === '@daily' || expr === '@midnight') return { ...custom, preset: 'daily', hour: 0 };
  if (expr === '@weekly') return { ...custom, preset: 'weekly', hour: 0, weekday: 0 };
  const f = expr.split(/\s+/);
  if (f.length !== 5) return custom;
  const minute = int(f[0], 59);
  const hour = int(f[1], 23);
  const weekday = int(f[4], 7);
  if (minute === undefined || f[2] !== '*' || f[3] !== '*') return custom;
  if (f[1] === '*' && f[4] === '*') return { ...custom, preset: 'hourly', minute };
  if (hour === undefined) return custom;
  if (f[4] === '*') return { ...custom, preset: 'daily', minute, hour };
  if (weekday !== undefined) return { ...custom, preset: 'weekly', minute, hour, weekday: weekday % 7 };
  return custom;
}

export function buildCron(p: ScheduleParts): string {
  switch (p.preset) {
    case 'hourly':
      return `${p.minute} * * * *`;
    case 'daily':
      return `${p.minute} ${p.hour} * * *`;
    case 'weekly':
      return `${p.minute} ${p.hour} * * ${p.weekday}`;
    default:
      return p.cron.trim();
  }
}

const two = (n: number) => String(n).padStart(2, '0');

/** `Every Monday at 08:00 UTC`. The server evaluates schedules in UTC. */
export function describeCron(cron: string): string {
  const p = parseCron(cron);
  switch (p.preset) {
    case 'hourly':
      return `Every hour at :${two(p.minute)}`;
    case 'daily':
      return `Every day at ${two(p.hour)}:${two(p.minute)} UTC`;
    case 'weekly':
      return `Every ${WEEKDAYS[p.weekday] ?? 'week'} at ${two(p.hour)}:${two(p.minute)} UTC`;
    default:
      return `cron ${p.cron}`;
  }
}

/** A light client-side check; the server's validation is the authority. */
export function cronProblem(cron: string): string | undefined {
  const expr = cron.trim();
  if (!expr) return 'Enter a cron expression.';
  if (expr.startsWith('@')) return undefined;
  if (expr.split(/\s+/).length !== 5) return 'A cron expression has five fields: minute hour day-of-month month day-of-week.';
  return undefined;
}
