/**
 * Event matching for automations. Pure functions: an event is a provider/event pair plus
 * `attrs` keyed by the native filter names (repos, labels, base_branches, ...).
 */
import type { TriggerDoc } from '../definition/schema.js';

export interface FactoryEvent {
  provider: string;
  event: string;
  /** Values for filter keys. Scalars or arrays; `text` feeds keyword filters, `paths` path globs. */
  attrs: Record<string, unknown>;
  /** Raw body, shown to the agent and matched by webhook payload patterns. */
  payload?: unknown;
  summary: string;
  /** Stable reference to the object the event is about, e.g. `github:acme/api#42`. */
  ref?: string;
  url?: string;
  actor?: string;
}

type Scalar = string | number | boolean | null;
interface Matcher { in?: Scalar[]; not_in?: Scalar[] }

// Authoring aliases. Slack's take names where the native key takes IDs; the Slack integration
// puts both on the event, so either form matches.
const ALIASES: Record<string, string> = { baseBranches: 'base_branches', prNumbers: 'pr_numbers', channels: 'channel_ids', users: 'user_ids', itemUsers: 'item_user_ids', teams: 'team_ids', projects: 'project_ids', states: 'state_ids', issues: 'issue_ids' };
const CASE_INSENSITIVE = new Set(['labels', 'states', 'contexts', 'team_ids', 'project_ids', 'state_ids']);

function toMatcher(raw: unknown): Matcher | null {
  if (raw == null) return null;
  if (Array.isArray(raw)) return raw.length ? { in: raw as Scalar[] } : null;
  if (typeof raw === 'object') {
    const m = raw as Matcher;
    return m.in?.length || m.not_in?.length ? m : null;
  }
  return { in: [raw as Scalar] };
}

const asList = (v: unknown): Scalar[] => (v == null ? [] : Array.isArray(v) ? (v as Scalar[]) : [v as Scalar]);

function scalarEq(a: Scalar, b: Scalar, ci: boolean): boolean {
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (typeof a === 'string' && typeof b === 'string') return ci ? a.toLowerCase() === b.toLowerCase() : a === b;
  return a === b;
}
const overlaps = (want: Scalar[], have: Scalar[], ci: boolean) => want.some((w) => have.some((h) => scalarEq(w, h, ci)));

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Does `trigger` match `event`? A filter that cannot be evaluated never matches. */
export function matchTrigger(trigger: TriggerDoc, event: FactoryEvent): boolean {
  if (trigger.provider !== event.provider || trigger.event !== event.event) return false;
  const filter = trigger.filter ?? {};
  const attrs = event.attrs;

  if (event.provider === 'github') {
    // `all` (the default) ignores every bot; `self` only the factory's own, which admits third-party bots.
    const skip = (filter.skip_bots as string | undefined) ?? 'all';
    if (skip === 'all' && attrs.is_bot === true) return false;
    if (skip === 'self' && attrs.is_self === true) return false;
  }

  for (const [rawKey, rawValue] of Object.entries(filter)) {
    const key = ALIASES[rawKey] ?? rawKey;
    if (key === 'skip_bots') continue;
    if (key === 'payload') {
      if (rawValue != null && !matchPayload(rawValue, event.payload)) return false;
      continue;
    }
    const m = toMatcher(rawValue);
    if (!m) continue;
    const ci = CASE_INSENSITIVE.has(key);

    if (key === 'keywords') {
      const text = String(attrs.text ?? '').toLowerCase();
      if (m.in?.length && !m.in.some((k) => text.includes(String(k).toLowerCase()))) return false;
      if (m.not_in?.some((k) => text.includes(String(k).toLowerCase()))) return false;
      continue;
    }
    if (key === 'paths') {
      const paths = asList(attrs.paths).map(String);
      const hit = (globs: Scalar[]) => globs.some((g) => paths.some((p) => globToRegExp(String(g)).test(p)));
      if (m.in?.length && !hit(m.in)) return false;
      if (m.not_in?.length && hit(m.not_in)) return false;
      continue;
    }

    const have = asList(attrs[key]);
    // For "labeled" events, inclusion looks at the labels just added; exclusion at the current set.
    const haveForIn = key === 'labels' && attrs.labels_added != null ? asList(attrs.labels_added) : have;
    if (m.in?.length && !overlaps(m.in, haveForIn, ci)) return false;
    if (m.not_in?.length && overlaps(m.not_in, have, ci)) return false;
  }
  return true;
}

