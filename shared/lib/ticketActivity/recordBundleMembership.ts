/**
 * The timeline entry for a ticket joining, leaving or changing master in a bundle.
 *
 * `tickets.master_ticket_id` is a curated field, so this goes through the same recorder as every
 * other ticket write: one entry per ticket, whose `changes.master_ticket_id` carries the old and new
 * master as ticket numbers (never IDs) and whose `occurred_at` is the stamp the caller wrote to
 * `tickets.updated_at`. Callers pass the exact stamp value they wrote.
 */

import type { Knex } from 'knex';

import { recordTicketUpdateActivity } from './recordTicketUpdateActivity';
import type { TicketActivityActorInfo, TicketActivitySource } from './types';

export interface BundleMembershipMove {
  ticketId: string;
  /** The ticket's master before the write (null: it was not a bundle child). */
  fromMasterId: string | null;
  /** The ticket's master after the write (null: it is no longer a bundle child). */
  toMasterId: string | null;
}

export async function recordBundleMembershipChanges(
  trx: Knex | Knex.Transaction,
  input: {
    tenant: string;
    moves: BundleMembershipMove[];
    actor: TicketActivityActorInfo;
    source: TicketActivitySource | string;
    /** The exact value written to `tickets.updated_at`. */
    occurredAt: string | Date;
    /**
     * `promoted` marks the child that became the bundle master (its master is now null), so the
     * timeline does not say it left the bundle.
     */
    role?: 'promoted';
  },
): Promise<string[]> {
  const audits: string[] = [];
  for (const move of input.moves) {
    if (move.fromMasterId === move.toMasterId) continue;
    const auditId = await recordTicketUpdateActivity(trx, {
      tenant: input.tenant,
      ticketId: move.ticketId,
      before: { master_ticket_id: move.fromMasterId },
      patch: { master_ticket_id: move.toMasterId },
      actor: input.actor,
      source: input.source,
      occurredAt: input.occurredAt,
      details: input.role ? { bundle_role: input.role } : undefined,
    });
    if (auditId) audits.push(auditId);
  }
  return audits;
}
