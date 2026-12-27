/**
 * One preview core for one catalog price change or many (plan §5.3).
 *
 * Sorts every live contract line that uses a changed service into
 * `willChange` / `custom` / `unreviewed` / `excluded`, by running the same
 * resolver billing uses (`resolveFixedLineRate`) against the catalog as it is
 * and as it would be with every change applied. Resolver inputs are loaded once
 * for the union of affected lines, and each line is resolved once, so a line
 * that uses several changed services yields one row carrying the combined change.
 *
 * `previewServicePriceChange` (one item, the rollout dialog) and the price book
 * import preview are both callers.
 */

import type { Knex } from 'knex';
import { resolveHourlyServiceRate } from '../contractLineServiceConfigPolicy';
import { tenantDb } from '@alga-psa/db';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import { normalizeCadenceBillingCycle } from '../cadenceVocabulary';
import {
  generateAnnualContractCadenceServicePeriods,
  generateMonthlyContractCadenceServicePeriods,
  generateQuarterlyContractCadenceServicePeriods,
  generateSemiAnnualContractCadenceServicePeriods,
} from '@alga-psa/shared/billingClients/contractCadenceServicePeriods';
import { generateClientCadenceServicePeriods } from '@alga-psa/shared/billingClients/clientCadenceServicePeriods';
import { normalizeAnchorSettingsForCycle } from '@alga-psa/shared/billingClients/billingCycleAnchors';
import {
  loadFixedLineRateInputs,
  toResolverInput,
  type FixedLineRateInputBundle,
} from '../billing/pricing/loadFixedLineRateInputs';
import {
  memberContributionCents,
  isUnresolvedPriceBookUnitRate,
  isScheduledUnitRateValid,
  normalizeProvenance,
  resolveEffectiveMemberQuantity,
  resolveFixedLineRate,
  resolveMemberRate,
  toCalendarDate,
  type RateProvenance,
} from '../billing/pricing/resolveFixedLineRate';
import { isPeriodAlreadyInvoiced, type InvoicedPeriod } from '../billing/pricing/isPeriodAlreadyInvoiced';
import {
  isFixedLineUnpriceable,
  resolveFixedPlanLevelBaseRate,
  type FixedPlanServiceRow,
} from '../billing/compute/computeFixedCharges';

export interface CatalogPriceChange {
  serviceId: string;
  currency: string;
  newRateCents: number;
}

export interface CatalogPriceChangePreviewRow {
  contractLineId: string;
  contractLineName: string | null;
  contractId: string | null;
  contractName: string | null;
  clientId: string | null;
  clientName: string | null;
  currency: string;
  provenance: RateProvenance;
  /** How this line is priced: catalog, custom, override, schedule or unreviewed. */
  pricingBasis: 'catalog' | 'custom' | 'override' | 'schedule' | 'unreviewed' | 'excluded';
  currentRateCents: number | null;
  newRateCents: number | null;
  deltaCents: number | null;
  servicePeriodStart: string;
  servicePeriodEnd: string;
  reason: string | null;
  /** Metered services report per-unit rate changes separately from fixed fees. */
  rateImpacts?: Array<{ serviceId: string; rateUnit: 'hour' | 'unit'; currentRateCents: number | null; newRateCents: number | null; rateSource?: string; userTypeRates?: Array<{ userType: string; rateCents: number }>; tierRates?: Array<{ minQuantity: number; maxQuantity: number | null; rateCents: number }> }>;
  /** Earlier periods already invoiced before the first unbilled period shown. */
  skippedInvoicedPeriods?: InvoicedPeriod[];
  /** The changed services this line uses (one entry per service whose change reached the line's currency). */
  serviceIds: string[];
}

export interface CatalogPriceChangesPreview {
  effectiveDate: string;
  period: InvoicedPeriod;
  willChange: CatalogPriceChangePreviewRow[];
  custom: CatalogPriceChangePreviewRow[];
  unreviewed: CatalogPriceChangePreviewRow[];
  excluded: CatalogPriceChangePreviewRow[];
  /** Monthly revenue change of the `willChange` rows, per contract currency. */
  totalMonthlyDeltaByCurrency: Record<string, number>;
}

function monthlyEquivalentCents(amountCents: number, billingFrequency: string): number {
  const cadence = normalizeCadenceBillingCycle(billingFrequency);
  const months = cadence === 'quarterly' ? 3
    : cadence === 'semi-annually' ? 6
      : cadence === 'annually' ? 12
        : 1;
  return Math.round(amountCents / months);
}

export interface PreviewCatalogPriceChangesOptions {
  /**
   * The reason shown for a line whose contract bills in a currency none of the
   * changes prices. Defaults to the price book wording.
   */
  currencyMismatchReason?: (billsIn: string, itemNames: string[]) => string;
}

const defaultCurrencyMismatchReason = (billsIn: string, itemNames: string[]): string =>
  `Bills in ${billsIn}; this price book has no ${billsIn} price for ${itemNames.join(', ')}.`;

