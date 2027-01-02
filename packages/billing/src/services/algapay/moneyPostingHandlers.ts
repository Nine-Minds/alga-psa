import { createHash } from 'node:crypto';
import { ALGAPAY_WITHDRAW_RETIRED_REPAYMENT } from './repaymentReleaseHandler';
import { isEntitlementOutstanding, readOutstandingRepaymentAmount } from './adjustmentQuoteLedger';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { minorUnitsToPlainDecimalText } from '@alga-psa/core/formatters';
import {
  algapayAdjustmentTables,
  algapayTables,
  getConnection,
  tenantDb,
  type AlgapayAllocationIdentityRow,
  type AlgapayDiscrepancyConflictKind,
  type AlgapayDiscrepancyHistoryEntry,
  type AlgapayDisputeStatus,
  type AlgapayFeeKind,
  type AlgapayInvoiceDelegationRow,
  type AlgapayReconciliationDiscrepancyRow,
  type AlgapayTransactionIdentityRow,
} from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  DisputeEventPayloadSchema,
  PaymentMoneyEventPayloadSchema,
  PaymentReturnedEventPayloadSchema,
  PayoutEventPayloadSchema,
  RefundEventPayloadSchema,
  type Payment,
  type SnapshotReversal,
} from '@alga-psa/shared/lib/algapay';
import { computeBalanceDue } from '../../lib/balanceDue';
import {
  buildExternalPaymentAppliedPayload,
  buildExternalPaymentFailedPayload,
  buildExternalPaymentRefundedPayload,
  buildExternalPaymentReversedPayload,
} from '../../lib/paymentRecordedEvent';
import {
  isNonPayableInvoiceStatus,
  recordExternalPayment,
  reverseExternalPayment,
  runExternalPaymentPostCommitEffects,
  type ExternalPaymentPostCommitEffects,
} from '../accountingSync/recordExternalPayment';
import {
  ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
  buildAlgaPayReadStatusIdempotencyKey,
  normalizeCoordinationState,
  parseMinorAmount,
} from './delegationMutationGuard';
import { EXTERNAL_REFUND_CONFLICT_KIND, externalRefundDedupeKey } from './externalRefundHold';
import { resolveAlgaPayFlag } from './hostedLinkResolver';
import { recordAdjustmentNotices } from './adjustmentNoticeIntents';
import { buildReconciledRefundIndex, isRefundCommandAwaitingIngestion } from './refundHandlers';
import { sanitizeSyncDetail, sanitizeSyncErrorCode } from './syncPolicy';
import type {
  AlgaPayEventHandlerContext,
  AlgaPayEventHandlerOutcome,
  AlgaPaySnapshotDiscrepancyInput,
  AlgaPaySnapshotReconcilerContext,
  AlgaPaySyncHandlerRegistry,
  RegisterHandlerOptions,
} from './syncRegistryCore';
import type { AlgaPaySyncStore, AlgaPaySyncTx } from './syncStore';
import { ALGAPAY_PROVIDER } from './types';
import {
  CONTRADICTORY_REFUND, DEFERRED_REFUND_KIND, DEFERRED_REFUND_SUCCESS, REFUND_ENTITLEMENT_ALREADY_PAID,
  REFUND_IDENTITY_PREFIX, REFUND_IDENTITY_VERIFIED, REFUND_OBSERVATION_VERIFIED, activeRefundIdentityDetections,
  refundIdentityDedupeKey, refundIdentityDiscrepancies, refundScopeDedupeKey,
} from './adjustmentRefundConflict';
import {
  acknowledgedRefundIdentity, compatibleRefundIdentity, correlateAdjustmentRefund, findConflictingRefundScopes,
  matchesRefundSnapshotReversal, refundSnapshotReversalIdentity, sameRefundIdentity, type MatchedRefund, type RecordedRefund, type RefundEvidence,
} from './adjustmentRefundEvidence';
import { readRefundAcknowledgment } from './refundHandlers';
import { prepareAdjustmentAccounting, queueAdjustmentAccounting, type AdjustmentAccountingConnections } from '../accountingSync/algapayAccounting';
import { postConsumedRefundCorrection } from './consumedRefundCorrection';
import type { AlgaPayCommandHandlerContext } from './syncRegistryCore';

/**
 * AlgaPay money event handlers & snapshot reconciler (plan pl-9b55ce36, slice S11, feature F011).
 *
 * Shared CE + EE code with ZERO `ee/` or `@enterprise/` imports.
 *
 * Guarantees:
 *  - All 10 financial event types + `snapshot.transactions` / `snapshot.reversals` execute
 *    inside the S5 sync engine's per-connection PostgreSQL transaction alongside inbox & cursor.
 *  - Gross AR posting & reversal always go through `recordExternalPayment` / `reverseExternalPayment`
 *    with `provider: 'algapay'` and `skipAlgaPayDelegationGuard: true`.
 *  - Deduplicates financial effects by `(tenant, connection_id, transaction_id)` AND
 *    `(tenant, connection_id, allocation_id)` across different `event_id`s, across
 *    `payment.processing` -> `payment.succeeded`, and across events + snapshot repair.
 *  - Fees (processing, return, dispute, payout) are recorded separately in `algapay_fee_records`,
 *    never netted out of gross invoice receivables (`invoice_payments.amount`).
 *  - Returns, refunds, and lost disputes name `original_transaction_id`, post offsetting reversal
 *    rows, and never mutate or delete prior `invoice_payments` or `transactions` rows.
 *  - Dispute semantics: `dispute.opened` records the open dispute and flags operator visibility /
 *    reconciliation without reversing AR; `dispute.resolved` with `status: 'lost'` posts the
 *    offsetting reversal and emits `PAYMENT_REVERSED` once; `status: 'won'` closes the dispute
 *    without reversing AR.
 *  - Completed external payments on non-payable/settled/overpaid invoices are ALWAYS recorded in AR
 *    while quarantining a durable discrepancy row with immutable append-only history.
 *  - Currency and identity conflicts (including missing `original_transaction_id`) are quarantined
 *    durably without corrupting AR arithmetic or triggering unhandled FK violations.
 *  - Workflow events (`PAYMENT_RECORDED`, `PAYMENT_APPLIED`, `PAYMENT_FAILED`, `PAYMENT_REFUNDED`,
 *    `PAYMENT_REVERSED`), accounting sync push, and terminal status notifications execute strictly
 *    post-commit via `onAfterCommit` (never on rollback or dedupe hits).
 */

export const ALGAPAY_MONEY_SNAPSHOT_RECONCILER_NAME = 'algapay_money_posting';

const REVERSAL_TRANSACTION_KINDS = ['payment_return', 'refund', 'dispute_lost'] as const;
const UNACCOUNTED_REFUND_HOLD = 'unaccounted_refund_posting';
/** A row held while its reversal ID named two rows is never released automatically. */
const REUSED_REVERSAL_HOLD = 'reused_reversal_id';

interface TargetInvoiceRow {
  invoice_id: string;
  client_id: string;
  status: string;
  total_amount: number | string;
  credit_applied: number | string | null;
  currency_code: string | null;
}

interface RefundSnapshotPosition {
  /** First delivery; part of the audit observation ID. */
  generatedAt: string;
  highWaterSequence: number;
  /** Newest equivalent delivery, when later than the first. Coverage is measured from here. */
  latestGeneratedAt?: string;
}

/** A verification must be newer than the latest time the provider reported the evidence. */
function snapshotCut(position: RefundSnapshotPosition) {
  return position.latestGeneratedAt ?? position.generatedAt;
}

function snapshotPosition({ generatedAt, highWaterSequence, latestGeneratedAt }: RefundSnapshotPosition): RefundSnapshotPosition {
  return { generatedAt, highWaterSequence, ...(latestGeneratedAt && { latestGeneratedAt }) };
}

interface RefundSnapshotObservation extends RefundSnapshotPosition {
  fingerprint: string;
}

interface MoneyExecutionContext {
  accountingConnections?: AdjustmentAccountingConnections;
  collectionEnabled?: boolean;
  collectionUnknown?: boolean;
  tenant: string;
  connectionId: string;
  tx: AlgaPaySyncTx;
  trx: Knex.Transaction;
  rootKnex?: Knex;
  clock: () => Date;
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
  onAfterCommit: (callback: () => Promise<void>) => void;
  recordSnapshotDiscrepancy?: (input: AlgaPaySnapshotDiscrepancyInput) => void;
  /** Event id when invoked from an event handler; null when invoked from snapshot repair. */
  eventId: string | null;
  eventSequence?: number;
  replayingAwaitingFlag?: boolean;
  replayRefundCommandId?: string;
  replayedRefundObservations?: {
    observations: DeferredRefundSuccessObservation[];
    archived: DeferredRefundSuccessObservation[];
    snapshotConflicts: ReadonlySet<string>;
  };
  verifiedDeferredPair?: boolean;
  occurredAt: Date;
  refundSnapshot?: RefundSnapshotPosition & {
    /** Every row of the complete snapshot being applied; absent on replayed observations. */
    reversals?: readonly SnapshotReversal[];
    /** Unverified reviews as they stood before this snapshot recorded anything. */
    priorHolds?: ReadonlyMap<string, AlgapayReconciliationDiscrepancyRow>;
    /** Judge a refund with no command of its own only after this snapshot's other refunds have posted. */
    deferLegacy?: (apply: () => Promise<void>) => void;
    conflictingRefunds: Set<string>;
    /** Refunds this snapshot contradicted before any held row was judged. */
    contradictedRefunds?: ReadonlySet<string>;
    matchedFailures: Map<string, string>;
    deferVerification?: (resolve: () => Promise<void>) => void;
    /** Settlements of a deferred success must run before held rows are judged; the rest run after them. */
    deferFailureResolution?: (resolve: () => Promise<void>, settlesDeferredSuccess: boolean) => void;
  };
}

export interface RecordDiscrepancyInput {
  dedupeKey: string;
  conflictKind: AlgapayDiscrepancyConflictKind;
  delegationId?: string | null;
  invoiceId?: string | null;
  eventId?: string | null;
  transactionId?: string | null;
  allocationId?: string | null;
  originalTransactionId?: string | null;
  expectedAmountMinor?: number | null;
  actualAmountMinor?: number | null;
  expectedCurrency?: string | null;
  actualCurrency?: string | null;
  detail: string;
  historyAction?: string;
  historyNote?: string;
  historyMetadata?: Record<string, unknown>;
  refundSnapshotObservation?: RefundSnapshotObservation;
  reopenResolvedRefundIdentity?: boolean;
}

// ── Durable Discrepancy Queue Helpers ────────────────────────────────────────

function normalizeHistory(raw: unknown): AlgapayDiscrepancyHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is AlgapayDiscrepancyHistoryEntry =>
      Boolean(entry && typeof entry === 'object' && typeof (entry as { action?: unknown }).action === 'string'),
  );
}

function isHistoricalRefundSnapshotObservation(
  history: AlgapayDiscrepancyHistoryEntry[],
  observation: RefundSnapshotObservation,
) {
  const seen = history.filter(entry => entry.action === 'detected' &&
    entry.metadata?.snapshot_observation === observation.fingerprint);
  const generatedAt = Date.parse(snapshotCut(observation));

  // The same reversal can recur in a newer authoritative cut. A reissued
  // snapshot at the same high-water mark still describes the same claim.
  return [...seen, ...history.filter(entry => entry.action === REFUND_IDENTITY_VERIFIED)].some(entry => {
    const time = entry.metadata?.snapshot_generated_at;
    const sequence = entry.metadata?.snapshot_high_water_sequence;
    if (typeof sequence === 'number') {
      if (observation.highWaterSequence !== sequence) return observation.highWaterSequence < sequence;
      if (seen.length) return true;
    }
    return typeof time === 'string' && generatedAt <= Date.parse(time);
  });
}

/** Returns updated history if this delivery is newer than an active detection of the same claim. */
function advanceRefundDetectionFreshness(
  history: AlgapayDiscrepancyHistoryEntry[], observation: RefundSnapshotObservation,
) {
  const cut = snapshotCut(observation);
  const stale = new Set(activeRefundIdentityDetections(history).filter(({ entry: { metadata } }) => {
    const known = metadata?.snapshot_latest_generated_at ?? metadata?.snapshot_generated_at;
    return metadata?.snapshot_observation === observation.fingerprint &&
      metadata.snapshot_high_water_sequence === observation.highWaterSequence &&
      typeof known === 'string' && Date.parse(cut) > Date.parse(known);
  }).map(({ index }) => index));
  if (!stale.size) return;
  return history.map((entry, index) => stale.has(index)
    ? { ...entry, metadata: { ...entry.metadata, snapshot_latest_generated_at: cut } } : entry);
}

/** Apply a repeated delivery, which records no new conflict, to the reviews already holding it. */
async function advanceRefundReviewFreshness(ctx: MoneyExecutionContext, incoming: RefundEvidence) {
  const { snapshotObservation } = refundObservationIdentity(ctx, incoming);
  if (!snapshotObservation) return;
  const reviews = await refundIdentityDiscrepancies(ctx.trx, ctx.tenant, ctx.connectionId)
    .whereRaw('history @> ?::jsonb', [JSON.stringify([
      { metadata: { snapshot_observation: snapshotObservation.fingerprint } },
    ])])
    .orderBy('discrepancy_id').forUpdate();
  for (const review of reviews) {
    const history = advanceRefundDetectionFreshness(normalizeHistory(review.history), snapshotObservation);
    if (!history) continue;
    await algapayTables(ctx.trx, ctx.tenant).reconciliationDiscrepancies()
      .where({ connection_id: ctx.connectionId, discrepancy_id: review.discrepancy_id })
      .update({ history: JSON.stringify(history), updated_at: ctx.clock() } as never);
  }
}

/**
 * Upserts a durable, non-secret, payer-PII-free reconciliation discrepancy row keyed by
 * `(tenant, connection_id, dedupe_key)` and appends an immutable audit history entry.
 */
export async function recordReconciliationDiscrepancyInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  input: RecordDiscrepancyInput,
  now: Date,
): Promise<{ row: AlgapayReconciliationDiscrepancyRow; created: boolean }> {
  const safeDetail = sanitizeSyncDetail(input.detail, 500);
  const safeDedupeKey = sanitizeSyncDetail(input.dedupeKey, 200);
  const nowIso = now.toISOString();
  const entry: AlgapayDiscrepancyHistoryEntry = {
    action: sanitizeSyncErrorCode(input.historyAction ?? 'detected'),
    at: nowIso,
    actor_id: null,
    note: sanitizeSyncDetail(input.historyNote ?? safeDetail, 500),
    ...(input.historyMetadata ? { metadata: input.historyMetadata } : {}),
  };

  const isRefundIdentity = input.conflictKind === 'identity' && safeDedupeKey.startsWith(REFUND_IDENTITY_PREFIX);
  const existingQuery = input.transactionId && isRefundIdentity
    ? refundIdentityDiscrepancies(trx, tenant, connectionId).where({
      original_transaction_id: input.originalTransactionId ?? null,
    }).andWhere(query => query.where('dedupe_key', safeDedupeKey).orWhere('transaction_id', input.transactionId!))
      .orderByRaw('CASE WHEN dedupe_key = ? THEN 0 ELSE 1 END', [safeDedupeKey])
    : algapayTables(trx, tenant).reconciliationDiscrepancies()
      .where({ connection_id: connectionId, dedupe_key: safeDedupeKey });
  const existing = await existingQuery.forUpdate().first();

  if (existing) {
    const prevHistory = normalizeHistory(existing.history);
    const alreadyHasSameEvent =
      input.eventId &&
      prevHistory.some(
        (h) =>
          h.action === entry.action &&
          h.metadata &&
          typeof h.metadata === 'object' &&
          h.metadata.event_id === input.eventId,
      );
    const allowReopenResolved = Boolean(
      isRefundIdentity &&
      input.reopenResolvedRefundIdentity &&
      existing.status === 'resolved' &&
      activeRefundIdentityDetections(prevHistory).length === 0,
    );
    const duplicate = allowReopenResolved
      ? false
      : input.refundSnapshotObservation
        ? isHistoricalRefundSnapshotObservation(prevHistory, input.refundSnapshotObservation)
        : alreadyHasSameEvent;
    const bindRefund = isRefundIdentity && existing.transaction_id === null && Boolean(input.transactionId) &&
      input.historyMetadata?.bound_to_failed_refund === true;
    const refreshed = isRefundIdentity && duplicate && input.refundSnapshotObservation
      ? advanceRefundDetectionFreshness(prevHistory, input.refundSnapshotObservation) : undefined;
    if (isRefundIdentity && duplicate && !bindRefund && !refreshed) return { row: existing, created: false };

    const reopen = isRefundIdentity && !duplicate && existing.status === 'resolved';
    const nextHistory = duplicate ? refreshed ?? prevHistory : [...prevHistory, entry];
    const [updated] = await algapayTables(trx, tenant)
      .reconciliationDiscrepancies()
      .where({ connection_id: connectionId, discrepancy_id: existing.discrepancy_id })
      .update({
        detail: safeDetail,
        ...(bindRefund && { transaction_id: input.transactionId, allocation_id: input.allocationId }),
        ...(isRefundIdentity && {
          expected_amount_minor: input.expectedAmountMinor ?? null,
          actual_amount_minor: input.actualAmountMinor ?? null,
          expected_currency: input.expectedCurrency ?? null,
          actual_currency: input.actualCurrency ?? null,
        }),
        ...(reopen && { status: 'open', resolved_at: null, resolved_by: null }),
        history: JSON.stringify(nextHistory),
        updated_at: now,
      } as never)
      .returning('*');
    return { row: updated as AlgapayReconciliationDiscrepancyRow, created: false };
  }

  const [inserted] = await algapayTables(trx, tenant)
    .reconciliationDiscrepancies()
    .insert({
      tenant,
      connection_id: connectionId,
      dedupe_key: safeDedupeKey,
      status: 'open',
      conflict_kind: input.conflictKind,
      delegation_id: input.delegationId ?? null,
      invoice_id: input.invoiceId ?? null,
      event_id: input.eventId ?? null,
      transaction_id: input.transactionId ?? null,
      allocation_id: input.allocationId ?? null,
      original_transaction_id: input.originalTransactionId ?? null,
      expected_amount_minor: input.expectedAmountMinor ?? null,
      actual_amount_minor: input.actualAmountMinor ?? null,
      expected_currency: input.expectedCurrency ?? null,
      actual_currency: input.actualCurrency ?? null,
      detail: safeDetail,
      history: JSON.stringify([entry]),
      created_at: now,
      updated_at: now,
    } as never)
    .returning('*');

  return { row: inserted as AlgapayReconciliationDiscrepancyRow, created: true };
}

interface DiscrepancyResolution {
  action: string;
  note: string;
  actorId?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Marks an open discrepancy resolved (by dedupe_key) and appends an immutable resolution
 * history entry without mutating earlier entries.
 */
export async function resolveReconciliationDiscrepancyByDedupeKeyInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  dedupeKey: string,
  resolution: DiscrepancyResolution,
  now: Date,
): Promise<AlgapayReconciliationDiscrepancyRow | null> {
  const safeDedupeKey = sanitizeSyncDetail(dedupeKey, 200);
  const existing = await algapayTables(trx, tenant)
    .reconciliationDiscrepancies()
    .where({ connection_id: connectionId, dedupe_key: safeDedupeKey })
    .forUpdate()
    .first();
  if (!existing) return null;
  return resolveLockedReconciliationDiscrepancy(trx, tenant, existing, resolution, now);
}

async function resolveLockedReconciliationDiscrepancy(
  trx: Knex.Transaction,
  tenant: string,
  existing: AlgapayReconciliationDiscrepancyRow,
  resolution: DiscrepancyResolution,
  now: Date,
) {
  const prevHistory = normalizeHistory(existing.history);
  if (existing.status === 'resolved' &&
    (resolution.action !== REFUND_IDENTITY_VERIFIED || prevHistory.at(-1)?.action === REFUND_IDENTITY_VERIFIED)) {
    return existing as AlgapayReconciliationDiscrepancyRow;
  }
  const nextHistory: AlgapayDiscrepancyHistoryEntry[] = [
    ...prevHistory,
    {
      action: sanitizeSyncErrorCode(resolution.action),
      at: now.toISOString(),
      actor_id: resolution.actorId ?? null,
      note: sanitizeSyncDetail(resolution.note, 500),
      ...(resolution.metadata ? { metadata: resolution.metadata } : {}),
    },
  ];

  const [updated] = await algapayTables(trx, tenant)
    .reconciliationDiscrepancies()
    .where({ connection_id: existing.connection_id, discrepancy_id: existing.discrepancy_id })
    .update({
      status: 'resolved',
      resolved_at: existing.resolved_at ?? now,
      resolved_by: existing.resolved_by ?? resolution.actorId ?? null,
      history: JSON.stringify(nextHistory),
      updated_at: now,
    } as never)
    .returning('*');
  return (updated as AlgapayReconciliationDiscrepancyRow) ?? null;
}

function hasIncompleteRefundRoute(evidence: RefundEvidence) {
  return !evidence.requestId || !evidence.externalReference;
}

function hasCompleteRefundSnapshotRoute(
  ctx: MoneyExecutionContext, evidence: RefundEvidence, delegation: AlgapayInvoiceDelegationRow,
) {
  return evidence.snapshotReversalId && evidence.requestId && evidence.externalReference &&
    [delegation.invoice_id, delegation.delegation_id, ctx.externalReferenceResolver?.(delegation)]
      .includes(evidence.externalReference);
}

function lockRefundIdentityDiscrepancy(ctx: MoneyExecutionContext, evidence: RefundEvidence) {
  return refundIdentityDiscrepancies(ctx.trx, ctx.tenant, ctx.connectionId)
    .where({ transaction_id: evidence.transactionId, original_transaction_id: evidence.originalTransactionId })
    .forUpdate().first();
}

async function refundDetectionSequence(
  ctx: MoneyExecutionContext, discrepancy: AlgapayReconciliationDiscrepancyRow,
  { entry, index }: ReturnType<typeof activeRefundIdentityDetections>[number],
) {
  const metadata = entry.metadata;
  if (typeof metadata?.snapshot_high_water_sequence === 'number') return metadata.snapshot_high_water_sequence;
  return deferredSuccessEventSequence(ctx, {
    eventId: typeof metadata?.event_id === 'string' ? metadata.event_id : index === 0 ? discrepancy.event_id : null,
    eventSequence: typeof metadata?.event_sequence === 'number' ? metadata.event_sequence : undefined,
  });
}

async function refundEvidenceCoversDetection(
  ctx: MoneyExecutionContext, discrepancy: AlgapayReconciliationDiscrepancyRow,
  detection: ReturnType<typeof activeRefundIdentityDetections>[number],
  replayCoverage?: 'journaled' | 'distinct_reversal_in_cut',
) {
  const { entry } = detection;
  const sequence = await refundDetectionSequence(ctx, discrepancy, detection);
  if (sequence === undefined) return false;
  const occurredAt = entry.metadata?.event_occurred_at;
  const generatedAt = entry.metadata?.snapshot_latest_generated_at ?? entry.metadata?.snapshot_generated_at;
  const snapshot = ctx.refundSnapshot;
  if (!snapshot) {
    const eventSequence = await deferredSuccessEventSequence(ctx, ctx);
    return eventSequence !== undefined && eventSequence > sequence &&
      (typeof occurredAt !== 'string' || ctx.occurredAt.getTime() >= Date.parse(occurredAt)) &&
      (typeof generatedAt !== 'string' || ctx.occurredAt.getTime() > Date.parse(generatedAt));
  }
  const cut = Date.parse(snapshotCut(snapshot));
  const observationCut = typeof generatedAt === 'string' ? Date.parse(generatedAt) : undefined;
  const sameCutCandidate = replayCoverage === 'distinct_reversal_in_cut' &&
    cut === observationCut && snapshot.highWaterSequence === sequence;
  return snapshot.highWaterSequence >= sequence &&
    (replayCoverage === 'journaled' || sameCutCandidate || cut > Date.parse(entry.at)) &&
    (typeof occurredAt !== 'string' || cut > Date.parse(occurredAt)) &&
    (observationCut === undefined || cut > observationCut || sameCutCandidate) &&
    // Preserve the provider-side floor when a later conflict is ingested
    // with the provider clock ahead of the local observation clock.
    !normalizeHistory(discrepancy.history).some(({ action, metadata }) => action === REFUND_IDENTITY_VERIFIED && (
      (typeof metadata?.snapshot_generated_at === 'string' && cut <= Date.parse(metadata.snapshot_generated_at)) ||
      (typeof metadata?.snapshot_high_water_sequence === 'number' && snapshot.highWaterSequence < metadata.snapshot_high_water_sequence)
    ));
}

async function isFreshRefundIdentitySnapshot(
  ctx: MoneyExecutionContext, snapshot: RefundSnapshotPosition, discrepancy: AlgapayReconciliationDiscrepancyRow,
) {
  const detections = activeRefundIdentityDetections(normalizeHistory(discrepancy.history));
  for (const detection of detections) {
    if (!await refundEvidenceCoversDetection(ctx, discrepancy, detection)) return false;
  }
  return Boolean(detections.length && Number.isFinite(Date.parse(snapshot.generatedAt)));
}

function requiresSnapshotReversal(metadata: Record<string, unknown>) {
  return typeof metadata.refund_requires_snapshot_reversal === 'boolean'
    ? metadata.refund_requires_snapshot_reversal : Boolean(metadata.refund_snapshot_reversal_identity);
}

function refundFinancialAnchors(
  evidence: Pick<RefundEvidence, 'transactionId' | 'allocationId' | 'refundId'>, refundId = evidence.refundId,
) {
  // Compare opaque identities without making verification depend on how
  // the provider's IDs were redacted in diagnostic history.
  return [evidence.transactionId, evidence.allocationId, refundId].flatMap((id, index) =>
    id ? [createHash('sha256').update(JSON.stringify([index, id])).digest('hex')] : []);
}

/** Resolve a locked review, or retain it while other detections are still unverified. */
async function recordRefundVerification(
  ctx: MoneyExecutionContext, discrepancy: AlgapayReconciliationDiscrepancyRow,
  { complete, note, proof, indexes, candidateIndexes = [], accountedCandidateIndexes = [] }: {
    complete: boolean;
    note: string;
    proof: Record<string, unknown>;
    indexes: number[];
    candidateIndexes?: number[];
    accountedCandidateIndexes?: number[];
  },
) {
  if (complete) {
    await resolveLockedReconciliationDiscrepancy(ctx.trx, ctx.tenant, discrepancy, {
      action: REFUND_IDENTITY_VERIFIED, note, metadata: proof,
    }, ctx.clock());
    return;
  }
  const entry: AlgapayDiscrepancyHistoryEntry = {
    action: REFUND_OBSERVATION_VERIFIED, note, at: ctx.clock().toISOString(), actor_id: null,
    metadata: {
      ...proof, detection_indexes: indexes,
      candidate_detection_indexes: candidateIndexes,
      accounted_candidate_detection_indexes: accountedCandidateIndexes,
    },
  };
  await algapayTables(ctx.trx, ctx.tenant).reconciliationDiscrepancies()
    .where({ connection_id: ctx.connectionId, discrepancy_id: discrepancy.discrepancy_id })
    .update({
      history: ctx.trx.raw('?::jsonb', [JSON.stringify([...normalizeHistory(discrepancy.history), entry])]),
      updated_at: ctx.clock(),
    });
}

