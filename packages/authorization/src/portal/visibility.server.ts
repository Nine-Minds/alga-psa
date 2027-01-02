import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { contactGroupMembershipQuery } from './contactGroupMembers.server';
import type { ContactVisibilityContext, PortalVisibilityScope, ServiceRequestVisibilityScopeType } from './visibility';

function retainVisibilityLock<Query extends Knex.QueryBuilder>(query: Query, lock: boolean): Query {
  if (lock) query.forShare();
  return query;
}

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
  groupBoardIds: string[] | null,
  lock: boolean
): Promise<string[] | null> {
  const boards = await retainVisibilityLock(tenantScopedTable<{ board_id: string; client_portal_visible: boolean | null }>(
    trx,
    'boards',
    tenant
  ).select('board_id', 'client_portal_visible'), lock);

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
  clientId: string,
  lock: boolean
): Promise<{ grantedTicketProfileIds: string[]; defaultBillingProfileId: string | null }> {
  const profiles = await retainVisibilityLock(tenantScopedTable<{
    billing_profile_id: string;
    is_default: boolean;
    client_id: string;
  }>(
    trx,
    'client_billing_profiles',
    tenant
  )
    .where({ client_id: clientId })
    .select('billing_profile_id', 'is_default'), lock);

  const ownedProfileIds = new Set(profiles.map((profile) => profile.billing_profile_id));
  const defaultBillingProfileId =
    profiles.find((profile) => profile.is_default)?.billing_profile_id ?? null;

  const grants = await retainVisibilityLock(tenantScopedTable<{
    billing_profile_id: string;
    contact_name_id: string;
    can_view_profile_tickets: boolean;
  }>(
    trx,
    'billing_profile_contacts',
    tenant
  )
    .where({ contact_name_id: contactId, can_view_profile_tickets: true })
    .select('billing_profile_id'), lock);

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
  contactIds: string[],
  lock: boolean
): Promise<string[]> {
  if (contactIds.length === 0) return [];
  const db = tenantDb(trx, tenant);
  let query: Knex.QueryBuilder = tenantScopedTable(trx, 'asset_associations as aa', tenant);
  query = db.tenantJoin(query, 'asset_group_members as m', 'm.asset_id', 'aa.asset_id');
  query = db.tenantJoin(query, 'asset_groups as g', 'g.group_id', 'm.group_id');
  query = db.tenantJoin(query, 'asset_group_contacts as gc', 'gc.group_id', 'g.group_id');

  const matches = query
    .where({ 'aa.entity_type': 'ticket', 'g.kind': 'shared_workspace', 'gc.role': 'user' })
    .whereIn('gc.contact_name_id', contactIds);
  const rows: Array<{ entity_id: string }> = lock
    ? await matches.select('aa.entity_id').forShare()
    : await matches.distinct('aa.entity_id');

  return [...new Set(rows.map((row) => row.entity_id))];
}

/** FR-E7: the assets that are members of a shared workspace one of `contactIds` uses. */
async function resolveSharedWorkspaceAssetIds(
  trx: Knex.Transaction,
  tenant: string,
  contactIds: string[],
  lock: boolean
): Promise<string[]> {
  if (contactIds.length === 0) return [];
  const db = tenantDb(trx, tenant);
  let query: Knex.QueryBuilder = tenantScopedTable(trx, 'asset_group_members as m', tenant);
  query = db.tenantJoin(query, 'asset_groups as g', 'g.group_id', 'm.group_id');
  query = db.tenantJoin(query, 'asset_group_contacts as gc', 'gc.group_id', 'g.group_id');

  const matches = query
    .where({ 'g.kind': 'shared_workspace', 'gc.role': 'user' })
    .whereIn('gc.contact_name_id', contactIds);
  const rows: Array<{ asset_id: string }> = lock
    ? await matches.select('m.asset_id').forShare()
    : await matches.distinct('m.asset_id');

  return [...new Set(rows.map((row) => row.asset_id))];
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
  clientId: string,
  lock: boolean
): Promise<string[]> {
  const query = tenantScopedTable<{
    contact_name_id: string;
    manager_contact_id: string | null;
    client_id: string | null;
  }>(trx, 'contacts', tenant).where({ client_id: clientId });
  // Lock contacts without a manager too: assigning one can change this hierarchy.
  const edgeQuery = lock ? query : query.whereNotNull('manager_contact_id');
  const edges = await retainVisibilityLock(edgeQuery.select('contact_name_id', 'manager_contact_id'), lock);

  return [contactId, ...collectReportContactIds(edges, contactId)];
}

