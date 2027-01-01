/**
 * Client API Schemas
 * Validation schemas for client-related API endpoints
 *
 * Note: This schema replaces client.ts as part of the client → client migration.
 * Legacy client.ts exports are maintained for backward compatibility.
 */

import { INVOICE_COPY_RECIPIENT_LIMIT } from '@alga-psa/shared/billingClients/invoiceCopyRecipientRules';
import { PREFERRED_PAYMENT_METHODS } from '@alga-psa/shared/billingClients/paymentPreferences';
import { paymentTermAssignmentSchema, storedPaymentTermSchema } from '@alga-psa/shared/billingClients/paymentTermRules';
import { z } from 'zod';
import { normalizeLocale } from '@alga-psa/core/i18n/config';
import {
  uuidSchema,
  createListQuerySchema,
  createUpdateSchema,
  baseFilterSchema,
  metadataSchema,
  booleanTransform
} from './common';
import {
  clientCoreFieldsSchema,
  clientLocationCoreFieldsSchema,
  emailFieldSchema
} from '@alga-psa/validation';
import { partialWithoutDefaults } from '@alga-psa/validation/lib/partialWithoutDefaults';

// Structural rules for name/email/url/phone come from @alga-psa/validation so the
// REST API and the server actions accept and reject exactly the same inputs.
const {
  client_name: clientNameField,
  email: clientEmailField,
  url: clientUrlField,
  phone_no: clientPhoneField
} = clientCoreFieldsSchema.shape;
const {
  email: locationEmailField,
  phone: locationPhoneField,
  fax: locationFaxField,
  phone_extension: locationPhoneExtensionField,
  fax_extension: locationFaxExtensionField
} = clientLocationCoreFieldsSchema.shape;

