import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { animate, createTimeline, stagger, utils } from "animejs";
import { motion } from "motion/react";
import {
  AlertCircle,
  Check,
  Download,
  FolderOpen,
  Loader2,
  Pause,
  Play,
  Settings2,
  Trash2,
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
  const glyphRef = useRef<HTMLSpanElement | null>(null);
  const arrowRef = useRef<SVGGElement | null>(null);
  const trayRef = useRef<SVGPathElement | null>(null);
  const glyphTlRef = useRef<ReturnType<typeof createTimeline> | null>(null);
  const { tasks, activeCount } = downloads;
  // Finished rows (installed, failed, cancelled) are the history the header
  // button can clear; active downloads keep running.
  const clearableCount = tasks.length - activeCount;

  // Drop-in animation: runs before paint so the first frame is already
  // tucked under the button, then rows cascade down one after another.
  useLayoutEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;
    if (reduce) return;
    utils.set(panel, { opacity: 0, y: -26, scale: 0.92 });
    const panelAnim = animate(panel, {
      opacity: [0, 1],
      y: [-26, 0],
      scale: [0.92, 1],
      duration: 620,
      ease: "outBack",
    });
    const rows = Array.from(
      panel.querySelectorAll<HTMLElement>("[data-drop-row]"),
    );
    let rowsAnim: ReturnType<typeof animate> | null = null;
    if (rows.length > 0) {
      utils.set(rows, { opacity: 0, y: -12 });
      rowsAnim = animate(rows, {
        opacity: 1,
        y: 0,
        duration: 400,
        delay: stagger(42, { start: 110 }),
        ease: EASE_OUT,
      });
    }
    return () => {
      panelAnim.revert();
      rowsAnim?.revert();
    };
  }, [open, reduce]);

  // The download glyph itself reacts to every click: opening lifts the arrow,
  // drops it into the tray and lets the tray take the hit with a small
  // overshoot; closing softly retracts. Reduced motion keeps the instant state.
  const playGlyph = useCallback(
    (opening: boolean) => {
      const glyph = glyphRef.current;
      const arrow = arrowRef.current;
      const tray = trayRef.current;
      glyphTlRef.current?.revert();
      glyphTlRef.current = null;
      if (reduce || !glyph || !arrow || !tray) return;
      const tl = createTimeline({
        onComplete: () => {
          if (glyphTlRef.current === tl) glyphTlRef.current = null;
        },
      });
      glyphTlRef.current = tl;
      if (opening) {
        tl.add(arrow, { y: [0, -4.5], duration: 120, ease: "out(2)" }, 0)
          .add(glyph, { scale: [1, 1.05], duration: 140, ease: "out(2)" }, 0)
          .add(arrow, { y: [-4.5, 2.4], duration: 180, ease: "in(2)" }, 90)
          .add(tray, { y: [0, 1.3], duration: 160, ease: "out(2)" }, 250)
          .add(glyph, { scale: [1.05, 1], duration: 420, ease: "outBack(1.3)" }, 250)
          .add(arrow, { y: [2.4, 0], duration: 320, ease: "outBack(1.6)" }, 270)
          .add(tray, { y: [1.3, 0], duration: 320, ease: "outBack(1.8)" }, 270);
      } else {
        tl.add(arrow, { y: [0, -3, 0], duration: 340, ease: "out(3)" }, 0).add(
          glyph,
          { scale: [1, 0.93, 1], duration: 340, ease: "out(3)" },
          0,
        );
      }
    },
    [reduce],
  );

  useEffect(
    () => () => {
      glyphTlRef.current?.revert();
      glyphTlRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!reduce) return;
    glyphTlRef.current?.revert();
    glyphTlRef.current = null;
  }, [reduce]);

  // Every way of closing the popover runs the retract beat so the glyph never
  // freezes mid-pose. Refs keep the window listeners stable while open.
  const close = useCallback(() => {
    if (!open) return;
    setOpen(false);
    playGlyph(false);
  }, [open, playGlyph]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        close();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  const reveal = (task: DownloadTask) => {
    void api.revealFile(task.target_path).catch(() => undefined);
  };

  return (
    <div ref={wrapRef} className="relative shrink-0">
      <motion.button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          playGlyph(next);
        }}
        aria-label={t("downloads.button")}
        title={t("downloads.button")}
        aria-haspopup="dialog"
        aria-expanded={open}
        whileTap={reduce ? undefined : { scale: 0.92 }}
        transition={
          reduce
            ? { duration: 0 }
            : { type: "spring", stiffness: 540, damping: 26, mass: 0.6 }
        }
        className={`relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border transition-colors ${
          open || activeCount > 0
            ? "border-action/35 bg-action/10 text-action"
            : "border-hairline bg-card/55 text-muted hover:border-line-hover hover:text-ink"
        }`}
      >
        {activeCount > 0 ? (
          <Loader2 size={15} className="spin" />
        ) : (
          <span
            ref={glyphRef}
            className="pointer-events-none inline-flex origin-center"
            aria-hidden
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path
                ref={trayRef}
                d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"
              />
              <g ref={arrowRef}>
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" x2="12" y1="15" y2="3" />
              </g>
            </svg>
          </span>
        )}
        {activeCount > 0 && (
          <span className="absolute -top-1 -right-1 flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-action px-1 text-[9.5px] font-bold tabular-nums text-white shadow-chip">
            {activeCount}
          </span>
        )}
      </motion.button>

      {open && (
        <div
          ref={panelRef}
          role="dialog"
          aria-label={t("downloads.title")}
          className="absolute top-[calc(100%+12px)] right-0 z-50 w-[min(92vw,380px)] origin-top-right overflow-hidden rounded-[20px] border border-hairline bg-card shadow-panel"
        >
          <div className="group/head flex items-center gap-2 border-b border-hairline px-4 py-3">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-action/12 text-action">
              <Download size={14} strokeWidth={2.2} />
            </span>
            <span className="text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
              {t("downloads.title")}
            </span>
            <div className="ml-auto flex items-center gap-1.5">
              {activeCount > 0 && (
                <span className="rounded-full bg-action/12 px-2 py-0.5 text-[10.5px] font-semibold tabular-nums text-action">
                  {t("downloads.active", { n: activeCount })}
                </span>
              )}
              {clearableCount > 0 && (
                <button
                  type="button"
                  onClick={() => void downloads.clearHistory().catch(() => undefined)}
                  aria-label={t("downloads.clearHistory")}
                  title={t("downloads.clearHistory")}
                  className="pointer-events-none flex h-7 w-7 translate-x-1 cursor-pointer items-center justify-center rounded-full text-muted opacity-0 transition-[opacity,transform,background-color,color] duration-200 ease-out group-hover/head:pointer-events-auto group-hover/head:translate-x-0 group-hover/head:opacity-100 group-focus-within/head:pointer-events-auto group-focus-within/head:translate-x-0 group-focus-within/head:opacity-100 hover:bg-destructive-soft hover:text-destructive focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-action focus-visible:outline-offset-2 motion-reduce:translate-x-0 motion-reduce:transition-none pointer-coarse:pointer-events-auto pointer-coarse:translate-x-0 pointer-coarse:opacity-100"
                >
                  <Trash2 size={13.5} />
                </button>
              )}
            </div>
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
                    close();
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
                        <span
                          className="max-w-[48%] shrink-0 truncate text-[10.5px] font-medium text-faint"
                          title={task.target_subdir}
                        >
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
                            aria-label={t("downloads.clear")}
                            title={t("downloads.clear")}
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