/** Fails closed: only a stored `false` lifts the restriction; a missing value still limits. */
export function groupLimitsPortalVisibility(group: { limits_portal_visibility?: boolean | null }): boolean {
  return group.limits_portal_visibility !== false;
}

interface ContactGroupGrant {
  group_id: string;
  ticket_scope: PortalVisibilityScope;
  asset_scope: PortalVisibilityScope;
  project_scope: PortalVisibilityScope;
  service_request_scope: ServiceRequestVisibilityScopeType;
  limits_portal_visibility: boolean | null;
}

const isScope = (value: unknown): value is PortalVisibilityScope => value === 'client' || value === 'contact';
const isServiceRequestScope = (value: unknown): value is ServiceRequestVisibilityScopeType => value === 'group' || isScope(value);

/**
 * The groups the contact is in, joined on the contact's own client: a membership left behind in another
 * client's group grants nothing and restricts nothing. Being in a group, limiting or not, also admits
 * the tickets shared with it, on the boards the contact may see.
 */
async function loadContactGroups(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string,
  clientId: string,
  lock = false,
): Promise<ContactGroupGrant[]> {
  const rows: ContactGroupGrant[] = await retainVisibilityLock(contactGroupMembershipQuery(trx, tenant)
    .where({ 'cvgc.contact_name_id': contactId, 'cvg.client_id': clientId })
    .select('cvg.group_id', 'cvg.ticket_scope', 'cvg.asset_scope', 'cvg.project_scope', 'cvg.service_request_scope', 'cvg.limits_portal_visibility')
    .orderBy('cvg.group_id'), lock);
  // A row that arrives without one of these columns is a pre-migration read and
  // has the column default's meaning. Service requests never fall back to
  // `ticket_scope`: a group that does not limit stores 'client' there as filler.
  return rows.map((row) => ({
    ...row,
    asset_scope: row.asset_scope ?? 'client',
    project_scope: row.project_scope ?? 'client',
    service_request_scope: row.service_request_scope ?? 'contact',
  }));
}

/**
 * Whose service requests the contact's groups share, limiting or not. The groups add up: 'client' in
 * any of them wins, otherwise 'group' in any of them, and only the members of the groups that are
 * themselves set to 'group' are shared (`sharedContactIds`). `sameGroupContactIds` is everyone the
 * contact shares any group with, whatever its setting; the `same_visibility_group` policy rule reads it.
 */
async function resolveServiceRequestGroups(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  groups: ContactGroupGrant[],
  lock = false,
): Promise<{ scope: ServiceRequestVisibilityScopeType; sharedContactIds: string[]; sameGroupContactIds: string[] }> {
  if (!groups.every((group) => isServiceRequestScope(group.service_request_scope))) {
    throw new Error('Assigned visibility group has an invalid service request scope');
  }
  if (groups.length === 0) return { scope: 'contact', sharedContactIds: [], sameGroupContactIds: [] };

  const rows: Array<{ group_id: string; contact_name_id: string }> = await retainVisibilityLock(tenantDb(trx, tenant)
    .tenantJoin(
      tenantScopedTable(trx, 'client_portal_visibility_group_contacts as cvgc', tenant) as Knex.QueryBuilder,
      'contacts as c',
      'c.contact_name_id',
      'cvgc.contact_name_id'
    )
    .where({ 'c.client_id': clientId })
    .whereIn('cvgc.group_id', groups.map((group) => group.group_id))
    .select('cvgc.group_id', 'cvgc.contact_name_id'), lock);

  const sharing = new Set(groups.filter((group) => group.service_request_scope === 'group').map((group) => group.group_id));
  const scope = groups.some((group) => group.service_request_scope === 'client') ? 'client' : sharing.size > 0 ? 'group' : 'contact';
  return {
    scope,
    sharedContactIds: [...new Set(rows.filter((row) => sharing.has(row.group_id)).map((row) => row.contact_name_id))],
    sameGroupContactIds: [...new Set(rows.map((row) => row.contact_name_id))],
  };
}

