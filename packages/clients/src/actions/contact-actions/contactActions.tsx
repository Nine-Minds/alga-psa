'use server'

import { checkClientPortalContactAvailability } from '@alga-psa/db';
import { queueContactUpdated } from '../../lib/contactEvents';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

import type {
  ContactLocationInput,
  DeletionValidationResult,
  IContact,
  ITag,
} from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { unparseCSV } from '@alga-psa/core';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { getContactAvatarUrlsBatchAsync } from '../../lib/documentsHelpers';
import { deleteEntityTags } from '@alga-psa/tags/lib/tagCleanup';
import {
  assertMspOrClientPortalOwnClientPermission,
  assertMspPermission,
  hasMspPermission,
  isClientPortalUser,
  isMspUser,
} from '../../lib/authHelpers';
import { createContactAs, isContactEmailInUseError } from '@alga-psa/shared/models/contactCreateCommand';
import { removeInvoiceCopyRecipientsForContact } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import { assertContactIsNotSharedMailbox, clearContactGroupForClientChange, deleteContactCascade, ContactModel, CreateContactInput } from '@alga-psa/shared/models/contactModel';
import {
  isContactGroupMembershipError,
  listGroupsForContacts,
  replaceContactGroups,
  type ContactGroupSummary,
} from '@alga-psa/shared/models/contactGroupMembership';
import { localizeActionError, withAuth } from '@alga-psa/auth';
import { publishWorkflowEvent, publishNonCatalogWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  buildContactArchivedPayload,
  buildContactCreatedPayload,
  buildContactUpdatedPayload,
} from '@alga-psa/workflow-streams';
import {
  formatContactCsvAdditionalEmailAddresses,
  formatContactCsvPrimaryEmailType,
  isValidContactCsvEmailValue,
  normalizeContactCsvEmailList,
} from '../../lib/contactCsvEmailFields';
import { buildDefaultPhoneNumbers, normalizeContactPhoneRows, type ContactPhoneRow } from '../../lib/contactPhoneRows';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  contactCoreFieldsSchema,
  parseSubmittedFields
} from '@alga-psa/validation';
import { CONTACT_EMAIL_IN_USE_MESSAGE_KEY } from '../../lib/contactActionErrorCodes';
import { collectReportContactIds } from '../../lib/managerSubtree';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import {
  EmailOwnershipError,
  describeContactEmailConflict,
  isEmailOwnershipError,
  resolveContactEmailOwnership,
} from '@alga-psa/shared/models/contactEmailOwnership';
import {
  isConflictClientVisible,
  type ContactEmailConflictCaller,
} from '../../lib/contactEmailConflict';
import { attachContactLocations } from '../../lib/contactLocations';
import {
  getContactLocationCount as readContactLocationCount,
  getContactLocations,
  isContactLocationClientMismatch,
  replaceContactLocations,
} from '../../models/contactLocation';
import { isStructuralFailure, type StructuralResult } from '../../lib/structuralResult';

// Keep the error key alongside localized text so classification never depends on
// the user's language. Prefixes remain stable for legacy callers.
type LocalizedContactError = Error & { messageKey: string; messageParams: Record<string, string | number>; permission: boolean };

async function contactText(key: string, params: Record<string, string | number> = {}): Promise<string> {
  const { t } = await getServerTranslation(undefined, 'msp/contacts');
  return t(key, params);
}

async function contactError(key: string, prefix = '', params: Record<string, string | number> = {}): Promise<LocalizedContactError> {
  return Object.assign(new Error(prefix + await contactText(key, params)), {
    messageKey: `msp/contacts:${key}`,
    messageParams: params,
    permission: prefix === 'Permission denied: ' || key === 'errors.contact.otherClient',
  });
}

function localizedContactActionError(error: unknown): ContactUpdateActionError | null {
  if (!(error instanceof Error) || !('messageKey' in error)) return null;
  const localized = error as LocalizedContactError;
  return localized.permission
    ? permissionError(localized.message, localized.messageKey, localized.messageParams)
    : actionError(stripExpectedContactErrorPrefix(localized.message), localized.messageKey, localized.messageParams);
}

/**
 * Structural validation, applied on write only. Pass `existing` on an update so a
 * value that arrives unchanged is skipped rather than re-validated: the contact
 * drawer round-trips the whole record, and a contact that predates the schema has
 * to stay editable on the fields the caller did touch.
 */
async function applyContactStructuralSchema<T extends Record<string, any>>(
  payload: T,
  options: { partial?: boolean; existing?: Record<string, unknown> | null } = {}
): Promise<StructuralResult<T>> {
  const result = parseSubmittedFields(contactCoreFieldsSchema, payload, options);
  if (!result.success) {
    return { ok: false, error: `VALIDATION_ERROR: ${result.error ?? await contactText('errors.contact.invalidData')}` };
  }
  return { ok: true, data: { ...payload, ...(result.data ?? {}) } };
}

