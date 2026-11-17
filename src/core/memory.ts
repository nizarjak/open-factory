/**
 * Persistent memory shared by a factory's agents.
 *
 * Warp describes a "Persistent Memory Store shared across agents, with automatic memory, backed
 * by a vector store, stored on the customer's infrastructure", and its API shows the shape:
 * an agent has an automatic store of its own and can have team stores attached, each with an
 * access level and instructions. How memories are written and recalled is not published, so
 * that part is this project's:
 *
 *  - every factory has one automatic store that all its agents read and write;
 *  - a run starts with the memories most relevant to its request in its instructions, and
 *    agents record what is worth keeping with `memory_write` (and look things up with
 *    `memory_search`);
 *  - entries are vectors compared by cosine similarity. By default the vector is computed
 *    locally (hashed words and word pairs), so nothing leaves the server; an OpenAI-compatible
 *    embeddings endpoint can be configured for semantic recall (`memory.embeddings`).
 */
import { createHash } from 'node:crypto';
import { ApiError, type Engine } from './engine.js';
import { newId, now } from './store.js';
import { mintUid } from './uid.js';

export interface MemoryStoreRecord {
  /** Store UID. */
  id: string;
  name: string;
  description?: string;
  /** The factory whose automatic store this is; absent for a team store. */
  factoryUid?: string;
  ownerType: 'team' | 'service_account';
  createdAt: string;
}
export interface MemoryAttachment {
  /** `<factoryUid>:<storeUid>`. */
  id: string;
  factoryUid: string;
  storeUid: string;
  access: 'read_write' | 'read_only';
  instructions: string;
}
export interface MemoryRecord {
  id: string;
  storeUid: string;
  title?: string;
  text: string;
  tags: string[];
  /** Who wrote it: a run and its agent, or a person. */
  runId?: string;
  agent?: string;
  author?: string;
  /** Which embedder produced `vector`; entries of another one are re-embedded when searched. */
  embedder: string;
  vector: number[];
  createdAt: string;
  updatedAt: string;
}

const DIMS = 384;
const STOP = new Set('the a an and or of to in on for with is are was were be been it this that as at by from not no do does did has have had will would can could should you we they i he she them our your its their but if then so than too very just into over under about after before'.split(' '));

