import { useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Heart,
  ImageOff,
  Loader2,
  MessageCircle,
  Plus,
  ThumbsUp,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import {
  browseApi,
  compactCount,
  resourceKindLabel,
  type BrowseDomain,
  type BrowseImage,
  type BrowseImageDetail,
  type BrowseModel,
  type BrowseModelDetail,
} from "../lib/civitaiBrowse";
import { useToast } from "./Toasts";

export type BrowseAddState = "idle" | "loading" | "added" | "inShelf" | "error";

export type BrowseTarget =
  | { kind: "image"; item: BrowseImage }
  | { kind: "model"; item: BrowseModel };

interface CivitaiDetailProps {
  target: BrowseTarget;
  domain: BrowseDomain;
  addState: BrowseAddState;
  /** Highest nsfwLevel allowed in the model gallery (1 safe … 999 all). */
  maxNsfw: number;
  onAdd: () => void;
  onClose: () => void;
  /** List navigation for the image wall (model galleries move on their own). */
  onPrev: () => void;
  onNext: () => void;
  hasPrev: boolean;
  hasNext: boolean;
}

const EASE = [0.32, 0.72, 0, 1] as const;

/** Filled Action Blue is the one primary action in the gallery. On the dark
 *  wall the accent is Sky Link Blue, so the label is near-black rather than
 *  white — the same contrast trick the app uses on `bg-ink` buttons. */
const PRIMARY =
  "flex h-10 w-full items-center justify-center gap-2 rounded-full bg-action text-[13px] font-semibold text-[#04121d] transition-[background-color,transform] duration-200 hover:bg-action/90 active:scale-[0.98] disabled:cursor-default disabled:opacity-70";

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

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [done, setDone] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      await api.copyText(text).catch(() => undefined);
    }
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

