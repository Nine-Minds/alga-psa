import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { toMinorUnits } from '@alga-psa/core';
import type {
  AccountingExportAdapter,
  AccountingExternalChange,
  NormalizedExternalPaymentPayload
} from '@alga-psa/types';
import { SyncMappingLedger } from './syncMappingLedger';
import {
  recordExternalPayment,
  reverseExternalPayment,
  computeBalanceDue,
  isNonPayableInvoiceStatus
} from './recordExternalPayment';
import type { AccountingSyncCycleStats } from './accountingSync.types';
import type { SyncExceptionService } from './syncExceptions.types';
import { isNormalizedPaymentPayload, providerForAdapterType } from './normalizedChange';

/**
 * Applies external Payment changes (create/edit/delete) to Alga AR.
 *
 * Idempotency: one mapping-ledger row per external payment
 * (alga_entity_type 'invoice_payment'); an unchanged sync token is a no-op,
 * which also absorbs the cursor overlap window and our own pushed payments.
 * Edits are reversed-and-reapplied from current allocations inside one
 * transaction; deletions reverse all recorded allocations.
 */

export const PAYMENT_MAPPING_ENTITY_TYPE = 'invoice_payment';

interface PaymentAllocation {
  externalInvoiceId: string;
  invoiceId: string;
  amountCents: number;
}

interface RecordedAllocation {
  invoiceId: string;
  externalInvoiceId: string;
  amountCents: number;
  algaPaymentId: string;
}

interface PaymentTargetInvoiceRow {
  status: string;
  total_amount: number;
  credit_applied: number | null;
}

export interface PaymentApplierDeps {
  knex: Knex;
  tenantId: string;
  adapterType: string;
  targetRealm: string;
  ledger: SyncMappingLedger;
  exceptions: SyncExceptionService;
  stats: AccountingSyncCycleStats;
  /** Adapter that reported the change; when absent, legacy QBO semantics apply. */
  adapter?: AccountingExportAdapter;
  /** Payment provider recorded on AR rows (defaults from the adapter type) */
  provider?: string;
}

function toCents(value: unknown, currency: string): number {
  const amount = Number(value);
  return Number.isFinite(amount) ? toMinorUnits(amount, 'en-US', currency) : 0;
}

/** The payment's own currency (normalized payload first, raw QBO CurrencyRef otherwise). */
function paymentCurrency(change: AccountingExternalChange): string | undefined {
  const normalized = isNormalizedPaymentPayload(change.normalized) ? change.normalized : null;
  if (normalized) {
    return normalized.currency;
  }
  const ref = (change.payload as any)?.CurrencyRef?.value;
  return typeof ref === 'string' ? String(ref) : undefined;
}

function paymentReference(payload: Record<string, any> | undefined, externalId: string): string {
  const ref = payload?.PaymentRefNum;
  return typeof ref === 'string' && ref.trim().length > 0 ? ref.trim() : externalId;
}

/** Reference for a change: provider-neutral when normalized, else legacy QBO. */
function changeReference(change: AccountingExternalChange): string {
  const normalized = isNormalizedPaymentPayload(change.normalized) ? change.normalized : null;
  return normalized ? normalized.reference : paymentReference(change.payload, change.externalId);
}

/** QBO's TxnDate is the bookkeeping date. Stamping "now" instead shifts every
 *  payment that syncs across a month boundary into the wrong period. */
