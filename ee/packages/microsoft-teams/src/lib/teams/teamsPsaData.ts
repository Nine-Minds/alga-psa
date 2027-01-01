import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { ticketOriginSearch } from '@alga-psa/shared/lib/tickets/originSearch';
import { applyTicketPatch, TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_SOURCE } from '@alga-psa/shared/lib/ticketActivity';
import {
  publishTicketTransitionsAfterCommit,
  type TicketTransitionSnapshot,
} from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { resolveSeatAssigneeAudience } from '@alga-psa/shared/lib/humanWork/seatAssigneeAudience';
import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import {
  TicketRecordAccessDeniedError,
  TicketRecordNotFoundError,
  authorizeTicketRecordAccess,
  type TicketRecordRow,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import {
  createTicketReadScope,
  narrowTicketQueryToReadable,
} from '@alga-psa/authorization/ticketReadAuthorization';
import {
  User,
  computeWorkDateFields,
  createTenantKnex,
  getUserWithRoles,
  prepareTicketAssigneeChange,
  resolveUserTimeZone,
  tenantDb,
  truncateToMinute,
  withTransaction,
  type ServiceContext,
} from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  enforceTicketCloseRules,
  TicketCloseValidationError,
} from '@alga-psa/tickets/lib/validateTicketClosure';
import { blockNoteToPlainText } from '@alga-psa/formatting/blocknoteUtils';
import type { IUserWithRoles } from '@alga-psa/types';
import { recalculateProjectTaskActualHoursForEntryChange } from '@alga-psa/db';
import { prepareTicketResourceReassignment } from '@alga-psa/db/reassignTicketResources';
import {
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from './actions/teamsActionErrors';

export interface TeamsTicketRecord {
  ticket_id: string;
  ticket_number: string | null;
  title: string | null;
  status_name?: string | null;
  status_is_closed?: boolean | null;
  priority_name?: string | null;
  client_name?: string | null;
  contact_name?: string | null;
  assigned_to?: string | null;
  assigned_to_name?: string | null;
}

export interface TeamsProjectTaskRecord {
  task_id: string;
  project_id: string | null;
  task_name: string | null;
  description: string | null;
}

export interface TeamsContactRecord {
  contact_name_id: string;
  client_id: string | null;
  full_name: string | null;
  email: string | null;
  role: string | null;
  client_name?: string | null;
}

export interface TeamsTimeEntryRecord {
  entry_id: string;
  work_item_id: string | null;
  work_item_type: string | null;
  project_id?: string | null;
}

export interface TeamsApprovalRecord {
  id: string;
  approval_status: string | null;
}

export interface TeamsPendingApprovalRecord {
  id: string;
  approval_status: string | null;
  first_name: string | null;
  last_name: string | null;
  period_start_date: string | null;
  period_end_date: string | null;
}

export interface LoadChatTicketCardContextParams {
  tenantId: string;
  ticketId: string;
  actorUser?: IUserWithRoles | null;
  knex?: Knex | Knex.Transaction;
}

export interface ChatTicketCardTicket {
  ticketId: string;
  ticketNumber: string | null;
  title: string | null;
  description: string | null;
  boardId: string | null;
  boardName: string | null;
  statusId: string | null;
  statusName: string | null;
  statusIsClosed: boolean;
  statusColor: string | null;
  priorityId: string | null;
  priorityName: string | null;
  priorityColor: string | null;
  clientId: string | null;
  clientName: string | null;
  contactId: string | null;
  contactName: string | null;
  assignedTo: string | null;
  assignedToName: string | null;
  assignedTeamId: string | null;
  ticketOrigin: string | null;
  source: string | null;
  enteredAt: string | null;
  updatedAt: string | null;
  isUnassigned: boolean;
}

export interface ChatTicketCardStatusOption {
  statusId: string;
  name: string;
  isClosed: boolean;
  isDefault: boolean;
  color: string | null;
  orderNumber: number;
}

export interface ChatTicketCardTechnicianOption {
  userId: string;
  displayName: string;
  email: string | null;
}

export interface ChatTicketCardContext {
  ticket: ChatTicketCardTicket;
  statuses: ChatTicketCardStatusOption[];
  assignableTechnicians: ChatTicketCardTechnicianOption[];
}

export interface UpdateTeamsTicketAssigneeResult {
  updated: boolean;
  wasUnassigned: boolean;
  previousAssigneeId: string | null;
  previousAssigneeName: string | null;
  currentAssigneeId: string | null;
  currentAssigneeName: string | null;
}

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function normalizeOptionalTimestamp(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  return normalizeOptionalString(value);
}

function formatUserDisplayName(user?: {
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
} | null): string | null {
  if (!user) return null;
  const fullName = [user.first_name, user.last_name]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(' ');
  if (fullName) {
    return fullName;
  }
  return normalizeOptionalString(user.email);
}

function parseTicketAttributes(attributes: unknown): Record<string, unknown> | null {
  if (attributes && typeof attributes === 'object' && !Array.isArray(attributes)) {
    return attributes as Record<string, unknown>;
  }
  if (typeof attributes === 'string' && attributes.trim().length > 0) {
    try {
      const parsed = JSON.parse(attributes);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function extractTicketDescription(attributes: Record<string, unknown> | null): string | null {
  const rawDescription = attributes?.description;
  if (rawDescription === null || rawDescription === undefined) {
    return null;
  }
  const plain = blockNoteToPlainText(rawDescription, 4000);
  return plain.length > 0 ? plain : null;
}

function isTicketAccessDeniedError(error: unknown): boolean {
  if (error instanceof TicketRecordAccessDeniedError) {
    return true;
  }
  return (
    error instanceof Error &&
    (error.message.startsWith('Permission denied') || error.message === 'Ticket not found')
  );
}

/**
 * The per-record ticket decision (bundle, portfolio, board, assignment) for Teams actions. Coarse RBAC
 * is checked separately by the action. Only a denial or a missing ticket is translated; any other
 * fault propagates, so it never results in access.
 */
export async function authorizeTeamsTicketAccess(params: {
  tenantId: string;
  user: IUserWithRoles;
  ticketId: string;
  action: 'read' | 'update';
  trx?: Knex | Knex.Transaction;
  ticketRow?: TicketRecordRow;
  message?: string;
}): Promise<void> {
  const trx = params.trx ?? (await createTenantKnex(params.tenantId)).knex;
  try {
    await authorizeTicketRecordAccess({
      trx,
      tenant: params.tenantId,
      user: params.user,
      ticketId: params.ticketId,
      action: params.action,
      ticketRow: params.ticketRow,
    });
  } catch (error) {
    if (error instanceof TicketRecordNotFoundError) {
      throw new NotFoundError('Ticket not found');
    }
    if (
      error instanceof TicketRecordAccessDeniedError ||
      (error instanceof Error && /permission denied|forbidden/i.test(error.message))
    ) {
      throw new ForbiddenError(params.message ?? 'You do not have permission to access this ticket from Teams.');
    }
    throw error;
  }
}

/** Narrows a `tickets as t` query to what the user may read. Apply before ordering and limit. */
async function narrowTeamsTicketQuery(
  knex: Knex,
  tenantId: string,
  user: IUserWithRoles,
  query: Knex.QueryBuilder
): Promise<void> {
  const scope = await createTicketReadScope(knex, tenantId, user);
  await narrowTicketQueryToReadable(knex, scope, query, 't');
}

async function lookupTeamsUserDisplayNames(
  trx: Knex | Knex.Transaction,
  tenantId: string,
  userIds: Array<string | null | undefined>
): Promise<Map<string, string | null>> {
  const uniqueIds = Array.from(
    new Set(
      userIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    )
  );
  const result = new Map<string, string | null>();
  if (uniqueIds.length === 0) {
    return result;
  }

  const rows = (await tenantDb(trx, tenantId)
    .table('users')
    .whereIn('user_id', uniqueIds)
    .select('user_id', 'first_name', 'last_name', 'email')) as Array<{
    user_id: string;
    first_name?: string | null;
    last_name?: string | null;
    email?: string | null;
  }>;

  for (const row of rows) {
    result.set(String(row.user_id), formatUserDisplayName(row));
  }
  return result;
}

// Raw.as() is not reliably available on knex Raw instances after bundling —
// the production build throws `j(...).as is not a function`. Embed the AS
// clause directly in the raw SQL to avoid the prototype call entirely. Both
// tableAlias and outputAlias are hard-coded by the callers, so string
// interpolation here cannot become a SQL injection vector.
function fullNameExpression(knex: any, tableAlias: string, outputAlias: string): any {
  return knex.raw(
    `CASE WHEN ${tableAlias}.first_name IS NOT NULL AND ${tableAlias}.last_name IS NOT NULL THEN CONCAT(${tableAlias}.first_name, ' ', ${tableAlias}.last_name) ELSE NULL END AS ${outputAlias}`
  );
}

function buildTeamsTicketBaseQuery(knex: any, tenant: string) {
  const db = tenantDb(knex, tenant);
  const query = db.table('tickets as t');
  db.tenantJoin(query, 'clients as comp', 't.client_id', 'comp.client_id', { type: 'left' });
  db.tenantJoin(query, 'contacts as cont', 't.contact_name_id', 'cont.contact_name_id', { type: 'left' });
  db.tenantJoin(query, 'statuses as stat', 't.status_id', 'stat.status_id', { type: 'left' });
  db.tenantJoin(query, 'priorities as pri', 't.priority_id', 'pri.priority_id', { type: 'left' });
  db.tenantJoin(query, 'users as assigned_user', 't.assigned_to', 'assigned_user.user_id', { type: 'left' });

  return query.select(
      't.ticket_id',
      't.ticket_number',
      't.title',
      't.assigned_to',
      'comp.client_name',
      'cont.full_name as contact_name',
      'stat.name as status_name',
      'stat.is_closed as status_is_closed',
      'pri.priority_name',
      fullNameExpression(knex, 'assigned_user', 'assigned_to_name')
    );
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getTeamsTicketById(
  ticketId: string,
  context: ServiceContext
): Promise<TeamsTicketRecord | null> {
  const { knex } = await createTenantKnex(context.tenant);
  const ticket = await buildTeamsTicketBaseQuery(knex, context.tenant)
    .where('t.ticket_id', ticketId)
    .first();

  return (ticket as TeamsTicketRecord | undefined) ?? null;
}

export async function resolveTeamsTicketByReference(
  reference: string,
  context: ServiceContext
): Promise<TeamsTicketRecord | null> {
  // Accept human forms with a leading '#' ("ticket #1234").
  const trimmed = reference.trim().replace(/^#/, '');
  if (!trimmed) return null;

  const { knex } = await createTenantKnex(context.tenant);

  // Try exact match on ticket_number first (case-insensitive) — this is the
  // human-friendly identifier users will type in bot commands.
  const byNumber = await buildTeamsTicketBaseQuery(knex, context.tenant)
    .whereRaw('LOWER("t"."ticket_number") = ?', [trimmed.toLowerCase()])
    .first();
  if (byNumber) return byNumber as TeamsTicketRecord;

  // Purely numeric references also match prefixed/zero-padded ticket numbers
  // (e.g. "1833" resolves alga0001833). Tenant scoping comes from the base
  // query, so identical numbers in other tenants never leak.
  if (/^\d+$/.test(trimmed)) {
    const byNumericSuffix = await buildTeamsTicketBaseQuery(knex, context.tenant)
      .whereRaw('"t"."ticket_number" ~* ?', [`^[^0-9]*0*${trimmed}$`])
      .first();
    if (byNumericSuffix) return byNumericSuffix as TeamsTicketRecord;
  }

  // Fall back to ticket_id lookup only when the reference looks like a UUID.
  if (UUID_PATTERN.test(trimmed)) {
    const byId = await buildTeamsTicketBaseQuery(knex, context.tenant)
      .where('t.ticket_id', trimmed)
      .first();
    return (byId as TeamsTicketRecord | undefined) ?? null;
  }

  return null;
}

export interface TeamsClientRecord {
  client_id: string;
  client_name: string | null;
}

export async function searchTeamsClientsByName(params: {
  tenantId: string;
  name: string;
  limit: number;
}): Promise<TeamsClientRecord[]> {
  const trimmed = params.name.trim();
  if (!trimmed) return [];

  const { knex } = await createTenantKnex(params.tenantId);
  const rows = await tenantDb(knex, params.tenantId).table('clients')
    .where('is_inactive', false)
    .whereILike('client_name', `%${trimmed}%`)
    .select('client_id', 'client_name')
    .orderBy('client_name', 'asc')
    .limit(params.limit);

  return rows as TeamsClientRecord[];
}

export async function listTeamsActiveClients(params: {
  tenantId: string;
  limit: number;
}): Promise<TeamsClientRecord[]> {
  const { knex } = await createTenantKnex(params.tenantId);
  const rows = await tenantDb(knex, params.tenantId).table('clients')
    .where('is_inactive', false)
    .select('client_id', 'client_name')
    .orderBy('client_name', 'asc')
    .limit(params.limit);

  return rows as TeamsClientRecord[];
}

export interface TeamsTicketCreationDefaults {
  boardId: string | null;
  statusId: string | null;
}

/**
 * Default board + open status used when a ticket is created from a bot chat
 * command (no picker UI). Prefers the tenant default board, then that
 * board's default open status.
 */
export async function getTeamsTicketCreationDefaults(params: {
  tenantId: string;
}): Promise<TeamsTicketCreationDefaults> {
  const { knex } = await createTenantKnex(params.tenantId);
  const db = tenantDb(knex, params.tenantId);

  const board = (await db.table('boards')
    .where('is_inactive', false)
    .select('board_id')
    .orderBy([
      { column: 'is_default', order: 'desc' },
      { column: 'board_name', order: 'asc' },
    ])
    .first()) as { board_id?: string | null } | undefined;

  const boardId = board?.board_id ?? null;
  if (!boardId) {
    return { boardId: null, statusId: null };
  }

  // Board-scoped only: ticket creation validates status.board_id === boardId
  // strictly (shared/models/ticketModel), so a global status would be rejected.
  const status = (await db.table('statuses')
    .where({ status_type: 'ticket', is_closed: false, board_id: boardId })
    .select('status_id')
    .orderBy([
      { column: 'is_default', order: 'desc' },
      { column: 'order_number', order: 'asc' },
    ])
    .first()) as { status_id?: string | null } | undefined;

  return { boardId, statusId: status?.status_id ?? null };
}

export async function listAssignedOpenTeamsTickets(params: {
  tenantId: string;
  assignedToUserId: string;
  user: IUserWithRoles;
  limit: number;
}): Promise<TeamsTicketRecord[]> {
  const { knex } = await createTenantKnex(params.tenantId);
  const query = buildTeamsTicketBaseQuery(knex, params.tenantId)
    .andWhere('t.assigned_to', params.assignedToUserId)
    .andWhere((builder: any) => {
      builder.where('stat.is_closed', false).orWhereNull('stat.is_closed');
    });
  await narrowTeamsTicketQuery(knex, params.tenantId, params.user, query);
  const rows = await query.orderBy('t.entered_at', 'desc').limit(params.limit);

  return rows as TeamsTicketRecord[];
}

export async function searchTeamsTickets(params: {
  tenantId: string;
  user: IUserWithRoles;
  query: string;
  limit: number;
  includeClosed?: boolean;
}): Promise<TeamsTicketRecord[]> {
  const { knex } = await createTenantKnex(params.tenantId);
  const searchOrigins = await canSearchTicketOrigins(knex, params.tenantId, params.user);
  const query = buildTeamsTicketBaseQuery(knex, params.tenantId)
    .modify((builder: any) => {
      if (!params.includeClosed) {
        builder.where((sub: any) => {
          sub.where('stat.is_closed', false).orWhereNull('stat.is_closed');
        });
      }
    })
    .where((builder: any) => {
      builder
        .whereILike('t.title', `%${params.query}%`)
        .orWhereILike('t.ticket_number', `%${params.query}%`)
        .orWhereILike('comp.client_name', `%${params.query}%`)
        .orWhereILike('cont.full_name', `%${params.query}%`);
      if (searchOrigins) {
        builder.orWhereExists(ticketOriginSearch(knex, params.tenantId, `%${params.query}%`, true));
      }
    });
  await narrowTeamsTicketQuery(knex, params.tenantId, params.user, query);
  const rows = await query.orderBy('t.entered_at', 'desc').limit(params.limit);

  return rows as TeamsTicketRecord[];
}

export interface UpdateTeamsTicketStatusResult {
  ticketId: string;
  previousStatusId: string;
  statusId: string;
  statusName: string;
  isClosed: boolean;
  changed: boolean;
}

export async function updateTeamsTicketStatus(params: {
  ticketId: string;
  tenantId: string;
  statusId: string;
  user: IUserWithRoles;
}): Promise<UpdateTeamsTicketStatusResult> {
  const { knex } = await createTenantKnex(params.tenantId);
  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, params.tenantId);

    const ticket = (await db
      .table('tickets')
      .where({ ticket_id: params.ticketId })
      .forUpdate()
      .first(
        'ticket_id',
        'board_id',
        'status_id',
        'priority_id',
        'category_id',
        'subcategory_id',
        'assigned_to',
        'assigned_team_id',
        'entered_by',
        'client_id',
        'contact_name_id',
        'billing_profile_id',
        'attributes',
        'escalated',
        'response_state'
      )) as
      | (TicketRecordRow & {
          status_id: string;
          priority_id: string | null;
          category_id: string | null;
          subcategory_id: string | null;
          escalated: boolean | null;
          response_state: string | null;
        })
      | undefined;

    if (!ticket) {
      throw new NotFoundError('Ticket not found');
    }

    await authorizeTeamsTicketAccess({
      trx,
      tenantId: params.tenantId,
      user: params.user,
      ticketId: params.ticketId,
      action: 'update',
      ticketRow: ticket,
      message: 'You do not have permission to update this ticket from Teams.',
    });

    if (!UUID_PATTERN.test(params.statusId)) {
      throw new ValidationError('Validation failed', [
        {
          path: ['statusId'],
          message: 'Select a valid status for this ticket board.',
        },
      ]);
    }

    const nextStatus = (await db
      .table('statuses')
      .where({ status_id: params.statusId, status_type: 'ticket' })
      .first('status_id', 'name', 'board_id', 'is_closed')) as
      | { status_id: string; name: string; board_id: string | null; is_closed: boolean | null }
      | undefined;

    if (!nextStatus) {
      throw new ValidationError('Validation failed', [
        {
          path: ['statusId'],
          message: 'The selected status was not found.',
        },
      ]);
    }

    if (!ticket.board_id || nextStatus.board_id !== ticket.board_id) {
      throw new ValidationError('Validation failed', [
        {
          path: ['statusId'],
          message: 'The selected status does not belong to this ticket board.',
        },
      ]);
    }

    const previousStatus = ticket.status_id
      ? ((await db
          .table('statuses')
          .where({ status_id: ticket.status_id })
          .first('status_id', 'is_closed')) as { status_id: string; is_closed: boolean | null } | undefined)
      : undefined;

    const previousIsClosed = Boolean(previousStatus?.is_closed);
    const nextIsClosed = Boolean(nextStatus.is_closed);
    const statusChanged = ticket.status_id !== params.statusId;

    if (statusChanged && !previousIsClosed && nextIsClosed) {
      try {
        await enforceTicketCloseRules(trx, params.tenantId, {
          ticket: {
            ticket_id: ticket.ticket_id,
            board_id: ticket.board_id,
            category_id: ticket.category_id ?? null,
            subcategory_id: ticket.subcategory_id ?? null,
            priority_id: ticket.priority_id ?? null,
            assigned_to: ticket.assigned_to ?? null,
          },
          actor: {
            actorType: TICKET_ACTIVITY_ACTOR.USER,
            userId: params.user.user_id,
          },
          source: TICKET_ACTIVITY_SOURCE.API,
        });
      } catch (error) {
        if (error instanceof TicketCloseValidationError) {
          throw new ValidationError(
            error.message,
            error.failures.map((failure) => ({
              path: ['statusId'],
              message: failure.message,
            }))
          );
        }
        throw error;
      }
    }

    if (statusChanged) {
      const before: TicketTransitionSnapshot = {
        ticketId: ticket.ticket_id,
        statusId: ticket.status_id,
        priorityId: ticket.priority_id ?? null,
        assignedTo: ticket.assigned_to ?? null,
        assignedTeamId: ticket.assigned_team_id ?? null,
        boardId: ticket.board_id,
        escalated: ticket.escalated ?? null,
      };

      const updateData: Record<string, unknown> = {
        status_id: params.statusId,
        is_closed: nextIsClosed,
      };

      if (nextIsClosed && !previousIsClosed) {
        updateData.closed_at = new Date();
        updateData.closed_by = params.user.user_id;
        if (ticket.response_state) {
          updateData.response_state = null;
        }
      } else if (!nextIsClosed && previousIsClosed) {
        updateData.closed_at = null;
        updateData.closed_by = null;
      }

      // LEVERAGE: pattern ticket-status-write — applyTicketPatch spreads the status clock patch into the UPDATE
      await applyTicketPatch(trx, {
        tenant: params.tenantId,
        ticketId: params.ticketId,
        patch: updateData,
        actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: params.user.user_id },
        source: TICKET_ACTIVITY_SOURCE.API,
      });

      await publishTicketTransitionsAfterCommit(trx, {
        tenant: params.tenantId,
        before,
        after: {
          ...before,
          statusId: params.statusId,
        },
        actorUserId: params.user.user_id,
      });
    }

    return {
      ticketId: ticket.ticket_id,
      previousStatusId: ticket.status_id,
      statusId: params.statusId,
      statusName: nextStatus.name,
      isClosed: nextIsClosed,
      changed: statusChanged,
    };
  });
}

export async function loadChatTicketCardContext(
  params: LoadChatTicketCardContextParams
): Promise<ChatTicketCardContext | null> {
  const ticketId = params.ticketId?.trim();
  if (!ticketId) {
    return null;
  }

  const knex = params.knex ?? (await createTenantKnex(params.tenantId)).knex;
  const db = tenantDb(knex, params.tenantId);

  const ticketQuery = db.table('tickets as t');
  db.tenantJoin(ticketQuery, 'boards as b', 't.board_id', 'b.board_id', { type: 'left' });
  db.tenantJoin(ticketQuery, 'statuses as stat', 't.status_id', 'stat.status_id', { type: 'left' });
  db.tenantJoin(ticketQuery, 'priorities as pri', 't.priority_id', 'pri.priority_id', { type: 'left' });
  db.tenantJoin(ticketQuery, 'clients as comp', 't.client_id', 'comp.client_id', { type: 'left' });
  db.tenantJoin(ticketQuery, 'contacts as cont', 't.contact_name_id', 'cont.contact_name_id', { type: 'left' });
  db.tenantJoin(ticketQuery, 'users as assigned_user', 't.assigned_to', 'assigned_user.user_id', { type: 'left' });

  const row = (await ticketQuery
    .where('t.ticket_id', ticketId)
    .select(
      't.ticket_id',
      't.ticket_number',
      't.title',
      't.board_id',
      'b.board_name',
      't.status_id',
      'stat.name as status_name',
      'stat.is_closed as status_is_closed',
      'stat.color as status_color',
      't.priority_id',
      'pri.priority_name',
      'pri.color as priority_color',
      't.client_id',
      'comp.client_name',
      't.contact_name_id',
      'cont.full_name as contact_name',
      't.assigned_to',
      fullNameExpression(knex, 'assigned_user', 'assigned_to_name'),
      'assigned_user.first_name as assigned_to_first_name',
      'assigned_user.last_name as assigned_to_last_name',
      'assigned_user.email as assigned_to_email',
      't.assigned_team_id',
      't.entered_by',
      't.billing_profile_id',
      't.attributes',
      't.ticket_origin',
      't.source',
      't.entered_at',
      't.updated_at'
    )
    .first()) as Record<string, unknown> | undefined;

  if (!row) {
    return null;
  }

  const parsedAttributes = parseTicketAttributes(row.attributes);
  const assignedTo = normalizeOptionalString(row.assigned_to);
  const assignedToName = assignedTo
    ? normalizeOptionalString(row.assigned_to_name) ??
      formatUserDisplayName({
        first_name: row.assigned_to_first_name as string | null | undefined,
        last_name: row.assigned_to_last_name as string | null | undefined,
        email: row.assigned_to_email as string | null | undefined,
      })
    : null;
  const boardId = normalizeOptionalString(row.board_id);

  const ticket: ChatTicketCardTicket = {
    ticketId: String(row.ticket_id),
    ticketNumber: normalizeOptionalString(row.ticket_number),
    title: normalizeOptionalString(row.title),
    description: extractTicketDescription(parsedAttributes),
    boardId,
    boardName: normalizeOptionalString(row.board_name),
    statusId: normalizeOptionalString(row.status_id),
    statusName: normalizeOptionalString(row.status_name),
    statusIsClosed: Boolean(row.status_is_closed),
    statusColor: normalizeOptionalString(row.status_color),
    priorityId: normalizeOptionalString(row.priority_id),
    priorityName: normalizeOptionalString(row.priority_name),
    priorityColor: normalizeOptionalString(row.priority_color),
    clientId: normalizeOptionalString(row.client_id),
    clientName: normalizeOptionalString(row.client_name),
    contactId: normalizeOptionalString(row.contact_name_id),
    contactName: normalizeOptionalString(row.contact_name),
    assignedTo,
    assignedToName,
    assignedTeamId: normalizeOptionalString(row.assigned_team_id),
    ticketOrigin: normalizeOptionalString(row.ticket_origin),
    source: normalizeOptionalString(row.source),
    enteredAt: normalizeOptionalTimestamp(row.entered_at),
    updatedAt: normalizeOptionalTimestamp(row.updated_at),
    isUnassigned: !assignedTo,
  };

  let statuses: ChatTicketCardStatusOption[] = [];
  if (boardId) {
    const statusRows = (await db
      .table('statuses')
      .where({ status_type: 'ticket', board_id: boardId })
      .select('status_id', 'name', 'is_closed', 'is_default', 'color', 'order_number')
      .orderBy([
        { column: 'order_number', order: 'asc' },
        { column: 'name', order: 'asc' },
      ])) as Array<Record<string, unknown>>;

    statuses = statusRows.map((statusRow) => ({
      statusId: String(statusRow.status_id),
      name: String(statusRow.name),
      isClosed: Boolean(statusRow.is_closed),
      isDefault: Boolean(statusRow.is_default),
      color: normalizeOptionalString(statusRow.color),
      orderNumber: Number(statusRow.order_number ?? 0),
    }));
  }

  const seatAudience = params.actorUser
    ? await resolveSeatAssigneeAudience(knex, params.tenantId, params.actorUser)
    : null;

  const assignableTechnicians: ChatTicketCardTechnicianOption[] = [];
  if (seatAudience === null || seatAudience.length > 0) {
    let candidateQuery = db
      .table('users')
      .where({ user_type: 'internal', is_inactive: false })
      .select('user_id', 'first_name', 'last_name', 'email', 'seat_reader');

    if (seatAudience !== null) {
      candidateQuery = candidateQuery.whereIn('user_id', seatAudience);
    }

    const candidateRows = (await candidateQuery) as Array<{
      user_id: string;
      first_name?: string | null;
      last_name?: string | null;
      email?: string | null;
      seat_reader?: boolean | null;
    }>;

    const ticketRow: TicketRecordRow = {
      ticket_id: ticket.ticketId,
      assigned_to: ticket.assignedTo,
      entered_by: normalizeOptionalString(row.entered_by),
      client_id: ticket.clientId,
      board_id: ticket.boardId,
      assigned_team_id: ticket.assignedTeamId,
      contact_name_id: ticket.contactId,
      billing_profile_id: normalizeOptionalString(row.billing_profile_id),
      attributes: parsedAttributes,
    };

    for (const candidate of candidateRows) {
      const candidateUserId = String(candidate.user_id);
      try {
        const userWithRoles = await getUserWithRoles(candidateUserId, params.tenantId);
        if (!userWithRoles) {
          continue;
        }
        if (!(await hasPermission(userWithRoles, 'ticket', 'read', knex))) {
          continue;
        }
        await authorizeTicketRecordAccess({
          trx: knex,
          tenant: params.tenantId,
          user: userWithRoles,
          ticketId: ticket.ticketId,
          action: 'read',
          ticketRow,
        });
        assignableTechnicians.push({
          userId: candidateUserId,
          displayName: formatUserDisplayName(candidate) ?? 'Unnamed technician',
          email: normalizeOptionalString(candidate.email),
        });
      } catch (error) {
        if (!isTicketAccessDeniedError(error)) {
          throw error;
        }
      }
    }

    assignableTechnicians.sort(
      (a, b) =>
        a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }) ||
        a.userId.localeCompare(b.userId)
    );
  }

  return {
    ticket,
    statuses,
    assignableTechnicians,
  };
}

