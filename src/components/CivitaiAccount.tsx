import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ExternalLink,
  Gift,
  Heart,
  ImagePlus,
  KeyRound,
  Loader2,
  RefreshCw,
  UserRound,
  X,
} from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { useI18n } from "../i18n";
import { api, assetUrl } from "../lib/api";
import {
  AUTO_REACT_EVENT,
  EMPTY_AUTO_REACT,
  accountApi,
  accountErrorKind,
  type AccountSnapshot,
  type AutoReactStatus,
  type BuzzBalance,
  type BuzzReaction,
} from "../lib/civitaiAccount";
import type { BrowseDomain } from "../lib/civitaiBrowse";
import { useToast } from "./Toasts";

const EASE = [0.32, 0.72, 0, 1] as const;

/** Same set the shelf accepts — a picture is a picture. */
const AVATAR_EXTS = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff"];

function initials(name: string): string {
  const clean = name.replace(/[^\p{L}\p{N}]/gu, "");
  return (clean.slice(0, 2) || "Ci").toUpperCase();
}

function numberText(n: number, lang: string): string {
  try {
    return new Intl.NumberFormat(lang === "ru" ? "ru-RU" : "en-US").format(n);
  } catch {
    return String(n);
  }
}

const POOLS: { key: keyof BuzzBalance; dot: string; label: "blue" | "green" | "yellow" }[] = [
  { key: "blue", dot: "#2997ff", label: "blue" },
  { key: "green", dot: "#34d399", label: "green" },
  { key: "yellow", dot: "#e8c05a", label: "yellow" },
];

/** The header control: avatar + nickname once a profile is known, a quiet
 *  outline glyph otherwise. The little dot is the "account is linked" cue. */
export function CivitaiAccountButton({
  snapshot,
  loading,
  onClick,
}: {
  snapshot: AccountSnapshot | null;
  loading: boolean;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const profile = snapshot?.profile;
  const title = snapshot?.has_token ? t("account.open") : t("account.connect");
  // A picture picked locally beats the CDN one: Civitai sometimes refuses the
  // request, and then the header would otherwise sit on a generic glyph.
  const local = snapshot?.local_avatar ?? "";
  const avatar = local ? assetUrl(local) : profile?.avatar_url ?? "";
  const name = profile?.username?.trim() ?? "";
  const dotClass =
    snapshot?.profile_error != null ? "bg-gold" : "bg-leaf-icon";

  useEffect(() => setFailed(false), [avatar]);

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={title}
      title={title}
      className={`press flex h-8 shrink-0 cursor-pointer items-center rounded-full border border-hairline bg-card/55 text-muted transition-colors hover:border-line-hover hover:text-ink ${
        name ? "gap-2 pr-3 pl-1" : "w-8 justify-center"
      }`}
    >
      <span
        className={`relative flex shrink-0 items-center justify-center ${
          name ? "h-6 w-6" : "h-8 w-8"
        }`}
      >
        <span className="flex h-full w-full items-center justify-center overflow-hidden rounded-full bg-parchment">
          {loading && !snapshot ? (
            <Loader2 size={14} className="spin" />
          ) : avatar && !failed ? (
            <img
              src={avatar}
              alt=""
              draggable={false}
              onError={() => setFailed(true)}
              className="h-full w-full object-cover"
            />
          ) : (
            <UserRound size={name ? 13 : 15} strokeWidth={2.1} />
          )}
        </span>
        {snapshot?.has_token && !loading && (
          <span
            className={`absolute right-0 bottom-0 h-2 w-2 rounded-full ring-2 ring-canvas ${dotClass}`}
            aria-hidden
          />
        )}
      </span>
      {name && (
        <span className="hidden max-w-[112px] truncate text-[12px] font-medium text-ink lg:inline">
          {name}
        </span>
      )}
    </button>
  );
}

