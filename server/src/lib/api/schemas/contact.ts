/**
 * Contact API Schemas
 * Validation schemas for contact-related API endpoints
 */

import { z } from 'zod';
import {
  CONTACT_EMAIL_CANONICAL_TYPES,
  CONTACT_PHONE_CANONICAL_TYPES,
  CONTACT_WORK_ARRANGEMENTS,
} from '@alga-psa/shared/interfaces/contact.interfaces';
import { 
  uuidSchema, 
  createListQuerySchema, 
  createUpdateSchema,
  baseFilterSchema,
  booleanTransform
} from './common';
import {
  contactCoreFieldsSchema,
  emailFieldSchema,
  phoneExtensionSchema,
  phoneFieldSchema
} from '@alga-psa/validation';

// Structural rules for name/email/phone come from @alga-psa/validation so the REST
// API and the server actions accept and reject exactly the same inputs.
const { full_name: contactNameField } = contactCoreFieldsSchema.shape;

const contactPhoneCanonicalTypeSchema = z.enum(CONTACT_PHONE_CANONICAL_TYPES);
const contactEmailCanonicalTypeSchema = z.enum(CONTACT_EMAIL_CANONICAL_TYPES);
// LEVERAGE: pattern contact-row-input-schema — API and model (shared/models/contactModel.ts
// phoneRowInputSchema/emailRowInputSchema) each define the phone/email row input shape
export const contactPhoneNumberInputSchema = z.object({
  contact_phone_number_id: uuidSchema.optional().describe(
    'Include to keep an existing row on update; omit for a new row.'
  ),
  phone_number: phoneFieldSchema.pipe(z.string().min(1, 'Phone number is required')),
  extension: phoneExtensionSchema.nullish().describe('Digits only.'),
  canonical_type: contactPhoneCanonicalTypeSchema.nullish(),
  custom_type: z.string().trim().min(1).nullish(),
  is_default: z.boolean().optional(),
  display_order: z.number().int().min(0).optional(),
  // Response-only keys: accepted so a GET row can be sent back unchanged. The model's
  // non-strict phoneRowInputSchema strips them.
  normalized_phone_number: z.string().optional().describe('Read-only; ignored on write.'),
  custom_phone_type_id: uuidSchema.nullish().describe('Read-only; ignored on write.'),
  created_at: z.union([z.string(), z.date()]).nullish().describe('Read-only; ignored on write.'),
  updated_at: z.union([z.string(), z.date()]).nullish().describe('Read-only; ignored on write.')
}).strict().describe(
  'Each row needs canonical_type (work|mobile|home|fax|other) or custom_type, not both. ' +
  'When any rows are sent, exactly one must have is_default: true. ' +
  'On update, the array replaces all of the contact\'s phone numbers; include contact_phone_number_id to keep an existing row.'
);

export const contactEmailAddressInputSchema = z.object({
  contact_additional_email_address_id: uuidSchema.optional().describe(
    'Include to keep an existing row on update; omit for a new row.'
  ),
  email_address: emailFieldSchema.describe('Must be a valid email address.'),
  canonical_type: contactEmailCanonicalTypeSchema.nullish(),
  custom_type: z.string().trim().min(1).nullish(),
  display_order: z.number().int().min(0).optional(),
  // Response-only keys; see contactPhoneNumberInputSchema.
  normalized_email_address: z.string().optional().describe('Read-only; ignored on write.'),
  custom_email_type_id: uuidSchema.nullish().describe('Read-only; ignored on write.'),
  created_at: z.union([z.string(), z.date()]).nullish().describe('Read-only; ignored on write.'),
  updated_at: z.union([z.string(), z.date()]).nullish().describe('Read-only; ignored on write.')
}).strict().describe(
  'Each row needs canonical_type (work|personal|billing|other) or custom_type, not both. ' +
  'On update, the array replaces all of the contact\'s additional email addresses; include contact_additional_email_address_id to keep an existing row.'
);