/** Called after correlation and a successful local outcome in the same transaction. */
async function resolveVerifiedRefundIdentity(
  ctx: MoneyExecutionContext, evidence: RefundEvidence, match: MatchedRefund,
  delegation: AlgapayInvoiceDelegationRow,
) {
  const snapshot = ctx.refundSnapshot;
  const failureSnapshot = snapshot && hasCompleteRefundSnapshotRoute(ctx, evidence, delegation) ? snapshot : undefined;
  if (evidence.status === 'failed' && !failureSnapshot && !ctx.verifiedDeferredPair) return;
  if (!match.attempt.command_id) return;
  const commandId = match.attempt.command_id;
  const settlementId = match.adjustment.source_transaction_id;
  const refundKey = refundIdentityDedupeKey(evidence.transactionId, settlementId);
  if (snapshot?.deferVerification) {
    if (evidence.status === 'failed') snapshot.matchedFailures.set(commandId, refundKey);
    snapshot.deferVerification(() => resolveVerifiedRefundIdentity(
      { ...ctx, refundSnapshot: { ...snapshot, deferVerification: undefined } }, evidence, match, delegation,
    ));
    return;
  }
  if (snapshot?.conflictingRefunds.has(refundKey)) return;
  const replay = ctx.replayRefundCommandId === commandId && ctx.replayedRefundObservations;
  const proofId = replay ? refundObservationIdentity(ctx, evidence).observationId : undefined;
  const replayed = replay ? replay.observations.map(observation => {
    const context = refundObservationContext(ctx, observation);
    return { observation, context, id: refundObservationIdentity(context, observation.evidence).observationId };
  }) : [];
  const proofIndex = replayed.findIndex(observation => observation.id === proofId);
  async function replayCoverage(metadata: Record<string, unknown>) {
    if (!replay || proofIndex < 0 || !Array.isArray(metadata.acknowledgment_replay_commands) ||
      !metadata.acknowledgment_replay_commands.includes(commandId)) return;
    const index = replayed.findIndex(item => item.id === metadata.refund_observation_id);
    if (index < 0) return;
    const { observation, context } = replayed[index];
    if (metadata.observed_status !== observation.evidence.status) return;
    const position = observation.snapshotPosition;
    if (position) {
      if (metadata.snapshot_generated_at !== position.generatedAt ||
        metadata.snapshot_high_water_sequence !== position.highWaterSequence) return;
    } else {
      if (!observation.eventId || metadata.event_id !== observation.eventId ||
        metadata.event_occurred_at !== observation.occurredAt) return;
      const sequence = await deferredSuccessEventSequence(context, observation);
      if (sequence === undefined || sequence !== metadata.event_sequence) return;
    }

    // A sibling's acknowledgment may have journaled this very reversal.
    // Its own matched failure snapshot proves only that exact observation.
    // Other conflicts still need a newer cut or a verified outcome pair.
    if (index === proofIndex && (evidence.status === 'succeeded' || ctx.verifiedDeferredPair ||
      (failureSnapshot && matchesSnapshotReversal(metadata)))) return 'covered';
    if (evidence.status !== 'succeeded') return;
    const other = observation.evidence;
    // A route-less failure from this batch cannot negate the independently
    // verified movement. Account for it using only its own recorded identity.
    if (other.status === 'failed' && !other.requestId && !other.externalReference &&
      compatibleRefundIdentity(other, { ...evidence, refundId: match.refundId })) return 'covered';
    // The provider cut can precede the journal write for an earlier archived
    // observation in this batch. Keep its sequence and provider-time floors.
    if (snapshot && replay.archived.includes(observation)) return 'archived';
  }
  const anchors = refundFinancialAnchors(evidence, match.refundId);
  const verifiedSnapshotRoute = snapshot && hasCompleteRefundSnapshotRoute(ctx, evidence, delegation);
  const matchesSnapshotReversal = (metadata: Record<string, unknown>) =>
    Boolean(verifiedSnapshotRoute && matchesRefundSnapshotReversal(metadata.refund_snapshot_reversal_identity, evidence));
  const query = () => refundIdentityDiscrepancies(ctx.trx, ctx.tenant, ctx.connectionId)
    .whereRaw("coalesce(history->-1->>'action', '') <> ?", [REFUND_IDENTITY_VERIFIED])
    .orderBy('discrepancy_id').forUpdate();
  const sourceReviews = await query().where({ original_transaction_id: settlementId });
  const observationIds = sourceReviews.flatMap(discrepancy =>
    activeRefundIdentityDetections(normalizeHistory(discrepancy.history))
      .flatMap(({ entry }) => typeof entry.metadata?.refund_observation_id === 'string' ? [entry.metadata.refund_observation_id] : []));
  const previouslyAccounted = new Set<string>();
  if (observationIds.length) {
    const { rows } = await ctx.trx.raw<{ rows: Array<{ observation: string }> }>(`
      select distinct observation
      from algapay_reconciliation_discrepancies
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(history) = 'array' then history else '[]'::jsonb end
      ) entry
      cross join lateral jsonb_array_elements_text(
        case when jsonb_typeof(entry->'metadata'->'refund_observations') = 'array'
          then entry->'metadata'->'refund_observations' else '[]'::jsonb end
      ) observation
      where tenant = ? and connection_id = ? and conflict_kind = 'identity'
        and entry->>'action' in (?, ?) and observation = any(?::text[])
    `, [ctx.tenant, ctx.connectionId, REFUND_IDENTITY_VERIFIED, REFUND_OBSERVATION_VERIFIED, observationIds]);
    for (const { observation } of rows) previouslyAccounted.add(observation);
  }
  const pendingDeferred = () => algapayTables(ctx.trx, ctx.tenant).transactionIdentities().where({
    connection_id: ctx.connectionId, original_transaction_id: settlementId,
    delegation_id: delegation.delegation_id, transaction_kind: DEFERRED_REFUND_KIND,
  }).whereRaw("metadata->'deferred_refund' IS NOT NULL")
    .whereRaw("coalesce(metadata->'deferred_refund'->>'awaiting', 'identity') <> 'flag'");
  // A held delivery newer than this proof keeps its review open, which also
  // keeps it (and its older duplicates) from being superseded below.
  const coveredThrough = Date.parse(snapshot ? snapshotCut(snapshot) : ctx.occurredAt.toISOString());
  const newerHeldSnapshots = new Set<string>();
  for (const row of await pendingDeferred()) {
    const deferred = row.metadata?.deferred_refund as DeferredRefundEvidence | undefined;
    for (const held of deferred ? deferredRefundObservations(deferred) : []) {
      const claim = refundSnapshotObservation(held.evidence, held.occurredAt, held.snapshotPosition);
      if (claim && Date.parse(snapshotCut(claim)) > coveredThrough) {
        newerHeldSnapshots.add(refundSnapshotObservationKey(claim.fingerprint, claim.highWaterSequence));
      }
    }
  }
  const accounted = new Set<string>();
  const supersededSnapshotObservations = new Set<string>();
  const verification = {
    command_id: commandId, attempt_id: match.attempt.attempt_id,
    transaction_id: sanitizeSyncDetail(evidence.transactionId, 128),
    status: evidence.status, event_id: ctx.eventId, snapshot_reversal_id: evidence.snapshotReversalId,
    snapshot_generated_at: snapshot && snapshotCut(snapshot), snapshot_high_water_sequence: snapshot?.highWaterSequence,
    allocation_id: sanitizeSyncDetail(evidence.allocationId, 128),
  };
  async function verify(
    discrepancy: AlgapayReconciliationDiscrepancyRow,
    covers: (metadata: Record<string, unknown>, replayCovered: boolean) =>
      boolean | { candidates: string[]; accountsObservation: boolean },
    collectLinks: boolean,
  ) {
    const history = normalizeHistory(discrepancy.history);
    const detections = activeRefundIdentityDetections(history);
    const indexes: number[] = [];
    const observations: string[] = [];
    const candidateIndexes: number[] = [];
    const accountedCandidateIndexes: number[] = [];
    for (const detection of detections) {
      const metadata = detection.entry.metadata ?? {};
      if (typeof metadata.snapshot_observation === 'string' && typeof metadata.snapshot_high_water_sequence === 'number' &&
        newerHeldSnapshots.has(refundSnapshotObservationKey(
          metadata.snapshot_observation, metadata.snapshot_high_water_sequence,
        ))) continue;
      const replayProof = collectLinks && discrepancy.dedupe_key === refundKey &&
        Array.isArray(metadata.refund_scope_commands) && metadata.refund_scope_commands.includes(commandId)
        ? await replayCoverage(metadata) : undefined;
      const replayCovered = replayProof === 'covered';
      const coverage = (replayCovered || evidence.status !== 'failed' || failureSnapshot) && covers(metadata, replayCovered);
      if (!coverage) continue;
      const journaledSnapshot = collectLinks && replay && verifiedSnapshotRoute &&
        typeof metadata.refund_snapshot_reversal_identity === 'string' &&
        typeof metadata.refund_observation_id === 'string' &&
        replay.snapshotConflicts.has(metadata.refund_observation_id);
      // Journal time can follow the provider cut during local replay. An
      // exact replacement still needs a newer cut. A distinct reversal in
      // the same cut only proves this command's outcome within the scope.
      const coveringReplay = replayProof === 'archived' || (journaledSnapshot && matchesSnapshotReversal(metadata))
        ? 'journaled'
        : journaledSnapshot && typeof coverage === 'object' && !coverage.accountsObservation
          ? 'distinct_reversal_in_cut' : undefined;
      if (!replayCovered && !await refundEvidenceCoversDetection(ctx, discrepancy, detection, coveringReplay)) continue;
      if (typeof coverage === 'object') {
        // Persist each command's proof against this detection. Evidence for
        // one refund can identify the observation without resolving the
        // financial uncertainty about the other commands in its scope.
        const proofs = new Map<string, { status: unknown; accountsObservation: boolean }>();
        for (const entry of history) {
          const prior = entry.metadata;
          if (entry.action !== REFUND_OBSERVATION_VERIFIED || typeof prior?.command_id !== 'string' ||
            !Array.isArray(prior.candidate_detection_indexes) || !prior.candidate_detection_indexes.includes(detection.index)) continue;
          proofs.set(prior.command_id, {
            status: prior.status,
            accountsObservation: Array.isArray(prior.accounted_candidate_detection_indexes) &&
              prior.accounted_candidate_detection_indexes.includes(detection.index),
          });
        }
        const prior = proofs.get(commandId);
        proofs.set(commandId, { status: evidence.status, accountsObservation: coverage.accountsObservation });
        const complete = coverage.candidates.every(id => proofs.has(id));
        const accountedFor = coverage.candidates.some(id => proofs.get(id)?.accountsObservation) ||
          (!requiresSnapshotReversal(metadata) && coverage.candidates.every(id => proofs.get(id)?.status === 'failed'));
        if (!complete || !accountedFor) {
          if (prior?.status !== evidence.status || prior.accountsObservation !== coverage.accountsObservation) {
            candidateIndexes.push(detection.index);
            if (coverage.accountsObservation) accountedCandidateIndexes.push(detection.index);
          }
          continue;
        }
      }
      indexes.push(detection.index);
      if (collectLinks && typeof metadata.refund_observation_id === 'string') {
        accounted.add(metadata.refund_observation_id);
        observations.push(metadata.refund_observation_id);
        if (metadata.refund_snapshot_reversal_identity) {
          const fingerprint = metadata.snapshot_observation;
          const sequence = metadata.snapshot_high_water_sequence;
          supersededSnapshotObservations.add(typeof fingerprint === 'string' && typeof sequence === 'number'
            ? refundSnapshotObservationKey(fingerprint, sequence) : metadata.refund_observation_id);
        }
      }
    }
    if (!indexes.length && !candidateIndexes.length) return;
    await recordRefundVerification(ctx, discrepancy, {
      complete: indexes.length === detections.length,
      note: 'Matched authoritative refund evidence to the original command and settlement.',
      proof: { ...verification, refund_observations: observations },
      indexes, candidateIndexes, accountedCandidateIndexes,
    });
  }

  // A verified reversal can exclude definitively failed predecessors of the
  // same entitlement. Other legs remain candidates.
  const predecessors = match.attempt.attempt_number > 1 && (verifiedSnapshotRoute
    ? sourceReviews.length > 0 : sourceReviews.some(row => row.dedupe_key === refundKey))
    ? await algapayAdjustmentTables(ctx.trx, ctx.tenant).attempts().findMany({
      adjustment_id: match.attempt.adjustment_id, leg_id: match.attempt.leg_id,
    })
    : [];
  const failedPredecessorCommands = new Set(predecessors.filter(attempt =>
    attempt.attempt_number < match.attempt.attempt_number && attempt.state === 'failed' &&
    attempt.failure_code === 'refund_failed' && attempt.resolved_at &&
    attempt.outcome_evidence?.status === 'failed' && !attempt.outcome_evidence.contradictory_success,
  ).map(attempt => attempt.command_id));

  for (const discrepancy of sourceReviews) {
    if (snapshot?.conflictingRefunds.has(discrepancy.dedupe_key)) continue;
    await verify(discrepancy, (metadata, replayCovered) => {
      const commandIds = metadata.refund_scope_commands;
      const reversalIdentity = metadata.refund_snapshot_reversal_identity;
      const matchesReversal = matchesRefundSnapshotReversal(reversalIdentity, evidence);
      const sameSnapshotReversal = Boolean(verifiedSnapshotRoute && matchesReversal);
      const differentSnapshotReversal = Boolean(evidence.snapshotReversalId && reversalIdentity && !matchesReversal);
      const contextualIdentity = requiresSnapshotReversal(metadata) || differentSnapshotReversal;
      if (!Array.isArray(commandIds)) {
        // Bound and historical reviews carry the canonical reversal identity.
        return (sameSnapshotReversal || (!contextualIdentity && discrepancy.transaction_id === evidence.transactionId)) &&
          (!metadata.refund_bound_command || metadata.refund_bound_command === commandId);
      }
      if (!commandIds.includes(commandId)) return false;
      const observed = metadata.refund_financial_anchors;
      const matchesObservedAnchor = Array.isArray(observed) ? observed.some(anchor => anchors.includes(anchor)) :
        [[metadata.observed_transaction_id, evidence.transactionId], [metadata.observed_allocation_id, evidence.allocationId],
          [metadata.observed_refund_id, match.refundId]].some(([observedId, verifiedId]) =>
          observedId === verifiedId && observedId !== '[REDACTED]');
      const accountedElsewhere = typeof metadata.refund_observation_id === 'string' &&
        previouslyAccounted.has(metadata.refund_observation_id);
      const exact = discrepancy.dedupe_key === refundKey &&
        (discrepancy.transaction_id === evidence.transactionId ||
          (discrepancy.transaction_id === null && matchesObservedAnchor));
      const candidates = exact || sameSnapshotReversal
        ? commandIds.filter(id => !failedPredecessorCommands.has(id)) : commandIds;
      if (replayCovered) return candidates.length === 1 || { candidates, accountsObservation: true };
      // For a dual-ID conflict, an outcome for another reversal can count
      // toward command coverage but cannot explain the original observation.
      const accountsObservation = contextualIdentity ? sameSnapshotReversal || accountedElsewhere
        : exact || matchesObservedAnchor || accountedElsewhere;
      if (!contextualIdentity && evidence.status === 'failed' && failureSnapshot && candidates.every(candidateId => {
        const key = failureSnapshot.matchedFailures.get(candidateId);
        return key !== undefined && !failureSnapshot.conflictingRefunds.has(key);
      })) return true;
      if (candidates.length > 1) {
        return { candidates, accountsObservation };
      }
      if (contextualIdentity) return accountsObservation;
      if (evidence.status === 'failed') return false;
      // Older paired reviews did not store the observed financial anchors.
      return accountsObservation || (discrepancy.dedupe_key === refundKey && !Array.isArray(observed));
    }, true);
  }

  if (supersededSnapshotObservations.size) {
    for (const row of await pendingDeferred()) {
      const deferred = row.metadata?.deferred_refund as DeferredRefundEvidence | undefined;
      if (!deferred) continue;
      const active = deferredRefundObservations(deferred);
      const superseded = active.filter(observation => {
        const context = refundObservationContext(ctx, observation);
        const { snapshotObservation, observationId } = refundObservationIdentity(context, observation.evidence);
        return supersededSnapshotObservations.has(observationId) || Boolean(snapshotObservation &&
          supersededSnapshotObservations.has(refundSnapshotObservationKey(
            snapshotObservation.fingerprint, snapshotObservation.highWaterSequence,
          )));
      });
      await archiveRefundObservations(ctx, row, active.filter(item => !superseded.includes(item)),
        superseded.map(item => ({ ...item, reconcileBySnapshotReversal: true })));
    }
  }

  if (!accounted.size) return;
  // A linked observation is excluded from another settlement only if every
  // local candidate was provably unsent when the connection was fenced.
  const linked = await query().whereNot('original_transaction_id', settlementId).whereRaw(
    `exists (select 1 from jsonb_array_elements(
      case when jsonb_typeof(history) = 'array' then history else '[]'::jsonb end
    ) entry where entry->'metadata'->>'refund_observation_id' = any(?::text[]))`,
    [[...accounted]],
  );
  for (const discrepancy of linked) {
    if (snapshot?.conflictingRefunds.has(discrepancy.dedupe_key)) continue;
    await verify(discrepancy, metadata =>
      typeof metadata.refund_observation_id === 'string' && accounted.has(metadata.refund_observation_id) &&
      Array.isArray(metadata.refund_scope_commands) && metadata.refund_scope_commands.length === 0 &&
      Array.isArray(metadata.refund_unsent_commands) && metadata.refund_unsent_commands.length > 0, false);
  }
}

// ── Shared Transaction & Delegation Helpers ──────────────────────────────────

async function sumInvoicePaymentsInTx(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<number> {
  const row = await tenantDb(trx, tenant)
    .table('invoice_payments')
    .where({ invoice_id: invoiceId })
    .sum('amount as total')
    .first();
  return Number.parseInt(String(row?.total ?? '0'), 10) || 0;
}

async function loadLockedInvoiceInTx(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<TargetInvoiceRow | null> {
  const row = await tenantDb(trx, tenant)
    .table('invoices')
    .where({ invoice_id: invoiceId })
    .forUpdate()
    .first<TargetInvoiceRow | undefined>(
      'invoice_id',
      'client_id',
      'status',
      'total_amount',
      'credit_applied',
      'currency_code',
    );
  return row ?? null;
}

type DelegationResolutionResult =
  | { ok: true; delegation: AlgapayInvoiceDelegationRow; code?: never; detail?: never }
  | { ok: false; delegation?: never; code: string; detail: string };

async function resolveDelegationForMoneyEvent(
  ctx: MoneyExecutionContext,
  requestId: string | null,
  externalReference: string | null,
  allowRetiredRequest = false,
): Promise<DelegationResolutionResult> {
  const delegations = await ctx.tx.listDelegationsByConnection(ctx.tenant, ctx.connectionId);

  const expectedRefsFor = (d: AlgapayInvoiceDelegationRow): Set<string> => {
    const refs = new Set<string>();
    if (ctx.externalReferenceResolver) {
      refs.add(ctx.externalReferenceResolver(d));
    }
    refs.add(d.invoice_id);
    refs.add(d.delegation_id);
    return refs;
  };

  const byRequestId = requestId
    ? delegations.filter((d) => d.remote_request_id === requestId ||
        (allowRetiredRequest && d.coordination_state?.repayment_retired_request_ids?.includes(requestId)))
    : [];
  const byExternalRef = externalReference
    ? delegations.filter((d) => expectedRefsFor(d).has(externalReference))
    : [];

  if (byRequestId.length > 1 || byExternalRef.length > 1) {
    return {
      ok: false,
      code: 'ambiguous_delegation_identity',
      detail: 'Multiple local delegations matched the incoming money event identity.',
    };
  }

  const reqMatch = byRequestId[0] ?? null;
  const refMatch = byExternalRef[0] ?? null;

  if (reqMatch && refMatch && reqMatch.delegation_id !== refMatch.delegation_id) {
    return {
      ok: false,
      code: 'delegation_identity_conflict',
      detail: `request_id "${requestId}" and external_reference "${externalReference}" matched different local delegations.`,
    };
  }

  if (reqMatch && externalReference && ctx.externalReferenceResolver) {
    const expected = expectedRefsFor(reqMatch);
    if (!expected.has(externalReference)) {
      return {
        ok: false,
        code: 'delegation_external_reference_mismatch',
        detail: `external_reference "${externalReference}" does not match delegation pinned to request_id "${requestId}".`,
      };
    }
  }

  if (!reqMatch && refMatch && requestId && refMatch.remote_request_id && refMatch.remote_request_id !== requestId) {
    return {
      ok: false,
      code: 'delegation_request_id_mismatch',
      detail: `request_id "${requestId}" disagrees with pinned remote_request_id "${refMatch.remote_request_id}".`,
    };
  }

  const matched = reqMatch ?? refMatch;
  if (!matched) {
    return {
      ok: false,
      code: 'unknown_delegation_identity',
      detail: `No local delegation matched request_id "${requestId ?? 'none'}" / external_reference "${externalReference ?? 'none'}".`,
    };
  }

  return { ok: true, delegation: matched };
}

async function doesAlgaPayOwnReceiptsInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  delegationId: string,
): Promise<boolean> {
  const deliveryRow = await algapayTables(trx, tenant)
    .deliveryRecords()
    .where({
      connection_id: connectionId,
      delegation_id: delegationId,
      communication_kind: 'receipt',
    })
    .first('owner');
  if (deliveryRow) {
    return deliveryRow.owner === 'algapay';
  }

  const publishCmd = await algapayTables(trx, tenant)
    .commandOutbox()
    .where({
      connection_id: connectionId,
      delegation_id: delegationId,
      operation: 'payment_request.publish',
    })
    .orderBy('created_at', 'desc')
    .first('payload');
  const delivery = (publishCmd?.payload as { delivery?: { receipts?: string } } | null)?.delivery;
  return delivery?.receipts === 'algapay';
}

async function insertFeeRecordIdempotentlyInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  input: {
    transactionId: string;
    originalTransactionId?: string | null;
    feeKind: AlgapayFeeKind;
    invoiceId?: string | null;
    delegationId?: string | null;
    amountMinor: number;
    currencyCode: string;
    method?: string | null;
    occurredAt: Date;
    sourceEventId: string | null;
    now: Date;
  },
): Promise<boolean> {
  if (!Number.isFinite(input.amountMinor) || input.amountMinor <= 0) {
    return false;
  }
  const [inserted] = await algapayTables(trx, tenant)
    .feeRecords()
    .insert({
      tenant,
      connection_id: connectionId,
      transaction_id: input.transactionId,
      original_transaction_id: input.originalTransactionId ?? null,
      fee_kind: input.feeKind,
      invoice_id: input.invoiceId ?? null,
      delegation_id: input.delegationId ?? null,
      amount_minor: Math.round(input.amountMinor),
      currency_code: input.currencyCode.trim().toUpperCase(),
      method: input.method ?? null,
      occurred_at: input.occurredAt,
      source_event_id: input.sourceEventId,
      created_at: input.now,
      updated_at: input.now,
    } as never)
    .onConflict(['tenant', 'connection_id', 'transaction_id', 'fee_kind'])
    .ignore()
    .returning('fee_id');
  return Boolean(inserted);
}

async function resolveAttemptReservationInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  delegationId: string,
  attemptId: string | null | undefined,
  nextStatus: 'resolved' | 'released',
  now: Date,
): Promise<void> {
  let query = algapayTables(trx, tenant)
    .attemptReservations()
    .where({ connection_id: connectionId, delegation_id: delegationId })
    .whereIn('status', ['reserved', 'confirmed']);
  if (attemptId) {
    query = query.where({ attempt_ref: attemptId });
  }
  await query.update({
    status: nextStatus,
    resolved_at: now,
    updated_at: now,
  } as never);
}

async function findTransactionIdentityInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  transactionId: string,
): Promise<AlgapayTransactionIdentityRow | null> {
  const row = await algapayTables(trx, tenant)
    .transactionIdentities()
    .where({ connection_id: connectionId, transaction_id: transactionId })
    .forUpdate()
    .first();
  return (row as AlgapayTransactionIdentityRow | undefined) ?? null;
}

async function findAllocationIdentityInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  allocationId: string,
): Promise<AlgapayAllocationIdentityRow | null> {
  const row = await algapayTables(trx, tenant)
    .allocationIdentities()
    .where({ connection_id: connectionId, allocation_id: allocationId })
    .forUpdate()
    .first();
  return (row as AlgapayAllocationIdentityRow | undefined) ?? null;
}

async function sumAppliedReversalsForOriginalInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  originalTransactionId: string,
): Promise<number> {
  const row = await algapayTables(trx, tenant)
    .transactionIdentities()
    .where({
      connection_id: connectionId,
      original_transaction_id: originalTransactionId,
    })
    .whereIn('transaction_kind', [...REVERSAL_TRANSACTION_KINDS])
    .whereNotNull('applied_at')
    .sum('amount_minor as total')
    .first<{ total?: string | number | null }>();
  return Number.parseInt(String(row?.total ?? '0'), 10) || 0;
}

async function findOriginalAlgaPaymentIdInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  originalTransactionId: string,
): Promise<string | null> {
  const alloc = await algapayTables(trx, tenant)
    .allocationIdentities()
    .where({ connection_id: connectionId, transaction_id: originalTransactionId })
    .whereNotNull('alga_payment_id')
    .first('alga_payment_id');
  return (alloc?.alga_payment_id as string | undefined) ?? null;
}

/**
 * Everything already committed against one settlement: posted reversals, refund
 * credit (issued or reserved, even if spent) and refund entitlements still
 * outstanding. A linked cash reversal and its offset count once.
 */
async function sumSourceCommitmentsInTx(
  ctx: MoneyExecutionContext,
  originalTransactionId: string,
  postedReversalMinor: number,
  current: { legId?: string; latePaidLegId?: string; commandId?: string },
): Promise<number> {
  const pay = algapayTables(ctx.trx, ctx.tenant);
  const ledger = algapayAdjustmentTables(ctx.trx, ctx.tenant);
  const source = { connection_id: ctx.connectionId };
  let total = postedReversalMinor;

  const adjustments = await ledger.adjustments().findMany({ ...source, source_transaction_id: originalTransactionId });
  for (const { adjustment_id } of adjustments) {
    const [legs, attempts, effects] = await Promise.all([
      ledger.legs().findMany({ adjustment_id }), ledger.attempts().findMany({ adjustment_id }),
      ledger.effects().findMany({ adjustment_id }),
    ]);
    // Count each entitlement once, at the live end of its replacement chain.
    for (const leg of legs) {
      // A succeeded cash leg is already among the posted reversals.
      if (leg.state === 'replaced' || leg.leg_id === current.legId ||
        (leg.kind === 'cash' && leg.state === 'succeeded')) continue;
      const chain = new Set<string>();
      for (let link: typeof leg | undefined = leg; link && !chain.has(link.leg_id);
        link = legs.find(row => row.leg_id === link!.replaces_leg_id)) chain.add(link.leg_id);
      const latest = attempts.filter(row => row.leg_id === leg.leg_id)
        .sort((a, b) => b.attempt_number - a.attempt_number)[0];
      const issued = effects.some(row => row.leg_id === leg.leg_id && row.effect_kind === 'credit_issuance');
      if (issued || isEntitlementOutstanding({
        released: Boolean(latest?.outcome_evidence?.release),
        // The late success being posted is not yet recorded on its attempt.
        paid: Boolean(current.latePaidLegId && chain.has(current.latePaidLegId)) ||
          attempts.some(row => chain.has(row.leg_id) && row.outcome_evidence?.contradictory_success),
        cashUncertain: leg.kind === 'cash' && (latest?.state === 'unknown' || latest?.state === 'processing'),
      })) total += Number(leg.reserved_minor);
    }
  }

  const reconciled = buildReconciledRefundIndex(await pay.transactionIdentities()
    .where({ ...source, original_transaction_id: originalTransactionId }));
  const commands = await pay.commandOutbox()
    .where({ ...source, operation: 'refund.create' })
    .whereRaw("payload->>'original_transaction_id' = ?", [originalTransactionId]);
  for (const command of commands) {
    if (command.command_id === current.commandId || !isRefundCommandAwaitingIngestion(command, reconciled)) continue;
    if (await ledger.attempts().findOne({ ...source, command_id: command.command_id })) continue;
    total += parseMinorAmount(command.payload.amount as number) ?? 0;
  }
  return total;
}

/** Opens (once) the review item that holds collection for a refund Alga did not ask for. */
async function recordExternalRefundReviewInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  input: Pick<RecordDiscrepancyInput,
    'delegationId' | 'invoiceId' | 'eventId' | 'allocationId' | 'originalTransactionId'>
    & { transactionId: string; actualAmountMinor: number; actualCurrency: string },
  now: Date,
): Promise<void> {
  const amount = minorUnitsToPlainDecimalText(input.actualAmountMinor, 'en-US', input.actualCurrency);
  await recordReconciliationDiscrepancyInTx(trx, tenant, connectionId, {
    ...input,
    dedupeKey: externalRefundDedupeKey(input.transactionId),
    conflictKind: EXTERNAL_REFUND_CONFLICT_KIND,
    detail: `Refund made outside Alga: ${amount} ${input.actualCurrency} was returned and `
      + 'posted as a payment reversal. No price reduction or credit was applied, and collection on this invoice is on hold. '
      + 'Decide whether the client still owes this amount, correct the invoice or add credit if not, then resolve this item to release the hold.',
    historyAction: 'external_refund_detected',
  }, now);
}

/**
 * Settles provisional ownership once a legacy refund command learns its outcome.
 * Refunds it claimed but did not cause become external; the refund it did cause
 * stops being held. `acknowledgedTransactionId` is null when AlgaPay rejected it.
 */
export async function reconcileLegacyRefundClaimsInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  commandId: string,
  acknowledgedTransactionId: string | null,
  now: Date,
): Promise<void> {
  const pay = algapayTables(trx, tenant);
  const claimed = await pay.transactionIdentities().where({ connection_id: connectionId })
    .whereRaw("metadata->>'legacy_refund_command_id' = ?", [commandId]);
  for (const txn of claimed) {
    if (txn.transaction_id === acknowledgedTransactionId) continue;
    const allocation = await pay.allocationIdentities()
      .where({ connection_id: connectionId, transaction_id: txn.transaction_id }).first();
    await recordExternalRefundReviewInTx(trx, tenant, connectionId, {
      delegationId: txn.delegation_id,
      invoiceId: allocation?.invoice_id ?? null,
      transactionId: txn.transaction_id,
      allocationId: allocation?.allocation_id ?? null,
      originalTransactionId: txn.original_transaction_id,
      actualAmountMinor: Number(txn.amount_minor),
      actualCurrency: txn.currency_code,
    }, now);
  }
  if (acknowledgedTransactionId) {
    // A lookalike that arrived after the claimed one may be the command's own refund.
    await resolveReconciliationDiscrepancyByDedupeKeyInTx(trx, tenant, connectionId,
      externalRefundDedupeKey(acknowledgedTransactionId),
      { action: 'matched_refund_command', note: 'AlgaPay confirmed that this refund was requested in Alga.' }, now);
  }
}

async function resolveRootKnex(rootKnex?: Knex): Promise<Knex> {
  if (rootKnex) return rootKnex;
  return getConnection();
}

function recordBothDiscrepancies(
  ctx: MoneyExecutionContext,
  input: RecordDiscrepancyInput,
  entityRef = input.transactionId ?? input.delegationId ?? input.dedupeKey,
): Promise<{ row: AlgapayReconciliationDiscrepancyRow; created: boolean }> {
  if (ctx.recordSnapshotDiscrepancy) {
    ctx.recordSnapshotDiscrepancy({
      code: input.conflictKind,
      entityType: input.delegationId ? 'delegation' : 'snapshot',
      entityRef,
      detail: input.detail,
    });
  }
  return recordReconciliationDiscrepancyInTx(ctx.trx, ctx.tenant, ctx.connectionId, input, ctx.clock());
}

// ── 1. payment.processing ────────────────────────────────────────────────────

async function applyPaymentProcessing(
  ctx: MoneyExecutionContext,
  input: {
    requestId: string | null;
    externalReference: string | null;
    paymentId: string;
    transactionId: string;
    allocationId: string;
    attemptId: string | null;
    method: string;
    amount: number;
    feeAmount: number;
    currency: string;
  },
): Promise<AlgaPayEventHandlerOutcome> {
  const now = ctx.clock();
  const nowIso = now.toISOString();
  const currency = input.currency.trim().toUpperCase();

  const resolved = await resolveDelegationForMoneyEvent(ctx, input.requestId, input.externalReference, true);
  if (resolved.ok && resolved.delegation.coordination_state?.repayment_manual_request_revision &&
      input.requestId !== resolved.delegation.remote_request_id) {
    return { status: 'ignored' };
  }
  if (!resolved.ok) {
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `identity:${input.transactionId}`,
      conflictKind: 'identity',
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
      detail: resolved.detail,
      historyMetadata: { code: resolved.code, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: resolved.code, detail: resolved.detail };
  }

  const delegation = resolved.delegation;
  const existingTxn = await findTransactionIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.transactionId,
  );
  const existingAlloc = await findAllocationIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.allocationId,
  );

  // If the transaction or allocation was already settled/applied or quarantined
  // (e.g. reordered processing event after succeeded/failed), never regress state.
  if (
    existingTxn?.applied_at ||
    existingAlloc?.applied_at ||
    existingTxn?.transaction_kind === 'payment_quarantined'
  ) {
    return { status: 'applied' };
  }

  // Upsert pending transaction identity (`applied_at = null` — never settles receivables).
  if (!existingTxn) {
    await algapayTables(ctx.trx, ctx.tenant)
      .transactionIdentities()
      .insert({
        tenant: ctx.tenant,
        connection_id: ctx.connectionId,
        transaction_id: input.transactionId,
        delegation_id: delegation.delegation_id,
        original_transaction_id: null,
        transaction_kind: 'payment_processing',
        amount_minor: input.amount,
        currency_code: currency,
        first_event_id: ctx.eventId,
        applied_at: null,
        metadata: JSON.stringify({
          payment_id: input.paymentId,
          attempt_id: input.attemptId,
          method: input.method,
          fee_amount_minor: input.feeAmount,
          status: 'processing',
        }),
        created_at: now,
        updated_at: now,
      } as never);
  }

  if (!existingAlloc) {
    await algapayTables(ctx.trx, ctx.tenant)
      .allocationIdentities()
      .insert({
        tenant: ctx.tenant,
        connection_id: ctx.connectionId,
        allocation_id: input.allocationId,
        transaction_id: input.transactionId,
        invoice_id: delegation.invoice_id,
        amount_minor: input.amount,
        currency_code: currency,
        applied_at: null,
        created_at: now,
        updated_at: now,
      } as never);
  }

  const prevCoord = normalizeCoordinationState(delegation.coordination_state);
  await ctx.tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegation.delegation_id, {
    state: 'collection_pending',
    coordination_state: {
      ...prevCoord,
      pending_payment: {
        payment_id: input.paymentId,
        transaction_id: input.transactionId,
        allocation_id: input.allocationId,
        attempt_id: input.attemptId,
        method: input.method,
        amount_minor: input.amount,
        currency,
        started_at: ctx.occurredAt.toISOString(),
      },
      last_reconciled_at: nowIso,
    },
  });

  return { status: 'applied' };
}

// ── 2. payment.succeeded ─────────────────────────────────────────────────────

