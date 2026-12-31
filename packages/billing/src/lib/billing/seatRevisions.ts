import { Knex } from 'knex';
import { toPlainDate } from '@alga-psa/core';
import { lockTenantBilling } from './billingMutationLock';
import { resolveContractCadenceAnchorStart } from './contractLineWindow';
import { inspectInvoiceEditable } from '../../services/invoiceAdjustmentEditability';
import { tenantDb } from '@alga-psa/db';
import { onlyPublishedPriceBookRows } from '../catalog/priceBooks';
import { getClientBillingCycleAnchor } from '@alga-psa/shared/billingClients/billingSchedule';
import { getBillingPeriodForDate, getNextBillingBoundaryAfter, normalizeAnchorSettingsForCycle } from '@alga-psa/shared/billingClients/billingCycleAnchors';
import { resolveRecurringLineSchedule } from '@alga-psa/shared/billingClients/recurringLineSchedule';
import { canonicalCadenceName } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import type { IContractLineUnitPricingRevision } from '@alga-psa/types';
import type {
  RecurringPricePolicy,
  RecurringUnitKind,
  RecurringUnitRevisionRow,
} from '@alga-psa/shared/billingClients/recurringUnitPricing';
import {
  normalizeRecurringBoundary,
  resolveRecurringUnitBaseline,
  selectEffectiveRecurringUnitPricing,
  toRecurringUnitRevisionCandidate,
  type EffectiveRecurringUnitPricing,
} from '@alga-psa/shared/billingClients/recurringUnitPricing';
import {
  resolveMemberRate,
  selectEffectiveServicePrice,
  type ServicePriceRateRow,
} from '@alga-psa/shared/billingClients/resolveFixedLineRate';
import { loadFixedLineRateInputs } from './pricing/loadFixedLineRateInputs';
import {
  computeRecurringUnitMidPeriodAdjustment,
  computeRecurringUnitMultiSegmentAdjustments,
  daysBetweenOnly,
  formatRecurringUnitMidPeriodReason,
  isValidDateOnly,
  type RecurringUnitDatedSegmentCalculation,
  type RecurringUnitMidPeriodSegmentSpec,
} from '@alga-psa/shared/billingClients/recurringUnitMidPeriodAdjustment';

/**
 * Transactional core of prospective recurring-seat (unit pricing) revisions.
 *
 * A quantity/unit-rate change on an explicitly unit-priced Fixed service is
 * stored as a revision effective at a service-period boundary
 * (contract_line_unit_pricing_revisions). Periods whose covered start is
 * at/after the boundary bill the revision; earlier periods keep their values
 * and are never rewritten. Shared by the explicit scheduling action and the
 * normal service-edit path, so every operator-reachable seat edit is
 * prospective — none writes the live configuration quantity directly once the
 * line has materialized service periods.
 */

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  tenant: string,
  table: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

/**
 * Which service periods refuse quantity and price changes: `billed`, or
 * `locked` that still carries an invoice link. Deleting a draft invoice
 * releases its periods to `locked` with the link cleared; nothing is invoiced
 * there, so those stay open for changes.
 */
function isSeatPeriodProtected(period: { lifecycle_state?: unknown; invoice_id?: unknown }): boolean {
  return period.lifecycle_state === 'billed'
    || (period.lifecycle_state === 'locked' && period.invoice_id != null);
}

/** SQL form of `isSeatPeriodProtected`; `prefix` is the table alias with its dot. */
function whereSeatPeriodProtected<T extends Knex.QueryBuilder>(query: T, prefix = ''): T {
  return query
    .whereIn(`${prefix}lifecycle_state`, ['billed', 'locked'])
    .where((qb) => {
      qb.where(`${prefix}lifecycle_state`, 'billed').orWhereNotNull(`${prefix}invoice_id`);
    }) as T;
}

/** Current (not superseded/archived) periods that `isSeatPeriodProtected` leaves open. */
function whereSeatPeriodOpenForChange<T extends Knex.QueryBuilder>(query: T): T {
  return query
    .whereNotIn('lifecycle_state', ['billed', 'superseded', 'archived'])
    .where((qb) => {
      qb.whereNot('lifecycle_state', 'locked').orWhereNull('invoice_id');
    }) as T;
}

const ASSIGNMENT_REVISIONS_TABLE = 'contract_assignment_unit_pricing_revisions';
const ADJUSTMENT_SEGMENTS_TABLE = 'contract_recurring_unit_adjustment_segments';

async function hasTableSafe(
  conn: Knex | Knex.Transaction,
  tableName: string,
): Promise<boolean> {
  if (!conn || typeof (conn as Knex).schema?.hasTable !== 'function') return false;
  try {
    return await (conn as Knex).schema.hasTable(tableName);
  } catch {
    return false;
  }
}

function toSortTimestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function compareMergedRevisionsDesc(
  a: {
    effective_period_start: unknown;
    client_contract_id?: string | null;
    version?: number | string | null;
    created_at?: unknown;
  },
  b: {
    effective_period_start: unknown;
    client_contract_id?: string | null;
    version?: number | string | null;
    created_at?: unknown;
  },
): number {
  const startA = toBoundaryDay(a.effective_period_start);
  const startB = toBoundaryDay(b.effective_period_start);
  if (startA !== startB) return startA > startB ? -1 : 1;
  const scopeA = a.client_contract_id ? 0 : 1;
  const scopeB = b.client_contract_id ? 0 : 1;
  if (scopeA !== scopeB) return scopeA - scopeB;
  const verA = Number(a.version ?? 1);
  const verB = Number(b.version ?? 1);
  if (verA !== verB) return verB - verA;
  return toSortTimestampMs(b.created_at) - toSortTimestampMs(a.created_at);
}

function toBoundaryDay(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  const text = String(value ?? '');
  return text.length >= 10 ? text.slice(0, 10) : text;
}

/** Shared by the editor's default date and the prospective save validator. */
async function resolveClientSeatBoundaryOnOrAfter(
  trx: Knex.Transaction,
  tenant: string,
  assignment: { client_id: string; start_date: unknown },
  contractLineId: string,
  target: string,
): Promise<string> {
  const clientSchedule = await getClientBillingCycleAnchor(trx, tenant, assignment.client_id);
  const schedule = await resolveRecurringLineSchedule(trx, tenant, {
    clientId: assignment.client_id,
    clientCycle: clientSchedule.billingCycle,
    contractLineId,
  });
  const { billingCycle } = schedule;
  const anchor = normalizeAnchorSettingsForCycle(billingCycle, clientSchedule.anchor);
  const cycleQuery = () => tenantScopedTable(trx, tenant, 'client_billing_cycles')
    .where({ client_id: assignment.client_id, is_active: true })
    .where('period_start_date', '<=', `${target}T00:00:00Z`)
    .whereNotNull('period_start_date').orderBy('period_start_date', 'desc');
  let cycle = await cycleQuery().where({ billing_profile_id: schedule.billingProfileId }).first();
  if (!cycle && schedule.isDefaultProfile) {
    cycle = await cycleQuery().where({ billing_profile_id: null }).first();
  }
  if (cycle) {
    if (toBoundaryDay(cycle.period_start_date) === target) return target;
    // A containing window can be partial. Its recorded exclusive end is the
    // next boundary, even when adding a full cycle to its start would differ.
    if (cycle.period_end_date && toBoundaryDay(cycle.period_end_date) >= target) {
      return toBoundaryDay(cycle.period_end_date);
    }
  }
  const rolling = (billingCycle === 'weekly' && !anchor.dayOfWeek)
    || (billingCycle === 'bi-weekly' && !anchor.referenceDate);
  if (rolling) {
    // Cycle creation continues expired windows from their exclusive end.
    // With no recorded window, retain the dormant assignment's rolling anchor.
    let boundary = toPlainDate(toBoundaryDay(cycle?.period_end_date ?? cycle?.period_start_date ?? assignment.start_date));
    while (boundary.toString() < target) {
      boundary = toPlainDate(getNextBillingBoundaryAfter(`${boundary}T00:00:00Z`, billingCycle, anchor).slice(0, 10));
    }
    return boundary.toString();
  }
  const period = getBillingPeriodForDate(`${target}T00:00:00Z`, billingCycle, anchor);
  return toBoundaryDay(period.periodStartDate) === target ? target : toBoundaryDay(period.periodEndDate);
}

/**
 * The earliest not-yet-billed service-period boundary for a contract line —
 * where a "change the seats now" edit takes effect: invoiced periods stay
 * immutable, the first open period after the last invoiced one (in-flight or
 * future) picks up the new values. An open period before an invoiced one is
 * skipped, because `rejectBilledSeatBoundary` refuses it. Without materialized
 * periods, derive a boundary from the effective schedule; unassigned authoring
 * configuration returns null.
 */
export async function resolveNextUnbilledSeatBoundary(params: {
  trx: Knex.Transaction;
  tenant: string;
  contractLineId: string;
  clientContractId?: string | null;
}): Promise<string | null> {
  const { trx, tenant, contractLineId, clientContractId } = params;
  const periods: Array<{
    service_period_start: unknown;
    service_period_end: unknown;
    lifecycle_state: string;
    invoice_id: string | null;
  }> = !clientContractId
    ? await tenantScopedTable(trx, tenant, 'recurring_service_periods')
        .where({ tenant, obligation_id: contractLineId })
        .whereNotIn('lifecycle_state', ['superseded', 'archived'])
        .orderBy('service_period_start', 'asc')
        .select('service_period_start', 'service_period_end', 'lifecycle_state', 'invoice_id')
    : [];
  const protectedEnd = periods
    .filter(isSeatPeriodProtected)
    .map((period) => toBoundaryDay(period.service_period_end))
    .reduce((latest, end) => (end > latest ? end : latest), '');
  const nextUnbilled = periods.find((period) =>
    !isSeatPeriodProtected(period) && toBoundaryDay(period.service_period_start) >= protectedEnd);
  if (!nextUnbilled) {
    const latest = !clientContractId
      ? await tenantScopedTable(trx, tenant, 'recurring_service_periods')
          .where({ obligation_id: contractLineId }).orderBy('service_period_end', 'desc').first()
      : undefined;
    if (latest) return toBoundaryDay(latest.service_period_end);
    const line = await tenantScopedTable(trx, tenant, 'contract_lines').where('contract_line_id', contractLineId).first();
    const assignment = line?.contract_id
      ? clientContractId
        ? await tenantScopedTable(trx, tenant, 'client_contracts')
            .where({ contract_id: line.contract_id, client_contract_id: clientContractId, is_active: true })
            .first()
        : await tenantScopedTable(trx, tenant, 'client_contracts')
            .where({ contract_id: line.contract_id, is_active: true }).orderBy('start_date').first()
      : undefined;
    if (!assignment) return null; // Unassigned authoring configuration has no priced history.
    let boundary = toPlainDate(toBoundaryDay(assignment.start_date));
    const today = new Date().toISOString().slice(0, 10);
    if (line.cadence_owner !== 'contract') {
      // Dormant lines may have no service periods, including after a client
      // cycle change. Their stored frequency can also be a legacy mismatch:
      // the client's schedule, not that label, determines the next boundary.
      const target = boundary.toString() > today ? boundary.toString() : today;
      return resolveClientSeatBoundaryOnOrAfter(trx, tenant, assignment, contractLineId, target);
    }
    const frequency = canonicalCadenceName(line.billing_frequency) ?? '';
    const months = ({ monthly: 1, quarterly: 3, 'semi-annually': 6, annually: 12, yearly: 12 } as Record<string, number>)[frequency];
    if (!months) throw new Error('Materialize a service period before editing quantities for this cadence.');
    while (boundary.toString() < today) boundary = boundary.add({ months });
    return boundary.toString();
  }
  return toBoundaryDay(nextUnbilled.service_period_start);
}

/**
 * The date saved unit pricing should be read at for display. Normally `asOf`.
 * A line that has never billed can have its first service period start after
 * `asOf` (a later client billing cycle or line start date); the save writes its
 * revision there, and no earlier rate will ever bill, so read at that boundary.
 * A line with billed history keeps `asOf`: a scheduled rate is not yet current.
 */
export async function resolveUnitPricingViewDate(params: {
  trx: Knex.Transaction;
  tenant: string;
  contractLineId: string;
  asOf: string;
}): Promise<string> {
  const { trx, tenant, contractLineId, asOf } = params;
  const laterRevision = await tenantScopedTable(trx, tenant, 'contract_line_unit_pricing_revisions')
    .where({ contract_line_id: contractLineId })
    .where('effective_period_start', '>', asOf)
    .first('revision_id');
  if (!laterRevision) return asOf;

  const billedPeriod = await whereSeatPeriodProtected(
    tenantScopedTable(trx, tenant, 'recurring_service_periods')
      .where({ obligation_id: contractLineId }),
    '',
  ).first('record_id');
  if (billedPeriod) return asOf;

  const firstBoundary = await resolveNextUnbilledSeatBoundary({ trx, tenant, contractLineId });
  return firstBoundary && firstBoundary > asOf ? firstBoundary : asOf;
}

/**
 * The next unit rate saved on a line that is not yet in effect at `viewDate`:
 * the first later line-wide revision whose resolved rate differs from the rate
 * in force at `viewDate`, priced by the invoice engine's member resolver.
 * Catalog price movements under an unchanged catalog policy are not reported.
 * A current rate that cannot be priced differs from any known later rate.
 * Returns null when there is no such change, or when the later rate to be
 * reported cannot be priced. Display only.
 */
