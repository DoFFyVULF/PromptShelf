import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { createTimeline, utils } from "animejs";
import { useReducedMotion } from "motion/react";
import { NotebookPen, Plus, Trash2 } from "lucide-react";
import { useI18n } from "../i18n";

interface DraftBarProps {
  /** Clears the stored draft and resets the form; called after the exit motion. */
  onDiscard: () => void;
  /** Keeps the restored draft and opens a fresh, blank one. */
  onNew?: () => void;
  /** Margin utilities that line the bar up with the host dialog's padding. */
  className?: string;
}

/**
 * "Draft restored" strip that drops in under the dialog title. It only lives
 * while a draft is restored: Discard folds it away (Anime.js timeline) before
 * the host resets the form, so the content below never jumps.
 */
export function DraftBar({ onDiscard, onNew, className = "" }: DraftBarProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const wrapRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const iconRef = useRef<HTMLSpanElement>(null);
  const introRef = useRef<ReturnType<typeof createTimeline> | null>(null);
  const exitRef = useRef<ReturnType<typeof createTimeline> | null>(null);

  // Entrance: the strip settles first, then its icon pops in a beat later.
  useLayoutEffect(() => {
    const bar = barRef.current;
    const icon = iconRef.current;
    if (!bar) return;
    if (reduce) {
      utils.set(bar, { opacity: 1, y: 0, scale: 1 });
      if (icon) utils.set(icon, { opacity: 1, scale: 1, rotate: 0 });
      return;
    }
    utils.set(bar, { opacity: 0, y: -7, scale: 0.985 });
    if (icon) utils.set(icon, { opacity: 0, scale: 0.5, rotate: -16 });
    const tl = createTimeline({ defaults: { ease: "out(3)" } });
    tl.add(bar, { opacity: [0, 1], y: [-7, 0], scale: [0.985, 1], duration: 460 }, 0);
    if (icon) {
      tl.add(icon, { opacity: [0, 1], scale: [0.5, 1], rotate: [-16, 0], duration: 520, ease: "out(4)" }, 90);
    }
    introRef.current = tl;
    return () => {
      tl.revert();
      if (introRef.current === tl) introRef.current = null;
    };
  }, [reduce]);

  useEffect(
    () => () => {
      introRef.current?.revert();
      exitRef.current?.revert();
      introRef.current = null;
      exitRef.current = null;
    },
    []
  );

  // Exit: the bar fades up while its wrapper height folds to zero.
  const discard = useCallback(() => {
    if (exitRef.current) return;
    const wrap = wrapRef.current;
    const bar = barRef.current;
    if (!wrap || !bar || reduce) {
      onDiscard();
      return;
    }
    introRef.current?.complete();
    const full = wrap.offsetHeight;
    utils.set(wrap, { height: full });
    const tl = createTimeline({
      defaults: { ease: "out(3)" },
      onComplete: () => {
        exitRef.current = null;
        onDiscard();
      },
    });
    tl.add(bar, { opacity: [1, 0], y: [0, -6], scale: [1, 0.985], duration: 180, ease: "in(2)" }, 0);
    tl.add(wrap, { height: [full, 0], duration: 280 }, 40);
    exitRef.current = tl;
  }, [onDiscard, reduce]);

  return (
    <div ref={wrapRef} className={`shrink-0 overflow-hidden ${className}`}>
      <div
        ref={barRef}
        role="status"
        className="flex items-center gap-3 rounded-[14px] border border-hairline bg-parchment/70 py-2 pr-2 pl-2.5"
      >
        <span
          ref={iconRef}
          aria-hidden
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-action/10 text-action"
        >
          <NotebookPen size={15} strokeWidth={1.9} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold tracking-[-0.01em] text-ink">{t("draft.restored")}</p>
          <p className="truncate text-[11.5px] text-muted">{t("draft.restoredHint")}</p>
        </div>
        {onNew && (
          <button
            type="button"
            onClick={onNew}
            className="btn-ghost press h-8 shrink-0 cursor-pointer px-3 text-[12.5px]"
          >
            <Plus size={13} />
            {t("draft.new")}
          </button>
        )}
        <button
          type="button"
          onClick={discard}
          className="btn-danger-ghost press h-8 shrink-0 cursor-pointer px-3 text-[12.5px]"
        >
          <Trash2 size={13} />
          {t("draft.discard")}
        </button>
      </div>
    </div>
  );
}
