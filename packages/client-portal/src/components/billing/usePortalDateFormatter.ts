'use client';

import { useMemo } from 'react';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { formatPortalCalendarDate } from './formatPortalCalendarDate';

/** Day and month only — a chart axis label has no room for the year. */
const DAY_MONTH_OPTIONS: Intl.DateTimeFormatOptions = { month: 'numeric', day: 'numeric' };

type PortalDateInput = string | { toString(): string } | undefined | null;

/**
 * The portal billing pages' date presentation, in the client's country shape
 * and the reader's language.
 *
 * One hook so every billing surface — screens, dialogs, charts and the print
 * views they share — writes a date the same way, and so the calendar-day,
 * empty and invalid semantics stay in `formatPortalCalendarDate` alone.
 * `useFormatters` reads the country optionally, so a tree rendered without a
 * DateFormatProvider (print regions, component tests) falls back to the fixed
 * system default rather than the browser's guess.
 */
export function usePortalDateFormatter() {
  const { locale, dateFormat } = useFormatters();
  const { t } = useTranslation('features/billing');
  const notAvailable = t('dates.notAvailable', { defaultValue: 'N/A' });
  const invalidDate = t('dates.invalidDate', { defaultValue: 'Invalid date' });

  return useMemo(() => ({
    /** Full numeric date, as the date filter beside it writes one. */
    formatDate: (value: PortalDateInput) =>
      formatPortalCalendarDate(value, 'display', { locale, dateFormat, labels: { notAvailable, invalidDate } }),

    /**
     * Short label: day and month in the country's order. Literals Intl writes
     * around the digits belong to the language (German's trailing dot), which
     * is where names come from everywhere else here too.
     */
    formatDayMonth: (value: PortalDateInput) =>
      formatPortalCalendarDate(value, 'display', { locale, dateFormat, intlOptions: DAY_MONTH_OPTIONS, labels: { notAvailable, invalidDate } }),
  }), [locale, dateFormat, notAvailable, invalidDate]);
}
