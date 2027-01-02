import type { Knex } from 'knex';
import { v4 as uuid4 } from 'uuid';
import logger from '@alga-psa/core/logger';
import { tenantDb, writeInvoiceAudit } from '@alga-psa/db';
import type { AccountingExternalChange } from '@alga-psa/types';
import { SyncMappingLedger } from './syncMappingLedger';
import { MAPPING_SYNC_STATUS, type AccountingSyncCycleStats } from './accountingSync.types';
import type { SyncExceptionService } from './syncExceptions.types';
import { buildAccountingSettingsHref } from './syncExceptionService';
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
  organisationName?: string | null;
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

/** Refusal recorded when the client has already received the invoice. */
export const TAX_REFRESH_REFUSED_INVOICE_SENT = 'invoice_already_sent';

const TAX_REFRESH_REFUSED_STATUSES = ['paid', 'partially_applied', 'partially_paid', 'cancelled', 'void', 'voided'];
const TAX_REFRESH_ELIGIBLE_STATUSES = ['draft', 'finalized', 'sent', 'overdue', 'open'];
/** Email log statuses that mean the message left Alga for the client. */
const DELIVERED_EMAIL_STATUSES = ['sent', 'delivered', 'opened', 'clicked'];

/**
 * Whether the client has already received this invoice. Used to stop the
 * scheduled tax-only refresh from changing a total the client has seen.
 *
 * Alga gives every finalized invoice the status `sent` (`finalizeInvoice`
 * derives `sent` whether or not anything was emailed), so the status alone
 * does not say the client has the invoice. The rule is:
 *
 * - `overdue` and `open`: received. The invoice is outstanding with the client.
 * - `sent` / `finalized`: received only when an invoice email to the client
 *   was logged (`email_sending_logs` with `entity_type = 'invoice'` for this
 *   invoice and a delivered status: sent, delivered, opened or clicked). A
 *   failed or bounced send does not count. Every invoice email path
 *   (`sendInvoiceEmailAction`, the invoice email job) logs through
 *   `TenantEmailService` with that entity, so the log is the send record.
 * - `draft`: never received.
 *
 * Not covered: a PDF the operator downloaded and handed over outside Alga.
 */
