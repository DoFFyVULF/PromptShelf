import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence } from "motion/react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type {
  BrowseDomain,
  BrowseImage,
  BrowseImportOutcome,
  BrowseModel,
} from "../lib/civitaiBrowse";
import {
  downloadErrorKey,
  type DownloadRequest,
} from "../lib/downloads";
import type { DownloadsController } from "../lib/useDownloads";
import { useCivitaiReactions } from "../lib/useCivitaiReactions";
import {
  CivitaiDetail,
  type BrowseAddState,
  type BrowseTarget,
} from "./CivitaiDetail";
import { useToast } from "./Toasts";

const DOMAIN: BrowseDomain = "red";

/** A CivitAI page opened over the shelf: a model card (prompt loras) or an
 *  image page (prompt cards, whose origin link is `/images/<id>`). */
export type ModelPreviewTarget =
  | { kind: "model"; modelId: number; versionId: number | null }
  | { kind: "image"; imageId: number };

interface CivitaiModelPreviewProps {
  /** Null → closed. */
  preview: ModelPreviewTarget | null;
  onClose: () => void;
  onAddImage: (id: number, domain: BrowseDomain) => Promise<BrowseImportOutcome>;
  onAddModel: (
    id: number,
    versionId: number | null,
    domain: BrowseDomain,
  ) => Promise<BrowseImportOutcome>;
  /** Opens a resource's CivitAI model page as another in-app model card. */
  onOpenModelInApp: (url: string) => void;
  /** A tag chip was clicked: hand over to Explore's tag search. */
  onSelectTag: (tag: string) => void;
  /** Live model download queue, owned by the app shell. */
  downloads: DownloadsController;
  autoAddLora: boolean;
  downloadSubfolders: Record<string, string>;
  onChangeDownloadSubfolder: (baseDir: string, subpath: string) => Promise<void>;
  onOpenComfySettings: () => void;
  onOpenKeySettings: () => void;
}

/** The placeholder only carries the ids; ModelDetail loads the real card and
 *  swaps in the fetched model before painting its details. */
function placeholderModel(id: number, versionId: number | null): BrowseModel {
  return {
    id,
    name: "",
    kind: "",
    paid: false,
    base_models: [],
    username: "",
    created_at: "",
    stats: {
      likes: 0,
      hearts: 0,
      laughs: 0,
      cries: 0,
      comments: 0,
      downloads: 0,
      buzz: 0,
    },
    tags: [],
    nsfw: false,
    supports_generation: false,
    cover_url: "",
    cover_display_url: "",
    cover_width: 0,
    cover_height: 0,
    version_id: versionId,
    version_name: "",
    version_count: 0,
    description: "",
    page_url: "",
  };
}

/** Same idea for an image page: only the id is known up front, ImageDetail
 *  fetches the media and swaps the placeholder out before painting details. */
function placeholderImage(id: number): BrowseImage {
  return {
    id,
    url: "",
    display_url: "",
    full_url: "",
    media_type: "image",
    thumbnail_url: "",
    width: 0,
    height: 0,
    nsfw: "",
    nsfw_level: 0,
    username: "",
    created_at: "",
    base_model: "",
    stats: {
      likes: 0,
      hearts: 0,
      laughs: 0,
      cries: 0,
      comments: 0,
      downloads: 0,
      buzz: 0,
    },
    post_id: null,
    prompt: "",
    has_workflow: false,
    workflow_node_count: 0,
  };
}

/** Match the model gallery to the NSFW preference saved in Explore, so a card
 *  opened from a prompt doesn't suddenly show more than the user chose. */
function savedModelNsfwLimit(): number {
  try {
    const raw = window.localStorage.getItem("ps-browse-filters");
    if (!raw) return 1;
    const models = (JSON.parse(raw) as { models?: { nsfw?: string } })?.models;
    return models?.nsfw === "X" ? 999 : 1;
  } catch {
    return 1;
  }
}

/** Renders the Explore model card as a modal over PromptShelf, leaving the
 *  shelf and its open prompt card untouched underneath. */
