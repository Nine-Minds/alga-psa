/**
 * Database loaders for the deferred-revenue report. Every read is tenant
 * scoped through `tenantDb`; the orchestration in getDeferredRevenueReport.ts
 * composes these into the rollforward payload.
 */

import type { Knex } from 'knex';
import { tenantDb, type TenantDb } from '@alga-psa/db';
import { toCalendarDateString } from '@alga-psa/core';
// The schedule-selection semantics live in one place now (plan §0.5 / §2.3):
// the deferred-revenue report and the billing engine cannot disagree about
// which pricing schedule is active, including the null-rate-latest case.
import { selectActivePricingSchedule, selectEffectiveServicePrice } from '@alga-psa/shared/billingClients/resolveFixedLineRate';
import type { ServicePriceRateRow } from '@alga-psa/shared/billingClients/resolveFixedLineRate';
import { fixedMemberContributionCents, fixedRateBasisOf } from '@alga-psa/shared/billingClients/fixedMemberRate';

import { resolvePeriodFee, type BilledFeeCandidate } from './fee';
import { classifyCreditSource, type CreditSourceInvoice } from './creditSource';
import type { BucketPeriodInput } from './hours';
import type { HourBlockAdjustmentInput, HourBlockAllocationInput, HourBlockInput } from './blocks';
import { reconstructCreditBalances, type CreditTransactionRow } from './credits';
import type { CreditDetailRow } from './types';

/** Finalized invoice statuses (legacy 'Unpaid' etc. treated as billed). */
const NON_BILLED_INVOICE_STATUSES = new Set(['draft', 'cancelled', 'pending', 'void']);

export const CREDIT_TRANSACTION_TYPES = [
  'credit_issuance',
  'credit_issuance_from_negative_invoice',
  'prepayment',
  'credit_application',
  'credit_expiration',
  'credit_adjustment',
  'credit_transfer',
];

export interface LoadedClient {
  clientId: string;
  clientName: string;
  defaultCurrencyCode: string | null;
}

export interface CreditTrackingDetailRow {
  creditId: string;
  transactionId: string;
  clientId: string;
  currencyCode: string;
  amount: number;
  remainingAmount: number;
  expirationDate: string | null;
  isExpired: boolean;
  transactionType: string;
  issuedDate: string;
  description: string | null;
  invoiceId: string | null;
  metadata: unknown;
}

export interface RawBucketPeriodRow {
  usageId: string;
  contractLineId: string;
  contractId: string;
  contractLineName: string;
  clientId: string;
  serviceId: string;
  serviceName: string;
  periodStart: string;
  periodEnd: string;
  minutesUsed: number;
  rolledOverMinutes: number;
  totalMinutes: number;
  allowRollover: boolean;
  currencyCode: string;
  /** contract_lines.custom_rate in cents, when set. */
  lineCustomRate: number | null;
  /**
   * Effective `service_prices` rate for the contract's currency at the period
   * start, when a row exists. Billing prefers this over the legacy
   * currency-untagged `default_rate`; the report must too (correction #5).
   */
  catalogCurrencyRate?: number | null;
  /** service_catalog.default_rate in cents, when set. */
  catalogDefaultRate: number | null;
}

export interface RawPricingScheduleRow {
  contractId: string;
  /** NULL = contract-wide; otherwise the schedule is scoped to this line. */
  contractLineId: string | null;
  effectiveDate: string;
  endDate: string | null;
  customRate: number | null;
}

export interface RawFixedFeeRow {
  contractLineId: string;
  serviceId: string;
  servicePeriodStart: string | null;
  servicePeriodEnd: string | null;
  rate: number;
  quantity: number;
}

export interface RawFixedConfigRow {
  contractLineId: string;
  serviceId: string;
  baseRate: number | null;
  quantity: number;
}

function toStringValue(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return String(value);
}

function toNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function loadClients(conn: Knex | Knex.Transaction, tenant: string, db = tenantDb(conn, tenant)): Promise<LoadedClient[]> {
  const rows = await db.table('clients')
    .select('client_id', 'client_name', 'default_currency_code')
    .where('is_inactive', false);
  return rows.map((row) => ({
    clientId: row.client_id,
    clientName: row.client_name,
    defaultCurrencyCode: row.default_currency_code ?? null,
  }));
}

