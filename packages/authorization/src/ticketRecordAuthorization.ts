import { assembleAuthorizationSubject } from './subject/assemble';
import { probeTenantAuthorizationScope } from './subject/tenantScope';
import { isClientUserType, isMspPrincipalUserType } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { ITicket, IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from './rbac';
import { projectReadableRecord } from './recordProjection';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  type AuthorizationRecord,
  type AuthorizationRequestCache,
  type AuthorizationSubject,
  type RelationshipRule,
} from './kernel';
import type { AuthorizationKernel } from './kernel';
import { createClientScopeContext } from './clientScopeAuthorization';
import {
  authorizationEvaluationSnapshotQuery, bundleNarrowingRuleFromRow, loadAuthorizationEvaluationSnapshot,
  type AuthorizationEvaluationSnapshot,
} from './bundles/service';
import { builtinResolverSubjectsExistExpression, loadBuiltinResolverFacts, resolveAppliedBuiltinResolvers } from './kernel/builtinRuleResolvers';
import { extractActiveWatcherContactIds } from './portal/visibility';
import type { ContactVisibilityContext } from './portal/visibility';
import { getClientContactVisibilityContext } from './portal/visibility.server';

/**
 * Per-record ticket authorization for server actions.
 *
 * Server actions cannot rely on `hasPermission('ticket', 'read'|'update')`
 * alone: that is coarse RBAC and does not apply the bundle/relationship
 * narrowing an internal principal can be subject to. This mirrors the kernel
 * evaluation in `ticketActions.ts:getTicketById`/`getTicketsForList` so every
 * ticket-scoped sub-resource (e.g. external links) resolves the owning ticket
 * and evaluates the same policy before reading or mutating it.
 *
 * Server-only: imports the authorization kernel and client-portal visibility.
 *
 * Lives in `@alga-psa/authorization` (not `@alga-psa/tickets`) so layers below tickets, such as inventory,
 * can run the same record check; `@alga-psa/tickets/lib/ticketRecordAuthorization` re-exports it.
 */

type Conn = Knex | Knex.Transaction;

function tenantScopedTable(conn: Conn, tenant: string, table: string): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table) as Knex.QueryBuilder;
}

export function toTicketAuthorizationRecord(ticket: Partial<TicketRecordRow>): AuthorizationRecord {
  // Only the primary assignee grants ticket read authorization. Do not trust
  // `ticket_resources.additional_user_id` as an authorization assignment because
  // time-entry workflows can create those rows without ticket row-level access.
  const assignees = new Set<string>();
  if (ticket.assigned_to) assignees.add(ticket.assigned_to);
  return {
    id: ticket.ticket_id ?? null,
    ownerUserId: ticket.entered_by ?? null,
    assignedUserIds: Array.from(assignees),
    clientId: ticket.client_id ?? null,
    boardId: ticket.board_id ?? null,
    contactId: ticket.contact_name_id ?? null,
    // `undefined` (column not selected) can never satisfy a profile grant.
    billingProfileId: ticket.billing_profile_id,
    watcherContactIds: extractActiveWatcherContactIds(ticket.attributes),
    contactGroupId: ticket.contact_group_id ?? null,
    teamIds: ticket.assigned_team_id ? [ticket.assigned_team_id] : [],
  };
}

export async function resolveClientVisibility(
  trx: Conn,
  tenant: string,
  user: Pick<IUserWithRoles, 'user_type' | 'contact_id'>,
  requestCache?: AuthorizationRequestCache,
): Promise<ContactVisibilityContext | null | undefined> {
  // `undefined` = internal principal (no portal narrowing).
  if (isMspPrincipalUserType(user.user_type)) return undefined;
  // `null` = client principal whose visibility cannot be established: deny all.
  const contactId = user.contact_id;
  if (!contactId) return null;
  const load = async () => {
    try {
      return await getClientContactVisibilityContext(trx as Knex.Transaction, tenant, contactId);
    } catch {
      return null;
    }
  };
  if (!requestCache) return load();
  const key = `portal-contact-visibility:${tenant}:${contactId}`;
  const cached = requestCache.get<Promise<ContactVisibilityContext | null>>(key);
  if (cached) return cached;
  const pending = load();
  requestCache.set(key, pending);
  return pending;
}

