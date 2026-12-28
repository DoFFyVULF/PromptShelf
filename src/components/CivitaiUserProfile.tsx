import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { animate, createTimeline, stagger, utils } from "animejs";
import { useReducedMotion } from "motion/react";
import {
  AlertCircle,
  ArrowDownWideNarrow,
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  FileJson,
  Filter,
  Heart,
  ImageOff,
  Images,
  Loader2,
  RefreshCw,
  Search,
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
  type BrowseUserProfile as BrowseUserProfileData,
} from "../lib/civitaiBrowse";

const DEFAULT_SORT = "Newest";
const DEFAULT_PERIOD = "AllTime";
const DEFAULT_BASE = "";
const DEFAULT_MEDIA = "";
const DEFAULT_META_ONLY = false;
const MEDIA_OPTIONS = [
  { value: "", key: "browse.media.all" },
  { value: "image", key: "browse.media.images" },
  { value: "video", key: "browse.media.videos" },
] as const;
// Shown until the live enum list arrives (or if it fails to load) so the base
// model filter is never empty.
const FALLBACK_BASE_MODELS = [
  "SDXL 1.0",
  "SD 1.5",
  "Flux.1 D",
  "Flux.1 S",
  "Pony",
  "Illustrious",
  "NoobAI",
  "SD 2.1",
];

interface ProfileFilters {
  sort: string;
  period: string;
  base: string;
  media: string;
  metaOnly: boolean;
}
const DEFAULT_FILTERS: ProfileFilters = {
  sort: DEFAULT_SORT,
  period: DEFAULT_PERIOD,
  base: DEFAULT_BASE,
  media: DEFAULT_MEDIA,
  metaOnly: DEFAULT_META_ONLY,
};

