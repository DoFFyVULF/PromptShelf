import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  RefObject,
} from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Compass, ExternalLink } from "lucide-react";
import { useI18n } from "../i18n";
import { parseCivitaiImageUrl, parseCivitaiModelUrl } from "../lib/civitaiBrowse";

const EASE = [0.32, 0.72, 0, 1] as const;
const MENU_W = 212;
/** Two 34px rows + 4px padding + 1px border each side. */
const MENU_H = 80;
const MENU_H_SINGLE = 48;
/** Keep the bubble this far inside the confining panel so its rounded
 *  corners never tuck under the panel's own radius. */
const PANEL_EDGE = 12;
const VIEWPORT_EDGE = 8;
const ANCHOR_GAP = 7;

interface MenuBox {
  left: number;
  top: number;
  width: number;
  maxHeight: number | null;
  up: boolean;
  ready: boolean;
}

const INITIAL_BOX: MenuBox = {
  left: 0,
  top: 0,
  width: MENU_W,
  maxHeight: null,
  up: false,
  ready: false,
};

interface CivitaiLinkButtonProps {
  /** CivitAI page behind the card/lora. */
  url: string;
  /** Trigger label, also used as the menu's accessible name. */
  label: string;
  /** Panel the chooser must stay inside (falls back to the viewport). */
  boundaryRef?: RefObject<HTMLElement>;
  /** Opens the model card inside the app (stacked over the shelf). */
  onOpenInApp: (url: string) => void;
  /** Opens the page in the system browser. */
  onOpenInBrowser: (url: string) => void;
}

/**
 * "CivitAI page" link for the detail panels. A model page (lora cards) or an
 * image page (prompt cards) opens a small anchored chooser first — the page
 * in the in-app viewer, or civitai.com in the system browser. Links the app
 * can't show (e.g. posts) still go straight to the browser. Portalled to
 * <body> and anchored to the link, flipping above when the panel leaves no
 * room below.
 */