interface TicketAuthorizationContext {
  authorizationSubject: AuthorizationSubject;
  selectedBoardIds: string[] | undefined;
  contactVisibility: ContactVisibilityContext | null | undefined;
  authorizationKernel: ReturnType<typeof createAuthorizationKernel>;
  requestCache: RequestLocalAuthorizationCache;
}

/**
 * The evaluation snapshot and, when a built-in rule resolver may have a subject in the tenant, its facts for the
 * subject. The snapshot statement carries the resolvers' tenant gate (the same one the subject resolver's tenant
 * probe asks), so a tenant with no resolver subject issues that one statement and never reads a resolver's
 * feature tables. Only a tenant the gate does not rule out pays a second statement for the facts. With no fact
 * source registered this is exactly the snapshot load.
 */
async function loadSnapshotWithResolverFacts(
  trx: Conn,
  subject: Pick<AuthorizationSubject, 'tenant' | 'userId' | 'apiKeyId'>,
): Promise<{ snapshot: AuthorizationEvaluationSnapshot; resolverFacts?: Record<string, unknown> }> {
  const subjectsExist = builtinResolverSubjectsExistExpression(trx, subject.tenant);
  if (!subjectsExist) return { snapshot: await loadAuthorizationEvaluationSnapshot(trx, subject) };
  const row = await trx.queryBuilder()
    .select(authorizationEvaluationSnapshotQuery(trx, subject).as('snapshot'), trx.raw('? as "resolverSubjects"', [subjectsExist]))
    .first();
  // A missing part is a failed load, never "no facts": the subject gets no decision.
  if (!row?.snapshot || typeof row.resolverSubjects !== 'boolean') throw new Error('Authorization context unavailable');
  const snapshot = row.snapshot as AuthorizationEvaluationSnapshot;
  if (!row.resolverSubjects) return { snapshot };
  return { snapshot, resolverFacts: await loadBuiltinResolverFacts(trx, subject) };
}

// LEVERAGE: pattern ticket-authorization-context — near-duplicate of createTicketAuthorizationContext in actions/optimizedTicketActions.ts (and ticketActions.ts); a shared builder would remove the drift that dropped contact visibility here.
export async function createTicketAuthorizationContext(
  trx: Conn,
  tenant: string,
  user: IUserWithRoles,
): Promise<TicketAuthorizationContext> {
  const { snapshot, resolverFacts } = await loadSnapshotWithResolverFacts(trx, {
    tenant,
    userId: user.user_id,
    apiKeyId:
      (user as IUserWithRoles & { apiKeyId?: string | null; api_key_id?: string | null }).apiKeyId ??
      (user as IUserWithRoles & { api_key_id?: string | null }).api_key_id ??
      null,
  });
  // The snapshot is the loaded facts; the subject is assembled by the shared resolver step.
  const authorizationSubject: AuthorizationSubject = assembleAuthorizationSubject({
    tenant,
    user,
    facts: {
      roleIds: snapshot.roleIds,
      teamIds: snapshot.teamIds,
      managedUserIds: snapshot.managedUserIds,
      storedPortfolioClientIds: snapshot.portfolioClientIds ?? [],
      resolverFacts,
    },
  });
  const contactVisibility = await resolveClientVisibility(trx, tenant, user);
  const selectedBoardIds =
    contactVisibility === null ? [] : contactVisibility?.visibleBoardIds ?? undefined;
  // Built-in rules combine with OR, so `same_client` must NOT be listed next to
  // `contact_visibility`: it would admit every same-client ticket and defeat the
  // board/contact/billing-profile narrowing. `contact_visibility` already requires the
  // ticket to belong to the contact's client and denies when the context is null.
  const relationshipRules: RelationshipRule[] =
    contactVisibility === undefined ? [] : [{ template: 'contact_visibility' }];
  const authorizationKernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({
      relationshipRules,
    }),
    bundleProvider: new BundleAuthorizationKernelProvider({
      // A policy lookup failure must not become an empty rule set that grants access.
      resolveRules: async () => snapshot.rules.map(bundleNarrowingRuleFromRow),
    }),
    rbacEvaluator: async () => true,
  });
  const requestCache = new RequestLocalAuthorizationCache();

  return {
    authorizationSubject,
    selectedBoardIds,
    contactVisibility,
    authorizationKernel,
    requestCache,
  };
}