/** A local embedding: words and adjacent word pairs hashed into a fixed number of dimensions, L2-normalised. */
export function localEmbedding(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  const words = text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu)?.filter((w) => !STOP.has(w)) ?? [];
  const add = (token: string, weight: number) => {
    const h = createHash('md5').update(token).digest();
    v[h.readUInt16BE(0) % DIMS] += (h[2] & 1 ? 1 : -1) * weight;
  };
  words.forEach((w, i) => {
    add(w, 1);
    // A crude stem, so "deploys" and "deploy" meet.
    if (w.length > 4) add(w.replace(/(ing|ed|es|s)$/, ''), 0.5);
    if (i > 0) add(`${words[i - 1]} ${w}`, 0.7);
  });
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}
const cosine = (a: number[], b: number[]) => {
  if (a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
};

export class Memory {
  constructor(private e: Engine) {}

  private get remote() {
    return this.e.cfg.memory.embeddings;
  }
  private get embedder(): string {
    return this.remote ? `remote:${this.remote.model}` : 'local-hash-384';
  }
  private async embed(text: string): Promise<number[]> {
    const r = this.remote;
    if (!r) return localEmbedding(text);
    const key = r.apiKeySecret ? this.e.secrets.get(r.apiKeySecret) : undefined;
    const res = await fetch(r.url, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify({ model: r.model, input: text.slice(0, 8000) }) });
    if (!res.ok) throw new Error(`the embeddings endpoint answered ${res.status}`);
    const v = ((await res.json()) as { data: { embedding: number[] }[] }).data[0].embedding;
    const norm = Math.hypot(...v) || 1;
    return v.map((x) => x / norm);
  }

  /** The factory's automatic store, created the first time it is needed. */
  async autoStore(factoryUid: string): Promise<MemoryStoreRecord> {
    const existing = (await this.e.store.memoryStores.list({ factoryUid }))[0];
    if (existing) return existing;
    const name = this.e._peek(factoryUid)?.definition?.factory.name ?? factoryUid;
    return this.e.store.memoryStores.insert({ id: mintUid(), name: `${name} memory`, description: 'What this factory\'s agents have learned.', factoryUid, ownerType: 'service_account', createdAt: now() });
  }

  /** Stores a factory's agents can use: its automatic one, and the team stores attached to it. */
  async stores(factoryUid: string): Promise<{ store: MemoryStoreRecord; access: 'read_write' | 'read_only'; instructions: string; automatic: boolean }[]> {
    const auto = await this.autoStore(factoryUid);
    const out: { store: MemoryStoreRecord; access: 'read_write' | 'read_only'; instructions: string; automatic: boolean }[] = [{ store: auto, access: 'read_write', instructions: 'Shared by every agent of this factory. Record durable facts about the repositories, the team\'s conventions and what worked or failed; not the details of one task.', automatic: true }];
    for (const a of await this.e.store.memoryAttachments.list({ factoryUid })) {
      const store = await this.e.store.memoryStores.get(a.storeUid);
      if (store) out.push({ store, access: a.access, instructions: a.instructions, automatic: false });
    }
    return out;
  }

  async createStore(name: string, description?: string): Promise<MemoryStoreRecord> {
    if (!name?.trim()) throw new ApiError(400, 'invalid_request', '`name` is required');
    return this.e.store.memoryStores.insert({ id: mintUid(), name: name.trim(), description: description?.trim() || undefined, ownerType: 'team', createdAt: now() });
  }
  async attach(factoryUid: string, storeUid: string, access: 'read_write' | 'read_only', instructions: string): Promise<void> {
    const store = await this.e.store.memoryStores.get(storeUid);
    if (!store || store.factoryUid) throw new ApiError(404, 'resource_not_found', 'team memory store not found');
    if (!instructions?.trim()) throw new ApiError(400, 'invalid_request', '`instructions` must say how agents should use the store');
    if (access !== 'read_write' && access !== 'read_only') throw new ApiError(400, 'invalid_request', '`access` must be read_write or read_only');
    const rec: MemoryAttachment = { id: `${factoryUid}:${storeUid}`, factoryUid, storeUid, access, instructions: instructions.trim() };
    if (await this.e.store.memoryAttachments.get(rec.id)) await this.e.store.memoryAttachments.update(rec.id, rec);
    else await this.e.store.memoryAttachments.insert(rec);
  }
  async detach(factoryUid: string, storeUid: string): Promise<void> {
    await this.e.store.memoryAttachments.delete(`${factoryUid}:${storeUid}`);
  }

  async write(factoryUid: string, m: { text: string; title?: string; tags?: string[]; storeUid?: string; runId?: string; agent?: string; author?: string }): Promise<MemoryRecord> {
    const text = m.text?.trim();
    if (!text) throw new ApiError(400, 'invalid_request', 'a memory needs text');
    if (text.length > 8000) throw new ApiError(400, 'invalid_request', 'a memory is at most 8000 characters; keep it to what is worth recalling');
    const stores = await this.stores(factoryUid);
    const target = m.storeUid ? stores.find((s) => s.store.id === m.storeUid) : stores[0];
    if (!target) throw new ApiError(404, 'resource_not_found', 'that memory store is not attached to this factory');
    if (target.access !== 'read_write') throw new ApiError(403, 'not_authorized', `the "${target.store.name}" store is read-only for this factory`);
    const title = m.title?.trim() || undefined;
    const ts = now();
    return this.e.store.memories.insert({
      id: newId('mem'), storeUid: target.store.id, title, text, tags: (m.tags ?? []).map((t) => String(t).trim()).filter(Boolean).slice(0, 10), runId: m.runId, agent: m.agent, author: m.author,
      embedder: this.embedder, vector: await this.embed(`${title ?? ''}\n${text}`), createdAt: ts, updatedAt: ts,
    });
  }

  /** The memories closest to `query` across the factory's stores, best first. */
  async search(factoryUid: string, query: string, limit = 5): Promise<{ memory: MemoryRecord; store: string; score: number }[]> {
    const q = query.trim();
    if (!q) return [];
    const qv = await this.embed(q);
    const out: { memory: MemoryRecord; store: string; score: number }[] = [];
    for (const { store } of await this.stores(factoryUid)) {
      for (let m of await this.e.store.memories.list({ storeUid: store.id })) {
        // Entries embedded by another embedder are brought up to date as they are met.
        if (m.embedder !== this.embedder) m = await this.e.store.memories.update(m.id, { embedder: this.embedder, vector: await this.embed(`${m.title ?? ''}\n${m.text}`) });
        const score = cosine(qv, m.vector);
        if (score > (this.remote ? 0.2 : 0.06)) out.push({ memory: m, store: store.name, score });
      }
    }
    return out.sort((a, b) => b.score - a.score).slice(0, Math.min(20, Math.max(1, limit)));
  }

  async list(factoryUid: string): Promise<{ memory: MemoryRecord; store: string }[]> {
    const out: { memory: MemoryRecord; store: string }[] = [];
    for (const { store } of await this.stores(factoryUid)) for (const m of await this.e.store.memories.list({ storeUid: store.id }, { desc: true })) out.push({ memory: m, store: store.name });
    return out;
  }

  async delete(factoryUid: string, id: string): Promise<void> {
    const m = await this.e.store.memories.get(id);
    const mine = m && (await this.stores(factoryUid)).find((s) => s.store.id === m.storeUid);
    if (!m || !mine) throw new ApiError(404, 'resource_not_found', 'memory not found');
    if (mine.access !== 'read_write') throw new ApiError(403, 'not_authorized', 'that store is read-only for this factory');
    await this.e.store.memories.delete(id);
  }

  /** What a run is told at its start: how to use memory, and what is already known that bears on its request. */
  async briefing(factoryUid: string, prompt: string): Promise<string[]> {
    const stores = await this.stores(factoryUid);
    const recalled = await this.search(factoryUid, prompt.slice(0, 2000), 5).catch(() => []);
    const lines = [
      '## Memory',
      'The factory keeps a memory across tasks and agents. Search it with `memory_search` before investigating something the factory may have met before. When you learn something durable (how the repository is built and tested, a convention, a pitfall, a decision and its reason), record it with `memory_write`, in a few self-contained sentences. Do not record the details of this one task, and never secrets.',
      ...stores.filter((s) => !s.automatic).map((s) => `- Store "${s.store.name}" (${s.access === 'read_only' ? 'read-only' : 'read and write'}): ${s.instructions}`),
    ];
    if (recalled.length) lines.push('', 'Recalled for this request:', ...recalled.map((r) => `- ${r.memory.title ? `**${r.memory.title}** — ` : ''}${r.memory.text.replace(/\s+/g, ' ').slice(0, 600)}`));
    return lines;
  }
}