/** The phone-row check with its message in the caller's language. */
async function validateContactPhoneRows(
  rows: ContactPhoneRow[] | undefined,
  existingRows?: ContactPhoneRow[]
): Promise<string | null> {
  const problem = normalizeContactPhoneRows(rows, existingRows);
  return problem && `VALIDATION_ERROR: ${await contactText(`errors.contact.${problem.key}`, { index: problem.index })}`;
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

function maybeUserActor(user: any) {
  const userId = user?.user_id;
  if (typeof userId !== 'string' || !userId) return undefined;
  return { actorType: 'USER' as const, actorUserId: userId };
}

type ContactActionInput = Omit<Partial<IContact>, 'phone_numbers' | 'additional_email_addresses' | 'locations'> & {
  /** Omitted leaves the location links unchanged; [] removes them all. */
  locations?: ContactLocationInput[];
  phone_numbers?: CreateContactInput['phone_numbers'];
  primary_email_canonical_type?: CreateContactInput['primary_email_canonical_type'];
  primary_email_custom_type?: CreateContactInput['primary_email_custom_type'];
  additional_email_addresses?: CreateContactInput['additional_email_addresses'];
};
type ContactUpdateActionError = ActionMessageError | ActionPermissionError;

function stripExpectedContactErrorPrefix(message: string): string {
  return message.replace(/^(VALIDATION_ERROR|EMAIL_EXISTS|FOREIGN_KEY_ERROR):\s*/, '');
}

async function contactEmailConflictMessageFrom(error: unknown): Promise<string | null> {
  const dbError = error as { code?: string; constraint?: string };
  if (
    dbError?.code === '23505' &&
    (
      dbError.constraint === 'ux_contact_additional_email_addresses_tenant_normalized_email' ||
      dbError.constraint === 'contacts_email_tenant_unique' ||
      dbError.constraint === 'contacts_tenant_email_unique'
    )
  ) {
    return await contactText('errors.contact.emailExists');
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
    return await contactText('errors.contact.emailExists');
  }
  if (message.includes('A contact email already exists as an additional email address in this tenant')) {
    return await contactText('errors.contact.emailExists');
  }
  if (message.includes('An additional email address already exists as a contact primary email in this tenant')) {
    return await contactText('errors.contact.tenantEmailExists');
  }

  return null;
}

/**
 * The sentence for an email owned by another contact, only when this caller may read that contact and
 * its client. Otherwise null, and the error falls through to the same branches it always did: an
 * `EmailOwnershipError` carries main's generic text, so a caller who may not read the owner gets
 * exactly what they got before, byte for byte.
 */
async function namedEmailOwnerMessage(
  error: unknown,
  caller: ContactEmailConflictCaller | undefined
): Promise<string | null> {
  if (!isEmailOwnershipError(error)) return null;
  if (!(await isConflictClientVisible(caller, error.conflict))) return null;
  const { t } = await getServerTranslation(undefined, 'msp/contacts');
  return describeContactEmailConflict(error.conflict, true, t);
}

async function contactUpdateActionErrorFrom(
  error: unknown,
  caller?: ContactEmailConflictCaller
): Promise<ContactUpdateActionError | null> {
  const owned = await namedEmailOwnerMessage(error, caller);
  if (owned) return actionError(owned);

  // Before the generic EMAIL_EXISTS handling: the create command's in-use refusal carries an English
  // message and no key, and names no one.
  if (isContactEmailInUseError(error)) {
    return actionError(await contactText('errors.contact.emailInUse'), CONTACT_EMAIL_IN_USE_MESSAGE_KEY);
  }
  const localized = localizedContactActionError(error);
  if (localized) return localized;
  if (isContactLocationClientMismatch(error)) {
    return actionError(error.message, 'msp/contacts:errors.contact.locationClientMismatch');
  }
  if (error instanceof Error) {
    const message = error.message;
    if (message.includes('Permission denied:') || message.includes('You do not have permission')) {
      return permissionError(message);
    }
    if (message === 'Cannot manage contacts for another client') {
      return permissionError('Permission denied: Cannot manage contacts for another client', 'msp/contacts:errors.contact.otherClient');
    }
    if (message === 'Contact not found') {
      return actionError('Contact not found', 'msp/contacts:errors.contact.notFound');
    }
    if (message === 'Contact is not associated with a client') {
      return actionError('Contact is not associated with a client', 'msp/contacts:errors.contact.notAssociatedWithClient');
    }
    if (
      message.startsWith('VALIDATION_ERROR:') ||
      message.startsWith('EMAIL_EXISTS:') ||
      message.startsWith('FOREIGN_KEY_ERROR:')
    ) {
      return actionError(stripExpectedContactErrorPrefix(message));
    }

    if (message.includes('duplicate key') && message.includes('contacts_email_tenant_unique')) {
      return actionError('A contact with this email address already exists in the system', 'msp/contacts:errors.contact.emailExists');
    }
    if (message.includes('violates not-null constraint')) {
      const field = message.match(/column "([^"]+)"/)?.[1] || await contactText('errors.contact.field');
      return actionError(`The ${field} is required`, 'msp/contacts:errors.contact.fieldRequired', { field });
    }
    if (message.includes('violates foreign key constraint') && message.includes('client_id')) {
      return actionError('The selected client is no longer valid', 'msp/contacts:errors.contact.clientInvalid');
    }
  }

  const emailConflict = await contactEmailConflictMessageFrom(error);
  if (emailConflict) {
    return actionError(emailConflict);
  }

  const dbError = error as { code?: string; constraint?: string; column?: string };
  if (dbError?.code === '23505') {
    if (dbError.constraint?.includes('contacts_email_tenant_unique')) {
      return actionError('A contact with this email address already exists in the system', 'msp/contacts:errors.contact.emailExists');
    }
    return actionError('A contact with these details already exists.', 'msp/contacts:errors.contact.duplicate');
  }
  if (dbError?.code === '23502') {
    return actionError(`The ${dbError.column || await contactText('errors.contact.field')} is required`, 'msp/contacts:errors.contact.fieldRequired', { field: dbError.column || await contactText('errors.contact.field') });
  }
  if (dbError?.code === '23503') {
    return actionError('The selected client or inbound ticket destination is no longer valid', 'msp/contacts:errors.contact.destinationInvalid');
  }
  if (dbError?.code === '22P02') {
    return actionError('Invalid contact data provided. Please refresh and try again.', 'msp/contacts:errors.contact.invalidDataRefresh');
  }
  if (dbError?.code === '23514') {
    return actionError('Invalid contact data provided. Please check all fields and try again.', 'msp/contacts:errors.contact.invalidDataFields');
  }

  return null;
}

// Reported as a bare string rather than returned as a payload, so withAuth's
// boundary never sees the messageKey. Localize before flattening.
async function contactActionResultErrorFrom(error: unknown, fallback: string): Promise<string> {
  const expected = await contactUpdateActionErrorFrom(error);
  if (expected) {
    const candidate = (await localizeActionError(expected)) as unknown as {
      actionError?: unknown;
      permissionError?: unknown;
    };
    return typeof candidate.actionError === 'string'
      ? candidate.actionError
      : String(candidate.permissionError ?? fallback);
  }

  return fallback;
}

async function prefixedContactActionErrorFrom(
  error: unknown,
  fallback: string,
  caller?: ContactEmailConflictCaller
): Promise<string> {
  const owned = await namedEmailOwnerMessage(error, caller);
  if (owned) return `EMAIL_EXISTS: ${owned}`;

  // Create and CSV import go through here, so the cross-client location refusal has to be named
  // on this path too — otherwise it reaches the caller as the generic "failed to create" fallback.
  if (isContactLocationClientMismatch(error)) {
    return `VALIDATION_ERROR: ${await contactText('errors.contact.locationClientMismatch')}`;
  }

  const emailConflict = await contactEmailConflictMessageFrom(error);
  if (emailConflict) {
    return `EMAIL_EXISTS: ${emailConflict}`;
  }

  if (error instanceof Error) {
    const message = error.message;
    if (
      message.startsWith('VALIDATION_ERROR:') ||
      message.startsWith('EMAIL_EXISTS:') ||
      message.startsWith('FOREIGN_KEY_ERROR:') ||
      message.startsWith('Permission denied:')
    ) {
      return message;
    }

    if (message.includes('duplicate key') && message.includes('contacts_email_tenant_unique')) {
      return `EMAIL_EXISTS: ${await contactText('errors.contact.emailExists')}`;
    }

    if (message.includes('violates not-null constraint')) {
      const field = message.match(/column "([^"]+)"/)?.[1] || await contactText('errors.contact.field');
      return `VALIDATION_ERROR: ${await contactText('errors.contact.fieldRequired', { field })}`;
    }

    if (message.includes('violates foreign key constraint') && message.includes('client_id')) {
      return `FOREIGN_KEY_ERROR: ${await contactText('errors.contact.clientInvalid')}`;
    }
  }

  return fallback;
}

export type AddContactResult =
  | { success: true; contact: IContact }
  | { success: false; error: string; errorKey?: string; additionalEmailIndex?: number };

function getDerivedDefaultPhone(contact: Pick<IContact, 'default_phone_number' | 'phone_numbers'>): string {
  return contact.default_phone_number
    || contact.phone_numbers.find((phoneNumber) => phoneNumber.is_default)?.phone_number
    || '';
}

export const getContactByContactNameId = withAuth(async (
  user,
  { tenant },
  contactNameId: string
): Promise<IContact | null> => {
  const { knex: db } = await createTenantKnex();
  try {
    // Validate input
    if (!contactNameId) {
      throw await contactError('errors.contact.idRequired', 'VALIDATION_ERROR: ');
    }

    await assertMspPermission(user, 'contact', 'read', `Permission denied: ${await contactText('errors.contact.permissions.readContacts')}`, db);

    // Fetch contact with client information
    const contact = await withTransaction(db, async (trx: Knex.Transaction) => {
      // An out-of-scope contact reads as not found: the in-scope check carries the same SQL predicate as the lists.
      const scope = await createClientScopeContext(trx, tenant, user);
      if (!(await scope.permits('contact', contactNameId))) return null;
      return ContactModel.getContactById(contactNameId, tenant, trx);
    });
    if (!contact) {
      return null;
    }

    // The model doesn't resolve avatars (they live in document associations),
    // but single-contact reads feed avatar-bearing surfaces (bento hero, quick view).
    const avatarUrlsMap = await getContactAvatarUrlsBatchAsync([contact.contact_name_id], tenant);
    const [withLocations] = await attachContactLocations(db, tenant, [contact], (row) => row.contact_name_id);
    return { ...withLocations, avatarUrl: avatarUrlsMap.get(contact.contact_name_id) ?? null };
  } catch (err) {
    console.error('Error getting contact by contact_name_id:', err);

    if (err instanceof Error) {
      const message = err.message;
      if (message.includes('VALIDATION_ERROR:') ||
        message.includes('Permission denied:') ||
        message.includes('SYSTEM_ERROR:')) {
        throw err;
      }
      if (message.includes('relation') && message.includes('does not exist')) {
        throw await contactError('errors.contact.schemaError', 'SYSTEM_ERROR: ');
      }
    }

    throw await contactError('errors.contact.readFailed', 'SYSTEM_ERROR: ');
  }
});

