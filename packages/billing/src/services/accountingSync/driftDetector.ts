import type { Knex } from 'knex';
import { v4 as uuid4 } from 'uuid';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import type { AccountingExternalChange } from '@alga-psa/types';
import { SyncMappingLedger } from './syncMappingLedger';
import { MAPPING_SYNC_STATUS, type AccountingSyncCycleStats } from './accountingSync.types';
import type { SyncExceptionService } from './syncExceptions.types';
import { isNormalizedDocumentPayload, providerForAdapterType } from './normalizedChange';
import type { ExternalVoidOutcome } from './externalVoidApplier';
import { distributeExternalTaxToFixedDetails } from '../delegatedFixedDetailTax';
import { findInvoiceExportInProgress } from './invoiceExportGuards';

/**
 * Drift detection for exported documents (Invoices now; CreditMemos ride the
 * same path once slice 2 exports them — both map as alga_entity_type
 * 'invoice').
 *
 * The deliver() snapshot (exported_total, doc_number, sync_token) is the
 * baseline. Payments and credit applications in QBO bump an invoice's
 * SyncToken and Balance WITHOUT changing the total — that is not drift; the
 * stored token is just refreshed. Material drift = total changed or doc number
 * changed. A document deleted/voided externally is mirrored: the Alga invoice
 * is voided too (the provider is the ledger of record), and only a void that
 * cannot be applied safely is filed as an exception for a human.
 */

export interface DriftDetectorDeps {
  tenantId: string;
  targetRealm: string;
  ledger: SyncMappingLedger;
  exceptions: SyncExceptionService;
  stats: AccountingSyncCycleStats;
  /** Adapter that reported the change; drives provider-neutral copy. */
  adapterType?: string;
  /**
   * Required for the tax-only refresh path. Inbound-only unit tests may omit
   * it, in which case a tax-only change stays drift (no DB write).
   */
  knex?: Knex;
  /** Voids the Alga invoice for an external void (see externalVoidApplier). */
  applyLocalVoid: (invoiceId: string) => Promise<ExternalVoidOutcome>;
}

function toAmount(value: unknown): number | null {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function toCents(value: unknown): number {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) : 0;
}

interface LineBaseline {
  chargeId: string;
  lineItemId?: string | null;
  netAmountCents?: number | null;
  taxAmountCents?: number | null;
  taxType?: string | null;
  accountCode?: string | null;
  itemCode?: string | null;
}

type DocumentChangeKind = 'tax_only' | 'material';

/**
 * Strictly classify an external document change. Tax-only means every stable
 * line identity, net amount, account/item code, document number, contact and
 * status still match the export baseline; only tax-derived fields differ.
 * Anything else is material and stays in the drift workflow.
 */
function classifyDocumentChange(
  payload: Record<string, unknown> | undefined,
  metadata: Record<string, any>,
  normalizedDocNumber: string | null | undefined,
): DocumentChangeKind {
  const baseline = Array.isArray(metadata.line_baseline)
    ? (metadata.line_baseline as LineBaseline[])
    : null;
  if (!baseline || baseline.length === 0) {
    return 'material';
  }

  const lines = payload && Array.isArray((payload as any).LineItems)
    ? ((payload as any).LineItems as Array<Record<string, unknown>>)
    : null;
  if (!lines || lines.length !== baseline.length) {
    return 'material';
  }

  const externalDocNumber = normalizedDocNumber ?? (payload?.InvoiceNumber as string | undefined) ?? null;
  if (
    externalDocNumber !== null &&
    metadata.doc_number !== null &&
    metadata.doc_number !== undefined &&
    String(externalDocNumber) !== String(metadata.doc_number)
  ) {
    return 'material';
  }

  const externalContactId = (payload as any)?.Contact?.ContactID ?? (payload as any)?.ContactID ?? null;
  if (
    metadata.contact_id !== null &&
    metadata.contact_id !== undefined &&
    externalContactId !== null &&
    String(externalContactId) !== String(metadata.contact_id)
  ) {
    return 'material';
  }

  const externalStatus = (payload as any)?.Status;
  if (
    metadata.exported_status !== null &&
    metadata.exported_status !== undefined &&
    externalStatus !== null &&
    externalStatus !== undefined &&
    String(externalStatus) !== String(metadata.exported_status)
  ) {
    return 'material';
  }

  const linesById = new Map<string, Record<string, unknown>>();
  for (const line of lines) {
    if (line.LineItemID !== null && line.LineItemID !== undefined) {
      linesById.set(String(line.LineItemID), line);
    }
  }

  for (const entry of baseline) {
    const external = entry.lineItemId ? linesById.get(String(entry.lineItemId)) : undefined;
    if (!external) {
      return 'material';
    }
    if (entry.netAmountCents !== null && entry.netAmountCents !== undefined) {
      if (toCents(external.LineAmount) !== entry.netAmountCents) {
        return 'material';
      }
    }
    if ((external.AccountCode ?? null) !== (entry.accountCode ?? null)) {
      return 'material';
    }
    if ((external.ItemCode ?? null) !== (entry.itemCode ?? null)) {
      return 'material';
    }
  }

  return 'tax_only';
}