export async function resolveUpcomingUnitRate(params: {
  trx: Knex.Transaction;
  tenant: string;
  contractLineId: string;
  serviceId: string;
  configId: string;
  kind: RecurringUnitKind;
  viewDate: string;
}): Promise<{ rateCents: number; effectiveDate: string } | null> {
  const { trx, tenant, contractLineId, serviceId, configId, kind, viewDate } = params;
  const laterRevisions: Array<{ effective_period_start: unknown }> = await tenantScopedTable(
    trx, tenant, 'contract_line_unit_pricing_revisions',
  )
    .where({ contract_line_id: contractLineId, service_id: serviceId, config_id: configId })
    .where('effective_period_start', '>', viewDate)
    .orderBy('effective_period_start', 'asc')
    .select('effective_period_start');
  if (laterRevisions.length === 0) return null;

  const bundle = (await loadFixedLineRateInputs(trx, tenant, [contractLineId])).get(contractLineId);
  const member = bundle?.planServices.find(
    (candidate) => candidate.service_id === serviceId && candidate.config_id === configId,
  );
  if (!bundle || !member) return null;

  const rateAt = (date: string) => {
    const input = {
      period: { start: date, end: date },
      currency: bundle.currency,
      revisions: bundle.revisions,
      catalogPrices: bundle.catalogPrices,
      tenantDefaultCurrency: bundle.tenantDefaultCurrency,
    };
    const resolved = resolveMemberRate(input, member);
    // No source at all means no override, so the member follows the catalog.
    const isCatalog = resolved.pricePolicy === 'catalog'
      || resolved.source === null
      || resolved.source === 'catalog'
      || resolved.source === 'catalog_legacy';
    // The engine bills a catalog-policy product revision from the currency
    // price only, never the legacy `default_rate`.
    const rateCents = kind === 'product' && resolved.pricePolicy === 'catalog'
      ? resolveMemberRate(input, { ...member, default_rate: null }).rateCents
      : resolved.rateCents;
    return { rateCents, isCatalog };
  };

  const current = rateAt(viewDate);
  for (const revision of laterRevisions) {
    const effectiveDate = toBoundaryDay(revision.effective_period_start);
    const later = rateAt(effectiveDate);
    if (current.isCatalog && later.isCatalog) continue;
    if (later.rateCents === null) return null;
    if (later.rateCents !== current.rateCents) {
      return { rateCents: later.rateCents, effectiveDate };
    }
  }
  return null;
}

async function hasMultipleActiveAssignments(
  trx: Knex.Transaction,
  tenant: string,
  contractId: string | null | undefined,
): Promise<boolean> {
  if (!contractId) return false;
  const rows = await tenantDb(trx, tenant)
    .table('client_contracts')
    .where({ contract_id: contractId, is_active: true })
    .limit(2)
    .select('client_contract_id');
  return rows.length > 1;
}

/**
 * Reject an effective boundary that falls inside an already-billed or
 * finalizing period: the change would rewrite an invoiced period. A boundary
 * exactly on a billed period's end is the legal next period.
 */
export async function rejectBilledSeatBoundary(params: {
  trx: Knex.Transaction;
  tenant: string;
  contractLineId: string;
  effectivePeriodStart: string;
  clientContractId?: string | null;
}): Promise<string | null> {
  const { trx, tenant, contractLineId, effectivePeriodStart, clientContractId } = params;
  const db = tenantDb(trx, tenant);

  let conflicting: unknown;
  if (clientContractId) {
    const assignment = await db.table('client_contracts')
      .where({ client_contract_id: clientContractId })
      .first<{ client_id: string; contract_id: string } | undefined>('client_id', 'contract_id');
    const sharedTemplate = await hasMultipleActiveAssignments(trx, tenant, assignment?.contract_id);
    const periodQuery = db.table('recurring_service_periods as rsp');
    db.tenantJoin(periodQuery, 'invoices as inv', 'inv.invoice_id', 'rsp.invoice_id', { type: 'left' });
    conflicting = await whereSeatPeriodProtected(periodQuery, 'rsp.')
      .where('rsp.obligation_id', contractLineId)
      .where('rsp.service_period_end', '>', effectivePeriodStart)
      .where((qb) => {
        if (sharedTemplate) {
          if (assignment?.client_id) {
            qb.where('inv.client_id', assignment.client_id);
          } else {
            qb.whereRaw('1 = 0');
          }
        } else {
          qb.whereNull('rsp.invoice_id');
          if (assignment?.client_id) {
            qb.orWhere('inv.client_id', assignment.client_id);
          }
        }
      })
      .first('rsp.record_id');
  } else {
    conflicting = await whereSeatPeriodProtected(
      tenantScopedTable(trx, tenant, 'recurring_service_periods'),
    )
      .where({ tenant, obligation_id: contractLineId })
      .where('service_period_end', '>', effectivePeriodStart)
      .first('record_id');
  }

  const history = db.table('invoice_charge_details as detail');
  db.tenantJoin(history, 'contract_line_service_configuration as config', 'detail.config_id', 'config.config_id');
  if (clientContractId) {
    db.tenantJoin(history, 'invoice_charges as charge', 'charge.item_id', 'detail.item_id');
    db.tenantJoin(history, 'invoices as inv', 'inv.invoice_id', 'charge.invoice_id');
    history
      .where('charge.client_contract_id', clientContractId)
      .whereNotIn('inv.status', ['void', 'voided', 'cancelled', 'canceled']);
  }
  const billedDetail = await history.where('config.contract_line_id', contractLineId)
    .where('detail.service_period_end', '>=', effectivePeriodStart).first('detail.item_detail_id');
  if (conflicting || billedDetail) {
    return 'That effective date falls inside an already-billed or finalizing service period. Choose the next unbilled service-period boundary instead.';
  }
  return null;
}

/**
 * Refuse to delete a configuration that is referenced by issued invoices or
 * carries scheduled recurring-unit revisions: deleting it would erase billing
 * provenance (invoice_charge_details.config_id) and orphan effective history.
 * The operator stops the item by scheduling a zero quantity instead, which
 * keeps the item and its history. Returns an actionable message, or null when
 * deletion is safe.
 */
export async function configurationDeletionGuard(params: {
  trx: Knex.Transaction;
  tenant: string;
  configId: string;
}): Promise<string | null> {
  const { trx, tenant, configId } = params;
  const revision = await tenantScopedTable(trx, tenant, 'contract_line_unit_pricing_revisions')
    .where({ tenant, config_id: configId })
    .first('revision_id');
  const assignmentRevision =
    !revision && (await hasTableSafe(trx, ASSIGNMENT_REVISIONS_TABLE))
      ? await tenantScopedTable(trx, tenant, ASSIGNMENT_REVISIONS_TABLE)
          .where({ tenant, config_id: configId })
          .first('revision_id')
      : undefined;
  if (revision || assignmentRevision) {
    return 'This item has scheduled recurring quantity/price revisions. Stop it by scheduling a zero quantity — that keeps the item and its history — instead of removing it.';
  }
  const billed = await tenantDb(trx, tenant)
    .table('invoice_charge_details')
    .where({ config_id: configId })
    .first('item_detail_id');
  if (billed) {
    return 'This item appears on an issued invoice. Removing it would erase billing history; stop it by scheduling a zero quantity instead.';
  }
  return null;
}

/**
 * The seat quantity/unit rate in force for periods starting at the given
 * boundary: the latest revision at/before it, else the live configuration
 * values (base_rate, then custom_rate).
 */
export async function resolveEffectiveSeatPricing(params: {
  trx: Knex.Transaction;
  tenant: string;
  contractLineId: string;
  serviceId: string;
  configId: string;
  boundary: string;
  clientContractId?: string | null;
}): Promise<{ quantity: number; unitRateCents: number }> {
  const { trx, tenant, contractLineId, serviceId, configId, boundary, clientContractId } = params;
  const templateRevision = await tenantScopedTable(trx, tenant, 'contract_line_unit_pricing_revisions')
    .where({
      tenant,
      contract_line_id: contractLineId,
      service_id: serviceId,
      config_id: configId,
    })
    .where('effective_period_start', '<=', boundary)
    .orderBy('effective_period_start', 'desc')
    .orderBy('version', 'desc')
    .orderBy('created_at', 'desc')
    .first<{
      quantity: number;
      unit_rate_cents: number | string;
      effective_period_start: unknown;
      version: number | string | null;
      created_at: unknown;
    } | undefined>(
      'quantity',
      'unit_rate_cents',
      'effective_period_start',
      'version',
      'created_at',
    );
  const assignmentRevision =
    clientContractId && (await hasTableSafe(trx, ASSIGNMENT_REVISIONS_TABLE))
      ? await tenantScopedTable(trx, tenant, ASSIGNMENT_REVISIONS_TABLE)
          .where({
            tenant,
            client_contract_id: clientContractId,
            contract_line_id: contractLineId,
            service_id: serviceId,
            config_id: configId,
          })
          .where('effective_period_start', '<=', boundary)
          .orderBy('effective_period_start', 'desc')
          .orderBy('version', 'desc')
          .orderBy('created_at', 'desc')
          .first<{
            client_contract_id: string;
            quantity: number;
            unit_rate_cents: number | string;
            effective_period_start: unknown;
            version: number | string | null;
            created_at: unknown;
          } | undefined>(
            'client_contract_id',
            'quantity',
            'unit_rate_cents',
            'effective_period_start',
            'version',
            'created_at',
          )
      : undefined;

  const candidates = [
    ...(templateRevision ? [{ ...templateRevision, client_contract_id: null as string | null }] : []),
    ...(assignmentRevision ? [assignmentRevision] : []),
  ].sort(compareMergedRevisionsDesc);
  const revision = candidates[0];
  if (revision) {
    return {
      quantity: Number(revision.quantity),
      unitRateCents: Number(revision.unit_rate_cents),
    };
  }
  const config = await tenantScopedTable(trx, tenant, 'contract_line_service_configuration')
    .where({ tenant, contract_line_id: contractLineId, service_id: serviceId, config_id: configId })
    .first<{ quantity: number | null; custom_rate: number | string | null } | undefined>(
      'quantity',
      'custom_rate',
    );
  const fixedConfig = await tenantScopedTable(trx, tenant, 'contract_line_service_fixed_config')
    .where({ tenant, config_id: configId })
    .first<{ base_rate: number | string | null } | undefined>('base_rate');
  const catalog = await tenantScopedTable(trx, tenant, 'service_catalog').where('service_id', serviceId).first('default_rate');
  return {
    quantity: Number(config?.quantity ?? 0),
    unitRateCents: Number(fixedConfig?.base_rate ?? config?.custom_rate ?? catalog?.default_rate ?? 0),
  };
}

/** A future boundary must continue a persisted cadence, never an arbitrary date. */
export async function validateProspectivePricingBoundary(
  trx: Knex.Transaction,
  tenant: string,
  lineId: string,
  boundary: string,
  clientContractId?: string | null,
): Promise<string | null> {
  let day;
  try { day = toPlainDate(boundary); } catch { return 'Choose a valid calendar date at a service-period boundary.'; }
  const db = tenantDb(trx, tenant);
  const line = await db.table('contract_lines').where('contract_line_id', lineId).first();
  if (!line) return 'Contract line not found.';
  const assignments = line.contract_id
    ? clientContractId
      ? await db.table('client_contracts').where({ contract_id: line.contract_id, client_contract_id: clientContractId, is_active: true }).select('*')
      : await db.table('client_contracts').where({ contract_id: line.contract_id, is_active: true }).select('*')
    : [];
  if (clientContractId && assignments.length === 0) {
    return 'The specified client contract assignment is not active for this contract line.';
  }
  if (assignments.length && !assignments.some(a => toBoundaryDay(a.start_date) <= boundary && (!a.end_date || toBoundaryDay(a.end_date) >= boundary))) {
    return 'The contract assignment is not effective at this boundary.';
  }

  // When scoped to a specific client contract assignment with client-owned
  // cadence (or on a shared template with multiple active assignments), resolve
  // the canonical boundary from that specific assignment's schedule rather than
  // letting another client's materialized `recurring_service_periods` rows on
  // `obligation_id = lineId` override or reject it.
  const sharedTemplate = clientContractId
    ? await hasMultipleActiveAssignments(trx, tenant, line.contract_id)
    : false;
  const useAssignmentScheduleDirectly = Boolean(
    clientContractId && (line.cadence_owner !== 'contract' || sharedTemplate),
  );

  let last: { service_period_start?: unknown } | undefined;
  if (!useAssignmentScheduleDirectly) {
    const periods = await db.table('recurring_service_periods').where('obligation_id', lineId)
      .whereNotIn('lifecycle_state', ['superseded', 'archived']).orderBy('service_period_start').select('*');
    const known = periods.some(p => toBoundaryDay(p.service_period_start) === boundary || toBoundaryDay(p.service_period_end) === boundary);
    if (known) return rejectBilledSeatBoundary({ trx, tenant, contractLineId: lineId, effectivePeriodStart: boundary, clientContractId });
    last = periods.at(-1);
    if (periods.some(p => toBoundaryDay(p.service_period_start) < boundary && boundary < toBoundaryDay(p.service_period_end))) {
      return 'Choose a service-period boundary; mid-period pricing changes are not supported.';
    }
  }
  if (line.cadence_owner !== 'contract' && assignments.length) {
    const assignment = assignments.find(a => toBoundaryDay(a.start_date) <= boundary && (!a.end_date || toBoundaryDay(a.end_date) >= boundary))!;
    if (await resolveClientSeatBoundaryOnOrAfter(trx, tenant, assignment, lineId, boundary) !== boundary) {
      return 'Choose a canonical service-period boundary for this contract cadence.';
    }
    return rejectBilledSeatBoundary({ trx, tenant, contractLineId: lineId, effectivePeriodStart: boundary, clientContractId });
  }
  // Contract cadence anchors on the line's own start, which the editor may pin
  // to the assignment start or to the line start (cadence_anchor).
  const contractAnchor = line.cadence_owner === 'contract' && assignments[0]
    ? resolveContractCadenceAnchorStart({
        assignmentStart: assignments[0].start_date,
        lineStart: line.start_date,
        cadenceAnchor: line.cadence_anchor,
      })
    : null;
  const anchor = last?.service_period_start ?? contractAnchor ?? assignments[0]?.start_date;
  if (!anchor) return assignments.length ? 'Materialize a service period to establish the pricing boundary.' : null;
  const frequency = canonicalCadenceName(line.billing_frequency) ?? '';
  const months = ({ monthly: 1, quarterly: 3, 'semi-annually': 6, annually: 12, yearly: 12 } as Record<string, number>)[frequency];
  if (!months) return 'Materialize the future service period before changing this billing cadence.';
  const anchorDay = toPlainDate(toBoundaryDay(anchor));
  const distance = (day.year - anchorDay.year) * 12 + day.month - anchorDay.month;
  if (distance % months !== 0 || anchorDay.add({ months: distance }).toString() !== boundary) {
    return 'Choose a canonical service-period boundary for this contract cadence.';
  }
  return rejectBilledSeatBoundary({ trx, tenant, contractLineId: lineId, effectivePeriodStart: boundary, clientContractId });
}

