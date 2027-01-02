import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { animate, createTimeline, svg, utils } from "animejs";
import type { JSAnimation } from "animejs";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ArrowUp, ImageOff, Images, Layers2, Layers, Network, Pin, Star } from "lucide-react";
import { pluralCategory, useI18n } from "../i18n";
import { assetUrl } from "../lib/api";
import { isDetailMiddleClick } from "../lib/detailClick";
import {
  detailTitle,
  openCardDetailWindow,
  openLoraDetailWindow,
} from "../lib/detailWindow";
import { groupColorStyle } from "../lib/groupStyle";
import { useLoraUpdate, useLoraUpdatesSummary } from "../lib/loraUpdates";
import { useTintFlash } from "../lib/tintFlash";
import { coverRatio, useMasonryWall, WALL_GAP } from "../lib/masonryWall";
import type { WallEntry } from "../lib/masonryWall";
import { useCardSize } from "../lib/cardSize";
import { useEntranceWindow } from "../lib/virtualGrid";
import { attachCardGhost, EXPLORE_GHOST_SCALE } from "../lib/dragGhost";
import { GridImage } from "./GridImage";
import { distinctMemberGroups, GroupMark } from "./GroupMark";
import { ImportJobTile, type ImportJob } from "./ImportJobs";
import { CARD_DRAG_TYPE } from "./Grid";
import { TileShell } from "./PinShell";
import type { LoraFamily } from "../lib/loraFamilies";
import type { CardSummary, GroupInfo, LoraSummary } from "../lib/types";

/**
 * The Explore wall — a second card language for both shelves.
 *
 * A paper card is a page: cover, prompt, chips, footer. An Explore card is a
 * photo: the cover *is* the card, cropped to its own aspect ratio and dropped
 * into a masonry column, and everything else waits for the pointer. The two
 * modes therefore share behaviour (drag, pin, select, tint, virtualisation)
 * but not markup — faking one with the other would compromise both.
 *
 * Optimisation is the same idea as the paper grid, taken further: because a
 * cover knows its own ratio, tile heights are pure arithmetic, so the wall
 * needs no measuring pass at all. Only the tiles inside the viewport (plus a
 * screen of overscan) exist in the DOM; the rest is one tall spacer.
 */

// ------------------------------------------------------------------ pieces

interface WallPinProps {
  pinned: boolean;
  onToggle: () => void;
  labelOn: string;
  labelOff: string;
  reduced: boolean | null;
}

/** The pin chip every wall tile shares: glass on hover, a struck gold seal
 * once pinned. Same grammar as the paper cards, tuned for a photo surface. */
function WallPin({ pinned, onToggle, labelOn, labelOff, reduced }: WallPinProps) {
  return (
    <motion.button
      type="button"
      draggable={false}
      className={`pin-chip ${pinned ? "is-on" : ""}`}
      aria-label={pinned ? labelOn : labelOff}
      aria-pressed={pinned}
      title={pinned ? labelOn : labelOff}
      onClick={(e) => {
        e.stopPropagation();
        // Drop the focus before the tile moves, or WebKit scrolls the button
        // back into view and yanks the wall with it.
        if (e.detail > 0) e.currentTarget.blur();
        onToggle();
      }}
      onKeyDown={(e) => e.stopPropagation()}
      whileHover={reduced ? undefined : { scale: 1.08 }}
      whileTap={reduced ? undefined : { scale: 0.88 }}
      transition={{ type: "spring", stiffness: 520, damping: 26 }}
    >
      <motion.span
        key={pinned ? "on" : "off"}
        initial={{ scale: 0.55, rotate: -35, opacity: 0 }}
        animate={{ scale: 1, rotate: 0, opacity: 1 }}
        transition={
          reduced ? { duration: 0 } : { type: "spring", stiffness: 560, damping: 20 }
        }
      >
        <Pin size={14} strokeWidth={2.2} className={pinned ? "fill-current" : undefined} />
      </motion.span>
    </motion.button>
  );
}

/** Shared hover overlay: the scrim, the top badge row and the bottom caption
 * are one gesture, so they share one transition and one reduced-motion path. */
const REVEAL_CLASS = "xpl-reveal";

/**
 * "Downloaded" seal for the Explore lora card.
 *
 * The mark sits beside the model-type badge and waits for the card to be
 * addressed by pointer or keyboard — the photo stays the card. Anime.js owns
 * the reveal: the frosted capsule blooms out of the badge row, a soft emerald
 * ring leaves the check disc, and the tick strokes itself. Everything is
 * transform / opacity / SVG draw, scoped to the tile and cancelled on leave
 * or unmount. Reduced motion skips the choreography; CSS shows the final state.
 */
