/** Normalize the zone without rounding source fractions through JavaScript Date. */
export function historicalTimestamp(value: string): string | null {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const iso = new Date(parsed).toISOString();
  const fraction = value.trim().match(/\.(\d+)(?:Z|[+-]\d{2}(?::?\d{2})?)$/i)?.[1];
  return fraction ? iso.replace(/\.\d{3}Z$/, `.${fraction}Z`) : iso;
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
