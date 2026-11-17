/**
 * Microsoft Teams: a mention of the bot in a channel starts work, the factory answers in the
 * same thread, and replies in that thread continue the task.
 *
 * In Warp, "Warp" is a Teams app Microsoft admins upload from a package Warp generates, and a
 * workspace admin connects installed teams to factories. Here the operator registers their own
 * bot (an Azure Bot resource with a Microsoft Entra app ID and secret, the Teams channel
 * enabled, and this server's `/api/v1/integrations/teams/messages` as its messaging endpoint)
 * and adds it to their teams. A channel belongs to the factories whose definition declares
 * `integrations: [{type: microsoft-teams}]` and whose automations name it, as Warp's do.
 *
 * Triggers and filters are Warp's: `app_mention` and `message_posted`, with `team_ids` (the
 * team's Microsoft Graph id), `channel_ids`, `keywords` and `user_ids`. Standard and shared
 * channels only; no direct messages. Microsoft accounts are not linked to users, so everyone
 * who can post in a connected channel can start work.
 */
import { createPublicKey, verify as verifySignature } from 'node:crypto';
import type { FactoryEvent } from '../core/automations.js';
import type { Engine } from '../core/engine.js';
import { TERMINAL_STAGES, type Task, type ThreadMessage } from '../core/types.js';

type Json = Record<string, any>;

export interface TeamsConfig {
  /** The bot's Microsoft Entra application (client) ID. */
  appId?: string;
  appPassword?: string;
  /** The directory the bot's app is registered in, for a single-tenant bot. */
  tenantId?: string;
  /** Where the keys that sign incoming activities are published. */
  openIdMetadataUrl: string;
  /** Where the bot gets its own token. */
  loginUrl: string;
}

