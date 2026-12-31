import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { BillingCycleType, ISO8601String, IClient } from '@alga-psa/types';
import {
  ensureUtcMidnightIsoDate,
  getAnchorDefaultsForCycle,
  getBillingPeriodForDate,
  getNextBillingBoundaryAfter,
  normalizeAnchorSettingsForCycle,
  validateAnchorSettingsForCycle,
  withBillingCycle,
  type BillingCycleAnchorSettingsInput,
  type NormalizedBillingCycleAnchorSettings
} from './billingCycleAnchors';
import { createClientContractLineCycles, type BillingCycleCreationResult } from './createBillingCycles';
import {
  CLIENT_CADENCE_SCHEDULE_CONTEXT,
  type ClientCadenceScheduleContext,
} from './clientCadenceScheduleContext';
import { loadLineCycleOverrides } from './billingProfileCadence';
import { ensureClientBillingSettingsRow } from './billingSettings';
import { loadBilledClientCadenceRecurringPeriods } from './billedClientCadenceRecurringPeriods';
import type { HistoricalBillingCycleBoundary } from './clientCadenceServicePeriods';
import { dbDateObjectToDateOnly, isDbLocalMidnightDate } from './dbDateOnly';

function isDateObject(val: unknown): val is Date {
  return Object.prototype.toString.call(val) === '[object Date]';
}

function normalizeDbIsoUtcMidnight(value: unknown): ISO8601String {
  if (typeof value === 'string') {
    return ensureUtcMidnightIsoDate(value);
  }
  if (isDateObject(value)) {
    // A `date` column hydrates as local midnight on a non-UTC server: that is the
    // stored calendar day, not a mid-day instant. Any other non-UTC-midnight Date
    // is still rejected below.
    if (isDbLocalMidnightDate(value)) {
      return ensureUtcMidnightIsoDate(`${dbDateObjectToDateOnly(value)}T00:00:00Z`);
    }
    return ensureUtcMidnightIsoDate(value.toISOString());
  }
  return ensureUtcMidnightIsoDate(String(value));
}

export type ClientBillingCycleAnchorConfig = {
  billingCycle: BillingCycleType;
  anchor: NormalizedBillingCycleAnchorSettings;
  cadenceContext: ClientCadenceScheduleContext;
};

