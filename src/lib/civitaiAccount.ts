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
}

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
  claimDailyBoost: (domain: BrowseDomain) =>
    invoke<ClaimResult>("civitai_claim_daily_boost", { domain }),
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
  return "generic";
}
