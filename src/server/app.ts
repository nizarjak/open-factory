/** HTTP surface of the control plane: REST API, live events, webhooks, MCP, worker protocol and the web UI. */
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { normalizeGithub } from '../core/automations.js';
import { ApiError, type Engine, KNOWN_HARNESSES, publicRun } from '../core/engine.js';
import { publicScore } from '../core/improve.js';
import { computeMetrics } from '../core/metrics.js';
import type { CreateRunRequest, CreateRunResponse, LiveEvent, RunDetail, ServerInfo, WorkItemDetail } from '../core/types.js';
import { verifyGithubSignature } from '../core/webhooks.js';
import { git, workspaceDir } from '../worker/workspace.js';
import { handleMcp } from './mcp.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json', '.txt': 'text/plain',
};

export function createApp(engine: Engine, opts: { version: string; webDir?: string }) {
  const { cfg, store } = engine;
  const app = new Hono();
  const api = new Hono();
  const bearer = (c: { req: { header(n: string): string | undefined; query(n: string): string | undefined } }) =>
    /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? c.req.query('token');
  const need = <T>(v: T | undefined, what: string): T => {
    if (v === undefined) throw new ApiError(404, 'resource_not_found', `${what} not found`);
    return v;
  };

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      const body: Record<string, unknown> = { error: { code: err.code, message: err.message } };
      if (err.code === 'invalid_definition' && err.details) body.diagnostics = err.details;
      return c.json(body, err.status as 400);
    }
    if (err instanceof SyntaxError) return c.json({ error: { code: 'invalid_request', message: 'request body is not valid JSON' } }, 400);
    console.error(err);
    return c.json({ error: { code: 'internal_error', message: (err as Error).message } }, 500);
  });

  // Endpoints with their own authentication are exempt from the API key.
  const OPEN = [/^\/api\/v1\/health$/, /^\/api\/v1\/webhooks\//, /^\/api\/v1\/integrations\//, /^\/api\/v1\/mcp$/, /^\/api\/v1\/worker\//];
  api.use('*', async (c, next) => {
    if (cfg.apiKey && !OPEN.some((re) => re.test(c.req.path)) && bearer(c) !== cfg.apiKey)
      throw new ApiError(401, 'authentication_required', 'a valid API key is required');
    await next();
  });

  api.get('/health', (c) => c.json({ ok: true }));
  api.get('/info', (c) => {
    const info: ServerInfo = {
      version: opts.version, mode: cfg.mode, harnesses: KNOWN_HARNESSES, efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      models: [
        { id: 'auto', label: `Server default (${cfg.harness.defaultModel})` },
        { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' }, { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
        { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' }, { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
      ], defaultHarness: cfg.harness.force ?? cfg.harness.default, authRequired: !!cfg.apiKey,
      workers: [...engine.workers].map(([id, w]) => ({ id, ...w })),
    };
    return c.json(info);
  });

  // ---------------------------------------------------------------- factories
  api.get('/factory', (c) => c.json({ factories: engine.listFactories(c.req.query('search')).map((f) => engine.factoryView(f)) }));
  api.get('/factory/:uid', (c) => c.json(engine.factoryView(engine.factory(c.req.param('uid')))));
  api.post('/factory/:uid/reload', (c) => c.json(engine.factoryView(engine.loadFactory(engine.factory(c.req.param('uid')).path))));
  api.get('/factory/:uid/files', (c) => c.json({ files: engine.listFiles(c.req.param('uid')) }));
  api.put('/factory/:uid/files', async (c) => {
    const body = await c.req.json();
    return c.json(engine.factoryView(engine.saveFiles(c.req.param('uid'), body.files ?? [], body.deleted ?? [])));
  });
  api.post('/factory/:uid/runs', async (c) => {
    const body = (await c.req.json()) as CreateRunRequest;
    const { run, workItem } = await engine.dispatch(c.req.param('uid'), {
      prompt: body.prompt, title: body.title, ticketRef: body.ticket_ref, ticketUrl: body.ticket_url, agent: body.agent,
      source: { kind: c.req.header('x-wf-source') === 'chat' ? 'chat' : 'api' },
    });
    const res: CreateRunResponse = { run_id: run.id, work_item_id: workItem.id, state: run.state, run_url: `${cfg.publicUrl}/runs/${run.id}` };
    return c.json(res, 201);
  });
  api.get('/factory/:uid/metrics', async (c) => {
    engine.factory(c.req.param('uid'));
    return c.json(await computeMetrics(store, c.req.param('uid'), Math.min(365, Math.max(1, Number(c.req.query('days') ?? 30) || 30))));
  });
  api.post('/factory/:uid/events', async (c) => {
    const b = await c.req.json();
    if (!b.provider || !b.event) throw new ApiError(400, 'invalid_request', '`provider` and `event` are required');
    engine.def(c.req.param('uid'));
    const fires = await engine.handleEvent(c.req.param('uid'), {
      provider: b.provider, event: b.event, attrs: b.attrs ?? {}, payload: b.payload, ref: b.ref, url: b.url, actor: b.actor,
      summary: b.summary ?? `Test event ${b.provider} · ${b.event}`,
    });
    return c.json({ fires });
  });
  api.post('/factory/:uid/automations/:name/run', async (c) => {
    const uid = c.req.param('uid');
    const au = need(engine.def(uid).automations.find((a) => a.name === c.req.param('name')), 'automation');
    const fire = await engine.lock(() => engine._fireAutomation(uid, au, { provider: 'manual', event: 'run_now', attrs: {}, summary: `Automation "${au.name}" started manually` }));
    return c.json({ fire });
  });
  api.get('/factory/:uid/automation-fires', async (c) => c.json({ fires: await store.fires.list({ factoryUid: c.req.param('uid') }, { desc: true, limit: 100 }) }));
  api.get('/factory/:uid/webhook-deliveries', async (c) =>
    c.json({ deliveries: await store.deliveries.list({ factoryUid: c.req.param('uid'), webhook: c.req.query('webhook') || undefined }, { desc: true, limit: 100 }) }));
  api.get('/factory/:uid/scores', async (c) =>
    c.json({ scores: (await store.scores.list({ factoryUid: c.req.param('uid'), scorer: c.req.query('scorer') || undefined }, { desc: true, limit: 200 })).map(publicScore) }));

  // ---------------------------------------------------------------- measure and improve
  const imp = engine.improve;
  const view = (uid: string) => engine.factoryView(engine.factory(uid));
  api.post('/factory/:uid/scorers', async (c) => {
    imp.createScorer(c.req.param('uid'), await c.req.json());
    return c.json(view(c.req.param('uid')), 201);
  });
  api.patch('/factory/:uid/scorers/:name', async (c) => {
    imp.patchScorer(c.req.param('uid'), c.req.param('name'), await c.req.json());
    return c.json(view(c.req.param('uid')));
  });
  api.delete('/factory/:uid/scorers/:name', async (c) => {
    await imp.deleteScorer(c.req.param('uid'), c.req.param('name'));
    return c.json(view(c.req.param('uid')));
  });
  api.post('/factory/:uid/scorers/:name/dispatch', async (c) => {
    const runIds: string[] = (await c.req.json()).runIds ?? [];
    return c.json({ results: await imp.dispatch(c.req.param('uid'), runIds.map((runId) => ({ scorer: c.req.param('name'), runId }))) }, 202);
  });
  api.post('/factory/:uid/runs/:runId/scorer_dispatch', async (c) => {
    const scorers: string[] = (await c.req.json()).scorers ?? [];
    return c.json({ results: await imp.dispatch(c.req.param('uid'), scorers.map((scorer) => ({ scorer, runId: c.req.param('runId') }))) }, 202);
  });
  api.get('/factory/runs/:runId/scores', async (c) => {
    need(await store.runs.get(c.req.param('runId')), 'run');
    return c.json({ runId: c.req.param('runId'), scores: (await store.scores.list({ runId: c.req.param('runId') }, { desc: true })).map(publicScore) });
  });

  api.get('/factory/:uid/benchmarks', async (c) => c.json({ suites: await imp.suites(c.req.param('uid')) }));
  api.post('/factory/:uid/benchmarks', async (c) => c.json(imp.createSuite(c.req.param('uid'), await c.req.json()), 201));
  api.get('/factory/:uid/benchmarks/:suite', async (c) => c.json(need((await imp.suites(c.req.param('uid'))).find((s) => s.slug === c.req.param('suite')), 'benchmark suite')));
  api.patch('/factory/:uid/benchmarks/:suite', async (c) => c.json(imp.patchSuite(c.req.param('uid'), c.req.param('suite'), await c.req.json())));
  api.delete('/factory/:uid/benchmarks/:suite', (c) => {
    imp.deleteSuite(c.req.param('uid'), c.req.param('suite'));
    return c.body(null, 204);
  });
  api.post('/factory/:uid/benchmarks/:suite/tasks', async (c) => c.json(await imp.addTask(c.req.param('uid'), c.req.param('suite'), await c.req.json()), 201));
  api.patch('/factory/:uid/benchmarks/:suite/tasks/:task', async (c) => c.json(imp.patchTask(c.req.param('uid'), c.req.param('suite'), c.req.param('task'), await c.req.json())));
  api.delete('/factory/:uid/benchmarks/:suite/tasks/:task', (c) => c.json(imp.deleteTask(c.req.param('uid'), c.req.param('suite'), c.req.param('task'))));
  api.post('/factory/:uid/benchmarks/:suite/runs', async (c) => c.json(await imp.launch(c.req.param('uid'), c.req.param('suite'), await c.req.json()), 201));
  api.get('/factory/:uid/benchmarks/:suite/runs', async (c) => c.json({ runs: await imp.runs(c.req.param('uid'), c.req.param('suite')) }));
  api.get('/factory/:uid/benchmarks/:suite/runs/:run', async (c) => c.json(await imp.detail(c.req.param('uid'), c.req.param('run'))));
  api.get('/factory/:uid/benchmarks/:suite/runs/:run/results', async (c) => c.json((await imp.detail(c.req.param('uid'), c.req.param('run'))).results));
  api.get('/factory/:uid/benchmarks/:suite/runs/:run/trials', async (c) => c.json({ trials: (await imp.detail(c.req.param('uid'), c.req.param('run'))).trials }));
  api.post('/factory/:uid/benchmarks/:suite/runs/:run/cancel', async (c) => c.json(await imp.cancel(c.req.param('uid'), c.req.param('run'))));

  api.get('/factory/:uid/self-improvement', async (c) => c.json(await imp.status(c.req.param('uid'))));
  api.post('/factory/:uid/self-improvement/run', async (c) => c.json({ started: await imp.start(c.req.param('uid'), 'manual') }));

  // ---------------------------------------------------------------- home, work items
  api.get('/home', async (c) => c.json(await engine.home({ status: c.req.query('status') || undefined, factory: c.req.query('factory') || undefined, q: c.req.query('q') || undefined })));
  api.get('/work-items', async (c) =>
    c.json({ workItems: (await store.workItems.list({ factoryUid: c.req.query('factory') || undefined, stage: (c.req.query('stage') || undefined) as never }, { desc: true, limit: 500 })).filter((w) => w.source.kind !== 'benchmark') }));
  api.get('/work-items/:id', async (c) => {
    const workItem = need(await store.workItems.get(c.req.param('id')), 'work item');
    const detail: WorkItemDetail = {
      workItem,
      runs: (await store.runs.list({ workItemId: workItem.id })).map(publicRun),
      thread: await store.thread.list({ workItemId: workItem.id }),
      attention: await store.attention.list({ workItemId: workItem.id }),
      artifacts: await store.artifacts.list({ workItemId: workItem.id }),
    };
    return c.json(detail);
  });
  api.post('/work-items/:id/messages', async (c) => {
    await engine.workItemMessage(c.req.param('id'), (await c.req.json()).message);
    return c.json({ ok: true });
  });
  api.post('/work-items/:id/cancel', async (c) => c.json(await engine.cancelWorkItem(c.req.param('id'))));

  // ---------------------------------------------------------------- runs
  api.get('/agent/runs', async (c) => {
    const runs = await store.runs.list(
      { factoryUid: c.req.query('factory') || undefined, state: (c.req.query('state') || undefined) as never, workItemId: c.req.query('work_item') || undefined },
      { desc: true, limit: Math.min(1000, Number(c.req.query('limit') ?? 200) || 200) },
    );
    return c.json({ runs: runs.map(publicRun) });
  });
  api.get('/agent/runs/:id', async (c) => {
    const run = need(await store.runs.get(c.req.param('id')), 'run');
    const detail: RunDetail = {
      run: publicRun(run), workItem: (await store.workItems.get(run.workItemId))!,
      children: (await store.runs.list({ parentRunId: run.id })).map(publicRun),
      events: await store.listEvents(run.id, Number(c.req.query('since') ?? 0) || 0),
      scores: (await store.scores.list({ runId: run.id })).map(publicScore),
    };
    return c.json(detail);
  });
  api.post('/agent/runs/:id/followups', async (c) => {
    await engine.followUp(c.req.param('id'), (await c.req.json()).message);
    return c.json({ ok: true });
  });
  api.post('/agent/runs/:id/cancel', async (c) => c.json(await engine.cancelRun(c.req.param('id'))));

  // ---------------------------------------------------------------- attention, artifacts
  api.get('/attention', async (c) =>
    c.json({ items: await store.attention.list({ status: (c.req.query('status') || undefined) as never, factoryUid: c.req.query('factory') || undefined }, { desc: true, limit: 500 }) }));
  api.post('/attention/:id/resolve', async (c) => c.json(await engine.resolveAttention(c.req.param('id'), await c.req.json())));
  api.post('/attention/:id/read', async (c) => c.json(await engine.markAttention(c.req.param('id'), 'read')));
  api.post('/attention/:id/reopen', async (c) => c.json(await engine.markAttention(c.req.param('id'), 'reopen')));

  api.get('/artifacts/:id/diff', async (c) => {
    const a = need(await store.artifacts.get(c.req.param('id')), 'artifact');
    if (!a.repo || !a.branch) return c.json({ available: false, reason: a.url ? 'This change lives in a pull request; open the link to review it.' : 'The artifact has no branch recorded.' });
    const name = a.repo.split('/').pop()!;
    const checkout = path.join(workspaceDir(cfg.dataDir, a.workItemId), name);
    const dir = fs.existsSync(checkout) ? checkout : cfg.repositories[a.repo]?.path;
    if (!dir || !fs.existsSync(dir)) return c.json({ available: false, reason: 'The repository is not available on this server; review the branch in your code host.' });
    let base = a.base;
    if (!base) base = await fs.promises.readFile(path.join(workspaceDir(cfg.dataDir, a.workItemId), '.factory', `base-${name}`), 'utf8').then((s) => s.trim(), () => undefined);
    try {
      const range = base ? `${base}...${a.branch}` : a.branch;
      const diff = base ? await git(dir, 'diff', range, ...(a.path ? ['--', a.path] : [])) : await git(dir, 'show', '--format=', a.branch, ...(a.path ? ['--', a.path] : []));
      return c.json({ available: true, diff });
    } catch (e) {
      return c.json({ available: false, reason: `git could not produce the diff: ${(e as Error).message.split('\n')[0]}` });
    }
  });

  // ---------------------------------------------------------------- live events
  api.get('/events', (c) =>
    streamSSE(c, async (stream) => {
      const pending: LiveEvent[] = [];
      let wake: (() => void) | undefined;
      const onLive = (e: LiveEvent) => {
        pending.push(e);
        wake?.();
      };
      engine.live.on('live', onLive);
      let open = true;
      stream.onAbort(() => {
        open = false;
        wake?.();
      });
      await stream.writeSSE({ event: 'ready', data: '{}' });
      while (open) {
        if (!pending.length) await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, 15_000); });
        wake = undefined;
        if (!open) break;
        if (!pending.length) await stream.writeSSE({ event: 'ping', data: '{}' });
        for (const e of pending.splice(0)) await stream.writeSSE({ data: JSON.stringify(e) });
      }
      engine.live.off('live', onLive);
    }),
  );

  // ---------------------------------------------------------------- inbound events
  const lowerHeaders = (h: Headers) => Object.fromEntries([...h.entries()].map(([k, v]) => [k.toLowerCase(), v]));
  const receive = async (c: any) => {
    const res = await engine.receiveWebhook(c.req.param('uid'), c.req.param('name'), { headers: lowerHeaders(c.req.raw.headers), rawBody: await c.req.text(), urlToken: c.req.param('token') });
    return c.json(res.error ? { error: { code: 'webhook_rejected', message: res.error } } : { status: res.delivery!.status, delivery_id: res.delivery!.id, started_runs: res.delivery!.startedRuns }, res.status);
  };
  api.post('/webhooks/:uid/:name', receive);
  api.post('/webhooks/:uid/:name/:token', receive);

  api.post('/integrations/github/webhook', async (c) => {
    const raw = await c.req.text();
    if (cfg.githubWebhookSecret) {
      if (!verifyGithubSignature(cfg.githubWebhookSecret, raw, c.req.header('x-hub-signature-256'))) throw new ApiError(401, 'authentication_required', 'invalid GitHub signature');
    } else if (cfg.mode === 'cloud') {
      throw new ApiError(503, 'integration_not_configured', 'set WF_GITHUB_WEBHOOK_SECRET to accept GitHub events');
    }
    const payload = JSON.parse(raw);
    const repo: string | undefined = payload.repository?.full_name;
    const fires = [];
    for (const ev of normalizeGithub(c.req.header('x-github-event') ?? '', payload)) {
      for (const f of engine.listFactories()) {
        if (f.definition?.factory.repositories.some((r) => `${r.owner}/${r.name}` === repo)) fires.push(...(await engine.handleEvent(f.uid, ev)));
      }
    }
    return c.json({ fires: fires.length });
  });

  api.post('/mcp', async (c) => {
    const res = await handleMcp(engine, bearer(c), await c.req.json().catch(() => undefined), opts.version);
    return res.json === undefined ? c.body(null, res.status as 202) : c.json(res.json as object, res.status as 200);
  });
  api.on(['GET', 'DELETE'], '/mcp', (c) => c.body(null, 405));

  // ---------------------------------------------------------------- worker protocol
  const worker = new Hono();
  worker.use('*', async (c, next) => {
    if (cfg.workerToken && bearer(c) !== cfg.workerToken) throw new ApiError(401, 'authentication_required', 'a valid worker token is required');
    await next();
  });
  worker.post('/claim', async (c) => c.json({ task: await engine.claim((await c.req.json()).workerId ?? 'remote') }));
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
