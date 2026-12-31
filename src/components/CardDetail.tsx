import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Check,
  Pencil,
  Plus,
  X,
  ImageOff,
  Maximize2,
  Star,
  Loader2,
  User,
  Cpu,
  Boxes,
  ExternalLink,
  Download,
  Workflow,
  ArrowUpRight,
  List,
  ListTree,
  SquareArrowOutUpRight
} from "lucide-react";
import { open as openFileDialog, save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { useI18n } from "../i18n";
import { api, assetUrl } from "../lib/api";
import { modKey } from "../lib/platform";
import type { CardDetail as CardDetailType, ImageInfo, LoraItem, TagCount } from "../lib/types";
import { isLoraKind } from "../lib/types";
import { useImagePaste } from "../lib/useImagePaste";
import { Stars } from "./Stars";
import { TagInput } from "./TagInput";
import { useToast } from "./Toasts";
import { CivitaiLinkButton } from "./CivitaiLinkButton";
import { LoraMenu, resKindLabel } from "./LoraMenu";
import { WorkflowMenu } from "./WorkflowMenu";
import { LoraEditor, applyLoraDraft, type LoraDraft } from "./LoraEditor";
import { PromptPager } from "./PromptPager";
import { ConfirmDeleteButton } from "./ConfirmDeleteButton";
import { DetailPinControl } from "./DetailPinControl";
import { LoraShelfMark } from "./LoraShelfMark";
import {
  lookupLoraShelf,
  useLoraShelfIndex,
  type LoraShelfStatus,
} from "../lib/loraShelfIndex";
import { IMAGE_EXTS } from "./Editor";

/** Branches shown per side before the tree folds behind "Show all (N)". */
const LORA_TREE_PREVIEW_PER_SIDE = 4;
const LORA_VIEW_STORAGE = "ps-lora-view";

/** Four directional pebble silhouettes (20px/5px diagonal contrast). */
const LORA_SHAPES = [
  "rounded-[20px_5px_20px_5px]",
  "rounded-[5px_20px_5px_20px]",
  "rounded-[20px_5px_5px_20px]",
  "rounded-[5px_20px_20px_5px]"
] as const;

function loraNumericWeight(value: string): number {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : 1;
}

/** True when the LoRA strength differs from the neutral 1 (including custom text weights). */
function isTunedLora(lora: LoraItem): boolean {
  return lora.value.trim() !== "" && loraNumericWeight(lora.value) !== 1;
}

/** High strength at the top of the tree → low strength at the bottom. */
function sortLorasByStrength(loras: LoraItem[]): LoraItem[] {
  return loras
    .map((l, i) => ({ l, i }))
    .sort((a, b) => loraNumericWeight(b.l.value || "1") - loraNumericWeight(a.l.value || "1") || a.i - b.i)
    .map(({ l }) => l);
}

function loraShape(lora: LoraItem): string {
  let h = 0;
  for (let i = 0; i < lora.name.length; i++) h = (h * 31 + lora.name.charCodeAt(i)) >>> 0;
  return LORA_SHAPES[h % LORA_SHAPES.length];
}

/** Desktop-file-name base for an exported card: checkpoint first, then the
 *  opening words of the prompt, with reserved characters stripped. */
function exportFileName(card: CardDetailType): string {
  const raw = (card.checkpoint ?? "").trim() || card.prompt.trim().split(/\s+/)[0] || "";
  const clean = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "")
    .replace(/\s+/g, "-")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 48)
    .replace(/[-.]+$/g, "");
  return `${clean || "promptshelf-card"}.png`;
}

/** Sequential assignment to left/right branches in strength order — never
 *  reorders within a side, forms organic 1–2 branch runs instead of a zipper. */
function splitLoraBranches(sorted: LoraItem[]): [LoraItem[], LoraItem[]] {
  const cols: [LoraItem[], LoraItem[]] = [[], []];
  const mass = [0, 20]; // right side starts dropped by mt-5 (20px)
  let prev = -1;
  for (const lora of sorted) {
    const lines = Math.min(2, Math.max(1, Math.ceil(lora.name.length / 24)));
    const height = 78 + (lines - 1) * 16 + 10;
    const target = mass[0] + (prev === 0 ? -22 : 0) <= mass[1] + (prev === 1 ? -22 : 0) ? 0 : 1;
    cols[target].push(lora);
    mass[target] += height;
    prev = target;
  }
  return cols;
}

interface CardDetailProps {
  card: CardDetailType;
  /** Mirrors the pinned state of the tile this panel was opened from. */
  pinned: boolean;
  onTogglePin: (id: string, pinned: boolean) => void;
  /** Active prompt page shared with App: 0 is the main prompt, n is variant n-1. */
  promptIdx: number;
  onPromptIdxChange: (idx: number) => void;
  /** Text the pager is showing instead of the stored page (a translation). */
  promptOverride: { cardId: string; idx: number; text: string } | null;
  onPromptOverride: (page: { cardId: string; idx: number; text: string } | null) => void;
  /** Target language for prompt translation ("" → not set up). */
  translateLang: string;
  /** Opens settings focused on the translation section. */
  onOpenSettings: () => void;
  /** Tags already used across the prompt shelf, for the edit mode's tag hints. */
  suggestions: TagCount[];
  /** Starts a background CivitAI lora import from a model page link. */
  onImportLora: (url: string) => void;
  /** Opens a CivitAI model page in the in-app model card stacked over the shelf. */
  onOpenModelInApp: (url: string) => void;
  /** True while another card (the in-app model preview) sits above this one. */
  suspended?: boolean;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onChanged: (card: CardDetailType) => void;
  onDeleted: () => void;
  /** A tag chip was clicked: close the card and search the shelf by it. */
  onSelectTag?: (tag: string) => void;
  /** Opens this card in its own window; omitted when already detached. */
  onOpenInWindow?: () => void;
  /** Fills the window edge-to-edge instead of floating over the shelf. */
  detached?: boolean;
}

