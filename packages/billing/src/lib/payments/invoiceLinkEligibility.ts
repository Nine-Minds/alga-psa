import { isOfflinePaymentMethod } from '@alga-psa/shared/billingClients/paymentPreferences';

export interface InvoiceLinkEligibilityFields {
  invoice_id: string;
  status?: string | null;
  finalized_at?: unknown | null;
  invoice_type?: string | null;
  total_amount?: number | null;
  credit_applied?: number | null;
  /** The invoice's payment-method snapshot (`invoices.payment_method`). */
  payment_method?: string | null;
}

/**
 * Whether an invoice may carry an online "Pay now" link at all. An invoice
 * whose billing profile pays by check or bank transfer was issued asking for
 * that method, so it offers no card checkout. Credit card and invoices with
 * no recorded method (everything generated before the snapshot existed) keep
 * the link.
 */
export function isInvoiceOnlinePaymentAllowed(
  invoice: Pick<InvoiceLinkEligibilityFields, 'payment_method'> | null | undefined,
): boolean {
  return !isOfflinePaymentMethod(invoice?.payment_method);
}

/**
 * An invoice is link-eligible only when it is finalized, not draft/paid/
 * cancelled/void, not a credit note, and has a positive unpaid balance.
 */
export function isInvoiceLinkEligible(
  invoice: InvoiceLinkEligibilityFields | null | undefined,
): boolean {
  if (!invoice) return false;
  if (!invoice.finalized_at) return false;

  const status = (invoice.status ?? '').toLowerCase();
  if (status === 'draft' || status === 'paid' || status === 'cancelled' || status === 'void') {
    return false;
  }

  if (invoice.invoice_type === 'credit_note') return false;

  const amountDue = Number(invoice.total_amount ?? 0) - Number(invoice.credit_applied ?? 0);
  if (!Number.isFinite(amountDue) || amountDue <= 0) return false;

  return true;
}
