import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Check, ChevronDown, Loader2, Search } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useI18n } from "../i18n";
import { browseApi, type BrowseDomain } from "../lib/civitaiBrowse";

const EASE = [0.32, 0.72, 0, 1] as const;
const GAP = 8;
const EDGE = 10;
const PANEL_W = 264;
const PANEL_MAX_H = 356;

interface BrowseTagMenuProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  domain: BrowseDomain;
  icon: LucideIcon;
  width?: number;
  searchPlaceholder: string;
  anyLabel: string;
  /** `value` becomes a comma-separated list and choices toggle instead of close. */
  multiple?: boolean;
  /** Search image tags (id-bearing vocabulary) instead of model tags. */
  imageTags?: boolean;
}

/**
 * Tag picker for the Explore feeds. `/api/v1/tags` returns names only, so the
 * panel searches the catalogue on the Rust side and hands back plain labels.
 * In `multiple` mode the value is a comma-separated list; images resolve the
 * names to ids, models narrow the page by every selected tag.
 */
export function BrowseTagMenu({
  label,
  value,
  onChange,
  domain,
  icon: Icon,
  width = 168,
  searchPlaceholder,
  anyLabel,
  multiple = false,
  imageTags = false,
}: BrowseTagMenuProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const menuId = useId();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [box, setBox] = useState({ left: 0, top: 0, up: false });
  const [query, setQuery] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const selectedValues = multiple
    ? value.split(",").map((v) => v.trim()).filter(Boolean)
    : value
      ? [value]
      : [];
  const checked = (tag: string) => selectedValues.includes(tag);
  const triggerLabel =
    multiple && selectedValues.length > 1
      ? `${selectedValues[0]} +${selectedValues.length - 1}`
      : value || label;

  const measure = useCallback(() => {
    const el = buttonRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const height = panelRef.current?.offsetHeight ?? PANEL_MAX_H;
    const below = window.innerHeight - r.bottom - GAP - EDGE;
    const above = r.top - GAP - EDGE;
    const up = height > below && above > below;
    const left = Math.max(
      EDGE,
      Math.min(r.left, window.innerWidth - PANEL_W - EDGE),
    );
    const top = up
      ? Math.max(EDGE, r.top - GAP - Math.min(height, PANEL_MAX_H))
      : r.bottom + GAP;
    setBox((prev) =>
      prev.left === left && prev.top === top && prev.up === up
        ? prev
        : { left, top, up },
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    measure();
    const frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  }, [open, measure, tags.length, loading]);

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (panelRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onResize = () => setOpen(false);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);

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
      setOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
        requestAnimationFrame(() =>
          buttonRef.current?.focus({ preventScroll: true }),
        );
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  // Popular tags first, then a debounced catalogue search as the user types.
  useEffect(() => {
    if (!open) return;
    const id = ++seq.current;
    const timer = window.setTimeout(
      () => {
        setLoading(true);
        (imageTags ? browseApi.imageTags : browseApi.tags)(query, domain)
          .then((list) => {
            if (id === seq.current) setTags(list);
          })
          .catch(() => {
            if (id === seq.current) setTags([]);
          })
          .finally(() => {
            if (id === seq.current) setLoading(false);
          });
      },
      query.trim() ? 220 : 0,
    );
    return () => window.clearTimeout(timer);
  }, [open, query, domain, imageTags]);

  const openMenu = () => {
    setQuery("");
    setOpen(true);
    window.setTimeout(() => searchRef.current?.focus(), 40);
  };

  const choose = (next: string) => {
    if (multiple) {
      if (next === "") {
        onChange("");
      } else {
        const values = new Set(selectedValues);
        if (values.has(next)) values.delete(next);
        else values.add(next);
        onChange([...values].join(","));
      }
      requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
      return;
    }
    onChange(next);
    setOpen(false);
    requestAnimationFrame(() =>
      buttonRef.current?.focus({ preventScroll: true }),
    );
  };

  const options = multiple
    ? [...selectedValues.filter((v) => !tags.includes(v)), ...tags]
    : value && !tags.some((t) => t === value)
      ? [value, ...tags]
      : tags;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`${label}: ${multiple ? (selectedValues.length ? selectedValues.join(", ") : anyLabel) : (value || anyLabel)}`}
        title={label}
        onClick={() => (open ? setOpen(false) : openMenu())}
        style={{ width }}
        className={`press-bg flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-full border pr-3 pl-3 text-[12.5px] font-medium outline-none transition-colors duration-200 ${
          open
            ? "border-line-active bg-parchment text-ink"
            : value
              ? "border-line-active bg-parchment text-ink"
              : "border-hairline bg-card/55 text-body hover:border-line-hover hover:text-ink"
        } focus-visible:border-line-active focus-visible:shadow-focus`}
      >
        <Icon
          size={13.5}
          strokeWidth={2}
          className={open || value ? "shrink-0 text-action" : "shrink-0 text-faint"}
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate text-left">
          {triggerLabel}
        </span>
        {selectedValues.length > 0 ? (
          <span
            role="button"
            tabIndex={-1}
            aria-hidden
            onClick={(e) => {
              e.stopPropagation();
              onChange("");
            }}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-faint transition-colors hover:text-ink"
          >
            <span className="text-[13px] leading-none">×</span>
          </span>
        ) : (
          <ChevronDown
            size={12}
            aria-hidden
            className={`shrink-0 text-faint transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${
              open ? "rotate-180" : ""
            }`}
          />
        )}
      </button>

      {createPortal(
        <AnimatePresence>
          {open && (
            <motion.div
              ref={panelRef}
              id={menuId}
              role="menu"
              aria-label={label}
              initial={
                reduce ? { opacity: 0 } : { opacity: 0, scaleY: box.up ? 0.3 : 0.6 }
              }
              animate={{ opacity: 1, scaleY: 1 }}
              exit={
                reduce
                  ? { opacity: 0 }
                  : {
                      opacity: 0,
                      scaleY: 0.4,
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
                width: PANEL_W,
                maxHeight: PANEL_MAX_H,
                zIndex: 140,
                transformOrigin: box.up ? "bottom left" : "top left",
              }}
              className="browse-pop flex flex-col overflow-hidden rounded-[16px] border border-hairline bg-card/95 shadow-tile-hover backdrop-blur-2xl"
            >
              <div className="relative shrink-0 border-b border-line-soft p-2">
                <Search
                  size={13}
                  className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-faint"
                />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={searchPlaceholder}
                  spellCheck={false}
                  className="h-8 w-full rounded-[10px] border border-hairline bg-canvas/60 pr-2 pl-7 text-[12.5px] text-ink placeholder:text-faint focus:border-line-active focus:outline-none"
                />
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
                {!query.trim() && (
                  <button
                    type="button"
                    role={multiple ? "menuitemcheckbox" : "menuitemradio"}
                    aria-checked={selectedValues.length === 0}
                    onClick={() => choose("")}
                    className={`flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 text-left outline-none transition-colors duration-150 ${
                      selectedValues.length === 0 ? "bg-parchment" : "hover:bg-parchment/70"
                    }`}
                  >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                      {selectedValues.length === 0 && (
                        <Check size={13} strokeWidth={2.8} className="text-action" />
                      )}
                    </span>
                    <span
                      className={`min-w-0 flex-1 truncate text-[12.5px] font-medium ${
                        selectedValues.length === 0 ? "text-ink" : "text-body"
                      }`}
                    >
                      {anyLabel}
                    </span>
                  </button>
                )}
                {loading && options.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-4 text-[12px] text-faint">
                    <Loader2 size={13} className="spin" />
                    …
                  </div>
                ) : options.length === 0 ? (
                  <p className="px-2.5 py-3 text-center text-[12px] text-faint">
                    —
                  </p>
                ) : (
                  options.map((tag) => {
                    const isSelected = checked(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        role={multiple ? "menuitemcheckbox" : "menuitemradio"}
                        aria-checked={isSelected}
                        onClick={() => choose(tag)}
                        className={`flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 text-left outline-none transition-colors duration-150 ${
                          isSelected ? "bg-parchment" : "hover:bg-parchment/70"
                        }`}
                      >
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                          {isSelected && (
                            <Check
                              size={13}
                              strokeWidth={2.8}
                              className="text-action"
                            />
                          )}
                        </span>
                        <span
                          className={`min-w-0 flex-1 truncate text-[12.5px] font-medium ${
                            isSelected ? "text-ink" : "text-body"
                          }`}
                        >
                          {tag}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
              {multiple && selectedValues.length > 0 && (
                <div className="shrink-0 border-t border-line-soft p-1.5">
                  <button
                    type="button"
                    onClick={() => onChange("")}
                    className="press-bg flex h-8 w-full cursor-pointer items-center justify-center rounded-[10px] text-[12px] font-medium text-muted transition-colors hover:bg-parchment hover:text-ink"
                  >
                    {t("browse.filter.clear")}
                  </button>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}
