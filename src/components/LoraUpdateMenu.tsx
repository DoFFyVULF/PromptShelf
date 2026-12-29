import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { animate, createTimeline, stagger, utils } from "animejs";
import { useReducedMotion } from "motion/react";
import {
  AlertCircle,
  ArrowUp,
  ArrowUpCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Folder,
  Library,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { useI18n } from "../i18n";
import { groupColorStyle } from "../lib/groupStyle";
import {
  cancelLoraUpdates,
  checkLoraUpdates,
  useLoraUpdateState,
} from "../lib/loraUpdates";
import type {
  GroupInfo,
  LoraUpdateResult,
  LoraUpdatesCheckInput,
} from "../lib/types";
import { GroupGlyph } from "./GroupGlyph";
import { useToast } from "./Toasts";

/** The menu sits under the detail panel (z-90) so opening a lora from the
 *  list lets the panel breathe above the closing menu. */
const PANEL_Z = 88;
const DROP_Z = 89;
const PANEL_W = 376;
const PANEL_GAP = 8;
const EDGE = 8;

interface Box {
  left: number;
  top: number;
  width: number;
  originX: number;
  maxHeight: number;
}

/** Fixed panel box for the trigger: right-aligned with the pill, clamped to the
 *  viewport, always opening below the filter bar. */
function geometryFor(r: DOMRect): Box {
  const width = Math.max(
    0,
    Math.min(PANEL_W, window.innerWidth - EDGE * 2),
  );
  const left = Math.min(
    Math.max(r.right - width, EDGE),
    Math.max(EDGE, window.innerWidth - width - EDGE),
  );
  const top = r.bottom + PANEL_GAP;
  const maxHeight = Math.max(0, window.innerHeight - top - EDGE);
  const center = r.left + r.width / 2;
  const originX = Math.min(Math.max(center - left, 18), Math.max(18, width - 18));
  return { left, top, width, originX, maxHeight };
}

/** Focusable menu controls in visual order (disabled ones are skipped). */
function menuItems(panel: HTMLElement | null): HTMLElement[] {
  if (!panel) return [];
  return Array.from(
    panel.querySelectorAll<HTMLElement>("[data-update-item]:not([disabled])"),
  );
}

const TEARDROP =
  "M6 0.8C6 0.8 11.2 7.3 11.2 10.7a5.2 5.2 0 1 1-10.4 0C0.8 7.3 6 0.8 6 0.8Z";

interface LoraUpdateMenuProps {
  groups: GroupInfo[];
  /** Opens a lora's detail panel from an available-update row. */
  onOpenLora: (id: string) => void;
}

/**
 * LoraShelf update control: a quiet pill in the filter bar and a portalled
 * menu of update checks. Opening plays an anime.js beat — a drop of Action
 * Blue falls out of the pill and lands on the menu's top edge, which unfurls
 * from that anchor while its rows cascade in. Reduced motion snaps open.
 */
export function LoraUpdateMenu({ groups, onOpenLora }: LoraUpdateMenuProps) {
  const { t, formatDate } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const { toast } = useToast();
  const menuId = useId();
  const state = useLoraUpdateState();

  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const [seq, setSeq] = useState(0);
  const [box, setBox] = useState<Box>({
    left: 0,
    top: 0,
    width: PANEL_W,
    originX: PANEL_W - 28,
    maxHeight: 0,
  });

  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const dropRef = useRef<SVGSVGElement | null>(null);
  const tailRef = useRef<SVGSVGElement | null>(null);
  const openRef = useRef(false);
  /** True only when the menu was opened from the keyboard, so pointer opens
   *  keep focus on the trigger and don't flash a focus ring inside. */
  const keyboardRef = useRef(false);
  const initialFocusRef = useRef<"first" | "last">("first");
  const lastBoxRef = useRef<Box | null>(null);
  const entryTlRef = useRef<ReturnType<typeof createTimeline> | null>(null);
  const rowsAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const closeTlRef = useRef<ReturnType<typeof createTimeline> | null>(null);

  const checking = state.status === "checking";

  const updates = useMemo(
    () =>
      state.results
        .filter((result) => result.versions.length > 0)
        .sort((a, b) =>
          a.loraName.localeCompare(b.loraName, undefined, {
            numeric: true,
            sensitivity: "base",
          }),
        ),
    [state.results],
  );
  const updateCount = updates.length;
  const hasChecked = state.checkedAt !== null || state.results.length > 0;
  const checkableGroups = useMemo(
    () => groups.filter((group) => group.count > 0),
    [groups],
  );

  const measure = useCallback(() => {
    const el = buttonRef.current;
    if (!el || !el.isConnected) return;
    const next = geometryFor(el.getBoundingClientRect());
    const prev = lastBoxRef.current;
    if (
      prev &&
      prev.left === next.left &&
      prev.top === next.top &&
      prev.width === next.width &&
      prev.originX === next.originX &&
      prev.maxHeight === next.maxHeight
    ) {
      return;
    }
    lastBoxRef.current = next;
    setBox(next);
  }, []);

  const openMenu = useCallback((keyboard: boolean) => {
    const el = buttonRef.current;
    if (!el) return;
    const next = geometryFor(el.getBoundingClientRect());
    lastBoxRef.current = next;
    setBox(next);
    closeTlRef.current?.cancel();
    closeTlRef.current = null;
    keyboardRef.current = keyboard;
    openRef.current = true;
    setMounted(true);
    setSeq((n) => n + 1);
    setOpen(true);
  }, []);

  const close = useCallback(
    (restoreFocus: boolean) => {
      if (!openRef.current) return;
      openRef.current = false;
      setOpen(false);
      entryTlRef.current?.pause();
      rowsAnimRef.current?.pause();
      closeTlRef.current?.cancel();
      closeTlRef.current = null;
      if (restoreFocus) {
        window.requestAnimationFrame(() => {
          buttonRef.current?.focus({ preventScroll: true });
        });
      }
      const panel = panelRef.current;
      if (reduce || !panel) {
        setMounted(false);
        return;
      }
      if (dropRef.current) utils.set(dropRef.current, { opacity: 0 });
      if (tailRef.current) utils.set(tailRef.current, { opacity: 0 });
      const tl = createTimeline({
        onComplete: () => {
          if (closeTlRef.current === tl) closeTlRef.current = null;
          setMounted(false);
        },
      });
      closeTlRef.current = tl;
      tl.add(
        panel,
        {
          opacity: 0,
          scaleX: 0.94,
          scaleY: 0.72,
          duration: 130,
          ease: "in(2)",
        },
        0,
      );
    },
    [reduce],
  );

  const focusEdgeItem = useCallback((edge: "first" | "last") => {
    const items = menuItems(panelRef.current);
    if (items.length === 0) return;
    const target = edge === "last" ? items[items.length - 1] : items[0];
    target.focus({ preventScroll: true });
  }, []);

  // Entry beat: drop falls, panel unfurls from the drop's landing point, rows
  // cascade in. Runs before paint so the first frame is already hidden.
  useLayoutEffect(() => {
    if (!mounted) return;
    const panel = panelRef.current;
    if (!panel) return;
    const b = lastBoxRef.current ?? box;
    panel.style.transformOrigin = `${b.originX}px 0px`;
    const drop = dropRef.current;
    const tail = tailRef.current;

    if (reduce) {
      utils.set(panel, { opacity: 1, scaleX: 1, scaleY: 1 });
      if (drop) utils.set(drop, { opacity: 0 });
      if (tail) utils.set(tail, { opacity: 0 });
      return;
    }

    const rows = Array.from(
      panel.querySelectorAll<HTMLElement>("[data-update-row]"),
    );
    utils.set(panel, { opacity: 0, scaleX: 0.42, scaleY: 0.06 });
    if (rows.length > 0) utils.set(rows, { opacity: 0, y: 7 });

    const trigger = buttonRef.current?.getBoundingClientRect();
    const startX = trigger
      ? trigger.left + trigger.width / 2
      : b.left + b.originX;
    const startY = trigger ? trigger.bottom - 18 : b.top - 26;
    const hitY = b.top - 14;

    if (drop) {
      utils.set(drop, {
        x: startX - 6,
        y: startY,
        opacity: 1,
        scaleX: 0.9,
        scaleY: 0.82,
      });
    }
    if (tail) {
      utils.set(tail, {
        x: startX - 3.5,
        y: startY - 2,
        opacity: 1,
        scaleX: 0.85,
        scaleY: 0.8,
      });
    }

    const tl = createTimeline({
      onComplete: () => {
        if (entryTlRef.current === tl) entryTlRef.current = null;
      },
    });
    entryTlRef.current = tl;

    if (drop) {
      tl.add(
        drop,
        {
          y: [startY, hitY],
          scaleX: [0.9, 1.05],
          scaleY: [0.82, 1.18],
          duration: 220,
          ease: "in(2)",
        },
        0,
      ).add(
        drop,
        {
          scaleX: [1.05, 2.2],
          scaleY: [1.18, 0.24],
          opacity: [1, 0],
          duration: 150,
          ease: "out(2)",
        },
        215,
      );
    }
    if (tail) {
      tl.add(
        tail,
        {
          y: [startY - 2, hitY + 4],
          scaleX: [0.85, 1],
          scaleY: [0.8, 1.12],
          duration: 200,
          ease: "in(2)",
        },
        90,
      ).add(
        tail,
        {
          scaleX: [1, 1.9],
          scaleY: [1.12, 0.28],
          opacity: [1, 0],
          duration: 130,
          ease: "out(2)",
        },
        285,
      );
    }
    tl.add(
      panel,
      {
        opacity: [0, 1],
        scaleX: [0.42, 1],
        scaleY: [0.06, 1],
        duration: 380,
        ease: "out(4)",
      },
      200,
    );

    let rowsAnim: ReturnType<typeof animate> | null = null;
    if (rows.length > 0) {
      rowsAnim = animate(rows, {
        opacity: [0, 1],
        y: [7, 0],
        duration: 230,
        delay: stagger(14, { start: 300 }),
        ease: "out(3)",
        onComplete: () => {
          if (rowsAnimRef.current === rowsAnim) rowsAnimRef.current = null;
        },
      });
      rowsAnimRef.current = rowsAnim;
    }

    return () => {
      if (entryTlRef.current === tl) entryTlRef.current = null;
      if (rowsAnimRef.current === rowsAnim) rowsAnimRef.current = null;
      tl.revert();
      rowsAnim?.revert();
    };
    // Only a fresh mount/reopen replays the entry; geometry follows separately.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounted, seq, reduce]);

  // Follow the trigger every frame while open: the filter bar is part of a
  // layout-animated header, so the portalled panel must track it.
  useLayoutEffect(() => {
    if (!open) return;
    measure();
    let frame = 0;
    const tick = () => {
      measure();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [open, measure]);

  // Keyboard opens land on the first/last control immediately; pointer opens
  // leave focus on the trigger.
  useLayoutEffect(() => {
    if (!open || !keyboardRef.current) return;
    focusEdgeItem(initialFocusRef.current);
  }, [open, seq, focusEdgeItem]);

  // A pointer anywhere outside the trigger or the panel dismisses the menu.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        buttonRef.current?.contains(target) ||
        panelRef.current?.contains(target)
      ) {
        return;
      }
      close(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [open, close]);

  // Focus leaving the control dismisses the menu (a dialog, Cmd+F, Tab…).
  useEffect(() => {
    if (!open) return;
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        panelRef.current?.contains(target) ||
        buttonRef.current?.contains(target)
      ) {
        return;
      }
      close(false);
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [open, close]);

  // Capture-phase Esc closes and hands focus back before the shelf's global
  // shortcut handler can act on the same keypress.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close(true);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, close]);

  useEffect(
    () => () => {
      closeTlRef.current?.cancel();
      closeTlRef.current = null;
    },
    [],
  );

  const runCheck = useCallback(
    async (input: LoraUpdatesCheckInput = {}) => {
      try {
        await checkLoraUpdates(input);
      } catch {
        toast(t("updates.failed"), "error");
      }
    },
    [t, toast],
  );

  const onTriggerPointerDown = () => {
    keyboardRef.current = false;
  };

  const onTriggerClick = () => {
    if (openRef.current) close(false);
    else openMenu(false);
  };

  const onTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      keyboardRef.current = true;
      const edge = e.key === "ArrowUp" ? "last" : "first";
      initialFocusRef.current = edge;
      if (openRef.current) focusEdgeItem(edge);
      else openMenu(true);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      keyboardRef.current = true;
      initialFocusRef.current = "first";
      if (openRef.current) close(false);
      else openMenu(true);
    }
  };

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Tab") {
      e.preventDefault();
      close(true);
      return;
    }
    if (
      e.key !== "ArrowDown" &&
      e.key !== "ArrowUp" &&
      e.key !== "Home" &&
      e.key !== "End"
    ) {
      return;
    }
    const items = menuItems(panelRef.current);
    if (items.length === 0) return;
    e.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLElement);
    let next = 0;
    if (e.key === "ArrowDown") {
      next = current < 0 ? 0 : (current + 1) % items.length;
    } else if (e.key === "ArrowUp") {
      next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
    } else if (e.key === "Home") {
      next = 0;
    } else {
      next = items.length - 1;
    }
    items[next].focus({ preventScroll: true });
  };

  const skipped = state.noSource + state.notFound + state.failed;
  const progressPct =
    state.total > 0
      ? Math.min(100, Math.max(0, (state.current / state.total) * 100))
      : 0;
  const showFooter =
    state.checkedAt !== null ||
    state.total > 0 ||
    state.status === "cancelled";

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t("updates.trigger")}
        title={t("updates.trigger")}
        onPointerDown={onTriggerPointerDown}
        onClick={onTriggerClick}
        onKeyDown={onTriggerKeyDown}
        className={`press flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border py-0 pr-2 pl-2.5 text-[12.5px] font-medium outline-none transition-colors duration-200 focus-visible:border-line-active focus-visible:shadow-focus ${
          open || updateCount > 0
            ? "border-action/30 bg-action/[0.07] text-action"
            : "border-hairline bg-card text-body hover:bg-parchment"
        }`}
      >
        {checking ? (
          <Loader2 size={13} className="spin shrink-0" aria-hidden />
        ) : (
          <RefreshCw
            size={13}
            strokeWidth={2.1}
            className={`shrink-0 ${
              open || updateCount > 0 ? "text-action" : "text-faint"
            }`}
            aria-hidden
          />
        )}
        <span>{t("updates.title")}</span>
        {updateCount > 0 && (
          <span className="flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-action px-1 text-[10px] font-semibold tabular-nums text-white">
            {updateCount}
          </span>
        )}
        <ChevronDown
          size={12}
          aria-hidden
          className={`shrink-0 transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${
            open ? "rotate-180" : ""
          } ${open || updateCount > 0 ? "text-action/70" : "text-faint"}`}
        />
      </button>

      {mounted &&
        createPortal(
          <>
            <svg
              ref={dropRef}
              aria-hidden
              width={12}
              height={16}
              viewBox="0 0 12 16"
              className="pointer-events-none fixed top-0 left-0 overflow-visible"
              style={{ zIndex: DROP_Z, opacity: 0, transformOrigin: "50% 100%" }}
            >
              <path d={TEARDROP} fill="var(--color-action)" />
            </svg>
            <svg
              ref={tailRef}
              aria-hidden
              width={7}
              height={10}
              viewBox="0 0 12 16"
              className="pointer-events-none fixed top-0 left-0 overflow-visible"
              style={{ zIndex: DROP_Z, opacity: 0, transformOrigin: "50% 100%" }}
            >
              <path d={TEARDROP} fill="var(--color-action)" opacity={0.72} />
            </svg>

            <div
              ref={panelRef}
              id={menuId}
              role="menu"
              aria-label={t("updates.title")}
              onKeyDown={onMenuKeyDown}
              style={{
                position: "fixed",
                left: box.left,
                top: box.top,
                width: box.width,
                maxHeight: box.maxHeight,
                zIndex: PANEL_Z,
                pointerEvents: open ? undefined : "none",
                transformOrigin: `${box.originX}px 0px`,
              }}
              className="flex flex-col overflow-hidden rounded-[18px] border border-hairline bg-card/95 shadow-tile-hover backdrop-blur-xl"
            >
              {/* header */}
              <div className="flex shrink-0 items-center gap-2.5 border-b border-line-soft px-4 py-3.5">
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-action/10 text-action"
                  aria-hidden
                >
                  {checking ? (
                    <RefreshCw size={15} strokeWidth={2.1} className="spin" />
                  ) : (
                    <ArrowUpCircle size={16} strokeWidth={2} />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
                    {t("updates.title")}
                  </p>
                  <p className="mt-0.5 truncate text-[11px] text-faint">
                    {t("updates.subtitle")}
                  </p>
                </div>
                {updateCount > 0 && (
                  <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-action/10 px-1.5 text-[11px] font-semibold tabular-nums text-action">
                    {updateCount}
                  </span>
                )}
              </div>

              {/* scrollable body */}
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pt-1 pb-2">
                {checking && (
                  <div
                    data-update-row
                    className="mx-2 mt-2.5 rounded-[14px] border border-action/20 bg-action/[0.05] px-3.5 py-3"
                  >
                    <div className="flex items-center gap-2">
                      <Loader2
                        size={14}
                        className="spin shrink-0 text-action"
                        aria-hidden
                      />
                      <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">
                        {t("updates.running")}
                      </span>
                    </div>
                    {state.currentLora && (
                      <p
                        className="mt-1 truncate pl-6 text-[11.5px] text-muted"
                        title={state.currentLora}
                      >
                        {state.currentLora}
                      </p>
                    )}
                    <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-action/12">
                      <div
                        className="h-full rounded-full bg-action transition-[width] duration-300 ease-out"
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <span className="text-[11px] tabular-nums text-faint">
                        {t("updates.runningProgress", {
                          current: state.current,
                          total: state.total,
                        })}
                      </span>
                      <button
                        type="button"
                        role="menuitem"
                        data-update-item
                        onClick={() => void cancelLoraUpdates()}
                        className="press-bg h-6.5 cursor-pointer rounded-full border border-hairline bg-card px-2.5 text-[11.5px] font-medium text-body outline-none transition-colors hover:bg-parchment hover:text-ink focus-visible:bg-parchment focus-visible:shadow-focus"
                      >
                        {t("updates.cancel")}
                      </button>
                    </div>
                  </div>
                )}

                {state.status === "error" && (
                  <div
                    data-update-row
                    className="mx-2 mt-2.5 flex items-start gap-2.5 rounded-[12px] border border-gold/25 bg-gold/[0.06] px-3 py-2.5"
                  >
                    <AlertCircle
                      size={14}
                      className="mt-0.5 shrink-0 text-gold"
                      aria-hidden
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-[12px] font-medium text-ink">
                        {t("updates.failed")}
                      </p>
                      {state.error && (
                        <p className="mt-0.5 text-[11px] leading-snug break-words text-muted">
                          {state.error}
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {/* check whole shelf */}
                <div data-update-row className="mt-2">
                  <button
                    type="button"
                    role="menuitem"
                    data-update-item
                    aria-disabled={checking}
                    onClick={() => {
                      if (!checking) void runCheck();
                    }}
                    title={t("updates.checkAll.hint")}
                    className={`group/row flex min-h-[50px] w-full items-center gap-2.5 rounded-[12px] px-2.5 py-2 text-left outline-none transition-colors duration-150 focus-visible:bg-parchment ${
                      checking
                        ? "cursor-default opacity-55"
                        : "cursor-pointer hover:bg-parchment"
                    }`}
                  >
                    <span
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] bg-action/10 text-action"
                      aria-hidden
                    >
                      <Library size={14} strokeWidth={2} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-ink">
                        {t("updates.checkAll")}
                      </span>
                      <span className="mt-0.5 block truncate text-[11px] text-faint">
                        {t("updates.checkAll.hint")}
                      </span>
                    </span>
                    <RefreshCw
                      size={13}
                      className={`shrink-0 text-faint ${
                        checking
                          ? "spin text-action"
                          : "opacity-0 transition-opacity duration-150 group-hover/row:opacity-100"
                      }`}
                      aria-hidden
                    />
                  </button>
                </div>

                {/* per-group checks */}
                {checkableGroups.length > 0 && (
                  <div className="mt-3">
                    <p
                      data-update-row
                      className="px-3 pb-1 text-[10.5px] font-semibold tracking-[0.06em] text-faint uppercase select-none"
                    >
                      {t("updates.checkGroup")}
                    </p>
                    <div className="space-y-0.5">
                      {checkableGroups.map((group) => {
                        const tint = groupColorStyle(group.color);
                        return (
                          <button
                            key={group.id}
                            type="button"
                            role="menuitem"
                            data-update-item
                            data-update-row
                            aria-disabled={checking}
                            onClick={() => {
                              if (!checking)
                                void runCheck({ groupId: group.id });
                            }}
                            title={t("updates.checkGroupNamed", {
                              name: group.name,
                            })}
                            className={`group/row flex h-8.5 w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left outline-none transition-colors duration-150 focus-visible:bg-parchment ${
                              checking
                                ? "cursor-default opacity-55"
                                : "cursor-pointer hover:bg-parchment/70"
                            }`}
                          >
                            <span
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-parchment text-faint"
                              aria-hidden
                            >
                              <GroupGlyph
                                group={group}
                                size={13}
                                fallback={<Folder size={13} />}
                              />
                            </span>
                            <span
                              className={`min-w-0 flex-1 truncate text-[12.5px] font-medium ${
                                tint ? "group-tint" : "text-body"
                              }`}
                              style={tint}
                            >
                              {group.name}
                            </span>
                            <span className="shrink-0 text-[11px] tabular-nums text-faint">
                              {group.count}
                            </span>
                            <RefreshCw
                              size={12.5}
                              className={`shrink-0 text-faint transition-opacity duration-150 ${
                                checking
                                  ? "opacity-0"
                                  : "opacity-0 group-hover/row:opacity-100"
                              }`}
                              aria-hidden
                            />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* available updates */}
                {updates.length > 0 && (
                  <div className="mt-2 border-t border-line-soft pt-2">
                    <div
                      data-update-row
                      className="flex items-center justify-between px-3 pb-1"
                    >
                      <p className="text-[10.5px] font-semibold tracking-[0.06em] text-faint uppercase select-none">
                        {t("updates.available")}
                      </p>
                      <span className="rounded-full bg-action/10 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-action">
                        {updates.length}
                      </span>
                    </div>
                    <div className="space-y-0.5">
                      {updates.map((result) => (
                        <UpdateResultRow
                          key={result.loraId}
                          result={result}
                          onOpen={() => {
                            close(false);
                            onOpenLora(result.loraId);
                          }}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {updates.length === 0 && !checking && (
                  <div
                    data-update-row
                    className="flex flex-col items-center gap-2 px-6 py-7 text-center"
                  >
                    <span
                      className="flex h-11 w-11 items-center justify-center rounded-full border border-hairline bg-parchment text-faint"
                      aria-hidden
                    >
                      {hasChecked ? (
                        <CheckCircle2 size={18} strokeWidth={1.7} />
                      ) : (
                        <ArrowUpCircle size={18} strokeWidth={1.7} />
                      )}
                    </span>
                    <p className="text-[13px] font-semibold text-ink">
                      {hasChecked
                        ? t("updates.none.foundTitle")
                        : t("updates.none.title")}
                    </p>
                    <p className="max-w-[260px] text-[11.5px] leading-relaxed text-muted">
                      {hasChecked
                        ? t("updates.none.foundHint")
                        : t("updates.none.hint")}
                    </p>
                  </div>
                )}
              </div>

              {showFooter && (
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line-soft px-4 py-2.5 text-[11px] text-faint">
                  <span>
                    {state.status === "cancelled"
                      ? t("updates.cancelled")
                      : state.checkedAt
                        ? t("updates.lastCheck", {
                            date: formatDate(state.checkedAt),
                          })
                        : ""}
                  </span>
                  {state.total > 0 && !checking && (
                    <span className="tabular-nums">
                      {t("updates.summary.stats", {
                        found: state.updatesFound,
                        upToDate: state.upToDate,
                        skipped,
                      })}
                    </span>
                  )}
                </div>
              )}
            </div>
          </>,
          document.body,
        )}
    </>
  );
}

function UpdateResultRow({
  result,
  onOpen,
}: {
  result: LoraUpdateResult;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const latest = result.versions[0];
  const latestName = latest?.name?.trim() || t("updates.versionFallback");
  const extra = result.versions.length - 1;
  const baseModel = result.baseModel || latest?.baseModel || "";
  const hint =
    result.versions.length > 1
      ? t("updates.card.hintMany", {
          n: result.versions.length,
          version: latestName,
        })
      : t("updates.card.hint", { version: latestName });

  return (
    <button
      type="button"
      role="menuitem"
      data-update-item
      data-update-row
      title={hint}
      aria-label={t("updates.openLora", { name: result.loraName })}
      onClick={onOpen}
      className="press-bg group/row flex w-full cursor-pointer items-center gap-2.5 rounded-[12px] px-2.5 py-2 text-left outline-none transition-colors duration-150 hover:bg-parchment focus-visible:bg-parchment"
    >
      <span
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] bg-action/10 text-action"
        aria-hidden
      >
        <ArrowUp size={14} strokeWidth={2.4} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">
            {result.loraName}
          </span>
          {extra > 0 && (
            <span className="shrink-0 rounded-full bg-action/10 px-1.5 py-[1px] text-[10px] font-semibold tabular-nums text-action">
              +{extra}
            </span>
          )}
        </span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px]">
          <span className="min-w-0 truncate font-medium text-action">
            {latestName}
          </span>
          {baseModel && (
            <>
              <span className="shrink-0 text-faint" aria-hidden>
                ·
              </span>
              <span className="min-w-0 truncate text-faint">{baseModel}</span>
            </>
          )}
        </span>
      </span>
      <ChevronRight
        size={13}
        className="shrink-0 text-faint opacity-0 transition-opacity duration-150 group-hover/row:opacity-100"
        aria-hidden
      />
    </button>
  );
}
