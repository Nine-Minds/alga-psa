import type { Knex } from 'knex';
import type { AlgapayConnectionStatus } from '@alga-psa/db';
import { createKnexAlgaPaySyncStore, type AlgaPaySyncReads } from './syncStore';
import { isAlgaPayConnectionUsable } from './types';

/**
 * Payer-data-free observability for the AlgaPay outbound sync engine
 * (plan pl-9b55ce36, slice S5, PRD "Expose age of oldest pending command, last cursor,
 * authority expiry, stuck confirmations and reconciliation discrepancies without payer data").
 *
 * Strictly derives metrics from non-secret local tables and emits zero payer PII,
 * credentials, or bearer tokens.
 */

const DEFAULT_EXPIRING_SOON_WINDOW_MS = 4 * 60 * 60 * 1000; // 4 hours
const TERMINAL_DELEGATION_STATES = new Set(['paid', 'withdrawn']);

export interface AlgaPaySyncObservabilityOptions {
  clock?: () => Date;
  /** Window before `authority_expires_at` counted as "expiring soon" (default 4h). */
  expiringSoonWindowMs?: number;
  /** Optional age threshold (ms from `created_at`) above which an active reservation counts as stuck even before `expires_at`. */
  stuckConfirmationThresholdMs?: number;
}

export interface AlgaPayConnectionSyncMetrics {
  connectionId: string;
  status: AlgapayConnectionStatus;
  health: string;
  usable: boolean;
  oldestPendingCommandAgeMs: number | null;
  commands: {
    pending: number;
    inFlight: number;
    parkedForCorrection: number;
  };
  lastCursor: string | null;
  lastSequence: number;
  lastPolledAt: string | null;
  lastSyncAt: string | null;
  authorityExpiry: {
    activeDelegations: number;
    nearestExpiresAt: string | null;
    expiredCount: number;
    expiringSoonCount: number;
  };
  stuckConfirmations: {
    count: number;
    oldestAgeMs: number | null;
  };
  reconciliationDiscrepancies: {
    total: number;
    quarantinedEvents: number;
    parkedCommands: number;
    snapshotDiscrepancies: number;
    openReviewDiscrepancies: number;
    repairRequired: boolean;
    unknownFinancialSchemaBlocked: boolean;
    writerFenced: boolean;
    remoteRevokeNeedsReconciliation: boolean;
  };
}

export interface AlgaPaySyncObservabilityReport {
  tenant: string;
  observedAt: string;
  connections: AlgaPayConnectionSyncMetrics[];
  totals: {
    connectionCount: number;
    usableConnectionCount: number;
    oldestPendingCommandAgeMs: number | null;
    pendingCommands: number;
    inFlightCommands: number;
    parkedForCorrectionCommands: number;
    expiredAuthorityCount: number;
    expiringSoonAuthorityCount: number;
    nearestAuthorityExpiresAt: string | null;
    stuckConfirmationCount: number;
    oldestStuckConfirmationAgeMs: number | null;
    reconciliationDiscrepancyCount: number;
  };
}

function toMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function toIso(value: Date | string | null | undefined): string | null {
  const ms = toMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

export async function getAlgaPaySyncObservability(
  store: AlgaPaySyncReads,
  tenant: string,
  options: AlgaPaySyncObservabilityOptions = {},
): Promise<AlgaPaySyncObservabilityReport> {
  const now = (options.clock ?? (() => new Date()))();
  const nowMs = now.getTime();
  const expiringSoonWindowMs = options.expiringSoonWindowMs ?? DEFAULT_EXPIRING_SOON_WINDOW_MS;
  const stuckThresholdMs = options.stuckConfirmationThresholdMs;

  const [
    connections,
    commands,
    cursors,
    delegations,
    quarantinedEvents,
    activeReservations,
    openReviewDiscrepancies,
  ] = await Promise.all([
    store.listConnections(tenant),
    store.listCommandsByTenant(tenant),
    store.listEventCursorsByTenant(tenant),
    store.listDelegationsByTenant(tenant),
    store.listQuarantinedEventsByTenant(tenant),
    store.listActiveAttemptReservationsByTenant(tenant),
    store.listOpenReconciliationDiscrepanciesByTenant
      ? store.listOpenReconciliationDiscrepanciesByTenant(tenant).catch(() => [])
      : Promise.resolve([]),
  ]);

  const cursorByConn = new Map(cursors.map((c) => [c.connection_id, c]));

  const commandsByConn = new Map<string, typeof commands>();
  for (const cmd of commands) {
    const list = commandsByConn.get(cmd.connection_id) ?? [];
    list.push(cmd);
    commandsByConn.set(cmd.connection_id, list);
  }

  const delegationsByConn = new Map<string, typeof delegations>();
  for (const del of delegations) {
    const list = delegationsByConn.get(del.connection_id) ?? [];
    list.push(del);
    delegationsByConn.set(del.connection_id, list);
  }

  const quarantinedByConn = new Map<string, number>();
  for (const evt of quarantinedEvents) {
    quarantinedByConn.set(evt.connection_id, (quarantinedByConn.get(evt.connection_id) ?? 0) + 1);
  }

  const reservationsByConn = new Map<string, typeof activeReservations>();
  for (const res of activeReservations) {
    const list = reservationsByConn.get(res.connection_id) ?? [];
    list.push(res);
    reservationsByConn.set(res.connection_id, list);
  }

  const openReviewByConn = new Map<string, number>();
  for (const disc of openReviewDiscrepancies) {
    openReviewByConn.set(disc.connection_id, (openReviewByConn.get(disc.connection_id) ?? 0) + 1);
  }

  let totalOldestPendingAgeMs: number | null = null;
  let totalPendingCommands = 0;
  let totalInFlightCommands = 0;
  let totalParkedCommands = 0;
  let totalExpiredAuthority = 0;
  let totalExpiringSoonAuthority = 0;
  let globalNearestExpiryMs: number | null = null;
  let totalStuckConfirmations = 0;
  let globalOldestStuckAgeMs: number | null = null;
  let totalDiscrepancies = 0;
  let usableConnectionCount = 0;

  const connectionMetrics: AlgaPayConnectionSyncMetrics[] = connections.map((conn) => {
    const usable = isAlgaPayConnectionUsable(conn);
    if (usable) usableConnectionCount += 1;

    const connCommands = commandsByConn.get(conn.connection_id) ?? [];
    let pending = 0;
    let inFlight = 0;
    let parked = 0;
    let oldestPendingCreatedMs: number | null = null;

    for (const cmd of connCommands) {
      if (cmd.status === 'pending') {
        pending += 1;
        const createdMs = toMs(cmd.created_at);
        if (createdMs !== null && (oldestPendingCreatedMs === null || createdMs < oldestPendingCreatedMs)) {
          oldestPendingCreatedMs = createdMs;
        }
      } else if (cmd.status === 'in_flight') {
        inFlight += 1;
        const createdMs = toMs(cmd.created_at);
        if (createdMs !== null && (oldestPendingCreatedMs === null || createdMs < oldestPendingCreatedMs)) {
          oldestPendingCreatedMs = createdMs;
        }
      } else if (cmd.status === 'failed') {
        parked += 1;
      }
    }

    const oldestPendingCommandAgeMs =
      oldestPendingCreatedMs === null ? null : Math.max(0, nowMs - oldestPendingCreatedMs);

    if (
      oldestPendingCommandAgeMs !== null &&
      (totalOldestPendingAgeMs === null || oldestPendingCommandAgeMs > totalOldestPendingAgeMs)
    ) {
      totalOldestPendingAgeMs = oldestPendingCommandAgeMs;
    }
    totalPendingCommands += pending;
    totalInFlightCommands += inFlight;
    totalParkedCommands += parked;

    const cursor = cursorByConn.get(conn.connection_id) ?? null;
    const lastSequence = cursor ? Number(cursor.last_sequence) : 0;

    const connDelegations = delegationsByConn.get(conn.connection_id) ?? [];
    let activeDelegations = 0;
    let expiredCount = 0;
    let expiringSoonCount = 0;
    let nearestExpiryMs: number | null = null;

    for (const del of connDelegations) {
      if (TERMINAL_DELEGATION_STATES.has(del.state)) continue;
      activeDelegations += 1;
      const expiryMs = toMs(del.authority_expires_at);
      if (expiryMs === null) continue;
      if (expiryMs <= nowMs) {
        expiredCount += 1;
      } else {
        if (nearestExpiryMs === null || expiryMs < nearestExpiryMs) {
          nearestExpiryMs = expiryMs;
        }
        if (expiryMs - nowMs <= expiringSoonWindowMs) {
          expiringSoonCount += 1;
        }
      }
    }

    totalExpiredAuthority += expiredCount;
    totalExpiringSoonAuthority += expiringSoonCount;
    if (nearestExpiryMs !== null && (globalNearestExpiryMs === null || nearestExpiryMs < globalNearestExpiryMs)) {
      globalNearestExpiryMs = nearestExpiryMs;
    }

    const connReservations = reservationsByConn.get(conn.connection_id) ?? [];
    let stuckCount = 0;
    let oldestStuckCreatedMs: number | null = null;

    for (const res of connReservations) {
      const expiresMs = toMs(res.expires_at);
      const createdMs = toMs(res.created_at);
      const pastExpiry = expiresMs !== null && expiresMs <= nowMs;
      const pastThreshold =
        stuckThresholdMs !== undefined &&
        createdMs !== null &&
        nowMs - createdMs >= stuckThresholdMs;
      if (pastExpiry || pastThreshold) {
        stuckCount += 1;
        if (createdMs !== null && (oldestStuckCreatedMs === null || createdMs < oldestStuckCreatedMs)) {
          oldestStuckCreatedMs = createdMs;
        }
      }
    }

    const oldestStuckAgeMs =
      oldestStuckCreatedMs === null ? null : Math.max(0, nowMs - oldestStuckCreatedMs);
    totalStuckConfirmations += stuckCount;
    if (
      oldestStuckAgeMs !== null &&
      (globalOldestStuckAgeMs === null || oldestStuckAgeMs > globalOldestStuckAgeMs)
    ) {
      globalOldestStuckAgeMs = oldestStuckAgeMs;
    }

    const caps = conn.capabilities ?? {};
    const quarantinedCount = quarantinedByConn.get(conn.connection_id) ?? 0;
    const openReviewCount = openReviewByConn.get(conn.connection_id) ?? 0;
    const snapshotDiscrepancyCount = Array.isArray(caps.sync?.discrepancies)
      ? caps.sync!.discrepancies!.length
      : 0;
    const repairRequired = Boolean(caps.sync?.repair_required);
    const unknownFinancialSchemaBlocked = Boolean(caps.sync?.unknown_financial_schema);
    const writerFenced = Boolean(caps.writer_fenced);
    const remoteRevokeNeedsReconciliation =
      caps.remote_revoke_pending?.reason === 'needs_reconciliation';

    const flagDiscrepancies =
      (repairRequired ? 1 : 0) +
      (writerFenced ? 1 : 0) +
      (remoteRevokeNeedsReconciliation ? 1 : 0) +
      (unknownFinancialSchemaBlocked && quarantinedCount === 0 ? 1 : 0);

    const connDiscrepancyTotal =
      quarantinedCount + parked + snapshotDiscrepancyCount + openReviewCount + flagDiscrepancies;
    totalDiscrepancies += connDiscrepancyTotal;

    return {
      connectionId: conn.connection_id,
      status: conn.status,
      health: conn.health,
      usable,
      oldestPendingCommandAgeMs,
      commands: {
        pending,
        inFlight,
        parkedForCorrection: parked,
      },
      lastCursor: cursor?.cursor ?? null,
      lastSequence: Number.isFinite(lastSequence) ? lastSequence : 0,
      lastPolledAt: toIso(cursor?.last_polled_at),
      lastSyncAt: toIso(conn.last_sync_at),
      authorityExpiry: {
        activeDelegations,
        nearestExpiresAt: nearestExpiryMs === null ? null : new Date(nearestExpiryMs).toISOString(),
        expiredCount,
        expiringSoonCount,
      },
      stuckConfirmations: {
        count: stuckCount,
        oldestAgeMs: oldestStuckAgeMs,
      },
      reconciliationDiscrepancies: {
        total: connDiscrepancyTotal,
        quarantinedEvents: quarantinedCount,
        parkedCommands: parked,
        snapshotDiscrepancies: snapshotDiscrepancyCount,
        openReviewDiscrepancies: openReviewCount,
        repairRequired,
        unknownFinancialSchemaBlocked,
        writerFenced,
        remoteRevokeNeedsReconciliation,
      },
    };
  });

  return {
    tenant,
    observedAt: now.toISOString(),
    connections: connectionMetrics,
    totals: {
      connectionCount: connections.length,
      usableConnectionCount,
      oldestPendingCommandAgeMs: totalOldestPendingAgeMs,
      pendingCommands: totalPendingCommands,
      inFlightCommands: totalInFlightCommands,
      parkedForCorrectionCommands: totalParkedCommands,
      expiredAuthorityCount: totalExpiredAuthority,
      expiringSoonAuthorityCount: totalExpiringSoonAuthority,
      nearestAuthorityExpiresAt:
        globalNearestExpiryMs === null ? null : new Date(globalNearestExpiryMs).toISOString(),
      stuckConfirmationCount: totalStuckConfirmations,
      oldestStuckConfirmationAgeMs: globalOldestStuckAgeMs,
      reconciliationDiscrepancyCount: totalDiscrepancies,
    },
  };
}

export function getAlgaPaySyncObservabilityFromKnex(
  knex: Knex | Knex.Transaction,
  tenant: string,
  options: AlgaPaySyncObservabilityOptions = {},
): Promise<AlgaPaySyncObservabilityReport> {
  const store = createKnexAlgaPaySyncStore(knex, options.clock);
  return getAlgaPaySyncObservability(store, tenant, options);
}
