import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { animate, stagger, utils } from "animejs";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderTree,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import {
  downloadsApi,
  effectiveDownloadSubdir,
  normalizeRelativeSubdir,
} from "../lib/downloads";
import { useToast } from "./Toasts";

const EASE = [0.32, 0.72, 0, 1] as const;
const PANEL_W = 300;
const PANEL_MAX_H = 430;
const GAP = 8;
const EDGE = 10;

interface FolderNode {
  name: string;
  path: string;
  children: Map<string, FolderNode>;
}

interface FolderRow {
  path: string;
  name: string;
  parent: string;
  depth: number;
  hasChildren: boolean;
  isRoot: boolean;
}

interface AnchorBox {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  up: boolean;
}

function buildTree(paths: string[]): FolderNode {
  const root: FolderNode = { name: "", path: "", children: new Map() };
  for (const p of paths) {
    const parts = p.split("/").filter(Boolean);
    let cur = root;
    let curPath = "";
    for (const part of parts) {
      curPath = curPath ? `${curPath}/${part}` : part;
      let next = cur.children.get(part);
      if (!next) {
        next = { name: part, path: curPath, children: new Map() };
        cur.children.set(part, next);
      }
      cur = next;
    }
  }
  return root;
}

function sortedChildren(node: FolderNode): FolderNode[] {
  return [...node.children.values()].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }),
  );
}

function ancestorsOf(rel: string): string[] {
  if (!rel) return [];
  const parts = rel.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    out.push(parts.slice(0, i).join("/"));
  }
  return out;
}

interface SavePathPickerProps {
  /** Base ComfyUI model folder, e.g. `loras` (or `unet` for GGUF). */
  baseDir: string;
  downloadSubfolders: Record<string, string>;
  onChangeDownloadSubfolder: (baseDir: string, subpath: string) => Promise<void>;
  onOpenComfySettings?: () => void;
}

/** Clickable "Saves to ComfyUI/models/loras" caption with a folder-tree popover
 *  and a custom subfolder input (`KREA2/styles`). Choices persist per base
 *  model folder and apply to the next download. */