function paymentTxnDate(payload: Record<string, any> | undefined): Date | undefined {
  const raw = payload?.TxnDate;
  if (typeof raw !== 'string' || !raw) {
    return undefined;
  }
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** A Payment carrying CreditMemo-linked lines is a credit application, not
 *  cash — label it honestly so AR readers can tell the two apart. */
function isCreditApplicationPayment(payload: Record<string, any> | undefined): boolean {
  const lines = Array.isArray(payload?.Line) ? payload!.Line : [];
  return lines.some(
    (line: any) =>
      Array.isArray(line?.LinkedTxn) && line.LinkedTxn.some((txn: any) => txn?.TxnType === 'CreditMemo')
  );
}

async function resolveAllocations(
  deps: PaymentApplierDeps,
  change: AccountingExternalChange
): Promise<{ allocations: PaymentAllocation[]; unmappedExternalIds: string[] }> {
  const normalized = isNormalizedPaymentPayload(change.normalized) ? change.normalized : null;

  if (normalized) {
    const allocations: PaymentAllocation[] = [];
    const unmappedExternalIds: string[] = [];

    for (const allocation of normalized.allocations) {
      const invoiceMapping = await deps.ledger.findByExternalId(
        'invoice',
        allocation.externalInvoiceId,
        deps.targetRealm
      );
      if (!invoiceMapping) {
        unmappedExternalIds.push(allocation.externalInvoiceId);
        continue;
      }
      allocations.push({
        externalInvoiceId: allocation.externalInvoiceId,
        invoiceId: invoiceMapping.alga_entity_id,
        amountCents: allocation.amountCents
      });
    }

    return { allocations, unmappedExternalIds };
  }

  const lines = Array.isArray(change.payload?.Line) ? (change.payload!.Line as any[]) : [];
  const allocations: PaymentAllocation[] = [];
  const unmappedExternalIds: string[] = [];
  const currency = paymentCurrency(change) ?? 'USD';

  for (const line of lines) {
    const linkedTxns = Array.isArray(line?.LinkedTxn) ? line.LinkedTxn : [];
    const invoiceTxn = linkedTxns.find((txn: any) => txn?.TxnType === 'Invoice' && txn?.TxnId);
    if (!invoiceTxn) {
      continue; // CreditMemo application lines etc. are not slice-1 payment allocations
    }

    const amountCents = toCents(line.Amount, currency);
    if (amountCents <= 0) {
      continue;
    }

    const externalInvoiceId = String(invoiceTxn.TxnId);
    const invoiceMapping = await deps.ledger.findByExternalId('invoice', externalInvoiceId, deps.targetRealm);
    if (!invoiceMapping) {
      unmappedExternalIds.push(externalInvoiceId);
      continue;
    }

    allocations.push({
      externalInvoiceId,
      invoiceId: invoiceMapping.alga_entity_id,
      amountCents
    });
  }

  return { allocations, unmappedExternalIds };
}

/** Rolls the change back; the caller records it instead of blocking the cursor. */
class LinkedPaymentReversalRefused extends Error {
  constructor(readonly allocation: RecordedAllocation, message: string) {
    super(message);
  }
}

async function recordRefusedReversal(
  deps: PaymentApplierDeps,
  change: AccountingExternalChange,
  refusal: LinkedPaymentReversalRefused
): Promise<void> {
  const providerLabel = providerForAdapterType(deps.adapterType) === 'xero' ? 'Xero' : 'QuickBooks';
  deps.stats.paymentsSkipped += 1;
  const result = await deps.exceptions.createOrUpdate({
    type: 'accounting_sync_unmapped_payment',
    entityType: 'external_payment',
    entityId: change.externalId,
    title: `${providerLabel} changed a payment linked to an AlgaPay refund`,
    context: {
      external_payment_id: change.externalId,
      reason: 'linked_adjustment_payment',
      detail: refusal.message,
      alga_invoice_id: refusal.allocation.invoiceId,
      alga_payment_id: refusal.allocation.algaPaymentId,
      realm: deps.targetRealm
    }
  });
  if (result.created) {
    deps.stats.exceptionsCreated += 1;
  }
  logger.warn('[accountingSync] Refused to reverse a payment linked to an AlgaPay adjustment', {
    tenantId: deps.tenantId,
    externalPaymentId: change.externalId,
    invoiceId: refusal.allocation.invoiceId
  });
}

async function reverseRecordedAllocations(
  trx: Knex,
  deps: PaymentApplierDeps,
  recorded: RecordedAllocation[],
  externalPaymentId: string,
  reason: string
): Promise<void> {
  const provider = deps.provider ?? providerForAdapterType(deps.adapterType);
  for (const allocation of recorded) {
    const result = await reverseExternalPayment(trx, deps.tenantId, {
      invoiceId: allocation.invoiceId,
      amount: allocation.amountCents,
      provider,
      referenceNumber: `reversal:${externalPaymentId}`,
      notes: reason,
      transactionMetadata: {
        external_payment_id: externalPaymentId,
        reversed_payment_row: allocation.algaPaymentId,
        realm: deps.targetRealm
      }
    });
    if (result.errorCode === 'linked_adjustment_payment') {
      throw new LinkedPaymentReversalRefused(allocation, result.error ?? 'Linked payment');
    }
    if (!result.success) {
      throw new Error(`Failed to reverse payment allocation for invoice ${allocation.invoiceId}: ${result.error}`);
    }
  }
}

async function applyAllocations(
  trx: Knex,
  deps: PaymentApplierDeps,
  change: AccountingExternalChange,
  allocations: PaymentAllocation[]
): Promise<RecordedAllocation[]> {
  const provider = deps.provider ?? providerForAdapterType(deps.adapterType);
  const normalized = isNormalizedPaymentPayload(change.normalized) ? change.normalized : null;
  const reference = normalized
    ? normalized.reference
    : paymentReference(change.payload, change.externalId);
  const currency = paymentCurrency(change);
  const txnDate = normalized?.txnDate
    ? new Date(normalized.txnDate)
    : paymentTxnDate(change.payload);
  const currencyOrDateLessTxn = txnDate && !Number.isNaN(txnDate.getTime()) ? txnDate : undefined;
  const creditApplication = normalized
    ? normalized.isCreditApplication
    : isCreditApplicationPayment(change.payload);
  const providerLabel = provider === 'xero' ? 'Xero' : 'QuickBooks';

  const recorded: RecordedAllocation[] = [];
  for (const allocation of allocations) {
    const result = await recordExternalPayment(trx, deps.tenantId, {
      invoiceId: allocation.invoiceId,
      amount: allocation.amountCents,
      provider,
      referenceNumber: reference,
      source: 'accounting_sync',
      currency,
      paymentDate: currencyOrDateLessTxn,
      notes: creditApplication
        ? `${providerLabel} credit applied ${reference}`
        : `${providerLabel} payment ${reference}`,
      transactionMetadata: {
        external_payment_id: change.externalId,
        provider,
        provider_kind: creditApplication ? 'credit_application' : 'payment',
        ...(creditApplication ? { qbo_payment_kind: 'credit_application' } : { qbo_payment_kind: 'payment' }),
        ...(currencyOrDateLessTxn ? { qbo_txn_date: currencyOrDateLessTxn.toISOString().slice(0, 10) } : {}),
        ...(normalized?.providerMetadata ?? {}),
        realm: deps.targetRealm
      }
    });

    if (!result.success || !result.paymentId) {
      throw new Error(
        `Failed to apply payment allocation for invoice ${allocation.invoiceId}: ${result.error ?? 'unknown error'}`
      );
    }

    recorded.push({
      invoiceId: allocation.invoiceId,
      externalInvoiceId: allocation.externalInvoiceId,
      amountCents: allocation.amountCents,
      algaPaymentId: result.paymentId
    });
  }

  return recorded;
}

const QBO_PAYMENT_REF_TRUNCATION_LEN = 21;

function allocationsMatchRecorded(
  incoming: PaymentAllocation[],
  recorded: RecordedAllocation[],
): boolean {
  if (incoming.length === 0 || incoming.length !== recorded.length) return false;
  const byInvoice = new Map<string, number>();
  for (const r of recorded) {
    byInvoice.set(r.invoiceId, (byInvoice.get(r.invoiceId) ?? 0) + r.amountCents);
  }
  const incomingByInvoice = new Map<string, number>();
  for (const a of incoming) {
    incomingByInvoice.set(a.invoiceId, (incomingByInvoice.get(a.invoiceId) ?? 0) + a.amountCents);
  }
  if (byInvoice.size !== incomingByInvoice.size) return false;
  for (const [invoiceId, cents] of incomingByInvoice.entries()) {
    if (byInvoice.get(invoiceId) !== cents) return false;
  }
  return true;
}

function referencesMatchAlgaPayPayment(
  incomingRef: string,
  row: { reference_number?: string | null; metadata?: Record<string, unknown> | null },
): boolean {
  const target = incomingRef.trim();
  if (!target) return false;
  const candidates: string[] = [];
  if (typeof row.reference_number === 'string' && row.reference_number.trim()) {
    candidates.push(row.reference_number.trim());
  }
  const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : null;
  if (typeof meta?.algapay_transaction_id === 'string' && meta.algapay_transaction_id.trim()) {
    candidates.push(meta.algapay_transaction_id.trim());
  }
  if (typeof meta?.algapay_payment_id === 'string' && meta.algapay_payment_id.trim()) {
    candidates.push(meta.algapay_payment_id.trim());
  }
  for (const candidate of candidates) {
    if (candidate === target) return true;
    if (candidate.length > QBO_PAYMENT_REF_TRUNCATION_LEN && candidate.slice(0, QBO_PAYMENT_REF_TRUNCATION_LEN) === target) {
      return true;
    }
  }
  return false;
}

/**
 * Recognizes an unmapped QBO/Xero CDC echo of an already-recorded AlgaPay payment
 * (including QBO's 21-char `PaymentRefNum` truncation) so we absorb it cleanly
 * without double-posting AR or triggering a false over-application exception.
 */
async function matchExistingAlgaPayAllocations(
  deps: PaymentApplierDeps,
  allocations: PaymentAllocation[],
  incomingRef: string,
): Promise<RecordedAllocation[] | null> {
  if (!incomingRef.trim() || allocations.length === 0) return null;
  try {
    const matched: RecordedAllocation[] = [];
    for (const allocation of allocations) {
      const rows = await tenantDb(deps.knex, deps.tenantId)
        .table('invoice_payments')
        .where({ invoice_id: allocation.invoiceId, payment_method: 'algapay' })
        .select('payment_id', 'amount', 'reference_number', 'status', 'metadata');
      const hit = (rows ?? []).find(
        (row: any) =>
          Number(row?.amount ?? 0) === allocation.amountCents &&
          row?.status !== 'reversed' &&
          referencesMatchAlgaPayPayment(incomingRef, row),
      );
      if (!hit?.payment_id) {
        return null;
      }
      matched.push({
        invoiceId: allocation.invoiceId,
        externalInvoiceId: allocation.externalInvoiceId,
        amountCents: allocation.amountCents,
        algaPaymentId: String(hit.payment_id),
      });
    }
    return matched;
  } catch {
    return null;
  }
}

/**
 * Our own repayment correction relinks part of a recorded payment from its
 * invoice to a correcting entry. The books already hold that reversal, so the
 * change is absorbed only when the remaining allocations plus the verified
 * corrections equal exactly what was recorded, with the same payment total.
 */
async function isOwnRelink(
  deps: PaymentApplierDeps,
  change: AccountingExternalChange,
  allocations: PaymentAllocation[],
  existing: { alga_entity_id: string; metadata?: Record<string, any> | null },
): Promise<boolean> {
  const normalized = isNormalizedPaymentPayload(change.normalized) ? change.normalized : null;
  if (!normalized?.correctionAllocations?.length) return false;
  // Restored per invoice: a partial relink splits one recorded allocation in two.
  const restored = new Map(allocations.map(allocation => [allocation.invoiceId, { ...allocation, amountCents: 0 }]));
  for (const allocation of allocations) restored.get(allocation.invoiceId)!.amountCents += allocation.amountCents;
  for (const correction of normalized.correctionAllocations) {
    const mapping = await deps.ledger.findByExternalId('invoice', correction.externalInvoiceId, deps.targetRealm);
    if (!mapping) return false;
    restored.set(mapping.alga_entity_id, {
      externalInvoiceId: correction.externalInvoiceId,
      invoiceId: mapping.alga_entity_id,
      amountCents: (restored.get(mapping.alga_entity_id)?.amountCents ?? 0) + correction.amountCents
    });
  }
  let recorded: RecordedAllocation[] = existing.metadata?.allocations ?? [];
  if (!recorded.length) {
    // A mapping saved without allocations still names the local payment.
    const row = await tenantDb(deps.knex, deps.tenantId).table('invoice_payments')
      .where({ payment_id: existing.alga_entity_id }).first('invoice_id', 'amount');
    if (!row) return false;
    recorded = [{ invoiceId: row.invoice_id as string, externalInvoiceId: '', amountCents: Number(row.amount),
      algaPaymentId: existing.alga_entity_id }];
  }
  const total = recorded.reduce((sum, allocation) => sum + allocation.amountCents, 0) +
    Number(existing.metadata?.unapplied_cents ?? 0);
  return normalized.totalCents === total && allocationsMatchRecorded([...restored.values()], recorded);
}

async function loadTargetInvoices(
  deps: PaymentApplierDeps,
  allocations: PaymentAllocation[]
): Promise<Map<string, PaymentTargetInvoiceRow>> {
  const rows = new Map<string, PaymentTargetInvoiceRow>();
  const invoiceIds = [...new Set(allocations.map((allocation) => allocation.invoiceId))];

  for (const invoiceId of invoiceIds) {
    const invoiceRow = await tenantDb(deps.knex, deps.tenantId).table('invoices')
      .where({ invoice_id: invoiceId })
      .select('status', 'total_amount', 'credit_applied')
      .first<PaymentTargetInvoiceRow | undefined>();

    if (invoiceRow) {
      rows.set(invoiceId, invoiceRow);
    }
  }

  return rows;
}

export async function applyExternalPaymentChange(
  deps: PaymentApplierDeps,
  change: AccountingExternalChange
): Promise<void> {
  const providerLabel = providerForAdapterType(deps.adapterType) === 'xero' ? 'Xero' : 'QuickBooks';
  // Zero-dollar payments we pushed to link CreditMemo→Invoice echo back through
  // CDC as ordinary payments — the credit is already reflected on the invoice
  // via credit_applied, so applying them as AR would double-count.
  const creditApplicationEcho = await deps.ledger.findByExternalId(
    'credit_application',
    change.externalId,
    deps.targetRealm
  );
  if (creditApplicationEcho) {
    deps.stats.paymentsSkipped += 1;
    return;
  }

  const existing = await deps.ledger.findByExternalId(
    PAYMENT_MAPPING_ENTITY_TYPE,
    change.externalId,
    deps.targetRealm
  );

  // Deletion: reverse everything we recorded for this payment.
  if (change.deleted) {
    if (!existing || existing.metadata?.deleted) {
      deps.stats.paymentsSkipped += 1;
      return;
    }

    const recorded: RecordedAllocation[] = existing.metadata?.allocations ?? [];
    try {
      await deps.knex.transaction(async (trx) => {
        await reverseRecordedAllocations(trx, deps, recorded, change.externalId, `Payment deleted in ${providerLabel}`);
        await deps.ledger.withKnex(trx).update(existing.id, {
          syncStatus: 'reversed',
          metadata: { ...(existing.metadata ?? {}), deleted: true, reversed_at: new Date().toISOString() },
          touchSyncedAt: true
        });
      });
    } catch (error) {
      if (!(error instanceof LinkedPaymentReversalRefused)) throw error;
      await recordRefusedReversal(deps, change, error);
      return;
    }

    deps.stats.paymentsReversed += 1;
    logger.info('[accountingSync] Reversed deleted external payment', {
      tenantId: deps.tenantId,
      externalPaymentId: change.externalId,
      allocations: recorded.length
    });
    return;
  }

  // Unchanged sync token: idempotent no-op (overlap window, echo suppression).
  if (existing && !existing.metadata?.deleted && existing.metadata?.sync_token === change.syncToken) {
    deps.stats.paymentsSkipped += 1;
    return;
  }

  // Reversed in AlgaPSA only: the mapping was tombstoned deliberately, so the
  // live lookup above finds nothing and this payment would otherwise land all
  // over again on the next cycle — exactly the money the operator reversed.
  // Skip it and file the disagreement rather than silently re-applying it.
  if (!existing) {
    const unlinked = await deps.ledger.findTombstonedByExternalId(
      PAYMENT_MAPPING_ENTITY_TYPE,
      change.externalId,
      deps.targetRealm
    );
    const locallyReversed = unlinked.find((row) => row.metadata?.locally_reversed);
    if (locallyReversed) {
      deps.stats.paymentsSkipped += 1;
      const result = await deps.exceptions.createOrUpdate({
        type: 'accounting_sync_unmapped_payment',
        entityType: 'external_payment',
        entityId: change.externalId,
        title: `${providerLabel} payment was reversed in AlgaPSA only`,
        context: {
          external_payment_id: change.externalId,
          reference: changeReference(change),
          reason: 'locally_reversed',
          alga_payment_id: locallyReversed.alga_entity_id,
          locally_reversed_at: locallyReversed.metadata?.locally_reversed_at ?? null,
          locally_reversed_by: locallyReversed.metadata?.locally_reversed_by ?? null,
          realm: deps.targetRealm
        }
      });
      if (result.created) {
        deps.stats.exceptionsCreated += 1;
      }
      logger.info('[accountingSync] Skipped a payment reversed in AlgaPSA only', {
        tenantId: deps.tenantId,
        externalPaymentId: change.externalId
      });
      return;
    }
  }

  const { allocations, unmappedExternalIds } = await resolveAllocations(deps, change);

  if (unmappedExternalIds.length > 0) {
    // Apply nothing: partial application would leave the books half-agreed.
    deps.stats.unmappedIgnored += 1;
    const result = await deps.exceptions.createOrUpdate({
      type: 'accounting_sync_unmapped_payment',
      entityType: 'external_payment',
      entityId: change.externalId,
      title: `${providerLabel} payment references an unknown invoice`,
      context: {
        external_payment_id: change.externalId,
        reference: changeReference(change),
        unmapped_external_invoice_ids: unmappedExternalIds,
        total_amount: (change.payload as any)?.TotalAmt ?? null,
        realm: deps.targetRealm
      }
    });
    if (result.created) {
      deps.stats.exceptionsCreated += 1;
    }
    return;
  }

  if (existing && !existing.metadata?.deleted && await isOwnRelink(deps, change, allocations, existing)) {
    await deps.ledger.update(existing.id, {
      syncStatus: 'synced',
      metadata: { ...(existing.metadata ?? {}), sync_token: change.syncToken ?? existing.metadata?.sync_token ?? null },
      touchSyncedAt: true,
    });
    deps.stats.paymentsSkipped += 1;
    logger.info('[accountingSync] Absorbed the echo of an AlgaPay repayment correction', {
      tenantId: deps.tenantId,
      externalPaymentId: change.externalId,
    });
    return;
  }

  if (allocations.length === 0) {
    deps.stats.paymentsSkipped += 1;
    return;
  }

  // AlgaPay-origin pushed payment echo hardening: if QBO/Xero bumps `SyncToken`
  // (e.g. deposit/reconciliation touch) without changing allocations, absorb the
  // echo without reversing and re-applying an AlgaPay payment as QBO/Xero AR.
  if (
    existing &&
    !existing.metadata?.deleted &&
    existing.metadata?.pushed === true &&
    existing.metadata?.origin === 'algapay'
  ) {
    const prevAllocs: RecordedAllocation[] = existing.metadata?.allocations ?? [];
    if (allocationsMatchRecorded(allocations, prevAllocs)) {
      await deps.ledger.update(existing.id, {
        syncStatus: 'synced',
        metadata: {
          ...(existing.metadata ?? {}),
          sync_token: change.syncToken ?? existing.metadata?.sync_token ?? null,
        },
        touchSyncedAt: true,
      });
      deps.stats.paymentsSkipped += 1;
      logger.info('[accountingSync] Absorbed SyncToken echo for pushed AlgaPay payment', {
        tenantId: deps.tenantId,
        externalPaymentId: change.externalId,
      });
      return;
    }
  }

  // Unmapped AlgaPay echo hardening: when an echoed QBO/Xero payment carries an
  // AlgaPay reference (full or 21-char truncated) matching an existing AlgaPay
  // `invoice_payments` row with the same amount, link the mapping and skip.
  if (!existing) {
    const incomingRef = changeReference(change);
    const matchedAlgaPay = await matchExistingAlgaPayAllocations(deps, allocations, incomingRef);
    if (matchedAlgaPay && matchedAlgaPay.length > 0) {
      await deps.ledger.insert({
        algaEntityType: PAYMENT_MAPPING_ENTITY_TYPE,
        algaEntityId: matchedAlgaPay[0].algaPaymentId,
        externalEntityId: change.externalId,
        targetRealm: deps.targetRealm,
        syncStatus: 'synced',
        metadata: {
          sync_token: change.syncToken ?? null,
          allocations: matchedAlgaPay,
          pushed: true,
          origin: 'algapay',
          reference: incomingRef,
        },
      });
      deps.stats.paymentsSkipped += 1;
      logger.info('[accountingSync] Absorbed reference-matched echo for existing AlgaPay payment', {
        tenantId: deps.tenantId,
        externalPaymentId: change.externalId,
      });
      return;
    }
  }

  const targetInvoices = await loadTargetInvoices(deps, allocations);
  const nonPayableTargets = allocations
    .map((allocation) => ({
      allocation,
      invoice: targetInvoices.get(allocation.invoiceId)
    }))
    .filter(({ invoice }) => isNonPayableInvoiceStatus(invoice?.status));

  if (nonPayableTargets.length > 0) {
    // Apply nothing: a payment linked to a voided/draft/cancelled invoice is an
    // operator-facing sync exception, not a cursor-blocking applier failure.
    deps.stats.paymentsSkipped += 1;
    const result = await deps.exceptions.createOrUpdate({
      type: 'accounting_sync_unmapped_payment',
      entityType: 'external_payment',
      entityId: change.externalId,
      title: `${providerLabel} payment targets a non-payable invoice`,
      context: {
        external_payment_id: change.externalId,
        reference: changeReference(change),
        reason: 'targets_non_payable_invoice',
        targets: nonPayableTargets.map(({ allocation, invoice }) => ({
          alga_invoice_id: allocation.invoiceId,
          external_invoice_id: allocation.externalInvoiceId,
          invoice_status: invoice?.status ?? null
        })),
        total_amount: (change.payload as any)?.TotalAmt ?? null,
        realm: deps.targetRealm
      }
    });
    if (result.created) {
      deps.stats.exceptionsCreated += 1;
    }
    logger.info('[accountingSync] Skipped payment for non-payable invoice', {
      tenantId: deps.tenantId,
      externalPaymentId: change.externalId,
      invoiceIds: nonPayableTargets.map(({ allocation }) => allocation.invoiceId)
    });
    return;
  }

  // ── Double-entry guard (§7) ─────────────────────────────────────────────
  // When a NEW external payment targets an invoice that Alga already shows as
  // fully settled, flag it as an over-application drift exception rather than
  // applying it. This detects the "bookkeeper manually re-keyed a Stripe payment
  // in QBO" scenario. Only applies to brand-new payments (no existing mapping);
  // edits to existing mappings go through the reverse-and-reapply path normally.
  if (!existing) {
    for (const allocation of allocations) {
      const invoiceRow = targetInvoices.get(allocation.invoiceId);

      if (!invoiceRow) {
        continue; // Invoice disappeared — let the normal path handle it
      }

      const isFullySettled =
        invoiceRow.status === 'paid' ||
        (() => {
          // Also check computeBalanceDue with only the recorded payments,
          // to catch cases where status hasn't been flushed yet.
          // We only want to know if total_amount minus credits is already <= 0
          // using the stored status as the primary signal (avoids a second sum query).
          return false; // primary check is status === 'paid'; secondary check below
        })();

      // Secondary balance check: compute from what we know without a sum query.
      // If the invoice has credit_applied >= total_amount it is also settled.
      const secondarySettled = computeBalanceDue({
        totalAmount: Number(invoiceRow.total_amount),
        creditApplied: Number(invoiceRow.credit_applied ?? 0),
        totalPaid: 0 // Only checking credit coverage; payment coverage checked via status
      }) <= 0;

      if (isFullySettled || secondarySettled) {
        deps.stats.paymentsSkipped += 1;
        const result = await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_unmapped_payment',
          entityType: 'external_payment',
          entityId: change.externalId,
          title: `${providerLabel} payment targets an already-settled invoice`,
          context: {
            external_payment_id: change.externalId,
            reference: changeReference(change),
            alga_invoice_id: allocation.invoiceId,
            invoice_status: invoiceRow.status,
            reason: 'over_application',
            realm: deps.targetRealm
          }
        });
        if (result.created) {
          deps.stats.exceptionsCreated += 1;
        }
        logger.info('[accountingSync] Over-application guard: skipped payment for settled invoice', {
          tenantId: deps.tenantId,
          externalPaymentId: change.externalId,
          invoiceId: allocation.invoiceId
        });
        return;
      }
    }
  }

  const previousAllocations: RecordedAllocation[] =
    existing && !existing.metadata?.deleted ? existing.metadata?.allocations ?? [] : [];

  try {
    await deps.knex.transaction(async (trx) => {
      if (previousAllocations.length > 0) {
        await reverseRecordedAllocations(
          trx,
          deps,
          previousAllocations,
          change.externalId,
          `Payment changed in ${providerLabel} — reapplying current allocations`
        );
      }

      const recorded = await applyAllocations(trx, deps, change, allocations);

      const metadata = {
        sync_token: change.syncToken ?? null,
        allocations: recorded,
        total_cents: recorded.reduce((sum, allocation) => sum + allocation.amountCents, 0),
        unapplied_cents: toCents((change.payload as any)?.UnappliedAmt, paymentCurrency(change) ?? 'USD'),
        reference: changeReference(change),
        ...((isNormalizedPaymentPayload(change.normalized) ? change.normalized.providerMetadata : undefined) ?? {})
      };

      const trxLedger = deps.ledger.withKnex(trx);
      if (existing) {
        await trxLedger.update(existing.id, { syncStatus: 'synced', metadata, touchSyncedAt: true });
      } else {
        await trxLedger.insert({
          algaEntityType: PAYMENT_MAPPING_ENTITY_TYPE,
          algaEntityId: recorded[0].algaPaymentId,
          externalEntityId: change.externalId,
          targetRealm: deps.targetRealm,
          syncStatus: 'synced',
          metadata
        });
      }
    });
  } catch (error) {
    if (!(error instanceof LinkedPaymentReversalRefused)) throw error;
    await recordRefusedReversal(deps, change, error);
    return;
  }

  if (previousAllocations.length > 0) {
    deps.stats.paymentsReversed += 1;
  }
  deps.stats.paymentsApplied += 1;

  logger.info('[accountingSync] Applied external payment', {
    tenantId: deps.tenantId,
    externalPaymentId: change.externalId,
    allocations: allocations.length,
    reapplied: previousAllocations.length > 0
  });
}