/**
 * Resolve the containing canonical service period for a specific client
 * contract assignment when `recurring_service_periods` rows have not been
 * materialized for a shared template line.
 */
async function resolveClientAssignmentServicePeriodForDate(params: {
  trx: Knex.Transaction;
  tenant: string;
  contractLineId: string;
  clientContractId: string;
  midDate: string;
}): Promise<{ start: string; end: string } | null> {
  const { trx, tenant, contractLineId, clientContractId, midDate } = params;
  const db = tenantDb(trx, tenant);
  const line = await db.table('contract_lines').where('contract_line_id', contractLineId).first();
  if (!line?.contract_id) return null;
  const assignment = await db
    .table('client_contracts')
    .where({ contract_id: line.contract_id, client_contract_id: clientContractId, is_active: true })
    .first<{ client_id: string; start_date: unknown; end_date: unknown } | undefined>(
      'client_id',
      'start_date',
      'end_date',
    );
  if (!assignment) return null;
  const startDay = toBoundaryDay(assignment.start_date);
  const endDay = assignment.end_date ? toBoundaryDay(assignment.end_date) : null;
  if (midDate < startDay || (endDay && midDate > endDay)) return null;

  let period: { start: string; end: string } | null = null;
  if (line.cadence_owner !== 'contract') {
    const clientSchedule = await getClientBillingCycleAnchor(trx, tenant, assignment.client_id);
    const schedule = await resolveRecurringLineSchedule(trx, tenant, {
      clientId: assignment.client_id,
      clientCycle: clientSchedule.billingCycle,
      contractLineId,
    });
    const { billingCycle } = schedule;
    const anchor = normalizeAnchorSettingsForCycle(billingCycle, clientSchedule.anchor);
    const cycleQuery = () => db
      .table('client_billing_cycles')
      .where({ client_id: assignment.client_id, is_active: true })
      .where('period_start_date', '<=', `${midDate}T00:00:00Z`)
      .where('period_end_date', '>', `${midDate}T00:00:00Z`)
      .orderBy('period_start_date', 'desc');
    let cycle = await cycleQuery().where({ billing_profile_id: schedule.billingProfileId }).first();
    if (!cycle && schedule.isDefaultProfile) {
      cycle = await cycleQuery().whereNull('billing_profile_id').first();
    }
    if (cycle && cycle.period_start_date && cycle.period_end_date) {
      period = {
        start: toBoundaryDay(cycle.period_start_date),
        end: toBoundaryDay(cycle.period_end_date),
      };
    } else {
      const computed = getBillingPeriodForDate(`${midDate}T00:00:00Z`, billingCycle, anchor);
      period = {
        start: toBoundaryDay(computed.periodStartDate),
        end: toBoundaryDay(computed.periodEndDate),
      };
    }
  } else {
    const frequency = canonicalCadenceName(line.billing_frequency) ?? '';
    const months = ({ monthly: 1, quarterly: 3, 'semi-annually': 6, annually: 12, yearly: 12 } as Record<string, number>)[frequency];
    if (!months) return null;
    let cursor = toPlainDate(startDay);
    while (cursor.add({ months }).toString() <= midDate) {
      cursor = cursor.add({ months });
    }
    const next = cursor.add({ months });
    if (cursor.toString() <= midDate && midDate < next.toString()) {
      period = { start: cursor.toString(), end: next.toString() };
    }
  }

  if (!period || period.start > midDate || midDate >= period.end) return null;

  // Reject if a finalized, paid, exported, or exporting invoice already billed
  // this period for this assignment.
  const billedInvoicesQuery = db.table('invoice_charge_details as detail');
  db.tenantJoin(billedInvoicesQuery, 'contract_line_service_configuration as config', 'detail.config_id', 'config.config_id');
  db.tenantJoin(billedInvoicesQuery, 'invoice_charges as charge', 'charge.item_id', 'detail.item_id');
  db.tenantJoin(billedInvoicesQuery, 'invoices as inv', 'inv.invoice_id', 'charge.invoice_id');
  const billedInvoices = (await billedInvoicesQuery
    .where('config.contract_line_id', contractLineId)
    .where('charge.client_contract_id', clientContractId)
    .whereNotIn('inv.status', ['void', 'voided', 'cancelled', 'canceled'])
    .where('detail.service_period_start', '<', period.end)
    .where('detail.service_period_end', '>=', period.start)
    .distinct('inv.invoice_id', 'inv.status', 'inv.finalized_at')
    .select('inv.invoice_id', 'inv.status', 'inv.finalized_at')) as Array<{
    invoice_id: string;
    status: string | null;
    finalized_at: string | Date | null;
  }>;
  for (const inv of billedInvoices) {
    if (inv.finalized_at || (inv.status && inv.status !== 'draft')) {
      return null;
    }
    const { capability } = await inspectInvoiceEditable(trx, tenant, inv.invoice_id);
    if (!capability.editable) {
      return null;
    }
  }

  return period;
}

/**
 * The single canonical, not-yet-billed service period that strictly contains
 * `midDate` (`start <= midDate < end`), or null when no such period exists. A
 * mid-period quantity change is only allowed inside an eligible unbilled
 * period; invoiced and superseded periods are never eligible.
 */
export async function resolveMidPeriodServicePeriod(params: {
  trx: Knex.Transaction;
  tenant: string;
  contractLineId: string;
  midDate: string;
  clientContractId?: string | null;
}): Promise<{ start: string; end: string } | null> {
  const db = tenantDb(params.trx, params.tenant);

  // When scoped to a specific client assignment whose cadence is client-owned
  // or shared across multiple active client_contracts on one template, derive
  // the containing service period from that specific assignment's schedule so
  // another client's materialized `recurring_service_periods` rows never
  // override or corrupt this assignment's period boundaries.
  if (params.clientContractId) {
    const line = await db.table('contract_lines')
      .where('contract_line_id', params.contractLineId)
      .first<{ contract_id: string | null; cadence_owner: string | null } | undefined>(
        'contract_id',
        'cadence_owner',
      );
    const sharedTemplate = await hasMultipleActiveAssignments(
      params.trx,
      params.tenant,
      line?.contract_id,
    );
    if (line?.cadence_owner !== 'contract' || sharedTemplate) {
      const assignment = await db.table('client_contracts')
        .where({ client_contract_id: params.clientContractId, is_active: true })
        .first<{ client_id: string } | undefined>('client_id');
      if (!assignment) return null;
      const blockedPeriodQuery = db.table('recurring_service_periods as rsp');
      db.tenantJoin(blockedPeriodQuery, 'invoices as inv', 'inv.invoice_id', 'rsp.invoice_id', { type: 'left' });
      const blocked = await whereSeatPeriodProtected(blockedPeriodQuery, 'rsp.')
        .where('rsp.obligation_id', params.contractLineId)
        .where('rsp.service_period_start', '<=', params.midDate)
        .andWhere('rsp.service_period_end', '>', params.midDate)
        .where((qb) => {
          if (sharedTemplate) {
            qb.where('inv.client_id', assignment.client_id);
          } else {
            qb.whereNull('rsp.invoice_id').orWhere('inv.client_id', assignment.client_id);
          }
        })
        .first('rsp.record_id');
      if (blocked) return null;

      return resolveClientAssignmentServicePeriodForDate({
        trx: params.trx,
        tenant: params.tenant,
        contractLineId: params.contractLineId,
        clientContractId: params.clientContractId,
        midDate: params.midDate,
      });
    }
  }

  const period = await whereSeatPeriodOpenForChange(
    tenantScopedTable(params.trx, params.tenant, 'recurring_service_periods'),
  )
    .where({ tenant: params.tenant, obligation_id: params.contractLineId })
    .where('service_period_start', '<=', params.midDate)
    .andWhere('service_period_end', '>', params.midDate)
    .orderBy('service_period_start', 'asc')
    .first<{ service_period_start: unknown; service_period_end: unknown }>(
      'service_period_start',
      'service_period_end',
    );
  if (period) {
    return {
      start: toBoundaryDay(period.service_period_start),
      end: toBoundaryDay(period.service_period_end),
    };
  }
  if (!params.clientContractId) return null;

  // Fallback for single-client contract-owned cadence without materialized periods.
  const assignment = await db.table('client_contracts')
    .where({ client_contract_id: params.clientContractId })
    .first<{ client_id: string } | undefined>('client_id');
  if (!assignment) return null;
  const blockedPeriodQuery = db.table('recurring_service_periods as rsp');
  db.tenantJoin(blockedPeriodQuery, 'invoices as inv', 'inv.invoice_id', 'rsp.invoice_id', { type: 'left' });
  const blocked = await whereSeatPeriodProtected(blockedPeriodQuery, 'rsp.')
    .where('rsp.obligation_id', params.contractLineId)
    .where('rsp.service_period_start', '<=', params.midDate)
    .andWhere('rsp.service_period_end', '>', params.midDate)
    .where((qb) => {
      qb.whereNull('rsp.invoice_id').orWhere('inv.client_id', assignment.client_id);
    })
    .first('rsp.record_id');
  if (blocked) return null;

  return resolveClientAssignmentServicePeriodForDate({
    trx: params.trx,
    tenant: params.tenant,
    contractLineId: params.contractLineId,
    clientContractId: params.clientContractId,
    midDate: params.midDate,
  });
}

/**
 * Resolve the canonical next boundary and the standing values for a chosen
 * mid-period date. The scheduler UI uses this to display the true boundary (not
 * the date the operator picked) and to look up the exact revision version at
 * that boundary, so server and UI agree on where the standing quantity starts.
 */
export async function resolveRecurringUnitMidPeriodContext(params: {
  trx: Knex.Transaction;
  tenant: string;
  contractLineId: string;
  serviceId: string;
  configId: string;
  kind: RecurringUnitKind;
  midDate: string;
  clientContractId?: string | null;
}): Promise<
  | {
      periodStart: string;
      periodEnd: string;
      previousQuantity: number;
      unitRateCents: number | null;
      pricePolicy: RecurringPricePolicy;
      currencyCode: string;
    }
  | { error: string }
> {
  const period = await resolveMidPeriodServicePeriod({
    trx: params.trx,
    tenant: params.tenant,
    contractLineId: params.contractLineId,
    midDate: params.midDate,
    clientContractId: params.clientContractId,
  });
  if (!period) {
    return {
      error:
        'That date is not inside an unbilled service period for this contract. Choose a date within an upcoming unbilled period, or a service-period boundary.',
    };
  }
  const display = await resolveRecurringUnitDisplayPricing({
    trx: params.trx,
    tenant: params.tenant,
    contractLineId: params.contractLineId,
    serviceId: params.serviceId,
    configId: params.configId,
    kind: params.kind,
    boundary: period.start,
    clientContractId: params.clientContractId,
  });
  return {
    periodStart: period.start,
    periodEnd: period.end,
    previousQuantity: display.quantity,
    unitRateCents: display.resolvedUnitRateCents,
    pricePolicy: display.pricePolicy,
    currencyCode: display.currencyCode,
  };
}

/**
 * Where an adjustment's settlement stands. Deleting a draft leaves its rows
 * `settled` on an invoice that no longer exists; nothing is billed there, so
 * those count as unsettled.
 */
async function resolveAdjustmentSettlement(
  trx: Knex.Transaction,
  tenant: string,
  row: { status: string; settled_invoice_id: string | null },
): Promise<'unsettled' | 'editable' | 'protected'> {
  if (row.status !== 'settled' || !row.settled_invoice_id) return 'unsettled';
  const { invoice, capability } = await inspectInvoiceEditable(trx, tenant, row.settled_invoice_id);
  if (!invoice) return 'unsettled';
  return capability.editable ? 'editable' : 'protected';
}

