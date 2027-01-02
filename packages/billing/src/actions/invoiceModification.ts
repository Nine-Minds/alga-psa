// @ts-nocheck
'use server'

import { transitionQuoteStatus } from '@alga-psa/shared/lib/quotes/quoteLifecycleEvents';
import { loadInvoiceChargeLineIds } from '../services/invoiceChargeLineage';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { Session } from 'next-auth';
import { Temporal } from '@js-temporal/polyfill';
import { resolveSourceDerivedPartialPeriod } from '../lib/billing/compute/contractInvoiceAdjustments';
import { createTenantKnex } from '@alga-psa/db';
import { toISODate } from '@alga-psa/core';
import { writeInvoiceAudit } from '@alga-psa/db';
import { applyCreditToInvoiceInternal, resolveCreditExpirationDate, resolveCreditDrawdownPolicy } from './creditActions';
import { numberCreditNote, postNegativeInvoiceCredit } from '../lib/negativeInvoiceCredit';
import { findLinkedRefundNoteRefusal, findLinkedReopenRefusal } from '../lib/algapayLinkedRecords';
import { getInvoiceAvailableCredit } from '../lib/creditBalance';
import { computeBalanceDue, deriveInvoiceStatus } from '../lib/balanceDue';
import { reverseCreditApplicationsForInvoice } from '../lib/creditReversal';
import { clearPrepaidReplenishmentForInvoice } from '../lib/prepaidAutoReplenishment';
import { ExpectedInvoiceActionError, InvoiceNotDraftError, InvoiceHasPaymentsError } from '../lib/invoiceDeletionErrors';
import { IInvoiceCharge, InvoiceViewModel, DiscountType, type IUserWithRoles, type ManualPartialPeriodMetadata } from '@alga-psa/types';
import { BillingEngine } from '../lib/billing/billingEngine';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import ProjectBillingCapUsage from '../models/projectBillingCapUsage';
import { capAppliesToInvoiceCurrency } from '../lib/billing/compute/projectCapMath';
import ProjectBillingScheduleEntry from '../models/projectBillingScheduleEntry';
import { persistInvoiceCharges, persistManualInvoiceCharges, recalculatePercentageDiscountInvoiceCharges, resolveTaxRegionCodeForRate, validateManualChargeAttribution } from '../services/invoiceService'; // Import persistManualInvoiceCharges
import QuoteActivity from '../models/quoteActivity';
import { remarkProviderInvoiceTax } from '../lib/tax-provider/remarkInvoiceTax';
import { queueTaxProviderCommit } from '../lib/tax-provider/queueCommit';
import { queueTaxProviderRefund } from '../lib/tax-provider/queueRefund';
import { handleDeletedTaxProviderInvoice } from '../lib/tax-provider/queueVoid';
import {
  checkTaxProviderReopenBeforeUnfinalize,
  drainQueuedTaxProviderReopenAfterCommit,
  queueTaxProviderReopen,
  type VerifiedTaxProviderReopen,
} from '../lib/tax-provider/queueReopen';
import type { TaxProviderOperation } from '../repositories/taxProviderOperationRepository';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { QUOTE_ACTIVITY_TYPES } from '../lib/quoteActivityTypes';
import { reconcileAutomaticInvoiceAdjustments } from '../services/invoiceAutomaticAdjustments';
import Invoice from '@alga-psa/billing/models/invoice';
import { v4 as uuidv4 } from 'uuid';
// import { getRedisStreamClient } from '@alga-psa/workflow-streams'; // No longer directly used here
import { publishNonCatalogWorkflowEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  buildCreditNoteCreatedPayload,
  buildCreditNoteVoidedPayload,
} from '@alga-psa/workflow-streams';

import { validateInvoiceFinalization, validateInvoiceFinalizationInternal } from './taxSourceActions';
import { enqueueInvoiceAutoExport } from '../services/accountingSync/syncProducers';
import { assertInvoiceNotExported, findInvoiceExportInProgress } from '../services/accountingSync/invoiceExportGuards';
import {
  inspectInvoiceEditable,
  type InvoiceAdjustmentCapability,
} from '../services/invoiceAdjustmentEditability';

export type { InvoiceAdjustmentCapability } from '../services/invoiceAdjustmentEditability';
import { startInvoiceAutopay } from '../services/autopayBridge';
import { resolveInitialInvoiceNumberSource, type InvoiceNumberSource } from '../services/accountingSync/invoiceNumberSource';
import {
  activateHourBlocksForFinalizedInvoice as activateHourBlocksForFinalizedInvoiceCore,
  classifyInvoiceCreditHandling,
} from '../services/prepaidReplenishmentSettlement';
import {
  lockInvoiceBlocksWithLineSiblings,
  lockPrepaidBlockOwnersForInvoice,
  redrawContractLines,
  releaseAndVoidLinkedBlock,
  supersedeExpiryIssuancesForLine,
} from '../services/prepaidBlockLifecycleService';
import { assertInvoiceExportReady, InvoiceExportReadinessError } from '../services/accountingSync/exportReadiness';
import { AuthenticationError, withAuth } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { withSerializableAuth } from './serializableAuth';
import { getSession } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  actionError,
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import logger from '@alga-psa/core/logger';
import { featureFlags } from '@alga-psa/core/server';
import type { PreferredPaymentMethod } from '@alga-psa/shared/billingClients/paymentPreferences';
import { InvalidPaymentTermError } from '@alga-psa/shared/billingClients/paymentTermValidation';
import { ALGAPAY_FEATURE_FLAG, isAlgaPayConfigured } from '../services/algapay/connectionConfig';
import { resolveAlgaPayInvoiceCredit } from '../services/algapay/invoiceCreditResolution';
import { recordAlgaPayFinalizationIntentInTx } from '../services/algapay/invoicePublishService';
import {
  guardAlgaPayDelegatedInvoiceMutationInTx,
  isAlgaPayDelegationGuardBlocked,
} from '../services/algapay/delegationMutationGuard';
import { applyDraftBillingProfileChange } from '../lib/billing/applyDraftBillingProfileChange';
import {
  ManualInvoiceError,
  type ManualInvoiceErrorCode,
  type ManualInvoiceFailure,
  isTaxConfigurationError,
  taxConfigurationMessageKey,
} from '../errors/manualInvoiceErrors';
import {
  MarketplaceFinalizationVersionConflictError,
  deleteDraftInvoiceMarketplaceEvidenceSnapshotBridge,
  finalizeInvoiceMarketplaceEvidenceSnapshotBridge,
  unfinalizeInvoiceMarketplaceEvidenceSnapshotBridge,
  verifyInvoiceMarketplaceFinalizationBridge,
  type MarketplaceFinalizationVersionExpectationBridge,
} from '../services/enterpriseMarketplaceBridge';
export {
  MarketplaceFinalizationVersionConflictError,
  type MarketplaceFinalizationVersionExpectationBridge,
};
import { INVOICE_ACTION_CAPABILITY } from './invoiceActionCapabilities';

function tenantScopedTable<Row extends object = Record<string, unknown>>(
  conn: Knex | Knex.Transaction,
  tenant: string,
  tableExpression: string
) {
  return tenantDb(conn, tenant).table<Row>(tableExpression);
}

// The activation logic lives in a service module so worker processes (Temporal
// auto-pay) can settle replenishment invoices without loading this actions file.
export async function activateHourBlocksForFinalizedInvoice(
  invoiceId: string,
  knex: Knex | Knex.Transaction,
  tenant: string,
  userId: string | null
): Promise<void> {
  await activateHourBlocksForFinalizedInvoiceCore(invoiceId, knex, tenant, userId);
}

/**
 * Unfinalize hook for ad-hoc prepaid hour blocks. Runs inside the unfinalize
 * transaction so the invoice and its blocks move together or not at all:
 *   - an ACTIVE or EXPIRED block that was never used (immutable `first_allocated_at`
 *     marker null, no live allocation rows) returns to `pending` so FIFO burn
 *     can no longer select it, with a `purchase_reversal` audit row;
 *   - an ACTIVE or EXPIRED block that has been used blocks unfinalization with an
 *     actionable error naming the block and its usage (v1 answer: reject, never
 *     half-reverse);
 *   - voided and already-pending blocks are left as-is.
 */
async function deactivateHourBlocksForUnfinalizedInvoice(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  userId: string,
): Promise<void> {
  // Row-lock the affected blocks (canonical block_id order) so the used-check
  // and the pending transition serialize against allocateTimeEntry, which
  // locks the same rows before writing allocations/first_allocated_at. Without
  // the lock, a concurrent allocation committing between the check and the
  // update left a `pending` (unburnable) block with live allocations against
  // it (review run b2b3038e). Holding the lock means an in-flight allocation
  // has necessarily committed (marker visible, allocation rows countable) or
  // rolled back before the check runs.
  // Prepaid Block config/issuance rows lock before any block row (plan Risk 6).
  await lockPrepaidBlockOwnersForInvoice(trx, tenant, invoiceId);
  const linkedBlocks = await tenantScopedTable(trx, tenant, 'hour_blocks')
    .where({ tenant, source_invoice_id: invoiceId })
    .orderBy('block_id', 'asc')
    .forUpdate()
    .select('block_id', 'status', 'total_minutes', 'remaining_minutes', 'first_allocated_at', 'contract_line_id');

  for (const block of linkedBlocks) {
    if (block.status !== 'active' && block.status !== 'expired') {
      continue;
    }

    // Authoritative "ever used" marker first (survives reversal), live rows as
    // belt-and-suspenders — same guard shape as voidHourBlock.
    const hasLiveAllocations = Number(
      (
        await tenantScopedTable(trx, tenant, 'hour_block_time_allocations')
          .where({ tenant, block_id: block.block_id })
          .count({ count: '*' })
          .first()
      )?.count ?? 0,
    ) > 0;

    if (block.first_allocated_at != null || hasLiveAllocations) {
      const usedMinutes = Number(block.total_minutes) - Number(block.remaining_minutes);
      const usedHours = (usedMinutes / 60).toFixed(1);
      const totalHours = (Number(block.total_minutes) / 60).toFixed(1);
      throw expectedInvoiceActionError(
        `Cannot unfinalize this invoice: its hour block ${block.block_id} has already been used (${usedHours} of ${totalHours} hrs). Consider a separate adjustment or credit note to correct the invoice.`,
        'msp/invoicing:errors.invoice.usedHourBlockUnfinalize',
        { blockId: block.block_id, usedHours, totalHours },
      );
    }

    const now = new Date().toISOString();
    await tenantScopedTable(trx, tenant, 'hour_blocks')
      .where({ tenant, block_id: block.block_id })
      .update({
        status: 'pending',
        purchased_at: null,
        updated_at: now,
      });
    await tenantScopedTable(trx, tenant, 'hour_block_audit').insert({
      tenant,
      block_id: block.block_id,
      type: 'purchase_reversal',
      minutes_delta: null,
      reason: 'Invoice unfinalized',
      created_by: userId,
      metadata: { source_invoice_id: invoiceId },
    });

    if (block.contract_line_id) {
      // The expiry follow-on scheduled at activation belongs to the activated
      // block; finalizing again reschedules it from the (possibly new) date.
      await supersedeExpiryIssuancesForLine(trx, tenant, block.contract_line_id, {
        reason: 'Source block returned to pending (invoice unfinalized)',
        onlySourceBlockId: block.block_id,
      });
    }
  }
}

// Interface definitions specific to manual updates (might move to interfaces file later)
export interface ManualInvoiceUpdate {
  service_id?: string;
  description?: string;
  quantity?: number;
  rate?: number;
  item_id: string;
  is_discount?: boolean;
  discount_type?: DiscountType;
  discount_percentage?: number;
  applies_to_item_id?: string;
  is_taxable?: boolean; // Keep for purely manual items without service
  /** Optional location attribution for the manual line. */
  location_id?: string | null;
  /** Explicit billing profile for the manual line. */
  billing_profile_id?: string | null;
  client_contract_id?: string | null;
  service_period_start?: string | null;
  service_period_end?: string | null;
  adjustment_period_start?: string | null;
  adjustment_period_end?: string | null;
  /** Service-level discount target (resolved to an item id on save). */
  applies_to_service_id?: string;
  /** Partial-period inputs and reason, kept alongside the resolved amount. */
  manual_line_metadata?: Record<string, unknown> | null;
}

interface ManualItemsUpdate {
  newItems: IInvoiceCharge[];
  updatedItems: ManualInvoiceUpdate[]; // This uses the interface above, but it's not used in the functions moved here? Recheck original file.
  removedItemIds: string[];
  invoice_number?: string; // Added based on usage in updateManualInvoiceItems
}

type ProjectCapRollbackDelta = {
  configId: string;
  billed: number;
  writtenDown: number;
  notifiedThresholds?: number[];
};