// Client properties schema
const defaultLocaleSchema = z.string().transform((locale, ctx) => {
  const normalizedLocale = normalizeLocale(locale);
  if (!normalizedLocale) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Unsupported locale: ${locale}` });
    return z.NEVER;
  }
  return normalizedLocale;
});
const clientPropertiesSchema = z.object({
  industry: z.string().optional(),
  company_size: z.string().optional(),
  annual_revenue: z.string().optional(),
  primary_contact_id: uuidSchema.optional(),
  primary_contact_name: z.string().optional(),
  status: z.string().optional(),
  type: z.string().optional(),
  billing_address: z.string().optional(),
  notes: z.string().optional(),
  payment_terms: z.string().optional(),
  website: clientUrlField,
  parent_client_id: uuidSchema.optional(),
  parent_client_name: z.string().optional(),
  last_contact_date: z.string().datetime().optional(),
  logo: z.string().optional(),
  defaultLocale: defaultLocaleSchema.optional()
}).optional();

// Accept legacy input separately; ClientService maps it to tax_id_number.
const clientPropertiesInputSchema = clientPropertiesSchema.unwrap().extend({
  tax_id: z.string().optional(),
}).optional();

// Create client schema
const clientContactFields = ['email', 'phone_no', 'address'] as const;

const clientBodySchema = z.object({
  client_name: clientNameField,
  phone_no: clientPhoneField,
  email: clientEmailField,
  url: clientUrlField,
  address: z.string().optional(),
  client_type: z.enum(['company', 'individual']).optional(),
  tax_id_number: z.string().optional(),
  notes: z.string().optional(),
  properties: clientPropertiesInputSchema,
  payment_terms: paymentTermAssignmentSchema,
  billing_cycle: z.enum(['weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually']),
  credit_limit: z.number().min(0).optional(),
  default_currency_code: z.string().trim().min(3).max(3).transform((value) => value.toUpperCase()).optional(),
  preferred_payment_method: z.string().optional(),
  auto_invoice: z.boolean().optional().default(false),
  invoice_delivery_method: z.enum(['email', 'mail', 'portal']).optional(),
  region_code: z.string().optional(),
  is_tax_exempt: z.boolean().optional().default(false),
  tax_exemption_certificate: z.string().optional(),
  timezone: z.string().optional(),
  invoice_template_id: uuidSchema.optional(),
  billing_contact_id: uuidSchema.optional(),
  billing_email: clientEmailField,
  account_manager_id: uuidSchema.optional(),
  is_inactive: z.boolean().optional().default(false),
  // Relationship lifecycle; mirrors the clients.lifecycle_status CHECK constraint.
  lifecycle_status: z.enum(['prospect', 'active', 'former']).optional(),
  // Calendar date the relationship began; null keeps the created_at fallback.
  client_since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'client_since must be a YYYY-MM-DD date').nullable().optional(),
  tags: z.array(z.string()).optional()
});

function rejectClientLocationFields(data: Record<string, unknown>, ctx: z.RefinementCtx): void {
  for (const field of clientContactFields) {
    if (Object.prototype.hasOwnProperty.call(data, field)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: `Use the client locations endpoint to set ${field}` });
    }
  }
}

export const createClientSchema = clientBodySchema;
export const updateClientSchema = createUpdateSchema(clientBodySchema)
  .extend({
    payment_terms: storedPaymentTermSchema,
    // With is_inactive=true: also deactivate the client's contacts and portal users (default) or
    // leave them active (false). Ignored otherwise; never written to the clients row.
    deactivate_contacts: z.boolean().optional(),
  })
  .superRefine(rejectClientLocationFields);

// Client filter schema
export const clientFilterSchema = baseFilterSchema.extend({
  client_name: z.string().optional(),
  email: z.string().optional(),
  client_type: z.enum(['company', 'individual']).optional(),
  billing_cycle: z.enum(['weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually']).optional(),
  is_inactive: z.string().transform(val => val === 'true').optional(),
  is_tax_exempt: z.string().transform(val => val === 'true').optional(),
  account_manager_id: uuidSchema.optional(),
  region_code: z.string().optional(),
  credit_balance_min: z.string().transform(val => parseFloat(val)).optional(),
  credit_balance_max: z.string().transform(val => parseFloat(val)).optional(),
  has_credit_limit: booleanTransform.optional(),
  industry: z.string().optional(),
  company_size: z.string().optional()
});

// Client list query schema
export const clientListQuerySchema = createListQuerySchema(clientFilterSchema);

// Client response schema
export const clientResponseSchema = z.object({
  client_id: uuidSchema,
  client_name: z.string(),
  phone_no: z.string().nullable(),
  credit_balance: z.number(),
  email: z.string().nullable(),
  url: z.string().nullable(),
  address: z.string().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  is_inactive: z.boolean(),
  client_type: z.enum(['company', 'individual']).nullable(),
  tax_id_number: z.string().nullable(),
  notes: z.string().nullable(),
  properties: clientPropertiesSchema,
  payment_terms: z.string().nullable(),
  billing_cycle: z.enum(['weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually']),
  credit_limit: z.number().nullable(),
  preferred_payment_method: z.string().nullable(),
  auto_invoice: z.boolean(),
  invoice_delivery_method: z.string().nullable(),
  region_code: z.string().nullable(),
  is_tax_exempt: z.boolean(),
  tax_exemption_certificate: z.string().nullable(),
  timezone: z.string().nullable(),
  invoice_template_id: uuidSchema.nullable(),
  billing_contact_id: uuidSchema.nullable(),
  billing_email: z.string().nullable(),
  default_contact_group_id: uuidSchema.nullable().optional().describe('The contact group new tickets of this client are shared with, or null. Read-only here: set it with is_client_default on the contact group.'),
  account_manager_id: uuidSchema.nullable(),
  account_manager_full_name: z.string().nullable().optional(),
  client_since: z.string().nullable().optional(),
  lifecycle_status: z.enum(['prospect', 'active', 'former']).optional(),
  logoUrl: z.string().nullable().optional(),
  tenant: uuidSchema,
  tags: z.array(z.string()).optional()
});

// Client location schemas
export const createClientLocationSchema = z.object({
  location_name: z.string().nullable().optional(),
  // A location may carry only a phone or email (a field tech logging a client
  // from a call); the shared writer and the web quick-add allow an empty street.
  address_line1: z.string().optional().default(''),
  address_line2: z.string().nullable().optional(),
  address_line3: z.string().nullable().optional(),
  city: z.string().optional().default(''),
  state_province: z.string().nullable().optional(),
  postal_code: z.string().nullable().optional(),
  country_code: z.string().min(2).max(3),
  country_name: z.string().min(1, 'Country name is required'),
  region_code: z.string().nullable().optional(),
  is_billing_address: z.boolean().optional().default(false),
  is_shipping_address: z.boolean().optional().default(false),
  is_default: z.boolean().optional().default(false),
  phone: locationPhoneField,
  phone_extension: locationPhoneExtensionField,
  fax: locationFaxField,
  fax_extension: locationFaxExtensionField,
  email: locationEmailField,
  notes: z.string().nullable().optional(),
  // Pre-fills new tickets and assets at the location; contract charges do not follow it.
  default_billing_profile_id: uuidSchema.nullable().optional(),
  is_active: z.boolean().optional().default(true)
});

// Typed partial (createUpdateSchema takes ZodObject<any>, which would erase the email type).
export const updateClientLocationSchema = partialWithoutDefaults(createClientLocationSchema).extend({
  // null clears the email; a blank string is "not sent", matching the shared optional() helper.
  email: z
    .union([z.null(), z.literal('').transform(() => undefined), emailFieldSchema])
    .optional(),
});

export const clientLocationResponseSchema = z.object({
  location_id: uuidSchema,
  client_id: uuidSchema,
  location_name: z.string().nullable(),
  address_line1: z.string(),
  address_line2: z.string().nullable(),
  address_line3: z.string().nullable(),
  city: z.string(),
  state_province: z.string().nullable(),
  postal_code: z.string().nullable(),
  country_code: z.string(),
  country_name: z.string(),
  region_code: z.string().nullable(),
  is_billing_address: z.boolean(),
  is_shipping_address: z.boolean(),
  is_default: z.boolean(),
  phone: z.string().nullable(),
  phone_extension: z.string().nullable().optional(),
  fax: z.string().nullable(),
  fax_extension: z.string().nullable().optional(),
  email: z.string().nullable(),
  notes: z.string().nullable(),
  default_billing_profile_id: uuidSchema.nullable().optional(),
  is_active: z.boolean(),
  /** How many contacts work at this location; a non-zero count is why a delete is refused. */
  contact_count: z.number().int().min(0).optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema
});

// Client with locations response
export const clientWithLocationsResponseSchema = clientResponseSchema.extend({
  locations: z.array(clientLocationResponseSchema).optional()
});

// Bulk operations schemas
export const bulkUpdateClientSchema = z.object({
  clients: z.array(z.object({
    client_id: uuidSchema,
    data: updateClientSchema
  })).min(1).max(100)
});

export const bulkDeleteClientSchema = z.object({
  client_ids: z.array(uuidSchema).min(1).max(100)
});

// Client stats schema
export const clientStatsResponseSchema = z.object({
  total_clients: z.number(),
  active_clients: z.number(),
  inactive_clients: z.number(),
  clients_by_billing_cycle: z.record(z.string(), z.number()).optional(),
  clients_by_client_type: z.record(z.string(), z.number()),
  total_credit_balance: z.number().optional(),
  average_credit_balance: z.number().optional()
});

// Export types for TypeScript
export type CreateClientData = z.infer<typeof createClientSchema>;
export type UpdateClientData = z.infer<typeof updateClientSchema>;
export type ClientFilterData = z.infer<typeof clientFilterSchema>;
export type ClientResponse = z.infer<typeof clientResponseSchema>;
export type CreateClientLocationData = z.infer<typeof createClientLocationSchema>;
export type UpdateClientLocationData = z.infer<typeof updateClientLocationSchema>;
export type ClientLocationResponse = z.infer<typeof clientLocationResponseSchema>;

// ---------------------------------------------------------------------------
// Client merge (absorbing a client as a billing profile)
// ---------------------------------------------------------------------------

export const clientMergePreviewRequestSchema = z.object({
  source_client_id: uuidSchema
});

export const clientMergeContactAssignmentSchema = z.object({
  contact_name_id: uuidSchema,
  billing_profile_id: uuidSchema,
  is_manager: z.boolean().optional(),
  can_view_profile_tickets: z.boolean().optional()
});

export const clientMergeContractDecisionSchema = z.object({
  client_contract_id: uuidSchema,
  choice: z.enum(['original', 'cutover']),
  // Only read for 'cutover'; a date on an 'original' row is ignored rather
  // than rejected, so a UI that keeps both in state stays valid.
  cutover_date: z.string().date().nullable().optional()
});

export const clientMergeExternalRemapChoiceSchema = z.object({
  mapping_id: uuidSchema,
  apply: z.boolean()
});

export const clientMergeRequestSchema = z.object({
  source_client_id: uuidSchema,
  contact_assignments: z.array(clientMergeContactAssignmentSchema).optional(),
  contract_decisions: z.array(clientMergeContractDecisionSchema).optional(),
  // Defaults to true in the engine: absence of a portal grant means "every
  // profile", which after a merge would be the whole destination client.
  pin_portal_grants: z.boolean().optional(),
  external_remap_choices: z.array(clientMergeExternalRemapChoiceSchema).optional(),
  /**
   * FR-G2: what happens to moving tickets, projects, assets and RMM
   * organization mappings that have no billing profile of their own.
   * `source_profile` (the default, and the pre-existing behaviour) stamps them
   * with the moved default; `target_default` leaves them to inherit the
   * target's.
   */
  billing_strategy: z.enum(['source_profile', 'target_default']).optional()
});

export const clientMergeResponseSchema = z.object({
  merge_id: uuidSchema,
  source_client_id: uuidSchema,
  target_client_id: uuidSchema,
  moved_profile_ids: z.array(uuidSchema),
  moved_default_profile_id: uuidSchema.nullable(),
  counts: z.record(z.string(), z.number()),
  remapped_external_mapping_ids: z.array(z.string()),
  skipped_external_mapping_ids: z.array(z.string()),
  billing_strategy: z.enum(['source_profile', 'target_default']).optional()
});

// ---------------------------------------------------------------------------
// Billing profile contacts
// ---------------------------------------------------------------------------

export const billingProfileContactSchema = z.object({
  contact_name_id: uuidSchema,
  is_manager: z.boolean().optional(),
  // A separate, explicit grant: naming a manager never widens what they read.
  can_view_profile_tickets: z.boolean().optional()
});

export const setBillingProfileContactsSchema = z.object({
  contacts: z.array(billingProfileContactSchema)
});

// ---------------------------------------------------------------------------
// Billing profiles
// ---------------------------------------------------------------------------

/** Billing settings of a profile that need `billing:read`; left out of the response without it. */
const billingProfileSettingsResponseShape = z.object({
  bill_to_name: z.string().nullable(),
  bill_to_location_id: uuidSchema.nullable(),
  bill_to_location_name: z.string().nullable(),
  billing_contact_id: uuidSchema.nullable(),
  billing_contact_name: z.string().nullable(),
  billing_email: z.string().nullable(),
  is_tax_exempt: z.boolean().nullable(),
  tax_exemption_certificate: z.string().nullable(),
  tax_id_number: z.string().nullable(),
  po_number: z.string().nullable(),
  po_required: z.boolean().nullable(),
  invoice_delivery_method: z.string().nullable(),
  invoice_template_id: uuidSchema.nullable(),
  invoice_template_name: z.string().nullable(),
  billing_cycle: z.string().nullable(),
  payment_terms: z.string().nullable(),
  preferred_payment_method: z.string().nullable(),
  no_invoice_copies: z.boolean()
}).partial().shape;

export const BILLING_PROFILE_PERMISSIONED_FIELDS = Object.keys(billingProfileSettingsResponseShape) as Array<
  keyof typeof billingProfileSettingsResponseShape
>;

/**
 * A client billing profile as stored. Settings that are nullable mean
 * "inherit from the client", so null is returned as null, not resolved.
 * `*_name` fields are display names for the matching `*_id`; null when the id is unset.
 * `client_name` is deliberately omitted: the profile is read under /clients/{id}.
 */
export const clientBillingProfileResponseSchema = z.object({
  billing_profile_id: uuidSchema,
  client_id: uuidSchema,
  name: z.string(),
  is_default: z.boolean(),
  is_system_managed_default: z.boolean(),
  is_active: z.boolean(),
  bills_separately: z.boolean(),
  ...billingProfileSettingsResponseShape,
  created_at: z.string().nullable(),
  updated_at: z.string().nullable()
});

export type ClientBillingProfileResponse = z.infer<typeof clientBillingProfileResponseSchema>;

const inheritableText = z.string().trim().min(1).nullable().optional();

/** Writable profile settings. Omitted is untouched; null goes back to inheriting from the client. */
const billingProfileSettingsBody = z.object({
  bills_separately: z.boolean().optional(),
  bill_to_name: inheritableText,
  bill_to_location_id: uuidSchema.nullable().optional(),
  billing_contact_id: uuidSchema.nullable().optional(),
  billing_email: emailFieldSchema.nullable().optional(),
  is_tax_exempt: z.boolean().nullable().optional(),
  tax_exemption_certificate: inheritableText,
  tax_id_number: inheritableText,
  po_number: inheritableText,
  po_required: z.boolean().nullable().optional(),
  invoice_delivery_method: z.enum(['email', 'mail', 'portal']).nullable().optional(),
  invoice_template_id: uuidSchema.nullable().optional(),
  billing_cycle: z.enum(['weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually']).nullable().optional()
    .describe('How often the contract lines invoiced on this profile are billed. Applies while the profile bills separately or is the default. Each period charges the line rate once; the rate is not scaled. Changing it rebuilds unbilled periods and keeps billed ones. null uses the billing cycle of the client.'),
  // The shared rules check the term against the tenant's list and keep a stored legacy value valid.
  payment_terms: storedPaymentTermSchema,
  preferred_payment_method: z.enum(PREFERRED_PAYMENT_METHODS).nullable().optional(),
  no_invoice_copies: z.boolean().optional()
});

// Strict: a mistyped setting must be refused, not reported as saved.
export const createClientBillingProfileSchema = billingProfileSettingsBody.extend({
  name: z.string().trim().min(1, 'A billing profile needs a name')
}).strict();

export const updateClientBillingProfileObjectSchema = billingProfileSettingsBody.extend({
  name: z.string().trim().min(1, 'A billing profile needs a name').optional(),
  is_default: z.boolean().optional(),
  is_active: z.boolean().optional()
}).strict();

export const updateClientBillingProfileSchema = updateClientBillingProfileObjectSchema.refine(
  (body) => Object.values(body).some((value) => value !== undefined),
  { message: 'Send at least one field to change' }
);

export type CreateClientBillingProfileData = z.infer<typeof createClientBillingProfileSchema>;
export type UpdateClientBillingProfileData = z.infer<typeof updateClientBillingProfileSchema>;

// ---------------------------------------------------------------------------
// Invoice copy recipients
// ---------------------------------------------------------------------------

/** One person to copy: a contact, optionally at one of their additional addresses, or a plain address. */
export const invoiceCopyRecipientInputSchema = z.object({
  contact_name_id: uuidSchema.optional(),
  contact_email_address: z.string().nullable().optional(),
  email: z.string().optional(),
  name: z.string().nullable().optional()
}).strict();

/** PUT replaces the whole list. Strict, so `no_copies` on the client's own list is refused, not ignored. */
export const setInvoiceCopyRecipientsSchema = z.object({
  recipients: z.array(invoiceCopyRecipientInputSchema).max(INVOICE_COPY_RECIPIENT_LIMIT)
}).strict();

export const setBillingProfileInvoiceCopyRecipientsSchema = setInvoiceCopyRecipientsSchema.extend({
  no_copies: z.boolean().optional()
});

export const invoiceCopyRecipientsResponseSchema = z.object({
  recipients: z.array(z.object({
    recipient_id: uuidSchema,
    contact_name_id: uuidSchema.nullable(),
    contact_email_address: z.string().nullable(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    status: z.enum(['send', 'skipped']),
    skip_reason: z.enum(['inactive_contact', 'invalid_email', 'contact_not_on_client', 'address_removed', 'duplicate']).nullable()
  }))
});

export const billingProfileInvoiceCopyRecipientsResponseSchema = invoiceCopyRecipientsResponseSchema.extend({
  no_copies: z.boolean()
});

export type InvoiceCopyRecipientsResponse = z.infer<typeof invoiceCopyRecipientsResponseSchema>;
export type BillingProfileInvoiceCopyRecipientsResponse = z.infer<typeof billingProfileInvoiceCopyRecipientsResponseSchema>;

export type ClientMergePreviewRequest = z.infer<typeof clientMergePreviewRequestSchema>;
export type ClientMergeRequest = z.infer<typeof clientMergeRequestSchema>;
export type SetBillingProfileContactsRequest = z.infer<typeof setBillingProfileContactsSchema>;
