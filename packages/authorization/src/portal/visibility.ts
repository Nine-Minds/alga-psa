import type { Knex } from 'knex';

// ---------------------------------------------------------------------------
// Client-portal visibility: the single definition of "what may this portal
// contact read".
//
// The resolver (visibility.server.ts) turns a contact into a
// ContactVisibilityContext. The predicates below turn that context into either
// a SQL restriction (applyTicketVisibilityFilter) or an in-memory decision
// (ticketMatchesVisibility). The two facets live side by side, and the kernel's
// `contact_visibility` template calls them, so the portal list, the REST API
// and the kernel paths cannot drift apart.
//
// Every grant is optional on the context and every adapter column is optional
// on the call: a producer or call site that has not been taught about a grant
// *narrows* visibility, it never widens it.
// ---------------------------------------------------------------------------

export type PortalVisibilityScope = 'client' | 'contact';
export type ServiceRequestVisibilityScopeType = 'client' | 'contact' | 'group';

/** The part of the context the ticket predicates need. */
export interface TicketVisibilityScope {
  effectiveTicketScope: PortalVisibilityScope;
  contactId: string;
  clientId: string;
  /** null = every board of the tenant that the portal exposes. */
  visibleBoardIds: string[] | null;
  /**
   * Boards of `visibleBoardIds` on which this contact reads every ticket of the
   * client although the scope is 'contact': a contact group grants its own
   * boards with its own scope, so a contact in one group with scope 'client'
   * and another with scope 'contact' is unrestricted on the first group's
   * boards only. Only consulted under contact scope. Absent or empty narrows.
   */
  wholeClientBoardIds?: string[];
  /**
   * Billing profiles this contact may see *every* ticket of, from
   * `billing_profile_contacts.can_view_profile_tickets`. Empty for almost
   * everyone: it is an explicit per-contact grant, not something a manager
   * designation confers. Only consulted under contact scope.
   */
  grantedTicketProfileIds?: string[];
  /**
   * The contact's client's default billing profile. A ticket with no profile
   * of its own belongs to it by the attribution chain, so granting the default
   * has to also reveal the NULLs — otherwise a manager of the only profile a
   * client has would see nothing.
   */
  defaultBillingProfileId?: string | null;
  /**
   * The contact plus everyone who reports to them, directly or indirectly
   * (`contacts.manager_contact_id`). Only populated under contact scope. When
   * absent the contact sees only their own records.
   */
  visibleContactIds?: string[];
  /**
   * Contact-scoped users can read tickets they actively watch. Only takes
   * effect when the call site also supplies `watchListColumn`.
   */
  watchGrant?: boolean;
  /**
   * FR-E7b: tickets linked to a shared workspace this contact (or one of their
   * reports) uses, resolved once per request by the context builder. The grant
   * used to be a correlated EXISTS inside the predicate, which CitusDB refuses
   * to push down on a distributed table (0A000). Absent or empty narrows.
   */
  workspaceTicketIds?: string[];
  /**
   * Every contact group of the contact's own client it is in, limiting or not.
   * Contact-scoped users can read and act on the tickets shared with one of
   * them. The contact's own memberships only: a manager gets nothing from a
   * group that just a report is in. Only takes effect when the call site also
   * supplies `contactGroupColumn`. Absent or empty narrows.
   */
  visibilityGroupIds?: string[];
}

