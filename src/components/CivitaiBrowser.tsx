import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { animate, utils } from "animejs";
import type { JSAnimation } from "animejs";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowLeft,
  Boxes,
  Check,
  ChevronDown,
  CloudOff,
  Compass,
  Heart,
  ImageOff,
  Images,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useI18n, type DictKey } from "../i18n";
import { api } from "../lib/api";
import {
  downloadErrorKey,
  type DownloadRequest,
} from "../lib/downloads";
import type { DownloadsController } from "../lib/useDownloads";
import {
  browseApi,
  compactCount,
  IMAGE_SORT_KEYS,
  IMAGE_SORTS,
  PERIOD_KEYS,
  PERIODS,
  type BrowseDomain,
  type BrowseEnums,
  type BrowseImage,
  type BrowseImportOutcome,
  type BrowseModel,
} from "../lib/civitaiBrowse";
import {
  accountApi,
  type AccountSnapshot,
  type BuzzReaction,
} from "../lib/civitaiAccount";
import { useCivitaiReactions } from "../lib/useCivitaiReactions";
import { workflowGeometry } from "../lib/workflowGeometry";
import { scrollToTop, useSmoothScroll } from "../lib/smoothScroll";
import { useToast } from "./Toasts";
import type { BrowseOption } from "./BrowseMenu";
import { CivitaiAccountButton, CivitaiAccountDialog } from "./CivitaiAccount";
import { CivitaiDownloads } from "./CivitaiDownloads";
import {
  BrowseFilterSheet,
  type BrowseFilterKey,
  type BrowseFilterOptions,
  type BrowseFilterValues,
} from "./BrowseFilterSheet";
import { CivitaiDetail, type BrowseAddState, type BrowseTarget } from "./CivitaiDetail";
import { ScrollRail } from "./ScrollRail";

interface CivitaiBrowserProps {
  /** Tag search to start with when handed over from a card's tag chip. */
  initialTag?: string | null;
  onExit: () => void;
  onOpenSettings: () => void;
  /** Opens settings already scrolled to the Civitai API-key row — the
   *  account dialog's "add key" CTA uses this. */
  onOpenKeySettings: () => void;
  /** Saves a browsed image through the existing CivitAI import chain. */
  onAddImage: (id: number, domain: BrowseDomain) => Promise<BrowseImportOutcome>;
  /** Saves a browsed model through the existing lora import chain. */
  onAddModel: (
    id: number,
    versionId: number | null,
    domain: BrowseDomain,
  ) => Promise<BrowseImportOutcome>;
  /** Opens a resource's CivitAI model page as the in-app model card. */
  onOpenModelInApp: (url: string) => void;
  /** Live model download queue, owned by the app shell. */
  downloads: DownloadsController;
  autoAddLora: boolean;
  downloadSubfolders: Record<string, string>;
  onChangeDownloadSubfolder: (baseDir: string, subpath: string) => Promise<void>;
  hasComfyDir: boolean;
  onOpenComfySettings: () => void;
}

type Tab = "images" | "models";

const EASE = [0.32, 0.72, 0, 1] as const;

// The Safe/Full switch carried no useful choice, so Explore always reads the
// full catalogue now. The Rust client already adds the headers .red expects.
const BROWSE_DOMAIN: BrowseDomain = "red";

const MODEL_SORTS = [
  "Highest Rated",
  "Most Downloaded",
  "Most Liked",
  "Most Discussed",
  "Most Collected",
  "Most Images",
  "Newest",
  "Oldest",
];
const NSFW_LEVELS = ["None", "Soft", "Mature", "X"];
const FALLBACK_TYPES = [
  "Checkpoint",
  "LORA",
  "LoCon",
  "DoRA",
  "Controlnet",
  "TextualInversion",
  "VAE",
  "Upscaler",
  "MotionModule",
  "Poses",
  "Workflows",
  "Other",
];

const IMAGE_DEFAULTS = {
  sort: "Most Reactions",
  period: "Month",
  base: "",
  tag: "",
  media: "",
  nsfw: "None",
  metaOnly: false,
  hideSaved: false,
  query: "",
};
const MODEL_DEFAULTS = {
  sort: "Most Downloaded",
  period: "Month",
  base: "",
  type: "",
  tag: "",
  technique: "",
  generation: false,
  platform: false,
  early: false,
  nsfw: "None",
};

// Explore is unmounted whenever the shelf takes over, so filter state has to
// live outside the component to survive leaving the room (and app restarts).
type ImageFilters = {
  sort: string;
  period: string;
  base: string;
  tag: string;
  media: string;
  nsfw: string;
  metaOnly: boolean;
  hideSaved: boolean;
  query: string;
};
type ModelFilters = {
  sort: string;
  period: string;
  base: string;
  type: string;
  tag: string;
  technique: string;
  generation: boolean;
  platform: boolean;
  early: boolean;
  nsfw: string;
  query: string;
};
type BrowseFilterState = {
  tab: Tab;
  images: ImageFilters;
  models: ModelFilters;
};

const FILTERS_KEY = "ps-browse-filters";

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function enumOr(
  value: unknown,
  allowed: readonly string[],
  fallback: string,
): string {
  return typeof value === "string" && allowed.includes(value) ? value : fallback;
}

function readBrowseFilters(): BrowseFilterState {
  const fallback: BrowseFilterState = {
    tab: "images",
    images: { ...IMAGE_DEFAULTS },
    models: { ...MODEL_DEFAULTS, query: "" },
  };
  try {
    const raw = window.localStorage.getItem(FILTERS_KEY);
    if (!raw) return fallback;
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object") return fallback;
    const state = saved as Record<string, unknown>;
    const images =
      state.images && typeof state.images === "object"
        ? (state.images as Record<string, unknown>)
        : {};
    const models =
      state.models && typeof state.models === "object"
        ? (state.models as Record<string, unknown>)
        : {};
    return {
      tab: state.tab === "models" ? "models" : "images",
      images: {
        sort: stringOr(images.sort, IMAGE_DEFAULTS.sort),
        period: enumOr(images.period, PERIODS, IMAGE_DEFAULTS.period),
        base: stringOr(images.base, IMAGE_DEFAULTS.base),
        tag: stringOr(images.tag, IMAGE_DEFAULTS.tag),
        media: stringOr(images.media, IMAGE_DEFAULTS.media),
        nsfw: enumOr(images.nsfw, NSFW_LEVELS, IMAGE_DEFAULTS.nsfw),
        metaOnly: boolOr(images.metaOnly, IMAGE_DEFAULTS.metaOnly),
        hideSaved: boolOr(images.hideSaved, IMAGE_DEFAULTS.hideSaved),
        query: stringOr(images.query, IMAGE_DEFAULTS.query),
      },
      models: {
        sort: stringOr(models.sort, MODEL_DEFAULTS.sort),
        period: enumOr(models.period, PERIODS, MODEL_DEFAULTS.period),
        base: stringOr(models.base, MODEL_DEFAULTS.base),
        type: stringOr(models.type, MODEL_DEFAULTS.type),
        tag: stringOr(models.tag, MODEL_DEFAULTS.tag),
        technique: stringOr(models.technique, MODEL_DEFAULTS.technique),
        generation: boolOr(models.generation, MODEL_DEFAULTS.generation),
        platform: boolOr(models.platform, MODEL_DEFAULTS.platform),
        early: boolOr(models.early, MODEL_DEFAULTS.early),
        // The models endpoint only accepts the two ends of the NSFW scale.
        nsfw: enumOr(models.nsfw, ["None", "X"], MODEL_DEFAULTS.nsfw),
        query: stringOr(models.query, ""),
      },
    };
  } catch {
    return fallback;
  }
}

function writeBrowseFilters(state: BrowseFilterState): void {
  try {
    window.localStorage.setItem(FILTERS_KEY, JSON.stringify(state));
  } catch {
    /* private mode / full storage — filters still work for this session */
  }
}

const MODEL_SORT_KEYS: Record<string, DictKey> = {
  "Highest Rated": "browse.sort.highestRated",
  "Most Downloaded": "browse.sort.mostDownloaded",
  "Most Liked": "browse.sort.mostLiked",
  "Most Discussed": "browse.sort.mostDiscussed",
  "Most Collected": "browse.sort.mostCollected",
  "Most Images": "browse.sort.mostImages",
  Newest: "browse.sort.newest",
  Oldest: "browse.sort.oldest",
};
const NSFW_KEYS: Record<string, DictKey> = {
  None: "browse.nsfw.none",
  Soft: "browse.nsfw.soft",
  Mature: "browse.nsfw.mature",
  X: "browse.nsfw.all",
};
/** Civitai's numeric browsing levels: 1 PG, 2 PG-13, 4 R, 8 X. */
function nsfwLimitOf(level: string): number {
  if (level === "None") return 1;
  if (level === "Soft") return 2;
  if (level === "Mature") return 4;
  return 999;
}
const TECHNIQUE_KEYS: Record<string, DictKey> = {
  Trained: "browse.technique.trained",
  Merge: "browse.technique.merge",
};

