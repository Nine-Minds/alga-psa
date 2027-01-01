import { describe, expect, it } from 'vitest';
import { countryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import { formatPortalCalendarDate } from './formatPortalCalendarDate';

const US = countryDateFormat('US');
const GB = countryDateFormat('GB');
const DE = countryDateFormat('DE');

describe('portal invoice calendar dates', () => {
  it('preserves date-only, PostgreSQL Date, and serialized calendar-date values', () => {
    expect(formatPortalCalendarDate('2026-10-13')).toBe('10/13/2026');
    expect(formatPortalCalendarDate(new Date('2026-10-13T00:00:00.000Z'))).toBe('10/13/2026');
    expect(formatPortalCalendarDate('2026-10-13T00:00:00.000Z')).toBe('10/13/2026');
  });

  it('keeps non-midnight ISO timestamps on the local-instant path', () => {
    const newYork = Intl.DateTimeFormat().resolvedOptions().timeZone === 'America/New_York';
    expect(formatPortalCalendarDate('2026-10-13T01:00:00.000Z'))
      .toBe(newYork ? '10/12/2026' : '10/13/2026');
  });

  it('preserves empty and invalid value behavior', () => {
    expect(formatPortalCalendarDate(null)).toBe('N/A');
    expect(formatPortalCalendarDate('not-a-date')).toBe('Invalid date');
    expect(formatPortalCalendarDate(null, 'display', { locale: 'de', dateFormat: DE })).toBe('N/A');
    expect(formatPortalCalendarDate('not-a-date', 'display', { locale: 'de', dateFormat: DE }))
      .toBe('Invalid date');

    const labels = { notAvailable: 'k. A.', invalidDate: 'Ungültiges Datum' };
    expect(formatPortalCalendarDate(null, 'display', { labels })).toBe('k. A.');
    expect(formatPortalCalendarDate('not-a-date', 'display', { labels })).toBe('Ungültiges Datum');
    expect(formatPortalCalendarDate('2026-13-45', 'display', { labels })).toBe('Ungültiges Datum');
  });

  it('keeps the CSV iso path independent of country and language', () => {
    expect(formatPortalCalendarDate('2026-10-13', 'iso')).toBe('2026-10-13');
    expect(formatPortalCalendarDate('2026-10-13T00:00:00.000Z', 'iso')).toBe('2026-10-13');
    expect(formatPortalCalendarDate('2026-10-13', 'iso', { locale: 'de', dateFormat: DE }))
      .toBe('2026-10-13');
  });

  // Digit order and separator come from the client's COUNTRY; the language only
  // ever contributes names, so switching to German must not reshuffle a US date.
  describe.each([
    { country: 'US', dateFormat: US, expected: '10/13/2026' },
    { country: 'GB', dateFormat: GB, expected: '13/10/2026' },
    { country: 'DE', dateFormat: DE, expected: '13.10.2026' },
  ])('$country country shape', ({ dateFormat, expected }) => {
    it.each(['en', 'de'])('writes the country order in %s', (locale) => {
      expect(formatPortalCalendarDate('2026-10-13', 'display', { locale, dateFormat }))
        .toBe(expected);
      expect(formatPortalCalendarDate('2026-10-13T00:00:00.000Z', 'display', { locale, dateFormat }))
        .toBe(expected);
    });

    it.each(['en', 'de'])('keeps a timestamp on the instant path in %s', (locale) => {
      const newYork = Intl.DateTimeFormat().resolvedOptions().timeZone === 'America/New_York';
      const previousDay = expected.replace('13', '12');
      expect(formatPortalCalendarDate('2026-10-13T01:00:00.000Z', 'display', { locale, dateFormat }))
        .toBe(newYork ? previousDay : expected);
    });
  });

  it('takes month names from the language when a style asks for names', () => {
    const named: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'long', day: 'numeric' };
    expect(formatPortalCalendarDate('2026-10-13', 'display', { locale: 'en', dateFormat: DE, intlOptions: named }))
      .toBe('October 13, 2026');
    expect(formatPortalCalendarDate('2026-10-13', 'display', { locale: 'de', dateFormat: DE, intlOptions: named }))
      .toBe('13. Oktober 2026');
  });

  it('writes a day+month label in the country order', () => {
    const dayMonth: Intl.DateTimeFormatOptions = { month: 'numeric', day: 'numeric' };
    expect(formatPortalCalendarDate('2026-10-13', 'display', { locale: 'en', dateFormat: US, intlOptions: dayMonth }))
      .toBe('10/13');
    expect(formatPortalCalendarDate('2026-10-13', 'display', { locale: 'en', dateFormat: GB, intlOptions: dayMonth }))
      .toBe('13/10');
    expect(formatPortalCalendarDate('2026-10-13', 'display', { locale: 'en', dateFormat: DE, intlOptions: dayMonth }))
      .toBe('13.10');
  });
});
