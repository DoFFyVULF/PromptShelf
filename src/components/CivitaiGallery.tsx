import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { animate, createTimeline, stagger, utils } from "animejs";
import { useReducedMotion } from "motion/react";
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  FileJson,
  Heart,
  ImageOff,
  Images,
  Loader2,
  RefreshCw,
  Video,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import type { BuzzReaction } from "../lib/civitaiAccount";
import {
  browseApi,
  compactCount,
  IMAGE_SORT_KEYS,
  IMAGE_SORTS,
  imageAssetKey,
  PERIOD_KEYS,
  PERIODS,
  type BrowseDomain,
  type BrowseImage,
  type BrowseModel,
  type BrowseModelVersion,
} from "../lib/civitaiBrowse";

const DEFAULT_SORT = "Most Reactions";
const DEFAULT_PERIOD = "AllTime";
const DEFAULT_MEDIA = "";
const DEFAULT_META_ONLY = false;
const MEDIA_OPTIONS = [
  { value: "", key: "browse.media.all" },
  { value: "image", key: "browse.media.images" },
  { value: "video", key: "browse.media.videos" },
] as const;

interface GalleryFilters {
  sort: string;
  period: string;
  media: string;
  metaOnly: boolean;
}
const DEFAULT_FILTERS: GalleryFilters = {
  sort: DEFAULT_SORT,
  period: DEFAULT_PERIOD,
  media: DEFAULT_MEDIA,
  metaOnly: DEFAULT_META_ONLY,
};
const FILTERS_KEY = "ps-gallery-filters";

function readGalleryFilters(): GalleryFilters {
  try {
    const raw = window.localStorage.getItem(FILTERS_KEY);
    if (!raw) return DEFAULT_FILTERS;
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object") return DEFAULT_FILTERS;
    const state = saved as Record<string, unknown>;
    return {
      sort:
        typeof state.sort === "string" && IMAGE_SORTS.includes(state.sort)
          ? state.sort
          : DEFAULT_SORT,
      period:
        typeof state.period === "string" && PERIODS.includes(state.period)
          ? state.period
          : DEFAULT_PERIOD,
      media:
        state.media === "image" || state.media === "video"
          ? state.media
          : DEFAULT_MEDIA,
      metaOnly:
        typeof state.metaOnly === "boolean"
          ? state.metaOnly
          : DEFAULT_META_ONLY,
    };
  } catch {
    return DEFAULT_FILTERS;
  }
}

function writeGalleryFilters(filters: GalleryFilters): void {
  try {
    window.localStorage.setItem(FILTERS_KEY, JSON.stringify(filters));
  } catch {
    /* private mode / full storage — filters still work for this session */
  }
}

const PAGE_LIMIT = 100;
const MAX_STAGGERED_CARDS = 12;
const MAX_DOTS = 8;
const SKELETON_CARDS = 8;
const EMPTY_IMAGES: BrowseImage[] = [];

interface GallerySlideItem {
  image: BrowseImage;
  rich: boolean;
}

interface GalleryGroup {
  key: string;
  slides: GallerySlideItem[];
}

interface CivitaiGalleryProps {
  model: BrowseModel;
  version: BrowseModelVersion | null;
  versionId: number | null;
  domain: BrowseDomain;
  maxNsfw: number;
  reactions: Record<string, BuzzReaction | null>;
  reactionBusy: Record<string, boolean>;
  heartDeltas: Record<string, number>;
  onReactImage: (imageId: number, reaction: BuzzReaction) => void;
  fallback: GallerySlideItem[];
  pending: boolean;
  fallbackFailed: boolean;
  onOpenImage: (image: BrowseImage) => void;
  onClose: () => void;
  onCloseCard: () => void;
  suspended?: boolean;
}