export async function invoiceHasReachedClient(
  trx: Knex | Knex.Transaction,
  tenantId: string,
  invoiceId: string,
  status: unknown,
): Promise<boolean> {
  const normalized = String(status ?? '').toLowerCase();
  if (normalized === 'draft') return false;
  if (normalized === 'overdue' || normalized === 'open') return true;
  const sentEmail = await tenantDb(trx, tenantId).table('email_sending_logs')
    .where({ entity_type: 'invoice', entity_id: invoiceId })
    .whereIn('status', DELIVERED_EMAIL_STATUSES)
    .first('id');
  return Boolean(sentEmail);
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
  if (TAX_REFRESH_REFUSED_STATUSES.includes(status)) {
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

/** One external line's tax as observed in the accounting system. */
type ObservedTaxLine = Required<Pick<LineBaseline, 'chargeId'>> & {
  lineItemId: string | null;
  netAmountCents: number;
  taxAmountCents: number;
  taxType: string | null;
  accountCode: string | null;
  itemCode: string | null;
};

/**
 * A tax-only change that was refused because the client already has the
 * invoice. Kept on the mapping so "Accept tax" can apply exactly what was
 * observed. Cleared whenever the mapping is synced or a newer change arrives.
 */
export interface PendingTaxRefresh {
  external_id: string;
  sync_token: string | null;
  lines: ObservedTaxLine[];
  observed_at: string;
}

function observedTaxLines(baseline: LineBaseline[], payload: Record<string, unknown>): ObservedTaxLine[] {
  const lines = (payload.LineItems as Array<Record<string, unknown>>) ?? [];
  const linesById = new Map<string, Record<string, unknown>>();
  for (const line of lines) {
    if (line.LineItemID !== null && line.LineItemID !== undefined) {
      linesById.set(String(line.LineItemID), line);
    }
  }
  return baseline.map((entry) => {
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
}

function observedTotalMajor(lines: ObservedTaxLine[]): number {
  const cents = lines.reduce((sum, line) => sum + line.netAmountCents + line.taxAmountCents, 0);
  // exported_total is stored in major units (the external document Total).
  return cents / 100;
}

type TaxRefreshOutcome =
  | { applied: true; fromTax: number; toTax: number }
  | { applied: false; refusedReason: string | null };

/**
 * Write observed external tax onto the invoice under its row lock: charge tax,
 * invoice totals, an `external_tax_imports` row and, for a finalized invoice,
 * an `invoice_tax_refreshed_external` audit row that the invoice History
 * shows ("Tax updated from Xero: $X → $Y").
 *
 * `scheduled` (the sync cycle) refuses an invoice the client has already
 * received (`invoice_already_sent`). `accepted` (a person confirmed it from
 * the drift exception) skips only that check. Every other refusal applies to
 * both: refused statuses, credit applied, payments recorded, export in
 * progress, and a tax source other than `external`.
 */
async function applyObservedTaxToInvoice(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    invoiceId: string;
    lines: ObservedTaxLine[];
    adapterType: string;
    externalId: string;
    mode: 'scheduled' | 'accepted';
    userId?: string | null;
  },
): Promise<TaxRefreshOutcome> {
  const { tenantId, invoiceId, lines } = params;
  const invoice = await tenantDb(trx, tenantId).table('invoices')
    .where({ invoice_id: invoiceId })
    .forUpdate()
    .first('invoice_id', 'invoice_number', 'status', 'finalized_at', 'tax_source', 'tax', 'credit_applied', 'currency_code');

  if (!invoice) {
    return { applied: false, refusedReason: null };
  }
  const status = String(invoice.status ?? '').toLowerCase();
  if (!TAX_REFRESH_ELIGIBLE_STATUSES.includes(status)) {
    return { applied: false, refusedReason: null };
  }
  // Only invoices already reconciled to external tax may be corrected; a
  // pending import must go through the normal import path.
  if (invoice.tax_source !== 'external') {
    return { applied: false, refusedReason: null };
  }
  // Money has already moved against this invoice (credit applied, payments
  // recorded) or an export is mid-flight: changing the total would corrupt
  // the balance/credit accounting. Leave it to the operator via drift.
  const unsafe = await taxRefreshUnsafeReason(trx, tenantId, invoiceId, invoice);
  if (unsafe) {
    return { applied: false, refusedReason: unsafe };
  }
  if (params.mode === 'scheduled' && await invoiceHasReachedClient(trx, tenantId, invoiceId, status)) {
    return { applied: false, refusedReason: TAX_REFRESH_REFUSED_INVOICE_SENT };
  }

  const originalTax = Number(invoice.tax ?? 0);

  for (const line of lines) {
    await tenantDb(trx, tenantId).table('invoice_charges')
      .where({ item_id: line.chargeId, invoice_id: invoiceId })
      .update({
        tax_amount: line.taxAmountCents,
        total_price: line.netAmountCents + line.taxAmountCents,
        external_tax_amount: line.taxAmountCents,
        external_tax_code: line.taxType,
        updated_at: trx.fn.now(),
      });
  }

  await distributeExternalTaxToFixedDetails(trx, tenantId, invoiceId);

  const totals = await tenantDb(trx, tenantId).table('invoice_charges')
    .where({ invoice_id: invoiceId })
    .select(
      trx.raw('COALESCE(SUM(net_amount), 0) as subtotal'),
      trx.raw('COALESCE(SUM(COALESCE(external_tax_amount, tax_amount, 0)), 0) as tax'),
    )
    .first();
  const subtotal = Number((totals as any)?.subtotal ?? 0);
  const tax = Number((totals as any)?.tax ?? 0);

  await tenantDb(trx, tenantId).table('invoices')
    .where({ invoice_id: invoiceId })
    .update({
      subtotal,
      tax,
      total_amount: subtotal + tax,
      updated_at: trx.fn.now(),
    });

  await tenantDb(trx, tenantId).table('external_tax_imports').insert({
    import_id: uuid4(),
    tenant: tenantId,
    invoice_id: invoiceId,
    adapter_type: params.adapterType,
    external_invoice_ref: params.externalId,
    imported_at: trx.fn.now(),
    imported_by: params.userId ?? null,
    import_status: 'success',
    original_internal_tax: originalTax,
    imported_external_tax: tax,
    tax_difference: tax - originalTax,
    metadata: {
      reason: params.mode === 'accepted' ? 'accepted_tax_only_refresh' : 'scheduled_tax_only_refresh',
      externalInvoiceId: params.externalId,
    },
    created_at: trx.fn.now(),
    updated_at: trx.fn.now(),
  });

  // A draft's tax is still provisional, so only a finalized invoice gets a
  // visible record of the change.
  if (status !== 'draft') {
    const state = { status: invoice.status ?? null, finalized_at: invoice.finalized_at ?? null };
    await writeInvoiceAudit(trx, tenantId, 'invoice_tax_refreshed_external', {
      invoiceId,
      userId: params.userId ?? null,
      invoiceNumber: invoice.invoice_number ?? null,
      before: state,
      after: state,
      extraDetails: {
        taxChange: {
          adapterType: params.adapterType,
          fromTax: originalTax,
          toTax: tax,
          currencyCode: invoice.currency_code ?? null,
          source: params.mode,
        },
      },
    });
  }

  return { applied: true, fromTax: originalTax, toTax: tax };
}

/** Run in the caller's transaction when given one, else in a short own one. */
async function inTransaction<T>(knex: Knex, work: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  const maybeTrx = knex as unknown as { commit?: unknown; rollback?: unknown };
  return typeof maybeTrx.commit === 'function' && typeof maybeTrx.rollback === 'function'
    ? work(knex as unknown as Knex.Transaction)
    : knex.transaction(work);
}

/** After a refresh: the observed document becomes the baseline and drift is closed. */
async function adoptRefreshedBaseline(
  ledger: SyncMappingLedger,
  exceptions: SyncExceptionService,
  mapping: { id: string; alga_entity_id: string },
  metadata: Record<string, any>,
  lines: ObservedTaxLine[],
  syncToken: string | null | undefined,
): Promise<void> {
  const {
    tax_refresh_refused_reason: _refused,
    pending_tax_refresh: _pending,
    ...rest
  } = metadata;
  await ledger.update(mapping.id, {
    syncStatus: MAPPING_SYNC_STATUS.synced,
    metadata: {
      ...rest,
      exported_total: observedTotalMajor(lines),
      sync_token: syncToken ?? metadata.sync_token,
      line_baseline: lines.map((line) => ({ ...line })),
      tax_refreshed_at: new Date().toISOString(),
    },
    touchSyncedAt: true,
  });
  await exceptions.resolve('accounting_sync_drift', 'invoice', mapping.alga_entity_id);
}

/**
 * Apply a tax-only external change found by the scheduled cycle. Returns false
 * when the invoice may not be refreshed (the change then stays drift); a
 * refusal reason, if any, is left on `metadata.tax_refresh_refused_reason`,
 * and an `invoice_already_sent` refusal also keeps the observed tax as
 * `metadata.pending_tax_refresh` for "Accept tax".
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

  const lines = observedTaxLines(metadata.line_baseline as LineBaseline[], payload);
  const newTotalMajor = observedTotalMajor(lines);

  if (
    metadata.exported_total !== null &&
    metadata.exported_total !== undefined &&
    Math.abs(Number(metadata.exported_total) - newTotalMajor) <= 0.005 &&
    change.syncToken !== undefined &&
    change.syncToken === metadata.sync_token
  ) {
    return false;
  }

  const outcome = await inTransaction(knex, (trx) => applyObservedTaxToInvoice(trx, {
    tenantId: deps.tenantId,
    invoiceId: mapping.alga_entity_id,
    lines,
    adapterType: deps.adapterType ?? 'quickbooks_online',
    externalId: change.externalId,
    mode: 'scheduled',
  }));

  // `=== false` (not `!applied`) so the union narrows under non-strict tsconfigs (ee/server).
  if (outcome.applied === false) {
    if (outcome.refusedReason) {
      metadata.tax_refresh_refused_reason = outcome.refusedReason;
      if (outcome.refusedReason === TAX_REFRESH_REFUSED_INVOICE_SENT) {
        const pending: PendingTaxRefresh = {
          external_id: change.externalId,
          sync_token: change.syncToken ?? null,
          lines,
          observed_at: new Date().toISOString(),
        };
        metadata.pending_tax_refresh = pending;
      }
      logger.info('[accountingSync] Tax-only refresh refused; filing drift instead', {
        tenantId: deps.tenantId,
        invoiceId: mapping.alga_entity_id,
        reason: outcome.refusedReason,
      });
    }
    return false;
  }

  await adoptRefreshedBaseline(deps.ledger, deps.exceptions, mapping, metadata, lines, change.syncToken);
  logger.info('[accountingSync] Applied tax-only refresh from external invoice', {
    tenantId: deps.tenantId,
    invoiceId: mapping.alga_entity_id,
    externalInvoiceId: change.externalId,
    newTotal: Math.round(newTotalMajor * 100),
  });
  return true;
}

export type AcceptPendingTaxRefreshResult =
  | { applied: true; fromTax: number; toTax: number }
  | { applied: false; reason: 'no_pending_tax_refresh' | 'not_applicable' | string };

/**
 * "Accept tax" on a drift exception filed because the client already had the
 * invoice (`invoice_already_sent`). Applies the observed tax-only change with
 * the same guards as the scheduled refresh, re-checked now (a payment, credit
 * or export since the drift was filed refuses it), and writes the same audit
 * record attributed to the accepting user.
 */
export async function acceptPendingTaxRefresh(params: {
  knex: Knex;
  tenantId: string;
  adapterType: string;
  ledger: SyncMappingLedger;
  exceptions: SyncExceptionService;
  mapping: { id: string; alga_entity_id: string; sync_status?: string | null; metadata?: Record<string, any> | null };
  userId: string | null;
}): Promise<AcceptPendingTaxRefreshResult> {
  const metadata = params.mapping.metadata ?? {};
  const pending = metadata.pending_tax_refresh as PendingTaxRefresh | undefined;
  if (
    params.mapping.sync_status !== MAPPING_SYNC_STATUS.drift ||
    metadata.tax_refresh_refused_reason !== TAX_REFRESH_REFUSED_INVOICE_SENT ||
    !pending ||
    !Array.isArray(pending.lines) ||
    pending.lines.length === 0
  ) {
    return { applied: false, reason: 'no_pending_tax_refresh' };
  }

  const outcome = await inTransaction(params.knex, (trx) => applyObservedTaxToInvoice(trx, {
    tenantId: params.tenantId,
    invoiceId: params.mapping.alga_entity_id,
    lines: pending.lines,
    adapterType: params.adapterType,
    externalId: pending.external_id,
    mode: 'accepted',
    userId: params.userId,
  }));
  // `=== false` (not `!applied`) so the union narrows under non-strict tsconfigs (ee/server).
  if (outcome.applied === false) {
    return { applied: false, reason: outcome.refusedReason ?? 'not_applicable' };
  }

  await adoptRefreshedBaseline(
    params.ledger, params.exceptions, params.mapping, metadata, pending.lines, pending.sync_token,
  );
  logger.info('[accountingSync] Accepted external tax-only change', {
    tenantId: params.tenantId,
    invoiceId: params.mapping.alga_entity_id,
    externalInvoiceId: pending.external_id,
  });
  return outcome;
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
  const adapterType = deps.adapterType ?? 'quickbooks_online';
  const providerLabel = providerForAdapterType(adapterType) === 'xero'
    ? 'Xero'
    : 'QuickBooks';

  const lookupInvoiceAndClient = async (invoiceId: string) => {
    if (!deps.knex) return { invoiceNumber: null, clientId: null, clientName: null, currencyCode: null };
    try {
      const inv = await tenantDb(deps.knex, deps.tenantId)
        .table('invoices')
        .where({ invoice_id: invoiceId })
        .select('invoice_number', 'client_id', 'currency_code')
        .first<{ invoice_number?: string | null; client_id?: string | null; currency_code?: string | null } | undefined>();
      const client = inv?.client_id
        ? await tenantDb(deps.knex, deps.tenantId)
            .table('clients')
            .where({ client_id: inv.client_id })
            .select('client_name')
            .first<{ client_name?: string | null } | undefined>()
        : undefined;
      return {
        invoiceNumber: inv?.invoice_number ?? null,
        clientId: inv?.client_id ?? null,
        clientName: client?.client_name ?? null,
        currencyCode: inv?.currency_code ?? null,
      };
    } catch {
      return { invoiceNumber: null, clientId: null, clientName: null, currencyCode: null };
    }
  };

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
      await deps.exceptions.resolve('accounting_sync_drift', 'invoice', mapping.alga_entity_id, {
        adapterType,
        targetRealm: deps.targetRealm,
      });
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

    const invInfo = await lookupInvoiceAndClient(mapping.alga_entity_id);
    const invoiceNumber = invInfo.invoiceNumber ?? (metadata.doc_number ? String(metadata.doc_number) : null);
    const exportedTotalCents =
      metadata.exported_total !== null && metadata.exported_total !== undefined && Number.isFinite(Number(metadata.exported_total))
        ? Math.round(Number(metadata.exported_total) * 100)
        : null;

    const result = await deps.exceptions.createOrUpdate({
      type: 'accounting_sync_drift',
      entityType: 'invoice',
      entityId: mapping.alga_entity_id,
      title: `Exported invoice was voided or deleted in ${providerLabel} but could not be voided in Alga`,
      context: {
        adapter_type: adapterType,
        provider_label: providerLabel,
        organisation_name: deps.organisationName ?? null,
        direction: 'inbound',
        occurred_at: change.updatedAt ?? observedAt,
        summary_code: 'external_voided',
        what_happened: `Invoice${invoiceNumber ? ` ${invoiceNumber}` : ''} (${providerLabel} Invoice ID: ${change.externalId}) was voided or deleted in ${providerLabel}, but Alga could not void it automatically: ${outcome.reason}`,
        impact: `The invoice remains active in Alga while voided in ${providerLabel}.`,
        next_step: `${outcome.reason} Then void the invoice in Alga.`,
        alga_invoice_id: mapping.alga_entity_id,
        alga_invoice_number: invoiceNumber,
        alga_client_id: invInfo.clientId,
        client_name: invInfo.clientName,
        external_invoice_id: change.externalId,
        external_invoice_number: metadata.doc_number ?? null,
        amount_cents: exportedTotalCents,
        currency_code: invInfo.currencyCode,
        drift_kind: 'external_voided',
        local_void_blocked_reason: blockedReason,
        resolution_hint: `${outcome.reason} Then void the invoice in Alga.`,
        alga_snapshot: {
          total: metadata.exported_total ?? null,
          doc_number: metadata.doc_number ?? null
        },
        realm: deps.targetRealm,
        record_links: {
          client_href: invInfo.clientId ? `/msp/clients/${encodeURIComponent(invInfo.clientId)}` : null,
          invoice_href: `/msp/invoices/${encodeURIComponent(mapping.alga_entity_id)}`,
          settings_href: buildAccountingSettingsHref(adapterType),
        }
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
  // A newer external change supersedes any earlier refused refresh.
  delete metadata.tax_refresh_refused_reason;
  delete metadata.pending_tax_refresh;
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

  const driftKind = docNumberChanged && !totalChanged ? 'doc_number_changed' : 'total_changed';
  const invInfo = await lookupInvoiceAndClient(mapping.alga_entity_id);
  const invoiceNumber = invInfo.invoiceNumber ?? (snapshotDocNumber ? String(snapshotDocNumber) : null);
  const externalTotalCents =
    externalTotal !== null && Number.isFinite(externalTotal) ? Math.round(externalTotal * 100) : null;

  const result = await deps.exceptions.createOrUpdate({
    type: 'accounting_sync_drift',
    entityType: 'invoice',
    entityId: mapping.alga_entity_id,
    title: `Exported invoice was changed in ${providerLabel}`,
    context: {
      adapter_type: adapterType,
      provider_label: providerLabel,
      organisation_name: deps.organisationName ?? null,
      direction: 'inbound',
      occurred_at: change.updatedAt ?? new Date().toISOString(),
      summary_code: driftKind === 'doc_number_changed' ? 'drift_doc_number_changed' : 'drift_total_changed',
      what_happened:
        driftKind === 'doc_number_changed'
          ? `Invoice${invoiceNumber ? ` ${invoiceNumber}` : ''} (${providerLabel} Invoice ID: ${change.externalId}) changed its document number in ${providerLabel} from ${snapshotDocNumber ?? '—'} to ${externalDocNumber ?? '—'}.`
          : `Invoice${invoiceNumber ? ` ${invoiceNumber}` : ''} (${providerLabel} Invoice ID: ${change.externalId}) changed in ${providerLabel} (exported total ${snapshotTotal ?? '—'} vs ${providerLabel} total ${externalTotal ?? '—'}).`,
      impact: `Alga and ${providerLabel} now disagree on this invoice; automatic updates are paused until resolved.`,
      next_step: `Open the invoice in Alga to compare with ${providerLabel}, then accept the ${providerLabel} version or re-export from Alga.`,
      alga_invoice_id: mapping.alga_entity_id,
      alga_invoice_number: invoiceNumber,
      alga_client_id: invInfo.clientId,
      client_name: invInfo.clientName,
      external_invoice_id: change.externalId,
      external_invoice_number: externalDocNumber ? String(externalDocNumber) : null,
      amount_cents: externalTotalCents,
      currency_code: invInfo.currencyCode,
      drift_kind: driftKind,
      alga_snapshot: { total: snapshotTotal, doc_number: snapshotDocNumber },
      external_observed: { total: externalTotal, doc_number: externalDocNumber },
      tax_refresh_refused_reason: metadata.tax_refresh_refused_reason ?? null,
      realm: deps.targetRealm,
      record_links: {
        client_href: invInfo.clientId ? `/msp/clients/${encodeURIComponent(invInfo.clientId)}` : null,
        invoice_href: `/msp/invoices/${encodeURIComponent(mapping.alga_entity_id)}`,
        settings_href: buildAccountingSettingsHref(adapterType),
      }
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
