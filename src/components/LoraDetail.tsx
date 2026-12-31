import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  AlertCircle,
  ArrowUp,
  ArrowUpCircle,
  Calendar,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Cpu,
  ExternalLink,
  FolderOpen,
  Gauge,
  GitBranch,
  ImageOff,
  Info,
  Layers,
  Lightbulb,
  Loader2,
  Maximize2,
  Palette,
  Pencil,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  SquareArrowOutUpRight,
  Star,
  X,
  Zap
} from "lucide-react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { useI18n } from "../i18n";
import { api, assetUrl } from "../lib/api";
import type { FamilyOffer } from "../lib/loraFamilies";
import { checkLoraUpdates, useLoraUpdate, useLoraUpdateState } from "../lib/loraUpdates";
import { modKey } from "../lib/platform";
import type { ImageInfo, LoraDetail as LoraDetailData, TagCount } from "../lib/types";
import { useImagePaste } from "../lib/useImagePaste";
import { RichText } from "./RichText";
import { Stars } from "./Stars";
import { TagInput } from "./TagInput";
import { useToast } from "./Toasts";
import { CivitaiLinkButton } from "./CivitaiLinkButton";
import { ConfirmDeleteButton } from "./ConfirmDeleteButton";
import { DetailPinControl } from "./DetailPinControl";
import { IMAGE_EXTS } from "./Editor";
import { LoraFileBadge } from "./LoraFileBadge";

interface LoraDetailProps {
  lora: LoraDetailData;
  /** Mirrors the pinned state of the tile this panel was opened from. */
  pinned: boolean;
  onTogglePin: (id: string, pinned: boolean) => void;
  /** Tags already used across the lora shelf, for the edit mode's tag hints. */
  suggestions: TagCount[];
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onChanged: (lora: LoraDetailData) => void;
  onDeleted: () => void;
  /** Opens a CivitAI model page in the in-app model card stacked over the shelf. */
  onOpenModelInApp: (url: string) => void;
  /** A tag chip was clicked: close the page and search the shelf by it. */
  onSelectTag?: (tag: string) => void;
  /** A declined family this lora still belongs to — grouping stays reachable
   *  from the page itself even though the header offer was dismissed. */
  groupOffer?: FamilyOffer | null;
  onGroupFamily?: (id: string) => void;
  /** Opens this lora in its own window; omitted when already detached. */
  onOpenInWindow?: () => void;
  /** Fills the window edge-to-edge instead of floating over the shelf. */
  detached?: boolean;
}

/** "Strength: 1.5" → label + value; free-form tips stay prose. */
function parseUsageTip(raw: string, index: number): { key: string; label: string | null; value: string } {
  const tip = raw.trim();
  if (!/^(https?|ftp|mailto):/i.test(tip)) {
    const match = tip.match(/^([^:\n]{1,32}):\s*(.+)$/);
    if (match) {
      const label = match[1].trim();
      const value = match[2].trim();
      if (label && value) return { key: `${index}:${label}`, label, value };
    }
  }
  return { key: `${index}:${tip}`, label: null, value: tip };
}

/** Small glyph tile for a usage tip row: settings get their own icon,
 *  prose gets a quiet bulb. */
