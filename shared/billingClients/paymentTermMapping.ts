import { paymentTermRuleSchema, type PaymentTermRule } from './paymentTermRules';

export interface QuickBooksTermFields {
  Active?: boolean;
  Type?: string;
  DueDays?: number;
  DayOfMonthDue?: number;
  DueNextMonthDays?: number;
}

/** Only offer rules we can prove equivalent. A nonzero cutoff changes rollover semantics. */
export function quickBooksTermRule(term?: QuickBooksTermFields | null): PaymentTermRule | null {
  if (!term || term.Active === false) return null;
  const type = term.Type?.toUpperCase().replace(/_/g, '');
  if (type === 'STANDARD' || (!type && term.DueDays != null)) {
    return paymentTermRuleSchema.safeParse({ kind: 'days', days: term.DueDays }).data ?? null;
  }
  if (type === 'DATEDRIVEN' && !term.DueNextMonthDays) {
    return paymentTermRuleSchema.safeParse({ kind: 'month_day', days: term.DayOfMonthDue }).data ?? null;
  }
  return null;
}

export function samePaymentRule(left: unknown, right: unknown): boolean {
  const normalize = (value: unknown) => {
    const rule = paymentTermRuleSchema.safeParse(value).data;
    if (rule?.kind === 'after_month_end' && rule.days === 0) return { kind: 'month_end', days: 0 };
    if (rule?.kind === 'month_day' && rule.days === 31) return { kind: 'month_end', days: 0 };
    return rule;
  };
  const a = normalize(left);
  const b = normalize(right);
  return !!a && !!b && a.kind === b.kind && a.days === b.days;
}

/** File adapters have no remote catalog. Recognize unambiguous legacy names;
 * for other names use the rule explicitly linked by the mapping operator. */
export function fileTermRule(name: string, linkedRule: unknown): unknown {
  if (/^due on receipt$/i.test(name.trim())) return { kind: 'days', days: 0 };
  const net = /^net\s*(\d+)\s*(eom)?$/i.exec(name.trim());
  return net ? { kind: net[2] ? 'after_month_end' : 'days', days: Number(net[1]) } : linkedRule;
}