function errorKind(
  error: unknown,
): "auth" | "keyRejected" | "rate" | "refused" | "notFound" | "generic" {
  const s = String(error);
  const upper = s.toUpperCase();
  if (upper.includes("CIVITAI_KEY_REJECTED")) return "keyRejected";
  if (upper.includes("CIVITAI_SEARCH_REFUSED")) return "refused";
  if (upper.includes("CIVITAI_RATE_LIMIT") || upper.includes("TOO_MANY_REQUESTS")) {
    return "rate";
  }
  if (
    s.includes("CIVITAI_AUTH") ||
    upper.includes("CIVITAI_NETWORK: HTTP 401") ||
    upper.includes("CIVITAI_NETWORK: HTTP 403")
  ) {
    return "auth";
  }
  if (
    s.includes("CIVITAI_NOT_FOUND") ||
    upper.includes("CIVITAI_NETWORK: HTTP 404")
  ) {
    return "notFound";
  }
  return "generic";
}

/** Two pages can overlap after a cursor jump; keep the first copy. */
function mergeById<T extends { id: number }>(prev: T[], next: T[]): T[] {
  const seen = new Set(prev.map((x) => x.id));
  return [...prev, ...next.filter((x) => !seen.has(x.id))];
}

// ---------------------------------------------------------------- tiles

function TileAddButton({
  state,
  label,
  onAdd,
}: {
  state: BrowseAddState;
  label: string;
  onAdd: () => void;
}) {
  const { t } = useI18n();
  const settled = state === "added" || state === "inShelf";
  const text =
    state === "loading"
      ? t("browse.adding")
      : state === "added"
        ? t("browse.added")
        : state === "inShelf"
          ? t("browse.inShelf")
          : state === "error"
            ? t("browse.addFailed")
            : label;
  return (
    <button
      type="button"
      onClick={onAdd}
      disabled={state === "loading" || settled}
      className="pointer-events-auto flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-white/95 px-3 text-[11.5px] font-semibold text-[#0b0b0d] shadow-[0_6px_22px_-8px_rgb(0_0_0/0.75)] backdrop-blur-md transition-[background-color,transform] duration-200 hover:bg-white active:scale-95 disabled:cursor-default"
    >
      {state === "loading" ? (
        <Loader2 size={13} className="spin" />
      ) : settled ? (
        <Check size={13} strokeWidth={2.9} />
      ) : (
        <Plus size={13} strokeWidth={2.6} />
      )}
      <span className="whitespace-nowrap">{text}</span>
    </button>
  );
}

function ImageTile({
  image,
  index,
  addState,
  myReaction,
  heartDelta,
  reacting,
  onOpen,
  onAdd,
  onReact,
}: {
  image: BrowseImage;
  index: number;
  addState: BrowseAddState;
  myReaction: BuzzReaction | null;
  heartDelta: number;
  reacting: boolean;
  onOpen: () => void;
  onAdd: () => void;
  onReact: (reaction: BuzzReaction) => void;
}) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const isVideo = image.media_type === "video";
  const hasWorkflow = image.has_workflow && image.workflow_node_count > 0;
  const workflow = hasWorkflow ? workflowGeometry(image.workflow_node_count) : null;

  return (
    <motion.div
      initial={reduce ? false : { opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{
        duration: 0.42,
        ease: EASE,
        delay: Math.min(index, 14) * 0.028,
      }}
      className="group relative h-full min-h-0 w-full overflow-hidden rounded-[14px] bg-card"
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={t("browse.openImage")}
        className="absolute inset-0 block cursor-zoom-in overflow-hidden"
      >
        {!failed && (
          <img
            src={isVideo ? image.thumbnail_url || image.url : image.url}
            alt={image.prompt || `Civitai image ${image.id}`}
            draggable={false}
            loading="lazy"
            decoding="async"
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
            className={`h-full w-full object-cover transition-[transform,opacity] duration-700 ease-[cubic-bezier(0.32,0.72,0,1)] group-hover:scale-[1.045] ${
              loaded ? "opacity-100" : "opacity-0"
            }`}
          />
        )}
        {failed && (
          <span className="flex h-full w-full flex-col items-center justify-center gap-2 bg-parchment text-faint">
            <ImageOff size={22} />
            <span className="text-[11px]">{image.username || `#${image.id}`}</span>
          </span>
        )}
        {!loaded && !failed && (
          <span className="browse-skeleton absolute inset-0 block" aria-hidden />
        )}
      </button>

      <div className="browse-scrim pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100 group-focus-within:opacity-100" />

      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-2 p-3 opacity-0 transition-opacity duration-300 group-hover:opacity-100 group-focus-within:opacity-100">
        <div className="flex flex-wrap gap-1.5">
          {workflow && (
            <span
              className="browse-wf"
              role="img"
              aria-label={t("browse.workflowSealHint", {
                n: image.workflow_node_count,
              })}
              title={t("browse.workflowSealHint", {
                n: image.workflow_node_count,
              })}
            >
              <span className="browse-wf__glyph" aria-hidden>
                <svg
                  className="browse-wf__graph"
                  viewBox="0 0 16 16"
                  aria-hidden
                >
                  {workflow.edges.map(([a, b], i) => (
                    <line
                      key={`e${i}`}
                      className="browse-wf__edge"
                      x1={workflow.nodes[a][0]}
                      y1={workflow.nodes[a][1]}
                      x2={workflow.nodes[b][0]}
                      y2={workflow.nodes[b][1]}
                    />
                  ))}
                  {workflow.nodes.map(([x, y], i) => (
                    <circle
                      key={`n${i}`}
                      className="browse-wf__node"
                      cx={x}
                      cy={y}
                      r={i === workflow.nodes.length - 1 ? 2 : 1.65}
                    />
                  ))}
                </svg>
              </span>
              <span className="browse-wf__label">{t("browse.workflowSeal")}</span>
              <span className="browse-wf__count">
                {image.workflow_node_count}
              </span>
            </span>
          )}
          {isVideo && (
            <span className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-black/45 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white/85 backdrop-blur-md">
              <Play size={9.5} strokeWidth={2.6} fill="currentColor" />
              {t("browse.media.video")}
            </span>
          )}
          {image.nsfw && image.nsfw !== "None" && (
            <span className="rounded-full border border-white/15 bg-black/45 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white/80 backdrop-blur-md">
              {image.nsfw}
            </span>
          )}
          {image.base_model && (
            <span className="max-w-[150px] truncate rounded-full border border-white/10 bg-black/35 px-2 py-0.5 text-[10px] font-medium text-white/65 backdrop-blur-md">
              {image.base_model}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onReact("Heart");
          }}
          disabled={reacting}
          aria-pressed={myReaction === "Heart"}
          aria-label={t("account.reaction.heart")}
          title={t("account.reaction.heart")}
          className={`pointer-events-auto inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium tabular-nums backdrop-blur-md transition-[background-color,color,border-color,transform] duration-200 active:scale-95 disabled:opacity-60 ${
            myReaction === "Heart"
              ? "border-white/25 bg-white/20 text-white"
              : "border-white/10 bg-black/35 text-white/70 hover:border-white/20 hover:bg-black/55 hover:text-white"
          }`}
        >
          {reacting ? (
            <Loader2 size={10.5} className="spin" />
          ) : (
            <Heart
              size={10.5}
              strokeWidth={2.4}
              fill={myReaction === "Heart" ? "currentColor" : "none"}
            />
          )}
          {compactCount(Math.max(0, image.stats.hearts + heartDelta))}
        </button>
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex translate-y-2 flex-col gap-2.5 p-3 opacity-0 transition-[opacity,transform] duration-300 ease-[var(--ease-spring)] group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:translate-y-0 group-focus-within:opacity-100">
        <div className="min-w-0">
          {image.prompt && (
            <p className="line-clamp-2 text-[11.5px] leading-snug text-white/80">
              {image.prompt}
            </p>
          )}
          <p className="mt-0.5 truncate text-[10.5px] text-white/50">
            {image.username ? `@${image.username}` : ""}
          </p>
        </div>
        <div className="flex items-end justify-between gap-2">
          <span className="text-[10px] text-white/35">#{image.id}</span>
          <TileAddButton
            state={addState}
            label={t("browse.add")}
            onAdd={onAdd}
          />
        </div>
      </div>
    </motion.div>
  );
}