const contactPhoneNumberResponseSchema = z.object({
  contact_phone_number_id: uuidSchema,
  phone_number: z.string(),
  extension: z.string().nullable().optional(),
  normalized_phone_number: z.string(),
  canonical_type: contactPhoneCanonicalTypeSchema.nullable(),
  custom_phone_type_id: uuidSchema.nullable().optional(),
  custom_type: z.string().nullable(),
  is_default: z.boolean(),
  display_order: z.number().int().min(0)
});

const contactEmailAddressResponseSchema = z.object({
  contact_additional_email_address_id: uuidSchema,
  email_address: z.string().email(),
  normalized_email_address: z.string().email(),
  canonical_type: contactEmailCanonicalTypeSchema.nullable(),
  custom_email_type_id: uuidSchema.nullable().optional(),
  custom_type: z.string().nullable(),
  display_order: z.number().int().min(0),
});

// A link the caller may write: the location must belong to the contact's client, which the model
// enforces (contact_location_client_mismatch); at most one may be primary.
const contactLocationInputSchema = z.object({
  location_id: uuidSchema,
  is_primary: z.boolean().optional(),
});

const contactLocationResponseSchema = z.object({
  location_id: uuidSchema,
  location_name: z.string().nullable(),
  is_primary: z.boolean(),
  is_active: z.boolean(),
  address_line1: z.string().nullable().optional(),
  address_line2: z.string().nullable().optional(),
  address_line3: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  state_province: z.string().nullable().optional(),
  postal_code: z.string().nullable().optional(),
  country_code: z.string().nullable().optional(),
  country_name: z.string().nullable().optional(),
});

export const contactWorkArrangementSchema = z.enum(CONTACT_WORK_ARRANGEMENTS);

// Create contact schema
export const createContactSchema = z.object({
  contact_kind: z.enum(['person', 'shared_mailbox']).optional(),
  full_name: contactNameField,
  client_id: uuidSchema.optional(),
  // Reports-to. Must be a person at the same client; null clears it on update.
  manager_contact_id: uuidSchema.nullable().optional(),
  phone_numbers: z.array(contactPhoneNumberInputSchema).optional().default([]),
  email: emailFieldSchema,
  primary_email_canonical_type: contactEmailCanonicalTypeSchema.nullish(),
  primary_email_custom_type: z.string().trim().min(1).nullish(),
  primary_email_custom_type_id: uuidSchema.nullable().optional(),
  additional_email_addresses: z.array(contactEmailAddressInputSchema).optional().default([]),
  role: z.string().max(100).optional(),
  notes: z.string().optional(),
  is_inactive: z.boolean().optional().default(false),
  work_arrangement: contactWorkArrangementSchema.nullish(),
  /** The links to make. On update, omitted leaves them untouched and [] removes them all. */
  locations: z.array(contactLocationInputSchema).optional(),
  tags: z.array(z.string()).optional()
}).strict();

// Update contact schema (all fields optional)
// Contact kind is established by sync or at creation. Generic updates cannot
// downgrade a shared mailbox to person and bypass portal eligibility checks.
export const updateContactSchema = createUpdateSchema(createContactSchema).omit({ contact_kind: true });

// Contact filter schema
export const contactFilterSchema = baseFilterSchema.extend({
  full_name: z.string().optional(),
  email: z.string().optional(),
  phone_number: z.string().optional(),
  client_id: uuidSchema.optional(),
  role: z.string().optional(),
  is_inactive: booleanTransform.optional(),
  has_client: booleanTransform.optional(),
  client_name: z.string().optional(),
  /** Contacts linked to this location in any role (primary or not). */
  location_id: uuidSchema.optional(),
  work_arrangement: contactWorkArrangementSchema.optional()
});

// Contact list query schema
export const contactListQuerySchema = createListQuerySchema(contactFilterSchema);