export function calendarDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function addOneMonth(dateString: string): string {
  const date = new Date(`${dateString}T00:00:00.000Z`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  return calendarDate(date);
}

function addMonthsClamped(dateString: string, months: number): string {
  const [year, month, day] = dateString.split('-').map(Number);
  const targetMonthIndex = year * 12 + month - 1 + months;
  const targetYear = Math.floor(targetMonthIndex / 12);
  const targetMonth = targetMonthIndex % 12 + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}-${String(Math.min(day, lastDay)).padStart(2, '0')}`;
}

interface MaterializedServicePeriodRow extends InvoicedPeriod {
  cadenceOwner: string | null;
  sourceRuleVersion: string | null;
  sourceRunKey: string | null;
  invoiceClientId: string | null;
  timingMetadataClientId: string | null;
}

function clientIdFromSourceRunKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = /^client-schedule-change:([^:]+):/.exec(raw);
  return match?.[1] ?? null;
}

function clientIdFromTimingMetadata(raw: unknown): string | null {
  if (!raw) return null;
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  const id = record.clientId ?? record.client_id;
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null;
}

function expectedClientScheduleRuleVersion(bundle: FixedLineRateInputBundle): string {
  const anchor = normalizeAnchorSettingsForCycle(bundle.clientBillingCycle as any, bundle.clientBillingCycleAnchors);
  return [
    'client_schedule',
    bundle.clientBillingCycle,
    `dom:${anchor.dayOfMonth ?? 'none'}`,
    `moy:${anchor.monthOfYear ?? 'none'}`,
    `dow:${anchor.dayOfWeek ?? 'none'}`,
    `ref:${anchor.referenceDate ?? 'none'}`,
  ].join('|');
}

function materializedPeriodBelongsToBundle(
  period: MaterializedServicePeriodRow,
  bundle: FixedLineRateInputBundle,
  hasMultipleActiveAssignments: boolean,
  generatedKeys: ReadonlySet<string>,
): boolean {
  const explicitClientId = period.invoiceClientId ?? period.timingMetadataClientId ?? clientIdFromSourceRunKey(period.sourceRunKey);
  if (explicitClientId) {
    return bundle.clientId === explicitClientId;
  }
  if (period.cadenceOwner === 'client' && period.sourceRuleVersion?.startsWith('client_schedule|')) {
    if (period.sourceRuleVersion !== expectedClientScheduleRuleVersion(bundle)) {
      return false;
    }
  }
  // Billing materializes recurring_service_periods for `contracts.owner_client_id`.
  // On a shared contract, another client assignment must not inherit the owner
  // client's materialized periods.
  if (bundle.contractOwnerClientId && bundle.clientId && bundle.clientId !== bundle.contractOwnerClientId) {
    return false;
  }
  // If a shared contract has no owner_client_id and the row carries no explicit
  // client attribution, accept it only when it matches this client's cadence.
  if (hasMultipleActiveAssignments && !bundle.contractOwnerClientId) {
    return generatedKeys.has(`${period.start}/${period.end}`);
  }
  return true;
}

function candidateServicePeriods(
  bundle: FixedLineRateInputBundle,
  tenant: string,
  effectiveDate: string,
): InvoicedPeriod[] {
  const keepPeriod = (candidate: InvoicedPeriod): boolean => {
    if (candidate.end <= effectiveDate) return false;
    if (bundle.assignmentStartDate && candidate.end <= bundle.assignmentStartDate) return false;
    if (bundle.assignmentEndDate && candidate.start >= bundle.assignmentEndDate) return false;
    const covered = clippedCoverageWindow(bundle, candidate);
    return covered.end > covered.start && covered.start >= effectiveDate;
  };
  if (bundle.cadenceOwner === 'client' && bundle.assignmentExists) {
    const periods = generateClientCadenceServicePeriods({
      billingCycle: bundle.clientBillingCycle as any,
      rangeStart: `${effectiveDate}T00:00:00Z` as `${number}-${number}-${number}T${string}`,
      rangeEnd: `${addMonthsClamped(effectiveDate, 36)}T00:00:00Z` as `${number}-${number}-${number}T${string}`,
      sourceObligation: { tenant, obligationId: bundle.contractLineId, chargeFamily: bundle.contractLineType.toLowerCase() === 'hourly' ? 'hourly' : bundle.contractLineType.toLowerCase() === 'usage' ? 'usage' : 'fixed' },
      duePosition: bundle.billingTiming === 'advance' ? 'advance' : 'arrears',
      anchorSettings: normalizeAnchorSettingsForCycle(bundle.clientBillingCycle as any, bundle.clientBillingCycleAnchors),
    });
    return periods
      .map((candidate) => ({ start: candidate.start.slice(0, 10), end: candidate.end.slice(0, 10) }))
      .filter(keepPeriod);
  }
  const cadence = normalizeCadenceBillingCycle(bundle.billingFrequency);
  const definition = cadence === 'monthly' ? { months: 1, generate: generateMonthlyContractCadenceServicePeriods }
    : cadence === 'quarterly' ? { months: 3, generate: generateQuarterlyContractCadenceServicePeriods }
      : cadence === 'semi-annually' ? { months: 6, generate: generateSemiAnnualContractCadenceServicePeriods }
        : cadence === 'annually' ? { months: 12, generate: generateAnnualContractCadenceServicePeriods }
          : null;
  if (!definition) return [];
  const anchorDate = bundle.assignmentStartDate ?? effectiveDate;
  const chargeFamily = bundle.contractLineType.toLowerCase() === 'hourly' ? 'hourly'
    : bundle.contractLineType.toLowerCase() === 'usage' ? 'usage' : 'fixed';
  const periods = definition.generate({
    rangeStart: effectiveDate as `${number}-${number}-${number}T${string}`,
    rangeEnd: addMonthsClamped(effectiveDate, definition.months * 36) as `${number}-${number}-${number}T${string}`,
    anchorDate: anchorDate as `${number}-${number}-${number}T${string}`,
    duePosition: bundle.billingTiming === 'advance' ? 'advance' : 'arrears',
    sourceObligation: { tenant, obligationId: bundle.contractLineId, chargeFamily },
  });
  return periods
    .map((candidate) => ({ start: candidate.start.slice(0, 10), end: candidate.end.slice(0, 10) }))
    .filter(keepPeriod);
}

function daySpan(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00.000Z`) - Date.parse(`${start}T00:00:00.000Z`)) / 86_400_000);
}

/**
 * The part of a service period the line is actually active for. Contract
 * assignment and authored line bounds are half-open `[start, end)`, matching
 * `resolveContractLineBillingWindow` and `clipRecurringCandidatesToObligationBounds`.
 * Never add a day to the line end: the invoice prorates from the same
 * half-open activity window.
 */
