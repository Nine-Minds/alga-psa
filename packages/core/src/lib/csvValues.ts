/**
 * Numbers and dates as people type them in a spreadsheet. A value that can mean two things is refused and never
 * guessed: a refused cell costs a correction, a wrong price can cost a thousand times as much.
 */

export type CsvDecimalMark = 'point' | 'comma';

/** `reason` is on both sides because projects compiled without `strict` do not narrow the else branch of `ok`. */
export type CsvDecimalResult =
  | { ok: true; canonical: string; reason?: undefined }
  | { ok: false; reason: 'ambiguous' | 'invalid' };

const DECIMAL_COMMA = /^([+-]?)([1-9]\d{0,2}(?:\.\d{3})+|\d*),(\d+)$/;
const GROUPED_BY_POINTS = /^[+-]?[1-9]\d{0,2}(?:\.\d{3}){2,}$/;
const PLAIN = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
/** One thousand two hundred thirty-four, or a little more than one. */
const EITHER_WAY = /^[+-]?[1-9]\d{0,2}\.\d{3}$/;

/**
 * The number in a file whose decimal mark is known, written with a decimal point. Files with a decimal point pass
 * through unchanged: each import has its own rules for them.
 */
export function readCsvDecimal(text: string, decimalMark: CsvDecimalMark): CsvDecimalResult {
  const value = text.trim();
  if (decimalMark === 'point') return { ok: true, canonical: value };
  const comma = DECIMAL_COMMA.exec(value);
  if (comma) return { ok: true, canonical: `${comma[1]}${comma[2].replaceAll('.', '') || '0'}.${comma[3]}` };
  if (GROUPED_BY_POINTS.test(value)) return { ok: true, canonical: value.replaceAll('.', '') };
  if (EITHER_WAY.test(value)) return { ok: false, reason: 'ambiguous' };
  return PLAIN.test(value) ? { ok: true, canonical: value } : { ok: false, reason: 'invalid' };
}

const DAY_FIRST = /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4}|\d{2})(?:(?:,\s*|\s+|T)(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;

/**
 * A date with points is day.month.year in every file. Returns `2026-12-24`, or `2026-12-24T09:30:00` with a time;
 * null for a day that does not exist; undefined for a value that is not such a date.
 */
export function readDayFirstDate(text: string): string | null | undefined {
  const match = DAY_FIRST.exec(text.trim());
  if (!match) return undefined;
  const [, day, month, shortYear, hours, minutes, seconds = '00'] = match;
  const year = shortYear.length === 4 ? Number(shortYear) : Number(shortYear) + (Number(shortYear) < 50 ? 2000 : 1900);
  const date = new Date(Date.UTC(year, Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return null;
  const pad = (part: number | string) => String(part).padStart(2, '0');
  const calendarDate = `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}`;
  if (hours === undefined) return calendarDate;
  if (Number(hours) > 23 || Number(minutes) > 59 || Number(seconds) > 59) return null;
  return `${calendarDate}T${pad(hours)}:${minutes}:${seconds}`;
}
