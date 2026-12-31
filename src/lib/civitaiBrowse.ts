import { invoke } from "@tauri-apps/api/core";
import type { DictKey } from "../i18n";

/** Which Civitai host the Explore view reads from: the SFW-oriented .com or
 *  the full-catalogue .red mirror. The Rust client adds the browser headers
 *  the .red bot gate expects, so the webview never talks to Civitai directly. */
export type BrowseDomain = "com" | "red";

export interface BrowseStats {
  likes: number;
  hearts: number;
  laughs: number;
  cries: number;
  comments: number;
  downloads: number;
  /** Buzz tipped to the uploader (0 when the row doesn't report it). */
  buzz: number;
}

export interface BrowseImage {
  id: number;
  url: string;
  display_url: string;
  full_url: string;
  /** "image" | "video" | "audio" */
  media_type: string;
  /** Poster frame for videos; empty for stills. */
  thumbnail_url: string;
  width: number;
  height: number;
  /** "None" | "Soft" | "Mature" | "X" */
  nsfw: string;
  /** Numeric bit level (1 PG, 2 PG-13, 4 R, 8 X). */
  nsfw_level: number;
  username: string;
  created_at: string;
  base_model: string;
  stats: BrowseStats;
  post_id: number | null;
  /** Short prompt head for the hover reveal; "" when the page has none. */
  prompt: string;
  /** The image carries a ComfyUI graph the detail card can copy. */
  has_workflow: boolean;
  /** Node count of that graph; 0 when `has_workflow` is false. */
  workflow_node_count: number;
}

export interface BrowseImagePage {
  items: BrowseImage[];
  next_cursor: string | null;
}

export interface BrowseResource {
  kind: string;
  /** Model title ("Krea 2 NSFW V5"); the version title when the model is unknown. */
  name: string;
  /** Version title ("v3"); empty when unknown or already shown as `name`. */
  version_name: string;
  model_id: number | null;
  weight: number | null;
  model_version_id: number | null;
}

export interface BrowseImageDetail {
  image: BrowseImage;
  prompt: string;
  negative_prompt: string;
  resources: BrowseResource[];
  tags: string[];
  params: { k: string; v: string }[];
  /** ComfyUI graph embedded in the page, when the author published one. */
  workflow: BrowseWorkflow | null;
  page_url: string;
  post_url: string | null;
}

export interface BrowseWorkflowNode {
  name: string;
  count: number;
}

export interface BrowseWorkflow {
  /** "ComfyUI" */
  engine: string;
  node_count: number;
  link_count: number;
  group_count: number;
  /** Node class → occurrences, biggest first. */
  node_types: BrowseWorkflowNode[];
  /** Pretty-printed graph JSON, ready for the clipboard. */
  json: string;
}

export interface BrowseModel {
  id: number;
  name: string;
  kind: string;
  /** Model has active Buzz-paid download access. */
  paid: boolean;
  base_models: string[];
  username: string;
  created_at: string;
  stats: BrowseStats;
  tags: string[];
  nsfw: boolean;
  supports_generation: boolean;
  cover_url: string;
  cover_display_url: string;
  cover_width: number;
  cover_height: number;
  version_id: number | null;
  version_name: string;
  version_count: number;
  description: string;
  page_url: string;
}

export interface BrowseModelPage {
  items: BrowseModel[];
  next_cursor: string | null;
}

export interface BrowseUserStats {
  followers: number;
  likes: number;
  downloads: number;
  reactions: number;
  uploads: number;
}

export interface BrowseUserBadge {
  name: string;
  description: string;
  image_url: string;
  /** The badge currently shown beside the username. */
  equipped: boolean;
}

export interface BrowseUserProfile {
  id: number;
  username: string;
  avatar_url: string;
  created_at: string;
  bio: string;
  stats: BrowseUserStats;
  badges: BrowseUserBadge[];
  page_url: string;
}

/** Creator-charged download access for a version, priced in Buzz. Present
 *  only when the creator sells the model; `list_price` is the struck-through
 *  pre-sale price while a discount runs. */
export interface BrowsePaidAccess {
  price: number;
  list_price: number | null;
  /** Sale discount percentage (40 → −40%), percent-based sales only. */
  discount_percent: number | null;
  /** RFC3339 end of the running sale; empty when open-ended or no sale. */
  sale_ends_at: string;
  /** RFC3339 end of the access window; empty for permanent access. */
  ends_at: string;
}

