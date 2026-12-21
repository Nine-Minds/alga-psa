import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  type ContactVisibilityContext,
  VISIBILITY_GROUP_MISMATCH_ERROR,
  VISIBILITY_GROUP_MISSING_ERROR,
} from './visibility';

function tenantScopedTable<Row extends object = Record<string, unknown>>(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(conn, tenant).table<Row>(table);
}

/**
 * Boards flagged client_portal_visible = false are hidden from every portal
 * user, regardless of visibility group. Subtracting them here means every
 * consumer of the context (lists, dashboards, creation, authorization) inherits
 * the rule without knowing about the flag.
 *
 * Returns the group's list untouched (including a literal null for "no group =
 * all boards") when nothing is hidden, so callers that branch on null keep
 * their existing contract.
 */
async function resolveVisibleBoardIds(
  trx: Knex.Transaction,
  tenant: string,
  groupBoardIds: string[] | null
): Promise<string[] | null> {
  const boards = await tenantScopedTable<{ board_id: string; client_portal_visible: boolean | null }>(
    trx,
    'boards',
    tenant
  ).select('board_id', 'client_portal_visible');

  const visible = boards.filter((board) => board.client_portal_visible !== false);
  if (visible.length === boards.length) {
    return groupBoardIds;
  }

  const visibleIds = new Set(visible.map((board) => board.board_id));
  return groupBoardIds === null
    ? [...visibleIds]
    : groupBoardIds.filter((boardId) => visibleIds.has(boardId));
}

/**
 * The billing profiles this contact may read every ticket of, plus their
 * client's default profile.
 *
 * Only called under contact scope: a client-scoped user already sees the whole
 * client, so loading grants for them would be two queries answering a question
 * nobody asked. Grants are filtered to profiles of the contact's *own* client,
 * so an association left behind by a merge cannot leak another client's
 * tickets.
 */
async function resolveGrantedTicketProfiles(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string,
  clientId: string
): Promise<{ grantedTicketProfileIds: string[]; defaultBillingProfileId: string | null }> {
  const profiles = await tenantScopedTable<{
    billing_profile_id: string;
    is_default: boolean;
    client_id: string;
  }>(
    trx,
    'client_billing_profiles',
    tenant
  )
    .where({ client_id: clientId })
    .select('billing_profile_id', 'is_default');

  const ownedProfileIds = new Set(profiles.map((profile) => profile.billing_profile_id));
  const defaultBillingProfileId =
    profiles.find((profile) => profile.is_default)?.billing_profile_id ?? null;

  const grants = await tenantScopedTable<{
    billing_profile_id: string;
    contact_name_id: string;
    can_view_profile_tickets: boolean;
  }>(
    trx,
    'billing_profile_contacts',
    tenant
  )
    .where({ contact_name_id: contactId, can_view_profile_tickets: true })
    .select('billing_profile_id');

  return {
    grantedTicketProfileIds: grants
      .map((grant) => grant.billing_profile_id)
      .filter((profileId) => ownedProfileIds.has(profileId)),
    defaultBillingProfileId,
  };
}

/**
 * FR-E7b: the tickets linked to a shared workspace one of `contactIds` uses.
 *
 * Resolved here, once per request, rather than as a correlated EXISTS inside
 * the ticket predicate: CitusDB cannot push down a subquery that correlates on
 * the distribution column, so the portal ticket list failed outright (0A000,
 * "complex joins are only supported when all distributed tables are joined on
 * their distribution columns"). Every join re-asserts tenant equality through
 * `tenantJoin`, exactly as the correlated form did.
 */
async function resolveSharedWorkspaceTicketIds(
  trx: Knex.Transaction,
  tenant: string,
  contactIds: string[]
): Promise<string[]> {
  if (contactIds.length === 0) return [];
  const db = tenantDb(trx, tenant);
  let query: Knex.QueryBuilder = tenantScopedTable(trx, 'asset_associations as aa', tenant);
  query = db.tenantJoin(query, 'asset_group_members as m', 'm.asset_id', 'aa.asset_id');
  query = db.tenantJoin(query, 'asset_groups as g', 'g.group_id', 'm.group_id');
  query = db.tenantJoin(query, 'asset_group_contacts as gc', 'gc.group_id', 'g.group_id');

  const rows: Array<{ entity_id: string }> = await query
    .where({ 'aa.entity_type': 'ticket', 'g.kind': 'shared_workspace', 'gc.role': 'user' })
    .whereIn('gc.contact_name_id', contactIds)
    .distinct('aa.entity_id');

  return rows.map((row) => row.entity_id);
}

