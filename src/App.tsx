import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ImageDown } from "lucide-react";
import { I18nProvider, useI18n, type DictKey } from "./i18n";
import { api, setLibraryDir } from "./lib/api";
import { closeDetachedExplore, initialView, isDetachedExplore } from "./lib/exploreWindow";
import {
  detailTitle,
  openCardDetailWindow,
  openLoraDetailWindow,
  parseDetachedDetailTarget,
} from "./lib/detailWindow";
import { DetachedDetail } from "./components/DetachedDetail";
import { notifyShelfChanged, onShelfChanged } from "./lib/shelfSync";
import { isLoraKind, type DownloadTask } from "./lib/downloads";
import { useDownloads } from "./lib/useDownloads";
import { refreshLoraShelfIndex } from "./lib/loraShelfIndex";
import type {
  AppSettings,
  CardDetail as CardDetailData,
  CardStyle,
  CardSummary,
  CivitaiImport,
  CivitaiLoraImport,
  DarkVariant,
  DuplicateHit,
  GroupInfo,
  Lang,
  LibraryPaths,
  ListFilter,
  LoraDetail as LoraDetailData,
  LoraSummary,
  Mode,
  Sort,
  StagedImage,
  TagCount,
  Theme,
} from "./lib/types";
import { TopBar } from "./components/TopBar";
import { FilterBar } from "./components/FilterBar";
import { CardGrid, CARD_DRAG_TYPE } from "./components/Grid";
import { LoraGrid } from "./components/LoraGrid";
import { ExploreCardGrid, ExploreLoraGrid } from "./components/ExploreGrid";
import { LoraFamilyDialog } from "./components/LoraFamilyDialog";
import {
  detectFamilies,
  isFamilyDismissed,
  readDismissedFamilies,
  readGroupedFamilies,
  writeDismissedFamilies,
  writeGroupedFamilies,
  type FamilyDismiss,
  type FamilyOffer,
} from "./lib/loraFamilies";
import { BootLoader } from "./components/BootLoader";
import { EmptyState } from "./components/EmptyState";
import { CardDetail } from "./components/CardDetail";
import { LoraDetail } from "./components/LoraDetail";
import { LoraShelfEditor } from "./components/LoraShelfEditor";
import { Editor } from "./components/Editor";
import { DraftShelf } from "./components/DraftShelf";
import { ImportDialog } from "./components/ImportDialog";
import {
  ImportReceipts,
  type ImportReceipt,
} from "./components/ImportReceipts";
import { importErrorToKey, type ImportJob } from "./components/ImportJobs";
import { SettingsDialog } from "./components/SettingsDialog";
import { LoraScanDialog } from "./components/LoraScanDialog";
import { LoraScanStatusChip } from "./components/LoraScanStatusChip";
import { LoraUpdateMenu } from "./components/LoraUpdateMenu";
import { useLoraScan } from "./lib/useLoraScan";
import { forgetLoraUpdate, useLoraUpdatesSync } from "./lib/loraUpdates";
import { lorasSubdir } from "./lib/loraScan";
import { UpdateDialog } from "./components/UpdateDialog";
import { GroupsPanel } from "./components/GroupsPanel";
import { ConfirmDeleteButton } from "./components/ConfirmDeleteButton";
import { TagsDialog } from "./components/TagsDialog";
import { ToastProvider, useToast } from "./components/Toasts";
import { ScrollRail } from "./components/ScrollRail";
import { ScrollTopButton } from "./components/ScrollTopButton";
import { DuplicateDialog } from "./components/DuplicateDialog";
import { MissingPromptDialog } from "./components/MissingPromptDialog";
import { CivitaiBrowser } from "./components/CivitaiBrowser";
import {
  CivitaiModelPreview,
  type ModelPreviewTarget,
} from "./components/CivitaiModelPreview";
import {
  parseCivitaiImageUrl,
  parseCivitaiModelUrl,
  type BrowseDomain,
  type BrowseImportOutcome,
} from "./lib/civitaiBrowse";
import { CornerDownRight, ListChecks, X } from "lucide-react";
import {
  applyTheme,
  cardStyleFromStorage,
  darkVariantFromStorage,
  onSystemThemeChange,
  themeFromStorage,
} from "./lib/theme";
import { shortcutKey } from "./lib/platform";
import { flushCardSize, initCardSize, setCardSizePersister } from "./lib/cardSize";
import {
  collapseStoredDrafts,
  deleteStoredDraft,
  readLoraDrafts,
  readPromptDrafts,
  useDraftCount,
  type AnyStoredDraft,
} from "./lib/drafts";
import { useUpdateCheck } from "./lib/useUpdateCheck";
import {
  jumpScroll,
  resetSmoothScroll,
  scrollToTop,
  setSmoothScrollEnabled,
  useSmoothScroll,
  useSmoothScrollEnabled,
} from "./lib/smoothScroll";

// CivitAI links for clipboard auto-import, mirroring the Rust link parsers:
// image/post links feed the prompt shelf, model links the lora shelf. The
// whole URL is kept — slug, `?modelVersionId=…` (the exact version the user is
// looking at) and post params — while the digit boundary still keeps trailing
// text ("…/123abc") from matching.
const CIVITAI_ITEM_LINK =
  /(?:https?:\/\/)?(?:www\.)?civitai\.(?:com|red)\/(?:images|posts)\/\d+(?![A-Za-z0-9_])[^\s"'<>]*/i;
const CIVITAI_MODEL_LINK =
  /(?:https?:\/\/)?(?:www\.)?civitai\.(?:com|red)\/models\/\d+(?![A-Za-z0-9_])[^\s"'<>]*/i;

/** A clipboard link may be glued to prose punctuation: "(https://…/123)." */
function matchCivitaiLink(text: string, re: RegExp): string | null {
  return text.match(re)?.[0].replace(/[)\]}>.,;!]+$/, "") ?? null;
}

/** Temp images of drafts dropped by single-draft mode or settings changes. */
function discardDroppedDrafts(dropped: AnyStoredDraft[]) {
  for (const draft of dropped) {
    for (const p of draft.data.images) {
      void api.discardTemp(p).catch(() => undefined);
    }
  }
}

/** The slot an item occupies when nothing is pinned — where an unpinned item
 * belongs, rather than the row it was floated to. */
type ShelfOrder = Map<string, number>;

function orderOf<T extends { id: string }>(items: T[]): ShelfOrder {
  const order: ShelfOrder = new Map();
  items.forEach((item, i) => order.set(item.id, i));
  return order;
}

/** The shelf a list would have without pins. The backend floats pinned rows to
 * the top, so the indices it returns are *not* home slots: after a reload a
 * pinned item would "return" to the row it was floated to. Every key the query
 * sorts by is on the summary, so the unpinned order is rebuilt here from the
 * active sort. The two "depth" orders read a weight the summary cannot carry on
 * its own (lora version counts are a property of the whole shelf), so callers
 * pass the accessor in — the backend has no SQL order for them and returns the
 * list newest-first, which this rebuild replaces. */
function homeOrder<
  T extends { id: string; rating: number; created_at: string },
>(items: T[], sort: Sort, weight?: (item: T) => number): ShelfOrder {
  const byDate = (a: T, b: T) =>
    a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0;
  const compare =
    sort === "oldest"
      ? (a: T, b: T) => -byDate(a, b)
      : sort === "rating"
        ? (a: T, b: T) => b.rating - a.rating || byDate(a, b)
        : (sort === "variants" || sort === "versions") && weight
          ? (a: T, b: T) => weight(b) - weight(a) || byDate(a, b)
          : byDate;
  return orderOf([...items].sort(compare));
}

/** A pin flips optimistically and is written in the background. A shelf load
 * that was already in flight when the chip flipped comes back with the old
 * flag, so the pending write is replayed over the fetched list instead of
 * undoing the click. */
type PendingPin = { pinned: boolean; token: number };

function applyPendingPins<T extends { id: string; pinned: boolean }>(
  items: T[],
  pending: Map<string, PendingPin>,
): T[] {
  if (pending.size === 0) return items;
  return items.map((item) => {
    const pin = pending.get(item.id);
    return pin && pin.pinned !== item.pinned
      ? { ...item, pinned: pin.pinned }
      : item;
  });
}

/** Optimistic shelf order: pinned items float to the top while everything else
 * returns to the slot the active sort gives it. Sorting by the remembered slot
 * (and not by the current array) is what lets an unpinned item travel back down
 * to its own place. */
function pinnedFirst<T extends { id: string; pinned: boolean }>(
  items: T[],
  order: ShelfOrder,
): T[] {
  const slot = (item: T) => order.get(item.id) ?? Number.MAX_SAFE_INTEGER;
  return [...items].sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || slot(a) - slot(b),
  );
}

/** A pin reorders the grid right under the cursor, and two things then pull the
 * shelf up with it: the focused tile (WebKit scrolls a focused node back into
 * view) and Chromium anchoring the scroll to the tile that just left the
 * viewport. Hold the view still across the commit, put keyboard focus back
 * without scrolling, and undo any scroll the engine performed anyway. */
function holdView(container: HTMLElement | null, fn: () => void) {
  const active = document.activeElement;
  const keep =
    active instanceof HTMLElement && active !== document.body ? active : null;
  const top = container?.scrollTop ?? 0;
  // Stop any in-flight smooth motion first so it cannot fight the restore.
  resetSmoothScroll(container);
  keep?.blur();
  fn();
  requestAnimationFrame(() => {
    if (keep?.isConnected) keep.focus({ preventScroll: true });
    if (container && Math.abs(container.scrollTop - top) > 1) {
      jumpScroll(container, top);
    }
  });
}

/** A pin is two beats: the tile gilds and lifts where it stands, then it flies
 * to the top. The gap between them is one timeout — never a refetch. */
const PIN_BLOOM_MS = 240;