function useDownloadedSeal(enabled: boolean, reduced: boolean | null) {
  const badgeRef = useRef<HTMLSpanElement | null>(null);
  const tickRef = useRef<SVGPathElement | null>(null);
  const haloRef = useRef<HTMLSpanElement | null>(null);
  const tlRef = useRef<ReturnType<typeof createTimeline> | null>(null);
  const drawableRef = useRef<ReturnType<typeof svg.createDrawable>[number] | null>(null);
  const wantedRef = useRef(false);

  const stop = useCallback(() => {
    tlRef.current?.cancel();
    tlRef.current = null;
  }, []);

  // A recycled wall tile must not leave a tween behind in the engine.
  useEffect(
    () => () => {
      stop();
      drawableRef.current = null;
    },
    [stop],
  );

  // Select mode / download state changes unmount the seal (or swap its node).
  useEffect(() => {
    if (enabled) return;
    tlRef.current?.revert();
    tlRef.current = null;
    drawableRef.current = null;
    wantedRef.current = false;
  }, [enabled]);

  const play = useCallback(
    (on: boolean) => {
      if (!enabled || reduced) return;
      if (wantedRef.current === on) return;
      wantedRef.current = on;
      const badge = badgeRef.current;
      if (!badge) return;
      stop();
      const tl = createTimeline();

      if (!on) {
        // Tween back from wherever the entrance may have been interrupted.
        tl.add(badge, {
          opacity: 0,
          y: -3,
          scale: 0.86,
          duration: 170,
          ease: "in(2)",
        });
        tlRef.current = tl;
        return;
      }

      const tick = tickRef.current;
      const halo = haloRef.current;
      let drawable: ReturnType<typeof svg.createDrawable>[number] | null = null;
      if (tick) {
        if (!drawableRef.current) {
          drawableRef.current = svg.createDrawable(tick)[0] ?? null;
        }
        drawable = drawableRef.current;
        // Hide the tick before its draw tween starts on the timeline.
        if (drawable) tl.set(drawable, { draw: "0 0" }, 0);
      }

      tl.add(
        badge,
        {
          opacity: [0, 1],
          y: [-5, 0],
          scale: [0.8, 1],
          duration: 380,
          ease: "outBack(1.35)",
        },
        0,
      );
      if (halo) {
        tl.add(
          halo,
          {
            opacity: [0.65, 0],
            scale: [0.55, 2.05],
            duration: 480,
            ease: "out(3)",
          },
          50,
        );
      }
      if (drawable) {
        tl.add(
          drawable,
          { draw: ["0 0", "0 1"], duration: 260, ease: "out(2)" },
          130,
        );
      }
      tlRef.current = tl;
    },
    [enabled, reduced, stop],
  );

  // Hover and keyboard focus both reveal the card's details; the seal follows
  // the same rules and stays up while either one still holds the card.
  const bind = {
    onPointerEnter: (e: React.PointerEvent<HTMLElement>) => {
      if (e.pointerType !== "touch") play(true);
    },
    onPointerLeave: (e: React.PointerEvent<HTMLElement>) => {
      if (e.pointerType === "touch") return;
      const el = e.currentTarget;
      if (el.matches(":focus-visible") || el.querySelector(":focus-visible")) return;
      play(false);
    },
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      if (e.target instanceof Element && e.target.matches(":focus-visible")) play(true);
    },
    onBlur: (e: React.FocusEvent<HTMLElement>) => {
      const el = e.currentTarget;
      if (el.contains(e.relatedTarget as Node | null)) return;
      if (el.matches(":hover")) return;
      play(false);
    },
  };

  return { badgeRef, tickRef, haloRef, bind };
}

// ------------------------------------------------------------------ prompt card

interface ExploreCardProps {
  card: CardSummary;
  /** Height only selects a 2- or 3-line caption; the box itself is CSS-sized
   * by WallCell, so exact pixel height must not invalidate the memo. */
  compact: boolean;
  delay: number;
  enter: boolean;
  selectMode: boolean;
  selected: boolean;
  onOpen: (id: string) => void;
  onToggleSelect: (id: string) => void;
  onTogglePin: (id: string, pinned: boolean) => void;
  selection: string[];
  group: GroupInfo | null;
  searching: boolean;
}

