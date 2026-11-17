/** The definition's files, for the pages that edit one of them through a form (agents, automations). */
import type { DefinitionFile } from '../types';
import { api } from '../api/api';
import { useApi, type QueryState } from './useApi';

/**
 * Keyed by when the definition was loaded, so a save or an external change brings fresh files.
 * The previous files stay on screen while the new ones load.
 */
export function useDefinitionFiles(factoryUid: string, loadedAt: string): QueryState<DefinitionFile[]> {
  return useApi(`definition-files:${factoryUid}:${loadedAt}`, async (signal) => (await api.files(factoryUid, signal)).files ?? [], { keepPrevious: true });
}

export function fileAt(files: readonly DefinitionFile[] | undefined, path: string): DefinitionFile | undefined {
  return files?.find((f) => f.path === path);
}

/** Lowercase letters, digits and dashes: a directory name that is also a valid agent or automation name. */
export const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

export function nameProblem(name: string, taken: readonly string[]): string | undefined {
  if (!name) return undefined;
  if (!NAME_RE.test(name)) return 'Use lowercase letters, digits and dashes.';
  if (taken.includes(name)) return 'That name is already used.';
  return undefined;
}
