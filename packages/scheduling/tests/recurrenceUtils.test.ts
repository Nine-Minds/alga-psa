/**
 * @alga-psa/scheduling - Recurrence Utils Tests
 *
 * Tests for generateOccurrences() and applyTimeToDate() utility functions.
 * These are pure functions that can be tested without database mocking.
 *
 * Note: generateOccurrences() normalizes range boundaries using setHours() in local
 * time, which means exact boundary behavior varies by timezone. Tests use wide ranges
 * and check for known interior dates rather than exact boundary inclusion.
 */

import { describe, it, expect } from 'vitest';
import { generateOccurrences, applyTimeToDate, rescheduleScheduleSeries, scheduleRecurrenceAnchorWeekday } from '@alga-psa/shared/utils/recurrenceUtils';
import type { IScheduleEntry, IRecurrencePattern } from '@alga-psa/types';

/**
 * Helper to create a minimal IScheduleEntry for testing.
 */
function makeEntry(overrides: Partial<IScheduleEntry> = {}): IScheduleEntry {
  return {
    entry_id: 'entry-1',
    title: 'Test Entry',
    scheduled_start: new Date('2024-01-15T09:00:00Z'),
    scheduled_end: new Date('2024-01-15T10:00:00Z'),
    status: 'scheduled',
    work_item_id: null,
    work_item_type: 'ad_hoc',
    assigned_user_ids: [],
    is_recurring: false,
    tenant: 'test-tenant',
    ...overrides,
  } as IScheduleEntry;
}

function makePattern(overrides: Partial<IRecurrencePattern> = {}): IRecurrencePattern {
  return {
    frequency: 'daily',
    interval: 1,
    startDate: new Date('2024-01-15'),
    ...overrides,
  };
}

describe('applyTimeToDate', () => {
  it('should apply hours/minutes/seconds from time to date', () => {
    const date = new Date('2024-03-20T00:00:00');
    const time = new Date('2024-01-01T14:30:45.123');

    const result = applyTimeToDate(date, time);

    expect(result.getHours()).toBe(14);
    expect(result.getMinutes()).toBe(30);
    expect(result.getSeconds()).toBe(45);
    expect(result.getMilliseconds()).toBe(123);
    // Date portion should be preserved
    expect(result.getFullYear()).toBe(2024);
    expect(result.getMonth()).toBe(2); // March = 2
    expect(result.getDate()).toBe(20);
  });

  it('should not mutate the original date', () => {
    const date = new Date('2024-03-20T00:00:00');
    const originalTime = date.getTime();
    const time = new Date('2024-01-01T14:30:00');

    applyTimeToDate(date, time);

    expect(date.getTime()).toBe(originalTime);
  });
});