export interface ContactVisibilityContext extends TicketVisibilityScope, ContactOwnedVisibilityScope {
  ticketScope: PortalVisibilityScope;
  isClientAdmin: boolean;
  visibilityGroupIds: string[];
  /**
   * Devices and projects are scoped independently of tickets
   * (`client_portal_visibility_groups.asset_scope` / `project_scope`). The
   * effective value is forced to 'client' for client admins and for contacts
   * with no limiting group, exactly like `effectiveTicketScope`. They have no
   * board to split by, so with several groups the widest scope wins. Absent = the producer
   * predates the grant, which the filters below read as 'contact' (narrow).
   */
  assetScope?: PortalVisibilityScope;
  effectiveAssetScope?: PortalVisibilityScope;
  projectScope?: PortalVisibilityScope;
  effectiveProjectScope?: PortalVisibilityScope;
  /**
   * The widest `service_request_scope` of the contact's groups, limiting or
   * not; 'contact' with no group. Forced to 'client' for client admins.
   */
  serviceRequestScope?: ServiceRequestVisibilityScopeType;
  effectiveServiceRequestScope?: ServiceRequestVisibilityScopeType;
  /**
   * Contacts admitted under 'group' service-request scope: the viewer's
   * self/reports tree plus the members of those of its groups that are
   * themselves set to 'group'. Absent narrows.
   */
  groupContactIds?: string[];
  /**
   * Everyone who shares at least one contact group with the viewer, whatever
   * the group's settings; empty when it is in none. Read by the
   * `same_visibility_group` policy rule only, never by the predicates here.
   */
  sameGroupContactIds?: string[];
}

/** What the asset / project predicates need from a context. */
export interface ContactOwnedVisibilityScope {
  contactId: string;
  clientId: string;
  visibleContactIds?: string[];
  /**
   * FR-E7: assets that are members of a shared workspace this contact (or one
   * of their reports) uses, resolved once per request by the context builder —
   * same reason as `workspaceTicketIds`. Absent or empty narrows.
   */
  workspaceAssetIds?: string[];
  /**
   * The project equivalent. Nothing populates it today (there is no project
   * membership model), so the project predicate narrows exactly as before; it
   * is kept entity-specific so a future grant can never be satisfied by asset
   * ids.
   */
  workspaceProjectIds?: string[];
}

/** A ticket as the in-memory predicate sees it. Missing fields never widen. */
export interface TicketVisibilityRecord {
  clientId?: string | null;
  boardId?: string | null;
  contactId?: string | null;
  /**
   * `undefined` = the caller did not load the column (profile grants cannot
   * match); `null` = the ticket has no profile of its own.
   */
  billingProfileId?: string | null;
  /** Contact ids of the ticket's *active* contact watch-list entries. */
  watcherContactIds?: string[];
  /** The contact group the ticket is shared with. */
  contactGroupId?: string | null;
}

export interface TicketVisibilityColumns {
  boardColumn: string;
  contactColumn: string;
  billingProfileColumn?: string;
  /**
   * The JSONB `attributes` column of the ticket; the watch list is its
   * `watch_list` array (see shared/lib/tickets/watchList.ts).
   */
  watchListColumn?: string;
  /** The ticket's `contact_group_id`: admits the tickets shared with a group the contact is in. */
  contactGroupColumn?: string;
  /**
   * FR-E7b: when given, contact scope also admits the OPEN tickets listed in
   * `workspaceTicketIds` — the tickets linked to a shared workspace this
   * contact uses. A hot desk has no single requester, so a colleague's ticket
   * about the shared PC is the contact's business too — read-only unless they
   * are requester or watcher, which the surface decides from
   * `ticketMatchesVisibility`.
   *
   * Pass this on read paths only. A write gate that admits workspace tickets
   * would let a colleague comment on or close a ticket that is not theirs.
   */
  sharedWorkspaceTickets?: { ticketIdColumn: string; closedColumn: string };
}

/** The ids whose records this contact may see: always includes the contact. */
export function resolveVisibleContactIds(scope: {
  contactId: string;
  visibleContactIds?: string[];
}): string[] {
  const ids = new Set<string>([scope.contactId]);
  for (const id of scope.visibleContactIds ?? []) {
    if (typeof id === 'string' && id.length > 0) ids.add(id);
  }
  return Array.from(ids);
}

function profileGrantShape(scope: TicketVisibilityScope): {
  grantedProfileIds: string[];
  includesUnattributed: boolean;
} {
  const grantedProfileIds = scope.grantedTicketProfileIds ?? [];
  const defaultProfileId = scope.defaultBillingProfileId ?? null;
  return {
    grantedProfileIds,
    includesUnattributed: defaultProfileId !== null && grantedProfileIds.includes(defaultProfileId),
  };
}

