import { getCurrentWindow } from "@tauri-apps/api/window";
import type { CardStyle, DarkVariant, Theme } from "./types";

/**
 * Theme plumbing: `.dark` on <html> flips the token set, and `.dark-gallery`
 * swaps in Explore's near-black night palette. "system" follows the OS. The native window chrome
 * (title bar, vibrancy) is kept in step via Window.setTheme, null = follow OS.
 */

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

export function isSystemDark(): boolean {
  return darkQuery.matches;
}

export function resolveDark(theme: Theme): boolean {
  return theme === "dark" || (theme === "system" && darkQuery.matches);
}

export function themeFromStorage(): Theme {
  const s = window.localStorage.getItem("ps-theme");
  return s === "light" || s === "dark" ? s : "system";
}

export function darkVariantFromStorage(): DarkVariant {
  return window.localStorage.getItem("ps-dark-variant") === "gallery"
    ? "gallery"
    : "classic";
}

/** The card language is read straight from storage so the shelf paints its
 * final shape before the settings round-trip lands. */
export function cardStyleFromStorage(): CardStyle {
  return window.localStorage.getItem("ps-card-style") === "explore"
    ? "explore"
    : "classic";
}

export function applyTheme(theme: Theme, variant: DarkVariant): void {
  const dark = resolveDark(theme);
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.classList.toggle("dark-gallery", dark && variant === "gallery");
  root.style.colorScheme = dark ? "dark" : "light";
  try {
    void getCurrentWindow().setTheme(theme === "system" ? null : theme).catch(() => undefined);
  } catch {
    /* outside a Tauri window (plain vite) — the class toggle above still works */
  }
}

/** Subscribe to macOS appearance changes while in the "system" mode. */
export function onSystemThemeChange(cb: () => void): () => void {
  darkQuery.addEventListener("change", cb);
  return () => darkQuery.removeEventListener("change", cb);
}