export interface TicketRecordRow {
  ticket_id: string;
  assigned_to: string | null;
  entered_by: string | null;
  client_id: string | null;
  board_id: string | null;
  assigned_team_id: string | null;
  contact_name_id?: string | null;
  contact_group_id?: string | null;
  billing_profile_id?: string | null;
  attributes?: Record<string, unknown> | null;
}

/** The ticket columns needed to evaluate the record behind a report detail row. */
export const TICKET_AUTHORIZATION_COLUMNS = [
  'ticket_id', 'client_id', 'board_id', 'assigned_to', 'assigned_team_id',
  'entered_by', 'contact_name_id', 'billing_profile_id', 'attributes',
] as const;

/** Project the detail of an already permission-checked, row-scoped ticket query. */
export async function projectReadableTicketRows<T extends TicketRecordRow>(
  trx: Conn,
  tenant: string,
  user: IUserWithRoles,
  rows: T[],
  requestCache?: RequestLocalAuthorizationCache,
  opaqueFields: ReadonlyArray<keyof T> = [],
): Promise<T[]> {
  if (!rows.length) return rows;
  const tenantScope = await probeTenantAuthorizationScope(trx, tenant, requestCache);
  if (!tenantScope.publishedAssignments && !tenantScope.resolverSubjects) return rows;

  const context = await createTicketAuthorizationContext(trx, tenant, user);
  const readable: (T | null)[] = await Promise.all(rows.map(async (row) => {
    const decision = await context.authorizationKernel.authorizeResource({
      subject: context.authorizationSubject,
      resource: { type: 'ticket', action: 'read', id: row.ticket_id },
      record: toTicketAuthorizationRecord(row),
      requestCache: context.requestCache,
      selectedBoardIds: context.selectedBoardIds,
      contactVisibility: context.contactVisibility,
      knex: trx,
    });
    if (!decision.allowed) return null;
    const projected = projectReadableRecord('ticket', row, decision.redactedFields ?? []);
    // Generated text may repeat any field from its inputs.
    if (projected && decision.redactedFields?.length) {
      for (const field of opaqueFields) delete projected[field];
    }
    return projected;
  }));
  return readable.filter((row): row is T => row !== null);
}

async function resolveTicketRecord(
  trx: Conn,
  tenant: string,
  ticketId: string,
): Promise<TicketRecordRow | null> {
  const row = (await tenantScopedTable(trx, tenant, 'tickets')
    .where({ ticket_id: ticketId })
    .first(
      'ticket_id',
      'assigned_to',
      'entered_by',
      'client_id',
      'board_id',
      'assigned_team_id',
      'contact_name_id',
      'contact_group_id',
      'billing_profile_id',
      'attributes',
    )) as TicketRecordRow | undefined;
  return row ?? null;
}

/**
 * Resolve the owning ticket and evaluate the per-record authorization policy
 * for the given action. Throws `Ticket not found` when the ticket does not
 * exist in the tenant (mapped to 404 upstream) and a `Permission denied` error
 * when the principal is not allowed to access this specific ticket (mapped to
 * 403). Returns the resolved row so callers can reuse it.
 */
/**
 * The columns of a ticket that decide where it sits (its client, its board, the contact it is for and the contact
 * group it is shared with) and which invoice its charges land on (its billing profile).
 */
export type TicketProposedPlacement = Pick<
  Partial<ITicket>,
  'client_id' | 'board_id' | 'contact_name_id' | 'contact_group_id' | 'billing_profile_id'
>;

/**
 * The refusal of `TicketContactGroupError` (shared/lib/tickets/ticketContactGroup.ts, which this package cannot
 * import): same code, so a group outside the caller's scope reads exactly like one that does not exist.
 */
class TicketContactGroupScopeError extends Error {
  readonly code = 'TICKET_CONTACT_GROUP_UNAVAILABLE';
  readonly field = 'contact_group_id';
  readonly messageKey = 'features/tickets:errors.action.contactGroupUnavailable';

  constructor() {
    super("This contact group is not available for the ticket's client. Choose another group.");
    this.name = 'TicketContactGroupError';
  }
}

/**
 * A caller whose client scope is narrowed may only set a contact group of a client in that scope. Whether the group
 * belongs to the ticket's own client is the writers' own check (`ticketContactGroup.ts`).
 */
