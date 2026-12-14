import type { InvoiceTermSnapshot } from '@alga-psa/types';
import { dueDateForPaymentTerms } from '@alga-psa/shared/billingClients/paymentDueDate';
import { paymentTermIdSchema, paymentTermRuleSchema } from '@alga-psa/shared/billingClients/paymentTermRules';
import { samePaymentRule, fileTermRule } from '@alga-psa/shared/billingClients/paymentTermMapping';
import { toDateOnly } from '../../lib/billing/dateOnly';
import type { AccountingMappingResolver } from '../../services/accountingMappingResolver';

type Header = InvoiceTermSnapshot & { invoice_date?: string | Date | null; due_date?: string | Date | null };

/** The stored due date always wins. Cache provider lookups, never the decision for an invoice. */
export function mappedInvoiceTerm(
  resolver: Pick<AccountingMappingResolver, 'resolvePaymentTermMapping'>,
  scope: { tenantId: string; adapterType: string; targetRealm?: string | null },
  remoteRule?: (id: string) => Promise<unknown>,
) {
  const cache = new Map<string, Promise<{ id: string; rule: unknown } | null>>();
  const lookup = async (paymentTermId: string) => {
    const mapping = await resolver.resolvePaymentTermMapping({ ...scope, paymentTermId });
    const id = mapping?.external_entity_id?.trim();
    if (!id || paymentTermIdSchema.safeParse(id).success) return null;
    const rule = remoteRule ? await remoteRule(id) : fileTermRule(id, mapping?.metadata?.paymentTermRule);
    return { id, rule };
  };
  return async (invoice: Header): Promise<string> => {
    try {
      const id = invoice.payment_term_id;
      if (!id || !invoice.payment_term_name || !invoice.payment_term_source || invoice.due_date_overridden !== false) return '';
      const rule = paymentTermRuleSchema.safeParse(invoice.payment_term_rule).data;
      const issue = toDateOnly(invoice.invoice_date);
      if (!rule || !issue || dueDateForPaymentTerms(issue, rule) !== toDateOnly(invoice.due_date)) return '';
      if (!cache.has(id)) cache.set(id, lookup(id));
      const mapped = await cache.get(id);
      return mapped && samePaymentRule(rule, mapped.rule) ? mapped.id : '';
    } catch {
      // Optional enrichment must never prevent export, even if QuickBooks is unavailable.
      return '';
    }
  };
}
