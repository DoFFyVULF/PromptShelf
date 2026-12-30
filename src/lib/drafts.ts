import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ImageMetadata, LoraItem, MetaItem } from "./types";

/**
 * In-progress "New card" / "New lora" forms, kept in localStorage until the
 * user saves or discards them. Nothing here touches the database: a draft is a
 * local safety net, so the payload stays small and every access is failure-safe
 * (storage can be full or disabled in a restricted webview).
 */
export type DraftKind = "prompt" | "lora";

const DRAFT_KEYS: Record<DraftKind, string> = {
  prompt: "ps-draft-prompt",
  lora: "ps-draft-lora",
};
/** Same-window notification; the `storage` event covers the detached window. */
const DRAFT_EVENT = "ps-draft-change";
const DRAFT_VERSION = 1;

export interface PromptDraftData {
  prompt: string;
  negativePrompt: string;
  note: string;
  tags: string[];
  rating: number;
  loras: LoraItem[];
  author: string;
  baseModel: string;
  checkpoint: string;
  meta: MetaItem[];
  /** Generation metadata recognized in one of the staged images. */
  recognized: ImageMetadata | null;
  /** Staged temp files only — previews are re-derived on restore. */
  images: string[];
}

export interface LoraDraftData {
  name: string;
  baseModel: string;
  triggerDraft: string;
  tipsDraft: string;
  description: string;
  note: string;
  tags: string[];
  images: string[];
}

export interface StoredDraft<T> {
  data: T;
  savedAt: number;
}

// ------------------------------------------------------------------ sanitize

const asString = (v: unknown): string => (typeof v === "string" ? v : "");
const asStringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : [];
const asNumber = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const asRating = (v: unknown): number => Math.max(0, Math.min(5, Math.round(asNumber(v))));

function asLoras(v: unknown): LoraItem[] {
  if (!Array.isArray(v)) return [];
  const out: LoraItem[] = [];
  for (const raw of v) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const name = asString(r.name);
    if (!name) continue;
    const item: LoraItem = { name, value: asString(r.value) };
    if (typeof r.url === "string" || r.url === null) item.url = r.url;
    if (typeof r.kind === "string") item.kind = r.kind;
    out.push(item);
  }
  return out;
}

function asMeta(v: unknown): MetaItem[] {
  if (!Array.isArray(v)) return [];
  const out: MetaItem[] = [];
  for (const raw of v) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const k = asString(r.k);
    if (!k) continue;
    out.push({ k, v: asString(r.v) });
  }
  return out;
}

function asImageMetadata(v: unknown): ImageMetadata | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const out: ImageMetadata = {
    engine: asString(r.engine),
    prompt: asString(r.prompt),
    negative_prompt: asString(r.negative_prompt),
    checkpoint: asString(r.checkpoint),
    base_model: asString(r.base_model),
    loras: asLoras(r.loras),
    meta: asMeta(r.meta),
  };
  const meaningful =
    out.prompt.trim() !== "" ||
    out.negative_prompt.trim() !== "" ||
    out.checkpoint.trim() !== "" ||
    out.base_model.trim() !== "" ||
    out.loras.length > 0 ||
    out.meta.length > 0;
  return meaningful ? out : null;
}

function parsePromptDraft(raw: unknown): PromptDraftData | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  return {
    prompt: asString(r.prompt),
    negativePrompt: asString(r.negativePrompt),
    note: asString(r.note),
    tags: asStringList(r.tags),
    rating: asRating(r.rating),
    loras: asLoras(r.loras),
    author: asString(r.author),
    baseModel: asString(r.baseModel),
    checkpoint: asString(r.checkpoint),
    meta: asMeta(r.meta),
    recognized: asImageMetadata(r.recognized),
    images: asStringList(r.images),
  };
}

function parseLoraDraft(raw: unknown): LoraDraftData | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  return {
    name: asString(r.name),
    baseModel: asString(r.baseModel),
    triggerDraft: asString(r.triggerDraft),
    tipsDraft: asString(r.tipsDraft),
    description: asString(r.description),
    note: asString(r.note),
    tags: asStringList(r.tags),
    images: asStringList(r.images),
  };
}

// ------------------------------------------------------------------ storage

function readDraft<T>(kind: DraftKind, parse: (raw: unknown) => T | null): StoredDraft<T> | null {
  try {
    const raw = window.localStorage.getItem(DRAFT_KEYS[kind]);
    if (!raw) return null;
    const envelope = JSON.parse(raw) as { v?: unknown; savedAt?: unknown; data?: unknown } | null;
    if (!envelope || envelope.v !== DRAFT_VERSION) return null;
    const data = parse(envelope.data);
    if (!data) return null;
    return { data, savedAt: typeof envelope.savedAt === "number" ? envelope.savedAt : 0 };
  } catch {
    return null;
  }
}

export function readPromptDraft(): StoredDraft<PromptDraftData> | null {
  return readDraft("prompt", parsePromptDraft);
}

export function readLoraDraft(): StoredDraft<LoraDraftData> | null {
  return readDraft("lora", parseLoraDraft);
}

export function hasStoredDraft(kind: DraftKind): boolean {
  try {
    return window.localStorage.getItem(DRAFT_KEYS[kind]) !== null;
  } catch {
    return false;
  }
}

