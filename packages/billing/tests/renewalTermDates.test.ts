import { describe, expect, it } from 'vitest';
import {
  computeRenewalTermEndDate,
  computeTermLength,
  nextDayDateOnly,
} from '@alga-psa/shared/billingClients/clientContracts';

/**
 * The one renewal-term rule, shared by the renewal draft and the auto-renew extension pass:
 * the successor starts the day after the expiring term ends and runs N months, ending one
 * day before the anniversary. Adding months to the END date instead would turn a term
 * ending 28 Feb into one ending 28 Mar.
 */
describe('renewal term dates', () => {
  it('starts the successor the day after the expiring term ends', () => {
    expect(nextDayDateOnly('2026-12-31')).toBe('2027-01-01');
    expect(nextDayDateOnly('2027-02-28')).toBe('2027-03-01');
  });

  it('ends a month term on the last day of the month, not on the old end date + N months', () => {
    // 28 Feb -> 31 Mar
    expect(computeRenewalTermEndDate({
      currentStartDate: '2027-02-01',
      currentEndDate: '2027-02-28',
      renewalTermMonths: 1,
    })).toEqual({ startDate: '2027-03-01', endDate: '2027-03-31', termMonths: 1 });

    // 30 Apr -> 31 May
    expect(computeRenewalTermEndDate({
      currentStartDate: '2027-04-01',
      currentEndDate: '2027-04-30',
      renewalTermMonths: 1,
    })).toEqual({ startDate: '2027-05-01', endDate: '2027-05-31', termMonths: 1 });
  });

  it('clamps a 12-month renewal into a leap year', () => {
    expect(computeRenewalTermEndDate({
      currentStartDate: '2026-03-01',
      currentEndDate: '2027-02-28',
      renewalTermMonths: 12,
    })).toEqual({ startDate: '2027-03-01', endDate: '2028-02-29', termMonths: 12 });
  });

  it('falls back to the expiring term length when no renewal_term_months is set', () => {
    expect(computeRenewalTermEndDate({
      currentStartDate: '2026-01-01',
      currentEndDate: '2026-12-31',
      renewalTermMonths: null,
    })).toEqual({ startDate: '2027-01-01', endDate: '2027-12-31', termMonths: 12 });

    // A term that is not a whole number of months repeats its day length.
    expect(computeRenewalTermEndDate({
      currentStartDate: '2026-01-01',
      currentEndDate: '2026-01-10',
      renewalTermMonths: null,
    })).toEqual({ startDate: '2026-01-11', endDate: '2026-01-20', termMonths: null });
  });

  it('measures the expiring term in whole months only when its dates are an exact multiple', () => {
    expect(computeTermLength({ startDate: '2026-01-01', endDate: '2026-12-31' })).toEqual({ months: 12, days: 365 });
    expect(computeTermLength({ startDate: '2026-01-31', endDate: '2026-02-27' })).toEqual({ months: 1, days: 28 });
    expect(computeTermLength({ startDate: '2026-01-01', endDate: '2026-01-10' })).toEqual({ months: null, days: 10 });
  });

  it('prefers an explicit renewal_term_months over the expiring term length', () => {
    expect(computeRenewalTermEndDate({
      currentStartDate: '2026-01-01',
      currentEndDate: '2026-12-31',
      renewalTermMonths: 3,
    })).toEqual({ startDate: '2027-01-01', endDate: '2027-03-31', termMonths: 3 });
  });
});
