import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Check, ChevronDown, Search } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useI18n } from "../i18n";

const EASE = [0.32, 0.72, 0, 1] as const;
const GAP = 8;
const EDGE = 10;
const PANEL_W = 248;
const PANEL_MAX_H = 332;

export interface BrowseOption {
  value: string;
  label: string;
}

interface BrowseMenuProps {
  /** Accessible name of the control ("Sort", "Base model"…). */
  label: string;
  /** Current API value; "" means "no filter". */
  value: string;
  options: BrowseOption[];
  onChange: (value: string) => void;
  icon: LucideIcon;
  /** Long lists (base models, model types) get an inline finder. */
  searchable?: boolean;
  searchPlaceholder?: string;
  /** Fixed trigger width, so a row of filters keeps its rhythm. */
  width?: number;
  /** `value` becomes a comma-separated list and choices toggle instead of close. */
  multiple?: boolean;
}

/**
 * A quiet dark-pill filter control for the Explore header. The panel is
 * portalled to <body> (the frosted header would otherwise become its
 * containing block) and carries the `.browse-pop` token scope, so it stays in
 * the gallery's palette wherever it lands.
 */
export function BrowseMenu({
  label,
  value,
  options,
  onChange,
  icon: Icon,
  searchable = false,
  searchPlaceholder,
  width = 176,
  multiple = false,
}: BrowseMenuProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const menuId = useId();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [open, setOpen] = useState(false);
  const [box, setBox] = useState({ left: 0, top: 0, up: false });
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState(0);

  const selectedValues = useMemo(
    () =>
      multiple
        ? value.split(",").map((v) => v.trim()).filter(Boolean)
        : value
          ? [value]
          : [],
    [multiple, value],
  );
  const checked = (option: string) =>
    option === ""
      ? selectedValues.length === 0
      : selectedValues.includes(option);

  const selectedIndex = Math.max(
    0,
    options.findIndex(
      (o) => o.value === (multiple ? (selectedValues[0] ?? "") : value),
    ),
  );
  const selected = options[selectedIndex] ?? options[0];
  const triggerLabel =
    multiple && selectedValues.length > 1
      ? `${options.find((o) => o.value === selectedValues[0])?.label ?? selectedValues[0]} +${selectedValues.length - 1}`
      : (selected?.label ?? label);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => o.label.toLowerCase().includes(q));
  }, [options, filter]);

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
  }, [open, measure, visible.length]);

  // Scrolling the filter row would strand a fixed panel over the old spot.
  // Scrolling inside the panel is fine — only the page moving dismisses it.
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

  const openMenu = () => {
    setFilter("");
    setActive(selectedIndex);
    setOpen(true);
    if (searchable) {
      window.setTimeout(() => searchRef.current?.focus(), 40);
    } else {
      window.setTimeout(
        () => itemRefs.current[selectedIndex]?.focus({ preventScroll: true }),
        40,
      );
    }
  };

  const clear = () => {
    onChange("");
    requestAnimationFrame(() => buttonRef.current?.focus({ preventScroll: true }));
  };

  const choose = (next: string) => {
    if (multiple) {
      // "Any" clears the whole selection; other choices toggle and keep the
      // panel open so several base models can be picked in one pass.
      if (next === "") {
        onChange("");
      } else {
        const values = new Set(selectedValues);
        if (values.has(next)) values.delete(next);
        else values.add(next);
        onChange([...values].join(","));
      }
      requestAnimationFrame(() =>
        searchable
          ? searchRef.current?.focus({ preventScroll: true })
          : itemRefs.current[active]?.focus({ preventScroll: true }),
      );
      return;
    }
    onChange(next);
    setOpen(false);
    requestAnimationFrame(() =>
      buttonRef.current?.focus({ preventScroll: true }),
    );
  };

  const focusItem = (index: number) => {
    if (visible.length === 0) return;
    const at = (index + visible.length) % visible.length;
    setActive(at);
    itemRefs.current[at]?.focus({ preventScroll: true });
  };

  const onPanelKey = (e: React.KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        focusItem(0);
      }
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusItem(active + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusItem(active - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (visible[active]) choose(visible[active].value);
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`${label}: ${multiple ? (selectedValues.length ? selectedValues.join(", ") : t("browse.filter.any")) : (selected?.label ?? "")}`}
        title={label}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            openMenu();
          }
        }}
        style={{ width }}
        className={`press-bg flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-full border pr-3 pl-3 text-[12.5px] font-medium outline-none transition-colors duration-200 ${
          open
            ? "border-line-active bg-parchment text-ink"
            : "border-hairline bg-card/55 text-body hover:border-line-hover hover:text-ink"
        } focus-visible:border-line-active focus-visible:shadow-focus`}
      >
        <Icon
          size={13.5}
          strokeWidth={2}
          className={open ? "shrink-0 text-action" : "shrink-0 text-faint"}
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate text-left">
          {triggerLabel}
        </span>
        <ChevronDown
          size={12}
          aria-hidden
          className={`shrink-0 text-faint transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>

      {createPortal(
        <AnimatePresence>
          {open && (
            <motion.div
              ref={panelRef}
              id={menuId}
              role="menu"
              aria-label={label}
              onKeyDown={onPanelKey}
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
              {searchable && (
                <div className="relative shrink-0 border-b border-line-soft p-2">
                  <Search
                    size={13}
                    className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-faint"
                  />
                  <input
                    ref={searchRef}
                    value={filter}
                    onChange={(e) => {
                      setFilter(e.target.value);
                      setActive(0);
                    }}
                    placeholder={searchPlaceholder ?? label}
                    spellCheck={false}
                    className="h-8 w-full rounded-[10px] border border-hairline bg-canvas/60 pr-2 pl-7 text-[12.5px] text-ink placeholder:text-faint focus:border-line-active focus:outline-none"
                  />
                </div>
              )}
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
                {visible.length === 0 ? (
                  <p className="px-2.5 py-3 text-center text-[12px] text-faint">
                    —
                  </p>
                ) : (
                  visible.map((option, i) => {
                    const isSelected = checked(option.value);
                    return (
                      <button
                        key={option.value || "__any"}
                        ref={(el) => {
                          itemRefs.current[i] = el;
                        }}
                        type="button"
                        role={multiple ? "menuitemcheckbox" : "menuitemradio"}
                        aria-checked={isSelected}
                        tabIndex={i === active ? 0 : -1}
                        onMouseEnter={() => setActive(i)}
                        onFocus={() => setActive(i)}
                        onClick={() => choose(option.value)}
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
                          {option.label}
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
                    onClick={clear}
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