export async function updateTeamsTicketAssignee(params: {
  ticketId: string;
  tenantId: string;
  assigneeId: string;
  actorUserId: string;
  user: IUserWithRoles;
  onlyIfUnassigned?: boolean;
  /** Internal note written with the assignment, under the same decision on the locked ticket. */
  note?: string;
}): Promise<UpdateTeamsTicketAssigneeResult> {
  const { knex } = await createTenantKnex(params.tenantId);
  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, params.tenantId);
    const ticket = (await db
      .table('tickets')
      .where({ ticket_id: params.ticketId })
      .forUpdate()
      .first(
        'ticket_id',
        'board_id',
        'assigned_to',
        'assigned_team_id',
        'entered_by',
        'client_id',
        'contact_name_id',
        'billing_profile_id',
        'attributes'
      )) as (TicketRecordRow & { assigned_to?: string | null }) | undefined;

    if (!ticket) {
      throw new NotFoundError('Ticket not found');
    }

    await authorizeTeamsTicketAccess({
      trx,
      tenantId: params.tenantId,
      user: params.user,
      ticketId: params.ticketId,
      action: 'update',
      ticketRow: ticket,
      message: 'You do not have permission to assign this ticket from Teams.',
    });

    if (!UUID_PATTERN.test(params.assigneeId)) {
      throw new ValidationError('Select a valid active technician to assign this ticket.', [
        {
          path: ['assigneeId'],
          message: 'Select a valid active technician to assign this ticket.',
        },
      ]);
    }

    const assigneeRow = (await db
      .table('users')
      .where({
        user_id: params.assigneeId,
        user_type: 'internal',
        is_inactive: false,
      })
      .first('user_id')) as { user_id?: string | null } | undefined;

    if (!assigneeRow?.user_id) {
      throw new ValidationError('The selected technician is not an active internal user in this tenant.', [
        {
          path: ['assigneeId'],
          message: 'The selected technician is not an active internal user in this tenant.',
        },
      ]);
    }

    const previousAssigneeId = normalizeOptionalString(ticket.assigned_to);
    const wasUnassigned = !previousAssigneeId;

    if (params.onlyIfUnassigned === true && !wasUnassigned) {
      const names = await lookupTeamsUserDisplayNames(trx, params.tenantId, [previousAssigneeId]);
      const previousAssigneeName = previousAssigneeId ? (names.get(previousAssigneeId) ?? null) : null;
      return {
        updated: false,
        wasUnassigned: false,
        previousAssigneeId,
        previousAssigneeName,
        currentAssigneeId: previousAssigneeId,
        currentAssigneeName: previousAssigneeName,
      };
    }

    const finalizeResources = await prepareTicketResourceReassignment(
      trx, params.tenantId, params.ticketId, ticket.assigned_to, params.assigneeId,
    );
    // LEVERAGE: pattern ticket-assignee-write — every tickets.assigned_to change advances the seat work revision in its transaction
    const recordAssigneeChange = await prepareTicketAssigneeChange(trx, params.tenantId, params.ticketId);
    await applyTicketPatch(trx, {
      tenant: params.tenantId,
      ticketId: params.ticketId,
      patch: { assigned_to: params.assigneeId },
      actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: params.actorUserId },
      source: TICKET_ACTIVITY_SOURCE.API,
    });
    await finalizeResources();
    await recordAssigneeChange(params.assigneeId);
    if (params.note) {
      await insertTeamsTicketComment(trx, {
        ticketId: params.ticketId,
        tenantId: params.tenantId,
        actorUserId: params.actorUserId,
        commentText: params.note,
        isInternal: true,
      });
    }

    const names = await lookupTeamsUserDisplayNames(trx, params.tenantId, [
      previousAssigneeId,
      params.assigneeId,
    ]);
    return {
      updated: true,
      wasUnassigned,
      previousAssigneeId,
      previousAssigneeName: previousAssigneeId ? (names.get(previousAssigneeId) ?? null) : null,
      currentAssigneeId: params.assigneeId,
      currentAssigneeName: names.get(params.assigneeId) ?? null,
    };
  });
}

