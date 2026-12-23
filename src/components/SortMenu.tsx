import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { animate, cubicBezier, stagger, utils } from "animejs";
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Boxes,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  Layers,
  Search,
  Star,
  Workflow,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useI18n, type DictKey } from "../i18n";
import type { Mode, Sort, TagCount } from "../lib/types";

const EASE = [0.32, 0.72, 0, 1] as const;
/** One width for the trigger and the panel, so the menu opens exactly over the
 *  control. It is set by the widest row — the longest order label
 *  (ru: "Больше вариантов") plus its leading glyph — and leaves the trigger's
 *  centred label even air on both sides. */
const CONTROL_W = 200;
/** The model picker needs room for a name, a checkbox, a count and the back
 *  chevron; it is centred on the trigger, so the extra width grows evenly to
 *  both sides and the menu never drifts left. */
const MODELS_W = 256;
const GAP = 7;
const EDGE = 8;
const MAX_H = "min(380px, calc(100vh - 16px))";
/** The same swift-out curve for the anime.js panel morph. */
const MORPH_EASE = cubicBezier(0.32, 0.72, 0, 1);

interface PanelGeometry {
  left: number;
  top: number;
  up: boolean;
}

/** Fixed panel box for a trigger rect. Horizontally the panel stays centred on
 *  the trigger at every width; vertically it opens below, flipping above only
 *  when that side has more room. */
function panelGeometry(r: DOMRect, width: number, height: number): PanelGeometry {
  const below = window.innerHeight - r.bottom - GAP - EDGE;
  const above = r.top - GAP - EDGE;
  const up = height > 0 && height > below && above > below;
  const maxLeft = Math.max(EDGE, window.innerWidth - width - EDGE);
  const center = r.left + r.width / 2;
  const left = Math.min(Math.max(center - width / 2, EDGE), maxLeft);
  const top = up ? Math.max(EDGE, r.top - GAP - height) : r.bottom + GAP;
  return { left, top, up };
}

interface SortChoice {
  value: Sort;
  label: DictKey;
  hint: DictKey;
  icon: LucideIcon;
}

const CORE: SortChoice[] = [
  { value: "newest", label: "sort.newest", hint: "sort.newest.hint", icon: ArrowDownWideNarrow },
  { value: "oldest", label: "sort.oldest", hint: "sort.oldest.hint", icon: ArrowUpNarrowWide },
  { value: "rating", label: "sort.rating", hint: "sort.rating.hint", icon: Star },
];

/** Shelf-specific modes that the other shelf cannot express. Most variants
 *  orders the prompt shelf; with workflow narrows it to cards carrying a
 *  ComfyUI graph; most versions orders the lora shelf. */
const DEPTH: Record<Mode, SortChoice[]> = {
  prompt: [
    {
      value: "variants",
      label: "sort.variants",
      hint: "sort.variants.hint",
      icon: Layers,
    },
    {
      value: "workflow",
      label: "sort.workflow",
      hint: "sort.workflow.hint",
      icon: Workflow,
    },
  ],
  lora: [
    {
      value: "versions",
      label: "sort.versions",
      hint: "sort.versions.hint",
      icon: GitBranch,
    },
  ],
};

type SortRow = { kind: "sort"; option: SortChoice } | { kind: "models" };
type View = "sort" | "models";

interface SortMenuProps {
  mode: Mode;
  sort: Sort;
  onSort: (sort: Sort) => void;
  /** Active base model names on this shelf. */
  models: string[];
  modelOptions: TagCount[];
  onModelsChange: (models: string[]) => void;
}

interface AnimHandle {
  revert: () => void;
}

/**
 * The shelf order control. A native <select> would drop the platform menu into
 * a carefully quiet header, so this is a small anchored field with a compact
 * panel instead: the trigger keeps the header pill grammar — one stable width,
 * the order glyph and chevron on the edges, the label centred between them — and
 * the panel, exactly as wide as the trigger, lists every order as a single-line
 * row. Shelf-specific modes only appear on the shelf that can honour them:
 * prompt variants and workflow on the prompt shelf, lora versions on the lora
 * shelf.
 *
 * "By models" morphs the same panel into a wider, searchable multi-select
 * model picker with anime.js: the panel grows symmetrically around its
 * trigger so its centre never moves, and the rows cascade in. While a model
 * filter is active the trigger keeps showing it instead of the order, so the
 * narrowing is never invisible.
 *
 * The panel is portalled to <body> because the header's backdrop blur makes it
 * a containing block — a fixed child would be positioned against the 56px bar.
 * Keyboard: ↑/↓ move, Home/End jump, Enter/Space pick, Esc backs out of the
 * model list or closes, Tab closes.
 */
