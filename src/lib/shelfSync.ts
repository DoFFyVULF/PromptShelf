import { isTauri } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

export type ShelfChange = "cards" | "loras";

const EVENT_NAME = "ps://shelf-changed";
const CHANNEL_NAME = "ps-shelf-sync";

/** Stable per-webview id so the sender ignores its own broadcast. */
const sourceId = (() => {
  if (isTauri()) {
    try {
      return getCurrentWindow().label;
    } catch {
      return "tauri";
    }
  }
  const key = "ps-window-id";
  try {
    let id = sessionStorage.getItem(key);
    if (!id) {
      id = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : String(Math.random());
      sessionStorage.setItem(key, id);
    }
    return id;
  } catch {
    return "web";
  }
})();

let channel: BroadcastChannel | null = null;
function getChannel(): BroadcastChannel | null {
  if (channel) return channel;
  if (typeof BroadcastChannel === "undefined") return null;
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
  } catch {
    channel = null;
  }
  return channel;
}

/**
 * Tell the other app windows that the library changed (a card or LoRA was
 * imported/created). Tauri's event bus covers native windows; a plain browser
 * falls back to BroadcastChannel for the dev popup.
 */
export function notifyShelfChanged(kind: ShelfChange): void {
  if (isTauri()) {
    void emit(EVENT_NAME, { kind, source: sourceId }).catch(() => undefined);
    return;
  }
  try {
    getChannel()?.postMessage({ kind, source: sourceId });
  } catch {
    /* restricted webview without BroadcastChannel */
  }
}

/** Subscribe to library changes made in another window; returns an unlisten. */
export function onShelfChanged(handler: (kind: ShelfChange) => void): () => void {
  let active = true;
  let unlisten: (() => void) | null = null;

  const receive = (payload: unknown) => {
    if (!active || !payload || typeof payload !== "object") return;
    const { kind, source } = payload as { kind?: unknown; source?: unknown };
    if (source === sourceId) return;
    if (kind === "cards" || kind === "loras") handler(kind);
  };

  if (isTauri()) {
    void listen<{ kind: ShelfChange; source: string }>(EVENT_NAME, (event) => receive(event.payload))
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);
  } else {
    const ch = getChannel();
    if (ch) {
      const onMessage = (event: MessageEvent) => receive(event.data);
      ch.addEventListener("message", onMessage);
      return () => {
        active = false;
        ch.removeEventListener("message", onMessage);
      };
    }
  }

  return () => {
    active = false;
    unlisten?.();
  };
}
