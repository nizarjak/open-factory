/**
 * HTTP surface of the control plane.
 *
 *   /api/v1/…           Warp's Platform API (routes/platform.ts, measure.ts, metrics.ts)
 *   /api/v1/app/…       this project's dashboard API (routes/app.ts)
 *   /api/v1/webhooks/…  custom webhooks; /api/v1/integrations/… provider webhooks
 *   /api/v1/mcp         MCP endpoint for agents and outside coding agents
 *   /api/v1/worker/…    worker protocol
 *   everything else     the built web UI
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { ApiError, type Engine } from '../core/engine.js';
import type { Principal } from '../core/types.js';
import { verifyGithubSignature } from '../core/webhooks.js';
import { appManifest } from '../integrations/github-client.js';
import { Access, principalOf, requirement } from './access.js';
import { standaloneRoutes } from './routes/standalone.js';
import { newId, now } from '../core/store.js';
import { problemBody } from './http.js';
import { handleMcp } from './mcp.js';
import { appRoutes } from './routes/app.js';
import { measureRoutes } from './routes/measure.js';
import { metricsRoutes } from './routes/metrics.js';
import { platformRoutes } from './routes/platform.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json', '.txt': 'text/plain',
};

export function createApp(engine: Engine, opts: { version: string; webDir?: string }) {
  const { cfg } = engine;
  const app = new Hono();
  const api = new Hono();
  // A browser can't add a header to a link it follows, so the artifact download redirect also takes the
  // key from the `wf_key` cookie the web UI sets. Only there: it hands out a short-lived signed URL and
  // changes nothing, so a cookie riding along on a cross-site request can't do harm. (Not in Warp.)
  const DOWNLOAD = /^\/api\/v1\/agent\/artifacts\/[^/]+\/download$/;
  const bearer = (c: Context) => /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? c.req.query('token')
    ?? (c.req.method === 'GET' && DOWNLOAD.test(c.req.path) ? getCookie(c, 'wf_key') : undefined);
  const problem = (c: Context, err: ApiError) =>
    c.body(JSON.stringify(problemBody(err, c.req.path)), err.status as 400, { 'content-type': 'application/problem+json' });

  app.onError((err, c) => {
    if (err instanceof ApiError) return problem(c, err);
    console.error(err);
    return problem(c, new ApiError(500, 'internal_error', (err as Error).message));
  });

  // Endpoints with their own authentication are exempt from the API key.
  const OPEN = [/^\/api\/v1\/health$/, /^\/api\/v1\/webhooks\//, /^\/api\/v1\/integrations\//, /^\/api\/v1\/mcp(\/factory)?$/, /^\/api\/v1\/worker\//, /^\/api\/v1\/factory-files\//,
    // Evidence: uploads authenticate with the run's token, downloads with a signed URL.
    /^\/api\/v1\/agent\/runs\/[^/]+\/artifacts$/, /^\/api\/v1\/agent\/artifacts\/[^/]+\/content$/];
  const access = new Access(engine);
  api.use('*', async (c, next) => {
    if (OPEN.some((re) => re.test(c.req.path))) return next();
    const who = await access.authenticate(bearer(c));
    if (!who) throw new ApiError(401, 'authentication_required', 'a valid API key is required');
    c.set('principal' as never, who as never);
    const mutating = c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.method !== 'OPTIONS';
    let refused: number | undefined;
    try {
      const need = requirement(c.req.method, c.req.path.replace(/^\/api\/v1/, ''));
      if (need) await access.require(who, need.factory === '*' ? '*' : engine.factory(decodeURIComponent(need.factory)).uid, need.level, need.what);
      await next();
    } catch (e) {
      refused = e instanceof ApiError ? e.status : 500;
      throw e;
    } finally {
      // The audit trail: who changed what, and whether it was accepted. Bodies are not recorded.
      if (mutating) {
        const path = c.req.path.replace(/^\/api\/v1/, '');
        let factoryUid: string | undefined;
        try {
          const named = /^\/(?:app\/)?factory\/([^/]+)/.exec(path)?.[1];
          factoryUid = named ? engine.factory(decodeURIComponent(named)).uid : undefined;
        } catch { /* not a factory this server has */ }
        await engine.store.audit.insert({ id: newId('aud'), ts: now(), actorUid: who.uid, actorName: who.displayName, actorType: who.type, method: c.req.method, path, status: refused ?? c.res.status, factoryUid }).catch(() => undefined);
      }
    }
  });
  // The caller of a request; the owner on routes that authenticate in their own way.
  const principal = (c: Context): Principal => principalOf(c) ?? engine.owner;

  api.get('/health', (c) => c.json({ ok: true }));
  const ctx = { engine, version: opts.version, principal, access };
  platformRoutes(api, ctx);
  measureRoutes(api, ctx);
  metricsRoutes(api, ctx);
  standaloneRoutes(api, ctx);
  appRoutes(api, ctx);

  // ---------------------------------------------------------------- inbound events
  const lowerHeaders = (h: Headers) => Object.fromEntries([...h.entries()].map(([k, v]) => [k.toLowerCase(), v]));
  const receive = async (c: Context) => {
    const res = await engine.receiveWebhook(engine.factory(c.req.param('uid')!).uid, c.req.param('name')!, { headers: lowerHeaders(c.req.raw.headers), rawBody: await c.req.text(), urlToken: c.req.param('token') });
    if (res.error) return problem(c, new ApiError(res.status, res.status === 401 ? 'authentication_required' : res.status === 404 ? 'resource_not_found' : res.status === 503 ? 'integration_not_configured' : 'invalid_request', res.error));
    return c.json({ status: res.delivery!.status, delivery_id: res.delivery!.id, started_runs: res.delivery!.startedRuns }, res.status as 200);
  };
  api.post('/webhooks/:uid/:name', receive);
  api.post('/webhooks/:uid/:name/:token', receive);

  api.post('/integrations/github/webhook', async (c) => {
    const raw = await c.req.text();
    if (cfg.github.webhookSecret) {
      if (!verifyGithubSignature(cfg.github.webhookSecret, raw, c.req.header('x-hub-signature-256'))) throw new ApiError(401, 'authentication_required', 'invalid GitHub signature');
    } else if (cfg.mode === 'cloud') {
      throw new ApiError(503, 'integration_not_configured', 'set WF_GITHUB_WEBHOOK_SECRET to accept GitHub events');
    }
    let payload: Record<string, unknown>;
    try {
      // GitHub can deliver as JSON or as a form with a `payload` field.
      payload = JSON.parse(raw.startsWith('payload=') ? decodeURIComponent(raw.slice('payload='.length).replace(/\+/g, ' ')) : raw);
    } catch {
      throw new ApiError(400, 'invalid_request', 'the delivery is not valid JSON');
    }
    const res = await engine.github.receive(c.req.header('x-github-event') ?? '', payload, c.req.header('x-github-delivery'));
    return c.json(res);
  });

  // Linear and Jira webhooks, each verified with the secret the webhook was registered with.
  api.post('/integrations/linear/webhook', async (c) => {
    const raw = await c.req.text();
    if (!engine.trackers.verifyLinear(raw, c.req.header('linear-signature'))) throw new ApiError(401, 'authentication_required', cfg.linear.webhookSecret ? 'invalid Linear signature' : 'set linear.webhookSecret to accept Linear webhooks');
    return c.json(await engine.trackers.receiveLinear(JSON.parse(raw)));
  });
  api.post('/integrations/jira/webhook', async (c) => {
    const raw = await c.req.text();
    if (!engine.trackers.verifyJira(raw, c.req.header('x-hub-signature'), c.req.query('token'))) throw new ApiError(401, 'authentication_required', cfg.jira.webhookSecret ? 'invalid Jira signature or token' : 'set jira.webhookSecret to accept Jira webhooks');
    return c.json(await engine.trackers.receiveJira(JSON.parse(raw)));
  });

  // GitLab and Azure DevOps. GitLab sends the webhook's secret in a header; an Azure DevOps service hook authenticates with basic auth.
  api.post('/integrations/gitlab/webhook', async (c) => {
    if (!engine.forges.verifyGitlab(c.req.header('x-gitlab-token'))) throw new ApiError(401, 'authentication_required', cfg.gitlab.webhookSecret ? 'invalid GitLab webhook token' : 'set gitlab.webhookSecret to accept GitLab webhooks');
    return c.json(await engine.forges.receiveGitlab(await c.req.json()));
  });
  api.post('/integrations/azure-devops/webhook', async (c) => {
    if (!engine.forges.verifyAzure(c.req.header('authorization'), c.req.query('token'))) throw new ApiError(401, 'authentication_required', cfg.azureDevops.webhookSecret ? 'invalid Azure DevOps service hook credentials' : 'set azureDevops.webhookSecret to accept Azure DevOps service hooks');
    return c.json(await engine.forges.receiveAzure(await c.req.json()));
  });

  // Microsoft Teams: activities from the Bot Framework, each carrying a token signed for this bot.
  api.post('/integrations/teams/messages', async (c) => {
    if (!(await engine.teams.verify(c.req.header('authorization')))) throw new ApiError(401, 'authentication_required', cfg.teams.appId ? 'the activity is not signed for this bot' : 'set teams.appId and teams.appPassword to accept Teams activities');
    return c.json(await engine.teams.receive(await c.req.json()));
  });

  // Slack's Events API. The signing secret that verifies a delivery also tells which factory's app it is for.
  api.post('/integrations/slack/events', async (c) => {
    const raw = await c.req.text();
    const slackApp = engine.slack.verify(raw, c.req.header('x-slack-request-timestamp'), c.req.header('x-slack-signature'));
    if (!slackApp) throw new ApiError(401, 'authentication_required', 'invalid Slack signature');
    const body = JSON.parse(raw);
    if (body.type === 'url_verification') return c.json({ challenge: body.challenge });
    // Slack retries unless it is answered within three seconds, so the work happens after the reply.
    void engine.slack.receive(slackApp, body).catch((e) => console.error(`[slack] ${(e as Error).message}`));
    return c.json({ ok: true });
  });

  // Creating the GitHub App from a manifest: a page that posts the manifest to GitHub, and the callback GitHub returns to.
  // `state` ties the callback to a request this server started, so a stray link cannot swap the app.
  const pendingApps = new Set<string>();
  api.get('/integrations/github/app/new', (c) => {
    const state = randomBytes(16).toString('hex');
    pendingApps.add(state);
    const org = c.req.query('organization');
    const name = (c.req.query('name') ?? 'factory').slice(0, 34);
    const manifest = appManifest({ name, publicUrl: cfg.publicUrl, webhookUrl: engine.github.webhookUrl, callback: `${cfg.publicUrl}/api/v1/integrations/github/app/callback` });
    const action = `${cfg.github.webUrl}/${org ? `organizations/${encodeURIComponent(org)}/` : ''}settings/apps/new?state=${state}`;
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    return c.html(`<!doctype html><meta charset="utf-8"><title>Create the GitHub App</title>
<body style="font: 15px system-ui; max-width: 40rem; margin: 4rem auto; padding: 0 1rem">
<h1 style="font-size: 1.2rem">Create the factory's GitHub App</h1>
<p>GitHub will show the app's name and permissions and ask you to confirm. Events will be delivered to <code>${esc(engine.github.webhookUrl)}</code>${/127\.0\.0\.1|localhost/.test(engine.github.webhookUrl) ? ', which GitHub cannot reach: set <code>github.webhookUrl</code> to a tunnel first if you want events' : ''}.</p>
<form action="${esc(action)}" method="post"><input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}"><button style="font: inherit; padding: .5rem 1rem">Continue on GitHub</button></form></body>`);
  });
  api.get('/integrations/github/app/callback', async (c) => {
    const state = c.req.query('state') ?? '';
    if (!pendingApps.delete(state)) throw new ApiError(400, 'invalid_request', 'this link was not started from this server, or was already used');
    const { slug, installUrl } = await engine.github.connect(c.req.query('code') ?? '');
    return c.html(`<!doctype html><meta charset="utf-8"><title>GitHub App created</title>
<body style="font: 15px system-ui; max-width: 40rem; margin: 4rem auto; padding: 0 1rem">
<h1 style="font-size: 1.2rem">The app <code>${slug}</code> was created</h1>
<p>Its credentials are stored in this server's database. One step is left: <a href="${installUrl}">install it on the repositories</a> your factories work in.</p>
<p><a href="${cfg.publicUrl}/settings">Back to the factory</a></p></body>`);
  });

  // `/mcp/factory` is the path of Warp's Factory MCP; `/mcp` is where runs reach their factory tools.
  for (const route of ['/mcp', '/mcp/factory']) {
    api.post(route, async (c) => {
      const token = bearer(c);
      const res = await handleMcp(engine, token, await c.req.json().catch(() => undefined), opts.version, !!(await access.authenticate(token)));
      return res.json === undefined ? c.body(null, res.status as 202) : c.json(res.json as object, res.status as 200);
    });
    api.on(['GET', 'DELETE'], route, (c) => c.body(null, 405));
  }

  // ---------------------------------------------------------------- worker protocol
  const worker = new Hono();
  worker.use('*', async (c, next) => {
    if (cfg.workerToken && bearer(c) !== cfg.workerToken) throw new ApiError(401, 'authentication_required', 'a valid worker token is required');
    await next();
  });
  worker.post('/claim', async (c) => {
    const b = (await c.req.json()) as { workerId?: string; host?: string; os?: string };
    return c.json({ job: await engine.claim(b.workerId ?? 'remote', { host: b.host, os: b.os }) });
  });
  worker.post('/runs/:id/events', async (c) => c.json(await engine.appendEvents(c.req.param('id'), (await c.req.json()).events ?? [])));
  worker.post('/runs/:id/finish', async (c) => {
    await engine.finishTurn(c.req.param('id'), await c.req.json());
    return c.json({ ok: true });
  });
  worker.post('/scores/:id/finish', async (c) => {
    await engine.finishJudge(c.req.param('id'), await c.req.json());
    return c.json({ ok: true });
  });
  api.route('/worker', worker);
  api.all('*', () => {
    throw new ApiError(404, 'resource_not_found', 'no such endpoint');
  });

  app.route('/api/v1', api);

  // ---------------------------------------------------------------- web UI (static build with SPA fallback)
  const webDir = opts.webDir;
  app.get('*', (c) => {
    if (!webDir || !fs.existsSync(path.join(webDir, 'index.html')))
      return c.text('The web UI is not built. Run `npm run build -w web`, or use `npm run dev` and open http://localhost:5173.', 404);
    const rel = decodeURIComponent(c.req.path).replace(/^\/+/, '');
    const file = path.resolve(webDir, rel);
    const target = rel && file.startsWith(webDir + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(webDir, 'index.html');
    const immutable = /\/assets\//.test(target);
    return c.body(fs.readFileSync(target), 200, {
      'content-type': MIME[path.extname(target)] ?? 'application/octet-stream',
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
  });

  return app;
}
