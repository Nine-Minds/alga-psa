import { describe, expect, it } from 'vitest';
import { dueDateForPaymentTerms } from '../paymentDueDate';
import { builtInTerms, paymentTermRuleSchema, type PaymentTermRule } from '../paymentTermRules';

describe('dueDateForPaymentTerms', () => {
  it.each<[string, PaymentTermRule['kind'], number, string]>([
    // days (including 0 days and leap-year Feb rollover)
    ['2027-01-15', 'days', 0, '2027-01-15'],
    ['2028-02-10', 'days', 20, '2028-03-01'],
    ['2027-02-10', 'days', 20, '2027-03-02'],
    ['2027-12-20', 'days', 15, '2028-01-04'],

    // after_month_end (including 0 days, non-leap Feb, leap Feb, Dec rollover)
    ['2027-02-10', 'after_month_end', 0, '2027-02-28'],
    ['2028-02-01', 'after_month_end', 0, '2028-02-29'],
    ['2028-02-01', 'after_month_end', 30, '2028-03-30'],
    ['2027-12-05', 'after_month_end', 15, '2028-01-15'],

    // month_day: before, on, and after issue date + month-end clamping + Dec->Jan rollover
    ['2027-02-05', 'month_day', 10, '2027-02-10'],
    ['2027-12-20', 'month_day', 20, '2027-12-20'],
    ['2027-02-20', 'month_day', 10, '2027-03-10'],
    ['2027-12-20', 'month_day', 10, '2028-01-10'],
    ['2027-02-15', 'month_day', 31, '2027-02-28'],
    ['2028-02-29', 'month_day', 31, '2028-02-29'],
    ['2027-04-10', 'month_day', 31, '2027-04-30'],

    // next_month_day: clamping Jan 31 -> Feb 28/29, Mar 31 -> Apr 30, Dec -> Jan rollover
    ['2027-02-15', 'next_month_day', 1, '2027-03-01'],
    ['2028-02-15', 'next_month_day', 1, '2028-03-01'],
    ['2027-01-31', 'next_month_day', 31, '2027-02-28'],
    ['2028-01-31', 'next_month_day', 31, '2028-02-29'],
    ['2027-03-31', 'next_month_day', 31, '2027-04-30'],
    ['2027-12-05', 'next_month_day', 15, '2028-01-15'],

    // month_end: Feb non-leap, Feb leap, Apr 30, Dec 31
    ['2027-02-01', 'month_end', 0, '2027-02-28'],
    ['2028-02-01', 'month_end', 0, '2028-02-29'],
    ['2028-04-25', 'month_end', 0, '2028-04-30'],
    ['2027-12-01', 'month_end', 0, '2027-12-31'],

    // next_month_end: Jan 31 -> Feb 28/29, Mar 31 -> Apr 30, Dec -> Jan rollover
    ['2027-01-31', 'next_month_end', 0, '2027-02-28'],
    ['2028-01-31', 'next_month_end', 0, '2028-02-29'],
    ['2027-03-31', 'next_month_end', 0, '2027-04-30'],
    ['2027-12-15', 'next_month_end', 0, '2028-01-31'],
  ])('%s with %s %s -> %s', (date, kind, days, expected) => {
    expect(dueDateForPaymentTerms(date, paymentTermRuleSchema.parse({ kind, days }))).toBe(expected);
  });

  it('preserves exact parity for the five built-in terms and legacy fallback', () => {
    expect(builtInTerms.map(term => term.id)).toEqual([
      'net_30',
      'net_15',
      'net_14',
      'net_7',
      'due_on_receipt',
    ]);
    expect(builtInTerms.map(term => dueDateForPaymentTerms('2027-01-01', term.rule)))
      .toEqual(['2027-01-31', '2027-01-16', '2027-01-15', '2027-01-08', '2027-01-01']);
    for (const term of builtInTerms) {
      expect(dueDateForPaymentTerms('2027-01-01', term.rule)).toBe(dueDateForPaymentTerms('2027-01-01', term.id));
    }
    expect(dueDateForPaymentTerms('2027-01-01', 'unknown')).toBe('2027-01-31');
    expect(dueDateForPaymentTerms('2027-01-01', null)).toBe('2027-01-31');
  });
});
