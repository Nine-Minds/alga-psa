import type { IClient } from '@alga-psa/types';

export const CLIENT_BILLING_CONFIGURATION_FIELDS = [
  'payment_terms',
  'preferred_payment_method',
  'auto_invoice',
  'invoice_delivery_method',
  'billing_contact_id',
  'billing_email',
  'region_code',
  'default_currency_code',
  'invoice_template_id',
] as const;

type ClientBillingConfigurationField = (typeof CLIENT_BILLING_CONFIGURATION_FIELDS)[number];
export type ClientBillingConfigurationPatch = Partial<
  Pick<IClient, Exclude<ClientBillingConfigurationField, 'invoice_template_id'>>
> & { invoice_template_id?: string | null };
