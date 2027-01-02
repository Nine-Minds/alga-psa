import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isMspPrincipalUserType, type IUserWithRoles } from '@alga-psa/types';
import { hasPermission } from '@alga-psa/authorization/rbac';
import {
  authorizeTicketRecordAccessConcealed,
  type TicketRecordRow,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import { TicketModel } from '../../models/ticketModel';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_SOURCE,
  type TicketActivityActor,
  type TicketActivitySource,
} from '../../lib/ticketActivity/types';
import { assertActorMayAssign } from '../../lib/humanWork/seatAssigneeAudience';
import { TicketBundleAssignmentLockedError } from '../../lib/tickets/assertImplicitTeamAssignmentUnlocked';

/**
 * Session-aware ticket writes for callers below `@alga-psa/tickets` (assets,
 * user activities), which cannot import it. Publishes nothing: each caller keeps
 * its own events.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AuthorizedTicketRow = TicketRecordRow & { master_ticket_id: string | null };

/**
 * Requires that `user` may update this ticket, and returns its row locked
 * `FOR UPDATE` for the rest of the caller's transaction. A ticket that is
 * missing, hidden from the user or named by a malformed id answers
 * `Ticket not found`.
 *
 * Pass the session's user object as received: API-key-bound rules are read from it.
 */
export async function authorizeTicketUpdate(
  trx: Knex.Transaction,
  input: { tenant: string; user: IUserWithRoles; ticketId: string },
): Promise<AuthorizedTicketRow> {
  const { tenant, user, ticketId } = input;
  // Portal roles can hold ticket:update; these writes are for MSP principals only.
  if (!isMspPrincipalUserType(user.user_type)) {
    throw new Error('Permission denied: Cannot update tickets');
  }
  // The record check below evaluates record policy only, not RBAC.
  if (!await hasPermission(user, 'ticket', 'update', trx)) {
    throw new Error('Permission denied: Cannot update tickets');
  }

  const ticket = UUID_PATTERN.test(ticketId)
    ? await tenantDb(trx, tenant).table('tickets')
        .where({ ticket_id: ticketId })
        .forUpdate()
        .first<AuthorizedTicketRow>()
    : undefined;
  if (!ticket) {
    throw new Error('Ticket not found');
  }

  await authorizeTicketRecordAccessConcealed({
    trx, tenant, user, ticketId, action: 'update', conceal: 'all', ticketRow: ticket,
  });
  return ticket;
}

/**
 * Sets or clears a ticket's primary assignee on behalf of `user`, inside the
 * caller's transaction. `TicketModel.updateTicket` validates the assignee,
 * re-keys additional agents and drops the team on unassignment.
 */
export async function assignTicketToUser(
  trx: Knex.Transaction,
  input: {
    tenant: string;
    user: IUserWithRoles;
    ticketId: string;
    assigneeUserId: string | null;
    /** Where the change came from, for the ticket timeline. Defaults to the UI. */
    source?: TicketActivitySource;
    /** Who the timeline says made the change. Defaults to a user. */
    actorType?: TicketActivityActor;
    /** Extra facts stored on the timeline entry. */
    details?: Record<string, unknown>;
  },
): Promise<{ previousAssigneeId: string | null; assigneeId: string | null }> {
  const {
    tenant, user, ticketId, assigneeUserId, details,
    source = TICKET_ACTIVITY_SOURCE.UI, actorType = TICKET_ACTIVITY_ACTOR.USER,
  } = input;
  const ticket = await authorizeTicketUpdate(trx, { tenant, user, ticketId });

  // A bundled child's assignee is locked while its master is in sync_updates
  // mode. TicketModel.updateTicket only guards team-driven changes.
  if (ticket.master_ticket_id) {
    const settings = await tenantDb(trx, tenant).table('ticket_bundle_settings')
      .where({ master_ticket_id: ticket.master_ticket_id })
      .first();
    if (settings?.mode === 'sync_updates') {
      throw new TicketBundleAssignmentLockedError();
    }
  }

  if (assigneeUserId) {
    await assertActorMayAssign(trx, tenant, user, [assigneeUserId]);
  }

  const previousAssigneeId = ticket.assigned_to ?? null;
  // Every check above still applies to a repeat; only the write is skipped.
  if (previousAssigneeId === assigneeUserId) {
    return { previousAssigneeId, assigneeId: assigneeUserId };
  }

  await TicketModel.updateTicket(ticketId, {
    assigned_to: assigneeUserId,
    updated_by: user.user_id,
  }, tenant, trx, { actor: { actorType, userId: user.user_id }, source, details });

  return { previousAssigneeId, assigneeId: assigneeUserId };
}