export const deleteContact = withAuth(async (
  user,
  { tenant },
  contactId: string
): Promise<DeletionValidationResult & {
  success: boolean;
  deleted?: boolean;
  counts?: Record<string, number>;
}> => {
  const { knex: db } = await createTenantKnex();

  try {
    if (!contactId) {
      throw await contactError('errors.contact.idRequired', 'VALIDATION_ERROR: ');
    }

    await assertMspPermission(user, 'contact', 'delete', `Permission denied: ${await contactText('errors.contact.permissions.deleteContacts')}`, db);

    const contact = await withTransaction(db, async (trx: Knex.Transaction) => {
      return await tenantScopedTable(trx, 'contacts', tenant)
        .where({ contact_name_id: contactId })
        .first();
    });

    if (!contact) {
      return {
        success: false,
        canDelete: false,
        code: 'NOT_FOUND',
        message: await contactText('errors.contact.deleteMissing'),
        dependencies: [],
        alternatives: []
      };
    }

    const result = await deleteEntityWithValidation('contact', contactId, db, tenant, async (trx, tenantId) => {
      const deleted = await deleteContactCascade(trx, tenantId, contactId, {
        deleteTags: (tagTrx, id) => deleteEntityTags(tagTrx, id, 'contact'),
      });

      if (!deleted || deleted === 0) {
        throw new Error(await contactText('errors.contact.deleteRecordFailed'));
      }
    });

    const counts = result.dependencies.reduce<Record<string, number>>((acc, dependency) => {
      acc[dependency.type] = dependency.count;
      return acc;
    }, {});

    if (result.deleted) {
      const occurredAt = new Date().toISOString();
      await publishNonCatalogWorkflowEvent({
        eventType: 'CONTACT_DELETED',
        payload: {
          contactId,
          clientId: typeof contact.client_id === 'string' ? contact.client_id : undefined,
          deletedByUserId: user.user_id,
          deletedAt: occurredAt,
        },
        ctx: {
          tenantId: tenant,
          occurredAt,
          actor: maybeUserActor(user),
        },
        idempotencyKey: `contact_deleted:${contactId}:${occurredAt}`,
      });
    }

    return {
      ...result,
      deleted: result.deleted,
      success: result.deleted === true,
      counts,
    };
  } catch (err) {
    console.error('Error deleting contact:', err);

    const expected = await contactUpdateActionErrorFrom(err);
    if (expected) {
      return {
        success: false,
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: await contactActionResultErrorFrom(err, await contactText('errors.contact.deleteFailed')),
        dependencies: [],
        alternatives: []
      };
    }

    if (err instanceof Error) {
      const message = err.message;

      if (message.includes('violates foreign key constraint')) {
        return {
          success: false,
          canDelete: false,
          code: 'VALIDATION_FAILED',
          message: await contactText('errors.contact.deleteDependencies'),
          dependencies: [],
          alternatives: []
        };
      }

      if (message.includes('connection') || message.includes('timeout')) {
        return {
          success: false,
          canDelete: false,
          code: 'VALIDATION_FAILED',
          message: await contactText('errors.contact.connectionFailed'),
          dependencies: [],
          alternatives: []
        };
      }

      return {
        success: false,
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: await contactText('errors.contact.deleteFailed'),
        dependencies: [],
        alternatives: []
      };
    }

    return {
      success: false,
      canDelete: false,
      code: 'VALIDATION_FAILED',
      message: await contactText('errors.contact.deleteUnexpected'),
      dependencies: [],
      alternatives: []
    };
  }
});

type ContactFilterStatus = 'active' | 'inactive' | 'all';

/** `portal_limited_by_group`: at least one of the contact's groups restricts what they will see in the client portal. */
export type InvitationEligibleContact = IContact & { portal_limited_by_group: boolean };

export const getContactsEligibleForInvitation = withAuth(async (
  user,
  { tenant },
  clientId?: string,
  status: ContactFilterStatus = 'active'
): Promise<InvitationEligibleContact[]> => {
  const { knex: db } = await createTenantKnex();

  const canRead = await hasMspPermission(user, 'contact', 'read', db);
  if (!canRead) {
    return [];
  }

  try {
    const contacts = await withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const q = scopedDb.table('contacts as c');
      (await (await createClientScopeContext(trx, tenant, user)).narrowing('contact', 'c')).apply(q);
      scopedDb.tenantJoin(q, 'users as u', 'u.contact_id', 'c.contact_name_id', {
        type: 'left',
        on(join) {
          join.andOn(trx.raw('u.user_type = ?', ['client']));
        },
      });
      scopedDb.tenantJoin(q, 'clients as comp', 'c.client_id', 'comp.client_id', { type: 'left' });
      q
        .whereNull('u.user_id')
        .modify((qb: Knex.QueryBuilder) => {
          if (clientId) qb.andWhere('c.client_id', clientId);
          if (status !== 'all') qb.whereRaw('coalesce(c.is_inactive, false) = ?', [status === 'inactive']);
        })
        .select('c.*', 'comp.client_name')
        .orderBy('c.full_name', 'asc');

      const rows = await q;
      const hydrated = await ContactModel.hydrateContactsWithPhoneNumbers(rows as any[], tenant, trx);
      const groups = await listGroupsForContacts(trx, tenant, hydrated);
      return hydrated.map((contact) => ({
        ...contact,
        portal_limited_by_group: (groups.get(contact.contact_name_id) ?? []).some((group) => group.limits_portal_visibility),
      }));
    });

    const contactIds = contacts.map((c: IContact) => c.contact_name_id);
    const avatarUrlsMap = await getContactAvatarUrlsBatchAsync(contactIds, tenant);

    const contactsWithAvatars = contacts.map((contact) => ({
      ...contact,
      avatarUrl: avatarUrlsMap.get(contact.contact_name_id) || null,
    } as InvitationEligibleContact));

    return contactsWithAvatars;
  } catch (err) {
    console.error('Error fetching contacts eligible for invitation:', err);
    throw err;
  }
});

export const addContact = withAuth(async (
  user,
  { tenant },
  contactData: ContactActionInput
): Promise<AddContactResult> => {
  const { knex: db } = await createTenantKnex();

  try {
    await assertMspPermission(user, 'contact', 'create', `Permission denied: ${await contactText('errors.contact.permissions.createContacts')}`, db);

    const structural = await applyContactStructuralSchema(
      { full_name: contactData.full_name || '', email: contactData.email ?? undefined },
      { partial: false }
    );
    if (isStructuralFailure(structural)) {
      throw new Error(structural.error);
    }

    const phoneRowError = await validateContactPhoneRows(contactData.phone_numbers);
    if (phoneRowError) {
      throw new Error(phoneRowError);
    }

    const createInput: CreateContactInput = {
      full_name: structural.data.full_name,
      email: structural.data.email ?? undefined,
      primary_email_canonical_type: contactData.primary_email_canonical_type ?? undefined,
      primary_email_custom_type: contactData.primary_email_custom_type ?? undefined,
      additional_email_addresses: contactData.additional_email_addresses ?? [],
      phone_numbers: contactData.phone_numbers ?? [],
      client_id: contactData.client_id || undefined,
      manager_contact_id: contactData.manager_contact_id || undefined,
      role: contactData.role ?? undefined,
      notes: contactData.notes || undefined,
      is_inactive: contactData.is_inactive ?? undefined,
      work_arrangement: contactData.work_arrangement ?? undefined,
    };

    // The create command owns permission, client scope, the duplicate check, the insert and the
    // contact-created event, in that order.
    const created = await withTransaction(db, async (trx: Knex.Transaction) => {
      const contact = await createContactAs(trx, {
        tenant, actor: user, input: createInput, identifyConflictingEmailRow: true,
      });
      // Same transaction as the contact: a cross-client location rolls the contact back too.
      const locations = contactData.locations === undefined
        ? []
        : await replaceContactLocations(trx, tenant, contact.contact_name_id, contactData.locations, {
          createdBy: user?.user_id ?? null,
        });
      return { ...contact, locations };
    });

    return { success: true, contact: created };
  } catch (err) {
    console.error('Error adding contact:', err);

    // A constraint refusal for an additional address says nothing about read scope.
    // Return the submitted row with the generic key so the form never looks up its holder.
    const additionalEmailIndex = err instanceof Error && 'additionalEmailIndex' in err
      && typeof err.additionalEmailIndex === 'number' ? err.additionalEmailIndex : undefined;
    if (isContactEmailInUseError(err) || additionalEmailIndex !== undefined) {
      return {
        success: false,
        error: `EMAIL_EXISTS: ${await contactText('errors.contact.emailInUse')}`,
        errorKey: CONTACT_EMAIL_IN_USE_MESSAGE_KEY,
        ...(additionalEmailIndex !== undefined && { additionalEmailIndex }),
      };
    }

    return {
      success: false,
      error: await prefixedContactActionErrorFrom(
        err,
        `SYSTEM_ERROR: ${await contactText('errors.contact.createFailed')}`,
        { tenant, user },
      ),
    };
  }
});

