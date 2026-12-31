import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import type {
  AppSettings,
  CardDetail,
  CardSummary,
  CivitaiImport,
  CivitaiLoraImport,
  DuplicateHit,
  ExportCardResult,
  GroupInfo,
  ImageInfo,
  ImageMetadata,
  LibraryInspection,
  LibraryPaths,
  ListFilter,
  LoraDetail,
  LoraScanImportItem,
  LoraScanImportOptions,
  LoraScanImportState,
  LoraScanState,
  LoraShelfIndexEntry,
  LoraSummary,
  LoraUpdatesCheckInput,
  LoraUpdateState,
  NewCardInput,
  NewLoraInput,
  PasteImageResult,
  SettingsPatch,
  TagCount,
  UpdateCardInput,
  UpdateLoraInput
} from "./types";

// The active library dir (from get_library_paths). Image paths in the DB are
// stored relative to it, while convertFileSrc needs an absolute path — the join
// below also makes a custom library location work.
let libraryDir = "";
export function setLibraryDir(dir: string) {
  libraryDir = dir.replace(/[\\/]+$/, "");
}

const isAbsolute = (p: string) => p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p);

export const assetUrl = (path: string): string => {
  if (!path || isAbsolute(path)) return convertFileSrc(path);
  const sep = libraryDir.includes("\\") ? "\\" : "/";
  return convertFileSrc(libraryDir ? `${libraryDir}${sep}${path}` : path);
};

/** Tauri events emitted by the folder scan backend. */
export const LORA_SCAN_PROGRESS_EVENT = "lora-scan-progress";
export const LORA_SCAN_IMPORT_PROGRESS_EVENT = "lora-scan-import-progress";
/** Snapshot events emitted by the LoRA update-check manager. */
export const LORA_UPDATES_STATE_EVENT = "lora-updates-state";

