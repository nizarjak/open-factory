/**
 * The Slack integration, following Warp's (docs.warp.dev/factories/integrations/slack): each
 * factory is its own Slack app. Mentioning it or sending it a direct message starts work
 * through an automation; the app reacts with 👀, the foreman's progress and results are posted
 * in the same thread, and a reply in that thread continues the task.
 *
 * Differences from Warp, all of them about provisioning: Warp creates and installs a Slack
 * app per factory through a manager app. Here you create the app yourself from the manifest
 * this server generates (`GET /api/v1/app/factory/<uid>/integrations/slack`) and give the
 * server its bot token and signing secret. Slack accounts are not linked to users yet, so
 * anyone who can reach the app can start work, and files attached to messages are not read.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FactoryEvent } from '../core/automations.js';
import { ApiError, type Engine, type LoadedFactory } from '../core/engine.js';
import type { Task, ThreadMessage } from '../core/types.js';
import { STAGES, TERMINAL_STAGES } from '../core/types.js';

type Json = Record<string, any>;

export interface SlackAppConfig {
  /** Factory UID, name or alias this app belongs to. */
  factory: string;
  botToken: string;
  signingSecret: string;
}
export interface SlackConfig {
  /** Web API root; `https://slack.com/api`. */
  apiUrl: string;
  apps: SlackAppConfig[];
}

/** Scopes of the factory's bot, as Warp's factory apps request them. */
export const SLACK_BOT_SCOPES = [
  'app_mentions:read', 'channels:history', 'channels:read', 'chat:write', 'chat:write.customize', 'files:read', 'groups:history', 'groups:read', 'im:history', 'im:read',
  'im:write', 'mpim:history', 'mpim:read', 'reactions:read', 'reactions:write', 'usergroups:read', 'users:read', 'users:read.email',
];
export const SLACK_BOT_EVENTS = ['app_mention', 'message.channels', 'message.groups', 'message.im', 'message.mpim', 'reaction_added', 'member_joined_channel', 'app_home_opened'];

const STAGE_LABEL: Record<string, string> = { TRIAGE: 'Triage', SPEC: 'Planning', IMPLEMENT: 'Building', REVIEW: 'Reviewing', COMPLETE: 'Complete', CANCELLED: 'Cancelled' };

/** Markdown as agents write it, to Slack's mrkdwn. */
export function toMrkdwn(md: string): string {
  return md
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<$2|$1>')
    .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/^(\s*)[-*]\s+/gm, '$1• ');
}

interface App {
  factoryUid: string;
  botToken: string;
  signingSecret: string;
  /** Filled in by `auth.test` the first time the app is used. */
  identity?: { team: string; teamId: string; botUserId: string; botId?: string; url?: string };
  channels: Map<string, { id: string; name?: string; kind: string }>;
  users: Map<string, { id: string; name?: string; email?: string; real?: string }>;
}

export class SlackIntegration {
  private apps = new Map<string, App>();
  private seen = new Set<string>();

  constructor(private e: Engine) {}

  /** Apps saved through the API; the ones in the configuration are bound to their factories as those load. */
  async init(): Promise<void> {
    for (const [key, value] of Object.entries(await this.e.store.listKv('slack:app:'))) {
      const saved = JSON.parse(value) as { botToken: string; signingSecret: string };
      this.apps.set(key.slice('slack:app:'.length), { factoryUid: key.slice('slack:app:'.length), ...saved, channels: new Map(), users: new Map() });
    }
  }

  private app(factoryUid: string): App | undefined {
    const saved = this.apps.get(factoryUid);
    if (saved) return saved;
    // Configured apps name their factory by UID, name or alias, which only resolves once it is loaded.
    for (const c of this.e.cfg.slack.apps) {
      let uid: string | undefined;
      try {
        uid = this.e.factory(c.factory).uid;
      } catch { /* not loaded (yet) */ }
      if (uid === factoryUid) {
        const app: App = { factoryUid, botToken: c.botToken, signingSecret: c.signingSecret, channels: new Map(), users: new Map() };
        this.apps.set(factoryUid, app);
        return app;
      }
    }
    return undefined;
  }
  private all(): App[] {
    for (const f of this.e.listFactories()) this.app(f.uid);
    return [...this.apps.values()];
  }
  connected(factoryUid: string): boolean {
    return !!this.app(factoryUid);
  }
  private need(factoryUid: string): App {
    const app = this.app(factoryUid);
    if (!app) throw new ApiError(409, 'integration_not_configured', 'Slack is not connected to this factory');
    return app;
  }

