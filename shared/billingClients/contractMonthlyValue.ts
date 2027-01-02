import type { Knex } from 'knex';
import { allocateByLargestRemainder, evaluateContractInvoiceAdjustments, type AutomaticDiscountPolicy, type DiscountScope, type InvoiceAdjustmentCharge } from './contractInvoiceAdjustments';
import { loadContractValuationPeriods, valuationDateOnly, valuationDay, type ValuationAssignment } from './contractValuationPeriods';
import { buildInvoiceProfileScope, resolveRecurringLineLandingProfile } from './invoiceProfileScope';
import { tenantDb } from '@alga-psa/db';
import { effectiveBillingCadence } from './clientCadenceFrequencyRule';
import { loadLineCycleOverrides } from './billingProfileCadence';
import { loadPrepaidBlockPriceTerms, tryResolvePrepaidBlockPrice } from './prepaidBlockPrice';
import { toCalendarDateString } from '@alga-psa/core';
import { fixedMemberContributionCents, fixedRateBasisOf } from './fixedMemberRate';
import {
  resolveMemberRate,
  selectActivePricingSchedule,
  selectEffectiveServicePrice,
  type PricingScheduleRateRow,
  type UnitPricingRevisionRateRow,
  type ServicePriceRateRow,
} from './resolveFixedLineRate';
import {
  normalizeToMonthlyCents,
  productMembersRecurringTotalCents,
  resolveEffectiveLineRate,
  type FixedLineMemberInput,
} from './recurringMemberRate';
import {
  selectLatestApplicableRevision,
  toRecurringUnitRevisionCandidate,
  type RecurringUnitRevisionCandidate,
} from './recurringUnitPricing';

export interface ContractMonthlyValue {
  clientContractId: string;
  /**
   * Fixed recurring value only, in minor currency units, normalized to a
   * monthly cadence. Usage lines bill recorded usage and contribute variable
   * revenue that cannot be stated as a fixed monthly amount, so they are
   * excluded here and flagged via
   * {@link ContractMonthlyValue.hasVariableUsage} instead of silently
   * reporting zero.
   */
  monthlyValueCents: number;
  currencyCode: string;
  /** True when the contract has usage-billed lines with variable, record-driven revenue. */
  hasVariableUsage: boolean;
}

export interface CurrencyAmount {
  currencyCode: string;
  totalCents: number;
}

// Cadence normalization is shared with the client-side wizard total; it lives
// in the pure recurringMemberRate module and is re-exported for existing callers.
export { normalizeToMonthlyCents };

/**
 * Currency-safe aggregation: minor units are summed per currency and never
 * across currencies — a CAD cent plus a USD cent is not a number in any
 * currency, so no single cross-currency grand total exists here by design.
 */
export function aggregateCentsByCurrency(
  items: Iterable<{ currencyCode: string; amountCents: number }>,
): CurrencyAmount[] {
  const totals = new Map<string, number>();
  for (const item of items) {
    totals.set(item.currencyCode, (totals.get(item.currencyCode) ?? 0) + item.amountCents);
  }
  return Array.from(totals.entries())
    .map(([currencyCode, totalCents]) => ({ currencyCode, totalCents }))
    .sort((a, b) => a.currencyCode.localeCompare(b.currencyCode));
}

interface FixedMemberValuationRow {
  contract_line_id: string;
  service_id: string;
  config_id: string;
  quantity: number | string | null;
  custom_rate: number | string | null;
  /** `contract_line_services.custom_rate` — the legacy service-line override. */
  service_line_custom_rate?: number | string | null;
  base_rate: number | string | null;
  /** What `base_rate` means ('per_unit' or 'share'); see fixedMemberRate.ts. */
  base_rate_basis?: string | null;
  pricing_basis: string | null;
  /** Catalog rate (minor units) — the engine's last fallback for a member with no configured rate. */
  default_rate: number | string | null;
  /** `service_catalog.item_kind`; `product` marks the recurring product path. */
  item_kind?: string | null;
}

// LEVERAGE: pattern unit-priced-fixed-service — twin of
// computeFixedCharges.isUnitPricedFixedService; the predicate should live in
// one shared layer both the engine and this valuation import.
/**
 * Pricing basis is per SERVICE, matching the billing engine: only members
 * explicitly opted into 'unit' are valued as quantity × unit rate; NULL and
 * 'bundle' members keep the fixed-bundle valuation. Must match the engine's
 * predicate exactly or valuation and invoicing drift apart.
 */
function isUnitPricedMember(member: { pricing_basis: string | null }): boolean {
  return member.pricing_basis === 'unit';
}

