import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { Compass, SquareArrowOutUpRight } from "lucide-react";
import { useI18n } from "../i18n";
import { openExploreWindow } from "../lib/exploreWindow";
import { useToast } from "./Toasts";

const EASE = [0.32, 0.72, 0, 1] as const;
const LAYOUT_SPRING = { type: "spring", stiffness: 520, damping: 40, mass: 1 } as const;
const MENU_W = 232;
const GAP = 8;
const EDGE = 10;

interface ExploreMenuProps {
  /** Localized button label ("Explore Civitai"). */
  label: string;
  /** Opens Explore in this window (the shelf's own room switch). */
  onOpen: () => void;
  reduce: boolean;
  layout: boolean;
}

interface MenuBox {
  left: number;
  top: number;
  up: boolean;
}

/**
 * The header's Explore button. Left click / Enter opens a small two-action
 * menu (open here or in its own window); middle click skips the menu and
 * opens the detached window directly. The panel is portalled to <body>
 * because the frosted header would otherwise become its containing block.
 */
export function ExploreMenu({ label, onOpen, reduce, layout }: ExploreMenuProps) {
  const { t } = useI18n();
  const { toast } = useToast();
  const menuId = useId();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [open, setOpen] = useState(false);
  const [box, setBox] = useState<MenuBox>({ left: 0, top: 0, up: false });

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => buttonRef.current?.focus({ preventScroll: true }));
    }
  }, []);

  const launchNewWindow = useCallback(() => {
    setOpen(false);
    void openExploreWindow(label).catch(() => toast(t("toast.error"), "error"));
  }, [label, t, toast]);

  const measure = useCallback(() => {
    const el = buttonRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const height = panelRef.current?.offsetHeight ?? 92;
    const below = window.innerHeight - r.bottom - GAP - EDGE;
    const above = r.top - GAP - EDGE;
    const up = height > below && above > below;
    const left = Math.max(EDGE, Math.min(r.right - MENU_W, window.innerWidth - MENU_W - EDGE));
    const top = up ? Math.max(EDGE, r.top - GAP - height) : r.bottom + GAP;
    setBox((prev) => (prev.left === left && prev.top === top && prev.up === up ? prev : { left, top, up }));
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    measure();
  }, [open, measure]);

  // Focus the first action after the panel mounts, so keyboard users land on
  // an action instead of having to tab through the header again.
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => itemRefs.current[0]?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onResize = () => setOpen(false);
    const onScroll = (e: Event) => {
      if (panelRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (buttonRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      closeMenu(true);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, closeMenu]);

  const onPanelKey = (e: React.KeyboardEvent) => {
    const items = itemRefs.current.filter(Boolean) as HTMLButtonElement[];
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      const next = (Math.max(0, current) + step + items.length) % items.length;
      items[next]?.focus({ preventScroll: true });
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus({ preventScroll: true });
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus({ preventScroll: true });
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  const rowClass =
    "press-bg group flex h-10 w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 text-left outline-none transition-colors duration-150 hover:bg-parchment focus-visible:bg-parchment focus-visible:shadow-focus";
  const iconClass =
    "shrink-0 text-faint transition-colors duration-150 group-hover:text-action group-focus-visible:text-action";

  return (
    <>
      <motion.button
        ref={buttonRef}
        type="button"
        layout={layout}
        transition={LAYOUT_SPRING}
        whileTap={reduce ? undefined : { scale: 0.96 }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={label}
        onClick={() => (open ? closeMenu() : setOpen(true))}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        onMouseDown={(e) => {
          // Stop the middle-button autoscroll so the wheel click stays a clean
          // "open in new window" gesture.
          if (e.button === 1) e.preventDefault();
        }}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            launchNewWindow();
          }
        }}
        className={`btn-ghost press-bg cursor-pointer ${open ? "border-line-active bg-parchment" : ""}`}
      >
        <Compass size={15.5} strokeWidth={2} />
        <span className="hidden xl:inline">{label}</span>
      </motion.button>

      {createPortal(
        <AnimatePresence>
          {open && (
            <motion.div
              ref={panelRef}
              id={menuId}
              role="menu"
              aria-label={label}
              onKeyDown={onPanelKey}
              initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.94, y: box.up ? 4 : -4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={
                reduce
                  ? { opacity: 0 }
                  : {
                      opacity: 0,
                      scale: 0.97,
                      y: box.up ? 3 : -3,
                      transition: { type: "tween", duration: 0.12, ease: EASE },
                    }
              }
              transition={
                reduce
                  ? { duration: 0.12, ease: EASE }
                  : { type: "spring", stiffness: 560, damping: 34, mass: 0.8 }
              }
              style={{
                position: "fixed",
                left: box.left,
                top: box.top,
                width: MENU_W,
                zIndex: 140,
                transformOrigin: box.up ? "bottom right" : "top right",
              }}
              className="flex flex-col overflow-hidden rounded-[16px] border border-hairline bg-card/95 p-1.5 shadow-tile-hover backdrop-blur-2xl"
            >
              <button
                ref={(el) => {
                  itemRefs.current[0] = el;
                }}
                type="button"
                role="menuitem"
                onClick={() => {
                  closeMenu();
                  onOpen();
                }}
                className={rowClass}
              >
                <Compass size={15} strokeWidth={2} className={iconClass} aria-hidden />
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                  {t("browse.openHere")}
                </span>
              </button>
              <div className="mx-2 my-1 h-px bg-line-soft" aria-hidden />
              <button
                ref={(el) => {
                  itemRefs.current[1] = el;
                }}
                type="button"
                role="menuitem"
                onClick={() => {
                  closeMenu(true);
                  launchNewWindow();
                }}
                className={rowClass}
              >
                <SquareArrowOutUpRight size={15} strokeWidth={2} className={iconClass} aria-hidden />
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                  {t("browse.openNewWindow")}
                </span>
              </button>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}