function normalizeTransactionMetadata(value: unknown): Record<string, any> {
  if (value && typeof value === 'object') {
    return value as Record<string, any>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

async function releaseProjectBillingForDeletedInvoice(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<void> {
  const invoicedEntries = await tenantScopedTable(trx, tenant, 'project_billing_schedule_entries')
    .where({ invoice_id: invoiceId, status: 'invoiced' })
    .select('schedule_entry_id');

  for (const entry of invoicedEntries) {
    const transitioned = await ProjectBillingScheduleEntry.transitionStatus(
      entry.schedule_entry_id,
      'invoiced',
      'approved',
      {
        invoice_id: null,
        invoice_charge_id: null,
      },
      trx,
    );
    if (!transitioned) {
      throw new Error(
        `Project billing schedule entry ${entry.schedule_entry_id} could not be reverted`,
      );
    }
  }

  const invoiceRow = await tenantScopedTable(trx, tenant, 'invoices')
    .where({ invoice_id: invoiceId })
    .first('currency_code');
  const invoiceCurrency: string | null = invoiceRow?.currency_code ?? null;

  const invoiceTransactions = await tenantScopedTable(trx, tenant, 'transactions')
    .where({ invoice_id: invoiceId, type: 'invoice_generated' })
    .select('transaction_id', 'metadata');

  for (const invoiceTransaction of invoiceTransactions) {
    const metadata = normalizeTransactionMetadata(invoiceTransaction.metadata);
    if (metadata.project_billing_cap_rolled_back === true) {
      continue;
    }
    const deltas = Array.isArray(metadata.project_billing_cap_deltas)
      ? metadata.project_billing_cap_deltas as ProjectCapRollbackDelta[]
      : [];
    if (deltas.length === 0) {
      continue;
    }

    for (const delta of deltas) {
      // Re-pinning a project's currency zeroes its cap usage, so a delta
      // recorded in the invoice's currency no longer has anything to undo.
      const capConfig = await tenantScopedTable(trx, tenant, 'project_billing_configs')
        .where({ config_id: delta.configId })
        .first('currency');
      if (capConfig && !capAppliesToInvoiceCurrency(capConfig.currency, invoiceCurrency)) {
        continue;
      }
      await ProjectBillingCapUsage.ensureRow(delta.configId, trx);
      const usage = await ProjectBillingCapUsage.getForUpdate(delta.configId, trx);
      if (!usage) {
        throw new Error(`Project billing cap usage ${delta.configId} could not be locked`);
      }
      const billedRollback = Math.min(usage.billed_amount, Number(delta.billed) || 0);
      const writtenDownRollback = Math.min(
        usage.written_down_amount,
        Number(delta.writtenDown) || 0,
      );
      await ProjectBillingCapUsage.increment(
        delta.configId,
        { billed: -billedRollback, writtenDown: -writtenDownRollback },
        trx,
      );

      const notifiedThresholds = new Set(delta.notifiedThresholds ?? []);
      if (notifiedThresholds.size > 0) {
        await tenantScopedTable(trx, tenant, 'project_billing_cap_usage')
          .where({ config_id: delta.configId })
          .update({
            notified_thresholds: JSON.stringify(
              usage.notified_thresholds.filter(
                (threshold) => !notifiedThresholds.has(threshold),
              ),
            ),
            updated_at: new Date().toISOString(),
          });
      }
    }

    await tenantScopedTable(trx, tenant, 'transactions')
      .where({ transaction_id: invoiceTransaction.transaction_id })
      .update({
        metadata: {
          ...metadata,
          project_billing_cap_rolled_back: true,
        },
      });
  }
}

async function releaseMaterialsForDeletedInvoice(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<void> {
  const releasedAt = new Date().toISOString();
  for (const tableName of ['project_materials', 'ticket_materials', 'ticket_fixed_fee_services']) {
    await tenantScopedTable(trx, tenant, tableName)
      .where({ billed_invoice_id: invoiceId, is_billed: true })
      .update({
        is_billed: false,
        billed_invoice_id: null,
        billed_at: null,
        updated_at: releasedAt,
      });
  }
}

/**
 * Draft-deletion hook for ad-hoc prepaid hour blocks: voids any `pending`
 * hour_blocks linked to this invoice (via source_invoice_id) and writes the
 * `void` audit row, then detaches the FK reference. Must run before the
 * invoice row is deleted — the `hour_blocks_invoice_fkey` FK is `ON DELETE
 * SET NULL` on the composite `(tenant, source_invoice_id)`, so without this
 * the block would be silently detached (or the delete would abort trying to
 * null the NOT NULL tenant column) and left `pending` forever. Mirrors the
 * manual `voidHourBlock` shape (status/voided_at/voided_by/void_reason +
 * audit); the audit metadata retains the deleted invoice's id as provenance.
 *
 * Lock discipline (29.8.18 mitigation round 4): runs inside the
 * hardDeleteInvoice transaction (deletion + void stay atomic) and takes the
 * linked rows SELECT ... FOR UPDATE in canonical block_id order — the same
 * order every other hour_blocks check-then-act site locks in — so a
 * concurrent finalize-activation holding the row lock parks this read until
 * it commits, and the read then re-evaluates the block's committed state.
 * Every status write below additionally re-checks the expected status in its
 * WHERE clause; a block that left `pending` under the deletion is skipped,
 * never overwritten from the locked snapshot.
 */
async function voidPendingHourBlocksForDeletedInvoice(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  userId: string,
  now: string,
): Promise<void> {
  // Lock order (plan Risk 6): Prepaid Block config + issuance rows first, then
  // the invoice's blocks together with their lines' other blocks in one
  // canonical block_id-ordered statement (the later re-draw locks the same set).
  const { contractLineIds } = await lockPrepaidBlockOwnersForInvoice(trx, tenant, invoiceId);
  const linkedBlocks = await lockInvoiceBlocksWithLineSiblings(trx, tenant, invoiceId, contractLineIds);

  // Non-pending, non-voided linked blocks are an impossible state for a draft
  // invoice deletion — refuse rather than silently voiding an active/expired
  // block. Already-voided blocks are left alone. Under the lock this check is
  // also the deletion-vs-finalization race outcome: if a concurrent
  // finalization won the row lock and activated the block, the whole deletion
  // transaction rolls back (invoice included) — the finalized invoice, not
  // the deletion, owns the block now, so it must not be voided, re-voided,
  // or detached from stale snapshot state.
  for (const block of linkedBlocks) {
    if (block.status !== 'pending' && block.status !== 'voided') {
      throw expectedInvoiceActionError(
        `Cannot delete invoice ${invoiceId}: linked hour block ${block.block_id} is ${block.status}, not pending. Void or expire it first.`,
      );
    }
  }

  const linesToRedraw = new Set<string>();
  for (const block of linkedBlocks) {
    if (block.status === 'pending') {
      // Releases any gap-draw allocations (contract blocks: `allocation_release`
      // audit), voids the block (status-guarded: a block that left `pending`
      // under the deletion is skipped, never overwritten, and no void audit row
      // is fabricated), and restores the issuance: date-driven kinds become
      // `scheduled` again, usage-driven/manual ones are `cancelled`.
      const result = await releaseAndVoidLinkedBlock(trx, tenant, {
        blockId: block.block_id,
        status: 'pending',
        contractLineId: block.contract_line_id,
        issuanceId: block.issuance_id,
        invoiceId,
        userId,
        now,
        reason: 'Draft purchase invoice deleted',
        detachInvoice: true,
      });
      if (result.voided && result.contractLineId) linesToRedraw.add(result.contractLineId);
    } else {
      await tenantScopedTable(trx, tenant, 'hour_blocks')
        // Same guard for the detach of an already-voided block: a row that
        // left `voided` under the deletion keeps its current linkage — the
        // deletion no longer owns it.
        .where({ tenant, block_id: block.block_id, status: 'voided' })
        .update({ source_invoice_id: null, updated_at: now });
    }
  }

  // Released minutes fall to overage (or another block of the line).
  await redrawContractLines(trx, tenant, linesToRedraw);
}

type ProjectDepositCreditEvent = {
  creditNoteId: string;
  clientId: string;
  createdAt: string;
  createdByUserId: string | null;
  amount: number;
  currency: string;
  projectId: string;
};

async function issueProjectDepositCreditsForInvoice(
  knex: Knex,
  tenant: string,
  invoice: any,
  userId: string | null,
): Promise<ProjectDepositCreditEvent[]> {
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const projectDeposit = await tenantScopedTable(
      trx,
      tenant,
      'project_billing_schedule_entries',
    )
      .where({
        invoice_id: invoice.invoice_id,
        entry_type: 'deposit',
        status: 'invoiced',
      })
      .first('schedule_entry_id');
    if (!projectDeposit) {
      return [];
    }

    const db = tenantDb(trx, tenant);
    const depositsQuery = db.table('project_billing_schedule_entries as entry');
    db.tenantJoin(depositsQuery, 'project_billing_configs as config', 'entry.config_id', 'config.config_id');
    db.tenantJoin(depositsQuery, 'invoice_charges as charge', 'entry.invoice_charge_id', 'charge.item_id');
    const deposits = await depositsQuery
      .where({
        'entry.invoice_id': invoice.invoice_id,
        'entry.entry_type': 'deposit',
        'entry.status': 'invoiced',
        'config.deposit_treatment': 'credit',
      })
      .select('config.project_id')
      .sum({ amount: 'charge.net_amount' })
      .groupBy('config.project_id');

    if (deposits.length === 0) {
      return [];
    }

    const client = await tenantScopedTable(trx, tenant, 'clients')
      .where({ client_id: invoice.client_id })
      .forUpdate()
      .first('client_id');
    if (!client) {
      throw new Error(`Client ${invoice.client_id} not found`);
    }

    const now = new Date().toISOString();
    const expirationDate = (await resolveCreditExpirationDate(trx, tenant, invoice.client_id)) ?? null;

    const lastTransaction = await tenantScopedTable(trx, tenant, 'transactions')
      .where({ client_id: invoice.client_id })
      .orderBy('created_at', 'desc')
      .first();
    let balance = Number(lastTransaction?.balance_after ?? 0);
    const events: ProjectDepositCreditEvent[] = [];
    for (const deposit of deposits) {
      const projectId = String(deposit.project_id);
      const amount = Number(deposit.amount ?? 0);
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        continue;
      }

      const existing = await tenantScopedTable(trx, tenant, 'transactions')
        .where({
          invoice_id: invoice.invoice_id,
          type: 'credit_issuance',
        })
        .whereRaw("metadata->>'project_billing_credit_kind' = ?", ['project_deposit'])
        .whereRaw("metadata->>'project_id' = ?", [projectId])
        .first('transaction_id');
      if (existing) {
        continue;
      }

      balance += amount;
      const transactionId = uuidv4();
      await tenantScopedTable(trx, tenant, 'transactions').insert({
        transaction_id: transactionId,
        client_id: invoice.client_id,
        // Credit that came out of an invoice belongs to the entity that
        // invoice billed — anything else and the credit cannot pay the next
        // invoice from the same entity (F108).
        billing_profile_id: invoice.billing_profile_id ?? null,
        invoice_id: invoice.invoice_id,
        amount,
        type: 'credit_issuance',
        status: 'completed',
        description: `Project deposit credit from invoice ${invoice.invoice_number}`,
        created_at: now,
        balance_after: balance,
        tenant,
        expiration_date: expirationDate,
        currency_code: invoice.currency_code ?? 'USD',
        metadata: {
          project_billing_credit_kind: 'project_deposit',
          project_id: projectId,
        },
      });

      const creditNoteId = uuidv4();
      await tenantScopedTable(trx, tenant, 'credit_tracking').insert({
        credit_id: creditNoteId,
        tenant,
        client_id: invoice.client_id,
        billing_profile_id: invoice.billing_profile_id ?? null,
        transaction_id: transactionId,
        amount,
        remaining_amount: amount,
        created_at: now,
        expiration_date: expirationDate,
        is_expired: false,
        updated_at: now,
        currency_code: invoice.currency_code ?? 'USD',
      });

      events.push({
        creditNoteId,
        clientId: invoice.client_id,
        createdAt: now,
        createdByUserId: userId,
        amount,
        currency: String(invoice.currency_code ?? 'USD'),
        projectId,
      });
    }

    return events;
  });
}

async function rollbackProjectDepositCreditsForInvoice(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  clientId: string,
): Promise<void> {
  const transactions = await tenantScopedTable(trx, tenant, 'transactions')
    .where({ invoice_id: invoiceId, type: 'credit_issuance' })
    .whereRaw("metadata->>'project_billing_credit_kind' = ?", ['project_deposit'])
    .select('transaction_id');

  for (const transaction of transactions) {
    const credit = await tenantScopedTable(trx, tenant, 'credit_tracking')
      .where({ transaction_id: transaction.transaction_id })
      .first();
    if (credit && Number(credit.remaining_amount) !== Number(credit.amount)) {
      throw expectedInvoiceActionError(
        `Cannot reopen invoice ${invoiceId}: its project deposit credit has already been used.`,
      );
    }
    if (credit) {
      await tenantScopedTable(trx, tenant, 'credit_tracking')
        .where({ credit_id: credit.credit_id })
        .delete();
    }
    await tenantScopedTable(trx, tenant, 'transactions')
      .where({ transaction_id: transaction.transaction_id })
      .delete();
  }
}

async function hasCanonicalRecurringDetailPeriodsForInvoice(
  trx: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<boolean> {
  const db = tenantDb(trx, tenant);
  const detailQuery = db.table('invoice_charge_details as iid');
  db.tenantJoin(detailQuery, 'invoice_charges as ic', 'iid.item_id', 'ic.item_id');
  const detailRow = await detailQuery
    .where('ic.invoice_id', invoiceId)
    .whereNotNull('iid.service_period_start')
    .whereNotNull('iid.service_period_end')
    .first('iid.item_detail_id');

  return Boolean(detailRow);
}

async function hasLinkedRecurringServicePeriodsForInvoice(
  trx: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<boolean> {
  const linkedRow = await tenantScopedTable(trx, tenant, 'recurring_service_periods')
    .where({
      tenant,
      invoice_id: invoiceId,
    })
    .first('record_id');

  return Boolean(linkedRow);
}

async function releaseRecurringServicePeriodInvoiceLinkageForInvoice(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  releasedAt: string,
) {
  return tenantScopedTable(trx, tenant, 'recurring_service_periods')
    .where({
      tenant,
      invoice_id: invoiceId,
    })
    .update({
      lifecycle_state: 'locked',
      invoice_id: null,
      invoice_charge_id: null,
      invoice_charge_detail_id: null,
      invoice_linked_at: null,
      updated_at: releasedAt,
    });
}

export interface DraftInvoicePropertiesUpdateInput {
  paymentTermId?: string | null;
  restoreDueDate?: boolean;
  invoiceNumber: string;
  invoiceDate: string;
  /**
   * Optional due date override.
   * - `undefined` with no profile change preserves the existing `due_date`.
   * - `undefined` with a profile change re-resolves `due_date` from the new profile's terms.
   * - `null` (or `''`) explicitly clears `due_date` to `null`.
   * - ISO date string explicitly sets `due_date`.
   */
  dueDate?: string | null;
  /**
   * Optional payment method override.
   * - `undefined` with no profile change preserves the existing `payment_method`.
   * - `undefined` with a profile change re-resolves `payment_method` from the new profile's terms.
   * - Explicit value (`PreferredPaymentMethod | null`) overrides the resolved method.
   */
  paymentMethod?: PreferredPaymentMethod | null;
  /**
   * Re-point the draft at another of its client's billing profiles. Omitted
   * (undefined) leaves the attribution alone; null unassigns it back to the
   * client default. A finalized invoice is never re-pointed — the draft is the
   * only place the pick can still be corrected.
   */
  billingProfileId?: string | null;
}

export interface DraftInvoicePropertiesUpdateResult {
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string | null;
  paymentMethod?: PreferredPaymentMethod | null;
  billingProfileId: string | null;
  billingProfileName: string | null;
}

type InvoiceActionError = ActionMessageError | ActionPermissionError;
type InvoiceActionSuccess = { success: true };

export type DraftInvoicePropertiesUpdateActionResult =
  | DraftInvoicePropertiesUpdateResult
  | InvoiceActionError;

export type InvoiceMutationActionResult = InvoiceActionSuccess | InvoiceActionError;

/**
 * Steps that run after the finalize transaction has committed. They are
 * best-effort; a failure is reported as a warning and never un-finalizes.
 */
export type FinalizeWarningStep =
  | 'credit_auto_apply'
  | 'project_deposit_credits'
  | 'workflow_events'
  | 'accounting_export'
  | 'replenishment_status'
  | 'autopay';

export interface FinalizeWarning {
  step: FinalizeWarningStep;
  message: string;
}

/**
 * `success: true` means the finalize COMMITTED, even when `warnings` is present.
 * A clean finalize returns exactly `{ success: true }`; `warnings` appears only
 * when at least one post-commit step failed.
 */
export type FinalizeInvoiceActionResult =
  | { success: true; warnings?: FinalizeWarning[] }
  | InvoiceActionError;
export type InvoiceManualItemsUpdateActionResult = InvoiceViewModel | InvoiceActionError | ManualInvoiceFailure;

function expectedInvoiceActionError(message: string, i18nKey?: string, messageParams?: Record<string, string | number>): ExpectedInvoiceActionError {
  return new ExpectedInvoiceActionError(message, i18nKey, messageParams);
}

function toInvoiceActionError(error: unknown): InvoiceActionError | null {
  if (error instanceof ExpectedInvoiceActionError) {
    return actionError(error.message, error.i18nKey, error.messageParams);
  }
  if (error instanceof MarketplaceFinalizationVersionConflictError) {
    return actionError(error.message);
  }
  if (isTaxConfigurationError(error)) {
    const key = taxConfigurationMessageKey(error);
    return actionError(error.message, key, key ? error.params : undefined);
  }

  return null;
}

function manualInvoiceUpdateFailure(
  code: Exclude<ManualInvoiceErrorCode, 'UNEXPECTED'>,
  message: string,
  context: Record<string, string>,
  params: Record<string, string> = {},
): ManualInvoiceFailure {
  logger.warn(`[updateInvoiceManualItems] ${code}`, {
    ...context,
    ...params,
  });

  return {
    success: false,
    code,
    params,
    message,
    error: message,
  };
}

function unexpectedManualInvoiceUpdateFailure(
  error: unknown,
  context: Record<string, string>,
): ManualInvoiceFailure {
  const ref = crypto.randomUUID().slice(0, 8);
  const message = 'Unexpected error updating invoice';
  logger.error('[updateInvoiceManualItems] UNEXPECTED', {
    ...context,
    ref,
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });

  return {
    success: false,
    code: 'UNEXPECTED',
    params: { ref },
    message,
    error: message,
    ref,
  };
}

function isManualInvoiceNumberConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const databaseError = error as { code?: string; constraint?: string };
  return databaseError.code === '23505' &&
    databaseError.constraint === 'unique_invoice_number_per_tenant';
}

async function assertInvoiceEditableUnderLock(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<Record<string, any>> {
  const { invoice, capability } = await inspectInvoiceEditable(conn, tenant, invoiceId, {
    forUpdate: true,
  });

  if (invoice && invoice.status !== 'draft') {
    const algapayGuard = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx: conn as Knex.Transaction,
      tenant,
      invoiceId,
      mutationKind: 'manual_item_edit',
    });
    if (isAlgaPayDelegationGuardBlocked(algapayGuard)) {
      throw expectedInvoiceActionError(algapayGuard.message);
    }
  }

  if (!invoice || !capability.editable) {
    throw expectedInvoiceActionError(capability.reason ?? 'Invoice cannot be modified');
  }

  return invoice;
}

/**
 * Server-checked identity for a manual adjustment save. The client sends the
 * `expectedRevision` it loaded and (optionally) a per-save `operationId`.
 * A stale revision is rejected; a replayed operation is a no-op, so a double
 * click or retry cannot append the same lines twice.
 */
export interface ManualAdjustmentSubmission {
  operationId?: string;
  expectedRevision?: number;
}

const STALE_ADJUSTMENT_REVISION = 'STALE_ADJUSTMENT_REVISION';

async function adjustmentOperationAlreadyApplied(
  conn: Knex | Knex.Transaction,
  tenant: string,
  operationId: string | undefined,
): Promise<boolean> {
  if (!operationId) return false;
  const row = await tenantScopedTable(conn, tenant, 'invoice_adjustment_operations')
    .where({ tenant, operation_id: operationId })
    .first('operation_id');
  return Boolean(row);
}

function assertAdjustmentRevisionCurrent(
  invoice: Record<string, any>,
  expectedRevision: number | undefined,
): void {
  if (expectedRevision === undefined || expectedRevision === null) return;
  const current = Number(invoice.draft_adjustment_revision ?? 0);
  if (Number(expectedRevision) !== current) {
    throw new ManualInvoiceError(
      STALE_ADJUSTMENT_REVISION,
      'This invoice changed since it was loaded. Reload it before saving your adjustments.',
      { expectedRevision: String(expectedRevision), currentRevision: String(current) },
    );
  }
}

async function recordAdjustmentSave(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  operationId: string | undefined,
): Promise<void> {
  await tenantScopedTable(conn, tenant, 'invoices')
    .where({ invoice_id: invoiceId, tenant })
    .increment('draft_adjustment_revision', 1);

  if (!operationId) return;
  const row = await tenantScopedTable(conn, tenant, 'invoices')
    .where({ invoice_id: invoiceId, tenant })
    .first('draft_adjustment_revision');
  await tenantScopedTable(conn, tenant, 'invoice_adjustment_operations').insert({
    tenant,
    operation_id: operationId,
    invoice_id: invoiceId,
    resulting_revision: Number(row?.draft_adjustment_revision ?? 0),
  });
}

/**
 * Read-only capability probe for the draft adjustment editor. Returns the same
 * decision the writers enforce, without taking a row lock.
 */
export const getInvoiceAdjustmentCapability = withSerializableAuth(withAuth(async (
  user,
  { tenant },
  invoiceId: string,
): Promise<InvoiceAdjustmentCapability | ActionPermissionError> => {
  if (!await hasPermission(user, 'invoice', 'update')) {
    return permissionError('Permission denied: invoice update required', 'msp/invoicing:errors.permissions.invoiceUpdate');
  }

  const { knex } = await createTenantKnex();
  const { capability } = await inspectInvoiceEditable(knex, tenant, invoiceId);
  return capability;
}));

export const updateDraftInvoiceProperties = withAuth(async (
  user,
  { tenant },
  invoiceId: string,
  input: DraftInvoicePropertiesUpdateInput
): Promise<DraftInvoicePropertiesUpdateActionResult> => {
  if (!await hasPermission(user, 'invoice', 'update')) {
    return permissionError('Permission denied: invoice update required', 'msp/invoicing:errors.permissions.invoiceUpdate');
  }
  const trimmedInvoiceNumber = input.invoiceNumber?.trim();

  if (!trimmedInvoiceNumber) {
    return actionError('Invoice number is required', 'msp/invoicing:errors.invoice.numberRequired');
  }

  if (!input.invoiceDate) {
    return actionError('Invoice date is required', 'msp/invoicing:errors.invoice.dateRequired');
  }

  const explicitDueDateProvided = input.dueDate !== undefined;
  const explicitPaymentMethodProvided = input.paymentMethod !== undefined;

  let normalizedInvoiceDate: string;
  let normalizedDueDate: string | null | undefined = explicitDueDateProvided ? null : undefined;

  try {
    normalizedInvoiceDate = toISODate(Temporal.PlainDate.from(input.invoiceDate));
  } catch {
    return actionError('Invoice date is invalid', 'msp/invoicing:errors.invoice.dateInvalid');
  }

  if (input.dueDate) {
    try {
      normalizedDueDate = toISODate(Temporal.PlainDate.from(input.dueDate));
    } catch {
      return actionError('Due date is invalid', 'msp/invoicing:errors.invoice.dueDateInvalid');
    }
  }

  const currentDate = Temporal.Now.plainDateISO().toString();
  const { knex } = await createTenantKnex();
  let expectedError: InvoiceActionError | null = null;
  const repointsProfile = input.billingProfileId !== undefined;
  const nextBillingProfileId = input.billingProfileId?.trim() || null;
  let resolvedBillingProfileId: string | null = null;
  let resolvedBillingProfileName: string | null = null;
  let resolvedDueDate: string | null = null;
  let resolvedPaymentMethod: PreferredPaymentMethod | null = null;

  await withTransaction(knex, async (trx: Knex.Transaction) => {
    const invoice = await tenantScopedTable(trx, tenant, 'invoices')
      .where({
        invoice_id: invoiceId,
        tenant,
      })
      .forUpdate()
      .first();

    if (!invoice) {
      expectedError = actionError('Invoice not found', 'msp/invoicing:errors.invoice.notFound');
      return;
    }

    if (invoice.client_id) {
      const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
      if (!await clientScope.permits('client', invoice.client_id)) {
        expectedError = permissionError(
          'Permission denied: you do not have access to this client’s billing.',
          'msp/billing:errors.permissions.clientBillingAccess',
        );
        return;
      }
    }

    try {
      await assertInvoiceNotExported(trx, tenant, invoiceId, 'edit');
    } catch (error) {
      expectedError = toInvoiceActionError(error) ?? actionError(getErrorMessage(error));
      return;
    }

    if (invoice.finalized_at || invoice.status !== 'draft') {
      expectedError = actionError('Only draft invoices can be edited', 'msp/invoicing:errors.invoice.onlyDraftEditable');
      return;
    }

    resolvedBillingProfileId = invoice.billing_profile_id ?? null;
    const existingDueDate = invoice.due_date
      ? (invoice.due_date instanceof Date
        ? invoice.due_date.toISOString().slice(0, 10)
        : String(invoice.due_date).slice(0, 10))
      : null;
    resolvedDueDate = explicitDueDateProvided ? (normalizedDueDate ?? null) : existingDueDate;
    resolvedPaymentMethod = explicitPaymentMethodProvided
      ? (input.paymentMethod ?? null)
      : (invoice.payment_method ?? null);

    const movesProfile = repointsProfile && nextBillingProfileId !== resolvedBillingProfileId;

    // Correcting the profile a draft bills. The pick is validated against the
    // invoice's own client so a profile that moved in with a merged client can
    // never be billed under the wrong customer.
    if (movesProfile && nextBillingProfileId) {
      const profile = await tenantScopedTable(trx, tenant, 'client_billing_profiles')
        .where({ billing_profile_id: nextBillingProfileId })
        .first('client_id', 'is_active', 'name');

      if (!profile || profile.client_id !== invoice.client_id || profile.is_active === false) {
        expectedError = actionError(
          'The selected billing profile is not available for this client',
          'msp/invoicing:errors.invoice.billingProfileUnavailable',
        );
        return;
      }

      resolvedBillingProfileName = profile.name ?? null;
    }

    const duplicateInvoice = await tenantScopedTable(trx, tenant, 'invoices')
      .where({
        tenant,
        invoice_number: trimmedInvoiceNumber,
      })
      .whereNot({ invoice_id: invoiceId })
      .first('invoice_id');

    if (duplicateInvoice) {
      expectedError = actionError('Invoice number already exists. Choose a different number.', 'msp/invoicing:errors.invoice.numberExists');
      return;
    }

    const baseUpdate: Record<string, unknown> = {
      invoice_number: trimmedInvoiceNumber,
      invoice_date: normalizedInvoiceDate,
      updated_at: currentDate,
    };
    if (explicitDueDateProvided && !invoice.payment_term_rule) {
      baseUpdate.due_date = normalizedDueDate ?? null;
      baseUpdate.due_date_overridden = true;
    }
    if (explicitPaymentMethodProvided) {
      baseUpdate.payment_method = input.paymentMethod ?? null;
    }

    try {
      await tenantScopedTable(trx, tenant, 'invoices')
        .where({
          invoice_id: invoiceId,
          tenant,
        })
        .update(baseUpdate);
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === '23505' &&
        'constraint' in error &&
        error.constraint === 'unique_invoice_number_per_tenant'
      ) {
        expectedError = actionError('Invoice number already exists. Choose a different number.', 'msp/invoicing:errors.invoice.numberExists');
        return;
      }

      throw error;
    }

    // Written only once every guard above has passed: an expected error returns
    // from this callback, which commits rather than rolls back, so a rejected
    // edit must not have moved anything.
    if (movesProfile || input.paymentTermId !== undefined ||
        input.restoreDueDate || invoice.payment_term_rule) {
      const previousBillingProfileId = resolvedBillingProfileId;
      const profileChange = await applyDraftBillingProfileChange(trx, {
        tenant,
        invoiceId,
        clientId: invoice.client_id,
        invoiceDate: normalizedInvoiceDate,
        previousBillingProfileId,
        requestedBillingProfileId: movesProfile ? nextBillingProfileId : undefined,
        termChanges: {
          existing: invoice,
          dateChanged: normalizedInvoiceDate !== (invoice.invoice_date instanceof Date
            ? invoice.invoice_date.toISOString() : String(invoice.invoice_date)).slice(0, 10),
          selection: input.paymentTermId,
          dueDate: explicitDueDateProvided ? normalizedDueDate ?? null : undefined,
          restore: input.restoreDueDate,
        },
        explicitDueDateProvided,
        explicitPaymentMethodProvided,
      });

      const profileUpdate: Record<string, unknown> = { ...profileChange.termPatch };
      if (movesProfile) profileUpdate.billing_profile_id = profileChange.billingProfileId;
      if (profileChange.termPatch?.due_date !== undefined) {
        resolvedDueDate = profileChange.termPatch.due_date;
      }
      if (profileChange.paymentMethod !== undefined) {
        profileUpdate.payment_method = profileChange.paymentMethod;
        resolvedPaymentMethod = profileChange.paymentMethod;
      }

      if (Object.keys(profileUpdate).length) {
        await tenantScopedTable(trx, tenant, 'invoices')
          .where({ invoice_id: invoiceId, tenant })
          .update(profileUpdate);
      }

      resolvedBillingProfileId = profileChange.billingProfileId;
      if (!nextBillingProfileId) {
        resolvedBillingProfileName = null;
      }
    }

    // The date and the billing profile are inputs to a tax provider's answer.
    if (invoice.tax_provider && (movesProfile || normalizedInvoiceDate !== (invoice.invoice_date instanceof Date
      ? invoice.invoice_date.toISOString() : String(invoice.invoice_date)).slice(0, 10))) {
      await remarkProviderInvoiceTax(trx, tenant, invoiceId);
    }

    if (resolvedBillingProfileId && !resolvedBillingProfileName) {
      const currentProfile = await tenantScopedTable(trx, tenant, 'client_billing_profiles')
        .where({ billing_profile_id: resolvedBillingProfileId })
        .first('name');
      resolvedBillingProfileName = currentProfile?.name ?? null;
    }
  }).catch((error: unknown) => {
    if (!(error instanceof InvalidPaymentTermError)) throw error;
    expectedError = actionError(error.message, 'msp/invoicing:manualInvoices.errors.INVALID_PAYMENT_TERM');
  });

  if (expectedError) {
    return expectedError;
  }

  return {
    invoiceId,
    invoiceNumber: trimmedInvoiceNumber,
    invoiceDate: normalizedInvoiceDate,
    dueDate: resolvedDueDate,
    paymentMethod: resolvedPaymentMethod,
    billingProfileId: resolvedBillingProfileId,
    billingProfileName: resolvedBillingProfileName,
  };
});

