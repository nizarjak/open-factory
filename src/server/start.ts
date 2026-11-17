/** Boots the control plane: store, engine, HTTP server, scheduler, and (optionally) an in-process worker. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import type { Config, DefinitionConfig } from '../config.js';
import { Engine } from '../core/engine.js';
import { SqliteStore, type Store } from '../core/store.js';
import { Worker } from '../worker/worker.js';
import { createApp } from './app.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const VERSION: string = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

/** Creates sandbox repositories marked `init: true` in the config, so agents have somewhere safe to work. */
function initSandboxRepos(cfg: Config) {
  for (const [name, src] of Object.entries(cfg.repositories)) {
    if (!src.init || !src.path || fs.existsSync(path.join(src.path, '.git'))) continue;
    fs.mkdirSync(src.path, { recursive: true });
    fs.writeFileSync(path.join(src.path, 'README.md'), `# ${name}\n\nSandbox repository created by warp-factories for local development.\n`);
    const run = (...args: string[]) => execFileSync('git', args, { cwd: src.path, stdio: 'ignore' });
    run('init', '-b', 'main');
    run('add', '.');
    run('-c', 'user.name=warp-factories', '-c', 'user.email=sandbox@factory.invalid', 'commit', '-m', 'Initial commit');
    console.log(`  created sandbox repository ${name} at ${src.path}`);
  }
}

const where = (d: DefinitionConfig) => d.path ?? `${d.git!.url}${d.git!.directory ? ` (${d.git!.directory})` : ''}`;

function report(engine: Engine, src: DefinitionConfig) {
  const f = engine.loadFactory(src);
  const errors = f.diagnostics.filter((d) => d.severity === 'error');
  const warnings = f.diagnostics.length - errors.length;
  console.log(`  ${f.valid ? '✓' : '✗'} ${f.definition?.factory.name ?? '(invalid)'}  ${f.uid}  ${where(src)}${warnings ? `  (${warnings} warning${warnings > 1 ? 's' : ''})` : ''}`);
  for (const d of errors) console.log(`      ${d.file}${d.path ? ` › ${d.path}` : ''}: ${d.message}`);
  return f;
}

export async function start(cfg: Config, opts: { watch: boolean }) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const store: Store = cfg.databaseUrl ? await (await import('../core/store-pg.js')).PgStore.open(cfg.databaseUrl) : new SqliteStore(path.join(cfg.dataDir, 'factory.db'));
  const engine = await new Engine(store, cfg).init();

  console.log(`warp-factories ${VERSION} (${cfg.mode})`);
  initSandboxRepos(cfg);
  if (!cfg.definitions.length) console.log('  no factory definitions configured — pass --definition <dir> or create one with `wf init <dir>`');
  const definitions = () => [...cfg.definitions, ...engine.created.filter((d) => !cfg.definitions.some((x) => x.path === d.path))];
  for (const src of definitions()) {
    try {
      report(engine, src);
    } catch (e) {
      console.log(`  ✗ ${where(src)}: ${(e as Error).message}`);
    }
  }
  await engine.recover();

  const app = createApp(engine, { version: VERSION, webDir: path.join(ROOT, 'web', 'dist') });
  const server = serve({ fetch: app.fetch, port: cfg.port, hostname: cfg.host });
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  const worker = cfg.embeddedWorker ? new Worker(engine, cfg, 'embedded') : undefined;
  worker?.start();

  let lastSweep = 0;
  const scheduler = setInterval(() => {
    engine.tickSchedules().catch((e) => console.error(`[scheduler] ${(e as Error).message}`));
    engine.improve.tick().catch((e) => console.error(`[self-improvement] ${(e as Error).message}`));
    engine.defs.tick().catch((e) => console.error(`[definitions] ${(e as Error).message}`));
    // Retention is swept about once an hour.
    if (Date.now() - lastSweep > 3_600_000) {
      lastSweep = Date.now();
      engine.sweepRetention().catch((e) => console.error(`[retention] ${(e as Error).message}`));
    }
  }, 15_000);
  await engine.tickSchedules();

  const watchers: fs.FSWatcher[] = [];
  if (opts.watch) {
    for (const src of cfg.definitions) {
      const dir = src.path;
      if (!dir || !fs.existsSync(dir)) continue;
      let timer: NodeJS.Timeout | undefined;
      watchers.push(fs.watch(dir, { recursive: true }, () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          console.log('definition changed, reloading');
          try {
            report(engine, src);
          } catch (e) {
            console.log(`  ✗ ${(e as Error).message}`);
          }
        }, 250);
      }));
    }
  }

  const harness = cfg.harness.force ?? cfg.harness.default;
  console.log(`  listening on ${cfg.publicUrl}  ·  harness: ${harness}${cfg.harness.force ? ' (forced)' : ''}  ·  worker: ${worker ? 'embedded' : 'external'}  ·  data: ${cfg.dataDir}`);
  if (cfg.mode === 'cloud' && !cfg.apiKey) console.warn('  WARNING: WF_API_KEY is not set; the API is unauthenticated');

  return {
    engine,
    async close() {
      clearInterval(scheduler);
      for (const w of watchers) w.close();
      await worker?.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}
