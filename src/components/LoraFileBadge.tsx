import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { animate, stagger, utils } from "animejs";
import { useReducedMotion } from "motion/react";
import {
  Check,
  ChevronDown,
  FolderOpen,
  Loader2,
  Trash2
} from "lucide-react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type { LoraDetail } from "../lib/types";
import { useToast } from "./Toasts";

/** How long the armed delete button waits before falling back to the two actions. */
const ARM_MS = 3200;
/** Radius of the countdown ring drawn around the trash glyph, in SVG units. */
const RING_RADIUS = 6;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

type Phase = "idle" | "actions" | "confirm";

/**
 * The green "Downloaded" pill in the lora header. Clicking it unfolds into
 * the two file actions (open in folder / delete); arming delete morphs into a
 * red "Are you sure?" pill whose hairline countdown ring drains around the
 * trash glyph, falling back to the two actions if left alone.
 */
export function LoraFileBadge({
  loraId,
  path,
  onChanged
}: {
  loraId: string;
  path: string;
  onChanged: (lora: LoraDetail) => void;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const reduce = !!useReducedMotion();

  const [phase, setPhase] = useState<Phase>("idle");
  const [busy, setBusy] = useState<"open" | "delete" | null>(null);
  const phaseRef = useRef<Phase>("idle");

  const rootRef = useRef<HTMLSpanElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const badgeRef = useRef<HTMLButtonElement | null>(null);
  const openRef = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const ringRef = useRef<SVGCircleElement | null>(null);

  const fromWidthRef = useRef<number | null>(null);
  const hadFocusRef = useRef(false);
  const morphAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const contentAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const ringAnimRef = useRef<ReturnType<typeof animate> | null>(null);
  const armTimerRef = useRef<number | null>(null);
  const restoreFocusRef = useRef(false);

  const clearArmTimer = useCallback(() => {
    if (armTimerRef.current != null) {
      window.clearTimeout(armTimerRef.current);
      armTimerRef.current = null;
    }
  }, []);

  const stopMorph = useCallback(() => {
    morphAnimRef.current?.revert();
    morphAnimRef.current = null;
    contentAnimRef.current?.revert();
    contentAnimRef.current = null;
    const el = pillRef.current;
    if (el) {
      el.style.width = "";
      el.style.overflow = "";
    }
  }, []);

  // Move to another phase, capturing the pill's live width first so the
  // layout effect can tween it to the new content width.
  const transition = useCallback(
    (next: Phase) => {
      if (phaseRef.current === next) return;
      const el = pillRef.current;
      if (el) fromWidthRef.current = el.getBoundingClientRect().width;
      hadFocusRef.current = rootRef.current?.contains(document.activeElement) ?? false;
      stopMorph();
      clearArmTimer();
      phaseRef.current = next;
      setPhase(next);
      if (next === "confirm") {
        armTimerRef.current = window.setTimeout(() => {
          armTimerRef.current = null;
          transition("actions");
        }, ARM_MS);
      }
    },
    [clearArmTimer, stopMorph],
  );

  // Tween the pill's width between phases and roll the new controls in.
  useLayoutEffect(() => {
    const el = pillRef.current;
    const from = fromWidthRef.current;
    fromWidthRef.current = null;
    if (!el || from == null) return;
    const to = el.getBoundingClientRect().width;
    if (reduce || Math.abs(to - from) < 0.5) return;

    el.style.width = `${from}px`;
    el.style.overflow = "hidden";
    const morph = animate(el, {
      width: [`${from}px`, `${to}px`],
      duration: 360,
      ease: "out(4)",
      onComplete: () => {
        if (morphAnimRef.current !== morph) return;
        el.style.width = "";
        el.style.overflow = "";
        morphAnimRef.current = null;
      },
    });
    morphAnimRef.current = morph;

    const items = Array.from(el.querySelectorAll<HTMLElement>("[data-badge-item]"));
    if (items.length > 0) {
      utils.set(items, { opacity: 0, scale: 0.86 });
      const enter = animate(items, {
        opacity: 1,
        scale: 1,
        duration: 240,
        delay: stagger(28, { start: 50 }),
        ease: "out(3)",
        onComplete: () => {
          if (contentAnimRef.current === enter) contentAnimRef.current = null;
        },
      });
      contentAnimRef.current = enter;
    }
  }, [phase, reduce]);

  // The armed button carries a quiet countdown ring around its trash glyph
  // that drains over the idle window before the pill folds back to the actions.
  useLayoutEffect(() => {
    if (phase !== "confirm" || reduce) return;
    const ring = ringRef.current;
    if (!ring) return;
    utils.set(ring, { strokeDashoffset: 0 });
    const anim = animate(ring, {
      strokeDashoffset: [0, RING_LENGTH],
      duration: ARM_MS,
      ease: "linear",
    });
    ringAnimRef.current = anim;
    return () => {
      anim.revert();
      if (ringAnimRef.current === anim) ringAnimRef.current = null;
    };
  }, [phase, reduce]);

  // Clicking anywhere else folds the pill back to the badge.
  useEffect(() => {
    if (phase === "idle") return;
    const onPointerDown = (e: PointerEvent) => {
      const root = rootRef.current;
      if (root && e.target instanceof Node && !root.contains(e.target)) {
        transition("idle");
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [phase, transition]);

  // Esc folds the controls first instead of closing the whole lora page.
  useEffect(() => {
    if (phase === "idle") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      restoreFocusRef.current = true;
      transition("idle");
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [phase, transition]);

  // Keep keyboard focus inside the pill when one control replaces another.
  useEffect(() => {
    if (!hadFocusRef.current) return;
    hadFocusRef.current = false;
    if (phase === "actions") openRef.current?.focus({ preventScroll: true });
    else if (phase === "confirm") confirmRef.current?.focus({ preventScroll: true });
  }, [phase]);

  // Returning focus after an Esc collapse keeps keyboard navigation in place.
  useEffect(() => {
    if (phase !== "idle" || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    if (rootRef.current?.contains(document.activeElement)) return;
    badgeRef.current?.focus({ preventScroll: true });
  }, [phase]);

  // Switching to another lora resets the badge to its folded state.
  useEffect(() => {
    clearArmTimer();
    stopMorph();
    ringAnimRef.current?.revert();
    ringAnimRef.current = null;
    restoreFocusRef.current = false;
    hadFocusRef.current = false;
    fromWidthRef.current = null;
    phaseRef.current = "idle";
    setBusy(null);
    setPhase("idle");
  }, [loraId, path, clearArmTimer, stopMorph]);

  useEffect(
    () => () => {
      clearArmTimer();
      morphAnimRef.current?.revert();
      contentAnimRef.current?.revert();
      ringAnimRef.current?.revert();
    },
    [clearArmTimer],
  );

  const openFile = useCallback(async () => {
    if (busy) return;
    setBusy("open");
    try {
      await api.revealFile(path);
    } catch {
      toast(t("toast.error"), "error");
    } finally {
      setBusy(null);
    }
  }, [busy, path, t, toast]);

  const deleteFile = useCallback(async () => {
    if (busy === "delete") return;
    clearArmTimer();
    setBusy("delete");
    try {
      const fresh = await api.deleteLoraFile(loraId);
      toast(t("lora.downloaded.deleted"));
      setBusy(null);
      phaseRef.current = "idle";
      setPhase("idle");
      onChanged(fresh);
    } catch {
      toast(t("toast.error"), "error");
      setBusy(null);
      transition("actions");
    }
  }, [busy, clearArmTimer, loraId, onChanged, t, toast, transition]);

  const isConfirm = phase === "confirm";
  const isIdle = phase === "idle";

  return (
    <span ref={rootRef} className="relative inline-flex align-middle">
      <div
        ref={pillRef}
        className={`inline-flex h-6 items-center rounded-full border transition-[background-color,border-color,color] duration-200 ${
          isConfirm
            ? "border-destructive-fill bg-destructive-fill text-white"
            : "border-leaf-edge bg-leaf-soft text-leaf-strong"
        }`}
      >
        {isIdle && (
          <button
            ref={badgeRef}
            type="button"
            onClick={() => transition("actions")}
            aria-expanded={false}
            title={t("lora.downloaded.expandHint")}
            className="press flex h-full cursor-pointer items-center rounded-full px-2 text-[10px] font-bold tracking-wide uppercase"
          >
            <span data-badge-item className="inline-flex items-center gap-1">
              <Check size={11} strokeWidth={2.8} />
              {t("lora.downloaded")}
              <ChevronDown size={10} strokeWidth={2.6} className="opacity-55" />
            </span>
          </button>
        )}

        {phase === "actions" && (
          <>
            <button
              ref={openRef}
              type="button"
              onClick={() => void openFile()}
              disabled={busy !== null}
              title={t("lora.downloaded.openHint")}
              aria-busy={busy === "open"}
              className="press flex h-full cursor-pointer items-center rounded-full px-2 text-[10.5px] font-semibold whitespace-nowrap transition-colors hover:bg-leaf-target/70 disabled:cursor-default disabled:opacity-60"
            >
              <span data-badge-item className="inline-flex items-center gap-1">
                {busy === "open" ? (
                  <Loader2 size={11} className="spin" />
                ) : (
                  <FolderOpen size={11} strokeWidth={2.3} />
                )}
                {t("lora.downloaded.open")}
              </span>
            </button>
            <span aria-hidden className="h-3 w-px shrink-0 bg-leaf-edge" />
            <button
              type="button"
              onClick={() => transition("confirm")}
              disabled={busy !== null}
              title={t("lora.downloaded.deleteHint")}
              className="press flex h-full cursor-pointer items-center rounded-full px-2 text-[10.5px] font-semibold whitespace-nowrap transition-colors hover:bg-destructive-soft hover:text-destructive disabled:cursor-default disabled:opacity-60"
            >
              <span data-badge-item className="inline-flex items-center gap-1">
                <Trash2 size={11} strokeWidth={2.3} />
                {t("lora.downloaded.delete")}
              </span>
            </button>
          </>
        )}

        {isConfirm && (
          <button
            ref={confirmRef}
            type="button"
            onClick={() => void deleteFile()}
            disabled={busy === "delete"}
            title={t("lora.downloaded.confirmHint")}
            aria-busy={busy === "delete"}
            className="press flex h-full cursor-pointer items-center rounded-full px-2.5 text-white disabled:cursor-default"
          >
            <span
              data-badge-item
              className="inline-flex items-center gap-1.5 text-[10.5px] font-semibold tracking-[0.01em] whitespace-nowrap"
            >
              <span className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center">
                <svg
                  aria-hidden
                  width={16}
                  height={16}
                  viewBox="0 0 16 16"
                  className="absolute inset-0 -rotate-90"
                >
                  <circle
                    cx={8}
                    cy={8}
                    r={RING_RADIUS}
                    fill="none"
                    stroke="currentColor"
                    strokeOpacity={0.3}
                    strokeWidth={1.4}
                  />
                  <circle
                    ref={ringRef}
                    cx={8}
                    cy={8}
                    r={RING_RADIUS}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.4}
                    strokeLinecap="round"
                    strokeDasharray={RING_LENGTH}
                  />
                </svg>
                {busy === "delete" ? (
                  <Loader2 size={8} className="spin" />
                ) : (
                  <Trash2 size={8} strokeWidth={2.6} />
                )}
              </span>
              {t("action.areYouSure")}
            </span>
          </button>
        )}
      </div>
    </span>
  );
}
