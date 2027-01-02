import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { ticketStatusClockPatch } from '../ticketStatusClock';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
  type TicketActivityActorInfo,
  type TicketActivitySource,
} from '../ticketActivity/index';
import {
  captureTicketTransitionSnapshot,
  publishTicketTransitionsAfterCommit,
} from './ticketLifecycleEvents';

function nowIso(): string {
  return new Date().toISOString();
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

export async function findDefaultOpenTicketStatusId(
  trx: Knex.Transaction,
  tenant: string
): Promise<string | null> {
  const row = await tenantScopedTable(trx, 'statuses', tenant)
    .select('status_id')
    .where({ is_closed: false })
    .andWhere(function () {
      this.where('item_type', 'ticket').orWhere('status_type', 'ticket');
    })
    .orderBy('is_default', 'desc')
    .orderBy('order_number', 'asc')
    .first();
  return row?.status_id ?? null;
}

export type ReopenBundleMasterOptions = {
  actor: TicketActivityActorInfo;
  source: TicketActivitySource | string;
  trigger: string;
  /** Overrides the activity event type. Defaults to TICKET_BUNDLE_REOPENED. */
  eventType?: string;
  openStatusId?: string | null;
  details?: Record<string, unknown>;
};

export type ReopenBundleMasterResult = {
  reopened: boolean;
  previousStatusId: string | null;
  newStatusId: string | null;
  reopenedAt: string | null;
};

/**
 * Reopens exactly the master row. Deliberately bypasses updateTicketWithCache:
 * its sync_updates block propagates status/closed_at/closed_by to every child,
 * which would silently reopen already-closed siblings. The row update and
 * activity write are lifted verbatim from the original child-reply reopen so
 * that path keeps its behaviour.
 */
export async function reopenBundleMasterOnly(
  trx: Knex.Transaction,
  tenant: string,
  masterTicketId: string,
  options: ReopenBundleMasterOptions
): Promise<ReopenBundleMasterResult> {
  const openStatusId =
    options.openStatusId ?? (await findDefaultOpenTicketStatusId(trx, tenant));
  if (!openStatusId) {
    return { reopened: false, previousStatusId: null, newStatusId: null, reopenedAt: null };
  }

  const master = await tenantScopedTable(trx, 'tickets', tenant)
    .select('ticket_id', 'status_id')
    .where({ ticket_id: masterTicketId })
    .first();
  if (!master) {
    return { reopened: false, previousStatusId: null, newStatusId: null, reopenedAt: null };
  }

  const previousStatusId: string | null = master.status_id ?? null;
  const reopenedAt = nowIso();
  const actorUserId = options.actor.userId ?? null;

  // Keep the denormalized `is_closed` column on tickets in sync with the
  // open status we're moving to — mirrors how updateTicketWithCache flips
  // is_closed when the status transitions across the closed boundary.
  // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
  await tenantScopedTable(trx, 'tickets', tenant)
    .where({ ticket_id: masterTicketId })
    .update({
      status_id: openStatusId,
      ...ticketStatusClockPatch(trx, openStatusId),
      is_closed: false,
      closed_at: null,
      closed_by: null,
      updated_by: actorUserId,
      updated_at: reopenedAt,
    });

  await writeTicketActivity(trx, {
    tenant,
    ticketId: masterTicketId,
    eventType: options.eventType ?? TICKET_ACTIVITY_EVENT.BUNDLE_REOPENED,
    entityType: TICKET_ACTIVITY_ENTITY.TICKET,
    entityId: masterTicketId,
    actor: options.actor,
    source: options.source,
    occurredAt: reopenedAt,
    changes: {
      status_id: { old: previousStatusId, new: openStatusId },
      closed_at: { old: null, new: null },
    },
    details: {
      reopen_trigger: options.trigger,
      ...(options.details ?? {}),
    },
  });

  return { reopened: true, previousStatusId, newStatusId: openStatusId, reopenedAt };
}

/**
 * A last say over a master that is otherwise about to reopen, e.g. an inbound email
 * reply that only says thanks. `details` are added to the reopen activity.
 */
export type BundleMasterReopenGate = () => Promise<{ reopen: boolean; details?: Record<string, unknown> }>;

export async function maybeReopenBundleMasterFromChildReply(
  trx: Knex.Transaction,
  tenant: string,
  childTicketId: string,
  updatedByUserId: string | null,
  notificationSuppression?: {
    suppressContactNotifications?: boolean;
    suppressInternalNotifications?: boolean;
  },
  gate?: BundleMasterReopenGate
): Promise<{ reopened: boolean; masterTicketId: string | null }> {
  const child = await tenantScopedTable(trx, 'tickets', tenant)
    .select('ticket_id', 'master_ticket_id')
    .where({ ticket_id: childTicketId })
    .first();

  const masterTicketId = child?.master_ticket_id ?? null;
  if (!masterTicketId) {
    return { reopened: false, masterTicketId: null };
  }

  const settings = await tenantScopedTable(trx, 'ticket_bundle_settings', tenant)
    .select('reopen_on_child_reply')
    .where({ master_ticket_id: masterTicketId })
    .first();

  if (!settings?.reopen_on_child_reply) {
    return { reopened: false, masterTicketId };
  }

  const master = await tenantDb(trx, tenant)
    .tenantJoin(
      tenantScopedTable(trx, 'tickets as t', tenant),
      'statuses as s',
      't.status_id',
      's.status_id',
      { type: 'left' }
    )
    .select('t.ticket_id', 't.status_id', 's.is_closed')
    .where({ 't.ticket_id': masterTicketId })
    .first();

  if (!master || !master.is_closed) {
    return { reopened: false, masterTicketId };
  }

  const gated = gate ? await gate() : null;
  if (gated && !gated.reopen) {
    return { reopened: false, masterTicketId };
  }

  const masterBefore = await captureTicketTransitionSnapshot(trx, tenant, masterTicketId);

  const result = await reopenBundleMasterOnly(trx, tenant, masterTicketId, {
    actor: {
      actorType: TICKET_ACTIVITY_ACTOR.SYSTEM,
      userId: updatedByUserId ?? null,
    },
    source: TICKET_ACTIVITY_SOURCE.SYSTEM,
    trigger: 'child_reply',
    eventType: TICKET_ACTIVITY_EVENT.BUNDLE_REOPENED,
    details: { child_ticket_id: childTicketId, ...(gated?.details ?? {}) },
  });

  if (result.reopened && masterBefore) {
    await publishTicketTransitionsAfterCommit(trx, {
      tenant,
      before: masterBefore,
      actorUserId: updatedByUserId ?? undefined,
      statusChangedPayloadExtras: notificationSuppression,
    });
  }

  return { reopened: result.reopened, masterTicketId };
}
