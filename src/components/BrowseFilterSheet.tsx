import { useEffect, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  Check,
  EyeOff,
  Factory,
  FileJson,
  Images,
  Loader2,
  Rocket,
  Search,
  Sparkles,
  Video,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import { browseApi, type BrowseDomain } from "../lib/civitaiBrowse";
import type { BrowseOption } from "./BrowseMenu";

const EASE = [0.32, 0.72, 0, 1] as const;
const FOCUS = "outline-none focus-visible:border-line-active focus-visible:shadow-focus";

export type BrowseFilterKey =
  | "sort"
  | "period"
  | "base"
  | "tag"
  | "nsfw"
  | "media"
  | "type"
  | "technique"
  | "generation"
  | "platform"
  | "early"
  | "metaOnly"
  | "hideSaved";

export interface BrowseFilterValues {
  sort: string;
  period: string;
  base: string;
  tag: string;
  nsfw: string;
  media: string;
  type: string;
  technique: string;
  generation: boolean;
  platform: boolean;
  early: boolean;
  /** Images-tab "Metadata only" modifier; always false on the models tab. */
  metaOnly: boolean;
  /** Images-tab "Hide already saved" modifier; always false on the models tab. */
  hideSaved: boolean;
}

export interface BrowseFilterOptions {
  sort: BrowseOption[];
  period: BrowseOption[];
  base: BrowseOption[];
  nsfw: BrowseOption[];
  type: BrowseOption[];
  technique: BrowseOption[];
}

interface BrowseFilterSheetProps {
  open: boolean;
  onClose: () => void;
  tab: "images" | "models";
  domain: BrowseDomain;
  values: BrowseFilterValues;
  options: BrowseFilterOptions;
  onChange: (key: BrowseFilterKey, value: string | boolean) => void;
  onReset: () => void;
  dirty: boolean;
}

function splitValues(value: string): string[] {
  return value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function CountBadge({ count }: { count: number }) {
  return (
    <span className="inline-flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-action/12 px-1.5 text-[10px] font-semibold tabular-nums text-action">
      {count}
    </span>
  );
}

function Chip({
  active,
  onClick,
  children,
  icon,
  title,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  icon?: ReactNode;
  title?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={title}
      onClick={onClick}
      className={`press inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] transition-colors duration-150 ${FOCUS} ${
        active
          ? "border-action/50 bg-action/12 font-semibold text-action"
          : "border-hairline bg-canvas/45 font-medium text-muted hover:border-line-hover hover:bg-parchment hover:text-ink"
      }`}
    >
      {active ? (
        <Check size={11} strokeWidth={3} className="shrink-0" aria-hidden />
      ) : (
        icon
      )}
      {children}
    </button>
  );
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0">
      <div className="mb-1.5 flex h-[17px] items-center justify-between gap-2">
        <h3 className="text-[10.5px] leading-none font-semibold tracking-[0.14em] text-faint uppercase">
          {title}
        </h3>
        {count !== undefined && count > 0 && <CountBadge count={count} />}
      </div>
      {children}
    </section>
  );
}

function SearchField({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  const { t } = useI18n();
  return (
    <div className="relative mb-1.5">
      <Search
        size={12.5}
        strokeWidth={2.2}
        className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-faint"
        aria-hidden
      />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        spellCheck={false}
        className="h-8 w-full rounded-[10px] border border-hairline bg-canvas/55 pr-7 pl-[30px] text-[12px] text-ink transition-colors placeholder:text-faint hover:border-line-hover focus:border-line-active focus:shadow-focus focus:outline-none"
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label={t("browse.search.clear")}
          className="press absolute top-1/2 right-1.5 flex h-[22px] w-[22px] -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-faint transition-colors hover:bg-parchment hover:text-ink"
        >
          <X size={11.5} strokeWidth={2.4} />
        </button>
      )}
    </div>
  );
}

