/**
 * Tenant-scoped invoice protection, finalization-time 4-component version
 * recheck, and durable protected-period correction-issue services for
 * marketplace-bound recurring billing (plan pl-1c2265e9, slice S11, feature F025).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 * Dark slice: invoked only for marketplace-bound items; zero HTTP routes, UI,
 * menus, or background schedules; unbound invoices and CE builds are untouched.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { marketplaceCatalogTables } from './catalogMappingRepository';
import { getMarketplaceConnection, marketplaceTables } from './evidenceRepository';
import { marketplacePoolAllocationTables } from './poolAllocationRepository';
import { marketplacePricingTables } from './pricingPolicyRepository';
import {
  getContractItemBinding,
  marketplaceContractBindingTables,
  type MarketplaceContractItemBindingRow,
} from './contractBindingRepository';
import { reconcileContractItemBindingForPeriod } from './reconciliationEngine';
import {
  marketplaceReconciliationIssueTables,
  type MarketplaceReconciliationIssueHistoryRow,
  type MarketplaceReconciliationIssueRow,
} from './reconciliationIssueService';
import {
  assertReconciliationIssuePeriod,
  parseIssueTimestampMs,
  type MarketplaceIssueOpenedTransition,
  type MarketplaceIssueOpenedTransitionHook,
  type MarketplaceIssueRecordReferences,
} from './reconciliationIssueContracts';
import {
  MARKETPLACE_PROTECTED_PERIOD_ISSUE_CATEGORY,
  buildProtectedPeriodCorrectionDetailsPure,
  classifyInvoiceProtectionPure,
  compareMarketplaceFinalizationVersionExpectationPure,
  computeMarketplaceBoundInvoiceVersionStampPure,
  computeProtectedPeriodCorrectionFingerprint,
  issueCodeForCorrectionKind,
  type ComputeBoundItemVersionInput,
  type MarketplaceBoundInvoiceVersionStamp,
  type MarketplaceCorrectionIssueKind,
  type MarketplaceFinalizationCheckResult,
  type MarketplaceFinalizationConflictCode,
  type MarketplaceFinalizationDriftDetail,
  type MarketplaceFinalizationVersionDimension,
  type MarketplaceFinalizationVersionExpectation,
  type MarketplaceInvoiceProtectionReason,
  type MarketplaceOriginalChargeReference,
  type MarketplaceProtectedInvoiceSnapshot,
  type MarketplaceProtectedPeriodCorrectionDetails,
  type MarketplaceProtectedPeriodDelta,
  type MarketplaceProtectedPeriodSourceEvidence,
  type MarketplaceProtectedRevisionReference,
} from './invoiceProtectionContracts';

// ── Internal Date & Table Utilities ──────────────────────────────────────────

const LEGACY_ADJUSTMENTS_TABLE = 'contract_recurring_unit_adjustments';
const SEGMENT_ADJUSTMENTS_TABLE = 'contract_recurring_unit_adjustment_segments';
const ASSIGNMENT_REVISIONS_TABLE = 'contract_assignment_unit_pricing_revisions';

function dateOnly(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const str = String(value ?? '').trim();
  return str.length >= 10 ? str.slice(0, 10) : str;
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const str = String(value).trim();
  if (!str) return null;
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? str : new Date(parsed).toISOString();
}

function addDaysUtc(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

async function hasTableSafe(
  conn: Knex | Knex.Transaction,
  tableName: string
): Promise<boolean> {
  if (!conn || typeof (conn as Knex).schema?.hasTable !== 'function') return false;
  try {
    return await (conn as Knex).schema.hasTable(tableName);
  } catch {
    return false;
  }
}

async function runInTransaction<T>(
  conn: Knex | Knex.Transaction,
  work: (trx: Knex.Transaction) => Promise<T>
): Promise<T> {
  if ((conn as { isTransaction?: boolean }).isTransaction) {
    return work(conn as Knex.Transaction);
  }
  return withTransaction(conn as Knex, work);
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

async function inspectInvoiceAccountingProtection(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string
): Promise<{ hasAccountingMapping: boolean; hasExportInProgress: boolean }> {
  const db = tenantDb(conn, tenant);
  let hasExportInProgress = false;
  let hasAccountingMapping = false;

  if (
    (await hasTableSafe(conn, 'accounting_export_lines')) &&
    (await hasTableSafe(conn, 'accounting_export_batches'))
  ) {
    const inProgressQuery = db.table('accounting_export_lines as line');
    db.tenantJoin(
      inProgressQuery,
      'accounting_export_batches as batch',
      'batch.batch_id',
      'line.batch_id'
    );
    const inProgress = await inProgressQuery
      .where({
        'line.document_id': invoiceId,
        'batch.status': 'validating',
      })
      .first('line.line_id');
    hasExportInProgress = Boolean(inProgress);

    const fileExportQuery = db.table('accounting_export_lines as line');
    db.tenantJoin(
      fileExportQuery,
      'accounting_export_batches as batch',
      'batch.batch_id',
      'line.batch_id'
    );
    const fileExport = await fileExportQuery
      .where({ 'line.document_id': invoiceId })
      .whereIn('batch.adapter_type', [
        'quickbooks_csv',
        'quickbooks_desktop',
        'xero_csv',
      ])
      .where((qb) => {
        qb.whereIn('line.status', ['delivered', 'posted']).orWhereIn(
          'batch.status',
          ['delivered', 'posted']
        );
      })
      .first('line.line_id');
    if (fileExport) {
      hasAccountingMapping = true;
    }
  }

  if (!hasAccountingMapping && (await hasTableSafe(conn, 'tenant_external_entity_mappings'))) {
    const mapped = await db
      .table('tenant_external_entity_mappings')
      .where({
        alga_entity_type: 'invoice',
        alga_entity_id: invoiceId,
      })
      .first('id');
    hasAccountingMapping = Boolean(mapped);
  }

  return { hasAccountingMapping, hasExportInProgress };
}

// ── Protected Invoice Discovery for a Binding Period ─────────────────────────

export interface FindProtectedInvoicesForBindingPeriodInput {
  readonly clientId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId?: string | null;
  readonly periodStartDate: string;
  readonly periodEndDate: string;
}

export interface ProtectedInvoicePeriodMatch {
  readonly invoice: MarketplaceProtectedInvoiceSnapshot;
  readonly originalCharges: readonly MarketplaceOriginalChargeReference[];
  readonly settledAdjustmentIds: readonly string[];
  readonly revisionReferences: readonly MarketplaceProtectedRevisionReference[];
  readonly totalBilledQuantity: number | null;
  readonly effectiveBilledUnitRateMinorUnits: number | null;
  readonly totalBilledNetAmountMinorUnits: number;
}

/**
 * Find every protected (`issued`, `paid`, or `exported`) invoice covering
 * `[periodStartDate, periodEndDate)` for a specific client contract item,
 * together with its original charge items, settled adjustment rows, and
 * revision references.
 */
export async function findProtectedInvoicesForBindingPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: FindProtectedInvoicesForBindingPeriodInput
): Promise<ProtectedInvoicePeriodMatch[]> {
  const db = tenantDb(conn, tenant);
  const candidateInvoiceIds = new Set<string>();

  // 1. Recurring charge details covering [periodStartDate, periodEndDate)
  const detailQuery = db.table('invoice_charge_details as detail');
  db.tenantJoin(detailQuery, 'invoice_charges as charge', 'charge.item_id', 'detail.item_id');
  db.tenantJoin(detailQuery, 'invoices as inv', 'inv.invoice_id', 'charge.invoice_id');
  db.tenantJoin(
    detailQuery,
    'contract_line_service_configuration as cfg',
    'cfg.config_id',
    'detail.config_id'
  );
  detailQuery
    .where('inv.client_id', input.clientId)
    .where('cfg.contract_line_id', input.contractLineId)
    .where('detail.service_id', input.serviceId)
    .where((qb) => {
      qb.where('charge.client_contract_id', input.clientContractId).orWhere(
        'inv.client_contract_id',
        input.clientContractId
      );
    })
    .where('detail.service_period_start', '<', input.periodEndDate)
    .where('detail.service_period_end', '>=', input.periodStartDate);
  if (input.configId) {
    detailQuery.where('detail.config_id', input.configId);
  }
  const detailInvoices = (await detailQuery
    .distinct('inv.invoice_id')
    .select('inv.invoice_id')) as Array<{ invoice_id: string }>;
  for (const row of detailInvoices) {
    candidateInvoiceIds.add(String(row.invoice_id));
  }

  // 2. Settled mid-period adjustments (legacy + multi-segment) overlapping the period
  const adjTables: string[] = [];
  if (await hasTableSafe(conn, LEGACY_ADJUSTMENTS_TABLE)) adjTables.push(LEGACY_ADJUSTMENTS_TABLE);
  if (await hasTableSafe(conn, SEGMENT_ADJUSTMENTS_TABLE)) adjTables.push(SEGMENT_ADJUSTMENTS_TABLE);
  for (const tableName of adjTables) {
    const adjQuery = db
      .table(tableName)
      .where({
        contract_line_id: input.contractLineId,
        service_id: input.serviceId,
        status: 'settled',
      })
      .whereNotNull('settled_invoice_id')
      .where('adjustment_period_start', '<', input.periodEndDate)
      .where('adjustment_period_end', '>', input.periodStartDate)
      .where((qb) => {
        qb.where('client_contract_id', input.clientContractId).orWhereNull('client_contract_id');
      });
    if (input.configId) {
      adjQuery.where('config_id', input.configId);
    }
    const settledRows = (await adjQuery.distinct('settled_invoice_id').select('settled_invoice_id')) as Array<{
      settled_invoice_id: string | null;
    }>;
    for (const row of settledRows) {
      if (row.settled_invoice_id) candidateInvoiceIds.add(String(row.settled_invoice_id));
    }
  }

  // 3. Billed/locked recurring_service_periods pointing to an invoice for this client
  if (await hasTableSafe(conn, 'recurring_service_periods')) {
    const rspQuery = db.table('recurring_service_periods as rsp');
    db.tenantJoin(rspQuery, 'invoices as inv', 'inv.invoice_id', 'rsp.invoice_id');
    const rspRows = (await rspQuery
      .where('rsp.obligation_id', input.contractLineId)
      .where('inv.client_id', input.clientId)
      .whereIn('rsp.lifecycle_state', ['billed', 'locked'])
      .where('rsp.service_period_start', '<', input.periodEndDate)
      .where('rsp.service_period_end', '>', input.periodStartDate)
      .distinct('inv.invoice_id')
      .select('inv.invoice_id')) as Array<{ invoice_id: string }>;
    for (const row of rspRows) {
      candidateInvoiceIds.add(String(row.invoice_id));
    }
  }

  if (candidateInvoiceIds.size === 0) {
    return [];
  }

  const invoiceRows = (await db
    .table('invoices')
    .whereIn('invoice_id', Array.from(candidateInvoiceIds))
    .orderBy('created_at', 'asc')
    .orderBy('invoice_id', 'asc')
    .select(
      'invoice_id',
      'invoice_number',
      'status',
      'finalized_at',
      'currency_code',
      'subtotal',
      'tax',
      'total_amount',
      'billing_period_start',
      'billing_period_end'
    )) as Array<{
    invoice_id: string;
    invoice_number: string | null;
    status: string | null;
    finalized_at: Date | string | null;
    currency_code: string | null;
    subtotal: number | string | null;
    tax: number | string | null;
    total_amount: number | string | null;
    billing_period_start: Date | string | null;
    billing_period_end: Date | string | null;
  }>;

  const matches: ProtectedInvoicePeriodMatch[] = [];

  for (const inv of invoiceRows) {
    const accounting = await inspectInvoiceAccountingProtection(conn, tenant, inv.invoice_id);
    const classification = classifyInvoiceProtectionPure({
      status: inv.status,
      finalizedAt: inv.finalized_at,
      hasAccountingMapping: accounting.hasAccountingMapping,
      hasExportInProgress: accounting.hasExportInProgress,
    });
    if (!classification.isProtected || !classification.reason) {
      continue;
    }

    const invoiceSnapshot: MarketplaceProtectedInvoiceSnapshot = {
      invoiceId: String(inv.invoice_id),
      invoiceNumber: inv.invoice_number ? String(inv.invoice_number) : null,
      invoiceStatus: String(inv.status ?? 'unknown'),
      finalizedAt: isoOrNull(inv.finalized_at),
      protectionReason: classification.reason,
      currencyCode: inv.currency_code ? String(inv.currency_code) : null,
      subtotalMinorUnits: Math.round(Number(inv.subtotal ?? 0)),
      taxMinorUnits: Math.round(Number(inv.tax ?? 0)),
      totalAmountMinorUnits: Math.round(Number(inv.total_amount ?? 0)),
      billingPeriodStart: inv.billing_period_start ? dateOnly(inv.billing_period_start) : null,
      billingPeriodEnd: inv.billing_period_end ? dateOnly(inv.billing_period_end) : null,
    };

    // Load original charges (recurring + contract_change) on this protected invoice
    const chargeRows = (await db
      .table('invoice_charges')
      .where({ invoice_id: inv.invoice_id, service_id: input.serviceId })
      .where((qb) => {
        qb.where('client_contract_id', input.clientContractId).orWhereNull('client_contract_id');
      })
      .orderBy('item_id', 'asc')
      .select(
        'item_id',
        'service_id',
        'client_contract_id',
        'quantity',
        'unit_price',
        'net_amount',
        'adjustment_source_kind',
        'adjustment_source_id',
        'adjustment_source_revision',
        'adjustment_period_start',
        'adjustment_period_end',
        'manual_line_metadata'
      )) as Array<{
      item_id: string;
      service_id: string | null;
      client_contract_id: string | null;
      quantity: number | string | null;
      unit_price: number | string | null;
      net_amount: number | string | null;
      adjustment_source_kind: string | null;
      adjustment_source_id: string | null;
      adjustment_source_revision: number | string | null;
      adjustment_period_start: Date | string | null;
      adjustment_period_end: Date | string | null;
      manual_line_metadata: unknown;
    }>;

    const chargeItemIds = chargeRows.map((c) => String(c.item_id));
    let detailRows: Array<{
      item_id: string;
      config_id: string | null;
      quantity: number | string | null;
      rate: number | string | null;
      service_period_start: Date | string | null;
      service_period_end: Date | string | null;
    }> = [];
    if (chargeItemIds.length > 0) {
      const chargeDetailQuery = db.table('invoice_charge_details as detail');
      db.tenantJoin(
        chargeDetailQuery,
        'contract_line_service_configuration as cfg',
        'cfg.config_id',
        'detail.config_id'
      );
      chargeDetailQuery
        .whereIn('detail.item_id', chargeItemIds)
        .where('cfg.contract_line_id', input.contractLineId)
        .orderBy('detail.item_detail_id', 'asc');
      if (input.configId) {
        chargeDetailQuery.where('detail.config_id', input.configId);
      }
      detailRows = (await chargeDetailQuery.select(
        'detail.item_id',
        'detail.config_id',
        'detail.quantity',
        'detail.rate',
        'detail.service_period_start',
        'detail.service_period_end'
      )) as typeof detailRows;
    }
    const detailByItemId = new Map(detailRows.map((d) => [String(d.item_id), d]));

    // Load settled adjustment rows belonging to this invoice
    const settledAdjByChargeId = new Map<
      string,
      {
        adjustment_id: string;
        revision_id: string;
        revision_version: number;
        segment_key: string | null;
        config_id: string | null;
        settled_charge_id: string | null;
      }
    >();
    const settledAdjBySourceId = new Map<
      string,
      {
        adjustment_id: string;
        revision_id: string;
        revision_version: number;
        segment_key: string | null;
        config_id: string | null;
        settled_charge_id: string | null;
      }
    >();
    const allSettledAdjIds = new Set<string>();
    const revisionRefMap = new Map<string, MarketplaceProtectedRevisionReference>();

    for (const tableName of adjTables) {
      const cols = [
        'adjustment_id',
        'revision_id',
        'revision_version',
        'config_id',
        'settled_charge_id',
        'adjustment_period_end',
        ...(tableName === SEGMENT_ADJUSTMENTS_TABLE ? ['segment_key'] : []),
      ];
      const settledQuery = db
        .table(tableName)
        .where({
          settled_invoice_id: inv.invoice_id,
          contract_line_id: input.contractLineId,
          service_id: input.serviceId,
          status: 'settled',
        })
        .where((qb) => {
          qb.where('client_contract_id', input.clientContractId).orWhereNull('client_contract_id');
        });
      if (input.configId) {
        settledQuery.where('config_id', input.configId);
      }
      const settledRows = (await settledQuery.select(...cols)) as Array<{
        adjustment_id: string;
        revision_id: string;
        revision_version: number | string;
        config_id: string | null;
        settled_charge_id: string | null;
        adjustment_period_end: Date | string | null;
        segment_key?: string | null;
      }>;

      for (const adj of settledRows) {
        if (input.configId && adj.config_id !== input.configId) continue;
        const entry = {
          adjustment_id: String(adj.adjustment_id),
          revision_id: String(adj.revision_id),
          revision_version: Number(adj.revision_version ?? 1),
          segment_key: adj.segment_key ? String(adj.segment_key) : null,
          config_id: adj.config_id ? String(adj.config_id) : null,
          settled_charge_id: adj.settled_charge_id ? String(adj.settled_charge_id) : null,
        };
        allSettledAdjIds.add(entry.adjustment_id);
        if (entry.settled_charge_id) {
          settledAdjByChargeId.set(entry.settled_charge_id, entry);
        }
        const sourceKey = entry.segment_key ? entry.adjustment_id : entry.revision_id;
        settledAdjBySourceId.set(sourceKey, entry);
        revisionRefMap.set(`assignment:${entry.revision_id}:${entry.revision_version}`, {
          revisionId: entry.revision_id,
          revisionVersion: entry.revision_version,
          scope: 'assignment',
          effectivePeriodStart: adj.adjustment_period_end
            ? dateOnly(adj.adjustment_period_end)
            : input.periodEndDate,
        });
      }
    }

    // Also inspect effective standing revisions covering periodStartDate
    const loadRevs = async (
      tableName: string,
      scope: 'assignment' | 'contract_line',
      extraWhere: Record<string, unknown>
    ) => {
      if (!(await hasTableSafe(conn, tableName))) return;
      const q = db
        .table(tableName)
        .where({
          contract_line_id: input.contractLineId,
          service_id: input.serviceId,
          ...extraWhere,
        })
        .where('effective_period_start', '<=', input.periodStartDate)
        .orderBy('effective_period_start', 'desc')
        .orderBy('version', 'desc')
        .first<{
          revision_id: string;
          version: number | string;
          effective_period_start: Date | string;
        } | undefined>('revision_id', 'version', 'effective_period_start');
      const rev = await q;
      if (rev) {
        const key = `${scope}:${rev.revision_id}:${Number(rev.version ?? 1)}`;
        if (!revisionRefMap.has(key)) {
          revisionRefMap.set(key, {
            revisionId: String(rev.revision_id),
            revisionVersion: Number(rev.version ?? 1),
            scope,
            effectivePeriodStart: dateOnly(rev.effective_period_start),
          });
        }
      }
    };
    const configWhere = input.configId ? { config_id: input.configId } : {};
    await loadRevs(ASSIGNMENT_REVISIONS_TABLE, 'assignment', {
      client_contract_id: input.clientContractId,
      ...configWhere,
    });
    await loadRevs('contract_line_unit_pricing_revisions', 'contract_line', configWhere);

    const originalCharges: MarketplaceOriginalChargeReference[] = [];
    let recurringQuantity: number | null = null;
    let recurringUnitRate: number | null = null;
    let totalNet = 0;

    for (const charge of chargeRows) {
      const chargeItemId = String(charge.item_id);
      const detail = detailByItemId.get(chargeItemId);
      if (input.configId && detail && detail.config_id !== input.configId) {
        continue;
      }
      const isContractChange = charge.adjustment_source_kind === 'contract_change';
      if (!isContractChange && !detail) {
        continue;
      }
      const meta = parseJsonObject(charge.manual_line_metadata);
      const candidateBySource = charge.adjustment_source_id
        ? settledAdjBySourceId.get(String(charge.adjustment_source_id))
        : undefined;
      const settledAdj =
        settledAdjByChargeId.get(chargeItemId) ??
        (candidateBySource &&
        (!candidateBySource.settled_charge_id ||
          candidateBySource.settled_charge_id === chargeItemId)
          ? candidateBySource
          : undefined);
      if (isContractChange && !settledAdj) {
        continue;
      }

      const qty = Number(detail?.quantity ?? charge.quantity ?? 0);
      const unitPrice = Math.round(Number(detail?.rate ?? charge.unit_price ?? 0));
      const netAmount = Math.round(Number(charge.net_amount ?? 0));
      totalNet += netAmount;

      if (!isContractChange) {
        recurringQuantity = (recurringQuantity ?? 0) + qty;
        recurringUnitRate = unitPrice;
      }

      originalCharges.push({
        itemId: String(charge.item_id),
        serviceId: charge.service_id ? String(charge.service_id) : null,
        clientContractId: charge.client_contract_id ? String(charge.client_contract_id) : null,
        configId: detail?.config_id
          ? String(detail.config_id)
          : settledAdj?.config_id ?? (input.configId ?? null),
        chargeKind: isContractChange ? 'contract_change' : 'recurring',
        adjustmentSourceKind: charge.adjustment_source_kind
          ? String(charge.adjustment_source_kind)
          : null,
        adjustmentSourceId: charge.adjustment_source_id
          ? String(charge.adjustment_source_id)
          : null,
        adjustmentSourceRevision:
          charge.adjustment_source_revision != null
            ? Number(charge.adjustment_source_revision)
            : null,
        settledAdjustmentId:
          settledAdj?.adjustment_id ??
          (typeof meta.adjustmentId === 'string' ? meta.adjustmentId : null),
        revisionId:
          settledAdj?.revision_id ??
          (typeof meta.revisionId === 'string' ? meta.revisionId : null),
        revisionVersion:
          settledAdj?.revision_version ??
          (charge.adjustment_source_revision != null
            ? Number(charge.adjustment_source_revision)
            : null),
        segmentKey:
          settledAdj?.segment_key ??
          (typeof meta.segmentKey === 'string' ? meta.segmentKey : null),
        quantity: qty,
        unitPriceMinorUnits: unitPrice,
        netAmountMinorUnits: netAmount,
        servicePeriodStart: detail?.service_period_start
          ? dateOnly(detail.service_period_start)
          : charge.adjustment_period_start
            ? dateOnly(charge.adjustment_period_start)
            : null,
        servicePeriodEnd: detail?.service_period_end
          ? dateOnly(detail.service_period_end)
          : charge.adjustment_period_end
            ? dateOnly(charge.adjustment_period_end)
            : null,
      });
    }

    matches.push({
      invoice: invoiceSnapshot,
      originalCharges,
      settledAdjustmentIds: Array.from(allSettledAdjIds).sort(),
      revisionReferences: Array.from(revisionRefMap.values()).sort((a, b) =>
        a.revisionId.localeCompare(b.revisionId)
      ),
      totalBilledQuantity: recurringQuantity,
      effectiveBilledUnitRateMinorUnits: recurringUnitRate,
      totalBilledNetAmountMinorUnits: totalNet,
    });
  }

  return matches;
}

// ── Durable Correction Issue Persistence (S9 + S14 Compatible) ───────────────

export interface RecordProtectedPeriodCorrectionIssueInput {
  readonly binding: MarketplaceContractItemBindingRow;
  readonly clientId: string;
  readonly configId: string | null;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly correctionKind: MarketplaceCorrectionIssueKind;
  readonly protectedMatch: ProtectedInvoicePeriodMatch;
  readonly delta: MarketplaceProtectedPeriodDelta;
  readonly sourceEvidence: MarketplaceProtectedPeriodSourceEvidence;
  readonly summary?: string;
  readonly guidance?: string;
  readonly occurredAt?: Date | string;
  readonly actor?: string | null;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface RecordProtectedPeriodCorrectionIssueResult {
  readonly issue: MarketplaceReconciliationIssueRow;
  readonly historyEntry: MarketplaceReconciliationIssueHistoryRow | null;
  readonly action: 'opened' | 'reopened' | 'refreshed';
  readonly openedTransition: MarketplaceIssueOpenedTransition | null;
  readonly correctionDetails: MarketplaceProtectedPeriodCorrectionDetails;
}

async function acquireIssueScopeLock(
  trx: Knex.Transaction,
  tenant: string,
  bindingId: string,
  periodStartIso: string,
  periodEndIso: string
): Promise<void> {
  const lockKey = `marketplace_reconciliation_issue_scope:${tenant}:${bindingId}:${periodStartIso}:${periodEndIso}`;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [lockKey]);
}