// ---------------------------------------------------------------- webhook payload patterns

const OPERATORS = new Set(['in', 'not_in', 'exists']);
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const payloadEq = (a: unknown, b: unknown) => (typeof a === 'number' && typeof b === 'number' ? a === b : a === b);

function matchCondition(cond: { in?: unknown[]; not_in?: unknown[]; exists?: boolean }, present: boolean, value: unknown): boolean {
  if (cond.exists === true && !present) return false;
  if (cond.exists === false && present) return false;
  const values = Array.isArray(value) ? value : [value];
  if (cond.in) {
    if (!present) return false;
    if (!cond.in.some((w) => values.some((v) => payloadEq(w, v)))) return false;
  }
  if (cond.not_in && present && cond.not_in.some((w) => values.some((v) => payloadEq(w, v)))) return false;
  return true;
}

/**
 * JSON pattern match: each key names a field that must match; arrays list allowed values;
 * nested objects descend; `in` / `not_in` / `exists` are explicit conditions.
 */
export function matchPayload(pattern: unknown, body: unknown, depth = 0): boolean {
  if (!isPlainObject(pattern) || depth > 10) return false;
  if (!isPlainObject(body)) return false;
  for (const [key, sub] of Object.entries(pattern)) {
    const present = Object.prototype.hasOwnProperty.call(body, key);
    const value = body[key];
    if (Array.isArray(sub)) {
      if (!matchCondition({ in: sub }, present, value)) return false;
    } else if (isPlainObject(sub) && Object.keys(sub).length > 0 && Object.keys(sub).every((k) => OPERATORS.has(k))) {
      if (!matchCondition(sub as { in?: unknown[]; not_in?: unknown[]; exists?: boolean }, present, value)) return false;
    } else if (isPlainObject(sub)) {
      if (!present) return false;
      const ok = Array.isArray(value) ? value.some((el) => matchPayload(sub, el, depth + 1)) : matchPayload(sub, value, depth + 1);
      if (!ok) return false;
    } else if (!matchCondition({ in: [sub] }, present, value)) return false;
  }
  return true;
}

// ---------------------------------------------------------------- GitHub webhook normalisation

type Json = Record<string, any>;

/**
 * Converts a GitHub webhook delivery into the factory events it represents. `self` names the
 * factory's own bot account and the handles people mention it by.
 */
