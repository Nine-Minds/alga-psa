import { describe, expect, it } from 'vitest';
import {
  computeRenewalTermEndDate,
  computeTermLength,
  normalizeClientContract,
  nextDayDateOnly,
  resolveCurrentTermStartDate,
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

describe('current term start', () => {
  const recordedTerm = (start: string, end: string) => ({
    start_date: '2026-01-01', end_date: end,
    renewal_cycle_start: start, renewal_cycle_end: end,
    renewal_cycle_key: `fixed-term:${end}`,
  });

  it('uses a coherent recorded boundary without reconstructing earlier terms', () => {
    for (const [start, end] of [
      ['2027-01-01', '2027-12-31'], ['2028-01-01', '2028-12-31'],
      ['2026-01-30', '2026-02-27'], ['2026-03-28', '2026-04-27'],
    ]) {
      const row = recordedTerm(start, end);
      expect(resolveCurrentTermStartDate(row)).toBe(start);
      // Normalization must preserve the boundary when a consumer normalizes twice.
      const normalized = normalizeClientContract({ ...row, is_active: true, renewal_mode: 'auto' });
      expect(resolveCurrentTermStartDate(normalized)).toBe(start);
    }
  });

  it('falls back for missing, evergreen, mismatched or out-of-bounds cycle metadata', () => {
    const row = recordedTerm('2026-07-01', '2026-12-31');
    for (const changes of [
      { renewal_cycle_start: null }, { renewal_cycle_end: null }, { renewal_cycle_key: null },
      { renewal_cycle_key: 'evergreen:2026-12-31' },
      { end_date: '2027-12-31' }, { end_date: null },
      { renewal_cycle_start: '2025-12-31' }, { renewal_cycle_start: '2027-01-01' },
    ]) {
      expect(resolveCurrentTermStartDate({ ...row, ...changes })).toBe('2026-01-01');
    }
  });

  it('repeats fallback renewals when a day term becomes a whole calendar month', () => {
    let row = recordedTerm('2026-01-01', '2026-01-29');
    for (const [start, end, months] of [
      ['2026-01-30', '2026-02-27', null],
      ['2026-02-28', '2026-03-27', 1],
      ['2026-03-28', '2026-04-27', 1],
      ['2026-04-28', '2026-05-27', 1],
    ] as const) {
      const term = computeRenewalTermEndDate({
        currentStartDate: resolveCurrentTermStartDate(row)!, currentEndDate: row.end_date,
      });
      expect(term).toEqual({ startDate: start, endDate: end, termMonths: months });
      row = recordedTerm(start, end);
    }
  });

  it('keeps explicit term changes and centuries of recorded renewals bounded to the current term', () => {
    expect(resolveCurrentTermStartDate(recordedTerm('2080-01-01', '2080-01-31'))).toBe('2080-01-01');
    expect(computeRenewalTermEndDate({
      currentStartDate: resolveCurrentTermStartDate(recordedTerm('2027-01-01', '2027-03-31'))!,
      currentEndDate: '2027-03-31',
    })).toEqual({ startDate: '2027-04-01', endDate: '2027-06-30', termMonths: 3 });
  });
});

 describe('tenant-local evergreen renewal normalization', () => {
   it('keeps the current anniversary, due date and cycle together west of UTC midnight', () => {
     const row = normalizeClientContract({
       start_date: '2020-11-25', end_date: null, is_active: true,
       renewal_mode: 'manual', use_tenant_renewal_defaults: false, notice_period_days: 0,
     }, { today: '2026-11-25' });
     expect(row).toMatchObject({
       evergreen_review_anchor_date: '2026-11-25', decision_due_date: '2026-11-25',
       renewal_cycle_start: '2025-11-25', renewal_cycle_end: '2026-11-25',
       renewal_cycle_key: 'evergreen:2026-11-25', days_until_due: 0,
     });
   });
 });
