/**
 * Persistence. Everything the control plane keeps lives behind `Store`, so the SQLite
 * implementation used locally can be swapped for Postgres in the cloud. Entities are
 * stored as JSON documents next to the few columns that are filtered on.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Artifact, AttentionItem, AutomationFire, BenchmarkConfiguration, BenchmarkRun, BenchmarkRunState, NewRunEvent, Run, RunEvent, Score,
  Principal, SelfImprovementRun, ThreadMessage, TrialState, WebhookDelivery, Task,
} from './types.js';

export const newId = (prefix: string) => `${prefix}_${randomBytes(6).toString('hex')}`;
export const newUuid = () => randomUUID();
const SCHEMA_VERSION = 2;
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
  /** The worker pool that must run this; absent: any worker. */
  workerHost?: string;
  /** The operating system the run's runner asks for; absent: any. */
  runnerOs?: string;
  /** When the run's transcript was removed under the team's retention policy. */
  purgedAt?: string;
  /** Name of the model router that decides this run's model on its first turn; cleared once it has. */
  router?: string;
  /** A person asked to stop the turn in progress; cleared when the worker picks it up. */
  interruptRequested?: boolean;
  /** Set when the run was dispatched against a non-production branch of the definition. */
  configSource?: { branch: string; branchUid: string; sourceGeneration: string };
}

/** A team member. Local servers start with one: the owner. */
export interface UserRecord {
  id: string;
  displayName: string;
  email?: string;
  /** Team admins hold the ADMIN factory role everywhere; it cannot be assigned. */
  admin: boolean;
  /** An identity for automation rather than a person. */
  serviceAccount?: boolean;
  createdAt: string;
}

/** A key a user or service account signs requests with. Only its hash is stored. */
export interface ApiKeyRecord {
  id: string;
  userUid: string;
  name: string;
  hash: string;
  /** First characters of the token, to tell keys apart. */
  prefix: string;
  createdAt: string;
  lastUsedAt?: string;
}

/** One change someone made through the API. Request bodies are not kept. */
export interface AuditRecord {
  id: string;
  ts: string;
  actorUid: string;
  actorName?: string;
  actorType: string;
  method: string;
  path: string;
  status: number;
  factoryUid?: string;
}

/** A pull request in a factory's repository that the factory did not open. Kept only to count what merges. */
export interface OtherPullRecord {
  /** The pull request's URL. */
  id: string;
  /** `owner/name`, lowercase. */
  repo: string;
  number: number;
  author?: string;
  openedAt: string;
  mergedAt?: string;
  closedAt?: string;
}

/** What decides which runs a worker may take: the pool it belongs to and the operating system it runs on. */
export interface WorkerTraits { host?: string; os?: string }

/** A factory permission role assigned to a user: on one factory, or team-wide when `factoryUid` is `*`. */
export interface RoleRecord {
  /** `<factoryUid|*>:<userUid>`. */
  id: string;
  factoryUid: string;
  userUid: string;
  role: 'USER' | 'EDITOR';
  updatedAt: string;
}

