import { type AppLocale, catalogs, defaultLocale, isAppLocale } from "@pi-harbor/i18n";

/*
 * i18n for the app (android app design §7.2): every visible string comes from
 * `@pi-harbor/i18n`, which is also the Desktop catalog, so an error code reads
 * the same on both clients. Nothing here formats a number or a date; the
 * platform's `Intl` does that.
 */

export type Translate = (path: string, vars?: Record<string, string | number>) => string;

/**
 * Map a system locale tag to a shipped catalog. Region-only differences fall
 * back to the base language, and anything unknown falls back to English rather
 * than showing raw keys.
 */
export function resolveLocale(tag: string | null | undefined): AppLocale {
  if (!tag) return defaultLocale;
  if (isAppLocale(tag)) return tag;
  const lower = tag.toLowerCase();
  if (lower.startsWith("zh")) {
    return /(tw|hk|mo|hant)/.test(lower) ? "zh-TW" : "zh-CN";
  }
  if (lower.startsWith("pt")) return "pt-BR";
  const base = lower.split(/[-_]/)[0];
  return isAppLocale(base) ? base : defaultLocale;
}

/** The device's locale, as far as Hermes' `Intl` reports it. */
export function deviceLocale(): AppLocale {
  try {
    return resolveLocale(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {
    return defaultLocale;
  }
}

function lookup(catalog: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, key) => {
    if (typeof node !== "object" || node === null) return undefined;
    return (node as Record<string, unknown>)[key];
  }, catalog);
}

/**
 * A translator over one locale. A missing key returns the path itself, which is
 * a visible defect in development instead of an empty label in production.
 */
export function createTranslator(locale: AppLocale): Translate {
  const catalog: unknown = catalogs[locale] ?? catalogs[defaultLocale];
  return (path, vars) => {
    const value = lookup(catalog, path);
    if (typeof value !== "string") return path;
    if (vars === undefined) return value;
    return value.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
      Object.hasOwn(vars, key) ? String(vars[key]) : match,
    );
  };
}
