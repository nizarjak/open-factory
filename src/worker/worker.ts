/**
 * A worker claims tasks from the control plane and executes them. It talks to the control
 * plane only through WorkerApi, so it can run in the same process (local development) or
 * anywhere that can reach the server over HTTP (`wf worker`).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config.js';
import type { JudgeResult, JudgeJob, Job, TurnControl, TurnResult, TurnJob, WorkerApi } from '../core/job.js';
import type { NewRunEvent } from '../core/types.js';
import { HARNESSES, type Harness, JUDGE_AGENT, extractJson } from './harness.js';
import { cleanupWorkspace, definitionChanges, prepareWorkspace, workspaceDiff, workspaceDir } from './workspace.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Worker {
  private running = false;
  private active = new Map<string, AbortController>();
  private loopDone: Promise<void> = Promise.resolve();

  /** `host`: the pool this worker belongs to, which a definition names as `workerHost`. */
  constructor(private api: WorkerApi, private cfg: Config, readonly id = `${os.hostname()}-${process.pid}`, readonly host?: string) {}
  private get traits() {
    return { host: this.host, os: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux' };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.loopDone = this.loop();
  }

  /** Stops claiming and aborts in-flight tasks (they are re-queued on the next server start). */
  async stop() {
    this.running = false;
    for (const ac of this.active.values()) ac.abort();
    await this.loopDone;
  }

  private async loop() {
    while (this.running) {
      let job: Job | undefined;
      if (this.active.size < this.cfg.concurrency) {
        job = await this.api.claim(this.id, this.traits).catch((e) => {
          console.error(`[worker] claim failed: ${(e as Error).message}`);
          return undefined;
        });
      }
      if (!job) {
        await sleep(300);
        continue;
      }
      if (job.kind === 'cleanup') {
        await cleanupWorkspace(job, this.cfg.dataDir).catch((e) => console.error(`[worker] cleanup failed: ${(e as Error).message}`));
        continue;
      }
      const key = job.kind === 'turn' ? job.runId : job.scoreId;
      const ac = new AbortController();
      this.active.set(key, ac);
      void (job.kind === 'turn' ? this.runTurn(job, ac) : this.runJudge(job, ac)).finally(() => this.active.delete(key));
    }
  }

  private async runTurn(job: TurnJob, ac: AbortController) {
    const buffer: NewRunEvent[] = [];
    let lastBeat = Date.now();
    let flushing: Promise<void> = Promise.resolve();
    // Flushing doubles as the heartbeat that tells us whether the run was cancelled.
    const flush = (force = false) => {
      flushing = flushing.then(async () => {
        if (!buffer.length && !force && Date.now() - lastBeat < 1000) return;
        lastBeat = Date.now();
        const batch = buffer.splice(0);
        try {
          const control = await this.api.appendEvents(job.runId, batch);
          if (control.cancel) ac.abort();
          if (control.interrupt) interrupt.abort();
          for (const text of control.messages ?? []) steer(text);
        } catch {
          buffer.unshift(...batch);
        }
      });
      return flushing;
    };
    const interrupt = new AbortController();
    // Messages that arrive before the harness is ready for them are kept, not dropped.
    const early: string[] = [];
    let steer: (text: string) => void = (text) => { early.push(text); };
    const timer = setInterval(() => void flush(), 400);

    let result: TurnResult;
    try {
      const harness = HARNESSES[job.harness];
      if (!harness) throw new Error(`this worker has no "${job.harness}" harness`);
      const cwd = await prepareWorkspace(job, this.cfg.dataDir, (text) => buffer.push({ type: 'system', text }), this.cfg);
      result = await harness.runTurn(job, {
        cwd, signal: ac.signal, interrupt: interrupt.signal, emit: (e) => buffer.push(e), cfg: this.cfg,
        onSteer: (handler) => { steer = handler; for (const text of early.splice(0)) handler(text); },
      });
      if (result.ok) result.definitionChanges = definitionChanges(cwd);
    } catch (e) {
      result = { ok: false, error: (e as Error).message };
    }
    clearInterval(timer);
    await flush(true);
    await this.report(() => this.api.finishTurn(job.runId, result));
  }

  private async runJudge(job: JudgeJob, ac: AbortController) {
    let result: JudgeResult;
    try {
      const harness = HARNESSES[job.harness];
      if (!harness) throw new Error(`this worker has no "${job.harness}" harness`);
      // For a benchmark trial the judge also sees what the trial changed in its workspace.
      const evidence = job.workspace ? await workspaceDiff(workspaceDir(this.cfg.dataDir, job.workspace.workspaceId), job.workspace.repositories) : undefined;
      const prompt = evidence ? `${job.prompt}\n\n## Changes made in the workspace\n\`\`\`diff\n${evidence}\n\`\`\`\n\nReturn the JSON object now.` : job.prompt;
      result = job.agent ? { ...(await this.agentJudge(harness, { ...job, prompt }, ac)), evidence } : { ...(await harness.judge({ ...job, prompt }, { signal: ac.signal, cfg: this.cfg })), evidence };
    } catch (e) {
      result = { ok: false, error: (e as Error).message };
    }
    await this.report(() => this.api.finishJudge(job.scoreId, result));
  }

  /**
   * A judge with tools: one agent turn in the trial's workspace (a scratch directory for a
   * production run), whose final message is the verdict.
   */
  private async agentJudge(harness: Harness, job: JudgeJob, ac: AbortController): Promise<JudgeResult> {
    const scratch = job.workspace ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'wf-judge-'));
    const cwd = scratch ?? workspaceDir(this.cfg.dataDir, job.workspace!.workspaceId);
    let toolCalls = 0;
    try {
      const r = await harness.runTurn({
        kind: 'turn', runId: `judge-${job.scoreId}`, factoryUid: '', taskId: '', workspaceId: job.workspace?.workspaceId ?? '', agentName: JUDGE_AGENT, agentType: 'CUSTOM', harness: job.harness, model: job.model,
        systemPrompt: `${job.system}\n\nYou have tools: use them to check the evidence against the world (the repository, the services you were given access to, the run itself through the factory tools) before you decide. Do not change anything. Your last message must be the JSON object and nothing else.`,
        prompt: job.prompt, workspace: { repositories: [], branch: '', setupCommands: [], skills: [], definition: [] }, inference: job.inference, sandbox: job.agent!.sandbox,
        env: job.agent!.env, mcp: job.agent!.mcp, mcpServers: job.agent!.mcpServers, judge: { labels: job.labels },
      }, { cwd, signal: ac.signal, interrupt: new AbortController().signal, onSteer: () => undefined, emit: (e) => { if (e.type === 'tool_call') toolCalls++; }, cfg: this.cfg });
      if (!r.ok) return { ok: false, error: `the judge's run failed: ${r.error}`, costUsd: r.costUsd, toolCalls };
      const verdict = extractJson(r.result ?? '');
      if (!verdict || typeof verdict.label !== 'string') return { ok: false, error: `the judge did not return a JSON verdict: ${String(r.result).slice(0, 400)}`, costUsd: r.costUsd, toolCalls };
      return { ok: true, label: verdict.label, reasoning: typeof verdict.reasoning === 'string' ? verdict.reasoning : undefined, costUsd: r.costUsd, toolCalls };
    } finally {
      if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** Reporting a finished job must not be lost to a brief control-plane outage. */
  private async report(send: () => Promise<void>) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await send();
      } catch (e) {
        console.error(`[worker] reporting failed (attempt ${attempt + 1}): ${(e as Error).message}`);
        await sleep(1000 * 2 ** attempt);
      }
    }
  }
}