export async function getClientBillingCycleAnchor(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<ClientBillingCycleAnchorConfig> {
  const db = tenantDb(knexOrTrx, tenant);
  const client = await db.table('clients').where({ client_id: clientId }).first().select('billing_cycle');
  if (!client) {
    throw new Error('Client not found');
  }

  const settings = await db.table('client_billing_settings')
    .where({ client_id: clientId })
    .first()
    .select(
      'billing_cycle_anchor_day_of_month',
      'billing_cycle_anchor_month_of_year',
      'billing_cycle_anchor_day_of_week',
      'billing_cycle_anchor_reference_date'
    );

  const billingCycle = ((client as any).billing_cycle ?? 'monthly') as BillingCycleType;
  const normalized = normalizeAnchorSettingsForCycle(billingCycle, {
    dayOfMonth: settings?.billing_cycle_anchor_day_of_month ?? null,
    monthOfYear: settings?.billing_cycle_anchor_month_of_year ?? null,
    dayOfWeek: settings?.billing_cycle_anchor_day_of_week ?? null,
    referenceDate: settings?.billing_cycle_anchor_reference_date
      ? normalizeDbIsoUtcMidnight(settings.billing_cycle_anchor_reference_date)
      : null
  });

  return {
    billingCycle,
    anchor: normalized,
    cadenceContext: CLIENT_CADENCE_SCHEDULE_CONTEXT,
  };
}

/** The schedule one client-cadence line bills on: the client's, on its billing profile's cycle. */
export async function getLineBillingCycleAnchor(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  contractLineId: string,
): Promise<ClientBillingCycleAnchorConfig> {
  const schedule = await getClientBillingCycleAnchor(knexOrTrx, tenant, clientId);
  const overrides = await loadLineCycleOverrides(knexOrTrx, tenant, {
    clientIds: [clientId],
    contractLineIds: [contractLineId],
  });
  return withBillingCycle(schedule, overrides.get(contractLineId));
}

/**
 * The client's billed cycle windows, in the shape they were actually billed.
 * After a cycle change older windows keep their old shape and only windows from
 * the cut-over on follow the new cycle, so the scalar `clients.billing_cycle`
 * alone cannot say where a past window began or ended.
 *
 * Primary source: the billed / invoice-linked client-cadence
 * `recurring_service_periods` ledger (Due Work invoicing writes no
 * `client_billing_cycles` rows). Each distinct `invoice_window_start/end` is one
 * cycle; service periods are not used because they can be partial when a
 * contract starts mid-cycle. Active `client_billing_cycles` rows are merged in
 * only where they do not overlap any ledger window: the consumer
 * (`normalizeHistoricalCycles`) keeps the earliest-starting window of an
 * overlapping pair, so ledger precedence is enforced here by dropping
 * overlapping table rows rather than by relying on sort order.
 * Shaped for `generateClientCadenceServicePeriods({ historicalCycles })`.
 *
 * Billing profiles can put a client's lines on different cycles, whose windows
 * overlap. The history is the one of the lines that bill on `billingCycle`, the
 * client's own cycle by default; the table rows only ever describe that one.
 */
export async function loadClientBillingCycleHistory(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  billingCycle?: BillingCycleType
): Promise<HistoricalBillingCycleBoundary[]> {
  const clientBillingCycle = (await getClientBillingCycleAnchor(knexOrTrx, tenant, clientId)).billingCycle;
  const cycle = billingCycle ?? clientBillingCycle;
  const cycleOverrides = await loadLineCycleOverrides(knexOrTrx, tenant, { clientIds: [clientId] });
  const [billedRows, tableRows] = await Promise.all([
    loadBilledClientCadenceRecurringPeriods(knexOrTrx, { tenant, clientId }),
    tenantDb(knexOrTrx, tenant)
      .table('client_billing_cycles')
      .where({ client_id: clientId, is_active: true })
      .whereNotNull('period_start_date')
      .whereNotNull('period_end_date')
      .select('billing_cycle_id', 'period_start_date', 'period_end_date'),
  ]);

  const ledgerRows = billedRows.filter((row) =>
    (cycleOverrides.get(row.contract_line_id) ?? clientBillingCycle) === cycle);
  const ledger = new Map<string, HistoricalBillingCycleBoundary>();
  for (const row of ledgerRows) {
    if (row.invoice_window_start == null || row.invoice_window_end == null) {
      continue;
    }
    const start = normalizeDbIsoUtcMidnight(row.invoice_window_start);
    const end = normalizeDbIsoUtcMidnight(row.invoice_window_end);
    if (start.slice(0, 10) >= end.slice(0, 10)) {
      continue;
    }
    ledger.set(`${start.slice(0, 10)}|${end.slice(0, 10)}`, { start, end });
  }
  const ledgerWindows = [...ledger.values()];

  const overlapsLedger = (start: string, end: string) =>
    ledgerWindows.some(
      (window) => start.slice(0, 10) < window.end.slice(0, 10) && window.start.slice(0, 10) < end.slice(0, 10)
    );

  const tableWindows: HistoricalBillingCycleBoundary[] = (cycle === clientBillingCycle ? tableRows : [])
    .map((row: any) => ({
      start: normalizeDbIsoUtcMidnight(row.period_start_date),
      end: normalizeDbIsoUtcMidnight(row.period_end_date),
      billingCycleId: row.billing_cycle_id as string,
    }))
    .filter((window) => !overlapsLedger(window.start, window.end));

  return [...ledgerWindows, ...tableWindows].sort((left, right) =>
    left.start.slice(0, 10).localeCompare(right.start.slice(0, 10))
  );
}

export type UpdateClientBillingScheduleInput = {
  clientId: string;
  billingCycle: BillingCycleType;
  anchor: BillingCycleAnchorSettingsInput;
  billingHistoryStartDate?: ISO8601String | null;
};

export async function updateClientBillingSchedule(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  input: UpdateClientBillingScheduleInput
): Promise<void> {
  validateAnchorSettingsForCycle(input.billingCycle, input.anchor);
  const normalized = normalizeAnchorSettingsForCycle(input.billingCycle, input.anchor);

  if (isKnexTransaction(knexOrTrx)) {
    await updateInTransaction(knexOrTrx, tenant, input, normalized);
    return;
  }

  await (knexOrTrx as Knex).transaction(async (trx) => {
    await updateInTransaction(trx, tenant, input, normalized);
  });
}

async function updateInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  input: UpdateClientBillingScheduleInput,
  normalized: NormalizedBillingCycleAnchorSettings
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const client = await db.table('clients').where({ client_id: input.clientId }).first().select('client_id', 'billing_cycle');
  if (!client) {
    throw new Error('Client not found');
  }

  if (((client as any).billing_cycle ?? 'monthly') !== input.billingCycle) {
    await db.table('clients')
      .where({ client_id: input.clientId })
      .update({ billing_cycle: input.billingCycle, updated_at: trx.fn.now() });
  }

  await ensureClientBillingSettingsRow(trx, { tenant, clientId: input.clientId });

  await db.table('client_billing_settings')
    .where({ client_id: input.clientId })
    .update({
      billing_cycle_anchor_day_of_month: normalized.dayOfMonth,
      billing_cycle_anchor_month_of_year: normalized.monthOfYear,
      billing_cycle_anchor_day_of_week: normalized.dayOfWeek,
      billing_cycle_anchor_reference_date: normalized.referenceDate,
      updated_at: trx.fn.now()
    });

  if (input.billingHistoryStartDate) {
    await regenerateHistoricalClientBillingCyclesFromBootstrap(trx, {
      tenant,
      clientId: input.clientId,
      billingCycle: input.billingCycle,
      anchor: normalized,
      billingHistoryStartDate: input.billingHistoryStartDate,
    });
    return;
  }

  await retireUninvoicedBillingCycles(trx, tenant, input.clientId);
}