function assertValidTicketScope(scope: TicketVisibilityScope): void {
  if (scope.effectiveTicketScope !== 'client' && scope.effectiveTicketScope !== 'contact') {
    throw new Error('Ticket visibility context has an invalid effective scope');
  }
  if (scope.effectiveTicketScope === 'contact' && !scope.contactId) {
    throw new Error('Contact-scoped ticket visibility requires a contact');
  }
}

/** Ticket authorization only; board discovery for creation has no contact predicate. */
export function applyTicketVisibilityFilter(
  query: Knex.QueryBuilder,
  visibility: TicketVisibilityScope,
  { boardColumn, contactColumn, billingProfileColumn, watchListColumn, contactGroupColumn, sharedWorkspaceTickets }: TicketVisibilityColumns
): Knex.QueryBuilder {
  assertValidTicketScope(visibility);
  const { visibleBoardIds } = visibility;
  if (visibleBoardIds !== null) {
    if (visibleBoardIds.length === 0) {
      query.whereRaw('1 = 0');
      return query;
    }
    query.whereIn(boardColumn, visibleBoardIds);
  }

  if (visibility.effectiveTicketScope === 'contact') {
    const contactIds = resolveVisibleContactIds(visibility);
    const { grantedProfileIds, includesUnattributed } = profileGrantShape(visibility);
    // Omitting an adapter column *narrows*: a call site that has not been
    // taught about profiles, watchers or groups cannot accidentally widen what a
    // portal user reads.
    const workspaceTicketIds = visibility.workspaceTicketIds ?? [];
    const useProfiles = Boolean(billingProfileColumn) && grantedProfileIds.length > 0;
    const useWatch = Boolean(watchListColumn) && visibility.watchGrant === true;
    const contactGroupIds = visibility.visibilityGroupIds ?? [];
    const useContactGroups = Boolean(contactGroupColumn) && contactGroupIds.length > 0;
    const useWorkspace = Boolean(sharedWorkspaceTickets) && workspaceTicketIds.length > 0;
    const wholeClientBoardIds = visibility.wholeClientBoardIds ?? [];
    const useWholeClientBoards = wholeClientBoardIds.length > 0;

    if (!useProfiles && !useWatch && !useContactGroups && !useWorkspace && !useWholeClientBoards) {
      // Draft OQ1 policy: NULL contacts do not satisfy equality. Admins resolve
      // to client scope, while retaining the same board restriction above.
      if (contactIds.length === 1) {
        query.where(contactColumn, contactIds[0]);
      } else {
        query.whereIn(contactColumn, contactIds);
      }
      return query;
    }

    query.where((builder: Knex.QueryBuilder) => {
      if (contactIds.length === 1) {
        builder.where(contactColumn, contactIds[0]);
      } else {
        builder.whereIn(contactColumn, contactIds);
      }
      if (useWholeClientBoards) {
        builder.orWhereIn(boardColumn, wholeClientBoardIds);
      }
      if (useProfiles) {
        builder.orWhereIn(billingProfileColumn as string, grantedProfileIds);
        if (includesUnattributed) {
          builder.orWhereNull(billingProfileColumn as string);
        }
      }
      if (useWatch) {
        builder.orWhereRaw("(?? -> 'watch_list') @> ?::jsonb", [
          watchListColumn as string,
          JSON.stringify([{ entity_type: 'contact', entity_id: visibility.contactId, active: true }]),
        ]);
      }
      if (useContactGroups) {
        builder.orWhereIn(contactGroupColumn as string, contactGroupIds);
      }
      if (useWorkspace) {
        const workspace = sharedWorkspaceTickets as { ticketIdColumn: string; closedColumn: string };
        // FR-E7b says *open* tickets: a closed ticket about the hot desk is
        // history that belongs to its requester, not to today's occupant.
        builder.orWhere((workspaceBuilder: Knex.QueryBuilder) => {
          workspaceBuilder
            .whereIn(workspace.ticketIdColumn, workspaceTicketIds)
            .whereRaw('?? IS NOT TRUE', [workspace.closedColumn]);
        });
      }
    });
  }
  return query;
}