/** Daily reward, Buzz pools and the connect prompt in one compact modal. */
export function CivitaiAccountDialog({
  open,
  snapshot,
  loading,
  domain,
  onClose,
  onRefresh,
  onOpenSettings,
  onLocalAvatar,
}: {
  open: boolean;
  snapshot: AccountSnapshot | null;
  loading: boolean;
  domain: BrowseDomain;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onOpenSettings: () => void;
  /** Lifts the new avatar path up so the header swaps without a refetch. */
  onLocalAvatar: (path: string) => void;
}) {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const reduce = useReducedMotion() ?? false;
  const [claiming, setClaiming] = useState(false);
  const [claimed, setClaimed] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [auto, setAuto] = useState<AutoReactStatus>(EMPTY_AUTO_REACT);
  const [autoStarting, setAutoStarting] = useState(false);
  const autoWasRunning = useRef(false);

  // The locally picked picture, if any, plus the upload's own state.
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const localAvatar = snapshot?.local_avatar ?? "";

  // A different picture means the earlier load failure no longer applies.
  useEffect(
    () => setAvatarFailed(false),
    [localAvatar, snapshot?.profile?.avatar_url],
  );

  useEffect(() => {
    if (!open) return;
    setClaimed(snapshot?.daily_claimed_today ?? false);
    setClaimError(null);
  }, [open, snapshot?.daily_claimed_today]);

  // Progress comes from the backend thread, so the dialog stays in sync even
  // when it is reopened mid-run or the app was restarted.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void accountApi
      .autoReactStatus()
      .then((status) => {
        if (alive) setAuto(status);
      })
      .catch(() => {});
    const unlisten = listen<AutoReactStatus>(AUTO_REACT_EVENT, (event) => {
      setAuto(event.payload);
    });
    return () => {
      alive = false;
      void unlisten.then((stop) => stop());
    };
  }, [open]);

  // Once a run finishes, pull a fresh snapshot so Buzz, today's earnings and
  // the disabled state all reflect what just happened.
  useEffect(() => {
    if (auto.running) {
      autoWasRunning.current = true;
      return;
    }
    if (!autoWasRunning.current) return;
    autoWasRunning.current = false;
    if (auto.reacted > 0) void onRefresh();
  }, [auto.running, auto.reacted, onRefresh]);

  const startAuto = useCallback(async () => {
    if (autoStarting || auto.running || auto.used_today) return;
    setAutoStarting(true);
    try {
      setAuto(await accountApi.autoReact(domain));
    } catch (e) {
      const kind = accountErrorKind(e);
      const text =
        kind === "autoUsed"
          ? t("account.auto.used")
          : kind === "autoBusy"
            ? t("account.auto.busy")
            : kind === "noToken"
              ? t("account.reaction.noToken")
              : kind === "auth"
                ? t("account.auth.body")
                : kind === "scope"
                  ? t("account.reaction.scope")
                  : kind === "rate"
                    ? t("account.reaction.rate")
                    : t("account.auto.error");
      toast(text, "error");
    } finally {
      setAutoStarting(false);
    }
  }, [autoStarting, auto.running, auto.used_today, domain, t, toast]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const claim = useCallback(async () => {
    if (claiming || claimed) return;
    setClaiming(true);
    setClaimError(null);
    try {
      const result = await accountApi.claimDailyBoost(domain);
      if (result.already_claimed) {
        setClaimed(true);
        toast(t("account.daily.already"), "info");
      } else {
        setClaimed(true);
        toast(
          result.buzz != null && result.buzz > 0
            ? t("account.daily.success", { n: result.buzz })
            : t("account.daily.successGeneric"),
        );
        await onRefresh();
      }
    } catch (e) {
      const kind = accountErrorKind(e);
      const text =
        kind === "scope"
          ? t("account.scope.body")
          : kind === "auth" || kind === "noToken"
            ? t("account.auth.body")
            : kind === "rate"
              ? t("account.rate")
              : t("account.daily.error");
      setClaimError(text);
      toast(text, "error");
    } finally {
      setClaiming(false);
    }
  }, [claiming, claimed, domain, onRefresh, t, toast]);

  // Civitai's CDN does not always hand out the avatar, so the picture can be
  // picked from disk instead: the backend squares it, stores it in the library
  // and remembers the path.
  const pickAvatar = useCallback(async () => {
    if (avatarBusy) return;
    let picked: string | string[] | null = null;
    try {
      picked = await openFileDialog({
        multiple: false,
        title: t("account.avatar.choose"),
        filters: [{ name: "Images", extensions: AVATAR_EXTS }],
      });
    } catch {
      return;
    }
    if (!picked || Array.isArray(picked)) return;
    setAvatarBusy(true);
    try {
      onLocalAvatar(await accountApi.setLocalAvatar(picked));
      toast(t("account.avatar.saved"));
    } catch {
      toast(t("account.avatar.error"), "error");
    } finally {
      setAvatarBusy(false);
    }
  }, [avatarBusy, onLocalAvatar, t, toast]);

  const resetAvatar = useCallback(async () => {
    if (avatarBusy) return;
    setAvatarBusy(true);
    try {
      await accountApi.clearLocalAvatar();
      onLocalAvatar("");
      toast(t("account.avatar.removed"), "info");
    } catch {
      toast(t("account.avatar.error"), "error");
    } finally {
      setAvatarBusy(false);
    }
  }, [avatarBusy, onLocalAvatar, t, toast]);

  const profile = snapshot?.profile;
  const avatarSrc = localAvatar ? assetUrl(localAvatar) : profile?.avatar_url ?? "";
  const balance = snapshot?.buzz;
  const hasToken = snapshot?.has_token ?? false;
  const buzzError = snapshot?.buzz_error ?? null;
  const buzzScopeBlocked = Boolean(buzzError?.includes("CIVITAI_SCOPE"));
  const profileError = snapshot?.profile_error ?? null;
  const profileAuthBlocked = Boolean(profileError?.includes("CIVITAI_AUTH"));
  // No key at all, or a key Civitai rejects — either way there is no account
  // to show, so the dialog drops to a quiet "unavailable" state.
  const keyBroken = !hasToken || profileAuthBlocked;
  const buzzToday = snapshot?.buzz_today;
  const autoProgress =
    auto.total > 0 ? Math.min(1, auto.done / auto.total) : 0;
  const autoErrorKind = auto.error ? accountErrorKind(auto.error) : null;
  const autoErrorText =
    autoErrorKind === null
      ? null
      : autoErrorKind === "noToken"
        ? t("account.reaction.noToken")
        : autoErrorKind === "auth"
          ? t("account.auth.body")
          : autoErrorKind === "scope"
            ? t("account.reaction.scope")
            : autoErrorKind === "rate"
              ? t("account.reaction.rate")
              : autoErrorKind === "autoBusy"
                ? t("account.auto.busy")
                : t("account.auto.error");

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-[140] flex items-center justify-center p-4">
          <motion.div
            className="absolute inset-0 bg-black/45 backdrop-blur-md"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: EASE }}
            onClick={onClose}
            aria-hidden
          />
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={t("account.open")}
            initial={reduce ? { opacity: 0 } : { opacity: 0, y: 16, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.985 }}
            transition={
              reduce
                ? { duration: 0.16, ease: EASE }
                : { type: "spring", stiffness: 340, damping: 30, mass: 0.9 }
            }
            className="relative max-h-[calc(100vh-2rem)] w-full max-w-[376px] overflow-x-hidden overflow-y-auto rounded-[26px] border border-hairline bg-card text-ink"
          >
            <button
              type="button"
              onClick={onClose}
              aria-label={t("account.close")}
              className="press absolute top-3 right-3 z-10 flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-hairline bg-card/80 text-muted transition-colors hover:border-line-hover hover:text-ink"
            >
              <X size={14} />
            </button>

            {loading && !snapshot ? (
              <div className="flex min-h-[220px] flex-col items-center justify-center gap-3 px-6 py-10 text-faint">
                <Loader2 size={20} className="spin" />
                <span className="text-[12px]">{t("account.loading")}</span>
              </div>
            ) : keyBroken ? (
              <div className="px-6 pt-8 pb-6">
                <div className="flex flex-col items-center text-center">
                  <span className="flex h-14 w-14 items-center justify-center rounded-full bg-action/10 text-action">
                    <KeyRound size={24} strokeWidth={1.9} />
                  </span>
                  <p className="mt-4 text-[17px] font-semibold tracking-[-0.02em] text-ink">
                    {t("account.locked.title")}
                  </p>
                  <p className="mt-1.5 max-w-[280px] text-[12.5px] leading-relaxed text-muted">
                    {hasToken ? t("account.auth.body") : t("account.locked.body")}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenSettings();
                  }}
                  className="mt-5 flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-action text-[13px] font-medium text-white transition-[background-color,transform] duration-200 hover:bg-action/90 active:scale-[0.98]"
                >
                  <ExternalLink size={14} />
                  {hasToken ? t("account.manage") : t("account.noToken.cta")}
                </button>
                <p className="mt-2.5 text-center text-[10.5px] text-faint">
                  {t("settings.civitaiKey.hint")}
                </p>
              </div>
            ) : (
              <>
                <div className="px-6 pt-7 pb-5">
                  <div className="flex flex-col items-center text-center">
                    <div className="relative">
                      <span className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-full border border-hairline bg-parchment text-[17px] font-semibold text-action">
                        {avatarSrc && !avatarFailed ? (
                          <img
                            src={avatarSrc}
                            alt={t("account.avatar", {
                              name: profile?.username || "Civitai",
                            })}
                            draggable={false}
                            onError={() => setAvatarFailed(true)}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          initials(profile?.username ?? "Civitai")
                        )}
                      </span>
                      {/* The badge is the only affordance until a picture is
                          chosen — after that the row below carries both
                          actions, so the photo stays unobstructed. */}
                      <AnimatePresence initial={false}>
                        {!localAvatar && (
                          <motion.button
                            key="avatar-badge"
                            type="button"
                            onClick={() => void pickAvatar()}
                            disabled={avatarBusy}
                            aria-label={t("account.avatar.change")}
                            title={t("account.avatar.change")}
                            initial={reduce ? false : { opacity: 0, scale: 0.6 }}
                            animate={{ opacity: 1, scale: 1 }}
                            exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                            transition={
                              reduce
                                ? { duration: 0.12 }
                                : { type: "spring", stiffness: 520, damping: 34 }
                            }
                            className="press absolute -right-0.5 -bottom-0.5 flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border border-hairline bg-card text-action ring-2 ring-card transition-colors hover:border-line-hover hover:bg-parchment disabled:cursor-default"
                          >
                            {avatarBusy ? (
                              <Loader2 size={12} className="spin" />
                            ) : (
                              <ImagePlus size={12} strokeWidth={2.2} />
                            )}
                          </motion.button>
                        )}
                      </AnimatePresence>
                    </div>
                    <p className="mt-3 max-w-full truncate text-[17px] font-semibold tracking-[-0.02em] text-ink">
                      {profile?.username ?? t("account.connected")}
                    </p>
                    <p className="mt-0.5 text-[11.5px] text-faint">
                      {t("account.connected")}
                    </p>
                    <div className="mt-2.5 flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => void pickAvatar()}
                        disabled={avatarBusy}
                        className="cursor-pointer text-[11.5px] font-medium text-action transition-opacity hover:opacity-75 disabled:cursor-default disabled:opacity-50"
                      >
                        {localAvatar
                          ? t("account.avatar.replace")
                          : t("account.avatar.add")}
                      </button>
                      <AnimatePresence initial={false}>
                        {localAvatar && (
                          <motion.button
                            key="avatar-reset"
                            type="button"
                            onClick={() => void resetAvatar()}
                            disabled={avatarBusy}
                            initial={reduce ? false : { opacity: 0, x: -5 }}
                            animate={{ opacity: 1, x: 0 }}
                            exit={reduce ? { opacity: 0 } : { opacity: 0, x: -5 }}
                            transition={{ duration: reduce ? 0 : 0.18, ease: EASE }}
                            className="cursor-pointer text-[11.5px] text-faint transition-colors hover:text-ink disabled:cursor-default disabled:opacity-50"
                          >
                            {t("account.avatar.reset")}
                          </motion.button>
                        )}
                      </AnimatePresence>
                    </div>
                  </div>
                </div>

                <div className="border-t border-line-soft px-6 py-5">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
                      {t("account.buzz.title")}
                    </h3>
                    <button
                      type="button"
                      onClick={() => void onRefresh()}
                      aria-label={t("account.buzz.refresh")}
                      title={t("account.buzz.refresh")}
                      className="press flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-faint transition-colors hover:bg-parchment hover:text-ink"
                    >
                      <RefreshCw size={13} />
                    </button>
                  </div>

                  {buzzScopeBlocked ? (
                    <div className="mt-3 rounded-[14px] border border-hairline bg-parchment/60 p-3.5">
                      <p className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
                        <AlertCircle size={13} className="text-gold" />
                        {t("account.scope.title")}
                      </p>
                      <p className="mt-1 text-[11.5px] leading-relaxed text-muted">
                        {t("account.scope.body")}
                      </p>
                    </div>
                  ) : (
                    <div className="mt-3 grid grid-cols-3 gap-2">
                      {POOLS.map((pool) => {
                        const today = buzzToday?.[pool.key] ?? 0;
                        return (
                          <div
                            key={pool.key}
                            title={t("account.buzz.todayTitle", {
                              pool: t(`account.buzz.${pool.label}`),
                              n: numberText(today, lang),
                            })}
                            className="group rounded-[14px] border border-line-soft bg-parchment/55 px-2.5 py-2.5 transition-colors hover:border-line-hover"
                          >
                            <span className="flex items-center gap-1.5 text-[10px] font-semibold tracking-[0.04em] text-faint uppercase">
                              <span
                                className="h-1.5 w-1.5 rounded-full"
                                style={{ backgroundColor: pool.dot }}
                                aria-hidden
                              />
                              {t(`account.buzz.${pool.label}`)}
                            </span>
                            <span className="mt-1.5 flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
                              <span className="shrink-0 text-[16px] font-semibold whitespace-nowrap tabular-nums tracking-[-0.02em] text-ink">
                                {numberText(balance?.[pool.key] ?? 0, lang)}
                              </span>
                              {today > 0 && (
                                <span className="shrink-0 text-[10.5px] font-medium whitespace-nowrap tabular-nums text-leaf-icon opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-within:opacity-100">
                                  (+{numberText(today, lang)})
                                </span>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {buzzError && !buzzScopeBlocked && (
                    <p className="mt-2 flex items-start gap-1.5 text-[11px] leading-relaxed text-muted">
                      <AlertCircle size={12} className="mt-0.5 shrink-0 text-gold" />
                      {t("account.buzz.error")}
                    </p>
                  )}

                  {profileError != null && (
                    <p className="mt-3 flex items-start gap-1.5 text-[11px] leading-relaxed text-muted">
                      <AlertCircle size={12} className="mt-0.5 shrink-0 text-gold" />
                      {profileAuthBlocked
                        ? t("account.auth.body")
                        : profileError.includes("CIVITAI_SCOPE")
                          ? t("account.scope.body")
                          : t("account.profile.error")}
                    </p>
                  )}
                </div>

                <div className="border-t border-line-soft px-6 py-4">
                  <button
                    type="button"
                    onClick={() => void claim()}
                    disabled={claiming || claimed || buzzScopeBlocked}
                    className="flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-action text-[13px] font-medium text-white transition-[background-color,transform] duration-200 hover:bg-action/90 active:scale-[0.98] disabled:cursor-default disabled:opacity-55"
                  >
                    {claiming ? (
                      <Loader2 size={15} className="spin" />
                    ) : claimed ? (
                      <CheckCircle2 size={15} strokeWidth={2.6} />
                    ) : (
                      <Gift size={15} />
                    )}
                    {claimed ? t("account.daily.claimed") : t("account.daily.claim")}
                  </button>
                  <p className="mt-2 text-center text-[10.5px] text-faint">
                    {t("account.daily.hint")}
                  </p>
                  {claimError && (
                    <p className="mt-2 text-center text-[11px] leading-relaxed text-destructive">
                      {claimError}
                    </p>
                  )}
                </div>

                <div className="border-t border-line-soft px-6 py-5">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
                      <Heart size={13} className="text-action" />
                      {t("account.auto.title")}
                    </h3>
                    <span className="text-[10px] font-medium tracking-[0.04em] text-faint uppercase">
                      {t("account.auto.limit")}
                    </span>
                  </div>

                  {auto.total > 0 && (
                    <div className="mt-3">
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-line-soft">
                        <motion.div
                          className="h-full rounded-full bg-action"
                          initial={false}
                          animate={{ width: `${Math.round(autoProgress * 100)}%` }}
                          transition={{ duration: reduce ? 0 : 0.35, ease: EASE }}
                        />
                      </div>
                      <p className="mt-1.5 flex items-center justify-between gap-2 text-[11px] tabular-nums text-muted">
                        <span>
                          {t("account.auto.progress", {
                            done: auto.done,
                            total: auto.total,
                          })}
                        </span>
                        {auto.failed > 0 && (
                          <span className="text-faint">
                            {t("account.auto.failed", { n: auto.failed })}
                          </span>
                        )}
                      </p>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => void startAuto()}
                    disabled={
                      autoStarting || auto.running || auto.used_today || buzzScopeBlocked
                    }
                    className="mt-3 flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-full border border-hairline bg-card text-[13px] font-medium text-ink transition-[background-color,transform,border-color] duration-200 hover:border-line-hover hover:bg-parchment/70 active:scale-[0.98] disabled:cursor-default disabled:opacity-55"
                  >
                    {autoStarting || auto.running ? (
                      <Loader2 size={15} className="spin" />
                    ) : auto.used_today ? (
                      <CheckCircle2 size={15} strokeWidth={2.6} />
                    ) : (
                      <Heart size={15} />
                    )}
                    {auto.running || autoStarting
                      ? t("account.auto.working")
                      : auto.used_today
                        ? t("account.auto.usedLabel")
                        : t("account.auto.start")}
                  </button>
                  <p className="mt-2 text-center text-[10.5px] leading-relaxed text-faint">
                    {auto.used_today && !auto.running
                      ? t("account.auto.again")
                      : t("account.auto.hint")}
                  </p>
                  {autoErrorText && (
                    <p className="mt-2 text-center text-[11px] leading-relaxed text-destructive">
                      {autoErrorText}
                    </p>
                  )}
                </div>

                <div className="flex items-center justify-between gap-3 border-t border-line-soft px-6 py-3">
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenSettings();
                    }}
                    className="cursor-pointer text-[11.5px] font-medium text-action transition-opacity hover:opacity-75"
                  >
                    {t("account.manage")}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void api.openUrl("https://civitai.com/user/account")
                    }
                    className="flex cursor-pointer items-center gap-1 text-[11.5px] text-faint transition-colors hover:text-ink"
                  >
                    {t("account.profile")}
                    <ExternalLink size={11} />
                  </button>
                </div>
              </>
            )}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}

export const REACTIONS: { value: BuzzReaction; icon: "like" | "heart" | "laugh" | "cry" }[] = [
  { value: "Like", icon: "like" },
  { value: "Heart", icon: "heart" },
  { value: "Laugh", icon: "laugh" },
  { value: "Cry", icon: "cry" },
];