async function applyPaymentSucceeded(
  ctx: MoneyExecutionContext,
  input: {
    requestId: string | null;
    externalReference: string | null;
    paymentId: string;
    transactionId: string;
    allocationId: string;
    attemptId: string | null;
    method: string;
    amount: number;
    feeAmount: number;
    currency: string;
  },
): Promise<AlgaPayEventHandlerOutcome> {
  const now = ctx.clock();
  const nowIso = now.toISOString();
  const currency = input.currency.trim().toUpperCase();

  const resolved = await resolveDelegationForMoneyEvent(ctx, input.requestId, input.externalReference, true);
  if (!resolved.ok) {
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `identity:${input.transactionId}`,
      conflictKind: 'identity',
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
      detail: resolved.detail,
      historyMetadata: { code: resolved.code, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: resolved.code, detail: resolved.detail };
  }

  const delegation = resolved.delegation;
  const existingTxn = await findTransactionIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.transactionId,
  );
  const existingAlloc = await findAllocationIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.allocationId,
  );

  const unverifiedRepaymentRequest = Boolean(delegation.coordination_state?.repayment_manual_request_revision &&
    input.requestId !== delegation.remote_request_id);

  // Detect conflicting identity reuse before deduping.
  if (existingTxn) {
    const existingAmt = parseMinorAmount(existingTxn.amount_minor);
    const existingCurr = String(existingTxn.currency_code ?? '').toUpperCase();
    if (
      (existingAmt !== null && existingAmt !== input.amount) ||
      (existingCurr && existingCurr !== currency) ||
      (existingTxn.delegation_id && existingTxn.delegation_id !== delegation.delegation_id)
    ) {
      const detail = `Duplicate transaction_id "${input.transactionId}" conflicted with previously recorded amount/currency/delegation.`;
      await recordBothDiscrepancies(ctx, {
        dedupeKey: `identity_conflict:${input.transactionId}`,
        conflictKind: 'identity',
        delegationId: delegation.delegation_id,
        invoiceId: delegation.invoice_id,
        eventId: ctx.eventId,
        transactionId: input.transactionId,
        allocationId: input.allocationId,
        expectedAmountMinor: existingAmt,
        actualAmountMinor: input.amount,
        expectedCurrency: existingCurr || null,
        actualCurrency: currency,
        detail,
        historyMetadata: { event_id: ctx.eventId },
      });
      return { status: 'quarantined', discrepancyCode: 'transaction_identity_conflict', detail };
    }
  }

  if (existingAlloc) {
    const existingAmt = parseMinorAmount(existingAlloc.amount_minor);
    const existingCurr = String(existingAlloc.currency_code ?? '').toUpperCase();
    if (
      (existingAmt !== null && existingAmt !== input.amount) ||
      (existingCurr && existingCurr !== currency) ||
      existingAlloc.invoice_id !== delegation.invoice_id ||
      existingAlloc.transaction_id !== input.transactionId
    ) {
      const detail = `Duplicate allocation_id "${input.allocationId}" conflicted with previously recorded invoice/transaction/amount.`;
      await recordBothDiscrepancies(ctx, {
        dedupeKey: `allocation_conflict:${input.allocationId}`,
        conflictKind: 'identity',
        delegationId: delegation.delegation_id,
        invoiceId: delegation.invoice_id,
        eventId: ctx.eventId,
        transactionId: input.transactionId,
        allocationId: input.allocationId,
        expectedAmountMinor: existingAmt,
        actualAmountMinor: input.amount,
        expectedCurrency: existingCurr || null,
        actualCurrency: currency,
        detail,
        historyMetadata: { event_id: ctx.eventId },
      });
      return { status: 'quarantined', discrepancyCode: 'allocation_identity_conflict', detail };
    }
  }

  // Strict cross-event & event+snapshot deduplication: already applied -> clean idempotent no-op.
  if (existingTxn?.applied_at || existingAlloc?.applied_at) {
    // Ensure processing fee is recorded idempotently if an earlier path missed it (no-op when present).
    if (input.feeAmount > 0) {
      await insertFeeRecordIdempotentlyInTx(ctx.trx, ctx.tenant, ctx.connectionId, {
        transactionId: input.transactionId,
        feeKind: 'processing',
        invoiceId: delegation.invoice_id,
        delegationId: delegation.delegation_id,
        amountMinor: input.feeAmount,
        currencyCode: currency,
        method: input.method,
        occurredAt: ctx.occurredAt,
        sourceEventId: ctx.eventId,
        now,
      });
    }
    return { status: 'applied' };
  }

  const invoice = await loadLockedInvoiceInTx(ctx.trx, ctx.tenant, delegation.invoice_id);
  if (!invoice) {
    const detail = `Target invoice "${delegation.invoice_id}" for delegation "${delegation.delegation_id}" was not found.`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `missing_invoice:${input.transactionId}`,
      conflictKind: 'identity',
      delegationId: delegation.delegation_id,
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
      detail,
      historyMetadata: { event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: 'invoice_not_found', detail };
  }

  // Validate currency before touching AR (never insert wrong-currency integer money into AR).
  const invoiceCurrency = (invoice.currency_code || '').trim().toUpperCase();
  if (!invoiceCurrency || invoiceCurrency !== currency) {
    const quarantineMeta = {
      ...(existingTxn?.metadata && typeof existingTxn.metadata === 'object'
        ? (existingTxn.metadata as Record<string, unknown>)
        : {}),
      payment_id: input.paymentId,
      method: input.method,
      quarantine_reason: 'currency_mismatch',
    };
    if (existingTxn) {
      await algapayTables(ctx.trx, ctx.tenant)
        .transactionIdentities()
        .where({ connection_id: ctx.connectionId, transaction_id: input.transactionId })
        .update({
          transaction_kind: 'payment_quarantined',
          metadata: JSON.stringify(quarantineMeta),
          updated_at: now,
        } as never);
    } else {
      await algapayTables(ctx.trx, ctx.tenant)
        .transactionIdentities()
        .insert({
          tenant: ctx.tenant,
          connection_id: ctx.connectionId,
          transaction_id: input.transactionId,
          delegation_id: delegation.delegation_id,
          original_transaction_id: null,
          transaction_kind: 'payment_quarantined',
          amount_minor: input.amount,
          currency_code: currency,
          first_event_id: ctx.eventId,
          applied_at: null,
          metadata: JSON.stringify(quarantineMeta),
          created_at: now,
          updated_at: now,
        } as never);
    }
    if (!existingAlloc) {
      await algapayTables(ctx.trx, ctx.tenant)
        .allocationIdentities()
        .insert({
          tenant: ctx.tenant,
          connection_id: ctx.connectionId,
          allocation_id: input.allocationId,
          transaction_id: input.transactionId,
          invoice_id: delegation.invoice_id,
          amount_minor: input.amount,
          currency_code: currency,
          applied_at: null,
          created_at: now,
          updated_at: now,
        } as never);
    }

    const detail = `Currency mismatch on payment ${input.paymentId}: invoice expects ${invoiceCurrency || 'unset'}, AlgaPay settled ${currency}.`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `currency:${input.transactionId}`,
      conflictKind: 'currency',
      delegationId: delegation.delegation_id,
      invoiceId: invoice.invoice_id,
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      actualAmountMinor: input.amount,
      expectedCurrency: invoiceCurrency || null,
      actualCurrency: currency,
      detail,
      historyMetadata: { event_id: ctx.eventId, payment_id: input.paymentId },
    });

    const paidNow = await sumInvoicePaymentsInTx(ctx.trx, ctx.tenant, invoice.invoice_id);
    const nextDelegationState =
      delegation.state === 'collection_pending'
        ? paidNow > 0
          ? 'partially_paid'
          : 'open'
        : undefined;
    const prevCoord = normalizeCoordinationState(delegation.coordination_state);
    await ctx.tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegation.delegation_id, {
      ...(nextDelegationState ? { state: nextDelegationState } : {}),
      coordination_state: {
        ...prevCoord,
        pending_payment: null,
        pending_action: 'reconciliation_required',
        reconciliation_required: true,
        blocked_reason: 'currency_mismatch',
        last_reconciled_at: nowIso,
      },
    });
    return { status: 'quarantined', discrepancyCode: 'currency_mismatch', detail };
  }

  // Compute live pre-payment balance to detect non-payable, already-settled, or overpayment conflicts.
  const totalAmount = Number(invoice.total_amount ?? 0);
  const creditApplied = Number(invoice.credit_applied ?? 0);
  const paidBefore = await sumInvoicePaymentsInTx(ctx.trx, ctx.tenant, invoice.invoice_id);
  const balanceDueBefore = computeBalanceDue({
    totalAmount,
    creditApplied,
    totalPaid: paidBefore,
  });

  const nonPayable = isNonPayableInvoiceStatus(invoice.status);
  const alreadySettled = !nonPayable && balanceDueBefore <= 0;
  const isOverpayment = !nonPayable && balanceDueBefore > 0 && input.amount > balanceDueBefore;
  const hasBalanceConflict = nonPayable || alreadySettled || isOverpayment || unverifiedRepaymentRequest;

  const algapayOwnsReceipts = await doesAlgaPayOwnReceiptsInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    delegation.delegation_id,
  );

  // Completed external payments are ALWAYS recorded through the single AR door,
  // even when they create a conflict (non-payable, already settled, or overpaid).
  const recorded = await recordExternalPayment(ctx.trx, ctx.tenant, {
    invoiceId: invoice.invoice_id,
    amount: input.amount,
    provider: ALGAPAY_PROVIDER,
    referenceNumber: input.transactionId,
    currency,
    paymentDate: ctx.occurredAt,
    notes: `AlgaPay ${input.method} payment (${input.paymentId})`,
    allowNonPayableInvoice: true,
    skipAlgaPayDelegationGuard: true,
    deferPostCommitEffects: true,
    gatewayTransactionId: input.transactionId,
    // Omit `source` when AlgaPay already owns receipts so PaymentConfirmationSubscriber
    // does not send a duplicate receipt email; use 'online_payment' otherwise.
    ...(algapayOwnsReceipts ? {} : { source: 'online_payment' as const }),
    paymentMetadata: {
      origin: ALGAPAY_PROVIDER,
      algapay_connection_id: ctx.connectionId,
      algapay_delegation_id: delegation.delegation_id,
      algapay_payment_id: input.paymentId,
      algapay_transaction_id: input.transactionId,
      algapay_allocation_id: input.allocationId,
      algapay_method: input.method,
      ...(input.attemptId ? { algapay_attempt_id: input.attemptId } : {}),
    },
    transactionDescription: `AlgaPay ${input.method} payment - ${input.transactionId}`,
    transactionMetadata: {
      origin: ALGAPAY_PROVIDER,
      algapay_connection_id: ctx.connectionId,
      algapay_delegation_id: delegation.delegation_id,
      algapay_payment_id: input.paymentId,
      algapay_transaction_id: input.transactionId,
      algapay_allocation_id: input.allocationId,
      algapay_method: input.method,
      gross_amount_minor: input.amount,
      fee_amount_minor: input.feeAmount,
      ...(input.attemptId ? { algapay_attempt_id: input.attemptId } : {}),
      ...(hasBalanceConflict ? { conflict_recorded: true, invoice_status_at_posting: invoice.status } : {}),
    },
  });

  if (!recorded.success || !recorded.paymentId) {
    throw new Error(
      `[AlgaPayMoneyPosting] Failed to record settled payment ${input.transactionId}: ${recorded.error ?? 'unknown error'}`,
    );
  }

  const outstandingRepayment = delegation.coordination_state?.repayment_outstanding_minor;
  const repaymentPaid = delegation.coordination_state?.repayment_manual_request_revision &&
    input.requestId === delegation.remote_request_id ? Math.min(outstandingRepayment ?? 0, input.amount) : 0;

  // Persist/stamp transaction and allocation identities atomically in the same transaction.
  const txnMeta = {
    payment_id: input.paymentId,
    attempt_id: input.attemptId,
    method: input.method,
    fee_amount_minor: input.feeAmount,
    status: 'succeeded',
    request_id: input.requestId,
    ...(repaymentPaid ? { repayment_principal_minor: repaymentPaid } : {}),
    alga_payment_id: recorded.paymentId,
  };
  if (existingTxn) {
    await algapayTables(ctx.trx, ctx.tenant)
      .transactionIdentities()
      .where({ connection_id: ctx.connectionId, transaction_id: input.transactionId })
      .update({
        transaction_kind: 'payment',
        applied_at: now,
        metadata: JSON.stringify(txnMeta),
        updated_at: now,
      } as never);
  } else {
    await algapayTables(ctx.trx, ctx.tenant)
      .transactionIdentities()
      .insert({
        tenant: ctx.tenant,
        connection_id: ctx.connectionId,
        transaction_id: input.transactionId,
        delegation_id: delegation.delegation_id,
        original_transaction_id: null,
        transaction_kind: 'payment',
        amount_minor: input.amount,
        currency_code: currency,
        first_event_id: ctx.eventId,
        applied_at: now,
        metadata: JSON.stringify(txnMeta),
        created_at: now,
        updated_at: now,
      } as never);
  }

  if (existingAlloc) {
    await algapayTables(ctx.trx, ctx.tenant)
      .allocationIdentities()
      .where({ connection_id: ctx.connectionId, allocation_id: input.allocationId })
      .update({
        applied_at: now,
        alga_payment_id: recorded.paymentId,
        updated_at: now,
      } as never);
  } else {
    await algapayTables(ctx.trx, ctx.tenant)
      .allocationIdentities()
      .insert({
        tenant: ctx.tenant,
        connection_id: ctx.connectionId,
        allocation_id: input.allocationId,
        transaction_id: input.transactionId,
        invoice_id: invoice.invoice_id,
        amount_minor: input.amount,
        currency_code: currency,
        applied_at: now,
        alga_payment_id: recorded.paymentId,
        created_at: now,
        updated_at: now,
      } as never);
  }

  // Record processing fee separately (never netted from gross invoice_payments.amount).
  if (input.feeAmount > 0) {
    await insertFeeRecordIdempotentlyInTx(ctx.trx, ctx.tenant, ctx.connectionId, {
      transactionId: input.transactionId,
      feeKind: 'processing',
      invoiceId: invoice.invoice_id,
      delegationId: delegation.delegation_id,
      amountMinor: input.feeAmount,
      currencyCode: currency,
      method: input.method,
      occurredAt: ctx.occurredAt,
      sourceEventId: ctx.eventId,
      now,
    });
  }

  // Resolve active attempt reservation matching this attempt/delegation.
  await resolveAttemptReservationInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    delegation.delegation_id,
    input.attemptId,
    'resolved',
    now,
  );

  // Quarantine conflict discrepancy when settled payment conflicts with local invoice state.
  let conflictKind: AlgapayDiscrepancyConflictKind | null = null;
  if (unverifiedRepaymentRequest) {
    conflictKind = 'identity';
  } else if (nonPayable) {
    conflictKind = 'non_payable_invoice';
  } else if (isOverpayment) {
    conflictKind = 'overpayment';
  } else if (alreadySettled) {
    conflictKind = 'balance';
  }

  if (conflictKind) {
    const detail = unverifiedRepaymentRequest
      ? 'Completed AlgaPay payment without the current repayment request identity requires reconciliation.'
      : nonPayable
      ? `Completed AlgaPay payment ${input.paymentId} (${input.amount} ${currency}) was recorded against non-payable invoice (${invoice.status}); manual review required.`
      : isOverpayment
        ? `Completed AlgaPay payment ${input.paymentId} (${input.amount} ${currency}) exceeded invoice balance due (${balanceDueBefore} ${currency}).`
        : `Completed AlgaPay payment ${input.paymentId} (${input.amount} ${currency}) arrived after invoice was already settled (balance due ${balanceDueBefore} ${currency}).`;

    await recordBothDiscrepancies(ctx, {
      dedupeKey: `${conflictKind}:${input.transactionId}`,
      conflictKind,
      delegationId: delegation.delegation_id,
      invoiceId: invoice.invoice_id,
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      expectedAmountMinor: Math.max(0, balanceDueBefore),
      actualAmountMinor: input.amount,
      expectedCurrency: invoiceCurrency,
      actualCurrency: currency,
      detail,
      historyMetadata: {
        event_id: ctx.eventId,
        payment_id: input.paymentId,
        alga_payment_id: recorded.paymentId,
        invoice_status: invoice.status,
        paid_before: paidBefore,
        balance_due_before: balanceDueBefore,
      },
    });
  }

  // Update delegation state and clear pending ACH state.
  const totalPaidAfter = recorded.totalPaid ?? paidBefore + input.amount;
  const balanceAfter = computeBalanceDue({
    totalAmount,
    creditApplied,
    totalPaid: totalPaidAfter,
  });
  const prevCoord = normalizeCoordinationState(delegation.coordination_state);
  const nextReconciliationRequired = Boolean(prevCoord.reconciliation_required) || hasBalanceConflict;

  await ctx.tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegation.delegation_id, {
    ...(unverifiedRepaymentRequest ? { hosted_url: null } : {
      state: balanceAfter <= 0 ? 'paid' : 'partially_paid',
      effective_amount_minor: Math.max(0, balanceAfter),
    }),
    pending_amount_minor: unverifiedRepaymentRequest ? Math.max(0, balanceAfter) :
      nextReconciliationRequired ? parseMinorAmount(delegation.pending_amount_minor) : null,
    coordination_state: {
      ...prevCoord,
      ...(repaymentPaid ? { repayment_outstanding_minor: (outstandingRepayment ?? 0) - repaymentPaid } : {}),
      pending_payment: unverifiedRepaymentRequest ? prevCoord.pending_payment : null,
      reconciliation_required: nextReconciliationRequired,
      pending_action: nextReconciliationRequired ? 'reconciliation_required' : null,
      blocked_reason: conflictKind ?? (nextReconciliationRequired ? prevCoord.blocked_reason ?? null : null),
      ...(!unverifiedRepaymentRequest ? {
        remote_amount_paid_minor: prevCoord.repayment_manual_request_revision
          ? (prevCoord.remote_amount_paid_minor ?? 0) + input.amount : Math.max(0, totalPaidAfter),
        remote_amount_remaining_minor: Math.max(0, balanceAfter),
      } : {}),
      last_reconciled_at: nowIso,
    },
  });

  // Schedule post-commit side effects (PAYMENT_RECORDED, PAYMENT_APPLIED, QBO/Xero push, terminal link retirement).
  const postCommitEffects: ExternalPaymentPostCommitEffects | undefined = recorded.postCommitEffects;
  const recordedPaymentId = recorded.paymentId;
  const occurredAtIso = ctx.occurredAt.toISOString();
  ctx.onAfterCommit(async () => {
    const knex = await resolveRootKnex(ctx.rootKnex);
    if (postCommitEffects) {
      await runExternalPaymentPostCommitEffects(knex, ctx.tenant, postCommitEffects);
    }
    await publishWorkflowEvent({
      eventType: 'PAYMENT_APPLIED',
      payload: buildExternalPaymentAppliedPayload({
        paymentId: recordedPaymentId,
        appliedAt: occurredAtIso,
        applications: [{ invoiceId: invoice.invoice_id, amountApplied: input.amount }],
      }),
      ctx: {
        tenantId: ctx.tenant,
        occurredAt: occurredAtIso,
        actor: { actorType: 'SYSTEM' },
      },
      idempotencyKey: `payment_applied:${recordedPaymentId}:${invoice.invoice_id}`,
    });
  });

  return { status: 'applied' };
}

// ── 3. payment.failed ────────────────────────────────────────────────────────

async function applyPaymentFailed(
  ctx: MoneyExecutionContext,
  input: {
    requestId: string | null;
    externalReference: string | null;
    paymentId: string;
    transactionId: string;
    allocationId: string;
    attemptId: string | null;
    method: string;
    amount: number;
    currency: string;
    failureCode: string | null;
    failureMessage: string | null;
  },
): Promise<AlgaPayEventHandlerOutcome> {
  const now = ctx.clock();
  const nowIso = now.toISOString();
  const currency = input.currency.trim().toUpperCase();

  const resolved = await resolveDelegationForMoneyEvent(ctx, input.requestId, input.externalReference, true);
  if (resolved.ok && resolved.delegation.coordination_state?.repayment_manual_request_revision &&
      input.requestId !== resolved.delegation.remote_request_id) {
    return { status: 'ignored' };
  }
  if (!resolved.ok) {
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `identity:${input.transactionId}`,
      conflictKind: 'identity',
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
      detail: resolved.detail,
      historyMetadata: { code: resolved.code, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: resolved.code, detail: resolved.detail };
  }

  const delegation = resolved.delegation;
  const existingTxn = await findTransactionIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.transactionId,
  );
  if (existingTxn?.applied_at || existingTxn?.transaction_kind === 'payment_quarantined') {
    return { status: 'applied' };
  }

  const safeFailureCode = input.failureCode ? sanitizeSyncErrorCode(input.failureCode) : null;
  const safeFailureMessage = input.failureMessage ? sanitizeSyncDetail(input.failureMessage, 300) : null;

  const txnMeta = {
    payment_id: input.paymentId,
    attempt_id: input.attemptId,
    method: input.method,
    status: 'failed',
    failure_code: safeFailureCode,
    failure_message: safeFailureMessage,
  };

  if (existingTxn) {
    await algapayTables(ctx.trx, ctx.tenant)
      .transactionIdentities()
      .where({ connection_id: ctx.connectionId, transaction_id: input.transactionId })
      .update({
        transaction_kind: 'payment_failed',
        applied_at: now,
        metadata: JSON.stringify(txnMeta),
        updated_at: now,
      } as never);
  } else {
    await algapayTables(ctx.trx, ctx.tenant)
      .transactionIdentities()
      .insert({
        tenant: ctx.tenant,
        connection_id: ctx.connectionId,
        transaction_id: input.transactionId,
        delegation_id: delegation.delegation_id,
        original_transaction_id: null,
        transaction_kind: 'payment_failed',
        amount_minor: input.amount,
        currency_code: currency,
        first_event_id: ctx.eventId,
        applied_at: now,
        metadata: JSON.stringify(txnMeta),
        created_at: now,
        updated_at: now,
      } as never);
  }

  // Release any active attempt reservation so the invoice is unblocked for retry/amend.
  await resolveAttemptReservationInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    delegation.delegation_id,
    input.attemptId,
    'released',
    now,
  );

  // Clear pending ACH/collection state on delegation so checkout, reminders, and retries resume.
  const paid = await sumInvoicePaymentsInTx(ctx.trx, ctx.tenant, delegation.invoice_id);
  const prevCoord = normalizeCoordinationState(delegation.coordination_state);
  const nextState =
    delegation.state === 'collection_pending'
      ? paid > 0
        ? 'partially_paid'
        : 'open'
      : delegation.state;

  await ctx.tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegation.delegation_id, {
    state: nextState,
    coordination_state: {
      ...prevCoord,
      pending_payment: null,
      last_reconciled_at: nowIso,
    },
  });

  const invoice = await tenantDb(ctx.trx, ctx.tenant)
    .table('invoices')
    .where({ invoice_id: delegation.invoice_id })
    .first<{ client_id: string } | undefined>('client_id');

  const occurredAtIso = ctx.occurredAt.toISOString();
  ctx.onAfterCommit(async () => {
    await publishWorkflowEvent({
      eventType: 'PAYMENT_FAILED',
      payload: buildExternalPaymentFailedPayload({
        invoiceId: delegation.invoice_id,
        clientId: invoice?.client_id ?? null,
        failedAt: occurredAtIso,
        amount: input.amount,
        currency,
        method: ALGAPAY_PROVIDER,
        failureCode: safeFailureCode,
        failureMessage: safeFailureMessage,
        retryable: true,
      }),
      ctx: {
        tenantId: ctx.tenant,
        occurredAt: occurredAtIso,
        actor: { actorType: 'SYSTEM' },
      },
      idempotencyKey: `algapay_payment_failed:${ctx.connectionId}:${input.transactionId}`,
    });
  });

  return { status: 'applied' };
}

// ── Shared Reversal Helper (payment.returned, refund.succeeded, dispute.lost) ─

