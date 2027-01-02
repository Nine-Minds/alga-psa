import { ALGAPAY_WITHDRAW_RETIRED_REPAYMENT } from './repaymentReleaseHandler';
import { prepareAdjustmentAccounting } from '../accountingSync/algapayAccounting';
import logger from '@alga-psa/core/logger';
import {
  AlgaPayAuthError,
  AlgaPayConflictError,
  AlgaPayCursorExpiredError,
  AlgaPayTransportError,
  PaymentRequestLifecyclePayloadSchema,
  PaymentRequestSchema,
  evaluateEventBatch,
  formatEventCursor,
  type AlgaPayClient,
  type AlgaPayCompleteSnapshot,
  type AlgaPayEventEnvelope,
  type AlgaPayRetryConfig,
  type ConnectionCredentials,
  type EventStreamAnomaly,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import type {
  AlgapayCommandOutboxRow,
  AlgapayConnectionRow,
  AlgapayConnectionStateJson,
  AlgapayInvoiceDelegationRow,
  AlgapayMerchantMappingRow,
} from '@alga-psa/db';
import {
  createAlgaPayClient,
  deriveInstallationRef,
  type AlgaPayServerConfig,
} from './connectionConfig';
import { applyAlgaPayReservationEventUpdate } from './confirmationHandlers';
import type { AlgapayDelegationReconciliationPatch } from './connectionStore';
import {
  buildDelegationPatchFromLifecycleEvent,
  buildDelegationPatchFromRemoteRequest,
} from './delegationMutationGuard';
import { AlgaPayPublishGate } from './publishGate';
import { assertDelegationMatchesMapping, type ResolvedAlgaPayRoute } from './routing';
import {
  getAlgaPaySyncObservability,
  type AlgaPaySyncObservabilityOptions,
  type AlgaPaySyncObservabilityReport,
} from './syncObservability';
import {
  ALGAPAY_DEFAULT_OUTBOX_POLICY,
  ALGAPAY_EVENT_POLLER_BOUNDS,
  ALGAPAY_SNAPSHOT_BOUNDS,
  classifyOutboxCommandError,
  computeNextAttemptDelayMs,
  encodeAlgaPaySchemaVersion,
  evaluateCommandDispatchGate,
  sanitizeSyncDetail,
  sanitizeSyncErrorCode,
  type AlgaPayOutboxRetryPolicy,
  type OutboxCommandErrorClassification,
} from './syncPolicy';
import {
  AlgaPaySyncHandlerRegistry,
  createAlgaPaySyncHandlerRegistry,
  type AlgaPayCommandHandler,
  type AlgaPayCommandHandlerContext,
  type AlgaPaySnapshotDiscrepancyInput,
} from './syncRegistryCore';
import type { AlgaPaySyncStore, AlgaPaySyncTx, AlgapayCommandEnqueueInput } from './syncStore';
import {
  AlgaPayConnectionError,
  AlgaPayPublishGateError,
  algaPayCredentialsSecretName,
  algaPayPollHandleSecretName,
  type AlgaPaySecretStore,
} from './types';

/**
 * Generic, durable, outbound-only AlgaPay sync engine (plan pl-9b55ce36, slice S5, F005).
 *
 * Shared identically across hosted (EE) and appliance (CE) builds with zero EE imports:
 *  - Outbox dispatcher executing queued outbound commands through S4's `AlgaPayPublishGate`
 *    with stable `Idempotency-Key`, bounded exponential backoff + jitter + `Retry-After`,
 *    409 canonical-state conflict resolution, and validation parking.
 *  - Bounded `GET /v1/events` poller applying deduplicated events and advancing
 *    `algapay_event_cursors` in one local PostgreSQL transaction, stopping immediately on
 *    sequence gaps, out-of-order sequences, or unknown financial `schema_version`.
 *  - Paginated `GET /v1/snapshot` repair reconciling delegations and registered reconcilers
 *    at a consistent `snapshot_id` + `high_water_cursor`, then resuming event polling after it.
 */

const TOKEN_SKEW_MS = 30_000;
const MAX_STORED_DISCREPANCIES = 100;

const STRUCTURAL_REPAIR_REASONS = new Set([
  'sequence_gap',
  'out_of_order',
  'cursor_expired',
  'unknown_financial_schema_version',
  'restore',
]);

const PAYMENT_REQUEST_LIFECYCLE_EVENTS = new Set([
  'payment_request.created',
  'payment_request.amended',
  'payment_request.authority_renewed',
  'payment_request.authority_expired',
  'payment_request.withdrawn',
]);

export interface AlgaPayEventPollerOptions {
  /** Events per page (default 50, hard max 200). */
  limit: number;
  /** Bounded long-poll wait seconds on the first page (default 0, hard max 25). */
  waitSeconds: number;
  /** Hard upper bound on event pages fetched per poll cycle (default 10, hard max 50). */
  maxPages: number;
  /** Automatically run snapshot repair & resume after gap, reorder, unknown schema, or 410 (default true). */
  autoRepair: boolean;
  /** Upper bound on automatic snapshot repairs per poll cycle (default 2, hard max 5). */
  maxRepairsPerCycle: number;
}

export interface AlgaPaySnapshotRepairOptions {
  /** Items per snapshot page (default 50, hard max 200). */
  limit: number;
  /** Maximum snapshot pages before aborting (default 100, hard max 500). */
  maxPages: number;
}

export interface AlgaPaySyncEngineDeps {
  store: AlgaPaySyncStore;
  secrets: AlgaPaySecretStore;
  config: AlgaPayServerConfig;
  registry?: AlgaPaySyncHandlerRegistry;
  publishGate?: AlgaPayPublishGate;
  clock?: () => Date;
  rng?: () => number;
  /** Override for tests (e.g. point at the S1 simulator). */
  clientFactory?: (
    accessToken?: string,
    options?: { writerGeneration?: number; retry?: AlgaPayRetryConfig },
  ) => AlgaPayClient;
  /** Local recovery for held initial publications, before remote dispatch. */
  recoverInvoiceCredit?: (tenant: string, now: Date) => Promise<void>;
  outboxPolicy?: Partial<AlgaPayOutboxRetryPolicy>;
  pollerOptions?: Partial<AlgaPayEventPollerOptions>;
  snapshotOptions?: Partial<AlgaPaySnapshotRepairOptions>;
  /** New collection admission and eligible zero-cash status rules. */
  isCollectionEnabled?: (tenant: string) => Promise<boolean | 'unknown'>;
  /** Optional resolver mapping a local delegation row to its remote `external_reference`. */
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
}

export interface EnqueueAlgaPayCommandInput extends AlgapayCommandEnqueueInput {
  tenant: string;
}

export interface AlgaPayOutboxDispatchSummary {
  connectionId: string;
  claimed: number;
  succeeded: number;
  retried: number;
  deferred: number;
  parked: number;
  cancelled: number;
  stoppedReason: string | null;
}

export interface AlgaPaySnapshotRepairResult {
  connectionId: string;
  snapshotId: string;
  highWaterCursor: string;
  highWaterSequence: number;
  pageCount: number;
  reconciledDelegations: number;
  discrepanciesRecorded: number;
}

export interface AlgaPayEventPollResult {
  connectionId: string;
  pagesFetched: number;
  eventsAccepted: number;
  eventsApplied: number;
  eventsIgnored: number;
  eventsQuarantined: number;
  duplicatesSkipped: number;
  repairsTriggered: number;
  lastCursor: string | null;
  lastSequence: number;
  anomalies: EventStreamAnomaly[];
  stoppedReason:
    | 'caught_up'
    | 'max_pages'
    | 'skipped_ineligible'
    | 'sequence_gap'
    | 'out_of_order'
    | 'unknown_financial_schema_version'
    | 'cursor_expired'
    | 'fenced'
    | 'revoked'
    | 'offline';
}

export interface AlgaPayConnectionSyncResult {
  connectionId: string;
  skipped: boolean;
  skipReason?: string;
  initialRepair: AlgaPaySnapshotRepairResult | null;
  poll: AlgaPayEventPollResult | null;
  outbox: AlgaPayOutboxDispatchSummary | null;
  errorCode?: string;
}

export interface AlgaPayTenantSyncResult {
  tenant: string;
  skipped: boolean;
  connectionsProcessed: number;
  connectionsFailed: number;
  results: AlgaPayConnectionSyncResult[];
}

type StoredDiscrepancy = NonNullable<
  NonNullable<AlgapayConnectionStateJson['sync']>['discrepancies']
>[number];

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function mergeDiscrepancies(
  existing: StoredDiscrepancy[] | undefined,
  additions: StoredDiscrepancy[],
): StoredDiscrepancy[] {
  if (additions.length === 0) return existing ? [...existing] : [];
  const byKey = new Map<string, StoredDiscrepancy>();
  for (const item of existing ?? []) {
    byKey.set(`${item.code}|${item.entity_type}|${item.entity_ref}`, item);
  }
  for (const item of additions) {
    byKey.set(`${item.code}|${item.entity_type}|${item.entity_ref}`, item);
  }
  const merged = [...byKey.values()];
  if (merged.length > MAX_STORED_DISCREPANCIES) {
    return merged.slice(merged.length - MAX_STORED_DISCREPANCIES);
  }
  return merged;
}

/**
 * Transactional enqueue helper suitable for callers (like S7 invoice finalization)
 * that already hold an active `AlgaPaySyncTx`.
 */
export async function enqueueAlgaPayCommandInTx(
  tx: AlgaPaySyncTx,
  input: EnqueueAlgaPayCommandInput,
): Promise<{ command: AlgapayCommandOutboxRow; created: boolean }> {
  if (!input.operation.trim()) {
    throw new Error('AlgaPay outbox command operation must be non-empty.');
  }
  if (!input.idempotencyKey.trim()) {
    throw new Error('AlgaPay outbox command idempotencyKey must be non-empty.');
  }
  return tx.insertCommand(input.tenant, {
    connectionId: input.connectionId,
    delegationId: input.delegationId ?? null,
    operation: input.operation.trim(),
    idempotencyKey: input.idempotencyKey.trim(),
    payload: input.payload,
    nextAttemptAt: input.nextAttemptAt,
    initialStatus: input.initialStatus,
  });
}

export class AlgaPaySyncEngine {
  readonly registry: AlgaPaySyncHandlerRegistry;
  private readonly clock: () => Date;
  private readonly rng: () => number;
  private readonly outboxPolicy: AlgaPayOutboxRetryPolicy;
  private readonly pollerOptions: AlgaPayEventPollerOptions;
  private readonly snapshotOptions: AlgaPaySnapshotRepairOptions;
  private readonly publishGate: AlgaPayPublishGate;

  constructor(private readonly deps: AlgaPaySyncEngineDeps) {
    this.registry = deps.registry ?? createAlgaPaySyncHandlerRegistry();
    this.clock = deps.clock ?? (() => new Date());
    this.rng = deps.rng ?? (() => Math.random());
    this.outboxPolicy = {
      ...ALGAPAY_DEFAULT_OUTBOX_POLICY,
      ...(deps.outboxPolicy ?? {}),
    };
    this.pollerOptions = {
      limit: clampInt(
        deps.pollerOptions?.limit ?? ALGAPAY_EVENT_POLLER_BOUNDS.defaultLimit,
        1,
        ALGAPAY_EVENT_POLLER_BOUNDS.maxLimit,
      ),
      waitSeconds: clampInt(
        deps.pollerOptions?.waitSeconds ?? ALGAPAY_EVENT_POLLER_BOUNDS.defaultWaitSeconds,
        0,
        ALGAPAY_EVENT_POLLER_BOUNDS.maxWaitSeconds,
      ),
      maxPages: clampInt(
        deps.pollerOptions?.maxPages ?? ALGAPAY_EVENT_POLLER_BOUNDS.defaultMaxPages,
        1,
        ALGAPAY_EVENT_POLLER_BOUNDS.maxMaxPages,
      ),
      autoRepair: deps.pollerOptions?.autoRepair ?? true,
      maxRepairsPerCycle: clampInt(
        deps.pollerOptions?.maxRepairsPerCycle ??
          ALGAPAY_EVENT_POLLER_BOUNDS.defaultMaxRepairsPerCycle,
        0,
        ALGAPAY_EVENT_POLLER_BOUNDS.maxRepairsPerCycle,
      ),
    };
    this.snapshotOptions = {
      limit: clampInt(
        deps.snapshotOptions?.limit ?? ALGAPAY_SNAPSHOT_BOUNDS.defaultLimit,
        1,
        ALGAPAY_SNAPSHOT_BOUNDS.maxLimit,
      ),
      maxPages: clampInt(
        deps.snapshotOptions?.maxPages ?? ALGAPAY_SNAPSHOT_BOUNDS.defaultMaxPages,
        1,
        ALGAPAY_SNAPSHOT_BOUNDS.maxMaxPages,
      ),
    };

    // Outbox retries are durably owned by `algapay_command_outbox`, so per-attempt
    // HTTP calls inside the publish gate use `maxAttempts: 1`.
    this.publishGate =
      deps.publishGate ??
      new AlgaPayPublishGate({
        store: deps.store,
        secrets: deps.secrets,
        config: deps.config,
        clock: this.clock,
        clientFactory: (accessToken, opts) =>
          this.buildClient(accessToken, {
            writerGeneration: opts?.writerGeneration,
            retry: { maxAttempts: 1 },
          }),
      });
  }

  // ── Command Enqueueing ───────────────────────────────────────────────────

  async enqueueCommand(
    input: EnqueueAlgaPayCommandInput,
  ): Promise<{ command: AlgapayCommandOutboxRow; created: boolean }> {
    return this.deps.store.connectionTransaction(input.tenant, input.connectionId, (tx) =>
      enqueueAlgaPayCommandInTx(tx, input),
    );
  }

  // ── Connection Repair / Offline Bookkeeping ──────────────────────────────

  /**
   * Marks a connection as requiring sync reconciliation (e.g. after network outage or restore)
   * without touching credentials or financial history.
   */
  async markConnectionNeedsRepair(
    tenant: string,
    connectionId: string,
    reason: string,
    options: { markOffline?: boolean } = {},
  ): Promise<void> {
    const nowIso = this.clock().toISOString();
    const safeReason = sanitizeSyncErrorCode(reason);
    await this.deps.store.connectionTransaction(tenant, connectionId, async (tx) => {
      const row = await tx.findById(tenant, connectionId);
      if (!row || row.status === 'disconnected') return;
      const prevCaps = row.capabilities ?? {};
      const prevSync = prevCaps.sync ?? {};
      await tx.update(tenant, connectionId, {
        ...(options.markOffline ? { status: 'offline', health: 'disconnected' } : {}),
        capabilities: {
          ...prevCaps,
          sync: {
            ...prevSync,
            repair_required: true,
            repair_reason: safeReason,
            repair_detected_at: nowIso,
          },
        },
      });
    });
  }

  // ── Outbox Dispatcher ────────────────────────────────────────────────────

  async dispatchOutbox(
    tenant: string,
    connectionId: string,
    options: { limit?: number; operations?: readonly string[] } = {},
  ): Promise<AlgaPayOutboxDispatchSummary> {
    const batchLimit = clampInt(
      options.limit ?? this.outboxPolicy.defaultBatchLimit,
      1,
      this.outboxPolicy.maxBatchLimit,
    );
    const now = this.clock();
    const leaseCutoff = new Date(now.getTime() - this.outboxPolicy.leaseDurationMs);

    const summary: AlgaPayOutboxDispatchSummary = {
      connectionId,
      claimed: 0,
      succeeded: 0,
      retried: 0,
      deferred: 0,
      parked: 0,
      cancelled: 0,
      stoppedReason: null,
    };

    // Fast pre-check: avoid claiming commands on disconnected / fenced / transferring connections.
    const initialConn = await this.deps.store.findById(tenant, connectionId);
    if (!initialConn) {
      summary.stoppedReason = 'not_found';
      return summary;
    }
    const baseStop = this.checkHardStopConnection(initialConn);
    if (baseStop) {
      summary.stoppedReason = baseStop;
      return summary;
    }

    const claimed = await this.deps.store.connectionTransaction(tenant, connectionId, (tx) =>
      tx.claimDueCommands(tenant, connectionId, {
        now,
        limit: batchLimit,
        leaseCutoff,
        lastWhenTiedOperations: this.registry.listCommandOperationsByCategory('read_reconcile'),
        ...(options.operations ? { operations: options.operations } : {}),
      }),
    );
    if (claimed.length === 0) return summary;

    const firstPass = await this.processClaimedBatch(tenant, connectionId, claimed, summary);
    let stopConnectionReason = firstPass.stopConnectionReason;

    // Prevent cross-batch head-of-line starvation of `read_reconcile` commands:
    // If a full batch deferred non-`read_reconcile` commands without hard-stopping the connection
    // (for example, mutations sitting ahead of `read_reconcile` on `restricted` / `pending_requirements`),
    // run a bounded targeted claim for due `read_reconcile` commands not already handled in this tick.
    const canRunFollowUpReadReconcile =
      !stopConnectionReason &&
      claimed.length === batchLimit &&
      firstPass.deferredNonReadReconcile > 0 &&
      firstPass.lastObservedStatus !== 'offline' &&
      firstPass.lastObservedStatus !== 'pending_authorization';

    if (canRunFollowUpReadReconcile) {
      const allowedSet = options.operations ? new Set(options.operations) : null;
      const readReconcileOperations = this.registry
        .listCommandOperationsByCategory('read_reconcile')
        .filter((op) => !allowedSet || allowedSet.has(op));
      if (readReconcileOperations.length > 0) {
        const followUpNow = this.clock();
        const followUpLeaseCutoff = new Date(
          followUpNow.getTime() - this.outboxPolicy.leaseDurationMs,
        );
        const claimedReadReconcile = await this.deps.store.connectionTransaction(
          tenant,
          connectionId,
          (tx) =>
            tx.claimDueCommands(tenant, connectionId, {
              now: followUpNow,
              limit: Math.min(batchLimit, firstPass.deferredNonReadReconcile),
              leaseCutoff: followUpLeaseCutoff,
              operations: readReconcileOperations,
              excludeCommandIds: claimed.map((c) => c.command_id),
            }),
        );
        if (claimedReadReconcile.length > 0) {
          const secondPass = await this.processClaimedBatch(
            tenant,
            connectionId,
            claimedReadReconcile,
            summary,
          );
          if (secondPass.stopConnectionReason) {
            stopConnectionReason = secondPass.stopConnectionReason;
          }
        }
      }
    }

    summary.stoppedReason = stopConnectionReason;
    return summary;
  }

  private async processClaimedBatch(
    tenant: string,
    connectionId: string,
    claimed: readonly AlgapayCommandOutboxRow[],
    summary: AlgaPayOutboxDispatchSummary,
  ): Promise<{
    stopConnectionReason: string | null;
    deferredNonReadReconcile: number;
    lastObservedStatus: AlgapayConnectionRow['status'] | null;
  }> {
    summary.claimed += claimed.length;
    let stopConnectionReason: string | null = null;
    let deferredNonReadReconcile = 0;
    let lastObservedStatus: AlgapayConnectionRow['status'] | null = null;
    const unfinalizedIds = new Set(claimed.map((c) => c.command_id));

    try {
      for (let i = 0; i < claimed.length; i += 1) {
        const command = claimed[i];
        if (stopConnectionReason) {
          // Release remaining claimed commands back to `pending` so they aren't stranded in_flight.
          await this.releaseClaimedCommand(tenant, connectionId, command.command_id, stopConnectionReason);
          unfinalizedIds.delete(command.command_id);
          summary.deferred += 1;
          continue;
        }

        const handler = this.registry.getCommandHandler(command.operation);
        if (!handler) {
          await this.finalizeCommand(tenant, connectionId, command.command_id, {
            status: 'failed',
            last_error_code: 'unknown_operation',
            completed_at: null,
          });
          unfinalizedIds.delete(command.command_id);
          summary.parked += 1;
          continue;
        }

        // Reload connection + delegation fresh for each command to observe state changes immediately.
        const currentConn = await this.deps.store.findById(tenant, connectionId);
        if (!currentConn) {
          stopConnectionReason = 'not_found';
          await this.releaseClaimedCommand(tenant, connectionId, command.command_id, stopConnectionReason);
          unfinalizedIds.delete(command.command_id);
          summary.deferred += 1;
          continue;
        }
        lastObservedStatus = currentConn.status;
        const delegation = command.delegation_id
          ? await this.deps.store.findDelegationById(tenant, command.delegation_id)
          : null;

        const category = handler.category ?? 'mutation';
        const gateDecision = evaluateCommandDispatchGate({
          connection: currentConn,
          delegation,
          category,
          requiresUsableAuthority: handler.requiresUsableAuthority,
          requiresSyncedState: handler.requiresSyncedState,
          now: this.clock(),
        });

        if ('action' in gateDecision) {
          if (gateDecision.action === 'block') {
            await this.finalizeCommand(tenant, connectionId, command.command_id, {
              status: 'failed',
              last_error_code: gateDecision.code,
              completed_at: null,
            });
            summary.parked += 1;
          } else {
            await this.releaseClaimedCommand(tenant, connectionId, command.command_id, gateDecision.code);
            summary.deferred += 1;
            if (!gateDecision.stopConnection && category !== 'read_reconcile') {
              deferredNonReadReconcile += 1;
            }
          }
          unfinalizedIds.delete(command.command_id);
          if (gateDecision.stopConnection) {
            stopConnectionReason = gateDecision.code;
          }
          continue;
        }

        const outcome = await this.executeClaimedCommand(tenant, connectionId, command, handler);
        unfinalizedIds.delete(command.command_id);
        if (outcome.kind === 'succeeded') summary.succeeded += 1;
        else if (outcome.kind === 'retried') summary.retried += 1;
        else if (outcome.kind === 'deferred') summary.deferred += 1;
        else if (outcome.kind === 'parked') summary.parked += 1;
        else if (outcome.kind === 'cancelled') summary.cancelled += 1;

        if (outcome.stopConnectionReason) {
          stopConnectionReason = outcome.stopConnectionReason;
        }
      }
    } finally {
      // Ensure no claimed command is ever left stranded in `in_flight` on unexpected failure.
      for (const commandId of unfinalizedIds) {
        await this.releaseClaimedCommand(
          tenant,
          connectionId,
          commandId,
          stopConnectionReason ?? 'dispatch_aborted',
        ).catch(() => undefined);
      }
    }

    return { stopConnectionReason, deferredNonReadReconcile, lastObservedStatus };
  }

  private checkHardStopConnection(
    conn: AlgapayConnectionRow,
  ):
    | 'remote_revoke_pending'
    | 'connection_revoked'
    | 'stale_writer_generation'
    | 'transfer_reconciliation_pending'
    | null {
    if (conn.capabilities?.remote_revoke_pending) return 'remote_revoke_pending';
    if (conn.revoked_at || conn.status === 'disconnected') return 'connection_revoked';
    if (conn.capabilities?.writer_fenced) return 'stale_writer_generation';
    if (conn.capabilities?.transfer) return 'transfer_reconciliation_pending';
    return null;
  }

  private async resolveReadReconcileRoute(
    tenant: string,
    connectionId: string,
    command: AlgapayCommandOutboxRow,
    handler: AlgaPayCommandHandler,
  ): Promise<ResolvedAlgaPayRoute> {
    const connection = await this.deps.store.findById(tenant, connectionId);
    if (!connection) {
      throw new AlgaPayPublishGateError('not_found', 'AlgaPay connection not found.', {
        connectionId,
      });
    }
    const hardStop = this.checkHardStopConnection(connection);
    if (hardStop) {
      throw new AlgaPayPublishGateError(
        hardStop,
        `AlgaPay connection is not eligible for read reconciliation (${hardStop}).`,
        { connectionId, connectionStatus: connection.status },
      );
    }
    if (connection.status === 'pending_authorization' || connection.status === 'offline') {
      throw new AlgaPayPublishGateError(
        'connection_unusable',
        `AlgaPay connection is ${connection.status}; read reconciliation cannot run.`,
        { connectionId, connectionStatus: connection.status },
      );
    }
    if (connection.installation_ref !== deriveInstallationRef(this.deps.config)) {
      throw new AlgaPayPublishGateError(
        'identity_mismatch',
        'AlgaPay connection belongs to a different installation.',
        { connectionId, connectionStatus: connection.status },
      );
    }

    let delegation: AlgapayInvoiceDelegationRow | undefined;
    let mapping: AlgapayMerchantMappingRow | null = null;
    if (command.delegation_id) {
      const found = await this.deps.store.findDelegationById(tenant, command.delegation_id);
      if (!found) {
        throw new AlgaPayPublishGateError('not_found', 'AlgaPay invoice delegation not found.', {
          connectionId,
          delegationId: command.delegation_id,
        });
      }
      if (found.connection_id !== connectionId) {
        throw new AlgaPayPublishGateError(
          'immutable_routing',
          'Delegation does not belong to the command connection.',
          { connectionId, delegationId: found.delegation_id },
        );
      }
      delegation = found;
      mapping = await this.deps.store.findMappingById(tenant, found.mapping_id);
      if (!mapping) {
        throw new AlgaPayPublishGateError('not_found', 'AlgaPay merchant mapping not found for delegation.', {
          connectionId,
          mappingId: found.mapping_id,
          delegationId: found.delegation_id,
        });
      }
      assertDelegationMatchesMapping(delegation, mapping);
    } else {
      const mappings = await this.deps.store.listMappings(tenant, { connectionId });
      mapping =
        mappings.find((m) => m.is_default && m.status === 'active') ??
        mappings.find((m) => m.status === 'active') ??
        mappings[0] ??
        null;
      if (!mapping) {
        throw new AlgaPayPublishGateError(
          'no_default_merchant',
          'No merchant mapping exists for the specified AlgaPay connection.',
          { connectionId, connectionStatus: connection.status },
        );
      }
    }

    const meta = {
      connectionId,
      mappingId: mapping.mapping_id,
      delegationId: delegation?.delegation_id,
      connectionStatus: connection.status,
    };

    const requiredGrants = handler.requiredGrant
      ? Array.isArray(handler.requiredGrant)
        ? handler.requiredGrant
        : [handler.requiredGrant]
      : [];
    const granted = new Set(connection.grants?.granted ?? []);
    for (const grant of requiredGrants) {
      if (!granted.has(grant)) {
        throw new AlgaPayPublishGateError(
          'missing_grant',
          `AlgaPay connection is missing required grant "${grant}".`,
          meta,
        );
      }
    }

    const requiredCapabilities = handler.requiredCapability
      ? Array.isArray(handler.requiredCapability)
        ? handler.requiredCapability
        : [handler.requiredCapability]
      : [];
    const enabled = connection.capabilities?.enabled ?? {};
    for (const capability of requiredCapabilities) {
      if (enabled[capability] !== true) {
        throw new AlgaPayPublishGateError(
          'capability_disabled',
          `AlgaPay capability "${capability}" is disabled on this connection.`,
          meta,
        );
      }
    }

    return {
      tenant,
      connectionId,
      mappingId: mapping.mapping_id,
      merchantRef: mapping.merchant_ref,
      provider: mapping.provider,
      writerGeneration: mapping.writer_generation,
      connection,
      mapping,
      ...(delegation ? { delegation } : {}),
    };
  }

  private async resolveCollectionFlag(
    tenant: string,
  ): Promise<{ collectionEnabled: boolean | undefined; collectionUnknown: boolean }> {
    if (!this.deps.isCollectionEnabled) {
      return { collectionEnabled: undefined, collectionUnknown: false };
    }
    try {
      const result = await this.deps.isCollectionEnabled(tenant);
      if (result === 'unknown') {
        return { collectionEnabled: false, collectionUnknown: true };
      }
      return { collectionEnabled: result, collectionUnknown: false };
    } catch {
      return { collectionEnabled: false, collectionUnknown: true };
    }
  }

  private async executeClaimedCommand(
    tenant: string,
    connectionId: string,
    command: AlgapayCommandOutboxRow,
    handler: AlgaPayCommandHandler,
  ): Promise<{
    kind: 'succeeded' | 'retried' | 'deferred' | 'parked' | 'cancelled';
    stopConnectionReason?: string;
  }> {
    let capturedContext: AlgaPayCommandHandlerContext | null = null;
    try {
      const { collectionEnabled, collectionUnknown } = await this.resolveCollectionFlag(tenant);
      const runWithContext = async (client: AlgaPayClient, route: ResolvedAlgaPayRoute) => {
        const ctx: AlgaPayCommandHandlerContext = {
          tenant,
          connectionId,
          command,
          client,
          route,
          store: this.deps.store,
          referenceConfig: this.deps.config,
          clock: this.clock,
          externalReferenceResolver: this.deps.externalReferenceResolver,
          collectionEnabled,
          collectionUnknown,
        };
        capturedContext = ctx;
        return handler.execute(ctx);
      };

      // `read_reconcile` commands are permitted on `restricted` / `pending_requirements` connections
      // (CONTRACT §3), while mutations remain strictly behind `AlgaPayPublishGate` (`status === 'ready'`).
      const execResult =
        handler.category === 'read_reconcile'
          ? await (async () => {
              const route = await this.resolveReadReconcileRoute(tenant, connectionId, command, handler);
              return this.withAuthenticatedReadClient(tenant, connectionId, (client) =>
                runWithContext(client, route),
              );
            })()
          : await this.publishGate.execute(
              {
                tenant,
                connectionId,
                delegationId: command.delegation_id ?? undefined,
                requiredGrant: handler.requiredGrant,
                requiredCapability: handler.requiredCapability,
              },
              ({ client, route }) => runWithContext(client, route),
            );

      const delegationPatch =
        execResult && typeof execResult === 'object' && 'delegationPatch' in execResult
          ? execResult.delegationPatch
          : undefined;
      const resultOutcome =
        execResult && typeof execResult === 'object' && 'outcome' in execResult
          ? execResult.outcome
          : 'succeeded';

      if (resultOutcome === 'defer') {
        const delayMs =
          execResult && typeof execResult === 'object' && typeof execResult.delayMs === 'number'
            ? Math.max(0, execResult.delayMs)
            : this.outboxPolicy.baseDelayMs;
        const reasonCode =
          execResult && typeof execResult === 'object' && typeof execResult.errorCode === 'string'
            ? sanitizeSyncErrorCode(execResult.errorCode)
            : 'command_deferred';
        await this.finalizeCommand(
          tenant,
          connectionId,
          command.command_id,
          {
            status: 'pending',
            next_attempt_at: new Date(this.clock().getTime() + delayMs),
            last_error_code: reasonCode,
          },
          command.delegation_id,
          delegationPatch,
        );
        return { kind: 'deferred' };
      }

      if (resultOutcome === 'cancelled') {
        const reasonCode =
          execResult && typeof execResult === 'object' && typeof execResult.errorCode === 'string'
            ? sanitizeSyncErrorCode(execResult.errorCode)
            : null;
        await this.finalizeCommand(
          tenant,
          connectionId,
          command.command_id,
          {
            status: 'cancelled',
            last_error_code: reasonCode,
            completed_at: this.clock(),
          },
          command.delegation_id,
          delegationPatch,
        );
        return { kind: 'cancelled' };
      }

      if (resultOutcome === 'park') {
        const reasonCode =
          execResult && typeof execResult === 'object' && typeof execResult.errorCode === 'string'
            ? sanitizeSyncErrorCode(execResult.errorCode)
            : 'command_parked';
        const detail =
          execResult && typeof execResult === 'object' && typeof execResult.detail === 'string'
            ? execResult.detail
            : undefined;
        await this.finalizeCommand(
          tenant,
          connectionId,
          command.command_id,
          {
            status: 'failed',
            last_error_code: reasonCode,
            completed_at: null,
          },
          command.delegation_id,
          delegationPatch,
          detail
            ? {
                code: reasonCode,
                entityType: 'command',
                entityRef: command.command_id,
                detail: sanitizeSyncDetail(detail),
              }
            : undefined,
        );
        return { kind: 'parked' };
      }

      await this.finalizeCommand(
        tenant,
        connectionId,
        command.command_id,
        {
          status: 'succeeded',
          last_error_code: null,
          completed_at: this.clock(),
        },
        command.delegation_id,
        delegationPatch,
      );
      return { kind: 'succeeded' };
    } catch (error) {
      const classification = classifyOutboxCommandError(error);

      if (classification.kind === 'conflict') {
        return this.handleCommandConflict(
          tenant,
          connectionId,
          command,
          handler,
          classification.error,
          capturedContext,
        );
      }

      return this.applyClassifiedCommandFailure(tenant, connectionId, command, classification);
    }
  }

  private async applyClassifiedCommandFailure(
    tenant: string,
    connectionId: string,
    command: AlgapayCommandOutboxRow,
    classification: Exclude<OutboxCommandErrorClassification, { kind: 'conflict' }>,
  ): Promise<{
    kind: 'retried' | 'deferred' | 'parked';
    stopConnectionReason?: string;
  }> {
    if (classification.kind === 'fenced') {
      await this.releaseClaimedCommand(tenant, connectionId, command.command_id, classification.code);
      return { kind: 'deferred', stopConnectionReason: classification.code };
    }

    if (classification.kind === 'offline') {
      if (classification.markRepairRequired) {
        await this.markConnectionNeedsRepair(tenant, connectionId, classification.code);
      }
      const nextAttemptAt = new Date(
        this.clock().getTime() +
          computeNextAttemptDelayMs(command.attempt_count + 1, {
            policy: this.outboxPolicy,
            rng: this.rng,
          }),
      );
      await this.finalizeCommand(tenant, connectionId, command.command_id, {
        status: 'pending',
        next_attempt_at: nextAttemptAt,
        last_error_code: classification.code,
      });
      return { kind: 'deferred', stopConnectionReason: classification.code };
    }

    if (classification.kind === 'transient') {
      const nextAttemptCount = command.attempt_count + 1;
      const delayMs = computeNextAttemptDelayMs(nextAttemptCount, {
        retryAfterMs: classification.retryAfterMs,
        policy: this.outboxPolicy,
        rng: this.rng,
      });
      const nextAttemptAt = new Date(this.clock().getTime() + delayMs);
      await this.finalizeCommand(tenant, connectionId, command.command_id, {
        status: 'pending',
        attempt_count: nextAttemptCount,
        next_attempt_at: nextAttemptAt,
        last_error_code: classification.code,
      });
      return { kind: 'retried' };
    }

    // Permanent / validation failure -> park for correction without automatic retries.
    await this.finalizeCommand(tenant, connectionId, command.command_id, {
      status: 'failed',
      last_error_code: classification.code,
      completed_at: null,
    });
    return { kind: 'parked' };
  }

  private async handleCommandConflict(
    tenant: string,
    connectionId: string,
    command: AlgapayCommandOutboxRow,
    handler: AlgaPayCommandHandler,
    conflictError: AlgaPayConflictError,
    capturedContext: AlgaPayCommandHandlerContext | null,
  ): Promise<{
    kind: 'succeeded' | 'retried' | 'deferred' | 'parked' | 'cancelled';
    stopConnectionReason?: string;
  }> {
    if (!handler.onConflict || !capturedContext) {
      await this.finalizeCommand(tenant, connectionId, command.command_id, {
        status: 'failed',
        last_error_code: sanitizeSyncErrorCode(conflictError.code),
        completed_at: null,
      });
      return { kind: 'parked' };
    }

    let resolution;
    try {
      const currentState = await this.resolveCanonicalConflictState(
        capturedContext,
        handler,
        conflictError,
      );
      resolution = await handler.onConflict(capturedContext, conflictError, currentState);
    } catch (conflictHandlingError) {
      // Secondary GET / onConflict runs outside publishGate.execute; ensure auth fencing/revocation
      // still fences or revokes locally and stops the connection cleanly.
      if (conflictHandlingError instanceof AlgaPayAuthError) {
        if (conflictHandlingError.code === 'stale_writer_generation') {
          await this.fenceLocalStaleWriter(
            tenant,
            connectionId,
            capturedContext.route.writerGeneration,
          );
          await this.releaseClaimedCommand(
            tenant,
            connectionId,
            command.command_id,
            'stale_writer_generation',
          );
          return { kind: 'deferred', stopConnectionReason: 'stale_writer_generation' };
        }
        if (conflictHandlingError.code === 'connection_revoked') {
          await this.markLocalRevoked(tenant, connectionId);
          await this.releaseClaimedCommand(
            tenant,
            connectionId,
            command.command_id,
            'connection_revoked',
          );
          return { kind: 'deferred', stopConnectionReason: 'connection_revoked' };
        }
      }

      const classified = classifyOutboxCommandError(conflictHandlingError);
      if (classified.kind === 'conflict') {
        await this.finalizeCommand(tenant, connectionId, command.command_id, {
          status: 'failed',
          last_error_code: classified.code,
          completed_at: null,
        });
        return { kind: 'parked' };
      }
      return this.applyClassifiedCommandFailure(tenant, connectionId, command, classified);
    }

    if (resolution.outcome === 'succeeded') {
      await this.finalizeCommand(
        tenant,
        connectionId,
        command.command_id,
        {
          status: 'succeeded',
          last_error_code: null,
          completed_at: this.clock(),
        },
        command.delegation_id,
        resolution.delegationPatch,
      );
      return { kind: 'succeeded' };
    }

    if (resolution.outcome === 'cancelled') {
      await this.finalizeCommand(
        tenant,
        connectionId,
        command.command_id,
        {
          status: 'cancelled',
          last_error_code: sanitizeSyncErrorCode(resolution.errorCode ?? conflictError.code),
          completed_at: this.clock(),
        },
        command.delegation_id,
        resolution.delegationPatch,
      );
      return { kind: 'cancelled' };
    }

    if (resolution.outcome === 'retry') {
      const nextAttemptCount = command.attempt_count + 1;
      const delayMs =
        resolution.delayMs ??
        computeNextAttemptDelayMs(nextAttemptCount, {
          policy: this.outboxPolicy,
          rng: this.rng,
        });
      await this.finalizeCommand(
        tenant,
        connectionId,
        command.command_id,
        {
          status: 'pending',
          attempt_count: nextAttemptCount,
          next_attempt_at: new Date(this.clock().getTime() + Math.max(0, delayMs)),
          last_error_code: sanitizeSyncErrorCode(resolution.errorCode ?? conflictError.code),
          ...(resolution.payload ? { payload: resolution.payload } : {}),
        },
        command.delegation_id,
        resolution.delegationPatch,
      );
      return { kind: 'retried' };
    }

    await this.finalizeCommand(
      tenant,
      connectionId,
      command.command_id,
      {
        status: 'failed',
        last_error_code: sanitizeSyncErrorCode(resolution.errorCode),
        completed_at: null,
      },
      command.delegation_id,
      resolution.delegationPatch,
      resolution.detail
        ? {
            code: sanitizeSyncErrorCode(resolution.errorCode),
            entityType: 'command',
            entityRef: command.command_id,
            detail: sanitizeSyncDetail(resolution.detail),
          }
        : undefined,
    );
    return { kind: 'parked' };
  }

  private async resolveCanonicalConflictState(
    ctx: AlgaPayCommandHandlerContext,
    handler: AlgaPayCommandHandler,
    conflictError: AlgaPayConflictError,
  ): Promise<PaymentRequest | Record<string, unknown> | null> {
    const rawState = conflictError.currentState;
    const parsedFromError = rawState ? PaymentRequestSchema.safeParse(rawState) : null;

    const requestId =
      handler.getRemoteRequestId?.(ctx.command, ctx.route) ??
      ctx.route.delegation?.remote_request_id ??
      (parsedFromError?.success ? parsedFromError.data.request_id : undefined) ??
      (typeof rawState?.request_id === 'string' ? rawState.request_id : undefined);

    // Always prefer an authoritative GET /payment-requests/{id} when a request ID is known,
    // falling back to the 409 error envelope's current_state only on non-fencing errors.
    if (requestId) {
      try {
        return await ctx.client.getPaymentRequest(requestId);
      } catch (error) {
        if (
          (error instanceof AlgaPayAuthError || error instanceof AlgaPayPublishGateError) &&
          (error.code === 'stale_writer_generation' || error.code === 'connection_revoked')
        ) {
          throw error;
        }
        // Fall through to error.currentState below for non-fencing lookup errors.
      }
    }

    if (parsedFromError?.success) return parsedFromError.data;
    return rawState ?? null;
  }

  private async releaseClaimedCommand(
    tenant: string,
    connectionId: string,
    commandId: string,
    reasonCode: string,
  ): Promise<void> {
    await this.finalizeCommand(tenant, connectionId, commandId, {
      status: 'pending',
      last_error_code: sanitizeSyncErrorCode(reasonCode),
    });
  }

  private async finalizeCommand(
    tenant: string,
    connectionId: string,
    commandId: string,
    patch: Parameters<AlgaPaySyncTx['updateCommand']>[3],
    delegationId?: string | null,
    delegationPatch?: AlgapayDelegationReconciliationPatch,
    discrepancy?: AlgaPaySnapshotDiscrepancyInput,
  ): Promise<void> {
    await this.deps.store.connectionTransaction(tenant, connectionId, async (tx) => {
      const command = await tx.updateCommand(tenant, connectionId, commandId, patch);
      if (patch.status === 'failed' || patch.status === 'cancelled') {
        await this.registry.getCommandHandler(command.operation)?.onAbandoned?.(
          { tenant, connectionId, command, tx, clock: () => this.clock() },
        );
      }
      if (delegationId && delegationPatch && Object.keys(delegationPatch).length > 0) {
        await tx.updateDelegationReconciliation(tenant, connectionId, delegationId, delegationPatch);
      }
      if (discrepancy) {
        await this.appendConnectionDiscrepancies(tx, tenant, connectionId, [discrepancy]);
      }
    });
  }

  // ── Bounded Event Poller ─────────────────────────────────────────────────

  async pollEvents(
    tenant: string,
    connectionId: string,
    overrides: Partial<AlgaPayEventPollerOptions> = {},
  ): Promise<AlgaPayEventPollResult> {
    const limit = clampInt(
      overrides.limit ?? this.pollerOptions.limit,
      1,
      ALGAPAY_EVENT_POLLER_BOUNDS.maxLimit,
    );
    const waitSeconds = clampInt(
      overrides.waitSeconds ?? this.pollerOptions.waitSeconds,
      0,
      ALGAPAY_EVENT_POLLER_BOUNDS.maxWaitSeconds,
    );
    const maxPages = clampInt(
      overrides.maxPages ?? this.pollerOptions.maxPages,
      1,
      ALGAPAY_EVENT_POLLER_BOUNDS.maxMaxPages,
    );
    const autoRepair = overrides.autoRepair ?? this.pollerOptions.autoRepair;
    const maxRepairsPerCycle = clampInt(
      overrides.maxRepairsPerCycle ?? this.pollerOptions.maxRepairsPerCycle,
      0,
      ALGAPAY_EVENT_POLLER_BOUNDS.maxRepairsPerCycle,
    );

    const result: AlgaPayEventPollResult = {
      connectionId,
      pagesFetched: 0,
      eventsAccepted: 0,
      eventsApplied: 0,
      eventsIgnored: 0,
      eventsQuarantined: 0,
      duplicatesSkipped: 0,
      repairsTriggered: 0,
      lastCursor: null,
      lastSequence: 0,
      anomalies: [],
      stoppedReason: 'caught_up',
    };

    const initialConn = await this.deps.store.findById(tenant, connectionId);
    if (!initialConn || !this.isConnectionPollable(initialConn)) {
      result.stoppedReason = initialConn?.capabilities?.writer_fenced
        ? 'fenced'
        : initialConn?.status === 'disconnected'
          ? 'revoked'
          : 'skipped_ineligible';
      return result;
    }

    let existingCursor = await this.deps.store.findEventCursor(tenant, connectionId);
    result.lastCursor = existingCursor?.cursor ?? null;
    result.lastSequence = existingCursor ? Number(existingCursor.last_sequence) : 0;

    let pagesFetched = 0;
    let repairsTriggered = 0;

    while (pagesFetched < maxPages) {
      const after = existingCursor?.cursor ?? undefined;
      const effectiveWaitSeconds = pagesFetched === 0 ? waitSeconds : 0;

      let page;
      try {
        page = await this.withAuthenticatedReadClient(tenant, connectionId, (client) =>
          client.listEvents({
            after,
            limit,
            waitSeconds: effectiveWaitSeconds > 0 ? effectiveWaitSeconds : undefined,
          }),
        );
      } catch (error) {
        if (error instanceof AlgaPayCursorExpiredError) {
          await this.markConnectionNeedsRepair(tenant, connectionId, 'cursor_expired');
          if (autoRepair && repairsTriggered < maxRepairsPerCycle) {
            const repaired = await this.repairFromSnapshot(tenant, connectionId);
            repairsTriggered += 1;
            result.repairsTriggered = repairsTriggered;
            existingCursor = await this.deps.store.findEventCursor(tenant, connectionId);
            result.lastCursor = repaired.highWaterCursor;
            result.lastSequence = repaired.highWaterSequence;
            continue;
          }
          result.stoppedReason = 'cursor_expired';
          return result;
        }
        if (error instanceof AlgaPayPublishGateError) {
          if (error.code === 'stale_writer_generation') {
            result.stoppedReason = 'fenced';
            return result;
          }
          if (error.code === 'connection_revoked') {
            result.stoppedReason = 'revoked';
            return result;
          }
        }
        if (
          error instanceof AlgaPayConnectionError &&
          (error.code === 'credentials_rejected' || error.code === 'no_credentials')
        ) {
          result.stoppedReason = 'offline';
          return result;
        }
        if (error instanceof AlgaPayTransportError) {
          await this.markConnectionNeedsRepair(tenant, connectionId, 'transport_offline');
          throw error;
        }
        throw error;
      }

      pagesFetched += 1;
      result.pagesFetched = pagesFetched;

      const batchOutcome = await this.applyEventPageTransaction(tenant, connectionId, page.data);
      result.eventsAccepted += batchOutcome.acceptedCount;
      result.eventsApplied += batchOutcome.appliedCount;
      result.eventsIgnored += batchOutcome.ignoredCount;
      result.eventsQuarantined += batchOutcome.quarantinedCount;
      result.duplicatesSkipped += batchOutcome.duplicatesSkipped;
      result.lastCursor = batchOutcome.nextCursor;
      result.lastSequence = batchOutcome.lastAcceptedSequence;
      if (batchOutcome.anomalies.length > 0) {
        result.anomalies.push(...batchOutcome.anomalies);
      }

      existingCursor = {
        tenant,
        connection_id: connectionId,
        cursor: batchOutcome.nextCursor,
        last_sequence: batchOutcome.lastAcceptedSequence,
        last_polled_at: this.clock(),
        created_at: existingCursor?.created_at ?? this.clock(),
        updated_at: this.clock(),
      };

      if (batchOutcome.action === 'stop_and_snapshot_repair') {
        const firstAnomaly = batchOutcome.anomalies[0];
        if (autoRepair && repairsTriggered < maxRepairsPerCycle) {
          const repaired = await this.repairFromSnapshot(tenant, connectionId);
          repairsTriggered += 1;
          result.repairsTriggered = repairsTriggered;
          existingCursor = await this.deps.store.findEventCursor(tenant, connectionId);
          result.lastCursor = repaired.highWaterCursor;
          result.lastSequence = repaired.highWaterSequence;
          // Resume polling cleanly after snapshot high_water_cursor.
          continue;
        }
        result.stoppedReason = firstAnomaly ? firstAnomaly.kind : 'sequence_gap';
        return result;
      }

      if (!page.has_more) {
        result.stoppedReason = 'caught_up';
        return result;
      }
    }

    result.stoppedReason = 'max_pages';
    return result;
  }

  private async applyEventPageTransaction(
    tenant: string,
    connectionId: string,
    events: readonly AlgaPayEventEnvelope[],
  ): Promise<{
    action: 'continue' | 'stop_and_snapshot_repair';
    acceptedCount: number;
    appliedCount: number;
    ignoredCount: number;
    quarantinedCount: number;
    duplicatesSkipped: number;
    lastAcceptedSequence: number;
    nextCursor: string;
    anomalies: EventStreamAnomaly[];
  }> {
    const afterCommitCallbacks: Array<() => Promise<void>> = [];

    const { collectionEnabled, collectionUnknown } = await this.resolveCollectionFlag(tenant);
    // A failure delivery can also post a stored success, so both outcomes need identity.
    const accountingConnections = this.deps.store.rootKnex && events.some(event =>
      (event.type === 'refund.succeeded' || event.type === 'refund.failed') &&
      this.registry.resolveEventHandler(event.type))
      ? await prepareAdjustmentAccounting(tenant) : undefined;
    const outcome = await this.deps.store.connectionTransaction(tenant, connectionId, async (tx) => {
      const now = this.clock();
      const nowIso = now.toISOString();
      const conn = await tx.findById(tenant, connectionId);
      if (!conn) {
        throw new AlgaPayConnectionError('not_found', 'AlgaPay connection not found during event apply.');
      }

      const cursorRow = await tx.findEventCursor(tenant, connectionId);
      const lastSequence = cursorRow ? Number(cursorRow.last_sequence) : 0;
      // Only consider events at or below the committed cursor sequence as "already seen".
      // Un-advanced quarantined rows (sequence > lastSequence, e.g. unknown financial schema_version)
      // must NOT be treated as duplicates on re-poll before snapshot repair advances the cursor.
      const seenEventIds = await tx.listEventIdsInInbox(
        tenant,
        connectionId,
        events.map((e) => e.event_id),
        { maxSequence: lastSequence },
      );

      const evaluation = evaluateEventBatch(events, {
        lastSequence,
        seenEventIds,
      });

      let appliedCount = 0;
      let ignoredCount = 0;
      let quarantinedCount = 0;
      const newDiscrepancies: AlgaPaySnapshotDiscrepancyInput[] = [];

      for (const event of evaluation.accepted) {
        const schemaVersionInt = encodeAlgaPaySchemaVersion(event.schema_version);
        const storedPayload: Record<string, unknown> = {
          ...(event.payload as Record<string, unknown>),
          _schema_version: event.schema_version,
        };

        const inserted = await tx.insertEventInbox(tenant, {
          connection_id: connectionId,
          event_id: event.event_id,
          sequence: event.sequence,
          schema_version: schemaVersionInt,
          event_type: event.type,
          external_reference: event.external_reference,
          request_id: event.request_id,
          request_revision: event.revision,
          occurred_at: new Date(event.occurred_at),
          payload: storedPayload,
          status: 'received',
          applied_at: null,
        });

        if (!inserted.inserted) {
          continue;
        }

        const delegationUpdated = await this.applyGenericDelegationEventUpdate(
          tx,
          tenant,
          connectionId,
          event,
        );
        const reservationUpdated = await applyAlgaPayReservationEventUpdate(
          tx,
          tenant,
          connectionId,
          event,
          now,
        );

        const handler = this.registry.resolveEventHandler(event.type);
        if (handler) {
          // Throwing here rolls back the entire PostgreSQL transaction (inbox + cursor + delegation).
          const outcome = await handler({
            tenant,
            connectionId,
            event,
            tx,
            clock: this.clock,
            rootKnex: this.deps.store.rootKnex,
            collectionEnabled,
            collectionUnknown,
            accountingConnections,
            externalReferenceResolver: this.deps.externalReferenceResolver,
            onAfterCommit: (callback) => {
              afterCommitCallbacks.push(callback);
            },
          });
          if (outcome && outcome.status === 'quarantined') {
            await tx.updateEventInboxStatus(tenant, connectionId, event.event_id, 'quarantined', null);
            quarantinedCount += 1;
            newDiscrepancies.push({
              code: sanitizeSyncErrorCode(outcome.discrepancyCode),
              entityType: 'event',
              entityRef: event.event_id,
              detail: sanitizeSyncDetail(outcome.detail),
            });
          } else if (outcome && outcome.status === 'ignored') {
            await tx.updateEventInboxStatus(tenant, connectionId, event.event_id, 'ignored', now);
            ignoredCount += 1;
          } else {
            await tx.updateEventInboxStatus(tenant, connectionId, event.event_id, 'applied', now);
            appliedCount += 1;
          }
        } else if (delegationUpdated || reservationUpdated) {
          await tx.updateEventInboxStatus(tenant, connectionId, event.event_id, 'applied', now);
          appliedCount += 1;
        } else {
          await tx.updateEventInboxStatus(tenant, connectionId, event.event_id, 'ignored', now);
          ignoredCount += 1;
        }
      }

      const prevCaps = conn.capabilities ?? {};
      const prevSync = prevCaps.sync ?? {};
      let nextSync = { ...prevSync };
      let syncChanged = false;

      if (evaluation.anomalies.length > 0) {
        const anomaly = evaluation.anomalies[0];
        nextSync = {
          ...nextSync,
          repair_required: true,
          repair_reason: anomaly.kind,
          repair_detected_at: nowIso,
        };
        syncChanged = true;

        if (anomaly.kind === 'unknown_financial_schema_version') {
          const schemaVersionInt = encodeAlgaPaySchemaVersion(anomaly.schemaVersion);
          const quarantinePayload: Record<string, unknown> = {
            ...(anomaly.event.payload as Record<string, unknown>),
            _schema_version: anomaly.schemaVersion,
            _quarantine_reason: 'unknown_financial_schema_version',
          };
          const inserted = await tx.insertEventInbox(tenant, {
            connection_id: connectionId,
            event_id: anomaly.event.event_id,
            sequence: anomaly.event.sequence,
            schema_version: schemaVersionInt,
            event_type: anomaly.event.type,
            external_reference: anomaly.event.external_reference,
            request_id: anomaly.event.request_id,
            request_revision: anomaly.event.revision,
            occurred_at: new Date(anomaly.event.occurred_at),
            payload: quarantinePayload,
            status: 'quarantined',
            applied_at: null,
          });
          if (inserted.inserted) {
            quarantinedCount += 1;
          }
          nextSync.unknown_financial_schema = {
            event_id: anomaly.event.event_id,
            sequence: anomaly.event.sequence,
            schema_version: sanitizeSyncDetail(anomaly.schemaVersion, 32),
            event_type: sanitizeSyncDetail(anomaly.event.type, 100),
            detected_at: nowIso,
          };
        }
      }

      if (newDiscrepancies.length > 0) {
        const formatted: StoredDiscrepancy[] = newDiscrepancies.map((d) => ({
          code: d.code,
          entity_type: d.entityType,
          entity_ref: d.entityRef,
          detail: d.detail,
          detected_at: nowIso,
        }));
        nextSync.discrepancies = mergeDiscrepancies(nextSync.discrepancies, formatted);
        syncChanged = true;
      }

      // Advance cursor strictly to last contiguously accepted sequence (never past an anomaly).
      const nextCursor = evaluation.nextCursor;
      const nextSeq = evaluation.lastAcceptedSequence;
      await tx.upsertEventCursor(tenant, connectionId, {
        cursor: nextCursor,
        last_sequence: nextSeq,
        last_polled_at: now,
      });

      const connPatch: Parameters<AlgaPaySyncTx['update']>[2] = {};
      if (evaluation.anomalies.length === 0) {
        connPatch.last_sync_at = now;
        if (
          nextSync.repair_required &&
          (!nextSync.repair_reason || !STRUCTURAL_REPAIR_REASONS.has(nextSync.repair_reason))
        ) {
          nextSync = {
            ...nextSync,
            repair_required: false,
            repair_reason: null,
          };
          syncChanged = true;
        }
      }
      if (syncChanged) {
        connPatch.capabilities = {
          ...prevCaps,
          sync: nextSync,
        };
      }
      if (Object.keys(connPatch).length > 0) {
        await tx.update(tenant, connectionId, connPatch);
      }

      return {
        action: evaluation.action,
        acceptedCount: evaluation.accepted.length,
        appliedCount,
        ignoredCount,
        quarantinedCount,
        duplicatesSkipped: evaluation.duplicates.length,
        lastAcceptedSequence: nextSeq,
        nextCursor,
        anomalies: evaluation.anomalies,
      };
    });

    await this.runAfterCommitCallbacks(afterCommitCallbacks, tenant, connectionId);
    return outcome;
  }

  private async applyGenericDelegationEventUpdate(
    tx: AlgaPaySyncTx,
    tenant: string,
    connectionId: string,
    event: AlgaPayEventEnvelope,
  ): Promise<boolean> {
    if (!PAYMENT_REQUEST_LIFECYCLE_EVENTS.has(event.type)) return false;
    const parsed = PaymentRequestLifecyclePayloadSchema.safeParse(event.payload);
    if (!parsed.success) return false;
    const payload = parsed.data;

    const delegations = await tx.listDelegationsByConnection(tenant, connectionId);
    const matched = delegations.find((d) => {
      if (d.remote_request_id && d.remote_request_id === payload.request_id) return true;
      if (d.remote_request_id && d.remote_request_id !== payload.request_id) return false;
      const expectedRefs = this.deps.externalReferenceResolver
        ? [this.deps.externalReferenceResolver(d)]
        : [d.invoice_id, d.delegation_id];
      return expectedRefs.includes(payload.external_reference);
    });
    if (!matched) return false;
    if (payload.revision < matched.revision) return false;

    const patch = buildDelegationPatchFromLifecycleEvent(
      matched,
      payload,
      this.clock().toISOString(),
    );
    await tx.updateDelegationReconciliation(tenant, connectionId, matched.delegation_id, patch);
    return true;
  }

  // ── Snapshot Repair & Resume ─────────────────────────────────────────────

  async repairFromSnapshot(
    tenant: string,
    connectionId: string,
    overrides: Partial<AlgaPaySnapshotRepairOptions> = {},
  ): Promise<AlgaPaySnapshotRepairResult> {
    const limit = clampInt(
      overrides.limit ?? this.snapshotOptions.limit,
      1,
      ALGAPAY_SNAPSHOT_BOUNDS.maxLimit,
    );
    const maxPages = clampInt(
      overrides.maxPages ?? this.snapshotOptions.maxPages,
      1,
      ALGAPAY_SNAPSHOT_BOUNDS.maxMaxPages,
    );

    const snapshot = await this.withAuthenticatedReadClient(tenant, connectionId, (client) =>
      client.fetchCompleteSnapshot({ limit, maxPages }),
    );

    return this.applySnapshotTransaction(tenant, connectionId, snapshot);
  }

  private async applySnapshotTransaction(
    tenant: string,
    connectionId: string,
    snapshot: AlgaPayCompleteSnapshot,
  ): Promise<AlgaPaySnapshotRepairResult> {
    const afterCommitCallbacks: Array<() => Promise<void>> = [];

    const { collectionEnabled, collectionUnknown } = await this.resolveCollectionFlag(tenant);
    const accountingConnections = this.deps.store.rootKnex && snapshot.reversals.some(reversal =>
      reversal.kind === 'refund' && ['succeeded', 'failed'].includes(reversal.status.trim().toLowerCase()))
      ? await prepareAdjustmentAccounting(tenant) : undefined;
    const result = await this.deps.store.connectionTransaction(tenant, connectionId, async (tx) => {
      const now = this.clock();
      const nowIso = now.toISOString();
      const conn = await tx.findById(tenant, connectionId);
      if (!conn) {
        throw new AlgaPayConnectionError('not_found', 'AlgaPay connection not found during snapshot repair.');
      }

      const mappings = await tx.listMappings(tenant, { connectionId });
      const mappingById = new Map(mappings.map((m) => [m.mapping_id, m]));
      const delegations = await tx.listDelegationsByConnection(tenant, connectionId);

      const newDiscrepancies: StoredDiscrepancy[] = [];
      const recordDiscrepancy = (input: AlgaPaySnapshotDiscrepancyInput) => {
        newDiscrepancies.push({
          code: sanitizeSyncErrorCode(input.code),
          entity_type: input.entityType,
          entity_ref: sanitizeSyncDetail(input.entityRef, 128),
          detail: sanitizeSyncDetail(input.detail),
          detected_at: nowIso,
        });
      };

      const reconciledDelegations = await this.reconcileDelegationsFromSnapshot(
        tx,
        tenant,
        connectionId,
        mappingById,
        delegations,
        snapshot.open_payment_requests,
        recordDiscrepancy,
      );

      for (const { reconciler } of this.registry.listSnapshotReconcilers()) {
        await reconciler({
          tenant,
          connectionId,
          snapshot,
          tx,
          clock: this.clock,
          recordDiscrepancy,
          rootKnex: this.deps.store.rootKnex,
          collectionEnabled,
          collectionUnknown,
          accountingConnections,
          externalReferenceResolver: this.deps.externalReferenceResolver,
          onAfterCommit: (callback) => {
            afterCommitCallbacks.push(callback);
          },
        });
      }

      await tx.upsertEventCursor(tenant, connectionId, {
        cursor: snapshot.high_water_cursor,
        last_sequence: snapshot.high_water_sequence,
        last_polled_at: now,
      });

      const prevCaps = conn.capabilities ?? {};
      const prevSync = prevCaps.sync ?? {};
      const mergedDiscrepancies = mergeDiscrepancies(prevSync.discrepancies, newDiscrepancies);

      await tx.update(tenant, connectionId, {
        last_sync_at: now,
        capabilities: {
          ...prevCaps,
          sync: {
            ...prevSync,
            repair_required: false,
            repair_reason: null,
            last_snapshot_id: snapshot.snapshot_id,
            last_snapshot_at: nowIso,
            last_snapshot_high_water_sequence: snapshot.high_water_sequence,
            discrepancies: mergedDiscrepancies,
          },
        },
      });

      return {
        connectionId,
        snapshotId: snapshot.snapshot_id,
        highWaterCursor: snapshot.high_water_cursor,
        highWaterSequence: snapshot.high_water_sequence,
        pageCount: snapshot.page_count,
        reconciledDelegations,
        discrepanciesRecorded: newDiscrepancies.length,
      };
    });

    await this.runAfterCommitCallbacks(afterCommitCallbacks, tenant, connectionId);
    return result;
  }

  private async runAfterCommitCallbacks(
    callbacks: ReadonlyArray<() => Promise<void>>,
    tenant: string,
    connectionId: string,
  ): Promise<void> {
    for (const callback of callbacks) {
      try {
        await callback();
      } catch (error) {
        logger.error('[AlgaPaySyncEngine] Post-commit callback failed (ledger write already committed)', {
          tenant,
          connectionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async reconcileDelegationsFromSnapshot(
    tx: AlgaPaySyncTx,
    tenant: string,
    connectionId: string,
    mappingById: Map<string, AlgapayMerchantMappingRow>,
    delegations: AlgapayInvoiceDelegationRow[],
    openRequests: PaymentRequest[],
    recordDiscrepancy: (input: AlgaPaySnapshotDiscrepancyInput) => void,
  ): Promise<number> {
    const byRequestId = new Map<string, PaymentRequest>();
    const byExternalRef = new Map<string, PaymentRequest>();
    const duplicateRequestIds = new Set<string>();
    const duplicateExternalRefs = new Set<string>();

    const retiredRequests = new Map(delegations.flatMap(d =>
      (d.coordination_state?.repayment_retired_request_ids ?? []).map(requestId => [requestId, d] as const)));
    for (const req of openRequests) {
      const retiredOwner = retiredRequests.get(req.request_id);
      if (retiredOwner) {
        if (req.state !== 'paid' && req.state !== 'withdrawn') {
          const updated = await tx.updateDelegationReconciliation(tenant, connectionId, retiredOwner.delegation_id, {
            hosted_url: null,
            coordination_state: {
              ...retiredOwner.coordination_state,
              reconciliation_required: true,
              pending_action: 'reconciliation_required',
              blocked_reason: 'retired_repayment_request_reopened',
            },
          });
          Object.assign(retiredOwner, updated);
          await tx.insertCommand(tenant, {
            connectionId, delegationId: retiredOwner.delegation_id,
            operation: ALGAPAY_WITHDRAW_RETIRED_REPAYMENT,
            idempotencyKey: `retired-repayment:${req.request_id}:r${req.revision}`,
            payload: { request_id: req.request_id },
          });
        }
        continue;
      }
      if (byRequestId.has(req.request_id)) {
        duplicateRequestIds.add(req.request_id);
        recordDiscrepancy({
          code: 'snapshot_duplicate_request_id',
          entityType: 'snapshot',
          entityRef: req.request_id,
          detail: 'Snapshot contained duplicate payment request id.',
        });
        continue;
      }
      if (byExternalRef.has(req.external_reference)) {
        duplicateExternalRefs.add(req.external_reference);
        recordDiscrepancy({
          code: 'snapshot_duplicate_external_reference',
          entityType: 'snapshot',
          entityRef: req.external_reference,
          detail: 'Snapshot contained duplicate payment request external_reference.',
        });
        continue;
      }
      byRequestId.set(req.request_id, req);
      byExternalRef.set(req.external_reference, req);
    }

    const delegationRefs = new Map<string, Set<string>>();
    const ownerByExternalRef = new Map<string, string>();
    for (const d of delegations) {
      const refs = new Set<string>(
        this.deps.externalReferenceResolver
          ? [this.deps.externalReferenceResolver(d)]
          : [d.invoice_id, d.delegation_id],
      );
      delegationRefs.set(d.delegation_id, refs);
      for (const ref of refs) {
        ownerByExternalRef.set(ref, d.delegation_id);
      }
    }

    const claimedRequestIds = new Set<string>();
    let reconciled = 0;

    for (const d of delegations) {
      const mapping = mappingById.get(d.mapping_id);
      if (
        !mapping ||
        mapping.connection_id !== d.connection_id ||
        mapping.merchant_ref !== d.merchant_ref ||
        mapping.provider !== d.provider
      ) {
        recordDiscrepancy({
          code: 'delegation_routing_mismatch',
          entityType: 'delegation',
          entityRef: d.delegation_id,
          detail: 'Delegation pinned routing does not match its merchant mapping.',
        });
        continue;
      }

      const expectedRefs = delegationRefs.get(d.delegation_id)!;
      const byIdMatch = d.remote_request_id ? byRequestId.get(d.remote_request_id) : undefined;
      let byRefMatch: PaymentRequest | undefined;
      let refConflict = false;
      for (const ref of expectedRefs) {
        if (duplicateExternalRefs.has(ref)) {
          refConflict = true;
          break;
        }
        const hit = byExternalRef.get(ref);
        if (hit) {
          if (byRefMatch && byRefMatch.request_id !== hit.request_id) {
            refConflict = true;
            break;
          }
          byRefMatch = hit;
        }
      }

      if (refConflict) {
        recordDiscrepancy({
          code: 'delegation_snapshot_conflict',
          entityType: 'delegation',
          entityRef: d.delegation_id,
          detail: 'Multiple snapshot payment requests matched this delegation.',
        });
        continue;
      }

      if (byIdMatch && byRefMatch && byIdMatch.request_id !== byRefMatch.request_id) {
        recordDiscrepancy({
          code: 'delegation_identity_mismatch',
          entityType: 'delegation',
          entityRef: d.delegation_id,
          detail: 'Local remote_request_id conflicts with snapshot request for external_reference.',
        });
        continue;
      }

      if (!byIdMatch && byRefMatch && d.remote_request_id && d.remote_request_id !== byRefMatch.request_id) {
        recordDiscrepancy({
          code: 'delegation_identity_mismatch',
          entityType: 'delegation',
          entityRef: d.delegation_id,
          detail: 'Snapshot mapped external_reference to a different request_id than pinned locally.',
        });
        continue;
      }

      const matched = byIdMatch ?? byRefMatch;
      if (!matched) continue;

      if (duplicateRequestIds.has(matched.request_id) || claimedRequestIds.has(matched.request_id)) {
        recordDiscrepancy({
          code: 'delegation_identity_mismatch',
          entityType: 'delegation',
          entityRef: d.delegation_id,
          detail: 'Snapshot request_id matched multiple local delegations.',
        });
        continue;
      }

      if (byIdMatch) {
        const refOwner = ownerByExternalRef.get(matched.external_reference);
        if (refOwner && refOwner !== d.delegation_id) {
          recordDiscrepancy({
            code: 'delegation_identity_mismatch',
            entityType: 'delegation',
            entityRef: d.delegation_id,
            detail: 'Snapshot request external_reference is owned by a different local delegation.',
          });
          continue;
        }
      }

      if (matched.revision < d.revision) {
        recordDiscrepancy({
          code: 'delegation_revision_regression',
          entityType: 'delegation',
          entityRef: d.delegation_id,
          detail: `Snapshot revision ${matched.revision} trails local revision ${d.revision}.`,
        });
        continue;
      }

      claimedRequestIds.add(matched.request_id);
      const snapshotPatch = buildDelegationPatchFromRemoteRequest(
        d,
        matched,
        this.clock().toISOString(),
        {
          writerGeneration: mapping.writer_generation,
        },
      );
      if (snapshotPatch.coordination_state?.blocked_reason === 'remote_already_settled') {
        recordDiscrepancy({
          code: 'remote_already_settled',
          entityType: 'delegation',
          entityRef: d.delegation_id,
          detail:
            'Snapshot reported payment request settled in AlgaPay while local changes were pending.',
        });
      }
      await tx.updateDelegationReconciliation(
        tenant,
        connectionId,
        d.delegation_id,
        snapshotPatch,
      );
      reconciled += 1;
    }

    return reconciled;
  }

  // ── Full Sync Cycle (Connection & Tenant) ────────────────────────────────

  async runConnectionSync(
    tenant: string,
    connectionId: string,
    options: {
      poll?: Partial<AlgaPayEventPollerOptions>;
      outboxLimit?: number;
      skipOutbox?: boolean;
      skipPoll?: boolean;
    } = {},
  ): Promise<AlgaPayConnectionSyncResult> {
    const conn = await this.deps.store.findById(tenant, connectionId);
    if (!conn) {
      return {
        connectionId,
        skipped: true,
        skipReason: 'not_found',
        initialRepair: null,
        poll: null,
        outbox: null,
      };
    }

    if (
      conn.status === 'disconnected' ||
      conn.status === 'pending_authorization' ||
      conn.revoked_at ||
      conn.capabilities?.remote_revoke_pending
    ) {
      return {
        connectionId,
        skipped: true,
        skipReason: conn.capabilities?.remote_revoke_pending
          ? 'remote_revoke_pending'
          : conn.status,
        initialRepair: null,
        poll: null,
        outbox: null,
      };
    }

    if (conn.capabilities?.writer_fenced) {
      return {
        connectionId,
        skipped: true,
        skipReason: 'stale_writer_generation',
        initialRepair: null,
        poll: null,
        outbox: null,
      };
    }

    let initialRepair: AlgaPaySnapshotRepairResult | null = null;
    let poll: AlgaPayEventPollResult | null = null;
    let outbox: AlgaPayOutboxDispatchSummary | null = null;

    if (!options.skipPoll) {
      if (conn.capabilities?.sync?.repair_required) {
        try {
          initialRepair = await this.repairFromSnapshot(tenant, connectionId);
        } catch (error) {
          if (
            error instanceof AlgaPayPublishGateError &&
            (error.code === 'stale_writer_generation' || error.code === 'connection_revoked')
          ) {
            return {
              connectionId,
              skipped: true,
              skipReason: error.code,
              initialRepair: null,
              poll: null,
              outbox: null,
            };
          }
          if (
            error instanceof AlgaPayConnectionError &&
            (error.code === 'credentials_rejected' || error.code === 'no_credentials')
          ) {
            return {
              connectionId,
              skipped: true,
              skipReason: error.code,
              initialRepair: null,
              poll: null,
              outbox: null,
            };
          }
          throw error;
        }
      }
      poll = await this.pollEvents(tenant, connectionId, options.poll);
    }

    if (this.registry.resolveEventHandler('refund.succeeded')) {
      const { replayRefundsAwaitingFlag } = await import('./moneyPostingHandlers');
      await replayRefundsAwaitingFlag({
        tenant,
        connectionId,
        store: this.deps.store,
        clock: this.clock,
        resolveCollectionFlag: (t) => this.resolveCollectionFlag(t),
        externalReferenceResolver: this.deps.externalReferenceResolver,
      });
    }

    if (!options.skipOutbox) {
      outbox = await this.dispatchOutbox(tenant, connectionId, { limit: options.outboxLimit });
    }

    return {
      connectionId,
      skipped: false,
      initialRepair,
      poll,
      outbox,
    };
  }

  /**
   * Runs one bounded sync cycle across all sync-eligible connections of a tenant.
   * Zero-work no-op for tenants without an active/syncable AlgaPay connection.
   */
  async runTenantSync(
    tenant: string,
    options: {
      poll?: Partial<AlgaPayEventPollerOptions>;
      outboxLimit?: number;
    } = {},
  ): Promise<AlgaPayTenantSyncResult> {
    await this.deps.recoverInvoiceCredit?.(tenant, this.clock());
    const connections = await this.deps.store.listConnections(tenant);
    const eligible = connections.filter(
      (c) =>
        c.status !== 'disconnected' &&
        c.status !== 'pending_authorization' &&
        !c.revoked_at &&
        !c.capabilities?.remote_revoke_pending,
    );

    if (eligible.length === 0) {
      return {
        tenant,
        skipped: true,
        connectionsProcessed: 0,
        connectionsFailed: 0,
        results: [],
      };
    }

    const results: AlgaPayConnectionSyncResult[] = [];
    let failed = 0;

    for (const conn of eligible) {
      try {
        const connResult = await this.runConnectionSync(tenant, conn.connection_id, options);
        results.push(connResult);
      } catch (error) {
        failed += 1;
        const code =
          error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
            ? sanitizeSyncErrorCode((error as { code: string }).code)
            : 'sync_error';
        results.push({
          connectionId: conn.connection_id,
          skipped: false,
          initialRepair: null,
          poll: null,
          outbox: null,
          errorCode: code,
        });
      }
    }

    return {
      tenant,
      skipped: false,
      connectionsProcessed: eligible.length,
      connectionsFailed: failed,
      results,
    };
  }

  // ── Observability ────────────────────────────────────────────────────────

  getObservability(
    tenant: string,
    options: Omit<AlgaPaySyncObservabilityOptions, 'clock'> = {},
  ): Promise<AlgaPaySyncObservabilityReport> {
    return getAlgaPaySyncObservability(this.deps.store, tenant, {
      ...options,
      clock: this.clock,
    });
  }

  // ── Internal Authenticated Read Client & Fencing Helpers ─────────────────

  private isConnectionPollable(row: AlgapayConnectionRow): boolean {
    if (row.status === 'disconnected' || row.status === 'pending_authorization' || row.revoked_at) {
      return false;
    }
    if (row.capabilities?.remote_revoke_pending) return false;
    if (row.capabilities?.writer_fenced) return false;
    if (row.installation_ref !== deriveInstallationRef(this.deps.config)) return false;
    return true;
  }

  private buildClient(
    accessToken?: string,
    options?: { writerGeneration?: number; retry?: AlgaPayRetryConfig },
  ): AlgaPayClient {
    if (this.deps.clientFactory) {
      return this.deps.clientFactory(accessToken, options);
    }
    return createAlgaPayClient(this.deps.config, {
      accessToken,
      writerGeneration: options?.writerGeneration,
      retry: options?.retry,
      clock: this.clock,
    });
  }

  private async withAuthenticatedReadClient<T>(
    tenant: string,
    connectionId: string,
    fn: (client: AlgaPayClient) => Promise<T>,
  ): Promise<T> {
    const row = await this.deps.store.findById(tenant, connectionId);
    if (!row) {
      throw new AlgaPayConnectionError('not_found', 'AlgaPay connection not found.');
    }
    if (!this.isConnectionPollable(row)) {
      if (row.capabilities?.remote_revoke_pending) {
        throw new AlgaPayPublishGateError(
          'remote_revoke_pending',
          'AlgaPay connection has a pending remote revocation; sync reads are refused.',
          { connectionId, connectionStatus: row.status },
        );
      }
      if (row.capabilities?.writer_fenced) {
        throw new AlgaPayPublishGateError(
          'stale_writer_generation',
          'AlgaPay connection is fenced as a stale writer.',
          { connectionId, connectionStatus: row.status },
        );
      }
      if (row.revoked_at || row.status === 'disconnected') {
        throw new AlgaPayPublishGateError(
          'connection_revoked',
          'AlgaPay connection has been revoked.',
          { connectionId, connectionStatus: row.status },
        );
      }
      throw new AlgaPayConnectionError(
        'connection_unusable',
        `AlgaPay connection is ${row.status} and cannot run sync reads.`,
        row.status,
      );
    }

    const mappings = await this.deps.store.listMappings(tenant, { connectionId });
    const writerGeneration =
      mappings.find((m) => m.status === 'active')?.writer_generation ??
      mappings[0]?.writer_generation ??
      (typeof row.capabilities?.writer_generation === 'number'
        ? row.capabilities.writer_generation
        : 1);

    const secretName = algaPayCredentialsSecretName(connectionId);
    const raw = await this.deps.secrets.get(tenant, secretName);
    if (!raw) {
      throw new AlgaPayConnectionError(
        'no_credentials',
        'AlgaPay credentials are not available for this connection.',
        row.status,
      );
    }
    let credentials = JSON.parse(raw) as ConnectionCredentials;

    const rotate = async (): Promise<ConnectionCredentials> => {
      try {
        const next = await this.buildClient(undefined, { retry: { maxAttempts: 1 } }).refreshCredentials({
          refresh_token: credentials.refresh_token,
        });
        await this.deps.secrets.set(tenant, secretName, JSON.stringify(next));
        return next;
      } catch (error) {
        if (
          error instanceof AlgaPayAuthError &&
          (error.code === 'stale_writer_generation' || error.code === 'connection_revoked')
        ) {
          throw error;
        }
        if (error instanceof AlgaPayAuthError || error instanceof AlgaPayConflictError) {
          await this.markConnectionNeedsRepair(tenant, connectionId, 'credentials_rejected', {
            markOffline: true,
          });
          throw new AlgaPayConnectionError(
            'credentials_rejected',
            'AlgaPay rejected the stored credentials; reauthorization is required.',
          );
        }
        throw error;
      }
    };

    try {
      if (new Date(credentials.expires_at).getTime() - TOKEN_SKEW_MS <= this.clock().getTime()) {
        credentials = await rotate();
      }
      try {
        return await fn(
          this.buildClient(credentials.access_token, {
            writerGeneration,
            retry: { maxAttempts: 1 },
          }),
        );
      } catch (error) {
        if (error instanceof AlgaPayAuthError && error.status === 401) {
          credentials = await rotate();
          return await fn(
            this.buildClient(credentials.access_token, {
              writerGeneration,
              retry: { maxAttempts: 1 },
            }),
          );
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof AlgaPayAuthError && error.code === 'stale_writer_generation') {
        await this.fenceLocalStaleWriter(tenant, connectionId, writerGeneration);
        throw new AlgaPayPublishGateError(
          'stale_writer_generation',
          `AlgaPay fenced writer generation ${writerGeneration} during sync.`,
          { connectionId, connectionStatus: 'offline', expectedWriterGeneration: writerGeneration },
        );
      }
      if (error instanceof AlgaPayAuthError && error.code === 'connection_revoked') {
        await this.markLocalRevoked(tenant, connectionId);
        throw new AlgaPayPublishGateError(
          'connection_revoked',
          'AlgaPay reported this connection as revoked during sync.',
          { connectionId, connectionStatus: 'disconnected' },
        );
      }
      throw error;
    }
  }

  private async fenceLocalStaleWriter(
    tenant: string,
    connectionId: string,
    localWriterGeneration: number,
  ): Promise<void> {
    await this.deps.store.connectionTransaction(tenant, connectionId, async (tx) => {
      const row = await tx.findById(tenant, connectionId);
      if (!row || row.status === 'disconnected') return;
      await tx.update(tenant, connectionId, {
        status: 'offline',
        health: 'degraded',
        capabilities: {
          ...(row.capabilities ?? {}),
          degraded_reason: 'stale_writer_generation',
          writer_fenced: {
            reason: 'stale_writer_generation',
            detected_at: this.clock().toISOString(),
            local_writer_generation: localWriterGeneration,
          },
        },
      });
      await tx.updateMappingsByConnection(tenant, connectionId, {
        status: 'retired',
        is_default: false,
      });
    });
  }

  private async markLocalRevoked(tenant: string, connectionId: string): Promise<void> {
    const updated = await this.deps.store.connectionTransaction(tenant, connectionId, async (tx) => {
      const row = await tx.findById(tenant, connectionId);
      if (!row) return null;
      const next = await tx.update(tenant, connectionId, {
        status: 'disconnected',
        health: 'revoked',
        revoked_at: row.revoked_at ?? this.clock(),
        capabilities: {
          ...(row.capabilities ?? {}),
          flow: { state: 'none', expires_at: null },
          transfer: null,
        },
      });
      await tx.updateMappingsByConnection(tenant, connectionId, {
        status: 'retired',
        is_default: false,
      });
      return next;
    });
    if (updated) {
      await this.deps.secrets.delete(tenant, algaPayPollHandleSecretName(updated.connection_id));
      if (!updated.capabilities?.remote_revoke_pending) {
        await this.deps.secrets.delete(tenant, algaPayCredentialsSecretName(updated.connection_id));
      }
    }
  }

  private async appendConnectionDiscrepancies(
    tx: AlgaPaySyncTx,
    tenant: string,
    connectionId: string,
    inputs: AlgaPaySnapshotDiscrepancyInput[],
  ): Promise<void> {
    const row = await tx.findById(tenant, connectionId);
    if (!row) return;
    const nowIso = this.clock().toISOString();
    const prevCaps = row.capabilities ?? {};
    const prevSync = prevCaps.sync ?? {};
    const additions: StoredDiscrepancy[] = inputs.map((d) => ({
      code: sanitizeSyncErrorCode(d.code),
      entity_type: d.entityType,
      entity_ref: sanitizeSyncDetail(d.entityRef, 128),
      detail: sanitizeSyncDetail(d.detail),
      detected_at: nowIso,
    }));
    await tx.update(tenant, connectionId, {
      capabilities: {
        ...prevCaps,
        sync: {
          ...prevSync,
          discrepancies: mergeDiscrepancies(prevSync.discrepancies, additions),
        },
      },
    });
  }
}
