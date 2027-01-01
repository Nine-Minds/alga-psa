import type { IRecurringDueWorkRow } from '@alga-psa/types';

export const normalizeInvoiceScopeValue = (value: string | null | undefined): string =>
  value?.trim() || '__none__';

/**
 * Obligations with the same key can share one invoice; a different key is always
 * a different invoice. The Generate screen counts the invoices of a mixed group
 * with it, and the billable-periods listing splits its entries by it.
 */
export function recurringInvoiceScopeKey(row: Pick<
  IRecurringDueWorkRow,
  | 'invoiceWindowStart' | 'invoiceWindowEnd' | 'clientId' | 'currencyCode'
  | 'purchaseOrderScopeKey' | 'taxSource' | 'exportShapeKey' | 'invoiceBillingProfileId'
>): string {
  return [
    row.invoiceWindowStart,
    row.invoiceWindowEnd,
    row.clientId,
    row.currencyCode,
    row.purchaseOrderScopeKey,
    row.taxSource,
    row.exportShapeKey,
    row.invoiceBillingProfileId,
  ].map(normalizeInvoiceScopeValue).join('|');
}
