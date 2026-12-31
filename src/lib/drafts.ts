import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { ImageMetadata, LoraItem, MetaItem, WorkflowInfo, WorkflowNode } from "./types";

/**
 * In-progress "New card" / "New lora" forms, kept in localStorage until the
 * user saves or discards them. Nothing here touches the database: a draft is a
 * local safety net, so the payload stays small and every access is failure-safe
 * (storage can be full or disabled in a restricted webview). Each shelf keeps
 * a list of drafts so a user can park several cards in progress at once.
 */
export type DraftKind = "prompt" | "lora";

const DRAFT_KEYS: Record<DraftKind, string> = {
  prompt: "ps-draft-prompt",
  lora: "ps-draft-lora",
};
/** Same-window notification; the `storage` event covers the detached window. */
const DRAFT_EVENT = "ps-draft-change";
const DRAFT_VERSION = 2;
const LEGACY_VERSION = 1;
/** Enough parallel drafts for real work without letting storage grow forever. */
const MAX_DRAFTS = 40;

let draftSeq = 0;
function makeDraftId(): string {
  draftSeq += 1;
  return `d${Date.now().toString(36)}${draftSeq.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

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
  /** Prompt variants from a restored PromptShelf PNG. */
  variants: string[];
  /** Compact workflow summary (the graph itself stays in the staged PNG). */
  workflow: WorkflowInfo | null;
  /** Origin fingerprint from a restored PromptShelf PNG. */
  sourceKey: string | null;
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
  id: string;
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

function asWorkflowNode(v: unknown): WorkflowNode | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const name = asString(r.name);
  if (!name) return null;
  return { name, count: Math.max(0, Math.round(asNumber(r.count))) };
}

function asWorkflow(v: unknown): WorkflowInfo | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const engine = asString(r.engine);
  const nodeCount = Math.max(0, Math.round(asNumber(r.node_count)));
  const title = asString(r.title);
  if (!engine && nodeCount === 0 && !title) return null;
  return {
    engine,
    node_count: nodeCount,
    link_count: Math.max(0, Math.round(asNumber(r.link_count))),
    group_count: Math.max(0, Math.round(asNumber(r.group_count))),
    node_types: Array.isArray(r.node_types)
      ? r.node_types.map(asWorkflowNode).filter((n): n is WorkflowNode => n !== null)
      : [],
    image_id: asString(r.image_id),
    title,
    saved_file: typeof r.saved_file === "string" && r.saved_file ? r.saved_file : null,
  };
}

function asImageMetadata(v: unknown): ImageMetadata | null {
  // The lossless payload and the raw graph are deliberately left out of
  // localStorage drafts: the staged PNG already carries them for the backend,
  // and restored cards keep the summary in the dedicated draft fields.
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
    variants: asStringList(r.variants),
    workflow: asWorkflow(r.workflow),
    sourceKey: typeof r.sourceKey === "string" && r.sourceKey ? r.sourceKey : null,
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

export type AnyStoredDraft = StoredDraft<PromptDraftData> | StoredDraft<LoraDraftData>;

function parseStoredDraft<T>(
  raw: unknown,
  parse: (item: unknown) => T | null
): StoredDraft<T> | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const data = parse(r.data);
  if (!data) return null;
  const id = typeof r.id === "string" && r.id ? r.id : makeDraftId();
  return { id, savedAt: typeof r.savedAt === "number" ? r.savedAt : 0, data };
}

function readDraftRaw(kind: DraftKind): string | null {
  try {
    return window.localStorage.getItem(DRAFT_KEYS[kind]);
  } catch {
    return null;
  }
}

function parseDraftList<T>(raw: string | null, parse: (raw: unknown) => T | null): StoredDraft<T>[] {
  if (!raw) return [];
  try {
    const envelope = JSON.parse(raw) as {
      v?: unknown;
      savedAt?: unknown;
      data?: unknown;
      drafts?: unknown;
    } | null;
    if (!envelope) return [];
    // Old single-draft envelopes read as a one-item list; the next write
    // persists the v2 collection.
    if (envelope.v === LEGACY_VERSION) {
      const data = parse(envelope.data);
      if (!data) return [];
      const savedAt = typeof envelope.savedAt === "number" ? envelope.savedAt : 0;
      return [{ id: `legacy-${savedAt}`, savedAt, data }];
    }
    if (envelope.v !== DRAFT_VERSION || !Array.isArray(envelope.drafts)) return [];
    const seen = new Set<string>();
    const out: StoredDraft<T>[] = [];
    for (const item of envelope.drafts) {
      const draft = parseStoredDraft(item, parse);
      if (!draft || seen.has(draft.id)) continue;
      seen.add(draft.id);
      out.push(draft);
    }
    out.sort((a, b) => b.savedAt - a.savedAt);
    return out;
  } catch {
    return [];
  }
}

function readDraftList<T>(kind: DraftKind, parse: (raw: unknown) => T | null): StoredDraft<T>[] {
  return parseDraftList(readDraftRaw(kind), parse);
}

export function readPromptDrafts(): StoredDraft<PromptDraftData>[] {
  return readDraftList("prompt", parsePromptDraft);
}

export function readLoraDrafts(): StoredDraft<LoraDraftData>[] {
  return readDraftList("lora", parseLoraDraft);
}

function readAnyDraft(kind: DraftKind): AnyStoredDraft[] {
  return kind === "prompt" ? readPromptDrafts() : readLoraDrafts();
}

/** Drop one draft by id (used by the drafts shelf's discard action). */
export function deleteStoredDraft(kind: DraftKind, id: string): void {
  removeStoredDraft(kind, id);
}

/**
 * Drop all but the newest draft for one shelf and return the removed drafts so
 * the caller can clean up their temp images. Used while the drafts shelf is
 * off, where only one draft may be kept.
 */
export function collapseStoredDrafts(kind: DraftKind): AnyStoredDraft[] {
  const current = readAnyDraft(kind);
  if (current.length <= 1) return [];
  try {
    window.localStorage.setItem(
      DRAFT_KEYS[kind],
      JSON.stringify({ v: DRAFT_VERSION, drafts: [current[0]] })
    );
    emitDraftChange();
    return current.slice(1);
  } catch {
    return [];
  }
}

function emitDraftChange() {
  try {
    window.dispatchEvent(new Event(DRAFT_EVENT));
  } catch {
    /* ignore */
  }
}

/**
 * Insert or update one draft at the top of the list, bumping `savedAt` so the
 * most recent work floats up. In `single` mode this replaces the whole list so
 * the editor keeps at most one draft. Returns `null` when storage rejects the
 * write (quota, private mode, or the per-shelf cap) so the editor can surface
 * a save error.
 */
function writeStoredDraft(
  kind: DraftKind,
  id: string,
  data: PromptDraftData | LoraDraftData,
  single = false
): AnyStoredDraft[] | null {
  try {
    const current = readAnyDraft(kind);
    const exists = current.some((d) => d.id === id);
    if (!single && !exists && current.length >= MAX_DRAFTS) return null;
    const removed = single ? current.filter((d) => d.id !== id) : [];
    const rest = single ? [] : current.filter((d) => d.id !== id);
    const next = [{ id, savedAt: Date.now(), data }, ...rest] as AnyStoredDraft[];
    window.localStorage.setItem(
      DRAFT_KEYS[kind],
      JSON.stringify({ v: DRAFT_VERSION, drafts: next })
    );
    emitDraftChange();
    return removed;
  } catch {
    return null;
  }
}

function removeStoredDraft(kind: DraftKind, id: string | null) {
  if (!id) return;
  try {
    const current = readAnyDraft(kind);
    const next = current.filter((d) => d.id !== id);
    if (next.length === current.length) return;
    if (next.length === 0) {
      window.localStorage.removeItem(DRAFT_KEYS[kind]);
    } else {
      window.localStorage.setItem(
        DRAFT_KEYS[kind],
        JSON.stringify({ v: DRAFT_VERSION, drafts: next })
      );
    }
    emitDraftChange();
  } catch {
    /* ignore */
  }
}

function subscribeDrafts(onChange: () => void): () => void {
  window.addEventListener(DRAFT_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(DRAFT_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

// Counting only changes when a draft is added or removed, so the parsed count
// is cached against the raw stored string. This keeps the main shelf from
// re-rendering on every autosave while an editor is open.
const draftCountCache: Record<DraftKind, { raw: string | null; count: number }> = {
  prompt: { raw: null, count: 0 },
  lora: { raw: null, count: 0 },
};

function readDraftCount(kind: DraftKind): number {
  const raw = readDraftRaw(kind);
  const cached = draftCountCache[kind];
  if (cached.raw === raw) return cached.count;
  const list =
    kind === "prompt"
      ? parseDraftList(raw, parsePromptDraft)
      : parseDraftList(raw, parseLoraDraft);
  draftCountCache[kind] = { raw, count: list.length };
  return list.length;
}

/** Number of saved drafts on one shelf, updated only when the set changes. */
export function useDraftCount(kind: DraftKind): number {
  const getSnapshot = useCallback(() => readDraftCount(kind), [kind]);
  return useSyncExternalStore(subscribeDrafts, getSnapshot, () => 0);
}

/** Presence of a draft behind the New button's little dot. */
export function useDraftPresence(kind: DraftKind): boolean {
  const getSnapshot = useCallback(() => readDraftCount(kind) > 0, [kind]);
  return useSyncExternalStore(subscribeDrafts, getSnapshot, () => false);
}

/**
 * The parsed drafts for one shelf, kept live while an editor autosaves or
 * clears one. Newest first.
 */
function useStoredDrafts<T>(
  kind: DraftKind,
  parse: (raw: unknown) => T | null
): StoredDraft<T>[] {
  const getSnapshot = useCallback(() => readDraftRaw(kind), [kind]);
  const raw = useSyncExternalStore(subscribeDrafts, getSnapshot, () => null);
  return useMemo(() => parseDraftList(raw, parse), [raw, parse]);
}

export function usePromptDrafts(): StoredDraft<PromptDraftData>[] {
  return useStoredDrafts("prompt", parsePromptDraft);
}

export function useLoraDrafts(): StoredDraft<LoraDraftData>[] {
  return useStoredDrafts("lora", parseLoraDraft);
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
 * so the bound draft is removed. `initialPayload` / `initialId` describe the
 * draft restored on mount: when the form still matches it, nothing is
 * rewritten. Edits on a fresh form mint a new draft id on the first save, so
 * pressing New never overwrites an older draft.
 */
export function useDraftAutosave<T>(
  kind: DraftKind,
  payload: T | null,
  initialPayload: T | null,
  enabled = true,
  delay = 420,
  initialId: string | null = null,
  single = false,
  onDropped?: (dropped: AnyStoredDraft[]) => void
): DraftAutosave {
  const payloadRef = useRef(payload);
  payloadRef.current = payload;
  const onDroppedRef = useRef(onDropped);
  onDroppedRef.current = onDropped;
  const lastRef = useRef(initialPayload === null ? "" : JSON.stringify(initialPayload));
  const idRef = useRef<string | null>(initialId);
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
      if (json === lastRef.current) return true;
      if (next === null) {
        hasClearedRef.current = false;
        lastRef.current = "";
        removeStoredDraft(kind, idRef.current);
        idRef.current = null;
        return true;
      }
      const id = idRef.current ?? makeDraftId();
      const removed = writeStoredDraft(
        kind,
        id,
        next as PromptDraftData | LoraDraftData,
        single
      );
      if (removed === null) return false;
      idRef.current = id;
      hasClearedRef.current = false;
      lastRef.current = json;
      if (removed.length > 0) onDroppedRef.current?.(removed);
      return true;
    },
    [kind, single]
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
    removeStoredDraft(kind, idRef.current);
    idRef.current = null;
  }, [clearTimer, kind]);

  const finalize = useCallback(() => {
    clearTimer();
    finalizedRef.current = true;
    lastRef.current = "";
    removeStoredDraft(kind, idRef.current);
    idRef.current = null;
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