const b64 = (s: string) => Buffer.from(s, 'base64url');
/** What a person wrote, without the bot's `<at>` mention and other markup. */
const plain = (html: string) => html.replace(/<at>[^<]*<\/at>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

export class TeamsIntegration {
  private keys?: { at: number; jwks: Json[]; issuer?: string };
  private token?: { value: string; expires: number };
  private seen = new Set<string>();
  constructor(private e: Engine) {}

  private get cfg() { return this.e.cfg.teams; }
  get configured() { return !!(this.cfg.appId && this.cfg.appPassword); }
  /** Does this factory use Teams? Its definition says so, and the server has a bot. */
  connected(factoryUid: string): boolean {
    return this.configured && !!this.e._peek(factoryUid)?.definition?.factory.integrations?.some((i) => i.type === 'microsoft-teams');
  }
  status() {
    return { teams: { configured: this.configured, app_id: this.cfg.appId ?? null, messaging_endpoint: `${this.e.cfg.publicUrl}/api/v1/integrations/teams/messages` } };
  }

  /**
   * Checks the bearer token of an incoming activity: signed by one of the Bot Framework's
   * published keys, issued for this bot, and not expired.
   */
  async verify(authorization: string | undefined): Promise<boolean> {
    const token = /^Bearer (.+)$/i.exec(authorization ?? '')?.[1];
    if (!token || !this.cfg.appId) return false;
    const [h, p, sig] = token.split('.');
    if (!h || !p || !sig) return false;
    try {
      const header = JSON.parse(b64(h).toString()) as Json;
      const claims = JSON.parse(b64(p).toString()) as Json;
      if (header.alg !== 'RS256' || claims.aud !== this.cfg.appId || !(claims.exp > Date.now() / 1000 - 300)) return false;
      if (!this.keys || Date.now() - this.keys.at > 3_600_000 || !this.keys.jwks.some((k) => k.kid === header.kid)) {
        const meta = (await (await fetch(this.cfg.openIdMetadataUrl)).json()) as Json;
        this.keys = { at: Date.now(), jwks: ((await (await fetch(meta.jwks_uri)).json()) as Json).keys ?? [], issuer: meta.issuer };
      }
      if (this.keys.issuer && claims.iss !== this.keys.issuer) return false;
      const jwk = this.keys.jwks.find((k) => k.kid === header.kid);
      return !!jwk && verifySignature('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk as never, format: 'jwk' }), b64(sig));
    } catch {
      return false;
    }
  }

  private async botToken(): Promise<string> {
    if (this.token && this.token.expires > Date.now() + 60_000) return this.token.value;
    const res = await fetch(`${this.cfg.loginUrl}/${this.cfg.tenantId ?? 'botframework.com'}/oauth2/v2.0/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.cfg.appId!, client_secret: this.cfg.appPassword!, scope: 'https://api.botframework.com/.default' }),
    });
    if (!res.ok) throw new Error(`Microsoft sign-in answered ${res.status}`);
    const t = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: t.access_token, expires: Date.now() + t.expires_in * 1000 };
    return t.access_token;
  }
  /** Posts in a channel thread (a conversation id that ends in `;messageid=<root>`). */
  private async post(serviceUrl: string, conversation: string, text: string): Promise<void> {
    const res = await fetch(`${serviceUrl.replace(/\/$/, '')}/v3/conversations/${encodeURIComponent(conversation)}/activities`, {
      method: 'POST', headers: { authorization: `Bearer ${await this.botToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'message', textFormat: 'markdown', text }),
    });
    if (!res.ok) throw new Error(`Teams answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }

  /** Posts the foreman's replies in the thread the task started in. */
  async mirror(task: Task, m: ThreadMessage): Promise<void> {
    const at = /^teams:(.+)$/.exec(task.ticketRef ?? '');
    if (!at || !this.connected(task.factoryUid) || m.role !== 'agent' || m.kind === 'event' || !m.text.trim()) return;
    const serviceUrl = await this.e.store.getKv(`teams:service:${at[1]}`);
    if (!serviceUrl) return;
    try {
      await this.post(serviceUrl, at[1], `${m.text.trim()}\n\n[View in factory](${this.e.cfg.publicUrl}/runs/${m.runId ?? task.rootRunId})`);
    } catch (err) {
      if (m.runId) await this.e.appendEvents(m.runId, [{ type: 'system', text: `Teams: could not post in the thread: ${(err as Error).message}` }]).catch(() => undefined);
    }
  }

  /** One activity from the Bot Framework. */
  async receive(a: Json): Promise<{ fires: number }> {
    if (a.type !== 'message' || a.conversation?.conversationType !== 'channel' || !a.channelData?.channel?.id) return { fires: 0 };
    if (a.id && this.seen.has(a.id)) return { fires: 0 };
    if (a.id) this.seen.add(a.id);
    if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value!);
    const botId: string | undefined = a.recipient?.id;
    // The bot's own messages never start work.
    if (a.from?.id && a.from.id === botId) return { fires: 0 };

    const channel: string = a.channelData.channel.id;
    const team: string | undefined = a.channelData.team?.aadGroupId ?? a.channelData.team?.id;
    // A channel conversation id is `<channel>;messageid=<root message>`; a root message is its own thread.
    const root = /;messageid=(.+)$/.exec(a.conversation.id)?.[1] ?? a.id;
    const thread = `${channel};messageid=${root}`;
    const ref = `teams:${thread}`;
    const mentioned = (a.entities ?? []).some((x: Json) => x.type === 'mention' && x.mentioned?.id === botId);
    const text = plain(a.text ?? '');
    const who: string = a.from?.name ?? 'Someone';
    if (a.serviceUrl) await this.e.store.setKv(`teams:service:${thread}`, a.serviceUrl);

    let fires = 0;
    for (const f of this.e.listFactories()) {
      if (!this.connected(f.uid)) continue;
      const auto = f.definition!.factory.integrations!.find((i) => i.type === 'microsoft-teams')?.['microsoft-teams']?.autoRespondToThreadReplies !== false;
      // A reply in a thread the factory is working in continues that work, without another mention unless the factory asks for one.
      const task = (await this.e.store.tasks.list({ factoryUid: f.uid, ticketRef: ref }, { desc: true })).find((t) => !t.deletedAt && !TERMINAL_STAGES.includes(t.stage));
      if (task && root !== a.id) {
        if (auto || mentioned) await this.e.replyToTask(task.id, text, { author: who, gates: 'all', sender: 'teams' });
        continue;
      }
      const ev = (event: string): FactoryEvent => ({
        provider: 'teams', event, ref, actor: who, summary: `${who} in Microsoft Teams: ${text.slice(0, 500)}`,
        attrs: { team_ids: [team, a.channelData.team?.id].filter(Boolean), channel_ids: channel, user_ids: [a.from?.aadObjectId, a.from?.id, a.from?.name].filter(Boolean), text },
        payload: { team, channel, thread, from: { id: a.from?.aadObjectId ?? a.from?.id, name: a.from?.name }, text },
      });
      if (mentioned) fires += (await this.e.handleEvent(f.uid, ev('app_mention'))).length;
      fires += (await this.e.handleEvent(f.uid, ev('message_posted'))).length;
    }
    return { fires };
  }
}
