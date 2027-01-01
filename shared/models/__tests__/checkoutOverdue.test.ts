import { describe, expect, it } from 'vitest';
import {
  checkoutDueDate,
  checkoutOverdueAt,
  checkoutOverdueAtSql,
  isCheckoutOverdue,
  isDateOnlyExpectedCheckin,
  normalizeCheckoutTimezone,
  openCheckoutOverdueSql,
} from '../checkoutOverdue';

// A bare date is stored as UTC midnight (the check-out dialog, the holder-row edit and the REST API all do this).
const dateOnly = (date: string) => `${date}T00:00:00.000Z`;
const open = (expected: string | Date | null | undefined) => ({ state: 'open', checked_in_at: null, expected_checkin_at: expected });

describe('isCheckoutOverdue: date-only expected check-in (due through the whole tenant-local day)', () => {
  const NOON_UTC = new Date('2026-12-13T12:00:00.000Z');

  it('yesterday is overdue, today and tomorrow are not (UTC tenant)', () => {
    expect(isCheckoutOverdue(open(dateOnly('2026-12-12')), NOON_UTC, 'UTC')).toBe(true);
    expect(isCheckoutOverdue(open(dateOnly('2026-12-13')), NOON_UTC, 'UTC')).toBe(false);
    expect(isCheckoutOverdue(open(dateOnly('2026-12-14')), NOON_UTC, 'UTC')).toBe(false);
  });

  it('a checkout due today stays due until the last millisecond of the day and is overdue at the next midnight', () => {
    expect(isCheckoutOverdue(open(dateOnly('2026-12-13')), new Date('2026-12-13T23:59:59.999Z'), 'UTC')).toBe(false);
    expect(isCheckoutOverdue(open(dateOnly('2026-12-13')), new Date('2026-12-14T00:00:00.000Z'), 'UTC')).toBe(true);
  });

  it('west of UTC (America/Los_Angeles, UTC-8): overdue at local midnight, not at UTC midnight', () => {
    const tz = 'America/Los_Angeles';
    // Due 2026-12-13. UTC midnight of the 14th is still 16:00 on the 13th in Los Angeles: due, not overdue.
    expect(isCheckoutOverdue(open(dateOnly('2026-12-13')), new Date('2026-12-14T00:00:00.000Z'), tz)).toBe(false);
    expect(isCheckoutOverdue(open(dateOnly('2026-12-13')), new Date('2026-12-14T07:59:59.999Z'), tz)).toBe(false);
    // 2026-12-14T08:00Z is local midnight starting the 14th.
    expect(isCheckoutOverdue(open(dateOnly('2026-12-13')), new Date('2026-12-14T08:00:00.000Z'), tz)).toBe(true);
    expect(checkoutOverdueAt(dateOnly('2026-12-13'), tz)?.toISOString()).toBe('2026-12-14T08:00:00.000Z');
  });

  it('east of UTC (Pacific/Auckland, UTC+13 in December): overdue at local midnight, before UTC midnight', () => {
    const tz = 'Pacific/Auckland';
    // Local midnight starting the 14th in Auckland is 2026-12-13T11:00Z.
    expect(checkoutOverdueAt(dateOnly('2026-12-13'), tz)?.toISOString()).toBe('2026-12-13T11:00:00.000Z');
    expect(isCheckoutOverdue(open(dateOnly('2026-12-13')), new Date('2026-12-13T10:59:59.999Z'), tz)).toBe(false);
    expect(isCheckoutOverdue(open(dateOnly('2026-12-13')), new Date('2026-12-13T11:00:00.000Z'), tz)).toBe(true);
    // The due date is the date as entered, never shifted by the timezone.
    expect(checkoutDueDate(dateOnly('2026-12-13'), tz)).toBe('2026-12-13');
    expect(checkoutDueDate(dateOnly('2026-12-13'), 'America/Los_Angeles')).toBe('2026-12-13');
  });

  it('a midnight that falls in a DST gap resolves to the first instant of the day', () => {
    // America/Santiago springs forward at 00:00 on 2026-09-06: the day starts at 01:00 local (04:00Z).
    expect(checkoutOverdueAt(dateOnly('2026-09-05'), 'America/Santiago')?.toISOString()).toBe('2026-09-06T04:00:00.000Z');
  });
});

