'use server';

import { CLIENT_BILLING_PERMISSION, omitClientBillingColumns } from '@alga-psa/auth/lib/clientBillingProjection';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { IClient, IClientLocation, IContact, IContactLocation } from '@alga-psa/types';
import {
  getContactLocations,
  resolveContactLocationId,
} from '@alga-psa/shared/models/contactLocation';
import type { ContactFilterStatus } from '@alga-psa/shared/ticketClients/types';
import { getClientById as getClientByIdModel } from '@alga-psa/shared/ticketClients/clients';
import {
  getContactByContactNameId as getContactByContactNameIdModel,
  getAllActiveContacts as getAllActiveContactsModel,
  getContactsByClient as getContactsByClientModel,
} from '@alga-psa/shared/ticketClients/contacts';
import {
  searchClientsForPicker as searchClientsForPickerModel,
  type SearchClientsForPickerParams,
  type TaggedSearchClientsForPickerResult,
} from '@alga-psa/shared/ticketClients/clientPicker';
import { attachDisplayTags } from '@alga-psa/tags/lib/displayTags';
import { getClientLocations as getClientLocationsModel } from '@alga-psa/shared/ticketClients/locations';
import {
  listClientBillingProfiles,
  type ClientBillingProfileRow,
} from '@alga-psa/shared/billingClients/billingProfiles';
import { withAuth, hasPermission, checkMultiplePermissions } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import { getClientLogoUrl } from '@alga-psa/formatting/avatarUtils';
import { createClientScopeContext, type ClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createClientAccessDecider, createContactReadDecider } from '@alga-psa/authorization/clientReadAuthorization';
import { isClientLocationFieldHidden, isClientLocationResourceHidden, isClientQuickViewFieldHidden, isClientQuickViewPropertiesHidden, isContactIdentityHidden, isClientPropertyObject, projectClientQuickViewProperties } from '@alga-psa/authorization/clientFieldRedaction';
import { projectTicketClientOption } from '../lib/ticketClientOptions';
import { isResolverGovernedUser } from '@alga-psa/authorization/recordCreateAuthorization';
import { countGroupMembersWithoutBoard } from '@alga-psa/authorization/portal/visibility.server';
import { countMembersForGroups } from '@alga-psa/shared/models/contactGroupMembership';
import { countMailableMembersForGroups } from '@alga-psa/shared/lib/tickets/ticketContactGroupRecipients';

// LEVERAGE: pattern client-scope-per-action — every action here (and the twins in @alga-psa/clients) opens one
// scope per call, narrows, and turns "out of scope" into its own not-found shape; a lookup layer that took the
// scope once and answered "not found" uniformly would absorb it.
function scopeFor(knex: Knex, tenant: string, user: IUserWithRoles): Promise<ClientScopeContext> {
  return createClientScopeContext(knex, tenant, user);
}

// MSP-only lookups: these actions back internal ticket UIs and expose
// tenant-wide client/contact data, so client-portal callers (user_type
// 'client') are rejected and the caller must hold the matching read
// permission.
async function assertInternalReadAccess(user: IUserWithRoles, resource: 'client' | 'contact'): Promise<void> {
  if (user.user_type !== 'internal') {
    throw new Error('Permission denied: client lookup actions are internal-only');
  }
  if (!await hasPermission(user, resource, 'read')) {
    throw new Error(`Permission denied: cannot read ${resource}`);
  }
}

/**
 * `assertInternalReadAccess(user, 'client')` for an action that returns client rows: the read check and the
 * billing projection (clientBillingProjection) are answered from one load of the user's roles, so projecting
 * the rows costs the lookup no extra statement. Returns whether the billing columns may be shown.
 */
// LEVERAGE: pattern request-scoped-permissions — third hand-batched read+billing check (getAllClientsPaginated, getConsolidatedTicketData); a per-request permission set would make the projection free everywhere.
async function assertInternalClientRowAccess(user: IUserWithRoles): Promise<{ billingVisible: boolean }> {
  if (user.user_type !== 'internal') {
    throw new Error('Permission denied: client lookup actions are internal-only');
  }
  const [canRead, billing] = await checkMultiplePermissions(user, [
    { resource: 'client', action: 'read' },
    CLIENT_BILLING_PERMISSION,
  ]);
  if (!canRead?.granted) {
    throw new Error('Permission denied: cannot read client');
  }
  return { billingVisible: Boolean(billing?.granted) };
}