export async function loadCreditTransactions(
  conn: Knex | Knex.Transaction,
  tenant: string,
  scopedDb?: TenantDb,
): Promise<CreditTransactionRow[]> {
  const rows = await (scopedDb ?? tenantDb(conn, tenant))
    .table('transactions')
    .whereIn('type', CREDIT_TRANSACTION_TYPES)
    .select(
      'transaction_id',
      'client_id',
      'currency_code',
      'type',
      'amount',
      'created_at',
      'metadata',
      'related_transaction_id',
    );
  return rows.map((row) => ({
    transactionId: row.transaction_id,
    clientId: row.client_id,
    currencyCode: row.currency_code || 'USD',
    type: row.type,
    amount: toNumber(row.amount),
    createdAt: toStringValue(row.created_at),
    metadata: row.metadata ?? null,
    relatedTransactionId: row.related_transaction_id ?? null,
  }));
}

export async function loadCreditTrackingDetails(
  conn: Knex | Knex.Transaction,
  tenant: string,
  scopedDb?: TenantDb,
): Promise<CreditTrackingDetailRow[]> {
  const db = tenantDb(conn, tenant);
  const query = (scopedDb ?? db).table('credit_tracking as ct');
  db.tenantJoin(query, 'transactions as t', 'ct.transaction_id', 't.transaction_id', {
    type: 'left',
    on: (join) => join.andOn('ct.client_id', '=', 't.client_id'),
  });

  const rows = await query.select(
    'ct.credit_id',
    'ct.transaction_id',
    'ct.client_id',
    'ct.currency_code',
    'ct.amount',
    'ct.remaining_amount',
    'ct.expiration_date',
    'ct.is_expired',
    't.type as transaction_type',
    't.created_at as issued_date',
    't.description',
    't.invoice_id',
    't.metadata',
  );

  return rows.map((row) => ({
    creditId: row.credit_id,
    transactionId: row.transaction_id,
    clientId: row.client_id,
    currencyCode: row.currency_code || 'USD',
    amount: toNumber(row.amount),
    remainingAmount: toNumber(row.remaining_amount),
    expirationDate: row.expiration_date ? toStringValue(row.expiration_date) : null,
    isExpired: Boolean(row.is_expired),
    transactionType: row.transaction_type ?? '',
    issuedDate: toStringValue(row.issued_date),
    description: row.description ?? null,
    invoiceId: row.invoice_id ?? null,
    metadata: row.metadata ?? null,
  }));
}

export async function loadCreditInvoices(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceIds: Array<string | null>,
  scopedDb?: TenantDb,
): Promise<Map<string, CreditSourceInvoice>> {
  const distinct = Array.from(new Set(invoiceIds.filter((id): id is string => Boolean(id))));
  const result = new Map<string, CreditSourceInvoice>();
  if (distinct.length === 0) return result;

  const rows = await (scopedDb ?? tenantDb(conn, tenant))
    .table('invoices')
    .whereIn('invoice_id', distinct)
    .select('invoice_id', 'invoice_number', 'is_prepayment', 'invoice_type');

  for (const row of rows) {
    result.set(row.invoice_id, {
      invoiceId: row.invoice_id,
      invoiceNumber: row.invoice_number ?? null,
      isPrepayment: Boolean(row.is_prepayment),
      invoiceType: row.invoice_type ?? null,
    });
  }
  return result;
}

/**
 * Prepaid hour blocks with their burn allocations for the rollforward.
 * Pending blocks (issuance invoice not finalized) carry no liability and are
 * excluded; never-issued voided blocks (deleted draft) too. Allocations are
 * immutable dated events grouped onto their block.
 */
