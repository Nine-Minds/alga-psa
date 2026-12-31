export type ZeroDollarInvoiceHandling = 'normal' | 'finalized';

export const DEFAULT_ZERO_DOLLAR_INVOICE_HANDLING: ZeroDollarInvoiceHandling = 'normal';
export const DEFAULT_SUPPRESS_ZERO_DOLLAR_INVOICES = false;
export const DEFAULT_ENABLE_CREDIT_EXPIRATION = true;
export const DEFAULT_CREDIT_EXPIRATION_DAYS = 365;
export const DEFAULT_CREDIT_EXPIRATION_NOTIFICATION_DAYS = Object.freeze([30, 7, 1] as const);

/**
 * Returns a fresh copy of the canonical credit expiration notification lead-time
 * thresholds so callers cannot mutate the shared default array.
 */
export function getDefaultCreditExpirationNotificationDays(): number[] {
  return [...DEFAULT_CREDIT_EXPIRATION_NOTIFICATION_DAYS];
}
