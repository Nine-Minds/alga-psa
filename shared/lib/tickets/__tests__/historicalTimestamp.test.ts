import { describe, expect, it } from 'vitest';
import { compareHistoricalTimestamps, historicalTimestamp } from '../historicalTimestamp';

/**
 * A carried stamp is written to a PostgreSQL `timestamptz` and read back for
 * comparison (the retention report counts dates that survived; the historical
 * bounds compare a payload stamp against a stored one). The column keeps
 * microseconds, so this normalization has to keep the same, or a source with
 * finer precision looks like a date the import lost.
 *
 * The expectations below are what this repo's PostgreSQL stores for the same
 * literal: rounded to the microsecond, with a tie going to the even one.
 */
describe('historicalTimestamp', () => {
  it('normalizes the zone without touching a fraction the column can hold', () => {
    expect(historicalTimestamp('2026-03-02T11:02:30.123456+05:30')).toBe('2026-03-02T05:32:30.123456Z');
    expect(historicalTimestamp('2026-03-02T11:02:30.5Z')).toBe('2026-03-02T11:02:30.5Z');
    expect(historicalTimestamp('2026-03-02T11:02:30Z')).toBe('2026-03-02T11:02:30.000Z');
    expect(historicalTimestamp('last tuesday')).toBeNull();
  });

  it.each([
    ['2026-03-02T11:02:30.1234567Z', '2026-03-02T11:02:30.123457Z'],
    ['2026-03-02T11:02:30.1234564Z', '2026-03-02T11:02:30.123456Z'],
    ['2026-03-02T11:02:30.1234565Z', '2026-03-02T11:02:30.123456Z'],
    ['2026-03-02T11:02:30.1234575Z', '2026-03-02T11:02:30.123458Z'],
    ['2026-03-02T11:02:30.123456789Z', '2026-03-02T11:02:30.123457Z'],
    ['2026-03-02T11:02:30.9999996Z', '2026-03-02T11:02:31.000000Z'],
    ['2026-03-02T23:59:59.9999999+00:00', '2026-03-03T00:00:00.000000Z'],
  ])('rounds %s to the microsecond PostgreSQL stores', (source, stored) => {
    expect(historicalTimestamp(source)).toBe(stored);
  });
});

describe('compareHistoricalTimestamps', () => {
  it('reads a source stamp and the stored value of that stamp as one instant', () => {
    expect(compareHistoricalTimestamps('2026-03-02T11:02:30.1234567+05:30', '2026-03-02 05:32:30.123457+00')).toBe(0);
    expect(compareHistoricalTimestamps('2024-01-01T00:00:00.123100Z', '2024-01-01 00:00:00.1231+00')).toBe(0);
  });

  it('still orders instants that differ inside the millisecond', () => {
    expect(compareHistoricalTimestamps('2024-01-01T00:00:00.1231Z', '2024-01-01T00:00:00.1239Z')).toBe(-1);
    expect(compareHistoricalTimestamps('2026-03-02T11:02:30.123458Z', '2026-03-02T11:02:30.1234567Z')).toBe(1);
    expect(compareHistoricalTimestamps(new Date('2026-03-02T11:02:30Z'), '2026-03-02T11:02:30.000001Z')).toBe(-1);
    expect(Number.isNaN(compareHistoricalTimestamps('nonsense', '2026-03-02T11:02:30Z'))).toBe(true);
  });
});
