import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { listen } from "@tauri-apps/api/event";
import { api, LORA_UPDATES_STATE_EVENT } from "./api";
import type {
  LoraUpdateResult,
  LoraUpdatesCheckInput,
  LoraUpdateState,
  LoraUpdateVersion,
} from "./types";

/**
 * Module-level store for the LoraShelf update checker.
 *
 * The backend manager emits full state snapshots (`lora-updates-state`) on a
 * throttle while workers run. Cards only care about their own lora, so the
 * store keeps per-lora subscriptions: a snapshot reuses the previous result
 * object when nothing changed for that lora, and only notifies the cards whose
 * result actually moved. Menu/trigger subscribers listen to the whole state.
 */

export const IDLE_LORA_UPDATES: LoraUpdateState = {
  status: "idle",
  scope: "",
  groupId: null,
  loraId: null,
  current: 0,
  total: 0,
  updatesFound: 0,
  upToDate: 0,
  noSource: 0,
  notFound: 0,
  failed: 0,
  currentLora: "",
  error: null,
  checkedAt: null,
  results: [],
};

export interface LoraUpdateSummary {
  /** Members with at least one newer version. */
  members: number;
  /** Total newer versions across those members. */
  versions: number;
}

export const EMPTY_UPDATE_SUMMARY: LoraUpdateSummary = { members: 0, versions: 0 };

let state: LoraUpdateState = IDLE_LORA_UPDATES;
const rootListeners = new Set<() => void>();
const resultListeners = new Map<string, Set<() => void>>();
const resultsById = new Map<string, LoraUpdateResult>();
/** Loras deleted in this session: stale backend results stay hidden. */
const forgottenIds = new Set<string>();

function sameVersion(a: LoraUpdateVersion, b: LoraUpdateVersion): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.baseModel === b.baseModel &&
    a.publishedAt === b.publishedAt &&
    a.url === b.url
  );
}

function sameResult(a: LoraUpdateResult, b: LoraUpdateResult): boolean {
  return (
    a.loraId === b.loraId &&
    a.loraName === b.loraName &&
    a.modelId === b.modelId &&
    a.currentVersionId === b.currentVersionId &&
    a.currentVersionName === b.currentVersionName &&
    a.baseModel === b.baseModel &&
    a.groupId === b.groupId &&
    a.status === b.status &&
    a.error === b.error &&
    a.checkedAt === b.checkedAt &&
    a.versions.length === b.versions.length &&
    a.versions.every((v, i) => sameVersion(v, b.versions[i]))
  );
}

function sameState(a: LoraUpdateState, b: LoraUpdateState): boolean {
  return (
    a.status === b.status &&
    a.scope === b.scope &&
    a.groupId === b.groupId &&
    a.loraId === b.loraId &&
    a.current === b.current &&
    a.total === b.total &&
    a.updatesFound === b.updatesFound &&
    a.upToDate === b.upToDate &&
    a.noSource === b.noSource &&
    a.notFound === b.notFound &&
    a.failed === b.failed &&
    a.currentLora === b.currentLora &&
    a.error === b.error &&
    a.checkedAt === b.checkedAt &&
    a.results === b.results
  );
}

function notifyRoot() {
  for (const listener of [...rootListeners]) listener();
}

function notifyKey(loraId: string) {
  const listeners = resultListeners.get(loraId);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

/** Applies one backend snapshot, preserving unaffected result identities. */
export function applyLoraUpdateState(next: LoraUpdateState | null | undefined) {
  if (!next || typeof next !== "object") return;
  const incoming = Array.isArray(next.results) ? next.results : [];
  const nextMap = new Map<string, LoraUpdateResult>();
  const changed = new Set<string>();
  for (const result of incoming) {
    if (!result || typeof result.loraId !== "string") continue;
    if (forgottenIds.has(result.loraId)) continue;
    const old = resultsById.get(result.loraId);
    const kept = old && sameResult(old, result) ? old : result;
    nextMap.set(result.loraId, kept);
    if (kept !== old) changed.add(result.loraId);
  }
  for (const oldId of resultsById.keys()) {
    if (!nextMap.has(oldId)) changed.add(oldId);
  }

  resultsById.clear();
  for (const [id, result] of nextMap) resultsById.set(id, result);

  const prevResults = state.results;
  const sameList =
    prevResults.length === nextMap.size &&
    prevResults.every((result, i) => nextMap.get(result.loraId) === result);
  const results = sameList ? prevResults : Array.from(nextMap.values());
  const nextState: LoraUpdateState = { ...next, results };

  if (sameState(state, nextState)) return;

  state = nextState;
  notifyRoot();
  for (const id of changed) notifyKey(id);
}

function subscribeRoot(listener: () => void): () => void {
  rootListeners.add(listener);
  return () => {
    rootListeners.delete(listener);
  };
}

function subscribeKey(loraId: string, listener: () => void): () => void {
  let listeners = resultListeners.get(loraId);
  if (!listeners) {
    listeners = new Set();
    resultListeners.set(loraId, listeners);
  }
  listeners.add(listener);
  return () => {
    const set = resultListeners.get(loraId);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) resultListeners.delete(loraId);
  };
}