function ModelTile({
  model,
  index,
  addState,
  onOpen,
  onAdd,
}: {
  model: BrowseModel;
  index: number;
  addState: BrowseAddState;
  onOpen: () => void;
  onAdd: () => void;
}) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  return (
    <motion.div
      initial={reduce ? false : { opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{
        duration: 0.42,
        ease: EASE,
        delay: Math.min(index, 14) * 0.028,
      }}
      className="group relative h-full min-h-0 w-full overflow-hidden rounded-[14px] bg-card"
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={t("browse.openImage")}
        className="absolute inset-0 block cursor-zoom-in overflow-hidden"
      >
        {model.cover_url && !failed ? (
          <img
            src={model.cover_url}
            alt={model.name}
            draggable={false}
            loading="lazy"
            decoding="async"
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
            className={`h-full w-full object-cover transition-[transform,opacity] duration-700 ease-[cubic-bezier(0.32,0.72,0,1)] group-hover:scale-[1.045] ${
              loaded ? "opacity-100" : "opacity-0"
            }`}
          />
        ) : (
          <span className="flex h-full w-full flex-col items-center justify-center gap-2 bg-parchment text-faint">
            <Boxes size={22} />
            <span className="px-4 text-center text-[11px]">{model.name}</span>
          </span>
        )}
        {!loaded && !failed && model.cover_url && (
          <span className="browse-skeleton absolute inset-0 block" aria-hidden />
        )}
      </button>

      <div className="browse-scrim pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100 group-focus-within:opacity-100" />

      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-2 p-3 opacity-0 transition-opacity duration-300 group-hover:opacity-100 group-focus-within:opacity-100">
        <span className="rounded-full border border-white/10 bg-black/35 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white/70 backdrop-blur-md">
          {model.kind}
        </span>
        {model.base_models[0] && (
          <span className="max-w-[150px] truncate rounded-full border border-white/10 bg-black/35 px-2 py-0.5 text-[10px] font-medium text-white/65 backdrop-blur-md">
            {model.base_models[0]}
          </span>
        )}
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex translate-y-2 flex-col gap-2.5 p-3 opacity-0 transition-[opacity,transform] duration-300 ease-[var(--ease-spring)] group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:translate-y-0 group-focus-within:opacity-100">
        <div className="min-w-0">
          <p className="truncate text-[12.5px] font-semibold text-white">
            {model.name}
          </p>
          <p className="mt-0.5 truncate text-[10.5px] text-white/50">
            {model.username ? `@${model.username}` : ""}
            {model.version_name ? ` · ${model.version_name}` : ""}
          </p>
        </div>
        <div className="flex items-end justify-between gap-2">
          <span className="inline-flex items-center gap-1 text-[10px] text-white/40">
            <Layers size={10.5} />
            {model.version_count}
          </span>
          <TileAddButton
            state={addState}
            label={t("browse.addLora")}
            onAdd={onAdd}
          />
        </div>
      </div>
    </motion.div>
  );
}

// ---------------------------------------------------------------- skeleton

const SKELETON_RATIOS = [0.72, 1.28, 0.66, 1.5, 0.98, 0.8, 1.34, 0.7, 1.12, 1.62];

function SkeletonWall() {
  return (
    <div className="columns-2 gap-3 md:columns-3 xl:columns-4 2xl:columns-5">
      {SKELETON_RATIOS.map((ratio, i) => (
        <div
          key={i}
          className="browse-skeleton mb-3 break-inside-avoid rounded-[14px]"
          style={{ aspectRatio: `${ratio}` }}
        />
      ))}
    </div>
  );
}

const WALL_GAP = 12;