export async function loadHourBlocks(
  conn: Knex | Knex.Transaction,
  tenant: string,
  scopedDb?: TenantDb,
): Promise<RawHourBlockRow[]> {
  const db = tenantDb(conn, tenant);
  const query = (scopedDb ?? db).table('hour_blocks as hb');
  db.tenantJoin(query, 'service_catalog as sc', 'hb.service_id', 'sc.service_id', { type: 'left' });
  db.tenantJoin(query, 'contract_lines as cl', 'hb.contract_line_id', 'cl.contract_line_id', { type: 'left' });
  db.tenantJoin(query, 'contracts as ct', 'cl.contract_id', 'ct.contract_id', { type: 'left' });

  const blocks = await query
    .whereNot({ 'hb.status': 'pending' })
    .whereNotNull('hb.purchased_at')
    .select(
      'hb.block_id',
      'hb.client_id',
      'hb.currency_code',
      'hb.hourly_rate',
      'hb.total_minutes',
      'hb.purchase_amount',
      'hb.status',
      'hb.purchased_at',
      'hb.expiration_date',
      'hb.voided_at',
      'sc.service_name',
      'ct.contract_name',
    );

  const blockIds = blocks.map((block) => block.block_id);
  const allocationsByBlock = new Map<string, HourBlockAllocationInput[]>();
  const adjustmentsByBlock = new Map<string, HourBlockAdjustmentInput[]>();
  const expiredAtByBlock = new Map<string, string>();
  if (blocks.length > 0) {
    // Burn attribution: the allocation's own created_at moves whenever the
    // nightly reconcile deletes/re-creates rows for uninvoiced time; the
    // time entry's work_date is the stable economic event date.
    const allocationQuery = db.table('hour_block_time_allocations as hba');
    if (scopedDb) {
      db.tenantJoinSubquery(allocationQuery, scopedDb.table('time_entries').select('tenant', 'entry_id', 'work_date').as('te'),
        'hba.time_entry_id', 'te.entry_id',
        { type: 'left', rootTenantColumn: 'hba.tenant', joinedTenantColumn: 'te.tenant' });
      allocationQuery.where((query) => query.whereNull('hba.time_entry_id').orWhereNotNull('te.entry_id'));
    } else {
      db.tenantJoin(allocationQuery, 'time_entries as te', 'te.entry_id', 'hba.time_entry_id', { type: 'left' });
    }
    const allocationRows = await allocationQuery
      .whereIn('hba.block_id', blockIds)
      .select('hba.block_id', 'hba.minutes', 'hba.created_at', 'te.work_date');
    for (const row of allocationRows) {
      const list = allocationsByBlock.get(row.block_id) ?? [];
      const attributionDate = row.work_date
        ? toCalendarDateString(row.work_date)!
        : toStringValue(row.created_at);
      list.push({ date: attributionDate, minutes: toNumber(row.minutes) });
      allocationsByBlock.set(row.block_id, list);
    }

    const adjustmentRows = await db
      .table('hour_block_audit')
      .whereIn('block_id', blockIds)
      .where({ type: 'adjustment' })
      .whereNotNull('minutes_delta')
      .select('block_id', 'minutes_delta', 'created_at', 'metadata');
    for (const row of adjustmentRows) {
      const list = adjustmentsByBlock.get(row.block_id) ?? [];
      const previous = row.metadata?.previous_remaining_minutes;
      list.push({
        date: toStringValue(row.created_at),
        minutes: toNumber(row.minutes_delta),
        previousRemainingMinutes: previous != null && Number.isFinite(Number(previous)) && Number(previous) >= 0
          ? Number(previous)
          : null,
      });
      adjustmentsByBlock.set(row.block_id, list);
    }

    // Settled-expiry dates: manual/contract-end expirations may leave
    // expiration_date null (or in the future), so the audit trail carries the
    // date the block actually stopped being usable.
    const expiryRows = await db
      .table('hour_block_audit')
      .whereIn('block_id', blockIds)
      .whereIn('type', ['manual_expiration', 'auto_expiration', 'contract_end_expiration'])
      .select('block_id', 'created_at');
    for (const row of expiryRows) {
      const settled = toStringValue(row.created_at).slice(0, 10);
      const current = expiredAtByBlock.get(row.block_id);
      if (!current || settled < current) expiredAtByBlock.set(row.block_id, settled);
    }
  }

  return blocks.map((row) => ({
    blockId: row.block_id,
    clientId: row.client_id,
    serviceName: row.service_name ?? 'Prepaid hours',
    contractName: row.contract_name ?? null,
    currencyCode: row.currency_code || 'USD',
    hourlyRate: toNumber(row.hourly_rate),
    totalMinutes: toNumber(row.total_minutes),
    purchaseAmount: toNumber(row.purchase_amount),
    status: String(row.status),
    purchasedAt: row.purchased_at ? toStringValue(row.purchased_at) : null,
    expirationDate: toCalendarDateString(row.expiration_date),
    voidedAt: row.voided_at ? toStringValue(row.voided_at) : null,
    expiredAt: expiredAtByBlock.get(row.block_id) ?? null,
    adjustments: adjustmentsByBlock.get(row.block_id) ?? [],
    allocations: allocationsByBlock.get(row.block_id) ?? [],
  }));
}

