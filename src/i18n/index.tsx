import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { en, type DictKey } from "./en";
import { ru } from "./ru";
import type { Lang } from "../lib/types";

const DICTS = { en, ru } as const;

interface I18nValue {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: (key: DictKey, vars?: Record<string, string | number>) => string;
  count: (n: number, kind?: "prompt" | "lora" | "draft") => string;
  formatDate: (iso: string) => string;
}

const I18nContext = createContext<I18nValue | null>(null);

const DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  year: "numeric"
};

// `Intl` constructors are surprisingly expensive, and a shelf of cards asks
// for the same formatter hundreds of times. One per language is enough.
const dateFormatters = new Map<Lang, Intl.DateTimeFormat>();
const pluralRules = new Map<Lang, Intl.PluralRules>();

function dateFormatter(lang: Lang): Intl.DateTimeFormat {
  let formatter = dateFormatters.get(lang);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(lang === "ru" ? "ru-RU" : "en-US", DATE_OPTIONS);
    dateFormatters.set(lang, formatter);
  }
  return formatter;
}

/** Cached plural category for tiles that render the same count repeatedly. */
export function pluralCategory(lang: Lang, n: number): Intl.LDMLPluralRule {
  let rules = pluralRules.get(lang);
  if (!rules) {
    rules = new Intl.PluralRules(lang);
    pluralRules.set(lang, rules);
  }
  return rules.select(n);
}

function ruPluralForm(n: number): "one" | "few" | "many" {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return "one";
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "few";
  return "many";
}

export function I18nProvider({ lang, setLang, children }: { lang: Lang; setLang: (l: Lang) => void; children: ReactNode }) {
  const t = useCallback(
    (key: DictKey, vars?: Record<string, string | number>) => {
      let s: string = DICTS[lang][key] ?? en[key] ?? key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) {
          s = s.replaceAll(`{${k}}`, String(v));
        }
      }
      return s;
    },
    [lang]
  );

  const count = useCallback(
    (n: number, kind: "prompt" | "lora" | "draft" = "prompt") => {
      if (n === 0) {
        return DICTS[lang][
          kind === "lora"
            ? "grid.count.lora.zero"
            : kind === "draft"
              ? "grid.count.draft.zero"
              : "grid.count.zero"
        ];
      }
      if (kind === "lora") {
        const key: DictKey =
          lang === "ru"
            ? `plurals.ru.lora.${ruPluralForm(n)}`
            : n === 1
              ? "plurals.loras.one"
              : "plurals.loras.other";
        return DICTS[lang]["grid.count"].replace("{n}", String(n)).replace("{form}", DICTS[lang][key]);
      }
      if (kind === "draft") {
        const key: DictKey =
          lang === "ru"
            ? `plurals.ru.draft.${ruPluralForm(n)}`
            : n === 1
              ? "plurals.drafts.one"
              : "plurals.drafts.other";
        return DICTS[lang]["grid.count"].replace("{n}", String(n)).replace("{form}", DICTS[lang][key]);
      }
      const key: DictKey =
        lang === "ru"
          ? `plurals.ru.${ruPluralForm(n)}`
          : n === 1
            ? "plurals.prompts.one"
            : "plurals.prompts.other";
      // "{n} {form}" template in both languages; ru plurals carry only the
      // word ("промпт"/"промпта"/"промптов") and en only the noun.
      return DICTS[lang]["grid.count"].replace("{n}", String(n)).replace("{form}", DICTS[lang][key]);
    },
    [lang]
  );

  const formatDate = useCallback(
    (iso: string) => {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "";
      return dateFormatter(lang).format(d);
    },
    [lang]
  );

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  const value = useMemo(() => ({ lang, setLang, t, count, formatDate }), [lang, setLang, t, count, formatDate]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error("useI18n must be used within I18nProvider");
  return ctx;
}

export type { DictKey };
