import type { ReactNode } from "react";
import { ArrowLeft, ChevronDown, Folder, ListChecks, NotebookPen, Search, Tag, X } from "lucide-react";
import { useI18n } from "../i18n";
import { groupColorStyle } from "../lib/groupStyle";
import type { GroupInfo, TagCount } from "../lib/types";
import { GroupGlyph } from "./GroupGlyph";

interface FilterBarProps {
  tags: TagCount[];
  selected: string[];
  onToggle: (tag: string) => void;
  onClear: () => void;
  shown: number;
  filtering: boolean;
  /** Text query active: results span every group regardless of the chip. */
  searching?: boolean;
  group: GroupInfo | null;
  onOpenGroups: () => void;
  onOpenTags: () => void;
  selectMode: boolean;
  onToggleSelectMode: () => void;
  /** Lora shelf: pluralised count words differ. */
  lora?: boolean;
  /** Centered overlay slot (LoRA folder scan status chip). */
  scanChip?: ReactNode;
  /** Right-aligned controls before select mode (LoRA update checker). */
  updatesSlot?: ReactNode;
  /** Draft shelf mode: toggles the drafts-only view, left of select mode. */
  draftView?: {
    active: boolean;
    count: number;
    onToggle: () => void;
  } | null;
}

export function FilterBar({
  tags,
  selected,
  onToggle,
  onClear,
  shown,
  filtering,
  searching,
  group,
  onOpenGroups,
  onOpenTags,
  selectMode,
  onToggleSelectMode,
  lora,
  scanChip,
  updatesSlot,
  draftView
}: FilterBarProps) {
  const { t, count } = useI18n();
  const hasTagsFilter = selected.length > 0;
  const tint = groupColorStyle(group?.color ?? "");

  return (
    <div className="relative shrink-0 border-b border-line-soft">
    <div className="flex h-11 items-center gap-2 overflow-x-auto px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <button
        type="button"
        data-groups-trigger
        onClick={onOpenGroups}
        title={t("groups.title")}
        className="press flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-card py-0 pr-2.5 pl-3 text-[12.5px] font-medium text-body transition-colors hover:bg-parchment"
      >
        <span className="flex text-faint">
          <GroupGlyph group={group} size={13} fallback={<Folder size={13} />} />
        </span>
        <span
          className={`max-w-[160px] truncate ${tint ? "group-tint" : ""}`}
          style={tint}
        >
          {group?.name ?? t("group.home")}
        </span>
        <ChevronDown size={12} className="text-faint" />
      </button>

      {searching && (
        <span
          title={t("search.scopeHint")}
          className="flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-dashed border-hairline px-2.5 text-[12px] font-medium text-muted"
        >
          <Search size={12} className="text-faint" aria-hidden />
          {t("search.allGroups")}
        </span>
      )}

      <button
        type="button"
        onClick={onClear}
        className={`press h-7 shrink-0 cursor-pointer rounded-full px-3 text-[12.5px] font-medium transition-colors ${
          !filtering
            ? "bg-ink text-on-ink"
            : "border border-hairline bg-card text-body hover:bg-parchment"
        }`}
      >
        {t("tags.all")}
      </button>

      <button
        type="button"
        onClick={onOpenTags}
        aria-pressed={hasTagsFilter}
        title={t("tags.title")}
        className={`press flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-colors ${
          hasTagsFilter
            ? "bg-ink text-on-ink"
            : "border border-hairline bg-card text-body hover:bg-parchment"
        }`}
      >
        <Tag size={12.5} className={hasTagsFilter ? "opacity-80" : "text-faint"} />
        <span>{t("tags.title")}</span>
        {hasTagsFilter && (
          <span className="flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-on-ink/20 px-1 text-[10px] font-semibold tabular-nums">
            {selected.length}
          </span>
        )}
      </button>

      <div className="flex-1" />

      {updatesSlot}

      {draftView && (
        <button
          type="button"
          onClick={draftView.onToggle}
          aria-pressed={draftView.active}
          title={draftView.active ? t("draft.showShelf") : t("draft.show")}
          className={`press flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-colors ${
            draftView.active
              ? "bg-ink text-on-ink"
              : "border border-hairline bg-card text-body hover:bg-parchment"
          }`}
        >
          {draftView.active ? (
            <ArrowLeft size={12.5} className="opacity-80" />
          ) : (
            <NotebookPen size={12.5} className="text-faint" />
          )}
          <span>{draftView.active ? t("draft.showShelf") : t("draft.show")}</span>
          {!draftView.active && draftView.count > 0 && (
            <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-action" />
          )}
        </button>
      )}

      {selectMode && (
        <button
          type="button"
          onClick={onToggleSelectMode}
          className="press flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-card px-3 text-[12.5px] font-medium text-body transition-colors hover:bg-parchment"
        >
          <X size={12.5} />
          {t("select.done")}
        </button>
      )}
      <button
        type="button"
        onClick={onToggleSelectMode}
        aria-pressed={selectMode}
        title={t("select.select")}
        className={`press flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors ${
          selectMode ? "bg-ink text-on-ink" : "border border-hairline bg-card text-muted hover:bg-parchment hover:text-ink"
        }`}
      >
        <ListChecks size={13.5} />
      </button>

      <span className="shrink-0 pl-1 text-[12px] text-faint">
        {draftView?.active
          ? count(draftView.count, "draft")
          : count(shown, lora ? "lora" : "prompt")}
      </span>
    </div>
    {scanChip && (
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-16">
        {scanChip}
      </div>
    )}
    </div>
  );
}
