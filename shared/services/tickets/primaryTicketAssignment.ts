import type { Knex } from 'knex';
import { registerAfterCommit, tenantDb } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import type { IUserWithRoles } from '@alga-psa/types';
import { assertHumanWorkAssignee } from '../../lib/humanWork/assertHumanWorkAssignee';
import { assignTicketToUser } from './ticketAssigneeCore';
import { buildTicketAssignedPayload, buildTicketUpdatedPayload } from '../../lib/tickets/ticketWorkflowEventPayloads';
import { buildCuratedTicketDiffWithLabels } from '../../lib/ticketActivity/curatedTicketDiff';
import { writeTicketActivity } from '../../lib/ticketActivity/writeTicketActivity';
import {
  TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_ENTITY, TICKET_ACTIVITY_EVENT, TICKET_ACTIVITY_SOURCE,
} from '../../lib/ticketActivity/types';

/**
 * `assignTicketToUser` for callers that also record the change: one activity row and one post-commit
 * event, and neither when the assignee is unchanged.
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
  await writeTicketActivity(trx, {
    tenant, ticketId, occurredAt,
    // The ticket timeline reads the resolved names; without them an assignment renders as cleared.
    changes: await buildCuratedTicketDiffWithLabels(trx, tenant, ticket, { assigned_to: assigneeId }),
    eventType: assigneeId ? TICKET_ACTIVITY_EVENT.ASSIGNED : TICKET_ACTIVITY_EVENT.UNASSIGNED,
    entityType: TICKET_ACTIVITY_ENTITY.TICKET,
    entityId: ticketId,
    actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: actorUserId },
    source: TICKET_ACTIVITY_SOURCE.UI,
  });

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