export function normalizeGithub(eventName: string, p: Json, self: { botLogin?: string; handles?: string[] } = {}): FactoryEvent[] {
  const repo: string | undefined = p.repository?.full_name;
  const sender = p.sender ?? {};
  const base = { repos: repo, is_bot: sender.type === 'Bot' || /\[bot\]$/.test(sender.login ?? ''), is_self: !!self.botLogin && sender.login === self.botLogin };
  const labelsOf = (o: Json | undefined) => (o?.labels ?? []).map((l: Json) => l.name);
  const loginsOf = (list: Json[] | undefined) => (list ?? []).map((u) => u.login);
  // Mentions inside code are not mentions.
  const prose = (text: string | undefined) => (text ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  const mentions = (text: string | undefined) => [...prose(text).matchAll(/(?<![\w`])@([A-Za-z0-9-]+(?:\/[A-Za-z0-9-]+)?)/g)].map((m) => m[1]);
  const toFactory = (list: string[]) => list.some((m) => (self.handles ?? []).includes(m.toLowerCase()));
  const out: FactoryEvent[] = [];
  const push = (event: string, attrs: Record<string, unknown>, summary: string, num?: number, url?: string) =>
    out.push({
      provider: 'github', event, attrs: { ...base, ...attrs }, payload: p, summary, url, actor: sender.login,
      ref: repo && num != null ? `github:${repo}#${num}` : undefined,
    });

  if (eventName === 'issues' && p.issue) {
    const i = p.issue;
    const attrs = { labels: labelsOf(i), assignees: loginsOf(i.assignees), authors: i.user?.login, text: `${i.title}\n${i.body ?? ''}` };
    const what = `issue #${i.number} "${i.title}" in ${repo}`;
    if (p.action === 'opened') {
      push('issue_created', attrs, `Opened ${what}`, i.number, i.html_url);
      // Only new content mentions: the opening body here, a new comment below. Edits never do.
      const named = mentions(i.body);
      if (named.length) push('issue_mentioned', { ...attrs, mentioned: named, mentions_factory: toFactory(named) }, `${i.user?.login} mentioned ${named.map((m) => `@${m}`).join(', ')} in ${what}`, i.number, i.html_url);
    }
    if (p.action === 'labeled') push('issue_labeled', { ...attrs, labels_added: [p.label?.name] }, `Labeled ${what} with "${p.label?.name}"`, i.number, i.html_url);
    if (p.action === 'assigned') push('issue_assigned', { ...attrs, assignees: [p.assignee?.login] }, `Assigned ${what} to ${p.assignee?.login}`, i.number, i.html_url);
  } else if (eventName === 'issue_comment' && p.action === 'created' && p.issue) {
    const i = p.issue;
    const kind = i.pull_request ? 'pull_request' : 'issue';
    const named = mentions(p.comment?.body);
    const attrs = { labels: labelsOf(i), authors: p.comment?.user?.login, assignees: loginsOf(i.assignees), text: p.comment?.body ?? '', mentioned: named, mentions_factory: toFactory(named) };
    const summary = `${p.comment?.user?.login} commented on ${kind === 'issue' ? 'issue' : 'pull request'} #${i.number} in ${repo}: ${String(p.comment?.body ?? '').slice(0, 500)}`;
    push(`${kind}_commented`, attrs, summary, i.number, p.comment?.html_url);
    if (attrs.mentioned.length) push(`${kind}_mentioned`, attrs, summary, i.number, p.comment?.html_url);
  } else if (eventName === 'pull_request' && p.pull_request) {
    const pr = p.pull_request;
    const attrs = {
      base_branches: pr.base?.ref, pr_numbers: pr.number, labels: labelsOf(pr), assignees: loginsOf(pr.assignees),
      authors: pr.user?.login, text: `${pr.title}\n${pr.body ?? ''}`, reviewers: loginsOf(pr.requested_reviewers),
      reviewer_teams: (pr.requested_teams ?? []).map((t: Json) => t.slug),
    };
    const what = `pull request #${pr.number} "${pr.title}" in ${repo}`;
    const map: Record<string, string> = {
      opened: 'pull_request_opened', ready_for_review: 'pull_request_ready', reopened: 'pull_request_reopened',
      synchronize: 'pull_request_synchronized', assigned: 'pull_request_assigned', review_requested: 'pull_request_review_requested',
      enqueued: 'pull_request_enqueued', dequeued: 'pull_request_dequeued',
    };
    if (map[p.action]) push(map[p.action], attrs, `${p.action.replace(/_/g, ' ')}: ${what}`, pr.number, pr.html_url);
    if (p.action === 'opened') {
      const named = mentions(pr.body);
      if (named.length) push('pull_request_mentioned', { ...attrs, mentioned: named, mentions_factory: toFactory(named) }, `${pr.user?.login} mentioned ${named.map((m) => `@${m}`).join(', ')} in ${what}`, pr.number, pr.html_url);
    }
    if (p.action === 'labeled') push('pull_request_labeled', { ...attrs, labels_added: [p.label?.name] }, `Labeled ${what} with "${p.label?.name}"`, pr.number, pr.html_url);
    if (p.action === 'closed') {
      push('pull_request_closed', attrs, `${pr.merged ? 'Merged' : 'Closed without merging'}: ${what}`, pr.number, pr.html_url);
      if (pr.merged) push('pull_request_merged', attrs, `Merged: ${what}`, pr.number, pr.html_url);
    }
  } else if (eventName === 'pull_request_review' && p.action === 'submitted' && p.pull_request) {
    const pr = p.pull_request;
    const named = mentions(p.review?.body);
    const attrs = { labels: labelsOf(pr), base_branches: pr.base?.ref, pr_numbers: pr.number, review_states: p.review?.state, authors: p.review?.user?.login, text: p.review?.body ?? '', mentioned: named, mentions_factory: toFactory(named) };
    const summary = `${p.review?.user?.login} submitted a review (${p.review?.state}) on pull request #${pr.number} in ${repo}${p.review?.body ? `: ${String(p.review.body).slice(0, 500)}` : ''}`;
    push('pull_request_review_submitted', attrs, summary, pr.number, p.review?.html_url);
    if (named.length) push('pull_request_mentioned', attrs, summary, pr.number, p.review?.html_url);
  } else if (eventName === 'pull_request_review_comment' && p.action === 'created' && p.pull_request) {
    const pr = p.pull_request;
    const named = mentions(p.comment?.body);
    if (named.length)
      push('pull_request_mentioned', { labels: labelsOf(pr), base_branches: pr.base?.ref, pr_numbers: pr.number, authors: p.comment?.user?.login, text: p.comment?.body ?? '', mentioned: named, mentions_factory: toFactory(named) },
        `${p.comment?.user?.login} commented on ${p.comment?.path} in pull request #${pr.number} in ${repo}: ${String(p.comment?.body ?? '').slice(0, 500)}`, pr.number, p.comment?.html_url);
  } else if (eventName === 'push') {
    const branch = String(p.ref ?? '').replace(/^refs\/heads\//, '');
    const paths = [...new Set((p.commits ?? []).flatMap((c: Json) => [...(c.added ?? []), ...(c.modified ?? []), ...(c.removed ?? [])]))];
    push('push', { branches: branch, paths }, `${sender.login} pushed ${(p.commits ?? []).length} commit(s) to ${branch} in ${repo}`, undefined, p.compare);
  } else if (eventName === 'check_suite' && p.check_suite) {
    const cs = p.check_suite;
    if (p.action === 'completed') push('check_suite_completed', { conclusions: cs.conclusion, branches: cs.head_branch }, `Check suite ${cs.conclusion} on ${cs.head_branch} in ${repo}`, cs.pull_requests?.[0]?.number, cs.url);
    if (p.action === 'rerequested') push('check_suite_rerequested', {}, `Check suite re-requested in ${repo}`);
  } else if (eventName === 'workflow_run' && p.action === 'completed' && p.workflow_run) {
    const w = p.workflow_run;
    push('workflow_run_completed', { conclusions: w.conclusion, branches: w.head_branch, workflows: w.name }, `Workflow "${w.name}" ${w.conclusion} on ${w.head_branch} in ${repo}`, w.pull_requests?.[0]?.number, w.html_url);
  } else if (eventName === 'status' && ['success', 'failure', 'error'].includes(p.state)) {
    push('commit_status', { states: p.state, contexts: p.context }, `Commit status ${p.context}: ${p.state} in ${repo}`, undefined, p.target_url);
  } else if (eventName === 'check_run' && p.action === 'rerequested') {
    push('check_run_rerequested', {}, `Check run re-requested in ${repo}`);
  }
  return out;
}