async function insertTeamsTicketComment(
  trx: Knex.Transaction,
  params: {
    ticketId: string;
    tenantId: string;
    actorUserId: string;
    commentText: string;
    isInternal: boolean;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  const db = tenantDb(trx, params.tenantId);

  // comments.thread_id is NOT NULL — create the thread row first.
  const teamsCommentId = randomUUID();
  const teamsThreadId = randomUUID();
  const teamsNowIso = new Date().toISOString();

  await db.table('comment_threads').insert({
    tenant: params.tenantId,
    thread_id: teamsThreadId,
    ticket_id: params.ticketId,
    project_task_id: null,
    root_comment_id: teamsCommentId,
    is_internal: params.isInternal,
    reply_count: 0,
    last_activity_at: teamsNowIso,
    created_at: teamsNowIso,
    created_by: params.actorUserId || null,
  });

  await db.table('comments').insert({
    comment_id: teamsCommentId,
    thread_id: teamsThreadId,
    ticket_id: params.ticketId,
    note: params.commentText,
    is_internal: params.isInternal,
    is_resolution: false,
    user_id: params.actorUserId,
    tenant: params.tenantId,
    created_at: teamsNowIso,
    updated_at: teamsNowIso,
    metadata: params.metadata,
  });

  // Not routed through applyTicketPatch: the comment itself is the timeline entry (comments are merged
  // into the ticket timeline), so this stamp is already explained and adds no curated field change.
  await db.table('tickets')
    .where({ ticket_id: params.ticketId })
    .update({
      updated_by: params.actorUserId,
      updated_at: trx.raw('now()'),
    });
}

export async function addTeamsTicketComment(params: {
  ticketId: string;
  tenantId: string;
  actorUserId: string;
  user: IUserWithRoles;
  commentText: string;
  isInternal: boolean;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const { knex } = await createTenantKnex(params.tenantId);
  await withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, params.tenantId);
    const ticket = (await db.table('tickets')
      .where({ ticket_id: params.ticketId })
      .first(
        'ticket_id',
        'board_id',
        'assigned_to',
        'assigned_team_id',
        'entered_by',
        'client_id',
        'contact_name_id',
        'billing_profile_id',
        'attributes'
      )) as TicketRecordRow | undefined;

    if (!ticket) {
      throw new NotFoundError('Ticket not found');
    }

    await authorizeTeamsTicketAccess({
      trx,
      tenantId: params.tenantId,
      user: params.user,
      ticketId: params.ticketId,
      action: 'update',
      ticketRow: ticket,
      message: params.isInternal
        ? 'You do not have permission to add notes to this ticket from Teams.'
        : 'You do not have permission to reply to this ticket from Teams.',
    });

    await insertTeamsTicketComment(trx, params);
  });
}

