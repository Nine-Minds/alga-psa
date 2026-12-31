import { ensureContractLineServiceConfiguration } from '@alga-psa/shared/billingClients/ensureContractLineServiceConfiguration';
import { readStoredHourlyRate } from '../lib/contractLineServiceConfigPolicy';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import { deleteTemplateLineDependents, deleteWizardBackingLines } from '../lib/billing/templateLineDeletion';
import { Knex } from 'knex';
import { withUnitCode } from '@alga-psa/core/unitOfMeasure';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import type { IContractLine, IContractLineMapping } from '@alga-psa/types';
import { resolveBillingCycleAlignmentForCompatibility } from '@alga-psa/shared/billingClients/billingCycleAlignmentCompatibility';
import {
  DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
  resolveRecurringAuthoringPolicy,
} from '@alga-psa/shared/billingClients/recurringAuthoringPolicy';
import {
  normalizeLiveRecurringStorage,
  normalizeTemplateRecurringStorage,
  normalizeRecurringStorageForLineType,
} from '@alga-psa/shared/billingClients/recurrenceStorageModel';
import {
  cloneContractLinePools,
  cloneContractLinePrepaidBlock,
  cloneTemplateLinePoolsDetailed,
  cloneTemplateLinePrepaidBlock,
  snapshotContractLinePrepaidBlockToTemplateLine,
} from '@alga-psa/shared/billingClients/templateClone';
import { assertBundledServiceRatesAreBilled } from '@alga-psa/shared/billingClients/bundledServiceRateRule';
import {
  resolveCopiedClientCadenceFrequency,
  type DivergentFrequencyResolution,
} from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { getContractLineBillingCycle } from '@alga-psa/shared/billingClients/clientCadenceLineFrequency';
import {
  assertLiveLineMatchesTemplateCurrency,
  nonNegativeCentsOrNull,
  positiveCentsOrNull,
  resolveTemplateAmounts,
  templateAmountSlotKey,
  type ResolvedTemplateAmounts,
  type TemplateAmountSlot,
  type TemplateAmountSlotKind,
} from '@alga-psa/shared/billingClients/templateAmounts';
import { resolveClonedRate } from '../lib/billing/pricing/resolveFixedLineRate';
import { assertProtectedContractLineCadenceUnchanged } from '../lib/billing/contractLineUpdate';
import { hourlyMinutesOrNull } from '../lib/billing/compute/hourlyTerms';
import { DEFAULT_HOURLY_MINUTES } from '../constants/billing';
import { resolveUsageMeasurementRevision } from '../lib/billing/usageMeasurementTransitions';
import { fixedMemberRateProvenance, resolveFixedMemberRatePair } from '@alga-psa/shared/billingClients/fixedMemberRate';
import {
  ContractTemplateLineNotFoundError,
  ContractTemplateLineValidationError,
  fetchContractTemplateById,
  fetchContractTemplateLineById,
  fetchContractTemplateLines,
  fetchContractTemplates,
  updateContractTemplateLineInTransaction,
  type CanonicalContractTemplateLine,
  type ContractTemplateRecord,
  type ContractTemplateWithLines,
  type ListContractTemplatesOptions,
  type UpdateContractTemplateLineInput,
  type UpdateContractTemplateLineResult,
} from './contractTemplateLineRepository';

export {
  ContractTemplateLineNotFoundError,
  ContractTemplateLineValidationError,
  fetchContractTemplateById,
  fetchContractTemplateLineById,
  fetchContractTemplateLines,
  fetchContractTemplates,
  updateContractTemplateLineInTransaction,
};
export type {
  CanonicalContractTemplateLine,
  ContractTemplateRecord,
  ContractTemplateWithLines,
  ListContractTemplatesOptions,
  UpdateContractTemplateLineInput,
  UpdateContractTemplateLineResult,
};

export type DetailedContractLine = IContractLineMapping & {
  /** False once the line was removed from its contract. Template lines carry no such state. */
  is_active?: boolean;
  contract_line_name?: string;
  contract_line_type?: string;
  description?: string | null;
  invoice_line_description?: string | null;
  invoice_line_subtitle?: string | null;
  billing_frequency?: string;
  rate?: number | null;
  enable_proration?: boolean;
  start_date?: string | null;
  end_date?: string | null;
  billing_cycle_alignment?: 'start' | 'end' | 'prorated';
  /** The line's own hourly terms; null = the per-service copy applies. */
  minimum_billable_time?: number | null;
  round_up_to_nearest?: number | null;
};

type TenantScopedKnex = Knex | Knex.Transaction;

export class ContractLineSourceNotFoundError extends Error {
  constructor(contractLineId: string) {
    super(`Base contract line ${contractLineId} not found for template snapshot`);
    this.name = 'ContractLineSourceNotFoundError';
  }
}

function tenantScopedTable(knex: TenantScopedKnex, tenant: string, table: string): Knex.QueryBuilder {
  return tenantDb(knex, tenant).table(table);
}

async function isTemplateContract(knex: TenantScopedKnex, tenant: string, contractId: string): Promise<boolean> {
  const record = await tenantScopedTable(knex, tenant, 'contract_templates')
    .where('template_id', contractId)
    .first('template_id');

  return Boolean(record);
}

function mapContractLineRow(row: any): IContractLineMapping {
  const recurringStorage = normalizeLiveRecurringStorage(row);
  return {
    tenant: recurringStorage.tenant,
    contract_id: recurringStorage.contract_id,
    contract_line_id: recurringStorage.contract_line_id,
    display_order: recurringStorage.display_order ?? 0,
    custom_rate: recurringStorage.custom_rate ?? null,
    rate_provenance: row.rate_provenance ?? null,
    billing_timing: recurringStorage.billing_timing,
    cadence_owner: recurringStorage.cadence_owner,
    location_id: row.location_id ?? null,
    created_at: recurringStorage.created_at,
  };
}

export async function fetchContractLineMappings(
  knex: TenantScopedKnex,
  tenant: string,
  contractId: string
): Promise<IContractLineMapping[]> {
  const template = await isTemplateContract(knex, tenant, contractId);

  if (template) {
    const rows = await tenantScopedTable(knex, tenant, 'contract_template_lines')
      .where('template_id', contractId)
      .orderBy('display_order', 'asc')
      .select([
        'tenant',
        'template_id as contract_id',
        'template_line_id as contract_line_id',
        'display_order',
        'custom_rate',
        'billing_timing',
        'cadence_owner',
        'created_at',
      ]);
    return rows.map(mapContractLineRow);
  }

  const rows = await tenantScopedTable(knex, tenant, 'contract_lines')
    .where('contract_id', contractId)
    .orderBy('display_order', 'asc')
    .select([
      'tenant',
      'contract_id',
      'contract_line_id',
      'display_order',
      'custom_rate',
      'rate_provenance',
      'billing_timing',
      'cadence_owner',
      'location_id',
      'created_at',
    ]);
  return rows.map(mapContractLineRow);
}

export async function fetchDetailedContractLines(
  knex: TenantScopedKnex,
  tenant: string,
  contractId: string
): Promise<DetailedContractLine[]> {
  const template = await isTemplateContract(knex, tenant, contractId);

  if (template) {
    const templateLines = await fetchContractTemplateLines(knex, tenant, contractId);
    return templateLines.map((line) => ({
      tenant: line.tenant,
      contract_id: line.contract_id,
      contract_line_id: line.contract_line_id,
      display_order: line.display_order,
      custom_rate: line.custom_rate,
      rate_provenance: null,
      billing_timing: line.billing_timing,
      cadence_owner: line.cadence_owner,
      location_id: null,
      created_at: line.created_at instanceof Date ? line.created_at.toISOString() : line.created_at,
      contract_line_name: line.contract_line_name,
      contract_line_type: line.contract_line_type,
      invoice_line_description: line.invoice_line_description,
      invoice_line_subtitle: line.invoice_line_subtitle,
      billing_frequency: line.billing_frequency,
      // The line's own hourly terms; null means the per-service copy applies.
      // Readers resolve line-first like the engine, so they have to be carried.
      minimum_billable_time: line.minimum_billable_time,
      round_up_to_nearest: line.round_up_to_nearest,
      rate: line.rate,
      enable_proration: line.enable_proration,
      billing_cycle_alignment: line.billing_cycle_alignment,
    }));
  }

  const rows = await tenantScopedTable(knex, tenant, 'contract_lines as cl')
    .where('cl.contract_id', contractId)
    .select([
      'cl.tenant',
      'cl.contract_id',
      'cl.contract_line_id',
      'cl.display_order',
      'cl.custom_rate',
      'cl.rate_provenance',
      'cl.billing_timing',
      'cl.cadence_owner',
      'cl.location_id',
      'cl.billing_profile_id',
      'cl.invoice_line_description',
      'cl.start_date',
      'cl.end_date',
      'cl.created_at',
      'cl.contract_line_name',
      'cl.contract_line_type',
      'cl.invoice_line_description',
      'cl.invoice_line_subtitle',
      'cl.description',
      'cl.billing_frequency',
      'cl.enable_proration',
      'cl.billing_cycle_alignment',
      'cl.minimum_billable_time',
      'cl.round_up_to_nearest',
      'cl.is_active',
    ])
    .orderBy('cl.display_order', 'asc');

  return rows.map((row: any) => ({
      ...mapContractLineRow(
        normalizeLiveRecurringStorage({
          ...row,
          custom_rate: row.custom_rate ?? null,
        }),
      ),
      // Only an explicit false is a removal; the column is nullable.
      is_active: row.is_active !== false,
      contract_line_name: row.contract_line_name,
      contract_line_type: row.contract_line_type,
      description: row.description ?? null,
      invoice_line_description: row.invoice_line_description ?? null,
      invoice_line_subtitle: row.invoice_line_subtitle ?? null,
      billing_frequency: row.billing_frequency,
      // Same as the template branch: the line-level terms the engine bills
      // first, so a reader resolving line-first sees the stored value.
      minimum_billable_time: hourlyMinutesOrNull(row.minimum_billable_time),
      round_up_to_nearest: hourlyMinutesOrNull(row.round_up_to_nearest),
      rate: row.custom_rate !== undefined && row.custom_rate !== null ? Number(row.custom_rate) : null,
      enable_proration: row.enable_proration ?? false,
      start_date: row.start_date ?? null,
      end_date: row.end_date ?? null,
      billing_cycle_alignment: resolveBillingCycleAlignmentForCompatibility({
        billingCycleAlignment: row.billing_cycle_alignment,
        enableProration: row.enable_proration,
      }),
  }));
}

export async function isContractLineAttached(
  knex: TenantScopedKnex,
  tenant: string,
  contractId: string,
  contractLineId: string
): Promise<boolean> {
  const template = await isTemplateContract(knex, tenant, contractId);

  if (template) {
    const record = await tenantScopedTable(knex, tenant, 'contract_template_lines')
      .where({ template_id: contractId, template_line_id: contractLineId })
      .first('template_line_id');
    return Boolean(record);
  }

  const record = await tenantScopedTable(knex, tenant, 'contract_lines')
    .where({ contract_id: contractId, contract_line_id: contractLineId })
    .first('contract_line_id');
  return Boolean(record);
}

