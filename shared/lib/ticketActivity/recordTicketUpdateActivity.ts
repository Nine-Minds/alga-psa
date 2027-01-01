/**
 * The one place that decides what a ticket-update timeline entry says.
 *
 * Given the ticket as it was, the patch applied to it, who did it and where it came from, this
 * builds the labelled curated diff, picks the most specific event type and writes one row. It
 * writes nothing when no curated field changed, so a bookkeeping-only patch leaves no entry.
 *
 * Callers keep their own transition events, permission checks and side effects; this only owns
 * the timeline row. Existing `details` (for example the notification-suppression note) pass
 * through unchanged.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

import { buildCuratedTicketDiffWithLabels, hasCuratedChanges } from './curatedTicketDiff';
import {
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  type TicketActivityActorInfo,
  type TicketActivityChanges,
  type TicketActivitySource,
} from './types';
import { writeTicketActivity } from './writeTicketActivity';

/** Who made a ticket change and where it came from. */
export interface TicketActivityContext {
  actor: TicketActivityActorInfo;
  source: TicketActivitySource | string;
  occurredAt?: string | Date;
  details?: Record<string, unknown>;
}

export interface RecordTicketUpdateActivityInput extends TicketActivityContext {
  tenant: string;
  ticketId: string;
  /** The ticket row as it was before the patch. */
  before: Record<string, unknown> | null | undefined;
  /** The columns the write set. Only curated fields that really changed count. */
  patch: Record<string, unknown>;
  /**
   * Whether the old and new statuses are closed, when the caller has already loaded them. Saves
   * the two status lookups the event type would otherwise need (the UI save keeps its query budget).
   */
  statusClosure?: StatusClosure;
  /**
   * Extra changes folded into the same single entry (for example the placement a client change
   * cleared or replaced). Never writes an entry on its own: only merged when a curated field changed.
   */
  extraChanges?: TicketActivityChanges;
}

/** Closed flags of a status change's old and new statuses; null when unknown. */
export interface StatusClosure {
  wasClosed: boolean | null;
  isClosed: boolean | null;
}

async function isClosedStatus(
  trx: Knex | Knex.Transaction,
  tenant: string,
  statusId: unknown,
): Promise<boolean | null> {
  if (typeof statusId !== 'string') return null;
  const row = await tenantDb(trx, tenant).table('statuses').where({ status_id: statusId }).first('is_closed');
  return row ? Boolean(row.is_closed) : null;
}

/** Most specific event type for a set of curated changes. */
export async function pickTicketUpdateEventType(
  trx: Knex | Knex.Transaction,
  tenant: string,
  changes: TicketActivityChanges,
  patch: Record<string, unknown>,
  statusClosure?: StatusClosure,
): Promise<string> {
  const changedKeys = Object.keys(changes);
  const statusChange = changes.status_id;
  if (statusChange) {
    const [wasClosed, isClosed] = statusClosure
      ? [statusClosure.wasClosed, statusClosure.isClosed]
      : await Promise.all([
        isClosedStatus(trx, tenant, statusChange.old),
        isClosedStatus(trx, tenant, statusChange.new),
      ]);
    if (isClosed && !wasClosed) return TICKET_ACTIVITY_EVENT.CLOSED;
    if (wasClosed && isClosed === false) return TICKET_ACTIVITY_EVENT.REOPENED;
  }
  if (changedKeys.length !== 1) return TICKET_ACTIVITY_EVENT.UPDATED;
  switch (changedKeys[0]) {
    case 'status_id':
      return TICKET_ACTIVITY_EVENT.STATUS_CHANGED;
    case 'priority_id':
      return TICKET_ACTIVITY_EVENT.PRIORITY_CHANGED;
    case 'assigned_to':
      return patch.assigned_to == null
        ? TICKET_ACTIVITY_EVENT.UNASSIGNED
        : TICKET_ACTIVITY_EVENT.ASSIGNED;
    case 'board_id':
      return TICKET_ACTIVITY_EVENT.BOARD_MOVED;
    case 'response_state':
      return TICKET_ACTIVITY_EVENT.RESPONSE_STATE_CHANGED;
    case 'master_ticket_id':
      return TICKET_ACTIVITY_EVENT.BUNDLE_MEMBERSHIP_CHANGED;
    default:
      return TICKET_ACTIVITY_EVENT.UPDATED;
  }
}

/**
 * Write the timeline entry for a ticket update. Returns the audit id, or null when no meaningful
 * field changed (nothing is written).
 */
export async function recordTicketUpdateActivity(
  trx: Knex | Knex.Transaction,
  input: RecordTicketUpdateActivityInput,
): Promise<string | null> {
  const curated = await buildCuratedTicketDiffWithLabels(trx, input.tenant, input.before, input.patch);
  if (!hasCuratedChanges(curated)) return null;
  const changes = input.extraChanges ? { ...curated, ...input.extraChanges } : curated;

  const eventType = await pickTicketUpdateEventType(trx, input.tenant, changes, input.patch, input.statusClosure);
  return writeTicketActivity(trx, {
    tenant: input.tenant,
    ticketId: input.ticketId,
    eventType,
    entityType: TICKET_ACTIVITY_ENTITY.TICKET,
    entityId: input.ticketId,
    actor: input.actor,
    source: input.source,
    occurredAt: input.occurredAt,
    changes,
    details: input.details,
  });
}
