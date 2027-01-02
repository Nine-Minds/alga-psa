import { isMspPrincipalUserType } from '@alga-psa/types';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import { hasPermission } from './rbac';
import { authorizeTicketRecordAccessConcealed, type TicketRecordRow } from './ticketRecordAuthorization';

/**
 * Server-side guard for correcting a ticket's recorded SLA outcome
 * (ee/docs/plans/2026-11-17-sla-correction-accountability, F001).
 *
 * A correction rewrites what the ticket's SLA record says happened, so it needs
 * more than being able to work the ticket. All of these must hold:
 *
 * 1. The actor is an internal (MSP) principal. Client-portal users never qualify.
 * 2. The actor holds the dedicated `ticket:correct_sla` permission.
 * 3. The actor holds `ticket:update` (a correction is a ticket mutation).
 * 4. The record-level policy allows the actor to update THIS ticket. Coarse RBAC
 *    alone does not apply bundle/relationship narrowing, so a privileged user
 *    whose scope excludes the ticket is refused here.
 *
 * Tenant scope comes from the explicit `tenant`; every read uses the caller's
 * connection, so pass the transaction that will also carry the ticket update and
 * the correction record.
 */

export const SLA_CORRECTION_PERMISSION = { resource: 'ticket', action: 'correct_sla' } as const;

export const SLA_CORRECTION_DENIED_MESSAGE = 'Permission denied: Cannot correct ticket SLA';

export interface AuthorizeTicketSlaCorrectionInput {
  trx: Knex | Knex.Transaction;
  tenant: string;
  user: IUserWithRoles;
  ticketId: string;
  /** Already-loaded ticket row (must include the authorization columns); skips the reload. */
  ticketRow?: TicketRecordRow;
}

/**
 * Throws `Permission denied: Cannot correct ticket SLA` when the actor lacks the
 * permission pair, and `Ticket not found` when the ticket is missing or outside
 * the actor's record scope (the two are deliberately indistinguishable so a
 * ticket id cannot be probed). Returns the resolved ticket row on success.
 */
export async function authorizeTicketSlaCorrection(
  input: AuthorizeTicketSlaCorrectionInput,
): Promise<TicketRecordRow> {
  const { trx, tenant, user, ticketId } = input;
  if (!tenant) throw new Error('authorizeTicketSlaCorrection requires tenant');
  if (!ticketId) throw new Error('authorizeTicketSlaCorrection requires ticketId');
  if (!user?.user_id) throw new Error('authorizeTicketSlaCorrection requires user');

  if (!isMspPrincipalUserType(user.user_type)) {
    throw new Error(SLA_CORRECTION_DENIED_MESSAGE);
  }

  const principal = { ...user, tenant };
  const { resource, action } = SLA_CORRECTION_PERMISSION;
  if (!(await hasPermission(principal, resource, action, trx))) {
    throw new Error(SLA_CORRECTION_DENIED_MESSAGE);
  }
  if (!(await hasPermission(principal, 'ticket', 'update', trx))) {
    throw new Error(SLA_CORRECTION_DENIED_MESSAGE);
  }

  return authorizeTicketRecordAccessConcealed({
    trx,
    tenant,
    user,
    ticketId,
    action: 'update',
    conceal: 'all',
    ...(input.ticketRow ? { ticketRow: input.ticketRow } : {}),
  });
}

/** Non-throwing form for UI affordances ("may this user correct this ticket's SLA?"). */
export async function canCorrectTicketSla(input: AuthorizeTicketSlaCorrectionInput): Promise<boolean> {
  try {
    await authorizeTicketSlaCorrection(input);
    return true;
  } catch (error) {
    if (
      error instanceof Error
      && (error.message === SLA_CORRECTION_DENIED_MESSAGE || error.message === 'Ticket not found')
    ) {
      return false;
    }
    throw error;
  }
}