async function cancelSingleAdjustmentRow(
  trx: Knex.Transaction,
  tenant: string,
  tableName: 'contract_recurring_unit_adjustments' | typeof ADJUSTMENT_SEGMENTS_TABLE,
  row: { adjustment_id: string; status: string; settled_invoice_id: string | null },
  userId: string | null,
): Promise<string | null> {
  const settlement = await resolveAdjustmentSettlement(trx, tenant, row);
  if (settlement === 'protected') {
    // A finalized/paid/exported settlement is permanent; never reset it.
    return null;
  }
  if (settlement === 'editable') {
    // Settled on an editable draft: mark cancelled but keep the invoice link so
    // reconciliation can remove the row from that draft.
    await tenantScopedTable(trx, tenant, tableName)
      .where({ tenant, adjustment_id: row.adjustment_id })
      .update({ status: 'cancelled', updated_at: trx.fn.now(), updated_by: userId });
    return row.settled_invoice_id;
  }
  if (row.status !== 'cancelled') {
    await tenantScopedTable(trx, tenant, tableName)
      .where({ tenant, adjustment_id: row.adjustment_id })
      .update({
        status: 'cancelled',
        updated_at: trx.fn.now(),
        updated_by: userId,
        settled_invoice_id: null,
        settled_charge_id: null,
        settled_at: null,
      });
  }
  return null;
}

/**
 * Cancel all pending or editable-draft mid-period true-ups for a canonical
 * revision (across both legacy single-change and multi-segment companion
 * tables), returning every editable draft invoice ID that must be recalculated.
 */
export async function cancelRecurringUnitAdjustmentsForRevision(
  trx: Knex.Transaction,
  tenant: string,
  revisionId: string,
  userId: string | null,
): Promise<string[]> {
  const affectedInvoices = new Set<string>();
  const legacyRows = (await tenantScopedTable(trx, tenant, 'contract_recurring_unit_adjustments')
    .where({ tenant, revision_id: revisionId })
    .forUpdate()
    .select('adjustment_id', 'status', 'settled_invoice_id')) as Array<{
    adjustment_id: string;
    status: string;
    settled_invoice_id: string | null;
  }>;
  for (const row of legacyRows) {
    const invoiceId = await cancelSingleAdjustmentRow(
      trx,
      tenant,
      'contract_recurring_unit_adjustments',
      row,
      userId,
    );
    if (invoiceId) affectedInvoices.add(invoiceId);
  }
  if (await hasTableSafe(trx, ADJUSTMENT_SEGMENTS_TABLE)) {
    const segmentRows = (await tenantScopedTable(trx, tenant, ADJUSTMENT_SEGMENTS_TABLE)
      .where({ tenant, revision_id: revisionId })
      .forUpdate()
      .select('adjustment_id', 'status', 'settled_invoice_id')) as Array<{
      adjustment_id: string;
      status: string;
      settled_invoice_id: string | null;
    }>;
    for (const row of segmentRows) {
      const invoiceId = await cancelSingleAdjustmentRow(
        trx,
        tenant,
        ADJUSTMENT_SEGMENTS_TABLE,
        row,
        userId,
      );
      if (invoiceId) affectedInvoices.add(invoiceId);
    }
  }
  return Array.from(affectedInvoices);
}

/**
 * Cancel a pending mid-period true-up for a canonical revision. Used when an
 * operator returns to boundary-only scheduling, edits the change to a zero
 * delta, or otherwise removes the partial-period effect.
 */
export async function cancelRecurringUnitAdjustmentForRevision(
  trx: Knex.Transaction,
  tenant: string,
  revisionId: string,
  userId: string | null,
): Promise<string | null> {
  const affected = await cancelRecurringUnitAdjustmentsForRevision(trx, tenant, revisionId, userId);
  return affected[0] ?? null;
}

async function resolveAdjustmentOwnershipContext(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  clientContractId?: string | null,
): Promise<{
  contractId: string | null;
  clientContractId: string | null;
  clientId: string | null;
  currencyCode: string;
}> {
  const line = await tenantScopedTable(trx, tenant, 'contract_lines')
    .where({ tenant, contract_line_id: contractLineId })
    .first<{ contract_id: string | null } | undefined>('contract_id');
  const contract = line?.contract_id
    ? await tenantScopedTable(trx, tenant, 'contracts')
        .where({ tenant, contract_id: line.contract_id })
        .first<{ currency_code: string | null; owner_client_id: string | null } | undefined>(
          'currency_code',
          'owner_client_id',
        )
    : undefined;
  const assignment = clientContractId
    ? await tenantScopedTable(trx, tenant, 'client_contracts')
        .where({ tenant, client_contract_id: clientContractId })
        .first<{ client_contract_id: string; client_id: string } | undefined>(
          'client_contract_id',
          'client_id',
        )
    : line?.contract_id
      ? await tenantScopedTable(trx, tenant, 'client_contracts')
          .where({ tenant, contract_id: line.contract_id, is_active: true })
          .orderBy('start_date', 'asc')
          .first<{ client_contract_id: string; client_id: string } | undefined>(
            'client_contract_id',
            'client_id',
          )
      : undefined;
  return {
    contractId: line?.contract_id ?? null,
    clientContractId: assignment?.client_contract_id ?? clientContractId ?? null,
    clientId: assignment?.client_id ?? contract?.owner_client_id ?? null,
    currencyCode: (contract?.currency_code && String(contract.currency_code).trim()) || 'USD',
  };
}

/**
 * Upsert the durable, source-linked true-up for a canonical single-change
 * revision (`segment_key IS NULL`). Editing a pending version reconciles the
 * existing adjustment in place instead of leaving duplicate billable rows.
 * A zero amount cancels all pending adjustments on the revision.
 */
export async function upsertRecurringUnitAdjustment(params: {
  trx: Knex.Transaction;
  tenant: string;
  userId: string | null;
  revisionId: string;
  revisionVersion: number;
  contractLineId: string;
  serviceId: string;
  configId: string;
  clientContractId?: string | null;
  midPeriodEffectiveDate: string;
  adjustmentPeriodStart: string;
  adjustmentPeriodEnd: string;
  previousQuantity: number;
  newQuantity: number;
  unitRateCents: number;
  coveredDays: number;
  fullPeriodDays: number;
  amountCents: number;
  pricePolicy: RecurringPricePolicy;
  reason: string;
}): Promise<string | null> {
  const {
    trx, tenant, userId, revisionId, revisionVersion, contractLineId, serviceId, configId,
    clientContractId, midPeriodEffectiveDate, adjustmentPeriodStart, adjustmentPeriodEnd,
    previousQuantity, newQuantity, unitRateCents, coveredDays, fullPeriodDays,
    amountCents, pricePolicy, reason,
  } = params;

  if (amountCents === 0) {
    return cancelRecurringUnitAdjustmentForRevision(trx, tenant, revisionId, userId);
  }

  const ownership = await resolveAdjustmentOwnershipContext(
    trx,
    tenant,
    contractLineId,
    clientContractId,
  );

  const values = {
    tenant,
    contract_line_id: contractLineId,
    service_id: serviceId,
    config_id: configId,
    contract_id: ownership.contractId,
    client_contract_id: ownership.clientContractId,
    client_id: ownership.clientId,
    currency_code: ownership.currencyCode,
    revision_id: revisionId,
    revision_version: revisionVersion,
    adjustment_period_start: adjustmentPeriodStart,
    adjustment_period_end: adjustmentPeriodEnd,
    mid_period_effective_date: midPeriodEffectiveDate,
    previous_quantity: previousQuantity,
    new_quantity: newQuantity,
    quantity_delta: newQuantity - previousQuantity,
    unit_rate_cents: Math.round(unitRateCents),
    covered_days: coveredDays,
    full_period_days: fullPeriodDays,
    amount_cents: amountCents,
    price_policy: pricePolicy,
    reason,
    updated_at: trx.fn.now(),
  };

  // Cancel any multi-segment rows on this revision if switching back to single-change.
  let staleAffectedInvoiceId: string | null = null;
  if (await hasTableSafe(trx, ADJUSTMENT_SEGMENTS_TABLE)) {
    const staleSegments = (await tenantScopedTable(trx, tenant, ADJUSTMENT_SEGMENTS_TABLE)
      .where({ tenant, revision_id: revisionId })
      .forUpdate()
      .select('adjustment_id', 'status', 'settled_invoice_id')) as Array<{
      adjustment_id: string;
      status: string;
      settled_invoice_id: string | null;
    }>;
    for (const stale of staleSegments) {
      const affected = await cancelSingleAdjustmentRow(
        trx,
        tenant,
        ADJUSTMENT_SEGMENTS_TABLE,
        stale,
        userId,
      );
      if (affected && !staleAffectedInvoiceId) staleAffectedInvoiceId = affected;
    }
  }

  const existing = await tenantScopedTable(trx, tenant, 'contract_recurring_unit_adjustments')
    .where({ tenant, revision_id: revisionId })
    .forUpdate()
    .first<{ adjustment_id: string; status: string; settled_invoice_id: string | null } | undefined>(
      'adjustment_id',
      'status',
      'settled_invoice_id',
    );
  if (!existing) {
    await tenantScopedTable(trx, tenant, 'contract_recurring_unit_adjustments').insert({
      ...values,
      status: 'pending',
      created_by: userId,
    });
    return staleAffectedInvoiceId;
  }

  const settlement = await resolveAdjustmentSettlement(trx, tenant, existing);
  if (settlement === 'protected') {
    // Never reset or replace a finalized/paid/exported settlement.
    return staleAffectedInvoiceId;
  }
  if (settlement === 'editable') {
    // Editable draft: update the source values in place, keep it settled there
    // so reconciliation refreshes that draft's row rather than duplicating.
    await tenantScopedTable(trx, tenant, 'contract_recurring_unit_adjustments')
      .where({ tenant, adjustment_id: existing.adjustment_id })
      .update({
        ...values,
        revision_version: revisionVersion,
        status: 'settled',
        settled_invoice_id: existing.settled_invoice_id,
        updated_by: userId,
      });
    return existing.settled_invoice_id;
  }

  // Pending, cancelled, or settled on a deleted draft: (re)activate as pending.
  await tenantScopedTable(trx, tenant, 'contract_recurring_unit_adjustments')
    .where({ tenant, adjustment_id: existing.adjustment_id })
    .update({
      ...values,
      revision_version: revisionVersion,
      status: 'pending',
      settled_invoice_id: null,
      settled_charge_id: null,
      settled_at: null,
      updated_by: userId,
    });
  return staleAffectedInvoiceId;
}

/**
 * Atomically reconcile a full set of dated mid-period segment adjustments for
 * one canonical next-boundary revision. Each non-zero segment is keyed by
 * `(tenant, revision_id, segment_key)` so two or more change dates inside one
 * period coexist without collapsing and update in place on replay/update; any
 * obsolete segments (or prior single-change rows) on the same revision are
 * cancelled cleanly.
 */
