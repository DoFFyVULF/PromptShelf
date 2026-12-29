import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, LORA_SCAN_IMPORT_PROGRESS_EVENT, LORA_SCAN_PROGRESS_EVENT } from "./api";
import type {
  LoraScanImportItem,
  LoraScanImportOptions,
  LoraScanImportState,
  LoraScanProgress,
  LoraScanState,
} from "./types";

interface ImportRequest {
  dir: string;
  items: LoraScanImportItem[];
  options: LoraScanImportOptions;
}

export interface LoraScanController {
  scan: LoraScanState | null;
  importState: LoraScanImportState | null;
  /** Bumped whenever a scan starts/finishes or import refreshes the results. */
  scanToken: number;
  toolbarDismissed: boolean;
  startScan: (dir: string) => Promise<LoraScanState>;
  cancelScan: () => Promise<void>;
  refreshState: () => Promise<LoraScanState | null>;
  importItems: (
    dir: string,
    items: LoraScanImportItem[],
    options: LoraScanImportOptions,
  ) => Promise<LoraScanImportState>;
  retryFailed: (dir: string) => Promise<LoraScanImportState | null>;
  cancelImport: () => Promise<void>;
  resetImport: () => void;
  dismissToolbar: () => void;
}

function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

function terminalPhase(phase: string): boolean {
  return phase === "done" || phase === "cancelled" || phase === "error";
}

/**
 * App-level owner of folder-scan state so a running scan keeps streaming into
 * the shelf toolbar after the dialog is closed. Mirrors `useDownloads`.
 */
export function useLoraScan(
  onImported?: (state: LoraScanImportState) => void,
): LoraScanController {
  const [scan, setScan] = useState<LoraScanState | null>(null);
  const [importState, setImportState] = useState<LoraScanImportState | null>(null);
  const [scanToken, setScanToken] = useState(0);
  const [toolbarDismissed, setToolbarDismissed] = useState(false);
  const importRequestRef = useRef<ImportRequest | null>(null);
  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;

  const refreshState = useCallback(async (bumpToken = false): Promise<LoraScanState | null> => {
    try {
      const state = await api.loraScanState();
      setScan(state);
      if (bumpToken) setScanToken((t) => t + 1);
      return state;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    let alive = true;
    let unlistenScan: (() => void) | null = null;
    let unlistenImport: (() => void) | null = null;

    void listen<LoraScanProgress>(LORA_SCAN_PROGRESS_EVENT, (event) => {
      if (!alive) return;
      const progress = event.payload;
      if (!progress) return;
      if (terminalPhase(progress.phase)) {
        // The final event carries only counters; pull the full results.
        void refreshState(true);
        return;
      }
      setScan((prev) => ({
        status: "scanning",
        dir: prev?.dir ?? "",
        progress,
        results: [],
        error: null,
      }));
      setToolbarDismissed(false);
    })
      .then((fn) => {
        if (alive) unlistenScan = fn;
        else fn();
      })
      .catch(() => undefined);

    void listen<LoraScanImportState>(LORA_SCAN_IMPORT_PROGRESS_EVENT, (event) => {
      if (!alive) return;
      const snapshot = event.payload;
      if (snapshot) setImportState(snapshot);
    })
      .then((fn) => {
        if (alive) unlistenImport = fn;
        else fn();
      })
      .catch(() => undefined);

    // Reopening the app (or a remount) should show a scan that is still
    // running or finished in the backend.
    void api
      .loraScanState()
      .then((state) => {
        if (!alive) return;
        if (state.status !== "idle") {
          setScan(state);
          setScanToken((t) => t + 1);
        }
      })
      .catch(() => undefined);

    return () => {
      alive = false;
      if (unlistenScan) unlistenScan();
      if (unlistenImport) unlistenImport();
    };
  }, [refreshState]);

  const startScan = useCallback(async (dir: string): Promise<LoraScanState> => {
    const trimmed = dir.trim();
    setToolbarDismissed(false);
    setImportState(null);
    importRequestRef.current = null;
    // Throws `LORA_SCAN_DIR_MISSING` etc. for the dialog to surface.
    await api.loraScanStart(trimmed);
    // The scan may have already finished while the command was returning, so
    // read the authoritative snapshot instead of trusting the start payload.
    const state = await api.loraScanState();
    setScan(state);
    setScanToken((t) => t + 1);
    return state;
  }, []);

  const cancelScan = useCallback(async () => {
    try {
      await api.loraScanCancel();
    } catch {
      /* the terminal event / state refresh still settles the UI */
    }
  }, []);

  const importItems = useCallback(
    async (
      dir: string,
      items: LoraScanImportItem[],
      options: LoraScanImportOptions,
    ): Promise<LoraScanImportState> => {
      importRequestRef.current = { dir, items, options };
      const optimistic: LoraScanImportState = {
        status: "running",
        current: 0,
        total: items.length,
        done: 0,
        failed: 0,
        skipped: 0,
        currentItem: "",
        items: items.map((it) => ({ sha256: it.sha256, status: "pending", error: null })),
        error: null,
      };
      setImportState(optimistic);

      let result: LoraScanImportState;
      try {
        result = await api.loraScanImport(dir, items, options);
      } catch (e) {
        const message = errorText(e);
        const latest = await api.loraScanImportState().catch(() => null);
        if (latest && latest.status === "running") {
          setImportState(latest);
          return latest;
        }
        result = {
          ...optimistic,
          status: "error",
          failed: items.length,
          error: message,
          items: optimistic.items.map((it) => ({ ...it, status: "failed", error: message })),
        };
      }

      setImportState(result);
      const settled = new Set(
        result.items
          .filter((it) => it.status === "imported" || it.status === "skipped")
          .map((it) => it.sha256),
      );
      await refreshState(true);
      // Keep the results in step with what was just imported even if the
      // backend snapshot lags behind the write.
      if (settled.size > 0) {
        setScan((prev) =>
          prev
            ? {
                ...prev,
                results: prev.results.map((r) =>
                  settled.has(r.sha256) ? { ...r, status: "already" as const } : r,
                ),
              }
            : prev,
        );
      }
      if (result.done > 0) onImportedRef.current?.(result);
      // A clean, finished import retires the toolbar reminder until the next
      // scan — no leftover "Scanning complete" chip to chase away.
      if (result.status === "done" && result.failed === 0 && result.done > 0) {
        setToolbarDismissed(true);
      }
      return result;
    },
    [refreshState],
  );

  const retryFailed = useCallback(
    async (dir: string): Promise<LoraScanImportState | null> => {
      const request = importRequestRef.current;
      const failed = new Set(
        (importState?.items ?? []).filter((it) => it.status === "failed").map((it) => it.sha256),
      );
      if (!request || failed.size === 0) return null;
      const items = request.items.filter((it) => failed.has(it.sha256));
      if (items.length === 0) return null;
      return importItems(dir || request.dir, items, request.options);
    },
    [importItems, importState],
  );

  const cancelImport = useCallback(async () => {
    try {
      await api.loraScanImportCancel();
    } catch {
      /* settled by the final import snapshot */
    }
  }, []);

  const resetImport = useCallback(() => {
    importRequestRef.current = null;
    setImportState(null);
  }, []);

  const dismissToolbar = useCallback(() => setToolbarDismissed(true), []);

  return {
    scan,
    importState,
    scanToken,
    toolbarDismissed,
    startScan,
    cancelScan,
    refreshState: () => refreshState(false),
    importItems,
    retryFailed,
    cancelImport,
    resetImport,
    dismissToolbar,
  };
}
