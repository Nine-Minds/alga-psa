import { expect, it } from 'vitest';
import { dueDateForPaymentTerms } from '../paymentDueDate';
import { builtInTerms, paymentTermRuleSchema, type PaymentTermRule } from '../paymentTermRules';

it.each<[string, PaymentTermRule['kind'], number, string]>([
  ['2027-02-15', 'next_month_day', 1, '2027-03-01'],
  ['2028-02-15', 'next_month_day', 1, '2028-03-01'],
  ['2027-02-20', 'month_day', 10, '2027-03-10'],
  ['2027-12-20', 'month_day', 10, '2028-01-10'],
  ['2027-12-20', 'month_day', 20, '2027-12-20'],
  ['2027-01-31', 'next_month_day', 31, '2027-02-28'],
  ['2028-02-29', 'month_day', 31, '2028-02-29'],
  ['2028-01-31', 'next_month_end', 0, '2028-02-29'],
  ['2028-04-25', 'month_end', 0, '2028-04-30'],
  ['2028-02-01', 'after_month_end', 30, '2028-03-30'],
  ['2028-02-10', 'days', 20, '2028-03-01'],
])('%s with %s %s', (date, kind, days, expected) => {
  expect(dueDateForPaymentTerms(date, paymentTermRuleSchema.parse({ kind, days }))).toBe(expected);
});

it('preserves the five fixed terms and legacy fallback', () => {
  expect(builtInTerms.map(term => dueDateForPaymentTerms('2027-01-01', term.rule)))
    .toEqual([31, 16, 15, 8, 1].map(day => '2027-01-' + String(day).padStart(2, '0')));
  expect(dueDateForPaymentTerms('2027-01-01', 'unknown')).toBe('2027-01-31');
});