async function applyReversalCorrection(
  ctx: MoneyExecutionContext,
  input: {
    kind: 'payment_return' | 'refund' | 'dispute_lost';
    requestId: string | null;
    externalReference: string | null;
    paymentId: string;
    transactionId: string;
    allocationId: string;
    originalTransactionId: string;
    amount: number;
    currency: string;
    feeAmount: number;
    feeKind?: AlgapayFeeKind;
    method?: string | null;
    referencePrefix: 'reversal' | 'refund' | 'dispute';
    reason: string;
    notes: string;
    metadata: Record<string, unknown>;
    flagReconciliationRequired?: boolean;
    supersedesRefundFailure?: boolean;
    consumedCorrection?: MatchedRefund | null;
    /** A late success restores the repayment hold without the match's cash effect or accounting. */
    lateRepaymentAdjustmentId?: string;
    /** The leg whose recorded failure this success overturns. Its entitlement is paid, not outstanding. */
    latePaidLegId?: string;
    /** Set for refund evidence that no Alga request accounts for. */
    externalRefund?: boolean;
    legacyRefundCommandId?: string;
  },
  matchedRefund?: MatchedRefund,
): Promise<Exclude<AlgaPayEventHandlerOutcome, void>> {
  const now = ctx.clock();
  const nowIso = now.toISOString();
  const currency = input.currency.trim().toUpperCase();

  // Cross-event & event+snapshot deduplication first (with identity conflict detection).
  const existingTxn = await findTransactionIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.transactionId,
  );
  const existingAlloc = await findAllocationIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.allocationId,
  );
  const resolvingDeferred = matchedRefund && existingTxn?.transaction_kind === DEFERRED_REFUND_KIND;
  if (existingTxn && !resolvingDeferred) {
    const existingAmt = parseMinorAmount(existingTxn.amount_minor);
    const existingCurr = String(existingTxn.currency_code ?? '').toUpperCase();
    if (
      (existingAmt !== null && existingAmt !== input.amount) ||
      (existingCurr && existingCurr !== currency) ||
      (existingTxn.original_transaction_id &&
        existingTxn.original_transaction_id !== input.originalTransactionId)
    ) {
      const detail = `Duplicate reversal transaction_id "${input.transactionId}" conflicted with previously recorded amount/currency/original_transaction_id.`;
      await recordBothDiscrepancies(ctx, {
        dedupeKey: `reversal_identity_conflict:${input.transactionId}`,
        conflictKind: 'identity',
        delegationId: existingTxn.delegation_id,
        eventId: ctx.eventId,
        transactionId: input.transactionId,
        allocationId: input.allocationId,
        originalTransactionId: input.originalTransactionId,
        expectedAmountMinor: existingAmt,
        actualAmountMinor: input.amount,
        expectedCurrency: existingCurr || null,
        actualCurrency: currency,
        detail,
        historyMetadata: { kind: input.kind, event_id: ctx.eventId },
      });
      return { status: 'quarantined', discrepancyCode: 'reversal_identity_conflict', detail };
    }
  }
  if (existingAlloc) {
    const existingAmt = parseMinorAmount(existingAlloc.amount_minor);
    const existingCurr = String(existingAlloc.currency_code ?? '').toUpperCase();
    if (
      (existingAmt !== null && existingAmt !== input.amount) ||
      (existingCurr && existingCurr !== currency) ||
      existingAlloc.transaction_id !== input.transactionId
    ) {
      const detail = `Duplicate reversal allocation_id "${input.allocationId}" conflicted with previously recorded transaction/amount/currency.`;
      await recordBothDiscrepancies(ctx, {
        dedupeKey: `reversal_allocation_conflict:${input.allocationId}`,
        conflictKind: 'identity',
        delegationId: existingTxn?.delegation_id ?? null,
        invoiceId: existingAlloc.invoice_id,
        eventId: ctx.eventId,
        transactionId: input.transactionId,
        allocationId: input.allocationId,
        originalTransactionId: input.originalTransactionId,
        expectedAmountMinor: existingAmt,
        actualAmountMinor: input.amount,
        expectedCurrency: existingCurr || null,
        actualCurrency: currency,
        detail,
        historyMetadata: { kind: input.kind, event_id: ctx.eventId },
      });
      return { status: 'quarantined', discrepancyCode: 'reversal_allocation_conflict', detail };
    }
  }
  const replacingFailure = input.supersedesRefundFailure && existingTxn?.transaction_kind === 'refund_failed';
  if ((existingTxn?.applied_at && !replacingFailure) || existingAlloc?.applied_at) {
    if (input.feeAmount > 0 && input.feeKind) {
      await insertFeeRecordIdempotentlyInTx(ctx.trx, ctx.tenant, ctx.connectionId, {
        transactionId: input.transactionId,
        originalTransactionId: input.originalTransactionId,
        feeKind: input.feeKind,
        invoiceId: existingAlloc?.invoice_id ?? null,
        delegationId: existingTxn?.delegation_id ?? null,
        amountMinor: input.feeAmount,
        currencyCode: currency,
        method: input.method ?? null,
        occurredAt: ctx.occurredAt,
        sourceEventId: ctx.eventId,
        now,
      });
    }
    return { status: 'applied' };
  }

  // Verify original_transaction_id exists locally BEFORE any FK insert.
  const originalTxn = await findTransactionIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.originalTransactionId,
  );
  if (!originalTxn) {
    const detail = `Original transaction "${input.originalTransactionId}" for ${input.kind} "${input.transactionId}" was not found locally.`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `missing_original:${input.transactionId}`,
      conflictKind: 'identity',
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
      detail,
      historyMetadata: { kind: input.kind, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: 'original_transaction_not_found', detail };
  }

  const resolved = await resolveDelegationForMoneyEvent(ctx, input.requestId, input.externalReference);
  let delegation: AlgapayInvoiceDelegationRow | null = null;
  if (resolved.ok) {
    delegation = resolved.delegation;
  } else if (originalTxn.delegation_id) {
    delegation = await ctx.tx.findDelegationById(ctx.tenant, originalTxn.delegation_id);
  }

  if (!delegation) {
    const detail = resolved.ok
      ? `Delegation for ${input.kind} "${input.transactionId}" could not be resolved.`
      : resolved.detail;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `identity:${input.transactionId}`,
      conflictKind: 'identity',
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
      detail,
      historyMetadata: { kind: input.kind, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: 'delegation_identity_conflict', detail };
  }

  if (originalTxn.delegation_id && originalTxn.delegation_id !== delegation.delegation_id) {
    const detail = `Original transaction "${input.originalTransactionId}" belongs to a different delegation than "${input.transactionId}".`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `identity_mismatch:${input.transactionId}`,
      conflictKind: 'identity',
      delegationId: delegation.delegation_id,
      invoiceId: delegation.invoice_id,
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
      detail,
      historyMetadata: { kind: input.kind, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: 'original_transaction_mismatch', detail };
  }

  const invoice = await loadLockedInvoiceInTx(ctx.trx, ctx.tenant, delegation.invoice_id);
  if (!invoice) {
    const detail = `Target invoice "${delegation.invoice_id}" for ${input.kind} "${input.transactionId}" was not found.`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `missing_invoice:${input.transactionId}`,
      conflictKind: 'identity',
      delegationId: delegation.delegation_id,
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
      detail,
      historyMetadata: { kind: input.kind, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: 'invoice_not_found', detail };
  }

  const invoiceCurrency = (invoice.currency_code || '').trim().toUpperCase();
  const originalCurrency = String(originalTxn.currency_code ?? '').trim().toUpperCase();
  if (!invoiceCurrency || invoiceCurrency !== currency || (originalCurrency && originalCurrency !== currency)) {
    const detail = `Currency mismatch on ${input.kind} ${input.transactionId}: expected ${invoiceCurrency || originalCurrency}, got ${currency}.`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `currency:${input.transactionId}`,
      conflictKind: 'currency',
      delegationId: delegation.delegation_id,
      invoiceId: invoice.invoice_id,
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      actualAmountMinor: input.amount,
      expectedCurrency: invoiceCurrency || originalCurrency || null,
      actualCurrency: currency,
      detail,
      historyMetadata: { kind: input.kind, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: 'currency_mismatch', detail };
  }

  const originalAmountMinor = parseMinorAmount(originalTxn.amount_minor) ?? 0;
  const previouslyReversed = await sumAppliedReversalsForOriginalInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.originalTransactionId,
  );
  const cumulativeReversed = previouslyReversed + input.amount;
  const isOverReversal = originalAmountMinor > 0 && cumulativeReversed > originalAmountMinor;

  const repaymentAdjustmentId = matchedRefund?.adjustment.mode === 'repayment'
    ? matchedRefund.adjustment.adjustment_id : input.lateRepaymentAdjustmentId ?? null;
  const appliedRepaymentPrincipal = Number(originalTxn.metadata?.repayment_principal_minor ?? 0);
  const restoredPrincipal = repaymentAdjustmentId ? input.amount :
    matchedRefund ? 0 : Math.max(0, Math.min(appliedRepaymentPrincipal, cumulativeReversed) -
      Math.min(appliedRepaymentPrincipal, previouslyReversed));
  const repaymentOutstanding = restoredPrincipal
    ? await readOutstandingRepaymentAmount(ctx.trx, ctx.tenant, invoice.invoice_id) + restoredPrincipal
    : undefined;

  const originalAlgaPaymentId = await findOriginalAlgaPaymentIdInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.originalTransactionId,
  );

  const consumedCorrection = input.consumedCorrection === undefined
    ? (matchedRefund?.adjustment.mode !== 'repayment' ? matchedRefund : undefined)
    : input.consumedCorrection;

  // Post offsetting negative invoice_payments row + payment_reversal transaction without
  // mutating or deleting any prior AR row.
  const reversal = await reverseExternalPayment(ctx.trx, ctx.tenant, {
    invoiceId: invoice.invoice_id,
    collectionEnabled: ctx.collectionEnabled,
    amount: input.amount,
    provider: ALGAPAY_PROVIDER,
    referenceNumber: `${input.referencePrefix}:${input.transactionId}`,
    paymentDate: ctx.occurredAt,
    notes: input.notes,
    skipAlgaPayDelegationGuard: true,
    allowMultiplePartialReversals: true,
    ...(matchedRefund || consumedCorrection ? {
      settleFullyCredited: Boolean(consumedCorrection),
      postReversalEffects: async (trx, { paymentId, transactionId }) => {
        // S20 queues accounting only for a confirmed cash reversal effect, and for
        // cash refunds only with the new correction posted beside it. A late
        // success (correction only) or a second payout (cash only) has no posting
        // kind; both open a Finance review instead.
        if (!matchedRefund) {
          if (consumedCorrection) {
            await postConsumedRefundCorrection(trx, ctx.tenant, consumedCorrection, input.amount, now);
          }
          return;
        }
        const [effect] = await algapayAdjustmentTables(trx, ctx.tenant).effects().insert({
          adjustment_id: matchedRefund.adjustment.adjustment_id,
          leg_id: matchedRefund.attempt.leg_id,
          attempt_id: matchedRefund.attempt.attempt_id,
          effect_kind: 'cash_reversal',
          source_effect_key: matchedRefund.attempt.leg_id,
          transaction_id: transactionId,
          reversal_payment_id: paymentId,
          amount_minor: input.amount,
          posted_at: now,
        });
        const { adjustment, refundId } = matchedRefund;
        const posting = {
          adjustment,
          effect,
          reversal: {
            transactionId: input.transactionId,
            allocationId: input.allocationId,
            refundId,
            occurredAt: ctx.occurredAt,
          },
        };
        if (adjustment.mode === 'repayment') {
          await queueAdjustmentAccounting(trx, { ...posting, kind: 'algapay_repayment_reversal' }, ctx.accountingConnections);
        } else if (consumedCorrection) {
          const { effect: correction, noteInvoiceId } =
            await postConsumedRefundCorrection(trx, ctx.tenant, consumedCorrection, input.amount, now);
          await queueAdjustmentAccounting(trx, { ...posting, kind: 'algapay_cash_correction', correction, noteInvoiceId }, ctx.accountingConnections);
        }
      },
    } : {}),
    paymentMetadata: {
      origin: ALGAPAY_PROVIDER,
      algapay_connection_id: ctx.connectionId,
      algapay_delegation_id: delegation.delegation_id,
      algapay_payment_id: input.paymentId,
      algapay_transaction_id: input.transactionId,
      algapay_allocation_id: input.allocationId,
      algapay_original_transaction_id: input.originalTransactionId,
      ...(originalAlgaPaymentId ? { algapay_original_payment_id: originalAlgaPaymentId } : {}),
      correction_kind: input.kind,
      ...input.metadata,
    },
    transactionDescription: `${input.notes} (${input.transactionId})`,
    transactionMetadata: {
      origin: ALGAPAY_PROVIDER,
      algapay_connection_id: ctx.connectionId,
      algapay_delegation_id: delegation.delegation_id,
      algapay_payment_id: input.paymentId,
      algapay_transaction_id: input.transactionId,
      algapay_allocation_id: input.allocationId,
      algapay_original_transaction_id: input.originalTransactionId,
      ...(originalAlgaPaymentId ? { algapay_original_payment_id: originalAlgaPaymentId } : {}),
      correction_kind: input.kind,
      currency,
      ...input.metadata,
    },
  });

  if (!reversal.success || !reversal.paymentId) {
    throw new Error(
      `[AlgaPayMoneyPosting] Failed to record ${input.kind} ${input.transactionId}: ${reversal.error ?? 'unknown error'}`,
    );
  }

  // Persist immutable transaction & allocation identities referencing original_transaction_id.
  const txnMeta = {
    payment_id: input.paymentId,
    alga_payment_id: reversal.paymentId,
    original_alga_payment_id: originalAlgaPaymentId,
    // Replacement collection nets returns by request. Refund postings keep their stored shape.
    ...(input.kind === 'refund' ? {} : { request_id: input.requestId }),
    ...input.metadata,
    ...(existingTxn?.metadata?.archived_deferred_refunds ? {
      archived_deferred_refunds: existingTxn.metadata.archived_deferred_refunds,
    } : {}),
    ...(replacingFailure ? { prior_refund_failure: existingTxn?.metadata } : {}),
    ...(input.legacyRefundCommandId ? { legacy_refund_command_id: input.legacyRefundCommandId } : {}),
  };
  if (existingTxn) {
    await algapayTables(ctx.trx, ctx.tenant)
      .transactionIdentities()
      .where({ connection_id: ctx.connectionId, transaction_id: input.transactionId })
      .update({
        delegation_id: existingTxn.delegation_id ?? delegation.delegation_id,
        ...(resolvingDeferred && {
          delegation_id: delegation.delegation_id,
          original_transaction_id: input.originalTransactionId,
          amount_minor: input.amount,
          currency_code: currency,
          first_event_id: ctx.eventId,
        }),
        transaction_kind: input.kind,
        applied_at: now,
        metadata: JSON.stringify(txnMeta),
        updated_at: now,
      } as never);
  } else {
    await algapayTables(ctx.trx, ctx.tenant)
      .transactionIdentities()
      .insert({
        tenant: ctx.tenant,
        connection_id: ctx.connectionId,
        transaction_id: input.transactionId,
        delegation_id: delegation.delegation_id,
        original_transaction_id: input.originalTransactionId,
        transaction_kind: input.kind,
        amount_minor: input.amount,
        currency_code: currency,
        first_event_id: ctx.eventId,
        applied_at: now,
        metadata: JSON.stringify(txnMeta),
        created_at: now,
        updated_at: now,
      } as never);
  }

  if (existingAlloc) {
    await algapayTables(ctx.trx, ctx.tenant)
      .allocationIdentities()
      .where({ connection_id: ctx.connectionId, allocation_id: input.allocationId })
      .update({
        applied_at: now,
        alga_payment_id: reversal.paymentId,
        updated_at: now,
      } as never);
  } else {
    await algapayTables(ctx.trx, ctx.tenant)
      .allocationIdentities()
      .insert({
        tenant: ctx.tenant,
        connection_id: ctx.connectionId,
        allocation_id: input.allocationId,
        transaction_id: input.transactionId,
        invoice_id: invoice.invoice_id,
        amount_minor: input.amount,
        currency_code: currency,
        applied_at: now,
        alga_payment_id: reversal.paymentId,
        created_at: now,
        updated_at: now,
      } as never);
  }

  // Separate return/dispute fee recording (never netted out of AR reversal).
  if (input.feeAmount > 0 && input.feeKind) {
    await insertFeeRecordIdempotentlyInTx(ctx.trx, ctx.tenant, ctx.connectionId, {
      transactionId: input.transactionId,
      originalTransactionId: input.originalTransactionId,
      feeKind: input.feeKind,
      invoiceId: invoice.invoice_id,
      delegationId: delegation.delegation_id,
      amountMinor: input.feeAmount,
      currencyCode: currency,
      method: input.method ?? null,
      occurredAt: ctx.occurredAt,
      sourceEventId: ctx.eventId,
      now,
    });
  }

  // Flag cumulative corrections beyond the original gross amount. Under the flag,
  // refund credit and outstanding entitlements count against that headroom too.
  // The quote refuses new operations on such a source; issued credit stays.
  const committed = ctx.collectionEnabled && !isOverReversal && originalAmountMinor > 0
    ? await sumSourceCommitmentsInTx(ctx, input.originalTransactionId, cumulativeReversed,
      { legId: matchedRefund?.attempt.leg_id, latePaidLegId: input.latePaidLegId, commandId: input.legacyRefundCommandId })
    : cumulativeReversed;
  if (isOverReversal || (originalAmountMinor > 0 && committed > originalAmountMinor)) {
    const amountText = (minor: number) => `${minorUnitsToPlainDecimalText(minor, 'en-US', currency)} ${currency}`;
    const detail = isOverReversal
      ? `Cumulative reversals (${amountText(cumulativeReversed)}) for original transaction ${input.originalTransactionId} exceeded original payment (${amountText(originalAmountMinor)}).`
      : `Reversals, refund credit and outstanding refunds (${amountText(committed)}) for original transaction ${input.originalTransactionId} exceeded original payment (${amountText(originalAmountMinor)}). Issued credit was not changed.`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `reversal_mismatch:${input.transactionId}`,
      conflictKind: 'reversal_mismatch',
      delegationId: delegation.delegation_id,
      invoiceId: invoice.invoice_id,
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      expectedAmountMinor: originalAmountMinor,
      actualAmountMinor: committed,
      expectedCurrency: currency,
      actualCurrency: currency,
      detail,
      historyMetadata: {
        kind: input.kind,
        event_id: ctx.eventId,
        previously_reversed_minor: previouslyReversed,
        this_reversal_minor: input.amount,
        alga_reversal_payment_id: reversal.paymentId,
      },
    });
  }

  // Committed with the reversal, so the restored balance is never collectible unheld.
  if (ctx.collectionEnabled && input.externalRefund) {
    await recordExternalRefundReviewInTx(ctx.trx, ctx.tenant, ctx.connectionId, {
      delegationId: delegation.delegation_id,
      invoiceId: invoice.invoice_id,
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
    }, now);
  }

  // Reopen delegation state/balances cleanly without rewriting history.
  const totalAmount = Number(invoice.total_amount ?? 0);
  const creditApplied = Number(invoice.credit_applied ?? 0) +
    (consumedCorrection ? input.amount : 0);
  const totalPaidAfter = reversal.totalPaid ?? (await sumInvoicePaymentsInTx(ctx.trx, ctx.tenant, invoice.invoice_id));
  const balanceAfter = computeBalanceDue({
    totalAmount,
    creditApplied,
    totalPaid: totalPaidAfter,
  });
  const prevCoord = normalizeCoordinationState(delegation.coordination_state);
  const retiredReturn = input.kind === 'payment_return' && Boolean(input.requestId &&
    prevCoord.repayment_retired_request_ids?.includes(input.requestId));
  const needsRecon =
    retiredReturn || Boolean(prevCoord.reconciliation_required) ||
    Boolean(input.flagReconciliationRequired) ||
    isOverReversal;

  const blockedReason = isOverReversal ? 'reversal_mismatch'
    : input.supersedesRefundFailure && !prevCoord.reconciliation_required && !prevCoord.blocked_reason
      ? CONTRADICTORY_REFUND : prevCoord.blocked_reason ?? null;
  await ctx.tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegation.delegation_id, {
    state: balanceAfter <= 0 ? 'paid' : totalPaidAfter > 0 ? 'partially_paid' : 'open',
    hosted_url: null,
    pending_amount_minor: Math.max(0, balanceAfter),
    coordination_state: {
      ...prevCoord,
      pending_payment: repaymentAdjustmentId || prevCoord.repayment_hold_adjustment_id
        ? prevCoord.pending_payment : null,
      ...(repaymentOutstanding === undefined ? {} : { repayment_outstanding_minor: repaymentOutstanding }),
      ...(repaymentAdjustmentId ? {
        repayment_hold_adjustment_id: repaymentAdjustmentId,
        repayment_remote_status: null,
        pending_local_change_version: (prevCoord.pending_local_change_version ?? 0) + 1,
      } : {}),
      reconciliation_required: needsRecon,
      pending_action: needsRecon ? 'reconciliation_required' :
        (prevCoord.pending_action ?? (repaymentAdjustmentId ? null : 'amend_pending')),
      blocked_reason: blockedReason,
      last_reconciled_at: nowIso,
    },
  });

  if (retiredReturn && input.requestId) {
    await ctx.tx.insertCommand(ctx.tenant, {
      connectionId: ctx.connectionId, delegationId: delegation.delegation_id,
      operation: ALGAPAY_WITHDRAW_RETIRED_REPAYMENT,
      idempotencyKey: `repayment-retired:${input.transactionId}`,
      payload: { request_id: input.requestId },
      nextAttemptAt: now,
    });
  }

  // A posted refund or return proves local money movement. Refresh the request
  // independently before treating its amount, revision or link as current.
  await ctx.tx.insertCommand(ctx.tenant, {
    connectionId: ctx.connectionId,
    delegationId: delegation.delegation_id,
    operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
    idempotencyKey: buildAlgaPayReadStatusIdempotencyKey(delegation.delegation_id, input.transactionId),
    payload: { version: 1, invoice_id: invoice.invoice_id },
    nextAttemptAt: now,
  });

  // Schedule single-emission post-commit workflow event.
  const targetPaymentId = originalAlgaPaymentId ?? reversal.paymentId;
  const occurredAtIso = ctx.occurredAt.toISOString();
  if (input.kind === 'refund') {
    ctx.onAfterCommit(async () => {
      await publishWorkflowEvent({
        eventType: 'PAYMENT_REFUNDED',
        payload: buildExternalPaymentRefundedPayload({
          paymentId: targetPaymentId,
          refundedAt: occurredAtIso,
          amount: input.amount,
          currency,
          reason: input.reason,
        }),
        ctx: {
          tenantId: ctx.tenant,
          occurredAt: occurredAtIso,
          actor: { actorType: 'SYSTEM' },
        },
        idempotencyKey: `algapay_payment_refunded:${ctx.connectionId}:${input.transactionId}`,
      });
    });
  } else {
    const keyPrefix = input.kind === 'dispute_lost' ? 'algapay_dispute_lost' : 'algapay_payment_reversed';
    ctx.onAfterCommit(async () => {
      await publishWorkflowEvent({
        eventType: 'PAYMENT_REVERSED',
        payload: buildExternalPaymentReversedPayload({
          paymentId: targetPaymentId,
          invoiceId: invoice.invoice_id,
          reversedAt: occurredAtIso,
          amount: input.amount,
          currency,
          reason: input.reason,
        }),
        ctx: {
          tenantId: ctx.tenant,
          occurredAt: occurredAtIso,
          actor: { actorType: 'SYSTEM' },
        },
        idempotencyKey: `${keyPrefix}:${ctx.connectionId}:${input.transactionId}`,
      });
    });
  }

  return { status: 'applied' };
}

// ── 4. refund.failed ─────────────────────────────────────────────────────────

async function applyRefundFailed(
  ctx: MoneyExecutionContext,
  input: {
    refundId: string;
    paymentId: string;
    transactionId: string;
    allocationId: string;
    originalTransactionId: string;
    amount: number;
    currency: string;
    reason: string;
    failureReason: string | null;
  },
): Promise<Exclude<AlgaPayEventHandlerOutcome, void>> {
  const now = ctx.clock();
  const currency = input.currency.trim().toUpperCase();

  const existingTxn = await findTransactionIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.transactionId,
  );
  if (existingTxn?.applied_at || existingTxn?.transaction_kind === 'payment_quarantined') {
    return { status: 'applied' };
  }

  const originalTxn = await findTransactionIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.originalTransactionId,
  );
  if (!originalTxn) {
    const detail = `Original transaction "${input.originalTransactionId}" for failed refund "${input.refundId}" was not found locally.`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `missing_original:${input.transactionId}`,
      conflictKind: 'identity',
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
      detail,
      historyMetadata: { refund_id: input.refundId, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: 'original_transaction_not_found', detail };
  }

  const txnMeta = {
    ...(existingTxn?.metadata?.archived_deferred_refunds ? {
      archived_deferred_refunds: existingTxn.metadata.archived_deferred_refunds,
    } : {}),
    refund_id: input.refundId,
    payment_id: input.paymentId,
    status: 'failed',
    reason: sanitizeSyncDetail(input.reason, 300),
    failure_reason: input.failureReason ? sanitizeSyncDetail(input.failureReason, 300) : null,
  };

  if (existingTxn) {
    await algapayTables(ctx.trx, ctx.tenant)
      .transactionIdentities()
      .where({ connection_id: ctx.connectionId, transaction_id: input.transactionId })
      .update({
        ...(existingTxn.transaction_kind === DEFERRED_REFUND_KIND && {
          delegation_id: originalTxn.delegation_id,
          original_transaction_id: input.originalTransactionId,
          amount_minor: input.amount,
          currency_code: currency,
          first_event_id: ctx.eventId,
        }),
        transaction_kind: 'refund_failed',
        applied_at: now,
        metadata: JSON.stringify(txnMeta),
        updated_at: now,
      } as never);
  } else {
    await algapayTables(ctx.trx, ctx.tenant)
      .transactionIdentities()
      .insert({
        tenant: ctx.tenant,
        connection_id: ctx.connectionId,
        transaction_id: input.transactionId,
        delegation_id: originalTxn.delegation_id,
        original_transaction_id: input.originalTransactionId,
        transaction_kind: 'refund_failed',
        amount_minor: input.amount,
        currency_code: currency,
        first_event_id: ctx.eventId,
        applied_at: now,
        metadata: JSON.stringify(txnMeta),
        created_at: now,
        updated_at: now,
      } as never);
  }

  return { status: 'applied' };
}

const QUARANTINED_REFUND_KIND = 'refund_quarantined';
const FLAG_DEFERRED_REFUND_WARN_AFTER_MS = 60 * 60 * 1000;
const OPTIONAL_REFUND_IDENTITIES = ['requestId', 'externalReference', 'refundId', 'snapshotReversalId'] as const;

interface DeferredRefundResolution {
  conflicting_success: DeferredRefundSuccessEvidence;
  snapshot_reversal_id: string;
  snapshot_generated_at: string;
  snapshot_high_water_sequence?: number;
  request_id: string;
  external_reference: string;
}

interface VerifiedRecordedRefund {
  commandId: string;
  status: 'failed' | 'succeeded';
  transactionId: string;
  allocationId: string;
}

type PriorVerifiedRecordedRefund =
  | VerifiedRecordedRefund
  | { commandId: string; status: 'failed'; transactionId?: undefined; allocationId?: undefined };

interface DeferredRefundEvidence {
  evidence: RefundEvidence;
  occurredAt: string;
  eventId: string | null;
  eventSequence?: number;
  snapshotPosition?: RefundSnapshotPosition;
  opposite?: DeferredRefundSuccessObservation;
  oppositeObservations?: DeferredRefundSuccessObservation[];
  primaryObservations?: DeferredRefundSuccessObservation[];
  awaiting?: 'identity' | 'flag';
  flagDeferredAt?: string;
  /** @deprecated Legacy bare command IDs (treated as status: 'failed' only). */
  verifiedRecordedCommandIds?: string[];
  verifiedRecordedRefunds?: VerifiedRecordedRefund[];
  releasedEventIds?: string[];
}

function readPriorVerifiedRecordedRefunds(deferred?: DeferredRefundEvidence): PriorVerifiedRecordedRefund[] {
  if (!deferred) return [];
  const byCommand = new Map<string, PriorVerifiedRecordedRefund>();
  for (const entry of deferred.verifiedRecordedRefunds ?? []) {
    if (
      entry &&
      typeof entry.commandId === 'string' &&
      (entry.status === 'failed' || entry.status === 'succeeded') &&
      typeof entry.transactionId === 'string' &&
      typeof entry.allocationId === 'string'
    ) {
      byCommand.set(entry.commandId, entry);
    }
  }
  for (const commandId of deferred.verifiedRecordedCommandIds ?? []) {
    if (typeof commandId === 'string' && !byCommand.has(commandId)) {
      byCommand.set(commandId, { commandId, status: 'failed' });
    }
  }
  return [...byCommand.values()];
}

function mergeVerifiedRecordedRefunds(
  prior: readonly VerifiedRecordedRefund[],
  incoming: readonly VerifiedRecordedRefund[],
): VerifiedRecordedRefund[] {
  const byCommand = new Map<string, VerifiedRecordedRefund>();
  for (const entry of prior) byCommand.set(entry.commandId, entry);
  for (const entry of incoming) byCommand.set(entry.commandId, entry);
  return [...byCommand.values()];
}

function sameVerifiedRecordedRefunds(
  left: readonly VerifiedRecordedRefund[],
  right: readonly VerifiedRecordedRefund[],
): boolean {
  if (left.length !== right.length) return false;
  const rightByCommand = new Map(right.map(entry => [entry.commandId, entry]));
  return left.every(entry => {
    const match = rightByCommand.get(entry.commandId);
    return Boolean(
      match &&
      match.status === entry.status &&
      match.transactionId === entry.transactionId &&
      match.allocationId === entry.allocationId,
    );
  });
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every(item => rightSet.has(item));
}

interface DeferredRefundSuccessObservation {
  reconcileBySnapshotReversal?: boolean;
  evidence: RefundEvidence;
  occurredAt: string;
  eventId: string | null;
  eventSequence?: number;
  snapshotPosition?: RefundSnapshotPosition;
}

interface DeferredRefundSuccessEvidence extends DeferredRefundSuccessObservation {
  earlierObservations?: DeferredRefundSuccessObservation[];
}

function sanitizeDeferredRefundEvidence(evidence: RefundEvidence): RefundEvidence {
  return {
    ...evidence,
    reason: sanitizeSyncDetail(evidence.reason, 300),
    failureReason: evidence.failureReason ? sanitizeSyncDetail(evidence.failureReason, 300) : null,
  };
}

function mergeRefundEvidence(prior: RefundEvidence, incoming: RefundEvidence): RefundEvidence | null {
  if (prior.status !== incoming.status || prior.paymentId !== incoming.paymentId ||
    prior.transactionId !== incoming.transactionId || prior.allocationId !== incoming.allocationId ||
    prior.originalTransactionId !== incoming.originalTransactionId || prior.amount !== incoming.amount ||
    prior.currency !== incoming.currency ||
    OPTIONAL_REFUND_IDENTITIES.some(key => prior[key] !== null && incoming[key] !== null && prior[key] !== incoming[key])) {
    return null;
  }
  return {
    ...prior,
    requestId: prior.requestId ?? incoming.requestId,
    externalReference: prior.externalReference ?? incoming.externalReference,
    refundId: prior.refundId ?? incoming.refundId,
    snapshotReversalId: prior.snapshotReversalId ?? incoming.snapshotReversalId,
  };
}

function deferredSuccessObservations(pending: DeferredRefundSuccessEvidence): DeferredRefundSuccessObservation[] {
  const { earlierObservations, ...observation } = pending;
  return [...(earlierObservations ?? []), observation];
}

function sameDeferredSuccessObservation(a: DeferredRefundSuccessObservation, b: DeferredRefundSuccessObservation) {
  if (a.eventId || b.eventId) return Boolean(a.eventId && a.eventId === b.eventId);
  const left = refundSnapshotObservation(a.evidence, a.occurredAt, a.snapshotPosition);
  const right = refundSnapshotObservation(b.evidence, b.occurredAt, b.snapshotPosition);
  if (left && right) {
    return refundSnapshotObservationKey(left.fingerprint, left.highWaterSequence) ===
      refundSnapshotObservationKey(right.fingerprint, right.highWaterSequence);
  }
  return Boolean(a.snapshotPosition && b.snapshotPosition &&
    a.snapshotPosition.highWaterSequence === b.snapshotPosition.highWaterSequence &&
    a.snapshotPosition.generatedAt === b.snapshotPosition.generatedAt &&
    a.occurredAt === b.occurredAt && a.evidence.status === b.evidence.status &&
    sameRefundIdentity(a.evidence, b.evidence) &&
    a.evidence.reason === b.evidence.reason && a.evidence.failureReason === b.evidence.failureReason);
}

/** Keep one stored copy of a claim, but never let coverage fall behind its newest delivery. */
function advanceDeliveryFreshness(
  stored: DeferredRefundSuccessObservation, delivery: DeferredRefundSuccessObservation,
): DeferredRefundSuccessObservation {
  if (!stored.snapshotPosition || !delivery.snapshotPosition || !sameDeferredSuccessObservation(stored, delivery)) return stored;
  const latestGeneratedAt = snapshotCut(delivery.snapshotPosition);
  if (Date.parse(latestGeneratedAt) <= Date.parse(snapshotCut(stored.snapshotPosition))) return stored;
  return { ...stored, snapshotPosition: { ...stored.snapshotPosition, latestGeneratedAt } };
}

async function deferredSuccessEventSequence(
  ctx: MoneyExecutionContext, observation: Pick<DeferredRefundSuccessObservation, 'eventId' | 'eventSequence'>,
) {
  if (observation.eventSequence !== undefined || !observation.eventId) return observation.eventSequence;
  // Deferred rows written before sequence tracking can still be correlated with the inbox.
  const row = await algapayTables(ctx.trx, ctx.tenant).eventInbox()
    .where({ connection_id: ctx.connectionId, event_id: observation.eventId }).first('sequence');
  if (row?.sequence == null) return;
  const sequence = Number(row.sequence);
  return Number.isSafeInteger(sequence) ? sequence : undefined;
}

function snapshotCoversDeferredSuccess(
  snapshot: RefundSnapshotPosition, observation: DeferredRefundSuccessObservation,
  eventSequence = observation.eventSequence,
) {
  const sequence = eventSequence ?? observation.snapshotPosition?.highWaterSequence;
  const generatedAt = Date.parse(snapshotCut(snapshot));
  return sequence !== undefined && snapshot.highWaterSequence >= sequence &&
    generatedAt > Date.parse(observation.occurredAt) &&
    (!observation.snapshotPosition || generatedAt > Date.parse(snapshotCut(observation.snapshotPosition)));
}

async function findOtherRefundPayout(ctx: MoneyExecutionContext, match: MatchedRefund, evidence: RefundEvidence) {
  return algapayTables(ctx.trx, ctx.tenant).transactionIdentities()
    .where({
      connection_id: ctx.connectionId, transaction_kind: 'refund',
      original_transaction_id: match.adjustment.source_transaction_id,
    })
    .whereNot('transaction_id', evidence.transactionId)
    .whereNotNull('applied_at')
    .whereRaw("metadata->>'algapay_adjustment_leg_id' = ? AND metadata->>'alga_payment_id' IS NOT NULL", [match.attempt.leg_id])
    .first();
}

async function postContradictoryRefund(
  ctx: MoneyExecutionContext, match: MatchedRefund, evidence: RefundEvidence, priorPayout: boolean,
  pendingEventId?: string | null,
) {
  const { adjustment, attempt, refundId } = match;
  // Correlation holds the invoice lock, so issuance and recovery cannot move
  // this entitlement while we decide whether its original correction is owed.
  const ledger = algapayAdjustmentTables(ctx.trx, ctx.tenant);
  const ids = { adjustment_id: adjustment.adjustment_id, leg_id: attempt.leg_id };
  const [attempts, replacement, correction] = await Promise.all([
    ledger.attempts().findMany(ids, { column: 'attempt_number' }),
    ledger.legs().findOne({ adjustment_id: ids.adjustment_id, replaces_leg_id: ids.leg_id }),
    ledger.effects().findOne({ ...ids, effect_kind: 'consumed_adjustment' }),
  ]);
  const latest = attempts.at(-1);
  const failedReplacementAttempt = replacement?.kind === 'credit' && replacement.state === 'failed'
    ? await ledger.attempts().latest(ids.adjustment_id, replacement.leg_id)
    : undefined;
  const cashFulfilledOrReleased = priorPayout || attempts.some(row => row.state === 'succeeded' ||
    row.outcome_evidence?.contradictory_success || row.outcome_evidence?.release);
  const replacementOutstanding = !replacement || (replacement.kind === 'credit' && (
    ['reserved', 'processing'].includes(replacement.state) ||
    (failedReplacementAttempt?.state === 'failed' && !failedReplacementAttempt.outcome_evidence?.release)
  ));
  // A retry may still be in flight or may have failed since the original
  // attempt. Neither outcome spends or releases the entitlement.
  const consumedCorrection = adjustment.mode !== 'repayment' && !correction &&
    !cashFulfilledOrReleased && replacementOutstanding ? match : undefined;
  const outcome = await applyReversalCorrection(ctx, {
    ...evidence,
    kind: 'refund',
    feeAmount: 0,
    referencePrefix: 'refund',
    notes: 'AlgaPay refund confirmed after a recorded failure',
    flagReconciliationRequired: true,
    supersedesRefundFailure: true,
    consumedCorrection,
    latePaidLegId: attempt.leg_id,
    lateRepaymentAdjustmentId: adjustment.mode === 'repayment' ? adjustment.adjustment_id : undefined,
    metadata: {
      refund_id: refundId,
      algapay_refund_id: refundId,
      algapay_adjustment_leg_id: attempt.leg_id,
      algapay_adjustment_attempt_id: attempt.attempt_id,
    },
  });
  if (outcome.status !== 'applied') return outcome;

  // Preparation commits 'unknown' before transport under the connection lock.
  // Only a still-reserved command can be retired as unsent.
  if (latest?.state === 'reserved' && latest.command_id) {
    await ctx.tx.updateCommand(ctx.tenant, ctx.connectionId, latest.command_id, {
      status: 'failed', last_error_code: REFUND_ENTITLEMENT_ALREADY_PAID, completed_at: null,
    });
  }

  const allocation = await findAllocationIdentityInTx(ctx.trx, ctx.tenant, ctx.connectionId, evidence.allocationId);
  if (!allocation?.alga_payment_id) throw new Error('Missing contradictory refund posting');
  const now = ctx.clock();
  const movement = {
    status: 'succeeded',
    event_id: ctx.eventId,
    snapshot_reversal_id: evidence.snapshotReversalId,
    occurred_at: ctx.occurredAt.toISOString(),
    transaction_id: evidence.transactionId,
    allocation_id: evidence.allocationId,
    reversal_payment_id: allocation.alga_payment_id,
  };
  await algapayAdjustmentTables(ctx.trx, ctx.tenant).attempts().update({ attempt_id: attempt.attempt_id }, {
    outcome_evidence: { ...attempt.outcome_evidence, contradictory_success: movement },
    updated_at: now,
  });
  await recordRefundPayoutReview(ctx, match, evidence, allocation.alga_payment_id, {
    ...movement,
    failure_event_id: attempt.outcome_evidence?.event_id,
    failure_snapshot_reversal_id: attempt.outcome_evidence?.snapshot_reversal_id,
    deferred_success_event_id: pendingEventId,
  });
  return outcome;
}

async function recordRefundPayoutReview(
  ctx: MoneyExecutionContext, { adjustment, attempt, refundId }: MatchedRefund,
  evidence: RefundEvidence, reversalPaymentId: string, failure?: Record<string, unknown>,
) {
  // Keep historical late-success review keys. Additional confirmed payouts
  // have their own review keyed to the immutable local payment.
  const dedupeKey = failure ? `${CONTRADICTORY_REFUND}:${attempt.attempt_id}`
    : `${CONTRADICTORY_REFUND}:payout:${reversalPaymentId}`;
  await recordReconciliationDiscrepancyInTx(ctx.trx, ctx.tenant, ctx.connectionId, {
    dedupeKey,
    conflictKind: 'reversal_mismatch',
    invoiceId: adjustment.source_invoice_id,
    delegationId: (await findTransactionIdentityInTx(
      ctx.trx, ctx.tenant, ctx.connectionId, evidence.transactionId,
    ))?.delegation_id,
    eventId: ctx.eventId,
    transactionId: evidence.transactionId,
    allocationId: evidence.allocationId,
    originalTransactionId: evidence.originalTransactionId,
    expectedAmountMinor: 0,
    actualAmountMinor: evidence.amount,
    expectedCurrency: evidence.currency,
    actualCurrency: evidence.currency,
    detail: failure
      ? 'AlgaPay confirmed a refund after definitive failure. Review the original resolution and all compensation.'
      : 'AlgaPay confirmed an additional payout for the same cash entitlement. Review all compensation.',
    historyMetadata: {
      ...failure,
      event_id: ctx.eventId,
      snapshot_reversal_id: evidence.snapshotReversalId,
      reversal_payment_id: reversalPaymentId,
      adjustment_id: adjustment.adjustment_id,
      leg_id: attempt.leg_id,
      attempt_id: attempt.attempt_id,
      command_id: attempt.command_id,
      refund_id: refundId,
      source_payment_id: adjustment.source_payment_id,
    },
  }, ctx.clock());
}

// A reissued snapshot can advance generatedAt without changing the evidence at this watermark.
function refundSnapshotObservationKey(fingerprint: string, highWaterSequence: number) {
  return `${fingerprint}:${highWaterSequence}`;
}

function refundSnapshotObservation(
  evidence: RefundEvidence, occurredAt: string, snapshot?: RefundSnapshotPosition,
): RefundSnapshotObservation | undefined {
  if (!snapshot || !evidence.snapshotReversalId) return;
  return {
    ...snapshotPosition(snapshot),
    // Identify the reversal before diagnostics redact IDs.
    fingerprint: createHash('sha256').update(JSON.stringify([
      evidence.snapshotReversalId, occurredAt, evidence.status,
      evidence.transactionId, evidence.originalTransactionId, evidence.allocationId,
      evidence.paymentId, evidence.requestId, evidence.externalReference, evidence.amount, evidence.currency,
    ])).digest('hex'),
  };
}

