/**
 * Text parsing and formatting shared by the date / time / date+time field family.
 *
 * Typing is the fast path in every variant, so the rules live here rather than
 * inside a component: the same parser has to serve the date field, the time
 * field and the tests that pin arbitrary-minute precision.
 */

import {
  SYSTEM_DATE_FORMAT,
  type CountryDateFormat,
  type DateFieldPart,
} from '@alga-psa/core/i18n/countryDateFormat';

export type TimeFormatPreference = '12h' | '24h';
export type { DateFieldPart };

/**
 * Field order and separator come from the COUNTRY, never from the language:
 * the parser and the display must agree, and a user whose dates read 22/11
 * has to be able to type 22/11. Callers without a resolved country fall back
 * to the fixed system default rather than to the browser's own convention.
 */
function resolveFormat(dateFormat?: CountryDateFormat): CountryDateFormat {
  return dateFormat ?? SYSTEM_DATE_FORMAT;
}

/** Which of day/month/year comes first in this country's short date. */
export function getDateFieldOrder(dateFormat?: CountryDateFormat): DateFieldPart[] {
  return [...resolveFormat(dateFormat).order];
}

export function getDateSeparator(dateFormat?: CountryDateFormat): string {
  return resolveFormat(dateFormat).separator;
}

const DATE_LETTERS: Record<DateFieldPart, string> = { day: 'dd', month: 'mm', year: 'yyyy' };

/**
 * The format itself, used as the placeholder so nobody has to guess field order. The order is the
 * country's; the letters are the language's (`TT.MM.JJJJ` in German).
 */
export function getDatePlaceholder(
  dateFormat?: CountryDateFormat,
  letters: Record<DateFieldPart, string> = DATE_LETTERS,
): string {
  const resolved = resolveFormat(dateFormat);
  return resolved.order.map((part) => letters[part]).join(resolved.separator);
}

/** The same for a time: `hh:mm`, or `h:mm am` on a 12-hour clock. */
export function getTimePlaceholder(
  timeFormat: TimeFormatPreference,
  letters: { hour: string; minute: string } = { hour: 'hh', minute: 'mm' },
): string {
  return timeFormat === '24h'
    ? `${letters.hour}:${letters.minute}`
    : `${letters.hour.slice(0, 1)}:${letters.minute} am`;
}

export function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function normalizeWord(value: string): string {
  return value.trim().toLowerCase();
}

/** 2-digit years land in a 1970–2069 window; 4-digit years are taken as written. */
function expandYear(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  if (raw.length <= 2) {
    const value = parseInt(raw, 10);
    return value < 70 ? 2000 + value : 1900 + value;
  }
  if (raw.length === 4) return parseInt(raw, 10);
  return null;
}

export interface ParseDateInputOptions {
  /** Reference "now" for relative words and omitted years. */
  today?: Date;
  /** Localised spellings of today / tomorrow / yesterday, in addition to the English ones. */
  relativeWords?: Partial<Record<'today' | 'tomorrow' | 'yesterday', Array<string | undefined>>>;
}

/**
 * Parse what a user typed into a date field.
 *
 * Accepts country-ordered numbers with any of `/ . -` (or none at all), the
 * three relative words, and signed day offsets. Deliberately refuses everything
 * else: a wrong guess on an invoice date is expensive, so `31/02/2026` is
 * rejected rather than rolled forward. The order MUST be the same one the field
 * displays, or a round trip through the input would move the day.
 */