export function CivitaiLinkButton({
  url,
  label,
  boundaryRef,
  onOpenInApp,
  onOpenInBrowser,
}: CivitaiLinkButtonProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const canOpenInApp =
    parseCivitaiModelUrl(url) !== null || parseCivitaiImageUrl(url) !== null;

  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  /** Backdrop mousedown unmounts it before mouseup — swallow the click that
   *  would otherwise land back on the trigger and reopen the menu at once. */
  const closedAt = useRef(0);
  /** Which row receives focus when the menu opens from the keyboard. */
  const openFocus = useRef<"first" | "last">("first");
  const [box, setBox] = useState<MenuBox>(INITIAL_BOX);

  const measure = useCallback(() => {
    const el = anchorRef.current;
    if (!el) return;
    if (!el.isConnected) {
      setOpen(false);
      return;
    }

    // Confine to the host panel when there is one, and always to the viewport.
    let left = VIEWPORT_EDGE;
    let right = window.innerWidth - VIEWPORT_EDGE;
    let top = VIEWPORT_EDGE;
    let bottom = window.innerHeight - VIEWPORT_EDGE;
    const boundary = boundaryRef?.current;
    if (boundary && boundary.isConnected) {
      const b = boundary.getBoundingClientRect();
      left = Math.max(left, b.left + PANEL_EDGE);
      right = Math.min(right, b.right - PANEL_EDGE);
      top = Math.max(top, b.top + PANEL_EDGE);
      bottom = Math.min(bottom, b.bottom - PANEL_EDGE);
    }

    const width = Math.max(0, Math.min(MENU_W, right - left));
    const r = el.getBoundingClientRect();
    const contentH = canOpenInApp ? MENU_H : MENU_H_SINGLE;

    const spaceBelow = bottom - (r.bottom + ANCHOR_GAP);
    const spaceAbove = r.top - ANCHOR_GAP - top;

    let up: boolean;
    if (spaceBelow >= contentH) up = false;
    else if (spaceAbove >= contentH) up = true;
    else up = spaceAbove > spaceBelow;

    const space = Math.max(0, up ? spaceAbove : spaceBelow);
    const maxHeight = space < contentH ? space : null;
    const usedH = maxHeight ?? contentH;

    const y = up ? r.top - ANCHOR_GAP - usedH : r.bottom + ANCHOR_GAP;
    const clampedY = Math.min(Math.max(y, top), Math.max(top, bottom - usedH));
    const clampedX = Math.min(Math.max(r.left, left), Math.max(left, right - width));

    setBox((prev) =>
      prev.left === clampedX &&
      prev.top === clampedY &&
      prev.width === width &&
      prev.maxHeight === maxHeight &&
      prev.up === up &&
      prev.ready
        ? prev
        : { left: clampedX, top: clampedY, width, maxHeight, up, ready: true }
    );
  }, [canOpenInApp, boundaryRef]);

  useLayoutEffect(() => {
    if (!open) {
      setBox(INITIAL_BOX);
      return;
    }
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, measure]);

  // Capture-phase Esc so the chooser dismisses before the host panel's own
  // Esc handler can act on the same keypress.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setOpen(false);
      anchorRef.current?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  // Move focus into the menu once it is on screen; keyboard users land on a
  // row straight away, pointer users keep the visible focus ring off the link.
  useEffect(() => {
    if (!open) return;
    const items = menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    if (!items?.length) return;
    const target = openFocus.current === "last" ? items[items.length - 1] : items[0];
    target.focus({ preventScroll: true });
  }, [open]);

  const close = useCallback(() => setOpen(false), []);

  const act = (fn: () => void) => {
    fn();
    close();
  };

  const onTriggerClick = () => {
    if (performance.now() - closedAt.current < 250) return;
    if (!canOpenInApp) {
      onOpenInBrowser(url);
      return;
    }
    openFocus.current = "first";
    setOpen((v) => !v);
  };

  const onTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!canOpenInApp || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    openFocus.current = e.key === "ArrowUp" ? "last" : "first";
    setOpen(true);
  };

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(idx + 1) % items.length].focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length].focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1].focus();
    } else if (e.key === "Tab") {
      // Let Tab move on naturally; the menu just steps out of the way.
      close();
    }
  };

  const motionProps = reduce
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: { duration: 0.12 } }
    : {
        initial: { opacity: 0, y: box.up ? 8 : -8, scale: 0.97 },
        animate: { opacity: 1, y: 0, scale: 1 },
        exit: { opacity: 0, y: box.up ? 6 : -6, scale: 0.97 },
        transition: { duration: 0.28, ease: EASE },
      };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={onTriggerClick}
        onKeyDown={onTriggerKeyDown}
        title={url}
        aria-label={label}
        aria-haspopup={canOpenInApp ? "menu" : undefined}
        aria-expanded={canOpenInApp ? open : undefined}
        className="press -mx-1 flex cursor-pointer items-center gap-1.5 rounded-md px-1 text-[12.5px] text-action transition-opacity hover:opacity-80"
      >
        <ExternalLink size={12.5} className="shrink-0" />
        {label}
      </button>

      {createPortal(
        <>
          {open && (
            <div
              className="fixed inset-0 z-[125]"
              aria-hidden
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
                closedAt.current = performance.now();
                close();
              }}
            />
          )}
          <AnimatePresence>
            {open && (
              <motion.div
                key="civitai-link-menu"
                ref={menuRef}
                role="menu"
                aria-label={label}
                {...motionProps}
                onKeyDown={onMenuKeyDown}
                style={{
                  position: "fixed",
                  left: box.left,
                  top: box.top,
                  width: box.width,
                  maxHeight: box.maxHeight ?? undefined,
                  zIndex: 130,
                  transformOrigin: box.up ? "bottom left" : "top left",
                  visibility: box.ready ? undefined : "hidden",
                }}
                className="overflow-x-hidden overflow-y-auto overscroll-contain rounded-card border border-hairline bg-card/95 p-1 shadow-tile-hover backdrop-blur-xl"
              >
                {canOpenInApp && (
                  <ChoiceRow
                    icon={<Compass size={13} />}
                    label={t("detail.lora.openInApp")}
                    accent
                    onClick={() => act(() => onOpenInApp(url))}
                  />
                )}
                <ChoiceRow
                  icon={<ExternalLink size={13} />}
                  label={t("detail.lora.openInBrowser")}
                  onClick={() => act(() => onOpenInBrowser(url))}
                />
              </motion.div>
            )}
          </AnimatePresence>
        </>,
        document.body,
      )}
    </>
  );
}

/** Compact one-line option: a quiet icon tile + label, sized for a popover
 *  that should read as a quick two-way choice, not a full action sheet. */
function ChoiceRow({
  icon,
  label,
  accent,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  accent?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`press group/row flex h-[34px] w-full cursor-pointer items-center gap-2 rounded-[9px] px-1.5 text-left text-[12.5px] font-medium transition-colors duration-150 ${
        accent ? "text-action hover:bg-action/[0.07]" : "text-body hover:bg-parchment hover:text-ink"
      }`}
    >
      <span
        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] transition-colors duration-150 ${
          accent
            ? "bg-action/10 text-action group-hover/row:bg-action/15"
            : "bg-parchment text-faint group-hover/row:bg-card group-hover/row:text-muted"
        }`}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}
