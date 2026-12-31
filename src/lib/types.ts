export type Lang = "en" | "ru";
export type Theme = "system" | "light" | "dark";
/** Night palette: the shelf's slate grey or Explore's near-black gallery. */
export type DarkVariant = "classic" | "gallery";
/** Shelf card language: the classic paper card or Explore's image-first wall. */
export type CardStyle = "classic" | "explore";
/** Shelf order. `variants` counts prompt variants and belongs to the prompt
 * shelf; `versions` counts a lora's distinct shelf variants and belongs to the
 * lora shelf — each menu only offers its own. `workflow` is a prompt-only view
 * that keeps cards carrying a ComfyUI graph (newest first). */
export type Sort =
  | "newest"
  | "oldest"
  | "rating"
  | "variants"
  | "versions"
  | "workflow";
/** Which shelf is on screen: the logo toggles these. */
export type Mode = "prompt" | "lora";

export interface ImageInfo {
  id: string;
  file: string;
  thumb: string;
  original: string | null;
  width: number;
  height: number;
  bytes: number;
}

export interface CardSummary {
  id: string;
  prompt: string;
  note: string | null;
  rating: number;
  created_at: string;
  updated_at: string;
  tags: string[];
  image_count: number;
  variant_count: number;
  cover: ImageInfo | null;
  group_id: string;
  /** Pinned cards always sort first, whatever the shelf order is. */
  pinned: boolean;
  /** Compact workflow presence behind the cover seal; absent for manual cards. */
  workflow?: CardWorkflow | null;
}

/** What the shelf needs to know about a card's ComfyUI graph — the full
 * summary stays in the detail panel. */
export interface CardWorkflow {
  node_count: number;
  /** The JSON is archived on disk (the stored path is re-checked). */
  saved: boolean;
}

export interface CardDetail {
  id: string;
  prompt: string;
  /** Additional prompt variants (retypes of the same prompt); `prompt` stays the main one. */
  variants: string[];
  negative_prompt: string;
  note: string | null;
  rating: number;
  pinned: boolean;
  created_at: string;
  updated_at: string;
  tags: string[];
  loras: LoraItem[];
  group_id: string;
  images: ImageInfo[];
  author: string | null;
  checkpoint: string | null;
  /** Base model family (SDXL, Flux, Krea 2…), separate from the checkpoint. */
  base_model: string;
  meta: MetaItem[];
  /** CivitAI page link behind the import origin ("" → manual card). */
  source_url: string;
  /** Compact ComfyUI graph summary from the import; the full graph stays on
   * CivitAI and is fetched only by the download action. */
  workflow: WorkflowInfo | null;
}

export interface MetaItem {
  k: string;
  v: string;
}

export interface WorkflowInfo {
  /** Engine label, currently always "ComfyUI". */
  engine: string;
  node_count: number;
  link_count: number;
  group_count: number;
  /** Node class → occurrences, biggest first (notes/reroutes filtered out). */
  node_types: WorkflowNode[];
  /** CivitAI image id behind the graph (download source). */
  image_id: string;
  /** File-name base for the downloaded JSON. */
  title: string;
  /** Absolute path of the last saved JSON, once downloaded. */
  saved_file: string | null;
}

export interface WorkflowNode {
  name: string;
  count: number;
}

export interface LoraItem {
  name: string;
  value: string;
  /** CivitAI model page captured on import; null for manual entries. */
  url?: string | null;
  /** CivitAI model type for non-lora resources ("upscaler",
   * "textualinversion", "workflows", …); absent for plain loras. */
  kind?: string;
}

/** Kinds that behave as loras (invocation tag, weight); anything else is an
 * "other resource" — upscalers, embeddings, workflows. */
export function isLoraKind(kind: string | undefined | null): boolean {
  return !kind || ["lora", "lycoris", "locon"].includes(kind.toLowerCase());
}

export interface GroupInfo {
  id: string;
  name: string;
  is_default: boolean;
  count: number;
  /** Key from `GROUP_COLORS`; empty until the group is customised. */
  color: string;
  /** Key from `GROUP_ICONS`; empty until the group is customised. */
  icon: string;
}

export interface ListFilter {
  q: string | null;
  tags: string[];
  match_all_tags: boolean;
  min_rating: number;
  sort: Sort;
  group_id: string | null;
  /** Base model names to narrow to; [] = all. */
  models: string[];
}

