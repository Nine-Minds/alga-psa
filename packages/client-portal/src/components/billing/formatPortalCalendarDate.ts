import { LOCALE_CONFIG } from '@alga-psa/core/i18n/config';
import { SYSTEM_DATE_FORMAT, type CountryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import { formatDateValue } from '@alga-psa/ui/lib/i18n/formatDateValue';

/**
 * How a portal billing surface wants a date written.
 *
 * The COUNTRY (from DateFormatProvider, resolved client → tenant → default)
 * decides digit order and separator; the LANGUAGE decides names. Both are
 * optional so provider-less callers — the CSV builder, unit tests — stay
 * deterministic on the fixed system default instead of following the browser.
 */
export interface PortalDateFormatContext {
  /** Translation language; supplies month and weekday names. */
  locale?: string;
  /** Country date pattern; supplies digit order, separator and clock. */
  dateFormat?: CountryDateFormat;
  /** Intl options for a shorter shape, e.g. a day+month chart label. */
  intlOptions?: Intl.DateTimeFormatOptions;
  /** What to write for a missing or unreadable date; English when a caller has no translator. */
  labels?: { notAvailable: string; invalidDate: string };
}

export function formatPortalCalendarDate(
  date: string | { toString(): string } | undefined | null,
  format: 'display' | 'iso' = 'display',
  context: PortalDateFormatContext = {},
): string {
  if (!date) return context.labels?.notAvailable ?? 'N/A';
  const invalidDate = context.labels?.invalidDate ?? 'Invalid date';
  const locale = context.locale ?? LOCALE_CONFIG.defaultLocale;
  const dateFormat = context.dateFormat ?? SYSTEM_DATE_FORMAT;
  try {
    const raw = date instanceof Date ? date.toISOString() : date.toString();
    const serializedCalendarDate = /^(\d{4}-\d{2}-\d{2})(?:T00:00:00(?:\.000)?Z)$/.exec(raw)?.[1];
    const calendarDate = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : serializedCalendarDate;
    // PostgreSQL date values are calendar days; ISO timestamps retain their
    // instant semantics by following the existing local-time path. A UTC
    // midnight ISO value is also the JSON serialization of a PG date `Date`.
    if (calendarDate) {
      const [year, month, day] = calendarDate.split('-').map(Number);
      const value = new Date(Date.UTC(year, month - 1, day));
      if (value.getUTCFullYear() !== year || value.getUTCMonth() !== month - 1 || value.getUTCDate() !== day) {
        return invalidDate;
      }
      if (format === 'iso') return calendarDate;
      // A date-only string never carries a timezone, so formatDateValue pins it
      // to UTC and the written day survives every viewer's offset.
      return formatDateValue(calendarDate, locale, context.intlOptions, dateFormat);
    }
    const value = new Date(raw);
    if (Number.isNaN(value.getTime())) return invalidDate;
    if (format === 'iso') {
      return [value.getFullYear(), value.getMonth() + 1, value.getDate()]
        .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, '0'))
        .join('-');
    }
    return formatDateValue(value, locale, context.intlOptions, dateFormat);
  } catch (error) {
    console.error('Error formatting date:', error);
    return invalidDate;
  }
}