export async function ensureTemplateLineSnapshot(
  knex: TenantScopedKnex,
  tenant: string,
  templateId: string,
  contractLineId: string,
  customRate?: number
): Promise<string> {
  const templateLine = await tenantScopedTable(knex, tenant, 'contract_template_lines')
    .where({ template_id: templateId, template_line_id: contractLineId })
    .first();

  if (templateLine) {
    await tenantScopedTable(knex, tenant, 'contract_template_lines')
      .where({ template_id: templateId, template_line_id: contractLineId })
      .update({
        custom_rate: customRate ?? templateLine.custom_rate ?? null,
        updated_at: knex.fn.now(),
      });
    return contractLineId;
  }

  const baseLine = await tenantScopedTable(knex, tenant, 'contract_lines')
    .where('contract_line_id', contractLineId)
    .first();

  if (!baseLine) {
    throw new ContractLineSourceNotFoundError(contractLineId);
  }
  await assertLiveLineMatchesTemplateCurrency(knex as any, tenant, templateId, contractLineId);

  const now = knex.fn.now();
  const existingTemplateLine = await tenantScopedTable(knex, tenant, 'contract_template_lines')
    .where('template_line_id', contractLineId)
    .first();

  const targetTemplateLineId = existingTemplateLine ? uuidv4() : contractLineId;
  // LEVERAGE: pattern recurring-storage-copy — copy sites each re-derive (billing_timing, cadence_owner) from the source row; a shared copy helper would remove the repeated per-site normalization
  const baseRecurringStorage = normalizeRecurringStorageForLineType(baseLine, baseLine.contract_line_type);

  await tenantScopedTable(knex, tenant, 'contract_template_lines').insert({
    tenant,
    template_line_id: targetTemplateLineId,
    template_id: templateId,
    template_line_name: baseLine.contract_line_name,
    description: baseLine.description ?? null,
    billing_frequency: baseLine.billing_frequency,
    line_type: baseLine.contract_line_type ?? 'Fixed',
    service_category: baseLine.service_category ?? null,
    is_active: baseLine.is_active ?? true,
    enable_overtime: baseLine.enable_overtime ?? false,
    overtime_rate: baseLine.overtime_rate ?? null,
    overtime_threshold: baseLine.overtime_threshold ?? null,
    enable_after_hours_rate: baseLine.enable_after_hours_rate ?? false,
    after_hours_multiplier: baseLine.after_hours_multiplier ?? null,
    minimum_billable_time: null,
    round_up_to_nearest: null,
    created_at: baseLine.created_at ?? now,
    updated_at: now,
    custom_rate: customRate ?? baseLine.custom_rate ?? null,
    display_order: baseLine.display_order ?? 0,
    billing_timing: baseRecurringStorage.billing_timing,
    cadence_owner: baseRecurringStorage.cadence_owner,
  });

  // Prepaid Block overlay (Hourly line + config row) rides along with the template line.
  await snapshotContractLinePrepaidBlockToTemplateLine(knex, tenant, contractLineId, targetTemplateLineId);

  return targetTemplateLineId;
}

// ---------------------------------------------------------------------------
// Template line -> live contract line (the ONE clone routine)
// ---------------------------------------------------------------------------

/**
 * Per-service edit applied while cloning. `rate` is cents in the contract's
 * currency and means, by line type: Fixed = the member's base rate, Hourly =
 * hourly rate, Usage = unit rate. `null` explicitly clears a rate (Fixed then
 * follows the catalog); `undefined` keeps the template/currency-resolved value.
 */
export interface TemplateLineServiceEdit {
  service_id: string;
  quantity?: number | null;
  rate?: number | null;
  /** Hourly service overtime rate (slot `member_overtime_rate`), cents. `null` clears it. */
  overtime_rate?: number | null;
  /** Legacy per-service bucket overage (slot `legacy_bucket_overage_rate`), cents. `null` clears it. */
  bucket_overage_rate?: number | null;
}

/**
 * Line-level edits the wizard applies on top of a faithful clone. Anything left
 * `undefined` is copied from the template unchanged.
 */
export interface TemplateLineEdits {
  line_name?: string;
  billing_frequency?: string;
  /** Fixed lines only; cents. `null` clears the line rate (line follows catalog). */
  fixed_base_rate?: number | null;
  /** Line overtime rate (slot `line_overtime_rate`), cents. `null` clears it. */
  overtime_rate?: number | null;
  /** Pool overage rates keyed by TEMPLATE pool id (slot `bucket_overage_rate`), cents. `null` clears it. */
  bucket_overage_rates?: Array<{ bucket_id: string; rate: number | null }>;
  minimum_billable_time?: number | null;
  round_up_to_nearest?: number | null;
  services?: TemplateLineServiceEdit[];
  /**
   * The user's answer when this template line bills on the client schedule at a
   * frequency the client's cycle does not match: bill it on the contract's own
   * schedule at the authored frequency, or bill that rate every client period.
   */
  divergent_frequency_resolution?: DivergentFrequencyResolution;
}

export interface CloneTemplateLineOptions {
  /** Explicit line rate in cents (the `addContractLine` API argument). */
  customRate?: number;
  /**
   * Contract currency. When set, a service the template carries no rate for is
   * resolved from the catalog in THIS currency only (mode default, then latest
   * effective `service_prices` row). The untagged legacy
   * `service_catalog.default_rate` is never consulted, so a missing price is
   * never silently filled with a USD amount.
   */
  currencyCode?: string;
  /** Wizard edits keyed by nothing but this line (the caller picks the line). */
  edits?: TemplateLineEdits;
  /** Overrides the template line's display order. */
  displayOrder?: number;
  /**
   * `clients.billing_cycle` of the destination contract's client. When the
   * template line bills on the client schedule at a different frequency the copy
   * needs an explicit `divergentFrequencyResolution`; without one the clone
   * throws a choice-required `ClientCadenceFrequencyNotAllowedError` and the
   * transaction writes nothing.
   */
  clientBillingCycle?: string | null;
  divergentFrequencyResolution?: DivergentFrequencyResolution;
  /**
   * Template amounts resolved for the contract currency (see
   * `resolveTemplateAmounts`). Resolve once per template and pass it to every
   * line; when omitted the clone resolves it itself from `currencyCode` (or the
   * template's base currency when no currency is given). Every amount the clone
   * writes comes from this map, never from a template amount column.
   */
  amounts?: ResolvedTemplateAmounts;
}

export interface UnpricedTemplateService {
  service_id: string;
  service_name: string;
}

export interface CloneTemplateLineResult {
  contract_line_id: string;
  /**
   * Services that ended up with no rate anywhere: none from the edit, the
   * template or the client-currency catalog, and (for fixed members) no line
   * rate and no `service_prices` row in the currency. Only populated when
   * `currencyCode` was supplied.
   */
  unpriced_services: UnpricedTemplateService[];
  /**
   * Every REQUIRED amount slot that ended with no amount in the target currency
   * (after edits, the resolved slot amounts and, for members, the catalog). Only
   * populated when `currencyCode` was supplied.
   */
  unset_amounts: UnsetTemplateAmount[];
  /**
   * What the clone actually wrote per slot, in the contract currency (cents):
   * the final value after edits, re-split and catalog prefill. Keys are slot
   * keys of the template's current structure (incl. derived bundle shares, which
   * are not `required`; filter with `amounts.slots` when building a price set).
   */
  written_amounts: Record<string, number>;
}

export interface UnsetTemplateAmount {
  slot_key: string;
  slot_kind: TemplateAmountSlotKind;
  template_line_id: string;
  service_id: string | null;
  bucket_id: string | null;
  label: string;
}

type ServicePricingMode = 'fixed' | 'hourly' | 'usage';

export interface CurrencyCatalogRates {
  /** `service_catalog_mode_defaults` rows for the line's billing mode. */
  modeDefaults: Map<string, number>;
  /** Newest `service_prices` row effective today, per service. */
  currentPrices: Map<string, number>;
  /**
   * Services with ANY `service_prices` row in the currency. This is what the
   * wizard's existing "has pricing in this currency" check accepts, and what a
   * Fixed member with no stored rate resolves against at billing time.
   */
  pricedServiceIds: Set<string>;
}

/**
 * Catalog rates for `serviceIds` in exactly `currencyCode`. Never reads the
 * currency-untagged legacy `service_catalog.default_rate`.
 */
export async function fetchCurrencyCatalogRates(
  knex: TenantScopedKnex,
  tenant: string,
  serviceIds: string[],
  mode: ServicePricingMode,
  currencyCode: string,
): Promise<CurrencyCatalogRates> {
  const modeDefaults = new Map<string, number>();
  const currentPrices = new Map<string, number>();
  const pricedServiceIds = new Set<string>();
  const unique = Array.from(new Set(serviceIds.filter(Boolean)));
  if (unique.length === 0) {
    return { modeDefaults, currentPrices, pricedServiceIds };
  }

  const priceRows = await tenantScopedTable(knex, tenant, 'service_prices')
    .where({ currency_code: currencyCode })
    .whereIn('service_id', unique)
    .select('service_id', 'rate', 'effective_date');
  const today = new Date().toISOString().slice(0, 10);
  const latestByService = new Map<string, { effective: string; rate: number }>();
  for (const row of priceRows as Array<{ service_id: string; rate: unknown; effective_date: unknown }>) {
    pricedServiceIds.add(row.service_id);
    const effective =
      row.effective_date instanceof Date
        ? row.effective_date.toISOString().slice(0, 10)
        : String(row.effective_date ?? '1970-01-01').slice(0, 10);
    const rate = positiveCentsOrNull(row.rate);
    if (effective > today || rate === null) continue;
    const current = latestByService.get(row.service_id);
    if (!current || effective > current.effective) {
      latestByService.set(row.service_id, { effective, rate });
    }
  }
  latestByService.forEach((value, serviceId) => currentPrices.set(serviceId, value.rate));

  const modeRows = await tenantScopedTable(knex, tenant, 'service_catalog_mode_defaults')
    .where({ billing_mode: mode, currency_code: currencyCode })
    .whereIn('service_id', unique)
    .select('service_id', 'rate');
  for (const row of modeRows as Array<{ service_id: string; rate: unknown }>) {
    const rate = positiveCentsOrNull(row.rate);
    if (rate !== null) modeDefaults.set(row.service_id, rate);
  }

  return { modeDefaults, currentPrices, pricedServiceIds };
}

// ---------------------------------------------------------------------------
// Line-clone writers (one set, two readers)
//
// Everything a clone WRITES onto a live contract line lives here, behind plain
// value specs. `cloneTemplateLineToContract` feeds them from the template tables
// (resolving amounts per currency on the way); `cloneContractLineToContract`
// feeds them from a live `contract_lines` reader, verbatim and same-currency.
// A new copied column belongs in one of these writers, never in a third copy.
// ---------------------------------------------------------------------------

/** Verbatim numeric copy: pg numerics arrive as strings and must not be rounded. */
const numericOrNull = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const numeric = typeof value === 'string' ? Number.parseFloat(value) : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
};

export interface ClonedContractLineRowSpec {
  contract_line_id: string;
  contract_id: string;
  contract_line_name: string;
  description: string | null;
  invoice_line_description: string | null;
  invoice_line_subtitle: string | null;
  billing_frequency: string;
  is_custom: boolean;
  contract_line_type: string;
  service_category: string | null;
  is_active: boolean;
  enable_overtime: boolean;
  overtime_rate: number | null;
  overtime_threshold: number | null;
  enable_after_hours_rate: boolean;
  after_hours_multiplier: number | null;
  minimum_billable_time: number | null;
  round_up_to_nearest: number | null;
  custom_rate: number | null;
  rate_provenance: string;
  display_order: number;
  billing_timing: string;
  cadence_owner: string;
  enable_proration: boolean;
  billing_cycle_alignment: 'start' | 'end' | 'prorated';
  /** Live lines only (templates carry no location). */
  location_id?: string | null;
  /** Live lines only: step 2 of invoice profile resolution (templates carry none). */
  billing_profile_id?: string | null;
  /**
   * Authored line window end (live clone only). Omitted — the line runs for the whole target
   * term — unless the caller carries a source line's own end date over (see
   * {@link CloneContractLineOptions.lineEndDate}).
   */
  end_date?: string | null;
}

async function writeClonedContractLineRow(
  trx: TenantScopedKnex,
  tenant: string,
  spec: ClonedContractLineRowSpec,
  now: unknown,
): Promise<void> {
  const { location_id, billing_profile_id, end_date, ...row } = spec;
  await tenantScopedTable(trx, tenant, 'contract_lines').insert({
    tenant,
    ...row,
    ...(location_id === undefined ? {} : { location_id }),
    ...(billing_profile_id === undefined ? {} : { billing_profile_id }),
    ...(end_date === undefined ? {} : { end_date }),
    is_template: false,
    created_at: now,
    updated_at: now,
  });
}

async function writeClonedLineService(
  trx: TenantScopedKnex,
  tenant: string,
  spec: { contract_line_id: string; service_id: string; quantity: number | null; custom_rate: number | null },
): Promise<void> {
  // contract_line_services has no timestamp columns.
  await tenantScopedTable(trx, tenant, 'contract_line_services')
    .insert({
      tenant,
      contract_line_id: spec.contract_line_id,
      service_id: spec.service_id,
      quantity: spec.quantity,
      custom_rate: spec.custom_rate,
    })
    .onConflict(['tenant', 'service_id', 'contract_line_id'])
    .merge({ quantity: spec.quantity, custom_rate: spec.custom_rate });
}