export async function assertTicketContactGroupInScope(
  conn: Conn,
  tenant: string,
  user: IUserWithRoles,
  groupId: string | null | undefined,
): Promise<void> {
  if (!groupId) return;
  const scope = await createClientScopeContext(conn, tenant, user);
  if (!(await scope.narrowing('client')).narrowed) return;
  const group = await tenantScopedTable(conn, tenant, 'client_portal_visibility_groups')
    .where({ group_id: groupId }).first('client_id');
  if (!group || !(await scope.permits('client', group.client_id))) throw new TicketContactGroupScopeError();
}

async function assertProposedPlacementAllowed(
  trx: Conn,
  tenant: string,
  user: IUserWithRoles,
  context: TicketAuthorizationContext,
  evaluation: Parameters<AuthorizationKernel['authorizeMutation']>[0],
  current: TicketRecordRow,
  proposed: TicketProposedPlacement,
): Promise<void> {
  const next: TicketRecordRow = { ...current };
  for (const key of ['client_id', 'board_id', 'contact_name_id', 'contact_group_id', 'billing_profile_id'] as const) {
    if (proposed[key] !== undefined) next[key] = proposed[key] as never;
  }
  const record = toTicketAuthorizationRecord(next);
  const postImage = { ...evaluation, record };
  if (resolveAppliedBuiltinResolvers(postImage).length === 0) return;
  const decision = await context.authorizationKernel.authorizeMutation(postImage);
  let allowed = decision.allowed;
  const contactSet = proposed.contact_name_id !== undefined && proposed.contact_name_id !== null
    && proposed.contact_name_id !== current.contact_name_id;
  if (allowed && contactSet) {
    const contact = await tenantScopedTable(trx, tenant, 'contacts')
      .where({ contact_name_id: proposed.contact_name_id }).first('client_id');
    allowed = Boolean(contact && record.clientId && contact.client_id === record.clientId);
  }
  if (allowed && proposed.contact_group_id && proposed.contact_group_id !== current.contact_group_id) {
    const group = await tenantScopedTable(trx, tenant, 'client_portal_visibility_groups')
      .where({ group_id: proposed.contact_group_id }).first('client_id');
    allowed = Boolean(group && record.clientId && group.client_id === record.clientId);
  }
  if (!allowed) throw new Error('Permission denied: Cannot access ticket');

  // The billing profile decides which invoice the ticket's charges land on. A governed subject (a seat technician)
  // holds no billing permission, so changing or clearing it needs `billing:update`, and a profile must be the
  // post-image client's own.
  const proposedProfile = proposed.billing_profile_id === '' ? null : proposed.billing_profile_id;
  const currentProfile = current.billing_profile_id ?? null;
  if (proposedProfile !== undefined && proposedProfile !== currentProfile) {
    if (!(await hasPermission({ ...user, tenant }, 'billing', 'update', trx))) {
      throw new Error('Permission denied: Cannot change ticket billing profile');
    }
    if (proposedProfile !== null) {
      const profile = await tenantScopedTable(trx, tenant, 'client_billing_profiles')
        .where({ billing_profile_id: proposedProfile }).first('client_id');
      if (!profile || !record.clientId || profile.client_id !== record.clientId) {
        throw new Error('Permission denied: Cannot change ticket billing profile');
      }
    }
  }
}