/** The boards each ticket scope reaches through the limiting groups. A board can be in both lists. */
async function resolveGroupBoards(
  trx: Knex.Transaction,
  tenant: string,
  groups: ContactGroupGrant[],
  lock = false,
): Promise<Record<PortalVisibilityScope, string[]>> {
  const rows: Array<{ group_id: string; board_id: string }> = await retainVisibilityLock(tenantDb(trx, tenant)
    .tenantJoin(
      tenantScopedTable(trx, 'client_portal_visibility_group_boards as cvgb', tenant) as Knex.QueryBuilder,
      'boards as b',
      'b.board_id',
      'cvgb.board_id'
    )
    .whereIn('cvgb.group_id', groups.map((group) => group.group_id))
    .select('cvgb.group_id', 'cvgb.board_id'), lock);

  const boardsOf = (scope: PortalVisibilityScope): string[] => {
    const groupIds = new Set(groups.filter((group) => group.ticket_scope === scope).map((group) => group.group_id));
    return [...new Set(rows.filter((row) => groupIds.has(row.group_id)).map((row) => row.board_id))];
  };
  return { client: boardsOf('client'), contact: boardsOf('contact') };
}

/**
 * For each of the client's `groupIds`, how many members with an active portal login cannot see the
 * board there: it is hidden from the portal, or none of the groups that limit the member allows it.
 * A group with no such member is absent.
 */
export async function countGroupMembersWithoutBoard(
  conn: Knex | Knex.Transaction,
  tenant: string,
  { clientId, groupIds, boardId }: { clientId: string; groupIds: readonly string[]; boardId: string }
): Promise<Map<string, number>> {
  if (groupIds.length === 0) return new Map();
  const db = tenantDb(conn, tenant);

  const memberQuery = db.table('client_portal_visibility_group_contacts as cvgc');
  db.tenantJoin(memberQuery, 'contacts as c', 'c.contact_name_id', 'cvgc.contact_name_id');
  db.tenantJoin(memberQuery, 'users as u', 'u.contact_id', 'c.contact_name_id');
  const members: Array<{ group_id: string; contact_name_id: string }> = await memberQuery
    .where({ 'c.client_id': clientId, 'u.user_type': 'client', 'u.is_inactive': false })
    .whereIn('cvgc.group_id', [...groupIds])
    .distinct('cvgc.group_id', 'cvgc.contact_name_id');
  if (members.length === 0) return new Map();

  const board = await tenantScopedTable<{ board_id: string; client_portal_visible: boolean | null }>(conn, 'boards', tenant)
    .where({ board_id: boardId })
    .first('client_portal_visible');
  const allowedByContact = new Map<string, boolean>();
  if (board?.client_portal_visible !== false) {
    const limitingQuery = db.table('client_portal_visibility_group_contacts as cvgc');
    db.tenantJoin(limitingQuery, 'client_portal_visibility_groups as cvg', 'cvg.group_id', 'cvgc.group_id');
    const memberships: Array<{ contact_name_id: string; group_id: string; limits_portal_visibility: boolean | null }> = await limitingQuery
      .where('cvg.client_id', clientId)
      .whereIn('cvgc.contact_name_id', [...new Set(members.map((member) => member.contact_name_id))])
      .select('cvgc.contact_name_id', 'cvg.group_id', 'cvg.limits_portal_visibility');
    const limiting = memberships.filter(groupLimitsPortalVisibility);
    const groupsWithBoard = new Set<string>(limiting.length === 0 ? [] : await tenantScopedTable(conn, 'client_portal_visibility_group_boards', tenant)
      .where({ board_id: boardId })
      .whereIn('group_id', [...new Set(limiting.map((membership) => membership.group_id))])
      .pluck('group_id'));
    for (const { contact_name_id, group_id } of limiting) {
      allowedByContact.set(contact_name_id, Boolean(allowedByContact.get(contact_name_id)) || groupsWithBoard.has(group_id));
    }
    // A member no group limits sees every board that is not hidden.
    for (const { contact_name_id } of members) {
      if (!allowedByContact.has(contact_name_id)) allowedByContact.set(contact_name_id, true);
    }
  }

  const blocked = new Map<string, number>();
  for (const { group_id, contact_name_id } of members) {
    if (!allowedByContact.get(contact_name_id)) blocked.set(group_id, (blocked.get(group_id) ?? 0) + 1);
  }
  return blocked;
}

