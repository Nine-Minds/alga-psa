/**
 * The fall-back's trace (R6/D7), in one place.
 *
 * On a fall-back create nothing is refused: a configured priority that does not fit the board is
 * swapped for the board's default and a category that is not the board's is dropped. An admin
 * cannot see that from the ticket unless it is written down, so one localized activity entry
 * (`TICKET_BOARD_FIELD_ADJUSTED`) names each configured value that was not kept and the value the
 * ticket was saved with.
 *
 * This module decides what counts as an adjustment and writes the entry. The create funnel
 * (`TicketModel.createTicket`) and the writers that insert their ticket row themselves (the RMM
 * alert creator, the Huntress incident creator) all call it, so there is no second opinion about
 * what an adjustment is.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '../ticketActivity';

/**
 * One board-owned field an automated create could not keep (R6/D7): what was configured and what
 * the ticket was saved with. Names are snapshots, so the entry still reads after a rename.
 */
export interface BoardFieldAdjustment {
  field: 'priority_id' | 'category_id' | 'subcategory_id';
  configuredId: string | null;
  configuredName: string | null;
  usedId: string | null;
  usedName: string | null;
}

/** The board-owned fields of one create, as configured or as stored. */
export interface BoardFieldSelection {
  priority_id?: string | null;
  category_id?: string | null;
  subcategory_id?: string | null;
}

export interface BoardFieldFallbackTrace {
  ticketId: string;
  /** What the caller asked for, before the rules ran. */
  configured: BoardFieldSelection;
  /** What the row holds. */
  used: BoardFieldSelection;
  /** One of TICKET_ACTIVITY_SOURCE. */
  source?: string;
  userId?: string | null;
  occurredAt?: Date;
}

async function priorityNameFor(
  conn: Knex | Knex.Transaction,
  tenant: string,
  priorityId: string | null
): Promise<string | null> {
  if (!priorityId) return null;
  const row = await tenantDb(conn, tenant).table('priorities')
    .where({ priority_id: priorityId })
    .first('priority_name');
  return (row?.priority_name as string | undefined) ?? null;
}

async function categoryNameFor(
  conn: Knex | Knex.Transaction,
  tenant: string,
  categoryId: string | null
): Promise<string | null> {
  if (!categoryId) return null;
  const row = await tenantDb(conn, tenant).table('categories')
    .where({ category_id: categoryId })
    .first('category_name');
  return (row?.category_name as string | undefined) ?? null;
}

const same = (left: unknown, right: unknown) => (left ?? null) === (right ?? null);

/**
 * Which configured board-owned fields the fall-back changed, with both values named.
 *
 * Only a value the caller actually configured can have been repaired: a field left empty, which the
 * board's default then filled, is not something an admin got wrong.
 *
 * A category the rules moved to another **id** is not an adjustment either. The only way a
 * configured category comes back as a different non-null id is R2's translation to this board's own
 * copy of the same standard category — the ticket has the category that was configured, under the
 * id this board holds for it, so there is nothing to report (reporting it read "Hardware →
 * Hardware"). A category the board does not own at all comes back null, and that is recorded.
 */
export async function describeBoardFieldFallback(
  conn: Knex | Knex.Transaction,
  tenant: string,
  configured: BoardFieldSelection,
  used: BoardFieldSelection
): Promise<BoardFieldAdjustment[]> {
  const adjustments: BoardFieldAdjustment[] = [];

  const configuredPriority = configured.priority_id ?? null;
  if (configuredPriority && !same(configuredPriority, used.priority_id)) {
    adjustments.push({
      field: 'priority_id',
      configuredId: configuredPriority,
      configuredName: await priorityNameFor(conn, tenant, configuredPriority),
      usedId: used.priority_id ?? null,
      usedName: await priorityNameFor(conn, tenant, used.priority_id ?? null),
    });
  }

  for (const field of ['category_id', 'subcategory_id'] as const) {
    const configuredId = configured[field] ?? null;
    const usedId = used[field] ?? null;
    if (!configuredId || usedId !== null) continue;
    adjustments.push({
      field,
      configuredId,
      configuredName: await categoryNameFor(conn, tenant, configuredId),
      usedId: null,
      usedName: null,
    });
  }

  return adjustments;
}

/**
 * Writes the one entry for this create, when the fall-back changed anything. Never fails the
 * create: an automated ticket is worth more than its trace.
 *
 * Returns the adjustments it recorded, so a caller can assert on them.
 */
export async function recordBoardFieldFallback(
  trx: Knex.Transaction,
  tenant: string,
  trace: BoardFieldFallbackTrace
): Promise<BoardFieldAdjustment[]> {
  const adjustments = await describeBoardFieldFallback(trx, tenant, trace.configured, trace.used);
  if (adjustments.length === 0) return adjustments;

  try {
    await writeTicketActivity(trx, {
      tenant,
      ticketId: trace.ticketId,
      eventType: TICKET_ACTIVITY_EVENT.BOARD_FIELD_ADJUSTED,
      entityType: TICKET_ACTIVITY_ENTITY.TICKET,
      entityId: trace.ticketId,
      actor: trace.userId
        ? { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: trace.userId }
        : { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM },
      source: trace.source ?? TICKET_ACTIVITY_SOURCE.SYSTEM,
      occurredAt: trace.occurredAt ?? new Date(),
      details: { adjustments },
    });
  } catch (error) {
    console.error('Failed to record the board field fall-back on the ticket:', error);
  }

  return adjustments;
}