function splitValues(value: string): string[] {
  return value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

const PROFILE_FILTERS_KEY = "ps-profile-filters";

function readProfileFilters(): ProfileFilters {
  try {
    const raw = window.localStorage.getItem(PROFILE_FILTERS_KEY);
    if (!raw) return { ...DEFAULT_FILTERS };
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object") return { ...DEFAULT_FILTERS };
    const v = saved as Record<string, unknown>;
    return {
      sort:
        typeof v.sort === "string" && IMAGE_SORTS.includes(v.sort)
          ? v.sort
          : DEFAULT_SORT,
      period:
        typeof v.period === "string" && PERIODS.includes(v.period)
          ? v.period
          : DEFAULT_PERIOD,
      base: typeof v.base === "string" ? v.base : DEFAULT_BASE,
      media:
        v.media === "image" || v.media === "video" || v.media === ""
          ? v.media
          : DEFAULT_MEDIA,
      metaOnly:
        typeof v.metaOnly === "boolean" ? v.metaOnly : DEFAULT_META_ONLY,
    };
  } catch {
    return { ...DEFAULT_FILTERS };
  }
}

function writeProfileFilters(filters: ProfileFilters): void {
  try {
    window.localStorage.setItem(PROFILE_FILTERS_KEY, JSON.stringify(filters));
  } catch {
    /* private mode / full storage — filters still work for this session */
  }
}

const PAGE_LIMIT = 100;
const MAX_STAGGERED_CARDS = 12;
const SKELETON_CARDS = 8;
const BADGE_PREVIEW_COUNT = 8;
const EMPTY_IMAGES: BrowseImage[] = [];
const FOCUS =
  "outline-none focus-visible:border-line-active focus-visible:shadow-focus";

interface CivitaiUserProfileProps {
  username: string;
  domain: BrowseDomain;
  maxNsfw: number;
  reactions: Record<string, BuzzReaction | null>;
  reactionBusy: Record<string, boolean>;
  heartDeltas: Record<string, number>;
  onReactImage: (imageId: number, reaction: BuzzReaction) => void;
  onOpenImage: (image: BrowseImage) => void;
  onClose: () => void;
  onCloseDetail: () => void;
  suspended?: boolean;
}

export function CivitaiUserProfile({
  username,
  domain,
  maxNsfw,
  reactions,
  reactionBusy,
  heartDeltas,
  onReactImage,
  onOpenImage,
  onClose,
  onCloseDetail,
  suspended = false,
}: CivitaiUserProfileProps) {
  const { t, formatDate } = useI18n();
  const reduce = useReducedMotion() ?? false;

  const [profile, setProfile] = useState<BrowseUserProfileData | null>(null);
  const [profileFailed, setProfileFailed] = useState(false);
  const [profileAttempt, setProfileAttempt] = useState(0);
  const [showAllBadges, setShowAllBadges] = useState(false);

  // Seed from the last session's choice so reopening a profile keeps the same
  // sort and filters instead of resetting to defaults.
  const [filters, setFilters] = useState<ProfileFilters>(readProfileFilters);
  const { sort, period, base, media, metaOnly } = filters;
  const baseValues = useMemo(() => splitValues(base), [base]);
  const [baseOptions, setBaseOptions] = useState<string[]>(FALLBACK_BASE_MODELS);
  const [baseQuery, setBaseQuery] = useState("");
  const [cache, setCache] = useState<Record<string, BrowseImage[]>>({});
  const [failedKeys, setFailedKeys] = useState<Record<string, boolean>>({});
  const [attempt, setAttempt] = useState(0);

  // Persist after every change so closing the profile or quitting the app
  // cannot drop the last adjustment.
  useEffect(() => {
    writeProfileFilters(filters);
  }, [filters]);

  const [sortOpen, setSortOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const sortMenuId = useId();
  const filtersPanelId = useId();

  const rootRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const enterTlRef = useRef<ReturnType<typeof createTimeline> | null>(null);
  const closeTlRef = useRef<ReturnType<typeof createTimeline> | null>(null);
  const cardsAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const closingRef = useRef(false);

  useEffect(() => {
    let alive = true;
    setProfileFailed(false);
    setProfile(null);
    browseApi
      .user(username, domain)
      .then((next) => {
        if (alive) setProfile(next);
      })
      .catch(() => {
        if (alive) setProfileFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [username, domain, profileAttempt]);

  const key = `${username}|${domain}|${sort}|${period}|${base || "any"}|${media || "all"}|${metaOnly ? "meta" : "any"}`;
  const loading = cache[key] === undefined && !failedKeys[key];
  const requestFailed = Boolean(failedKeys[key]);

  useEffect(() => {
    let alive = true;
    browseApi
      .enums(domain)
      .then((next) => {
        if (alive && next.base_models.length > 0) setBaseOptions(next.base_models);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [domain]);

  useEffect(() => {
    if (cache[key] !== undefined) return;
    let alive = true;
    browseApi
      .images({
        username,
        domain,
        limit: PAGE_LIMIT,
        sort,
        period,
        base_model: base || null,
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
  }, [key, username, domain, sort, period, base, media, metaOnly, attempt]);

  const items = useMemo(() => {
    const rows = cache[key] ?? EMPTY_IMAGES;
    const seen = new Set<string>();
    const out: BrowseImage[] = [];
    for (const image of rows) {
      if ((Number(image.nsfw_level) || 1) > maxNsfw) continue;
      const asset = imageAssetKey(image.full_url || image.url);
      const dedupe = asset || String(image.id);
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push(image);
    }
    return out;
  }, [cache, key, maxNsfw]);
  const itemSig = items
    .map((image) => `${image.id}:${imageAssetKey(image.full_url || image.url)}`)
    .join("|");

  const clearCardStyles = useCallback((els: Iterable<HTMLElement>) => {
    for (const el of els) {
      el.style.removeProperty("opacity");
      el.style.removeProperty("transform");
      if (el.getAttribute("style") === "") el.removeAttribute("style");
    }
  }, []);

  // Entrance: the diagonal mask wipes the profile in from the top-left, then
  // the chrome settles and the mask is dropped for sharp text.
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

  // Cards rise in a quiet diagonal stagger whenever the image set changes.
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
  }, [itemSig, reduce, clearCardStyles]);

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

  // Capture-phase Esc closes an open menu first, then the profile before the
  // room's own Esc handler can dismiss the whole card.
  useEffect(() => {
    if (suspended) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (sortOpen || filtersOpen) {
        setSortOpen(false);
        setFiltersOpen(false);
        return;
      }
      dismiss(onClose);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [suspended, sortOpen, filtersOpen, dismiss, onClose]);

  useEffect(() => {
    if ((!sortOpen && !filtersOpen) || suspended) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (controlsRef.current?.contains(target)) return;
      setSortOpen(false);
      setFiltersOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [sortOpen, filtersOpen, suspended]);

  useEffect(
    () => () => {
      enterTlRef.current?.cancel();
      closeTlRef.current?.cancel();
      cardsAnimRef.current?.cancel();
    },
    [],
  );

  const retryProfile = () => {
    setProfileFailed(false);
    setProfileAttempt((n) => n + 1);
  };

  const retryImages = () => {
    setFailedKeys((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setAttempt((n) => n + 1);
  };

  const selectSort = (next: string) => {
    setSortOpen(false);
    if (next === sort) return;
    setFilters((prev) => ({ ...prev, sort: next }));
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const selectPeriod = (next: string) => {
    if (next === period) return;
    setFilters((prev) => ({ ...prev, period: next }));
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const toggleBase = (value: string) => {
    const next = new Set(baseValues);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    setFilters((prev) => ({ ...prev, base: [...next].join(",") }));
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const clearBase = () => {
    if (base === DEFAULT_BASE) return;
    setFilters((prev) => ({ ...prev, base: DEFAULT_BASE }));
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
    setBaseQuery("");
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const displayName = profile?.username || username;
  const sortLabel = t(IMAGE_SORT_KEYS[sort] ?? "browse.sort.newest");
  const activeFilterCount =
    baseValues.length +
    (period !== DEFAULT_PERIOD ? 1 : 0) +
    (media !== DEFAULT_MEDIA ? 1 : 0) +
    (metaOnly !== DEFAULT_META_ONLY ? 1 : 0);
  const filtersDirty = activeFilterCount > 0;
  const baseNeedle = baseQuery.trim().toLowerCase();
  const baseList = [
    ...baseValues.filter((value) => !baseOptions.includes(value)),
    ...baseOptions.filter((value) => value.toLowerCase().includes(baseNeedle)),
  ];
  const badges = profile?.badges ?? [];
  const visibleBadges = showAllBadges
    ? badges
    : badges.slice(0, BADGE_PREVIEW_COUNT);
  const equippedBadge = badges.find((badge) => badge.equipped) ?? null;
  const stats = profile?.stats ?? null;

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label={t("browse.profile.title")}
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
            {t("browse.profile.title")}
          </h2>
          <p className="truncate text-[11px] text-faint">@{displayName}</p>
        </div>
        <button
          type="button"
          onClick={() => dismiss(onCloseDetail)}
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
        className="relative z-20 flex shrink-0 items-center gap-2 border-b border-line-soft px-4 py-2.5 md:px-6"
      >
        <div ref={controlsRef} className="flex items-center gap-1.5">
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setSortOpen((open) => !open);
                setFiltersOpen(false);
              }}
              aria-haspopup="menu"
              aria-expanded={sortOpen}
              aria-controls={sortOpen ? sortMenuId : undefined}
              aria-label={`${t("browse.filter.sort")}: ${sortLabel}`}
              className={`press flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-[12px] font-semibold transition-colors duration-150 ${FOCUS} ${
                sortOpen
                  ? "border-action/40 bg-action/10 text-action"
                  : "border-hairline bg-canvas/40 text-ink hover:border-line-hover hover:bg-parchment"
              }`}
            >
              <ArrowDownWideNarrow size={14} aria-hidden />
              <span>{sortLabel}</span>
              <ChevronDown
                size={14}
                aria-hidden
                className={`transition-transform duration-200 ${
                  sortOpen ? "rotate-180" : ""
                }`}
              />
            </button>
            {sortOpen && (
              <div
                id={sortMenuId}
                role="menu"
                aria-label={t("browse.filter.sort")}
                className="browse-pop absolute top-full left-0 z-30 mt-1.5 w-[220px] rounded-[14px] border border-hairline bg-card p-1.5 shadow-[0_18px_44px_-18px_rgb(0_0_0/0.35)]"
              >
                {IMAGE_SORTS.map((option) => {
                  const active = option === sort;
                  return (
                    <button
                      key={option}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      onClick={() => selectSort(option)}
                      className={`flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-[9px] px-2.5 text-left text-[12px] outline-none transition-colors ${
                        active
                          ? "bg-action/10 font-semibold text-action"
                          : "font-medium text-body hover:bg-parchment hover:text-ink focus-visible:bg-parchment"
                      }`}
                    >
                      <span className="truncate">
                        {t(IMAGE_SORT_KEYS[option])}
                      </span>
                      {active && (
                        <Check size={13} strokeWidth={2.6} aria-hidden />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setFiltersOpen((open) => !open);
                setSortOpen(false);
              }}
              aria-expanded={filtersOpen}
              aria-controls={filtersOpen ? filtersPanelId : undefined}
              className={`press flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-[12px] font-semibold transition-colors duration-150 ${FOCUS} ${
                filtersOpen || filtersDirty
                  ? "border-action/40 bg-action/10 text-action"
                  : "border-hairline bg-canvas/40 text-ink hover:border-line-hover hover:bg-parchment"
              }`}
            >
              <Filter size={14} aria-hidden />
              <span>{t("browse.filters")}</span>
              {activeFilterCount > 0 && (
                <span className="inline-flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-action/15 px-1 text-[10px] font-semibold tabular-nums text-action">
                  {activeFilterCount}
                </span>
              )}
              <ChevronDown
                size={14}
                aria-hidden
                className={`transition-transform duration-200 ${
                  filtersOpen ? "rotate-180" : ""
                }`}
              />
            </button>
            {filtersOpen && (
              <div
                id={filtersPanelId}
                role="dialog"
                aria-label={t("browse.filters")}
                className="browse-pop absolute top-full left-0 z-30 mt-1.5 w-[min(320px,calc(100vw-72px))] rounded-[16px] border border-hairline bg-card p-3.5 shadow-[0_18px_44px_-18px_rgb(0_0_0/0.35)] sm:w-[320px]"
              >
                <div className="-mr-1 max-h-[min(440px,calc(100vh-230px))] overflow-y-auto overscroll-contain pr-1">
                  <FilterGroup title={t("browse.filter.period")}>
                    {PERIODS.map((option) => (
                      <FilterChip
                        key={option}
                        active={option === period}
                        onClick={() => selectPeriod(option)}
                      >
                        {t(PERIOD_KEYS[option])}
                      </FilterChip>
                    ))}
                  </FilterGroup>
                  <FilterGroup title={t("browse.filter.baseModel")} count={baseValues.length}>
                    <div className="w-full">
                      <div className="relative mb-1.5">
                        <Search
                          size={12.5}
                          strokeWidth={2.2}
                          className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-faint"
                          aria-hidden
                        />
                        <input
                          value={baseQuery}
                          onChange={(e) => setBaseQuery(e.target.value)}
                          placeholder={t("browse.filter.searchBase")}
                          spellCheck={false}
                          className="h-8 w-full rounded-[10px] border border-hairline bg-canvas/55 pr-7 pl-[30px] text-[12px] text-ink transition-colors placeholder:text-faint hover:border-line-hover focus:border-line-active focus:shadow-focus focus:outline-none"
                        />
                        {baseQuery && (
                          <button
                            type="button"
                            onClick={() => setBaseQuery("")}
                            aria-label={t("browse.search.clear")}
                            className="press absolute top-1/2 right-1.5 flex h-[22px] w-[22px] -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-faint transition-colors hover:bg-parchment hover:text-ink"
                          >
                            <X size={11.5} strokeWidth={2.4} />
                          </button>
                        )}
                      </div>
                      <div className="flex max-h-[112px] flex-wrap gap-1.5 overflow-y-auto overscroll-contain pr-0.5">
                        <FilterChip active={baseValues.length === 0} onClick={clearBase}>
                          {t("browse.filter.any")}
                        </FilterChip>
                        {baseList.map((option) => (
                          <FilterChip
                            key={option}
                            active={baseValues.includes(option)}
                            onClick={() => toggleBase(option)}
                          >
                            {option}
                          </FilterChip>
                        ))}
                      </div>
                    </div>
                  </FilterGroup>
                  <FilterGroup title={t("browse.filter.media")}>
                    {MEDIA_OPTIONS.map((option) => (
                      <FilterChip
                        key={option.value || "all"}
                        active={option.value === media}
                        onClick={() => selectMedia(option.value)}
                        icon={
                          option.value === "image" ? (
                            <Images size={12} aria-hidden />
                          ) : option.value === "video" ? (
                            <Video size={12} aria-hidden />
                          ) : undefined
                        }
                      >
                        {t(option.key)}
                      </FilterChip>
                    ))}
                  </FilterGroup>
                  <FilterGroup title={t("browse.filter.modifiers")}>
                    <FilterChip
                      active={metaOnly}
                      onClick={toggleMetaOnly}
                      icon={<FileJson size={12} aria-hidden />}
                      title={t("browse.mod.metaOnly.hint")}
                    >
                      {t("browse.mod.metaOnly")}
                    </FilterChip>
                  </FilterGroup>
                </div>
                <div className="mt-3 flex items-center justify-between gap-2 border-t border-line-soft pt-2.5">
                  <button
                    type="button"
                    onClick={resetFilters}
                    disabled={!filtersDirty}
                    className={`press inline-flex h-8 cursor-pointer items-center rounded-full border border-hairline px-3 text-[11.5px] font-medium text-muted transition-colors hover:border-line-hover hover:text-ink disabled:cursor-default disabled:opacity-45 ${FOCUS}`}
                  >
                    {t("browse.filter.reset")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setFiltersOpen(false)}
                    className={`press inline-flex h-8 cursor-pointer items-center rounded-full bg-action px-3.5 text-[11.5px] font-semibold text-white transition-[filter,transform] hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action dark:text-[#05111c]`}
                  >
                    {t("browse.filter.done")}
                  </button>
                </div>
              </div>
            )}
          </div>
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

      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        <section className="border-b border-line-soft px-4 pt-5 pb-5 md:px-6">
          <div className="mx-auto flex max-w-[720px] flex-col items-center text-center">
            {profileFailed && !profile ? (
              <div className="flex min-h-[170px] flex-col items-center justify-center gap-3 text-faint">
                <AlertCircle size={26} />
                <p className="text-[12.5px] text-muted">
                  {t("browse.profile.failed")}
                </p>
                <button
                  type="button"
                  onClick={retryProfile}
                  className={`press inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-hairline px-3 text-[12px] font-medium text-ink transition-colors hover:border-line-hover ${FOCUS}`}
                >
                  <RefreshCw size={12} />
                  {t("action.retry")}
                </button>
              </div>
            ) : !profile ? (
              <ProfileHeroSkeleton />
            ) : (
              <>
                <span className="flex h-24 w-24 shrink-0 items-center justify-center overflow-hidden rounded-full border border-hairline bg-parchment md:h-28 md:w-28">
                  {profile.avatar_url ? (
                    <img
                      src={profile.avatar_url}
                      alt={displayName}
                      draggable={false}
                      loading="eager"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <span className="text-[20px] font-semibold text-muted">
                      {initials(displayName)}
                    </span>
                  )}
                </span>

                <div className="mt-3 flex max-w-full items-center justify-center gap-1.5">
                  <h3 className="truncate text-[20px] font-semibold tracking-[-0.02em] text-ink md:text-[22px]">
                    {displayName}
                  </h3>
                  {equippedBadge?.image_url && (
                    <img
                      src={equippedBadge.image_url}
                      alt={equippedBadge.name}
                      title={equippedBadge.name}
                      draggable={false}
                      className="h-6 w-6 shrink-0 object-contain"
                    />
                  )}
                </div>

                {profile.created_at && (
                  <p className="mt-1 text-[11.5px] text-faint">
                    {t("browse.profile.joined", {
                      date: formatDate(profile.created_at),
                    })}
                  </p>
                )}

                {stats && (
                  <div className="mt-4 flex items-stretch justify-center divide-x divide-line-soft">
                    <ProfileStat
                      value={stats.followers}
                      label={t("browse.profile.followers")}
                    />
                    <ProfileStat
                      value={stats.likes}
                      label={t("browse.profile.likes")}
                    />
                    <ProfileStat
                      value={stats.downloads}
                      label={t("browse.profile.downloads")}
                    />
                  </div>
                )}

                {profile.bio && (
                  <p className="mt-4 max-w-[560px] whitespace-pre-line text-center text-[12.5px] leading-relaxed text-body">
                    {profile.bio}
                  </p>
                )}

                {badges.length > 0 && (
                  <div className="mt-4 w-full max-w-[620px]">
                    <div className="flex items-center justify-between gap-2 px-1">
                      <span className="t-section">
                        {t("browse.profile.badges")}
                      </span>
                      {badges.length > BADGE_PREVIEW_COUNT && (
                        <button
                          type="button"
                          onClick={() => setShowAllBadges((v) => !v)}
                          aria-expanded={showAllBadges}
                          className={`press cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-medium text-action transition-colors hover:bg-action/10 ${FOCUS}`}
                        >
                          {showAllBadges
                            ? t("browse.profile.showFewer")
                            : t("browse.profile.showAll", { n: badges.length })}
                        </button>
                      )}
                    </div>
                    <ul className="mt-2 flex flex-wrap items-center justify-center gap-2">
                      {visibleBadges.map((badge, index) => (
                        <li
                          key={`${badge.name}-${index}`}
                          title={
                            badge.description
                              ? `${badge.name} — ${badge.description}`
                              : badge.name
                          }
                          className={`flex h-11 w-11 items-center justify-center rounded-full border bg-card/55 ${
                            badge.equipped
                              ? "border-action/45"
                              : "border-hairline"
                          }`}
                        >
                          {badge.image_url ? (
                            <img
                              src={badge.image_url}
                              alt={badge.name}
                              draggable={false}
                              loading="lazy"
                              className="h-8 w-8 object-contain"
                            />
                          ) : (
                            <span className="text-[11px] font-semibold text-muted">
                              {initials(badge.name)}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}
          </div>
        </section>

        <div className="px-4 pt-4 pb-6 md:px-6">
          {requestFailed && items.length === 0 ? (
            <div className="flex min-h-[220px] flex-col items-center justify-center gap-3 px-6 py-10 text-center text-faint">
              <ImageOff size={28} />
              <p className="text-[12.5px] text-muted">
                {t("browse.profile.imagesFailed")}
              </p>
              <button
                type="button"
                onClick={retryImages}
                className={`press inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-hairline px-3 text-[12px] font-medium text-ink transition-colors hover:border-line-hover ${FOCUS}`}
              >
                <RefreshCw size={12} />
                {t("action.retry")}
              </button>
            </div>
          ) : loading && items.length === 0 ? (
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
          ) : items.length === 0 ? (
            <div className="flex min-h-[220px] flex-col items-center justify-center gap-2 px-6 py-10 text-center text-faint">
              <ImageOff size={28} />
              <p className="text-[12.5px] text-muted">
                {t("browse.profile.empty")}
              </p>
              <p className="text-[11.5px]">{t("browse.profile.emptyHint")}</p>
              {filtersDirty && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className={`press mt-1 inline-flex h-8 cursor-pointer items-center rounded-full border border-hairline px-3 text-[12px] font-medium text-ink transition-colors hover:border-line-hover ${FOCUS}`}
                >
                  {t("browse.filter.reset")}
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4 xl:grid-cols-4">
              {items.map((image, index) => {
                const reactionKey = `image:${image.id}`;
                return (
                  <ProfileCard
                    key={`${image.id}-${imageAssetKey(image.full_url || image.url)}`}
                    image={image}
                    eager={index < 4}
                    reaction={reactions[reactionKey] ?? null}
                    busy={Boolean(reactionBusy[reactionKey])}
                    heartDelta={heartDeltas[reactionKey] ?? 0}
                    onReactImage={onReactImage}
                    onOpenImage={onOpenImage}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function initials(name: string): string {
  const clean = name.replace(/[^a-zA-Z0-9]+/g, "");
  return (clean.slice(0, 2) || "Ci").toUpperCase();
}

function ProfileStat({ value, label }: { value: number; label: string }) {
  return (
    <div className="flex min-w-[78px] flex-col items-center px-4 sm:min-w-[96px] sm:px-6">
      <span
        title={value.toLocaleString()}
        className="text-[17px] leading-none font-semibold tracking-[-0.01em] text-ink tabular-nums"
      >
        {compactCount(value)}
      </span>
      <span className="mt-1.5 text-[11px] text-faint">{label}</span>
    </div>
  );
}

function ProfileHeroSkeleton() {
  return (
    <div
      className="flex min-h-[170px] flex-col items-center justify-center gap-3"
      aria-hidden
    >
      <div className="browse-skeleton h-24 w-24 rounded-full md:h-28 md:w-28" />
      <div className="browse-skeleton h-4 w-36 rounded-full" />
      <div className="browse-skeleton h-3 w-24 rounded-full" />
      <div className="mt-1 flex items-center gap-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="browse-skeleton h-9 w-20 rounded-[10px]" />
        ))}
      </div>
    </div>
  );
}

function FilterGroup({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section className="mb-3 last:mb-0">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className="text-[10.5px] leading-none font-semibold tracking-[0.14em] text-faint uppercase">
          {title}
        </h3>
        {count !== undefined && count > 0 && (
          <span className="inline-flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-action/12 px-1.5 text-[10px] font-semibold tabular-nums text-action">
            {count}
          </span>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </section>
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
      className={`press inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] transition-colors duration-150 ${FOCUS} ${
        active
          ? "border-action/50 bg-action/12 font-semibold text-action"
          : "border-hairline bg-canvas/45 font-medium text-muted hover:border-line-hover hover:bg-parchment hover:text-ink"
      }`}
    >
      {active ? (
        <Check size={11} strokeWidth={3} className="shrink-0" aria-hidden />
      ) : (
        icon
      )}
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

function ProfileCard({
  image,
  eager,
  reaction,
  busy,
  heartDelta,
  onReactImage,
  onOpenImage,
}: {
  image: BrowseImage;
  eager: boolean;
  reaction: BuzzReaction | null;
  busy: boolean;
  heartDelta: number;
  onReactImage: (imageId: number, reaction: BuzzReaction) => void;
  onOpenImage: (image: BrowseImage) => void;
}) {
  const { t, formatDate } = useI18n();
  const isVideo = image.media_type === "video";
  const backdrop = image.thumbnail_url || image.url || image.display_url;
  const heartActive = reaction === "Heart";
  const rich = image.id > 0;
  const hearts = Math.max(0, image.stats.hearts + heartDelta);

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
        <div className="absolute inset-0 flex items-center justify-center">
          {isVideo ? (
            <>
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
              {rich && (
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
            </>
          ) : (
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
                eager={eager}
              />
            </button>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {image.base_model && (
            <span className="truncate text-[11px] font-medium text-muted">
              {image.base_model}
            </span>
          )}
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