/** Whole update state (menu, trigger badge). Re-renders on progress ticks. */
export function useLoraUpdateState(): LoraUpdateState {
  return useSyncExternalStore(
    subscribeRoot,
    () => state,
    () => IDLE_LORA_UPDATES,
  );
}

/** One lora's latest verdict; only this lora's subscribers re-render on change. */
export function useLoraUpdate(loraId: string): LoraUpdateResult | null {
  const subscribe = useCallback(
    (listener: () => void) => subscribeKey(loraId, listener),
    [loraId],
  );
  const getSnapshot = useCallback(() => resultsById.get(loraId) ?? null, [loraId]);
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

/** Aggregate marker for a family deck; identity is stable while no member moves. */
export function useLoraUpdatesSummary(ids: readonly string[]): LoraUpdateSummary {
  const key = ids.join("\u0001");
  const stableIds = useMemo(() => (key ? key.split("\u0001") : []), [key]);
  const memoRef = useRef<{
    parts: (LoraUpdateResult | null)[];
    value: LoraUpdateSummary;
  }>({ parts: [], value: EMPTY_UPDATE_SUMMARY });

  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubs = stableIds.map((id) => subscribeKey(id, listener));
      return () => {
        for (const unsub of unsubs) unsub();
      };
    },
    [stableIds],
  );

  const getSnapshot = useCallback(() => {
    const parts = stableIds.map((id) => resultsById.get(id) ?? null);
    const prev = memoRef.current;
    if (
      parts.length === prev.parts.length &&
      parts.every((part, i) => part === prev.parts[i])
    ) {
      return prev.value;
    }
    let members = 0;
    let versions = 0;
    for (const result of parts) {
      if (result && result.versions.length > 0) {
        members += 1;
        versions += result.versions.length;
      }
    }
    const value = members === 0 ? EMPTY_UPDATE_SUMMARY : { members, versions };
    memoRef.current = { parts, value };
    return value;
  }, [stableIds]);

  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_UPDATE_SUMMARY);
}

function errorMessage(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/**
 * Subscribes the app to the update manager: live events first, then an
 * initial snapshot unless an event already beat the request. Mount once.
 */
export function useLoraUpdatesSync(): void {
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    let sawEvent = false;

    void listen<LoraUpdateState>(LORA_UPDATES_STATE_EVENT, (event) => {
      if (!alive) return;
      sawEvent = true;
      applyLoraUpdateState(event.payload);
    })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);

    void api
      .loraUpdatesState()
      .then((snapshot) => {
        if (!alive || sawEvent) return;
        applyLoraUpdateState(snapshot);
      })
      .catch(() => undefined);

    return () => {
      alive = false;
      if (unlisten) unlisten();
    };
  }, []);
}

/** Starts a check for the whole shelf, a group, or one lora. Returns null when
 *  another run is already in flight (the stream keeps the UI in step). */
export async function checkLoraUpdates(
  input: LoraUpdatesCheckInput = {},
): Promise<LoraUpdateState | null> {
  try {
    const next = await api.loraUpdatesCheck(input);
    if (next) applyLoraUpdateState(next);
    return next;
  } catch (e) {
    if (errorMessage(e).includes("LORA_UPDATES_RUNNING")) return null;
    throw e;
  }
}

export async function cancelLoraUpdates(): Promise<LoraUpdateState | null> {
  try {
    const next = await api.loraUpdatesCancel();
    if (next) applyLoraUpdateState(next);
    return next;
  } catch {
    return null;
  }
}

/** Hides a deleted lora's accumulated result until the next app launch. */
export function forgetLoraUpdate(loraId: string): void {
  forgottenIds.add(loraId);
  if (!resultsById.has(loraId)) return;
  resultsById.delete(loraId);
  state = {
    ...state,
    results: state.results.filter((result) => result.loraId !== loraId),
  };
  notifyRoot();
  notifyKey(loraId);
}
