import { assembleAuthorizationSubject } from './subject/assemble';
import { isClientUserType, isMspPrincipalUserType } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { ITicket, IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from './rbac';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  type AuthorizationRecord,
  type AuthorizationSubject,
  type RelationshipRule,
} from './kernel';
import type { AuthorizationKernel } from './kernel';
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

export function toTicketAuthorizationRecord(ticket: Partial<ITicket>): AuthorizationRecord {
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
    teamIds: ticket.assigned_team_id ? [ticket.assigned_team_id] : [],
  };
}

export async function resolveClientVisibility(
  trx: Conn,
  tenant: string,
  user: IUserWithRoles,
): Promise<ContactVisibilityContext | null | undefined> {
  // `undefined` = internal principal (no portal narrowing).
  if (isMspPrincipalUserType(user.user_type)) return undefined;
  // `null` = client principal whose visibility cannot be established: deny all.
  if (!user.contact_id) return null;
  try {
    return await getClientContactVisibilityContext(trx as Knex.Transaction, tenant, user.contact_id);
  } catch {
    return null;
  }
}

export interface TicketAuthorizationContext {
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
    apiKeyId: (user as IUserWithRoles & { api_key_id?: string | null }).api_key_id ?? null,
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

export const TICKET_AUTHORIZATION_COLUMNS = [
  'ticket_id',
  'assigned_to',
  'entered_by',
  'client_id',
  'board_id',
  'assigned_team_id',
  'contact_name_id',
  'billing_profile_id',
  'attributes',
] as const;

export interface TicketRecordRow {
  ticket_id: string;
  assigned_to: string | null;
  entered_by: string | null;
  client_id: string | null;
  board_id: string | null;
  assigned_team_id: string | null;
  contact_name_id?: string | null;
  billing_profile_id?: string | null;
  attributes?: Record<string, unknown> | null;
}

async function resolveTicketRecord(
  trx: Conn,
  tenant: string,
  ticketId: string,
): Promise<TicketRecordRow | null> {
  const row = (await tenantScopedTable(trx, tenant, 'tickets')
    .where({ ticket_id: ticketId })
    .first(...TICKET_AUTHORIZATION_COLUMNS)) as TicketRecordRow | undefined;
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
 * The columns of a ticket that decide where it sits (its client, its board and the contact it is for) and which
 * invoice its charges land on (its billing profile).
 */
export type TicketProposedPlacement = Pick<Partial<ITicket>, 'client_id' | 'board_id' | 'contact_name_id' | 'billing_profile_id'>;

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
  for (const key of ['client_id', 'board_id', 'contact_name_id', 'billing_profile_id'] as const) {
    if (proposed[key] !== undefined) next[key] = proposed[key] as never;
  }
  const record = toTicketAuthorizationRecord(next as Partial<ITicket>);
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

export async function authorizeTicketRecordAccess(input: {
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
   * so without this a subject could move a ticket they may work to a board or client they may not. Nothing
   * else is evaluated, and no statement is issued, for any subject no resolver governs.
   */
  proposed?: TicketProposedPlacement;
}): Promise<TicketRecordRow> {
  const ticket =
    input.ticketRow ?? (await resolveTicketRecord(input.trx, input.tenant, input.ticketId));
  if (!ticket) {
    throw new Error('Ticket not found');
  }

  const context = await createTicketAuthorizationContext(input.trx, input.tenant, input.user);
  const evaluation = {
    subject: context.authorizationSubject,
    resource: {
      type: 'ticket',
      action: input.action,
      id: input.ticketId,
    },
    record: toTicketAuthorizationRecord(ticket as Partial<ITicket>),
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

  return ticket;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TicketRecordAccessDeniedError extends Error {
  readonly code = 'PERMISSION_DENIED';

  constructor() {
    super('Permission denied: Cannot access ticket');
    this.name = 'TicketRecordAccessDeniedError';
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

export type TicketRecordSetAction = 'read' | 'update';

export interface TicketRecordDecision<TRow extends TicketRecordRow = TicketRecordRow> {
  ticketId: string;
  row: TRow | null;
  allowed: boolean;
  redactedFields: readonly string[];
  /** True when the ticket did not exist in the tenant (vs denied by policy). */
  missing: boolean;
}

export interface TicketRecordSetDecider<TContext = unknown, TRow extends TicketRecordRow = TicketRecordRow> {
  prepareContext(trx: Conn, tenant: string): Promise<TContext>;
  evaluateRow(input: {
    trx: Conn;
    tenant: string;
    context: TContext;
    row: TRow;
    action: TicketRecordSetAction;
  }): Promise<{ allowed: boolean; redactedFields?: readonly string[] }>;
}

export type AuthorizeTicketRecordSetInput<
  TContext = unknown,
  TRow extends TicketRecordRow = TicketRecordRow,
> = {
  trx: Conn;
  tenant: string;
  action: TicketRecordSetAction;
  decider: TicketRecordSetDecider<TContext, TRow>;
  /** Lock loaded rows with `FOR UPDATE` in deterministic `ticket_id` ascending order. */
  lock?: boolean;
  /** Additional columns to select alongside {@link TICKET_AUTHORIZATION_COLUMNS} when loading from DB. */
  extraColumns?: readonly string[];
} & (
  | { ticketIds: readonly string[]; ticketRows?: never }
  | { ticketRows: readonly TRow[]; ticketIds?: never }
);

export interface AuthorizeTicketRecordSetResult<TRow extends TicketRecordRow = TicketRecordRow> {
  decisions: TicketRecordDecision<TRow>[];
  decisionById: Map<string, TicketRecordDecision<TRow>>;
  allowedRows: TRow[];
  deniedIds: string[];
  missingIds: string[];
}

/**
 * Default MSP/portal per-row decider backed by {@link createTicketAuthorizationContext}
 * and the authorization kernel. Builds the authorization context once per set.
 */
export function createTicketKernelRecordDecider<TRow extends TicketRecordRow = TicketRecordRow>(
  user: IUserWithRoles,
): TicketRecordSetDecider<TicketAuthorizationContext, TRow> {
  return {
    prepareContext(trx, tenant) {
      return createTicketAuthorizationContext(trx, tenant, user);
    },
    async evaluateRow({ trx, context, row, action }) {
      const evaluation = {
        subject: context.authorizationSubject,
        resource: {
          type: 'ticket',
          action,
          id: row.ticket_id,
        },
        record: toTicketAuthorizationRecord(row as Partial<ITicket>),
        selectedBoardIds: context.selectedBoardIds,
        contactVisibility: context.contactVisibility,
        requestCache: context.requestCache,
        knex: trx as Knex,
      };
      const decision = action === 'read'
        ? await context.authorizationKernel.authorizeResource(evaluation)
        : await context.authorizationKernel.authorizeMutation(evaluation);
      const redactedFields: readonly string[] =
        'redactedFields' in decision && Array.isArray(decision.redactedFields)
          ? (decision.redactedFields as readonly string[])
          : [];
      return {
        allowed: decision.allowed,
        redactedFields,
      };
    },
  };
}

/**
 * Set-oriented ticket record authorization.
 *
 * Loads ticket rows in a single query ordered deterministically by `ticket_id`
 * (optionally locking them `FOR UPDATE` in that order), builds the decider
 * context once, and evaluates every row via the pluggable per-row `decider`.
 * An empty set is a no-op (no query, no context load).
 */
export async function authorizeTicketRecordSet<
  TContext = unknown,
  TRow extends TicketRecordRow = TicketRecordRow,
>(
  input: AuthorizeTicketRecordSetInput<TContext, TRow>,
): Promise<AuthorizeTicketRecordSetResult<TRow>> {
  const { trx, tenant, action, decider, lock = false, extraColumns } = input;

  const requestedIds = input.ticketIds !== undefined
    ? Array.from(new Set(input.ticketIds)).sort()
    : Array.from(new Set(input.ticketRows.map((row) => row.ticket_id))).sort();

  if (requestedIds.length === 0) {
    return {
      decisions: [],
      decisionById: new Map(),
      allowedRows: [],
      deniedIds: [],
      missingIds: [],
    };
  }

  let rowById: Map<string, TRow>;
  if (input.ticketRows !== undefined && !lock) {
    rowById = new Map<string, TRow>();
    for (const row of input.ticketRows) {
      rowById.set(row.ticket_id, row);
    }
  } else {
    const validIds = requestedIds.filter((id) => UUID_PATTERN.test(id));
    rowById = new Map<string, TRow>();
    if (validIds.length > 0) {
      const selectColumns = extraColumns && extraColumns.length > 0
        ? Array.from(new Set<string>([...TICKET_AUTHORIZATION_COLUMNS, ...extraColumns]))
        : [...TICKET_AUTHORIZATION_COLUMNS];
      const query = tenantScopedTable(trx, tenant, 'tickets')
        .whereIn('ticket_id', validIds)
        .select(selectColumns)
        .orderBy('ticket_id', 'asc');
      const loadedRows = (await (lock ? query.forUpdate() : query)) as TRow[];
      for (const row of loadedRows) {
        rowById.set(row.ticket_id, row);
      }
    }
  }

  const context = await decider.prepareContext(trx, tenant);
  const decisions: TicketRecordDecision<TRow>[] = [];
  const decisionById = new Map<string, TicketRecordDecision<TRow>>();
  const allowedRows: TRow[] = [];
  const deniedIds: string[] = [];
  const missingIds: string[] = [];

  for (const ticketId of requestedIds) {
    const row = rowById.get(ticketId) ?? null;
    if (!row) {
      const decision: TicketRecordDecision<TRow> = {
        ticketId,
        row: null,
        allowed: false,
        redactedFields: [],
        missing: true,
      };
      decisions.push(decision);
      decisionById.set(ticketId, decision);
      missingIds.push(ticketId);
      continue;
    }

    const verdict = await decider.evaluateRow({ trx, tenant, context, row, action });
    const decision: TicketRecordDecision<TRow> = {
      ticketId,
      row,
      allowed: verdict.allowed,
      redactedFields: verdict.redactedFields ?? [],
      missing: false,
    };
    decisions.push(decision);
    decisionById.set(ticketId, decision);
    if (verdict.allowed) {
      allowedRows.push(row);
    } else {
      deniedIds.push(ticketId);
    }
  }

  return { decisions, decisionById, allowedRows, deniedIds, missingIds };
}

/**
 * Atomic set-oriented assertion: every ticket in the set must exist and be
 * allowed for `action`. Missing and unauthorized IDs throw the exact same error
 * (matching `authorizeTicketRecordAccessConcealed` with `conceal: 'all'`).
 * Empty sets are a no-op and return `[]`.
 */
export async function assertAllTicketsAllowed<
  TContext = unknown,
  TRow extends TicketRecordRow = TicketRecordRow,
>(
  input: AuthorizeTicketRecordSetInput<TContext, TRow> & {
    createDeniedError?: (result: AuthorizeTicketRecordSetResult<TRow>) => Error;
  },
): Promise<TRow[]> {
  const result = await authorizeTicketRecordSet(input);
  if (result.deniedIds.length > 0 || result.missingIds.length > 0) {
    throw input.createDeniedError
      ? input.createDeniedError(result)
      : new Error('Ticket not found');
  }
  return result.allowedRows;
}

/**
 * Set-oriented read filter: returns only allowed rows along with each row's
 * redacted field list (in deterministic `ticket_id` order). Empty sets return `[]`.
 */
export async function filterAllowedTickets<
  TContext = unknown,
  TRow extends TicketRecordRow = TicketRecordRow,
>(
  input: AuthorizeTicketRecordSetInput<TContext, TRow>,
): Promise<Array<{ row: TRow; redactedFields: readonly string[] }>> {
  const result = await authorizeTicketRecordSet(input);
  return result.decisions
    .filter((decision): decision is TicketRecordDecision<TRow> & { row: TRow } => decision.allowed && decision.row !== null)
    .map((decision) => ({ row: decision.row, redactedFields: decision.redactedFields }));
}
