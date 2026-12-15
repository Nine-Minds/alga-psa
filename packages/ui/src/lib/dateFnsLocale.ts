import type { Locale } from 'date-fns';
import { enUS } from 'date-fns/locale/en-US';
import { fr } from 'date-fns/locale/fr';
import { es } from 'date-fns/locale/es';
import { de } from 'date-fns/locale/de';
import { nl } from 'date-fns/locale/nl';
import { it } from 'date-fns/locale/it';
import { pl } from 'date-fns/locale/pl';
import { pt } from 'date-fns/locale/pt';
import { sv } from 'date-fns/locale/sv';
import { af } from 'date-fns/locale/af';
import type { SupportedLocale } from './i18n/config';

const DATE_FNS_LOCALES: Record<SupportedLocale, Locale> = {
  en: enUS,
  fr,
  es,
  de,
  nl,
  it,
  pl,
  pt,
  sv,
  af,
  xx: enUS,
  yy: enUS,
};

/**
 * Map the app's active locale to the date-fns locale, for the NAMES it carries:
 * months, weekdays, relative-time wording. Digit order and separator come from
 * the tenant's country instead (see countryDateFormat), so a region tag here is
 * only ever collapsed to its language.
 */
export function getDateFnsLocale(language?: string): Locale {
  if (language) {
    if (language in DATE_FNS_LOCALES) {
      return DATE_FNS_LOCALES[language as SupportedLocale];
    }
    const normalized = language.split('-')[0] as SupportedLocale;
    if (normalized in DATE_FNS_LOCALES) {
      return DATE_FNS_LOCALES[normalized];
    }
  }

  return enUS;
}
