/**
 * Where an agent's process runs.
 *
 *   direct      on the worker's machine, in the task's workspace
 *   docker      in a container that sees only that workspace, with the CPU and memory of the
 *               job's runner (Warp's managed Docker backend: "each agent task runs in an
 *               isolated Docker container spawned from the worker")
 *   kubernetes  in a pod of its own, started with `kubectl` from a worker that runs in the
 *               cluster. The worker's data directory must be a volume the task pods can mount
 *               too (a ReadWriteMany claim), at the same path, which is how a pod sees its
 *               workspace. Warp's Kubernetes backend creates a Job per task with the agent
 *               mounted from a sidecar image; a bare pod per turn is this project's simpler
 *               form of it.
 *
 * The image must contain what the harness starts (`claude`, `codex`), git, and the project's
 * toolchain; the runner's `platform.linux.dockerImage` names it, else the backend's `image`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config.js';
import type { TurnJob } from '../core/job.js';

export interface Launch { command: string; args: string[]; env: Record<string, string>; cwd: string; /** Stops the process when signalling it is not enough (a container). */ kill?: { command: string; args: string[] } }

const LOCAL = /^(127\.0\.0\.1|localhost|\[::1\])$/;
/** Inside a container the worker's machine is `host.docker.internal`, not localhost. */
export const forContainer = (url: string) => {
  try {
    const u = new URL(url);
    if (LOCAL.test(u.hostname)) u.hostname = 'host.docker.internal';
    return u.toString().replace(/\/$/, url.endsWith('/') ? '/' : '');
  } catch {
    return url;
  }
};

export function isDocker(cfg: Config): boolean {
  return cfg.worker.backend === 'docker';
}
/** True when agents run somewhere other than the worker's own process tree. */
export const containerized = (cfg: Config) => cfg.worker.backend !== 'direct';
/** A URL of the control plane as an agent's container reaches it. Pods use the address as it is: it has to be one the cluster resolves. */
export const reachable = (cfg: Config, url: string) => (isDocker(cfg) ? forContainer(url) : url);
/** How an agent's container reaches this worker (for the egress proxy). */
export function workerAddress(cfg: Config): string {
  if (cfg.worker.backend === 'docker') return 'host.docker.internal';
  if (cfg.worker.backend === 'kubernetes') return process.env.WF_POD_IP ?? os.hostname();
  return '127.0.0.1';
}
/** The directory an agent sees its workspace at. */
export const workspacePath = (cfg: Config, cwd: string) => (isDocker(cfg) ? '/workspace' : cwd);

const deepMerge = (a: Record<string, any>, b: Record<string, any>): Record<string, any> => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? deepMerge(out[k], v) : v;
  return out;
};

/** A pod for one command of a job: the worker's data volume at the same path, the runner's size, nothing else. */
function kubernetes(cfg: Config, job: TurnJob, cwd: string, command: string, args: string[], env: Record<string, string>): Launch {
  const k = cfg.worker.kubernetes;
  const name = `wf-${job.runId.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 36)}-${Date.now().toString(36)}`.replace(/^-+|-+$/g, '');
  const inherited = Object.fromEntries(cfg.worker.passEnv.filter((key) => process.env[key] !== undefined && env[key] === undefined).map((key) => [key, process.env[key]!]));
  // The environment travels in a file on the shared volume that the pod reads and removes, so
  // secrets are in neither the pod's spec nor anyone's command line.
  const meta = path.join(cwd, '.factory');
  fs.mkdirSync(meta, { recursive: true });
  const envFile = path.join(meta, `env-${name}.sh`);
  const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(envFile, Object.entries({ ...inherited, ...env }).filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)).map(([key, v]) => `export ${key}=${quote(v)}`).join('\n') + '\n', { mode: 0o600 });
  const limits: Record<string, string> = {};
  if (job.sandbox?.vcpus) limits.cpu = String(job.sandbox.vcpus);
  if (job.sandbox?.memoryGb) limits.memory = `${job.sandbox.memoryGb}Gi`;
  const image = job.sandbox?.image ?? k.image;
  const pod = deepMerge({
    metadata: { labels: { 'app.kubernetes.io/managed-by': 'warp-factories', 'warp-factories/run': job.runId.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 60) } },
    spec: {
      restartPolicy: 'Never', automountServiceAccountToken: false,
      ...(k.serviceAccount ? { serviceAccountName: k.serviceAccount } : {}),
      volumes: [{ name: 'data', persistentVolumeClaim: { claimName: k.dataClaim } }],
      containers: [{
        name, image, stdin: true, stdinOnce: true, workingDir: cwd,
        command: ['sh', '-c', `. "$1"; rm -f "$1"; shift; exec "$@"`, 'sh', envFile, command, ...args],
        volumeMounts: [{ name: 'data', mountPath: cfg.dataDir }],
        ...(Object.keys(limits).length ? { resources: { limits } } : {}),
      }],
    },
  }, k.podOverrides ?? {});
  return {
    command: k.bin, cwd, env: {},
    args: ['run', name, '--namespace', k.namespace, '--image', image, '--restart=Never', '--rm', '-i', '--quiet', '--pod-running-timeout', k.startTimeout, '--overrides', JSON.stringify(pod)],
    kill: { command: k.bin, args: ['delete', 'pod', name, '--namespace', k.namespace, '--wait=false', '--ignore-not-found'] },
  };
}

/** How to start `command args` for a job, in the workspace at `cwd`. */
export function launch(cfg: Config, job: TurnJob, cwd: string, command: string, args: string[], env: Record<string, string>): Launch {
  if (cfg.worker.backend === 'kubernetes') return kubernetes(cfg, job, cwd, command, args, env);
  if (!isDocker(cfg)) return { command, args, env, cwd };
  const d = cfg.worker.docker;
  const name = `wf-${job.runId.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40)}-${Date.now().toString(36)}`;
  const inside = (s: string) => (s === cwd || s.startsWith(`${cwd}/`) ? `/workspace${s.slice(cwd.length)}` : s);
  const mounts = ['-v', `${cwd}:/workspace`];
  // A workspace checkout that is a git worktree points back into the repository it came from.
  for (const r of job.workspace.repositories) if (r.path) mounts.push('-v', `${r.path}:${r.path}`);
  const limits: string[] = [];
  if (job.sandbox?.vcpus) limits.push('--cpus', String(job.sandbox.vcpus));
  if (job.sandbox?.memoryGb) limits.push('--memory', `${job.sandbox.memoryGb}g`);
  // Values travel in the docker client's own environment, so they do not appear in the process list.
  // The worker's own credentials for the harness come along by name; the job's variables win.
  const inherited = Object.fromEntries(cfg.worker.passEnv.filter((k) => process.env[k] !== undefined && env[k] === undefined).map((k) => [k, process.env[k]!]));
  env = { ...inherited, ...env };
  const pass = Object.keys(env).filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
  return {
    command: d.bin, cwd, env,
    args: [
      'run', '--rm', '-i', '--init', '--name', name, ...mounts, '-w', '/workspace', ...limits,
      ...(d.network ? ['--network', d.network] : []), '--add-host', 'host.docker.internal:host-gateway',
      ...pass.flatMap((k) => ['-e', k]), ...d.extraArgs, job.sandbox?.image ?? d.image, command, ...args.map(inside),
    ],
    kill: { command: d.bin, args: ['kill', name] },
  };
}