export const listContactPhoneTypeSuggestions = withAuth(async (
  user,
  { tenant }
): Promise<string[]> => {
  const { knex: db } = await createTenantKnex();

  if (!await hasMspPermission(user, 'contact', 'read', db)) {
    return [];
  }

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const rows = await tenantScopedTable(trx, 'contact_phone_type_definitions', tenant)
      .orderBy('label', 'asc')
      .select('label');

    return rows
      .map((row: { label?: string | null }) => row.label?.trim() ?? '')
      .filter((label: string): label is string => label.length > 0);
  });
});

export const getCustomPhoneTypeUsageCount = withAuth(async (
  user,
  { tenant },
  customTypeLabel: string
): Promise<{ label: string; usageCount: number }> => {
  const { knex: db } = await createTenantKnex();

  if (!await hasMspPermission(user, 'contact', 'read', db)) {
    return { label: customTypeLabel, usageCount: 0 };
  }

  return withTransaction(db, async (trx: Knex.Transaction) => {
    return ContactModel.getCustomPhoneTypeUsageCount(customTypeLabel, tenant, trx);
  });
});

export const getContactLastUsagePhoneTypes = withAuth(async (
  user,
  { tenant },
  contactId: string
): Promise<Array<{ contact_phone_type_id: string; label: string }>> => {
  const { knex: db } = await createTenantKnex();

  if (!await hasMspPermission(user, 'contact', 'read', db)) {
    return [];
  }

  return withTransaction(db, async (trx: Knex.Transaction) => {
    return ContactModel.findLastUsagePhoneTypes(contactId, tenant, trx);
  });
});

export const deleteOrphanedPhoneTypes = withAuth(async (
  user,
  { tenant },
  typeLabels: string[]
): Promise<number> => {
  const { knex: db } = await createTenantKnex();

  await assertMspPermission(user, 'contact', 'update', `Permission denied: ${await contactText('errors.contact.permissions.managePhoneTypes')}`, db);

  if (typeLabels.length === 0) return 0;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    // Only delete types that are actually orphaned (safety check)
    const orphaned = await ContactModel.findOrphanedPhoneTypeDefinitions(tenant, trx);
    const normalizedRequested = new Set(
      typeLabels.map(l => l.trim().replace(/\s+/g, ' ').toLowerCase())
    );
    const idsToDelete = orphaned
      .filter(o => normalizedRequested.has(o.label.trim().replace(/\s+/g, ' ').toLowerCase()))
      .map(o => o.contact_phone_type_id);
    return ContactModel.deletePhoneTypeDefinitions(idsToDelete, tenant, trx);
  });
});

export const updateContact = withAuth(async (
  user,
  { tenant },
  contactData: ContactActionInput
): Promise<IContact | ContactUpdateActionError> => {
  const { knex: db } = await createTenantKnex();

  try {
    if (!contactData.contact_name_id) {
      throw await contactError('errors.contact.updateIdRequired', 'VALIDATION_ERROR: ');
    }

    await assertMspPermission(user, 'contact', 'update', `Permission denied: ${await contactText('errors.contact.permissions.updateContacts')}`, db);

    if (contactData.email) {
      // Primary or additional address of ANOTHER contact. The message is main's own; the owner rides
      // along so the catch below can name it for a caller who may read it.
      const emailOwner = await withTransaction(db, async (trx: Knex.Transaction) =>
        resolveContactEmailOwnership(tenant, contactData.email!, trx)
      );

      if (emailOwner && emailOwner.contactNameId !== contactData.contact_name_id) {
        const generic = await contactError('errors.contact.emailExists', 'EMAIL_EXISTS: ');
        throw new EmailOwnershipError(emailOwner, generic.message);
      }
    }

    if ('client_id' in contactData && contactData.client_id) {
      const client = await withTransaction(db, async (trx: Knex.Transaction) => {
        return await tenantScopedTable(trx, 'clients', tenant)
          .where({ client_id: contactData.client_id })
          .first();
      });

      if (!client) {
        throw await contactError('errors.contact.clientMissing', 'FOREIGN_KEY_ERROR: ');
      }
    }

    const inboundDestinationIdRaw = (contactData as any).inbound_ticket_defaults_id;
    if (
      inboundDestinationIdRaw !== undefined &&
      inboundDestinationIdRaw !== null &&
      String(inboundDestinationIdRaw).trim() !== ''
    ) {
      const inboundDestinationId = String(inboundDestinationIdRaw).trim();
      const destination = await withTransaction(db, async (trx: Knex.Transaction) => {
        return await tenantScopedTable(trx, 'inbound_ticket_defaults', tenant)
          .where({ id: inboundDestinationId })
          .first();
      });

      if (!destination) {
        throw await contactError('errors.contact.destinationMissing', 'FOREIGN_KEY_ERROR: ');
      }

      (contactData as any).inbound_ticket_defaults_id = inboundDestinationId;
    }

    const updateResult = await withTransaction(db, async (trx: Knex.Transaction) => {
      const existingContact = await ContactModel.getContactById(contactData.contact_name_id!, tenant, trx);

      if (!existingContact) {
        throw await contactError('errors.contact.updateMissing', 'VALIDATION_ERROR: ');
      }

      // Structural rules come from the shared schema, measured against the stored
      // row: a contact that predates the schema keeps its legacy values until
      // somebody actually edits them.
      const structural = await applyContactStructuralSchema(contactData, { existing: existingContact as Record<string, unknown> });
      if (isStructuralFailure(structural)) {
        throw new Error(structural.error);
      }
      Object.assign(contactData, structural.data);

      const phoneRowError = await validateContactPhoneRows(contactData.phone_numbers, existingContact.phone_numbers);
      if (phoneRowError) {
        throw new Error(phoneRowError);
      }

      const updated = await ContactModel.updateContact(contactData.contact_name_id!, {
        full_name: contactData.full_name,
        client_id: contactData.client_id === '' ? undefined : contactData.client_id || undefined,
        // undefined = leave unchanged; null/'' = clear. Validated (same client,
        // acyclic) and reconciled with client changes inside ContactModel.
        manager_contact_id:
          contactData.manager_contact_id === undefined ? undefined : contactData.manager_contact_id || null,
        phone_numbers: contactData.phone_numbers,
        email: contactData.email ?? undefined,
        primary_email_canonical_type: contactData.primary_email_canonical_type ?? undefined,
        primary_email_custom_type: contactData.primary_email_custom_type ?? undefined,
        additional_email_addresses: contactData.additional_email_addresses,
        // Persist the validated inbound ticket destination override. An empty string
        // clears it (null); undefined leaves it unchanged.
        inbound_ticket_defaults_id:
          (contactData as any).inbound_ticket_defaults_id === ''
            ? null
            : ((contactData as any).inbound_ticket_defaults_id ?? undefined),
        role: contactData.role ?? undefined,
        notes: contactData.notes ?? undefined,
        is_inactive: contactData.is_inactive ?? undefined,
        // undefined = leave unchanged; null (the editor's "Not set") clears it. Collapsing null to
        // undefined here would make "Not set" a silent no-op.
        work_arrangement:
          contactData.work_arrangement === undefined ? undefined : (contactData.work_arrangement || null),
      }, tenant, trx, { actorUserId: user?.user_id, source: 'ui' });

      // ContactModel already dropped every link when the client changed (a link never crosses
      // clients) and reported how many went; an explicit `locations` then writes the new set, so a
      // move plus a new selection in one call lands only the new links.
      const removedLocationCount = Number((updated as { removedLocationCount?: number }).removedLocationCount ?? 0);
      if (contactData.locations !== undefined) {
        await replaceContactLocations(trx, tenant, contactData.contact_name_id!, contactData.locations, {
          createdBy: user?.user_id ?? null,
        });
      }
      const locations = await getContactLocations(trx, tenant, contactData.contact_name_id!);

      if (contactData.is_inactive === true) {
        await tenantScopedTable(trx, 'users', tenant)
          .where({ contact_id: contactData.contact_name_id, user_type: 'client' })
          .update({ is_inactive: true });
      }

      return {
        before: existingContact,
        after: { ...updated, locations, removedLocationCount },
        updatedFieldKeys: Object.keys(contactData).filter((key) => key !== 'contact_name_id'),
        occurredAt: updated.updated_at,
      };
    });

    const updatedContact = updateResult.after;
    if (!updatedContact) {
      throw new Error(await contactText('errors.contact.updateRecordMissing'));
    }

    const occurredAt = updateResult.occurredAt ?? (updatedContact as any)?.updated_at ?? new Date().toISOString();
    const actor = maybeUserActor(user);
    const clientId = (updatedContact as any)?.client_id ?? (updateResult.before as any)?.client_id;

    // Client-less contacts emit too: the webhook layer carries client_id only when present.
    const wasInactive = Boolean((updateResult.before as any)?.is_inactive);
    const isInactive = Boolean((updatedContact as any)?.is_inactive);
    if (!wasInactive && isInactive) {
      await publishWorkflowEvent({
        eventType: 'CONTACT_ARCHIVED',
        payload: buildContactArchivedPayload({
          contactId: updatedContact.contact_name_id,
          clientId,
          archivedByUserId: user?.user_id,
          archivedAt: occurredAt,
        }),
        ctx: { tenantId: tenant, occurredAt, actor },
        idempotencyKey: `contact_archived:${updatedContact.contact_name_id}:${occurredAt}`,
      });
    }

    const updatedPayload = buildContactUpdatedPayload({
      contactId: updatedContact.contact_name_id,
      clientId,
      before: updateResult.before as any,
      after: updatedContact as any,
      updatedFieldKeys: updateResult.updatedFieldKeys ?? [],
      updatedByUserId: user?.user_id,
      updatedAt: occurredAt,
    });

    const updatedFields = (updatedPayload as any).updatedFields;
    const changes = (updatedPayload as any).changes;
    if ((Array.isArray(updatedFields) && updatedFields.length) || (changes && Object.keys(changes).length)) {
      await publishWorkflowEvent({
        eventType: 'CONTACT_UPDATED',
        payload: updatedPayload,
        ctx: { tenantId: tenant, occurredAt, actor },
        idempotencyKey: `contact_updated:${updatedContact.contact_name_id}:${occurredAt}`,
      });
    }

    return updatedContact;
  } catch (err) {
    console.error('Error updating contact:', err);

    const expected = await contactUpdateActionErrorFrom(err, { tenant, user });
    if (expected) return expected;

    throw err;
  }
});

