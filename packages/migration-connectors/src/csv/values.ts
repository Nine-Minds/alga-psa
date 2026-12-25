/**
 * Value normalizers for spreadsheet cells. Every normalizer either returns a
 * canonical value or `undefined`; callers turn `undefined` into a warning
 * diagnostic and drop the value — locale-formatted junk never reaches a
 * package.
 */

import { readCsvDecimal, readDayFirstDate, type CsvDecimalMark } from '@alga-psa/core/csvValues';
import { decimalTextToMinorUnits, isSupportedCurrency, MoneyInputError } from '@alga-psa/core/formatters';

/** Spreadsheet exports vary the case and separators of source identifiers. */
export function spreadsheetKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_NO_OFFSET = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(\.\d+)?$/;
const DATE_TIME_WITH_OFFSET =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/** RFC 3339 UTC at seconds precision, e.g. `2026-08-25T12:00:00Z`. */
export function toRfc3339Seconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Normalize a source timestamp into RFC 3339 UTC.
 *
 * - Already-valid RFC 3339 UTC values pass through unchanged.
 * - `YYYY-MM-DD HH:MM[:SS]` (and the `T`-separated ISO form) without an
 *   offset is treated as UTC — deliberately not host-local time, so the same
 *   file converts identically on every machine.
 * - ISO date-times with an explicit offset are converted to UTC.
 * - A bare `YYYY-MM-DD` becomes midnight UTC.
 * - `DD.MM.YYYY[ HH:MM[:SS]]` is read the same way, always with the day first.
 *
 * Anything else returns `undefined`.
 */
export function normalizeTimestamp(raw: string): string | undefined {
  const value = raw.trim();
  if (RFC3339_UTC.test(value)) {
    return value;
  }
  const noOffset = value.match(DATE_TIME_NO_OFFSET);
  if (noOffset) {
    const seconds = noOffset[3] ?? '00';
    return `${noOffset[1]}T${noOffset[2]}:${seconds}${noOffset[4] ?? ''}Z`;
  }
  const withOffset = value.match(DATE_TIME_WITH_OFFSET);
  if (withOffset) {
    // Check the source wall time before the offset can hide a rollover
    // such as February 30 becoming March 2.
    const local = `${withOffset[1]}T${withOffset[2]}:${withOffset[3] ?? '00'}`;
    const unshifted = new Date(`${local}Z`);
    if (!(unshifted.getUTCFullYear() > 0) || unshifted.toISOString().slice(0, 19) !== local) {
      return undefined;
    }
    // Shift whole seconds only; Date would truncate source sub-millisecond
    // precision. An offset never changes the fractional part of a second.
    const parsed = new Date(local + withOffset[5]);
    if (Number.isNaN(parsed.getTime())) {
      return undefined;
    }
    return toRfc3339Seconds(parsed).replace(/Z$/, `${withOffset[4] ?? ''}Z`);
  }
  if (DATE_ONLY.test(value)) {
    return `${value}T00:00:00Z`;
  }
  const dayFirst = readDayFirstDate(value);
  return dayFirst ? `${dayFirst.includes('T') ? dayFirst : `${dayFirst}T00:00:00`}Z` : undefined;
}

/** Normalize a date-only value; only `YYYY-MM-DD` and `DD.MM.YYYY` are accepted. */
export function normalizeDateOnly(raw: string): string | undefined {
  const value = readDayFirstDate(raw) ?? raw.trim();
  return DATE_ONLY.test(value) ? value : undefined;
}

/** Normalize a boolean-ish flag (`Y`/`N`, `1`/`0`, `true`/`false`, …) to 1 or 0. */
export function normalizeBooleanFlag(raw: string): number | undefined {
  const value = raw.trim().toLowerCase();
  if (['1', 'y', 'yes', 'true', 't'].includes(value)) {
    return 1;
  }
  if (['0', 'n', 'no', 'false', 'f'].includes(value)) {
    return 0;
  }
  return undefined;
}

export type MoneyParseFailure = 'currency' | 'negative' | 'precision' | 'invalid' | 'overflow' | 'ambiguous';
export type MoneyParseResult =
  | { ok: true; minor: number }
  | { ok: false; reason: MoneyParseFailure };

const GROUPED_THOUSANDS = /^[+-]?[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/;

/** Drops the commas of `1,299.00`. Any other comma stays, so that `12,50` is refused instead of read as 1250. */
export function ungroupThousands(text: string): string {
  return GROUPED_THOUSANDS.test(text) ? text.replace(/,/g, '') : text;
}

/**
 * Convert a spreadsheet money cell (major-unit decimal text, e.g. `1299.00`)
 * into integer minor units using the currency's own minor-unit exponent
 * (JPY has none, BHD has three). Delegates to the shared strict parser, so
 * negative, non-numeric and over-precise values are rejected rather than
 * rounded. The only leniency is `1,299.00`-style comma grouping; currency
 * symbols are never guessed at. In a file with decimal commas, `1.299` can
 * mean either and is refused as `ambiguous`.
 */
export function parseMoneyToMinorUnits(raw: string, currency: string, decimalMark: CsvDecimalMark = 'point'): MoneyParseResult {
  const number = readCsvDecimal(raw, decimalMark);
  if (number.ok === false) return number;
  const text = decimalMark === 'point' ? ungroupThousands(number.canonical) : number.canonical;
  try {
    const minor = decimalTextToMinorUnits(text, currency);
    if (minor === null) {
      return { ok: false, reason: 'invalid' };
    }
    return { ok: true, minor };
  } catch (error) {
    if (error instanceof MoneyInputError) {
      return { ok: false, reason: error.code };
    }
    throw error;
  }
}

/**
 * A duration cell as whole minutes. One that can mean two numbers is reported
 * and dropped; text that is no number comes back as such for the engine to report.
 */
export function normalizeDuration(
  raw: string,
  minutesPerUnit: number,
  decimalMark: CsvDecimalMark = 'point',
  warn: (code: string, message: string) => void,
): string | undefined {
  const number = readCsvDecimal(raw, decimalMark);
  if (number.reason === 'ambiguous') {
    warn('CSV_AMBIGUOUS_VALUE', `"${raw}" can mean a decimal number or thousands; the value was dropped.`);
    return undefined;
  }
  return String(Math.round(Number(number.ok ? number.canonical : NaN) * minutesPerUnit));
}

/** Normalize an ISO 4217 currency cell; returns `undefined` for unsupported codes. */
export function normalizeCurrencyCode(raw: string): string | undefined {
  const code = raw.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) && isSupportedCurrency(code) ? code : undefined;
}

/** Normalize a whole-number day count (`5`, `05`); decimals and text are rejected. */
export function normalizeWholeNumber(raw: string, max: number): number | undefined {
  const value = raw.trim();
  if (!/^\d{1,9}$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return parsed <= max ? parsed : undefined;
}
