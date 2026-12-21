import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
  RefObject,
} from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ChevronDown, Compass, ExternalLink } from "lucide-react";
import { animate, stagger, utils } from "animejs";
import { useI18n } from "../i18n";
import {
  resourceKindLabel,
  resourcePageUrl,
  resourceWeightLabel,
  type BrowseDomain,
  type BrowseResource,
} from "../lib/civitaiBrowse";

const EASE = [0.32, 0.72, 0, 1] as const;
const MENU_W = 272;
const ANCHOR_GAP = 7;
const VIEWPORT_EDGE = 8;
/** Keep the bubble this far inside the confining panel so its rounded
 *  corners never tuck under the panel's own radius. */
const PANEL_EDGE = 12;
/** Fallback height until the bubble is measured (one frame, before paint). */
const ESTIMATE_H = 196;
/** Ignore the mouseup click that lands on the trigger right after the backdrop
 *  dismissed the menu on mousedown, otherwise it would reopen at once. */
const REOPEN_GUARD_MS = 250;

interface ResourceRowState {
  resource: BrowseResource;
  url: string;
  anchor: HTMLElement;
  /** Stable per-row key, so the trigger can show its active state. */
  key: string;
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
  ready: false,
};

interface ResourceListProps {
  resources: BrowseResource[];
  domain: BrowseDomain;
  /** Panel the action bubble must stay inside (falls back to the viewport). */
  boundaryRef?: RefObject<HTMLElement>;
  /** Opens the model card inside the app (stacked over the current view). */
  onOpenInApp: (url: string) => void;
  /** Opens the CivitAI page in the system browser. */
  onOpenInBrowser: (url: string) => void;
}

/**
 * "Resources used" list for an image detail: each linked row opens a small
 * anchored chooser (model card in the app, or the page on Civitai). Clickable
 * rows disclose with a chevron and carry `aria-haspopup="menu"`; legacy rows
 * without a model id stay as quiet static cards.
 */
export function ResourceList({
  resources,
  domain,
  boundaryRef,
  onOpenInApp,
  onOpenInBrowser,
}: ResourceListProps) {
  const reduce = useReducedMotion() ?? false;
  const [menu, setMenu] = useState<ResourceRowState | null>(null);
  const closedAt = useRef(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  // A new image (or a reload of the same one) starts with the menu dismissed.
  useEffect(() => {
    setMenu(null);
  }, [resources]);

  const closeMenu = useCallback(() => {
    closedAt.current = performance.now();
    setMenu(null);
  }, []);

  // Restrained anime.js cascade as the resolved list arrives; reduced motion
  // keeps the rows static and immediately readable. Layout effect so the rows
  // start from the hidden pose before the first paint (no flash).
  useLayoutEffect(() => {
    if (reduce) return;
    const el = listRef.current;
    if (!el) return;
    const rows = el.querySelectorAll<HTMLElement>("[data-resource-row]");
    if (rows.length === 0) return;
    utils.set(rows, { opacity: 0, y: 4 });
    const anim = animate(rows, {
      opacity: 1,
      y: 0,
      duration: 260,
      delay: stagger(26, { start: 40 }),
      ease: "out(3)",
    });
    return () => {
      anim.revert();
    };
  }, [resources, reduce]);

  const openMenu = (
    e: ReactMouseEvent<HTMLButtonElement>,
    resource: BrowseResource,
    url: string,
    key: string,
  ) => {
    if (performance.now() - closedAt.current < REOPEN_GUARD_MS) return;
    if (menu?.key === key) {
      setMenu(null);
      return;
    }
    setMenu({ resource, url, anchor: e.currentTarget, key });
  };

  return (
    <>
      <div ref={listRef} className="space-y-1.5">
        {resources.map((r, i) => {
          const title =
            r.name || r.version_name || `#${r.model_version_id ?? "?"}`;
          const version =
            r.version_name && r.version_name !== title ? r.version_name : "";
          const kind = resourceKindLabel(r.kind);
          const weight = resourceWeightLabel(r);
          const url = resourcePageUrl(r, domain);
          const key = `${r.kind}-${r.model_version_id ?? r.name}-${i}`;
          const isOpen = menu?.key === key;

          const inner = (
            <>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] font-medium leading-snug text-ink">
                  {title}
                </p>
                {version && (
                  <p className="mt-0.5 truncate text-[11px] leading-snug text-faint">
                    {version}
                  </p>
                )}
              </div>
              <span className="flex shrink-0 items-center gap-1">
                <span className="rounded-full bg-action/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-action">
                  {kind}
                </span>
                {weight && (
                  <span className="rounded-full bg-parchment px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-muted">
                    {weight}
                  </span>
                )}
              </span>
            </>
          );

          if (!url) {
            return (
              <div
                key={key}
                data-resource-row
                className="flex items-center gap-2 rounded-[10px] border border-line-soft bg-canvas/40 px-2.5 py-2"
              >
                {inner}
              </div>
            );
          }

          return (
            <button
              key={key}
              type="button"
              data-resource-row
              title={url}
              aria-haspopup="menu"
              aria-expanded={isOpen}
              onClick={(e) => openMenu(e, r, url, key)}
              onKeyDown={(e) => {
                if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                e.preventDefault();
                if (performance.now() - closedAt.current < REOPEN_GUARD_MS) return;
                setMenu({ resource: r, url, anchor: e.currentTarget, key });
              }}
              className={`flex w-full cursor-pointer items-center gap-2 rounded-[10px] border px-2.5 py-2 text-left transition-[background-color,border-color,transform] duration-200 active:scale-[0.99] focus-visible:rounded-[10px] focus-visible:outline-offset-2 ${
                isOpen
                  ? "border-line-active bg-card"
                  : "border-line-soft bg-canvas/40 hover:border-line-hover hover:bg-card"
              }`}
            >
              {inner}
              <ChevronDown
                size={12}
                aria-hidden
                className={`shrink-0 text-faint transition-transform duration-200 ${
                  isOpen ? "rotate-180 text-muted" : ""
                }`}
              />
            </button>
          );
        })}
      </div>
      <ResourceMenu
        menu={menu}
        boundaryRef={boundaryRef}
        onClose={closeMenu}
        onOpenInApp={(url) => {
          setMenu(null);
          onOpenInApp(url);
        }}
        onOpenInBrowser={(url) => {
          setMenu(null);
          onOpenInBrowser(url);
        }}
      />
    </>
  );
}

