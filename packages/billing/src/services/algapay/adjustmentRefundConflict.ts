import { createHash } from 'node:crypto';
import { algapayAdjustmentTables, algapayTables, type AlgapayDiscrepancyHistoryEntry, type AlgapayAdjustmentLegRow, type AlgapayAdjustmentRow } from '@alga-psa/db';
import type { Knex } from 'knex';

export const REFUND_ENTITLEMENT_ALREADY_PAID = 'refund_entitlement_already_paid';
export const CONTRADICTORY_REFUND = 'refund_contradictory_success';
export const DEFERRED_REFUND_KIND = 'refund_awaiting_identity';
export const DEFERRED_REFUND_SUCCESS = 'deferred_refund_success';
const LEGACY_REFUND_IDENTITY_PREFIX = 'refund_identity:';
export const REFUND_IDENTITY_PREFIX = 'refund_identity_v2:';
export const REFUND_IDENTITY_VERIFIED = 'refund_identity_verified';

export function refundIdentityDedupeKey(transactionId: string, settlementId: string) {
  return REFUND_IDENTITY_PREFIX + createHash('sha256').update(JSON.stringify([settlementId, transactionId])).digest('hex');
}

export function refundScopeDedupeKey(settlementId: string) {
  return REFUND_IDENTITY_PREFIX + createHash('sha256').update(JSON.stringify([settlementId])).digest('hex');
}

export function isRefundIdentityDedupeKey(key: string) {
  return key.startsWith(REFUND_IDENTITY_PREFIX) || key.startsWith(LEGACY_REFUND_IDENTITY_PREFIX);
}

// The stored financial identifier survives diagnostic redaction on historical rows.
export function refundIdentityDiscrepancies(trx: Knex.Transaction, tenant: string, connectionId: string) {
  return algapayTables(trx, tenant).reconciliationDiscrepancies()
    .where({ connection_id: connectionId, conflict_kind: 'identity' })
    .whereRaw('(starts_with(dedupe_key, ?) OR starts_with(dedupe_key, ?))',
      [REFUND_IDENTITY_PREFIX, LEGACY_REFUND_IDENTITY_PREFIX]);
}

export const REFUND_OBSERVATION_VERIFIED = 'refund_observation_verified';

/** A review can retain several independent observations with different outcomes. */
export function activeRefundIdentityDetections(history: AlgapayDiscrepancyHistoryEntry[]) {
  const lastResolution = history.findLastIndex(entry => entry.action === REFUND_IDENTITY_VERIFIED);
  const verified = new Set(history.slice(lastResolution + 1)
    .filter(entry => entry.action === REFUND_OBSERVATION_VERIFIED)
    .flatMap(entry => Array.isArray(entry.metadata?.detection_indexes) ? entry.metadata.detection_indexes : []));
  return history.flatMap((entry, index) =>
    index > lastResolution && entry.action === 'detected' && !verified.has(index) ? [{ entry, index }] : []);
}

export function refundAcknowledgmentReplayCandidates(metadata: Record<string, unknown> = {}): string[] {
  const replay = metadata.acknowledgment_replay_commands;
  if (Array.isArray(replay)) return replay.filter(id => typeof id === 'string');
  if (typeof metadata.acknowledgment_replay_command === 'string') return [metadata.acknowledgment_replay_command];

  const scope = metadata.refund_scope_commands;
  if (!Array.isArray(scope)) return [];
  // Earlier rows omitted the replay marker when several scoped commands
  // could have moved money. The worker still requires a current dispatch
  // with no acknowledgment before it can use this historical association.
  const historicalMulti = Boolean(metadata.refund_observation_id) && Array.isArray(metadata.refund_unsent_commands) &&
    metadata.bound_to_failed_refund === false && scope.length > 1;
  return historicalMulti || (!metadata.refund_observation_id && scope.length === 1)
    ? scope.filter(id => typeof id === 'string') : [];
}

