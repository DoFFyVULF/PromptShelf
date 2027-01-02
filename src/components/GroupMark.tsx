import { useI18n } from "../i18n";
import { groupColorStyle } from "../lib/groupStyle";
import type { LoraFamily } from "../lib/loraFamilies";
import type { GroupInfo } from "../lib/types";
import { GroupGlyph } from "./GroupGlyph";

interface GroupMarkProps {
  group: GroupInfo | null | undefined;
  /** `paper` sits on card stock; `glass` floats over an Explore photo. */
  variant?: "paper" | "glass";
  /** Entrance offset (ms) when a deck wears several marks in a row. */
  delay?: number;
  className?: string;
}

/**
 * Search-only shelf mark: a small tinted index tab that names the group a
 * result came from. Cross-group search makes the shelf one mixed list, so each
 * result wears its group's colour, glyph and name like a library call-number
 * tab. Callers render it only while a text query is active.
 */
export function GroupMark({
  group,
  variant = "paper",
  delay = 0,
  className = "",
}: GroupMarkProps) {
  const { t } = useI18n();
  const name = group?.name.trim() || t("groups.default");
  const hint = t("search.groupHint", { name });
  const tint = groupColorStyle(group?.color ?? "");
  return (
    <span
      role="img"
      aria-label={hint}
      title={hint}
      className={`group-mark group-mark--${variant}${className ? ` ${className}` : ""}`}
      style={{ ...tint, ...(delay ? { animationDelay: `${delay}ms` } : null) }}
    >
      <span className="group-mark__spine" aria-hidden />
      <span className="group-mark__glyph" aria-hidden>
        <GroupGlyph group={group ?? null} size={11} />
      </span>
      <span className="group-mark__name">{name}</span>
    </span>
  );
}

export interface MemberGroup {
  key: string;
  group: GroupInfo | null;
}

/**
 * Distinct groups represented by a lora family's members, in member order.
 * A family folded during cross-group search can span several groups; every
 * member's group gets a mark so no variant loses its provenance.
 */
export function distinctMemberGroups(
  family: LoraFamily,
  groupsById: Map<string, GroupInfo>,
): MemberGroup[] {
  const seen = new Set<string>();
  const out: MemberGroup[] = [];
  for (const member of family.members) {
    if (seen.has(member.group_id)) continue;
    seen.add(member.group_id);
    out.push({
      key: member.group_id || "default",
      group: groupsById.get(member.group_id) ?? null,
    });
  }
  return out;
}