export async function authorizeTicketRecordAccessDecision(input: {
  trx: Conn;
  tenant: string;
  user: IUserWithRoles;
  ticketId: string;
  action: 'read' | 'update' | 'delete';
  /** Already-loaded ticket row (must include the authorization columns); skips the reload. */
  ticketRow?: TicketRecordRow;
  /**
   * The placement an `update` would leave the ticket in. For a subject a built-in rule resolver governs (a
   * co-managed seat technician) the ticket as the write leaves it must also be allowed, and a contact the write
   * sets must belong to the ticket's client (read from the database). The decision above reads the stored row,
   * so without this a subject could move a ticket they may work to a board or client they may not. For any
   * subject no resolver governs, only a contact group the write sets is checked, against their client scope.
   */
  proposed?: TicketProposedPlacement;
}) {
  const ticket =
    input.ticketRow ?? (await resolveTicketRecord(input.trx, input.tenant, input.ticketId));
  if (!ticket) {
    throw new TicketRecordNotFoundError();
  }

  const context = await createTicketAuthorizationContext(input.trx, input.tenant, input.user);
  const evaluation = {
    subject: context.authorizationSubject,
    resource: {
      type: 'ticket',
      action: input.action,
      id: input.ticketId,
    },
    record: toTicketAuthorizationRecord(ticket),
    selectedBoardIds: context.selectedBoardIds,
    contactVisibility: context.contactVisibility,
    requestCache: context.requestCache,
    knex: input.trx as Knex,
  };
  // A write goes through the kernel's mutation path, which refuses a ticket the
  // principal's read rules do not allow before it evaluates the write rules.
  const decision = input.action === 'read'
    ? await context.authorizationKernel.authorizeResource(evaluation)
    : await context.authorizationKernel.authorizeMutation(evaluation);

  if (!decision.allowed) {
    // A delete the rules refuse on a ticket the principal can still read is a refused delete, not a hidden
    // ticket: say so. A ticket they cannot read keeps the access denial, which conceals that it exists.
    if (input.action === 'delete' && (await context.authorizationKernel.authorizeResource({
      ...evaluation,
      resource: { ...evaluation.resource, action: 'read' },
    })).allowed) {
      throw new Error('Permission denied: Cannot delete ticket');
    }
    throw new TicketRecordAccessDeniedError();
  }

  if (input.action === 'update' && input.proposed) {
    if (input.proposed.contact_group_id && input.proposed.contact_group_id !== ticket.contact_group_id) {
      await assertTicketContactGroupInScope(input.trx, input.tenant, input.user, input.proposed.contact_group_id);
    }
    await assertProposedPlacementAllowed(input.trx, input.tenant, input.user, context, evaluation, ticket, input.proposed);
  }

  if (input.action === 'delete' && !(await hasPermission(
    { ...input.user, tenant: input.tenant },
    'ticket',
    'delete',
    input.trx,
  ))) {
    throw new Error('Permission denied: Cannot delete ticket');
  }

  return { ticket, decision };
}

export async function authorizeTicketRecordAccess(
  input: Parameters<typeof authorizeTicketRecordAccessDecision>[0],
): Promise<TicketRecordRow> {
  return (await authorizeTicketRecordAccessDecision(input)).ticket;
}

/** The columns of a ticket that name a client, or a record belonging to one. */
export type TicketDestinationPatch = Pick<
  Partial<ITicket>,
  'client_id' | 'contact_name_id' | 'contact_group_id' | 'location_id' | 'billing_profile_id'
>;

/** Records a ticket points at that must belong to its client. Each column is also its table's id column. */
const TICKET_CLIENT_RECORDS = [
  { field: 'contact_name_id', table: 'contacts',
    message: 'Invalid contact: Contact does not belong to the selected client' },
  { field: 'location_id', table: 'client_locations',
    message: 'Invalid location: Location does not belong to the selected client' },
  { field: 'billing_profile_id', table: 'client_billing_profiles',
    message: 'Invalid billing profile: Profile does not belong to the selected client' },
] as const;

export type TicketDestinationClearedFields = Partial<Record<(typeof TICKET_CLIENT_RECORDS)[number]['field'], null>>;

/** A write that would leave the ticket pointing at another client's record. `field` is the request key at fault. */
export class TicketDestinationOwnershipError extends Error {
  constructor(readonly field: keyof TicketDestinationPatch, message: string) {
    super(message);
    this.name = 'TicketDestinationOwnershipError';
  }
}

/**
 * The destination gate of a ticket update: may this actor put the ticket where the patch leaves it, and do the records
 * linked to the ticket belong to the client it ends up with? Call it with the locked row, before any write. Issues no
 * statement when client, contact, location and billing profile are all unchanged, so existing mismatches do not block
 * unrelated edits. The board is judged as stored: a board move is not a destination change.
 *
 * Returns the linked columns the write must also set to null: values the patch omits that belong to another client
 * once the client changes. The contact group is judged as it will be written (dropped by a client change unless one is
 * supplied), but validating and clearing it stays with `ticketContactGroup.ts`, which every writer also calls.
 *
 * Throws {@link TicketRecordAccessDeniedError} when the destination is outside the actor's scope (checked first, so an
 * ownership or asset message never tells them about a client they cannot see), and
 * {@link TicketDestinationOwnershipError} when a linked record belongs to another client.
 */
