import type { Knex } from 'knex';

/**
 * Server-owned audit stamp for a `tickets` UPDATE.
 *
 * Spread into the update payload so `updated_at` and `updated_by` change in the
 * same statement. Pass `null` for system/integration writes so a previous
 * human's id is never left in place. Do not use for bookkeeping writes
 * (response_state, sla_*, escalated*, email_metadata, follow-ups inside an
 * already-stamped transaction).
 */
// LEVERAGE: pattern ticket-update-stamp — the small writers now share applyTicketPatch (stamp + status clock + timeline entry); the large save paths (UI save, REST save, TicketModel.updateTicket, create/bundle/import) still stamp by hand and call recordTicketUpdateActivity themselves. Folding those into one writer is the remaining layer.
export function ticketUpdateStamp(knex: Knex | Knex.Transaction, actorUserId: string | null) {
  return { updated_at: knex.fn.now(), updated_by: actorUserId };
}
