/**
 * Shared Contact Model - Core business logic for contact operations
 * This model contains the essential contact business logic extracted from
 * server actions and used by both server actions and workflow actions.
 */

import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { auditLog, tenantDb } from '@alga-psa/db';
// A separate import on purpose: contactModelTenantScoped.contract.test pins the line above.
import { withSavepoint } from '@alga-psa/db';
import { isEnterprise } from '@alga-psa/core';
import { EmailOwnershipError, resolveContactEmailOwnership } from './contactEmailOwnership';
import { closeOpenAssignmentsForContact } from './assetAssignmentModel';
import { clearGroupContactLinksForContact } from './assetGroupContactModel';
import { removeAllForContact } from './contactGroupMembership';
import {
  captureAddressesUsedByInvoiceCopies,
  reconcileInvoiceCopyRecipientsForContactEmails,
  removeInvoiceCopyRecipientsForContact,
} from '../billingClients/invoiceCopyRecipients';
import {
  CONTACT_PHONE_CANONICAL_TYPES,
  type ContactPhoneCanonicalType,
  type ContactPhoneNumberInput,
  CONTACT_EMAIL_CANONICAL_TYPES,
  CONTACT_WORK_ARRANGEMENTS,
  type ContactEmailCanonicalType,
  type IContactEmailAddress,
  type ContactEmailAddressInput,
  type IContact,
  type IContactPhoneNumber,
  type CreateContactInput,
  type UpdateContactInput,
} from '../interfaces/contact.interfaces';
import { ValidationResult } from '../interfaces/validation.interfaces';
import { checkContactPhoneNumberValue, normalizePhoneForSearch } from './contactPhoneValue';

const canonicalPhoneTypeSchema = z.enum(CONTACT_PHONE_CANONICAL_TYPES);
const canonicalEmailTypeSchema = z.enum(CONTACT_EMAIL_CANONICAL_TYPES);
const workArrangementSchema = z.enum(CONTACT_WORK_ARRANGEMENTS);

export async function isSharedMailboxContact(
  db: Knex | Knex.Transaction,
  tenant: string,
  contactId: string
): Promise<boolean> {
  const contact = await tenantDb(db, tenant).table('contacts')
    .where({ contact_name_id: contactId })
    .first('contact_kind');
  return contact?.contact_kind === 'shared_mailbox';
}

export async function assertContactIsNotSharedMailbox(
  db: Knex | Knex.Transaction,
  tenant: string,
  contactId: string,
  message = 'Shared mailbox contacts cannot have a client portal user.'
): Promise<void> {
  if (await isSharedMailboxContact(db, tenant, contactId)) {
    throw new Error(message);
  }
}

/** Upper bound on the reports-to chain walked for cycle detection. */
const MAX_MANAGER_CHAIN_DEPTH = 100;

/** Nulls reports-to and asset-assignment references to a contact; call before hard-deleting it. */
export async function clearContactLinksBeforeDelete(
  db: Knex | Knex.Transaction,
  tenant: string,
  contactId: string
): Promise<void> {
  // Reports-to and asset assignment are NO ACTION composite FKs (a composite
  // SET NULL would null `tenant` too, and Citus refuses it), so every code path
  // that hard-deletes a contact must clear them first, in the same transaction.
  const scoped = tenantDb(db, tenant);
  await scoped.table('contacts')
    .where({ manager_contact_id: contactId })
    .update({ manager_contact_id: null });
  // quote_decisions.contact_id is a NO ACTION composite FK on Citus; the signer name
  // and email stay on the row, so the acceptance audit trail survives the contact.
  await scoped.table('quote_decisions')
    .where({ contact_id: contactId })
    .update({ contact_id: null });
  // FR-E6: the contact stops being a workspace user; a deleted bundle owner
  // leaves its members unassigned through the checkout engine.
  await clearGroupContactLinksForContact(db, tenant, contactId);
  // The membership key cascades only where both tables share a distribution state.
  await removeAllForContact(db, tenant, contactId);
  // FR-C5 / F011: the checkouts and assignments the contact held are closed
  // through the engine (preserving asset status and clearing descendant effective
  // contacts), not deleted — "who had this laptop in March" must survive the
  // person leaving.
  await closeOpenAssignmentsForContact(db, tenant, contactId);
  // Clear any legacy drifted assets rows that still reference the deleted
  // contact without an open checkout so the NO ACTION composite FK never blocks deletion.
  await scoped.table('assets')
    .where({ contact_name_id: contactId })
    .update({ contact_name_id: null });
}

export interface DeleteContactCascadeOptions {
  /** Tag cleanup lives in @alga-psa/tags, which shared cannot depend on; callers inject it. */
  deleteTags?: (trx: Knex.Transaction, contactId: string) => Promise<unknown>;
}

/** Nulls the Entra reconciliation queue's pointer at a contact about to be deleted. */
async function cleanupEntraReferencesBeforeContactDelete(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string
): Promise<void> {
  if (!isEnterprise) {
    return;
  }

  const queueTableExists = await trx('information_schema.tables')
    .where({ table_schema: 'public', table_name: 'entra_contact_reconciliation_queue' })
    .first('table_name');

  if (!queueTableExists) {
    return;
  }

  await tenantScopedTable(trx, 'entra_contact_reconciliation_queue', tenant)
    .where({ resolved_contact_id: contactId })
    .update({
      resolved_contact_id: null,
      updated_at: trx.fn.now(),
    });
}

/**
 * The whole hard-delete cascade for one contact, run inside the caller's transaction.
 * Every delete path (MSP action, REST API) shares it so none of them can quietly
 * skip a child table and leave orphans — a portal user stranded on a deleted
 * contact can neither sign in nor be invited again.
 *
 * Returns the number of contact rows removed (0 when the contact was already gone).
 */
export async function deleteContactCascade(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string,
  options: DeleteContactCascadeOptions = {}
): Promise<number> {
  // Lock the contact before deleting its invitations, matching completion and issuance.
  const contactRecord = await tenantScopedTable(trx, 'contacts', tenant)
    .where({ contact_name_id: contactId })
    .forUpdate()
    .first('notes_document_id');

  await options.deleteTags?.(trx, contactId);

  // Child records owned by the contact
  await removeInvoiceCopyRecipientsForContact(trx, tenant, contactId);
  await tenantScopedTable(trx, 'contact_phone_numbers', tenant).where({ contact_name_id: contactId }).delete();
  await tenantScopedTable(trx, 'contact_additional_email_addresses', tenant).where({ contact_name_id: contactId }).delete();
  await tenantScopedTable(trx, 'comments', tenant).where({ contact_id: contactId }).delete();
  await tenantScopedTable(trx, 'portal_invitations', tenant).where({ contact_id: contactId }).delete();

  await clearContactLinksBeforeDelete(trx, tenant, contactId);

  // Unlink from any RMM org mapping using this contact as its default
  // notification contact (no FK; Citus rejects ON DELETE SET NULL).
  await tenantScopedTable(trx, 'rmm_organization_mappings', tenant)
    .where({ default_contact_id: contactId })
    .update({ default_contact_id: null, updated_at: new Date().toISOString() });

  if (contactRecord?.notes_document_id) {
    await tenantScopedTable(trx, 'document_block_content', tenant)
      .where({ document_id: contactRecord.notes_document_id })
      .delete();

    await tenantScopedTable(trx, 'document_associations', tenant)
      .where({ document_id: contactRecord.notes_document_id })
      .delete();

    await tenantScopedTable(trx, 'documents', tenant)
      .where({ document_id: contactRecord.notes_document_id })
      .delete();
  }

  await cleanupEntraReferencesBeforeContactDelete(trx, tenant, contactId);

  return tenantScopedTable(trx, 'contacts', tenant)
    .where({ contact_name_id: contactId })
    .delete();
}

/**
 * Guards `contacts.manager_contact_id`. The database only guarantees the manager
 * exists in the tenant and is not the contact itself; everything else lives here
 * so every write path (MSP actions, portal admin, REST v1, workflows) shares it:
 *
 *  - the manager belongs to the same client as the contact (managers never cross
 *    a client boundary, so "my staff" can never leak another client's tickets);
 *  - the manager is a person, not a shared mailbox;
 *  - the manager is not the contact itself;
 *  - no cycle results: walking up from the manager must never reach the contact.
 *
 * `contactId` is omitted when the contact is being created (a brand-new contact
 * has no reports, so it cannot close a cycle).
 */
export async function assertValidContactManager(
  db: Knex | Knex.Transaction,
  tenant: string,
  input: { contactId?: string | null; clientId: string | null | undefined; managerContactId: string }
): Promise<void> {
  const { contactId, clientId, managerContactId } = input;

  if (!clientId) {
    throw new Error('VALIDATION_ERROR: A contact must belong to a client before a manager can be set');
  }
  if (contactId && managerContactId === contactId) {
    throw new Error('VALIDATION_ERROR: A contact cannot be their own manager');
  }

  const scoped = tenantDb(db, tenant);
  const manager = await scoped.table('contacts')
    .where({ contact_name_id: managerContactId })
    .first('contact_name_id', 'client_id', 'contact_kind');

  if (!manager) {
    throw new Error('FOREIGN_KEY_ERROR: The selected manager no longer exists');
  }
  if (manager.client_id !== clientId) {
    throw new Error('VALIDATION_ERROR: The manager must belong to the same client as the contact');
  }
  if (manager.contact_kind === 'shared_mailbox') {
    throw new Error('VALIDATION_ERROR: A shared mailbox cannot be a manager');
  }

  if (!contactId) return;

  // Walk up the chain from the manager; reaching the contact means a cycle.
  const visited = new Set<string>([managerContactId]);
  let cursor: string | null = managerContactId;
  for (let depth = 0; cursor && depth < MAX_MANAGER_CHAIN_DEPTH; depth += 1) {
    const row: { manager_contact_id: string | null } | undefined = await scoped.table('contacts')
      .where({ contact_name_id: cursor })
      .first('manager_contact_id');
    const next: string | null = row?.manager_contact_id ?? null;
    if (!next) return;
    if (next === contactId) {
      throw new Error('VALIDATION_ERROR: This manager assignment would create a reporting loop');
    }
    if (visited.has(next)) return; // pre-existing loop elsewhere; it cannot involve this contact
    visited.add(next);
    cursor = next;
  }
  if (cursor) {
    throw new Error('VALIDATION_ERROR: The reporting chain is too deep');
  }
}