/** Deactivate the windows after the last invoiced one, so they are recreated on the current cycle. */
export async function retireUninvoicedBillingCycles(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  billingProfileId?: string,
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const lastInvoicedQuery = db.table('client_billing_cycles as cbc');
  db.tenantJoin(lastInvoicedQuery, 'invoices as i', 'i.billing_cycle_id', 'cbc.billing_cycle_id');
  if (billingProfileId) lastInvoicedQuery.where('cbc.billing_profile_id', billingProfileId);
  const lastInvoiced = await lastInvoicedQuery
    .andWhere('cbc.client_id', clientId)
    .orderBy('cbc.period_end_date', 'desc')
    .first()
    .select({ period_end_date: 'cbc.period_end_date' });

  const cutoverStart: ISO8601String | null = lastInvoiced?.period_end_date ? normalizeDbIsoUtcMidnight(lastInvoiced.period_end_date) : null;

  const nonInvoicedCycleQuery = db.table('client_billing_cycles')
    .where({ client_id: clientId, is_active: true, ...(billingProfileId ? { billing_profile_id: billingProfileId } : {}) })
    .whereNotExists(
      db.subquery('invoices')
        .select(trx.raw('1'))
        .whereRaw('invoices.billing_cycle_id = client_billing_cycles.billing_cycle_id')
    );

  if (cutoverStart) {
    await nonInvoicedCycleQuery.andWhere('period_start_date', '>=', cutoverStart).update({
      is_active: false,
      updated_at: trx.fn.now()
    });
  } else {
    await nonInvoicedCycleQuery.update({
      is_active: false,
      updated_at: trx.fn.now()
    });
  }
}

function normalizeIsoDateOnly(value: ISO8601String): ISO8601String {
  return `${value.slice(0, 10)}T00:00:00Z` as ISO8601String;
}

function getTodayUtcMidnightIso(): ISO8601String {
  return `${new Date().toISOString().slice(0, 10)}T00:00:00Z` as ISO8601String;
}

function resolveNormalizedBootstrapBoundary(input: {
  billingHistoryStartDate: ISO8601String;
  billingCycle: BillingCycleType;
  anchor: NormalizedBillingCycleAnchorSettings;
}): ISO8601String {
  const requested = ensureUtcMidnightIsoDate(input.billingHistoryStartDate);
  const containingPeriod = getBillingPeriodForDate(requested, input.billingCycle, input.anchor);
  return normalizeIsoDateOnly(containingPeriod.periodStartDate);
}

export type BillingHistoryBootstrapPreview = {
  requestedHistoryStartDate: ISO8601String;
  normalizedHistoryStartBoundary: ISO8601String;
  earliestInvoicedCycleStartBoundary: ISO8601String | null;
  status: 'eligible' | 'blocked_invoiced_history';
  blockedReason: string | null;
  affectedUninvoicedCycleCount: number;
};

