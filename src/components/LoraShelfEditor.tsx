import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ImageDown, Loader2, Plus, X } from "lucide-react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import {
  readLoraDrafts,
  useDraftAutosave,
  type AnyStoredDraft,
  type LoraDraftData,
} from "../lib/drafts";
import type { LoraDetail as LoraDetailData, StagedImage, TagCount } from "../lib/types";
import { useToast } from "./Toasts";
import { Dialog, DialogCloseButton } from "./Dialog";
import { DraftBar } from "./DraftBar";
import { TagInput } from "./TagInput";
import { IMAGE_EXTS } from "./Editor";

function discardDroppedDraftImages(dropped: AnyStoredDraft[]) {
  for (const draft of dropped) {
    for (const path of draft.data.images) {
      void api.discardTemp(path).catch(() => undefined);
    }
  }
}

interface LoraEditorProps {
  staged: StagedImage[];
  onStaged: (images: StagedImage[]) => void;
  /** The group on screen when the editor opened; new loras land there. */
  groupId: string;
  /** Tags already used across the lora shelf, for the tag field's hints. */
  suggestions: TagCount[];
  onClose: () => void;
  onSaved: (lora: LoraDetailData) => void;
  /** Which saved draft to restore; null starts a fresh, blank new-lora form. */
  draftId?: string | null;
  /** Detach from the restored draft and start another blank one. */
  onNewDraft?: () => void;
  /** Drafts-on-shelf off: storage keeps at most one draft and New is hidden. */
  singleDraft?: boolean;
}