export const updateContactsForClient = withAuth(async (
  user,
  { tenant },
  clientId: string,
  updateData: Partial<IContact>
): Promise<void | ContactUpdateActionError> => {
  const { knex: db } = await createTenantKnex();

  try {
    if (!clientId) {
      throw await contactError('errors.contact.clientIdRequired', 'VALIDATION_ERROR: ');
    }

    await assertMspPermission(user, 'contact', 'update', `Permission denied: ${await contactText('errors.contact.permissions.updateContacts')}`, db);

    const client = await withTransaction(db, async (trx: Knex.Transaction) => {
      return await tenantScopedTable(trx, 'clients', tenant)
        .where({ client_id: clientId })
        .first();
    });

    if (!client) {
      throw await contactError('errors.contact.specifiedClientMissing', 'VALIDATION_ERROR: ');
    }

    if (Object.keys(updateData).length === 0) {
      throw await contactError('errors.contact.updateDataRequired', 'VALIDATION_ERROR: ');
    }

    if (updateData.email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(updateData.email.trim())) {
        throw await contactError('errors.contact.emailInvalid', 'VALIDATION_ERROR: ');
      }
    }

    const sanitizedData = Object.entries(updateData).reduce<Partial<IContact>>((acc, [key, value]) => {
      const contactKey = key as keyof IContact;
      if (value === undefined) return acc;

      switch (contactKey) {
        case 'email':
        case 'full_name':
        case 'role':
          acc[contactKey] = typeof value === 'string' ? value.trim() : String(value);
          if (contactKey === 'email' && acc[contactKey]) {
            acc[contactKey] = acc[contactKey]!.toLowerCase();
          }
          break;
        case 'notes':
          if (value === null) {
            acc[contactKey] = undefined;
          } else {
            acc[contactKey] = typeof value === 'string' ? value.trim() : String(value);
          }
          break;
        case 'client_id':
          acc[contactKey] = value === null ? null : String(value);
          break;
        case 'is_inactive':
          acc[contactKey] = Boolean(value);
          break;
        case 'created_at':
        case 'updated_at':
          if (typeof value === 'string') {
            acc[contactKey] = value;
          } else if (value instanceof Date) {
            acc[contactKey] = value.toISOString();
          } else if (typeof value === 'number') {
            acc[contactKey] = new Date(value).toISOString();
          }
          break;
      }
      return acc;
    }, {});

    await withTransaction(db, async (trx: Knex.Transaction) => {
      const beforeRows = await tenantScopedTable(trx, 'contacts', tenant)
        .where({ client_id: clientId })
        .select('*');

      if (sanitizedData.client_id !== undefined) {
        for (const row of beforeRows as any[]) {
          await clearContactGroupForClientChange(trx, tenant, {
            contactId: row.contact_name_id,
            previousClientId: clientId,
            nextClientId: sanitizedData.client_id,
            actorUserId: user?.user_id,
            source: 'bulk_update',
          });
        }
      }

      const updated = await tenantScopedTable(trx, 'contacts', tenant)
        .where({ client_id: clientId })
        .update({
          ...sanitizedData,
          updated_at: new Date().toISOString()
        });

      if (!updated) {
        throw new Error(await contactText('errors.contact.bulkUpdateFailed'));
      }

      if ('client_id' in sanitizedData && sanitizedData.client_id !== clientId) {
        for (const row of beforeRows) {
          await removeInvoiceCopyRecipientsForContact(trx, tenant, row.contact_name_id, {
            keepClientId: sanitizedData.client_id ?? undefined,
          });
        }
      }

      // One contact.updated (and contact.deactivated on an active -> inactive flip) per affected contact.
      // A client_id change (bulk move) shows up as `client_id` in changed_fields.
      const afterRows = await tenantScopedTable(trx, 'contacts', tenant)
        .whereIn('contact_name_id', beforeRows.map((row: any) => row.contact_name_id))
        .select('*');
      const afterById = new Map<string, any>(afterRows.map((row: any) => [row.contact_name_id, row]));
      for (const beforeRow of beforeRows as any[]) {
        const afterRow = afterById.get(beforeRow.contact_name_id);
        if (afterRow) {
          queueContactUpdated(trx, tenant, beforeRow, afterRow, Object.keys(sanitizedData), { actorUserId: user?.user_id });
        }
      }
    });
  } catch (err) {
    console.error('Error updating contacts for client:', err);

    const expected = await contactUpdateActionErrorFrom(err);
    if (expected) return expected;

    if (err instanceof Error) {
      const message = err.message;
      if (message.includes('duplicate key') && message.includes('contacts_email_tenant_unique')) {
        return actionError('One or more contacts already have this email address', 'msp/contacts:errors.contact.bulkEmailExists');
      }

      if (message.includes('violates not-null constraint')) {
        const field = message.match(/column "([^"]+)"/)?.[1] || await contactText('errors.contact.field');
        return actionError(`The ${field} is required`, 'msp/contacts:errors.contact.fieldRequired', { field });
      }

      if (message.includes('violates foreign key constraint')) {
        return actionError('Invalid reference in update data', 'msp/contacts:errors.contact.invalidReference');
      }
    }

    throw await contactError('errors.contact.updateFailed', 'SYSTEM_ERROR: ');
  }
});

