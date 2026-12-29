import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { motion, useReducedMotion } from "motion/react";
import { open as openFolderDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Ban,
  Check,
  CheckCircle2,
  Copy,
  Folder,
  FolderSearch,
  FolderUp,
  Image as ImageIcon,
  Library,
  Loader2,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  SearchX,
  ShieldCheck,
  Sparkles,
  Square,
  X,
  type LucideIcon,
} from "lucide-react";
import { useI18n, type DictKey } from "../i18n";
import {
  defaultScanDir,
  fileBaseName,
  formatBytes,
  initialScanDir,
  rememberScanDir,
  toImportItem,
} from "../lib/loraScan";
import type { LoraScanController } from "../lib/useLoraScan";
import type {
  AppSettings,
  LoraScanImportItem,
  LoraScanImportState,
  LoraScanResultItem,
  LoraScanResultStatus,
} from "../lib/types";
import { Dialog, DialogCloseButton } from "./Dialog";
import { useToast } from "./Toasts";

type TabKey = "matched" | "not_lora" | "already" | "not_found" | "duplicates" | "error";

const TAB_ORDER: TabKey[] = ["matched", "not_lora", "already", "not_found", "duplicates", "error"];

const TAB_META: Record<TabKey, { label: DictKey; icon: LucideIcon; tone: string }> = {
  matched: { label: "loraScan.tab.matched", icon: Sparkles, tone: "text-accent-ink" },
  not_lora: { label: "loraScan.tab.not_lora", icon: AlertTriangle, tone: "text-gold" },
  already: { label: "loraScan.tab.already", icon: Library, tone: "text-muted" },
  not_found: { label: "loraScan.tab.not_found", icon: SearchX, tone: "text-muted" },
  duplicates: { label: "loraScan.tab.duplicates", icon: Copy, tone: "text-violet" },
  error: { label: "loraScan.tab.error", icon: AlertCircle, tone: "text-destructive" },
};

function cleanScanError(raw: string | null | undefined): string {
  const text = (raw ?? "").trim();
  if (!text) return "";
  const cut = text.indexOf(": ");
  if (cut > 0 && /^[A-Z0-9_]+$/.test(text.slice(0, cut))) {
    return text.slice(cut + 2).trim();
  }
  return text;
}

function errorCode(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

function statusFallbackIcon(status: LoraScanResultStatus): LucideIcon {
  switch (status) {
    case "not_lora":
      return AlertTriangle;
    case "already":
      return Library;
    case "not_found":
      return SearchX;
    case "error":
      return AlertCircle;
    default:
      return ImageIcon;
  }
}

// ---------------------------------------------------------------- atoms

function ProgressBar({ value, label }: { value: number | null; label: string }) {
  const reduce = useReducedMotion();
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value === null ? undefined : Math.round(value)}
      className="relative h-1.5 w-full overflow-hidden rounded-full bg-parchment"
    >
      {value === null ? (
        reduce ? (
          <div className="h-full w-full rounded-full bg-ink/25" />
        ) : (
          <motion.div
            className="h-full w-1/3 rounded-full bg-ink/70"
            animate={{ x: ["-110%", "330%"] }}
            transition={{ duration: 1.4, repeat: Infinity, ease: "easeInOut" }}
          />
        )
      ) : (
        <div
          className="h-full rounded-full bg-ink transition-[width] duration-500 ease-out"
          style={{ width: `${Math.max(0, Math.min(100, value))}%` }}
        />
      )}
    </div>
  );
}

function CheckBox({
  checked,
  onToggle,
  label,
  disabled,
  title,
}: {
  checked: boolean;
  onToggle?: () => void;
  label: string;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={disabled ? false : checked}
      aria-label={label}
      aria-disabled={disabled || undefined}
      title={title}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onToggle?.();
      }}
      className={`press mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[6px] border transition-colors ${
        !disabled && checked
          ? "border-ink bg-ink text-on-ink"
          : "border-line-active bg-card text-transparent"
      } ${disabled ? "cursor-default opacity-45" : "cursor-pointer hover:border-ink"}`}
    >
      <Check size={12} strokeWidth={3} />
    </button>
  );
}

function Pill({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={`inline-flex max-w-full shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${className}`}
    >
      {children}
    </span>
  );
}

// ---------------------------------------------------------------- result row