async function resolveCorrectionAttribution(
  trx: Knex.Transaction,
  tenant: string,
  binding: MarketplaceContractItemBindingRow,
  sourceEvidence: MarketplaceProtectedPeriodSourceEvidence
): Promise<{
  providerKey: string | null;
  connectionId: string | null;
  sourceId: string | null;
  supplierOfferId: string | null;
}> {
  const supplierOfferId = sourceEvidence.supplierOfferId ?? binding.supplier_offer_id ?? null;
  let connectionId: string | null = null;
  let sourceId: string | null = null;

  if (sourceEvidence.observationIds.length > 0) {
    const obs = await marketplaceTables(trx, tenant)
      .observations()
      .whereIn('observation_id', [...sourceEvidence.observationIds])
      .orderBy('observation_id', 'asc')
      .select('connection_id', 'source_id')
      .first();
    if (obs) {
      connectionId = obs.connection_id;
      sourceId = obs.source_id;
    }
  }

  if (!connectionId && binding.subject_mapping_id) {
    const subject = await marketplaceCatalogTables(trx, tenant)
      .subjectMappings()
      .where({ subject_mapping_id: binding.subject_mapping_id })
      .select('connection_id')
      .first();
    connectionId = subject?.connection_id ?? null;
  }

  if (!connectionId && supplierOfferId) {
    const offer = await marketplaceCatalogTables(trx, tenant)
      .supplierOffers()
      .where({ supplier_offer_id: supplierOfferId })
      .select('connection_id')
      .first();
    connectionId = offer?.connection_id ?? null;
  }

  let providerKey: string | null = null;
  if (connectionId) {
    const connRow = await getMarketplaceConnection(trx, tenant, connectionId);
    providerKey = connRow?.provider_key ?? null;
  }

  return { providerKey, connectionId, sourceId, supplierOfferId };
}

function buildCorrectionOpenedTransition(
  issue: MarketplaceReconciliationIssueRow,
  history: MarketplaceReconciliationIssueHistoryRow,
  transitionKind: 'opened' | 'reopened'
): MarketplaceIssueOpenedTransition {
  const prov = parseJsonObject(issue.provenance);
  const asStrings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const asOptStr = (v: unknown): string | null =>
    typeof v === 'string' && v.trim().length > 0 ? v : null;

  const recordReferences: MarketplaceIssueRecordReferences = {
    issueId: issue.issue_id,
    bindingId: issue.binding_id,
    clientId: issue.client_id,
    clientContractId: issue.client_contract_id,
    contractLineId: issue.contract_line_id,
    serviceId: issue.service_id,
    configId: issue.config_id,
    subjectMappingId: issue.subject_mapping_id,
    supplierOfferId: issue.supplier_offer_id,
    connectionId: issue.connection_id,
    sourceId: issue.source_id,
    observationIds: asStrings(prov.observationIds),
    shareIds: asStrings(prov.shareIds),
    invoiceIds: asStrings(prov.invoiceIds),
    pricingAssignmentId: asOptStr(prov.pricingAssignmentId),
    pricingPolicyId: asOptStr(prov.pricingPolicyId),
    pricingPolicyVersionId: asOptStr(prov.pricingPolicyVersionId),
    pricingDecisionId: asOptStr(prov.pricingDecisionId),
  };

  return {
    tenant: issue.tenant,
    issueId: issue.issue_id,
    historyId: history.history_id,
    sequenceNumber: Number(history.sequence_number),
    transitionKind,
    issueCode: issue.issue_code,
    severity: issue.severity,
    scope: issue.scope,
    issueFingerprint: issue.issue_fingerprint,
    bindingId: issue.binding_id,
    clientId: issue.client_id,
    clientContractId: issue.client_contract_id,
    contractLineId: issue.contract_line_id,
    serviceId: issue.service_id,
    configId: issue.config_id,
    subjectMappingId: issue.subject_mapping_id,
    supplierOfferId: issue.supplier_offer_id,
    providerKey: issue.provider_key,
    connectionId: issue.connection_id,
    sourceId: issue.source_id,
    periodStart: isoOrNull(issue.period_start) ?? '',
    periodEnd: isoOrNull(issue.period_end) ?? '',
    firstOccurredAt: isoOrNull(issue.first_occurred_at) ?? '',
    occurredAt: isoOrNull(history.occurred_at) ?? '',
    summary: issue.summary,
    reason: history.reason,
    blocksBilling: Boolean(issue.blocks_billing),
    affectsQuantityMutation: Boolean(issue.affects_quantity_mutation),
    affectsDerivedCharge: Boolean(issue.affects_derived_charge),
    evidenceRefs: asStrings(issue.evidence_refs),
    recordReferences,
  };
}

/**
 * Persist or idempotently refresh an explicit durable correction issue in
 * `marketplace_reconciliation_issues` when late evidence or a stale preview
 * reaches an already-protected (`issued`, `paid`, or `exported`) period.
 *
 * Fully integrates with S9's issue lifecycle (`open` / `acknowledged` /
 * `resolved` / `reopened`), append-only history ledger, and S14's transactional
 * `onIssueOpenedTransition` hook.
 */
export async function recordProtectedPeriodCorrectionIssue(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: RecordProtectedPeriodCorrectionIssueInput
): Promise<RecordProtectedPeriodCorrectionIssueResult> {
  const period = assertReconciliationIssuePeriod(input.periodStart, input.periodEnd);
  const occurredAtIso =
    input.occurredAt != null
      ? parseIssueTimestampMs(input.occurredAt, 'occurredAt').iso
      : new Date().toISOString();
  const actor =
    input.actor != null && input.actor.trim().length > 0 ? input.actor.trim() : null;

  const { binding, protectedMatch } = input;
  const issueCode = issueCodeForCorrectionKind(input.correctionKind);
  const issueFingerprint = computeProtectedPeriodCorrectionFingerprint({
    tenant,
    bindingId: binding.binding_id,
    periodStart: period.startIso,
    periodEnd: period.endIso,
    correctionKind: input.correctionKind,
    protectedInvoiceId: protectedMatch.invoice.invoiceId,
  });

  const correctionDetails = buildProtectedPeriodCorrectionDetailsPure({
    correctionKind: input.correctionKind,
    protectedInvoice: protectedMatch.invoice,
    originalCharges: protectedMatch.originalCharges,
    revisionReferences: protectedMatch.revisionReferences,
    affectedScope: {
      bindingId: binding.binding_id,
      clientId: input.clientId,
      clientContractId: binding.client_contract_id,
      contractLineId: binding.contract_line_id,
      serviceId: binding.service_id,
      configId: input.configId,
      periodStart: period.startIso,
      periodEnd: period.endIso,
      measure: binding.measure,
      unitOfMeasure: binding.unit_of_measure,
    },
    delta: input.delta,
    sourceEvidence: input.sourceEvidence,
    guidance: input.guidance,
  });

  const invLabel = protectedMatch.invoice.invoiceNumber
    ? `${protectedMatch.invoice.invoiceNumber} (${protectedMatch.invoice.invoiceId})`
    : protectedMatch.invoice.invoiceId;
  const defaultSummary =
    input.correctionKind === 'late_pricing_change'
      ? `Late pricing change for protected ${protectedMatch.invoice.protectionReason} invoice ${invLabel} covering [${period.startIso.slice(0, 10)}, ${period.endIso.slice(0, 10)}) requires a credit note or separate adjustment.`
      : input.correctionKind === 'stale_preview_apply'
        ? `Stale preview/apply targeted protected ${protectedMatch.invoice.protectionReason} invoice ${invLabel} covering [${period.startIso.slice(0, 10)}, ${period.endIso.slice(0, 10)}); protected snapshot preserved.`
        : `Late quantity evidence for protected ${protectedMatch.invoice.protectionReason} invoice ${invLabel} covering [${period.startIso.slice(0, 10)}, ${period.endIso.slice(0, 10)}) requires a credit note or separate adjustment.`;
  const summary = input.summary?.trim() || defaultSummary;

  const scope =
    input.correctionKind === 'late_pricing_change'
      ? ('pricing' as const)
      : ('contract_item' as const);

  return runInTransaction(conn, async (trx) => {
    await acquireIssueScopeLock(
      trx,
      tenant,
      binding.binding_id,
      period.startIso,
      period.endIso
    );

    const tables = marketplaceReconciliationIssueTables(trx, tenant);
    const existing = await tables
      .issues()
      .where({ issue_fingerprint: issueFingerprint })
      .forUpdate()
      .first();

    const attr = await resolveCorrectionAttribution(
      trx,
      tenant,
      binding,
      input.sourceEvidence
    );

    const provenance = {
      subjectMappingId: binding.subject_mapping_id,
      supplierOfferId: attr.supplierOfferId,
      observationIds: correctionDetails.sourceEvidence.observationIds,
      shareIds: correctionDetails.sourceEvidence.shareIds,
      invoiceIds: [protectedMatch.invoice.invoiceId],
      pricingAssignmentId: null,
      pricingPolicyId: correctionDetails.sourceEvidence.policyId,
      pricingPolicyVersionId: correctionDetails.sourceEvidence.policyVersionId,
      pricingDecisionId: correctionDetails.sourceEvidence.decisionId,
      evidenceRefs: correctionDetails.sourceEvidence.evidenceRefs,
      originalChargeItemIds: correctionDetails.remediation.originalChargeItemIds,
      settledAdjustmentIds: correctionDetails.settledAdjustmentIds,
    };

    const lastGoodEvidence = {
      quantity:
        input.delta.originalBilledQuantity != null
          ? {
              quantity: String(input.delta.originalBilledQuantity),
              unit: binding.unit_of_measure,
              invoiceId: protectedMatch.invoice.invoiceId,
            }
          : null,
      price:
        input.delta.originalUnitRateMinorUnits != null
          ? {
              unitRateMinorUnits: input.delta.originalUnitRateMinorUnits,
              currencyCode: input.delta.currencyCode,
              supplierOfferId: attr.supplierOfferId,
              invoiceId: protectedMatch.invoice.invoiceId,
            }
          : null,
    };

    const nowIso = new Date().toISOString();

    if (!existing) {
      const [inserted] = await tables
        .issues()
        .insert({
          tenant,
          issue_fingerprint: issueFingerprint,
          binding_id: binding.binding_id,
          client_id: input.clientId,
          client_contract_id: binding.client_contract_id,
          contract_line_id: binding.contract_line_id,
          service_id: binding.service_id,
          config_id: input.configId,
          subject_mapping_id: binding.subject_mapping_id,
          supplier_offer_id: attr.supplierOfferId,
          provider_key: attr.providerKey,
          connection_id: attr.connectionId,
          source_id: attr.sourceId,
          period_start: period.startIso,
          period_end: period.endIso,
          measure: binding.measure,
          unit_of_measure: binding.unit_of_measure,
          issue_code: issueCode,
          severity: 'blocking',
          scope,
          summary,
          details: JSON.stringify(correctionDetails) as unknown as Record<string, unknown>,
          evidence_refs: JSON.stringify(
            correctionDetails.sourceEvidence.evidenceRefs
          ) as unknown as string[],
          provenance: JSON.stringify(provenance) as unknown as Record<string, unknown>,
          last_good_evidence: JSON.stringify(lastGoodEvidence) as unknown as Record<
            string,
            unknown
          >,
          affects_quantity_mutation: false,
          affects_derived_charge: false,
          blocks_billing: false,
          status: 'open',
          first_occurred_at: occurredAtIso,
          opened_at: occurredAtIso,
          last_occurred_at: occurredAtIso,
          occurrence_count: 1,
          reopen_count: 0,
          acknowledged_at: null,
          acknowledged_by: null,
          acknowledged_reason: null,
          resolved_at: null,
          resolved_by: null,
          resolution_kind: null,
          resolution_reason: null,
          created_at: nowIso,
          updated_at: nowIso,
        })
        .returning('*');

      const [historyRow] = await tables
        .history()
        .insert({
          tenant,
          issue_id: inserted.issue_id,
          sequence_number: 1,
          event_type: 'opened',
          from_status: null,
          to_status: 'open',
          transitioned_into_open: true,
          actor,
          reason: summary,
          resolution_kind: null,
          evidence_refs: JSON.stringify(
            correctionDetails.sourceEvidence.evidenceRefs
          ) as unknown as string[],
          details: JSON.stringify(correctionDetails) as unknown as Record<string, unknown>,
          occurred_at: occurredAtIso,
          created_at: nowIso,
        })
        .returning('*');

      const transition = buildCorrectionOpenedTransition(inserted, historyRow, 'opened');
      if (input.onIssueOpenedTransition) {
        await input.onIssueOpenedTransition(trx, transition);
      }

      return {
        issue: inserted,
        historyEntry: historyRow,
        action: 'opened',
        openedTransition: transition,
        correctionDetails,
      };
    }

    if (existing.status === 'resolved') {
      const [reopened] = await tables
        .issues()
        .where({ issue_id: existing.issue_id })
        .update({
          subject_mapping_id: binding.subject_mapping_id,
          supplier_offer_id: attr.supplierOfferId,
          provider_key: attr.providerKey,
          connection_id: attr.connectionId,
          source_id: attr.sourceId,
          severity: 'blocking',
          scope,
          summary,
          details: JSON.stringify(correctionDetails) as unknown as Record<string, unknown>,
          evidence_refs: JSON.stringify(
            correctionDetails.sourceEvidence.evidenceRefs
          ) as unknown as string[],
          provenance: JSON.stringify(provenance) as unknown as Record<string, unknown>,
          last_good_evidence: JSON.stringify(lastGoodEvidence) as unknown as Record<
            string,
            unknown
          >,
          status: 'open',
          opened_at: occurredAtIso,
          last_occurred_at: occurredAtIso,
          occurrence_count: Number(existing.occurrence_count) + 1,
          reopen_count: Number(existing.reopen_count) + 1,
          acknowledged_at: null,
          acknowledged_by: null,
          acknowledged_reason: null,
          resolved_at: null,
          resolved_by: null,
          resolution_kind: null,
          resolution_reason: null,
          updated_at: nowIso,
        })
        .returning('*');

      const agg = (await tables
        .history()
        .where({ issue_id: existing.issue_id })
        .max<{ max_seq: string | number | null }>('sequence_number as max_seq')
        .first()) as { max_seq: string | number | null } | undefined;
      const nextSeq = (agg?.max_seq != null ? Number(agg.max_seq) : 0) + 1;

      const [historyRow] = await tables
        .history()
        .insert({
          tenant,
          issue_id: reopened.issue_id,
          sequence_number: nextSeq,
          event_type: 'reopened',
          from_status: 'resolved',
          to_status: 'open',
          transitioned_into_open: true,
          actor,
          reason: summary,
          resolution_kind: null,
          evidence_refs: JSON.stringify(
            correctionDetails.sourceEvidence.evidenceRefs
          ) as unknown as string[],
          details: JSON.stringify(correctionDetails) as unknown as Record<string, unknown>,
          occurred_at: occurredAtIso,
          created_at: nowIso,
        })
        .returning('*');

      const transition = buildCorrectionOpenedTransition(reopened, historyRow, 'reopened');
      if (input.onIssueOpenedTransition) {
        await input.onIssueOpenedTransition(trx, transition);
      }

      return {
        issue: reopened,
        historyEntry: historyRow,
        action: 'reopened',
        openedTransition: transition,
        correctionDetails,
      };
    }

    // Already open or acknowledged: idempotent replay refreshes evidence/details
    // and increments occurrence_count without duplicating issues or transitions.
    const [refreshed] = await tables
      .issues()
      .where({ issue_id: existing.issue_id })
      .update({
        subject_mapping_id: binding.subject_mapping_id,
        supplier_offer_id: attr.supplierOfferId,
        provider_key: attr.providerKey,
        connection_id: attr.connectionId,
        source_id: attr.sourceId,
        summary,
        details: JSON.stringify(correctionDetails) as unknown as Record<string, unknown>,
        evidence_refs: JSON.stringify(
          correctionDetails.sourceEvidence.evidenceRefs
        ) as unknown as string[],
        provenance: JSON.stringify(provenance) as unknown as Record<string, unknown>,
        last_good_evidence: JSON.stringify(lastGoodEvidence) as unknown as Record<
          string,
          unknown
        >,
        last_occurred_at: occurredAtIso,
        occurrence_count: Number(existing.occurrence_count) + 1,
        updated_at: nowIso,
      })
      .returning('*');

    return {
      issue: refreshed,
      historyEntry: null,
      action: 'refreshed',
      openedTransition: null,
      correctionDetails,
    };
  });
}