export function LoraShelfEditor({ staged, onStaged, groupId, suggestions, onClose, onSaved, draftId = null, onNewDraft, singleDraft = false }: LoraEditorProps) {
  const { t } = useI18n();
  const { toast } = useToast();

  // Read the requested draft once on mount; the new-lora form starts from it.
  const [bootDraft] = useState(() => {
    if (!draftId) return null;
    return readLoraDrafts().find((d) => d.id === draftId) ?? null;
  });
  const restored = bootDraft?.data;

  const [name, setName] = useState(restored?.name ?? "");
  const [baseModel, setBaseModel] = useState(restored?.baseModel ?? "");
  const [triggerDraft, setTriggerDraft] = useState(restored?.triggerDraft ?? "");
  const [tipsDraft, setTipsDraft] = useState(restored?.tipsDraft ?? "");
  const [description, setDescription] = useState(restored?.description ?? "");
  const [note, setNote] = useState(restored?.note ?? "");
  const [tags, setTags] = useState<string[]>(restored?.tags ?? []);
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [draftRestored, setDraftRestored] = useState(() => restored != null);
  // Draft images come back as temp paths; previews are rebuilt on demand.
  const [pendingPaths, setPendingPaths] = useState<string[]>(() => {
    if (!restored) return [];
    const have = new Set(staged.map((s) => s.path));
    return restored.images.filter((p) => !have.has(p));
  });
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    window.setTimeout(() => nameRef.current?.focus(), 80);
  }, []);

  const triggerWords = useMemo(
    () => triggerDraft.split(",").map((w) => w.trim()).filter(Boolean),
    [triggerDraft]
  );
  const usageTips = useMemo(
    () => tipsDraft.split("\n").map((w) => w.trim()).filter(Boolean),
    [tipsDraft]
  );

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

  const pickImages = useCallback(async () => {
    try {
      const picked = await openFileDialog({
        multiple: true,
        title: t("editor.choose"),
        filters: [{ name: "Images", extensions: IMAGE_EXTS }]
      });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      setPicking(true);
      try {
        for (const p of paths) {
          try {
            const preview = await api.previewImage(p);
            if (stagedRef.current.some((s) => s.preview === preview || s.path === p)) continue;
            appendStaged([{ path: p, preview }]);
          } catch {
            /* skip unreadable file */
          }
        }
      } finally {
        setPicking(false);
      }
    } catch {
      toast(t("toast.error"), "error");
    }
  }, [appendStaged, t, toast]);

  // ------------------------------------------------------------ draft autosave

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

  const draftPayload = useMemo<LoraDraftData | null>(() => {
    const hasContent =
      name.trim() !== "" ||
      baseModel.trim() !== "" ||
      triggerDraft.trim() !== "" ||
      tipsDraft.trim() !== "" ||
      description.trim() !== "" ||
      note.trim() !== "" ||
      tags.length > 0 ||
      imagePaths.length > 0;
    if (!hasContent) return null;
    return { name, baseModel, triggerDraft, tipsDraft, description, note, tags, images: imagePaths };
  }, [baseModel, description, imagePaths, name, note, tags, tipsDraft, triggerDraft]);

  const {
    flush: flushDraft,
    clear: clearDraft,
    finalize: finalizeDraft,
  } = useDraftAutosave<LoraDraftData>(
    "lora",
    draftPayload,
    restored ?? null,
    true,
    420,
    bootDraft?.id ?? null,
    singleDraft,
    discardDroppedDraftImages
  );

  const handleClose = useCallback(() => {
    const hasDraft = draftPayload !== null;
    const ok = flushDraft();
    if (hasDraft) toast(ok ? t("draft.savedToast") : t("draft.saveError"), ok ? "info" : "error");
    onClose();
  }, [draftPayload, flushDraft, onClose, t, toast]);

  const discardDraft = useCallback(() => {
    hydrateSeq.current += 1;
    clearDraft();
    const stagedNow = stagedRef.current;
    const seen = new Set(stagedNow.map((s) => s.path));
    for (const img of stagedNow) void api.discardTemp(img.path).catch(() => undefined);
    for (const p of pendingRef.current) {
      if (!seen.has(p)) void api.discardTemp(p).catch(() => undefined);
    }
    commitStaged([]);
    setPendingPaths([]);
    setName("");
    setBaseModel("");
    setTriggerDraft("");
    setTipsDraft("");
    setDescription("");
    setNote("");
    setTags([]);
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

  const save = useCallback(async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      toast(t("toast.loraRequired"), "error");
      return;
    }
    setSaving(true);
    try {
      const saved = await api.createLora({
        name: trimmedName,
        base_model: baseModel.trim(),
        usage_tips: usageTips,
        trigger_words: triggerWords,
        description,
        note,
        tags,
        group_id: groupId,
        images: imagePaths
      });
      finalizeDraft();
      toast(t("toast.saved"));
      onSaved(saved);
    } catch {
      toast(t("toast.error"), "error");
      setSaving(false);
    }
  }, [
    baseModel,
    description,
    finalizeDraft,
    groupId,
    imagePaths,
    name,
    note,
    onSaved,
    tags,
    t,
    toast,
    triggerWords,
    usageTips
  ]);

  return (
    <Dialog open onClose={handleClose} labelledBy="lora-editor-title" width={620}>
      <div className="flex items-center justify-between px-7 pt-6 pb-1">
        <h2 id="lora-editor-title" className="t-display text-[19px] text-ink">
          {t("loraeditor.new.title")}
        </h2>
        <DialogCloseButton onClose={handleClose} label={t("action.close")} />
      </div>

      {draftRestored && (
        <DraftBar
          onDiscard={discardDraft}
          onNew={onNewDraft && !singleDraft ? handleNewDraft : undefined}
          className="mx-7 mt-1"
        />
      )}

      <div className="max-h-[62vh] space-y-4 overflow-y-auto px-7 pt-2 pb-4">
        <section>
          <label className="t-section block" htmlFor="lora-name">
            {t("loraeditor.name")}
          </label>
          <input
            ref={nameRef}
            id="lora-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("loraeditor.name.placeholder")}
            spellCheck={false}
            maxLength={96}
            className="field mt-2 select-text"
          />
        </section>

        <section className="grid grid-cols-2 gap-4">
          <div>
            <label className="t-section block" htmlFor="lora-base">
              {t("loraeditor.baseModel")}
            </label>
            <input
              id="lora-base"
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
            <label className="t-section block" htmlFor="lora-triggers">
              {t("loraeditor.triggerWords")}
            </label>
            <input
              id="lora-triggers"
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
          <p className="t-section block">{t("editor.images")}</p>
          <div className="mt-2 flex items-center gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {pendingPaths.map((p) => (
              <div
                key={`pending-${p}`}
                aria-hidden
                className="h-16 w-20 shrink-0 animate-pulse rounded-[9px] border border-hairline bg-parchment motion-reduce:animate-none"
              />
            ))}
            {staged.map((img) => (
              <div key={img.path} className="group relative h-16 w-20 shrink-0 overflow-hidden rounded-[9px] border border-hairline">
                <img src={img.preview} alt="" draggable={false} className="no-drag h-full w-full object-cover" />
                <button
                  type="button"
                  aria-label={t("editor.removeImage")}
                  onClick={() => {
                    void api.discardTemp(img.path).catch(() => undefined);
                    commitStaged(stagedRef.current.filter((s) => s.path !== img.path));
                  }}
                  className="absolute top-0.5 right-0.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full bg-black/50 text-white opacity-0 backdrop-blur transition-opacity group-hover:opacity-100"
                >
                  <X size={11} />
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={pickImages}
              disabled={picking}
              className="press flex h-16 w-16 shrink-0 cursor-pointer items-center justify-center rounded-[9px] border-2 border-dashed border-line-hover text-faint transition-colors hover:border-line-active hover:text-muted disabled:cursor-default disabled:opacity-50"
            >
              {picking ? <Loader2 size={15} className="spin" /> : <Plus size={15} strokeWidth={1.8} />}
            </button>
            {staged.length === 0 && pendingPaths.length === 0 && (
              <span className="flex items-center gap-2 pl-1 text-[12px] text-faint">
                <ImageDown size={14} />
                {t("editor.dropHint")}
              </span>
            )}
          </div>
        </section>

        <section>
          <label className="t-section block" htmlFor="lora-tips">
            {t("loraeditor.usageTips")}
          </label>
          <textarea
            id="lora-tips"
            value={tipsDraft}
            onChange={(e) => setTipsDraft(e.target.value)}
            placeholder={t("loraeditor.usageTips.placeholder")}
            spellCheck={false}
            rows={2}
            className="field mt-2 resize-none select-text"
          />
        </section>

        <section>
          <label className="t-section block" htmlFor="lora-desc">
            {t("loraeditor.description")}
          </label>
          <textarea
            id="lora-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t("loraeditor.description.placeholder")}
            rows={4}
            className="field mt-2 resize-y select-text"
          />
        </section>

        <section>
          <label className="t-section block" htmlFor="lora-note">
            {t("lora.note")}
          </label>
          <textarea
            id="lora-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t("editor.note.placeholder")}
            rows={2}
            className="field mt-2 resize-none select-text"
          />
        </section>

        <section>
          <label className="t-section block" htmlFor="lora-tag-input">
            {t("editor.tags")}
          </label>
          <TagInput
            id="lora-tag-input"
            tags={tags}
            onChange={setTags}
            suggestions={suggestions}
            placeholder={t("editor.tags.placeholder")}
          />
        </section>
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-line-soft px-7 py-4">
        <button type="button" className="btn-ghost press cursor-pointer" onClick={handleClose}>
          {t("action.cancel")}
        </button>
        <button
          type="button"
          className="btn-primary press min-w-[104px] cursor-pointer justify-center"
          onClick={save}
          disabled={saving || !name.trim() || pendingPaths.length > 0}
        >
          {saving && <Loader2 size={14} className="spin" />}
          {t("action.save")}
        </button>
      </div>
    </Dialog>
  );
}
