/**
 * Small-writer ticket update: lock and read the ticket, update it with the audit stamp and the
 * status clock, then record the timeline entry. If the write stamps `updated_at`, the timeline
 * says who changed what; a patch with no curated change writes the stamp but no entry, so use
 * this only for writes that are real edits (bookkeeping must not go through it).
 *
 * The large save paths (UI save, REST save) keep their own writers and call
 * `recordTicketUpdateActivity` directly.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

import { ticketStatusClockPatch } from '../ticketStatusClock';
import { ticketUpdateStamp } from '../tickets/ticketUpdateStamp';
import { recordTicketUpdateActivity, type TicketActivityContext } from './recordTicketUpdateActivity';
import type { TicketActivityActorInfo, TicketActivitySource } from './types';

export interface ApplyTicketPatchInput {
  tenant: string;
  ticketId: string;
  /** Ticket columns to set. Do not include `updated_at` / `updated_by`; the stamp is added here. */
  patch: Record<string, unknown>;
  actor: TicketActivityActorInfo;
  source: TicketActivitySource | string;
  /** The user id written to `updated_by`. Defaults to the actor's user id; pass null for system writes. */
  stampUserId?: string | null;
  occurredAt?: string | Date;
  details?: TicketActivityContext['details'];
}

export interface ApplyTicketPatchResult {
  /** The ticket row before the patch. */
  before: Record<string, any>;
  /** The ticket row after the patch. */
  after: Record<string, any>;
  /** The audit id, or null when the patch changed no curated field. */
  auditId: string | null;
}

/** Returns null when the ticket does not exist. */
export async function applyTicketPatch(
  trx: Knex.Transaction,
  input: ApplyTicketPatchInput,
): Promise<ApplyTicketPatchResult | null> {
  const db = tenantDb(trx, input.tenant);
  const before = await db.table('tickets').where({ ticket_id: input.ticketId }).forUpdate().first();
  if (!before) return null;

  const stampUserId = input.stampUserId !== undefined ? input.stampUserId : input.actor.userId ?? null;
  const [after] = await db
    .table('tickets')
    .where({ ticket_id: input.ticketId })
    .update({
      ...input.patch,
      ...ticketStatusClockPatch(trx, input.patch.status_id as string | null | undefined),
      ...ticketUpdateStamp(trx, stampUserId),
    })
    .returning('*');

  const auditId = await recordTicketUpdateActivity(trx, {
    tenant: input.tenant,
    ticketId: input.ticketId,
    before,
    patch: input.patch,
    actor: input.actor,
    source: input.source,
    // Default to the stamp's own time so `updated_at` and the entry agree.
    occurredAt: input.occurredAt ?? (after?.updated_at as string | Date | undefined),
    details: input.details,
  });
  return { before, after, auditId };
}
