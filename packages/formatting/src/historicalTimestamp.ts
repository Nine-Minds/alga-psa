/**
 * Fractional digits a PostgreSQL `timestamptz` keeps. A source system with
 * finer precision (SQL Server's `datetime2(7)`, which is what MSP Manager
 * returns) is rounded to this before the stamp is written or compared, so the
 * value in hand is the value the column holds: the retention report and the
 * historical bounds both compare a payload stamp against a stored one.
 */
const STORED_FRACTION_DIGITS = 6;

/** PostgreSQL rounds the fraction with rint, so a tie goes to the even microsecond. */
function roundToEvenMicroseconds(fraction: string): number {
  const exact = Number(`0.${fraction}`) * 10 ** STORED_FRACTION_DIGITS;
  const whole = Math.floor(exact);
  const remainder = exact - whole;
  if (remainder > 0.5) return whole + 1;
  if (remainder < 0.5) return whole;
  return whole % 2 === 0 ? whole : whole + 1;
}

/** Normalize the zone, keeping the fraction PostgreSQL stores (no millisecond rounding). */
export function historicalTimestamp(value: string): string | null {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const fraction = value.trim().match(/\.(\d+)(?:Z|[+-]\d{2}(?::?\d{2})?)$/i)?.[1];
  if (!fraction) return new Date(parsed).toISOString();
  if (fraction.length <= STORED_FRACTION_DIGITS) {
    return new Date(parsed).toISOString().replace(/\.\d{3}Z$/, `.${fraction}Z`);
  }
  // Finer than the column: round as PostgreSQL would, so a writer stores
  // exactly this stamp and a reader comparing the payload against the stored
  // value agrees instead of seeing the rounding as a lost date.
  const micros = roundToEvenMicroseconds(fraction);
  const second = Math.floor(parsed / 1000) * 1000;
  // A carry out of the fraction (…999999 5 and up) lands on the next second.
  const iso = new Date(second + Math.floor(micros / 1000)).toISOString();
  const stored = String(micros % 10 ** STORED_FRACTION_DIGITS).padStart(STORED_FRACTION_DIGITS, '0');
  return iso.replace(/\.\d{3}Z$/, `.${stored}Z`);
}

/** Compare instants including sub-millisecond fractions, padding only for comparison. */
export function compareHistoricalTimestamps(left: string | Date, right: string | Date): number {
  const a = historicalTimestamp(left instanceof Date ? left.toISOString() : left);
  const b = historicalTimestamp(right instanceof Date ? right.toISOString() : right);
  if (!a || !b) return NaN;
  const whole = a.slice(0, 19).localeCompare(b.slice(0, 19));
  if (whole) return whole;
  const af = a.slice(20, -1), bf = b.slice(20, -1);
  return af.padEnd(Math.max(af.length, bf.length), '0').localeCompare(bf.padEnd(Math.max(af.length, bf.length), '0'));
}
