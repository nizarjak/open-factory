/**
 * Persistence. Everything the control plane keeps lives behind `Store`, so the SQLite
 * implementation used locally can be swapped for Postgres in the cloud. Entities are
 * stored as JSON documents next to the few columns that are filtered on.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Artifact, AttentionItem, AutomationFire, BenchmarkConfiguration, BenchmarkRun, BenchmarkRunState, NewRunEvent, Run, RunEvent, Score,
  SelfImprovementRun, ThreadMessage, TrialState, WebhookDelivery, WorkItem,
} from './types.js';

export const newId = (prefix: string) => `${prefix}_${randomBytes(6).toString('hex')}`;
export const now = () => new Date().toISOString();

/** A run as stored: the public Run plus the bearer token its agent uses to call factory tools. */
export interface RunRecord extends Run {
  token: string;
  /** Automation whose execution overrides apply to this run. */
  automation?: string;
  /** Benchmark configuration: harness/model per agent name, inherited by every run in the tree. */
  pins?: Record<string, { harness?: string; model: string; effort?: string }>;
  /** Starting commit per `owner/name` repository (benchmark tasks). */
  refs?: Record<string, string>;
  /** Set on the root run of a benchmark trial. */
  trialId?: string;
}

/** Everything a judge needs, copied at dispatch time so later edits never change a pending or past score. */
export interface ScorerSpec {
  name: string;
  kind: 'user' | 'benchmark_task_correctness';
  rubric: string;
  labels: { value: string; description?: string; score: number }[];
  passingScore: number;
  model: string;
  includeDescendants: boolean;
}
export interface ScoreRecord extends Score {
  spec: ScorerSpec;
}