export const finalizeInvoice = withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<FinalizeInvoiceActionResult> => {
  if (!await hasPermission(user, 'invoice', INVOICE_ACTION_CAPABILITY.finalizeInvoice)) {
    return permissionError('Permission denied: invoice finalize required', 'msp/invoicing:errors.permissions.invoiceFinalize');
  }
  const { knex } = await createTenantKnex();
  let warnings: FinalizeWarning[] = [];

  try {
    ({ warnings } = await finalizeInvoiceWithKnex(invoiceId, knex, tenant, user.user_id));
  } catch (error) {
    const expectedError = toInvoiceActionError(error);
    if (expectedError) {
      return expectedError;
    }

    throw error;
  }

  // The finalize has committed. Post-commit failures are reported as warnings;
  // the caller must treat this as a success and reload.
  return warnings.length > 0 ? { success: true, warnings } : { success: true };
});

export async function finalizeInvoiceWithKnex(
  invoiceId: string,
  knex: Knex,
  tenant: string,
  userId: string | null,
  options: {
    skipAutoApply?: boolean;
    /** System callers may suppress the issued-state write until delivery is queued. */
    deferPrepaidActivation?: boolean;
    markReplenishmentIssued?: boolean;
    /**
     * Use the session-free tax-source validation. For callers that have already
     * authorized the actor themselves (REST API-key requests carry no session).
     */
    internalValidation?: boolean;
    /** Caller-supplied finalized_at (REST `finalized_at`); defaults to today. */
    finalizedAt?: string;
    /** Extra detail merged into the finalize audit row (e.g. recurring provenance). */
    auditDetails?: Record<string, unknown>;
    /**
     * Optional caller-supplied marketplace version expectations captured during
     * preview / draft preparation (plan pl-1c2265e9, slice S11, feature F025).
     * Ignored on CE builds and unbound invoices.
     */
    marketplaceVersionExpectation?: MarketplaceFinalizationVersionExpectationBridge;
    /** Optional original invoice id linked when finalizing a negative credit note. */
    originalInvoiceId?: string | null;
  } = {},
): Promise<{ warnings: FinalizeWarning[] }> {
  const warnings: FinalizeWarning[] = [];
  let invoice: any;
  let refundCreditFinalizedAt: string | undefined;
  let projectDepositCreditEvents: ProjectDepositCreditEvent[] = [];
  let createdCreditNote: {
    creditNoteId: string;
    clientId: string;
    createdAt: string;
    createdByUserId: string | null;
    amount: number;
    currency: string;
    sourceDocumentKind: 'prepayment_invoice' | 'negative_invoice';
    sourceInvoiceId: string;
    sourceInvoiceNumber: string | null;
    sourceInvoiceStatus: string | null;
    sourceInvoiceDateBasis: 'financial_document_date' | 'canonical_recurring_service_period';
    sourceServicePeriodStart: string | null;
    sourceServicePeriodEnd: string | null;
  } | null = null;
  let derivedStatus = 'sent';
  let deferPrepaidActivation = options.deferPrepaidActivation === true;
  let prepaidBlockActivatesAtFinalize = false;
  let invoiceNumberSource: InvoiceNumberSource = 'alga';

  // Validate tax source before finalization
  const taxValidation = userId === null || options.internalValidation === true
    ? await validateInvoiceFinalizationInternal(knex, tenant, invoiceId)
    : await validateInvoiceFinalization(invoiceId);
  if (isActionMessageError(taxValidation) || isActionPermissionError(taxValidation)) {
    throw expectedInvoiceActionError(getErrorMessage(taxValidation));
  }
  if (!taxValidation.canFinalize) {
    throw expectedInvoiceActionError(taxValidation.error || 'Invoice cannot be finalized');
  }

  // When this invoice will auto-export to QBO, block finalize on deterministic
  // export failures (line without a service, unmapped service) so the fix
  // happens here rather than in the sync exception inbox.
  try {
    await assertInvoiceExportReady(knex, tenant, invoiceId);
  } catch (error) {
    if (error instanceof InvoiceExportReadinessError) {
      throw expectedInvoiceActionError(error.message);
    }
    throw error;
  }

  // Evaluate the AlgaPay release flag before opening the finalization transaction so
  // flag-off (the default) and unconnected installs perform zero extra DB work inside trx.
  const algaPayFinalizationEnabled =
    isAlgaPayConfigured() &&
    (await featureFlags.isEnabled(ALGAPAY_FEATURE_FLAG, {
      tenantId: tenant,
      ...(userId ? { userId } : {}),
    }));

  // Everything that is part of the finalize itself commits atomically here:
  // the status change, hour-block activation, prepayment / negative-total
  // credit issuance, AlgaPay delegation/outbox intent (when enabled & eligible)
  // and the audit row. Anything that can fail without invalidating the finalize
  // runs after the commit (see runPostCommitStep).
  const heldPublication = await withTransaction(knex, async (trx: Knex.Transaction) => {
    let intent: { commandId: string; connectionId: string } | undefined;
    // Enforce consistent lock order across finalization, quantity application,
    // pricing publication, recalculation, and deletion: acquire tenant billing
    // lock before taking row locks on `invoices`.
    if (typeof trx.raw === 'function') {
      await lockTenantBilling(trx, tenant);
    }

    // Check if invoice exists and is not already finalized
    invoice = await tenantScopedTable(trx, tenant, 'invoices')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      .forUpdate()
      .first();

    if (!invoice) {
      throw expectedInvoiceActionError('Invoice not found');
    }

    // A void can commit after preflight while finalization waits on this row.
    if (invoice.status === 'cancelled') {
      throw expectedInvoiceActionError('Cancelled invoices cannot be finalized');
    }

    if (await findInvoiceExportInProgress(trx, tenant, invoiceId)) {
      throw expectedInvoiceActionError('An accounting export is being prepared for this invoice. Wait for it to finish before changing the invoice.');
    }

    // Replenishment invoices are payment-gated regardless of whether they are
    // finalized by the scan worker or by the ordinary manager finalize path.
    // Lock order is invoice -> alert, matching settlement/payment callers.
    const linkedReplenishment = await tenantScopedTable(trx, tenant, 'prepaid_balance_alerts')
      .where({ replenishment_invoice_id: invoiceId })
      .forUpdate()
      .first('alert_id', 'alert_type');
    // Prepaid Block follow-ons are the one exception: a contract block activates
    // at finalize (never payment). Only alert_type = 'prepaid_block' is exempt;
    // credit and bucket replenishment stay payment-gated.
    prepaidBlockActivatesAtFinalize = linkedReplenishment?.alert_type === 'prepaid_block';
    deferPrepaidActivation = deferPrepaidActivation
      || (Boolean(linkedReplenishment) && !prepaidBlockActivatesAtFinalize);

    if (invoice.finalized_at) {
      throw expectedInvoiceActionError('Invoice is already finalized');
    }

    // The draft may have changed since the preflight, so a provider invoice is
    // checked again under lock. Lock order matches the tax write-back: tenant
    // billing lock, invoice row, then document row.
    if (invoice.tax_provider) {
      await tenantScopedTable(trx, tenant, 'tax_provider_documents')
        .where({ invoice_id: invoiceId })
        .forUpdate()
        .first('invoice_id');
      const current = await validateInvoiceFinalizationInternal(trx as unknown as Knex, tenant, invoiceId);
      if (!current.canFinalize) {
        throw expectedInvoiceActionError(current.error || 'Invoice cannot be finalized');
      }
    }

    // A refund note that reached draft must not post credit again.
    const linkedRefusal = await findLinkedRefundNoteRefusal(trx, tenant, invoiceId);
    if (linkedRefusal) {
      throw expectedInvoiceActionError(linkedRefusal.message, linkedRefusal.messageKey);
    }

    // Finalization-time marketplace version recheck (bound items only).
    // Inert on CE builds (zero queries) and unbound invoices.
    const marketplaceGuard = await verifyInvoiceMarketplaceFinalizationBridge(
      trx,
      tenant,
      {
        invoiceId,
        invoice,
        expectedVersion: options.marketplaceVersionExpectation,
      },
    );
    if (marketplaceGuard.blocked) {
      throw new MarketplaceFinalizationVersionConflictError(invoiceId, marketplaceGuard);
    }

    // Financial-document identity is fixed at finalization: negative-total
    // invoices become credit notes (CM-numbered), prepayments are tagged so
    // downstream consumers (export validation, void guards) can rely on it.
    const handlingKind = classifyInvoiceCreditHandling(invoice);
    const identityUpdates: Record<string, unknown> = {};
    if (handlingKind === 'negative_total') {
      Object.assign(identityUpdates, await numberCreditNote(trx, tenant));
    } else if (handlingKind === 'prepayment') {
      identityUpdates.invoice_type = 'prepayment';
    }

    const previousStatus = invoice.status ?? null;
    const previousFinalizedAt = invoice.finalized_at ?? null;
    // Issuance and finalization share the tenant billing lock. Capture the
    // actual transition time independently of the invoice's business date.
    refundCreditFinalizedAt = new Date().toISOString();
    const finalizedAtValue = options.finalizedAt || toISODate(Temporal.Now.plainDateISO());

    // Numbering mode is recorded per invoice here, so later changes to the
    // "Let Xero assign invoice numbers" setting never affect this invoice.
    invoiceNumberSource = await resolveInitialInvoiceNumberSource(
      trx,
      tenant,
      { ...invoice, ...identityUpdates },
      handlingKind
    );

    // Payments survive unfinalize, so the post-finalize status is derived from
    // the net recorded payments rather than assumed 'sent'. 'sent' is passed as
    // the lifecycle state: the invoice is leaving draft. (alga-2026-0003329)
    const netPaymentsRow = await tenantScopedTable(trx, tenant, 'invoice_payments')
      .where({ invoice_id: invoiceId })
      .sum('amount as total')
      .first();
    const netPaymentsTotal = parseInt(String((netPaymentsRow as any)?.total ?? '0'), 10) || 0;
    const fullyCredited = algaPayFinalizationEnabled && handlingKind === 'standard' &&
      netPaymentsTotal === 0 && Number(invoice.total_amount) > 0 &&
      Number(invoice.credit_applied ?? 0) >= Number(invoice.total_amount);
    const settlementEligibility = fullyCredited
      ? await recordAlgaPayFinalizationIntentInTx({
          trx,
          tenant,
          invoice: { ...invoice, status: 'sent', finalized_at: finalizedAtValue },
          totalPaid: netPaymentsTotal,
          checkFullyCredited: true,
        })
      : null;
    derivedStatus = deriveInvoiceStatus({
      totalAmount: Number(invoice.total_amount),
      creditApplied: Number(invoice.credit_applied ?? 0),
      totalPaid: netPaymentsTotal,
      currentStatus: 'sent',
      settleFullyCredited: settlementEligibility?.delegated === false &&
        settlementEligibility.reason === 'fully_credited',
    });

    await tenantScopedTable(trx, tenant, 'invoices')
      .where({ invoice_id: invoiceId })
      .update({
        status: derivedStatus,
        finalized_at: finalizedAtValue,
        updated_at: toISODate(Temporal.Now.plainDateISO()),
        // Written when it differs from the stored value: a stale pending mark on a draft
        // that never reached Xero is reset to what the current setting decides.
        ...(invoiceNumberSource !== (invoice.invoice_number_source ?? 'alga') ? { invoice_number_source: invoiceNumberSource } : {}),
        ...identityUpdates
      });

    if (Object.keys(identityUpdates).length > 0) {
      invoice = { ...invoice, ...identityUpdates };
    }

    // Capture/refresh from verified finalization inputs and seal the marketplace
    // licence evidence snapshot as immutable inside this transaction.
    // Inert (zero queries/locks) on CE builds and unbound invoices.
    await finalizeInvoiceMarketplaceEvidenceSnapshotBridge(trx, tenant, {
      invoiceId,
      invoice: {
        ...invoice,
        status: derivedStatus,
        finalized_at: finalizedAtValue,
      },
      finalizedAt: finalizedAtValue,
      finalizedBy: userId,
      verifiedStamp: marketplaceGuard.actualStamp,
    });

    // Ad-hoc prepaid hour blocks linked to this invoice go active at finalize
    // — inside the SAME transaction as the invoice's own finalization: the
    // hook joins this trx (withTransaction reuses a passed trx), so a block
    // activation failure rolls the finalization back with it, and the block
    // row-locks serialize against concurrent void/expire on the same rows.
    // Mirrors unfinalize/draft-delete, whose hour-block hooks also run inside
    // the caller's trx (29.8.18 mitigation round 3: pre-fix this ran as a
    // separate transaction after the invoice was already finalized).
    if (!deferPrepaidActivation) {
      await activateHourBlocksForFinalizedInvoice(invoiceId, trx, tenant, userId);
    }

    // Prepayments and negative invoices use explicit financial-document
    // classification. Credit issuance belongs to the finalize (money), so it
    // commits or rolls back with the status change.
    const invoiceCreditHandlingKind = classifyInvoiceCreditHandling(invoice);

    if (invoiceCreditHandlingKind === 'prepayment' && !deferPrepaidActivation) {
      // Prepayment credit is issued here, at finalization — a draft prepayment
      // grants nothing. The invoice carries the chosen expiration date from
      // creation; absent one, the client/default billing settings decide.
      const now = new Date().toISOString();
      const creditAmount = invoice.subtotal;
      const currencyCode = String(invoice.currency_code ?? 'USD');
      const expirationDate = invoice.credit_expiration_date
        ? new Date(invoice.credit_expiration_date).toISOString()
        : await resolveCreditExpirationDate(trx, tenant, invoice.client_id);

      const lastTransaction = await tenantScopedTable(trx, tenant, 'transactions')
        .where({ client_id: invoice.client_id })
        .orderBy('created_at', 'desc')
        .first();

      const transactionId = uuidv4();
      await tenantScopedTable(trx, tenant, 'transactions').insert({
        transaction_id: transactionId,
        client_id: invoice.client_id,
        billing_profile_id: invoice.billing_profile_id ?? null,
        invoice_id: invoiceId,
        amount: creditAmount,
        type: 'credit_issuance',
        status: 'completed',
        description: invoice.prepayment_description || 'Credit issued from prepayment',
        created_at: now,
        balance_after: (lastTransaction?.balance_after || 0) + creditAmount,
        tenant,
        expiration_date: expirationDate,
        currency_code: currencyCode
      });

      const creditNoteId = uuidv4();
      await tenantScopedTable(trx, tenant, 'credit_tracking').insert({
        credit_id: creditNoteId,
        tenant,
        client_id: invoice.client_id,
        billing_profile_id: invoice.billing_profile_id ?? null,
        transaction_id: transactionId,
        amount: creditAmount,
        remaining_amount: creditAmount,
        created_at: now,
        expiration_date: expirationDate,
        is_expired: false,
        updated_at: now,
        currency_code: currencyCode
      });

      createdCreditNote = {
        creditNoteId,
        clientId: invoice.client_id,
        createdAt: now,
        createdByUserId: userId,
        amount: creditAmount,
        currency: currencyCode,
        sourceDocumentKind: 'prepayment_invoice',
        sourceInvoiceId: invoiceId,
        sourceInvoiceNumber: invoice.invoice_number ?? null,
        sourceInvoiceStatus: 'sent',
        sourceInvoiceDateBasis: 'financial_document_date',
        sourceServicePeriodStart: null,
        sourceServicePeriodEnd: null,
      };

      console.log(`Issued prepayment credit of ${invoice.subtotal} for client ${invoice.client_id} from invoice ${invoiceId}`);
    } else if (invoiceCreditHandlingKind === 'negative_total') {
      const { creditId: creditNoteId, amount: creditAmount, currency, createdAt: now } =
        await postNegativeInvoiceCredit(trx, tenant, invoice,
          () => resolveCreditExpirationDate(trx, tenant, invoice.client_id));

      createdCreditNote = {
        creditNoteId,
        clientId: invoice.client_id,
        createdAt: now,
        createdByUserId: userId,
        amount: creditAmount,
        currency,
        sourceDocumentKind: 'negative_invoice',
        sourceInvoiceId: invoiceId,
        sourceInvoiceNumber: invoice.invoice_number ?? null,
        sourceInvoiceStatus: invoice.status ?? null,
        sourceInvoiceDateBasis: 'financial_document_date',
        sourceServicePeriodStart: null,
        sourceServicePeriodEnd: null,
      };

      console.log(`Created credit of ${creditAmount} from negative invoice ${invoiceId} (${invoice.invoice_number})`);
    }

    // Atomically record one AlgaPay delegation intent + one outbox command for
    // eligible positive finalized invoices (zero remote calls inside trx; rolls
    // back with the invoice if anything later in this transaction fails).
    if (algaPayFinalizationEnabled && derivedStatus !== 'paid') {
      const publication = await recordAlgaPayFinalizationIntentInTx({
        trx,
        tenant,
        invoice: {
          ...invoice,
          status: derivedStatus,
          finalized_at: finalizedAtValue,
        },
        totalPaid: netPaymentsTotal,
        creditResolution: handlingKind === 'standard' && !options.skipAutoApply
          ? { actorUserId: userId, finalizedAt: refundCreditFinalizedAt }
          : undefined,
      });
      if (publication.delegated && publication.command.status === 'held_for_credit') {
        intent = {
          commandId: publication.command.command_id,
          connectionId: publication.command.connection_id,
        };
      }
    }

    // The provider hears of the finalize from the queue, never from here.
    // Credit notes (negative-total invoices) reach the provider as refunds;
    // standard and prepayment invoices are committed.
    if (isTaxProviderInvoice(invoice)) {
      if (handlingKind === 'negative_total') {
        await queueTaxProviderRefund(trx, tenant, invoiceId, {
          originalInvoiceId: options.originalInvoiceId,
        });
      } else {
        await queueTaxProviderCommit(trx, tenant, invoiceId);
      }
    }

    // Audit row in the same transaction: a failed audit rolls the finalize back.
    await writeInvoiceAudit(trx, tenant, 'invoice_finalized', {
      invoiceId,
      userId,
      invoiceNumber: invoice.invoice_number ?? null,
      before: { status: previousStatus, finalized_at: previousFinalizedAt },
      after: { status: derivedStatus, finalized_at: finalizedAtValue },
      extraDetails: options.auditDetails,
    });
    return intent;
  });

  const invoiceCreditHandlingKind = classifyInvoiceCreditHandling(invoice);

  // ---- Post-commit: the invoice is finalized from here on. -----------------
  // Every step is best-effort and safe to run twice; a failure becomes a
  // warning, never a thrown error, so callers cannot report a committed
  // finalize as failed.

  // Credit auto-apply is a policy-controlled *automatic* path only: with the
  // toggle off, the invoice finalizes with credit_applied 0 and manual
  // application (UI / REST) stays available. Runs as a system policy so a user
  // with only invoice:update is not refused credit:update after the commit.
  // Re-running applies only the headroom still unapplied.
  if (heldPublication) {
    const intent = { ...heldPublication, invoiceId };
    // If the caller still owns a transaction, the worker sees the hold once it commits.
    if (!knex.isTransaction) {
      await runPostCommitStep(warnings, 'credit_auto_apply', invoiceId, tenant, () =>
        resolveAlgaPayInvoiceCredit(knex, tenant, intent),
      );
    }
  } else if (
    invoice
    && invoiceCreditHandlingKind === 'standard'
    && invoice.client_id
    && !options.skipAutoApply
  ) {
    await runPostCommitStep(warnings, 'credit_auto_apply', invoiceId, tenant, async () => {
      const policy = await resolveCreditDrawdownPolicy(knex, tenant, invoice.client_id);
      if (policy.autoApplyEnabled === false) return;

      const updatedInvoice = await withTransaction(knex, async (trx: Knex.Transaction) => {
        return await tenantScopedTable(trx, tenant, 'invoices')
          .where({ invoice_id: invoiceId })
          .first();
      });
      if (!updatedInvoice) return;

      const availableCredit = await getInvoiceAvailableCredit(knex, tenant, invoice.client_id, updatedInvoice);
      if (availableCredit <= 0) return;

      // Headroom is net of recorded payments: a re-finalized paid invoice owes nothing.
      const netPaid = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const row = await tenantScopedTable(trx, tenant, 'invoice_payments')
          .where({ invoice_id: invoiceId })
          .sum('amount as total')
          .first();
        return parseInt(String((row as any)?.total ?? '0'), 10) || 0;
      });
      const unapplied = computeBalanceDue({
        totalAmount: Number(updatedInvoice.total_amount),
        creditApplied: Number(updatedInvoice.credit_applied ?? 0),
        totalPaid: netPaid,
      });
      const creditToApply = Math.min(availableCredit, unapplied);
      if (creditToApply > 0) {
        await applyCreditToInvoiceInternal(
          tenant,
          { user_id: userId } as any,
          invoice.client_id,
          invoiceId,
          creditToApply,
          { systemPolicy: true, refundCreditFinalizedAt },
        );
      }
    });
  }

  if (invoice) {
    await runPostCommitStep(warnings, 'project_deposit_credits', invoiceId, tenant, async () => {
      projectDepositCreditEvents = await issueProjectDepositCreditsForInvoice(
        knex,
        tenant,
        invoice,
        userId,
      );
    });
  }

  await runPostCommitStep(warnings, 'workflow_events', invoiceId, tenant, async () => {
    if (createdCreditNote) {
      if (createdCreditNote.sourceDocumentKind === 'negative_invoice') {
        // Negative-invoice credit notes inherit date meaning from the source
        // invoice when canonical recurring detail rows exist; otherwise they
        // fall back to the source document date as a financial artifact.
        const sourceInvoice = await Invoice.getById(knex as any, tenant, createdCreditNote.sourceInvoiceId);
        const servicePeriodStarts = (sourceInvoice?.invoice_charges ?? [])
          .map((charge) => charge.service_period_start)
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
          .sort();
        const servicePeriodEnds = (sourceInvoice?.invoice_charges ?? [])
          .map((charge) => charge.service_period_end)
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
          .sort();

        createdCreditNote = {
          ...createdCreditNote,
          sourceInvoiceNumber: sourceInvoice?.invoice_number ?? createdCreditNote.sourceInvoiceNumber,
          sourceInvoiceStatus: sourceInvoice?.status ?? createdCreditNote.sourceInvoiceStatus,
          sourceInvoiceDateBasis:
            servicePeriodStarts.length > 0 || servicePeriodEnds.length > 0
              ? 'canonical_recurring_service_period'
              : 'financial_document_date',
          sourceServicePeriodStart: servicePeriodStarts[0] ?? null,
          sourceServicePeriodEnd: servicePeriodEnds[servicePeriodEnds.length - 1] ?? null,
        };
      }

      await publishWorkflowEvent({
        eventType: 'CREDIT_NOTE_CREATED',
        payload: buildCreditNoteCreatedPayload({
          creditNoteId: createdCreditNote.creditNoteId,
          clientId: createdCreditNote.clientId,
          createdByUserId: createdCreditNote.createdByUserId ?? undefined,
          createdAt: createdCreditNote.createdAt,
          amount: createdCreditNote.amount,
          currency: createdCreditNote.currency,
          status: 'issued',
          sourceDocumentKind: createdCreditNote.sourceDocumentKind,
          sourceInvoiceId: createdCreditNote.sourceInvoiceId,
          sourceInvoiceNumber: createdCreditNote.sourceInvoiceNumber,
          sourceInvoiceStatus: createdCreditNote.sourceInvoiceStatus,
          sourceInvoiceDateBasis: createdCreditNote.sourceInvoiceDateBasis,
          sourceServicePeriodStart: createdCreditNote.sourceServicePeriodStart,
          sourceServicePeriodEnd: createdCreditNote.sourceServicePeriodEnd,
        }),
        ctx: {
          tenantId: tenant,
          occurredAt: createdCreditNote.createdAt,
          actor: createdCreditNote.createdByUserId
            ? { actorType: 'USER', actorUserId: createdCreditNote.createdByUserId }
            : { actorType: 'SYSTEM' },
        },
        idempotencyKey: `credit_note_created:${createdCreditNote.creditNoteId}`,
      });
    }

    for (const event of projectDepositCreditEvents) {
      await publishWorkflowEvent({
        eventType: 'CREDIT_NOTE_CREATED',
        payload: buildCreditNoteCreatedPayload({
          creditNoteId: event.creditNoteId,
          clientId: event.clientId,
          createdByUserId: event.createdByUserId ?? undefined,
          createdAt: event.createdAt,
          amount: event.amount,
          currency: event.currency,
          status: 'issued',
          sourceInvoiceId: invoice.invoice_id,
          sourceInvoiceNumber: invoice.invoice_number ?? null,
          sourceInvoiceStatus: invoice.status ?? null,
          sourceInvoiceDateBasis: 'financial_document_date',
          sourceServicePeriodStart: null,
          sourceServicePeriodEnd: null,
        }),
        ctx: {
          tenantId: tenant,
          occurredAt: event.createdAt,
          actor: event.createdByUserId
            ? { actorType: 'USER', actorUserId: event.createdByUserId }
            : { actorType: 'SYSTEM' },
        },
        idempotencyKey: `credit_note_created:${event.creditNoteId}`,
      });
    }
  });

  // Auto-export producer (accounting sync): never blocks finalize.
  await runPostCommitStep(warnings, 'accounting_export', invoiceId, tenant, async () => {
    await enqueueInvoiceAutoExport(knex, tenant, invoiceId);
  });

  if ((deferPrepaidActivation || prepaidBlockActivatesAtFinalize) && options.markReplenishmentIssued !== false) {
    await runPostCommitStep(warnings, 'replenishment_status', invoiceId, tenant, async () => {
      await tenantScopedTable(knex, tenant, 'prepaid_balance_alerts')
        .where({ replenishment_invoice_id: invoiceId, replenishment_status: 'pending' })
        .update({ replenishment_status: 'issued', updated_at: knex.fn.now() });
    });
  }

  // startInvoiceAutopay swallows its own errors; the wrapper only guards a
  // misbehaving bridge. Temporal availability must never fail finalize.
  // A pending-number invoice starts autopay once Xero's number is written back
  // (xeroAdapter settle step): receipts and payment records must not quote the
  // provisional number.
  if (invoiceNumberSource !== 'pending_external') {
    await runPostCommitStep(warnings, 'autopay', invoiceId, tenant, async () => {
      await startInvoiceAutopay(knex, tenant, invoiceId);
    });
  }

  return { warnings };
}

