import { describe, expect, it } from 'vitest';
import { expectedCheckinToLocalDate, formatExpectedCheckinDate, isDateOnlyExpectedCheckin } from './checkoutUiUtils';

describe('expected check-in display (date-only vs timed deadline)', () => {
  it('treats exactly UTC midnight (how a bare date is stored) as a calendar date', () => {
    expect(isDateOnlyExpectedCheckin('2026-12-20T00:00:00.000Z')).toBe(true);
    expect(isDateOnlyExpectedCheckin('2026-12-20')).toBe(true);
    expect(isDateOnlyExpectedCheckin('2026-12-20T15:30:00.000Z')).toBe(false);
    expect(isDateOnlyExpectedCheckin(null)).toBe(false);
  });

  it('shows a date-only value as its calendar date, with no time and no off-by-one day', () => {
    expect(formatExpectedCheckinDate('2026-12-20T00:00:00.000Z')).toBe(new Date(2026, 11, 20).toLocaleDateString());
    expect(expectedCheckinToLocalDate('2026-12-20T00:00:00.000Z')).toEqual(new Date(2026, 11, 20));
  });

  it('shows a timed deadline with its local time, since that is when it becomes overdue', () => {
    const iso = '2026-12-20T15:30:00.000Z';
    const local = new Date(iso);
    expect(formatExpectedCheckinDate(iso)).toBe(
      `${local.toLocaleDateString()} ${local.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`,
    );
    expect(expectedCheckinToLocalDate(iso)).toEqual(new Date(local.getFullYear(), local.getMonth(), local.getDate()));
    expect(formatExpectedCheckinDate(undefined)).toBeNull();
  });
});
