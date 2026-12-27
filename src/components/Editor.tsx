import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { animate, createTimeline, utils } from "animejs";
import { useReducedMotion } from "motion/react";
import { ClipboardPaste, FolderOpen, ImagePlus, Loader2, X, Star, AlertCircle } from "lucide-react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { useI18n } from "../i18n";
import { modKey } from "../lib/platform";
import { api, assetUrl } from "../lib/api";
import type { AppSettings, CardDetail, DuplicateHit, LoraItem, StagedImage, TagCount } from "../lib/types";
import { Stars } from "./Stars";
import { TagInput } from "./TagInput";
import { useToast } from "./Toasts";
import { LoraEditor, applyLoraDraft, type LoraDraft } from "./LoraEditor";
import { DuplicateDialog } from "./DuplicateDialog";

export const IMAGE_EXTS = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff"];

/** Trim clipboard text into a prompt suggestion, or `null` when there is none. */
function clipboardPrompt(raw: string | null): string | null {
  if (!raw) return null;
  const text = raw.replace(/\r\n?/g, "\n").trim();
  return text ? text : null;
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
}

export function Editor({ card, staged, onStaged, settings, groupId, suggestions, onClose, onSaved, onOpenExisting }: EditorProps) {
  const { t } = useI18n();
  const { toast } = useToast();

  const [prompt, setPrompt] = useState(card?.prompt ?? "");
  const [negativePrompt, setNegativePrompt] = useState(card?.negative_prompt ?? "");
  const [note, setNote] = useState(card?.note ?? "");
  const [tags, setTags] = useState<string[]>(card?.tags ?? []);
  const [rating, setRating] = useState(card?.rating ?? 0);
  const [loras, setLoras] = useState<LoraItem[]>(card?.loras ?? []);
  const [author, setAuthor] = useState(card?.author ?? "");
  const [baseModel, setBaseModel] = useState(card?.base_model ?? "");
  const [checkpoint, setCheckpoint] = useState(card?.checkpoint ?? "");
  // "Other metadata" from an import travels with the card; edited nowhere.
  const [meta] = useState(card?.meta ?? []);
  const [loraDraft, setLoraDraft] = useState<LoraDraft | null>(null);
  const [removed, setRemoved] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // duplicate warning for the new-card flow (`null` = dialog hidden)
  const [dupHits, setDupHits] = useState<DuplicateHit[] | null>(null);
  const dupProceedRef = useRef(false);

  const reduce = useReducedMotion() ?? false;
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const busyRef = useRef(false);
  const isNew = card === null;
  // `undefined` = clipboard not read yet, `null` = no text on the clipboard.
  const [clip, setClip] = useState<string | null | undefined>(isNew ? undefined : null);
  const showClip = isNew && prompt === "" && clip != null;
  const ghostRef = useRef<HTMLDivElement>(null);
  const hintRef = useRef<HTMLSpanElement>(null);
  const flashRef = useRef<HTMLDivElement>(null);
  const ghostAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const hintAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const flashAnimRef = useRef<ReturnType<typeof createTimeline> | null>(null);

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

  useEffect(
    () => () => {
      ghostAnimRef.current?.revert();
      hintAnimRef.current?.revert();
      flashAnimRef.current?.revert();
    },
    []
  );

  const onPromptKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!showClip || e.key !== "Tab" || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.nativeEvent.isComposing) return;
    e.preventDefault();
    acceptClipboard();
  };

  // keep latest staged in a ref for stable callbacks
  const stagedRef = useRef(staged);
  useEffect(() => {
    stagedRef.current = staged;
  }, [staged]);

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
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const addTemp = useCallback(
    async (res: { temp_path: string; preview: string } | null) => {
      if (!res) return false;
      onStaged([...stagedRef.current, { path: res.temp_path, preview: res.preview }]);
      stagedRef.current = [...stagedRef.current, { path: res.temp_path, preview: res.preview }];
      return true;
    },
    [onStaged]
  );

  const pasteFromClipboard = useCallback(async () => {
    setImporting((n) => n + 1);
    try {
      const res = await api.pasteImageFromClipboard();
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
  }, [addTemp, t, toast]);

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
            onStaged([...stagedRef.current, { path: p, preview }]);
            stagedRef.current = [...stagedRef.current, { path: p, preview }];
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
  }, [onStaged, t, toast]);

  // DOM paste: image files come as blobs (copied files), screenshots handled natively
  useEffect(() => {
    const onPaste = async (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith("image/"));
      if (files.length > 0) {
        e.preventDefault();
        busyRef.current = true;
        setImporting((n) => n + files.length);
        try {
          for (const f of files) {
            const bytes = new Uint8Array(await f.arrayBuffer());
            const res = await api.saveTempImage(bytes);
            if (res) {
              onStaged([...stagedRef.current, { path: res.temp_path, preview: res.preview }]);
              stagedRef.current = [...stagedRef.current, { path: res.temp_path, preview: res.preview }];
            }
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
  }, [onStaged, pasteFromClipboard, t, toast]);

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
          variants: [],
          negative_prompt: negativePrompt.trim(),
          note,
          rating,
          tags,
          loras: finalLoras,
          group_id: groupId,
          images: staged.map((s) => s.path),
          author: author.trim() || null,
          checkpoint: checkpoint.trim() || null,
          base_model: baseModel.trim() || null,
          meta
        });
        onSaved(created);
      }
    } catch (e) {
      const msg = String(e);
      toast(msg.includes("PROMPT_REQUIRED") ? t("toast.promptRequired") : t("toast.error"), "error");
      setSaving(false);
    }
  }, [card, groupId, loras, loraDraft, note, onSaved, prompt, negativePrompt, rating, removed, staged, t, tags, toast, author, baseModel, checkpoint, meta]);

  const existing = (card?.images ?? []).filter((i) => !removed.includes(i.id));
  const hasImages = existing.length > 0 || staged.length > 0;
  const formatLabel = settings?.format === "webp" ? "WebP" : "JPEG";

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-6">
      <div className="anim-fade absolute inset-0 bg-zinc-950/35" onClick={onClose} aria-hidden />
      <div
        role="dialog"
        aria-modal="true"
        style={{ width: "min(760px, 94vw)" }}
        className="anim-panel relative flex max-h-[88vh] flex-col overflow-hidden rounded-panel bg-card shadow-panel"
      >
        <div className="flex items-center justify-between px-8 pt-6 pb-2">
          <h2 className="t-display text-[20px] text-ink">{card ? t("editor.edit.title") : t("editor.new.title")}</h2>
          <button type="button" className="btn-icon press -mr-2 cursor-pointer" aria-label={t("action.close")} onClick={onClose}>
            <X size={17} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-8 pt-3 pb-2">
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
                  className="prompt-clip-hint"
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
            <div className="flex items-baseline justify-between">
              <span className="t-section">{t("editor.images")}</span>
              {settings && (
                <span className="text-[11px] text-faint">
                  {t("editor.compressHint", {
                    side: settings.max_side,
                    format: formatLabel,
                    quality: settings.quality
                  })}
                </span>
              )}
            </div>

            <div className="mt-2.5 flex flex-wrap items-start gap-2.5">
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
                  className="group relative h-[96px] w-[96px] overflow-hidden rounded-tile border-2 border-ink/70 bg-parchment"
                >
                  <img src={img.preview} alt="" draggable={false} className="no-drag h-full w-full object-cover" />
                  {!card && i === 0 && (
                    <span className="absolute top-1 left-1 flex items-center gap-1 rounded-full bg-black/55 px-1.5 py-0.5 text-[9.5px] font-medium text-white backdrop-blur-sm">
                      <Star size={8.5} className="fill-current" />
                      {t("editor.cover")}
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={t("editor.removeImage")}
                    onClick={() => {
                      void api.discardTemp(img.path).catch(() => undefined);
                      onStaged(staged.filter((s) => s.path !== img.path));
                    }}
                    className="absolute top-1 right-1 flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-full bg-black/55 text-white opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100"
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}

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
            <button type="button" className="btn-ghost press cursor-pointer" onClick={onClose}>
              {t("action.cancel")}
            </button>
            <button type="button" className="btn-primary press cursor-pointer" onClick={save} disabled={saving}>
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
        onOpen={onOpenExisting ? (id) => onOpenExisting(id) : undefined}
        onClose={() => setDupHits(null)}
      />
    </div>
  );
}
