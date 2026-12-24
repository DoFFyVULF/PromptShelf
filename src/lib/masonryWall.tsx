import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { jumpScroll } from "./smoothScroll";
import { CARD_SIZE_DEFAULT } from "./cardSize";

/**
 * The Explore wall: columns of image tiles, each one as tall as its cover
 * wants to be. Unlike the paper grid the layout needs no measuring — a cover
 * carries its own aspect ratio, so every tile's height is known before it
 * mounts. That makes the wall fully deterministic: positions, the scroll
 * height and the window of visible tiles are pure arithmetic.
 */

export const WALL_MIN_COLUMN = CARD_SIZE_DEFAULT;
export const WALL_GAP = 16;
/** Never collapse the wall to a single card per row, even at the largest size. */
export const WALL_MIN_COLUMNS = 2;

export function idealWallColumns(width: number, minColumnWidth: number, gap: number): number {
  return Math.max(
    WALL_MIN_COLUMNS,
    Math.floor((width + gap) / (minColumnWidth + gap)),
  );
}

/** Explore clamps cover ratios too: no sliver panoramas, no mile-high strips. */
const RATIO_MIN = 0.62;
const RATIO_MAX = 1.72;
const DEFAULT_RATIO = 0.8;

export interface WallEntry {
  /** Stable identity (card id, lora id, family id). */
  key: string;
  /** width / height of the cover; clamped on use. */
  ratio: number;
}

export interface WallTile {
  index: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface CoverSize {
  width: number;
  height: number;
}

/** width/height for a cover, clamped to the wall's comfortable range. */
export function coverRatio(
  cover: CoverSize | null | undefined,
  fallback = DEFAULT_RATIO,
): number {
  const w = cover?.width ?? 0;
  const h = cover?.height ?? 0;
  if (!(w > 0) || !(h > 0)) return fallback;
  return Math.min(RATIO_MAX, Math.max(RATIO_MIN, w / h));
}

/**
 * The nearest ancestor that actually scrolls. `scrollRef` is attached to
 * `<main>` in App, but refs are committed child-first, so the wall's first
 * layout pass can run before that ref exists.
 */
function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;
  while (node) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return node;
    node = node.parentElement;
  }
  return null;
}

interface WallLayout {
  columns: number;
  columnWidth: number;
  totalHeight: number;
  tiles: WallTile[];
  /** Tile indexes per column, top to bottom — the search space for the window. */
  byColumn: number[][];
}

const EMPTY_LAYOUT: WallLayout = {
  columns: 0,
  columnWidth: 0,
  totalHeight: 0,
  tiles: [],
  byColumn: [],
};

interface UseMasonryWallOptions {
  entries: WallEntry[];
  /** The element that actually scrolls — `<main>` in App. */
  scrollRef: RefObject<HTMLElement | null>;
  minColumnWidth?: number;
  gap?: number;
  /** Extra pixels of wall kept mounted above and below the viewport. */
  overscan?: number;
  /** Bump when content above the wall (import jobs) changes height. */
  revision?: number;
}

interface MasonryWall {
  containerRef: RefObject<HTMLDivElement>;
  columns: number;
  columnWidth: number;
  totalHeight: number;
  /** Only the tiles that intersect the viewport (plus overscan). */
  tiles: WallTile[];
  ready: boolean;
}

