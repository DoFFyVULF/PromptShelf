import { useEffect, useRef, useState } from "react";
import { CornerDownRight, GripVertical, Home, Palette, Pencil, Plus, Trash2, X } from "lucide-react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { groupColorStyle } from "../lib/groupStyle";
import type { GroupInfo } from "../lib/types";
import { GroupAppearance } from "./GroupAppearance";
import { GroupGlyph } from "./GroupGlyph";
import { CARD_DRAG_TYPE, GROUP_DRAG_TYPE } from "./Grid";
import { useToast } from "./Toasts";

/** Group management calls, one set per shelf. */
const cardGroupApi = {
  create: (name: string) => api.createGroup(name),
  style: (id: string, color: string, icon: string) => api.setGroupStyle(id, color, icon),
  reorder: (ids: string[]) => api.reorderGroups(ids),
  rename: (id: string, name: string) => api.renameGroup(id, name),
  remove: (id: string) => api.deleteGroup(id)
};
const loraGroupApi = {
  create: (name: string) => api.createLoraGroup(name),
  style: (id: string, color: string, icon: string) => api.setLoraGroupStyle(id, color, icon),
  reorder: (ids: string[]) => api.reorderLoraGroups(ids),
  rename: (id: string, name: string) => api.renameLoraGroup(id, name),
  remove: (id: string) => api.deleteLoraGroup(id)
};

interface GroupsPanelProps {
  open: boolean;
  onClose: () => void;
  groups: GroupInfo[];
  currentGroupId: string;
  selection: string[];
  onSwitch: (id: string) => void;
  onChanged: () => void;
  onMoved: (toGroup: GroupInfo, ids: string[]) => void;
  /** Lora shelf: the panel stays identical, the group APIs differ. */
  lora?: boolean;
}

