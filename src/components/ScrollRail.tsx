import { useEffect, useId, useRef } from "react";
import type { RefObject } from "react";
import { useI18n } from "../i18n";
import { resetSmoothScroll, scrollToOffset } from "../lib/smoothScroll";

/** Height of the floating track inside the rail, matching styles.css. */
const TRACK_INSET = 10;
/** Smallest thumb the pointer can comfortably grab, even on endless shelves. */
const MIN_THUMB = 44;
/** Pointer hit strip along the right edge of the scroller. The track lives
 *  inside it, while the visible tooltip sits to the left and never blocks it. */
const HIT_WIDTH = 14;
/** How long the rail stays awake after the last scroll tick. */
const SCROLL_IDLE_MS = 760;
const LINE_STEP = 48;
const PAGE_RATIO = 0.88;

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

interface Metrics {
  overflow: boolean;
  trackHeight: number;
  maxScroll: number;
  thumbHeight: number;
  travel: number;
  offset: number;
  percent: number;
  tipFits: boolean;
}

const EMPTY_METRICS: Metrics = {
  overflow: false,
  trackHeight: 0,
  maxScroll: 0,
  thumbHeight: 0,
  travel: 0,
  offset: 0,
  percent: 0,
  tipFits: false,
};

interface ScrollRailProps {
  /** The element that actually scrolls; it must sit in a positioned wrapper. */
  containerRef: RefObject<HTMLElement | null>;
}

/**
 * A quiet overlay scrollbar for the main feeds. It replaces the native bar
 * with a thin capsule that wakes on scroll, opens into a frosted track on
 * hover, and turns into a draggable grip with a percentage readout.
 *
 * The rail is purely an overlay: the scroll container keeps native wheel,
 * touch and keyboard scrolling (including Lenis). Measurements are batched
 * into one rAF per frame and written straight to CSS transforms, so the
 * virtualised grids never re-render while scrolling.
 */