function ResultRow({
  item,
  tab,
  checked,
  onToggle,
}: {
  item: LoraScanResultItem;
  tab: TabKey;
  checked: boolean;
  onToggle: (sha: string) => void;
}) {
  const { t } = useI18n();
  const [previewBroken, setPreviewBroken] = useState(false);
  const selectable = item.status === "matched";
  const title = item.modelName.trim() || item.versionName.trim() || fileBaseName(item.relativePath);
  const showVersion = Boolean(item.modelName.trim() && item.versionName.trim() && item.versionName.trim() !== title);
  const triggers = item.trainedWords.map((w) => w.trim()).filter(Boolean);
  const visibleTriggers = triggers.slice(0, 3);
  const extraTriggers = triggers.length - visibleTriggers.length;
  const Fallback = statusFallbackIcon(item.status);
  const showPreview = Boolean(item.previewUrl) && !previewBroken;
  const errorDetail = cleanScanError(item.error);
  const duplicateCount = item.paths.length;

  return (
    <div
      className={`flex items-start gap-3 px-3.5 py-3 ${
        selectable ? "cursor-pointer transition-colors hover:bg-parchment/50" : ""
      }`}
      onClick={selectable ? () => onToggle(item.sha256) : undefined}
    >
      {selectable ? (
        <CheckBox
          checked={checked}
          onToggle={() => onToggle(item.sha256)}
          label={t("loraScan.selectItem", { name: title })}
        />
      ) : item.status === "not_lora" ? (
        <CheckBox
          checked={false}
          disabled
          label={t("loraScan.row.notLoraGeneric")}
          title={t("loraScan.row.notLoraGeneric")}
        />
      ) : (
        <span
          className={`mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full ${
            item.status === "already"
              ? "bg-accent-soft text-accent-ink"
              : item.status === "error"
                ? "bg-destructive-soft text-destructive"
                : "bg-parchment text-faint"
          }`}
          aria-hidden
        >
          {item.status === "already" ? (
            <Check size={11} strokeWidth={3} />
          ) : item.status === "error" ? (
            <AlertCircle size={12} />
          ) : (
            <SearchX size={11} />
          )}
        </span>
      )}

      <div className="relative flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-[10px] border border-hairline bg-parchment text-faint">
        {showPreview ? (
          <img
            src={item.previewUrl ?? ""}
            alt={t("loraScan.previewAlt")}
            loading="lazy"
            referrerPolicy="no-referrer"
            className="relative z-10 h-full w-full object-cover"
            onError={() => setPreviewBroken(true)}
          />
        ) : null}
        <Fallback size={15} className="text-faint/80" />
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="max-w-full truncate text-[13.5px] font-medium text-ink" title={title}>
              {title}
            </span>
            {showVersion && (
              <Pill className="bg-parchment text-muted">{item.versionName.trim()}</Pill>
            )}
            {item.baseModel.trim() && (
              <Pill className="border border-hairline bg-card text-muted">{item.baseModel.trim()}</Pill>
            )}
          </div>
          {item.imageCount > 0 && (
            <span
              className="flex shrink-0 items-center gap-1 pt-0.5 text-[11px] text-faint tabular-nums"
              title={t("loraScan.row.previews", { n: item.imageCount })}
            >
              <ImageIcon size={12} />
              {item.imageCount}
            </span>
          )}
        </div>

        <div className="mt-1 flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-faint">
          <Folder size={11} className="shrink-0" />
          <span className="truncate" title={item.paths[0] ?? item.relativePath}>
            {item.relativePath}
          </span>
          <span className="shrink-0 text-faint/60">·</span>
          <span className="shrink-0 tabular-nums">{formatBytes(item.size)}</span>
        </div>

        {item.status === "not_lora" && (
          <p className="mt-1.5 flex items-start gap-1.5 text-[12px] leading-snug text-gold">
            <AlertTriangle size={13} className="mt-px shrink-0" />
            <span>
              {item.modelType.trim()
                ? t("loraScan.row.notLora", { type: item.modelType.trim() })
                : t("loraScan.row.notLoraGeneric")}
            </span>
          </p>
        )}
        {item.status === "already" && (
          <p className="mt-1.5 flex items-center gap-1.5 text-[12px] text-accent-ink">
            <CheckCircle2 size={13} className="shrink-0" />
            <span>{t("loraScan.row.already")}</span>
          </p>
        )}
        {item.status === "not_found" && (
          <p className="mt-1.5 flex items-center gap-1.5 text-[12px] text-muted">
            <SearchX size={13} className="shrink-0" />
            <span>{t("loraScan.row.notFound")}</span>
          </p>
        )}
        {item.status === "error" && (
          <p
            className="mt-1.5 flex items-start gap-1.5 text-[12px] leading-snug text-destructive"
            title={item.error ?? undefined}
          >
            <AlertCircle size={13} className="mt-px shrink-0" />
            <span className="line-clamp-2 break-words">
              {errorDetail || t("loraScan.row.error")}
            </span>
          </p>
        )}

        {duplicateCount > 1 && (
          <div className="mt-1.5">
            <p className="flex items-center gap-1.5 text-[11.5px] text-violet">
              <Copy size={12} className="shrink-0" />
              <span>{t("loraScan.row.duplicates", { n: duplicateCount })}</span>
            </p>
            {tab === "duplicates" && (
              <ul className="mt-1 space-y-0.5">
                {item.paths.map((path, idx) => (
                  <li
                    key={path}
                    className="flex items-center gap-1.5 font-mono text-[10.5px] text-faint"
                    title={path}
                  >
                    <span className="w-3 shrink-0 text-right text-faint/60 tabular-nums">{idx + 1}</span>
                    <span className="truncate">{path}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {selectable && visibleTriggers.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            <span className="mr-0.5 text-[10.5px] font-medium text-faint">
              {t("loraScan.row.triggers")}
            </span>
            {visibleTriggers.map((word) => (
              <Pill key={word} className="border border-violet-edge bg-violet-soft text-violet">
                {word}
              </Pill>
            ))}
            {extraTriggers > 0 && (
              <Pill className="bg-parchment text-muted tabular-nums">+{extraTriggers}</Pill>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- import views

function ImportProgressView({
  importState,
  results,
}: {
  importState: LoraScanImportState;
  results: LoraScanResultItem[];
}) {
  const { t } = useI18n();
  const total = importState.total;
  const settled = importState.done + importState.failed + importState.skipped;
  const current = Math.min(total, Math.max(importState.current, settled));
  const pct = total > 0 ? (current / total) * 100 : 0;
  const bySha = useMemo(() => {
    const map = new Map<string, LoraScanResultItem>();
    for (const item of results) {
      if (item.sha256) map.set(item.sha256, item);
    }
    return map;
  }, [results]);

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-hairline bg-card p-5">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-hairline bg-parchment text-ink">
              <Loader2 size={16} className="spin" />
            </span>
            <div className="min-w-0">
              <h3 className="t-display text-[15px] text-ink">{t("loraScan.importing")}</h3>
              <p className="mt-0.5 truncate text-[12px] text-muted">
                {importState.currentItem
                  ? t("loraScan.importingItem", { name: importState.currentItem })
                  : t("loraScan.importing")}
              </p>
            </div>
          </div>
          <span className="shrink-0 pt-1 text-[12.5px] font-semibold text-body tabular-nums">
            {current} / {total}
          </span>
        </div>
        <div className="mt-4">
          <ProgressBar value={pct} label={t("loraScan.importing")} />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-faint">
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-accent" />
            {t("loraScan.import.added")}:{" "}
            <span className="font-semibold text-body tabular-nums">{importState.done}</span>
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-line-active" />
            {t("loraScan.import.skipped")}:{" "}
            <span className="font-semibold text-body tabular-nums">{importState.skipped}</span>
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-destructive" />
            {t("loraScan.import.failed")}:{" "}
            <span className="font-semibold text-body tabular-nums">{importState.failed}</span>
          </span>
        </div>
      </div>

      <div className="max-h-[min(34vh,260px)] overflow-y-auto rounded-xl border border-hairline bg-card">
        <div className="divide-y divide-line-soft">
          {importState.items.map((state) => {
            const source = bySha.get(state.sha256);
            const name =
              source?.modelName.trim() ||
              source?.versionName.trim() ||
              (source ? fileBaseName(source.relativePath) : state.sha256.slice(0, 12));
            const busy = state.status === "importing";
            const failed = state.status === "failed";
            const done = state.status === "imported";
            const skipped = state.status === "skipped";
            const cancelled = state.status === "cancelled";
            return (
              <div key={`${state.sha256}-${source?.relativePath ?? ""}`} className="flex items-start gap-2.5 px-3.5 py-2.5">
                <span
                  className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full ${
                    done
                      ? "bg-accent-soft text-accent-ink"
                      : failed
                        ? "bg-destructive-soft text-destructive"
                        : skipped
                          ? "bg-parchment text-faint"
                          : cancelled
                            ? "bg-parchment text-faint"
                            : "text-faint"
                  }`}
                >
                  {busy ? (
                    <Loader2 size={12} className="spin" />
                  ) : done ? (
                    <Check size={10} strokeWidth={3} />
                  ) : failed ? (
                    <AlertCircle size={12} />
                  ) : skipped || cancelled ? (
                    <X size={10} strokeWidth={2.5} />
                  ) : (
                    <span className="h-1.5 w-1.5 rounded-full bg-line-active" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className={`truncate text-[12.5px] ${busy ? "font-medium text-ink" : done ? "text-body" : "text-muted"}`}>
                      {name}
                    </span>
                    {busy && (
                      <span className="shrink-0 text-[11px] text-faint">{t("loraScan.importing")}</span>
                    )}
                  </div>
                  {source && (
                    <p className="mt-0.5 truncate font-mono text-[10.5px] text-faint" title={source.paths[0]}>
                      {source.relativePath}
                    </p>
                  )}
                  {failed && state.error && (
                    <p className="mt-0.5 line-clamp-2 break-words text-[11px] text-destructive" title={state.error}>
                      {cleanScanError(state.error)}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function ImportSummaryView({
  importState,
  results,
}: {
  importState: LoraScanImportState;
  results: LoraScanResultItem[];
}) {
  const { t } = useI18n();
  const bySha = useMemo(() => {
    const map = new Map<string, LoraScanResultItem>();
    for (const item of results) {
      if (item.sha256) map.set(item.sha256, item);
    }
    return map;
  }, [results]);

  const cancelled = importState.status === "cancelled";
  const errored = importState.status === "error";
  const hasFailures = importState.failed > 0;
  const title = cancelled
    ? t("loraScan.import.cancelledTitle")
    : errored
      ? t("loraScan.import.failedTitle")
      : hasFailures
        ? t("loraScan.import.partialTitle")
        : t("loraScan.import.doneTitle");
  const sub = cancelled
    ? t("loraScan.import.cancelledSub")
    : errored
      ? cleanScanError(importState.error) || t("loraScan.import.partialSub")
      : hasFailures
        ? t("loraScan.import.partialSub")
        : t("loraScan.import.doneSub");
  const tone = cancelled
    ? "border-hairline bg-parchment text-muted"
    : errored
      ? "border-destructive/25 bg-destructive-soft text-destructive"
      : hasFailures
        ? "border-gold-edge bg-gold-soft text-gold"
        : "border-accent-edge bg-accent-soft text-accent-ink";
  const Icon = cancelled ? Ban : errored ? AlertCircle : hasFailures ? AlertTriangle : CheckCircle2;
  const failedItems = importState.items.filter((it) => it.status === "failed");

  return (
    <div className="space-y-4">
      <div className="flex flex-col items-center px-4 pt-2 pb-1 text-center">
        <span className={`flex h-12 w-12 items-center justify-center rounded-full border ${tone}`}>
          <Icon size={22} />
        </span>
        <h3 className="t-display mt-3 text-[18px] text-ink">{title}</h3>
        <p className="mt-1 max-w-[460px] text-[12.5px] leading-relaxed text-muted">{sub}</p>
      </div>

      <div className="grid grid-cols-3 gap-2.5">
        {[
          { label: t("loraScan.import.added"), value: importState.done, tone: "text-accent-ink", dot: "bg-accent" },
          { label: t("loraScan.import.skipped"), value: importState.skipped, tone: "text-body", dot: "bg-line-active" },
          { label: t("loraScan.import.failed"), value: importState.failed, tone: "text-destructive", dot: "bg-destructive" },
        ].map((stat) => (
          <div key={stat.label} className="rounded-xl border border-hairline bg-card px-3 py-3.5 text-center">
            <div className={`t-display flex items-center justify-center gap-1.5 text-[22px] tabular-nums ${stat.tone}`}>
              <span className={`h-1.5 w-1.5 rounded-full ${stat.dot}`} />
              {stat.value}
            </div>
            <div className="mt-0.5 text-[11.5px] text-faint">{stat.label}</div>
          </div>
        ))}
      </div>

      {failedItems.length > 0 && (
        <div className="max-h-[min(28vh,210px)] overflow-y-auto rounded-xl border border-hairline bg-card">
          <div className="divide-y divide-line-soft">
            {failedItems.map((state) => {
              const source = bySha.get(state.sha256);
              const name =
                source?.modelName.trim() ||
                source?.versionName.trim() ||
                (source ? fileBaseName(source.relativePath) : state.sha256.slice(0, 12));
              return (
                <div key={state.sha256} className="flex items-start gap-2.5 px-3.5 py-2.5">
                  <AlertCircle size={13} className="mt-0.5 shrink-0 text-destructive" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[12.5px] font-medium text-ink" title={name}>
                      {name}
                    </p>
                    {state.error && (
                      <p className="mt-0.5 line-clamp-2 break-words text-[11.5px] text-destructive" title={state.error}>
                        {cleanScanError(state.error)}
                      </p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- dialog

interface LoraScanDialogProps {
  open: boolean;
  onClose: () => void;
  controller: LoraScanController;
  settings: AppSettings | null;
  /** Folder to prefill when opened from Settings (e.g. `<comfy>/loras`). */
  preferredDir?: string | null;
  onOpenShelf: () => void;
}

export function LoraScanDialog({
  open,
  onClose,
  controller,
  settings,
  preferredDir,
  onOpenShelf,
}: LoraScanDialogProps) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [dir, setDir] = useState(() => initialScanDir(settings));
  const [activeTab, setActiveTab] = useState<TabKey>("matched");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [groupBySubfolder, setGroupBySubfolder] = useState(false);
  const [mode, setMode] = useState<"browse" | "summary">("browse");
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [importCancelling, setImportCancelling] = useState(false);
  const dirTouchedRef = useRef(false);

  const scan = controller.scan;
  const importState = controller.importState;
  const scanning = scan?.status === "scanning";
  const importing = importState?.status === "running";
  const isDone = scan?.status === "done";
  const results = useMemo(() => scan?.results ?? [], [scan]);

  const defaultDir = useMemo(
    () => defaultScanDir(settings),
    [settings?.comfyui_models_dir],
  );

  // Settings arrive after first paint; fill the default once, never over a pick.
  useEffect(() => {
    if (!dirTouchedRef.current && !dir && defaultDir) setDir(defaultDir);
  }, [defaultDir, dir]);

  // Fresh scan / refreshed results: preselect every matched model.
  useEffect(() => {
    const s = controller.scan;
    if (!s || s.status !== "done") {
      setSelected(new Set());
      return;
    }
    setSelected(
      new Set(s.results.filter((r) => r.status === "matched").map((r) => r.sha256)),
    );
    setError(null);
  }, [controller.scanToken]);

  // Reset transient flags and restore the right screen when the dialog opens.
  useEffect(() => {
    if (!open) return;
    setStarting(false);
    setCancelling(false);
    setImportCancelling(false);
    setError(null);
    const preferred = preferredDir?.trim();
    if (preferred) {
      dirTouchedRef.current = true;
      setDir(preferred);
      rememberScanDir(preferred);
    }
    void controller.refreshState();
    const imp = controller.importState;
    const terminal =
      imp &&
      imp.total > 0 &&
      (imp.status === "cancelled" ||
        imp.status === "error" ||
        (imp.status === "done" && imp.failed > 0));
    setMode(terminal ? "summary" : "browse");
  }, [open]);

  useEffect(() => {
    if (!scanning) setCancelling(false);
  }, [scanning]);

  const counts = useMemo(() => {
    const matched = results.filter((r) => r.status === "matched");
    return {
      matched: matched.length,
      not_lora: results.filter((r) => r.status === "not_lora").length,
      already: results.filter((r) => r.status === "already").length,
      not_found: results.filter((r) => r.status === "not_found").length,
      duplicates: results.filter((r) => r.paths.length > 1).length,
      error: results.filter((r) => r.status === "error").length,
    } satisfies Record<TabKey, number>;
  }, [results]);

  const matchedResults = useMemo(
    () => results.filter((r) => r.status === "matched"),
    [results],
  );
  const visibleTabs = TAB_ORDER.filter((key) => counts[key] > 0);
  const currentTab: TabKey = visibleTabs.includes(activeTab)
    ? activeTab
    : (visibleTabs[0] ?? "matched");
  const tabItems = useMemo(() => {
    if (currentTab === "duplicates") return results.filter((r) => r.paths.length > 1);
    return results.filter((r) => r.status === currentTab);
  }, [results, currentTab]);

  const selectedCount = matchedResults.filter((r) => selected.has(r.sha256)).length;
  const allMatchedSelected =
    matchedResults.length > 0 && matchedResults.every((r) => selected.has(r.sha256));
  const totalSize = results.reduce((sum, r) => sum + (r.size || 0), 0);
  const scanningRoot = (scan?.dir || dir).trim();

  const chooseFolder = useCallback(async () => {
    try {
      const picked = await openFolderDialog({
        directory: true,
        multiple: false,
        title: t("loraScan.folder.pickTitle"),
        defaultPath: dir.trim() || undefined,
      });
      if (typeof picked === "string" && picked.trim()) {
        dirTouchedRef.current = true;
        setDir(picked);
        rememberScanDir(picked);
        setError(null);
      }
    } catch {
      /* cancelled picker or unavailable dialog plugin */
    }
  }, [dir, t]);

  const startScan = useCallback(async () => {
    const target = dir.trim();
    if (!target) {
      setError(t("loraScan.error.dirMissing"));
      return;
    }
    setError(null);
    setStarting(true);
    setMode("browse");
    setActiveTab("matched");
    setImportCancelling(false);
    rememberScanDir(target);
    try {
      await controller.startScan(target);
    } catch (e) {
      const raw = errorCode(e);
      const message = raw.includes("LORA_SCAN_DIR_MISSING")
        ? t("loraScan.error.dirMissing")
        : t("loraScan.error.generic");
      setError(message);
      toast(message, "error");
    } finally {
      setStarting(false);
    }
  }, [controller, dir, t, toast]);

  const toggleItem = useCallback((sha: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(sha)) next.delete(sha);
      else next.add(sha);
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(() => {
    if (allMatchedSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(matchedResults.map((r) => r.sha256)));
    }
  }, [allMatchedSelected, matchedResults]);

  const handleImport = useCallback(async () => {
    const root = (scan?.dir || dir).trim();
    const items = matchedResults
      .filter((r) => selected.has(r.sha256))
      .map((r) => toImportItem(root, r))
      .filter((x): x is LoraScanImportItem => x !== null);
    if (items.length === 0) return;
    setImportCancelling(false);
    setMode("browse");
    try {
      await controller.importItems(root, items, { groupBySubfolder, rootDir: root });
    } finally {
      setImportCancelling(false);
      setMode("summary");
    }
  }, [controller, dir, groupBySubfolder, matchedResults, scan?.dir, selected]);

  const handleRetryFailed = useCallback(async () => {
    const root = (scan?.dir || dir).trim();
    setImportCancelling(false);
    setMode("browse");
    try {
      await controller.retryFailed(root);
    } finally {
      setImportCancelling(false);
      setMode("summary");
    }
  }, [controller, dir, scan?.dir]);

  const handleCancelScan = useCallback(async () => {
    setCancelling(true);
    await controller.cancelScan();
  }, [controller]);

  const handleCancelImport = useCallback(async () => {
    setImportCancelling(true);
    await controller.cancelImport();
  }, [controller]);

  const handleOpenShelf = useCallback(() => {
    onClose();
    onOpenShelf();
  }, [onClose, onOpenShelf]);

  const showImporting = importing && importState !== null;
  const showSummary =
    !showImporting &&
    mode === "summary" &&
    importState !== null &&
    importState.total > 0 &&
    (importState.status === "done" ||
      importState.status === "cancelled" ||
      importState.status === "error");
  const compactFolder = isDone && !showImporting && !showSummary;
  const showResults = isDone && results.length > 0 && !showImporting && !showSummary;

  const progress = scan?.progress;
  const phase = progress?.phase ?? "enumerating";
  const phaseLabel =
    phase === "hashing"
      ? t("loraScan.phase.hashing")
      : phase === "lookup"
        ? t("loraScan.phase.lookup")
        : t("loraScan.phase.enumerating");
  const scanTotal = progress?.total ?? 0;
  const scanCurrent = progress?.current ?? 0;
  const scanPercent =
    phase === "enumerating" || scanTotal <= 0
      ? null
      : Math.min(100, (scanCurrent / scanTotal) * 100);

  const folderPickerDisabled = scanning || starting || importing;

  return (
    <Dialog open={open} onClose={onClose} labelledBy="lora-scan-title" width={830}>
      <div className="flex max-h-[88vh] flex-col">
        <header className="flex shrink-0 items-start gap-3.5 px-7 pt-6 pb-4">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-hairline bg-parchment text-ink">
            <FolderSearch size={18} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="lora-scan-title" className="t-display text-[19px] text-ink">
              {t("loraScan.title")}
            </h2>
            <p className="mt-1 max-w-[600px] text-[12.5px] leading-relaxed text-faint">
              {t("loraScan.subtitle")}
            </p>
          </div>
          <div className="-mt-1 -mr-1">
            <DialogCloseButton onClose={onClose} label={t("loraScan.close")} />
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-7 pb-5">
          {showImporting && importState ? (
            <ImportProgressView importState={importState} results={results} />
          ) : showSummary && importState ? (
            <ImportSummaryView importState={importState} results={results} />
          ) : (
            <>
              {compactFolder ? (
                <>
                <div className="rounded-xl border border-hairline bg-card px-3 py-2">
                  <div className="flex items-center gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg bg-parchment px-3 py-2 font-mono text-[11.5px] text-body">
                      <Folder size={12.5} className="shrink-0 text-faint" />
                      <span className="truncate select-text" title={dir}>
                        {dir}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn-ghost press h-8 shrink-0 cursor-pointer px-3 text-[12px]"
                      onClick={() => void chooseFolder()}
                      disabled={folderPickerDisabled}
                    >
                      <FolderUp size={13.5} />
                      {t("loraScan.folder.choose")}
                    </button>
                    <button
                      type="button"
                      className="btn-primary press h-8 shrink-0 cursor-pointer px-3.5 text-[12px]"
                      onClick={() => void startScan()}
                      disabled={!dir.trim() || folderPickerDisabled}
                    >
                      {starting ? (
                        <Loader2 size={13} className="spin" />
                      ) : (
                        <RefreshCw size={13} />
                      )}
                      {t("loraScan.rescan")}
                    </button>
                  </div>
                </div>
                {error && (
                  <p
                    role="alert"
                    className="anim-fade mt-2 rounded-lg bg-destructive-soft px-3 py-2 text-[12px] text-destructive"
                  >
                    {error}
                  </p>
                )}
                </>
              ) : (
                <section className="rounded-2xl border border-hairline bg-card p-4">
                  <h3 className="t-section">{t("loraScan.folder.label")}</h3>
                  <div className="mt-2.5 flex items-center gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl bg-parchment px-3.5 py-2.5 font-mono text-[11.5px] text-body">
                      {dir.trim() ? (
                        <span className="truncate select-text" title={dir}>
                          {dir}
                        </span>
                      ) : (
                        <span className="text-faint">{t("loraScan.folder.empty")}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn-ghost press h-9 shrink-0 cursor-pointer px-3.5 text-[12.5px]"
                      onClick={() => void chooseFolder()}
                      disabled={folderPickerDisabled}
                    >
                      <FolderUp size={14.5} />
                      {t("loraScan.folder.choose")}
                    </button>
                    <button
                      type="button"
                      className="btn-primary press h-9 shrink-0 cursor-pointer px-4 text-[12.5px]"
                      onClick={() => void startScan()}
                      disabled={!dir.trim() || folderPickerDisabled}
                    >
                      {starting ? (
                        <Loader2 size={14} className="spin" />
                      ) : (
                        <ScanSearch size={14.5} />
                      )}
                      {scan?.status === "done" ? t("loraScan.rescan") : t("loraScan.scan")}
                    </button>
                  </div>
                  <p className="mt-2.5 flex items-start gap-1.5 text-[11.5px] leading-snug text-faint">
                    <ShieldCheck size={13} className="mt-px shrink-0" />
                    <span>{t("loraScan.folder.hint")}</span>
                  </p>
                  {error && (
                    <p
                      role="alert"
                      className="mt-2.5 rounded-lg bg-destructive-soft px-3 py-2 text-[12px] text-destructive"
                    >
                      {error}
                    </p>
                  )}
                </section>
              )}

              {scanning && (
                <section className="anim-fade mt-3 rounded-2xl border border-hairline bg-card p-5">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-hairline bg-parchment text-ink">
                        <Loader2 size={16} className="spin" />
                      </span>
                      <div className="min-w-0">
                        <h3 className="t-display text-[15px] text-ink" role="status">
                          {phaseLabel}
                        </h3>
                        <p className="mt-0.5 truncate text-[12px] text-faint">
                          {scanningRoot || dir}
                        </p>
                      </div>
                    </div>
                    {scanTotal > 0 && (
                      <span className="shrink-0 pt-1 text-[12.5px] font-semibold text-body tabular-nums">
                        {phase === "lookup"
                          ? `${scanCurrent} / ${scanTotal}`
                          : `${Math.round(scanPercent ?? 0)}%`}
                      </span>
                    )}
                  </div>
                  <div className="mt-4">
                    <ProgressBar value={scanPercent} label={phaseLabel} />
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-[12px]">
                    {phase === "lookup" ? (
                      <>
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-accent-edge bg-accent-soft px-2.5 py-1 text-[11.5px] font-medium text-accent-ink tabular-nums">
                          <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden />
                          {t("loraScan.progress.found", { n: progress?.found ?? 0 })}
                        </span>
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-parchment px-2.5 py-1 text-[11.5px] font-medium text-muted tabular-nums">
                          <span className="h-1.5 w-1.5 rounded-full bg-line-active" aria-hidden />
                          {t("loraScan.progress.notFound", { n: progress?.notFound ?? 0 })}
                        </span>
                      </>
                    ) : phase === "hashing" ? (
                      <span className="text-[12px] text-faint tabular-nums">
                        {t("loraScan.progress.hashingFiles", {
                          current: scanCurrent,
                          total: scanTotal,
                        })}
                      </span>
                    ) : null}
                  </div>
                  {progress?.currentFile && (
                    <p
                      className="mt-2 truncate font-mono text-[11px] text-faint"
                      title={progress.currentFile}
                    >
                      {progress.currentFile}
                    </p>
                  )}
                  <div className="mt-4 flex items-center justify-between gap-3 border-t border-line-soft pt-3.5">
                    <p className="text-[12px] leading-snug text-faint">
                      {t("loraScan.scanningHint")}
                    </p>
                    <button
                      type="button"
                      className="btn-ghost press h-8 shrink-0 cursor-pointer px-3.5 text-[12.5px]"
                      onClick={() => void handleCancelScan()}
                      disabled={cancelling}
                    >
                      {cancelling ? (
                        <Loader2 size={13} className="spin" />
                      ) : (
                        <X size={13} />
                      )}
                      {cancelling ? t("loraScan.cancelling") : t("loraScan.cancelScan")}
                    </button>
                  </div>
                </section>
              )}

              {!scanning && scan?.status === "cancelled" && (
                <div className="anim-fade mt-3 flex items-center gap-2.5 rounded-xl border border-hairline bg-parchment/70 px-4 py-3 text-[12.5px] text-muted">
                  <Ban size={15} className="shrink-0" />
                  <span>{t("loraScan.phase.cancelled")}</span>
                </div>
              )}

              {!scanning && scan?.status === "error" && (
                <div
                  role="alert"
                  className="anim-fade mt-3 flex items-start gap-2.5 rounded-xl border border-destructive/20 bg-destructive-soft px-4 py-3 text-[12.5px] text-destructive"
                >
                  <AlertCircle size={15} className="mt-px shrink-0" />
                  <span className="break-words">
                    {cleanScanError(scan?.error) || t("loraScan.phase.error")}
                  </span>
                </div>
              )}

              {isDone && results.length === 0 && (
                <div className="anim-fade mt-3 flex flex-col items-center rounded-2xl border border-hairline bg-card px-6 py-8 text-center">
                  <span className="flex h-11 w-11 items-center justify-center rounded-full border border-hairline bg-parchment text-faint">
                    <SearchX size={19} />
                  </span>
                  <h3 className="t-display mt-3 text-[16px] text-ink">{t("loraScan.empty.title")}</h3>
                  <p className="mt-1.5 max-w-[430px] text-[12.5px] leading-relaxed text-muted">
                    {t("loraScan.empty.sub")}
                  </p>
                </div>
              )}

              {showResults && (
                <section className="anim-fade mt-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="text-[12px] text-faint">
                      {t("loraScan.summary.line", {
                        files: results.length,
                        size: formatBytes(totalSize),
                        ready: counts.matched,
                      })}
                    </p>
                  </div>

                  <div
                    role="tablist"
                    aria-label={t("loraScan.title")}
                    className="mt-2.5 flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                  >
                    {visibleTabs.map((key) => {
                      const meta = TAB_META[key];
                      const Icon = meta.icon;
                      const active = currentTab === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => setActiveTab(key)}
                          className={`press flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-colors ${
                            active
                              ? "bg-ink text-on-ink"
                              : "border border-hairline bg-card text-body hover:bg-parchment"
                          }`}
                        >
                          <Icon size={12.5} className={active ? "opacity-80" : meta.tone} />
                          <span>{t(meta.label)}</span>
                          <span
                            className={`text-[11px] font-semibold tabular-nums ${
                              active ? "opacity-70" : "text-faint"
                            }`}
                          >
                            {counts[key]}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {(currentTab === "error" || currentTab === "not_found") && (
                    <div className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-hairline bg-parchment/60 px-3.5 py-2.5">
                      <p className="text-[12px] leading-snug text-muted">
                        {t(
                          currentTab === "error"
                            ? "loraScan.retryHint.error"
                            : "loraScan.retryHint.not_found",
                        )}
                      </p>
                      <button
                        type="button"
                        className="btn-ghost press h-7 shrink-0 cursor-pointer px-3 text-[12px]"
                        onClick={() => void startScan()}
                        disabled={starting || scanning || importing}
                      >
                        {starting ? (
                          <Loader2 size={12} className="spin" />
                        ) : (
                          <RefreshCw size={12} />
                        )}
                        {t("loraScan.retry")}
                      </button>
                    </div>
                  )}

                  <div
                    role="tabpanel"
                    className="mt-3 max-h-[min(40vh,330px)] overflow-y-auto rounded-xl border border-hairline bg-card"
                  >
                    <div className="divide-y divide-line-soft">
                      {tabItems.map((item) => (
                        <ResultRow
                          key={`${item.sha256 || "err"}:${item.relativePath}`}
                          item={item}
                          tab={currentTab}
                          checked={item.status === "matched" && selected.has(item.sha256)}
                          onToggle={toggleItem}
                        />
                      ))}
                    </div>
                  </div>
                </section>
              )}
            </>
          )}
        </div>

        {showImporting && importState && (
          <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-hairline px-7 py-4">
            <p className="text-[12px] leading-snug text-faint">
              {importCancelling ? t("loraScan.import.cancelling") : ""}
            </p>
            <button
              type="button"
              className="btn-ghost press h-8 shrink-0 cursor-pointer px-3.5 text-[12.5px]"
              onClick={() => void handleCancelImport()}
              disabled={importCancelling}
            >
              <Square size={12} />
              {t("loraScan.cancelImport")}
            </button>
          </footer>
        )}

        {showSummary && importState && (
          <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-hairline px-7 py-4">
            <div>
              {isDone && (
                <button
                  type="button"
                  className="btn-ghost press h-9 cursor-pointer"
                  onClick={() => setMode("browse")}
                >
                  <ArrowLeft size={14.5} />
                  {t("loraScan.backToResults")}
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {importState.failed > 0 && (
                <button
                  type="button"
                  className="btn-ghost press h-9 cursor-pointer"
                  onClick={() => void handleRetryFailed()}
                >
                  <RotateCcw size={14} />
                  {t("loraScan.retryFailed")}
                </button>
              )}
              <button
                type="button"
                className="btn-primary press cursor-pointer"
                onClick={handleOpenShelf}
              >
                <Library size={14.5} />
                {t("loraScan.openShelf")}
              </button>
            </div>
          </footer>
        )}

        {showResults && (
          <footer className="shrink-0 border-t border-hairline px-7 py-4">
            <button
              type="button"
              role="checkbox"
              aria-checked={groupBySubfolder}
              onClick={() => setGroupBySubfolder((v) => !v)}
              className="flex cursor-pointer items-start gap-2.5 text-left"
            >
              <span
                className={`mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[6px] border transition-colors ${
                  groupBySubfolder
                    ? "border-ink bg-ink text-on-ink"
                    : "border-line-active bg-card text-transparent"
                }`}
              >
                <Check size={12} strokeWidth={3} />
              </span>
              <span>
                <span className="block text-[12.5px] font-medium text-ink">
                  {t("loraScan.groupBySubfolder")}
                </span>
                <span className="mt-0.5 block text-[11.5px] leading-snug text-faint">
                  {t("loraScan.groupBySubfolder.hint")}
                </span>
              </span>
            </button>
            <div className="mt-3.5 flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  className="btn-ghost press h-8 shrink-0 cursor-pointer px-3.5 text-[12px]"
                  onClick={toggleSelectAll}
                  disabled={matchedResults.length === 0}
                >
                  {allMatchedSelected ? t("loraScan.clearSelection") : t("loraScan.selectAll")}
                </button>
                <span className="truncate text-[12px] text-faint tabular-nums">
                  {t("loraScan.selected", { n: selectedCount })}
                </span>
              </div>
              <button
                type="button"
                className="btn-primary press shrink-0 cursor-pointer"
                onClick={() => void handleImport()}
                disabled={selectedCount === 0}
              >
                <Sparkles size={14.5} />
                {t("loraScan.importSelected", { n: selectedCount })}
              </button>
            </div>
          </footer>
        )}
      </div>
    </Dialog>
  );
}