/**
 * In-memory equivalent of `applyTicketVisibilityFilter`, plus the client
 * restriction every SQL call site applies separately (`client_id = ...`).
 * Never throws: an unusable context simply matches nothing.
 */
export function ticketMatchesVisibility(
  record: TicketVisibilityRecord | null | undefined,
  scope: TicketVisibilityScope | null | undefined
): boolean {
  if (!record || !scope || !scope.clientId) return false;
  if (record.clientId !== scope.clientId) return false;

  const { visibleBoardIds } = scope;
  if (visibleBoardIds !== null && !(record.boardId && visibleBoardIds.includes(record.boardId))) {
    return false;
  }

  if (scope.effectiveTicketScope === 'client') return true;
  if (scope.effectiveTicketScope !== 'contact' || !scope.contactId) return false;

  if (record.boardId && scope.wholeClientBoardIds?.includes(record.boardId)) return true;

  if (record.contactId && resolveVisibleContactIds(scope).includes(record.contactId)) {
    return true;
  }

  const { grantedProfileIds, includesUnattributed } = profileGrantShape(scope);
  if (grantedProfileIds.length > 0 && record.billingProfileId !== undefined) {
    if (record.billingProfileId === null ? includesUnattributed : grantedProfileIds.includes(record.billingProfileId)) {
      return true;
    }
  }

  if (scope.watchGrant === true && record.watcherContactIds?.includes(scope.contactId)) {
    return true;
  }
  if (record.contactGroupId && scope.visibilityGroupIds?.includes(record.contactGroupId)) {
    return true;
  }
  return false;
}

/**
 * Contact ids of the *active* contact entries on a ticket's `attributes`
 * (`attributes.watch_list`). Matches on the resolved `entity_id` only, never on
 * email; the SQL predicate matches the same shape.
 */
export function extractActiveWatcherContactIds(attributes: unknown): string[] {
  if (!attributes || typeof attributes !== 'object') return [];
  const watchList = (attributes as Record<string, unknown>).watch_list;
  if (!Array.isArray(watchList)) return [];
  const ids = new Set<string>();
  for (const entry of watchList) {
    if (!entry || typeof entry !== 'object') continue;
    const { entity_type, entity_id, active } = entry as Record<string, unknown>;
    if (entity_type === 'contact' && active === true && typeof entity_id === 'string' && entity_id) {
      ids.add(entity_id);
    }
  }
  return Array.from(ids);
}

// ---------------------------------------------------------------------------
// Assets and projects: one assigned contact per record
// (`assets.contact_name_id`, `projects.contact_name_id`).
//
// Under client scope a record is visible when it belongs to the client; under
// contact scope it must additionally be assigned to me or someone who reports
// to me. Unassigned records are hidden from contact-scoped users, the same rule
// contact-less tickets follow. A context with no effective scope reads as
// 'contact', so an unaware producer narrows.
// ---------------------------------------------------------------------------

export interface ContactOwnedColumns {
  /** The record's assigned-contact column, e.g. `assets.contact_name_id`. */
  contactColumn: string;
  /** When given, the client restriction is applied here too: one choke point. */
  clientColumn?: string;
  /**
   * FR-E7: when given, contact scope also admits the records the context
   * resolved as shared-workspace members (`workspaceAssetIds` for devices,
   * `workspaceProjectIds` for projects). The column is the row's own id, which
   * the predicate matches against that list.
   */
  sharedWorkspace?: { sharedWorkspaceIdColumn: string };
}

type ContactOwnedContext = ContactOwnedVisibilityScope & {
  effectiveAssetScope?: PortalVisibilityScope;
  effectiveProjectScope?: PortalVisibilityScope;
};

