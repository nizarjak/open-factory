/** HTTP plumbing shared by the route modules: problem+json errors, cursor pagination and query parsing. */
import type { Context } from 'hono';
import type { ApiErrorBody, PageInfo } from '../api/types.js';
import { ApiError } from '../core/engine.js';

const TITLES: Record<string, string> = {
  invalid_request: 'Invalid request', resource_not_found: 'Resource not found', conflict: 'Conflict', authentication_required: 'Authentication required',
  not_authorized: 'Not authorized', operation_not_supported: 'Operation not supported', feature_not_available: 'Feature not available',
  integration_not_configured: 'Integration not configured', integration_disabled: 'Integration disabled', resource_unavailable: 'Resource unavailable',
  budget_exceeded: 'Budget exceeded', invalid_definition: 'Invalid definition', internal_error: 'Internal error',
};

/** RFC 7807 body in the shape of Warp's `Error` schema. */
export function problemBody(err: ApiError, instance: string): ApiErrorBody {
  // An invalid definition is Warp's `invalid_request`; the validation problems ride along as an extension member.
  const code = err.code === 'invalid_definition' ? 'invalid_request' : err.code;
  const title = TITLES[code] ?? 'Error';
  const body: ApiErrorBody = {
    type: `https://docs.warp.dev/factories/api-and-sdk/troubleshooting/errors/${code.replace(/_/g, '-')}`,
    title, status: err.status, detail: err.message, instance, error: `${title}: ${err.message}`, retryable: err.status >= 500 || err.status === 409 && err.retryable === true,
  };
  if (err.reason) body.reason = err.reason;
  if (err.code === 'invalid_definition' && Array.isArray(err.details)) body.diagnostics = err.details as ApiErrorBody['diagnostics'];
  return body;
}

export const bad = (message: string): never => {
  throw new ApiError(400, 'invalid_request', message);
};
export const need = <T>(v: T | undefined | null, what: string): T => {
  if (v === undefined || v === null) throw new ApiError(404, 'resource_not_found', `${what} not found`);
  return v;
};

// ---------------------------------------------------------------- query parameters

/** A repeatable query parameter (`?stage=A&stage=B`); comma-separated values are accepted too. */
export function many(c: Context, name: string): string[] {
  return (c.req.queries(name) ?? []).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
}
export function oneOf<T extends string>(c: Context, name: string, allowed: readonly T[], fallback: T): T;
export function oneOf<T extends string>(c: Context, name: string, allowed: readonly T[]): T | undefined;
export function oneOf<T extends string>(c: Context, name: string, allowed: readonly T[], fallback?: T): T | undefined {
  const v = c.req.query(name);
  if (v === undefined || v === '') return fallback;
  if (!allowed.includes(v as T)) bad(`\`${name}\` must be one of ${allowed.join(', ')}`);
  return v as T;
}
export function manyOf<T extends string>(c: Context, name: string, allowed: readonly T[]): T[] {
  const vs = many(c, name);
  for (const v of vs) if (!allowed.includes(v as T)) bad(`\`${name}\` must be one of ${allowed.join(', ')}`);
  return vs as T[];
}
export function flag(c: Context, name: string): boolean {
  const v = c.req.query(name);
  if (v === undefined || v === '') return false;
  if (v !== 'true' && v !== 'false') bad(`\`${name}\` must be true or false`);
  return v === 'true';
}
/** An RFC 3339 timestamp, normalised to the ISO form records are stored in. */
export function time(c: Context, name: string): string | undefined {
  const v = c.req.query(name);
  if (!v) return undefined;
  const t = Date.parse(v);
  if (Number.isNaN(t)) bad(`\`${name}\` must be an RFC 3339 timestamp`);
  return new Date(t).toISOString();
}
export async function json<T = Record<string, any>>(c: Context): Promise<T> {
  const text = await c.req.text();
  if (!text.trim()) return {} as T;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return bad('the request body is not valid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('the request body must be a JSON object');
  return body as T;
}

// ---------------------------------------------------------------- pagination

export interface PageOptions<T> {
  c: Context;
  /** Field name, part of the cursor so a cursor cannot be replayed under another sort. */
  sortBy: string;
  desc: boolean;
  key(item: T): string | number;
  id(item: T): string;
  defaultLimit?: number;
  maxLimit?: number;
}

/**
 * Keyset pagination over an in-memory list: sorts by `key` (ties broken by id) and returns the
 * page after `cursor`. Cursors are opaque and valid only for the sort they were issued under.
 */
export function paginate<T>(items: T[], o: PageOptions<T>): { items: T[]; page_info: PageInfo } {
  const max = o.maxLimit ?? 100;
  const raw = o.c.req.query('limit');
  const limit = raw === undefined || raw === '' ? o.defaultLimit ?? 50 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) bad(`\`limit\` must be an integer between 1 and ${max}`);
  const sort = `${o.sortBy}:${o.desc ? 'desc' : 'asc'}`;
  const cmp = (a: [string | number, string], b: [string | number, string]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  const keyed = items.map((item) => ({ item, k: [o.key(item), o.id(item)] as [string | number, string] }));
  keyed.sort((a, b) => (o.desc ? cmp(b.k, a.k) : cmp(a.k, b.k)));

  let start = 0;
  const cursor = o.c.req.query('cursor');
  if (cursor) {
    let at: { s: string; k: string | number; i: string };
    try {
      at = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    } catch {
      return bad('`cursor` is not a cursor returned by this endpoint');
    }
    if (at?.s !== sort || at.i === undefined) bad('`cursor` was issued under a different sort; restart the listing without it');
    const pos: [string | number, string] = [at.k, at.i];
    start = keyed.findIndex((x) => (o.desc ? cmp(x.k, pos) < 0 : cmp(x.k, pos) > 0));
    if (start < 0) start = keyed.length;
  }
  const slice = keyed.slice(start, start + limit);
  const more = start + limit < keyed.length;
  const last = slice.at(-1);
  return {
    items: slice.map((x) => x.item),
    page_info: more && last ? { has_next_page: true, next_cursor: Buffer.from(JSON.stringify({ s: sort, k: last.k[0], i: last.k[1] })).toString('base64url') } : { has_next_page: false },
  };
}

/** ISO 8601 duration for a number of milliseconds (`PT2M30S`). */
export function isoDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `PT${h ? `${h}H` : ''}${m ? `${m}M` : ''}${s || (!h && !m) ? `${s}S` : ''}`;
}
