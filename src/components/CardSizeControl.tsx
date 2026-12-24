import type { CSSProperties } from "react";
import { RotateCcw } from "lucide-react";
import { useI18n } from "../i18n";
import {
  CARD_SIZE_AUTO,
  flushCardSize,
  setCardSize,
  useCardSize,
  useWallWidth,
} from "../lib/cardSize";
import {
  stopIndexForValue,
  valueForStopIndex,
  wallStops,
} from "../lib/masonryWall";

/**
 * Explore card-density control.
 *
 * The range has one integer stop per feasible column count for the current
 * wall width, so every thumb position renders a different card size (no dead
 * zones, no duplicate layouts). Moving the thumb updates the external cardSize
 * store — only this control and the mounted wall re-render; persistence is
 * debounced and flushed when the gesture ends. No pixel readout is shown.
 */
export function CardSizeControl() {
  const { t } = useI18n();
  const value = useCardSize();
  const measuredWidth = useWallWidth();
  const width =
    measuredWidth > 0
      ? measuredWidth
      : typeof window !== "undefined"
        ? Math.max(0, window.innerWidth - 40)
        : 0;
  const stops = wallStops(width);
  const last = Math.max(0, stops.stopCount - 1);
  const index = stopIndexForValue(value, stops);
  const progress = last > 0 ? (index / last) * 100 : 100;

  return (
    <div className="rounded-xl border border-hairline bg-card px-4 pt-3.5 pb-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <label
            htmlFor="settings-card-size"
            className="block text-[13.5px] font-medium text-ink"
          >
            {t("settings.cardSize")}
          </label>
          <p className="mt-0.5 text-[11.5px] leading-snug text-faint">
            {t("settings.cardSize.hint")}
          </p>
        </div>
        <span className="flex h-7 w-7 shrink-0 items-center justify-end">
          {value !== CARD_SIZE_AUTO && (
            <button
              type="button"
              className="press flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-faint transition-colors hover:bg-parchment hover:text-ink"
              aria-label={t("settings.cardSize.reset")}
              title={t("settings.cardSize.reset")}
              onClick={() => {
                setCardSize(CARD_SIZE_AUTO);
                flushCardSize();
              }}
            >
              <RotateCcw size={12.5} strokeWidth={2} />
            </button>
          )}
        </span>
      </div>

      <div className="mt-3">
        <input
          id="settings-card-size"
          type="range"
          className="range card-size-range"
          min={0}
          max={last}
          step={1}
          value={index}
          disabled={last === 0}
          aria-valuetext={t("settings.cardSize.ariaValue", {
            n: index + 1,
            total: stops.stopCount,
          })}
          style={
            {
              "--range-progress": `${progress}%`,
            } as CSSProperties
          }
          onChange={(e) => {
            setCardSize(valueForStopIndex(Number(e.target.value), stops));
          }}
          onPointerUp={flushCardSize}
          onKeyUp={flushCardSize}
          onBlur={flushCardSize}
        />
        <div
          className="mt-1 flex items-center justify-between text-[10.5px] text-faint"
          aria-hidden
        >
          <span>{t("settings.cardSize.compact")}</span>
          <span>{t("settings.cardSize.large")}</span>
        </div>
      </div>
    </div>
  );
}
