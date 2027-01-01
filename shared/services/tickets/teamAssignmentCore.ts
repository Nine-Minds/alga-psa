import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { recordTicketAssigneeChange } from '@alga-psa/db';
import { assertHumanWorkAssignee } from '../../lib/humanWork/assertHumanWorkAssignee';
import { assertActorMayAssign } from '../../lib/humanWork/seatAssigneeAudience';
import { recordTicketUpdateActivity, type TicketActivityContext } from '../../lib/ticketActivity/recordTicketUpdateActivity';

export type RemoveTeamFromTicketMode = 'remove_all' | 'keep_all' | 'selective';

export interface RemoveTeamFromTicketOptions {
  mode: RemoveTeamFromTicketMode;
  keepUserIds?: string[];
  /**
   * Set false when the caller already stamped `updated_at`/`updated_by` for the same write and
   * records the one entry itself: only `assigned_team_id` is cleared, no second stamp, no entry.
   * Defaults to true.
   */
  stamp?: boolean;
}

export type TeamAssignmentErrorKind = 'ticket_not_found' | 'team_not_found' | 'team_lead_missing';

// The messages are load-bearing: `ticketActionErrorFrom` maps them by prefix for
// the server-action path. `kind` is what the REST layer should switch on.
const TEAM_ASSIGNMENT_MESSAGES: Record<TeamAssignmentErrorKind, string> = {
  ticket_not_found: 'Ticket not found',
  team_not_found: 'Team not found',
  team_lead_missing: 'Team lead not found',
};