export async function getTeamsProjectTaskById(
  taskId: string,
  context: ServiceContext
): Promise<TeamsProjectTaskRecord | null> {
  const { knex } = await createTenantKnex(context.tenant);
  const task = await tenantDb(knex, context.tenant).table('project_tasks')
    .where({ task_id: taskId })
    .select('task_id', 'project_id', 'task_name', 'description')
    .first();

  return (task as TeamsProjectTaskRecord | undefined) ?? null;
}

export async function listTeamsProjectTasks(
  projectId: string,
  context: ServiceContext
): Promise<TeamsProjectTaskRecord[]> {
  const { knex } = await createTenantKnex(context.tenant);
  const rows = await tenantDb(knex, context.tenant).table('project_tasks')
    .where({ project_id: projectId })
    .select('task_id', 'project_id', 'task_name', 'description')
    .orderBy([{ column: 'order_key', order: 'asc' }, { column: 'wbs_code', order: 'asc' }]);

  return rows as TeamsProjectTaskRecord[];
}

export async function getTeamsContactById(
  contactId: string,
  context: ServiceContext
): Promise<TeamsContactRecord | null> {
  const { knex } = await createTenantKnex(context.tenant);
  const db = tenantDb(knex, context.tenant);
  const contactQuery = db.table('contacts as c');
  db.tenantJoin(contactQuery, 'clients as comp', 'c.client_id', 'comp.client_id', { type: 'left' });

  const contact = await contactQuery
    .where({ 'c.contact_name_id': contactId })
    .select('c.contact_name_id', 'c.client_id', 'c.full_name', 'c.email', 'c.role', 'comp.client_name')
    .first();

  return (contact as unknown as TeamsContactRecord | undefined) ?? null;
}

