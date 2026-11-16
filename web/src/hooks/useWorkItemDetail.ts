/** Loads one work item with its runs, thread, attention and artifacts, and keeps it live. */
import { useCallback } from 'react';
import type { AttentionItem, WorkItemDetail } from '../types';
import { api } from '../api/api';
import { upsertById } from '../lib/format';
import { useLiveEvent } from '../live/hooks';
import { useApi, type QueryState } from './useApi';

function normalize(d: WorkItemDetail): WorkItemDetail {
  return {
    ...d,
    runs: d.runs ?? [],
    thread: d.thread ?? [],
    attention: d.attention ?? [],
    artifacts: d.artifacts ?? [],
  };
}

export interface WorkItemQuery extends QueryState<WorkItemDetail> {
  /** Patch one attention item after a resolve/reopen, without waiting for the stream. */
  patchAttention: (item: AttentionItem) => void;
}

export function useWorkItemDetail(id: string | undefined): WorkItemQuery {
  const query = useApi(id ? `work-item:${id}` : null, async (signal) => normalize(await api.workItem(id ?? '', signal)));
  const { setData } = query;

  useLiveEvent((event) => {
    if (!id) return;
    switch (event.type) {
      case 'work_item':
        if (event.workItem.id === id) setData((d) => ({ ...d, workItem: event.workItem }));
        break;
      case 'run':
        if (event.run.workItemId === id) setData((d) => ({ ...d, runs: upsertById(d.runs, event.run) }));
        break;
      case 'thread':
        if (event.message.workItemId === id) setData((d) => ({ ...d, thread: upsertById(d.thread, event.message) }));
        break;
      case 'attention':
        if (event.item.workItemId === id) setData((d) => ({ ...d, attention: upsertById(d.attention, event.item) }));
        break;
      case 'artifact':
        if (event.artifact.workItemId === id) setData((d) => ({ ...d, artifacts: upsertById(d.artifacts, event.artifact) }));
        break;
      default:
        break;
    }
  });

  const patchAttention = useCallback(
    (item: AttentionItem) => setData((d) => ({ ...d, attention: upsertById(d.attention, item) })),
    [setData],
  );

  return { ...query, patchAttention };
}
