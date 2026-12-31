import type { InvoiceTermSnapshot } from '@alga-psa/types';
import type { InvoiceBillingTerms } from './invoiceBillingTerms';
import { dueDateForPaymentTerms } from './paymentDueDate';
import { paymentTermRuleSchema } from './paymentTermRules';

export function invoiceTermSnapshot(terms: InvoiceBillingTerms, manualDate?: string) {
  return {
    payment_term_id: terms.term.id,
    payment_term_name: terms.term.name,
    payment_term_rule: terms.term.rule,
    payment_term_source: terms.source,
    due_date: manualDate ?? terms.dueDate,
    due_date_overridden: manualDate != null && manualDate !== terms.dueDate,
  };
}

export function readInvoiceSnapshot(invoice: InvoiceTermSnapshot): InvoiceTermSnapshot {
  const { payment_term_id, payment_term_name, payment_term_rule, payment_term_source, due_date_overridden } = invoice;
  return { payment_term_id, payment_term_name, payment_term_rule, payment_term_source, due_date_overridden };
}

/** A stored rule survives definition edits. Profile changes only replace inherited rules. */
export function draftTermPatch(
  invoice: InvoiceTermSnapshot,
  issue: string,
  changes: { dateChanged: boolean; dueDate?: string | null; restore?: boolean; selectionChanged?: boolean },
  resolved?: InvoiceBillingTerms,
): InvoiceTermSnapshot & { due_date?: string | null } {
  const refresh = resolved && (changes.selectionChanged || invoice.payment_term_source !== 'invoice');
  const patch: InvoiceTermSnapshot & { due_date?: string | null } = {};
  if (refresh) Object.assign(patch, readInvoiceSnapshot(invoiceTermSnapshot(resolved)));
  const rule = paymentTermRuleSchema.safeParse(invoice.payment_term_rule);
  if (changes.dueDate !== undefined) {
    const calculated = refresh ? resolved.dueDate : rule.success ? dueDateForPaymentTerms(issue, rule.data) : undefined;
    return { ...patch, due_date: changes.dueDate, due_date_overridden: changes.dueDate !== calculated };
  }
  if (invoice.due_date_overridden && !changes.restore) {
    return refresh ? { ...patch, due_date_overridden: true } : {};
  }
  if (refresh) return { ...patch, due_date: resolved.dueDate };
  if (rule.success && (changes.dateChanged || changes.restore)) {
    return { due_date: dueDateForPaymentTerms(issue, rule.data), due_date_overridden: false };
  }
  return {};
}