async function runPostCommitStep(
  warnings: FinalizeWarning[],
  step: FinalizeWarningStep,
  invoiceId: string,
  tenant: string,
  run: () => Promise<void>,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('[finalizeInvoice] Post-commit step failed; invoice remains finalized', {
      step,
      invoiceId,
      tenant,
      error: message,
    });
    warnings.push({ step, message });
  }
}

export const unfinalizeInvoice = withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<InvoiceMutationActionResult> => {
  if (!await hasPermission(user, 'invoice', INVOICE_ACTION_CAPABILITY.unfinalizeInvoice)) {
    return permissionError('Permission denied: invoice update required', 'msp/invoicing:errors.permissions.invoiceUpdate');
  }
  const { knex } = await createTenantKnex();

  // Guard: a document posted to an accounting system must stay posted. Reopening
  // it here would let a later re-finalize export into reconciled books.
  try {
    await assertInvoiceNotExported(knex, tenant, invoiceId, 'unfinalize');
  } catch (error) {
    return toInvoiceActionError(error) ?? actionError(getErrorMessage(error));
  }

  // Read-only preflight check for a finalized tax-provider invoice outside any
  // DB transaction or row lock so provider state is never mutated before in-tx
  // guards succeed. Non-provider invoices, missing/draft invoices, and
  // linked-record refusals never call a tax provider and keep their existing
  // errors unchanged.
  let verifiedTaxProviderReopen: VerifiedTaxProviderReopen | null = null;
  try {
    const preflightInvoice = await tenantScopedTable(knex, tenant, 'invoices')
      .where({ invoice_id: invoiceId })
      .first('status', 'finalized_at', 'tax_provider', 'tax_source');

    if (preflightInvoice && isTaxProviderInvoice(preflightInvoice)) {
      const preflightStatus = preflightInvoice.status ? String(preflightInvoice.status).toLowerCase() : null;
      const isPreflightFinalized =
        Boolean(preflightInvoice.finalized_at) || Boolean(preflightStatus && preflightStatus !== 'draft');

      if (isPreflightFinalized) {
        const preflightLinkedRefusal = await findLinkedReopenRefusal(knex, tenant, invoiceId);
        if (preflightLinkedRefusal) {
          return actionError(preflightLinkedRefusal.message, preflightLinkedRefusal.messageKey);
        }

        const reopenCheck = await checkTaxProviderReopenBeforeUnfinalize(
          knex,
          tenant,
          invoiceId,
          preflightInvoice.tax_provider,
        );
        if (!reopenCheck.ok) {
          return actionError(reopenCheck.error);
        }
        verifiedTaxProviderReopen = reopenCheck.verified;
      }
    }
  } catch (error) {
    const expected = toInvoiceActionError(error);
    if (expected) return expected;
    logger.error('[unfinalizeInvoice] Tax provider preflight failed', {
      invoiceId,
      tenant,
      error: error instanceof Error ? error.message : String(error),
    });
    return actionError(
      'Invoice could not be unfinalized because an unexpected data error occurred. Please refresh and try again.',
      'msp/invoicing:errors.invoice.unfinalizeFailed',
    );
  }

  let expectedError: InvoiceActionError | null = null;
  let queuedTaxProviderReopen: TaxProviderOperation | null = null;

  try {
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      // Check if invoice exists and is finalized. Lock the invoice row first
      // (invoice row, then credit rows — the shared lock order every credit
      // writer follows) so the credit reversal below cannot interleave with a
      // concurrent apply/void on the same invoice. This also matches
      // applyCreditToInvoiceInternal's invoice-then-credit lock order, so a
      // concurrent credit application queues here instead of deadlocking
      // against the rollback's credit-row locks.
      const invoice = await tenantScopedTable(trx, tenant, 'invoices')
      .where({ invoice_id: invoiceId })
      .forUpdate()
      .first();

    if (!invoice) {
      expectedError = actionError('Invoice not found', 'msp/invoicing:errors.invoice.notFound');
      return;
    }

    try {
      await assertInvoiceNotExported(trx, tenant, invoiceId, 'unfinalize');
    } catch (error) {
      expectedError = actionError(getErrorMessage(error));
      return;
    }

    const normalizedStatus = invoice.status ? invoice.status.toLowerCase() : null;
    const isFinalized = Boolean(invoice.finalized_at) || (normalizedStatus && normalizedStatus !== 'draft');

    if (!isFinalized) {
      expectedError = actionError('Invoice is not finalized', 'msp/invoicing:errors.invoice.notFinalized');
      return;
    }

    // Before the delegation guard, which can queue a withdrawal and commit.
    const linkedRefusal = await findLinkedReopenRefusal(trx, tenant, invoiceId);
    if (linkedRefusal) {
      expectedError = actionError(linkedRefusal.message, linkedRefusal.messageKey);
      return;
    }

    // Single canonical AlgaPay delegation guard: blocks on active attempt reservation or
    // paid/collection_pending remote state; for actively delegated invoices, queues pending
    // withdrawal and blocks unfinalize until revocation confirms (returning commits the
    // queued withdrawal while leaving the invoice finalized).
    const algapayGuard = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx,
      tenant,
      invoiceId,
      mutationKind: 'unfinalize',
      actorUserId: user.user_id,
    });
    if (isAlgaPayDelegationGuardBlocked(algapayGuard)) {
      expectedError = actionError(algapayGuard.message);
      return;
    }

    await rollbackProjectDepositCreditsForInvoice(
      trx,
      tenant,
      invoiceId,
      invoice.client_id,
    );

    // Hour blocks minted by this invoice follow it back to draft — unused
    // blocks return to pending; used blocks abort the whole unfinalization.
    await deactivateHourBlocksForUnfinalizedInvoice(trx, tenant, invoiceId, user.user_id);

    // Release spendable credit applications so a later finalization can
    // apply credit under the policy in effect at that time.
    await reverseCreditApplicationsForInvoice(trx, tenant, invoiceId, user.user_id, 'invoice_unfinalized');

    // When unfinalizing make sure the invoice returns to draft status even if some
    // environments only toggle the status flag without storing finalized_at.
    const updatedFields: Record<string, unknown> = {
      finalized_at: null,
      updated_at: toISODate(Temporal.Now.plainDateISO())
    };

    if (normalizedStatus && normalizedStatus !== 'draft') {
      updatedFields.status = 'draft';
    }

    // A draft isn't client-facing and re-finalizing decides the numbering mode
    // afresh. An `external` invoice stays `external`: Xero's number is permanent.
    if (invoice.invoice_number_source === 'pending_external') {
      updatedFields.invoice_number_source = 'alga';
    }

    await tenantScopedTable(trx, tenant, 'invoices')
      .where({
        invoice_id: invoiceId
      })
      .update(updatedFields);

    // Unlock any saved marketplace licence evidence snapshot back to 'draft'
    // inside this transaction so reopened drafts can be edited, recalculated,
    // re-finalized, or deleted cleanly (inert on CE builds and unbound invoices).
    await unfinalizeInvoiceMarketplaceEvidenceSnapshotBridge(trx, tenant, {
      invoiceId,
    });

    if (isTaxProviderInvoice(invoice)) {
      queuedTaxProviderReopen = await queueTaxProviderReopen(trx, tenant, invoiceId, {
        invoiceProvider: invoice.tax_provider,
        verified: verifiedTaxProviderReopen,
      });
    }

    // Audit row in the same transaction: a failed audit rolls the unfinalize back.
    await writeInvoiceAudit(trx, tenant, 'invoice_unfinalized', {
      invoiceId,
      userId: user.user_id,
      invoiceNumber: invoice.invoice_number ?? null,
      before: { status: invoice.status ?? null, finalized_at: invoice.finalized_at ?? null },
      after: {
        status: (updatedFields.status as string | undefined) ?? invoice.status ?? null,
        finalized_at: null,
      },
    });
    });
  } catch (error) {
    const expected = toInvoiceActionError(error);
    if (expected) return expected;
    logger.error('[unfinalizeInvoice] Unexpected failure', {
      invoiceId,
      tenant,
      error: error instanceof Error ? error.message : String(error),
    });
    return actionError('Invoice could not be unfinalized because an unexpected data error occurred. Please refresh and try again.', 'msp/invoicing:errors.invoice.unfinalizeFailed');
  }

  if (expectedError) {
    return expectedError;
  }

  if (queuedTaxProviderReopen) {
    await drainQueuedTaxProviderReopenAfterCommit(knex, tenant, queuedTaxProviderReopen);
  }

  return { success: true };
});