/** One downloadable file of a version. A version can ship several
 *  variants (precision, quantization) sharing its version id. */
export interface BrowseModelFile {
  id: number;
  name: string;
  /** Size in KiB (null when Civitai omits it). */
  size_kb: number | null;
  /** File container format ("SafeTensor", "GGUF", …). */
  format: string;
  /** Civitai file type ("Model", "VAE", "Training Data", …). */
  file_type: string;
  /** The version's default download. */
  primary: boolean;
  /** Direct download link for this file. */
  download_url: string;
}

export interface BrowseModelVersion {
  id: number;
  name: string;
  base_model: string;
  published_at: string;
  downloads: number;
  likes: number;
  /** Primary file size in KiB (null when the version has no files). */
  size_kb: number | null;
  /** Primary file container format ("SafeTensor", "GGUF", …). */
  format: string;
  /** Civitai file id of the primary download (null when none). */
  file_id: number | null;
  /** Original file name of the primary download. */
  file_name: string;
  /** Direct download link for the primary file. */
  download_url: string;
  /** All downloadable files of this version, primary file first. */
  files: BrowseModelFile[];
  /** Version changelog/notes (plain text, capped). */
  description: string;
  /** Buzz price for paid models; null when download access is free. */
  paid_access: BrowsePaidAccess | null;
  /** Training steps / epochs shown on the CivitAI model page. */
  training_steps: number | null;
  training_epochs: number | null;
  /** Usage tips derived from the version's settings (e.g. Strength: 1.5). */
  usage_tips: { k: string; v: string }[];
  images: BrowseImage[];
}

export interface BrowseModelDetail {
  model: BrowseModel;
  description: string;
  versions: BrowseModelVersion[];
  gallery: BrowseImage[];
}

/** Image feed controls: shared by Explore's filter sheet and the model
 *  gallery so both read the same sort and period vocabulary. */
export const IMAGE_SORTS = [
  "Most Reactions",
  "Most Comments",
  "Most Collected",
  "Newest",
  "Oldest",
  "Random",
];
export const PERIODS = ["AllTime", "Year", "Month", "Week", "Day"];

export const IMAGE_SORT_KEYS: Record<string, DictKey> = {
  "Most Reactions": "browse.sort.mostReactions",
  "Most Comments": "browse.sort.mostComments",
  "Most Collected": "browse.sort.mostCollected",
  Newest: "browse.sort.newest",
  Oldest: "browse.sort.oldest",
  Random: "browse.sort.random",
};
export const PERIOD_KEYS: Record<string, DictKey> = {
  AllTime: "browse.period.allTime",
  Year: "browse.period.year",
  Month: "browse.period.month",
  Week: "browse.period.week",
  Day: "browse.period.day",
};

/** UUID segment of a Civitai asset URL: the model API lists a version's
 *  previews without ids, while the image feed carries them with stats. */
export function imageAssetKey(url: string): string {
  const match =
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(url);
  return match ? match[0].toLowerCase() : url;
}

export interface BrowseEnums {
  model_types: string[];
  base_models: string[];
  image_sorts: string[];
  model_sorts: string[];
  periods: string[];
  checkpoint_types: string[];
  nsfw_levels: string[];
}

export interface BrowseImageQuery {
  cursor?: string | null;
  limit?: number;
  sort?: string | null;
  period?: string | null;
  nsfw?: string | null;
  base_model?: string | null;
  tag?: string | null;
  media_type?: string | null;
  username?: string | null;
  /** Restrict the feed to the previews of one model version. */
  model_version_id?: number | null;
  /** Free-text search for images (`/images?query=…` via semantic search) or
   *  models, combined with every active filter. */
  query?: string | null;
  /** "Metadata only" modifier: enforced locally in Rust, because the public
   *  API has no server-side equivalent (its `withMeta` only embeds meta). */
  meta_only?: boolean | null;
  /** "Hide already saved" modifier: Rust drops images whose CivitAI origin
   *  already exists on the local prompt shelf and refills across feed pages. */
  hide_saved?: boolean | null;
  domain?: BrowseDomain;
}

export interface BrowseModelQuery {
  cursor?: string | null;
  limit?: number;
  sort?: string | null;
  period?: string | null;
  nsfw?: string | null;
  base_model?: string | null;
  model_type?: string | null;
  query?: string | null;
  tag?: string | null;
  checkpoint_type?: string | null;
  supports_generation?: boolean | null;
  from_platform?: boolean | null;
  early_access?: boolean | null;
  domain?: BrowseDomain;
}