export interface ClonedServiceConfigurationSpec {
  config_id: string;
  contract_line_id: string;
  service_id: string;
  configuration_type: string;
  usage_pool_only?: boolean;
  bucket_membership_only?: boolean;
  /** Configuration-row rate (Usage convention); Fixed/Hourly keep it null. */
  custom_rate: number | null;
  quantity: number | null;
  created_at?: unknown;
  fixed?: {
    base_rate: number | null;
    base_rate_basis?: 'per_unit' | 'share' | null;
    pricing_basis: string | null;
    rate_provenance: string | null;
  } | null;
  hourly?: {
    hourly_rate: number | null;
    minimum_billable_time: number | null;
    round_up_to_nearest: number | null;
    enable_overtime: boolean;
    overtime_rate: number | null;
    overtime_threshold: number | null;
    enable_after_hours_rate: boolean;
    after_hours_multiplier: number | null;
    user_type_rates?: Array<{ user_type: string; rate: number }>;
  } | null;
  usage?: {
    unit_of_measure?: string | null;
    unit_code?: string | null;
    enable_tiered_pricing: boolean;
    minimum_usage: number | null;
    base_rate: number | null;
    /**
     * How the configuration is measured in a service period: dated entries
     * ('additive') or one replaceable count per period ('period_total'). Omitted
     * (templates carry no mode) keeps the column default, 'additive'.
     */
    measurement_mode?: 'additive' | 'period_total' | null;
    /** Tiered-pricing bands, re-keyed on write. Templates carry none. */
    rate_tiers?: Array<{ min_quantity: number; max_quantity: number | null; rate: number }>;
  } | null;
}

/**
 * The configuration row plus whichever typed config rows the line carries. Two live
 * tables hold hourly state: `_hourly_configs` (plural) has the rate and rounding the
 * engine reads, the singular `_hourly_config` the overtime / after-hours terms.
 */
async function writeClonedServiceConfiguration(
  trx: TenantScopedKnex,
  tenant: string,
  spec: ClonedServiceConfigurationSpec,
  now: unknown,
): Promise<void> {
  await tenantScopedTable(trx, tenant, 'contract_line_service_configuration').insert({
    tenant,
    config_id: spec.config_id,
    contract_line_id: spec.contract_line_id,
    service_id: spec.service_id,
    configuration_type: spec.configuration_type,
    ...(spec.usage_pool_only ? { usage_pool_only: true } : {}),
    ...(spec.bucket_membership_only ? { bucket_membership_only: true } : {}),
    custom_rate: spec.custom_rate,
    quantity: spec.quantity,
    created_at: spec.created_at ?? now,
    updated_at: now,
  });

  if (spec.fixed) {
    const rate = resolveFixedMemberRatePair({
      base_rate: spec.fixed.base_rate,
      base_rate_basis: spec.fixed.base_rate_basis ?? 'per_unit',
      pricing_basis: spec.fixed.pricing_basis ?? null,
    });
    await tenantScopedTable(trx, tenant, 'contract_line_service_fixed_config').insert({
      tenant,
      config_id: spec.config_id,
      ...rate,
      rate_provenance: spec.fixed.rate_provenance ?? fixedMemberRateProvenance(rate),
      pricing_basis: spec.fixed.pricing_basis ?? null,
      created_at: now,
      updated_at: now,
    });
  }

  if (spec.hourly) {
    await tenantScopedTable(trx, tenant, 'contract_line_service_hourly_configs').insert({
      tenant,
      config_id: spec.config_id,
      hourly_rate: spec.hourly.hourly_rate,
      hourly_rate_explicit_zero: spec.hourly.hourly_rate === 0,
      minimum_billable_time: spec.hourly.minimum_billable_time ?? 0,
      round_up_to_nearest: spec.hourly.round_up_to_nearest ?? 0,
      created_at: now,
      updated_at: now,
    });
    await tenantScopedTable(trx, tenant, 'contract_line_service_hourly_config').insert({
      tenant,
      config_id: spec.config_id,
      minimum_billable_time: spec.hourly.minimum_billable_time ?? 0,
      round_up_to_nearest: spec.hourly.round_up_to_nearest ?? 0,
      enable_overtime: spec.hourly.enable_overtime,
      overtime_rate: spec.hourly.overtime_rate,
      overtime_threshold: spec.hourly.overtime_threshold,
      enable_after_hours_rate: spec.hourly.enable_after_hours_rate,
      after_hours_multiplier: spec.hourly.after_hours_multiplier,
      created_at: now,
      updated_at: now,
    });
    for (const override of spec.hourly.user_type_rates ?? []) {
      await tenantScopedTable(trx, tenant, 'user_type_rates').insert({
        tenant,
        rate_id: uuidv4(),
        config_id: spec.config_id,
        user_type: override.user_type,
        rate: override.rate,
        created_at: now,
        updated_at: now,
      });
    }
  }

  if (spec.usage) {
    await tenantScopedTable(trx, tenant, 'contract_line_service_usage_config').insert({
      tenant,
      config_id: spec.config_id,
      ...withUnitCode({
        unit_of_measure: spec.usage.unit_of_measure ?? undefined,
        unit_code: spec.usage.unit_code ?? undefined,
      }),
      enable_tiered_pricing: spec.usage.enable_tiered_pricing,
      minimum_usage: spec.usage.minimum_usage ?? 0,
      base_rate: spec.usage.base_rate,
      // Usage semantics are part of the configuration, not a label: a clone that
      // dropped the mode would silently rebill a period-total service as additive.
      measurement_mode: spec.usage.measurement_mode ?? 'additive',
      created_at: now,
      updated_at: now,
    });

    for (const tier of spec.usage.rate_tiers ?? []) {
      // tier_id is unique per tenant, so each clone gets its own band rows.
      await tenantScopedTable(trx, tenant, 'contract_line_service_rate_tiers').insert({
        tenant,
        tier_id: uuidv4(),
        config_id: spec.config_id,
        min_quantity: tier.min_quantity,
        max_quantity: tier.max_quantity,
        rate: tier.rate,
        created_at: now,
        updated_at: now,
      });
    }
  }
}

async function writeClonedLineServiceDefault(
  trx: TenantScopedKnex,
  tenant: string,
  spec: {
    contract_line_id: string;
    service_id: string;
    line_type: string | null;
    default_tax_behavior: string | null;
    metadata: unknown;
    created_at?: unknown;
  },
  now: unknown,
): Promise<void> {
  await tenantScopedTable(trx, tenant, 'contract_line_service_defaults').insert({
    tenant,
    // Fresh id: default_id is unique per tenant, so reusing the source's id
    // made a second clone of the same line fail on the primary key.
    default_id: uuidv4(),
    contract_line_id: spec.contract_line_id,
    service_id: spec.service_id,
    line_type: spec.line_type ?? null,
    default_tax_behavior: spec.default_tax_behavior ?? null,
    metadata: spec.metadata ?? null,
    created_at: spec.created_at ?? now,
    updated_at: now,
  });
}

/**
 * Clone one template line into a live contract line, copying EVERYTHING the
 * template stores: name, frequency, recurring timing, line rate, fixed config,
 * hourly/overtime/after-hours terms, every service with its per-service rate,
 * per-service hourly/usage/fixed configs, bucket pools and line defaults.
 *
 * This is the single template-to-contract clone. `addContractLine` and the
 * contract wizard both call it; do not grow a second routine.
 *
 * Rates are cents. Rate precedence per member: wizard edit > resolved
 * template slot amount (`options.amounts`) > client-currency catalog (only when
 * `options.currencyCode` is given). A template amount is never used in a currency
 * it was not authored in: the slot map holds only amounts valid in the target. A rate
 * with no source is left unset (Fixed: `inherited`/null so it follows the
 * catalog; Hourly/Usage: stored as 0 because the column is NOT NULL) and is
 * reported in `unpriced_services` for the caller to reject or accept.
 *
 * Runs on the caller's transaction and touches only `tenant` rows. Usage tiers
 * are NOT cloned: templates have no tier storage (see draftSummary).
 */
