import { useSyncExternalStore } from "react";
import { api } from "./api";
import { parseCivitaiModelUrl } from "./civitaiBrowse";
import type { LoraItem, LoraShelfIndexEntry } from "./types";

/**
 * What the LoraShelf knows about a prompt lora or a CivitAI model version.
 *
 * - `downloaded`: on the shelf and its model file is on disk (green leaf).
 * - `inShelf`: on the shelf but not downloaded yet (quiet Action Blue).
 * - `otherVersion`: this model lives on the shelf, but only another version
 *   of it — the version the card points at is not there (still Action Blue,
 *   with its own hint).
 */
export type LoraShelfStatus = "downloaded" | "inShelf" | "otherVersion";

export interface LoraShelfIndex {
  /** CivitAI model id → (version id, or `null` for a versionless legacy key → has file). */
  models: Map<number, Map<number | null, boolean>>;
  /** Normalised lora name → has file. */
  names: Map<string, boolean>;
}

const EMPTY_INDEX: LoraShelfIndex = { models: new Map(), names: new Map() };

/** Same-spelling key for a lora name across prompt tags, files and shelf rows:
 *  case-insensitive, extension dropped, runs of spaces / `_` / `-` collapsed. */
export function normalizeLoraName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\.(?:safetensors|ckpt|pt|pth|bin)$/i, "")
    .replace(/[\s_-]+/g, " ")
    .trim();
}

/** Reads `civitai:model:<modelId>[:<versionId>]` (and the legacy slash form). */
function parseSourceKey(
  key: string,
): { modelId: number; versionId: number | null } | null {
  const match = /^civitai:model[:/](\d+)(?::(\d+))?$/i.exec(key.trim());
  if (!match) return null;
  const modelId = Number(match[1]);
  if (!Number.isSafeInteger(modelId)) return null;
  if (match[2] === undefined) return { modelId, versionId: null };
  const versionId = Number(match[2]);
  return Number.isSafeInteger(versionId) ? { modelId, versionId } : null;
}

function buildIndex(entries: LoraShelfIndexEntry[]): LoraShelfIndex {
  const models = new Map<number, Map<number | null, boolean>>();
  const names = new Map<string, boolean>();
  for (const entry of entries) {
    const parsed = parseSourceKey(entry.source_key);
    if (parsed) {
      let versions = models.get(parsed.modelId);
      if (!versions) {
        versions = new Map();
        models.set(parsed.modelId, versions);
      }
      versions.set(
        parsed.versionId,
        (versions.get(parsed.versionId) ?? false) || entry.downloaded,
      );
    }
    const norm = normalizeLoraName(entry.name);
    if (norm) {
      names.set(norm, (names.get(norm) ?? false) || entry.downloaded);
    }
  }
  return { models, names };
}

let index: LoraShelfIndex = EMPTY_INDEX;
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;
let rerun = false;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): LoraShelfIndex {
  return index;
}

function getServerSnapshot(): LoraShelfIndex {
  return EMPTY_INDEX;
}

/** Subscribes a component to the shelf index; the snapshot object is stable
 *  until the next refresh swaps it. */
export function useLoraShelfIndex(): LoraShelfIndex {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/**
 * Pulls the compact shelf index from the backend and publishes it to every
 * subscribed card. Calls share one in-flight request; a refresh asked for
 * while one is running follows it so mutations are never lost.
 */
export function refreshLoraShelfIndex(): Promise<void> {
  if (inflight) {
    rerun = true;
    return inflight;
  }
  inflight = api
    .loraShelfIndex()
    .then((entries) => {
      index = buildIndex(entries);
      for (const listener of listeners) listener();
    })
    .catch(() => undefined)
    .finally(() => {
      inflight = null;
      if (rerun) {
        rerun = false;
        void refreshLoraShelfIndex();
      }
    });
  return inflight;
}

/** Exact/legacy version match for a model, ignoring other shelf versions. */
function matchVersion(
  versions: Map<number | null, boolean>,
  versionId: number | null,
): LoraShelfStatus | null {
  const exact = versionId === null ? undefined : versions.get(versionId);
  // A versionless key was imported before versions were part of the origin;
  // like the backend's download lookup it counts for any version of the model.
  const legacy = versions.get(null);
  if (exact !== undefined || legacy !== undefined) {
    return exact === true || legacy === true ? "downloaded" : "inShelf";
  }
  return null;
}

function versionsForModel(
  modelIndex: LoraShelfIndex,
  modelId: number,
  versionId: number | null,
  allowOther: boolean,
): LoraShelfStatus | null {
  const versions = modelIndex.models.get(modelId);
  if (!versions || versions.size === 0) return null;
  if (versionId === null) {
    // No version pinned in the link: any shelf row for the model matches.
    for (const downloaded of versions.values()) {
      if (downloaded) return "downloaded";
    }
    return "inShelf";
  }
  const matched = matchVersion(versions, versionId);
  if (matched) return matched;
  return allowOther ? "otherVersion" : null;
}

/**
 * Shelf status for a prompt lora: by its CivitAI origin first (model + pinned
 * version, then any version, then another version of the same model), else by
 * normalised name for manual entries and loras without a usable link.
 */
export function lookupLoraShelf(
  lora: LoraItem,
  modelIndex: LoraShelfIndex,
): LoraShelfStatus | null {
  const parsed = lora.url ? parseCivitaiModelUrl(lora.url) : null;
  if (parsed) {
    const byOrigin = versionsForModel(
      modelIndex,
      parsed.modelId,
      parsed.versionId,
      true,
    );
    if (byOrigin) return byOrigin;
  }
  const norm = normalizeLoraName(lora.name);
  if (!norm) return null;
  const downloaded = modelIndex.names.get(norm);
  if (downloaded === undefined) return null;
  return downloaded ? "downloaded" : "inShelf";
}

/** Shelf status for the version a CivitAI model card is showing: an exact
 *  (or legacy versionless) match wins, another version of the same model is
 *  reported as `otherVersion`. */
export function lookupModelVersionShelf(
  modelId: number | null | undefined,
  versionId: number | null | undefined,
  modelIndex: LoraShelfIndex,
): LoraShelfStatus | null {
  if (modelId == null) return null;
  return versionsForModel(modelIndex, modelId, versionId ?? null, true);
}

/** Shelf status for one row of the model card's version picker: only the
 *  version itself (or a legacy versionless origin) counts — other versions
 *  leave the row unmarked. */
export function lookupVersionShelf(
  modelId: number | null | undefined,
  versionId: number | null | undefined,
  modelIndex: LoraShelfIndex,
): LoraShelfStatus | null {
  if (modelId == null || versionId == null) return null;
  const versions = modelIndex.models.get(modelId);
  if (!versions) return null;
  return matchVersion(versions, versionId);
}
