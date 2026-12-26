import { describe, expect, it } from 'vitest';
import {
  computeNextRunAfterDispatch,
  computeNextRunAt,
  isSameCadence,
  rebaseNextRunAt,
  toRecurrenceRule,
  weekdayToken,
} from './nextRun';

/** The wall clock, in `timeZone`, of the instant a schedule resolved to. */
function wallClock(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(instant);
}

describe('weekdayToken', () => {
  it('maps ISO weekdays onto the recurrence engine tokens', () => {
    expect(weekdayToken(1)).toBe('mon');
    expect(weekdayToken(7)).toBe('sun');
    expect(() => weekdayToken(0)).toThrow();
    expect(() => weekdayToken(8)).toThrow();
  });
});

describe('toRecurrenceRule', () => {
  it('builds open-ended weekly and monthly rules the shared engine accepts', () => {
    expect(toRecurrenceRule({ frequency: 'weekly', weekday: 3 })).toEqual({
      frequency: 'weekly',
      interval: 1,
      weekdays: ['wed'],
      end: { type: 'never' },
    });
    expect(toRecurrenceRule({ frequency: 'monthly', day: 'last' })).toEqual({
      frequency: 'monthly',
      interval: 1,
      on: { type: 'dayOfMonth', day: 'last' },
      end: { type: 'never' },
    });
  });
});