/** FR-E7: the assets that are members of a shared workspace one of `contactIds` uses. */
async function resolveSharedWorkspaceAssetIds(
  trx: Knex.Transaction,
  tenant: string,
  contactIds: string[]
): Promise<string[]> {
  if (contactIds.length === 0) return [];
  const db = tenantDb(trx, tenant);
  let query: Knex.QueryBuilder = tenantScopedTable(trx, 'asset_group_members as m', tenant);
  query = db.tenantJoin(query, 'asset_groups as g', 'g.group_id', 'm.group_id');
  query = db.tenantJoin(query, 'asset_group_contacts as gc', 'gc.group_id', 'g.group_id');

  const rows: Array<{ asset_id: string }> = await query
    .where({ 'g.kind': 'shared_workspace', 'gc.role': 'user' })
    .whereIn('gc.contact_name_id', contactIds)
    .distinct('m.asset_id');

  return rows.map((row) => row.asset_id);
}

/**
 * Everyone below `contactId` in the reports-to tree, transitively, given every
 * (contact, manager) edge of the client. Walks in memory with a visited set, so
 * a cycle the database guard and `assertValidContactManager` both missed
 * terminates instead of looping. The contact itself is never in the result.
 */
export function collectReportContactIds(
  edges: ReadonlyArray<{ contact_name_id: string; manager_contact_id: string | null }>,
  contactId: string
): string[] {
  const reportsByManager = new Map<string, string[]>();
  for (const edge of edges) {
    if (!edge.manager_contact_id) continue;
    const list = reportsByManager.get(edge.manager_contact_id);
    if (list) list.push(edge.contact_name_id);
    else reportsByManager.set(edge.manager_contact_id, [edge.contact_name_id]);
  }

  const visited = new Set<string>([contactId]);
  const reports: string[] = [];
  const queue = [contactId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const report of reportsByManager.get(current) ?? []) {
      if (visited.has(report)) continue;
      visited.add(report);
      reports.push(report);
      queue.push(report);
    }
  }
  return reports;
}

/**
 * Me plus everyone who reports to me, directly or indirectly, within my own
 * client. One query for the client's edges; the walk is in memory.
 */
async function resolveVisibleContactIds(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string,
  clientId: string
): Promise<string[]> {
  const edges = await tenantScopedTable<{
    contact_name_id: string;
    manager_contact_id: string | null;
    client_id: string | null;
  }>(trx, 'contacts', tenant)
    .where({ client_id: clientId })
    .whereNotNull('manager_contact_id')
    .select('contact_name_id', 'manager_contact_id');

  return [contactId, ...collectReportContactIds(edges, contactId)];
}

