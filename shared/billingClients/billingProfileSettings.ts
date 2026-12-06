import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { ensureClientDefaultBillingProfile } from './billingProfiles';
import {
  normalizePaymentTerms,
  normalizePreferredPaymentMethod,
  type PaymentTerms,
  type PreferredPaymentMethod,
  DEFAULT_PAYMENT_TERMS,
} from './paymentPreferences';
import { readTenantDefaultPaymentTerms } from './tenantPaymentTerms';

/**
 * A billing profile's effective billing settings, with client fallback (F087).
 *
 * Every profile-level field is nullable and NULL means **inherit from the
 * client**. That is what makes the backward-compatibility gate hold: a profile
 * with nothing filled in behaves exactly as the client does today, so a
 * single-profile client's invoice cannot move.
 *
 * Resolution is a per-field `??`, not an object-level "use the profile if it
 * has any values". An MSP that sets only a profile's PO number must keep
 * inheriting the client's bill-to name, delivery method, and payment terms —
 * an all-or-nothing switch would silently blank the rest.
 */

export type PaymentTermsSource = 'profile' | 'client' | 'tenant' | 'system';

export interface EffectiveBillingIdentity {
  billingProfileId: string;
  /** Name to print as the bill-to. */
  billToName: string;
  billToLocationId: string | null;
  billingContactId: string | null;
  /**
   * Contact group whose active members all receive billing mail. Mutually
   * exclusive with billingContactId/billingEmail at each level.
   */
  billingContactGroupId: string | null;
  billingEmail: string | null;
  /** Tax identity — region is deliberately absent; profiles do not affect it. */
  isTaxExempt: boolean;
  taxExemptionCertificate: string | null;
  taxIdNumber: string | null;
  poNumber: string | null;
  poRequired: boolean;
  invoiceDeliveryMethod: string | null;
  invoiceTemplateId: string | null;
  billingCycle: string | null;
  /**
   * The terms this profile bills under: profile, then client, then the tenant
   * default, then `DEFAULT_PAYMENT_TERMS`. Never null. Legacy free-text values
   * count as "not set" rather than as an override.
   */
  paymentTerms: PaymentTerms;
  /** Which tier `paymentTerms` came from. 'system' = no tenant default either. */
  paymentTermsSource: PaymentTermsSource;
  /**
   * How this profile pays, as a known method key, or null when neither the
   * profile nor the client holds one (the client column is legacy free text
   * and often `''`).
   */
  preferredPaymentMethod: PreferredPaymentMethod | null;
  /** True when this profile produces its own invoice document (phase 2). */
  billsSeparately: boolean;
  /** Which fields came from the profile rather than the client. */
  overriddenFields: string[];
}

const PROFILE_COLUMNS = [
  'billing_profile_id',
  'name',
  'bills_separately',
  'bill_to_name',
  'bill_to_location_id',
  'billing_contact_id',
  'billing_contact_group_id',
  'billing_email',
  'is_tax_exempt',
  'tax_exemption_certificate',
  'tax_id_number',
  'po_number',
  'po_required',
  'invoice_delivery_method',
  'invoice_template_id',
  'billing_cycle',
  'payment_terms',
  'preferred_payment_method',
];

const CLIENT_COLUMNS = [
  'client_name',
  'billing_contact_id',
  'billing_contact_group_id',
  'billing_email',
  'is_tax_exempt',
  'tax_exemption_certificate',
  'tax_id_number',
  'invoice_delivery_method',
  'invoice_template_id',
  'billing_cycle',
  'payment_terms',
  'preferred_payment_method',
];

