/**
 * Which contacts a list holds and in what order: status, clients, tags, search and what the reader may see. The list,
 * its print and its export all read through this file. Not a server action: the caller passes the user, and the
 * background worker loads it too.
 */
import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { tenantDb } from '@alga-psa/db';
import type { IClient, IContact, IUserWithRoles } from '@alga-psa/types';
import type { ContactListFilters } from './contactListQuery';
import { contactLocationSortKey } from './contactLocationDisplay';
import { phoneSearchDigits } from './contactSearchMatch';
import { buildContactListSearchQuery } from './listSearchSql';

type ContactReader = Pick<IUserWithRoles, 'user_id'> & { user_type?: string | null };

function tenantScopedTable<Row extends object = Record<string, any>>(
  trx: Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(trx, tenant).table<Row>(table);
}

async function mayRead(trx: Knex.Transaction, user: ContactReader, resource: string): Promise<boolean> {
  return user.user_type === 'internal' && hasPermission(user as IUserWithRoles, resource, 'read', trx);
}

const CONTACT_SORT_KEYS = ['full_name', 'created_at', 'email', 'client_name', 'phone_number', 'primaryLocation'];

export function contactListSortKey(sortBy: string): string {
  return CONTACT_SORT_KEYS.includes(sortBy) ? sortBy : 'full_name';
}

const CONTACT_SORT_COLUMNS_ALIASED = {
  full_name: 'full_name',
  created_at: 'created_at',
  email: 'email',
  phone_number: 'created_at'
} as const;

export function getDefaultPhoneNumber(contact: Pick<IContact, 'default_phone_number' | 'phone_numbers'>): string {
  return contact.default_phone_number
    || contact.phone_numbers.find((phoneNumber) => phoneNumber.is_default)?.phone_number
    || '';
}

/** Sorts in TypeScript, for the columns whose value is not a column of `contacts`. */
const CONTACT_SORT_VALUE: Record<string, (contact: IContact) => string> = {
  phone_number: getDefaultPhoneNumber,
  // The Location column: primary location name, then 'Remote', with the unlinked last.
  primaryLocation: contactLocationSortKey,
};

export function contactSortValue(contact: IContact, sortBy: string): string {
  return CONTACT_SORT_VALUE[sortBy]?.(contact) ?? String((contact as any)[sortBy] ?? '');
}

export function sortContacts(contacts: IContact[], sortBy: string, sortDirection: 'asc' | 'desc'): IContact[] {
  const direction = sortDirection === 'desc' ? -1 : 1;
  return [...contacts].sort((left, right) => contactSortValue(left, sortBy).localeCompare(contactSortValue(right, sortBy)) * direction);
}

const CLIENT_ID_SHAPE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_CONTACT_LIST_CLIENTS = 100;

/**
 * Distinct, capped client ids that are safe to bind to a uuid column. A filter left with
 * no usable id matches nothing rather than silently listing every contact.
 */
function contactListClientIds(clientIds: string[]): string[] {
  return Array.from(new Set(clientIds.filter((id) => CLIENT_ID_SHAPE.test(id))))
    .slice(0, MAX_CONTACT_LIST_CLIENTS);
}

/**
 * The contacts of a list before its search text, in database order. Null when they are filtered by tag and the reader
 * may not read tags: such a list is empty. In an object, because awaiting a query builder runs it.
 */