export interface NewCardInput {
  prompt: string;
  variants: string[];
  negative_prompt: string;
  note: string;
  rating: number;
  tags: string[];
  images: string[];
  loras: LoraItem[];
  group_id: string;
  author: string | null;
  checkpoint: string | null;
  base_model: string | null;
  meta: MetaItem[];
  /** Compact ComfyUI graph summary from the import (optional). */
  workflow?: WorkflowInfo | null;
  /** Origin fingerprint for an imported card (dup detection). */
  source_key?: string | null;
  /** Import flow: the user explicitly kept an image whose page had no prompt. */
  allow_empty_prompt?: boolean;
}

export interface UpdateCardInput {
  id: string;
  prompt: string;
  /** Sent wholesale — page edits (add/remove/rewrite) ship the full list. */
  variants: string[];
  negative_prompt: string;
  note: string;
  rating: number;
  tags: string[];
  loras: LoraItem[];
  author: string | null;
  checkpoint: string | null;
  base_model: string | null;
  meta: MetaItem[];
}

export interface TagCount {
  name: string;
  count: number;
}

export interface AppSettings {
  max_side: number;
  quality: number;
  format: "jpeg" | "webp";
  originals: boolean;
  thumbs: boolean;
  lang: Lang;
  theme: Theme;
  dark_variant: DarkVariant;
  /** Card language for both shelves: paper cards or the Explore wall. */
  card_style: CardStyle;
  /** Explore wall density: 0 = auto, 1..100 = compact-to-large stop. */
  card_size: number;
  /** Inertial wheel scrolling for the main feeds (off → native scroll). */
  smooth_scroll: boolean;
  /** Show unsaved drafts on the shelf behind a "Show drafts" filter button. */
  shelf_drafts: boolean;
  /** Whether a CivitAI key is stored — the key itself stays in the backend. */
  civitai_api_key_set: boolean;
  /** Preview images imported per lora model page (0 = all available). */
  lora_previews: number;
  /** Check GitHub releases for a new version at startup. */
  update_auto_check: boolean;
  /** Google language tag prompts are translated into ("" → not set up). */
  translate_lang: string;
  /** ComfyUI models folder downloads are installed into ("" = not picked). */
  comfyui_models_dir: string;
  /** Custom subfolder per base model dir (`loras` → `KREA2/styles`); "" or missing = root. */
  download_subfolders: Record<string, string>;
  /** Automatically add a downloaded lora to the LoraShelf. */
  auto_add_lora: boolean;
}

export interface SettingsPatch {
  max_side?: number;
  quality?: number;
  format?: "jpeg" | "webp";
  originals?: boolean;
  thumbs?: boolean;
  lang?: Lang;
  theme?: Theme;
  dark_variant?: DarkVariant;
  card_style?: CardStyle;
  card_size?: number;
  smooth_scroll?: boolean;
  shelf_drafts?: boolean;
  civitai_api_key?: string | null;
  lora_previews?: number;
  update_auto_check?: boolean;
  translate_lang?: string;
  comfyui_models_dir?: string;
  download_subfolders?: Record<string, string>;
  auto_add_lora?: boolean;
}

export interface LibraryPaths {
  data_dir: string;
  db_path: string;
}

/** Contents of a folder picked as the library location. */
export interface LibraryInspection {
  library: boolean;
  cards: number;
  loras: number;
}

export interface PasteImageResult {
  temp_path: string;
  preview: string;
  width: number;
  height: number;
}

/** Lossless PromptShelf card payload embedded in an exported PNG. */
export interface PromptCardFile {
  version: number;
  prompt: string;
  variants: string[];
  negative_prompt: string;
  note: string;
  rating: number;
  tags: string[];
  loras: LoraItem[];
  author: string | null;
  checkpoint: string | null;
  base_model: string;
  meta: MetaItem[];
  workflow: WorkflowInfo | null;
  source_key: string | null;
  exported_at: string;
}

/** Result of exporting one card as a portable PNG. */
export interface ExportCardResult {
  path: string;
  /** The card carries a ComfyUI workflow summary. */
  workflow_expected: boolean;
  /** The full graph made it into the PNG. */
  workflow_embedded: boolean;
  /** Why the graph is missing even though the card has a workflow. */
  workflow_error?: string | null;
}