function refundObservationIdentity(ctx: MoneyExecutionContext, incoming: RefundEvidence, fallbackEventId?: string | null) {
  const { refundSnapshot: snapshot, occurredAt, eventId: incomingEventId } = ctx;
  const snapshotObservation = refundSnapshotObservation(incoming, occurredAt.toISOString(), snapshot);
  // Preserve the exact audit ID for old journal links and acknowledgment replay.
  const observationId = createHash('sha256').update(JSON.stringify(
    snapshotObservation ? [snapshotObservation.fingerprint, snapshotObservation.highWaterSequence, snapshotObservation.generatedAt]
      : [incomingEventId ?? fallbackEventId, incoming.status, refundFinancialAnchors(incoming)],
  )).digest('hex');
  return { snapshotObservation, observationId };
}

type RefundHoldReason = typeof UNACCOUNTED_REFUND_HOLD | typeof REUSED_REVERSAL_HOLD;

async function recordRefundConflict(
  ctx: MoneyExecutionContext, incoming: RefundEvidence,
  options: {
    deferred?: boolean;
    scopes?: Awaited<ReturnType<typeof findConflictingRefundScopes>>;
    fallbackEventId?: string | null;
    deferredRefund?: boolean;
    reconcileBySnapshotReversal?: boolean;
    posting?: AlgapayTransactionIdentityRow;
    holdReason?: RefundHoldReason;
    reopenResolvedRefundIdentity?: boolean;
  } = {},
) {
  const { trx, tenant, connectionId, eventId: incomingEventId, eventSequence, occurredAt } = ctx;
  const detail = 'Refund evidence conflicts with local command, settlement or prior reversal identity.';
  const posting = options.posting;
  const affected = options.scopes ?? await findConflictingRefundScopes(trx, tenant, connectionId, incoming);
  const postedDelegation = posting?.delegation_id && await algapayTables(trx, tenant).invoiceDelegations()
    .where({ connection_id: connectionId, delegation_id: posting.delegation_id }).first();
  const snapshot = ctx.refundSnapshot;
  const { snapshotObservation, observationId } = refundObservationIdentity(ctx, incoming, options.fallbackEventId);
  // Connection serialization matches cash dispatch. The invoice lock also
  // serializes the new hold with credit issuance and staff admission.
  const needsPostingScope = posting && !affected.some(scope => scope.settlement.transaction_id === posting.original_transaction_id);
  const owners = !affected.length || needsPostingScope ? [...affected, null] : affected;
  for (const scope of owners.sort((a, b) => (a?.adjustment.source_invoice_id ?? '')
    .localeCompare(b?.adjustment.source_invoice_id ?? ''))) {
    const canonicalPosting = !scope || scope.settlement.transaction_id === posting?.original_transaction_id ? posting : undefined;
    const transactionId = scope?.failure?.transaction_id ??
      (options.deferredRefund ? incoming.transactionId : canonicalPosting?.transaction_id ?? incoming.transactionId);
    const originalTransactionId = scope?.settlement.transaction_id ?? canonicalPosting?.original_transaction_id ?? incoming.originalTransactionId;
    const invoiceId = scope?.adjustment.source_invoice_id ?? (postedDelegation ? postedDelegation.invoice_id : undefined);
    if (invoiceId) await loadLockedInvoiceInTx(trx, tenant, invoiceId);
    const refundScope = Boolean(scope && !scope.failure);
    // Keep the observed transaction in the dedupe key until verification
    // can promote it to a financial identifier on this same review.
    const replayCommandIds = scope?.acknowledgmentReplayCommandIds ?? [];
    const refundSpecific = replayCommandIds.length > 0 ||
      (options.deferredRefund && originalTransactionId === incoming.originalTransactionId);
    const dedupeKey = refundScope && !refundSpecific ? refundScopeDedupeKey(originalTransactionId)
      : refundIdentityDedupeKey(transactionId, originalTransactionId);
    const failureKeys = scope?.failureTransactionIds.map(id => refundIdentityDedupeKey(id, originalTransactionId)) ?? [];
    snapshot?.conflictingRefunds.add(dedupeKey);
    for (const key of failureKeys) snapshot?.conflictingRefunds.add(key);
    const eventId = incomingEventId ?? (snapshot ? null : options.fallbackEventId ?? null);
    const input: RecordDiscrepancyInput = {
      dedupeKey,
      conflictKind: 'identity',
      delegationId: scope?.settlement.delegation_id ?? posting?.delegation_id,
      invoiceId,
      eventId,
      // Unassigned observations belong to this verified settlement. Keep
      // reported reversal IDs in diagnostic history so quote ownership
      // cannot mistake them for proven links to a different settlement.
      transactionId: refundScope ? null : scope?.failure?.transaction_id ?? sanitizeSyncDetail(incoming.transactionId, 128),
      allocationId: refundScope ? null : scope?.allocationId ?? sanitizeSyncDetail(incoming.allocationId, 128),
      originalTransactionId,
      expectedAmountMinor: scope?.failure ? Number(scope.failure.amount_minor) : null,
      actualAmountMinor: incoming.amount,
      expectedCurrency: scope?.failure?.currency_code,
      actualCurrency: incoming.currency,
      refundSnapshotObservation: snapshotObservation,
      reopenResolvedRefundIdentity: options.reopenResolvedRefundIdentity,
      detail,
      historyMetadata: {
        ...(snapshotObservation && {
          snapshot_observation: snapshotObservation.fingerprint,
          snapshot_generated_at: snapshotObservation.generatedAt,
          ...(snapshotObservation.latestGeneratedAt && {
            snapshot_latest_generated_at: snapshotObservation.latestGeneratedAt,
          }),
          snapshot_high_water_sequence: snapshotObservation.highWaterSequence,
        }),
        ...(eventId && { event_occurred_at: occurredAt.toISOString(), event_sequence: eventSequence }),
        event_id: eventId,
        ...(options.holdReason && { refund_hold_reason: options.holdReason }),
        bound_to_failed_refund: Boolean(scope?.failure),
        refund_observation_id: observationId,
        refund_financial_anchors: refundFinancialAnchors(incoming),
        ...(snapshotObservation && {
          refund_snapshot_reversal_identity: refundSnapshotReversalIdentity(incoming),
          observed_snapshot_reversal_id: sanitizeSyncDetail(incoming.snapshotReversalId!, 128),
          refund_requires_snapshot_reversal: options.reconcileBySnapshotReversal ??
            Boolean(scope && !scope.hasFinancialAnchor),
        }),
        ...(scope?.failure && { refund_bound_command: scope.boundCommandId }),
        ...(scope && !scope.failure && {
          refund_scope_commands: scope.possibleCommandIds,
          refund_unsent_commands: scope.neverDispatchedCommandIds,
          acknowledgment_replay_commands: replayCommandIds,
        }),
        observed_status: incoming.status,
        observed_refund_id: incoming.refundId && sanitizeSyncDetail(incoming.refundId, 128),
        observed_transaction_id: sanitizeSyncDetail(incoming.transactionId, 128),
        observed_original_transaction_id: sanitizeSyncDetail(incoming.originalTransactionId, 128),
        observed_allocation_id: sanitizeSyncDetail(incoming.allocationId, 128),
        observed_payment_id: sanitizeSyncDetail(incoming.paymentId, 128),
        observed_request_id: incoming.requestId && sanitizeSyncDetail(incoming.requestId, 128),
        observed_external_reference: incoming.externalReference && sanitizeSyncDetail(incoming.externalReference, 128),
        observed_amount_minor: incoming.amount,
        observed_currency: sanitizeSyncDetail(incoming.currency, 3),
      },
    };
    if (options.deferred) await recordReconciliationDiscrepancyInTx(trx, tenant, connectionId, input, ctx.clock());
    else await recordBothDiscrepancies(ctx, input, transactionId);
  }
  return { status: 'quarantined' as const, discrepancyCode: 'refund_identity_conflict', detail };
}

function deferredRefundObservations(deferred: DeferredRefundEvidence): DeferredRefundSuccessObservation[] {
  const {
    primaryObservations, oppositeObservations, opposite,
    awaiting: _awaiting, flagDeferredAt: _flagDeferredAt,
    verifiedRecordedCommandIds: _verifiedRecordedCommandIds,
    verifiedRecordedRefunds: _verifiedRecordedRefunds,
    releasedEventIds: _releasedEventIds,
    ...primary
  } = deferred;
  return [primary, ...(primaryObservations ?? []), ...(oppositeObservations ?? (opposite ? [opposite] : []))];
}

function deferredRefundFromObservations(
  observations: DeferredRefundSuccessObservation[],
  releasedEventIds?: readonly string[],
): DeferredRefundEvidence {
  const [first, ...rest] = observations;
  const normalizedReleased = releasedEventIds?.length ? [...new Set(releasedEventIds)] : undefined;
  return {
    ...first,
    awaiting: 'identity',
    primaryObservations: rest.filter(observation => observation.evidence.status === first.evidence.status),
    oppositeObservations: rest.filter(observation => observation.evidence.status !== first.evidence.status),
    ...(normalizedReleased?.length ? { releasedEventIds: normalizedReleased } : {}),
  };
}

async function archiveRefundObservations(
  ctx: MoneyExecutionContext, row: AlgapayTransactionIdentityRow,
  retained: DeferredRefundSuccessObservation[], archived: DeferredRefundSuccessObservation[],
) {
  if (!archived.length) return;
  const previous = row.metadata?.archived_deferred_refunds;
  const prevReleased = (row.metadata?.deferred_refund as DeferredRefundEvidence | undefined)?.releasedEventIds;
  await algapayTables(ctx.trx, ctx.tenant).transactionIdentities().where({
    connection_id: ctx.connectionId, transaction_id: row.transaction_id,
  }).update({
    metadata: JSON.stringify({
      ...row.metadata,
      deferred_refund: retained.length ? deferredRefundFromObservations(retained, prevReleased) : undefined,
      archived_deferred_refunds: [...(Array.isArray(previous) ? previous : []), ...archived],
    }),
    updated_at: ctx.clock(),
  } as never);
}

function refundObservationContext(ctx: MoneyExecutionContext, observation: DeferredRefundSuccessObservation): MoneyExecutionContext {
  const snapshot = observation.snapshotPosition;
  const sameCut = snapshot && ctx.refundSnapshot?.highWaterSequence === snapshot.highWaterSequence &&
    ctx.refundSnapshot.generatedAt === snapshot.generatedAt;
  return {
    ...ctx,
    eventId: observation.eventId,
    eventSequence: observation.eventSequence,
    occurredAt: new Date(observation.occurredAt),
    refundSnapshot: sameCut ? { ...ctx.refundSnapshot!, latestGeneratedAt: snapshot.latestGeneratedAt } : snapshot && {
      ...snapshot, conflictingRefunds: new Set(), matchedFailures: new Map(),
    },
  };
}

/** Read canonical postings as well as attempts written before snapshot IDs were stored on transactions. */
async function findSnapshotRefundPosting(ctx: MoneyExecutionContext, reversalId: string) {
  const { trx, tenant, connectionId } = ctx;
  return algapayTables(trx, tenant).transactionIdentities()
    .where({ connection_id: connectionId }).whereIn('transaction_kind', ['refund', 'refund_failed'])
    .whereNotNull('applied_at')
    .andWhere(query => query
      .whereRaw("metadata->>'refund_snapshot_reversal_id' = ?", [reversalId])
      .orWhereRaw("metadata->'prior_refund_failure'->>'refund_snapshot_reversal_id' = ?", [reversalId])
      // Older unmatched snapshot postings used the reversal ID as their refund reference.
      .orWhere(subquery => subquery.where({ transaction_kind: 'refund' }).whereNull('first_event_id')
        .whereRaw("metadata->>'refund_id' IS NULL AND metadata->>'algapay_refund_id' = ?", [reversalId]))
      .orWhereRaw(`exists (
        select 1 from algapay_adjustment_attempts attempt
        where attempt.tenant = ? and attempt.connection_id = ?
          and attempt.outcome_evidence->>'transaction_id' = algapay_transaction_identities.transaction_id
          and (attempt.outcome_evidence->>'snapshot_reversal_id' = ?
            or attempt.outcome_evidence->'contradictory_success'->>'snapshot_reversal_id' = ?)
      )`, [tenant, connectionId, reversalId, reversalId]))
    .first();
}

async function rememberSnapshotRefundPosting(ctx: MoneyExecutionContext, evidence: RefundEvidence) {
  if (!evidence.snapshotReversalId) return;
  const { trx, tenant, connectionId } = ctx;
  if (evidence.status === 'succeeded') {
    const allocation = await findAllocationIdentityInTx(trx, tenant, connectionId, evidence.allocationId);
    if (!allocation?.applied_at || allocation.transaction_id !== evidence.transactionId) return;
  }
  await algapayTables(trx, tenant).transactionIdentities().where({
    connection_id: connectionId, transaction_id: evidence.transactionId,
    transaction_kind: evidence.status === 'succeeded' ? 'refund' : 'refund_failed',
    original_transaction_id: evidence.originalTransactionId, currency_code: evidence.currency,
    amount_minor: evidence.amount,
  }).whereNotNull('applied_at')
    .whereRaw("metadata->>'payment_id' = ? AND metadata->>'refund_snapshot_reversal_id' IS NULL", [evidence.paymentId])
    .update({ metadata: trx.raw('metadata || ?::jsonb', [JSON.stringify({
      refund_snapshot_reversal_id: evidence.snapshotReversalId, refund_snapshot_allocation_id: evidence.allocationId,
    })]) });
}

async function hasSnapshotRefundObservation(ctx: MoneyExecutionContext, evidence: RefundEvidence, identity: string) {
  const { trx, tenant, connectionId } = ctx;
  const reversalId = evidence.snapshotReversalId;
  if (!reversalId) return false;
  const legacyIdentity = evidence.requestId !== null
    ? createHash('sha256').update(JSON.stringify([
      evidence.snapshotReversalId, evidence.originalTransactionId, evidence.paymentId,
      evidence.requestId, evidence.amount, evidence.currency,
    ])).digest('hex')
    : undefined;
  const reviews = await refundIdentityDiscrepancies(trx, tenant, connectionId)
    .andWhere(query => {
      query.whereRaw('history @> ?::jsonb', [JSON.stringify([{ metadata: { refund_snapshot_reversal_identity: identity } }])]);
      if (legacyIdentity && legacyIdentity !== identity) {
        query.orWhereRaw('history @> ?::jsonb', [JSON.stringify([{ metadata: { refund_snapshot_reversal_identity: legacyIdentity } }])]);
      }
    })
    .select('discrepancy_id', 'history');
  const [transactionAnchor, allocationAnchor] = refundFinancialAnchors(evidence);
  const expectedCurrency = sanitizeSyncDetail(evidence.currency, 3);
  const expectedPaymentId = sanitizeSyncDetail(evidence.paymentId, 128);
  const expectedOriginalTxnId = sanitizeSyncDetail(evidence.originalTransactionId, 128);
  for (const review of reviews) {
    const history = normalizeHistory(review.history);
    if (activeRefundIdentityDetections(history).some(({ entry }) =>
      matchesRefundSnapshotReversal(entry.metadata?.refund_snapshot_reversal_identity, evidence))) {
      return true;
    }
    const changedMovement = history.some(entry => {
      if (entry.action !== 'detected') return false;
      const metadata = entry.metadata;
      if (!metadata || !matchesRefundSnapshotReversal(metadata.refund_snapshot_reversal_identity, evidence)) {
        return false;
      }
      const anchors = Array.isArray(metadata.refund_financial_anchors) ? metadata.refund_financial_anchors : [];
      return (
        anchors[0] !== transactionAnchor ||
        anchors[1] !== allocationAnchor ||
        metadata.observed_status !== evidence.status ||
        metadata.observed_amount_minor !== evidence.amount ||
        metadata.observed_currency !== expectedCurrency ||
        metadata.observed_payment_id !== expectedPaymentId ||
        metadata.observed_original_transaction_id !== expectedOriginalTxnId
      );
    });
    if (changedMovement) return true;
  }
  return Boolean(await algapayTables(trx, tenant).transactionIdentities()
    .where({ connection_id: connectionId })
    .andWhere(query => query
      .where(subquery => subquery
        .where({ transaction_kind: DEFERRED_REFUND_KIND })
        .whereRaw("coalesce(metadata->'deferred_refund'->>'awaiting', 'identity') <> 'flag'")
        .whereRaw("jsonb_path_exists(metadata, ?::jsonpath, jsonb_build_object('reversal', ?::text))",
          ['$.deferred_refund.**.evidence.snapshotReversalId ? (@ == $reversal)', reversalId]))
      .orWhere(subquery => subquery
        .whereNot('transaction_id', evidence.transactionId)
        .whereRaw("jsonb_path_exists(metadata, ?::jsonpath, jsonb_build_object('reversal', ?::text))",
          ['$.**.evidence.snapshotReversalId ? (@ == $reversal)', reversalId])))
    .first('transaction_id'));
}

/** Posted refunds of new-style cash legs on one settlement. */
function adjustmentRefundPostings(ctx: MoneyExecutionContext, originalTransactionId: string) {
  return algapayTables(ctx.trx, ctx.tenant).transactionIdentities()
    .where({
      connection_id: ctx.connectionId, transaction_kind: 'refund', original_transaction_id: originalTransactionId,
    })
    .whereNotNull('applied_at')
    .whereRaw("metadata->>'algapay_adjustment_leg_id' IS NOT NULL")
    .orderBy('transaction_id');
}

/** One reversal ID on two different rows is contradictory, whichever row comes first. */
function reusesReversalId(rows: readonly SnapshotReversal[], evidence: RefundEvidence) {
  return rows.some(row => row.kind === 'refund' && row.reversal_id === evidence.snapshotReversalId && !(
    row.status.trim().toLowerCase() === evidence.status && row.transaction_id === evidence.transactionId &&
    row.allocation_id === evidence.allocationId && row.original_transaction_id === evidence.originalTransactionId &&
    row.payment_id === evidence.paymentId && row.amount === evidence.amount && row.currency === evidence.currency
  ));
}

/** The movement a held observation reported, which a later snapshot row must repeat exactly. */
function sameHeldMovement(held: RefundEvidence, row: RefundEvidence) {
  return held.status === row.status && held.transactionId === row.transactionId &&
    held.allocationId === row.allocationId && held.originalTransactionId === row.originalTransactionId &&
    held.paymentId === row.paymentId && held.amount === row.amount && held.currency === row.currency;
}

/** Whether any command that could have owned the movement was still unresolved when it was held. */
async function wasHeldWhileUnresolved(
  ctx: MoneyExecutionContext, { at, metadata }: AlgapayDiscrepancyHistoryEntry,
) {
  const replay = metadata?.acknowledgment_replay_commands;
  if (Array.isArray(replay) && replay.length) return true;
  const commands = metadata?.refund_scope_commands;
  if (!Array.isArray(commands)) return false;
  for (const commandId of commands) {
    const attempt = await algapayAdjustmentTables(ctx.trx, ctx.tenant).attempts()
      .findOne({ connection_id: ctx.connectionId, command_id: commandId });
    if (attempt && (!attempt.resolved_at || new Date(attempt.resolved_at).getTime() >= Date.parse(at))) return true;
  }
  return false;
}

type ListedRefund = Pick<RecordedRefund, 'status' | 'transactionId' | 'allocationId' | 'originalTransactionId' |
  'paymentId' | 'amount' | 'currency' | 'snapshotReversalId'>;

/** Whether a complete snapshot lists this refund as its own row, sharing no identifier with another refund. */
function isListedSeparately(rows: readonly SnapshotReversal[], refund: ListedRefund) {
  const refunds = rows.filter(row => row.kind === 'refund');
  const listed = refunds.find(row => row.status.trim().toLowerCase() === refund.status &&
    (!refund.snapshotReversalId || row.reversal_id === refund.snapshotReversalId) &&
    row.transaction_id === refund.transactionId && row.allocation_id === refund.allocationId &&
    row.original_transaction_id === refund.originalTransactionId && row.payment_id === refund.paymentId &&
    row.amount === refund.amount && row.currency === refund.currency);
  return Boolean(listed) && refunds.every(other => other === listed || (other.reversal_id !== listed!.reversal_id &&
    other.transaction_id !== listed!.transaction_id && other.allocation_id !== listed!.allocation_id));
}

/**
 * A recorded Alga refund stops being a possible owner of this success when the same complete snapshot
 * lists it with its recorded outcome, as its own row. Snapshot rows carry no refund ID, so a success
 * once reported under a recorded refund's ID is never separated from it. A refund the snapshot omits
 * is not accounted for: absence does not prove failure. Neither is a failure whose deferred success
 * is still pending. Returns the commands whose refunds are accounted for.
 */
async function findListedRefunds(
  ctx: MoneyExecutionContext,
  evidence: RefundEvidence,
  recorded: readonly RecordedRefund[],
  priorVerifiedRefunds?: readonly PriorVerifiedRecordedRefund[],
): Promise<ReadonlySet<string>> {
  const { trx, tenant, connectionId, refundSnapshot: snapshot } = ctx;
  const listed = new Set<string>();
  if (!recorded.length) return listed;
  if (snapshot?.reversals) {
    for (const refund of recorded) {
      if (!isListedSeparately(snapshot.reversals, refund)) continue;
      if (refund.status === 'failed') {
        if (snapshot.contradictedRefunds?.has(
          refundIdentityDedupeKey(refund.transactionId, refund.originalTransactionId),
        )) continue;
        const failure = await findTransactionIdentityInTx(trx, tenant, connectionId, refund.transactionId);
        if (failure?.metadata?.[DEFERRED_REFUND_SUCCESS]) continue;
      }
      listed.add(refund.commandId);
    }
  } else if (priorVerifiedRefunds?.length) {
    const priorByCommand = new Map(priorVerifiedRefunds.map(entry => [entry.commandId, entry]));
    for (const refund of recorded) {
      const prior = priorByCommand.get(refund.commandId);
      if (!prior || prior.status !== refund.status) continue;
      if (prior.transactionId !== undefined && prior.transactionId !== refund.transactionId) continue;
      if (prior.allocationId !== undefined && prior.allocationId !== refund.allocationId) continue;
      const txn = await findTransactionIdentityInTx(trx, tenant, connectionId, refund.transactionId);
      if (refund.status === 'failed') {
        if (!txn || txn.transaction_kind !== 'refund_failed' || txn.metadata?.[DEFERRED_REFUND_SUCCESS]) continue;
      } else {
        if (!txn || txn.transaction_kind !== 'refund' || !txn.applied_at || txn.metadata?.[DEFERRED_REFUND_SUCCESS]) continue;
      }
      listed.add(refund.commandId);
    }
  } else {
    return listed;
  }
  if (!listed.size) return listed;

  // Compare hashed anchors: observed IDs in the history are sanitized and may be redacted.
  const movement = refundFinancialAnchors(evidence);
  const recordedAnchors = new Set(recorded.flatMap(refund => refundFinancialAnchors(refund)));
  const reviews = await refundIdentityDiscrepancies(trx, tenant, connectionId).andWhere(query => {
    for (const anchor of movement) {
      query.orWhereRaw('history @> ?::jsonb', [JSON.stringify([{ metadata: { refund_financial_anchors: [anchor] } }])]);
    }
  });
  const shared = reviews.some(review => normalizeHistory(review.history).some(({ metadata }) => {
    const anchors = metadata?.refund_financial_anchors;
    return Array.isArray(anchors) && anchors.some(anchor => movement.includes(anchor)) &&
      anchors.some(anchor => recordedAnchors.has(anchor));
  }));
  return shared ? new Set() : listed;
}

/**
 * Everything holding this snapshot row: unverified detections of its reversal, earlier detections of its
 * transaction or allocation (event holds name no reversal, and a held row may return under another),
 * and observations deferred for its transaction. It is releasable only when all of them report this same
 * movement and the row was held for want of proof: a command was unresolved, the row awaited identity,
 * a posted refund was unaccounted for, or an Alga refund with a recorded outcome was not yet listed beside it.
 */
async function findRefundHold(
  ctx: MoneyExecutionContext, evidence: RefundEvidence, existing: AlgapayTransactionIdentityRow | null | undefined,
  listedRefunds: ReadonlySet<string>,
) {
  const { trx, tenant, connectionId, occurredAt, refundSnapshot: snapshot } = ctx;
  const [transactionAnchor, allocationAnchor] = refundFinancialAnchors(evidence);
  const reviews = await refundIdentityDiscrepancies(trx, tenant, connectionId)
    .andWhere(query => {
      for (const metadata of [
        { refund_snapshot_reversal_identity: refundSnapshotReversalIdentity(evidence) },
        { refund_financial_anchors: [transactionAnchor] },
        { refund_financial_anchors: [allocationAnchor] },
      ]) query.orWhereRaw('history @> ?::jsonb', [JSON.stringify([{ metadata }])]);
    })
    .orderBy('discrepancy_id').forUpdate();
  const anchorsOf = (metadata: Record<string, unknown> = {}): unknown[] =>
    Array.isArray(metadata.refund_financial_anchors) ? metadata.refund_financial_anchors : [];
  const held: Array<{
    review: AlgapayReconciliationDiscrepancyRow;
    detections: ReturnType<typeof activeRefundIdentityDetections>;
  }> = [];
  for (const review of reviews) {
    const prior = snapshot?.priorHolds?.get(review.discrepancy_id);
    const earlier = new Set(prior
      ? activeRefundIdentityDetections(normalizeHistory(prior.history)).map(({ index }) => index) : []);
    const detections = activeRefundIdentityDetections(normalizeHistory(review.history)).filter(({ entry, index }) =>
      matchesRefundSnapshotReversal(entry.metadata?.refund_snapshot_reversal_identity, evidence) ||
      (earlier.has(index) && (anchorsOf(entry.metadata).includes(transactionAnchor) ||
        anchorsOf(entry.metadata).includes(allocationAnchor))));
    if (detections.length) held.push({ review, detections });
  }
  const pending = existing?.transaction_kind === DEFERRED_REFUND_KIND ? existing.metadata : undefined;
  const activeDeferred = pending?.deferred_refund as DeferredRefundEvidence | undefined;
  const isFlagDeferred = activeDeferred?.awaiting === 'flag';
  const active = activeDeferred && !isFlagDeferred
    ? deferredRefundObservations(activeDeferred) : [];
  const observations = isFlagDeferred ? [] : [
    ...(Array.isArray(pending?.archived_deferred_refunds)
      ? pending.archived_deferred_refunds as DeferredRefundSuccessObservation[] : []),
    ...active,
  ];
  const detections = held.flatMap(item => item.detections.map(detection => detection.entry));
  if (!detections.length && !observations.length) return;

  const fingerprint = refundSnapshotObservation(evidence, occurredAt.toISOString(), snapshot)?.fingerprint;
  const unchanged = observations.every(observation => sameHeldMovement(observation.evidence, evidence) &&
    (!observation.snapshotPosition || refundSnapshotObservation(
      observation.evidence, observation.occurredAt, observation.snapshotPosition,
    )?.fingerprint === fingerprint)) &&
    detections.every(({ metadata }) => metadata &&
      (!metadata.bound_to_failed_refund || listedRefunds.has(metadata.refund_bound_command as string)) &&
      (!metadata.refund_hold_reason || metadata.refund_hold_reason === UNACCOUNTED_REFUND_HOLD) &&
      anchorsOf(metadata)[0] === transactionAnchor && anchorsOf(metadata)[1] === allocationAnchor &&
      (!metadata.snapshot_observation || metadata.snapshot_observation === fingerprint) &&
      metadata.observed_status === evidence.status && metadata.observed_amount_minor === evidence.amount &&
      metadata.observed_currency === sanitizeSyncDetail(evidence.currency, 3) &&
      metadata.observed_payment_id === sanitizeSyncDetail(evidence.paymentId, 128) &&
      metadata.observed_original_transaction_id === sanitizeSyncDetail(evidence.originalTransactionId, 128));
  const reason: RefundHoldReason | undefined = detections
    .some(({ metadata }) => metadata?.refund_hold_reason === UNACCOUNTED_REFUND_HOLD)
    ? UNACCOUNTED_REFUND_HOLD : undefined;
  let forWantOfProof = Boolean(reason || observations.length);
  for (const detection of detections) {
    const { refund_bound_command: bound, refund_scope_commands: scoped } = detection.metadata ?? {};
    forWantOfProof ||= [bound, ...(Array.isArray(scoped) ? scoped : [])].some(id => listedRefunds.has(id as string)) ||
      await wasHeldWhileUnresolved(ctx, detection);
  }
  const reusedElsewhere = await algapayTables(trx, tenant).transactionIdentities()
    .where({ connection_id: connectionId }).whereNot('transaction_id', evidence.transactionId)
    .whereRaw("jsonb_path_exists(metadata, ?::jsonpath, jsonb_build_object('reversal', ?::text))",
      ['$.**.evidence.snapshotReversalId ? (@ == $reversal)', evidence.snapshotReversalId])
    .first('transaction_id');
  const releasable = unchanged && forWantOfProof && !reusedElsewhere;
  // Only a row that could still release carries its hold reason onto a repeated detection.
  return { reviews: held, observations, active, releasable, reason: releasable ? reason : undefined };
}

/**
 * A newer snapshot listing every posted refund beside the held row proves it is separate money.
 * Returns the release to run once that row is posted. The caller has already established that no
 * command which could own the row is unresolved.
 */
async function prepareRefundHoldRelease(
  ctx: MoneyExecutionContext, evidence: RefundEvidence,
  hold: NonNullable<Awaited<ReturnType<typeof findRefundHold>>>,
  existing: AlgapayTransactionIdentityRow | null | undefined,
) {
  const { trx, tenant, connectionId, refundSnapshot: snapshot } = ctx;
  const rows = snapshot?.reversals;
  if (!snapshot?.deferVerification || !rows || evidence.status !== 'succeeded' ||
    snapshot.conflictingRefunds.has(refundIdentityDedupeKey(evidence.transactionId, evidence.originalTransactionId))) {
    return;
  }
  const allocations = algapayTables(trx, tenant).allocationIdentities;
  // The row may already have been posted by its own event. It must be that same movement.
  if (existing?.applied_at) {
    const allocation = await findAllocationIdentityInTx(trx, tenant, connectionId, evidence.allocationId);
    if (existing.transaction_kind !== 'refund' || existing.metadata?.payment_id !== evidence.paymentId ||
      !allocation?.applied_at || allocation.transaction_id !== evidence.transactionId) return;
  }
  const listedReversals = new Set([evidence.snapshotReversalId]);
  for (const posting of await adjustmentRefundPostings(ctx, evidence.originalTransactionId)) {
    const allocation = await allocations()
      .where({ connection_id: connectionId, transaction_id: posting.transaction_id }).first('allocation_id');
    const listed = rows.find(row => row.kind === 'refund' && row.status.trim().toLowerCase() === 'succeeded' &&
      !listedReversals.has(row.reversal_id) && row.transaction_id === posting.transaction_id &&
      row.allocation_id === allocation?.allocation_id &&
      row.original_transaction_id === posting.original_transaction_id &&
      row.payment_id === posting.metadata?.payment_id && row.amount === Number(posting.amount_minor) &&
      row.currency === posting.currency_code);
    if (!listed) return;
    listedReversals.add(listed.reversal_id);
  }
  const cut = snapshotCut(snapshot);
  // Judge freshness on what preceded this snapshot, so rows it records itself cannot depend on row order.
  for (const { review, detections } of hold.reviews) {
    const prior = snapshot.priorHolds?.get(review.discrepancy_id);
    if (!prior) return;
    const priorDetections = activeRefundIdentityDetections(normalizeHistory(prior.history));
    for (const { index } of detections) {
      const detection = priorDetections.find(item => item.index === index);
      if (!detection || !await refundEvidenceCoversDetection(ctx, prior, detection)) return;
    }
  }
  for (const observation of hold.observations) {
    const sequence = await deferredSuccessEventSequence(ctx, observation);
    if (!snapshotCoversDeferredSuccess(snapshot, observation, sequence)) return;
  }
  const existingDeferred = existing?.transaction_kind === DEFERRED_REFUND_KIND
    ? existing.metadata?.deferred_refund as DeferredRefundEvidence | undefined
    : undefined;
  const eventIds = [...new Set([
    ...hold.observations.map(observation => observation.eventId),
    ...hold.reviews.flatMap(item => item.detections.map(({ entry }) => entry.metadata?.event_id)),
    ...(existingDeferred?.releasedEventIds ?? []),
  ].filter((id): id is string => typeof id === 'string'))];
  const defer = snapshot.deferVerification;
  return {
    eventIds,
    run: async ({ markInboxApplied = true }: { markInboxApplied?: boolean } = {}) => {
      // Keep the deferred evidence, out of reach of everything that reads it as pending.
      if (hold.active.length) {
        const row = await findTransactionIdentityInTx(trx, tenant, connectionId, evidence.transactionId);
        await archiveRefundObservations(ctx, row!, [], hold.active);
      }
      if (markInboxApplied) {
        for (const eventId of eventIds) {
          await ctx.tx.updateEventInboxStatus(tenant, connectionId, eventId, 'applied', ctx.clock());
        }
      }
      // Resolve after every row, so a later detection on the shared review is not mistaken for history.
      defer(async () => {
        for (const { review, detections } of hold.reviews) {
          const current = await refundIdentityDiscrepancies(trx, tenant, connectionId)
            .where({ discrepancy_id: review.discrepancy_id }).forUpdate().first();
          if (!current) continue;
          const indexes = detections.map(({ index }) => index);
          await recordRefundVerification(ctx, current, {
            complete: activeRefundIdentityDetections(normalizeHistory(current.history))
              .every(({ index }) => indexes.includes(index)),
            note: 'A newer snapshot listed every posted refund separately from this held refund.',
            proof: {
              transaction_id: sanitizeSyncDetail(evidence.transactionId, 128),
              allocation_id: sanitizeSyncDetail(evidence.allocationId, 128),
              status: evidence.status, event_id: null, snapshot_reversal_id: evidence.snapshotReversalId,
              snapshot_generated_at: cut, snapshot_high_water_sequence: snapshot.highWaterSequence,
              refund_observations: detections.flatMap(({ entry }) => entry.metadata?.refund_observation_id ?? []),
            },
            indexes,
          });
        }
      });
    },
  };
}