// ── Bound-Invoice 4-Component Version Stamp & Finalization Guard ─────────────

export interface ComputeInvoiceVersionStampInput {
  readonly invoiceId: string;
  readonly invoice?: Record<string, unknown> | null;
  readonly asOfNow?: Date | string;
}

export interface BoundInvoiceItemContext {
  readonly binding: MarketplaceContractItemBindingRow;
  readonly contractLineId: string;
  readonly enableProration: boolean;
  readonly clientContractId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly periodStartDate: string;
  readonly periodEndDate: string;
  readonly periodStartIso: string;
  readonly periodEndIso: string;
  readonly recurringDetailQuantity: number | null;
  readonly recurringDetailRate: number | null;
  readonly recurringChargeIds: readonly string[];
  readonly contractChangeCharges: readonly {
    item_id: string;
    adjustment_source_id: string | null;
    adjustment_source_revision: number | null;
    net_amount: number;
    quantity: number;
    unit_price: number;
    updated_at: string | null;
  }[];
  readonly templateRevisions: readonly {
    revision_id: string;
    version: number;
    effective_period_start: string;
    quantity: number;
    price_policy: string;
    unit_rate_cents: number | null;
    created_at: string | null;
    updated_at: string | null;
  }[];
  readonly assignmentRevisions: readonly {
    revision_id: string;
    client_contract_id: string;
    version: number;
    effective_period_start: string;
    quantity: number;
    price_policy: string;
    unit_rate_cents: number | null;
    created_at: string | null;
    updated_at: string | null;
  }[];
  readonly adjustmentRows: readonly {
    tableName: string;
    adjustment_id: string;
    revision_id: string;
    revision_version: number;
    segment_key: string | null;
    adjustment_period_start: string;
    adjustment_period_end: string;
    amount_cents: number;
    status: string;
    settled_invoice_id: string | null;
    settled_charge_id: string | null;
    updated_at: string | null;
  }[];
  readonly pricingDecisions: readonly {
    decision_id: string;
    decision_fingerprint: string;
    policy_id: string | null;
    policy_version_id: string | null;
    policy_version_number: number | null;
    resolved_effective_date: string;
    evaluation_as_of: string | null;
    created_at: string | null;
    sell_unit_rate_minor_units: number;
    pricing_mode: string;
    precedence_source: string;
  }[];
  readonly appliedPricingPublications: readonly {
    publication_id: string;
    decision_id: string;
    decision_fingerprint: string;
    policy_id: string | null;
    policy_version_id: string | null;
    policy_version_number: number | null;
    resolved_effective_date: string;
    sell_unit_rate_minor_units: number;
    price_policy: string | null;
    revision_id: string | null;
    revision_version: number | null;
    published_at: string | null;
    created_at: string | null;
  }[];
}

export interface ComputeInvoiceVersionStampOutput {
  readonly hasBoundItems: boolean;
  readonly stamp: MarketplaceBoundInvoiceVersionStamp | null;
  readonly boundItems: readonly BoundInvoiceItemContext[];
  readonly invoiceCurrencyCode: string | null;
}

function compareMergedRevisionsDesc(
  a: { effective_period_start: string; isAssignment: boolean; version: number; created_at: string | null },
  b: { effective_period_start: string; isAssignment: boolean; version: number; created_at: string | null }
): number {
  if (a.effective_period_start !== b.effective_period_start) {
    return a.effective_period_start > b.effective_period_start ? -1 : 1;
  }
  if (a.isAssignment !== b.isAssignment) return a.isAssignment ? -1 : 1;
  if (a.version !== b.version) return b.version - a.version;
  return (b.created_at ?? '').localeCompare(a.created_at ?? '');
}

