import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { animate, createTimeline, utils } from "animejs";
import { useReducedMotion } from "motion/react";
import { ClipboardPaste, FolderOpen, ImagePlus, Loader2, X, Star, AlertCircle } from "lucide-react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { useI18n } from "../i18n";
import { modKey } from "../lib/platform";
import { api, assetUrl } from "../lib/api";
import type { AppSettings, CardDetail, DuplicateHit, ImageMetadata, LoraItem, MetaItem, PasteImageResult, StagedImage, TagCount, WorkflowInfo } from "../lib/types";
import { Stars } from "./Stars";
import { TagInput } from "./TagInput";
import { useToast } from "./Toasts";
import { LoraEditor, applyLoraDraft, type LoraDraft } from "./LoraEditor";
import { DuplicateDialog } from "./DuplicateDialog";
import { RecognizedMeta } from "./RecognizedMeta";
import { DraftBar } from "./DraftBar";
import {
  readPromptDrafts,
  useDraftAutosave,
  type AnyStoredDraft,
  type PromptDraftData,
} from "../lib/drafts";

export const IMAGE_EXTS = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff"];

/** Trim clipboard text into a prompt suggestion, or `null` when there is none. */
function clipboardPrompt(raw: string | null): string | null {
  if (!raw) return null;
  const text = raw.replace(/\r\n?/g, "\n").trim();
  return text ? text : null;
}

/** Drop an unaccepted temp preview without surfacing cleanup failures. */
function discardTemp(path: string) {
  void api.discardTemp(path).catch(() => undefined);
}

function discardDroppedDraftImages(dropped: AnyStoredDraft[]) {
  for (const draft of dropped) {
    for (const path of draft.data.images) discardTemp(path);
  }
}

/** True when the file carried at least one generation field worth prefilling. */
function hasImageMeta(m: ImageMetadata): boolean {
  return (
    m.promptshelf != null ||
    m.prompt.trim() !== "" ||
    m.negative_prompt.trim() !== "" ||
    m.checkpoint.trim() !== "" ||
    m.base_model.trim() !== "" ||
    m.loras.length > 0 ||
    m.meta.length > 0
  );
}

interface EditorProps {
  card: CardDetail | null;
  staged: StagedImage[];
  onStaged: (next: StagedImage[]) => void;
  settings: AppSettings | null;
  groupId: string;
  /** Tags already used across the prompt shelf, for the tag field's hints. */
  suggestions: TagCount[];
  onClose: () => void;
  onSaved: (detail: CardDetail) => void;
  /** Shown in the duplicate dialog: jump to the already-stored card. */
  onOpenExisting?: (id: string) => void;
  /** Which saved draft to restore; null starts a fresh, blank new-card form. */
  draftId?: string | null;
  /** Detach from the restored draft and start another blank one. */
  onNewDraft?: () => void;
  /** Drafts-on-shelf off: storage keeps at most one draft and New is hidden. */
  singleDraft?: boolean;
}

