/**
 * Public identifiers. Warp addresses everything by UID rather than by name. Here a factory's
 * UID is minted once and remembered (see Engine.init), and the UID of a resource defined in
 * files (agent, scorer, runner, benchmark task, …) is derived from its factory, kind and
 * name, so it is stable across restarts and replicas without being stored. Renaming a
 * resource gives it a new UID, as a rename in a file-managed definition creates a new resource.
 */
import { createHash, randomBytes } from 'node:crypto';

export type ResourceKind = 'agent' | 'scorer' | 'runner' | 'automation' | 'webhook' | 'benchmark_task' | 'benchmark_configuration' | 'skill' | 'branch';

/** A 22-character opaque UID, the shape of Warp's factory and task UIDs. */
export const mintUid = () => randomBytes(16).toString('base64url');

/** Deterministic UUID (version 5 layout) for a named resource of a factory. */
export function resourceUid(factoryUid: string, kind: ResourceKind, name: string): string {
  // The prefix is the project's former name. Changing it would change every derived UID (links, stored references).
  const h = createHash('sha1').update(`warp-factories:${factoryUid}:${kind}:${name}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Finds a named resource by UID; a name is accepted too, so URLs written by hand keep working. */
export function byUid<T extends { name: string }>(factoryUid: string, kind: ResourceKind, items: T[], uidOrName: string): T | undefined {
  return items.find((x) => resourceUid(factoryUid, kind, x.name) === uidOrName) ?? items.find((x) => x.name === uidOrName);
}