export async function previewBillingHistoryBootstrap(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  input: {
    clientId: string;
    billingCycle: BillingCycleType;
    anchor: BillingCycleAnchorSettingsInput;
    billingHistoryStartDate: ISO8601String;
  },
): Promise<BillingHistoryBootstrapPreview> {
  validateAnchorSettingsForCycle(input.billingCycle, input.anchor);
  const normalizedAnchor = normalizeAnchorSettingsForCycle(input.billingCycle, input.anchor);
  const normalizedBoundary = resolveNormalizedBootstrapBoundary({
    billingHistoryStartDate: input.billingHistoryStartDate,
    billingCycle: input.billingCycle,
    anchor: normalizedAnchor,
  });

  const db = tenantDb(knexOrTrx, tenant);
  const earliestInvoicedQuery = db.table('client_billing_cycles as cbc');
  db.tenantJoin(earliestInvoicedQuery, 'invoices as i', 'i.billing_cycle_id', 'cbc.billing_cycle_id');
  const earliestInvoiced = await earliestInvoicedQuery
    .andWhere('cbc.client_id', input.clientId)
    .orderBy('cbc.period_start_date', 'asc')
    .first()
    .select({ period_start_date: 'cbc.period_start_date' });

  const earliestInvoicedBoundary = earliestInvoiced?.period_start_date
    ? normalizeDbIsoUtcMidnight(earliestInvoiced.period_start_date)
    : null;

  const affectedUninvoicedRows = await db.table('client_billing_cycles')
    .where({ client_id: input.clientId })
    .andWhere('period_start_date', '>=', normalizedBoundary)
    .whereNotExists(
      db.subquery('invoices')
        .select(knexOrTrx.raw('1'))
        .whereRaw('invoices.billing_cycle_id = client_billing_cycles.billing_cycle_id')
    )
    .count<{ count: number | string }>('billing_cycle_id as count')
    .first();

  if (earliestInvoicedBoundary && normalizedBoundary < earliestInvoicedBoundary) {
    return {
      requestedHistoryStartDate: ensureUtcMidnightIsoDate(input.billingHistoryStartDate),
      normalizedHistoryStartBoundary: normalizedBoundary,
      earliestInvoicedCycleStartBoundary: earliestInvoicedBoundary,
      status: 'blocked_invoiced_history',
      blockedReason:
        `Cannot move billing history earlier than invoiced history boundary (${earliestInvoicedBoundary.slice(0, 10)}).`,
      affectedUninvoicedCycleCount: Number(affectedUninvoicedRows?.count ?? 0),
    };
  }

  return {
    requestedHistoryStartDate: ensureUtcMidnightIsoDate(input.billingHistoryStartDate),
    normalizedHistoryStartBoundary: normalizedBoundary,
    earliestInvoicedCycleStartBoundary: earliestInvoicedBoundary,
    status: 'eligible',
    blockedReason: null,
    affectedUninvoicedCycleCount: Number(affectedUninvoicedRows?.count ?? 0),
  };
}

async function regenerateHistoricalClientBillingCyclesFromBootstrap(
  trx: Knex.Transaction,
  input: {
    tenant: string;
    clientId: string;
    billingCycle: BillingCycleType;
    anchor: NormalizedBillingCycleAnchorSettings;
    billingHistoryStartDate: ISO8601String;
  },
): Promise<void> {
  const preview = await previewBillingHistoryBootstrap(trx, input.tenant, {
    clientId: input.clientId,
    billingCycle: input.billingCycle,
    anchor: input.anchor,
    billingHistoryStartDate: input.billingHistoryStartDate,
  });

  if (preview.status === 'blocked_invoiced_history') {
    throw new Error(preview.blockedReason ?? 'Billing history bootstrap is blocked by invoiced history.');
  }

  const db = tenantDb(trx, input.tenant);
  const nonInvoicedCyclesFromBoundary = await db.table('client_billing_cycles')
    .where({ client_id: input.clientId })
    .andWhere('period_start_date', '>=', preview.normalizedHistoryStartBoundary)
    .whereNotExists(
      db.subquery('invoices')
        .select(trx.raw('1'))
        .whereRaw('invoices.billing_cycle_id = client_billing_cycles.billing_cycle_id')
    )
    .select('period_end_date');

  const furthestExistingNonInvoicedBoundary = nonInvoicedCyclesFromBoundary
    .map((row) => normalizeDbIsoUtcMidnight(row.period_end_date))
    .sort()
    .slice(-1)[0] ?? null;

  await db.table('client_billing_cycles')
    .where({ client_id: input.clientId })
    .andWhere('period_start_date', '>=', preview.normalizedHistoryStartBoundary)
    .whereNotExists(
      db.subquery('invoices')
        .select(trx.raw('1'))
        .whereRaw('invoices.billing_cycle_id = client_billing_cycles.billing_cycle_id')
    )
    .del();

  const today = getTodayUtcMidnightIso();
  const currentCoverageExclusive = normalizeIsoDateOnly(
    getBillingPeriodForDate(today, input.billingCycle, input.anchor).periodEndDate,
  );
  const rebuildThroughExclusive = [currentCoverageExclusive, furthestExistingNonInvoicedBoundary]
    .filter((value): value is ISO8601String => value != null)
    .sort()
    .slice(-1)[0] ?? currentCoverageExclusive;
  let cursor = preview.normalizedHistoryStartBoundary;

  while (cursor < rebuildThroughExclusive) {
    const nextBoundary = normalizeIsoDateOnly(
      getNextBillingBoundaryAfter(cursor, input.billingCycle, input.anchor),
    );

    const existingInvoicedCycleQuery = db.table('client_billing_cycles as cbc');
    db.tenantJoin(existingInvoicedCycleQuery, 'invoices as i', 'i.billing_cycle_id', 'cbc.billing_cycle_id');
    const existingInvoicedCycle = await existingInvoicedCycleQuery
      .andWhere('cbc.client_id', input.clientId)
      .andWhere('cbc.period_start_date', cursor)
      .first('cbc.billing_cycle_id');

    if (!existingInvoicedCycle) {
      const existingCycle = await db.table('client_billing_cycles')
        .where({
          client_id: input.clientId,
          period_start_date: cursor,
        })
        .first('billing_cycle_id');

      if (!existingCycle) {
        await db.table('client_billing_cycles').insert({
          tenant: input.tenant,
          client_id: input.clientId,
          billing_cycle: input.billingCycle,
          effective_date: cursor,
          period_start_date: cursor,
          period_end_date: nextBoundary,
          is_active: true,
          created_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        });
      }
    }

    cursor = nextBoundary;
  }
}

