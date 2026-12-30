import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { createTimeline, utils } from "animejs";
import { useReducedMotion } from "motion/react";
import { Clock, ImageOff, Images, Layers, NotebookPen, Star } from "lucide-react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type { LoraDraftData, PromptDraftData, StoredDraft } from "../lib/drafts";
import type { CardStyle, Lang } from "../lib/types";
import { ConfirmDeleteButton } from "./ConfirmDeleteButton";
import { GridImage } from "./GridImage";

type DraftShelfProps = {
  cardStyle: CardStyle;
  onOpen: () => void;
  onDiscard: () => void;
} & (
  | { mode: "prompt"; draft: StoredDraft<PromptDraftData> }
  | { mode: "lora"; draft: StoredDraft<LoraDraftData> }
);

// ------------------------------------------------------------------ previews

const DEFAULT_RATIO = 4 / 3;
const COVER_CACHE_MAX = 8;

interface CoverEntry {
  src: string;
  ratio: number;
}

interface CoverState {
  status: "loading" | "ready" | "empty";
  src: string | null;
  ratio: number;
}

const coverCache = new Map<string, CoverEntry>();

function cacheCover(path: string, entry: CoverEntry) {
  coverCache.set(path, entry);
  while (coverCache.size > COVER_CACHE_MAX) {
    const oldest = coverCache.keys().next().value;
    if (oldest === undefined) break;
    coverCache.delete(oldest);
  }
}

function loadImageRatio(src: string): Promise<number> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      const ratio = w > 0 && h > 0 ? w / h : DEFAULT_RATIO;
      resolve(Math.min(1.65, Math.max(0.78, ratio)));
    };
    img.onerror = () => resolve(DEFAULT_RATIO);
    img.src = src;
  });
}

function syncCover(pathsKey: string): CoverState {
  const candidates = pathsKey ? pathsKey.split("\n") : [];
  if (candidates.length === 0) return { status: "empty", src: null, ratio: DEFAULT_RATIO };
  for (const p of candidates) {
    const hit = coverCache.get(p);
    if (hit) return { status: "ready", src: hit.src, ratio: hit.ratio };
  }
  return { status: "loading", src: null, ratio: DEFAULT_RATIO };
}

/**
 * Draft images are temp paths, never base64 frames in localStorage. Rebuild
 * the cover lazily from the first readable file and keep a tiny LRU cache so
 * reopening the drafts view does not re-decode the same photo.
 */
function useDraftCover(paths: string[]): CoverState {
  const key = paths.slice(0, 4).join("\n");
  const [state, setState] = useState(() => ({ key, cover: syncCover(key) }));

  useEffect(() => {
    let alive = true;
    const candidates = key ? key.split("\n") : [];
    const cached = syncCover(key);
    setState({ key, cover: cached });
    if (cached.status !== "loading") return;

    void (async () => {
      for (const p of candidates) {
        try {
          const src = await api.previewImage(p);
          if (!alive) return;
          if (!src) continue;
          const ratio = await loadImageRatio(src);
          if (!alive) return;
          const entry = { src, ratio };
          cacheCover(p, entry);
          setState({ key, cover: { status: "ready", ...entry } });
          return;
        } catch {
          /* missing temp file — try the next image */
        }
      }
      if (alive) setState({ key, cover: { status: "empty", src: null, ratio: DEFAULT_RATIO } });
    })();

    return () => {
      alive = false;
    };
  }, [key]);

  return state.key === key ? state.cover : syncCover(key);
}

// ------------------------------------------------------------------ helpers

const editedFormatters = new Map<string, Intl.DateTimeFormat>();

function formatEdited(lang: Lang, ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const locale = lang === "ru" ? "ru-RU" : "en-US";
  const form = sameDay ? "time" : "date";
  const key = `${locale}:${form}`;
  let formatter = editedFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(
      locale,
      sameDay ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short" },
    );
    editedFormatters.set(key, formatter);
  }
  return formatter.format(d);
}

interface Chip {
  label: string;
  tone: "default" | "trigger" | "meta";
}

// ------------------------------------------------------------------ view

/**
 * The drafts-only shelf: one rich card in the active card language, built
 * from the same draft payload the editor restores. Saving or discarding the
 * draft removes the card and drops the shelf back into its normal view.
 */
