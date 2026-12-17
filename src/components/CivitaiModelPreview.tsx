import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence } from "motion/react";
import { useI18n } from "../i18n";
import type {
  BrowseDomain,
  BrowseImage,
  BrowseImportOutcome,
  BrowseModel,
} from "../lib/civitaiBrowse";
import { useCivitaiReactions } from "../lib/useCivitaiReactions";
import {
  CivitaiDetail,
  type BrowseAddState,
  type BrowseTarget,
} from "./CivitaiDetail";
import { useToast } from "./Toasts";

const DOMAIN: BrowseDomain = "red";

export interface ModelPreviewTarget {
  modelId: number;
  versionId: number | null;
}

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
  /** A tag chip was clicked: hand over to Explore's tag search. */
  onSelectTag: (tag: string) => void;
}

/** The placeholder only carries the ids; ModelDetail loads the real card and
 *  swaps in the fetched model before painting its details. */
function placeholderModel(id: number, versionId: number | null): BrowseModel {
  return {
    id,
    name: "",
    kind: "",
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
  onSelectTag,
}: CivitaiModelPreviewProps) {
  return (
    <AnimatePresence>
      {preview && (
        <ModelPreviewModal
          key={`${preview.modelId}:${preview.versionId ?? "latest"}`}
          modelId={preview.modelId}
          versionId={preview.versionId}
          onClose={onClose}
          onAddImage={onAddImage}
          onAddModel={onAddModel}
          onSelectTag={onSelectTag}
        />
      )}
    </AnimatePresence>
  );
}

function ModelPreviewModal({
  modelId,
  versionId,
  onClose,
  onAddImage,
  onAddModel,
  onSelectTag,
}: ModelPreviewTarget & {
  onClose: () => void;
  onAddImage: (id: number, domain: BrowseDomain) => Promise<BrowseImportOutcome>;
  onAddModel: (
    id: number,
    versionId: number | null,
    domain: BrowseDomain,
  ) => Promise<BrowseImportOutcome>;
  onSelectTag: (tag: string) => void;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const { reactions, reactionBusy, heartDeltas, react } =
    useCivitaiReactions(DOMAIN);
  const [maxNsfw] = useState(savedModelNsfwLimit);
  const [openedImage, setOpenedImage] = useState<BrowseImage | null>(null);
  const [addStates, setAddStates] = useState<Record<string, BrowseAddState>>({});
  const rootRef = useRef<HTMLDivElement | null>(null);

  const target = useMemo<BrowseTarget>(
    () => ({ kind: "model", item: placeholderModel(modelId, versionId) }),
    [modelId, versionId],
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

  return (
    <div ref={rootRef}>
      <AnimatePresence>
        <CivitaiDetail
          key="preview-model"
          target={target}
          domain={DOMAIN}
          addState={addStateOf("models", modelId)}
          maxNsfw={maxNsfw}
          reactions={reactions}
          reactionBusy={reactionBusy}
          heartDeltas={heartDeltas}
          onReactImage={(imageId, reaction) =>
            void react("image", imageId, reaction)
          }
          onAdd={(chosenVersion) => {
            void add("models", modelId, () =>
              onAddModel(modelId, chosenVersion ?? versionId, DOMAIN),
            );
          }}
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
        />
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
            onOpenImage={setOpenedImage}
            onClose={() => setOpenedImage(null)}
            onSelectTag={onSelectTag}
            onPrev={() => undefined}
            onNext={() => undefined}
            hasPrev={false}
            hasNext={false}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
