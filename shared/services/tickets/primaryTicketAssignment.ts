import type { Knex } from 'knex';
import { registerAfterCommit, tenantDb } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { TicketModel } from '../../models/ticketModel';
import { assertActorMayAssign } from '../../lib/humanWork/seatAssigneeAudience';
import { buildTicketAssignedPayload, buildTicketUpdatedPayload } from '../../lib/tickets/ticketWorkflowEventPayloads';
import { buildCuratedTicketDiffWithLabels } from '../../lib/ticketActivity/curatedTicketDiff';
import { writeTicketActivity } from '../../lib/ticketActivity/writeTicketActivity';
import {
  TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_ENTITY, TICKET_ACTIVITY_EVENT, TICKET_ACTIVITY_SOURCE,
} from '../../lib/ticketActivity/types';

/** The caller must authorize the locked ticket in this transaction. */
export async function setPrimaryTicketAssignee(
  trx: Knex.Transaction,
  tenant: string,
  actorUserId: string,
  ticketId: string,
  assigneeId: string | null
) {
  const db = tenantDb(trx, tenant);
  const ticket = await db.table('tickets').where({ ticket_id: ticketId }).forUpdate()
    .first('ticket_id', 'assigned_to');
  if (!ticket) throw new Error('Ticket not found');
  if (assigneeId !== null) {
    const assignee = await db.table('users')
      .where({ user_id: assigneeId, user_type: 'internal', is_inactive: false }).forShare().first('user_id');
    if (!assignee) throw new Error('Permission denied: Cannot assign ticket to this user');
    await assertActorMayAssign(trx, tenant, actorUserId, [assigneeId]);
  }
  if (ticket.assigned_to === assigneeId) return;

  const updated = await TicketModel.updateTicket(ticketId, { assigned_to: assigneeId, updated_by: actorUserId }, tenant, trx);
  const occurredAt = new Date().toISOString();
  const changes = { assigned_to: { old: ticket.assigned_to, new: updated.assigned_to } };
  await writeTicketActivity(trx, {
    tenant, ticketId, occurredAt,
    // The ticket timeline reads the resolved names; without them an assignment renders as cleared.
    changes: await buildCuratedTicketDiffWithLabels(trx, tenant, ticket, { assigned_to: updated.assigned_to }),
    eventType: updated.assigned_to ? TICKET_ACTIVITY_EVENT.ASSIGNED : TICKET_ACTIVITY_EVENT.UNASSIGNED,
    entityType: TICKET_ACTIVITY_ENTITY.TICKET,
    entityId: ticketId,
    actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: actorUserId },
    source: TICKET_ACTIVITY_SOURCE.UI,
  });

  const ctx = { tenantId: tenant, occurredAt, actor: { actorType: 'USER' as const, actorUserId } };
  registerAfterCommit(trx, async () => {
    if (updated.assigned_to) {
      await publishWorkflowEvent({
        eventType: 'TICKET_ASSIGNED',
        payload: buildTicketAssignedPayload({
          ticketId, userId: updated.assigned_to, assignedByUserId: actorUserId,
          previousAssigneeId: ticket.assigned_to ?? undefined,
          previousAssigneeType: ticket.assigned_to ? 'user' : undefined,
          newAssigneeId: updated.assigned_to, newAssigneeType: 'user', assignedAt: occurredAt, changes,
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
