/**
 * Minimal i18n config/helpers that are safe to import from Next.js Middleware (Edge runtime).
 *
 * NOTE: Keep this file dependency-free (no imports from workspace packages that might pull in Node-only deps).
 */

export const LOCALE_CONFIG = {
  defaultLocale: 'en',
  supportedLocales: ['en', 'fr', 'es', 'de', 'nl', 'it', 'pl', 'pt', 'sv', 'af'] as const,
  cookie: {
    name: 'locale',
    maxAge: 60 * 60 * 24 * 365, // 1 year
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
  },
} as const;

export type SupportedLocale = typeof LOCALE_CONFIG.supportedLocales[number];

export function isSupportedLocale(locale: string): locale is SupportedLocale {
  return LOCALE_CONFIG.supportedLocales.includes(locale as SupportedLocale);
}

/**
 * Mirror the preview and incomplete lists in @alga-psa/core i18n config because
 * this file must stay import-free for the Edge runtime. Keep the two in sync.
 */
const PREVIEW_LOCALES: ReadonlyArray<SupportedLocale> = [];
const INCOMPLETE_LOCALES: ReadonlyArray<SupportedLocale> = ['af'];

function isAutoAssignable(locale: SupportedLocale): boolean {
  if (INCOMPLETE_LOCALES.includes(locale)) return false;
  return (
    process.env.NODE_ENV === 'development' ||
    !(PREVIEW_LOCALES as readonly string[]).includes(locale)
  );
}

/**
 * Accept-Language resolution only. A browser header is a guess, not a choice,
 * so it may not land on a locale we withhold from the pickers — see the core
 * getBestMatchingLocale for the reasoning.
 */
export function getBestMatchingLocale(
  preferredLocales: readonly string[],
): SupportedLocale {
  for (const locale of preferredLocales) {
    if (isSupportedLocale(locale) && isAutoAssignable(locale)) {
      return locale;
    }

    const languagePart = locale.split('-')[0];
    if (isSupportedLocale(languagePart) && isAutoAssignable(languagePart)) {
      return languagePart as SupportedLocale;
    }
  }

  return LOCALE_CONFIG.defaultLocale as SupportedLocale;
}
