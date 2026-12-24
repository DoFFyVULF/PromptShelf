import { useSyncExternalStore } from "react";

/**
 * Explore wall density, shared by both shelves and the settings slider.
 *
 * 0 is the untouched default: the original auto-fill wall (236px minimum
 * column). 1..100 is a normalised stop on the slider — each stop maps to a
 * different feasible column count for the current wall width, so every move
 * changes the cards and resizing the window keeps the same relative density.
 *
 * The live value lives in this tiny external store instead of Shell state:
 * dragging the slider re-renders only the control and the active wall, never
 * the whole app. SQLite stays the source of truth; writes are debounced and
 * flushed at the end of a gesture, with localStorage as the first-paint mirror.
 */
export const CARD_SIZE_AUTO = 0;
export const CARD_SIZE_MIN = 1;
export const CARD_SIZE_MAX = 100;
export const CARD_SIZE_DEFAULT = CARD_SIZE_AUTO;

const STORAGE_KEY = "ps-card-size";
const PERSIST_DELAY_MS = 160;

export function clampCardSize(value: number): number {
  // Values above the scale are legacy pixel widths — fall back to auto.
  if (!Number.isFinite(value) || value <= 0 || value > CARD_SIZE_MAX) return CARD_SIZE_AUTO;
  return Math.max(CARD_SIZE_MIN, Math.round(value));
}

function readStored(): number {
  if (typeof window === "undefined") return CARD_SIZE_AUTO;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return CARD_SIZE_AUTO;
    const n = Number(raw);
    // Values above the scale are legacy pixel widths — fall back to auto.
    if (!Number.isFinite(n) || n > CARD_SIZE_MAX) return CARD_SIZE_AUTO;
    return clampCardSize(n);
  } catch {
    return CARD_SIZE_AUTO;
  }
}

let current = readStored();
let dirty = false;
let persistTimer: number | null = null;
let persister: ((value: number) => void) | null = null;
const listeners = new Set<() => void>();

function writeStored(value: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, String(value));
  } catch {
    /* storage disabled — the in-memory value still updates live */
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function getCardSize(): number {
  return current;
}

export function initCardSize(value: number): void {
  const next = clampCardSize(value);
  if (persistTimer !== null) {
    window.clearTimeout(persistTimer);
    persistTimer = null;
  }
  dirty = false;
  writeStored(next);
  if (next !== current) {
    current = next;
    emit();
  }
}

/** Update the wall immediately; persistence is batched into one quiet write. */
export function setCardSize(value: number): void {
  const next = clampCardSize(value);
  if (next === current) return;
  current = next;
  emit();
  dirty = true;
  if (typeof window === "undefined") {
    flushCardSize();
    return;
  }
  if (persistTimer !== null) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    flushCardSize();
  }, PERSIST_DELAY_MS);
}

/** Commit the latest value now (pointer/key release, page hide, unmount). */
export function flushCardSize(): void {
  if (persistTimer !== null) {
    window.clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!dirty) return;
  dirty = false;
  writeStored(current);
  persister?.(current);
}

export function setCardSizePersister(fn: ((value: number) => void) | null): void {
  persister = fn;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCardSize(): number {
  return useSyncExternalStore(subscribe, getCardSize, () => CARD_SIZE_AUTO);
}

// The wall reports its measured width so the settings slider can offer exactly
// the stops that exist for the current window (and the default stop stays the
// original 236px auto-fill layout).
let wallWidth = 0;
const widthListeners = new Set<() => void>();

export function getWallWidth(): number {
  return wallWidth;
}

export function reportWallWidth(width: number): void {
  if (!Number.isFinite(width) || width <= 0 || width === wallWidth) return;
  wallWidth = width;
  for (const listener of widthListeners) listener();
}

function subscribeWidth(listener: () => void): () => void {
  widthListeners.add(listener);
  return () => {
    widthListeners.delete(listener);
  };
}

export function useWallWidth(): number {
  return useSyncExternalStore(subscribeWidth, getWallWidth, () => 0);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushCardSize);
}
