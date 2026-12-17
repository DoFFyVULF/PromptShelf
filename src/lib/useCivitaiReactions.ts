import { useCallback, useState } from "react";
import { useI18n } from "../i18n";
import { useToast } from "../components/Toasts";
import {
  accountApi,
  accountErrorKind,
  type BuzzReaction,
  type ReactionEntity,
} from "./civitaiAccount";
import type { BrowseDomain } from "./civitaiBrowse";

/** Shared reaction state for Explore and the in-shelf model card: the map is
 *  keyed `image:<id>` so both surfaces agree on what is pressed. */
export function useCivitaiReactions(domain: BrowseDomain) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [reactions, setReactions] = useState<Record<string, BuzzReaction | null>>({});
  const [reactionBusy, setReactionBusy] = useState<Record<string, boolean>>({});
  const [heartDeltas, setHeartDeltas] = useState<Record<string, number>>({});

  const react = useCallback(
    async (entityType: ReactionEntity, entityId: number, reaction: BuzzReaction) => {
      const key = `${entityType}:${entityId}`;
      if (reactionBusy[key]) return;
      const previous = reactions[key] ?? null;
      setReactionBusy((prev) => ({ ...prev, [key]: true }));
      try {
        const result = await accountApi.toggleReaction(
          domain,
          entityId,
          entityType,
          reaction,
        );
        const next: BuzzReaction | null =
          result.active != null
            ? result.active
              ? reaction
              : null
            : previous === reaction
              ? null
              : reaction;
        setReactions((prev) => ({ ...prev, [key]: next }));
        if (next !== previous) {
          setHeartDeltas((prev) => {
            const diff =
              (next === "Heart" ? 1 : 0) - (previous === "Heart" ? 1 : 0);
            if (diff === 0) return prev;
            return { ...prev, [key]: (prev[key] ?? 0) + diff };
          });
        }
        if (result.buzz != null && result.buzz > 0) {
          toast(t("account.reaction.earned", { n: result.buzz }));
        } else if (next === null) {
          toast(t("account.reaction.removed"), "info");
        } else {
          toast(t("account.reaction.done"));
        }
      } catch (e) {
        const kind = accountErrorKind(e);
        const text =
          kind === "noToken"
            ? t("account.reaction.noToken")
            : kind === "scope"
              ? t("account.reaction.scope")
              : kind === "rate"
                ? t("account.reaction.rate")
                : t("account.reaction.error");
        toast(text, "error");
      } finally {
        setReactionBusy((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    },
    [domain, reactionBusy, reactions, t, toast],
  );

  return { reactions, reactionBusy, heartDeltas, react } as const;
}