export function parseDateInput(
  raw: string,
  dateFormat?: CountryDateFormat,
  options: ParseDateInputOptions = {},
): Date | null {
  const text = normalizeWord(raw);
  if (!text) return null;

  const today = startOfDay(options.today ?? new Date());
  const relative: Array<[number, Array<string | undefined>]> = [
    [0, ['today', ...(options.relativeWords?.today ?? [])]],
    [1, ['tomorrow', ...(options.relativeWords?.tomorrow ?? [])]],
    [-1, ['yesterday', ...(options.relativeWords?.yesterday ?? [])]],
  ];
  for (const [offset, words] of relative) {
    if (words.some((word) => word && normalizeWord(word) === text)) {
      return new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset);
    }
  }

  const signedOffset = text.match(/^([+-])(\d{1,4})$/);
  if (signedOffset) {
    const days = parseInt(signedOffset[2], 10) * (signedOffset[1] === '-' ? -1 : 1);
    return new Date(today.getFullYear(), today.getMonth(), today.getDate() + days);
  }

  const order = getDateFieldOrder(dateFormat);
  const dayMonthOrder = order.filter((part) => part !== 'year');
  const values: Partial<Record<DateFieldPart, string>> = {};
  const tokens = text.split(/[^0-9]+/).filter(Boolean);

  if (tokens.length === 1) {
    const digits = tokens[0];
    if (digits.length === 4) {
      dayMonthOrder.forEach((part, index) => {
        values[part] = digits.slice(index * 2, index * 2 + 2);
      });
    } else if (digits.length === 6 || digits.length === 8) {
      const yearLength = digits.length === 8 ? 4 : 2;
      let cursor = 0;
      for (const part of order) {
        const length = part === 'year' ? yearLength : 2;
        values[part] = digits.slice(cursor, cursor + length);
        cursor += length;
      }
    } else {
      return null;
    }
  } else if (tokens.length === 2) {
    dayMonthOrder.forEach((part, index) => {
      values[part] = tokens[index];
    });
  } else if (tokens.length === 3) {
    // A leading 4-digit token can only be an ISO year, whatever the locale
    // orders — that is what gets pasted out of reports and spreadsheets.
    const isoOrder: DateFieldPart[] = ['year', 'month', 'day'];
    (tokens[0].length === 4 ? isoOrder : order).forEach((part, index) => {
      values[part] = tokens[index];
    });
  } else {
    return null;
  }

  const day = parseInt(values.day ?? '', 10);
  const month = parseInt(values.month ?? '', 10);
  const year = values.year === undefined ? today.getFullYear() : expandYear(values.year);

  if (year === null || Number.isNaN(day) || Number.isNaN(month)) return null;

  const parsed = new Date(year, month - 1, day);
  // Round-trip guard: rejects 31/02 instead of silently becoming 03/03.
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null;
  }

  return parsed;
}

/**
 * Parse what a user typed into a time field.
 *
 * Lifted unchanged from TimePicker's `allowManualInput` branch, which two
 * surfaces had to opt into: `1435`, `14:35`, `14.35`, `235p`, `2:35 pm`, `9a`
 * all land, `25:00` does not.
 */