export async function exportContactsToCSV(
  contacts: IContact[],
  contactTags: Record<string, ITag[]>
): Promise<string> {
  const fields = [
    'full_name',
    'email',
    'primary_email_type',
    'additional_email_addresses',
    'phone_number',
    'client',
    'role',
    'notes',
    'tags',
    'work_arrangement',
    'locations',
    'primary_location',
  ];

  const data = contacts.map((contact): Record<string, string> => {
    const tags = contactTags[contact.contact_name_id] || [];
    const tagText = tags.map((tag: ITag) => tag.tag_text).join(', ');

    return {
      full_name: contact.full_name || '',
      email: contact.email || '',
      primary_email_type: formatContactCsvPrimaryEmailType(contact),
      additional_email_addresses: formatContactCsvAdditionalEmailAddresses(contact.additional_email_addresses),
      phone_number: getDerivedDefaultPhone(contact),
      // The list actions return client_name on every row, so no client list is needed here.
      client: typeof contact.client_name === 'string' ? contact.client_name : '',
      role: contact.role || '',
      notes: contact.notes || '',
      tags: tagText,
      work_arrangement: contact.work_arrangement || '',
      // Semicolon-separated so a location name may contain a comma; import reads the same form.
      locations: (contact.locations ?? []).map((location) => location.location_name ?? '').filter(Boolean).join('; '),
      primary_location: (contact.locations ?? []).find((location) => location.is_primary)?.location_name || '',
    };
  });

  return unparseCSV(data, fields);
}

export async function generateContactCSVTemplate(): Promise<string> {
  const templateData = [
    {
      full_name: 'Alice Liddell',
      email: 'alice@wonderland.com',
      primary_email_type: 'work',
      additional_email_addresses: 'personal:alice.home@wonderland.com | billing:accounts@wonderland.com',
      phone_number: '+1 212-555-0107',
      client: 'Mad Hatter Tea Client',
      role: await contactText('csvTemplate.explorerRole'),
      notes: await contactText('csvTemplate.explorerNotes'),
      tags: await contactText('csvTemplate.explorerTags'),
      work_arrangement: 'hybrid',
      locations: 'Tea Room; Rabbit Hole Depot',
      primary_location: 'Tea Room'
    },
    {
      full_name: 'Mad Hatter',
      email: 'hatter@teaparty.wonderland',
      primary_email_type: 'other',
      additional_email_addresses: 'billing:tea-bills@teaparty.wonderland | personal:hatter.afterhours@teaparty.wonderland',
      phone_number: '+1 212-555-0108',
      client: 'Mad Hatter Tea Client',
      role: await contactText('csvTemplate.teaRole'),
      notes: await contactText('csvTemplate.teaNotes'),
      tags: await contactText('csvTemplate.teaTags'),
      work_arrangement: 'remote',
      locations: '',
      primary_location: ''
    }
  ];

  const fields = [
    'full_name',
    'email',
    'primary_email_type',
    'additional_email_addresses',
    'phone_number',
    'client',
    'role',
    'notes',
    'tags',
    'work_arrangement',
    'locations',
    'primary_location',
  ];

  return unparseCSV(templateData, fields);
}

export const checkExistingEmails = withAuth(async (
  user,
  { tenant },
  emails: string[]
): Promise<string[] | ContactUpdateActionError> => {
  const { knex: db } = await createTenantKnex();

  try {
    await assertMspPermission(user, 'contact', 'read', `Permission denied: ${await contactText('errors.contact.permissions.readContacts')}`, db);

    if (!emails || emails.length === 0) {
      throw await contactError('errors.contact.emailsRequired', 'VALIDATION_ERROR: ');
    }

    const invalidEmail = emails.find((email) => !isValidContactCsvEmailValue(email));
    if (invalidEmail) {
      throw await contactError('errors.contact.invalidEmailValue', 'VALIDATION_ERROR: ', { email: invalidEmail });
    }

    const sanitizedEmails = normalizeContactCsvEmailList(emails);
    if (sanitizedEmails.length === 0) {
      throw await contactError('errors.contact.validEmailsRequired', 'VALIDATION_ERROR: ');
    }

    const existingEmails = await withTransaction(db, async (trx: Knex.Transaction) => {
      const narrowing = await (await createClientScopeContext(trx, tenant, user)).narrowing('contact', 'contacts');

      const primaryQuery = tenantScopedTable(trx, 'contacts', tenant)
        .select('contacts.email')
        .whereIn('contacts.email', sanitizedEmails);
      const primaryEmails = await narrowing.apply(primaryQuery);

      // The additional-email leg is joined to its contact so the same contact read scope applies.
      const additionalQuery = tenantScopedTable(trx, 'contact_additional_email_addresses', tenant)
        .select('contact_additional_email_addresses.normalized_email_address')
        .whereIn('contact_additional_email_addresses.normalized_email_address', sanitizedEmails);
      tenantDb(trx, tenant).tenantJoin(
        additionalQuery,
        'contacts',
        'contacts.contact_name_id',
        'contact_additional_email_addresses.contact_name_id'
      );
      const additionalEmails = await narrowing.apply(additionalQuery);

      return [
        ...primaryEmails.map((contact: { email: string }) => contact.email),
        ...additionalEmails.map((row: { normalized_email_address: string }) => row.normalized_email_address),
      ];
    });

    return [...new Set(existingEmails)];
  } catch (err) {
    console.error('Error checking existing emails:', err);

    const expected = await contactUpdateActionErrorFrom(err);
    if (expected) return expected;

    if (err instanceof Error) {
      const message = err.message;
      if (message.includes('relation') && message.includes('does not exist')) {
        throw await contactError('errors.contact.schemaError', 'SYSTEM_ERROR: ');
      }
    }

    throw await contactError('errors.contact.checkEmailsFailed', 'SYSTEM_ERROR: ');
  }
});

export const getContactByEmail = withAuth(async (
  user,
  { tenant },
  email: string,
  clientId: string
) => {
  try {
    const { knex } = await createTenantKnex();
    await assertMspOrClientPortalOwnClientPermission(
      user,
      tenant,
      clientId,
      'contact',
      'read',
      `Permission denied: ${await contactText('errors.contact.permissions.readContacts')}`,
      knex
    );

    const contact = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const existingContactQuery = tenantScopedTable(trx, 'contacts', tenant)
        .where({ email: email.toLowerCase(), client_id: clientId });
      (await (await createClientScopeContext(trx, tenant, user)).narrowing('contact', 'contacts')).apply(existingContactQuery);
      const existingContact = await existingContactQuery.first<{ contact_name_id: string }>();

      if (!existingContact) {
        return null;
      }

      return ContactModel.getContactById(existingContact.contact_name_id, tenant, trx);
    });

    return contact;
  } catch (error) {
    console.error('Error getting contact by email:', error);
    throw error;
  }
});

async function setInitialClientDefaultContact(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  contact: IContact,
): Promise<void> {
  const db = tenantDb(trx, tenant);
  // Lock the row so a concurrent properties save cannot be overwritten by this merge.
  const client = await db.table('clients').where({ client_id: clientId }).forUpdate().first('properties');
  if (!client) {
    throw new Error(`Client ${clientId} not found while setting its default contact`);
  }
  const properties = (client.properties ?? {}) as Record<string, unknown>;
  if (typeof properties.primary_contact_id === 'string' && properties.primary_contact_id) {
    return;
  }
  await db.table('clients').where({ client_id: clientId }).update({
    properties: JSON.stringify({
      ...properties,
      primary_contact_id: contact.contact_name_id,
      primary_contact_name: contact.full_name,
    }),
    updated_at: new Date().toISOString(),
  });
}