export function CivitaiModelPreview({
  preview,
  onClose,
  onAddImage,
  onAddModel,
  onOpenModelInApp,
  onSelectTag,
  downloads,
  autoAddLora,
  downloadSubfolders,
  onChangeDownloadSubfolder,
  onOpenComfySettings,
  onOpenKeySettings,
}: CivitaiModelPreviewProps) {
  return (
    <AnimatePresence>
      {preview && (
        <ModelPreviewModal
          key={
            preview.kind === "model"
              ? `model:${preview.modelId}:${preview.versionId ?? "latest"}`
              : `image:${preview.imageId}`
          }
          preview={preview}
          onClose={onClose}
          onAddImage={onAddImage}
          onAddModel={onAddModel}
          onOpenModelInApp={onOpenModelInApp}
          onSelectTag={onSelectTag}
          downloads={downloads}
          autoAddLora={autoAddLora}
          downloadSubfolders={downloadSubfolders}
          onChangeDownloadSubfolder={onChangeDownloadSubfolder}
          onOpenComfySettings={onOpenComfySettings}
          onOpenKeySettings={onOpenKeySettings}
        />
      )}
    </AnimatePresence>
  );
}

function ModelPreviewModal({
  preview,
  onClose,
  onAddImage,
  onAddModel,
  onOpenModelInApp,
  onSelectTag,
  downloads,
  autoAddLora,
  downloadSubfolders,
  onChangeDownloadSubfolder,
  onOpenComfySettings,
  onOpenKeySettings,
}: {
  preview: ModelPreviewTarget;
  onClose: () => void;
  onAddImage: (id: number, domain: BrowseDomain) => Promise<BrowseImportOutcome>;
  onAddModel: (
    id: number,
    versionId: number | null,
    domain: BrowseDomain,
  ) => Promise<BrowseImportOutcome>;
  onOpenModelInApp: (url: string) => void;
  onSelectTag: (tag: string) => void;
  downloads: DownloadsController;
  autoAddLora: boolean;
  downloadSubfolders: Record<string, string>;
  onChangeDownloadSubfolder: (baseDir: string, subpath: string) => Promise<void>;
  onOpenComfySettings: () => void;
  onOpenKeySettings: () => void;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const { reactions, reactionBusy, heartDeltas, react } =
    useCivitaiReactions(DOMAIN);
  const [maxNsfw] = useState(savedModelNsfwLimit);
  const [openedImage, setOpenedImage] = useState<BrowseImage | null>(null);
  const [addStates, setAddStates] = useState<Record<string, BrowseAddState>>({});
  const rootRef = useRef<HTMLDivElement | null>(null);

  const modelId = preview.kind === "model" ? preview.modelId : null;
  const versionId = preview.kind === "model" ? preview.versionId : null;
  const imageId = preview.kind === "image" ? preview.imageId : null;

  const target = useMemo<BrowseTarget>(
    () =>
      imageId !== null
        ? { kind: "image", item: placeholderImage(imageId) }
        : { kind: "model", item: placeholderModel(modelId ?? 0, versionId) },
    [imageId, modelId, versionId],
  );

  const setAdd = (kind: "images" | "models", id: number, state: BrowseAddState) => {
    setAddStates((prev) => ({ ...prev, [`${kind}:${id}`]: state }));
  };

  const add = useCallback(
    async (
      kind: "images" | "models",
      id: number,
      run: () => Promise<BrowseImportOutcome>,
    ) => {
      const key = `${kind}:${id}`;
      const current = addStates[key] ?? "idle";
      if (
        current === "loading" ||
        current === "added" ||
        current === "inShelf"
      ) {
        return;
      }
      setAdd(kind, id, "loading");
      let outcome: BrowseImportOutcome = "error";
      try {
        outcome = await run();
      } catch {
        outcome = "error";
      }
      const next: BrowseAddState =
        outcome === "added"
          ? "added"
          : outcome === "duplicate"
            ? "inShelf"
            : "idle";
      setAdd(kind, id, next);
      if (outcome === "added") {
        toast(kind === "images" ? t("browse.toast.added") : t("browse.toast.addedLora"));
      } else if (outcome === "duplicate") {
        toast(
          kind === "images"
            ? t("browse.toast.duplicate")
            : t("browse.toast.duplicateLora"),
          "info",
        );
      } else if (outcome === "noprompt") {
        toast(t("browse.toast.noprompt"), "info");
      } else {
        toast(
          kind === "images"
            ? t("browse.toast.error")
            : t("browse.toast.errorLora"),
          "error",
        );
      }
    },
    [addStates, t, toast],
  );

  // Escape dismisses the image stacked above the model first, or the whole
  // preview; an open version list keeps the key for itself.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (rootRef.current?.querySelector('[role="listbox"]')) return;
      // A resource action menu or save-folder picker layered over the card
      // takes Esc for itself.
      if (document.querySelector('[role="menu"], [data-save-path-picker]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (openedImage) setOpenedImage(null);
      else {
        setOpenedImage(null);
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openedImage, onClose]);

  const addStateOf = (kind: "images" | "models", id: number): BrowseAddState =>
    addStates[`${kind}:${id}`] ?? "idle";

  const downloadDetailProps = useMemo(() => {
    const startDownload = async (input: DownloadRequest) => {
      try {
        await downloads.start(input);
      } catch (e) {
        const code = String(e);
        toast(t(downloadErrorKey(code)), "error");
        if (code.includes("COMFYUI_DIR_MISSING")) onOpenComfySettings();
        else if (code.includes("CIVITAI_KEY_REQUIRED")) onOpenKeySettings();
      }
    };
    return {
      tasks: downloads.tasks,
      onDownload: startDownload,
      onPauseDownload: (id: string) => {
        void downloads.pause(id).catch(() => toast(t("toast.error"), "error"));
      },
      onResumeDownload: (id: string) => {
        void downloads.resume(id).catch(() => toast(t("toast.error"), "error"));
      },
      onCancelDownload: (id: string) => {
        void downloads.cancel(id).catch(() => undefined);
      },
      onClearDownload: (id: string) => {
        void downloads.clear(id).catch(() => undefined);
      },
      onRevealDownload: (path: string) => {
        void api.revealFile(path).catch(() => undefined);
      },
      autoAddLora,
      downloadSubfolders,
      onChangeDownloadSubfolder,
      onOpenComfySettings,
    };
  }, [
    downloads,
    autoAddLora,
    downloadSubfolders,
    onChangeDownloadSubfolder,
    onOpenComfySettings,
    onOpenKeySettings,
    t,
    toast,
  ]);

  return (
    <div ref={rootRef}>
      <AnimatePresence>
        {imageId !== null ? (
          <CivitaiDetail
            key="preview-image"
            target={target}
            domain={DOMAIN}
            addState={addStateOf("images", imageId)}
            maxNsfw={maxNsfw}
            reactions={reactions}
            reactionBusy={reactionBusy}
            heartDeltas={heartDeltas}
            onReactImage={(id, reaction) =>
              void react("image", id, reaction)
            }
            onAdd={() => {
              void add("images", imageId, () => onAddImage(imageId, DOMAIN));
            }}
            onOpenModelInApp={onOpenModelInApp}
            onOpenImage={setOpenedImage}
            onClose={onClose}
            onSelectTag={onSelectTag}
            onPrev={() => undefined}
            onNext={() => undefined}
            hasPrev={false}
            hasNext={false}
            {...downloadDetailProps}
          />
        ) : (
          <CivitaiDetail
            key="preview-model"
            target={target}
            domain={DOMAIN}
            addState={addStateOf("models", modelId ?? 0)}
            maxNsfw={maxNsfw}
            reactions={reactions}
            reactionBusy={reactionBusy}
            heartDeltas={heartDeltas}
            onReactImage={(id, reaction) =>
              void react("image", id, reaction)
            }
            onAdd={(chosenVersion) => {
              if (modelId === null) return;
              void add("models", modelId, () =>
                onAddModel(modelId, chosenVersion ?? versionId, DOMAIN),
              );
            }}
            onOpenModelInApp={onOpenModelInApp}
            onOpenImage={setOpenedImage}
            suspended={openedImage !== null}
            onClose={() => {
              setOpenedImage(null);
              onClose();
            }}
            onSelectTag={onSelectTag}
            onPrev={() => undefined}
            onNext={() => undefined}
            hasPrev={false}
            hasNext={false}
            {...downloadDetailProps}
          />
        )}
        {openedImage && (
          <CivitaiDetail
            key="preview-image"
            target={{ kind: "image", item: openedImage }}
            domain={DOMAIN}
            addState={addStateOf("images", openedImage.id)}
            maxNsfw={maxNsfw}
            reactions={reactions}
            reactionBusy={reactionBusy}
            heartDeltas={heartDeltas}
            onReactImage={(imageId, reaction) =>
              void react("image", imageId, reaction)
            }
            onAdd={() => {
              const image = openedImage;
              void add("images", image.id, () => onAddImage(image.id, DOMAIN));
            }}
            onOpenModelInApp={onOpenModelInApp}
            onOpenImage={setOpenedImage}
            onClose={() => setOpenedImage(null)}
            onSelectTag={onSelectTag}
            onPrev={() => undefined}
            onNext={() => undefined}
            hasPrev={false}
            hasNext={false}
            {...downloadDetailProps}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
