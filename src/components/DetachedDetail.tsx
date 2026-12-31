import { useCallback, useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { api, setLibraryDir } from "../lib/api";
import {
  closeDetachedDetailWindow,
  type DetachedDetailTarget,
} from "../lib/detailWindow";
import { refreshLoraShelfIndex } from "../lib/loraShelfIndex";
import { useLoraUpdatesSync } from "../lib/loraUpdates";
import { notifyShelfChanged, onShelfChanged } from "../lib/shelfSync";
import {
  applyTheme,
  darkVariantFromStorage,
  onSystemThemeChange,
  themeFromStorage,
} from "../lib/theme";
import type {
  CardDetail as CardDetailData,
  DarkVariant,
  LoraDetail as LoraDetailData,
  TagCount,
  Theme,
} from "../lib/types";
import { BootLoader } from "./BootLoader";
import { CardDetail } from "./CardDetail";
import { LoraDetail } from "./LoraDetail";
import { useToast } from "./Toasts";

const NOOP = () => undefined;

/**
 * Minimal host for a detached card/LoRA detail window. It skips the full shelf
 * shell entirely: only settings/library paths and the requested detail are
 * fetched, so the window opens fast and stays independent of the main shelf.
 */
export function DetachedDetail({ target }: { target: DetachedDetailTarget }) {
  const { setLang } = useI18n();
  const [ready, setReady] = useState(false);
  const [translateLang, setTranslateLang] = useState("");
  const [prefs, setPrefs] = useState<{ theme: Theme; darkVariant: DarkVariant }>(() => ({
    theme: themeFromStorage(),
    darkVariant: darkVariantFromStorage(),
  }));

  useEffect(() => {
    let alive = true;
    void Promise.all([api.getSettings(), api.getLibraryPaths()])
      .then(([settings, paths]) => {
        if (!alive) return;
        setLibraryDir(paths.data_dir);
        setLang(settings.lang);
        try {
          window.localStorage.setItem("ps-lang", settings.lang);
        } catch {
          /* storage unavailable */
        }
        const theme = settings.theme;
        const darkVariant = settings.dark_variant ?? "classic";
        setPrefs({ theme, darkVariant });
        applyTheme(theme, darkVariant);
        setTranslateLang(settings.translate_lang ?? "");
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setReady(true);
      });
    return () => {
      alive = false;
    };
  }, [setLang]);

  useEffect(() => {
    applyTheme(prefs.theme, prefs.darkVariant);
  }, [prefs]);

  useEffect(() => {
    if (prefs.theme !== "system") return;
    return onSystemThemeChange(() => applyTheme("system", prefs.darkVariant));
  }, [prefs]);

  // Settings changed in the shelf window (theme, dark variant, language) reach
  // this window through the localStorage mirror.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === "ps-theme" || e.key === "ps-dark-variant") {
        setPrefs({ theme: themeFromStorage(), darkVariant: darkVariantFromStorage() });
      }
      if (e.key === null || e.key === "ps-lang") {
        const stored = window.localStorage.getItem("ps-lang");
        if (stored === "en" || stored === "ru") setLang(stored);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [setLang]);

  // The detail panels handle their own Esc (menus / edit mode / zoom) and mark
  // the event via preventDefault, so the window only closes on an unhandled Esc.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      void closeDetachedDetailWindow();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!ready) {
    return (
      <div className="h-full w-full bg-canvas">
        <BootLoader />
      </div>
    );
  }

  return target.kind === "card" ? (
    <DetachedCard id={target.id} translateLang={translateLang} />
  ) : (
    <DetachedLora id={target.id} />
  );
}

function DetachedLoading() {
  return (
    <div className="h-full w-full bg-canvas">
      <BootLoader />
    </div>
  );
}

function DetachedMissing() {
  const { t } = useI18n();
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-4 bg-canvas px-6 text-center">
      <p className="text-[13.5px] text-muted">{t("detail.notFound")}</p>
      <button
        type="button"
        className="btn-ghost press cursor-pointer"
        onClick={() => void closeDetachedDetailWindow()}
      >
        {t("action.close")}
      </button>
    </div>
  );
}

