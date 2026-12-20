/**
 * Small-writer ticket update: lock and read the ticket, compare the patch with it, and only if it
 * really changes something update the ticket with the audit stamp and the status clock, then
 * record the one timeline entry.
 *
 * The rule this keeps: every write that moves `tickets.updated_at` leaves exactly one readable
 * entry whose `occurred_at` is that stamp, and a write that changes nothing leaves neither.
 *  - Nothing changes (every patched column already holds that value): nothing is written, not even
 *    the stamp; `unchanged` is true, `after` is `before` and `auditId` is null.
 *  - Columns change but none is on the curated timeline list (bookkeeping only): the columns are
 *    written WITHOUT the stamp, so Last Updated does not move silently. A warning is logged: a real
 *    edit that lands here should have its column curated.
 *  - Otherwise the stamp and the entry are written together.
 *
 * The large save paths (UI save, REST save) keep their own writers and call
 * `recordTicketUpdateActivity` directly.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

import { ticketStatusClockPatch } from '../ticketStatusClock';
import { ticketUpdateStamp } from '../tickets/ticketUpdateStamp';
import { buildCuratedTicketDiff, changedPatchColumns, hasCuratedChanges } from './curatedTicketDiff';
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
  /**
   * Runs after the ticket write, in the same transaction, for a side effect that settles more
   * columns of the same ticket (the seat release clears the assignee and team when a client move
   * strands a seat technician). It returns the columns it changed; they join the patch for the
   * entry, so the move and what it cleared read as one entry at the one stamp. It must not stamp.
   * Not called for a no-op or a bookkeeping-only write.
   */
  settle?: (trx: Knex.Transaction, after: Record<string, any>) => Promise<Record<string, unknown> | void>;
}

export interface ApplyTicketPatchResult {
  /** The ticket row before the patch. */
  before: Record<string, any>;
  /** The ticket row after the patch. */
  after: Record<string, any>;
  /** The audit id, or null when nothing curated changed. */
  auditId: string | null;
  /** True when the patch changed no column: nothing was written and `after` is `before`. */
  unchanged: boolean;
}

/** Returns null when the ticket does not exist. */
export async function applyTicketPatch(
  trx: Knex.Transaction,
  input: ApplyTicketPatchInput,
): Promise<ApplyTicketPatchResult | null> {
  const db = tenantDb(trx, input.tenant);
  const before = await db.table('tickets').where({ ticket_id: input.ticketId }).forUpdate().first();
  if (!before) return null;

  const changedColumns = changedPatchColumns(before, input.patch);
  if (changedColumns.length === 0) {
    return { before, after: before, auditId: null, unchanged: true };
  }

  const curated = hasCuratedChanges(buildCuratedTicketDiff(before, input.patch));
  if (!curated) {
    // Bookkeeping only: write the columns, leave Last Updated alone (no entry would explain it).
    console.warn('[ticketActivity] applyTicketPatch changed only non-curated columns; written without a stamp', {
      tenant: input.tenant,
      ticketId: input.ticketId,
      columns: changedColumns,
    });
    const [after] = await db
      .table('tickets')
      .where({ ticket_id: input.ticketId })
      .update({ ...input.patch, ...ticketStatusClockPatch(trx, input.patch.status_id as string | null | undefined) })
      .returning('*');
    return { before, after, auditId: null, unchanged: false };
  }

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

  const settled = input.settle ? await input.settle(trx, after) : undefined;
  const settledColumns = settled && typeof settled === 'object' ? settled : {};
  const finalAfter = Object.keys(settledColumns).length ? { ...after, ...settledColumns } : after;

  const auditId = await recordTicketUpdateActivity(trx, {
    tenant: input.tenant,
    ticketId: input.ticketId,
    before,
    patch: { ...input.patch, ...settledColumns },
    actor: input.actor,
    source: input.source,
    // Default to the stamp's own time so `updated_at` and the entry agree.
    occurredAt: input.occurredAt ?? (after?.updated_at as string | Date | undefined),
    details: input.details,
  });
  return { before, after: finalAfter, auditId, unchanged: false };
}