function ExploreCardBase({
  card,
  compact,
  delay,
  enter,
  selectMode,
  selected,
  onOpen,
  onToggleSelect,
  onTogglePin,
  selection,
  group,
  searching,
}: ExploreCardProps) {
  const { formatDate, t, lang } = useI18n();
  const reduced = useReducedMotion();
  const tint = group?.color ?? "";
  const groupName = group?.name ?? "";
  const tintStyle = tint ? groupColorStyle(tint) : undefined;
  const tinted = Boolean(tintStyle);
  const tintFlash = useTintFlash(tint);
  const [dragging, setDragging] = useState(false);
  const [stagger] = useState(() => Math.min(delay, 320));
  const [entrance] = useState(enter);

  const plural = pluralCategory(lang, card.variant_count);
  const variantKey =
    plural === "one" || plural === "few" || plural === "many" ? plural : "other";
  const variantLabel = t(`variant.more.${variantKey}`, { n: card.variant_count });
  // A short tile can only afford two lines of prompt before the caption
  // starts crowding the photo.
  const lines = compact ? 2 : 3;

  const activate = () => {
    if (selectMode) onToggleSelect(card.id);
    else onOpen(card.id);
  };

  const onDragStart = (e: React.DragEvent) => {
    const ids = selected ? selection : [card.id];
    try {
      e.dataTransfer.setData(CARD_DRAG_TYPE, JSON.stringify(ids));
      e.dataTransfer.setData("text/plain", `promptshelf:${ids.length}`);
    } catch {
      /* some engines restrict custom types */
    }
    e.dataTransfer.effectAllowed = "move";
    attachCardGhost(e, {
      title: card.prompt.trim() || t("card.noPrompt"),
      count: ids.length,
      scale: EXPLORE_GHOST_SCALE,
    });
    window.setTimeout(() => setDragging(true), 0);
  };

  return (
    <motion.article
      className={`xpl-card group ${entrance ? "anim-tile " : ""}${
        tinted ? "is-tinted " : ""
      }${card.pinned ? "is-pinned " : ""}${dragging ? "is-dragging " : ""}${
        searching ? "is-searching " : ""
      }${selectMode ? "is-selecting " : ""}`}
      style={{
        ...(entrance ? { animationDelay: `${stagger}ms` } : {}),
        ...tintStyle,
      }}
      onClick={activate}
      role="button"
      tabIndex={0}
      draggable={!selectMode}
      onDragStartCapture={onDragStart}
      onDragEndCapture={() => setDragging(false)}
      onMouseDown={(e) => {
        if (isDetailMiddleClick(e, selectMode)) e.preventDefault();
      }}
      onAuxClick={(e) => {
        if (!isDetailMiddleClick(e, selectMode)) return;
        e.preventDefault();
        void openCardDetailWindow(
          card.id,
          detailTitle(card.prompt, t("card.noPrompt")),
        ).catch(() => undefined);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      }}
    >
      {tinted && tintFlash > 0 && !reduced && (
        <motion.span
          key={`tint-${tintFlash}`}
          inherit={false}
          aria-hidden
          className="tile-tint-flash"
          initial={{ opacity: 0.8, scale: 0.96 }}
          animate={{ opacity: 0, scale: 1.04 }}
          transition={{ duration: 0.72, ease: [0.22, 1, 0.36, 1] }}
        />
      )}

      {selectMode && (
        <span
          aria-hidden
          className={`xpl-check ${selected ? "is-on" : ""}`}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 6 9 17l-5-5" />
          </svg>
        </span>
      )}

      <div data-ghost-box className="absolute inset-0">
        {card.cover ? (
          <GridImage
            src={assetUrl(card.cover.thumb)}
            alt=""
            draggable={false}
            loading="lazy"
            decoding="async"
            className="xpl-media no-drag"
          />
        ) : (
          <div className="xpl-empty">
            <ImageOff size={26} strokeWidth={1.3} />
            <span className="line-clamp-2 px-3 text-center text-[11.5px]">
              {card.prompt.trim() || t("card.noPrompt")}
            </span>
          </div>
        )}
      </div>

      <span aria-hidden className="xpl-scrim" />

      {searching && (
        <div className="xpl-top-stack">
          <div className="xpl-group-marks">
            <GroupMark group={group} variant="glass" />
          </div>
        </div>
      )}

      {/* top badges: what the photo cannot say about itself */}
      <div className={`${REVEAL_CLASS} xpl-top`}>
        <span className="flex flex-wrap items-center gap-1.5">
          {card.image_count > 1 && (
            <span className="xpl-glass">
              <Images size={10.5} strokeWidth={2.2} />
              {card.image_count}
            </span>
          )}
          {card.workflow && (
            <span className="xpl-glass" title={t("card.workflow")}>
              <Network size={10.5} strokeWidth={2.2} />
              {card.workflow.node_count}
            </span>
          )}
        </span>
      </div>

      {!selectMode && !dragging && (
        <div
          className={`xpl-pin-wrap ${
            card.pinned
              ? "is-on"
              : "pointer-events-none -translate-y-1 opacity-0 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:translate-y-0 group-focus-within:opacity-100"
          }`}
        >
          <WallPin
            pinned={card.pinned}
            onToggle={() => onTogglePin(card.id, !card.pinned)}
            labelOn={t("card.unpin")}
            labelOff={t("card.pin")}
            reduced={reduced}
          />
        </div>
      )}

      <div className={`${REVEAL_CLASS} xpl-bottom`}>
        <p
          className="xpl-prompt"
          style={{ WebkitLineClamp: lines }}
        >
          {card.prompt.trim() ? card.prompt : <span className="text-white/55">{t("card.noPrompt")}</span>}
        </p>

        {card.tags.length > 0 && (
          <div className="xpl-tags">
            {card.tags.slice(0, 3).map((tag) => (
              <span key={tag} className="xpl-tag">
                {tag}
              </span>
            ))}
            {card.tags.length > 3 && (
              <span className="xpl-tag" title={card.tags.slice(3).join(", ")}>
                +{card.tags.length - 3}
              </span>
            )}
          </div>
        )}

        <div className="xpl-foot">
          <span className="flex min-w-0 items-center gap-1.5">
            {tinted && (
              <span
                role="img"
                aria-label={groupName || t("groups.default")}
                title={groupName || t("groups.default")}
                className="tile-group-dot"
              />
            )}
            <span className="truncate">{formatDate(card.created_at)}</span>
          </span>
          <span className="flex shrink-0 items-center gap-2.5">
            {card.variant_count > 0 && (
              <span className="flex items-center gap-1" title={variantLabel}>
                <Layers2 size={11} strokeWidth={2.1} />
                {card.variant_count}
              </span>
            )}
            {card.rating > 0 && (
              <span className="flex items-center gap-1 text-white/85">
                <Star size={10.5} className="fill-current" />
                {card.rating}
              </span>
            )}
          </span>
        </div>
      </div>
    </motion.article>
  );
}