export type BillingCyclePeriodPreview = {
  periodStartDate: ISO8601String;
  periodEndDate: ISO8601String;
};

export type BillingCyclePeriodPreviewResult = {
  cadenceContext: ClientCadenceScheduleContext;
  periods: BillingCyclePeriodPreview[];
};

export function previewBillingPeriodsForSchedule(
  billingCycle: BillingCycleType,
  anchor: BillingCycleAnchorSettingsInput,
  options: { count?: number; referenceDate?: ISO8601String } = {}
): BillingCyclePeriodPreviewResult {
  validateAnchorSettingsForCycle(billingCycle, anchor);
  const normalized = normalizeAnchorSettingsForCycle(billingCycle, anchor);

  const count = Math.max(1, Math.min(options.count ?? 3, 12));
  const referenceDate = ensureUtcMidnightIsoDate(
    options.referenceDate ?? (new Date().toISOString().split('T')[0] + 'T00:00:00Z')
  );

  const firstPeriod = getBillingPeriodForDate(referenceDate, billingCycle, normalized);
  const periods: BillingCyclePeriodPreview[] = [{ periodStartDate: firstPeriod.periodStartDate, periodEndDate: firstPeriod.periodEndDate }];

  for (let i = 1; i < count; i++) {
    const previous = periods[periods.length - 1];
    const nextEnd = getNextBillingBoundaryAfter(previous.periodStartDate, billingCycle, normalized);
    const nextNext = getNextBillingBoundaryAfter(nextEnd, billingCycle, normalized);
    periods.push({ periodStartDate: nextEnd, periodEndDate: nextNext });
  }

  return {
    cadenceContext: CLIENT_CADENCE_SCHEDULE_CONTEXT,
    periods,
  };
}

export async function createNextBillingCycle(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  effectiveDate?: string
): Promise<BillingCycleCreationResult> {
  const client = await tenantDb(knexOrTrx, tenant).table<IClient>('clients').where({ client_id: clientId }).first();
  if (!client) {
    throw new Error('Client not found');
  }
  if (!effectiveDate) {
    return createClientContractLineCycles(knexOrTrx as any, client as IClient, { manual: true });
  }

  const schedule = await getClientBillingCycleAnchor(knexOrTrx, tenant, clientId);
  const normalizedEffectiveBoundary = resolveNormalizedBootstrapBoundary({
    billingHistoryStartDate: ensureUtcMidnightIsoDate(effectiveDate),
    billingCycle: schedule.billingCycle,
    anchor: schedule.anchor,
  });

  return createClientContractLineCycles(knexOrTrx as any, client as IClient, {
    manual: true,
    effectiveDate: normalizedEffectiveBoundary,
  });
}

function isKnexTransaction(knexOrTrx: Knex | Knex.Transaction): knexOrTrx is Knex.Transaction {
  return typeof (knexOrTrx as any).commit === 'function' && typeof (knexOrTrx as any).rollback === 'function';
}
