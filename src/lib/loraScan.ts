import type { AppSettings, LoraScanImportItem, LoraScanResultItem } from "./types";

/** Last folder picked in the scan dialog, remembered across launches. */
export const LORA_SCAN_DIR_KEY = "ps-lora-scan-dir";

/** `<comfyui_models_dir>/loras`, keeping the path separator style. */
export function lorasSubdir(base: string): string {
  const clean = base.trim().replace(/[\\/]+$/, "");
  if (!clean) return "";
  const sep = clean.includes("\\") ? "\\" : "/";
  return `${clean}${sep}loras`;
}

/** `<comfyui_models_dir>/loras` when a models folder is configured. */
export function defaultScanDir(settings: AppSettings | null | undefined): string {
  return lorasSubdir(settings?.comfyui_models_dir ?? "");
}

/** Remembered folder first, then the ComfyUI default. */
export function initialScanDir(settings: AppSettings | null | undefined): string {
  try {
    const stored = window.localStorage.getItem(LORA_SCAN_DIR_KEY)?.trim();
    if (stored) return stored;
  } catch {
    /* localStorage can be unavailable in restricted webviews */
  }
  return defaultScanDir(settings);
}

export function rememberScanDir(dir: string) {
  try {
    window.localStorage.setItem(LORA_SCAN_DIR_KEY, dir);
  } catch {
    /* non-fatal */
  }
}

/** Nearest subfolder of `path` relative to the scanned root, used as the
 * group hint. Files directly in the root have no group hint. */
export function groupHintForPath(root: string, path: string): string | null {
  const normRoot = root.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const normPath = path.trim().replace(/\\/g, "/");
  if (!normRoot) return null;
  const head = normPath.slice(0, normRoot.length);
  const sameRoot =
    /^[a-zA-Z]:\//.test(normRoot) || normRoot.startsWith("//")
      ? head.toLowerCase() === normRoot.toLowerCase()
      : head === normRoot;
  if (!sameRoot) return null;
  const rest = normPath.slice(normRoot.length).replace(/^\/+/, "");
  const parts = rest.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const name = parts[parts.length - 2].trim();
  return name || null;
}

/** Build the import payload for a matched scan result. */
export function toImportItem(root: string, item: LoraScanResultItem): LoraScanImportItem | null {
  if (item.status !== "matched" || item.modelId == null || item.versionId == null) return null;
  const hint = groupHintForPath(root, item.paths[0] ?? item.relativePath);
  return {
    sha256: item.sha256,
    paths: item.paths,
    modelId: item.modelId,
    versionId: item.versionId,
    groupHint: hint,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

export function fileBaseName(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || path;
}