const ExploreCard = memo(ExploreCardBase, (a: ExploreCardProps, b: ExploreCardProps) => (
  a.card === b.card &&
  a.compact === b.compact &&
  a.selected === b.selected &&
  a.selectMode === b.selectMode &&
  a.selection === b.selection &&
  a.onOpen === b.onOpen &&
  a.onToggleSelect === b.onToggleSelect &&
  a.onTogglePin === b.onTogglePin &&
  a.group === b.group &&
  a.searching === b.searching
));

// ------------------------------------------------------------------ lora card

interface ExploreLoraCardProps {
  lora: LoraSummary;
  compact: boolean;
  delay: number;
  enter: boolean;
  selectMode: boolean;
  selected: boolean;
  onOpen: (id: string) => void;
  onToggleSelect: (id: string) => void;
  onTogglePin: (id: string, pinned: boolean) => void;
  group: GroupInfo | null;
  searching: boolean;
}

function ExploreLoraCardBase({
  lora,
  compact,
  delay,
  enter,
  selectMode,
  selected,
  onOpen,
  onToggleSelect,
  onTogglePin,
  group,
  searching,
}: ExploreLoraCardProps) {
  const { formatDate, t } = useI18n();
  const reduced = useReducedMotion();
  const tint = group?.color ?? "";
  const groupName = group?.name ?? "";
  const tintStyle = tint ? groupColorStyle(tint) : undefined;
  const tinted = Boolean(tintStyle);
  const tintFlash = useTintFlash(tint);
  const [dragging, setDragging] = useState(false);
  const [stagger] = useState(() => Math.min(delay, 320));
  const [entrance] = useState(enter);
  const lines = compact ? 2 : 3;
  const seal = useDownloadedSeal(lora.downloaded && !selectMode, reduced);
  const update = useLoraUpdate(lora.id);
  const updateVersions = update?.versions ?? [];
  const hasUpdate = updateVersions.length > 0;
  const updateLatest =
    updateVersions[0]?.name?.trim() || t("updates.versionFallback");
  const updateHint = hasUpdate
    ? updateVersions.length > 1
      ? t("updates.card.hintMany", {
          n: updateVersions.length,
          version: updateLatest,
        })
      : t("updates.card.hint", { version: updateLatest })
    : "";

  const activate = () => {
    if (selectMode) onToggleSelect(lora.id);
    else onOpen(lora.id);
  };

  const onDragStart = (e: React.DragEvent) => {
    try {
      e.dataTransfer.setData(CARD_DRAG_TYPE, JSON.stringify([lora.id]));
      e.dataTransfer.setData("text/plain", `promptshelf:${lora.name}`);
    } catch {
      /* some engines restrict custom types */
    }
    e.dataTransfer.effectAllowed = "move";
    attachCardGhost(e, {
      title: lora.name,
      strong: true,
      badge: lora.primary_tag ?? undefined,
      meta: lora.base_model ?? undefined,
      scale: EXPLORE_GHOST_SCALE,
    });
    window.setTimeout(() => setDragging(true), 0);
  };

  return (
    <motion.article
      className={`xpl-card group ${entrance ? "anim-tile " : ""}${
        tinted ? "is-tinted " : ""
      }${lora.pinned ? "is-pinned " : ""}${dragging ? "is-dragging " : ""}${
        searching ? "is-searching " : ""
      }${selectMode ? "is-selecting " : ""}`}
      style={{
        ...(entrance ? { animationDelay: `${stagger}ms` } : {}),
        ...tintStyle,
      }}
      onClick={activate}
      role="button"
      tabIndex={0}
      draggable={!selectMode}
      onDragStartCapture={onDragStart}
      onDragEndCapture={() => setDragging(false)}
      {...seal.bind}
      onMouseDown={(e) => {
        if (isDetailMiddleClick(e, selectMode)) e.preventDefault();
      }}
      onAuxClick={(e) => {
        if (!isDetailMiddleClick(e, selectMode)) return;
        e.preventDefault();
        void openLoraDetailWindow(
          lora.id,
          lora.name.trim() || t("app.name"),
        ).catch(() => undefined);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      }}
    >
      {tinted && tintFlash > 0 && !reduced && (
        <motion.span
          key={`tint-${tintFlash}`}
          inherit={false}
          aria-hidden
          className="tile-tint-flash"
          initial={{ opacity: 0.8, scale: 0.96 }}
          animate={{ opacity: 0, scale: 1.04 }}
          transition={{ duration: 0.72, ease: [0.22, 1, 0.36, 1] }}
        />
      )}

      {selectMode && <span aria-hidden className={`xpl-check ${selected ? "is-on" : ""}`}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 6 9 17l-5-5" />
        </svg>
      </span>}

      <div data-ghost-box className="absolute inset-0">
        {lora.cover ? (
          <GridImage
            src={assetUrl(lora.cover.thumb)}
            alt=""
            draggable={false}
            loading="lazy"
            decoding="async"
            className="xpl-media no-drag"
          />
        ) : (
          <div className="xpl-empty">
            <Layers size={26} strokeWidth={1.3} />
            <span className="line-clamp-2 px-3 text-center text-[11.5px]">{lora.name}</span>
          </div>
        )}
      </div>

      <span aria-hidden className="xpl-scrim" />

      {/* Search marks and the model-type labels share one top-left stack so
          the labels flow below the mark row, even when a multi-group deck
          wraps its marks. */}
      <div className="xpl-top-stack">
        {searching && (
          <div className="xpl-group-marks">
            <GroupMark group={group} variant="glass" />
          </div>
        )}
        {!selectMode && (lora.primary_tag || lora.downloaded) && (
          <div className="xpl-static-top">
            {lora.primary_tag && <span className="xpl-kind">{lora.primary_tag}</span>}
            {lora.downloaded && (
              <span
                ref={seal.badgeRef}
                className="xpl-dl"
                role="img"
                aria-label={t("lora.downloaded")}
                title={t("lora.downloaded.hint")}
              >
                <span ref={seal.haloRef} aria-hidden className="xpl-dl__halo" />
                <span aria-hidden className="xpl-dl__check">
                  <svg viewBox="0 0 24 24" fill="none">
                    <path
                      ref={seal.tickRef}
                      d="M5.5 12.7 10 17.2 18.6 7.6"
                      stroke="currentColor"
                      strokeWidth="3.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
                <span className="xpl-dl__label">{t("lora.downloaded")}</span>
              </span>
            )}
          </div>
        )}
      </div>

      {!selectMode && !dragging && (
        <div
          className={`xpl-pin-wrap ${
            lora.pinned
              ? "is-on"
              : "pointer-events-none -translate-y-1 opacity-0 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:translate-y-0 group-focus-within:opacity-100"
          }`}
        >
          <WallPin
            pinned={lora.pinned}
            onToggle={() => onTogglePin(lora.id, !lora.pinned)}
            labelOn={t("card.unpin")}
            labelOff={t("card.pin")}
            reduced={reduced}
          />
        </div>
      )}

      <div className={`${REVEAL_CLASS} xpl-bottom`}>
        {hasUpdate && (
          <span
            role="img"
            aria-label={updateHint}
            title={updateHint}
            className="inline-flex w-fit max-w-full items-center gap-1 rounded-full bg-action px-2 py-[3px] text-[10px] font-semibold text-white shadow-chip"
          >
            <ArrowUp size={10} strokeWidth={2.8} className="shrink-0" aria-hidden />
            <span className="min-w-0 truncate">{updateLatest}</span>
            {updateVersions.length > 1 && (
              <span className="shrink-0 rounded-full bg-white/20 px-1 text-[9px] font-bold leading-[1.35] tabular-nums">
                +{updateVersions.length - 1}
              </span>
            )}
          </span>
        )}

        <p className="xpl-prompt is-strong" style={{ WebkitLineClamp: lines }}>
          {lora.name}
        </p>

        {(lora.trigger_words.length > 0 || lora.tags.length > 0) && (
          <div className="xpl-tags">
            {lora.trigger_words.length > 0
              ? lora.trigger_words.slice(0, 2).map((tw) => (
                  <span key={tw} className="xpl-tag is-trigger">
                    {tw}
                  </span>
                ))
              : lora.tags.slice(0, 2).map((tag) => (
                  <span key={tag} className="xpl-tag">
                    {tag}
                  </span>
                ))}
            {lora.trigger_words.length > 2 && (
              <span
                className="xpl-tag"
                title={lora.trigger_words.slice(2).join(", ")}
              >
                +{lora.trigger_words.length - 2}
              </span>
            )}
          </div>
        )}

        <div className="xpl-foot">
          <span className="flex min-w-0 items-center gap-1.5">
            {tinted && (
              <span
                role="img"
                aria-label={groupName || t("groups.default")}
                title={groupName || t("groups.default")}
                className="tile-group-dot"
              />
            )}
            <span className="truncate">{formatDate(lora.created_at)}</span>
          </span>
          <span className="flex shrink-0 items-center gap-2.5">
            {lora.base_model && (
              <span className="max-w-[110px] truncate rounded-full bg-white/12 px-1.5 py-[1px] text-[9.5px] font-medium text-white/75">
                {lora.base_model}
              </span>
            )}
            {lora.rating > 0 && (
              <span className="flex items-center gap-1 text-white/85">
                <Star size={10.5} className="fill-current" />
                {lora.rating}
              </span>
            )}
          </span>
        </div>
      </div>
    </motion.article>
  );
}

