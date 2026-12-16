import { describe, expect, it } from 'vitest';
import {
  BusinessHoursScheduleError,
  getBusinessWindowForLocalDay,
  isWithinBusinessHours,
  parseTimeOfDayMinutes,
  segmentSpanByBusinessHours,
  type BusinessHoursScheduleInput,
} from '../businessHoursSegmentation';

// Entry times in the format Postgres `time` columns return.
const weekdays = (timezone = 'UTC'): BusinessHoursScheduleInput => ({
  timezone,
  is_24x7: false,
  entries: [0, 1, 2, 3, 4, 5, 6].map((day) => ({
    day_of_week: day, start_time: '08:00:00', end_time: '18:00:00', is_enabled: day >= 1 && day <= 5,
  })),
  holidays: [],
});

describe('parseTimeOfDayMinutes', () => {
  it('reads HH:MM and HH:MM:SS as the same minute of day', () => {
    expect(parseTimeOfDayMinutes('18:00')).toBe(1080);
    expect(parseTimeOfDayMinutes('18:00:00')).toBe(1080);
    expect(parseTimeOfDayMinutes('18:00:00.000000')).toBe(1080);
    expect(parseTimeOfDayMinutes('08:30:30')).toBe(510.5);
    expect(parseTimeOfDayMinutes('24:00:00')).toBe(1440);
  });

  it('rejects malformed or out-of-range values', () => {
    for (const value of ['', '6pm', '18', '18:0', '25:00', '24:01', '12:60', '12:00:60', null, undefined]) {
      expect(() => parseTimeOfDayMinutes(value as string)).toThrow(BusinessHoursScheduleError);
    }
  });
});

describe('business hours boundaries with HH:MM:SS entries', () => {
  // 2024-01-16 is a Tuesday.
  it('opening is inclusive and closing is exclusive', () => {
    const schedule = weekdays();
    expect(isWithinBusinessHours(schedule, new Date('2024-01-16T07:59:59.999Z'))).toBe(false);
    expect(isWithinBusinessHours(schedule, new Date('2024-01-16T08:00:00.000Z'))).toBe(true);
    expect(isWithinBusinessHours(schedule, new Date('2024-01-16T17:59:59.999Z'))).toBe(true);
    expect(isWithinBusinessHours(schedule, new Date('2024-01-16T18:00:00.000Z'))).toBe(false);
  });

  it('segments a day at exactly the stored opening and closing instants', () => {
    const segments = segmentSpanByBusinessHours(
      weekdays(), new Date('2024-01-16T00:00:00.000Z'), new Date('2024-01-17T00:00:00.000Z'),
    );
    expect(segments.map((s) => [s.start.toISOString(), s.end.toISOString(), s.isBusinessHours])).toEqual([
      ['2024-01-16T00:00:00.000Z', '2024-01-16T08:00:00.000Z', false],
      ['2024-01-16T08:00:00.000Z', '2024-01-16T18:00:00.000Z', true],
      ['2024-01-16T18:00:00.000Z', '2024-01-17T00:00:00.000Z', false],
    ]);
  });

  it('returns the local-day window as UTC instants, or null when the day has no business time', () => {
    const schedule = weekdays('America/New_York');
    expect(getBusinessWindowForLocalDay(schedule, new Date(2024, 0, 16))).toEqual({
      start: new Date('2024-01-16T13:00:00.000Z'),
      end: new Date('2024-01-16T23:00:00.000Z'),
    });
    expect(getBusinessWindowForLocalDay(schedule, new Date(2024, 0, 14))).toBeNull(); // Sunday
    expect(getBusinessWindowForLocalDay(
      { ...schedule, holidays: [{ holiday_date: '2024-01-16', is_recurring: false }] },
      new Date(2024, 0, 16),
    )).toBeNull();
    const inverted = {
      ...schedule,
      entries: schedule.entries.map((e) => ({ ...e, start_time: '18:00:00', end_time: '08:00:00' })),
    };
    expect(getBusinessWindowForLocalDay(inverted, new Date(2024, 0, 16))).toBeNull();
  });
});