export const browseApi = {
  images: (query: BrowseImageQuery) =>
    invoke<BrowseImagePage>("civitai_browse_images", { query }),
  image: (id: number, domain: BrowseDomain) =>
    invoke<BrowseImageDetail>("civitai_browse_image", { id, domain }),
  models: (query: BrowseModelQuery) =>
    invoke<BrowseModelPage>("civitai_browse_models", { query }),
  model: (id: number, domain: BrowseDomain) =>
    invoke<BrowseModelDetail>("civitai_browse_model", { id, domain }),
  user: (username: string, domain: BrowseDomain) =>
    invoke<BrowseUserProfile>("civitai_browse_user", { username, domain }),
  enums: (domain: BrowseDomain) =>
    invoke<BrowseEnums>("civitai_browse_enums", { domain }),
  tags: (query: string, domain: BrowseDomain) =>
    invoke<string[]>("civitai_browse_tags", {
      query: query.trim() || null,
      domain,
    }),
  imageTags: (query: string, domain: BrowseDomain) =>
    invoke<string[]>("civitai_browse_image_tags", {
      query: query.trim() || null,
      domain,
    }),
};

/** What an "Add to shelf" click resolved to, mirrored by the import flow. */
export type BrowseImportOutcome =
  | "added"
  | "duplicate"
  | "noprompt"
  | "error";

/** Human label for a generation resource kind ("lora" → "LoRA"). */
export function resourceKindLabel(kind: string): string {
  const k = kind.toLowerCase();
  if (k === "lora" || k === "locon" || k === "dora") return "LoRA";
  if (k === "checkpoint") return "Checkpoint";
  if (k === "embed" || k === "textualinversion") return "Embedding";
  if (k === "vae") return "VAE";
  if (k === "upscaler") return "Upscaler";
  if (k === "controlnet") return "ControlNet";
  return kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : "Resource";
}

/** Public model page for a resource; null when the metadata kept no model id
 *  (legacy rows), so the card can render a quiet non-clickable row. */
export function resourcePageUrl(
  r: Pick<BrowseResource, "model_id" | "model_version_id">,
  domain: BrowseDomain,
): string | null {
  if (r.model_id == null) return null;
  const version =
    r.model_version_id != null ? `?modelVersionId=${r.model_version_id}` : "";
  return `https://civitai.${domain}/models/${r.model_id}${version}`;
}

/** Compact weight badge ("1", "0.65"); checkpoints carry no weight badge on
 *  Civitai, so they stay quiet here too. */
export function resourceWeightLabel(
  r: Pick<BrowseResource, "kind" | "weight">,
): string | null {
  if (r.weight == null || !Number.isFinite(r.weight)) return null;
  if (r.kind.toLowerCase() === "checkpoint") return null;
  return String(Number(r.weight.toFixed(3)));
}

/** Compact count for hover chips: 17 209 → 17.2K, 1 234 567 → 1.2M. */
export function compactCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}K`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Reads a CivitAI model page URL (`/models/<id>?modelVersionId=<v>`) into
 *  the ids Explore's model card needs. Returns null for any other link. */
export function parseCivitaiModelUrl(
  url: string,
): { modelId: number; versionId: number | null } | null {
  const match =
    /^https?:\/\/(?:www\.)?civitai\.(?:com|red)\/models\/(\d+)(?:[/?#]|$)/i.exec(
      url.trim(),
    );
  if (!match) return null;
  const modelId = Number(match[1]);
  if (!Number.isSafeInteger(modelId)) return null;
  const versionMatch = /[?&]modelVersionId=(\d+)(?:&|$)/i.exec(url);
  const versionId = versionMatch ? Number(versionMatch[1]) : null;
  return {
    modelId,
    versionId:
      versionId !== null && Number.isSafeInteger(versionId) ? versionId : null,
  };
}

/** Reads a CivitAI image page URL (`/images/<id>`) — the link a prompt card
 *  keeps as its origin — into the image id Explore's image detail needs.
 *  Returns null for any other link. */
export function parseCivitaiImageUrl(url: string): { imageId: number } | null {
  const match =
    /^https?:\/\/(?:www\.)?civitai\.(?:com|red)\/images\/(\d+)(?:[/?#]|$)/i.exec(
      url.trim(),
    );
  if (!match) return null;
  const imageId = Number(match[1]);
  return Number.isSafeInteger(imageId) ? { imageId } : null;
}