const ExploreLoraCard = memo(ExploreLoraCardBase, (a: ExploreLoraCardProps, b: ExploreLoraCardProps) => (
  a.lora === b.lora &&
  a.compact === b.compact &&
  a.selected === b.selected &&
  a.selectMode === b.selectMode &&
  a.onOpen === b.onOpen &&
  a.onToggleSelect === b.onToggleSelect &&
  a.onTogglePin === b.onTogglePin &&
  a.group === b.group &&
  a.searching === b.searching
));

// ------------------------------------------------------------------ family card

interface ExploreFamilyCardProps {
  family: LoraFamily;
  compact: boolean;
  delay: number;
  enter: boolean;
  selectMode: boolean;
  selected: boolean;
  onOpen: (id: string) => void;
  onTogglePin: (memberIds: string[], pinned: boolean) => void;
  onToggleSelect: (memberIds: string[]) => void;
  groupsById: Map<string, GroupInfo>;
  searching: boolean;
}

function ExploreFamilyCardBase({
  family,
  compact,
  delay,
  enter,
  selectMode,
  selected,
  onOpen,
  onTogglePin,
  onToggleSelect,
  groupsById,
  searching,
}: ExploreFamilyCardProps) {
  const { t, lang, formatDate } = useI18n();
  const reduced = useReducedMotion();
  const [dragging, setDragging] = useState(false);
  const [stagger] = useState(() => Math.min(delay, 320));
  const [entrance] = useState(enter);
  const familyGroups = searching ? distinctMemberGroups(family, groupsById) : [];
  const pinned = family.members.every((lora) => lora.pinned);
  const memberIds = family.members.map((lora) => lora.id);
  const updateSummary = useLoraUpdatesSummary(memberIds);
  const cover = family.members[0].cover;
  const lines = compact ? 2 : 3;

  const n = family.members.length;
  const variantKey: "one" | "few" | "many" | "other" =
    lang === "ru"
      ? n % 10 === 1 && n % 100 !== 11
        ? "one"
        : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)
          ? "few"
          : "many"
      : n === 1
        ? "one"
        : "other";
  const variantLabel = t(`family.variants.${variantKey}`, { n });

  const activate = () => {
    if (selectMode) onToggleSelect(memberIds);
    else onOpen(family.id);
  };

  const onDragStart = (e: React.DragEvent) => {
    try {
      e.dataTransfer.setData(CARD_DRAG_TYPE, JSON.stringify(memberIds));
      e.dataTransfer.setData("text/plain", `promptshelf:${memberIds.length}`);
    } catch {
      /* some engines restrict custom types */
    }
    e.dataTransfer.effectAllowed = "move";
    attachCardGhost(e, {
      title: family.name,
      strong: true,
      count: memberIds.length,
      badge: t(family.reason === "version" ? "family.badge.version" : "family.badge.model"),
      meta: variantLabel,
      scale: EXPLORE_GHOST_SCALE,
    });
    window.setTimeout(() => setDragging(true), 0);
  };

  return (
    <motion.article
      className={`xpl-card group ${entrance ? "anim-tile " : ""}${
        pinned ? "is-pinned " : ""
      }${dragging ? "is-dragging " : ""}${
        searching ? "is-searching " : ""
      }${selectMode ? "is-selecting " : ""}`}
      style={entrance ? { animationDelay: `${stagger}ms` } : undefined}
      onClick={activate}
      role="button"
      tabIndex={0}
      draggable={!selectMode}
      onDragStartCapture={onDragStart}
      onDragEndCapture={() => setDragging(false)}
      aria-label={`${family.name} — ${variantLabel}`}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      }}
    >
      {selectMode && (
        <span aria-hidden className={`xpl-check ${selected ? "is-on" : ""}`}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 6 9 17l-5-5" />
          </svg>
        </span>
      )}

      <div data-ghost-box className="absolute inset-0">
        {cover ? (
          <GridImage
            src={assetUrl(cover.thumb)}
            alt=""
            draggable={false}
            loading="lazy"
            decoding="async"
            className="xpl-media no-drag"
          />
        ) : (
          <div className="xpl-empty">
            <Layers2 size={26} strokeWidth={1.3} />
            <span className="line-clamp-2 px-3 text-center text-[11.5px]">{family.name}</span>
          </div>
        )}
      </div>

      <span aria-hidden className="xpl-scrim" />

      {/* The deck reads as a deck even before the hover: a blue reason badge
          and the variant count, both borrowed from the paper family tile. */}
      <div className="xpl-top-stack">
        {familyGroups.length > 0 && (
          <div className="xpl-group-marks">
            {familyGroups.map(({ key, group }, index) => (
              <GroupMark key={key} group={group} variant="glass" delay={index * 45} />
            ))}
          </div>
        )}
        <div className="xpl-static-top">
          <span className="xpl-kind is-deck">
            {t(family.reason === "version" ? "family.badge.version" : "family.badge.model")}
          </span>
          <span className="xpl-glass">
            <Layers2 size={10.5} strokeWidth={2.2} />
            {n}
          </span>
        </div>
      </div>

      {!selectMode && !dragging && (
        <div
          className={`xpl-pin-wrap ${
            pinned
              ? "is-on"
              : "pointer-events-none -translate-y-1 opacity-0 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:translate-y-0 group-focus-within:opacity-100"
          }`}
        >
          <WallPin
            pinned={pinned}
            onToggle={() => onTogglePin(memberIds, !pinned)}
            labelOn={t("family.unpin")}
            labelOff={t("family.pin")}
            reduced={reduced}
          />
        </div>
      )}

      <div className={`${REVEAL_CLASS} xpl-bottom`}>
        {updateSummary.members > 0 && (
          <span
            role="img"
            aria-label={t("updates.card.hintFamily", {
              n: updateSummary.members,
            })}
            title={t("updates.card.hintFamily", {
              n: updateSummary.members,
            })}
            className="inline-flex w-fit items-center gap-1 rounded-full bg-action px-2 py-[3px] text-[10px] font-semibold text-white shadow-chip"
          >
            <ArrowUp size={10} strokeWidth={2.8} aria-hidden />
            {t("updates.card.family")}
            <span className="rounded-full bg-white/20 px-1 text-[9px] font-bold leading-[1.35] tabular-nums">
              {updateSummary.members}
            </span>
          </span>
        )}

        <p className="xpl-prompt is-strong" style={{ WebkitLineClamp: lines }}>
          {family.name}
        </p>

        <div className="xpl-tags">
          {family.members.slice(0, 2).map((lora) => (
            <span key={lora.id} className="xpl-tag" title={lora.name}>
              {lora.base_model || lora.name}
            </span>
          ))}
        </div>

        <div className="xpl-foot">
          <span className="truncate">{formatDate(family.members[0].created_at)}</span>
          <span className="flex shrink-0 items-center gap-1 text-white/85">
            <Layers2 size={11} strokeWidth={2.1} />
            {variantLabel}
          </span>
        </div>
      </div>
    </motion.article>
  );
}

