/**
 * Storage for the files agents attach as evidence (screenshots, recordings, reports). Local
 * disk here; the interface is what an object store would implement in a cloud deployment.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface BlobStore {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | undefined>;
  delete(key: string): Promise<void>;
}

export class LocalBlobStore implements BlobStore {
  constructor(private dir: string) {}
  private file(key: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error('invalid blob key');
    return path.join(this.dir, key);
  }
  async put(key: string, data: Buffer) {
    await fs.promises.mkdir(this.dir, { recursive: true });
    await fs.promises.writeFile(this.file(key), data);
  }
  async get(key: string) {
    return fs.promises.readFile(this.file(key)).catch(() => undefined);
  }
  async delete(key: string) {
    await fs.promises.rm(this.file(key), { force: true });
  }
}