function DetachedCard({ id, translateLang }: { id: string; translateLang: string }) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [card, setCard] = useState<CardDetailData | null>(null);
  const [suggestions, setSuggestions] = useState<TagCount[]>([]);
  const [missing, setMissing] = useState(false);
  const [promptIdx, setPromptIdx] = useState(0);
  const [promptOverride, setPromptOverride] = useState<{
    cardId: string;
    idx: number;
    text: string;
  } | null>(null);

  const load = useCallback(async () => {
    try {
      const [fresh, tags] = await Promise.all([
        api.getCard(id),
        api.listTags().catch(() => [] as TagCount[]),
      ]);
      setCard(fresh);
      setSuggestions(tags);
      setMissing(false);
    } catch {
      setMissing(true);
    }
  }, [id]);

  useEffect(() => {
    void load();
    void refreshLoraShelfIndex();
  }, [load]);

  // Edits, pin flips or deletions made in the shelf window should show up here.
  useEffect(
    () =>
      onShelfChanged((kind) => {
        if (kind === "cards") void load();
        else void refreshLoraShelfIndex();
      }),
    [load],
  );

  const close = useCallback(() => {
    void closeDetachedDetailWindow();
  }, []);

  const togglePin = useCallback(
    (cardId: string, pinned: boolean) => {
      setCard((prev) => (prev && prev.id === cardId ? { ...prev, pinned } : prev));
      void api
        .setCardPinned(cardId, pinned)
        .then(() => notifyShelfChanged("cards"))
        .catch(() => {
          setCard((prev) =>
            prev && prev.id === cardId ? { ...prev, pinned: !pinned } : prev,
          );
          toast(t("toast.error"), "error");
        });
    },
    [t, toast],
  );

  const onChanged = useCallback((fresh: CardDetailData) => {
    setCard(fresh);
    notifyShelfChanged("cards");
    void api.listTags().then(setSuggestions).catch(() => undefined);
  }, []);

  const onDeleted = useCallback(() => {
    notifyShelfChanged("cards");
    void closeDetachedDetailWindow();
  }, []);

  const importLora = useCallback(
    (url: string) => {
      const target = url.trim();
      if (!target) return;
      void (async () => {
        let staged: string[] = [];
        try {
          const preKey = await api.civitaiLoraSourceKey(target).catch(() => null);
          if (preKey) {
            const hits = await api.checkLoraDuplicates({ source_key: preKey });
            if (hits.length > 0) {
              toast(t("dup.lora.title"), "info");
              return;
            }
          }
          const res = await api.civitaiLoraImport(target);
          staged = res.images.map((img) => img.temp_path);
          const sk = res.source_key ?? preKey ?? null;
          const hits = await api.checkLoraDuplicates({
            prompt: res.name,
            source_key: sk,
          });
          if (hits.length > 0) {
            for (const p of staged) void api.discardTemp(p).catch(() => undefined);
            toast(t("dup.lora.title"), "info");
            return;
          }
          await api.createLora({
            name: res.name,
            base_model: res.base_model,
            version_name: res.version_name,
            published_at: res.published_at,
            usage_tips: res.usage_tips,
            trigger_words: res.trigger_words,
            description: res.description,
            primary_tag: res.primary_tag,
            tags: res.tags,
            images: staged,
            source_key: sk,
          });
          staged = [];
          void refreshLoraShelfIndex();
          notifyShelfChanged("loras");
          toast(t("browse.toast.addedLora"));
        } catch {
          for (const p of staged) void api.discardTemp(p).catch(() => undefined);
          toast(t("toast.error"), "error");
        }
      })();
    },
    [t, toast],
  );

  const openModelInApp = useCallback(
    (url: string) => {
      void api.openUrl(url).catch(() => toast(t("toast.error"), "error"));
    },
    [t, toast],
  );

  if (missing) return <DetachedMissing />;
  if (!card) return <DetachedLoading />;

  return (
    <div className="h-full w-full">
      <CardDetail
        card={card}
        pinned={card.pinned}
        onTogglePin={togglePin}
        promptIdx={promptIdx}
        onPromptIdxChange={setPromptIdx}
        promptOverride={promptOverride}
        onPromptOverride={setPromptOverride}
        translateLang={translateLang}
        onOpenSettings={NOOP}
        suggestions={suggestions}
        onImportLora={importLora}
        onOpenModelInApp={openModelInApp}
        hasPrev={false}
        hasNext={false}
        onPrev={NOOP}
        onNext={NOOP}
        onClose={close}
        onChanged={onChanged}
        onDeleted={onDeleted}
        detached
      />
    </div>
  );
}

function DetachedLora({ id }: { id: string }) {
  const { t } = useI18n();
  const { toast } = useToast();
  useLoraUpdatesSync();
  const [lora, setLora] = useState<LoraDetailData | null>(null);
  const [suggestions, setSuggestions] = useState<TagCount[]>([]);
  const [missing, setMissing] = useState(false);

  const load = useCallback(async () => {
    try {
      const [fresh, tags] = await Promise.all([
        api.getLora(id),
        api.listLoraTags().catch(() => [] as TagCount[]),
      ]);
      setLora(fresh);
      setSuggestions(tags);
      setMissing(false);
    } catch {
      setMissing(true);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(
    () =>
      onShelfChanged((kind) => {
        if (kind === "loras") void load();
      }),
    [load],
  );

  const close = useCallback(() => {
    void closeDetachedDetailWindow();
  }, []);

  const togglePin = useCallback(
    (loraId: string, pinned: boolean) => {
      setLora((prev) => (prev && prev.id === loraId ? { ...prev, pinned } : prev));
      void api
        .setLoraPinned(loraId, pinned)
        .then(() => notifyShelfChanged("loras"))
        .catch(() => {
          setLora((prev) =>
            prev && prev.id === loraId ? { ...prev, pinned: !pinned } : prev,
          );
          toast(t("toast.error"), "error");
        });
    },
    [t, toast],
  );

  const onChanged = useCallback((fresh: LoraDetailData) => {
    setLora(fresh);
    void refreshLoraShelfIndex();
    notifyShelfChanged("loras");
    void api.listLoraTags().then(setSuggestions).catch(() => undefined);
  }, []);

  const onDeleted = useCallback(() => {
    notifyShelfChanged("loras");
    void closeDetachedDetailWindow();
  }, []);

  const openModelInApp = useCallback(
    (url: string) => {
      void api.openUrl(url).catch(() => toast(t("toast.error"), "error"));
    },
    [t, toast],
  );

  if (missing) return <DetachedMissing />;
  if (!lora) return <DetachedLoading />;

  return (
    <div className="h-full w-full">
      <LoraDetail
        lora={lora}
        pinned={lora.pinned}
        onTogglePin={togglePin}
        suggestions={suggestions}
        hasPrev={false}
        hasNext={false}
        onPrev={NOOP}
        onNext={NOOP}
        onClose={close}
        onChanged={onChanged}
        onDeleted={onDeleted}
        onOpenModelInApp={openModelInApp}
        detached
      />
    </div>
  );
}
