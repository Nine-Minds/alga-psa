/**
 * Puts the owner of a new time entry on the ticket: primary assignee when it has none,
 * otherwise additional agent. Silent (no TICKET_ASSIGNED).
 *
 * Staffing needs `ticket:update` on the locked row. A refusal leaves the ticket alone; a fault
 * propagates.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { HumanWorkAssigneeInvalidError } from '../../lib/humanWork/HumanWorkOwnerRequiredError';
import { TicketBundleAssignmentLockedError } from '../../lib/tickets/assertImplicitTeamAssignmentUnlocked';
import type { TicketActivityActor, TicketActivitySource } from '../../lib/ticketActivity/types';
import { assignTicketToUser, authorizeTicketUpdate } from './ticketAssigneeCore';

// `ticketAssigneeCore` reports a missing permission and a hidden or missing ticket as plain
// Errors, so those two are known only by their exact message.
const REFUSAL_MESSAGES = new Set(['Permission denied: Cannot update tickets', 'Ticket not found']);

/** A decision not to staff, raised by `ticketAssigneeCore` before its first write. */
function isStaffingRefusal(error: unknown): boolean {
  return error instanceof TicketBundleAssignmentLockedError
    || error instanceof HumanWorkAssigneeInvalidError
    || (error instanceof Error && REFUSAL_MESSAGES.has(error.message));
}

export async function staffTicketOnTimeEntry(
  trx: Knex.Transaction,
  input: {
    tenant: string;
    actor: IUserWithRoles;
    ticketId: string;
    entryUserId: string;
    /** The ticket as read before this transaction locked anything, when the caller already holds it. */
    admissionRow?: { assigned_to?: string | null };
    /** How the timeline describes the assignment. Defaults to a user, in the UI. */
    actorType?: TicketActivityActor;
    source?: TicketActivitySource;
  },
): Promise<void> {
  const { tenant, actor, ticketId, entryUserId, actorType, source } = input;
  const db = tenantDb(trx, tenant);
  const isAlreadyOnTicketResources = () => db.table('ticket_resources')
    .where({ ticket_id: ticketId })
    .where((query) => {
      query.where('assigned_to', entryUserId).orWhere('additional_user_id', entryUserId);
    })
    .first('ticket_id');

  // Already on the ticket: the common case, answered without taking a lock.
  if (await isAlreadyOnTicketResources()) return;
  const admission = input.admissionRow
    ?? await db.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
  if (!admission || admission.assigned_to === entryUserId) return;

  // The permission check resolves roles in the user's tenant, and not every caller's actor names it.
  // Spread, so API-key rules are still read from the same object.
  const user = { ...actor, tenant };

  try {
    const ticket = await authorizeTicketUpdate(trx, { tenant, user, ticketId });
    // Asked again under the lock: a concurrent writer may have added the owner meanwhile.
    if (ticket.assigned_to === entryUserId || await isAlreadyOnTicketResources()) return;

    if (!ticket.assigned_to) {
      await assignTicketToUser(trx, {
        tenant, user, ticketId, assigneeUserId: entryUserId, actorType, source,
        // Auto-close reads this trigger to tell an automatic assignment from ticket activity.
        details: { trigger: 'time_entry_auto_assign' },
      });
      return;
    }

    await db.table('ticket_resources').insert({
      tenant,
      ticket_id: ticketId,
      assigned_to: ticket.assigned_to,
      additional_user_id: entryUserId,
      assigned_at: new Date(),
    });
  } catch (error) {
    if (!isStaffingRefusal(error)) throw error;
  }
}