/**
 * A refund posted from an event stores no reversal ID. Until a snapshot lists it under its own
 * transaction and allocation, an unknown row on the same settlement may be that same money.
 */
async function findUnaccountedRefundPosting(ctx: MoneyExecutionContext, evidence: RefundEvidence) {
  const { trx, tenant, connectionId, refundSnapshot: snapshot } = ctx;
  if (!snapshot?.reversals) return;
  const pay = algapayTables(trx, tenant);
  const postings = await adjustmentRefundPostings(ctx, evidence.originalTransactionId)
    .whereRaw("metadata->>'refund_snapshot_reversal_id' IS NULL")
    .whereRaw("metadata->'prior_refund_failure'->>'refund_snapshot_reversal_id' IS NULL")
    .whereRaw(`not exists (
      select 1 from algapay_adjustment_attempts attempt
      where attempt.tenant = ? and attempt.connection_id = ?
        and attempt.outcome_evidence->>'transaction_id' = algapay_transaction_identities.transaction_id
        and coalesce(attempt.outcome_evidence->>'snapshot_reversal_id',
          attempt.outcome_evidence->'contradictory_success'->>'snapshot_reversal_id') is not null
    )`, [tenant, connectionId]);
  for (const posting of postings) {
    // A snapshot cut before the posting event cannot list that refund. An unknown order holds.
    const sequence = await deferredSuccessEventSequence(ctx, { eventId: posting.first_event_id });
    if (sequence !== undefined && snapshot.highWaterSequence < sequence) continue;
    const allocation = await pay.allocationIdentities()
      .where({ connection_id: connectionId, transaction_id: posting.transaction_id }).first('allocation_id');
    // One reversal ID on two different rows is contradictory, whichever row comes first.
    const listed = snapshot.reversals.some(row => row.kind === 'refund' &&
      row.status.trim().toLowerCase() === 'succeeded' && row.reversal_id !== evidence.snapshotReversalId &&
      row.transaction_id === posting.transaction_id && row.allocation_id === allocation?.allocation_id &&
      row.original_transaction_id === posting.original_transaction_id);
    if (!listed) return posting;
  }
}

async function applyRefundEvidence(
  ctx: MoneyExecutionContext,
  incoming: RefundEvidence,
): Promise<Exclude<AlgaPayEventHandlerOutcome, void>> {
  const incomingContext = ctx;
  const { tenant, connectionId, trx, eventId: incomingEventId } = ctx;
  const existing = await findTransactionIdentityInTx(trx, tenant, connectionId, incoming.transactionId);
  if (existing?.transaction_kind === QUARANTINED_REFUND_KIND) {
    const discrepancyCode =
      typeof existing.metadata?.discrepancy_code === 'string' &&
      existing.metadata.discrepancy_code.trim().length > 0
        ? existing.metadata.discrepancy_code
        : QUARANTINED_REFUND_KIND;
    return {
      status: 'quarantined',
      discrepancyCode,
      detail: `Refund "${incoming.transactionId}" was previously quarantined (${discrepancyCode}).`,
    };
  }
  const pendingSuccess = existing?.transaction_kind === 'refund_failed'
    ? existing.metadata?.[DEFERRED_REFUND_SUCCESS] as DeferredRefundSuccessEvidence | undefined : undefined;
  const deferred = existing?.transaction_kind === DEFERRED_REFUND_KIND
    ? existing.metadata?.deferred_refund as DeferredRefundEvidence | undefined : undefined;
  const flagDeferred = deferred?.awaiting === 'flag' ? deferred : undefined;
  const identityDeferred = deferred && deferred.awaiting !== 'flag' ? deferred : undefined;
  const snapshotReversal = ctx.refundSnapshot && refundSnapshotReversalIdentity(incoming);
  const archived = existing?.metadata?.archived_deferred_refunds as DeferredRefundSuccessObservation[] | undefined;
  const revisitsArchivedSnapshot = Boolean(snapshotReversal && Array.isArray(archived) && archived.some(item =>
    item.reconcileBySnapshotReversal && refundSnapshotReversalIdentity(item.evidence) === snapshotReversal));
  const posting = incoming.snapshotReversalId ? await findSnapshotRefundPosting(ctx, incoming.snapshotReversalId) : undefined;
  const postedAllocation = posting?.transaction_kind === 'refund' && await algapayTables(trx, tenant)
    .allocationIdentities().where({ connection_id: connectionId, transaction_id: posting.transaction_id }).first('allocation_id');
  const postedAllocationId = postedAllocation ? postedAllocation.allocation_id : posting?.metadata?.refund_snapshot_allocation_id;
  if (posting && (posting.transaction_id !== incoming.transactionId ||
    posting.original_transaction_id !== incoming.originalTransactionId ||
    Number(posting.amount_minor) !== incoming.amount || posting.currency_code !== incoming.currency ||
    posting.metadata?.payment_id !== incoming.paymentId ||
    (postedAllocationId && postedAllocationId !== incoming.allocationId))) {
    return recordRefundConflict(ctx, incoming, {
      posting,
      deferred: true,
      deferredRefund: revisitsArchivedSnapshot,
      reconcileBySnapshotReversal: true,
      reopenResolvedRefundIdentity: Boolean(ctx.replayingAwaitingFlag),
    });
  }
  const conflict = (
    defer = false, scopes?: Awaited<ReturnType<typeof findConflictingRefundScopes>>,
    holdReason?: RefundHoldReason,
    reopenResolvedRefundIdentity = Boolean(ctx.replayingAwaitingFlag),
  ) =>
    recordRefundConflict(incomingContext, incoming, {
      deferred: defer || revisitsArchivedSnapshot, scopes, holdReason, fallbackEventId: deferred?.eventId,
      deferredRefund: revisitsArchivedSnapshot,
      reconcileBySnapshotReversal: revisitsArchivedSnapshot || undefined,
      reopenResolvedRefundIdentity,
    });
  const effectiveIncoming = flagDeferred ? mergeRefundEvidence(flagDeferred.evidence, incoming) : incoming;
  if (!effectiveIncoming) return conflict(false, undefined, undefined, true);
  const persisted = identityDeferred ? deferredRefundObservations(identityDeferred) : [];
  const incomingObservation: DeferredRefundSuccessObservation = {
    evidence: {
      ...effectiveIncoming,
      reason: sanitizeSyncDetail(effectiveIncoming.reason, 300),
      failureReason: effectiveIncoming.failureReason && sanitizeSyncDetail(effectiveIncoming.failureReason, 300),
    },
    eventId: ctx.eventId,
    eventSequence: ctx.eventSequence,
    snapshotPosition: ctx.refundSnapshot && snapshotPosition(ctx.refundSnapshot),
    occurredAt: ctx.occurredAt.toISOString(),
  };
  const stored = persisted.map(prior => advanceDeliveryFreshness(prior, incomingObservation));
  const redelivered = stored.some((prior, index) => prior !== persisted[index]);
  const newObservation = !stored.some(prior => sameDeferredSuccessObservation(prior, incomingObservation));
  const observations = newObservation ? [...stored, incomingObservation] : stored;
  const correlate = async (observation: DeferredRefundSuccessObservation) => {
    const { requestId, externalReference } = observation.evidence;
    const route = await resolveDelegationForMoneyEvent(ctx, requestId, externalReference, true);
    const correlation = await correlateAdjustmentRefund(
      trx, tenant, connectionId, observation.evidence, route.ok ? route.delegation : null, ctx.externalReferenceResolver,
    );
    return { observation, route, correlation };
  };

  const current = await correlate(incomingObservation);
  if (current.correlation.kind === 'matched') {
    // A snapshot need not carry a refund ID. Check that the active evidence
    // is compatible with the canonical ID before using the snapshot. Replay
    // archives contradictory evidence under the acknowledged command lock.
    const identity = { ...effectiveIncoming, refundId: current.correlation.match.refundId, snapshotReversalId: null };
    if (stored.some(prior => !compatibleRefundIdentity({ ...prior.evidence, snapshotReversalId: null }, identity))) {
      return conflict();
    }
  }
  let selected = current;
  let verifiedDeferredPair = false;
  if (identityDeferred) {
    const candidates: Array<Awaited<ReturnType<typeof correlate>>> = [];
    for (const observation of observations) {
      const result = sameDeferredSuccessObservation(observation, incomingObservation)
        ? { ...current, observation } : await correlate(observation);
      if (result.correlation.kind === 'matched') candidates.push(result);
    }
    // Post a verified failure before a verified success so the original
    // failure and the resulting late-payment review both remain visible.
    const failure = candidates.find(candidate => candidate.observation.evidence.status === 'failed');
    selected = failure ?? candidates[0] ?? current;
    if (failure?.correlation.kind === 'matched' && failure.correlation.match.attempt.command_id === ctx.replayRefundCommandId) {
      verifiedDeferredPair = candidates.some(candidate => candidate.observation.evidence.status === 'succeeded' &&
        candidate.correlation.kind === 'matched' && candidate.correlation.match.attempt.command_id === ctx.replayRefundCommandId);
    }
  }
  const { observation, route, correlation } = selected;
  const { evidence } = observation;
  const others = identityDeferred && correlation.kind === 'matched' ? observations.filter(item => item !== observation) : [];
  const pending = Boolean(identityDeferred) ||
    (existing?.transaction_kind === DEFERRED_REFUND_KIND && !flagDeferred) ||
    (incoming.status === 'succeeded' && Boolean(pendingSuccess));
  // Only a complete snapshot can release a held row.
  const inSnapshot = Boolean(ctx.refundSnapshot?.reversals) && incoming.status === 'succeeded';
  // An unmatched refund is held by the same identity checks as a legacy one before it posts.
  const fromCommandOrOutside = correlation.kind === 'legacy' || correlation.kind === 'unmatched';
  if (correlation.kind === 'conflict' || (pending && fromCommandOrOutside && (!inSnapshot || pendingSuccess))) {
    return conflict();
  }
  const reused = Boolean(ctx.refundSnapshot?.reversals && reusesReversalId(ctx.refundSnapshot.reversals, incoming));
  let releaseHold: Awaited<ReturnType<typeof prepareRefundHoldRelease>>;
  let snapshotVerifiedRecordedRefunds: VerifiedRecordedRefund[] = [];
  if (correlation.kind === 'legacy' || correlation.kind === 'unmatched') {
    const verifiedCommand = correlation.kind === 'legacy' && correlation.verifiedCommand;
    const scopes = incoming.status === 'succeeded'
      ? await findConflictingRefundScopes(trx, tenant, connectionId, incoming) : [];
    const deferLegacy = inSnapshot ? ctx.refundSnapshot!.deferLegacy : undefined;
    if (deferLegacy && scopes.length) {
      // An acknowledged refund stays unresolved until its own row posts, wherever that row is listed.
      deferLegacy(async () => {
        await applyRefundEvidence({
          ...incomingContext, refundSnapshot: { ...incomingContext.refundSnapshot!, deferLegacy: undefined },
        }, incoming);
      });
      return { status: 'ignored' };
    }
    const recordedRefunds = scopes.flatMap(scope => scope.recordedRefunds);
    const listedRefunds = await findListedRefunds(
      ctx,
      incoming,
      recordedRefunds,
      !ctx.refundSnapshot?.reversals ? readPriorVerifiedRecordedRefunds(flagDeferred) : undefined,
    );
    if (inSnapshot && listedRefunds.size) {
      snapshotVerifiedRecordedRefunds = recordedRefunds
        .filter(refund => listedRefunds.has(refund.commandId))
        .map(refund => ({
          commandId: refund.commandId,
          status: refund.status,
          transactionId: refund.transactionId,
          allocationId: refund.allocationId,
        }));
    }
    const unresolved = !verifiedCommand && scopes.some(scope => scope.hasOpenAttempt ||
      scope.recordedRefunds.some(refund => !listedRefunds.has(refund.commandId)));
    const hold = inSnapshot ? await findRefundHold(ctx, incoming, existing, listedRefunds) : undefined;
    if (hold?.releasable && !reused && !unresolved) {
      releaseHold = await prepareRefundHoldRelease(ctx, incoming, hold, existing);
    }
    const observed = !posting && snapshotReversal &&
      await hasSnapshotRefundObservation(ctx, incoming, snapshotReversal);
    if (!posting && !releaseHold && (hold || observed || pending)) {
      return conflict(false, undefined, reused ? REUSED_REVERSAL_HOLD : hold?.reason);
    }
    if (!verifiedCommand && incoming.status === 'succeeded') {
      if (unresolved) return conflict(false, scopes, reused ? REUSED_REVERSAL_HOLD : undefined);
      const unaccounted = !posting && !existing?.applied_at && await findUnaccountedRefundPosting(ctx, incoming);
      if (unaccounted) {
        return recordRefundConflict(ctx, incoming, {
          posting: unaccounted, scopes, deferred: true, reconcileBySnapshotReversal: true,
          holdReason: reused ? REUSED_REVERSAL_HOLD : UNACCOUNTED_REFUND_HOLD,
          reopenResolvedRefundIdentity: Boolean(ctx.replayingAwaitingFlag),
        });
      }
    }
  }
  if (correlation.kind === 'awaiting_identity') {
    if (incoming.status === 'succeeded' && snapshotReversal && hasIncompleteRefundRoute(incoming) &&
      !correlation.pinnedAttempt && !posting) {
      await recordRefundConflict(ctx, incoming, { deferred: true, deferredRefund: true, reconcileBySnapshotReversal: true });
    }
    if (!existing) {
      const now = ctx.clock();
      await algapayTables(trx, tenant).transactionIdentities().insert({
        tenant,
        connection_id: connectionId,
        delegation_id: correlation.delegation.delegation_id,
        transaction_id: evidence.transactionId,
        original_transaction_id: evidence.originalTransactionId,
        transaction_kind: DEFERRED_REFUND_KIND,
        amount_minor: evidence.amount,
        currency_code: evidence.currency,
        first_event_id: ctx.eventId,
        applied_at: null,
        metadata: JSON.stringify({ deferred_refund: {
          evidence: sanitizeDeferredRefundEvidence(evidence),
          eventId: ctx.eventId,
          eventSequence: ctx.eventSequence,
          snapshotPosition: ctx.refundSnapshot && snapshotPosition(ctx.refundSnapshot),
          occurredAt: ctx.occurredAt.toISOString(),
          awaiting: 'identity',
        } satisfies DeferredRefundEvidence }),
        created_at: now,
        updated_at: now,
      } as never);
    } else if (!deferred) {
      if (existing.transaction_kind === 'refund_failed' && evidence.status === 'succeeded' && correlation.pinnedAttempt) {
        const attempt = correlation.pinnedAttempt;
        const prior = attempt.outcome_evidence;
        if (!existing.applied_at || existing.original_transaction_id !== evidence.originalTransactionId ||
          existing.delegation_id !== correlation.delegation.delegation_id ||
          Number(existing.amount_minor) !== evidence.amount || existing.currency_code !== evidence.currency ||
          existing.metadata?.payment_id !== evidence.paymentId || existing.metadata?.refund_id !== attempt.remote_ref ||
          attempt.state !== 'failed' || attempt.failure_code !== 'refund_failed' || !attempt.resolved_at ||
          prior?.status !== 'failed' || prior.refund_id !== attempt.remote_ref ||
          prior.transaction_id !== evidence.transactionId || prior.allocation_id !== evidence.allocationId) return conflict();

        ctx.refundSnapshot?.conflictingRefunds.add(refundIdentityDedupeKey(
          evidence.transactionId, evidence.originalTransactionId,
        ));
        // Serialize the new hold with credit issuance, which uses the invoice lock.
        await tenantDb(trx, tenant).table('invoices')
          .where({ invoice_id: correlation.delegation.invoice_id }).forUpdate().first('invoice_id');
        const snapshot = ctx.eventId ? undefined : ctx.refundSnapshot;
        const observation: DeferredRefundSuccessObservation = {
          evidence: { ...evidence, reason: sanitizeSyncDetail(incoming.reason, 300), failureReason: null },
          eventId: ctx.eventId,
          occurredAt: ctx.occurredAt.toISOString(),
          eventSequence: await deferredSuccessEventSequence(ctx, ctx),
          ...(snapshot && { snapshotPosition: snapshotPosition(snapshot) }),
        };
        const resolutions = prior.deferred_success_resolutions as DeferredRefundResolution[] | undefined;
        const alreadyResolved = resolutions?.some(resolution => {
          if (!compatibleRefundIdentity(resolution.conflicting_success.evidence, evidence)) return false;
          if (resolution.snapshot_high_water_sequence === undefined) {
            // Historical resolutions can deduplicate observations they explicitly recorded.
            return deferredSuccessObservations(resolution.conflicting_success).some(prior =>
              sameDeferredSuccessObservation(prior, observation) && advanceDeliveryFreshness(prior, observation) === prior);
          }
          return snapshotCoversDeferredSuccess({
            generatedAt: resolution.snapshot_generated_at,
            highWaterSequence: resolution.snapshot_high_water_sequence,
          }, observation);
        });
        const earlierObservations = pendingSuccess ? deferredSuccessObservations(pendingSuccess) : [];
        if (!alreadyResolved && !earlierObservations.some(prior => sameDeferredSuccessObservation(prior, observation))) {
          await conflict(true);
          await algapayTables(trx, tenant).transactionIdentities()
            .where({ connection_id: connectionId, transaction_id: evidence.transactionId })
            .update({
              updated_at: ctx.clock(),
              metadata: JSON.stringify({
                ...existing.metadata,
                [DEFERRED_REFUND_SUCCESS]: {
                  ...observation,
                  ...(earlierObservations.length ? { earlierObservations } : {}),
                } satisfies DeferredRefundSuccessEvidence,
              }),
            } as never);
        } else if (pendingSuccess) {
          const refreshed = earlierObservations.map(prior => advanceDeliveryFreshness(prior, observation));
          if (refreshed.some((prior, index) => prior !== earlierObservations[index])) {
            await advanceRefundReviewFreshness(ctx, observation.evidence);
            await algapayTables(trx, tenant).transactionIdentities()
              .where({ connection_id: connectionId, transaction_id: evidence.transactionId })
              .update({
                updated_at: ctx.clock(),
                metadata: JSON.stringify({
                  ...existing.metadata,
                  [DEFERRED_REFUND_SUCCESS]: {
                    ...refreshed[refreshed.length - 1],
                    ...(refreshed.length > 1 ? { earlierObservations: refreshed.slice(0, -1) } : {}),
                  } satisfies DeferredRefundSuccessEvidence,
                }),
              } as never);
          }
        }
        return { status: 'ignored' };
      }
      // Incomplete failure evidence cannot attest an outcome after a success.
      if (existing.transaction_kind === 'refund' && evidence.status === 'failed') return { status: 'ignored' };
      // A replay of an already-recorded outcome requires no second posting.
      return existing.applied_at ? { status: 'applied' } : conflict();
    } else if (flagDeferred) {
      await algapayTables(trx, tenant).transactionIdentities()
        .where({ connection_id: connectionId, transaction_id: evidence.transactionId })
        .update({
          first_event_id: deferred.eventId ?? ctx.eventId,
          updated_at: ctx.clock(),
          metadata: JSON.stringify({
            ...existing.metadata,
            deferred_refund: deferredRefundFromObservations([{
              ...incomingObservation,
              eventId: deferred.eventId ?? ctx.eventId,
            }], deferred.releasedEventIds),
          }),
        } as never);
    } else if (newObservation) {
      const previousConflict = stored.some(prior => prior.evidence.status !== deferred.evidence.status ||
        !compatibleRefundIdentity(prior.evidence, deferred.evidence));
      const conflicts = incoming.status !== deferred.evidence.status ||
        !compatibleRefundIdentity(incoming, deferred.evidence);
      if (previousConflict || conflicts) {
        for (const item of previousConflict ? [incomingObservation] : observations) {
          await recordRefundConflict(refundObservationContext(ctx, item), item.evidence, {
            deferred: true, deferredRefund: true,
          });
        }
        // A failure in the same authoritative cut must not release the hold.
        ctx.refundSnapshot?.conflictingRefunds.add(refundIdentityDedupeKey(
          evidence.transactionId, evidence.originalTransactionId,
        ));
      }
      await algapayTables(trx, tenant).transactionIdentities()
        .where({ connection_id: connectionId, transaction_id: evidence.transactionId })
        .update({
          updated_at: ctx.clock(),
          metadata: JSON.stringify({
            ...existing.metadata,
            deferred_refund: deferredRefundFromObservations(observations, deferred.releasedEventIds),
          }),
        } as never);
    } else if (redelivered) {
      await advanceRefundReviewFreshness(ctx, incoming);
      await algapayTables(trx, tenant).transactionIdentities()
        .where({ connection_id: connectionId, transaction_id: evidence.transactionId })
        .update({
          updated_at: ctx.clock(),
          metadata: JSON.stringify({
            ...existing.metadata,
            deferred_refund: deferredRefundFromObservations(stored, deferred.releasedEventIds),
          }),
        } as never);
    } else if (deferred.awaiting !== 'identity' || deferred.flagDeferredAt !== undefined) {
      await algapayTables(trx, tenant).transactionIdentities()
        .where({ connection_id: connectionId, transaction_id: evidence.transactionId })
        .update({
          first_event_id: deferred.eventId ?? ctx.eventId,
          updated_at: ctx.clock(),
          metadata: JSON.stringify({
            ...existing.metadata,
            deferred_refund: deferredRefundFromObservations(stored, deferred.releasedEventIds),
          }),
        } as never);
    }
    return { status: 'ignored' };
  }

  if (observation !== incomingObservation) ctx = refundObservationContext(ctx, observation);
  if (verifiedDeferredPair) ctx = { ...ctx, verifiedDeferredPair };

  const needsFlagDeferral =
    ctx.collectionUnknown === true &&
    evidence.status === 'succeeded' &&
    (correlation.kind === 'unmatched' ||
      (correlation.kind === 'legacy' && Boolean(correlation.claimedCommandId)));
  if (needsFlagDeferral) {
    if (existing?.applied_at) {
      const existingAmt = parseMinorAmount(existing.amount_minor);
      const existingCurr = String(existing.currency_code ?? '').trim().toUpperCase();
      const incomingCurr = evidence.currency.trim().toUpperCase();
      if (
        existing.transaction_kind === 'refund' &&
        existingAmt === evidence.amount &&
        existingCurr === incomingCurr &&
        existing.original_transaction_id === evidence.originalTransactionId
      ) {
        return { status: 'applied' };
      }
      return conflict();
    }
    if (existing && !deferred && !releaseHold) return conflict();

    const originalTxn = !existing
      ? await findTransactionIdentityInTx(trx, tenant, connectionId, evidence.originalTransactionId)
      : null;
    // Missing original transactions fail the self-FK and are quarantined without posting AR regardless of flag.
    if (existing || originalTxn) {
      const now = ctx.clock();
      const sanitizedEvidence = sanitizeDeferredRefundEvidence(evidence);
      const verifiedRecordedRefunds = mergeVerifiedRecordedRefunds(
        flagDeferred?.verifiedRecordedRefunds ?? [],
        snapshotVerifiedRecordedRefunds,
      );
      const refreshedCommandIds = new Set(verifiedRecordedRefunds.map(entry => entry.commandId));
      const legacyVerifiedCommandIds = (flagDeferred?.verifiedRecordedCommandIds ?? [])
        .filter(id => !refreshedCommandIds.has(id));
      const releasedEventIds = [
        ...new Set([
          ...(deferred?.releasedEventIds ?? []),
          ...(releaseHold?.eventIds ?? []),
        ]),
      ];

      if (releaseHold) {
        await releaseHold.run({ markInboxApplied: false });
      }

      const nextEventId = releaseHold ? ctx.eventId : (deferred?.eventId ?? ctx.eventId);
      const nextEventSequence = releaseHold ? ctx.eventSequence : (deferred?.eventSequence ?? ctx.eventSequence);
      const nextSnapshotPosition = nextEventId
        ? undefined
        : releaseHold
          ? (ctx.refundSnapshot && snapshotPosition(ctx.refundSnapshot))
          : (deferred?.snapshotPosition ?? (ctx.refundSnapshot && snapshotPosition(ctx.refundSnapshot)));
      const nextOccurredAt = releaseHold
        ? ctx.occurredAt.toISOString()
        : (deferred?.occurredAt ?? ctx.occurredAt.toISOString());
      const flagDeferredAt =
        !releaseHold && deferred?.awaiting === 'flag' && deferred.flagDeferredAt
          ? deferred.flagDeferredAt
          : now.toISOString();

      const baseDeferred = !releaseHold && deferred
        ? (() => {
            const {
              snapshotPosition: _prevSnapshotPosition,
              verifiedRecordedCommandIds: _prevLegacyVerified,
              verifiedRecordedRefunds: _prevVerified,
              releasedEventIds: _prevReleasedEventIds,
              ...restDeferred
            } = deferred;
            return restDeferred;
          })()
        : {};
      const nextDeferred: DeferredRefundEvidence = {
        ...baseDeferred,
        evidence: sanitizedEvidence,
        eventId: nextEventId,
        ...(nextEventSequence !== undefined ? { eventSequence: nextEventSequence } : {}),
        ...(nextSnapshotPosition ? { snapshotPosition: nextSnapshotPosition } : {}),
        occurredAt: nextOccurredAt,
        awaiting: 'flag',
        flagDeferredAt,
        ...(verifiedRecordedRefunds.length ? { verifiedRecordedRefunds } : {}),
        ...(legacyVerifiedCommandIds.length ? { verifiedRecordedCommandIds: legacyVerifiedCommandIds } : {}),
        ...(releasedEventIds.length ? { releasedEventIds } : {}),
      };

      if (!existing) {
        const delegationId = route.ok
          ? route.delegation.delegation_id
          : originalTxn?.delegation_id ?? null;
        await algapayTables(trx, tenant).transactionIdentities().insert({
          tenant,
          connection_id: connectionId,
          delegation_id: delegationId,
          transaction_id: evidence.transactionId,
          original_transaction_id: evidence.originalTransactionId,
          transaction_kind: DEFERRED_REFUND_KIND,
          amount_minor: evidence.amount,
          currency_code: evidence.currency.trim().toUpperCase(),
          first_event_id: nextEventId,
          applied_at: null,
          metadata: JSON.stringify({ deferred_refund: nextDeferred }),
          created_at: now,
          updated_at: now,
        } as never);
      } else {
        const latestRow = releaseHold
          ? await findTransactionIdentityInTx(trx, tenant, connectionId, evidence.transactionId)
          : existing;
        const needsUpdate = Boolean(releaseHold) ||
          !deferred ||
          deferred.awaiting !== 'flag' ||
          deferred.flagDeferredAt !== flagDeferredAt ||
          (!deferred.eventId && Boolean(nextEventId)) ||
          (deferred.eventSequence === undefined && nextEventSequence !== undefined) ||
          (!deferred.snapshotPosition && Boolean(nextSnapshotPosition)) ||
          !sameVerifiedRecordedRefunds(deferred.verifiedRecordedRefunds ?? [], verifiedRecordedRefunds) ||
          !sameStringList(deferred.verifiedRecordedCommandIds ?? [], legacyVerifiedCommandIds) ||
          !sameStringList(deferred.releasedEventIds ?? [], releasedEventIds) ||
          OPTIONAL_REFUND_IDENTITIES.some(key => evidence[key] !== deferred.evidence[key]);
        if (needsUpdate) {
          await algapayTables(trx, tenant).transactionIdentities()
            .where({ connection_id: connectionId, transaction_id: evidence.transactionId })
            .update({
              first_event_id: existing.first_event_id ?? nextEventId,
              applied_at: null,
              updated_at: now,
              metadata: JSON.stringify({
                ...(latestRow?.metadata ?? existing.metadata),
                deferred_refund: nextDeferred,
              }),
            } as never);
        }
      }
      return { status: 'ignored' };
    }
  }
  const match = correlation.kind === 'matched' ? correlation.match : undefined;
  const verifiedEvidence = evidence;
  const refundId = match?.refundId ?? evidence.refundId ?? evidence.snapshotReversalId!;
  const { snapshotReversalId } = evidence;
  async function verifiedOutcome<T extends Exclude<AlgaPayEventHandlerOutcome, void>>(outcome: T) {
    if (outcome.status === 'applied' && match && route.ok) {
      await rememberSnapshotRefundPosting(ctx, verifiedEvidence);
      await resolveVerifiedRefundIdentity(ctx, verifiedEvidence, match, route.delegation);
    }
    return outcome;
  }
  const recordedEvidence = match?.attempt.outcome_evidence;
  const ledger = algapayAdjustmentTables(trx, tenant);
  const priorPayout = evidence.status === 'succeeded' && match && await findOtherRefundPayout(ctx, match, evidence);
  let reuseCorrection = false;
  if (match) {
    const effect = await ledger.effects().findOne({ leg_id: match.attempt.leg_id, effect_kind: 'cash_reversal' });
    const correction = await ledger.effects().findOne({ leg_id: match.attempt.leg_id, effect_kind: 'consumed_adjustment' });
    const allocation = await findAllocationIdentityInTx(trx, tenant, connectionId, evidence.allocationId);
    const attemptHasEffects = effect?.attempt_id === match.attempt.attempt_id ||
      correction?.attempt_id === match.attempt.attempt_id;
    if (recordedEvidence?.status === 'failed' && match.attempt.state === 'failed' &&
      match.attempt.failure_code === 'refund_failed' && match.attempt.resolved_at &&
      recordedEvidence.refund_id === refundId && recordedEvidence.transaction_id === evidence.transactionId &&
      recordedEvidence.allocation_id === evidence.allocationId &&
      existing?.applied_at && existing.original_transaction_id === evidence.originalTransactionId &&
      Number(existing.amount_minor) === evidence.amount && existing.currency_code === evidence.currency &&
      existing.metadata?.refund_id === refundId && existing.metadata?.payment_id === evidence.paymentId) {
      const movement = recordedEvidence.contradictory_success as Record<string, unknown> | undefined;
      const snapshot = ctx.refundSnapshot;
      if (snapshot?.deferFailureResolution && !movement && evidence.status === 'failed' &&
        existing.transaction_kind === 'refund_failed' && snapshotReversalId &&
        (!recordedEvidence.snapshot_reversal_id || recordedEvidence.snapshot_reversal_id === snapshotReversalId)) {
        const key = refundIdentityDedupeKey(evidence.transactionId, evidence.originalTransactionId);
        if (match.attempt.command_id && route.ok && hasCompleteRefundSnapshotRoute(ctx, evidence, route.delegation) &&
          !allocation && !attemptHasEffects) {
          snapshot.matchedFailures.set(match.attempt.command_id, key);
        }
        snapshot.deferFailureResolution(async () => {
          if (snapshot.conflictingRefunds.has(key)) return;
          await applyRefundEvidence({
            ...ctx, refundSnapshot: { ...snapshot, deferFailureResolution: undefined },
          }, incoming);
        }, Boolean(pendingSuccess && snapshot.reversals && isListedSeparately(snapshot.reversals, {
          ...evidence, snapshotReversalId,
        })));
        return { status: 'applied' };
      }
      if (movement) {
        const priorSnapshot = (evidence.status === 'succeeded' ? movement : recordedEvidence).snapshot_reversal_id;
        if (existing.transaction_kind !== 'refund' || existing.metadata.algapay_adjustment_attempt_id !== match.attempt.attempt_id ||
          existing.metadata.alga_payment_id !== movement.reversal_payment_id || !allocation?.applied_at ||
          allocation.transaction_id !== evidence.transactionId || allocation.invoice_id !== match.adjustment.source_invoice_id ||
          allocation.alga_payment_id !== movement.reversal_payment_id || Number(allocation.amount_minor) !== evidence.amount ||
          allocation.currency_code !== evidence.currency ||
          (snapshotReversalId && priorSnapshot && priorSnapshot !== snapshotReversalId)) {
          return conflict();
        }
        return evidence.status === 'succeeded' ? verifiedOutcome({ status: 'applied' }) : { status: 'applied' };
      }
      if (evidence.status === 'succeeded' && existing.transaction_kind === 'refund_failed' && !allocation) {
        const outcome = await postContradictoryRefund(ctx, match, evidence, Boolean(priorPayout), pendingSuccess?.eventId);
        await verifiedOutcome(outcome);
        if (outcome.status === 'applied' && pendingSuccess?.eventId) {
          await ctx.tx.updateEventInboxStatus(tenant, connectionId, pendingSuccess.eventId, 'applied', ctx.clock());
        }
        return outcome;
      }
      if (pendingSuccess && evidence.status === 'failed' && existing.transaction_kind === 'refund_failed') {
        const snapshot = ctx.refundSnapshot;
        const { requestId, externalReference } = evidence;
        if (snapshotReversalId && recordedEvidence.snapshot_reversal_id &&
          snapshotReversalId !== recordedEvidence.snapshot_reversal_id) return conflict();
        // An empty or older snapshot, another event, or evidence with a missing
        // route cannot settle the deferred contradiction.
        if (!snapshot || !snapshotReversalId || !requestId || !externalReference || !route.ok ||
          !hasCompleteRefundSnapshotRoute(ctx, evidence, route.delegation) ||
          allocation || attemptHasEffects ||
          !(Date.parse(snapshotCut(snapshot)) > existing.updated_at.getTime())) {
          return { status: 'applied' };
        }
        for (const observation of deferredSuccessObservations(pendingSuccess)) {
          if (!compatibleRefundIdentity(observation.evidence, { ...evidence, refundId })) return { status: 'applied' };
          const sequence = await deferredSuccessEventSequence(ctx, observation);
          if (!snapshotCoversDeferredSuccess(snapshot, observation, sequence)) return { status: 'applied' };
        }
        const resolutions = recordedEvidence.deferred_success_resolutions as DeferredRefundResolution[] | undefined;
        if (resolutions?.some(resolution =>
          Date.parse(snapshotCut(snapshot)) <= Date.parse(resolution.snapshot_generated_at) ||
          snapshot.highWaterSequence < (resolution.snapshot_high_water_sequence ?? 0))) return { status: 'applied' };
        const discrepancy = await lockRefundIdentityDiscrepancy(ctx, evidence);
        if (discrepancy && !await isFreshRefundIdentitySnapshot(ctx, snapshot, discrepancy)) return { status: 'applied' };
        await ledger.attempts().update({ attempt_id: match.attempt.attempt_id }, {
          outcome_evidence: {
            ...recordedEvidence,
            snapshot_reversal_id: recordedEvidence.snapshot_reversal_id ?? snapshotReversalId,
            deferred_success_resolutions: [
              ...(resolutions ?? []),
              {
                conflicting_success: pendingSuccess,
                snapshot_reversal_id: snapshotReversalId,
                snapshot_generated_at: snapshotCut(snapshot),
                snapshot_high_water_sequence: snapshot.highWaterSequence,
                request_id: sanitizeSyncDetail(requestId, 128),
                external_reference: sanitizeSyncDetail(externalReference, 128),
              } satisfies DeferredRefundResolution,
            ],
          },
          updated_at: ctx.clock(),
        });
        await algapayTables(trx, tenant).transactionIdentities()
          .where({ connection_id: connectionId, transaction_id: evidence.transactionId })
          .update({
            metadata: trx.raw('metadata - ?', [DEFERRED_REFUND_SUCCESS]),
            updated_at: ctx.clock(),
          } as never);
        return verifiedOutcome({ status: 'applied' });
      }
    }
    if (recordedEvidence && (recordedEvidence.status !== evidence.status ||
      recordedEvidence.transaction_id !== evidence.transactionId ||
      recordedEvidence.allocation_id !== evidence.allocationId ||
      (snapshotReversalId && recordedEvidence.snapshot_reversal_id && recordedEvidence.snapshot_reversal_id !== snapshotReversalId))) {
      return conflict();
    }
    // The price correction belongs to the cash entitlement. A second
    // verified disbursement only posts the new cash movement.
    reuseCorrection = Boolean(priorPayout && correction && correction.attempt_id !== match.attempt.attempt_id &&
      Number(correction.amount_minor) === evidence.amount);
    const hasPosting = evidence.status === 'failed' ? attemptHasEffects
      : Boolean(effect || (correction && !reuseCorrection));
    if (recordedEvidence || match.superseded || hasPosting || existing?.applied_at) {
      const sameIdentity = existing?.applied_at &&
        existing.original_transaction_id === evidence.originalTransactionId &&
        Number(existing.amount_minor) === evidence.amount && existing.currency_code === evidence.currency;
      const samePosting = effect && effect.attempt_id === match.attempt.attempt_id &&
        Number(effect.amount_minor) === evidence.amount && existing?.transaction_kind === 'refund' &&
        existing.metadata?.alga_payment_id === effect.reversal_payment_id &&
        allocation?.applied_at && allocation.alga_payment_id === effect.reversal_payment_id &&
        allocation.invoice_id === match.adjustment.source_invoice_id && allocation.transaction_id === evidence.transactionId &&
        Number(allocation.amount_minor) === evidence.amount && allocation.currency_code === evidence.currency &&
        (match.adjustment.mode === 'repayment' ? !correction : correction &&
          (correction.attempt_id === effect.attempt_id || reuseCorrection) &&
          Number(correction.amount_minor) === evidence.amount);
      const sameFailure = !attemptHasEffects && !allocation && evidence.status === 'failed' &&
        existing?.transaction_kind === 'refund_failed';
      if (!recordedEvidence || !sameIdentity || (!samePosting && !sameFailure)) return conflict();
      if ((snapshotReversalId && !recordedEvidence.snapshot_reversal_id) || (ctx.eventId && !recordedEvidence.event_id)) {
        await ledger.attempts().update({ attempt_id: match.attempt.attempt_id }, {
          outcome_evidence: {
            ...recordedEvidence,
            event_id: recordedEvidence.event_id ?? ctx.eventId,
            snapshot_reversal_id: recordedEvidence.snapshot_reversal_id ?? snapshotReversalId,
          },
          updated_at: ctx.clock(),
        });
      }
      return verifiedOutcome({ status: 'applied' });
    }
    if ((existing && existing.transaction_kind !== DEFERRED_REFUND_KIND) || allocation) return conflict();
  }

  const outcome = evidence.status === 'failed'
    ? await applyRefundFailed(ctx, { ...evidence, refundId })
    : await applyReversalCorrection(ctx, {
      ...evidence,
      kind: 'refund',
      externalRefund: correlation.kind === 'unmatched',
      legacyRefundCommandId: correlation.kind === 'legacy' && ctx.collectionEnabled
        ? correlation.claimedCommandId : undefined,
      feeAmount: 0,
      referencePrefix: 'refund',
      notes: evidence.refundId
        ? `AlgaPay refund (${refundId}): ${evidence.reason}`
        : `AlgaPay refund: ${evidence.reason}`,
      consumedCorrection: reuseCorrection ? null : undefined,
      flagReconciliationRequired: Boolean(priorPayout),
      metadata: {
        algapay_refund_id: refundId,
        refund_reason: sanitizeSyncDetail(evidence.reason, 300),
        ...(match ? {
          refund_id: refundId,
          reason: sanitizeSyncDetail(evidence.reason, 300),
          algapay_adjustment_leg_id: match.attempt.leg_id,
        } : {}),
      },
    }, match);
  if (match && outcome.status === 'applied') {
    if (priorPayout) {
      const allocation = await findAllocationIdentityInTx(trx, tenant, connectionId, evidence.allocationId);
      if (!allocation?.alga_payment_id) throw new Error('Missing additional AlgaPay refund posting');
      await recordRefundPayoutReview(ctx, match, evidence, allocation.alga_payment_id);
    }
    const now = ctx.clock();
    const resolved = { state: evidence.status, resolved_at: now, updated_at: now };
    await ledger.attempts().update({ attempt_id: match.attempt.attempt_id }, {
      ...resolved,
      remote_ref: refundId,
      failure_code: evidence.status === 'failed' ? 'refund_failed' : null,
      outcome_evidence: {
        status: evidence.status,
        event_id: ctx.eventId,
        refund_id: refundId,
        snapshot_reversal_id: snapshotReversalId,
        transaction_id: evidence.transactionId,
        allocation_id: evidence.allocationId,
        occurred_at: ctx.occurredAt.toISOString(),
      },
    });
    await ledger.legs().update({ leg_id: match.attempt.leg_id }, resolved);
    await recordAdjustmentNotices(trx, tenant, [{
      adjustmentId: match.adjustment.adjustment_id,
      kind: evidence.status === 'failed' ? 'refund_failed'
        : match.adjustment.mode === 'repayment' ? 'repayment_due' : 'funds_returned',
      subjectId: match.attempt.attempt_id,
      legId: match.attempt.leg_id,
      attemptId: match.attempt.attempt_id,
      amountMinor: evidence.amount,
    }]);
    await verifiedOutcome(outcome);
    if (others.length && ctx.eventId) {
      await ctx.tx.updateEventInboxStatus(tenant, connectionId, ctx.eventId, 'applied', now);
    }
    let incomingOutcome: Exclude<AlgaPayEventHandlerOutcome, void> = outcome;
    for (const other of others) {
      const later = await applyRefundEvidence(refundObservationContext(ctx, other), other.evidence);
      if (other.eventId && later.status !== 'ignored') {
        await ctx.tx.updateEventInboxStatus(tenant, connectionId, other.eventId, later.status,
          later.status === 'applied' ? now : null);
      }
      if (incomingEventId && incomingEventId === other.eventId) incomingOutcome = later;
    }
    return incomingOutcome;
  }
  if (!match && outcome.status === 'applied') {
    await rememberSnapshotRefundPosting(ctx, evidence);
    await releaseHold?.run();
    if (flagDeferred?.releasedEventIds?.length) {
      for (const eventId of new Set(flagDeferred.releasedEventIds)) {
        await ctx.tx.updateEventInboxStatus(tenant, connectionId, eventId, 'applied', ctx.clock());
      }
    }
  }
  return outcome;
}

