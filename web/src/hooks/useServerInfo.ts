import type { ServerInfo } from '../types';
import { api } from '../api/api';
import { useApi, type QueryState } from './useApi';

/** Server facts and the option lists for pickers (models, harnesses, efforts). Lists are never undefined. */
export function useServerInfo(): QueryState<ServerInfo> {
  return useApi('info', async (signal) => {
    const info = await api.info(signal);
    return {
      ...info,
      models: info.models ?? [],
      harnesses: info.harnesses ?? [],
      efforts: info.efforts ?? [],
      workers: info.workers ?? [],
    };
  });
}