// LEVERAGE: pattern contact-row-input-schema — API (server/src/lib/api/schemas/contact.ts) and model
// each define the phone/email row input shape
const phoneRowInputSchema = z.object({
  contact_phone_number_id: z.string().guid().optional(),
  phone_number: z.string().trim().min(1, 'Phone number is required'),
  // Extension has its own column; it is never packed into phone_number.
  extension: z.string().trim().regex(/^\d*$/, 'Extension can only contain digits').max(10).nullish(),
  canonical_type: canonicalPhoneTypeSchema.nullish(),
  custom_type: z.string().trim().min(1).nullish(),
  is_default: z.boolean().optional(),
  display_order: z.number().int().min(0).optional(),
});

const emailRowInputSchema = z.object({
  contact_additional_email_address_id: z.string().guid().optional(),
  email_address: z.string().trim().min(1, 'Email address is required'),
  canonical_type: canonicalEmailTypeSchema.nullish(),
  custom_type: z.string().trim().min(1).nullish(),
  display_order: z.number().int().min(0).optional(),
});

// =============================================================================
// VALIDATION SCHEMAS
// =============================================================================

export const contactFormSchema = z.object({
  contact_kind: z.enum(['person', 'shared_mailbox']).optional(),
  full_name: z.string().trim().min(1, 'Full name is required'),
  // Validate with the same pattern the action/model/client all use, and surface a
  // single clear message. A z.union([...email(), '', null]) here reported a confusing
  // wrapped "Validation failed: email: Invalid email address" and could diverge from
  // the regex used elsewhere, leaving users with an unhelpful error on a bad email.
  email: z
    .string()
    .trim()
    .nullable()
    .optional()
    .refine(
      (value) => value == null || value === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
      { message: 'Please enter a valid email address' }
    ),
  primary_email_canonical_type: canonicalEmailTypeSchema.nullish(),
  primary_email_custom_type: z.string().trim().min(1).nullish(),
  primary_email_custom_type_id: z.string().guid().nullable().optional(),
  additional_email_addresses: z.array(emailRowInputSchema).optional(),
  phone_numbers: z.array(phoneRowInputSchema).optional(),
  client_id: z.string().guid('Client ID must be a valid UUID').optional().nullable(),
  inbound_ticket_defaults_id: z.string().guid('Inbound ticket destination must be a valid UUID').nullable().optional(),
  manager_contact_id: z.string().guid('Manager must be a valid contact').nullable().optional(),
  role: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  is_inactive: z.boolean().optional(),
  work_arrangement: workArrangementSchema.nullish(),
});