/** Staff acknowledgment cannot overturn quarantined financial evidence. */
export async function hasUnresolvedRefundIdentity(
  trx: Knex.Transaction, tenant: string, connectionId: string, sourceTransactionId: string,
  acknowledgmentReplayCommandId?: string,
) {
  const unresolved = refundIdentityDiscrepancies(trx, tenant, connectionId)
    .where({ original_transaction_id: sourceTransactionId })
    .whereRaw("coalesce(history->-1->>'action', '') <> ?", [REFUND_IDENTITY_VERIFIED]);
  if (!acknowledgmentReplayCommandId) {
    if (await unresolved.first('discrepancy_id')) return true;
    // Early success can survive without a review, including observations
    // written before route-less snapshots were journaled on ingestion.
    // Flag-deferred outside refunds already have settled identity and wait only on feature flag recovery.
    return Boolean(await algapayTables(trx, tenant).transactionIdentities().where({
      connection_id: connectionId, original_transaction_id: sourceTransactionId, transaction_kind: DEFERRED_REFUND_KIND,
    }).whereRaw("coalesce(metadata->'deferred_refund'->>'awaiting', 'identity') <> 'flag'")
      .whereRaw("jsonb_path_exists(metadata->'deferred_refund', ?::jsonpath)",
        ['$.** ? (@.evidence.status == "succeeded")'])
      .first('transaction_id'));
  }

  // An unknown command may recover its own acknowledgment. Evidence about
  // any other command or an unassigned conflict still fences transport.
  return (await unresolved.select('history')).some(({ history }) => {
    if (!Array.isArray(history)) return true;
    const active = activeRefundIdentityDetections(history);
    return !active.length || active.some(({ entry }) =>
      !refundAcknowledgmentReplayCandidates(entry.metadata).includes(acknowledgmentReplayCommandId));
  });
}

/** A verified reversal spends the original cash entitlement even after review closes. */
export async function hasContradictoryRefundMovement(
  trx: Knex.Transaction, tenant: string, adjustmentId: string, originalLegId: string,
) {
  const attempts = await algapayAdjustmentTables(trx, tenant).attempts().findMany({
    adjustment_id: adjustmentId, leg_id: originalLegId,
  });
  return attempts.some(attempt => Boolean(attempt.outcome_evidence?.contradictory_success));
}

export async function hasContradictoryRefund(
  trx: Knex.Transaction, tenant: string,
  adjustment: Pick<AlgapayAdjustmentRow, 'connection_id' | 'source_transaction_id'>,
) {
  const pay = algapayTables(trx, tenant);
  const source = {
    connection_id: adjustment.connection_id,
    original_transaction_id: adjustment.source_transaction_id,
  };
  const pending = await pay.transactionIdentities()
    .where({ ...source, transaction_kind: 'refund_failed' })
    .whereRaw('metadata->? IS NOT NULL', [DEFERRED_REFUND_SUCCESS])
    .first('transaction_id');
  if (pending) return true;

  return Boolean(await pay.reconciliationDiscrepancies()
    .where({
      ...source,
      status: 'open',
      conflict_kind: 'reversal_mismatch',
    })
    .whereRaw('starts_with(dedupe_key, ?)', [`${CONTRADICTORY_REFUND}:`])
    .first('discrepancy_id'));
}

export async function isRefundCreditBlocked(
  trx: Knex.Transaction, tenant: string, adjustment: AlgapayAdjustmentRow,
  leg: Pick<AlgapayAdjustmentLegRow, 'replaces_leg_id'>,
) {
  return await hasContradictoryRefund(trx, tenant, adjustment) ||
    Boolean(leg.replaces_leg_id && (
      await hasContradictoryRefundMovement(trx, tenant, adjustment.adjustment_id, leg.replaces_leg_id) ||
      await hasUnresolvedRefundIdentity(trx, tenant, adjustment.connection_id, adjustment.source_transaction_id)
    ));
}
