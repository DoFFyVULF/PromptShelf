import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Check, Compass, Copy, Download, ExternalLink, Library, Link2Off } from "lucide-react";
import { useI18n, type DictKey } from "../i18n";
import { lookupLoraShelf, useLoraShelfIndex } from "../lib/loraShelfIndex";
import { isLoraKind, type LoraItem } from "../lib/types";

const EASE = [0.32, 0.72, 0, 1] as const;
const MENU_W = 256;
/** Keep the bubble this far inside the confining panel so its rounded
 *  corners never tuck under the panel's own 22px radius. */
const PANEL_EDGE = 12;
const VIEWPORT_EDGE = 8;
const ANCHOR_GAP = 7;
/** Fallback height until the bubble is measured (one frame, before paint). */
const ESTIMATE_H = 264;

/** Human label for a non-lora CivitAI resource kind ("upscaler" → "Upscaler",
 * "textualinversion" → "Embedding"); unknown kinds fall back to the raw type. */
export function resKindLabel(kind: string, t: (k: DictKey) => string): string {
  const k = kind.toLowerCase();
  const key: DictKey | null =
    k === "upscaler"
      ? "detail.res.upscaler"
      : k === "textualinversion"
        ? "detail.res.embedding"
        : k === "workflows"
          ? "detail.res.workflow"
          : null;
  return key ? t(key) : kind;
}

interface LoraMenuState {
  lora: LoraItem;
  /** The chip button the bubble anchors to. */
  anchor: HTMLElement;
}

