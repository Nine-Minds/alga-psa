'use server'

import type { IClient, IClientWithLocation, IContact, IInteraction, IUserWithRoles } from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { projectClientForSubject, projectClientsForSubject } from '@alga-psa/auth/lib/clientBillingProjection';
import { Knex } from 'knex';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { describeContactEmailConflict, isEmailOwnershipError } from '@alga-psa/shared/models/contactEmailOwnership';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { isConflictClientVisible } from '../lib/contactEmailConflict';
import { findOrCreateContactAs, type ContactCreateActor } from '@alga-psa/shared/models/contactCreateCommand';
import {
  getClientLogoUrl,
  getClientLogoUrlsBatch,
  getContactAvatarUrlsBatch,
  getEntityImageUrl,
} from '@alga-psa/formatting/avatarUtils';
import { hasPermissionAsync } from '../lib/authHelpers';
import { withClientSinceDateString } from '../lib/clientSince';
import { attachDisplayTags } from '../lib/displayTags';
import { attachContactLocations } from '../lib/contactLocations';
import { contactLocationSortKey } from '../lib/contactLocationDisplay';
import InteractionModel from '../models/interactions';
import { resolveInteractionReadScope } from '../lib/interactionAuthorizationSql';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { buildContactListSearchQuery } from '../lib/listSearchSql';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import {
  groupContactTags,
  matchesContactListText,
  type ContactListFilters,
  type ContactListPage,
  type ContactListQuery,
} from '../lib/contactListQuery';
import { loadListTagMappings } from '../lib/listTagSeed';
import { phoneSearchDigits } from '../lib/contactSearchMatch';

type QueryActionUser = {
  user_id: string;
  tenant?: string;
  user_type?: string | null;
  clientId?: string | null;
  contact_id?: string | null;
};

type DbConnection = Knex | Knex.Transaction;
type QueryActionError = ActionMessageError | ActionPermissionError;

function queryActionErrorFrom(error: unknown): QueryActionError | null {
  if (!(error instanceof Error)) {
    return null;
  }
  if (error.message.includes('Permission denied')) {
    return permissionError(error.message);
  }
  if (error.message === 'Interaction not found') {
    return actionError('Interaction not found', 'msp/clients:errors.interaction.notFound');
  }
  return null;
}

function tenantScopedTable<Row extends object = Record<string, any>>(
  conn: DbConnection,
  table: string,
  tenant: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(conn, tenant).table<Row>(table);
}

function isClientPortalUser(user: QueryActionUser): boolean {
  return user.user_type === 'client';
}

function isMspUser(user: QueryActionUser): boolean {
  return user.user_type === 'internal';
}

async function hasMspPermissionForAction(
  user: QueryActionUser,
  resource: string,
  action: string,
  db?: DbConnection
): Promise<boolean> {
  if (!isMspUser(user)) {
    return false;
  }

  return hasPermissionAsync(user, resource, action, db);
}

async function assertMspPermissionForAction(
  user: QueryActionUser,
  resource: string,
  action: string,
  message: string,
  db?: DbConnection
): Promise<void> {
  if (!await hasMspPermissionForAction(user, resource, action, db)) {
    throw new Error(message);
  }
}

async function getClientPortalUserClientIdForAction(
  user: QueryActionUser,
  tenant: string,
  db: DbConnection
): Promise<string | null> {
  if (!isClientPortalUser(user)) {
    return null;
  }

  if (typeof user.clientId === 'string' && user.clientId.length > 0) {
    return user.clientId;
  }

  if (!user.contact_id) {
    return null;
  }

  const contact = await tenantScopedTable(db, 'contacts', tenant)
    .select('client_id')
    .where({
      contact_name_id: user.contact_id,
    })
    .first();

  return typeof contact?.client_id === 'string' ? contact.client_id : null;
}

async function hasClientPortalOwnClientPermissionForAction(
  user: QueryActionUser,
  tenant: string,
  clientId: string,
  resource: string,
  action: string,
  db: DbConnection
): Promise<boolean> {
  if (!isClientPortalUser(user)) {
    return false;
  }

  const [canUseResource, userClientId] = await Promise.all([
    hasPermissionAsync(user, resource, action, db),
    getClientPortalUserClientIdForAction(user, tenant, db)
  ]);

  return canUseResource && userClientId === clientId;
}

