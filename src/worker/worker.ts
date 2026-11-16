/**
 * A worker claims tasks from the control plane and executes them. It talks to the control
 * plane only through WorkerApi, so it can run in the same process (local development) or
 * anywhere that can reach the server over HTTP (`wf worker`).
 */
import os from 'node:os';
import type { Config } from '../config.js';
import type { JudgeResult, JudgeTask, Task, TurnResult, TurnTask, WorkerApi } from '../core/task.js';
import type { NewRunEvent } from '../core/types.js';
import { HARNESSES } from './harness.js';
import { cleanupWorkspace, definitionChanges, prepareWorkspace, workspaceDiff, workspaceDir } from './workspace.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Worker {
  private running = false;
  private active = new Map<string, AbortController>();
  private loopDone: Promise<void> = Promise.resolve();

  constructor(private api: WorkerApi, private cfg: Config, readonly id = `${os.hostname()}-${process.pid}`) {}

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
      let task: Task | undefined;
      if (this.active.size < this.cfg.concurrency) {
        task = await this.api.claim(this.id).catch((e) => {
          console.error(`[worker] claim failed: ${(e as Error).message}`);
          return undefined;
        });
      }
      if (!task) {
        await sleep(300);
        continue;
      }
      if (task.kind === 'cleanup') {
        await cleanupWorkspace(task, this.cfg.dataDir).catch((e) => console.error(`[worker] cleanup failed: ${(e as Error).message}`));
        continue;
      }
      const key = task.kind === 'turn' ? task.runId : task.scoreId;
      const ac = new AbortController();
      this.active.set(key, ac);
      void (task.kind === 'turn' ? this.runTurn(task, ac) : this.runJudge(task, ac)).finally(() => this.active.delete(key));
    }
  }

  private async runTurn(task: TurnTask, ac: AbortController) {
    const buffer: NewRunEvent[] = [];
    let lastBeat = Date.now();
    let flushing: Promise<void> = Promise.resolve();
    // Flushing doubles as the heartbeat that tells us whether the run was cancelled.
    const flush = (force = false) => {
      flushing = flushing.then(async () => {
        if (!buffer.length && !force && Date.now() - lastBeat < 3000) return;
        lastBeat = Date.now();
        const batch = buffer.splice(0);
        try {
          if ((await this.api.appendEvents(task.runId, batch)).cancel) ac.abort();
        } catch {
          buffer.unshift(...batch);
        }
      });
      return flushing;
    };
    const timer = setInterval(() => void flush(), 400);

    let result: TurnResult;
    try {
      const harness = HARNESSES[task.harness];
      if (!harness) throw new Error(`this worker has no "${task.harness}" harness`);
      const cwd = await prepareWorkspace(task, this.cfg.dataDir, (text) => buffer.push({ type: 'system', text }));
      result = await harness.runTurn(task, { cwd, signal: ac.signal, emit: (e) => buffer.push(e), cfg: this.cfg });
      if (result.ok) result.definitionChanges = definitionChanges(cwd);
    } catch (e) {
      result = { ok: false, error: (e as Error).message };
    }
    clearInterval(timer);
    await flush(true);
    await this.report(() => this.api.finishTurn(task.runId, result));
  }

  private async runJudge(task: JudgeTask, ac: AbortController) {
    let result: JudgeResult;
    try {
      const harness = HARNESSES[task.harness];
      if (!harness) throw new Error(`this worker has no "${task.harness}" harness`);
      // For a benchmark trial the judge also sees what the trial changed in its workspace.
      const evidence = task.workspace ? await workspaceDiff(workspaceDir(this.cfg.dataDir, task.workspace.workItemId), task.workspace.repositories) : undefined;
      const prompt = evidence ? `${task.prompt}\n\n## Changes made in the workspace\n\`\`\`diff\n${evidence}\n\`\`\`\n\nReturn the JSON object now.` : task.prompt;
      result = { ...(await harness.judge({ ...task, prompt }, { signal: ac.signal, cfg: this.cfg })), evidence };
    } catch (e) {
      result = { ok: false, error: (e as Error).message };
    }
    await this.report(() => this.api.finishJudge(task.scoreId, result));
  }

  /** Reporting a finished task must not be lost to a brief control-plane outage. */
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
  async claim(workerId: string) {
    return (await this.post<{ task?: Task }>('/claim', { workerId })).task;
  }
  appendEvents(runId: string, events: NewRunEvent[]) {
    return this.post<{ cancel: boolean }>(`/runs/${runId}/events`, { events });
  }
  async finishTurn(runId: string, result: TurnResult) {
    await this.post(`/runs/${runId}/finish`, result);
  }
  async finishJudge(scoreId: string, result: JudgeResult) {
    await this.post(`/scores/${scoreId}/finish`, result);
  }
}