export async function loadBucketPeriods(
  conn: Knex | Knex.Transaction,
  tenant: string,
  scopedDb?: TenantDb,
): Promise<RawBucketPeriodRow[]> {
  const db = tenantDb(conn, tenant);
  const query = (scopedDb ?? db).table('bucket_usage as bu');
  // Weighted-burn pool keying: usage rows point at the pool.
  db.tenantJoin(query, 'contract_line_buckets as clb', 'bu.bucket_id', 'clb.bucket_id');
  db.tenantJoin(query, 'contract_lines as cl', 'clb.contract_line_id', 'cl.contract_line_id');
  db.tenantJoin(query, 'contracts as ct', 'cl.contract_id', 'ct.contract_id');
  db.tenantJoin(query, 'service_catalog as sc', 'bu.service_catalog_id', 'sc.service_id');

  const rows = await query.select(
    'bu.usage_id',
    'bu.contract_line_id',
    'bu.client_id',
    'bu.service_catalog_id',
    'bu.period_start',
    'bu.period_end',
    'bu.minutes_used',
    'bu.rolled_over_minutes',
    'clb.total_minutes',
    'clb.allow_rollover',
    'ct.contract_id',
    'cl.contract_line_name',
    'cl.custom_rate',
    'ct.currency_code',
    'sc.service_name',
    'sc.default_rate',
  );

  const serviceIds = Array.from(
    new Set(rows.map((row) => String(row.service_catalog_id)).filter(Boolean)),
  );
  const priceRows = serviceIds.length > 0
    ? await db
        .table('service_prices')
        .whereIn('service_id', serviceIds)
        .select('price_id', 'service_id', 'currency_code', 'rate', 'effective_date')
    : [];

  return rows.map((row) => {
    const periodStart = toStringValue(row.period_start).slice(0, 10);
    const currencyCode = row.currency_code || 'USD';
    const effectivePrice = selectEffectiveServicePrice(
      priceRows as ServicePriceRateRow[],
      String(row.service_catalog_id),
      currencyCode,
      periodStart,
    );
    return {
      usageId: row.usage_id,
      contractLineId: row.contract_line_id,
      contractId: row.contract_id,
      contractLineName: row.contract_line_name ?? 'Unnamed contract line',
      clientId: row.client_id,
      serviceId: row.service_catalog_id,
      serviceName: row.service_name ?? 'Unnamed service',
      periodStart,
      periodEnd: toStringValue(row.period_end).slice(0, 10),
      minutesUsed: toNumber(row.minutes_used),
      rolledOverMinutes: toNumber(row.rolled_over_minutes),
      totalMinutes: toNumber(row.total_minutes),
      allowRollover: Boolean(row.allow_rollover),
      currencyCode,
      lineCustomRate: row.custom_rate !== null && row.custom_rate !== undefined ? toNumber(row.custom_rate) : null,
      catalogCurrencyRate: effectivePrice?.rateCents ?? null,
      // Legacy currency-untagged mirror. Kept only as the fallback for the
      // tenant default currency when no `service_prices` row exists.
      catalogDefaultRate: row.default_rate !== null && row.default_rate !== undefined ? toNumber(row.default_rate) : null,
    };
  });
}

/**
 * Pricing-schedule rows per contract, in the shape the shared resolver reads.
 * Selection semantics are NOT re-implemented here — see
 * {@link resolvePricingScheduleRate}, which delegates to the resolver.
 */