/**
 * A tax-only external correction may only rewrite an invoice nobody has acted
 * on financially. Refuses (so the change is filed as drift) when credit has
 * been applied, any payment is recorded, or an accounting export is in flight.
 */
async function taxRefreshUnsafeReason(
  trx: Knex.Transaction,
  tenantId: string,
  invoiceId: string,
  invoice: { status?: unknown; credit_applied?: unknown },
): Promise<string | null> {
  const status = String(invoice.status ?? '').toLowerCase();
  if (['paid', 'partially_applied', 'partially_paid', 'cancelled', 'void', 'voided'].includes(status)) {
    return `invoice_status_${status}`;
  }
  if (Number(invoice.credit_applied ?? 0) > 0) {
    return 'credit_applied';
  }
  let paymentTotal = 0;
  try {
    const row = await tenantDb(trx, tenantId).table('invoice_payments')
      .where({ invoice_id: invoiceId })
      .sum('amount as total')
      .first();
    paymentTotal = Number((row as any)?.total ?? 0);
  } catch {
    paymentTotal = 0;
  }
  if (paymentTotal > 0) {
    return 'payments_recorded';
  }
  if (await findInvoiceExportInProgress(trx, tenantId, invoiceId)) {
    return 'export_in_progress';
  }
  return null;
}

/**
 * Apply a tax-only external change: refresh charge tax, invoice totals, import
 * history and the export baseline in one invoice-locked transaction. Returns
 * false when the document is not in a state that permits correction (still
 * pending import, voided, or already current).
 */
