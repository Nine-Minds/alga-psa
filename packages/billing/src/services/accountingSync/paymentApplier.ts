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
import type { SyncExceptionService, SyncExceptionUnmappedInvoiceRef } from './syncExceptions.types';
import { buildAccountingSettingsHref } from './syncExceptionService';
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
  invoice_number?: string | null;
  client_id?: string | null;
  currency_code?: string | null;
  status: string;
  total_amount: number;
  credit_applied: number | null;
}

interface ResolvedPaymentContextInfo {
  algaClientId: string | null;
  clientName: string | null;
  providerCustomerName: string | null;
  algaInvoiceNumber: string | null;
  currencyCode: string | null;
  amountCents: number | null;
  occurredAt: string;
  paymentReference: string | null;
}

export interface PaymentApplierDeps {
  knex: Knex;
  tenantId: string;
  adapterType: string;
  targetRealm: string;
  organisationName?: string | null;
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

/** Explicit payment reference (excluding fallback to externalId) for structured display. */
function explicitPaymentReference(change: AccountingExternalChange): string | null {
  const normalized = isNormalizedPaymentPayload(change.normalized) ? change.normalized : null;
  if (normalized) {
    const trimmed = normalized.reference?.trim();
    return trimmed && trimmed !== change.externalId ? trimmed : null;
  }
  const raw = (change.payload as any)?.PaymentRefNum ?? (change.payload as any)?.Reference;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

function paymentOccurredAt(change: AccountingExternalChange): string {
  const normalized = isNormalizedPaymentPayload(change.normalized) ? change.normalized : null;
  const candidate =
    normalized?.txnDate ??
    (typeof (change.payload as any)?.TxnDate === 'string' ? String((change.payload as any).TxnDate) : undefined) ??
    change.updatedAt;
  if (candidate) {
    const parsed = new Date(candidate);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return new Date().toISOString();
}

function paymentAmountCents(change: AccountingExternalChange, fallbackCents?: number): number | null {
  const normalized = isNormalizedPaymentPayload(change.normalized) ? change.normalized : null;
  if (typeof normalized?.totalCents === 'number' && Number.isFinite(normalized.totalCents)) {
    return normalized.totalCents;
  }
  const rawTotal = (change.payload as any)?.TotalAmt ?? (change.payload as any)?.Amount;
  if (rawTotal !== undefined && rawTotal !== null && Number.isFinite(Number(rawTotal))) {
    return toCents(rawTotal, paymentCurrency(change) ?? 'USD');
  }
  if (typeof fallbackCents === 'number' && Number.isFinite(fallbackCents) && fallbackCents > 0) {
    return fallbackCents;
  }
  return null;
}

async function resolveClientInfoForPayment(
  deps: PaymentApplierDeps,
  change: AccountingExternalChange,
  knownInvoiceId?: string | null,
): Promise<ResolvedPaymentContextInfo> {
  const normalized = isNormalizedPaymentPayload(change.normalized) ? change.normalized : null;
  const payload = change.payload as Record<string, any> | undefined;
  const customerExternalId =
    normalized?.customerExternalId ??
    (payload?.CustomerRef?.value != null ? String(payload.CustomerRef.value) : null) ??
    (payload?.Invoice?.Contact?.ContactID != null ? String(payload.Invoice.Contact.ContactID) : null) ??
    (payload?.Contact?.ContactID != null ? String(payload.Contact.ContactID) : null);
  const providerCustomerName =
    normalized?.customerName ??
    (typeof payload?.CustomerRef?.name === 'string' && payload.CustomerRef.name.trim() ? payload.CustomerRef.name.trim() : null) ??
    (typeof payload?.Invoice?.Contact?.Name === 'string' && payload.Invoice.Contact.Name.trim() ? payload.Invoice.Contact.Name.trim() : null) ??
    (typeof payload?.Contact?.Name === 'string' && payload.Contact.Name.trim() ? payload.Contact.Name.trim() : null);

  let algaClientId: string | null = null;
  let clientName: string | null = null;
  let algaInvoiceNumber: string | null = null;
  let invoiceCurrency: string | null = null;

  if (knownInvoiceId) {
    try {
      const inv = await tenantDb(deps.knex, deps.tenantId)
        .table('invoices')
        .where({ invoice_id: knownInvoiceId })
        .select('invoice_number', 'client_id', 'currency_code')
        .first<{ invoice_number?: string | null; client_id?: string | null; currency_code?: string | null } | undefined>();
      if (inv) {
        algaInvoiceNumber = inv.invoice_number ?? null;
        algaClientId = inv.client_id ?? null;
        invoiceCurrency = inv.currency_code ?? null;
      }
    } catch {
      // Best-effort lookup in mocked unit-test environments
    }
  }

  if (!algaClientId && customerExternalId) {
    try {
      const clientMapping = await deps.ledger.findByExternalId('client', customerExternalId, deps.targetRealm);
      if (clientMapping?.alga_entity_id) {
        algaClientId = clientMapping.alga_entity_id;
      }
    } catch {
      // Best-effort lookup
    }
  }

  if (algaClientId) {
    try {
      const client = await tenantDb(deps.knex, deps.tenantId)
        .table('clients')
        .where({ client_id: algaClientId })
        .select('client_name')
        .first<{ client_name?: string | null } | undefined>();
      clientName = client?.client_name ?? null;
    } catch {
      // Best-effort lookup
    }
  }

  return {
    algaClientId,
    clientName,
    providerCustomerName,
    algaInvoiceNumber,
    currencyCode: paymentCurrency(change) ?? invoiceCurrency ?? null,
    amountCents: paymentAmountCents(change),
    occurredAt: paymentOccurredAt(change),
    paymentReference: explicitPaymentReference(change),
  };
}

interface UnmappedInvoiceItem {
  externalInvoiceId: string;
  externalInvoiceNumber: string | null;
  amountCents: number;
}

async function resolveAllocations(
  deps: PaymentApplierDeps,
  change: AccountingExternalChange
): Promise<{
  allocations: PaymentAllocation[];
  unmappedExternalIds: string[];
  unmappedInvoices: UnmappedInvoiceItem[];
}> {
  const normalized = isNormalizedPaymentPayload(change.normalized) ? change.normalized : null;

  if (normalized) {
    const allocations: PaymentAllocation[] = [];
    const unmappedExternalIds: string[] = [];
    const unmappedInvoices: UnmappedInvoiceItem[] = [];

    for (const allocation of normalized.allocations) {
      const invoiceMapping = await deps.ledger.findByExternalId(
        'invoice',
        allocation.externalInvoiceId,
        deps.targetRealm
      );
      if (!invoiceMapping) {
        unmappedExternalIds.push(allocation.externalInvoiceId);
        unmappedInvoices.push({
          externalInvoiceId: allocation.externalInvoiceId,
          externalInvoiceNumber: allocation.externalInvoiceNumber ?? null,
          amountCents: allocation.amountCents
        });
        continue;
      }
      allocations.push({
        externalInvoiceId: allocation.externalInvoiceId,
        invoiceId: invoiceMapping.alga_entity_id,
        amountCents: allocation.amountCents
      });
    }

    return { allocations, unmappedExternalIds, unmappedInvoices };
  }

  const lines = Array.isArray(change.payload?.Line) ? (change.payload!.Line as any[]) : [];
  const allocations: PaymentAllocation[] = [];
  const unmappedExternalIds: string[] = [];
  const unmappedInvoices: UnmappedInvoiceItem[] = [];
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
    const externalInvoiceNumber =
      typeof invoiceTxn.TxnNum === 'string' && invoiceTxn.TxnNum.trim().length > 0
        ? invoiceTxn.TxnNum.trim()
        : null;
    const invoiceMapping = await deps.ledger.findByExternalId('invoice', externalInvoiceId, deps.targetRealm);
    if (!invoiceMapping) {
      unmappedExternalIds.push(externalInvoiceId);
      unmappedInvoices.push({ externalInvoiceId, externalInvoiceNumber, amountCents });
      continue;
    }

    allocations.push({
      externalInvoiceId,
      invoiceId: invoiceMapping.alga_entity_id,
      amountCents
    });
  }

  return { allocations, unmappedExternalIds, unmappedInvoices };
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
  const info = await resolveClientInfoForPayment(deps, change, refusal.allocation.invoiceId);
  deps.stats.paymentsSkipped += 1;
  const result = await deps.exceptions.createOrUpdate({
    type: 'accounting_sync_unmapped_payment',
    entityType: 'external_payment',
    entityId: change.externalId,
    title: `${providerLabel} changed a payment linked to an AlgaPay refund`,
    context: {
      adapter_type: deps.adapterType,
      provider_label: providerLabel,
      realm: deps.targetRealm,
      organisation_name: deps.organisationName ?? null,
      direction: 'inbound',
      occurred_at: info.occurredAt,
      summary_code: 'linked_adjustment_payment',
      what_happened: `${providerLabel} payment (${providerLabel} Payment ID: ${change.externalId}) was modified or deleted in ${providerLabel}, but it is linked to an AlgaPay refund or adjustment in Alga. ${refusal.message}`,
      impact: 'Alga did not reverse this payment automatically so AlgaPay settlement records stay intact.',
      next_step: `Review the linked invoice and AlgaPay adjustment in Alga, then reconcile the payment in ${providerLabel} before resolving this task.`,
      external_payment_id: change.externalId,
      payment_reference: info.paymentReference,
      external_sync_token: change.syncToken ?? null,
      external_updated_at: change.updatedAt ?? null,
      reason: 'linked_adjustment_payment',
      detail: refusal.message,
      alga_invoice_id: refusal.allocation.invoiceId,
      alga_invoice_number: info.algaInvoiceNumber,
      alga_client_id: info.algaClientId,
      client_name: info.clientName,
      provider_customer_name: info.providerCustomerName,
      alga_payment_id: refusal.allocation.algaPaymentId,
      amount_cents: info.amountCents ?? refusal.allocation.amountCents,
      currency_code: info.currencyCode,
      record_links: {
        client_href: info.algaClientId ? `/msp/clients/${encodeURIComponent(info.algaClientId)}` : null,
        invoice_href: `/msp/invoices/${encodeURIComponent(refusal.allocation.invoiceId)}`,
        settings_href: buildAccountingSettingsHref(deps.adapterType),
      }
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
      .select('invoice_number', 'client_id', 'currency_code', 'status', 'total_amount', 'credit_applied')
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
      // A previously unmapped payment was deleted in the provider: clear any open unmapped exception.
      await deps.exceptions.resolve?.('accounting_sync_unmapped_payment', 'external_payment', change.externalId, {
        adapterType: deps.adapterType,
        targetRealm: deps.targetRealm,
      });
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

    await deps.exceptions.resolve?.('accounting_sync_unmapped_payment', 'external_payment', change.externalId, {
      adapterType: deps.adapterType,
      targetRealm: deps.targetRealm,
    });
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
      const info = await resolveClientInfoForPayment(deps, change, locallyReversed.metadata?.allocations?.[0]?.invoiceId ?? null);
      deps.stats.paymentsSkipped += 1;
      const result = await deps.exceptions.createOrUpdate({
        type: 'accounting_sync_unmapped_payment',
        entityType: 'external_payment',
        entityId: change.externalId,
        title: `${providerLabel} payment was reversed in AlgaPSA only`,
        context: {
          adapter_type: deps.adapterType,
          provider_label: providerLabel,
          realm: deps.targetRealm,
          organisation_name: deps.organisationName ?? null,
          direction: 'inbound',
          occurred_at: info.occurredAt,
          summary_code: 'locally_reversed',
          what_happened: `${providerLabel} payment (${providerLabel} Payment ID: ${change.externalId}${info.paymentReference ? `, Payment reference: ${info.paymentReference}` : ''}) is still active in ${providerLabel}, but was reversed in AlgaPSA only.`,
          impact: 'Alga did not re-apply this payment so the local reversal is preserved.',
          next_step: `Void or reverse the payment in ${providerLabel} if it should stay reversed, or confirm whether it should be reconciled manually before completing this task.`,
          external_payment_id: change.externalId,
          payment_reference: info.paymentReference,
          reference: changeReference(change),
          external_sync_token: change.syncToken ?? null,
          external_updated_at: change.updatedAt ?? null,
          reason: 'locally_reversed',
          alga_payment_id: locallyReversed.alga_entity_id,
          alga_invoice_id: locallyReversed.metadata?.allocations?.[0]?.invoiceId ?? null,
          alga_invoice_number: info.algaInvoiceNumber,
          alga_client_id: info.algaClientId,
          client_name: info.clientName,
          provider_customer_name: info.providerCustomerName,
          amount_cents: info.amountCents,
          currency_code: info.currencyCode,
          locally_reversed_at: locallyReversed.metadata?.locally_reversed_at ?? null,
          locally_reversed_by: locallyReversed.metadata?.locally_reversed_by ?? null,
          record_links: {
            client_href: info.algaClientId ? `/msp/clients/${encodeURIComponent(info.algaClientId)}` : null,
            invoice_href: locallyReversed.metadata?.allocations?.[0]?.invoiceId
              ? `/msp/invoices/${encodeURIComponent(locallyReversed.metadata.allocations[0].invoiceId)}`
              : null,
            settings_href: buildAccountingSettingsHref(deps.adapterType),
          }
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

  const { allocations, unmappedExternalIds, unmappedInvoices } = await resolveAllocations(deps, change);

  if (unmappedExternalIds.length > 0) {
    // Apply nothing: partial application would leave the books half-agreed.
    const info = await resolveClientInfoForPayment(deps, change, null);
    const unmappedInvoiceRefs: SyncExceptionUnmappedInvoiceRef[] = unmappedInvoices.map((item) => ({
      external_invoice_id: item.externalInvoiceId,
      external_invoice_number: item.externalInvoiceNumber ?? null,
    }));
    const invoiceIdList = unmappedInvoiceRefs.map((item) => item.external_invoice_id).join(', ');
    const invoiceDescriptions = unmappedInvoiceRefs
      .map((item) =>
        item.external_invoice_number
          ? `${item.external_invoice_id} (Invoice #${item.external_invoice_number})`
          : item.external_invoice_id
      )
      .join(', ');
    const paymentIdentity = info.paymentReference
      ? `${providerLabel} Payment ID: ${change.externalId}, Payment reference: ${info.paymentReference}`
      : `${providerLabel} Payment ID: ${change.externalId}`;
    const totalUnmappedCents = unmappedInvoices.reduce((sum, item) => sum + item.amountCents, 0);
    const amountCents = info.amountCents ?? (totalUnmappedCents > 0 ? totalUnmappedCents : null);
    const firstUnmapped = unmappedInvoiceRefs[0];
    const impactBase =
      'Alga did not apply this payment to any invoice. No Alga payment record was created, and previously exported invoices were not affected.';
    const impact =
      allocations.length > 0
        ? `${impactBase} Partial allocations on this payment were also held back so Alga and ${providerLabel} do not drift.`
        : impactBase;

    deps.stats.unmappedIgnored += 1;
    const result = await deps.exceptions.createOrUpdate({
      type: 'accounting_sync_unmapped_payment',
      entityType: 'external_payment',
      entityId: change.externalId,
      title: `${providerLabel} payment was not applied — referenced invoice is unmapped`,
      context: {
        adapter_type: deps.adapterType,
        provider_label: providerLabel,
        realm: deps.targetRealm,
        organisation_name: deps.organisationName ?? null,
        direction: 'inbound',
        occurred_at: info.occurredAt,
        summary_code: 'unmapped_invoice',
        reason: 'unmapped_invoice',
        what_happened: `${providerLabel} payment (${paymentIdentity}) references ${providerLabel} Invoice ID ${invoiceDescriptions}, which is not mapped to any invoice in Alga.`,
        impact,
        next_step: `Check whether ${providerLabel} Invoice ID ${invoiceIdList} belongs to an invoice intentionally managed only in ${providerLabel} (such as historical or out-of-scope billing), or corresponds to an Alga invoice that should be linked. If it is intentionally ${providerLabel}-only, dismiss or complete this task after confirming. If it should be tracked in Alga, link or map the invoice in Accounting settings first and run Sync now — do not manually record the same payment a second time in Alga if it will be synced.`,
        external_payment_id: change.externalId,
        payment_reference: info.paymentReference,
        reference: changeReference(change),
        external_invoice_id: firstUnmapped?.external_invoice_id ?? null,
        external_invoice_number: firstUnmapped?.external_invoice_number ?? null,
        unmapped_external_invoice_ids: unmappedExternalIds,
        unmapped_external_invoices: unmappedInvoiceRefs,
        alga_client_id: info.algaClientId,
        client_name: info.clientName,
        provider_customer_name: info.providerCustomerName,
        amount_cents: amountCents,
        currency_code: info.currencyCode,
        total_amount: (change.payload as any)?.TotalAmt ?? null,
        external_sync_token: change.syncToken ?? null,
        external_updated_at: change.updatedAt ?? null,
        record_links: {
          client_href: info.algaClientId ? `/msp/clients/${encodeURIComponent(info.algaClientId)}` : null,
          settings_href: buildAccountingSettingsHref(deps.adapterType),
        }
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
    const primaryTarget = nonPayableTargets[0];
    const info = await resolveClientInfoForPayment(deps, change, primaryTarget.allocation.invoiceId);
    const invoiceLabel = info.algaInvoiceNumber ?? primaryTarget.invoice?.invoice_number ?? null;
    deps.stats.paymentsSkipped += 1;
    const result = await deps.exceptions.createOrUpdate({
      type: 'accounting_sync_unmapped_payment',
      entityType: 'external_payment',
      entityId: change.externalId,
      title: `${providerLabel} payment targets a non-payable invoice`,
      context: {
        adapter_type: deps.adapterType,
        provider_label: providerLabel,
        realm: deps.targetRealm,
        organisation_name: deps.organisationName ?? null,
        direction: 'inbound',
        occurred_at: info.occurredAt,
        summary_code: 'targets_non_payable_invoice',
        what_happened: `${providerLabel} payment (${providerLabel} Payment ID: ${change.externalId}${info.paymentReference ? `, Payment reference: ${info.paymentReference}` : ''}) targets an Alga invoice${invoiceLabel ? ` (${invoiceLabel})` : ''} whose status is "${primaryTarget.invoice?.status ?? 'non-payable'}".`,
        impact: 'Alga did not apply this payment to the non-payable invoice, and no Alga payment record was created.',
        next_step: `Open the invoice in Alga to verify why it is ${primaryTarget.invoice?.status ?? 'non-payable'}, then either finalize it or adjust the payment in ${providerLabel} before retrying sync.`,
        external_payment_id: change.externalId,
        payment_reference: info.paymentReference,
        reference: changeReference(change),
        external_invoice_id: primaryTarget.allocation.externalInvoiceId,
        alga_invoice_id: primaryTarget.allocation.invoiceId,
        alga_invoice_number: invoiceLabel,
        alga_client_id: info.algaClientId,
        client_name: info.clientName,
        provider_customer_name: info.providerCustomerName,
        amount_cents: info.amountCents ?? primaryTarget.allocation.amountCents,
        currency_code: info.currencyCode,
        external_sync_token: change.syncToken ?? null,
        external_updated_at: change.updatedAt ?? null,
        reason: 'targets_non_payable_invoice',
        targets: nonPayableTargets.map(({ allocation, invoice }) => ({
          alga_invoice_id: allocation.invoiceId,
          alga_invoice_number: invoice?.invoice_number ?? null,
          external_invoice_id: allocation.externalInvoiceId,
          invoice_status: invoice?.status ?? null
        })),
        total_amount: (change.payload as any)?.TotalAmt ?? null,
        record_links: {
          client_href: info.algaClientId ? `/msp/clients/${encodeURIComponent(info.algaClientId)}` : null,
          invoice_href: `/msp/invoices/${encodeURIComponent(primaryTarget.allocation.invoiceId)}`,
          settings_href: buildAccountingSettingsHref(deps.adapterType),
        }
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
        const info = await resolveClientInfoForPayment(deps, change, allocation.invoiceId);
        const invoiceLabel = info.algaInvoiceNumber ?? invoiceRow.invoice_number ?? null;
        deps.stats.paymentsSkipped += 1;
        const result = await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_unmapped_payment',
          entityType: 'external_payment',
          entityId: change.externalId,
          title: `${providerLabel} payment targets an already-settled invoice`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            realm: deps.targetRealm,
            organisation_name: deps.organisationName ?? null,
            direction: 'inbound',
            occurred_at: info.occurredAt,
            summary_code: 'over_application',
            what_happened: `${providerLabel} payment (${providerLabel} Payment ID: ${change.externalId}${info.paymentReference ? `, Payment reference: ${info.paymentReference}` : ''}) targets an Alga invoice${invoiceLabel ? ` (${invoiceLabel})` : ''} that is already settled (${invoiceRow.status}).`,
            impact: 'Alga did not apply this payment to prevent a duplicate payment or over-application.',
            next_step: `Check the invoice payment history in Alga and ${providerLabel} for a duplicate payment, then void/adjust the duplicate in ${providerLabel} before resolving this task.`,
            external_payment_id: change.externalId,
            payment_reference: info.paymentReference,
            reference: changeReference(change),
            external_invoice_id: allocation.externalInvoiceId,
            alga_invoice_id: allocation.invoiceId,
            alga_invoice_number: invoiceLabel,
            alga_client_id: info.algaClientId,
            client_name: info.clientName,
            provider_customer_name: info.providerCustomerName,
            amount_cents: info.amountCents ?? allocation.amountCents,
            currency_code: info.currencyCode,
            external_sync_token: change.syncToken ?? null,
            external_updated_at: change.updatedAt ?? null,
            invoice_status: invoiceRow.status,
            reason: 'over_application',
            record_links: {
              client_href: info.algaClientId ? `/msp/clients/${encodeURIComponent(info.algaClientId)}` : null,
              invoice_href: `/msp/invoices/${encodeURIComponent(allocation.invoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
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

  // If this payment was previously filed as unmapped/skipped, auto-resolve the exception now that it applied cleanly.
  await deps.exceptions.resolve?.('accounting_sync_unmapped_payment', 'external_payment', change.externalId, {
    adapterType: deps.adapterType,
    targetRealm: deps.targetRealm,
  });

  logger.info('[accountingSync] Applied external payment', {
    tenantId: deps.tenantId,
    externalPaymentId: change.externalId,
    allocations: allocations.length,
    reapplied: previousAllocations.length > 0
  });
}