/** WorkerApi over HTTP, for workers that run apart from the control plane. */
export class HttpWorkerApi implements WorkerApi {
  constructor(private server: string, private token?: string) {}
  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.server.replace(/\/$/, '')}/api/v1/worker${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }
  async claim(workerId: string, worker?: { host?: string; os?: string }) {
    const job = (await this.post<{ job?: Job }>('/claim', { workerId, ...worker })).job;
    return job && this.local(job);
  }
  /**
   * A job names the control plane by its public address, which a worker on a private network
   * (a compose service, a cluster pod) may not be able to reach. The address this worker
   * claimed the job on is one it can, so the job's own links to the control plane use it.
   */
  private local<J extends Job>(job: J): J {
    const j = job as { mcp?: { url: string }; env?: Record<string, string>; network?: { allowed: string[] } };
    const mine = new URL(this.server);
    const move = (url: string) => {
      const u = new URL(url);
      if (u.origin === mine.origin) return url;
      // Everything after the origin is kept as written, so an address without a path stays without one.
      return `${mine.origin}${mine.pathname.replace(/\/$/, '')}${url.startsWith(u.origin) ? url.slice(u.origin.length) : `${u.pathname}${u.search}`}`;
    };
    if (j.mcp?.url) j.mcp.url = move(j.mcp.url);
    if (j.env?.FACTORY_API_URL) j.env.FACTORY_API_URL = move(j.env.FACTORY_API_URL);
    if (j.network && !j.network.allowed.includes(mine.hostname)) j.network.allowed.push(mine.hostname);
    return job;
  }
  appendEvents(runId: string, events: NewRunEvent[]) {
    return this.post<TurnControl>(`/runs/${runId}/events`, { events });
  }
  async finishTurn(runId: string, result: TurnResult) {
    await this.post(`/runs/${runId}/finish`, result);
  }
  async finishJudge(scoreId: string, result: JudgeResult) {
    await this.post(`/scores/${scoreId}/finish`, result);
  }
}
