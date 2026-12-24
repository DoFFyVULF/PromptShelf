/** Preferred column width for the Explore wall on PromptShelf and LoraShelf.
 * Mirrors smooth_scroll/card_style: SQLite is the source of truth and the
 * localStorage copy lets the very first paint already use the saved size. */
export const CARD_SIZE_MIN = 160;
export const CARD_SIZE_MAX = 360;
export const CARD_SIZE_STEP = 4;
/** The wall's original 236px minimum column — the unchanged default. */
export const CARD_SIZE_DEFAULT = 236;

const STORAGE_KEY = "ps-card-size";

export function clampCardSize(value: number): number {
  if (!Number.isFinite(value)) return CARD_SIZE_DEFAULT;
  return Math.min(CARD_SIZE_MAX, Math.max(CARD_SIZE_MIN, Math.round(value)));
}

export function cardSizeFromStorage(): number {
  if (typeof window === "undefined") return CARD_SIZE_DEFAULT;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === null ? CARD_SIZE_DEFAULT : clampCardSize(Number(raw));
  } catch {
    return CARD_SIZE_DEFAULT;
  }
}

export function storeCardSize(value: number): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(clampCardSize(value)));
  } catch {
    /* storage disabled — the in-memory value still updates live */
  }
}