export async function loadBoundInvoiceVersionContext(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ComputeInvoiceVersionStampInput
): Promise<ComputeInvoiceVersionStampOutput> {
  const db = tenantDb(conn, tenant);
  const invoice =
    input.invoice ??
    (await db
      .table('invoices')
      .where({ invoice_id: input.invoiceId })
      .first());

  if (!invoice) {
    return {
      hasBoundItems: false,
      stamp: null,
      boundItems: [],
      invoiceCurrencyCode: null,
    };
  }

  const clientId = invoice.client_id ? String(invoice.client_id) : null;
  const invoiceCurrencyCode = invoice.currency_code ? String(invoice.currency_code) : null;

  // Fast exit for tenants/invoices with zero active marketplace bindings for this client
  const bindingQuery = marketplaceContractBindingTables(conn, tenant)
    .bindings()
    .where({ status: 'active' });
  const clientContractIds = new Set<string>();
  if (invoice.client_contract_id) {
    clientContractIds.add(String(invoice.client_contract_id));
  }

  const chargeRows = (await db
    .table('invoice_charges')
    .where({ invoice_id: input.invoiceId })
    .orderBy('item_id', 'asc')
    .select(
      'item_id',
      'service_id',
      'client_contract_id',
      'quantity',
      'unit_price',
      'net_amount',
      'tax_amount',
      'adjustment_source_kind',
      'adjustment_source_id',
      'adjustment_source_revision',
      'adjustment_period_start',
      'adjustment_period_end',
      'manual_line_metadata',
      'updated_at'
    )) as Array<{
    item_id: string;
    service_id: string | null;
    client_contract_id: string | null;
    quantity: number | string | null;
    unit_price: number | string | null;
    net_amount: number | string | null;
    tax_amount: number | string | null;
    adjustment_source_kind: string | null;
    adjustment_source_id: string | null;
    adjustment_source_revision: number | string | null;
    adjustment_period_start: Date | string | null;
    adjustment_period_end: Date | string | null;
    manual_line_metadata: unknown;
    updated_at: Date | string | null;
  }>;

  for (const c of chargeRows) {
    if (c.client_contract_id) clientContractIds.add(String(c.client_contract_id));
  }

  if (clientContractIds.size === 0 && clientId) {
    const clientAssignments = (await db
      .table('client_contracts')
      .where({ client_id: clientId, is_active: true })
      .select('client_contract_id')) as Array<{ client_contract_id: string }>;
    for (const a of clientAssignments) {
      clientContractIds.add(String(a.client_contract_id));
    }
  }

  if (clientContractIds.size === 0) {
    return {
      hasBoundItems: false,
      stamp: null,
      boundItems: [],
      invoiceCurrencyCode,
    };
  }

  const activeBindings = await bindingQuery
    .whereIn('client_contract_id', Array.from(clientContractIds))
    .orderBy('binding_id', 'asc');

  if (activeBindings.length === 0) {
    return {
      hasBoundItems: false,
      stamp: null,
      boundItems: [],
      invoiceCurrencyCode,
    };
  }

  // Load recurring charge details and contract line metadata for charges on this invoice
  const chargeIds = chargeRows.map((c) => String(c.item_id));
  const detailQuery = db.table('invoice_charge_details as d');
  db.tenantJoin(
    detailQuery,
    'contract_line_service_configuration as cfg',
    'cfg.config_id',
    'd.config_id',
    { type: 'left' }
  );
  const detailRows =
    chargeIds.length > 0
      ? ((await detailQuery
          .whereIn('d.item_id', chargeIds)
          .orderBy('d.item_detail_id', 'asc')
          .select(
            'd.item_detail_id',
            'd.item_id',
            'd.service_id',
            'd.config_id',
            'd.quantity',
            'd.rate',
            'd.service_period_start',
            'd.service_period_end',
            'cfg.contract_line_id'
          )) as Array<{
          item_detail_id: string;
          item_id: string;
          service_id: string | null;
          config_id: string | null;
          quantity: number | string | null;
          rate: number | string | null;
          service_period_start: Date | string | null;
          service_period_end: Date | string | null;
          contract_line_id: string | null;
        }>)
      : [];

  const invPeriodStart = invoice.billing_period_start
    ? dateOnly(invoice.billing_period_start)
    : null;
  const invPeriodEnd = invoice.billing_period_end
    ? dateOnly(invoice.billing_period_end)
    : null;

  const hasAssignmentRevs = await hasTableSafe(conn, ASSIGNMENT_REVISIONS_TABLE);
  const hasLegacyAdjs = await hasTableSafe(conn, LEGACY_ADJUSTMENTS_TABLE);
  const hasSegmentAdjs = await hasTableSafe(conn, SEGMENT_ADJUSTMENTS_TABLE);
  const hasPricingPublications = await hasTableSafe(conn, 'marketplace_pricing_publications');

  // Pre-load contract_line_id / config_id ownership for any contract_change charges
  // on this invoice so sibling contract lines or configs sharing the same service_id
  // and client_contract_id are never cross-matched to an unrelated binding.
  // Legacy rows (`contract_recurring_unit_adjustments`) store `revision_id` in
  // `invoice_charges.adjustment_source_id` while segment rows store `adjustment_id`,
  // and both store `settled_charge_id` matching `invoice_charges.item_id`.
  interface ContractChangeAdjMeta {
    adjustment_id: string;
    revision_id: string;
    settled_charge_id: string | null;
    settled_invoice_id: string | null;
    contract_line_id: string;
    config_id: string | null;
    service_id: string;
    client_contract_id: string | null;
  }
  const contractChangeChargeRows = chargeRows.filter(
    (c) => c.adjustment_source_kind === 'contract_change'
  );
  const contractChangeItemIds = Array.from(
    new Set(contractChangeChargeRows.map((c) => String(c.item_id)))
  );
  const contractChangeSourceIds = Array.from(
    new Set(
      contractChangeChargeRows
        .filter(
          (c) =>
            typeof c.adjustment_source_id === 'string' &&
            c.adjustment_source_id.length > 0
        )
        .map((c) => String(c.adjustment_source_id))
    )
  );
  const contractChangeAdjMetaByChargeId = new Map<string, ContractChangeAdjMeta[]>();
  const contractChangeAdjMetaBySourceId = new Map<string, ContractChangeAdjMeta[]>();
  const pushMeta = (
    map: Map<string, ContractChangeAdjMeta[]>,
    key: string,
    entry: ContractChangeAdjMeta
  ) => {
    const list = map.get(key);
    if (list) {
      list.push(entry);
    } else {
      map.set(key, [entry]);
    }
  };
  if (contractChangeItemIds.length > 0 || contractChangeSourceIds.length > 0) {
    const loadChargeAdjMeta = async (tableName: string, isLegacy: boolean) => {
      const rows = (await db
        .table(tableName)
        .where((qb) => {
          let hasClause = false;
          if (contractChangeItemIds.length > 0) {
            qb.whereIn('settled_charge_id', contractChangeItemIds);
            hasClause = true;
          }
          if (contractChangeSourceIds.length > 0) {
            if (isLegacy) {
              if (hasClause) {
                qb.orWhereIn('revision_id', contractChangeSourceIds).orWhereIn(
                  'adjustment_id',
                  contractChangeSourceIds
                );
              } else {
                qb.whereIn('revision_id', contractChangeSourceIds).orWhereIn(
                  'adjustment_id',
                  contractChangeSourceIds
                );
              }
            } else if (hasClause) {
              qb.orWhereIn('adjustment_id', contractChangeSourceIds);
            } else {
              qb.whereIn('adjustment_id', contractChangeSourceIds);
            }
          }
        })
        .select(
          'adjustment_id',
          'revision_id',
          'settled_charge_id',
          'settled_invoice_id',
          'contract_line_id',
          'config_id',
          'service_id',
          'client_contract_id'
        )) as Array<{
        adjustment_id: string;
        revision_id: string;
        settled_charge_id: string | null;
        settled_invoice_id: string | null;
        contract_line_id: string;
        config_id: string | null;
        service_id: string;
        client_contract_id: string | null;
      }>;
      for (const r of rows) {
        const entry: ContractChangeAdjMeta = {
          adjustment_id: String(r.adjustment_id),
          revision_id: String(r.revision_id),
          settled_charge_id: r.settled_charge_id ? String(r.settled_charge_id) : null,
          settled_invoice_id: r.settled_invoice_id ? String(r.settled_invoice_id) : null,
          contract_line_id: String(r.contract_line_id),
          config_id: r.config_id ? String(r.config_id) : null,
          service_id: String(r.service_id),
          client_contract_id: r.client_contract_id ? String(r.client_contract_id) : null,
        };
        if (entry.settled_charge_id) {
          pushMeta(contractChangeAdjMetaByChargeId, entry.settled_charge_id, entry);
        }
        if (isLegacy) {
          pushMeta(contractChangeAdjMetaBySourceId, entry.revision_id, entry);
          if (entry.adjustment_id !== entry.revision_id) {
            pushMeta(contractChangeAdjMetaBySourceId, entry.adjustment_id, entry);
          }
        } else {
          pushMeta(contractChangeAdjMetaBySourceId, entry.adjustment_id, entry);
        }
      }
    };
    if (hasLegacyAdjs) await loadChargeAdjMeta(LEGACY_ADJUSTMENTS_TABLE, true);
    if (hasSegmentAdjs) await loadChargeAdjMeta(SEGMENT_ADJUSTMENTS_TABLE, false);
  }

  const boundItems: BoundInvoiceItemContext[] = [];
  const stampInputs: ComputeBoundItemVersionInput[] = [];

  for (const binding of activeBindings) {
    // Match charges on this invoice strictly to this binding's service, contract,
    // contract_line_id, and config_id (when set).
    const candidateCharges = chargeRows.filter((c) => {
      if (c.service_id !== binding.service_id) return false;
      const chargeContractId =
        c.client_contract_id ?? (invoice.client_contract_id ? String(invoice.client_contract_id) : null);
      return chargeContractId === binding.client_contract_id;
    });

    const candidateChargeIds = new Set(candidateCharges.map((c) => String(c.item_id)));
    const matchingDetails = detailRows.filter((d) => {
      if (!candidateChargeIds.has(String(d.item_id))) return false;
      if (!d.contract_line_id || d.contract_line_id !== binding.contract_line_id) return false;
      if (binding.config_id && d.config_id !== binding.config_id) return false;
      return true;
    });

    const matchesBindingAdjMeta = (adjMeta: ContractChangeAdjMeta): boolean => {
      if (adjMeta.service_id !== binding.service_id) return false;
      if (
        adjMeta.client_contract_id &&
        adjMeta.client_contract_id !== binding.client_contract_id
      ) {
        return false;
      }
      if (adjMeta.contract_line_id !== binding.contract_line_id) return false;
      if (binding.config_id && adjMeta.config_id !== binding.config_id) return false;
      return true;
    };

    const matchingDetailChargeIds = new Set(matchingDetails.map((d) => String(d.item_id)));
    const matchingCharges = candidateCharges.filter((c) => {
      if (c.adjustment_source_kind === 'contract_change') {
        const chargeId = String(c.item_id);
        const byChargeId = contractChangeAdjMetaByChargeId.get(chargeId);
        if (byChargeId && byChargeId.length > 0) {
          return byChargeId.some(matchesBindingAdjMeta);
        }
        if (!c.adjustment_source_id) return false;
        const bySourceId = contractChangeAdjMetaBySourceId.get(String(c.adjustment_source_id));
        if (!bySourceId || bySourceId.length === 0) return false;
        const meta = parseJsonObject(c.manual_line_metadata);
        const metaAdjustmentId =
          typeof meta.adjustmentId === 'string' && meta.adjustmentId.length > 0
            ? meta.adjustmentId
            : null;
        const scopedCandidates = bySourceId.filter((adjMeta) => {
          if (adjMeta.settled_charge_id && adjMeta.settled_charge_id !== chargeId) {
            return false;
          }
          if (adjMeta.settled_invoice_id && adjMeta.settled_invoice_id !== input.invoiceId) {
            return false;
          }
          if (metaAdjustmentId && adjMeta.adjustment_id !== metaAdjustmentId) {
            return false;
          }
          return true;
        });
        const onThisInvoice = scopedCandidates.filter(
          (adjMeta) => adjMeta.settled_invoice_id === input.invoiceId
        );
        const candidates = onThisInvoice.length > 0 ? onThisInvoice : scopedCandidates;
        return candidates.some(matchesBindingAdjMeta);
      }
      return matchingDetailChargeIds.has(String(c.item_id));
    });

    if (matchingDetails.length === 0 && matchingCharges.length === 0) {
      continue;
    }

    // Derive canonical half-open [periodStartDate, periodEndDate)
    const firstDetail = matchingDetails[0];
    let periodStartDate = firstDetail?.service_period_start
      ? dateOnly(firstDetail.service_period_start)
      : invPeriodStart;
    let periodEndDate: string | null = null;
    if (firstDetail?.service_period_end) {
      const detailEnd = dateOnly(firstDetail.service_period_end);
      if (invPeriodEnd && detailEnd === invPeriodEnd) {
        periodEndDate = invPeriodEnd;
      } else if (invPeriodEnd && addDaysUtc(detailEnd, 1) === invPeriodEnd) {
        periodEndDate = invPeriodEnd;
      } else {
        periodEndDate = addDaysUtc(detailEnd, 1);
      }
    } else {
      periodEndDate = invPeriodEnd;
    }

    if (!periodStartDate || !periodEndDate || periodEndDate <= periodStartDate) {
      continue;
    }

    const periodStartIso = `${periodStartDate}T00:00:00.000Z`;
    const periodEndIso = `${periodEndDate}T00:00:00.000Z`;

    // Ensure binding effective window overlaps this invoice period
    const bindingStartIso = isoOrNull(binding.effective_start) ?? '1970-01-01T00:00:00.000Z';
    const bindingEndIso = isoOrNull(binding.effective_end);
    if (bindingStartIso >= periodEndIso) continue;
    if (bindingEndIso && bindingEndIso <= periodStartIso) continue;

    const lineRow = await db
      .table('contract_lines')
      .where({ contract_line_id: binding.contract_line_id })
      .first<{ enable_proration: boolean | null } | undefined>('enable_proration');
    const enableProration = lineRow?.enable_proration === true;

    const resolvedConfigId =
      binding.config_id ?? (firstDetail?.config_id ? String(firstDetail.config_id) : null);

    // 1. Source inputs: subject mapping, observations, scope coverage, pool links/shares, offer costs
    let subjectMapping: Record<string, unknown> | null = null;
    let observationSnapshots: Array<Record<string, unknown>> = [];
    let coverageSnapshots: Array<Record<string, unknown>> = [];
    let poolFundingSnapshots: Array<Record<string, unknown>> = [];
    let poolShareSnapshots: Array<Record<string, unknown>> = [];
    const offerIdsForCost = new Set<string>();
    if (binding.supplier_offer_id) offerIdsForCost.add(binding.supplier_offer_id);

    if (binding.subject_mapping_id) {
      const subject = await marketplaceCatalogTables(conn, tenant)
        .subjectMappings()
        .where({ subject_mapping_id: binding.subject_mapping_id })
        .first();
      if (subject) {
        subjectMapping = {
          subject_mapping_id: subject.subject_mapping_id,
          subject_family: subject.subject_family,
          mapping_status: subject.mapping_status,
          service_id: subject.service_id,
          supplier_offer_id: subject.supplier_offer_id,
          updated_at: isoOrNull(subject.updated_at),
        };
        if (subject.supplier_offer_id) offerIdsForCost.add(subject.supplier_offer_id);

        const obsIdentityPairs: Array<{ connectionId: string; identityId: string }> = [
          {
            connectionId: subject.connection_id,
            identityId: subject.external_identity_id,
          },
        ];

        if (subject.subject_family === 'pool') {
          const fundingLinks = await marketplacePoolAllocationTables(conn, tenant)
            .poolFundingLinks()
            .where({ pool_subject_mapping_id: subject.subject_mapping_id })
            .orderBy('funding_link_id', 'asc');
          poolFundingSnapshots = fundingLinks.map((l) => ({
            funding_link_id: l.funding_link_id,
            subscription_subject_mapping_id: l.subscription_subject_mapping_id,
            status: l.status,
            effective_start: isoOrNull(l.effective_start),
            effective_end: isoOrNull(l.effective_end),
            updated_at: isoOrNull(l.updated_at),
          }));

          const subIds = fundingLinks.map((l) => l.subscription_subject_mapping_id);
          if (subIds.length > 0) {
            const subSubjects = await marketplaceCatalogTables(conn, tenant)
              .subjectMappings()
              .whereIn('subject_mapping_id', subIds)
              .orderBy('subject_mapping_id', 'asc');
            for (const sub of subSubjects) {
              obsIdentityPairs.push({
                connectionId: sub.connection_id,
                identityId: sub.external_identity_id,
              });
              if (sub.supplier_offer_id) offerIdsForCost.add(sub.supplier_offer_id);
            }
          }

          const shares = await marketplacePoolAllocationTables(conn, tenant)
            .poolAllocationShares()
            .where({ pool_subject_mapping_id: subject.subject_mapping_id })
            .where('effective_start', '<', periodEndIso)
            .where((qb) => {
              qb.whereNull('effective_end').orWhere('effective_end', '>', periodStartIso);
            })
            .orderBy('allocation_share_id', 'asc');
          poolShareSnapshots = shares.map((s) => ({
            allocation_share_id: s.allocation_share_id,
            allocation_subject_key: s.allocation_subject_key,
            allocation_status: s.allocation_status,
            client_id: s.client_id,
            is_held: s.is_held,
            quantity: String(s.quantity),
            unit: s.unit,
            effective_start: isoOrNull(s.effective_start),
            effective_end: isoOrNull(s.effective_end),
            observed_at: isoOrNull(s.observed_at),
            updated_at: isoOrNull(s.updated_at),
          }));
        }

        const connectionIds = new Set<string>();
        const obsSeen = new Set<string>();
        for (const pair of obsIdentityPairs) {
          connectionIds.add(pair.connectionId);
          const obsRows = await marketplaceTables(conn, tenant)
            .observations()
            .where({
              connection_id: pair.connectionId,
              identity_id: pair.identityId,
            })
            .orderBy('observation_id', 'asc')
            .select(
              'observation_id',
              'source_id',
              'measure',
              'quantity_value',
              'unit_amount',
              'total_amount',
              'currency_code',
              'unit',
              'value_status',
              'completeness',
              'effective_at',
              'observed_at',
              'content_fingerprint'
            );
          for (const obs of obsRows) {
            if (obsSeen.has(obs.observation_id)) continue;
            obsSeen.add(obs.observation_id);
            observationSnapshots.push({
              observation_id: obs.observation_id,
              source_id: obs.source_id,
              measure: obs.measure,
              quantity_value: obs.quantity_value != null ? String(obs.quantity_value) : null,
              unit_amount: obs.unit_amount != null ? String(obs.unit_amount) : null,
              total_amount: obs.total_amount != null ? String(obs.total_amount) : null,
              currency_code: obs.currency_code,
              unit: obs.unit,
              value_status: obs.value_status,
              completeness: obs.completeness,
              effective_at: isoOrNull(obs.effective_at),
              observed_at: isoOrNull(obs.observed_at),
              content_fingerprint: obs.content_fingerprint,
            });
          }
        }

        if (connectionIds.size > 0 && (await hasTableSafe(conn, 'marketplace_scope_coverage'))) {
          const covRows = await db
            .table('marketplace_scope_coverage')
            .whereIn('connection_id', Array.from(connectionIds))
            .orderBy('source_id', 'asc')
            .select(
              'connection_id',
              'source_id',
              'latest_run_status',
              'latest_completeness',
              'last_complete_at',
              'updated_at'
            );
          coverageSnapshots = covRows.map((c: Record<string, unknown>) => ({
            connection_id: c.connection_id,
            source_id: c.source_id,
            latest_run_status: c.latest_run_status,
            latest_completeness: c.latest_completeness,
            last_complete_at: isoOrNull(c.last_complete_at),
            updated_at: isoOrNull(c.updated_at),
          }));
        }
      }
    }

    // Supplier offers for this product (for cost observations)
    const productOffers = await marketplaceCatalogTables(conn, tenant)
      .supplierOffers()
      .where({ service_id: binding.service_id })
      .orderBy('supplier_offer_id', 'asc')
      .select('supplier_offer_id', 'cost_authority_policy', 'mapping_status', 'updated_at');
    for (const o of productOffers) offerIdsForCost.add(o.supplier_offer_id);

    const offerCostRows =
      offerIdsForCost.size > 0
        ? await marketplaceCatalogTables(conn, tenant)
            .offerCosts()
            .whereIn('supplier_offer_id', Array.from(offerIdsForCost))
            .orderBy('cost_entry_id', 'asc')
            .select(
              'cost_entry_id',
              'supplier_offer_id',
              'source_kind',
              'finality',
              'entry_kind',
              'unit_cost',
              'currency_code',
              'unit',
              'effective_start',
              'effective_end',
              'observed_at',
              'superseded_by_cost_entry_id',
              'content_fingerprint'
            )
        : [];

    // 2. Policy inputs: assignments (product + contract_item), policies, versions, decisions, applied publications
    const policyTables = marketplacePricingTables(conn, tenant);
    const policyAssignments = await policyTables
      .assignments()
      .where({ service_id: binding.service_id })
      .where((qb) => {
        qb.where({ scope_kind: 'product' }).orWhere((sub) => {
          sub.where({
            scope_kind: 'contract_item',
            client_contract_id: binding.client_contract_id,
            contract_line_id: binding.contract_line_id,
          });
          if (resolvedConfigId) {
            sub.andWhere((cfgQb) => {
              cfgQb.where({ config_id: resolvedConfigId }).orWhereNull('config_id');
            });
          }
        });
      })
      .orderBy('assignment_id', 'asc');

    const policyIds = Array.from(
      new Set(
        policyAssignments
          .map((a) => a.policy_id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
      )
    );
    const policies =
      policyIds.length > 0
        ? await policyTables
            .policies()
            .whereIn('policy_id', policyIds)
            .orderBy('policy_id', 'asc')
        : [];
    const policyVersions =
      policyIds.length > 0
        ? await policyTables
            .policyVersions()
            .whereIn('policy_id', policyIds)
            .orderBy('policy_id', 'asc')
            .orderBy('version_number', 'asc')
        : [];
    const pricingDecisions = await policyTables
      .decisions()
      .where({ service_id: binding.service_id })
      .where((qb) => {
        qb.where({ scope_kind: 'product' }).orWhere((sub) => {
          sub.where({
            scope_kind: 'contract_item',
            client_contract_id: binding.client_contract_id,
            contract_line_id: binding.contract_line_id,
          });
          if (resolvedConfigId) {
            sub.andWhere((cfgQb) => {
              cfgQb.where({ config_id: resolvedConfigId }).orWhereNull('config_id');
            });
          }
        });
      })
      .orderBy('evaluation_as_of', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('decision_id', 'asc');

    const rawAppliedPublications = hasPricingPublications
      ? ((await db
          .table('marketplace_pricing_publications')
          .where({
            scope_kind: 'contract_item',
            service_id: binding.service_id,
            client_contract_id: binding.client_contract_id,
            contract_line_id: binding.contract_line_id,
            status: 'applied',
          })
          .where((qb) => {
            if (resolvedConfigId) {
              qb.where({ config_id: resolvedConfigId }).orWhereNull('config_id');
            }
          })
          .orderBy('published_at', 'desc')
          .orderBy('created_at', 'desc')
          .orderBy('publication_id', 'desc')
          .select(
            'publication_id',
            'decision_id',
            'decision_fingerprint',
            'policy_id',
            'policy_version_id',
            'policy_version_number',
            'resolved_effective_date',
            'sell_unit_rate_minor_units',
            'price_policy',
            'revision_id',
            'revision_version',
            'published_at',
            'created_at'
          )) as Array<Record<string, unknown>>)
      : [];

    const appliedPricingPublications = rawAppliedPublications.map((pub) => ({
      publication_id: String(pub.publication_id),
      decision_id: String(pub.decision_id),
      decision_fingerprint: String(pub.decision_fingerprint),
      policy_id: pub.policy_id ? String(pub.policy_id) : null,
      policy_version_id: pub.policy_version_id ? String(pub.policy_version_id) : null,
      policy_version_number:
        pub.policy_version_number != null ? Number(pub.policy_version_number) : null,
      resolved_effective_date: dateOnly(pub.resolved_effective_date),
      sell_unit_rate_minor_units: Number(pub.sell_unit_rate_minor_units),
      price_policy: pub.price_policy ? String(pub.price_policy) : null,
      revision_id: pub.revision_id ? String(pub.revision_id) : null,
      revision_version: pub.revision_version != null ? Number(pub.revision_version) : null,
      published_at: isoOrNull(pub.published_at),
      created_at: isoOrNull(pub.created_at),
    }));

    // 3. Contract revision & adjustment inputs
    const revWhere = {
      contract_line_id: binding.contract_line_id,
      service_id: binding.service_id,
      ...(resolvedConfigId ? { config_id: resolvedConfigId } : {}),
    };
    const rawTemplateRevs = (await db
      .table('contract_line_unit_pricing_revisions')
      .where(revWhere)
      .orderBy('effective_period_start', 'asc')
      .orderBy('revision_id', 'asc')
      .select(
        'revision_id',
        'version',
        'effective_period_start',
        'quantity',
        'price_policy',
        'unit_rate_cents',
        'created_at',
        'updated_at'
      )) as Array<Record<string, unknown>>;

    const rawAssignmentRevs = hasAssignmentRevs
      ? ((await db
          .table(ASSIGNMENT_REVISIONS_TABLE)
          .where({
            ...revWhere,
            client_contract_id: binding.client_contract_id,
          })
          .orderBy('effective_period_start', 'asc')
          .orderBy('revision_id', 'asc')
          .select(
            'revision_id',
            'client_contract_id',
            'version',
            'effective_period_start',
            'quantity',
            'price_policy',
            'unit_rate_cents',
            'created_at',
            'updated_at'
          )) as Array<Record<string, unknown>>)
      : [];

    const templateRevisions = rawTemplateRevs.map((r) => ({
      revision_id: String(r.revision_id),
      version: Number(r.version ?? 1),
      effective_period_start: dateOnly(r.effective_period_start),
      quantity: Number(r.quantity),
      price_policy: r.price_policy === 'catalog' ? 'catalog' : 'override',
      unit_rate_cents: r.unit_rate_cents == null ? null : Number(r.unit_rate_cents),
      created_at: isoOrNull(r.created_at),
      updated_at: isoOrNull(r.updated_at),
    }));
    const assignmentRevisions = rawAssignmentRevs.map((r) => ({
      revision_id: String(r.revision_id),
      client_contract_id: String(r.client_contract_id),
      version: Number(r.version ?? 1),
      effective_period_start: dateOnly(r.effective_period_start),
      quantity: Number(r.quantity),
      price_policy: r.price_policy === 'catalog' ? 'catalog' : 'override',
      unit_rate_cents: r.unit_rate_cents == null ? null : Number(r.unit_rate_cents),
      created_at: isoOrNull(r.created_at),
      updated_at: isoOrNull(r.updated_at),
    }));

    const adjustmentRows: BoundInvoiceItemContext['adjustmentRows'][number][] = [];
    const loadAdjTable = async (tableName: string, hasSegmentKey: boolean) => {
      const rows = (await db
        .table(tableName)
        .where({
          contract_line_id: binding.contract_line_id,
          service_id: binding.service_id,
          ...(resolvedConfigId ? { config_id: resolvedConfigId } : {}),
        })
        .where((qb) => {
          qb.where('client_contract_id', binding.client_contract_id).orWhereNull(
            'client_contract_id'
          );
        })
        .orderBy('adjustment_period_start', 'asc')
        .orderBy('adjustment_id', 'asc')
        .select(
          'adjustment_id',
          'revision_id',
          'revision_version',
          ...(hasSegmentKey ? ['segment_key'] : []),
          'adjustment_period_start',
          'adjustment_period_end',
          'amount_cents',
          'status',
          'settled_invoice_id',
          'settled_charge_id',
          'updated_at'
        )) as Array<Record<string, unknown>>;
      for (const r of rows) {
        adjustmentRows.push({
          tableName,
          adjustment_id: String(r.adjustment_id),
          revision_id: String(r.revision_id),
          revision_version: Number(r.revision_version ?? 1),
          segment_key: hasSegmentKey && r.segment_key ? String(r.segment_key) : null,
          adjustment_period_start: dateOnly(r.adjustment_period_start),
          adjustment_period_end: dateOnly(r.adjustment_period_end),
          amount_cents: Math.round(Number(r.amount_cents ?? 0)),
          status: String(r.status),
          settled_invoice_id: r.settled_invoice_id ? String(r.settled_invoice_id) : null,
          settled_charge_id: r.settled_charge_id ? String(r.settled_charge_id) : null,
          updated_at: isoOrNull(r.updated_at),
        });
      }
    };
    if (hasLegacyAdjs) await loadAdjTable(LEGACY_ADJUSTMENTS_TABLE, false);
    if (hasSegmentAdjs) await loadAdjTable(SEGMENT_ADJUSTMENTS_TABLE, true);

    const contractChangeCharges = matchingCharges
      .filter((c) => c.adjustment_source_kind === 'contract_change')
      .map((c) => ({
        item_id: String(c.item_id),
        adjustment_source_id: c.adjustment_source_id ? String(c.adjustment_source_id) : null,
        adjustment_source_revision:
          c.adjustment_source_revision != null ? Number(c.adjustment_source_revision) : null,
        net_amount: Math.round(Number(c.net_amount ?? 0)),
        quantity: Number(c.quantity ?? 0),
        unit_price: Math.round(Number(c.unit_price ?? 0)),
        updated_at: isoOrNull(c.updated_at),
      }));

    const recurringDetailQuantity =
      matchingDetails.length > 0
        ? matchingDetails.reduce((acc, d) => acc + Number(d.quantity ?? 0), 0)
        : null;
    const recurringDetailRate =
      matchingDetails.length > 0 ? Math.round(Number(matchingDetails[0].rate ?? 0)) : null;

    boundItems.push({
      binding,
      contractLineId: binding.contract_line_id,
      enableProration,
      clientContractId: binding.client_contract_id,
      serviceId: binding.service_id,
      configId: resolvedConfigId,
      periodStartDate,
      periodEndDate,
      periodStartIso,
      periodEndIso,
      recurringDetailQuantity,
      recurringDetailRate,
      recurringChargeIds: Array.from(
        new Set(matchingDetails.map((d) => String(d.item_id)))
      ).sort(),
      contractChangeCharges,
      templateRevisions,
      assignmentRevisions,
      adjustmentRows,
      pricingDecisions: pricingDecisions.map((d) => ({
        decision_id: d.decision_id,
        decision_fingerprint: d.decision_fingerprint,
        policy_id: d.policy_id,
        policy_version_id: d.policy_version_id,
        policy_version_number:
          d.policy_version_number != null ? Number(d.policy_version_number) : null,
        resolved_effective_date: dateOnly(d.resolved_effective_date),
        evaluation_as_of: isoOrNull(d.evaluation_as_of),
        created_at: isoOrNull(d.created_at),
        sell_unit_rate_minor_units: Number(d.sell_unit_rate_minor_units),
        pricing_mode: d.pricing_mode,
        precedence_source: d.precedence_source,
      })),
      appliedPricingPublications,
    });

    stampInputs.push({
      bindingId: binding.binding_id,
      clientContractId: binding.client_contract_id,
      contractLineId: binding.contract_line_id,
      serviceId: binding.service_id,
      configId: resolvedConfigId,
      quantityAuthority: binding.quantity_authority,
      periodStart: periodStartIso,
      periodEnd: periodEndIso,
      sourceInputs: {
        binding: {
          binding_id: binding.binding_id,
          status: binding.status,
          quantity_authority: binding.quantity_authority,
          subject_mapping_id: binding.subject_mapping_id,
          supplier_offer_id: binding.supplier_offer_id,
          cost_authority_policy: binding.cost_authority_policy,
          measure: binding.measure,
          unit_of_measure: binding.unit_of_measure,
          stale_after_ms: binding.stale_after_ms,
          updated_at: isoOrNull(binding.updated_at),
        },
        subjectMapping,
        observations: observationSnapshots.sort((a, b) =>
          String(a.observation_id).localeCompare(String(b.observation_id))
        ),
        coverage: coverageSnapshots,
        poolFundingLinks: poolFundingSnapshots,
        poolAllocationShares: poolShareSnapshots,
        offers: productOffers.map((o) => ({
          supplier_offer_id: o.supplier_offer_id,
          cost_authority_policy: o.cost_authority_policy,
          mapping_status: o.mapping_status,
          updated_at: isoOrNull(o.updated_at),
        })),
        offerCosts: offerCostRows.map((c) => ({
          cost_entry_id: c.cost_entry_id,
          supplier_offer_id: c.supplier_offer_id,
          source_kind: c.source_kind,
          finality: c.finality,
          entry_kind: c.entry_kind,
          unit_cost: String(c.unit_cost),
          currency_code: c.currency_code,
          unit: c.unit,
          effective_start: isoOrNull(c.effective_start),
          effective_end: isoOrNull(c.effective_end),
          observed_at: isoOrNull(c.observed_at),
          superseded_by_cost_entry_id: c.superseded_by_cost_entry_id,
          content_fingerprint: c.content_fingerprint,
        })),
      },
      policyInputs: {
        assignments: policyAssignments.map((a) => ({
          assignment_id: a.assignment_id,
          scope_kind: a.scope_kind,
          policy_id: a.policy_id,
          pricing_override_mode: a.pricing_override_mode,
          fixed_unit_price: a.fixed_unit_price != null ? String(a.fixed_unit_price) : null,
          fixed_unit_rate_minor_units: a.fixed_unit_rate_minor_units,
          fixed_currency_code: a.fixed_currency_code,
          supplier_offer_id: a.supplier_offer_id,
          cost_authority_policy: a.cost_authority_policy,
          repricing_timing_override: a.repricing_timing_override,
          effective_start: isoOrNull(a.effective_start),
          effective_end: isoOrNull(a.effective_end),
          status: a.status,
          updated_at: isoOrNull(a.updated_at),
        })),
        policies: policies.map((p) => ({
          policy_id: p.policy_id,
          status: p.status,
          updated_at: isoOrNull(p.updated_at),
        })),
        policyVersions: policyVersions.map((v) => ({
          policy_version_id: v.policy_version_id,
          policy_id: v.policy_id,
          version_number: v.version_number,
          pricing_mode: v.pricing_mode,
          rate_decimal: v.rate_decimal != null ? String(v.rate_decimal) : null,
          fixed_unit_rate_minor_units: v.fixed_unit_rate_minor_units,
          currency_code: v.currency_code,
          repricing_timing: v.repricing_timing,
          auto_apply: v.auto_apply,
          effective_start: isoOrNull(v.effective_start),
          effective_end: isoOrNull(v.effective_end),
        })),
        decisions: pricingDecisions.map((d) => ({
          decision_id: d.decision_id,
          decision_fingerprint: d.decision_fingerprint,
          policy_version_id: d.policy_version_id,
          resolved_effective_date: dateOnly(d.resolved_effective_date),
          sell_unit_rate_minor_units: Number(d.sell_unit_rate_minor_units),
        })),
        appliedPublications: [...appliedPricingPublications]
          .sort((a, b) => a.publication_id.localeCompare(b.publication_id))
          .map((pub) => ({
            publication_id: pub.publication_id,
            decision_id: pub.decision_id,
            policy_version_id: pub.policy_version_id,
            resolved_effective_date: pub.resolved_effective_date,
            sell_unit_rate_minor_units: pub.sell_unit_rate_minor_units,
            revision_id: pub.revision_id,
            revision_version: pub.revision_version,
            published_at: pub.published_at,
          })),
      },
      draftStateInputs: {
        charges: matchingCharges.map((c) => ({
          item_id: c.item_id,
          service_id: c.service_id,
          client_contract_id: c.client_contract_id,
          quantity: Number(c.quantity ?? 0),
          unit_price: Math.round(Number(c.unit_price ?? 0)),
          net_amount: Math.round(Number(c.net_amount ?? 0)),
          tax_amount: Math.round(Number(c.tax_amount ?? 0)),
          adjustment_source_kind: c.adjustment_source_kind,
          adjustment_source_id: c.adjustment_source_id,
          adjustment_source_revision:
            c.adjustment_source_revision != null ? Number(c.adjustment_source_revision) : null,
          updated_at: isoOrNull(c.updated_at),
        })),
        details: matchingDetails.map((d) => ({
          item_detail_id: d.item_detail_id,
          item_id: d.item_id,
          config_id: d.config_id,
          quantity: Number(d.quantity ?? 0),
          rate: Math.round(Number(d.rate ?? 0)),
          service_period_start: dateOnly(d.service_period_start),
          service_period_end: dateOnly(d.service_period_end),
        })),
      },
      contractRevisionInputs: {
        templateRevisions,
        assignmentRevisions,
        adjustments: adjustmentRows,
      },
    });
  }

  if (stampInputs.length === 0) {
    return {
      hasBoundItems: false,
      stamp: null,
      boundItems: [],
      invoiceCurrencyCode,
    };
  }

  const stamp = computeMarketplaceBoundInvoiceVersionStampPure({
    tenant,
    invoiceId: input.invoiceId,
    invoiceDraftHeader: {
      invoice_id: invoice.invoice_id,
      status: invoice.status,
      finalized_at: isoOrNull(invoice.finalized_at),
      subtotal: Math.round(Number(invoice.subtotal ?? 0)),
      tax: Math.round(Number(invoice.tax ?? 0)),
      total_amount: Math.round(Number(invoice.total_amount ?? 0)),
      currency_code: invoice.currency_code ?? null,
      billing_period_start: invPeriodStart,
      billing_period_end: invPeriodEnd,
      updated_at: isoOrNull(invoice.updated_at),
    },
    items: stampInputs,
  });

  return {
    hasBoundItems: true,
    stamp,
    boundItems,
    invoiceCurrencyCode,
  };
}

/**
 * Compute the canonical 4-component version stamp for a draft invoice with
 * marketplace-bound items. Preview/draft preparation and finalization both call
 * this exact evaluator so version tokens always match identically.
 */
export async function computeMarketplaceBoundInvoiceVersionStamp(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ComputeInvoiceVersionStampInput
): Promise<{
  readonly hasBoundItems: boolean;
  readonly stamp: MarketplaceBoundInvoiceVersionStamp | null;
}> {
  const ctx = await loadBoundInvoiceVersionContext(conn, tenant, input);
  return {
    hasBoundItems: ctx.hasBoundItems,
    stamp: ctx.stamp,
  };
}

export interface VerifyInvoiceMarketplaceFinalizationInput {
  readonly invoiceId: string;
  readonly invoice?: Record<string, unknown> | null;
  readonly expectedVersion?: MarketplaceFinalizationVersionExpectation | null;
  readonly asOfNow?: Date | string;
}

/**
 * Finalization-time version recheck & stale-draft guard invoked inside
 * `finalizeInvoiceWithKnex` (under `lockTenantBilling` + `invoices FOR UPDATE`)
 * through `packages/billing/src/services/enterpriseMarketplaceBridge.ts`.
 *
 * Returns `{ ok: true, blocked: false, hasBoundItems: false }` immediately for
 * unbound invoices. For marketplace-bound invoices:
 *   1. Verifies caller-supplied `expectedVersion` (token & 4 component hashes).
 *   2. Verifies zero active S8 `derivedChargeHeld` holds cover the bound items.
 *   3. Verifies contract revisions & mid-period adjustments agree with the draft.
 *   4. Verifies live authoritative source quantities for prorated bound items
 *      have not drifted since the draft was prepared.
 */
export async function verifyInvoiceMarketplaceFinalization(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: VerifyInvoiceMarketplaceFinalizationInput
): Promise<MarketplaceFinalizationCheckResult> {
  const ctx = await loadBoundInvoiceVersionContext(conn, tenant, {
    invoiceId: input.invoiceId,
    invoice: input.invoice,
    asOfNow: input.asOfNow,
  });

  if (!ctx.hasBoundItems || !ctx.stamp) {
    return {
      ok: true,
      blocked: false,
      hasBoundItems: false,
      conflictCode: null,
      reason: null,
      driftedDimensions: [],
      drifts: [],
      expectedVersion: input.expectedVersion ?? null,
      actualStamp: null,
    };
  }

  const drifts: MarketplaceFinalizationDriftDetail[] = [];
  let conflictCode: MarketplaceFinalizationConflictCode | null = null;

  // 1. Explicit preview / version expectation verification
  if (input.expectedVersion) {
    const cmp = compareMarketplaceFinalizationVersionExpectationPure(
      input.expectedVersion,
      ctx.stamp
    );
    if (!cmp.matches) {
      conflictCode = 'version_drift';
      drifts.push(...cmp.drifts);
    }
  }

  // 2. Automatic drift, hold, and stale-draft verification for every bound item
  for (const item of ctx.boundItems) {
    // 2a. Check contract-revision standing quantity/rate vs draft recurring detail
    const mergedRevs = [
      ...item.templateRevisions.map((r) => ({ ...r, isAssignment: false })),
      ...item.assignmentRevisions.map((r) => ({ ...r, isAssignment: true })),
    ]
      .filter((r) => r.effective_period_start <= item.periodStartDate)
      .sort(compareMergedRevisionsDesc);
    const effectiveRev = mergedRevs[0] ?? null;

    if (effectiveRev && item.recurringDetailQuantity !== null) {
      if (effectiveRev.quantity !== item.recurringDetailQuantity) {
        conflictCode ??= 'stale_draft';
        drifts.push({
          dimension: 'contract_revision',
          expected: String(item.recurringDetailQuantity),
          actual: String(effectiveRev.quantity),
          bindingId: item.binding.binding_id,
          message: `Draft recurring quantity (${item.recurringDetailQuantity}) is stale relative to effective contract revision ${effectiveRev.revision_id} v${effectiveRev.version} (${effectiveRev.quantity}) at ${item.periodStartDate}.`,
          details: {
            revisionId: effectiveRev.revision_id,
            revisionVersion: effectiveRev.version,
            draftQuantity: item.recurringDetailQuantity,
            revisionQuantity: effectiveRev.quantity,
          },
        });
      }
      if (
        effectiveRev.price_policy === 'override' &&
        effectiveRev.unit_rate_cents !== null &&
        item.recurringDetailRate !== null &&
        effectiveRev.unit_rate_cents !== item.recurringDetailRate
      ) {
        conflictCode ??= 'stale_draft';
        drifts.push({
          dimension: 'contract_revision',
          expected: String(item.recurringDetailRate),
          actual: String(effectiveRev.unit_rate_cents),
          bindingId: item.binding.binding_id,
          message: `Draft unit rate (${item.recurringDetailRate}) is stale relative to effective contract revision ${effectiveRev.revision_id} v${effectiveRev.version} (${effectiveRev.unit_rate_cents}) at ${item.periodStartDate}.`,
          details: {
            revisionId: effectiveRev.revision_id,
            revisionVersion: effectiveRev.version,
            draftRateMinorUnits: item.recurringDetailRate,
            revisionRateMinorUnits: effectiveRev.unit_rate_cents,
          },
        });
      }
    }

    // 2b. Check mid-period adjustment ledger coherence against draft charges
    const chargeBySourceId = new Map(
      item.contractChangeCharges
        .filter((c) => c.adjustment_source_id !== null)
        .map((c) => [c.adjustment_source_id!, c])
    );
    const chargeByItemId = new Map(
      item.contractChangeCharges.map((c) => [c.item_id, c])
    );

    for (const adj of item.adjustmentRows) {
      const sourceId = adj.segment_key ? adj.adjustment_id : adj.revision_id;
      const charge =
        (adj.settled_charge_id ? chargeByItemId.get(adj.settled_charge_id) : undefined) ??
        chargeBySourceId.get(sourceId);

      if (
        adj.status === 'pending' &&
        adj.amount_cents !== 0 &&
        adj.adjustment_period_start < item.periodEndDate
      ) {
        conflictCode ??= 'stale_draft';
        drifts.push({
          dimension: 'contract_revision',
          expected: 'settled_on_draft',
          actual: `pending:${adj.adjustment_id}`,
          bindingId: item.binding.binding_id,
          message: `Pending contract adjustment ${adj.adjustment_id} (${adj.amount_cents} minor units) covering [${adj.adjustment_period_start}, ${adj.adjustment_period_end}) has not been reconciled onto this draft invoice.`,
          details: {
            adjustmentId: adj.adjustment_id,
            revisionId: adj.revision_id,
            revisionVersion: adj.revision_version,
            amountCents: adj.amount_cents,
          },
        });
      } else if (
        adj.status === 'cancelled' &&
        adj.settled_invoice_id === input.invoiceId &&
        charge
      ) {
        conflictCode ??= 'stale_draft';
        drifts.push({
          dimension: 'draft_state',
          expected: 'removed_cancelled_adjustment',
          actual: `materialized:${charge.item_id}`,
          bindingId: item.binding.binding_id,
          message: `Cancelled contract adjustment ${adj.adjustment_id} is still materialized as charge ${charge.item_id} on this draft invoice; recalculate before finalizing.`,
          details: {
            adjustmentId: adj.adjustment_id,
            chargeItemId: charge.item_id,
          },
        });
      } else if (
        adj.status === 'settled' &&
        adj.settled_invoice_id === input.invoiceId
      ) {
        if (
          !charge ||
          charge.net_amount !== adj.amount_cents ||
          (charge.adjustment_source_revision !== null &&
            charge.adjustment_source_revision !== adj.revision_version)
        ) {
          conflictCode ??= 'stale_draft';
          drifts.push({
            dimension: 'draft_state',
            expected: `${adj.amount_cents}@v${adj.revision_version}`,
            actual: charge
              ? `${charge.net_amount}@v${charge.adjustment_source_revision ?? 'null'}`
              : 'missing_charge',
            bindingId: item.binding.binding_id,
            message: `Settled contract adjustment ${adj.adjustment_id} disagrees with its materialized draft charge; recalculate before finalizing.`,
            details: {
              adjustmentId: adj.adjustment_id,
              expectedAmountCents: adj.amount_cents,
              expectedRevisionVersion: adj.revision_version,
              actualChargeItemId: charge?.item_id ?? null,
              actualNetAmountCents: charge?.net_amount ?? null,
              actualRevisionVersion: charge?.adjustment_source_revision ?? null,
            },
          });
        }
      }
    }

    // 2c. Reconcile live S8 holds & source evidence for this binding period
    const asOfIso = new Date(Date.parse(item.periodEndIso) - 1).toISOString();
    const asOfNowIso =
      input.asOfNow != null
        ? isoOrNull(input.asOfNow) ?? asOfIso
        : asOfIso;

    const reconciliation = await reconcileContractItemBindingForPeriod(conn, tenant, {
      bindingId: item.binding.binding_id,
      periodStart: item.periodStartIso,
      periodEnd: item.periodEndIso,
      asOf: asOfIso,
      asOfNow: asOfNowIso,
      targetCurrencyCode: ctx.invoiceCurrencyCode ?? undefined,
    });

    if (reconciliation.holdDecision.derivedChargeHeld) {
      conflictCode ??= 'active_billing_hold';
      const holdCodes = reconciliation.holdDecision.holdReasons.map((h) => h.code);
      const isPolicyHold = holdCodes.some(
        (c) =>
          c === 'missing_price_evidence' ||
          c === 'stale_price_evidence' ||
          c === 'currency_mismatch' ||
          c === 'ambiguous_cost_basis'
      );
      drifts.push({
        dimension: isPolicyHold ? 'policy' : 'source',
        expected: 'eligible_for_billing',
        actual: `held:${holdCodes.join(',')}`,
        bindingId: item.binding.binding_id,
        message: `Binding "${item.binding.binding_id}" has an active marketplace billing hold (${holdCodes.join(', ')}) for [${item.periodStartDate}, ${item.periodEndDate}); resolve before finalizing.`,
        details: {
          holdCodes,
          holdReasons: reconciliation.holdDecision.holdReasons,
        },
      });
    } else if (
      (item.binding.quantity_authority === 'procured' ||
        item.binding.quantity_authority === 'assigned') &&
      item.enableProration &&
      !reconciliation.holdDecision.quantityMutationHeld &&
      reconciliation.proposedQuantity !== null &&
      item.recurringDetailQuantity !== null
    ) {
      const liveQty = Number(reconciliation.proposedQuantity);
      const nextBoundaryRev =
        item.assignmentRevisions.find(
          (r) => r.effective_period_start === item.periodEndDate
        ) ??
        item.templateRevisions.find(
          (r) => r.effective_period_start === item.periodEndDate
        ) ??
        null;
      const expectedEndQty = nextBoundaryRev
        ? nextBoundaryRev.quantity
        : item.recurringDetailQuantity;

      if (Number.isFinite(liveQty) && Math.round(liveQty) !== expectedEndQty) {
        conflictCode ??= 'source_drift';
        drifts.push({
          dimension: 'source',
          expected: String(expectedEndQty),
          actual: String(Math.round(liveQty)),
          bindingId: item.binding.binding_id,
          message: `Authoritative marketplace quantity (${Math.round(liveQty)}) for binding "${item.binding.binding_id}" drifted from the draft/scheduled standing quantity (${expectedEndQty}) covering [${item.periodStartDate}, ${item.periodEndDate}); apply quantity changes and recalculate before finalizing.`,
          details: {
            expectedStandingQuantity: expectedEndQty,
            liveAuthoritativeQuantity: Math.round(liveQty),
          },
        });
      }
    }

    // 2d. Check latest effective applied pricing publication (or, when no
    //     publication exists, only the single latest chronological applicable
    //     contract-item decision) for periodStartDate — never match superseded
    //     historical decisions or unpublished previews once superseded/applied.
    if (item.recurringDetailRate !== null) {
      const effectiveAppliedPublications = item.appliedPricingPublications
        .filter((pub) => pub.resolved_effective_date === item.periodStartDate)
        .sort((a, b) => {
          const pubCmp = (b.published_at ?? '').localeCompare(a.published_at ?? '');
          if (pubCmp !== 0) return pubCmp;
          const createdCmp = (b.created_at ?? '').localeCompare(a.created_at ?? '');
          if (createdCmp !== 0) return createdCmp;
          const revCmp = (b.revision_version ?? 0) - (a.revision_version ?? 0);
          if (revCmp !== 0) return revCmp;
          const pvCmp = (b.policy_version_number ?? 0) - (a.policy_version_number ?? 0);
          if (pvCmp !== 0) return pvCmp;
          return b.publication_id.localeCompare(a.publication_id);
        });
      const latestAppliedPub = effectiveAppliedPublications[0] ?? null;

      if (latestAppliedPub) {
        if (
          latestAppliedPub.price_policy !== 'catalog' &&
          latestAppliedPub.sell_unit_rate_minor_units !== item.recurringDetailRate
        ) {
          conflictCode ??= 'version_drift';
          drifts.push({
            dimension: 'policy',
            expected: String(item.recurringDetailRate),
            actual: String(latestAppliedPub.sell_unit_rate_minor_units),
            bindingId: item.binding.binding_id,
            message: `Draft unit rate (${item.recurringDetailRate}) disagrees with latest applied marketplace pricing publication ${latestAppliedPub.publication_id} (${latestAppliedPub.sell_unit_rate_minor_units}) for ${item.periodStartDate}.`,
            details: {
              publicationId: latestAppliedPub.publication_id,
              decisionId: latestAppliedPub.decision_id,
              policyVersionId: latestAppliedPub.policy_version_id,
              draftRateMinorUnits: item.recurringDetailRate,
              publishedRateMinorUnits: latestAppliedPub.sell_unit_rate_minor_units,
            },
          });
        }
      } else {
        const applicableDecisions = item.pricingDecisions
          .filter(
            (d) =>
              d.resolved_effective_date === item.periodStartDate &&
              d.precedence_source === 'contract_item_override'
          )
          .sort((a, b) => {
            const asOfCmp = (b.evaluation_as_of ?? '').localeCompare(a.evaluation_as_of ?? '');
            if (asOfCmp !== 0) return asOfCmp;
            const createdCmp = (b.created_at ?? '').localeCompare(a.created_at ?? '');
            if (createdCmp !== 0) return createdCmp;
            const pvCmp = (b.policy_version_number ?? 0) - (a.policy_version_number ?? 0);
            if (pvCmp !== 0) return pvCmp;
            return b.decision_id.localeCompare(a.decision_id);
          });
        const latestDecision = applicableDecisions[0] ?? null;
        if (
          latestDecision &&
          latestDecision.pricing_mode !== 'fixed_rate' &&
          latestDecision.sell_unit_rate_minor_units !== item.recurringDetailRate
        ) {
          conflictCode ??= 'version_drift';
          drifts.push({
            dimension: 'policy',
            expected: String(item.recurringDetailRate),
            actual: String(latestDecision.sell_unit_rate_minor_units),
            bindingId: item.binding.binding_id,
            message: `Draft unit rate (${item.recurringDetailRate}) disagrees with latest effective marketplace pricing decision ${latestDecision.decision_id} (${latestDecision.sell_unit_rate_minor_units}) for ${item.periodStartDate}.`,
            details: {
              decisionId: latestDecision.decision_id,
              policyVersionId: latestDecision.policy_version_id,
              draftRateMinorUnits: item.recurringDetailRate,
              decisionRateMinorUnits: latestDecision.sell_unit_rate_minor_units,
            },
          });
        }
      }
    }
  }

  if (drifts.length > 0) {
    const driftedDimensions = Array.from(
      new Set(drifts.map((d) => d.dimension))
    ) as MarketplaceFinalizationVersionDimension[];
    const primaryReason =
      drifts.length === 1
        ? drifts[0].message
        : `Invoice ${input.invoiceId} cannot be finalized because ${drifts.length} marketplace version/state check(s) failed (${driftedDimensions.join(', ')}): ${drifts[0].message}`;
    return {
      ok: false,
      blocked: true,
      hasBoundItems: true,
      conflictCode: conflictCode ?? 'version_drift',
      reason: primaryReason,
      driftedDimensions,
      drifts,
      expectedVersion: input.expectedVersion ?? null,
      actualStamp: ctx.stamp,
    };
  }

  return {
    ok: true,
    blocked: false,
    hasBoundItems: true,
    conflictCode: null,
    reason: null,
    driftedDimensions: [],
    drifts: [],
    expectedVersion: input.expectedVersion ?? null,
    actualStamp: ctx.stamp,
  };
}

/**
 * Convenience reader: list all durable protected-period correction issues for a
 * tenant (filtered optionally by bindingId, invoiceId, or status).
 */
export async function listProtectedPeriodCorrectionIssues(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: {
    readonly bindingId?: string;
    readonly clientId?: string;
    readonly invoiceId?: string;
    readonly status?: 'open' | 'acknowledged' | 'resolved';
  } = {}
): Promise<MarketplaceReconciliationIssueRow[]> {
  const query = marketplaceReconciliationIssueTables(conn, tenant).issues();
  if (filter.bindingId) query.andWhere({ binding_id: filter.bindingId });
  if (filter.clientId) query.andWhere({ client_id: filter.clientId });
  if (filter.status) query.andWhere({ status: filter.status });
  const rows = await query.orderBy('last_occurred_at', 'desc').orderBy('issue_id', 'asc');
  return rows.filter((row) => {
    const details = parseJsonObject(row.details);
    if (details.issueCategory !== MARKETPLACE_PROTECTED_PERIOD_ISSUE_CATEGORY) {
      return false;
    }
    if (filter.invoiceId) {
      const protectedInv = parseJsonObject(details.protectedInvoice);
      return protectedInv.invoiceId === filter.invoiceId;
    }
    return true;
  });
}

export async function findActiveBindingForContractItemScope(
  conn: Knex | Knex.Transaction,
  tenant: string,
  params: {
    readonly clientContractId: string;
    readonly contractLineId: string;
    readonly serviceId: string;
    readonly configId?: string | null;
    readonly asOfDate: string;
  }
): Promise<MarketplaceContractItemBindingRow | null> {
  const asOfIso = `${params.asOfDate.slice(0, 10)}T00:00:00.000Z`;
  const rows = await marketplaceContractBindingTables(conn, tenant)
    .bindings()
    .where({
      client_contract_id: params.clientContractId,
      contract_line_id: params.contractLineId,
      service_id: params.serviceId,
      status: 'active',
    })
    .where('effective_start', '<=', asOfIso)
    .where((qb) => {
      qb.whereNull('effective_end').orWhere('effective_end', '>', asOfIso);
    })
    .orderBy('effective_start', 'desc')
    .orderBy('binding_id', 'asc');

  if (params.configId) {
    const exact = rows.find((r) => r.config_id === params.configId);
    if (exact) return exact;
    return rows.find((r) => r.config_id === null) ?? null;
  }
  return rows.find((r) => r.config_id === null) ?? rows[0] ?? null;
}

export { getContractItemBinding };
