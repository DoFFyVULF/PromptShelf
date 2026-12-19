import { useEffect, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  Check,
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
  | "metaOnly";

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
      className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors duration-150 ${
        active
          ? "border-action/50 bg-action/12 text-action"
          : "border-hairline bg-canvas/40 text-muted hover:border-line-hover hover:text-ink"
      }`}
    >
      {icon}
      {children}
    </button>
  );
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h3 className="text-[10.5px] font-semibold tracking-[0.14em] text-faint uppercase">
          {title}
        </h3>
        {hint && (
          <span className="text-[10.5px] tabular-nums text-faint">{hint}</span>
        )}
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
  return (
    <div className="relative mb-1.5">
      <Search
        size={12.5}
        className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-faint"
      />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        spellCheck={false}
        className="h-8 w-full rounded-[9px] border border-hairline bg-canvas/45 pr-2 pl-7 text-[12px] text-ink placeholder:text-faint focus:border-line-active focus:outline-none"
      />
    </div>
  );
}

function CheckRow({
  label,
  checked,
  onClick,
  role = "menuitemcheckbox",
}: {
  label: string;
  checked: boolean;
  onClick: () => void;
  role?: "menuitemcheckbox" | "menuitemradio";
}) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={checked}
      onClick={onClick}
      className={`flex h-8 w-full cursor-pointer items-center gap-2 rounded-[9px] px-2 text-left transition-colors duration-150 ${
        checked
          ? "bg-action/10 text-ink"
          : "text-body hover:bg-white/[0.045] hover:text-ink"
      }`}
    >
      <span
        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors ${
          checked
            ? "border-action bg-action text-white dark:text-[#05111c]"
            : "border-hairline bg-canvas/30"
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
  maxHeight = "max-h-44",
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
  maxHeight?: string;
}) {
  return (
    <>
      <SearchField value={search} onChange={onSearch} placeholder={searchPlaceholder} />
      <div
        className={`${maxHeight} overflow-y-auto overscroll-contain rounded-[10px] border border-line-soft bg-canvas/25 p-1`}
      >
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
 * The Explore filter sheet. A single quiet trigger opens one focused surface
 * instead of a row of competing pills; every control applies live and the
 * footer only closes the sheet.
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
  const [typeQuery, setTypeQuery] = useState("");
  const [tagQuery, setTagQuery] = useState("");
  const [tagOptions, setTagOptions] = useState<string[]>([]);
  const [tagLoading, setTagLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    setBaseQuery("");
    setTypeQuery("");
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
  const baseFiltered = [...baseExtra, ...baseList].filter((o) => {
    const q = baseQuery.trim().toLowerCase();
    return !q || o.label.toLowerCase().includes(q);
  });
  const typeAny = options.type.find((o) => o.value === "")?.label ?? t("browse.filter.any");
  const typeList = options.type.filter((o) => o.value !== "");
  const typeFiltered = typeList.filter((o) => {
    const q = typeQuery.trim().toLowerCase();
    return !q || o.label.toLowerCase().includes(q);
  });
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
            className="relative flex max-h-[86vh] w-full max-w-[720px] flex-col overflow-hidden rounded-[22px] border border-hairline bg-card/95 shadow-tile-hover"
          >
            <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line-soft px-5 py-4">
              <div className="min-w-0">
                <h2
                  id={titleId}
                  className="text-[16px] font-semibold tracking-[-0.01em] text-ink"
                >
                  {t("browse.filters")}
                </h2>
                <p className="mt-0.5 text-[11.5px] text-faint">
                  {tab === "images"
                    ? t("browse.tab.images")
                    : t("browse.tab.models")}
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={t("action.close")}
                className="press flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-hairline text-muted transition-colors hover:border-line-hover hover:text-ink"
              >
                <X size={15} />
              </button>
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
              <div className="grid gap-5 sm:grid-cols-2">
                <div className="space-y-5">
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

                  {tab === "images" && (
                    <Section title={t("browse.filter.modifiers")}>
                      <div className="flex flex-wrap gap-1.5">
                        <Chip
                          active={values.metaOnly}
                          onClick={() => onChange("metaOnly", !values.metaOnly)}
                          icon={<FileJson size={12} />}
                          title={t("browse.mod.metaOnly.hint")}
                        >
                          {t("browse.mod.metaOnly")}
                        </Chip>
                      </div>
                    </Section>
                  )}

                  <Section title={t("browse.filter.content")}>
                    <ChoiceGroup
                      options={options.nsfw}
                      value={values.nsfw}
                      onChange={(value) => onChange("nsfw", value)}
                    />
                  </Section>
                </div>

                <div className="space-y-5">
                  <Section
                    title={t("browse.filter.baseModel")}
                    hint={
                      baseValues.length > 0 ? `${baseValues.length}` : undefined
                    }
                  >
                    <SearchField
                      value={baseQuery}
                      onChange={setBaseQuery}
                      placeholder={t("browse.filter.searchBase")}
                    />
                    <div className="max-h-44 overflow-y-auto overscroll-contain rounded-[10px] border border-line-soft bg-canvas/25 p-1">
                      <CheckRow
                        label={baseAny}
                        checked={baseValues.length === 0}
                        onClick={() => onChange("base", "")}
                      />
                      {baseFiltered.length === 0 ? (
                        <p className="px-2 py-3 text-center text-[11.5px] text-faint">
                          —
                        </p>
                      ) : (
                        baseFiltered.map((option) => (
                          <CheckRow
                            key={option.value}
                            label={option.label}
                            checked={baseValues.includes(option.value)}
                            onClick={() =>
                              toggleIn("base", values.base, option.value)
                            }
                          />
                        ))
                      )}
                    </div>
                  </Section>

                  <Section
                    title={t("browse.filter.tag")}
                    hint={tagValues.length > 0 ? `${tagValues.length}` : undefined}
                  >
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

                  {tab === "models" && (
                    <>
                      <Section
                        title={t("browse.filter.type")}
                        hint={
                          typeValues.length > 0
                            ? `${typeValues.length}`
                            : undefined
                        }
                      >
                        <SearchField
                          value={typeQuery}
                          onChange={setTypeQuery}
                          placeholder={t("browse.filter.searchType")}
                        />
                        <div className="max-h-40 overflow-y-auto overscroll-contain rounded-[10px] border border-line-soft bg-canvas/25 p-1">
                          <CheckRow
                            label={typeAny}
                            checked={typeValues.length === 0}
                            onClick={() => onChange("type", "")}
                          />
                          {typeFiltered.length === 0 ? (
                            <p className="px-2 py-3 text-center text-[11.5px] text-faint">
                              —
                            </p>
                          ) : (
                            typeFiltered.map((option) => (
                              <CheckRow
                                key={option.value}
                                label={option.label}
                                checked={typeValues.includes(option.value)}
                                onClick={() =>
                                  toggleIn("type", values.type, option.value)
                                }
                              />
                            ))
                          )}
                        </div>
                      </Section>

                      <Section title={t("browse.filter.technique")}>
                        <ChoiceGroup
                          options={options.technique}
                          value={values.technique}
                          onChange={(value) => onChange("technique", value)}
                        />
                      </Section>

                      <Section title={t("browse.filter.modifiers")}>
                        <div className="flex flex-wrap gap-1.5">
                          <Chip
                            active={values.generation}
                            onClick={() =>
                              onChange("generation", !values.generation)
                            }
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
                        </div>
                      </Section>
                    </>
                  )}
                </div>
              </div>
            </div>

            <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-line-soft px-5 py-3.5">
              <button
                type="button"
                onClick={onReset}
                disabled={!dirty}
                className="press flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium text-muted transition-colors hover:text-ink disabled:pointer-events-none disabled:opacity-35"
              >
                {t("browse.filter.reset")}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="press h-9 cursor-pointer rounded-full bg-action px-4 text-[12.5px] text-white transition-[filter] hover:brightness-110"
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