export const getClientById = withAuth(async (user, { tenant }, clientId: string): Promise<IClient | null> => {
  const { billingVisible } = await assertInternalClientRowAccess(user);
  const { knex } = await createTenantKnex();

  const scope = await scopeFor(knex, tenant, user);
  const narrowing = await scope.narrowing('client', 'clients');
  const client = await withTransaction(knex, async (trx: Knex.Transaction) => {
    return getClientByIdModel(trx, tenant, clientId, { narrowQuery: (query) => { narrowing.apply(query); } });
  });

  // Out of scope reads as not found, before the logo lookup.
  if (!client) {
    return null;
  }

  const decision = scope.hasRecordPolicies === false
    ? { allowed: true, redactedFields: [] }
    : await (await createClientAccessDecider(knex, tenant, user))(client);
  if (!decision.allowed || isClientQuickViewFieldHidden(decision.redactedFields, 'client_id')) return null;

  const contactId = client.properties?.primary_contact_id;
  const contactFields = ['properties.primary_contact_id', 'properties.primary_contact_name'];
  const contact = typeof contactId === 'string' && contactId
    && !contactFields.some(field => isClientQuickViewFieldHidden(decision.redactedFields, field))
    && await hasPermission(user, 'contact', 'read', knex)
    ? await withTransaction(knex, async (trx) => {
      const narrowing = await scope.narrowing('contact', 'contacts');
      const query = tenantDb(trx, tenant).table('contacts').where({ contact_name_id: contactId, client_id: clientId })
        .whereRaw('coalesce(is_inactive, false) = false');
      const row = await narrowing.apply(query).first<{ contact_name_id: string; full_name: string; client_id: string }>(
        'contact_name_id', 'full_name', 'client_id'
      );
      if (!row || scope.hasRecordPolicies === false) return row ?? null;
      const decide = await createContactReadDecider(trx, tenant, user);
      const result = await decide(row);
      return result.allowed && !isContactIdentityHidden(result.redactedFields) ? row : null;
    })
    : null;

  const visibleClient = Object.fromEntries(Object.entries(client).flatMap(([field, value]) => {
    if (field === 'properties' ? isClientQuickViewPropertiesHidden(decision.redactedFields) : isClientQuickViewFieldHidden(decision.redactedFields, field)) return [];
    if (field === 'properties' && isClientPropertyObject(value)) {
      const visibleProperties = projectClientQuickViewProperties(value, [
        ...decision.redactedFields, ...contactFields,
      ]);
      if (contact) {
        visibleProperties.primary_contact_id = contact.contact_name_id;
        visibleProperties.primary_contact_name = contact.full_name;
      }
      return [[field, visibleProperties]];
    }
    return [[field, value]];
  })) as IClient;

  // Resolve the uploaded logo so the client drawer opened from the tickets list
  // shows the real logo (matching the table), not just initials.
  const logoUrl = isClientQuickViewFieldHidden(decision.redactedFields, 'logoUrl')
    ? null
    : await getClientLogoUrl(clientId, tenant);
  const withLogo = { ...visibleClient, logoUrl };
  return billingVisible ? withLogo : omitClientBillingColumns(withLogo);
});

export const getContactsByClient = withAuth(async (
  user,
  { tenant },
  clientId: string,
  status: ContactFilterStatus = 'active',
  sortBy: 'full_name' | 'created_at' | 'email' | 'phone_number' = 'full_name',
  sortDirection: 'asc' | 'desc' = 'asc'
): Promise<IContact[]> => {
  await assertInternalReadAccess(user, 'contact');
  const { knex } = await createTenantKnex();

  // One scope for the call: the client check and the contact rows share its probe, subject and rules.
  const scope = await scopeFor(knex, tenant, user);
  const contactNarrowing = await scope.narrowing('contact', 'contacts');

  // Same answer as getContactsByClient in @alga-psa/clients when the client is out of scope.
  if (!(await scope.permits('client', clientId))) {
    throw new Error('VALIDATION_ERROR: The specified client does not exist');
  }

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getContactsByClientModel(trx, tenant, clientId, status, sortBy, sortDirection, {
      narrowQuery: (query) => { contactNarrowing.apply(query); },
    });
  });
});

export const getContactByContactNameId = withAuth(async (user, { tenant }, contactNameId: string): Promise<IContact | null> => {
  await assertInternalReadAccess(user, 'contact');
  const { knex } = await createTenantKnex();

  const narrowing = await (await scopeFor(knex, tenant, user)).narrowing('contact', 'contacts');

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getContactByContactNameIdModel(trx, tenant, contactNameId, { narrowQuery: (query) => { narrowing.apply(query); } });
  });
});