export async function assertTicketDestinationAllowed(input: {
  trx: Conn;
  tenant: string;
  user: IUserWithRoles;
  current: TicketRecordRow & { location_id?: string | null };
  /** `undefined` is "not supplied"; an empty string is null. */
  proposed: TicketDestinationPatch;
}): Promise<TicketDestinationClearedFields> {
  const { trx, tenant, user, current, proposed } = input;
  const next: TicketRecordRow & { location_id?: string | null } = { ...current };
  const changed = new Set<keyof TicketDestinationPatch>();
  for (const key of ['client_id', 'contact_name_id', 'location_id', 'billing_profile_id'] as const) {
    if (proposed[key] === undefined) continue;
    const value = proposed[key] || null;
    if (value !== (current[key] ?? null)) changed.add(key);
    next[key] = value;
  }
  if (changed.size === 0) return {};
  const clientChanged = changed.has('client_id');
  const clientId = next.client_id ?? null;
  // The group follows `prepareTicketContactGroupPatch`: the supplied one, otherwise none once the client changes.
  if (proposed.contact_group_id !== undefined) next.contact_group_id = proposed.contact_group_id || null;
  else if (clientChanged) next.contact_group_id = null;

  // May the actor choose this destination? The same client and contact scope the pickers apply.
  const requestCache = new RequestLocalAuthorizationCache();
  const clientScope = await createClientScopeContext(trx, tenant, user, requestCache);
  if (clientChanged) {
    const permitted = clientId
      ? await clientScope.permits('client', clientId)
      // A client-restricted actor may not leave a ticket with no client.
      : !(await clientScope.narrowing('client')).narrowed;
    if (!permitted) throw new TicketRecordAccessDeniedError();
  }
  if (changed.has('contact_name_id') && next.contact_name_id
    && !(await clientScope.permits('contact', next.contact_name_id))) {
    throw new TicketRecordAccessDeniedError();
  }

  // Which linked records would not belong to the resulting client? Decided here, reported only after the scope check,
  // so that check judges the ticket as the write would leave it.
  const cleared: TicketDestinationClearedFields = {};
  let mismatch: TicketDestinationOwnershipError | undefined;
  for (const { field, table, message } of TICKET_CLIENT_RECORDS) {
    const supplied = proposed[field] !== undefined;
    // A supplied value is checked when it changes, or when the client under it does.
    if (!clientChanged && !changed.has(field)) continue;
    const id = next[field];
    if (!id) continue;
    const row = await tenantScopedTable(trx, tenant, table).where({ [field]: id }).first('client_id');
    if (row && (row.client_id ?? null) === clientId) continue;
    if (supplied) mismatch ??= new TicketDestinationOwnershipError(field, message);
    else {
      cleared[field] = null;
      next[field] = null;
    }
  }

  // The ticket as the write leaves it must be one the actor may update. This covers bundles that restrict `ticket`
  // without restricting `client`.
  const context = await createTicketAuthorizationContext(trx, tenant, user);
  const decision = await context.authorizationKernel.authorizeMutation({
    subject: context.authorizationSubject,
    resource: { type: 'ticket', action: 'update', id: current.ticket_id },
    record: toTicketAuthorizationRecord(next as Partial<ITicket>),
    selectedBoardIds: context.selectedBoardIds,
    contactVisibility: context.contactVisibility,
    requestCache,
    knex: trx as Knex,
  });
  if (!decision.allowed) throw new TicketRecordAccessDeniedError();

  if (mismatch) throw mismatch;

  if (clientChanged) {
    // MSP-owned assets are exempt: a loaner can sit on a customer's ticket.
    const db = tenantDb(trx, tenant);
    const query = db.table('asset_associations as aa')
      .where({ 'aa.entity_type': 'ticket', 'aa.entity_id': current.ticket_id, 'a.ownership': 'client' });
    db.tenantJoin(query, 'assets as a', 'a.asset_id', 'aa.asset_id');
    if (clientId) {
      query.where(function otherClients(this: Knex.QueryBuilder) {
        this.whereNull('a.client_id').orWhere('a.client_id', '<>', clientId);
      });
    }
    const row = await query.countDistinct({ count: 'aa.asset_id' }).first();
    const count = Number((row as { count?: string | number } | undefined)?.count ?? 0);
    // A count only: the actor may not be allowed to see the assets.
    if (count > 0) {
      throw new TicketDestinationOwnershipError('client_id',
        `Invalid asset: ${count} linked ${count === 1 ? 'asset belongs' : 'assets belong'} to another client. `
        + 'Unlink before changing the client.');
    }
  }

  return cleared;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TicketRecordAccessDeniedError extends Error {
  readonly code = 'PERMISSION_DENIED';

  constructor() {
    super('Permission denied: Cannot access ticket');
    this.name = 'TicketRecordAccessDeniedError';
  }
}

/** The ticket does not exist in the tenant. Callers also match on the message, so keep it. */
export class TicketRecordNotFoundError extends Error {
  readonly code = 'NOT_FOUND';

  constructor() {
    super('Ticket not found');
    this.name = 'TicketRecordNotFoundError';
  }
}

/** The actor passed the coarse permission but not the per-record update decision. */
export class TicketWatcherPermissionError extends Error {
  constructor() {
    super('Permission denied: Cannot update ticket watchers');
    this.name = 'TicketWatcherPermissionError';
  }
}

/** Missing ticket result for watcher authorization, kept independent of the shared service layer. */
export class TicketWatcherTicketNotFoundError extends Error {
  constructor() {
    super('Ticket not found');
    this.name = 'TicketWatcherTicketNotFoundError';
  }
}

export type TicketWatcherWritePrincipal =
  | { user: IUserWithRoles }
  | { subject: AuthorizationSubject; kernel: AuthorizationKernel };

/** Authorize ticket:update before a shared watcher write touches watcher rows. */
export async function runAuthorizedTicketWatcherWrite<T>(input: {
  trx: Knex.Transaction;
  tenant: string;
  ticketId: string;
  principal: TicketWatcherWritePrincipal;
  write: (trx: Knex.Transaction) => Promise<T>;
}): Promise<T> {
  const { trx, tenant, ticketId, principal } = input;
  const ticket = UUID_PATTERN.test(ticketId)
    ? ((await tenantScopedTable(trx, tenant, 'tickets')
        .where({ ticket_id: ticketId })
        .forUpdate()
        .first()) as (Partial<ITicket> & { ticket_id: string }) | undefined)
    : undefined;
  if (!ticket) {
    throw new TicketWatcherTicketNotFoundError();
  }

  let subject: AuthorizationSubject;
  let kernel: AuthorizationKernel;
  let selectedBoardIds: string[] | undefined;
  if ('user' in principal) {
    const context = await createTicketAuthorizationContext(trx, tenant, principal.user);
    subject = context.authorizationSubject;
    kernel = context.authorizationKernel;
    selectedBoardIds = context.selectedBoardIds;
  } else {
    subject = { ...principal.subject, tenant };
    kernel = principal.kernel;
  }

  const record = toTicketAuthorizationRecord(ticket);
  const decision = await kernel.authorizeMutation({
    subject,
    resource: { type: 'ticket', action: 'update', id: ticketId },
    record,
    mutation: { kind: 'update_watchers', record },
    selectedBoardIds,
    requestCache: new RequestLocalAuthorizationCache(),
    knex: trx,
  });
  if (!decision.allowed) {
    throw new TicketWatcherPermissionError();
  }

  return input.write(trx);
}

/**
 * Same policy as {@link authorizeTicketRecordAccess}, but conceals whether a ticket exists so a
 * ticket UUID cannot be probed.
 *
 * - `conceal: 'client'` (default): a client principal gets the identical `Permission denied`
 *   error whether the ticket is missing or not visible (not-found -> denied). Internal users keep
 *   the distinct `Ticket not found` / `Permission denied` errors.
 * - `conceal: 'all'`: additionally, for non-client (internal) users a kernel denial is reported as
 *   `Ticket not found` (denied -> not-found), so a missing ticket and a policy-hidden ticket are
 *   indistinguishable (both map to 404). Only the exact kernel-denial message is remapped; every
 *   other error passes through unchanged. Client principals behave as in `'client'`.
 *
 * Kept separate so existing callers of authorizeTicketRecordAccess are unaffected.
 */
export async function authorizeTicketRecordAccessConcealed(
  input: Parameters<typeof authorizeTicketRecordAccess>[0] & { conceal?: 'client' | 'all' },
): Promise<TicketRecordRow> {
  const { conceal = 'client', ...accessInput } = input;
  try {
    return await authorizeTicketRecordAccess(accessInput);
  } catch (error) {
    if (error instanceof Error) {
      if (isClientUserType(input.user.user_type)) {
        if (error.message === 'Ticket not found') {
          throw new Error('Permission denied: Cannot access ticket');
        }
      } else if (conceal === 'all' && error.message === 'Permission denied: Cannot access ticket') {
        throw new Error('Ticket not found');
      }
    }
    throw error;
  }
}
