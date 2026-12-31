import logger from '@alga-psa/core/logger';
import type { InvoiceTermSnapshot } from '@alga-psa/types';
import { dueDateForPaymentTerms } from '@alga-psa/shared/billingClients/paymentDueDate';
import { paymentTermIdSchema, paymentTermRuleSchema } from '@alga-psa/shared/billingClients/paymentTermRules';
import { normalizePaymentTerms } from '@alga-psa/shared/billingClients/paymentPreferences';
import { fileTermRule } from '@alga-psa/shared/billingClients/paymentTermMapping';
import { toDateOnly } from '../../lib/billing/dateOnly';
import type { AccountingMappingResolver } from '../../services/accountingMappingResolver';

type Header = InvoiceTermSnapshot & { invoice_date?: string | Date | null; due_date?: string | Date | null };

/** The stored due date always wins. Cache provider lookups, never the decision for an invoice. */
export function mappedInvoiceTerm(
  resolver: Pick<AccountingMappingResolver, 'resolvePaymentTermMapping'>,
  scope: { tenantId: string; adapterType: string; targetRealm?: string | null },
  remoteRule?: (id: string) => Promise<unknown>,
) {
  const mappings = new Map<string, ReturnType<typeof resolver.resolvePaymentTermMapping>>();
  const remoteRules = new Map<string, Promise<unknown>>();
  const lookup = (paymentTermId: string) => {
    if (!mappings.has(paymentTermId)) {
      mappings.set(paymentTermId, resolver.resolvePaymentTermMapping({ ...scope, paymentTermId }).catch(error => {
        mappings.delete(paymentTermId);
        throw error;
      }));
    }
    return mappings.get(paymentTermId);
  };
  return async (invoice: Header, legacyTermId?: string | null): Promise<string> => {
    try {
      const id = invoice.payment_term_id;
      // Historical invoices used the client mapping without checking the dates
      // or reading the provider's rule. Only CSV fell back to a built-in key.
      if (id == null) {
        if (!legacyTermId) return '';
        const mapped = (await lookup(legacyTermId))?.external_entity_id;
        if (scope.adapterType === 'quickbooks_csv') return mapped ?? normalizePaymentTerms(legacyTermId) ?? '';
        return scope.adapterType === 'quickbooks_desktop' ? mapped?.trim() ?? '' : mapped ?? '';
      }
      if (!id || !invoice.payment_term_name || !invoice.payment_term_source || invoice.due_date_overridden !== false) return '';
      const rule = paymentTermRuleSchema.safeParse(invoice.payment_term_rule).data;
      const issue = toDateOnly(invoice.invoice_date);
      const due = toDateOnly(invoice.due_date);
      if (!rule || !issue || dueDateForPaymentTerms(issue, rule) !== due) return '';
      const mapping = await lookup(id);
      const externalId = mapping?.external_entity_id?.trim();
      if (!externalId || paymentTermIdSchema.safeParse(externalId).success) return '';
      if (remoteRule && !remoteRules.has(id)) {
        remoteRules.set(id, remoteRule(externalId).catch(error => {
          remoteRules.delete(id);
          throw error;
        }));
      }
      const externalRule = paymentTermRuleSchema.safeParse(remoteRule
        ? await remoteRules.get(id)
        : fileTermRule(externalId, mapping?.metadata?.paymentTermRule, id)).data;
      return externalRule && dueDateForPaymentTerms(issue, externalRule) === due ? externalId : '';
    } catch (error) {
      logger.warn('Payment term lookup failed, exporting the stored due date only', {
        tenantId: scope.tenantId, adapterType: scope.adapterType, paymentTermId: invoice.payment_term_id ?? legacyTermId, error,
      });
      return '';
    }
  };
}