// LEVERAGE: friction template-clone-substrate — this is the ONE faithful template->contract line clone (wizard + addContractLine). shared/billingClients/templateClone.ts, billing/lib/billing/utils/templateClone.ts and three other callers still run older divergent clones; they should call this or a layer beneath it.
export async function cloneTemplateLineToContract(
  trx: TenantScopedKnex,
  tenant: string,
  contractId: string,
  templateLineId: string,
  options: CloneTemplateLineOptions = {},
): Promise<CloneTemplateLineResult> {
  const templateLine = await tenantScopedTable(trx, tenant, 'contract_template_lines')
    .where('template_line_id', templateLineId)
    .first();

  if (!templateLine) {
    throw new ContractTemplateLineNotFoundError(templateLineId);
  }

  const edits = options.edits ?? {};
  const lineType: string = templateLine.line_type ?? 'Fixed';
  const now = trx.fn.now();
  const amounts =
    options.amounts ??
    (await resolveTemplateAmounts(trx, tenant, templateLine.template_id, options.currencyCode ?? null));
  const slotByKey = new Map<string, TemplateAmountSlot>(amounts.slots.map((slot) => [slot.slot_key, slot]));
  const writtenAmounts: Record<string, number> = {};
  const unsetAmounts: UnsetTemplateAmount[] = [];
  // Record the final value of a slot (or, when required and empty, report it).
  // `coveredElsewhere` = no stored amount but the value follows the live catalog.
  const recordSlot = (slotKey: string, value: number | null, coveredElsewhere = false) => {
    const slot = slotByKey.get(slotKey);
    if (!slot) return;
    if (value !== null) {
      writtenAmounts[slotKey] = value;
    } else if (slot.required && options.currencyCode && !coveredElsewhere) {
      unsetAmounts.push({
        slot_key: slot.slot_key,
        slot_kind: slot.slot_kind,
        template_line_id: slot.template_line_id,
        service_id: slot.service_id,
        bucket_id: slot.bucket_id,
        label: slot.label,
      });
    }
  };
  const newContractLineId = uuidv4();

  const templateFixedConfig = await tenantScopedTable(trx, tenant, 'contract_template_line_fixed_config')
    .where('template_line_id', templateLineId)
    .first();
  const templateServices = await tenantScopedTable(trx, tenant, 'contract_template_line_services')
    .where('template_line_id', templateLineId)
    .orderBy('display_order', 'asc');
  const templateConfigurations = await tenantScopedTable(trx, tenant, 'contract_template_line_service_configuration')
    .where('template_line_id', templateLineId);

  // Per-service fixed config: pricing basis and, for a per-seat member, its unit rate.
  const templateServiceFixedConfigs = templateConfigurations.length
    ? await tenantScopedTable(trx, tenant, 'contract_template_line_service_fixed_config')
        .whereIn('config_id', templateConfigurations.map((c: any) => c.config_id))
    : [];
  const serviceFixedByConfigId = new Map<string, any>(
    (templateServiceFixedConfigs as any[]).map((row) => [row.config_id, row]),
  );
  const unitServiceIds = new Set<string>(
    (templateConfigurations as any[])
      .filter((c) => serviceFixedByConfigId.get(c.config_id)?.pricing_basis === 'unit')
      .map((c) => c.service_id as string),
  );

  const serviceIds = templateServices.map((s: any) => s.service_id as string);
  const catalogRows = serviceIds.length
    ? await tenantScopedTable(trx, tenant, 'service_catalog')
        .whereIn('service_id', serviceIds)
        .select('service_id', 'service_name')
    : [];
  const serviceNameById = new Map<string, string>(
    (catalogRows as Array<{ service_id: string; service_name: string }>).map((r) => [r.service_id, r.service_name]),
  );

  const pricingMode: ServicePricingMode =
    lineType === 'Hourly' ? 'hourly' : lineType === 'Usage' ? 'usage' : 'fixed';
  const currencyRates = options.currencyCode
    ? await fetchCurrencyCatalogRates(trx, tenant, serviceIds, pricingMode, options.currencyCode)
    : null;

  const serviceEditById = new Map<string, TemplateLineServiceEdit>();
  for (const serviceEdit of edits.services ?? []) {
    if (serviceEdit?.service_id) serviceEditById.set(serviceEdit.service_id, serviceEdit);
  }

  // ----- line-level rate (Fixed) -------------------------------------------
  const lineRateSlotKey = templateAmountSlotKey('line_base_rate', { template_line_id: templateLineId });
  const templateLineRate = amounts.amountBySlot.get(lineRateSlotKey) ?? null;
  // undefined = nothing explicit; null = explicitly cleared (line follows catalog).
  let explicitLineRate: number | null | undefined;
  if (edits.fixed_base_rate !== undefined) {
    // A $0 line rate is an intentional snapshot when the template carries a $0
    // slot; in a foreign currency the operator must be able to enter that 0.
    explicitLineRate =
      edits.fixed_base_rate === 0 && amounts.source !== 'base' && slotByKey.has(lineRateSlotKey)
        ? 0
        : positiveCentsOrNull(edits.fixed_base_rate);
  } else if (options.customRate !== undefined) {
    explicitLineRate = nonNegativeCentsOrNull(options.customRate);
  }
  const effectiveLineRate: number | null =
    explicitLineRate !== undefined
      ? explicitLineRate
      : resolveClonedRate({
          explicitRate: null,
          templateRate: templateLineRate,
          templateBaseRate: null,
          // Templates carry no provenance label; a stored positive rate is an
          // intentional snapshot (custom), otherwise the line follows the catalog.
          templateProvenance: templateLineRate != null ? 'custom' : 'inherited',
        }).rateCents;

  // ----- overtime (F) ----------------------------------------------------------
  const lineOvertimeSlotKey = templateAmountSlotKey('line_overtime_rate', { template_line_id: templateLineId });
  const lineOvertimeRate: number | null =
    edits.overtime_rate !== undefined
      ? nonNegativeCentsOrNull(edits.overtime_rate)
      : amounts.amountBySlot.get(lineOvertimeSlotKey) ?? null;

  const templateBillingCycleAlignment = resolveBillingCycleAlignmentForCompatibility({
    billingCycleAlignment: templateFixedConfig?.billing_cycle_alignment,
    enableProration: templateFixedConfig?.enable_proration,
  });
  // A template line authored "quarterly, 900.00" on the client schedule would
  // bill 900.00 every client period. The template line's own cadence owner
  // decides: a contract-cadence line copies through untouched; a client-cadence
  // one takes the client's cycle, or the resolution the caller collected.
  const copiedCadence = resolveCopiedClientCadenceFrequency({
    sourceCadenceOwner: templateLine.cadence_owner,
    sourceBillingFrequency: edits.billing_frequency ?? templateLine.billing_frequency,
    authoredRate: effectiveLineRate,
    clientBillingCycle: options.clientBillingCycle ?? null,
    resolution: edits.divergent_frequency_resolution ?? options.divergentFrequencyResolution,
  });
  // LEVERAGE: pattern recurring-storage-copy — copy sites each re-derive (billing_timing, cadence_owner) from the source row; a shared copy helper would remove the repeated per-site normalization
  const templateRecurringStorage = normalizeRecurringStorageForLineType({
    billing_timing: templateLine.billing_timing,
    cadence_owner: copiedCadence.cadence_owner,
  }, lineType);

  const minimumBillableTime =
    edits.minimum_billable_time !== undefined ? edits.minimum_billable_time : templateLine.minimum_billable_time ?? null;
  const roundUpToNearest =
    edits.round_up_to_nearest !== undefined ? edits.round_up_to_nearest : templateLine.round_up_to_nearest ?? null;

  // Template-derived live lines copy recurring timing at clone time.
  // Later template edits are provenance only and must not retroactively rewrite
  // cadence_owner or billing_timing on already-created contract lines.
  await writeClonedContractLineRow(trx, tenant, {
    contract_line_id: newContractLineId,
    contract_id: contractId,
    contract_line_name: edits.line_name?.trim() ? edits.line_name.trim() : templateLine.template_line_name,
    description: templateLine.description ?? null,
    invoice_line_description: templateLine.invoice_line_description ?? null,
    invoice_line_subtitle: templateLine.invoice_line_subtitle ?? null,
    billing_frequency: copiedCadence.billing_frequency ?? edits.billing_frequency ?? templateLine.billing_frequency,
    is_custom: false,
    contract_line_type: lineType,
    service_category: templateLine.service_category ?? null,
    is_active: templateLine.is_active ?? true,
    enable_overtime: templateLine.enable_overtime ?? false,
    overtime_rate: lineOvertimeRate,
    overtime_threshold: templateLine.overtime_threshold ?? null,
    enable_after_hours_rate: templateLine.enable_after_hours_rate ?? false,
    after_hours_multiplier: templateLine.after_hours_multiplier ?? null,
    minimum_billable_time: minimumBillableTime,
    round_up_to_nearest: roundUpToNearest,
    custom_rate: effectiveLineRate,
    rate_provenance: effectiveLineRate === null ? 'inherited' : 'custom',
    display_order: options.displayOrder ?? templateLine.display_order ?? 0,
    billing_timing: templateRecurringStorage.billing_timing,
    cadence_owner: templateRecurringStorage.cadence_owner,
    enable_proration: templateFixedConfig?.enable_proration ?? false,
    billing_cycle_alignment: templateBillingCycleAlignment,
  }, now);

  // Full pool config round-trip: clone the line's template pools (scope incl.
  // catch-all, membership, multipliers, schedule, after-hours rule) when the
  // template carries them, and skip the legacy per-config bucket clone below.
  // Pool overage comes from the resolved slot map (edit > slot); a pool with no
  // amount in the contract currency is stored as 0 (NOT NULL column) and, when
  // its slot is required, reported in `unset_amounts`.
  const poolOverageByTemplateBucketId = new Map<string, number | null>();
  for (const slot of amounts.slots) {
    if (slot.slot_kind === 'bucket_overage_rate' && slot.template_line_id === templateLineId && slot.bucket_id) {
      poolOverageByTemplateBucketId.set(slot.bucket_id, amounts.amountBySlot.get(slot.slot_key) ?? null);
    }
  }
  for (const poolEdit of edits.bucket_overage_rates ?? []) {
    if (poolEdit?.bucket_id) {
      poolOverageByTemplateBucketId.set(poolEdit.bucket_id, nonNegativeCentsOrNull(poolEdit.rate));
    }
  }
  const clonedPools = await cloneTemplateLinePoolsDetailed(
    trx,
    tenant,
    templateLineId,
    newContractLineId,
    poolOverageByTemplateBucketId,
  );
  const hasTemplatePools = clonedPools.hasPools;
  for (const pool of clonedPools.pools) {
    recordSlot(
      templateAmountSlotKey('bucket_overage_rate', { template_line_id: templateLineId, bucket_id: pool.template_bucket_id }),
      pool.overage_unset ? null : pool.overage_rate,
    );
  }
  recordSlot(lineRateSlotKey, effectiveLineRate);
  recordSlot(lineOvertimeSlotKey, lineOvertimeRate);

  // Proportional shares of an edited line rate, so per-member rates stay
  // consistent with the line rate (same allocation the wizard uses). Only
  // bundle members share the line rate; a per-seat member bills
  // quantity x unit rate on its own.
  const bundleServices = templateServices.filter((s: any) => !unitServiceIds.has(s.service_id));
  const anyServiceRateEdit = (edits.services ?? []).some((s) => s.rate !== undefined);
  // A line rate that did not come from the template's own (base-currency)
  // columns - a price set, an explicit rate, or the mismatch fallback - re-splits
  // across bundle members exactly like an edited rate, unless the price set
  // carries explicit member shares for this line.
  const hasExplicitBundleShares = bundleServices.some((s: any) =>
    amounts.amountBySlot.has(
      templateAmountSlotKey('member_rate', { template_line_id: templateLineId, service_id: s.service_id }),
    ),
  );
  const lineRateEdited =
    effectiveLineRate !== null &&
    (edits.fixed_base_rate !== undefined ||
      (amounts.source !== 'base' && !hasExplicitBundleShares));
  const memberQuantity = (service: any): number => {
    const edit = serviceEditById.get(service.service_id);
    const quantity = edit?.quantity !== undefined ? edit.quantity : service.quantity;
    return quantity != null && Number(quantity) > 0 ? Number(quantity) : 1;
  };
  const totalQuantity = bundleServices.reduce((sum: number, s: any) => sum + memberQuantity(s), 0) || 1;
  let allocated = 0;

  const unpricedServices: UnpricedTemplateService[] = [];

  for (const service of templateServices) {
    const edit = serviceEditById.get(service.service_id);
    const isUnitMember = unitServiceIds.has(service.service_id);
    const configurations = templateConfigurations.filter((c: any) => c.service_id === service.service_id);
    const configuration = configurations[0];

    const quantityEdited = edit?.quantity !== undefined;
    const quantity: number | null = quantityEdited
      ? edit!.quantity ?? null
      : service.quantity ?? configuration?.quantity ?? null;

    const typedByConfigId = new Map<string, { hourly?: any; usage?: any }>();
    for (const templateConfiguration of configurations as any[]) {
      typedByConfigId.set(templateConfiguration.config_id, {
        hourly: await tenantScopedTable(trx, tenant, 'contract_template_line_service_hourly_config')
          .where('config_id', templateConfiguration.config_id)
          .first(),
        usage: await tenantScopedTable(trx, tenant, 'contract_template_line_service_usage_config')
          .where('config_id', templateConfiguration.config_id)
          .first(),
      });
    }
    // ----- resolve the member rate ----------------------------------------
    const memberSlotKey = templateAmountSlotKey('member_rate', {
      template_line_id: templateLineId,
      service_id: service.service_id,
    });
    const poolOnlyUsage = configuration?.usage_pool_only === true;
    const normalizeMemberRate = lineType === 'Hourly' || poolOnlyUsage ? nonNegativeCentsOrNull : positiveCentsOrNull;
    const templateMemberRate = normalizeMemberRate(amounts.amountBySlot.get(memberSlotKey));

    let memberRate: number | null;
    let rateFromEdit = false;
    // What the stored Fixed member number means (see fixedMemberRate.ts): a
    // seat's rate is per unit; a bundle member's stored number is its share of
    // the line total, except a fixed-mode default below, which is a catalog
    // price per unit.
    let memberRateBasis: 'per_unit' | 'share' = isUnitMember ? 'per_unit' : 'share';
    if (edit && edit.rate !== undefined) {
      memberRate = normalizeMemberRate(edit.rate);
      rateFromEdit = true;
    } else if (lineType === 'Fixed' && lineRateEdited && !anyServiceRateEdit && !isUnitMember) {
      // The line rate was edited: re-split it across bundle members by quantity.
      const share = memberQuantity(service) / totalQuantity;
      if (service === bundleServices[bundleServices.length - 1]) {
        memberRate = (effectiveLineRate as number) - allocated;
      } else {
        memberRate = Math.round((effectiveLineRate as number) * share);
        allocated += memberRate;
      }
      rateFromEdit = true;
    } else {
      memberRate = templateMemberRate;
    }
    // Mode-specific defaults are authoring values. A generic Hourly price
    // stays live and is resolved in the contract currency at billing time.
    if (memberRate === null && !rateFromEdit && currencyRates && !poolOnlyUsage) {
      if (lineType === 'Fixed') memberRateBasis = 'per_unit';
      memberRate = currencyRates.modeDefaults.get(service.service_id)
        ?? (lineType === 'Usage' ? currencyRates.currentPrices.get(service.service_id) : null)
        ?? null;
    }

    const coveredByCatalog =
      lineType === 'Bucket' || poolOnlyUsage || ((lineType === 'Fixed' || lineType === 'Hourly') && (currencyRates?.pricedServiceIds.has(service.service_id) ?? false));
    if (currencyRates && memberRate === null) {
      const coveredByLineRate = lineType === 'Fixed' && !isUnitMember && effectiveLineRate !== null;
      if (!coveredByLineRate && !coveredByCatalog) {
        unpricedServices.push({
          service_id: service.service_id,
          service_name: serviceNameById.get(service.service_id) ?? service.service_id,
        });
      }
    }
    recordSlot(memberSlotKey, memberRate, coveredByCatalog);

    // ----- contract_line_services -----------------------------------------
    await writeClonedLineService(trx, tenant, {
      contract_line_id: newContractLineId,
      service_id: service.service_id,
      quantity,
      custom_rate: memberRate,
    });

    // ----- contract_line_service_configuration (+ typed configs) ----------
    if (configurations.length === 0) {
      await ensureContractLineServiceConfiguration(trx, tenant, newContractLineId, service.service_id, memberRate);
    }
    // Every template configuration row is cloned.
    for (const templateConfiguration of configurations as any[]) {
      const newConfigId = uuidv4();
      const configurationType: string = templateConfiguration.configuration_type ?? lineType;
      const templateHourly = typedByConfigId.get(templateConfiguration.config_id)?.hourly;
      const templateUsage = typedByConfigId.get(templateConfiguration.config_id)?.usage;

      // Convention (matches wizard-authored lines): Fixed rates live in
      // contract_line_service_fixed_config.base_rate, Usage rates on the
      // configuration row (and usage config), Hourly rates on the hourly
      // config row.
      const fixedSpec: ClonedServiceConfigurationSpec['fixed'] =
        configurationType === 'Fixed'
          ? {
              base_rate: memberRate,
              base_rate_basis: memberRateBasis,
              pricing_basis:
                serviceFixedByConfigId.get(templateConfiguration.config_id)?.pricing_basis === 'unit'
                  ? 'unit'
                  : 'bundle',
              rate_provenance: null,
            }
          : null;

      let hourlySpec: ClonedServiceConfigurationSpec['hourly'] = null;
      if (configurationType === 'Hourly' || templateHourly) {
        const hourlyMinimum =
          edits.minimum_billable_time !== undefined
            ? edits.minimum_billable_time
            : templateHourly?.minimum_billable_time ?? templateLine.minimum_billable_time ?? DEFAULT_HOURLY_MINUTES;
        const hourlyRoundUp =
          edits.round_up_to_nearest !== undefined
            ? edits.round_up_to_nearest
            : templateHourly?.round_up_to_nearest ?? templateLine.round_up_to_nearest ?? DEFAULT_HOURLY_MINUTES;

        // Overtime precedence: edit > resolved slot amount > the line's resolved
        // overtime rate (same fallback the template columns had).
        const memberOvertimeKey = templateAmountSlotKey('member_overtime_rate', {
          template_line_id: templateLineId,
          service_id: service.service_id,
        });
        const memberOvertime: number | null =
          edit && edit.overtime_rate !== undefined
            ? nonNegativeCentsOrNull(edit.overtime_rate)
            : amounts.amountBySlot.get(memberOvertimeKey) ?? lineOvertimeRate;
        recordSlot(memberOvertimeKey, memberOvertime);

        hourlySpec = {
          hourly_rate: memberRate,
          minimum_billable_time: hourlyMinimum ?? 0,
          round_up_to_nearest: hourlyRoundUp ?? 0,
          enable_overtime: templateHourly?.enable_overtime ?? templateLine.enable_overtime ?? false,
          overtime_rate: memberOvertime,
          overtime_threshold: templateHourly?.overtime_threshold ?? templateLine.overtime_threshold ?? null,
          enable_after_hours_rate:
            templateHourly?.enable_after_hours_rate ?? templateLine.enable_after_hours_rate ?? false,
          after_hours_multiplier:
            templateHourly?.after_hours_multiplier ?? templateLine.after_hours_multiplier ?? null,
        };
      }

      const usageSpec: ClonedServiceConfigurationSpec['usage'] =
        configurationType === 'Usage' || templateUsage
          ? {
              unit_of_measure: templateUsage?.unit_of_measure ?? null,
              unit_code: templateUsage?.unit_code ?? null,
              enable_tiered_pricing: templateUsage?.enable_tiered_pricing ?? false,
              minimum_usage: templateUsage?.minimum_usage ?? 0,
              base_rate: memberRate,
            }
          : null;

      await writeClonedServiceConfiguration(trx, tenant, {
        config_id: newConfigId,
        contract_line_id: newContractLineId,
        service_id: service.service_id,
        configuration_type: configurationType,
        usage_pool_only: templateConfiguration.usage_pool_only,
        bucket_membership_only: templateConfiguration.bucket_membership_only,
        custom_rate: configurationType === 'Usage' ? memberRate : null,
        quantity,
        created_at: templateConfiguration.created_at ?? now,
        fixed: fixedSpec,
        hourly: hourlySpec,
        usage: usageSpec,
      }, now);

      const bucketConfig =
        !hasTemplatePools && !templateConfiguration.bucket_membership_only
          ? await tenantScopedTable(trx, tenant, 'contract_template_line_service_bucket_config')
              .where('config_id', templateConfiguration.config_id)
              .first()
          : undefined;

      if (bucketConfig) {
        // Overage precedence: edit > resolved slot amount > 0 (reported when required).
        const legacyOverageKey = templateAmountSlotKey('legacy_bucket_overage_rate', {
          template_line_id: templateLineId,
          service_id: service.service_id,
        });
        const legacyOverage: number | null =
          edit && edit.bucket_overage_rate !== undefined
            ? nonNegativeCentsOrNull(edit.bucket_overage_rate)
            : amounts.amountBySlot.get(legacyOverageKey) ?? null;
        recordSlot(legacyOverageKey, legacyOverage);
        // Legacy template (pre-dates pool tables): clone into the line-owned
        // pool tables (single member, 1x) rather than the frozen legacy
        // per-service bucket config.
        await tenantScopedTable(trx, tenant, 'contract_line_buckets').insert({
          tenant,
          bucket_id: newConfigId,
          contract_line_id: newContractLineId,
          bucket_name: null,
          total_minutes: bucketConfig.total_minutes,
          overage_rate: legacyOverage ?? 0,
          allow_rollover: bucketConfig.allow_rollover,
          billing_period: bucketConfig.billing_period,
          after_hours_multiplier: null,
          business_hours_schedule_id: null,
          covers_all_services: false,
          created_at: bucketConfig.created_at ?? now,
          updated_at: now,
        });
        await tenantScopedTable(trx, tenant, 'contract_line_bucket_services').insert({
          tenant,
          bucket_id: newConfigId,
          service_id: service.service_id,
          contract_line_id: newContractLineId,
          burn_multiplier: 1,
          created_at: bucketConfig.created_at ?? now,
          updated_at: now,
        });
      }

    }
  }

  const templateDefaults = await tenantScopedTable(trx, tenant, 'contract_template_line_defaults')
    .where('template_line_id', templateLineId);

  for (const def of templateDefaults) {
    await writeClonedLineServiceDefault(trx, tenant, {
      contract_line_id: newContractLineId,
      service_id: def.service_id,
      line_type: def.line_type ?? null,
      default_tax_behavior: def.default_tax_behavior ?? null,
      metadata: def.metadata ?? null,
      created_at: def.created_at ?? now,
    }, now);
  }

  // Prepaid Block overlay: after the services exist so the sold-as service resolves. Price is minor
  // units copied as-is from the template's base currency. Callers sync block issuances for the line.
  await cloneTemplateLinePrepaidBlock(trx, tenant, templateLineId, newContractLineId);

  return {
    contract_line_id: newContractLineId,
    unpriced_services: unpricedServices,
    unset_amounts: unsetAmounts,
    written_amounts: writtenAmounts,
  };
}