function Shell() {
  const { t, lang, setLang } = useI18n();
  const { toast } = useToast();

  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [paths, setPaths] = useState<LibraryPaths | null>(null);
  const [cards, setCards] = useState<CardSummary[]>([]);
  const [tags, setTags] = useState<TagCount[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const [query, setQuery] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [matchAllTags, setMatchAllTags] = useState(false);
  // Each shelf remembers its own order: "most variants" cannot be honoured on
  // the lora shelf (and "most versions" cannot on the prompt shelf), so the two
  // states stay independent instead of being clamped on every mode flip.
  const [promptSort, setPromptSort] = useState<Sort>("newest");
  const [loraSort, setLoraSort] = useState<Sort>("newest");
  // Model filter selections per shelf (base model families).
  const [promptModels, setPromptModels] = useState<string[]>([]);
  const [loraModels, setLoraModels] = useState<string[]>([]);
  const [cardModelOptions, setCardModelOptions] = useState<TagCount[]>([]);
  const [loraModelOptions, setLoraModelOptions] = useState<TagCount[]>([]);

  const [theme, setTheme] = useState<Theme>(themeFromStorage);
  const [darkVariant, setDarkVariant] = useState<DarkVariant>(darkVariantFromStorage);
  // Card language is a shelf preference, not a theme: it rides the same
  // localStorage mirror so the wall paints its final shape before settings land.
  const [cardStyle, setCardStyle] = useState<CardStyle>(cardStyleFromStorage);
  // Smooth scrolling is an opt-in preference, mirrored to localStorage by its
  // controller so the first scroll after a restart already behaves the same.
  const smoothScroll = useSmoothScrollEnabled();

  useEffect(() => {
    applyTheme(theme, darkVariant);
    window.localStorage.setItem("ps-theme", theme);
    window.localStorage.setItem("ps-dark-variant", darkVariant);
  }, [theme, darkVariant]);

  useEffect(() => {
    window.localStorage.setItem("ps-card-style", cardStyle);
  }, [cardStyle]);

  useEffect(() => {
    if (theme !== "system") return;
    return onSystemThemeChange(() => applyTheme("system", darkVariant));
  }, [theme, darkVariant]);

  // ---------------------------------------------------------------- groups

  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [groupsReady, setGroupsReady] = useState(false);
  const [groupId, setGroupId] = useState<string>(
    () => window.localStorage.getItem("ps-group") ?? "",
  );
  const [groupsOpen, setGroupsOpen] = useState(false);

  // ---------------------------------------------------------------- selection

  const [selectMode, setSelectMode] = useState(false);
  const [selection, setSelection] = useState<string[]>([]);
  // armed state for the bulk-delete action in the floating selection bar
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);

  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CardDetailData | null>(null);
  // active prompt page in the detail view: 0 = main prompt, n = variant n-1.
  // Shared with CardDetail so both the footer button and ⌘C copy the open page.
  const [detailPromptIdx, setDetailPromptIdx] = useState(0);
  // Text the prompt pager is showing instead of the stored page (a live
  // translation). It lives here so the global ⌘C shortcut copies what is on
  // screen; the original text in the card is never modified.
  const [promptOverride, setPromptOverride] = useState<{ cardId: string; idx: number; text: string } | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorCard, setEditorCard] = useState<CardDetailData | null>(null);
  // Which saved draft the open new-card editor is bound to; null = fresh one.
  const [editorDraftId, setEditorDraftId] = useState<string | null>(null);
  // Bumped to remount the editor blank (New draft) without closing the dialog.
  const [editorSession, setEditorSession] = useState(0);
  const [staged, setStaged] = useState<StagedImage[]>([]);

  // The Explore view is a separate room, not an overlay: it replaces the whole
  // shelf while it is open and keeps its own header, filters and scroll.
  const [view, setView] = useState<"shelf" | "browse">(initialView);
  // The model card stacked over PromptShelf when a LoRA link is opened in-app.
  const [modelPreview, setModelPreview] = useState<ModelPreviewTarget | null>(
    null,
  );
  // A tag picked on that card hands over to Explore's model search.
  const [browseTagFocus, setBrowseTagFocus] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  // duplicate warning state for the CivitAI import flow; pendingDup keeps the
  // interrupted import — just the job when the link wasn't fetched yet, or the
  // full fetched result — so "continue" can resume without a second download
  const [dupHits, setDupHits] = useState<DuplicateHit[] | null>(null);
  const pendingDup = useRef<{
    jobId: string;
    url: string;
    pre: CivitaiImport | null;
  } | null>(null);
  // promptless CivitAI pages: the import is parked with just its remote
  // preview — nothing is downloaded until the user keeps the photo
  const [missingPrompt, setMissingPrompt] = useState<CivitaiImport | null>(null);
  const [noPromptSaving, setNoPromptSaving] = useState(false);
  const pendingNoPrompt = useRef<{
    jobId: string;
    url: string;
    pre: CivitaiImport;
  } | null>(null);
  // background CivitAI imports: every submitted link parks a placeholder tile
  // in the grid until it lands on a card or fails — several run at once
  const [jobs, setJobs] = useState<ImportJob[]>([]);
  const jobSeq = useRef(0);
  // floating confirmations for auto-imported cards (photo + prompt head;
  // undo appears on hover), newest first
  const [receipts, setReceipts] = useState<ImportReceipt[]>([]);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanPreferredDir, setScanPreferredDir] = useState<string | null>(null);
  // Which settings section to reveal when the dialog opens (the card's
  // "translation isn't set up" bubble lands on the translation row).
  const [settingsFocus, setSettingsFocus] = useState<"translation" | "civitai" | "downloads" | null>(null);
  const [dragging, setDragging] = useState(false);

  // ---------------------------------------------------------------- updates

  // One shared availability state: the logo badge and the settings dialog
  // both read from the same hook.
  const update = useUpdateCheck();
  const [updateOpen, setUpdateOpen] = useState(false);

  // The background check runs once per launch, gated on the stored toggle;
  // it defers itself (grace period + idle), so this only decides "if".
  useEffect(() => {
    if (settings) update.runBackgroundCheck(settings.update_auto_check);
    // runBackgroundCheck is stable and self-guards against double runs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings]);

  // ---------------------------------------------------------------- lora shelf

  // The logo toggles between the two shelves. Both have parallel state: grid,
  // tags, groups, detail, editor, imports and receipts — the prompt flows are
  // untouched, the lora flows mirror them.
  const [mode, setMode] = useState<Mode>(() =>
    window.localStorage.getItem("ps-mode") === "lora" ? "lora" : "prompt",
  );

  // The order on screen belongs to the active shelf; the TopBar reads this pair.
  const sort = mode === "prompt" ? promptSort : loraSort;
  const setSort = mode === "prompt" ? setPromptSort : setLoraSort;
  const models = mode === "prompt" ? promptModels : loraModels;
  const setModels = mode === "prompt" ? setPromptModels : setLoraModels;
  const modelOptions = mode === "prompt" ? cardModelOptions : loraModelOptions;

  // Local "New card / New lora" drafts. In the optional shelf layout the
  // FilterBar gains a Show drafts button while the active shelf has one; the
  // shelf then swaps to a drafts-only view instead of the normal grid.
  const [shelfDrafts, setShelfDrafts] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("ps-shelf-drafts") === "1";
    } catch {
      return false;
    }
  });
  const [draftsView, setDraftsView] = useState(false);
  const promptDraftCount = useDraftCount("prompt");
  const loraDraftCount = useDraftCount("lora");
  const activeDraftCount = mode === "prompt" ? promptDraftCount : loraDraftCount;

  useEffect(() => {
    try {
      window.localStorage.setItem("ps-shelf-drafts", shelfDrafts ? "1" : "0");
    } catch {
      /* storage may be unavailable in a restricted webview */
    }
  }, [shelfDrafts]);

  // Saving or discarding the last draft empties the drafts view; turning the
  // shelf option off collapses it as well.
  useEffect(() => {
    if (draftsView && (!shelfDrafts || activeDraftCount === 0)) setDraftsView(false);
  }, [draftsView, shelfDrafts, activeDraftCount]);

  const [loras, setLoras] = useState<LoraSummary[]>([]);
  const [loraTags, setLoraTags] = useState<TagCount[]>([]);

  const [loraGroups, setLoraGroups] = useState<GroupInfo[]>([]);
  const [loraGroupsReady, setLoraGroupsReady] = useState(false);
  const [loraGroupId, setLoraGroupId] = useState<string>(
    () => window.localStorage.getItem("ps-lora-group") ?? "",
  );

  const [loraDetailId, setLoraDetailId] = useState<string | null>(null);
  const [loraDetail, setLoraDetail] = useState<LoraDetailData | null>(null);

  const [loraEditorOpen, setLoraEditorOpen] = useState(false);
  const [loraDraftId, setLoraDraftId] = useState<string | null>(null);
  const [loraEditorSession, setLoraEditorSession] = useState(0);
  const [loraStaged, setLoraStaged] = useState<StagedImage[]>([]);

  const [loraJobs, setLoraJobs] = useState<ImportJob[]>([]);
  const loraJobSeq = useRef(0);
  const [loraDupHits, setLoraDupHits] = useState<DuplicateHit[] | null>(null);
  const loraPendingDup = useRef<{
    jobId: string;
    url: string;
    pre: CivitaiLoraImport | null;
  } | null>(null);
  const [loraReceipts, setLoraReceipts] = useState<ImportReceipt[]>([]);

  // ------------------------------------------------------- lora families
  // Same lora kept in several versions / for several base models can be
  // folded into a single deck tile. Both decisions live in localStorage, so a
  // group survives a restart and a declined offer stays declined until the
  // set of variants actually changes.
  const [familyGrouped, setFamilyGrouped] =
    useState<string[]>(readGroupedFamilies);
  const [familyDismissed, setFamilyDismissed] =
    useState<FamilyDismiss[]>(readDismissedFamilies);
  const [familyOpenId, setFamilyOpenId] = useState<string | null>(null);

  // Family detection runs on the currently visible loras, so a search or tag
  // filter naturally narrows both the offer and the deck to what's on screen.
  const detectedFamilies = useMemo(
    () => (mode === "lora" ? detectFamilies(loras) : []),
    [loras, mode],
  );
  const groupedFamilies = useMemo(
    () => detectedFamilies.filter((f) => familyGrouped.includes(f.id)),
    [detectedFamilies, familyGrouped],
  );
  const pendingFamilies = useMemo(
    () =>
      detectedFamilies.filter(
        (f) =>
          !familyGrouped.includes(f.id) && !isFamilyDismissed(f, familyDismissed),
      ),
    [detectedFamilies, familyGrouped, familyDismissed],
  );
  const openFamily = groupedFamilies.find((f) => f.id === familyOpenId) ?? null;

  // A declined family keeps its offer on the lora page itself — the header
  // suggestion is gone, but the decision is never buried.
  const declinedFamilies = useMemo(
    () =>
      detectedFamilies.filter(
        (f) =>
          !familyGrouped.includes(f.id) && isFamilyDismissed(f, familyDismissed),
      ),
    [detectedFamilies, familyGrouped, familyDismissed],
  );
  const detailFamilyOffer: FamilyOffer | null = useMemo(() => {
    if (!loraDetailId) return null;
    const family = declinedFamilies.find((f) =>
      f.members.some((m) => m.id === loraDetailId),
    );
    if (!family) return null;
    return {
      id: family.id,
      count: family.members.length,
      reason: family.reason,
    };
  }, [declinedFamilies, loraDetailId]);

  // refs for stable listeners
  const scrollRef = useRef<HTMLElement | null>(null);
  // Lenis drives the shelf scroller while the toggle is on; it detaches while
  // Explore is on screen so the two feeds never share an instance.
  useSmoothScroll(scrollRef, view === "shelf");
  // The drafts room opens at its top instead of inheriting the shelf offset.
  useEffect(() => {
    if (draftsView) scrollToTop(scrollRef.current);
  }, [draftsView]);
  // the shelf's unpinned ordering, kept as the home slot of every card and lora
  const cardOrderRef = useRef<ShelfOrder>(new Map());
  const loraOrderRef = useRef<ShelfOrder>(new Map());
  // pin writes that have not settled yet, so a list response cannot undo them
  const pendingCardPins = useRef<Map<string, PendingPin>>(new Map());
  const pendingLoraPins = useRef<Map<string, PendingPin>>(new Map());
  const pinToken = useRef(0);
  const editorOpenRef = useRef(false);
  const stagedRef = useRef<StagedImage[]>([]);
  const detailOpenRef = useRef(false);
  const detailIdRef = useRef<string | null>(null);
  const loraDetailOpenRef = useRef(false);
  const cardsRef = useRef<CardSummary[]>([]);
  const filterEmptyRef = useRef(false);
  const groupsOpenRef = useRef(false);
  const selectModeRef = useRef(false);

  const loraStagedRef = useRef<StagedImage[]>([]);
  const loraEditorOpenRef = useRef(false);
  const modeRef = useRef<Mode>(mode);

  useEffect(() => {
    editorOpenRef.current = editorOpen;
  }, [editorOpen]);
  useEffect(() => {
    stagedRef.current = staged;
  }, [staged]);
  useEffect(() => {
    detailOpenRef.current = detailId !== null;
    detailIdRef.current = detailId;
  }, [detailId]);
  useEffect(() => {
    loraDetailOpenRef.current = loraDetailId !== null;
  }, [loraDetailId]);
  useEffect(() => {
    cardsRef.current = cards;
  }, [cards]);
  const lorasRef = useRef<LoraSummary[]>([]);
  useEffect(() => {
    lorasRef.current = loras;
  }, [loras]);
  useEffect(() => {
    groupsOpenRef.current = groupsOpen;
  }, [groupsOpen]);
  useEffect(() => {
    selectModeRef.current = selectMode;
  }, [selectMode]);

  useEffect(() => {
    loraStagedRef.current = loraStaged;
  }, [loraStaged]);
  useEffect(() => {
    loraEditorOpenRef.current = loraEditorOpen;
  }, [loraEditorOpen]);
  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  /** Clicking the Prompt‹Shelf› logo flips the shelf; everything that mode
   * owns is reset so the other shelf comes up clean. */
  const toggleMode = useCallback(() => {
    setMode((m) => {
      const next: Mode = m === "prompt" ? "lora" : "prompt";
      window.localStorage.setItem("ps-mode", next);
      return next;
    });
  }, []);

  // A text query is shelf-wide: the backend ignores group_id while `q` is
  // set, so every grid labels each result's group while searching.
  const searching = debouncedQ.trim() !== "";

  // "With workflow" narrows the prompt shelf like a filter, even though it is
  // chosen in the sort menu — an empty result must read as "nothing matched".
  const anyFilter =
    searching ||
    selectedTags.length > 0 ||
    models.length > 0 ||
    (mode === "prompt" && sort === "workflow");

  const clearFilters = useCallback(() => {
    setSelectedTags([]);
    setQuery("");
    setDebouncedQ("");
    if (mode === "prompt") setPromptModels([]);
    else setLoraModels([]);
    if (sort === "workflow") setSort("newest");
  }, [mode, sort, setSort]);

  // ---------------------------------------------------------------- load

  const loadMeta = useCallback(async () => {
    try {
      const [s, p] = await Promise.all([
        api.getSettings(),
        api.getLibraryPaths(),
      ]);
      setSettings(s);
      setPaths(p);
      setLibraryDir(p.data_dir);
      setLang(s.lang);
      window.localStorage.setItem("ps-lang", s.lang);
      setTheme(s.theme);
      setDarkVariant(s.dark_variant ?? "classic");
      setCardStyle(s.card_style === "explore" ? "explore" : "classic");
      window.localStorage.setItem("ps-theme", s.theme);
      window.localStorage.setItem("ps-dark-variant", s.dark_variant ?? "classic");
      window.localStorage.setItem("ps-card-style", s.card_style === "explore" ? "explore" : "classic");
      const shelfDraftsOn = Boolean(s.shelf_drafts);
      setShelfDrafts(shelfDraftsOn);
      window.localStorage.setItem("ps-shelf-drafts", shelfDraftsOn ? "1" : "0");
      if (!shelfDraftsOn) {
        discardDroppedDrafts([
          ...collapseStoredDrafts("prompt"),
          ...collapseStoredDrafts("lora"),
        ]);
      }
      initCardSize(s.card_size);
      setSmoothScrollEnabled(Boolean(s.smooth_scroll));
    } catch {
      setLoadError(true);
    }
  }, [setLang]);

  const loadCards = useCallback(async () => {
    const q = debouncedQ.trim();
    const filter: ListFilter = {
      q: q || null,
      tags: selectedTags,
      match_all_tags: matchAllTags,
      min_rating: 0,
      sort: promptSort,
      // A text query is shelf-wide; the group only scopes browsing and tags.
      group_id: q ? null : groupId || null,
      models: promptModels,
    };
    try {
      const [fetched, tagList, modelList] = await Promise.all([
        api.listCards(filter),
        api.listTags(),
        api.listCardModels(),
      ]);
      setCardModelOptions(modelList);
      // Drop selections whose model disappeared (last card edited/deleted).
      setPromptModels((prev) => {
        const next = prev.filter((m) =>
          modelList.some((o) => o.name.toLowerCase() === m.toLowerCase()),
        );
        return next.length === prev.length ? prev : next;
      });
      const pinned = applyPendingPins(fetched, pendingCardPins.current);
      // "With workflow" is a view the backend has no order for: it returns the
      // shelf newest-first, and only cards carrying a ComfyUI graph survive.
      // Pinning, home slots and the tile count all use the narrowed list.
      const list =
        promptSort === "workflow"
          ? pinned.filter((card) => card.workflow)
          : pinned;
      const order = homeOrder(list, promptSort, (card) => card.variant_count);
      cardOrderRef.current = order;
      setCards(pinnedFirst(list, order));
      setTags(tagList);
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [debouncedQ, groupId, selectedTags, matchAllTags, promptSort, promptModels]);

  const loadGroups = useCallback(async () => {
    try {
      const list = await api.listGroups();
      setGroups(list);
      setGroupsReady(true);
    } catch {
      /* the grid will surface library errors */
    }
  }, []);

  const loadLoraGroups = useCallback(async () => {
    try {
      const list = await api.listLoraGroups();
      setLoraGroups(list);
      setLoraGroupsReady(true);
    } catch {
      /* the grid will surface library errors */
    }
  }, []);

  const loadLoras = useCallback(async () => {
    const q = debouncedQ.trim();
    const filter: ListFilter = {
      q: q || null,
      tags: selectedTags,
      match_all_tags: matchAllTags,
      min_rating: 0,
      sort: loraSort,
      // A text query is shelf-wide; the group only scopes browsing and tags.
      group_id: q ? null : loraGroupId || null,
      models: loraModels,
    };
    try {
      const [fetched, tagList, modelList] = await Promise.all([
        api.listLoras(filter),
        api.listLoraTags(),
        api.listLoraModels(),
        refreshLoraShelfIndex(),
      ]);
      setLoraModelOptions(modelList);
      setLoraModels((prev) => {
        const next = prev.filter((m) =>
          modelList.some((o) => o.name.toLowerCase() === m.toLowerCase()),
        );
        return next.length === prev.length ? prev : next;
      });
      const list = applyPendingPins(fetched, pendingLoraPins.current);
      // "Most versions" is a property of the whole shelf, not of one row: a
      // lora's weight is the number of distinct variants of that model, the
      // same set the family deck is folded from. A lone lora counts as one.
      const versions =
        loraSort === "versions" ? new Map<string, number>() : null;
      if (versions) {
        for (const family of detectFamilies(list)) {
          for (const member of family.members) {
            versions.set(member.id, family.members.length);
          }
        }
      }
      const order = homeOrder(list, loraSort, (lora) => versions?.get(lora.id) ?? 1);
      loraOrderRef.current = order;
      setLoras(pinnedFirst(list, order));
      setLoraTags(tagList);
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [debouncedQ, loraGroupId, selectedTags, matchAllTags, loraSort, loraModels]);

  // Keep update results in step with the backend manager for the whole session.
  useLoraUpdatesSync();

  // The detached Explore window imports into the same library; refresh the
  // shelf here as soon as it reports a new card or LoRA.
  const shelfRefreshRef = useRef({ loadCards, loadLoras });
  shelfRefreshRef.current = { loadCards, loadLoras };
  useEffect(() => {
    if (isDetachedExplore) return;
    return onShelfChanged((kind) => {
      if (kind === "cards") void shelfRefreshRef.current.loadCards();
      else void shelfRefreshRef.current.loadLoras();
    });
  }, []);

  // Folder scan runs in the background: the hook owns live progress for the
  // toolbar chip and refreshes the shelf whenever an import adds models.
  const scanOpenRef = useRef(false);
  scanOpenRef.current = scanOpen;
  const loraScan = useLoraScan((state) => {
    void loadLoras();
    void loadLoraGroups();
    void loadMeta();
    if (!scanOpenRef.current) {
      toast(t("loraScan.finishedToast", { n: state.done }));
    }
  });

  const openScan = useCallback((preferred?: string | null) => {
    setScanPreferredDir(preferred?.trim() ? preferred : null);
    setScanOpen(true);
  }, []);

  /** Pinning never touches the shelf data: the tile flips its gild state, the
   * grid slides it into the new slot with a layout spring, and the write goes
   * out in the background. No refetch means no re-mount, no lost images and no
   * scroll jump; a failed write simply puts the tile back. */
  const toggleCardPin = useCallback((id: string, pinned: boolean) => {
    setCards((prev) => prev.map((c) => (c.id === id ? { ...c, pinned } : c)));
    // unpinning needs no bloom — the card can slide back right away
    const settle = () =>
      holdView(scrollRef.current, () =>
        setCards((prev) => pinnedFirst(prev, cardOrderRef.current)),
      );
    if (pinned) window.setTimeout(settle, PIN_BLOOM_MS);
    else settle();
    const token = ++pinToken.current;
    pendingCardPins.current.set(id, { pinned, token });
    const release = () => {
      if (pendingCardPins.current.get(id)?.token === token) {
        pendingCardPins.current.delete(id);
      }
    };
    void api.setCardPinned(id, pinned).then(release, () => {
      release();
      holdView(scrollRef.current, () =>
        setCards((prev) =>
          pinnedFirst(
            prev.map((c) => (c.id === id ? { ...c, pinned: !pinned } : c)),
            cardOrderRef.current,
          ),
        ),
      );
    });
  }, []);

  const toggleLoraPin = useCallback((id: string, pinned: boolean) => {
    setLoras((prev) => prev.map((l) => (l.id === id ? { ...l, pinned } : l)));
    const settle = () =>
      holdView(scrollRef.current, () =>
        setLoras((prev) => pinnedFirst(prev, loraOrderRef.current)),
      );
    if (pinned) window.setTimeout(settle, PIN_BLOOM_MS);
    else settle();
    const token = ++pinToken.current;
    pendingLoraPins.current.set(id, { pinned, token });
    const release = () => {
      if (pendingLoraPins.current.get(id)?.token === token) {
        pendingLoraPins.current.delete(id);
      }
    };
    void api.setLoraPinned(id, pinned).then(release, () => {
      release();
      holdView(scrollRef.current, () =>
        setLoras((prev) =>
          pinnedFirst(
            prev.map((l) => (l.id === id ? { ...l, pinned: !pinned } : l)),
            loraOrderRef.current,
          ),
        ),
      );
    });
  }, []);

  /** A family is one shelf entry, so pinning it pins every variant: the deck
   * tile then floats to the top exactly like a single pinned lora. */
  const toggleFamilyPin = useCallback(
    (memberIds: string[], pinned: boolean) => {
      const ids = new Set(memberIds);
      const token = ++pinToken.current;
      for (const id of memberIds) {
        pendingLoraPins.current.set(id, { pinned, token });
      }
      const release = () => {
        for (const id of memberIds) {
          if (pendingLoraPins.current.get(id)?.token === token) {
            pendingLoraPins.current.delete(id);
          }
        }
      };
      holdView(scrollRef.current, () => {
        setLoras((prev) =>
          pinnedFirst(
            prev.map((l) => (ids.has(l.id) ? { ...l, pinned } : l)),
            loraOrderRef.current,
          ),
        );
      });
      void Promise.all(
        memberIds.map((id) => api.setLoraPinned(id, pinned)),
      ).then(release, () => {
        release();
        holdView(scrollRef.current, () => {
          setLoras((prev) =>
            pinnedFirst(
              prev.map((l) => (ids.has(l.id) ? { ...l, pinned: !pinned } : l)),
              loraOrderRef.current,
            ),
          );
        });
      });
    },
    [],
  );

  // keep groupId valid (e.g. the group was deleted or the library was replaced)
  useEffect(() => {
    if (!groupsReady || groups.length === 0) return;
    if (groups.some((g) => g.id === groupId)) return;
    const def = groups.find((g) => g.is_default) ?? groups[0];
    setGroupId(def.id);
    window.localStorage.setItem("ps-group", def.id);
  }, [groups, groupsReady, groupId]);

  // the same, per shelf: lora groups live separately
  useEffect(() => {
    if (!loraGroupsReady || loraGroups.length === 0) return;
    if (loraGroups.some((g) => g.id === loraGroupId)) return;
    const def = loraGroups.find((g) => g.is_default) ?? loraGroups[0];
    setLoraGroupId(def.id);
    window.localStorage.setItem("ps-lora-group", def.id);
  }, [loraGroups, loraGroupsReady, loraGroupId]);

  const [tagsOpen, setTagsOpen] = useState(false);

  useEffect(() => {
    // In the lora room the first grid load already refreshes the shelf index,
    // so only seed it here when the prompt room mounts.
    if (mode !== "lora") void refreshLoraShelfIndex();
    void loadMeta();
    void loadGroups();
    void loadLoraGroups();
  }, [loadMeta, loadGroups, loadLoraGroups]);

  // only the active shelf hits the grid endpoint on start / filter change
  useEffect(() => {
    if (groupsReady && mode === "prompt") void loadCards();
  }, [groupsReady, mode, loadCards]);

  useEffect(() => {
    if (loraGroupsReady && mode === "lora") void loadLoras();
  }, [loraGroupsReady, mode, loadLoras]);

  // One-time upgrade for shelves created before base models were stored: the
  // backend asks CivitAI for the missing families, then the menu options are
  // refreshed without disturbing the grid the user is already looking at.
  const modelBackfillStarted = useRef(false);
  useEffect(() => {
    if (modelBackfillStarted.current) return;
    modelBackfillStarted.current = true;
    void api
      .backfillCardBaseModels()
      .then((updated) => {
        if (updated <= 0) return;
        return api.listCardModels().then(setCardModelOptions);
      })
      .catch(() => {});
  }, []);

  // switching the shelf resets what mode owns: filters, selection, overlays
  useEffect(() => {
    setQuery("");
    setDebouncedQ("");
    setSelectedTags([]);
    setSelection([]);
    setSelectMode(false);
    setGroupsOpen(false);
    setTagsOpen(false);
    setDetailId(null);
    setDetail(null);
    setLoraDetailId(null);
    setLoraDetail(null);
    setFamilyOpenId(null);
    setDraftsView(false);
  }, [mode]);

  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedQ(query), 220);
    return () => window.clearTimeout(id);
  }, [query]);

  // a different card always opens on its main prompt
  useEffect(() => {
    setDetailPromptIdx(0);
    setPromptOverride(null);
  }, [detailId]);

  // ---------------------------------------------------------------- detail

  useEffect(() => {
    if (!detailId) {
      setDetail(null);
      return;
    }
    let alive = true;
    api
      .getCard(detailId)
      .then((d) => {
        if (alive) setDetail(d);
      })
      .catch(() => {
        if (alive) setDetailId(null);
      });
    return () => {
      alive = false;
    };
  }, [detailId]);

  const openDetail = useCallback((id: string) => setDetailId(id), []);

  // A tag clicked inside the card becomes the shelf's tag filter: close the
  // card, drop any text query and refill the grid from the top with that tag.
  const searchCardsByTag = useCallback((tag: string) => {
    setSelectedTags([tag]);
    setQuery("");
    setDebouncedQ("");
    setDetailId(null);
    scrollToTop(scrollRef.current);
  }, []);

  const navDetail = useCallback((dir: 1 | -1) => {
    const list = cardsRef.current;
    const idx = list.findIndex((c) => c.id === detailIdRef.current);
    if (idx === -1) return;
    const next = idx + dir;
    if (next >= 0 && next < list.length) setDetailId(list[next].id);
  }, []);

  // ---------------------------------------------------------------- lora detail

  useEffect(() => {
    if (!loraDetailId) {
      setLoraDetail(null);
      return;
    }
    let alive = true;
    api
      .getLora(loraDetailId)
      .then((d) => {
        if (alive) setLoraDetail(d);
      })
      .catch(() => {
        if (alive) setLoraDetailId(null);
      });
    return () => {
      alive = false;
    };
  }, [loraDetailId]);

  const openLoraDetail = useCallback((id: string) => setLoraDetailId(id), []);

  // A tag clicked inside the lora page becomes the shelf's tag filter: close
  // the page, drop any text query and refill the grid from the top.
  const searchLorasByTag = useCallback((tag: string) => {
    setSelectedTags([tag]);
    setQuery("");
    setDebouncedQ("");
    setLoraDetailId(null);
    scrollToTop(scrollRef.current);
  }, []);

  const navLoraDetail = useCallback(
    (dir: 1 | -1) => {
      const list = lorasRef.current;
      const idx = list.findIndex((c) => c.id === loraDetailId);
      if (idx === -1) return;
      const next = idx + dir;
      if (next >= 0 && next < list.length) setLoraDetailId(list[next].id);
    },
    [loraDetailId],
  );

  const handleDeleteLora = useCallback(async () => {
    if (loraDetailId) forgetLoraUpdate(loraDetailId);
    setLoraDetailId(null);
    await loadLoras();
  }, [loadLoras, loraDetailId]);

  const onLoraDetailChanged = useCallback(
    (fresh: LoraDetailData) => {
      setLoraDetail(fresh);
      void loadLoras();
      void loadLoraGroups();
    },
    [loadLoras, loadLoraGroups],
  );

  const copyPromptText = useCallback(
    async (text: string, copiedKey: DictKey = "toast.copied") => {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        await api.copyText(text).catch(() => undefined);
      }
      toast(t(copiedKey));
    },
    [t, toast],
  );

  /** Opens settings already scrolled to (and briefly highlighting) the
   *  translation row — the card's setup bubble uses this. */
  const openTranslationSettings = useCallback(() => {
    setSettingsFocus("translation");
    setSettingsOpen(true);
  }, []);

  // ---------------------------------------------------------------- groups & selection

  const currentGroup =
    mode === "prompt"
      ? (groups.find((g) => g.id === groupId) ??
        groups.find((g) => g.is_default) ??
        null)
      : (loraGroups.find((g) => g.id === loraGroupId) ??
        loraGroups.find((g) => g.is_default) ??
        null);

  const toggleTags = useCallback(() => {
    setTagsOpen((on) => !on);
  }, []);

  const switchGroup = useCallback(
    (id: string) => {
      if (mode === "prompt") {
        setGroupId(id);
        window.localStorage.setItem("ps-group", id);
      } else {
        setLoraGroupId(id);
        window.localStorage.setItem("ps-lora-group", id);
      }
      setSelection([]);
      setSelectMode(false);
      setGroupsOpen(false);
    },
    [mode],
  );

  /** Ctrl+Tab steps through the groups of the active shelf in the same order
   * the panel shows them; Shift reverses. Ctrl is used on macOS as well:
   * Cmd+Tab belongs to the OS and never reaches the window. */
  const cycleGroup = useCallback(
    (dir: 1 | -1) => {
      // a group switch behind an open editor/viewer would swap the shelf under
      // it, so the shortcut is only live on the plain grid
      if (
        editorOpenRef.current ||
        loraEditorOpenRef.current ||
        detailOpenRef.current ||
        loraDetailOpenRef.current ||
        importOpen ||
        settingsOpen ||
        tagsOpen ||
        updateOpen ||
        dupHits !== null ||
        missingPrompt !== null ||
        loraDupHits !== null ||
        familyOpenId !== null
      ) {
        return;
      }
      const list = mode === "prompt" ? groups : loraGroups;
      if (list.length < 2) return;
      const current = mode === "prompt" ? groupId : loraGroupId;
      const at = list.findIndex((g) => g.id === current);
      // a stale id wraps to the first group forward, the last one backward
      const from = at === -1 ? (dir === 1 ? -1 : 0) : at;
      switchGroup(list[(from + dir + list.length) % list.length].id);
    },
    [
      mode,
      groups,
      loraGroups,
      groupId,
      loraGroupId,
      switchGroup,
      importOpen,
      settingsOpen,
      tagsOpen,
      updateOpen,
      dupHits,
      missingPrompt,
      loraDupHits,
      familyOpenId,
    ],
  );

  const toggleSelectMode = useCallback(() => {
    setSelectMode((on) => {
      if (on) setSelection([]);
      return !on;
    });
  }, []);

  const toggleSelect = useCallback((id: string) => {
    setSelection((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }, []);

  /** A family deck is one shelf entry, so selecting it toggles every variant
   * together — that is what lets the whole deck be moved as a unit. */
  const toggleSelectMany = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    setSelection((prev) => {
      if (ids.every((id) => prev.includes(id))) {
        const drop = new Set(ids);
        return prev.filter((id) => !drop.has(id));
      }
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return [...next];
    });
  }, []);

  // any change to the selection (or a shelf switch) disarms a pending delete
  useEffect(() => {
    setConfirmBulkDelete(false);
  }, [selection, selectMode, mode]);

  const deleteSelection = useCallback(async () => {
    if (selection.length === 0) return;
    if (!confirmBulkDelete) {
      setConfirmBulkDelete(true);
      window.setTimeout(() => setConfirmBulkDelete(false), 3200);
      return;
    }

    const ids = [...selection];
    setConfirmBulkDelete(false);
    const results = await Promise.allSettled(
      ids.map((id) =>
        mode === "prompt" ? api.deleteCard(id) : api.deleteLora(id),
      ),
    );
    const failed = ids.filter((_, i) => results[i].status === "rejected");
    const deleted = ids.length - failed.length;

    if (mode === "lora") {
      ids.forEach((id, i) => {
        if (results[i].status === "fulfilled") forgetLoraUpdate(id);
      });
    }

    if (deleted > 0) {
      setSelection(failed);
      setDetailId((cur) => (cur && ids.includes(cur) ? null : cur));
      setLoraDetailId((cur) => (cur && ids.includes(cur) ? null : cur));
    }
    if (deleted === 0) {
      toast(t("toast.error"), "error");
    } else if (failed.length > 0) {
      toast(t("toast.error"), "error");
    } else {
      toast(t("toast.deletedMany", { n: deleted }));
    }

    await Promise.all([
      mode === "prompt" ? loadCards() : loadLoras(),
      mode === "prompt" ? loadGroups() : loadLoraGroups(),
    ]);
  }, [
    confirmBulkDelete,
    loadCards,
    loadGroups,
    loadLoraGroups,
    loadLoras,
    mode,
    selection,
    t,
    toast,
  ]);

  const moveSelection = useCallback(
    async (toGroup: GroupInfo, ids: string[]) => {
      if (ids.length === 0) return;
      try {
        if (mode === "prompt") await api.moveCards(ids, toGroup.id);
        else await api.moveLoras(ids, toGroup.id);
        toast(t("toast.moved", { name: toGroup.name }));
        setSelection([]);
        setSelectMode(false);
        setGroupsOpen(false);
        await Promise.all([
          mode === "prompt" ? loadCards() : loadLoras(),
          mode === "prompt" ? loadGroups() : loadLoraGroups(),
        ]);
      } catch {
        toast(t("toast.error"), "error");
      }
    },
    [loadCards, loadGroups, loadLoraGroups, loadLoras, mode, t, toast],
  );

  // ------------------------------------------------------- lora families

  const groupPendingFamilies = useCallback(() => {
    if (pendingFamilies.length === 0) return;
    const next = Array.from(
      new Set([...familyGrouped, ...pendingFamilies.map((f) => f.id)]),
    );
    setFamilyGrouped(next);
    writeGroupedFamilies(next);
    toast(t("family.grouped", { n: pendingFamilies.length }));
  }, [familyGrouped, pendingFamilies, t, toast]);

  const dismissPendingFamilies = useCallback(() => {
    if (pendingFamilies.length === 0) return;
    const next = [...familyDismissed];
    for (const family of pendingFamilies) {
      const record: FamilyDismiss = {
        id: family.id,
        signature: family.signature,
      };
      const at = next.findIndex((d) => d.id === family.id);
      if (at === -1) next.push(record);
      else next[at] = record;
    }
    setFamilyDismissed(next);
    writeDismissedFamilies(next);
  }, [familyDismissed, pendingFamilies]);

  const splitFamily = useCallback(
    (id: string) => {
      const next = familyGrouped.filter((x) => x !== id);
      setFamilyGrouped(next);
      writeGroupedFamilies(next);
      setFamilyOpenId(null);
      toast(t("family.splitToast"));
    },
    [familyGrouped, t, toast],
  );

  /** Grouping from a lora page also clears that family's decline, so a later
   *  split can bring the header offer back for a fresh decision. */
  const groupFamilyFromDetail = useCallback(
    (id: string) => {
      const nextDismissed = familyDismissed.filter((d) => d.id !== id);
      setFamilyDismissed(nextDismissed);
      writeDismissedFamilies(nextDismissed);
      const nextGrouped = Array.from(new Set([...familyGrouped, id]));
      setFamilyGrouped(nextGrouped);
      writeGroupedFamilies(nextGrouped);
      setLoraDetailId(null);
      toast(t("family.groupedOne"));
    },
    [familyDismissed, familyGrouped, t, toast],
  );

  // ---------------------------------------------------------------- editor

  // The editor flushes (or discards) its local draft before closing; the temp
  // files stay on disk so the saved draft can bring its previews back, while
  // the staged list is cleared so the next draft starts clean.
  const closeEditor = useCallback(() => {
    setEditorOpen(false);
    setEditorCard(null);
    setStaged([]);
    stagedRef.current = [];
  }, []);

  // With drafts on the shelf, New always starts a fresh draft — old ones stay
  // in the drafts room. The dialog-only mode keeps a single draft and resumes
  // it; Discard in its DraftBar clears it before starting another.
  const openEditorNew = useCallback(() => {
    const resumeId = shelfDrafts ? null : (readPromptDrafts()[0]?.id ?? null);
    setStaged([]);
    stagedRef.current = [];
    setEditorCard(null);
    setEditorDraftId(resumeId);
    setEditorSession((n) => n + 1);
    setEditorOpen(true);
  }, [shelfDrafts]);

  const openPromptDraft = useCallback((id: string) => {
    setStaged([]);
    stagedRef.current = [];
    setEditorCard(null);
    setEditorDraftId(id);
    setEditorSession((n) => n + 1);
    setEditorOpen(true);
  }, []);

  // Paste / drop already populated `staged`: open a fresh draft with it.
  const openEditorWithStaged = useCallback(() => {
    setEditorCard(null);
    setEditorDraftId(null);
    setEditorSession((n) => n + 1);
    setEditorOpen(true);
  }, []);

  const startNewEditorDraft = useCallback(() => {
    setStaged([]);
    stagedRef.current = [];
    setEditorCard(null);
    setEditorDraftId(null);
    setEditorSession((n) => n + 1);
    setEditorOpen(true);
  }, []);

  // ---------------------------------------------------------------- lora editor

  // Same as the prompt editor: temp files stay for the draft, staged state clears.
  const closeLoraEditor = useCallback(() => {
    setLoraEditorOpen(false);
    setLoraStaged([]);
    loraStagedRef.current = [];
  }, []);

  const openLoraEditorNew = useCallback(() => {
    const resumeId = shelfDrafts ? null : (readLoraDrafts()[0]?.id ?? null);
    setLoraStaged([]);
    loraStagedRef.current = [];
    setLoraDraftId(resumeId);
    setLoraEditorSession((n) => n + 1);
    setLoraEditorOpen(true);
  }, [shelfDrafts]);

  const openLoraDraft = useCallback((id: string) => {
    setLoraStaged([]);
    loraStagedRef.current = [];
    setLoraDraftId(id);
    setLoraEditorSession((n) => n + 1);
    setLoraEditorOpen(true);
  }, []);

  const openLoraEditorWithStaged = useCallback(() => {
    setLoraDraftId(null);
    setLoraEditorSession((n) => n + 1);
    setLoraEditorOpen(true);
  }, []);

  const startNewLoraDraft = useCallback(() => {
    setLoraStaged([]);
    loraStagedRef.current = [];
    setLoraDraftId(null);
    setLoraEditorSession((n) => n + 1);
    setLoraEditorOpen(true);
  }, []);

  const discardDraftById = useCallback(
    (id: string) => {
      const list = mode === "prompt" ? readPromptDrafts() : readLoraDrafts();
      const draft = list.find((d) => d.id === id);
      if (!draft) return;
      deleteStoredDraft(mode, id);
      for (const p of draft.data.images) {
        void api.discardTemp(p).catch(() => undefined);
      }
      toast(t("draft.discardedToast"), "info");
    },
    [mode, t, toast]
  );

  const pasteLoraGlobally = useCallback(async () => {
    try {
      const res = await api.pasteImageFromClipboard();
      if (!res) {
        toast(t("toast.imageCopied"), "info");
        return;
      }
      setLoraStaged((prev) => {
        const next = [...prev, { path: res.temp_path, preview: res.preview }];
        loraStagedRef.current = next;
        return next;
      });
      if (!loraEditorOpenRef.current) openLoraEditorWithStaged();
    } catch {
      toast(t("toast.error"), "error");
    }
  }, [openLoraEditorWithStaged, t, toast]);

  const onEditorSaved = useCallback(
    async (fresh: CardDetailData) => {
      setEditorOpen(false);
      setEditorCard(null);
      setStaged([]);
      stagedRef.current = [];
      await loadCards();
      setDetailId(fresh.id);
      void loadMeta();
    },
    [loadCards, loadMeta],
  );

  const appendStagedPaths = useCallback(async (paths: string[]) => {
    for (const p of paths) {
      try {
        const preview = await api.previewImage(p);
        setStaged((prev) => {
          if (prev.some((s) => s.path === p)) return prev;
          const next = [...prev, { path: p, preview }];
          stagedRef.current = next;
          return next;
        });
      } catch {
        /* skip unreadable file */
      }
    }
  }, []);

  // ------------------------------------------------- import receipts

  // Floating confirmations for auto-imported cards; the cap keeps a burst of
  // imports from stacking forever (oldest just drops out).
  const pushReceipt = useCallback((r: ImportReceipt) => {
    setReceipts((prev) => [r, ...prev].slice(0, 5));
  }, []);

  const dropReceipt = useCallback((id: string) => {
    setReceipts((prev) => prev.filter((r) => r.id !== id));
  }, []);

  const undoImport = useCallback(
    async (id: string) => {
      dropReceipt(id);
      setDetailId((cur) => (cur === id ? null : cur));
      setSelection((prev) => prev.filter((x) => x !== id));
      try {
        await api.deleteCard(id);
      } catch {
        toast(t("toast.error"), "error");
      }
      await loadCards();
    },
    [dropReceipt, loadCards, t, toast],
  );

  const openReceipt = useCallback(
    (id: string) => {
      dropReceipt(id);
      setImportOpen(false);
      setDetailId(id);
    },
    [dropReceipt],
  );

  const undoLoraImport = useCallback(
    async (id: string) => {
      setLoraReceipts((prev) => prev.filter((r) => r.id !== id));
      setLoraDetailId((cur) => (cur === id ? null : cur));
      setSelection((prev) => prev.filter((x) => x !== id));
      try {
        await api.deleteLora(id);
        forgetLoraUpdate(id);
      } catch {
        toast(t("toast.error"), "error");
      }
      await loadLoras();
    },
    [loadLoras, t, toast],
  );

  const openLoraReceipt = useCallback((id: string) => {
    setLoraReceipts((prev) => prev.filter((r) => r.id !== id));
    setImportOpen(false);
    setMode("lora");
    setLoraDetailId(id);
  }, []);

  /** Opens a CivitAI page in the in-app detail stacked over the shelf: a
   *  model card for `/models/<id>`, the image page for `/images/<id>` (the
   *  link prompt cards keep). Any other link falls back to the browser. */
  const openModelInApp = useCallback(
    (url: string) => {
      const model = parseCivitaiModelUrl(url);
      if (model) {
        setModelPreview({ kind: "model", ...model });
        return;
      }
      const image = parseCivitaiImageUrl(url);
      if (image) {
        setModelPreview({ kind: "image", ...image });
        return;
      }
      void api.openUrl(url).catch(() => toast(t("toast.error"), "error"));
    },
    [t, toast],
  );

  /** A tag chip on the preview card opens Explore already filtered by it. */
  const searchTagInExplore = useCallback((tag: string) => {
    setModelPreview(null);
    setBrowseTagFocus(tag);
    setView("browse");
  }, []);

  // CivitAI import flow: the link is resolved to its origin key and checked
  // against the library BEFORE anything is downloaded; if clean, the result is
  // saved as a card immediately (no editor popup) and a floating receipt
  // confirms it — the dialog stays open for the next link.
  const createFromImport = useCallback(
    async (res: CivitaiImport, allowEmptyPrompt = false) => {
      const image = res.image;
      if (!image) throw new Error("CIVITAI_NO_IMAGE");
      try {
        const created = await api.createCard({
          prompt: res.prompt,
          variants: [],
          negative_prompt: res.negative_prompt,
          note: "",
          rating: 0,
          tags: res.tags,
          images: [image.temp_path],
          loras: res.loras,
          group_id: groupId,
          author: res.author || null,
          checkpoint: res.checkpoint || null,
          base_model: res.base_model || null,
          meta: res.meta,
          workflow: res.workflow ?? null,
          source_key: res.source_key,
          allow_empty_prompt: allowEmptyPrompt,
        });
        pushReceipt({
          id: created.id,
          thumb: image.preview,
          prompt: res.prompt,
        });
        await loadCards();
        notifyShelfChanged("cards");
      } catch (e) {
        // the image was staged into the temp dir but never landed on a card —
        // don't leave the file behind
        void api.discardTemp(image.temp_path).catch(() => undefined);
        throw e;
      }
    },
    [groupId, loadCards, pushReceipt],
  );

  // --------------------------------------------------------- import jobs

  const updateJob = useCallback((id: string, patch: Partial<ImportJob>) => {
    setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, ...patch } : j)));
  }, []);

  const removeJob = useCallback((id: string) => {
    setJobs((prev) => prev.filter((j) => j.id !== id));
  }, []);

  /** Runs the import chain in the background: the caller returns at once, so
   * several links can download concurrently. The link's placeholder tile sits
   * at the top of the grid until the card is saved or the fetch fails. */
  const startCivitaiImport = useCallback(
    async (url: string): Promise<void> => {
      const v = url.trim();
      if (!v) return;
      jobSeq.current += 1;
      const id = `civitai-job-${jobSeq.current}`;
      setJobs((prev) => [...prev, { id, url: v, status: "running" }]);
      try {
        const sk = await api.civitaiSourceKey(v).catch(() => null);
        if (sk) {
          const hits = await api.checkDuplicates({ source_key: sk });
          if (hits.length > 0) {
            // park the job; the duplicate dialog picks it up (or queues it
            // behind one that's already on screen)
            updateJob(id, { status: "dup", hits, pre: null });
            return;
          }
        }
        const res = await api.civitaiImport(v);
        // The page published no generation data: there is no prompt to match
        // or save. Park the job with only the remote photo and let the user
        // decide whether the image itself is worth keeping.
        if (res.no_prompt || !res.prompt.trim()) {
          updateJob(id, { status: "noprompt", pre: res, hits: undefined });
          return;
        }
        // same-prompt-different-link protection: warn before creating; the
        // job keeps the full result, so "continue" doesn't re-download
        const hits = await api.checkDuplicates({
          prompt: res.prompt,
          source_key: res.source_key ?? null,
        });
        if (hits.length > 0) {
          updateJob(id, { status: "dup", hits, pre: res });
          return;
        }
        await createFromImport(res);
        // stamp "done" for a beat, then dissolve under the freshly loaded card
        updateJob(id, { status: "done", hits: undefined, pre: undefined });
        window.setTimeout(() => removeJob(id), 900);
      } catch (e) {
        updateJob(id, { status: "error", error: importErrorToKey(String(e)) });
      }
    },
    [createFromImport, removeJob, updateJob],
  );

  const retryJob = useCallback(
    (job: ImportJob) => {
      removeJob(job.id);
      void startCivitaiImport(job.url);
    },
    [removeJob, startCivitaiImport],
  );

  const dismissJob = useCallback((id: string) => removeJob(id), [removeJob]);

  // Parked imports that need a decision queue behind whichever dialog is up.
  // One effect owns both kinds so two dialogs can never open in one commit:
  // duplicates first (they may still be saved), then promptless pages.
  useEffect(() => {
    if (dupHits !== null || missingPrompt !== null) return;
    const dupJob = jobs.find(
      (j) => j.status === "dup" && j.hits && j.hits.length > 0,
    );
    if (dupJob?.hits) {
      pendingDup.current = {
        jobId: dupJob.id,
        url: dupJob.url,
        pre: dupJob.pre ?? null,
      };
      setDupHits(dupJob.hits);
      return;
    }
    const noPromptJob = jobs.find((j) => j.status === "noprompt" && j.pre);
    if (!noPromptJob?.pre) return;
    pendingNoPrompt.current = {
      jobId: noPromptJob.id,
      url: noPromptJob.url,
      pre: noPromptJob.pre,
    };
    setMissingPrompt(noPromptJob.pre);
  }, [dupHits, jobs, missingPrompt]);

  /** Keep the photo of a promptless page: only now is it downloaded. */
  const saveWithoutPrompt = useCallback(() => {
    const p = pendingNoPrompt.current;
    if (!p || noPromptSaving) return;
    setNoPromptSaving(true);
    updateJob(p.jobId, { status: "running", hits: undefined, pre: undefined });
    void (async () => {
      const previewUrl = p.pre.preview_url;
      if (!previewUrl) throw new Error("CIVITAI_NO_IMAGE");
      const image = await api.civitaiDownload(previewUrl);
      await createFromImport({ ...p.pre, image }, true);
      updateJob(p.jobId, { status: "done" });
      window.setTimeout(() => removeJob(p.jobId), 900);
    })()
      .catch((e) =>
        updateJob(p.jobId, {
          status: "error",
          error: importErrorToKey(String(e)),
        }),
      )
      .finally(() => {
        setNoPromptSaving(false);
        setMissingPrompt(null);
        pendingNoPrompt.current = null;
      });
  }, [createFromImport, noPromptSaving, removeJob, updateJob]);

  const cancelWithoutPrompt = useCallback(() => {
    const p = pendingNoPrompt.current;
    if (noPromptSaving) return;
    setMissingPrompt(null);
    pendingNoPrompt.current = null;
    // nothing was downloaded, so the parked job simply disappears
    if (p) removeJob(p.jobId);
  }, [noPromptSaving, removeJob]);

  // ------------------------------------------------------- lora import flow

  /** Saves a fetched CivitAI model straight into the lora grid; a floating
   * receipt confirms it, the dialog stays open for the next link. */
  const createLoraFromImport = useCallback(
    async (res: CivitaiLoraImport) => {
      try {
        const created = await api.createLora({
          name: res.name,
          base_model: res.base_model,
          version_name: res.version_name,
          published_at: res.published_at,
          usage_tips: res.usage_tips,
          trigger_words: res.trigger_words,
          description: res.description,
          primary_tag: res.primary_tag,
          tags: res.tags,
          images: res.images.map((img) => img.temp_path),
          group_id: loraGroupId,
          source_key: res.source_key,
        });
        setLoraReceipts((prev) => [
          {
            id: created.id,
            thumb: res.images[0]?.preview ?? "",
            prompt: res.name,
          },
          ...prev.slice(0, 4),
        ]);
        await loadLoras();
        notifyShelfChanged("loras");
      } catch (e) {
        // the previews were staged into the temp dir but never landed on a lora
        for (const img of res.images) {
          void api.discardTemp(img.temp_path).catch(() => undefined);
        }
        throw e;
      }
    },
    [loraGroupId, loadLoras],
  );

  const updateLoraJob = useCallback((id: string, patch: Partial<ImportJob>) => {
    setLoraJobs((prev) =>
      prev.map((j) => (j.id === id ? { ...j, ...patch } : j)),
    );
  }, []);

  const removeLoraJob = useCallback((id: string) => {
    setLoraJobs((prev) => prev.filter((j) => j.id !== id));
  }, []);

  const startLoraImport = useCallback(
    async (url: string): Promise<void> => {
      const v = url.trim();
      if (!v) return;
      loraJobSeq.current += 1;
      const id = `lora-job-${loraJobSeq.current}`;
      setLoraJobs((prev) => [...prev, { id, url: v, status: "running" }]);
      try {
        const sk = await api.civitaiLoraSourceKey(v).catch(() => null);
        if (sk) {
          const hits = await api.checkLoraDuplicates({ source_key: sk });
          if (hits.length > 0) {
            updateLoraJob(id, { status: "dup", hits, pre: null });
            return;
          }
        }
        const res = await api.civitaiLoraImport(v);
        const hits = await api.checkLoraDuplicates({
          prompt: res.name,
          source_key: res.source_key ?? null,
        });
        if (hits.length > 0) {
          updateLoraJob(id, {
            status: "dup",
            hits,
            pre: res as unknown as CivitaiImport,
          });
          return;
        }
        await createLoraFromImport(res);
        updateLoraJob(id, { status: "done", hits: undefined, pre: undefined });
        window.setTimeout(() => removeLoraJob(id), 900);
      } catch (e) {
        updateLoraJob(id, {
          status: "error",
          error: importErrorToKey(String(e)),
        });
      }
    },
    [createLoraFromImport, removeLoraJob, updateLoraJob],
  );

  const retryLoraJob = useCallback(
    (job: ImportJob) => {
      removeLoraJob(job.id);
      void startLoraImport(job.url);
    },
    [removeLoraJob, startLoraImport],
  );

  // ---------------------------------------------------------- browse imports

  /** "Add to shelf" from the Explore wall. Deliberately bypasses the job tiles
   * and the duplicate/missing-prompt dialogs: the wall already shows a state on
   * the hover control, so the outcome is reported as a value instead of
   * interrupting the browse session. Duplicate checks still run before and
   * after the fetch, and any staged temp file is discarded when the result is
   * not saved. */
  const addImageFromBrowse = useCallback(
    async (id: number, domain: BrowseDomain): Promise<BrowseImportOutcome> => {
      const url = `https://civitai.${domain}/images/${id}`;
      let staged: string | null = null;
      try {
        const sk = await api.civitaiSourceKey(url).catch(() => null);
        if (sk) {
          const hits = await api.checkDuplicates({ source_key: sk });
          if (hits.length > 0) return "duplicate";
        }
        const res = await api.civitaiImport(url);
        staged = res.image?.temp_path ?? null;
        if (res.no_prompt || !res.prompt.trim()) {
          return "noprompt";
        }
        const hits = await api.checkDuplicates({
          prompt: res.prompt,
          source_key: res.source_key ?? null,
        });
        if (hits.length > 0) return "duplicate";
        await createFromImport(res);
        staged = null;
        return "added";
      } catch {
        return "error";
      } finally {
        if (staged) void api.discardTemp(staged).catch(() => undefined);
      }
    },
    [createFromImport],
  );

  const addModelFromBrowse = useCallback(
    async (
      id: number,
      versionId: number | null,
      domain: BrowseDomain,
    ): Promise<BrowseImportOutcome> => {
      const url = versionId
        ? `https://civitai.${domain}/models/${id}?modelVersionId=${versionId}`
        : `https://civitai.${domain}/models/${id}`;
      let staged: string[] = [];
      try {
        const sk = await api.civitaiLoraSourceKey(url).catch(() => null);
        if (sk) {
          const hits = await api.checkLoraDuplicates({ source_key: sk });
          if (hits.length > 0) return "duplicate";
        }
        const res = await api.civitaiLoraImport(url);
        staged = res.images.map((img) => img.temp_path);
        const hits = await api.checkLoraDuplicates({
          prompt: res.name,
          source_key: res.source_key ?? null,
        });
        if (hits.length > 0) return "duplicate";
        await createLoraFromImport(res);
        staged = [];
        return "added";
      } catch {
        return "error";
      } finally {
        for (const path of staged) {
          void api.discardTemp(path).catch(() => undefined);
        }
      }
    },
    [createLoraFromImport],
  );

  // Model downloads live at app level so finishing a lora still auto-adds it
  // while the user is back on the shelf instead of Explore.
  const onDownloadCompleted = useCallback(
    (task: DownloadTask) => {
      if (!isLoraKind(task.kind)) return;
      if (!(settings?.auto_add_lora ?? true)) {
        void loadLoras();
        return;
      }
      void addModelFromBrowse(task.model_id, task.version_id, "red").then(
        (outcome) => {
          void loadLoras();
          if (outcome === "added") toast(t("downloads.added"));
        },
      );
    },
    [settings?.auto_add_lora, addModelFromBrowse, loadLoras, toast, t],
  );
  const downloads = useDownloads(onDownloadCompleted);

  // Persist the room across launches; the shelf is still the default. The
  // detached Explore window is a separate room and must not rewrite the shelf's
  // remembered view (localStorage is shared between the two webviews).
  useEffect(() => {
    if (isDetachedExplore) return;
    window.localStorage.setItem("ps-view", view);
  }, [view]);

  const dismissLoraJob = useCallback(
    (id: string) => removeLoraJob(id),
    [removeLoraJob],
  );

  useEffect(() => {
    if (loraDupHits !== null) return;
    const queued = loraJobs.find(
      (j) => j.status === "dup" && j.hits && j.hits.length > 0,
    );
    if (!queued || !queued.hits) return;
    loraPendingDup.current = {
      jobId: queued.id,
      url: queued.url,
      pre: (queued.pre as unknown as CivitaiLoraImport) ?? null,
    };
    setLoraDupHits(queued.hits);
  }, [loraDupHits, loraJobs]);

  const pasteGlobally = useCallback(async () => {
    try {
      const res = await api.pasteImageFromClipboard();
      if (!res) {
        toast(t("toast.imageCopied"), "info");
        return;
      }
      setStaged((prev) => {
        const next = [...prev, { path: res.temp_path, preview: res.preview }];
        stagedRef.current = next;
        return next;
      });
      if (!editorOpenRef.current) openEditorWithStaged();
    } catch {
      toast(t("toast.error"), "error");
    }
  }, [openEditorWithStaged, t, toast]);

  // ------------------------------------------------ clipboard paste router

  /** ⌘V router: a CivitAI link on the clipboard imports straight into the
   * active shelf (image/post link → prompt import, model link → lora
   * import); everything else keeps the image-paste flow. Never fires while
   * any dialog is up — field pastes inside the import dialog and the
   * editors stay native, nothing intercepts them. */
  const pasteFromClipboard = useCallback(async () => {
    if (view === "browse") return;
    const modalOpen =
      importOpen ||
      settingsOpen ||
      tagsOpen ||
      updateOpen ||
      groupsOpenRef.current ||
      detailOpenRef.current ||
      loraDetailOpenRef.current ||
      dupHits !== null ||
      missingPrompt !== null ||
      loraDupHits !== null ||
      familyOpenId !== null;
    const text = modalOpen
      ? null
      : await api.pasteTextFromClipboard().catch(() => null);
    const link = text?.trim() ?? "";
    if (link) {
      if (modeRef.current === "prompt") {
        const hit = matchCivitaiLink(link, CIVITAI_ITEM_LINK);
        if (hit) {
          void startCivitaiImport(hit);
          return;
        }
      } else {
        const hit = matchCivitaiLink(link, CIVITAI_MODEL_LINK);
        if (hit) {
          void startLoraImport(hit);
          return;
        }
      }
    }
    void (modeRef.current === "prompt"
      ? pasteGlobally()
      : pasteLoraGlobally());
  }, [
    dupHits,
    familyOpenId,
    importOpen,
    loraDupHits,
    missingPrompt,
    pasteGlobally,
    pasteLoraGlobally,
    settingsOpen,
    startCivitaiImport,
    startLoraImport,
    tagsOpen,
    updateOpen,
    view,
  ]);

  const handleDeleteCard = useCallback(async () => {
    setDetailId(null);
    await loadCards();
  }, [loadCards]);

  const onDetailChanged = useCallback(
    (fresh: CardDetailData) => {
      setDetail(fresh);
      void loadCards();
    },
    [loadCards],
  );

  const onImported = useCallback(() => {
    setDetailId(null);
    setSelection([]);
    setSelectMode(false);
    setGroupsOpen(false);
    void (async () => {
      await loadGroups();
      await loadCards();
    })();
    void loadMeta();
    void refreshLoraShelfIndex();
  }, [loadCards, loadGroups, loadMeta]);

  // ---------------------------------------------------------------- keyboard

  useEffect(() => {
    if (view === "browse" || modelPreview) return;
    const onKey = (e: KeyboardEvent) => {
      const meta = e.metaKey || e.ctrlKey;
      const key = shortcutKey(e);
      const target = e.target as HTMLElement | null;
      const inField =
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "INPUT" ||
        target?.isContentEditable;

      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Tab") {
        e.preventDefault();
        // one press = one step; a held key would spin past the groups faster
        // than the shelf can settle
        if (!e.repeat) cycleGroup(e.shiftKey ? -1 : 1);
      } else if (meta && key === "n" && !e.shiftKey) {
        e.preventDefault();
        if (modeRef.current === "prompt") {
          if (!editorOpenRef.current) openEditorNew();
        } else if (!loraEditorOpenRef.current) {
          openLoraEditorNew();
        }
      } else if (meta && key === "f") {
        e.preventDefault();
        document.getElementById("global-search")?.focus();
      } else if (meta && key === ",") {
        e.preventDefault();
        setSettingsOpen(true);
      } else if (meta && key === "c") {
        const sel = window.getSelection()?.toString();
        if (modeRef.current === "prompt") {
          if (
            detailOpenRef.current &&
            !editorOpenRef.current &&
            !inField &&
            !sel
          ) {
            const d = detail;
            if (d) {
              const stored = [d.prompt, ...d.variants][detailPromptIdx];
              // the translation is what the user sees — copy that while it is on
              const prompt =
                promptOverride && promptOverride.cardId === d.id && promptOverride.idx === detailPromptIdx
                  ? promptOverride.text
                  : stored;
              if (prompt?.trim()) {
                e.preventDefault();
                void copyPromptText(prompt);
              }
            }
          }
        } else if (
          loraDetailOpenRef.current &&
          !loraEditorOpenRef.current &&
          !inField &&
          !sel &&
          loraDetail
        ) {
          // ⌘C on a lora copies its trigger words (comma-separated)
          if (loraDetail.trigger_words.length > 0) {
            e.preventDefault();
            void copyPromptText(
              loraDetail.trigger_words.join(", "),
              "lora.triggerCopied",
            );
          }
        }
      } else if (meta && key === "v") {
        const editorBusy =
          modeRef.current === "prompt"
            ? editorOpenRef.current
            : loraEditorOpenRef.current;
        if (!inField && !editorBusy) {
          e.preventDefault();
          void pasteFromClipboard();
        }
      } else if (!meta && e.key === "Escape") {
        // detail panels handle their own Esc (zoom / edit mode) and mark the
        // event via preventDefault, so the overlay must not close on top of it
        if (e.defaultPrevented) return;
        if (groupsOpenRef.current) {
          setGroupsOpen(false);
        } else if (
          detailOpenRef.current &&
          !editorOpenRef.current &&
          !settingsOpen
        ) {
          setDetailId(null);
        } else if (
          loraDetailOpenRef.current &&
          !loraEditorOpenRef.current &&
          !settingsOpen
        ) {
          setLoraDetailId(null);
        }
      } else if (!meta && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        if (
          !inField &&
          loraDetailOpenRef.current &&
          !loraEditorOpenRef.current
        ) {
          navLoraDetail(e.key === "ArrowLeft" ? -1 : 1);
        } else if (
          detailOpenRef.current &&
          !editorOpenRef.current &&
          !inField
        ) {
          navDetail(e.key === "ArrowLeft" ? -1 : 1);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    copyPromptText,
    cycleGroup,
    detail,
    detailPromptIdx,
    loraDetail,
    modelPreview,
    navDetail,
    navLoraDetail,
    openEditorNew,
    openLoraEditorNew,
    pasteFromClipboard,
    promptOverride,
    settingsOpen,
    view,
  ]);

  // ---------------------------------------------------------------- drag & drop

  // grabbing a card slides the groups panel in, so the drop targets are
  // visible before the drag even starts
  useEffect(() => {
    const onDragStart = (e: DragEvent) => {
      if (
        e.dataTransfer &&
        Array.from(e.dataTransfer.types).includes(CARD_DRAG_TYPE)
      ) {
        setGroupsOpen((v) => v || true);
      }
    };
    window.addEventListener("dragstart", onDragStart);
    return () => window.removeEventListener("dragstart", onDragStart);
  }, []);

  // HTML5 dnd only: the native Tauri drag-drop handler is disabled
  // (dragDropEnabled: false) because it hijacks internal card drags on macOS.
  // Card drags carry no "Files" type, so they never trigger the import overlay.
  useEffect(() => {
    if (view === "browse") return;
    let depth = 0;
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth += 1;
      setDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      void (async () => {
        const results = await Promise.allSettled(
          files.map(async (file) => {
            const bytes = new Uint8Array(await file.arrayBuffer());
            // chunked btoa keeps large images off the JS engine's call limits
            let bin = "";
            const CH = 0x8000;
            for (let i = 0; i < bytes.length; i += CH) {
              bin += String.fromCharCode(...bytes.subarray(i, i + CH));
            }
            return api.importDroppedFile(file.name || "image", btoa(bin));
          }),
        );
        const ok = results.flatMap((r) =>
          r.status === "fulfilled" ? [r.value] : [],
        );
        for (const r of ok) {
          // staged paths go to the editor of the active shelf
          if (modeRef.current === "lora") {
            setLoraStaged((prev) => {
              if (prev.some((s) => s.path === r.temp_path)) return prev;
              const next = [...prev, { path: r.temp_path, preview: r.preview }];
              loraStagedRef.current = next;
              return next;
            });
          } else {
            setStaged((prev) => {
              if (prev.some((s) => s.path === r.temp_path)) return prev;
              const next = [...prev, { path: r.temp_path, preview: r.preview }];
              stagedRef.current = next;
              return next;
            });
          }
        }
        const currentEditor =
          modeRef.current === "lora"
            ? loraEditorOpenRef.current
            : editorOpenRef.current;
        if (ok.length > 0 && !currentEditor) {
          if (modeRef.current === "lora") {
            openLoraEditorWithStaged();
          } else {
            openEditorWithStaged();
          }
        }
      })();
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [openEditorWithStaged, openLoraEditorWithStaged, view]);

  // ---------------------------------------------------------------- lang

  const switchLang = useCallback(
    (l: Lang) => {
      setLang(l);
      window.localStorage.setItem("ps-lang", l);
      void api
        .setSettings({ lang: l })
        .then((s) => setSettings(s))
        .catch(() => undefined);
    },
    [setLang],
  );

  const switchTheme = useCallback(
    (v: Theme) => {
      setTheme(v);
      window.localStorage.setItem("ps-theme", v);
      void api
        .setSettings({ theme: v })
        .then((s) => setSettings(s))
        .catch(() => undefined);
    },
    [setTheme],
  );

  const switchDarkVariant = useCallback(
    (v: DarkVariant) => {
      setDarkVariant(v);
      window.localStorage.setItem("ps-dark-variant", v);
      void api
        .setSettings({ dark_variant: v })
        .then((s) => setSettings(s))
        .catch(() => undefined);
    },
    [setDarkVariant],
  );

  // The card language is applied the moment it is picked: the shelf behind the
  // settings dialog re-lays itself out, so the choice is seen, not imagined.
  const switchCardStyle = useCallback(
    (v: CardStyle) => {
      setCardStyle(v);
      window.localStorage.setItem("ps-card-style", v);
      void api
        .setSettings({ card_style: v })
        .then((s) => setSettings(s))
        .catch(() => undefined);
    },
    [setCardStyle],
  );

  // The cardSize store owns the live value and batches writes; Shell only
  // supplies the backend persister so slider ticks never re-render the app.
  useEffect(() => {
    setCardSizePersister((value) => {
      void api
        .setSettings({ card_size: value })
        .then((s) => setSettings(s))
        .catch(() => undefined);
    });
    return () => {
      flushCardSize();
      setCardSizePersister(null);
    };
  }, []);

  // Smooth scrolling flips live as well: the mounted feeds attach or drop
  // Lenis in place, keeping the current scroll position either way.
  const switchSmoothScroll = useCallback((v: boolean) => {
    setSmoothScrollEnabled(v);
    void api
      .setSettings({ smooth_scroll: v })
      .then((s) => setSettings(s))
      .catch(() => undefined);
  }, []);

  // Draft shelf layout flips live too: turning it off returns a drafts view
  // to the normal shelf and keeps only the newest draft on each shelf.
  const switchShelfDrafts = useCallback((v: boolean) => {
    setShelfDrafts(v);
    if (!v) {
      setDraftsView(false);
      discardDroppedDrafts([
        ...collapseStoredDrafts("prompt"),
        ...collapseStoredDrafts("lora"),
      ]);
    }
    void api
      .setSettings({ shelf_drafts: v })
      .then((s) => setSettings(s))
      .catch(() => undefined);
  }, []);

  const changeDownloadSubfolder = useCallback(
    async (baseDir: string, subpath: string) => {
      const nextMap: Record<string, string> = {
        ...(settings?.download_subfolders ?? {}),
      };
      if (subpath) nextMap[baseDir] = subpath;
      else delete nextMap[baseDir];
      const s = await api.setSettings({ download_subfolders: nextMap });
      setSettings(s);
      void refreshLoraShelfIndex();
    },
    [settings?.download_subfolders],
  );

  // ---------------------------------------------------------------- render

  const activeCards = mode === "prompt" ? cards : loras;
  const activeJobs = mode === "prompt" ? jobs : loraJobs;

  const filterEmpty =
    !anyFilter &&
    activeCards.length === 0 &&
    activeJobs.length === 0 &&
    !loading &&
    !loadError;
  const overlayOpen =
    editorOpen ||
    loraEditorOpen ||
    importOpen ||
    settingsOpen ||
    scanOpen ||
    groupsOpen ||
    tagsOpen ||
    updateOpen ||
    familyOpenId !== null;

  // A detail panel inherits the pin state of the tile it was opened from, so
  // its two-tone surface always matches the card on the main screen.
  const detailPinned = cards.find((c) => c.id === detailId)?.pinned ?? false;
  const loraDetailPinned = loras.find((l) => l.id === loraDetailId)?.pinned ?? false;

  // Settings (and the update dialog it can raise) are overlays over whichever
  // room is showing — never a reason to switch rooms. Rendering them over
  // Explore too keeps CivitaiBrowser mounted, so its scroll position, loaded
  // pages, filters and open detail survive a trip into Settings instead of
  // the user being dropped back on the shelf and starting the browse over.
  const settingsDialog = settings && (
    <SettingsDialog
      open={settingsOpen}
      settings={settings}
      paths={paths}
      lang={lang}
      onLang={switchLang}
      theme={theme}
      onTheme={switchTheme}
      darkVariant={darkVariant}
      onDarkVariant={switchDarkVariant}
      cardStyle={cardStyle}
      onCardStyle={switchCardStyle}
      smoothScroll={smoothScroll}
      onSmoothScroll={switchSmoothScroll}
      shelfDrafts={shelfDrafts}
      onShelfDrafts={switchShelfDrafts}
      onClose={() => {
        setSettingsOpen(false);
        setSettingsFocus(null);
      }}
      onSaved={(s) => {
        setSettings(s);
        void refreshLoraShelfIndex();
      }}
      onImported={onImported}
      focusSection={settingsFocus}
      updateVersion={update.hasUpdate ? update.version : null}
      onUpdateOpen={() => setUpdateOpen(true)}
      onUpdateDismissed={update.dismiss}
      onUpdateFound={update.adoptFound}
      onScanLoraFolder={(comfyDir) => {
        setSettingsOpen(false);
        setSettingsFocus(null);
        openScan(comfyDir.trim() ? lorasSubdir(comfyDir) : null);
      }}
    />
  );

  // logo-badge entry: opens instantly with the already-resolved
  // availability; after a dismissal the settings note still opens it
  // via `pending`, falling back to a fresh check when unknown
  const updateDialog = (
    <UpdateDialog
      open={updateOpen}
      onClose={() => setUpdateOpen(false)}
      known={update.available ?? update.pending}
      onDismissed={update.dismiss}
      onFound={update.adoptFound}
    />
  );

  const modelPreviewModal = (
    <CivitaiModelPreview
      preview={modelPreview}
      onClose={() => setModelPreview(null)}
      onAddImage={addImageFromBrowse}
      onAddModel={addModelFromBrowse}
      onOpenModelInApp={openModelInApp}
      onSelectTag={searchTagInExplore}
      downloads={downloads}
      autoAddLora={settings?.auto_add_lora ?? true}
      downloadSubfolders={settings?.download_subfolders ?? {}}
      onChangeDownloadSubfolder={changeDownloadSubfolder}
      onOpenComfySettings={() => {
        setSettingsFocus("downloads");
        setSettingsOpen(true);
      }}
      onOpenKeySettings={() => {
        setSettingsFocus("civitai");
        setSettingsOpen(true);
      }}
    />
  );

  if (view === "browse") {
    return (
      <>
        <CivitaiBrowser
          initialTag={browseTagFocus}
          onExit={() => {
            if (isDetachedExplore) {
              void closeDetachedExplore();
              return;
            }
            setBrowseTagFocus(null);
            setView("shelf");
            void loadLoras();
          }}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenKeySettings={() => {
            setSettingsFocus("civitai");
            setSettingsOpen(true);
          }}
          onOpenComfySettings={() => {
            setSettingsFocus("downloads");
            setSettingsOpen(true);
          }}
          onAddImage={addImageFromBrowse}
          onAddModel={addModelFromBrowse}
          onOpenModelInApp={openModelInApp}
          downloads={downloads}
          autoAddLora={settings?.auto_add_lora ?? true}
          downloadSubfolders={settings?.download_subfolders ?? {}}
          onChangeDownloadSubfolder={changeDownloadSubfolder}
          hasComfyDir={Boolean(settings?.comfyui_models_dir?.trim())}
        />
        {modelPreviewModal}
        {settingsDialog}
        {updateDialog}
      </>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <TopBar
        mode={mode}
        onToggleMode={toggleMode}
        query={query}
        onQuery={(q) => {
          setDraftsView(false);
          setQuery(q);
        }}
        sort={sort}
        onSort={(s) => {
          setDraftsView(false);
          setSort(s);
        }}
        models={models}
        modelOptions={modelOptions}
        onModelsChange={(m) => {
          setDraftsView(false);
          setModels(m);
        }}
        onNew={mode === "prompt" ? openEditorNew : openLoraEditorNew}
        onImportCivitai={() => setImportOpen(true)}
        onBrowse={() => {
          setDraftsView(false);
          setView("browse");
        }}
        onSettings={() => setSettingsOpen(true)}
        updateAvailable={update.available !== null}
        onUpdateOpen={() => setUpdateOpen(true)}
        familyCount={pendingFamilies.length}
        onGroupFamilies={groupPendingFamilies}
        onDismissFamilies={dismissPendingFamilies}
      />

      <FilterBar
        tags={mode === "prompt" ? tags : loraTags}
        selected={selectedTags}
        onToggle={(tag) =>
          setSelectedTags((prev) =>
            prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag],
          )
        }
        onClear={() => {
          setDraftsView(false);
          clearFilters();
        }}
        shown={activeCards.length}
        filtering={anyFilter}
        searching={searching}
        group={currentGroup}
        onOpenGroups={() => {
          setDraftsView(false);
          setGroupsOpen((v) => !v);
        }}
        onOpenTags={() => {
          setDraftsView(false);
          toggleTags();
        }}
        selectMode={selectMode}
        onToggleSelectMode={() => {
          setDraftsView(false);
          toggleSelectMode();
        }}
        draftView={
          shelfDrafts && activeDraftCount > 0
            ? {
                active: draftsView,
                count: activeDraftCount,
                onToggle: () => setDraftsView((v) => !v),
              }
            : null
        }
        lora={mode === "lora"}
        scanChip={
          mode === "lora" ? (
            <LoraScanStatusChip
              scan={loraScan.scan}
              importState={loraScan.importState}
              dismissed={loraScan.toolbarDismissed}
              onOpen={() => setScanOpen(true)}
              onDismiss={loraScan.dismissToolbar}
            />
          ) : null
        }
        updatesSlot={
          mode === "lora" ? (
            <LoraUpdateMenu groups={loraGroups} onOpenLora={openLoraDetail} />
          ) : null
        }
      />

      <div className="relative min-h-0 flex-1">
        <main
          ref={scrollRef}
          id="shelf-scroll"
          style={{ overflowAnchor: "none" }}
          className="scroll-hidden scroll-rail-host relative h-full overflow-y-auto"
        >
        {draftsView && activeDraftCount > 0 && mode === "prompt" ? (
          <DraftShelf
            mode="prompt"
            cardStyle={cardStyle}
            onOpen={openPromptDraft}
            onDiscard={discardDraftById}
          />
        ) : draftsView && activeDraftCount > 0 && mode === "lora" ? (
          <DraftShelf
            mode="lora"
            cardStyle={cardStyle}
            onOpen={openLoraDraft}
            onDiscard={discardDraftById}
          />
        ) : loading && activeCards.length === 0 ? (
          <BootLoader />
        ) : loadError && activeCards.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 pb-16">
            <p className="text-[14px] text-muted">{t("state.error")}</p>
            <button
              type="button"
              className="btn-ghost press cursor-pointer"
              onClick={() => {
                setLoading(true);
                void (mode === "prompt" ? loadCards() : loadLoras());
              }}
            >
              {t("action.retry")}
            </button>
          </div>
        ) : filterEmpty ? (
          <EmptyState
            hasFilters={false}
            lora={mode === "lora"}
            paused={overlayOpen}
            onImport={() => setImportOpen(true)}
            onNew={mode === "prompt" ? openEditorNew : openLoraEditorNew}
            onPaste={() => void pasteGlobally()}
            onClear={() => undefined}
            onScanFolder={() => openScan()}
          />
        ) : activeCards.length === 0 && anyFilter && activeJobs.length === 0 ? (
          <EmptyState
            lora={mode === "lora"}
            hasFilters
            onNew={mode === "prompt" ? openEditorNew : openLoraEditorNew}
            onPaste={() => undefined}
            onClear={clearFilters}
          />
        ) : (
          <AnimatePresence mode="wait" initial={false}>
            {mode === "prompt" ? (
              <motion.div
                key={`prompt-${cardStyle}`}
                exit={{ opacity: 0, y: -12, scale: 0.985 }}
                transition={{ duration: 0.18, ease: "easeOut" }}
              >
                {cardStyle === "explore" ? (
                  <ExploreCardGrid
                    cards={cards}
                    jobs={jobs}
                    onJobRetry={(job) => retryJob(job)}
                    onJobDismiss={dismissJob}
                    onOpen={openDetail}
                    selectMode={selectMode}
                    selection={selection}
                    onToggleSelect={toggleSelect}
                    onTogglePin={toggleCardPin}
                    groups={groups}
                    searching={searching}
                    scrollRef={scrollRef}
                  />
                ) : (
                  <CardGrid
                    cards={cards}
                    jobs={jobs}
                    onJobRetry={(job) => retryJob(job)}
                    onJobDismiss={dismissJob}
                    onOpen={openDetail}
                    selectMode={selectMode}
                    selection={selection}
                    onToggleSelect={toggleSelect}
                    onTogglePin={toggleCardPin}
                    groups={groups}
                    searching={searching}
                    scrollRef={scrollRef}
                  />
                )}
              </motion.div>
            ) : (
              <motion.div
                key={`lora-${cardStyle}`}
                exit={{ opacity: 0, y: -12, scale: 0.985 }}
                transition={{ duration: 0.18, ease: "easeOut" }}
              >
                {cardStyle === "explore" ? (
                  <ExploreLoraGrid
                    loras={loras}
                    jobs={loraJobs}
                    onJobRetry={(job) => retryLoraJob(job)}
                    onJobDismiss={dismissLoraJob}
                    onOpen={openLoraDetail}
                    selectMode={selectMode}
                    selection={selection}
                    onToggleSelect={toggleSelect}
                    onTogglePin={toggleLoraPin}
                    groups={loraGroups}
                    searching={searching}
                    families={groupedFamilies}
                    onOpenFamily={setFamilyOpenId}
                    onToggleFamilyPin={toggleFamilyPin}
                    onToggleFamilySelect={toggleSelectMany}
                    scrollRef={scrollRef}
                  />
                ) : (
                  <LoraGrid
                    loras={loras}
                    jobs={loraJobs}
                    onJobRetry={(job) => retryLoraJob(job)}
                    onJobDismiss={dismissLoraJob}
                    onOpen={openLoraDetail}
                    selectMode={selectMode}
                    selection={selection}
                    onToggleSelect={toggleSelect}
                    onTogglePin={toggleLoraPin}
                    groups={loraGroups}
                    searching={searching}
                    families={groupedFamilies}
                    onOpenFamily={setFamilyOpenId}
                    onToggleFamilyPin={toggleFamilyPin}
                    onToggleFamilySelect={toggleSelectMany}
                    scrollRef={scrollRef}
                  />
                )}
              </motion.div>
            )}
          </AnimatePresence>
        )}
        </main>
        <ScrollRail containerRef={scrollRef} />
      </div>

      <ScrollTopButton containerRef={scrollRef} />

      <GroupsPanel
        open={groupsOpen}
        onClose={() => setGroupsOpen(false)}
        groups={mode === "prompt" ? groups : loraGroups}
        currentGroupId={currentGroup?.id ?? ""}
        selection={selection}
        lora={mode === "lora"}
        onSwitch={switchGroup}
        onChanged={() =>
          void (mode === "prompt" ? loadGroups() : loadLoraGroups())
        }
        onMoved={(toGroup, ids) => void moveSelection(toGroup, ids)}
      />

      <TagsDialog
        open={tagsOpen}
        matchAll={matchAllTags}
        onMatchAllChange={setMatchAllTags}
        onClose={() => setTagsOpen(false)}
        tags={mode === "prompt" ? tags : loraTags}
        selected={selectedTags}
        onToggle={(tag) =>
          setSelectedTags((prev) =>
            prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag],
          )
        }
        onClear={() => setSelectedTags([])}
      />

      {openFamily && (
        <LoraFamilyDialog
          family={openFamily}
          onClose={() => setFamilyOpenId(null)}
          onSplit={splitFamily}
          onOpenLora={(id) => {
            setFamilyOpenId(null);
            setLoraDetailId(id);
          }}
        />
      )}

      {selectMode && (
        <div className="anim-panel fixed bottom-5 left-1/2 z-[80] flex max-w-[calc(100vw-16px)] -translate-x-1/2 items-center gap-1.5 rounded-full bg-ink py-2 pr-2 pl-5 text-on-ink shadow-panel">
          <span className="flex items-center gap-2 text-[13px] font-medium">
            <ListChecks size={14.5} className="shrink-0 opacity-80" />
            {t("groups.selected", { n: selection.length })}
          </span>
          <span className="mx-1 h-4 w-px bg-on-ink/20" aria-hidden />
          <button
            type="button"
            data-groups-trigger
            aria-label={t("select.move")}
            onClick={() => setGroupsOpen(true)}
            disabled={selection.length === 0}
            className="press flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-on-ink/15 px-3.5 text-[12.5px] font-semibold transition-colors hover:bg-on-ink/25 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-on-ink/15"
          >
            <CornerDownRight size={13.5} />
            <span className="hidden sm:inline">{t("select.move")}</span>
          </button>
          {selection.length > 0 && (
            <ConfirmDeleteButton
              compact
              tone="on-dark"
              armed={confirmBulkDelete}
              title={t("select.delete")}
              onClick={() => void deleteSelection()}
            />
          )}
          <button
            type="button"
            onClick={() => setSelection([])}
            className="press flex h-8 cursor-pointer items-center rounded-full px-3 text-[12.5px] font-medium text-on-ink/75 transition-colors hover:text-on-ink"
          >
            {t("select.clear")}
          </button>
          <button
            type="button"
            onClick={() => {
              setSelection([]);
              setSelectMode(false);
            }}
            className="press flex h-8 cursor-pointer items-center gap-1 rounded-full bg-on-ink px-3.5 text-[12.5px] font-semibold text-ink transition-colors hover:bg-on-ink/80"
          >
            <X size={13} />
            {t("select.done")}
          </button>
        </div>
      )}

      {detail && detailId && mode === "prompt" && (
        <CardDetail
          card={detail}
          pinned={detailPinned}
          onTogglePin={toggleCardPin}
          promptIdx={detailPromptIdx}
          onPromptIdxChange={setDetailPromptIdx}
          promptOverride={promptOverride}
          onPromptOverride={setPromptOverride}
          translateLang={settings?.translate_lang ?? ""}
          onOpenSettings={openTranslationSettings}
          suggestions={tags}
          onImportLora={(url) => {
            // jump to the lora shelf so the background job tile is in view
            setMode("lora");
            window.localStorage.setItem("ps-mode", "lora");
            void startLoraImport(url);
          }}
          onOpenModelInApp={openModelInApp}
          suspended={modelPreview !== null}
          hasPrev={cards.findIndex((c) => c.id === detailId) > 0}
          hasNext={cards.findIndex((c) => c.id === detailId) < cards.length - 1}
          onPrev={() => navDetail(-1)}
          onNext={() => navDetail(1)}
          onClose={() => setDetailId(null)}
          onChanged={onDetailChanged}
          onDeleted={() => void handleDeleteCard()}
          onSelectTag={searchCardsByTag}
          onOpenInWindow={() => {
            void openCardDetailWindow(
              detail.id,
              detailTitle(detail.prompt, t("card.noPrompt")),
            ).catch(() => toast(t("toast.error"), "error"));
          }}
        />
      )}

      {modelPreviewModal}

      {loraDetail && loraDetailId && mode === "lora" && (
        <LoraDetail
          lora={loraDetail}
          pinned={loraDetailPinned}
          onTogglePin={toggleLoraPin}
          suggestions={loraTags}
          hasPrev={loras.findIndex((c) => c.id === loraDetailId) > 0}
          hasNext={
            loras.findIndex((c) => c.id === loraDetailId) < loras.length - 1
          }
          onPrev={() => navLoraDetail(-1)}
          onNext={() => navLoraDetail(1)}
          onClose={() => setLoraDetailId(null)}
          onChanged={onLoraDetailChanged}
          onDeleted={() => void handleDeleteLora()}
          onOpenModelInApp={openModelInApp}
          onSelectTag={searchLorasByTag}
          groupOffer={detailFamilyOffer}
          onGroupFamily={groupFamilyFromDetail}
          onOpenInWindow={() => {
            void openLoraDetailWindow(
              loraDetail.id,
              loraDetail.name.trim() || t("app.name"),
            ).catch(() => toast(t("toast.error"), "error"));
          }}
        />
      )}

      {loraEditorOpen && (
        <LoraShelfEditor
          key={`lora-editor-${loraEditorSession}`}
          draftId={loraDraftId}
          singleDraft={!shelfDrafts}
          onNewDraft={startNewLoraDraft}
          staged={loraStaged}
          onStaged={setLoraStaged}
          groupId={loraGroupId}
          suggestions={loraTags}
          onClose={closeLoraEditor}
          onSaved={(fresh: LoraDetailData) => {
            setLoraStaged([]);
            loraStagedRef.current = [];
            closeLoraEditor();
            void loadLoras().then(() => setLoraDetailId(fresh.id));
          }}
        />
      )}

      {editorOpen && (
        <Editor
          key={`editor-${editorSession}`}
          card={editorCard}
          draftId={editorDraftId}
          singleDraft={!shelfDrafts}
          onNewDraft={startNewEditorDraft}
          staged={staged}
          onStaged={setStaged}
          settings={settings}
          groupId={groupId}
          suggestions={tags}
          onClose={closeEditor}
          onSaved={(d) => void onEditorSaved(d)}
          onOpenExisting={(id) => {
            closeEditor();
            setDetailId(id);
          }}
        />
      )}

      {settingsDialog}

      {settings && (
        <LoraScanDialog
          open={scanOpen}
          onClose={() => setScanOpen(false)}
          controller={loraScan}
          settings={settings}
          preferredDir={scanPreferredDir}
          onOpenShelf={() => {
            setView("shelf");
            setMode("lora");
            window.localStorage.setItem("ps-mode", "lora");
            if (scrollRef.current) jumpScroll(scrollRef.current, 0);
          }}
        />
      )}

      {updateDialog}

      <ImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        lora={mode === "lora"}
        onSubmit={(url) =>
          void (mode === "prompt"
            ? startCivitaiImport(url)
            : startLoraImport(url))
        }
      />
      {mode === "prompt" && (
        <DuplicateDialog
          open={dupHits !== null}
          hits={dupHits ?? []}
          proceedKey="dup.proceed"
          onProceed={() => {
            const p = pendingDup.current;
            setDupHits(null);
            pendingDup.current = null;
            if (!p) return;
            updateJob(p.jobId, {
              status: "running",
              hits: undefined,
              pre: undefined,
            });
            void (async () => {
              // the user approved the duplicate — create it without further checks
              const res = p.pre ?? (await api.civitaiImport(p.url));
              // data can change between the warning and the refetch; a page
              // that lost its prompt falls back to the save-anyway dialog
              if (res.no_prompt || !res.prompt.trim()) {
                updateJob(p.jobId, {
                  status: "noprompt",
                  pre: res,
                  hits: undefined,
                });
                return;
              }
              await createFromImport(res);
              updateJob(p.jobId, { status: "done" });
              window.setTimeout(() => removeJob(p.jobId), 900);
            })().catch((e) =>
              updateJob(p.jobId, {
                status: "error",
                error: importErrorToKey(String(e)),
              }),
            );
          }}
          onOpen={(id) => {
            const p = pendingDup.current;
            if (p?.pre?.image)
              void api
                .discardTemp(p.pre.image.temp_path)
                .catch(() => undefined);
            setDupHits(null);
            pendingDup.current = null;
            if (p) removeJob(p.jobId);
            setImportOpen(false);
            setDetailId(id);
          }}
          onClose={() => {
            const p = pendingDup.current;
            // leaving two hits without a decision must not leak the staged image
            if (p?.pre?.image)
              void api
                .discardTemp(p.pre.image.temp_path)
                .catch(() => undefined);
            setDupHits(null);
            pendingDup.current = null;
            if (p) removeJob(p.jobId);
          }}
        />
      )}
      {mode === "prompt" && (
        <MissingPromptDialog
          open={missingPrompt !== null}
          previewUrl={missingPrompt?.preview_url ?? null}
          author={missingPrompt?.author}
          checkpoint={missingPrompt?.checkpoint}
          saving={noPromptSaving}
          onSave={saveWithoutPrompt}
          onCancel={cancelWithoutPrompt}
        />
      )}
      {mode === "lora" && (
        <DuplicateDialog
          open={loraDupHits !== null}
          hits={loraDupHits ?? []}
          proceedKey="dup.proceed"
          lora
          onProceed={() => {
            const p = loraPendingDup.current;
            setLoraDupHits(null);
            loraPendingDup.current = null;
            if (!p) return;
            updateLoraJob(p.jobId, {
              status: "running",
              hits: undefined,
              pre: undefined,
            });
            void (async () => {
              // the user approved the duplicate — create it without further checks
              const res =
                (p.pre as CivitaiLoraImport | null) ??
                (await api.civitaiLoraImport(p.url));
              await createLoraFromImport(res);
              updateLoraJob(p.jobId, { status: "done" });
              window.setTimeout(() => removeLoraJob(p.jobId), 900);
            })().catch((e) =>
              updateLoraJob(p.jobId, {
                status: "error",
                error: importErrorToKey(String(e)),
              }),
            );
          }}
          onOpen={(id) => {
            const p = loraPendingDup.current;
            if (p?.pre) {
              for (const img of p.pre.images)
                void api.discardTemp(img.temp_path).catch(() => undefined);
            }
            setLoraDupHits(null);
            loraPendingDup.current = null;
            if (p) removeLoraJob(p.jobId);
            setImportOpen(false);
            setLoraDetailId(id);
          }}
          onClose={() => {
            const p = loraPendingDup.current;
            if (p?.pre) {
              for (const img of p.pre.images)
                void api.discardTemp(img.temp_path).catch(() => undefined);
            }
            setLoraDupHits(null);
            loraPendingDup.current = null;
            if (p) removeLoraJob(p.jobId);
          }}
        />
      )}

      <ImportReceipts
        items={receipts}
        onOpen={openReceipt}
        onUndo={(id) => void undoImport(id)}
        onExpire={dropReceipt}
      />
      <ImportReceipts
        items={loraReceipts}
        onOpen={openLoraReceipt}
        onUndo={(id) => void undoLoraImport(id)}
        onExpire={(id) =>
          setLoraReceipts((prev) => prev.filter((r) => r.id !== id))
        }
      />

      {dragging && (
        <div className="anim-fade pointer-events-none fixed inset-0 z-[150] flex items-center justify-center bg-canvas/70 backdrop-blur-sm">
          <div className="flex items-center gap-3 rounded-panel border-2 border-dashed border-line-active bg-card px-8 py-7 shadow-panel">
            <ImageDown size={26} strokeWidth={1.4} className="text-ink" />
            <div>
              <p className="t-display text-[16px] text-ink">
                {t("editor.images")}
              </p>
              <p className="text-[12.5px] text-muted">{t("editor.dropHint")}</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [lang, setLang] = useState<Lang>(() => {
    const stored = window.localStorage.getItem("ps-lang");
    return stored === "ru" ? "ru" : "en";
  });
  // Detached card/LoRA detail windows skip the shelf shell entirely.
  const [detachedTarget] = useState(parseDetachedDetailTarget);

  return (
    <I18nProvider lang={lang} setLang={setLang}>
      {detachedTarget ? <DetachedDetail target={detachedTarget} /> : <Shell />}
    </I18nProvider>
  );
}
