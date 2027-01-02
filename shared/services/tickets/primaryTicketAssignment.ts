import type { Knex } from 'knex';
import { registerAfterCommit, tenantDb } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import type { IUserWithRoles } from '@alga-psa/types';
import { assertHumanWorkAssignee } from '../../lib/humanWork/assertHumanWorkAssignee';
import { assignTicketToUser } from './ticketAssigneeCore';
import { buildTicketAssignedPayload, buildTicketUpdatedPayload } from '../../lib/tickets/ticketWorkflowEventPayloads';

/**
 * `assignTicketToUser` (which records the timeline entry) for callers that also publish the change:
 * one post-commit event, and none when the assignee is unchanged.
 */
export async function setPrimaryTicketAssignee(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  ticketId: string,
  assigneeId: string | null
) {
  const actorUserId = user.user_id;
  // Authorizes the ticket first, so nothing below answers for a ticket the user may not update.
  const { previousAssigneeId } = await assignTicketToUser(trx, { tenant, user, ticketId, assigneeUserId: assigneeId });
  if (assigneeId !== null) {
    // Hold the assignee's state until commit, and refuse an ineligible one even when it is unchanged.
    await tenantDb(trx, tenant).table('users').where({ user_id: assigneeId }).forShare().first('user_id');
    await assertHumanWorkAssignee(trx, tenant, [assigneeId], { kind: 'ticket', ticketId });
  }
  if (previousAssigneeId === assigneeId) return;

  const ticket = { ticket_id: ticketId, assigned_to: previousAssigneeId };
  const occurredAt = new Date().toISOString();
  const changes = { assigned_to: { old: ticket.assigned_to, new: assigneeId } };
  const ctx = { tenantId: tenant, occurredAt, actor: { actorType: 'USER' as const, actorUserId } };
  registerAfterCommit(trx, async () => {
    if (assigneeId) {
      await publishWorkflowEvent({
        eventType: 'TICKET_ASSIGNED',
        payload: buildTicketAssignedPayload({
          ticketId, userId: assigneeId, assignedByUserId: actorUserId,
          previousAssigneeId: ticket.assigned_to ?? undefined,
          previousAssigneeType: ticket.assigned_to ? 'user' : undefined,
          newAssigneeId: assigneeId, newAssigneeType: 'user', assignedAt: occurredAt, changes,
        }),
        ctx,
      });
    } else {
      await publishWorkflowEvent({
        eventType: 'TICKET_UPDATED',
        payload: buildTicketUpdatedPayload({ ticketId, userId: actorUserId, changes }),
        ctx,
      });
    }
  }, `Ticket assignment changed for ${ticketId}`);
}