export interface CloneContractLineOptions {
  /**
   * Line rate (cents) for the cloned line. Omit to copy the source's own
   * `custom_rate` verbatim; pass a number (with `rateProvenance`) when the caller
   * resolved a different opening rate, e.g. a renewal draft baking in the
   * pricing-schedule step in force at its start date.
   */
  customRate?: number | null;
  rateProvenance?: string;
  /**
   * Block price (minor units) for the cloned Prepaid Block, written as `custom`. Omit to
   * copy the source's block price and provenance; a renewal draft passes the line-scoped
   * pricing-schedule step in force at its start date.
   */
  prepaidBlockPrice?: number;
  displayOrder?: number;
  /**
   * Boundary the copied unit-pricing state opens at (YYYY-MM-DD). Defaults to
   * each source revision's own `effective_period_start`. Also the date the copied
   * usage measurement state is resolved at (see {@link resolveClonedUsageState}).
   */
  unitPricingEffectiveDate?: string | null;
  /**
   * Authored end date (YYYY-MM-DD) for the cloned line. Pass the source line's own end date
   * when it falls INSIDE the target term, so the successor stops billing that line exactly
   * where the source would have; omit it for a line that runs past the target term's end.
   */
  lineEndDate?: string | null;
  /** Preserve an authored start later than the successor opening. */
  lineStartDate?: string | null;
}

export interface CloneContractLineResult {
  contract_line_id: string;
  /** Source config id -> cloned config id, in source order. */
  config_id_map: Record<string, string>;
}

/**
 * Clone one LIVE contract line onto another contract, verbatim and in the same
 * currency: the line row (name, descriptions, frequency, type, rate + provenance,
 * overtime / after-hours terms, billable-time rounding, timing, cadence owner,
 * proration, cycle alignment, display order, location, billing profile), its services
 * with their quantities and rates, every service configuration with its typed Fixed /
 * Hourly / Usage rows - usage measurement mode and tier bands included - bucket pools
 * and members, the Prepaid Block overlay, line service defaults, and the unit-pricing
 * state in force as the successor's opening state.
 *
 * An authored line start later than the successor opening is preserved via `lineStartDate`.
 * Earlier starts are clipped by the successor assignment window. The authored end is copied only when the caller passes
 * `lineEndDate` — an authored future line termination (even beyond the new term) has to stop
 * there on the successor too, exactly as it would have on an in-place extension.
 *
 * Contract-to-contract counterpart of {@link cloneTemplateLineToContract}; both feed
 * the same writers, so a newly copied column is added once. Used by the renewal draft
 * (`createRenewalDraftForQueueItem`): do not grow a third copy.
 *
 * Runs on the caller's transaction and touches only `tenant` rows. Pricing schedules
 * are NOT copied: they are term-scoped step pricing the engine still needs untouched
 * on the source for its final periods (the caller bakes the step in force into
 * `customRate` instead).
 */
export async function cloneContractLineToContract(
  trx: TenantScopedKnex,
  tenant: string,
  sourceContractLineId: string,
  targetContractId: string,
  options: CloneContractLineOptions = {},
): Promise<CloneContractLineResult> {
  const sourceLine = await tenantScopedTable(trx, tenant, 'contract_lines')
    .where('contract_line_id', sourceContractLineId)
    .first();

  if (!sourceLine) {
    throw new ContractLineSourceNotFoundError(sourceContractLineId);
  }

  const now = trx.fn.now();
  const newContractLineId = uuidv4();
  const lineType: string = sourceLine.contract_line_type ?? 'Fixed';
  const recurringStorage = normalizeRecurringStorageForLineType({
    billing_timing: sourceLine.billing_timing,
    cadence_owner: sourceLine.cadence_owner,
  }, lineType);
  const customRate =
    options.customRate !== undefined ? options.customRate : sourceLine.custom_rate ?? null;
  const rateProvenance =
    options.rateProvenance ?? (customRate === null ? 'inherited' : sourceLine.rate_provenance ?? 'custom');

  await writeClonedContractLineRow(trx, tenant, {
    contract_line_id: newContractLineId,
    contract_id: targetContractId,
    contract_line_name: sourceLine.contract_line_name,
    description: sourceLine.description ?? null,
    invoice_line_description: sourceLine.invoice_line_description ?? null,
    invoice_line_subtitle: sourceLine.invoice_line_subtitle ?? null,
    billing_frequency: sourceLine.billing_frequency,
    is_custom: sourceLine.is_custom ?? false,
    contract_line_type: lineType,
    service_category: sourceLine.service_category ?? null,
    is_active: sourceLine.is_active ?? true,
    enable_overtime: sourceLine.enable_overtime ?? false,
    overtime_rate: sourceLine.overtime_rate ?? null,
    overtime_threshold: sourceLine.overtime_threshold ?? null,
    enable_after_hours_rate: sourceLine.enable_after_hours_rate ?? false,
    after_hours_multiplier: sourceLine.after_hours_multiplier ?? null,
    minimum_billable_time: sourceLine.minimum_billable_time ?? null,
    round_up_to_nearest: sourceLine.round_up_to_nearest ?? null,
    custom_rate: customRate,
    rate_provenance: rateProvenance,
    display_order: options.displayOrder ?? sourceLine.display_order ?? 0,
    billing_timing: recurringStorage.billing_timing,
    cadence_owner: recurringStorage.cadence_owner,
    enable_proration: sourceLine.enable_proration ?? false,
    billing_cycle_alignment: resolveBillingCycleAlignmentForCompatibility({
      billingCycleAlignment: sourceLine.billing_cycle_alignment,
      enableProration: sourceLine.enable_proration,
    }),
    location_id: sourceLine.location_id ?? null,
    billing_profile_id: sourceLine.billing_profile_id ?? null,
    ...(options.lineStartDate === undefined ? {} : { start_date: options.lineStartDate }),
    ...(options.lineEndDate === undefined ? {} : { end_date: options.lineEndDate }),
  }, now);

  await cloneContractLinePools(trx, tenant, sourceContractLineId, newContractLineId);

  const configIdMap = await cloneContractLineServiceRows(trx, tenant, {
    sourceContractLineId,
    targetContractLineId: newContractLineId,
    lineType,
    openingDate: options.unitPricingEffectiveDate ?? null,
  });

  // Prepaid Block overlay: after the services exist so the sold-as service resolves.
  // Callers sync block issuances for the line once it is attached to a live assignment.
  await cloneContractLinePrepaidBlock(trx, tenant, sourceContractLineId, newContractLineId, {
    blockPrice: options.prepaidBlockPrice,
  });

  await copyUnitPricingStateToClonedLine(trx, tenant, {
    sourceContractLineId,
    targetContractLineId: newContractLineId,
    configIdMap,
    effectiveDate: options.unitPricingEffectiveDate ?? null,
  });

  return { contract_line_id: newContractLineId, config_id_map: configIdMap };
}

