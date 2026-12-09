import { invoke } from "@tauri-apps/api/core";
import type { BrowseDomain } from "./civitaiBrowse";

/** The four reactions Civitai accepts (and pays Buzz for). */
export type BuzzReaction = "Like" | "Heart" | "Laugh" | "Cry";
export type ReactionEntity = "image" | "post";

export interface BuzzBalance {
  blue: number;
  green: number;
  yellow: number;
}

export interface CivitaiProfile {
  id: number;
  username: string;
  /** Absolute CDN URL; empty when the account has no avatar. */
  avatar_url: string;
}

export interface AccountSnapshot {
  has_token: boolean;
  profile: CivitaiProfile | null;
  buzz: BuzzBalance | null;
  profile_error: string | null;
  buzz_error: string | null;
  /** True when the daily boost was already collected today (UTC). */
  daily_claimed_today: boolean;
  /** Buzz added today (UTC) per pool. */
  buzz_today: BuzzBalance;
  /** Library-relative path of a locally uploaded avatar ("" when unset). */
  local_avatar: string;
}

/** Live state of the daily auto-reaction run. */
export interface AutoReactStatus {
  running: boolean;
  done: number;
  total: number;
  reacted: number;
  failed: number;
  error: string | null;
  used_today: boolean;
}

export const EMPTY_AUTO_REACT: AutoReactStatus = {
  running: false,
  done: 0,
  total: 0,
  reacted: 0,
  failed: 0,
  error: null,
  used_today: false,
};

/** Backend event carrying the progress of the auto-reaction run. */
export const AUTO_REACT_EVENT = "civitai-auto-react";

export interface ReactionResult {
  active: boolean | null;
  buzz: number | null;
}

export interface ClaimResult {
  buzz: number | null;
  balance: BuzzBalance | null;
  already_claimed: boolean;
}

export const accountApi = {
  snapshot: (domain: BrowseDomain) =>
    invoke<AccountSnapshot>("civitai_account", { domain }),
  /** Copies a picked picture into the library and returns its new path. */
  setLocalAvatar: (path: string) =>
    invoke<string>("civitai_set_local_avatar", { path }),
  clearLocalAvatar: () => invoke<void>("civitai_clear_local_avatar"),
  claimDailyBoost: (domain: BrowseDomain) =>
    invoke<ClaimResult>("civitai_claim_daily_boost", { domain }),
  autoReact: (domain: BrowseDomain) =>
    invoke<AutoReactStatus>("civitai_auto_react", { domain }),
  autoReactStatus: () =>
    invoke<AutoReactStatus>("civitai_auto_react_status"),
  toggleReaction: (
    domain: BrowseDomain,
    entityId: number,
    entityType: ReactionEntity,
    reaction: BuzzReaction,
  ) =>
    invoke<ReactionResult>("civitai_toggle_reaction", {
      entityId,
      entityType,
      reaction,
      domain,
    }),
};

export type AccountErrorKind =
  | "noToken"
  | "auth"
  | "scope"
  | "rate"
  | "already"
  | "autoUsed"
  | "autoBusy"
  | "generic";

/** The Rust commands prefix errors with a stable code, so the UI can pick the
 *  right sentence without parsing server prose. */
export function accountErrorKind(error: unknown): AccountErrorKind {
  const s = String(error);
  if (s.includes("CIVITAI_NO_TOKEN")) return "noToken";
  if (s.includes("CIVITAI_AUTH")) return "auth";
  if (s.includes("CIVITAI_SCOPE")) return "scope";
  if (s.includes("CIVITAI_RATE_LIMIT")) return "rate";
  if (s.includes("CIVITAI_ALREADY_CLAIMED")) return "already";
  if (s.includes("CIVITAI_AUTO_USED")) return "autoUsed";
  if (s.includes("CIVITAI_AUTO_BUSY")) return "autoBusy";
  return "generic";
}