export async function reconcileRecurringUnitSegmentAdjustments(params: {
  trx: Knex.Transaction;
  tenant: string;
  userId: string | null;
  revisionId: string;
  revisionVersion: number;
  contractLineId: string;
  serviceId: string;
  configId: string;
  clientContractId?: string | null;
  adjustmentPeriodStart: string;
  adjustmentPeriodEnd: string;
  pricePolicy: RecurringPricePolicy;
  segments: readonly RecurringUnitDatedSegmentCalculation[];
}): Promise<{
  adjustmentIds: string[];
  settledInvoiceIds: string[];
  totalAdjustmentCents: number;
}> {
  const {
    trx, tenant, userId, revisionId, revisionVersion, contractLineId, serviceId, configId,
    clientContractId, adjustmentPeriodStart, adjustmentPeriodEnd, pricePolicy, segments,
  } = params;

  const activeSegments = segments.filter(
    (seg) => seg.quantityDelta !== 0 && seg.amountCents !== 0,
  );
  if (activeSegments.length === 0) {
    const settledInvoiceIds = await cancelRecurringUnitAdjustmentsForRevision(
      trx,
      tenant,
      revisionId,
      userId,
    );
    return { adjustmentIds: [], settledInvoiceIds, totalAdjustmentCents: 0 };
  }

  const ownership = await resolveAdjustmentOwnershipContext(
    trx,
    tenant,
    contractLineId,
    clientContractId,
  );

  // Cancel any prior single-change adjustment on this revision so switching
  // from single-change to multi-segment never leaves duplicate billable rows.
  const affectedInvoices = new Set<string>();
  const legacyRows = (await tenantScopedTable(trx, tenant, 'contract_recurring_unit_adjustments')
    .where({ tenant, revision_id: revisionId })
    .forUpdate()
    .select('adjustment_id', 'status', 'settled_invoice_id')) as Array<{
    adjustment_id: string;
    status: string;
    settled_invoice_id: string | null;
  }>;
  for (const legacy of legacyRows) {
    const affected = await cancelSingleAdjustmentRow(
      trx,
      tenant,
      'contract_recurring_unit_adjustments',
      legacy,
      userId,
    );
    if (affected) affectedInvoices.add(affected);
  }

  const existingRows = (await tenantScopedTable(trx, tenant, ADJUSTMENT_SEGMENTS_TABLE)
    .where({ tenant, revision_id: revisionId })
    .forUpdate()
    .select('adjustment_id', 'segment_key', 'status', 'settled_invoice_id')) as Array<{
    adjustment_id: string;
    segment_key: string;
    status: string;
    settled_invoice_id: string | null;
  }>;

  const existingByKey = new Map<string, (typeof existingRows)[number]>();
  const obsoleteRows: Array<(typeof existingRows)[number]> = [];
  const desiredKeys = new Set(activeSegments.map((s) => s.segmentKey));

  for (const row of existingRows) {
    if (row.segment_key && desiredKeys.has(row.segment_key)) {
      existingByKey.set(row.segment_key, row);
    } else {
      obsoleteRows.push(row);
    }
  }

  for (const stale of obsoleteRows) {
    const affected = await cancelSingleAdjustmentRow(
      trx,
      tenant,
      ADJUSTMENT_SEGMENTS_TABLE,
      stale,
      userId,
    );
    if (affected) affectedInvoices.add(affected);
  }

  const adjustmentIds: string[] = [];
  let totalAdjustmentCents = 0;

  for (const seg of activeSegments) {
    const values = {
      tenant,
      contract_line_id: contractLineId,
      service_id: serviceId,
      config_id: configId,
      contract_id: ownership.contractId,
      client_contract_id: ownership.clientContractId,
      client_id: ownership.clientId,
      currency_code: ownership.currencyCode,
      revision_id: revisionId,
      revision_version: revisionVersion,
      adjustment_period_start: adjustmentPeriodStart,
      adjustment_period_end: adjustmentPeriodEnd,
      mid_period_effective_date: seg.segmentStart,
      segment_end_date: seg.segmentEnd,
      segment_key: seg.segmentKey,
      previous_quantity: seg.baselineQuantity,
      new_quantity: seg.quantity,
      quantity_delta: seg.quantityDelta,
      unit_rate_cents: Math.round(seg.unitRateCents),
      covered_days: seg.coveredDays,
      full_period_days: seg.fullPeriodDays,
      amount_cents: seg.amountCents,
      price_policy: pricePolicy,
      reason: seg.reason,
      updated_at: trx.fn.now(),
    };

    const existing = existingByKey.get(seg.segmentKey);
    if (!existing) {
      const [inserted] = (await tenantScopedTable(trx, tenant, ADJUSTMENT_SEGMENTS_TABLE)
        .insert({
          ...values,
          status: 'pending',
          created_by: userId,
        })
        .returning('adjustment_id')) as Array<{ adjustment_id: string }>;
      adjustmentIds.push(String(inserted.adjustment_id));
      totalAdjustmentCents += seg.amountCents;
      continue;
    }

    const settlement = await resolveAdjustmentSettlement(trx, tenant, existing);
    if (settlement === 'protected') {
      // Finalized/paid/exported invoice settlement is immutable.
      adjustmentIds.push(existing.adjustment_id);
      totalAdjustmentCents += seg.amountCents;
      continue;
    }
    if (settlement === 'editable') {
      await tenantScopedTable(trx, tenant, ADJUSTMENT_SEGMENTS_TABLE)
        .where({ tenant, adjustment_id: existing.adjustment_id })
        .update({
          ...values,
          revision_version: revisionVersion,
          status: 'settled',
          settled_invoice_id: existing.settled_invoice_id,
          updated_by: userId,
        });
      affectedInvoices.add(existing.settled_invoice_id as string);
      adjustmentIds.push(existing.adjustment_id);
      totalAdjustmentCents += seg.amountCents;
      continue;
    }

    await tenantScopedTable(trx, tenant, ADJUSTMENT_SEGMENTS_TABLE)
      .where({ tenant, adjustment_id: existing.adjustment_id })
      .update({
        ...values,
        revision_version: revisionVersion,
        status: 'pending',
        settled_invoice_id: null,
        settled_charge_id: null,
        settled_at: null,
        updated_by: userId,
      });
    adjustmentIds.push(existing.adjustment_id);
    totalAdjustmentCents += seg.amountCents;
  }

  return {
    adjustmentIds,
    settledInvoiceIds: Array.from(affectedInvoices),
    totalAdjustmentCents,
  };
}

export interface IScheduleRecurringUnitRevisionParams {
  trx: Knex.Transaction;
  tenant: string;
  userId: string | null;
  contractLineId: string;
  serviceId: string;
  configId: string;
  /**
   * Optional client contract assignment scope. When provided, the revision and
   * any derived adjustments apply exclusively to this assignment without
   * mutating shared template configurations or bleeding into sibling
   * assignments. Null/omitted preserves legacy line-wide behavior.
   */
  clientContractId?: string | null;
  kind: RecurringUnitKind;
  quantity: number;
  pricePolicy: RecurringPricePolicy;
  /** Required and >= 0 for `override`; must be null/omitted for `catalog`. */
  unitRateCents: number | null;
  effectivePeriodStart: string;
  /**
   * Explicit opt-in to a quantity-only mid-period change. When true,
   * `effectivePeriodStart` must be the affected period's next canonical
   * boundary and either `midPeriodEffectiveDate` (single change) or
   * `midPeriodSegments` (multi-date segments) supplies the in-period coverage.
   */
  allowMidPeriod?: boolean;
  midPeriodEffectiveDate?: string | null;
  /**
   * Optional contiguous dated quantity segments covering `[midPeriodPeriodStart, midPeriodPeriodEnd)`
   * when two or more mid-period changes target the same canonical boundary.
   */
  midPeriodSegments?: readonly RecurringUnitMidPeriodSegmentSpec[];
  midPeriodPeriodStart?: string | null;
  midPeriodPeriodEnd?: string | null;
  /**
   * When true on the multi-segment mid-period path, allows the standing
   * boundary revision at `effectivePeriodStart` to retain an already-scheduled
   * boundary price policy/rate while mid-period segments prorate at the
   * current period's effective unit rate.
   */
  preserveBoundaryPricePolicy?: boolean;
  /**
   * Optimistic-concurrency expectation for the target boundary:
   *  - `undefined`: internal/legacy unconditional upsert (configuration service);
   *  - `null`: the caller loaded the boundary and saw no revision — creation is
   *    expected, so an existing row means another editor created one first and
   *    the write is rejected;
   *  - a number: compare-and-set on the stored pending version.
   */
  expectedVersion?: number | null;
}

export type ScheduleRecurringUnitRevisionResult =
  | {
      ok: true;
      revision: IContractLineUnitPricingRevision;
      /**
       * Editable draft whose materialized true-up changed, if any. Callers
       * outside the transaction recalculate that draft's tax/totals so an
       * edited or cancelled adjustment is reflected.
       */
      settledInvoiceId?: string | null;
      /** All editable drafts affected, including by true-ups of later periods. */
      settledInvoiceIds?: string[];
      /** Adjustment IDs created/updated on the multi-segment path. */
      adjustmentIds?: string[];
      /** Net signed true-up total (cents) across active segments. */
      totalAdjustmentCents?: number;
    }
  | { ok: false; error: string };

export interface IScheduleSeatRevisionParams {
  trx: Knex.Transaction;
  tenant: string;
  userId: string | null;
  contractLineId: string;
  serviceId: string;
  configId: string;
  quantity: number;
  unitRateCents: number;
  effectivePeriodStart: string;
}

export type ScheduleSeatRevisionResult = ScheduleRecurringUnitRevisionResult;

async function loadRecurringUnitRevisions(
  trx: Knex.Transaction,
  tenant: string,
  params: {
    contractLineId: string;
    serviceId: string;
    configId: string;
    clientContractId?: string | null;
    exactScopeOnly?: boolean;
  },
): Promise<RecurringUnitRevisionRow[]> {
  const baseWhere = {
    tenant,
    contract_line_id: params.contractLineId,
    service_id: params.serviceId,
    config_id: params.configId,
  };

  if (params.clientContractId && params.exactScopeOnly) {
    if (!(await hasTableSafe(trx, ASSIGNMENT_REVISIONS_TABLE))) return [];
    return (await tenantScopedTable(trx, tenant, ASSIGNMENT_REVISIONS_TABLE)
      .where({ ...baseWhere, client_contract_id: params.clientContractId })
      .orderBy('effective_period_start', 'asc')
      .orderBy('created_at', 'asc')) as unknown as RecurringUnitRevisionRow[];
  }

  const templateRows = (await tenantScopedTable(trx, tenant, 'contract_line_unit_pricing_revisions')
    .where(baseWhere)
    .orderBy('effective_period_start', 'asc')
    .orderBy('created_at', 'asc')) as unknown as RecurringUnitRevisionRow[];

  if (!params.clientContractId || !(await hasTableSafe(trx, ASSIGNMENT_REVISIONS_TABLE))) {
    return templateRows;
  }

  const assignmentRows = (await tenantScopedTable(trx, tenant, ASSIGNMENT_REVISIONS_TABLE)
    .where({ ...baseWhere, client_contract_id: params.clientContractId })
    .orderBy('effective_period_start', 'asc')
    .orderBy('created_at', 'asc')) as unknown as RecurringUnitRevisionRow[];

  return [
    ...templateRows.map((row) => ({ ...row, client_contract_id: null })),
    ...assignmentRows,
  ].sort((a, b) => {
    const startA = toBoundaryDay(a.effective_period_start);
    const startB = toBoundaryDay(b.effective_period_start);
    if (startA !== startB) return startA < startB ? -1 : 1;
    return toSortTimestampMs(a.created_at) - toSortTimestampMs(b.created_at);
  });
}

/**
 * Resolve the baseline (no-revision) quantity/rate policy for a recurring unit
 * from its live configuration, honoring kind-specific precedence: an
 * explicitly unit-priced service reads fixed base_rate first; a product reads
 * only the contract override chain and never the wizard placeholder base_rate.
 */
async function loadRecurringUnitBaseline(
  trx: Knex.Transaction,
  tenant: string,
  params: { contractLineId: string; serviceId: string; configId: string; kind: RecurringUnitKind },
) {
  const config = await tenantScopedTable(trx, tenant, 'contract_line_service_configuration')
    .where({
      tenant,
      contract_line_id: params.contractLineId,
      service_id: params.serviceId,
      config_id: params.configId,
    })
    .first<{ quantity: number | null; custom_rate: number | string | null } | undefined>(
      'quantity',
      'custom_rate',
    );
  const serviceLine = await tenantScopedTable(trx, tenant, 'contract_line_services')
    .where({
      tenant,
      contract_line_id: params.contractLineId,
      service_id: params.serviceId,
    })
    .first<{ quantity: number | null; custom_rate: number | string | null } | undefined>(
      'quantity',
      'custom_rate',
    );
  const fixedConfig = await tenantScopedTable(trx, tenant, 'contract_line_service_fixed_config')
    .where({ tenant, config_id: params.configId })
    .first<{ base_rate: number | string | null } | undefined>('base_rate');
  return resolveRecurringUnitBaseline({
    kind: params.kind,
    quantity: config?.quantity ?? serviceLine?.quantity,
    configurationCustomRate: config?.custom_rate,
    serviceLineCustomRate: serviceLine?.custom_rate,
    fixedBaseRate: fixedConfig?.base_rate,
  });
}

/**
 * The full effective (revision-aware) quantity/rate policy in force for periods
 * starting at `boundary`, using the same shared selection rules as billing.
 */
export async function resolveEffectiveRecurringUnitPricingInTransaction(params: {
  trx: Knex.Transaction;
  tenant: string;
  contractLineId: string;
  serviceId: string;
  configId: string;
  kind: RecurringUnitKind;
  boundary: string;
  clientContractId?: string | null;
}): Promise<EffectiveRecurringUnitPricing> {
  const baseline = await loadRecurringUnitBaseline(params.trx, params.tenant, {
    contractLineId: params.contractLineId,
    serviceId: params.serviceId,
    configId: params.configId,
    kind: params.kind,
  });
  const rows = await loadRecurringUnitRevisions(params.trx, params.tenant, {
    contractLineId: params.contractLineId,
    serviceId: params.serviceId,
    configId: params.configId,
    clientContractId: params.clientContractId,
  });
  return selectEffectiveRecurringUnitPricing({
    boundary: params.boundary,
    baseline,
    revisions: rows.map(toRecurringUnitRevisionCandidate),
    clientContractId: params.clientContractId,
  });
}

export interface EffectiveRecurringUnitDisplayPricing extends EffectiveRecurringUnitPricing {
  /** Currency/period catalog price when the policy inherits it, else the override. */
  resolvedUnitRateCents: number | null;
  /** `service_prices` identity that supplied a catalog-policy rate. */
  catalogPriceId: string | null;
  catalogEffectiveDate: string | null;
  /**
   * The currency/period catalog price resolved for the selected boundary
   * independently of the currently-effective policy, so the operator can
   * preview an override→catalog switch. Null when no currency catalog price
   * applies; products never fall back to the unqualified `default_rate`
   * because product billing rejects a missing currency price.
   */
  catalogUnitRateCents: number | null;
  catalogUnitPriceId: string | null;
  catalogUnitEffectiveDate: string | null;
  /** Covered service period containing the boundary, when materialized. */
  coveredStart: string;
  coveredEnd: string | null;
  /** Lifecycle state of the covering period, for display. */
  protectedLifecycle: string | null;
  /** Whether the covering period refuses quantity and price changes. */
  periodProtected: boolean;
  currencyCode: string;
  /** Legacy baseline quantity/rate before any applicable revision. */
  baselineQuantity: number;
  baselineUnitRateCents: number | null;
}

/**
 * Read-side companion for the scheduling panel: the effective policy plus the
 * resolved catalog price it will actually bill (not N/A), the covered dates and
 * whether the period is protected. Used only for display; billing resolves
 * independently through the same shared rules.
 */