export function parseTimeInput(raw: string): string | null {
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, '');
  if (!normalized) return null;

  const meridiemMatch = normalized.match(/(am?|pm?)$/);
  const meridiem = meridiemMatch?.[0]?.startsWith('p') ? 'PM' : meridiemMatch ? 'AM' : null;
  const numericPart = meridiemMatch
    ? normalized.slice(0, normalized.length - meridiemMatch[0].length)
    : normalized;

  const cleanedNumericPart = numericPart.replace('.', ':');
  let hour: number;
  let minute: number;

  if (cleanedNumericPart.includes(':')) {
    const [hourPart, minutePart = '0'] = cleanedNumericPart.split(':');
    if (!/^\d{1,2}$/.test(hourPart) || !/^\d{1,2}$/.test(minutePart)) {
      return null;
    }
    hour = parseInt(hourPart, 10);
    minute = parseInt(minutePart.padStart(2, '0'), 10);
  } else {
    if (!/^\d{1,4}$/.test(cleanedNumericPart)) {
      return null;
    }

    if (cleanedNumericPart.length <= 2) {
      hour = parseInt(cleanedNumericPart, 10);
      minute = 0;
    } else if (cleanedNumericPart.length === 3) {
      hour = parseInt(cleanedNumericPart.slice(0, 1), 10);
      minute = parseInt(cleanedNumericPart.slice(1), 10);
    } else {
      hour = parseInt(cleanedNumericPart.slice(0, 2), 10);
      minute = parseInt(cleanedNumericPart.slice(2), 10);
    }
  }

  if (Number.isNaN(hour) || Number.isNaN(minute) || minute < 0 || minute > 59) {
    return null;
  }

  let hour24: number;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour24 = hour % 12;
    if (meridiem === 'PM') hour24 += 12;
  } else {
    if (hour < 0 || hour > 23) return null;
    hour24 = hour;
  }

  return `${String(hour24).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function isValidTimeValue(value?: string): boolean {
  return !!value && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

const BASE_DATE_SEPARATORS = ['/', '.', '-', ' '];

function escapeForCharClass(value: string): string {
  return value.replace(/[\\\]^-]/g, '\\$&');
}

export interface TypableDateOptions {
  /** Separator the active country writes, when it is none of `/ . -`. */
  separators?: Array<string | undefined>;
  /** Localised relative words, so they can still be spelled out. */
  words?: Array<string | undefined>;
}

/**
 * Whether text could still grow into something `parseDateInput` accepts.
 *
 * The field refuses characters that no valid entry can contain instead of
 * taking them and failing on commit: a letter in a date is a typo at the
 * keystroke, not a decision to be argued with later.
 */
export function isTypableDateText(raw: string, options: TypableDateOptions = {}): boolean {
  const text = raw.trim();
  if (!text) return true;

  const separators = Array.from(
    new Set([...BASE_DATE_SEPARATORS, ...(options.separators ?? [])].filter((s): s is string => !!s))
  );
  const separatorClass = separators.map(escapeForCharClass).join('');
  if (new RegExp(`^[+-]?\\d{0,8}(?:[${separatorClass}]\\d{0,4}){0,2}$`).test(text)) {
    return true;
  }

  const lower = text.toLowerCase();
  const words = ['today', 'tomorrow', 'yesterday', ...(options.words ?? [])];
  return words.some((word) => word && word.toLowerCase().startsWith(lower));
}

/** The same rule for the time half: digits, one separator, and a meridiem after a digit. */
export function isTypableTimeText(raw: string): boolean {
  const text = raw.trim().toLowerCase().replace(/\s+/g, '');
  if (!text) return true;

  const meridiem = text.match(/(am?|pm?)$/);
  const numericPart = meridiem ? text.slice(0, text.length - meridiem[0].length) : text;
  // "2:35p" is on its way somewhere; a bare "p" is not.
  if (meridiem && !/^\d/.test(numericPart)) return false;

  return /^(\d{1,2}[:.]\d{0,2}|\d{0,4})$/.test(numericPart);
}

/**
 * What a controlled input's edit did to its text, by common prefix and suffix.
 *
 * `inserted` is what the user typed or pasted, `removed` is how many characters
 * of `previous` it replaced. A plain keystroke at a caret has `removed === 0`.
 */
export function diffTextEdit(
  previous: string,
  next: string
): { inserted: string; removed: number; start: number } {
  const shortest = Math.min(previous.length, next.length);
  let start = 0;
  while (start < shortest && previous[start] === next[start]) start += 1;

  let tail = 0;
  while (
    tail < shortest - start &&
    previous[previous.length - 1 - tail] === next[next.length - 1 - tail]
  ) {
    tail += 1;
  }

  return {
    inserted: next.slice(start, next.length - tail),
    removed: previous.length - start - tail,
    start,
  };
}

export function timeToMinutes(value: string): number {
  const [hour, minute] = value.split(':');
  return parseInt(hour, 10) * 60 + parseInt(minute, 10);
}

export function minutesToTime(totalMinutes: number): string {
  const wrapped = ((totalMinutes % 1440) + 1440) % 1440;
  const hour = Math.floor(wrapped / 60);
  const minute = wrapped % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** How a time reads in the field and in the rail: 14:35 or 2:35 PM. */
export function formatTimeDisplay(value: string | undefined, timeFormat: TimeFormatPreference): string {
  if (!isValidTimeValue(value)) return '';

  const [hourStr, minuteStr] = (value as string).split(':');
  if (timeFormat === '24h') return `${hourStr}:${minuteStr}`;

  const hourNum = parseInt(hourStr, 10);
  const displayHour = hourNum % 12 || 12;
  return `${displayHour}:${minuteStr} ${hourNum >= 12 ? 'PM' : 'AM'}`;
}

/**
 * The rail: every quarter hour, plus the value in play when it is not on one.
 *
 * That extra row is why the redesign can drop the 60-row minute lane without
 * losing :35 or :37 — timesheet minutes reach invoices, so they stay reachable.
 */
export function buildTimeOptions(value: string | undefined, stepMinutes = 15): string[] {
  const step = Math.min(60, Math.max(1, Math.floor(stepMinutes) || 15));
  const options: string[] = [];
  for (let minutes = 0; minutes < 24 * 60; minutes += step) {
    options.push(minutesToTime(minutes));
  }

  if (isValidTimeValue(value) && !options.includes(value as string)) {
    const target = timeToMinutes(value as string);
    const index = options.findIndex((option) => timeToMinutes(option) > target);
    options.splice(index === -1 ? options.length : index, 0, value as string);
  }

  return options;
}

/** True when a row is the user's own minute rather than one of ours. */
export function isExactMinuteOption(option: string, stepMinutes = 15): boolean {
  const step = Math.min(60, Math.max(1, Math.floor(stepMinutes) || 15));
  return timeToMinutes(option) % step !== 0;
}
