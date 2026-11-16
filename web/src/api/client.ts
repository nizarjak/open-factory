/** Low-level fetch wrapper: base path, query strings, bearer auth, uniform errors. */
import type { Diagnostic } from '../types';
import { auth } from './auth';

export const API_BASE = '/api/v1';

export type QueryParams = Record<string, string | number | boolean | null | undefined>;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Parsed response body, when there was one (e.g. `diagnostics` on a 422). */
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** Definition problems attached to a 422 response (nothing was written), if any. */
export function diagnosticsOf(error: ApiError | undefined | null): Diagnostic[] {
  const list = (error?.body as { diagnostics?: unknown } | undefined)?.diagnostics;
  if (!Array.isArray(list)) return [];
  return list.filter((d): d is Diagnostic => !!d && typeof d === 'object' && typeof (d as Diagnostic).message === 'string');
}

export function toApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  if (e instanceof Error) return new ApiError(0, 'client_error', e.message);
  return new ApiError(0, 'client_error', String(e));
}

/** Builds `/api/v1/<path>?<query>`, dropping empty query values. */
export function buildUrl(path: string, query?: QueryParams): string {
  const params = new URLSearchParams();
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      params.set(k, String(v));
    }
  }
  const qs = params.toString();
  return `${API_BASE}${path}${qs ? `?${qs}` : ''}`;
}

export interface RequestOptions {
  query?: QueryParams;
  body?: unknown;
  signal?: AbortSignal;
}

export async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const key = auth.getKey();
  if (key) headers.Authorization = `Bearer ${key}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(buildUrl(path, opts.query), {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    throw new ApiError(0, 'network', 'Could not reach the server. Is `wf dev` running?');
  }

  const text = await res.text().catch(() => '');
  let body: unknown;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
  }

  if (!res.ok) {
    if (res.status === 401) auth.requireKey();
    const err = (body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    const code = typeof err?.code === 'string' ? err.code : `http_${res.status}`;
    const message =
      typeof err?.message === 'string' && err.message
        ? err.message
        : res.status === 401
          ? 'This server requires an API key.'
          : res.status >= 502 && res.status <= 504
            ? 'The server is not responding. Is `wf dev` running?'
            : `Request failed (${res.status} ${res.statusText || 'error'}).`;
    throw new ApiError(res.status, code, message, body);
  }

  if (res.status === 204 || !text) return undefined as T;
  if (body === undefined) {
    throw new ApiError(res.status, 'bad_response', 'The server sent a response that is not JSON.');
  }
  return body as T;
}