/** Generation metadata found inside an image file (ComfyUI / A1111 / PromptShelf). */
export interface ImageMetadata {
  /** "ComfyUI", "A1111" or "PromptShelf". */
  engine: string;
  prompt: string;
  negative_prompt: string;
  checkpoint: string;
  base_model: string;
  loras: LoraItem[];
  meta: MetaItem[];
  /** Full card payload when the file was exported by PromptShelf. */
  promptshelf?: PromptCardFile | null;
  /** ComfyUI graph JSON embedded next to a PromptShelf payload. */
  workflow_graph?: string | null;
}

export interface CivitaiImport {
  /** Staged photo; null when the page has no prompt and the import is
   * waiting for the "save anyway" choice. */
  image: PasteImageResult | null;
  /** Remote photo URL — the preview shown while nothing is downloaded. */
  preview_url?: string | null;
  /** CivitAI published no generation data: there is no prompt to import. */
  no_prompt?: boolean;
  prompt: string;
  negative_prompt: string;
  author: string;
  checkpoint: string;
  /** Base model family reported by CivitAI for the checkpoint's version. */
  base_model: string;
  loras: LoraItem[];
  tags: string[];
  meta: MetaItem[];
  /** Compact ComfyUI graph summary when the page embeds a workflow. */
  workflow?: WorkflowInfo | null;
  /** Origin fingerprint from the pasted CivitAI link (dup detection). */
  source_key?: string | null;
}

// ---------------------------------------------------------------- lora shelf

export type LoraUsageTip = string;

export interface LoraSummary {
  id: string;
  name: string;
  base_model: string;
  /** ISO date from the CivitAI "Published" field. */
  published_at: string;
  /** CivitAI model type/category, e.g. "character" — the blue badge. */
  primary_tag: string | null;
  trigger_words: string[];
  rating: number;
  created_at: string;
  updated_at: string;
  /** CivitAI model page link behind the import origin ("" → manual lora). */
  source_url: string;
  cover: ImageInfo | null;
  group_id: string;
  tags: string[];
  /** Pinned loras always sort first, whatever the shelf order is. */
  pinned: boolean;
  /** Model file installed into the ComfyUI folder and still on disk. */
  downloaded: boolean;
}

/** Compact row from the LoraShelf lookup index: enough to match a CivitAI
 * card or prompt lora to the shelf and tell whether its file is on disk. */
export interface LoraShelfIndexEntry {
  name: string;
  /** `civitai:model:<modelId>[:<versionId>]`; empty for manual loras. */
  source_key: string;
  downloaded: boolean;
}

export interface LoraDetail {
  id: string;
  name: string;
  base_model: string;
  /** CivitAI version name of the imported file ("" when unknown). */
  version_name: string;
  published_at: string;
  usage_tips: LoraUsageTip[];
  trigger_words: string[];
  description: string;
  primary_tag: string | null;
  note: string | null;
  rating: number;
  pinned: boolean;
  created_at: string;
  updated_at: string;
  /** CivitAI model page link behind the import origin ("" → manual lora). */
  source_url: string;
  group_id: string;
  tags: string[];
  images: ImageInfo[];
  cover: ImageInfo | null;
  /** Model file installed into the ComfyUI folder and still on disk. */
  downloaded: boolean;
  /** Absolute path of the installed file backing `downloaded`. */
  downloaded_path: string | null;
  /** User-linked model file path for a lora downloaded outside the app ("" → none). */
  file_path: string;
}

export interface NewLoraInput {
  name: string;
  base_model?: string;
  version_name?: string;
  published_at?: string;
  usage_tips?: string[];
  trigger_words?: string[];
  description?: string;
  primary_tag?: string | null;
  note?: string;
  rating?: number;
  tags: string[];
  images?: string[];
  group_id?: string | null;
  /** Origin fingerprint for an imported lora (dup detection). */
  source_key?: string | null;
  /** Absolute path of an already-downloaded model file on disk. */
  file_path?: string;
}

// ---------------------------------------------------------------- folder scan

export type LoraScanPhase =
  | "enumerating"
  | "hashing"
  | "lookup"
  | "done"
  | "cancelled"
  | "error";

export interface LoraScanProgress {
  phase: LoraScanPhase | string;
  current: number;
  total: number;
  found: number;
  notFound: number;
  /** Relative path of the file currently being hashed or looked up. */
  currentFile: string;
}

export type LoraScanResultStatus =
  | "matched"
  | "not_lora"
  | "already"
  | "not_found"
  | "error";