const toCents = (value: number | string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'string' ? parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * `discounts.scope` — the base a configured discount reduces. Mirrors
 * `DiscountScope` in the shared invoice evaluator; the values are pinned by the
 * `discounts_scope_check` constraint.
 */
export type RecurringDiscountScope = DiscountScope;

/**
 * Same rule as the engine's `resolveDiscountScope`: an unknown or missing scope
 * is a legacy unversioned discount, which keeps its invoice-wide base — the
 * contract-line link stays an eligibility trigger, never an implicit narrowing.
 */
export const resolveRecurringDiscountScope = (scope: string | null | undefined): RecurringDiscountScope =>
  scope === 'contract' || scope === 'line' || scope === 'service' || scope === 'item'
    ? scope
    : 'invoice';

/**
 * One recurring contract discount as the valuation reads it: a `discounts` row
 * attached either to a contract line (`contract_line_discounts`) or to the
 * client-contract assignment (`contract_discount_assignments`).
 */
interface RecurringDiscountRow {
  discountId: string;
  effectivePeriod: { start: string; end: string };
  /** Legacy definitions have invoice-window eligibility, not charge windows. */
  hasExplicitScope: boolean;
  /** Only legacy line attachments are unrestricted across assignments. */
  legacyInvoiceWide: boolean;
  serviceId: string | null;
  priority: number | null;
  clientContractId: string;
  /** Null for an assignment-attached (contract-wide) discount. */
  contractLineId: string | null;
  /**
   * Configured scope, which decides the base the engine reduces. The
   * attachment only decides eligibility: either attachment can carry any
   * scope (the Contract Discounts dialog offers both independently), and a
   * legacy row with no scope keeps its invoice-wide base.
   */
  scope: RecurringDiscountScope;
  discountType: 'percentage' | 'fixed';
  /** `discounts.value`: a fraction for percentage, decimal currency for fixed. */
  value: number;
}

export interface ContractFixedMonthlyValue {
  contractId: string;
  /** Fixed recurring value in minor units, cadence-normalized to monthly. */
  monthlyValueCents: number;
  /** True when the contract has usage-billed lines with variable, record-driven revenue. */
  hasVariableUsage: boolean;
  /**
   * True when a line carries a cadence-mode Prepaid Block, whose block fee is
   * part of `monthlyValueCents` (an advance fee every billing period).
   */
  hasCadencePrepaidBlock: boolean;
  /**
   * Recurring amount of one billing period of each non-Usage line, in the
   * cadence the engine bills it on — the client's billing cycle for a
   * client-cadence line, the line's own frequency otherwise (what a line header
   * printed next to that cadence should show), gross of discounts. Discounts
   * settle as separate items. Same numbers the monthly value is built from.
   */
  linePeriodCentsByLine: Map<string, number>;
}

interface ContractValuation {
  byContract: Map<string, ContractFixedMonthlyValue>;
  /**
   * Net monthly value per client-contract assignment, including its allocation
   * of any legacy invoice-wide recurring discounts.
   */
  monthlyValueCentsByAssignment: Map<string, number>;
}

interface DiscountValuationAssignment extends ValuationAssignment {
  billingProfileId?: string | null;
}

/**
 * Canonical per-contract fixed monthly valuation shared by the contract
 * overview, contract reports, the report summary, and renewal/expiration
 * reporting.
 *
 * Semantics (plan: contract-quantity-and-usage-semantics R7):
 *  - Active lines only: the engine bills none of the inactive ones.
 *  - A Fixed line's bundle fee is what the engine would bill for the period
 *    containing `asOfDate`: the active `contract_pricing_schedules` rate
 *    (selected by the shared resolver, never a second copy of the chain), else
 *    the line rate, else the value derived from the members.
 *  - Explicitly unit-priced Fixed lines ("recurring seats/units") are valued as
 *    Σ quantity × unit rate over their members, honoring the latest
 *    contract_line_unit_pricing_revisions row effective at/before `asOfDate`.
 *    Future-dated revisions are scheduled values and are excluded; superseded
 *    revisions (an earlier effective date) are ignored. Zero quantity is zero.
 *  - Every other non-Usage line keeps its existing line-level custom_rate
 *    valuation (minor units) — fixed bundles stay bundle-priced.
 *  - Usage lines are record-driven variable revenue: excluded from the fixed
 *    amount and surfaced through hasVariableUsage, never encoded as zero.
 *  - Each line is normalized to a monthly cadence via the frequency it is
 *    actually billed on: the owning client's billing_cycle for a
 *    cadence_owner='client' line (the engine never reads the line's own
 *    frequency there), else its billing_frequency.
 *  - Active recurring contract discounts are netted, each against the base its
 *    `discounts.scope` gives it on the invoice; a scope that reduces no
 *    recurring charge reduces nothing here either
 *    (see {@link loadRecurringDiscountRows}).
 *  - `asOfByLine` prices the listed lines (revisions, catalog prices, pricing
 *    schedules) at their own date, e.g. a line's first billing date. Whether an
 *    assignment is active and which discounts apply stay on `asOfDate`.
 */
export async function getContractMonthlyFixedValuesByContract(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractIds: string[],
  asOfDate?: string,
  asOfByLine?: ReadonlyMap<string, string>,
): Promise<Map<string, ContractFixedMonthlyValue>> {
  return (await computeContractValuations(conn, tenant, contractIds, asOfDate, asOfByLine)).byContract;
}

async function computeContractValuations(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractIds: string[],
  asOfDate?: string,
  asOfByLine?: ReadonlyMap<string, string>,
): Promise<ContractValuation> {
  if (contractIds.length === 0) {
    return { byContract: new Map(), monthlyValueCentsByAssignment: new Map() };
  }

  const asOf = asOfDate ?? new Date().toISOString().slice(0, 10);
  const priceDateOf = (lineId: string): string => asOfByLine?.get(lineId) ?? asOf;
  const db = tenantDb(conn, tenant);
  const requestedContractIds = contractIds;
  const discountRows = await loadRecurringDiscountRows(db, contractIds);
  // A legacy invoice-wide discount can originate on a sibling contract. Load
  // its recurring base even for a single-contract overview, then return only
  // requested contracts. Otherwise the report and overview would disagree.
  contractIds = [...new Set([...contractIds, ...discountRows.assignments.map((row) => row.contractId)])];

  // `cadence_owner` and the owning client's cycle decide the cadence a line is
  // actually billed on: a client-cadence line bills its rate once per CLIENT
  // billing period whatever its stored `billing_frequency` says, so that is the
  // frequency this valuation normalizes by. Without it a legacy "quarterly"
  // line on a monthly client reported a third of what it invoices.
  const lineQuery = db.table('contract_lines as cln');
  db.tenantJoin(lineQuery, 'contracts as ctr', 'ctr.contract_id', 'cln.contract_id', { type: 'left' });
  db.tenantJoin(lineQuery, 'clients as cl_owner', 'cl_owner.client_id', 'ctr.owner_client_id', { type: 'left' });
  const lines = (await lineQuery
    .whereIn('cln.contract_id', contractIds)
    .where('cln.is_active', true)
    .select(
      'cln.contract_line_id',
      'cln.contract_id',
      'cln.contract_line_type',
      'cln.billing_frequency',
      'cln.cadence_owner',
      'cln.custom_rate',
      { owner_client_billing_cycle: 'cl_owner.billing_cycle' },
      'cln.start_date',
      'cln.end_date',
      'cln.billing_profile_id',
    )) as Array<{
      contract_line_id: string;
      contract_id: string;
      contract_line_type: string | null;
      billing_frequency: string | null;
      cadence_owner: string | null;
      custom_rate: number | string | null;
      owner_client_billing_cycle: string | null;
      start_date?: string | Date | null;
      end_date?: string | Date | null;
      billing_profile_id?: string | null;
    }>;
  const cycleOverrides = await loadLineCycleOverrides(conn, tenant, {
    contractLineIds: lines.map((line) => line.contract_line_id),
  });

  const fixedLineIds = lines
    .filter((line) => line.contract_line_type === 'Fixed')
    .map((line) => line.contract_line_id);

  // Pricing schedules, in the shape the shared resolver reads (same columns as
  // the engine's loader and the deferred-revenue report). The engine applies an
  // active schedule ahead of the line rate, so a valuation that never loaded
  // them understated every contract carrying a scheduled rate.
  const schedulesByContract = new Map<string, PricingScheduleRateRow[]>();
  const scheduleRows = (await db.table('contract_pricing_schedules')
    .whereIn('contract_id', contractIds)
    .select(
      'schedule_id',
      'contract_id',
      'contract_line_id',
      'effective_date',
      'end_date',
      'custom_rate',
    )) as Array<PricingScheduleRateRow & { contract_id: string }>;
  for (const row of scheduleRows) {
    const contractSchedules = schedulesByContract.get(row.contract_id) ?? [];
    // pg DATE values are local-midnight Dates; preserve their stored day
    // before the shared selector interprets them as instants, exactly as the
    // engine's loader does (`loadFixedLineRateInputs`).
    contractSchedules.push({
      ...row,
      effective_date: toCalendarDateString(row.effective_date)!,
      end_date: toCalendarDateString(row.end_date),
    });
    schedulesByContract.set(row.contract_id, contractSchedules);
  }

  const discountedContracts = new Set(discountRows.assignments
    .filter((assignment) => discountRows.rows.some((row) => row.clientContractId === assignment.clientContractId))
    .map((assignment) => assignment.contractId));
  const { servicePeriods: periods, invoicePeriods } = await loadContractValuationPeriods(conn, tenant,
    lines.filter((line) => (line.contract_line_type === 'Fixed' && schedulesByContract.has(line.contract_id))
      || (line.contract_line_type !== 'Usage' && discountedContracts.has(line.contract_id))),
    discountRows.assignments, asOf);
  // Schedule selection reads coverage at the line's price date; discount
  // coverage above stays on the contract date.
  const schedulePeriods = new Map(periods);
  const repriced = lines.filter((line) => line.contract_line_type === 'Fixed'
    && schedulesByContract.has(line.contract_id) && priceDateOf(line.contract_line_id) !== asOf);
  for (const date of new Set(repriced.map((line) => priceDateOf(line.contract_line_id)))) {
    const { servicePeriods } = await loadContractValuationPeriods(conn, tenant,
      repriced.filter((line) => priceDateOf(line.contract_line_id) === date), discountRows.assignments, date);
    for (const [key, period] of servicePeriods) schedulePeriods.set(key, period);
  }
  let currentAssignmentId = '';
  // Invoice persistence keeps product and prepaid service IDs but groups fixed
  // services into a serviceless parent. Preserve that distinction for scope.
  let serviceCentsByLine = new Map<string, Map<string, number>>();
  const addServiceComponent = (lineId: string, serviceId: string, cents: number) => {
    const services = serviceCentsByLine.get(lineId) ?? new Map<string, number>();
    services.set(serviceId, (services.get(serviceId) ?? 0) + cents);
    serviceCentsByLine.set(lineId, services);
  };

  const membersByLine = new Map<string, FixedMemberValuationRow[]>();
  if (fixedLineIds.length > 0) {
    const memberQuery = db.table('contract_line_service_configuration as clsc')
      .where('clsc.configuration_type', 'Fixed')
      .whereIn('clsc.contract_line_id', fixedLineIds)
      .select(
        'clsc.contract_line_id',
        'clsc.service_id',
        'clsc.config_id',
        'clsc.quantity',
        'clsc.custom_rate',
        'fc.base_rate',
        'fc.base_rate_basis',
        'fc.pricing_basis',
        'sc.default_rate',
        'sc.item_kind',
      );
    db.tenantJoin(memberQuery, 'contract_line_service_fixed_config as fc', 'clsc.config_id', 'fc.config_id', { type: 'left' });
    db.tenantJoin(memberQuery, 'service_catalog as sc', 'clsc.service_id', 'sc.service_id', { type: 'left' });
    const members = (await memberQuery) as FixedMemberValuationRow[];
    for (const member of members) {
      member.service_line_custom_rate = null;
      const existing = membersByLine.get(member.contract_line_id) ?? [];
      existing.push(member);
      membersByLine.set(member.contract_line_id, existing);
    }
  }

  // Contract currency drives the currency-specific catalog price, matching the
  // invoice engine's `service_prices` join. It also keeps legacy invoice-wide
  // discounts from combining recurring bases in different currencies.
  const contractCurrencies = new Map<string, string>();
  let tenantDefaultCurrency = 'USD';
  if (membersByLine.size > 0 || discountRows.rows.some((row) => row.legacyInvoiceWide)) {
    const contractRows = (await db.table('contracts')
      .whereIn('contract_id', contractIds)
      .select('contract_id', 'currency_code')) as Array<{
      contract_id: string;
      currency_code: string | null;
    }>;
    for (const contract of contractRows) {
      contractCurrencies.set(
        contract.contract_id,
        (contract.currency_code && String(contract.currency_code).trim()) || 'USD',
      );
    }
    const tenantSettings = (await db.table('default_billing_settings')
      .select('default_currency_code')
      .first()) as { default_currency_code?: string | null } | undefined;
    tenantDefaultCurrency =
      (tenantSettings?.default_currency_code && String(tenantSettings.default_currency_code).trim()) ||
      'USD';
  }

  // Legacy service-line overrides (`contract_line_services.custom_rate`) — the
  // product baseline consults these before the catalog price.
  const serviceLineRates = new Map<string, number | string | null>();
  if (membersByLine.size > 0) {
    const serviceLineRows = (await db.table('contract_line_services')
      .whereIn('contract_line_id', fixedLineIds)
      .select('contract_line_id', 'service_id', 'custom_rate')) as Array<{
      contract_line_id: string;
      service_id: string;
      custom_rate: number | string | null;
    }>;
    for (const row of serviceLineRows) {
      serviceLineRates.set(`${row.contract_line_id}:${row.service_id}`, row.custom_rate ?? null);
    }
    for (const [lineId, members] of membersByLine) {
      for (const member of members) {
        member.service_line_custom_rate =
          serviceLineRates.get(`${lineId}:${member.service_id}`) ?? null;
      }
    }
  }

  // Currency/period-specific catalog prices for every member service. The shared
  // resolver admits only the matching currency and latest effective date.
  const memberServiceIds = new Set<string>();
  for (const members of membersByLine.values()) {
    for (const member of members) memberServiceIds.add(member.service_id);
  }
  const catalogPrices: ServicePriceRateRow[] = memberServiceIds.size > 0
    ? ((await db.table('service_prices')
        .whereIn('service_id', [...memberServiceIds])
        .select('price_id', 'service_id', 'currency_code', 'rate', 'effective_date', 'created_at')) as ServicePriceRateRow[])
    : [];

  // Unit-pricing revisions effective at/before the line's price date, keyed for the shared
  // resolver and for quantity selection. Future revisions are scheduled values,
  // not current commitments. Products use this same store.
  const revisionsByLine = new Map<string, UnitPricingRevisionRateRow[]>();
  const candidatesByKey = new Map<string, RecurringUnitRevisionCandidate[]>();
  if (fixedLineIds.length > 0) {
    const revisionRows = (await db.table('contract_line_unit_pricing_revisions as rev')
      .whereIn('rev.contract_line_id', fixedLineIds)
      .where('rev.effective_period_start', '<=', fixedLineIds.map(priceDateOf).reduce((latest, date) => (date > latest ? date : latest), asOf))
      .orderBy('rev.effective_period_start', 'asc')
      .select(
        'rev.revision_id',
        'rev.contract_line_id',
        'rev.service_id',
        'rev.config_id',
        'rev.quantity',
        'rev.unit_rate_cents',
        'rev.price_policy',
        'rev.version',
        'rev.created_at',
        'rev.effective_period_start',
      )) as Array<{
        revision_id: string;
        contract_line_id: string;
        service_id: string;
        config_id: string;
        quantity: number | string;
        unit_rate_cents: number | string | null;
        price_policy: string | null;
        version: number | string | null;
        created_at: string | Date | null;
        effective_period_start: string | Date;
      }>;
    for (const row of revisionRows) {
      // The query reaches the latest price date; each line stops at its own.
      if (toCalendarDateString(row.effective_period_start)! > priceDateOf(row.contract_line_id)) continue;
      const resolverRow: UnitPricingRevisionRateRow = {
        revision_id: row.revision_id,
        service_id: row.service_id,
        config_id: row.config_id,
        effective_period_start: row.effective_period_start,
        unit_rate_cents:
          row.unit_rate_cents === null || row.unit_rate_cents === undefined
            ? null
            : Number(row.unit_rate_cents),
        price_policy: row.price_policy,
        version: row.version === null || row.version === undefined ? null : Number(row.version),
        created_at: row.created_at,
      };
      const lineRevisions = revisionsByLine.get(row.contract_line_id) ?? [];
      lineRevisions.push(resolverRow);
      revisionsByLine.set(row.contract_line_id, lineRevisions);

      const key = `${row.contract_line_id}:${row.service_id}:${row.config_id}`;
      const candidates = candidatesByKey.get(key) ?? [];
      candidates.push(
        toRecurringUnitRevisionCandidate({
          revision_id: row.revision_id,
          quantity: Number(row.quantity),
          unit_rate_cents: row.unit_rate_cents,
          price_policy: row.price_policy,
          version: row.version,
          effective_period_start: row.effective_period_start,
          created_at: row.created_at,
        }),
      );
      candidatesByKey.set(key, candidates);
    }
  }

  // Usage configurations make revenue variable REGARDLESS of the line type
  // that carries them: the engine bills a Usage configuration record-driven on
  // any line, so valuation must flag it the same way (never silently treat a
  // Fixed/Hourly line's usage service as if it did not exist).
  const lineIdsWithUsageConfigs = new Set<string>();
  if (lines.length > 0) {
    const usageConfigRows = (await db.table('contract_line_service_configuration')
      .where('configuration_type', 'Usage')
      .whereIn('contract_line_id', lines.map((line) => line.contract_line_id))
      .select('contract_line_id')) as Array<{ contract_line_id: string }>;
    for (const row of usageConfigRows) {
      lineIdsWithUsageConfigs.add(row.contract_line_id);
    }
  }

  // A cadence-mode Prepaid Block bills its block fee in advance every billing
  // period of its line, on top of whatever the line itself bills. The fee is
  // the block price resolved on the line's price date in the contract currency;
  // an unresolvable price (no catalog price yet) contributes nothing.
  const cadenceBlockFeeByLine = new Map<string, number>();
  const cadenceBlockServiceByLine = new Map<string, string>();
  if (lines.length > 0) {
    const blockRows = (await db.table('contract_line_prepaid_blocks')
      .where('issue_mode', 'cadence')
      .whereIn('contract_line_id', lines.map((line) => line.contract_line_id))
      .select('contract_line_id', 'sold_as_service_id')) as Array<{
      contract_line_id: string;
      sold_as_service_id: string | null;
    }>;
    if (blockRows.length > 0) {
      const blockPricing = await loadPrepaidBlockPriceTerms(conn, tenant, blockRows.map((row) => row.contract_line_id));
      for (const row of blockRows) {
        const pricing = blockPricing.get(row.contract_line_id);
        const fee = pricing
          ? tryResolvePrepaidBlockPrice(pricing, { asOf: priceDateOf(row.contract_line_id) })?.priceCents
          : undefined;
        cadenceBlockFeeByLine.set(row.contract_line_id, fee ?? 0);
        if (row.sold_as_service_id) cadenceBlockServiceByLine.set(row.contract_line_id, row.sold_as_service_id);
      }
    }
  }

  // Recurring amount of ONE billing period of the line (its own cadence, not monthly).
  const linePeriodCents = (line: (typeof lines)[number]): number =>
    ownLinePeriodCents(line) + (cadenceBlockFeeByLine.get(line.contract_line_id) ?? 0);
  const ownLinePeriodCents = (line: (typeof lines)[number]): number => {
    if (line.contract_line_type === 'Usage') return 0;
    if (line.contract_line_type === 'Fixed') {
      const members = membersByLine.get(line.contract_line_id) ?? [];
      const priceDate = priceDateOf(line.contract_line_id);
      const currency = contractCurrencies.get(line.contract_id) ?? 'USD';
      const revisions = revisionsByLine.get(line.contract_line_id) ?? [];
      // `resolveMemberRate` is the same pure chain the invoice engine and the
      // deferred-revenue loader use, including currency/period-specific
      // `service_prices` and catalog-policy revisions.
      const revisionInput = {
        period: { start: priceDate, end: priceDate },
        currency,
        revisions,
        catalogPrices,
        tenantDefaultCurrency,
      };
      const revisionKey = (member: FixedMemberValuationRow) =>
        `${line.contract_line_id}:${member.service_id}:${member.config_id}`;
      const hasApplicableRevision = (member: FixedMemberValuationRow) =>
        (candidatesByKey.get(revisionKey(member)) ?? []).length > 0;
      // Engine inputs for a product member: contract-currency catalog price
      // (never the tenant default), then the legacy default rate.
      const toRateInput = (member: FixedMemberValuationRow): FixedLineMemberInput => ({
        item_kind: member.item_kind,
        quantity: member.quantity,
        configuration_custom_rate: member.custom_rate,
        service_line_custom_rate: member.service_line_custom_rate,
        price_rate: selectEffectiveServicePrice(catalogPrices, member.service_id, currency, priceDate)?.rateCents ?? null,
        default_rate: member.default_rate,
      });
      // A member is unit-valued when it is explicitly unit-priced, when it
      // carries an applicable scheduled revision, or — once the line is
      // actively revision-managed — when it is a catalog product (products share
      // the revision store and must value consistently with the invoice instead
      // of the wizard's placeholder base_rate). Members on untouched lines keep
      // their legacy valuation path so existing contracts are unchanged.
      const lineHasEffectiveRevision = members.some(hasApplicableRevision);
      const isEffectiveUnitMember = (member: FixedMemberValuationRow) =>
        // A product stays on the product path whatever its stored pricing_basis
        // (the wizard persists 'unit' for display); only a scheduled revision
        // moves it to the revision-aware unit valuation.
        (isUnitPricedMember(member) && member.item_kind !== 'product') ||
        hasApplicableRevision(member) ||
        (lineHasEffectiveRevision && member.item_kind === 'product');
      const unitMembers = members.filter(isEffectiveUnitMember);
      const bundleMembers = members.filter((member) => !isEffectiveUnitMember(member));

      // Unit-valued members: Σ quantity × effective resolved rate. Quantity
      // comes from the latest applicable revision (products/services share the
      // store) else the configuration column. The rate chain is the shared
      // resolver's: revision override, else product contract override, else the
      // currency catalog price; a catalog-policy revision follows the currency
      // price dynamically and an explicit override (including zero) wins.
      let totalCents = 0;
      for (const member of unitMembers) {
        const latest = selectLatestApplicableRevision(
          candidatesByKey.get(revisionKey(member)) ?? [],
          priceDate,
        );
        const quantity = latest ? latest.quantity : Number(member.quantity ?? 0);
        const resolved = resolveMemberRate(revisionInput, {
          service_id: member.service_id,
          config_id: member.config_id,
          configuration_quantity: member.quantity,
          configuration_custom_rate: member.custom_rate,
          service_base_rate: member.base_rate,
          service_line_custom_rate: member.service_line_custom_rate,
          default_rate: member.default_rate,
          pricing_basis: member.pricing_basis,
          item_kind: member.item_kind,
        });
        const rateCents = resolved.rateCents;
        if (!Number.isFinite(quantity) || quantity <= 0 || rateCents === null || rateCents < 0) {
          // Zero/absent quantity is an explicit zero; a member without a
          // valid unit rate bills nothing (mirrors the engine's unit branch).
          continue;
        }
        const cents = Math.round(quantity * rateCents);
        totalCents += cents;
        if (member.item_kind === 'product') addServiceComponent(line.contract_line_id, member.service_id, cents);
      }

      // The engine applies an active pricing schedule BEFORE the line rate, and
      // a schedule rate IS the whole bundle fee (`computeFixedCharges`'
      // `hasCustomRateOverride` short-circuits the bundle allocation) — it
      // replaces the line rate and the member-derived fallback alike.
      // It REPLACES a fixed fee; it never creates one. A schedule is only an
      // override of the engine's `planLevelBaseRate`, and when that base rate
      // does not resolve (`computeFixedCharges` L616-629: no line rate and no
      // priceable non-product fixed member) the fixed family returns no charge
      // at all, whatever the schedule says — a line whose only members are
      // products bills solely through the product family. Each use below is
      // therefore gated on the fee the engine would have billed.
      // Selection is the shared resolver's: line-scoped rows before
      // contract-wide, newest effective date first, and a null rate on the
      // selected row blocks older rows and falls through to the chain below.
      // Use actual service coverage; normalization does not define a period.
      const activeSchedule = selectActivePricingSchedule(
        schedulesByContract.get(line.contract_id) ?? [],
        line.contract_line_id,
        schedulePeriods.get(`${currentAssignmentId}:${line.contract_line_id}`) ?? valuationDay(priceDate),
      );
      const scheduledRateCents = activeSchedule ? toCents(activeSchedule.custom_rate) : null;

      // Bundle members: the line-level rate is authoritative when it is a real
      // override. A zero is not a price: on a line with priced product members
      // the wizard's placeholder `0.00` never wins over the member rates.
      // When there is no effective line rate the engine derives the fee from
      // the members — mirror that instead of valuing an invoiceable bundle at
      // zero. Product members resolve through the engine's own chain
      // (config/service override, then the contract-currency catalog price);
      // other members derive from base rates, then catalog rates.
      // Unit-priced members are untouched by all of this: the engine never lets
      // a schedule or a line rate override a seat charge, so a pure-seats line
      // keeps Σ quantity × rate and ignores both.
      if (bundleMembers.length > 0) {
        const productMembers = members.filter((member) => member.item_kind === 'product');
        const lineRateCents = resolveEffectiveLineRate(
          line.custom_rate,
          productMembers.map(toRateInput),
        );
        if (lineRateCents !== null) {
          totalCents += scheduledRateCents ?? lineRateCents;
        } else {
          const bundleProducts = bundleMembers.filter((member) => member.item_kind === 'product');
          const bundleOthers = bundleMembers.filter((member) => member.item_kind !== 'product');
          for (const product of bundleProducts) {
            const cents = productMembersRecurringTotalCents([toRateInput(product)]);
            totalCents += cents;
            addServiceComponent(line.contract_line_id, product.service_id, cents);
          }
          const deriveFrom = (contributionOf: (member: FixedMemberValuationRow, quantity: number) => number | null): number | null => {
            let derived = 0;
            let hasRate = false;
            for (const member of bundleOthers) {
              const quantity = Number(member.quantity ?? 1) || 1;
              const contribution = contributionOf(member, quantity);
              if (contribution !== null) {
                derived += contribution;
                hasRate = true;
              }
            }
            return hasRate ? Math.round(derived) : null;
          };
          const derivedCents =
            // A stored base_rate is read through its basis (a share is not scaled
            // by quantity); the catalog default_rate is always a unit price.
            deriveFrom((member, quantity) => {
              const rate = toCents(member.base_rate);
              return rate === null ? null : fixedMemberContributionCents(rate, fixedRateBasisOf(member), quantity);
            }) ??
            deriveFrom((member, quantity) => {
              const rate = toCents(member.default_rate);
              return rate === null ? null : fixedMemberContributionCents(rate, 'per_unit', quantity);
            });
          if (derivedCents !== null) {
            // A derived bundle fee is a `planLevelBaseRate` the schedule
            // overrides. With no derivable fee (`derivedCents === null`, e.g. a
            // line whose only members are products) the engine's fixed family
            // bills nothing and the schedule has no fee to replace: the product
            // members keep their own charges and the line is not revalued.
            totalCents += scheduledRateCents ?? derivedCents;
          }
        }
      } else if (unitMembers.length === 0) {
        // No members at all: the line-level rate, which a schedule overrides —
        // the engine's planServices-empty fallback bills `effectiveCustomRate`.
        // Without a line rate there is no base rate to override, so the fixed
        // family bills nothing and a schedule alone adds no value.
        const lineRateCents = toCents(line.custom_rate);
        if (lineRateCents !== null) {
          totalCents += scheduledRateCents ?? lineRateCents;
        }
      }
      return totalCents;
    }
    // Other non-Usage line types keep the existing line-level custom_rate
    // valuation (minor units).
    return toCents(line.custom_rate) ?? 0;
  };
  // The cadence the engine bills the line on. Client cadence derives service
  // periods from the client's billing cycle, or the cycle of the billing profile
  // the line is invoiced on, and never reads the line's own
  // frequency, so the stored frequency is not what gets charged. Shared with
  // every other reader that shows or simulates a frequency.
  const effectiveFrequency = (line: (typeof lines)[number]): string | null =>
    effectiveBillingCadence(line, cycleOverrides.get(line.contract_line_id) ?? line.owner_client_billing_cycle);

  const valueByContract = new Map<string, ContractFixedMonthlyValue>();
  const monthlyValueCentsByAssignment = new Map<string, number>();
  const projections: Array<{
    assignment: DiscountValuationAssignment;
    value: ContractFixedMonthlyValue;
    charges: InvoiceAdjustmentCharge[];
    policies: AutomaticDiscountPolicy[];
    active: boolean;
  }> = [];
  for (const contractId of contractIds) {
    const contractLines = lines.filter((line) => line.contract_id === contractId);
    const assignments = discountRows.assignments.filter((row) => row.contractId === contractId);
    const contexts = assignments.length ? assignments : [{ clientContractId: '', contractId }];
    for (const assignment of contexts) {
      currentAssignmentId = assignment.clientContractId;
      serviceCentsByLine = new Map();
      const grossPeriods = new Map(contractLines.map((line) => [line.contract_line_id, line.contract_line_type === 'Usage' ? 0 : linePeriodCents(line)]));
      const charges: InvoiceAdjustmentCharge[] = contractLines.flatMap((line) => {
        const periodGross = grossPeriods.get(line.contract_line_id) ?? 0;
        const blockService = cadenceBlockServiceByLine.get(line.contract_line_id);
        if (blockService) addServiceComponent(line.contract_line_id, blockService, cadenceBlockFeeByLine.get(line.contract_line_id) ?? 0);
        const services = serviceCentsByLine.get(line.contract_line_id) ?? new Map<string, number>();
        const serviceTotal = [...services.values()].reduce((sum, cents) => sum + cents, 0);
        const components: Array<[string | null, number]> = [[null, periodGross - serviceTotal], ...services.entries()];
        // Keep normalization at the line boundary; splitting service scope
        // must not introduce extra monthly rounding.
        const monthly = allocateByLargestRemainder(normalizeToMonthlyCents(periodGross, effectiveFrequency(line)),
          components.map(([, amount], index) => ({ key: String(index), weight: amount })));
        const period = periods.get(`${assignment.clientContractId}:${line.contract_line_id}`);
        // Outside an assignment's dates there is no billed coverage. Keep its
        // displayed terms valued as of the requested day, as for a draft.
        const coverage = period && period.start < period.end ? period : valuationDay(asOf);
        return components.map(([serviceId, amount], index) => ({
          item_id: `${assignment.clientContractId}:${line.contract_line_id}:${index}`,
          client_contract_id: assignment.clientContractId,
          contract_line_ids: [line.contract_line_id],
          service_id: serviceId,
          description: '', quantity: 1, unit_price: Number(amount),
          net_amount: monthly.get(String(index)) ?? 0,
          service_periods: [coverage],
        }));
      });
      const policies: AutomaticDiscountPolicy[] = [];
      for (const row of discountRows.rows) {
        if (row.clientContractId !== assignment.clientContractId) continue;
        const attachedLine = contractLines.find((line) => line.contract_line_id === row.contractLineId);
        // Attachment is eligibility, not scope. A usage-only line has no
        // recurring charge on this projection and cannot trigger a discount.
        if (row.contractLineId && (!attachedLine || (grossPeriods.get(row.contractLineId) ?? 0) <= 0)) continue;
        if (!row.hasExplicitScope) {
          // Settlement admits legacy rows by the invoice window once, then
          // applies them without narrowing individual charge coverage.
          const window = invoicePeriods.get(assignment.clientId ?? '') ?? valuationDay(asOf);
          if (row.effectivePeriod.start >= window.end || row.effectivePeriod.end <= window.start) continue;
        }
        let value = row.discountType === 'fixed' ? Math.round(row.value * 100) : row.value;
        let discountType = row.discountType;
        if (attachedLine && row.scope === 'line') {
          // Take the nominal reduction in the line cadence BEFORE monthly
          // normalization, including its rounding. Settlement still caps it
          // against the remaining eligible monthly charge capacity.
          const gross = grossPeriods.get(attachedLine.contract_line_id) ?? 0;
          const reduction = row.discountType === 'fixed' ? value : Math.round(gross * value);
          value = normalizeToMonthlyCents(gross, effectiveFrequency(attachedLine))
            - normalizeToMonthlyCents(Math.max(0, gross - reduction), effectiveFrequency(attachedLine));
          discountType = 'fixed';
        } else if (attachedLine && row.discountType === 'fixed') {
          value = normalizeToMonthlyCents(value, effectiveFrequency(attachedLine));
        }
        // Assignment fixed discounts are monthly approximations: $30 per
        // quarterly invoice is valued as $30/month, rather than $10/month.
        policies.push({
          discount_id: row.discountId, discount_name: row.discountId,
          discount_type: discountType, value, scope: row.scope,
          client_contract_id: row.legacyInvoiceWide ? null : assignment.clientContractId,
          contract_line_id: row.contractLineId,
          applies_to_service_id: row.serviceId, priority: row.priority,
          effective_period: row.hasExplicitScope ? row.effectivePeriod : null,
        });
      }
      const value: ContractFixedMonthlyValue = {
        contractId, monthlyValueCents: charges.reduce((sum, charge) => sum + Math.max(0, charge.net_amount), 0),
        hasVariableUsage: contractLines.some((line) => line.contract_line_type === 'Usage' || lineIdsWithUsageConfigs.has(line.contract_line_id)),
        hasCadencePrepaidBlock: contractLines.some((line) => cadenceBlockFeeByLine.has(line.contract_line_id)),
        linePeriodCentsByLine: new Map(contractLines.filter((line) => line.contract_line_type !== 'Usage')
          .map((line) => [line.contract_line_id, grossPeriods.get(line.contract_line_id) ?? 0])),
      };
      const active = assignment.isActive !== false && (!assignment.startDate || assignment.startDate <= asOf)
        && (!assignment.endDate || assignment.endDate >= asOf);
      projections.push({ assignment, value, charges, policies, active });
    }
  }

  // Settle once per client's currency and resolved invoice profile. The
  // evaluator supplies exact allocations so fixed legacy discounts are neither
  // duplicated per contract nor lost from a single-contract request. Historical
  // assignments and drafts keep their standalone terms and cannot reduce a
  // current client's base.
  const clientIds = [...new Set(discountRows.assignments.map((assignment) => assignment.clientId).filter((id): id is string => Boolean(id)))];
  const profiles: Array<{ client_id: string; billing_profile_id: string; is_default: boolean; is_active: boolean; bills_separately: boolean }> =
    discountRows.rows.length && clientIds.length ? await db.table('client_billing_profiles')
      .whereIn('client_id', clientIds)
      .select('client_id', 'billing_profile_id', 'is_default', 'is_active', 'bills_separately') : [];
  const scopes = new Map(clientIds.map((clientId) => {
    const clientProfiles = profiles.filter((profile) => profile.client_id === clientId);
    // Unprofiled drafts/legacy clients remain on their single default invoice.
    const defaultProfileId = clientProfiles.find((profile) => profile.is_default)?.billing_profile_id ?? '';
    return [clientId, buildInvoiceProfileScope({ billingProfileId: defaultProfileId, defaultProfileId,
      separatelyBillingProfileIds: clientProfiles.filter((profile) => profile.is_active && profile.bills_separately)
        .map((profile) => profile.billing_profile_id) })];
  }));
  const lineProfiles = new Map(lines.map((line) => [line.contract_line_id, line.billing_profile_id]));
  // A line override can split even one assignment across invoices. Admit a
  // line-attached policy only on invoices representing that attachment, then
  // deduplicate its identity within that invoice, like settlement's loader.
  const invoiceProjections = projections.flatMap((projection) => {
    const scope = scopes.get(projection.assignment.clientId ?? '');
    const byProfile = new Map<string, InvoiceAdjustmentCharge[]>();
    for (const charge of projection.charges) {
      const profileId = scope?.isScoped ? resolveRecurringLineLandingProfile({
        lineProfileId: lineProfiles.get(charge.contract_line_ids?.[0] ?? ''),
        contractProfileId: projection.assignment.billingProfileId,
      }, scope) : scope?.billingProfileId ?? '';
      const profileCharges = byProfile.get(profileId) ?? [];
      profileCharges.push(charge);
      byProfile.set(profileId, profileCharges);
    }
    return [...byProfile].map(([profileId, charges]) => ({ ...projection, profileId, charges,
      policies: projection.policies.filter((policy) => !policy.contract_line_id || charges.some((charge) =>
        charge.net_amount > 0 && charge.contract_line_ids?.includes(policy.contract_line_id!))),
    }));
  });
  const invoiceKey = (projection: typeof invoiceProjections[number]) =>
    `client:${projection.assignment.clientId}:${contractCurrencies.get(projection.assignment.contractId) ?? 'USD'}:${projection.profileId}`;
  const sharedInvoices = new Set(invoiceProjections.filter((projection) => projection.active && projection.assignment.clientId
    && projection.policies.some((policy) => policy.scope === 'invoice' && policy.client_contract_id == null))
    .map(invoiceKey));
  const groups = new Map<string, typeof invoiceProjections>();
  for (const projection of invoiceProjections) {
    const { assignment, active } = projection;
    const key = active && assignment.clientId && sharedInvoices.has(invoiceKey(projection))
      ? invoiceKey(projection)
      : `assignment:${assignment.clientContractId || assignment.contractId}:${projection.profileId}`;
    const group = groups.get(key) ?? [];
    group.push(projection);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const policies = new Map<string, AutomaticDiscountPolicy>();
    for (const projection of group) {
      for (const policy of projection.policies) {
        if (!policies.has(policy.discount_id)) policies.set(policy.discount_id, policy);
      }
    }
    const charges = group.flatMap((projection) => projection.charges);
    const evaluated = evaluateContractInvoiceAdjustments({ charges, automaticDiscounts: [...policies.values()] });
    const owners = new Map(group.flatMap((projection) => projection.charges.map((charge) => [charge.item_id, projection] as const)));
    for (const discount of evaluated.discounts) {
      for (const allocation of discount.allocations) {
        const owner = owners.get(allocation.item_id);
        if (owner) owner.value.monthlyValueCents -= allocation.amount;
      }
    }
  }
  const activeContracts = new Set<string>();
  for (const { assignment, value, active } of projections) {
    if (assignment.clientContractId) monthlyValueCentsByAssignment.set(assignment.clientContractId, value.monthlyValueCents);
    if (active) {
      if (activeContracts.has(value.contractId)) {
        valueByContract.get(value.contractId)!.monthlyValueCents += value.monthlyValueCents;
      } else {
        // Keep the per-assignment amount separate from its contract rollup.
        valueByContract.set(value.contractId, { ...value });
        activeContracts.add(value.contractId);
      }
    } else if (!valueByContract.has(value.contractId)) {
      valueByContract.set(value.contractId, { ...value });
    }
  }
  for (const contractId of valueByContract.keys()) {
    if (!requestedContractIds.includes(contractId)) valueByContract.delete(contractId);
  }

  return { byContract: valueByContract, monthlyValueCentsByAssignment };
}

/**
 * Active recurring contract discount definitions, with the assignments they
 * belong to.
 *
 * Which discount constructs are recurring (billing audit, 2026-11-21): the
 * `discounts` definitions attached to a contract line
 * (`contract_line_discounts`) or to a client-contract assignment
 * (`contract_discount_assignments`) are re-applied to every invoice while they
 * are active, so a recurring value must net them. The discounts carried over by
 * quote conversion are rows of the line-attached construct (scope `line`) and
 * are netted with it. `resolveInvoiceDiscounts` and
 * `reconcileAutomaticInvoiceDiscounts` only evaluate and settle those same two
 * constructs per invoice; they add none of their own. Everything else is
 * one-off or invoice-level — manual discount items, credits, `contract_change`
 * adjustments — and is never read here.
 *
 * Load active definitions with their half-open effective windows. Settlement
 * checks overlap with each charge's service coverage, not the as-of day: a
 * discount ending mid-period still reduces that period's invoice.
 *
 * `discounts.scope` is read with the rows because it, not the attachment,
 * decides the base the invoice reduces: the dialog offers invoice / contract /
 * line / service independently of which attachment carries the definition, and
 * a legacy row written before `20260923010000` has no scope and keeps its
 * invoice-wide base (`resolveDiscountScope`). Which scopes reduce a recurring
 * fixed value is decided where the netting happens.
 */
async function loadRecurringDiscountRows(
  db: ReturnType<typeof tenantDb>,
  contractIds: string[],
): Promise<{
  assignments: DiscountValuationAssignment[];
  rows: RecurringDiscountRow[];
}> {
  let assignmentRows = (await db.table('client_contracts')
    .whereIn('contract_id', contractIds)
    .select('client_contract_id', 'contract_id', 'client_id', 'start_date', 'end_date', 'is_active', 'billing_profile_id')) as Array<{
      client_contract_id: string;
      contract_id: string;
      client_id: string;
      start_date: string | Date;
      end_date: string | Date | null;
      is_active: boolean;
      billing_profile_id?: string | null;
    }>;
  const clientIds = [...new Set(assignmentRows.map((row) => row.client_id).filter(Boolean))];
  if (clientIds.length) {
    // Explicit scopes stay assignment-local. Only pre-scope line definitions
    // require the rest of the client's recurring invoice base.
    const legacyQuery = db.table('discounts as legacy_d');
    db.tenantJoin(legacyQuery, 'contract_line_discounts as legacy_cld', 'legacy_d.discount_id', 'legacy_cld.discount_id');
    db.tenantJoin(legacyQuery, 'client_contracts as legacy_cc', 'legacy_cld.client_contract_id', 'legacy_cc.client_contract_id');
    const legacyClients = await legacyQuery.where('legacy_d.is_active', true).whereNull('legacy_d.scope')
      .whereIn('legacy_cc.client_id', clientIds).select('legacy_cc.client_id');
    if (legacyClients.length) {
      const peers = await db.table('client_contracts')
        .whereIn('client_id', [...new Set(legacyClients.map((row) => row.client_id))])
        .select('client_contract_id', 'contract_id', 'client_id', 'start_date', 'end_date', 'is_active', 'billing_profile_id');
      assignmentRows = [...new Map([...assignmentRows, ...peers].map((row) => [row.client_contract_id, row])).values()];
    }
  }
  const assignments = assignmentRows.map((row) => ({
    clientContractId: row.client_contract_id,
    contractId: row.contract_id,
    clientId: row.client_id,
    startDate: row.start_date ? valuationDateOnly(row.start_date) : undefined,
    endDate: row.end_date ? valuationDateOnly(row.end_date) : null,
    isActive: row.is_active,
    billingProfileId: row.billing_profile_id,
  }));
  if (assignments.length === 0) return { assignments, rows: [] };

  const assignmentIds = assignments.map((assignment) => assignment.clientContractId);
  const lineQuery = db.table('discounts as d');
  db.tenantJoin(lineQuery, 'contract_line_discounts as cld', 'd.discount_id', 'cld.discount_id');
  const lineRows = (await lineQuery.where('d.is_active', true)
    .whereIn('cld.client_contract_id', assignmentIds)
    .select('cld.client_contract_id', 'cld.contract_line_id', 'd.discount_id', 'd.scope', 'd.scope_service_id', 'd.priority', 'd.discount_type', 'd.value', 'd.start_date', 'd.end_date')) as Array<{
      start_date: string | Date;
      end_date: string | Date | null;
      client_contract_id: string;
      contract_line_id: string | null;
      discount_id: string;
      scope_service_id: string | null;
      priority: number | null;
      scope: string | null;
      discount_type: string;
      value: number | string | null;
    }>;

  const assignmentQuery = db.table('contract_discount_assignments as a');
  db.tenantJoin(assignmentQuery, 'discounts as d', 'd.discount_id', 'a.discount_id');
  const attachedRows = (await assignmentQuery.where('d.is_active', true)
    .whereIn('a.client_contract_id', assignmentIds)
    .select('a.client_contract_id', 'a.assignment_id as source_identity', 'd.discount_id', 'd.scope', 'd.scope_service_id', 'd.priority', 'd.discount_type', 'd.value', 'd.start_date', 'd.end_date')) as Array<{
      start_date: string | Date;
      end_date: string | Date | null;
      client_contract_id: string;
      discount_id: string;
      source_identity: string;
      scope_service_id: string | null;
      priority: number | null;
      scope: string | null;
      discount_type: string;
      value: number | string | null;
    }>;

  const rows: RecurringDiscountRow[] = [];
  for (const row of lineRows) {
    rows.push({
      discountId: row.discount_id,
      hasExplicitScope: row.scope != null,
      legacyInvoiceWide: row.scope == null,
      effectivePeriod: { start: valuationDateOnly(row.start_date), end: row.end_date ? valuationDateOnly(row.end_date) : '9999-12-31' },
      serviceId: row.scope === 'service' ? row.scope_service_id ?? null : null,
      priority: row.priority == null ? null : Number(row.priority),
      clientContractId: row.client_contract_id,
      contractLineId: row.contract_line_id ?? null,
      scope: resolveRecurringDiscountScope(row.scope),
      discountType: row.discount_type === 'fixed' ? 'fixed' : 'percentage',
      value: Number(row.value) || 0,
    });
  }
  for (const row of attachedRows) {
    rows.push({
      discountId: row.source_identity ?? row.discount_id,
      hasExplicitScope: row.scope != null,
      legacyInvoiceWide: false,
      effectivePeriod: { start: valuationDateOnly(row.start_date), end: row.end_date ? valuationDateOnly(row.end_date) : '9999-12-31' },
      serviceId: row.scope === 'service' ? row.scope_service_id ?? null : null,
      priority: row.priority == null ? null : Number(row.priority),
      clientContractId: row.client_contract_id,
      contractLineId: null,
      scope: resolveRecurringDiscountScope(row.scope),
      discountType: row.discount_type === 'fixed' ? 'fixed' : 'percentage',
      value: Number(row.value) || 0,
    });
  }
  return { assignments, rows };
}

/**
 * Assignment-keyed rollup of {@link getContractMonthlyFixedValuesByContract}
 * used by reports that present one row per client contract assignment. Each
 * row includes its allocated share of legacy invoice-wide recurring discounts.
 */
export async function getContractMonthlyValuesByAssignment(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientContractIds?: string[],
  asOfDate?: string,
): Promise<Map<string, ContractMonthlyValue>> {
  if (clientContractIds?.length === 0) return new Map();

  const db = tenantDb(conn, tenant);
  const assignmentQuery = db.table('client_contracts as cc');
  db.tenantJoin(assignmentQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id');
  if (clientContractIds) assignmentQuery.whereIn('cc.client_contract_id', clientContractIds);
  const assignments = (await assignmentQuery.select(
    'cc.client_contract_id',
    'cc.contract_id',
    'c.currency_code',
  )) as Array<{ client_contract_id: string; contract_id: string; currency_code: string }>;
  if (assignments.length === 0) return new Map();

  const valuations = await computeContractValuations(
    conn,
    tenant,
    Array.from(new Set(assignments.map((a) => a.contract_id))),
    asOfDate,
  );

  return new Map(assignments.map((assignment) => {
    const contractValue = valuations.byContract.get(assignment.contract_id);
    return [
      assignment.client_contract_id,
      {
        clientContractId: assignment.client_contract_id,
        // Includes this assignment's share of legacy invoice-wide discounts.
        monthlyValueCents: valuations.monthlyValueCentsByAssignment.get(assignment.client_contract_id)
          ?? contractValue?.monthlyValueCents
          ?? 0,
        currencyCode: assignment.currency_code,
        hasVariableUsage: contractValue?.hasVariableUsage ?? false,
      },
    ];
  }));
}
