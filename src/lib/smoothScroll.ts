import Lenis from "lenis";
import { useEffect, useSyncExternalStore } from "react";
import type { RefObject } from "react";

/**
 * Smooth wheel scrolling for the three main feeds — PromptShelf, LoraShelf and
 * Explore — powered by the same engine comfy.org uses: Lenis.
 *
 * It drives the browser's real scroll position (no transform trickery), so the
 * virtualised grids, sticky bars, IntersectionObserver loaders and native
 * scrollbar keep working. The instance runs its own rAF loop only while a
 * gesture is settling, and Lenis honours `prefers-reduced-motion` on its own.
 *
 * The preference lives in the app settings (`smooth_scroll`, off by default)
 * and is mirrored to localStorage so the first frame already knows the mode.
 */

const STORAGE_KEY = "ps-smooth-scroll";

const listeners = new Set<() => void>();
/** Lenis instances attached to the app's main scrollers, keyed by element. */
const instances = new Map<HTMLElement, Lenis>();

function readStored(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

let enabled = readStored();

export function smoothScrollFromStorage(): boolean {
  return readStored();
}

export function isSmoothScrollEnabled(): boolean {
  return enabled;
}

export function setSmoothScrollEnabled(next: boolean): void {
  if (next === enabled) return;
  enabled = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
  } catch {
    /* storage disabled — the in-memory switch still works */
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React binding for the setting; one flag drives every attached feed. */
export function useSmoothScrollEnabled(): boolean {
  return useSyncExternalStore(subscribe, () => enabled, () => false);
}

/** Ease-out quart: quick take-off and a long soft landing for "back to top". */
const easeOutQuart = (t: number) => 1 - Math.pow(1 - t, 4);

function attach(el: HTMLElement): Lenis {
  const lenis = new Lenis({
    wrapper: el,
    content: el,
    // comfy.org runs Lenis with its stock feel; 0.1 is the default lerp.
    lerp: 0.1,
    smoothWheel: true,
    syncTouch: false,
    // The rAF loop stops by itself once the momentum settles: no idle cost.
    autoRaf: true,
    // The feeds are virtualised, so their scroll height changes while rows
    // mount and measure. Lenis's debounced resize would reset the in-flight
    // scroll on every change; reading the live scroll height is cheaper and
    // never interrupts a gesture.
    autoResize: false,
    naiveDimensions: true,
    respectReducedMotion: true,
  });
  instances.set(el, lenis);
  return lenis;
}

/**
 * Attach Lenis to a scroll container while smooth scrolling is enabled and the
 * container is on screen. Destroying the instance (toggle off, view change,
 * unmount) leaves the native scroll exactly where it was.
 */
export function useSmoothScroll(
  ref: RefObject<HTMLElement | null>,
  active = true,
): void {
  const on = useSmoothScrollEnabled();
  useEffect(() => {
    const el = ref.current;
    if (!on || !active || !el) return;
    const lenis = attach(el);
    return () => {
      lenis.destroy();
      if (instances.get(el) === lenis) instances.delete(el);
    };
  }, [on, active, ref]);
}

export function getSmoothScroll(el: HTMLElement | null): Lenis | null {
  return el ? (instances.get(el) ?? null) : null;
}

/**
 * Jump a feed to an exact offset and bring Lenis's internal position along,
 * so the next smooth gesture starts from where the user actually is.
 */
export function jumpScroll(el: HTMLElement | null, top: number): void {
  if (!el) return;
  el.scrollTop = top;
  instances.get(el)?.reset();
}

/** Stop any in-flight smooth motion before native code moves the scrollbar. */
export function resetSmoothScroll(el: HTMLElement | null): void {
  if (!el) return;
  instances.get(el)?.reset();
}

/**
 * Glide a scroll container to an exact offset on the same eased curve as
 * "back to top". Rides Lenis when it is attached and falls back to native
 * smooth scrolling; reduced-motion users land on the target immediately.
 */
export function scrollToOffset(
  el: HTMLElement | null,
  top: number,
  smooth = true,
): void {
  if (!el) return;
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  const target = Math.max(0, Math.min(max, top));
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!smooth || reduce) {
    jumpScroll(el, target);
    return;
  }
  const lenis = instances.get(el);
  if (lenis) {
    lenis.scrollTo(target, { duration: 0.42, easing: easeOutQuart });
    return;
  }
  el.scrollTo({ top: target, behavior: "smooth" });
}

/**
 * Scroll a feed back to the top. Immediate by default (filter changes, room
 * switches); pass `smooth` for the "back to top" button, which glides on the
 * same eased curve whether Lenis is attached or the browser scrolls natively.
 */
export function scrollToTop(el: HTMLElement | null, smooth = false): void {
  if (!el) return;
  if (!smooth) {
    jumpScroll(el, 0);
    return;
  }
  const lenis = instances.get(el);
  if (lenis) {
    lenis.scrollTo(0, { duration: 0.65, easing: easeOutQuart });
    return;
  }
  el.scrollTo({ top: 0, behavior: "smooth" });
}
