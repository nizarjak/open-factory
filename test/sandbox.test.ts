/** Network policy, the egress proxy and the Docker launcher. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { Engine } from '../src/core/engine.js';
import type { TurnJob } from '../src/core/job.js';
import { builtinHosts, resolvePolicy } from '../src/core/network.js';
import { SqliteStore } from '../src/core/store.js';
import { loadDefinition } from '../src/definition/load.js';
import { scaffold, writeFiles } from '../src/definition/template.js';
import { proxyEnv, startEgressProxy } from '../src/worker/egress.js';
import { containerized, forContainer, launch, reachable, workspacePath } from '../src/worker/sandbox.js';
import { prepareWorkspace } from '../src/worker/workspace.js';

const definition = (factoryPolicy: string, agentPolicy = '') => {
  const files = scaffold({ name: 'Net', repositories: [] }).map((f) =>
    f.path === 'factory.yaml' ? { ...f, content: `${f.content}\n${factoryPolicy}\n` }
      : f.path === 'agents/review/agent.md' && agentPolicy ? { ...f, content: f.content.replace(/^---\n/, `---\n${agentPolicy}\n`) } : f);
  const res = loadDefinition(files);
  assert.ok(res.definition, JSON.stringify(res.diagnostics.filter((d) => d.severity === 'error')));
  return { def: res.definition, review: res.definition.agents.find((a) => a.name === 'review')!, diagnostics: res.diagnostics };
};

test('a network policy restricts a run only once a scope declares one; denials win; required hosts stay', () => {
  let { def, review } = definition('');
  assert.deepEqual(resolvePolicy(def, review, ['cp.internal']), { restricted: false, allowed: [], unknown: [] });

  ({ def, review } = definition('networkPolicy: {}'));
  assert.deepEqual(resolvePolicy(def, review, ['cp.internal']), { restricted: true, allowed: ['cp.internal'], unknown: [] }, 'an empty policy denies everything but what the run needs');

  ({ def, review } = definition(
    'networkPolicy:\n  extends: warp/package-registries@1.0.0\n  allowedHosts: [API.example.com]\n  deniedHosts: [blocked.example.com, pypi.org]',
    'networkPolicy:\n  allowedHosts: [docs.example.com, blocked.example.com]'));
  const p = resolvePolicy(def, review, ['cp.internal']);
  assert.ok(p.restricted && p.allowed.includes('api.example.com') && p.allowed.includes('docs.example.com') && p.allowed.includes('registry.npmjs.org'), 'scopes and built-in policies combine');
  assert.ok(!p.allowed.includes('blocked.example.com') && !p.allowed.includes('pypi.org'), 'an agent cannot re-allow what the factory denies, and a denial removes built-in hosts');
  assert.deepEqual(resolvePolicy(def, def.agents.find((a) => a.name === 'triage')!, []).allowed.includes('docs.example.com'), false, 'an agent\'s allowance is its own');

  assert.deepEqual([builtinHosts('warp/claude-code@^1')?.includes('api.anthropic.com'), builtinHosts('warp/codex@latest')?.length! > 0, builtinHosts('warp/claude-code@2.0.0'), builtinHosts('acme/none@latest')], [true, true, undefined, undefined]);
  const bad = definition('networkPolicy:\n  extends: [warp/nope@latest]');
  assert.ok(bad.diagnostics.length >= 0 && resolvePolicy(bad.def, bad.review, []).unknown.includes('warp/nope@latest'));
});

test('the egress proxy lets allowed hosts through and refuses the rest', async () => {
  const origin = http.createServer((_req, res) => res.end('hello')).listen(0, '127.0.0.1');
  await new Promise((r) => origin.once('listening', r));
  const port = (origin.address() as net.AddressInfo).port;
  const blocked: string[] = [];
  const proxy = await startEgressProxy(['127.0.0.1'], (h) => blocked.push(h));
  const via = (url: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path: url, method: 'GET', headers: { host: new URL(url).host } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject);
    req.end();
  });
  const connect = (target: string) => new Promise<string>((resolve) => {
    const s = net.connect(proxy.port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.once('data', (d) => { resolve(d.toString().split('\r\n')[0]); s.destroy(); });
  });
  assert.deepEqual(await via(`http://127.0.0.1:${port}/x`), { status: 200, body: 'hello' });
  const refused = await via('http://blocked.example.com/x');
  assert.equal(refused.status, 403);
  assert.match(refused.body, /network policy: blocked\.example\.com is not an allowed host/);
  assert.equal(await connect(`127.0.0.1:${port}`), 'HTTP/1.1 200 Connection Established');
  assert.equal(await connect('secrets.example.com:443'), 'HTTP/1.1 403 Forbidden');
  await via('http://blocked.example.com/again');
  assert.deepEqual(blocked, ['blocked.example.com', 'secrets.example.com'], 'each blocked host is reported once');
  assert.equal(proxyEnv('127.0.0.1', 8080).HTTPS_PROXY, 'http://127.0.0.1:8080');
  await proxy.close();
  origin.close();
});

test('the Docker backend runs the agent and its setup in the runner\'s container, with its limits', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-sandbox-'));
  // A stand-in for the docker client: it records how it was called, then runs the command
  // that follows the image in the mounted workspace, as a container would.
  const bin = path.join(tmp, 'docker');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${tmp}/calls"\nwhile [ "$1" != "ghcr.io/acme/build:1" ] && [ $# -gt 0 ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const cfg = loadConfig({ configFile: path.join(tmp, 'none.yaml'), dataDir: path.join(tmp, 'data') }, {});
  const job = {
    kind: 'turn', runId: 'run-1', workspaceId: 'task-1', env: { SECRET: 's3', 'bad-name': 'x' }, sandbox: { image: 'ghcr.io/acme/build:1', vcpus: 2, memoryGb: 4 },
    workspace: { repositories: [], branch: 'factory/task-1', setupCommands: ['echo "$SECRET" > setup-ran'], skills: [], definition: [] },
  } as unknown as TurnJob;
  const cwd = '/data/workspaces/task-1';

  const direct = launch(cfg, job, cwd, 'claude', ['-p', '--mcp-config', `${cwd}/.factory/mcp.json`], job.env);
  assert.deepEqual([direct.command, direct.args[2], direct.kill], ['claude', `${cwd}/.factory/mcp.json`, undefined], 'the direct backend starts the process as is');

  cfg.worker = { ...cfg.worker, backend: 'docker', passEnv: [], docker: { bin, image: 'default:latest', network: 'factory-internal', extraArgs: ['--pids-limit', '512'] } };
  const d = launch(cfg, { ...job, workspace: { ...job.workspace, repositories: [{ owner: 'a', name: 'b', path: '/src/b' }] } } as TurnJob, cwd, 'claude', ['-p', '--mcp-config', `${cwd}/.factory/mcp.json`], job.env);
  const line = d.args.join(' ');
  assert.match(line, /^run --rm -i --init --name wf-run-1-\w+ -v \/data\/workspaces\/task-1:\/workspace -v \/src\/b:\/src\/b -w \/workspace --cpus 2 --memory 4g --network factory-internal --add-host host\.docker\.internal:host-gateway -e SECRET --pids-limit 512 ghcr\.io\/acme\/build:1 claude -p --mcp-config \/workspace\/\.factory\/mcp\.json$/);
  assert.ok(!line.includes('s3') && !line.includes('bad-name'), 'secret values are not on the command line');
  assert.deepEqual(d.kill!.args.slice(0, 1), ['kill']);
  assert.equal(forContainer('http://127.0.0.1:4400/api/v1/mcp'), 'http://host.docker.internal:4400/api/v1/mcp');
  assert.equal(forContainer('https://factory.example.com/api'), 'https://factory.example.com/api');

  const notes: string[] = [];
  const root = await prepareWorkspace(job, cfg.dataDir, (t) => notes.push(t), cfg);
  assert.equal(fs.readFileSync(path.join(root, 'setup-ran'), 'utf8').trim(), 's3', 'setup commands run in the container, with the job\'s secrets');
  assert.match(fs.readFileSync(path.join(tmp, 'calls'), 'utf8'), /--cpus 2 --memory 4g .* ghcr\.io\/acme\/build:1 sh -c echo/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('the Kubernetes backend starts a pod per command on the shared data volume, with secrets out of sight', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-k8s-'));
  // A stand-in for kubectl: records the call, then runs the pod's container command here, as the pod would on the shared volume.
  const bin = path.join(tmp, 'kubectl');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(tmp, 'calls'))}, JSON.stringify(args) + '\\n');
if (args[0] !== 'run') process.exit(0);
const c = JSON.parse(args[args.indexOf('--overrides') + 1]).spec.containers[0];
const r = spawnSync(c.command[0], c.command.slice(1), { cwd: c.workingDir, stdio: 'inherit', env: { PATH: process.env.PATH } });
process.exit(r.status ?? 1);
`, { mode: 0o755 });
  const cfg = loadConfig({ configFile: path.join(tmp, 'none.yaml'), dataDir: path.join(tmp, 'data') }, {});
  cfg.worker = { ...cfg.worker, backend: 'kubernetes', passEnv: [], kubernetes: { bin, namespace: 'factory', image: 'default:latest', dataClaim: 'factory-data', serviceAccount: 'factory-runs', startTimeout: '3m', podOverrides: { spec: { nodeSelector: { pool: 'agents' } } } } };
  const job = {
    kind: 'turn', runId: 'Run_1', workspaceId: 'task-1', env: { SECRET: "s3'cr et", 'bad-name': 'x' }, sandbox: { image: 'ghcr.io/acme/build:1', vcpus: 2, memoryGb: 4 },
    workspace: { repositories: [], branch: 'factory/task-1', setupCommands: ['printf %s "$SECRET" > setup-ran'], skills: [], definition: [] },
  } as unknown as TurnJob;

  const notes: string[] = [];
  const root = await prepareWorkspace(job, cfg.dataDir, (t) => notes.push(t), cfg);
  assert.equal(fs.readFileSync(path.join(root, 'setup-ran'), 'utf8'), "s3'cr et", 'the command ran in the pod with the job\'s environment, quoting intact');
  const call = JSON.parse(fs.readFileSync(path.join(tmp, 'calls'), 'utf8').trim().split('\n')[0]) as string[];
  assert.deepEqual(call.slice(0, 1).concat(call.slice(2, 10)), ['run', '--namespace', 'factory', '--image', 'ghcr.io/acme/build:1', '--restart=Never', '--rm', '-i', '--quiet']);
  assert.match(call[1], /^wf-run1-[a-z0-9]+$/, 'a pod name Kubernetes accepts');
  const pod = JSON.parse(call[call.indexOf('--overrides') + 1]);
  const c = pod.spec.containers[0];
  assert.deepEqual([pod.spec.restartPolicy, pod.spec.serviceAccountName, pod.spec.automountServiceAccountToken, pod.spec.nodeSelector, pod.spec.volumes], ['Never', 'factory-runs', false, { pool: 'agents' }, [{ name: 'data', persistentVolumeClaim: { claimName: 'factory-data' } }]]);
  assert.deepEqual([c.image, c.workingDir, c.volumeMounts, c.resources, c.stdin], ['ghcr.io/acme/build:1', root, [{ name: 'data', mountPath: cfg.dataDir }], { limits: { cpu: '2', memory: '4Gi' } }, true]);
  assert.ok(!JSON.stringify(call).includes('s3'), 'secret values are in neither the pod spec nor the command line');
  assert.deepEqual(fs.readdirSync(path.join(root, '.factory')).filter((f) => f.startsWith('env-')), [], 'the environment file is removed once the pod has read it');

  const k = launch(cfg, job, root, 'claude', ['-p'], job.env);
  assert.deepEqual([k.kill!.args.slice(0, 2), k.kill!.args.slice(3)], [['delete', 'pod'], ['--namespace', 'factory', '--wait=false', '--ignore-not-found']]);
  assert.deepEqual([reachable(cfg, 'http://factory.factory.svc:4400/api/v1/mcp'), containerized(cfg), workspacePath(cfg, root)], ['http://factory.factory.svc:4400/api/v1/mcp', true, root], 'a pod uses the cluster\'s addresses and the same paths as the worker');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a job carries its runner\'s sandbox and its network policy', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-job-'));
  const files = scaffold({ name: 'Boxed', repositories: ['acme/api'] });
  writeFiles(path.join(tmp, 'factory'), files.map((f) =>
    f.path === 'factory.yaml' ? { ...f, content: `${f.content}\nnetworkPolicy:\n  allowedHosts: [api.example.com]\n` }
      : f.path === 'runners/local.yaml' ? { ...f, content: 'platform:\n  os: linux\n  linux:\n    dockerImage: ghcr.io/acme/build:1\ninstanceShape:\n  vcpus: 4\n  memoryGb: 8\n' } : f));
  const cfg = loadConfig({ configFile: path.join(tmp, 'none.yaml'), dataDir: path.join(tmp, 'data'), harness: 'claude' }, {});
  const store = new SqliteStore(':memory:');
  const engine = await new Engine(store, cfg).init();
  const f = engine.loadFactory(path.join(tmp, 'factory'));
  assert.ok(f.valid, JSON.stringify(f.diagnostics));
  const { run } = await engine.dispatch(f.uid, { prompt: 'do it', source: { kind: 'api' } });
  const job = await engine._buildJob((await store.runs.get(run.id))!);
  assert.deepEqual(job.sandbox, { image: 'ghcr.io/acme/build:1', vcpus: 4, memoryGb: 8 });
  for (const host of ['api.example.com', '127.0.0.1', 'github.com', 'api.github.com', 'api.anthropic.com']) assert.ok(job.network!.allowed.includes(host), `${host} should be reachable`);
  assert.ok(!job.network!.allowed.includes('registry.npmjs.org'));
  store.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a remote worker reaches the control plane on the address it claimed the job from', async () => {
  const http = await import('node:http');
  const { HttpWorkerApi } = await import('../src/worker/worker.js');
  const job = {
    kind: 'turn', mcp: { url: 'http://localhost:4500/api/v1/mcp', token: 't' },
    env: { FACTORY_API_URL: 'http://localhost:4500', OTHER: 'http://localhost:4500' }, network: { allowed: ['localhost'] },
  };
  const server = http.createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ job })));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    const claimed = (await new HttpWorkerApi(`http://127.0.0.1:${port}/`).claim('w')) as unknown as typeof job;
    assert.equal(claimed.mcp.url, `http://127.0.0.1:${port}/api/v1/mcp`);
    assert.equal(claimed.env.FACTORY_API_URL, `http://127.0.0.1:${port}`);
    assert.equal(claimed.env.OTHER, 'http://localhost:4500');
    assert.deepEqual(claimed.network.allowed, ['localhost', '127.0.0.1']);
  } finally {
    server.close();
  }
});
