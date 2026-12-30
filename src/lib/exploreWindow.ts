import { isTauri } from "@tauri-apps/api/core";

/** Stable label of the detached Explore window, shared with the Tauri capability. */
export const EXPLORE_WINDOW_LABEL = "explore";
const EXPLORE_VIEW_PARAM = "view";
const EXPLORE_VIEW_VALUE = "browse";

const params = new URLSearchParams(window.location.search);

/**
 * True when this webview was opened by `openExploreWindow`. The detached room
 * carries `?view=browse`, so it does not inherit (or overwrite) the shelf's
 * persisted `ps-view` choice.
 */
export const isDetachedExplore = params.get(EXPLORE_VIEW_PARAM) === EXPLORE_VIEW_VALUE;

/** Initial room for this window: the detached one is always Explore. */
export function initialView(): "shelf" | "browse" {
  if (isDetachedExplore) return "browse";
  try {
    return window.localStorage.getItem("ps-view") === "browse" ? "browse" : "shelf";
  } catch {
    return "shelf";
  }
}

/** Close the detached Explore window; the shelf window stays untouched. */
export async function closeDetachedExplore(): Promise<void> {
  if (isTauri()) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().close();
    return;
  }
  window.close();
}

let pending: Promise<void> | null = null;

/**
 * Open Explore in its own window, reusing it when it already exists. In a
 * plain browser (dev preview) it falls back to a popup window. The Tauri window
 * module is imported lazily so it never sits in the shelf's initial bundle.
 */
export function openExploreWindow(title: string): Promise<void> {
  if (pending) return pending;
  pending = (async () => {
    if (isTauri()) {
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const existing = await WebviewWindow.getByLabel(EXPLORE_WINDOW_LABEL);
      if (existing) {
        await existing.unminimize().catch(() => {});
        await existing.show().catch(() => {});
        await existing.setFocus().catch(() => {});
        return;
      }
      const backgroundColor =
        getComputedStyle(document.documentElement).getPropertyValue("--color-canvas").trim() || "#fafafa";
      await new Promise<void>((resolve, reject) => {
        const win = new WebviewWindow(EXPLORE_WINDOW_LABEL, {
          url: `index.html?${EXPLORE_VIEW_PARAM}=${EXPLORE_VIEW_VALUE}`,
          title,
          width: 1280,
          height: 840,
          minWidth: 980,
          minHeight: 620,
          center: true,
          backgroundColor,
        });
        win.once("tauri://created", () => resolve());
        win.once("tauri://error", (event) => reject(new Error(String(event.payload))));
      });
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.set(EXPLORE_VIEW_PARAM, EXPLORE_VIEW_VALUE);
    window.open(url.toString(), EXPLORE_WINDOW_LABEL, "popup=yes,width=1280,height=840");
  })().finally(() => {
    pending = null;
  });
  return pending;
}
