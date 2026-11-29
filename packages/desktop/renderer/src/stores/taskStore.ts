import { create } from 'zustand';
import {
  tasksApi,
  type BackgroundTaskResponse,
  type TaskSummaryInfo,
  type TasksQueryResponse,
} from '../services/api';

const GLOBAL_PROJECT_KEY = '__global__';
const OPTIMISTIC_PROTECT_MS = 5000;

const optimisticTimestamps: Record<string, number> = {};
const syncSeqByScope: Record<string, number> = {};
let storeResetSeq = 0;

interface SyncTasksOptions {
  preserveProjectId?: string | null;
}

interface TaskStoreState {
  activeTasks: BackgroundTaskResponse[];
  latestByProject: Record<string, Record<string, TaskSummaryInfo>>;
  consumedTaskIds: Record<string, true>;
  pageSnapshots: Record<string, Record<string, any>>;
  markTaskConsumed: (taskId?: string | null) => void;
  isTaskConsumed: (taskId?: string | null) => boolean;
  getPageSnapshot: <T = Record<string, any>>(key: string) => T | undefined;
  setPageSnapshot: (
    key: string,
    patch: Record<string, any> | ((prev: Record<string, any>) => Record<string, any>),
  ) => void;
  clearPageSnapshot: (key: string) => void;
  syncTasks: (
    projectId?: string | null,
    options?: SyncTasksOptions,
  ) => Promise<TasksQueryResponse | null>;
  notifyTaskStarted: (task?: Partial<BackgroundTaskResponse> & { task_id: string }) => void;
  reset: () => void;
}

function dedupeTasks(tasks: BackgroundTaskResponse[]): BackgroundTaskResponse[] {
  const seen = new Set<string>();
  const result: BackgroundTaskResponse[] = [];
  for (const task of tasks) {
    if (!task?.task_id || seen.has(task.task_id)) continue;
    seen.add(task.task_id);
    result.push(task);
  }
  return result;
}

function collectTerminalTaskIds(data: TasksQueryResponse | null | undefined): Set<string> {
  const ids = new Set<string>();
  if (!data) return ids;
  const isTerminal = (status?: string) =>
    status === 'completed' || status === 'failed' || status === 'cancelled';
  if (data.latest_task?.task_id && isTerminal(data.latest_task.status)) {
    ids.add(data.latest_task.task_id);
  }
  if (data.latest_by_type && typeof data.latest_by_type === 'object') {
    for (const summary of Object.values(data.latest_by_type)) {
      if (summary?.task_id && isTerminal(summary.status)) {
        ids.add(summary.task_id);
      }
    }
  }
  return ids;
}

function pruneOptimisticTimestamps(now: number, terminalIds: Set<string>): void {
  for (const tid of Object.keys(optimisticTimestamps)) {
    if (terminalIds.has(tid) || now - optimisticTimestamps[tid] >= OPTIMISTIC_PROTECT_MS) {
      delete optimisticTimestamps[tid];
    }
  }
}

function isFreshOptimistic(taskId: string, now: number): boolean {
  const ts = optimisticTimestamps[taskId];
  return typeof ts === 'number' && now - ts < OPTIMISTIC_PROTECT_MS;
}

