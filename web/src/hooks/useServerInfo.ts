import type { ConnectedSelfHostedWorker, ModelInfo, ServerInfo } from '../types';
import { api } from '../api/api';
import { useApi, type QueryState } from './useApi';

/** Server facts and the harness and effort lists for pickers. Lists are never undefined. */
export function useServerInfo(): QueryState<ServerInfo> {
  return useApi('info', async (signal) => {
    const info = await api.info(signal);
    return { ...info, harnesses: info.harnesses ?? [], efforts: info.efforts ?? [] };
  });
}

export interface Models {
  /** Offered in pickers; the first entry, `auto`, stands for the server's default. */
  models: ModelInfo[];
  defaultModelId: string;
}

const NO_MODELS: Models = { models: [], defaultModelId: '' };

/** The models offered in pickers (benchmark configurations, scorer judge model). Empty until loaded. */
export function useModels(): Models {
  const query = useApi('models', async (signal) => {
    const res = await api.models(signal);
    return { models: res.models ?? [], defaultModelId: res.default_model_id ?? '' };
  });
  return query.data ?? NO_MODELS;
}

export function useWorkers(): QueryState<ConnectedSelfHostedWorker[]> {
  return useApi('workers', async (signal) => (await api.workers(signal)).workers ?? [], { pollMs: 15_000 });
}
