import { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { AppError, sanitizeLogString } from '@alga-psa/core';
import { tenantDb } from '@alga-psa/db';
import type {
  AccountingChangeSet,
  AccountingExportAdapter,
  AccountingExportBatch,
  AccountingExternalChange
} from '@alga-psa/types';
import {
  emptyCycleStats,
  MAPPING_SYNC_STATUS,
  type AccountingSyncOperation,
  type AccountingSyncCycleStats
} from './accountingSync.types';
import { SyncCycleRepository } from './syncCycleRepository';
import { SyncOperationsRepository } from './syncOperationsRepository';
import { SyncMappingLedger } from './syncMappingLedger';
import { applyExternalPaymentChange } from './paymentApplier';
import { applyExternalCustomerChange } from './customerApplier';
import { applyExternalDocumentChange } from './driftDetector';
import { applyExternalVoidToInvoice } from './externalVoidApplier';
import { getAccountingSyncSettings } from './accountingSyncSettings';
import { accountingProviderLabel } from '@shared/workflow/persistence/accountingExceptionScope';
import { buildAccountingSettingsHref, WorkflowTaskSyncExceptionService } from './syncExceptionService';
import type { SyncExceptionService } from './syncExceptions.types';
import {
  DefaultSyncNotificationService,
  resolveTokenThresholdToAnnounce,
  type SyncNotificationService
} from './syncNotificationService';
import { AccountingExportInvoiceSelector } from '../accountingExportInvoiceSelector';
import { AccountingExportService, type AccountingExportExecutionResult } from '../accountingExportService';
import { drainApplyCreditOps } from './creditApplicationApplier';
import { drainVoidInvoiceOps } from './invoiceVoidApplier';
import { drainRecordPaymentOps } from './paymentPushApplier';
import { filterAdjustmentEchoes, planAdjustmentSync, reconcileAdjustmentSync } from './algapayAccounting';
import { omitRepresentedOperations } from './adjustmentOperationExportGuard';
import { enqueueEligibleTaxPendingDraftExports } from './syncProducers';
import { ADAPTER_EXPORT_CAPABILITIES } from '../../adapters/accounting/registry';

/**
 * One accounting sync cycle for a tenant×realm:
 *
 *   token health → inbound (customers → payments → document drift)
 *               → outbound drain (scheduled batch through the export pipeline)
 *               → cursor advance
 *
 * The cursor only advances when inbound application succeeds; outbound
 * failures retry per-op with capped attempts and never block the cursor.
 * All appliers are idempotent against the mapping ledger, which is what makes
 * the deliberate cursor overlap (and our own outbound echoes) safe.
 *
 * Testing: for multi-step sequences against stateful QBO behavior (balances,
 * SyncTokens, CDC replay, auto-apply races), drive the appliers with the
 * in-memory simulator in ./testing/qboSimulator.ts instead of canned mocks —
 * see ./testing/README.md.
 */

/** Overlap subtracted from the stored cursor to absorb clock skew. */
export const CURSOR_OVERLAP_MS = 5 * 60 * 1000;

const AUTH_ERROR_CODES = new Set([
  'QBO_AUTH_ERROR',
  'QBO_REFRESH_FAILED',
  'QBO_SETUP_INCOMPLETE',
  // Xero: expired refresh token (terminal re-auth required), 401s, and a
  // missing/removed connection all mean "reconnect required", not a generic
  // cycle failure.
  'XERO_REFRESH_EXPIRED',
  'XERO_REFRESH_FAILED',
  'XERO_UNAUTHORIZED',
  // A connection authorized without the payment read scope cannot poll
  // Payments; reauthorization (reconnect) is required and the grant is
  // unchanged by a token refresh.
  'XERO_SCOPE_INSUFFICIENT',
  'XERO_CONNECTION_NOT_FOUND',
  'XERO_NOT_CONFIGURED'
]);

function adapterSupportsExportType(adapterType: string, exportType: string): boolean {
  const capabilities = ADAPTER_EXPORT_CAPABILITIES as Record<string, readonly string[] | undefined>;
  return Boolean(capabilities[adapterType]?.includes(exportType));
}

export interface RunCycleParams {
  knex: Knex;
  tenantId: string;
  adapterType: string;
  targetRealm: string;
  organisationName?: string | null;
  adapter: AccountingExportAdapter;
  /** From the stored connection; drives the expiry countdown notifications. */
  refreshTokenExpiresAt?: string | null;
  /** Sync-now runs even when the tenant's auto-sync toggle is off. */
  force?: boolean;
  exceptions?: SyncExceptionService;
  notifications?: SyncNotificationService;
  now?: () => Date;
}

export interface RunCycleResult {
  ran: boolean;
  status: 'succeeded' | 'failed' | 'aborted' | 'skipped';
  cycleId?: string;
  stats?: AccountingSyncCycleStats;
  error?: string;
}

function isAuthError(error: unknown): boolean {
  return error instanceof AppError && AUTH_ERROR_CODES.has(error.code);
}

export async function runAccountingSyncCycle(params: RunCycleParams): Promise<RunCycleResult> {
  const now = params.now ?? (() => new Date());
  const { knex, tenantId, adapterType, targetRealm, organisationName } = params;
  const providerLabel = accountingProviderLabel(adapterType);
  const notificationContext = { adapterType, organisationName: organisationName ?? null };

  // A missing change-polling capability only disables the inbound half of the
  // cycle. Queued outbound work (exports, payments, credits, voids) still
  // drains, so an export-only adapter is never stranded by its lack of polling.
  const supportsPolling =
    Boolean(params.adapter.capabilities().supportsChangePolling) && Boolean(params.adapter.fetchChanges);

  const settings = await getAccountingSyncSettings(knex, tenantId);
  if (!settings.autoSyncEnabled && !params.force) {
    return { ran: false, status: 'skipped' };
  }

  const cycles = new SyncCycleRepository(knex);
  const ops = new SyncOperationsRepository(knex);
  const ledger = new SyncMappingLedger(knex, tenantId, adapterType);
  const exceptions = params.exceptions ?? new WorkflowTaskSyncExceptionService(knex, tenantId);
  const notifications = params.notifications ?? new DefaultSyncNotificationService(knex, tenantId);
  const stats = emptyCycleStats();

  // First run starts at "now": connecting must never import history — the
  // onboarding wizard (slice 3) is the deliberate path for that.
  //
  // The resume base is the un-overlapped boundary. It is what `cursor_before`
  // records, so a failed first cycle's fallback reuses the SAME base instead of
  // subtracting the overlap again on every retry (which walked the cursor
  // backward).
  const lastCursor = await cycles.getLastSuccessfulCursor(tenantId, adapterType, targetRealm);
  const resumeBase = lastCursor ? new Date(lastCursor).toISOString() : now().toISOString();
  const since = new Date(new Date(resumeBase).getTime() - CURSOR_OVERLAP_MS).toISOString();

  const cycleId = await cycles.startCycle({
    tenant: tenantId,
    adapterType,
    targetRealm,
    cursorBefore: resumeBase
  });

  // Token expiry countdown (14/7/2 days, each announced once).
  try {
    const threshold = await resolveTokenThresholdToAnnounce(
      knex,
      tenantId,
      targetRealm,
      params.refreshTokenExpiresAt,
      now()
    );
    if (threshold !== null && params.refreshTokenExpiresAt) {
      const daysLeft = Math.max(
        1,
        Math.ceil((new Date(params.refreshTokenExpiresAt).getTime() - now().getTime()) / (24 * 60 * 60 * 1000))
      );
      await notifications.notifyTokenExpiring(targetRealm, daysLeft, threshold, notificationContext);
    }
  } catch (error) {
    logger.warn('[accountingSync] Token expiry check failed', {
      tenantId,
      targetRealm,
      error: error instanceof Error ? error.message : error
    });
  }

  // ── Inbound ────────────────────────────────────────────────────────────
  // Cursor advances ONLY after every change in the poll has been durably
  // handled under the documented strategy. A truncated change set keeps the
  // pre-poll cursor (never skips); a failed fetch/apply leaves the stored
  // cursor untouched. Idempotent appliers make the overlap re-poll safe.
  let cursorAfter: string | undefined;
  if (supportsPolling) {
    let changeSet: AccountingChangeSet;
    try {
      changeSet = await params.adapter.fetchChanges!(tenantId, since, targetRealm);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'change polling failed';

      if (isAuthError(error)) {
        const result = await exceptions.createOrUpdate({
          type: 'accounting_connection_expired',
          entityType: 'connection',
          entityId: `${adapterType}:${targetRealm}`,
          title: `${providerLabel} connection failed authentication`,
          context: {
            adapter_type: adapterType,
            provider_label: providerLabel,
            realm: targetRealm,
            organisation_name: organisationName ?? null,
            direction: 'inbound',
            occurred_at: now().toISOString(),
            summary_code: 'connection_auth_failed',
            what_happened: `The ${providerLabel} connection for ${organisationName || targetRealm} failed authentication: ${message}`,
            impact: `Automatic sync is paused for this ${providerLabel} connection until it is reconnected.`,
            next_step: `Open Accounting settings and reconnect ${providerLabel}.`,
            message,
            details: message,
            record_links: {
              settings_href: buildAccountingSettingsHref(adapterType),
            }
          }
        });
        if (result.created) {
          stats.exceptionsCreated += 1;
          await notifications.notifyConnectionExpired(targetRealm, message, notificationContext);
        }
        await cycles.finishCycle(tenantId, cycleId, { status: 'aborted', stats, error: message });
        return { ran: true, status: 'aborted', cycleId, stats, error: message };
      }

      await cycles.finishCycle(tenantId, cycleId, { status: 'failed', stats, error: message });
      return { ran: true, status: 'failed', cycleId, stats, error: message };
    }

    stats.truncated = changeSet.truncated;

    try {
      const changes = await filterAdjustmentEchoes({ knex, tenantId, adapterType, targetRealm }, changeSet.changes, params.adapter);
      const byType = (entityType: AccountingExternalChange['entityType']) =>
        changes.filter((change) => change.entityType === entityType);

      for (const change of byType('Customer')) {
        await applyExternalCustomerChange({ tenantId, targetRealm, adapterType, organisationName, ledger, exceptions, stats }, change);
      }

      // Reversals must run before applications. A credit/ payment replacement
      // arrives as a deletion plus a new allocation in the same poll: applying
      // the replacement first would be refused by the already-settled guard
      // (the invoice is still settled by the old allocation), and then the old
      // allocation would be reversed — netting the invoice back to unpaid. With
      // deletions first, the balance is freed before the replacement lands.
      const paymentChanges = byType('Payment');
      const orderedPaymentChanges = [
        ...paymentChanges.filter((change) => change.deleted),
        ...paymentChanges.filter((change) => !change.deleted)
      ];

      for (const change of orderedPaymentChanges) {
        await applyExternalPaymentChange(
          { knex, tenantId, adapterType, targetRealm, organisationName, ledger, exceptions, stats, adapter: params.adapter },
          change
        );
      }

      for (const change of [...byType('Invoice'), ...byType('CreditMemo')]) {
        await applyExternalDocumentChange(
          {
            tenantId,
            targetRealm,
            organisationName,
            ledger,
            exceptions,
            stats,
            adapterType,
            knex,
            applyLocalVoid: (invoiceId) =>
              applyExternalVoidToInvoice({ knex, tenantId, invoiceId, adapterType, targetRealm })
          },
          change
        );
      }

      stats.refundReceiptsSeen += byType('RefundReceipt').length;
    } catch (error) {
      // Inbound application failed: do not advance the cursor; the overlap +
      // idempotent appliers make the retry safe next cycle.
      const message = error instanceof Error ? error.message : 'inbound application failed';
      await cycles.finishCycle(tenantId, cycleId, { status: 'failed', stats, error: message });
      logger.error('[accountingSync] Cycle inbound failed', { tenantId, targetRealm, error: message });
      return { ran: true, status: 'failed', cycleId, stats, error: message };
    }

    // Advance only after the poll durably covered everything. A truncated poll
    // has NO safe single-timestamp resume boundary: the unread records can be
    // anywhere in the window, and a newer timestamp from a different, completed
    // feed would skip them. So a truncated poll leaves the cursor untouched —
    // the next cycle re-polls the same window (idempotent appliers make the
    // reprocessing safe), and once the source stops truncating it advances.
    if (!changeSet.truncated) {
      cursorAfter = changeSet.fetchedAt;
    }
  }

  // ── Scheduled reconciliation ───────────────────────────────────────────
  // Recover delegated-tax drafts whose event-time enqueue was missed, before
  // the outbound drain so they export in this same cycle. Respects auto-sync
  // and the cutoff; failures are non-fatal and never block queued work.
  try {
    await enqueueEligibleTaxPendingDraftExports(knex, tenantId, adapterType, targetRealm);
  } catch (error) {
    logger.warn('[accountingSync] Delegated-tax draft reconciliation failed', {
      tenantId,
      targetRealm,
      error: error instanceof Error ? error.message : error
    });
  }

  const scope = { knex, tenantId, adapterType, targetRealm };
  const plan = await planAdjustmentSync(scope).catch(error => {
    logger.error('[accountingSync] Adjustment dependency check failed', { tenantId, targetRealm, error });
    return null;
  });
  // A planner failure cannot release an original export that still needs
  // verification. Read the bound sources without running the planner again.
  const originalHolds = plan === null
    ? await ops.readAdjustmentOriginalHolds(tenantId, adapterType, targetRealm).catch(error => {
        logger.error('[accountingSync] Could not identify adjustment-bound originals', { tenantId, targetRealm, error });
        return null;
      })
    : plan;

  // ── Outbound ───────────────────────────────────────────────────────────
  try {
    if (originalHolds !== null) {
      await drainExportInvoiceOps({ ...scope, organisationName, ops, ledger, exceptions, stats, adapter: params.adapter,
        heldInvoices: originalHolds?.heldInvoices, allowedOriginals: plan?.allowedOriginals });
    }
    if (adapterSupportsExportType(adapterType, 'vendor_bill')) {
      await drainExportVendorBillOps({ knex, tenantId, adapterType, targetRealm, organisationName, ops, ledger, exceptions, stats, adapter: params.adapter });
    }
  } catch (error) {
    // Outbound problems never block the cursor; per-op state handles retries.
    logger.error('[accountingSync] Outbound drain error', {
      tenantId,
      targetRealm,
      error: error instanceof Error ? error.message : error
    });
  }

  // ── Credit application (runs after exports so both CreditMemo and Invoice ──
  // ── mappings are available for the Payment-linking step)               ──
  try {
    await drainApplyCreditOps({ knex, tenantId, adapterType, targetRealm, organisationName, ops, ledger, exceptions, stats, adapter: params.adapter });
  } catch (error) {
    logger.error('[accountingSync] Credit-application drain error', {
      tenantId,
      targetRealm,
      error: error instanceof Error ? error.message : error
    });
  }

  // ── Void invoice ops ────────────────────────────────────────────────────
  try {
    await drainVoidInvoiceOps({ knex, tenantId, adapterType, targetRealm, organisationName, ops, ledger, exceptions, stats, adapter: params.adapter });
  } catch (error) {
    logger.error('[accountingSync] Void-invoice drain error', {
      tenantId,
      targetRealm,
      error: error instanceof Error ? error.message : error
    });
  }

  // ── Outbound payment push (Stripe → QBO) ────────────────────────────────
  try {
    if (originalHolds !== null) {
      await drainRecordPaymentOps({ ...scope, organisationName, ops, ledger, exceptions, stats, adapter: params.adapter,
        heldPayments: originalHolds?.heldPayments, allowedOriginals: plan?.allowedOriginals });
    }
  } catch (error) {
    logger.error('[accountingSync] Record-payment drain error', {
      tenantId,
      targetRealm,
      error: error instanceof Error ? error.message : error
    });
  }

  if (plan?.work.length) {
    try {
      await planAdjustmentSync(scope, false);
    } catch (error) {
      logger.error('[accountingSync] Adjustment dependency refresh failed', { tenantId, targetRealm, error });
    }
  }

  try {
    await reconcileAdjustmentSync(scope, params.adapter);
  } catch (error) {
    logger.error('[accountingSync] Adjustment reconciliation failed', { tenantId, targetRealm, error });
  }

  if (stats.exceptionsCreated > 0) {
    try {
      await notifications.notifyNewExceptions(targetRealm, stats.exceptionsCreated, notificationContext);
    } catch (error) {
      logger.warn('[accountingSync] Exception summary notification failed', {
        tenantId,
        error: error instanceof Error ? error.message : error
      });
    }
  }

  await cycles.finishCycle(tenantId, cycleId, {
    status: 'succeeded',
    cursorAfter,
    stats
  });

  logger.info('[accountingSync] Cycle complete', { tenantId, targetRealm, cycleId, stats });
  return { ran: true, status: 'succeeded', cycleId, stats };
}

interface DrainDeps {
  knex: Knex;
  tenantId: string;
  adapterType: string;
  targetRealm: string;
  organisationName?: string | null;
  ops: SyncOperationsRepository;
  ledger: SyncMappingLedger;
  exceptions: SyncExceptionService;
  stats: AccountingSyncCycleStats;
  adapter?: AccountingExportAdapter;
  heldInvoices?: Set<string>;
  allowedOriginals?: Set<string>;
}

/**
 * Drain pending export_invoice and export_credit_memo ops into one scheduled
 * batch through the existing validate→transform→deliver pipeline, so scheduled
 * and manual exports share one code path, error surface, and audit trail.
 */
async function drainExportInvoiceOps(deps: DrainDeps): Promise<void> {
  const [invoiceOps, creditMemoOps] = await Promise.all([
    deps.ops.listPending(deps.tenantId, deps.adapterType, {
      operation: 'export_invoice',
      targetRealm: deps.targetRealm
    }),
    deps.ops.listPending(deps.tenantId, deps.adapterType, {
      operation: 'export_credit_memo',
      targetRealm: deps.targetRealm
    })
  ]);
  const eligible = await omitRepresentedOperations(deps.knex, deps.tenantId, deps.ops, [
    ...invoiceOps.filter(op => !deps.heldInvoices?.has(op.alga_entity_id) &&
      (!op.payload?.adjustmentPrerequisiteOrganisation || deps.allowedOriginals?.has(op.op_id))),
    ...creditMemoOps,
  ]);
  const pending: AccountingSyncOperation[] = [];
  for (const op of eligible) {
    if (await deps.ops.markInProgress(deps.tenantId, op.op_id) !== false) pending.push(op);
  }

  if (pending.length === 0) {
    return;
  }

  const invoiceIds = Array.from(new Set(pending.map((op) => op.alga_entity_id)));

  let batchId: string | null = null;
  try {
    const batch = await createScheduledBatch(deps, invoiceIds);
    batchId = batch.batch_id;

    const exportService = await AccountingExportService.createForTenant(deps.tenantId);

    const result = await exportService.executeBatch(batch.batch_id);
    const partition = partitionOpsByExportOutcome(pending, result);
    const failures = [...partition.rejected, ...unreportedFailures(partition, batch.batch_id)];

    for (const op of partition.delivered) {
      await deps.ops.markDone(deps.tenantId, op.op_id);
      deps.stats.opsProcessed += 1;

      // The export landed, so any earlier export-failure exception is moot.
      await deps.exceptions.resolve('accounting_sync_export_error', 'invoice', op.alga_entity_id, {
        adapterType: deps.adapterType,
        targetRealm: deps.targetRealm,
      });

      // Re-exported drifted invoices are back in agreement. The deliver step may
      // already have reset the mapping to synced, so resolve unconditionally —
      // resolving without an open task is a no-op.
      const mapping = await deps.ledger.findByAlgaId('invoice', op.alga_entity_id, deps.targetRealm);
      if (
        mapping &&
        (mapping.sync_status === MAPPING_SYNC_STATUS.drift ||
          mapping.sync_status === MAPPING_SYNC_STATUS.externalVoided)
      ) {
        await deps.ledger.update(mapping.id, { syncStatus: MAPPING_SYNC_STATUS.synced, touchSyncedAt: true });
      }
      await deps.exceptions.resolve('accounting_sync_drift', 'invoice', op.alga_entity_id, {
        adapterType: deps.adapterType,
        targetRealm: deps.targetRealm,
      });
    }

    if (failures.length > 0) {
      await failUndeliveredOps(deps, {
        entityType: 'invoice',
        contextIdKey: 'alga_invoice_id',
        title: 'Scheduled accounting export rejected by provider',
        batchId: batch.batch_id,
        failures
      });
      await cancelScheduledBatchIfBlocking(deps, batch.batch_id, rejectionReason(failures));
    }
  } catch (error) {
    const message = formatSyncExportErrorMessage(error, 'scheduled export failed');

    if (error instanceof AppError && error.code === 'ACCOUNTING_EXPORT_EMPTY_BATCH') {
      // Everything queued was already exported — the ops are satisfied.
      await cancelScheduledBatchIfBlocking(deps, batchId);
      for (const op of pending) {
        await deps.ops.markDone(deps.tenantId, op.op_id);
        deps.stats.opsProcessed += 1;
      }
      return;
    }

    // A failed scheduled batch must not survive in a status that trips the
    // duplicate-selection guard, or every later drain for these invoices dies
    // on "batch already exists" without ever re-attempting the export.
    await cancelScheduledBatchIfBlocking(deps, batchId);

    // Validation failures are deterministic — retrying cannot fix a missing
    // mapping — so the exception is filed on the first failure instead of
    // after the attempts cap. Dedupe keeps repeat cycles from spamming the
    // inbox. Transient errors (network, rate limits, 5xx) keep the
    // retry-then-alert shape.
    const isValidationFailure =
      error instanceof AppError && error.code === 'ACCOUNTING_EXPORT_VALIDATION_FAILED';
    const validationErrors =
      isValidationFailure && Array.isArray((error.details as any)?.validationErrors)
        ? ((error.details as any).validationErrors as Array<{ code: string; message: string }>)
        : undefined;

    for (const op of pending) {
      const nextStatus = await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      deps.stats.opsFailed += 1;

      if (isValidationFailure || nextStatus === 'skipped') {
        const providerLabel = accountingProviderLabel(deps.adapterType);
        const detailText = validationErrors?.length
          ? validationErrors.map((item) => `${item.code}: ${item.message}`).join('\n')
          : message;
        const result = await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'invoice',
          entityId: op.alga_entity_id,
          title: isValidationFailure
            ? `Scheduled ${providerLabel} export failed validation`
            : `Scheduled ${providerLabel} export keeps failing`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: isValidationFailure ? 'export_validation_failed' : 'export_failed',
            what_happened: detailText,
            impact: `The invoice was not exported to ${providerLabel}.`,
            next_step: `Fix the validation or mapping issue in Accounting settings or on the invoice, then run Sync now.`,
            alga_invoice_id: op.alga_entity_id,
            batch_id: batchId,
            attempts: op.attempts + 1,
            message,
            details: detailText,
            realm: deps.targetRealm,
            record_links: {
              invoice_href: `/msp/invoices/${encodeURIComponent(op.alga_entity_id)}`,
              batch_href: batchId ? `/msp/billing?tab=accounting-exports&batchId=${encodeURIComponent(batchId)}` : null,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        if (result.created) {
          deps.stats.exceptionsCreated += 1;
        }
      }
    }

    logger.warn('[accountingSync] Scheduled export batch failed', {
      tenantId: deps.tenantId,
      targetRealm: deps.targetRealm,
      batchId,
      invoiceCount: invoiceIds.length,
      error: message
    });
  }
}

interface ExportOutcomePartition {
  delivered: AccountingSyncOperation[];
  rejected: Array<{ op: AccountingSyncOperation; message: string }>;
  /** No outcome reported for the op's entity (not in the batch, or the adapter said nothing). */
  unreported: AccountingSyncOperation[];
}

/**
 * Split pending ops by what the export actually did to their entity. Shared by
 * the invoice and vendor-bill drains. Ops in neither set are never treated as
 * done: the caller retries them (markFailed) so a silent gap cannot read as success.
 */
function partitionOpsByExportOutcome(
  ops: AccountingSyncOperation[],
  result: AccountingExportExecutionResult | undefined
): ExportOutcomePartition {
  // AccountingExportService always reports per-entity outcomes. A result with
  // none (lightweight service doubles) carries no failure information, so
  // executeBatch returning without throwing keeps its historical meaning.
  if (!result?.deliveredEntityIds && !result?.failedEntities) {
    return { delivered: ops, rejected: [], unreported: [] };
  }
  const delivered = new Set(result.deliveredEntityIds ?? []);
  const rejected = new Map((result.failedEntities ?? []).map((item) => [item.entityId, item.message]));
  const partition: ExportOutcomePartition = { delivered: [], rejected: [], unreported: [] };
  for (const op of ops) {
    const rejection = rejected.get(op.alga_entity_id);
    if (rejection !== undefined) partition.rejected.push({ op, message: rejection });
    else if (delivered.has(op.alga_entity_id)) partition.delivered.push(op);
    else partition.unreported.push(op);
  }
  return partition;
}

/**
 * Fail ops the provider rejected (or never reported on) and file an export-error
 * exception for each, so the cycle no longer reports them as synced.
 */
async function failUndeliveredOps(
  deps: DrainDeps,
  params: {
    entityType: 'invoice' | 'vendor_bill';
    contextIdKey: 'alga_invoice_id' | 'alga_vendor_bill_id';
    title: string;
    batchId: string;
    failures: Array<{ op: AccountingSyncOperation; message: string }>;
  }
): Promise<void> {
  const providerLabel = accountingProviderLabel(deps.adapterType);
  for (const { op, message } of params.failures) {
    await deps.ops.markFailed(deps.tenantId, op.op_id, message);
    deps.stats.opsFailed += 1;
    const result = await deps.exceptions.createOrUpdate({
      type: 'accounting_sync_export_error',
      entityType: params.entityType,
      entityId: op.alga_entity_id,
      title: params.title,
      context: {
        adapter_type: deps.adapterType,
        provider_label: providerLabel,
        organisation_name: deps.organisationName ?? null,
        direction: 'outbound',
        occurred_at: new Date().toISOString(),
        summary_code: 'export_rejected_by_provider',
        what_happened: message,
        impact: `The ${params.entityType === 'vendor_bill' ? 'vendor bill' : 'invoice'} was not delivered to ${providerLabel}.`,
        next_step: `Review the export batch error and ${providerLabel} settings, then retry sync.`,
        [params.contextIdKey]: op.alga_entity_id,
        batch_id: params.batchId,
        attempts: op.attempts + 1,
        message,
        details: message,
        realm: deps.targetRealm,
        record_links: {
          ...(params.entityType === 'invoice' ? { invoice_href: `/msp/invoices/${encodeURIComponent(op.alga_entity_id)}` } : {}),
          batch_href: `/msp/billing?tab=accounting-exports&batchId=${encodeURIComponent(params.batchId)}`,
          settings_href: buildAccountingSettingsHref(deps.adapterType),
        }
      }
    });
    if (result.created) {
      deps.stats.exceptionsCreated += 1;
    }
  }
}

function unreportedFailures(partition: ExportOutcomePartition, batchId: string) {
  return partition.unreported.map((op) => ({
    op,
    message: `Export batch ${batchId} reported no delivery outcome for this document; it will be retried`
  }));
}

/**
 * A batch left in needs_attention (partial delivery) trips the duplicate-selection
 * guard, so release it like the catch path does. The provider messages are kept
 * in the cancellation note; per-line errors stay on the batch.
 */
function rejectionReason(failures: Array<{ message: string }>): string {
  return `Auto-cancelled by scheduled sync: ${failures.length} document(s) rejected by the provider so the batch would block retries. ${failures
    .map((item) => item.message).slice(0, 3).join(' | ')}`;
}

type VendorBillExportRow = {
  bill_id: string;
  bill_number: string;
  total_amount: string | number | null;
  currency_code: string | null;
};

async function drainExportVendorBillOps(deps: DrainDeps): Promise<void> {
  const pending = await deps.ops.listPending(deps.tenantId, deps.adapterType, {
    operation: 'export_vendor_bill',
    targetRealm: deps.targetRealm
  });

  if (pending.length === 0) {
    return;
  }

  for (const op of pending) {
    await deps.ops.markInProgress(deps.tenantId, op.op_id);
  }

  const remaining: AccountingSyncOperation[] = [];
  for (const op of pending) {
    const mapping = await deps.ledger.findByAlgaId('vendor_bill', op.alga_entity_id, deps.targetRealm);
    if (mapping) {
      await deps.ops.markDone(deps.tenantId, op.op_id);
      deps.stats.opsProcessed += 1;
      await deps.exceptions.resolve('accounting_sync_export_error', 'vendor_bill', op.alga_entity_id, {
        adapterType: deps.adapterType,
        targetRealm: deps.targetRealm,
      });
      continue;
    }
    remaining.push(op);
  }

  if (remaining.length === 0) {
    return;
  }

  const billIds = Array.from(new Set(remaining.map((op) => op.alga_entity_id)));
  let batchId: string | null = null;

  try {
    const batch = await createScheduledVendorBillBatch(deps, billIds);
    batchId = batch.batch_id;

    const exportService = await AccountingExportService.createForTenant(deps.tenantId);
    const result = await exportService.executeBatch(batch.batch_id);
    const partition = partitionOpsByExportOutcome(remaining, result);
    const failures = [...partition.rejected, ...unreportedFailures(partition, batch.batch_id)];

    for (const op of partition.delivered) {
      await deps.ops.markDone(deps.tenantId, op.op_id);
      deps.stats.opsProcessed += 1;
      await deps.exceptions.resolve('accounting_sync_export_error', 'vendor_bill', op.alga_entity_id, {
        adapterType: deps.adapterType,
        targetRealm: deps.targetRealm,
      });
    }

    if (failures.length > 0) {
      await failUndeliveredOps(deps, {
        entityType: 'vendor_bill',
        contextIdKey: 'alga_vendor_bill_id',
        title: 'Scheduled vendor bill export rejected by provider',
        batchId: batch.batch_id,
        failures
      });
      await cancelScheduledBatchIfBlocking(deps, batch.batch_id, rejectionReason(failures));
    }
  } catch (error) {
    const message = formatSyncExportErrorMessage(error, 'scheduled vendor bill export failed');

    if (error instanceof AppError && error.code === 'ACCOUNTING_EXPORT_EMPTY_BATCH') {
      await cancelScheduledBatchIfBlocking(deps, batchId);
      for (const op of remaining) {
        await deps.ops.markDone(deps.tenantId, op.op_id);
        deps.stats.opsProcessed += 1;
      }
      return;
    }

    await cancelScheduledBatchIfBlocking(deps, batchId);

    const isValidationFailure =
      error instanceof AppError && error.code === 'ACCOUNTING_EXPORT_VALIDATION_FAILED';
    const validationErrors =
      isValidationFailure && Array.isArray((error.details as any)?.validationErrors)
        ? ((error.details as any).validationErrors as Array<{ code: string; message: string }>)
        : undefined;

    for (const op of remaining) {
      const nextStatus = isValidationFailure
        ? await deps.ops.markFailedTerminal(deps.tenantId, op.op_id, message)
        : await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      deps.stats.opsFailed += 1;

      if (isValidationFailure || nextStatus === 'skipped') {
        const providerLabel = accountingProviderLabel(deps.adapterType);
        const detailText = validationErrors?.length
          ? validationErrors.map((item) => `${item.code}: ${item.message}`).join('\n')
          : message;
        const result = await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'vendor_bill',
          entityId: op.alga_entity_id,
          title: isValidationFailure
            ? `Scheduled ${providerLabel} vendor bill export failed validation`
            : `Scheduled ${providerLabel} vendor bill export keeps failing`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: isValidationFailure ? 'vendor_bill_export_validation_failed' : 'vendor_bill_export_failed',
            what_happened: detailText,
            impact: `The vendor bill was not exported to ${providerLabel}.`,
            next_step: `Fix the validation or mapping issue in Accounting settings, then retry sync.`,
            alga_vendor_bill_id: op.alga_entity_id,
            batch_id: batchId,
            attempts: op.attempts + 1,
            message,
            details: detailText,
            realm: deps.targetRealm,
            record_links: {
              batch_href: batchId ? `/msp/billing?tab=accounting-exports&batchId=${encodeURIComponent(batchId)}` : null,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        if (result.created) {
          deps.stats.exceptionsCreated += 1;
        }
      }
    }

    logger.warn('[accountingSync] Scheduled vendor bill export batch failed', {
      tenantId: deps.tenantId,
      targetRealm: deps.targetRealm,
      batchId,
      billCount: billIds.length,
      error: message
    });
  }
}

/**
 * Create the scheduled batch, recovering once from a wedged predecessor: if
 * the duplicate-selection guard points at an engine-owned scheduled batch
 * that a previous failed drain left behind, cancel it and retry — operators
 * fix the underlying problem (e.g. restore a mapping), and the next drain
 * must be able to try the export again. Manual batches are operator-owned
 * and never auto-cancelled.
 */
async function createScheduledBatch(deps: DrainDeps, invoiceIds: string[]): Promise<AccountingExportBatch> {
  const selector = new AccountingExportInvoiceSelector(deps.knex, deps.tenantId);
  const createOptions = {
    adapterType: deps.adapterType,
    targetRealm: deps.targetRealm,
    origin: 'scheduled' as const,
    notes: 'Scheduled accounting sync',
    filters: {
      invoiceIds,
      // Re-exports (drift resolution) must not be filtered out as already-synced.
      excludeSyncedInvoices: false
    }
  };

  try {
    const { batch } = await selector.createBatchFromFilters(createOptions);
    return batch;
  } catch (error) {
    const staleBatchId =
      error instanceof AppError && error.code === 'ACCOUNTING_EXPORT_DUPLICATE'
        ? ((error.details as any)?.batchId as string | undefined)
        : undefined;
    if (!staleBatchId) {
      throw error;
    }

    const cancelled = await cancelScheduledBatchIfBlocking(deps, staleBatchId);
    if (!cancelled) {
      throw error;
    }

    const { batch } = await selector.createBatchFromFilters(createOptions);
    return batch;
  }
}

async function createScheduledVendorBillBatch(deps: DrainDeps, billIds: string[]): Promise<AccountingExportBatch> {
  const db = tenantDb(deps.knex, deps.tenantId);
  const bills = (await db.table<VendorBillExportRow>('vendor_bills')
    .whereIn('bill_id', billIds)
    .select('bill_id', 'bill_number', 'total_amount', 'currency_code')) as VendorBillExportRow[];

  if (bills.length !== billIds.length) {
    const found = new Set(bills.map((bill) => bill.bill_id));
    const missing = billIds.filter((billId) => !found.has(billId));
    throw new AppError('VENDOR_BILL_EXPORT_BILL_NOT_FOUND', 'One or more vendor bills no longer exist', {
      missingBillIds: missing
    });
  }

  const exportService = await AccountingExportService.createForTenant(deps.tenantId);
  const createOptions = {
    adapter_type: deps.adapterType,
    target_realm: deps.targetRealm,
    export_type: 'vendor_bill',
    origin: 'scheduled' as const,
    notes: 'Scheduled vendor bill accounting sync',
    filters: {
      billIds
    }
  };

  let batch: AccountingExportBatch;
  try {
    batch = await exportService.createBatch(createOptions);
  } catch (error) {
    const staleBatchId =
      error instanceof AppError && error.code === 'ACCOUNTING_EXPORT_DUPLICATE'
        ? ((error.details as any)?.batchId as string | undefined)
        : undefined;
    if (!staleBatchId) {
      throw error;
    }

    const cancelled = await cancelScheduledBatchIfBlocking(deps, staleBatchId);
    if (!cancelled) {
      throw error;
    }
    batch = await exportService.createBatch(createOptions);
  }

  await exportService.appendLines(batch.batch_id, {
    lines: bills.map((bill) => ({
      batch_id: batch.batch_id,
      document_id: bill.bill_id,
      document_line_id: null,
      client_id: null,
      amount_cents: Math.round(Number(bill.total_amount ?? 0)),
      currency_code: bill.currency_code ?? 'USD',
      payload: {
        document_number: bill.bill_number,
        document_kind: 'vendor_bill'
      }
    }))
  });

  return batch;
}

const MAX_SYNC_ERROR_MESSAGE_LENGTH = 500;

function formatSyncExportErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error && error.message.trim().length > 0
    ? error.message.trim()
    : fallback;
  const scrubbed = sanitizeLogString(raw);
  if (scrubbed.length <= MAX_SYNC_ERROR_MESSAGE_LENGTH) {
    return scrubbed;
  }
  return `${scrubbed.slice(0, MAX_SYNC_ERROR_MESSAGE_LENGTH - 1).trimEnd()}…`;
}

/**
 * Cancel an engine-owned scheduled batch if it sits in a status the
 * duplicate-selection guard treats as blocking. Returns true when the batch
 * was cancelled. The batch (and its validation errors) stays readable in the
 * exports UI as a historical record.
 */
async function cancelScheduledBatchIfBlocking(
  deps: DrainDeps,
  batchId: string | null,
  reason = 'Auto-cancelled by scheduled sync: batch did not deliver and would block future scheduled exports'
): Promise<boolean> {
  if (!batchId) {
    return false;
  }

  try {
    const exportService = await AccountingExportService.createForTenant(deps.tenantId);
    const { batch } = await exportService.getBatchWithDetails(batchId);
    if (!batch || batch.origin !== 'scheduled') {
      return false;
    }

    const blocking: Array<AccountingExportBatch['status']> = ['pending', 'validating', 'needs_attention', 'ready'];
    if (!blocking.includes(batch.status)) {
      return false;
    }

    await exportService.cancelBatch(batchId, { reason });
    return true;
  } catch (error) {
    logger.warn('[accountingSync] Failed to auto-cancel scheduled export batch', {
      tenantId: deps.tenantId,
      batchId,
      error: error instanceof Error ? error.message : error
    });
    return false;
  }
}