const updateInvoiceManualItemsWithAuth = withAuth(async (
  user,
  { tenant },
  invoiceId: string,
  changes: ManualItemsUpdate,
  submission?: ManualAdjustmentSubmission,
): Promise<InvoiceManualItemsUpdateActionResult> => {
  const context = {
    tenant,
    invoiceId,
    clientId: '',
    userId: user.user_id,
  };

  if (!await hasPermission(user, 'invoice', 'update')) {
    return manualInvoiceUpdateFailure(
      'PERMISSION_DENIED',
      'Permission denied: invoice update required',
      context,
    );
  }

  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return manualInvoiceUpdateFailure(
        'UNAUTHENTICATED',
        'Authentication required',
        context,
      );
    }
    context.userId = session.user.id;

    const { knex } = await createTenantKnex();
    const invoice = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return await tenantScopedTable(trx, tenant, 'invoices')
        .where({ invoice_id: invoiceId })
        .first();
    });

    if (!invoice) {
      return actionError('Invoice not found', 'msp/invoicing:errors.invoice.notFound');
    }
    context.clientId = invoice.client_id;

    if (['paid', 'cancelled'].includes(invoice.status)) {
      return actionError('Cannot modify a paid or cancelled invoice', 'msp/invoicing:errors.invoice.paidOrCancelled');
    }

    const client = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return await tenantScopedTable(trx, tenant, 'clients')
        .where({ client_id: invoice.client_id })
        .first();
    });

    if (!client) {
      return manualInvoiceUpdateFailure(
        'CLIENT_NOT_FOUND',
        'Client not found',
        context,
      );
    }

    await updateManualInvoiceItemsInternal(invoiceId, changes, session!, tenant, submission); // Renamed internal call
    return await Invoice.getFullInvoiceById(knex, tenant, invoiceId);
  } catch (error) {
    if (error instanceof ManualInvoiceError) {
      return manualInvoiceUpdateFailure(
        error.code,
        error.message,
        context,
        error.params,
      );
    }

    if (isManualInvoiceNumberConflict(error)) {
      return manualInvoiceUpdateFailure(
        'INVOICE_NUMBER_CONFLICT',
        'Invoice number must be unique',
        context,
      );
    }

    const expectedError = toInvoiceActionError(error);
    if (expectedError) {
      return expectedError;
    }

    return unexpectedManualInvoiceUpdateFailure(error, context);
  }
});

/**
 * Keep the authentication rejection on the serializable action-result path.
 * Next production sanitizes thrown server-action errors, so client code cannot
 * reliably identify AuthenticationError by its class or message.
 */
export async function updateInvoiceManualItems(
  invoiceId: string,
  changes: ManualItemsUpdate,
  submission?: ManualAdjustmentSubmission,
): Promise<InvoiceManualItemsUpdateActionResult> {
  try {
    return await updateInvoiceManualItemsWithAuth(invoiceId, changes, submission);
  } catch (error) {
    if (!(error instanceof AuthenticationError)) throw error;
    const message = 'Authentication required';
    return {
      success: false,
      code: 'UNAUTHENTICATED',
      params: {},
      message,
      error: message,
    };
  }
}

