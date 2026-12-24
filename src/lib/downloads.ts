import { invoke } from "@tauri-apps/api/core";
import type { DictKey } from "../i18n";

/** Tauri event emitted with the full download list on every state change. */
export const DOWNLOADS_EVENT = "downloads-changed";

export type DownloadStatus =
  | "queued"
  | "downloading"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export interface DownloadTask {
  id: string;
  model_id: number;
  version_id: number;
  file_id: number;
  model_name: string;
  version_name: string;
  /** Civitai model type: Checkpoint, LORA, LoCon, DoRA, … */
  kind: string;
  /** Sanitized file name inside the target folder. */
  file_name: string;
  /** ComfyUI subfolder the file is routed to (checkpoints, loras, …). */
  target_subdir: string;
  /** Absolute path of the final model file. */
  target_path: string;
  status: DownloadStatus;
  downloaded_bytes: number;
  total_bytes: number;
  /** Machine-readable error code (CIVITAI_AUTH, COMFYUI_DIR_MISSING, …). */
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface DownloadRequest {
  model_id: number;
  version_id: number;
  file_id: number;
  model_name?: string;
  version_name?: string;
  kind?: string;
  file_name?: string;
  format?: string;
  size_kb?: number | null;
  domain?: string | null;
}

export const downloadsApi = {
  start: (input: DownloadRequest) =>
    invoke<DownloadTask>("civitai_download_start", { input }),
  list: () => invoke<DownloadTask[]>("civitai_downloads_list"),
  pause: (id: string) => invoke<void>("civitai_download_pause", { id }),
  resume: (id: string) => invoke<void>("civitai_download_resume", { id }),
  cancel: (id: string) => invoke<void>("civitai_download_cancel", { id }),
  clear: (id: string) => invoke<DownloadTask[]>("civitai_download_clear", { id }),
  clearHistory: () =>
    invoke<DownloadTask[]>("civitai_downloads_clear_history"),
  listSubdirs: (subdir: string) =>
    invoke<string[]>("civitai_list_model_subdirs", { subdir }),
};

/** Normalizes a relative subfolder (`KREA2\\styles` → `KREA2/styles`) or returns
 *  null when it contains traversal, reserved characters, or too many levels.
 *  Mirrors `sanitize_relative_subdir` on the Rust side. */
export function normalizeRelativeSubdir(raw: string): string | null {
  const replaced = raw.trim().replace(/\\/g, "/");
  if (replaced.length > 400) return null;
  const parts: string[] = [];
  for (const piece of replaced.split("/")) {
    const seg = piece.trim();
    if (!seg) continue;
    if (seg === "." || seg === "..") return null;
    if (/[<>:"|?*\u0000-\u001f]/.test(seg)) return null;
    const clean = seg.replace(/[. ]+$/g, "");
    if (!clean) return null;
    parts.push(clean);
  }
  if (parts.length === 0 || parts.length > 8) return null;
  const joined = parts.join("/");
  return joined.length > 240 ? null : joined;
}

/** Full relative folder inside `models/`, e.g. `loras` or `loras/KREA2/styles`. */
export function effectiveDownloadSubdir(
  baseDir: string,
  subfolders?: Record<string, string> | null,
): string {
  const custom = subfolders?.[baseDir]?.trim();
  if (!custom) return baseDir;
  const clean = normalizeRelativeSubdir(custom);
  return clean ? `${baseDir}/${clean}` : baseDir;
}

/** True for the Civitai types that live in ComfyUI's `loras` folder. */
export function isLoraKind(kind: string): boolean {
  return ["lora", "locon", "dora", "lycoris"].includes(kind.trim().toLowerCase());
}

/** Maps a Civitai model type to its `ComfyUI/models/<subdir>` folder.
 *  Mirrors `downloads::target_subdir_for` on the Rust side: GGUF files always
 *  go to `unet` for ComfyUI-GGUF. */
export function downloadTargetDir(
  kind: string,
  format = "",
  fileName = "",
): string | null {
  if (
    format.trim().toLowerCase() === "gguf" ||
    fileName.trim().toLowerCase().endsWith(".gguf")
  ) {
    return "unet";
  }
  switch (kind.trim().toLowerCase()) {
    case "checkpoint":
      return "checkpoints";
    case "lora":
    case "locon":
    case "dora":
    case "lycoris":
      return "loras";
    case "controlnet":
      return "controlnet";
    case "textualinversion":
    case "embedding":
    case "embed":
      return "embeddings";
    case "upscaler":
      return "upscale_models";
    case "vae":
      return "vae";
    case "motionmodule":
      return "animatediff_models";
    case "hypernetwork":
      return "hypernetworks";
    case "clipvision":
      return "clip_vision";
    case "unet":
    case "diffusionmodel":
      return "diffusion_models";
    default:
      return null;
  }
}

/** Maps a backend error code to its localized message key. */
export function downloadErrorKey(error: string | null | undefined): DictKey {
  const code = (error ?? "").toUpperCase();
  if (code.includes("CIVITAI_AUTH") || code.includes("CIVITAI_KEY_REQUIRED")) {
    return "downloads.error.auth";
  }
  if (code.includes("CIVITAI_PAID_MODEL")) return "downloads.error.paid";
  if (code.includes("COMFYUI_DIR_MISSING")) return "downloads.error.noFolder";
  if (code.includes("UNSUPPORTED_MODEL_KIND")) return "downloads.error.unsupported";
  if (code.includes("CIVITAI_NOT_FOUND")) return "downloads.error.notFound";
  if (code.includes("CIVITAI_IO")) return "downloads.error.io";
  return "downloads.error.network";
}

export function isActiveStatus(status: DownloadStatus): boolean {
  return status === "queued" || status === "downloading" || status === "paused";
}

export function downloadStatusKey(status: DownloadStatus): DictKey {
  return `downloads.status.${status}`;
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
