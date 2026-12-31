import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

export type DetailKind = "card" | "lora";

/** Which card or LoRA a detached detail window is showing. */
export interface DetachedDetailTarget {
  kind: DetailKind;
  id: string;
}

const VIEW_PARAM = "view";
const VIEW_VALUE = "detail";
const KIND_PARAM = "kind";
const ID_PARAM = "id";

const params = new URLSearchParams(window.location.search);

/** The detached-window target carried by `?view=detail&kind=…&id=…`, or null
 *  for the shelf and detached Explore windows. */
export function parseDetachedDetailTarget(): DetachedDetailTarget | null {
  if (params.get(VIEW_PARAM) !== VIEW_VALUE) return null;
  const kind = params.get(KIND_PARAM);
  const id = params.get(ID_PARAM);
  if ((kind !== "card" && kind !== "lora") || !id) return null;
  return { kind, id };
}

/** Stable per-item label, shared with the Tauri capability (`detail-*`). */
function detailWindowLabel(target: DetachedDetailTarget): string {
  return `detail-${target.kind}-${target.id}`;
}

/** Close the current detached detail window; the shelf window stays untouched. */
export async function closeDetachedDetailWindow(): Promise<void> {
  if (isTauri()) {
    await getCurrentWindow().close();
    return;
  }
  window.close();
}

const pending = new Map<string, Promise<void>>();

/** Compact window title: the first line of a prompt, or a fallback label. */
export function detailTitle(text: string, fallback: string): string {
  const line = text.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!line) return fallback;
  return line.length > 48 ? `${line.slice(0, 47).trimEnd()}…` : line;
}

export function openCardDetailWindow(id: string, title: string): Promise<void> {
  return openDetailWindow({ kind: "card", id }, title);
}

export function openLoraDetailWindow(id: string, title: string): Promise<void> {
  return openDetailWindow({ kind: "lora", id }, title);
}

/**
 * Open one card/LoRA detail in its own window. The same item always reuses its
 * window (focusing it when already open), while different items can sit side
 * by side. The Tauri window module is imported lazily so it never weighs down
 * the shelf's initial bundle.
 */
export function openDetailWindow(
  target: DetachedDetailTarget,
  title: string,
): Promise<void> {
  const label = detailWindowLabel(target);
  const running = pending.get(label);
  if (running) return running;

  const task = (async () => {
    if (isTauri()) {
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const existing = await WebviewWindow.getByLabel(label);
      if (existing) {
        await existing.unminimize().catch(() => {});
        await existing.show().catch(() => {});
        await existing.setFocus().catch(() => {});
        return;
      }
      const backgroundColor =
        getComputedStyle(document.documentElement).getPropertyValue("--color-canvas").trim() || "#fafafa";
      const query = new URLSearchParams({
        [VIEW_PARAM]: VIEW_VALUE,
        [KIND_PARAM]: target.kind,
        [ID_PARAM]: target.id,
      });
      await new Promise<void>((resolve, reject) => {
        const win = new WebviewWindow(label, {
          url: `index.html?${query.toString()}`,
          title,
          width: 1120,
          height: 760,
          minWidth: 860,
          minHeight: 560,
          center: true,
          backgroundColor,
        });
        win.once("tauri://created", () => resolve());
        win.once("tauri://error", (event) => reject(new Error(String(event.payload))));
      });
      return;
    }

    const url = new URL(window.location.href);
    url.search = "";
    url.searchParams.set(VIEW_PARAM, VIEW_VALUE);
    url.searchParams.set(KIND_PARAM, target.kind);
    url.searchParams.set(ID_PARAM, target.id);
    window.open(url.toString(), label, "popup=yes,width=1120,height=760");
  })().finally(() => {
    pending.delete(label);
  });

  pending.set(label, task);
  return task;
}