export async function searchTeamsContacts(params: {
  tenantId: string;
  query: string;
  limit: number;
}): Promise<TeamsContactRecord[]> {
  const { knex } = await createTenantKnex(params.tenantId);
  const db = tenantDb(knex, params.tenantId);
  const normalizedDigits = params.query.replace(/\D/g, '');
  const contactQuery = db.table('contacts as c');
  db.tenantJoin(contactQuery, 'clients as comp', 'c.client_id', 'comp.client_id', { type: 'left' });

  const rows = await contactQuery
    .andWhere('c.is_inactive', false)
    .where((builder: any) => {
      builder
        .whereILike('c.full_name', `%${params.query}%`)
        .orWhereILike('c.email', `%${params.query}%`)
        .orWhereILike('c.role', `%${params.query}%`)
        .orWhereILike('comp.client_name', `%${params.query}%`)
        .orWhereExists(
          db.subquery('contact_phone_numbers as cpn')
            .select(knex.raw('1'))
            .andWhereRaw('cpn.contact_name_id = c.contact_name_id')
            .andWhere(function matchPhone(this: any) {
              this.whereILike('cpn.phone_number', `%${params.query}%`);
              if (normalizedDigits) {
                this.orWhere('cpn.normalized_phone_number', 'like', `%${normalizedDigits}%`);
              }
            })
        );
    })
    .select('c.contact_name_id', 'c.client_id', 'c.full_name', 'c.email', 'c.role', 'comp.client_name')
    .orderBy('c.full_name', 'asc')
    .limit(params.limit);

  return rows as unknown as TeamsContactRecord[];
}