async function applyTaxOnlyRefresh(
  deps: DriftDetectorDeps,
  mapping: NonNullable<Awaited<ReturnType<SyncMappingLedger['findByExternalId']>>>,
  change: AccountingExternalChange,
  metadata: Record<string, any>,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const knex = deps.knex;
  if (!knex) {
    return false;
  }

  const baseline = metadata.line_baseline as LineBaseline[];
  const lines = (payload.LineItems as Array<Record<string, unknown>>) ?? [];
  const linesById = new Map<string, Record<string, unknown>>();
  for (const line of lines) {
    if (line.LineItemID !== null && line.LineItemID !== undefined) {
      linesById.set(String(line.LineItemID), line);
    }
  }

  const computed = baseline.map((entry) => {
    const external = linesById.get(String(entry.lineItemId));
    return {
      chargeId: entry.chargeId,
      lineItemId: entry.lineItemId ?? null,
      netAmountCents: toCents(external?.LineAmount),
      taxAmountCents: toCents(external?.TaxAmount),
      taxType: typeof external?.TaxType === 'string' ? external.TaxType : null,
      accountCode: (external?.AccountCode as string | null) ?? null,
      itemCode: (external?.ItemCode as string | null) ?? null,
    };
  });
  const newSubtotal = computed.reduce((sum, line) => sum + line.netAmountCents, 0);
  const newTax = computed.reduce((sum, line) => sum + line.taxAmountCents, 0);
  const newTotal = newSubtotal + newTax;
  // exported_total is stored in major units (the external document Total), so
  // compare and persist the baseline in major units, never cents.
  const newTotalMajor = newTotal / 100;

  if (
    metadata.exported_total !== null &&
    metadata.exported_total !== undefined &&
    Math.abs(Number(metadata.exported_total) - newTotalMajor) <= 0.005 &&
    change.syncToken !== undefined &&
    change.syncToken === metadata.sync_token
  ) {
    return false;
  }

  let refusedReason: string | null = null;
  const runRefresh = async (trx: Knex.Transaction): Promise<boolean> => {
    const invoice = await tenantDb(trx, deps.tenantId).table('invoices')
      .where({ invoice_id: mapping.alga_entity_id })
      .forUpdate()
      .first('invoice_id', 'status', 'tax_source', 'tax', 'credit_applied');

    if (!invoice) {
      return false;
    }
    if (!['draft', 'finalized', 'sent', 'overdue', 'open'].includes(String(invoice.status).toLowerCase())) {
      return false;
    }
    // Only invoices already reconciled to external tax may be corrected; a
    // pending import must go through the normal import path.
    if (invoice.tax_source !== 'external') {
      return false;
    }
    // Money has already moved against this invoice (credit applied, payments
    // recorded) or an export is mid-flight: changing the total would corrupt
    // the balance/credit accounting. Leave it to the operator via drift.
    const unsafe = await taxRefreshUnsafeReason(trx, deps.tenantId, mapping.alga_entity_id, invoice);
    if (unsafe) {
      refusedReason = unsafe;
      return false;
    }

    const originalTax = Number(invoice.tax ?? 0);

    for (const line of computed) {
      await tenantDb(trx, deps.tenantId).table('invoice_charges')
        .where({ item_id: line.chargeId, invoice_id: mapping.alga_entity_id })
        .update({
          tax_amount: line.taxAmountCents,
          total_price: line.netAmountCents + line.taxAmountCents,
          external_tax_amount: line.taxAmountCents,
          external_tax_code: line.taxType,
          updated_at: trx.fn.now(),
        });
    }

    await distributeExternalTaxToFixedDetails(trx, deps.tenantId, mapping.alga_entity_id);

    const totals = await tenantDb(trx, deps.tenantId).table('invoice_charges')
      .where({ invoice_id: mapping.alga_entity_id })
      .select(
        trx.raw('COALESCE(SUM(net_amount), 0) as subtotal'),
        trx.raw('COALESCE(SUM(COALESCE(external_tax_amount, tax_amount, 0)), 0) as tax'),
      )
      .first();
    const subtotal = Number((totals as any)?.subtotal ?? newSubtotal);
    const tax = Number((totals as any)?.tax ?? newTax);

    await tenantDb(trx, deps.tenantId).table('invoices')
      .where({ invoice_id: mapping.alga_entity_id })
      .update({
        subtotal,
        tax,
        total_amount: subtotal + tax,
        updated_at: trx.fn.now(),
      });

    await tenantDb(trx, deps.tenantId).table('external_tax_imports').insert({
      import_id: uuid4(),
      tenant: deps.tenantId,
      invoice_id: mapping.alga_entity_id,
      adapter_type: deps.adapterType ?? 'quickbooks_online',
      external_invoice_ref: change.externalId,
      imported_at: trx.fn.now(),
      imported_by: null,
      import_status: 'success',
      original_internal_tax: originalTax,
      imported_external_tax: tax,
      tax_difference: tax - originalTax,
      metadata: { reason: 'scheduled_tax_only_refresh', externalInvoiceId: change.externalId },
      created_at: trx.fn.now(),
      updated_at: trx.fn.now(),
    });

    return true;
  };

  // Reuse a caller-owned transaction (test harness / nested unit of work)
  // instead of starting a second one; otherwise own a short transaction.
  const maybeTrx = knex as unknown as { commit?: unknown; rollback?: unknown };
  const refreshed =
    typeof maybeTrx.commit === 'function' && typeof maybeTrx.rollback === 'function'
      ? await runRefresh(knex as unknown as Knex.Transaction)
      : await knex.transaction(runRefresh);

  if (!refreshed) {
    if (refusedReason) {
      metadata.tax_refresh_refused_reason = refusedReason;
      logger.info('[accountingSync] Tax-only refresh refused; filing drift instead', {
        tenantId: deps.tenantId,
        invoiceId: mapping.alga_entity_id,
        reason: refusedReason,
      });
    }
    return false;
  }

  await deps.ledger.update(mapping.id, {
    syncStatus: MAPPING_SYNC_STATUS.synced,
    metadata: {
      ...metadata,
      exported_total: newTotalMajor,
      sync_token: change.syncToken ?? metadata.sync_token,
      line_baseline: computed.map((line) => ({
        ...line,
      })),
      tax_refreshed_at: new Date().toISOString(),
    },
    touchSyncedAt: true,
  });

  await deps.exceptions.resolve('accounting_sync_drift', 'invoice', mapping.alga_entity_id);
  logger.info('[accountingSync] Applied tax-only refresh from external invoice', {
    tenantId: deps.tenantId,
    invoiceId: mapping.alga_entity_id,
    externalInvoiceId: change.externalId,
    newTotal,
  });
  return true;
}

