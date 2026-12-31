import { describe, expect, it } from 'vitest';
import { Temporal } from '@js-temporal/polyfill';
import { isTemporalDate } from './temporal';

describe('isTemporalDate', () => {
  it('recognizes Temporal.PlainDate instances without importing the polyfill at runtime', () => {
    const plainDate = Temporal.PlainDate.from('2026-12-16');
    expect(isTemporalDate(plainDate)).toBe(true);
  });

  it('rejects non-PlainDate values including Date, strings, plain objects, and ZonedDateTime', () => {
    expect(isTemporalDate(null)).toBe(false);
    expect(isTemporalDate(undefined)).toBe(false);
    expect(isTemporalDate('2026-12-16')).toBe(false);
    expect(isTemporalDate(new Date())).toBe(false);
    expect(isTemporalDate({})).toBe(false);
    expect(isTemporalDate(Temporal.PlainDateTime.from('2026-12-16T10:00:00'))).toBe(false);
  });
});