export async function resolveRecurringUnitDisplayPricing(params: {
  trx: Knex.Transaction;
  tenant: string;
  contractLineId: string;
  serviceId: string;
  configId: string;
  kind: RecurringUnitKind;
  boundary: string;
  clientContractId?: string | null;
}): Promise<EffectiveRecurringUnitDisplayPricing> {
  const effective = await resolveEffectiveRecurringUnitPricingInTransaction(params);
  const { trx, tenant, contractLineId, serviceId, configId, boundary } = params;
  const db = tenantDb(trx, tenant);

  const line = await db
    .table('contract_lines')
    .where({ tenant, contract_line_id: contractLineId })
    .first<{ contract_id: string | null } | undefined>('contract_id');
  const contract = line?.contract_id
    ? await db
        .table('contracts')
        .where({ tenant, contract_id: line.contract_id })
        .first<{ currency_code: string | null } | undefined>('currency_code')
    : undefined;
  const currencyCode =
    (contract?.currency_code && String(contract.currency_code).trim()) || 'USD';

  // Resolve the currency/period catalog price for the selected boundary
  // independently of the currently-effective policy, so switching an override
  // to catalog inherits the real catalog price rather than the old override.
  const prices = (await onlyPublishedPriceBookRows(db.table('service_prices'), 'service_prices')
    .where({ tenant, service_id: serviceId, currency_code: currencyCode })
    .select('price_id', 'service_id', 'currency_code', 'rate', 'effective_date', 'created_at', 'is_retired')) as ServicePriceRateRow[];
  const selectedCatalogPrice = selectEffectiveServicePrice(prices, serviceId, currencyCode, boundary);
  let catalogUnitRateCents: number | null = null;
  let catalogUnitPriceId: string | null = null;
  let catalogUnitEffectiveDate: string | null = null;
  if (selectedCatalogPrice) {
    catalogUnitRateCents = selectedCatalogPrice.rateCents;
    catalogUnitPriceId = selectedCatalogPrice.price_id;
    catalogUnitEffectiveDate = selectedCatalogPrice.effectiveDate;
  } else if (params.kind !== 'product') {
    // Legacy unit-services may still fall back to the tenant-currency
    // `service_catalog.default_rate`. Products must not: product billing
    // resolves the contract-currency `service_prices` row and rejects a
    // missing price, so a fallback here would show a billable amount that
    // generation later refuses.
    const catalogRow = await db
      .table('service_catalog')
      .where({ tenant, service_id: serviceId })
      .first<{ default_rate: number | string | null } | undefined>('default_rate');
    const legacy = catalogRow?.default_rate == null ? null : Number(catalogRow.default_rate);
    catalogUnitRateCents = Number.isFinite(legacy) ? legacy : null;
  }

  // The effective bill rate follows the policy in force; catalog-policy
  // revisions inherit the resolved catalog price, override revisions bill
  // their explicit rate.
  const resolvedUnitRateCents =
    effective.pricePolicy === 'catalog' ? catalogUnitRateCents : effective.unitRateCents;
  const catalogPriceId =
    effective.pricePolicy === 'catalog' ? catalogUnitPriceId : null;
  const catalogEffectiveDate =
    effective.pricePolicy === 'catalog' ? catalogUnitEffectiveDate : null;

  const coveringPeriods: Array<{
    service_period_start: unknown;
    service_period_end: unknown;
    lifecycle_state: string | null;
    invoice_id: string | null;
  }> = await db
    .table('recurring_service_periods')
    .where({ tenant, obligation_id: contractLineId })
    .whereNotIn('lifecycle_state', ['superseded', 'archived'])
    .where('service_period_start', '<=', boundary)
    .andWhere('service_period_end', '>', boundary)
    .orderBy('revision', 'desc')
    .select('service_period_start', 'service_period_end', 'lifecycle_state', 'invoice_id');
  const period = coveringPeriods.find(isSeatPeriodProtected) ?? coveringPeriods[0];

  const baseline = await loadRecurringUnitBaseline(trx, tenant, {
    contractLineId,
    serviceId,
    configId,
    kind: params.kind,
  });

  return {
    ...effective,
    resolvedUnitRateCents,
    catalogPriceId,
    catalogEffectiveDate,
    catalogUnitRateCents,
    catalogUnitPriceId,
    catalogUnitEffectiveDate,
    coveredStart: period ? toBoundaryDay(period.service_period_start) : boundary,
    coveredEnd: period ? toBoundaryDay(period.service_period_end) : null,
    protectedLifecycle: period?.lifecycle_state ?? null,
    periodProtected: Boolean(period && isSeatPeriodProtected(period)),
    currencyCode,
    baselineQuantity: baseline.quantity,
    baselineUnitRateCents: baseline.unitRateCents,
  };
}

type StoredTrueUpRow = {
  adjustment_id: string;
  client_contract_id: string | null;
  revision_version: number | string;
  adjustment_period_start: unknown;
  mid_period_effective_date: unknown;
  segment_end_date?: unknown;
  segment_key?: string | null;
  previous_quantity: number | string;
  new_quantity: number | string;
  unit_rate_cents: number | string;
  price_policy: string;
  status: string;
  settled_invoice_id: string | null;
};

/**
 * Re-derive the true-ups whose baseline the revision just saved at `boundary`
 * can move. A true-up belongs to the revision at its period's *end*, but its
 * delta and rate come from the values in force at that period's *start*, so
 * changing those values must reprice it: the operator's dated quantity stands,
 * only the difference to the starting quantity changes. A true-up that reaches
 * zero is cancelled at the revision's current version, which lets a later
 * correction bring it back.
 *
 * Returns the editable drafts whose settled true-ups changed. True-ups on
 * finalized invoices are never touched.
 */
async function repriceTrueUpsFromBoundary(params: {
  trx: Knex.Transaction;
  tenant: string;
  userId: string | null;
  contractLineId: string;
  serviceId: string;
  configId: string;
  clientContractId: string | null;
  kind: RecurringUnitKind;
  boundary: string;
}): Promise<string[]> {
  const { trx, tenant, userId, contractLineId, serviceId, configId, clientContractId, kind, boundary } = params;
  const scope = { tenant, contract_line_id: contractLineId, service_id: serviceId, config_id: configId };
  const midPeriodRevisions = async (tableName: string) => (await tenantScopedTable(trx, tenant, tableName)
    .where(scope)
    .where('effective_period_start', '>', boundary)
    .whereNotNull('mid_period_effective_date')
    .orderBy('effective_period_start', 'asc')) as RecurringUnitRevisionRow[];
  const revisions = [
    ...(await midPeriodRevisions('contract_line_unit_pricing_revisions')),
    ...((await hasTableSafe(trx, ASSIGNMENT_REVISIONS_TABLE)) ? await midPeriodRevisions(ASSIGNMENT_REVISIONS_TABLE) : []),
  ];
  if (revisions.length === 0) return [];

  const hasSegments = await hasTableSafe(trx, ADJUSTMENT_SEGMENTS_TABLE);
  const affectedInvoices = new Set<string>();

  for (const revision of revisions) {
    const revisionId = String(revision.revision_id);
    const revisionVersion = Number(revision.version ?? 1);
    const periodEnd = toBoundaryDay(revision.effective_period_start);
    const loadRows = async (tableName: string) => (await tenantScopedTable(trx, tenant, tableName)
      .where({ tenant, revision_id: revisionId })
      .orderBy('mid_period_effective_date', 'asc')
      .forUpdate()
      .select('*')) as StoredTrueUpRow[];
    // Segments cancelled at an older version were replaced by a later edit.
    const segmentRows = (hasSegments ? await loadRows(ADJUSTMENT_SEGMENTS_TABLE) : [])
      .filter((row) => row.status !== 'cancelled' || Number(row.revision_version) === revisionVersion);
    const [singleRow] = segmentRows.length === 0 ? await loadRows('contract_recurring_unit_adjustments') : [];
    const anyRow = segmentRows[0] ?? singleRow;

    const ownership = await resolveAdjustmentOwnershipContext(
      trx, tenant, contractLineId, revision.client_contract_id ?? anyRow?.client_contract_id,
    );
    if (clientContractId && ownership.clientContractId !== clientContractId) continue;

    const midDate = toBoundaryDay(revision.mid_period_effective_date);
    const periodStart = anyRow
      ? toBoundaryDay(anyRow.adjustment_period_start)
      : (await resolveMidPeriodServicePeriod({
          trx, tenant, contractLineId, midDate, clientContractId: revision.client_contract_id,
        }))?.start;
    if (!periodStart || periodStart < boundary) continue;

    const current = await resolveRecurringUnitDisplayPricing({
      trx, tenant, contractLineId, serviceId, configId, kind,
      boundary: periodStart,
      clientContractId: ownership.clientContractId,
    });
    // Without a catalog price generation refuses the period; keep the last rate.
    const unitRateCents = current.resolvedUnitRateCents
      ?? (anyRow ? Number(anyRow.unit_rate_cents) : null);
    if (unitRateCents === null) continue;

    const changes: Array<{ start: string; end: string; quantity: number; row?: StoredTrueUpRow }> = [];
    if (segmentRows.length === 0) {
      changes.push({ start: midDate, end: periodEnd, quantity: Number(revision.quantity), row: singleRow });
    } else {
      // Segments equal to the old baseline were not stored. Before the first
      // stored segment that means "no change yet"; after it, the quantity was
      // deliberately returned to the old baseline and has to be kept.
      let cursor: string | null = null;
      for (const row of segmentRows) {
        const start = toBoundaryDay(row.mid_period_effective_date);
        const end = toBoundaryDay(row.segment_end_date);
        if (cursor && cursor < start) {
          changes.push({ start: cursor, end: start, quantity: Number(row.previous_quantity) });
        }
        changes.push({ start, end, quantity: Number(row.new_quantity), row });
        cursor = end;
      }
      if (cursor && cursor < periodEnd) {
        changes.push({ start: cursor, end: periodEnd, quantity: Number(revision.quantity) });
      }
    }

    const tableName = segmentRows.length > 0 ? ADJUSTMENT_SEGMENTS_TABLE : 'contract_recurring_unit_adjustments';
    const fullPeriodDays = daysBetweenOnly(periodStart, periodEnd);
    for (const { start, end, quantity, row } of changes) {
      const isCurrent = row && Number(row.revision_version) === revisionVersion;
      if (
        isCurrent &&
        Number(row.previous_quantity) === current.quantity &&
        Number(row.unit_rate_cents) === Math.round(unitRateCents) &&
        row.price_policy === current.pricePolicy
      ) continue;
      const coveredDays = daysBetweenOnly(start, end);
      const { quantityDelta, amountCents } = computeRecurringUnitMidPeriodAdjustment({
        quantityDelta: quantity - current.quantity, unitRateCents, coveredDays, fullPeriodDays,
      });
      if (amountCents === 0 && !isCurrent) continue;
      const settlement = row ? await resolveAdjustmentSettlement(trx, tenant, row) : 'unsettled';
      if (settlement === 'protected') continue;

      const values = {
        ...scope,
        contract_id: ownership.contractId,
        client_contract_id: ownership.clientContractId,
        client_id: ownership.clientId,
        currency_code: ownership.currencyCode,
        revision_id: revisionId,
        revision_version: revisionVersion,
        adjustment_period_start: periodStart,
        adjustment_period_end: periodEnd,
        mid_period_effective_date: start,
        ...(segmentRows.length > 0 ? { segment_end_date: end, segment_key: `${start}..${end}` } : {}),
        previous_quantity: current.quantity,
        new_quantity: quantity,
        quantity_delta: quantityDelta,
        unit_rate_cents: Math.round(unitRateCents),
        covered_days: coveredDays,
        full_period_days: fullPeriodDays,
        amount_cents: amountCents,
        price_policy: current.pricePolicy,
        reason: formatRecurringUnitMidPeriodReason({
          previousQuantity: current.quantity,
          newQuantity: quantity,
          coveredDays,
          fullPeriodDays,
          periodStart,
          periodEndExclusive: periodEnd,
          ...(segmentRows.length > 0 ? { segmentStart: start, segmentEndExclusive: end } : {}),
        }),
        updated_at: trx.fn.now(),
        // On an editable draft the row stays linked, also when cancelled, so
        // recalculating that draft updates or removes its charge.
        ...(settlement === 'editable'
          ? { status: amountCents === 0 ? 'cancelled' : 'settled' }
          : {
              status: amountCents === 0 ? 'cancelled' : 'pending',
              settled_invoice_id: null,
              settled_charge_id: null,
              settled_at: null,
            }),
      };
      if (row) {
        await tenantScopedTable(trx, tenant, tableName)
          .where({ tenant, adjustment_id: row.adjustment_id })
          .update({ ...values, updated_by: userId });
        if (settlement === 'editable') affectedInvoices.add(row.settled_invoice_id as string);
      } else {
        await tenantScopedTable(trx, tenant, tableName).insert({ ...values, created_by: userId });
      }
    }
  }
  return Array.from(affectedInvoices);
}

/**
 * Validates the recurring-unit scope (an explicitly unit-priced Fixed service
 * or a catalog product on a Fixed line), refuses billed boundaries, enforces
 * compare-and-set for pending replacements, records the superseded pending edit
 * in history, and upserts the revision for the boundary.
 */