export interface LoraScanResultItem {
  sha256: string;
  /** Absolute paths of every identical copy; shortest first. */
  paths: string[];
  /** Path relative to the scanned folder of the primary copy. */
  relativePath: string;
  size: number;
  status: LoraScanResultStatus;
  modelId: number | null;
  versionId: number | null;
  modelName: string;
  versionName: string;
  modelType: string;
  baseModel: string;
  trainedWords: string[];
  imageCount: number;
  sourceKey: string;
  error: string | null;
  previewUrl: string | null;
}

export interface LoraScanState {
  status: "idle" | "scanning" | "done" | "cancelled" | "error" | string;
  dir: string;
  progress: LoraScanProgress | null;
  results: LoraScanResultItem[];
  error: string | null;
}

export interface LoraScanImportItem {
  sha256: string;
  paths: string[];
  modelId: number;
  versionId: number;
  groupHint?: string | null;
}

export interface LoraScanImportOptions {
  groupBySubfolder: boolean;
  rootDir: string;
}

export type LoraScanImportItemStatus =
  | "pending"
  | "importing"
  | "imported"
  | "failed"
  | "skipped"
  | "cancelled";

export interface LoraScanImportItemState {
  sha256: string;
  status: LoraScanImportItemStatus | string;
  error: string | null;
}

export interface LoraScanImportState {
  status: "idle" | "running" | "done" | "cancelled" | "error" | string;
  current: number;
  total: number;
  done: number;
  failed: number;
  skipped: number;
  currentItem: string;
  items: LoraScanImportItemState[];
  error: string | null;
}

export interface UpdateLoraInput {
  id: string;
  name: string;
  base_model?: string;
  usage_tips?: string[];
  trigger_words?: string[];
  description?: string;
  primary_tag?: string | null;
  note?: string;
  rating?: number;
  tags: string[];
  /** Manual model file path ("" clears it). */
  file_path: string;
}

export interface CivitaiLoraImport {
  /** Staged preview images (first becomes the cover; may be empty). */
  images: PasteImageResult[];
  name: string;
  base_model: string;
  version_name: string;
  published_at: string;
  usage_tips: string[];
  trigger_words: string[];
  description: string;
  primary_tag: string | null;
  tags: string[];
  source_key?: string | null;
}

// ---------------------------------------------------------------- lora updates

export type LoraUpdatesStatus = "idle" | "checking" | "done" | "cancelled" | "error";
export type LoraUpdateScope = "" | "all" | "group" | "lora";
export type LoraUpdateResultStatus =
  | "ok"
  | "up_to_date"
  | "no_source"
  | "not_found"
  | "error";

/** A newer CivitAI version of a shelf lora (same base model). */
export interface LoraUpdateVersion {
  id: number;
  name: string;
  baseModel: string;
  publishedAt: string;
  url: string;
}

/** Latest update-check verdict for one shelf lora. */
export interface LoraUpdateResult {
  loraId: string;
  loraName: string;
  /** CivitAI model id; 0 when the lora has no usable origin key. */
  modelId: number;
  currentVersionId: number | null;
  currentVersionName: string;
  baseModel: string;
  groupId: string;
  /** Newer versions for the same base model, newest first. */
  versions: LoraUpdateVersion[];
  status: LoraUpdateResultStatus;
  error: string | null;
  checkedAt: string;
}

/** Snapshot streamed by the backend update manager on `lora-updates-state`. */
export interface LoraUpdateState {
  status: LoraUpdatesStatus;
  scope: LoraUpdateScope;
  groupId: string | null;
  loraId: string | null;
  current: number;
  total: number;
  updatesFound: number;
  upToDate: number;
  noSource: number;
  notFound: number;
  failed: number;
  currentLora: string;
  error: string | null;
  checkedAt: string | null;
  results: LoraUpdateResult[];
}

export interface LoraUpdatesCheckInput {
  groupId?: string | null;
  loraId?: string | null;
}

/** Existing card that matched a duplicate check for the dialog UI. */
export interface DuplicateHit {
  id: string;
  created_at: string;
  prompt: string;
  thumb: string | null;
}

export interface StagedImage {
  path: string;
  preview: string;
}

export interface ExistingImage {
  id: string;
  file: string;
  thumb: string;
  original: string | null;
  width: number;
  height: number;
  bytes: number;
}