export const contactSchema = z.object({
  contact_kind: z.enum(['person', 'shared_mailbox']).optional(),
  contact_name_id: z.string().guid(),
  tenant: z.string().guid(),
  full_name: z.string(),
  client_id: z.string().guid().nullable(),
  primary_email_canonical_type: canonicalEmailTypeSchema.nullable(),
  primary_email_custom_type_id: z.string().guid().nullable().optional(),
  primary_email_type: z.string().nullable().optional(),
  additional_email_addresses: z.array(
    z.object({
      contact_additional_email_address_id: z.string().guid(),
      email_address: z.string(),
      normalized_email_address: z.string(),
      canonical_type: canonicalEmailTypeSchema.nullable(),
      custom_email_type_id: z.string().guid().nullable().optional(),
      custom_type: z.string().nullable(),
      display_order: z.number().int().min(0),
      created_at: z.string().optional(),
      updated_at: z.string().optional(),
    })
  ),
  phone_numbers: z.array(
    z.object({
      contact_phone_number_id: z.string().guid(),
      phone_number: z.string(),
      normalized_phone_number: z.string(),
      canonical_type: canonicalPhoneTypeSchema.nullable(),
      custom_phone_type_id: z.string().guid().nullable().optional(),
      custom_type: z.string().nullable(),
      is_default: z.boolean(),
      display_order: z.number().int().min(0),
      created_at: z.string().optional(),
      updated_at: z.string().optional(),
    })
  ),
  default_phone_number: z.string().nullable().optional(),
  default_phone_type: z.string().nullable().optional(),
  email: z.string().nullable(),
  role: z.string().nullable(),
  notes: z.string().nullable(),
  is_inactive: z.boolean().nullable(),
  work_arrangement: workArrangementSchema.nullish(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const contactUpdateSchema = contactFormSchema.partial();

export type {
  IContact,
  IContactPhoneNumber,
  IContactEmailAddress,
  ContactEmailAddressInput,
  ContactPhoneNumberInput,
  CreateContactInput,
  UpdateContactInput,
} from '../interfaces/contact.interfaces';
export type { ValidationResult } from '../interfaces/validation.interfaces';
export { EmailOwnershipError, resolveContactEmailOwnership } from './contactEmailOwnership';
export type { ContactEmailOwner } from './contactEmailOwnership';

type ContactRecord = {
  contact_name_id: string;
  tenant: string;
  full_name: string;
  client_id: string | null;
  primary_email_canonical_type: ContactEmailCanonicalType | null;
  primary_email_custom_type_id: string | null;
  primary_email_type?: string | null;
  email: string | null;
  role: string | null;
  notes: string | null;
  is_inactive: boolean | null;
  created_at: string;
  updated_at: string;
  [key: string]: any;
};

type ContactPhoneRow = {
  contact_phone_number_id: string;
  contact_name_id: string;
  phone_number: string;
  normalized_phone_number: string;
  canonical_type: ContactPhoneCanonicalType | null;
  custom_phone_type_id: string | null;
  custom_type: string | null;
  is_default: boolean;
  display_order: number;
  created_at?: string;
  updated_at?: string;
};

type ContactEmailRow = {
  contact_additional_email_address_id: string;
  contact_name_id?: string;
  email_address: string;
  normalized_email_address: string;
  canonical_type: ContactEmailCanonicalType | null;
  custom_email_type_id?: string | null;
  custom_type: string | null;
  display_order: number;
  created_at?: string;
  updated_at?: string;
};

type ContactPhoneTypeDefinitionRow = {
  contact_phone_type_id: string;
  label: string;
  normalized_label: string;
};

type ContactEmailTypeDefinitionRow = {
  contact_email_type_id: string;
  label: string;
  normalized_label: string;
};

type ContactEmailTypeLabelRow = Pick<ContactEmailTypeDefinitionRow, 'contact_email_type_id' | 'label'>;

type PreparedPhoneNumberInput = {
  contact_phone_number_id?: string;
  phone_number: string;
  extension: string | null;
  canonical_type: ContactPhoneCanonicalType | null;
  custom_type: string | null;
  normalized_custom_type: string | null;
  is_default: boolean;
  display_order: number;
};

type PreparedEmailAddressInput = {
  contact_additional_email_address_id?: string;
  email_address: string;
  normalized_email_address: string;
  canonical_type: ContactEmailCanonicalType | null;
  custom_type: string | null;
  normalized_custom_type: string | null;
  custom_email_type_id?: string | null;
  display_order: number;
};

type PreparedPrimaryEmailTypeInput = {
  canonicalType: ContactEmailCanonicalType | null;
  customTypeId: string | null;
  customType: string | null;
  normalizedCustomType: string | null;
};

type ContactWithPhones = ContactRecord & Pick<IContact, 'phone_numbers' | 'default_phone_number' | 'default_phone_type'>;

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function tenantScopedTable(trx: Knex.Transaction, table: string, tenant: string): Knex.QueryBuilder {
  return tenantDb(trx, tenant).table(table);
}

function tenantJoin(
  trx: Knex.Transaction,
  tenant: string,
  query: Knex.QueryBuilder,
  table: string,
  left: string,
  right: string,
  options?: Parameters<ReturnType<typeof tenantDb>['tenantJoin']>[4]
): Knex.QueryBuilder {
  return tenantDb(trx, tenant).tenantJoin(query, table, left, right, options);
}

// =============================================================================
// VALIDATION HELPER FUNCTIONS
// =============================================================================

export function validateData<T>(schema: z.ZodSchema<T>, data: unknown): T {
  try {
    return schema.parse(data);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const errorMessages = error.issues.map(err => `${err.path.join('.')}: ${err.message}`).join(', ');
      throw new Error(`Validation failed: ${errorMessages}`);
    }
    throw error;
  }
}

export function cleanNullableFields(data: Record<string, any>): Record<string, any> {
  const cleaned = { ...data };
  const nullableFields = [
    'email', 'client_id', 'role', 'manager_contact_id',
    'title', 'department', 'notes', 'login_email',
  ];

  for (const field of nullableFields) {
    if (cleaned[field] === '') {
      cleaned[field] = null;
    }
  }

  return cleaned;
}

export function parseFullName(fullName: string): { firstName: string; lastName: string } {
  const nameParts = fullName.trim().split(/\s+/);

  if (nameParts.length === 1) {
    return {
      firstName: nameParts[0],
      lastName: '',
    };
  }

  return {
    firstName: nameParts[0],
    lastName: nameParts.slice(1).join(' '),
  };
}

function normalizeCustomTypeLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeEmailAddress(emailAddress: string): string {
  return emailAddress.trim().toLowerCase();
}

function contactEmailConflictMessage(error: unknown): string | null {
  const dbError = error as { code?: string; constraint?: string };
  if (
    dbError?.code === '23505' &&
    (
      dbError.constraint === 'ux_contact_additional_email_addresses_tenant_normalized_email' ||
      dbError.constraint === 'contacts_email_tenant_unique' ||
      dbError.constraint === 'contacts_tenant_email_unique'
    )
  ) {
    return 'EMAIL_EXISTS: A contact with this email address already exists in the system';
  }

  if (!(error instanceof Error)) {
    return null;
  }

  const message = error.message;
  if (
    message.includes('duplicate key') &&
    (
      message.includes('ux_contact_additional_email_addresses_tenant_normalized_email') ||
      message.includes('contacts_email_tenant_unique') ||
      message.includes('contacts_tenant_email_unique')
    )
  ) {
    return 'EMAIL_EXISTS: A contact with this email address already exists in the system';
  }
  if (message.includes('A contact email already exists as an additional email address in this tenant')) {
    return 'EMAIL_EXISTS: A contact with this email address already exists in the system';
  }
  if (message.includes('An additional email address already exists as a contact primary email in this tenant')) {
    return 'EMAIL_EXISTS: A contact email address already exists in this tenant';
  }

  return null;
}

/**
 * Turn a unique-constraint race into the same structured error the pre-check
 * throws. The owner is looked up now, for whichever of the candidate addresses
 * is owned by a *different* contact, so a race cannot degrade the message.
 * Falls back to the plain message when no owner can be found.
 */
async function toEmailConflictError(
  error: unknown,
  tenant: string,
  candidateEmails: string[],
  trx: Knex.Transaction,
  excludeContactId?: string
): Promise<Error | null> {
  const message = contactEmailConflictMessage(error);
  if (!message) {
    return null;
  }
  for (const email of candidateEmails) {
    if (!email) continue;
    const owner = await resolveContactEmailOwnership(tenant, email, trx);
    if (owner && owner.contactNameId !== excludeContactId) {
      return new EmailOwnershipError(owner, message);
    }
  }
  return new Error(message);
}

function toPreparedEmailAddressInput(row: ContactEmailRow): PreparedEmailAddressInput {
  return {
    contact_additional_email_address_id: row.contact_additional_email_address_id,
    email_address: row.email_address,
    normalized_email_address: row.normalized_email_address,
    canonical_type: row.canonical_type,
    custom_type: row.custom_type,
    normalized_custom_type: row.custom_type ? normalizeCustomTypeLabel(row.custom_type) : null,
    custom_email_type_id: row.custom_email_type_id ?? null,
    display_order: row.display_order,
  };
}

function deriveDefaultPhoneType(phoneNumber: Pick<IContactPhoneNumber, 'canonical_type' | 'custom_type'> | undefined): string | null {
  if (!phoneNumber) return null;
  return phoneNumber.custom_type ?? phoneNumber.canonical_type ?? null;
}

function derivePrimaryEmailType(
  primaryCanonicalType: ContactEmailCanonicalType | null,
  primaryCustomTypeId: string | null,
  customTypeMap: Map<string, string>,
): string | null {
  if (primaryCustomTypeId) {
    return customTypeMap.get(primaryCustomTypeId) ?? null;
  }
  return primaryCanonicalType;
}

/** Who is changing a contact and through which path, for the audit trail. */
export interface ContactUpdateOrigin {
  actorUserId?: string;
  source?: string;
}

/**
 * A contact group belongs to one client, so a contact that changes client leaves all its groups. Call in
 * the same transaction as every `contacts.client_id` write; the removal is recorded in the audit log.
 */
export async function clearContactGroupForClientChange(
  trx: Knex.Transaction,
  tenant: string,
  change: ContactUpdateOrigin & { contactId: string; previousClientId: string | null; nextClientId: string | null }
): Promise<Array<{ group_id: string; name: string }>> {
  const { contactId, previousClientId, nextClientId, actorUserId, source } = change;
  if (previousClientId === nextClientId) return [];

  // Held until the client change commits, so nobody adds the contact to a group of the old client meanwhile.
  await tenantScopedTable(trx, 'contacts', tenant)
    .where('contact_name_id', contactId)
    .forUpdate()
    .first('contact_name_id');
  const removed = await removeAllForContact(trx, tenant, contactId);
  if (removed.length === 0) return [];

  await auditLog(trx, {
    tenant,
    userId: actorUserId,
    operation: 'contact_group_removed_on_client_change',
    tableName: 'contacts',
    recordId: contactId,
    changedData: { contact_group_ids: { from: removed.map((group) => group.group_id), to: [] } },
    details: {
      group_names: removed.map((group) => group.name),
      previous_client_id: previousClientId,
      new_client_id: nextClientId,
      source: source ?? null,
    },
  });

  return removed;
}

// =============================================================================
// CORE CONTACT MODEL
// =============================================================================

export class ContactModel {
  static readonly canonicalPhoneTypes = CONTACT_PHONE_CANONICAL_TYPES;
  static readonly canonicalEmailTypes = CONTACT_EMAIL_CANONICAL_TYPES;

  static validateCreateContactInput(input: CreateContactInput): ValidationResult {
    try {
      if (!input.full_name || input.full_name.trim() === '') {
        return { valid: false, errors: ['Full name is required'] };
      }

      const cleanedInput = cleanNullableFields(input as Record<string, any>);
      const validatedData = validateData(contactFormSchema, cleanedInput);
      const phoneValidation = this.validatePhoneNumbers(validatedData.phone_numbers as ContactPhoneNumberInput[] | undefined);
      if (!phoneValidation.valid) {
        return phoneValidation;
      }
      const emailValidation = this.validateEmailAddressPayload(validatedData.additional_email_addresses as ContactEmailAddressInput[] | undefined, {
        primaryEmail: validatedData.email,
      });
      if (!emailValidation.valid) {
        return emailValidation;
      }
      const primaryTypeValidation = this.validatePrimaryEmailTypeInput(
        validatedData.primary_email_canonical_type,
        validatedData.primary_email_custom_type_id,
        validatedData.primary_email_custom_type
      );
      if (!primaryTypeValidation.valid) {
        return primaryTypeValidation;
      }

      return {
        valid: true,
        data: {
          ...validatedData,
          phone_numbers: phoneValidation.data ?? [],
          additional_email_addresses: emailValidation.data ?? [],
          primary_email_canonical_type: primaryTypeValidation.data?.canonicalType ?? null,
          primary_email_custom_type: primaryTypeValidation.data?.customType ?? null,
          primary_email_custom_type_id: primaryTypeValidation.data?.customTypeId ?? null,
        },
      };
    } catch (error) {
      return {
        valid: false,
        errors: [error instanceof Error ? error.message : 'Validation failed'],
      };
    }
  }

  static validateUpdateContactInput(input: UpdateContactInput): ValidationResult {
    try {
      const cleanedInput = cleanNullableFields(input as Record<string, any>);
      const validatedData = validateData(contactUpdateSchema, cleanedInput);
      const phoneValidation = this.validatePhoneNumbers(validatedData.phone_numbers as ContactPhoneNumberInput[] | undefined, { allowUndefined: true });
      if (!phoneValidation.valid) {
        return phoneValidation;
      }
      const emailValidation = this.validateEmailAddressPayload(validatedData.additional_email_addresses as ContactEmailAddressInput[] | undefined, {
        allowUndefined: true,
      });
      if (!emailValidation.valid) {
        return emailValidation;
      }
      const primaryTypeValidation = this.validatePrimaryEmailTypeInput(
        validatedData.primary_email_canonical_type,
        validatedData.primary_email_custom_type_id,
        validatedData.primary_email_custom_type
      );
      if (!primaryTypeValidation.valid) {
        return primaryTypeValidation;
      }

      return {
        valid: true,
        data: {
          ...validatedData,
          ...(phoneValidation.data !== undefined ? { phone_numbers: phoneValidation.data } : {}),
          ...(emailValidation.data !== undefined ? { additional_email_addresses: emailValidation.data } : {}),
          ...(validatedData.primary_email_canonical_type !== undefined || validatedData.primary_email_custom_type_id !== undefined
            ? {
              primary_email_canonical_type: primaryTypeValidation.data?.canonicalType ?? null,
              primary_email_custom_type: primaryTypeValidation.data?.customType ?? null,
              primary_email_custom_type_id: primaryTypeValidation.data?.customTypeId ?? null,
            }
            : {}),
        },
      };
    } catch (error) {
      return {
        valid: false,
        errors: [error instanceof Error ? error.message : 'Validation failed'],
      };
    }
  }

  static validatePhoneNumbers(
    phoneNumbers: ContactPhoneNumberInput[] | undefined,
    options: { allowUndefined?: boolean } = {}
  ): ValidationResult {
    if (phoneNumbers === undefined) {
      return options.allowUndefined ? { valid: true, data: undefined } : { valid: true, data: [] };
    }

    if (!Array.isArray(phoneNumbers)) {
      return { valid: false, errors: ['Phone numbers must be an array'] };
    }

    const normalizedRows: PreparedPhoneNumberInput[] = [];
    const seenCustomLabels = new Set<string>();
    let defaultCount = 0;

    for (let index = 0; index < phoneNumbers.length; index += 1) {
      const row = phoneNumbers[index];
      const parsedRow = phoneRowInputSchema.safeParse(row);
      if (!parsedRow.success) {
        return {
          valid: false,
          errors: parsedRow.error.issues.map(error => `phone_numbers.${index}.${error.path.join('.')}: ${error.message}`),
        };
      }

      const phoneValueCheck = checkContactPhoneNumberValue(parsedRow.data.phone_number);
      if (phoneValueCheck.valid === false) {
        return { valid: false, errors: [`phone_numbers.${index}.phone_number: ${phoneValueCheck.message}`] };
      }
      const trimmedPhoneNumber = phoneValueCheck.phoneNumber;
      const normalizedDigits = normalizePhoneForSearch(trimmedPhoneNumber);

      const canonicalType = parsedRow.data.canonical_type ?? null;
      const customType = parsedRow.data.custom_type?.trim() || null;
      if (!canonicalType && !customType) {
        return { valid: false, errors: [`phone_numbers.${index}: Choose a canonical type or provide a custom type`] };
      }
      if (canonicalType && customType) {
        return { valid: false, errors: [`phone_numbers.${index}: A phone row cannot have both canonical and custom types`] };
      }

      const normalizedCustomType = customType ? normalizeCustomTypeLabel(customType) : null;
      if (normalizedCustomType && ContactModel.canonicalPhoneTypes.includes(normalizedCustomType as ContactPhoneCanonicalType)) {
        return { valid: false, errors: [`phone_numbers.${index}.custom_type: Use the canonical type picker for "${normalizedCustomType}"`] };
      }

      if (normalizedCustomType) {
        if (seenCustomLabels.has(normalizedCustomType)) {
          return { valid: false, errors: [`phone_numbers.${index}.custom_type: Duplicate custom phone type labels are not allowed`] };
        }
        seenCustomLabels.add(normalizedCustomType);
      }

      const isDefault = Boolean(parsedRow.data.is_default);
      if (isDefault) {
        defaultCount += 1;
      }

      normalizedRows.push({
        contact_phone_number_id: parsedRow.data.contact_phone_number_id,
        phone_number: trimmedPhoneNumber,
        extension: parsedRow.data.extension?.trim() || null,
        canonical_type: canonicalType,
        custom_type: customType,
        normalized_custom_type: normalizedCustomType,
        is_default: isDefault,
        display_order: index,
      });
    }

    if (normalizedRows.length > 0 && defaultCount !== 1) {
      return {
        valid: false,
        errors: [defaultCount === 0
          ? 'Exactly one default phone number is required when phone numbers are present'
          : 'Only one phone number can be marked as default'],
      };
    }

    return { valid: true, data: normalizedRows };
  }

  static validateEmailAddressPayload(
    additionalEmailAddresses: ContactEmailAddressInput[] | undefined,
    options: { allowUndefined?: boolean; primaryEmail?: string | null } = {}
  ): ValidationResult {
    if (additionalEmailAddresses === undefined) {
      return options.allowUndefined ? { valid: true, data: undefined } : { valid: true, data: [] };
    }

    if (!Array.isArray(additionalEmailAddresses)) {
      return { valid: false, errors: ['additional_email_addresses must be an array'] };
    }

    const normalizedRows: PreparedEmailAddressInput[] = [];
    const errors: string[] = [];
    const seenEmails = new Set<string>();
    const seenCustomLabels = new Set<string>();
    const normalizedPrimary = options.primaryEmail ? normalizeEmailAddress(options.primaryEmail) : null;

    for (let index = 0; index < additionalEmailAddresses.length; index += 1) {
      const row = additionalEmailAddresses[index];
      const parsedRow = emailRowInputSchema.safeParse(row);
      if (!parsedRow.success) {
        errors.push(...parsedRow.error.issues.map(error => `additional_email_addresses.${index}.${error.path.join('.')}: ${error.message}`));
        continue;
      }

      const trimmedEmail = parsedRow.data.email_address.trim();
      const normalizedEmail = normalizeEmailAddress(trimmedEmail);
      const rowErrors: string[] = [];

      if (!emailPattern.test(trimmedEmail)) {
        rowErrors.push(`additional_email_addresses.${index}.email_address: Invalid email address`);
      }
      if (normalizedPrimary && normalizedEmail === normalizedPrimary) {
        rowErrors.push(`additional_email_addresses.${index}.email_address: Additional email address cannot match primary email`);
      }
      if (seenEmails.has(normalizedEmail)) {
        rowErrors.push(`additional_email_addresses.${index}.email_address: Duplicate additional email address is not allowed`);
      }

      const canonicalType = parsedRow.data.canonical_type ?? null;
      const customType = parsedRow.data.custom_type?.trim() || null;
      if (!canonicalType && !customType) {
        rowErrors.push(`additional_email_addresses.${index}: Choose a canonical type or provide a custom type`);
      }
      if (canonicalType && customType) {
        rowErrors.push(`additional_email_addresses.${index}: An additional email row cannot have both canonical and custom types`);
      }

      const normalizedCustomType = customType ? normalizeCustomTypeLabel(customType) : null;
      if (normalizedCustomType && ContactModel.canonicalEmailTypes.includes(normalizedCustomType as ContactEmailCanonicalType)) {
        rowErrors.push(`additional_email_addresses.${index}.custom_type: Use the canonical type picker for "${normalizedCustomType}"`);
      }
      if (normalizedCustomType && seenCustomLabels.has(normalizedCustomType)) {
        rowErrors.push(`additional_email_addresses.${index}.custom_type: Duplicate custom email type labels are not allowed`);
      }

      if (rowErrors.length > 0) {
        errors.push(...rowErrors);
        continue;
      }

      seenEmails.add(normalizedEmail);
      if (normalizedCustomType) {
        seenCustomLabels.add(normalizedCustomType);
      }

      normalizedRows.push({
        contact_additional_email_address_id: parsedRow.data.contact_additional_email_address_id,
        email_address: trimmedEmail,
        normalized_email_address: normalizedEmail,
        canonical_type: canonicalType,
        custom_type: customType,
        normalized_custom_type: normalizedCustomType,
        display_order: index,
      });
    }

    if (errors.length > 0) {
      return { valid: false, errors };
    }

    return { valid: true, data: normalizedRows };
  }

  static validatePrimaryEmailTypeInput(
    canonicalType: ContactEmailCanonicalType | null | undefined,
    customTypeId: string | null | undefined,
    customTypeValue: string | null | undefined
  ): ValidationResult & { data?: PreparedPrimaryEmailTypeInput } {
    const trimmedCustomType = customTypeValue?.trim() || null;

    if (canonicalType && (customTypeId || trimmedCustomType)) {
      return {
        valid: false,
        errors: ['Choose either a canonical primary email type or a custom primary email type, but not both'],
      };
    }

    if (customTypeId && trimmedCustomType) {
      return {
        valid: false,
        errors: ['Provide either primary_email_custom_type_id or primary_email_custom_type, but not both'],
      };
    }

    const normalizedCustomType = trimmedCustomType ? normalizeCustomTypeLabel(trimmedCustomType) : null;
    if (normalizedCustomType && ContactModel.canonicalEmailTypes.includes(normalizedCustomType as ContactEmailCanonicalType)) {
      return {
        valid: false,
        errors: [`primary_email_custom_type: Use the canonical type picker for "${normalizedCustomType}"`],
      };
    }

    return {
      valid: true,
      data: {
        canonicalType: canonicalType ?? null,
        customTypeId: customTypeId ?? null,
        customType: trimmedCustomType,
        normalizedCustomType,
      },
    };
  }

  static async checkEmailExists(
    email: string,
    tenant: string,
    trx: Knex.Transaction,
    excludeContactId?: string
  ): Promise<boolean> {
    let query = tenantScopedTable(trx, 'contacts', tenant)
      .where('email', email);

    if (excludeContactId) {
      query = query.whereNot('contact_name_id', excludeContactId);
    }

    const existing = await query.first();
    return !!existing;
  }

  static async createContact(
    input: CreateContactInput,
    tenant: string,
    trx: Knex.Transaction,
    options: { allowMissingEmail?: boolean } = {}
  ): Promise<IContact> {
    // Only the ticket CSV import (a contact name and no email) passes allowMissingEmail. It skips the
    // email-required check and nothing else; a supplied email is still validated and checked for duplicates.
    const allowMissingEmail = options.allowMissingEmail === true;
    if (!input.full_name?.trim() && !input.email?.trim() && !allowMissingEmail) {
      throw new Error('VALIDATION_ERROR: Full name and email address are required');
    }
    if (!input.full_name?.trim()) {
      throw new Error('VALIDATION_ERROR: Full name is required');
    }
    if (!input.email?.trim() && !allowMissingEmail) {
      throw new Error('VALIDATION_ERROR: Email address is required');
    }

    const validation = this.validateCreateContactInput(input);
    if (!validation.valid) {
      throw new Error(`VALIDATION_ERROR: ${validation.errors?.join('; ')}`);
    }

    const validatedInput = validation.data as CreateContactInput & {
      phone_numbers: PreparedPhoneNumberInput[];
      additional_email_addresses: PreparedEmailAddressInput[];
      primary_email_custom_type?: string | null;
    };
    const normalizedEmail = input.email?.trim().toLowerCase() || null;
    if (normalizedEmail) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(normalizedEmail)) {
        throw new Error('VALIDATION_ERROR: Please enter a valid email address');
      }

      const emailOwner = await resolveContactEmailOwnership(tenant, normalizedEmail, trx);
      if (emailOwner) {
        throw new EmailOwnershipError(emailOwner);
      }
    }

    if (input.client_id) {
      const client = await tenantScopedTable(trx, 'clients', tenant)
        .where('client_id', input.client_id)
        .first();

      if (!client) {
        throw new Error('FOREIGN_KEY_ERROR: The selected client no longer exists');
      }
    }

    if (validatedInput.manager_contact_id) {
      await assertValidContactManager(trx, tenant, {
        clientId: input.client_id,
        managerContactId: validatedInput.manager_contact_id,
      });
    }

    const contactId = uuidv4();
    const now = new Date().toISOString();
    const primaryEmailCustomTypeId = await this.resolvePrimaryCustomEmailTypeId(validatedInput, tenant, trx, now);

    const insertData = {
      contact_kind: input.contact_kind ?? 'person',
      contact_name_id: contactId,
      tenant,
      full_name: input.full_name.trim(),
      email: normalizedEmail,
      primary_email_canonical_type: primaryEmailCustomTypeId
        ? null
        : (validatedInput.primary_email_canonical_type ?? 'work'),
      primary_email_custom_type_id: primaryEmailCustomTypeId,
      client_id: input.client_id || null,
      manager_contact_id: validatedInput.manager_contact_id ?? null,
      inbound_ticket_defaults_id: validatedInput.inbound_ticket_defaults_id ?? null,
      role: input.role?.trim() || null,
      notes: input.notes?.trim() || null,
      is_inactive: input.is_inactive || false,
      work_arrangement: validatedInput.work_arrangement ?? null,
      created_at: now,
      updated_at: now,
    };

    try {
      // The insert runs in a savepoint: a unique-constraint race aborts the
      // enclosing Postgres transaction, and the owner lookup below needs it usable.
      const hydratedContact = await withSavepoint(trx, async (sp) => {
        await tenantScopedTable(sp, 'contacts', tenant).insert(insertData);
        await this.replacePhoneNumbers(contactId, tenant, validatedInput.phone_numbers, sp, now);
        await this.replaceAdditionalEmailAddresses(contactId, tenant, validatedInput.additional_email_addresses, sp, now);

        const loaded = await this.getContactById(contactId, tenant, sp);
        if (!loaded) {
          throw new Error('SYSTEM_ERROR: Failed to load contact after creation');
        }
        return loaded;
      });

      return hydratedContact;
    } catch (err) {
      console.error('Error creating contact:', err);

      const emailConflict = await toEmailConflictError(err, tenant, [normalizedEmail ?? '', ...((validatedInput.additional_email_addresses ?? []) as unknown as PreparedEmailAddressInput[]).map((row) => row.normalized_email_address)], trx);
      if (emailConflict) {
        throw emailConflict;
      }

      if (err instanceof Error) {
        const message = err.message;
        if (
          message.includes('VALIDATION_ERROR:') ||
          message.includes('EMAIL_EXISTS:') ||
          message.includes('FOREIGN_KEY_ERROR:') ||
          message.includes('SYSTEM_ERROR:')
        ) {
          throw err;
        }

        if (message.includes('duplicate key') && message.includes('contacts_email_tenant_unique')) {
          throw new Error('EMAIL_EXISTS: A contact with this email address already exists in the system');
        }
        if (message.includes('A contact email already exists as an additional email address in this tenant')) {
          throw new Error('EMAIL_EXISTS: A contact with this email address already exists in the system');
        }
        if (message.includes('An additional email address already exists as a contact primary email in this tenant')) {
          throw new Error('EMAIL_EXISTS: A contact email address already exists in this tenant');
        }

        if (message.includes('violates not-null constraint')) {
          const field = message.match(/column "([^"]+)"/)?.[1] || 'field';
          throw new Error(`VALIDATION_ERROR: The ${field} is required`);
        }

        if (message.includes('violates foreign key constraint') && message.includes('client_id')) {
          throw new Error('FOREIGN_KEY_ERROR: The selected client is no longer valid');
        }
      }

      throw new Error('SYSTEM_ERROR: An unexpected error occurred while creating the contact');
    }
  }

  static async updateContact(
    contactId: string,
    input: UpdateContactInput,
    tenant: string,
    trx: Knex.Transaction,
    origin: ContactUpdateOrigin = {}
  ): Promise<IContact> {
    const validation = this.validateUpdateContactInput(input);
    if (!validation.valid) {
      throw new Error(`VALIDATION_ERROR: ${validation.errors?.join('; ')}`);
    }

    const updateData = validation.data as Omit<
      UpdateContactInput,
      'phone_numbers' | 'additional_email_addresses' | 'primary_email_custom_type'
    > & {
      phone_numbers?: PreparedPhoneNumberInput[];
      additional_email_addresses?: PreparedEmailAddressInput[];
      primary_email_custom_type?: string | null;
    };
    const existingContact = await tenantScopedTable(trx, 'contacts', tenant)
      .where('contact_name_id', contactId)
      // Serialize address edits with invitation issuance and completion.
      .forUpdate()
      .first<ContactRecord>();

    if (!existingContact) {
      throw new Error('NOT_FOUND: Contact not found');
    }

    let promotedEmailRow: PreparedEmailAddressInput | null = null;
    // Set only for a bare promotion, where the caller sent no rows at all and the contact's
    // stored rows therefore have to be carried over instead of being wiped.
    let promotionBaseRows: PreparedEmailAddressInput[] | null = null;
    let primaryEmailChanged = false;

    if (updateData.email?.trim()) {
      const normalizedEmail = updateData.email.trim().toLowerCase();
      if (normalizedEmail !== existingContact.email?.toLowerCase()) {
        primaryEmailChanged = true;
        const incomingRowsOmitted = updateData.additional_email_addresses === undefined;
        const incomingAdditionalRows = updateData.additional_email_addresses ?? [];
        const normalizedExistingPrimaryEmail = normalizeEmailAddress(existingContact.email || '');
        const hasDemotedPrimaryRow = incomingAdditionalRows.some((row) => {
          const normalizedRowEmail = row.normalized_email_address ?? normalizeEmailAddress(row.email_address || '');
          return normalizedRowEmail === normalizedExistingPrimaryEmail;
        });
        const hasIncomingPrimaryType =
          updateData.primary_email_canonical_type !== undefined ||
          updateData.primary_email_custom_type !== undefined ||
          updateData.primary_email_custom_type_id !== undefined;

        // The arms below promote an address the contact already has (or one the caller re-sends)
        // and keep the old primary as an additional row. When none applies the new address
        // replaces the primary one: overwriting a wrong address is a correction, not a swap, so
        // the old address is dropped and the primary label only changes when the caller sent one.
        const matchingAdditional = incomingAdditionalRows.find((row) => {
          const normalizedRowEmail = row.normalized_email_address ?? normalizeEmailAddress(row.email_address || '');
          return normalizedRowEmail === normalizedEmail;
        });
        if (matchingAdditional) {
          promotedEmailRow = matchingAdditional;
        } else {
          const existingAdditionalRows = await this.getAdditionalEmailAddressesForContact(contactId, tenant, trx);
          const existingPromotedRow = existingAdditionalRows.find((row) => row.normalized_email_address === normalizedEmail);

          if (existingPromotedRow && (incomingRowsOmitted || hasDemotedPrimaryRow)) {
            // One of this contact's own stored addresses becomes the default. A caller that sent
            // no rows at all (`{ email: <own additional address> }`) means exactly that, so the
            // contact's other stored rows are carried over. When rows *are* sent they are the
            // caller's full intent: without the old primary among them this is a replace, and
            // the old address must not be re-added behind the caller's back.
            promotedEmailRow = toPreparedEmailAddressInput(existingPromotedRow);
            if (incomingRowsOmitted) {
              promotionBaseRows = existingAdditionalRows.map(toPreparedEmailAddressInput);
            }
          } else if (hasDemotedPrimaryRow && hasIncomingPrimaryType) {
            const customType = updateData.primary_email_custom_type?.trim() || null;
            promotedEmailRow = {
              email_address: updateData.email.trim(),
              normalized_email_address: normalizedEmail,
              canonical_type: updateData.primary_email_canonical_type ?? null,
              custom_type: customType,
              normalized_custom_type: customType ? normalizeCustomTypeLabel(customType) : null,
              custom_email_type_id: updateData.primary_email_custom_type_id ?? null,
              display_order: 0,
            };
          }
        }
      }
      const emailOwner = await resolveContactEmailOwnership(tenant, normalizedEmail, trx);
      if (emailOwner && emailOwner.contactNameId !== contactId) {
        throw new EmailOwnershipError(
          emailOwner,
          `EMAIL_EXISTS: A contact with email ${normalizedEmail} already exists`
        );
      }
      updateData.email = normalizedEmail;
      if (promotedEmailRow) {
        updateData.primary_email_canonical_type = promotedEmailRow.canonical_type ?? null;
        updateData.primary_email_custom_type = promotedEmailRow.custom_type ?? null;
        updateData.primary_email_custom_type_id = promotedEmailRow.custom_email_type_id ?? null;

        const remainingRows = (promotionBaseRows ?? updateData.additional_email_addresses ?? [])
          .filter((row) => {
            const normalizedRowEmail = row.normalized_email_address ?? normalizeEmailAddress(row.email_address || '');
            return normalizedRowEmail !== normalizedEmail;
          })
          .map((row, index) => ({ ...row, display_order: index }));

        const hasDemotedPrimaryRow = remainingRows.some((row) => {
          const normalizedRowEmail = row.normalized_email_address ?? normalizeEmailAddress(row.email_address || '');
          return normalizedRowEmail === normalizeEmailAddress(existingContact.email || '');
        });

        if (!hasDemotedPrimaryRow) {
          const demotedPrimaryRow: PreparedEmailAddressInput = {
            email_address: existingContact.email ?? '',
            normalized_email_address: normalizeEmailAddress(existingContact.email || ''),
            canonical_type: existingContact.primary_email_canonical_type ?? null,
            custom_type: null,
            normalized_custom_type: null,
            custom_email_type_id: existingContact.primary_email_custom_type_id ?? null,
            display_order: remainingRows.length,
          };
          updateData.additional_email_addresses = [...remainingRows, demotedPrimaryRow];
        } else {
          updateData.additional_email_addresses = remainingRows;
        }
      }
    } else if (updateData.email === null) {
      throw new Error('VALIDATION_ERROR: Primary email cannot be removed');
    }

    if (updateData.client_id) {
      const client = await tenantScopedTable(trx, 'clients', tenant)
        .where('client_id', updateData.client_id)
        .first();

      if (!client) {
        throw new Error('FOREIGN_KEY_ERROR: The selected client is no longer valid');
      }
    }

    // Reports-to integrity. The manager FK is NO ACTION (a composite SET NULL would
    // null `tenant` too), so every transition that could orphan or cross-link the
    // hierarchy is handled here rather than by the database.
    const clientChanged = Boolean(updateData.client_id) && updateData.client_id !== existingContact.client_id;
    const effectiveClientId = updateData.client_id || existingContact.client_id;
    const managerInput = (updateData as { manager_contact_id?: string | null }).manager_contact_id;
    if (managerInput) {
      await assertValidContactManager(trx, tenant, {
        contactId,
        clientId: effectiveClientId,
        managerContactId: managerInput,
      });
    } else if (clientChanged && managerInput === undefined) {
      // Moving to another client drops the old manager: a manager never crosses clients.
      (updateData as { manager_contact_id?: string | null }).manager_contact_id = null;
    }
    const removedGroups = updateData.client_id === undefined
      ? []
      : await clearContactGroupForClientChange(trx, tenant, {
          ...origin,
          contactId,
          previousClientId: existingContact.client_id ?? null,
          nextClientId: updateData.client_id || null,
        });
    let removedLocationCount = 0;
    if (clientChanged) {
      // ...and detaches everyone who reported to this contact in the old client.
      await tenantScopedTable(trx, 'contacts', tenant)
        .where('manager_contact_id', contactId)
        .update({ manager_contact_id: null });

      // A location link only ever points at the contact's own client's locations, so moving the
      // contact removes them all. The count rides back on the returned contact so the caller can
      // report what the move cost (the UI confirms with it before the save).
      removedLocationCount = await tenantScopedTable(trx, 'contact_locations', tenant)
        .where('contact_name_id', contactId)
        .delete();

      // A copy of one client's invoices must not follow the contact to another client.
      await removeInvoiceCopyRecipientsForContact(trx, tenant, contactId);
    }

    const now = new Date().toISOString();
    const primaryEmailCustomTypeId = await this.resolvePrimaryCustomEmailTypeId(updateData, tenant, trx, now);
    if (
      updateData.primary_email_canonical_type !== undefined ||
      updateData.primary_email_custom_type !== undefined ||
      updateData.primary_email_custom_type_id !== undefined
    ) {
      updateData.primary_email_canonical_type = primaryEmailCustomTypeId
        ? null
        : (updateData.primary_email_canonical_type ?? null);
      updateData.primary_email_custom_type_id = primaryEmailCustomTypeId;
    }
    const shouldClearAdditionalEmailAddressesBeforePrimarySwap =
      primaryEmailChanged &&
      updateData.additional_email_addresses !== undefined;

    const dbData: Record<string, unknown> = {
      updated_at: now,
    };

    for (const [key, value] of Object.entries(updateData)) {
      if (
        key === 'phone_numbers' ||
        key === 'additional_email_addresses' ||
        key === 'primary_email_custom_type' ||
        value === undefined
      ) continue;
      if (typeof value === 'string') {
        dbData[key] = value.trim() === '' ? null : value.trim();
      } else {
        dbData[key] = value;
      }
    }

    const previousAdditionalEmails = updateData.additional_email_addresses !== undefined
      ? await tenantScopedTable(trx, 'contact_additional_email_addresses', tenant)
        .where({ contact_name_id: contactId })
        .pluck<string[]>('email_address')
      : [];

    // Rewriting the additional addresses replaces every row, so the ones invoice copies point at
    // are read before and matched up again after.
    const addressesUsedByInvoiceCopies = updateData.additional_email_addresses !== undefined
      ? await captureAddressesUsedByInvoiceCopies(trx, tenant, contactId)
      : null;

    if (shouldClearAdditionalEmailAddressesBeforePrimarySwap) {
      // Whenever the primary email changes (promotion or replacement) and the rows are being
      // rewritten anyway, clear the stored additional rows before updating contacts.email so
      // immediate uniqueness triggers never see both the old and new primary addresses in
      // conflicting locations at once.
      await tenantScopedTable(trx, 'contact_additional_email_addresses', tenant)
        .where('contact_name_id', contactId)
        .delete();
    }

    try {
      // Savepoint so a unique-constraint race leaves the transaction usable for the owner lookup.
      await withSavepoint(trx, async (sp) => {
        await tenantScopedTable(sp, 'contacts', tenant)
          .where('contact_name_id', contactId)
          .update(dbData);

        if (updateData.phone_numbers !== undefined) {
          await this.replacePhoneNumbers(contactId, tenant, updateData.phone_numbers, sp, now);
        }
        if (updateData.additional_email_addresses !== undefined) {
          const savedAddresses = await this.replaceAdditionalEmailAddresses(contactId, tenant, updateData.additional_email_addresses, sp, now);
          if (addressesUsedByInvoiceCopies) {
            await reconcileInvoiceCopyRecipientsForContactEmails(sp, tenant, contactId, {
              previousRows: addressesUsedByInvoiceCopies,
              nextRows: savedAddresses,
              nextPrimaryEmail: updateData.email ?? existingContact.email,
            });
          }
        }
      });
    } catch (err) {
      const emailConflict = await toEmailConflictError(
        err,
        tenant,
        [
          updateData.email ?? '',
          ...(updateData.additional_email_addresses ?? []).map((row) => row.normalized_email_address),
        ],
        trx,
        contactId
      );
      if (emailConflict) {
        throw emailConflict;
      }
      throw err;
    }

    const hydratedContact = await this.getContactById(contactId, tenant, trx);
    if (!hydratedContact) {
      throw new Error('SYSTEM_ERROR: Failed to load contact after update');
    }

    const remainingEmails = new Set(
      [hydratedContact.email, ...(hydratedContact.additional_email_addresses ?? []).map(({ email_address }) => email_address)]
        .map((email) => normalizeEmailAddress(email ?? ''))
    );
    const removedEmails = new Set(
      [existingContact.email, ...previousAdditionalEmails]
        .map((email) => normalizeEmailAddress(email ?? ''))
        .filter((email) => email && !remainingEmails.has(email))
    );

    if (removedEmails.size > 0) {
      const pendingInvitations = () => tenantScopedTable(trx, 'portal_invitations', tenant)
        .where({ contact_id: contactId, used_at: null })
        .where('expires_at', '>', trx.raw('statement_timestamp()'));
      const pending: Array<{ invitation_id: string; email: string | null }> = await pendingInvitations()
        .select('invitation_id', 'email');
      const revokedIds = pending
        .filter(({ email }) => removedEmails.has(normalizeEmailAddress(email ?? '')))
        .map(({ invitation_id }) => invitation_id);
      if (revokedIds.length > 0) {
        await pendingInvitations().whereIn('invitation_id', revokedIds).update({
          used_at: trx.raw('statement_timestamp()'),
          metadata: trx.raw("coalesce(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({
            revoked: true,
            revoked_at: new Date().toISOString(),
            revoked_reason: 'email_changed',
          })]),
        });
      }
    }

    return { ...hydratedContact, removedLocationCount, removedGroups } as IContact;
  }

  static async replacePhoneNumbers(
    contactId: string,
    tenant: string,
    phoneNumbers: PreparedPhoneNumberInput[] | ContactPhoneNumberInput[] | undefined,
    trx: Knex.Transaction,
    now: string = new Date().toISOString()
  ): Promise<IContactPhoneNumber[]> {
    const validation = this.validatePhoneNumbers(Array.isArray(phoneNumbers) ? phoneNumbers as ContactPhoneNumberInput[] : phoneNumbers);
    if (!validation.valid) {
      throw new Error(`VALIDATION_ERROR: ${validation.errors?.join('; ')}`);
    }

    const preparedRows = (validation.data ?? []) as PreparedPhoneNumberInput[];

    await tenantScopedTable(trx, 'contact_phone_numbers', tenant)
      .where('contact_name_id', contactId)
      .delete();

    if (preparedRows.length === 0) {
      return [];
    }

    const customTypeMap = await this.ensureCustomPhoneTypeDefinitions(preparedRows, tenant, trx, now);

    await tenantScopedTable(trx, 'contact_phone_numbers', tenant).insert(
      preparedRows.map((row) => ({
        tenant,
        contact_phone_number_id: row.contact_phone_number_id || uuidv4(),
        contact_name_id: contactId,
        phone_number: row.phone_number,
        extension: row.extension,
        canonical_type: row.canonical_type,
        custom_phone_type_id: row.normalized_custom_type ? customTypeMap.get(row.normalized_custom_type)?.contact_phone_type_id ?? null : null,
        is_default: row.is_default,
        display_order: row.display_order,
        created_at: now,
        updated_at: now,
      }))
    );

    return this.getPhoneNumbersForContact(contactId, tenant, trx);
  }

  static async replaceAdditionalEmailAddresses(
    contactId: string,
    tenant: string,
    additionalEmailAddresses: PreparedEmailAddressInput[] | ContactEmailAddressInput[] | undefined,
    trx: Knex.Transaction,
    now: string = new Date().toISOString()
  ): Promise<IContactEmailAddress[]> {
    const preparedRows = this.isPreparedEmailAddressInputArray(additionalEmailAddresses)
      ? additionalEmailAddresses
      : (() => {
        const validation = this.validateEmailAddressPayload(
          Array.isArray(additionalEmailAddresses)
            ? additionalEmailAddresses as ContactEmailAddressInput[]
            : additionalEmailAddresses,
          { allowUndefined: true }
        );
        if (!validation.valid) {
          throw new Error(`VALIDATION_ERROR: ${validation.errors?.join('; ')}`);
        }

        return (validation.data ?? []) as PreparedEmailAddressInput[];
      })();

    await tenantScopedTable(trx, 'contact_additional_email_addresses', tenant)
      .where('contact_name_id', contactId)
      .delete();

    if (preparedRows.length === 0) {
      return [];
    }

    const customTypeMap = await this.ensureCustomEmailTypeDefinitions(preparedRows, tenant, trx, now);

    await tenantScopedTable(trx, 'contact_additional_email_addresses', tenant).insert(
      preparedRows.map((row) => ({
        tenant,
        contact_additional_email_address_id: row.contact_additional_email_address_id || uuidv4(),
        contact_name_id: contactId,
        email_address: row.email_address,
        canonical_type: row.canonical_type,
        custom_email_type_id: row.normalized_custom_type ? customTypeMap.get(row.normalized_custom_type)?.contact_email_type_id ?? null : row.custom_email_type_id ?? null,
        display_order: row.display_order,
        created_at: now,
        updated_at: now,
      }))
    );

    return this.getAdditionalEmailAddressesForContact(contactId, tenant, trx);
  }

  static async getAdditionalEmailAddressesForContact(
    contactId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<IContactEmailAddress[]> {
    const emailMap = await this.getAdditionalEmailAddressesForContacts([contactId], tenant, trx);
    return emailMap.get(contactId) ?? [];
  }

  static async getAdditionalEmailAddressesForContacts(
    contactIds: string[],
    tenant: string,
    trx: Knex.Transaction
  ): Promise<Map<string, IContactEmailAddress[]>> {
    const emailMap = new Map<string, IContactEmailAddress[]>();
    if (contactIds.length === 0) {
      return emailMap;
    }

    const query = tenantScopedTable(trx, 'contact_additional_email_addresses as cea', tenant);
    tenantJoin(
      trx,
      tenant,
      query,
      'contact_email_type_definitions as cecd',
      'cea.custom_email_type_id',
      'cecd.contact_email_type_id',
      { type: 'left' }
    );

    const rows = await query
      .select(
        'cea.contact_additional_email_address_id',
        'cea.contact_name_id',
        'cea.email_address',
        'cea.normalized_email_address',
        'cea.canonical_type',
        'cea.custom_email_type_id',
        'cea.display_order',
        'cea.created_at',
        'cea.updated_at',
        'cecd.label as custom_type'
      )
      .whereIn('cea.contact_name_id', contactIds)
      .orderBy([{ column: 'cea.contact_name_id', order: 'asc' }, { column: 'cea.display_order', order: 'asc' }]);

    for (const row of rows) {
      const address: IContactEmailAddress = {
        contact_additional_email_address_id: row.contact_additional_email_address_id,
        email_address: row.email_address,
        normalized_email_address: row.normalized_email_address,
        canonical_type: row.canonical_type,
        custom_email_type_id: row.custom_email_type_id,
        custom_type: row.custom_type,
        display_order: row.display_order,
        created_at: row.created_at,
        updated_at: row.updated_at,
      };

      const existingRows = emailMap.get(row.contact_name_id) ?? [];
      existingRows.push(address);
      emailMap.set(row.contact_name_id, existingRows);
    }

    return emailMap;
  }

  static async getPhoneNumbersForContact(
    contactId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<IContactPhoneNumber[]> {
    const phoneMap = await this.getPhoneNumbersForContacts([contactId], tenant, trx);
    return phoneMap.get(contactId) ?? [];
  }

  static async getPhoneNumbersForContacts(
    contactIds: string[],
    tenant: string,
    trx: Knex.Transaction
  ): Promise<Map<string, IContactPhoneNumber[]>> {
    const phoneMap = new Map<string, IContactPhoneNumber[]>();
    if (contactIds.length === 0) {
      return phoneMap;
    }

    const query = tenantScopedTable(trx, 'contact_phone_numbers as cpn', tenant);
    tenantJoin(
      trx,
      tenant,
      query,
      'contact_phone_type_definitions as cptd',
      'cpn.custom_phone_type_id',
      'cptd.contact_phone_type_id',
      { type: 'left' }
    );

    const rows = await query
      .select(
        'cpn.contact_phone_number_id',
        'cpn.contact_name_id',
        'cpn.phone_number',
        'cpn.extension',
        'cpn.normalized_phone_number',
        'cpn.canonical_type',
        'cpn.custom_phone_type_id',
        'cpn.is_default',
        'cpn.display_order',
        'cpn.created_at',
        'cpn.updated_at',
        'cptd.label as custom_type'
      )
      .whereIn('cpn.contact_name_id', contactIds)
      .orderBy([{ column: 'cpn.contact_name_id', order: 'asc' }, { column: 'cpn.display_order', order: 'asc' }]);

    for (const row of rows) {
      const phoneNumber: IContactPhoneNumber = {
        contact_phone_number_id: row.contact_phone_number_id,
        phone_number: row.phone_number,
        extension: row.extension ?? null,
        normalized_phone_number: row.normalized_phone_number,
        canonical_type: row.canonical_type,
        custom_phone_type_id: row.custom_phone_type_id,
        custom_type: row.custom_type,
        is_default: row.is_default,
        display_order: row.display_order,
        created_at: row.created_at,
        updated_at: row.updated_at,
      };

      const existingRows = phoneMap.get(row.contact_name_id) ?? [];
      existingRows.push(phoneNumber);
      phoneMap.set(row.contact_name_id, existingRows);
    }

    return phoneMap;
  }

  static async hydrateContactsWithPhoneNumbers<T extends ContactRecord>(
    contacts: T[],
    tenant: string,
    trx: Knex.Transaction
  ): Promise<Array<T & Pick<IContact, 'phone_numbers' | 'default_phone_number' | 'default_phone_type' | 'additional_email_addresses' | 'primary_email_type'>>> {
    const phoneMap = await this.getPhoneNumbersForContacts(
      contacts.map((contact) => contact.contact_name_id),
      tenant,
      trx
    );
    const emailMap = await this.getAdditionalEmailAddressesForContacts(
      contacts.map((contact) => contact.contact_name_id),
      tenant,
      trx
    );

    const primaryTypeMap = await this.getPrimaryEmailTypeForContacts(contacts, tenant, trx);

    return contacts.map((contact) => {
      const phoneNumbers = phoneMap.get(contact.contact_name_id) ?? [];
      const defaultPhone = phoneNumbers.find((phoneNumber) => phoneNumber.is_default) ?? null;
      const additionalEmails = emailMap.get(contact.contact_name_id) ?? [];
      const primaryEmailType = derivePrimaryEmailType(
        contact.primary_email_canonical_type ?? null,
        contact.primary_email_custom_type_id ?? null,
        primaryTypeMap
      );

      return {
        ...contact,
        phone_numbers: phoneNumbers,
        default_phone_number: defaultPhone?.phone_number ?? null,
        default_phone_type: deriveDefaultPhoneType(defaultPhone ?? undefined),
        additional_email_addresses: additionalEmails,
        primary_email_type: primaryEmailType,
      };
    });
  }

  static async getPrimaryEmailTypeForContacts(
    contacts: ContactRecord[],
    tenant: string,
    trx: Knex.Transaction
  ): Promise<Map<string, string>> {
    const customTypeIds = Array.from(new Set(
      contacts
        .map((contact) => contact.primary_email_custom_type_id)
        .filter((id): id is string => !!id)
    ));

    if (customTypeIds.length === 0) {
      return new Map();
    }

    const rows: ContactEmailTypeLabelRow[] = await tenantScopedTable(trx, 'contact_email_type_definitions', tenant)
      .whereIn('contact_email_type_id', customTypeIds)
      .select('contact_email_type_id', 'label');

    return new Map(rows.map((row) => [row.contact_email_type_id, row.label]));
  }

  static async getContactById(
    contactId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<IContact | null> {
    const contact = await tenantScopedTable(trx, 'contacts', tenant)
      .where('contact_name_id', contactId)
      .first<ContactRecord>();

    if (!contact) {
      return null;
    }

    const [hydrated] = await this.hydrateContactsWithPhoneNumbers([contact], tenant, trx);
    return hydrated as IContact;
  }

  static async getContactsByClient(
    clientId: string,
    tenant: string,
    trx: Knex.Transaction,
    options: { includeInactive?: boolean } = {}
  ): Promise<IContact[]> {
    let query = tenantScopedTable(trx, 'contacts', tenant)
      .where('client_id', clientId);

    if (!options.includeInactive) {
      query = query.where(function activeOnly() {
        this.where('is_inactive', false).orWhereNull('is_inactive');
      });
    }

    const contacts = await query.orderBy('full_name', 'asc');
    return this.hydrateContactsWithPhoneNumbers(contacts as ContactRecord[], tenant, trx) as Promise<IContact[]>;
  }

  static async getContactByEmail(
    email: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<IContact | null> {
    const normalizedEmail = normalizeEmailAddress(email);

    const contact = await tenantScopedTable(trx, 'contacts', tenant)
      .where('email', normalizedEmail)
      .first<ContactRecord>();

    if (contact) {
      const [hydrated] = await this.hydrateContactsWithPhoneNumbers([contact], tenant, trx);
      return hydrated as IContact;
    }

    const additionalEmailMatch = await tenantScopedTable(trx, 'contact_additional_email_addresses', tenant)
      .select('contact_name_id')
      .where({
        normalized_email_address: normalizedEmail,
      })
      .first<{ contact_name_id: string }>();

    if (!additionalEmailMatch?.contact_name_id) {
      return null;
    }

    return this.getContactById(additionalEmailMatch.contact_name_id, tenant, trx);
  }

  static async contactExists(
    contactId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<boolean> {
    const result = await tenantScopedTable(trx, 'contacts', tenant)
      .where('contact_name_id', contactId)
      .count('* as count')
      .first();

    return parseInt(String(result?.count || 0), 10) > 0;
  }

  static async upsertContact(
    input: CreateContactInput,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<IContact> {
    if (input.email) {
      const existing = await this.getContactByEmail(input.email, tenant, trx);
      if (existing) {
        return this.updateContact(existing.contact_name_id, input, tenant, trx);
      }
    }

    return this.createContact(input, tenant, trx);
  }

  static async searchContacts(
    searchTerm: string,
    tenant: string,
    trx: Knex.Transaction,
    options: { limit?: number; includeInactive?: boolean } = {}
  ): Promise<IContact[]> {
    const normalizedSearchDigits = normalizePhoneForSearch(searchTerm);
    const phoneSearchQuery = tenantScopedTable(trx, 'contact_phone_numbers as cpn', tenant)
      .select(trx.raw('1'))
      .whereRaw('cpn.contact_name_id = c.contact_name_id')
      .andWhere(function matchPhone() {
        this.where('cpn.phone_number', 'ilike', `%${searchTerm}%`);

        if (normalizedSearchDigits) {
          this.orWhere('cpn.normalized_phone_number', 'like', `%${normalizedSearchDigits}%`);
        }
      });

    let query = tenantScopedTable(trx, 'contacts as c', tenant)
      .where(function searchByTerm() {
        this.where('c.full_name', 'ilike', `%${searchTerm}%`)
          .orWhere('c.email', 'ilike', `%${searchTerm}%`)
          .orWhereExists(phoneSearchQuery);
      });

    if (!options.includeInactive) {
      query = query.where(function activeOnly() {
        this.where('c.is_inactive', false).orWhereNull('c.is_inactive');
      });
    }

    if (options.limit) {
      query = query.limit(options.limit);
    }

    const contacts = await query.orderBy('c.full_name', 'asc').select('c.*');
    return this.hydrateContactsWithPhoneNumbers(contacts as ContactRecord[], tenant, trx) as Promise<IContact[]>;
  }

  /**
   * Get usage count for a custom email label across all contacts in the tenant.
   */
  static async getCustomEmailTypeUsageCount(
    customTypeLabel: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<{ label: string; usageCount: number }> {
    const normalized = customTypeLabel.trim().replace(/\s+/g, ' ').toLowerCase();

    const definition = await tenantScopedTable(trx, 'contact_email_type_definitions', tenant)
      .where('normalized_label', normalized)
      .first<{ contact_email_type_id: string }>();

    if (!definition) {
      return { label: customTypeLabel, usageCount: 0 };
    }

    const additionalRows = await tenantScopedTable(trx, 'contact_additional_email_addresses', tenant)
      .where({
        custom_email_type_id: definition.contact_email_type_id,
      })
      .count<{ count: string }>('* as count')
      .first();

    const primaryRows = await tenantScopedTable(trx, 'contacts', tenant)
      .where('primary_email_custom_type_id', definition.contact_email_type_id)
      .count<{ count: string }>('* as count')
      .first();

    const additionalCount = Number(additionalRows?.count ?? 0);
    const primaryCount = Number(primaryRows?.count ?? 0);

    return { label: customTypeLabel, usageCount: additionalCount + primaryCount };
  }

  /**
   * Find custom email type IDs used by this contact that are not used by any other contact.
   */
  static async findLastUsageEmailTypes(
    contactId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<Array<{ contact_email_type_id: string; label: string }>> {
    const contact = await tenantScopedTable(trx, 'contacts', tenant)
      .where('contact_name_id', contactId)
      .first<ContactRecord>();

    if (!contact) {
      return [];
    }

    const contactTypeIds = new Set<string>();
    if (contact.primary_email_custom_type_id) {
      contactTypeIds.add(contact.primary_email_custom_type_id);
    }

    const additionalTypeIds = await tenantScopedTable(trx, 'contact_additional_email_addresses', tenant)
      .where('contact_name_id', contactId)
      .whereNotNull('custom_email_type_id')
      .distinct('custom_email_type_id')
      .pluck('custom_email_type_id');
    for (const typeId of additionalTypeIds) {
      contactTypeIds.add(typeId);
    }

    if (contactTypeIds.size === 0) return [];

    const typeIds = Array.from(contactTypeIds);

    const additionalCounts = await tenantScopedTable(trx, 'contact_additional_email_addresses', tenant)
      .whereIn('custom_email_type_id', typeIds)
      .groupBy('custom_email_type_id')
      .select('custom_email_type_id')
      .count<Array<{ custom_email_type_id: string; count: string }>>('* as count');

    const countByType = new Map<string, number>(
      additionalCounts.map((row) => [row.custom_email_type_id, Number(row.count)]),
    );

    const primaryCounts = await tenantScopedTable(trx, 'contacts', tenant)
      .whereNotNull('primary_email_custom_type_id')
      .whereIn('primary_email_custom_type_id', typeIds)
      .groupBy('primary_email_custom_type_id')
      .select('primary_email_custom_type_id')
      .count<Array<{ primary_email_custom_type_id: string; count: string }>>('* as count');
    for (const row of primaryCounts) {
      const prevCount = countByType.get(row.primary_email_custom_type_id) ?? 0;
      countByType.set(row.primary_email_custom_type_id, prevCount + Number(row.count));
    }

    const singleUseTypeIds = Array.from(countByType.entries())
      .filter((entry) => entry[1] === 1)
      .map((entry) => entry[0]);

    if (singleUseTypeIds.length === 0) return [];

    return tenantScopedTable(trx, 'contact_email_type_definitions', tenant)
      .whereIn('contact_email_type_id', singleUseTypeIds)
      .select('contact_email_type_id', 'label');
  }

  /**
   * Find orphaned custom email type definitions not referenced by any contact.
   */
  static async findOrphanedEmailTypeDefinitions(
    tenant: string,
    trx: Knex.Transaction
  ): Promise<Array<{ contact_email_type_id: string; label: string }>> {
    const usedInContacts = await tenantScopedTable(trx, 'contacts', tenant)
      .whereNotNull('primary_email_custom_type_id')
      .distinct('primary_email_custom_type_id')
      .pluck('primary_email_custom_type_id');

    const usedInAdditional = await tenantScopedTable(trx, 'contact_additional_email_addresses', tenant)
      .whereNotNull('custom_email_type_id')
      .distinct('custom_email_type_id')
      .pluck('custom_email_type_id');

    const usedTypeIds = Array.from(new Set([...usedInContacts, ...usedInAdditional]));

    const query = tenantScopedTable(trx, 'contact_email_type_definitions', tenant)
      .select('contact_email_type_id', 'label');

    if (usedTypeIds.length > 0) {
      query.whereNotIn('contact_email_type_id', usedTypeIds);
    }

    return query;
  }

  /**
   * Delete specific custom email type definitions by ID.
   */
  static async deleteEmailTypeDefinitions(
    typeIds: string[],
    tenant: string,
    trx: Knex.Transaction
  ): Promise<number> {
    if (typeIds.length === 0) return 0;
    return tenantScopedTable(trx, 'contact_email_type_definitions', tenant)
      .whereIn('contact_email_type_id', typeIds)
      .delete();
  }

  /**
   * Get usage count for a custom phone type label across all contacts in the tenant.
   */
  static async getCustomPhoneTypeUsageCount(
    customTypeLabel: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<{ label: string; usageCount: number }> {
    const normalized = customTypeLabel.trim().replace(/\s+/g, ' ').toLowerCase();

    const query = tenantScopedTable(trx, 'contact_phone_numbers as cpn', tenant);
    tenantJoin(
      trx,
      tenant,
      query,
      'contact_phone_type_definitions as cptd',
      'cpn.custom_phone_type_id',
      'cptd.contact_phone_type_id'
    );

    const result = await query
      .where('cptd.normalized_label', normalized)
      .count<{ count: string }>('* as count')
      .first();

    return { label: customTypeLabel, usageCount: Number(result?.count ?? 0) };
  }

  /**
   * Find custom phone types used by a contact that are not used by any other contact.
   * These types would become orphaned if the contact is deleted.
   */
  static async findLastUsagePhoneTypes(
    contactId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<Array<{ contact_phone_type_id: string; label: string }>> {
    // Get custom type IDs used by this contact
    const contactTypeIds = await tenantScopedTable(trx, 'contact_phone_numbers', tenant)
      .where('contact_name_id', contactId)
      .whereNotNull('custom_phone_type_id')
      .distinct('custom_phone_type_id')
      .pluck('custom_phone_type_id');

    if (contactTypeIds.length === 0) return [];

    // Find which of those are used ONLY by this contact
    const usageCounts = await tenantScopedTable(trx, 'contact_phone_numbers', tenant)
      .whereIn('custom_phone_type_id', contactTypeIds)
      .groupBy('custom_phone_type_id')
      .select('custom_phone_type_id')
      .count<Array<{ custom_phone_type_id: string; count: string }>>('* as count');

    const singleUseIds = usageCounts
      .filter(row => Number(row.count) === 1)
      .map(row => row.custom_phone_type_id);

    if (singleUseIds.length === 0) return [];

    return tenantScopedTable(trx, 'contact_phone_type_definitions', tenant)
      .whereIn('contact_phone_type_id', singleUseIds)
      .select('contact_phone_type_id', 'label');
  }

  /**
   * Find orphaned custom phone type definitions that are no longer referenced
   * by any contact_phone_numbers row in the tenant.
   */
  static async findOrphanedPhoneTypeDefinitions(
    tenant: string,
    trx: Knex.Transaction
  ): Promise<Array<{ contact_phone_type_id: string; label: string }>> {
    const query = tenantScopedTable(trx, 'contact_phone_type_definitions as cptd', tenant);
    tenantJoin(
      trx,
      tenant,
      query,
      'contact_phone_numbers as cpn',
      'cptd.contact_phone_type_id',
      'cpn.custom_phone_type_id',
      { type: 'left' }
    );

    return query
      .whereNull('cpn.contact_phone_number_id')
      .select('cptd.contact_phone_type_id', 'cptd.label');
  }

  /**
   * Delete specific custom phone type definitions by ID.
   */
  static async deletePhoneTypeDefinitions(
    typeIds: string[],
    tenant: string,
    trx: Knex.Transaction
  ): Promise<number> {
    if (typeIds.length === 0) return 0;
    return tenantScopedTable(trx, 'contact_phone_type_definitions', tenant)
      .whereIn('contact_phone_type_id', typeIds)
      .delete();
  }

  private static isPreparedEmailAddressInputArray(
    rows: PreparedEmailAddressInput[] | ContactEmailAddressInput[] | undefined
  ): rows is PreparedEmailAddressInput[] {
    return Array.isArray(rows) && rows.every((row) => 'normalized_email_address' in row);
  }

  private static async resolvePrimaryCustomEmailTypeId(
    input: Pick<CreateContactInput, 'primary_email_custom_type' | 'primary_email_custom_type_id'>,
    tenant: string,
    trx: Knex.Transaction,
    now: string
  ): Promise<string | null> {
    if (input.primary_email_custom_type_id) {
      return input.primary_email_custom_type_id;
    }

    const customType = input.primary_email_custom_type?.trim();
    if (!customType) {
      return null;
    }

    const normalizedCustomType = normalizeCustomTypeLabel(customType);
    const customTypeMap = await this.ensureCustomEmailTypeDefinitions(
      [{
        email_address: '__primary__@example.invalid',
        normalized_email_address: '__primary__@example.invalid',
        canonical_type: null,
        custom_type: customType,
        normalized_custom_type: normalizedCustomType,
        display_order: 0,
      }],
      tenant,
      trx,
      now
    );

    return customTypeMap.get(normalizedCustomType)?.contact_email_type_id ?? null;
  }

  private static async ensureCustomPhoneTypeDefinitions(
    preparedRows: PreparedPhoneNumberInput[],
    tenant: string,
    trx: Knex.Transaction,
    now: string
  ): Promise<Map<string, { contact_phone_type_id: string; label: string }>> {
    const labelsToEnsure = preparedRows
      .filter((row) => row.normalized_custom_type && row.custom_type)
      .map((row) => ({
        label: row.custom_type as string,
        normalized_label: row.normalized_custom_type as string,
      }));

    if (labelsToEnsure.length === 0) {
      return new Map();
    }

    const uniqueByNormalized = new Map<string, string>();
    for (const row of labelsToEnsure) {
      if (!uniqueByNormalized.has(row.normalized_label)) {
        uniqueByNormalized.set(row.normalized_label, row.label);
      }
    }

    const normalizedLabels = Array.from(uniqueByNormalized.keys());
    const existingRows: ContactPhoneTypeDefinitionRow[] = await tenantScopedTable(trx, 'contact_phone_type_definitions', tenant)
      .select('contact_phone_type_id', 'label', 'normalized_label')
      .whereIn('normalized_label', normalizedLabels);

    const existingByNormalized = new Map(existingRows.map((row) => [row.normalized_label, row]));

    const missingRows = normalizedLabels
      .filter((normalizedLabel) => !existingByNormalized.has(normalizedLabel))
      .map((normalizedLabel) => ({
        tenant,
        contact_phone_type_id: uuidv4(),
        label: uniqueByNormalized.get(normalizedLabel) as string,
        normalized_label: normalizedLabel,
        created_at: now,
        updated_at: now,
      }));

    if (missingRows.length > 0) {
      await tenantScopedTable(trx, 'contact_phone_type_definitions', tenant)
        .insert(missingRows)
        .onConflict(['tenant', 'normalized_label'])
        .ignore();
    }

    const resolvedRows: ContactPhoneTypeDefinitionRow[] = await tenantScopedTable(trx, 'contact_phone_type_definitions', tenant)
      .select('contact_phone_type_id', 'label', 'normalized_label')
      .whereIn('normalized_label', normalizedLabels);

    return new Map(
      resolvedRows.map((row) => [
        row.normalized_label,
        {
          contact_phone_type_id: row.contact_phone_type_id,
          label: row.label,
        },
      ])
    );
  }

  private static async ensureCustomEmailTypeDefinitions(
    preparedRows: PreparedEmailAddressInput[],
    tenant: string,
    trx: Knex.Transaction,
    now: string
  ): Promise<Map<string, { contact_email_type_id: string; label: string }>> {
    const labelsToEnsure = preparedRows
      .filter((row) => row.normalized_custom_type && row.custom_type)
      .map((row) => ({
        label: row.custom_type as string,
        normalized_label: row.normalized_custom_type as string,
      }));

    if (labelsToEnsure.length === 0) {
      return new Map();
    }

    const uniqueByNormalized = new Map<string, string>();
    for (const row of labelsToEnsure) {
      if (!uniqueByNormalized.has(row.normalized_label)) {
        uniqueByNormalized.set(row.normalized_label, row.label);
      }
    }

    const normalizedLabels = Array.from(uniqueByNormalized.keys());
    const existingRows: ContactEmailTypeDefinitionRow[] = await tenantScopedTable(trx, 'contact_email_type_definitions', tenant)
      .select('contact_email_type_id', 'label', 'normalized_label')
      .whereIn('normalized_label', normalizedLabels);

    const existingByNormalized = new Map(existingRows.map((row) => [row.normalized_label, row]));

    const missingRows = normalizedLabels
      .filter((normalizedLabel) => !existingByNormalized.has(normalizedLabel))
      .map((normalizedLabel) => ({
        tenant,
        contact_email_type_id: uuidv4(),
        label: uniqueByNormalized.get(normalizedLabel) as string,
        normalized_label: normalizedLabel,
        created_at: now,
        updated_at: now,
      }));

    if (missingRows.length > 0) {
      await tenantScopedTable(trx, 'contact_email_type_definitions', tenant)
        .insert(missingRows)
        .onConflict(['tenant', 'normalized_label'])
        .ignore();
    }

    const resolvedRows: ContactEmailTypeDefinitionRow[] = await tenantScopedTable(trx, 'contact_email_type_definitions', tenant)
      .select('contact_email_type_id', 'label', 'normalized_label')
      .whereIn('normalized_label', normalizedLabels);

    return new Map(
      resolvedRows.map((row) => [
        row.normalized_label,
        {
          contact_email_type_id: row.contact_email_type_id,
          label: row.label,
        },
      ])
    );
  }
}