async function hasMspOrClientPortalOwnClientPermissionForAction(
  user: QueryActionUser,
  tenant: string,
  clientId: string,
  resource: string,
  action: string,
  db: DbConnection
): Promise<boolean> {
  if (isMspUser(user)) {
    return hasPermissionAsync(user, resource, action, db);
  }

  return hasClientPortalOwnClientPermissionForAction(user, tenant, clientId, resource, action, db);
}

async function assertMspOrClientPortalOwnClientPermissionForAction(
  user: QueryActionUser,
  tenant: string,
  clientId: string,
  resource: string,
  action: string,
  message: string,
  db: DbConnection
): Promise<void> {
  if (!await hasMspOrClientPortalOwnClientPermissionForAction(user, tenant, clientId, resource, action, db)) {
    throw new Error(message);
  }
}

async function assertCreateOrFindContactPermission(
  user: QueryActionUser,
  tenant: string,
  clientId: string,
  db: DbConnection
): Promise<void> {
  if (isClientPortalUser(user)) {
    if (!await hasClientPortalOwnClientPermissionForAction(user, tenant, clientId, 'user', 'create', db)) {
      throw new Error('Permission denied: Cannot create client users');
    }
    return;
  }

  if (!await hasMspPermissionForAction(user, 'contact', 'read', db)) {
    throw new Error('Permission denied: Cannot read contacts');
  }

  if (!await hasMspPermissionForAction(user, 'contact', 'create', db)) {
    throw new Error('Permission denied: Cannot create contacts');
  }
}

// --- Client query actions ---

export const getClientById = withAuth(async (user, { tenant }, clientId: string): Promise<IClientWithLocation | null> => {
  const { knex } = await createTenantKnex();
  await assertMspOrClientPortalOwnClientPermissionForAction(
    user,
    tenant,
    clientId,
    'client',
    'read',
    'Permission denied: Cannot read clients',
    knex
  );

  const clientData = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const db = tenantDb(trx, tenant);
    const query = db.table<any>('clients as c');
    // An out-of-scope client reads as not found: the row is never selected.
    (await (await createClientScopeContext(trx, tenant, user)).narrowing('client', 'c')).apply(query);

    db.tenantJoin(query, 'users as u', 'c.account_manager_id', 'u.user_id', { type: 'left' });
    db.tenantJoin(query, 'client_locations as cl', 'c.client_id', 'cl.client_id', {
      type: 'left',
      on(join) {
        join.andOn('cl.is_default', '=', trx.raw('true'));
      },
    });

    return await query
      .select(
        'c.*',
        'cl.email as location_email',
        'cl.phone as location_phone',
        'cl.phone_extension as location_phone_extension',
        'cl.country_code as location_country_code',
        'cl.address_line1 as location_address',
        trx.raw(`CASE WHEN u.first_name IS NOT NULL AND u.last_name IS NOT NULL THEN CONCAT(u.first_name, ' ', u.last_name) ELSE NULL END as account_manager_full_name`)
      )
      .where({ 'c.client_id': clientId })
      .first();
  });

  if (!clientData) {
    return null;
  }

  const [logoUrl, logoWideUrl] = await Promise.all([
    getClientLogoUrl(clientId, tenant),
    getEntityImageUrl('client', clientId, tenant, 'wide'),
  ]);

  return projectClientForSubject(user, withClientSinceDateString({
    ...clientData,
    logoUrl,
    logoWideUrl,
  }) as IClientWithLocation);
});

export const getAllClients = withAuth(async (user, { tenant }, includeInactive: boolean = true): Promise<IClient[]> => {
  await assertMspPermissionForAction(user, 'client', 'read', 'Permission denied: Cannot read clients');

  const { knex: db } = await createTenantKnex();

  const clients = await withTransaction(db, async (trx) => {
    const query = tenantScopedTable(trx, 'clients', tenant)
      .select('*')
      .orderBy('client_name', 'asc');
    (await (await createClientScopeContext(trx, tenant, user)).narrowing('client', 'clients')).apply(query);

    if (!includeInactive) {
      query.andWhere({ is_inactive: false });
    }

    return query;
  });

  if (clients.length === 0) {
    return [];
  }

  const clientIds = clients.map((client: any) => client.client_id);
  const logoUrlsMap = await getClientLogoUrlsBatch(clientIds, tenant);

  const clientsWithLogos = clients.map((client: any) => withClientSinceDateString({
    ...client,
    properties: client.properties || {},
    logoUrl: logoUrlsMap.get(client.client_id) || null,
  }));

  const taggedClients = (await attachDisplayTags(db, tenant, user, 'client', clientsWithLogos, (client: any) => client.client_id)) as unknown as IClient[];
  return projectClientsForSubject(user, taggedClients);
});