interface LoraMenuProps {
  /** Null → closed. */
  menu: LoraMenuState | null;
  /** Panel the bubble must stay inside (falls back to the viewport). */
  boundaryRef?: RefObject<HTMLElement>;
  onClose: () => void;
  onCopy: (lora: LoraItem) => void;
  onImport: (url: string) => void;
  onOpenInApp: (url: string) => void;
  onOpenPage: (url: string) => void;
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
 * Action bubble for a lora chip in the card detail: copy the invocation tag,
 * import the model into LoraShelf, open its CivitAI page. Portalled to
 * <body> and anchored to the chip — flips above when the panel leaves no
 * room below, so it is never clipped by the dialog's scroll area.
 */
export function LoraMenu({ menu, boundaryRef, onClose, onCopy, onImport, onOpenInApp, onOpenPage }: LoraMenuProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const open = menu !== null;
  const shelfIndex = useLoraShelfIndex();

  const menuRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<MenuBox>(INITIAL_BOX);
  const [copied, setCopied] = useState(false);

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
    // previous placement is currently clamping the bubble.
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

  // Registered once, on mount: capture-phase Esc dismisses the bubble before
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

  useEffect(() => {
    if (!open) setCopied(false);
  }, [open]);

  const act = (fn: () => void) => {
    fn();
    onClose();
  };

  const lora = menu?.lora;
  const asLora = lora !== undefined && isLoraKind(lora.kind);
  // A lora already on the shelf is not offered for import again: the row
  // reports the shelf state instead (leaf green when downloaded, blue when
  // only catalogued). Another version on the shelf keeps the import action,
  // with a note so the duplicate-looking model is explained.
  const shelfStatus = lora && asLora ? lookupLoraShelf(lora, shelfIndex) : null;
  const imported = shelfStatus === "downloaded" || shelfStatus === "inShelf";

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
          key="lora-menu"
          ref={menuRef}
          role="menu"
          aria-label={menu.lora.name}
          {...motionProps}
          style={{
            position: "fixed",
            left: box.left,
            top: box.top,
            width: box.width,
            maxHeight: box.maxHeight ?? undefined,
            zIndex: 130,
            transformOrigin: box.up ? "bottom left" : "top left",
            visibility: box.ready ? undefined : "hidden"
          }}
          className="overflow-x-hidden overflow-y-auto overscroll-contain rounded-card border border-hairline bg-card/95 shadow-tile-hover backdrop-blur-xl"
        >
          {/* header: the model name + its weight (or kind, for non-lora resources) */}
          <div className="flex items-center justify-between gap-2 border-b border-line-soft px-3.5 py-2.5">
            <span className="min-w-0 truncate text-[12.5px] font-medium text-ink">{menu.lora.name}</span>
            <span className="shrink-0 rounded-full bg-parchment px-2 py-0.5 text-[10.5px] leading-tight text-muted tabular-nums">
              {asLora ? menu.lora.value || "1" : resKindLabel(menu.lora.kind as string, t)}
            </span>
          </div>

          <div className="px-1.5 py-1.5">
            {asLora && (
              <MenuRow
                icon={copied ? <Check size={13.5} /> : <Copy size={13.5} />}
                label={t("detail.lora.copyTag")}
                onClick={() =>
                  act(() => {
                    onCopy(menu.lora);
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1600);
                  })
                }
              />
            )}
            {menu.lora.url ? (
              <>
                {imported ? (
                  <MenuShelfRow downloaded={shelfStatus === "downloaded"} />
                ) : (
                  <MenuRow
                    icon={<Download size={13.5} />}
                    label={t("detail.lora.import")}
                    hint={shelfStatus === "otherVersion" ? t("lora.shelf.otherVersion") : undefined}
                    onClick={() => act(() => onImport(menu.lora.url as string))}
                  />
                )}
                <div className="mx-2.5 my-1 h-px bg-line-soft" aria-hidden />
                <MenuRow
                  icon={<Compass size={13.5} />}
                  label={t("detail.lora.openInApp")}
                  hint={t("detail.lora.openInApp.hint")}
                  accent
                  onClick={() => act(() => onOpenInApp(menu.lora.url as string))}
                />
                <MenuRow
                  icon={<ExternalLink size={13.5} />}
                  label={t("detail.lora.openInBrowser")}
                  hint={t("detail.lora.openInBrowser.hint")}
                  onClick={() => act(() => onOpenPage(menu.lora.url as string))}
                />
              </>
            ) : (
              <div className="flex h-9 items-center gap-2.5 px-2.5 text-faint" role="note">
                <Link2Off size={13.5} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate text-[12.5px]">{t("detail.lora.noLink")}</span>
              </div>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}

/** Replaces the import action once the lora already lives in LoraShelf.
 *  Same anatomy as an action row, but informational and tinted like the
 *  shelf marks (leaf green when on disk, Action Blue when not downloaded). */
function MenuShelfRow({ downloaded }: { downloaded: boolean }) {
  const { t } = useI18n();
  return (
    <div
      role="note"
      title={t(downloaded ? "lora.shelf.downloaded.hint" : "lora.shelf.inShelf.hint")}
      className="flex min-h-[52px] w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left"
    >
      <span
        aria-hidden
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] ${
          downloaded ? "bg-leaf-soft text-leaf-strong" : "bg-action/10 text-action"
        }`}
      >
        {downloaded ? (
          <Check size={14} strokeWidth={2.8} />
        ) : (
          <Library size={13.5} strokeWidth={2.1} />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span
          className={`block truncate text-[12.5px] font-medium ${
            downloaded ? "text-leaf-strong" : "text-action"
          }`}
        >
          {t("detail.lora.imported")}
        </span>
        <span className="mt-0.5 block truncate text-[10.5px] text-faint">
          {t(downloaded ? "detail.lora.imported.downloaded" : "detail.lora.imported.notDownloaded")}
        </span>
      </span>
    </div>
  );
}

function MenuRow({
  icon,
  label,
  hint,
  accent,
  onClick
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
      className={`press group/row flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 text-left transition-colors duration-150 ${
        hint ? "min-h-[52px] py-2" : "h-11"
      } ${accent ? "text-action hover:bg-action/[0.07]" : "text-body hover:bg-parchment hover:text-ink"}`}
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
          <span className={`mt-0.5 block truncate text-[10.5px] ${accent ? "text-action/70" : "text-faint"}`}>
            {hint}
          </span>
        )}
      </span>
    </button>
  );
}
