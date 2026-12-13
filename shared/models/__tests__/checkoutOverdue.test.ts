import { describe, expect, it } from 'vitest';
import { isCheckoutOverdue, openCheckoutOverdueSql } from '../checkoutOverdue';

const NOW = new Date('2026-12-13T12:00:00.000Z');

describe('isCheckoutOverdue', () => {
  it('is overdue only for an open, un-checked-in checkout whose expected check-in is before now', () => {
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: null, expected_checkin_at: '2026-12-13T11:59:59.999Z' }, NOW)).toBe(true);
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: null, expected_checkin_at: new Date('2026-12-01T00:00:00Z') }, NOW)).toBe(true);
  });

  it('is not overdue at or after the expected instant', () => {
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: null, expected_checkin_at: NOW.toISOString() }, NOW)).toBe(false);
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: null, expected_checkin_at: '2026-12-14T00:00:00Z' }, NOW)).toBe(false);
  });

  it('is not overdue without an expected date, or with an unparseable one', () => {
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: null, expected_checkin_at: null }, NOW)).toBe(false);
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: null }, NOW)).toBe(false);
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: null, expected_checkin_at: '' }, NOW)).toBe(false);
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: null, expected_checkin_at: 'not a date' }, NOW)).toBe(false);
  });

  it('is not overdue once checked in or when the state is not open', () => {
    const past = '2026-01-01T00:00:00Z';
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: '2026-02-01T00:00:00Z', expected_checkin_at: past }, NOW)).toBe(false);
    expect(isCheckoutOverdue({ state: 'closed', checked_in_at: null, expected_checkin_at: past }, NOW)).toBe(false);
    expect(isCheckoutOverdue({ state: 'requested', checked_in_at: null, expected_checkin_at: past }, NOW)).toBe(false);
    expect(isCheckoutOverdue({ checked_in_at: null, expected_checkin_at: past }, NOW)).toBe(false);
  });

  it('accepts the reference clock as epoch milliseconds', () => {
    expect(isCheckoutOverdue({ state: 'open', checked_in_at: null, expected_checkin_at: '2026-12-13T11:00:00Z' }, NOW.getTime())).toBe(true);
  });
});

describe('openCheckoutOverdueSql', () => {
  it('mirrors the helper predicate for a table alias', () => {
    expect(openCheckoutOverdueSql('ck')).toBe(
      "ck.state = 'open' AND ck.checked_in_at IS NULL AND ck.expected_checkin_at IS NOT NULL AND ck.expected_checkin_at < now()",
    );
  });

  it('rejects an alias that is not a plain identifier', () => {
    expect(() => openCheckoutOverdueSql('ck; DROP TABLE checkouts')).toThrow();
  });
});