/**
 * Create a new contact for a client
 * @deprecated Use createOrFindContactByEmail instead for better duplicate handling
 */
export const createClientContact = withAuth(async (
  user,
  { tenant },
  {
    clientId,
    fullName,
    email,
    primaryEmailCanonicalType,
    primaryEmailCustomType,
    additionalEmailAddresses,
    phone = '',
    phoneNumbers,
    jobTitle = '',
    setAsClientDefault = false
  }: {
    clientId: string;
    fullName: string;
    email: string;
    primaryEmailCanonicalType?: CreateContactInput['primary_email_canonical_type'];
    primaryEmailCustomType?: CreateContactInput['primary_email_custom_type'];
    additionalEmailAddresses?: CreateContactInput['additional_email_addresses'];
    phone?: string;
    phoneNumbers?: CreateContactInput['phone_numbers'];
    jobTitle?: string;
    /**
     * Client creation flows: the first contact entered with a new client becomes
     * its default contact. A client that already has a default keeps it.
     */
    setAsClientDefault?: boolean;
  }
) => {
  try {
    const { knex } = await createTenantKnex();
    await assertMspPermission(user, 'contact', 'create', `Permission denied: ${await contactText('errors.contact.permissions.createContacts')}`, knex);
    if (setAsClientDefault) {
      await assertMspPermission(user, 'client', 'update', `Permission denied: ${await contactText('errors.contact.permissions.setClientDefaultContact')}`, knex);
    }

    const structural = await applyContactStructuralSchema(
      { full_name: fullName, email },
      { partial: false }
    );
    if (isStructuralFailure(structural)) {
      throw new Error(structural.error);
    }
    const normalizedEmail = structural.data.email ?? '';

    const resolvedPhoneNumbers = phoneNumbers ?? buildDefaultPhoneNumbers(phone);
    const phoneRowError = await validateContactPhoneRows(resolvedPhoneNumbers);
    if (phoneRowError) {
      throw new Error(phoneRowError);
    }

    const contact = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const created = await createContactAs(trx, {
        tenant,
        actor: user,
        input: {
          full_name: structural.data.full_name,
          email: normalizedEmail,
          primary_email_canonical_type: primaryEmailCanonicalType,
          primary_email_custom_type: primaryEmailCustomType,
          additional_email_addresses: additionalEmailAddresses ?? [],
          phone_numbers: resolvedPhoneNumbers,
          client_id: clientId,
          role: jobTitle,
        },
      });
      if (setAsClientDefault) {
        await setInitialClientDefaultContact(trx, tenant, clientId, created);
      }
      return created;
    });

    return contact;
  } catch (error) {
    console.error('Error creating client contact:', error);
    // An owned email is an expected answer, not a failure: return it so the caller can show who
    // owns the address, when this caller may read that contact. A thrown message never reaches the
    // screen (callers toast a fixed fallback), so a caller who may not read it gets main's throw below.
    const owned = await namedEmailOwnerMessage(error, { tenant, user, ownClientId: clientId });
    if (owned) return actionError(owned);
    if (error instanceof Error && error.message.startsWith('EMAIL_EXISTS:')) {
      throw await contactError('errors.contact.emailExists', 'EMAIL_EXISTS: ');
    }
    throw error;
  }
});

/**
 * Update contact's portal admin status
 */
export const updateContactPortalAdminStatus = withAuth(async (
  user,
  { tenant },
  contactId: string,
  isPortalAdmin: boolean
): Promise<{ success: boolean; error?: string }> => {
  try {
    const { knex } = await createTenantKnex();

    await withTransaction(knex, async (trx: Knex.Transaction) => {
      await resolveContactAndVerifyPermission(
        user,
        trx,
        tenant,
        contactId,
        'user',
        'update',
        `Permission denied: ${await contactText('errors.contact.permissions.updateClientUsers')}`
      );

      if (isPortalAdmin) {
        await assertContactIsNotSharedMailbox(trx, tenant, contactId, await contactText('errors.contact.sharedMailboxAdmin'));
      }

      // contacts.is_client_admin is only a switch while the contact has no
      // portal user: it is the invitation pre-seed that decides which role the
      // account is created with. Once the user exists the flag is a mirror of
      // their client 'Admin' role (alga-2026-0003347), and writing it here
      // would disagree with the roles until the next role change. The UI hides
      // the toggle in that state (ContactPortalTab); this is the action saying
      // the same thing to any other caller.
      const availability = await checkClientPortalContactAvailability(trx, tenant, contactId);

      if (availability === 'occupied') {
        throw await contactError('errors.contact.portalAdminRoleManaged');
      }

      const updated = await tenantScopedTable(trx, 'contacts', tenant)
        .where({ contact_name_id: contactId })
        .update({
          is_client_admin: isPortalAdmin,
          updated_at: new Date().toISOString()
        });

      if (updated === 0) {
        throw await contactError('errors.contact.notFound');
      }
    });

    return { success: true };
  } catch (error) {
    console.error('[contactActions.updateContactPortalAdminStatus]', error);
    return {
      success: false,
      error: await contactActionResultErrorFrom(
        error,
        await contactText('errors.contact.portalAdminUpdateFailed'),
      )
    };
  }
});

/**
 * Get user associated with a contact
 */
export const getUserByContactId = withAuth(async (
  user,
  { tenant },
  contactId: string
): Promise<{ user: any | null; error?: string }> => {
  try {
    const { knex } = await createTenantKnex();

    const userWithRoles = await withTransaction(knex, async (trx: Knex.Transaction) => {
      await resolveContactAndVerifyPermission(
        user,
        trx,
        tenant,
        contactId,
        'user',
        'read',
        `Permission denied: ${await contactText('errors.contact.permissions.viewClientUsers')}`
      );

      const foundUser = await tenantScopedTable(trx, 'users', tenant)
        .where({ contact_id: contactId, user_type: 'client' })
        .first();

      if (!foundUser) {
        return null;
      }

      const scopedDb = tenantDb(trx, tenant);
      const rolesQuery = scopedDb.table('user_roles')
        .select('roles.role_id', 'roles.role_name')
        .where({
          'user_roles.user_id': foundUser.user_id
        });
      scopedDb.tenantJoin(rolesQuery, 'roles', 'user_roles.role_id', 'roles.role_id');
      const roles = await rolesQuery;

      return {
        ...foundUser,
        roles: roles || []
      };
    });

    if (!userWithRoles) {
      return { user: null, error: undefined };
    }

    return { user: userWithRoles, error: undefined };
  } catch (error) {
    console.error('[contactActions.getUserByContactId]', error);
    return {
      user: null,
      error: await contactActionResultErrorFrom(error, await contactText('errors.contact.userLoadFailed'))
    };
  }
});

type VisibilityGroupListItem = {
  group_id: string;
  name: string;
  description: string | null;
  board_count: number;
  ticket_scope: 'client' | 'contact';
  asset_scope: 'client' | 'contact';
  project_scope: 'client' | 'contact';
  limits_portal_visibility: boolean;
  service_request_scope: 'client' | 'contact' | 'group';
};

type VisibilityGroupRow = Omit<VisibilityGroupListItem, 'board_count'>;

type VisibilityGroupActionError = ActionMessageError | ActionPermissionError;