/**
 * The services, typed configurations and line service defaults of one live line, written
 * onto another existing line. Returns source config id -> cloned config id.
 */
async function cloneContractLineServiceRows(
  trx: TenantScopedKnex,
  tenant: string,
  params: {
    sourceContractLineId: string;
    targetContractLineId: string;
    lineType: string;
    openingDate: string | null;
  },
): Promise<Record<string, string>> {
  const now = trx.fn.now();
  const services = await tenantScopedTable(trx, tenant, 'contract_line_services')
    .where('contract_line_id', params.sourceContractLineId)
    .select('service_id', 'quantity', 'custom_rate');
  for (const service of services as any[]) {
    await writeClonedLineService(trx, tenant, {
      contract_line_id: params.targetContractLineId,
      service_id: service.service_id,
      quantity: service.quantity ?? null,
      custom_rate: service.custom_rate ?? null,
    });
  }

  const configurations = await tenantScopedTable(trx, tenant, 'contract_line_service_configuration')
    .where('contract_line_id', params.sourceContractLineId)
    .orderBy('config_id', 'asc');
  const configIdMap: Record<string, string> = {};
  for (const configuration of configurations as any[]) {
    const newConfigId = uuidv4();
    configIdMap[configuration.config_id] = newConfigId;
    const configurationType: string = configuration.configuration_type ?? params.lineType;

    const [sourceFixed, sourceHourlyTerms, sourceHourlyRate, sourceUsage, sourceUserTypeRates] = await Promise.all([
      tenantScopedTable(trx, tenant, 'contract_line_service_fixed_config')
        .where('config_id', configuration.config_id)
        .first(),
      tenantScopedTable(trx, tenant, 'contract_line_service_hourly_config')
        .where('config_id', configuration.config_id)
        .first(),
      tenantScopedTable(trx, tenant, 'contract_line_service_hourly_configs')
        .where('config_id', configuration.config_id)
        .first(),
      tenantScopedTable(trx, tenant, 'contract_line_service_usage_config')
        .where('config_id', configuration.config_id)
        .first(),
      tenantScopedTable(trx, tenant, 'user_type_rates')
        .where('config_id', configuration.config_id)
        .select('user_type', 'rate'),
    ]);

    const usageState = sourceUsage
      ? await resolveClonedUsageState(trx, tenant, {
          configId: configuration.config_id,
          usageConfig: sourceUsage,
          configCustomRate: numericOrNull(configuration.custom_rate),
          openingDate: params.openingDate,
        })
      : null;

    await writeClonedServiceConfiguration(trx, tenant, {
      config_id: newConfigId,
      contract_line_id: params.targetContractLineId,
      service_id: configuration.service_id,
      configuration_type: configurationType,
      usage_pool_only: configuration.usage_pool_only,
      bucket_membership_only: configuration.bucket_membership_only,
      custom_rate: usageState ? usageState.custom_rate : configuration.custom_rate ?? null,
      quantity: configuration.quantity ?? null,
      created_at: configuration.created_at ?? now,
      fixed: configurationType === 'Fixed' || sourceFixed
        ? {
            base_rate: sourceFixed?.base_rate == null
              ? null
              : Number(sourceFixed.base_rate),
            base_rate_basis: sourceFixed?.base_rate_basis ?? 'per_unit',
            pricing_basis: sourceFixed?.pricing_basis ?? null,
            rate_provenance: sourceFixed?.rate_provenance ?? null,
          }
        : null,
      hourly: configurationType === 'Hourly' || sourceHourlyTerms || sourceHourlyRate
        ? {
            hourly_rate: readStoredHourlyRate(sourceHourlyRate?.hourly_rate, sourceHourlyRate?.hourly_rate_explicit_zero),
            minimum_billable_time:
              sourceHourlyRate?.minimum_billable_time ?? sourceHourlyTerms?.minimum_billable_time ?? 0,
            round_up_to_nearest:
              sourceHourlyRate?.round_up_to_nearest ?? sourceHourlyTerms?.round_up_to_nearest ?? 0,
            enable_overtime: sourceHourlyTerms?.enable_overtime ?? false,
            overtime_rate: sourceHourlyTerms?.overtime_rate ?? null,
            overtime_threshold: sourceHourlyTerms?.overtime_threshold ?? null,
            enable_after_hours_rate: sourceHourlyTerms?.enable_after_hours_rate ?? false,
            after_hours_multiplier: sourceHourlyTerms?.after_hours_multiplier ?? null,
            user_type_rates: sourceUserTypeRates.map((override: { user_type: string; rate: string | number }) => ({
              user_type: override.user_type,
              rate: Number(override.rate),
            })),
          }
        : null,
      usage: usageState?.usage ?? (configurationType === 'Usage' ? {
        unit_of_measure: null, unit_code: null, base_rate: null,
        enable_tiered_pricing: false, minimum_usage: 0,
      } : null),
    }, now);
  }

  const configuredServiceIds = new Set(configurations.map((configuration: { service_id: string }) => configuration.service_id));
  for (const service of services) {
    if (!configuredServiceIds.has(service.service_id)) {
      await ensureContractLineServiceConfiguration(trx, tenant, params.targetContractLineId, service.service_id);
    }
  }

  const defaults = await tenantScopedTable(trx, tenant, 'contract_line_service_defaults')
    .where('contract_line_id', params.sourceContractLineId);
  for (const def of defaults as any[]) {
    await writeClonedLineServiceDefault(trx, tenant, {
      contract_line_id: params.targetContractLineId,
      service_id: def.service_id,
      line_type: def.line_type ?? null,
      default_tax_behavior: def.default_tax_behavior ?? null,
      metadata: def.metadata ?? null,
      created_at: def.created_at ?? now,
    }, now);
  }

  await assertBundledServiceRatesAreBilled(trx, tenant, params.targetContractLineId);

  return configIdMap;
}

/**
 * Copy everything a line's services bill with onto another line of the SAME contract:
 * bucket pools, services, typed configurations, defaults, and the dated prices
 * (seat revisions, usage revisions and the line's own pricing schedules).
 *
 * The copy covers the same term as its source, so dated prices keep their own effective
 * dates instead of collapsing into an opening state as {@link cloneContractLineToContract}
 * does for a new term. A mid-period true-up is the source's own settlement and is dropped.
 */
export async function copyContractLineServices(
  trx: TenantScopedKnex,
  tenant: string,
  sourceContractLineId: string,
  targetContractLineId: string,
): Promise<void> {
  const sourceLine = await tenantScopedTable(trx, tenant, 'contract_lines')
    .where('contract_line_id', sourceContractLineId)
    .first('contract_line_type');
  if (!sourceLine) {
    throw new ContractLineSourceNotFoundError(sourceContractLineId);
  }

  await cloneContractLinePools(trx, tenant, sourceContractLineId, targetContractLineId);
  const configIdMap = await cloneContractLineServiceRows(trx, tenant, {
    sourceContractLineId,
    targetContractLineId,
    lineType: sourceLine.contract_line_type ?? 'Fixed',
    openingDate: null,
  });
  const sourceConfigIds = Object.keys(configIdMap);

  // Configurations of the legacy Bucket type keep their terms in their own table.
  for (const table of ['usage_measurement_revisions', 'contract_line_service_bucket_config']) {
    const rows = await tenantScopedTable(trx, tenant, table).whereIn('config_id', sourceConfigIds);
    for (const row of rows as any[]) {
      await tenantScopedTable(trx, tenant, table).insert({ ...row, config_id: configIdMap[row.config_id] });
    }
  }

  const unitRevisions = await tenantScopedTable(trx, tenant, 'contract_line_unit_pricing_revisions')
    .where('contract_line_id', sourceContractLineId)
    .whereIn('config_id', sourceConfigIds);
  for (const revision of unitRevisions as any[]) {
    await tenantScopedTable(trx, tenant, 'contract_line_unit_pricing_revisions').insert({
      ...revision,
      revision_id: uuidv4(),
      contract_line_id: targetContractLineId,
      config_id: configIdMap[revision.config_id],
      version: 1,
      mid_period_effective_date: null,
      idempotency_key: null,
      request_fingerprint: null,
    });
  }

  const schedules = await tenantScopedTable(trx, tenant, 'contract_pricing_schedules')
    .where('contract_line_id', sourceContractLineId);
  for (const schedule of schedules as any[]) {
    await tenantScopedTable(trx, tenant, 'contract_pricing_schedules').insert({
      ...schedule,
      schedule_id: uuidv4(),
      contract_line_id: targetContractLineId,
    });
  }
}

/** Every stored price of a live line: the column and the row key it is updated by. */
const CONTRACT_LINE_RATE_COLUMNS = [
  ['contract_lines', 'custom_rate', 'contract_line_id'],
  ['contract_lines', 'overtime_rate', 'contract_line_id'],
  ['contract_line_prepaid_blocks', 'block_price', 'contract_line_id'],
  ['contract_line_buckets', 'overage_rate', 'bucket_id'],
  ['contract_pricing_schedules', 'custom_rate', 'schedule_id'],
  ['contract_line_unit_pricing_revisions', 'unit_rate_cents', 'revision_id'],
  ['contract_line_services', 'custom_rate', 'service_id'],
  ['contract_line_service_configuration', 'custom_rate', 'config_id'],
] as const;

const SERVICE_CONFIG_RATE_COLUMNS = [
  ['contract_line_service_fixed_config', 'base_rate', 'config_id'],
  ['contract_line_service_hourly_configs', 'hourly_rate', 'config_id'],
  ['contract_line_service_hourly_config', 'overtime_rate', 'config_id'],
  ['contract_line_service_usage_config', 'base_rate', 'config_id'],
  ['contract_line_service_bucket_config', 'overage_rate', 'config_id'],
  ['contract_line_service_rate_tiers', 'rate', 'tier_id'],
  ['user_type_rates', 'rate', 'rate_id'],
] as const;

/**
 * Apply `adjust` to every stored price of one line, tiers and dated prices included. An
 * unset price stays unset and keeps following the catalog.
 */
export async function adjustContractLineRates(
  trx: TenantScopedKnex,
  tenant: string,
  contractLineId: string,
  adjust: (rate: number) => number,
): Promise<void> {
  const configIds: string[] = await tenantScopedTable(trx, tenant, 'contract_line_service_configuration')
    .where('contract_line_id', contractLineId)
    .pluck('config_id');

  const adjustColumn = async (table: string, column: string, key: string, scope: Record<string, unknown>) => {
    const rows = await tenantScopedTable(trx, tenant, table).where(scope).whereNotNull(column).select(key, column);
    for (const row of rows as any[]) {
      await tenantScopedTable(trx, tenant, table)
        .where({ ...scope, [key]: row[key] })
        .update({ [column]: adjust(Number(row[column])) });
    }
  };

  for (const [table, column, key] of CONTRACT_LINE_RATE_COLUMNS) {
    await adjustColumn(table, column, key, { contract_line_id: contractLineId });
  }
  for (const configId of configIds) {
    for (const [table, column, key] of SERVICE_CONFIG_RATE_COLUMNS) {
      await adjustColumn(table, column, key, { config_id: configId });
    }
  }

  // A usage revision stores its prices as one snapshot.
  const adjusted = (value: unknown) => {
    const rate = numericOrNull(value);
    return rate === null ? value : adjust(rate);
  };
  const usageRevisions = await tenantScopedTable(trx, tenant, 'usage_measurement_revisions')
    .whereIn('config_id', configIds)
    .whereNotNull('pricing');
  for (const { config_id, effective_period_start, pricing } of usageRevisions as any[]) {
    const { baseConfig, typeConfig, rateTiers } = pricing;
    await tenantScopedTable(trx, tenant, 'usage_measurement_revisions')
      .where({ config_id, effective_period_start })
      .update({
        pricing: {
          ...pricing,
          ...(baseConfig ? { baseConfig: { ...baseConfig, custom_rate: adjusted(baseConfig.custom_rate) } } : {}),
          ...(typeConfig ? { typeConfig: { ...typeConfig, base_rate: adjusted(typeConfig.base_rate) } } : {}),
          ...(rateTiers ? { rateTiers: rateTiers.map((tier: any) => ({ ...tier, rate: adjusted(tier.rate) })) } : {}),
        },
      });
  }
}