describe('isCheckoutOverdue: explicit timed deadlines', () => {
  const deadline = '2026-12-13T15:30:00.000Z';

  it('is overdue from the deadline itself, regardless of the tenant timezone', () => {
    for (const tz of ['UTC', 'America/Los_Angeles', 'Pacific/Auckland']) {
      expect(isCheckoutOverdue(open(deadline), new Date('2026-12-13T15:29:59.999Z'), tz)).toBe(false);
      expect(isCheckoutOverdue(open(deadline), new Date(deadline), tz)).toBe(true);
      expect(checkoutOverdueAt(deadline, tz)?.toISOString()).toBe(deadline);
    }
  });

  it('dates a timed deadline on its tenant-local calendar day', () => {
    expect(checkoutDueDate('2026-12-14T03:00:00.000Z', 'America/Los_Angeles')).toBe('2026-12-13');
    expect(checkoutDueDate('2026-12-13T20:00:00.000Z', 'Pacific/Auckland')).toBe('2026-12-14');
    expect(isDateOnlyExpectedCheckin('2026-12-13T00:00:00.001Z')).toBe(false);
    expect(isDateOnlyExpectedCheckin(dateOnly('2026-12-13'))).toBe(true);
  });
});

describe('isCheckoutOverdue: non-overdue states and inputs', () => {
  const NOW = new Date('2026-12-13T12:00:00.000Z');
  const past = dateOnly('2026-01-01');

  it('is not overdue without an expected date, or with an unparseable one', () => {
    expect(isCheckoutOverdue(open(null), NOW)).toBe(false);
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: null }, NOW)).toBe(false);
    expect(isCheckoutOverdue(open(''), NOW)).toBe(false);
    expect(isCheckoutOverdue(open('not a date'), NOW)).toBe(false);
  });

  it('is not overdue once checked in or when the state is not open', () => {
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: '2026-02-01T00:00:00Z', expected_checkin_at: past }, NOW)).toBe(false);
    expect(isCheckoutOverdue({ state: 'closed', checked_in_at: null, expected_checkin_at: past }, NOW)).toBe(false);
    expect(isCheckoutOverdue({ state: 'requested', checked_in_at: null, expected_checkin_at: past }, NOW)).toBe(false);
    expect(isCheckoutOverdue({ checked_in_at: null, expected_checkin_at: past }, NOW)).toBe(false);
  });

  it('accepts the reference clock as epoch milliseconds and defaults an invalid timezone to UTC', () => {
    expect(isCheckoutOverdue(open('2026-12-13T11:00:00Z'), NOW.getTime())).toBe(true);
    expect(normalizeCheckoutTimezone('Not/AZone')).toBe('UTC');
    expect(normalizeCheckoutTimezone("UTC'; DROP TABLE checkouts; --")).toBe('UTC');
    expect(normalizeCheckoutTimezone(undefined)).toBe('UTC');
    expect(normalizeCheckoutTimezone(' Europe/Berlin ')).toBe('Europe/Berlin');
    expect(isCheckoutOverdue(open(dateOnly('2026-12-13')), new Date('2026-12-14T00:00:00Z'), 'Not/AZone')).toBe(true);
  });
});

describe('openCheckoutOverdueSql', () => {
  it('compares the overdue instant (next tenant-local midnight for a date-only value) with the clock', () => {
    expect(openCheckoutOverdueSql('ck', 'America/Los_Angeles')).toBe(
      "ck.state = 'open' AND ck.checked_in_at IS NULL AND ck.expected_checkin_at IS NOT NULL AND " +
        "(CASE WHEN (ck.expected_checkin_at AT TIME ZONE 'UTC')::time = TIME '00:00:00' " +
        "THEN (((ck.expected_checkin_at AT TIME ZONE 'UTC')::date + 1)::timestamp AT TIME ZONE 'America/Los_Angeles') " +
        'ELSE ck.expected_checkin_at END) <= now()',
    );
    expect(checkoutOverdueAtSql('c', 'ts.tz')).toContain('AT TIME ZONE ts.tz');
  });

  it('never inlines an unvalidated timezone, and rejects an alias that is not a plain identifier', () => {
    expect(openCheckoutOverdueSql('ck', "x'; DROP TABLE checkouts; --")).toContain("AT TIME ZONE 'UTC'");
    expect(() => openCheckoutOverdueSql('ck; DROP TABLE checkouts')).toThrow();
  });
});
