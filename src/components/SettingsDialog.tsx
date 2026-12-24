import { useCallback, useEffect, useRef, useState, type CSSProperties, type FocusEvent, type MouseEvent } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { getVersion } from "@tauri-apps/api/app";
import { Download, Upload, FolderOpen, Loader2, Pencil, RotateCcw, Trash2, FolderUp, RefreshCw, Sun, Moon, Monitor } from "lucide-react";
import { save as saveFileDialog, open as openFileDialog, message } from "@tauri-apps/plugin-dialog";
import { relaunch } from "@tauri-apps/plugin-process";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type { UpdateAvailability } from "../lib/useUpdateCheck";
import type { AppSettings, CardStyle, DarkVariant, Lang, LibraryPaths, Theme } from "../lib/types";
import { TRANSLATE_LANGUAGES } from "../lib/translateLanguages";
import { CARD_SIZE_DEFAULT, CARD_SIZE_MAX, CARD_SIZE_MIN, CARD_SIZE_STEP, clampCardSize } from "../lib/cardSize";
import { CardStylePicker } from "./CardStylePicker";
import { Dialog } from "./Dialog";
import { useToast } from "./Toasts";
import { SegmentedControl } from "./SegmentedControl";
import { RollingNumber } from "./RollingNumber";
import { UpdateDialog } from "./UpdateDialog";

interface SettingsDialogProps {
  open: boolean;
  settings: AppSettings;
  paths: LibraryPaths | null;
  lang: Lang;
  onLang: (l: Lang) => void;
  theme: Theme;
  onTheme: (t: Theme) => void;
  darkVariant: DarkVariant;
  onDarkVariant: (v: DarkVariant) => void;
  cardStyle: CardStyle;
  onCardStyle: (v: CardStyle) => void;
  cardSize: number;
  onCardSize: (v: number) => void;
  smoothScroll: boolean;
  onSmoothScroll: (v: boolean) => void;
  onClose: () => void;
  onSaved: (s: AppSettings) => void;
  onImported: () => void;
  /** Version pending in the update source, even after the user dismissed the
   * header badge — the settings section is the quiet reminder. */
  updateVersion: string | null;
  onUpdateOpen: () => void;
  onUpdateDismissed: () => void;
  onUpdateFound: (a: UpdateAvailability) => void;
  /** Section to reveal on open (translation setup bubble, Civitai API key,
   *  ComfyUI downloads folder). */
  focusSection?: "translation" | "civitai" | "downloads" | null;
}

/** A soft checkbox: the box fills with ink and the checkmark draws itself,
 * instead of the hard native accent swap. Rendered as a quiet row — the
 * surrounding card provides the frame. */
function FancyCheckbox({ checked, onChange, label, hint }: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  hint: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="flex w-full cursor-pointer items-start gap-3 px-4 py-3.5 text-left transition-colors hover:bg-parchment/60"
    >
      <span
        className={`mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[6px] border transition-colors duration-200 ${
          checked ? "border-ink bg-ink" : "border-line-active bg-transparent"
        }`}
      >
        <svg viewBox="0 0 12 12" className="h-3 w-3 text-on-ink" aria-hidden>
          <motion.path
            d="M2.2 6.4 L4.8 9 L9.8 3.2"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.8}
            strokeLinecap="round"
            strokeLinejoin="round"
            initial={false}
            animate={{ pathLength: checked ? 1 : 0, opacity: checked ? 1 : 0 }}
            transition={{ duration: checked ? 0.28 : 0.16, ease: [0.32, 0.72, 0, 1] }}
          />
        </svg>
      </span>
      <span>
        <span className="block text-[13.5px] font-medium text-ink">{label}</span>
        <span className="mt-0.5 block text-[11.5px] text-faint">{hint}</span>
      </span>
    </button>
  );
}

