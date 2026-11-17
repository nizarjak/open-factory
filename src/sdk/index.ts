/**
 * A TypeScript client for this server's API.
 *
 * Warp ships SDKs for its Platform API (`warp-platform-sdk`), with typed requests, retries,
 * timeouts and error types that map to the API's error codes. This is the same idea for this
 * server: it depends only on the API contract (`src/api/types.ts`) and `fetch`, so it runs in
 * Node, Deno, Bun and browsers. The endpoints it wraps follow Warp's spec; whether Warp's own
 * SDK works against this server has not been tried.
 *
 *   const wf = new FactoryClient({ baseUrl: 'http://localhost:4400', apiKey: process.env.WF_API_KEY });
 *   const { run_id } = await wf.factories.run('demo', { prompt: 'Fix the flaky login test' });
 *   const run = await wf.runs.wait(run_id);
 */
import type * as W from '../api/types.js';

export type * from '../api/types.js';

export interface ClientOptions {
  /** The server's address, with or without `/api/v1`. */
  baseUrl: string;
  /** `WF_API_KEY`, or a user's or service account's key. Not needed on a server without one. */
  apiKey?: string;
  /** Milliseconds one attempt may take. Default 60 000. */
  timeoutMs?: number;
  /** Attempts after the first for failures worth retrying. Default 2. */
  maxRetries?: number;
  fetch?: typeof fetch;
}
export interface RequestOptions {
  query?: Record<string, string | number | boolean | null | undefined | readonly (string | number)[]>;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
}

/** An error response of the API (an RFC 7807 problem document). */
export class FactoryApiError extends Error {
  constructor(
    readonly status: number,
    /** The error code: the last segment of the problem's `type`, with underscores (`resource_not_found`). */
    readonly code: string,
    message: string,
    /** The problem document as sent. */
    readonly problem?: W.ApiErrorBody & Record<string, unknown>,
  ) {
    super(message);
    this.name = 'FactoryApiError';
  }
  /** Whether the server says the same request may succeed if sent again. */
  get retryable(): boolean {
    return this.problem?.retryable === true || this.status === 429 || this.status >= 500;
  }
}
/** The request never got an answer: the network failed or the attempt timed out. */
export class FactoryConnectionError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'FactoryConnectionError';
  }
}

const TERMINAL: W.RunState[] = ['SUCCEEDED', 'FAILED', 'CANCELLED'];
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason ?? new Error('aborted'))), { once: true });
  });