function CheckRow({
  label,
  checked,
  onClick,
}: {
  label: string;
  checked: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={onClick}
      className={`flex h-8 w-full cursor-pointer items-center gap-2 rounded-[8px] px-2 text-left transition-colors duration-150 ${FOCUS} ${
        checked ? "bg-action/10 text-ink" : "text-body hover:bg-parchment hover:text-ink"
      }`}
    >
      <span
        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors ${
          checked
            ? "border-action bg-action text-white dark:text-[#05111c]"
            : "border-hairline bg-card"
        }`}
      >
        {checked && <Check size={11} strokeWidth={3} />}
      </span>
      <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
        {label}
      </span>
    </button>
  );
}

function ChoiceGroup({
  options,
  value,
  onChange,
}: {
  options: BrowseOption[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((option) => (
        <Chip
          key={option.value || "__any"}
          active={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </Chip>
      ))}
    </div>
  );
}

function CheckList({
  anyLabel,
  value,
  options,
  onToggle,
  onClear,
  search,
  onSearch,
  searchPlaceholder,
  loading,
}: {
  anyLabel: string;
  value: string;
  options: string[];
  onToggle: (value: string) => void;
  onClear: () => void;
  search: string;
  onSearch: (value: string) => void;
  searchPlaceholder: string;
  loading?: boolean;
}) {
  return (
    <>
      <SearchField value={search} onChange={onSearch} placeholder={searchPlaceholder} />
      <div className="max-h-[132px] overflow-y-auto overscroll-contain rounded-[12px] border border-line-soft bg-canvas/35 p-1">
        <CheckRow label={anyLabel} checked={!value} onClick={onClear} />
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-4 text-[11.5px] text-faint">
            <Loader2 size={13} className="spin" />
            …
          </div>
        ) : options.length === 0 ? (
          <p className="px-2 py-3 text-center text-[11.5px] text-faint">—</p>
        ) : (
          options.map((option) => (
            <CheckRow
              key={option}
              label={option}
              checked={splitValues(value).includes(option)}
              onClick={() => onToggle(option)}
            />
          ))
        )}
      </div>
    </>
  );
}

/**
 * The Explore filter sheet. The models tab opens on the type cloud so a model
 * kind is one tap away without scrolling; the remaining controls sit in two
 * balanced columns (quick choices left, searchable lists right) sized to fit
 * the sheet, and every control applies live.
 */
export function BrowseFilterSheet({
  open,
  onClose,
  tab,
  domain,
  values,
  options,
  onChange,
  onReset,
  dirty,
}: BrowseFilterSheetProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const titleId = useId();
  const [baseQuery, setBaseQuery] = useState("");
  const [tagQuery, setTagQuery] = useState("");
  const [tagOptions, setTagOptions] = useState<string[]>([]);
  const [tagLoading, setTagLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    setBaseQuery("");
    setTagQuery("");
    setTagOptions([]);
  }, [open, tab]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const timer = window.setTimeout(
      () => {
        setTagLoading(true);
        (tab === "images" ? browseApi.imageTags : browseApi.tags)(tagQuery, domain)
          .then((list) => {
            if (alive) setTagOptions(list);
          })
          .catch(() => {
            if (alive) setTagOptions([]);
          })
          .finally(() => {
            if (alive) setTagLoading(false);
          });
      },
      tagQuery.trim() ? 220 : 0,
    );
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [open, tab, tagQuery, domain]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  const baseValues = splitValues(values.base);
  const typeValues = splitValues(values.type);
  const tagValues = splitValues(values.tag);
  const baseAny = options.base.find((o) => o.value === "")?.label ?? t("browse.filter.any");
  const baseList = options.base.filter((o) => o.value !== "");
  const baseExtra = baseValues
    .filter((v) => !baseList.some((o) => o.value === v))
    .map((v) => ({ value: v, label: v }));
  const baseFiltered = [...baseExtra, ...baseList]
    .filter((o) => {
      const q = baseQuery.trim().toLowerCase();
      return !q || o.label.toLowerCase().includes(q);
    })
    .map((o) => o.value);
  const typeAny = options.type.find((o) => o.value === "")?.label ?? t("browse.filter.any");
  const typeList = options.type.filter((o) => o.value !== "");
  const extraTypes = typeValues
    .filter((v) => !typeList.some((o) => o.value === v))
    .map((v) => ({ value: v, label: v }));
  const allTypes = [...typeList, ...extraTypes];
  const tagList = [
    ...tagValues.filter((v) => !tagOptions.includes(v)),
    ...tagOptions,
  ];

  const toggleIn = (key: BrowseFilterKey, current: string, value: string) => {
    const next = new Set(splitValues(current));
    if (next.has(value)) next.delete(value);
    else next.add(value);
    onChange(key, [...next].join(","));
  };

  const mediaOptions: BrowseOption[] = [
    { value: "", label: t("browse.media.all") },
    { value: "image", label: t("browse.media.images") },
    { value: "video", label: t("browse.media.videos") },
  ];

  const tabLabel =
    tab === "images" ? t("browse.tab.images") : t("browse.tab.models");

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          className="browse-pop fixed inset-0 z-[150] flex items-center justify-center p-4 sm:p-6"
          initial={reduce ? { opacity: 0 } : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: EASE }}
        >
          <div
            className="absolute inset-0 bg-black/60 backdrop-blur-[3px]"
            onClick={onClose}
            aria-hidden
          />
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            initial={reduce ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.99 }}
            transition={{ duration: 0.24, ease: EASE }}
            className="relative flex max-h-[86vh] w-full max-w-[840px] flex-col overflow-hidden rounded-[22px] border border-hairline bg-card/95 shadow-tile-hover"
          >
            <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line-soft px-5 py-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <h2 id={titleId} className="t-display text-[19px] text-ink">
                  {t("browse.filters")}
                </h2>
                <span className="rounded-full bg-parchment px-2 py-0.5 text-[10px] font-semibold tracking-[0.08em] text-muted uppercase">
                  {tabLabel}
                </span>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={t("action.close")}
                className={`press flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-hairline text-muted transition-colors hover:border-line-hover hover:text-ink ${FOCUS}`}
              >
                <X size={15} />
              </button>
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-3.5">
              {tab === "models" && (
                <div className="mb-3.5 border-b border-line-soft pb-3.5">
                  <Section title={t("browse.filter.type")} count={typeValues.length}>
                    <div className="flex flex-wrap gap-1.5">
                      <Chip
                        active={typeValues.length === 0}
                        onClick={() => onChange("type", "")}
                      >
                        {typeAny}
                      </Chip>
                      {allTypes.map((option) => (
                        <Chip
                          key={option.value}
                          active={typeValues.includes(option.value)}
                          onClick={() => toggleIn("type", values.type, option.value)}
                        >
                          {option.label}
                        </Chip>
                      ))}
                    </div>
                  </Section>
                </div>
              )}

              <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
                <div className="space-y-3.5">
                  {tab === "images" && (
                    <Section title={t("browse.filter.media")}>
                      <div className="flex flex-wrap gap-1.5">
                        {mediaOptions.map((option) => (
                          <Chip
                            key={option.value || "__all"}
                            active={option.value === values.media}
                            onClick={() => onChange("media", option.value)}
                            icon={
                              option.value === "image" ? (
                                <Images size={12} />
                              ) : option.value === "video" ? (
                                <Video size={12} />
                              ) : undefined
                            }
                          >
                            {option.label}
                          </Chip>
                        ))}
                      </div>
                    </Section>
                  )}

                  <Section title={t("browse.filter.sort")}>
                    <ChoiceGroup
                      options={options.sort}
                      value={values.sort}
                      onChange={(value) => onChange("sort", value)}
                    />
                  </Section>

                  <Section title={t("browse.filter.period")}>
                    <ChoiceGroup
                      options={options.period}
                      value={values.period}
                      onChange={(value) => onChange("period", value)}
                    />
                  </Section>

                  <Section title={t("browse.filter.content")}>
                    <ChoiceGroup
                      options={options.nsfw}
                      value={values.nsfw}
                      onChange={(value) => onChange("nsfw", value)}
                    />
                  </Section>

                  {tab === "models" && (
                    <Section title={t("browse.filter.technique")}>
                      <ChoiceGroup
                        options={options.technique}
                        value={values.technique}
                        onChange={(value) => onChange("technique", value)}
                      />
                    </Section>
                  )}

                  <Section title={t("browse.filter.modifiers")}>
                    <div className="flex flex-wrap gap-1.5">
                      {tab === "images" ? (
                        <>
                          <Chip
                            active={values.metaOnly}
                            onClick={() => onChange("metaOnly", !values.metaOnly)}
                            icon={<FileJson size={12} />}
                            title={t("browse.mod.metaOnly.hint")}
                          >
                            {t("browse.mod.metaOnly")}
                          </Chip>
                          <Chip
                            active={values.hideSaved}
                            onClick={() => onChange("hideSaved", !values.hideSaved)}
                            icon={<EyeOff size={12} />}
                            title={t("browse.mod.hideSaved.hint")}
                          >
                            {t("browse.mod.hideSaved")}
                          </Chip>
                        </>
                      ) : (
                        <>
                          <Chip
                            active={values.generation}
                            onClick={() => onChange("generation", !values.generation)}
                            icon={<Sparkles size={12} />}
                            title={t("browse.mod.generation.hint")}
                          >
                            {t("browse.mod.generation")}
                          </Chip>
                          <Chip
                            active={values.platform}
                            onClick={() => onChange("platform", !values.platform)}
                            icon={<Factory size={12} />}
                            title={t("browse.mod.platform.hint")}
                          >
                            {t("browse.mod.platform")}
                          </Chip>
                          <Chip
                            active={values.early}
                            onClick={() => onChange("early", !values.early)}
                            icon={<Rocket size={12} />}
                            title={t("browse.mod.early.hint")}
                          >
                            {t("browse.mod.early")}
                          </Chip>
                        </>
                      )}
                    </div>
                  </Section>
                </div>

                <div className="space-y-3.5">
                  <Section
                    title={t("browse.filter.baseModel")}
                    count={baseValues.length}
                  >
                    <CheckList
                      anyLabel={baseAny}
                      value={values.base}
                      options={baseFiltered}
                      onToggle={(option) => toggleIn("base", values.base, option)}
                      onClear={() => onChange("base", "")}
                      search={baseQuery}
                      onSearch={setBaseQuery}
                      searchPlaceholder={t("browse.filter.searchBase")}
                    />
                  </Section>

                  <Section title={t("browse.filter.tag")} count={tagValues.length}>
                    <CheckList
                      anyLabel={t("browse.filter.any")}
                      value={values.tag}
                      options={tagList}
                      onToggle={(tag) => toggleIn("tag", values.tag, tag)}
                      onClear={() => onChange("tag", "")}
                      search={tagQuery}
                      onSearch={setTagQuery}
                      searchPlaceholder={t("browse.filter.searchTag")}
                      loading={tagLoading}
                    />
                  </Section>
                </div>
              </div>
            </div>

            <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-line-soft px-5 py-2.5">
              <button
                type="button"
                onClick={onReset}
                disabled={!dirty}
                className={`press flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium text-muted transition-colors hover:text-ink disabled:pointer-events-none disabled:opacity-35 ${FOCUS}`}
              >
                {t("browse.filter.reset")}
              </button>
              <button
                type="button"
                onClick={onClose}
                className={`press h-9 cursor-pointer rounded-full bg-action px-5 text-[12.5px] font-medium text-white transition-[filter] hover:brightness-110 ${FOCUS}`}
              >
                {t("browse.filter.done")}
              </button>
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