function visibilityGroupActionErrorFrom(error: unknown): VisibilityGroupActionError | null {
  const localized = localizedContactActionError(error);
  if (localized) return localized;
  if (error instanceof Error) {
    const message = error.message;
    if (message.includes('Permission denied:')) {
      return permissionError(message);
    }
    if (message.startsWith('Validation error:')) {
      return actionError(message.replace(/^Validation error:\s*/, ''));
    }
    if (message === 'Cannot manage contacts for another client') {
      return permissionError('Permission denied: Cannot manage contacts for another client', 'msp/contacts:errors.contact.otherClient');
    }
    if (
      message === 'Contact not found' ||
      message === 'Contact is not associated with a client' ||
      message === 'Assigned visibility group is invalid for this contact'
    ) {
      return actionError(message);
    }
  }

  const dbError = error as { code?: string; column?: string; constraint?: string };
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required contact group field: ${dbError.column}.`,
          'msp/contacts:errors.contact.visibilityMissingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required contact group field.', 'msp/contacts:errors.contact.visibilityMissingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected contact, contact group, or board is no longer valid. Please refresh and try again.', 'msp/contacts:errors.contact.visibilityReferenceInvalid');
  }
  if (dbError?.code === '23505') {
    return actionError('A contact group with these details already exists for this client.', 'msp/contacts:errors.contact.visibilityDuplicate');
  }
  if (dbError?.code === '23514') {
    return actionError('Invalid contact group data provided. Please check the group details and selected boards.', 'msp/contacts:errors.contact.visibilityInvalidData');
  }

  return null;
}

async function resolveContactClientId(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string
): Promise<string> {
  const contact = await tenantScopedTable(trx, 'contacts', tenant)
    .where({ contact_name_id: contactId })
    .first('contact_name_id', 'client_id');

  if (!contact) {
    throw await contactError('errors.contact.notFound');
  }

  if (!contact.client_id) {
    throw await contactError('errors.contact.notAssociatedWithClient');
  }

  return contact.client_id;
}

async function getClientPortalAdminClientId(
  user: any,
  trx: Knex.Transaction,
  tenant: string
): Promise<string> {
  if (!isClientPortalUser(user) || !user.contact_id) {
    throw await contactError('errors.contact.portalAdminRequired', 'Permission denied: ');
  }

  const actorContact = await tenantScopedTable(trx, 'contacts', tenant)
    .where({
      contact_name_id: user.contact_id
    })
    .select('client_id', 'is_client_admin')
    .first();

  if (!actorContact?.is_client_admin || !actorContact.client_id) {
    throw await contactError('errors.contact.portalAdminRequired', 'Permission denied: ');
  }

  return actorContact.client_id;
}

async function resolveContactAndVerifyPermission(
  user: any,
  trx: Knex.Transaction,
  tenant: string,
  contactId: string,
  resource: string = 'contact',
  action: string = 'update',
  message?: string
): Promise<string> {
  message ??= `Permission denied: ${await contactText('errors.contact.permissions.updateContacts')}`;
  if (isMspUser(user)) {
    await assertMspPermission(user, resource, action, message, trx);
    // Same in-scope check getContactByContactNameId runs before a single-contact read:
    // an out-of-scope contact reads as not found, never leaking which rows exist.
    const scope = await createClientScopeContext(trx, tenant, user);
    if (!(await scope.permits('contact', contactId))) {
      throw await contactError('errors.contact.notFound');
    }
    return resolveContactClientId(trx, tenant, contactId);
  }

  if (!isClientPortalUser(user)) {
    throw new Error(message);
  }

  const actorClientId = await getClientPortalAdminClientId(user, trx, tenant);
  await assertMspOrClientPortalOwnClientPermission(
    user,
    tenant,
    actorClientId,
    resource,
    action,
    message,
    trx
  );

  const targetClientId = await resolveContactClientId(trx, tenant, contactId);
  if (targetClientId !== actorClientId) {
    throw await contactError('errors.contact.otherClient');
  }

  return targetClientId;
}

export const getClientPortalVisibilityGroupsForContact = withAuth(async (
  user,
  { tenant },
  contactId: string
): Promise<VisibilityGroupListItem[] | VisibilityGroupActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await resolveContactAndVerifyPermission(user, trx, tenant, contactId);

      const groups = await tenantScopedTable(trx, 'client_portal_visibility_groups', tenant)
        .where({ client_id: clientId })
        .select('group_id', 'name', 'description', 'ticket_scope', 'asset_scope', 'project_scope', 'limits_portal_visibility', 'service_request_scope')
        .orderBy('name') as VisibilityGroupRow[];

      const boardCounts = groups.length
        ? await tenantScopedTable(trx, 'client_portal_visibility_group_boards', tenant)
          .whereIn('group_id', groups.map((group) => group.group_id))
          .count('board_id as board_count')
          .select('group_id')
          .groupBy('group_id')
        : [];

      const boardCountRows = boardCounts as Array<{ group_id: string; board_count: string | number }>;
      const boardCountMap = new Map<string, number>(
        boardCountRows.map((row) => [
          row.group_id,
          Number(row.board_count)
        ])
      );

      return groups.map((group) => ({
        ...group,
        board_count: boardCountMap.get(group.group_id) || 0
      }));
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('[contactActions.getClientPortalVisibilityGroupsForContact]', error);
    throw error;
  }
});

/**
 * What moving this contact to another client removes: its location links and its contact groups.
 * Backs the confirmation shown before a client change is saved.
 */
export const getContactClientChangeImpact = withAuth(async (
  user,
  { tenant },
  contactId: string
): Promise<{ locationCount: number; groups: ContactGroupSummary[] }> => {
  const { knex: db } = await createTenantKnex();
  await assertMspPermission(user, 'contact', 'read', `Permission denied: ${await contactText('errors.contact.permissions.readContacts')}`, db);

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const none = { locationCount: 0, groups: [] };
    const scope = await createClientScopeContext(trx, tenant, user);
    if (!contactId || !(await scope.permits('contact', contactId))) return none;
    const contact = await tenantScopedTable(trx, 'contacts', tenant)
      .where({ contact_name_id: contactId })
      .first('contact_name_id', 'client_id');
    if (!contact) return none;
    return {
      locationCount: await readContactLocationCount(trx, tenant, contactId),
      groups: (await listGroupsForContacts(trx, tenant, [contact])).get(contactId) ?? [],
    };
  });
});

/** Number of people (transitively) reporting to this contact; drives the portal tab's "also sees" note. */
export const getContactReportCount = withAuth(async (
  user,
  { tenant },
  contactId: string
): Promise<number | VisibilityGroupActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await resolveContactAndVerifyPermission(user, trx, tenant, contactId);

      const edges = await tenantScopedTable(trx, 'contacts', tenant)
        .where({ client_id: clientId })
        .whereNotNull('manager_contact_id')
        .select('contact_name_id', 'manager_contact_id') as Array<{ contact_name_id: string; manager_contact_id: string | null }>;

      return collectReportContactIds(edges, contactId).size;
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('[contactActions.getContactReportCount]', error);
    throw error;
  }
});

/**
 * The groups the contact is in now. The portal tab reloads this instead of keeping its own idea of
 * them, so a change made elsewhere shows.
 */
export const getContactGroupIdsForContact = withAuth(async (
  user,
  { tenant },
  contactId: string
): Promise<{ group_ids: string[] } | VisibilityGroupActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await resolveContactAndVerifyPermission(user, trx, tenant, contactId);
      const groups = (await listGroupsForContacts(trx, tenant, [{ contact_name_id: contactId, client_id: clientId }])).get(contactId) ?? [];
      return { group_ids: groups.map((group) => group.group_id) };
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('[contactActions.getContactGroupIdsForContact]', error);
    throw error;
  }
});

/** Makes `groupIds` the contact's whole set of groups; all of them must belong to the contact's client. */
export const setContactGroupsForContact = withAuth(async (
  user,
  { tenant },
  contactId: string,
  groupIds: string[]
): Promise<void | VisibilityGroupActionError> => {
  const { knex } = await createTenantKnex();

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await resolveContactAndVerifyPermission(user, trx, tenant, contactId);
      try {
        await replaceContactGroups(trx, tenant, { contactId, groupIds, createdBy: user.user_id });
      } catch (error) {
        if (!isContactGroupMembershipError(error)) throw error;
        throw await contactError(error.code === 'GROUP_NOT_FOUND' ? 'errors.contact.assignedGroupInvalid' : 'errors.contact.notFound');
      }
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});