export const getAllActiveContacts = withAuth(async (
  user,
  { tenant },
  sortDirection: 'asc' | 'desc' = 'asc'
): Promise<IContact[]> => {
  await assertInternalReadAccess(user, 'contact');
  const { knex } = await createTenantKnex();

  // A narrowed subject sees no contact without a client, nor one of a client out of scope.
  const narrowing = await (await scopeFor(knex, tenant, user)).narrowing('contact', 'contacts');

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getAllActiveContactsModel(trx, tenant, sortDirection, { narrowQuery: (query) => { narrowing.apply(query); } });
  });
});

/**
 * The client's billing profiles, for the ticket profile picker (F047).
 *
 * A thin wrapper over the shared model rather than a re-implementation: the
 * D6 invisibility rule reads `profiles.length > 1`, and two implementations of
 * that list would eventually disagree about whether a client is segmented.
 */
export const getClientBillingProfiles = withAuth(async (
  user,
  { tenant },
  clientId: string,
): Promise<ClientBillingProfileRow[]> => {
  await assertInternalReadAccess(user, 'client');
  const { knex } = await createTenantKnex();

  // Out of scope: no profiles. Checked first because the model backfills a default profile on read.
  if (!(await (await scopeFor(knex, tenant, user)).permits('client', clientId))) return [];

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return listClientBillingProfiles(trx, tenant, clientId);
  });
});

export const getClientLocations = withAuth(async (user, { tenant }, clientId: string): Promise<IClientLocation[]> => {
  await assertInternalReadAccess(user, 'client');
  const { knex } = await createTenantKnex();

  // Out of scope: no locations.
  if (!(await (await scopeFor(knex, tenant, user)).permits('client', clientId))) return [];
  const decide = await createClientAccessDecider(knex, tenant, user);
  const decision = await decide({ client_id: clientId });
  if (!decision.allowed
    || isClientQuickViewFieldHidden(decision.redactedFields, 'client_id')
    || isClientLocationResourceHidden(decision.redactedFields)) return [];

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const locations = await getClientLocationsModel(trx, tenant, clientId);
    return locations.map((location) => Object.fromEntries(Object.entries(location).map(([field, value]) =>
      [field, isClientLocationFieldHidden(decision.redactedFields, field) ? null : value],
    )) as IClientLocation);
  });
});

export interface ContactEffectiveLocation {
  /** What TicketModel.createTicket would fill in when nobody picks a location. */
  locationId: string | null;
  /** The contact's own links, so the form can mark and group them. */
  locations: IContactLocation[];
  workArrangement: string | null;
}

/**
 * The same effective-location rule the model applies, read ahead of the save so the ticket forms
 * can show the operator what they are about to get and let them override it. One source of truth:
 * the form calls this, the model calls the same function again on write.
 */
export const getContactEffectiveLocation = withAuth(async (
  user,
  { tenant },
  contactId: string,
): Promise<ContactEffectiveLocation> => {
  await assertInternalReadAccess(user, 'contact');
  const { knex } = await createTenantKnex();

  // An out-of-scope contact reads like one that does not exist: no links, no effective location.
  if (!(await (await scopeFor(knex, tenant, user)).permits('contact', contactId))) {
    return { locationId: null, locations: [], workArrangement: null };
  }

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const contact = await tenantDb(trx, tenant).table('contacts')
      .where({ contact_name_id: contactId })
      .first<{ work_arrangement: string | null }>(['work_arrangement']);

    return {
      locationId: await resolveContactLocationId(trx, tenant, contactId),
      locations: await getContactLocations(trx, tenant, contactId),
      workArrangement: contact?.work_arrangement ?? null,
    };
  });
});

export interface TicketFilterLocationOption {
  location_id: string;
  location_name: string;
  client_id: string;
  client_name: string | null;
}

/**
 * The options behind the two Location `where` filters. Narrowed to one client when the list is
 * filtered to it (then the client name is left off, because every row would carry the same one);
 * otherwise every active tenant location, labelled by client so two "Head office" rows are
 * tellable apart.
 */
