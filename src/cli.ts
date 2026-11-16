#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { type ConfigOverrides, loadConfig } from './config.js';
import { loadDefinition, readDefinitionDir } from './definition/load.js';
import { HttpWorkerApi, Worker } from './worker/worker.js';

const ROOT = path.resolve(import.meta.dirname, '..');

const HELP = `wf — a self-hostable software factory

Usage
  wf dev      [--definition <dir>]... [--harness mock|claude] [--port N] [--data-dir <dir>]
              Run the control plane, an in-process worker and the web UI; reload definitions on change.
  wf serve    Same as dev without file watching. Configure through wf.config.yaml and WF_* variables.
  wf worker   --server <url> [--token <t>] [--concurrency N] [--data-dir <dir>]
              Run a worker that executes agent runs for a remote control plane.
  wf init     <dir> [--name <factory>] [--repo <owner/name>]
              Create a factory definition with the default foreman, triage, spec, implement and review agents.
  wf validate <dir>
              Validate a definition. Exits non-zero when it has errors.
  wf run      <factory> <prompt> [--server <url>] [--title <t>] [--agent <name>]
              Send a request to a factory's foreman.

Environment
  WF_PORT, WF_HOST, WF_PUBLIC_URL, WF_DATA_DIR, WF_DEFINITIONS, WF_MODE (local|cloud), WF_API_KEY, WF_WORKER_TOKEN,
  WF_HARNESS (force every agent onto one harness), WF_DEFAULT_MODEL, WF_CLAUDE_PERMISSION_MODE, WF_GITHUB_WEBHOOK_SECRET,
  WF_SECRET_<NAME> (values for secrets named in definitions)
`;

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

// node:sqlite is stable enough for this use but still announces itself on every start.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
  const text = typeof warning === 'string' ? warning : warning.message;
  if (text.includes('SQLite is an experimental feature')) return;
  (emitWarning as (...a: unknown[]) => void)(warning, ...args);
}) as typeof process.emitWarning;

async function main() {
  // `.env` in the working directory supplies secrets and settings for local development.
  if (fs.existsSync('.env')) process.loadEnvFile('.env');

  const [command, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      definition: { type: 'string', multiple: true, short: 'd' },
      harness: { type: 'string' }, port: { type: 'string', short: 'p' }, host: { type: 'string' }, 'data-dir': { type: 'string' },
      config: { type: 'string', short: 'c' }, server: { type: 'string' }, token: { type: 'string' }, concurrency: { type: 'string' },
      name: { type: 'string' }, repo: { type: 'string' }, title: { type: 'string' }, agent: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const overrides: ConfigOverrides = {
    definitions: values.definition, harness: values.harness, port: values.port ? Number(values.port) : undefined, host: values.host,
    dataDir: values['data-dir'], configFile: values.config, concurrency: values.concurrency ? Number(values.concurrency) : undefined,
  };

  if (!command || values.help || command === 'help') return console.log(HELP);

  if (command === 'dev' || command === 'serve') {
    const { start } = await import('./server/start.js');
    const cfg = loadConfig(overrides);
    if (!cfg.definitions.length && fs.existsSync('factory/factory.yaml')) cfg.definitions.push(path.resolve('factory'));
    const app = await start(cfg, { watch: command === 'dev' });
    const shutdown = () => void app.close().then(() => process.exit(0));
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (command === 'worker') {
    const cfg = loadConfig(overrides);
    const server = values.server ?? process.env.WF_SERVER ?? fail('wf worker needs --server <url>');
    const worker = new Worker(new HttpWorkerApi(server, values.token ?? cfg.workerToken), cfg);
    worker.start();
    console.log(`worker ${worker.id} connected to ${server} (concurrency ${cfg.concurrency}, data ${cfg.dataDir})`);
    const shutdown = () => void worker.stop().then(() => process.exit(0));
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (command === 'validate') {
    const dir = positionals[0] ?? fail('usage: wf validate <dir>');
    if (!fs.existsSync(dir)) fail(`${dir} does not exist`);
    const { definition, diagnostics } = loadDefinition(readDefinitionDir(dir));
    for (const d of diagnostics) console.log(`${d.severity === 'error' ? 'error  ' : 'warning'}  ${d.file}${d.path ? ` › ${d.path}` : ''}: ${d.message}`);
    if (!definition) fail(`\n${dir}: invalid (${diagnostics.filter((d) => d.severity === 'error').length} error(s))`);
    console.log(`${dir}: valid — ${definition.agents.length} agent(s), ${definition.automations.length} automation(s), ${definition.scorers.length} scorer(s)`);
    return;
  }

  if (command === 'init') {
    const dir = positionals[0] ?? fail('usage: wf init <dir> [--name <factory>] [--repo <owner/name>]');
    if (fs.existsSync(path.join(dir, 'factory.yaml'))) fail(`${dir} already contains a factory.yaml`);
    const name = values.name ?? path.basename(path.resolve(dir));
    const [owner, repo] = (values.repo ?? '').split('/');
    if (values.repo && !(owner && repo)) fail('--repo must be <owner>/<name>');
    const repositories = values.repo ? `repositories:\n  - owner: ${owner}\n    name: ${repo}` : 'repositories: []';
    const template = path.join(ROOT, 'templates', 'default');
    for (const f of readDefinitionDir(template)) {
      const dest = path.join(dir, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, f.content.replaceAll('__FACTORY_NAME__', name).replaceAll('__REPOSITORIES__', repositories).replaceAll('__REPO__', values.repo ?? 'owner/name'));
    }
    console.log(`Created a factory definition in ${dir}.\n\nNext:\n  wf validate ${dir}\n  wf dev --definition ${dir}${values.repo ? '' : '\n\nAdd your repositories to factory.yaml, and map them to local checkouts in wf.config.yaml.'}`);
    return;
  }

  if (command === 'run') {
    const [factory, ...words] = positionals;
    if (!factory || !words.length) fail('usage: wf run <factory> <prompt>');
    const cfg = loadConfig(overrides);
    const server = (values.server ?? process.env.WF_SERVER ?? cfg.publicUrl).replace(/\/$/, '');
    const res = await fetch(`${server}/api/v1/factory/${encodeURIComponent(factory)}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
      body: JSON.stringify({ prompt: words.join(' '), title: values.title, agent: values.agent }),
    }).catch((e) => fail(`cannot reach ${server}: ${(e as Error).message}`));
    const body = (await res.json()) as any;
    if (!res.ok) fail(`${res.status}: ${body.error?.message ?? JSON.stringify(body)}`);
    console.log(`work item ${body.work_item_id}  ${server}/work/${body.work_item_id}\nrun       ${body.run_id}  ${body.run_url}`);
    return;
  }

  fail(`unknown command "${command}"\n\n${HELP}`);
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
