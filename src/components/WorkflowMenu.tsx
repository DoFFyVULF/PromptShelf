import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { FolderOpen, Workflow } from "lucide-react";
import { useI18n } from "../i18n";

const EASE = [0.32, 0.72, 0, 1] as const;
const MENU_W = 224;
/** Keep the menu this far inside the confining panel so its rounded corners
 *  never tuck under the panel's own radius. */
const PANEL_EDGE = 12;
const VIEWPORT_EDGE = 8;
const ANCHOR_GAP = 7;
/** Fallback height until the menu is measured (one frame, before paint). */
const ESTIMATE_H = 104;

interface WorkflowMenuState {
  /** The "Open" button the menu anchors to. */
  anchor: HTMLElement;
}

interface WorkflowMenuProps {
  /** Null → closed. */
  menu: WorkflowMenuState | null;
  /** Panel the menu must stay inside (falls back to the viewport). */
  boundaryRef?: RefObject<HTMLElement>;
  onClose: () => void;
  onOpenInComfy: () => void;
  onOpenFolder: () => void;
}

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
  ready: false
};

/**
 * Dropdown for a saved ComfyUI workflow in the card detail: open it in the
 * local ComfyUI or reveal the JSON in the file manager. Portalled to <body>
 * and anchored to the button, but clamped to the dialog panel — it flips
 * above when there is no room below, so it never leaves the open card.
 */
export function WorkflowMenu({ menu, boundaryRef, onClose, onOpenInComfy, onOpenFolder }: WorkflowMenuProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const open = menu !== null;

  const menuRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<MenuBox>(INITIAL_BOX);

  const measure = useCallback(() => {
    const el = menu?.anchor;
    if (!el) return;
    if (!el.isConnected) {
      onClose();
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

    // Measure the natural content height even when a max-height from a
    // previous placement is currently clamping the menu.
    const node = menuRef.current;
    const natural = node
      ? Math.max(node.scrollHeight + (node.offsetHeight - node.clientHeight), node.offsetHeight)
      : ESTIMATE_H;
    const contentH = natural || ESTIMATE_H;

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
    // Right-align to the button like a popover, staying inside the panel.
    const idealX = r.right - width;
    const clampedX = Math.min(Math.max(idealX, left), Math.max(left, right - width));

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
  }, [menu, boundaryRef, onClose]);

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

  // Registered once, on mount: capture-phase Esc dismisses the menu before
  // the host dialog's own Esc handler can act on the same event.
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !openRef.current) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const act = (fn: () => void) => {
    fn();
    onClose();
  };

  const motionProps = reduce
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: { duration: 0.12 } }
    : {
        initial: { opacity: 0, y: box.up ? 8 : -8, scale: 0.97 },
        animate: { opacity: 1, y: 0, scale: 1 },
        exit: { opacity: 0, y: box.up ? 6 : -6, scale: 0.97 },
        transition: { duration: 0.28, ease: EASE }
      };

  return createPortal(
    <AnimatePresence>
      {menu && (
        <motion.div
          key="workflow-menu"
          ref={menuRef}
          role="menu"
          aria-label={t("detail.workflow.open")}
          {...motionProps}
          style={{
            position: "fixed",
            left: box.left,
            top: box.top,
            width: box.width,
            maxHeight: box.maxHeight ?? undefined,
            zIndex: 130,
            transformOrigin: box.up ? "bottom right" : "top right",
            visibility: box.ready ? undefined : "hidden"
          }}
          className="overflow-x-hidden overflow-y-auto overscroll-contain rounded-card border border-hairline bg-card/95 shadow-tile-hover backdrop-blur-xl"
        >
          <div className="px-1.5 py-1.5">
            <MenuRow
              icon={<Workflow size={13.5} />}
              label={t("detail.workflow.openInComfy")}
              accent
              onClick={() => act(onOpenInComfy)}
            />
            <MenuRow
              icon={<FolderOpen size={13.5} />}
              label={t("detail.workflow.openFolder")}
              onClick={() => act(onOpenFolder)}
            />
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}

function MenuRow({
  icon,
  label,
  accent,
  onClick
}: {
  icon: React.ReactNode;
  label: string;
  accent?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`press group/row flex h-11 w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 text-left transition-colors duration-150 ${
        accent ? "text-action hover:bg-action/[0.07]" : "text-body hover:bg-parchment hover:text-ink"
      }`}
    >
      <span
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] transition-colors duration-150 ${
          accent
            ? "bg-action/10 text-action group-hover/row:bg-action/15"
            : "bg-parchment text-faint group-hover/row:bg-card group-hover/row:text-muted"
        }`}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{label}</span>
    </button>
  );
}