export const listTicketFilterLocations = withAuth(async (
  user,
  { tenant },
  clientId?: string | null,
): Promise<TicketFilterLocationOption[]> => {
  await assertInternalReadAccess(user, 'client');
  const { knex } = await createTenantKnex();
  const narrowing = await (await scopeFor(knex, tenant, user)).narrowing('client', 'c');

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const db = tenantDb(trx, tenant);
    const query = db.table('client_locations as loc').where('loc.is_active', true);
    db.tenantJoin(query, 'clients as c', 'c.client_id', 'loc.client_id', { type: 'left' });
    // The scope predicate reads the joined client's id, which equals loc.client_id; a location whose client
    // is out of scope (or has no client row) fails it, so the left join cannot let one through.
    narrowing.apply(query);
    if (clientId) query.where('loc.client_id', clientId);

    const rows = await query
      .select('loc.location_id', 'loc.location_name', 'loc.address_line1', 'loc.client_id', 'c.client_name')
      .orderBy([{ column: 'c.client_name', order: 'asc' }, { column: 'loc.location_name', order: 'asc' }]) as
      Array<{ location_id: string; location_name: string | null; address_line1: string | null; client_id: string; client_name: string | null }>;

    const decideClientRead = await createClientAccessDecider(trx, tenant, user as IUserWithRoles);
    const decisions = await Promise.all(rows.map((row) => decideClientRead({ client_id: row.client_id, client_name: row.client_name })));
    return rows.flatMap((row, index) => {
      const redactedFields = decisions[index]?.redactedFields ?? [];
      if (!decisions[index]?.allowed
        || isClientQuickViewFieldHidden(redactedFields, 'client_id')
        || isClientLocationResourceHidden(redactedFields)) return [];
      const fallbackAddress = isClientLocationFieldHidden(redactedFields, 'address_line1')
        ? null : row.address_line1?.trim();
      return [{
        location_id: isClientLocationFieldHidden(redactedFields, 'location_id') ? '' : row.location_id,
        location_name: isClientLocationFieldHidden(redactedFields, 'location_name')
          ? '' : row.location_name?.trim() || fallbackAddress || row.location_id,
        client_id: row.client_id,
        client_name: clientId || isClientQuickViewFieldHidden(redactedFields, 'client_name') ? null : row.client_name,
      }].filter((option) => Boolean(option.location_id && option.location_name));
    });
  });
});

export interface TicketContactGroupOption {
  group_id: string;
  name: string;
  member_count: number;
  /** Members a ticket email reaches: active, with an email address. */
  mailable_count: number;
  /** Members with an active portal login who cannot see the ticket's board there; 0 with no board. */
  portal_blocked_count: number;
  /** The group new tickets of this client start with. */
  is_client_default: boolean;
}

/** The client's contact groups, for the ticket's contact group picker. */
export const listTicketContactGroupOptions = withAuth(async (
  user,
  { tenant },
  clientId: string,
  boardId?: string | null,
): Promise<TicketContactGroupOption[]> => {
  await assertInternalReadAccess(user, 'contact');
  const { knex } = await createTenantKnex();

  // Co-managed client technicians don't choose groups; an out-of-scope client reads as having none.
  if (await isResolverGovernedUser(knex, { tenant, user })) return [];
  if (!(await (await scopeFor(knex, tenant, user)).permits('client', clientId))) return [];

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const groups: Array<{ group_id: string; name: string; is_client_default: boolean }> = await tenantDb(trx, tenant)
      .table('client_portal_visibility_groups')
      .where({ client_id: clientId })
      .orderBy('name', 'asc')
      .select('group_id', 'name', 'is_client_default');
    const groupIds = groups.map((group) => group.group_id);
    const members = await countMembersForGroups(trx, tenant, { clientId, groupIds });
    const mailable = await countMailableMembersForGroups(trx, tenant, groupIds);
    const blocked = boardId
      ? await countGroupMembersWithoutBoard(trx, tenant, { clientId, groupIds, boardId })
      : new Map<string, number>();
    return groups.map((group) => ({
      group_id: group.group_id,
      name: group.name,
      member_count: members.get(group.group_id) ?? 0,
      mailable_count: mailable.get(group.group_id) ?? 0,
      portal_blocked_count: blocked.get(group.group_id) ?? 0,
      is_client_default: group.is_client_default,
    }));
  });
});

export interface TicketFilterContactGroupOption {
  group_id: string;
  name: string;
  client_id: string;
  /** Null when the list is narrowed to one client, where every row would carry the same name. */
  client_name: string | null;
}

/** The options behind the Contact group `where` filter: one client's groups, or every group in scope. */
export const listTicketFilterContactGroups = withAuth(async (
  user,
  { tenant },
  clientId?: string | null,
): Promise<TicketFilterContactGroupOption[]> => {
  await assertInternalReadAccess(user, 'contact');
  const { knex } = await createTenantKnex();
  const narrowing = await (await scopeFor(knex, tenant, user)).narrowing('client', 'c');

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const db = tenantDb(trx, tenant);
    const query = db.table('client_portal_visibility_groups as g');
    db.tenantJoin(query, 'clients as c', 'c.client_id', 'g.client_id');
    narrowing.apply(query);
    if (clientId) query.where('g.client_id', clientId);

    const rows: Array<Omit<TicketFilterContactGroupOption, 'client_name'> & { client_name: string }> = await query
      .select('g.group_id', 'g.name', 'g.client_id', 'c.client_name')
      .orderBy([{ column: 'c.client_name', order: 'asc' }, { column: 'g.name', order: 'asc' }]);
    return rows.map((row) => ({ ...row, client_name: clientId ? null : row.client_name }));
  });
});

