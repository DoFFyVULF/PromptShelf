import { Check, Library } from "lucide-react";
import { useI18n } from "../i18n";
import type { LoraShelfStatus } from "../lib/loraShelfIndex";

/**
 * Quiet 16px marker that a lora already lives in LoraShelf: a green leaf check
 * when its model file is on disk, Action Blue Library when it is still missing
 * from disk (and for another-version matches, explained by the hint). The
 * empty slot keeps its width so rows and branch cards never shift when the
 * shelf index arrives.
 */
export function LoraShelfMark({
  status,
  className = "",
}: {
  status: LoraShelfStatus | null;
  className?: string;
}) {
  const { t } = useI18n();
  if (!status) {
    return (
      <span
        aria-hidden
        className={`inline-block h-4 w-4 shrink-0 ${className}`}
      />
    );
  }
  const downloaded = status === "downloaded";
  const label = downloaded
    ? t("lora.shelf.downloaded.hint")
    : status === "otherVersion"
      ? t("lora.shelf.otherVersion.hint")
      : t("lora.shelf.inShelf.hint");
  return (
    <span
      key={status}
      role="img"
      aria-label={label}
      title={label}
      className={`shelf-mark inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
        downloaded
          ? "border-leaf-edge bg-leaf-soft text-leaf-strong"
          : "border-action/25 bg-action/10 text-action"
      } ${className}`}
    >
      {downloaded ? (
        <Check size={9.5} strokeWidth={2.8} aria-hidden />
      ) : (
        <Library size={9.5} strokeWidth={2.1} aria-hidden />
      )}
    </span>
  );
}
