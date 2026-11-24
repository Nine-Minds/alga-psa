import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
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
 * The valuation period containing `asOf`: the calendar month, half-open
 * `[first of month, first of next month)`.
 *
 * Schedule selection is period-based in the engine — a schedule governs a
 * charge when it OVERLAPS the service period being billed, not when it covers
 * one particular day (`billingEngine.ts`: `effective_date <
 * servicePeriodEndExclusive AND (end_date IS NULL OR end_date >
 * servicePeriodStartExclusive)`). Valuing a single day therefore disagreed with
 * the invoice whenever a schedule started or ended mid-period: a rate effective
 * the 1st to the 10th is billed for the whole month, while a value taken on the
 * 22nd saw no schedule at all.
 *
 * A monthly value's period is the calendar month, which is also the service
 * period of the monthly, calendar-aligned cadence this figure is stated in.
 * A contract billed on another cadence or anchor can still have a service
 * period that straddles two months; aligning this window to the line's own
 * cadence belongs to the cadence card that owns period derivation here.
 */
const monthPeriodOf = (asOf: string): { start: string; end: string } => {
  const start = `${asOf.slice(0, 7)}-01`;
  const next = new Date(Date.parse(`${start}T00:00:00.000Z`));
  next.setUTCMonth(next.getUTCMonth() + 1);
  return { start, end: next.toISOString().slice(0, 10) };
};

/**
 * `discounts.scope` — the base a configured discount reduces. Mirrors
 * `DiscountScope` in packages/billing's `contractInvoiceAdjustments.ts`, which
 * shared code cannot import; the values are pinned by the
 * `discounts_scope_check` constraint.
 */
export type RecurringDiscountScope = 'invoice' | 'contract' | 'line' | 'service' | 'item';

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
 * Whether a recurring discount of this scope reduces a contract's recurring
 * fixed charges at all — the one copy of the rule, shared with the simulator's
 * snapshot so a simulated period nets exactly what the invoice settles and
 * this valuation reports. Exactly as `chargesInScope` narrows the base on the
 * invoice:
 *  - 'service' reduces charges carrying that service, and a recurring fixed
 *    charge is persisted serviceless (one `service_id: null` parent per
 *    assignment + line), so it never touches a fixed charge, whichever
 *    attachment carries it.
 *  - 'item' targets one invoice item — a one-off base by construction.
 *  - 'line' is based on the line the definition is attached to; an
 *    assignment-attached row supplies none, and the evaluator then finds
 *    nothing in scope, so it reduces nothing.
 * 'invoice' and 'contract' both contain the contract's fixed charges.
 */
export const recurringDiscountReducesFixedCharges = (
  scope: RecurringDiscountScope,
  contractLineId: string | null,
): boolean => {
  if (scope === 'service' || scope === 'item') return false;
  if (scope === 'line' && contractLineId === null) return false;
  return true;
};

/**
 * One recurring contract discount as the valuation reads it: a `discounts` row
 * attached either to a contract line (`contract_line_discounts`) or to the
 * client-contract assignment (`contract_discount_assignments`).
 */
interface RecurringDiscountRow {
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
   * line's own cadence (what a line header printed next to its frequency
   * should show). Same numbers the monthly value is built from.
   */
  linePeriodCentsByLine: Map<string, number>;
}

interface ContractValuation {
  byContract: Map<string, ContractFixedMonthlyValue>;
  /**
   * Net monthly value per client-contract assignment: the contract's fixed
   * monthly value less THAT assignment's own recurring discounts.
   */
  monthlyValueCentsByAssignment: Map<string, number>;
}

/**
 * Canonical per-contract fixed monthly valuation shared by the contract
 * overview, contract reports, the report summary, and renewal/expiration
 * reporting.
 *
 * Semantics (plan: contract-quantity-and-usage-semantics R7):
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
 *  - Each line is normalized to a monthly cadence via its billing_frequency.
 *  - Active recurring contract discounts are netted, each against the base its
 *    `discounts.scope` gives it on the invoice; a scope that reduces no
 *    recurring fixed charge ('service', 'item') reduces nothing here either
 *    (see {@link loadRecurringDiscountRows}).
 */
export async function getContractMonthlyFixedValuesByContract(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractIds: string[],
  asOfDate?: string,
): Promise<Map<string, ContractFixedMonthlyValue>> {
  return (await computeContractValuations(conn, tenant, contractIds, asOfDate)).byContract;
}