export const useTaskStore = create<TaskStoreState>()((set, get) => ({
  activeTasks: [],
  latestByProject: {},
  consumedTaskIds: {},
  pageSnapshots: {},

  markTaskConsumed: (taskId) => {
    if (!taskId) return;
    delete optimisticTimestamps[taskId];
    set((state) => {
      if (state.consumedTaskIds[taskId]) return state;
      return {
        consumedTaskIds: {
          ...state.consumedTaskIds,
          [taskId]: true,
        },
      };
    });
  },

  isTaskConsumed: (taskId) => {
    if (!taskId) return false;
    return Boolean(get().consumedTaskIds[taskId]);
  },

  getPageSnapshot: <T = Record<string, any>>(key: string) => {
    return get().pageSnapshots[key] as T | undefined;
  },

  setPageSnapshot: (key, patch) => {
    if (!key) return;
    set((state) => {
      const prev = state.pageSnapshots[key] || {};
      const next = typeof patch === 'function' ? patch(prev) : { ...prev, ...patch };
      return {
        pageSnapshots: {
          ...state.pageSnapshots,
          [key]: next,
        },
      };
    });
  },

  clearPageSnapshot: (key) => {
    if (!key) return;
    set((state) => {
      if (!(key in state.pageSnapshots)) return state;
      const next = { ...state.pageSnapshots };
      delete next[key];
      return { pageSnapshots: next };
    });
  },

  syncTasks: async (projectId, options) => {
    const pid = projectId ? String(projectId).trim() : '';
    const preservePid = options?.preserveProjectId ? String(options.preserveProjectId).trim() : '';
    const scopeKey = pid || GLOBAL_PROJECT_KEY;
    const reqResetSeq = storeResetSeq;
    const reqSeq = (syncSeqByScope[scopeKey] || 0) + 1;
    syncSeqByScope[scopeKey] = reqSeq;

    try {
      const res = await tasksApi.list(pid ? { project_id: pid } : undefined);
      if (storeResetSeq !== reqResetSeq || syncSeqByScope[scopeKey] !== reqSeq) {
        return res.data;
      }

      const data = res.data;
      const incomingActive = Array.isArray(data?.active_tasks) ? data.active_tasks : [];
      const incomingLatestByType =
        data?.latest_by_type && typeof data.latest_by_type === 'object' ? data.latest_by_type : {};
      const terminalIds = collectTerminalTaskIds(data);
      const now = Date.now();
      pruneOptimisticTimestamps(now, terminalIds);

      set((state) => {
        const nextLatestByProject: Record<string, Record<string, TaskSummaryInfo>> = {
          ...state.latestByProject,
        };
        const incomingIds = new Set(incomingActive.map((t) => t.task_id));

        if (pid) {
          nextLatestByProject[pid] = { ...incomingLatestByType };
          const otherActive = state.activeTasks.filter((t) => (t.project_id || '') !== pid);
          const preservedOptimistic = state.activeTasks.filter(
            (t) =>
              (t.project_id || '') === pid &&
              !incomingIds.has(t.task_id) &&
              !state.consumedTaskIds[t.task_id] &&
              !terminalIds.has(t.task_id) &&
              isFreshOptimistic(t.task_id, now),
          );
          return {
            activeTasks: dedupeTasks([...incomingActive, ...preservedOptimistic, ...otherActive]),
            latestByProject: nextLatestByProject,
          };
        }

        nextLatestByProject[GLOBAL_PROJECT_KEY] = { ...incomingLatestByType };
        for (const summary of Object.values(incomingLatestByType)) {
          if (summary?.project_id && summary.task_type) {
            const projKey = String(summary.project_id);
            const prevProjMap = nextLatestByProject[projKey] || {};
            const existing = prevProjMap[summary.task_type];
            if (
              !existing ||
              existing.task_id === summary.task_id ||
              (summary.created_at ?? 0) >= (existing.created_at ?? 0)
            ) {
              nextLatestByProject[projKey] = {
                ...prevProjMap,
                [summary.task_type]: summary,
              };
            }
          }
        }

        const preservedActive = state.activeTasks.filter((t) => {
          if (incomingIds.has(t.task_id)) return false;
          if (state.consumedTaskIds[t.task_id]) return false;
          if (terminalIds.has(t.task_id)) return false;
          if (isFreshOptimistic(t.task_id, now)) return true;
          if (preservePid && (t.project_id || '') === preservePid) return true;
          return false;
        });

        return {
          activeTasks: dedupeTasks([...incomingActive, ...preservedActive]),
          latestByProject: nextLatestByProject,
        };
      });

      return data;
    } catch {
      return null;
    }
  },

  notifyTaskStarted: (task) => {
    if (!task?.task_id) return;
    optimisticTimestamps[task.task_id] = Date.now();
    const optimistic: BackgroundTaskResponse = {
      task_id: task.task_id,
      task_type: task.task_type,
      status: task.status ?? 'pending',
      progress: task.progress ?? 0,
      progress_message: task.progress_message ?? '',
      result: task.result,
      error: task.error ?? null,
      elapsed_seconds: task.elapsed_seconds ?? 0,
      project_id: task.project_id ?? null,
      meta: task.meta,
      created_at: task.created_at ?? Date.now() / 1000,
    };

    set((state) => {
      const idx = state.activeTasks.findIndex((t) => t.task_id === optimistic.task_id);
      if (idx >= 0) {
        const next = state.activeTasks.slice();
        next[idx] = { ...next[idx], ...optimistic };
        return { activeTasks: next };
      }
      return {
        activeTasks: [optimistic, ...state.activeTasks],
      };
    });
  },

  reset: () => {
    storeResetSeq += 1;
    for (const key of Object.keys(optimisticTimestamps)) {
      delete optimisticTimestamps[key];
    }
    for (const key of Object.keys(syncSeqByScope)) {
      delete syncSeqByScope[key];
    }
    set({
      activeTasks: [],
      latestByProject: {},
      consumedTaskIds: {},
      pageSnapshots: {},
    });
  },
}));
