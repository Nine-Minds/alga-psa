import type { Knex } from 'knex';
import { z } from 'zod';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { tenantDb } from '@alga-psa/db';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import {
  RecordsExportRefusedError,
  recordsExportBatches,
  recordsExportFileNamePart,
  type RecordsExportDefinition,
} from '@alga-psa/shared/lib/recordsExport/definition';
import { createTagTextReader } from '@alga-psa/tags/lib/tagTexts';
import type { IContact, IUserWithRoles } from '@alga-psa/types';
import { formatContactCsvAdditionalEmailAddresses, formatContactCsvPrimaryEmailType } from '../contactCsvEmailFields';
import type { ContactListFilters } from '../contactListQuery';
import {
  contactListQuery,
  contactListSortKey,
  contactSortValue,
  getDefaultPhoneNumber,
  matchContactListIdentities,
  searchContactIds,
  type ContactListIdentity,
} from '../contactListRead';
import { attachContactLocations } from '../contactLocations';

const COLUMNS = [
  'full_name', 'email', 'primary_email_type', 'additional_email_addresses', 'phone_number', 'client', 'role', 'notes', 'tags',
  'work_arrangement', 'locations', 'primary_location',
] as const;

const filtersSchema = z.object({
  status: z.enum(['active', 'inactive', 'all']),
  sortBy: z.string().max(100).default('full_name').transform(contactListSortKey),
  sortDirection: z.enum(['asc', 'desc']).default('asc'),
  search: z.string().max(1000).optional(),
  tags: z.array(z.string()).max(1000).optional(),
  clientIds: z.array(z.string()).max(100).optional(),
});

interface Params {
  filters: ContactListFilters;
  /** Set for the contact list of one client. */
  clientId?: string;
  clientName?: string;
}

/** Undefined when the person may not see the client. */
async function readableClientName(knex: Knex, tenant: string, user: IUserWithRoles, clientId: string): Promise<string | undefined> {
  if (!await hasPermission(user, 'client', 'read', knex)
    || !await (await createClientScopeContext(knex, tenant, user)).permits('client', clientId)) return undefined;
  return (await tenantDb(knex, tenant).table('clients').where({ client_id: clientId }).first('client_name'))?.client_name;
}

/** One line of the file, in the columns the contact import reads back. */
export function contactExportRow(contact: IContact, tags = ''): Record<(typeof COLUMNS)[number], string> {
  const locations = contact.locations ?? [];
  return {
    full_name: contact.full_name || '',
    email: contact.email || '',
    primary_email_type: formatContactCsvPrimaryEmailType(contact),
    additional_email_addresses: formatContactCsvAdditionalEmailAddresses(contact.additional_email_addresses),
    phone_number: getDefaultPhoneNumber(contact),
    client: typeof contact.client_name === 'string' ? contact.client_name : '',
    role: contact.role || '',
    notes: contact.notes || '',
    tags,
    work_arrangement: contact.work_arrangement || '',
    // Semicolon-separated so a location name may contain a comma; import reads the same form.
    locations: locations.map((location) => location.location_name ?? '').filter(Boolean).join('; '),
    primary_location: locations.find((location) => location.is_primary)?.location_name || '',
  };
}

/** The contacts of one batch as the list shows them, in the order of the ids. */
async function loadContacts(trx: Knex.Transaction, tenant: string, ids: string[]): Promise<IContact[]> {
  const db = tenantDb(trx, tenant);
  const rows: IContact[] = await db.table('contacts').whereIn('contact_name_id', ids);
  const clientIds = [...new Set(rows.flatMap((contact) => contact.client_id ?? []))];
  const clients: Array<{ client_id: string; client_name: string }> = clientIds.length
    ? await db.table('clients').whereIn('client_id', clientIds).select('client_id', 'client_name') : [];
  const clientNames = new Map(clients.map((client) => [client.client_id, client.client_name]));
  const named = rows.map((contact) => ({ ...contact, client_name: contact.client_id ? clientNames.get(contact.client_id) ?? null : null }));
  const hydrated = await ContactModel.hydrateContactsWithPhoneNumbers(named as any[], tenant, trx);
  const contacts = await attachContactLocations(trx, tenant, hydrated as IContact[], (contact) => contact.contact_name_id) as IContact[];
  const byId = new Map(contacts.map((contact) => [contact.contact_name_id, contact]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/** The ids of the contacts on the list, in its order. */
async function orderedContactIds(
  trx: Knex.Transaction, tenant: string, user: IUserWithRoles, { search, ...filters }: ContactListFilters,
): Promise<string[]> {
  const list = await contactListQuery(trx, tenant, user, filters);
  if (!list) return [];
  const searchText = search?.trim();
  const contacts: ContactListIdentity[] = searchText
    ? await matchContactListIdentities(trx, tenant, list.query, searchText,
      searchContactIds(trx, tenant, user, searchText).then((ids) => new Set(ids)))
    : await list.query.select('contact_name_id', 'full_name');

  // Compared in TypeScript, as the list does. Every order but the default one needs more than the name.
  const keys: Array<{ id: string; key: string }> = [];
  if (filters.sortBy === 'full_name') {
    for (const contact of contacts) keys.push({ id: contact.contact_name_id, key: contact.full_name ?? '' });
  } else {
    for await (const batch of recordsExportBatches(contacts.map((contact) => contact.contact_name_id), (ids) => loadContacts(trx, tenant, ids))) {
      for (const contact of batch) keys.push({ id: contact.contact_name_id, key: contactSortValue(contact, filters.sortBy) });
    }
  }
  const direction = filters.sortDirection === 'desc' ? -1 : 1;
  return keys.sort((left, right) => left.key.localeCompare(right.key) * direction).map(({ id }) => id);
}

/** The contacts the filters of the list show, of one client when its own contact list asks. */
export const contactListExport: RecordsExportDefinition = {
  source: 'contacts',
  origin: 'list',
  resource: 'contact',
  formats: ['csv'],
  parseParams(raw) {
    const params = z.object({ filters: filtersSchema, clientId: z.guid().optional() }).safeParse(raw);
    if (!params.success) throw new RecordsExportRefusedError('INVALID', 'The contact filters are not valid.');
    const { filters, clientId } = params.data;
    return clientId ? { clientId, filters: { ...filters, clientIds: [clientId] } } : { filters };
  },
  fileName: (params) => ['contacts', recordsExportFileNamePart((params as unknown as Params).clientName ?? '')].filter(Boolean).join('-'),
  subject(params) {
    const { clientId, clientName } = params as unknown as Params;
    return clientId ? { id: clientId, name: clientName ?? null } : null;
  },
  async prepare(knex, tenant, user, params) {
    const { clientId } = params as unknown as Params;
    return clientId ? { ...params, clientName: await readableClientName(knex, tenant, user, clientId) } : params;
  },
  async open({ trx, tenant, user, params }) {
    const ids = await orderedContactIds(trx, tenant, user, params.filters as ContactListFilters);
    const readTags = await createTagTextReader(trx, tenant, user, 'contact');
    return {
      columns: COLUMNS.map((key) => ({ key, header: key })),
      rows: recordsExportBatches(ids, async (batch) => {
        const contacts = await loadContacts(trx, tenant, batch);
        const tags = await readTags(batch);
        return contacts.map((contact) => contactExportRow(contact, tags.get(contact.contact_name_id)));
      }),
    };
  },
};