export async function getTeamsTimeEntryById(
  entryId: string,
  context: ServiceContext
): Promise<TeamsTimeEntryRecord | null> {
  const { knex } = await createTenantKnex(context.tenant);
  const entry = await tenantDb(knex, context.tenant).table('time_entries')
    .where({ entry_id: entryId })
    .select('entry_id', 'work_item_id', 'work_item_type')
    .first();

  return (entry as TeamsTimeEntryRecord | undefined) ?? null;
}

export async function createTeamsTimeEntry(params: {
  tenantId: string;
  actorUserId: string;
  user: IUserWithRoles;
  workItemType: 'ticket' | 'project_task';
  workItemId: string;
  startTime: string;
  endTime: string;
  notes: string;
  billable: boolean;
}): Promise<TeamsTimeEntryRecord> {
  const { knex } = await createTenantKnex(params.tenantId);
  const userTimeZone = await resolveUserTimeZone(knex, params.tenantId, params.actorUserId);
  const { work_date, work_timezone } = computeWorkDateFields(params.startTime, userTimeZone);
  // LEVERAGE: pattern time-entry-duration-persist — same normalize-to-minute + round shape used
  // by TimeEntryService and the workflow runtime. Teams supplies real meeting instants, so the
  // seconds must be dropped here too or stored entries reproduce the off-by-one duration bug.
  const startTime = truncateToMinute(params.startTime);
  const endTime = truncateToMinute(params.endTime);
  const billableDuration = Math.max(
    0,
    Math.round((endTime.getTime() - startTime.getTime()) / 60000)
  );
  const entryId = randomUUID();

  let projectId: string | null = null;
  if (params.workItemType === 'project_task') {
    const task = await tenantDb(knex, params.tenantId).table('project_tasks')
      .where({ task_id: params.workItemId })
      .select('project_id')
      .first();
    projectId = (task as { project_id?: string | null } | undefined)?.project_id ?? null;
  }

  await withTransaction(knex, async (trx) => {
    const entry = {
      tenant: params.tenantId,
      entry_id: entryId,
      user_id: params.actorUserId,
      start_time: startTime,
      end_time: endTime,
      work_date,
      work_timezone,
      notes: params.notes || null,
      work_item_id: params.workItemId,
      work_item_type: params.workItemType,
      billable_duration: params.billable ? billableDuration : 0,
      approval_status: 'DRAFT',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      created_by: params.actorUserId,
      updated_by: params.actorUserId,
    };
    if (params.workItemType === 'ticket') {
      await authorizeTeamsTicketAccess({
        trx,
        tenantId: params.tenantId,
        user: params.user,
        ticketId: params.workItemId,
        action: 'read',
        message: 'You do not have permission to log time on this ticket from Teams.',
      });
    }
    await tenantDb(trx, params.tenantId).table('time_entries').insert(entry);
    await recalculateProjectTaskActualHoursForEntryChange(trx, params.tenantId, null, entry);
  });

  return {
    entry_id: entryId,
    work_item_id: params.workItemId,
    work_item_type: params.workItemType,
    project_id: projectId,
  };
}