/**
 * The usage state the source configuration bills under becomes the clone's OPENING
 * state, the same rule {@link copyUnitPricingStateToClonedLine} follows for seats.
 *
 * Measurement mode and its pricing do not always live on the usage config row: a
 * prospective transition is stored as a dated `usage_measurement_revisions` row that
 * the engine applies over the config row (billingEngine, `resolveUsageMeasurementRevision`).
 * The clone carries no revision history, so the state in force at its opening date -
 * mode, unit of measure, minimum, base rate, configuration rate and tier bands - is
 * baked onto the cloned rows. Without an opening date the config row is copied verbatim,
 * mode included: a clone must never turn a period-total service back into additive.
 */
async function resolveClonedUsageState(
  trx: TenantScopedKnex,
  tenant: string,
  params: {
    configId: string;
    usageConfig: any;
    configCustomRate: number | null;
    openingDate: string | null;
  },
): Promise<{ usage: NonNullable<ClonedServiceConfigurationSpec['usage']>; custom_rate: number | null }> {
  const { usageConfig } = params;
  const tiers = await tenantScopedTable(trx, tenant, 'contract_line_service_rate_tiers')
    .where('config_id', params.configId)
    .orderBy('min_quantity', 'asc')
    .select('min_quantity', 'max_quantity', 'rate');

  const revision = params.openingDate
    ? await resolveUsageMeasurementRevision(trx as Knex, tenant, params.configId, params.openingDate)
    : null;
  const typeConfig = (revision?.pricing?.typeConfig ?? {}) as Record<string, unknown>;
  const baseConfig = (revision?.pricing?.baseConfig ?? {}) as Record<string, unknown>;
  // An omitted snapshot field inherits the config row; an explicit null/zero/false is a value.
  const snapshot = (key: string, source: Record<string, unknown>, fallback: unknown): unknown =>
    source[key] === undefined ? fallback : source[key];

  const unitOfMeasure = (snapshot('unit_of_measure', typeConfig, usageConfig.unit_of_measure ?? null) ?? null) as
    | string
    | null;
  const openingTiers = (revision?.pricing?.rateTiers ?? tiers) as Array<Record<string, unknown>>;

  return {
    custom_rate:
      baseConfig.custom_rate === undefined ? params.configCustomRate : numericOrNull(baseConfig.custom_rate),
    usage: {
      unit_of_measure: unitOfMeasure,
      // A snapshot that renamed the unit re-derives its code from the label.
      unit_code: unitOfMeasure === (usageConfig.unit_of_measure ?? null) ? usageConfig.unit_code ?? null : null,
      enable_tiered_pricing: Boolean(
        snapshot('enable_tiered_pricing', typeConfig, usageConfig.enable_tiered_pricing ?? false),
      ),
      minimum_usage: numericOrNull(snapshot('minimum_usage', typeConfig, usageConfig.minimum_usage ?? 0)) ?? 0,
      base_rate: numericOrNull(snapshot('base_rate', typeConfig, usageConfig.base_rate ?? null)),
      measurement_mode: revision?.measurement_mode ?? usageConfig.measurement_mode ?? 'additive',
      rate_tiers: openingTiers.map((tier) => ({
        min_quantity: Number(tier.min_quantity ?? 0),
        max_quantity: numericOrNull(tier.max_quantity),
        rate: Number(tier.rate ?? 0),
      })),
    },
  };
}

/**
 * The seat/unit state the source line bills under becomes the clone's OPENING state:
 * the newest `contract_line_unit_pricing_revisions` row per (service, config) that is
 * already effective, written once onto the clone as version 1. Later prospective
 * revisions of the source are its own future and are not carried over; a mid-period
 * marker never is (the clone opens on a boundary).
 */
async function copyUnitPricingStateToClonedLine(
  trx: TenantScopedKnex,
  tenant: string,
  params: {
    sourceContractLineId: string;
    targetContractLineId: string;
    configIdMap: Record<string, string>;
    effectiveDate: string | null;
  },
): Promise<void> {
  const revisions = await tenantScopedTable(trx, tenant, 'contract_line_unit_pricing_revisions')
    .where('contract_line_id', params.sourceContractLineId)
    .orderBy('effective_period_start', 'asc');
  if (!revisions || (revisions as any[]).length === 0) return;

  const cutoff = params.effectiveDate;
  const latestByConfig = new Map<string, any>();
  for (const revision of revisions as any[]) {
    const effective =
      revision.effective_period_start instanceof Date
        ? revision.effective_period_start.toISOString().slice(0, 10)
        : String(revision.effective_period_start ?? '').slice(0, 10);
    if (cutoff && effective > cutoff) continue;
    latestByConfig.set(`${revision.service_id}:${revision.config_id}`, { ...revision, effective });
  }

  for (const revision of latestByConfig.values()) {
    const targetConfigId = params.configIdMap[revision.config_id];
    if (!targetConfigId) continue;
    await tenantScopedTable(trx, tenant, 'contract_line_unit_pricing_revisions').insert({
      tenant,
      revision_id: uuidv4(),
      contract_line_id: params.targetContractLineId,
      service_id: revision.service_id,
      config_id: targetConfigId,
      quantity: revision.quantity,
      unit_rate_cents: revision.unit_rate_cents ?? null,
      price_policy: revision.price_policy ?? 'override',
      version: 1,
      effective_period_start: cutoff ?? revision.effective,
      mid_period_effective_date: null,
    });
  }
}

// ---------------------------------------------------------------------------
// Per-line template view (what the client wizard shows before cloning)
// ---------------------------------------------------------------------------

/**
 * One amount field of the template view. `template_amount` is the template's own
 * base-currency amount (reference only); `amount` is what resolves in the target
 * currency (base amounts when the currencies match, the price set's amount, or
 * null); `catalog_amount` is the client-currency catalog price (member rates
 * only). A field the template leaves empty has no slot: `required` is false and
 * both template amounts are null.
 */
export interface TemplateAmountFieldView {
  slot_key: string;
  template_amount: number | null;
  amount: number | null;
  catalog_amount: number | null;
  required: boolean;
}

export interface TemplateLineServiceView {
  service_id: string;
  service_name: string;
  item_kind: string | null;
  quantity: number | null;
  /** Member rate: Fixed = base rate / bundle share, Hourly = hourly rate, Usage = unit rate. */
  rate: TemplateAmountFieldView;
  /** Hourly service overtime rate. */
  overtime_rate: TemplateAmountFieldView;
  /** Legacy per-service bucket overage (lines without pools). */
  bucket_overage_rate: TemplateAmountFieldView;
  /** Any `service_prices` row exists for this service in the client's currency. */
  has_currency_price: boolean;
  unit_of_measure: string | null;
  /**
   * Per-service hourly terms (Hourly lines). These are what the cloned line
   * bills under when the template line itself carries none — which is the
   * usual case for a wizard-built template — so the wizard shows them.
   */
  minimum_billable_time: number | null;
  round_up_to_nearest: number | null;
}

export interface TemplateLinePoolView {
  /** TEMPLATE pool id (what `bucket_overage_rates[].bucket_id` edits refer to). */
  template_bucket_id: string;
  name: string | null;
  overage_rate: TemplateAmountFieldView;
}

export interface TemplateLineView {
  template_line_id: string;
  line_name: string;
  line_type: string;
  billing_frequency: string;
  cadence_owner: string;
  billing_timing: string;
  display_order: number;
  /** The line rate (all line types; Fixed lines carry the bundle total). */
  base_rate: TemplateAmountFieldView;
  /** Line overtime rate. */
  overtime_rate: TemplateAmountFieldView;
  enable_proration: boolean;
  minimum_billable_time: number | null;
  round_up_to_nearest: number | null;
  bucket_pool_count: number;
  bucket_pools: TemplateLinePoolView[];
  services: TemplateLineServiceView[];
}

/**
 * Read-only per-line view of a template, with amounts resolved for
 * `currencyCode`. Built from the same slot map `cloneTemplateLineToContract`
 * writes from, so the wizard shows what the clone will produce. Pass `amounts`
 * (already resolved for `currencyCode`) to avoid resolving twice.
 */
export async function fetchTemplateLineViews(
  knex: TenantScopedKnex,
  tenant: string,
  templateId: string,
  currencyCode: string,
  amounts?: ResolvedTemplateAmounts,
): Promise<TemplateLineView[]> {
  const resolved = amounts ?? (await resolveTemplateAmounts(knex, tenant, templateId, currencyCode));
  const slotByKey = new Map<string, TemplateAmountSlot>(resolved.slots.map((slot) => [slot.slot_key, slot]));
  const field = (
    kind: TemplateAmountSlotKind,
    ids: { template_line_id: string; service_id?: string; bucket_id?: string },
    catalogAmount: number | null = null,
  ): TemplateAmountFieldView => {
    const slotKey = templateAmountSlotKey(kind, ids);
    const slot = slotByKey.get(slotKey);
    return {
      slot_key: slotKey,
      template_amount: slot ? slot.base_amount : null,
      amount: slot ? resolved.amountBySlot.get(slotKey) ?? null : null,
      catalog_amount: catalogAmount,
      required: slot ? slot.required : false,
    };
  };

  const lines = await tenantScopedTable(knex, tenant, 'contract_template_lines')
    .where('template_id', templateId)
    .orderBy('display_order', 'asc')
    .orderBy('created_at', 'asc');

  const views: TemplateLineView[] = [];
  for (const line of lines as any[]) {
    const lineId: string = line.template_line_id;
    const lineType: string = line.line_type ?? 'Fixed';
    const fixedConfig = await tenantScopedTable(knex, tenant, 'contract_template_line_fixed_config')
      .where('template_line_id', lineId)
      .first();
    const services = await tenantScopedTable(knex, tenant, 'contract_template_line_services')
      .where('template_line_id', lineId)
      .orderBy('display_order', 'asc');
    const configurations = await tenantScopedTable(knex, tenant, 'contract_template_line_service_configuration')
      .where('template_line_id', lineId);
    const serviceIds = (services as any[]).map((service) => service.service_id as string);
    const catalog = serviceIds.length
      ? await tenantScopedTable(knex, tenant, 'service_catalog')
          .whereIn('service_id', serviceIds)
          .select('service_id', 'service_name', 'item_kind', 'unit_of_measure')
      : [];
    const catalogById = new Map<string, any>((catalog as any[]).map((row) => [row.service_id, row]));
    const mode: ServicePricingMode = lineType === 'Hourly' ? 'hourly' : lineType === 'Usage' ? 'usage' : 'fixed';
    const rates = await fetchCurrencyCatalogRates(knex, tenant, serviceIds, mode, currencyCode);

    const memberViews: TemplateLineServiceView[] = [];
    for (const service of services as any[]) {
      const configuration = (configurations as any[]).find((c) => c.service_id === service.service_id);
      const usage = configuration && lineType === 'Usage'
        ? await tenantScopedTable(knex, tenant, 'contract_template_line_service_usage_config')
            .where('config_id', configuration.config_id)
            .first()
        : undefined;
      const hourly = configuration && lineType === 'Hourly'
        ? await tenantScopedTable(knex, tenant, 'contract_template_line_service_hourly_config')
            .where('config_id', configuration.config_id)
            .first('minimum_billable_time', 'round_up_to_nearest')
        : undefined;
      // Match cloneTemplateLineToContract's authoring fallback. Legacy templates
      // can have a base Hourly configuration without its typed row; cloning
      // creates that row with defaults. No base configuration means no clone.
      const clonesHourly = configuration &&
        ((configuration.configuration_type ?? lineType) === 'Hourly' || hourly);
      const currencyRate =
        lineType === 'Fixed'
          ? rates.modeDefaults.get(service.service_id) ?? null
          : rates.modeDefaults.get(service.service_id) ?? rates.currentPrices.get(service.service_id) ?? null;
      const catalogRow = catalogById.get(service.service_id);
      const ids = { template_line_id: lineId, service_id: service.service_id as string };
      memberViews.push({
        service_id: service.service_id,
        service_name: catalogRow?.service_name ?? service.service_id,
        item_kind: catalogRow?.item_kind ?? null,
        quantity: service.quantity ?? configuration?.quantity ?? null,
        rate: field('member_rate', ids, currencyRate),
        overtime_rate: field('member_overtime_rate', ids),
        bucket_overage_rate: field('legacy_bucket_overage_rate', ids),
        has_currency_price: rates.pricedServiceIds.has(service.service_id) || currencyRate !== null,
        unit_of_measure: usage?.unit_of_measure ?? catalogRow?.unit_of_measure ?? null,
        minimum_billable_time: clonesHourly
          ? hourlyMinutesOrNull(hourly?.minimum_billable_time ?? line.minimum_billable_time ?? DEFAULT_HOURLY_MINUTES)
          : null,
        round_up_to_nearest: clonesHourly
          ? hourlyMinutesOrNull(hourly?.round_up_to_nearest ?? line.round_up_to_nearest ?? DEFAULT_HOURLY_MINUTES)
          : null,
      });
    }

    const pools = await tenantScopedTable(knex, tenant, 'contract_template_line_buckets')
      .where('template_line_id', lineId)
      .orderBy('created_at', 'asc')
      .select('bucket_id', 'bucket_name');
    const recurring = normalizeTemplateRecurringStorage({
      billing_timing: line.billing_timing,
      cadence_owner: line.cadence_owner,
    });

    views.push({
      template_line_id: lineId,
      line_name: line.template_line_name,
      line_type: lineType,
      billing_frequency: line.billing_frequency,
      cadence_owner: recurring.cadence_owner,
      billing_timing: recurring.billing_timing,
      display_order: line.display_order ?? 0,
      base_rate: field('line_base_rate', { template_line_id: lineId }),
      overtime_rate: field('line_overtime_rate', { template_line_id: lineId }),
      enable_proration: fixedConfig?.enable_proration ?? false,
      minimum_billable_time: line.minimum_billable_time ?? null,
      round_up_to_nearest: line.round_up_to_nearest ?? null,
      bucket_pool_count: (pools as any[]).length,
      bucket_pools: (pools as any[]).map((pool) => ({
        template_bucket_id: pool.bucket_id,
        name: pool.bucket_name ?? null,
        overage_rate: field('bucket_overage_rate', { template_line_id: lineId, bucket_id: pool.bucket_id }),
      })),
      services: memberViews,
    });
  }

  return views;
}