// Internal helper function to avoid recursive export/import loop
async function updateManualInvoiceItemsInternal(
  invoiceId: string,
  changes: ManualItemsUpdate,
  session: Session,
  tenant: string,
  submission?: ManualAdjustmentSubmission,
): Promise<void> {
  const { knex } = await createTenantKnex(tenant);
  const billingEngine = new BillingEngine();
  const currentDate = Temporal.Now.plainDateISO().toString();

  await withTransaction(knex, async (trx: Knex.Transaction) => {
    if (typeof trx.raw === 'function') {
      await lockTenantBilling(trx, tenant);
    }
    // Lock the invoice and re-check the full editability contract inside the
    // write transaction. A concurrent finalize/export/void that commits while
    // the operator is editing must win the race, not be overwritten by a stale
    // snapshot the UI fetched earlier.
    const invoice = await assertInvoiceEditableUnderLock(trx, tenant, invoiceId);

    // A replayed operation is a no-op; a stale revision is rejected before any
    // row is touched.
    if (await adjustmentOperationAlreadyApplied(trx, tenant, submission?.operationId)) {
      return;
    }
    assertAdjustmentRevisionCurrent(invoice, submission?.expectedRevision);

    const client = await tenantScopedTable(trx, tenant, 'clients')
      .where({ client_id: invoice.client_id })
      .first();

    if (!client) {
      throw expectedInvoiceActionError('Client not found');
    }

    // A partial-period row must remain grounded in a charge on this invoice.
    // Validate the client-supplied source identity again under the invoice lock
    // so stale or forged service/period data cannot be persisted.
    const partialRows = [
      ...(changes.newItems ?? []),
      ...(changes.updatedItems ?? []),
    ] as Array<Record<string, unknown>>;
    const invoiceLineIds = partialRows.some((item) => (item.manual_line_metadata as any)?.partialPeriod?.source_kind === 'invoice_charge')
      ? await loadInvoiceChargeLineIds(trx, tenant, invoiceId)
      : new Map<string, Set<string>>();
    for (const item of partialRows) {
      const metadata = item.manual_line_metadata as Record<string, unknown> | null | undefined;
      const partial = metadata?.partialPeriod as ManualPartialPeriodMetadata | undefined;
      // Historical partial-period rows predate source links; keep those
      // editable. New calculator rows opt into strict source validation.
      if (!partial || partial.source_kind !== 'invoice_charge') continue;
      const sourceId = typeof partial.source_item_id === 'string' ? partial.source_item_id : '';
      const source = sourceId ? await tenantScopedTable(trx, tenant, 'invoice_charges')
        .where({ item_id: sourceId, invoice_id: invoiceId })
        .first('service_id', 'client_contract_id', 'unit_price', 'is_taxable', 'tax_rate', 'tax_region', 'location_id', 'billing_profile_id', 'manual_line_metadata') : null;
      const dateOnly = (value: unknown) => value == null
        ? null
        : value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
      const sourcePeriods = source ? await tenantScopedTable(trx, tenant, 'invoice_charge_details')
        .where({ item_id: sourceId, tenant })
        .andWhere('service_id', source.service_id)
        .whereNotNull('service_period_start').whereNotNull('service_period_end')
        .select('service_period_start', 'service_period_end') : [];
      const sourcePeriodKeys = [...new Set(sourcePeriods.map((period: any) => {
        const periodStart = dateOnly(period.service_period_start);
        const inclusiveEnd = dateOnly(period.service_period_end);
        const periodEnd = inclusiveEnd ? Temporal.PlainDate.from(inclusiveEnd).add({ days: 1 }).toString() : null;
        return `${periodStart}:${periodEnd}`;
      }))];
      const sourceLineRows = source ? await tenantScopedTable(trx, tenant, 'invoice_charge_details as detail')
        .join('contract_line_service_configuration as config', function () {
          this.on('config.tenant', '=', 'detail.tenant').andOn('config.config_id', '=', 'detail.config_id');
        })
        .where({ 'detail.item_id': sourceId, 'detail.tenant': tenant })
        .select('config.contract_line_id') : [];
      const sourceLineIds = new Set(sourceLineRows.map((row: { contract_line_id: string }) => row.contract_line_id));
      // The billed source owns line identity. Omitting it from a calculator
      // payload must not disable line-scoped overlap checks or attribution.
      if (sourceLineIds.size > 1) {
        throw expectedInvoiceActionError('The selected billed service spans multiple contract lines. Choose a charge belonging to one contract line.');
      }
      const sourceLineId = sourceLineIds.values().next().value ?? null;
      if (partial.contract_line_id != null && partial.contract_line_id !== sourceLineId) {
        throw expectedInvoiceActionError('The partial-period contract line does not match its billed source. Reopen the calculator and choose a current billed service.');
      }
      partial.contract_line_id = sourceLineId;
      const effective = dateOnly(partial.effective_date);
      const [sourceStart, sourceEnd] = sourcePeriodKeys.length === 1 ? sourcePeriodKeys[0].split(':') : [null, null];
      const units = Number(partial.units);
      let calculation: ReturnType<typeof resolveSourceDerivedPartialPeriod> | null = null;
      if (source?.unit_price != null && sourceStart && sourceEnd && effective
        && (partial.direction === 'increase' || partial.direction === 'decrease')) {
        calculation = resolveSourceDerivedPartialPeriod({
          units,
          unitPrice: Math.abs(Number(source.unit_price)),
          effectiveDate: effective,
          servicePeriodStart: sourceStart,
          servicePeriodEnd: sourceEnd,
          direction: partial.direction,
        });
      }
      if (!source || !source.service_id || !sourceStart || !sourceEnd || source.service_id !== item.service_id
        || sourcePeriodKeys.length !== 1
        || partial.version !== 1
        || partial.source_kind !== 'invoice_charge'
        || partial.source_item_id !== sourceId
        || (partial.contract_line_id != null && !sourceLineIds.has(partial.contract_line_id))
        || dateOnly(partial.source_period_start) !== sourceStart
        || dateOnly(partial.source_period_end) !== sourceEnd
        || !effective
        || effective < sourceStart
        || effective >= sourceEnd
        || !Number.isFinite(units) || units <= 0
        // NUMERIC(10,2) is decimal storage; tolerate binary representation
        // noise such as 1.1 * 100 === 110.00000000000001, while rejecting
        // values which actually carry more than two decimal places.
        || Number(units.toFixed(2)) !== units
        || Number(item.quantity) !== units
        || !calculation
        || Number(item.rate) !== calculation.unitPrice
        || (item.client_contract_id ?? null) !== (source.client_contract_id ?? null)) {
        throw expectedInvoiceActionError('The partial-period source is no longer represented on this invoice or its service period changed. Reopen the calculator and choose a current billed service.');
      }
      if (partial.contract_line_id) {
        const companionOverlaps = await tenantScopedTable(trx, tenant, 'invoice_charges as charge')
          .where({
            'charge.invoice_id': invoiceId,
            'charge.adjustment_source_kind': 'contract_change',
          })
          .whereNotNull('charge.adjustment_period_start').whereNotNull('charge.adjustment_period_end')
          .andWhere('charge.adjustment_period_start', '<', sourceEnd)
          .andWhere('charge.adjustment_period_end', '>', effective)
          .select('charge.item_id');
        const overlapIds = companionOverlaps
          .filter((row: { item_id: string }) => invoiceLineIds.get(row.item_id)?.has(partial.contract_line_id!))
          .map((row: { item_id: string }) => row.item_id);
        const confirmedIds = new Set(Array.isArray(metadata?.confirmed_overlap_item_ids)
          ? metadata.confirmed_overlap_item_ids.filter((value: unknown): value is string => typeof value === 'string')
          : []);
        const unconfirmedIds = overlapIds.filter((overlapId: string) => !confirmedIds.has(overlapId));
        if (unconfirmedIds.length > 0) {
          throw new ManualInvoiceError(
            'SOURCE_NOT_ELIGIBLE',
            'A companion contract-change adjustment now overlaps this partial-period change. Confirm to save both adjustments.',
            { overlapConfirmationRequired: 'true', overlapItemIds: unconfirmedIds.join(',') },
          );
        }
      }
      item.adjustment_period_start = effective;
      item.adjustment_period_end = sourceEnd;
      item.client_contract_id = source.client_contract_id;
      if (partial.contract_line_id) item.manual_line_metadata = { ...metadata, partialPeriod: { ...partial, contract_line_id: partial.contract_line_id } };
      item.location_id = source.location_id;
      item.billing_profile_id = source.billing_profile_id;
      item.rate = calculation.unitPrice;
      item.is_taxable = source.is_taxable;
      item.tax_region = source.tax_region;
      let sourceMetadata = source.manual_line_metadata;
      if (typeof sourceMetadata === 'string') {
        try { sourceMetadata = JSON.parse(sourceMetadata); } catch { sourceMetadata = null; }
      }
      const storedTaxChoice = sourceMetadata && Object.prototype.hasOwnProperty.call(sourceMetadata, 'tax_rate_id')
        ? sourceMetadata.tax_rate_id
        : undefined;
      let billedTaxRateId = storedTaxChoice;
      if (billedTaxRateId === undefined && source.is_taxable && source.tax_region && source.tax_rate != null) {
        const billedTaxRate = await tenantScopedTable(trx, tenant, 'tax_rates')
          .where({ region_code: source.tax_region, tax_percentage: source.tax_rate })
          .first('tax_rate_id');
        billedTaxRateId = billedTaxRate?.tax_rate_id;
      }
      if (billedTaxRateId === undefined) billedTaxRateId = source.is_taxable ? item.tax_rate_id : null;
      if (source.is_taxable && !billedTaxRateId) {
        throw expectedInvoiceActionError('The selected taxable charge no longer has a resolvable tax rate. Choose a current billed charge or resolve its tax configuration first.');
      }
      if (source.is_taxable && billedTaxRateId) {
        const taxRate = await tenantScopedTable(trx, tenant, 'tax_rates')
          .where({ tax_rate_id: billedTaxRateId }).first('tax_rate_id');
        if (!taxRate) {
          throw expectedInvoiceActionError('The selected taxable charge tax rate is no longer available. Choose a current billed charge or resolve its tax configuration first.');
        }
      }
      item.tax_rate_id = billedTaxRateId;
      partial.resolved_amount_minor = calculation.amount;
      partial.units = units;
      partial.source_unit_price_minor = Math.abs(Number(source.unit_price));
      partial.covered_days = calculation.coveredDays;
      partial.full_period_days = calculation.fullPeriodDays;
      partial.effective_date = effective;
      partial.source_period_start = sourceStart;
      partial.source_period_end = sourceEnd;
      item.manual_line_metadata = { ...metadata, partialPeriod: partial };
      item.adjustment_reason = typeof metadata?.reason === 'string' ? metadata.reason : null;
    }

    // Attribution ids on an edit must belong to this invoice's client; the
    // editor's selects are not an authorization boundary.
    // Updates are patches: validate the effective row, not only supplied fields.
    const effectiveUpdates = [];
    for (const patch of changes.updatedItems ?? []) {
      const stored = await tenantScopedTable(trx, tenant, 'invoice_charges')
        .where({ invoice_id: invoiceId, item_id: patch.item_id, is_manual: true })
        .first();
      if (!stored) continue; // The generated/foreign-row guard below owns this error.
      const effective = {
        ...stored,
        rate: Number(stored.unit_price),
        ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
      };
      // Negative-rate manual charges become quantity-derived credits on edits too.
      if (!effective.is_discount && Number(effective.rate) < 0) {
        patch.is_discount = true;
        patch.discount_type = 'fixed';
        patch.is_manual_credit = true;
        effective.is_discount = true;
      }
      patch.is_discount = Boolean(effective.is_discount);
      effectiveUpdates.push(effective);
    }
    await validateManualChargeAttribution(trx, tenant, invoice.client_id, effectiveUpdates);

    const targetedItemIds = Array.from(
      new Set([
        ...(changes.removedItemIds ?? []),
        ...((changes.updatedItems ?? []).map((item) => item.item_id).filter(Boolean)),
      ])
    );

    if (targetedItemIds.length > 0) {
      const db = tenantDb(trx, tenant);
      const nonManualTargetsQuery = db.table('invoice_charges as ic');
      db.tenantJoin(nonManualTargetsQuery, 'invoice_charge_details as iid', 'iid.item_id', 'ic.item_id', { type: 'left' });
      const nonManualTargets = await nonManualTargetsQuery
        .where('ic.invoice_id', invoiceId)
        .whereIn('ic.item_id', targetedItemIds)
        .where(function(this: Knex.QueryBuilder) {
          this.where('ic.is_manual', false).orWhereNull('ic.is_manual');
        })
        .select('ic.item_id', 'ic.description', 'iid.item_detail_id');

      if (nonManualTargets.length > 0) {
        const touchesRecurringDetailBackedCharge = nonManualTargets.some((row: any) => Boolean(row.item_detail_id));
        if (touchesRecurringDetailBackedCharge) {
          throw expectedInvoiceActionError(
            'Cannot manually edit recurring invoice charges once canonical detail periods exist. Add an adjustment as a manual item or cancel and regenerate the invoice instead.'
          );
        }

        throw expectedInvoiceActionError(
          'Cannot manually edit non-manual invoice charges. Add an adjustment as a manual item instead.'
        );
      }
    }

    // Every discount/adjustment target must be a line on THIS invoice. Target
    // IDs arrive from the client and previously went unchecked, so a forged
    // target could make percentage discounts read another invoice's line.
    const discountTargetIds = Array.from(
      new Set(
        [
          ...((changes.updatedItems ?? []).map((item) => item.applies_to_item_id)),
          ...((changes.newItems ?? []).map((item: any) => item.applies_to_item_id)),
        ].filter((value): value is string => Boolean(value)),
      ),
    );

    if (discountTargetIds.length > 0) {
      const ownedTargetIds = await tenantScopedTable(trx, tenant, 'invoice_charges')
        .where({ invoice_id: invoiceId })
        .whereIn('item_id', discountTargetIds)
        .pluck('item_id');
      const owned = new Set(ownedTargetIds as string[]);
      const foreignTargets = discountTargetIds.filter((id) => !owned.has(id));
      if (foreignTargets.length > 0) {
        throw expectedInvoiceActionError(
          'A discount or adjustment can only target a line on this invoice.'
        );
      }
    }

    // Process removals
    if (changes.removedItemIds && changes.removedItemIds.length > 0) {
      // Reject removing a line while manual discounts still target it: the
      // supported behavior is an explicit retarget/removal in the same confirmed
      // edit, never silently orphaning (or cascading away) the discount.
      const dependentDiscountIds = await tenantScopedTable(trx, tenant, 'invoice_charges')
        .where({ invoice_id: invoiceId, is_manual: true, is_discount: true })
        .whereIn('applies_to_item_id', changes.removedItemIds)
        .whereNotIn('item_id', changes.removedItemIds)
        .pluck('item_id');

      if (dependentDiscountIds.length > 0) {
        throw expectedInvoiceActionError(
          'Remove or retarget the discount attached to this line in the same edit before deleting it.'
        );
      }

      await tenantScopedTable(trx, tenant, 'invoice_charges')
        .where({ invoice_id: invoiceId, is_manual: true })
        .whereIn('item_id', changes.removedItemIds)
        .delete();
    }

    // Process updates
    if (changes.updatedItems && changes.updatedItems.length > 0) {
      // Resolve every explicit tax treatment before touching any row. A rate id
      // that cannot resolve to a region (unknown, cross-tenant, or otherwise
      // unusable) must fail the whole edit rather than persist is_taxable=true
      // with a null region — that would let tax calculation fall back to the
      // client region and charge the wrong tax. Resolving up front guarantees no
      // row is updated before the failure.
      const resolvedTaxRegions = new Map<string, string>();
      for (const item of changes.updatedItems) {
        if (!item.tax_rate_id) continue;
        const region = await resolveTaxRegionCodeForRate(trx, tenant, item.tax_rate_id);
        if (!region) {
          throw new ManualInvoiceError(
            'TAX_RATE_NOT_FOUND',
            'The selected tax treatment was not found for this tenant.',
            { taxRateId: item.tax_rate_id },
          );
        }
        resolvedTaxRegions.set(item.item_id, region);
      }

      // On a tax provider invoice a null treatment for an unrated service is
      // the editor's default when the service is picked, not a choice.
      const unchosenNonTaxable = new Set<string>();
      if (isTaxProviderInvoice(invoice)) {
        for (const item of changes.updatedItems) {
          if (item.tax_rate_id !== null || !item.service_id || item.is_discount) continue;
          const stored = await tenantScopedTable(trx, tenant, 'invoice_charges')
            .where({ item_id: item.item_id, invoice_id: invoiceId })
            .first('service_id');
          if (!stored || stored.service_id === item.service_id) continue;
          const service = await tenantScopedTable(trx, tenant, 'service_catalog')
            .where({ service_id: item.service_id })
            .first('tax_rate_id');
          if (service && !service.tax_rate_id) unchosenNonTaxable.add(item.item_id);
        }
      }

      // First pass: Update all items with their new values
      for (const item of changes.updatedItems) {
        // The selected tax treatment is authoritative for an edited line: a
        // string taxes it in that rate's region; an explicit null means
        // Non-taxable and clears any stale region even when the linked service
        // is taxable. An absent choice (`undefined`) leaves the stored treatment
        // untouched, preserving legacy callers.
        const hasExplicitTaxTreatment = item.tax_rate_id !== undefined && !unchosenNonTaxable.has(item.item_id);
        const explicitTaxRateId = item.tax_rate_id || null;
        const resolvedTaxRegion = hasExplicitTaxTreatment
          ? explicitTaxRateId
            ? resolvedTaxRegions.get(item.item_id) ?? null
            : null
          : undefined;
        const updateData = {
          service_id: item.service_id,
          description: item.description,
          quantity: item.quantity,
          // Rate is already in cents from the frontend, no need to multiply by 100
          unit_price: item.rate !== undefined ? Math.round(item.rate) : undefined,
          is_discount: item.is_discount,
          is_manual_credit: item.is_manual_credit,
          discount_type: item.discount_type,
          discount_percentage: item.discount_percentage,
          applies_to_item_id: item.applies_to_item_id,
          applies_to_service_id: item.applies_to_service_id,
          location_id: item.location_id,
          billing_profile_id: item.billing_profile_id,
          client_contract_id: item.client_contract_id,
          adjustment_period_start: item.adjustment_period_start,
          adjustment_period_end: item.adjustment_period_end,
          is_taxable: unchosenNonTaxable.has(item.item_id)
            ? true
            : hasExplicitTaxTreatment ? Boolean(explicitTaxRateId) : item.is_taxable,
          // The durable intent the delegated export reads: without it an edited
          // line kept its original treatment and Xero taxed (or skipped) it
          // against the operator's choice.
          tax_treatment: unchosenNonTaxable.has(item.item_id)
            ? 'taxable'
            : hasExplicitTaxTreatment
              ? (explicitTaxRateId ? 'taxable' : 'non_taxable')
              : undefined,
          tax_region: resolvedTaxRegion,
          manual_line_metadata: item.manual_line_metadata !== undefined
            ? (item.manual_line_metadata ? JSON.stringify(item.manual_line_metadata) : null)
            : undefined,
          updated_at: currentDate // Use the existing currentDate variable
        };
        // Filter out undefined values to avoid overwriting columns with null unnecessarily
        const filteredUpdateData = Object.fromEntries(Object.entries(updateData).filter(([_, v]) => v !== undefined));

        if (Object.keys(filteredUpdateData).length > 0) {
           await tenantScopedTable(trx, tenant, 'invoice_charges')
            .where({ item_id: item.item_id, invoice_id: invoiceId, is_manual: true }) // Scope to this invoice and manual rows only
            .update(filteredUpdateData);
        }
      }
      
      // Second pass: recompute ordinary manual rows from their persisted
      // quantity and unit price. The first pass updates quantity/unit_price but
      // previously left net_amount stale, so an edited one-time charge kept its
      // old amount in totals, automatic-discount bases and every output. This
      // runs before the discount pass so percentage bases read the new amount.
      for (const item of changes.updatedItems) {
        if (item.is_discount) continue;
        const updatedRow = await tenantScopedTable(trx, tenant, 'invoice_charges')
          .where({ item_id: item.item_id, invoice_id: invoiceId, is_manual: true })
          .first();
        if (!updatedRow || updatedRow.is_discount) continue;
        let manualMetadata = updatedRow.manual_line_metadata;
        if (typeof manualMetadata === 'string') {
          try { manualMetadata = JSON.parse(manualMetadata); } catch { manualMetadata = null; }
        }
        const netAmount = Math.round(
          (Number(updatedRow.quantity) || 0) * (Number(updatedRow.unit_price) || 0),
        );
        if (
          Number(updatedRow.net_amount) !== netAmount ||
          Number(updatedRow.total_price) !== netAmount
        ) {
          await tenantScopedTable(trx, tenant, 'invoice_charges')
            .where({ item_id: item.item_id, invoice_id: invoiceId, is_manual: true })
            .update({ net_amount: netAmount, total_price: netAmount });
        }
      }

      // Third pass: Recalculate net_amount for discount items
      for (const item of changes.updatedItems) {
        if (item.is_discount) {
          // Get the updated item from the database
          const updatedItem = await tenantScopedTable(trx, tenant, 'invoice_charges')
            .where({ item_id: item.item_id, invoice_id: invoiceId, is_manual: true })
            .first();
          
          if (updatedItem) {
            let applicableAmount;
            let subtotal = 0;
            
            // Calculate current subtotal of non-discount items for percentage discounts
            if (updatedItem.discount_type === 'percentage') {
              const nonDiscountItems = await tenantScopedTable(trx, tenant, 'invoice_charges')
                .where({ invoice_id: invoiceId })
                .whereNot('is_discount', true)
                .select('*');
              
              subtotal = nonDiscountItems.reduce((sum, item) => sum + Number(item.net_amount), 0);
              
              // If discount applies to a specific item, get that item's amount
              if (updatedItem.applies_to_item_id) {
                const applicableItem = await tenantScopedTable(trx, tenant, 'invoice_charges')
                  .where({ item_id: updatedItem.applies_to_item_id, invoice_id: invoiceId })
                  .first();
                applicableAmount = applicableItem?.net_amount;
              }
            }
            
            // Calculate new net_amount based on discount type
            let newNetAmount;
            if (updatedItem.discount_type === 'percentage' && updatedItem.discount_percentage !== null) {
              const baseAmount = updatedItem.applies_to_item_id
                ? (applicableAmount || 0)
                : subtotal;
              newNetAmount = -Math.round((baseAmount * updatedItem.discount_percentage) / 100);
            } else {
              // Fixed discount or operator credit. An authored fixed discount is
              // quantity-independent (`-abs(rate)`), while a negative-rate manual
              // charge is persisted as a fixed discount-like credit whose
              // magnitude is `quantity × rate` (see persistManualInvoiceCharges'
              // first pass) and is flagged with `is_manual_credit`. The explicit
              // flag decides which shape applies, so scaling by quantity never
              // doubles an authored discount and never drops a credit's quantity.
              const quantity = Number(updatedItem.quantity);
              const unitPrice = Number(updatedItem.unit_price);
              const isQuantityDerivedCredit = Boolean(updatedItem.is_manual_credit);
              const effectiveQuantity = isQuantityDerivedCredit
                && Number.isFinite(quantity)
                && quantity !== 0
                ? quantity
                : 1;
              const effectiveUnitPrice = Number.isFinite(unitPrice) ? unitPrice : 0;
              newNetAmount = -Math.abs(Math.round(effectiveQuantity * effectiveUnitPrice));
            }
            
            // Update the net_amount
            await tenantScopedTable(trx, tenant, 'invoice_charges')
              .where({ item_id: item.item_id, invoice_id: invoiceId, is_manual: true })
              .update({
                net_amount: newNetAmount,
                total_price: newNetAmount // Also update total_price since discounts have no tax
              });
          }
        }
      }
    }

    // Add new items
    if (changes.newItems && changes.newItems.length > 0) {
      // Use persistManualInvoiceCharges for adding new manual items during update
      await persistManualInvoiceCharges(
        trx,
        invoiceId,
        changes.newItems.map(item => ({ // Ensure mapping matches ManualInvoiceItemInput
          item_id: item.item_id,
          rate: item.rate,
          quantity: item.quantity,
          is_discount: item.is_discount,
          is_manual_credit: item.is_manual_credit,
          discount_type: item.discount_type,
          applies_to_item_id: item.applies_to_item_id,
          service_id: item.service_id || undefined,
          description: item.description,
          tax_region: item.tax_region || client.tax_region,
          tax_rate_id: (item as any).tax_rate_id,
          location_id: (item as any).location_id ?? null,
          is_taxable: item.is_taxable !== false,
          applies_to_service_id: item.applies_to_service_id,
          discount_percentage: item.discount_percentage,
          // Step 1 of the resolution chain; persistManualInvoiceCharges falls
          // through to the client default when unset (F033).
          billing_profile_id: item.billing_profile_id ?? null,
          client_contract_id: item.client_contract_id ?? null,
          adjustment_period_start: item.adjustment_period_start ?? null,
          adjustment_period_end: item.adjustment_period_end ?? null,
          manual_line_metadata: (item as any).manual_line_metadata ?? null,
          adjustment_source_kind: (item as any).adjustment_source_kind ?? 'manual_adjustment',
          adjustment_source_id: (item as any).adjustment_source_id ?? null,
          adjustment_source_revision: (item as any).adjustment_source_revision ?? null,
          adjustment_scope: (item as any).adjustment_scope ?? null,
          adjustment_base_amount: (item as any).adjustment_base_amount ?? null,
          adjustment_reason: (item as any).adjustment_reason ?? null,
        })),
        client,
        session,
        tenant
        // No 'isManual' boolean needed for persistManualInvoiceCharges
      );
    }

    // Update invoice number if provided
    if (changes.invoice_number && changes.invoice_number !== invoice.invoice_number) {
      try {
        await tenantScopedTable(trx, tenant, 'invoices')
          .where({ invoice_id: invoiceId })
          .update({
            invoice_number: changes.invoice_number,
            updated_at: currentDate
          });
      } catch (error: unknown) {
        if (error instanceof Error &&
          'code' in error &&
          error.code === '23505' &&
          'constraint' in error &&
              error.constraint === 'unique_invoice_number_per_tenant') {
          throw new ManualInvoiceError(
            'INVOICE_NUMBER_CONFLICT',
            'Invoice number must be unique',
          );
        }
        throw error;
      }
    } else {
       // Touch updated_at even if only items changed
       await tenantScopedTable(trx, tenant, 'invoices')
          .where({ invoice_id: invoiceId })
          .update({ updated_at: currentDate });
    }

    // Recalculate before commit so tax/totals failures roll back item mutations.
    // Automatic discounts stamped with provenance are re-applied against the
    // post-edit eligible base first, in place, so the stored discount rows and
    // the manual additions agree.
    await reconcileAutomaticInvoiceAdjustments(trx, tenant, invoiceId);
    // Recompute the shared legacy/manual percentage discount rows from the
    // complete persisted charge set. This must run outside the tax calculator:
    // pending/external-tax invoices do not necessarily traverse its internal
    // tax branch, and newItems were only persisted above.
    await recalculatePercentageDiscountInvoiceCharges(trx, invoiceId, tenant);
    await billingEngine.recalculateInvoice(invoiceId, trx, tenant);
    await recordAdjustmentSave(trx, tenant, invoiceId, submission?.operationId);
  });

}


