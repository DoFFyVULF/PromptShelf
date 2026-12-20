import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  DOWNLOADS_EVENT,
  downloadsApi,
  isActiveStatus,
  type DownloadRequest,
  type DownloadTask,
} from "./downloads";

export interface DownloadsController {
  tasks: DownloadTask[];
  activeCount: number;
  start: (input: DownloadRequest) => Promise<DownloadTask>;
  pause: (id: string) => Promise<void>;
  resume: (id: string) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  clear: (id: string) => Promise<void>;
  clearHistory: () => Promise<void>;
}

function sortTasks(list: DownloadTask[]): DownloadTask[] {
  return [...list].sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/** A completion is identified by task id + finish timestamp, so retrying the
 *  same file later can announce again while duplicate snapshots stay quiet. */
function completionKey(task: DownloadTask): string {
  return `${task.id}|${task.completed_at ?? ""}`;
}

/** Live download queue shared by the Explore popover and the model card.
 *  Mounted once at app level so completions still trigger auto-add while
 *  the user is on the shelf. */
export function useDownloads(
  onCompleted?: (task: DownloadTask) => void,
): DownloadsController {
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;
  // Completions already announced (or pre-existing history rows ignored).
  const handledRef = useRef<Set<string>>(new Set());
  // Completions seen before the initial history request resolved.
  const pendingRef = useRef<Map<string, DownloadTask>>(new Map());
  const historyLoadedRef = useRef(false);

  const announce = useCallback((task: DownloadTask) => {
    const key = completionKey(task);
    if (handledRef.current.has(key)) return;
    handledRef.current.add(key);
    onCompletedRef.current?.(task);
  }, []);

  const apply = useCallback(
    (list: DownloadTask[], live: boolean) => {
      const next = sortTasks(list);
      setTasks(next);
      if (!live) {
        historyLoadedRef.current = true;
        for (const task of next) {
          if (task.status !== "completed") continue;
          const key = completionKey(task);
          if (pendingRef.current.has(key)) {
            pendingRef.current.delete(key);
            announce(task);
          } else {
            handledRef.current.add(key);
          }
        }
        for (const task of pendingRef.current.values()) announce(task);
        pendingRef.current.clear();
        return;
      }
      for (const task of next) {
        if (task.status !== "completed") continue;
        const key = completionKey(task);
        if (!historyLoadedRef.current) {
          if (!pendingRef.current.has(key)) pendingRef.current.set(key, task);
          continue;
        }
        if (!handledRef.current.has(key)) announce(task);
      }
    },
    [announce],
  );

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    void listen<DownloadTask[]>(DOWNLOADS_EVENT, (event) => {
      if (alive) apply(event.payload ?? [], true);
    })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);
    void downloadsApi
      .list()
      .then((list) => {
        if (alive) apply(list, false);
      })
      .catch(() => {
        if (!alive) return;
        historyLoadedRef.current = true;
        for (const task of pendingRef.current.values()) announce(task);
        pendingRef.current.clear();
      });
    return () => {
      alive = false;
      if (unlisten) unlisten();
    };
  }, [apply, announce]);

  const start = useCallback(
    async (input: DownloadRequest): Promise<DownloadTask> => {
      const task = await downloadsApi.start(input);
      setTasks((prev) => {
        const rest = prev.filter((t) => t.id !== task.id);
        return sortTasks([task, ...rest]);
      });
      // Already installed on disk: the backend answers Completed directly and
      // no progress event follows, so treat it like a finish right here.
      if (task.status === "completed") announce(task);
      return task;
    },
    [announce],
  );

  const pause = useCallback((id: string) => downloadsApi.pause(id), []);
  const resume = useCallback((id: string) => downloadsApi.resume(id), []);
  const cancel = useCallback((id: string) => downloadsApi.cancel(id), []);
  const clear = useCallback(async (id: string) => {
    const list = await downloadsApi.clear(id);
    setTasks(sortTasks(list));
  }, []);

  const clearHistory = useCallback(async () => {
    const list = await downloadsApi.clearHistory();
    setTasks(sortTasks(list));
  }, []);

  const activeCount = useMemo(
    () => tasks.filter((t) => isActiveStatus(t.status)).length,
    [tasks],
  );

  return useMemo(
    () => ({
      tasks,
      activeCount,
      start,
      pause,
      resume,
      cancel,
      clear,
      clearHistory,
    }),
    [tasks, activeCount, start, pause, resume, cancel, clear, clearHistory],
  );
}