// --- Contact query actions ---

const CONTACT_SORT_COLUMNS = {
  full_name: 'contacts.full_name',
  created_at: 'contacts.created_at',
  email: 'contacts.email',
  client_name: 'clients.client_name',
  phone_number: 'contacts.created_at'
} as const;

const CONTACT_SORT_COLUMNS_ALIASED = {
  full_name: 'full_name',
  created_at: 'created_at',
  email: 'email',
  phone_number: 'created_at'
} as const;

function getDefaultPhoneNumber(contact: Pick<IContact, 'default_phone_number' | 'phone_numbers'>): string {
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

function sortContacts(contacts: IContact[], sortBy: string, sortDirection: 'asc' | 'desc'): IContact[] {
  const direction = sortDirection === 'desc' ? -1 : 1;
  const valueOf = CONTACT_SORT_VALUE[sortBy] ?? ((contact: IContact) => String((contact as any)[sortBy] ?? ''));
  return [...contacts].sort((left, right) => valueOf(left).localeCompare(valueOf(right)) * direction);
}

export type ContactFilterStatus = 'active' | 'inactive' | 'all';

export const getContactsByClient = withAuth(async (
  user,
  { tenant },
  clientId: string,
  status: ContactFilterStatus = 'active',
  sortBy: string = 'full_name',
  sortDirection: 'asc' | 'desc' = 'asc'
): Promise<IContact[]> => {
  await assertMspPermissionForAction(user, 'contact', 'read', 'Permission denied: Cannot read contacts');

  const { knex: db } = await createTenantKnex();

  try {
    if (!clientId) {
      throw new Error('VALIDATION_ERROR: Client ID is required');
    }

    const allowedSortBy = ['full_name', 'created_at', 'email', 'client_name', 'phone_number', 'primaryLocation'];
    const safeSortBy = allowedSortBy.includes(sortBy) ? sortBy : 'full_name';
    const safeSortDirection = sortDirection === 'desc' ? 'desc' : 'asc';

    // One scope for the request: the client check and the contact list share its probe, subject and rules.
    const scope = await createClientScopeContext(db, tenant, user);

    const client = await withTransaction(db, async (trx: Knex.Transaction) => {
      const clientQuery = tenantScopedTable(trx, 'clients', tenant).where({ client_id: clientId });
      (await scope.narrowing('client', 'clients')).apply(clientQuery);
      return await clientQuery.first();
    });

    if (!client) {
      throw new Error('VALIDATION_ERROR: The specified client does not exist');
    }

    const contacts = await withTransaction(db, async (trx: Knex.Transaction) => {
      const facade = tenantDb(trx, tenant);
      const contactQuery = facade.table('contacts')
        .select('contacts.*', 'clients.client_name')
        .where('contacts.client_id', clientId)
        .modify(function (queryBuilder: Knex.QueryBuilder) {
          if (status !== 'all') {
            queryBuilder.whereRaw('coalesce(contacts.is_inactive, false) = ?', [status === 'inactive']);
          }
        })
        .orderBy(CONTACT_SORT_COLUMNS[safeSortBy as keyof typeof CONTACT_SORT_COLUMNS] || 'contacts.full_name', safeSortDirection);

      facade.tenantJoin(contactQuery, 'clients', 'contacts.client_id', 'clients.client_id', { type: 'left' });
      (await scope.narrowing('contact', 'contacts')).apply(contactQuery);

      const rows = await contactQuery;

      const hydratedRows = await ContactModel.hydrateContactsWithPhoneNumbers(rows as any[], tenant, trx);
      return sortContacts(hydratedRows as IContact[], safeSortBy, safeSortDirection);
    });

    const contactIds = contacts.map((c: IContact) => c.contact_name_id);
    const avatarUrlsMap = await getContactAvatarUrlsBatch(contactIds, tenant);

    // Every row shares one client; resolve its logo once (D5).
    const clientLogoUrl = (await getClientLogoUrlsBatch([clientId], tenant)).get(clientId) ?? null;

    const contactsWithAvatars = contacts.map((contact: IContact) => ({
      ...contact,
      avatarUrl: avatarUrlsMap.get(contact.contact_name_id) || null,
      client_logo_url: clientLogoUrl,
    }));

    const tagged = await attachDisplayTags(db, tenant, user, 'contact', contactsWithAvatars, (contact: IContact) => contact.contact_name_id);
    const withLocations = (await attachContactLocations(db, tenant, tagged, (contact) => contact.contact_name_id)) as IContact[];
    // The links only exist once they are attached, so that one column is ordered here.
    return safeSortBy === 'primaryLocation' ? sortContacts(withLocations, safeSortBy, safeSortDirection) : withLocations;
  } catch (err) {
    console.error('Error fetching contacts for client:', err);

    if (err instanceof Error) {
      const message = err.message;
      if (message.includes('VALIDATION_ERROR:') || message.includes('SYSTEM_ERROR:')) {
        throw err;
      }
      if (message.includes('relation') && message.includes('does not exist')) {
        throw new Error('SYSTEM_ERROR: Database schema error - please contact support');
      }
    }

    throw new Error('SYSTEM_ERROR: An unexpected error occurred while retrieving client contacts');
  }
});

export const searchContactListIds = withAuth(async (
  user,
  { tenant },
  query: string
): Promise<string[]> => {
  await assertMspPermissionForAction(user, 'contact', 'read', 'Permission denied: Cannot read contacts');

  const rawSearch = query.replace(/\s+/g, ' ').trim();
  if (!rawSearch) {
    return [];
  }

  const permissions = ['contact:read'];
  if (await hasMspPermissionForAction(user, 'document', 'read')) {
    permissions.push('document:read');
  }
  if (await hasMspPermissionForAction(user, 'interaction', 'read')) {
    permissions.push('interaction:read');
  }

  const { knex: db } = await createTenantKnex();

  return await withTransaction(db, async (trx: Knex.Transaction) => {
    const { sql, bindings } = buildContactListSearchQuery(trx, tenant, rawSearch, permissions, user.user_id);
    const result = await trx.raw<{ rows: Array<{ contact_id: string }> }>(sql, bindings);
    const matchedIds = result.rows.map((row) => row.contact_id);

    // The search legs are raw SQL; the matched ids are intersected with the in-scope contacts in SQL.
    const narrowing = await (await createClientScopeContext(trx, tenant, user)).narrowing('contact', 'contacts');
    if (!narrowing.narrowed || matchedIds.length === 0) return matchedIds;
    const inScope = await narrowing
      .apply(tenantDb(trx, tenant).table('contacts').whereIn('contacts.contact_name_id', matchedIds))
      .select<Array<{ contact_name_id: string }>>('contacts.contact_name_id');
    const allowed = new Set(inScope.map((row) => row.contact_name_id));
    return matchedIds.filter((id) => allowed.has(id));
  });
});

export const getAllContacts = withAuth(async (
  user,
  { tenant },
  status: ContactFilterStatus = 'active',
  sortBy: string = 'full_name',
  sortDirection: 'asc' | 'desc' = 'asc'
): Promise<IContact[]> => {
  return (await readContactList(user, tenant, { status, sortBy, sortDirection })).contacts;
});

export const getContactsListPage = withAuth(async (
  user,
  { tenant },
  query: ContactListQuery,
): Promise<ContactListPage> => {
  const pageSize = Number.isSafeInteger(query.pageSize) && query.pageSize > 0
    ? Math.min(query.pageSize, 100)
    : 10;
  const page = Number.isSafeInteger(query.page) && query.page > 0 ? query.page : 1;
  return readContactList(user, tenant, query, { page, pageSize });
});

export const getContactListOutput = withAuth(async (
  user,
  { tenant },
  query: ContactListFilters,
): Promise<ContactListPage> => readContactList(user, tenant, query, 'output'));

type ContactListIdentity = Pick<IContact, 'contact_name_id' | 'full_name'>;

async function matchContactListIdentities(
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

async function readContactList(
  user: IUserWithRoles,
  tenant: string,
  { status, sortBy, sortDirection, search, tags, clientIds: filterClientIds }: ContactListFilters,
  mode?: { page: number; pageSize: number } | 'output',
): Promise<ContactListPage> {
  await assertMspPermissionForAction(user, 'contact', 'read', 'Permission denied: Cannot read contacts');

  const { knex: db } = await createTenantKnex();

  try {
    if (!['active', 'inactive', 'all'].includes(status)) {
      throw new Error('VALIDATION_ERROR: Invalid status filter provided');
    }

    const allowedSortBy = ['full_name', 'created_at', 'email', 'client_name', 'phone_number', 'primaryLocation'];
    const safeSortBy = allowedSortBy.includes(sortBy) ? sortBy : 'full_name';
    const safeSortDirection = sortDirection === 'desc' ? 'desc' : 'asc';

    console.log('[getAllContacts] Fetching contacts with status:', status, 'for tenant:', tenant);

    const searchText = search?.trim();
    // The index query is permission-gated. If it is unavailable, direct matches still work.
    const indexedMatches = searchText
      ? searchContactListIds(searchText).then((ids) => new Set(ids)).catch((error) => {
        console.error('Error loading indexed contact matches:', error);
        return new Set<string>();
      })
      : Promise.resolve(new Set<string>());
    let contacts: IContact[];
    let selectedPage: { totalCount: number; page: number } | undefined;
    try {
      contacts = await withTransaction(db, async (trx: Knex.Transaction) => {
        const dbSortBy = safeSortBy === 'client_name'
          ? 'full_name'
          : CONTACT_SORT_COLUMNS_ALIASED[safeSortBy as keyof typeof CONTACT_SORT_COLUMNS_ALIASED] || 'full_name';

        const contactScope = await (await createClientScopeContext(trx, tenant, user)).narrowing('contact', 'contacts');
        const scopedContacts = contactScope.apply(tenantScopedTable(trx, 'contacts', tenant))
          .modify(function (queryBuilder: Knex.QueryBuilder) {
            if (status !== 'all') {
              queryBuilder.where('is_inactive', status === 'inactive');
            }
            if (filterClientIds?.length) {
              queryBuilder.whereIn('contacts.client_id', contactListClientIds(filterClientIds));
            }
          })
          .orderBy(dbSortBy, safeSortDirection)
          .orderBy('contact_name_id', 'asc');

        if (tags?.length) {
          if (!await hasMspPermissionForAction(user, 'tag', 'read', trx)) return [];
          const scopedDb = tenantDb(trx, tenant);
          const taggedContacts = scopedDb.table('tag_mappings as tm').select('tm.tagged_id');
          scopedDb.tenantJoin(taggedContacts, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
          taggedContacts.where('tm.tagged_type', 'contact').whereIn('td.tag_text', tags);
          scopedContacts.whereIn('contacts.contact_name_id', taggedContacts);
        }

        let pageQuery = scopedContacts;
        if (mode && mode !== 'output' && safeSortBy === 'full_name') {
          // Keep the existing localeCompare order, including punctuation and accents,
          // without loading the full records and contact methods just to sort their names.
          const identities = searchText
            ? await matchContactListIdentities(trx, tenant, scopedContacts, searchText, indexedMatches)
            : await scopedContacts.clone().select<ContactListIdentity[]>(['contact_name_id', 'full_name']);
          const sortMultiplier = safeSortDirection === 'desc' ? -1 : 1;
          identities.sort((left, right) =>
            String(left.full_name ?? '').localeCompare(String(right.full_name ?? '')) * sortMultiplier,
          );
          const totalCount = identities.length;
          const page = Math.min(mode.page, Math.max(1, Math.ceil(totalCount / mode.pageSize)));
          const offset = (page - 1) * mode.pageSize;
          const ids = identities.slice(offset, offset + mode.pageSize).map((row) => row.contact_name_id);
          selectedPage = { totalCount, page };
          if (ids.length === 0) return [];
          pageQuery = scopedContacts.clone().whereIn('contact_name_id', ids);
        }
        const fetchedContacts: IContact[] = await pageQuery.select('*');

        console.log('[getAllContacts] Found', fetchedContacts.length, 'contacts');

        if (fetchedContacts.length > 0) {
          try {
            const clientIds = Array.from(new Set(fetchedContacts.map((contact) => contact.client_id)
              .filter((id): id is string => typeof id === 'string' && id.length > 0)));
            if (clientIds.length > 0) {
              const clients = await tenantScopedTable(trx, 'clients', tenant)
                .select('client_id', 'client_name')
                .whereIn('client_id', clientIds);

              const clientMap = new Map(clients.map((c: { client_id: string; client_name: string }) => [c.client_id, c.client_name]));
              const contactsWithClientNames = fetchedContacts.map((contact: IContact) => ({
                ...contact,
                client_name: contact.client_id ? clientMap.get(contact.client_id) || null : null
              }));
              const hydratedContacts = await ContactModel.hydrateContactsWithPhoneNumbers(contactsWithClientNames as any[], tenant, trx);
              return sortContacts(hydratedContacts as IContact[], safeSortBy, safeSortDirection);
            }
          } catch (clientErr) {
            console.warn('[getAllContacts] Failed to fetch client names, proceeding without them:', clientErr);
          }
        }

        const hydratedContacts = await ContactModel.hydrateContactsWithPhoneNumbers(fetchedContacts as any[], tenant, trx);
        return sortContacts(hydratedContacts as IContact[], safeSortBy, safeSortDirection);
      });
    } catch (dbErr: any) {
      console.error('[getAllContacts] Database error:', dbErr);

      if (dbErr.message && (
        dbErr.message.includes('relation') ||
        dbErr.message.includes('does not exist') ||
        dbErr.message.includes('table')
      )) {
        throw new Error('SYSTEM_ERROR: Database schema error - please contact support');
      }
      throw dbErr;
    }

    if (searchText && !selectedPage) {
      const indexed = await indexedMatches;
      const digits = phoneSearchDigits(searchText);
      contacts = contacts.filter((contact) =>
        indexed.has(contact.contact_name_id) || matchesContactListText(contact, searchText, digits),
      );
    }

    // Location-derived ordering needs location names for the whole filtered
    // set. Other sorts only enrich the requested page.
    const sortByLocation = safeSortBy === 'primaryLocation';
    if (sortByLocation) {
      const locatedContacts = await attachContactLocations(db, tenant, contacts, (contact) => contact.contact_name_id);
      contacts = sortContacts(locatedContacts as IContact[], safeSortBy, safeSortDirection);
    }
    const totalCount = selectedPage?.totalCount ?? contacts.length;
    let page = selectedPage?.page ?? 1;
    if (mode && mode !== 'output' && !selectedPage) {
      page = Math.min(mode.page, Math.max(1, Math.ceil(totalCount / mode.pageSize)));
      const offset = (page - 1) * mode.pageSize;
      contacts = contacts.slice(offset, offset + mode.pageSize);
    }

    const contactIds = contacts.map((contact) => contact.contact_name_id);
    const clientIds = Array.from(new Set(contacts.map((contact) => contact.client_id).filter(Boolean))) as string[];
    // Image URLs come from the same batch helpers every contact consumer uses, started beside the tag and
    // location reads so a listed page adds no wave. A failed lookup leaves that image to the initials.
    const [listTags, locatedContacts, avatarUrlsMap, clientLogoMap] = await Promise.all([
      mode ? loadListTagMappings(contactIds, 'contact').then(groupContactTags) : Promise.resolve<ContactListPage['tags']>({}),
      sortByLocation ? contacts :
        attachContactLocations(db, tenant, contacts, (contact) => contact.contact_name_id),
      contactIds.length === 0 ? new Map<string, string | null>() :
        getContactAvatarUrlsBatch(contactIds, tenant).catch((error) => {
          console.warn('Failed to fetch contact avatars:', error);
          return new Map<string, string | null>();
        }),
      clientIds.length === 0 ? new Map<string, string | null>() :
        getClientLogoUrlsBatch(clientIds, tenant).catch((error) => {
          console.warn('Failed to fetch contact client logos:', error);
          return new Map<string, string | null>();
        }),
    ]);

    const contactsWithAvatars = (locatedContacts as IContact[]).map((contact) => ({
      ...contact,
      avatarUrl: avatarUrlsMap.get(contact.contact_name_id) || null,
      client_logo_url: contact.client_id ? clientLogoMap.get(contact.client_id) ?? null : null,
    }));
    // Listed pages carry their tags in `tags`; other consumers of getAllContacts get display tags on the rows.
    const result = mode
      ? contactsWithAvatars
      : await attachDisplayTags(db, tenant, user, 'contact', contactsWithAvatars, (contact) => contact.contact_name_id);
    const visibleTags = mode ? Object.fromEntries(contactIds.map((id) => [id, listTags[id] ?? []])) : {};
    return { contacts: result, tags: visibleTags, totalCount, page };
  } catch (err) {
    console.error('Error fetching all contacts:', err);

    if (err instanceof Error) {
      const message = err.message;
      if (message.includes('VALIDATION_ERROR:') || message.includes('SYSTEM_ERROR:')) {
        throw err;
      }
      if (message.includes('relation') && message.includes('does not exist')) {
        throw new Error('SYSTEM_ERROR: Database schema error - please contact support');
      }
    }

    throw new Error('SYSTEM_ERROR: An unexpected error occurred while retrieving contacts');
  }
}

export const findContactByEmailAddress = withAuth(async (
  user,
  { tenant },
  email: string
): Promise<IContact | null> => {
  await assertMspPermissionForAction(user, 'contact', 'read', 'Permission denied: Cannot read contacts');

  try {
    const { knex } = await createTenantKnex();

    const contact = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const found = await ContactModel.getContactByEmail(email, tenant, trx);
      if (!found) return null;
      // LEVERAGE: pattern scoped-email-lookup — find by email, then return null unless the contact is in the caller's read scope.
      const scope = await createClientScopeContext(trx, tenant, user);
      return (await scope.permits('contact', found.contact_name_id)) ? found : null;
    });

    return contact || null;
  } catch (error) {
    console.error('Error finding contact by email address:', error);
    throw error;
  }
});

export const createOrFindContactByEmail = withAuth(async (
  user,
  { tenant },
  {
    email,
    name,
    clientId,
    phone,
    title
  }: {
    email: string;
    name?: string;
    clientId: string;
    phone?: string;
    title?: string;
  }
): Promise<{ contact: IContact & { client_name: string }; isNew: boolean } | ActionMessageError> => {
  try {
    const { knex } = await createTenantKnex();
    await assertCreateOrFindContactPermission(user, tenant, clientId, knex);
    const isClientPortal = isClientPortalUser(user);
    const normalizedEmail = email.toLowerCase();

    // Duplicate handling, including what a restricted caller may be told, lives in the create command.
    return await withTransaction(knex, (trx: Knex.Transaction) => findOrCreateContactAs(trx, {
      tenant,
      actor: user as ContactCreateActor,
      // The portal's right to create (`user:create` on their own client) was asserted above; the command's
      // `contact:create` RBAC step does not apply to them.
      authorizeActor: isClientPortal ? async () => undefined : undefined,
      input: {
        full_name: name || extractNameFromEmail(email),
        email: normalizedEmail,
        client_id: clientId,
        phone_numbers: phone ? [{
          phone_number: phone,
          canonical_type: 'work',
          is_default: true,
          display_order: 0,
        }] : [],
        role: title,
        is_inactive: false,
      },
    }));
  } catch (error) {
    console.error('Error creating or finding contact:', error);
    // A holder this caller may read is named (contact and client), as a RETURNED error: production builds
    // redact thrown server-action messages, so a thrown sentence would never reach the screen. Anyone else
    // gets the command's own generic refusal, unchanged.
    if (isEmailOwnershipError(error) && (await isConflictClientVisible({ tenant, user }, error.conflict))) {
      const { t } = await getServerTranslation(undefined, 'msp/contacts');
      return actionError(describeContactEmailConflict(error.conflict, true, t));
    }
    throw error;
  }
});

function extractNameFromEmail(email: string): string {
  const localPart = email.split('@')[0];

  return localPart
    .replace(/[._-]/g, ' ')
    .split(' ')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

// --- Interaction query actions ---

export const getInteractionById = withAuth(async (
  user,
  { tenant },
  interactionId: string
): Promise<IInteraction | QueryActionError> => {
  try {
    await assertMspPermissionForAction(user, 'interaction', 'read', 'Permission denied: Cannot read interactions');
  } catch (error) {
    const expected = queryActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  try {
    const { knex } = await createTenantKnex();
    // An interaction outside the reader's client scope is indistinguishable from a missing one.
    const interaction = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const readScope = await resolveInteractionReadScope(trx, tenant, user);
      return await InteractionModel.getById(interactionId, tenant, trx, readScope);
    });
    if (!interaction) {
      throw new Error('Interaction not found');
    }
    return interaction;
  } catch (error) {
    console.error('Error fetching interaction:', error);
    const expected = queryActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
