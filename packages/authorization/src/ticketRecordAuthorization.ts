import { assembleAuthorizationSubject, type SubjectUserInput } from './subject/assemble';
import { isClientUserType, isMspPrincipalUserType } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { ITicket, IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from './rbac';
import { RecordCreateDeniedError } from './recordCreateAuthorization';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  type AuthorizationRecord,
  type AuthorizationEvaluationInput,
  type BundleNarrowingRule,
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
  user: Pick<IUserWithRoles, 'user_type' | 'contact_id'>,
  lock = false,
): Promise<ContactVisibilityContext | null | undefined> {
  // `undefined` = internal principal (no portal narrowing).
  if (isMspPrincipalUserType(user.user_type)) return undefined;
  // `null` = client principal whose visibility cannot be established: deny all.
  if (!user.contact_id) return null;
  try {
    return await getClientContactVisibilityContext(trx as Knex.Transaction, tenant, user.contact_id, { lock });
  } catch {
    return null;
  }
}

interface TicketAuthorizationContext {
  authorizationSubject: AuthorizationSubject;
  selectedBoardIds: string[] | undefined;
  contactVisibility: ContactVisibilityContext | null | undefined;
  authorizationKernel: ReturnType<typeof createAuthorizationKernel>;
  requestCache: RequestLocalAuthorizationCache;
  ticketReadBundleNarrowingRules: BundleNarrowingRule[];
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
  lock: boolean,
): Promise<{ snapshot: AuthorizationEvaluationSnapshot; resolverFacts?: Record<string, unknown> }> {
  const subjectsExist = builtinResolverSubjectsExistExpression(trx, subject.tenant);
  if (!subjectsExist) return { snapshot: await loadAuthorizationEvaluationSnapshot(trx, subject, { lock }) };
  const row = await trx.queryBuilder()
    .select(authorizationEvaluationSnapshotQuery(trx, subject, { lock }).as('snapshot'), trx.raw('? as "resolverSubjects"', [subjectsExist]))
    .first();
  // A missing part is a failed load, never "no facts": the subject gets no decision.
  if (!row?.snapshot || typeof row.resolverSubjects !== 'boolean') throw new Error('Authorization context unavailable');
  const snapshot = row.snapshot as AuthorizationEvaluationSnapshot;
  if (!row.resolverSubjects) return { snapshot };
  return { snapshot, resolverFacts: await loadBuiltinResolverFacts(trx, subject) };
}