/**
 * Paged/searchable client lookup for the ticket surfaces' async client picker.
 *
 * Tickets-local twin of `searchClientsForPicker` in @alga-psa/clients (which
 * tickets must not import: nx cycle). Both delegate to the same shared model;
 * both require an internal user holding client:read, and both attach the chip
 * tags the viewer's display rules allow.
 */
export const searchClientsForPicker = withAuth(async (
  user,
  { tenant },
  params: SearchClientsForPickerParams = {}
): Promise<TaggedSearchClientsForPickerResult> => {
  const { billingVisible } = await assertInternalClientRowAccess(user);
  const { knex } = await createTenantKnex();

  // Resolved before the picker opens its own transaction; the predicate is applied inside its query.
  const scope = await scopeFor(knex, tenant, user);
  const narrowing = await scope.narrowing('client', 'c');
  const hasRecordPolicies = scope.hasRecordPolicies !== false;
  const needsMatchProjection = hasRecordPolicies || !billingVisible;
  const redactionsById = new Map<string, string[]>();
  const isLookup = Boolean(params.ids?.length);
  const { clients, total } = await searchClientsForPickerModel(knex, tenant, user, params, {
    narrowQuery: (query) => { narrowing.apply(query); },
    includeLogos: !needsMatchProjection,
    includeNameMatches: needsMatchProjection,
    filterClientIds: needsMatchProjection ? async (ids, trx, nameMatches) => {
      const decide = hasRecordPolicies ? await createClientAccessDecider(trx, tenant, user) : null;
      const allowed = new Set<string>();
      // Bound concurrent decisions while evaluating the full matching set.
      for (let offset = 0; offset < ids.length; offset += 100) {
        await Promise.all(ids.slice(offset, offset + 100).map(async (client_id) => {
          const decision = decide ? await decide({ client_id }) : { allowed: true, redactedFields: [] };
          const hidden = (field: string) => isClientQuickViewFieldHidden(decision.redactedFields, field);
          if (!decision.allowed || hidden('client_id')) return;
          // The full search index includes billing and location data. A restricted match
          // must be independently supported by the visible picker label.
          if (nameMatches && (!billingVisible || decision.redactedFields.length > 0)
            && (!nameMatches.has(client_id) || hidden('client_name'))) return;
          if (!isLookup && (
            (params.status !== 'all' && hidden('is_inactive'))
            || (params.clientType && params.clientType !== 'all' && hidden('client_type'))
            || (params.tags?.length && (hidden('tags') || hidden('displayTags')))
          )) return;
          allowed.add(client_id);
          redactionsById.set(client_id, decision.redactedFields);
        }));
      }
      return allowed;
    } : undefined,
  });
  const allowedClients = clients.flatMap((client) => {
    const redactedFields = needsMatchProjection ? redactionsById.get(client.client_id) : [];
    return redactedFields ? [{ client, redactedFields }] : [];
  });
  const tagEligible = allowedClients.filter(({ redactedFields }) =>
    !['client_name', 'tags', 'displayTags'].some(field => isClientQuickViewFieldHidden(redactedFields, field)));
  const tagged = await attachDisplayTags(knex, tenant, user, 'client', tagEligible.map(({ client }) => client), (c) => c.client_id);
  const tagsByClientId = new Map(tagged.map((client) => [client.client_id, client.displayTags ?? []]));
  const projectedClients = allowedClients.flatMap(({ client, redactedFields }) => {
    const projected = projectTicketClientOption({
      allowed: true,
      redactedFields,
      client_id: client.client_id,
      client_name: client.client_name,
      client_type: client.client_type,
      is_inactive: Boolean(client.is_inactive),
      logoUrl: needsMatchProjection ? null : client.logoUrl ?? null,
      lifecycle_status: client.lifecycle_status ?? null,
      default_currency_code: client.default_currency_code ?? null,
      displayTags: tagsByClientId.get(client.client_id) ?? [],
    });
    return projected ? [projected] : [];
  });

  return {
    clients: projectedClients as TaggedSearchClientsForPickerResult['clients'],
    total,
  };
});
