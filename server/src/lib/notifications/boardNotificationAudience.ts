import type { Knex } from 'knex';
import { getUserWithRoles } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth/rbac';
import logger from '@alga-psa/core/logger';
import { authorizeTicketRecordAccess, loadTicketRecordRow } from '@alga-psa/tickets/lib/ticketRecordAuthorization';
import { recipientInScope, resolveTicketNotificationRecipients } from '@alga-psa/shared/lib/notificationAudience';
import type { ResolvedRecipient } from '@alga-psa/shared/lib/tickets/boardNotificationRules';

/**
 * Who may be told about a ticket. Assignment, participation, mentions and board rules only
 * nominate candidates: a notification must not leak a ticket the recipient cannot open. A
 * candidate is kept when they are an active user with RBAC `ticket:read` who also passes the
 * per-record policy (which covers EE board-scoped authorization bundles).
 *
 * Lives in server/ because it depends on @alga-psa/auth and @alga-psa/tickets,
 * which shared/ must not import.
 */
/** The error `authorizeTicketRecordAccess` throws for a denial (or a ticket the user cannot see). */
function isAccessDenied(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.startsWith('Permission denied') || error.message === 'Ticket not found')
  );
}

/**
 * What to do with a co-managed seat technician whose ticket is out of their scope.
 * `refuse` applies the same read check as for everyone else. `external` admits them as an
 * external party (F083); the row creation gate then limits them to requester content, so use it
 * only where the notification declares a `ticketAudience`.
 */
export type OutOfScopeSeats = 'refuse' | 'external';

/**
 * The candidates who may be told about the ticket, deduplicated and in their given order.
 *
 * Users are checked one at a time because `db` may be the inbound outbox transaction.
 */
export async function filterUserIdsWhoCanReadTicket(
  db: Knex | Knex.Transaction,
  tenant: string,
  ticketId: string,
  userIds: readonly string[],
  options: { outOfScopeSeats: OutOfScopeSeats }
): Promise<string[]> {
  const candidates = [...new Set(userIds)];
  if (candidates.length === 0) return [];
  const ticketRow = await loadTicketRecordRow(db, tenant, ticketId);
  if (!ticketRow) return [];

  const externalSeats = new Set<string>();
  if (options.outOfScopeSeats === 'external') {
    const resolved = await resolveTicketNotificationRecipients(
      db,
      tenant,
      { clientId: ticketRow.client_id, boardId: ticketRow.board_id },
      candidates.map((userId) => ({ userId }))
    );
    candidates.forEach((userId, index) => {
      if (!recipientInScope(resolved[index])) externalSeats.add(userId);
    });
  }

  const admitted: string[] = [];
  for (const userId of candidates) {
    try {
      const user = await getUserWithRoles(userId, tenant);
      if (!user || user.is_inactive) continue;
      if (!externalSeats.has(userId)) {
        if (!(await hasPermission(user, 'ticket', 'read', db))) continue;
        await authorizeTicketRecordAccess({ trx: db, tenant, user, ticketId, action: 'read', ticketRow });
      }
      admitted.push(userId);
    } catch (error) {
      // Only an actual access denial drops the recipient. Anything else (notably a
      // database error) must propagate: on the inbound outbox path `db` is the ledger
      // transaction, which a DB error aborts, so swallowing it would only defer the
      // failure to the next statement with a misleading 'transaction is aborted'.
      if (!isAccessDenied(error)) throw error;
    }
  }
  if (admitted.length < candidates.length) {
    logger.info('[TicketNotificationAudience] Dropped recipients who cannot read the ticket', {
      tenantId: tenant,
      ticketId,
      candidateCount: candidates.length,
      admittedCount: admitted.length,
    });
  }
  return admitted;
}

/** Board notification rule recipients who may be told about the ticket. */
export async function filterRecipientsWhoCanReadTicket(
  db: Knex | Knex.Transaction,
  tenant: string,
  ticketId: string,
  recipients: ResolvedRecipient[]
): Promise<ResolvedRecipient[]> {
  const admitted = new Set(await filterUserIdsWhoCanReadTicket(
    db, tenant, ticketId, recipients.map((recipient) => recipient.userId), { outOfScopeSeats: 'refuse' }
  ));
  return recipients.filter((recipient) => admitted.has(recipient.userId));
}