  /** Stores an app's credentials after checking them with Slack. */
  async connect(f: LoadedFactory, botToken: string, signingSecret: string) {
    if (!botToken?.trim() || !signingSecret?.trim()) throw new ApiError(400, 'invalid_request', '`bot_token` and `signing_secret` are required');
    const app: App = { factoryUid: f.uid, botToken: botToken.trim(), signingSecret: signingSecret.trim(), channels: new Map(), users: new Map() };
    try {
      await this.identify(app);
    } catch (err) {
      throw new ApiError(400, 'invalid_request', `Slack did not accept the bot token: ${(err as Error).message}`);
    }
    this.apps.set(f.uid, app);
    await this.e.store.setKv(`slack:app:${f.uid}`, JSON.stringify({ botToken: app.botToken, signingSecret: app.signingSecret }));
    return this.statusOf(f);
  }
  async disconnect(f: LoadedFactory): Promise<void> {
    this.apps.delete(f.uid);
    await this.e.store.deleteKv(`slack:app:${f.uid}`);
  }

  // ================================================================ Slack Web API

  private async call(app: App, method: string, body: Json = {}): Promise<Json> {
    const res = await fetch(`${this.e.cfg.slack.apiUrl}/${method}`, { method: 'POST', headers: { authorization: `Bearer ${app.botToken}`, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))) as Json;
    if (!data.ok) throw new Error(`Slack ${method}: ${data.error ?? res.status}`);
    return data;
  }
  private async identify(app: App) {
    if (!app.identity) {
      const a = await this.call(app, 'auth.test');
      app.identity = { team: a.team, teamId: a.team_id, botUserId: a.user_id, botId: a.bot_id, url: a.url };
    }
    return app.identity;
  }
  private async channel(app: App, id: string) {
    let c = app.channels.get(id);
    if (!c) {
      const info = await this.call(app, 'conversations.info', { channel: id }).then((r) => r.channel, () => undefined);
      c = { id, name: info?.name, kind: info?.is_im ? 'im' : info?.is_mpim ? 'mpim' : info?.is_private ? 'group' : 'channel' };
      app.channels.set(id, c);
    }
    return c;
  }
  private async user(app: App, id: string | undefined) {
    if (!id) return undefined;
    let u = app.users.get(id);
    if (!u) {
      const info = await this.call(app, 'users.info', { user: id }).then((r) => r.user, () => undefined);
      u = { id, name: info?.name, email: info?.profile?.email, real: info?.real_name ?? info?.profile?.real_name };
      app.users.set(id, u);
    }
    return u;
  }
  /** A channel given by ID or by name (with or without `#`). */
  private async resolveChannel(app: App, ref: string): Promise<string> {
    const want = ref.trim().replace(/^#/, '');
    if (/^[CGD][A-Z0-9]+$/.test(want)) return want; // IDs are upper-case; channel names never are
    for (let cursor: string | undefined, pages = 0; pages < 10; pages++) {
      const r = await this.call(app, 'conversations.list', { types: 'public_channel,private_channel', limit: 1000, cursor });
      const hit = (r.channels as Json[]).find((c) => c.name === want);
      if (hit) return hit.id;
      cursor = r.response_metadata?.next_cursor;
      if (!cursor) break;
    }
    throw new Error(`no channel named "${ref}" is visible to the app; invite the app to it, or give the channel ID`);
  }

  // ================================================================ tools for agents

  private async render(app: App, messages: Json[]) {
    const out = [];
    for (const m of messages) out.push({ ts: m.ts, thread_ts: m.thread_ts, user: (await this.user(app, m.user))?.real ?? m.username ?? m.user ?? 'app', text: m.text ?? '' });
    return out;
  }
  async readThread(factoryUid: string, channel: string, threadTs: string) {
    const app = this.need(factoryUid);
    const r = await this.call(app, 'conversations.replies', { channel: await this.resolveChannel(app, channel), ts: threadTs, limit: 200 });
    return { messages: await this.render(app, r.messages ?? []) };
  }
  async readChannel(factoryUid: string, channel: string, limit: number) {
    const app = this.need(factoryUid);
    const r = await this.call(app, 'conversations.history', { channel: await this.resolveChannel(app, channel), limit: Math.min(100, Math.max(1, limit)) });
    return { messages: await this.render(app, r.messages ?? []) };
  }
  async post(factoryUid: string, channel: string, text: string, threadTs?: string) {
    const app = this.need(factoryUid);
    if (!text.trim()) throw new Error('text is empty');
    const r = await this.call(app, 'chat.postMessage', { channel: await this.resolveChannel(app, channel), text: toMrkdwn(text), thread_ts: threadTs, unfurl_links: false });
    return { channel: r.channel, ts: r.ts };
  }

  // ================================================================ outbound

  /** Posts the foreman's progress and results in the thread the task started in. */
  async mirror(task: Task, m: ThreadMessage): Promise<void> {
    const at = /^slack:([^:]+):([^:]+):(.+)$/.exec(task.ticketRef ?? '');
    const app = at && this.app(task.factoryUid);
    if (!at || !app || m.role !== 'agent' || m.kind === 'event' || !m.text.trim()) return;
    const link = `<${this.e.cfg.publicUrl}/runs/${m.runId ?? task.rootRunId}|View in factory>`;
    try {
      await this.call(app, 'chat.postMessage', {
        channel: at[2], thread_ts: at[3], text: toMrkdwn(m.text.trim()), unfurl_links: false,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: toMrkdwn(m.text.trim()).slice(0, 2900) } }, { type: 'context', elements: [{ type: 'mrkdwn', text: link }] }],
      });
    } catch (err) {
      if (m.runId) await this.e.appendEvents(m.runId, [{ type: 'system', text: `Slack: could not post in the thread: ${(err as Error).message}` }]).catch(() => undefined);
    }
  }

  // ================================================================ inbound

  /** The app a request was signed by, or undefined when no configured signing secret matches. */
  verify(rawBody: string, timestamp: string | undefined, signature: string | undefined): App | undefined {
    if (!timestamp || !signature || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return undefined;
    for (const app of this.all()) {
      const want = Buffer.from(`v0=${createHmac('sha256', app.signingSecret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`);
      const got = Buffer.from(signature);
      if (want.length === got.length && timingSafeEqual(want, got)) return app;
    }
    return undefined;
  }

  /** One Events API delivery. Slack wants an answer within three seconds, so the caller does not wait for this. */
  async receive(app: App, body: Json): Promise<void> {
    if (body.type !== 'event_callback' || !body.event) return;
    if (body.event_id) {
      if (this.seen.has(body.event_id)) return;
      this.seen.add(body.event_id);
      if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value!);
    }
    const ev = body.event as Json;
    const me = await this.identify(app);
    if (ev.type === 'app_home_opened') return this.publishHome(app, ev.user);
    // The app's own posts never start or continue work.
    if (ev.user === me.botUserId || (ev.bot_id && ev.bot_id === me.botId)) return;

    if (ev.type === 'message') {
      if (ev.subtype && ev.subtype !== 'file_share' && ev.subtype !== 'thread_broadcast') return; // edits, deletions, joins
      const kind = ev.channel_type ?? (await this.channel(app, ev.channel)).kind;
      const existing = ev.thread_ts ? await this.taskFor(app, ev.channel, ev.thread_ts) : kind === 'im' ? await this.taskFor(app, ev.channel) : undefined;
      if (existing) {
        // A reply where a task already lives continues it, and settles what it was waiting for.
        const who = await this.user(app, ev.user);
        await this.react(app, ev.channel, ev.ts);
        await this.e.replyToTask(existing.id, this.clean(ev.text ?? '', me.botUserId), { author: who?.real ?? who?.name ?? 'someone', gates: 'all', sender: `slack:${who?.name ?? ev.user}` });
        return;
      }
      const events = kind === 'im' ? ['message_dm', 'message_im'] : kind === 'mpim' ? ['message_dm', 'message_mpim'] : ['message_posted'];
      for (const event of events) await this.dispatch(app, event, ev, ev.channel, ev.thread_ts ?? ev.ts, ev.user);
    } else if (ev.type === 'app_mention') {
      // In a thread that already has a task, the `message` event of the same post continues it.
      if (ev.thread_ts && (await this.taskFor(app, ev.channel, ev.thread_ts))) return;
      await this.dispatch(app, 'app_mention', ev, ev.channel, ev.thread_ts ?? ev.ts, ev.user);
    } else if (ev.type === 'reaction_added' && ev.item?.type === 'message') {
      const item = await this.call(app, 'conversations.history', { channel: ev.item.channel, latest: ev.item.ts, oldest: ev.item.ts, inclusive: true, limit: 1 }).then((r) => r.messages?.[0] as Json | undefined, () => undefined);
      await this.dispatch(app, 'reaction_added', { ...ev, text: item?.text ?? '', ts: ev.item.ts }, ev.item.channel, item?.thread_ts ?? ev.item.ts, ev.user, {
        emojis: String(ev.reaction ?? '').replace(/:/g, '').replace(/::?skin-tone-\d$/, ''), item_user_ids: await this.aliases(app, ev.item_user),
      });
    } else if (ev.type === 'member_joined_channel') {
      await this.dispatch(app, 'member_joined_channel', { ...ev, text: '' }, ev.channel, undefined, ev.user);
    }
  }

  private clean(text: string, botUserId: string): string {
    return text.replace(new RegExp(`<@${botUserId}>`, 'g'), '').replace(/[ \t]+/g, ' ').trim();
  }
  /** A user's ID plus the names a definition may use for them (`users: [alex@example.com]`). */
  private async aliases(app: App, userId: string | undefined): Promise<string[]> {
    const u = await this.user(app, userId);
    return u ? [u.id, u.name, u.email].filter((x): x is string => !!x) : [];
  }
  private async react(app: App, channel: string, ts: string) {
    await this.call(app, 'reactions.add', { channel, timestamp: ts, name: 'eyes' }).catch(() => undefined);
  }
  private async taskFor(app: App, channel: string, threadTs?: string): Promise<Task | undefined> {
    const me = await this.identify(app);
    const prefix = `slack:${me.teamId}:${channel}:`;
    const tasks = (await this.e.store.tasks.list({ factoryUid: app.factoryUid }, { desc: true })).filter((t) => !t.deletedAt && !TERMINAL_STAGES.includes(t.stage) && t.ticketRef?.startsWith(prefix));
    // A direct message without a thread continues the latest task of that conversation.
    return threadTs ? tasks.find((t) => t.ticketRef === `${prefix}${threadTs}`) : tasks[0];
  }

  /** Offers a Slack event to the factory's automations; the thread history rides along as context. */
  private async dispatch(app: App, event: string, ev: Json, channel: string, threadTs: string | undefined, userId: string | undefined, extra: Record<string, unknown> = {}) {
    const me = await this.identify(app);
    const ch = await this.channel(app, channel);
    const who = await this.user(app, userId);
    const text = this.clean(ev.text ?? '', me.botUserId);
    let history: { user: string; text: string }[] = [];
    if (threadTs && ev.thread_ts) history = await this.call(app, 'conversations.replies', { channel, ts: threadTs, limit: 50 }).then((r) => this.render(app, r.messages ?? []), () => []);
    const permalink = ev.ts ? await this.call(app, 'chat.getPermalink', { channel, message_ts: ev.ts }).then((r) => r.permalink as string, () => undefined) : undefined;
    const where = ch.kind === 'im' ? 'a direct message' : ch.name ? `#${ch.name}` : channel;
    const fe: FactoryEvent = {
      provider: 'slack', event, summary: `${who?.real ?? who?.name ?? userId ?? 'Someone'} in ${where}: ${text.slice(0, 500) || `(${event.replace(/_/g, ' ')})`}`,
      attrs: {
        // IDs first; names too, so `channels: [engineering]` and `users: [alex@example.com]` match.
        channel_ids: [channel, ch.name, ch.name && `#${ch.name}`].filter(Boolean), user_ids: await this.aliases(app, userId), text, ...extra,
      },
      ref: threadTs ? `slack:${me.teamId}:${channel}:${threadTs}` : undefined, url: permalink, actor: who?.real ?? who?.name,
      payload: { channel, channel_name: ch.name, thread_ts: threadTs, ts: ev.ts, user: who ? { id: who.id, name: who.name, real_name: who.real } : userId, text, thread: history.length > 1 ? history : undefined, ...(event === 'reaction_added' ? { reaction: ev.reaction } : {}) },
    };
    const fires = await this.e.handleEvent(app.factoryUid, fe);
    if (fires.some((f) => f.taskId) && ev.ts) await this.react(app, channel, ev.ts);
  }

  /** The app's Home tab: the factory's tasks by stage, each linking back to its thread and run. */
  private async publishHome(app: App, userId: string) {
    const f = this.e.factory(app.factoryUid);
    const tasks = (await this.e.store.tasks.list({ factoryUid: app.factoryUid }, { desc: true, limit: 200 })).filter((t) => !t.deletedAt && t.source.kind !== 'benchmark');
    const blocks: Json[] = [{ type: 'header', text: { type: 'plain_text', text: f.definition?.factory.name ?? 'Factory' } }];
    for (const stage of STAGES) {
      const mine = tasks.filter((t) => t.stage === stage).slice(0, 10);
      if (!mine.length) continue;
      blocks.push({ type: 'divider' }, { type: 'section', text: { type: 'mrkdwn', text: `*${STAGE_LABEL[stage]}* · ${tasks.filter((t) => t.stage === stage).length}` } });
      for (const t of mine)
        blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `<${this.e.cfg.publicUrl}/tasks/${t.id}|${t.title.replace(/[<>|]/g, ' ').slice(0, 120)}>${t.ticketUrl ? ` · <${t.ticketUrl}|thread>` : ''}` }] });
    }
    if (blocks.length === 1) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: 'No work yet. Mention me in a channel or send me a message to start some.' } });
    await this.call(app, 'views.publish', { user_id: userId, view: { type: 'home', blocks: blocks.slice(0, 100) } }).catch(() => undefined);
  }

  // ================================================================ setup

  /** A manifest to create the factory's Slack app from (api.slack.com/apps → Create New App → From a manifest). */
  manifest(f: LoadedFactory) {
    const name = (f.definition?.factory.alias ?? f.definition?.factory.name ?? 'Factory').slice(0, 35);
    return {
      display_information: { name, description: (f.definition?.factory.description ?? 'A software factory: mention it to start work.').slice(0, 140) },
      features: { bot_user: { display_name: name, always_online: true }, app_home: { home_tab_enabled: true, messages_tab_enabled: true, messages_tab_read_only_enabled: false } },
      oauth_config: { scopes: { bot: SLACK_BOT_SCOPES } },
      settings: { event_subscriptions: { request_url: `${this.e.cfg.publicUrl}/api/v1/integrations/slack/events`, bot_events: SLACK_BOT_EVENTS }, org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
    };
  }

  async statusOf(f: LoadedFactory) {
    const app = this.app(f.uid);
    const identity = app ? await this.identify(app).catch(() => undefined) : undefined;
    return {
      connected: !!app, team: identity?.team ?? null, bot_user_id: identity?.botUserId ?? null, workspace_url: identity?.url ?? null,
      error: app && !identity ? 'Slack rejected the stored bot token' : null,
      events_url: `${this.e.cfg.publicUrl}/api/v1/integrations/slack/events`, manifest: this.manifest(f),
    };
  }
}
