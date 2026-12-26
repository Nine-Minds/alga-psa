import type { IQuoteItem } from '@alga-psa/types';

/** Label for a stored quote billing method ('msp/quotes'), or null when none is set. */
export function quoteBillingMethodLabel(
  billingMethod: IQuoteItem['billing_method'],
  t: (key: string, options?: Record<string, unknown>) => string,
): string | null {
  switch (billingMethod) {
    case 'fixed':
      return t('quoteLineItems.billingMethods.fixed', { defaultValue: 'Fixed' });
    case 'hourly':
      return t('quoteLineItems.billingMethods.hourly', { defaultValue: 'Hourly' });
    case 'usage':
      return t('quoteLineItems.billingMethods.usage', { defaultValue: 'Usage based' });
    case 'per_unit':
      return t('quoteLineItems.billingMethods.perUnit', { defaultValue: 'Per unit' });
    default:
      return billingMethod || null;
  }
}
