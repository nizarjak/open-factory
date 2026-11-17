/** Loads one task with its runs, thread, notifications and artifacts, and keeps it live. */
import { useCallback } from 'react';
import type { FactoryInboxItem, TaskDetail } from '../types';
import { api } from '../api/api';
import { upsertBy, upsertById } from '../lib/format';
import { artifactKey, notificationKey, runKey } from '../lib/runs';
import { useLiveEvent } from '../live/hooks';
import { useApi, type QueryState } from './useApi';

function normalize(d: TaskDetail): TaskDetail {
  return {
    ...d,
    runs: d.runs ?? [],
    thread: d.thread ?? [],
    notifications: d.notifications ?? [],
    artifacts: d.artifacts ?? [],
  };
}

export interface TaskQuery extends QueryState<TaskDetail> {
  /** Patch one notification after a resolve/reopen, without waiting for the stream. */
  patchNotification: (item: FactoryInboxItem) => void;
}

export function useTaskDetail(uid: string | undefined): TaskQuery {
  const query = useApi(uid ? `task:${uid}` : null, async (signal) => normalize(await api.task(uid ?? '', signal)));
  const { setData } = query;

  useLiveEvent((event) => {
    if (!uid) return;
    switch (event.type) {
      case 'task':
        // The event carries the list shape (no outputs or current run); keep what the detail read added.
        if (event.task.uid === uid) setData((d) => ({ ...d, task: { ...d.task, ...event.task, outputs: d.task.outputs, current_run: d.task.current_run } }));
        break;
      case 'run':
        if (event.run.x_wf.task_uid === uid) setData((d) => ({ ...d, runs: upsertBy(d.runs, event.run, runKey) }));
        break;
      case 'thread':
        if (event.message.task_uid === uid) setData((d) => ({ ...d, thread: upsertById(d.thread, event.message) }));
        break;
      case 'notification':
        if (event.item.factory_task_uid === uid) setData((d) => ({ ...d, notifications: upsertBy(d.notifications, event.item, notificationKey) }));
        break;
      case 'artifact':
        if (event.artifact.x_wf.task_uid === uid) setData((d) => ({ ...d, artifacts: upsertBy(d.artifacts, event.artifact, artifactKey) }));
        break;
      default:
        break;
    }
  });

  const patchNotification = useCallback(
    (item: FactoryInboxItem) => setData((d) => ({ ...d, notifications: upsertBy(d.notifications, item, notificationKey) })),
    [setData],
  );

  return { ...query, patchNotification };
}