export function SettingsDialog({ open, settings, paths, lang, onLang, theme, onTheme, darkVariant, onDarkVariant, cardStyle, onCardStyle, cardSize, onCardSize, smoothScroll, onSmoothScroll, onClose, onSaved, onImported, updateVersion, onUpdateOpen, onUpdateDismissed, onUpdateFound, focusSection }: SettingsDialogProps) {
  const { t } = useI18n();
  const { toast } = useToast();
  const reducedMotion = useReducedMotion();

  const [draft, setDraft] = useState<AppSettings>(settings);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [version, setVersion] = useState("");
  const translationRef = useRef<HTMLElement>(null);
  const [translationFlash, setTranslationFlash] = useState(false);
  const civitaiRef = useRef<HTMLElement>(null);
  const [civitaiFlash, setCivitaiFlash] = useState(false);
  const downloadsRef = useRef<HTMLElement>(null);
  const [downloadsFlash, setDownloadsFlash] = useState(false);
  const [darkHover, setDarkHover] = useState(false);
  const darkHoverRef = useRef<HTMLDivElement>(null);
  const darkCloseTimer = useRef<number | null>(null);

  useEffect(() => {
    getVersion().then(setVersion).catch(() => undefined);
  }, []);
  // API key: the stored value never reaches the webview, so this field is
  // write-only — it starts empty and only saves when the user commits a value.
  const [keyEditing, setKeyEditing] = useState(false);
  const [keyInput, setKeyInput] = useState("");
  const keyCancelRef = useRef(false);
  const keyInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setDraft(settings);
      setKeyEditing(false);
      setKeyInput("");
      keyCancelRef.current = false;
    }
  }, [open, settings]);

  useEffect(
    () => () => {
      if (darkCloseTimer.current !== null) window.clearTimeout(darkCloseTimer.current);
    },
    [],
  );

  // Theme and card-style switches are applied live from the header control,
  // so keep the draft's copy in step before a later Save writes all settings
  // at once.
  useEffect(() => {
    setDraft((d) => ({
      ...d,
      theme,
      dark_variant: darkVariant,
      card_style: cardStyle,
      card_size: cardSize,
      smooth_scroll: smoothScroll,
    }));
  }, [theme, darkVariant, cardStyle, cardSize, smoothScroll]);

  // Deep links into one section (the card's translation setup bubble, the
  // Civitai account dialog's "add key" CTA): scroll the row into view once
  // the panel has its final height, then let a single soft ring fade out —
  // a pointer, not a permanent highlight.
  useEffect(() => {
    const targets = {
      translation: { ref: translationRef, flash: setTranslationFlash },
      civitai: { ref: civitaiRef, flash: setCivitaiFlash },
      downloads: { ref: downloadsRef, flash: setDownloadsFlash },
    } as const;
    if (!open || focusSection == null) {
      setTranslationFlash(false);
      setCivitaiFlash(false);
      setDownloadsFlash(false);
      return;
    }
    const { ref, flash } = targets[focusSection];
    const scroll = window.setTimeout(() => {
      ref.current?.scrollIntoView({ block: "center", behavior: "smooth" });
      flash(true);
    }, 70);
    const clear = window.setTimeout(() => flash(false), 1900);
    return () => {
      window.clearTimeout(scroll);
      window.clearTimeout(clear);
    };
  }, [open, focusSection]);

  const save = useCallback(
    async (next: AppSettings, apiKey?: string) => {
      setSaving(true);
      try {
        const s = await api.setSettings({
          max_side: next.max_side,
          quality: next.quality,
          format: next.format,
          originals: next.originals,
          thumbs: next.thumbs,
          theme: next.theme,
          dark_variant: next.dark_variant,
          card_style: next.card_style,
          card_size: next.card_size,
          smooth_scroll: next.smooth_scroll ?? false,
          ...(apiKey !== undefined ? { civitai_api_key: apiKey } : {}),
          lora_previews: next.lora_previews,
          update_auto_check: next.update_auto_check,
          translate_lang: next.translate_lang ?? "",
          comfyui_models_dir: next.comfyui_models_dir ?? "",
          auto_add_lora: next.auto_add_lora ?? true
        });
        onSaved(s);
        toast(t("toast.settingsSaved"));
      } catch {
        toast(t("toast.error"), "error");
      } finally {
        setSaving(false);
      }
    },
    [onSaved, t, toast]
  );

  const update = useCallback(
    (patch: Partial<AppSettings>) => {
      const next = { ...draft, ...patch };
      setDraft(next);
      void save(next);
    },
    [draft, save]
  );

  const startKeyEdit = useCallback(() => {
    keyCancelRef.current = false;
    setKeyInput("");
    setKeyEditing(true);
    window.setTimeout(() => keyInputRef.current?.focus(), 30);
  }, []);

  const commitKey = useCallback(() => {
    if (keyCancelRef.current) {
      keyCancelRef.current = false;
      return;
    }
    const value = keyInput.trim();
    setKeyEditing(false);
    setKeyInput("");
    // An empty input is treated as "cancel": the stored key stays untouched.
    if (!value) return;
    void save(draft, value);
  }, [draft, keyInput, save]);

  const cancelKeyEdit = useCallback(() => {
    keyCancelRef.current = true;
    setKeyInput("");
    setKeyEditing(false);
  }, []);

  const removeKey = useCallback(() => {
    void save(draft, "");
  }, [draft, save]);

  const pickComfyDir = useCallback(async () => {
    try {
      const picked = await openFileDialog({
        title: t("settings.downloads.folder.pick"),
        directory: true,
        multiple: false
      });
      if (!picked || typeof picked !== "string") return;
      const next = { ...draft, comfyui_models_dir: picked.trim() };
      setDraft(next);
      void save(next);
    } catch {
      toast(t("toast.error"), "error");
    }
  }, [draft, save, t, toast]);

  const doExport = useCallback(async () => {
    try {
      const path = await saveFileDialog({
        title: t("settings.exportTitle"),
        defaultPath: `promptshelf-${new Date().toISOString().slice(0, 10)}.promptshelf`,
        filters: [{ name: "PromptShelf", extensions: ["promptshelf", "zip"] }]
      });
      if (!path) return;
      setBusy(true);
      await api.exportLibrary(path);
      toast(t("toast.exported"));
    } catch {
      toast(t("toast.error"), "error");
    } finally {
      setBusy(false);
    }
  }, [t, toast]);

  const doImport = useCallback(async () => {
    try {
      const picked = await openFileDialog({
        title: t("settings.importTitle"),
        multiple: false,
        filters: [{ name: "PromptShelf", extensions: ["promptshelf", "zip"] }]
      });
      if (!picked || typeof picked !== "string") return;

      const yes = await message(t("settings.importConfirm"), {
        title: t("settings.importTitle"),
        kind: "warning",
        okLabel: t("settings.import")
      });
      if (!yes) return;

      setBusy(true);
      await api.importLibrary(picked);
      toast(t("toast.imported"));
      onImported();
      onClose();
    } catch {
      toast(t("toast.error"), "error");
    } finally {
      setBusy(false);
    }
  }, [onClose, onImported, t, toast]);

  const doMove = useCallback(async () => {
    try {
      const picked = await openFileDialog({
        title: t("settings.location.change"),
        directory: true,
        multiple: false
      });
      if (!picked || typeof picked !== "string") return;
      const dir = picked.trim();
      // A folder that already holds library.db is an existing library: connect
      // it instead of copying the current one over it.
      const found = await api.inspectLibraryDir(dir);
      const yes = await message(
        found.library
          ? t("settings.location.adoptConfirm", { cards: found.cards, loras: found.loras })
          : t("settings.location.copyConfirm"),
        {
          title: t("settings.location.change"),
          kind: found.library ? "info" : "warning",
          okLabel: t(found.library ? "settings.location.adopt" : "settings.location.change")
        }
      );
      if (!yes) return;
      setMoving(true);
      const mode = await api.moveLibrary(dir);
      toast(t(mode === "adopted" ? "settings.location.adopted" : "settings.location.moved"));
      // Apply on the next start: everything (db, images, asset paths) reads
      // the library from the manifest-resolved dir.
      window.setTimeout(() => {
        void relaunch().catch(() => undefined);
      }, 900);
    } catch (e) {
      toast(
        t(String(e).includes("LIBRARY_INVALID") ? "settings.location.invalid" : "settings.location.moveError"),
        "error"
      );
    } finally {
      setMoving(false);
    }
  }, [t, toast]);

  // Hovering the moon reveals the night-palette slider; focus opens it too so
  // the same control is reachable from the keyboard. The timer and the bridge
  // below keep the popover alive while the pointer crosses the small gap.
  const openDark = () => {
    if (darkCloseTimer.current !== null) {
      window.clearTimeout(darkCloseTimer.current);
      darkCloseTimer.current = null;
    }
    setDarkHover(true);
  };
  const closeDark = () => {
    if (darkCloseTimer.current !== null) window.clearTimeout(darkCloseTimer.current);
    darkCloseTimer.current = window.setTimeout(() => {
      darkCloseTimer.current = null;
      setDarkHover(false);
    }, 180);
  };
  const trackDarkHover = (e: MouseEvent | FocusEvent) => {
    const target = e.target as HTMLElement;
    if (!darkHoverRef.current?.contains(target)) return;
    if (target.closest("[data-dark-popover], [data-dark-bridge]")) {
      openDark();
      return;
    }
    if (
      target.closest("button")?.getAttribute("aria-label") === t("settings.theme.dark")
    ) {
      openDark();
    } else {
      closeDark();
    }
  };

  return (
    <Dialog open={open} onClose={onClose} labelledBy="settings-title" width={580}>
      <div className="flex items-center justify-between px-7 pt-6 pb-1">
        <h2 id="settings-title" className="t-display text-[19px] text-ink">
          {t("settings.title")}
        </h2>
        {saving && <Loader2 size={14} className="spin text-faint" />}
      </div>

      <div className="max-h-[70vh] space-y-7 overflow-y-auto px-7 pt-3 pb-2">
        <section>
          <h3 className="t-section">{t("settings.general")}</h3>
          <div className="mt-3 space-y-4">
            <div className="grid grid-cols-[1fr_150px] items-center gap-4">
              <div>
                <label className="block text-[13.5px] font-medium text-ink">{t("settings.theme")}</label>
                <p className="mt-0.5 text-[11.5px] text-faint">{t("settings.theme.hint")}</p>
              </div>
              <div
                ref={darkHoverRef}
                className="relative justify-self-end"
                onMouseOver={trackDarkHover}
                onMouseLeave={closeDark}
                onFocusCapture={trackDarkHover}
              >
                <SegmentedControl
                  id="theme"
                  ariaLabel={t("settings.theme")}
                  value={theme}
                  onChange={(v) => onTheme(v as Theme)}
                  options={[
                    {
                      value: "light",
                      label: t("settings.theme.light"),
                      className: "w-9",
                      // the sun rolls back up, like a sunrise
                      enter: { rotate: -120, scale: 0.55, opacity: 0 },
                      content: <Sun size={14} strokeWidth={2} />
                    },
                    {
                      value: "dark",
                      label: t("settings.theme.dark"),
                      className: "w-9",
                      // the moon rolls in the opposite direction
                      enter: { rotate: 120, scale: 0.55, opacity: 0 },
                      content: <Moon size={14} strokeWidth={2} />
                    },
                    {
                      value: "system",
                      label: t("settings.theme.system"),
                      className: "w-9",
                      enter: { y: 9, scale: 0.55, opacity: 0 },
                      content: <Monitor size={14} strokeWidth={2} />
                    }
                  ]}
                />

                <AnimatePresence>
                  {darkHover && (
                    <>
                      <div
                        data-dark-bridge
                        aria-hidden
                        className="absolute top-full right-0 h-[10px] w-[246px]"
                      />
                      <motion.div
                        data-dark-popover
                        initial={{ opacity: 0, y: -6, scale: 0.97 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: -4, scale: 0.98 }}
                        transition={{ duration: 0.18, ease: [0.32, 0.72, 0, 1] }}
                        className="absolute top-[calc(100%+10px)] right-0 z-30 w-[246px] rounded-[16px] border border-hairline bg-card/95 p-3 shadow-panel backdrop-blur-xl"
                      >
                      <div className="mb-2.5 flex items-center justify-between gap-2">
                        <span className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-faint">
                          {t("settings.darkVariant")}
                        </span>
                        <span className="text-[10.5px] text-faint">
                          {darkVariant === "gallery"
                            ? t("settings.darkVariant.gallery")
                            : t("settings.darkVariant.classic")}
                        </span>
                      </div>

                      <div
                        role="radiogroup"
                        aria-label={t("settings.darkVariant")}
                        className="relative flex rounded-full border border-hairline bg-canvas/60 p-0.5"
                      >
                        {(["classic", "gallery"] as DarkVariant[]).map((v) => {
                          const active = darkVariant === v;
                          return (
                            <button
                              key={v}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              onClick={() => onDarkVariant(v)}
                              className="relative z-0 flex h-7 flex-1 cursor-pointer items-center justify-center rounded-full"
                            >
                              {active && (
                                <motion.span
                                  layoutId="dark-variant-knob"
                                  transition={{ type: "spring", stiffness: 420, damping: 32 }}
                                  className="absolute inset-0 rounded-full bg-ink"
                                />
                              )}
                              <span
                                className={`relative z-10 text-[11.5px] font-medium ${
                                  active ? "text-on-ink" : "text-muted"
                                }`}
                              >
                                {t(
                                  v === "gallery"
                                    ? "settings.darkVariant.gallery"
                                    : "settings.darkVariant.classic",
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>

                      <div className="mt-2.5 grid grid-cols-2 gap-2">
                        {(["classic", "gallery"] as DarkVariant[]).map((v) => (
                          <button
                            key={v}
                            type="button"
                            onClick={() => onDarkVariant(v)}
                            className={`rounded-[10px] border p-1.5 text-left transition-colors ${
                              darkVariant === v
                                ? "border-line-active"
                                : "border-hairline hover:border-line-hover"
                            }`}
                          >
                            <span className="flex h-4 overflow-hidden rounded-[5px]">
                              <span
                                className="flex-1"
                                style={{ background: v === "gallery" ? "#0b0b0d" : "#19191b" }}
                              />
                              <span
                                className="flex-1"
                                style={{ background: v === "gallery" ? "#17171a" : "#272729" }}
                              />
                            </span>
                            <span className="mt-1 block text-[10px] text-muted">
                              {v === "gallery"
                                ? t("settings.darkVariant.gallery")
                                : t("settings.darkVariant.classic")}
                            </span>
                          </button>
                        ))}
                      </div>
                      <p className="mt-2 text-[10.5px] leading-snug text-faint">
                        {t("settings.darkVariant.hint")}
                      </p>
                    </motion.div>
                    </>
                  )}
                </AnimatePresence>
              </div>
            </div>

            <div className="grid grid-cols-[1fr_150px] items-center gap-4">
              <div>
                <label className="block text-[13.5px] font-medium text-ink">{t("settings.language")}</label>
                <p className="mt-0.5 text-[11.5px] text-faint">{t("settings.language.hint")}</p>
              </div>
              <div className="justify-self-end">
                <SegmentedControl
                  id="lang"
                  ariaLabel={t("nav.language")}
                  value={lang}
                  onChange={(v) => onLang(v as Lang)}
                  options={(["en", "ru"] as const).map((l) => ({
                    value: l,
                    label: l.toUpperCase(),
                    // the letters flip over, like a split-flap departures board
                    enter: { rotateX: -82, y: 2, scale: 0.9, opacity: 0, transformPerspective: 420 },
                    content: (
                      <span className="text-[11.5px] font-semibold tracking-wide">{l === "en" ? "EN" : "РУ"}</span>
                    )
                  }))}
                />
              </div>
            </div>

            {/* Card language: both shelves, one switch. The minis are the
                label, so the choice reads at a glance instead of in words. */}
            <div className="pt-1">
              <label className="block text-[13.5px] font-medium text-ink">
                {t("settings.cardStyle")}
              </label>
              <p className="mt-0.5 mb-2.5 text-[11.5px] text-faint">
                {t("settings.cardStyle.hint")}
              </p>
              <CardStylePicker value={cardStyle} onChange={onCardStyle} />
            </div>

            <AnimatePresence initial={false}>
              {cardStyle === "explore" && (
                <motion.div
                  key="explore-card-size"
                  initial={reducedMotion ? false : { opacity: 0, y: -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
                  transition={{
                    duration: reducedMotion ? 0 : 0.2,
                    ease: [0.32, 0.72, 0, 1],
                  }}
                  className="rounded-xl border border-hairline bg-card px-4 pt-3.5 pb-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <label htmlFor="settings-card-size" className="block text-[13.5px] font-medium text-ink">
                        {t("settings.cardSize")}
                      </label>
                      <p className="mt-0.5 text-[11.5px] leading-snug text-faint">
                        {t("settings.cardSize.hint")}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                      <output
                        htmlFor="settings-card-size"
                        className="flex min-w-[58px] items-center justify-center rounded-full bg-parchment px-2.5 py-1 text-[11.5px] font-medium tabular-nums text-body"
                      >
                        {cardSize} px
                      </output>
                      <span className="flex h-7 w-7 shrink-0 items-center justify-end">
                        {cardSize !== CARD_SIZE_DEFAULT && (
                          <button
                            type="button"
                            className="press flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-faint transition-colors hover:bg-parchment hover:text-ink"
                            aria-label={t("settings.cardSize.reset")}
                            title={t("settings.cardSize.reset")}
                            onClick={() => {
                              onCardSize(CARD_SIZE_DEFAULT);
                            }}
                          >
                            <RotateCcw size={12.5} strokeWidth={2} />
                          </button>
                        )}
                      </span>
                    </div>
                  </div>

                  <div className="mt-3">
                    <input
                      id="settings-card-size"
                      type="range"
                      className="range card-size-range"
                      min={CARD_SIZE_MIN}
                      max={CARD_SIZE_MAX}
                      step={CARD_SIZE_STEP}
                      value={cardSize}
                      aria-valuetext={`${cardSize} px`}
                      style={
                        {
                          "--range-progress": `${((cardSize - CARD_SIZE_MIN) / (CARD_SIZE_MAX - CARD_SIZE_MIN)) * 100}%`,
                        } as CSSProperties
                      }
                      onChange={(e) => onCardSize(clampCardSize(Number(e.target.value)))}
                    />
                    <div className="mt-1 flex items-center justify-between text-[10.5px] text-faint" aria-hidden>
                      <span>{t("settings.cardSize.compact")}</span>
                      <span>{t("settings.cardSize.large")}</span>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            <div className="overflow-hidden rounded-xl border border-hairline bg-card">
              <FancyCheckbox
                checked={smoothScroll}
                onChange={(v) => {
                  setDraft((d) => ({ ...d, smooth_scroll: v }));
                  onSmoothScroll(v);
                }}
                label={t("settings.smoothScroll")}
                hint={t("settings.smoothScroll.hint")}
              />
            </div>
          </div>
        </section>

        <section
          ref={translationRef}
          className={`-mx-2 rounded-xl px-2 py-2 ring-1 transition-all duration-500 ${
            translationFlash ? "bg-action/[0.05] ring-action/25" : "bg-transparent ring-transparent"
          }`}
        >
          <h3 className="t-section">{t("settings.translation")}</h3>
          <div className="mt-3 space-y-2">
            <div className="grid grid-cols-[1fr_150px] items-center gap-4">
              <div>
                <label className="block text-[13.5px] font-medium text-ink" htmlFor="settings-translate-lang">
                  {t("settings.translation.target")}
                </label>
                <p className="mt-0.5 text-[11.5px] text-faint">{t("settings.translation.target.hint")}</p>
              </div>
              <select
                id="settings-translate-lang"
                className="field"
                value={draft.translate_lang ?? ""}
                onChange={(e) => update({ translate_lang: e.target.value })}
              >
                <option value="">{t("settings.translation.notSet")}</option>
                {TRANSLATE_LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.native}
                  </option>
                ))}
              </select>
            </div>
            <p className="text-[11.5px] text-faint">{t("settings.translation.note")}</p>
          </div>
        </section>

        <section>
          <h3 className="t-section">{t("settings.images")}</h3>
          <div className="mt-3 space-y-4">
            <div className="grid grid-cols-[1fr_150px] items-center gap-4">
              <div>
                <label className="block text-[13.5px] font-medium text-ink">{t("settings.maxSide")}</label>
                <p className="mt-0.5 text-[11.5px] text-faint">{t("settings.maxSide.hint")}</p>
              </div>
              <select
                className="field"
                value={draft.max_side}
                onChange={(e) => update({ max_side: Number(e.target.value) })}
              >
                {[800, 1024, 1200, 1600, 2048, 2560].map((v) => (
                  <option key={v} value={v}>
                    {v} px
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-[1fr_150px] items-center gap-4">
              <div>
                <label className="block text-[13.5px] font-medium text-ink">
                  {t("settings.quality")}
                  <span className="ml-2 text-[12px] font-normal text-faint">
                    <RollingNumber value={draft.quality} />
                  </span>
                </label>
                <input
                  type="range"
                  className="range mt-2.5"
                  min={40}
                  max={100}
                  step={5}
                  value={draft.quality}
                  onChange={(e) => setDraft({ ...draft, quality: Number(e.target.value) })}
                  onMouseUp={() => save(draft)}
                  onTouchEnd={() => save(draft)}
                  onKeyUp={() => save(draft)}
                />
              </div>
              <div className="justify-self-end">
                <SegmentedControl
                  id="format"
                  ariaLabel={t("settings.quality")}
                  value={draft.format}
                  onChange={(v) => update({ format: v as AppSettings["format"] })}
                  options={(["jpeg", "webp"] as const).map((f) => ({
                    value: f,
                    label: f.toUpperCase(),
                    // a quick pop, like a camera shutter picking its film
                    enter: { scale: 0.45, opacity: 0 },
                    content: (
                      <span className="text-[11.5px] font-semibold tracking-wide">{f.toUpperCase()}</span>
                    )
                  }))}
                />
              </div>
            </div>

            <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-hairline bg-card px-4 py-3 transition-colors hover:border-line-hover">
              <input
                type="checkbox"
                checked={draft.originals}
                onChange={(e) => update({ originals: e.target.checked })}
                className="mt-0.5 h-4 w-4 cursor-pointer accent-ink"
              />
              <span>
                <span className="block text-[13.5px] font-medium text-ink">{t("settings.originals")}</span>
                <span className="mt-0.5 block text-[11.5px] text-faint">{t("settings.originals.hint")}</span>
              </span>
            </label>

            <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-hairline bg-card px-4 py-3 transition-colors hover:border-line-hover">
              <input
                type="checkbox"
                checked={!draft.thumbs}
                onChange={(e) => update({ thumbs: !e.target.checked })}
                className="mt-0.5 h-4 w-4 cursor-pointer accent-ink"
              />
              <span>
                <span className="block text-[13.5px] font-medium text-ink">{t("settings.thumbs")}</span>
                <span className="mt-0.5 block text-[11.5px] text-faint">{t("settings.thumbs.hint")}</span>
              </span>
            </label>

            <div className="grid grid-cols-[1fr_150px] items-center gap-4">
              <div>
                <label className="block text-[13.5px] font-medium text-ink">{t("settings.loraPreviews")}</label>
                <p className="mt-0.5 text-[11.5px] text-faint">{t("settings.loraPreviews.hint")}</p>
              </div>
              <select
                className="field"
                value={draft.lora_previews ?? 0}
                onChange={(e) => update({ lora_previews: Number(e.target.value) })}
              >
                <option value={0}>{t("settings.loraPreviews.all")}</option>
                {[1, 2, 3, 4, 6, 8, 12].map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </div>

            <p className="text-[11.5px] text-faint">{t("settings.applyNote")}</p>
          </div>
        </section>

        <section
          ref={civitaiRef}
          className={`-mx-2 rounded-xl px-2 py-2 ring-1 transition-all duration-500 ${
            civitaiFlash ? "bg-action/[0.05] ring-action/25" : "bg-transparent ring-transparent"
          }`}
        >
          <h3 className="t-section">{t("settings.civitai")}</h3>
          <div className="mt-3 space-y-2">
            <label className="block text-[13.5px] font-medium text-ink" htmlFor="settings-civitai-key">
              {t("settings.civitaiKey")}
            </label>
            <div className="flex items-center gap-2">
              {keyEditing ? (
                <div className="min-w-0 flex-1">
                  <input
                    ref={keyInputRef}
                    id="settings-civitai-key"
                    type="text"
                    value={keyInput}
                    onChange={(e) => setKeyInput(e.target.value)}
                    onBlur={commitKey}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        e.currentTarget.blur();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        cancelKeyEdit();
                      }
                    }}
                    placeholder={t("settings.civitaiKey.placeholder")}
                    spellCheck={false}
                    autoComplete="off"
                    className="field select-text font-mono text-[12px]"
                  />
                </div>
              ) : (
                <>
                  <code className="min-w-0 flex-1 truncate rounded-lg bg-parchment px-3 py-2 font-mono text-[11.5px] text-muted select-text">
                    {draft.civitai_api_key_set ? (
                      "••••••••••"
                    ) : (
                      <span className="text-faint">{t("settings.civitaiKey.empty")}</span>
                    )}
                  </code>
                  {draft.civitai_api_key_set && (
                    <button
                      type="button"
                      className="btn-icon press shrink-0 cursor-pointer"
                      aria-label={t("settings.civitaiKey.remove")}
                      title={t("settings.civitaiKey.remove")}
                      onClick={removeKey}
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-icon press shrink-0 cursor-pointer"
                    aria-label={t("settings.civitaiKey.edit")}
                    title={t("settings.civitaiKey.edit")}
                    onClick={startKeyEdit}
                  >
                    <Pencil size={16} />
                  </button>
                </>
              )}
            </div>
            <p className="text-[11.5px] text-faint">{t("settings.civitaiKey.hint")}</p>
          </div>
        </section>

        <section
          ref={downloadsRef}
          className={`-mx-2 rounded-xl px-2 py-2 ring-1 transition-all duration-500 ${
            downloadsFlash ? "bg-action/[0.05] ring-action/25" : "bg-transparent ring-transparent"
          }`}
        >
          <h3 className="t-section">{t("settings.downloads")}</h3>
          <div className="mt-3 space-y-3">
            <div>
              <label className="block text-[13.5px] font-medium text-ink">
                {t("settings.downloads.folder")}
              </label>
              <div className="mt-1.5 flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded-lg bg-parchment px-3 py-2 font-mono text-[11.5px] text-muted select-text">
                  {draft.comfyui_models_dir?.trim() ? (
                    draft.comfyui_models_dir
                  ) : (
                    <span className="text-faint">{t("settings.downloads.folder.empty")}</span>
                  )}
                </code>
                <button
                  type="button"
                  className="btn-icon press shrink-0 cursor-pointer"
                  aria-label={t("settings.downloads.folder.pick")}
                  title={t("settings.downloads.folder.pick")}
                  onClick={() => void pickComfyDir()}
                >
                  <FolderUp size={15} />
                </button>
                {draft.comfyui_models_dir?.trim() && (
                  <button
                    type="button"
                    className="btn-icon press shrink-0 cursor-pointer"
                    aria-label={t("settings.reveal")}
                    title={t("settings.reveal")}
                    onClick={() => api.revealFile(draft.comfyui_models_dir)}
                  >
                    <FolderOpen size={15} />
                  </button>
                )}
              </div>
              <p className="mt-1.5 text-[11.5px] text-faint">{t("settings.downloads.folder.hint")}</p>
            </div>
          </div>
          <div className="mt-3 overflow-hidden rounded-xl border border-hairline bg-card">
            <FancyCheckbox
              checked={draft.auto_add_lora ?? true}
              onChange={(v) => update({ auto_add_lora: v })}
              label={t("settings.downloads.autoAddLora")}
              hint={t("settings.downloads.autoAddLora.hint")}
            />
          </div>
        </section>

        <section>
          <h3 className="t-section">{t("settings.storage")}</h3>
          <div className="mt-3 space-y-3">
            <div>
              <label className="block text-[13.5px] font-medium text-ink">{t("settings.location")}</label>
              <div className="mt-1.5 flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded-lg bg-parchment px-3 py-2 font-mono text-[11.5px] text-muted select-text">
                  {paths?.data_dir ?? "…"}
                </code>
                <button
                  type="button"
                  className="btn-icon press shrink-0 cursor-pointer"
                  aria-label={t("settings.location.change")}
                  title={t("settings.location.change")}
                  disabled={moving}
                  onClick={doMove}
                >
                  {moving ? <Loader2 size={15} className="spin" /> : <FolderUp size={15} />}
                </button>
                <button
                  type="button"
                  className="btn-icon press shrink-0 cursor-pointer"
                  aria-label={t("settings.reveal")}
                  title={t("settings.reveal")}
                  onClick={() => paths && api.revealFile(paths.data_dir)}
                >
                  <FolderOpen size={15} />
                </button>
              </div>
              <p className="mt-1.5 text-[11.5px] text-faint">{t("settings.location.hint")}</p>
            </div>

            <div className="flex gap-2">
              <button type="button" className="btn-ghost press cursor-pointer" onClick={doExport} disabled={busy}>
                {busy ? <Loader2 size={14} className="spin" /> : <Download size={14.5} />}
                {t("settings.export")}
              </button>
              <button type="button" className="btn-ghost press cursor-pointer" onClick={doImport} disabled={busy}>
                <Upload size={14.5} />
                {t("settings.import")}
              </button>
            </div>
            <p className="text-[11.5px] text-faint">{t("settings.importNote")}</p>
          </div>
        </section>

        <section>
          <h3 className="t-section">{t("settings.updates")}</h3>
          <div className="mt-3 overflow-hidden rounded-xl border border-hairline bg-card">
            <div className="flex items-center justify-between gap-3 py-3 pr-3 pl-4">
              <div className="min-w-0">
                <span className="block text-[13.5px] font-medium text-ink">{t("settings.updates.version")}</span>
                <span className="mt-0.5 block text-[11.5px] text-faint">
                  PromptShelf {version ? `v${version}` : "…"}
                </span>
              </div>
              <button type="button" className="btn-ghost press shrink-0 cursor-pointer" onClick={() => setUpdatesOpen(true)}>
                <RefreshCw size={14.5} />
                {t("settings.updates.check")}
              </button>
            </div>

            <div className="h-px bg-hairline" aria-hidden />

            <FancyCheckbox
              checked={draft.update_auto_check}
              onChange={(v) => update({ update_auto_check: v })}
              label={t("settings.updates.autoCheck")}
              hint={t("settings.updates.autoCheck.hint")}
            />

            {updateVersion && (
              <div className="flex items-center gap-3 border-t border-hairline bg-action/5 px-4 py-3">
                <Download size={15} className="shrink-0 text-action" />
                <span className="min-w-0 flex-1 truncate text-[12.5px] text-body">
                  {t("settings.updates.available").replace("{version}", updateVersion)}
                </span>
                <button
                  type="button"
                  className="press shrink-0 cursor-pointer rounded-full bg-action px-3.5 py-1.5 text-[12px] font-semibold text-white transition-colors hover:bg-action/85"
                  onClick={onUpdateOpen}
                >
                  {t("settings.updates.open")}
                </button>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* manual check entry: a fresh network check, reported back to the
          shared availability state so the badge stays in sync */}
      <UpdateDialog
        open={updatesOpen}
        onClose={() => setUpdatesOpen(false)}
        known={null}
        onDismissed={onUpdateDismissed}
        onFound={onUpdateFound}
      />
    </Dialog>
  );
}