function clippedCoverageWindow(
  bundle: FixedLineRateInputBundle,
  period: InvoicedPeriod,
): { start: string; end: string } {
  const starts = [period.start, bundle.lineStartDate, bundle.assignmentStartDate]
    .filter((value): value is string => Boolean(value))
    .sort();
  const ends = [period.end, bundle.lineEndDate, bundle.assignmentEndDate]
    .filter((value): value is string => Boolean(value))
    .sort();
  const start = starts[starts.length - 1] ?? period.start;
  const end = ends[0] ?? period.end;
  return end > start ? { start, end } : { start: period.start, end: period.start };
}

/**
 * The share of a service period the line is actually active for. Billing
 * prorates a fixed fee by this ratio; the preview must use the same fraction so
 * it does not show a full-period amount for a partial line.
 */
function lineCoverageRatio(
  bundle: FixedLineRateInputBundle,
  period: InvoicedPeriod,
): number {
  if (!bundle.lineEnableProration) return 1;
  const covered = clippedCoverageWindow(bundle, period);
  const totalDays = daySpan(period.start, period.end);
  const coveredDays = Math.max(0, Math.min(totalDays, daySpan(covered.start, covered.end)));
  return totalDays > 0 && coveredDays > 0 ? coveredDays / totalDays : (coveredDays === 0 ? 0 : 1);
}

export function toCents(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'string' ? parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed) : null;
}

/** Products use the recurring product charge family even when their config says `bundle`. */
function isSeparatelyPricedMember(member: {
  pricing_basis?: string | null;
  item_kind?: string | null;
}): boolean {
  return member.pricing_basis === 'unit' || member.item_kind === 'product';
}

/** Replace the price row for one service + currency at the effective date. */
function withNewPrice(
  prices: FixedLineRateInputBundle['catalogPrices'],
  serviceId: string,
  currency: string,
  newRateCents: number,
  effectiveDate: string,
): FixedLineRateInputBundle['catalogPrices'] {
  // pg materialises the `date` column as a JS `Date`, so this must go through
  // `toCalendarDate`; `String(date).slice(0, 10)` yields e.g. "Thu Oct 01" and
  // never matches the calendar date, leaving the stale scheduled row in place.
  const target = toCalendarDate(effectiveDate);
  const retained = prices.filter(
    (price) =>
      !(
        price.service_id === serviceId &&
        price.currency_code === currency &&
        (toCalendarDate(price.effective_date ?? '1970-01-01') ?? '1970-01-01') === target
      ),
  );
  return [
    ...retained,
    {
      price_id: null,
      service_id: serviceId,
      currency_code: currency,
      rate: newRateCents,
      effective_date: effectiveDate,
    },
  ];
}

/**
 * Resolve a fixed line the way invoicing prices its members: the line override
 * and schedule apply to bundle members, while unit-priced members contribute
 * their own quantity × unit rate outside that bundle amount.
 */