async function computeContractValuations(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractIds: string[],
  asOfDate?: string,
): Promise<ContractValuation> {
  if (contractIds.length === 0) {
    return { byContract: new Map(), monthlyValueCentsByAssignment: new Map() };
  }

  const asOf = asOfDate ?? new Date().toISOString().slice(0, 10);
  // The billing period `asOf` falls in; pricing schedules are selected against
  // it, exactly as the engine selects them against the service period it bills.
  const valuationPeriod = monthPeriodOf(asOf);
  const db = tenantDb(conn, tenant);

  const lines = (await db.table('contract_lines as cln')
    .whereIn('cln.contract_id', contractIds)
    .select(
      'cln.contract_line_id',
      'cln.contract_id',
      'cln.contract_line_type',
      'cln.billing_frequency',
      'cln.custom_rate',
    )) as Array<{
      contract_line_id: string;
      contract_id: string;
      contract_line_type: string | null;
      billing_frequency: string | null;
      custom_rate: number | string | null;
    }>;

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
    contractSchedules.push(row);
    schedulesByContract.set(row.contract_id, contractSchedules);
  }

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
  // invoice engine's `service_prices` join. Only member rate resolution reads
  // it, so a valuation with no Fixed-line members skips these lookups.
  const contractCurrencies = new Map<string, string>();
  let tenantDefaultCurrency = 'USD';
  if (membersByLine.size > 0) {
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

  // Unit-pricing revisions effective at/before asOf, keyed for the shared
  // resolver and for quantity selection. Future revisions are scheduled values,
  // not current commitments. Products use this same store.
  const revisionsByLine = new Map<string, UnitPricingRevisionRateRow[]>();
  const candidatesByKey = new Map<string, RecurringUnitRevisionCandidate[]>();
  if (fixedLineIds.length > 0) {
    const revisionRows = (await db.table('contract_line_unit_pricing_revisions as rev')
      .whereIn('rev.contract_line_id', fixedLineIds)
      .where('rev.effective_period_start', '<=', asOf)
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
  // period of its line, on top of whatever the line itself bills.
  const cadenceBlockFeeByLine = new Map<string, number>();
  if (lines.length > 0) {
    const blockRows = (await db.table('contract_line_prepaid_blocks')
      .where('issue_mode', 'cadence')
      .whereIn('contract_line_id', lines.map((line) => line.contract_line_id))
      .select('contract_line_id', 'block_price')) as Array<{
      contract_line_id: string;
      block_price: number | string | null;
    }>;
    for (const row of blockRows) {
      cadenceBlockFeeByLine.set(row.contract_line_id, toCents(row.block_price) ?? 0);
    }
  }

  // Recurring amount of ONE billing period of the line (its own cadence, not monthly).
  const linePeriodCents = (line: (typeof lines)[number]): number =>
    ownLinePeriodCents(line) + (cadenceBlockFeeByLine.get(line.contract_line_id) ?? 0);
  const ownLinePeriodCents = (line: (typeof lines)[number]): number => {
    if (line.contract_line_type === 'Usage') return 0;
    if (line.contract_line_type === 'Fixed') {
      const members = membersByLine.get(line.contract_line_id) ?? [];
      const currency = contractCurrencies.get(line.contract_id) ?? 'USD';
      const revisions = revisionsByLine.get(line.contract_line_id) ?? [];
      // `resolveMemberRate` is the same pure chain the invoice engine and the
      // deferred-revenue loader use, including currency/period-specific
      // `service_prices` and catalog-policy revisions.
      const revisionInput = {
        period: { start: asOf, end: asOf },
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
        price_rate: selectEffectiveServicePrice(catalogPrices, member.service_id, currency, asOf)?.rateCents ?? null,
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
          asOf,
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
        totalCents += Math.round(quantity * rateCents);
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
      // The period is the month containing asOf (see monthPeriodOf), so a
      // schedule that overlaps the period the engine is billing is applied by
      // both, whichever day of that period the value is taken on.
      const activeSchedule = selectActivePricingSchedule(
        schedulesByContract.get(line.contract_id) ?? [],
        line.contract_line_id,
        valuationPeriod,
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
          totalCents += productMembersRecurringTotalCents(bundleProducts.map(toRateInput));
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
  const lineMonthlyCents = (line: (typeof lines)[number]): number =>
    normalizeToMonthlyCents(linePeriodCents(line), line.billing_frequency);

  const valueByContract = new Map<string, ContractFixedMonthlyValue>();
  const grossPeriodCentsByLine = new Map<string, number>();
  for (const line of lines) {
    const existing = valueByContract.get(line.contract_id)
      ?? { contractId: line.contract_id, monthlyValueCents: 0, hasVariableUsage: false, hasCadencePrepaidBlock: false, linePeriodCentsByLine: new Map<string, number>() };
    if (line.contract_line_type === 'Usage' || lineIdsWithUsageConfigs.has(line.contract_line_id)) {
      existing.hasVariableUsage = true;
    }
    if (cadenceBlockFeeByLine.has(line.contract_line_id)) {
      existing.hasCadencePrepaidBlock = true;
    }
    if (line.contract_line_type !== 'Usage') {
      existing.monthlyValueCents += lineMonthlyCents(line);
      // `linePeriodCentsByLine` stays GROSS of discounts: a line header prints
      // the line fee the engine bills, and the engine bills gross charges and
      // records discounts as separate invoice items.
      const periodCents = linePeriodCents(line);
      existing.linePeriodCentsByLine.set(line.contract_line_id, periodCents);
      grossPeriodCentsByLine.set(line.contract_line_id, periodCents);
    }
    valueByContract.set(line.contract_id, existing);
  }

  // Recurring contract discounts reduce what the engine bills every period, so
  // the recurring value is stated net of them.
  const discountRows = await loadRecurringDiscountRows(db, contractIds, asOf);
  const monthlyValueCentsByAssignment = new Map<string, number>();
  if (discountRows.assignments.length > 0) {
    const rowsByAssignment = new Map<string, RecurringDiscountRow[]>();
    for (const row of discountRows.rows) {
      const assignmentRows = rowsByAssignment.get(row.clientContractId) ?? [];
      assignmentRows.push(row);
      rowsByAssignment.set(row.clientContractId, assignmentRows);
    }
    const frequencyByLine = new Map(lines.map((line) => [line.contract_line_id, line.billing_frequency]));
    const contractIdByLine = new Map(lines.map((line) => [line.contract_line_id, line.contract_id]));
    const grossMonthlyByContract = new Map(
      [...valueByContract].map(([contractId, value]) => [contractId, value.monthlyValueCents]),
    );

    /** Monthly reduction one assignment's discounts make to its contract. */
    const monthlyReductionFor = (assignmentId: string, contractId: string): number => {
      const rows = rowsByAssignment.get(assignmentId) ?? [];
      if (rows.length === 0) return 0;
      const grossMonthly = grossMonthlyByContract.get(contractId) ?? 0;
      // A fixed amount lands once per invoice, so a line-attached one is
      // subtracted in the LINE's own cadence, before the monthly normalization
      // (the quote-conversion carry-over's rule), and never takes a line below
      // zero. Under a wider scope the invoice spreads that one amount over more
      // charges than the fixed value contains, which this cannot see.
      const linePeriodReduction = new Map<string, number>();
      let monthlyReduction = 0;
      for (const row of rows) {
        // The configured scope decides the base, exactly as `chargesInScope`
        // narrows it on the invoice: only the scopes whose base contains the
        // contract's recurring fixed charges reduce this value, by the one rule
        // the simulator's snapshot reads too.
        if (!recurringDiscountReducesFixedCharges(row.scope, row.contractLineId)) continue;
        // Eligibility is line-level for a line-attached row, as in
        // `loadApplicableDiscountRows`: the line must belong to this
        // assignment's contract.
        if (row.contractLineId !== null && contractIdByLine.get(row.contractLineId) !== contractId) continue;
        // A percentage reduces every charge of its base by the same fraction,
        // so the fixed value's share is that fraction of the base's fixed
        // gross: the attached line under 'line' scope, the whole contract
        // under 'contract' and 'invoice' (a line attachment is an eligibility
        // trigger there, never an implicit narrowing — `resolveDiscountScope`).
        if (row.discountType === 'percentage' && row.scope !== 'line') {
          monthlyReduction += Math.round(grossMonthly * row.value);
          continue;
        }
        if (row.contractLineId !== null) {
          const grossPeriod = grossPeriodCentsByLine.get(row.contractLineId);
          // A discount on a Usage line has no fixed amount to reduce.
          if (grossPeriod === undefined) continue;
          const reduction = row.discountType === 'fixed'
            ? Math.round(row.value * 100)
            : Math.round(grossPeriod * row.value);
          linePeriodReduction.set(
            row.contractLineId,
            (linePeriodReduction.get(row.contractLineId) ?? 0) + reduction,
          );
          continue;
        }
        // Assignment-attached fixed amount: treated as a MONTHLY amount — the
        // valuation has no invoice-cadence concept, so a contract invoiced on
        // another cadence over-states the reduction by that cadence's factor.
        monthlyReduction += Math.round(row.value * 100);
      }
      for (const [lineId, reduction] of linePeriodReduction) {
        const grossPeriod = grossPeriodCentsByLine.get(lineId) ?? 0;
        const frequency = frequencyByLine.get(lineId) ?? null;
        monthlyReduction += normalizeToMonthlyCents(grossPeriod, frequency)
          - normalizeToMonthlyCents(Math.max(0, grossPeriod - reduction), frequency);
      }
      return monthlyReduction;
    };

    const reductionByContract = new Map<string, number>();
    for (const assignment of discountRows.assignments) {
      const reduction = monthlyReductionFor(assignment.clientContractId, assignment.contractId);
      monthlyValueCentsByAssignment.set(
        assignment.clientContractId,
        Math.max(0, (grossMonthlyByContract.get(assignment.contractId) ?? 0) - reduction),
      );
      // A contract with several assignments (pre client-owned-contracts) nets
      // every assignment's rows into its single contract-level value.
      reductionByContract.set(
        assignment.contractId,
        (reductionByContract.get(assignment.contractId) ?? 0) + reduction,
      );
    }
    for (const [contractId, value] of valueByContract) {
      value.monthlyValueCents = Math.max(0, value.monthlyValueCents - (reductionByContract.get(contractId) ?? 0));
    }
  }

  return { byContract: valueByContract, monthlyValueCentsByAssignment };
}

/**
 * Recurring contract discounts active as of `asOf`, with the assignments they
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
 * The window is the one production uses: `is_active`, `start_date <= asOf`, and
 * `end_date` null or `> asOf` (half-open, as in `resolveInvoiceDiscounts` /
 * `loadApplicableDiscountRows`).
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
  asOf: string,
): Promise<{
  assignments: Array<{ clientContractId: string; contractId: string }>;
  rows: RecurringDiscountRow[];
}> {
  const assignmentRows = (await db.table('client_contracts')
    .whereIn('contract_id', contractIds)
    .select('client_contract_id', 'contract_id')) as Array<{
      client_contract_id: string;
      contract_id: string;
    }>;
  const assignments = assignmentRows.map((row) => ({
    clientContractId: row.client_contract_id,
    contractId: row.contract_id,
  }));
  if (assignments.length === 0) return { assignments, rows: [] };

  const assignmentIds = assignments.map((assignment) => assignment.clientContractId);
  const activeAsOf = (query: Knex.QueryBuilder, alias: string): Knex.QueryBuilder =>
    query
      .where(`${alias}.is_active`, true)
      .where(`${alias}.start_date`, '<=', asOf)
      .andWhere(function (this: Knex.QueryBuilder) {
        this.whereNull(`${alias}.end_date`).orWhere(`${alias}.end_date`, '>', asOf);
      });

  const lineQuery = db.table('discounts as d');
  db.tenantJoin(lineQuery, 'contract_line_discounts as cld', 'd.discount_id', 'cld.discount_id');
  const lineRows = (await activeAsOf(lineQuery, 'd')
    .whereIn('cld.client_contract_id', assignmentIds)
    .select('cld.client_contract_id', 'cld.contract_line_id', 'd.scope', 'd.discount_type', 'd.value')) as Array<{
      client_contract_id: string;
      contract_line_id: string | null;
      scope: string | null;
      discount_type: string;
      value: number | string | null;
    }>;

  const assignmentQuery = db.table('contract_discount_assignments as a');
  db.tenantJoin(assignmentQuery, 'discounts as d', 'd.discount_id', 'a.discount_id');
  const attachedRows = (await activeAsOf(assignmentQuery, 'd')
    .whereIn('a.client_contract_id', assignmentIds)
    .select('a.client_contract_id', 'd.scope', 'd.discount_type', 'd.value')) as Array<{
      client_contract_id: string;
      scope: string | null;
      discount_type: string;
      value: number | string | null;
    }>;

  const rows: RecurringDiscountRow[] = [];
  for (const row of lineRows) {
    rows.push({
      clientContractId: row.client_contract_id,
      contractLineId: row.contract_line_id ?? null,
      scope: resolveRecurringDiscountScope(row.scope),
      discountType: row.discount_type === 'fixed' ? 'fixed' : 'percentage',
      value: Number(row.value) || 0,
    });
  }
  for (const row of attachedRows) {
    rows.push({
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
 * row is net of that assignment's own recurring discounts.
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
        // This assignment's own discounts, not every assignment's.
        monthlyValueCents: valuations.monthlyValueCentsByAssignment.get(assignment.client_contract_id)
          ?? contractValue?.monthlyValueCents
          ?? 0,
        currencyCode: assignment.currency_code,
        hasVariableUsage: contractValue?.hasVariableUsage ?? false,
      },
    ];
  }));
}