describe('generateOccurrences', () => {
  describe('without recurrence pattern', () => {
    it('should return the entry scheduled_start when no recurrence_pattern', () => {
      const entry = makeEntry({ recurrence_pattern: undefined });
      const start = new Date('2024-01-01');
      const end = new Date('2024-01-31');

      const result = generateOccurrences(entry, start, end);

      expect(result).toHaveLength(1);
      expect(result[0].toISOString()).toBe(new Date('2024-01-15T09:00:00Z').toISOString());
    });
  });

  describe('daily recurrence', () => {
    it('should generate daily occurrences excluding master date', () => {
      const pattern = makePattern({
        frequency: 'daily',
        interval: 1,
        startDate: new Date('2024-01-15'),
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T09:00:00Z'),
        scheduled_end: new Date('2024-01-15T10:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      // Use a wide range to avoid boundary issues
      const start = new Date('2024-01-14');
      const end = new Date('2024-01-20');

      const result = generateOccurrences(entry, start, end);
      const dates = result.map((d) => d.toISOString().split('T')[0]);

      // Should include several days after master
      expect(dates).toContain('2024-01-16');
      expect(dates).toContain('2024-01-17');
      expect(dates).toContain('2024-01-18');
      expect(dates).toContain('2024-01-19');
      // Master date should be excluded
      expect(dates).not.toContain('2024-01-15');
    });

    it('should apply the original entry time to each occurrence', () => {
      const pattern = makePattern({
        frequency: 'daily',
        interval: 1,
        startDate: new Date('2024-01-15'),
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T14:30:00'),
        scheduled_end: new Date('2024-01-15T15:30:00'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      const start = new Date('2024-01-15');
      const end = new Date('2024-01-20');

      const result = generateOccurrences(entry, start, end);

      expect(result.length).toBeGreaterThan(0);
      for (const occ of result) {
        // Time should match the master entry's scheduled_start time (local)
        expect(occ.getHours()).toBe(14);
        expect(occ.getMinutes()).toBe(30);
      }
    });

    it('should respect interval > 1', () => {
      const pattern = makePattern({
        frequency: 'daily',
        interval: 2, // every other day
        startDate: new Date('2024-01-15'),
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T09:00:00Z'),
        scheduled_end: new Date('2024-01-15T10:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      const start = new Date('2024-01-14');
      const end = new Date('2024-01-30');

      const result = generateOccurrences(entry, start, end);

      // With interval=2, each consecutive occurrence should be exactly 2 days apart
      expect(result.length).toBeGreaterThanOrEqual(3);
      for (let i = 1; i < result.length; i++) {
        const diffMs = result[i].getTime() - result[i - 1].getTime();
        const diffDays = Math.round(diffMs / (24 * 60 * 60 * 1000));
        expect(diffDays).toBe(2);
      }
    });
  });

  describe('weekly recurrence', () => {
    it('should generate weekly occurrences', () => {
      const pattern = makePattern({
        frequency: 'weekly',
        interval: 1,
        startDate: new Date('2024-01-15'), // Monday
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T09:00:00Z'),
        scheduled_end: new Date('2024-01-15T10:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      const start = new Date('2024-01-14');
      const end = new Date('2024-02-28');

      const result = generateOccurrences(entry, start, end);

      // Should generate multiple weekly occurrences (master excluded)
      expect(result.length).toBeGreaterThanOrEqual(3);

      // Each consecutive occurrence should be exactly 7 days apart
      for (let i = 1; i < result.length; i++) {
        const diffMs = result[i].getTime() - result[i - 1].getTime();
        const diffDays = Math.round(diffMs / (24 * 60 * 60 * 1000));
        expect(diffDays).toBe(7);
      }

      // Master date should not be in the result
      const dates = result.map((d) => d.toISOString().split('T')[0]);
      expect(dates).not.toContain('2024-01-15');
    });

    it('should support daysOfWeek for weekly recurrence', () => {
      const pattern = makePattern({
        frequency: 'weekly',
        interval: 1,
        startDate: new Date('2024-01-15'), // Monday
        daysOfWeek: [0, 2, 4], // Mon, Wed, Fri
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T09:00:00Z'),
        scheduled_end: new Date('2024-01-15T10:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      const start = new Date('2024-01-14');
      const end = new Date('2024-01-28');

      const result = generateOccurrences(entry, start, end);

      // All occurrences should fall on Mon(1), Wed(3), or Fri(5) UTC day-of-week
      for (const occ of result) {
        expect([1, 3, 5]).toContain(occ.getUTCDay());
      }
      expect(result.length).toBeGreaterThan(0);
    });
  });

  describe('monthly recurrence', () => {
    it('should generate monthly occurrences', () => {
      const pattern = makePattern({
        frequency: 'monthly',
        interval: 1,
        startDate: new Date('2024-01-15'),
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T09:00:00Z'),
        scheduled_end: new Date('2024-01-15T10:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      const start = new Date('2024-01-01');
      const end = new Date('2024-06-01');

      const result = generateOccurrences(entry, start, end);

      // Should generate multiple monthly occurrences (master excluded)
      expect(result.length).toBeGreaterThanOrEqual(3);

      // Each consecutive occurrence should be roughly 28-31 days apart (monthly)
      for (let i = 1; i < result.length; i++) {
        const diffMs = result[i].getTime() - result[i - 1].getTime();
        const diffDays = Math.round(diffMs / (24 * 60 * 60 * 1000));
        expect(diffDays).toBeGreaterThanOrEqual(28);
        expect(diffDays).toBeLessThanOrEqual(31);
      }

      // Master date should not be in the result
      const dates = result.map((d) => d.toISOString().split('T')[0]);
      expect(dates).not.toContain('2024-01-15');
    });
  });

  describe('endDate handling', () => {
    it('should not generate occurrences after endDate', () => {
      const pattern = makePattern({
        frequency: 'daily',
        interval: 1,
        startDate: new Date('2024-01-15'),
        endDate: new Date('2024-01-18'),
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T09:00:00Z'),
        scheduled_end: new Date('2024-01-15T10:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      const start = new Date('2024-01-14');
      const end = new Date('2024-01-31');

      const result = generateOccurrences(entry, start, end);
      const dates = result.map((d) => d.toISOString().split('T')[0]);

      // Should have Jan 16, 17 at minimum (limited by endDate of Jan 18)
      expect(dates).toContain('2024-01-16');
      expect(dates).toContain('2024-01-17');
      // Should NOT have dates clearly after the endDate
      expect(dates).not.toContain('2024-01-20');
      expect(dates).not.toContain('2024-01-25');
    });
  });

  describe('count handling', () => {
    it('should limit occurrences by count', () => {
      const pattern = makePattern({
        frequency: 'daily',
        interval: 1,
        startDate: new Date('2024-01-15'),
        count: 5, // Only 5 total occurrences (including master)
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T09:00:00Z'),
        scheduled_end: new Date('2024-01-15T10:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      const start = new Date('2024-01-14');
      const end = new Date('2024-01-31');

      const result = generateOccurrences(entry, start, end);

      // Count=5 means 5 total. Master (Jan 15) is excluded from result.
      // So we should get at most 4 virtual instances: Jan 16, 17, 18, 19
      expect(result.length).toBeLessThanOrEqual(4);
      expect(result.length).toBeGreaterThan(0);
    });
  });

  describe('exception dates', () => {
    it('should exclude exception dates from occurrences', () => {
      const pattern = makePattern({
        frequency: 'daily',
        interval: 1,
        startDate: new Date('2024-01-15'),
        exceptions: [new Date('2024-01-17'), new Date('2024-01-19')],
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T09:00:00Z'),
        scheduled_end: new Date('2024-01-15T10:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      const start = new Date('2024-01-14');
      const end = new Date('2024-01-22');

      const result = generateOccurrences(entry, start, end);
      const dates = result.map((d) => d.toISOString().split('T')[0]);

      // Jan 16, 18, 20, 21 should be present
      expect(dates).toContain('2024-01-16');
      expect(dates).toContain('2024-01-18');
      expect(dates).toContain('2024-01-20');
      // Exception dates should be excluded
      expect(dates).not.toContain('2024-01-17');
      expect(dates).not.toContain('2024-01-19');
    });

    it('should handle exception dates as strings', () => {
      const pattern = makePattern({
        frequency: 'daily',
        interval: 1,
        startDate: new Date('2024-01-15'),
        exceptions: ['2024-01-17T00:00:00.000Z' as any],
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T09:00:00Z'),
        scheduled_end: new Date('2024-01-15T10:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      const start = new Date('2024-01-14');
      const end = new Date('2024-01-20');

      const result = generateOccurrences(entry, start, end);
      const dates = result.map((d) => d.toISOString().split('T')[0]);

      expect(dates).not.toContain('2024-01-17'); // exception
      expect(dates).toContain('2024-01-16');
      expect(dates).toContain('2024-01-18');
    });

    it('should silently skip invalid exception dates', () => {
      const pattern = makePattern({
        frequency: 'daily',
        interval: 1,
        startDate: new Date('2024-01-15'),
        exceptions: ['not-a-date' as any, new Date('2024-01-17')],
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T09:00:00Z'),
        scheduled_end: new Date('2024-01-15T10:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      const start = new Date('2024-01-14');
      const end = new Date('2024-01-20');

      const result = generateOccurrences(entry, start, end);
      const dates = result.map((d) => d.toISOString().split('T')[0]);

      // Jan 17 should still be excluded (valid exception)
      expect(dates).not.toContain('2024-01-17');
      // Other dates should be present
      expect(dates).toContain('2024-01-16');
      expect(dates).toContain('2024-01-18');
    });
  });

  describe('range filtering', () => {
    it('should only return occurrences within the range', () => {
      const pattern = makePattern({
        frequency: 'daily',
        interval: 1,
        startDate: new Date('2024-01-01'),
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-01T09:00:00Z'),
        scheduled_end: new Date('2024-01-01T10:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      // Small window well inside the series
      const start = new Date('2024-01-09');
      const end = new Date('2024-01-13');

      const result = generateOccurrences(entry, start, end);
      const dates = result.map((d) => d.toISOString().split('T')[0]);

      // Should include interior dates
      expect(dates).toContain('2024-01-10');
      expect(dates).toContain('2024-01-11');
      expect(dates).toContain('2024-01-12');
      // Should not include dates well outside the window
      expect(dates).not.toContain('2024-01-07');
      expect(dates).not.toContain('2024-01-15');
    });
  });

  describe('error handling', () => {
    it('should return scheduled_start as fallback for invalid pattern startDate', () => {
      const pattern = makePattern({
        startDate: new Date('invalid') as any,
      });
      const entry = makeEntry({
        scheduled_start: new Date('2024-01-15T09:00:00Z'),
        is_recurring: true,
        recurrence_pattern: pattern,
      });

      const result = generateOccurrences(entry, new Date('2024-01-01'), new Date('2024-01-31'));

      expect(result).toHaveLength(1);
      expect(result[0].toISOString()).toBe(new Date('2024-01-15T09:00:00Z').toISOString());
    });
  });
});

describe('calendar master occurrence', () => {
  it('includes the first event exactly once and retains the subsequent-only default', () => {
    const entry = makeEntry({ is_recurring: true, scheduled_start: new Date('2024-01-15T09:00:00'), scheduled_end: new Date('2024-01-15T10:00:00'),
      recurrence_pattern: makePattern({ startDate: new Date('2024-01-15T00:00:00'), count: 3 }) });
    const dates = (includeMaster: boolean) => generateOccurrences(entry, new Date('2024-01-14T00:00:00'), new Date('2024-01-19T00:00:00'), { includeMaster }).map(date => date.getDate());
    expect(dates(true)).toEqual([15, 16, 17]);
    expect(dates(false)).toEqual([16, 17]);
  });

  it('applies exceptions and holidays to the first event as to later occurrences', () => {
    const entry = makeEntry({ is_recurring: true, scheduled_start: new Date('2024-01-15T09:00:00'), scheduled_end: new Date('2024-01-15T10:00:00'),
      recurrence_pattern: makePattern({ startDate: new Date('2024-01-15T00:00:00'), count: 3, exceptions: [new Date('2024-01-15T09:00:00')] }) });
    expect(generateOccurrences(entry, new Date('2024-01-14T00:00:00'), new Date('2024-01-19T00:00:00'), {
      includeMaster: true, holidays: [{ holiday_date: '2024-01-16', is_recurring: false } as any],
    }).map(date => date.getDate())).toEqual([17]);
  });
});

describe('nth-weekday series', () => {
  // Anchored in UTC so the dates are independent of the host zone (see the
  // zoned suite for the DST contract and the legacy cases below for the
  // zone-less path, whose day boundaries follow the host clock).
  it('expands "first Thursday of each month" instead of the dtstart day-of-month', () => {
    const entry = makeEntry({
      is_recurring: true,
      scheduled_start: new Date('2026-06-04T14:15:00Z'),
      scheduled_end: new Date('2026-06-04T15:15:00Z'),
      recurrence_pattern: makePattern({
        frequency: 'monthly',
        interval: 1,
        startDate: new Date('2026-06-04T14:15:00Z'),
        daysOfWeek: [3],
        weekOfMonth: 1,
        timeZone: 'UTC',
      }),
    });

    const result = generateOccurrences(entry, new Date('2026-06-01T00:00:00Z'), new Date('2026-09-30T00:00:00Z'), {
      includeMaster: true,
    });

    expect(result.map((date) => date.toISOString().slice(0, 10))).toEqual([
      '2026-06-04',
      '2026-07-02',
      '2026-08-06',
      '2026-09-03',
    ]);
  });

  // Anchored in UTC so the assertion is independent of the host zone.
  it('expands "last Friday of each month"', () => {
    const entry = makeEntry({
      is_recurring: true,
      scheduled_start: new Date('2026-01-30T12:00:00Z'),
      scheduled_end: new Date('2026-01-30T13:00:00Z'),
      recurrence_pattern: makePattern({
        frequency: 'monthly',
        startDate: new Date('2026-01-30T12:00:00Z'),
        daysOfWeek: [4],
        weekOfMonth: -1,
        timeZone: 'UTC',
      }),
    });

    const result = generateOccurrences(entry, new Date('2026-01-01T00:00:00Z'), new Date('2026-04-30T00:00:00Z'), {
      includeMaster: true,
    });

    expect(result.map((date) => date.toISOString().slice(0, 10))).toEqual([
      '2026-01-30',
      '2026-02-27',
      '2026-03-27',
      '2026-04-24',
    ]);
  });

  it('skips months without a fifth weekday instead of falling back to the fourth', () => {
    const entry = makeEntry({
      is_recurring: true,
      scheduled_start: new Date('2026-01-28T12:00:00Z'),
      scheduled_end: new Date('2026-01-28T13:00:00Z'),
      recurrence_pattern: makePattern({
        frequency: 'monthly',
        startDate: new Date('2026-01-28T12:00:00Z'),
        daysOfWeek: [2],
        // A "5th Wednesday" rule is expressed as BYSETPOS=-1 only when it is the
        // last one; an explicit 4th-week rule must never slide into week five.
        weekOfMonth: 4,
        timeZone: 'UTC',
      }),
    });

    const result = generateOccurrences(entry, new Date('2026-01-01T00:00:00Z'), new Date('2026-03-31T00:00:00Z'), {
      includeMaster: true,
    });

    expect(result.map((date) => date.toISOString().slice(0, 10))).toEqual([
      '2026-01-28',
      '2026-02-25',
      '2026-03-25',
    ]);
  });

  // The zone-less path is what every pre-existing JSONB pattern still takes, so
  // weekOfMonth has to work there too. Asserted on local date parts at midday,
  // because that path's day boundaries follow the host clock.
  it('expands an nth-weekday rule on the legacy zone-less path', () => {
    const localStart = new Date(2026, 5, 4, 12, 0, 0); // Thu 4 Jun 2026, host-local noon
    const entry = makeEntry({
      is_recurring: true,
      scheduled_start: localStart,
      scheduled_end: new Date(2026, 5, 4, 13, 0, 0),
      recurrence_pattern: makePattern({
        frequency: 'monthly',
        interval: 1,
        startDate: localStart,
        daysOfWeek: [3],
        weekOfMonth: 1,
      }),
    });

    const result = generateOccurrences(entry, new Date(2026, 5, 1), new Date(2026, 8, 30), {
      includeMaster: true,
    });

    expect(result.map((date) => [date.getMonth(), date.getDate()])).toEqual([
      [5, 4], [6, 2], [7, 6], [8, 3],
    ]);
    expect(result.every((date) => date.getHours() === 12)).toBe(true);
  });

  it('expands a last-weekday rule on the legacy zone-less path', () => {
    const localStart = new Date(2026, 0, 30, 12, 0, 0); // Fri 30 Jan 2026
    const entry = makeEntry({
      is_recurring: true,
      scheduled_start: localStart,
      scheduled_end: new Date(2026, 0, 30, 13, 0, 0),
      recurrence_pattern: makePattern({
        frequency: 'monthly',
        startDate: localStart,
        daysOfWeek: [4],
        weekOfMonth: -1,
      }),
    });

    const result = generateOccurrences(entry, new Date(2026, 0, 1), new Date(2026, 3, 30), {
      includeMaster: true,
    });

    expect(result.map((date) => [date.getMonth(), date.getDate()])).toEqual([
      [0, 30], [1, 27], [2, 27], [3, 24],
    ]);
  });
});

describe('time-zone anchored series', () => {
  const nyEntry = () =>
    makeEntry({
      is_recurring: true,
      // 10:15 America/New_York during EDT.
      scheduled_start: new Date('2026-10-01T14:15:00Z'),
      scheduled_end: new Date('2026-10-01T15:15:00Z'),
      recurrence_pattern: makePattern({
        frequency: 'monthly',
        startDate: new Date('2026-10-01T14:15:00Z'),
        daysOfWeek: [3],
        weekOfMonth: 1,
        timeZone: 'America/New_York',
      }),
    });

  it('keeps 10:15 local across the DST boundary (14:15Z in EDT, 15:15Z in EST)', () => {
    const result = generateOccurrences(nyEntry(), new Date('2026-10-01T00:00:00Z'), new Date('2027-01-31T00:00:00Z'), {
      includeMaster: true,
    });

    expect(result.map((date) => date.toISOString())).toEqual([
      '2026-10-01T14:15:00.000Z',
      '2026-11-05T15:15:00.000Z',
      '2026-12-03T15:15:00.000Z',
      '2027-01-07T15:15:00.000Z',
    ]);
  });

  it('keeps the stored first start exactly once in a repeated DST hour', () => {
    const start = new Date('2026-11-01T06:30:00.123Z'); // 1:30 a.m. after the clocks fall back
    const entry = makeEntry({
      is_recurring: true,
      scheduled_start: start,
      recurrence_pattern: makePattern({ startDate: start, count: 2, timeZone: 'America/New_York' }),
    });
    expect(generateOccurrences(entry, start, new Date('2026-11-02T12:00:00Z'), { includeMaster: true }))
      .toEqual([start, new Date('2026-11-02T06:30:00.123Z')]);
  });

  it('honours exceptions on a zoned series', () => {
    const entry = nyEntry();
    entry.recurrence_pattern!.exceptions = [new Date('2026-12-03T00:00:00Z')];

    const result = generateOccurrences(entry, new Date('2026-10-01T00:00:00Z'), new Date('2027-01-31T00:00:00Z'), {
      includeMaster: true,
    });

    expect(result.map((date) => date.toISOString().slice(0, 10))).toEqual([
      '2026-10-01',
      '2026-11-05',
      '2027-01-07',
    ]);
  });

  it('moves a legacy exclusion across UTC midnight without excluding the next slot', () => {
    const first = new Date('2027-03-10T00:30:00Z');
    const original = {
      scheduled_start: first,
      is_all_day: false,
      recurrence_pattern: makePattern({
        startDate: first, count: 3, timeZone: 'America/New_York',
        exceptions: [new Date('2027-03-11T00:00:00Z')],
      }),
    };
    const movedStart = new Date('2027-03-09T23:30:00Z');
    const moved = rescheduleScheduleSeries(original, first, { ...original, scheduled_start: movedStart });
    expect(generateOccurrences(
      { ...original, ...moved }, movedStart, new Date('2027-03-12T00:00:00Z'), { includeMaster: true },
    )).toEqual([movedStart, new Date('2027-03-11T23:30:00Z')]);
  });

  it('clamps an unbounded zoned series to the requested window', () => {
    const result = generateOccurrences(nyEntry(), new Date('2026-11-01T00:00:00Z'), new Date('2026-11-30T00:00:00Z'), {
      includeMaster: true,
    });

    expect(result.map((date) => date.toISOString())).toEqual(['2026-11-05T15:15:00.000Z']);
  });

  it('falls back to UTC expansion for an unknown zone instead of throwing', () => {
    const entry = nyEntry();
    entry.recurrence_pattern!.timeZone = 'Mars/Olympus_Mons';

    const result = generateOccurrences(entry, new Date('2026-10-01T00:00:00Z'), new Date('2026-12-31T00:00:00Z'), {
      includeMaster: true,
    });

    expect(result.length).toBeGreaterThan(0);
  });

  it('computes the anchor weekday in the series calendar across UTC midnight and all-day boundaries', () => {
    // 2027-03-08T03:15:00Z is Monday in UTC, but Sunday 2027-03-07 22:15 in America/New_York.
    const instant = new Date('2027-03-08T03:15:00Z');
    expect(
      scheduleRecurrenceAnchorWeekday({
        scheduled_start: instant,
        is_all_day: false,
        recurrence_pattern: makePattern({ startDate: instant, frequency: 'weekly', interval: 2, timeZone: 'America/New_York' }),
      })
    ).toBe(6); // Sunday

    expect(
      scheduleRecurrenceAnchorWeekday({
        scheduled_start: instant,
        is_all_day: false,
        recurrence_pattern: makePattern({ startDate: instant, frequency: 'weekly', interval: 2, timeZone: 'UTC' }),
      })
    ).toBe(0); // Monday

    // All-day anchor uses UTC calendar date regardless of host TZ.
    expect(
      scheduleRecurrenceAnchorWeekday({
        scheduled_start: new Date('2027-03-07T00:00:00Z'),
        is_all_day: true,
        recurrence_pattern: makePattern({ startDate: new Date('2027-03-07T00:00:00Z'), frequency: 'weekly', interval: 2 }),
      })
    ).toBe(6); // Sunday
  });
});