export function SortMenu({
  mode,
  sort,
  onSort,
  models,
  modelOptions,
  onModelsChange,
}: SortMenuProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const menuId = useId();

  const options = [...CORE, ...DEPTH[mode]];
  const currentIndex = Math.max(
    0,
    options.findIndex((o) => o.value === sort),
  );
  const current = options[currentIndex];

  const sortRows = useMemo<SortRow[]>(
    () => [
      ...CORE.map((option) => ({ kind: "sort" as const, option })),
      { kind: "models" as const },
      ...DEPTH[mode].map((option) => ({ kind: "sort" as const, option })),
    ],
    [mode],
  );
  const selectedIndex = Math.max(
    0,
    sortRows.findIndex((r) => r.kind === "sort" && r.option.value === sort),
  );

  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>("sort");
  const [active, setActive] = useState(selectedIndex);
  const [box, setBox] = useState({ left: 0, top: 0, up: false });
  const [modelFilter, setModelFilter] = useState("");
  const [modelActive, setModelActive] = useState(0);

  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const sortItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const modelItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const lastBox = useRef({ left: 0, top: 0, up: false });
  const viewRef = useRef<View>(view);
  viewRef.current = view;

  // Bounds captured just before a view switch, and the live anime.js handles.
  const morphRef = useRef<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const morphing = useRef(false);
  const morphAnim = useRef<AnimHandle | null>(null);
  const rowAnim = useRef<AnimHandle | null>(null);

  const widthFor = (v: View) => (v === "models" ? MODELS_W : CONTROL_W);

  // Active filter label on the trigger: first model, plus a "+N" tail when
  // several are selected so the pill never has to list them all.
  const selectedModelNames = useMemo(
    () =>
      models.map(
        (m) =>
          modelOptions.find((o) => o.name.toLowerCase() === m.toLowerCase())
            ?.name ?? m,
      ),
    [models, modelOptions],
  );
  const modelSummary =
    selectedModelNames.length > 1
      ? `${selectedModelNames[0]} +${selectedModelNames.length - 1}`
      : (selectedModelNames[0] ?? "");

  const isModelSelected = (name: string) =>
    models.some((m) => m.toLowerCase() === name.toLowerCase());

  const modelRows = useMemo<{ name: string; count: number }[]>(() => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) return [{ name: "", count: 0 }, ...modelOptions];
    return modelOptions.filter((o) => o.name.toLowerCase().includes(q));
  }, [modelFilter, modelOptions]);

  // The panel is centred on the trigger at every width, so widening to the
  // model picker grows evenly to both sides instead of drifting left. It flips
  // above only when the space below is tighter than the panel.
  const measure = useCallback(() => {
    if (morphing.current) return;
    const el = buttonRef.current;
    if (!el) return;
    const width = widthFor(viewRef.current);
    const r = el.getBoundingClientRect();
    const height = panelRef.current?.offsetHeight ?? 0;
    const next = panelGeometry(r, width, height);
    const prev = lastBox.current;
    if (prev.left === next.left && prev.top === next.top && prev.up === next.up) return;
    lastBox.current = next;
    setBox(next);
  }, []);

  // Remember the live rect, then let the layout effect below animate from it.
  const switchView = useCallback((next: View) => {
    const el = panelRef.current;
    if (el) {
      const r = el.getBoundingClientRect();
      morphRef.current = {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
      };
    }
    if (next === "models") {
      setModelFilter("");
      setModelActive(0);
    }
    setView(next);
  }, []);

  const openMenu = () => {
    setView("sort");
    setModelFilter("");
    setActive(selectedIndex);
    setOpen(true);
  };

  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => buttonRef.current?.focus({ preventScroll: true }));
  };

  const choose = (value: Sort) => {
    onSort(value);
    close();
  };

  const focusItem = (index: number) => {
    if (sortRows.length === 0) return;
    const at = (index + sortRows.length) % sortRows.length;
    setActive(at);
    sortItemRefs.current[at]?.focus({ preventScroll: true });
  };

  const focusModelRow = (index: number) => {
    if (modelRows.length === 0) return;
    const at = (index + modelRows.length) % modelRows.length;
    setModelActive(at);
    modelItemRefs.current[at]?.focus({ preventScroll: true });
  };

  const toggleModel = (name: string) => {
    if (name === "") {
      onModelsChange([]);
      return;
    }
    const lower = name.toLowerCase();
    if (models.some((m) => m.toLowerCase() === lower)) {
      onModelsChange(models.filter((m) => m.toLowerCase() !== lower));
    } else {
      onModelsChange([...models, name]);
    }
  };

  const clearModels = () => {
    onModelsChange([]);
    requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
  };

  // Follow the trigger every frame while open: it lives in a layout-animated
  // header, and opening the menu while the shelf flips (or a banner/badge
  // appears) would otherwise leave the portalled panel stranded a few pixels
  // off the pill. Unchanged geometry costs no re-render.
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

  // Morph the panel between the sort list and the model picker. Runs before
  // paint: measure the new view naturally, then tween the panel's geometry
  // with anime.js. Left and width share one ease and duration, so the panel's
  // centre stays locked to the trigger and the width grows symmetrically.
  // Reduced motion snaps straight to target.
  useLayoutEffect(() => {
    if (!open) return;
    const from = morphRef.current;
    morphRef.current = null;
    if (!from) return;
    const el = panelRef.current;
    if (!el) return;

    const width = widthFor(view);
    // Natural height of the freshly rendered view, capped by max-height.
    el.style.height = "";
    el.style.width = `${width}px`;
    const height = el.offsetHeight;

    const button = buttonRef.current;
    if (!button) return;
    const target = panelGeometry(button.getBoundingClientRect(), width, height);
    const { left, top } = target;

    const commit = () => {
      delete el.dataset.menuMorphing;
      el.style.height = "";
      lastBox.current = target;
      setBox(target);
    };

    // Entering rows cascade in on transform + opacity only (compositor-friendly),
    // just behind the panel's own motion.
    const rows = el.querySelectorAll<HTMLElement>("[data-menu-row]");
    let rowsAnim: AnimHandle | null = null;
    if (!reduce && rows.length > 0) {
      utils.set(rows, { opacity: 0, y: 4 });
      rowsAnim = animate(rows, {
        opacity: 1,
        y: 0,
        duration: 220,
        delay: stagger(14, { start: 60 }),
        ease: "out(3)",
        onComplete: () => {
          if (rowAnim.current === rowsAnim) rowAnim.current = null;
        },
      });
      rowAnim.current = rowsAnim;
    }

    if (view === "models") {
      requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
    } else {
      setActive(selectedIndex);
      requestAnimationFrame(() =>
        sortItemRefs.current[selectedIndex]?.focus({ preventScroll: true }),
      );
    }

    if (reduce) {
      commit();
      return;
    }

    // The tweened panel (and its list) is briefly shorter than the content it
    // holds; hide native thumbs so a short list doesn't flash a scrollbar for
    // the length of the morph.
    el.dataset.menuMorphing = "true";
    el.style.left = `${from.left}px`;
    el.style.top = `${from.top}px`;
    el.style.width = `${from.width}px`;
    el.style.height = `${from.height}px`;
    morphing.current = true;
    const anim = animate(el, {
      left,
      width,
      height,
      // Top normally holds while the panel grows downward; only tween it when
      // the panel actually flips sides or its height moves the bottom anchor.
      ...(Math.abs(from.top - top) > 0.01 ? { top } : {}),
      duration: 360,
      ease: MORPH_EASE,
      onComplete: () => {
        if (morphAnim.current === anim) morphAnim.current = null;
        morphing.current = false;
        commit();
      },
    });
    morphAnim.current = anim;

    return () => {
      delete el.dataset.menuMorphing;
      if (morphAnim.current === anim) {
        morphAnim.current = null;
        anim.revert();
        morphing.current = false;
      }
      if (rowsAnim && rowAnim.current === rowsAnim) {
        rowAnim.current = null;
        rowsAnim.revert();
      }
    };
    // selectedIndex only matters for where focus lands; the morph itself is
    // driven by view and open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, open, reduce]);

  // A pointer anywhere outside the trigger or the panel dismisses the menu.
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

  // Focus leaving the control dismisses the menu (⌘F, a dialog, Tab…). This is
  // a document-level `focusin` rather than the panel's `onBlur`: WebKit reports
  // a null `relatedTarget` when focus moves back to the trigger, which closed
  // the menu before the click and made the same click re-open it.
  useEffect(() => {
    if (!open) return;
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [open]);

  // Esc steps back out of the model picker, or closes from the sort list. It
  // works even when focus sits on the trigger (a mouse-opened menu keeps it
  // there for a moment). Capture + stop: the shelf's global Esc handler must
  // not also act on it.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const focused = document.activeElement;
      if (
        !panelRef.current?.contains(focused) &&
        !buttonRef.current?.contains(focused)
      ) {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      if (viewRef.current === "models") {
        switchView("sort");
      } else {
        setOpen(false);
        requestAnimationFrame(() => buttonRef.current?.focus({ preventScroll: true }));
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, switchView]);

  // Opening moves focus onto the current order, so arrow keys and Enter work
  // immediately — no extra Tab.
  useEffect(() => {
    if (!open || view !== "sort") return;
    sortItemRefs.current[selectedIndex]?.focus({ preventScroll: true });
  }, [open, view, selectedIndex]);

  const onSortKeyDown = (e: React.KeyboardEvent) => {
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        focusItem(active + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        focusItem(active - 1);
        break;
      case "Home":
        e.preventDefault();
        focusItem(0);
        break;
      case "End":
        e.preventDefault();
        focusItem(sortRows.length - 1);
        break;
      case "Enter":
      case " ": {
        e.preventDefault();
        const row = sortRows[active];
        if (!row) break;
        if (row.kind === "models") switchView("models");
        else choose(row.option.value);
        break;
      }
      case "Tab":
        e.preventDefault();
        close();
        break;
      default:
        break;
    }
  };

  const onModelsKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (target instanceof HTMLInputElement) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        focusModelRow(0);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        focusModelRow(modelRows.length - 1);
      } else if (e.key === "Tab") {
        e.preventDefault();
        close();
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        focusModelRow(modelActive + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        focusModelRow(modelActive - 1);
        break;
      case "Home":
        e.preventDefault();
        focusModelRow(0);
        break;
      case "End":
        e.preventDefault();
        focusModelRow(modelRows.length - 1);
        break;
      case "Enter":
      case " ": {
        if (target.dataset.modelRow === undefined) break;
        e.preventDefault();
        const row = modelRows[modelActive];
        if (row) toggleModel(row.name);
        break;
      }
      case "Tab":
        e.preventDefault();
        close();
        break;
      default:
        break;
    }
  };

  const TriggerIcon = modelSummary ? Boxes : current.icon;
  const activeChecked = models.length === 0;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={
          modelSummary
            ? `${t("sort.models")}: ${modelSummary}`
            : `${t("sort.label")}: ${t(current.label)}`
        }
        title={t("sort.label")}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            openMenu();
          } else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            open ? close() : openMenu();
          }
        }}
        className={`press flex h-9 shrink-0 cursor-pointer items-center gap-2 rounded-full border pr-3 pl-3.5 text-[13.5px] font-medium text-body outline-none transition-colors duration-200 ${
          open
            ? "border-line-active bg-parchment"
            : "border-hairline hover:border-line-hover"
        } focus-visible:border-line-active focus-visible:shadow-focus`}
        style={{ width: CONTROL_W }}
      >
        <TriggerIcon
          size={14}
          strokeWidth={2}
          className={open || modelSummary ? "text-action" : "text-faint"}
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate text-center">
          {modelSummary || t(current.label)}
        </span>
        <ChevronDown
          size={13}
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
              aria-label={view === "models" ? t("sort.models") : t("sort.label")}
              // The menu unfurls vertically out of its trigger like the Dock
              // collapsing an app: `scaleY` grows away from the edge nearest
              // the button, while the width stays centred on the pill.
              initial={
                reduce
                  ? { opacity: 0 }
                  : { opacity: 0, scaleY: box.up ? 0.25 : 0.55 }
              }
              animate={
                reduce
                  ? { opacity: 1 }
                  : { opacity: 1, scaleY: 1 }
              }
              exit={
                reduce
                  ? { opacity: 0 }
                  : {
                      opacity: 0,
                      scaleY: 0.35,
                      transition: { type: "tween", duration: 0.12, ease: EASE },
                    }
              }
              transition={
                reduce
                  ? { duration: 0.12, ease: EASE }
                  : { type: "spring", stiffness: 520, damping: 30, mass: 0.85 }
              }
              onKeyDown={view === "models" ? onModelsKeyDown : onSortKeyDown}
              style={{
                position: "fixed",
                left: box.left,
                top: box.top,
                width: widthFor(view),
                maxHeight: MAX_H,
                zIndex: 130,
                transformOrigin: box.up ? "bottom center" : "top center",
              }}
              className={`border border-hairline bg-card/95 shadow-tile-hover backdrop-blur-xl ${
                view === "models"
                  ? "flex flex-col overflow-hidden rounded-[16px]"
                  : "overflow-x-hidden overflow-y-auto overscroll-contain rounded-[16px] p-1.5"
              }`}
            >
              {view === "models" ? (
                <>
                  <div data-menu-row className="flex shrink-0 items-center gap-1 px-1.5 pt-1.5 pb-1">
                    <button
                      ref={backRef}
                      type="button"
                      onClick={() => switchView("sort")}
                      aria-label={t("sort.models.back")}
                      title={t("sort.models.back")}
                      className="press flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted outline-none transition-colors hover:bg-parchment hover:text-ink focus-visible:bg-parchment"
                    >
                      <ChevronLeft size={15} strokeWidth={2.2} aria-hidden />
                    </button>
                    <span className="flex min-w-0 flex-1 items-center gap-2 text-[13px] font-medium text-ink">
                      <Boxes size={14} strokeWidth={2} className="shrink-0 text-action" aria-hidden />
                      <span className="truncate">{t("sort.models")}</span>
                    </span>
                  </div>

                  <div data-menu-row className="relative shrink-0 px-1.5 pb-1.5">
                    <Search
                      size={13}
                      className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-faint"
                      aria-hidden
                    />
                    <input
                      ref={searchRef}
                      value={modelFilter}
                      onChange={(e) => {
                        setModelFilter(e.target.value);
                        setModelActive(0);
                      }}
                      placeholder={t("sort.models.search")}
                      spellCheck={false}
                      aria-label={t("sort.models.search")}
                      className="h-8 w-full rounded-[10px] border border-hairline bg-canvas/60 pr-2 pl-7 text-[12.5px] text-ink placeholder:text-faint focus:border-line-active focus:outline-none"
                    />
                  </div>
                  <div className="h-px shrink-0 bg-line-soft" aria-hidden />

                  <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
                    {modelRows.length === 0 ? (
                      <p className="px-2.5 py-3 text-center text-[12px] text-faint">
                        {modelOptions.length === 0
                          ? t("sort.models.empty")
                          : t("sort.models.nomatch")}
                      </p>
                    ) : (
                      modelRows.map((row, i) => {
                        const any = row.name === "";
                        const checked = any ? activeChecked : isModelSelected(row.name);
                        return (
                          <button
                            key={row.name || "__any"}
                            ref={(el) => {
                              modelItemRefs.current[i] = el;
                            }}
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={checked}
                            data-menu-row
                            data-model-row={any ? undefined : row.name}
                            tabIndex={i === modelActive ? 0 : -1}
                            onMouseEnter={() => setModelActive(i)}
                            onFocus={() => setModelActive(i)}
                            onClick={() => toggleModel(row.name)}
                            className={`flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 text-left outline-none transition-colors duration-150 ${
                              checked
                                ? "bg-parchment"
                                : "hover:bg-parchment/70 focus-visible:bg-parchment/70"
                            }`}
                          >
                            <span
                              className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors duration-150 ${
                                checked
                                  ? "border-action bg-action text-white"
                                  : "border-line-hover text-transparent"
                              }`}
                              aria-hidden
                            >
                              <Check size={11} strokeWidth={3} />
                            </span>
                            <span
                              className={`min-w-0 flex-1 truncate text-[13px] font-medium ${
                                checked ? "text-ink" : "text-body"
                              }`}
                            >
                              {any ? t("sort.models.any") : row.name}
                            </span>
                            {!any && (
                              <span className="shrink-0 text-[11px] font-medium tabular-nums text-faint">
                                {row.count}
                              </span>
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>

                  {models.length > 0 && (
                    <>
                      <div className="h-px shrink-0 bg-line-soft" aria-hidden />
                      <div className="shrink-0 p-1.5">
                        <button
                          type="button"
                          onClick={clearModels}
                          className="press-bg flex h-8 w-full cursor-pointer items-center justify-center rounded-[10px] text-[12px] font-medium text-muted transition-colors hover:bg-parchment hover:text-ink"
                        >
                          {t("sort.models.clear")}
                        </button>
                      </div>
                    </>
                  )}
                </>
              ) : (
                sortRows.map((row, i) => {
                  const option = row.kind === "sort" ? row.option : null;
                  const isModels = option === null;
                  const selected = option?.value === sort;
                  const Icon = option ? option.icon : Boxes;
                  const modelActiveFilter = isModels && models.length > 0;
                  return (
                    <Fragment key={option ? option.value : "__models"}>
                      {i === CORE.length && (
                        <div className="my-1.5 h-px bg-line-soft" aria-hidden />
                      )}
                      {i === CORE.length + 1 && (
                        <div className="my-1.5 h-px bg-line-soft" aria-hidden />
                      )}
                      <button
                        ref={(el) => {
                          sortItemRefs.current[i] = el;
                        }}
                        type="button"
                        role={isModels ? "menuitem" : "menuitemradio"}
                        aria-checked={isModels ? undefined : selected}
                        aria-haspopup={isModels ? "menu" : undefined}
                        data-menu-row
                        title={option ? t(option.hint) : t("sort.models.hint")}
                        tabIndex={i === active ? 0 : -1}
                        onMouseEnter={() => setActive(i)}
                        onFocus={() => setActive(i)}
                        onClick={() =>
                          option ? choose(option.value) : switchView("models")
                        }
                        className={`flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 text-left outline-none transition-colors duration-150 ${
                          selected
                            ? "bg-parchment"
                            : "hover:bg-parchment/70 focus-visible:bg-parchment/70"
                        }`}
                      >
                        <span
                          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors duration-150 ${
                            selected
                              ? "bg-action/10 text-action"
                              : modelActiveFilter
                                ? "bg-action/10 text-action"
                                : "bg-parchment text-muted"
                          }`}
                          aria-hidden
                        >
                          {selected ? (
                            // The check lives in the leading chip, mac-style:
                            // the row keeps one fixed column, the order glyph is
                            // still on the trigger, and no trailing gutter has
                            // to be reserved — so the panel can be as wide as
                            // the pill.
                            <Check size={13.5} strokeWidth={2.6} />
                          ) : (
                            <Icon size={14} strokeWidth={2} />
                          )}
                        </span>
                        <span
                          className={`min-w-0 flex-1 truncate text-[13px] font-medium ${
                            selected || modelActiveFilter ? "text-ink" : "text-body"
                          }`}
                        >
                          {option ? t(option.label) : t("sort.models")}
                        </span>
                        {modelActiveFilter && (
                          <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-action/10 px-1.5 text-[11px] font-semibold tabular-nums text-action">
                            {models.length}
                          </span>
                        )}
                        {isModels && (
                          <ChevronRight
                            size={13}
                            strokeWidth={2}
                            className="shrink-0 text-faint"
                            aria-hidden
                          />
                        )}
                      </button>
                    </Fragment>
                  );
                })
              )}
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}
