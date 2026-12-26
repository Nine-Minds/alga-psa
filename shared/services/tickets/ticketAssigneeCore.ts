import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/authorization/rbac';
import {
  authorizeTicketRecordAccessConcealed,
  TicketRecordNotFoundError,
  type TicketRecordRow,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import { isMspPrincipalUserType, type IUserWithRoles } from '@alga-psa/types';
import { assertActorMayAssign } from '../../lib/humanWork/seatAssigneeAudience';
import { TicketBundleAssignmentLockedError } from '../../lib/tickets/assertImplicitTeamAssignmentUnlocked';
import { TicketModel } from '../../models/ticketModel';

export type AuthorizedTicketRow = TicketRecordRow & { master_ticket_id?: string | null };

/**
 * The check every staff-side ticket edit makes before it reads or writes anything else: an MSP
 * principal (client portal roles hold a `ticket:update` of their own), the coarse permission, and
 * the record-level update decision on this ticket. A ticket the caller may not update is reported
 * as not found, like one that does not exist.
 *
 * Returns the ticket row, locked for the rest of the transaction, so the decision still holds when
 * the caller writes.
 */
export async function authorizeTicketUpdate(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  ticketId: string,
): Promise<AuthorizedTicketRow> {
  if (
    !isMspPrincipalUserType(user.user_type)
    || !(await hasPermission({ ...user, tenant }, 'ticket', 'update', trx))
  ) {
    throw new Error('Permission denied: Cannot update ticket');
  }

  const ticket = await tenantDb(trx, tenant).table('tickets')
    .where({ ticket_id: ticketId })
    .forUpdate()
    .first() as AuthorizedTicketRow | undefined;
  if (!ticket) throw new TicketRecordNotFoundError();

  await authorizeTicketRecordAccessConcealed({
    trx, tenant, user, ticketId, action: 'update', ticketRow: ticket, conceal: 'all',
  });
  return ticket;
}

/**
 * Sets (or, with `null`, clears) a ticket's primary assignee on behalf of a user. The assignee is
 * validated, and additional agents, the team and the seat work state follow, in
 * `TicketModel.updateTicket`.
 *
 * It does not publish `TICKET_ASSIGNED`, write the activity timeline or copy the change to bundled
 * children.
 */
export async function assignTicketToUser(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  ticketId: string,
  assigneeId: string | null,
): Promise<void> {
  const ticket = await authorizeTicketUpdate(trx, tenant, user, ticketId);
  if ((ticket.assigned_to ?? null) === assigneeId) return;

  if (ticket.master_ticket_id) {
    const masterSettings = await tenantDb(trx, tenant).table('ticket_bundle_settings')
      .where({ master_ticket_id: ticket.master_ticket_id })
      .first();
    // `shared` may not import `@alga-psa/tickets` (a dependency cycle), so the mode half of
    // `isChildWorkflowLocked` is repeated here. ticketService.bundleParity.contract.test.ts
    // keeps this literal in step with that module.
    if (masterSettings?.mode === 'sync_updates') throw new TicketBundleAssignmentLockedError();
  }

  await assertActorMayAssign(trx, tenant, user, [assigneeId]);

  await TicketModel.updateTicket(
    ticketId, { assigned_to: assigneeId }, tenant, trx, {}, undefined, undefined, user.user_id,
  );
}