async function markDeferredRefundQuarantinedInTx(
  trx: Knex.Transaction,
  tenant: string,
  connectionId: string,
  row: Pick<AlgapayTransactionIdentityRow, 'transaction_id' | 'metadata'>,
  discrepancyCode: string,
  now: Date,
): Promise<void> {
  const { deferred_refund: _removedDeferred, ...restMeta } =
    row.metadata && typeof row.metadata === 'object'
      ? (row.metadata as Record<string, unknown>)
      : {};
  await algapayTables(trx, tenant)
    .transactionIdentities()
    .where({ connection_id: connectionId, transaction_id: row.transaction_id })
    .update({
      transaction_kind: QUARANTINED_REFUND_KIND,
      applied_at: null,
      updated_at: now,
      metadata: JSON.stringify({
        ...restMeta,
        discrepancy_code: sanitizeSyncErrorCode(discrepancyCode),
        quarantined_at: now.toISOString(),
      }),
    } as never);
}

/** Replay independently committed authoritative evidence after the original command is acknowledged. */
export async function replayDeferredRefund(ctx: AlgaPayCommandHandlerContext) {
  const callbacks: Array<() => Promise<void>> = [];
  // Resolve the flag before opening the transaction: replayed evidence can turn out to be external.
  let collectionEnabled: boolean;
  let collectionUnknown: boolean;
  if (ctx.collectionUnknown) {
    collectionEnabled = false;
    collectionUnknown = true;
  } else if (ctx.collectionEnabled !== undefined) {
    collectionEnabled = ctx.collectionEnabled;
    collectionUnknown = false;
  } else {
    const resolved = await resolveAlgaPayFlag({ tenantId: ctx.tenant });
    if (resolved === 'unknown') {
      collectionEnabled = false;
      collectionUnknown = true;
    } else {
      collectionEnabled = resolved;
      collectionUnknown = false;
    }
  }
  const accountingConnections = ctx.store.rootKnex ? await prepareAdjustmentAccounting(ctx.tenant) : undefined;
  await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx => {
    if (!tx.knexTx) return;
    const trx = tx.knexTx;
    const pay = algapayTables(trx, ctx.tenant);
    const command = await pay.commandOutbox().where({
      connection_id: ctx.connectionId, command_id: ctx.command.command_id,
    }).first();
    const attempt = await algapayAdjustmentTables(trx, ctx.tenant).attempts().findOne({
      connection_id: ctx.connectionId, command_id: ctx.command.command_id,
    });
    const payload = command && attempt && await readRefundAcknowledgment(trx, ctx.tenant, command, attempt);
    if (!payload) throw new Error('Missing acknowledged AlgaPay refund command identity');
    const { remote_transaction_id: transactionId, original_transaction_id: originalTransactionId } = payload;
    const acknowledgment = acknowledgedRefundIdentity(payload);
    const snapshotConflicts = new Set<string>();
    const execution: MoneyExecutionContext = {
      tenant: ctx.tenant,
      connectionId: ctx.connectionId,
      tx, trx,
      rootKnex: ctx.store.rootKnex,
      collectionEnabled,
      collectionUnknown,
      clock: ctx.clock,
      externalReferenceResolver: ctx.externalReferenceResolver,
      onAfterCommit: callback => { callbacks.push(callback); },
      accountingConnections,
      eventId: null,
      occurredAt: ctx.clock(),
      replayRefundCommandId: ctx.command.command_id,
    };
    const pending = await pay.transactionIdentities()
      .where({ connection_id: ctx.connectionId, transaction_kind: DEFERRED_REFUND_KIND })
      .whereNull('applied_at')
      .whereRaw("metadata->'deferred_refund' IS NOT NULL")
      .whereRaw("coalesce(metadata->'deferred_refund'->>'awaiting', 'identity') <> 'flag'")
      .andWhere(query => query.where({ transaction_id: transactionId })
        .orWhere({ original_transaction_id: originalTransactionId }))
      .orderBy(['created_at', 'transaction_id']);
    const ready: Array<{
      active: DeferredRefundEvidence;
      observations: DeferredRefundSuccessObservation[];
      archived: DeferredRefundSuccessObservation[];
    }> = [];
    for (const row of pending) {
      const metadata = row.metadata;
      const deferred = metadata?.deferred_refund as DeferredRefundEvidence | undefined;
      if (!metadata || !deferred) throw new Error('Missing deferred AlgaPay refund evidence');
      const retained: DeferredRefundSuccessObservation[] = [];
      const archived: DeferredRefundSuccessObservation[] = [];
      const observations = deferredRefundObservations(deferred);
      for (const observation of observations) {
        const evidence = observation.evidence;
        const financialAnchor = evidence.transactionId === acknowledgment.transactionId ||
          evidence.allocationId === acknowledgment.allocationId || evidence.refundId === acknowledgment.refundId;
        const snapshotContext = observation.snapshotPosition && !evidence.refundId &&
          refundSnapshotReversalIdentity(evidence) &&
          (!evidence.requestId || evidence.requestId === acknowledgment.requestId) &&
          (!evidence.externalReference ||
            [acknowledgment.externalReference, payload.invoice_id, command?.delegation_id].includes(evidence.externalReference)) &&
          evidence.paymentId === acknowledgment.paymentId &&
          evidence.originalTransactionId === acknowledgment.originalTransactionId &&
          evidence.amount === acknowledgment.amount && evidence.currency === acknowledgment.currency &&
          row.delegation_id === command?.delegation_id;
        if ((!financialAnchor && !snapshotContext) || compatibleRefundIdentity(acknowledgment, evidence)) {
          retained.push(observation);
          continue;
        }
        const scopes = await findConflictingRefundScopes(trx, ctx.tenant, ctx.connectionId, evidence, {
          preserveDeferredReplayCandidates: true,
        });
        const scope = scopes.find(item => item.settlement.transaction_id === originalTransactionId);
        const reconcileBySnapshotReversal = Boolean(snapshotContext && !financialAnchor);
        const observationContext = refundObservationContext(execution, observation);
        await recordRefundConflict(observationContext, evidence, {
          deferred: true, deferredRefund: true, scopes, reconcileBySnapshotReversal,
        });
        if (reconcileBySnapshotReversal) {
          snapshotConflicts.add(refundObservationIdentity(observationContext, evidence).observationId);
        }
        // Shared settlement context can identify an observation for Finance.
        // Keep it available for other possible commands to verify against their
        // own acknowledgments. A unique financial anchor already rules them out.
        if (!financialAnchor && (hasIncompleteRefundRoute(evidence) || scope?.possibleCommandIds.length !== 1 ||
          scope.possibleCommandIds[0] !== command?.command_id)) {
          retained.push(observation);
          continue;
        }
        archived.push(reconcileBySnapshotReversal ? { ...observation, reconcileBySnapshotReversal } : observation);
        if (observation.eventId) {
          await tx.updateEventInboxStatus(ctx.tenant, ctx.connectionId, observation.eventId, 'quarantined', null);
        }
      }
      const active = retained.length ? deferredRefundFromObservations(retained, deferred.releasedEventIds) : undefined;
      await archiveRefundObservations(execution, row, retained, archived);
      if (active && row.transaction_id === transactionId) {
        ready.push({ active, observations, archived });
      }
    }
    for (const { active: observation, observations, archived } of ready) {
      const replayContext = { ...execution, replayedRefundObservations: { observations, archived, snapshotConflicts } };
      const outcome = await applyRefundEvidence(refundObservationContext(replayContext, observation), observation.evidence);
      if (observation.eventId && outcome.status !== 'ignored') {
        await tx.updateEventInboxStatus(
          ctx.tenant, ctx.connectionId, observation.eventId, outcome.status,
          outcome.status === 'applied' ? ctx.clock() : null,
        );
      }
    }
  });
  for (const callback of callbacks) {
    try {
      await callback();
    } catch (error) {
      logger.error('[AlgaPayMoneyPosting] Deferred refund post-commit callback failed', { error });
    }
  }
}

export interface ReplayRefundsAwaitingFlagOptions {
  tenant: string;
  connectionId: string;
  store: AlgaPaySyncStore;
  clock: () => Date;
  resolveCollectionFlag?: (
    tenant: string,
  ) => Promise<{ collectionEnabled: boolean | undefined; collectionUnknown: boolean }>;
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
}

/**
 * Replays succeeded refunds that were deferred while `alga-pay` flag evaluation failed.
 * Waits without a time limit while lookup failures persist, logging a warning once any
 * refund has waited at least 1 hour, and posts each refund once when the flag recovers.
 */
export async function replayRefundsAwaitingFlag(
  options: ReplayRefundsAwaitingFlagOptions,
): Promise<{ replayed: number; waiting: number }> {
  const { tenant, connectionId, store, clock, resolveCollectionFlag, externalReferenceResolver } = options;
  if (!store.rootKnex) {
    return { replayed: 0, waiting: 0 };
  }

  const pendingPreview = await algapayTables(store.rootKnex, tenant)
    .transactionIdentities()
    .where({ connection_id: connectionId, transaction_kind: DEFERRED_REFUND_KIND })
    .whereNull('applied_at')
    .whereRaw("metadata->'deferred_refund'->>'awaiting' = 'flag'")
    .orderBy(['created_at', 'transaction_id'])
    .select('transaction_id', 'created_at', 'metadata');

  if (pendingPreview.length === 0) {
    return { replayed: 0, waiting: 0 };
  }

  let collectionEnabled: boolean | undefined;
  let collectionUnknown: boolean;
  try {
    if (resolveCollectionFlag) {
      const resolved = await resolveCollectionFlag(tenant);
      collectionEnabled = resolved.collectionEnabled;
      collectionUnknown = resolved.collectionUnknown;
    } else {
      const resolved = await resolveAlgaPayFlag({ tenantId: tenant });
      if (resolved === 'unknown') {
        collectionEnabled = false;
        collectionUnknown = true;
      } else {
        collectionEnabled = resolved;
        collectionUnknown = false;
      }
    }
  } catch {
    collectionEnabled = false;
    collectionUnknown = true;
  }

  if (collectionUnknown) {
    const nowMs = clock().getTime();
    let oldestWaitingMs = 0;
    const overdueTransactionIds: string[] = [];
    for (const row of pendingPreview) {
      const deferred = row.metadata?.deferred_refund as DeferredRefundEvidence | undefined;
      const startedAt = deferred?.flagDeferredAt
        ? new Date(deferred.flagDeferredAt).getTime()
        : new Date(row.created_at).getTime();
      const waitMs = Number.isFinite(startedAt) ? Math.max(0, nowMs - startedAt) : 0;
      if (waitMs > oldestWaitingMs) oldestWaitingMs = waitMs;
      if (waitMs >= FLAG_DEFERRED_REFUND_WARN_AFTER_MS) {
        overdueTransactionIds.push(row.transaction_id);
      }
    }
    if (overdueTransactionIds.length > 0) {
      logger.warn('[AlgaPayMoneyPosting] Deferred refunds still waiting on alga-pay feature flag lookup', {
        tenant,
        connectionId,
        count: overdueTransactionIds.length,
        oldestWaitingMs,
        transactionIds: overdueTransactionIds,
      });
    }
    return { replayed: 0, waiting: pendingPreview.length };
  }

  const accountingConnections = await prepareAdjustmentAccounting(tenant);
  const callbacks: Array<() => Promise<void>> = [];
  let replayed = 0;

  await store.connectionTransaction(tenant, connectionId, async (tx) => {
    if (!tx.knexTx) return;
    const pending = await algapayTables(tx.knexTx, tenant)
      .transactionIdentities()
      .where({ connection_id: connectionId, transaction_kind: DEFERRED_REFUND_KIND })
      .whereNull('applied_at')
      .whereRaw("metadata->'deferred_refund'->>'awaiting' = 'flag'")
      .orderBy(['created_at', 'transaction_id'])
      .forUpdate();

    for (const row of pending) {
      const deferred = row.metadata?.deferred_refund as DeferredRefundEvidence | undefined;
      if (!deferred) throw new Error('Missing deferred AlgaPay refund evidence');
      const outcome = await applyRefundEvidence(
        {
          tenant,
          connectionId,
          collectionEnabled,
          collectionUnknown: false,
          replayingAwaitingFlag: true,
          tx,
          trx: tx.knexTx,
          rootKnex: store.rootKnex,
          clock,
          externalReferenceResolver,
          onAfterCommit: (callback) => {
            callbacks.push(callback);
          },
          accountingConnections,
          eventId: deferred.eventId,
          eventSequence: deferred.eventSequence,
          occurredAt: new Date(deferred.occurredAt),
          ...(!deferred.eventId && deferred.snapshotPosition
            ? {
                refundSnapshot: {
                  ...deferred.snapshotPosition,
                  conflictingRefunds: new Set<string>(),
                  matchedFailures: new Map<string, string>(),
                },
              }
            : {}),
        },
        deferred.evidence,
      );
      if (outcome.status === 'quarantined') {
        if (outcome.discrepancyCode === 'refund_identity_conflict') {
          await algapayTables(tx.knexTx, tenant)
            .transactionIdentities()
            .where({ connection_id: connectionId, transaction_id: row.transaction_id })
            .update({
              applied_at: null,
              updated_at: clock(),
              metadata: JSON.stringify({
                ...row.metadata,
                deferred_refund: deferredRefundFromObservations(
                  deferredRefundObservations(deferred),
                  deferred.releasedEventIds,
                ),
              }),
            } as never);
        } else {
          await markDeferredRefundQuarantinedInTx(
            tx.knexTx,
            tenant,
            connectionId,
            row,
            outcome.discrepancyCode,
            clock(),
          );
        }
      }
      if (outcome.status === 'applied') {
        const appliedEventIds = new Set(
          [deferred.eventId, ...(deferred.releasedEventIds ?? [])].filter(
            (id): id is string => typeof id === 'string',
          ),
        );
        for (const eventId of appliedEventIds) {
          await tx.updateEventInboxStatus(tenant, connectionId, eventId, 'applied', clock());
        }
      } else if (deferred.eventId && outcome.status !== 'ignored') {
        await tx.updateEventInboxStatus(
          tenant,
          connectionId,
          deferred.eventId,
          outcome.status,
          null,
        );
      }
      if (outcome.status !== 'ignored') {
        replayed += 1;
      }
    }
  });

  for (const callback of callbacks) {
    try {
      await callback();
    } catch (error) {
      logger.error('[AlgaPayMoneyPosting] Deferred refund post-commit callback failed', { error });
    }
  }

  return { replayed, waiting: 0 };
}

// ── 5. dispute.opened & dispute.resolved ─────────────────────────────────────

async function applyDisputeOpened(
  ctx: MoneyExecutionContext,
  input: {
    requestId: string | null;
    externalReference: string | null;
    disputeId: string;
    paymentId: string;
    transactionId: string;
    allocationId: string;
    originalTransactionId: string;
    amount: number;
    currency: string;
    reason: string;
    evidenceDueBy: string | null;
  },
): Promise<AlgaPayEventHandlerOutcome> {
  const now = ctx.clock();
  const nowIso = now.toISOString();
  const currency = input.currency.trim().toUpperCase();

  const originalTxn = await findTransactionIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.originalTransactionId,
  );
  if (!originalTxn) {
    const detail = `Original transaction "${input.originalTransactionId}" for dispute "${input.disputeId}" was not found locally.`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `missing_original:${input.transactionId}`,
      conflictKind: 'identity',
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
      detail,
      historyMetadata: { dispute_id: input.disputeId, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: 'original_transaction_not_found', detail };
  }

  const resolved = await resolveDelegationForMoneyEvent(ctx, input.requestId, input.externalReference);
  const delegation = resolved.ok
    ? resolved.delegation
    : originalTxn.delegation_id
      ? await ctx.tx.findDelegationById(ctx.tenant, originalTxn.delegation_id)
      : null;

  const originalCurrency = String(originalTxn.currency_code ?? '').trim().toUpperCase();
  if (originalCurrency && originalCurrency !== currency) {
    const detail = `Currency mismatch on dispute ${input.disputeId}: original transaction is ${originalCurrency}, dispute is ${currency}.`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `currency:${input.transactionId}`,
      conflictKind: 'currency',
      delegationId: delegation?.delegation_id ?? null,
      invoiceId: delegation?.invoice_id ?? null,
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      actualAmountMinor: input.amount,
      expectedCurrency: originalCurrency,
      actualCurrency: currency,
      detail,
      historyMetadata: { dispute_id: input.disputeId, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: 'currency_mismatch', detail };
  }

  const evidenceDueDate = input.evidenceDueBy ? new Date(input.evidenceDueBy) : null;
  const existingDispute = await algapayTables(ctx.trx, ctx.tenant)
    .disputes()
    .where({ connection_id: ctx.connectionId, dispute_id: input.disputeId })
    .forUpdate()
    .first();

  // Never regress a dispute that was already resolved ('won' | 'lost').
  if (!existingDispute) {
    await algapayTables(ctx.trx, ctx.tenant)
      .disputes()
      .insert({
        tenant: ctx.tenant,
        connection_id: ctx.connectionId,
        dispute_id: input.disputeId,
        payment_id: input.paymentId,
        transaction_id: input.transactionId,
        allocation_id: input.allocationId,
        original_transaction_id: input.originalTransactionId,
        delegation_id: delegation?.delegation_id ?? null,
        invoice_id: delegation?.invoice_id ?? null,
        status: 'opened',
        amount_minor: input.amount,
        currency_code: currency,
        reason: sanitizeSyncDetail(input.reason, 300),
        evidence_due_by: evidenceDueDate,
        opened_at: ctx.occurredAt,
        resolved_at: null,
        last_event_id: ctx.eventId,
        created_at: now,
        updated_at: now,
      } as never);
  } else if (existingDispute.status === 'opened') {
    await algapayTables(ctx.trx, ctx.tenant)
      .disputes()
      .where({ connection_id: ctx.connectionId, dispute_id: input.disputeId })
      .update({
        evidence_due_by: evidenceDueDate,
        last_event_id: ctx.eventId ?? existingDispute.last_event_id,
        updated_at: now,
      } as never);
  }

  const existingTxn = await findTransactionIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.transactionId,
  );
  if (!existingTxn) {
    await algapayTables(ctx.trx, ctx.tenant)
      .transactionIdentities()
      .insert({
        tenant: ctx.tenant,
        connection_id: ctx.connectionId,
        transaction_id: input.transactionId,
        delegation_id: delegation?.delegation_id ?? originalTxn.delegation_id,
        original_transaction_id: input.originalTransactionId,
        transaction_kind: 'dispute_opened',
        amount_minor: input.amount,
        currency_code: currency,
        first_event_id: ctx.eventId,
        applied_at: now,
        metadata: JSON.stringify({
          dispute_id: input.disputeId,
          payment_id: input.paymentId,
          reason: sanitizeSyncDetail(input.reason, 300),
          evidence_due_by: input.evidenceDueBy,
          status: 'opened',
        }),
        created_at: now,
        updated_at: now,
      } as never);
  }

  if (delegation && (!existingDispute || existingDispute.status === 'opened')) {
    const prevCoord = normalizeCoordinationState(delegation.coordination_state);
    await ctx.tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegation.delegation_id, {
      coordination_state: {
        ...prevCoord,
        reconciliation_required: true,
        pending_action: 'reconciliation_required',
        active_dispute: {
          dispute_id: input.disputeId,
          payment_id: input.paymentId,
          original_transaction_id: input.originalTransactionId,
          amount_minor: input.amount,
          currency,
          reason: sanitizeSyncDetail(input.reason, 300),
          evidence_due_by: input.evidenceDueBy,
          opened_at: ctx.occurredAt.toISOString(),
        },
        last_reconciled_at: nowIso,
      },
    });
  }

  // Record operator-visible discrepancy without reversing AR yet.
  await recordBothDiscrepancies(ctx, {
    dedupeKey: `dispute:${input.disputeId}`,
    conflictKind: 'dispute_opened',
    delegationId: delegation?.delegation_id ?? null,
    invoiceId: delegation?.invoice_id ?? null,
    eventId: ctx.eventId,
    transactionId: input.transactionId,
    allocationId: input.allocationId,
    originalTransactionId: input.originalTransactionId,
    actualAmountMinor: input.amount,
    actualCurrency: currency,
    detail: `Dispute ${input.disputeId} opened (${sanitizeSyncDetail(input.reason, 200)}) for payment ${input.paymentId}.`,
    historyAction: 'dispute_opened',
    historyMetadata: {
      dispute_id: input.disputeId,
      evidence_due_by: input.evidenceDueBy,
      event_id: ctx.eventId,
    },
  });

  return { status: 'applied' };
}

