import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { RefObject } from "react";
import { animate, stagger, utils } from "animejs";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileText,
  FolderOpen,
  Footprints,
  Frown,
  Gauge,
  Heart,
  ImageOff,
  Images,
  Info,
  Laugh,
  Layers,
  Library,
  Loader2,
  MessageCircle,
  Palette,
  Pause,
  Play,
  Plus,
  Repeat,
  Search,
  SlidersHorizontal,
  Sparkles,
  ThumbsUp,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useI18n, type DictKey } from "../i18n";
import { api } from "../lib/api";
import type { BuzzReaction } from "../lib/civitaiAccount";
import {
  downloadErrorKey,
  downloadStatusKey,
  downloadTargetDir,
  formatBytes,
  isActiveStatus,
  isLoraKind,
  type DownloadRequest,
  type DownloadTask,
} from "../lib/downloads";
import {
  browseApi,
  compactCount,
  imageAssetKey,
  type BrowseDomain,
  type BrowseImage,
  type BrowseImageDetail,
  type BrowseModel,
  type BrowseModelDetail,
  type BrowseModelFile,
  type BrowseModelVersion,
  type BrowsePaidAccess,
  type BrowseWorkflow,
} from "../lib/civitaiBrowse";
import { CivitaiGallery } from "./CivitaiGallery";
import { CivitaiUserProfile } from "./CivitaiUserProfile";
import { LoraShelfMark } from "./LoraShelfMark";
import {
  lookupModelVersionShelf,
  lookupVersionShelf,
  useLoraShelfIndex,
} from "../lib/loraShelfIndex";
import { SavePathPicker } from "./SavePathPicker";
import { ResourceList } from "./ResourceMenu";
import { useToast } from "./Toasts";

export type BrowseAddState = "idle" | "loading" | "added" | "inShelf" | "error";

export type BrowseTarget =
  | { kind: "image"; item: BrowseImage }
  | { kind: "model"; item: BrowseModel };

interface DetailBaseProps {
  target: BrowseTarget;
  domain: BrowseDomain;
  addState: BrowseAddState;
  /** Highest nsfwLevel allowed in the model gallery (1 safe … 999 all). */
  maxNsfw: number;
  /** Reaction maps shared with the wall, keyed `image:<id>` / `post:<id>`. */
  reactions: Record<string, BuzzReaction | null>;
  reactionBusy: Record<string, boolean>;
  heartDeltas: Record<string, number>;
  onReactImage: (imageId: number, reaction: BuzzReaction) => void;
  /** For a model, the chosen version id overrides the feed's default. */
  onAdd: (versionId?: number | null) => void;
  /** Opens the full in-app image detail from a model carousel slide. */
  onOpenImage: (image: BrowseImage) => void;
  /** Opens a resource's CivitAI model page as the in-app model card. */
  onOpenModelInApp: (url: string) => void;
  /** True while another detail card is stacked above this one. */
  suspended?: boolean;
  onClose: () => void;
  /** A tag chip was clicked: close the card and search the feed by it. */
  onSelectTag: (tag: string) => void;
  /** List navigation for the image wall (model galleries move on their own). */
  onPrev: () => void;
  onNext: () => void;
  hasPrev: boolean;
  hasNext: boolean;
}

interface DownloadDetailProps {
  /** Live download queue shared with the Explore header popover. */
  tasks: DownloadTask[];
  onDownload: (input: DownloadRequest) => Promise<void>;
  onPauseDownload: (id: string) => void;
  onResumeDownload: (id: string) => void;
  onCancelDownload: (id: string) => void;
  onClearDownload: (id: string) => void;
  onRevealDownload: (path: string) => void;
  /** Whether finished loras are added to the LoraShelf automatically. */
  autoAddLora: boolean;
  /** Custom subfolders per base model folder (`loras` → `KREA2/styles`). */
  downloadSubfolders: Record<string, string>;
  onChangeDownloadSubfolder: (baseDir: string, subpath: string) => Promise<void>;
  onOpenComfySettings?: () => void;
}

type CivitaiDetailProps = DetailBaseProps & DownloadDetailProps;

const EASE = [0.32, 0.72, 0, 1] as const;

/** Filled Action Blue is the one primary action in the gallery. On the dark
 *  wall the accent is Sky Link Blue, so the label is near-black rather than
 *  white — the same contrast trick the app uses on `bg-ink` buttons. */
const PRIMARY =
  "flex h-10 w-full items-center justify-center gap-2 rounded-full bg-action text-[13px] text-white transition-[background-color,transform] duration-200 hover:bg-action/90 active:scale-[0.98] disabled:cursor-default disabled:opacity-70";

/** Quiet Action Blue companion to the filled primary action: acquiring the
 *  model file is a secondary offer next to saving the card to LoraShelf. */
const DOWNLOAD_BTN =
  "flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-full border border-action/30 bg-action/[0.08] text-[13px] font-medium text-action transition-[background-color,border-color,transform] duration-200 hover:border-action/45 hover:bg-action/[0.13] active:scale-[0.98] disabled:cursor-default disabled:opacity-70";

const SMALL_ICON_BTN =
  "press flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full border border-hairline bg-card/70 text-muted transition-colors hover:border-line-hover hover:text-ink";