export function SavePathPicker({
  baseDir,
  downloadSubfolders,
  onChangeDownloadSubfolder,
  onOpenComfySettings,
}: SavePathPickerProps) {
  const { t } = useI18n();
  const { toast } = useToast();
  const reduce = useReducedMotion() ?? false;
  const panelId = useId();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const filterRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const currentRel = downloadSubfolders[baseDir]?.trim() ?? "";
  const effectiveDir = effectiveDownloadSubdir(baseDir, downloadSubfolders);

  const [open, setOpen] = useState(false);
  const [box, setBox] = useState<AnchorBox | null>(null);
  const [dirs, setDirs] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [noModelsDir, setNoModelsDir] = useState(false);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [customInput, setCustomInput] = useState(currentRel);
  const [customDirty, setCustomDirty] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);

  // The caption is the feedback for a saved choice: a tiny glide makes the
  // new path noticeable without a toast or a layout jump.
  const prevRelRef = useRef(currentRel);
  useLayoutEffect(() => {
    if (prevRelRef.current === currentRel) return;
    prevRelRef.current = currentRel;
    if (reduce || !labelRef.current) return;
    utils.set(labelRef.current, { x: 4, opacity: 0.35 });
    const anim = animate(labelRef.current, {
      x: 0,
      opacity: 1,
      duration: 260,
      ease: "out(3)",
    });
    return () => {
      anim.revert();
    };
  }, [currentRel, reduce]);

  // Fetch subfolders inside `models/<baseDir>` whenever the popover opens or
  // the user refreshes; also re-fetches after a folder is chosen so a newly
  // created path joins the known list.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setNoModelsDir(false);
    downloadsApi
      .listSubdirs(baseDir)
      .then((list) => {
        if (!alive) return;
        setDirs(list);
      })
      .catch((err) => {
        if (!alive) return;
        setDirs([]);
        if (String(err).includes("COMFYUI_DIR_MISSING")) setNoModelsDir(true);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, baseDir, refreshTick, currentRel]);

  // Reset transient state on each open and expand the chain leading to the
  // current selection so it is visible straight away.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCustomInput(currentRel);
    setCustomDirty(false);
    setExpanded(new Set(ancestorsOf(currentRel)));
    setActiveIndex(0);
    const raf = requestAnimationFrame(() => {
      filterRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
    // Only on open: editing customInput must never be clobbered mid-session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const tree = useMemo(() => {
    const all = currentRel && !dirs.includes(currentRel) ? [...dirs, currentRel] : dirs;
    return buildTree(all);
  }, [dirs, currentRel]);

  const rows = useMemo<FolderRow[]>(() => {
    const rootRow: FolderRow = {
      path: "",
      name: baseDir,
      parent: "",
      depth: 0,
      hasChildren: tree.children.size > 0,
      isRoot: true,
    };
    const q = query.trim().toLowerCase();
    if (q) {
      const terms = q.split(/\s+/).filter(Boolean);
      const matches: FolderRow[] = [];
      const collect = (node: FolderNode) => {
        for (const child of sortedChildren(node)) {
          const hay = child.path.toLowerCase();
          if (terms.every((term) => hay.includes(term))) {
            matches.push({
              path: child.path,
              name: child.name,
              parent: child.path.includes("/")
                ? child.path.slice(0, child.path.lastIndexOf("/"))
                : "",
              depth: 1,
              hasChildren: false,
              isRoot: false,
            });
          }
          collect(child);
        }
      };
      collect(tree);
      return [rootRow, ...matches];
    }
    const out: FolderRow[] = [rootRow];
    const walk = (node: FolderNode, depth: number) => {
      for (const child of sortedChildren(node)) {
        out.push({
          path: child.path,
          name: child.name,
          parent: node.path,
          depth,
          hasChildren: child.children.size > 0,
          isRoot: false,
        });
        if (expanded.has(child.path)) walk(child, depth + 1);
      }
    };
    walk(tree, 1);
    return out;
  }, [tree, query, expanded, baseDir]);

  const closePanel = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() =>
        buttonRef.current?.focus({ preventScroll: true }),
      );
    }
  }, []);

  // Popover placement: prefer above the footer caption (footer sits at the
  // bottom of the model card), fall back to below on short viewports.
  useLayoutEffect(() => {
    if (!open) {
      setBox(null);
      return;
    }
    const update = () => {
      const btn = buttonRef.current;
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const below = window.innerHeight - r.bottom - GAP - EDGE;
      const above = r.top - GAP - EDGE;
      // The caption lives in the card footer: open upward into the card unless
      // the window is too short above and has clearly more room below.
      const up = above >= 300 || above > below;
      const maxHeight = Math.max(200, Math.min(PANEL_MAX_H, up ? above : below));
      const left = Math.max(
        EDGE,
        Math.min(
          r.left + r.width / 2 - PANEL_W / 2,
          window.innerWidth - PANEL_W - EDGE,
        ),
      );
      const next: AnchorBox = up
        ? { left, bottom: window.innerHeight - r.top + GAP, maxHeight, up }
        : { left, top: r.bottom + GAP, maxHeight, up };
      setBox((prev) =>
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.bottom === next.bottom &&
        prev.maxHeight === next.maxHeight &&
        prev.up === next.up
          ? prev
          : next,
      );
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open]);

  // Dismiss on outside click and on outside scroll; Escape is captured before
  // the detail card's own handlers so only the picker closes.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (buttonRef.current?.contains(target)) return;
      closePanel(false);
    };
    const onScroll = (e: Event) => {
      if (panelRef.current && e.target instanceof Node && panelRef.current.contains(e.target)) {
        return;
      }
      closePanel(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (query && document.activeElement === filterRef.current) {
        setQuery("");
        return;
      }
      closePanel(true);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, query, closePanel]);

  // Once folders arrive on open, bring the selected subfolder into view so a
  // deep choice like `KREA2/styles` never hides below the scroll fold.
  const scrolledOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      scrolledOpenRef.current = false;
      return;
    }
    if (loading || scrolledOpenRef.current) return;
    scrolledOpenRef.current = true;
    const raf = requestAnimationFrame(() => {
      treeRef.current
        ?.querySelector('[role="treeitem"][aria-selected="true"]')
        ?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, loading]);

  // Gentle cascade for folder rows on open / filter / refresh (not on chevron
  // toggles, so expanding a branch never makes sibling rows flash).
  useLayoutEffect(() => {
    if (!open || reduce || loading || !box) return;
    const el = treeRef.current;
    if (!el) return;
    const items = el.querySelectorAll<HTMLElement>("[data-folder-row]");
    if (items.length === 0) return;
    utils.set(items, { opacity: 0, y: 4 });
    const anim = animate(items, {
      opacity: 1,
      y: 0,
      duration: 240,
      delay: stagger(18, { start: 20 }),
      ease: "out(3)",
    });
    return () => {
      anim.revert();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, reduce, loading, query, dirs.length, noModelsDir]);

  const choose = useCallback(
    (relPath: string) => {
      const next = relPath ? normalizeRelativeSubdir(relPath) : "";
      if (relPath && !next) return;
      closePanel(true);
      void onChangeDownloadSubfolder(baseDir, next ?? "").catch(() =>
        toast(t("toast.error"), "error"),
      );
    },
    [baseDir, closePanel, onChangeDownloadSubfolder, t, toast],
  );

  const toggleExpand = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const focusRow = (index: number) => {
    if (rows.length === 0) return;
    const at = (index + rows.length) % rows.length;
    setActiveIndex(at);
    const el = rowRefs.current[at];
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest" });
  };

  const onTreeKeyDown = (e: React.KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        focusRow(0);
      }
      return;
    }
    const row = rows[activeIndex];
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      focusRow(activeIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      focusRow(activeIndex - 1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      if (row?.hasChildren && !expanded.has(row.path)) toggleExpand(row.path);
      else if (row?.hasChildren) focusRow(activeIndex + 1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      if (!row) return;
      if (row.hasChildren && expanded.has(row.path)) {
        toggleExpand(row.path);
      } else if (row.parent) {
        const parentIdx = rows.findIndex((r) => r.path === row.parent);
        if (parentIdx >= 0) focusRow(parentIdx);
      }
    } else if (e.key === "Tab") {
      closePanel(false);
    }
  };

  const customNormalized = customInput.trim()
    ? normalizeRelativeSubdir(customInput)
    : null;
  const customInvalid = customDirty && customInput.trim() !== "" && customNormalized === null;

  const applyCustom = () => {
    setCustomDirty(true);
    if (customInput.trim() === "") {
      choose("");
      return;
    }
    if (!customNormalized) return;
    choose(customNormalized);
  };

  const openOrToggle = () => {
    if (open) closePanel(true);
    else setOpen(true);
  };

  // Breadcrumb segments for the selection preview strip: models / loras / …
  const crumbParts = [
    { label: baseDir, path: "", muted: false },
    ...currentRel.split("/").filter(Boolean).map((seg, i, arr) => ({
      label: seg,
      path: arr.slice(0, i + 1).join("/"),
      muted: false,
    })),
  ];

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`${t("browse.download.target", { dir: effectiveDir })} — ${t("browse.download.target.hint")}`}
        title={t("browse.download.target.hint")}
        onClick={openOrToggle}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!open) setOpen(true);
          }
        }}
        className={`group inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 text-left transition-[background-color,color] duration-200 outline-none focus-visible:bg-action/[0.08] ${
          open
            ? "bg-action/[0.07] text-action"
            : "text-action hover:bg-action/[0.06]"
        }`}
      >
        <span ref={labelRef} className="min-w-0 truncate underline-offset-2 group-hover:underline">
          {t("browse.download.target", { dir: effectiveDir })}
        </span>
        <ChevronDown
          size={11.5}
          strokeWidth={2.2}
          aria-hidden
          className={`shrink-0 text-action/75 transition-transform duration-200 ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>

      {createPortal(
        <AnimatePresence>
          {open && box && (
            <motion.div
              key="save-path-picker"
              ref={panelRef}
              id={panelId}
              role="dialog"
              aria-modal="false"
              data-save-path-picker
              aria-label={t("browse.saveTo.title")}
              data-lenis-prevent
              initial={
                reduce
                  ? { opacity: 0 }
                  : { opacity: 0, y: box.up ? 6 : -6, scale: 0.97 }
              }
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={
                reduce
                  ? { opacity: 0 }
                  : {
                      opacity: 0,
                      y: box.up ? 4 : -4,
                      scale: 0.98,
                      transition: { type: "tween", duration: 0.13, ease: EASE },
                    }
              }
              transition={
                reduce
                  ? { duration: 0.12 }
                  : { type: "spring", stiffness: 480, damping: 36, mass: 0.8 }
              }
              style={{
                position: "fixed",
                left: box.left,
                top: box.top,
                bottom: box.bottom,
                width: PANEL_W,
                maxHeight: box.maxHeight,
                zIndex: 160,
                transformOrigin: box.up ? "bottom center" : "top center",
              }}
              className="flex flex-col overflow-hidden rounded-[18px] border border-hairline bg-card/95 shadow-panel backdrop-blur-2xl"
            >
              <div className="flex shrink-0 items-center gap-2 border-b border-line-soft px-3 py-2.5">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-action/10 text-action">
                  <FolderTree size={13} strokeWidth={2.1} />
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold tracking-[-0.01em] text-ink">
                  {t("browse.saveTo.title")}
                </span>
                <button
                  type="button"
                  onClick={() => setRefreshTick((n) => n + 1)}
                  aria-label={t("browse.saveTo.refresh")}
                  title={t("browse.saveTo.refresh")}
                  className="press flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted transition-colors hover:bg-parchment hover:text-ink"
                >
                  <RefreshCw size={12.5} className={loading ? "spin" : ""} />
                </button>
                <button
                  type="button"
                  onClick={() => closePanel(true)}
                  aria-label={t("browse.saveTo.close")}
                  title={t("browse.saveTo.close")}
                  className="press flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted transition-colors hover:bg-parchment hover:text-ink"
                >
                  <X size={13} />
                </button>
              </div>

              <div className="shrink-0 space-y-2 px-3 pt-2.5 pb-2">
                {/* Selection breadcrumb strip */}
                <div className="flex items-center gap-1 overflow-x-auto rounded-[10px] bg-parchment px-2.5 py-1.5 text-[11px] whitespace-nowrap">
                  <span className="shrink-0 text-faint">models</span>
                  {crumbParts.map((part, i) => (
                    <span key={`${part.path}-${i}`} className="inline-flex items-center gap-1">
                      <span className="text-faint">/</span>
                      <button
                        type="button"
                        onClick={() => choose(part.path)}
                        className={`cursor-pointer rounded px-0.5 font-medium transition-colors hover:text-action ${
                          part.path === currentRel ? "text-ink" : "text-body"
                        }`}
                        title={t("browse.download.target", {
                          dir: part.path ? `${baseDir}/${part.path}` : baseDir,
                        })}
                      >
                        {part.label}
                      </button>
                    </span>
                  ))}
                </div>

                {/* Filter */}
                <div className="relative">
                  <Search
                    size={12.5}
                    aria-hidden
                    className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-faint"
                  />
                  <input
                    ref={filterRef}
                    type="text"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setActiveIndex(0);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Tab") closePanel(false);
                    }}
                    placeholder={t("browse.saveTo.filter")}
                    aria-label={t("browse.saveTo.filterAria")}
                    spellCheck={false}
                    className="h-8 w-full rounded-[10px] border border-hairline bg-canvas/60 pr-2 pl-7 text-[12px] text-ink placeholder:text-faint focus:border-line-active focus:bg-card focus:outline-none"
                  />
                </div>
              </div>

              {/* Tree: root folder pinned above the scrollable subfolders */}
              {(() => {
                const renderRow = (row: FolderRow, i: number) => {
                  const isSelected =
                    row.path === currentRel || (row.isRoot && currentRel === "");
                  const isExpanded = expanded.has(row.path);
                  const label = row.isRoot ? (
                    <span className="text-ink">models/{row.name}</span>
                  ) : query.trim() && row.parent ? (
                    <>
                      <span className="text-faint">{row.parent}/</span>
                      <span className="text-ink">{row.name}</span>
                    </>
                  ) : (
                    <span>{row.name}</span>
                  );
                  return (
                    <div
                      key={row.isRoot ? "__root" : row.path}
                      role="none"
                      data-folder-row
                      className="flex min-w-0 items-center gap-0.5 rounded-[10px]"
                      style={{ paddingLeft: row.isRoot ? 0 : (row.depth - 1) * 14 }}
                    >
                      {!row.isRoot && row.hasChildren && !query.trim() ? (
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label={
                            isExpanded
                              ? t("browse.saveTo.collapse")
                              : t("browse.saveTo.expand")
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleExpand(row.path);
                          }}
                          className="flex h-8 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-faint transition-colors hover:text-ink"
                        >
                          <ChevronRight
                            size={12}
                            strokeWidth={2.3}
                            className={`transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] ${
                              isExpanded ? "rotate-90" : ""
                            }`}
                          />
                        </button>
                      ) : (
                        <span className="w-5 shrink-0" aria-hidden />
                      )}
                      <button
                        ref={(el) => {
                          rowRefs.current[i] = el;
                        }}
                        type="button"
                        role="treeitem"
                        aria-selected={isSelected}
                        aria-expanded={
                          row.hasChildren && !query.trim()
                            ? isExpanded
                            : undefined
                        }
                        tabIndex={i === activeIndex ? 0 : -1}
                        onFocus={() => setActiveIndex(i)}
                        onClick={() => choose(row.path)}
                        title={
                          row.isRoot
                            ? `models/${baseDir}`
                            : `models/${baseDir}/${row.path}`
                        }
                        className={`flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[10px] pr-2.5 pl-2 text-left outline-none transition-colors duration-150 ${
                          isSelected ? "bg-parchment" : "hover:bg-parchment/70"
                        } focus-visible:bg-parchment`}
                      >
                        <span className="flex w-3.5 shrink-0 items-center justify-center">
                          {isSelected ? (
                            <Check size={12} strokeWidth={2.8} className="text-action" />
                          ) : null}
                        </span>
                        {isSelected ? (
                          <FolderOpen
                            size={13}
                            className="shrink-0 text-action"
                            aria-hidden
                          />
                        ) : (
                          <Folder
                            size={13}
                            className="shrink-0 text-faint"
                            aria-hidden
                          />
                        )}
                        <span
                          className={`min-w-0 flex-1 truncate text-[12px] font-medium ${
                            isSelected ? "text-ink" : "text-body"
                          }`}
                        >
                          {label}
                        </span>
                        {row.isRoot && (
                          <span className="shrink-0 rounded-full bg-parchment px-1.5 py-0.5 text-[9.5px] font-medium text-muted">
                            {t("browse.saveTo.rootTag")}
                          </span>
                        )}
                      </button>
                    </div>
                  );
                };

                return (
                  <div
                    role="tree"
                    aria-label={t("browse.saveTo.title")}
                    onKeyDown={onTreeKeyDown}
                    className="flex min-h-0 flex-1 flex-col"
                  >
                    <div className="shrink-0 border-b border-line-soft px-1.5 pt-0.5 pb-1">
                      {rows[0] && renderRow(rows[0], 0)}
                    </div>
                    <div
                      ref={treeRef}
                      role="group"
                      className="min-h-[72px] flex-1 overflow-y-auto overscroll-contain px-1.5 pt-1 pb-1.5"
                    >
                      {noModelsDir ? (
                        <div className="px-2.5 py-3 text-center">
                          <p className="text-[11.5px] leading-relaxed text-muted">
                            {t("downloads.noFolder")}
                          </p>
                          {onOpenComfySettings && (
                            <button
                              type="button"
                              onClick={() => {
                                closePanel(false);
                                onOpenComfySettings();
                              }}
                              className="mt-1.5 cursor-pointer text-[11.5px] font-semibold text-action hover:underline"
                            >
                              {t("downloads.openSettings")}
                            </button>
                          )}
                        </div>
                      ) : (
                        rows.slice(1).map((row, idx) => renderRow(row, idx + 1))
                      )}
                      {!noModelsDir && !loading && query.trim() && rows.length <= 1 && (
                        <p className="px-3 py-2 text-center text-[11.5px] text-faint">
                          {t("browse.saveTo.noMatch")}
                        </p>
                      )}
                      {!noModelsDir && !loading && !query.trim() && tree.children.size === 0 && (
                        <p className="px-3 py-2 text-center text-[11.5px] text-faint">
                          {t("browse.saveTo.noSubfolders")}
                        </p>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* Custom subfolder input */}
              <div className="shrink-0 border-t border-line-soft px-3 pt-2.5 pb-2.5">
                <label
                  htmlFor={`${panelId}-custom`}
                  className="block text-[11px] font-medium text-muted"
                >
                  {t("browse.saveTo.customLabel")}
                </label>
                <div className="mt-1.5 flex items-center gap-1.5">
                  <div
                    className={`flex h-8 min-w-0 flex-1 items-center rounded-[10px] border bg-canvas/60 pr-2.5 pl-2.5 transition-colors focus-within:bg-card ${
                      customInvalid
                        ? "border-destructive/50"
                        : "border-hairline focus-within:border-line-active"
                    }`}
                  >
                    <span className="shrink-0 text-[11.5px] text-faint">
                      {baseDir}/
                    </span>
                    <input
                      id={`${panelId}-custom`}
                      type="text"
                      value={customInput}
                      onChange={(e) => {
                        setCustomInput(e.target.value);
                        setCustomDirty(true);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          e.stopPropagation();
                          applyCustom();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          closePanel(true);
                        } else if (e.key === "Tab") {
                          closePanel(false);
                        }
                      }}
                      placeholder={t("browse.saveTo.customPlaceholder")}
                      spellCheck={false}
                      autoComplete="off"
                      className="h-full min-w-0 flex-1 bg-transparent pl-0.5 text-[12px] text-ink placeholder:text-faint focus:outline-none"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={applyCustom}
                    disabled={customInput.trim() !== "" && !customNormalized}
                    className="press flex h-8 shrink-0 cursor-pointer items-center rounded-full bg-action px-3 text-[11.5px] font-medium text-white transition-colors hover:bg-action/90 disabled:cursor-default disabled:opacity-45"
                  >
                    {t("browse.saveTo.apply")}
                  </button>
                </div>
                <p
                  className={`mt-1.5 text-[10.5px] leading-snug ${
                    customInvalid ? "text-destructive" : "text-faint"
                  }`}
                >
                  {customInvalid
                    ? t("browse.saveTo.invalidSubdir")
                    : t("browse.saveTo.customHint")}
                </p>
              </div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}