export class FactoryClient {
  private base: string;
  private fetch: typeof fetch;
  constructor(private o: ClientOptions) {
    this.base = `${o.baseUrl.replace(/\/+$/, '').replace(/\/api\/v1$/, '')}/api/v1`;
    this.fetch = o.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** Sends a request and returns the raw response, after retries. Non-2xx responses are returned, not thrown. */
  async raw(method: string, path: string, o: RequestOptions = {}): Promise<Response> {
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(o.query ?? {})) {
      if (v === undefined || v === null) continue;
      for (const x of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(x));
    }
    const retries = o.maxRetries ?? this.o.maxRetries ?? 2;
    // Only requests that are safe to repeat are retried after an answer; a failed connection is retried for reads.
    const idempotent = method === 'GET' || method === 'PUT' || method === 'DELETE';
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(o.timeoutMs ?? this.o.timeoutMs ?? 60_000);
      const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
      let res: Response | undefined;
      let failure: unknown;
      try {
        res = await this.fetch(url, {
          method, signal,
          headers: { accept: 'application/json', ...(o.body === undefined ? {} : { 'content-type': 'application/json' }), ...(this.o.apiKey ? { authorization: `Bearer ${this.o.apiKey}` } : {}), ...o.headers },
          body: o.body === undefined ? undefined : JSON.stringify(o.body),
        });
      } catch (e) {
        if (o.signal?.aborted) throw e;
        failure = e;
      }
      const again = attempt < retries && (res ? idempotent && (res.status === 429 || res.status >= 500) : idempotent);
      if (res && !again) return res;
      if (!res && !again) throw new FactoryConnectionError(timeout.aborted ? `no answer from ${url.host} within the timeout` : `could not reach ${url.host}: ${(failure as Error)?.message ?? failure}`, failure);
      await res?.body?.cancel().catch(() => undefined);
      const after = Number(res?.headers.get('retry-after'));
      await sleep(after > 0 ? Math.min(after * 1000, 30_000) : 250 * 2 ** attempt, o.signal);
    }
  }

  /** Sends a request and returns the parsed body, throwing `FactoryApiError` for an error response. */
  async request<T>(method: string, path: string, o: RequestOptions = {}): Promise<T> {
    const res = await this.raw(method, path, o);
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch { /* not JSON */ }
    if (res.ok) return body as T;
    const problem = (body ?? {}) as W.ApiErrorBody & Record<string, unknown>;
    const code = String(problem.type ?? '').replace(/\/+$/, '').split('/').pop()?.replace(/-/g, '_') || `http_${res.status}`;
    throw new FactoryApiError(res.status, code, String(problem.detail ?? problem.title ?? text.slice(0, 300) ?? res.statusText), problem);
  }

  /** Walks a cursor-paginated list, one item at a time. */
  async *paginate<T>(path: string, key: string, query: RequestOptions['query'] = {}): AsyncGenerator<T> {
    let cursor: string | undefined;
    do {
      const page = await this.request<Record<string, unknown> & { page_info?: W.PageInfo }>('GET', path, { query: { ...query, cursor } });
      for (const item of (page[key] as T[]) ?? []) yield item;
      cursor = page.page_info?.has_next_page ? page.page_info.next_cursor ?? undefined : undefined;
    } while (cursor);
  }

  readonly factories = {
    list: () => this.request<W.ListFactoriesResponse>('GET', '/factory').then((r) => r.factories),
    /** By UID, name or alias. */
    get: (factory: string) => this.request<W.Factory>('GET', `/factory/${encodeURIComponent(factory)}`),
    /** Sends a request to the factory's main agent. */
    run: (factory: string, req: W.FactoryRunRequest) => this.request<W.FactoryRunResponse>('POST', `/factory/${encodeURIComponent(factory)}/runs`, { body: req }),
    metrics: (factory: string, query: { start_date?: string; end_date?: string; group_by_period?: 'day' | 'week' | 'month' } = {}) =>
      this.request<W.FactoryMetricsResponse>('GET', `/factory/${encodeURIComponent(factory)}/metrics`, { query }),
  };

  readonly tasks = {
    list: (factory: string, query: { stage?: W.FactoryTask['stage'] | W.FactoryTask['stage'][]; q?: string; limit?: number } = {}) =>
      this.paginate<W.FactoryTask>(`/factory/${encodeURIComponent(factory)}/tasks`, 'tasks', query),
    /** The task with its runs, thread, open questions and artifacts. */
    get: (taskUid: string) => this.request<W.TaskDetail>('GET', `/app/tasks/${encodeURIComponent(taskUid)}`),
    cancel: (factory: string, taskUid: string) => this.request<unknown>('POST', `/factory/${encodeURIComponent(factory)}/tasks/${encodeURIComponent(taskUid)}/cancel`),
  };

  readonly runs = {
    /** Runs one agent with a prompt, outside its factory's pipeline. */
    start: (req: W.RunAgentRequest) => this.request<W.RunAgentResponse>('POST', '/agent/runs', { body: req }),
    get: (runId: string) => this.request<W.RunItem>('GET', `/agent/runs/${encodeURIComponent(runId)}`),
    list: (query: { state?: W.RunState | W.RunState[]; name?: string; limit?: number; ancestor_run_id?: string } = {}) => this.paginate<W.RunItem>('/agent/runs', 'runs', query),
    followUp: (runId: string, message: string) => this.request<W.RunFollowupResponse>('POST', `/agent/runs/${encodeURIComponent(runId)}/followups`, { body: { message } satisfies W.RunFollowupRequest }),
    cancel: (runId: string) => this.request<unknown>('POST', `/agent/runs/${encodeURIComponent(runId)}/cancel`),
    interrupt: (runId: string) => this.request<unknown>('POST', `/agent/runs/${encodeURIComponent(runId)}/interrupt`),
    /**
     * Polls until the run has ended, or (by default) until it is waiting on a person, which a
     * program usually has to act on. Throws when `timeoutMs` passes first.
     */
    wait: async (runId: string, o: { intervalMs?: number; timeoutMs?: number; untilBlocked?: boolean; signal?: AbortSignal } = {}): Promise<W.RunItem> => {
      const deadline = Date.now() + (o.timeoutMs ?? 30 * 60_000);
      for (;;) {
        const run = await this.runs.get(runId);
        if (TERMINAL.includes(run.state) || (o.untilBlocked !== false && run.state === 'BLOCKED')) return run;
        if (Date.now() > deadline) throw new FactoryConnectionError(`run ${runId} was still ${run.state} when the wait timed out`);
        await sleep(o.intervalMs ?? 2000, o.signal);
      }
    },
  };

  readonly inbox = {
    /** What is waiting on a person: `mine` (the default) or the whole team's. */
    list: (query: { scope?: 'mine' | 'team'; factory_uid?: string } = {}) => this.paginate<W.FactoryInboxItem>('/factory-inbox', 'items', query),
    /** Answers a question, or approves or sends back a spec or a pull request. */
    resolve: (notificationUid: string, req: W.ResolveNotificationRequest) => this.request<unknown>('POST', `/app/notifications/${encodeURIComponent(notificationUid)}/resolve`, { body: req }),
  };

  readonly schedules = {
    list: () => this.request<W.ListScheduledAgentsResponse>('GET', '/agent/schedules').then((r) => r.schedules),
    create: (req: W.ScheduledAgentRequest) => this.request<W.ScheduledAgentItem>('POST', '/agent/schedules', { body: req }),
    update: (id: string, req: W.ScheduledAgentRequest) => this.request<W.ScheduledAgentItem>('PUT', `/agent/schedules/${encodeURIComponent(id)}`, { body: req }),
    pause: (id: string) => this.request<W.ScheduledAgentItem>('POST', `/agent/schedules/${encodeURIComponent(id)}/pause`),
    resume: (id: string) => this.request<W.ScheduledAgentItem>('POST', `/agent/schedules/${encodeURIComponent(id)}/resume`),
    delete: (id: string) => this.request<void>('DELETE', `/agent/schedules/${encodeURIComponent(id)}`),
  };

  readonly agents = {
    list: (factoryUid?: string) => this.request<{ agents: W.AgentResponse[] }>('GET', '/agent/identities', { query: { factory_uid: factoryUid } }).then((r) => r.agents),
    create: (req: W.AgentWriteRequest) => this.request<W.AgentResponse>('POST', '/agent/identities', { body: req }),
    update: (uid: string, req: W.AgentWriteRequest) => this.request<W.AgentResponse>('PUT', `/agent/identities/${encodeURIComponent(uid)}`, { body: req }),
    delete: (uid: string) => this.request<void>('DELETE', `/agent/identities/${encodeURIComponent(uid)}`),
  };
}