export async function scheduleRecurringUnitRevisionInTransaction(
  params: IScheduleRecurringUnitRevisionParams,
): Promise<ScheduleRecurringUnitRevisionResult> {
  const {
    trx,
    tenant,
    userId,
    contractLineId,
    serviceId,
    configId,
    clientContractId: rawClientContractId,
    kind,
    quantity,
    pricePolicy,
    unitRateCents,
    effectivePeriodStart,
    allowMidPeriod,
    midPeriodEffectiveDate,
    midPeriodSegments,
    midPeriodPeriodStart,
    midPeriodPeriodEnd,
    preserveBoundaryPricePolicy,
    expectedVersion,
  } = params;
  const clientContractId = rawClientContractId ?? null;

  if (!Number.isInteger(quantity) || quantity < 0) {
    return { ok: false, error: 'Quantity must be a whole number of 0 or more.' };
  }
  if (pricePolicy !== 'override' && pricePolicy !== 'catalog') {
    return { ok: false, error: 'Price policy must be either an explicit override or catalog inheritance.' };
  }
  if (pricePolicy === 'override') {
    if (
      unitRateCents === null ||
      unitRateCents === undefined ||
      !Number.isFinite(unitRateCents) ||
      unitRateCents < 0 ||
      !Number.isInteger(unitRateCents)
    ) {
      return { ok: false, error: 'An explicit unit price override must be a whole number of minor units (cents) of 0 or more.' };
    }
  } else if (unitRateCents !== null && unitRateCents !== undefined) {
    return { ok: false, error: 'Catalog inheritance stores no unit rate; omit the override amount or choose explicit pricing.' };
  }
  if (!isValidDateOnly(effectivePeriodStart)) {
    return { ok: false, error: 'Effective date must be a valid calendar date (YYYY-MM-DD) at a service-period boundary.' };
  }

  await lockTenantBilling(trx, tenant);
  const fixedConfig = await tenantScopedTable(trx, tenant, 'contract_line_service_configuration as clsc')
    .where({
      'clsc.tenant': tenant,
      'clsc.contract_line_id': contractLineId,
      'clsc.service_id': serviceId,
      'clsc.config_id': configId,
      'clsc.configuration_type': 'Fixed',
    })
    .innerJoin('contract_line_service_fixed_config as fc', function () { this.on('fc.config_id', 'clsc.config_id').andOn('fc.tenant', 'clsc.tenant'); })
    .first<{ pricing_basis: string | null }>('fc.pricing_basis');
  if (!fixedConfig) {
    return { ok: false, error: 'The selected service is not a Fixed configuration on that contract line.' };
  }
  if (kind === 'service' && fixedConfig.pricing_basis !== 'unit') {
    return {
      ok: false,
      error:
        'Only explicitly unit-priced (recurring seats/units) services can carry scheduled quantity/rate changes. This service uses bundle pricing.',
    };
  }
  if (kind === 'product') {
    const catalogItem = await tenantScopedTable(trx, tenant, 'service_catalog')
      .where({ tenant, service_id: serviceId })
      .first<{ item_kind: string | null } | undefined>('item_kind');
    if (catalogItem?.item_kind !== 'product') {
      return { ok: false, error: 'The selected item is not a recurring catalog product.' };
    }
  }
  const line = await tenantScopedTable(trx, tenant, 'contract_lines')
    .where({ tenant, contract_line_id: contractLineId, contract_line_type: 'Fixed' })
    .first('contract_line_id');
  if (!line) {
    return { ok: false, error: 'The selected contract line is not a Fixed line.' };
  }

  // Boundary-only is the default. An explicit opt-in may make a *quantity-only*
  // change inside an eligible unbilled period: the canonical revision keeps the
  // next boundary as its effective date (the standing quantity begins there) and
  // `mid_period_effective_date` records the true date so one prorated true-up
  // can be derived. No new mid-period price policy is introduced here.
  let canonicalBoundary = effectivePeriodStart;
  let storedMidDate: string | null = null;
  let pendingAdjustment: {
    midDate: string;
    periodStart: string;
    periodEnd: string;
    previousQuantity: number;
    unitRateCents: number;
    coveredDays: number;
    fullPeriodDays: number;
    amountCents: number;
  } | null = null;
  let pendingMultiSegments: {
    periodStart: string;
    periodEnd: string;
    pricePolicy: RecurringPricePolicy;
    segments: RecurringUnitDatedSegmentCalculation[];
  } | null = null;

  if (allowMidPeriod && midPeriodSegments && midPeriodSegments.length > 0) {
    const requestedStart = midPeriodPeriodStart ? String(midPeriodPeriodStart) : midPeriodSegments[0].segmentStart;
    const requestedEnd = midPeriodPeriodEnd ? String(midPeriodPeriodEnd) : effectivePeriodStart;
    if (!isValidDateOnly(requestedStart) || !isValidDateOnly(requestedEnd)) {
      return { ok: false, error: 'Mid-period segment bounds must be valid calendar dates (YYYY-MM-DD).' };
    }
    const period = await resolveMidPeriodServicePeriod({
      trx,
      tenant,
      contractLineId,
      midDate: requestedStart,
      clientContractId,
    });
    if (!period || period.start !== requestedStart || period.end !== requestedEnd) {
      return {
        ok: false,
        error:
          'That period is not an eligible unbilled service period for this contract. Choose an upcoming unbilled period or a service-period boundary.',
      };
    }
    if (effectivePeriodStart !== period.end) {
      return {
        ok: false,
        error: `The standing quantity must change at the next service-period boundary, ${period.end}.`,
      };
    }
    const current = await resolveEffectiveRecurringUnitPricingInTransaction({
      trx,
      tenant,
      contractLineId,
      serviceId,
      configId,
      kind,
      boundary: period.start,
      clientContractId,
    });
    let currentRate = current.unitRateCents;
    if (current.pricePolicy === 'catalog') {
      const display = await resolveRecurringUnitDisplayPricing({
        trx,
        tenant,
        contractLineId,
        serviceId,
        configId,
        kind,
        boundary: period.start,
        clientContractId,
      });
      currentRate = display.resolvedUnitRateCents;
      if (currentRate === null) {
        return {
          ok: false,
          error: `No ${display.currencyCode} catalog price covers ${period.start}. Add a currency price or choose an explicit unit price override at a boundary.`,
        };
      }
    }
    if (currentRate === null || !Number.isFinite(currentRate) || currentRate < 0) {
      return { ok: false, error: 'The effective unit rate for the affected period could not be resolved.' };
    }
    if (!preserveBoundaryPricePolicy) {
      if (pricePolicy !== current.pricePolicy) {
        return {
          ok: false,
          error:
            'A mid-period change may only change quantity. Schedule a price change at a service-period boundary instead.',
        };
      }
      if (pricePolicy === 'override' && Number(unitRateCents) !== Number(currentRate)) {
        return {
          ok: false,
          error:
            'A mid-period change may only change quantity, not the unit price. Schedule the price change at a service-period boundary instead.',
        };
      }
    }
    let multiCalc;
    try {
      multiCalc = computeRecurringUnitMultiSegmentAdjustments({
        periodStart: period.start,
        periodEnd: period.end,
        baselineQuantity: current.quantity,
        unitRateCents: Number(currentRate),
        segments: midPeriodSegments,
      });
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid mid-period quantity segments.',
      };
    }
    if (quantity !== multiCalc.standingQuantity) {
      return {
        ok: false,
        error: `Standing quantity (${quantity}) must match the final mid-period segment quantity (${multiCalc.standingQuantity}).`,
      };
    }
    canonicalBoundary = period.end;
    storedMidDate = multiCalc.nonZeroAdjustments[0]?.segmentStart ?? null;
    pendingMultiSegments = {
      periodStart: period.start,
      periodEnd: period.end,
      pricePolicy: current.pricePolicy,
      segments: multiCalc.nonZeroAdjustments,
    };
  } else if (allowMidPeriod) {
    const requestedMidDate = String(midPeriodEffectiveDate ?? effectivePeriodStart);
    if (!isValidDateOnly(requestedMidDate)) {
      return { ok: false, error: 'The mid-period effective date must be a valid calendar date (YYYY-MM-DD).' };
    }
    const period = await resolveMidPeriodServicePeriod({
      trx, tenant, contractLineId, midDate: requestedMidDate, clientContractId,
    });
    if (!period) {
      return {
        ok: false,
        error:
          'That date is not inside an unbilled service period for this contract. Choose a date within an upcoming unbilled period, or a service-period boundary.',
      };
    }
    // The standing quantity must begin at the containing period's next
    // boundary. Reject a client-supplied boundary that disagrees (the UI
    // resolves the boundary from the change date) rather than silently
    // replacing it and reporting a different standing start than reviewed.
    if (effectivePeriodStart !== period.end) {
      return {
        ok: false,
        error: `The standing quantity must change at the next service-period boundary, ${period.end}. Reload the mid-period date so the scheduler can re-resolve it.`,
      };
    }
    const current = await resolveEffectiveRecurringUnitPricingInTransaction({
      trx, tenant, contractLineId, serviceId, configId, kind, boundary: period.start, clientContractId,
    });
    if (pricePolicy !== current.pricePolicy) {
      return {
        ok: false,
        error:
          'A mid-period change may only change quantity. Schedule a price change at a service-period boundary instead.',
      };
    }
    let currentRate = current.unitRateCents;
    if (current.pricePolicy === 'catalog') {
      const display = await resolveRecurringUnitDisplayPricing({
        trx, tenant, contractLineId, serviceId, configId, kind, boundary: period.start, clientContractId,
      });
      currentRate = display.resolvedUnitRateCents;
      if (currentRate === null) {
        return {
          ok: false,
          error: `No ${display.currencyCode} catalog price covers ${period.start}. Add a currency price or choose an explicit unit price override at a boundary.`,
        };
      }
    }
    if (currentRate === null || !Number.isFinite(currentRate) || currentRate < 0) {
      return { ok: false, error: 'The effective unit rate for the affected period could not be resolved.' };
    }
    if (pricePolicy === 'override' && Number(unitRateCents) !== Number(currentRate)) {
      return {
        ok: false,
        error:
          'A mid-period change may only change quantity, not the unit price. Schedule the price change at a service-period boundary instead.',
      };
    }
    const fullPeriodDays = daysBetweenOnly(period.start, period.end);
    const coveredDays = daysBetweenOnly(requestedMidDate, period.end);
    const adjustment = computeRecurringUnitMidPeriodAdjustment({
      quantityDelta: quantity - current.quantity,
      unitRateCents: Number(currentRate),
      coveredDays,
      fullPeriodDays,
    });
    canonicalBoundary = period.end;
    storedMidDate = requestedMidDate;
    pendingAdjustment = {
      midDate: requestedMidDate,
      periodStart: period.start,
      periodEnd: period.end,
      previousQuantity: current.quantity,
      unitRateCents: Number(currentRate),
      coveredDays,
      fullPeriodDays,
      amountCents: adjustment.amountCents,
    };
  }

  const boundaryConflict = await validateProspectivePricingBoundary(
    trx,
    tenant,
    contractLineId,
    canonicalBoundary,
    clientContractId,
  );
  if (boundaryConflict) {
    return { ok: false, error: boundaryConflict };
  }

  if (kind === 'product' && pricePolicy === 'catalog' && quantity > 0) {
    const pricing = await resolveRecurringUnitDisplayPricing({
      trx, tenant, contractLineId, serviceId, configId, kind, boundary: canonicalBoundary, clientContractId,
    });
    if (pricing.catalogUnitRateCents === null) {
      return { ok: false, error: `No ${pricing.currencyCode} catalog price covers this boundary. Add a currency price or choose an explicit unit price override.` };
    }
  }

  // Reconcile the durable true-up when the revision is finally known. A
  // boundary-only save cancels any pending mid-period adjustment on the same
  // canonical revision, so returning to boundary scheduling reconciles rather
  // than leaving a duplicate billable version.
  let settledInvoiceId: string | null = null;
  let settledInvoiceIds: string[] = [];
  let adjustmentIds: string[] = [];
  let totalAdjustmentCents = 0;
  const reconcileAdjustment = async (revision: IContractLineUnitPricingRevision): Promise<void> => {
    if (pendingMultiSegments) {
      const result = await reconcileRecurringUnitSegmentAdjustments({
        trx,
        tenant,
        userId,
        revisionId: String(revision.revision_id),
        revisionVersion: Number(revision.version ?? 1),
        contractLineId,
        serviceId,
        configId,
        clientContractId,
        adjustmentPeriodStart: pendingMultiSegments.periodStart,
        adjustmentPeriodEnd: pendingMultiSegments.periodEnd,
        pricePolicy: pendingMultiSegments.pricePolicy,
        segments: pendingMultiSegments.segments,
      });
      adjustmentIds = result.adjustmentIds;
      settledInvoiceIds = result.settledInvoiceIds;
      settledInvoiceId = result.settledInvoiceIds[0] ?? null;
      totalAdjustmentCents = result.totalAdjustmentCents;
    } else if (pendingAdjustment && storedMidDate) {
      settledInvoiceId = await upsertRecurringUnitAdjustment({
        trx, tenant, userId,
        revisionId: String(revision.revision_id),
        revisionVersion: Number(revision.version ?? 1),
        contractLineId, serviceId, configId,
        clientContractId,
        midPeriodEffectiveDate: storedMidDate,
        adjustmentPeriodStart: pendingAdjustment.periodStart,
        adjustmentPeriodEnd: pendingAdjustment.periodEnd,
        previousQuantity: pendingAdjustment.previousQuantity,
        newQuantity: quantity,
        unitRateCents: pendingAdjustment.unitRateCents,
        coveredDays: pendingAdjustment.coveredDays,
        fullPeriodDays: pendingAdjustment.fullPeriodDays,
        amountCents: pendingAdjustment.amountCents,
        pricePolicy,
        reason: formatRecurringUnitMidPeriodReason({
          previousQuantity: pendingAdjustment.previousQuantity,
          newQuantity: quantity,
          coveredDays: pendingAdjustment.coveredDays,
          fullPeriodDays: pendingAdjustment.fullPeriodDays,
          periodStart: pendingAdjustment.periodStart,
          periodEndExclusive: pendingAdjustment.periodEnd,
        }),
      });
      settledInvoiceIds = settledInvoiceId ? [settledInvoiceId] : [];
      totalAdjustmentCents = pendingAdjustment.amountCents;
    } else {
      settledInvoiceIds = await cancelRecurringUnitAdjustmentsForRevision(
        trx, tenant, String(revision.revision_id), userId,
      );
      settledInvoiceId = settledInvoiceIds[0] ?? null;
      totalAdjustmentCents = 0;
    }
    const repricedInvoiceIds = await repriceTrueUpsFromBoundary({
      trx, tenant, userId, contractLineId, serviceId, configId, clientContractId, kind,
      boundary: canonicalBoundary,
    });
    settledInvoiceIds = Array.from(new Set([...settledInvoiceIds, ...repricedInvoiceIds]));
    settledInvoiceId = settledInvoiceIds[0] ?? null;
  };

  const revisionTable = clientContractId
    ? ASSIGNMENT_REVISIONS_TABLE
    : 'contract_line_unit_pricing_revisions';
  const existingScope: Record<string, unknown> = {
    tenant,
    contract_line_id: contractLineId,
    service_id: serviceId,
    config_id: configId,
    effective_period_start: canonicalBoundary,
  };
  if (clientContractId) {
    existingScope.client_contract_id = clientContractId;
  }
  const existingCols = [
    'revision_id',
    ...(clientContractId ? ['client_contract_id'] : []),
    'quantity',
    'unit_rate_cents',
    'price_policy',
    'version',
    'mid_period_effective_date',
    'created_by',
    'created_at',
    'updated_by',
    'updated_at',
  ];
  const existing = await tenantScopedTable(trx, tenant, revisionTable)
    .where(existingScope)
    .first<{
      revision_id: string;
      client_contract_id?: string | null;
      quantity: number;
      unit_rate_cents: number | string | null;
      price_policy: string | null;
      version: number | string | null;
      mid_period_effective_date: string | Date | null;
      created_by: string | null;
      created_at: string | Date | null;
      updated_by: string | null;
      updated_at: string | Date | null;
    }>(...existingCols);

  if (existing) {
    const storedVersion = Number(existing.version ?? 1);
    // The caller expected to *create* at an empty boundary, but another editor
    // won the race and a revision now exists: reject rather than silently
    // replacing their edit.
    if (expectedVersion === null) {
      return {
        ok: false,
        error:
          'Another change was created at this effective date by someone else. Reload the period and review the newer values before saving.',
      };
    }
    // A replacement requires a matching version. Legacy/internal writers that
    // omit `expectedVersion` (the configuration service) keep unconditional
    // upsert semantics.
    if (expectedVersion !== undefined && Number(expectedVersion) !== storedVersion) {
      return {
        ok: false,
        error: 'This pending change was updated by someone else. Reload the period and review the newer values before saving.',
      };
    }
    // Append-only audit of the superseded pending edit, preserving both the
    // original author/timestamps and the replacing actor. The canonical row
    // stays the single source billing reads.
    await tenantScopedTable(trx, tenant, 'contract_line_unit_pricing_revision_history').insert({
      tenant,
      revision_id: existing.revision_id,
      contract_line_id: contractLineId,
      client_contract_id: existing.client_contract_id ?? clientContractId,
      service_id: serviceId,
      config_id: configId,
      quantity: Number(existing.quantity),
      unit_rate_cents: existing.unit_rate_cents === null ? null : Number(existing.unit_rate_cents),
      price_policy: existing.price_policy === 'catalog' ? 'catalog' : 'override',
      effective_period_start: canonicalBoundary,
      mid_period_effective_date:
        existing.mid_period_effective_date == null
          ? null
          : toBoundaryDay(existing.mid_period_effective_date),
      version: storedVersion,
      superseded_by: userId ?? 'system',
      recorded_by: userId,
      original_created_by: existing.created_by,
      original_created_at: existing.created_at,
      original_updated_by: existing.updated_by,
      original_updated_at: existing.updated_at,
    });
    const [updated] = await tenantScopedTable(trx, tenant, revisionTable)
      .where({ tenant, revision_id: existing.revision_id })
      .update({
        quantity,
        unit_rate_cents: pricePolicy === 'override' ? unitRateCents : null,
        price_policy: pricePolicy,
        mid_period_effective_date: storedMidDate,
        version: storedVersion + 1,
        updated_by: userId,
        updated_at: trx.fn.now(),
        // `created_by`/`created_at` are the original author's and are preserved;
        // replacement attribution lives on `updated_by` and in history.
      })
      .returning('*');
    const revision = updated as unknown as IContractLineUnitPricingRevision;
    await reconcileAdjustment(revision);
    return {
      ok: true,
      revision,
      settledInvoiceId,
      settledInvoiceIds,
      adjustmentIds,
      totalAdjustmentCents,
    };
  }

  // A caller that expected to replace (a version number) but finds no row — or
  // an explicit create-expectation that is satisfied — falls through to insert.
  // Only an explicit version mismatch (a replacement expectation) is stale.
  if (expectedVersion !== null && expectedVersion !== undefined) {
    return {
      ok: false,
      error: 'This pending change no longer exists at that boundary. Reload the period before saving.',
    };
  }

  const [inserted] = await tenantScopedTable(trx, tenant, revisionTable)
    .insert({
      tenant,
      contract_line_id: contractLineId,
      ...(clientContractId ? { client_contract_id: clientContractId } : {}),
      service_id: serviceId,
      config_id: configId,
      quantity,
      unit_rate_cents: pricePolicy === 'override' ? unitRateCents : null,
      price_policy: pricePolicy,
      version: 1,
      effective_period_start: canonicalBoundary,
      mid_period_effective_date: storedMidDate,
      created_by: userId,
      updated_by: userId,
    })
    .returning('*');
  const revision = inserted as unknown as IContractLineUnitPricingRevision;
  await reconcileAdjustment(revision);
  return {
    ok: true,
    revision,
    settledInvoiceId,
    settledInvoiceIds,
    adjustmentIds,
    totalAdjustmentCents,
  };
}

