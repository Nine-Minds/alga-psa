'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildTicketTeamAssignedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { revalidatePath } from 'next/cache';
import { Knex } from 'knex';
import { isMspPrincipalUserType, type IUserWithRoles } from '@alga-psa/types';
import {
  assignTeamToTicketCore,
  removeTeamFromTicketCore,
  type RemoveTeamFromTicketOptions,
} from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import { TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_SOURCE } from '@alga-psa/shared/lib/ticketActivity';
import { ticketActionErrorFrom, type TicketActionError } from './ticketActionErrors';
import { authorizeResolvedTicketAssignment, authorizeTicketRecordMutation } from '../lib/ticketRecordAuthorization';

async function authorizeTeamAssignment(
  user: IUserWithRoles,
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  operation: 'assign' | 'remove'
) {
  if (!isMspPrincipalUserType(user.user_type) || !await hasPermission(user, 'ticket', 'update', trx)) {
    throw new Error(`Permission denied: Cannot ${operation} team on ticket`);
  }
  return authorizeTicketRecordMutation({
    trx, tenant, ticketId, principal: { user }, action: 'update', requireUpdatePermission: true,
    proposed: operation === 'remove' ? { assigned_team_id: null } : undefined,
  });
}

const uiTeamActivity = (userId: string) => ({
  actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId },
  source: TICKET_ACTIVITY_SOURCE.UI,
});

export type TeamAssignmentNotificationOptions = {
  suppressContactNotifications?: boolean;
  suppressInternalNotifications?: boolean;
};

export const assignTeamToTicket = withAuth(async (
  user,
  { tenant },
  ticketId: string,
  teamId: string,
  options: TeamAssignmentNotificationOptions = {}
): Promise<void | TicketActionError> => {
  const suppressContactNotifications = options.suppressContactNotifications === true;
  const suppressInternalNotifications = options.suppressInternalNotifications === true;
  if (suppressInternalNotifications && !suppressContactNotifications) {
    throw new Error('suppressInternalNotifications requires suppressContactNotifications');
  }

  try {
    const { knex: db } = await createTenantKnex();
    const assignedTo = await withTransaction(db, async (trx: Knex.Transaction) => {
      const ticket = await authorizeTeamAssignment(user, trx, tenant, ticketId, 'assign');

      return await assignTeamToTicketCore(trx, tenant, user.user_id, ticketId, teamId, {
        lockedTicket: ticket,
        activity: uiTeamActivity(user.user_id),
        authorizeAssignee: (assignedTo, teamId) => authorizeResolvedTicketAssignment({
          trx, tenant, user, lockedTicket: ticket, assignedTo, teamId,
        }),
      });
    });

    // Emit event after transaction commits so subscribers can see the data
    await publishWorkflowEvent({
      eventType: 'TICKET_ASSIGNED',
      payload: buildTicketTeamAssignedPayload({
        ticketId,
        assignedToUserId: assignedTo,
        assignedByUserId: user.user_id,
        teamId,
        suppressContactNotifications,
        suppressInternalNotifications,
      }),
      ctx: { tenantId: tenant, actor: { actorType: 'USER', actorUserId: user.user_id } },
    });

    // Invalidate ticket list cache so team badge appears on navigation back
    revalidatePath('/msp/tickets');
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const removeTeamFromTicket = withAuth(async (
  user,
  { tenant },
  ticketId: string,
  options: RemoveTeamFromTicketOptions
): Promise<void | TicketActionError> => {
  try {
    const { knex: db } = await createTenantKnex();
    await withTransaction(db, async (trx: Knex.Transaction) => {
      const ticket = await authorizeTeamAssignment(user, trx, tenant, ticketId, 'remove');

      const removalOptions: RemoveTeamFromTicketOptions = {
        mode: options.mode,
        keepUserIds: options.keepUserIds,
      };
      await removeTeamFromTicketCore(trx, tenant, user.user_id, ticketId, removalOptions, {
        lockedTicket: ticket,
        activity: uiTeamActivity(user.user_id),
      });
    });

    // Invalidate ticket list cache so team badge removal is reflected
    revalidatePath('/msp/tickets');
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});