export function DraftShelf(props: DraftShelfProps) {
  const { cardStyle, onOpen, onDiscard } = props;
  const { t, lang } = useI18n();
  const reduced = useReducedMotion() ?? false;

  let title: string;
  let chips: Chip[];
  let images: string[];
  let rating = 0;

  if (props.mode === "prompt") {
    const d = props.draft.data;
    title = d.prompt.trim() || t("editor.new.title");
    chips = d.tags.map((label) => ({ label, tone: "default" as const }));
    if (chips.length === 0) {
      if (d.baseModel.trim()) chips.push({ label: d.baseModel.trim(), tone: "meta" });
      if (d.checkpoint.trim()) chips.push({ label: d.checkpoint.trim(), tone: "meta" });
    }
    images = d.images;
    rating = d.rating;
  } else {
    const d = props.draft.data;
    title = d.name.trim() || t("loraeditor.new.title");
    const triggers = d.triggerDraft
      .split(",")
      .map((w) => w.trim())
      .filter(Boolean);
    chips = triggers.map((label) => ({ label, tone: "trigger" as const }));
    for (const label of d.tags) {
      if (chips.length >= 4) break;
      chips.push({ label, tone: "default" });
    }
    if (chips.length === 0 && d.baseModel.trim()) {
      chips.push({ label: d.baseModel.trim(), tone: "meta" });
    }
    images = d.images;
  }

  const shownChips = chips.slice(0, 4);
  const extraChips = chips.length - shownChips.length;
  const cover = useDraftCover(images);
  const edited = props.draft.savedAt > 0
    ? t("draft.editedAt", { time: formatEdited(lang, props.draft.savedAt) })
    : "";
  const isPrompt = props.mode === "prompt";

  const rootRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const introRef = useRef<ReturnType<typeof createTimeline> | null>(null);
  const exitRef = useRef<ReturnType<typeof createTimeline> | null>(null);

  useLayoutEffect(() => {
    const header = headerRef.current;
    const card = cardRef.current;
    if (!header || !card) return;
    if (reduced) {
      utils.set(header, { opacity: 1, y: 0 });
      utils.set(card, { opacity: 1, y: 0, scale: 1 });
      return;
    }
    utils.set(header, { opacity: 0, y: 10 });
    utils.set(card, { opacity: 0, y: 16, scale: 0.985 });
    const tl = createTimeline({ defaults: { ease: "out(3)" } });
    tl.add(header, { opacity: [0, 1], y: [10, 0], duration: 420 }, 0);
    tl.add(card, { opacity: [0, 1], y: [16, 0], scale: [0.985, 1], duration: 560 }, 70);
    introRef.current = tl;
    return () => {
      tl.revert();
      if (introRef.current === tl) introRef.current = null;
    };
  }, [reduced]);

  useEffect(
    () => () => {
      introRef.current?.revert();
      exitRef.current?.revert();
      introRef.current = null;
      exitRef.current = null;
    },
    [],
  );

  // Discard is a two-step action: arm into a red "Are you sure?" pill, then
  // fade the shelf beat before the draft disappears.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const id = window.setTimeout(() => setArmed(false), 2800);
    return () => window.clearTimeout(id);
  }, [armed]);

  const handleDelete = useCallback(() => {
    if (exitRef.current) return;
    if (!armed) {
      setArmed(true);
      return;
    }
    setArmed(false);
    const root = rootRef.current;
    if (!root || reduced) {
      onDiscard();
      return;
    }
    introRef.current?.complete();
    const tl = createTimeline({
      defaults: { ease: "in(2)" },
      onComplete: () => {
        exitRef.current = null;
        onDiscard();
      },
    });
    tl.add(root, { opacity: [1, 0], y: [0, -10], scale: [1, 0.988], duration: 200 }, 0);
    exitRef.current = tl;
  }, [armed, onDiscard, reduced]);

  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const onCardKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onOpen();
    }
  };

  const tileLabel = t("draft.open", { title });
  const imageCount = images.length;
  const editedLabel = edited || t("draft.badge");

  const chipClass = (tone: Chip["tone"]) => {
    if (tone === "trigger") return "bg-violet-soft text-violet";
    if (tone === "meta") return "border border-hairline bg-card text-muted";
    return "bg-parchment text-muted";
  };

  const coverNode = (explore: boolean) => {
    if (cover.status === "ready" && cover.src) {
      return (
        <GridImage
          src={cover.src}
          alt=""
          draggable={false}
          className={
            explore
              ? "xpl-media no-drag"
              : "no-drag h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
          }
        />
      );
    }
    if (cover.status === "loading") {
      return (
        <div
          aria-hidden
          className={`browse-skeleton ${explore ? "absolute inset-0" : "h-full w-full"}`}
        />
      );
    }
    return (
      <div
        className={
          explore
            ? "xpl-empty"
            : "flex h-full w-full flex-col items-center justify-center gap-2 text-faint"
        }
      >
        {isPrompt ? (
          <ImageOff size={explore ? 26 : 30} strokeWidth={1.25} />
        ) : (
          <Layers size={explore ? 26 : 28} strokeWidth={1.25} />
        )}
        <span className={explore ? "px-3 text-center text-[11.5px]" : "text-[12px]"}>
          {t("editor.images.empty")}
        </span>
      </div>
    );
  };

  const classicCard = (
    <article
      className="group relative flex h-full cursor-pointer flex-col overflow-hidden rounded-card border border-hairline bg-card text-left transition-[border-color,transform,box-shadow] duration-200 ease-out hover:-translate-y-0.5 hover:border-line-hover hover:shadow-tile-hover active:scale-[0.992]"
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={onCardKeyDown}
      aria-label={tileLabel}
    >
      <div className="p-2.5 pb-0">
        <div className="relative aspect-[4/3] overflow-hidden rounded-tile bg-parchment">
          {coverNode(false)}
          <span className="draft-pill absolute top-2 left-2 z-10">
            <NotebookPen size={10.5} strokeWidth={2.1} />
            {t("draft.badge")}
          </span>
          {imageCount > 1 && (
            <span className="absolute right-1.5 bottom-1.5 flex items-center gap-1 rounded-full bg-black/55 px-2 py-0.5 text-[10.5px] font-medium text-white backdrop-blur-sm">
              <Images size={10.5} />
              {imageCount}
            </span>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col px-3.5 pt-2.5 pb-3">
        <p className="line-clamp-2 min-h-[2.6em] text-[13.5px] leading-[1.42] text-ink">
          {title}
        </p>

        <div className="mt-2.5 flex min-h-[22px] flex-wrap items-center gap-1">
          {shownChips.map((chip) => (
            <span
              key={`${chip.tone}-${chip.label}`}
              className={`max-w-[104px] truncate rounded-full px-2 py-0.5 text-[11px] ${chipClass(chip.tone)}`}
            >
              {chip.label}
            </span>
          ))}
          {extraChips > 0 && (
            <span
              title={chips.slice(4).map((c) => c.label).join(", ")}
              className="shrink-0 rounded-full border border-dashed border-hairline bg-transparent px-2 py-0.5 text-[11px] font-medium text-faint"
            >
              +{extraChips}
            </span>
          )}
        </div>

        <div className="mt-auto flex items-center justify-between gap-2 pt-2.5">
          <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-faint">
            <Clock size={11.5} className="shrink-0" />
            <span className="truncate">{editedLabel}</span>
            {rating > 0 && (
              <span className="ml-0.5 flex shrink-0 items-center gap-0.5 font-medium text-body">
                <Star size={10.5} className="fill-ink text-ink" />
                {rating}
              </span>
            )}
          </span>
          <span
            onClick={stop}
            onKeyDown={stop}
            className="relative -mr-1 flex shrink-0 items-center"
          >
            <ConfirmDeleteButton
              compact
              armed={armed}
              title={t("draft.discard")}
              onClick={handleDelete}
            />
          </span>
        </div>
      </div>
    </article>
  );

  const exploreCard = (
    <div className="relative w-full" style={{ aspectRatio: String(cover.ratio) }}>
      <article
        className="xpl-card draft-xpl group cursor-pointer"
        onClick={onOpen}
        role="button"
        tabIndex={0}
        onKeyDown={onCardKeyDown}
        aria-label={tileLabel}
      >
        <div className="absolute inset-0">{coverNode(true)}</div>
        <span aria-hidden className="xpl-scrim" />
        <div className="xpl-static-top">
          <span className="draft-pill">
            <NotebookPen size={10.5} strokeWidth={2.1} />
            {t("draft.badge")}
          </span>
        </div>
        <div className="xpl-reveal xpl-bottom">
          <p className="xpl-prompt is-strong" style={{ WebkitLineClamp: 3 }}>
            {title}
          </p>
          {shownChips.length > 0 && (
            <div className="xpl-tags">
              {shownChips.map((chip) => (
                <span
                  key={`${chip.tone}-${chip.label}`}
                  className={`xpl-tag ${chip.tone === "trigger" ? "is-trigger" : ""}`}
                >
                  {chip.label}
                </span>
              ))}
              {extraChips > 0 && (
                <span
                  className="xpl-tag"
                  title={chips.slice(4).map((c) => c.label).join(", ")}
                >
                  +{extraChips}
                </span>
              )}
            </div>
          )}
          <div className="xpl-foot">
            <span className="flex min-w-0 items-center gap-1.5">
              <Clock size={10.5} className="shrink-0" />
              <span className="truncate">{editedLabel}</span>
              {imageCount > 1 && (
                <span className="flex shrink-0 items-center gap-1">
                  <Images size={10.5} />
                  {imageCount}
                </span>
              )}
              {rating > 0 && (
                <span className="flex shrink-0 items-center gap-1 text-white/85">
                  <Star size={10} className="fill-current" />
                  {rating}
                </span>
              )}
            </span>
            <span
              onClick={stop}
              onKeyDown={stop}
              className="relative -mr-1.5 flex shrink-0 items-center"
            >
              <ConfirmDeleteButton
                compact
                tone="on-dark"
                armed={armed}
                title={t("draft.discard")}
                onClick={handleDelete}
              />
            </span>
          </div>
        </div>
      </article>
    </div>
  );

  return (
    <div ref={rootRef} className="px-5 pt-5 pb-10">
      <div ref={headerRef} className="mb-4 flex items-center gap-2.5 px-1">
        <span
          aria-hidden
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-action/10 text-action"
        >
          <NotebookPen size={13.5} strokeWidth={1.9} />
        </span>
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold tracking-[-0.01em] text-ink">
            {t("draft.shelf.title")}
          </h2>
          <p className="truncate text-[11.5px] text-faint">{t("draft.shelf.hint")}</p>
        </div>
      </div>

      <div
        ref={cardRef}
        className={`grid grid-cols-[repeat(auto-fill,minmax(236px,1fr))] gap-4 ${
          cardStyle === "explore" ? "items-start" : ""
        }`}
      >
        {cardStyle === "explore" ? exploreCard : classicCard}
      </div>
    </div>
  );
}
