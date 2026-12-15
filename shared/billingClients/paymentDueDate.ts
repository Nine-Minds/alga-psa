import type { ISO8601String } from '@alga-psa/types';
import { toISODate, toPlainDate } from '@alga-psa/core';
import { paymentTermDays } from './paymentPreferences';
import type { PaymentTermRule } from './paymentTermRules';

export function dueDateForPaymentTerms(
  invoiceDate: ISO8601String,
  terms: PaymentTermRule | string | null | undefined,
): ISO8601String {
  const issue = toPlainDate(invoiceDate);
  const rule = terms && typeof terms === 'object' ? terms : { kind: 'days', days: paymentTermDays(terms) };
  if (rule.kind === 'days') return toISODate(issue.add({ days: rule.days }));

  // Move to the target month before constraining the day (Jan 31 → Feb 28/29).
  const following = rule.kind === 'next_month_day' || rule.kind === 'next_month_end'
    || (rule.kind === 'month_day' && issue.day > rule.days);
  const month = following ? issue.add({ months: 1 }) : issue;
  const day = rule.kind === 'month_day' || rule.kind === 'next_month_day'
    ? Math.min(rule.days, month.daysInMonth) : month.daysInMonth;
  return toISODate(month.with({ day }).add({ days: rule.kind === 'after_month_end' ? rule.days : 0 }));
}
