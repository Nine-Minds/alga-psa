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

/**
 * Which stored `renewal_cycle_start` is the current term's first day. Three writers touch
 * that column — this branch's extension pass, the renewal queue's maintenance loop and the
 * 2026-02-21 backfill — and only the extension means "this term began here", so a value is
 * trusted only when it is a term boundary of the assignment itself. Trusting a stale value
 * would renew the row for a shorter term than its contract; distrusting a real one would
 * double the term.
 */
describe('current term start', () => {
  it('measures from the assignment start when nothing was ever rolled', () => {
    expect(resolveCurrentTermStartDate({
      start_date: '2026-01-01',
      end_date: '2026-12-31',
      renewal_cycle_start: null,
    })).toBe('2026-01-01');

    // What the backfill and the pre-feature maintenance loop wrote: the start date itself.
    expect(resolveCurrentTermStartDate({
      start_date: '2026-01-01',
      end_date: '2026-12-31',
      renewal_cycle_start: '2026-01-01',
    })).toBe('2026-01-01');
  });

  it('trusts a boundary one term along, and a second one after that', () => {
    expect(resolveCurrentTermStartDate({
      start_date: '2026-01-01',
      end_date: '2027-12-31',
      renewal_cycle_start: '2027-01-01',
    })).toBe('2027-01-01');

    expect(resolveCurrentTermStartDate({
      start_date: '2026-01-01',
      end_date: '2028-12-31',
      renewal_cycle_start: '2028-01-01',
    })).toBe('2028-01-01');
  });

  it('trusts an end-of-month chain, where the walk clamps exactly as the extension did', () => {
    // 31 Jan 2026 – 28 Feb 2026 is a 29-day term, repeated: 1 Mar, then 30 Mar.
    expect(resolveCurrentTermStartDate({
      start_date: '2026-01-31',
      end_date: '2026-03-29',
      renewal_cycle_start: '2026-03-01',
    })).toBe('2026-03-01');

    // A monthly chain that clamps: 31 Jan -> 28 Feb -> 28 Mar, which is NOT 31 Jan + 2 months.
    expect(resolveCurrentTermStartDate({
      start_date: '2026-01-31',
      end_date: '2026-04-27',
      renewal_cycle_start: '2026-03-28',
    })).toBe('2026-03-28');
  });

  it('ignores an evergreen anniversary left behind when an end date was added', () => {
    // The maintenance loop wrote the evergreen cycle start while the row had no end date.
    // 2027-09-30 is not a term boundary of a contract that started 2026-03-15.
    expect(resolveCurrentTermStartDate({
      start_date: '2026-03-15',
      end_date: '2027-09-30',
      renewal_cycle_start: '2027-03-15',
    })).toBe('2026-03-15');
  });

  it('ignores a cycle start stranded by a start date that moved', () => {
    // start moved back to 2025-06-01; the stored 2026-01-01 is a year before the end but
    // not a whole term from the new start, so the term is measured from the assignment.
    expect(resolveCurrentTermStartDate({
      start_date: '2025-06-01',
      end_date: '2026-12-31',
      renewal_cycle_start: '2026-01-01',
    })).toBe('2025-06-01');

    // start moved forward past the stored value.
    expect(resolveCurrentTermStartDate({
      start_date: '2026-06-01',
      end_date: '2026-12-31',
      renewal_cycle_start: '2026-01-01',
    })).toBe('2026-06-01');
  });

  it('never measures an evergreen assignment from a stored cycle start', () => {
    expect(resolveCurrentTermStartDate({
      start_date: '2026-03-15',
      end_date: null,
      renewal_cycle_start: '2027-03-15',
    })).toBe('2026-03-15');
  });

  it('renews a trusted rolled term for its own length, not for the whole assignment', () => {
    // Two terms already run (2026 and 2027): the next term is 12 months, not 24.
    expect(computeRenewalTermEndDate({
      currentStartDate: resolveCurrentTermStartDate({
        start_date: '2026-01-01',
        end_date: '2027-12-31',
        renewal_cycle_start: '2027-01-01',
      })!,
      currentEndDate: '2027-12-31',
      renewalTermMonths: null,
    })).toEqual({ startDate: '2028-01-01', endDate: '2028-12-31', termMonths: 12 });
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