/** Per-user read state of a notification. */
export interface ReadRecord {
  /** `<notificationUid>:<userUid>`. */
  id: string;
  notificationUid: string;
  userUid: string;
  readAt: string;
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
  /** Set when the judge works as an agent, with these secrets and MCP servers. */
  agent?: JudgeAgent;
}
/** Present on a scorer that declares secrets, MCP servers or a runner: its judge is an agent with tools. */
export interface JudgeAgent { secrets: string[]; mcpServers: Record<string, unknown>; runner?: string }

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
  /** Frozen at launch. Absent on runs recorded before it was. */
  scopeMode?: 'agent' | 'task';
  createdBy?: Principal;
  state: BenchmarkRunState;
  configurations: BenchmarkConfiguration[];
  repetitionCount: number;
  scorerSelection: BenchmarkRun['scorerSelection'];
  /** Correctness is built per task from its success criteria; these are the user scorers. */
  scorerSpecs: (ScorerSpec & { agents: string[]; task: boolean })[];
  correctnessModel: string;
  tasks: BenchmarkRun['tasks'];
  /** Per task slug: previously accepted work every scorer is shown as a guideline. Never shown to the agent. */
  references?: Record<string, string>;
  /** The written summary of a finished run. */
  narrative?: { state: 'PENDING' | 'RUNNING' | 'DONE' | 'ERROR'; text?: string };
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
  taskId: string;
  state: TrialState;
  error?: string;
  wallTimeS?: number;
  diff?: string;
  /** True once the trial's scoring pairs have been created. */
  scoringStarted?: boolean;
  /** Earlier attempts that failed and were tried again, oldest first. `runId` is the current attempt. */
  attempts?: { runId: string; taskId: string; error?: string }[];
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

import type { BranchRecord, SyncRecord } from './definitions.js';
import type { MemoryAttachment, MemoryRecord, MemoryStoreRecord } from './memory.js';
import type { SecretRecord } from './secrets.js';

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
  tasks: Collection<Task>;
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
  users: Collection<UserRecord>;
  roles: Collection<RoleRecord>;
  reads: Collection<ReadRecord>;
  branches: Collection<BranchRecord>;
  syncs: Collection<SyncRecord>;
  secrets: Collection<SecretRecord>;
  apiKeys: Collection<ApiKeyRecord>;
  audit: Collection<AuditRecord>;
  otherPulls: Collection<OtherPullRecord>;
  memoryStores: Collection<MemoryStoreRecord>;
  memoryAttachments: Collection<MemoryAttachment>;
  memories: Collection<MemoryRecord>;
  appendEvents(runId: string, events: NewRunEvent[]): Promise<RunEvent[]>;
  listEvents(runId: string, sinceId?: number): Promise<RunEvent[]>;
  /** Removes a run's transcript. */
  deleteEvents(runId: string): Promise<void>;
  /** Atomically moves the oldest QUEUED run this worker may take to INPROGRESS for `workerId`. */
  claimRun(workerId: string, worker?: WorkerTraits): Promise<RunRecord | undefined>;
  /** Atomically moves the oldest PENDING score to RUNNING. */
  claimScore(): Promise<ScoreRecord | undefined>;
  getKv(key: string): Promise<string | undefined>;
  setKv(key: string, value: string): Promise<void>;
  deleteKv(key: string): Promise<void>;
  /** Every key starting with `prefix`, with its value. */
  listKv(prefix: string): Promise<Record<string, string>>;
  close(): void;
}