const ExploreFamilyCard = memo(ExploreFamilyCardBase);

// ------------------------------------------------------------------ wall

interface WallFrameProps {
  containerRef: RefObject<HTMLDivElement>;
  totalHeight: number;
  children: React.ReactNode;
}

/** The single tall spacer the windowed tiles are positioned against. */
function WallFrame({ containerRef, totalHeight, children }: WallFrameProps) {
  return (
    <div ref={containerRef} className="relative" style={{ height: totalHeight }}>
      {children}
    </div>
  );
}

interface WallCellProps {
  left: number;
  top: number;
  width: number;
  height: number;
  children: React.ReactNode;
}

/** One absolutely placed cell. A grid (like a shelf row) so the tile stretches
 * to the cell on both axes — a block child would collapse to zero height.
 *
 * Geometry is owned by Anime.js after mount: React only passes the target, and
 * each stop change tweens from the cell's current painted box to the new one.
 * The slider emits whole stops, so an animation is created on a stop change
 * (not per pointer pixel) and only for mounted cells. The previous tween is
 * paused and reverted with the cell; reduced motion sets the box directly. */
function WallCell({ left, top, width, height, children }: WallCellProps) {
  const ref = useRef<HTMLDivElement>(null);
  const animRef = useRef<JSAnimation | null>(null);
  const pausedRef = useRef<JSAnimation[]>([]);
  const targetRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  const reduced = useReducedMotion() ?? false;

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

    // Interrupt the in-flight tween without snapping: pause keeps the current
    // painted values, which become the start of the next tween.
    if (animRef.current) {
      animRef.current.pause();
      pausedRef.current.push(animRef.current);
      animRef.current = null;
    }

    if (reduced) {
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
      duration: 280,
      ease: "out(3)",
    });
  }, [left, top, width, height, reduced]);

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
    <div ref={ref} className="absolute grid">
      {children}
    </div>
  );
}