describe('computeNextRunAt', () => {
  it('fires on the asked weekday at the asked wall clock', () => {
    // Tuesday 2026-03-10 10:00 UTC; next Wednesday 07:00 UTC.
    const next = computeNextRunAt(
      { frequency: 'weekly', weekday: 3 },
      '07:00',
      'UTC',
      new Date('2026-03-10T10:00:00Z'),
    );
    expect(next.toISOString()).toBe('2026-03-11T07:00:00.000Z');
  });

  it('skips today when its send time has already passed', () => {
    // It is Wednesday 08:00, the 07:00 slot is gone: the next one is a week out.
    const next = computeNextRunAt(
      { frequency: 'weekly', weekday: 3 },
      '07:00',
      'UTC',
      new Date('2026-03-11T08:00:00Z'),
    );
    expect(next.toISOString()).toBe('2026-03-18T07:00:00.000Z');
  });

  it('takes today when its send time is still ahead', () => {
    const next = computeNextRunAt(
      { frequency: 'weekly', weekday: 3 },
      '07:00',
      'UTC',
      new Date('2026-03-11T06:59:00Z'),
    );
    expect(next.toISOString()).toBe('2026-03-11T07:00:00.000Z');
  });

  it('keeps the wall clock across a spring-forward change', () => {
    // US DST starts 2026-03-08. A Monday 07:00 New York schedule asked on
    // Friday 2026-03-06 lands on 2026-03-09 at 07:00 LOCAL — 11:00Z, not the
    // 12:00Z that a fixed-offset calculation would produce.
    const next = computeNextRunAt(
      { frequency: 'weekly', weekday: 1 },
      '07:00',
      'America/New_York',
      new Date('2026-03-06T12:00:00Z'),
    );
    expect(wallClock(next, 'America/New_York')).toBe('2026-03-09, 07:00');
    expect(next.toISOString()).toBe('2026-03-09T11:00:00.000Z');
  });

  it('keeps the wall clock across an autumn fall-back change', () => {
    // US DST ends 2026-11-01. A Monday 07:00 New York schedule asked the Friday
    // before lands on 2026-11-02 07:00 local = 12:00Z.
    const next = computeNextRunAt(
      { frequency: 'weekly', weekday: 1 },
      '07:00',
      'America/New_York',
      new Date('2026-10-30T12:00:00Z'),
    );
    expect(wallClock(next, 'America/New_York')).toBe('2026-11-02, 07:00');
    expect(next.toISOString()).toBe('2026-11-02T12:00:00.000Z');
  });

  it('resolves a send time inside the spring-forward gap forward, not away', () => {
    // 02:30 does not exist on 2026-03-08 in New York. The schedule must still
    // fire that day rather than silently skip a month of sends.
    const next = computeNextRunAt(
      { frequency: 'weekly', weekday: 7 },
      '02:30',
      'America/New_York',
      new Date('2026-03-07T12:00:00Z'),
    );
    expect(next.toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(wallClock(next, 'America/New_York')).toBe('2026-03-08, 03:30');
  });

  it('clamps a monthly 31st to the last day of a short month instead of skipping it', () => {
    // Asked at the end of January: February has no 31st, so the Feb occurrence
    // is the 28th. Skipping it would silently lose a month's report.
    const next = computeNextRunAt(
      { frequency: 'monthly', day: 31 },
      '07:00',
      'UTC',
      new Date('2026-01-31T08:00:00Z'),
    );
    expect(next.toISOString()).toBe('2026-02-28T07:00:00.000Z');
  });

  it('clamps the 31st to Feb 29 in a leap year', () => {
    const next = computeNextRunAt(
      { frequency: 'monthly', day: 31 },
      '07:00',
      'UTC',
      new Date('2028-01-31T08:00:00Z'),
    );
    expect(next.toISOString()).toBe('2028-02-29T07:00:00.000Z');
  });

  it('honours "last day of the month"', () => {
    const next = computeNextRunAt(
      { frequency: 'monthly', day: 'last' },
      '23:00',
      'UTC',
      new Date('2026-04-01T00:00:00Z'),
    );
    expect(next.toISOString()).toBe('2026-04-30T23:00:00.000Z');
  });

  it('uses the tenant day, not the server day, at a timezone boundary', () => {
    // 2026-03-11T02:00Z is still March 10 in Los Angeles. A Wednesday (the
    // 11th) 07:00 LA schedule is therefore the next day locally, 14:00Z — a
    // UTC-day calculation would place it a week later.
    const next = computeNextRunAt(
      { frequency: 'weekly', weekday: 3 },
      '07:00',
      'America/Los_Angeles',
      new Date('2026-03-11T02:00:00Z'),
    );
    expect(wallClock(next, 'America/Los_Angeles')).toBe('2026-03-11, 07:00');
    expect(next.toISOString()).toBe('2026-03-11T14:00:00.000Z');
  });

  it('crosses the date line: a Pacific/Auckland day is ahead of UTC', () => {
    // 2026-03-10T20:00Z is already Wednesday the 11th in Auckland, 09:00 local,
    // so a Wednesday 07:00 schedule has missed today and goes to next week.
    const next = computeNextRunAt(
      { frequency: 'weekly', weekday: 3 },
      '07:00',
      'Pacific/Auckland',
      new Date('2026-03-10T20:00:00Z'),
    );
    expect(wallClock(next, 'Pacific/Auckland')).toBe('2026-03-18, 07:00');
  });

  it('always returns an instant strictly after the reference moment', () => {
    const reference = new Date('2026-03-11T07:00:00Z');
    const next = computeNextRunAt({ frequency: 'weekly', weekday: 3 }, '07:00', 'UTC', reference);
    expect(next.getTime()).toBeGreaterThan(reference.getTime());
  });
});

describe('rebaseNextRunAt', () => {
  it('keeps the clamped pending month when the previous month has already sent', () => {
    expect(rebaseNextRunAt({ frequency: 'monthly', day: 31 }, '07:00', 'America/New_York',
      new Date('2026-01-31T08:00:00Z'), {
        nextRunAt: new Date('2026-02-28T07:00:00Z'), timeZone: 'UTC',
      })).toEqual(new Date('2026-02-28T12:00:00Z'));
  });

  it('resolves the pending send inside a DST gap in the new timezone', () => {
    expect(rebaseNextRunAt({ frequency: 'weekly', weekday: 7 }, '02:30', 'America/New_York',
      new Date('2026-03-07T12:00:00Z'), {
        nextRunAt: new Date('2026-03-08T02:30:00Z'), timeZone: 'UTC',
      })).toEqual(new Date('2026-03-08T07:30:00Z'));
  });
});

describe('computeNextRunAfterDispatch', () => {
  const monday = { frequency: 'weekly' as const, weekday: 1 };
  const now = new Date('2026-12-14T15:00:00Z'); // Monday 10:00 in New York

  it('does not send twice on a day whose occurrence already went out', () => {
    expect(computeNextRunAfterDispatch(monday, '15:00', 'America/New_York', '2026-12-14T12:00:00Z', now))
      .toEqual(new Date('2026-12-21T20:00:00Z'));
  });

  it('moves to the next month when a monthly day was already spent', () => {
    expect(computeNextRunAfterDispatch({ frequency: 'monthly', day: 31 }, '18:00', 'UTC',
      new Date('2026-01-31T07:00:00Z'), new Date('2026-01-31T09:00:00Z')))
      .toEqual(new Date('2026-02-28T18:00:00Z'));
  });

  it('still sends later today when today has not gone out', () => {
    const today = new Date('2026-12-14T20:00:00Z');
    expect(computeNextRunAfterDispatch(monday, '15:00', 'America/New_York', null, now)).toEqual(today);
    expect(computeNextRunAfterDispatch(monday, '15:00', 'America/New_York', '2026-12-07T12:00:00Z', now)).toEqual(today);
  });

  it('compares days on the tenant calendar, not in UTC', () => {
    // 02:00Z on the 15th is still Monday evening in New York.
    expect(computeNextRunAfterDispatch(monday, '23:00', 'America/New_York',
      new Date('2026-12-15T02:00:00Z'), new Date('2026-12-15T03:00:00Z')))
      .toEqual(new Date('2026-12-22T04:00:00Z'));
  });
});

it('isSameCadence compares the day and the time, whatever the key order', () => {
  const stored = { recurrence: { weekday: 1, frequency: 'weekly' as const }, sendTime: '07:00' };
  expect(isSameCadence({ recurrence: { frequency: 'weekly', weekday: 1 }, sendTime: '07:00' }, stored)).toBe(true);
  expect(isSameCadence({ recurrence: { frequency: 'weekly', weekday: 2 }, sendTime: '07:00' }, stored)).toBe(false);
  expect(isSameCadence({ recurrence: { frequency: 'weekly', weekday: 1 }, sendTime: '08:00' }, stored)).toBe(false);
  expect(isSameCadence({ recurrence: { frequency: 'monthly', day: 1 }, sendTime: '07:00' }, stored)).toBe(false);
});