export const addManualItemsToInvoice = withAuth(async (
  user,
  { tenant },
  invoiceId: string,
  items: IInvoiceCharge[],
  submission?: ManualAdjustmentSubmission,
): Promise<InvoiceManualItemsUpdateActionResult> => {
  if (!await hasPermission(user, 'invoice', 'update')) {
    return permissionError('Permission denied: invoice update required', 'msp/invoicing:errors.permissions.invoiceUpdate');
  }
  const session = await getSession();

  if (!session?.user?.id) {
    return permissionError('Unauthorized: No authenticated user found', 'msp/billing:errors.context.notAuthenticated');
  }

  const { knex } = await createTenantKnex();

  // Load and validate invoice
  const invoice = await withTransaction(knex, async (trx: Knex.Transaction) => {
    return await tenantScopedTable(trx, tenant, 'invoices')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      .first();
  });

  if (!invoice) {
    return actionError('Invoice not found', 'msp/invoicing:errors.invoice.notFound');
  }

  if (['paid', 'cancelled'].includes(invoice.status)) {
    return actionError('Cannot modify a paid or cancelled invoice', 'msp/invoicing:errors.invoice.paidOrCancelled');
  }

  const client = await withTransaction(knex, async (trx: Knex.Transaction) => {
    return await tenantScopedTable(trx, tenant, 'clients')
      .where({
        client_id: invoice.client_id,
        tenant
      })
      .first();
  });

  if (!client) {
    return actionError('Client not found', 'msp/billing:errors.client.notFound');
  }

  try {
    await addManualInvoiceItemsInternal(invoiceId, items, session!, tenant, submission); // Renamed internal call
  } catch (error) {
    const expectedError = toInvoiceActionError(error);
    if (expectedError) {
      return expectedError;
    }
    throw error;
  }
  return await Invoice.getFullInvoiceById(knex, tenant, invoiceId);
});

// Internal helper function
async function addManualInvoiceItemsInternal(
  invoiceId: string,
  items: IInvoiceCharge[],
  session: Session,
  tenant: string,
  submission?: ManualAdjustmentSubmission,
): Promise<void> {
  const { knex } = await createTenantKnex(tenant);
  const billingEngine = new BillingEngine();

  await withTransaction(knex, async (trx: Knex.Transaction) => {
    if (typeof trx.raw === 'function') {
      await lockTenantBilling(trx, tenant);
    }
    // Add-only mutations were previously unchecked after the outer read, so a
    // concurrent finalize/export could still receive new rows. Lock and recheck
    // the lifecycle in the same transaction that inserts them.
    const invoice = await assertInvoiceEditableUnderLock(trx, tenant, invoiceId);

    // A replayed operation is a no-op; a stale revision is rejected before any
    // row is touched.
    if (await adjustmentOperationAlreadyApplied(trx, tenant, submission?.operationId)) {
      return;
    }
    assertAdjustmentRevisionCurrent(invoice, submission?.expectedRevision);

    const client = await tenantScopedTable(trx, tenant, 'clients')
      .where({ client_id: invoice.client_id })
      .first();

    if (!client) {
      throw expectedInvoiceActionError('Client not found');
    }

    // Use persistManualInvoiceCharges for adding manual items
    await persistManualInvoiceCharges(
      trx,
      invoiceId,
      items.map(item => ({ // Ensure mapping matches ManualInvoiceItemInput
          item_id: item.item_id,
          rate: item.rate,
          quantity: item.quantity,
          is_discount: item.is_discount,
          is_manual_credit: item.is_manual_credit,
          discount_type: item.discount_type,
          applies_to_item_id: item.applies_to_item_id,
          service_id: item.service_id || undefined,
          description: item.description,
          tax_region: item.tax_region || client.tax_region,
          // A provider invoice saves non-taxable only when someone chose it.
          tax_rate_id: (item as any).tax_rate_id ?? (isTaxProviderInvoice(invoice) ? undefined : null),
          location_id: (item as any).location_id ?? null,
          is_taxable: item.is_taxable !== false,
          applies_to_service_id: item.applies_to_service_id,
          discount_percentage: item.discount_percentage,
          billing_profile_id: item.billing_profile_id ?? null,
          manual_line_metadata: (item as any).manual_line_metadata ?? null,
          adjustment_source_kind: (item as any).adjustment_source_kind ?? 'manual_adjustment',
          adjustment_source_id: (item as any).adjustment_source_id ?? null,
          adjustment_source_revision: (item as any).adjustment_source_revision ?? null,
          adjustment_scope: (item as any).adjustment_scope ?? null,
          adjustment_base_amount: (item as any).adjustment_base_amount ?? null,
          adjustment_reason: (item as any).adjustment_reason ?? null,
      })),
      client,
      session,
      tenant
      // No 'isManual' boolean needed for persistManualInvoiceCharges
    );

    // Touch updated_at when items are added
    await tenantScopedTable(trx, tenant, 'invoices')
      .where({ invoice_id: invoiceId })
      .update({ updated_at: Temporal.Now.plainDateISO().toString() });

    // Recalculate inside the transaction: a tax/totals failure must roll the
    // new rows back, not leave an invoice whose stored totals disagree with its
    // charges (previously recalc ran post-commit).
    await reconcileAutomaticInvoiceAdjustments(trx, tenant, invoiceId);
    await billingEngine.recalculateInvoice(invoiceId, trx, tenant);
    await recordAdjustmentSave(trx, tenant, invoiceId, submission?.operationId);
  });
}


export interface DeleteInvoiceOptions {
  /**
   * Refuse (InvoiceNotDraftError, or InvoiceHasPaymentsError when payments
   * exist) unless the invoice is a true draft:
   * finalized_at IS NULL AND status === 'draft' AND no invoice_payments rows
   * exist for it. Checked after the invoice row lock, inside the delete trx.
   */
  requireDraft?: boolean;
  /** Extra context recorded on the invoice_deleted audit row (e.g. recurring provenance). */
  auditDetails?: Record<string, unknown>;
  /** Runs inside the delete transaction just before commit. */
  onBeforeCommit?: (trx: Knex.Transaction) => Promise<void>;
}

/**
 * Releases the quote -> invoice link before the invoice row is deleted.
 *
 * `quotes.converted_invoice_id` is declared SET NULL but is NO ACTION on Citus
 * (20260611150000_fix_tenant_nulling_foreign_keys.cjs), where deleting a
 * quote-converted invoice raised a raw FK error. Plain Postgres hides this, so
 * the link is nulled explicitly here on every backend.
 *
 * Quote status: a quote that is `converted` with no converted_contract_id was
 * converted only by this invoice, so it goes back to `accepted` (and may be
 * converted again; quoteConversionService tolerates a missing invoice). A quote
 * that also converted to a contract keeps its status.
 */
async function releaseQuoteConversionForDeletedInvoice(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  userId: string | null,
): Promise<void> {
  const quotes = await tenantScopedTable(trx, tenant, 'quotes')
    .where({ converted_invoice_id: invoiceId })
    .forUpdate()
    .select('quote_id', 'status', 'converted_contract_id', 'quote_number');

  const nowIso = new Date().toISOString();
  for (const quote of quotes) {
    const revertToAccepted = quote.status === 'converted' && !quote.converted_contract_id;
    if (revertToAccepted) {
      await transitionQuoteStatus(trx, tenant, quote.quote_id, 'accepted', {
        system: true, reason: 'Converted draft invoice deleted; quote returned to accepted',
        activity: { activity_type: QUOTE_ACTIVITY_TYPES.convertedInvoiceDeleted, metadata: { invoice_id: invoiceId, previous_status: quote.status, status_reverted: true } },
        actor: userId ? { actorType: 'USER', actorUserId: userId } : { actorType: 'SYSTEM' },
        details: { releasedInvoiceId: invoiceId },
        patch: { converted_invoice_id: null, converted_at: null, updated_by: userId },
      });
      continue;
    }
    await tenantScopedTable(trx, tenant, 'quotes')
      .where({ quote_id: quote.quote_id })
      .update({
        converted_invoice_id: null,
        updated_by: userId,
        updated_at: nowIso,
      });

    await QuoteActivity.create(trx, tenant, {
      quote_id: quote.quote_id,
      activity_type: QUOTE_ACTIVITY_TYPES.convertedInvoiceDeleted,
      description: revertToAccepted
        ? 'Converted draft invoice was deleted; quote returned to accepted'
        : 'Converted draft invoice was deleted; quote link released',
      performed_by: userId,
      metadata: {
        invoice_id: invoiceId,
        previous_status: quote.status,
        status_reverted: revertToAccepted,
      },
    });
  }
}