export class TeamAssignmentError extends Error {
  constructor(readonly kind: TeamAssignmentErrorKind) {
    super(TEAM_ASSIGNMENT_MESSAGES[kind]);
    this.name = 'TeamAssignmentError';
  }
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

/**
 * Assigns a team to a ticket: sets assigned_team_id, resolves the primary
 * assignee (existing one, else the team lead), and records the team's active
 * members as `team_member` additional agents. Returns the resolved primary
 * assignee so the caller can publish TICKET_ASSIGNED after the commit.
 *
 * `actorUserId` is null for system-initiated work (e.g. recurring-ticket
 * generation); `tickets.updated_by` is nullable, so no stand-in user is recorded.
 *
 * `activity` says who is asking and from where. Pass it when this call is the whole change
 * (the team assign actions); the ticket save paths and create-time routing omit it because the
 * save records one entry for the final patch, and a new ticket's creation entry covers it.
 */
export async function assignTeamToTicketCore(
  trx: Knex.Transaction,
  tenant: string,
  actorUserId: string | null,
  ticketId: string,
  teamId: string,
  activity?: TicketActivityContext
): Promise<string> {
  const ticket = await tenantScopedTable(trx, 'tickets', tenant)
    .where({ ticket_id: ticketId })
    .first();

  if (!ticket) {
    throw new TeamAssignmentError('ticket_not_found');
  }

  const team = await tenantScopedTable(trx, 'teams', tenant)
    .where({ team_id: teamId })
    .first();

  if (!team) {
    throw new TeamAssignmentError('team_not_found');
  }

  if (!team.manager_id) {
    throw new TeamAssignmentError('team_lead_missing');
  }

  const teamMembers = await tenantDb(trx, tenant)
    .tenantJoin(
      tenantScopedTable(trx, 'team_members', tenant),
      'users',
      'team_members.user_id',
      'users.user_id'
    )
    .where({ 'team_members.team_id': teamId })
    .andWhere('users.is_inactive', false)
    .select('team_members.user_id') as Array<{ user_id: string }>;

  // assigned_to is guaranteed non-null: either the ticket already has one,
  // or we fall back to team.manager_id (validated above).
  const resolvedAssignedTo: string = (ticket.assigned_to as string | null) || team.manager_id;

  const memberIds = teamMembers
    .map((member: { user_id: string }) => member.user_id)
    .filter((userId: string) => userId && userId !== resolvedAssignedTo);

  const existingResources = memberIds.length > 0
    ? await tenantScopedTable(trx, 'ticket_resources', tenant)
      .where({ ticket_id: ticketId })
      .whereIn('additional_user_id', memberIds)
      .select('additional_user_id')
    : [];
  const existingIds = new Set(existingResources.map((row: { additional_user_id: string }) => row.additional_user_id));
  const toInsert = memberIds.filter((userId) => !existingIds.has(userId));

  await assertActorMayAssign(trx, tenant, actorUserId, [...(ticket.assigned_to ? [] : [resolvedAssignedTo]), ...toInsert]);

  // Human-work guard: validate only what this write sets (a newly defaulted lead; an existing
  // assignee is left alone) and the members about to become resources, before any write.
  await assertHumanWorkAssignee(trx, tenant, [...(ticket.assigned_to ? [] : [resolvedAssignedTo]), ...toInsert], {
    kind: 'ticket',
    ticketId,
  });

  const stampedAt = new Date();
  await tenantScopedTable(trx, 'tickets', tenant)
    .where({ ticket_id: ticketId })
    .update({
      assigned_team_id: teamId,
      assigned_to: resolvedAssignedTo,
      updated_by: actorUserId,
      updated_at: stampedAt
    });
  if (activity) {
    await recordTicketUpdateActivity(trx, {
      tenant,
      ticketId,
      before: ticket,
      patch: { assigned_team_id: teamId, assigned_to: resolvedAssignedTo },
      occurredAt: stampedAt,
      ...activity,
    });
  }

  if (!ticket.assigned_to) {
    // LEVERAGE: pattern ticket-assignee-write — every tickets.assigned_to change advances the seat work revision in its transaction
    await recordTicketAssigneeChange(trx, tenant, ticketId);
  }

  if (toInsert.length > 0) {
    await tenantScopedTable(trx, 'ticket_resources', tenant).insert(
      toInsert.map((userId) => ({
        ticket_id: ticketId,
        assigned_to: resolvedAssignedTo,
        additional_user_id: userId,
        role: 'team_member',
        tenant,
        assigned_at: new Date()
      }))
    );
  }

  return resolvedAssignedTo;
}

/**
 * Clears a ticket's team assignment, optionally pruning the `team_member`
 * additional agents the team assignment created.
 */
export async function removeTeamFromTicketCore(
  trx: Knex.Transaction,
  tenant: string,
  actorUserId: string | null,
  ticketId: string,
  options: RemoveTeamFromTicketOptions,
  activity?: TicketActivityContext
): Promise<void> {
  const ticket = await tenantScopedTable(trx, 'tickets', tenant)
    .where({ ticket_id: ticketId })
    .first();

  if (!ticket) {
    throw new TeamAssignmentError('ticket_not_found');
  }

  const mode = options.mode;
  if (mode === 'remove_all') {
    await tenantScopedTable(trx, 'ticket_resources', tenant)
      .where({ ticket_id: ticketId, role: 'team_member' })
      .delete();
  }

  if (mode === 'selective') {
    const keepIds = new Set(options.keepUserIds ?? []);
    await tenantScopedTable(trx, 'ticket_resources', tenant)
      .where({ ticket_id: ticketId, role: 'team_member' })
      .whereNotIn('additional_user_id', Array.from(keepIds))
      .delete();
  }

  if (options.stamp === false) {
    await tenantScopedTable(trx, 'tickets', tenant)
      .where({ ticket_id: ticketId })
      .update({ assigned_team_id: null });
    return;
  }

  const stampedAt = new Date();
  await tenantScopedTable(trx, 'tickets', tenant)
    .where({ ticket_id: ticketId })
    .update({
      assigned_team_id: null,
      updated_by: actorUserId,
      updated_at: stampedAt
    });
  if (activity) {
    await recordTicketUpdateActivity(trx, {
      tenant,
      ticketId,
      before: ticket,
      patch: { assigned_team_id: null },
      occurredAt: stampedAt,
      ...activity,
    });
  }
}

/** Apply a ticket column patch using the screen's non-destructive team semantics. */
export async function applyTicketTeamColumnChange(
  trx: Knex.Transaction,
  tenant: string,
  actorUserId: string | null,
  ticketId: string,
  change: { currentTeamId: string | null; nextTeamId: string | null },
  activity?: TicketActivityContext,
): Promise<void> {
  if (change.nextTeamId) {
    await assignTeamToTicketCore(trx, tenant, actorUserId, ticketId, change.nextTeamId, activity);
  } else if (change.currentTeamId) {
    await removeTeamFromTicketCore(trx, tenant, actorUserId, ticketId, { mode: 'keep_all' }, activity);
  }
}

/**
 * After a principal write, discard additional agents and drop the team on a
 * person-to-unassigned transition. Explicit team writes resolve through the
 * assignment core instead; unrelated edits leave legacy team-only rows alone.
 * Callers detach resource foreign keys before changing the principal.
 */
export async function dropTicketTeamOnUnassignment(
  trx: Knex.Transaction,
  tenant: string,
  actorUserId: string | null,
  ticketId: string,
  previousAssignedTo: string | null | undefined,
  assignedTo: string | null | undefined,
  teamWasSupplied = false,
  activity?: TicketActivityContext,
  /** False when the caller owns the stamp and the entry (see `RemoveTeamFromTicketOptions.stamp`). */
  stamp = true,
): Promise<boolean> {
  if (!previousAssignedTo || assignedTo !== null || teamWasSupplied) return false;
  await tenantScopedTable(trx, 'ticket_resources', tenant).where({ ticket_id: ticketId }).delete();
  const ticket = await tenantScopedTable(trx, 'tickets', tenant).where({ ticket_id: ticketId }).first();
  if (!ticket?.assigned_team_id) return false;
  await removeTeamFromTicketCore(trx, tenant, actorUserId, ticketId, { mode: 'remove_all', stamp }, activity);
  return true;
}
