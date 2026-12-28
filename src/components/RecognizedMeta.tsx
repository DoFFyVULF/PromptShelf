import { Sparkles, Wand2 } from "lucide-react";
import { useI18n } from "../i18n";
import type { ImageMetadata } from "../lib/types";

interface RecognizedMetaProps {
  meta: ImageMetadata;
  onApply: () => void;
}

/** Generation metadata found inside a dropped/picked image: the new-card
 * editor shows what was recognized and lets the user apply it again. */
export function RecognizedMeta({ meta, onApply }: RecognizedMetaProps) {
  const { t } = useI18n();
  const hasLoras = meta.loras.length > 0;
  const hasDetails =
    meta.negative_prompt.trim() !== "" ||
    meta.checkpoint.trim() !== "" ||
    meta.base_model.trim() !== "" ||
    hasLoras ||
    meta.meta.length > 0;

  return (
    <section
      aria-label={t("editor.recognized")}
      className="rounded-xl border border-violet-edge/70 bg-violet-soft/45 px-4 py-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles size={14} className="shrink-0 text-violet" />
          <span className="t-section">{t("editor.recognized")}</span>
          {meta.engine && (
            <span className="rounded-full border border-violet-edge bg-card px-2 py-0.5 text-[10.5px] font-medium text-violet">
              {meta.engine}
            </span>
          )}
        </div>
        <button
          type="button"
          className="btn-ghost press -my-1 shrink-0 cursor-pointer"
          onClick={onApply}
        >
          <Wand2 size={13.5} />
          {t("editor.recognized.apply")}
        </button>
      </div>

      {meta.prompt.trim() !== "" && (
        <div className="mt-2 min-w-0">
          <span className="t-section block text-[10.5px] text-faint">
            {t("editor.prompt")}
          </span>
          <p className="mt-0.5 line-clamp-3 text-[12.5px] whitespace-pre-wrap break-words text-body select-text">
            {meta.prompt}
          </p>
        </div>
      )}

      {hasDetails && (
        <div className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-2">
          {meta.negative_prompt.trim() !== "" && (
            <div className="flex min-w-0 gap-2.5 text-[12.5px]">
              <span className="w-[88px] shrink-0 text-faint">
                {t("editor.negative")}
              </span>
              <span className="min-w-0 truncate text-body" title={meta.negative_prompt}>
                {meta.negative_prompt}
              </span>
            </div>
          )}
          {meta.checkpoint.trim() !== "" && (
            <div className="flex min-w-0 gap-2.5 text-[12.5px]">
              <span className="w-[88px] shrink-0 text-faint">
                {t("editor.checkpoint")}
              </span>
              <span className="min-w-0 truncate text-body" title={meta.checkpoint}>
                {meta.checkpoint}
              </span>
            </div>
          )}
          {meta.base_model.trim() !== "" && (
            <div className="flex min-w-0 gap-2.5 text-[12.5px]">
              <span className="w-[88px] shrink-0 text-faint">
                {t("editor.baseModel")}
              </span>
              <span className="min-w-0 truncate text-body" title={meta.base_model}>
                {meta.base_model}
              </span>
            </div>
          )}
          {hasLoras && (
            <div className="flex min-w-0 gap-2.5 text-[12.5px] sm:col-span-2">
              <span className="w-[88px] shrink-0 text-faint">
                {t("editor.loras")}
              </span>
              <div className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5">
                {meta.loras.map((lora) => (
                  <span key={lora.name} className="min-w-0 max-w-full truncate">
                    <span className="text-body">{lora.name}</span>
                    {lora.value !== "" && (
                      <span className="ml-1 text-faint">× {lora.value}</span>
                    )}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {meta.meta.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 border-t border-violet-edge/50 pt-2 text-[11.5px]">
          {meta.meta.map((row) => (
            <span key={row.k} className="min-w-0 max-w-full truncate" title={`${row.k}: ${row.v}`}>
              <span className="text-faint">{row.k}</span>{" "}
              <span className="text-body">{row.v}</span>
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