async function applyDisputeResolved(
  ctx: MoneyExecutionContext,
  input: {
    requestId: string | null;
    externalReference: string | null;
    disputeId: string;
    paymentId: string;
    transactionId: string;
    allocationId: string;
    originalTransactionId: string;
    amount: number;
    currency: string;
    reason: string;
    status: Exclude<AlgapayDisputeStatus, 'opened'>;
  },
): Promise<AlgaPayEventHandlerOutcome> {
  const now = ctx.clock();
  const nowIso = now.toISOString();
  const currency = input.currency.trim().toUpperCase();

  const originalTxn = await findTransactionIdentityInTx(
    ctx.trx,
    ctx.tenant,
    ctx.connectionId,
    input.originalTransactionId,
  );
  if (!originalTxn) {
    const detail = `Original transaction "${input.originalTransactionId}" for dispute resolution "${input.disputeId}" was not found locally.`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `missing_original:${input.transactionId}`,
      conflictKind: 'identity',
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      actualAmountMinor: input.amount,
      actualCurrency: currency,
      detail,
      historyMetadata: { dispute_id: input.disputeId, outcome: input.status, event_id: ctx.eventId },
    });
    return { status: 'quarantined', discrepancyCode: 'original_transaction_not_found', detail };
  }

  const resolved = await resolveDelegationForMoneyEvent(ctx, input.requestId, input.externalReference);
  const delegation = resolved.ok
    ? resolved.delegation
    : originalTxn.delegation_id
      ? await ctx.tx.findDelegationById(ctx.tenant, originalTxn.delegation_id)
      : null;

  // Validate currency against the original transaction BEFORE mutating dispute, delegation, or discrepancy state.
  const expectedCurrency = (originalTxn.currency_code || '').trim().toUpperCase();
  if (!expectedCurrency || expectedCurrency !== currency) {
    const detail = `Currency mismatch on dispute resolution ${input.disputeId}: original transaction ${input.originalTransactionId} used ${expectedCurrency || 'unset'}, resolution reported ${currency}.`;
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `currency:${input.transactionId}`,
      conflictKind: 'currency',
      delegationId: delegation?.delegation_id ?? originalTxn.delegation_id ?? null,
      invoiceId: delegation?.invoice_id ?? null,
      eventId: ctx.eventId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      actualAmountMinor: input.amount,
      expectedCurrency: expectedCurrency || null,
      actualCurrency: currency,
      detail,
      historyMetadata: {
        dispute_id: input.disputeId,
        dispute_status: input.status,
        event_id: ctx.eventId,
      },
    });
    return { status: 'quarantined', discrepancyCode: 'currency_mismatch', detail };
  }

  // For `status === 'lost'`, apply the offsetting reversal BEFORE marking the dispute lost,
  // clearing active_dispute, or appending a reversal-posted audit entry. If the reversal is
  // quarantined, return immediately so dispute state stays intact for operator review.
  let reversalOutcome: AlgaPayEventHandlerOutcome = { status: 'applied' };
  if (input.status === 'lost') {
    reversalOutcome = await applyReversalCorrection(ctx, {
      kind: 'dispute_lost',
      requestId: input.requestId,
      externalReference: input.externalReference,
      paymentId: input.paymentId,
      transactionId: input.transactionId,
      allocationId: input.allocationId,
      originalTransactionId: input.originalTransactionId,
      amount: input.amount,
      currency,
      feeAmount: 0,
      referencePrefix: 'dispute',
      reason: `Dispute lost (${input.reason})`,
      notes: `AlgaPay dispute lost: ${input.disputeId} (${input.reason})`,
      metadata: {
        algapay_dispute_id: input.disputeId,
        dispute_reason: sanitizeSyncDetail(input.reason, 300),
        dispute_outcome: 'lost',
      },
      flagReconciliationRequired: true,
    });
    if (reversalOutcome.status === 'quarantined') {
      return reversalOutcome;
    }
  }

  // Upsert dispute row with resolved outcome.
  const existingDispute = await algapayTables(ctx.trx, ctx.tenant)
    .disputes()
    .where({ connection_id: ctx.connectionId, dispute_id: input.disputeId })
    .forUpdate()
    .first();

  if (existingDispute) {
    await algapayTables(ctx.trx, ctx.tenant)
      .disputes()
      .where({ connection_id: ctx.connectionId, dispute_id: input.disputeId })
      .update({
        status: input.status,
        evidence_due_by: null,
        resolved_at: existingDispute.resolved_at ?? ctx.occurredAt,
        resolution_transaction_id: input.transactionId,
        resolution_allocation_id: input.allocationId,
        last_event_id: ctx.eventId ?? existingDispute.last_event_id,
        updated_at: now,
      } as never);
  } else {
    await algapayTables(ctx.trx, ctx.tenant)
      .disputes()
      .insert({
        tenant: ctx.tenant,
        connection_id: ctx.connectionId,
        dispute_id: input.disputeId,
        payment_id: input.paymentId,
        transaction_id: input.transactionId,
        allocation_id: input.allocationId,
        original_transaction_id: input.originalTransactionId,
        delegation_id: delegation?.delegation_id ?? null,
        invoice_id: delegation?.invoice_id ?? null,
        status: input.status,
        amount_minor: input.amount,
        currency_code: currency,
        reason: sanitizeSyncDetail(input.reason, 300),
        evidence_due_by: null,
        opened_at: null,
        resolved_at: ctx.occurredAt,
        resolution_transaction_id: input.transactionId,
        resolution_allocation_id: input.allocationId,
        last_event_id: ctx.eventId,
        created_at: now,
        updated_at: now,
      } as never);
  }

  if (input.status === 'won') {
    const existingTxn = await findTransactionIdentityInTx(
      ctx.trx,
      ctx.tenant,
      ctx.connectionId,
      input.transactionId,
    );
    if (!existingTxn) {
      await algapayTables(ctx.trx, ctx.tenant)
        .transactionIdentities()
        .insert({
          tenant: ctx.tenant,
          connection_id: ctx.connectionId,
          transaction_id: input.transactionId,
          delegation_id: delegation?.delegation_id ?? originalTxn.delegation_id,
          original_transaction_id: input.originalTransactionId,
          transaction_kind: 'dispute_won',
          amount_minor: input.amount,
          currency_code: currency,
          first_event_id: ctx.eventId,
          applied_at: now,
          metadata: JSON.stringify({
            dispute_id: input.disputeId,
            payment_id: input.paymentId,
            reason: sanitizeSyncDetail(input.reason, 300),
            status: 'won',
          }),
          created_at: now,
          updated_at: now,
        } as never);
    }

    if (delegation) {
      const prevCoord = normalizeCoordinationState(delegation.coordination_state);
      await ctx.tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, delegation.delegation_id, {
        coordination_state: {
          ...prevCoord,
          active_dispute: null,
          last_dispute_outcome: 'won',
          last_reconciled_at: nowIso,
        },
      });
    }

    await resolveReconciliationDiscrepancyByDedupeKeyInTx(
      ctx.trx,
      ctx.tenant,
      ctx.connectionId,
      `dispute:${input.disputeId}`,
      {
        action: 'dispute_won',
        note: `Dispute ${input.disputeId} resolved in merchant's favor; original AR settlement stands.`,
        metadata: { dispute_id: input.disputeId, transaction_id: input.transactionId, event_id: ctx.eventId },
      },
      now,
    );

    return { status: 'applied' };
  }

  if (delegation) {
    const refreshed = await ctx.tx.findDelegationById(ctx.tenant, delegation.delegation_id);
    if (refreshed) {
      const prevCoord = normalizeCoordinationState(refreshed.coordination_state);
      await ctx.tx.updateDelegationReconciliation(ctx.tenant, ctx.connectionId, refreshed.delegation_id, {
        coordination_state: {
          ...prevCoord,
          active_dispute: null,
          last_dispute_outcome: 'lost',
          last_reconciled_at: nowIso,
        },
      });
    }
  }

  // Record the loss in the dispute discrepancy's immutable history (leaving it open for operator review).
  if (existingDispute?.status !== 'lost') {
    const existingDisc = await algapayTables(ctx.trx, ctx.tenant)
      .reconciliationDiscrepancies()
      .where({ connection_id: ctx.connectionId, dedupe_key: `dispute:${input.disputeId}` })
      .first();
    if (existingDisc) {
      await recordReconciliationDiscrepancyInTx(
        ctx.trx,
        ctx.tenant,
        ctx.connectionId,
        {
          dedupeKey: `dispute:${input.disputeId}`,
          conflictKind: 'dispute_opened',
          delegationId: delegation?.delegation_id ?? null,
          invoiceId: delegation?.invoice_id ?? null,
          eventId: ctx.eventId,
          transactionId: input.transactionId,
          allocationId: input.allocationId,
          originalTransactionId: input.originalTransactionId,
          actualAmountMinor: input.amount,
          actualCurrency: currency,
          detail: `Dispute ${input.disputeId} lost (${sanitizeSyncDetail(input.reason, 200)}); offsetting reversal posted.`,
          historyAction: 'dispute_lost',
          historyNote: `Dispute ${input.disputeId} resolved as lost; offsetting AR reversal posted.`,
          historyMetadata: {
            dispute_id: input.disputeId,
            transaction_id: input.transactionId,
            event_id: ctx.eventId,
          },
        },
        now,
      );
    }
  }

  return reversalOutcome;
}

// ── 6. payout.paid & payout.failed ───────────────────────────────────────────

async function applyPayoutEvent(
  ctx: MoneyExecutionContext,
  input: {
    payoutId: string;
    status: 'paid' | 'failed';
    currency: string;
    grossAmount: number;
    feeAmount: number;
    netAmount: number;
    paymentIds: string[];
    transactionIds: string[];
    arrivalDate: string;
    failureReason: string | null;
  },
): Promise<AlgaPayEventHandlerOutcome> {
  const now = ctx.clock();
  const currency = input.currency.trim().toUpperCase();
  const safeFailureReason = input.failureReason ? sanitizeSyncDetail(input.failureReason, 500) : null;

  await algapayTables(ctx.trx, ctx.tenant)
    .payouts()
    .insert({
      tenant: ctx.tenant,
      connection_id: ctx.connectionId,
      payout_id: input.payoutId,
      status: input.status,
      currency_code: currency,
      gross_amount_minor: input.grossAmount,
      fee_amount_minor: input.feeAmount,
      net_amount_minor: input.netAmount,
      payment_ids: JSON.stringify(input.paymentIds),
      transaction_ids: JSON.stringify(input.transactionIds),
      arrival_date: input.arrivalDate,
      paid_at: input.status === 'paid' ? ctx.occurredAt : null,
      failure_reason: input.status === 'failed' ? safeFailureReason : null,
      last_event_id: ctx.eventId,
      created_at: now,
      updated_at: now,
    } as never)
    .onConflict(['tenant', 'connection_id', 'payout_id'])
    .merge({
      status: input.status,
      currency_code: currency,
      gross_amount_minor: input.grossAmount,
      fee_amount_minor: input.feeAmount,
      net_amount_minor: input.netAmount,
      payment_ids: JSON.stringify(input.paymentIds),
      transaction_ids: JSON.stringify(input.transactionIds),
      arrival_date: input.arrivalDate,
      paid_at: input.status === 'paid' ? ctx.occurredAt : null,
      failure_reason: input.status === 'failed' ? safeFailureReason : null,
      last_event_id: ctx.eventId,
      updated_at: now,
    } as never);

  // Payout `fee_amount` often summarizes payment-level processing fees already recorded per
  // transaction. Record a separate `payout` fee record ONLY for any incremental fee above the
  // already-recorded processing fees for `transaction_ids` so fees are never double-counted.
  if (input.feeAmount > 0) {
    let recordedPaymentFees = 0;
    if (input.transactionIds.length > 0) {
      const sumRow = await algapayTables(ctx.trx, ctx.tenant)
        .feeRecords()
        .where({ connection_id: ctx.connectionId, fee_kind: 'processing' })
        .whereIn('transaction_id', input.transactionIds)
        .sum('amount_minor as total')
        .first<{ total?: string | number | null }>();
      recordedPaymentFees = Number.parseInt(String(sumRow?.total ?? '0'), 10) || 0;
    }
    const incrementalPayoutFee = input.feeAmount - recordedPaymentFees;
    if (incrementalPayoutFee > 0) {
      await insertFeeRecordIdempotentlyInTx(ctx.trx, ctx.tenant, ctx.connectionId, {
        transactionId: input.payoutId,
        feeKind: 'payout',
        invoiceId: null,
        delegationId: null,
        amountMinor: incrementalPayoutFee,
        currencyCode: currency,
        method: null,
        occurredAt: ctx.occurredAt,
        sourceEventId: ctx.eventId,
        now,
      });
    }
  }

  if (input.status === 'failed') {
    await recordBothDiscrepancies(ctx, {
      dedupeKey: `payout_failed:${input.payoutId}`,
      conflictKind: 'payout_failed',
      eventId: ctx.eventId,
      transactionId: input.payoutId,
      actualAmountMinor: input.netAmount,
      actualCurrency: currency,
      detail: `Payout ${input.payoutId} failed: ${safeFailureReason ?? 'settlement failed'}.`,
      historyAction: 'payout_failed',
      historyMetadata: {
        payout_id: input.payoutId,
        arrival_date: input.arrivalDate,
        event_id: ctx.eventId,
      },
    });
  } else {
    await resolveReconciliationDiscrepancyByDedupeKeyInTx(
      ctx.trx,
      ctx.tenant,
      ctx.connectionId,
      `payout_failed:${input.payoutId}`,
      {
        action: 'payout_paid',
        note: `Payout ${input.payoutId} completed and settled.`,
        metadata: { payout_id: input.payoutId, arrival_date: input.arrivalDate, event_id: ctx.eventId },
      },
      now,
    );
  }

  return { status: 'applied' };
}

// ── Event Context Builder ────────────────────────────────────────────────────

function buildEventExecutionContext(ctx: AlgaPayEventHandlerContext): MoneyExecutionContext | null {
  if (!ctx.tx.knexTx) {
    // Pure in-memory unit-test store without Knex cannot touch invoice_payments/transactions.
    return null;
  }
  return {
    tenant: ctx.tenant,
    connectionId: ctx.connectionId,
    tx: ctx.tx,
    trx: ctx.tx.knexTx,
    rootKnex: ctx.rootKnex,
    collectionEnabled: ctx.collectionEnabled,
    collectionUnknown: ctx.collectionUnknown,
    accountingConnections: ctx.accountingConnections,
    clock: ctx.clock,
    externalReferenceResolver: ctx.externalReferenceResolver,
    onAfterCommit: ctx.onAfterCommit ?? (() => undefined),
    eventId: ctx.event.event_id,
    occurredAt: new Date(ctx.event.occurred_at),
  };
}

// ── Snapshot Reconciler ──────────────────────────────────────────────────────

async function reconcileSnapshotTransaction(
  baseCtx: Omit<MoneyExecutionContext, 'occurredAt'>,
  payment: Payment,
): Promise<void> {
  const occurredAt = new Date(payment.settled_at ?? payment.updated_at ?? payment.created_at);
  const ctx: MoneyExecutionContext = { ...baseCtx, occurredAt };

  if (payment.status === 'processing') {
    await applyPaymentProcessing(ctx, {
      requestId: payment.request_id,
      externalReference: payment.external_reference,
      paymentId: payment.payment_id,
      transactionId: payment.transaction_id,
      allocationId: payment.allocation_id,
      attemptId: payment.attempt_id,
      method: payment.method,
      amount: payment.amount,
      feeAmount: payment.fee_amount,
      currency: payment.currency,
    });
    return;
  }

  if (payment.status === 'failed') {
    await applyPaymentFailed(ctx, {
      requestId: payment.request_id,
      externalReference: payment.external_reference,
      paymentId: payment.payment_id,
      transactionId: payment.transaction_id,
      allocationId: payment.allocation_id,
      attemptId: payment.attempt_id,
      method: payment.method,
      amount: payment.amount,
      currency: payment.currency,
      failureCode: payment.failure_code,
      failureMessage: payment.failure_message,
    });
    return;
  }

  // Any settled or post-settlement status ('succeeded', 'returned', 'refunded',
  // 'partially_refunded', 'disputed') must ensure the original gross payment & processing
  // fee are applied once BEFORE `snapshot.reversals` processes corrections referencing
  // `original_transaction_id`.
  await applyPaymentSucceeded(ctx, {
    requestId: payment.request_id,
    externalReference: payment.external_reference,
    paymentId: payment.payment_id,
    transactionId: payment.transaction_id,
    allocationId: payment.allocation_id,
    attemptId: payment.attempt_id,
    method: payment.method,
    amount: payment.amount,
    feeAmount: payment.fee_amount,
    currency: payment.currency,
  });
}

async function reconcileSnapshotReversal(
  baseCtx: Omit<MoneyExecutionContext, 'occurredAt'>,
  reversal: SnapshotReversal,
): Promise<void> {
  const occurredAt = new Date(reversal.occurred_at);
  const ctx: MoneyExecutionContext = { ...baseCtx, occurredAt };
  const normalizedStatus = reversal.status.trim().toLowerCase();

  if (reversal.kind === 'return') {
    if (normalizedStatus !== 'returned' && normalizedStatus !== 'succeeded') return;
    await applyReversalCorrection(ctx, {
      kind: 'payment_return',
      requestId: reversal.request_id,
      externalReference: reversal.external_reference,
      paymentId: reversal.payment_id,
      transactionId: reversal.transaction_id,
      allocationId: reversal.allocation_id,
      originalTransactionId: reversal.original_transaction_id,
      amount: reversal.amount,
      currency: reversal.currency,
      feeAmount: 0,
      feeKind: 'return',
      referencePrefix: 'reversal',
      reason: reversal.reason,
      notes: `AlgaPay payment returned: ${reversal.reason}`,
      metadata: {
        reversal_id: reversal.reversal_id,
        return_reason: sanitizeSyncDetail(reversal.reason, 300),
      },
      flagReconciliationRequired: true,
    });
    return;
  }

  if (reversal.kind === 'refund') {
    if (normalizedStatus !== 'succeeded' && normalizedStatus !== 'failed') return;
    await applyRefundEvidence(ctx, {
      status: normalizedStatus,
      refundId: null,
      snapshotReversalId: reversal.reversal_id,
      requestId: reversal.request_id,
      externalReference: reversal.external_reference,
      paymentId: reversal.payment_id,
      transactionId: reversal.transaction_id,
      allocationId: reversal.allocation_id,
      originalTransactionId: reversal.original_transaction_id,
      amount: reversal.amount,
      currency: reversal.currency,
      reason: reversal.reason,
      failureReason: normalizedStatus === 'failed' ? reversal.reason : null,
    });
    return;
  }

  if (reversal.kind === 'dispute') {
    if (normalizedStatus === 'opened') {
      await applyDisputeOpened(ctx, {
        requestId: reversal.request_id,
        externalReference: reversal.external_reference,
        disputeId: reversal.reversal_id,
        paymentId: reversal.payment_id,
        transactionId: reversal.transaction_id,
        allocationId: reversal.allocation_id,
        originalTransactionId: reversal.original_transaction_id,
        amount: reversal.amount,
        currency: reversal.currency,
        reason: reversal.reason,
        evidenceDueBy: null,
      });
      return;
    }
    if (normalizedStatus === 'won' || normalizedStatus === 'lost') {
      await applyDisputeResolved(ctx, {
        requestId: reversal.request_id,
        externalReference: reversal.external_reference,
        disputeId: reversal.reversal_id,
        paymentId: reversal.payment_id,
        transactionId: reversal.transaction_id,
        allocationId: reversal.allocation_id,
        originalTransactionId: reversal.original_transaction_id,
        amount: reversal.amount,
        currency: reversal.currency,
        reason: reversal.reason,
        status: normalizedStatus,
      });
    }
  }
}

export async function reconcileMoneyFromSnapshot(
  ctx: AlgaPaySnapshotReconcilerContext,
): Promise<void> {
  if (!ctx.tx.knexTx) {
    return;
  }

  // Evaluate no-effect resolutions against all reversal claims in this snapshot.
  // Apply them under the same locks once every conflicting refund has been identified.
  const refundStatuses = new Map<string, string>();
  const conflictingRefunds = new Set<string>();
  for (const reversal of ctx.snapshot.reversals) {
    const status = reversal.status.trim().toLowerCase();
    if (reversal.kind !== 'refund' || (status !== 'succeeded' && status !== 'failed')) continue;
    const key = refundIdentityDedupeKey(reversal.transaction_id, reversal.original_transaction_id);
    const earlier = refundStatuses.get(key);
    if (earlier && earlier !== status) conflictingRefunds.add(key);
    refundStatuses.set(key, status);
  }
  const deferredSuccessSettlements: Array<() => Promise<void>> = [];
  const failureResolutions: Array<() => Promise<void>> = [];
  const verifications: Array<() => Promise<void>> = [];
  const legacyRefunds: Array<() => Promise<void>> = [];
  const baseCtx: Omit<MoneyExecutionContext, 'occurredAt'> = {
    tenant: ctx.tenant,
    connectionId: ctx.connectionId,
    tx: ctx.tx,
    trx: ctx.tx.knexTx,
    rootKnex: ctx.rootKnex,
    collectionEnabled: ctx.collectionEnabled,
    collectionUnknown: ctx.collectionUnknown,
    accountingConnections: ctx.accountingConnections,
    clock: ctx.clock,
    externalReferenceResolver: ctx.externalReferenceResolver,
    onAfterCommit: ctx.onAfterCommit ?? (() => undefined),
    recordSnapshotDiscrepancy: ctx.recordDiscrepancy,
    refundSnapshot: {
      generatedAt: ctx.snapshot.generated_at,
      highWaterSequence: ctx.snapshot.high_water_sequence,
      reversals: ctx.snapshot.reversals,
      conflictingRefunds,
      matchedFailures: new Map(),
      deferFailureResolution: (resolve, settlesDeferredSuccess) => {
        (settlesDeferredSuccess ? deferredSuccessSettlements : failureResolutions).push(resolve);
      },
      deferVerification: verify => { verifications.push(verify); },
      deferLegacy: apply => { legacyRefunds.push(apply); },
    },
    eventId: null,
  };

  const priorHolds = await refundIdentityDiscrepancies(ctx.tx.knexTx, ctx.tenant, ctx.connectionId)
    .whereRaw("coalesce(history->-1->>'action', '') <> ?", [REFUND_IDENTITY_VERIFIED]);
  baseCtx.refundSnapshot!.priorHolds = new Map(priorHolds.map(review => [review.discrepancy_id, review]));

  // Phase 1: Reconcile transactions (payments) first so `original_transaction_id` rows
  // exist before reversals are applied.
  for (const payment of ctx.snapshot.transactions) {
    await reconcileSnapshotTransaction(baseCtx, payment);
  }

  // Phase 2: Reconcile reversals (returns, refunds, disputes) referencing original transactions.
  for (const reversal of ctx.snapshot.reversals) {
    await reconcileSnapshotReversal(baseCtx, reversal);
  }
  // A failed refund contradicted by this snapshot accounts for nothing, whichever held row is judged first.
  baseCtx.refundSnapshot!.contradictedRefunds = new Set(conflictingRefunds);
  // A deferred success and a separate refund listed beside its failure would otherwise hold each other.
  for (const settle of deferredSuccessSettlements) {
    await settle();
  }
  // Before failure resolutions: a row still held here must be able to keep a failure unresolved.
  for (const apply of legacyRefunds) {
    await apply();
  }
  for (const resolve of failureResolutions) {
    await resolve();
  }
  for (const verify of verifications) {
    await verify();
  }
}

// ── Registry Registration ────────────────────────────────────────────────────

/**
 * Registers all 10 AlgaPay financial event handlers plus the money snapshot reconciler
 * on an `AlgaPaySyncHandlerRegistry`.
 */
export function registerAlgaPayMoneyPostingHandlers(
  registry: AlgaPaySyncHandlerRegistry,
  options: RegisterHandlerOptions = {},
): AlgaPaySyncHandlerRegistry {
  registry.registerEventHandler(
    'payment.processing',
    async (ctx) => {
      const execCtx = buildEventExecutionContext(ctx);
      if (!execCtx) return { status: 'ignored' };
      const parsed = PaymentMoneyEventPayloadSchema.safeParse(ctx.event.payload);
      if (!parsed.success) {
        return {
          status: 'quarantined',
          discrepancyCode: 'invalid_payment_processing_payload',
          detail: 'payment.processing payload failed v1 schema validation.',
        };
      }
      const p = parsed.data;
      return applyPaymentProcessing(execCtx, {
        requestId: ctx.event.request_id,
        externalReference: ctx.event.external_reference,
        paymentId: p.payment_id,
        transactionId: p.transaction_id,
        allocationId: p.allocation_id,
        attemptId: p.attempt_id,
        method: p.method,
        amount: p.amount,
        feeAmount: p.fee_amount,
        currency: p.currency,
      });
    },
    options,
  );

  registry.registerEventHandler(
    'payment.succeeded',
    async (ctx) => {
      const execCtx = buildEventExecutionContext(ctx);
      if (!execCtx) return { status: 'ignored' };
      const parsed = PaymentMoneyEventPayloadSchema.safeParse(ctx.event.payload);
      if (!parsed.success) {
        return {
          status: 'quarantined',
          discrepancyCode: 'invalid_payment_succeeded_payload',
          detail: 'payment.succeeded payload failed v1 schema validation.',
        };
      }
      const p = parsed.data;
      return applyPaymentSucceeded(execCtx, {
        requestId: ctx.event.request_id,
        externalReference: ctx.event.external_reference,
        paymentId: p.payment_id,
        transactionId: p.transaction_id,
        allocationId: p.allocation_id,
        attemptId: p.attempt_id,
        method: p.method,
        amount: p.amount,
        feeAmount: p.fee_amount,
        currency: p.currency,
      });
    },
    options,
  );

  registry.registerEventHandler(
    'payment.failed',
    async (ctx) => {
      const execCtx = buildEventExecutionContext(ctx);
      if (!execCtx) return { status: 'ignored' };
      const parsed = PaymentMoneyEventPayloadSchema.safeParse(ctx.event.payload);
      if (!parsed.success) {
        return {
          status: 'quarantined',
          discrepancyCode: 'invalid_payment_failed_payload',
          detail: 'payment.failed payload failed v1 schema validation.',
        };
      }
      const p = parsed.data;
      return applyPaymentFailed(execCtx, {
        requestId: ctx.event.request_id,
        externalReference: ctx.event.external_reference,
        paymentId: p.payment_id,
        transactionId: p.transaction_id,
        allocationId: p.allocation_id,
        attemptId: p.attempt_id,
        method: p.method,
        amount: p.amount,
        currency: p.currency,
        failureCode: p.failure_code ?? null,
        failureMessage: p.failure_message ?? null,
      });
    },
    options,
  );

  registry.registerEventHandler(
    'payment.returned',
    async (ctx) => {
      const execCtx = buildEventExecutionContext(ctx);
      if (!execCtx) return { status: 'ignored' };
      const parsed = PaymentReturnedEventPayloadSchema.safeParse(ctx.event.payload);
      if (!parsed.success) {
        return {
          status: 'quarantined',
          discrepancyCode: 'invalid_payment_returned_payload',
          detail: 'payment.returned payload failed v1 schema validation.',
        };
      }
      const p = parsed.data;
      const reason = `${p.return_code}: ${p.return_reason}`;
      return applyReversalCorrection(execCtx, {
        kind: 'payment_return',
        requestId: ctx.event.request_id,
        externalReference: ctx.event.external_reference,
        paymentId: p.payment_id,
        transactionId: p.transaction_id,
        allocationId: p.allocation_id,
        originalTransactionId: p.original_transaction_id,
        amount: p.amount,
        currency: p.currency,
        feeAmount: p.fee_amount,
        feeKind: 'return',
        method: p.method,
        referencePrefix: 'reversal',
        reason,
        notes: `AlgaPay payment returned (${reason})`,
        metadata: {
          return_code: sanitizeSyncDetail(p.return_code, 64),
          return_reason: sanitizeSyncDetail(p.return_reason, 300),
          return_fee_minor: p.fee_amount,
          algapay_method: p.method,
        },
        flagReconciliationRequired: true,
      });
    },
    options,
  );

  for (const status of ['succeeded', 'failed'] as const) {
    registry.registerEventHandler(
      `refund.${status}`,
      async (ctx) => {
        const execCtx = buildEventExecutionContext(ctx);
        if (!execCtx) return { status: 'ignored' };
        const parsed = RefundEventPayloadSchema.safeParse(ctx.event.payload);
        if (!parsed.success || parsed.data.status !== status) {
          return {
            status: 'quarantined',
            discrepancyCode: `invalid_refund_${status}_payload`,
            detail: `refund.${status} payload failed v1 outcome validation.`,
          };
        }
        const p = parsed.data;
        return applyRefundEvidence({ ...execCtx, eventSequence: ctx.event.sequence }, {
          status,
          refundId: p.refund_id,
          snapshotReversalId: null,
          requestId: ctx.event.request_id,
          externalReference: ctx.event.external_reference,
          paymentId: p.payment_id,
          transactionId: p.transaction_id,
          allocationId: p.allocation_id,
          originalTransactionId: p.original_transaction_id,
          amount: p.amount,
          currency: p.currency,
          reason: p.reason,
          failureReason: p.failure_reason ?? null,
        });
      },
      options,
    );
  }

  registry.registerEventHandler(
    'dispute.opened',
    async (ctx) => {
      const execCtx = buildEventExecutionContext(ctx);
      if (!execCtx) return { status: 'ignored' };
      const parsed = DisputeEventPayloadSchema.safeParse(ctx.event.payload);
      if (!parsed.success) {
        return {
          status: 'quarantined',
          discrepancyCode: 'invalid_dispute_opened_payload',
          detail: 'dispute.opened payload failed v1 schema validation.',
        };
      }
      const p = parsed.data;
      return applyDisputeOpened(execCtx, {
        requestId: ctx.event.request_id,
        externalReference: ctx.event.external_reference,
        disputeId: p.dispute_id,
        paymentId: p.payment_id,
        transactionId: p.transaction_id,
        allocationId: p.allocation_id,
        originalTransactionId: p.original_transaction_id,
        amount: p.amount,
        currency: p.currency,
        reason: p.reason,
        evidenceDueBy: p.evidence_due_by ?? null,
      });
    },
    options,
  );

  registry.registerEventHandler(
    'dispute.resolved',
    async (ctx) => {
      const execCtx = buildEventExecutionContext(ctx);
      if (!execCtx) return { status: 'ignored' };
      const parsed = DisputeEventPayloadSchema.safeParse(ctx.event.payload);
      if (!parsed.success || (parsed.data.status !== 'won' && parsed.data.status !== 'lost')) {
        return {
          status: 'quarantined',
          discrepancyCode: 'invalid_dispute_resolved_payload',
          detail: 'dispute.resolved payload failed v1 schema validation or lacked won/lost status.',
        };
      }
      const p = parsed.data;
      return applyDisputeResolved(execCtx, {
        requestId: ctx.event.request_id,
        externalReference: ctx.event.external_reference,
        disputeId: p.dispute_id,
        paymentId: p.payment_id,
        transactionId: p.transaction_id,
        allocationId: p.allocation_id,
        originalTransactionId: p.original_transaction_id,
        amount: p.amount,
        currency: p.currency,
        reason: p.reason,
        status: p.status as 'won' | 'lost',
      });
    },
    options,
  );

  registry.registerEventHandler(
    'payout.paid',
    async (ctx) => {
      const execCtx = buildEventExecutionContext(ctx);
      if (!execCtx) return { status: 'ignored' };
      const parsed = PayoutEventPayloadSchema.safeParse(ctx.event.payload);
      if (!parsed.success) {
        return {
          status: 'quarantined',
          discrepancyCode: 'invalid_payout_paid_payload',
          detail: 'payout.paid payload failed v1 schema validation.',
        };
      }
      const p = parsed.data;
      return applyPayoutEvent(execCtx, {
        payoutId: p.payout_id,
        status: 'paid',
        currency: p.currency,
        grossAmount: p.gross_amount,
        feeAmount: p.fee_amount,
        netAmount: p.net_amount,
        paymentIds: p.payment_ids,
        transactionIds: p.transaction_ids,
        arrivalDate: p.arrival_date,
        failureReason: null,
      });
    },
    options,
  );

  registry.registerEventHandler(
    'payout.failed',
    async (ctx) => {
      const execCtx = buildEventExecutionContext(ctx);
      if (!execCtx) return { status: 'ignored' };
      const parsed = PayoutEventPayloadSchema.safeParse(ctx.event.payload);
      if (!parsed.success) {
        return {
          status: 'quarantined',
          discrepancyCode: 'invalid_payout_failed_payload',
          detail: 'payout.failed payload failed v1 schema validation.',
        };
      }
      const p = parsed.data;
      return applyPayoutEvent(execCtx, {
        payoutId: p.payout_id,
        status: 'failed',
        currency: p.currency,
        grossAmount: p.gross_amount,
        feeAmount: p.fee_amount,
        netAmount: p.net_amount,
        paymentIds: p.payment_ids,
        transactionIds: p.transaction_ids,
        arrivalDate: p.arrival_date,
        failureReason: p.failure_reason ?? null,
      });
    },
    options,
  );

  registry.registerSnapshotReconciler(
    ALGAPAY_MONEY_SNAPSHOT_RECONCILER_NAME,
    reconcileMoneyFromSnapshot,
    options,
  );

  return registry;
}

// Keep unused logger reference clean for future diagnostics if needed.
void logger;