function JobsStrip({
  jobs,
  onJobRetry,
  onJobDismiss,
  lora,
  columns,
}: {
  jobs: ImportJob[];
  onJobRetry: (job: ImportJob) => void;
  onJobDismiss: (id: string) => void;
  lora?: boolean;
  /** The wall's current column count, so placeholders match its geometry. */
  columns: number;
}) {
  return (
    <div
      className="jobs-strip relative grid gap-4"
      style={{ gridTemplateColumns: `repeat(${Math.max(1, columns)}, minmax(0, 1fr))` }}
    >
      <AnimatePresence mode="popLayout">
        {jobs.map((job) => (
          <ImportJobTile
            key={job.id}
            job={job}
            onRetry={onJobRetry}
            onDismiss={onJobDismiss}
            lora={lora}
          />
        ))}
      </AnimatePresence>
    </div>
  );
}

// ------------------------------------------------------------------ grids

interface ExploreCardGridProps {
  cards: CardSummary[];
  jobs: ImportJob[];
  onJobRetry: (job: ImportJob) => void;
  onJobDismiss: (id: string) => void;
  onOpen: (id: string) => void;
  selectMode: boolean;
  selection: string[];
  onToggleSelect: (id: string) => void;
  onTogglePin: (id: string, pinned: boolean) => void;
  groups: GroupInfo[];
  /** Text query active: the wall is a cross-group result list. */
  searching: boolean;
  scrollRef: RefObject<HTMLElement | null>;
}

export function ExploreCardGrid({
  cards,
  jobs,
  onJobRetry,
  onJobDismiss,
  onOpen,
  selectMode,
  selection,
  onToggleSelect,
  onTogglePin,
  groups,
  searching,
  scrollRef,
}: ExploreCardGridProps) {
  const entering = useEntranceWindow();
  const cardSize = useCardSize();
  const groupsById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);
  const entries = useMemo<WallEntry[]>(
    () => cards.map((card) => ({ key: card.id, ratio: coverRatio(card.cover) })),
    [cards],
  );
  const { containerRef, columns, tiles, totalHeight, ready } = useMasonryWall({
    entries,
    scrollRef,
    cardSize,
    gap: WALL_GAP,
    revision: jobs.length,
  });

  return (
    <div className="px-5 pt-5 pb-10">
      <JobsStrip
        jobs={jobs}
        onJobRetry={onJobRetry}
        onJobDismiss={onJobDismiss}
        columns={columns}
      />

      <WallFrame containerRef={containerRef} totalHeight={totalHeight}>
        {ready &&
          tiles.map((tile) => {
            const card = cards[tile.index];
            if (!card) return null;
            const group = groupsById.get(card.group_id);
            const enter = entering && tile.index < 14;
            return (
              <WallCell
                key={card.id}
                left={tile.left}
                top={tile.top}
                width={tile.width}
                height={tile.height}
              >
                <TileShell pinned={card.pinned}>
                  <ExploreCard
                    card={card}
                    compact={tile.height < 196}
                    delay={enter ? tile.index * 26 : 0}
                    enter={enter}
                    selectMode={selectMode}
                    selected={selection.includes(card.id)}
                    onOpen={onOpen}
                    onToggleSelect={onToggleSelect}
                    onTogglePin={onTogglePin}
                    selection={selection}
                    group={group ?? null}
                    searching={searching}
                  />
                </TileShell>
              </WallCell>
            );
          })}
      </WallFrame>
    </div>
  );
}