/**
 * What a contact may read in the portal, from all the contact groups it is in.
 *
 * Only groups that limit take part. Each one grants its own boards with its own ticket scope and the
 * grants add up: a contact with "all tickets" on board 1 and "own tickets" on board 2 gets exactly
 * that. Devices and projects have no board, so the widest scope wins there.
 *
 * Service requests are outside the limit: every group takes part, and a contact in no group sees its
 * own and its reports' requests (see `resolveServiceRequestGroups`).
 */
export async function getClientContactVisibilityContext(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string,
  { lock = false }: { lock?: boolean } = {},
): Promise<ContactVisibilityContext> {
  if (lock && !trx.isTransaction) throw new Error('Visibility locks require a transaction');
  const contact = await retainVisibilityLock(tenantScopedTable<{
    contact_name_id: string;
    client_id: string | null;
    is_client_admin: boolean | null;
  }>(trx, 'contacts', tenant)
    .where({
      contact_name_id: contactId
    })
    .first('contact_name_id', 'client_id', 'is_client_admin'), lock);

  if (!contact || !contact.client_id) {
    throw new Error('Contact not associated with a client');
  }

  const isClientAdmin = contact.is_client_admin ?? false;
  const groups = await loadContactGroups(trx, tenant, contactId, contact.client_id, lock);
  const visibilityGroupIds = groups.map((group) => group.group_id);
  // A non-limiting group is dropped from the restrictions; it never widens the
  // boards or scopes another group allows. Its members still read the tickets
  // shared with it (`visibilityGroupIds`).
  const limiting = groups.filter(groupLimitsPortalVisibility);

  const serviceRequestGroups = await resolveServiceRequestGroups(trx, tenant, contact.client_id, groups, lock);
  const serviceRequestScope = serviceRequestGroups.scope;
  const effectiveServiceRequestScope = isClientAdmin ? 'client' : serviceRequestScope;
  const serviceRequestGrants = (reportingTree: string[] | undefined) => ({
    serviceRequestScope,
    effectiveServiceRequestScope,
    sameGroupContactIds: serviceRequestGroups.sameGroupContactIds,
    ...(effectiveServiceRequestScope === 'group'
      ? { groupContactIds: [...new Set([...(reportingTree ?? [contactId]), ...serviceRequestGroups.sharedContactIds])] }
      : {}),
  });

  if (limiting.length === 0) {
    const visibleContactIds = effectiveServiceRequestScope === 'client'
      ? undefined
      : await resolveVisibleContactIds(trx, tenant, contactId, contact.client_id, lock);
    return {
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin,
      contactId,
      clientId: contact.client_id,
      visibilityGroupIds,
      visibleBoardIds: await resolveVisibleBoardIds(trx, tenant, null, lock),
      // Client scope already sees every ticket of the client, so a profile
      // grant could only ever be a no-op here.
      grantedTicketProfileIds: [],
      defaultBillingProfileId: null,
      assetScope: 'client',
      effectiveAssetScope: 'client',
      projectScope: 'client',
      effectiveProjectScope: 'client',
      ...serviceRequestGrants(visibleContactIds),
      ...(visibleContactIds ? { visibleContactIds } : {}),
    };
  }

  if (!limiting.every((group) => isScope(group.ticket_scope) && isScope(group.asset_scope) && isScope(group.project_scope))) {
    throw new Error('Assigned visibility group has an invalid ticket, asset or project scope');
  }

  const groupBoards = await resolveGroupBoards(trx, tenant, limiting, lock);
  const visibleBoardIds = await resolveVisibleBoardIds(
    trx,
    tenant,
    [...new Set([...groupBoards.client, ...groupBoards.contact])],
    lock,
  ) as string[];
  const wholeClientBoards = new Set(groupBoards.client);
  const hasOwnTicketsBoard = visibleBoardIds.some((boardId) => !wholeClientBoards.has(boardId));
  const ticketScope: PortalVisibilityScope =
    hasOwnTicketsBoard || limiting.every((group) => group.ticket_scope === 'contact') ? 'contact' : 'client';
  const assetScope: PortalVisibilityScope = limiting.some((group) => group.asset_scope === 'client') ? 'client' : 'contact';
  const projectScope: PortalVisibilityScope = limiting.some((group) => group.project_scope === 'client') ? 'client' : 'contact';

  const effectiveTicketScope = isClientAdmin ? 'client' : ticketScope;
  const effectiveAssetScope = isClientAdmin ? 'client' : assetScope;
  const effectiveProjectScope = isClientAdmin ? 'client' : projectScope;
  const wholeClientBoardIds = effectiveTicketScope === 'contact'
    ? visibleBoardIds.filter((boardId) => wholeClientBoards.has(boardId))
    : [];
  // Profile and watcher grants only exist under contact ticket scope. A
  // client-scoped user (and a client admin, whose scope is forced to 'client')
  // already sees every ticket of the client.
  const contactTicketGrants = effectiveTicketScope === 'contact'
    ? {
        ...(await resolveGrantedTicketProfiles(trx, tenant, contactId, contact.client_id, lock)),
        watchGrant: true,
      }
    : { grantedTicketProfileIds: [], defaultBillingProfileId: null };
  // The reports-to subtree serves tickets, devices, projects and service
  // requests alike, so it is resolved when any one of them needs it.
  const needsSubtree =
    effectiveTicketScope === 'contact' ||
    effectiveAssetScope === 'contact' ||
    effectiveProjectScope === 'contact' ||
    effectiveServiceRequestScope !== 'client';
  const visibleContactIds = needsSubtree
    ? await resolveVisibleContactIds(trx, tenant, contactId, contact.client_id, lock)
    : undefined;
  const contactGrants = visibleContactIds ? { ...contactTicketGrants, visibleContactIds } : contactTicketGrants;
  // The shared-workspace grants (FR-E7 / FR-E7b) are resolved to id lists here
  // so the predicates stay plain `IN (...)` restrictions; see
  // resolveSharedWorkspaceTicketIds for why a correlated EXISTS cannot be used.
  // Projects have no membership model, so no project ids are ever resolved.
  const workspaceGrants = {
    ...(effectiveTicketScope === 'contact'
      ? { workspaceTicketIds: await resolveSharedWorkspaceTicketIds(trx, tenant, visibleContactIds ?? [], lock) }
      : {}),
    ...(effectiveAssetScope === 'contact'
      ? { workspaceAssetIds: await resolveSharedWorkspaceAssetIds(trx, tenant, visibleContactIds ?? [], lock) }
      : {}),
  };

  return {
    ticketScope,
    effectiveTicketScope,
    isClientAdmin,
    contactId,
    clientId: contact.client_id,
    visibilityGroupIds,
    visibleBoardIds,
    ...(wholeClientBoardIds.length > 0 ? { wholeClientBoardIds } : {}),
    assetScope,
    effectiveAssetScope,
    projectScope,
    effectiveProjectScope,
    ...serviceRequestGrants(visibleContactIds),
    ...contactGrants,
    ...workspaceGrants,
  };
}