export async function getTeamsApprovalById(
  approvalId: string,
  context: ServiceContext
): Promise<TeamsApprovalRecord | null> {
  const { knex } = await createTenantKnex(context.tenant);
  const approval = await tenantDb(knex, context.tenant).table('time_sheets')
    .where({ id: approvalId })
    .select('id', 'approval_status')
    .first();

  return (approval as TeamsApprovalRecord | undefined) ?? null;
}

export async function approveTeamsTimeSheet(params: {
  approvalId: string;
  tenantId: string;
  actorUserId: string;
  approvalNotes?: string;
}): Promise<void> {
  const { knex } = await createTenantKnex(params.tenantId);
  await withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, params.tenantId);

    await db.table('time_sheets')
      .where({ id: params.approvalId })
      .update({
        approval_status: 'APPROVED',
        approved_at: new Date(),
        approved_by: params.actorUserId,
        approval_notes: params.approvalNotes,
        updated_at: new Date(),
      });

    await db.table('time_entries')
      .where({ time_sheet_id: params.approvalId })
      .update({
        approval_status: 'APPROVED',
        approved_at: new Date(),
        approved_by: params.actorUserId,
        updated_at: new Date(),
      });

    if (params.approvalNotes) {
      await db.table('time_sheet_comments').insert({
        time_sheet_id: params.approvalId,
        user_id: params.actorUserId,
        comment_text: params.approvalNotes,
        user_role: 'approver',
        tenant: params.tenantId,
        created_at: new Date(),
      });
    }
  });
}