type LoraEntry =
  | { kind: "lora"; key: string; lora: LoraSummary }
  | { kind: "family"; key: string; family: LoraFamily };

interface ExploreLoraGridProps {
  loras: LoraSummary[];
  jobs: ImportJob[];
  onJobRetry: (job: ImportJob) => void;
  onJobDismiss: (id: string) => void;
  onOpen: (id: string) => void;
  selectMode: boolean;
  selection: string[];
  onToggleSelect: (id: string) => void;
  onTogglePin: (id: string, pinned: boolean) => void;
  families: LoraFamily[];
  onOpenFamily: (id: string) => void;
  onToggleFamilyPin: (memberIds: string[], pinned: boolean) => void;
  onToggleFamilySelect: (memberIds: string[]) => void;
  groups: GroupInfo[];
  searching: boolean;
  scrollRef: RefObject<HTMLElement | null>;
}

export function ExploreLoraGrid({
  loras,
  jobs,
  onJobRetry,
  onJobDismiss,
  onOpen,
  selectMode,
  selection,
  onToggleSelect,
  onTogglePin,
  families,
  onOpenFamily,
  onToggleFamilyPin,
  onToggleFamilySelect,
  groups,
  searching,
  scrollRef,
}: ExploreLoraGridProps) {
  const entering = useEntranceWindow();
  const cardSize = useCardSize();
  const groupsById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);

  // A family folds its members into one deck tile, exactly like the paper
  // grid: the wall counts shelf entries, not loras.
  const entries = useMemo(() => {
    const familyByMember = new Map<string, LoraFamily>();
    for (const family of families) {
      for (const member of family.members) familyByMember.set(member.id, family);
    }
    const shown = new Set<string>();
    const out: LoraEntry[] = [];
    for (const lora of loras) {
      const family = familyByMember.get(lora.id);
      if (family) {
        if (shown.has(family.id)) continue;
        shown.add(family.id);
        out.push({ kind: "family", key: `family-${family.id}`, family });
      } else {
        out.push({ kind: "lora", key: lora.id, lora });
      }
    }
    return out;
  }, [families, loras]);

  const wallEntries = useMemo<WallEntry[]>(
    () =>
      entries.map((entry) => ({
        key: entry.key,
        ratio:
          entry.kind === "family"
            ? coverRatio(entry.family.members[0]?.cover)
            : coverRatio(entry.lora.cover),
      })),
    [entries],
  );

  const { containerRef, columns, tiles, totalHeight, ready } = useMasonryWall({
    entries: wallEntries,
    scrollRef,
    cardSize,
    gap: WALL_GAP,
    revision: jobs.length,
  });

  return (
    <div className="px-5 pt-5 pb-10">
      <JobsStrip
        jobs={jobs}
        onJobRetry={onJobRetry}
        onJobDismiss={onJobDismiss}
        lora
        columns={columns}
      />

      <WallFrame containerRef={containerRef} totalHeight={totalHeight}>
        {ready &&
          tiles.map((tile) => {
            const entry = entries[tile.index];
            if (!entry) return null;
            const enter = entering && tile.index < 14;
            if (entry.kind === "family") {
              const pinned = entry.family.members.every((member) => member.pinned);
              const selected = entry.family.members.every((member) =>
                selection.includes(member.id),
              );
              return (
                <WallCell
                  key={entry.key}
                  left={tile.left}
                  top={tile.top}
                  width={tile.width}
                  height={tile.height}
                >
                  <TileShell pinned={pinned}>
                    <ExploreFamilyCard
                      family={entry.family}
                      compact={tile.height < 196}
                      delay={enter ? tile.index * 26 : 0}
                      enter={enter}
                      selectMode={selectMode}
                      selected={selected}
                      onOpen={onOpenFamily}
                      onTogglePin={onToggleFamilyPin}
                      onToggleSelect={onToggleFamilySelect}
                      groupsById={groupsById}
                      searching={searching}
                    />
                  </TileShell>
                </WallCell>
              );
            }
            const group = groupsById.get(entry.lora.group_id);
            return (
              <WallCell
                key={entry.key}
                left={tile.left}
                top={tile.top}
                width={tile.width}
                height={tile.height}
              >
                <TileShell pinned={entry.lora.pinned}>
                  <ExploreLoraCard
                    lora={entry.lora}
                    compact={tile.height < 196}
                    delay={enter ? tile.index * 26 : 0}
                    enter={enter}
                    selectMode={selectMode}
                    selected={selection.includes(entry.lora.id)}
                    onOpen={onOpen}
                    onToggleSelect={onToggleSelect}
                    onTogglePin={onTogglePin}
                    group={group ?? null}
                    searching={searching}
                  />
                </TileShell>
              </WallCell>
            );
          })}
      </WallFrame>
    </div>
  );
}