function resolveInvoiceAlignedLineRate(
  bundle: FixedLineRateInputBundle,
  period: InvoicedPeriod,
  catalogPrices: FixedLineRateInputBundle['catalogPrices'],
): {
  rateCents: number | null;
  unresolvedServiceIds: string[];
  unresolvedUnitServiceIds: string[];
  catalogMemberRates: Map<string, ReturnType<typeof resolveMemberRate>>;
} {
  const bundleServices = bundle.planServices.filter((service) => !isSeparatelyPricedMember(service));
  const separateServices = bundle.planServices.filter(isSeparatelyPricedMember);
  // Products bill through their own charge family and are not inputs to the
  // fixed-service base rate used to decide whether a schedule overrides it.
  const fixedServiceMembers = bundle.planServices.filter((service) => service.item_kind !== 'product');

  const bundleResolution = bundleServices.length > 0
    ? resolveFixedLineRate(toResolverInput({ ...bundle, planServices: bundleServices, catalogPrices }, period))
    : null;
  // The fixed-charge calculator receives catalog prices independently of
  // configuration overrides. Resolve that catalog fallback separately so an
  // override that wins member-rate resolution does not hide a valid catalog
  // price from the invoice bundle-fee calculation.
  const catalogMemberRates = new Map(fixedServiceMembers.map((service) => [
    service.config_id,
    resolveMemberRate({
      period,
      currency: bundle.currency,
      revisions: [],
      catalogPrices,
      tenantDefaultCurrency: bundle.tenantDefaultCurrency,
    }, {
      ...service,
      service_base_rate: null,
      base_rate_provenance: 'inherited',
      configuration_custom_rate: null,
      service_line_custom_rate: null,
    }),
  ]));
  const invoiceBundleServices: FixedPlanServiceRow[] = bundleServices.map((service) => {
    const resolved = catalogMemberRates.get(service.config_id);
    const isCatalogRate = resolved?.source === 'catalog';
    const isLegacyCatalogRate = resolved?.source === 'catalog_legacy';
    const catalogRate = resolved && (isCatalogRate || isLegacyCatalogRate)
      ? resolved.rateCents
      : null;
    return {
      service_id: service.service_id,
      service_name: service.service_id,
      default_rate: isLegacyCatalogRate ? catalogRate : null,
      currency_rate: isCatalogRate ? catalogRate : null,
      tax_rate_id: null,
      config_id: service.config_id,
      service_quantity: service.service_quantity,
      configuration_quantity: service.configuration_quantity,
      service_base_rate: service.service_base_rate ?? null,
      base_rate_basis: service.base_rate_basis,
      pricing_basis: service.pricing_basis,
    };
  });
  // Use the invoice blocker decision itself. It checks stored member shares,
  // including a valid zero-cent share, before considering any schedule.
  const invoiceLineCustomRate = bundle.line.custom_rate == null
    ? undefined
    : Number(bundle.line.custom_rate);
  const unresolvedMemberBundleFee = bundleServices.length > 0 && isFixedLineUnpriceable(
    { custom_rate: invoiceLineCustomRate },
    { contract_line_type: 'Fixed', custom_rate: bundle.line.custom_rate },
    invoiceBundleServices,
  );
  const invoiceBundleFee = bundleServices.length > 0
    ? resolveFixedPlanLevelBaseRate({
        clientContractLine: { custom_rate: invoiceLineCustomRate },
        contractLineDetails: { contract_line_type: 'Fixed', custom_rate: bundle.line.custom_rate },
        planServices: invoiceBundleServices,
      })
    : 0;
  const invoiceBundleFeeCents = invoiceBundleFee === null ? null : Math.round(invoiceBundleFee * 100);
  const scheduleRate = bundleResolution?.line.source === 'pricing_schedule'
    ? bundleResolution.line.rateCents
    : null;
  const scheduleOverridesLine = scheduleRate !== null;
  // Billing validates that the base fee resolves before applying a schedule.
  // Once validated, an active schedule is the fee charged for this period.
  const bundleRate = bundleServices.length === 0
    ? 0
    : unresolvedMemberBundleFee
      ? null
      : scheduleOverridesLine
        ? bundleResolution?.line.rateCents ?? null
        : invoiceBundleFeeCents;
  const unresolvedBundleTotal = unresolvedMemberBundleFee || (bundleServices.length > 0 && bundleRate === null);
  const bundleOverrideApplies = bundleServices.length > 0 &&
    (bundleResolution?.line.source === 'line_override' || bundleResolution?.line.source === 'pricing_schedule');

  const separateResolution = separateServices.length > 0
    ? resolveFixedLineRate(toResolverInput({
        ...bundle,
        line: { ...bundle.line, custom_rate: null, rate_provenance: 'inherited' },
        planServices: separateServices,
        schedules: [],
        catalogPrices,
      }, period))
    : null;
  const separateRate = separateResolution?.line.rateCents ?? 0;

  // A line override or schedule supplies the covered bundle amount directly.
  // For derived and independently priced totals, invoice behavior differs by
  // member kind: unresolved products fail billing, while unresolved fixed
  // services are skipped when another bundle member supplies the fee. An
  // inherited bundle with no resolvable fee remains a line-level blocker even
  // when an independently priced member has a rate.
  const unresolvedUnitServiceIds = !separateResolution
    ? []
    : unresolvedUnitServiceMembers(separateResolution, separateServices, bundle.revisions, period);
  const unresolvedServiceIds = [
    ...(unresolvedBundleTotal && bundleResolution
      ? unresolvedMembers(bundleResolution, bundleServices, bundle.revisions, period)
      : []),
    ...(bundleOverrideApplies || !bundleResolution
      ? []
      : unresolvedProductMembers(bundleResolution, bundleServices, bundle.revisions, period)),
    ...(!separateResolution
      ? []
      : unresolvedProductMembers(separateResolution, separateServices, bundle.revisions, period)),
    ...unresolvedUnitServiceIds,
  ];

  if (unresolvedBundleTotal || unresolvedServiceIds.length > 0) {
    return {
      rateCents: null,
      unresolvedServiceIds: [...new Set(unresolvedServiceIds)],
      unresolvedUnitServiceIds: [...new Set(unresolvedUnitServiceIds)],
      catalogMemberRates,
    };
  }

  return {
    rateCents: (bundleRate ?? 0) + separateRate,
    unresolvedServiceIds: [],
    unresolvedUnitServiceIds: [],
    catalogMemberRates,
  };
}

function unresolvedMembers(
  resolution: ReturnType<typeof resolveFixedLineRate>,
  services: FixedLineRateInputBundle['planServices'],
  revisions: FixedLineRateInputBundle['revisions'],
  period: InvoicedPeriod,
): string[] {
  return services.flatMap((service) => {
    const rate = resolution.perService.get(service.config_id);
    const effectiveService = {
      ...service,
      configuration_quantity: resolveEffectiveMemberQuantity({ period, revisions }, service),
    };
    return rate && memberContributionCents(rate, effectiveService) !== null ? [] : [service.service_id];
  });
}

function unresolvedProductMembers(
  resolution: ReturnType<typeof resolveFixedLineRate>,
  services: FixedLineRateInputBundle['planServices'],
  revisions: FixedLineRateInputBundle['revisions'],
  period: InvoicedPeriod,
): string[] {
  return unresolvedMembers(
    resolution,
    services.filter((service) => service.item_kind === 'product'),
    revisions,
    period,
  );
}

/** Separately billed unit services block invoicing when a positive quantity has no rate. */
function unresolvedUnitServiceMembers(
  resolution: ReturnType<typeof resolveFixedLineRate>,
  services: FixedLineRateInputBundle['planServices'],
  revisions: FixedLineRateInputBundle['revisions'],
  period: InvoicedPeriod,
): string[] {
  return services.flatMap((service) => {
    if (
      service.pricing_basis !== 'unit' ||
      service.item_kind === 'product'
    ) {
      return [];
    }
    const quantity = resolveEffectiveMemberQuantity({ period, revisions }, service);
    const memberRate = resolution.perService.get(service.config_id);
    const rateCents = memberRate?.rateCents ?? null;
    // A pricebook-created default_rate mirror is provisional. Apply the same
    // provenance, quantity, and effective-rate rule as invoice pricing so a
    // priced sibling cannot make an imported unpriced seat look billable.
    const catalogPolicyRequiresRate = memberRate?.pricePolicy === 'catalog';
    const importedMirrorRequiresRate = isUnresolvedPriceBookUnitRate(
      quantity,
      rateCents,
      service.legacy_catalog_rate_eligible,
    );
    return (catalogPolicyRequiresRate && !isScheduledUnitRateValid(quantity, rateCents)) || importedMirrorRequiresRate
      ? [service.service_id]
      : [];
  });
}

