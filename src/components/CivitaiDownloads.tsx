import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { animate, stagger, utils } from "animejs";
import {
  AlertCircle,
  Check,
  Download,
  FolderOpen,
  Loader2,
  Pause,
  Play,
  Settings2,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import {
  downloadErrorKey,
  downloadStatusKey,
  formatBytes,
  isActiveStatus,
  type DownloadStatus,
  type DownloadTask,
} from "../lib/downloads";
import type { DownloadsController } from "../lib/useDownloads";

const EASE_OUT = "out(4)";

function StatusIcon({ status }: { status: DownloadStatus }) {
  switch (status) {
    case "queued":
      return <Loader2 size={15} className="spin text-muted" />;
    case "downloading":
      return <Download size={15} className="text-action" />;
    case "paused":
      return <Pause size={15} className="text-gold" />;
    case "completed":
      return <Check size={15} strokeWidth={2.8} className="text-leaf-icon" />;
    case "failed":
      return <AlertCircle size={15} className="text-gold" />;
    case "cancelled":
      return <X size={15} className="text-faint" />;
  }
}

const ICON_BTN =
  "press flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full border border-hairline bg-card/70 text-muted transition-colors hover:border-line-hover hover:text-ink";

/** Explore header downloads button + popover. The panel drops out of the
 *  button with an anime.js bounce so a fresh download is easy to spot. */
export function CivitaiDownloads({
  downloads,
  hasModelsDir,
  onOpenSettings,
  reduce,
}: {
  downloads: DownloadsController;
  hasModelsDir: boolean;
  onOpenSettings: () => void;
  reduce: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const { tasks, activeCount } = downloads;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Drop-in animation: runs before paint so the first frame is already
  // tucked under the button, then rows cascade down one after another.
  useLayoutEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;
    if (reduce) return;
    utils.set(panel, { opacity: 0, y: -26, scale: 0.92 });
    animate(panel, {
      opacity: [0, 1],
      y: [-26, 0],
      scale: [0.92, 1],
      duration: 620,
      ease: "outBack",
    });
    const rows = Array.from(
      panel.querySelectorAll<HTMLElement>("[data-drop-row]"),
    );
    if (rows.length > 0) {
      utils.set(rows, { opacity: 0, y: -12 });
      animate(rows, {
        opacity: 1,
        y: 0,
        duration: 400,
        delay: stagger(42, { start: 110 }),
        ease: EASE_OUT,
      });
    }
  }, [open, reduce]);

  const reveal = (task: DownloadTask) => {
    void api.revealFile(task.target_path).catch(() => undefined);
  };

  return (
    <div ref={wrapRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={t("downloads.button")}
        title={t("downloads.button")}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={`press relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border transition-colors ${
          open || activeCount > 0
            ? "border-action/35 bg-action/10 text-action"
            : "border-hairline bg-card/55 text-muted hover:border-line-hover hover:text-ink"
        }`}
      >
        {activeCount > 0 ? (
          <Loader2 size={15} className="spin" />
        ) : (
          <Download size={15} />
        )}
        {activeCount > 0 && (
          <span className="absolute -top-1 -right-1 flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-action px-1 text-[9.5px] font-bold tabular-nums text-white shadow-chip">
            {activeCount}
          </span>
        )}
      </button>

      {open && (
        <div
          ref={panelRef}
          role="dialog"
          aria-label={t("downloads.title")}
          className="absolute top-[calc(100%+12px)] right-0 z-50 w-[min(92vw,380px)] origin-top-right overflow-hidden rounded-[20px] border border-hairline bg-card shadow-panel"
        >
          <div className="flex items-center gap-2 border-b border-hairline px-4 py-3">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-action/12 text-action">
              <Download size={14} strokeWidth={2.2} />
            </span>
            <span className="text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
              {t("downloads.title")}
            </span>
            {activeCount > 0 && (
              <span className="ml-auto rounded-full bg-action/12 px-2 py-0.5 text-[10.5px] font-semibold tabular-nums text-action">
                {t("downloads.active", { n: activeCount })}
              </span>
            )}
          </div>

          {!hasModelsDir && (
            <div className="flex items-start gap-2.5 border-b border-hairline bg-gold/[0.06] px-4 py-3">
              <Settings2 size={14} className="mt-0.5 shrink-0 text-gold" />
              <div className="min-w-0 flex-1">
                <p className="text-[11.5px] leading-relaxed text-body">
                  {t("downloads.noFolder")}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onOpenSettings();
                  }}
                  className="mt-1.5 cursor-pointer text-[11.5px] font-semibold text-action hover:underline"
                >
                  {t("downloads.openSettings")}
                </button>
              </div>
            </div>
          )}

          {tasks.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-6 py-8 text-center">
              <span className="flex h-11 w-11 items-center justify-center rounded-full border border-hairline bg-parchment text-faint">
                <Download size={18} strokeWidth={1.7} />
              </span>
              <p className="text-[13px] font-semibold text-ink">
                {t("downloads.empty")}
              </p>
              <p className="max-w-[260px] text-[11.5px] leading-relaxed text-muted">
                {t("downloads.empty.hint")}
              </p>
            </div>
          ) : (
            <ul className="max-h-[min(60vh,420px)] divide-y divide-line-soft overflow-y-auto overscroll-contain">
              {tasks.map((task) => {
                const active = isActiveStatus(task.status);
                const pct =
                  task.total_bytes > 0
                    ? Math.min(
                        100,
                        Math.max(
                          0,
                          (task.downloaded_bytes / task.total_bytes) * 100,
                        ),
                      )
                    : 0;
                return (
                  <li
                    key={task.id}
                    data-drop-row
                    className="flex gap-2.5 px-4 py-3"
                  >
                    <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-hairline bg-canvas/60">
                      <StatusIcon status={task.status} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-1.5">
                        <p
                          className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-ink"
                          title={task.model_name}
                        >
                          {task.model_name}
                        </p>
                        <span className="shrink-0 text-[10.5px] font-medium text-faint">
                          {t("downloads.toFolder", { dir: task.target_subdir })}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-[11px] text-muted">
                        {task.status === "completed"
                          ? task.file_name
                          : task.status === "failed"
                            ? t(downloadErrorKey(task.error))
                            : task.version_name
                              ? `${t(downloadStatusKey(task.status))} · ${task.version_name}`
                              : t(downloadStatusKey(task.status))}
                      </p>

                      {(task.status === "downloading" ||
                        task.status === "paused" ||
                        task.status === "queued") && (
                        <>
                          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-parchment">
                            <div
                              className={`h-full rounded-full transition-[width] duration-200 ease-out ${
                                task.status === "paused"
                                  ? "bg-gold"
                                  : "bg-action"
                              }`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <p className="mt-1 flex items-center gap-1.5 text-[10.5px] tabular-nums text-faint">
                            <span>
                              {t("browse.download.progress", {
                                done: formatBytes(task.downloaded_bytes),
                                total:
                                  task.total_bytes > 0
                                    ? formatBytes(task.total_bytes)
                                    : "…",
                              })}
                            </span>
                            {task.total_bytes > 0 && (
                              <span>· {Math.round(pct)}%</span>
                            )}
                          </p>
                        </>
                      )}

                      {task.status === "completed" && (
                        <p className="mt-1 flex items-center gap-1 text-[10.5px] text-leaf-icon">
                          <Check size={11} strokeWidth={2.8} />
                          {t("downloads.status.completed")}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-start gap-1">
                      {(task.status === "downloading" ||
                        task.status === "queued") && (
                        <>
                          <button
                            type="button"
                            onClick={() => void downloads.pause(task.id)}
                            aria-label={t("downloads.pause")}
                            title={t("downloads.pause")}
                            className={ICON_BTN}
                          >
                            <Pause size={12.5} />
                          </button>
                          <button
                            type="button"
                            onClick={() => void downloads.cancel(task.id)}
                            aria-label={t("downloads.cancel")}
                            title={t("downloads.cancel")}
                            className={ICON_BTN}
                          >
                            <X size={13} />
                          </button>
                        </>
                      )}
                      {task.status === "paused" && (
                        <>
                          <button
                            type="button"
                            onClick={() => void downloads.resume(task.id)}
                            aria-label={t("downloads.resume")}
                            title={t("downloads.resume")}
                            className={ICON_BTN}
                          >
                            <Play size={12.5} />
                          </button>
                          <button
                            type="button"
                            onClick={() => void downloads.cancel(task.id)}
                            aria-label={t("downloads.cancel")}
                            title={t("downloads.cancel")}
                            className={ICON_BTN}
                          >
                            <X size={13} />
                          </button>
                        </>
                      )}
                      {task.status === "completed" && (
                        <>
                          <button
                            type="button"
                            onClick={() => reveal(task)}
                            aria-label={t("downloads.reveal")}
                            title={t("downloads.reveal")}
                            className={ICON_BTN}
                          >
                            <FolderOpen size={13} />
                          </button>
                          <button
                            type="button"
                            onClick={() => void downloads.clear(task.id)}
                            aria-label={t("downloads.dismiss")}
                            title={t("downloads.dismiss")}
                            className={ICON_BTN}
                          >
                            <X size={13} />
                          </button>
                        </>
                      )}
                      {!active &&
                        task.status !== "completed" && (
                          <button
                            type="button"
                            onClick={() => void downloads.clear(task.id)}
                            aria-label={t("downloads.dismiss")}
                            title={t("downloads.dismiss")}
                            className={ICON_BTN}
                          >
                            <X size={13} />
                          </button>
                        )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