/**
 * Auth-free invoice hard-delete engine shared by the UI action and the REST
 * service. Throws ExpectedInvoiceActionError for engine refusals and
 * InvoiceNotDraftError when requireDraft fails; returns { deleted: false }
 * when the invoice does not exist.
 */
export async function deleteInvoiceWithKnex(
  knex: Knex,
  tenant: string,
  invoiceId: string,
  userId: string,
  options: DeleteInvoiceOptions = {},
): Promise<{ deleted: boolean }> {
  let voidedCreditNotes: Array<{
    creditNoteId: string;
    voidedAt: string;
    voidedByUserId: string;
    reason: string;
  }> = [];
  let deletedInvoice = false;
  let deletedClientId: string | undefined;
  let deletedItemIds: string[] = [];
  let deletedAnnotationIds: string[] = [];

  await withTransaction(knex, async (trx: Knex.Transaction) => {
    // Match usage edits and invoice generation before taking any row locks.
    // Deleting a non-recurring invoice can release usage too.
    await lockTenantBilling(trx, tenant);
    const now = new Date().toISOString();
    // 1. Get invoice details. Lock the invoice row first (invoice row, then
    // credit rows — the shared lock order every credit writer follows) so the
    // credit reversal below cannot interleave with a concurrent apply/void.
    // The lock also preserves the invoice-then-credit lock order that
    // applyCreditToInvoiceInternal relies on before the deletion's
    // project-deposit credit_tracking rollback.
    const invoice = await tenantScopedTable(trx, tenant, 'invoices')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      .forUpdate()
      .first();

    if (!invoice) {
        console.warn(`Invoice ${invoiceId} not found for deletion.`);
        return; // Exit if invoice doesn't exist
    }
    await assertInvoiceNotExported(trx, tenant, invoiceId, 'delete');

    const linkedRefusal = await findLinkedReopenRefusal(trx, tenant, invoiceId);
    if (linkedRefusal) {
      throw expectedInvoiceActionError(linkedRefusal.message, linkedRefusal.messageKey);
    }

    const algapayDeleteGuard = await guardAlgaPayDelegatedInvoiceMutationInTx({
      trx,
      tenant,
      invoiceId,
      mutationKind: 'hard_delete',
      actorUserId: userId,
    });
    if (isAlgaPayDelegationGuardBlocked(algapayDeleteGuard)) {
      throw expectedInvoiceActionError(algapayDeleteGuard.message);
    }
    if (options.requireDraft) {
      if (invoice.finalized_at || invoice.status !== 'draft') {
        throw new InvoiceNotDraftError(invoiceId);
      }
      // Never destroy recorded payments (the delete cascades to invoice_payments).
      const recordedPayment = await tenantScopedTable(trx, tenant, 'invoice_payments')
        .where({ invoice_id: invoiceId, tenant })
        .first('invoice_id');
      if (recordedPayment) {
        throw new InvoiceHasPaymentsError(invoiceId);
      }
    }
    deletedClientId = invoice.client_id ?? undefined;

    const hasLinkedRecurringServicePeriods = await hasLinkedRecurringServicePeriodsForInvoice(
      trx,
      tenant,
      invoiceId,
    );

    // Canonical recurring detail rows are authoritative historical coverage metadata.
    // Preserve them by cancelling the invoice through the regular lifecycle instead of hard deletion.
    if (
      await hasCanonicalRecurringDetailPeriodsForInvoice(trx, tenant, invoiceId)
      && !hasLinkedRecurringServicePeriods
    ) {
      throw expectedInvoiceActionError(
        `Cannot delete invoice ${invoiceId}: canonical recurring detail periods already exist. Cancel the invoice instead of deleting it.`
      );
    }

    // The invoice lock serializes this check with new credit applications.
    // Follow the required transaction link because Citus may lack the allocation FK.
    const refundCreditHistory = await tenantScopedTable(trx, tenant, 'algapay_adjustment_effects')
      .where({ effect_kind: 'credit_application' })
      .whereIn('transaction_id', tenantScopedTable(trx, tenant, 'transactions')
        .where({ invoice_id: invoiceId })
        .select('transaction_id'))
      .first('effect_id');
    if (refundCreditHistory) {
      throw expectedInvoiceActionError(
        'This invoice has refund credit application history. Keep the invoice for your accounting records.'
      );
    }

    // Clear the episode lock before deleting the invoice. The replenishment
    // FK is intentionally restrictive, so this also makes hard deletion
    // valid while allowing the next scan to replenish again. Keep this after
    // deletion guards so a rejected delete does not mutate alert state.
    await clearPrepaidReplenishmentForInvoice(trx, tenant, invoiceId);

    await rollbackProjectDepositCreditsForInvoice(
      trx,
      tenant,
      invoiceId,
      invoice.client_id,
    );

    // 2. Handle payments
    const payments = await tenantScopedTable(trx, tenant, 'transactions')
      .where({
        invoice_id: invoiceId,
        type: 'payment',
        tenant
      });

    if (payments.length > 0) {
      // Insert reversal transactions
      await tenantScopedTable(trx, tenant, 'transactions').insert(
        payments.map((p): any => ({ // Use 'any' for flexibility, ensure required fields are present
          transaction_id: uuidv4(),
          client_id: p.client_id, // Ensure client_id is included
          invoice_id: p.invoice_id,
          amount: -p.amount,
          type: 'payment_reversal',
          status: 'completed', // Assuming reversal is completed
          description: `Reversal of payment ${p.transaction_id}`,
          created_at: new Date().toISOString(), // Use current time for reversal
          balance_after: null, // Balance needs recalculation or specific handling
          tenant: p.tenant,
          // Copy other relevant fields if necessary
        }))
      );
       // TODO: Recalculate client balance after reversals
    }

    // 3. Handle credit applied to this invoice: restore every application's
    // credits to the pool through the canonical primitive (repeat-safe, all
    // application transactions, credit rows locked in stable order) BEFORE the
    // transaction-history cleanup below deletes the provenance it reads.
    await reverseCreditApplicationsForInvoice(trx, tenant, invoiceId, userId, 'invoice_deleted');

    // Handle credit issued *from* this invoice (if it was negative)
    const creditIssuanceTransaction = await tenantScopedTable(trx, tenant, 'transactions')
        .where({
            invoice_id: invoiceId,
            type: 'credit_issuance_from_negative_invoice',
            tenant: tenant
        })
        .first();

    if (creditIssuanceTransaction) {
        // Find the corresponding credit_tracking entry
        const creditTrackingEntry = await tenantScopedTable(trx, tenant, 'credit_tracking')
            .where({ transaction_id: creditIssuanceTransaction.transaction_id })
            .first();

        if (creditTrackingEntry) {
            // Check if any of this credit was used
            const usageAmount = creditTrackingEntry.amount - creditTrackingEntry.remaining_amount;
            if (usageAmount > 0) {
                // This scenario is complex: credit issued by the invoice being deleted was already used.
                // Option 1: Throw error - prevent deletion if issued credit was used.
                // Option 2: Allow deletion but log a warning/create adjustment.
                // Option 3: Attempt to reverse the usage (very complex).
                throw expectedInvoiceActionError(`Cannot delete invoice ${invoiceId}: Credit issued by this invoice has already been used.`);
            } else {
                // Credit was issued but not used, safe to delete tracking and transaction
                voidedCreditNotes.push({
                  creditNoteId: creditTrackingEntry.credit_id,
                  voidedAt: now,
                  voidedByUserId: userId,
                  reason: 'invoice_deleted',
                });
                // Deleting the tracking row removes it from the derived balance.
                await tenantScopedTable(trx, tenant, 'credit_tracking')
                    .where({ credit_id: creditTrackingEntry.credit_id })
                    .delete();
            }
        }
        // Delete the credit issuance transaction
        await tenantScopedTable(trx, tenant, 'transactions')
            .where({ transaction_id: creditIssuanceTransaction.transaction_id })
            .delete();
    }


    await releaseProjectBillingForDeletedInvoice(trx, tenant, invoiceId);
    await releaseMaterialsForDeletedInvoice(trx, tenant, invoiceId);
    // Void pending hour blocks minted by this draft purchase invoice before the
    // invoice row is deleted (the FK nulls source_invoice_id on delete).
    await voidPendingHourBlocksForDeletedInvoice(trx, tenant, invoiceId, userId, now);

    // 4. Unmark time entries
    await tenantScopedTable(trx, tenant, 'time_entries')
      .whereIn('entry_id',
        tenantScopedTable(trx, tenant, 'invoice_time_entries')
          .select('entry_id')
          .where({
            invoice_id: invoiceId,
            tenant
          })
      )
      .update({ invoiced: false });

    // 5. Unmark usage records
    await tenantScopedTable(trx, tenant, 'usage_tracking')
      .whereIn('usage_id',
        tenantScopedTable(trx, tenant, 'invoice_usage_records')
          .select('usage_id')
          .where({
            invoice_id: invoiceId,
            tenant
          })
      )
      .update({ invoiced: false });

    // 5b. Release period-total reports consumed by this invoice. A deleted
    // draft is not an invoice: the total returns to 'recorded' so the same
    // period can be billed once when a replacement invoice is generated.
    await tenantScopedTable(trx, tenant, 'usage_period_totals')
      .where({
        invoice_id: invoiceId,
        lifecycle_state: 'billed',
        tenant
      })
      .update({
        lifecycle_state: 'recorded',
        invoice_id: null,
        invoice_charge_id: null,
        consumed_at: null,
        updated_at: now,
      });

    // 6. Delete other transactions related to the invoice (e.g., invoice_generated,
    // price_adjustment, and the credit_application/credit_adjustment ledger rows —
    // restoration already completed above, so this cleanup no longer loses credit).
    // Allocation rows FK the application transactions, so they go first.
    await tenantScopedTable(trx, tenant, 'credit_allocations')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      .delete();

    await tenantScopedTable(trx, tenant, 'transactions')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      // Exclude types already handled (payment, payment_reversal, credit_issuance...)
      .whereNotIn('type', ['payment', 'payment_reversal', 'credit_issuance_from_negative_invoice'])
      .delete();

    // 7. Delete join records
    await tenantScopedTable(trx, tenant, 'invoice_time_entries')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      .delete();

    await tenantScopedTable(trx, tenant, 'invoice_usage_records')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      .delete();

    if (hasLinkedRecurringServicePeriods) {
      await releaseRecurringServicePeriodInvoiceLinkageForInvoice(
        trx,
        tenant,
        invoiceId,
        now,
      );
    }

    // 8. Delete invoice items
    deletedItemIds = await tenantScopedTable(trx, tenant, 'invoice_charges')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      .pluck('item_id');

    await tenantScopedTable(trx, tenant, 'invoice_charges')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      .delete();

    // 9. Delete invoice annotations (internal/external notes)
    deletedAnnotationIds = await tenantScopedTable(trx, tenant, 'invoice_annotations')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      .pluck('annotation_id');

    await tenantScopedTable(trx, tenant, 'invoice_annotations')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      .delete();

    // 10. Nullify invoice_id in payment_webhook_events
    const hasPaymentWebhookEvents = await trx.schema.hasTable('payment_webhook_events');
    if (hasPaymentWebhookEvents) {
      await tenantScopedTable(trx, tenant, 'payment_webhook_events')
        .where({ invoice_id: invoiceId })
        .update({ invoice_id: null });
    }

    // 10b. quotes.converted_invoice_id is NO ACTION on Citus (SET NULL only on
    // plain Postgres), so the link must be released explicitly before the
    // invoice row goes.
    await releaseQuoteConversionForDeletedInvoice(trx, tenant, invoiceId, userId);

    // 10c. Clean up any draft marketplace licence evidence snapshot before
    // deleting the invoice row so restrictive composite FKs do not block
    // editable draft deletion (inert on CE builds and unbound invoices).
    await deleteDraftInvoiceMarketplaceEvidenceSnapshotBridge(trx, tenant, invoiceId);

    // 10d. For a provider invoice, queue a self-contained void (finalized) or
    // cancel queued work (draft) before deleting the invoice row, which
    // cascades tax_provider_documents.
    if (isTaxProviderInvoice(invoice)) {
      await handleDeletedTaxProviderInvoice(trx, tenant, invoice);
    }

    // 11. Delete invoice record
    await tenantScopedTable(trx, tenant, 'invoices')
      .where({
        invoice_id: invoiceId,
        tenant
      })
      .delete();
    deletedInvoice = true;

    // Audit row commits atomically with the delete; a failed audit rolls it back.
    await writeInvoiceAudit(trx, tenant, 'invoice_deleted', {
      invoiceId,
      userId,
      invoiceNumber: invoice.invoice_number ?? null,
      before: { status: invoice.status ?? null, finalized_at: invoice.finalized_at ?? null },
      after: { status: null, finalized_at: null },
      extraDetails: options.auditDetails,
    });

    // Caller-supplied work (e.g. the REST audit row) commits atomically with the delete.
    if (options.onBeforeCommit) {
      await options.onBeforeCommit(trx);
    }

     // TODO: Recalculate client balance after all deletions/reversals
  });

  for (const event of voidedCreditNotes) {
    await publishWorkflowEvent({
      eventType: 'CREDIT_NOTE_VOIDED',
      payload: buildCreditNoteVoidedPayload({
        creditNoteId: event.creditNoteId,
        voidedByUserId: event.voidedByUserId,
        voidedAt: event.voidedAt,
        reason: event.reason,
      }),
      ctx: {
        tenantId: tenant,
        occurredAt: event.voidedAt,
        actor: { actorType: 'USER', actorUserId: event.voidedByUserId },
      },
      idempotencyKey: `credit_note_voided:${event.creditNoteId}:${invoiceId}`,
    });
  }

  if (deletedInvoice) {
    const occurredAt = new Date().toISOString();
    const ctx = {
      tenantId: tenant,
      occurredAt,
      actor: { actorType: 'USER', actorUserId: userId },
    };

    for (const itemId of deletedItemIds) {
      await publishNonCatalogWorkflowEvent({
        eventType: 'INVOICE_ITEM_DELETED',
        payload: {
          invoiceId,
          itemId,
          userId,
          timestamp: occurredAt,
        },
        ctx,
        idempotencyKey: `invoice_item_deleted:${itemId}:${occurredAt}`,
      });
    }

    for (const annotationId of deletedAnnotationIds) {
      await publishNonCatalogWorkflowEvent({
        eventType: 'INVOICE_ANNOTATION_DELETED',
        payload: {
          invoiceId,
          annotationId,
          userId,
          timestamp: occurredAt,
        },
        ctx,
        idempotencyKey: `invoice_annotation_deleted:${annotationId}:${occurredAt}`,
      });
    }

    await publishNonCatalogWorkflowEvent({
      eventType: 'INVOICE_DELETED',
      payload: {
        invoiceId,
        clientId: deletedClientId,
        userId,
        timestamp: occurredAt,
      },
      ctx,
      idempotencyKey: `invoice_deleted:${invoiceId}:${occurredAt}`,
    });
  }

  return { deleted: deletedInvoice };
}

export const hardDeleteInvoice = withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<InvoiceMutationActionResult> => {
  if (!await hasPermission(user, 'invoice', INVOICE_ACTION_CAPABILITY.hardDeleteInvoice)) {
    return permissionError('Permission denied: invoice delete required', 'msp/invoicing:errors.permissions.invoiceDelete');
  }
  const { knex } = await createTenantKnex();

  try {
    await deleteInvoiceWithKnex(knex, tenant, invoiceId, user.user_id);
  } catch (error) {
    const expectedError = toInvoiceActionError(error);
    if (expectedError) {
      return expectedError;
    }

    throw error;
  }

  return { success: true };
});

/**
 * Delete for the Drafts UI. Unlike hardDeleteInvoice (billing-cycle rollbacks),
 * this refuses anything that is not a true draft without payments, so the UI can
 * never delete a paid/finalized invoice and silently reverse its payments.
 * Refusals come back as validation messages, never as a thrown 500.
 */
export const deleteDraftInvoice = withAuth(async (
  user,
  { tenant },
  invoiceId: string
): Promise<InvoiceMutationActionResult> => {
  if (!await hasPermission(user, 'invoice', INVOICE_ACTION_CAPABILITY.deleteDraftInvoice)) {
    return permissionError('Permission denied: invoice delete required', 'msp/invoicing:errors.permissions.invoiceDelete');
  }
  const { knex } = await createTenantKnex();

  try {
    await deleteInvoiceWithKnex(knex, tenant, invoiceId, user.user_id, { requireDraft: true });
  } catch (error) {
    if (error instanceof InvoiceNotDraftError) {
      return actionError(error.message, 'msp/invoicing:errors.invoice.deleteNotDraft');
    }
    if (error instanceof InvoiceHasPaymentsError) {
      return actionError(error.message, 'msp/invoicing:errors.invoice.deleteHasPayments');
    }
    const expectedError = toInvoiceActionError(error);
    if (expectedError) {
      return expectedError;
    }

    throw error;
  }

  return { success: true };
});