export function CardDetail({ card, pinned, onTogglePin, promptIdx, onPromptIdxChange, promptOverride, onPromptOverride, translateLang, onOpenSettings, suggestions, onImportLora, onOpenModelInApp, suspended = false, hasPrev, hasNext, onPrev, onNext, onClose, onChanged, onDeleted, onSelectTag, onOpenInWindow, detached = false }: CardDetailProps) {
  const { t, formatDate } = useI18n();
  const { toast } = useToast();
  const [mainIdx, setMainIdx] = useState(0);
  const [copied, setCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const reduceMotion = useReducedMotion();
  const [armImage, setArmImage] = useState<string | null>(null);
  const [zoom, setZoom] = useState(false);
  /** Open lora action bubble: the chip it anchors to. */
  const [loraMenu, setLoraMenu] = useState<{ lora: LoraItem; anchor: HTMLElement } | null>(null);
  const [lorasExpanded, setLorasExpanded] = useState(false);
  const [copiedAllLoras, setCopiedAllLoras] = useState(false);
  const [loraView, setLoraView] = useState<"tree" | "list">(() => {
    try {
      return window.localStorage.getItem(LORA_VIEW_STORAGE) === "list" ? "list" : "tree";
    } catch {
      return "tree";
    }
  });
  /** Open workflow dropdown: the "Open" button it anchors to. */
  const [workflowMenu, setWorkflowMenu] = useState<{ anchor: HTMLElement } | null>(null);
  /** Dialog panel the lora bubble is confined to. */
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [workflowSaving, setWorkflowSaving] = useState(false);
  const [exporting, setExporting] = useState(false);

  const promptPages = [card.prompt, ...card.variants];
  const storedPrompt = promptPages[Math.min(promptIdx, promptPages.length - 1)] ?? "";
  // A translation only stands in while it belongs to this card and page; the
  // footer copy button and ⌘C both follow whatever the pager shows.
  const activePrompt =
    promptOverride && promptOverride.cardId === card.id && promptOverride.idx === promptIdx
      ? promptOverride.text
      : storedPrompt;

  const handleDisplayedPrompt = useCallback(
    (page: { idx: number; text: string } | null) => {
      onPromptOverride(page ? { cardId: card.id, ...page } : null);
    },
    [card.id, onPromptOverride]
  );

  // The import's loras list also carries other CivitAI resources (upscalers,
  // embeddings, workflows) tagged with their kind; they render as plain links
  // in their own section, no action bubble.
  const loraEntries = useMemo(
    () => (card.loras ?? []).filter((l) => isLoraKind(l.kind)),
    [card.loras],
  );
  const otherRes = useMemo(
    () => (card.loras ?? []).filter((l) => !isLoraKind(l.kind)),
    [card.loras],
  );

  // One lookup per prompt lora against the shared shelf index (URL origin
  // first, then normalised name) so both the list and the tree share marks.
  const shelfIndex = useLoraShelfIndex();
  const loraShelfMarks = useMemo(() => {
    const marks = new Map<LoraItem, LoraShelfStatus>();
    for (const lora of loraEntries) {
      const status = lookupLoraShelf(lora, shelfIndex);
      if (status) marks.set(lora, status);
    }
    return marks;
  }, [loraEntries, shelfIndex]);

  // ---------------------------------------------------------------- edit mode
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState(0);
  const [prompt, setPrompt] = useState(card.prompt);
  const [negativePrompt, setNegativePrompt] = useState(card.negative_prompt ?? "");
  const [copiedNeg, setCopiedNeg] = useState(false);
  const [note, setNote] = useState(card.note ?? "");
  const [rating, setRating] = useState(card.rating);
  const [tags, setTags] = useState<string[]>(card.tags);
  const [author, setAuthor] = useState(card.author ?? "");
  const [baseModel, setBaseModel] = useState(card.base_model ?? "");
  const [checkpoint, setCheckpoint] = useState(card.checkpoint ?? "");
  const [loras, setLoras] = useState<LoraItem[]>(card.loras ?? []);
  const [loraDraft, setLoraDraft] = useState<LoraDraft | null>(null);

  // keep the draft readable from the Escape handler
  const loraDraftRef = useRef<LoraDraft | null>(null);
  useEffect(() => {
    loraDraftRef.current = loraDraft;
  }, [loraDraft]);

  useEffect(() => {
    setMainIdx(0);
    setCopied(false);
    setConfirmDelete(false);
    setArmImage(null);
    setZoom(false);
    setLoraMenu(null);
    setLorasExpanded(false);
    setCopiedAllLoras(false);
    setWorkflowMenu(null);
    setWorkflowSaving(false);
    setExporting(false);
    setEditing(false);
    setSaving(false);
    setPrompt(card.prompt);
    setNegativePrompt(card.negative_prompt ?? "");
    setCopiedNeg(false);
    setNote(card.note ?? "");
    setRating(card.rating);
    setTags(card.tags);
    setAuthor(card.author ?? "");
    setBaseModel(card.base_model ?? "");
    setCheckpoint(card.checkpoint ?? "");
    setLoras(card.loras ?? []);
    setLoraDraft(null);
  }, [card.id]);

  useEffect(() => {
    if (suspended) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (workflowMenu) {
        // the dropdown owns Esc first (its own capture listener dismisses it)
        e.preventDefault();
        e.stopPropagation();
        setWorkflowMenu(null);
        return;
      }
      if (loraMenu) {
        // the bubble owns Esc first (its own capture listener dismisses it)
        e.preventDefault();
        e.stopPropagation();
        setLoraMenu(null);
        return;
      }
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
        // Esc inside a LoRA draft cancels the draft first
        if (loraDraftRef.current) {
          setLoraDraft(null);
          return;
        }
        setEditing(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [zoom, editing, loraMenu, workflowMenu, suspended]);

  const startEdit = useCallback(() => {
    setPrompt(card.prompt);
    setNegativePrompt(card.negative_prompt ?? "");
    setNote(card.note ?? "");
    setRating(card.rating);
    setTags(card.tags);
    setAuthor(card.author ?? "");
    setBaseModel(card.base_model ?? "");
    setCheckpoint(card.checkpoint ?? "");
    setLoras(card.loras ?? []);
    setLoraDraft(null);
    setEditing(true);
  }, [card]);

  const saveEdit = useCallback(async () => {
    if (!prompt.trim() && card.prompt.trim()) {
      toast(t("toast.promptRequired"), "error");
      return;
    }
    setSaving(true);
    try {
      await api.updateCard({
        id: card.id,
        prompt: prompt.trim(),
        variants: card.variants,
        negative_prompt: negativePrompt.trim(),
        note,
        rating,
        tags,
        loras: applyLoraDraft(loras, loraDraft),
        author: author.trim() || null,
        checkpoint: checkpoint.trim() || null,
        base_model: baseModel.trim() || null,
        meta: card.meta ?? []
      });
      const fresh = await api.getCard(card.id);
      onChanged(fresh);
      setEditing(false);
    } catch {
      toast(t("toast.error"), "error");
    } finally {
      setSaving(false);
    }
  }, [card, loras, loraDraft, note, onChanged, prompt, negativePrompt, rating, t, tags, toast, author, baseModel, checkpoint]);

  // ---------------------------------------------------------------- actions

  const copyText = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        try {
          await api.copyText(text);
        } catch {
          toast(t("toast.error"), "error");
          return false;
        }
      }
      return true;
    },
    [t, toast]
  );

  const copyPrompt = useCallback(async () => {
    if (await copyText(activePrompt)) {
      setCopied(true);
      toast(t("toast.copied"));
      window.setTimeout(() => setCopied(false), 1600);
    }
  }, [activePrompt, copyText, t, toast]);

  const copyNegative = useCallback(async () => {
    if (await copyText(card.negative_prompt ?? "")) {
      setCopiedNeg(true);
      toast(t("toast.copied"));
      window.setTimeout(() => setCopiedNeg(false), 1600);
    }
  }, [card.negative_prompt, copyText, t, toast]);

  const copyLora = useCallback(
    async (lora: LoraItem) => {
      if (await copyText(`<lora:${lora.name}:${lora.value || "1"}>`)) {
        toast(t("toast.loraCopied"));
      }
    },
    [copyText, t, toast]
  );

  const copyAllLoras = useCallback(async () => {
    const tags = loraEntries.map((l) => `<lora:${l.name}:${l.value || "1"}>`).join(" ");
    if (await copyText(tags)) {
      setCopiedAllLoras(true);
      toast(t("toast.loraCopied"));
      window.setTimeout(() => setCopiedAllLoras(false), 1600);
    }
  }, [copyText, loraEntries, t, toast]);

  const switchLoraView = (next: "tree" | "list") => {
    setLoraMenu(null);
    setLoraView(next);
    try {
      window.localStorage.setItem(LORA_VIEW_STORAGE, next);
    } catch {
      // private mode / storage disabled — session state still works
    }
  };

  const sortedLoras = sortLorasByStrength(loraEntries);
  const [leftAll, rightAll] = splitLoraBranches(sortedLoras);
  const leftPreview = leftAll.slice(0, LORA_TREE_PREVIEW_PER_SIDE);
  const rightPreview = rightAll.slice(0, LORA_TREE_PREVIEW_PER_SIDE);
  const leftExtra = leftAll.slice(LORA_TREE_PREVIEW_PER_SIDE);
  const rightExtra = rightAll.slice(LORA_TREE_PREVIEW_PER_SIDE);
  const hasHiddenLoras = leftExtra.length + rightExtra.length > 0;

  const openLoraFrom = (l: LoraItem, anchor: HTMLElement) => setLoraMenu({ lora: l, anchor });

  const renderExtraBranch = (items: LoraItem[], side: "left" | "right", key: string) => (
    <AnimatePresence initial={false}>
      {lorasExpanded && items.length > 0 && (
        <motion.div
          key={key}
          initial={reduceMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
          animate={reduceMotion ? { opacity: 1 } : { height: "auto", opacity: 1 }}
          exit={reduceMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
          transition={reduceMotion ? { duration: 0.12 } : { duration: 0.3, ease: [0.32, 0.72, 0, 1] }}
          className="overflow-hidden"
        >
          <div className="flex flex-col gap-2.5 pt-2.5">
            {items.map((lora, i) => (
              <LoraBranch
                key={`${lora.name}-extra-${side}-${i}`}
                lora={lora}
                side={side}
                active={loraMenu?.lora.name === lora.name}
                shelf={loraShelfMarks.get(lora) ?? null}
                onOpen={openLoraFrom}
              />
            ))}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  const rate = useCallback(
    async (v: number) => {
      if (editing) {
        setRating(v); // saved together with the edit
        return;
      }
      try {
        await api.updateCard({
          id: card.id,
          prompt: card.prompt,
          variants: card.variants,
          negative_prompt: card.negative_prompt ?? "",
          note: card.note ?? "",
          rating: v,
          tags: card.tags,
          loras: card.loras ?? [],
          author: card.author ?? null,
          checkpoint: card.checkpoint ?? null,
          base_model: card.base_model ?? null,
          meta: card.meta ?? []
        });
        onChanged({ ...card, rating: v });
      } catch {
        toast(t("toast.error"), "error");
      }
    },
    [card, editing, onChanged, t, toast]
  );

  const refresh = useCallback(async () => {
    const fresh = await api.getCard(card.id);
    onChanged(fresh);
    return fresh;
  }, [card.id, onChanged]);

  const savedFile = card.workflow?.saved_file ?? null;

  /** "Открыть папку" — the platform reveals the file in the file manager,
   *  highlighting it (Finder on macOS). */
  const openSavedFolder = useCallback(() => {
    const p = card.workflow?.saved_file;
    if (!p) return;
    api.revealFile(p).catch(() => toast(t("toast.error"), "error"));
  }, [card.workflow?.saved_file, t, toast]);

  /** Pushes the saved JSON into the local ComfyUI and opens it as a tab. */
  const openInComfy = useCallback(() => {
    if (!card.workflow?.saved_file) return;
    api
      .openWorkflowInComfy(card.id)
      .then(() => toast(t("detail.workflow.openedInComfy")))
      .catch((e) => {
        const code = String(e);
        if (code.includes("COMFYUI_NOT_RUNNING")) toast(t("detail.workflow.notRunning"), "error");
        else if (code.includes("COMFYUI_") || code.includes("WORKFLOW_")) {
          toast(t("detail.workflow.openFailed"), "error");
        } else toast(t("toast.error"), "error");
      });
  }, [card.id, card.workflow?.saved_file, t, toast]);

  const saveWorkflow = useCallback(async () => {
    if (!card.workflow) return;
    setWorkflowSaving(true);
    try {
      await api.saveWorkflow(card.id);
      toast(t("detail.workflow.saved"));
      await refresh();
    } catch {
      toast(t("toast.error"), "error");
    } finally {
      setWorkflowSaving(false);
    }
  }, [card.id, card.workflow, refresh, t, toast]);

  const exportCardPng = useCallback(async () => {
    if (exporting) return;
    try {
      const path = await saveFileDialog({
        title: t("detail.export.dialogTitle"),
        defaultPath: exportFileName(card),
        filters: [{ name: "PNG", extensions: ["png"] }]
      });
      if (!path) return;
      setExporting(true);
      const res = await api.exportCardPng(card.id, path);
      if (res.workflow_embedded) {
        toast(t("detail.export.doneWorkflow"));
      } else if (res.workflow_expected && res.workflow_error) {
        toast(t("detail.export.doneNoWorkflow"), "info");
      } else {
        toast(t("detail.export.done"));
      }
    } catch {
      toast(t("toast.error"), "error");
    } finally {
      setExporting(false);
    }
  }, [card, exporting, t, toast]);

  const deleteImage = useCallback(
    async (img: ImageInfo) => {
      try {
        await api.deleteCardImage(img.id);
        await refresh();
        setArmImage(null);
      } catch {
        toast(t("toast.error"), "error");
      }
    },
    [refresh, t, toast]
  );

  const setCover = useCallback(
    async (img: ImageInfo) => {
      try {
        await api.setCover(img.id);
        await refresh();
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
            await api.addCardImage(card.id, p);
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
  }, [card.id, refresh, t, toast]);

  const removeCard = useCallback(async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      window.setTimeout(() => setConfirmDelete(false), 3200);
      return;
    }
    try {
      await api.deleteCard(card.id);
      toast(t("toast.deleted"));
      onDeleted();
    } catch {
      toast(t("toast.error"), "error");
    }
  }, [card.id, confirmDelete, onDeleted, t, toast]);

  // ⌘V/Ctrl+V drops clipboard images straight onto this card while editing
  useImagePaste({
    active: editing,
    addImage: useCallback((p: string) => api.addCardImage(card.id, p), [card.id]),
    afterAdd: refresh,
    onBusy: useCallback((d: number) => setAdding((n) => Math.max(0, n + d)), [])
  });

  const main = card.images[Math.min(mainIdx, card.images.length - 1)];

  return (
    <div
      aria-hidden={suspended || undefined}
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
            <DetailPinControl pinned={pinned} onToggle={() => onTogglePin(card.id, !pinned)} />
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
                <span className="text-[13px]">{t("detail.noImages")}</span>
              </div>
            )}
            {card.images.length > 1 && (
              <span className="absolute top-4 right-5 rounded-full bg-black/55 px-2.5 py-1 text-[11px] font-medium text-white">
                {t("detail.imageOf", { i: mainIdx + 1, n: card.images.length })}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2 overflow-x-auto px-6 pt-1 pb-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {card.images.map((img, i) => (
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
                {card.images.length > 1 && (
                  <button
                    type="button"
                    aria-label={t("editor.makeCover")}
                    onClick={(e) => {
                      e.stopPropagation();
                      setCover(img);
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
              <div className="text-[11.5px] text-faint">
                {t("detail.added")} · {formatDate(card.created_at)}
              </div>
              <div className="mt-2">
                <Stars value={editing ? rating : card.rating} size={17} onChange={rate} />
              </div>
            </div>
            <div className="flex items-center gap-1">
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
              <button type="button" className="btn-icon press -mr-2 cursor-pointer" aria-label={t("action.close")} onClick={onClose}>
                <X size={18} />
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-7 pb-2">
            {editing ? (
              <>
                <section>
                  <label className="t-section block" htmlFor="detail-prompt">
                    {t("editor.prompt")}
                  </label>
                  <textarea
                    id="detail-prompt"
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder={t("editor.prompt.placeholder")}
                    spellCheck={false}
                    rows={6}
                    className="field mt-2 resize-none select-text"
                  />
                </section>

                <section>
                  <label className="t-section block" htmlFor="detail-negative">
                    {t("editor.negative")}
                  </label>
                  <textarea
                    id="detail-negative"
                    value={negativePrompt}
                    onChange={(e) => setNegativePrompt(e.target.value)}
                    placeholder={t("editor.negative.placeholder")}
                    spellCheck={false}
                    rows={2}
                    className="field mt-2 resize-none select-text"
                  />
                </section>

                <LoraEditor loras={loras} onChange={setLoras} draft={loraDraft} onDraft={setLoraDraft} t={t} />

                <section className="grid gap-5 sm:grid-cols-3">
                  <div>
                    <label className="t-section block" htmlFor="detail-author">
                      {t("editor.author")}
                    </label>
                    <input
                      id="detail-author"
                      type="text"
                      value={author}
                      onChange={(e) => setAuthor(e.target.value)}
                      placeholder={t("editor.author.placeholder")}
                      spellCheck={false}
                      className="field mt-2 select-text"
                    />
                  </div>
                  <div>
                    <label className="t-section block" htmlFor="detail-base-model">
                      {t("editor.baseModel")}
                    </label>
                    <input
                      id="detail-base-model"
                      type="text"
                      value={baseModel}
                      onChange={(e) => setBaseModel(e.target.value)}
                      placeholder={t("editor.baseModel.placeholder")}
                      spellCheck={false}
                      className="field mt-2 select-text"
                    />
                  </div>
                  <div>
                    <label className="t-section block" htmlFor="detail-checkpoint">
                      {t("editor.checkpoint")}
                    </label>
                    <input
                      id="detail-checkpoint"
                      type="text"
                      value={checkpoint}
                      onChange={(e) => setCheckpoint(e.target.value)}
                      placeholder={t("editor.checkpoint.placeholder")}
                      spellCheck={false}
                      className="field mt-2 select-text"
                    />
                  </div>
                </section>

                <section>
                  <label className="t-section block" htmlFor="detail-note">
                    {t("editor.note")}
                  </label>
                  <textarea
                    id="detail-note"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={t("editor.note.placeholder")}
                    rows={2}
                    className="field mt-2 resize-none select-text"
                  />
                </section>

                <section>
                  <label className="t-section block" htmlFor="detail-tag-input">
                    {t("editor.tags")}
                  </label>
                  <TagInput
                    id="detail-tag-input"
                    tags={tags}
                    onChange={setTags}
                    suggestions={suggestions}
                    placeholder={t("editor.tags.placeholder")}
                  />
                </section>
              </>
            ) : (
              <>
                <PromptPager
                  card={card}
                  idx={promptIdx}
                  onIdxChange={onPromptIdxChange}
                  onChanged={onChanged}
                  copyText={copyText}
                  translateLang={translateLang}
                  onOpenSettings={onOpenSettings}
                  onDisplayedPrompt={handleDisplayedPrompt}
                  keyboardDisabled={suspended || zoom || loraMenu !== null || workflowMenu !== null}
                />

                {card.negative_prompt && (
                  <section className="group/negative relative">
                    <div className="flex items-center justify-between">
                      <p className="text-[10.5px] font-semibold tracking-[0.07em] text-faint uppercase select-none">{t("detail.negative")}</p>
                      <button
                        type="button"
                        aria-label={t("action.copy")}
                        title={t("action.copy")}
                        onClick={copyNegative}
                        className="press -mr-1 flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-md text-faint opacity-0 transition-opacity duration-150 group-hover/negative:opacity-100 hover:bg-parchment hover:text-ink"
                      >
                        {copiedNeg ? <Check size={12.5} /> : <Copy size={12.5} />}
                      </button>
                    </div>
                    <div className="mt-2 mb-1 rounded-xl bg-parchment px-4 py-3.5 text-[13.5px] leading-[1.62] whitespace-pre-wrap text-muted select-text">
                      {card.negative_prompt}
                    </div>
                  </section>
                )}

                {loraEntries.length > 0 && (
                  <section className="group/loras">
                    <div className="flex items-center justify-between">
                      <div className="flex items-baseline gap-2">
                        <p className="text-[10.5px] font-semibold tracking-[0.07em] text-faint uppercase select-none">{t("detail.loras")}</p>
                        <span className="text-[15px] font-light leading-none text-muted tabular-nums">{loraEntries.length}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <LoraStrengthSparkline loras={loraEntries} />
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            aria-label={loraView === "tree" ? t("detail.lora.listView") : t("detail.lora.treeView")}
                            aria-pressed={loraView === "list"}
                            title={loraView === "tree" ? t("detail.lora.listView") : t("detail.lora.treeView")}
                            onClick={() => switchLoraView(loraView === "tree" ? "list" : "tree")}
                            className={`press -mr-0.5 flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-md transition-all duration-150 focus-visible:opacity-100 ${
                              loraView === "list"
                                ? "bg-parchment text-action opacity-100"
                                : "text-faint opacity-55 group-hover/loras:opacity-100 group-focus-within/loras:opacity-100 hover:bg-parchment hover:text-ink"
                            }`}
                          >
                            {loraView === "tree" ? <List size={13} /> : <ListTree size={13} />}
                          </button>
                          <button
                            type="button"
                            aria-label={t("detail.lora.copyAll")}
                            title={t("detail.lora.copyAll")}
                            onClick={copyAllLoras}
                            className="press -mr-1 flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-md text-faint opacity-55 transition-opacity duration-150 group-hover/loras:opacity-100 group-focus-within/loras:opacity-100 focus-visible:opacity-100 hover:bg-parchment hover:text-ink"
                          >
                            {copiedAllLoras ? <Check size={12.5} /> : <Copy size={12.5} />}
                          </button>
                        </div>
                      </div>
                    </div>

                    {loraView === "list" ? (
                      /* Compact single-column list — all LoRAs in strength order */
                      <div id="detail-lora-list" className="mt-1.5 overflow-hidden rounded-xl bg-parchment">
                        <div className="divide-y divide-line-soft">
                          {sortedLoras.map((lora, i) => {
                            const menuOpen = loraMenu?.lora.name === lora.name;
                            return (
                              <button
                                key={`${lora.name}-row-${i}`}
                                type="button"
                                aria-haspopup="menu"
                                aria-expanded={menuOpen}
                                title={`<lora:${lora.name}:${lora.value || "1"}>`}
                                onClick={(e) => openLoraFrom(lora, e.currentTarget)}
                                className={`group flex h-[30px] w-full cursor-pointer items-center gap-2.5 px-3 text-left transition-colors duration-150 focus-visible:rounded-lg focus-visible:-outline-offset-2 ${
                                  menuOpen ? "bg-card" : "hover:bg-card"
                                }`}
                              >
                                <span
                                  className={`min-w-0 flex-1 truncate text-[12px] transition-colors duration-150 ${
                                    menuOpen ? "text-ink" : "text-body group-hover:text-ink"
                                  }`}
                                >
                                  {lora.name.replace(/-/g, "\u2011")}
                                </span>
                                <span
                                  className={`min-w-[28px] shrink-0 text-right text-[11px] tabular-nums ${
                                    isTunedLora(lora) ? "font-semibold text-action" : "text-muted"
                                  }`}
                                >
                                  {lora.value || "1"}
                                </span>
                                <LoraShelfMark status={loraShelfMarks.get(lora) ?? null} />
                                <ChevronDown
                                  size={11}
                                  className={`shrink-0 text-faint transition-transform duration-200 ${menuOpen ? "rotate-180" : ""}`}
                                />
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : (
                      <>
                        {/* Tree: central trunk with branches on both sides, high strength at top */}
                        <div
                          id="detail-lora-list"
                          className="relative mt-3 grid grid-cols-[minmax(0,1fr)_24px_minmax(0,1fr)] items-start"
                        >
                          <div
                            aria-hidden
                            className="pointer-events-none absolute top-2 bottom-2 left-1/2 w-[2px] -translate-x-1/2 rounded-full bg-line-hover"
                          />

                          <div className="flex flex-col">
                            <div className="flex flex-col gap-2.5">
                              {leftPreview.map((lora, i) => (
                                <LoraBranch
                                  key={`${lora.name}-l-${i}`}
                                  lora={lora}
                                  side="left"
                                  active={loraMenu?.lora.name === lora.name}
                                  shelf={loraShelfMarks.get(lora) ?? null}
                                  onOpen={openLoraFrom}
                                />
                              ))}
                            </div>
                            {renderExtraBranch(leftExtra, "left", "extra-l")}
                          </div>

                          <div /> {/* middle track reserved for the trunk */}

                          <div className="mt-5 flex flex-col">
                            <div className="flex flex-col gap-2.5">
                              {rightPreview.map((lora, i) => (
                                <LoraBranch
                                  key={`${lora.name}-r-${i}`}
                                  lora={lora}
                                  side="right"
                                  active={loraMenu?.lora.name === lora.name}
                                  shelf={loraShelfMarks.get(lora) ?? null}
                                  onOpen={openLoraFrom}
                                />
                              ))}
                            </div>
                            {renderExtraBranch(rightExtra, "right", "extra-r")}
                          </div>
                        </div>

                        {hasHiddenLoras && (
                          <div className="mt-2.5 flex items-baseline gap-3 pl-0.5">
                            <button
                              type="button"
                              aria-expanded={lorasExpanded}
                              aria-controls="detail-lora-list"
                              onClick={() => {
                                setLoraMenu(null);
                                setLorasExpanded((v) => !v);
                              }}
                              className="inline-flex cursor-pointer items-center gap-1 text-[12px] font-medium text-action transition-opacity duration-150 hover:opacity-75"
                            >
                              <span>{lorasExpanded ? t("detail.lora.showLess") : t("detail.lora.showAll", { n: loraEntries.length })}</span>
                              <ChevronDown size={12} className={`transition-transform duration-200 ${lorasExpanded ? "rotate-180" : ""}`} />
                            </button>
                            <span className="text-[10.5px] tracking-[0.04em] text-faint tabular-nums">
                              {lorasExpanded
                                ? String(loraEntries.length).padStart(2, "0")
                                : String(leftPreview.length + rightPreview.length).padStart(2, "0")}{" "}
                              / {String(loraEntries.length).padStart(2, "0")}
                            </span>
                          </div>
                        )}
                      </>
                    )}
                  </section>
                )}

                {otherRes.length > 0 && (
                  <section>
                    <p className="text-[10.5px] font-semibold tracking-[0.07em] text-faint uppercase select-none">{t("detail.otherRes")}</p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {otherRes.map((res, i) => {
                        const label = resKindLabel(res.kind as string, t);
                        const cls = `flex items-center gap-2 rounded-full border bg-card py-1 pl-3 pr-2.5 text-[12px] text-body ${
                          res.url ? "press cursor-pointer border-hairline transition-colors hover:border-line-hover" : "cursor-default border-hairline"
                        }`;
                        const inner = (
                          <>
                            <span className="max-w-[190px] truncate">{res.name}</span>
                            <span className="rounded-full bg-parchment px-2 py-0.5 text-[10.5px] leading-tight text-muted">
                              {label}
                            </span>
                            {res.url && <ExternalLink size={11} className="shrink-0 text-faint" />}
                          </>
                        );
                        return res.url ? (
                          <button
                            key={`${res.name}-${i}`}
                            type="button"
                            title={res.url}
                            aria-label={`${res.name} — ${label}`}
                            onClick={() => void api.openUrl(res.url as string).catch(() => toast(t("toast.error"), "error"))}
                            className={cls}
                          >
                            {inner}
                          </button>
                        ) : (
                          <span key={`${res.name}-${i}`} title={res.name} className={cls}>
                            {inner}
                          </span>
                        );
                      })}
                    </div>
                  </section>
                )}

                {card.workflow && (
                  <section>
                    <p className="text-[10.5px] font-semibold tracking-[0.07em] text-faint uppercase select-none">{t("detail.workflow")}</p>
                    <div className="mt-2 overflow-hidden rounded-xl border border-hairline bg-parchment">
                      <div className="flex items-center gap-3 px-3.5 pt-3.5">
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-hairline bg-card text-action shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
                          <Workflow size={16} strokeWidth={1.7} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline gap-1.5 text-[12.5px]">
                            <span className="font-medium text-ink">{card.workflow.engine}</span>
                            <span className="text-faint">·</span>
                            <span className="text-muted">{t("detail.workflow.nodes", { n: card.workflow.node_count })}</span>
                            {card.workflow.group_count > 0 && (
                              <>
                                <span className="text-faint">·</span>
                                <span className="text-muted">{t("detail.workflow.groups", { n: card.workflow.group_count })}</span>
                              </>
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] text-faint">
                            {savedFile ? t("detail.workflow.already") : t("detail.workflow.hint")}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            if (savedFile) {
                              const anchor = e.currentTarget;
                              setWorkflowMenu((cur) => (cur ? null : { anchor }));
                            } else {
                              saveWorkflow();
                            }
                          }}
                          disabled={workflowSaving}
                          title={savedFile ? t("detail.workflow.open") : t("detail.workflow.download")}
                          aria-label={savedFile ? t("detail.workflow.open") : t("detail.workflow.download")}
                          aria-haspopup={savedFile ? "menu" : undefined}
                          aria-expanded={savedFile ? workflowMenu !== null : undefined}
                          className={`flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border bg-card pr-2.5 pl-2 text-[11.5px] font-medium text-ink transition-colors disabled:cursor-default disabled:opacity-60 ${
                            savedFile && workflowMenu ? "border-line-active" : "border-hairline hover:border-line-hover"
                          }`}
                        >
                          {workflowSaving ? (
                            <Loader2 size={12.5} className="spin" />
                          ) : savedFile ? (
                            <ExternalLink size={12} className="text-muted" />
                          ) : (
                            <Download size={12.5} className="text-muted" />
                          )}
                          <span>{savedFile ? t("detail.workflow.open") : t("detail.workflow.downloadShort")}</span>
                          {savedFile && (
                            <ChevronDown
                              size={11}
                              className={`opacity-55 transition-transform duration-200 ${workflowMenu ? "rotate-180" : ""}`}
                            />
                          )}
                        </button>
                      </div>
                      {card.workflow.node_types.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 px-3.5 pt-3 pb-3.5">
                          {card.workflow.node_types.map((node) => (
                            <span
                              key={node.name}
                              title={`${node.name}: ${node.count}`}
                              className="flex items-center gap-1.5 rounded-full border border-hairline bg-card py-0.5 pr-1 pl-2 text-[11px] text-body"
                            >
                              <span className="max-w-[160px] truncate">{node.name}</span>
                              <span className="rounded-full bg-parchment px-1.5 text-[10px] leading-[15px] text-faint tabular-nums">
                                {node.count}
                              </span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </section>
                )}

                {(card.author || card.base_model || card.checkpoint || card.source_url) && (
                  <section className="flex flex-wrap gap-x-5 gap-y-1.5">
                    {card.author && (
                      <span className="flex cursor-default items-center gap-1.5 text-[12.5px] text-muted" title={t("editor.author")}>
                        <User size={12.5} className="shrink-0 text-faint" />
                        <span className="max-w-[220px] truncate">{card.author}</span>
                      </span>
                    )}
                    {card.base_model && (
                      <span className="flex cursor-default items-center gap-1.5 text-[12.5px] text-muted" title={t("editor.baseModel")}>
                        <Boxes size={12.5} className="shrink-0 text-faint" />
                        <span className="max-w-[220px] truncate">{card.base_model}</span>
                      </span>
                    )}
                    {card.checkpoint && (
                      <span className="flex cursor-default items-center gap-1.5 text-[12.5px] text-muted" title={t("editor.checkpoint")}>
                        <Cpu size={12.5} className="shrink-0 text-faint" />
                        <span className="max-w-[240px] truncate">{card.checkpoint}</span>
                      </span>
                    )}
                    {card.source_url && (
                      <CivitaiLinkButton
                        url={card.source_url}
                        label={t("detail.civitaiPage")}
                        boundaryRef={panelRef}
                        onOpenInApp={onOpenModelInApp}
                        onOpenInBrowser={(url) => void api.openUrl(url).catch(() => toast(t("toast.error"), "error"))}
                      />
                    )}
                  </section>
                )}

                {card.note && (
                  <section>
                    <p className="text-[10.5px] font-semibold tracking-[0.07em] text-faint uppercase select-none">{t("detail.note")}</p>
                    <p className="mt-1.5 text-[13px] leading-relaxed whitespace-pre-wrap text-muted select-text">{card.note}</p>
                  </section>
                )}

                <section>
                  <p className="text-[10.5px] font-semibold tracking-[0.07em] text-faint uppercase select-none">{t("detail.other")}</p>
                  {(card.meta?.length ?? 0) > 0 && (
                    <div className="mt-2 rounded-xl bg-parchment px-4 py-3 text-[12.5px]">
                      {card.meta.map((row) => (
                        <div key={row.k} className="flex gap-3 py-[1.5px]">
                          <span className="w-[96px] shrink-0 text-faint">{row.k}</span>
                          <span className="min-w-0 break-all text-body select-text">{row.v}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="mt-2.5 flex items-center justify-between gap-3">
                    <span className="min-w-0 text-[11px] leading-snug text-faint">{t("detail.export.hint")}</span>
                    <button
                      type="button"
                      onClick={() => void exportCardPng()}
                      disabled={exporting}
                      title={t("detail.export.dialogTitle")}
                      className="flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-card pr-2.5 pl-2 text-[11.5px] font-medium text-ink transition-colors hover:border-line-hover disabled:cursor-default disabled:opacity-60"
                    >
                      {exporting ? (
                        <Loader2 size={12.5} className="spin" />
                      ) : (
                        <Download size={12.5} className="text-muted" />
                      )}
                      <span>{exporting ? t("detail.export.busy") : t("detail.export")}</span>
                    </button>
                  </div>
                </section>

                {card.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {card.tags.map((tag) =>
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
              </>
            )}
          </div>

          <div className="flex items-center gap-2 border-t border-line-soft px-7 py-4">
            {editing ? (
              <>
                <button type="button" className="btn-ghost press cursor-pointer" onClick={() => setEditing(false)}>
                  {t("action.cancel")}
                </button>
                <button type="button" className="btn-primary press min-w-0 flex-1 cursor-pointer" onClick={saveEdit} disabled={saving}>
                  {saving && <Loader2 size={14} className="spin" />}
                  <span className="truncate">{t("action.save")}</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn-primary press min-w-0 cursor-pointer flex-1 disabled:cursor-default disabled:opacity-40"
                  onClick={copyPrompt}
                  disabled={!activePrompt.trim()}
                >
                  {copied ? <Check size={15} /> : <Copy size={14.5} />}
                  <span className="truncate">{copied ? t("toast.copied") : t("action.copy")}</span>
                  <kbd className="kbd hidden border-on-ink/30 bg-transparent text-on-ink/70 xl:flex">{modKey}C</kbd>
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
                  title={t("detail.deleteTitle")}
                  onClick={removeCard}
                />
              </>
            )}
          </div>
        </div>
      </div>

      {/* lora action bubble: copy the tag / import to LoraShelf / open the page.
          Clicking elsewhere closes it — the backdrop sits under the portalled menu. */}
      {loraMenu && <div className="fixed inset-0 z-[125]" onMouseDown={() => setLoraMenu(null)} aria-hidden />}
      <LoraMenu
        menu={loraMenu}
        boundaryRef={panelRef}
        onClose={() => setLoraMenu(null)}
        onCopy={copyLora}
        onImport={(url) => {
          onImportLora(url);
          toast(t("toast.importStarted"));
        }}
        onOpenInApp={onOpenModelInApp}
        onOpenPage={(url) => void api.openUrl(url).catch(() => toast(t("toast.error"), "error"))}
      />

      {/* workflow "Open" dropdown: ComfyUI or the Workflows folder, kept inside the dialog */}
      {workflowMenu && <div className="fixed inset-0 z-[125]" onMouseDown={() => setWorkflowMenu(null)} aria-hidden />}
      <WorkflowMenu
        menu={workflowMenu}
        boundaryRef={panelRef}
        onClose={() => setWorkflowMenu(null)}
        onOpenInComfy={openInComfy}
        onOpenFolder={openSavedFolder}
      />

      {zoom && main && (
        <div
          className="anim-fade fixed inset-0 z-[110] flex cursor-zoom-out items-center justify-center bg-black/92 p-10"
          onClick={() => setZoom(false)}
        >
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

/** One branch of the LoRA tree: identical card anatomy for every weight
 *  (including "1"), joined to the central trunk by a twig and a node bead. */
function LoraBranch({
  lora,
  side,
  active,
  shelf,
  onOpen
}: {
  lora: LoraItem;
  side: "left" | "right";
  active: boolean;
  shelf: LoraShelfStatus | null;
  onOpen: (lora: LoraItem, anchor: HTMLElement) => void;
}) {
  const tuned = isTunedLora(lora);
  const raw = Number.parseFloat(lora.value);
  const pct = Number.isFinite(raw) ? Math.round((Math.min(3, Math.max(0.14, Math.abs(raw))) / 3) * 100) : 33;
  const negative = Number.isFinite(raw) && raw < 0;
  const isLeft = side === "left";

  return (
    <div className="group/branch relative">
      {/* gently curved twig: leaves the trunk 4px above the card's midpoint and
          arches down into the card — gravity curve, not a right-angle bus */}
      <svg
        aria-hidden
        viewBox="0 0 12 12"
        className={`pointer-events-none absolute top-1/2 -mt-2 h-3 w-3 overflow-visible transition-colors duration-150 ${
          isLeft ? "-right-3" : "-left-3"
        } ${
          active
            ? "text-action/75"
            : tuned
              ? "text-action/35 group-hover/branch:text-action/75"
              : "text-line-hover group-hover/branch:text-action/60"
        }`}
      >
        <path
          d={isLeft ? "M 0 4 C 5 4, 7 9, 12 9" : "M 12 4 C 7 4, 5 9, 0 9"}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.25}
          strokeLinecap="round"
        />
      </svg>
      {/* node bead at the point where the twig leaves the trunk */}
      <span
        aria-hidden
        className={`pointer-events-none absolute top-1/2 -mt-[6.5px] h-[5px] w-[5px] rounded-full transition-colors duration-150 ${
          isLeft ? "-right-[14.5px]" : "-left-[14.5px]"
        } ${active || tuned ? "bg-action" : "bg-line-active group-hover/branch:bg-action"}`}
      />

      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={active}
        title={`<lora:${lora.name}:${lora.value || "1"}>`}
        onClick={(e) => onOpen(lora, e.currentTarget)}
        className={`press group relative flex w-full cursor-pointer flex-col items-start border px-3.5 py-2.5 text-left transition-[transform,background-color,border-color] duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] focus-visible:-outline-offset-2 ${loraShape(lora)} ${
          active ? "border-action/50 bg-card" : "border-hairline bg-parchment hover:border-line-hover hover:bg-card"
        }`}
      >
        <span className="flex w-full items-center justify-between gap-2">
          <span className={`text-[14px] leading-none font-semibold tracking-[-0.02em] tabular-nums ${tuned ? "text-action" : "text-body"}`}>
            {lora.value || "1"}
          </span>
          <span className="flex items-center gap-1">
            <LoraShelfMark status={shelf} />
            <ArrowUpRight
              size={12}
              className={`transition-all duration-150 ${
                active ? "text-action opacity-100" : "text-faint opacity-0 group-hover/branch:opacity-100"
              }`}
            />
          </span>
        </span>

        <span className="mt-1.5 line-clamp-2 w-full min-w-0 break-all text-[12px] leading-[1.3] font-medium text-ink">
          {lora.name.replace(/-/g, "\u2011")}
        </span>

        <span className="mt-2.5 flex h-[2.5px] w-full overflow-hidden rounded-full bg-hairline" aria-hidden>
          <span
            className={`block h-full rounded-full transition-[width] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${
              tuned ? "bg-action" : "bg-ink/30"
            } ${negative ? "ml-auto" : ""}`}
            style={{ width: `${pct}%` }}
          />
        </span>
      </button>
    </div>
  );
}

/** Tiny diverging profile of the LoRA strengths against the neutral 1.0 —
 *  non-unit weights spike as blue needles, unit weights stay beads on a line. */
function LoraStrengthSparkline({ loras }: { loras: LoraItem[] }) {
  const W = 72;
  const H = 22;
  const BASE = 12.5;
  const n = loras.length;
  const step = W / Math.max(1, n);
  const barW = Math.max(1.6, Math.min(2.6, step * 0.62));

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-[22px] w-[72px] shrink-0" aria-hidden="true">
      <line x1={0} x2={W} y1={BASE} y2={BASE} className="stroke-faint" strokeWidth={0.75} opacity={0.25} />
      {loras.map((lora, i) => {
        const w = lora.value.trim() ? loraNumericWeight(lora.value) : 1;
        const dev = Math.max(-3, Math.min(3, w - 1));
        const cx = i * step + step / 2;
        const label = `${lora.name}: ${lora.value || "1"}`;
        if (dev === 0) {
          return (
            <circle key={i} cx={cx} cy={BASE} r={1.05} className="fill-faint" opacity={0.5}>
              <title>{label}</title>
            </circle>
          );
        }
        const h = dev > 0 ? (dev / 3) * 11 : (Math.abs(dev) / 3) * 7;
        return (
          <rect
            key={i}
            x={cx - barW / 2}
            y={dev > 0 ? BASE - h : BASE + 1}
            width={barW}
            height={dev > 0 ? h - 0.5 : h}
            rx={barW / 2}
            className="fill-action"
          >
            <title>{label}</title>
          </rect>
        );
      })}
    </svg>
  );
}