export function Editor({ card, staged, onStaged, settings, groupId, suggestions, onClose, onSaved, onOpenExisting, draftId = null, onNewDraft, singleDraft = false }: EditorProps) {
  const { t } = useI18n();
  const { toast } = useToast();
  const isNew = card === null;

  // Read the requested draft once on mount; the new-card form starts from it.
  const [bootDraft] = useState(() => {
    if (!isNew || !draftId) return null;
    return readPromptDrafts().find((d) => d.id === draftId) ?? null;
  });
  const restored = bootDraft?.data;

  const [prompt, setPrompt] = useState(restored?.prompt ?? card?.prompt ?? "");
  const [negativePrompt, setNegativePrompt] = useState(restored?.negativePrompt ?? card?.negative_prompt ?? "");
  const [note, setNote] = useState(restored?.note ?? card?.note ?? "");
  const [tags, setTags] = useState<string[]>(restored?.tags ?? card?.tags ?? []);
  const [rating, setRating] = useState(restored?.rating ?? card?.rating ?? 0);
  const [loras, setLoras] = useState<LoraItem[]>(restored?.loras ?? card?.loras ?? []);
  const [author, setAuthor] = useState(restored?.author ?? card?.author ?? "");
  const [baseModel, setBaseModel] = useState(restored?.baseModel ?? card?.base_model ?? "");
  const [checkpoint, setCheckpoint] = useState(restored?.checkpoint ?? card?.checkpoint ?? "");
  // "Other metadata" from an import travels with the card; edited nowhere.
  const [meta, setMeta] = useState<MetaItem[]>(restored?.meta ?? card?.meta ?? []);
  // Prompt variants, compact workflow summary and origin key restored from an
  // exported PromptShelf PNG; travel with the card on save.
  const [variants, setVariants] = useState<string[]>(restored?.variants ?? card?.variants ?? []);
  const [workflow, setWorkflow] = useState<WorkflowInfo | null>(restored?.workflow ?? card?.workflow ?? null);
  const [restoredSourceKey, setRestoredSourceKey] = useState<string | null>(restored?.sourceKey ?? null);
  // Generation metadata recognized in a dropped/picked image (new card only).
  const [recognized, setRecognized] = useState<ImageMetadata | null>(restored?.recognized ?? null);
  // Restored draft images were already accounted for; don't re-prefill over them.
  const metaSeenRef = useRef<Set<string>>(new Set(restored?.images ?? []));
  const [loraDraft, setLoraDraft] = useState<LoraDraft | null>(null);
  const [removed, setRemoved] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // duplicate warning for the new-card flow (`null` = dialog hidden)
  const [dupHits, setDupHits] = useState<DuplicateHit[] | null>(null);
  // the staged image just accepted from the clipboard ghost settles in
  const [settledPath, setSettledPath] = useState<string | null>(null);
  const dupProceedRef = useRef(false);
  const [draftRestored, setDraftRestored] = useState(() => restored != null);
  // Draft images whose previews are still being rebuilt from their temp paths.
  const [pendingPaths, setPendingPaths] = useState<string[]>(() => {
    if (!restored) return [];
    const have = new Set(staged.map((s) => s.path));
    return restored.images.filter((p) => !have.has(p));
  });

  const reduce = useReducedMotion() ?? false;
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const busyRef = useRef(false);

  // Latest generation fields, readable from async metadata callbacks without
  // refetching the whole effect chain.
  const fieldsRef = useRef({ prompt, negativePrompt, note, tags, rating, loras, author, checkpoint, baseModel, meta, variants, workflow });
  fieldsRef.current = { prompt, negativePrompt, note, tags, rating, loras, author, checkpoint, baseModel, meta, variants, workflow };

  const applyRecognized = useCallback((m: ImageMetadata) => {
    const saved = m.promptshelf;
    if (saved) {
      // Full PromptShelf card payload: restore every field, not just the
      // generator-visible prompt/settings.
      const next = {
        prompt: saved.prompt,
        negativePrompt: saved.negative_prompt,
        note: saved.note,
        tags: saved.tags,
        rating: saved.rating,
        loras: saved.loras,
        author: saved.author ?? "",
        checkpoint: saved.checkpoint ?? "",
        baseModel: saved.base_model,
        meta: saved.meta,
        variants: saved.variants,
        workflow: saved.workflow ?? null
      };
      setPrompt(next.prompt);
      setNegativePrompt(next.negativePrompt);
      setNote(next.note);
      setTags(next.tags);
      setRating(next.rating);
      setLoras(next.loras);
      setAuthor(next.author);
      setCheckpoint(next.checkpoint);
      setBaseModel(next.baseModel);
      setMeta(next.meta);
      setVariants(next.variants);
      setWorkflow(next.workflow);
      setRestoredSourceKey(saved.source_key ?? null);
      setError(null);
      fieldsRef.current = { ...fieldsRef.current, ...next };
      toast(t("editor.restoredToast"), "info");
      return;
    }
    const keepPrompt = m.prompt.trim() === "";
    if (!keepPrompt) setPrompt(m.prompt);
    setNegativePrompt(m.negative_prompt);
    setLoras(m.loras);
    setCheckpoint(m.checkpoint);
    setBaseModel(m.base_model);
    setMeta(m.meta);
    setError(null);
    fieldsRef.current = {
      ...fieldsRef.current,
      prompt: keepPrompt ? fieldsRef.current.prompt : m.prompt,
      negativePrompt: m.negative_prompt,
      loras: m.loras,
      checkpoint: m.checkpoint,
      baseModel: m.base_model,
      meta: m.meta
    };
  }, [t, toast]);

  // New card: read generation metadata (ComfyUI / A1111) from each newly
  // staged image. When the form is still empty, prefill it right away; the
  // “recognized” preview keeps an explicit Apply button for later edits.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isNew) return;
    const pending = staged.filter((s) => !metaSeenRef.current.has(s.path));
    if (pending.length === 0) return;
    for (const img of pending) metaSeenRef.current.add(img.path);
    void (async () => {
      for (const img of pending) {
        let found: ImageMetadata | null = null;
        try {
          found = await api.readImageMetadata(img.path);
        } catch {
          found = null;
        }
        if (!mountedRef.current || !found || !hasImageMeta(found)) continue;
        setRecognized(found);
        const cur = fieldsRef.current;
        const untouched =
          cur.prompt.trim() === "" &&
          cur.negativePrompt.trim() === "" &&
          cur.note.trim() === "" &&
          cur.tags.length === 0 &&
          cur.rating === 0 &&
          cur.loras.length === 0 &&
          cur.author.trim() === "" &&
          cur.checkpoint.trim() === "" &&
          cur.baseModel.trim() === "" &&
          cur.meta.length === 0 &&
          cur.variants.length === 0 &&
          cur.workflow === null;
        if (untouched) applyRecognized(found);
      }
    })();
  }, [applyRecognized, isNew, staged]);

  // keep latest staged in a ref for stable callbacks
  const stagedRef = useRef(staged);
  useEffect(() => {
    stagedRef.current = staged;
  }, [staged]);

  const commitStaged = useCallback(
    (next: StagedImage[]) => {
      stagedRef.current = next;
      onStaged(next);
    },
    [onStaged]
  );

  const appendStaged = useCallback(
    (items: StagedImage[]) => {
      const cur = stagedRef.current;
      const seen = new Set(cur.map((s) => s.path));
      const add = items.filter((it) => !seen.has(it.path));
      if (add.length === 0) return;
      commitStaged([...cur, ...add]);
    },
    [commitStaged]
  );

  const addTemp = useCallback(
    async (res: { temp_path: string; preview: string } | null) => {
      if (!res) return false;
      setSettledPath(res.temp_path);
      appendStaged([{ path: res.temp_path, preview: res.preview }]);
      return true;
    },
    [appendStaged]
  );

  // Draft images come back as temp paths; their previews are rebuilt lazily
  // so localStorage never carries base64 frames.
  const hydrateSeq = useRef(0);
  const pendingRef = useRef(pendingPaths);
  pendingRef.current = pendingPaths;
  useEffect(() => {
    const missing = pendingRef.current;
    if (missing.length === 0) return;
    const seq = ++hydrateSeq.current;
    let alive = true;
    void (async () => {
      const results = await Promise.allSettled(
        missing.map(async (p) => ({ p, preview: await api.previewImage(p) }))
      );
      if (!alive || seq !== hydrateSeq.current) return;
      const restoredImgs: StagedImage[] = [];
      for (const r of results) {
        if (r.status === "fulfilled" && r.value.preview) {
          restoredImgs.push({ path: r.value.p, preview: r.value.preview });
        }
      }
      if (restoredImgs.length > 0) {
        const cur = stagedRef.current;
        const seen = new Set(cur.map((s) => s.path));
        const add = restoredImgs.filter((it) => !seen.has(it.path));
        if (add.length > 0) commitStaged([...add, ...cur]);
      }
      setPendingPaths([]);
    })();
    return () => {
      alive = false;
    };
  }, [commitStaged]);

  // ------------------------------------------------------------ draft autosave

  const effectiveLoras = useMemo(() => applyLoraDraft(loras, loraDraft), [loras, loraDraft]);
  const imagePaths = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const s of staged) {
      if (!seen.has(s.path)) {
        seen.add(s.path);
        out.push(s.path);
      }
    }
    for (const p of pendingPaths) {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return out;
  }, [staged, pendingPaths]);

  const draftPayload = useMemo<PromptDraftData | null>(() => {
    if (!isNew) return null;
    const hasContent =
      prompt.trim() !== "" ||
      negativePrompt.trim() !== "" ||
      note.trim() !== "" ||
      tags.length > 0 ||
      rating > 0 ||
      effectiveLoras.length > 0 ||
      author.trim() !== "" ||
      baseModel.trim() !== "" ||
      checkpoint.trim() !== "" ||
      meta.length > 0 ||
      variants.length > 0 ||
      workflow !== null ||
      imagePaths.length > 0;
    if (!hasContent) return null;
    return {
      prompt,
      negativePrompt,
      note,
      tags,
      rating,
      loras: effectiveLoras,
      author,
      baseModel,
      checkpoint,
      meta,
      variants,
      workflow,
      sourceKey: restoredSourceKey,
      recognized,
      images: imagePaths,
    };
  }, [
    isNew,
    prompt,
    negativePrompt,
    note,
    tags,
    rating,
    effectiveLoras,
    author,
    baseModel,
    checkpoint,
    meta,
    variants,
    workflow,
    restoredSourceKey,
    recognized,
    imagePaths,
  ]);

  const initialDraftPayload = useMemo(() => (isNew && restored ? restored : null), [isNew, restored]);
  const {
    flush: flushDraft,
    clear: clearDraft,
    finalize: finalizeDraft,
  } = useDraftAutosave<PromptDraftData>(
    "prompt",
    draftPayload,
    initialDraftPayload,
    isNew,
    420,
    bootDraft?.id ?? null,
    singleDraft,
    discardDroppedDraftImages
  );

  const closeRef = useRef<() => void>(() => {});
  const handleClose = useCallback(() => {
    const hasDraft = draftPayload !== null;
    const ok = flushDraft();
    if (hasDraft) toast(ok ? t("draft.savedToast") : t("draft.saveError"), ok ? "info" : "error");
    onClose();
  }, [draftPayload, flushDraft, onClose, t, toast]);
  closeRef.current = handleClose;

  const discardDraft = useCallback(() => {
    hydrateSeq.current += 1;
    clearDraft();
    const stagedNow = stagedRef.current;
    const seen = new Set(stagedNow.map((s) => s.path));
    for (const img of stagedNow) discardTemp(img.path);
    for (const p of pendingRef.current) {
      if (!seen.has(p)) discardTemp(p);
    }
    commitStaged([]);
    setPendingPaths([]);
    setPrompt("");
    setNegativePrompt("");
    setNote("");
    setTags([]);
    setRating(0);
    setLoras([]);
    setAuthor("");
    setBaseModel("");
    setCheckpoint("");
    setMeta([]);
    setVariants([]);
    setWorkflow(null);
    setRestoredSourceKey(null);
    setRecognized(null);
    setLoraDraft(null);
    setError(null);
    setSettledPath(null);
    setDupHits(null);
    metaSeenRef.current = new Set();
    dupProceedRef.current = false;
    setDraftRestored(false);
    toast(t("draft.discardedToast"), "info");
  }, [clearDraft, commitStaged, t, toast]);

  // Park this draft before detaching, so a failed write keeps the editor open.
  const handleNewDraft = useCallback(() => {
    if (!onNewDraft || singleDraft) return;
    if (draftPayload !== null && !flushDraft()) {
      toast(t("draft.saveError"), "error");
      return;
    }
    onNewDraft();
  }, [draftPayload, flushDraft, onNewDraft, singleDraft, t, toast]);

  // `undefined` = clipboard not read yet, `null` = no text on the clipboard.
  const [clip, setClip] = useState<string | null | undefined>(isNew ? undefined : null);
  const showClip = isNew && prompt === "" && clip != null;
  const ghostRef = useRef<HTMLDivElement>(null);
  const hintRef = useRef<HTMLSpanElement>(null);
  const flashRef = useRef<HTMLDivElement>(null);
  const ghostAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const hintAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const flashAnimRef = useRef<ReturnType<typeof createTimeline> | null>(null);

  // Clipboard image: held as a preview tile until Tab or a click stages it.
  const [clipImg, setClipImg] = useState<PasteImageResult | null>(null);
  const clipImgRef = useRef<PasteImageResult | null>(null);
  const [promptFocused, setPromptFocused] = useState(false);
  const showClipImage = isNew && clipImg != null;
  const tabTakesImage = showClipImage && !showClip && prompt === "" && promptFocused;
  const imageClipKey = tabTakesImage ? "Tab" : `${modKey}V`;
  const clipTileRef = useRef<HTMLButtonElement>(null);
  const clipHintRef = useRef<HTMLSpanElement>(null);
  const clipTileAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const clipHintAnimRef = useRef<ReturnType<typeof animate> | null>(null);

  const dropClipImg = useCallback(() => {
    const pending = clipImgRef.current;
    if (!pending) return;
    clipImgRef.current = null;
    setClipImg(null);
    discardTemp(pending.temp_path);
  }, []);

  // New card: offer the copied text as a ghost prompt that Tab accepts.
  useEffect(() => {
    if (!isNew) {
      setClip(null);
      return;
    }
    let alive = true;
    const load = async () => {
      const raw = await api.pasteTextFromClipboard().catch(() => null);
      if (!alive) return;
      const next = clipboardPrompt(raw);
      setClip((prev) => (prev === next ? prev : next));
    };
    void load();
    // Coming back with fresh clipboard text refreshes the suggestion.
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [isNew]);

  // New card: hold a clipboard image as a ghost tile in the Images grid.
  // Reading on focus picks up a freshly copied image; anything already staged
  // (or pasted through another route) is not offered a second time.
  useEffect(() => {
    if (!isNew) {
      if (clipImgRef.current) {
        discardTemp(clipImgRef.current.temp_path);
        clipImgRef.current = null;
        setClipImg(null);
      }
      return;
    }
    let alive = true;
    let seq = 0;
    const load = async () => {
      const run = ++seq;
      const res = await api.pasteImageFromClipboard().catch(() => null);
      if (!alive || run !== seq) {
        if (res) discardTemp(res.temp_path);
        return;
      }
      const prev = clipImgRef.current;
      if (!res) {
        if (prev) dropClipImg();
        return;
      }
      if (stagedRef.current.some((s) => s.preview === res.preview)) {
        discardTemp(res.temp_path);
        if (prev) dropClipImg();
        return;
      }
      if (prev && prev.preview === res.preview) {
        discardTemp(res.temp_path);
        return;
      }
      if (prev) discardTemp(prev.temp_path);
      clipImgRef.current = res;
      setClipImg(res);
    };
    void load();
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [dropClipImg, isNew]);

  // A clipboard image staged through another route (Ctrl+V, the Paste button,
  // drop) consumes the pending ghost preview.
  useEffect(() => {
    const pending = clipImgRef.current;
    if (!pending) return;
    if (!staged.some((s) => s.preview === pending.preview)) return;
    dropClipImg();
  }, [dropClipImg, staged]);

  const acceptClipboard = useCallback(() => {
    if (!showClip || !clip) return;
    setPrompt(clip);
    if (error) setError(null);
    const flash = flashRef.current;
    flashAnimRef.current?.cancel();
    flashAnimRef.current = null;
    if (flash && !reduce) {
      utils.set(flash, { opacity: 0 });
      // The ghost lifts away while a soft wash confirms it settled into the field.
      const tl = createTimeline();
      tl.add(flash, { opacity: [0, 1], duration: 120, ease: "out(2)" }).add(flash, {
        opacity: [1, 0],
        duration: 440,
        ease: "out(3)"
      });
      flashAnimRef.current = tl;
    }
    requestAnimationFrame(() => {
      const el = promptRef.current;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      try {
        el.setSelectionRange(end, end);
      } catch {
        /* ignore */
      }
    });
  }, [clip, error, reduce, showClip]);

  // Turn the ghost image into a staged image. The pending temp file is moved
  // to the staged list, so it is cleared from the preview ref before adding.
  const acceptClipImage = useCallback(() => {
    if (!showClipImage) return;
    const img = clipImgRef.current;
    if (!img) return;
    clipImgRef.current = null;
    setClipImg(null);
    void addTemp(img);
    requestAnimationFrame(() => {
      const el = promptRef.current;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      try {
        el.setSelectionRange(end, end);
      } catch {
        /* ignore */
      }
    });
  }, [addTemp, showClipImage]);

  // Reveal the clipboard ghost when it becomes available and let it lift away
  // as soon as the field is claimed (typing or Tab). Reduced motion snaps.
  useLayoutEffect(() => {
    ghostAnimRef.current?.cancel();
    ghostAnimRef.current = null;
    hintAnimRef.current?.cancel();
    hintAnimRef.current = null;
    const ghost = ghostRef.current;
    if (!clip || !ghost) return;
    const hint = hintRef.current;

    if (reduce) {
      utils.set(ghost, { opacity: showClip ? 0.5 : 0, y: showClip ? 0 : -4 });
      if (hint) utils.set(hint, { opacity: showClip ? 1 : 0, x: 0 });
      return;
    }

    if (showClip) {
      utils.set(ghost, { opacity: 0, y: 6 });
      ghostAnimRef.current = animate(ghost, {
        opacity: [0, 0.5],
        y: [6, 0],
        duration: 520,
        ease: "out(3)"
      });
      if (hint) {
        utils.set(hint, { opacity: 0, x: 5 });
        hintAnimRef.current = animate(hint, {
          opacity: [0, 1],
          x: [5, 0],
          duration: 400,
          delay: 160,
          ease: "out(3)"
        });
      }
    } else {
      ghostAnimRef.current = animate(ghost, { opacity: 0, y: -4, duration: 170, ease: "out(2)" });
      if (hint) {
        hintAnimRef.current = animate(hint, { opacity: 0, x: 3, duration: 140, ease: "out(2)" });
      }
    }
  }, [clip, showClip, reduce]);

  // Clipboard image ghost: rises into the Images row while the kbd hint
  // slides in. Reduced motion snaps to the resting state.
  useLayoutEffect(() => {
    clipTileAnimRef.current?.cancel();
    clipTileAnimRef.current = null;
    clipHintAnimRef.current?.cancel();
    clipHintAnimRef.current = null;
    if (!showClipImage) return;
    const tile = clipTileRef.current;
    const hint = clipHintRef.current;
    if (reduce) {
      if (tile) utils.set(tile, { opacity: 1, y: 0, scale: 1 });
      if (hint) utils.set(hint, { opacity: 1, x: 0 });
      return;
    }
    if (tile) {
      utils.set(tile, { opacity: 0, y: 8, scale: 0.96 });
      clipTileAnimRef.current = animate(tile, {
        opacity: [0, 1],
        y: [8, 0],
        scale: [0.96, 1],
        duration: 460,
        ease: "out(3)"
      });
    }
    if (hint) {
      utils.set(hint, { opacity: 0, x: 5 });
      clipHintAnimRef.current = animate(hint, {
        opacity: [0, 1],
        x: [5, 0],
        duration: 380,
        delay: 140,
        ease: "out(3)"
      });
    }
  }, [clipImg?.temp_path, reduce, showClipImage]);

  useEffect(
    () => () => {
      ghostAnimRef.current?.revert();
      hintAnimRef.current?.revert();
      flashAnimRef.current?.revert();
      clipTileAnimRef.current?.revert();
      clipHintAnimRef.current?.revert();
      if (clipImgRef.current) {
        discardTemp(clipImgRef.current.temp_path);
        clipImgRef.current = null;
      }
    },
    []
  );

  const onPromptKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Tab" || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.nativeEvent.isComposing) return;
    if (showClip) {
      e.preventDefault();
      acceptClipboard();
      return;
    }
    if (showClipImage && prompt === "") {
      e.preventDefault();
      acceptClipImage();
    }
  };

  useEffect(() => {
    window.setTimeout(() => promptRef.current?.focus(), 60);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        // Esc inside the LoRA draft cancels the edit instead of the whole dialog
        if (loraDraftRef.current) {
          setLoraDraft(null);
          return;
        }
        closeRef.current();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const pasteFromClipboard = useCallback(async () => {
    setImporting((n) => n + 1);
    try {
      const res = await api.pasteImageFromClipboard();
      // Pasting replaces any preview the ghost was holding.
      dropClipImg();
      if (!res) {
        toast(t("toast.imageCopied"), "info");
        return;
      }
      await addTemp(res);
    } catch {
      toast(t("toast.error"), "error");
    } finally {
      setImporting((n) => n - 1);
    }
  }, [addTemp, dropClipImg, t, toast]);

  const chooseFiles = useCallback(async () => {
    try {
      const picked = await openFileDialog({
        multiple: true,
        title: t("editor.choose"),
        filters: [{ name: "Images", extensions: IMAGE_EXTS }]
      });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      setImporting((n) => n + paths.length);
      try {
        for (const p of paths) {
          try {
            const preview = await api.previewImage(p);
            appendStaged([{ path: p, preview }]);
          } catch {
            toast(t("toast.error"), "error");
          }
        }
      } finally {
        setImporting((n) => n - paths.length);
      }
    } catch {
      toast(t("toast.error"), "error");
    }
  }, [appendStaged, t, toast]);

  // DOM paste: image files come as blobs (copied files), screenshots handled natively
  useEffect(() => {
    const onPaste = async (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith("image/"));
      if (files.length > 0) {
        e.preventDefault();
        // Pasting replaces any preview the ghost was holding.
        dropClipImg();
        busyRef.current = true;
        setImporting((n) => n + files.length);
        try {
          for (const f of files) {
            const bytes = new Uint8Array(await f.arrayBuffer());
            const res = await api.saveTempImage(bytes);
            if (res) await addTemp(res);
          }
        } catch {
          toast(t("toast.error"), "error");
        } finally {
          setImporting((n) => n - files.length);
          busyRef.current = false;
        }
        return;
      }
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (!text && !busyRef.current) {
        e.preventDefault();
        pasteFromClipboard();
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [addTemp, dropClipImg, pasteFromClipboard, t, toast]);

  // keep the draft readable from the Escape handler below
  const loraDraftRef = useRef(loraDraft);
  useEffect(() => {
    loraDraftRef.current = loraDraft;
  }, [loraDraft]);

  const save = useCallback(async () => {
    if (!prompt.trim() && (!card || card.prompt.trim())) {
      setError(t("editor.error.prompt"));
      promptRef.current?.focus();
      return;
    }
    setSaving(true);
    try {
      const finalLoras = applyLoraDraft(loras, loraDraft);
      if (card) {
        await api.updateCard({
          id: card.id,
          prompt: prompt.trim(),
          variants: card.variants,
          negative_prompt: negativePrompt.trim(),
          note,
          rating,
          tags,
          loras: finalLoras,
          author: author.trim() || null,
          checkpoint: checkpoint.trim() || null,
          base_model: baseModel.trim() || null,
          meta
        });
        for (const id of removed) {
          await api.deleteCardImage(id);
        }
        for (const img of staged) {
          await api.addCardImage(card.id, img.path);
        }
        const fresh = await api.getCard(card.id);
        onSaved(fresh);
      } else {
        // the card is about to be created — its draft is no longer needed
        // duplicate gate: warn before creating (normalized prompt text match;
        // the CivitAI flow warns on source_key upstream, before any download)
        if (!dupProceedRef.current) {
          const hits = await api.checkDuplicates({ prompt: prompt.trim(), source_key: null });
          if (hits.length > 0) {
            setDupHits(hits);
            setSaving(false);
            return;
          }
        }
        dupProceedRef.current = false;
        const created = await api.createCard({
          prompt: prompt.trim(),
          variants,
          negative_prompt: negativePrompt.trim(),
          note,
          rating,
          tags,
          loras: finalLoras,
          group_id: groupId,
          images: imagePaths,
          author: author.trim() || null,
          checkpoint: checkpoint.trim() || null,
          base_model: baseModel.trim() || null,
          meta,
          workflow,
          source_key: restoredSourceKey
        });
        finalizeDraft();
        onSaved(created);
      }
    } catch (e) {
      const msg = String(e);
      toast(msg.includes("PROMPT_REQUIRED") ? t("toast.promptRequired") : t("toast.error"), "error");
      setSaving(false);
    }
  }, [card, groupId, imagePaths, loras, loraDraft, note, onSaved, prompt, negativePrompt, rating, removed, staged, t, tags, toast, author, baseModel, checkpoint, meta, variants, workflow, restoredSourceKey, finalizeDraft]);

  const existing = (card?.images ?? []).filter((i) => !removed.includes(i.id));
  const hasImages = existing.length > 0 || staged.length > 0 || pendingPaths.length > 0;
  const formatLabel = settings?.format === "webp" ? "WebP" : "JPEG";

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-6">
      <div className="anim-fade absolute inset-0 bg-zinc-950/35" onClick={handleClose} aria-hidden />
      <div
        role="dialog"
        aria-modal="true"
        style={{ width: "min(760px, 94vw)" }}
        className="anim-panel relative flex max-h-[88vh] flex-col overflow-hidden rounded-panel bg-card shadow-panel"
      >
        <div className="flex items-center justify-between px-8 pt-6 pb-2">
          <h2 className="t-display text-[20px] text-ink">{card ? t("editor.edit.title") : t("editor.new.title")}</h2>
          <button type="button" className="btn-icon press -mr-2 cursor-pointer" aria-label={t("action.close")} onClick={handleClose}>
            <X size={17} />
          </button>
        </div>

        {isNew && draftRestored && (
          <DraftBar
            onDiscard={discardDraft}
            onNew={onNewDraft && !singleDraft ? handleNewDraft : undefined}
            className="mx-8 mt-1"
          />
        )}

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-8 pt-3 pb-2">
          {isNew && recognized && <RecognizedMeta meta={recognized} />}

          <section>
            <div className="flex items-center justify-between gap-3">
              <label className="t-section block" htmlFor="editor-prompt">
                {t("editor.prompt")}
              </label>
              {isNew && clip && (
                <span
                  ref={hintRef}
                  id="editor-prompt-clipboard-hint"
                  aria-hidden={!showClip}
                  className="clipboard-hint"
                >
                  <kbd className="kbd">Tab</kbd>
                  <span>{t("editor.prompt.clipboardHint")}</span>
                </span>
              )}
            </div>
            <div className="relative mt-2">
              <textarea
                id="editor-prompt"
                ref={promptRef}
                value={prompt}
                onChange={(e) => {
                  setPrompt(e.target.value);
                  if (error) setError(null);
                }}
                onFocus={() => setPromptFocused(true)}
                onBlur={() => setPromptFocused(false)}
                onKeyDown={onPromptKeyDown}
                placeholder={showClip || clip === undefined ? "" : t("editor.prompt.placeholder")}
                spellCheck={false}
                rows={5}
                className="field block resize-none select-text"
                style={{ minHeight: 110 }}
                aria-describedby={showClip ? "editor-prompt-clipboard-hint" : undefined}
              />
              {isNew && clip && (
                <div ref={ghostRef} className="prompt-ghost" aria-hidden="true">
                  {clip}
                </div>
              )}
              <div ref={flashRef} className="prompt-fill-flash" aria-hidden="true" />
            </div>
            {error && (
              <p className="mt-1.5 flex items-center gap-1.5 text-[12px] text-destructive">
                <AlertCircle size={12.5} />
                {error}
              </p>
            )}
          </section>

          <section>
            <label className="t-section block" htmlFor="editor-negative">
              {t("editor.negative")}
            </label>
            <textarea
              id="editor-negative"
              value={negativePrompt}
              onChange={(e) => setNegativePrompt(e.target.value)}
              placeholder={t("editor.negative.placeholder")}
              spellCheck={false}
              rows={2}
              className="field mt-2 resize-none select-text"
              style={{ minHeight: 44 }}
            />
          </section>

          <section>
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="t-section shrink-0">{t("editor.images")}</span>
                {showClipImage && (
                  <span
                    ref={clipHintRef}
                    id="editor-images-clipboard-hint"
                    className="clipboard-hint"
                  >
                    <kbd className="kbd">{imageClipKey}</kbd>
                    <span>{t("editor.images.clipboardHint")}</span>
                  </span>
                )}
              </div>
              {settings && (
                <span className="text-right text-[11px] text-faint">
                  {t("editor.compressHint", {
                    side: settings.max_side,
                    format: formatLabel,
                    quality: settings.quality
                  })}
                </span>
              )}
            </div>

            <div className="mt-2.5 flex flex-wrap items-start gap-2.5">
              {pendingPaths.map((p, i) => (
                <div
                  key={`pending-${p}`}
                  aria-hidden
                  className="relative h-[96px] w-[96px] shrink-0 animate-pulse overflow-hidden rounded-tile border border-hairline bg-parchment motion-reduce:animate-none"
                >
                  {!card && i === 0 && (
                    <span className="absolute top-1 left-1 flex items-center gap-1 rounded-full bg-black/55 px-1.5 py-0.5 text-[9.5px] font-medium text-white backdrop-blur-sm">
                      <Star size={8.5} className="fill-current" />
                      {t("editor.cover")}
                    </span>
                  )}
                </div>
              ))}

              {existing.map((img, i) => (
                <div key={img.id} className="group relative h-[96px] w-[96px] overflow-hidden rounded-tile border border-hairline bg-parchment">
                  <img src={assetUrl(img.thumb)} alt="" draggable={false} className="no-drag h-full w-full object-cover" />
                  {i === 0 && (
                    <span className="absolute top-1 left-1 flex items-center gap-1 rounded-full bg-black/55 px-1.5 py-0.5 text-[9.5px] font-medium text-white backdrop-blur-sm">
                      <Star size={8.5} className="fill-current" />
                      {t("editor.cover")}
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={t("editor.removeImage")}
                    onClick={() => setRemoved([...removed, img.id])}
                    className="absolute top-1 right-1 flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-full bg-black/55 text-white opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100"
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}

              {staged.map((img, i) => (
                <div
                  key={img.path}
                  className={`group relative h-[96px] w-[96px] overflow-hidden rounded-tile border-2 border-ink/70 bg-parchment${img.path === settledPath ? " image-tile-settle" : ""}`}
                >
                  <img src={img.preview} alt="" draggable={false} className="no-drag h-full w-full object-cover" />
                  {!card && pendingPaths.length === 0 && i === 0 && (
                    <span className="absolute top-1 left-1 flex items-center gap-1 rounded-full bg-black/55 px-1.5 py-0.5 text-[9.5px] font-medium text-white backdrop-blur-sm">
                      <Star size={8.5} className="fill-current" />
                      {t("editor.cover")}
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={t("editor.removeImage")}
                    onClick={() => {
                      discardTemp(img.path);
                      commitStaged(staged.filter((s) => s.path !== img.path));
                    }}
                    className="absolute top-1 right-1 flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-full bg-black/55 text-white opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100"
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}

              {showClipImage && clipImg && (
                <button
                  key={clipImg.temp_path}
                  ref={clipTileRef}
                  type="button"
                  onClick={acceptClipImage}
                  onMouseDown={(e) => e.preventDefault()}
                  aria-label={t("editor.images.clipboardAdd")}
                  aria-describedby="editor-images-clipboard-hint"
                  className="clip-image-tile relative h-[96px] w-[96px] shrink-0 cursor-pointer overflow-hidden rounded-tile border border-dashed border-line-active bg-parchment"
                >
                  <span className="clip-image-ghost">
                    <img src={clipImg.preview} alt="" draggable={false} className="no-drag h-full w-full object-cover" />
                  </span>
                  <span className="clip-image-tag" aria-hidden="true">
                    <kbd className="kbd">{imageClipKey}</kbd>
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={chooseFiles}
                className="flex h-[96px] w-[96px] cursor-pointer flex-col items-center justify-center gap-1.5 rounded-tile border-2 border-dashed border-line-hover text-faint transition-colors hover:border-line-active hover:text-muted"
              >
                {importing > 0 ? <Loader2 size={19} className="spin" /> : <ImagePlus size={19} strokeWidth={1.6} />}
                <span className="px-1.5 text-center text-[10px] leading-tight">
                  {importing > 0 ? t("editor.importing") : t("editor.add")}
                </span>
              </button>
            </div>

            {!hasImages && <p className="mt-2 text-[12px] text-faint">{t("editor.dropHint")}</p>}

            <div className="mt-2.5 flex gap-2">
              <button type="button" className="btn-ghost press cursor-pointer" onClick={pasteFromClipboard}>
                <ClipboardPaste size={14.5} />
                {t("editor.paste")}
                <kbd className="kbd ml-0.5">{modKey}V</kbd>
              </button>
              <button type="button" className="btn-ghost press cursor-pointer" onClick={chooseFiles}>
                <FolderOpen size={14.5} />
                {t("editor.choose")}
              </button>
            </div>
          </section>

          <LoraEditor loras={loras} onChange={setLoras} draft={loraDraft} onDraft={setLoraDraft} t={t} />

          <section className="grid gap-5 sm:grid-cols-3">
            <div>
              <label className="t-section block" htmlFor="editor-author">
                {t("editor.author")}
              </label>
              <input
                id="editor-author"
                type="text"
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
                placeholder={t("editor.author.placeholder")}
                spellCheck={false}
                className="field mt-2 select-text"
              />
            </div>
            <div>
              <label className="t-section block" htmlFor="editor-base-model">
                {t("editor.baseModel")}
              </label>
              <input
                id="editor-base-model"
                type="text"
                value={baseModel}
                onChange={(e) => setBaseModel(e.target.value)}
                placeholder={t("editor.baseModel.placeholder")}
                spellCheck={false}
                className="field mt-2 select-text"
              />
            </div>
            <div>
              <label className="t-section block" htmlFor="editor-checkpoint">
                {t("editor.checkpoint")}
              </label>
              <input
                id="editor-checkpoint"
                type="text"
                value={checkpoint}
                onChange={(e) => setCheckpoint(e.target.value)}
                placeholder={t("editor.checkpoint.placeholder")}
                spellCheck={false}
                className="field mt-2 select-text"
              />
            </div>
          </section>

          {meta.length > 0 && (
            <section>
              <div className="flex items-baseline justify-between">
                <span className="t-section">{t("editor.meta")}</span>
                <span className="text-[11px] text-faint">{t("editor.meta.hint")}</span>
              </div>
              <div className="mt-2.5 rounded-xl bg-parchment px-4 py-3">
                <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
                  {meta.map((row) => (
                    <div key={row.k} className="flex min-w-0 gap-2.5 text-[12.5px]">
                      <span className="shrink-0 text-faint">{row.k}</span>
                      <span title={row.v} className="min-w-0 truncate text-body select-text">
                        {row.v}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          )}

          <section className="grid grid-cols-2 gap-5">
            <div>
              <label className="t-section block" htmlFor="editor-note">
                {t("editor.note")}
              </label>
              <textarea
                id="editor-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={t("editor.note.placeholder")}
                rows={2}
                className="field mt-2 resize-none select-text"
              />
            </div>
            <div>
              <span className="t-section block">{t("editor.rating")}</span>
              <div className="mt-3.5">
                <Stars value={rating} size={16} onChange={setRating} />
              </div>
            </div>
          </section>

          <section>
            <label className="t-section block" htmlFor="editor-tag-input">
              {t("editor.tags")}
            </label>
            <TagInput
              id="editor-tag-input"
              tags={tags}
              onChange={setTags}
              suggestions={suggestions}
              placeholder={t("editor.tags.placeholder")}
            />
          </section>
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-line-soft px-8 py-4">
          <p className="min-w-0 truncate text-[11.5px] text-faint">{t("editor.dropHint")}</p>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" className="btn-ghost press cursor-pointer" onClick={handleClose}>
              {t("action.cancel")}
            </button>
            <button type="button" className="btn-primary press cursor-pointer" onClick={save} disabled={saving || pendingPaths.length > 0}>
              {saving && <Loader2 size={14} className="spin" />}
              {t("action.save")}
            </button>
          </div>
        </div>
      </div>

      <DuplicateDialog
        open={dupHits !== null}
        hits={dupHits ?? []}
        proceedKey="dup.anyway"
        onProceed={() => {
          setDupHits(null);
          dupProceedRef.current = true;
          void save();
        }}
        onOpen={
          onOpenExisting
            ? (id) => {
                flushDraft();
                onOpenExisting(id);
              }
            : undefined
        }
        onClose={() => setDupHits(null)}
      />
    </div>
  );
}