export function CivitaiGallery({
  model,
  version,
  versionId,
  domain,
  maxNsfw,
  reactions,
  reactionBusy,
  heartDeltas,
  onReactImage,
  fallback,
  pending,
  fallbackFailed,
  onOpenImage,
  onClose,
  onCloseCard,
  suspended = false,
}: CivitaiGalleryProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;

  const [filters, setFilters] = useState<GalleryFilters>(readGalleryFilters);
  const { sort, period, media, metaOnly } = filters;
  const [cache, setCache] = useState<Record<string, BrowseImage[]>>({});
  const [failedKeys, setFailedKeys] = useState<Record<string, boolean>>({});
  const [attempt, setAttempt] = useState(0);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const enterTlRef = useRef<ReturnType<typeof createTimeline> | null>(null);
  const closeTlRef = useRef<ReturnType<typeof createTimeline> | null>(null);
  const cardsAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const closingRef = useRef(false);

  const key =
    versionId == null
      ? null
      : `${versionId}|${domain}|${sort}|${period}|${media || "all"}|${metaOnly ? "meta" : "any"}`;
  const isDefault =
    sort === DEFAULT_SORT &&
    period === DEFAULT_PERIOD &&
    media === DEFAULT_MEDIA &&
    metaOnly === DEFAULT_META_ONLY;
  const awaitingVersion = versionId == null && pending;
  const loading =
    key != null ? cache[key] === undefined && !failedKeys[key] : awaitingVersion;
  const requestFailed = key != null ? Boolean(failedKeys[key]) : false;
  const failed = key != null ? requestFailed : fallbackFailed;

  // Filter choices outlive the gallery (and app restarts), like Explore's.
  useEffect(() => {
    writeGalleryFilters(filters);
  }, [filters]);

  useEffect(() => {
    if (versionId == null || key == null) return;
    if (cache[key] !== undefined) return;
    let alive = true;
    browseApi
      .images({
        model_version_id: versionId,
        domain,
        limit: PAGE_LIMIT,
        sort,
        period,
        media_type: media || null,
        meta_only: metaOnly || null,
        nsfw: "X",
      })
      .then((page) => {
        if (alive) setCache((prev) => ({ ...prev, [key]: page.items }));
      })
      .catch(() => {
        if (alive) setFailedKeys((prev) => ({ ...prev, [key]: true }));
      });
    return () => {
      alive = false;
    };
    // `cache` is read as a guard only; adding it would re-run after every write.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, versionId, domain, sort, period, media, metaOnly, attempt]);

  const fetched = useMemo(() => {
    if (key == null) return EMPTY_IMAGES;
    const rows = cache[key];
    if (!rows) return EMPTY_IMAGES;
    return rows.filter((img) => (Number(img.nsfw_level) || 1) <= maxNsfw);
  }, [cache, key, maxNsfw]);

  const items = useMemo(() => {
    const out: GallerySlideItem[] = [];
    const seen = new Set<string>();
    const add = (image: BrowseImage, rich: boolean) => {
      const asset = imageAssetKey(image.full_url || image.url);
      const assetKey = asset ? `a:${asset}` : `u:${image.url}`;
      const idKey = image.id > 0 ? `i:${image.id}` : "";
      if (seen.has(assetKey) || (idKey && seen.has(idKey))) return;
      seen.add(assetKey);
      if (idKey) seen.add(idKey);
      out.push({ image, rich });
    };
    for (const image of fetched) add(image, true);
    if (isDefault) {
      for (const entry of fallback) add(entry.image, entry.rich);
    }
    return out;
  }, [fetched, isDefault, fallback]);

  const groups = useMemo(() => {
    const out: GalleryGroup[] = [];
    const index = new Map<string, GalleryGroup>();
    for (const item of items) {
      const image = item.image;
      const asset = imageAssetKey(image.full_url || image.url);
      const groupKey =
        image.post_id != null
          ? `post:${image.post_id}`
          : `asset:${asset || image.url}`;
      let group = index.get(groupKey);
      if (!group) {
        group = { key: groupKey, slides: [] };
        index.set(groupKey, group);
        out.push(group);
      }
      group.slides.push(item);
    }
    return out;
  }, [items]);
  const groupSig = groups.map((group) => group.key).join("|");

  const clearCardStyles = useCallback((els: Iterable<HTMLElement>) => {
    for (const el of els) {
      el.style.removeProperty("opacity");
      el.style.removeProperty("transform");
      if (el.getAttribute("style") === "") el.removeAttribute("style");
    }
  }, []);

  // Entrance: the diagonal mask wipes the gallery in from the top-left,
  // then the chrome settles and the mask is dropped for sharp text.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const header = headerRef.current;
    const toolbar = toolbarRef.current;
    const chrome = [header, toolbar].filter(
      (el): el is HTMLElement => el != null,
    );
    if (reduce) {
      root.style.setProperty("--gallery-reveal", "114%");
      root.classList.add("browse-gallery-settled");
      for (const el of chrome) clearCardStyles([el]);
      return () => {
        root.classList.remove("browse-gallery-settled");
      };
    }
    root.classList.remove("browse-gallery-settled");
    const tl = createTimeline({
      onComplete: () => {
        if (enterTlRef.current === tl) enterTlRef.current = null;
        root.classList.add("browse-gallery-settled");
        for (const el of chrome) clearCardStyles([el]);
      },
    });
    enterTlRef.current = tl;
    tl.add(
      root,
      { "--gallery-reveal": ["0%", "114%"], duration: 680, ease: "inOut(2)" },
      0,
    );
    if (header) {
      tl.add(
        header,
        { opacity: [0, 1], y: [10, 0], duration: 420, ease: "out(3)" },
        90,
      );
    }
    if (toolbar) {
      tl.add(
        toolbar,
        { opacity: [0, 1], y: [8, 0], duration: 420, ease: "out(3)" },
        150,
      );
    }
    return () => {
      tl.cancel();
      if (enterTlRef.current === tl) enterTlRef.current = null;
      root.classList.remove("browse-gallery-settled");
      for (const el of chrome) clearCardStyles([el]);
    };
  }, [reduce, clearCardStyles]);

  // Cards rise in a quiet diagonal stagger whenever the group set changes.
  useLayoutEffect(() => {
    if (reduce || closingRef.current) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const all = Array.from(
      scroller.querySelectorAll<HTMLElement>("[data-gallery-card]"),
    );
    if (all.length === 0) return;
    clearCardStyles(all);
    const targets = all.slice(0, MAX_STAGGERED_CARDS);
    utils.set(targets, { opacity: 0, y: 14, scale: 0.975 });
    const anim = animate(targets, {
      opacity: [0, 1],
      y: [14, 0],
      scale: [0.975, 1],
      duration: 460,
      delay: stagger(34, { start: 110 }),
      ease: "out(3)",
      onComplete: () => {
        if (cardsAnimRef.current === anim) cardsAnimRef.current = null;
        clearCardStyles(targets);
      },
    });
    cardsAnimRef.current = anim;
    return () => {
      anim.cancel();
      if (cardsAnimRef.current === anim) cardsAnimRef.current = null;
      clearCardStyles(targets);
    };
  }, [groupSig, reduce, clearCardStyles]);

  const dismiss = useCallback(
    (then: () => void) => {
      if (closingRef.current) return;
      closingRef.current = true;
      const root = rootRef.current;
      const header = headerRef.current;
      const toolbar = toolbarRef.current;
      if (!root || reduce) {
        if (enterTlRef.current) {
          enterTlRef.current.cancel();
          enterTlRef.current = null;
        }
        if (cardsAnimRef.current) {
          cardsAnimRef.current.cancel();
          cardsAnimRef.current = null;
        }
        const scroller = scrollRef.current;
        if (scroller) {
          clearCardStyles(
            scroller.querySelectorAll<HTMLElement>("[data-gallery-card]"),
          );
        }
        then();
        return;
      }
      // Read the live state before cancelling so closing mid-entrance resumes
      // from the current sweep position and opacity instead of jumping.
      const current =
        getComputedStyle(root).getPropertyValue("--gallery-reveal").trim() ||
        "114%";
      const chrome = [header, toolbar].filter(
        (el): el is HTMLElement => el != null,
      );
      const startOpacity = new Map<HTMLElement, number>();
      for (const el of chrome) {
        const opacity = Number.parseFloat(getComputedStyle(el).opacity);
        startOpacity.set(el, Number.isFinite(opacity) ? opacity : 1);
      }
      if (enterTlRef.current) {
        enterTlRef.current.cancel();
        enterTlRef.current = null;
      }
      if (cardsAnimRef.current) {
        cardsAnimRef.current.cancel();
        cardsAnimRef.current = null;
      }
      const scroller = scrollRef.current;
      if (scroller) {
        clearCardStyles(
          scroller.querySelectorAll<HTMLElement>("[data-gallery-card]"),
        );
      }
      if (closeTlRef.current) {
        closeTlRef.current.cancel();
        closeTlRef.current = null;
      }
      root.classList.remove("browse-gallery-settled");
      root.style.setProperty("--gallery-reveal", current);
      for (const el of chrome) {
        el.style.opacity = String(startOpacity.get(el) ?? 1);
        el.style.removeProperty("transform");
      }
      const tl = createTimeline({
        onComplete: () => {
          if (closeTlRef.current === tl) closeTlRef.current = null;
          then();
        },
      });
      closeTlRef.current = tl;
      tl.add(
        root,
        { "--gallery-reveal": [current, "0%"], duration: 420, ease: "inOut(2)" },
        0,
      );
      for (const el of chrome) {
        const from = startOpacity.get(el) ?? 1;
        tl.add(el, { opacity: [from, 0], duration: 220, ease: "in(2)" }, 0);
      }
    },
    [reduce, clearCardStyles],
  );

  // Capture-phase Esc closes the gallery before the room's own Esc handler.
  useEffect(() => {
    if (suspended) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      dismiss(onClose);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [suspended, dismiss, onClose]);

  useEffect(
    () => () => {
      enterTlRef.current?.cancel();
      closeTlRef.current?.cancel();
      cardsAnimRef.current?.cancel();
    },
    [],
  );

  const retry = () => {
    if (key == null) return;
    const failedKey = key;
    setFailedKeys((prev) => {
      if (!prev[failedKey]) return prev;
      const next = { ...prev };
      delete next[failedKey];
      return next;
    });
    setAttempt((n) => n + 1);
  };

  const selectSort = (next: string) => {
    if (next === sort) return;
    setFilters((prev) => ({ ...prev, sort: next }));
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const selectPeriod = (next: string) => {
    if (next === period) return;
    setFilters((prev) => ({ ...prev, period: next }));
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const selectMedia = (next: string) => {
    if (next === media) return;
    setFilters((prev) => ({ ...prev, media: next }));
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const toggleMetaOnly = () => {
    setFilters((prev) => ({ ...prev, metaOnly: !prev.metaOnly }));
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const resetFilters = () => {
    setFilters({ ...DEFAULT_FILTERS });
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const dirty = !isDefault;
  const subtitle = `${model.name}${version?.name ? ` · ${version.name}` : ""}`;

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label={t("browse.detail.gallery")}
      className="browse-gallery browse-gallery-reveal absolute inset-0 z-40 flex min-h-0 flex-col"
    >
      <header
        ref={headerRef}
        data-gallery-chrome
        className="flex shrink-0 items-center gap-3 border-b border-line-soft px-4 py-3 md:px-6"
      >
        <button
          type="button"
          onClick={() => dismiss(onClose)}
          autoFocus
          aria-label={t("browse.gallery.back")}
          className="press browse-stage-pill flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-medium transition-[background-color,color,transform] duration-200 md:px-3 md:text-[12px]"
        >
          <ArrowLeft size={14} />
          {t("browse.gallery.back")}
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[15px] font-semibold tracking-[-0.015em] text-ink">
            {t("browse.detail.gallery")}
          </h2>
          <p className="truncate text-[11px] text-faint">{subtitle}</p>
        </div>
        <button
          type="button"
          onClick={() => dismiss(onCloseCard)}
          aria-label={t("browse.detail.close")}
          title={t("browse.detail.close")}
          className="press flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-hairline bg-card/60 text-muted transition-colors hover:border-line-hover hover:text-ink"
        >
          <X size={15} />
        </button>
      </header>

      <div
        ref={toolbarRef}
        data-gallery-chrome
        className="flex shrink-0 flex-col gap-2 border-b border-line-soft px-4 py-3 md:px-6"
      >
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <div
            role="group"
            aria-label={t("browse.filter.media")}
            className="flex min-w-0 flex-wrap items-center gap-1.5"
          >
            <span className="mr-0.5 text-[10.5px] font-semibold tracking-[0.14em] text-faint uppercase">
              {t("browse.filter.media")}
            </span>
            {MEDIA_OPTIONS.map((option) => (
              <FilterChip
                key={option.value || "all"}
                active={option.value === media}
                onClick={() => selectMedia(option.value)}
                icon={
                  option.value === "image" ? (
                    <Images size={12} />
                  ) : option.value === "video" ? (
                    <Video size={12} />
                  ) : undefined
                }
              >
                {t(option.key)}
              </FilterChip>
            ))}
          </div>
          <div
            role="group"
            aria-label={t("browse.filter.sort")}
            className="flex min-w-0 flex-wrap items-center gap-1.5"
          >
            <span className="mr-0.5 text-[10.5px] font-semibold tracking-[0.14em] text-faint uppercase">
              {t("browse.filter.sort")}
            </span>
            {IMAGE_SORTS.map((option) => (
              <FilterChip
                key={option}
                active={option === sort}
                onClick={() => selectSort(option)}
              >
                {t(IMAGE_SORT_KEYS[option])}
              </FilterChip>
            ))}
          </div>
          <div
            role="group"
            aria-label={t("browse.filter.period")}
            className="flex min-w-0 flex-wrap items-center gap-1.5"
          >
            <span className="mr-0.5 text-[10.5px] font-semibold tracking-[0.14em] text-faint uppercase">
              {t("browse.filter.period")}
            </span>
            {PERIODS.map((option) => (
              <FilterChip
                key={option}
                active={option === period}
                onClick={() => selectPeriod(option)}
              >
                {t(PERIOD_KEYS[option])}
              </FilterChip>
            ))}
          </div>
          <div
            role="group"
            aria-label={t("browse.filter.modifiers")}
            className="flex min-w-0 flex-wrap items-center gap-1.5"
          >
            <span className="mr-0.5 text-[10.5px] font-semibold tracking-[0.14em] text-faint uppercase">
              {t("browse.filter.modifiers")}
            </span>
            <FilterChip
              active={metaOnly}
              onClick={toggleMetaOnly}
              icon={<FileJson size={12} />}
              title={t("browse.mod.metaOnly.hint")}
            >
              {t("browse.mod.metaOnly")}
            </FilterChip>
          </div>
          <div className="ml-auto flex h-7 min-w-7 items-center justify-end">
            {loading ? (
              <Loader2
                size={14}
                className="spin text-faint"
                role="status"
                aria-label={t("browse.detail.loadingImages")}
              />
            ) : (
              <span className="text-[11.5px] tabular-nums text-faint">
                {t("browse.count.images", { n: items.length })}
              </span>
            )}
          </div>
        </div>
      </div>

      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-4 pb-6 md:px-6"
      >
        {failed && items.length > 0 && (
          <div className="mb-3 flex items-center justify-between gap-3 rounded-[12px] border border-hairline bg-canvas/40 px-3 py-2 text-[11.5px] text-muted">
            <span className="min-w-0 truncate">
              {t("browse.gallery.failed")}
            </span>
            {key != null && (
              <button
                type="button"
                onClick={retry}
                className="press inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full border border-hairline px-2.5 text-[11px] font-medium text-ink transition-colors hover:border-line-hover"
              >
                <RefreshCw size={11} />
                {t("action.retry")}
              </button>
            )}
          </div>
        )}

        {loading && items.length === 0 ? (
          <div
            className="grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4 xl:grid-cols-4"
            aria-hidden
          >
            {Array.from({ length: SKELETON_CARDS }, (_, i) => (
              <div
                key={i}
                className="browse-skeleton aspect-[4/5] w-full rounded-[16px]"
              />
            ))}
          </div>
        ) : failed && items.length === 0 ? (
          <div className="flex min-h-[240px] flex-col items-center justify-center gap-3 px-6 py-10 text-center text-faint">
            <ImageOff size={28} />
            <p className="text-[12.5px] text-muted">
              {t("browse.gallery.failed")}
            </p>
            {key != null && (
              <button
                type="button"
                onClick={retry}
                className="press inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-hairline px-3 text-[12px] font-medium text-ink transition-colors hover:border-line-hover"
              >
                <RefreshCw size={12} />
                {t("action.retry")}
              </button>
            )}
          </div>
        ) : items.length === 0 ? (
          <div className="flex min-h-[240px] flex-col items-center justify-center gap-2 px-6 py-10 text-center text-faint">
            <ImageOff size={28} />
            <p className="text-[12.5px] text-muted">{t("browse.gallery.empty")}</p>
            <p className="text-[11.5px]">{t("browse.gallery.emptyHint")}</p>
            {dirty && (
              <button
                type="button"
                onClick={resetFilters}
                className="press mt-1 inline-flex h-8 cursor-pointer items-center rounded-full border border-hairline px-3 text-[12px] font-medium text-ink transition-colors hover:border-line-hover"
              >
                {t("browse.filter.reset")}
              </button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4 xl:grid-cols-4">
            {groups.map((group, index) => (
              <GalleryCard
                key={group.key}
                group={group}
                eager={index < 4}
                reactions={reactions}
                reactionBusy={reactionBusy}
                heartDeltas={heartDeltas}
                onReactImage={onReactImage}
                onOpenImage={onOpenImage}
                reduce={reduce}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function FilterChip({
  active,
  onClick,
  icon,
  title,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon?: ReactNode;
  title?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      title={title}
      className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors duration-150 ${
        active
          ? "border-action/50 bg-action/12 text-action"
          : "border-hairline bg-canvas/40 text-muted hover:border-line-hover hover:text-ink"
      }`}
    >
      {icon}
      {children}
    </button>
  );
}

function CardImage({
  src,
  alt,
  eager,
}: {
  src: string;
  alt: string;
  eager: boolean;
}) {
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const loaded = loadedSrc === src;
  const markLoaded = useCallback(
    (el: HTMLImageElement | null) => {
      // Cached images can finish before React attaches onLoad.
      if (el?.complete && el.naturalWidth > 0) setLoadedSrc(src);
    },
    [src],
  );
  return (
    <img
      src={src}
      alt={alt}
      draggable={false}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      ref={markLoaded}
      onLoad={() => setLoadedSrc(src)}
      className={`browse-slide-media relative h-full w-full object-contain transition-opacity duration-500 ${
        loaded ? "opacity-100" : "opacity-0"
      }`}
    />
  );
}

function GalleryCard({
  group,
  eager,
  reactions,
  reactionBusy,
  heartDeltas,
  onReactImage,
  onOpenImage,
  reduce,
}: {
  group: GalleryGroup;
  eager: boolean;
  reactions: Record<string, BuzzReaction | null>;
  reactionBusy: Record<string, boolean>;
  heartDeltas: Record<string, number>;
  onReactImage: (imageId: number, reaction: BuzzReaction) => void;
  onOpenImage: (image: BrowseImage) => void;
  reduce: boolean;
}) {
  const { t, formatDate } = useI18n();
  const count = group.slides.length;
  const [nav, setNav] = useState({ index: 0, dir: 0, token: 0 });
  const active = Math.min(nav.index, Math.max(0, count - 1));
  const current = group.slides[active] ?? group.slides[0];

  useEffect(() => {
    setNav((prev) => {
      const max = Math.max(0, count - 1);
      if (prev.index <= max) return prev;
      return { index: 0, dir: 0, token: prev.token };
    });
  }, [count]);

  const goTo = (next: number) => {
    const clamped = Math.min(Math.max(0, next), count - 1);
    setNav((prev) => {
      const from = Math.min(prev.index, Math.max(0, count - 1));
      if (clamped === from) return prev;
      return {
        index: clamped,
        dir: clamped > from ? 1 : -1,
        token: prev.token + 1,
      };
    });
  };

  const slideRef = useRef<HTMLDivElement | null>(null);
  const slideAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const { token, dir } = nav;
  useLayoutEffect(() => {
    if (token === 0 || dir === 0) return;
    const el = slideRef.current;
    if (!el) return;
    if (reduce) {
      el.style.removeProperty("opacity");
      el.style.removeProperty("transform");
      return;
    }
    utils.set(el, { opacity: 0, x: dir * 22, scale: 1.012 });
    const anim = animate(el, {
      opacity: [0, 1],
      x: [dir * 22, 0],
      scale: [1.012, 1],
      duration: 380,
      ease: "out(3)",
      onComplete: () => {
        if (slideAnimRef.current === anim) slideAnimRef.current = null;
        el.style.removeProperty("opacity");
        el.style.removeProperty("transform");
        if (el.getAttribute("style") === "") el.removeAttribute("style");
      },
    });
    slideAnimRef.current = anim;
    return () => {
      anim.cancel();
      if (slideAnimRef.current === anim) slideAnimRef.current = null;
      el.style.removeProperty("opacity");
      el.style.removeProperty("transform");
      if (el.getAttribute("style") === "") el.removeAttribute("style");
    };
  }, [token, dir, reduce]);

  const image = current.image;
  const rich = current.rich;
  const isVideo = image.media_type === "video";
  const backdrop = image.thumbnail_url || image.url || image.display_url;
  const reactionKey = `image:${image.id}`;
  const myReaction = reactions[reactionKey] ?? null;
  const busy = Boolean(reactionBusy[reactionKey]);
  const heartDelta = heartDeltas[reactionKey] ?? 0;
  const hearts = Math.max(0, image.stats.hearts + heartDelta);
  const heartActive = myReaction === "Heart";
  const asset = imageAssetKey(image.full_url || image.url);
  const slideKey = `${asset || image.id}-${active}`;

  return (
    <article
      data-gallery-card
      className="browse-gallery-card browse-slide-frame flex min-w-0 flex-col overflow-hidden rounded-[16px]"
    >
      <div className="relative aspect-[4/5] w-full overflow-hidden">
        <img
          src={backdrop}
          alt=""
          aria-hidden
          draggable={false}
          className="browse-slide-glow pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover blur-2xl"
        />
        <div
          key={slideKey}
          ref={slideRef}
          data-gallery-slide
          className="absolute inset-0 flex items-center justify-center"
        >
          {isVideo ? (
            <video
              src={image.display_url}
              poster={image.thumbnail_url || undefined}
              controls
              muted
              loop
              playsInline
              preload="metadata"
              aria-label={image.prompt || `Civitai video ${image.id}`}
              className="relative h-full w-full object-contain"
            />
          ) : rich ? (
            <button
              type="button"
              onClick={() => onOpenImage(image)}
              aria-label={t("browse.openImage")}
              title={t("browse.openImage")}
              className="block h-full w-full cursor-pointer"
            >
              <CardImage
                src={image.display_url}
                alt={image.prompt || `Civitai image ${image.id}`}
                eager={eager || active > 0}
              />
            </button>
          ) : (
            <CardImage
              src={image.display_url}
              alt={image.prompt || `Civitai image ${image.id}`}
              eager={eager || active > 0}
            />
          )}
        </div>

        {count > 1 && (
          <>
            <button
              type="button"
              onClick={() => goTo(active - 1)}
              disabled={active === 0}
              aria-label={t("browse.detail.prev")}
              className="browse-stage-pill absolute top-1/2 left-2 z-20 flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,opacity,transform] duration-200 after:absolute after:-inset-1.5 after:content-[''] active:scale-95 disabled:pointer-events-none disabled:opacity-30"
            >
              <ChevronLeft size={16} />
            </button>
            <button
              type="button"
              onClick={() => goTo(active + 1)}
              disabled={active === count - 1}
              aria-label={t("browse.detail.next")}
              className="browse-stage-pill absolute top-1/2 right-2 z-20 flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,opacity,transform] duration-200 after:absolute after:-inset-1.5 after:content-[''] active:scale-95 disabled:pointer-events-none disabled:opacity-30"
            >
              <ChevronRight size={16} />
            </button>
            <div className="browse-stage-tag absolute top-2 left-2 z-20 rounded-full">
              {count <= MAX_DOTS ? (
                <div
                  className="flex h-6 items-center gap-1.5 px-2"
                  role="group"
                  aria-label={t("browse.gallery.slideOf", {
                    i: active + 1,
                    n: count,
                  })}
                >
                  {group.slides.map((slide, i) => (
                    <button
                      key={`${imageAssetKey(slide.image.full_url || slide.image.url) || slide.image.id}-${i}`}
                      type="button"
                      onClick={() => goTo(i)}
                      aria-label={t("browse.gallery.slideOf", {
                        i: i + 1,
                        n: count,
                      })}
                      aria-current={i === active ? "true" : undefined}
                      className={`relative h-1.5 cursor-pointer rounded-full transition-[width,background-color,opacity] duration-200 after:absolute after:-inset-2 after:content-[''] ${
                        i === active
                          ? "w-4 bg-action"
                          : "w-1.5 bg-current opacity-35 hover:opacity-60"
                      }`}
                    />
                  ))}
                </div>
              ) : (
                <span
                  className="flex h-6 items-center px-2.5 text-[10.5px] font-medium tabular-nums"
                  aria-label={t("browse.gallery.slideOf", {
                    i: active + 1,
                    n: count,
                  })}
                >
                  {active + 1} / {count}
                </span>
              )}
            </div>
          </>
        )}

        {isVideo && rich && (
          <button
            type="button"
            onClick={() => onOpenImage(image)}
            aria-label={t("browse.openImage")}
            title={t("browse.openImage")}
            className="browse-stage-pill absolute top-2 right-2 z-20 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,transform] duration-200 after:absolute after:-inset-1.5 after:content-[''] active:scale-95"
          >
            <ArrowUpRight size={14} />
          </button>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[11.5px] font-medium text-ink">
            {image.username || `#${image.id}`}
          </span>
          {image.created_at && (
            <span className="hidden shrink-0 text-[10.5px] text-faint sm:inline">
              {formatDate(image.created_at)}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => onReactImage(image.id, "Heart")}
          disabled={busy || !rich}
          aria-pressed={heartActive}
          aria-label={t("browse.detail.reaction", {
            name: t("account.reaction.heart"),
          })}
          title={t("account.reaction.heart")}
          className={`relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2.5 text-[11.5px] font-medium tabular-nums transition-[background-color,border-color,color,transform] duration-200 after:absolute after:inset-x-0 after:-inset-y-1 after:content-[''] active:scale-95 disabled:cursor-default disabled:opacity-55 ${
            heartActive
              ? "border-action/40 bg-action/12 text-action"
              : "border-hairline bg-canvas/40 text-muted hover:border-line-hover hover:text-ink"
          }`}
        >
          {busy && heartActive ? (
            <Loader2 size={12} className="spin" />
          ) : (
            <Heart
              size={12}
              strokeWidth={2.2}
              fill={heartActive ? "currentColor" : "none"}
              aria-hidden
            />
          )}
          <span>{compactCount(hearts)}</span>
        </button>
      </div>
    </article>
  );
}