export async function addContractLine(
  trx: TenantScopedKnex,
  tenant: string,
  contractId: string,
  contractLineId: string,
  customRate?: number,
  divergentFrequencyResolution?: DivergentFrequencyResolution,
  /** The profile the caller puts the new line on; it decides the cycle the rate is compared with. */
  billingProfileId?: string | null
): Promise<IContractLineMapping> {
  const template = await isTemplateContract(trx, tenant, contractId);

  if (template) {
    const effectiveLineId = await ensureTemplateLineSnapshot(trx, tenant, contractId, contractLineId, customRate);

    const row = await tenantScopedTable(trx, tenant, 'contract_template_lines')
      .where({ template_id: contractId, template_line_id: effectiveLineId })
      .first([
        'tenant',
        'template_id as contract_id',
        'template_line_id as contract_line_id',
        'display_order',
        'custom_rate',
        'billing_timing',
        'cadence_owner',
        'created_at',
      ]);

    return mapContractLineRow(row);
  }

  // Resolve un-rated members in the contract's own currency. Unlike the wizard,
  // this API has never rejected an un-priced member, so the unpriced list is
  // ignored here and such members are simply left unset.
  const contractRow = await tenantScopedTable(trx, tenant, 'contracts')
    .where('contract_id', contractId)
    .first('currency_code');
  const { contract_line_id: newContractLineId } = await cloneTemplateLineToContract(
    trx,
    tenant,
    contractId,
    contractLineId,
    {
      customRate,
      currencyCode: contractRow?.currency_code ?? undefined,
      clientBillingCycle: await getContractLineBillingCycle(trx, tenant, contractId, { billingProfileId }),
      divergentFrequencyResolution,
    },
  );

  const row = await tenantScopedTable(trx, tenant, 'contract_lines')
    .where({ contract_id: contractId, contract_line_id: newContractLineId })
    .first([
      'tenant',
      'contract_id',
      'contract_line_id',
      'display_order',
      'custom_rate',
      'billing_timing',
      'cadence_owner',
      'location_id',
      'created_at',
    ]);

  return mapContractLineRow(row);
}

export async function removeContractLine(
  knex: TenantScopedKnex,
  tenant: string,
  contractId: string,
  contractLineId: string
): Promise<void> {
  const template = await isTemplateContract(knex, tenant, contractId);

  if (template) {
    await knex.transaction(async (trx) => {
      await lockTenantBilling(trx, tenant);
      const key = { template_id: contractId, template_line_id: contractLineId };
      const line = await tenantScopedTable(trx, tenant, 'contract_template_lines')
        .where(key).forUpdate().first('template_line_id');
      if (!line) return;

      // Individual deletion must respect the NO ACTION keys. Whole-template
      // deletion explicitly removes these configurations before the lines.
      for (const table of [
        'contract_template_line_defaults', 'contract_template_line_fixed_config',
        'contract_template_line_services', 'contract_template_line_terms',
      ]) {
        if (await tenantScopedTable(trx, tenant, table).where({ template_line_id: contractLineId }).first('template_line_id')) {
          throw Object.assign(new Error(`Template line is referenced by ${table}`), { code: '23503' });
        }
      }
      const header = await tenantScopedTable(trx, tenant, 'contract_templates')
        .where({ template_id: contractId }).first('created_at');
      // Otherwise the row behind a wizard line would surface as a live line.
      if (header) await deleteWizardBackingLines(trx, tenant, [contractLineId], header.created_at);
      await deleteTemplateLineDependents(trx, tenant, [contractLineId]);
      await tenantScopedTable(trx, tenant, 'contract_template_lines').where(key).delete();
    });
    return;
  }

  await knex.transaction(async (trx) => {
    await lockTenantBilling(trx, tenant);
    await tenantScopedTable(trx, tenant, 'contract_lines')
      .where({ contract_id: contractId, contract_line_id: contractLineId })
      .delete();
  });
}

export async function updateContractLine(
  knex: TenantScopedKnex,
  tenant: string,
  contractId: string,
  contractLineId: string,
  updateData: Partial<IContractLineMapping>
): Promise<IContractLineMapping> {
  const template = await isTemplateContract(knex, tenant, contractId);
  const payload = { ...updateData };

  // A partial update that omits custom_rate must not null it: nulling a
  // negotiated rate silently destroys it, and the provenance CHECK would
  // reject the inconsistent state anyway. Only touch the rate when the caller
  // actually supplied one, and relabel provenance to match.
  const rateUpdate =
    payload.custom_rate === undefined
      ? {}
      : {
          custom_rate: payload.custom_rate,
          rate_provenance: payload.custom_rate === null ? "inherited" : "custom",
        };

  if (template) {
    const existingTemplateLine = await tenantScopedTable(knex, tenant, 'contract_template_lines')
      .where({ template_id: contractId, template_line_id: contractLineId })
      .first(['cadence_owner', 'billing_timing', 'line_type']);
    const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({
      lineType: existingTemplateLine?.line_type ?? null,
      cadenceOwner: payload.cadence_owner,
      fallbackCadenceOwner: existingTemplateLine?.cadence_owner ?? DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
      billingTiming: payload.billing_timing,
      fallbackBillingTiming: existingTemplateLine?.billing_timing,
    });

    await tenantScopedTable(knex, tenant, 'contract_template_lines')
      .where({ template_id: contractId, template_line_id: contractLineId })
      .update({
        ...(payload.custom_rate === undefined
          ? {}
          : { custom_rate: payload.custom_rate }),
        display_order: payload.display_order ?? undefined,
        billing_timing: recurringAuthoringPolicy.billingTiming,
        cadence_owner: recurringAuthoringPolicy.cadenceOwner,
        updated_at: knex.fn.now(),
      });

    const row = await tenantScopedTable(knex, tenant, 'contract_template_lines')
      .where({ template_id: contractId, template_line_id: contractLineId })
      .first([
        'tenant',
        'template_id as contract_id',
        'template_line_id as contract_line_id',
        'display_order',
        'custom_rate',
        'billing_timing',
        'cadence_owner',
        'created_at',
      ]);
    return mapContractLineRow(row);
  }

  const existingLine = await tenantScopedTable(knex, tenant, 'contract_lines')
    .where({ contract_id: contractId, contract_line_id: contractLineId })
    .first(['cadence_owner', 'billing_timing', 'contract_line_type', 'billing_frequency']);
  // A billed line bills on the cadence it was invoiced on, through this writer
  // too (display order / rate edits come here with the whole mapping object).
  await assertProtectedContractLineCadenceUnchanged(knex, tenant, contractLineId, existingLine ?? {}, payload);
  const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({
    lineType: existingLine?.contract_line_type ?? null,
    billingFrequency: payload.billing_frequency,
    fallbackBillingFrequency: existingLine?.billing_frequency,
    clientBillingCycle: await getContractLineBillingCycle(knex, tenant, contractId, { contractLineId }),
    cadenceOwner: payload.cadence_owner,
    fallbackCadenceOwner: existingLine?.cadence_owner ?? DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
    billingTiming: payload.billing_timing,
    fallbackBillingTiming: existingLine?.billing_timing,
  });

  await tenantScopedTable(knex, tenant, 'contract_lines')
    .where({ contract_id: contractId, contract_line_id: contractLineId })
    .update({
      ...rateUpdate,
      ...(payload.billing_frequency === undefined ? {} : { billing_frequency: recurringAuthoringPolicy.billingFrequency }),
      display_order: payload.display_order ?? undefined,
      billing_timing: recurringAuthoringPolicy.billingTiming,
      cadence_owner: recurringAuthoringPolicy.cadenceOwner,
      updated_at: knex.fn.now(),
    });

  const row = await tenantScopedTable(knex, tenant, 'contract_lines')
    .where({ contract_id: contractId, contract_line_id: contractLineId })
    .first([
      'tenant',
      'contract_id',
      'contract_line_id',
      'display_order',
      'custom_rate',
      'billing_timing',
      'cadence_owner',
      'location_id',
      'created_at',
    ]);
  return mapContractLineRow(row);
}

export async function fetchContractLineById(
  knex: TenantScopedKnex,
  tenant: string,
  contractLineId: string
): Promise<IContractLine | undefined> {
  const row = await tenantScopedTable(knex, tenant, 'contract_lines')
    .where('contract_line_id', contractLineId)
    .first();

  if (!row) {
    return undefined;
  }

  return normalizeLiveRecurringStorage(row);
}

export async function updateContractLineRate(
  knex: TenantScopedKnex,
  tenant: string,
  contractId: string,
  contractLineId: string,
  rate: number | null,
  billingTiming?: 'arrears' | 'advance',
  invoiceLineDescription?: string | null
): Promise<void> {
  if (rate !== null && rate !== undefined && (!Number.isFinite(Number(rate)) || Number(rate) < 0)) {
    throw new Error('Rate must be zero or greater.');
  }
  const now = knex.fn.now();
  const template = await isTemplateContract(knex, tenant, contractId);

  if (template) {
    try {
      await updateContractTemplateLineInTransaction(knex, tenant, contractId, contractLineId, {
        custom_rate: rate,
        ...(billingTiming !== undefined ? { billing_timing: billingTiming } : {}),
        ...(invoiceLineDescription !== undefined
          ? { invoice_line_description: invoiceLineDescription }
          : {}),
      });
    } catch (error) {
      if (error instanceof ContractTemplateLineNotFoundError) {
        throw new Error('Template contract line not found for the selected contract.');
      }
      throw error;
    }
    return;
  }

  const existingLine = await tenantScopedTable(knex, tenant, 'contract_lines')
    .where({ contract_id: contractId, contract_line_id: contractLineId })
    .first(['billing_timing', 'cadence_owner', 'contract_line_type']);
  if (!existingLine) {
    throw new Error('Base contract line not found for the selected contract.');
  }
  const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({
    lineType: existingLine?.contract_line_type ?? null,
    fallbackCadenceOwner: existingLine?.cadence_owner ?? DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
    billingTiming,
    fallbackBillingTiming: existingLine?.billing_timing,
  });

    await tenantScopedTable(knex, tenant, 'contract_lines')
      .where({ contract_id: contractId, contract_line_id: contractLineId })
      .update({
        custom_rate: rate,
        rate_provenance: rate === null ? 'inherited' : 'custom',
        billing_timing: recurringAuthoringPolicy.billingTiming,
        ...(invoiceLineDescription !== undefined
          ? { invoice_line_description: invoiceLineDescription?.trim() || null }
          : {}),
        updated_at: now,
      });
}