// Contact response schema
export const contactResponseSchema = z.object({
  contact_kind: z.enum(['person', 'shared_mailbox']).optional(),
  contact_name_id: uuidSchema,
  full_name: z.string(),
  client_id: uuidSchema.nullable(),
  manager_contact_id: uuidSchema.nullable().optional(),
  phone_numbers: z.array(contactPhoneNumberResponseSchema),
  default_phone_number: z.string().nullable().optional(),
  default_phone_type: z.string().nullable().optional(),
  email: z.string(),
  primary_email_canonical_type: contactEmailCanonicalTypeSchema.nullable().optional(),
  primary_email_custom_type_id: uuidSchema.nullable().optional(),
  primary_email_type: z.string().nullable().optional(),
  additional_email_addresses: z.array(contactEmailAddressResponseSchema).optional().default([]),
  role: z.string().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  is_inactive: z.boolean(),
  notes: z.string().nullable(),
  work_arrangement: contactWorkArrangementSchema.nullable().optional(),
  /** The client locations this person works at, primary first. */
  locations: z.array(contactLocationResponseSchema).optional().default([]),
  /** The contact groups of its client this person is in. */
  contact_groups: z.array(z.object({
    group_id: uuidSchema,
    name: z.string(),
    limits_portal_visibility: z.boolean(),
  })).optional(),
  avatarUrl: z.string().nullable().optional(),
  tenant: uuidSchema,
  tags: z.array(z.string()).optional(),
  // Joined fields
  client_name: z.string().nullable().optional()
});

// Contact with client details
export const contactWithClientResponseSchema = contactResponseSchema.extend({
  client: z.object({
    client_id: uuidSchema,
    client_name: z.string(),
    email: z.string().nullable(),
    phone_no: z.string().nullable(),
    is_inactive: z.boolean()
  }).nullable().optional()
});

// Bulk operations schemas
export const bulkUpdateContactSchema = z.object({
  contacts: z.array(z.object({
    contact_name_id: uuidSchema,
    data: updateContactSchema
  })).min(1).max(100)
});

export const bulkDeleteContactSchema = z.object({
  contact_ids: z.array(uuidSchema).min(1).max(100)
});

// Contact import/export schemas
export const contactImportSchema = z.object({
  contacts: z.array(createContactSchema).min(1).max(1000),
  options: z.object({
    update_existing: z.boolean().optional().default(false),
    skip_invalid: z.boolean().optional().default(true),
    dry_run: z.boolean().optional().default(false)
  }).optional()
});

export const contactExportQuerySchema = z.object({
  format: z.enum(['csv', 'json']).optional().default('csv'),
  include_inactive: booleanTransform.prefault("false"),
  client_id: uuidSchema.optional(),
  fields: z.array(z.string()).optional()
});

// Contact statistics schema
export const contactStatsResponseSchema = z.object({
  total_contacts: z.number(),
  active_contacts: z.number(),
  inactive_contacts: z.number(),
  contacts_with_client: z.number(),
  contacts_without_client: z.number(),
  contacts_by_role: z.record(z.string(), z.number()),
  recent_contacts: z.number() // contacts created in last 30 days
});

// Search schema for advanced contact search
export const contactSearchSchema = z.object({
  query: z.string().min(1, 'Search query is required'),
  fields: z.union([
    z.array(z.enum(['full_name', 'email', 'phone_number', 'role', 'notes'])),
    z.string().transform(val => val.split(',').map(f => f.trim()))
  ]).optional(),
  client_id: uuidSchema.optional(),
  include_inactive: booleanTransform.prefault("false"),
  limit: z.string().transform(val => parseInt(val)).pipe(z.number().min(1).max(100)).prefault('25')
});

// Export types for TypeScript
export type CreateContactData = z.infer<typeof createContactSchema>;
export type UpdateContactData = z.infer<typeof updateContactSchema>;
export type ContactFilterData = z.infer<typeof contactFilterSchema>;
export type ContactResponse = z.infer<typeof contactResponseSchema>;
export type ContactWithClientResponse = z.infer<typeof contactWithClientResponseSchema>;
export type ContactSearchData = z.infer<typeof contactSearchSchema>;
export type ContactImportData = z.infer<typeof contactImportSchema>;
export type ContactExportQuery = z.infer<typeof contactExportQuerySchema>;