export async function createTicketAuthorizationContext(
  trx: Conn,
  tenant: string,
  user: IUserWithRoles,
  { lock = false }: { lock?: boolean } = {},
): Promise<TicketAuthorizationContext> {
  const { snapshot, resolverFacts } = await loadSnapshotWithResolverFacts(trx, {
    tenant,
    userId: user.user_id,
    apiKeyId:
      (user as IUserWithRoles & { apiKeyId?: string | null; api_key_id?: string | null }).apiKeyId ??
      (user as IUserWithRoles & { api_key_id?: string | null }).api_key_id ??
      null,
  }, lock);
  const contactVisibility = await resolveClientVisibility(trx, tenant, user, lock);
  // The snapshot is the loaded facts; the subject is assembled by the shared resolver step.
  const authorizationSubject: AuthorizationSubject = assembleAuthorizationSubject({
    tenant,
    user: contactVisibility ? { ...user, clientId: contactVisibility.clientId } : user,
    facts: {
      roleIds: snapshot.roleIds,
      teamIds: snapshot.teamIds,
      managedUserIds: snapshot.managedUserIds,
      storedPortfolioClientIds: snapshot.portfolioClientIds ?? [],
      resolverFacts,
    },
  });
  const selectedBoardIds =
    contactVisibility === null ? [] : contactVisibility?.visibleBoardIds ?? undefined;
  // Built-in rules combine with OR, so `same_client` must NOT be listed next to
  // `contact_visibility`: it would admit every same-client ticket and defeat the
  // board/contact/billing-profile narrowing. `contact_visibility` already requires the
  // ticket to belong to the contact's client and denies when the context is null.
  const relationshipRules: RelationshipRule[] =
    contactVisibility === undefined ? [] : [{ template: 'contact_visibility' }];
  const ticketReadBundleNarrowingRules = snapshot.rules.map(bundleNarrowingRuleFromRow);
  const authorizationKernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({
      relationshipRules,
    }),
    bundleProvider: new BundleAuthorizationKernelProvider({
      // A policy lookup failure must not become an empty rule set that grants access.
      resolveRules: async () => ticketReadBundleNarrowingRules,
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
    ticketReadBundleNarrowingRules,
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
    .first(
      'ticket_id',
      'assigned_to',
      'entered_by',
      'client_id',
      'board_id',
      'assigned_team_id',
      'contact_name_id',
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
 * The columns of a ticket that decide where it sits (its client, its board and the contact it is for) and which
 * invoice its charges land on (its billing profile).
 */
export type TicketProposedPlacement = Pick<Partial<ITicket>,
  'client_id' | 'board_id' | 'contact_name_id' | 'billing_profile_id' | 'assigned_to' | 'assigned_team_id'>;

async function assertProposedPlacementAllowed(
  trx: Conn,
  tenant: string,
  user: IUserWithRoles,
  context: TicketAuthorizationContext,
  evaluation: Parameters<AuthorizationKernel['authorizeMutation']>[0],
  current: TicketRecordRow,
  proposed: TicketProposedPlacement,
  { lock = false, requireCreateScope = true } = {},
): Promise<void> {
  const next: TicketRecordRow = { ...current };
  for (const key of ['client_id', 'board_id', 'contact_name_id', 'billing_profile_id', 'assigned_to', 'assigned_team_id'] as const) {
    if (proposed[key] !== undefined) next[key] = proposed[key] as never;
  }
  const record = toTicketAuthorizationRecord(next as Partial<ITicket>);
  const postImage = { ...evaluation, record };
  const governed = resolveAppliedBuiltinResolvers(postImage).length > 0;
  const contactChanged = next.contact_name_id !== current.contact_name_id;
  const placementChanged = next.client_id !== current.client_id
    || next.board_id !== current.board_id || next.assigned_to !== current.assigned_to;
  const scopeChanged = placementChanged || next.assigned_team_id !== current.assigned_team_id;
  if (!governed && !(lock && (scopeChanged || contactChanged))) return;
  const decision = await context.authorizationKernel.authorizeMutation(postImage);
  let allowed = decision.allowed;
  if (allowed && lock && requireCreateScope && placementChanged) {
    allowed = (await context.authorizationKernel.authorizeMutation({
      ...postImage, resource: { type: 'ticket', action: 'create' },
    })).allowed;
  }
  const contactSet = next.contact_name_id && (next.contact_name_id !== current.contact_name_id
    || (lock && next.client_id !== current.client_id));
  if (allowed && contactSet) {
    const query = tenantScopedTable(trx, tenant, 'contacts').where({ contact_name_id: next.contact_name_id });
    if (lock) query.forShare();
    const contact = await query.first('client_id');
    allowed = Boolean(contact && record.clientId && contact.client_id === record.clientId);
  }
  if (!allowed) throw new TicketRecordAccessDeniedError();

  // The billing profile decides which invoice the ticket's charges land on. A governed subject (a seat technician)
  // holds no billing permission, so changing or clearing it needs `billing:update`, and a profile must be the
  // post-image client's own.
  const proposedProfile = proposed.billing_profile_id === '' ? null : proposed.billing_profile_id;
  const currentProfile = current.billing_profile_id ?? null;
  if (governed && proposedProfile !== undefined && proposedProfile !== currentProfile) {
    if (!(await hasPermission({ ...user, tenant }, 'billing', 'update', trx, { lock }))) {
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

export class TicketRecordReadDeniedError extends TicketRecordAccessDeniedError {}

class TicketRecordDeleteDeniedError extends TicketRecordAccessDeniedError {
  constructor() {
    super();
    this.message = 'Permission denied: Cannot delete ticket';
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

/** Native MSP actions require an active human MSP session. */
export function isActiveInternalMspPrincipal(user: Pick<IUserWithRoles, 'user_type' | 'is_inactive'>): boolean {
  return user.user_type === 'internal' && user.is_inactive !== true;
}

export const AUTO_CLOSE_TICKET_AUTHORIZATION: unique symbol = Symbol('auto-close-ticket-authorization');

type TicketMutationPrincipal = TicketWatcherWritePrincipal | {
  system: typeof AUTO_CLOSE_TICKET_AUTHORIZATION;
} | {
  collaboration: { assertWriteAuthority(trx: Knex.Transaction): Promise<void> };
};

async function loadTicketPrincipal(
  trx: Knex.Transaction,
  tenant: string,
  identity: SubjectUserInput,
): Promise<IUserWithRoles> {
  if (!identity.user_id) throw new TicketRecordAccessDeniedError();
  const row = await tenantScopedTable(trx, tenant, 'users')
    .where({ user_id: identity.user_id }).forShare().first();
  if (!row || row.is_inactive || !(isClientUserType(row.user_type) || isMspPrincipalUserType(row.user_type))) {
    throw new TicketRecordAccessDeniedError();
  }
  return {
    ...row,
    apiKeyId: identity.apiKeyId ?? identity.api_key_id,
    tenant,
  } as IUserWithRoles;
}

async function lockedTicketContexts(
  trx: Knex.Transaction,
  tenant: string,
  identity: SubjectUserInput,
  viaPrincipalUserId?: string | null,
) {
  const acting = viaPrincipalUserId && viaPrincipalUserId !== identity.user_id
    ? { user_id: viaPrincipalUserId, apiKeyId: identity.apiKeyId ?? identity.api_key_id }
    : undefined;
  // Load joint identities in stable order. Each subject has its own visibility and rules.
  const identities = acting ? [identity, acting] : [identity];
  identities.sort((a, b) => (a.user_id ?? '').localeCompare(b.user_id ?? ''));
  const contexts: Array<{ user: IUserWithRoles; context: TicketAuthorizationContext }> = [];
  for (const principal of identities) {
    const user = await loadTicketPrincipal(trx, tenant, principal);
    if (principal === acting && user.user_type !== 'service') throw new TicketRecordAccessDeniedError();
    const context = await createTicketAuthorizationContext(trx, tenant, user, { lock: true });
    contexts.push({ user, context });
  }
  return contexts;
}

function ticketEvaluation(
  trx: Knex.Transaction,
  context: TicketAuthorizationContext,
  action: 'create' | 'read' | 'update' | 'delete',
  ticket: Partial<ITicket>,
): AuthorizationEvaluationInput {
  const { authorizationSubject, selectedBoardIds, contactVisibility, requestCache } = context;
  return {
    subject: authorizationSubject,
    resource: { type: 'ticket', action, id: ticket.ticket_id },
    record: toTicketAuthorizationRecord(ticket),
    selectedBoardIds,
    contactVisibility,
    requestCache,
    knex: trx,
  };
}

type LockedTicketRow = ITicket & TicketRecordRow & Record<string, unknown> & { escalated?: boolean | null };

/** See README.ticket-authorization.md for transaction ownership and admission rules. */
export async function authorizeTicketRecordMutation(input: {
  trx: Knex.Transaction;
  tenant: string;
  ticketId: string;
  action: 'update' | 'delete';
  principal: TicketMutationPrincipal;
  viaPrincipalUserId?: string | null;
  conceal?: 'client' | 'all';
  proposed?: TicketProposedPlacement;
  /** The command clears the team when it unassigns an existing primary assignee. */
  dropTeamOnUnassignment?: boolean;
  requireUpdatePermission?: boolean;
}): Promise<LockedTicketRow> {
  const { trx, tenant, ticketId, action, principal } = input;
  if (!trx.isTransaction) throw new Error('Ticket mutation authorization requires a transaction');
  const clientPrincipal = 'user' in principal ? isClientUserType(principal.user.user_type)
    : 'subject' in principal && principal.subject.userType === 'client';
  try {
    const ticket = UUID_PATTERN.test(ticketId)
      ? await tenantScopedTable(trx, tenant, 'tickets').where({ ticket_id: ticketId }).forUpdate().first() as LockedTicketRow | undefined
      : undefined;
    if (!ticket) throw new TicketRecordNotFoundError();

    if ('system' in principal || 'collaboration' in principal) {
      if (action !== 'update') throw new TicketRecordAccessDeniedError();
      if ('collaboration' in principal) await principal.collaboration.assertWriteAuthority(trx);
      else if (principal.system !== AUTO_CLOSE_TICKET_AUTHORIZATION) throw new TicketRecordAccessDeniedError();
      return ticket;
    }

    const identity = 'user' in principal ? principal.user : {
      user_id: principal.subject.userId,
      apiKeyId: principal.subject.apiKeyId,
    };
    if ('subject' in principal && principal.subject.tenant !== tenant) throw new TicketRecordAccessDeniedError();
    const proposed = input.dropTeamOnUnassignment && ticket.assigned_to && input.proposed?.assigned_to === null
      ? { ...input.proposed, assigned_team_id: null }
      : input.proposed;
    const contexts = await lockedTicketContexts(trx, tenant, identity, input.viaPrincipalUserId);
    for (const { user, context } of contexts) {
      const evaluation = ticketEvaluation(trx, context, action, ticket);
      if (!(await context.authorizationKernel.authorizeResource({
        ...evaluation, resource: { ...evaluation.resource, action: 'read' },
      })).allowed) throw new TicketRecordReadDeniedError();
      if (!(await context.authorizationKernel.authorizeMutation(evaluation)).allowed) {
        if (action === 'delete') throw new TicketRecordDeleteDeniedError();
        throw new TicketRecordAccessDeniedError();
      }
      if (action === 'delete' && !(await hasPermission(user, 'ticket', 'delete', trx, { lock: true }))) {
        throw new Error('Permission denied: Cannot delete ticket');
      }
      if (action === 'update' && input.requireUpdatePermission && !(await hasPermission(user, 'ticket', 'update', trx, { lock: true }))) {
        throw new Error('Permission denied: Cannot update ticket');
      }
      if (action === 'update' && proposed) {
        await assertProposedPlacementAllowed(trx, tenant, user, context, evaluation, ticket, proposed, { lock: true });
      }
      if ('kernel' in principal && user.user_id === principal.subject.userId) {
        if (!(await principal.kernel.authorizeResource({
          ...evaluation, resource: { ...evaluation.resource, action: 'read' },
        })).allowed || !(await principal.kernel.authorizeMutation(evaluation)).allowed) {
          throw new TicketRecordAccessDeniedError();
        }
      }
    }
    return ticket;
  } catch (error) {
    const permissionDenied = error instanceof Error && error.message.startsWith('Permission denied');
    if (permissionDenied && (clientPrincipal || input.conceal === 'all')) {
      throw new TicketRecordNotFoundError();
    }
    throw error;
  }
}

/**
 * Evaluate an assignment resolved after the mutation gate has locked the ticket.
 * The caller must pass that row and keep the same transaction through the write.
 */
export async function authorizeResolvedTicketAssignment(input: {
  trx: Knex.Transaction;
  tenant: string;
  user: SubjectUserInput;
  viaPrincipalUserId?: string | null;
  lockedTicket: LockedTicketRow;
  assignedTo: string;
  teamId: string;
}): Promise<void> {
  const { trx, tenant, user, viaPrincipalUserId, lockedTicket, assignedTo, teamId } = input;
  if (!trx.isTransaction) throw new Error('Ticket assignment authorization requires a transaction');
  for (const entry of await lockedTicketContexts(trx, tenant, user, viaPrincipalUserId)) {
    await assertProposedPlacementAllowed(
      trx, tenant, entry.user, entry.context, ticketEvaluation(trx, entry.context, 'update', lockedTicket),
      lockedTicket, { assigned_to: assignedTo, assigned_team_id: teamId }, { lock: true, requireCreateScope: false },
    );
  }
}

export type TicketCandidate = TicketProposedPlacement & Pick<Partial<ITicket>, 'entered_by'>;

/** Judge the candidate before the caller inserts it in the same transaction. */
export async function authorizeTicketRecordCandidate(input: {
  trx: Knex.Transaction;
  tenant: string;
  user: SubjectUserInput;
  viaPrincipalUserId?: string | null;
  candidate: TicketCandidate;
  requireCreatePermission?: boolean;
  /** Set only when a server-side default supplied the resolved billing profile. */
  inheritedBillingProfile?: boolean;
}): Promise<void> {
  const { trx, tenant, user, viaPrincipalUserId, candidate } = input;
  if (!trx.isTransaction) throw new Error('Ticket creation authorization requires a transaction');
  const candidateRow = { ...candidate, entered_by: candidate.entered_by ?? user.user_id ?? undefined };
  for (const entry of await lockedTicketContexts(trx, tenant, user, viaPrincipalUserId)) {
    if (input.requireCreatePermission
      && !(await hasPermission(entry.user, 'ticket', 'create', trx, { lock: true }))) {
      throw new RecordCreateDeniedError('ticket', 'ticket');
    }
    const evaluation = ticketEvaluation(trx, entry.context, 'create', candidateRow);
    if (!(await entry.context.authorizationKernel.authorizeMutation(evaluation)).allowed) {
      throw new RecordCreateDeniedError('ticket', 'ticket');
    }
    // Client scope is inherited from read by the kernel. Board fencing also applies to ticket creates.
    // Keep it a separate check so a board read rule cannot supply a missing create grant on a closed bundle.
    const boardRules = entry.context.ticketReadBundleNarrowingRules.filter(rule =>
      rule.resource === 'ticket' && rule.action === 'read' && rule.templateKey === 'selected_boards'
    );
    if (boardRules.length > 0) {
      const boardPolicy = new BundleAuthorizationKernelProvider({ resolveRules: async () => boardRules });
      const decision = await boardPolicy.evaluateNarrowing({
        ...evaluation, resource: { type: 'ticket', action: 'read' },
      });
      if (decision.scope.denied) throw new RecordCreateDeniedError('ticket', 'ticket');
    }
    if (resolveAppliedBuiltinResolvers(evaluation).length === 0) continue;
    if (candidate.contact_name_id) {
      const contact = await tenantScopedTable(trx, tenant, 'contacts')
        .where({ contact_name_id: candidate.contact_name_id }).forShare().first('client_id');
      if (!contact || !candidate.client_id || contact.client_id !== candidate.client_id) {
        throw new RecordCreateDeniedError('ticket', 'ticket');
      }
    }
    if (candidate.billing_profile_id) {
      const profile = await tenantScopedTable(trx, tenant, 'client_billing_profiles')
        .where({ billing_profile_id: candidate.billing_profile_id }).forShare().first('client_id');
      if (!profile || !candidate.client_id || profile.client_id !== candidate.client_id
        || (!input.inheritedBillingProfile && !(await hasPermission(entry.user, 'billing', 'update', trx, { lock: true })))) {
        throw new Error('Permission denied: Cannot set ticket billing profile');
      }
    }
  }
}
