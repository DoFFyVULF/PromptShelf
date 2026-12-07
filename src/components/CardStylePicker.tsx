import { motion, useReducedMotion } from "motion/react";
import { Check } from "lucide-react";
import { useI18n } from "../i18n";
import type { CardStyle } from "../lib/types";

/**
 * The card-language picker.
 *
 * A segmented control would have to name two layouts in one word each; a pair
 * of tiny live previews shows them instead. Both minis are drawn from theme
 * tokens (no screenshots, no images), so they follow the light/dark palette
 * and cost nothing to render.
 */

const CLASSIC_ROWS = [
  { width: "100%", tone: "bg-line-hover" },
  { width: "66%", tone: "bg-hairline" },
];

/** Both minis share one "photo" fill, so the two options read as the same
 * product in two arrangements rather than two different illustrations. */
const COVER_FILL =
  "linear-gradient(150deg, var(--color-line-hover), var(--color-parchment))";

function ClassicPreview() {
  return (
    <div className="absolute inset-0 grid grid-cols-2 gap-1.5 p-1.5">
      {[0, 1].map((i) => (
        <div
          key={i}
          className="flex flex-col overflow-hidden rounded-[5px] border border-hairline bg-card p-1"
        >
          {/* A fixed-height cover instead of 4:3: the miniature has to show the
              whole card (cover *and* text), not a faithful crop. */}
          <span
            className="h-[28px] w-full rounded-[3px]"
            style={{ background: COVER_FILL }}
          />
          <span className="mt-1 flex flex-col gap-[3px]">
            {CLASSIC_ROWS.map((row, r) => (
              <span
                key={r}
                className={`h-[3px] rounded-full ${row.tone}`}
                style={{ width: row.width }}
              />
            ))}
          </span>
          <span className="mt-auto flex gap-1">
            <span className="h-[5px] w-5 rounded-full bg-hairline" />
            <span className="h-[5px] w-3 rounded-full bg-line-soft" />
          </span>
        </div>
      ))}
    </div>
  );
}

/** Three masonry columns of different heights — the wall in miniature. */
const WALL_COLUMNS: number[][] = [
  [34, 22],
  [20, 36],
  [29, 27],
];

const WALL_FILLS = [
  "linear-gradient(150deg, var(--color-line-hover), var(--color-parchment))",
  "linear-gradient(150deg, color-mix(in oklab, var(--color-action) 26%, var(--color-parchment)), var(--color-parchment))",
  "linear-gradient(150deg, var(--color-line-soft), var(--color-line-hover))",
  "linear-gradient(150deg, color-mix(in oklab, var(--color-violet) 20%, var(--color-parchment)), var(--color-parchment))",
  "linear-gradient(150deg, var(--color-line-hover), var(--color-line-soft))",
  "linear-gradient(150deg, color-mix(in oklab, var(--color-gold) 20%, var(--color-parchment)), var(--color-parchment))",
];

function WallPreview() {
  let fill = 0;
  return (
    <div className="absolute inset-0 flex gap-1.5 p-1.5">
      {WALL_COLUMNS.map((column, c) => (
        <div key={c} className="flex flex-1 flex-col gap-1.5">
          {column.map((height, r) => (
            <span
              key={r}
              className="w-full rounded-[5px]"
              style={{ height, background: WALL_FILLS[fill++ % WALL_FILLS.length] }}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

interface CardStylePickerProps {
  value: CardStyle;
  onChange: (value: CardStyle) => void;
}

export function CardStylePicker({ value, onChange }: CardStylePickerProps) {
  const { t } = useI18n();
  const reduced = useReducedMotion();

  const options: { value: CardStyle; label: string; hint: string }[] = [
    {
      value: "classic",
      label: t("settings.cardStyle.classic"),
      hint: t("settings.cardStyle.classic.hint"),
    },
    {
      value: "explore",
      label: t("settings.cardStyle.explore"),
      hint: t("settings.cardStyle.explore.hint"),
    },
  ];

  return (
    <div
      role="radiogroup"
      aria-label={t("settings.cardStyle")}
      className="grid grid-cols-2 gap-2.5"
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(option.value)}
            className={`press relative cursor-pointer rounded-[13px] border p-1.5 text-left transition-[border-color,background-color,box-shadow] duration-200 ${
              active
                ? "border-line-active bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04)]"
                : "border-hairline bg-transparent hover:border-line-hover hover:bg-parchment/40"
            }`}
          >
            <div className="relative h-[74px] overflow-hidden rounded-[9px] bg-canvas">
              {option.value === "classic" ? <ClassicPreview /> : <WallPreview />}
            </div>

            <div className="flex items-center justify-between gap-2 px-1 pt-1.5">
              <span
                className={`text-[12px] font-medium transition-colors ${
                  active ? "text-ink" : "text-muted"
                }`}
              >
                {option.label}
              </span>
              <span
                className={`flex h-[15px] w-[15px] items-center justify-center rounded-full border transition-colors duration-200 ${
                  active
                    ? "border-ink bg-ink text-on-ink"
                    : "border-line-active bg-transparent text-transparent"
                }`}
              >
                <motion.span
                  initial={false}
                  animate={{ scale: active ? 1 : 0.5, opacity: active ? 1 : 0 }}
                  transition={
                    reduced
                      ? { duration: 0 }
                      : { type: "spring", stiffness: 520, damping: 26 }
                  }
                  className="flex"
                >
                  <Check size={9.5} strokeWidth={3.4} />
                </motion.span>
              </span>
            </div>

            <p className="px-1 pt-0.5 pb-0.5 text-[10.5px] leading-snug text-faint">
              {option.hint}
            </p>
          </button>
        );
      })}
    </div>
  );
}