export async function applyExternalDocumentChange(
  deps: DriftDetectorDeps,
  change: AccountingExternalChange
): Promise<void> {
  const mapping = await deps.ledger.findByExternalId('invoice', change.externalId, deps.targetRealm);
  if (!mapping) {
    // Documents created directly in QBO are deliberately ignored.
    deps.stats.unmappedIgnored += 1;
    return;
  }

  const metadata = mapping.metadata ?? {};

  const normalized = isNormalizedDocumentPayload(change.normalized) ? change.normalized : null;
  const providerLabel = providerForAdapterType(deps.adapterType ?? 'quickbooks_online') === 'xero'
    ? 'Xero'
    : 'QuickBooks';

  // QBO voids arrive as plain updates (TotalAmt 0 + PrivateNote "Voided"),
  // not as CDC-deleted entities — treat them as external voids, not drift.
  const payload = change.payload as { TotalAmt?: unknown; PrivateNote?: unknown } | undefined;
  const looksVoided = normalized
    ? normalized.isVoided
    : payload != null &&
      Number(payload.TotalAmt) === 0 &&
      typeof payload.PrivateNote === 'string' &&
      /voided/i.test(payload.PrivateNote);

  if (change.deleted || looksVoided) {
    if (
      mapping.sync_status === MAPPING_SYNC_STATUS.externalVoided ||
      mapping.sync_status === MAPPING_SYNC_STATUS.voided
    ) {
      return;
    }

    const observedAt = new Date().toISOString();
    const outcome = await deps.applyLocalVoid(mapping.alga_entity_id);

    if (outcome.status === 'applied') {
      await deps.ledger.update(mapping.id, {
        syncStatus: MAPPING_SYNC_STATUS.voided,
        metadata: { ...metadata, external_deleted_at: observedAt, voided_at: observedAt, void_source: 'external' }
      });
      deps.stats.externalVoidsApplied += 1;
      // An earlier drift exception on this invoice is moot once it is void.
      await deps.exceptions.resolve('accounting_sync_drift', 'invoice', mapping.alga_entity_id);
      logger.info('[accountingSync] External void mirrored to Alga invoice', {
        tenantId: deps.tenantId,
        invoiceId: mapping.alga_entity_id,
        externalInvoiceId: change.externalId
      });
      return;
    }

    // The void needs a human (payments recorded, consumed credit, used hour
    // blocks...): flag the mapping and file the exception with the reason.
    // The stable code is what is recorded and matched on; the sentence (which
    // names the payment sources) rides along as the hint for the operator.
    const blockedReason = outcome.reasonCode ?? outcome.reason;
    await deps.ledger.update(mapping.id, {
      syncStatus: MAPPING_SYNC_STATUS.externalVoided,
      metadata: {
        ...metadata,
        external_deleted_at: observedAt,
        local_void_blocked_reason: blockedReason,
        local_void_blocked_message: outcome.reason
      }
    });
    deps.stats.driftFound += 1;

    const result = await deps.exceptions.createOrUpdate({
      type: 'accounting_sync_drift',
      entityType: 'invoice',
      entityId: mapping.alga_entity_id,
      title: `Exported invoice was voided or deleted in ${providerLabel} but could not be voided in Alga`,
      context: {
        alga_invoice_id: mapping.alga_entity_id,
        external_invoice_id: change.externalId,
        drift_kind: 'external_voided',
        local_void_blocked_reason: blockedReason,
        resolution_hint: `${outcome.reason} Then void the invoice in Alga.`,
        alga_snapshot: {
          total: metadata.exported_total ?? null,
          doc_number: metadata.doc_number ?? null
        },
        realm: deps.targetRealm
      }
    });
    if (result.created) {
      deps.stats.exceptionsCreated += 1;
    }
    return;
  }

  // Our own deliveries echo back through change polling with the token we stored.
  if (change.syncToken !== undefined && change.syncToken === metadata.sync_token) {
    return;
  }

  const externalTotal = normalized ? normalized.totalAmount : toAmount((change.payload as any)?.TotalAmt);
  const externalDocNumber = normalized
    ? normalized.docNumber
    : ((change.payload as any)?.DocNumber ?? null);
  const snapshotTotal = toAmount(metadata.exported_total);
  const snapshotDocNumber = metadata.doc_number ?? null;

  // Explicit legacy-baseline adoption: mappings written before the delivery
  // snapshot existed (e.g. Xero mappings that only stored invoiceNumber) have
  // no total/doc number to compare against. Rather than silently ignoring
  // every later change, adopt the first observed document as the baseline and
  // record that we did.
  if (snapshotTotal === null && snapshotDocNumber === null) {
    await deps.ledger.update(mapping.id, {
      metadata: {
        ...metadata,
        sync_token: change.syncToken ?? metadata.sync_token,
        exported_total: externalTotal,
        doc_number: externalDocNumber,
        baseline_adopted_at: new Date().toISOString()
      },
      touchSyncedAt: true
    });
    logger.info('[accountingSync] Adopted external document as drift baseline', {
      tenantId: deps.tenantId,
      invoiceId: mapping.alga_entity_id,
      externalInvoiceId: change.externalId
    });
    return;
  }

  const totalChanged =
    externalTotal !== null && snapshotTotal !== null && Math.abs(externalTotal - snapshotTotal) > 0.005;
  const docNumberChanged =
    externalDocNumber !== null && snapshotDocNumber !== null && String(externalDocNumber) !== String(snapshotDocNumber);

  // A mapped invoice using external tax may have had only its tax edited. If
  // every stable identity/net amount still matches the export baseline, apply a
  // tax-only refresh rather than filing drift. Anything else falls through to
  // the existing drift workflow untouched.
  if (totalChanged || docNumberChanged) {
    const rawPayload = (change.payload ?? undefined) as Record<string, unknown> | undefined;
    if (rawPayload) {
      const changeKind = classifyDocumentChange(rawPayload, metadata, externalDocNumber);
      if (changeKind === 'tax_only') {
        const refreshed = await applyTaxOnlyRefresh(deps, mapping, change, metadata, rawPayload);
        if (refreshed) {
          return;
        }
      }
    }
  }

  if (!totalChanged && !docNumberChanged) {
    // Balance/payment churn only — refresh the stored token and move on.
    await deps.ledger.update(mapping.id, {
      metadata: { ...metadata, sync_token: change.syncToken ?? metadata.sync_token },
      touchSyncedAt: true
    });
    return;
  }

  await deps.ledger.update(mapping.id, {
    syncStatus: MAPPING_SYNC_STATUS.drift,
    metadata: {
      ...metadata,
      drift_detected_at: new Date().toISOString(),
      external_observed: {
        total: externalTotal,
        doc_number: externalDocNumber,
        sync_token: change.syncToken ?? null
      }
    }
  });
  deps.stats.driftFound += 1;

  const result = await deps.exceptions.createOrUpdate({
    type: 'accounting_sync_drift',
    entityType: 'invoice',
    entityId: mapping.alga_entity_id,
    title: `Exported invoice was changed in ${providerLabel}`,
    context: {
      alga_invoice_id: mapping.alga_entity_id,
      external_invoice_id: change.externalId,
      drift_kind: docNumberChanged && !totalChanged ? 'doc_number_changed' : 'total_changed',
      alga_snapshot: { total: snapshotTotal, doc_number: snapshotDocNumber },
      external_observed: { total: externalTotal, doc_number: externalDocNumber },
      tax_refresh_refused_reason: metadata.tax_refresh_refused_reason ?? null,
      realm: deps.targetRealm
    }
  });
  if (result.created) {
    deps.stats.exceptionsCreated += 1;
  }

  logger.info('[accountingSync] Drift detected on exported invoice', {
    tenantId: deps.tenantId,
    invoiceId: mapping.alga_entity_id,
    externalInvoiceId: change.externalId,
    totalChanged,
    docNumberChanged
  });
}