export async function requestChangesForTeamsTimeSheet(params: {
  approvalId: string;
  tenantId: string;
  actorUserId: string;
  changeReason: string;
  detailedFeedback: string;
}): Promise<void> {
  const { knex } = await createTenantKnex(params.tenantId);
  await withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, params.tenantId);

    await db.table('time_sheets')
      .where({ id: params.approvalId })
      .update({
        approval_status: 'CHANGES_REQUESTED',
        change_reason: params.changeReason,
        detailed_feedback: params.detailedFeedback,
        updated_at: new Date(),
      });

    await db.table('time_sheet_comments').insert({
      time_sheet_id: params.approvalId,
      user_id: params.actorUserId,
      comment_text: `Changes requested: ${params.changeReason}${params.detailedFeedback ? `\n\nDetails: ${params.detailedFeedback}` : ''}`,
      user_role: 'approver',
      tenant: params.tenantId,
      created_at: new Date(),
    });
  });
}

export async function listPendingApprovalsForTeams(params: {
  tenantId: string;
  user: IUserWithRoles;
  limit: number;
  query?: string;
}): Promise<TeamsPendingApprovalRecord[]> {
  const { knex } = await createTenantKnex(params.tenantId);
  const db = tenantDb(knex, params.tenantId);
  const canReadAll = await hasPermission(params.user, 'time_sheet', 'read_all', knex);
  const normalizedQuery = params.query?.trim();

  let query = db.table('time_sheets');
  db.tenantJoin(query, 'users', 'time_sheets.user_id', 'users.user_id');
  db.tenantJoin(query, 'time_periods', 'time_sheets.period_id', 'time_periods.period_id');

  query = query.whereIn('time_sheets.approval_status', ['SUBMITTED', 'CHANGES_REQUESTED'])
    .select(
      'time_sheets.id',
      'time_sheets.approval_status',
      'users.first_name',
      'users.last_name',
      'time_periods.start_date as period_start_date',
      'time_periods.end_date as period_end_date'
    )
    .orderBy('time_sheets.submitted_at', 'asc')
    .limit(params.limit);

  if (normalizedQuery) {
    query = query.where((builder: any) => {
      builder
        .whereILike('time_sheets.id', `%${normalizedQuery}%`)
        .orWhereILike('users.first_name', `%${normalizedQuery}%`)
        .orWhereILike('users.last_name', `%${normalizedQuery}%`)
        .orWhere(knex.raw(`CONCAT(users.first_name, ' ', users.last_name)`), 'ilike', `%${normalizedQuery}%`);
    });
  }

  if (!canReadAll) {
    const reportsToUserIds = await User.getReportsToSubordinateIds(knex, params.user.user_id);

    query = query
      .where((builder: any) => {
        const managerScope = db.subquery('team_members')
          .select(knex.raw('1'));
        db.tenantJoin(managerScope, 'teams', 'team_members.team_id', 'teams.team_id');

        builder.whereExists(
          managerScope
            .where('team_members.user_id', knex.ref('users.user_id'))
            .andWhere('teams.manager_id', params.user.user_id)
        );

        if (reportsToUserIds.length > 0) {
          builder.orWhereIn('users.user_id', reportsToUserIds);
        }
      })
      .distinct();
  }

  return (await query) as TeamsPendingApprovalRecord[];
}