function initials(name: string): string {
  const clean = name.replace(/[^a-zA-Z0-9а-яА-Я]/g, "");
  return (clean.slice(0, 2) || "Ci").toUpperCase();
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="border-t border-line-soft px-5 py-4 first:border-t-0">
      <div className="mb-2.5 flex min-h-6 items-center justify-between gap-3">
        <h3 className="t-section">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function Stat({
  icon: Icon,
  value,
  label,
}: {
  icon: LucideIcon;
  value: number;
  label: string;
}) {
  return (
    <span
      className="inline-flex items-center gap-1.5 text-[12px] tabular-nums text-muted"
      title={label}
    >
      <Icon size={13.5} strokeWidth={2} className="text-faint" aria-hidden />
      {compactCount(value)}
    </span>
  );
}

/** Integer formatters are cached per language: model training values are
 *  displayed the way the site prints them (3,000 / 3 000) with tabular digits. */
const INTEGER_FORMATTERS: Record<string, Intl.NumberFormat> = {
  en: new Intl.NumberFormat("en-US"),
  ru: new Intl.NumberFormat("ru-RU"),
};

/** The backend keeps CivitAI's English settings labels in `k`; known rows
 *  get a localized name while any newer/unknown setting falls through as-is. */
const TIP_LABEL_KEYS: Record<string, DictKey> = {
  strength: "browse.detail.tip.strength",
  "clip skip": "browse.detail.tip.clipSkip",
  vae: "browse.detail.tip.vae",
  perception: "browse.detail.tip.perception",
  precision: "browse.detail.tip.precision",
  character: "browse.detail.tip.character",
  velocity: "browse.detail.tip.velocity",
  "velocity (full)": "browse.detail.tip.velocityFull",
};

function tipIcon(label: string): LucideIcon {
  const key = label.trim().toLowerCase();
  if (key === "strength") return Gauge;
  if (key === "clip skip") return Layers;
  if (key === "vae") return Palette;
  if (key === "velocity" || key === "velocity (full)") return Zap;
  if (key === "perception" || key === "precision" || key === "character") {
    return Sparkles;
  }
  return SlidersHorizontal;
}

interface FactRow {
  key: string;
  icon: LucideIcon;
  label: string;
  value: string;
  /** Quiet Action Blue emphasis for the one row users act on (strength). */
  accent?: boolean;
}

/** Hairline-divided key/value card used for the version's Training and
 *  Usage tips facts: quiet label left, tabular value right, no drop shadow. */
function FactRows({ rows }: { rows: FactRow[] }) {
  return (
    <ul className="divide-y divide-line-soft overflow-hidden rounded-[14px] border border-hairline bg-canvas/40">
      {rows.map((row) => {
        const Icon = row.icon;
        return (
          <li key={row.key} className="flex items-center gap-2.5 px-3 py-2">
            <span
              aria-hidden
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] border ${
                row.accent
                  ? "border-action/20 bg-action/[0.08] text-action"
                  : "border-hairline bg-card text-muted"
              }`}
            >
              <Icon size={12.5} strokeWidth={1.9} />
            </span>
            <span className="shrink-0 text-[12px] text-muted">{row.label}</span>
            <span
              title={row.value}
              className="ml-auto min-w-0 text-right text-[12.5px] leading-snug font-semibold tracking-[-0.01em] break-words text-ink tabular-nums select-text"
            >
              {row.value}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** Clickable tag chips: picking one closes the card and puts the tag into
 *  the feed's search, so the wall refills with that tag's cards. */
function TagChips({
  tags,
  onSelectTag,
}: {
  tags: string[];
  onSelectTag: (tag: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap gap-1.5">
      {tags.map((tag) => (
        <button
          key={tag}
          type="button"
          onClick={() => onSelectTag(tag)}
          title={t("browse.tag.pick", { tag })}
          aria-label={t("browse.tag.pick", { tag })}
          className="press cursor-pointer rounded-full border border-hairline bg-canvas/40 px-2.5 py-1 text-[11.5px] text-muted transition-[background-color,color,border-color,transform] duration-200 hover:border-action/50 hover:bg-action/10 hover:text-action active:scale-95"
        >
          {tag}
        </button>
      ))}
    </div>
  );
}

/** Four pill reactions in a single quiet row. The active one takes the Action
 *  Blue tint; everything else stays a hairline chip so the photography above
 *  remains the loudest thing on screen. */
function ReactionBar({
  reaction,
  busy,
  onReact,
}: {
  reaction: BuzzReaction | null;
  busy: boolean;
  onReact: (reaction: BuzzReaction) => void;
}) {
  const { t } = useI18n();
  const options: { value: BuzzReaction; icon: LucideIcon; label: string }[] = [
    { value: "Like", icon: ThumbsUp, label: t("account.reaction.like") },
    { value: "Heart", icon: Heart, label: t("account.reaction.heart") },
    { value: "Laugh", icon: Laugh, label: t("account.reaction.laugh") },
    { value: "Cry", icon: Frown, label: t("account.reaction.cry") },
  ];
  return (
    <div className="grid grid-cols-4 gap-1.5" role="group" aria-label={t("account.reaction.hint")}>
      {options.map(({ value, icon: Icon, label }) => {
        const active = reaction === value;
        return (
          <button
            key={value}
            type="button"
            onClick={() => onReact(value)}
            disabled={busy}
            aria-pressed={active}
            aria-label={label}
            title={label}
            className={`flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full border text-[11.5px] font-semibold transition-[background-color,border-color,color,transform] duration-200 active:scale-95 disabled:cursor-default disabled:opacity-60 ${
              active
                ? "border-action/40 bg-action/12 text-action"
                : "border-hairline bg-card/60 text-muted hover:border-line-hover hover:bg-parchment hover:text-ink"
            }`}
          >
            {busy && active ? (
              <Loader2 size={13} className="spin" />
            ) : (
              <Icon
                size={13.5}
                strokeWidth={2.1}
                fill={active && (value === "Heart" || value === "Like") ? "currentColor" : "none"}
              />
            )}
            <span className="hidden sm:inline">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

function Lines({ n = 3 }: { n?: number }) {
  return (
    <div className="space-y-2" aria-hidden>
      {Array.from({ length: n }).map((_, i) => (
        <div
          key={i}
          className="browse-skeleton h-3 rounded-full"
          style={{ width: i === n - 1 ? "62%" : "100%" }}
        />
      ))}
    </div>
  );
}

/** The webview's clipboard can be locked down; the Rust side is the fallback
 *  the rest of the app already trusts. */
async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    await api.copyText(text).catch(() => undefined);
  }
}

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [done, setDone] = useState(false);

  const copy = async () => {
    await copyToClipboard(text);
    setDone(true);
    toast(t("browse.detail.copied"));
    window.setTimeout(() => setDone(false), 1600);
  };

  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label={t("browse.detail.copy")}
      title={t("browse.detail.copy")}
      className="press flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-hairline bg-card/60 text-muted transition-colors hover:border-line-hover hover:text-ink"
    >
      {done ? (
        <Check size={13} strokeWidth={2.6} className="text-action" />
      ) : (
        <Copy size={13} />
      )}
    </button>
  );
}

/** The workflow block PromptShelf cards already have, minus the download: the
 *  graph lives on CivitAI, so Explore copies the JSON instead of archiving it.
 *  The summary (engine, node count, node classes) is the same shape an imported
 *  card shows, so a graph reads the same in both rooms. */
function WorkflowBlock({ workflow }: { workflow: BrowseWorkflow }) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [done, setDone] = useState(false);

  const copy = async () => {
    await copyToClipboard(workflow.json);
    setDone(true);
    toast(t("browse.detail.workflowCopied"));
    window.setTimeout(() => setDone(false), 1600);
  };

  return (
    <Section title={t("browse.detail.workflow")}>
      <div className="overflow-hidden rounded-xl border border-hairline bg-parchment">
        <div className="flex items-center gap-3 px-3.5 pt-3.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-hairline bg-card text-action">
            <Workflow size={16} strokeWidth={1.7} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-1.5 text-[12.5px]">
              <span className="font-medium text-ink">{workflow.engine}</span>
              <span className="text-faint">·</span>
              <span className="text-muted">
                {t("detail.workflow.nodes", { n: workflow.node_count })}
              </span>
              {workflow.group_count > 0 && (
                <>
                  <span className="text-faint">·</span>
                  <span className="text-muted">
                    {t("detail.workflow.groups", { n: workflow.group_count })}
                  </span>
                </>
              )}
            </div>
            <div className="mt-0.5 text-[11px] text-faint">
              {t("browse.detail.workflowHint")}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void copy()}
            title={t("browse.detail.workflowCopy")}
            aria-label={t("browse.detail.workflowCopy")}
            className="press flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-card pr-2.5 pl-2 text-[11.5px] font-medium whitespace-nowrap text-ink transition-colors hover:border-line-hover"
          >
            {done ? (
              <Check size={12.5} strokeWidth={2.6} className="text-leaf-icon" />
            ) : (
              <Copy size={12.5} className="text-muted" />
            )}
            <span>
              {done
                ? t("browse.detail.workflowCopiedShort")
                : t("browse.detail.workflowCopy")}
            </span>
          </button>
        </div>
        {workflow.node_types.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-3.5 pt-3 pb-3.5">
            {workflow.node_types.map((node) => (
              <span
                key={node.name}
                title={`${node.name}: ${node.count}`}
                className="flex items-center gap-1.5 rounded-full border border-hairline bg-card py-0.5 pr-1 pl-2 text-[11px] text-body"
              >
                <span className="max-w-[160px] truncate">{node.name}</span>
                <span className="rounded-full bg-parchment px-1.5 text-[10px] leading-[15px] tabular-nums text-faint">
                  {node.count}
                </span>
              </span>
            ))}
          </div>
        )}
      </div>
    </Section>
  );
}

function AddButton({
  state,
  shelf,
  label,
  onAdd,
}: {
  state: BrowseAddState;
  /** Exact shelf state for the shown version once the shelf index knows it. */
  shelf?: "downloaded" | "inShelf" | null;
  label: string;
  onAdd: () => void;
}) {
  const { t } = useI18n();
  // Already in LoraShelf: the primary add button gives way to a quiet status
  // pill — leaf green when the file is downloaded, Action Blue when it is not
  // (still in the shelf, just not on disk yet).
  if (
    (shelf || state === "inShelf") &&
    state !== "loading" &&
    state !== "added" &&
    state !== "error"
  ) {
    const downloaded = shelf === "downloaded";
    const hint = downloaded
      ? t("lora.shelf.downloaded.hint")
      : t("lora.shelf.inShelf.hint");
    return (
      <div
        role="status"
        title={hint}
        aria-label={hint}
        className={`flex h-10 w-full items-center justify-center gap-2 rounded-full border text-[13px] ${
          downloaded
            ? "border-leaf-edge bg-leaf-soft font-semibold text-leaf-strong"
            : "border-action/25 bg-action/[0.08] font-medium text-action"
        }`}
      >
        {downloaded ? (
          <Check size={15} strokeWidth={2.8} aria-hidden />
        ) : (
          <Library size={15} strokeWidth={2.1} aria-hidden />
        )}
        {shelf
          ? t(downloaded ? "lora.shelf.downloaded" : "lora.shelf.notDownloaded")
          : t("browse.inShelf")}
      </div>
    );
  }
  const text =
    state === "loading"
      ? t("browse.adding")
      : state === "added"
        ? t("browse.added")
        : state === "error"
          ? t("browse.addFailed")
          : label;
  const settled = state === "added";
  return (
    <button
      type="button"
      onClick={onAdd}
      disabled={state === "loading" || settled}
      className={PRIMARY}
    >
      {state === "loading" ? (
        <Loader2 size={15} className="spin" />
      ) : settled ? (
        <Check size={15} strokeWidth={2.8} />
      ) : (
        <Plus size={15} strokeWidth={2.4} />
      )}
      {text}
    </button>
  );
}

/** Progress / result card for the active version's download in the model
 *  footer: a hairline card with the progress bar and pause/resume/cancel. */
function ModelDownloadCard({
  task,
  onPause,
  onResume,
  onCancel,
  onClear,
  onReveal,
}: {
  task: DownloadTask;
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
  onClear: () => void;
  onReveal: () => void;
}) {
  const { t } = useI18n();
  const active = isActiveStatus(task.status);
  const completed = task.status === "completed";
  const failed = task.status === "failed";
  const cancelled = task.status === "cancelled";
  const pct =
    task.total_bytes > 0
      ? Math.min(100, Math.max(0, (task.downloaded_bytes / task.total_bytes) * 100))
      : 0;
  const statusText = t(downloadStatusKey(task.status));
  return (
    <div className="rounded-[16px] border border-hairline bg-canvas/40 px-3.5 py-3">
      <div className="flex items-start gap-2.5">
        <span
          className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-hairline bg-card ${
            completed
              ? "text-leaf-icon"
              : failed
                ? "text-gold"
                : task.status === "paused"
                  ? "text-gold"
                  : "text-action"
          }`}
        >
          {completed ? (
            <Check size={14} strokeWidth={2.8} />
          ) : failed ? (
            <AlertCircle size={14} />
          ) : task.status === "paused" ? (
            <Pause size={13} />
          ) : cancelled ? (
            <X size={13} className="text-faint" />
          ) : task.status === "queued" ? (
            <Loader2 size={14} className="spin" />
          ) : (
            <Download size={14} />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[12.5px] font-semibold text-ink" title={task.file_name}>
            {statusText}
          </p>
          <p className="mt-0.5 truncate text-[11px] leading-relaxed text-muted">
            {failed ? (
              t(downloadErrorKey(task.error))
            ) : active ? (
              t("browse.download.progress", {
                done: formatBytes(task.downloaded_bytes),
                total: task.total_bytes > 0 ? formatBytes(task.total_bytes) : "…",
              })
            ) : (
              <span title={task.file_name}>{task.file_name}</span>
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {(task.status === "downloading" || task.status === "queued") && (
            <>
              <button
                type="button"
                onClick={onPause}
                aria-label={t("downloads.pause")}
                title={t("downloads.pause")}
                className={SMALL_ICON_BTN}
              >
                <Pause size={12.5} />
              </button>
              <button
                type="button"
                onClick={onCancel}
                aria-label={t("downloads.cancel")}
                title={t("downloads.cancel")}
                className={SMALL_ICON_BTN}
              >
                <X size={13} />
              </button>
            </>
          )}
          {task.status === "paused" && (
            <>
              <button
                type="button"
                onClick={onResume}
                aria-label={t("downloads.resume")}
                title={t("downloads.resume")}
                className={SMALL_ICON_BTN}
              >
                <Play size={12.5} />
              </button>
              <button
                type="button"
                onClick={onCancel}
                aria-label={t("downloads.cancel")}
                title={t("downloads.cancel")}
                className={SMALL_ICON_BTN}
              >
                <X size={13} />
              </button>
            </>
          )}
          {completed && (
            <button
              type="button"
              onClick={onReveal}
              aria-label={t("browse.download.reveal")}
              title={t("browse.download.reveal")}
              className={SMALL_ICON_BTN}
            >
              <FolderOpen size={13} />
            </button>
          )}
          {(failed || cancelled) && (
            <button
              type="button"
              onClick={onClear}
              aria-label={t("downloads.dismiss")}
              title={t("downloads.dismiss")}
              className={SMALL_ICON_BTN}
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {active && (
        <>
          <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-parchment">
            <div
              className={`h-full rounded-full transition-[width] duration-200 ease-out ${
                task.status === "paused" ? "bg-gold" : "bg-action"
              }`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <p className="mt-1.5 flex items-center justify-between gap-2 text-[10.5px] tabular-nums text-faint">
            <span>{t("browse.download.target", { dir: task.target_subdir })}</span>
            {task.total_bytes > 0 && <span>{Math.round(pct)}%</span>}
          </p>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- image

function ImageDetail({
  item,
  domain,
  addState,
  maxNsfw,
  reactions,
  reactionBusy,
  heartDeltas,
  onReactImage,
  onAdd,
  onOpenImage,
  onOpenModelInApp,
  suspended = false,
  boundaryRef,
  onClose,
  onSelectTag,
  onPrev,
  onNext,
  hasPrev,
  hasNext,
}: Omit<DetailBaseProps, "target"> & {
  item: BrowseImage;
  boundaryRef?: RefObject<HTMLElement>;
}) {
  const { t, formatDate } = useI18n();
  const { toast } = useToast();
  const reduce = useReducedMotion() ?? false;
  const reactionKey = `image:${item.id}`;
  const myReaction = reactions[reactionKey] ?? null;
  const heartDelta = heartDeltas[reactionKey] ?? 0;
  const busy = Boolean(reactionBusy[reactionKey]);
  const onReact = (reaction: BuzzReaction) => onReactImage(item.id, reaction);
  const [detail, setDetail] = useState<BrowseImageDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [showNegative, setShowNegative] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  const underlayRef = useRef<HTMLDivElement | null>(null);
  const authorButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasUserOpenRef = useRef(false);

  useEffect(() => {
    setUserOpen(false);
  }, [item.id]);

  useEffect(() => {
    const el = underlayRef.current;
    if (!el) return;
    if (userOpen) el.setAttribute("inert", "");
    else el.removeAttribute("inert");
  }, [userOpen]);

  useEffect(() => {
    if (wasUserOpenRef.current && !userOpen) {
      const button = authorButtonRef.current;
      if (button?.isConnected) button.focus({ preventScroll: true });
    }
    wasUserOpenRef.current = userOpen;
  }, [userOpen]);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setFailed(false);
    setShowNegative(false);
    browseApi
      .image(item.id, domain)
      .then((d) => {
        if (alive) setDetail(d);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [item.id, domain]);

  const image = detail?.image ?? item;
  const isVideo = image.media_type === "video";
  const stageSrc = isVideo
    ? image.thumbnail_url || image.display_url
    : image.display_url;
  // Opened by id alone (from a prompt card's CivitAI link) the item arrives
  // without media — hold the stage on a quiet loader instead of an empty src.
  const awaitingImage = !detail && !item.display_url && !failed;
  const prompt = detail?.prompt ?? "";
  const negative = detail?.negative_prompt ?? "";
  const resources = detail?.resources ?? [];
  const params = detail?.params ?? [];
  const tags = detail?.tags ?? [];
  const workflow = detail?.workflow ?? null;
  const pageUrl = detail?.page_url ?? `https://civitai.${domain}/images/${item.id}`;

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
      <div
        ref={underlayRef}
        aria-hidden={userOpen || undefined}
        className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row"
      >
        {/* photography first: a blurred copy of the render lights the stage, the
            sharp image stays contained and untouched. The stage is a parchment
            mat in the light theme and the near-black lightbox at night. */}
        <div className="browse-stage relative flex min-h-[34vh] min-w-0 flex-1 items-center justify-center overflow-hidden md:min-h-0">
          {stageSrc && (
            <img
              src={stageSrc}
              alt=""
              aria-hidden
              draggable={false}
              className="browse-stage-glow pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover blur-3xl"
            />
          )}
          {awaitingImage ? (
            <Loader2 size={22} className="relative animate-spin text-faint" aria-hidden />
          ) : isVideo ? (
            <video
              key={image.id}
              src={image.display_url}
              poster={image.thumbnail_url || undefined}
              controls
              autoPlay
              muted
              loop
              playsInline
              aria-label={prompt || `Civitai video ${image.id}`}
              className="browse-stage-photo relative max-h-full max-w-full object-contain"
            />
          ) : stageSrc ? (
            <motion.img
              key={image.id}
              src={image.display_url}
              alt={prompt || `Civitai image ${image.id}`}
              draggable={false}
              initial={reduce ? false : { opacity: 0, scale: 0.985 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.35, ease: EASE }}
              className="browse-stage-photo relative max-h-full max-w-full object-contain"
            />
          ) : (
            <ImageOff size={22} className="relative text-faint" aria-hidden />
          )}

          <button
            type="button"
            onClick={onPrev}
            disabled={!hasPrev}
            aria-label={t("browse.detail.prev")}
            className="browse-stage-pill absolute top-1/2 left-4 flex h-10 w-10 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,opacity,transform] duration-200 active:scale-95 disabled:pointer-events-none disabled:opacity-0"
          >
            <ChevronLeft size={19} />
          </button>
          <button
            type="button"
            onClick={onNext}
            disabled={!hasNext}
            aria-label={t("browse.detail.next")}
            className="browse-stage-pill absolute top-1/2 right-4 flex h-10 w-10 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,opacity,transform] duration-200 active:scale-95 disabled:pointer-events-none disabled:opacity-0"
          >
            <ChevronRight size={19} />
          </button>

          <div className="pointer-events-none absolute bottom-4 left-4 flex items-center gap-2">
            {image.width > 0 && image.height > 0 && (
              <span className="browse-stage-tag rounded-full px-2.5 py-1 text-[11px] font-medium">
                {image.width} × {image.height}
              </span>
            )}
            {image.nsfw && image.nsfw !== "None" && (
              <span className="browse-stage-tag rounded-full px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide">
                {image.nsfw}
              </span>
            )}
          </div>
        </div>

        <aside className="flex min-h-0 w-full shrink-0 flex-col border-t border-hairline bg-card md:w-[38%] md:min-w-[348px] md:max-w-[430px] md:border-t-0 md:border-l">
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line-soft px-5 py-4">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-action/12 text-[11px] font-bold text-action">
                {initials(image.username)}
              </span>
              <div className="min-w-0">
                {image.username ? (
                  <button
                    ref={authorButtonRef}
                    type="button"
                    onClick={() => setUserOpen(true)}
                    title={t("browse.profile.open", { name: image.username })}
                    className="press block max-w-full cursor-pointer truncate rounded-[6px] text-left text-[13px] font-semibold text-ink underline decoration-transparent decoration-2 underline-offset-[3px] outline-none transition-colors hover:text-action hover:decoration-action/50 focus-visible:text-action focus-visible:decoration-action/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
                  >
                    {t("browse.detail.by", { name: image.username })}
                  </button>
                ) : (
                  <p className="truncate text-[13px] font-semibold text-ink">
                    #{image.id}
                  </p>
                )}
                <p className="text-[11.5px] text-faint">
                  {image.created_at ? formatDate(image.created_at) : ""}
                  {image.base_model ? ` · ${image.base_model}` : ""}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={t("browse.detail.close")}
              className="press flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-hairline bg-card/60 text-muted transition-colors hover:border-line-hover hover:text-ink"
            >
              <X size={15} />
            </button>
          </header>

          <div className="flex shrink-0 items-center gap-4 border-b border-line-soft px-5 py-3">
            <Stat
              icon={Heart}
              value={Math.max(0, image.stats.hearts + heartDelta)}
              label={t("browse.stat.hearts")}
            />
            <Stat icon={ThumbsUp} value={image.stats.likes} label={t("browse.stat.likes")} />
            <Stat
              icon={MessageCircle}
              value={image.stats.comments}
              label={t("browse.stat.comments")}
            />
          </div>

          <div className="shrink-0 border-b border-line-soft px-5 py-3">
            <ReactionBar reaction={myReaction} busy={busy} onReact={onReact} />
            <p className="mt-1.5 text-[10px] text-faint">
              {t("account.reaction.hint")}
            </p>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <Section
              title={t("browse.detail.prompt")}
              action={prompt ? <CopyButton text={prompt} /> : undefined}
            >
              {!detail && !failed ? (
                <Lines n={4} />
              ) : prompt ? (
                <p className="max-h-[210px] select-text overflow-y-auto whitespace-pre-wrap break-words rounded-[12px] border border-line-soft bg-canvas/45 p-3.5 text-[12.5px] leading-relaxed text-body">
                  {prompt}
                </p>
              ) : (
                <p className="text-[12.5px] leading-relaxed text-faint">
                  {failed
                    ? t("browse.detail.failed")
                    : t("browse.detail.noPrompt")}
                </p>
              )}
            </Section>

            {negative && (
              <Section title={t("browse.detail.negative")}>
                <button
                  type="button"
                  onClick={() => setShowNegative((v) => !v)}
                  aria-expanded={showNegative}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 text-[12.5px] font-medium text-muted transition-colors hover:text-ink"
                >
                  {t("browse.detail.showNegative")}
                  <ChevronDown
                    size={14}
                    className={`transition-transform duration-300 ${
                      showNegative ? "rotate-180" : ""
                    }`}
                  />
                </button>
                <AnimatePresence initial={false}>
                  {showNegative && (
                    <motion.p
                      initial={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
                      animate={reduce ? { opacity: 1 } : { opacity: 1, height: "auto" }}
                      exit={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
                      transition={{ duration: 0.22, ease: EASE }}
                      className="mt-2 select-text overflow-hidden text-[12.5px] leading-relaxed text-muted"
                    >
                      {negative}
                    </motion.p>
                  )}
                </AnimatePresence>
              </Section>
            )}

            {resources.length > 0 && (
              <Section title={t("browse.detail.resources")}>
                <ResourceList
                  resources={resources}
                  domain={domain}
                  boundaryRef={boundaryRef}
                  onOpenInApp={onOpenModelInApp}
                  onOpenInBrowser={(url) =>
                    void api
                      .openUrl(url)
                      .catch(() => toast(t("toast.error"), "error"))
                  }
                />
              </Section>
            )}

            {workflow && <WorkflowBlock workflow={workflow} />}

            {params.length > 0 && (
              <Section title={t("browse.detail.params")}>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                  {params.map((p) => (
                    <div key={p.k} className="min-w-0">
                      <dt className="truncate text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">
                        {p.k}
                      </dt>
                      <dd className="truncate text-[12.5px] text-body select-text">
                        {p.v}
                      </dd>
                    </div>
                  ))}
                </dl>
              </Section>
            )}

            {detail && !detail.prompt && detail.params.length === 0 && !failed && (
              <p className="px-5 pb-4 text-[12px] text-faint">
                {t("browse.detail.noParams")}
              </p>
            )}

            <Section title={t("browse.detail.tags")}>
              {!detail && !failed ? (
                <Lines n={2} />
              ) : tags.length === 0 ? (
                <p className="text-[12px] text-faint">
                  {failed ? t("browse.detail.failed") : t("browse.detail.noTags")}
                </p>
              ) : (
                <TagChips tags={tags} onSelectTag={onSelectTag} />
              )}
            </Section>
          </div>

          <footer className="shrink-0 space-y-2 border-t border-line-soft p-4">
            <AddButton
              state={addState}
              label={t("browse.add")}
              onAdd={() => onAdd()}
            />
            <button
              type="button"
              onClick={() => void api.openUrl(pageUrl)}
              className="flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-full border border-hairline bg-transparent text-[12.5px] font-medium text-muted transition-colors hover:border-line-hover hover:text-ink"
            >
              <ArrowUpRight size={14} />
              {t("browse.detail.open")}
            </button>
          </footer>
        </aside>
      </div>

      {userOpen && image.username && (
        <CivitaiUserProfile
          username={image.username}
          domain={domain}
          maxNsfw={maxNsfw}
          reactions={reactions}
          reactionBusy={reactionBusy}
          heartDeltas={heartDeltas}
          onReactImage={onReactImage}
          onOpenImage={onOpenImage}
          onClose={() => setUserOpen(false)}
          onCloseDetail={onClose}
          suspended={suspended}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- model

/** Keep the version preview's own asset URLs (and dimensions) while borrowing
 *  the feed row's real id, reaction stats and generation metadata. */
function withFeedMeta(own: BrowseImage, feed: BrowseImage): BrowseImage {
  if (own === feed) return own;
  return {
    ...own,
    id: feed.id || own.id,
    stats: feed.stats,
    prompt: feed.prompt || own.prompt,
    has_workflow: feed.has_workflow || own.has_workflow,
    workflow_node_count: feed.has_workflow
      ? feed.workflow_node_count
      : own.workflow_node_count,
    username: feed.username || own.username,
    created_at: feed.created_at || own.created_at,
    post_id: feed.post_id ?? own.post_id,
  };
}

/** `matchMedia` bound to component state so the carousel can switch between
 *  one and two slides without duplicating the track. */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(
    () => typeof window !== "undefined" && window.matchMedia(query).matches,
  );
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

/** File sizes arrive in KiB: 111649 → "109 GB", 2048 → "2.0 MB". */
function formatFileSize(kb: number): string {
  if (!Number.isFinite(kb) || kb <= 0) return "";
  if (kb >= 1024 * 1024 * 1024) return `${(kb / (1024 * 1024 * 1024)).toFixed(1)} TB`;
  if (kb >= 1024 * 1024) {
    const gb = kb / (1024 * 1024);
    return `${gb >= 100 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
  }
  if (kb >= 1024) return `${(kb / 1024).toFixed(1)} MB`;
  return `${Math.round(kb)} KB`;
}

/** Resolve the selectable files of a version. Newer payloads carry the full
 *  `files` list; older or trimmed payloads fall back to the primary fields. */
function versionFiles(version: BrowseModelVersion | null): BrowseModelFile[] {
  if (!version) return [];
  if (version.files && version.files.length > 0) return version.files;
  if (version.file_id == null) return [];
  return [
    {
      id: version.file_id,
      name: version.file_name,
      size_kb: version.size_kb,
      format: version.format,
      file_type: "Model",
      primary: true,
      download_url: version.download_url,
    },
  ];
}

/** CivitAI charges for some creators' models in Buzz. The price rides in an
 *  Action Blue capsule — the card's one accent — with the pre-sale list price
 *  struck through beside it while a creator sale runs. Stacked in the version
 *  selector so the version name keeps its room; compact in the version rows. */
function PriceTag({
  access,
  compact = false,
  stacked = false,
}: {
  access: BrowsePaidAccess;
  compact?: boolean;
  stacked?: boolean;
}) {
  const { t, lang, formatDate } = useI18n();
  const fmt = INTEGER_FORMATTERS[lang] ?? INTEGER_FORMATTERS.en;
  const price = fmt.format(access.price);
  const old =
    access.list_price != null && access.list_price > access.price
      ? fmt.format(access.list_price)
      : null;
  const pct =
    access.discount_percent != null && access.discount_percent > 0
      ? access.discount_percent
      : null;
  const saleEnds = access.sale_ends_at ? formatDate(access.sale_ends_at) : "";
  const saleNote = !old
    ? ""
    : pct
      ? saleEnds
        ? t("browse.detail.priceSalePctUntil", { pct, date: saleEnds })
        : t("browse.detail.priceSalePct", { pct })
      : saleEnds
        ? t("browse.detail.priceSaleUntil", { date: saleEnds })
        : "";
  const tip = [
    access.ends_at
      ? t("browse.detail.priceTipUntil", {
          price,
          date: formatDate(access.ends_at),
        })
      : t("browse.detail.priceTipPermanent", { price }),
    old ? t("browse.detail.priceWas", { price: old }) : "",
    saleNote,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <span
      title={tip}
      className={
        stacked
          ? "flex shrink-0 flex-col items-end gap-0.5"
          : "inline-flex shrink-0 items-center gap-1.5"
      }
    >
      {old && (
        <>
          <s
            aria-hidden
            className={`leading-none text-muted tabular-nums ${
              compact ? "text-[10px]" : "text-[10.5px]"
            }`}
          >
            {old}
          </s>
          <span className="sr-only">
            {t("browse.detail.priceWas", { price: old })}
          </span>
        </>
      )}
      <span
        className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-action/20 bg-action/10 leading-none font-semibold text-action tabular-nums ${
          compact ? "px-1.5 py-1 text-[10.5px]" : "px-2 py-1 text-[11px]"
        }`}
      >
        <Zap
          size={compact ? 10 : 11}
          strokeWidth={2.4}
          fill="currentColor"
          aria-hidden
        />
        <span>{price}</span>
        <span className="text-[10px] font-medium">Buzz</span>
      </span>
    </span>
  );
}

const REACTION_EMOJI: Record<BuzzReaction, string> = {
  Like: "👍",
  Heart: "❤️",
  Laugh: "😂",
  Cry: "😢",
};

function reactionCount(
  image: BrowseImage,
  value: BuzzReaction,
  myReaction: BuzzReaction | null,
  heartDelta: number,
): number {
  const base =
    value === "Like"
      ? image.stats.likes
      : value === "Heart"
        ? image.stats.hearts + heartDelta
        : value === "Laugh"
          ? image.stats.laughs
          : image.stats.cries;
  // Hearts are tracked through the shared `heartDeltas` map; the other three
  // reactions mirror the session toggle optimistically.
  const extra = value === "Heart" ? 0 : myReaction === value ? 1 : 0;
  return Math.max(0, base + extra);
}

/** Width / height of the uniform slide frame. Mixed portrait and landscape
 *  renders sit inside the same portrait card so no slide looks larger or
 *  smaller than its neighbours. */
const FRAME_RATIO = 4 / 5;

/** Fit one shared frame size inside the measured slide area, leaving room for
 *  the reaction row beneath it. */
function fitFrame(
  area: { w: number; h: number },
  perView: number,
  wide: boolean,
): { width?: number; height?: number } {
  if (area.w <= 0 || area.h <= 0) return {};
  const gutter = wide ? 12 : 8;
  const maxWidth = Math.max(80, area.w / perView - gutter * 2);
  // Below this width the four reaction chips wrap onto a second line, so
  // reserve their real height instead of clipping the bottom edge.
  const reserve = maxWidth < 232 ? 80 : 44;
  const maxHeight = Math.max(80, area.h - reserve);
  let width = maxWidth;
  let height = width / FRAME_RATIO;
  if (height > maxHeight) {
    height = maxHeight;
    width = height * FRAME_RATIO;
  }
  return { width, height };
}

/** One sliding photo card: uniform portrait frame with the photo contained
 *  over a blurred copy of itself, info button, the four reaction buttons with
 *  live counts, and an expandable info sheet. */
function GallerySlide({
  image,
  eager,
  rich,
  boxWidth,
  boxHeight,
  myReaction,
  busy,
  heartDelta,
  infoOpen,
  onToggleInfo,
  onOpen,
  onReact,
}: {
  image: BrowseImage;
  eager: boolean;
  /** True when the slide was matched to an image-feed row (real id + stats). */
  rich: boolean;
  boxWidth?: number;
  boxHeight?: number;
  myReaction: BuzzReaction | null;
  busy: boolean;
  heartDelta: number;
  infoOpen: boolean;
  onToggleInfo: () => void;
  onOpen: () => void;
  onReact: (reaction: BuzzReaction) => void;
}) {
  const { t, formatDate } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const loaded = loadedSrc === image.display_url;
  const markLoaded = useCallback(
    (el: HTMLImageElement | null) => {
      // Cached images can finish before React attaches onLoad.
      if (el?.complete && el.naturalWidth > 0) setLoadedSrc(image.display_url);
    },
    [image.display_url],
  );
  const isVideo = image.media_type === "video";
  const backdropSrc =
    image.thumbnail_url || image.url || image.display_url;
  const options: { value: BuzzReaction; label: string }[] = [
    { value: "Like", label: t("account.reaction.like") },
    { value: "Heart", label: t("account.reaction.heart") },
    { value: "Laugh", label: t("account.reaction.laugh") },
    { value: "Cry", label: t("account.reaction.cry") },
  ];

  return (
    <div className="flex h-full w-full min-w-0 flex-col items-center justify-center gap-2">
      <div className="flex min-h-0 w-full flex-1 items-center justify-center">
        <div
          className="browse-slide-frame relative overflow-hidden rounded-[16px]"
          style={
            boxWidth && boxHeight
              ? { width: boxWidth, height: boxHeight }
              : { width: "100%", aspectRatio: "4 / 5" }
          }
        >
          <img
            src={backdropSrc}
            alt=""
            aria-hidden
            draggable={false}
            className="browse-slide-glow pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover blur-2xl"
          />
          {isVideo ? (
            <video
              src={image.display_url}
              poster={image.thumbnail_url || undefined}
              controls
              muted
              loop
              playsInline
              preload="metadata"
              aria-label={image.prompt || `Civitai video ${image.id}`}
              className="relative h-full w-full object-contain"
            />
          ) : (
            <img
              src={image.display_url}
              alt={image.prompt || `Civitai image ${image.id}`}
              draggable={false}
              loading={eager ? "eager" : "lazy"}
              decoding="async"
              ref={markLoaded}
              onLoad={() => setLoadedSrc(image.display_url)}
              className={`browse-slide-media relative h-full w-full object-contain transition-opacity duration-500 ${
                loaded ? "opacity-100" : "opacity-0"
              }`}
            />
          )}

          <div className="absolute top-2 right-2 z-10 flex items-center gap-1.5">
            <button
              type="button"
              onClick={onToggleInfo}
              aria-label={t("browse.detail.info")}
              aria-expanded={infoOpen}
              title={t("browse.detail.info")}
              className="browse-stage-pill relative flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,transform] duration-200 after:absolute after:-inset-1.5 after:content-[''] active:scale-95"
            >
              <Info size={14} />
            </button>
          </div>

          <AnimatePresence initial={false}>
            {infoOpen && (
              <motion.div
                initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduce ? { opacity: 0 } : { opacity: 0, y: 6 }}
                transition={{ duration: reduce ? 0 : 0.18, ease: EASE }}
                className="browse-stage-tag absolute inset-x-2 bottom-2 z-20 rounded-[12px] p-3"
              >
                <div className="flex flex-col gap-2 text-left">
                  <p
                    className="line-clamp-4 select-text whitespace-pre-wrap break-words text-[11.5px] leading-relaxed"
                    style={{ color: "var(--color-body)" }}
                  >
                    {image.prompt || t("browse.detail.noPrompt")}
                  </p>
                  <div className="flex items-center justify-between gap-2 text-[10.5px]">
                    <span
                      className="min-w-0 truncate tabular-nums"
                      style={{ color: "var(--color-muted)" }}
                    >
                      {image.width} × {image.height}
                      {image.username ? ` · ${image.username}` : ""}
                      {image.created_at ? ` · ${formatDate(image.created_at)}` : ""}
                    </span>
                    {rich && (
                      <button
                        type="button"
                        onClick={onOpen}
                        className="press inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-hairline px-2 py-1 text-[10.5px] font-medium transition-colors"
                        style={{ color: "var(--color-body)" }}
                      >
                        <ArrowUpRight size={11.5} />
                        {t("browse.openImage")}
                      </button>
                    )}
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      <div
        className="flex max-w-full shrink-0 flex-wrap items-center justify-center gap-1"
        role="group"
        aria-label={t("account.reaction.hint")}
      >
        {options.map(({ value, label }) => {
          const active = myReaction === value;
          const count = reactionCount(image, value, myReaction, heartDelta);
          return (
            <button
              key={value}
              type="button"
              onClick={() => onReact(value)}
              disabled={busy || !rich}
              aria-pressed={active}
              aria-label={t("browse.detail.reaction", { name: label })}
              title={label}
              className={`relative inline-flex h-8 cursor-pointer items-center gap-1 rounded-full border px-2.5 text-[12.5px] font-medium tabular-nums transition-[background-color,border-color,color,transform] duration-200 after:absolute after:inset-x-0 after:-inset-y-1.5 after:content-[''] active:scale-95 disabled:cursor-default disabled:opacity-60 ${
                active
                  ? "border-action/40 bg-action/12 text-action"
                  : "border-transparent text-muted hover:border-hairline hover:bg-card/70 hover:text-ink"
              }`}
            >
              {busy && active ? (
                <Loader2 size={12.5} className="spin" />
              ) : (
                <span aria-hidden className="text-[13px] leading-none">
                  {REACTION_EMOJI[value]}
                </span>
              )}
              <span>{compactCount(count)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ModelDetail({
  item,
  domain,
  addState,
  maxNsfw,
  reactions,
  reactionBusy,
  heartDeltas,
  onReactImage,
  onAdd,
  onOpenImage,
  suspended = false,
  onClose,
  onSelectTag,
  tasks,
  onDownload,
  onPauseDownload,
  onResumeDownload,
  onCancelDownload,
  onClearDownload,
  onRevealDownload,
  autoAddLora,
  downloadSubfolders,
  onChangeDownloadSubfolder,
  onOpenComfySettings,
}: Omit<
  CivitaiDetailProps,
  "target" | "onPrev" | "onNext" | "hasPrev" | "hasNext" | "onOpenModelInApp"
> & {
  item: BrowseModel;
}) {
  const { t, formatDate, lang } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const shelfIndex = useLoraShelfIndex();
  const wide = useMediaQuery("(min-width: 768px)");
  const perView = wide ? 2 : 1;

  const [detail, setDetail] = useState<BrowseModelDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [versionId, setVersionId] = useState<number | null>(item.version_id);
  const [versionOpen, setVersionOpen] = useState(false);
  const [versionQuery, setVersionQuery] = useState("");
  const [pickerBox, setPickerBox] = useState<{
    top: number;
    maxHeight: number;
  } | null>(null);
  const [fileId, setFileId] = useState<number | null>(null);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  const [startingDownload, setStartingDownload] = useState(false);
  const versionPickerId = useId();
  const fileLineRef = useRef<HTMLSpanElement | null>(null);
  const activeGroupRef = useRef<HTMLDivElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const footerRef = useRef<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const versionListRef = useRef<HTMLDivElement | null>(null);
  const versionSearchRef = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const prevFileIdRef = useRef<number | null>(null);
  const wasGalleryOpenRef = useRef(false);
  const wasUserOpenRef = useRef(false);
  const underlayRef = useRef<HTMLDivElement | null>(null);
  const galleryButtonRef = useRef<HTMLButtonElement | null>(null);
  const authorButtonRef = useRef<HTMLButtonElement | null>(null);
  // The community feed is only an enrichment source now: the carousel shows
  // the version's own previews (as on Civitai's model page), and matching feed
  // rows lend them real ids and reaction stats.
  const [feedImages, setFeedImages] = useState<BrowseImage[]>([]);
  const [feedLoading, setFeedLoading] = useState(false);
  const [feedFailed, setFeedFailed] = useState(false);
  const [index, setIndex] = useState(0);
  const [infoKey, setInfoKey] = useState<string | null>(null);
  const [area, setArea] = useState({ w: 0, h: 0 });
  const trackRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setFailed(false);
    setVersionOpen(false);
    setVersionQuery("");
    setPickerBox(null);
    setFileId(null);
    prevFileIdRef.current = null;
    setGalleryOpen(false);
    setUserOpen(false);
    setFeedImages([]);
    setFeedLoading(false);
    setFeedFailed(false);
    setInfoKey(null);
    setIndex(0);
    browseApi
      .model(item.id, domain)
      .then((d) => {
        if (!alive) return;
        setDetail(d);
        setVersionId((prev) => {
          if (prev != null && d.versions.some((v) => v.id === prev)) return prev;
          const preferred = d.model.version_id ?? prev;
          if (preferred != null && d.versions.some((v) => v.id === preferred)) {
            return preferred;
          }
          return d.versions[0]?.id ?? null;
        });
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [item.id, item.version_id, domain]);

  // The version's own previews paint immediately; this feed request fills in
  // the reaction counts / real image ids once it lands.
  useEffect(() => {
    if (versionId == null) {
      setFeedImages([]);
      setFeedLoading(false);
      setFeedFailed(false);
      return;
    }
    let alive = true;
    setFeedImages([]);
    setFeedFailed(false);
    setFeedLoading(true);
    setInfoKey(null);
    setIndex(0);
    browseApi
      .images({
        model_version_id: versionId,
        domain,
        limit: 100,
        sort: "Most Reactions",
        period: "AllTime",
        nsfw: "X",
      })
      .then((page) => {
        if (alive) setFeedImages(page.items);
      })
      .catch(() => {
        if (alive) setFeedFailed(true);
      })
      .finally(() => {
        if (alive) setFeedLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [versionId, domain]);

  const versions = detail?.versions ?? [];
  const activeVersion = versions.find((v) => v.id === versionId) ?? null;
  const activeFiles = useMemo(() => versionFiles(activeVersion), [activeVersion]);
  const activeFile =
    activeFiles.find((f) => f.id === fileId) ??
    activeFiles.find((f) => f.primary) ??
    activeFiles[0] ??
    null;
  const model = detail?.model ?? item;
  // Shelf knowledge for the model card: the active version on its own (the
  // trigger shows other-version matches too), and the exact version match for
  // the footer button and version picker rows.
  const activeShelfStatus = activeVersion
    ? lookupModelVersionShelf(model.id, activeVersion.id, shelfIndex)
    : null;
  const activeShelfExact: "downloaded" | "inShelf" | null =
    activeShelfStatus === "downloaded" || activeShelfStatus === "inShelf"
      ? activeShelfStatus
      : null;

  // Selecting another variant swaps the file line in the trigger; a short
  // anime.js settle makes the change visible without moving the layout.
  useLayoutEffect(() => {
    const id = activeFile?.id ?? null;
    if (prevFileIdRef.current == null) {
      prevFileIdRef.current = id;
      return;
    }
    if (prevFileIdRef.current === id) return;
    prevFileIdRef.current = id;
    const el = fileLineRef.current;
    if (reduce || !el) return;
    utils.set(el, { x: 5, opacity: 0.3 });
    const anim = animate(el, {
      x: 0,
      opacity: 1,
      duration: 260,
      ease: "out(3)",
    });
    return () => {
      anim.revert();
    };
  }, [activeFile?.id, reduce]);

  const filteredVersions = useMemo(() => {
    const q = versionQuery.trim().toLowerCase();
    if (!q) return versions;
    const terms = q.split(/\s+/);
    return versions.filter((v) => {
      const hay = [
        v.name ?? "",
        v.base_model ?? "",
        `#${v.id}`,
        String(v.id),
        ...versionFiles(v).map((f) => f.name ?? ""),
      ]
        .join(" ")
        .toLowerCase();
      return terms.every((term) => hay.includes(term));
    });
  }, [versions, versionQuery]);

  const pickerReady = versionOpen && pickerBox != null && versions.length > 0;

  // The picker floats over the scrollable details between the trigger and the
  // footer instead of expanding the fixed sections, so the footer actions
  // (Add to LoraShelf, Open on Civitai) never move. Measure that slot on open
  // and whenever the aside or footer changes size.
  useLayoutEffect(() => {
    if (!versionOpen || versions.length === 0) {
      setPickerBox(null);
      return;
    }
    const aside = asideRef.current;
    const trigger = triggerRef.current;
    const footer = footerRef.current;
    if (!aside || !trigger || !footer) return;
    const update = () => {
      const a = aside.getBoundingClientRect();
      const t = trigger.getBoundingClientRect();
      const f = footer.getBoundingClientRect();
      const gap = 8;
      const belowTop = Math.round(t.bottom - a.top + gap);
      const limit = Math.round(f.top - a.top - gap);
      // On short windows there is too little room under the trigger; let the
      // picker use the whole aside above the footer, with its own close button.
      const roomBelow = limit - belowTop;
      const top = roomBelow >= 220 ? belowTop : 10;
      const maxHeight = Math.max(160, limit - top);
      setPickerBox((prev) =>
        prev && prev.top === top && prev.maxHeight === maxHeight
          ? prev
          : { top, maxHeight },
      );
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(aside);
    ro.observe(trigger);
    ro.observe(footer);
    window.addEventListener("resize", update);
    const raf = window.requestAnimationFrame(() => {
      versionSearchRef.current?.focus({ preventScroll: true });
    });
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
      window.cancelAnimationFrame(raf);
    };
  }, [versionOpen, versions.length]);

  // Reopening starts with a clean filter.
  useEffect(() => {
    if (!versionOpen) setVersionQuery("");
  }, [versionOpen]);

  // The picker is a non-modal popover: clicking anywhere outside it (trigger
  // excluded, it toggles itself) dismisses it and leaves the rest interactive.
  useEffect(() => {
    if (!versionOpen || suspended || galleryOpen || userOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (pickerRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      setVersionOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [versionOpen, suspended, galleryOpen, userOpen]);

  // Keep the covered details out of the tab order and accessibility tree
  // while the popover sits over them.
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    if (pickerReady) el.setAttribute("inert", "");
    else el.removeAttribute("inert");
  }, [pickerReady]);

  const revealActiveVersion = useCallback(
    (smooth: boolean) => {
      const scroller = versionListRef.current;
      const el = activeGroupRef.current;
      if (!scroller || !el) return;
      const sr = scroller.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      const margin = 6;
      let next = scroller.scrollTop;
      if (er.height >= sr.height - margin * 2) {
        next = scroller.scrollTop + (er.top - sr.top) - margin;
      } else if (er.top < sr.top + margin) {
        next = scroller.scrollTop + (er.top - sr.top) - margin;
      } else if (er.bottom > sr.bottom - margin) {
        next = scroller.scrollTop + (er.bottom - sr.bottom) + margin;
      } else {
        return;
      }
      scroller.scrollTo({
        top: Math.max(0, next),
        behavior: smooth ? "smooth" : "auto",
      });
    },
    [],
  );

  // Bring the selected version's group into view right away when the picker
  // opens (its files are already expanded), then nudge it again once a newly
  // picked version has finished unfolding its file rows.
  useEffect(() => {
    if (!pickerReady) return;
    let cancelled = false;
    const frame = window.requestAnimationFrame(() => {
      if (!cancelled) revealActiveVersion(false);
    });
    const timer = window.setTimeout(
      () => {
        if (!cancelled) revealActiveVersion(!reduce);
      },
      reduce ? 60 : 240,
    );
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [pickerReady, versionId, versionQuery, reduce, revealActiveVersion]);

  // Reveal the selected version's file rows with a restrained anime.js
  // cascade; reduced motion keeps them static and immediately readable.
  useEffect(() => {
    if (!pickerReady || reduce) return;
    const scopeEl = activeGroupRef.current;
    if (!scopeEl) return;
    const rows = scopeEl.querySelectorAll<HTMLElement>("[data-version-file]");
    if (rows.length === 0) return;
    utils.set(rows, { opacity: 0, y: 4 });
    const anim = animate(rows, {
      opacity: 1,
      y: 0,
      duration: 240,
      delay: stagger(26, { start: 50 }),
      ease: "out(3)",
    });
    return () => {
      anim.revert();
    };
  }, [pickerReady, activeVersion?.id, reduce]);
  const feedByKey = useMemo(() => {
    const map = new Map<string, BrowseImage>();
    for (const img of feedImages) {
      const key = imageAssetKey(img.full_url || img.url);
      if (!map.has(key)) map.set(key, img);
    }
    return map;
  }, [feedImages]);
  const previews = useMemo(() => {
    const source =
      activeVersion && activeVersion.images.length > 0
        ? activeVersion.images
        : detail?.gallery ?? [];
    const own = source.filter(
      (img) => (Number(img.nsfw_level) || 1) <= maxNsfw,
    );
    if (own.length > 0) return own;
    // When the content filter hides every uploaded preview, keep the gallery
    // usable with the community feed, stills before videos.
    return feedImages
      .filter((img) => (Number(img.nsfw_level) || 1) <= maxNsfw)
      .sort(
        (a, b) =>
          Number(a.media_type === "video") - Number(b.media_type === "video"),
      );
  }, [activeVersion, detail, feedImages, maxNsfw]);
  const shown = useMemo(
    () =>
      previews.map((img) => {
        const feed = feedByKey.get(imageAssetKey(img.full_url || img.url));
        return feed ? withFeedMeta(img, feed) : img;
      }),
    [previews, feedByKey],
  );
  const count = shown.length;
  const maxStart = Math.max(0, count - perView);
  const start = Math.min(index, maxStart);

  useEffect(() => {
    setIndex((i) => Math.min(i, Math.max(0, count - perView)));
  }, [count, perView]);

  // The track's box tells each slide exactly how much room it has, so tall
  // portraits and wide landscapes both keep their aspect ratio uncropped.
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const measure = () =>
      setArea((prev) =>
        prev.w === el.clientWidth && prev.h === el.clientHeight
          ? prev
          : { w: el.clientWidth, h: el.clientHeight },
      );
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [count > 0, perView]);

  const go = useCallback(
    (dir: 1 | -1) => {
      setInfoKey(null);
      setIndex((i) => {
        const limit = Math.max(0, count - perView);
        const current = Math.min(i, limit);
        return Math.min(Math.max(0, current + dir), limit);
      });
    },
    [count, perView],
  );

  useEffect(() => {
    if (suspended || galleryOpen || userOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      go(e.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, suspended, galleryOpen, userOpen]);

  // Esc closes the open version picker before the modal's own Esc handler can
  // dismiss the whole card; inside the search field it clears the query first.
  useEffect(() => {
    if (!versionOpen || suspended || galleryOpen || userOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (versionQuery && document.activeElement === versionSearchRef.current) {
        setVersionQuery("");
        return;
      }
      setVersionOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [versionOpen, versionQuery, suspended, galleryOpen, userOpen]);

  // The gallery or profile covers the stage and aside; keep the covered card
  // out of the tab order and accessibility tree while it is open.
  useEffect(() => {
    const el = underlayRef.current;
    if (!el) return;
    if (galleryOpen || userOpen) el.setAttribute("inert", "");
    else el.removeAttribute("inert");
  }, [galleryOpen, userOpen]);

  useEffect(() => {
    if (wasGalleryOpenRef.current && !galleryOpen) {
      const button = galleryButtonRef.current;
      if (button?.isConnected) button.focus({ preventScroll: true });
    }
    wasGalleryOpenRef.current = galleryOpen;
  }, [galleryOpen]);

  useEffect(() => {
    if (wasUserOpenRef.current && !userOpen) {
      const button = authorButtonRef.current;
      if (button?.isConnected) button.focus({ preventScroll: true });
    }
    wasUserOpenRef.current = userOpen;
  }, [userOpen]);

  const pickVersion = (id: number) => {
    if (id !== versionId) {
      setVersionId(id);
      setFileId(null);
      setGalleryOpen(false);
      setFeedImages([]);
      setFeedFailed(false);
      setInfoKey(null);
      setIndex(0);
    }
    const picked = versions.find((v) => v.id === id) ?? null;
    // Keep the picker open when the picked version ships several files: its
    // variants unfold directly under the row so they can be chosen at once.
    // Single-file versions just close the picker.
    const keepOpen = versionFiles(picked).length > 1;
    setVersionOpen(keepOpen);
    if (!keepOpen) triggerRef.current?.focus({ preventScroll: true });
  };

  // Picking a variant keeps the panel open so sizes and formats stay easy to
  // compare; the check and the trigger line update in place.
  const pickFile = (id: number) => {
    setFileId(id);
  };

  const galleryVersionId = activeVersion?.id ?? versionId;
  const galleryFallback = useMemo(
    () =>
      shown.map((image) => ({
        image,
        rich: feedByKey.has(imageAssetKey(image.full_url || image.url)),
      })),
    [shown, feedByKey],
  );
  const openGallery = () => {
    setVersionOpen(false);
    setInfoKey(null);
    setGalleryOpen(true);
  };

  const pageUrl = activeVersion
    ? `https://civitai.${domain}/models/${item.id}?modelVersionId=${activeVersion.id}`
    : model.page_url || `https://civitai.${domain}/models/${item.id}`;
  const downloadDir = downloadTargetDir(
    model.kind,
    activeFile?.format,
    activeFile?.name,
  );
  const selectedSizeKb = activeFile?.size_kb ?? activeVersion?.size_kb ?? null;
  const selectedFormat = activeFile?.format || activeVersion?.format || "";
  const downloadPaid = Boolean(model.paid || activeVersion?.paid_access);
  const versionTask =
    activeVersion && activeFile
      ? tasks.find(
          (task) =>
            task.version_id === activeVersion.id &&
            task.file_id === activeFile.id,
        )
      : undefined;
  const startDownload = async () => {
    if (!activeVersion || !activeFile || startingDownload) return;
    setStartingDownload(true);
    try {
      await onDownload({
        model_id: model.id,
        version_id: activeVersion.id,
        file_id: activeFile.id,
        model_name: model.name,
        version_name: activeVersion.name,
        kind: model.kind,
        file_name: activeFile.name,
        format: activeFile.format,
        size_kb: activeFile.size_kb,
        domain,
      });
    } finally {
      setStartingDownload(false);
    }
  };
  const description = detail?.description ?? model.description;
  const hasPrev = start > 0;
  const hasNext = start < maxStart;
  const canPage = count > perView;
  const rangeEnd = Math.min(start + perView, count);
  const modelPending = !detail && !failed;
  // Training and Usage tips mirror the rows CivitAI prints on the model page
  // (steps/epochs and the strength/VAE settings), for the selected version.
  const trainingRows: FactRow[] = [];
  if (activeVersion) {
    const fmt = INTEGER_FORMATTERS[lang] ?? INTEGER_FORMATTERS.en;
    if (activeVersion.training_steps != null) {
      trainingRows.push({
        key: "steps",
        icon: Footprints,
        label: t("browse.detail.steps"),
        value: fmt.format(activeVersion.training_steps),
      });
    }
    if (activeVersion.training_epochs != null) {
      trainingRows.push({
        key: "epochs",
        icon: Repeat,
        label: t("browse.detail.epochs"),
        value: fmt.format(activeVersion.training_epochs),
      });
    }
  }
  const tipRows: FactRow[] = (activeVersion?.usage_tips ?? []).map(
    (tip, i) => {
      const rawKey = tip.k.trim().toLowerCase();
      const dictKey = TIP_LABEL_KEYS[rawKey];
      return {
        key: `tip-${i}-${tip.k}`,
        icon: tipIcon(tip.k),
        label: dictKey ? t(dictKey) : tip.k,
        value: tip.v,
        accent: rawKey === "strength",
      };
    },
  );
  // A card opened from a shelf link starts as an id-only placeholder until
  // the model request lands; keep its header in a quiet loading state.
  const loadingStub = modelPending && !model.name;

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
      <div
        ref={underlayRef}
        aria-hidden={galleryOpen || userOpen || undefined}
        className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row"
      >
        <div className="browse-stage relative flex min-h-[42vh] min-w-0 flex-1 flex-col overflow-hidden md:min-h-0">
          <div className="flex shrink-0 items-center justify-between gap-3 px-4 pt-3.5 pb-1 md:px-6 md:pt-4 md:pb-1.5">
            {count > 0 ? (
              <span
                aria-live="polite"
                aria-atomic="true"
                className="browse-stage-tag rounded-full px-2.5 py-1 text-[11px] font-medium tabular-nums"
              >
                {perView > 1 && count > 1
                  ? `${start + 1}\u2013${rangeEnd} / ${count}`
                  : `${start + 1} / ${count}`}
              </span>
            ) : (
              <span aria-hidden />
            )}
            <button
              ref={galleryButtonRef}
              type="button"
              onClick={openGallery}
              disabled={modelPending && galleryVersionId == null}
              aria-haspopup="dialog"
              title={t("browse.gallery.open")}
              className="press browse-stage-pill ml-auto flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[11.5px] font-medium transition-[background-color,color,transform] duration-200 disabled:cursor-default disabled:opacity-50"
            >
              <Images size={14} />
              {t("browse.gallery.open")}
            </button>
          </div>
          {count > 0 ? (
            <div className="relative min-h-0 flex-1 overflow-hidden px-4 pb-2 md:px-6 md:pb-3">
              <motion.div
                ref={trackRef}
                className="-mx-2 flex h-full md:-mx-3"
                animate={{ x: `${-start * (100 / perView)}%` }}
                transition={
                  reduce
                    ? { duration: 0 }
                    : { type: "spring", stiffness: 300, damping: 36, mass: 0.9 }
                }
              >
                {shown.map((img, i) => {
                  const box = fitFrame(area, perView, wide);
                  const assetKey = imageAssetKey(img.full_url || img.url);
                  const rich = feedByKey.has(assetKey);
                  return (
                  <div
                    key={assetKey || `${img.url}-${i}`}
                    style={{ flex: `0 0 ${100 / perView}%` }}
                    className="flex h-full min-w-0 items-center justify-center px-2 md:px-3"
                  >
                    <GallerySlide
                      image={img}
                      eager={i < perView + 1}
                      rich={rich}
                      boxWidth={box.width}
                      boxHeight={box.height}
                      myReaction={reactions[`image:${img.id}`] ?? null}
                      busy={Boolean(reactionBusy[`image:${img.id}`])}
                      heartDelta={heartDeltas[`image:${img.id}`] ?? 0}
                      infoOpen={infoKey === assetKey}
                      onToggleInfo={() =>
                        setInfoKey((prev) =>
                          prev === assetKey ? null : assetKey,
                        )
                      }
                      onOpen={() => onOpenImage(img)}
                      onReact={(reaction) => onReactImage(img.id, reaction)}
                    />
                  </div>
                  );
                })}
              </motion.div>

              {canPage && (
                <>
                  <button
                    type="button"
                    onClick={() => go(-1)}
                    disabled={!hasPrev}
                    aria-label={t("browse.detail.prev")}
                    className="browse-stage-pill absolute top-1/2 left-1.5 z-30 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,opacity,transform] duration-200 active:scale-95 disabled:pointer-events-none disabled:opacity-25 md:left-3 md:h-14 md:w-14"
                  >
                    <ChevronLeft size={22} />
                  </button>
                  <button
                    type="button"
                    onClick={() => go(1)}
                    disabled={!hasNext}
                    aria-label={t("browse.detail.next")}
                    className="browse-stage-pill absolute top-1/2 right-1.5 z-30 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,opacity,transform] duration-200 active:scale-95 disabled:pointer-events-none disabled:opacity-25 md:right-3 md:h-14 md:w-14"
                  >
                    <ChevronRight size={22} />
                  </button>
                </>
              )}
          </div>
        ) : modelPending || (feedLoading && count === 0) ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 text-faint">
            <Loader2 size={18} className="spin" />
            <span className="text-[12px]">{t("browse.detail.loadingImages")}</span>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-faint">
            <ImageOff size={30} />
            <span className="text-[12px]">
              {failed || feedFailed
                ? t("browse.detail.failed")
                : t("browse.detail.noImages")}
            </span>
          </div>
        )}
        </div>

        <aside
          ref={asideRef}
          className="relative flex min-h-0 w-full flex-1 flex-col border-t border-hairline bg-card md:flex-none md:w-[40%] md:min-w-[360px] md:max-w-[460px] md:border-t-0 md:border-l"
        >
          <header className="flex shrink-0 items-start justify-between gap-3 border-b border-line-soft px-5 py-4">
            <div className="min-w-0">
              <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                {model.kind && (
                  <span className="rounded-full bg-action/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-action">
                    {model.kind}
                  </span>
                )}
                {model.base_models.slice(0, 2).map((b) => (
                  <span
                    key={b}
                    className="rounded-full border border-hairline px-2 py-0.5 text-[10.5px] text-muted"
                  >
                    {b}
                  </span>
                ))}
              </div>
              <h2
                className={`truncate text-[17px] font-semibold tracking-[-0.02em] ${
                  loadingStub ? "animate-pulse text-muted" : "text-ink"
                }`}
              >
                {loadingStub ? t("browse.detail.loading") : model.name}
              </h2>
              {loadingStub ? (
                <div
                  className="mt-1.5 h-3 w-28 animate-pulse rounded-full bg-parchment"
                  aria-hidden
                />
              ) : (
                <p className="mt-0.5 truncate text-[11.5px] text-faint">
                  {model.username ? (
                    <button
                      ref={authorButtonRef}
                      type="button"
                      onClick={() => {
                        setVersionOpen(false);
                        setGalleryOpen(false);
                        setUserOpen(true);
                      }}
                      title={t("browse.profile.open", { name: model.username })}
                      className="press inline cursor-pointer rounded-[4px] font-medium text-muted underline decoration-transparent decoration-2 underline-offset-2 outline-none transition-colors hover:text-action hover:decoration-action/50 focus-visible:text-action focus-visible:decoration-action/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
                    >
                      {t("browse.detail.by", { name: model.username })}
                    </button>
                  ) : null}
                  {model.created_at
                    ? `${model.username ? " · " : ""}${formatDate(model.created_at)}`
                    : ""}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={t("browse.detail.close")}
              className="press flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-hairline bg-card/60 text-muted transition-colors hover:border-line-hover hover:text-ink"
            >
              <X size={15} />
            </button>
          </header>

          <div className="flex h-[42px] shrink-0 items-center gap-4 border-b border-line-soft px-5 py-3">
            {loadingStub ? (
              <div className="flex items-center gap-4" aria-hidden>
                {[0, 1, 2].map((i) => (
                  <span
                    key={i}
                    className="h-3 w-12 animate-pulse rounded-full bg-parchment"
                  />
                ))}
              </div>
            ) : (
              <>
                <Stat icon={Download} value={model.stats.downloads} label={t("browse.stat.downloads")} />
                <Stat icon={ThumbsUp} value={model.stats.likes} label={t("browse.stat.likes")} />
                <Stat
                  icon={MessageCircle}
                  value={model.stats.comments}
                  label={t("browse.stat.comments")}
                />
                {model.version_count > 0 && (
                  <span className="ml-auto text-[11.5px] text-faint">
                    {t("browse.detail.versions", { n: model.version_count })}
                  </span>
                )}
              </>
            )}
          </div>

          <div className="shrink-0 border-b border-line-soft px-4 pt-3 pb-3">
            <div className="mb-2 flex items-center justify-between gap-2 px-1">
              <span className="t-section">{t("browse.detail.versionLabel")}</span>
              {versions.length > 0 && (
                <span className="text-[11px] tabular-nums text-faint">
                  {versions.length}
                </span>
              )}
            </div>

            {activeVersion ? (
              <button
                ref={triggerRef}
                type="button"
                onClick={() => setVersionOpen((v) => !v)}
                aria-expanded={versionOpen}
                aria-haspopup="dialog"
                aria-controls={versionOpen ? versionPickerId : undefined}
                className={`group flex w-full cursor-pointer items-center gap-3 rounded-[16px] border px-3 py-2.5 text-left transition-[border-color,background-color,box-shadow] duration-200 ${
                  versionOpen
                    ? "border-action/35 bg-action/[0.05] shadow-focus"
                    : "border-hairline bg-canvas/40 hover:border-line-hover hover:bg-card"
                }`}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate text-[13px] font-semibold text-ink">
                      {activeVersion.name || `#${activeVersion.id}`}
                    </span>
                    {activeShelfStatus && (
                      <LoraShelfMark status={activeShelfStatus} />
                    )}
                    {activeVersion.base_model && (
                      <span className="max-w-[44%] shrink-0 truncate rounded-full bg-parchment px-2 py-0.5 text-[10px] font-medium text-muted">
                        {activeVersion.base_model}
                      </span>
                    )}
                  </span>
                  <span
                    ref={fileLineRef}
                    className="mt-1 flex min-w-0 items-center gap-1.5 text-[11px] leading-snug text-muted"
                  >
                    <FileText
                      size={11.5}
                      strokeWidth={2}
                      aria-hidden
                      className="shrink-0 text-faint"
                    />
                    <span
                      className="min-w-0 truncate font-medium"
                      title={activeFile ? activeFile.name : undefined}
                    >
                      {activeFile
                        ? activeFile.name || `#${activeFile.id}`
                        : t("browse.download.noFile")}
                    </span>
                  </span>
                  <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-faint">
                    {selectedSizeKb != null && (
                      <span>{formatFileSize(selectedSizeKb)}</span>
                    )}
                    {selectedFormat && <span>{selectedFormat}</span>}
                    {activeFiles.length > 1 && (
                      <span>
                        {t("browse.detail.filesCount", {
                          n: activeFiles.length,
                        })}
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1">
                      <Download size={10.5} aria-hidden />
                      {compactCount(activeVersion.downloads)}
                    </span>
                  </span>
                </span>
                {activeVersion.paid_access && (
                  <PriceTag access={activeVersion.paid_access} stacked />
                )}
                <span
                  aria-hidden
                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full border transition-[background-color,border-color,color] duration-200 ${
                    versionOpen
                      ? "border-action/25 bg-action/12 text-action"
                      : "border-hairline bg-card text-muted group-hover:border-line-hover group-hover:text-ink"
                  }`}
                >
                  <ChevronDown
                    size={14}
                    className={`transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${
                      versionOpen ? "rotate-180" : ""
                    }`}
                  />
                </span>
              </button>
            ) : modelPending ? (
              <div className="rounded-[16px] border border-hairline bg-canvas/40 px-3 py-3">
                <Lines n={2} />
              </div>
            ) : (
              <p className="px-1 text-[12px] text-faint">
                {failed ? t("browse.detail.failed") : t("browse.detail.noParams")}
              </p>
            )}
          </div>

          <AnimatePresence>
            {pickerReady && activeVersion && pickerBox && (
              <motion.div
                key="version-picker"
                id={versionPickerId}
                ref={pickerRef}
                role="dialog"
                aria-label={t("browse.detail.versionLabel")}
                initial={
                  reduce
                    ? { opacity: 0 }
                    : { opacity: 0, y: -8, scale: 0.975 }
                }
                animate={
                  reduce ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }
                }
                exit={
                  reduce
                    ? { opacity: 0 }
                    : { opacity: 0, y: -6, scale: 0.98 }
                }
                transition={
                  reduce
                    ? { duration: 0.16, ease: EASE }
                    : {
                        type: "spring",
                        stiffness: 440,
                        damping: 36,
                        mass: 0.72,
                      }
                }
                style={{ top: pickerBox.top, maxHeight: pickerBox.maxHeight }}
                className="absolute inset-x-3 z-40 flex origin-top flex-col overflow-hidden rounded-[18px] border border-hairline bg-card/95 shadow-tile-hover backdrop-blur-2xl md:inset-x-4"
              >
                <div className="flex shrink-0 items-center gap-2 border-b border-line-soft px-3 py-2.5">
                  <div className="relative flex min-w-0 flex-1 items-center">
                    <Search
                      size={13}
                      strokeWidth={2.2}
                      aria-hidden
                      className="pointer-events-none absolute left-3 text-faint"
                    />
                    <input
                      ref={versionSearchRef}
                      type="text"
                      value={versionQuery}
                      onChange={(e) => setVersionQuery(e.target.value)}
                      placeholder={t("browse.detail.versionSearch")}
                      aria-label={t("browse.detail.versionSearch")}
                      spellCheck={false}
                      autoComplete="off"
                      className="h-8 w-full rounded-full border border-hairline bg-canvas/60 pr-8 pl-8 text-[12px] text-ink transition-[border-color,box-shadow,background-color] duration-200 placeholder:text-faint hover:border-line-hover focus:border-line-active focus:bg-card focus:shadow-focus focus:outline-none"
                    />
                    <AnimatePresence initial={false}>
                      {versionQuery.length > 0 && (
                        <motion.button
                          key="clear-version-search"
                          type="button"
                          onClick={() => {
                            setVersionQuery("");
                            versionSearchRef.current?.focus();
                          }}
                          aria-label={t("browse.detail.versionSearchClear")}
                          title={t("browse.detail.versionSearchClear")}
                          initial={
                            reduce ? false : { opacity: 0, scale: 0.72 }
                          }
                          animate={{ opacity: 1, scale: 1 }}
                          exit={
                            reduce
                              ? { opacity: 0 }
                              : { opacity: 0, scale: 0.72 }
                          }
                          transition={{
                            duration: reduce ? 0 : 0.15,
                            ease: EASE,
                          }}
                          className="absolute top-1/2 right-1.5 flex h-5 w-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-faint transition-colors duration-150 hover:bg-parchment hover:text-ink active:scale-95"
                        >
                          <X size={11.5} strokeWidth={2.7} />
                        </motion.button>
                      )}
                    </AnimatePresence>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setVersionOpen(false);
                      triggerRef.current?.focus({ preventScroll: true });
                    }}
                    aria-label={t("browse.detail.close")}
                    className="press flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-hairline bg-canvas/50 text-muted transition-colors hover:border-line-hover hover:text-ink"
                  >
                    <X size={13.5} />
                  </button>
                </div>

                <div
                  ref={versionListRef}
                  className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
                >
                  {filteredVersions.length === 0 ? (
                    <div className="flex flex-col items-center gap-1.5 px-4 py-8 text-center">
                      <Search size={18} className="text-faint" aria-hidden />
                      <p className="text-[12px] text-muted">
                        {t("browse.detail.versionNoMatch")}
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setVersionQuery("");
                          versionSearchRef.current?.focus();
                        }}
                        className="cursor-pointer text-[11.5px] font-medium text-action hover:underline"
                      >
                        {t("browse.detail.versionSearchClear")}
                      </button>
                    </div>
                  ) : (
                    <div
                      role="group"
                      aria-label={t("browse.detail.versionLabel")}
                      className="space-y-1"
                    >
                      {filteredVersions.map((v) => {
                        const selected = v.id === activeVersion.id;
                        const files = versionFiles(v);
                        const showFiles = selected && files.length > 1;
                        const shelf = lookupVersionShelf(model.id, v.id, shelfIndex);
                        return (
                          <div
                            key={v.id}
                            ref={selected ? activeGroupRef : undefined}
                          >
                            <button
                              type="button"
                              aria-pressed={selected}
                              onClick={() => pickVersion(v.id)}
                              className={`flex w-full cursor-pointer items-center gap-2.5 rounded-[12px] px-2.5 py-2 text-left transition-colors ${
                                selected
                                  ? "bg-action/10"
                                  : "hover:bg-parchment/70"
                              }`}
                            >
                              <span className="min-w-0 flex-1">
                                <span
                                  className={`block truncate text-[12.5px] font-medium ${
                                    selected ? "text-action" : "text-ink"
                                  }`}
                                >
                                  {v.name || `#${v.id}`}
                                </span>
                                <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] tabular-nums text-faint">
                                  {v.base_model && <span>{v.base_model}</span>}
                                  {v.size_kb != null && (
                                    <span>{formatFileSize(v.size_kb)}</span>
                                  )}
                                  {v.format && <span>{v.format}</span>}
                                  {!selected && files.length > 1 && (
                                    <span>
                                      {t("browse.detail.filesCount", {
                                        n: files.length,
                                      })}
                                    </span>
                                  )}
                                  <span>{compactCount(v.downloads)} ↓</span>
                                </span>
                              </span>
                              <LoraShelfMark status={shelf} />
                              {v.paid_access && (
                                <PriceTag access={v.paid_access} compact />
                              )}
                              {selected && (
                                <Check
                                  size={14}
                                  strokeWidth={2.6}
                                  className="shrink-0 text-action"
                                />
                              )}
                            </button>

                            <AnimatePresence initial={false}>
                              {showFiles && (
                                <motion.div
                                  key="files"
                                  initial={
                                    reduce
                                      ? { opacity: 0 }
                                      : { opacity: 0, height: 0 }
                                  }
                                  animate={
                                    reduce
                                      ? { opacity: 1 }
                                      : { opacity: 1, height: "auto" }
                                  }
                                  exit={
                                    reduce
                                      ? { opacity: 0 }
                                      : { opacity: 0, height: 0 }
                                  }
                                  transition={{ duration: 0.2, ease: EASE }}
                                  className="overflow-hidden"
                                >
                                  <div
                                    role="group"
                                    aria-label={t("browse.detail.fileLabel")}
                                    className="mt-1 mb-1.5 ml-4 space-y-1 border-l-2 border-action/25 pl-2"
                                  >
                                    <div className="flex items-center justify-between gap-2 px-2 pt-0.5 pb-0.5 text-[10px] font-semibold tracking-[0.04em] text-faint uppercase">
                                      <span>
                                        {t("browse.detail.fileLabel")}
                                      </span>
                                      <span className="tabular-nums">
                                        {files.length}
                                      </span>
                                    </div>
                                    {files.map((file) => {
                                      const fileSelected =
                                        file.id === activeFile?.id;
                                      const fileTask = tasks.find(
                                        (task) =>
                                          task.version_id === v.id &&
                                          task.file_id === file.id,
                                      );
                                      return (
                                        <button
                                          key={file.id}
                                          type="button"
                                          data-version-file
                                          aria-pressed={fileSelected}
                                          onClick={() => pickFile(file.id)}
                                          className={`flex w-full cursor-pointer items-start gap-2.5 rounded-[9px] px-2 py-1.5 text-left transition-colors ${
                                            fileSelected
                                              ? "bg-action/10"
                                              : "hover:bg-parchment/70"
                                          }`}
                                        >
                                          <span className="min-w-0 flex-1">
                                            <span
                                              className={`block text-[11.5px] leading-snug font-medium break-words ${
                                                fileSelected
                                                  ? "text-action"
                                                  : "text-ink"
                                              }`}
                                            >
                                              {file.name || `#${file.id}`}
                                            </span>
                                            <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[10.5px] tabular-nums text-faint">
                                              {file.primary && (
                                                <span className="rounded-full bg-action/10 px-1.5 py-px text-[9.5px] font-semibold text-action">
                                                  {t(
                                                    "browse.detail.filePrimary",
                                                  )}
                                                </span>
                                              )}
                                              {file.file_type &&
                                                file.file_type.toLowerCase() !==
                                                  "model" && (
                                                  <span>{file.file_type}</span>
                                                )}
                                              {file.size_kb != null && (
                                                <span>
                                                  {formatFileSize(
                                                    file.size_kb,
                                                  )}
                                                </span>
                                              )}
                                              {file.format && (
                                                <span>{file.format}</span>
                                              )}
                                              {fileTask && (
                                                <span
                                                  className={`inline-flex items-center gap-1 ${
                                                    fileTask.status ===
                                                    "completed"
                                                      ? "text-leaf-icon"
                                                      : fileTask.status ===
                                                            "failed" ||
                                                          fileTask.status ===
                                                            "paused"
                                                        ? "text-gold"
                                                        : "text-action"
                                                  }`}
                                                >
                                                  {fileTask.status ===
                                                  "completed" ? (
                                                    <Check
                                                      size={10}
                                                      strokeWidth={2.8}
                                                    />
                                                  ) : fileTask.status ===
                                                    "failed" ? (
                                                    <AlertCircle size={10} />
                                                  ) : fileTask.status ===
                                                    "paused" ? (
                                                    <Pause size={10} />
                                                  ) : (
                                                    <Loader2
                                                      size={10}
                                                      className="spin"
                                                    />
                                                  )}
                                                  {t(
                                                    downloadStatusKey(
                                                      fileTask.status,
                                                    ),
                                                  )}
                                                </span>
                                              )}
                                            </span>
                                          </span>
                                          {fileSelected && (
                                            <Check
                                              size={14}
                                              strokeWidth={2.6}
                                              className="mt-0.5 shrink-0 text-action"
                                            />
                                          )}
                                        </button>
                                      );
                                    })}
                                  </div>
                                </motion.div>
                              )}
                            </AnimatePresence>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>

<div
            ref={contentRef}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
          >
            {trainingRows.length > 0 && (
              <Section title={t("browse.detail.training")}>
                <FactRows rows={trainingRows} />
              </Section>
            )}

            {tipRows.length > 0 && (
              <Section title={t("browse.detail.usageTips")}>
                <FactRows rows={tipRows} />
              </Section>
            )}

            {activeVersion?.description && (
              <Section title={t("browse.detail.aboutVersion")}>
                <p className="max-h-[200px] select-text overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-body">
                  {activeVersion.description}
                </p>
              </Section>
            )}

            <Section title={t("browse.detail.description")}>
              {!detail && !failed ? (
                <Lines n={5} />
              ) : description ? (
                <p className="max-h-[260px] select-text overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-body">
                  {description}
                </p>
              ) : (
                <p className="text-[12.5px] text-faint">
                  {failed ? t("browse.detail.failed") : t("browse.detail.noParams")}
                </p>
              )}
            </Section>

            {model.tags.length > 0 && (
              <Section title={t("browse.detail.tags")}>
                <TagChips tags={model.tags} onSelectTag={onSelectTag} />
              </Section>
            )}
          </div>

          <footer
            ref={footerRef}
            className="shrink-0 space-y-2 border-t border-line-soft p-4"
          >
            {activeVersion && downloadPaid && (
              <div className="flex items-start gap-2 rounded-[14px] border border-hairline bg-canvas/40 px-3 py-2.5 text-[11.5px] leading-relaxed text-muted">
                <Zap size={13.5} className="mt-0.5 shrink-0 text-gold" />
                <span>{t("browse.download.paid")}</span>
              </div>
            )}
            {activeVersion && !downloadPaid && !downloadDir && (
              <div className="flex items-start gap-2 rounded-[14px] border border-hairline bg-canvas/40 px-3 py-2.5 text-[11.5px] leading-relaxed text-muted">
                <Info size={13.5} className="mt-0.5 shrink-0 text-faint" />
                <span>{t("browse.download.unsupported")}</span>
              </div>
            )}
            {activeVersion &&
              !downloadPaid &&
              downloadDir &&
              !activeFile && (
                <div className="flex items-start gap-2 rounded-[14px] border border-hairline bg-canvas/40 px-3 py-2.5 text-[11.5px] leading-relaxed text-muted">
                  <Info size={13.5} className="mt-0.5 shrink-0 text-faint" />
                  <span>{t("browse.download.noFile")}</span>
                </div>
              )}
            {activeVersion &&
              !downloadPaid &&
              downloadDir &&
              activeFile &&
              (versionTask ? (
                <>
                  <ModelDownloadCard
                    task={versionTask}
                    onPause={() => onPauseDownload(versionTask.id)}
                    onResume={() => onResumeDownload(versionTask.id)}
                    onCancel={() => onCancelDownload(versionTask.id)}
                    onClear={() => onClearDownload(versionTask.id)}
                    onReveal={() => onRevealDownload(versionTask.target_path)}
                  />
                  {(versionTask.status === "failed" ||
                    versionTask.status === "cancelled") && (
                    <button
                      type="button"
                      onClick={() => void startDownload()}
                      disabled={startingDownload}
                      className={DOWNLOAD_BTN}
                    >
                      {startingDownload ? (
                        <Loader2 size={15} className="spin" />
                      ) : (
                        <Download size={15} />
                      )}
                      {t("browse.download.retry")}
                    </button>
                  )}
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void startDownload()}
                    disabled={startingDownload}
                    className={DOWNLOAD_BTN}
                  >
                    {startingDownload ? (
                      <Loader2 size={15} className="spin" />
                    ) : (
                      <Download size={15} />
                    )}
                    {startingDownload
                      ? t("browse.download.starting")
                      : t("browse.download.button")}
                  </button>
                  <p className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-center text-[11px] text-faint">
                    <SavePathPicker
                      baseDir={downloadDir}
                      downloadSubfolders={downloadSubfolders}
                      onChangeDownloadSubfolder={onChangeDownloadSubfolder}
                      onOpenComfySettings={onOpenComfySettings}
                    />
                    {isLoraKind(model.kind) && autoAddLora && (
                      <span className="text-leaf-icon">
                        · {t("browse.download.autoAddHint")}
                      </span>
                    )}
                  </p>
                </>
              ))}
            {activeShelfStatus === "otherVersion" && (
              <p className="flex items-center justify-center gap-1.5 text-center text-[11px] text-muted">
                <LoraShelfMark status="otherVersion" />
                {t("lora.shelf.otherVersion")}
              </p>
            )}
            <AddButton
              state={addState}
              shelf={activeShelfExact}
              label={t("browse.addLora")}
              onAdd={() => onAdd(activeVersion?.id ?? versionId)}
            />
            <button
              type="button"
              onClick={() => void api.openUrl(pageUrl)}
              className="flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-full border border-hairline bg-transparent text-[12.5px] font-medium text-muted transition-colors hover:border-line-hover hover:text-ink"
            >
              <ArrowUpRight size={14} />
              {t("browse.detail.open")}
            </button>
          </footer>
        </aside>
      </div>

      {galleryOpen && (
        <CivitaiGallery
          model={model}
          version={activeVersion}
          versionId={galleryVersionId}
          domain={domain}
          maxNsfw={maxNsfw}
          reactions={reactions}
          reactionBusy={reactionBusy}
          heartDeltas={heartDeltas}
          onReactImage={onReactImage}
          fallback={galleryFallback}
          pending={modelPending || (feedLoading && count === 0)}
          fallbackFailed={failed || feedFailed}
          onOpenImage={onOpenImage}
          onClose={() => setGalleryOpen(false)}
          onCloseCard={onClose}
          suspended={suspended}
        />
      )}

      {userOpen && model.username && (
        <CivitaiUserProfile
          username={model.username}
          domain={domain}
          maxNsfw={maxNsfw}
          reactions={reactions}
          reactionBusy={reactionBusy}
          heartDeltas={heartDeltas}
          onReactImage={onReactImage}
          onOpenImage={onOpenImage}
          onClose={() => setUserOpen(false)}
          onCloseDetail={onClose}
          suspended={suspended}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- shell

export function CivitaiDetail(props: CivitaiDetailProps) {
  const reduce = useReducedMotion() ?? false;
  const { target } = props;
  /** Dialog panel the resource action bubbles are confined to. */
  const panelRef = useRef<HTMLDivElement | null>(null);
  const body = useMemo(() => {
    if (target.kind === "image") {
      return (
        <ImageDetail
          item={target.item}
          domain={props.domain}
          addState={props.addState}
          maxNsfw={props.maxNsfw}
          reactions={props.reactions}
          reactionBusy={props.reactionBusy}
          heartDeltas={props.heartDeltas}
          onReactImage={props.onReactImage}
          onAdd={props.onAdd}
          onOpenImage={props.onOpenImage}
          onOpenModelInApp={props.onOpenModelInApp}
          suspended={props.suspended}
          boundaryRef={panelRef}
          onClose={props.onClose}
          onSelectTag={props.onSelectTag}
          onPrev={props.onPrev}
          onNext={props.onNext}
          hasPrev={props.hasPrev}
          hasNext={props.hasNext}
        />
      );
    }
    return (
      <ModelDetail
        item={target.item}
        domain={props.domain}
        addState={props.addState}
        maxNsfw={props.maxNsfw}
        reactions={props.reactions}
        reactionBusy={props.reactionBusy}
        heartDeltas={props.heartDeltas}
        onReactImage={props.onReactImage}
        onAdd={props.onAdd}
        onOpenImage={props.onOpenImage}
        suspended={props.suspended}
        onClose={props.onClose}
        onSelectTag={props.onSelectTag}
        tasks={props.tasks}
        onDownload={props.onDownload}
        onPauseDownload={props.onPauseDownload}
        onResumeDownload={props.onResumeDownload}
        onCancelDownload={props.onCancelDownload}
        onClearDownload={props.onClearDownload}
        onRevealDownload={props.onRevealDownload}
        autoAddLora={props.autoAddLora}
        downloadSubfolders={props.downloadSubfolders}
        onChangeDownloadSubfolder={props.onChangeDownloadSubfolder}
        onOpenComfySettings={props.onOpenComfySettings}
      />
    );
  }, [
    target,
    props.domain,
    props.addState,
    props.maxNsfw,
    props.reactions,
    props.reactionBusy,
    props.heartDeltas,
    props.onReactImage,
    props.onAdd,
    props.onOpenModelInApp,
    props.onOpenImage,
    props.suspended,
    props.onPrev,
    props.onNext,
    props.hasPrev,
    props.hasNext,
    props.onClose,
    props.onSelectTag,
    props.tasks,
    props.onDownload,
    props.onPauseDownload,
    props.onResumeDownload,
    props.onCancelDownload,
    props.onClearDownload,
    props.onRevealDownload,
    props.autoAddLora,
    props.downloadSubfolders,
    props.onChangeDownloadSubfolder,
    props.onOpenComfySettings,
  ]);

  return (
    <div
      aria-hidden={props.suspended || undefined}
      data-lenis-prevent
      className="fixed inset-0 z-[120] flex items-center justify-center p-4 sm:p-6"
    >
      <motion.div
        className="absolute inset-0 bg-black/72 backdrop-blur-md"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.22, ease: EASE }}
        onClick={props.onClose}
        aria-hidden
      />
      <motion.div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        initial={reduce ? { opacity: 0 } : { opacity: 0, y: 18, scale: 0.975 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={reduce ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.985 }}
        transition={
          reduce
            ? { duration: 0.16, ease: EASE }
            : { type: "spring", stiffness: 320, damping: 32, mass: 0.9 }
        }
        className="browse-detail-panel relative flex h-[min(88vh,900px)] w-full max-w-[1180px] flex-col overflow-hidden rounded-[24px] border md:flex-row"
      >
        {body}
      </motion.div>
    </div>
  );
}