export async function loadPricingScheduleRates(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractIds: Array<string>,
): Promise<RawPricingScheduleRow[]> {
  const distinct = Array.from(new Set(contractIds.filter(Boolean)));
  if (distinct.length === 0) return [];

  const rows = await tenantDb(conn, tenant)
    .table('contract_pricing_schedules')
    .whereIn('contract_id', distinct)
    .select('contract_id', 'contract_line_id', 'effective_date', 'end_date', 'custom_rate');

  return rows.map((row) => ({
    contractId: row.contract_id,
    contractLineId: row.contract_line_id ?? null,
    effectiveDate: toCalendarDateString(row.effective_date)!,
    endDate: toCalendarDateString(row.end_date),
    customRate: row.custom_rate !== null && row.custom_rate !== undefined ? toNumber(row.custom_rate) : null,
  }));
}

function addDays(dateString: string, days: number): string {
  const date = new Date(Date.parse(`${dateString}T00:00:00.000Z`));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/**
 * Resolve the pricing-schedule custom rate in effect for an inclusive bucket
 * period, or null when no schedule overrides it.
 *
 * Delegates to the shared resolver's `selectActivePricingSchedule`, which
 * preserves the billing engine's ordering: the latest active schedule wins and
 * its null rate is checked *after* selection. A null-rate latest schedule
 * therefore blocks older schedules here exactly as it does in billing (plan
 * §2.3, test T21) — the previous implementation skipped null-rate rows before
 * choosing a winner and so silently fell back to an older schedule.
 */
export function resolvePricingScheduleRate(
  periodStart: string,
  periodEnd: string,
  contractId: string,
  schedules: RawPricingScheduleRow[],
  contractLineId: string | null = null,
): number | null {
  const forContract = schedules.filter((schedule) => schedule.contractId === contractId);
  if (forContract.length === 0) return null;

  const active = selectActivePricingSchedule(
    forContract.map((schedule) => ({
      schedule_id: null,
      contract_line_id: schedule.contractLineId,
      effective_date: schedule.effectiveDate,
      end_date: schedule.endDate,
      custom_rate: schedule.customRate,
    })),
    contractLineId ?? '',
    { start: periodStart, end: addDays(periodEnd, 1) },
  );

  if (!active || active.custom_rate === null || active.custom_rate === undefined) {
    return null;
  }
  return toNumber(active.custom_rate);
}

/**
 * Billed fixed-config fees for bucket lines on finalized invoices:
 * invoice_charges → invoice_charge_details.config_id →
 * contract_line_service_configuration (configuration_type = 'Fixed').
 */
export async function loadBilledBucketFees(
  conn: Knex | Knex.Transaction,
  tenant: string,
  scopedDb?: TenantDb,
): Promise<BilledFeeCandidate[]> {
  const db = tenantDb(conn, tenant);
  const query = db.table('invoice_charge_details as iid');
  db.tenantJoin(query, 'contract_line_service_configuration as clsc', 'iid.config_id', 'clsc.config_id');
  db.tenantJoin(query, 'invoice_charges as ic', 'iid.item_id', 'ic.item_id');
  if (scopedDb) {
    db.tenantJoinSubquery(query, scopedDb.table('invoices').select('tenant', 'invoice_id', 'status').as('inv'),
      'ic.invoice_id', 'inv.invoice_id', { rootTenantColumn: 'ic.tenant', joinedTenantColumn: 'inv.tenant' });
  } else {
    db.tenantJoin(query, 'invoices as inv', 'ic.invoice_id', 'inv.invoice_id');
  }

  const rows = await query
    .where('clsc.configuration_type', 'Fixed')
    .whereNotIn('inv.status', Array.from(NON_BILLED_INVOICE_STATUSES))
    .select(
      'clsc.contract_line_id',
      'clsc.service_id',
      'iid.service_period_start',
      'iid.service_period_end',
      'iid.rate',
      'iid.quantity',
    );

  return rows.map((row) => ({
    contractLineId: row.contract_line_id,
    serviceId: row.service_id,
    servicePeriodStart: row.service_period_start ? toStringValue(row.service_period_start).slice(0, 10) : '',
    servicePeriodEnd: row.service_period_end ? toStringValue(row.service_period_end).slice(0, 10) : '',
    feeCents: toNumber(row.rate) * Math.max(1, toNumber(row.quantity) || 1),
  }));
}

/**
 * Configured base rate per bucket line×service from the line's Fixed config
 * (contract_line_service_fixed_config.base_rate read through its basis: a
 * share as-is, a per-unit rate × quantity), in cents. The
 * report's fee fallback resolves: contract-line custom rate → this →
 * service-catalog default rate.
 */
export async function loadFixedConfigBaseRates(
  conn: Knex | Knex.Transaction,
  tenant: string,
): Promise<Map<string, number | null>> {
  const db = tenantDb(conn, tenant);

  const fixedConfigsQuery = db.table('contract_line_service_configuration as clsc');
  db.tenantJoin(
    fixedConfigsQuery,
    'contract_line_service_fixed_config as fc',
    'clsc.config_id',
    'fc.config_id',
    { type: 'left' },
  );
  const fixedConfigs = await fixedConfigsQuery
    .where('clsc.configuration_type', 'Fixed')
    .select(
      'clsc.contract_line_id',
      'clsc.service_id',
      'clsc.quantity as config_quantity',
      'fc.base_rate',
      'fc.base_rate_basis',
      'fc.pricing_basis',
    );

  const byLineService = new Map<string, number | null>();

  for (const row of fixedConfigs) {
    const quantity = Math.max(1, toNumber(row.config_quantity) || 1);
    const baseRate = row.base_rate !== null && row.base_rate !== undefined ? toNumber(row.base_rate) : null;
    // A share is the member's slice of the line fee and is never scaled;
    // a per-unit rate is multiplied by quantity (clamped to at least 1).
    byLineService.set(
      `${row.contract_line_id}\u0000${row.service_id}`,
      baseRate !== null ? fixedMemberContributionCents(baseRate, fixedRateBasisOf(row), quantity) : null,
    );
  }

  return byLineService;
}

/** A loaded hour block, shaped for {@link HourBlockInput} plus display fields. */
export type RawHourBlockRow = HourBlockInput;

export interface BuildDeferredRevenueInput {
  clients: LoadedClient[];
  creditTransactions: CreditTransactionRow[];
  creditTracking: CreditTrackingDetailRow[];
  creditInvoices: Map<string, CreditSourceInvoice>;
  bucketPeriods: RawBucketPeriodRow[];
  /** Prepaid hour blocks (non-pending, ever purchased) with allocations. */
  hourBlocks: RawHourBlockRow[];
  billedFees: BilledFeeCandidate[];
  /** fixed-config base rate × quantity, keyed by `${contractLineId}\u0000${serviceId}`. */
  fixedConfigBaseRates: Map<string, number | null>;
  /** contract_pricing_schedules rows for every bucket-period contract. */
  pricingSchedules: RawPricingScheduleRow[];
}

export async function loadDeferredRevenueData(
  conn: Knex | Knex.Transaction,
  tenant: string,
  scopedDb?: TenantDb,
): Promise<BuildDeferredRevenueInput> {
  const [clients, creditTransactions, creditTracking, bucketPeriods, hourBlocks, billedFees, fixedConfigBaseRates] =
    await Promise.all([
      loadClients(conn, tenant, scopedDb),
      loadCreditTransactions(conn, tenant, scopedDb),
      loadCreditTrackingDetails(conn, tenant, scopedDb),
      loadBucketPeriods(conn, tenant, scopedDb),
      loadHourBlocks(conn, tenant, scopedDb),
      loadBilledBucketFees(conn, tenant, scopedDb),
      loadFixedConfigBaseRates(conn, tenant),
    ]);

  const pricingSchedules = await loadPricingScheduleRates(
    conn,
    tenant,
    bucketPeriods.map((period) => period.contractId),
  );

  const invoiceIds = [
    ...creditTracking.map((credit) => credit.invoiceId),
    ...creditTracking.map((credit) =>
      typeof credit.metadata === 'object' && credit.metadata !== null
        ? (credit.metadata as Record<string, unknown>).source_invoice_id
        : null,
    ),
  ].filter((id): id is string => typeof id === 'string' && id.length > 0);

  const creditInvoices = await loadCreditInvoices(conn, tenant, invoiceIds, scopedDb);

  return {
    clients,
    creditTransactions,
    creditTracking,
    creditInvoices,
    bucketPeriods,
    hourBlocks,
    billedFees,
    fixedConfigBaseRates,
    pricingSchedules,
  };
}

/**
 * Resolve the fallback (not-yet-billed) period fee for a bucket line×service
 * in the billing engine's rate-resolution order: pricing-schedule custom rate
 * → contract-line custom rate → fixed-config base rate × quantity →
 * effective service-price in the contract currency → legacy catalog default.
 */
export function resolveConfiguredFee(
  period: RawBucketPeriodRow,
  baseRateCents: number | null,
  pricingScheduleRate: number | null,
): number | null {
  if (pricingScheduleRate !== null) return pricingScheduleRate;
  if (period.lineCustomRate !== null) return period.lineCustomRate;
  if (baseRateCents !== null) return baseRateCents;
  if (period.catalogCurrencyRate != null) return period.catalogCurrencyRate;
  if (period.catalogDefaultRate !== null) return period.catalogDefaultRate;
  return null;
}

/** Build the per-period inputs for the hours rollforward with fees resolved. */
export function buildBucketPeriodInputs(
  data: BuildDeferredRevenueInput,
): BucketPeriodInput[] {
  return data.bucketPeriods.map((period) => {
    const pricingScheduleRate = resolvePricingScheduleRate(
      period.periodStart,
      period.periodEnd,
      period.contractId,
      data.pricingSchedules,
      period.contractLineId,
    );
    const configuredFee = resolveConfiguredFee(
      period,
      data.fixedConfigBaseRates.get(`${period.contractLineId}\u0000${period.serviceId}`) ?? null,
      pricingScheduleRate,
    );
    const resolved = resolvePeriodFee(
      period.periodStart,
      period.periodEnd,
      period.contractLineId,
      period.serviceId,
      data.billedFees,
      configuredFee,
    );
    return {
      ...period,
      periodFee: resolved.feeCents,
      feeSource: resolved.feeSource,
    };
  });
}

/**
 * Build the credit detail rows for the report payload, grounded in the
 * selected month. A credit issued at or after the month's end did not exist
 * during the month — it can contribute nothing to opening, movement, or
 * closing, so it must not surface a detail row (or retain its client). Rows
 * issued before the month's end are kept even when their current remaining
 * balance is zero: a pre-month issuance still explains opening/closing or an
 * in-month application/expiration.
 *
 * Each row's `remainingAmount` is reconstructed from the ledger as of the
 * month's end (see `reconstructCreditBalances`), not read from today's
 * `credit_tracking` — so a credit issued in M-1 and fully applied in M+1 still
 * reports its outstanding balance for month M. Retention (whether the row
 * keeps a client on the report) is decided in compose.ts from this value plus
 * in-month movement.
 */
export function buildCreditDetailRows(
  creditTracking: CreditTrackingDetailRow[],
  creditTransactions: CreditTransactionRow[],
  creditInvoices: Map<string, CreditSourceInvoice>,
  month: string,
): CreditDetailRow[] {
  const [year, monthIndex] = month.split('-').map(Number);
  const monthEnd = Date.UTC(year, monthIndex, 1);
  const reconstruction = reconstructCreditBalances(month, creditTracking, creditTransactions);

  return creditTracking
    .filter((credit) => {
      const issuedMs = Date.parse(credit.issuedDate);
      return Number.isFinite(issuedMs) && issuedMs < monthEnd;
    })
    .map((credit) => {
      const classification = classifyCreditSource(
        credit.transactionType,
        credit.invoiceId,
        credit.metadata,
        creditInvoices,
      );
      const reconstructed = reconstruction.get(credit.creditId);
      return {
        creditId: credit.creditId,
        transactionId: credit.transactionId,
        clientId: credit.clientId,
        issuedDate: credit.issuedDate,
        description: credit.description,
        amount: credit.amount,
        remainingAmount: reconstructed?.remainingAsOfMonthEnd ?? credit.remainingAmount,
        inMonthMovement: reconstructed?.inMonthMovement ?? 0,
        reconstructionLimited: reconstructed?.limited ?? false,
        expirationDate: credit.expirationDate,
        isExpired: credit.isExpired,
        sourceKind: classification.sourceKind,
        qboReachable: classification.qboReachable,
        invoiceNumber: classification.invoiceNumber,
        currencyCode: credit.currencyCode,
      };
    });
}
