import { describe, expect, it } from 'vitest';
import {
  isRelativeRangeToken,
  monthOfRelativeRange,
  RELATIVE_RANGE_LABELS,
  RELATIVE_RANGE_TOKENS,
  resolveRelativeRange,
} from './relativeRange';

describe('resolveRelativeRange', () => {
  it('ends every rolling window on the last complete day', () => {
    // Today is never included: a 07:00 send that claimed to cover "today" would
    // cover seven hours of it, and a retry would change the number.
    expect(resolveRelativeRange('last7Days', '2026-03-10')).toEqual({ from: '2026-03-03', to: '2026-03-09' });
    expect(resolveRelativeRange('last30Days', '2026-03-10')).toEqual({ from: '2026-02-08', to: '2026-03-09' });
    expect(resolveRelativeRange('last90Days', '2026-03-10')).toEqual({ from: '2025-12-10', to: '2026-03-09' });
  });

  it('includes today only for month-to-date, which says so', () => {
    expect(resolveRelativeRange('monthToDate', '2026-03-10')).toEqual({ from: '2026-03-01', to: '2026-03-10' });
    expect(resolveRelativeRange('monthToDate', '2026-03-01')).toEqual({ from: '2026-03-01', to: '2026-03-01' });
  });

  it('resolves the previous ISO week whatever weekday it is asked on', () => {
    // 2026-03-10 is a Tuesday; the previous ISO week is Mon 2026-03-02 .. Sun 2026-03-08.
    expect(resolveRelativeRange('previousWeek', '2026-03-10')).toEqual({ from: '2026-03-02', to: '2026-03-08' });
    // Asked on the Monday itself.
    expect(resolveRelativeRange('previousWeek', '2026-03-09')).toEqual({ from: '2026-03-02', to: '2026-03-08' });
    // Asked on the Sunday, which ISO counts as the END of its week, not the start.
    expect(resolveRelativeRange('previousWeek', '2026-03-15')).toEqual({ from: '2026-03-02', to: '2026-03-08' });
  });

  it('crosses a year boundary in a week without drifting', () => {
    // 2027-01-02 is a Saturday; its ISO week starts Mon 2026-12-28.
    expect(resolveRelativeRange('previousWeek', '2027-01-02')).toEqual({ from: '2026-12-21', to: '2026-12-27' });
  });

  it('resolves previous month at every month end, leap February included', () => {
    // The trap: naive "subtract one month" from Jan 31 lands in March.
    expect(resolveRelativeRange('previousMonth', '2026-01-31')).toEqual({ from: '2025-12-01', to: '2025-12-31' });
    expect(resolveRelativeRange('previousMonth', '2026-03-31')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    // 2028 is a leap year.
    expect(resolveRelativeRange('previousMonth', '2028-03-31')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(resolveRelativeRange('previousMonth', '2026-03-01')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(resolveRelativeRange('previousMonth', '2026-01-01')).toEqual({ from: '2025-12-01', to: '2025-12-31' });
    expect(resolveRelativeRange('previousMonth', '2026-05-15')).toEqual({ from: '2026-04-01', to: '2026-04-30' });
  });

  it('resolves rolling windows across a DST change by calendar days, not hours', () => {
    // The US spring-forward weekend of 2026 (Mar 8). A day-count window must
    // still be exactly seven calendar days: an hour-arithmetic version would be
    // one hour short and could land on the wrong day.
    expect(resolveRelativeRange('last7Days', '2026-03-09')).toEqual({ from: '2026-03-02', to: '2026-03-08' });
    // Europe's autumn fall-back (Oct 25 2026).
    expect(resolveRelativeRange('last7Days', '2026-10-26')).toEqual({ from: '2026-10-19', to: '2026-10-25' });
  });

  it('refuses a "today" that is not a YYYY-MM-DD day', () => {
    expect(() => resolveRelativeRange('last7Days', 'tomorrow')).toThrow();
    expect(() => resolveRelativeRange('last7Days', '2026-3-1')).toThrow();
  });
});

describe('monthOfRelativeRange', () => {
  it('names the previous calendar month at a month end', () => {
    expect(monthOfRelativeRange('previousMonth', '2026-01-31')).toBe('2025-12');
    expect(monthOfRelativeRange('previousMonth', '2026-03-01')).toBe('2026-02');
    expect(monthOfRelativeRange('monthToDate', '2026-03-10')).toBe('2026-03');
  });
});

describe('token catalogue', () => {
  it('labels every token and recognizes only those', () => {
    for (const token of RELATIVE_RANGE_TOKENS) {
      expect(RELATIVE_RANGE_LABELS[token].key.startsWith('scheduledReports.range.')).toBe(true);
      expect(RELATIVE_RANGE_LABELS[token].defaultValue.length).toBeGreaterThan(0);
      expect(isRelativeRangeToken(token)).toBe(true);
    }
    expect(isRelativeRangeToken('lastYear')).toBe(false);
    expect(isRelativeRangeToken(undefined)).toBe(false);
  });
});