export function GroupsPanel({
  open,
  onClose,
  groups,
  currentGroupId,
  selection,
  onSwitch,
  onChanged,
  onMoved,
  lora
}: GroupsPanelProps) {
  const { t } = useI18n();
  const { toast } = useToast();
  const apiGroup = lora ? loraGroupApi : cardGroupApi;

  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [armDelete, setArmDelete] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  // true while a card drag is in flight anywhere in the window — every group
  // row then presents itself as a drop target
  const [dragActive, setDragActive] = useState(false);
  const [styleId, setStyleId] = useState<string | null>(null);
  const [styleDraft, setStyleDraft] = useState({ color: "", icon: "" });
  const [styleDirty, setStyleDirty] = useState(false);
  // Local copy so a drop can move the row immediately, before SQLite confirms.
  const [orderedGroups, setOrderedGroups] = useState<GroupInfo[]>(groups);
  const [reorderId, setReorderId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const draftRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLInputElement>(null);

  // close on outside clicks; during an HTML5 drag no click fires, so the
  // panel stays open and cards can be dropped onto group rows
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      const el = e.target as HTMLElement;
      // a click can detach its own target before this listener runs (React
      // swaps the button for an input on the same event) — such a click was
      // on our UI, so the panel must stay open
      if (!el.isConnected) return;
      if (el.closest("[data-groups-panel]") || el.closest("[data-groups-trigger]")) return;
      onClose();
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) {
      setCreating(false);
      setDraftName("");
      setEditingId(null);
      setArmDelete(null);
      setDragOverId(null);
      setDragActive(false);
      setStyleId(null);
      setStyleDirty(false);
      setReorderId(null);
      setDropIndex(null);
    }
  }, [open]);

  // The shelf reloads the list after every edit; adopt its authoritative order.
  useEffect(() => {
    setOrderedGroups(groups);
  }, [groups]);

  // card drags anywhere in the window switch the rows into drop-target mode;
  // not gated on `open` so the very first drag (which auto-opens the panel
  // from App) still highlights the rows
  useEffect(() => {
    const onStart = (e: DragEvent) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes(CARD_DRAG_TYPE)) {
        setDragActive(true);
      }
    };
    const onEnd = () => {
      setDragActive(false);
      setDragOverId(null);
      setReorderId(null);
      setDropIndex(null);
    };
    window.addEventListener("dragstart", onStart);
    window.addEventListener("dragend", onEnd);
    window.addEventListener("drop", onEnd);
    return () => {
      window.removeEventListener("dragstart", onStart);
      window.removeEventListener("dragend", onEnd);
      window.removeEventListener("drop", onEnd);
    };
  }, []);

  useEffect(() => {
    if (creating) window.setTimeout(() => draftRef.current?.focus(), 40);
  }, [creating]);

  useEffect(() => {
    if (editingId) window.setTimeout(() => editRef.current?.focus(), 40);
  }, [editingId]);

  const createGroup = async () => {
    const name = draftName.trim();
    if (!name) {
      setCreating(false);
      return;
    }
    try {
      const created = await apiGroup.create(name);
      toast(t("toast.groupCreated"));
      setDraftName("");
      setCreating(false);
      onChanged();
      // Reveal the appearance editor right away so the new feature is
      // discoverable — Done closes it without any extra confirmation.
      setStyleId(created.id);
      setStyleDraft({ color: created.color, icon: created.icon });
      setStyleDirty(false);
    } catch (e) {
      const msg = String(e);
      toast(msg.includes("GROUP_NAME") ? t("editor.error.prompt") : t("toast.error"), "error");
    }
  };

  const commitRename = async (id: string) => {
    const name = editName.trim();
    setEditingId(null);
    if (!name) return;
    try {
      await apiGroup.rename(id, name);
      toast(t("toast.groupRenamed"));
      onChanged();
    } catch {
      toast(t("toast.error"), "error");
    }
  };

  const removeGroup = async (group: GroupInfo) => {
    if (armDelete !== group.id) {
      setArmDelete(group.id);
      window.setTimeout(() => setArmDelete((cur) => (cur === group.id ? null : cur)), 3200);
      return;
    }
    setArmDelete(null);
    try {
      await apiGroup.remove(group.id);
      toast(t("toast.groupDeleted"));
      onChanged();
      onClose();
    } catch {
      toast(t("toast.error"), "error");
    }
  };

  const moveHere = (group: GroupInfo, ids: string[]) => {
    if (ids.length === 0) return;
    onMoved(group, ids);
  };

  const openStyle = (group: GroupInfo) => {
    setStyleId(group.id);
    setStyleDraft({ color: group.color, icon: group.icon });
    setStyleDirty(false);
  };

  const closeStyle = () => {
    if (styleDirty) toast(t("toast.groupStyled"));
    setStyleId(null);
    setStyleDirty(false);
  };

  const pickStyle = async (id: string, next: { color: string; icon: string }) => {
    setStyleDraft(next);
    setStyleDirty(true);
    try {
      await apiGroup.style(id, next.color, next.icon);
      onChanged();
    } catch {
      toast(t("toast.error"), "error");
    }
  };

  const onDrop = (group: GroupInfo, e: React.DragEvent) => {
    e.preventDefault();
    setDragOverId(null);
    try {
      const raw = e.dataTransfer.getData(CARD_DRAG_TYPE);
      if (!raw) return;
      const ids = JSON.parse(raw) as string[];
      if (Array.isArray(ids) && ids.length > 0) moveHere(group, ids);
    } catch {
      /* ignore malformed payloads */
    }
  };

  const isReorderDrag = (e: React.DragEvent) =>
    Array.from(e.dataTransfer.types).includes(GROUP_DRAG_TYPE);

  const startReorder = (id: string, e: React.DragEvent) => {
    e.dataTransfer.setData(GROUP_DRAG_TYPE, id);
    // Some WebViews refuse a drag with only a custom MIME type.
    e.dataTransfer.setData("text/plain", id);
    e.dataTransfer.effectAllowed = "move";
    setReorderId(id);
    setDragOverId(null);
  };

  const onReorderDragOver = (index: number, e: React.DragEvent) => {
    if (!isReorderDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    const rect = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    setDropIndex(index + (after ? 1 : 0));
  };

  const finishReorder = () => {
    setReorderId(null);
    setDropIndex(null);
  };

  const applyReorder = async (id: string, target: number) => {
    const current = orderedGroups.map((g) => g.id);
    const from = current.indexOf(id);
    const defaultIndex = orderedGroups.findIndex((g) => g.is_default);
    // The default group is always first; nothing may be dropped above it.
    const min = defaultIndex >= 0 ? defaultIndex + 1 : 0;
    finishReorder();
    if (from < 0) return;

    const without = current.filter((x) => x !== id);
    let insert = from < target ? target - 1 : target;
    insert = Math.max(min, Math.min(insert, without.length));
    const nextIds = [...without.slice(0, insert), id, ...without.slice(insert)];
    if (nextIds.join("|") === current.join("|")) return;

    const byId = new Map(orderedGroups.map((g) => [g.id, g]));
    setOrderedGroups(nextIds.map((x) => byId.get(x)!).filter(Boolean));
    try {
      await apiGroup.reorder(nextIds);
      onChanged();
    } catch {
      toast(t("toast.error"), "error");
      setOrderedGroups(groups);
    }
  };

  const onReorderDrop = (e: React.DragEvent) => {
    if (!isReorderDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const id = e.dataTransfer.getData(GROUP_DRAG_TYPE);
    const target = dropIndex;
    finishReorder();
    if (id && target !== null) void applyReorder(id, target);
  };

  if (!open) return null;

  return (
    <div
      data-groups-panel
      className={`anim-panel fixed top-14 right-3 z-[75] flex max-h-[calc(100vh-72px)] w-[320px] flex-col overflow-hidden rounded-panel border border-hairline bg-card shadow-panel transition-shadow duration-200 ${
        dragActive ? "ring-1 ring-line-hover" : ""
      }`}
    >
      <div className="flex items-center justify-between px-4 pt-3.5 pb-2">
        {dragActive ? (
          <span className="anim-fade min-w-0 truncate text-[13px] font-semibold text-ink">
            {t("groups.dropHint")}
          </span>
        ) : (
          <h3 className="t-display text-[14.5px] text-ink">{t("groups.title")}</h3>
        )}
        <button type="button" className="btn-icon press -mr-1.5 cursor-pointer" aria-label={t("action.close")} onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      {selection.length > 0 && (
        <div className={`mx-3 mb-2 flex items-center gap-2 rounded-[10px] px-3 py-2 text-[11.5px] leading-snug ${
          dragActive ? "bg-parchment text-body" : "bg-leaf-soft text-leaf"
        }`}>
          <span className="font-semibold whitespace-nowrap">{t("groups.selected", { n: selection.length })}</span>
          <span className={`min-w-0 truncate ${dragActive ? "text-muted" : "text-leaf/80"}`}>{t("groups.moveTip")}</span>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {orderedGroups.map((g, index) => {
          const current = g.id === currentGroupId;
          const tint = groupColorStyle(g.color);
          const hasTint = Boolean(tint);
          // A group with an Appearance colour owns its selected state — the
          // default emerald highlight only stays for untouched groups.
          const tinted = current && hasTint;
          // Only the row actually under the pointer is a live drop target.
          // Untouched rows stay quiet (or keep their own Appearance colour) —
          // one accent, one destination, no wall of green competing for the eye.
          const isDropTarget = dragActive && dragOverId === g.id;
          const ownAccent = hasTint ? "text-accent" : "text-leaf-icon";
          // with an active selection a row click moves the cards instead of
          // switching the view — switching would silently drop the selection
          // and look like "nothing happened"
          const moveActive = selection.length > 0 && !dragActive;
          return (
            <div key={g.id}>
              <div
                onClick={() => {
                  if (reorderId) return;
                  if (moveActive) {
                    if (!current) moveHere(g, selection);
                    return;
                  }
                  onSwitch(g.id);
                }}
                onDragOver={(e) => {
                  if (isReorderDrag(e)) {
                    onReorderDragOver(index, e);
                    return;
                  }
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  setDragOverId(g.id);
                }}
                onDragLeave={() => setDragOverId((cur) => (cur === g.id ? null : cur))}
                onDrop={(e) => {
                  if (isReorderDrag(e)) {
                    onReorderDrop(e);
                    return;
                  }
                  onDrop(g, e);
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (reorderId) return;
                    if (moveActive) {
                      if (!current) moveHere(g, selection);
                      return;
                    }
                    onSwitch(g.id);
                  }
                }}
                title={
                  moveActive && !current
                    ? `${t("groups.moveHere")} (${selection.length})`
                    : undefined
                }
                className={`group relative flex cursor-pointer items-center gap-2.5 rounded-[10px] border px-2.5 py-2 transition-[background-color,border-color,color] duration-150 ${
                  hasTint ? "group-accent" : ""
                } ${
                  dragActive
                    ? isDropTarget
                      ? hasTint
                        ? "border-accent bg-accent-target text-accent-ink"
                        : "border-leaf-icon bg-leaf-target text-leaf-strong"
                      : hasTint
                        ? "border-transparent bg-accent-soft text-accent-ink"
                        : "border-transparent text-body"
                    : current
                      ? tinted
                        ? "border-accent-edge bg-accent-soft text-accent-ink"
                        : "border-leaf-edge bg-leaf-soft text-leaf"
                      : moveActive
                        ? "border-transparent text-body hover:border-leaf-edge hover:bg-leaf-soft/60"
                        : "border-transparent text-body hover:bg-parchment"
                } ${reorderId === g.id ? "opacity-40" : ""}`}
                style={hasTint ? tint : undefined}
              >
                {reorderId && dropIndex === index && (
                  <span aria-hidden className="pointer-events-none absolute -top-px right-2 left-2 z-20 h-0.5 rounded-full bg-leaf-icon" />
                )}
                {reorderId && dropIndex === index + 1 && (
                  <span aria-hidden className="pointer-events-none absolute -bottom-px right-2 left-2 z-20 h-0.5 rounded-full bg-leaf-icon" />
                )}

                {g.is_default ? (
                  <span aria-hidden className="flex h-6 w-3.5 shrink-0" />
                ) : (
                  <span
                    draggable={!editingId && !dragActive}
                    onDragStart={(e) => startReorder(g.id, e)}
                    onDragEnd={finishReorder}
                    onClick={(e) => e.stopPropagation()}
                    role="button"
                    aria-label={t("groups.reorder")}
                    title={t("groups.reorder")}
                    className={`relative z-10 flex h-6 w-3.5 shrink-0 cursor-grab items-center justify-center text-faint transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 active:cursor-grabbing ${
                      reorderId === g.id ? "opacity-100" : "opacity-45"
                    }`}
                  >
                    <GripVertical size={12} />
                  </span>
                )}

                <span
                  aria-hidden
                  className={`flex h-6 w-6 shrink-0 items-center justify-center ${
                    dragActive
                      ? isDropTarget || hasTint ? ownAccent : "text-faint"
                      : current ? ownAccent : "text-faint"
                  }`}
                >
                  <GroupGlyph
                    group={g}
                    size={14.5}
                    fallback={g.is_default ? <Home size={14.5} /> : <span className="h-2 w-2 rounded-full bg-current" />}
                  />
                </span>

                {editingId === g.id ? (
                  <input
                    ref={editRef}
                    type="text"
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitRename(g.id);
                      } else if (e.key === "Escape") {
                        e.stopPropagation();
                        setEditingId(null);
                      }
                    }}
                    onBlur={() => void commitRename(g.id)}
                    maxLength={48}
                    spellCheck={false}
                    className="min-w-0 flex-1 rounded-md border border-leaf-edge bg-card px-2 py-1 text-[13px] text-ink outline-none focus:shadow-focus"
                  />
                ) : (
                  <span
                    className={`min-w-0 flex-1 truncate text-[13.5px] font-medium ${
                      dragActive
                        ? isDropTarget || hasTint ? "" : "text-body"
                        : current
                          ? tinted ? "text-accent-ink" : "text-leaf"
                          : tint ? "group-tint" : ""
                    }`}
                    style={!current ? tint : undefined}
                  >
                    {g.name}
                  </span>
                )}

                {!editingId && (
                  <>
                    <span className={`shrink-0 text-[11px] tabular-nums ${
                      dragActive
                        ? isDropTarget || hasTint ? "" : "text-muted"
                        : current
                          ? tinted ? "text-accent-ink" : "text-leaf-icon/80"
                          : "text-faint"
                    }`}>
                      {g.count}
                    </span>

                    {dragActive && (
                      <CornerDownRight
                        size={13}
                        className={`shrink-0 transition-transform duration-150 ${
                          isDropTarget
                            ? `${ownAccent} scale-125 opacity-100`
                            : hasTint
                              ? `${ownAccent} opacity-70`
                              : "text-faint opacity-70"
                        }`}
                      />
                    )}

                    {selection.length > 0 && !dragActive && (
                      <button
                        type="button"
                        aria-label={t("groups.moveHere")}
                        title={t("groups.moveHere")}
                        onClick={(e) => {
                          e.stopPropagation();
                          moveHere(g, selection);
                        }}
                        className="press flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-leaf-icon transition-colors hover:bg-parchment"
                      >
                        <CornerDownRight size={13} />
                      </button>
                    )}

                    {/* Every row carries the same action slot — Home's is
                        invisible — so names and counts never shift sideways
                        between the default group and a created one. */}
                    {!dragActive && (
                      <span
                        aria-hidden={g.is_default || undefined}
                        className={`flex shrink-0 items-center gap-0.5 ${
                          g.is_default
                            ? "invisible"
                            : "opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                        }`}
                      >
                        <button
                          type="button"
                          disabled={g.is_default}
                          aria-label={t("groups.style")}
                          title={t("groups.style")}
                          onClick={(e) => {
                            e.stopPropagation();
                            openStyle(g);
                          }}
                          className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:bg-parchment hover:text-ink disabled:pointer-events-none"
                        >
                          <Palette size={12} />
                        </button>
                        <button
                          type="button"
                          disabled={g.is_default}
                          aria-label={t("action.edit")}
                          title={t("action.edit")}
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditName(g.name);
                            setEditingId(g.id);
                          }}
                          className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:bg-parchment hover:text-ink disabled:pointer-events-none"
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          disabled={g.is_default}
                          aria-label={t("action.delete")}
                          title={armDelete === g.id ? t("groups.deleteHint", { name: groupNameOf(groups) }) : t("action.delete")}
                          onClick={(e) => {
                            e.stopPropagation();
                            void removeGroup(g);
                          }}
                          className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded-md transition-colors disabled:pointer-events-none ${
                            armDelete === g.id
                              ? "bg-destructive text-on-ink"
                              : "text-muted hover:bg-parchment hover:text-destructive"
                          }`}
                        >
                          <Trash2 size={12} />
                        </button>
                      </span>
                    )}
                  </>
                )}
              </div>
              {styleId === g.id && (
                <GroupAppearance
                  color={styleDraft.color}
                  icon={styleDraft.icon}
                  onPick={(next) => void pickStyle(g.id, next)}
                  onClose={closeStyle}
                />
              )}
            </div>
          );
        })}
      </div>

      <div className="border-t border-line-soft px-2 py-2">
        {creating ? (
          <input
            ref={draftRef}
            type="text"
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void createGroup();
              } else if (e.key === "Escape") {
                e.stopPropagation();
                setCreating(false);
                setDraftName("");
              }
            }}
            onBlur={() => void createGroup()}
            placeholder={t("groups.new.placeholder")}
            maxLength={48}
            spellCheck={false}
            className="w-full rounded-md border border-hairline bg-parchment px-2.5 py-1.5 text-[13px] text-ink outline-none placeholder:text-faint focus:shadow-focus"
          />
        ) : (
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="press flex w-full cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 text-[13px] font-medium text-muted transition-colors hover:bg-parchment hover:text-ink"
          >
            <Plus size={14.5} />
            {t("groups.new")}
          </button>
        )}
      </div>
    </div>
  );
}

/** Name of the default group for the delete hint. */
function groupNameOf(groups: GroupInfo[]): string {
  return groups.find((g) => g.is_default)?.name ?? "";
}