export const api = {
  listCards: (filter: ListFilter) => invoke<CardSummary[]>("list_cards", { filter }),
  getCard: (id: string) => invoke<CardDetail>("get_card", { id }),
  createCard: (input: NewCardInput) => invoke<CardDetail>("create_card", { input }),
  updateCard: (input: UpdateCardInput) => invoke<void>("update_card", { input }),
  deleteCard: (id: string) => invoke<void>("delete_card", { id }),
  /** Exports a card as a portable PNG with generator + PromptShelf metadata. */
  exportCardPng: (id: string, path: string) =>
    invoke<ExportCardResult>("export_card_png", { id, path }),

  addCardImage: (card: string, path: string) => invoke<void>("add_card_image", { card, path }),
  deleteCardImage: (id: string) => invoke<void>("delete_card_image", { id }),
  setCover: (id: string) => invoke<void>("set_cover", { id }),
  setCardPinned: (id: string, pinned: boolean) => invoke<void>("set_card_pinned", { id, pinned }),

  listTags: () => invoke<TagCount[]>("list_tags"),
  listCardModels: () => invoke<TagCount[]>("list_card_models"),
  /** One-time: fill canonical base models on cards imported before they were stored. */
  backfillCardBaseModels: () => invoke<number>("backfill_card_base_models"),

  listGroups: () => invoke<GroupInfo[]>("list_groups"),
  createGroup: (name: string, color = "", icon = "") =>
    invoke<GroupInfo>("create_group", { input: { name, color, icon } }),
  setGroupStyle: (id: string, color: string, icon: string) =>
    invoke<void>("set_group_style", { input: { id, color, icon } }),
  reorderGroups: (ids: string[]) => invoke<void>("reorder_groups", { input: { ids } }),
  renameGroup: (id: string, name: string) => invoke<void>("rename_group", { input: { id, name } }),
  deleteGroup: (id: string) => invoke<void>("delete_group", { id }),
  moveCards: (ids: string[], group_id: string) => invoke<void>("move_cards", { input: { ids, group_id } }),

  getSettings: () => invoke<AppSettings>("get_settings"),
  setSettings: (patch: SettingsPatch) => invoke<AppSettings>("set_settings", { patch }),

  /** Translates one prompt page. Runs in Rust via the `translators` crate —
   * the original text is never touched, the result is only rendered. */
  translatePrompt: (text: string, target: string) =>
    invoke<string>("translate_prompt", { text, target }),

  pasteImageFromClipboard: () => invoke<PasteImageResult | null>("paste_image_from_clipboard"),
  saveTempImage: (bytes: Uint8Array) => invoke<PasteImageResult | null>("save_temp_image", { bytes: Array.from(bytes) }),
  importDroppedFile: (name: string, base64: string) => invoke<PasteImageResult>("import_dropped_file", { input: { name, data: base64 } }),
  civitaiImport: (url: string) => invoke<CivitaiImport>("civitai_import", { url }),
  civitaiSourceKey: (url: string) => invoke<string | null>("civitai_source_key", { url }),
  /** Fetches the photo of a promptless import after the user confirms the save. */
  civitaiDownload: (url: string) => invoke<PasteImageResult>("civitai_download", { url }),
  /** Re-fetches the full ComfyUI graph and saves it into `<library>/Workflows`. */
  saveWorkflow: (id: string) => invoke<string>("civitai_workflow_save", { id }),
  /** Pushes the saved workflow into the local ComfyUI and opens it there. */
  openWorkflowInComfy: (id: string) => invoke<void>("comfyui_open_workflow", { id }),
  checkDuplicates: (input: { prompt?: string | null; source_key?: string | null }) =>
    invoke<DuplicateHit[]>("check_duplicates", { input }),

  // LoraShelf
  listLoras: (filter: ListFilter) => invoke<LoraSummary[]>("list_loras", { filter }),
  /** Tiny shelf index (name, origin, file-on-disk) for the in-shelf markers. */
  loraShelfIndex: () => invoke<LoraShelfIndexEntry[]>("lora_shelf_index"),
  getLora: (id: string) => invoke<LoraDetail>("get_lora", { id }),
  /** Deletes the installed model file behind a downloaded lora from the ComfyUI folder. */
  deleteLoraFile: (id: string) => invoke<LoraDetail>("delete_lora_file", { id }),
  createLora: (input: NewLoraInput) => invoke<LoraDetail>("create_lora", { input }),
  updateLora: (input: UpdateLoraInput) => invoke<LoraDetail>("update_lora", { input }),
  deleteLora: (id: string) => invoke<void>("delete_lora", { id }),
  addLoraImage: (lora: string, path: string) => invoke<ImageInfo>("add_lora_image", { lora, path }),
  deleteLoraImage: (id: string) => invoke<void>("delete_lora_image", { id }),
  setLoraCover: (id: string) => invoke<void>("set_lora_cover", { id }),
  setLoraPinned: (id: string, pinned: boolean) => invoke<void>("set_lora_pinned", { id, pinned }),
  listLoraTags: () => invoke<TagCount[]>("list_lora_tags"),
  listLoraModels: () => invoke<TagCount[]>("list_lora_models"),
  listLoraGroups: () => invoke<GroupInfo[]>("list_lora_groups"),
  createLoraGroup: (name: string, color = "", icon = "") =>
    invoke<GroupInfo>("create_lora_group", { input: { name, color, icon } }),
  setLoraGroupStyle: (id: string, color: string, icon: string) =>
    invoke<void>("set_lora_group_style", { input: { id, color, icon } }),
  reorderLoraGroups: (ids: string[]) => invoke<void>("reorder_lora_groups", { input: { ids } }),
  renameLoraGroup: (id: string, name: string) => invoke<void>("rename_lora_group", { input: { id, name } }),
  deleteLoraGroup: (id: string) => invoke<void>("delete_lora_group", { id }),
  moveLoras: (ids: string[], group_id: string) => invoke<void>("move_loras", { input: { ids, group_id } }),
  checkLoraDuplicates: (input: { prompt?: string | null; source_key?: string | null }) =>
    invoke<DuplicateHit[]>("check_lora_duplicates", { input }),
  civitaiLoraImport: (url: string) => invoke<CivitaiLoraImport>("civitai_lora_import", { url }),
  civitaiLoraSourceKey: (url: string) => invoke<string | null>("civitai_lora_source_key", { url }),

  // Folder scan: identify downloaded .safetensors on CivitAI by SHA-256.
  loraScanStart: (dir: string) => invoke<LoraScanState>("lora_scan_start", { dir }),
  loraScanState: () => invoke<LoraScanState>("lora_scan_state"),
  loraScanCancel: () => invoke<LoraScanState>("lora_scan_cancel"),
  loraScanImport: (dir: string, items: LoraScanImportItem[], options: LoraScanImportOptions) =>
    invoke<LoraScanImportState>("lora_scan_import", { dir, items, options }),
  loraScanImportCancel: () => invoke<LoraScanImportState>("lora_scan_import_cancel"),
  loraScanImportState: () => invoke<LoraScanImportState>("lora_scan_import_state"),

  // LoraShelf update checks against CivitAI.
  loraUpdatesCheck: (input: LoraUpdatesCheckInput = {}) =>
    invoke<LoraUpdateState>("lora_updates_check", { input }),
  loraUpdatesState: () => invoke<LoraUpdateState>("lora_updates_state"),
  loraUpdatesCancel: () => invoke<LoraUpdateState>("lora_updates_cancel"),

  previewImage: (path: string) => invoke<string>("preview_image", { path }),
  /** Generation metadata embedded in an image file, or null when none. */
  readImageMetadata: (path: string) => invoke<ImageMetadata | null>("read_image_metadata", { path }),
  discardTemp: (path: string) => invoke<void>("discard_temp", { path }),

  exportLibrary: (path: string) => invoke<void>("export_library", { path }),
  importLibrary: (path: string) => invoke<void>("import_library", { path }),

  getLibraryPaths: () => invoke<LibraryPaths>("get_library_paths"),
  inspectLibraryDir: (path: string) => invoke<LibraryInspection>("inspect_library_dir", { path }),
  /** Resolves to "adopted" when an existing library was connected, "copied"
   * when the current library was copied into an empty folder. */
  moveLibrary: (newDir: string) => invoke<string>("move_library", { newDir }),
  revealFile: (path: string) => invoke<void>("reveal_file", { path }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  copyText: (text: string) => invoke<void>("copy_text", { text }),
  pasteTextFromClipboard: () => invoke<string | null>("paste_text_from_clipboard")
};