function applyContactOwnedFilter(
  query: Knex.QueryBuilder,
  scope: ContactOwnedVisibilityScope,
  effectiveScope: PortalVisibilityScope | undefined,
  { contactColumn, clientColumn, sharedWorkspace }: ContactOwnedColumns,
  workspaceIds: string[]
): Knex.QueryBuilder {
  if (!scope.clientId) {
    query.whereRaw('1 = 0');
    return query;
  }
  if (clientColumn) {
    query.where(clientColumn, scope.clientId);
  }
  if (effectiveScope === 'client') {
    return query;
  }
  if (!scope.contactId) {
    query.whereRaw('1 = 0');
    return query;
  }
  const contactIds = resolveVisibleContactIds(scope);

  // A call site that has not been taught about workspaces, or a context that
  // resolved none, narrows to the assignment rule.
  if (!sharedWorkspace || workspaceIds.length === 0) {
    if (contactIds.length === 1) {
      query.where(contactColumn, contactIds[0]);
    } else {
      query.whereIn(contactColumn, contactIds);
    }
    return query;
  }

  // FR-E7: a hot desk has no single assignee, so its members would otherwise be
  // invisible to the very people who use them.
  query.where(function orAssignedOrWorkspace(this: Knex.QueryBuilder) {
    this.whereIn(contactColumn, contactIds).orWhereIn(sharedWorkspace.sharedWorkspaceIdColumn, workspaceIds);
  });
  return query;
}

function contactOwnedMatches(
  record: { clientId?: string | null; contactId?: string | null } | null | undefined,
  scope: ContactOwnedVisibilityScope | null | undefined,
  effectiveScope: PortalVisibilityScope | undefined
): boolean {
  if (!record || !scope || !scope.clientId) return false;
  if (record.clientId !== scope.clientId) return false;
  if (effectiveScope === 'client') return true;
  if (!scope.contactId || !record.contactId) return false;
  return resolveVisibleContactIds(scope).includes(record.contactId);
}

export function applyAssetVisibilityFilter(
  query: Knex.QueryBuilder,
  visibility: ContactOwnedContext,
  columns: ContactOwnedColumns
): Knex.QueryBuilder {
  return applyContactOwnedFilter(
    query,
    visibility,
    visibility.effectiveAssetScope,
    columns,
    visibility.workspaceAssetIds ?? []
  );
}

export function applyProjectVisibilityFilter(
  query: Knex.QueryBuilder,
  visibility: ContactOwnedContext,
  columns: ContactOwnedColumns
): Knex.QueryBuilder {
  return applyContactOwnedFilter(
    query,
    visibility,
    visibility.effectiveProjectScope,
    columns,
    visibility.workspaceProjectIds ?? []
  );
}

/** In-memory twin of `applyAssetVisibilityFilter` (client restriction included). Never throws. */
export function assetMatchesVisibility(
  record: {
    clientId?: string | null;
    contactId?: string | null;
    /** User contacts for a shared workspace containing this asset, when loaded. */
    sharedWorkspaceContactIds?: string[];
  } | null | undefined,
  visibility: ContactOwnedContext | null | undefined
): boolean {
  if (contactOwnedMatches(record, visibility, visibility?.effectiveAssetScope)) return true;
  if (!record || !visibility || visibility.effectiveAssetScope === 'client') return false;
  if (record.clientId !== visibility.clientId || !visibility.contactId) return false;
  const visibleContactIds = resolveVisibleContactIds(visibility);
  return (record.sharedWorkspaceContactIds ?? []).some((contactId) => visibleContactIds.includes(contactId));
}

/** In-memory twin of `applyProjectVisibilityFilter` (client restriction included). Never throws. */
export function projectMatchesVisibility(
  record: { clientId?: string | null; contactId?: string | null } | null | undefined,
  visibility: ContactOwnedContext | null | undefined
): boolean {
  return contactOwnedMatches(record, visibility, visibility?.effectiveProjectScope);
}

