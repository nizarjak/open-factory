/**
 * The store on Postgres, for deployments where the control plane's state must not live on one
 * machine's disk. Same shape as the SQLite store: a table per collection holding each document
 * as JSON, with the fields that are filtered on copied into indexed columns.
 *
 * `postgres://…` connects to a server with `pg`. `pglite://<dir>` (or `pglite://memory`) runs
 * Postgres inside this process (PGlite), which is what the tests use.
 *
 * Documents are updated read-modify-write, as in the SQLite store: run one control plane
 * against a database. Workers scale out; claiming work is a single atomic statement.
 */
import type { NewRunEvent, RunEvent } from './types.js';
import { COLLECTIONS, type Collection, type Filter, type ListOptions, type RunRecord, type ScoreRecord, type Store, type WorkerTraits, now } from './store.js';

/** What both drivers offer. */
interface Sql {
  query<R = any>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

class PgCollection<T extends { id: string }> implements Collection<T> {
  constructor(private sql: Sql, private table: string, private cols: readonly string[]) {}

  async init(): Promise<void> {
    const cols = this.cols.map((c) => `, "${c}" TEXT`).join('');
    await this.sql.query(`CREATE TABLE IF NOT EXISTS ${this.table} (seq BIGSERIAL PRIMARY KEY, id TEXT UNIQUE NOT NULL${cols}, data JSONB NOT NULL)`);
    for (const c of this.cols) {
      // A column added after the table was created is filled from the stored documents.
      await this.sql.query(`ALTER TABLE ${this.table} ADD COLUMN IF NOT EXISTS "${c}" TEXT`);
      await this.sql.query(`UPDATE ${this.table} SET "${c}" = data->>'${c}' WHERE "${c}" IS NULL AND data ? '${c}'`);
      await this.sql.query(`CREATE INDEX IF NOT EXISTS "${this.table}_${c}" ON ${this.table} ("${c}")`);
    }
  }
  private colValues(doc: T): (string | null)[] {
    return this.cols.map((c) => {
      const v = (doc as Record<string, unknown>)[c];
      return v === undefined || v === null ? null : String(v);
    });
  }
  async insert(doc: T) {
    const names = ['id', ...this.cols.map((c) => `"${c}"`), 'data'];
    await this.sql.query(`INSERT INTO ${this.table} (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, [doc.id, ...this.colValues(doc), JSON.stringify(doc)]);
    return doc;
  }
  async get(id: string) {
    return (await this.sql.query<{ data: T }>(`SELECT data FROM ${this.table} WHERE id = $1`, [id])).rows[0]?.data;
  }
  async update(id: string, patch: Partial<T>) {
    const cur = await this.get(id);
    if (!cur) throw new Error(`${this.table}: ${id} not found`);
    const next = { ...cur, ...patch } as T;
    for (const k of Object.keys(next) as (keyof T)[]) if (next[k] === undefined) delete next[k];
    const sets = [...this.cols.map((c, i) => `"${c}" = $${i + 1}`), `data = $${this.cols.length + 1}`].join(', ');
    await this.sql.query(`UPDATE ${this.table} SET ${sets} WHERE id = $${this.cols.length + 2}`, [...this.colValues(next), JSON.stringify(next), id]);
    return next;
  }
  async list(filter: Filter<T> = {}, opts: ListOptions = {}) {
    const where: string[] = [];
    const params: string[] = [];
    for (const [k, v] of Object.entries(filter)) {
      if (v === undefined) continue;
      if (!this.cols.includes(k)) throw new Error(`${this.table}: "${k}" is not an indexed column`);
      const vals = (Array.isArray(v) ? v : [v]) as unknown[];
      if (vals.length === 0) return [];
      where.push(`"${k}" IN (${vals.map((x) => (params.push(String(x)), `$${params.length}`)).join(', ')})`);
    }
    const text = `SELECT data FROM ${this.table}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY seq ${opts.desc ? 'DESC' : 'ASC'}${opts.limit ? ` LIMIT ${Math.floor(opts.limit)}` : ''}`;
    return (await this.sql.query<{ data: T }>(text, params)).rows.map((r) => r.data);
  }
  async delete(id: string) {
    await this.sql.query(`DELETE FROM ${this.table} WHERE id = $1`, [id]);
  }
}

type Collections = { [K in keyof typeof COLLECTIONS]: Store[K] };

export class PgStore implements Store {
  declare tasks: Store['tasks']; declare runs: Store['runs']; declare thread: Store['thread']; declare attention: Store['attention']; declare artifacts: Store['artifacts'];
  declare scores: Store['scores']; declare benchmarks: Store['benchmarks']; declare trials: Store['trials']; declare improvements: Store['improvements'];
  declare deliveries: Store['deliveries']; declare fires: Store['fires']; declare inbox: Store['inbox']; declare users: Store['users']; declare roles: Store['roles'];
  declare reads: Store['reads']; declare branches: Store['branches']; declare syncs: Store['syncs']; declare secrets: Store['secrets']; declare apiKeys: Store['apiKeys'];
  declare audit: Store['audit']; declare otherPulls: Store['otherPulls']; declare memoryStores: Store['memoryStores']; declare memoryAttachments: Store['memoryAttachments']; declare memories: Store['memories'];

  private constructor(private sql: Sql, private end: () => Promise<void> | void) {}

  /** Opens the database behind a `postgres://` or `pglite://` address and creates what is missing. */
  static async open(url: string): Promise<PgStore> {
    let store: PgStore;
    if (url.startsWith('pglite://')) {
      const { PGlite } = await import('@electric-sql/pglite');
      const where = url.slice('pglite://'.length);
      const db = new PGlite(where && where !== 'memory' ? where : undefined);
      store = new PgStore(db as unknown as Sql, () => db.close());
    } else {
      const pg = await import('pg');
      const pool = new (pg.default?.Pool ?? pg.Pool)({ connectionString: url, max: 10 });
      store = new PgStore(pool as unknown as Sql, () => pool.end());
    }
    await store.init();
    return store;
  }

  private async init(): Promise<void> {
    for (const [name, def] of Object.entries(COLLECTIONS)) {
      const c = new PgCollection<{ id: string }>(this.sql, def.table, def.cols);
      await c.init();
      (this as unknown as Record<string, unknown>)[name as keyof Collections] = c;
    }
    await this.sql.query('CREATE TABLE IF NOT EXISTS run_events (id BIGSERIAL PRIMARY KEY, "runId" TEXT NOT NULL, data JSONB NOT NULL)');
    await this.sql.query('CREATE INDEX IF NOT EXISTS run_events_run ON run_events ("runId", id)');
    await this.sql.query('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }

  async appendEvents(runId: string, events: NewRunEvent[]) {
    const out: RunEvent[] = [];
    // One statement per batch keeps the ids in the order the events were given.
    for (const e of events) {
      const body = { ...e, ts: e.ts ?? now() };
      const { rows } = await this.sql.query<{ id: string }>('INSERT INTO run_events ("runId", data) VALUES ($1, $2) RETURNING id', [runId, JSON.stringify(body)]);
      out.push({ ...body, id: Number(rows[0].id), runId } as RunEvent);
    }
    return out;
  }
  async listEvents(runId: string, sinceId = 0) {
    const { rows } = await this.sql.query<{ id: string; data: object }>('SELECT id, data FROM run_events WHERE "runId" = $1 AND id > $2 ORDER BY id', [runId, sinceId]);
    return rows.map((r) => ({ ...r.data, id: Number(r.id), runId }) as RunEvent);
  }
  async deleteEvents(runId: string) {
    await this.sql.query('DELETE FROM run_events WHERE "runId" = $1', [runId]);
  }

  // Claiming is one statement, so two workers asking at once never get the same row.
  async claimRun(workerId: string, w: WorkerTraits = {}) {
    const ts = now();
    const { rows } = await this.sql.query<{ data: RunRecord }>(
      `UPDATE runs SET state = 'INPROGRESS',
              data = (data - 'endedAt') || jsonb_build_object('state', 'INPROGRESS', 'workerId', $1::text, 'updatedAt', $2::text, 'startedAt', COALESCE(data->>'startedAt', $2::text))
        WHERE id = (SELECT id FROM runs WHERE state = 'QUEUED' AND ("workerHost" IS NULL OR "workerHost" = $3) AND ("runnerOs" IS NULL OR "runnerOs" = $4) ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING data`,
      [workerId, ts, w.host ?? '', w.os ?? ''],
    );
    return rows[0]?.data;
  }
  async claimScore() {
    const { rows } = await this.sql.query<{ data: ScoreRecord }>(
      `UPDATE scores SET state = 'RUNNING', data = data || jsonb_build_object('state', 'RUNNING')
        WHERE id = (SELECT id FROM scores WHERE state = 'PENDING' ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING data`,
    );
    return rows[0]?.data;
  }

  async getKv(key: string) {
    return (await this.sql.query<{ value: string }>('SELECT value FROM kv WHERE key = $1', [key])).rows[0]?.value;
  }
  async setKv(key: string, value: string) {
    await this.sql.query('INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
  }
  async deleteKv(key: string) {
    await this.sql.query('DELETE FROM kv WHERE key = $1', [key]);
  }
  async listKv(prefix: string) {
    const { rows } = await this.sql.query<{ key: string; value: string }>('SELECT key, value FROM kv WHERE left(key, $1) = $2', [prefix.length, prefix]);
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }
  close() {
    void this.end();
  }
}
