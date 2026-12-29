import { CheckCircle2, Loader2, X } from "lucide-react";
import { useI18n } from "../i18n";
import type { LoraScanImportState, LoraScanState } from "../lib/types";

interface LoraScanStatusChipProps {
  scan: LoraScanState | null;
  importState: LoraScanImportState | null;
  dismissed: boolean;
  onOpen: () => void;
  onDismiss: () => void;
}

/** Centered toolbar pill: live progress while scanning/importing, then a
 * quiet "Scanning complete" reminder that reopens the results dialog and can
 * be dismissed until the next scan. */
export function LoraScanStatusChip({
  scan,
  importState,
  dismissed,
  onOpen,
  onDismiss,
}: LoraScanStatusChipProps) {
  const { t } = useI18n();

  const importing = importState?.status === "running";
  const scanning = scan?.status === "scanning";
  const ready = scan?.results.filter((r) => r.status === "matched").length ?? 0;
  // Nothing left to review? Don't nag with a finished reminder.
  const done = scan?.status === "done" && !dismissed && ready > 0;

  if (!importing && !scanning && !done) return null;

  if (importing && importState) {
    const total = importState.total;
    const settled = importState.done + importState.failed + importState.skipped;
    const current = Math.min(total, Math.max(importState.current, settled));
    const pct = total > 0 ? Math.round((current / total) * 100) : 0;
    const label = t("loraScan.toolbar.importing");
    return (
      <button
        type="button"
        onClick={onOpen}
        title={t("loraScan.toolbar.openHint")}
        aria-label={`${label} ${current} / ${total}. ${t("loraScan.toolbar.openHint")}`}
        className="anim-fade press pointer-events-auto flex h-7 max-w-[46vw] cursor-pointer items-center gap-2 rounded-full border border-hairline bg-card px-3 text-[12.5px] font-medium text-body shadow-chip transition-colors hover:bg-parchment"
      >
        <Loader2 size={13} className="spin shrink-0 text-faint" />
        <span className="truncate">{label}</span>
        <span className="shrink-0 text-[11.5px] font-semibold text-muted tabular-nums">
          {current}/{total}
        </span>
        <span className="relative hidden h-1 w-12 shrink-0 overflow-hidden rounded-full bg-parchment sm:block">
          <span
            className="absolute inset-y-0 left-0 rounded-full bg-ink/70 transition-[width] duration-300 ease-out"
            style={{ width: `${pct}%` }}
          />
        </span>
      </button>
    );
  }

  if (scanning) {
    const progress = scan?.progress;
    const phase = progress?.phase ?? "enumerating";
    const total = progress?.total ?? 0;
    const current = progress?.current ?? 0;
    const pct = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
    const label = t("loraScan.toolbar.scanning");
    return (
      <button
        type="button"
        onClick={onOpen}
        title={t("loraScan.toolbar.openHint")}
        aria-label={`${label}${
          total > 0 ? ` ${current} / ${total}` : ""
        }. ${t("loraScan.toolbar.openHint")}`}
        className="anim-fade press pointer-events-auto flex h-7 max-w-[46vw] cursor-pointer items-center gap-2 rounded-full border border-hairline bg-card px-3 text-[12.5px] font-medium text-body shadow-chip transition-colors hover:bg-parchment"
      >
        <Loader2 size={13} className="spin shrink-0 text-faint" />
        <span className="truncate">{label}</span>
        {total > 0 && (
          <span className="shrink-0 text-[11.5px] font-semibold text-muted tabular-nums">
            {current}/{total}
          </span>
        )}
        {phase !== "enumerating" && total > 0 ? (
          <span className="relative hidden h-1 w-12 shrink-0 overflow-hidden rounded-full bg-parchment sm:block">
            <span
              className="absolute inset-y-0 left-0 rounded-full bg-ink/70 transition-[width] duration-300 ease-out"
              style={{ width: `${pct}%` }}
            />
          </span>
        ) : (
          <span className="hidden h-1 w-12 shrink-0 overflow-hidden rounded-full bg-parchment sm:block">
            <span className="block h-full w-1/2 motion-safe:animate-pulse rounded-full bg-ink/40" />
          </span>
        )}
      </button>
    );
  }

  // Completed scan reminder with a dismiss control.
  const label = t("loraScan.toolbar.complete");
  return (
    <div className="anim-fade pointer-events-auto flex h-7 max-w-[46vw] items-center rounded-full border border-accent-edge bg-accent-soft text-[12.5px] font-medium text-accent-ink shadow-chip">
      <button
        type="button"
        onClick={onOpen}
        title={t("loraScan.toolbar.openHint")}
        aria-label={`${label}. ${t("loraScan.toolbar.ready", { n: ready })}. ${t("loraScan.toolbar.openHint")}`}
        className="press flex h-full min-w-0 cursor-pointer items-center gap-2 rounded-l-full pr-2 pl-3 transition-colors hover:bg-accent-target"
      >
        <CheckCircle2 size={14} className="shrink-0" />
        <span className="truncate">{label}</span>
        <span className="shrink-0 rounded-full bg-card/80 px-2 py-0.5 text-[10.5px] font-semibold text-accent-ink tabular-nums">
          {t("loraScan.toolbar.ready", { n: ready })}
        </span>
      </button>
      <span className="h-4 w-px shrink-0 bg-accent-edge/70" aria-hidden />
      <button
        type="button"
        onClick={onDismiss}
        title={t("loraScan.toolbar.dismiss")}
        aria-label={t("loraScan.toolbar.dismiss")}
        className="press flex h-full shrink-0 cursor-pointer items-center rounded-r-full px-2 transition-colors hover:bg-accent-target hover:text-ink"
      >
        <X size={12.5} strokeWidth={2.2} />
      </button>
    </div>
  );
}