/** Contract lines that use any of the services. */
export async function loadLineIdsForServices(
  trx: Knex | Knex.Transaction,
  tenant: string,
  serviceIds: string[],
): Promise<string[]> {
  if (serviceIds.length === 0) return [];
  const rows = await tenantDb(trx, tenant)
    .table('contract_line_services')
    .whereIn('service_id', serviceIds)
    .distinct('contract_line_id');
  return rows
    .map((row: { contract_line_id: string | null }) => row.contract_line_id)
    .filter((id): id is string => Boolean(id));
}

export async function previewCatalogPriceChanges(
  trx: Knex | Knex.Transaction,
  tenant: string,
  changes: CatalogPriceChange[],
  effectiveDate: string,
  options: PreviewCatalogPriceChangesOptions = {},
): Promise<CatalogPriceChangesPreview> {
  const db = tenantDb(trx, tenant);
  const period: InvoicedPeriod = { start: effectiveDate, end: addOneMonth(effectiveDate) };
  const mismatchReason = options.currencyMismatchReason ?? defaultCurrencyMismatchReason;

  const changedServiceIds = [...new Set(changes.map((change) => change.serviceId))];
  const lineIds = await loadLineIdsForServices(trx, tenant, changedServiceIds);
  const bundles = await loadFixedLineRateInputs(trx, tenant, lineIds);
  const periodRows = lineIds.length > 0
    ? await db.table('recurring_service_periods as rsp')
      .leftJoin('invoices as inv', function joinInvoice() {
        this.on('inv.invoice_id', '=', 'rsp.invoice_id').andOn('inv.tenant', '=', 'rsp.tenant');
      })
      .whereIn('rsp.obligation_id', lineIds)
      .whereIn('rsp.charge_family', ['fixed', 'product', 'license', 'hourly', 'usage'])
      .whereNotIn('rsp.lifecycle_state', ['superseded', 'archived', 'skipped'])
      .where('rsp.service_period_end', '>', effectiveDate)
      .orderBy('rsp.service_period_start', 'asc')
      .select(
        'rsp.obligation_id',
        'rsp.cadence_owner',
        'rsp.source_rule_version',
        'rsp.source_run_key',
        'rsp.timing_metadata',
        'rsp.service_period_start',
        'rsp.service_period_end',
        'inv.client_id as invoice_client_id',
      )
    : [];
  const materializedPeriodsByLine = new Map<string, MaterializedServicePeriodRow[]>();
  for (const row of periodRows as Array<Record<string, any>>) {
    const id = String(row.obligation_id);
    const periods = materializedPeriodsByLine.get(id) ?? [];
    periods.push({
      start: toCalendarDate(row.service_period_start) ?? String(row.service_period_start).slice(0, 10),
      end: toCalendarDate(row.service_period_end) ?? String(row.service_period_end).slice(0, 10),
      cadenceOwner: row.cadence_owner ? String(row.cadence_owner) : null,
      sourceRuleVersion: row.source_rule_version ? String(row.source_rule_version) : null,
      sourceRunKey: row.source_run_key ? String(row.source_run_key) : null,
      invoiceClientId: row.invoice_client_id ? String(row.invoice_client_id) : null,
      timingMetadataClientId: clientIdFromTimingMetadata(row.timing_metadata),
    });
    materializedPeriodsByLine.set(id, periods);
  }
  for (const periods of materializedPeriodsByLine.values()) periods.sort((a, b) => a.start.localeCompare(b.start));

  const clientIds = [
    ...new Set(
      [...bundles.values()]
        .flatMap((bundle) => [bundle.clientId, ...bundle.assignments.map((assignment) => assignment.clientId)])
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const clientRows = clientIds.length > 0
    ? await db.table('clients').whereIn('client_id', clientIds).select('client_id', 'client_name')
    : [];
  const clientNameById = new Map(
    (clientRows as Array<{ client_id: string; client_name: string }>).map((row) => [String(row.client_id), row.client_name]),
  );

  let serviceNameById: Map<string, string> | null = null;
  const serviceNames = async (ids: string[]): Promise<string[]> => {
    if (!serviceNameById) {
      const rows = await db.table('service_catalog').whereIn('service_id', ids).select('service_id', 'service_name');
      serviceNameById = new Map(
        (rows as Array<{ service_id: string; service_name: string }>).map((row) => [String(row.service_id), row.service_name]),
      );
    } else {
      const missingIds = ids.filter((id) => !serviceNameById!.has(id));
      if (missingIds.length > 0) {
        const rows = await db.table('service_catalog').whereIn('service_id', missingIds).select('service_id', 'service_name');
        for (const row of rows as Array<{ service_id: string; service_name: string }>) {
          serviceNameById.set(String(row.service_id), row.service_name);
        }
      }
    }
    return ids.map((id) => serviceNameById!.get(id) ?? id);
  };

  const willChange: CatalogPriceChangePreviewRow[] = [];
  const custom: CatalogPriceChangePreviewRow[] = [];
  const unreviewed: CatalogPriceChangePreviewRow[] = [];
  const excluded: CatalogPriceChangePreviewRow[] = [];
  const totalMonthlyDeltaByCurrency: Record<string, number> = {};

  // One preview row per active client assignment. A contract may serve several
  // clients with different billing anchors, so each assignment's own first
  // unbilled period is priced and totalled rather than reusing one assignment's
  // cadence and date bounds for all of them.
  const todayIso = new Date().toISOString().slice(0, 10);
  const withAssignments = (base: FixedLineRateInputBundle): FixedLineRateInputBundle[] => {
    const active = base.assignments.filter((assignment) => assignment.isActive);
    if (base.assignments.length === 0 || active.length === 0) return [base];
    return active.map((assignment) => {
      const endDates = [base.contractEndDate, assignment.endDate]
        .filter((value): value is string => Boolean(value))
        .sort();
      const effectiveEnd = endDates[0] ?? null;
      return {
        ...base,
        clientId: assignment.clientId,
        assignmentStartDate: assignment.startDate,
        assignmentEndDate: effectiveEnd,
        assignmentExists: true,
        assignmentIsActive: true,
        contractIsActive: base.contractRecordActive,
        contractHasEnded: effectiveEnd !== null && effectiveEnd < todayIso,
        clientBillingCycle: assignment.billingCycle,
        clientBillingCycleAnchors: assignment.billingCycleAnchors,
      };
    });
  };

  for (const bundle of [...bundles.values()]
    .sort((a, b) => a.contractLineId.localeCompare(b.contractLineId))
    .flatMap(withAssignments)) {
    const hasMultipleActiveAssignments = bundle.assignments.filter((assignment) => assignment.isActive).length > 1;
    const rawGenerated = candidateServicePeriods(bundle, tenant, effectiveDate);
    const generatedKeys = new Set(rawGenerated.map((candidate) => `${candidate.start}/${candidate.end}`));
    const eligibleMaterialized: InvoicedPeriod[] = (materializedPeriodsByLine.get(bundle.contractLineId) ?? [])
      .filter((candidate) => materializedPeriodBelongsToBundle(candidate, bundle, hasMultipleActiveAssignments, generatedKeys))
      .filter((candidate) => candidate.end > effectiveDate)
      .filter((candidate) => !bundle.assignmentStartDate || candidate.end > bundle.assignmentStartDate)
      .filter((candidate) => !bundle.assignmentEndDate || candidate.start < bundle.assignmentEndDate)
      .filter((candidate) => {
        const covered = clippedCoverageWindow(bundle, candidate);
        return covered.end > covered.start && covered.start >= effectiveDate;
      })
      .map(({ start, end }) => ({ start, end }));
    const materializedKeys = new Set(eligibleMaterialized.map((candidate) => `${candidate.start}/${candidate.end}`));
    const generated = rawGenerated
      .filter((candidate) => !materializedKeys.has(`${candidate.start}/${candidate.end}`));
    const candidates = [...eligibleMaterialized, ...generated]
      .sort((a, b) => a.start.localeCompare(b.start))
      // A line's own effective dates bound which periods it affects. A period
      // that starts after the line ends contributes nothing; a period that
      // overlaps the line's start is prorated below.
      .filter((candidate) => !bundle.lineEndDate || candidate.start < bundle.lineEndDate)
      .filter((candidate) => !bundle.lineStartDate || candidate.end > bundle.lineStartDate);
    let periodForLine: InvoicedPeriod | undefined;
    const skippedInvoicedPeriods: InvoicedPeriod[] = [];
    for (const candidate of candidates) {
      if (await isPeriodAlreadyInvoiced(trx, tenant, bundle.contractLineId, candidate, bundle.clientId)) {
        skippedInvoicedPeriods.push(clippedCoverageWindow(bundle, candidate));
      } else {
        periodForLine = candidate;
        break;
      }
    }
    const stored = toCents(bundle.line.custom_rate);
    const provenance = normalizeProvenance(bundle.line.rate_provenance, stored);
    const lineServiceIds = changedServiceIds.filter((id) => bundle.serviceIds.includes(id));
    const applicable = changes.filter(
      (change) => bundle.serviceIds.includes(change.serviceId) && change.currency === bundle.currency,
    );
    // Report the active part of the period, clipped to the line and assignment
    // bounds, so the preview window matches the invoice charge detail.
    const coverageWindow = clippedCoverageWindow(
      bundle,
      periodForLine ?? { start: effectiveDate, end: addOneMonth(effectiveDate) },
    );
    const baseRow = {
      contractLineId: bundle.contractLineId,
      contractLineName: bundle.contractLineName,
      contractId: bundle.contractId,
      contractName: bundle.contractName,
      clientId: bundle.clientId,
      clientName: bundle.clientId ? clientNameById.get(bundle.clientId) ?? null : null,
      currency: bundle.currency,
      provenance,
      pricingBasis: 'custom' as const,
      servicePeriodStart: coverageWindow.start,
      servicePeriodEnd: coverageWindow.end,
      ...(skippedInvoicedPeriods.length > 0 ? { skippedInvoicedPeriods } : {}),
      serviceIds: applicable.length > 0 ? [...new Set(applicable.map((change) => change.serviceId))] : lineServiceIds,
    };
    const exclude = (reason: string, currentRateCents: number | null = null, newRateCents: number | null = null) => excluded.push({
      ...baseRow,
      pricingBasis: 'excluded',
      currentRateCents,
      newRateCents,
      deltaCents: currentRateCents === null || newRateCents === null ? null : newRateCents - currentRateCents,
      reason,
    });

    if (!bundle.currency) {
      exclude('No contract currency or tenant default currency is configured.');
      continue;
    }
    // Older contracts may have invoice history without a persisted recurring
    // service-period row. Keep the invoice guard useful for those rows by
    // checking the requested effective-date window before reporting that no
    // future period is available.
    if (!periodForLine) {
      const hasInvoicedEligiblePeriod = candidates.length > 0;
      exclude(hasInvoicedEligiblePeriod
        ? `The service period beginning ${candidates[0].start} is already invoiced and no later unbilled period is available before the assignment end date.`
        : 'No future service period can be derived from this contract schedule.');
      continue;
    }
    if (!bundle.contractIsActive || bundle.contractHasEnded || !bundle.assignmentExists || !bundle.assignmentIsActive || !bundle.lineIsActive) {
      exclude('Contract is inactive or has ended.');
      continue;
    }
    if (applicable.length === 0) {
      exclude(mismatchReason(bundle.currency, await serviceNames(lineServiceIds)));
      continue;
    }

    const resolverInput = toResolverInput(bundle, coverageWindow);
    const current = resolveFixedLineRate(resolverInput);
    const bundleServices = bundle.planServices.filter((member) => !isSeparatelyPricedMember(member));
    const separateServices = bundle.planServices.filter(isSeparatelyPricedMember);
    // A line override or active schedule supplies the bundle amount, but unit
    // and product members remain independently priced by billing and can still
    // depend on the tenant currency setting. For an inherited bundle, inspect
    // every member that remains part of the resolved line total.
    const bundleOverrideApplies = bundleServices.length > 0 &&
      (current.line.source === 'line_override' || current.line.source === 'pricing_schedule');
    // Resolve old and proposed prices independently. A legacy amount with no
    // resolvable currency may be unknown before publication while the new,
    // explicitly tagged row is billable in the contract currency.
    const catalogPrices = applicable.reduce(
      (prices, change) => withNewPrice(prices, change.serviceId, change.currency, change.newRateCents, effectiveDate),
      bundle.catalogPrices,
    );
    const isHourly = bundle.contractLineType.toLowerCase() === 'hourly';
    const isUsage = bundle.contractLineType.toLowerCase() === 'usage';
    if (isHourly || isUsage) {
      // Hourly and usage invoices resolve their own line/config rates; the
      // fixed-config base_rate and fixed-line override are not part of either
      // charge path. Clear those inputs before asking the shared member
      // resolver whether the catalog rate is the fallback source.
      const meteredBundle = {
        ...bundle,
        line: { ...bundle.line, custom_rate: null, rate_provenance: 'inherited' as const },
        planServices: bundle.planServices.map((member) => ({
          ...member,
          service_base_rate: null,
          base_rate_provenance: 'inherited' as const,
          pricing_basis: null,
        })),
      };
      const currentMetered = resolveFixedLineRate(toResolverInput(meteredBundle, coverageWindow));
      const rateImpacts = applicable.flatMap((change) => {
        const member = meteredBundle.planServices.find((candidate) => candidate.service_id === change.serviceId);
        if (!member) return [];
        const userTypeRates = isHourly ? member.user_type_rates ?? [] : [];
        const tierRates = isUsage && member.usage_tiered === true ? member.usage_tiers ?? [] : [];
        const configuredRate = isHourly
          ? resolveHourlyServiceRate(member.hourly_rate, member.configuration_custom_rate) ?? null
          : Number(member.configuration_custom_rate) > 0 ? Number(member.configuration_custom_rate) : null;
        const configuredOverride = configuredRate !== null || tierRates.length > 0;
        if (configuredOverride) {
          return [{
            serviceId: change.serviceId,
            rateUnit: isHourly ? 'hour' as const : 'unit' as const,
            currentRateCents: configuredRate,
            newRateCents: configuredRate,
            rateSource: tierRates.length > 0 ? 'configured usage tiers' : 'contract override',
            ...(userTypeRates.length > 0 ? { userTypeRates } : {}),
            ...(tierRates.length > 0 ? { tierRates } : {}),
          }];
        }
        const currentMember = currentMetered.perService.get(member.config_id);
        const changedCatalog = withNewPrice(meteredBundle.catalogPrices, change.serviceId, change.currency, change.newRateCents, effectiveDate);
        const proposed = resolveFixedLineRate(toResolverInput({ ...meteredBundle, catalogPrices: changedCatalog }, coverageWindow));
        const nextMember = proposed.perService.get(member.config_id);
        const catalogDependent = ['catalog', 'catalog_legacy'].includes(String(currentMember?.source))
          || ['catalog', 'catalog_legacy'].includes(String(nextMember?.source));
        if (!catalogDependent) return [];
        const oldRate = currentMember?.rateCents ?? null;
        const newRate = nextMember?.rateCents ?? null;
        if (oldRate === newRate) return [];
        return [{
          serviceId: change.serviceId,
          rateUnit: isHourly ? 'hour' as const : 'unit' as const,
          currentRateCents: oldRate,
          newRateCents: newRate,
          rateSource: 'catalog rate',
          ...(userTypeRates.length > 0 ? { userTypeRates } : {}),
        }];
      });
      const catalogRateImpacts = rateImpacts.filter((impact) => impact.rateSource === 'catalog rate');
      if (catalogRateImpacts.length === 0) {
        custom.push({ ...baseRow, pricingBasis: rateImpacts.some((impact) => impact.rateSource === 'contract override' || impact.rateSource === 'configured usage tiers') ? 'override' : 'custom', currentRateCents: null, newRateCents: null, deltaCents: null, rateImpacts, reason: isUsage
          ? 'Usage pricing is fixed by a contract override or configured rate tiers.'
          : 'Hourly pricing is fixed by contract terms for this service period.' });
      } else {
        const affectedNames = await serviceNames(rateImpacts.map((impact) => impact.serviceId));
        const impact = {
          ...baseRow,
          pricingBasis: 'catalog' as const,
          currentRateCents: null,
          newRateCents: null,
          deltaCents: null,
          rateImpacts,
          reason: `${isHourly ? 'Hourly' : 'Usage'} rate impact for ${affectedNames.join(', ')}. No invoice amount is estimated because activity quantities are applied during invoice generation. Service period: ${coverageWindow.start} through ${coverageWindow.end}.`,
        };
        willChange.push(impact);
      }
      continue;
    }
    const currentResolution = resolveInvoiceAlignedLineRate(bundle, coverageWindow, bundle.catalogPrices);
    const newResolution = resolveInvoiceAlignedLineRate(bundle, coverageWindow, catalogPrices);
    if (currentResolution.rateCents === null || newResolution.rateCents === null) {
      if (currentResolution.rateCents === null && newResolution.rateCents !== null) {
        // The proposal supplies the first resolvable catalog rate. This is a
        // catalog change: show the new amount, leave the unknown prior amount
        // blank, and do not pretend the line is merely "unreviewed".
        const coverage = lineCoverageRatio(bundle, periodForLine);
        willChange.push({
          ...baseRow,
          pricingBasis: 'catalog',
          provenance: provenance === 'custom' ? 'custom' : 'inherited',
          currentRateCents: null,
          newRateCents: Math.round(newResolution.rateCents * coverage),
          deltaCents: null,
          reason: 'The first usable catalog amount is shown; the prior amount is unknown, so the change is not estimated.',
        });
        continue;
      }
      const unresolvedServiceIds = [...new Set([
        ...currentResolution.unresolvedServiceIds,
        ...newResolution.unresolvedServiceIds,
      ])];
      const itemNames = await serviceNames(unresolvedServiceIds);
      const unresolvedUnitServiceIds = [...new Set([
        ...currentResolution.unresolvedUnitServiceIds,
        ...newResolution.unresolvedUnitServiceIds,
      ])];
      const unitServiceNames = await serviceNames(unresolvedUnitServiceIds);
      const invalidUnitServiceNames = unresolvedUnitServiceIds.flatMap((serviceId) => {
        const service = bundle.planServices.find((member) => member.service_id === serviceId);
        if (!service) return [];
        const rates = [currentResolution, newResolution].map(
          (resolution) => resolution.catalogMemberRates.get(service.config_id)?.rateCents ?? null,
        );
        const invalidRate = rates.find((rate): rate is number => rate !== null && rate < 0);
        return invalidRate === undefined
          ? []
          : [`${serviceNameById?.get(serviceId) ?? serviceId} has an invalid ${bundle.currency} unit price (${formatCurrencyFromMinorUnits(invalidRate, undefined, bundle.currency)})`];
      });
      const hasUnresolvedUnitService = unitServiceNames.length > 0;
      const unresolvedPricing = hasUnresolvedUnitService
        ? invalidUnitServiceNames.length > 0
          ? invalidUnitServiceNames.join(', ')
          : `${unitServiceNames.join(', ')} has no ${bundle.currency} unit price`
        : itemNames.length > 0
        ? `pricing is unresolved for ${itemNames.join(', ')}`
        : 'the fixed bundle fee is unresolved';
      exclude(
        `Cannot estimate this line because ${unresolvedPricing}${hasUnresolvedUnitService ? '' : ` in ${bundle.currency}`}.`,
        currentResolution.rateCents,
        newResolution.rateCents,
      );
      continue;
    }
    const coverageRatio = lineCoverageRatio(bundle, periodForLine);
    const currentRateCents = Math.round(currentResolution.rateCents * coverageRatio);
    const newRateCents = Math.round(newResolution.rateCents * coverageRatio);

    const row: CatalogPriceChangePreviewRow = {
      ...baseRow,
      currentRateCents,
      newRateCents,
      deltaCents: (newRateCents ?? 0) - (currentRateCents ?? 0),
      reason: null,
    };

    // The proposal changes only catalog inputs. A nonzero before/after invoice
    // total is therefore the authoritative classification signal, including
    // catalog changes that affect a schedule's fixed-service base. A member
    // whose current or proposed rate resolves from the catalog keeps the line
    // catalog-following even when two changes offset to a zero delta.
    const changedServiceSet = new Set(applicable.map((change) => change.serviceId));
    const catalogMember = (configId: string) => {
      // Use the member's actual billed source for the current side. The
      // invoice-aligned catalog fallback on the proposed side is a policy
      // signal only: it is computed with overrides cleared, so it must not
      // make an override-ruled member look catalog-following.
      const currentMember = current.perService.get(configId);
      const nextCatalogMember = newResolution.catalogMemberRates.get(configId);
      return currentMember?.pricePolicy === 'catalog'
        || nextCatalogMember?.pricePolicy === 'catalog'
        || ['catalog', 'catalog_legacy'].includes(String(currentMember?.source));
    };
    const catalogDependent = bundle.planServices.some((member) => {
      if (!changedServiceSet.has(member.service_id)) return false;
      if (bundleOverrideApplies && !isSeparatelyPricedMember(member)) return false;
      if (isSeparatelyPricedMember(member) && resolveEffectiveMemberQuantity(resolverInput, member) === 0) return false;
      return catalogMember(member.config_id);
    });
    const pricingBasis: CatalogPriceChangePreviewRow['pricingBasis'] = bundleOverrideApplies
      ? (current.line.source === 'pricing_schedule' ? 'schedule' : 'override')
      : catalogDependent
        ? 'catalog'
        : provenance === 'unreviewed' ? 'unreviewed' : 'custom';
    if (row.deltaCents !== 0 || catalogDependent) {
      willChange.push({ ...row, pricingBasis });
      totalMonthlyDeltaByCurrency[bundle.currency] = (totalMonthlyDeltaByCurrency[bundle.currency] ?? 0)
        + monthlyEquivalentCents(
          row.deltaCents ?? 0,
          bundle.cadenceOwner === 'client' ? bundle.clientBillingCycle : bundle.billingFrequency,
        );
    } else if (provenance === 'unreviewed') {
      unreviewed.push({ ...row, provenance: 'unreviewed', pricingBasis });
    } else {
      custom.push({ ...row, provenance: 'custom', pricingBasis, reason: row.deltaCents === 0 ? 'The catalog change does not change the resolved line total for this service period.' : null });
    }
  }

  return { effectiveDate, period, willChange, custom, unreviewed, excluded, totalMonthlyDeltaByCurrency };
}