function AddButton({
  state,
  label,
  onAdd,
}: {
  state: BrowseAddState;
  label: string;
  onAdd: () => void;
}) {
  const { t } = useI18n();
  const text =
    state === "loading"
      ? t("browse.adding")
      : state === "added"
        ? t("browse.added")
        : state === "inShelf"
          ? t("browse.inShelf")
          : state === "error"
            ? t("browse.addFailed")
            : label;
  const settled = state === "added" || state === "inShelf";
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

// ---------------------------------------------------------------- image

function ImageDetail({
  item,
  domain,
  addState,
  onAdd,
  onClose,
  onPrev,
  onNext,
  hasPrev,
  hasNext,
}: Omit<CivitaiDetailProps, "target"> & { item: BrowseImage }) {
  const { t, formatDate } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const [detail, setDetail] = useState<BrowseImageDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [showNegative, setShowNegative] = useState(false);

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
  const prompt = detail?.prompt ?? "";
  const negative = detail?.negative_prompt ?? "";
  const resources = detail?.resources ?? [];
  const params = detail?.params ?? [];
  const tags = detail?.tags ?? [];
  const pageUrl = detail?.page_url ?? `https://civitai.${domain}/images/${item.id}`;

  return (
    <>
      {/* photography first: a blurred copy of the render lights the black
          stage, the sharp image stays contained and untouched */}
      <div className="relative flex min-h-[34vh] min-w-0 flex-1 items-center justify-center overflow-hidden bg-[#050506] md:min-h-0">
        <img
          src={stageSrc}
          alt=""
          aria-hidden
          draggable={false}
          className="pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-25 blur-3xl"
        />
        {isVideo ? (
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
            className="relative max-h-full max-w-full object-contain"
          />
        ) : (
          <motion.img
            key={image.id}
            src={image.display_url}
            alt={prompt || `Civitai image ${image.id}`}
            draggable={false}
            initial={reduce ? false : { opacity: 0, scale: 0.985 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.35, ease: EASE }}
            className="relative max-h-full max-w-full object-contain"
          />
        )}

        <button
          type="button"
          onClick={onPrev}
          disabled={!hasPrev}
          aria-label={t("browse.detail.prev")}
          className="absolute top-1/2 left-4 flex h-10 w-10 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-white/15 bg-black/35 text-white/85 backdrop-blur-md transition-[background-color,opacity,transform] duration-200 hover:bg-black/55 hover:text-white active:scale-95 disabled:pointer-events-none disabled:opacity-0"
        >
          <ChevronLeft size={19} />
        </button>
        <button
          type="button"
          onClick={onNext}
          disabled={!hasNext}
          aria-label={t("browse.detail.next")}
          className="absolute top-1/2 right-4 flex h-10 w-10 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-white/15 bg-black/35 text-white/85 backdrop-blur-md transition-[background-color,opacity,transform] duration-200 hover:bg-black/55 hover:text-white active:scale-95 disabled:pointer-events-none disabled:opacity-0"
        >
          <ChevronRight size={19} />
        </button>

        <div className="pointer-events-none absolute bottom-4 left-4 flex items-center gap-2">
          <span className="rounded-full border border-white/10 bg-black/40 px-2.5 py-1 text-[11px] font-medium text-white/75 backdrop-blur-md">
            {image.width} × {image.height}
          </span>
          {image.nsfw && image.nsfw !== "None" && (
            <span className="rounded-full border border-white/10 bg-black/40 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-white/80 backdrop-blur-md">
              {image.nsfw}
            </span>
          )}
        </div>
      </div>

      <aside className="flex min-h-0 w-full shrink-0 flex-col border-t border-white/10 bg-card md:w-[38%] md:min-w-[348px] md:max-w-[430px] md:border-t-0 md:border-l">
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line-soft px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-action/12 text-[11px] font-bold text-action">
              {initials(image.username)}
            </span>
            <div className="min-w-0">
              <p className="truncate text-[13px] font-semibold text-ink">
                {image.username
                  ? t("browse.detail.by", { name: image.username })
                  : `#${image.id}`}
              </p>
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
          <Stat icon={Heart} value={image.stats.hearts} label={t("browse.stat.hearts")} />
          <Stat icon={ThumbsUp} value={image.stats.likes} label={t("browse.stat.likes")} />
          <Stat
            icon={MessageCircle}
            value={image.stats.comments}
            label={t("browse.stat.comments")}
          />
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
              <div className="space-y-1.5">
                {resources.map((r) => (
                  <div
                    key={`${r.kind}-${r.name}-${r.model_version_id ?? ""}`}
                    className="flex items-center gap-2 rounded-[10px] border border-line-soft bg-canvas/40 px-2.5 py-2"
                  >
                    <span className="shrink-0 rounded-full bg-action/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-action">
                      {resourceKindLabel(r.kind)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12px] text-body">
                      {r.name || `#${r.model_version_id ?? "?"}`}
                    </span>
                    {r.weight != null && (
                      <span className="shrink-0 text-[11px] tabular-nums text-faint">
                        ×{r.weight}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </Section>
          )}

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
            {tags.length === 0 ? (
              <p className="text-[12px] text-faint">{t("browse.detail.noTags")}</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full border border-hairline bg-canvas/40 px-2.5 py-1 text-[11.5px] text-muted"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            )}
          </Section>
        </div>

        <footer className="shrink-0 space-y-2 border-t border-line-soft p-4">
          <AddButton
            state={addState}
            label={t("browse.add")}
            onAdd={onAdd}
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
    </>
  );
}

// ---------------------------------------------------------------- model

function ModelDetail({
  item,
  domain,
  addState,
  maxNsfw,
  onAdd,
  onClose,
}: Omit<CivitaiDetailProps, "target" | "onPrev" | "onNext" | "hasPrev" | "hasNext"> & {
  item: BrowseModel;
}) {
  const { t, formatDate } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const [detail, setDetail] = useState<BrowseModelDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [galleryIdx, setGalleryIdx] = useState(0);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setFailed(false);
    setGalleryIdx(0);
    browseApi
      .model(item.id, domain)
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

  const model = detail?.model ?? item;
  const gallery = (detail?.gallery ?? []).filter(
    (img) => (Number(img.nsfw_level) || 1) <= maxNsfw,
  );
  const active = gallery[Math.min(galleryIdx, gallery.length - 1)];
  const imageSrc =
    active && active.media_type !== "image"
      ? active.thumbnail_url || active.display_url
      : active?.display_url || model.cover_display_url;
  const pageUrl = model.page_url || `https://civitai.${domain}/models/${item.id}`;
  const description = detail?.description ?? model.description;

  return (
    <>
      <div className="relative flex min-h-[34vh] min-w-0 flex-1 flex-col overflow-hidden bg-[#050506] md:min-h-0">
        <div className="relative flex min-h-0 flex-1 items-center justify-center">
          {imageSrc ? (
            <>
              <img
                src={imageSrc}
                alt=""
                aria-hidden
                draggable={false}
                className="pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-20 blur-3xl"
              />
              <motion.img
                key={imageSrc}
                src={imageSrc}
                alt={model.name}
                draggable={false}
                initial={reduce ? false : { opacity: 0, scale: 0.985 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={{ duration: 0.32, ease: EASE }}
                className="relative max-h-full max-w-full object-contain"
              />
            </>
          ) : (
            <div className="flex flex-col items-center gap-3 text-faint">
              <ImageOff size={30} />
              <span className="text-[12px]">{t("browse.detail.noParams")}</span>
            </div>
          )}
        </div>

        {gallery.length > 1 && (
          <div className="flex shrink-0 gap-2 overflow-x-auto px-4 pb-4">
            {gallery.map((img, i) => (
              <button
                key={img.id}
                type="button"
                onClick={() => setGalleryIdx(i)}
                aria-label={`${t("browse.detail.gallery")} ${i + 1}`}
                aria-current={i === galleryIdx}
                className={`relative h-12 w-12 shrink-0 cursor-pointer overflow-hidden rounded-[9px] border transition-[border-color,opacity] duration-200 ${
                  i === galleryIdx
                    ? "border-action opacity-100"
                    : "border-white/10 opacity-60 hover:opacity-100"
                }`}
              >
                <img
                  src={img.url}
                  alt=""
                  draggable={false}
                  className="h-full w-full object-cover"
                />
              </button>
            ))}
          </div>
        )}
      </div>

      <aside className="flex min-h-0 w-full shrink-0 flex-col border-t border-white/10 bg-card md:w-[40%] md:min-w-[360px] md:max-w-[460px] md:border-t-0 md:border-l">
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
            <h2 className="truncate text-[17px] font-semibold tracking-[-0.02em] text-ink">
              {model.name}
            </h2>
            <p className="mt-0.5 truncate text-[11.5px] text-faint">
              {model.username
                ? t("browse.detail.by", { name: model.username })
                : ""}
              {model.created_at ? ` · ${formatDate(model.created_at)}` : ""}
            </p>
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
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {model.version_name && (
            <Section title={t("browse.detail.version", { name: model.version_name })}>
              <div className="flex flex-wrap gap-1.5">
                {(detail?.versions ?? []).slice(0, 6).map((v) => (
                  <span
                    key={v.id}
                    className={`rounded-full border px-2.5 py-1 text-[11.5px] ${
                      v.id === model.version_id
                        ? "border-action/40 bg-action/10 text-action"
                        : "border-hairline text-muted"
                    }`}
                  >
                    {v.name || `#${v.id}`}
                    {v.base_model ? ` · ${v.base_model}` : ""}
                  </span>
                ))}
              </div>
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
              <div className="flex flex-wrap gap-1.5">
                {model.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full border border-hairline bg-canvas/40 px-2.5 py-1 text-[11.5px] text-muted"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </Section>
          )}
        </div>

        <footer className="shrink-0 space-y-2 border-t border-line-soft p-4">
          <AddButton
            state={addState}
            label={t("browse.addLora")}
            onAdd={onAdd}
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
    </>
  );
}

// ---------------------------------------------------------------- shell

export function CivitaiDetail(props: CivitaiDetailProps) {
  const reduce = useReducedMotion() ?? false;
  const { target } = props;
  const body = useMemo(() => {
    if (target.kind === "image") {
      return (
        <ImageDetail
          item={target.item}
          domain={props.domain}
          addState={props.addState}
          maxNsfw={props.maxNsfw}
          onAdd={props.onAdd}
          onClose={props.onClose}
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
        onAdd={props.onAdd}
        onClose={props.onClose}
      />
    );
  }, [
    target,
    props.domain,
    props.addState,
    props.maxNsfw,
    props.onAdd,
    props.onPrev,
    props.onNext,
    props.hasPrev,
    props.hasNext,
    props.onClose,
  ]);

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center p-4 sm:p-6">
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
        className="relative flex h-[min(88vh,900px)] w-full max-w-[1180px] flex-col overflow-hidden rounded-[24px] border border-white/10 bg-[#101012] shadow-[0_40px_120px_-24px_rgb(0_0_0/0.9)] md:flex-row"
      >
        {body}
      </motion.div>
    </div>
  );
}