interface ResourceMenuProps {
  /** Null → closed. */
  menu: ResourceRowState | null;
  /** Panel the bubble must stay inside (falls back to the viewport). */
  boundaryRef?: RefObject<HTMLElement>;
  onClose: () => void;
  onOpenInApp: (url: string) => void;
  onOpenInBrowser: (url: string) => void;
}

/**
 * Anchored action bubble for a resource row. Portalled to <body> so the
 * aside's scroll container never clips it; flips above when the panel leaves
 * no room below.
 */
function ResourceMenu({ menu, boundaryRef, onClose, onOpenInApp, onOpenInBrowser }: ResourceMenuProps) {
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
    const node = menuRef.current;
    // Natural height, even while a previous placement's max-height clamps it.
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
    const clampedX = Math.min(Math.max(r.left, left), Math.max(left, right - width));

    setBox((prev) =>
      prev.left === clampedX &&
      prev.top === clampedY &&
      prev.width === width &&
      prev.maxHeight === maxHeight &&
      prev.up === up &&
      prev.ready
        ? prev
        : { left: clampedX, top: clampedY, width, maxHeight, up, ready: true },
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

  // Keyboard users land on the first action; pointer users keep a clean menu
  // (focus-visible does not draw for a mouse-opened popover).
  useEffect(() => {
    if (!menu) return;
    const items = menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    items?.[0]?.focus({ preventScroll: true });
  }, [menu]);

  // Registered once, on mount: capture-phase Esc dismisses the bubble before
  // the host dialog's own Esc handler can act on the same keypress.
  const openRef = useRef(open);
  openRef.current = open;
  const anchorRef = useRef<HTMLElement | null>(null);
  anchorRef.current = menu?.anchor ?? null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !openRef.current) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
      const anchor = anchorRef.current;
      window.requestAnimationFrame(() => {
        if (anchor?.isConnected) anchor.focus({ preventScroll: true });
      });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
    );
    if (items.length === 0) return;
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
      onClose();
    }
  };

  const r = menu?.resource ?? null;
  const title = r
    ? r.name || r.version_name || `#${r.model_version_id ?? "?"}`
    : "";
  const version =
    r && r.version_name && r.version_name !== title ? r.version_name : "";
  const kind = r ? resourceKindLabel(r.kind) : "";
  const weight = r ? resourceWeightLabel(r) : null;

  const motionProps = reduce
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: { duration: 0.12 } }
    : {
        initial: { opacity: 0, y: box.up ? 8 : -8, scale: 0.97 },
        animate: { opacity: 1, y: 0, scale: 1 },
        exit: { opacity: 0, y: box.up ? 6 : -6, scale: 0.97 },
        transition: { duration: 0.28, ease: EASE },
      };

  return createPortal(
    <>
      {menu && (
        <div
          className="fixed inset-0 z-[125]"
          aria-hidden
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }}
        />
      )}
      <AnimatePresence>
        {menu && (
          <motion.div
            key="resource-menu"
            ref={menuRef}
            role="menu"
            aria-label={title}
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
            className="overflow-x-hidden overflow-y-auto overscroll-contain rounded-card border border-hairline bg-card/95 shadow-tile-hover backdrop-blur-xl"
          >
            <div className="flex items-start justify-between gap-3 border-b border-line-soft px-3.5 pt-3 pb-2.5">
              <div className="min-w-0">
                <p className="truncate text-[12.5px] font-medium leading-snug text-ink">
                  {title}
                </p>
                {version && (
                  <p className="mt-0.5 truncate text-[11px] leading-snug text-faint">
                    {version}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1 pt-0.5">
                <span className="rounded-full bg-action/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-action">
                  {kind}
                </span>
                {weight && (
                  <span className="rounded-full bg-parchment px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-muted">
                    {weight}
                  </span>
                )}
              </div>
            </div>

            <div className="px-1.5 py-1.5">
              <MenuRow
                icon={<Compass size={13.5} />}
                label={t("detail.lora.openInApp")}
                hint={t("detail.lora.openInApp.hint")}
                accent
                onClick={() => onOpenInApp(menu.url)}
              />
              <MenuRow
                icon={<ExternalLink size={13.5} />}
                label={t("detail.lora.openInBrowser")}
                hint={t("detail.lora.openInBrowser.hint")}
                onClick={() => onOpenInBrowser(menu.url)}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>,
    document.body,
  );
}

function MenuRow({
  icon,
  label,
  hint,
  accent,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  hint?: string;
  accent?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`press group/row flex min-h-[52px] w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left transition-colors duration-150 focus-visible:rounded-[10px] focus-visible:outline-offset-0 ${
        accent
          ? "text-action hover:bg-action/[0.07]"
          : "text-body hover:bg-parchment hover:text-ink"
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
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-medium">{label}</span>
        {hint && (
          <span
            className={`mt-0.5 block truncate text-[10.5px] ${
              accent ? "text-action/70" : "text-faint"
            }`}
          >
            {hint}
          </span>
        )}
      </span>
    </button>
  );
}