/** Drop one shelf's draft (used by the drafts view's discard action). */
export function clearStoredDraft(kind: DraftKind): void {
  removeStoredDraft(kind);
}

function emitDraftChange() {
  try {
    window.dispatchEvent(new Event(DRAFT_EVENT));
  } catch {
    /* ignore */
  }
}

function writeStoredDraft<T>(kind: DraftKind, data: T): boolean {
  try {
    window.localStorage.setItem(
      DRAFT_KEYS[kind],
      JSON.stringify({ v: DRAFT_VERSION, savedAt: Date.now(), data })
    );
    emitDraftChange();
    return true;
  } catch {
    return false;
  }
}

function removeStoredDraft(kind: DraftKind) {
  try {
    if (window.localStorage.getItem(DRAFT_KEYS[kind]) === null) return;
    window.localStorage.removeItem(DRAFT_KEYS[kind]);
    emitDraftChange();
  } catch {
    /* ignore */
  }
}

/** Presence of a draft behind the New button's little dot. */
export function useDraftPresence(kind: DraftKind): boolean {
  const getSnapshot = useCallback(() => hasStoredDraft(kind), [kind]);
  return useSyncExternalStore(subscribeDrafts, getSnapshot, () => false);
}

/**
 * The parsed draft for one shelf, kept live while an editor autosaves or
 * clears it. One draft exists per shelf, so the card is small enough to re-read
 * on every change event.
 */
function useStoredDraft<T>(
  kind: DraftKind,
  read: () => StoredDraft<T> | null
): StoredDraft<T> | null {
  const [snapshot, setSnapshot] = useState<StoredDraft<T> | null>(() => read());
  useEffect(() => {
    const sync = () => setSnapshot(read());
    sync();
    window.addEventListener(DRAFT_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(DRAFT_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, [kind, read]);
  return snapshot;
}

export function usePromptDraft(): StoredDraft<PromptDraftData> | null {
  return useStoredDraft("prompt", readPromptDraft);
}

export function useLoraDraft(): StoredDraft<LoraDraftData> | null {
  return useStoredDraft("lora", readLoraDraft);
}

function subscribeDrafts(onChange: () => void): () => void {
  window.addEventListener(DRAFT_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(DRAFT_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

// ------------------------------------------------------------------ autosave

export interface DraftAutosave {
  /** Persist the latest snapshot right now (or remove it when empty). */
  flush: () => boolean;
  /** Drop the stored draft but keep autosaving future edits (Discard). */
  clear: () => void;
  /** Drop the stored draft and stop saving (the card was created). */
  finalize: () => void;
}

/**
 * Debounced localStorage writer. `payload === null` means the form is empty,
 * so any previous draft is removed. `initialPayload` is the snapshot restored
 * on mount: when the form still matches it, nothing is rewritten.
 */
export function useDraftAutosave<T>(
  kind: DraftKind,
  payload: T | null,
  initialPayload: T | null,
  enabled = true,
  delay = 420
): DraftAutosave {
  const payloadRef = useRef(payload);
  payloadRef.current = payload;
  const lastRef = useRef(initialPayload === null ? "" : JSON.stringify(initialPayload));
  const timerRef = useRef<number | null>(null);
  const finalizedRef = useRef(false);
  // Snapshot cleared by Discard. If the dialog closes before React commits the
  // reset, flush sees this exact object and leaves the draft removed.
  const clearedRef = useRef<T | null>(null);
  const hasClearedRef = useRef(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const write = useCallback(
    (next: T | null): boolean => {
      if (hasClearedRef.current && next === clearedRef.current) return true;
      const json = next === null ? "" : JSON.stringify(next);
      if (json === lastRef.current) {
        // An empty form also clears a stale/corrupt key left by an old build.
        if (next === null) removeStoredDraft(kind);
        return true;
      }
      if (next === null) {
        hasClearedRef.current = false;
        lastRef.current = "";
        removeStoredDraft(kind);
        return true;
      }
      if (!writeStoredDraft(kind, next)) return false;
      hasClearedRef.current = false;
      lastRef.current = json;
      return true;
    },
    [kind]
  );

  const flush = useCallback(() => {
    clearTimer();
    if (!enabledRef.current || finalizedRef.current) return true;
    return write(payloadRef.current);
  }, [clearTimer, write]);

  const clear = useCallback(() => {
    clearTimer();
    finalizedRef.current = false;
    clearedRef.current = payloadRef.current;
    hasClearedRef.current = true;
    lastRef.current = "";
    removeStoredDraft(kind);
  }, [clearTimer, kind]);

  const finalize = useCallback(() => {
    clearTimer();
    finalizedRef.current = true;
    lastRef.current = "";
    removeStoredDraft(kind);
  }, [clearTimer, kind]);

  useEffect(() => {
    if (!enabled || finalizedRef.current) return;
    clearTimer();
    const json = payload === null ? "" : JSON.stringify(payload);
    if (json === lastRef.current) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (!enabledRef.current || finalizedRef.current) return;
      write(payloadRef.current);
    }, delay);
  }, [payload, enabled, delay, clearTimer, write]);

  // Closing the window / unmounting the dialog must not lose the last keystrokes.
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => {
    if (!enabled) return;
    const onPageHide = () => {
      flushRef.current();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      flushRef.current();
    };
  }, [enabled]);

  return useMemo(() => ({ flush, clear, finalize }), [flush, clear, finalize]);
}