export async function getClientContactVisibilityContext(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string
): Promise<ContactVisibilityContext> {
  const contact = await tenantScopedTable<{
    contact_name_id: string;
    client_id: string | null;
    portal_visibility_group_id: string | null;
    is_client_admin: boolean | null;
  }>(trx, 'contacts', tenant)
    .where({
      contact_name_id: contactId
    })
    .first('contact_name_id', 'client_id', 'portal_visibility_group_id', 'is_client_admin');

  if (!contact || !contact.client_id) {
    throw new Error('Contact not associated with a client');
  }

  if (!contact.portal_visibility_group_id) {
    const isClientAdmin = contact.is_client_admin ?? false;
    const effectiveServiceRequestScope = isClientAdmin ? 'client' : 'contact';
    const visibleContactIds = effectiveServiceRequestScope === 'contact'
      ? await resolveVisibleContactIds(trx, tenant, contactId, contact.client_id)
      : undefined;
    return {
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin,
      contactId,
      clientId: contact.client_id,
      visibilityGroupId: null,
      visibleBoardIds: await resolveVisibleBoardIds(trx, tenant, null),
      // Client scope already sees every ticket of the client, so a profile
      // grant could only ever be a no-op here.
      grantedTicketProfileIds: [],
      defaultBillingProfileId: null,
      assetScope: 'client',
      effectiveAssetScope: 'client',
      projectScope: 'client',
      effectiveProjectScope: 'client',
      serviceRequestScope: 'contact',
      effectiveServiceRequestScope,
      ...(visibleContactIds ? { visibleContactIds } : {}),
    };
  }

  const group = await tenantScopedTable<{
    group_id: string;
    client_id: string;
    ticket_scope: 'client' | 'contact';
    asset_scope: 'client' | 'contact' | null;
    project_scope: 'client' | 'contact' | null;
    service_request_scope: 'client' | 'contact' | 'group' | null;
  }>(trx, 'client_portal_visibility_groups', tenant)
    .where({
      group_id: contact.portal_visibility_group_id
    })
    .first(
      'group_id',
      'client_id',
      'ticket_scope',
      'asset_scope',
      'project_scope',
      'service_request_scope'
    );

  if (!group) {
    throw new Error(VISIBILITY_GROUP_MISSING_ERROR);
  }

  if (group.client_id !== contact.client_id) {
    throw new Error(VISIBILITY_GROUP_MISMATCH_ERROR);
  }

  if (group.ticket_scope !== 'client' && group.ticket_scope !== 'contact') {
    throw new Error('Assigned visibility group has an invalid ticket scope');
  }

  // The columns are NOT NULL DEFAULT 'client'; a row that arrives without them
  // is a pre-migration read and has the default's meaning.
  const assetScope = group.asset_scope ?? 'client';
  const projectScope = group.project_scope ?? 'client';
  if ((assetScope !== 'client' && assetScope !== 'contact') || (projectScope !== 'client' && projectScope !== 'contact')) {
    throw new Error('Assigned visibility group has an invalid asset or project scope');
  }

  // Pre-migration reads (and old unit fixtures) fall back to ticket_scope, then
  // the narrow 'contact' default; never widen to 'client' through a missing value.
  const serviceRequestScope =
    group.service_request_scope ?? group.ticket_scope ?? 'contact';
  if (
    serviceRequestScope !== 'client' &&
    serviceRequestScope !== 'contact' &&
    serviceRequestScope !== 'group'
  ) {
    throw new Error('Assigned visibility group has an invalid service request scope');
  }

  const boardIds = await tenantDb(trx, tenant)
    .tenantJoin(
      tenantScopedTable<{ board_id: string }>(
        trx,
        'client_portal_visibility_group_boards as cvgb',
        tenant
      ),
      'boards as b',
      'b.board_id',
      'cvgb.board_id'
    )
    .where({
      'cvgb.group_id': contact.portal_visibility_group_id
    })
    .select('cvgb.board_id')
    .then((rows: Array<{ board_id: string }>) => rows.map((row) => row.board_id));

  const effectiveTicketScope = contact.is_client_admin ? 'client' : group.ticket_scope;
  const effectiveAssetScope = contact.is_client_admin ? 'client' : assetScope;
  const effectiveProjectScope = contact.is_client_admin ? 'client' : projectScope;
  const effectiveServiceRequestScope = contact.is_client_admin ? 'client' : serviceRequestScope;
  // Profile and watcher grants only exist under contact ticket scope. A
  // client-scoped user (and a client admin, whose scope is forced to 'client')
  // already sees every ticket of the client.
  const contactTicketGrants = effectiveTicketScope === 'contact'
    ? {
        ...(await resolveGrantedTicketProfiles(trx, tenant, contactId, contact.client_id)),
        watchGrant: true,
      }
    : { grantedTicketProfileIds: [], defaultBillingProfileId: null };
  // The reports-to subtree serves tickets, devices, projects and service
  // requests alike, so it is resolved when any one of them is contact/group scoped.
  const needsSubtree =
    effectiveTicketScope === 'contact' ||
    effectiveAssetScope === 'contact' ||
    effectiveProjectScope === 'contact' ||
    effectiveServiceRequestScope === 'contact' ||
    effectiveServiceRequestScope === 'group';
  const visibleContactIds = needsSubtree
    ? await resolveVisibleContactIds(trx, tenant, contactId, contact.client_id)
    : undefined;

  // Group-scoped service requests see contacts in the same visibility group plus
  // the viewer's reporting tree. Resolved once, with a simple indexed query —
  // never a correlated subquery inside the visibility predicate.
  let groupContactIds: string[] | undefined;
  if (effectiveServiceRequestScope === 'group') {
    const memberRows = await tenantScopedTable<{ contact_name_id: string }>(
      trx,
      'contacts',
      tenant
    )
      .where('client_id', contact.client_id)
      .where('portal_visibility_group_id', contact.portal_visibility_group_id as string)
      .select('contact_name_id');
    groupContactIds = Array.from(
      new Set([
        ...(visibleContactIds ?? [contactId]),
        ...memberRows
          .map((row) => row.contact_name_id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ])
    );
  }

  const contactGrants = visibleContactIds ? { ...contactTicketGrants, visibleContactIds } : contactTicketGrants;
  // The shared-workspace grants (FR-E7 / FR-E7b) are resolved to id lists here
  // so the predicates stay plain `IN (...)` restrictions; see
  // resolveSharedWorkspaceTicketIds for why a correlated EXISTS cannot be used.
  // Projects have no membership model, so no project ids are ever resolved.
  const workspaceGrants = {
    ...(effectiveTicketScope === 'contact'
      ? { workspaceTicketIds: await resolveSharedWorkspaceTicketIds(trx, tenant, visibleContactIds ?? []) }
      : {}),
    ...(effectiveAssetScope === 'contact'
      ? { workspaceAssetIds: await resolveSharedWorkspaceAssetIds(trx, tenant, visibleContactIds ?? []) }
      : {}),
  };

  return {
    ticketScope: group.ticket_scope,
    effectiveTicketScope,
    isClientAdmin: contact.is_client_admin ?? false,
    contactId,
    clientId: contact.client_id,
    visibilityGroupId: contact.portal_visibility_group_id,
    visibleBoardIds: await resolveVisibleBoardIds(trx, tenant, boardIds),
    assetScope,
    effectiveAssetScope,
    projectScope,
    effectiveProjectScope,
    serviceRequestScope,
    effectiveServiceRequestScope,
    ...(groupContactIds ? { groupContactIds } : {}),
    ...contactGrants,
    ...workspaceGrants,
  };
}