/** Every collection: its table and the fields that are indexed (and so can be filtered on). */
export const COLLECTIONS = {
  tasks: { table: 'tasks', cols: ['factoryUid', 'stage', 'ticketRef', 'conversationId'] },
  runs: { table: 'runs', cols: ['factoryUid', 'taskId', 'parentRunId', 'rootRunId', 'conversationId', 'state', 'token', 'trialId', 'workerHost', 'runnerOs'] },
  thread: { table: 'thread', cols: ['taskId'] },
  attention: { table: 'attention', cols: ['factoryUid', 'taskId', 'runId', 'status'] },
  artifacts: { table: 'artifacts', cols: ['factoryUid', 'taskId', 'url'] },
  scores: { table: 'scores', cols: ['factoryUid', 'runId', 'scorer', 'state', 'trialId', 'benchmarkRunId'] },
  benchmarks: { table: 'benchmarks', cols: ['factoryUid', 'suite', 'state'] },
  trials: { table: 'trials', cols: ['benchmarkRunId', 'runId', 'factoryUid', 'state'] },
  improvements: { table: 'improvements', cols: ['factoryUid'] },
  deliveries: { table: 'deliveries', cols: ['factoryUid', 'webhook', 'deliveryId'] },
  fires: { table: 'fires', cols: ['factoryUid', 'automation'] },
  inbox: { table: 'inbox', cols: ['runId', 'consumed'] },
  users: { table: 'users', cols: ['email'] },
  roles: { table: 'roles', cols: ['factoryUid', 'userUid'] },
  reads: { table: 'reads', cols: ['notificationUid', 'userUid'] },
  branches: { table: 'branches', cols: ['factoryUid', 'branch'] },
  syncs: { table: 'syncs', cols: ['factoryUid', 'branchUid'] },
  secrets: { table: 'secrets', cols: [] },
  apiKeys: { table: 'api_keys', cols: ['userUid', 'hash'] },
  audit: { table: 'audit', cols: ['actorUid', 'factoryUid'] },
  otherPulls: { table: 'other_pulls', cols: ['repo'] },
  memoryStores: { table: 'memory_stores', cols: ['factoryUid'] },
  memoryAttachments: { table: 'memory_attachments', cols: ['factoryUid', 'storeUid'] },
  memories: { table: 'memories', cols: ['storeUid'] },
} as const satisfies Record<string, { table: string; cols: readonly string[] }>;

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
  tasks; runs; thread; attention; artifacts; scores; benchmarks; trials; improvements; deliveries; fires; inbox; users; roles; reads; branches; syncs; secrets; apiKeys; audit; otherPulls; memoryStores; memoryAttachments; memories;

  constructor(private file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const legacy = this.renameLegacyTables();
    const c = <T extends { id: string }>(def: { table: string; cols: readonly string[] }) => new SqliteCollection<T>(this.db, def.table, def.cols as (keyof T & string)[]);
    this.tasks = c<Task>(COLLECTIONS.tasks);
    this.runs = c<RunRecord>(COLLECTIONS.runs);
    this.thread = c<ThreadMessage>(COLLECTIONS.thread);
    this.attention = c<AttentionItem>(COLLECTIONS.attention);
    this.artifacts = c<Artifact>(COLLECTIONS.artifacts);
    this.scores = c<ScoreRecord>(COLLECTIONS.scores);
    this.benchmarks = c<BenchmarkRecord>(COLLECTIONS.benchmarks);
    this.trials = c<TrialRecord>(COLLECTIONS.trials);
    this.improvements = c<SelfImprovementRun>(COLLECTIONS.improvements);
    this.deliveries = c<WebhookDelivery>(COLLECTIONS.deliveries);
    this.fires = c<AutomationFire>(COLLECTIONS.fires);
    this.inbox = c<InboxMessage>(COLLECTIONS.inbox);
    this.users = c<UserRecord>(COLLECTIONS.users);
    this.roles = c<RoleRecord>(COLLECTIONS.roles);
    this.reads = c<ReadRecord>(COLLECTIONS.reads);
    this.branches = c<BranchRecord>(COLLECTIONS.branches);
    this.syncs = c<SyncRecord>(COLLECTIONS.syncs);
    this.secrets = c<SecretRecord>(COLLECTIONS.secrets);
    this.apiKeys = c<ApiKeyRecord>(COLLECTIONS.apiKeys);
    this.audit = c<AuditRecord>(COLLECTIONS.audit);
    this.otherPulls = c<OtherPullRecord>(COLLECTIONS.otherPulls);
    this.memoryStores = c<MemoryStoreRecord>(COLLECTIONS.memoryStores);
    this.memoryAttachments = c<MemoryAttachment>(COLLECTIONS.memoryAttachments);
    this.memories = c<MemoryRecord>(COLLECTIONS.memories);
    this.db.exec('CREATE TABLE IF NOT EXISTS run_events (id INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL, data TEXT NOT NULL)');
    this.db.exec('CREATE INDEX IF NOT EXISTS run_events_run ON run_events (runId, id)');
    if (legacy || this.hasLegacyDocuments()) this.migrateLegacyDocuments();
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('schema_version', String(SCHEMA_VERSION));
  }

  /** Runs `fn` in one transaction, so an interrupted migration leaves the database as it was. */
  private atomically(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** True while any document still has its schema-1 shape; checked on every start, so a migration cut short is finished. */
  private hasLegacyDocuments(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM runs WHERE json_extract(data, '$.rootRunId') IS NULL OR json_extract(data, '$.conversationId') IS NULL LIMIT 1`).get()
      || !!this.db.prepare(`SELECT 1 FROM tasks WHERE json_extract(data, '$.runId') IS NULL OR json_extract(data, '$.conversationId') IS NULL OR stage IN ('INTAKE', 'HANDOFF') LIMIT 1`).get();
  }

  /**
   * Schema 1 called tasks "work items": a `work_items` table, and a `workItemId` column and
   * document key everywhere else. This brings whatever of that is still present up to date
   * before the collections open their tables. It looks at the database rather than at a version
   * number, so it also finishes a migration that was interrupted. A copy of the database is
   * kept next to it before the first change.
   */
  private renameLegacyTables(): boolean {
    const has = (table: string) => !!this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
    const columns = (table: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((x) => x.name);
    const rows = (table: string) => (this.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    const referring = ['runs', 'thread', 'attention', 'artifacts', 'trials', 'improvements', 'fires'].filter(has);
    const legacyKey = (table: string) => !!this.db.prepare(`SELECT 1 FROM ${table} WHERE json_extract(data, '$.workItemId') IS NOT NULL LIMIT 1`).get();
    if (!has('work_items') && !referring.some((t) => columns(t).includes('workItemId') || legacyKey(t))) return false;

    const backup = `${this.file}.before-tasks.bak`;
    if (this.file !== ':memory:' && !fs.existsSync(backup)) {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      fs.copyFileSync(this.file, backup);
    }
    this.atomically(() => {
      if (has('work_items')) {
        if (has('tasks') && rows('tasks') > 0) throw new Error(`${this.file} has rows in both work_items and tasks; restore ${backup} and start again`);
        this.db.exec('DROP TABLE IF EXISTS tasks');
        for (const ix of this.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'work_items_%'`).all() as { name: string }[]) this.db.exec(`DROP INDEX "${ix.name}"`);
        this.db.exec('ALTER TABLE work_items RENAME TO tasks');
      }
      for (const table of referring) {
        this.db.exec(`UPDATE ${table} SET data = json_remove(json_set(data, '$.taskId', json_extract(data, '$.workItemId')), '$.workItemId') WHERE json_extract(data, '$.workItemId') IS NOT NULL`);
        const cols = columns(table);
        if (!cols.includes('workItemId')) continue;
        this.db.exec(`DROP INDEX IF EXISTS ${table}_workItemId`);
        if (cols.includes('taskId')) {
          // Both columns exist when a newer build opened the table before it was migrated.
          this.db.exec(`ALTER TABLE ${table} DROP COLUMN workItemId`);
          this.db.exec(`UPDATE ${table} SET taskId = json_extract(data, '$.taskId')`);
        } else this.db.exec(`ALTER TABLE ${table} RENAME COLUMN workItemId TO taskId`);
      }
    });
    return true;
  }

  /**
   * Fills in what schema 2 added: Warp's stages, conversation bindings, root runs and the BLOCKED
   * state. Safe to run again: documents that already have a value keep it.
   */
  private migrateLegacyDocuments() {
    this.atomically(() => this.rewriteLegacyDocuments());
  }

  private rewriteLegacyDocuments() {
    const rows = <T>(table: string) => (this.db.prepare(`SELECT id, data FROM ${table}`).all() as { id: string; data: string }[]).map((r) => JSON.parse(r.data) as T);
    const save = (table: string, doc: { id: string }, cols: Record<string, Value>) => {
      const sets = [...Object.keys(cols).map((k) => `"${k}" = ?`), 'data = ?'].join(', ');
      this.db.prepare(`UPDATE ${table} SET ${sets} WHERE id = ?`).run(...Object.values(cols), JSON.stringify(doc), doc.id);
    };
    const runs = rows<RunRecord>('runs');
    const byId = new Map(runs.map((r) => [r.id, r]));
    const gated = new Set(rows<AttentionItem>('attention').filter((a) => a.status === 'OPEN' && ['QUESTION', 'SPEC_REVIEW', 'PR_REVIEW', 'DEFINITION_REVIEW'].includes(a.kind)).map((a) => a.runId));
    for (const r of runs) {
      let root = r;
      for (let hops = 0; root.parentRunId && byId.has(root.parentRunId) && hops < 50; hops++) root = byId.get(root.parentRunId)!;
      r.conversationId ??= randomUUID();
      r.rootRunId = root.id;
      if (r.state === 'WAITING' && gated.has(r.id)) r.state = 'BLOCKED';
      save('runs', r, { conversationId: r.conversationId, rootRunId: r.rootRunId, state: r.state });
    }
    for (const t of rows<Task & { summary?: string }>('tasks')) {
      const stage = (t.stage as string) === 'INTAKE' ? 'TRIAGE' : (t.stage as string) === 'HANDOFF' ? 'REVIEW' : t.stage;
      const { summary, ...rest } = t;
      const next: Task = { ...rest, stage, runId: t.runId ?? t.rootRunId, conversationId: t.conversationId ?? byId.get(t.rootRunId)?.conversationId ?? randomUUID(), description: t.description ?? summary };
      if (next.description === undefined) delete next.description;
      save('tasks', next, { stage: next.stage, conversationId: next.conversationId });
    }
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

  async deleteEvents(runId: string) {
    this.db.prepare('DELETE FROM run_events WHERE runId = ?').run(runId);
  }

  // node:sqlite is synchronous, so a select and update with no `await` between them cannot
  // interleave within one process. The Postgres store uses FOR UPDATE SKIP LOCKED instead.
  private claim<T extends { id: string }>(table: string, from: string, patch: (cur: T) => Partial<T>, where = '', params: string[] = []): T | undefined {
    const row = this.db.prepare(`SELECT id, data FROM ${table} WHERE state = ?${where} ORDER BY seq LIMIT 1`).get(from, ...params) as { id: string; data: string } | undefined;
    if (!row) return undefined;
    const cur = JSON.parse(row.data) as T;
    const next = { ...cur, ...patch(cur) } as T & { state: string };
    for (const k of Object.keys(next) as (keyof T)[]) if (next[k] === undefined) delete next[k];
    this.db.prepare(`UPDATE ${table} SET state = ?, data = ? WHERE id = ?`).run(next.state, JSON.stringify(next), row.id);
    return next;
  }
  async claimRun(workerId: string, w: WorkerTraits = {}) {
    // A run pinned to a pool goes only to that pool; one whose runner names an operating system only to a worker on it.
    return this.claim<RunRecord>('runs', 'QUEUED', (cur) => ({ state: 'INPROGRESS', workerId, startedAt: cur.startedAt ?? now(), updatedAt: now(), endedAt: undefined }),
      ` AND (workerHost IS NULL OR workerHost = ?) AND (runnerOs IS NULL OR runnerOs = ?)`, [w.host ?? '', w.os ?? '']);
  }
  async claimScore() {
    return this.claim<ScoreRecord>('scores', 'PENDING', () => ({ state: 'RUNNING' }));
  }

  async getKv(key: string) {
    return (this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }
  async setKv(key: string, value: string) {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
  async deleteKv(key: string) {
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  }
  async listKv(prefix: string) {
    const rows = this.db.prepare(`SELECT key, value FROM kv WHERE substr(key, 1, ?) = ?`).all(prefix.length, prefix) as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }
  close() {
    this.db.close();
  }
}