export function ScrollRail({ containerRef }: ScrollRailProps) {
  const { t } = useI18n();
  const fallbackId = useId();
  const railRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const tipTextRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = containerRef.current;
    const rail = railRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    const tip = tipRef.current;
    const tipText = tipTextRef.current;
    if (!el || !rail || !track || !thumb || !tip || !tipText) return;

    const generatedId = `scroll-${fallbackId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
    const ownsId = !el.id;
    if (ownsId) el.id = generatedId;
    thumb.setAttribute("aria-controls", el.id);
    thumb.setAttribute("aria-label", t("scrollbar.label"));

    let metrics = EMPTY_METRICS;
    let bounds = el.getBoundingClientRect();
    let frame = 0;
    let idleTimer = 0;
    let dragPointer: number | null = null;
    let dragStartY = 0;
    let dragStartTop = 0;
    let pointerY = 0;
    const state = {
      hovered: false,
      overThumb: false,
      dragging: false,
      scrolling: false,
      focused: false,
    };

    const syncCursor = () => {
      const cursor = state.dragging
        ? "grabbing"
        : state.hovered
          ? state.overThumb
            ? "grab"
            : "pointer"
          : "";
      if (cursor) el.dataset.railCursor = cursor;
      else delete el.dataset.railCursor;
    };

    const syncState = () => {
      rail.dataset.hover = state.hovered ? "true" : "false";
      rail.dataset.drag = state.dragging ? "true" : "false";
      rail.dataset.scrolling = state.scrolling ? "true" : "false";
      rail.dataset.focus = state.focused ? "true" : "false";
      syncCursor();
    };

    const trackTop = () => track.getBoundingClientRect().top + track.clientTop;

    const isOverThumb = (clientY: number) => {
      if (!metrics.overflow) return false;
      const y = clientY - trackTop();
      return (
        y >= metrics.offset - 4 && y <= metrics.offset + metrics.thumbHeight + 4
      );
    };

    const pointerInZone = (event: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      bounds = rect;
      return (
        event.clientX >= rect.right - HIT_WIDTH &&
        event.clientX <= rect.right + 1 &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      );
    };

    const applyMetrics = (force = false) => {
      const trackHeight = track.clientHeight;
      const viewport = el.clientHeight;
      const content = el.scrollHeight;
      const maxScroll = Math.max(0, content - viewport);
      const overflow = maxScroll > 1 && trackHeight > 0;

      if (!overflow) {
        if (metrics.overflow || force) {
          rail.dataset.ready = "false";
          rail.setAttribute("aria-hidden", "true");
          thumb.tabIndex = -1;
        }
        if (state.hovered || state.overThumb || state.dragging || state.scrolling) {
          state.hovered = false;
          state.overThumb = false;
          state.dragging = false;
          state.scrolling = false;
          dragPointer = null;
          syncState();
        }
        metrics = { ...EMPTY_METRICS, trackHeight };
        return;
      }

      const thumbHeight = Math.min(
        trackHeight,
        Math.max(MIN_THUMB, Math.round(trackHeight * (viewport / content))),
      );
      const travel = Math.max(0, trackHeight - thumbHeight);
      const scrollTop = clamp(el.scrollTop, 0, maxScroll);
      const offset = maxScroll > 0 ? (scrollTop / maxScroll) * travel : 0;
      const percent = Math.round(maxScroll > 0 ? (scrollTop / maxScroll) * 100 : 0);
      const center = TRACK_INSET + offset + thumbHeight / 2;
      const tipTop = clamp(center - 12, 4, Math.max(4, el.clientHeight - 28));
      // Near the very bottom a short thumb's readout would land on top of the
      // back-to-top button. Hide it there instead of parking a stray pill over
      // the button; the thumb itself still shows the end of the track.
      const tipFits = center + 12 <= el.clientHeight - 72;
      const prev = metrics;
      const shapeChanged =
        !prev.overflow ||
        prev.thumbHeight !== thumbHeight ||
        prev.maxScroll !== maxScroll ||
        prev.trackHeight !== trackHeight ||
        prev.tipFits !== tipFits;

      metrics = {
        overflow: true,
        trackHeight,
        maxScroll,
        thumbHeight,
        travel,
        offset,
        percent,
        tipFits,
      };

      if (shapeChanged) {
        rail.dataset.ready = "true";
        rail.dataset.tip = tipFits ? "true" : "false";
        rail.removeAttribute("aria-hidden");
        thumb.tabIndex = 0;
        thumb.style.height = `${thumbHeight}px`;
      }
      thumb.style.transform = `translate3d(-50%, ${offset.toFixed(2)}px, 0)`;
      tip.style.top = `${tipTop}px`;

      if (force || shapeChanged || prev.percent !== percent) {
        const label = `${percent}%`;
        if (tipText.textContent !== label) tipText.textContent = label;
        thumb.setAttribute("aria-valuenow", String(percent));
        thumb.setAttribute("aria-valuetext", t("scrollbar.value", { percent }));
        thumb.setAttribute("aria-label", t("scrollbar.label"));
      }

      // The thumb may slide under a stationary pointer while the wheel runs.
      if (state.hovered && !state.dragging) {
        const over = isOverThumb(pointerY);
        if (over !== state.overThumb) {
          state.overThumb = over;
          syncState();
        }
      }
    };

    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        applyMetrics();
      });
    };

    const onScroll = () => {
      schedule();
      if (!state.scrolling) {
        state.scrolling = true;
        syncState();
      }
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => {
        idleTimer = 0;
        if (state.scrolling) {
          state.scrolling = false;
          syncState();
        }
      }, SCROLL_IDLE_MS);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      if (state.dragging && event.pointerId === dragPointer) {
        if (metrics.travel <= 0) return;
        const delta = event.clientY - dragStartY;
        const next =
          dragStartTop + (delta / metrics.travel) * metrics.maxScroll;
        el.scrollTop = clamp(next, 0, metrics.maxScroll);
        return;
      }
      // Most pointer moves happen over cards, far from the right edge. Skip
      // them without touching layout; only the last stretch needs a hit test.
      if (!state.hovered && event.clientX < bounds.right - HIT_WIDTH - 16) return;
      if (!metrics.overflow) {
        if (state.hovered || state.overThumb) {
          state.hovered = false;
          state.overThumb = false;
          syncState();
        }
        return;
      }
      pointerY = event.clientY;
      const inside = pointerInZone(event);
      const over = inside && isOverThumb(event.clientY);
      if (inside !== state.hovered || over !== state.overThumb) {
        state.hovered = inside;
        state.overThumb = over;
        syncState();
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.button !== 0) return;
      if (!metrics.overflow || !pointerInZone(event)) return;
      const target = event.target as Element | null;
      if (
        target?.closest(
          "button, a, input, textarea, select, [role='button'], [contenteditable='true']",
        )
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      window.clearTimeout(idleTimer);

      if (isOverThumb(event.clientY)) {
        dragPointer = event.pointerId;
        dragStartY = event.clientY;
        dragStartTop = el.scrollTop;
        state.dragging = true;
        state.hovered = true;
        state.overThumb = true;
        resetSmoothScroll(el);
        try {
          el.setPointerCapture(event.pointerId);
        } catch {
          /* capture is a nicety; dragging still works inside the feed */
        }
        syncState();
        return;
      }

      if (metrics.travel <= 0) return;
      const y = event.clientY - trackTop();
      const offset = clamp(y - metrics.thumbHeight / 2, 0, metrics.travel);
      scrollToOffset(el, (offset / metrics.travel) * metrics.maxScroll, true);
    };

    const finishDrag = (event: PointerEvent, keepHover: boolean) => {
      if (event.pointerType === "touch") return;
      if (!state.dragging || event.pointerId !== dragPointer) return;
      state.dragging = false;
      dragPointer = null;
      if (el.hasPointerCapture(event.pointerId)) {
        el.releasePointerCapture(event.pointerId);
      }
      resetSmoothScroll(el);
      if (keepHover) {
        pointerY = event.clientY;
        state.hovered = pointerInZone(event);
        state.overThumb = state.hovered && isOverThumb(event.clientY);
      } else {
        state.hovered = false;
        state.overThumb = false;
      }
      syncState();
    };

    const onPointerUp = (event: PointerEvent) => finishDrag(event, true);
    const onPointerCancel = (event: PointerEvent) => finishDrag(event, false);
    const onLostCapture = () => {
      if (!state.dragging) return;
      state.dragging = false;
      dragPointer = null;
      state.overThumb = false;
      syncState();
    };
    const onPointerLeave = () => {
      if (state.dragging) return;
      if (state.hovered || state.overThumb) {
        state.hovered = false;
        state.overThumb = false;
        syncState();
      }
    };
    const onWindowBlur = () => {
      if (!state.hovered && !state.dragging && !state.overThumb) return;
      state.dragging = false;
      dragPointer = null;
      state.hovered = false;
      state.overThumb = false;
      syncState();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (!metrics.overflow) return;
      const page = Math.max(120, el.clientHeight * PAGE_RATIO);
      let next: number;
      switch (event.key) {
        case "ArrowDown":
        case "ArrowRight":
          next = el.scrollTop + LINE_STEP;
          break;
        case "ArrowUp":
        case "ArrowLeft":
          next = el.scrollTop - LINE_STEP;
          break;
        case "PageDown":
          next = el.scrollTop + page;
          break;
        case "PageUp":
          next = el.scrollTop - page;
          break;
        case " ":
          next = el.scrollTop + (event.shiftKey ? -page : page);
          break;
        case "Home":
          next = 0;
          break;
        case "End":
          next = metrics.maxScroll;
          break;
        default:
          return;
      }
      event.preventDefault();
      event.stopPropagation();
      scrollToOffset(el, next, true);
    };

    const onFocus = () => {
      state.focused = true;
      syncState();
    };
    const onBlur = () => {
      state.focused = false;
      syncState();
    };

    const refreshBounds = () => {
      bounds = el.getBoundingClientRect();
      schedule();
    };
    const resizeObserver = new ResizeObserver(refreshBounds);
    resizeObserver.observe(el);
    resizeObserver.observe(track);

    // The feed may swap its top-level child (loader, empty state, grid) or
    // grow as virtual rows measure; watching those children catches both.
    const contentObserver = new ResizeObserver(schedule);
    const observed = new Set<Element>();
    const syncContent = () => {
      for (const child of Array.from(el.children)) {
        if (!observed.has(child)) {
          observed.add(child);
          contentObserver.observe(child);
        }
      }
      for (const child of Array.from(observed)) {
        if (!el.contains(child)) {
          contentObserver.unobserve(child);
          observed.delete(child);
        }
      }
      schedule();
    };
    const mutationObserver = new MutationObserver(syncContent);
    mutationObserver.observe(el, { childList: true });
    syncContent();

    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("pointercancel", onPointerCancel);
    el.addEventListener("pointerleave", onPointerLeave);
    el.addEventListener("lostpointercapture", onLostCapture);
    thumb.addEventListener("keydown", onKeyDown);
    thumb.addEventListener("focus", onFocus);
    thumb.addEventListener("blur", onBlur);
    window.addEventListener("blur", onWindowBlur);

    applyMetrics(true);
    syncState();

    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.clearTimeout(idleTimer);
      resizeObserver.disconnect();
      contentObserver.disconnect();
      mutationObserver.disconnect();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("pointercancel", onPointerCancel);
      el.removeEventListener("pointerleave", onPointerLeave);
      el.removeEventListener("lostpointercapture", onLostCapture);
      thumb.removeEventListener("keydown", onKeyDown);
      thumb.removeEventListener("focus", onFocus);
      thumb.removeEventListener("blur", onBlur);
      window.removeEventListener("blur", onWindowBlur);
      delete el.dataset.railCursor;
      if (ownsId && el.id === generatedId) el.removeAttribute("id");
    };
  }, [containerRef, fallbackId, t]);

  return (
    <div
      ref={railRef}
      className="scroll-rail"
      data-scrollbar-rail
      data-ready="false"
      data-hover="false"
      data-drag="false"
      data-scrolling="false"
      data-focus="false"
      data-tip="false"
      aria-hidden="true"
    >
      <div ref={trackRef} className="scroll-rail__track" aria-hidden="true">
        <div
          ref={thumbRef}
          className="scroll-rail__thumb"
          role="scrollbar"
          aria-orientation="vertical"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={0}
          tabIndex={-1}
        >
          <span className="scroll-rail__grip" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </div>
      </div>
      <div ref={tipRef} className="scroll-rail__tip" aria-hidden="true">
        <span className="scroll-rail__tip-dot" />
        <span ref={tipTextRef} className="scroll-rail__tip-text">
          0%
        </span>
      </div>
    </div>
  );
}