/** Backwards-compatible seat wrapper: unit-priced Fixed service, explicit rate. */
export async function scheduleSeatRevisionInTransaction(
  params: IScheduleSeatRevisionParams,
): Promise<ScheduleSeatRevisionResult> {
  return scheduleRecurringUnitRevisionInTransaction({
    ...params,
    kind: 'service',
    pricePolicy: 'override',
    unitRateCents: params.unitRateCents,
  });
}

export interface IRecurringUnitPricingRevisionListRow {
  revision_id: string;
  quantity: number;
  unit_rate_cents: number | null;
  price_policy: RecurringPricePolicy;
  version: number;
  effective_period_start: string;
  /** True mid-period date when this revision opted in; null on the boundary path. */
  mid_period_effective_date: string | null;
  created_by: string | null;
  updated_by: string | null;
  /** Display names for the actor columns; null when the user no longer resolves. */
  created_by_name: string | null;
  updated_by_name: string | null;
  created_at: string | Date | null;
  updated_at: string | Date | null;
}

const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// LEVERAGE: pattern user-display-name — user-id → "First Last" (email/username
// fallback) is re-derived per feature (ticket activity, assets, inventory,
// ProjectService); a shared tenant-scoped batch resolver belongs in @alga-psa/db.
/**
 * Resolve audit actor ids to display names in one tenant-scoped query.
 * Non-UUID actors (e.g. the literal 'system') are skipped, not queried.
 */
async function loadUserDisplayNames(
  conn: Knex | Knex.Transaction,
  tenant: string,
  ids: Array<string | null | undefined>,
): Promise<Map<string, string>> {
  const userIds = [...new Set(ids.filter((id): id is string => !!id && USER_ID_PATTERN.test(id)))];
  const names = new Map<string, string>();
  if (userIds.length === 0) return names;
  const rows = (await tenantScopedTable(conn, tenant, 'users')
    .where({ tenant })
    .whereIn('user_id', userIds)
    .select('user_id', 'first_name', 'last_name', 'email')) as Array<{
    user_id: string;
    first_name: string | null;
    last_name: string | null;
    email: string | null;
  }>;
  for (const row of rows) {
    const full = [row.first_name, row.last_name].map((part) => (part ?? '').trim()).filter(Boolean).join(' ');
    const name = full || row.email?.trim();
    if (name) names.set(String(row.user_id), name);
  }
  return names;
}

/**
 * Canonical scheduled revisions for one configuration, earliest boundary first.
 * These are the rows billing reads; a replacement keeps the same revision id
 * and bumps `version`, so the latest row per boundary is authoritative.
 */
export async function listRecurringUnitPricingRevisions(params: {
  trx: Knex.Transaction | Knex;
  tenant: string;
  contractLineId: string;
  serviceId: string;
  configId: string;
  clientContractId?: string | null;
}): Promise<IRecurringUnitPricingRevisionListRow[]> {
  const rows = await loadRecurringUnitRevisions(params.trx as Knex.Transaction, params.tenant, {
    contractLineId: params.contractLineId,
    serviceId: params.serviceId,
    configId: params.configId,
    clientContractId: params.clientContractId,
  });
  const names = await loadUserDisplayNames(
    params.trx,
    params.tenant,
    rows.flatMap((row) => [row.created_by, row.updated_by].map((id) => (id == null ? null : String(id)))),
  );
  return rows.map((row) => ({
    revision_id: String(row.revision_id),
    quantity: Number(row.quantity),
    unit_rate_cents:
      row.unit_rate_cents === null || row.unit_rate_cents === undefined
        ? null
        : Number(row.unit_rate_cents),
    price_policy: row.price_policy === 'catalog' ? 'catalog' : 'override',
    version: Number(row.version ?? 1),
    effective_period_start: normalizeRecurringBoundary(row.effective_period_start),
    mid_period_effective_date:
      row.mid_period_effective_date == null
        ? null
        : normalizeRecurringBoundary(row.mid_period_effective_date),
    created_by: row.created_by == null ? null : String(row.created_by),
    updated_by: row.updated_by == null ? null : String(row.updated_by),
    created_by_name: row.created_by == null ? null : names.get(String(row.created_by)) ?? null,
    updated_by_name: row.updated_by == null ? null : names.get(String(row.updated_by)) ?? null,
    created_at: (row.created_at as string | Date | null) ?? null,
    updated_at: (row.updated_at as string | Date | null) ?? null,
  }));
}

export interface IRecurringUnitPricingHistoryRow {
  history_id: string;
  revision_id: string;
  quantity: number;
  unit_rate_cents: number | null;
  price_policy: RecurringPricePolicy;
  effective_period_start: string;
  /** True mid-period date when the superseded edit opted in; null otherwise. */
  mid_period_effective_date: string | null;
  version: number;
  /** Actor who performed the replacement (the superseding writer). */
  superseded_by: string;
  /** Display name for `superseded_by`; null for 'system' or an unresolvable user. */
  superseded_by_name: string | null;
  recorded_by: string | null;
  /** Author of the superseded revision values (may differ from `superseded_by`). */
  original_created_by: string | null;
  original_created_at: string | Date | null;
  original_updated_by: string | null;
  original_updated_at: string | Date | null;
  created_at: string | Date | null;
}

/**
 * Read the append-only superseded-edit log for one configuration, newest first.
 */
export async function listRecurringUnitPricingHistory(params: {
  trx: Knex.Transaction | Knex;
  tenant: string;
  contractLineId: string;
  serviceId: string;
  configId: string;
  clientContractId?: string | null;
}): Promise<IRecurringUnitPricingHistoryRow[]> {
  const histQuery = tenantScopedTable(params.trx, params.tenant, 'contract_line_unit_pricing_revision_history')
    .where({
      tenant: params.tenant,
      contract_line_id: params.contractLineId,
      service_id: params.serviceId,
      config_id: params.configId,
    });
  if (params.clientContractId) {
    histQuery.where((qb) => {
      qb.whereNull('client_contract_id').orWhere('client_contract_id', params.clientContractId);
    });
  } else {
    histQuery.whereNull('client_contract_id');
  }
  const rows = (await histQuery
    .orderBy('created_at', 'desc')) as Array<Record<string, unknown>>;
  const names = await loadUserDisplayNames(
    params.trx,
    params.tenant,
    rows.map((row) => (row.superseded_by == null ? null : String(row.superseded_by))),
  );
  return rows.map((row) => ({
    history_id: String(row.history_id),
    revision_id: String(row.revision_id),
    quantity: Number(row.quantity),
    unit_rate_cents: row.unit_rate_cents === null || row.unit_rate_cents === undefined ? null : Number(row.unit_rate_cents),
    price_policy: row.price_policy === 'catalog' ? 'catalog' : 'override',
    effective_period_start: normalizeRecurringBoundary(row.effective_period_start),
    mid_period_effective_date:
      row.mid_period_effective_date == null
        ? null
        : normalizeRecurringBoundary(row.mid_period_effective_date),
    version: Number(row.version ?? 1),
    superseded_by: String(row.superseded_by ?? ''),
    superseded_by_name: row.superseded_by == null ? null : names.get(String(row.superseded_by)) ?? null,
    recorded_by: row.recorded_by == null ? null : String(row.recorded_by),
    original_created_by:
      row.original_created_by == null ? null : String(row.original_created_by),
    original_created_at: (row.original_created_at as string | Date | null) ?? null,
    original_updated_by:
      row.original_updated_by == null ? null : String(row.original_updated_by),
    original_updated_at: (row.original_updated_at as string | Date | null) ?? null,
    created_at: (row.created_at as string | Date | null) ?? null,
  }));
}