// ---------------------------------------------------------------------------
// Service requests: each submission belongs to one client and is attributed to
// the requester contact (`service_request_submissions.contact_id`).
//
// 'client' admits every submission of the client. 'contact' admits the contact
// and their manager reporting tree. 'group' additionally admits the members of
// the contact groups set to 'group'; the resolver precomputes that id list
// once per request so the predicate stays a plain IN clause (Citus-safe).
// Missing/invalid scope narrows to 'contact'; missing context fails closed.
// ---------------------------------------------------------------------------

export interface ServiceRequestVisibilityScope {
  contactId: string;
  clientId: string;
  effectiveServiceRequestScope?: ServiceRequestVisibilityScopeType;
  serviceRequestScope?: ServiceRequestVisibilityScopeType;
  visibleContactIds?: string[];
  groupContactIds?: string[];
}

export interface ServiceRequestVisibilityColumns {
  clientColumn: string;
  contactColumn: string;
}

export interface ServiceRequestVisibilityRecord {
  clientId?: string | null;
  contactId?: string | null;
}

function effectiveServiceRequestScopeOf(
  scope: ServiceRequestVisibilityScope
): ServiceRequestVisibilityScopeType {
  const raw = scope.effectiveServiceRequestScope;
  return raw === 'client' || raw === 'contact' || raw === 'group' ? raw : 'contact';
}

function hasServiceRequestViewer(scope: ServiceRequestVisibilityScope | null | undefined): scope is ServiceRequestVisibilityScope {
  return typeof scope?.clientId === 'string' && scope.clientId.trim().length > 0
    && typeof scope.contactId === 'string' && scope.contactId.trim().length > 0;
}

/** Contact ids admitted under contact/group service-request scope. Always includes the contact. */
export function resolveServiceRequestAllowedContactIds(
  scope: ServiceRequestVisibilityScope
): string[] {
  const ids = new Set<string>();
  if (typeof scope.contactId === 'string' && scope.contactId.length > 0) {
    ids.add(scope.contactId);
  }
  for (const id of scope.visibleContactIds ?? []) {
    if (typeof id === 'string' && id.length > 0) ids.add(id);
  }
  if (effectiveServiceRequestScopeOf(scope) === 'group') {
    for (const id of scope.groupContactIds ?? []) {
      if (typeof id === 'string' && id.length > 0) ids.add(id);
    }
  }
  return Array.from(ids);
}

/**
 * SQL restriction for client-portal service-request reads. Applies the client
 * restriction as well as the contact/group restriction, so every read path
 * has one choke point.
 */
export function applyServiceRequestVisibilityFilter(
  query: Knex.QueryBuilder,
  visibility: ServiceRequestVisibilityScope,
  { clientColumn, contactColumn }: ServiceRequestVisibilityColumns
): Knex.QueryBuilder {
  if (!hasServiceRequestViewer(visibility) || !clientColumn || !contactColumn) {
    query.whereRaw('1 = 0');
    return query;
  }
  query.where(clientColumn, visibility.clientId);

  const effective = effectiveServiceRequestScopeOf(visibility);
  if (effective === 'client') return query;
  const contactIds = resolveServiceRequestAllowedContactIds(visibility);
  if (contactIds.length === 0) {
    query.whereRaw('1 = 0');
  } else if (contactIds.length === 1) {
    query.where(contactColumn, contactIds[0]);
  } else {
    query.whereIn(contactColumn, contactIds);
  }
  return query;
}

/**
 * In-memory twin of `applyServiceRequestVisibilityFilter` (client restriction
 * included). Never throws; an unusable context matches nothing.
 */
export function serviceRequestMatchesVisibility(
  record: ServiceRequestVisibilityRecord | null | undefined,
  scope: ServiceRequestVisibilityScope | null | undefined
): boolean {
  if (!record || !hasServiceRequestViewer(scope)) return false;
  if (record.clientId !== scope.clientId) return false;

  const effective = effectiveServiceRequestScopeOf(scope);
  if (effective === 'client') return true;
  if (!record.contactId) return false;
  return resolveServiceRequestAllowedContactIds(scope).includes(record.contactId);
}