export async function contactListQuery(
  trx: Knex.Transaction,
  tenant: string,
  user: ContactReader,
  { status, sortBy, sortDirection, tags, clientIds }: Omit<ContactListFilters, 'search'>,
): Promise<{ query: Knex.QueryBuilder } | null> {
  const dbSortBy = sortBy === 'client_name'
    ? 'full_name'
    : CONTACT_SORT_COLUMNS_ALIASED[sortBy as keyof typeof CONTACT_SORT_COLUMNS_ALIASED] || 'full_name';

  const contactScope = await (await createClientScopeContext(trx, tenant, user as IUserWithRoles)).narrowing('contact', 'contacts');
  const scopedContacts = contactScope.apply(tenantScopedTable(trx, 'contacts', tenant))
    .modify(function (queryBuilder: Knex.QueryBuilder) {
      if (status !== 'all') {
        queryBuilder.where('is_inactive', status === 'inactive');
      }
      if (clientIds?.length) {
        queryBuilder.whereIn('contacts.client_id', contactListClientIds(clientIds));
      }
    })
    .orderBy(dbSortBy, sortDirection)
    .orderBy('contact_name_id', 'asc');

  if (tags?.length) {
    if (!await mayRead(trx, user, 'tag')) return null;
    const scopedDb = tenantDb(trx, tenant);
    const taggedContacts = scopedDb.table('tag_mappings as tm').select('tm.tagged_id');
    scopedDb.tenantJoin(taggedContacts, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
    taggedContacts.where('tm.tagged_type', 'contact').whereIn('td.tag_text', tags);
    scopedContacts.whereIn('contacts.contact_name_id', taggedContacts);
  }
  return { query: scopedContacts };
}

/** The contacts the search index finds, by what the reader may open. */
export async function searchContactIds(
  trx: Knex.Transaction,
  tenant: string,
  user: ContactReader,
  query: string,
): Promise<string[]> {
  const rawSearch = query.replace(/\s+/g, ' ').trim();
  if (!rawSearch) return [];

  const permissions = ['contact:read'];
  for (const resource of ['document', 'interaction']) {
    if (await mayRead(trx, user, resource)) permissions.push(`${resource}:read`);
  }

  const { sql, bindings } = buildContactListSearchQuery(trx, tenant, rawSearch, permissions, user.user_id);
  const result = await trx.raw<{ rows: Array<{ contact_id: string }> }>(sql, bindings);
  const matchedIds = result.rows.map((row) => row.contact_id);

  // The search legs are raw SQL; the matched ids are intersected with the in-scope contacts in SQL.
  const narrowing = await (await createClientScopeContext(trx, tenant, user as IUserWithRoles)).narrowing('contact', 'contacts');
  if (!narrowing.narrowed || matchedIds.length === 0) return matchedIds;
  const inScope = await narrowing
    .apply(tenantDb(trx, tenant).table('contacts').whereIn('contacts.contact_name_id', matchedIds))
    .select<Array<{ contact_name_id: string }>>('contacts.contact_name_id');
  const allowed = new Set(inScope.map((row) => row.contact_name_id));
  return matchedIds.filter((id) => allowed.has(id));
}

export type ContactListIdentity = Pick<IContact, 'contact_name_id' | 'full_name'>;

export async function matchContactListIdentities(
  trx: Knex.Transaction,
  tenant: string,
  scopedContacts: Knex.QueryBuilder,
  search: string,
  indexedMatches: Promise<Set<string>>,
): Promise<ContactListIdentity[]> {
  const needle = search.toLowerCase();
  const digits = phoneSearchDigits(search);
  const [contacts, clients, additionalEmails, phones, matches] = await Promise.all([
    scopedContacts.clone().select<Array<Pick<IContact, 'contact_name_id' | 'full_name' | 'email' | 'notes' | 'client_id'>>>(
      ['contact_name_id', 'full_name', 'email', 'notes', 'client_id'],
    ),
    tenantScopedTable(trx, 'clients', tenant).select<Array<Pick<IClient, 'client_id' | 'client_name'>>>(
      ['client_id', 'client_name'],
    ),
    tenantScopedTable(trx, 'contact_additional_email_addresses', tenant)
      .select<Array<{ contact_name_id: string; email_address: string }>>(['contact_name_id', 'email_address']),
    digits ? tenantScopedTable(trx, 'contact_phone_numbers', tenant)
      .distinct<Array<{ contact_name_id: string }>>(['contact_name_id'])
      .whereRaw("strpos(regexp_replace(phone_number, '[^0-9]+', '', 'g'), ?) > 0", [digits]) : [],
    indexedMatches,
  ]);

  const matchingClients = new Set(clients.filter((client) => client.client_name.toLowerCase().includes(needle))
    .map((client) => client.client_id));
  for (const { contact_name_id, email_address } of additionalEmails) {
    if (email_address.toLowerCase().includes(needle)) matches.add(contact_name_id);
  }
  for (const { contact_name_id } of phones) matches.add(contact_name_id);
  return contacts.filter((contact) => matches.has(contact.contact_name_id)
    || contact.full_name.toLowerCase().includes(needle)
    || contact.email?.toLowerCase().includes(needle)
    || contact.notes?.toLowerCase().includes(needle)
    || (contact.client_id && matchingClients.has(contact.client_id)));
}
