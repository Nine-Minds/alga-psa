import { tenantDb } from '@alga-psa/db';
import { RecordsImportRowError, type RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import type { RecordsImportRowContext, RecordsImportRowImporter } from '@alga-psa/shared/lib/recordsImport/definition';
import { updateContactAs } from '@alga-psa/shared/models/contactMutationCommands';
import { RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';
import { assertContactCreateAllowed, createContactAs, isContactEmailInUseError } from '@alga-psa/shared/models/contactCreateCommand';
import { ContactModel, type CreateContactInput, type UpdateContactInput } from '@alga-psa/shared/models/contactModel';
import { writeTagCell } from '@alga-psa/tags/lib/tagWriteCore';
import { CONTACT_WORK_ARRANGEMENTS, type ContactEmailAddressInput, type ContactLocationInput, type IContact } from '@alga-psa/types';
import { isContactLocationClientMismatch, replaceContactLocations } from '../../models/contactLocation';
import { isValidContactCsvEmailValue, normalizeContactCsvEmailList, normalizeContactCsvEmailValue } from '../contactCsvEmailFields';
import type { ContactCsvImportData } from '../contactCsvImportPayload';
import { buildDefaultPhoneNumbers, normalizeContactPhoneRows } from '../contactPhoneRows';
import {
  ROW_NOT_PERMITTED,
  TAGS_NOT_PERMITTED,
  TAGS_NOT_SAVED,
  createRowAccess,
  findClientsByName,
  isPermissionDenied,
  refuseRow,
  type RowAccess,
} from '@alga-psa/shared/lib/recordsImport/rowAccess';

/** The client is named as in the CSV, and resolved within what the importing user may see. */
type ContactRow = ContactCsvImportData & { client?: string };

const contactMessage = (key: string, text: string, params?: RecordsImportMessage['params']): RecordsImportMessage => ({
  text,
  key: `msp/contacts:errors.contact.${key}`,
  ...(params ? { params } : {}),
});

const fail = (key: string, text: string, params?: RecordsImportMessage['params']): never => {
  throw new RecordsImportRowError(contactMessage(key, text, params));
};

const EMAIL_REQUIRED: RecordsImportMessage = {
  text: 'Email is required',
  key: 'msp/contacts:contactsImportDialog.errors.emailRequired',
};

const EMAIL_IN_USE = contactMessage('emailInUse', 'This email address is already in use');

function optionalText(value: string | null | undefined): string | undefined {
  return value?.trim() || undefined;
}

/** Cells the preview lets through and the contact model refuses, in English only. */
function assertModelAccepts(row: ContactRow): void {
  if (row.work_arrangement && !CONTACT_WORK_ARRANGEMENTS.includes(row.work_arrangement)) {
    fail('importWorkArrangementInvalid', "Work arrangement must be 'on_site', 'hybrid' or 'remote'");
  }
  const labels = new Set<string>();
  for (const { custom_type } of row.additional_email_addresses ?? []) {
    const label = custom_type?.trim().replace(/\s+/g, ' ');
    if (!label) continue;
    if (labels.has(label.toLowerCase())) {
      fail('importEmailLabelRepeated', `The email label "${label}" is used more than once in this row`, { label });
    }
    labels.add(label.toLowerCase());
  }
}

/**
 * The client the row names. A name that matches nothing imports the contact without a client, as it always
 * has. A user limited to some clients gets one answer for a client that is hidden and one that is missing.
 */
async function resolveClientId({ trx, tenant }: RecordsImportRowContext, access: RowAccess, row: ContactRow): Promise<string | null> {
  if (!row.client_id && !row.client) return null;
  const missing = () => fail('importClientMissing', `Client not found for contact: ${row.full_name}`, { name: row.full_name! });
  if (!await access.can('client', 'read')) return missing();

  const db = tenantDb(trx, tenant);
  const matches: Array<{ client_id: string }> = row.client_id
    ? await db.table('clients').where({ client_id: row.client_id }).select('client_id')
    : await findClientsByName(db, row.client!);
  const visible: string[] = [];
  for (const { client_id } of matches) if (await access.scope.permits('client', client_id)) visible.push(client_id);
  if (visible.length === 1) return visible[0];
  if (visible.length > 1) {
    return fail('importClientAmbiguous', `Several clients are named ${row.client} with different capitals`, { name: row.client! });
  }
  if (row.client_id || (await access.scope.narrowing('client')).narrowed) return missing();
  return null;
}

/** The contact this row is about: by any of its email addresses, then by name within the same client. */
async function findExisting(
  context: RecordsImportRowContext,
  access: RowAccess,
  row: ContactRow,
  clientId: string | null,
  emails: string[],
): Promise<{ contact: IContact; by: 'email' | 'name' } | null> {
  const { trx, tenant, user } = context;
  const db = tenantDb(trx, tenant);
  if (emails.length > 0) {
    const primary = await db.table('contacts').whereIn('email', emails).pluck<string[]>('contact_name_id');
    const additional = await db.table('contact_additional_email_addresses')
      .whereIn('normalized_email_address', emails).pluck<string[]>('contact_name_id');
    const ids = [...new Set([...primary, ...additional])];
    for (const id of ids) {
      if (await access.scope.permits('contact', id)) continue;
      // Whoever may not create here is not even told that the address is taken.
      await assertContactCreateAllowed(trx, { tenant, actor: user, clientId: clientId ?? undefined });
      throw new RecordsImportRowError(EMAIL_IN_USE);
    }
    if (ids.length > 1) fail('importMultipleMatches', 'Imported email addresses match multiple existing contacts');
    if (ids.length === 1) {
      const contact = await ContactModel.getContactById(ids[0], tenant, trx);
      if (contact) return { contact, by: 'email' };
    }
  }

  const match = await db.table('contacts')
    .where({ full_name: row.full_name!.trim(), client_id: clientId })
    .orderBy('created_at').orderBy('contact_name_id')
    .first<{ contact_name_id: string } | undefined>('contact_name_id');
  if (!match) return null;
  if (!await access.scope.permits('contact', match.contact_name_id)) refuseRow();
  const contact = await ContactModel.getContactById(match.contact_name_id, tenant, trx);
  return contact ? { contact, by: 'name' } : null;
}

/**
 * CSV carries location names, resolved against the contact's own client. An unknown name fails the row and
 * names the location: a quietly dropped site is the data loss this feature exists to prevent.
 */
async function resolveLocations(
  { trx, tenant }: RecordsImportRowContext,
  access: RowAccess,
  row: ContactRow,
  clientId: string | null | undefined,
): Promise<ContactLocationInput[] | undefined> {
  if (row.location_names === undefined) return undefined;
  if (row.location_names.length === 0) return [];
  const name = row.full_name!.trim();
  if (!clientId) return fail('importLocationNoClient', `Cannot import ${name}: locations need a client on the same row`, { name });
  if (!await access.scope.permits('client', clientId)) refuseRow();

  const locations = await tenantDb(trx, tenant).table('client_locations').where({ client_id: clientId })
    .select('location_id', 'location_name') as Array<{ location_id: string; location_name: string | null }>;
  const key = (value: string | null | undefined) => (value ?? '').trim().toLowerCase();
  const byName = new Map(locations.map((location) => [key(location.location_name), location.location_id]));
  return row.location_names.map((location) => ({
    location_id: byName.get(key(location)) ?? fail(
      'importLocationUnknown',
      `Cannot import ${name}: the location "${location}" does not exist for that client`,
      { name, location },
    ),
    is_primary: Boolean(row.primary_location_name) && key(location) === key(row.primary_location_name),
  }));
}

/** Changing the primary email keeps the contact's other addresses, and promotes one it already has. */
function additionalEmailsForUpdate(row: ContactRow, existing: IContact): ContactEmailAddressInput[] | undefined {
  const primary = normalizeContactCsvEmailValue(row.email);
  const currentPrimary = existing.email?.toLowerCase();
  if (!primary || primary === currentPrimary) return row.additional_email_addresses;

  const stored = (existing.additional_email_addresses ?? []).map((email): ContactEmailAddressInput => ({
    email_address: email.email_address,
    canonical_type: email.canonical_type ?? null,
    custom_type: email.custom_type ?? null,
    display_order: email.display_order,
  }));
  const isPrimary = (email: ContactEmailAddressInput) => normalizeContactCsvEmailValue(email.email_address) === primary;
  const kept = (row.additional_email_addresses ?? stored)
    .filter((email) => normalizeContactCsvEmailValue(email.email_address) !== currentPrimary);
  const promoted = kept.some(isPrimary) ? undefined : stored.find(isPrimary);
  return [...kept, ...(promoted ? [promoted] : [])].map((email, index) => ({ ...email, display_order: index }));
}

async function updateContact(
  { trx, tenant, user }: RecordsImportRowContext,
  existing: IContact,
  row: ContactRow,
  values: { clientId: string | null; phoneNumbers?: CreateContactInput['phone_numbers']; locations?: ContactLocationInput[] },
): Promise<IContact> {
  const contactId = existing.contact_name_id;
  const locationInput = values.locations;
  return updateContactAs(trx, {
    tenant, user, contactId, expectedClientId: existing.client_id ?? null, source: 'records_import',
    destination: values.clientId ? { clientId: values.clientId } : undefined,
    updatedFieldKeys: [
      'full_name', 'email', 'phone_numbers', 'client_id', 'is_inactive', 'role', 'notes',
      'work_arrangement', 'primary_email_canonical_type', 'primary_email_custom_type', 'additional_email_addresses',
    ],
    applyLocations: locationInput === undefined ? undefined : () =>
      replaceContactLocations(trx, tenant, contactId, locationInput, { createdBy: user.user_id }),
    prepare: (before) => {
      const update: UpdateContactInput = {
        full_name: row.full_name!.trim(),
        email: row.email ?? before.email ?? undefined,
        phone_numbers: values.phoneNumbers ?? before.phone_numbers,
        client_id: values.clientId || undefined,
        is_inactive: row.is_inactive ?? undefined,
        role: optionalText(row.role) ?? before.role ?? undefined,
        notes: optionalText(row.notes) ?? before.notes ?? undefined,
        // A mapped but blank cell clears the arrangement (null); an unmapped column leaves it alone.
        work_arrangement: row.work_arrangement === undefined ? undefined : (row.work_arrangement || null),
      };
      if (row.primary_email_canonical_type !== undefined || row.primary_email_custom_type !== undefined) {
        update.primary_email_canonical_type = row.primary_email_canonical_type ?? null;
        update.primary_email_custom_type = row.primary_email_custom_type ?? null;
      }
      const additional = additionalEmailsForUpdate(row, before);
      if (additional !== undefined) update.additional_email_addresses = additional;
      return update;
    },
  });
}

async function createContact(
  { trx, tenant, user }: RecordsImportRowContext,
  row: ContactRow,
  values: { clientId: string | null; phoneNumbers?: CreateContactInput['phone_numbers']; locations?: ContactLocationInput[] },
): Promise<IContact> {
  const saved = await createContactAs(trx, {
    tenant,
    actor: user,
    input: {
      full_name: row.full_name!.trim(),
      email: row.email || '',
      primary_email_canonical_type: row.primary_email_canonical_type,
      primary_email_custom_type: row.primary_email_custom_type,
      additional_email_addresses: row.additional_email_addresses,
      phone_numbers: values.phoneNumbers ?? [],
      client_id: values.clientId || undefined,
      is_inactive: row.is_inactive || false,
      role: optionalText(row.role),
      notes: optionalText(row.notes),
      work_arrangement: row.work_arrangement ?? null,
    },
  });
  if (values.locations !== undefined) {
    await replaceContactLocations(trx, tenant, saved.contact_name_id, values.locations, { createdBy: user.user_id });
  }
  return saved;
}

export function createContactRowImporter(): RecordsImportRowImporter {
  return {
    async importRow(context, payload) {
      const { trx, tenant, user } = context;
      const updateExisting = context.existing === 'update';
      const row = { ...payload } as ContactRow;
      if (!row.full_name?.trim()) fail('fullNameRequired', 'Full name is required');
      row.email = normalizeContactCsvEmailValue(row.email) ?? undefined;
      if (row.email && !isValidContactCsvEmailValue(row.email)) {
        fail('importEmailInvalid', `Invalid email format for contact: ${row.full_name}`, { name: row.full_name! });
      }
      assertModelAccepts(row);

      const access = await createRowAccess(context);
      const clientId = await resolveClientId(context, access, row);
      const emails = normalizeContactCsvEmailList([
        row.email,
        ...(row.additional_email_addresses ?? []).map((email) => email.email_address),
      ]);
      const match = await findExisting(context, access, row, clientId, emails);

      if (match && !updateExisting) {
        // A match without "update existing" is a failed create, so the right to create here comes first.
        await assertContactCreateAllowed(trx, { tenant, actor: user, clientId: clientId ?? undefined });
        const value = (match.by === 'email' ? emails[0] : row.full_name) ?? '';
        return {
          outcome: 'skipped',
          message: match.by === 'email'
            ? contactMessage('importDuplicateEmail', `Contact with this email already exists: ${value}`, { value })
            : contactMessage('importDuplicateName', `Contact with this name already exists: ${value}`, { value }),
        };
      }
      const existing = match?.contact;
      if (existing) {
        if (!await access.can('contact', 'update')) refuseRow();
        const current = existing.client_id ?? null;
        await access.assertWritable('contact', existing.contact_name_id, [current, clientId ?? current]);
      }

      const phoneNumbers = (row.phone_numbers as CreateContactInput['phone_numbers'])
        ?? (row.phone_number !== undefined ? buildDefaultPhoneNumbers(row.phone_number) : existing ? undefined : []);
      const problem = normalizeContactPhoneRows(phoneNumbers, existing?.phone_numbers);
      if (problem) {
        fail(problem.key, `Phone ${problem.index}: ${{
          phoneExtensionInvalid: 'Please enter a valid phone extension',
          phoneNumberInvalid: 'Please enter a valid phone number',
          phoneCountryRequired: 'Include the country calling code, starting with +',
        }[problem.key]}`, { index: problem.index });
      }

      const locations = await resolveLocations(context, access, row, clientId ?? existing?.client_id);
      if (!existing && !row.email) throw new RecordsImportRowError(EMAIL_REQUIRED);
      const values = { clientId, phoneNumbers, locations };
      const saved = existing
        ? await updateContact(context, existing, row, values)
        : await createContact(context, row, values);

      // A blank Tags cell is "no opinion": it neither clears nor writes tags.
      const warnings: RecordsImportMessage[] = [];
      if (typeof row.tags === 'string' && row.tags.trim()) {
        const target = { tenant, user, entityId: saved.contact_name_id, entityType: 'contact' as const };
        try {
          if (!await writeTagCell(trx, target, row.tags, existing ? 'replace' : 'add')) warnings.push(TAGS_NOT_SAVED);
        } catch (error) {
          if (isPermissionDenied(error)) throw new RecordsImportRowError(TAGS_NOT_PERMITTED);
          throw error;
        }
      }

      return {
        outcome: existing ? 'updated' : 'created',
        message: existing
          ? { text: 'Contact updated successfully', key: 'msp/contacts:messages.success.updated' }
          : { text: 'Contact created successfully', key: 'msp/contacts:messages.success.created' },
        warnings,
        recordId: saved.contact_name_id,
      };
    },

    describeError(error) {
      if (error instanceof RecordsImportRowError) return error.detail;
      if (isContactEmailInUseError(error)) return EMAIL_IN_USE;
      if (isPermissionDenied(error) || error instanceof RecordMutationNotFoundError) return ROW_NOT_PERMITTED;
      if (isContactLocationClientMismatch(error)) {
        return contactMessage('locationClientMismatch', 'That location belongs to another client.');
      }
      const text = error instanceof Error ? error.message : '';
      if (text.startsWith('EMAIL_EXISTS:')) return EMAIL_IN_USE;
      const { code } = (error ?? {}) as { code?: string };
      if (code === '23505') return EMAIL_IN_USE;
      // The model's own sentences are English and name fields by path. The ones a file can cause are caught earlier.
      if (/^(VALIDATION_ERROR|FOREIGN_KEY_ERROR):/.test(text) || code?.startsWith('22') || code?.startsWith('23')) {
        return contactMessage('importRowFailed', 'Could not import this contact. Check required fields and client references.');
      }
      return null;
    },
  };
}
