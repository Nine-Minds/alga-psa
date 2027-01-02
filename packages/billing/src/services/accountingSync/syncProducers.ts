/* eslint-disable custom-rules/no-feature-to-feature-imports -- producers consult the QBO connection state to decide whether to enqueue */
import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { getAccountingSyncSettings } from './accountingSyncSettings';
import { SyncOperationsRepository } from './syncOperationsRepository';
import { ADAPTER_EXPORT_CAPABILITIES, adapterAutoExportsTaxPendingDrafts } from '../../adapters/accounting/registry';
import { isAdjustmentCreditApplication, isAdjustmentPayment } from './adjustmentOperationExportGuard';
import { findAdjustmentCreditNotes } from './adjustmentDocumentExportGuard';
import { resolveConnectedAccountingIntegration } from './connectedAccountingIntegration';

/**
 * Producers enqueue outbound sync operations from billing events. They are
 * fire-and-forget: a producer failure must never break the originating
 * action (finalize, payment, ...), so everything is caught and logged.
 */

// LEVERAGE: pattern edition-gate — same local isEnterpriseEdition as exportReadiness.ts
function isEnterpriseEdition(): boolean {
  return (
    (process.env.EDITION ?? '').toLowerCase() === 'ee' ||
    (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise'
  );
}

const QBO_ADAPTER_TYPE = 'quickbooks_online';

/**
 * Payment providers that are themselves accounting systems. A payment whose
 * origin is one of these must never be pushed back into an accounting system
 * (echo), and must never be routed to a *different* provider that also happens
 * to be connected.
 */
const ACCOUNTING_ORIGIN_PROVIDERS = new Set(['quickbooks', 'quickbooks_online', 'qbo', 'xero']);

function adapterSupportsExportType(adapterType: string, exportType: string): boolean {
  const capabilities = ADAPTER_EXPORT_CAPABILITIES as Record<string, readonly string[] | undefined>;
  return Boolean(capabilities[adapterType]?.includes(exportType));
}

/** Normalize a date-ish column value (Date | ISO string | date string) to YYYY-MM-DD. */
// LEVERAGE: pattern date-only-normalization — same helper as exportReadiness.ts
function toDateOnly(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString().slice(0, 10);
}

/** The subset of an invoice row the shared auto-export eligibility rule needs. */
export interface InvoiceAutoExportCandidate {
  invoice_type?: string | null;
  invoice_date?: unknown;
  status?: string | null;
  tax_source?: string | null;
}

export interface InvoiceAutoExportSettings {
  autoSyncEnabled: boolean;
  autoSyncStartDate: string | null;
}

/**
 * Statuses that block the delegated-tax triggers (draft ready, tax-source
 * switch). The finalize trigger does not consult them: it keeps main's rule.
 */
const BLOCKED_INVOICE_STATUSES = new Set(['cancelled', 'void', 'voided', 'paid']);

/**
 * One eligibility rule shared by event-time enqueue and scheduled
 * reconciliation, evaluated for the adapter the export would go to.
 *
 * - A finalized (non-draft) document follows main's rule for every provider:
 *   auto-sync on, not a prepayment, on or after the go-live cutoff.
 * - A draft is eligible only when it awaits the provider's tax calculation
 *   (`tax_source = 'pending_external'`) AND the adapter opts in via
 *   `autoExportsTaxPendingDrafts` (Xero today). A plain internal draft, or a
 *   delegated draft for any other provider, must be finalized first.
 */
export function isInvoiceEligibleForAutoExport(
  candidate: InvoiceAutoExportCandidate,
  settings: InvoiceAutoExportSettings,
  adapterType: string | null | undefined,
  now: Date = new Date()
): boolean {
  if (!passesBaseAutoExportRule(candidate, settings, now)) {
    return false;
  }
  if ((candidate.status ?? '').toLowerCase() === 'draft') {
    return candidate.tax_source === 'pending_external' && adapterAutoExportsTaxPendingDrafts(adapterType);
  }
  return true;
}

/** Main's adapter-independent rule: auto-sync on, not a prepayment, not pre-cutoff. */
function passesBaseAutoExportRule(
  candidate: InvoiceAutoExportCandidate,
  settings: InvoiceAutoExportSettings,
  now: Date
): boolean {
  if (!settings.autoSyncEnabled) {
    return false;
  }

  if ((candidate.invoice_type ?? null) === 'prepayment') {
    return false;
  }

  if (settings.autoSyncStartDate) {
    // Fence by the invoice's own document date, not the wall clock:
    // finalization can happen long after the document's era (unfinalize →
    // re-finalize), and pre-go-live documents must never auto-export into
    // books that were reconciled before the connection existed.
    const cutoff = settings.autoSyncStartDate.slice(0, 10);
    const invoiceDate = toDateOnly(candidate.invoice_date) ?? now.toISOString().slice(0, 10);
    if (invoiceDate < cutoff) {
      return false;
    }
  }

  return true;
}

function invoiceExportOperation(invoiceType: string | null | undefined): 'export_invoice' | 'export_credit_memo' | null {
  if (invoiceType === 'prepayment') return null;
  return invoiceType === 'credit_note' ? 'export_credit_memo' : 'export_invoice';
}

/**
 * What made the invoice ready for export.
 * - `finalize`: the invoice was finalized. Main's rule, unchanged for every
 *   provider.
 * - `tax_pending`: a delegated-tax event (draft generated or created, tax source
 *   switched to delegation). Delegated-tax behaviour, so it only enqueues for an
 *   adapter with `autoExportsTaxPendingDrafts`, only for a `pending_external`
 *   invoice, and never for a blocked status.
 */
export type InvoiceAutoExportTrigger = 'finalize' | 'tax_pending';

async function enqueueInvoiceAutoExportInternal(
  knex: Knex,
  tenantId: string,
  invoiceId: string,
  options: { trigger?: InvoiceAutoExportTrigger } = {}
): Promise<boolean> {
  if (!isEnterpriseEdition()) {
    return false;
  }
  const trigger = options.trigger ?? 'finalize';

  const settings = await getAccountingSyncSettings(knex, tenantId);
  if (!settings.autoSyncEnabled) {
    return false;
  }

  const invoiceRow = await tenantDb(knex, tenantId).table('invoices')
    .where({ invoice_id: invoiceId })
    .select('invoice_type', 'invoice_date', 'status', 'tax_source')
    .first();
  // Mirrors main: a missing row routes as a standard invoice export.
  const candidate: InvoiceAutoExportCandidate = invoiceRow ?? {};

  if (candidate.invoice_type === 'prepayment') {
    logger.debug('[accountingSync] Skipping prepayment invoice auto-export', { tenantId, invoiceId });
    return false;
  }
  if (candidate.invoice_type === 'credit_note' &&
    (await findAdjustmentCreditNotes(knex, tenantId, [invoiceId])).has(invoiceId)) {
    return false;
  }
  if (trigger === 'tax_pending') {
    if (candidate.tax_source !== 'pending_external') return false;
    if (BLOCKED_INVOICE_STATUSES.has((candidate.status ?? '').toLowerCase())) return false;
  }
  // Adapter-independent checks first, so a pre-cutoff document short-circuits
  // without any realm work (as on main). The draft rule needs the adapter.
  if (!passesBaseAutoExportRule(candidate, settings, new Date())) {
    return false;
  }

  const operation = invoiceExportOperation(candidate.invoice_type) ?? 'export_invoice';

  const integration = await resolveConnectedAccountingIntegration(knex, tenantId);
  if (!integration) {
    return false;
  }
  // The finalize trigger is main's rule verbatim (no status or adapter check).
  // Only the delegated-tax trigger consults the adapter's capability.
  if (trigger === 'tax_pending' && !isInvoiceEligibleForAutoExport(candidate, settings, integration.adapterType)) {
    return false;
  }
  if (trigger === 'tax_pending' && !adapterAutoExportsTaxPendingDrafts(integration.adapterType)) {
    return false;
  }

  await new SyncOperationsRepository(knex).enqueue({
    tenant: tenantId,
    adapterType: integration.adapterType,
    targetRealm: integration.targetRealm,
    operation,
    algaEntityType: 'invoice',
    algaEntityId: invoiceId
  });

  logger.debug('[accountingSync] Queued invoice auto-export', {
    tenantId,
    invoiceId,
    adapterType: integration.adapterType,
    targetRealm: integration.targetRealm,
    operation,
    trigger
  });

  return true;
}

/**
 * Auto-export on finalize (`trigger: 'finalize'`, the default) or on a
 * delegated-tax event that makes an invoice ready for the provider's tax
 * calculation (`trigger: 'tax_pending'`, Xero only): enqueue the invoice for the
 * next sync cycle when the tenant has a connected realm, auto-sync on, and the
 * invoice is on or after the go-live cutoff.
 *
 * Routing by invoice_type:
 *   - 'credit_note'  → export_credit_memo
 *   - 'prepayment'   → skip (prepayments are not exported to QBO)
 *   - else           → export_invoice
 */
export async function enqueueInvoiceAutoExport(
  knex: Knex,
  tenantId: string,
  invoiceId: string,
  options: { trigger?: InvoiceAutoExportTrigger } = {}
): Promise<void> {
  try {
    await enqueueInvoiceAutoExportInternal(knex, tenantId, invoiceId, options);
  } catch (error) {
    logger.warn('[accountingSync] Failed to queue invoice auto-export (finalize unaffected)', {
      tenantId,
      invoiceId,
      error: error instanceof Error ? error.message : error
    });
  }
}

/**
 * A delegated draft must sit unchanged for this long before scheduled
 * reconciliation exports it, so a multi-save edit in progress is not shipped
 * half-finished. Event-time enqueue (create/finalize/tax-source switch) is not
 * subject to this delay.
 */
export const DRAFT_EXPORT_QUIET_PERIOD_MS = 5 * 60 * 1000;

/**
 * Scheduled reconciliation: recover delegated-tax drafts whose event-time
 * enqueue was missed. Scoped to the cycle's adapter/realm so a tenant connected
 * to multiple providers never gets an operation against the wrong one. Only
 * unmapped drafts (with at least one real charge) are reconciled — mapped
 * drafts are updated by their own edit/finalize events. A quiet-period guard
 * avoids exporting an invoice while an operator is still editing it.
 */
export async function enqueueEligibleTaxPendingDraftExports(
  knex: Knex,
  tenantId: string,
  adapterType: string,
  targetRealm: string,
  options: { now?: Date; quietPeriodMs?: number } = {}
): Promise<number> {
  try {
    if (!isEnterpriseEdition()) {
      return 0;
    }
    // Delegated-tax draft export is opt-in per adapter (Xero today). Any other
    // provider's cycle never reconciles drafts, and pays no reads for it.
    if (!adapterAutoExportsTaxPendingDrafts(adapterType)) {
      return 0;
    }
    const settings = await getAccountingSyncSettings(knex, tenantId);
    if (!settings.autoSyncEnabled) {
      return 0;
    }

    const quietPeriodMs = options.quietPeriodMs ?? DRAFT_EXPORT_QUIET_PERIOD_MS;
    const quietBefore = (options.now ?? new Date()).getTime() - quietPeriodMs;

    const candidates = await tenantDb(knex, tenantId).table('invoices')
      .where({ status: 'draft', tax_source: 'pending_external' })
      .whereRaw('COALESCE(total_amount, 0) > 0')
      .select('invoice_id', 'invoice_type', 'invoice_date', 'status', 'tax_source', 'updated_at')
      .limit(200);

    const eligible = candidates.filter((row) => {
      if (!isInvoiceEligibleForAutoExport(row, settings, adapterType)) return false;
      // Editing in progress: a recently touched draft waits for the next cycle.
      const updatedAt = row.updated_at ? new Date(row.updated_at).getTime() : null;
      if (updatedAt !== null && Number.isFinite(updatedAt) && updatedAt > quietBefore) {
        return false;
      }
      return true;
    });
    if (eligible.length === 0) {
      return 0;
    }

    // Skip drafts already mapped in this realm (already exported; the tax import
    // or an edit owns their next step) to avoid re-export churn every cycle.
    const invoiceIds = eligible.map((row) => row.invoice_id as string);
    const mapped = await tenantDb(knex, tenantId).table('tenant_external_entity_mappings')
      .where({
        integration_type: adapterType,
        alga_entity_type: 'invoice',
        external_realm_id: targetRealm
      })
      .whereIn('alga_entity_id', invoiceIds)
      .whereNull('deleted_at')
      .pluck('alga_entity_id');
    const mappedIds = new Set(mapped.map((id) => String(id)));

    // Require at least one real (non-discount) charge so an empty/partial
    // draft shell is never exported.
    const withCharges = await tenantDb(knex, tenantId).table('invoice_charges')
      .whereIn('invoice_id', invoiceIds)
      .whereRaw('COALESCE(is_discount, false) = false')
      .whereRaw('COALESCE(net_amount, 0) <> 0')
      .pluck('invoice_id');
    const chargeIds = new Set(withCharges.map((id) => String(id)));

    let enqueued = 0;
    for (const row of eligible) {
      const invoiceId = row.invoice_id as string;
      if (mappedIds.has(invoiceId)) continue;
      if (!chargeIds.has(invoiceId)) continue;
      const operation = invoiceExportOperation(row.invoice_type);
      if (!operation) continue;
      await new SyncOperationsRepository(knex).enqueue({
        tenant: tenantId,
        adapterType,
        targetRealm,
        operation,
        algaEntityType: 'invoice',
        algaEntityId: invoiceId
      });
      enqueued += 1;
    }

    if (enqueued > 0) {
      logger.info('[accountingSync] Reconciled delegated-tax drafts for scheduled export', {
        tenantId,
        adapterType,
        targetRealm,
        enqueued
      });
    }
    return enqueued;
  } catch (error) {
    logger.warn('[accountingSync] Failed to reconcile delegated-tax drafts (cycle unaffected)', {
      tenantId,
      adapterType,
      targetRealm,
      error: error instanceof Error ? error.message : error
    });
    return 0;
  }
}

async function enqueueVendorBillExportOperation(
  knex: Knex,
  tenantId: string,
  billId: string,
  options: { requireAutoSync: boolean }
): Promise<boolean> {
  if (!isEnterpriseEdition()) {
    return false;
  }

  const settings = await getAccountingSyncSettings(knex, tenantId);
  if (options.requireAutoSync && !settings.autoSyncEnabled) {
    return false;
  }

  if (options.requireAutoSync && settings.autoSyncStartDate) {
    const today = new Date().toISOString().slice(0, 10);
    if (today < settings.autoSyncStartDate.slice(0, 10)) {
      return false;
    }
  }

  const integration = await resolveConnectedAccountingIntegration(knex, tenantId);
  if (!integration) {
    return false;
  }

  if (!adapterSupportsExportType(integration.adapterType, 'vendor_bill')) {
    return false;
  }

  await new SyncOperationsRepository(knex).enqueue({
    tenant: tenantId,
    adapterType: integration.adapterType,
    targetRealm: integration.targetRealm,
    operation: 'export_vendor_bill',
    algaEntityType: 'vendor_bill',
    algaEntityId: billId
  });

  logger.debug('[accountingSync] Queued vendor bill export', {
    tenantId,
    billId,
    adapterType: integration.adapterType,
    targetRealm: integration.targetRealm,
    requireAutoSync: options.requireAutoSync
  });

  return true;
}

/**
 * Auto-export on vendor bill open: enqueue for the next sync cycle when the
 * tenant has a connected accounting integration that supports vendor bills.
 */
export async function enqueueVendorBillAutoExport(
  knex: Knex,
  tenantId: string,
  billId: string
): Promise<void> {
  try {
    await enqueueVendorBillExportOperation(knex, tenantId, billId, { requireAutoSync: true });
  } catch (error) {
    logger.warn('[accountingSync] Failed to queue vendor bill auto-export (status change unaffected)', {
      tenantId,
      billId,
      error: error instanceof Error ? error.message : error
    });
  }
}

/**
 * Explicit retry from the UI. This intentionally bypasses the auto-sync toggle
 * because the operator is making a direct retry decision.
 */
export async function enqueueVendorBillExportRetry(
  knex: Knex,
  tenantId: string,
  billId: string
): Promise<boolean> {
  return enqueueVendorBillExportOperation(knex, tenantId, billId, { requireAutoSync: false });
}

/**
 * Manual batches satisfy queued auto-export ops for the invoices they cover,
 * so manual and scheduled paths never double-export.
 */
export async function satisfyExportOpsForManualBatch(
  knex: Knex,
  tenantId: string,
  adapterType: string,
  invoiceIds: string[],
  targetRealm: string | null
): Promise<void> {
  try {
    if (invoiceIds.length === 0) {
      return;
    }
    const satisfied = await new SyncOperationsRepository(knex).satisfyPending(
      tenantId,
      adapterType,
      'export_invoice',
      invoiceIds,
      targetRealm
    );
    if (satisfied > 0) {
      logger.debug('[accountingSync] Manual batch satisfied queued export ops', { tenantId, satisfied });
    }
  } catch (error) {
    logger.warn('[accountingSync] Failed to satisfy export ops for manual batch', {
      tenantId,
      error: error instanceof Error ? error.message : error
    });
  }
}

/**
 * Enqueue a void_invoice op for the given invoice. Unlike auto-export, this
 * fires regardless of the auto-sync toggle because voids must propagate to
 * keep the books consistent. Only fires when EE + connected realm + mapping.
 *
 * The remote-affecting branch is additionally gated on the actor's
 * remote-mutate capability (`allowRemoteMutate`): a mapping created by a
 * concurrent export between the void action's gate check and this enqueue
 * must not turn a local-only void into a remote mutation the actor was not
 * authorized to perform. The actor is carried through to the applier so the
 * remote-void audit row records the real user, not the sync service.
 */
export async function enqueueInvoiceVoid(
  knex: Knex,
  tenantId: string,
  invoiceId: string,
  options: { actorUserId?: string; allowRemoteMutate?: boolean } = {}
): Promise<void> {
  try {
    if (!isEnterpriseEdition()) {
      return;
    }

    if (options.allowRemoteMutate === false) {
      logger.debug('[accountingSync] Skipping invoice void enqueue — actor lacks remote-mutate', {
        tenantId,
        invoiceId,
      });
      return;
    }

    const integration = await resolveConnectedAccountingIntegration(knex, tenantId);
    if (!integration) {
      return;
    }

    // Only enqueue when a mapping exists in the connected organisation
    // (otherwise there's nothing to void there; a mapping in another realm or
    // a legacy realm-less row must not produce a void against this one).
    const mapping = await tenantDb(knex, tenantId).table('tenant_external_entity_mappings')
      .where({
        integration_type: integration.adapterType,
        alga_entity_type: 'invoice',
        alga_entity_id: invoiceId,
        external_realm_id: integration.targetRealm
      })
      .whereNull('deleted_at')
      .first('id');

    if (!mapping) {
      return;
    }

    await new SyncOperationsRepository(knex).enqueue({
      tenant: tenantId,
      adapterType: integration.adapterType,
      targetRealm: integration.targetRealm,
      operation: 'void_invoice',
      algaEntityType: 'invoice',
      algaEntityId: invoiceId,
      payload: { requestedByUserId: options.actorUserId ?? null }
    });

    logger.debug('[accountingSync] Queued invoice void', {
      tenantId,
      invoiceId,
      adapterType: integration.adapterType,
      realm: integration.targetRealm
    });
  } catch (error) {
    logger.warn('[accountingSync] Failed to queue invoice void (void action unaffected)', {
      tenantId,
      invoiceId,
      error: error instanceof Error ? error.message : error
    });
  }
}

/**
 * Enqueue a record_payment op to push an Alga-originated payment (e.g. Stripe)
 * to QBO as a Payment object. Called fire-and-forget from the recordExternalPayment
 * success path; must never throw into the payment action.
 *
 * Guards (all must pass to enqueue):
 *   - Enterprise Edition only
 *   - provider must NOT be 'quickbooks' (echo guard — QBO-pulled payments must
 *     not be pushed back)
 *   - A realm must be connected
 *   - The invoice must already have a 'quickbooks_online' invoice mapping (invoices
 *     predating go-live are silently skipped, NOT an exception)
 */
export async function enqueueExternalPaymentPush(
  knex: Knex,
  tenantId: string,
  params: {
    invoiceId: string;
    paymentId: string;
    amountCents: number;
    provider: string;
    referenceNumber: string;
  }
): Promise<void> {
  try {
    // Echo guard: never push back payments that originated from ANY accounting
    // provider. This prevents a Xero-pulled payment from being exported to a
    // QBO realm that also happens to be mapped.
    if (ACCOUNTING_ORIGIN_PROVIDERS.has(params.provider.toLowerCase())) {
      return;
    }

    if (!isEnterpriseEdition()) {
      return;
    }

    if (await isAdjustmentPayment(knex, tenantId, params.paymentId)) return;

    // Route to the provider the tenant is actually connected to instead of
    // assuming QBO. An export-only provider (Xero) still gets the op so the
    // capability gate produces its observable outcome rather than silently
    // dropping the payment.
    const integration = await resolveConnectedAccountingIntegration(knex, tenantId);
    if (!integration) {
      return;
    }

    // Skip invoices that don't have a mapping in the operation organisation
    // (pre-go-live invoices, or invoices mapped to a different company —
    // neither may drive a payment into this realm).
    const mapping = await tenantDb(knex, tenantId).table('tenant_external_entity_mappings')
      .where({
        integration_type: integration.adapterType,
        alga_entity_type: 'invoice',
        alga_entity_id: params.invoiceId,
        external_realm_id: integration.targetRealm
      })
      .whereNull('deleted_at')
      .first('id');

    if (!mapping) {
      logger.debug('[accountingSync] Skipping payment push — invoice has no mapping in the connected organisation', {
        tenantId,
        invoiceId: params.invoiceId,
        paymentId: params.paymentId,
        adapterType: integration.adapterType
      });
      return;
    }

    const currencyCode = await invoiceCurrencyCode(knex, tenantId, params.invoiceId);

    await new SyncOperationsRepository(knex).enqueue({
      tenant: tenantId,
      adapterType: integration.adapterType,
      targetRealm: integration.targetRealm,
      operation: 'record_payment',
      algaEntityType: 'invoice_payment',
      algaEntityId: params.paymentId,
      payload: {
        invoiceId: params.invoiceId,
        amountCents: params.amountCents,
        referenceNumber: params.referenceNumber,
        provider: params.provider,
        currencyCode
      }
    });

    logger.debug('[accountingSync] Queued payment push', {
      tenantId,
      invoiceId: params.invoiceId,
      paymentId: params.paymentId,
      adapterType: integration.adapterType,
      realm: integration.targetRealm
    });
  } catch (error) {
    logger.warn('[accountingSync] Failed to queue payment push (payment action unaffected)', {
      tenantId,
      paymentId: params.paymentId,
      error: error instanceof Error ? error.message : error
    });
  }
}

/**
 * The invoice's own currency, carried on money-moving ops so the applier scales
 * minor units with the right exponent (JPY has none; USD has two).
 */
async function invoiceCurrencyCode(knex: Knex, tenantId: string, invoiceId: string): Promise<string> {
  const row = await tenantDb(knex, tenantId).table('invoices')
    .where({ invoice_id: invoiceId })
    .first('currency_code');
  const code = row?.currency_code;
  return typeof code === 'string' && code.length > 0 ? code : 'USD';
}

/**
 * Enqueue an apply_credit op for the given credit allocation. This is called
 * fire-and-forget after applyCreditToInvoice commits. The op stays pending
 * until both the credit-note invoice and the target invoice are mapped in QBO,
 * at which point the creditApplicationApplier drains it.
 *
 * The `decision` is the authoritative in-transaction decision computed by
 * applyCreditToInvoiceInternal (creditApplicationService.ts): whether to enqueue and which
 * realm to target. The enqueue derives STRICTLY from it — this function never
 * re-evaluates edition, auto-sync, or connection state at enqueue time, because
 * a config or permission change between the credit transaction and this call
 * must not flip a decision that was made atomically with the credit write.
 */
export async function enqueueCreditApplication(
  knex: Knex,
  tenantId: string,
  params: {
    allocationId: string;
    creditNoteInvoiceId: string;
    targetInvoiceId: string;
    amountCents: number;
  },
  decision: { shouldEnqueue: boolean; realm: string | null; adapterType?: string | null }
): Promise<void> {
  try {
    if (!decision.shouldEnqueue || !decision.realm) {
      return;
    }

    if (await isAdjustmentCreditApplication(knex, tenantId, params.allocationId, params.creditNoteInvoiceId)) return;

    const currencyCode = await invoiceCurrencyCode(knex, tenantId, params.targetInvoiceId);

    await new SyncOperationsRepository(knex).enqueue({
      tenant: tenantId,
      adapterType: decision.adapterType ?? QBO_ADAPTER_TYPE,
      targetRealm: decision.realm,
      operation: 'apply_credit',
      algaEntityType: 'credit_allocation',
      algaEntityId: params.allocationId,
      payload: {
        creditNoteInvoiceId: params.creditNoteInvoiceId,
        targetInvoiceId: params.targetInvoiceId,
        amountCents: params.amountCents,
        currencyCode
      }
    });

    logger.debug('[accountingSync] Queued credit application', {
      tenantId,
      allocationId: params.allocationId,
      creditNoteInvoiceId: params.creditNoteInvoiceId,
      targetInvoiceId: params.targetInvoiceId,
      realm: decision.realm
    });
  } catch (error) {
    logger.warn('[accountingSync] Failed to queue credit application (apply unaffected)', {
      tenantId,
      allocationId: params.allocationId,
      error: error instanceof Error ? error.message : error
    });
  }
}