interface WallTile {
  key: string;
  target: BrowseTarget;
  index: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

function wallItemKey(target: BrowseTarget): string {
  return `${target.kind}:${target.item.id}`;
}

/** Aspect ratio shared by the tile and the masonry calculator. */
function wallRatio(target: BrowseTarget): number {
  const ratio =
    target.kind === "image"
      ? target.item.width > 0 && target.item.height > 0
        ? target.item.width / target.item.height
        : 0.8
      : (target.item.cover_width || 3) / (target.item.cover_height || 4);
  return Math.max(0.55, Math.min(1.9, ratio || 0.8));
}

/** Absolute masonry: each item keeps its column for life, so appending pages
 *  or removing one saved tile only slides the tiles below it — nothing crosses
 *  columns and no DOM node gets remounted (which would reload its photo). */
function layoutWall(
  targets: BrowseTarget[],
  columns: number,
  width: number,
  columnOf: Map<string, number>,
): { tiles: WallTile[]; height: number } {
  if (columns <= 0 || width <= 0) return { tiles: [], height: 0 };
  const columnWidth = (width - (columns - 1) * WALL_GAP) / columns;
  const heights = new Array<number>(columns).fill(0);
  const tiles: WallTile[] = [];
  const seen = new Set<string>();
  targets.forEach((target, index) => {
    const key = wallItemKey(target);
    seen.add(key);
    let at = columnOf.get(key);
    if (at === undefined || at < 0 || at >= columns) {
      at = 0;
      for (let c = 1; c < columns; c += 1) {
        if (heights[c] < heights[at] - 0.5) at = c;
      }
      columnOf.set(key, at);
    }
    const height = columnWidth / wallRatio(target);
    tiles.push({
      key,
      target,
      index,
      left: at * (columnWidth + WALL_GAP),
      top: heights[at],
      width: columnWidth,
      height,
    });
    heights[at] += height + WALL_GAP;
  });
  for (const key of [...columnOf.keys()]) {
    if (!seen.has(key)) columnOf.delete(key);
  }
  return {
    tiles,
    height: heights.length ? Math.max(0, Math.max(...heights) - WALL_GAP) : 0,
  };
}

/** Tailwind's md/xl/2xl breakpoints, measured on the wall itself so the
 *  scrollbar and page padding can't push it into the wrong column count. */
function useWallColumns() {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [metrics, setMetrics] = useState({ count: 4, width: 0 });
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      const count = width >= 1536 ? 5 : width >= 1280 ? 4 : width >= 768 ? 3 : 2;
      setMetrics((prev) =>
        prev.count === count && prev.width === width
          ? prev
          : { count, width },
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return { setEl, ...metrics };
}

/** One absolutely placed tile. Anime.js owns its box after mount: when the
 *  masonry reflows, the cell tweens from its painted box to the new one while
 *  the photo inside stays mounted and loaded. Interruptions resume from the
 *  painted position instead of snapping; reduced motion sets the box directly. */
function WallCell({
  left,
  top,
  width,
  height,
  reduce,
  exiting = false,
  onExited,
  children,
}: {
  left: number;
  top: number;
  width: number;
  height: number;
  reduce: boolean;
  exiting?: boolean;
  onExited?: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const animRef = useRef<JSAnimation | null>(null);
  const pausedRef = useRef<JSAnimation[]>([]);
  const targetRef = useRef<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const onExitedRef = useRef(onExited);
  onExitedRef.current = onExited;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const prev = targetRef.current;
    targetRef.current = { left, top, width, height };
    if (!prev) {
      utils.set(el, { left, top, width, height });
      return;
    }
    if (
      prev.left === left &&
      prev.top === top &&
      prev.width === width &&
      prev.height === height
    ) {
      return;
    }
    if (animRef.current) {
      animRef.current.pause();
      pausedRef.current.push(animRef.current);
      animRef.current = null;
    }
    if (reduce) {
      for (const anim of pausedRef.current) anim.revert();
      pausedRef.current = [];
      utils.set(el, { left, top, width, height });
      return;
    }
    const cs = getComputedStyle(el);
    const px = (raw: string, fallback: number) => {
      const n = parseFloat(raw);
      return Number.isFinite(n) ? n : fallback;
    };
    animRef.current = animate(el, {
      left: [px(cs.left, prev.left), left],
      top: [px(cs.top, prev.top), top],
      width: [px(cs.width, prev.width), width],
      height: [px(cs.height, prev.height), height],
      duration: 340,
      ease: "out(3)",
    });
  }, [left, top, width, height, reduce]);

  useEffect(() => {
    if (!exiting) return;
    const el = ref.current;
    if (!el) return;
    if (reduce) {
      onExitedRef.current?.();
      return;
    }
    const anim = animate(el, {
      opacity: [1, 0],
      scale: [1, 0.955],
      duration: 230,
      ease: "in(2)",
      onComplete: () => onExitedRef.current?.(),
    });
    return () => {
      anim.revert();
    };
  }, [exiting, reduce]);

  useEffect(
    () => () => {
      animRef.current?.revert();
      animRef.current = null;
      for (const anim of pausedRef.current) anim.revert();
      pausedRef.current = [];
    },
    [],
  );

  return (
    <div
      ref={ref}
      className={`absolute ${exiting ? "pointer-events-none z-10" : ""}`}
    >
      {children}
    </div>
  );
}

/** The toolbar search pill. Shared by both tabs so the Images wall gets the
 *  same site-wide prompt search as Models, and every keystroke keeps the
 *  selected filters in place — the query is one more parameter on the feed,
 *  never a replacement for it. */
function BrowseSearch({
  value,
  onChange,
  placeholder,
  busy,
  className = "",
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  busy?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;

  return (
    <div className={`group relative shrink-0 ${className}`}>
      <span
        className={`pointer-events-none absolute top-1/2 left-3 flex -translate-y-1/2 items-center transition-colors duration-200 ${
          busy ? "text-action" : "text-faint group-focus-within:text-action"
        }`}
        aria-hidden
      >
        {busy ? <Loader2 size={13} className="spin" /> : <Search size={13} />}
      </span>
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.preventDefault();
            e.stopPropagation();
            onChange("");
          }
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        spellCheck={false}
        autoComplete="off"
        className="h-8 w-full rounded-full border border-hairline bg-card/55 pr-8 pl-8 text-[12.5px] text-ink transition-[border-color,box-shadow,background-color] duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] placeholder:text-faint hover:border-line-hover focus:border-line-active focus:bg-card focus:shadow-focus focus:outline-none"
      />
      <AnimatePresence initial={false}>
        {value.length > 0 && (
          <motion.button
            key="clear-search"
            type="button"
            onClick={() => onChange("")}
            aria-label={t("browse.search.clear")}
            title={t("browse.search.clear")}
            initial={reduce ? false : { opacity: 0, scale: 0.72 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.72 }}
            transition={{ duration: reduce ? 0 : 0.16, ease: EASE }}
            className="absolute top-1/2 right-1.5 flex h-5 w-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-faint transition-colors duration-150 hover:bg-parchment hover:text-ink active:scale-95"
          >
            <X size={11.5} strokeWidth={2.7} />
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
}

// ---------------------------------------------------------------- browser

export function CivitaiBrowser({
  initialTag,
  onExit,
  onOpenSettings,
  onOpenKeySettings,
  onAddImage,
  onAddModel,
  onOpenModelInApp,
  downloads,
  autoAddLora,
  downloadSubfolders,
  onChangeDownloadSubfolder,
  hasComfyDir,
  onOpenComfySettings,
}: CivitaiBrowserProps) {
  const { t } = useI18n();
  const { toast } = useToast();
  const reduce = useReducedMotion() ?? false;

  // Read once per mount so every filter starts from the last session's values.
  const [initialFilters] = useState(readBrowseFilters);

  const [tab, setTab] = useState<Tab>(
    initialTag ? "models" : initialFilters.tab,
  );
  const domain = BROWSE_DOMAIN;

  const [imageSort, setImageSort] = useState(initialFilters.images.sort);
  const [imagePeriod, setImagePeriod] = useState(initialFilters.images.period);
  const [imageBase, setImageBase] = useState(initialFilters.images.base);
  const [imageTag, setImageTag] = useState(initialFilters.images.tag);
  const [imageMedia, setImageMedia] = useState(initialFilters.images.media);
  const [imageNsfw, setImageNsfw] = useState(initialFilters.images.nsfw);
  const [imageMetaOnly, setImageMetaOnly] = useState(
    initialFilters.images.metaOnly,
  );
  const [imageHideSaved, setImageHideSaved] = useState(
    initialFilters.images.hideSaved,
  );
  const [imageQuery, setImageQuery] = useState(initialFilters.images.query);
  // Seed the debounced value too, so the first request already carries a
  // restored search instead of flashing the unfiltered wall.
  const [debouncedImageQuery, setDebouncedImageQuery] = useState(
    initialFilters.images.query.trim(),
  );

  const [modelSort, setModelSort] = useState(initialFilters.models.sort);
  const [modelPeriod, setModelPeriod] = useState(initialFilters.models.period);
  const [modelBase, setModelBase] = useState(initialFilters.models.base);
  const [modelType, setModelType] = useState(initialFilters.models.type);
  const [modelTag, setModelTag] = useState(
    initialTag ?? initialFilters.models.tag,
  );
  const [modelTechnique, setModelTechnique] = useState(
    initialFilters.models.technique,
  );
  const [modelGeneration, setModelGeneration] = useState(
    initialFilters.models.generation,
  );
  const [modelPlatform, setModelPlatform] = useState(
    initialFilters.models.platform,
  );
  const [modelEarly, setModelEarly] = useState(initialFilters.models.early);
  const [modelNsfw, setModelNsfw] = useState(initialFilters.models.nsfw);
  const [modelQuery, setModelQuery] = useState(initialFilters.models.query);
  // Seed the debounced value too, so the first request already uses the
  // restored search instead of briefly showing an unfiltered wall.
  const [debouncedQuery, setDebouncedQuery] = useState(
    initialFilters.models.query.trim(),
  );

  const [enums, setEnums] = useState<BrowseEnums | null>(null);
  const [images, setImages] = useState<BrowseImage[]>([]);
  const [models, setModels] = useState<BrowseModel[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [moreError, setMoreError] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<number | null>(null);
  // An image opened from a model's gallery is stacked above the model card so
  // closing it returns to the model exactly where the user left off.
  const [openedImage, setOpenedImage] = useState<BrowseImage | null>(null);
  const [addStates, setAddStates] = useState<Record<string, BrowseAddState>>({});
  // Images saved during this visit, so "Hide already saved" drops their tile
  // from the wall immediately without waiting for a feed refetch.
  const [recentlySaved, setRecentlySaved] = useState<Set<number>>(
    () => new Set(),
  );
  // A saved tile stays mounted while its cell fades out, then leaves the DOM.
  const [leaving, setLeaving] = useState<WallTile[]>([]);
  const [filtersOpen, setFiltersOpen] = useState(false);

  // A tag handed over from a model card stacked over Explore re-filters the
  // room that is already mounted instead of waiting for the next visit.
  useEffect(() => {
    if (!initialTag) return;
    setTab("models");
    setModelTag(initialTag);
  }, [initialTag]);

  // Account + reactions. The reaction map is keyed by `image:<id>` / `post:<id>`
  // so the card wall and the detail panel always agree on what is pressed.
  const [account, setAccount] = useState<AccountSnapshot | null>(null);
  const [accountLoading, setAccountLoading] = useState(true);
  const [accountOpen, setAccountOpen] = useState(false);
  const { reactions, reactionBusy, heartDeltas, react } =
    useCivitaiReactions(domain);

  const seq = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Explore shares the smooth-scroll toggle with the shelves.
  useSmoothScroll(scrollRef);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const wall = useWallColumns();
  const columnOfRef = useRef<{
    columns: number;
    map: Map<string, number>;
  }>({ columns: 0, map: new Map() });
  const wallLayoutRef = useRef<{ tiles: WallTile[]; height: number }>({
    tiles: [],
    height: 0,
  });

  // ------------------------------------------------------------ account

  const refreshAccount = useCallback(async () => {
    setAccountLoading(true);
    try {
      setAccount(await accountApi.snapshot(domain));
    } catch (e) {
      setAccount({
        has_token: true,
        profile: null,
        buzz: null,
        profile_error: String(e),
        buzz_error: null,
        daily_claimed_today: false,
        buzz_today: { blue: 0, green: 0, yellow: 0 },
        local_avatar: "",
      });
    } finally {
      setAccountLoading(false);
    }
  }, [domain]);

  /** The avatar dialog hands back a fresh path, so the header updates at once
   *  instead of waiting for another network round-trip. */
  const setLocalAvatar = useCallback((path: string) => {
    setAccount((prev) => (prev ? { ...prev, local_avatar: path } : prev));
  }, []);

  useEffect(() => {
    void refreshAccount();
  }, [refreshAccount]);

  // Save after every change, so leaving Explore — or quitting the app while
  // it is open — cannot drop the last adjustment.
  useEffect(() => {
    writeBrowseFilters({
      tab,
      images: {
        sort: imageSort,
        period: imagePeriod,
        base: imageBase,
        tag: imageTag,
        media: imageMedia,
        nsfw: imageNsfw,
        metaOnly: imageMetaOnly,
        hideSaved: imageHideSaved,
        query: imageQuery,
      },
      models: {
        sort: modelSort,
        period: modelPeriod,
        base: modelBase,
        type: modelType,
        tag: modelTag,
        technique: modelTechnique,
        generation: modelGeneration,
        platform: modelPlatform,
        early: modelEarly,
        nsfw: modelNsfw,
        query: modelQuery,
      },
    });
  }, [
    tab,
    imageSort,
    imagePeriod,
    imageBase,
    imageTag,
    imageMedia,
    imageNsfw,
    imageMetaOnly,
    imageHideSaved,
    imageQuery,
    modelSort,
    modelPeriod,
    modelBase,
    modelType,
    modelTag,
    modelTechnique,
    modelGeneration,
    modelPlatform,
    modelEarly,
    modelNsfw,
    modelQuery,
  ]);

  // ------------------------------------------------------------ enums

  useEffect(() => {
    let alive = true;
    browseApi
      .enums(domain)
      .then((e) => {
        if (alive) setEnums(e);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [domain]);

  // ------------------------------------------------------------ fetching

  const fetchImages = useCallback(
    (at: string | null) =>
      browseApi.images({
        cursor: at,
        limit: 36,
        sort: imageSort,
        period: imagePeriod,
        nsfw: imageNsfw,
        base_model: imageBase || null,
        tag: imageTag || null,
        media_type: imageMedia || null,
        query: debouncedImageQuery.trim() || null,
        meta_only: imageMetaOnly || null,
        hide_saved: imageHideSaved || null,
        domain,
      }),
    [
      imageSort,
      imagePeriod,
      imageNsfw,
      imageBase,
      imageTag,
      imageMedia,
      debouncedImageQuery,
      imageMetaOnly,
      imageHideSaved,
      domain,
    ],
  );

  const fetchModels = useCallback(
    (at: string | null) =>
      browseApi.models({
        cursor: at,
        limit: 24,
        sort: modelSort,
        period: modelPeriod,
        nsfw: modelNsfw,
        base_model: modelBase || null,
        model_type: modelType || null,
        query: debouncedQuery.trim() || null,
        tag: modelTag || null,
        checkpoint_type: modelTechnique || null,
        supports_generation: modelGeneration || null,
        from_platform: modelPlatform || null,
        early_access: modelEarly || null,
        domain,
      }),
    [
      modelSort,
      modelPeriod,
      modelNsfw,
      modelBase,
      modelType,
      modelTag,
      modelTechnique,
      modelGeneration,
      modelPlatform,
      modelEarly,
      debouncedQuery,
      domain,
    ],
  );

  const loadFirst = useCallback(
    async (clear: boolean) => {
      const id = ++seq.current;
      setLoading(true);
      setError(null);
      setMore(false);
      setMoreError(false);
      setCursor(null);
      setSelectedId(null);
      setOpenedImage(null);
      if (clear) {
        setImages([]);
        setModels([]);
        setRecentlySaved(new Set<number>());
        setLeaving([]);
      }
      try {
        if (tab === "images") {
          const page = await fetchImages(null);
          if (id !== seq.current) return;
          setImages(page.items);
          setCursor(page.next_cursor);
        } else {
          const page = await fetchModels(null);
          if (id !== seq.current) return;
          setModels(page.items);
          setCursor(page.next_cursor);
        }
      } catch (e) {
        if (id === seq.current) setError(errorKind(e));
      } finally {
        if (id === seq.current) setLoading(false);
      }
    },
    [tab, fetchImages, fetchModels],
  );

  useEffect(() => {
    void loadFirst(true);
  }, [loadFirst]);

  const loadMore = useCallback(async () => {
    if (loading || more || !cursor) return;
    const id = ++seq.current;
    setMore(true);
    setMoreError(false);
    try {
      if (tab === "images") {
        const page = await fetchImages(cursor);
        if (id !== seq.current) return;
        setImages((prev) => mergeById(prev, page.items));
        setCursor(page.next_cursor);
      } else {
        const page = await fetchModels(cursor);
        if (id !== seq.current) return;
        setModels((prev) => mergeById(prev, page.items));
        setCursor(page.next_cursor);
      }
    } catch {
      if (id === seq.current) setMoreError(true);
    } finally {
      if (id === seq.current) setMore(false);
    }
  }, [loading, more, cursor, tab, fetchImages, fetchModels]);

  // The sentinel sits under the wall; the observer is rebuilt whenever a page
  // lands, so a short first page still fills the viewport.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || loading) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void loadMore();
      },
      { root: scrollRef.current, rootMargin: "1400px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [loadMore, loading, images.length, models.length]);

  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedQuery(modelQuery.trim()), 380);
    return () => window.clearTimeout(id);
  }, [modelQuery]);

  useEffect(() => {
    const id = window.setTimeout(
      () => setDebouncedImageQuery(imageQuery.trim()),
      380,
    );
    return () => window.clearTimeout(id);
  }, [imageQuery]);

  // A fresh query is a new feed: bring the wall back to the first row, the
  // same way clicking a tag does. Successive keystrokes land in one jump.
  const lastImageQuery = useRef(initialFilters.images.query);
  useEffect(() => {
    if (lastImageQuery.current === debouncedImageQuery) return;
    lastImageQuery.current = debouncedImageQuery;
    if (tab === "images") {
      scrollToTop(scrollRef.current, !reduce);
    }
  }, [debouncedImageQuery, tab, reduce]);

  // ------------------------------------------------------------ add flow

  const setAdd = (kind: Tab, id: number, state: BrowseAddState) => {
    setAddStates((prev) => ({ ...prev, [`${kind}:${id}`]: state }));
  };

  const finishLeaving = useCallback((key: string) => {
    setLeaving((prev) => prev.filter((tile) => tile.key !== key));
  }, []);

  const add = async (
    kind: Tab,
    id: number,
    run: () => Promise<BrowseImportOutcome>,
  ) => {
    const key = `${kind}:${id}`;
    const current = addStates[key] ?? "idle";
    if (current === "loading" || current === "added" || current === "inShelf") {
      return;
    }
    setAdd(kind, id, "loading");
    let outcome: BrowseImportOutcome = "error";
    try {
      outcome = await run();
    } catch {
      outcome = "error";
    }
    const next: BrowseAddState =
      outcome === "added"
        ? "added"
        : outcome === "duplicate"
          ? "inShelf"
          : "idle";
    setAdd(kind, id, next);
    if (kind === "images" && (outcome === "added" || outcome === "duplicate")) {
      if (imageHideSaved && !reduce) {
        const tile = wallLayoutRef.current.tiles.find(
          (item) => item.key === `image:${id}`,
        );
        if (tile) {
          setLeaving((prev) =>
            prev.some((item) => item.key === tile.key)
              ? prev
              : [...prev, tile],
          );
        }
      }
      setRecentlySaved((prev) => {
        if (prev.has(id)) return prev;
        const updated = new Set(prev);
        updated.add(id);
        return updated;
      });
    }
    if (outcome === "added") {
      toast(kind === "images" ? t("browse.toast.added") : t("browse.toast.addedLora"));
    } else if (outcome === "duplicate") {
      toast(
        kind === "images"
          ? t("browse.toast.duplicate")
          : t("browse.toast.duplicateLora"),
        "info",
      );
    } else if (outcome === "noprompt") {
      toast(t("browse.toast.noprompt"), "info");
    } else {
      toast(
        kind === "images"
          ? t("browse.toast.error")
          : t("browse.toast.errorLora"),
        "error",
      );
    }
  };

  // ------------------------------------------------------------ downloads

  const startDownload = useCallback(
    async (input: DownloadRequest) => {
      try {
        await downloads.start(input);
      } catch (e) {
        const code = String(e);
        toast(t(downloadErrorKey(code)), "error");
        if (code.includes("COMFYUI_DIR_MISSING")) onOpenComfySettings();
        else if (code.includes("CIVITAI_KEY_REQUIRED")) onOpenKeySettings();
      }
    },
    [downloads, onOpenComfySettings, onOpenKeySettings, t, toast],
  );
  const pauseDownload = useCallback(
    (id: string) => {
      void downloads.pause(id).catch(() => toast(t("toast.error"), "error"));
    },
    [downloads, t, toast],
  );
  const resumeDownload = useCallback(
    (id: string) => {
      void downloads.resume(id).catch(() => toast(t("toast.error"), "error"));
    },
    [downloads, t, toast],
  );
  const cancelDownload = useCallback(
    (id: string) => {
      void downloads.cancel(id).catch(() => undefined);
    },
    [downloads],
  );
  const clearDownload = useCallback(
    (id: string) => {
      void downloads.clear(id).catch(() => undefined);
    },
    [downloads],
  );
  const revealDownload = useCallback((path: string) => {
    void api.revealFile(path).catch(() => undefined);
  }, []);
  const downloadDetailProps = useMemo(
    () => ({
      tasks: downloads.tasks,
      onDownload: startDownload,
      onPauseDownload: pauseDownload,
      onResumeDownload: resumeDownload,
      onCancelDownload: cancelDownload,
      onClearDownload: clearDownload,
      onRevealDownload: revealDownload,
      autoAddLora,
      downloadSubfolders,
      onChangeDownloadSubfolder,
      onOpenComfySettings,
    }),
    [
      downloads.tasks,
      startDownload,
      pauseDownload,
      resumeDownload,
      cancelDownload,
      clearDownload,
      revealDownload,
      autoAddLora,
      downloadSubfolders,
      onChangeDownloadSubfolder,
      onOpenComfySettings,
    ],
  );

  // ------------------------------------------------------------ selection

  const list: (BrowseImage | BrowseModel)[] = tab === "images" ? images : models;
  const selectedIndex = selectedId
    ? list.findIndex((item) => item.id === selectedId)
    : -1;
  const selected: BrowseTarget | null =
    selectedIndex >= 0
      ? tab === "images"
        ? { kind: "image", item: images[selectedIndex] }
        : { kind: "model", item: models[selectedIndex] }
      : null;

  const nav = useCallback(
    (dir: 1 | -1) => {
      const next = selectedIndex + dir;
      if (next >= 0 && next < list.length) setSelectedId(list[next].id);
    },
    [selectedIndex, list],
  );

  useEffect(() => {
    if (selectedIndex < 0 && !openedImage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (openedImage) setOpenedImage(null);
        else setSelectedId(null);
      } else if (
        tab === "images" &&
        !openedImage &&
        (e.key === "ArrowLeft" || e.key === "ArrowRight")
      ) {
        e.preventDefault();
        nav(e.key === "ArrowLeft" ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedIndex, tab, nav, openedImage]);

  // Esc leaves the room when no detail panel is open. Open filter menus stop
  // the event in the capture phase, so they close first. Because the room's
  // listener was registered before the menu opened, it has to stand down
  // while any popover reports itself expanded — and likewise while a modal
  // dialog is open over the room (Settings, the account dialog, the filter
  // sheet): that dialog's own Esc handler closes it, and the room stays put
  // instead of treating the same keypress as "leave".
  useEffect(() => {
    if (selectedIndex >= 0 || openedImage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // A search box with text keeps Esc for itself: the field clears the
      // query first, and only an empty field lets the press leave the room.
      const target = e.target as HTMLElement | null;
      if (target) {
        const text =
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement
            ? target.value
            : target.isContentEditable
              ? target.textContent ?? ""
              : "";
        if (text !== "") return;
      }
      if (
        document.querySelector(
          '[aria-haspopup="menu"][aria-expanded="true"], [aria-expanded="true"][aria-controls], [role="dialog"][aria-modal="true"], [data-save-path-picker]',
        )
      ) {
        return;
      }
      e.preventDefault();
      onExit();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [selectedIndex, openedImage, onExit]);

  // ------------------------------------------------------------ filters

  const imageDirty =
    imageSort !== IMAGE_DEFAULTS.sort ||
    imagePeriod !== IMAGE_DEFAULTS.period ||
    imageBase !== IMAGE_DEFAULTS.base ||
    imageTag !== IMAGE_DEFAULTS.tag ||
    imageMedia !== IMAGE_DEFAULTS.media ||
    imageNsfw !== IMAGE_DEFAULTS.nsfw ||
    imageMetaOnly !== IMAGE_DEFAULTS.metaOnly ||
    imageHideSaved !== IMAGE_DEFAULTS.hideSaved ||
    imageQuery.trim() !== "";
  const modelDirty =
    modelSort !== MODEL_DEFAULTS.sort ||
    modelPeriod !== MODEL_DEFAULTS.period ||
    modelBase !== MODEL_DEFAULTS.base ||
    modelType !== MODEL_DEFAULTS.type ||
    modelTag !== MODEL_DEFAULTS.tag ||
    modelTechnique !== MODEL_DEFAULTS.technique ||
    modelGeneration !== MODEL_DEFAULTS.generation ||
    modelPlatform !== MODEL_DEFAULTS.platform ||
    modelEarly !== MODEL_DEFAULTS.early ||
    modelNsfw !== MODEL_DEFAULTS.nsfw ||
    modelQuery.trim() !== "";

  const resetFilters = () => {
    if (tab === "images") {
      setImageSort(IMAGE_DEFAULTS.sort);
      setImagePeriod(IMAGE_DEFAULTS.period);
      setImageBase(IMAGE_DEFAULTS.base);
      setImageTag(IMAGE_DEFAULTS.tag);
      setImageMedia(IMAGE_DEFAULTS.media);
      setImageNsfw(IMAGE_DEFAULTS.nsfw);
      setImageMetaOnly(IMAGE_DEFAULTS.metaOnly);
      setImageHideSaved(IMAGE_DEFAULTS.hideSaved);
      setImageQuery(IMAGE_DEFAULTS.query);
    } else {
      setModelSort(MODEL_DEFAULTS.sort);
      setModelPeriod(MODEL_DEFAULTS.period);
      setModelBase(MODEL_DEFAULTS.base);
      setModelType(MODEL_DEFAULTS.type);
      setModelTag(MODEL_DEFAULTS.tag);
      setModelTechnique(MODEL_DEFAULTS.technique);
      setModelGeneration(MODEL_DEFAULTS.generation);
      setModelPlatform(MODEL_DEFAULTS.platform);
      setModelEarly(MODEL_DEFAULTS.early);
      setModelNsfw(MODEL_DEFAULTS.nsfw);
      setModelQuery("");
    }
  };

  // A tag clicked inside the detail card becomes the feed's tag search:
  // close the card, refill the wall from the top with that tag.
  const searchByTag = (tag: string) => {
    if (tab === "images") setImageTag(tag);
    else setModelTag(tag);
    setOpenedImage(null);
    setSelectedId(null);
    scrollToTop(scrollRef.current);
  };

  const label = (value: string, keys: Record<string, DictKey>) =>
    keys[value] ? t(keys[value]) : value;

  const imageSortOptions: BrowseOption[] = (enums?.image_sorts ?? IMAGE_SORTS).map(
    (v) => ({ value: v, label: label(v, IMAGE_SORT_KEYS) }),
  );
  const modelSortOptions: BrowseOption[] = (enums?.model_sorts ?? MODEL_SORTS).map(
    (v) => ({ value: v, label: label(v, MODEL_SORT_KEYS) }),
  );
  const periodOptions: BrowseOption[] = (enums?.periods ?? PERIODS).map((v) => ({
    value: v,
    label: label(v, PERIOD_KEYS),
  }));
  const nsfwOptions: BrowseOption[] = (enums?.nsfw_levels ?? NSFW_LEVELS).map(
    (v) => ({ value: v, label: label(v, NSFW_KEYS) }),
  );
  // The models endpoint only understands a boolean: Safe or Everything.
  const tabNsfwOptions =
    tab === "images"
      ? nsfwOptions
      : nsfwOptions.filter((o) => o.value === "None" || o.value === "X");
  const baseOptions: BrowseOption[] = [
    { value: "", label: t("browse.filter.any") },
    ...(enums?.base_models ?? []).map((v) => ({ value: v, label: v })),
  ];
  const typeOptions: BrowseOption[] = [
    { value: "", label: t("browse.filter.any") },
    ...(enums?.model_types ?? FALLBACK_TYPES).map((v) => ({ value: v, label: v })),
  ];
  const techniqueOptions: BrowseOption[] = [
    { value: "", label: t("browse.filter.any") },
    ...(enums?.checkpoint_types ?? ["Trained", "Merge"]).map((v) => ({
      value: v,
      label: TECHNIQUE_KEYS[v] ? t(TECHNIQUE_KEYS[v]) : v,
    })),
  ];

  const visibleImages = useMemo(
    () =>
      imageHideSaved
        ? images.filter((item) => !recentlySaved.has(item.id))
        : images,
    [images, imageHideSaved, recentlySaved],
  );
  const count = tab === "images" ? visibleImages.length : models.length;
  const countLabel =
    tab === "images"
      ? t("browse.count.images", { n: `${count}${cursor ? "+" : ""}` })
      : t("browse.count.models", { n: `${count}${cursor ? "+" : ""}` });
  const activeQuery =
    (tab === "images" ? debouncedImageQuery : debouncedQuery).trim();

  const filterValues: BrowseFilterValues =
    tab === "images"
      ? {
          sort: imageSort,
          period: imagePeriod,
          base: imageBase,
          tag: imageTag,
          nsfw: imageNsfw,
          media: imageMedia,
          type: "",
          technique: "",
          generation: false,
          platform: false,
          early: false,
          metaOnly: imageMetaOnly,
          hideSaved: imageHideSaved,
        }
      : {
          sort: modelSort,
          period: modelPeriod,
          base: modelBase,
          tag: modelTag,
          nsfw: modelNsfw,
          media: "",
          type: modelType,
          technique: modelTechnique,
          generation: modelGeneration,
          platform: modelPlatform,
          early: modelEarly,
          metaOnly: false,
          hideSaved: false,
        };

  const filterOptions: BrowseFilterOptions = {
    sort: tab === "images" ? imageSortOptions : modelSortOptions,
    period: periodOptions,
    base: baseOptions,
    nsfw: tabNsfwOptions,
    type: tab === "images" ? [] : typeOptions,
    technique: tab === "images" ? [] : techniqueOptions,
  };

  const setFilterValue = (key: BrowseFilterKey, value: string | boolean) => {
    const text = String(value);
    if (tab === "images") {
      switch (key) {
        case "sort":
          setImageSort(text);
          break;
        case "period":
          setImagePeriod(text);
          break;
        case "base":
          setImageBase(text);
          break;
        case "tag":
          setImageTag(text);
          break;
        case "nsfw":
          setImageNsfw(text);
          break;
        case "media":
          setImageMedia(text);
          break;
        case "metaOnly":
          setImageMetaOnly(Boolean(value));
          break;
        case "hideSaved":
          setImageHideSaved(Boolean(value));
          break;
        default:
          break;
      }
      return;
    }
    switch (key) {
      case "sort":
        setModelSort(text);
        break;
      case "period":
        setModelPeriod(text);
        break;
      case "base":
        setModelBase(text);
        break;
      case "tag":
        setModelTag(text);
        break;
      case "nsfw":
        setModelNsfw(text);
        break;
      case "type":
        setModelType(text);
        break;
      case "technique":
        setModelTechnique(text);
        break;
      case "generation":
        setModelGeneration(Boolean(value));
        break;
      case "platform":
        setModelPlatform(Boolean(value));
        break;
      case "early":
        setModelEarly(Boolean(value));
        break;
      default:
        break;
    }
  };

  const activeFilterCount =
    tab === "images"
      ? [
          imageSort !== IMAGE_DEFAULTS.sort,
          imagePeriod !== IMAGE_DEFAULTS.period,
          imageBase !== "",
          imageTag !== "",
          imageNsfw !== IMAGE_DEFAULTS.nsfw,
          imageMedia !== "",
          imageMetaOnly,
          imageHideSaved,
          imageQuery.trim() !== "",
        ].filter(Boolean).length
      : [
          modelSort !== MODEL_DEFAULTS.sort,
          modelPeriod !== MODEL_DEFAULTS.period,
          modelBase !== "",
          modelTag !== "",
          modelType !== "",
          modelTechnique !== "",
          modelNsfw !== MODEL_DEFAULTS.nsfw,
          modelGeneration,
          modelPlatform,
          modelEarly,
          modelQuery.trim() !== "",
        ].filter(Boolean).length;

  const targets = useMemo<BrowseTarget[]>(
    () =>
      tab === "images"
        ? visibleImages.map((item) => ({ kind: "image" as const, item }))
        : models.map((item) => ({ kind: "model" as const, item })),
    [tab, visibleImages, models],
  );

  const wallLayout = useMemo(() => {
    const store = columnOfRef.current;
    if (store.columns !== wall.count) {
      store.columns = wall.count;
      store.map = new Map();
    }
    return layoutWall(targets, wall.count, wall.width, store.map);
  }, [targets, wall.count, wall.width]);
  useLayoutEffect(() => {
    wallLayoutRef.current = wallLayout;
  }, [wallLayout]);

  const errorText =
    error === "auth"
      ? t("browse.error.auth")
      : error === "keyRejected"
        ? t("browse.error.keyRejected")
        : error === "refused"
          ? t("browse.error.refused")
          : error === "rate"
          ? t("browse.error.rate")
          : error === "notFound"
            ? t("browse.error.notFound")
            : t("browse.error.hint");

  const addStateOf = (kind: Tab, id: number): BrowseAddState =>
    addStates[`${kind}:${id}`] ?? "idle";

  const targetAddState = selected
    ? addStateOf(
        selected.kind === "image" ? "images" : "models",
        selected.item.id,
      )
    : "idle";

  const renderWallTile = (tile: WallTile) => {
    const target = tile.target;
    return target.kind === "image" ? (
      <ImageTile
        image={target.item}
        index={tile.index}
        addState={addStateOf("images", target.item.id)}
        myReaction={reactions[`image:${target.item.id}`] ?? null}
        heartDelta={heartDeltas[`image:${target.item.id}`] ?? 0}
        reacting={Boolean(reactionBusy[`image:${target.item.id}`])}
        onOpen={() => setSelectedId(target.item.id)}
        onAdd={() =>
          void add("images", target.item.id, () =>
            onAddImage(target.item.id, domain),
          )
        }
        onReact={(reaction) =>
          void react("image", target.item.id, reaction)
        }
      />
    ) : (
      <ModelTile
        model={target.item}
        index={tile.index}
        addState={addStateOf("models", target.item.id)}
        onOpen={() => setSelectedId(target.item.id)}
        onAdd={() =>
          void add("models", target.item.id, () =>
            onAddModel(target.item.id, target.item.version_id, domain),
          )
        }
      />
    );
  };

  // ------------------------------------------------------------ render

  return (
    <div className="browse-shell fixed inset-0 z-[90] flex flex-col bg-canvas text-ink">
      <header className="relative z-40 shrink-0 border-b border-hairline bg-canvas/85 backdrop-blur-2xl">
        <div className="flex h-14 items-center gap-2.5 px-4">
          <button
            type="button"
            onClick={onExit}
            title={t("browse.back")}
            className="press flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-card/55 pr-3 pl-2.5 text-[12.5px] font-medium text-body transition-colors hover:border-line-hover hover:text-ink"
          >
            <ArrowLeft size={14} />
            <span className="hidden md:inline">{t("browse.back")}</span>
          </button>

          <span className="h-4 w-px shrink-0 bg-hairline" aria-hidden />

          <div className="flex min-w-0 shrink-0 items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-action/12 text-action">
              <Compass size={15} strokeWidth={2.2} />
            </span>
            <span className="wordmark text-[15px] leading-none text-ink">
              {t("browse.brand")}
            </span>
            <span className="hidden text-[12.5px] font-medium text-faint sm:inline">
              Civitai
            </span>
          </div>

          <div className="flex-1" />

          <div
            role="tablist"
            aria-label="Civitai"
            className="relative flex shrink-0 items-center rounded-full border border-hairline bg-card/55 p-1"
          >
            {(["images", "models"] as const).map((value) => {
              const active = tab === value;
              return (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(value)}
                  className="relative flex h-7 cursor-pointer items-center rounded-full px-3 text-[12px] font-semibold"
                >
                  {active && (
                    <motion.span
                      layoutId="browse-tab"
                      className="absolute inset-0 rounded-full bg-white"
                      transition={
                        reduce
                          ? { duration: 0 }
                          : { type: "spring", stiffness: 520, damping: 38, mass: 0.9 }
                      }
                    />
                  )}
                  <span
                    className={`relative z-10 flex items-center gap-1.5 transition-colors duration-200 ${
                      active ? "text-[#05111c]" : "text-muted hover:text-ink"
                    }`}
                  >
                    {value === "images" ? (
                      <Images size={13} />
                    ) : (
                      <Boxes size={13} />
                    )}
                    <span className="hidden sm:inline">
                      {t(
                        value === "images"
                          ? "browse.tab.images"
                          : "browse.tab.models",
                      )}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          <CivitaiDownloads
            downloads={downloads}
            hasModelsDir={hasComfyDir}
            onOpenSettings={onOpenComfySettings}
            reduce={reduce}
          />

          <CivitaiAccountButton
            snapshot={account}
            loading={accountLoading}
            onClick={() => {
              setAccountOpen(true);
              void refreshAccount();
            }}
          />

          <button
            type="button"
            onClick={onOpenSettings}
            aria-label={t("browse.settings")}
            title={t("browse.settings")}
            className="press flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-hairline bg-card/55 text-muted transition-colors hover:border-line-hover hover:text-ink"
          >
            <Settings2 size={15} />
          </button>
        </div>

        <div className="flex h-12 items-center gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <BrowseSearch
            value={tab === "images" ? imageQuery : modelQuery}
            onChange={tab === "images" ? setImageQuery : setModelQuery}
            placeholder={
              tab === "images"
                ? t("browse.filter.searchImages")
                : t("browse.filter.searchModels")
            }
            busy={
              loading &&
              (tab === "images"
                ? imageQuery.trim() !== ""
                : modelQuery.trim() !== "")
            }
            className="w-[180px] sm:w-[230px]"
          />

          <button
            type="button"
            onClick={() => setFiltersOpen(true)}
            aria-haspopup="dialog"
            aria-expanded={filtersOpen}
            className={`press-bg flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-full border pr-2.5 pl-3 text-[12.5px] font-medium outline-none transition-colors duration-200 focus-visible:border-line-active focus-visible:shadow-focus ${
              activeFilterCount > 0
                ? "border-line-active bg-parchment text-ink"
                : "border-hairline bg-card/55 text-body hover:border-line-hover hover:text-ink"
            }`}
          >
            <SlidersHorizontal
              size={13.5}
              strokeWidth={2}
              className={activeFilterCount > 0 ? "shrink-0 text-action" : "shrink-0 text-faint"}
              aria-hidden
            />
            <span>{t("browse.filters")}</span>
            {activeFilterCount > 0 && (
              <span className="flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-action/15 px-1 text-[10.5px] font-semibold tabular-nums text-action">
                {activeFilterCount}
              </span>
            )}
            <ChevronDown
              size={12}
              aria-hidden
              className="shrink-0 text-faint transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]"
            />
          </button>

          {(tab === "images" ? imageDirty : modelDirty) && (
            <button
              type="button"
              onClick={resetFilters}
              className="press flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium text-muted transition-colors hover:text-ink"
            >
              <RefreshCw size={12.5} />
              {t("browse.filter.reset")}
            </button>
          )}

          <span className="ml-auto hidden shrink-0 pl-3 text-[11.5px] tabular-nums text-faint md:block">
            {countLabel}
          </span>
        </div>
      </header>

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          id="explore-scroll"
          className={`scroll-hidden scroll-rail-host relative h-full overscroll-contain ${
            selected ? "overflow-hidden" : "overflow-y-auto"
          }`}
        >
        <div className="px-4 pt-4 pb-16">
          {error ? (
            <div className="flex min-h-[52vh] flex-col items-center justify-center gap-3 text-center">
              <span className="flex h-12 w-12 items-center justify-center rounded-full border border-hairline bg-card text-faint">
                <CloudOff size={20} />
              </span>
              <p className="t-title text-ink">{t("browse.error.title")}</p>
              <p className="max-w-[380px] text-[12.5px] leading-relaxed text-muted">
                {errorText}
              </p>
              <button
                type="button"
                onClick={() => {
                  scrollToTop(scrollRef.current);
                  void loadFirst(false);
                }}
                className="press mt-1 flex h-9 cursor-pointer items-center gap-2 rounded-full bg-white px-4 text-[12.5px] font-semibold text-[#0b0b0d] transition-colors hover:bg-white/90"
              >
                <RefreshCw size={13} />
                {t("action.retry")}
              </button>
            </div>
          ) : loading && count === 0 ? (
            <SkeletonWall />
          ) : count === 0 && leaving.length === 0 ? (
            <div className="flex min-h-[52vh] flex-col items-center justify-center gap-2.5 text-center">
              <span className="flex h-12 w-12 items-center justify-center rounded-full border border-hairline bg-card text-faint">
                {tab === "images" ? <Images size={20} /> : <Boxes size={20} />}
              </span>
              <p className="text-[14px] font-semibold text-ink">
                {activeQuery
                  ? t(
                      tab === "images"
                        ? "browse.empty.searchImages"
                        : "browse.empty.searchModels",
                      { q: activeQuery },
                    )
                  : t("browse.empty")}
              </p>
              <p className="max-w-[340px] text-[12.5px] text-muted">
                {activeQuery
                  ? t("browse.empty.searchHint")
                  : tab === "images" && imageHideSaved
                    ? t("browse.empty.hideSaved")
                    : t("browse.empty.hint")}
              </p>
              <button
                type="button"
                onClick={resetFilters}
                className="press mt-1 flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-hairline px-3 text-[12px] font-medium text-body transition-colors hover:border-line-hover hover:text-ink"
              >
                <RefreshCw size={12.5} />
                {t("browse.filter.reset")}
              </button>
            </div>
          ) : (
            <>
              <div
                ref={wall.setEl}
                className="relative"
                style={{
                  height: Math.max(
                    wallLayout.height,
                    ...leaving.map((tile) => tile.top + tile.height),
                  ),
                }}
              >
                {[
                  ...wallLayout.tiles.map((tile) => ({
                    tile,
                    exiting: false,
                  })),
                  ...leaving.map((tile) => ({ tile, exiting: true })),
                ].map(({ tile, exiting }) => (
                  <WallCell
                    key={tile.key}
                    left={tile.left}
                    top={tile.top}
                    width={tile.width}
                    height={tile.height}
                    reduce={reduce}
                    exiting={exiting}
                    onExited={
                      exiting ? () => finishLeaving(tile.key) : undefined
                    }
                  >
                    {renderWallTile(tile)}
                  </WallCell>
                ))}
              </div>

              <div ref={sentinelRef} className="h-8" aria-hidden />

              {more && (
                <div className="flex items-center justify-center gap-2 py-4 text-[12px] text-faint">
                  <Loader2 size={14} className="spin" />
                  {t("browse.loadingMore")}
                </div>
              )}
              {moreError && (
                <div className="flex justify-center pb-4">
                  <button
                    type="button"
                    onClick={() => void loadMore()}
                    className="press flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-hairline px-3 text-[12px] font-medium text-body transition-colors hover:border-line-hover hover:text-ink"
                  >
                    <RefreshCw size={12.5} />
                    {t("action.retry")}
                  </button>
                </div>
              )}
              {!cursor && !more && count > 0 && (
                <p className="pt-2 text-center text-[11px] text-faint">
                  {t("browse.end")}
                </p>
              )}
            </>
          )}
        </div>

        <AnimatePresence>
          {selected && (
            <CivitaiDetail
              key="detail"
              target={selected}
              domain={domain}
              addState={targetAddState}
              maxNsfw={nsfwLimitOf(tab === "images" ? imageNsfw : modelNsfw)}
              reactions={reactions}
              reactionBusy={reactionBusy}
              heartDeltas={heartDeltas}
              onReactImage={(imageId, reaction) =>
                void react("image", imageId, reaction)
              }
              onAdd={(versionId) => {
                if (selected.kind === "image") {
                  void add("images", selected.item.id, () =>
                    onAddImage(selected.item.id, domain),
                  );
                } else {
                  void add("models", selected.item.id, () =>
                    onAddModel(
                      selected.item.id,
                      versionId ?? selected.item.version_id,
                      domain,
                    ),
                  );
                }
              }}
              onOpenModelInApp={onOpenModelInApp}
              onOpenImage={setOpenedImage}
              suspended={openedImage !== null}
              onClose={() => {
                setOpenedImage(null);
                setSelectedId(null);
              }}
              onSelectTag={searchByTag}
              onPrev={() => nav(-1)}
              onNext={() => nav(1)}
              hasPrev={tab === "images" && selectedIndex > 0}
              hasNext={
                tab === "images" &&
                selectedIndex >= 0 &&
                selectedIndex < list.length - 1
              }
              {...downloadDetailProps}
            />
          )}
          {openedImage && (
            <CivitaiDetail
              key="opened-image"
              target={{ kind: "image", item: openedImage }}
              domain={domain}
              addState={addStateOf("images", openedImage.id)}
              maxNsfw={nsfwLimitOf(imageNsfw)}
              reactions={reactions}
              reactionBusy={reactionBusy}
              heartDeltas={heartDeltas}
              onReactImage={(imageId, reaction) =>
                void react("image", imageId, reaction)
              }
              onAdd={() => {
                void add("images", openedImage.id, () =>
                  onAddImage(openedImage.id, domain),
                );
              }}
              onOpenModelInApp={onOpenModelInApp}
              onOpenImage={setOpenedImage}
              onClose={() => setOpenedImage(null)}
              onSelectTag={searchByTag}
              onPrev={() => undefined}
              onNext={() => undefined}
              hasPrev={false}
              hasNext={false}
              {...downloadDetailProps}
            />
          )}
        </AnimatePresence>
        </div>
        {!selected && <ScrollRail containerRef={scrollRef} />}
      </div>

      <BrowseFilterSheet
        open={filtersOpen}
        onClose={() => setFiltersOpen(false)}
        tab={tab}
        domain={domain}
        values={filterValues}
        options={filterOptions}
        onChange={setFilterValue}
        onReset={resetFilters}
        dirty={tab === "images" ? imageDirty : modelDirty}
      />

      <CivitaiAccountDialog
        open={accountOpen}
        snapshot={account}
        loading={accountLoading}
        domain={domain}
        onClose={() => setAccountOpen(false)}
        onRefresh={refreshAccount}
        onOpenSettings={onOpenKeySettings}
        onLocalAvatar={setLocalAvatar}
      />
    </div>
  );
}