/** Stored form of a benchmark run: launch settings frozen at launch; progress and results are derived on read. */
export interface BenchmarkRecord {
  id: string;
  factoryUid: string;
  suite: string;
  suiteName: string;
  displayName?: string;
  agent: string;
  state: BenchmarkRunState;
  configurations: BenchmarkConfiguration[];
  repetitionCount: number;
  scorerSelection: BenchmarkRun['scorerSelection'];
  /** Correctness is built per task from its success criteria; these are the user scorers. */
  scorerSpecs: (ScorerSpec & { agents: string[]; task: boolean })[];
  correctnessModel: string;
  tasks: BenchmarkRun['tasks'];
  incompleteReason?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface TrialRecord {
  id: string;
  benchmarkRunId: string;
  factoryUid: string;
  configuration: string;
  task: string;
  taskTitle: string;
  repetitionIndex: number;
  runId: string;
  workItemId: string;
  state: TrialState;
  error?: string;
  wallTimeS?: number;
  diff?: string;
  /** True once the trial's scoring pairs have been created. */
  scoringStarted?: boolean;
}

export interface InboxMessage {
  id: string;
  runId: string;
  /** Rendered to the agent as `[sender] text`. */
  sender: string;
  text: string;
  createdAt: string;
  consumed: 0 | 1;
}

type Value = string | number | null;
export type Filter<T> = { [K in keyof T]?: T[K] | T[K][] };
export interface ListOptions { limit?: number; desc?: boolean }

export interface Collection<T extends { id: string }> {
  insert(doc: T): Promise<T>;
  get(id: string): Promise<T | undefined>;
  update(id: string, patch: Partial<T>): Promise<T>;
  list(filter?: Filter<T>, opts?: ListOptions): Promise<T[]>;
  delete(id: string): Promise<void>;
}

export interface Store {
  workItems: Collection<WorkItem>;
  runs: Collection<RunRecord>;
  thread: Collection<ThreadMessage>;
  attention: Collection<AttentionItem>;
  artifacts: Collection<Artifact>;
  scores: Collection<ScoreRecord>;
  benchmarks: Collection<BenchmarkRecord>;
  trials: Collection<TrialRecord>;
  improvements: Collection<SelfImprovementRun>;
  deliveries: Collection<WebhookDelivery>;
  fires: Collection<AutomationFire>;
  inbox: Collection<InboxMessage>;
  appendEvents(runId: string, events: NewRunEvent[]): Promise<RunEvent[]>;
  listEvents(runId: string, sinceId?: number): Promise<RunEvent[]>;
  /** Atomically moves the oldest QUEUED run to INPROGRESS for `workerId`. */
  claimRun(workerId: string): Promise<RunRecord | undefined>;
  /** Atomically moves the oldest PENDING score to RUNNING. */
  claimScore(): Promise<ScoreRecord | undefined>;
  getKv(key: string): Promise<string | undefined>;
  setKv(key: string, value: string): Promise<void>;
  close(): void;
}

class SqliteCollection<T extends { id: string }> implements Collection<T> {
  constructor(private db: DatabaseSync, private table: string, private cols: (keyof T & string)[]) {
    const colDefs = cols.map((c) => `"${c}"`).join(', ');
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL${colDefs ? ', ' + colDefs : ''}, data TEXT NOT NULL)`);
    // Columns added after a database was created are filled from the stored documents.
    const existing = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    for (const c of cols) {
      if (existing.has(c)) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN "${c}"`);
      db.exec(`UPDATE ${table} SET "${c}" = json_extract(data, '$.${c}')`);
    }
    for (const c of cols) db.exec(`CREATE INDEX IF NOT EXISTS ${table}_${c} ON ${table} ("${c}")`);
  }
  private colValues(doc: T): Value[] {
    return this.cols.map((c) => {
      const v = (doc as Record<string, unknown>)[c];
      return v === undefined || v === null ? null : typeof v === 'number' ? v : String(v);
    });
  }
  async insert(doc: T) {
    const names = ['id', ...this.cols.map((c) => `"${c}"`), 'data'];
    this.db.prepare(`INSERT INTO ${this.table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(doc.id, ...this.colValues(doc), JSON.stringify(doc));
    return doc;
  }
  async get(id: string) {
    const row = this.db.prepare(`SELECT data FROM ${this.table} WHERE id = ?`).get(id) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as T) : undefined;
  }
  async update(id: string, patch: Partial<T>) {
    const cur = await this.get(id);
    if (!cur) throw new Error(`${this.table}: ${id} not found`);
    const next = { ...cur, ...patch } as T;
    for (const k of Object.keys(next) as (keyof T)[]) if (next[k] === undefined) delete next[k];
    const sets = [...this.cols.map((c) => `"${c}" = ?`), 'data = ?'].join(', ');
    this.db.prepare(`UPDATE ${this.table} SET ${sets} WHERE id = ?`).run(...this.colValues(next), JSON.stringify(next), id);
    return next;
  }
  async list(filter: Filter<T> = {}, opts: ListOptions = {}) {
    const where: string[] = [];
    const params: Value[] = [];
    for (const [k, v] of Object.entries(filter)) {
      if (v === undefined) continue;
      if (!this.cols.includes(k as keyof T & string)) throw new Error(`${this.table}: "${k}" is not an indexed column`);
      const vals = (Array.isArray(v) ? v : [v]) as Value[];
      if (vals.length === 0) return [];
      where.push(`"${k}" IN (${vals.map(() => '?').join(', ')})`);
      params.push(...vals.map((x) => (typeof x === 'number' ? x : String(x))));
    }
    const sql = `SELECT data FROM ${this.table}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY seq ${opts.desc ? 'DESC' : 'ASC'}${opts.limit ? ` LIMIT ${Math.floor(opts.limit)}` : ''}`;
    return (this.db.prepare(sql).all(...params) as { data: string }[]).map((r) => JSON.parse(r.data) as T);
  }
  async delete(id: string) {
    this.db.prepare(`DELETE FROM ${this.table} WHERE id = ?`).run(id);
  }
}

export class SqliteStore implements Store {
  private db: DatabaseSync;
  workItems; runs; thread; attention; artifacts; scores; benchmarks; trials; improvements; deliveries; fires; inbox;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    const c = <T extends { id: string }>(table: string, cols: (keyof T & string)[]) => new SqliteCollection<T>(this.db, table, cols);
    this.workItems = c<WorkItem>('work_items', ['factoryUid', 'stage', 'ticketRef']);
    this.runs = c<RunRecord>('runs', ['factoryUid', 'workItemId', 'parentRunId', 'state', 'token', 'trialId']);
    this.thread = c<ThreadMessage>('thread', ['workItemId']);
    this.attention = c<AttentionItem>('attention', ['factoryUid', 'workItemId', 'runId', 'status']);
    this.artifacts = c<Artifact>('artifacts', ['factoryUid', 'workItemId', 'url']);
    this.scores = c<ScoreRecord>('scores', ['factoryUid', 'runId', 'scorer', 'state', 'trialId', 'benchmarkRunId']);
    this.benchmarks = c<BenchmarkRecord>('benchmarks', ['factoryUid', 'suite', 'state']);
    this.trials = c<TrialRecord>('trials', ['benchmarkRunId', 'runId', 'factoryUid', 'state']);
    this.improvements = c<SelfImprovementRun>('improvements', ['factoryUid']);
    this.deliveries = c<WebhookDelivery>('deliveries', ['factoryUid', 'webhook', 'deliveryId']);
    this.fires = c<AutomationFire>('fires', ['factoryUid', 'automation']);
    this.inbox = c<InboxMessage>('inbox', ['runId', 'consumed']);
    this.db.exec('CREATE TABLE IF NOT EXISTS run_events (id INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL, data TEXT NOT NULL)');
    this.db.exec('CREATE INDEX IF NOT EXISTS run_events_run ON run_events (runId, id)');
    this.db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }

  async appendEvents(runId: string, events: NewRunEvent[]) {
    const stmt = this.db.prepare('INSERT INTO run_events (runId, data) VALUES (?, ?)');
    return events.map((e) => {
      const body = { ...e, ts: e.ts ?? now() };
      const res = stmt.run(runId, JSON.stringify(body));
      return { ...body, id: Number(res.lastInsertRowid), runId } as RunEvent;
    });
  }
  async listEvents(runId: string, sinceId = 0) {
    const rows = this.db.prepare('SELECT id, data FROM run_events WHERE runId = ? AND id > ? ORDER BY id').all(runId, sinceId) as { id: number; data: string }[];
    return rows.map((r) => ({ ...JSON.parse(r.data), id: r.id, runId }) as RunEvent);
  }

  // node:sqlite is synchronous, so select-then-update cannot interleave within one process.
  // A Postgres implementation should use SELECT ... FOR UPDATE SKIP LOCKED here.
  async claimRun(workerId: string) {
    const row = this.db.prepare(`SELECT id FROM runs WHERE state = 'QUEUED' ORDER BY seq LIMIT 1`).get() as { id: string } | undefined;
    if (!row) return undefined;
    const cur = (await this.runs.get(row.id))!;
    return this.runs.update(row.id, { state: 'INPROGRESS', workerId, startedAt: cur.startedAt ?? now(), updatedAt: now(), endedAt: undefined });
  }
  async claimScore() {
    const row = this.db.prepare(`SELECT id FROM scores WHERE state = 'PENDING' ORDER BY seq LIMIT 1`).get() as { id: string } | undefined;
    return row ? this.scores.update(row.id, { state: 'RUNNING' }) : undefined;
  }

  async getKv(key: string) {
    return (this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }
  async setKv(key: string, value: string) {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
  close() {
    this.db.close();
  }
}