function UsageTipGlyph({ label, className = "" }: { label: string | null; className?: string }) {
  const key = label?.toLowerCase() ?? "";
  let Icon = label ? SlidersHorizontal : Lightbulb;
  if (key === "strength") Icon = Gauge;
  else if (key === "strength range" || key === "min strength" || key === "max strength") Icon = SlidersHorizontal;
  else if (key === "clip skip") Icon = Layers;
  else if (key === "vae") Icon = Palette;
  else if (key.startsWith("velocity")) Icon = Zap;
  else if (key === "perception" || key === "precision" || key === "character") Icon = Sparkles;
  const accent = key === "strength";
  return (
    <span
      aria-hidden
      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] border ${
        accent ? "border-action/20 bg-action/[0.08] text-action" : "border-hairline bg-card text-muted"
      } ${className}`}
    >
      <Icon size={13.5} strokeWidth={1.9} />
    </span>
  );
}

function UpdateStatusRow({
  icon,
  tone = "quiet",
  title,
  hint
}: {
  icon: ReactNode;
  tone?: "quiet" | "success" | "warning" | "action";
  title: string;
  hint?: string;
}) {
  const toneClass =
    tone === "success"
      ? "border-leaf-edge bg-leaf-soft text-leaf"
      : tone === "warning"
        ? "border-gold/25 bg-gold/[0.08] text-gold"
        : tone === "action"
          ? "border-action/25 bg-action/[0.06] text-action"
          : "border-hairline bg-card text-muted";
  return (
    <div className="flex items-start gap-2">
      <span
        aria-hidden
        className={`mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] border ${toneClass}`}
      >
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[11.5px] leading-snug font-medium break-words text-ink">{title}</p>
        {hint && (
          <p className="mt-0.5 text-[10.5px] leading-relaxed break-words text-muted select-text">{hint}</p>
        )}
      </div>
    </div>
  );
}

const UP_TO_DATE_SEEN_KEY = "ps-lora-up-to-date-seen";
let upToDateSeenIds: Set<string> | null = null;

/** Loras that already used their one-time up-to-date notice, remembered
 *  across sessions so reopening a versionless lora stays quiet. */
function upToDateSeen(): Set<string> {
  if (upToDateSeenIds) return upToDateSeenIds;
  const ids = new Set<string>();
  try {
    const raw = window.localStorage.getItem(UP_TO_DATE_SEEN_KEY);
    if (raw) {
      const list: unknown = JSON.parse(raw);
      if (Array.isArray(list)) {
        for (const id of list) {
          if (typeof id === "string") ids.add(id);
        }
      }
    }
  } catch {
    /* restricted storage — still remember it for this session */
  }
  upToDateSeenIds = ids;
  return ids;
}

function hasShownUpToDateNotice(loraId: string): boolean {
  return upToDateSeen().has(loraId);
}

function markUpToDateNoticeShown(loraId: string): void {
  const seen = upToDateSeen();
  if (seen.has(loraId)) return;
  seen.add(loraId);
  try {
    window.localStorage.setItem(UP_TO_DATE_SEEN_KEY, JSON.stringify(Array.from(seen)));
  } catch {
    /* storage unavailable — the in-memory set still covers this session */
  }
}

/** CivitAI update card for one lora: checks just this lora and lists newer
 *  versions built for the same base model. */
function LoraUpdateCard({
  loraId,
  groupId,
  baseModel,
  versionSpecified,
  onOpenModelInApp
}: {
  loraId: string;
  groupId: string;
  baseModel: string;
  /** The lora already carries a version name, so no up-to-date hint is needed. */
  versionSpecified: boolean;
  onOpenModelInApp: (url: string) => void;
}) {
  const { t, formatDate } = useI18n();
  const { toast } = useToast();
  const state = useLoraUpdateState();
  const result = useLoraUpdate(loraId);

  const running = state.status === "checking";
  const inScope =
    state.scope === "all" ||
    (state.scope === "group" && state.groupId === groupId) ||
    (state.scope === "lora" && state.loraId === loraId);
  const checkingThis = running && inScope;
  const cancelledThis = state.status === "cancelled" && inScope;

  const checkThis = useCallback(() => {
    void checkLoraUpdates({ loraId }).catch(() => toast(t("updates.failed"), "error"));
  }, [loraId, t, toast]);

  const currentName = result?.currentVersionName.trim() ?? "";
  const currentVersion =
    currentName || (result?.currentVersionId != null ? `#${result.currentVersionId}` : "");

  const upToDateKey =
    result?.status === "up_to_date"
      ? `${loraId}:${result.checkedAt}:${result.currentVersionId ?? ""}`
      : "";
  const reduceMotion = useReducedMotion();
  const [shownUpToDateKey, setShownUpToDateKey] = useState("");
  const [hiddenUpToDateKey, setHiddenUpToDateKey] = useState("");

  // The up-to-date row exists to surface a still-unset version once; after it
  // fades out it never comes back, even on recheck or the next app launch.
  const canShowUpToDate =
    Boolean(upToDateKey) &&
    !checkingThis &&
    !versionSpecified &&
    !hasShownUpToDateNotice(loraId);

  useEffect(() => {
    if (!canShowUpToDate) return;
    markUpToDateNoticeShown(loraId);
    setShownUpToDateKey(upToDateKey);
  }, [canShowUpToDate, loraId, upToDateKey]);

  useEffect(() => {
    if (!shownUpToDateKey) return;
    const timer = window.setTimeout(() => setHiddenUpToDateKey(shownUpToDateKey), 3000);
    return () => window.clearTimeout(timer);
  }, [shownUpToDateKey]);

  const hideUpToDate =
    result?.status === "up_to_date" &&
    (checkingThis ||
      shownUpToDateKey !== upToDateKey ||
      hiddenUpToDateKey === upToDateKey);
  const visibleResult = result && !hideUpToDate ? result : null;
  const stateError = state.status === "error" && inScope && !visibleResult;
  const hasBody = Boolean(visibleResult) || checkingThis || cancelledThis || stateError;

  return (
    <section
      aria-label={t("updates.detail.title")}
      className="overflow-hidden rounded-card border border-hairline bg-parchment"
    >
      <div className="flex items-center gap-2 px-2.5 py-1.5">
        <span
          aria-hidden
          className="flex h-5.5 w-5.5 shrink-0 items-center justify-center rounded-[7px] bg-action/10 text-action"
        >
          {checkingThis ? (
            <RefreshCw size={11.5} strokeWidth={2.1} className="spin" />
          ) : (
            <ArrowUpCircle size={12.5} strokeWidth={2} />
          )}
        </span>
        <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <p className="shrink-0 text-[11.5px] font-semibold tracking-[-0.008em] text-ink">
            {t("updates.detail.title")}
          </p>
          <p className="min-w-0 truncate text-[10.5px] text-faint">{t("updates.subtitle")}</p>
        </div>
        <button
          type="button"
          onClick={checkThis}
          disabled={running}
          className={`press flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 text-[10.5px] font-medium transition-colors disabled:cursor-default disabled:opacity-55 ${
            checkingThis
              ? "border-action/30 bg-action/[0.07] text-action"
              : "border-hairline bg-card text-body hover:border-action/40 hover:bg-action/[0.06] hover:text-action disabled:hover:border-hairline disabled:hover:bg-card disabled:hover:text-body"
          }`}
        >
          {checkingThis ? (
            <Loader2 size={11} className="spin" aria-hidden />
          ) : (
            <RefreshCw size={11} strokeWidth={2.1} aria-hidden />
          )}
          <span>
            {checkingThis
              ? t("updates.detail.checking")
              : result
                ? t("updates.detail.recheck")
                : t("updates.detail.check")}
          </span>
        </button>
      </div>

      <AnimatePresence initial={false}>
        {hasBody && (
          <motion.div
            key="updates-body"
            initial={false}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={
              reduceMotion
                ? { duration: 0 }
                : { duration: 0.3, ease: [0.22, 1, 0.36, 1] }
            }
            className="overflow-hidden"
          >
        <div className="border-t border-hairline/70 px-2.5 py-2">
          {visibleResult ? (
            visibleResult.status === "ok" ? (
              <div>
                <div className="flex min-w-0 items-baseline justify-between gap-2">
                  <p className="shrink-0 text-[11.5px] font-medium text-ink">
                    {t("updates.detail.available", { n: visibleResult.versions.length })}
                  </p>
                  {currentVersion && (
                    <p className="min-w-0 truncate text-[10.5px] text-muted" title={currentVersion}>
                      {t("updates.detail.current", { version: currentVersion })}
                    </p>
                  )}
                </div>
                <ul className="mt-1.5 divide-y divide-hairline/70 overflow-hidden rounded-[10px] border border-hairline bg-card">
                  {visibleResult.versions.map((version) => {
                    const versionName = version.name.trim() || t("updates.versionFallback");
                    const versionBase = version.baseModel.trim() || baseModel.trim();
                    const versionDate = formatDate(version.publishedAt);
                    return (
                      <li key={version.id} className="flex items-stretch">
                        <button
                          type="button"
                          onClick={() => onOpenModelInApp(version.url)}
                          title={`${versionName} · ${t("updates.detail.openInApp")}`}
                          className="press flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-left outline-none transition-colors hover:bg-parchment focus-visible:bg-parchment"
                        >
                          <span
                            aria-hidden
                            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] bg-action/10 text-action"
                          >
                            <ArrowUp size={11} strokeWidth={2.4} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[11.5px] font-medium text-ink">
                              {versionName}
                            </span>
                            {(versionBase || versionDate) && (
                              <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[10.5px] text-faint">
                                {versionBase && <span className="min-w-0 truncate">{versionBase}</span>}
                                {versionBase && versionDate && (
                                  <span className="shrink-0" aria-hidden>
                                    ·
                                  </span>
                                )}
                                {versionDate && <span className="shrink-0">{versionDate}</span>}
                              </span>
                            )}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void api.openUrl(version.url).catch(() => toast(t("toast.error"), "error"));
                          }}
                          aria-label={t("updates.detail.openVersion")}
                          title={t("updates.detail.openVersion")}
                          className="press flex w-8 shrink-0 cursor-pointer items-center justify-center border-l border-hairline/70 text-faint outline-none transition-colors hover:bg-parchment hover:text-action focus-visible:bg-parchment focus-visible:text-action"
                        >
                          <ExternalLink size={12} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : visibleResult.status === "up_to_date" ? (
              <UpdateStatusRow
                icon={<CheckCircle2 size={12} />}
                tone="success"
                title={t("updates.detail.upToDate")}
                hint={currentVersion ? t("updates.detail.current", { version: currentVersion }) : undefined}
              />
            ) : visibleResult.status === "not_found" ? (
              <UpdateStatusRow
                icon={<AlertCircle size={12} />}
                title={t("updates.detail.notFound")}
                hint={t("updates.detail.notFoundHint")}
              />
            ) : visibleResult.status === "no_source" ? (
              <UpdateStatusRow
                icon={<Info size={12} />}
                title={t("updates.detail.noSource")}
                hint={t("updates.detail.noSourceHint")}
              />
            ) : (
              <UpdateStatusRow
                icon={<AlertCircle size={12} />}
                tone="warning"
                title={t("updates.detail.error")}
                hint={visibleResult.error || undefined}
              />
            )
          ) : checkingThis ? (
            <UpdateStatusRow icon={<Loader2 size={12} className="spin" />} tone="action" title={t("updates.detail.checking")} />
          ) : cancelledThis ? (
            <UpdateStatusRow icon={<Info size={12} />} title={t("updates.detail.cancelled")} />
          ) : (
            <UpdateStatusRow
              icon={<AlertCircle size={12} />}
              tone="warning"
              title={t("updates.failed")}
              hint={state.error || undefined}
            />
          )}
        </div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

export function LoraDetail({
  lora,
  pinned,
  onTogglePin,
  suggestions,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  onClose,
  onChanged,
  onDeleted,
  onOpenModelInApp,
  onSelectTag,
  groupOffer,
  onGroupFamily,
  onOpenInWindow,
  detached = false
}: LoraDetailProps) {
  const { t, formatDate } = useI18n();
  const { toast } = useToast();
  const updateResult = useLoraUpdate(lora.id);
  const installedVersion =
    (lora.version_name || "").trim() || updateResult?.currentVersionName.trim() || "";
  const [mainIdx, setMainIdx] = useState(0);
  const [copiedTriggers, setCopiedTriggers] = useState(false);
  const [copiedTips, setCopiedTips] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const reduceMotion = useReducedMotion();
  const [armImage, setArmImage] = useState<string | null>(null);
  const [zoom, setZoom] = useState(false);
  const [adding, setAdding] = useState(0);
  /** Dialog panel the CivitAI chooser is confined to. */
  const panelRef = useRef<HTMLDivElement | null>(null);

  // ---------------------------------------------------------------- edit mode
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState(lora.name);
  const [baseModel, setBaseModel] = useState(lora.base_model);
  const [triggerDraft, setTriggerDraft] = useState(lora.trigger_words.join(", "));
  const [tipsDraft, setTipsDraft] = useState(lora.usage_tips.join("\n"));
  const [description, setDescription] = useState(lora.description);
  const [note, setNote] = useState(lora.note ?? "");
  const [rating, setRating] = useState(lora.rating);
  const [tags, setTags] = useState<string[]>(lora.tags);
  const [filePath, setFilePath] = useState(lora.file_path);
  const nameRef = useRef<HTMLInputElement>(null);

  const triggerWords = useMemo(
    () => triggerDraft.split(",").map((w) => w.trim()).filter(Boolean),
    [triggerDraft]
  );
  const usageTips = useMemo(
    () => tipsDraft.split("\n").map((w) => w.trim()).filter(Boolean),
    [tipsDraft]
  );

  useEffect(() => {
    setMainIdx(0);
    setCopiedTriggers(false);
    setCopiedTips(false);
    setConfirmDelete(false);
    setArmImage(null);
    setZoom(false);
    setEditing(false);
    setSaving(false);
    setName(lora.name);
    setBaseModel(lora.base_model);
    setTriggerDraft(lora.trigger_words.join(", "));
    setTipsDraft(lora.usage_tips.join("\n"));
    setDescription(lora.description);
    setNote(lora.note ?? "");
    setRating(lora.rating);
    setTags(lora.tags);
    setFilePath(lora.file_path);
  }, [lora.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (zoom) {
        e.preventDefault();
        e.stopPropagation();
        setZoom(false);
        return;
      }
      if (editing) {
        // an open tag menu owns the first Esc — this listener is re-registered
        // on every edit toggle, so it can end up ahead of the field's own
        const el = document.activeElement;
        if (el instanceof HTMLElement && el.getAttribute("role") === "combobox" && el.getAttribute("aria-expanded") === "true") return;
        // preventDefault marks the event handled for App's global Esc handler
        e.preventDefault();
        e.stopPropagation();
        setEditing(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [zoom, editing]);

  const startEdit = useCallback(() => {
    setName(lora.name);
    setBaseModel(lora.base_model);
    setTriggerDraft(lora.trigger_words.join(", "));
    setTipsDraft(lora.usage_tips.join("\n"));
    setDescription(lora.description);
    setNote(lora.note ?? "");
    setRating(lora.rating);
    setTags(lora.tags);
    setFilePath(lora.file_path);
    setEditing(true);
    window.setTimeout(() => nameRef.current?.focus(), 60);
  }, [lora]);

  const saveEdit = useCallback(async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      toast(t("toast.loraRequired"), "error");
      nameRef.current?.focus();
      return;
    }
    setSaving(true);
    try {
      await api.updateLora({
        id: lora.id,
        name: trimmed,
        base_model: baseModel.trim(),
        usage_tips: usageTips,
        trigger_words: triggerWords,
        description,
        primary_tag: lora.primary_tag,
        note,
        rating,
        tags,
        file_path: filePath.trim()
      });
      const fresh = await api.getLora(lora.id);
      onChanged(fresh);
      setEditing(false);
      toast(t("toast.updated"));
    } catch (err) {
      const message = typeof err === "string" ? err : err instanceof Error ? err.message : "";
      toast(message.includes("LORA_FILE_NOT_FOUND") ? t("loraeditor.filePath.missing") : t("toast.error"), "error");
    } finally {
      setSaving(false);
    }
  }, [baseModel, description, filePath, lora, name, note, onChanged, rating, tags, t, toast, triggerWords, usageTips]);

  const chooseLoraFile = useCallback(async () => {
    try {
      const picked = await openFileDialog({
        multiple: false,
        title: t("loraeditor.filePath.choose"),
        filters: [{ name: t("loraeditor.filePath.filter"), extensions: ["safetensors", "ckpt", "pt", "pth", "bin"] }]
      });
      if (typeof picked === "string") setFilePath(picked);
    } catch {
      toast(t("toast.error"), "error");
    }
  }, [t, toast]);

  const copyText = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        try {
          await api.copyText(text);
          return true;
        } catch {
          toast(t("toast.error"), "error");
          return false;
        }
      }
    },
    [t, toast]
  );

  const copyTrigger = useCallback(
    async (word: string) => {
      if (await copyText(word)) toast(t("toast.copied"));
    },
    [copyText, t, toast]
  );

  const copyAllTriggers = useCallback(async () => {
    if (!lora.trigger_words.length) {
      // the source page listed none — say so instead of failing silently
      toast(t("lora.triggersMissing"), "info");
      return;
    }
    if (await copyText(lora.trigger_words.join(", "))) {
      setCopiedTriggers(true);
      toast(t("lora.triggerCopied"));
      window.setTimeout(() => setCopiedTriggers(false), 1600);
    }
  }, [copyText, lora.trigger_words, t, toast]);

  const copyAllTips = useCallback(async () => {
    if (!lora.usage_tips.length) return;
    if (await copyText(lora.usage_tips.join("\n"))) {
      setCopiedTips(true);
      toast(t("lora.usageTipsCopied"));
      window.setTimeout(() => setCopiedTips(false), 1600);
    }
  }, [copyText, lora.usage_tips, t, toast]);

  const rate = useCallback(
    async (v: number) => {
      if (editing) {
        setRating(v); // saved together with the edit
        return;
      }
      try {
        await api.updateLora({
          id: lora.id,
          name: lora.name,
          base_model: lora.base_model,
          usage_tips: lora.usage_tips,
          trigger_words: lora.trigger_words,
          description: lora.description,
          primary_tag: lora.primary_tag,
          note: lora.note ?? "",
          rating: v,
          tags: lora.tags,
          file_path: lora.file_path
        });
        onChanged({ ...lora, rating: v });
      } catch {
        toast(t("toast.error"), "error");
      }
    },
    [editing, lora, onChanged, t, toast]
  );

  const refresh = useCallback(async () => {
    const fresh = await api.getLora(lora.id);
    onChanged(fresh);
  }, [lora.id, onChanged]);

  const deleteImage = useCallback(
    async (img: ImageInfo) => {
      try {
        await api.deleteLoraImage(img.id);
        await refresh();
        setArmImage(null);
      } catch {
        toast(t("toast.error"), "error");
      }
    },
    [refresh, t, toast]
  );

  const addImages = useCallback(async () => {
    try {
      const picked = await openFileDialog({
        multiple: true,
        title: t("editor.choose"),
        filters: [{ name: "Images", extensions: IMAGE_EXTS }]
      });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      setAdding((n) => n + paths.length);
      try {
        let failed = 0;
        for (const p of paths) {
          try {
            await api.addLoraImage(lora.id, p);
          } catch {
            failed += 1;
          }
        }
        if (failed > 0) toast(t("toast.error"), "error");
        await refresh();
      } finally {
        setAdding((n) => Math.max(0, n - paths.length));
      }
    } catch {
      toast(t("toast.error"), "error");
    }
  }, [lora.id, refresh, t, toast]);

  const removeLora = useCallback(async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      window.setTimeout(() => setConfirmDelete(false), 3200);
      return;
    }
    try {
      await api.deleteLora(lora.id);
      toast(t("toast.deleted"));
      onDeleted();
    } catch {
      toast(t("toast.error"), "error");
    }
  }, [confirmDelete, lora.id, onDeleted, t, toast]);

  // ⌘V/Ctrl+V drops clipboard images straight onto this lora while editing
  useImagePaste({
    active: editing,
    addImage: useCallback((p: string) => api.addLoraImage(lora.id, p).then(() => undefined), [lora.id]),
    afterAdd: refresh,
    onBusy: useCallback((d: number) => setAdding((n) => Math.max(0, n + d)), [])
  });

  const main = lora.images[Math.min(mainIdx, lora.images.length - 1)];
  /** CivitAI pages without "trained words" import with an empty list — the
   *  copy action then has nothing to act on and reads as inert. */
  const hasTriggers = lora.trigger_words.length > 0;

  return (
    <div
      className={
        detached
          ? "h-full w-full"
          : "fixed inset-0 z-[90] flex items-center justify-center p-5"
      }
    >
      {!detached && (
        <div className="anim-fade absolute inset-0 bg-zinc-950/40" onClick={onClose} aria-hidden />
      )}

      {hasPrev && (
        <button
          type="button"
          aria-label="Previous"
          onClick={onPrev}
          className="press absolute top-1/2 left-4 z-10 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-white/90 text-zinc-900 shadow-chip backdrop-blur transition hover:bg-white"
        >
          <ChevronLeft size={19} />
        </button>
      )}
      {hasNext && (
        <button
          type="button"
          aria-label="Next"
          onClick={onNext}
          className="press absolute top-1/2 right-4 z-10 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-white/90 text-zinc-900 shadow-chip backdrop-blur transition hover:bg-white"
        >
          <ChevronRight size={19} />
        </button>
      )}

      <div
        ref={panelRef}
        role="dialog"
        aria-modal={detached ? undefined : true}
        style={detached ? undefined : { width: "min(1120px, 94vw)", height: "min(760px, 88vh)" }}
        className={`${detached ? "anim-fade is-detached h-full w-full" : "anim-panel rounded-panel shadow-panel"} detail-panel relative grid grid-cols-[minmax(0,1.08fr)_minmax(0,1fr)] overflow-hidden ${
          pinned ? "is-pinned" : ""
        }`}
      >
        {/* Left: images */}
        <div className="detail-media flex min-h-0 min-w-0 flex-col">
          <div className="relative flex min-h-0 flex-1 items-center justify-center p-8">
            <DetailPinControl pinned={pinned} onToggle={() => onTogglePin(lora.id, !pinned)} />
            {main ? (
              <button
                type="button"
                onClick={() => setZoom(true)}
                className="group relative flex h-full w-full cursor-zoom-in items-center justify-center"
                aria-label={t("detail.images")}
              >
                <img
                  src={assetUrl(main.file)}
                  alt=""
                  draggable={false}
                  className="no-drag max-h-full max-w-full rounded-tile object-contain shadow-product"
                />
                <span className="absolute right-2 bottom-2 flex h-8 w-8 items-center justify-center rounded-full bg-white/85 text-zinc-600 opacity-0 backdrop-blur transition-opacity group-hover:opacity-100">
                  <Maximize2 size={14} />
                </span>
              </button>
            ) : (
              <div className="flex flex-col items-center gap-3 text-faint">
                <ImageOff size={40} strokeWidth={1.2} />
                <span className="text-[13px]">{t("lora.detail.noImages")}</span>
              </div>
            )}
            {lora.images.length > 1 && (
              <span className="absolute top-4 right-5 rounded-full bg-black/55 px-2.5 py-1 text-[11px] font-medium text-white">
                {t("detail.imageOf", { i: mainIdx + 1, n: lora.images.length })}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2 overflow-x-auto px-6 pt-1 pb-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {lora.images.map((img, i) => (
              <div
                key={img.id}
                className={`group relative h-14 w-20 shrink-0 overflow-hidden rounded-[9px] border-2 transition-colors ${
                  i === mainIdx ? "border-ink" : "border-transparent hover:border-line-hover"
                }`}
              >
                <img
                  src={assetUrl(img.thumb)}
                  alt=""
                  draggable={false}
                  onClick={() => setMainIdx(i)}
                  className="no-drag h-full w-full cursor-pointer object-cover"
                />
                <button
                  type="button"
                  aria-label={t("action.delete")}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (armImage === img.id) {
                      deleteImage(img);
                    } else {
                      setArmImage(img.id);
                      window.setTimeout(() => setArmImage((cur) => (cur === img.id ? null : cur)), 2600);
                    }
                  }}
                  className={`absolute top-0.5 right-0.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full backdrop-blur transition-all ${
                    armImage === img.id ? "bg-destructive text-on-ink" : "bg-black/50 text-white opacity-0 group-hover:opacity-100"
                  }`}
                >
                  {armImage === img.id ? <Check size={11} /> : <X size={11} />}
                </button>
                {lora.images.length > 1 && (
                  <button
                    type="button"
                    aria-label={t("editor.makeCover")}
                    title={t("editor.makeCover")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void api.setLoraCover(img.id).then(() => refresh()).catch(() => toast(t("toast.error"), "error"));
                    }}
                    className={`absolute bottom-0.5 left-0.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full backdrop-blur transition-opacity ${
                      mainIdx === i ? "bg-ink/85 text-on-ink" : "bg-black/50 text-white opacity-0 group-hover:opacity-100"
                    }`}
                  >
                    <Star size={10} className="fill-current" />
                  </button>
                )}
              </div>
            ))}

            <button
              type="button"
              aria-label={t("editor.add")}
              title={t("editor.add")}
              onClick={addImages}
              disabled={adding > 0}
              className="press flex h-14 w-14 shrink-0 cursor-pointer items-center justify-center rounded-[9px] border-2 border-dashed border-line-hover text-faint transition-colors hover:border-line-active hover:text-muted disabled:cursor-default disabled:opacity-50"
            >
              {adding > 0 ? <Loader2 size={15} className="spin" /> : <Plus size={15} strokeWidth={1.8} />}
            </button>
          </div>
        </div>

        {/* Right: info */}
        <div className="detail-info flex min-h-0 min-w-0 flex-col">
          <div className="flex items-start justify-between gap-3 px-7 pt-6 pb-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="t-display text-[21px] leading-tight text-ink" title={editing ? name : lora.name}>
                  {editing ? name.trim() || lora.name : lora.name}
                </h2>
                {lora.primary_tag && (
                  <span className="rounded-md bg-action px-1.5 py-[3px] text-[10px] font-bold tracking-wide text-white uppercase shadow-chip">
                    {lora.primary_tag}
                  </span>
                )}
                {lora.downloaded && lora.downloaded_path ? (
                  <LoraFileBadge
                    loraId={lora.id}
                    path={lora.downloaded_path}
                    onChanged={onChanged}
                  />
                ) : lora.downloaded ? (
                  <span
                    title={t("lora.downloaded.hint")}
                    className="inline-flex h-6 items-center gap-1 rounded-full border border-leaf-edge bg-leaf-soft px-2 text-[10px] font-bold tracking-wide text-leaf-strong uppercase"
                  >
                    <Check size={11} strokeWidth={2.8} />
                    {t("lora.downloaded")}
                  </span>
                ) : null}
              </div>
              <div className="mt-2 flex items-center gap-3">
                <Stars value={editing ? rating : lora.rating} size={16} onChange={rate} />
                <span className="text-[11.5px] text-faint">{formatDate(lora.created_at)}</span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {onOpenInWindow && !detached && (
                <button
                  type="button"
                  className="btn-icon press cursor-pointer"
                  aria-label={t("detail.openInWindow")}
                  title={t("detail.openInWindow")}
                  onClick={onOpenInWindow}
                >
                  <SquareArrowOutUpRight size={15.5} strokeWidth={2} />
                </button>
              )}
              <button type="button" className="btn-icon press -mr-2 shrink-0 cursor-pointer" aria-label={t("action.close")} onClick={onClose}>
                <X size={18} />
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-7 pb-2">
            {editing ? (
              <>
                <section>
                  <label className="t-section block" htmlFor="lora-detail-name">
                    {t("loraeditor.name")}
                  </label>
                  <input
                    ref={nameRef}
                    id="lora-detail-name"
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t("loraeditor.name.placeholder")}
                    spellCheck={false}
                    maxLength={96}
                    className="field mt-2 select-text"
                  />
                </section>

                <section className="grid grid-cols-2 gap-5">
                  <div>
                    <label className="t-section block" htmlFor="lora-detail-base">
                      {t("loraeditor.baseModel")}
                    </label>
                    <input
                      id="lora-detail-base"
                      type="text"
                      value={baseModel}
                      onChange={(e) => setBaseModel(e.target.value)}
                      placeholder={t("loraeditor.baseModel.placeholder")}
                      spellCheck={false}
                      maxLength={64}
                      className="field mt-2 select-text"
                    />
                  </div>
                  <div>
                    <label className="t-section block" htmlFor="lora-detail-triggers">
                      {t("loraeditor.triggerWords")}
                    </label>
                    <input
                      id="lora-detail-triggers"
                      type="text"
                      value={triggerDraft}
                      onChange={(e) => setTriggerDraft(e.target.value)}
                      placeholder={t("loraeditor.triggerWords.placeholder")}
                      spellCheck={false}
                      className="field mt-2 select-text"
                    />
                  </div>
                </section>

                <section>
                  <label className="t-section block" htmlFor="lora-detail-file">
                    {t("loraeditor.filePath")}
                  </label>
                  <div className="mt-2 flex items-center gap-2">
                    <div className="relative min-w-0 flex-1">
                      <input
                        id="lora-detail-file"
                        type="text"
                        value={filePath}
                        onChange={(e) => setFilePath(e.target.value)}
                        placeholder={t("loraeditor.filePath.placeholder")}
                        spellCheck={false}
                        className="field select-text pr-9"
                      />
                      {filePath && (
                        <button
                          type="button"
                          aria-label={t("loraeditor.filePath.clear")}
                          title={t("loraeditor.filePath.clear")}
                          onClick={() => setFilePath("")}
                          className="press absolute top-1/2 right-1.5 flex h-7 w-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[9px] text-faint transition-colors hover:bg-parchment hover:text-ink"
                        >
                          <X size={13} />
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => void chooseLoraFile()}
                      title={t("loraeditor.filePath.choose")}
                      className="press flex h-[41px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[12px] border border-hairline bg-card px-3.5 text-[12.5px] font-medium text-action transition-colors hover:border-action/40 hover:bg-action/[0.06]"
                    >
                      <FolderOpen size={14} strokeWidth={1.9} />
                      {t("loraeditor.filePath.browse")}
                    </button>
                  </div>
                  <p className="mt-2 text-[11.5px] leading-relaxed text-faint">{t("loraeditor.filePath.hint")}</p>
                </section>

                <section>
                  <label className="t-section block" htmlFor="lora-detail-tips">
                    {t("loraeditor.usageTips")}
                  </label>
                  <textarea
                    id="lora-detail-tips"
                    value={tipsDraft}
                    onChange={(e) => setTipsDraft(e.target.value)}
                    placeholder={t("loraeditor.usageTips.placeholder")}
                    spellCheck={false}
                    rows={3}
                    className="field mt-2 resize-none select-text"
                  />
                </section>

                <section>
                  <label className="t-section block" htmlFor="lora-detail-desc">
                    {t("loraeditor.description")}
                  </label>
                  <textarea
                    id="lora-detail-desc"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={t("loraeditor.description.placeholder")}
                    rows={4}
                    className="field mt-2 resize-y select-text"
                  />
                </section>

                <section>
                  <label className="t-section block" htmlFor="lora-detail-note">
                    {t("lora.note")}
                  </label>
                  <textarea
                    id="lora-detail-note"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={t("editor.note.placeholder")}
                    rows={2}
                    className="field mt-2 resize-none select-text"
                  />
                </section>

                <section>
                  <label className="t-section block" htmlFor="lora-detail-tag-input">
                    {t("editor.tags")}
                  </label>
                  <TagInput
                    id="lora-detail-tag-input"
                    tags={tags}
                    onChange={setTags}
                    suggestions={suggestions}
                    placeholder={t("editor.tags.placeholder")}
                  />
                </section>
              </>
            ) : (
              <>
                {/* A declined header offer is not the end of it: every lora
                    that still meets the rules carries its own quiet way in. */}
                {groupOffer && onGroupFamily && (
                  <section className="flex items-center gap-3 rounded-xl border border-action/20 bg-action/[0.05] px-3.5 py-2.5">
                    <span aria-hidden className="relative block h-[22px] w-[28px] shrink-0">
                      {[-20, 0, 20].map((angle, i) => (
                        <span
                          key={i}
                          style={{
                            zIndex: i + 1,
                            transform: `translateX(-50%) rotateZ(${angle}deg)`,
                          }}
                          className={`absolute top-[2px] left-1/2 h-[18px] w-[12px] rounded-[3px] border ${
                            i === 1
                              ? "border-action/40 bg-card"
                              : "border-action/25 bg-action/10"
                          }`}
                        />
                      ))}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[12.5px] font-medium text-ink">
                        {t("family.detail.title")}
                      </p>
                      <p className="truncate text-[11.5px] text-muted">
                        {t(
                          groupOffer.reason === "version"
                            ? "family.detail.versionHint"
                            : "family.detail.modelHint",
                          { n: groupOffer.count },
                        )}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => onGroupFamily(groupOffer.id)}
                      className="press-bg flex shrink-0 cursor-pointer items-center rounded-full bg-action px-3 py-1.5 text-[12px] font-medium text-white transition-[filter] hover:brightness-110"
                    >
                      {t("family.group")}
                    </button>
                  </section>
                )}

                {/* facts row */}
                {(lora.published_at || lora.base_model || installedVersion) && (
                  <section className="flex flex-wrap gap-x-5 gap-y-1.5">
                    {lora.published_at && (
                      <span className="flex cursor-default items-center gap-1.5 text-[12.5px] text-muted" title={t("lora.published")}>
                        <Calendar size={12.5} className="shrink-0 text-faint" />
                        {t("lora.published")}: {formatDate(lora.published_at)}
                      </span>
                    )}
                    {lora.base_model && (
                      <span className="flex cursor-default items-center gap-1.5 text-[12.5px] text-muted" title={t("lora.baseModel")}>
                        <Cpu size={12.5} className="shrink-0 text-faint" />
                        <span className="max-w-[240px] truncate">{lora.base_model}</span>
                      </span>
                    )}
                    {installedVersion && (
                      <span className="flex min-w-0 cursor-default items-center gap-1.5 text-[12.5px] text-muted" title={t("lora.version")}>
                        <GitBranch size={12.5} className="shrink-0 text-faint" />
                        <span className="max-w-[220px] truncate">
                          {t("lora.version")}: {installedVersion}
                        </span>
                      </span>
                    )}
                    {lora.source_url && (
                      <CivitaiLinkButton
                        url={lora.source_url}
                        label={t("lora.civitaiPage")}
                        boundaryRef={panelRef}
                        onOpenInApp={onOpenModelInApp}
                        onOpenInBrowser={(url) => void api.openUrl(url).catch(() => toast(t("toast.error"), "error"))}
                      />
                    )}
                  </section>
                )}

                {lora.source_url && (
                  <LoraUpdateCard
                    loraId={lora.id}
                    groupId={lora.group_id}
                    baseModel={lora.base_model}
                    versionSpecified={Boolean((lora.version_name || "").trim())}
                    onOpenModelInApp={onOpenModelInApp}
                  />
                )}

                {(lora.usage_tips.length ?? 0) > 0 && (
                  <section className="group/tips">
                    <div className="flex items-center justify-between">
                      <p className="text-[10.5px] font-semibold tracking-[0.07em] text-faint uppercase select-none">{t("lora.usageTips")}</p>
                      <button
                        type="button"
                        aria-label={t("lora.copyUsageTips")}
                        title={t("lora.copyUsageTips")}
                        onClick={copyAllTips}
                        className="press -mr-1 flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-md text-faint opacity-0 transition-opacity duration-150 group-hover/tips:opacity-100 hover:bg-parchment hover:text-ink focus-visible:opacity-100"
                      >
                        {copiedTips ? <Check size={12.5} /> : <Copy size={12.5} />}
                      </button>
                    </div>
                    <ul className="mt-2 divide-y divide-hairline/70 overflow-hidden rounded-card border border-hairline bg-parchment">
                      {lora.usage_tips.map((tip, i) => {
                        const row = parseUsageTip(tip, i);
                        return (
                          <li
                            key={row.key}
                            className={`flex gap-3 px-3.5 py-2.5 ${row.label ? "items-center" : "items-start"}`}
                          >
                            <UsageTipGlyph label={row.label} className={row.label ? "" : "mt-0.5"} />
                            {row.label ? (
                              <>
                                <span className="min-w-0 flex-1 text-[12.5px] leading-snug text-muted select-text">
                                  {row.label}
                                </span>
                                <span className="max-w-[64%] min-w-0 text-right text-[13px] font-semibold tracking-[-0.008em] break-words text-ink tabular-nums select-text">
                                  {row.value}
                                </span>
                              </>
                            ) : (
                              <p className="min-w-0 flex-1 text-[12.5px] leading-relaxed break-words text-body select-text">
                                {row.value}
                              </p>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                )}

                {/* CivitAI pages sometimes list no trigger words at all — the
                    section stays in place and explains the gap, so the quiet
                    copy button in the footer never reads as a broken action. */}
                <section className="group/triggers relative">
                  <div className="flex items-center justify-between">
                    <p className="text-[10.5px] font-semibold tracking-[0.07em] text-faint uppercase select-none">{t("lora.triggerWords")}</p>
                    {hasTriggers && (
                      <button
                        type="button"
                        aria-label={t("lora.copyTriggers")}
                        title={t("lora.copyTriggers")}
                        onClick={copyAllTriggers}
                        className="press -mr-1 flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-md text-faint opacity-0 transition-opacity duration-150 group-hover/triggers:opacity-100 hover:bg-parchment hover:text-ink"
                      >
                        {copiedTriggers ? <Check size={12.5} /> : <Copy size={12.5} />}
                      </button>
                    )}
                  </div>
                  <AnimatePresence initial={false} mode="wait">
                    {hasTriggers ? (
                      <motion.div
                        key="chips"
                        initial={reduceMotion ? false : { opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
                        transition={{ duration: reduceMotion ? 0 : 0.18, ease: [0.32, 0.72, 0, 1] }}
                        className="mt-2 flex flex-wrap gap-1.5"
                      >
                        {/* violet chips with a copy icon, like the CivitAI page */}
                        {lora.trigger_words.map((word) => (
                          <button
                            key={word}
                            type="button"
                            onClick={() => copyTrigger(word)}
                            title={t("action.copy")}
                            className="press flex cursor-pointer items-center gap-1.5 rounded-full bg-violet py-1 pl-3 pr-2 text-[12px] font-medium text-white transition-colors hover:bg-violet-hover"
                          >
                            <span className="max-w-[220px] truncate">{word}</span>
                            <Copy size={10.5} className="opacity-60" />
                          </button>
                        ))}
                      </motion.div>
                    ) : (
                      <motion.div
                        key="missing"
                        initial={reduceMotion ? false : { opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
                        transition={{ duration: reduceMotion ? 0 : 0.18, ease: [0.32, 0.72, 0, 1] }}
                        className="mt-2 flex items-start gap-2.5 rounded-xl border border-dashed border-hairline bg-parchment/50 px-4 py-3 select-text"
                      >
                        <Info size={13.5} className="mt-0.5 shrink-0 text-faint" />
                        <p className="text-[12.5px] leading-relaxed text-body">
                          {t("lora.triggersMissing")}
                          <span className="block text-muted">{t("lora.triggersMissing.hint")}</span>
                        </p>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </section>

                {lora.description && (
                  <section>
                    <p className="text-[10.5px] font-semibold tracking-[0.07em] text-faint uppercase select-none">{t("lora.description")}</p>
                    <RichText html={lora.description} className="mt-2" />
                  </section>
                )}

                {lora.note && (
                  <section>
                    <p className="text-[10.5px] font-semibold tracking-[0.07em] text-faint uppercase select-none">{t("lora.note")}</p>
                    <p className="mt-1.5 text-[13px] leading-relaxed whitespace-pre-wrap text-muted select-text">{lora.note}</p>
                  </section>
                )}

                {lora.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {lora.tags.map((tag) =>
                      onSelectTag ? (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => onSelectTag(tag)}
                          title={t("browse.tag.pick", { tag })}
                          aria-label={t("browse.tag.pick", { tag })}
                          className="press cursor-pointer rounded-full border border-hairline bg-card px-2.5 py-0.5 text-[11.5px] text-muted transition-colors hover:border-action/50 hover:bg-action/10 hover:text-action"
                        >
                          {tag}
                        </button>
                      ) : (
                        <span key={tag} className="rounded-full border border-hairline bg-card px-2.5 py-0.5 text-[11.5px] text-muted">
                          {tag}
                        </span>
                      ),
                    )}
                  </div>
                )}

                {!lora.description && !lora.usage_tips.length && !lora.tags.length && (
                  <div className="flex items-center gap-2 rounded-xl bg-parchment px-4 py-3 text-[12.5px] text-faint">
                    <Info size={13.5} />
                    {t("lora.noDetails")}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="flex items-center gap-2 border-t border-line-soft px-7 py-4">
            {editing ? (
              <>
                <button type="button" className="btn-ghost press cursor-pointer" onClick={() => setEditing(false)}>
                  {t("action.cancel")}
                </button>
                <button
                  type="button"
                  className="btn-primary press min-w-0 flex-1 cursor-pointer"
                  onClick={saveEdit}
                  disabled={saving || !name.trim()}
                >
                  {saving && <Loader2 size={14} className="spin" />}
                  <span className="truncate">{t("action.save")}</span>
                </button>
              </>
            ) : (
              <>
                {/* No trigger words to copy (the CivitAI page lists none): the
                    button keeps its place but drops to the quiet fill, and the
                    ⌘C hint is hidden — the shortcut stays inert too. */}
                <button
                  type="button"
                  className={hasTriggers ? "btn-primary press min-w-0 flex-1 cursor-pointer" : "btn-inert min-w-0 flex-1"}
                  onClick={copyAllTriggers}
                  aria-disabled={!hasTriggers}
                  title={hasTriggers ? t("lora.copyTriggers") : t("lora.triggersMissing")}
                >
                  {copiedTriggers ? <Check size={15} /> : <Copy size={14.5} />}
                  <span className="truncate">{copiedTriggers ? t("lora.triggerCopied") : t("lora.copyTriggers")}</span>
                  {hasTriggers && <kbd className="kbd hidden border-on-ink/30 bg-transparent text-on-ink/70 xl:flex">{modKey}C</kbd>}
                </button>
                <motion.button
                  type="button"
                  onClick={startEdit}
                  initial={false}
                  animate={{ gap: confirmDelete ? "0px" : "7px", scale: confirmDelete ? 0.95 : 1 }}
                  whileTap={reduceMotion ? undefined : { scale: 0.94 }}
                  transition={
                    reduceMotion
                      ? { duration: 0 }
                      : { type: "spring", visualDuration: 0.3, bounce: 0.1 }
                  }
                  className="btn-ghost press-bg cursor-pointer overflow-hidden"
                >
                  <Pencil size={14.5} />
                  <AnimatePresence initial={false}>
                    {!confirmDelete && (
                      <motion.span
                        key="edit-label"
                        initial={{ width: 0, opacity: 0 }}
                        animate={{ width: "auto", opacity: 1 }}
                        exit={{ width: 0, opacity: 0, transition: { duration: reduceMotion ? 0 : 0.16 } }}
                        transition={{ duration: reduceMotion ? 0 : 0.24, ease: [0.22, 1, 0.36, 1] }}
                        className="hidden overflow-hidden whitespace-nowrap xl:inline-block"
                      >
                        {t("action.edit")}
                      </motion.span>
                    )}
                  </AnimatePresence>
                </motion.button>
                <ConfirmDeleteButton
                  armed={confirmDelete}
                  title={t("lora.deleteTitle")}
                  onClick={removeLora}
                />
              </>
            )}
          </div>
        </div>
      </div>

      {zoom && main && (
        <div className="anim-fade fixed inset-0 z-[110] flex cursor-zoom-out items-center justify-center bg-black/92 p-10" onClick={() => setZoom(false)}>
          <img src={assetUrl(main.file)} alt="" draggable={false} className="no-drag max-h-full max-w-full object-contain" />
          <button
            type="button"
            className="absolute top-5 right-5 flex h-10 w-10 cursor-pointer items-center justify-center rounded-full bg-white/15 text-white backdrop-blur transition hover:bg-white/25"
            aria-label={t("action.close")}
            onClick={() => setZoom(false)}
          >
            <X size={18} />
          </button>
        </div>
      )}
    </div>
  );
}