export function useMasonryWall({
  entries,
  scrollRef,
  minColumnWidth = WALL_MIN_COLUMN,
  gap = WALL_GAP,
  overscan = 520,
  revision = 0,
}: UseMasonryWallOptions): MasonryWall {
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, viewport: 0 });
  const [columns, setColumns] = useState(0);
  const columnsReadyRef = useRef(false);
  const [visible, setVisible] = useState<WallTile[] | null>(null);

  const idealColumns = idealWallColumns(size.width, minColumnWidth, gap);

  // A wall sitting right on a column boundary would flip between four and
  // five columns whenever the scrollbar appears. Give the switch a dead zone.
  useLayoutEffect(() => {
    if (size.width <= 0) return;
    if (!columnsReadyRef.current) {
      columnsReadyRef.current = true;
      setColumns(idealColumns);
      return;
    }
    setColumns((current) => {
      if (idealColumns === current) return current;
      const threshold = (n: number) => n * (minColumnWidth + gap) - gap;
      if (idealColumns > current) {
        return size.width >= threshold(idealColumns) + 12 ? idealColumns : current;
      }
      return size.width < threshold(current) - 12 ? idealColumns : current;
    });
  }, [size.width, idealColumns, gap, minColumnWidth]);

  // The container is the measuring stick; the scroller gives the viewport.
  useLayoutEffect(() => {
    const el = containerRef.current;
    const scroller = scrollRef.current ?? findScrollParent(el);
    if (!el || !scroller) return;
    const measure = () => {
      const width = el.clientWidth;
      const viewport = scroller.clientHeight;
      setSize((prev) =>
        prev.width === width && prev.viewport === viewport
          ? prev
          : { width, viewport },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scrollRef]);

  // Every tile goes into the shortest column, so the wall grows evenly and a
  // new card appended at the end never shifts the ones already on screen.
  const layout = useMemo<WallLayout>(() => {
    if (size.width <= 0 || columns <= 0 || entries.length === 0) return EMPTY_LAYOUT;
    const columnWidth = (size.width - (columns - 1) * gap) / columns;
    const heights = new Array<number>(columns).fill(0);
    const byColumn: number[][] = Array.from({ length: columns }, () => []);
    const tiles: WallTile[] = new Array(entries.length);

    for (let i = 0; i < entries.length; i += 1) {
      const ratio = Math.min(RATIO_MAX, Math.max(RATIO_MIN, entries[i].ratio || DEFAULT_RATIO));
      let at = 0;
      for (let c = 1; c < columns; c += 1) {
        if (heights[c] < heights[at] - 0.5) at = c;
      }
      const height = columnWidth / ratio;
      tiles[i] = {
        index: i,
        left: at * (columnWidth + gap),
        top: heights[at],
        width: columnWidth,
        height,
      };
      byColumn[at].push(i);
      heights[at] += height + gap;
    }

    return {
      columns,
      columnWidth,
      totalHeight: Math.max(0, Math.max(...heights) - gap),
      tiles,
      byColumn,
    };
  }, [entries, columns, size.width, gap]);

  const computeVisible = useCallback((): WallTile[] => {
    const el = containerRef.current;
    const scroller = scrollRef.current ?? findScrollParent(el);
    if (!el || !scroller || layout.tiles.length === 0) return [];

    const containerTop =
      el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const minY = -containerTop - overscan;
    const maxY = -containerTop + scroller.clientHeight + overscan;

    const out: WallTile[] = [];
    for (const column of layout.byColumn) {
      // First tile whose bottom edge is below the top of the window.
      let lo = 0;
      let hi = column.length - 1;
      let start = column.length;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const tile = layout.tiles[column[mid]];
        if (tile.top + tile.height > minY) {
          start = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      for (let i = start; i < column.length; i += 1) {
        const tile = layout.tiles[column[i]];
        if (tile.top > maxY) break;
        out.push(tile);
      }
    }
    return out;
  }, [layout, overscan, scrollRef]);

  // Recompute before paint whenever the wall's shape changes.
  useLayoutEffect(() => {
    const scroller = scrollRef.current ?? findScrollParent(containerRef.current);
    if (scroller) {
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (scroller.scrollTop > max) jumpScroll(scroller, max);
    }
    const next = computeVisible();
    setVisible((prev) => (sameTiles(prev, next) ? prev : next));
  }, [computeVisible, scrollRef, revision]);

  // One layout read per animation frame, however fast the wheel spins.
  useEffect(() => {
    const scroller = scrollRef.current ?? findScrollParent(containerRef.current);
    if (!scroller) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const next = computeVisible();
        setVisible((prev) => (sameTiles(prev, next) ? prev : next));
      });
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [computeVisible, scrollRef]);

  // Until the first measurement lands, render the head of the wall so there is
  // no blank frame between mount and the first layout pass.
  const tiles = useMemo(() => {
    if (visible) return visible;
    return layout.tiles.slice(0, Math.min(layout.tiles.length, 14));
  }, [visible, layout]);

  return {
    containerRef,
    columns: layout.columns,
    columnWidth: layout.columnWidth,
    totalHeight: layout.totalHeight,
    tiles,
    ready: size.width > 0 && size.viewport > 0 && layout.columns > 0,
  };
}

function sameTiles(a: WallTile[] | null, b: WallTile[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