export async function resolveEffectiveBillingIdentity(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  billingProfileId?: string | null,
): Promise<EffectiveBillingIdentity> {
  const db = tenantDb(knex, tenant);
  const resolvedProfileId =
    billingProfileId ?? (await ensureClientDefaultBillingProfile(knex, tenant, clientId));

  const [profile, client, tenantDefaultTerms] = await Promise.all([
    db
      .table('client_billing_profiles')
      .where({ billing_profile_id: resolvedProfileId })
      .first(...PROFILE_COLUMNS),
    db.table('clients').where({ client_id: clientId }).first(...CLIENT_COLUMNS),
    readTenantDefaultPaymentTerms(knex, tenant),
  ]);

  if (!profile) {
    throw new Error(`Billing profile ${resolvedProfileId} not found in tenant ${tenant}.`);
  }
  if (!client) {
    throw new Error(`Client ${clientId} not found in tenant ${tenant}.`);
  }

  const overriddenFields: string[] = [];
  const inherit = <T>(field: string, profileValue: T | null | undefined, clientValue: T): T => {
    if (profileValue !== null && profileValue !== undefined) {
      overriddenFields.push(field);
      return profileValue;
    }
    return clientValue;
  };

  const profileTerms = normalizePaymentTerms(profile.payment_terms);
  const clientTerms = normalizePaymentTerms(client.payment_terms);
  const inheritedTerms: PaymentTerms = clientTerms ?? tenantDefaultTerms ?? DEFAULT_PAYMENT_TERMS;
  const paymentTermsSource: PaymentTermsSource = profileTerms
    ? 'profile'
    : clientTerms
      ? 'client'
      : tenantDefaultTerms
        ? 'tenant'
        : 'system';

  return {
    billingProfileId: resolvedProfileId,
    // A profile's own bill-to name falls back to the *client* name, not the
    // profile name: the profile name is an internal label ("North Plant"), not
    // something to print on an invoice unless someone chose it.
    billToName: inherit('bill_to_name', profile.bill_to_name, client.client_name),
    billToLocationId: profile.bill_to_location_id ?? null,
    billingContactId: inherit(
      'billing_contact_id',
      profile.billing_contact_id,
      client.billing_contact_id ?? null,
    ),
    billingContactGroupId: inherit(
      'billing_contact_group_id',
      profile.billing_contact_group_id,
      client.billing_contact_group_id ?? null,
    ),
    billingEmail: inherit('billing_email', profile.billing_email, client.billing_email ?? null),
    isTaxExempt: inherit('is_tax_exempt', profile.is_tax_exempt, Boolean(client.is_tax_exempt)),
    taxExemptionCertificate: inherit(
      'tax_exemption_certificate',
      profile.tax_exemption_certificate,
      client.tax_exemption_certificate ?? null,
    ),
    taxIdNumber: inherit('tax_id_number', profile.tax_id_number, client.tax_id_number ?? null),
    poNumber: profile.po_number ?? null,
    poRequired: profile.po_required ?? false,
    invoiceDeliveryMethod: inherit(
      'invoice_delivery_method',
      profile.invoice_delivery_method,
      client.invoice_delivery_method ?? null,
    ),
    invoiceTemplateId: inherit(
      'invoice_template_id',
      profile.invoice_template_id,
      client.invoice_template_id ?? null,
    ),
    billingCycle: inherit('billing_cycle', profile.billing_cycle, client.billing_cycle ?? null),
    // Normalized before inheriting: a profile holding legacy free text must
    // not count as an override, and neither value may reach due-date
    // calculation or an invoice snapshot unrecognized.
    // Profile → client → tenant default → system default. Normalized first: a
    // profile holding legacy free text must not count as an override.
    paymentTerms: inherit('payment_terms', profileTerms, inheritedTerms),
    paymentTermsSource,
    preferredPaymentMethod: inherit(
      'preferred_payment_method',
      normalizePreferredPaymentMethod(profile.preferred_payment_method),
      normalizePreferredPaymentMethod(client.preferred_payment_method),
    ),
    billsSeparately: Boolean(profile.bills_separately),
    overriddenFields,
  };
}

/**
 * Profiles of a client that bill separately — each produces its own invoice
 * document, its own cycle, and its own AR balance (phase 2).
 *
 * A client with none of these behaves exactly as it does today: one invoice per
 * cycle for the whole client.
 */
export async function listSeparatelyBillingProfiles(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<Array<{ billing_profile_id: string; name: string; billing_cycle: string | null }>> {
  return tenantDb(knex, tenant)
    .table('client_billing_profiles')
    .where({ client_id: clientId, is_active: true, bills_separately: true })
    .orderBy('name', 'asc')
    .select('billing_profile_id', 'name', 'billing_cycle');
}
