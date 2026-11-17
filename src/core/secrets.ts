/**
 * Managed secrets (Warp's team "raw value" secrets): named credentials that agents get as
 * environment variables when their definition lists the name. Values are encrypted at rest
 * with a key that is not in the database: `WF_SECRETS_KEY` (32 bytes, base64), or a key file
 * created next to the data on first use.
 *
 * A name with no stored secret falls back to the server's environment (`WF_SECRET_<NAME>` or
 * `<NAME>`), which is how secrets were supplied before this store existed.
 *
 * Known secret values are redacted from what runs record and report. As Warp puts it, that
 * is a backstop, not a substitute for narrowly scoped credentials.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSecret } from '../config.js';
import { ApiError } from './engine.js';
import { type Store, now } from './store.js';

export interface SecretRecord {
  /** The secret's name; also the environment variable agents see. */
  id: string;
  description?: string;
  /** AES-256-GCM: iv, auth tag and ciphertext, base64. */
  iv: string;
  tag: string;
  data: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

/** Each injected `NAME=value` entry must fit in 128 KiB, including the terminating null. */
const MAX_ENTRY_BYTES = 131_072;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export class Secrets {
  private values = new Map<string, string>();
  private meta = new Map<string, SecretRecord>();
  private key!: Buffer;

  constructor(private store: Store, private dataDir: string) {}

  async init(env: NodeJS.ProcessEnv = process.env): Promise<void> {
    if (env.WF_SECRETS_KEY) {
      this.key = Buffer.from(env.WF_SECRETS_KEY, 'base64');
      if (this.key.length !== 32) throw new Error('WF_SECRETS_KEY must be 32 bytes, base64-encoded');
    } else {
      const file = path.join(this.dataDir, 'secrets.key');
      if (!fs.existsSync(file)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
        fs.writeFileSync(file, randomBytes(32).toString('base64'), { mode: 0o600 });
      }
      this.key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
    }
    for (const rec of await this.store.secrets.list()) {
      this.meta.set(rec.id, rec);
      try {
        this.values.set(rec.id, this.decrypt(rec));
      } catch {
        console.error(`[secrets] "${rec.id}" cannot be decrypted with the current key; set it again`);
      }
    }
  }

  private decrypt(rec: SecretRecord): string {
    const d = createDecipheriv('aes-256-gcm', this.key, Buffer.from(rec.iv, 'base64'));
    d.setAuthTag(Buffer.from(rec.tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(rec.data, 'base64')), d.final()]).toString('utf8');
  }

  /** The value agents get for `name`: the stored secret, else the server's environment. */
  get(name: string): string | undefined {
    return this.values.get(name) ?? resolveSecret(name);
  }
  /** Where a name's value comes from, without revealing it. */
  source(name: string): 'store' | 'environment' | undefined {
    return this.values.has(name) ? 'store' : resolveSecret(name) !== undefined ? 'environment' : undefined;
  }
  list(): SecretRecord[] {
    return [...this.meta.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Creates the secret or replaces its value (rotation keeps the name, so references keep working). */
  async set(name: string, value: string | undefined, o: { description?: string | null; by?: string } = {}): Promise<SecretRecord> {
    if (!NAME.test(name)) throw new ApiError(400, 'invalid_request', 'a secret name is letters, digits and underscores, and does not start with a digit');
    const existing = this.meta.get(name);
    if (value === undefined && !existing) throw new ApiError(400, 'invalid_request', '`value` is required for a new secret');
    const plain = value ?? this.values.get(name)!;
    if (!plain) throw new ApiError(400, 'invalid_request', '`value` must not be empty');
    if (Buffer.byteLength(`${name}=${plain}`) + 1 > MAX_ENTRY_BYTES) throw new ApiError(400, 'invalid_request', 'the secret is too large: NAME=value must fit in 128 KiB');
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    const rec: SecretRecord = {
      id: name, description: o.description === null ? undefined : o.description?.trim() || existing?.description, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64'),
      createdBy: existing?.createdBy ?? o.by, createdAt: existing?.createdAt ?? now(), updatedAt: now(),
    };
    if (existing) await this.store.secrets.update(name, rec);
    else await this.store.secrets.insert(rec);
    this.meta.set(name, rec);
    this.values.set(name, plain);
    return rec;
  }

  async delete(name: string): Promise<void> {
    if (!this.meta.has(name)) throw new ApiError(404, 'resource_not_found', `secret "${name}" not found`);
    await this.store.secrets.delete(name);
    this.meta.delete(name);
    this.values.delete(name);
  }
}

/** Replaces every occurrence of a known secret value in `text`. Values shorter than 8 characters are left alone: they would match by accident. */
export function redact(text: string, secrets: [name: string, value: string][]): string {
  let out = text;
  for (const [name, value] of secrets) if (value.length >= 8 && out.includes(value)) out = out.split(value).join(`[REDACTED:${name}]`);
  return out;
}
