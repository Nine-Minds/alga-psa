/**
 * Community Edition inert stub for marketplace pricing policy contracts,
 * pure sell-price math, precedence resolution, and effective-date timing.
 *
 * Marketplace pricing policies exist only in Alga PSA Enterprise Edition.
 * Imports nothing from `ee/`.
 */
import type {
  MarketplaceCostFinality,
  MarketplaceCostSourceKind,
} from './catalogMappingContracts';

export const MARKETPLACE_PRICING_MODES = [
  'markup',
  'target_margin',
  'fixed_rate',
  'catalog_price',
] as const;
export type MarketplacePricingMode = (typeof MARKETPLACE_PRICING_MODES)[number];

export const MARKETPLACE_REPRICING_TIMINGS = [
  'next_service_period_boundary',
  'renewal_only',
] as const;
export type MarketplaceRepricingTiming = (typeof MARKETPLACE_REPRICING_TIMINGS)[number];

export const MARKETPLACE_PRICING_POLICY_STATUSES = ['active', 'archived'] as const;
export type MarketplacePricingPolicyStatus =
  (typeof MARKETPLACE_PRICING_POLICY_STATUSES)[number];

export const MARKETPLACE_PRICING_ASSIGNMENT_SCOPE_KINDS = [
  'product',
  'contract_item',
] as const;
export type MarketplacePricingAssignmentScopeKind =
  (typeof MARKETPLACE_PRICING_ASSIGNMENT_SCOPE_KINDS)[number];

export const MARKETPLACE_PRICING_ASSIGNMENT_STATUSES = [
  'active',
  'inactive',
  'archived',
] as const;
export type MarketplacePricingAssignmentStatus =
  (typeof MARKETPLACE_PRICING_ASSIGNMENT_STATUSES)[number];

export const MARKETPLACE_PRICING_OVERRIDE_MODES = ['policy', 'fixed_rate'] as const;
export type MarketplacePricingOverrideMode =
  (typeof MARKETPLACE_PRICING_OVERRIDE_MODES)[number];

export const MARKETPLACE_PRICING_PRECEDENCE_SOURCES = [
  'contract_item_fixed',
  'contract_item_override',
  'product_policy',
  'catalog_default',
] as const;
export type MarketplacePricingPrecedenceSource =
  (typeof MARKETPLACE_PRICING_PRECEDENCE_SOURCES)[number];

export type MarketplacePricingErrorCode =
  | 'invalid_input'
  | 'invalid_pricing_mode'
  | 'invalid_repricing_timing'
  | 'invalid_scope_kind'
  | 'invalid_override_mode'
  | 'invalid_status'
  | 'invalid_rate'
  | 'invalid_margin_rate'
  | 'invalid_fixed_price'
  | 'invalid_currency'
  | 'currency_mismatch'
  | 'unit_mismatch'
  | 'invalid_interval'
  | 'invalid_date'
  | 'missing_cost'
  | 'ambiguous_cost_basis'
  | 'ambiguous_cost_authority'
  | 'cost_basis_conflict'
  | 'missing_schedule_context'
  | 'missing_effective_boundary'
  | 'missing_renewal_date'
  | 'policy_not_found'
  | 'policy_archived'
  | 'policy_version_not_found'
  | 'assignment_not_found'
  | 'overlapping_assignment'
  | 'invalid_product'
  | 'invalid_contract_item'
  | 'invalid_offer'
  | 'duplicate_conflict'
  | 'edition_unavailable';

export class MarketplacePricingError extends Error {
  public readonly code: MarketplacePricingErrorCode;

  constructor(code: MarketplacePricingErrorCode, message: string) {
    super(message);
    this.name = 'MarketplacePricingError';
    this.code = code;
  }
}

const EDITION_ERROR_MESSAGE =
  'Marketplace pricing policies and evaluation are only available in Alga PSA Enterprise Edition.';

function pricingEditionUnavailable(): never {
  throw new MarketplacePricingError('edition_unavailable', EDITION_ERROR_MESSAGE);
}

export interface ValidatedFixedUnitPrice {
  readonly fixedUnitPrice: string;
  readonly fixedUnitRateMinorUnits: number;
  readonly currencyCode: string;
  readonly currencyFractionDigits: number;
}

export interface ComputeSellPriceInput {
  readonly pricingMode: MarketplacePricingMode;
  readonly rateDecimal?: string | null;
  readonly unitCost?: string | null;
  readonly costCurrencyCode?: string | null;
  readonly costUnitOfMeasure?: string | null;
  readonly fixedUnitPrice?: string | null;
  readonly fixedCurrencyCode?: string | null;
  readonly fixedUnitOfMeasure?: string | null;
  readonly catalogUnitRateMinorUnits?: number | null;
  readonly catalogCurrencyCode?: string | null;
  readonly policyCurrencyCode?: string | null;
  readonly policyUnitOfMeasure?: string | null;
  readonly targetCurrencyCode?: string | null;
  readonly expectedUnitOfMeasure?: string | null;
}

export interface ComputedSellPrice {
  readonly pricingMode: MarketplacePricingMode;
  readonly rateDecimal: string | null;
  readonly unitCost: string | null;
  readonly computedUnitPrice: string;
  readonly sellUnitRateMinorUnits: number;
  readonly currencyCode: string;
  readonly currencyFractionDigits: number;
  readonly unitOfMeasure: string | null;
}

export interface PricingPolicyVersionCandidate {
  readonly policy_version_id: string;
  readonly policy_id: string;
  readonly version_number: number;
  readonly pricing_mode: MarketplacePricingMode;
  readonly rate_decimal: string | null;
  readonly fixed_unit_price: string | null;
  readonly fixed_unit_rate_minor_units: string | number | null;
  readonly currency_code: string | null;
  readonly unit_of_measure: string | null;
  readonly cost_authority_policy: MarketplaceCostSourceKind | null;
  readonly repricing_timing: MarketplaceRepricingTiming;
  readonly auto_apply: boolean;
  readonly effective_start: Date | string;
  readonly effective_end: Date | string | null;
}

export interface PricingAssignmentCandidate {
  readonly assignment_id: string;
  readonly scope_kind: MarketplacePricingAssignmentScopeKind;
  readonly service_id: string;
  readonly client_contract_id: string | null;
  readonly contract_line_id: string | null;
  readonly config_id: string | null;
  readonly pricing_override_mode: MarketplacePricingOverrideMode;
  readonly policy_id: string | null;
  readonly fixed_unit_price: string | null;
  readonly fixed_unit_rate_minor_units: string | number | null;
  readonly fixed_currency_code: string | null;
  readonly fixed_unit_of_measure: string | null;
  readonly supplier_offer_id: string | null;
  readonly cost_authority_policy: MarketplaceCostSourceKind | null;
  readonly repricing_timing_override: MarketplaceRepricingTiming | null;
  readonly effective_start: Date | string;
  readonly effective_end: Date | string | null;
  readonly status: MarketplacePricingAssignmentStatus;
  readonly created_at?: Date | string;
}

export interface QuantityPolicyContext {
  readonly quantityAuthority?: 'cost_only' | 'contracted' | 'procured' | 'assigned' | string | null;
  readonly quantityBasis?: string | null;
}

export interface ResolvePricingPrecedenceInput<
  TAssignment extends PricingAssignmentCandidate = PricingAssignmentCandidate,
> {
  readonly scopeKind: MarketplacePricingAssignmentScopeKind;
  readonly serviceId: string;
  readonly clientContractId?: string | null;
  readonly contractLineId?: string | null;
  readonly configId?: string | null;
  readonly asOf: Date | string;
  readonly assignments: readonly TAssignment[];
  readonly quantityPolicyContext?: QuantityPolicyContext | null;
}

export interface PricingPrecedenceResolution<
  TAssignment extends PricingAssignmentCandidate = PricingAssignmentCandidate,
> {
  readonly precedenceSource: MarketplacePricingPrecedenceSource;
  readonly winningAssignment: TAssignment | null;
  readonly inheritedProductAssignment: TAssignment | null;
}

export type CeStubBillingCycleType =
  | 'weekly'
  | 'bi-weekly'
  | 'monthly'
  | 'quarterly'
  | 'semi-annually'
  | 'annually';

export interface RepricingScheduleContext {
  readonly servicePeriodBoundaries?: readonly (Date | string)[];
  readonly billingCycle?: CeStubBillingCycleType | null;
  readonly billingAnchor?: {
    dayOfMonth?: number | null;
    monthOfYear?: number | null;
    dayOfWeek?: number | null;
    referenceDate?: string | null;
  } | null;
  readonly earliestEligibleBoundary?: Date | string | null;
  readonly renewalDate?: Date | string | null;
  readonly renewalDates?: readonly (Date | string)[];
}

export interface ResolveRepricingEffectiveDateInput {
  readonly repricingTiming: MarketplaceRepricingTiming;
  readonly costEffectiveAt: Date | string;
  readonly asOf: Date | string;
  readonly schedule: RepricingScheduleContext;
}

export type RepricingEffectiveDateBasis =
  | 'explicit_service_period_boundary'
  | 'billing_cycle_anchor_boundary'
  | 'explicit_renewal_date'
  | 'client_contract_renewal_date';

export interface ResolvedRepricingTiming {
  readonly repricingTiming: MarketplaceRepricingTiming;
  readonly resolvedEffectiveDate: string;
  readonly floorDate: string;
  readonly costEffectiveDate: string;
  readonly earliestEligibleDate: string;
  readonly basis: RepricingEffectiveDateBasis;
}

export interface PricingDecisionFingerprintInput {
  readonly tenant: string;
  readonly scopeKind: MarketplacePricingAssignmentScopeKind;
  readonly serviceId: string;
  readonly clientContractId: string | null;
  readonly contractLineId: string | null;
  readonly configId: string | null;
  readonly assignmentId: string | null;
  readonly policyId: string | null;
  readonly policyVersionId: string | null;
  readonly policyVersionNumber: number | null;
  readonly precedenceSource: MarketplacePricingPrecedenceSource;
  readonly pricingMode: MarketplacePricingMode;
  readonly rateDecimal: string | null;
  readonly repricingTiming: MarketplaceRepricingTiming;
  readonly resolvedEffectiveDate: string;
  readonly supplierOfferId: string | null;
  readonly costEntryId: string | null;
  readonly costSourceKind: MarketplaceCostSourceKind | null;
  readonly costFinality: MarketplaceCostFinality | null;
  readonly costContentFingerprint: string | null;
  readonly unitCost: string | null;
  readonly unitOfMeasure: string | null;
  readonly currencyCode: string;
  readonly computedUnitPrice: string;
  readonly sellUnitRateMinorUnits: number;
  readonly currencyFractionDigits: number;
}

export function assertPricingNonEmptyString(
  _value: unknown,
  _fieldName: string,
  _errorCode?: MarketplacePricingErrorCode
): string {
  return pricingEditionUnavailable();
}

export function assertPricingMode(_value: unknown): MarketplacePricingMode {
  return pricingEditionUnavailable();
}

export function assertRepricingTiming(_value: unknown): MarketplaceRepricingTiming {
  return pricingEditionUnavailable();
}

export function assertPricingPolicyStatus(
  _value: unknown
): MarketplacePricingPolicyStatus {
  return pricingEditionUnavailable();
}

export function assertPricingScopeKind(
  _value: unknown
): MarketplacePricingAssignmentScopeKind {
  return pricingEditionUnavailable();
}

export function assertPricingAssignmentStatus(
  _value: unknown
): MarketplacePricingAssignmentStatus {
  return pricingEditionUnavailable();
}

export function assertPricingOverrideMode(
  _value: unknown
): MarketplacePricingOverrideMode {
  return pricingEditionUnavailable();
}

export function assertPricingCurrencyCode(
  _value: unknown,
  _fieldName?: string
): string {
  return pricingEditionUnavailable();
}

export function assertPricingCostAuthority(
  _value: unknown
): MarketplaceCostSourceKind {
  return pricingEditionUnavailable();
}

export function getPricingCurrencyFractionDigits(_currencyCode: string): number {
  return pricingEditionUnavailable();
}

export function normalizeCalendarDate(
  _value: Date | string,
  _fieldName: string
): string {
  return pricingEditionUnavailable();
}

export function validateRateDecimalForMode(
  _pricingMode: MarketplacePricingMode,
  _rateDecimal: string | null | undefined
): string | null {
  return pricingEditionUnavailable();
}

export function validateFixedUnitPrice(
  _fixedUnitPrice: string,
  _currencyCode: string
): ValidatedFixedUnitPrice {
  return pricingEditionUnavailable();
}

export function minorUnitsToDecimal6(
  _minorUnits: number,
  _currencyCode: string
): string {
  return pricingEditionUnavailable();
}

export function computeSellPricePure(_input: ComputeSellPriceInput): ComputedSellPrice {
  return pricingEditionUnavailable();
}

export function resolveEffectivePolicyVersionPure<
  TVersion extends PricingPolicyVersionCandidate,
>(_versions: readonly TVersion[], _asOf: Date | string): TVersion | null {
  return null;
}

export function resolvePricingPrecedencePure<
  TAssignment extends PricingAssignmentCandidate,
>(
  _input: ResolvePricingPrecedenceInput<TAssignment>
): PricingPrecedenceResolution<TAssignment> {
  return {
    precedenceSource: 'catalog_default',
    winningAssignment: null,
    inheritedProductAssignment: null,
  };
}

export function resolveRepricingEffectiveDatePure(
  _input: ResolveRepricingEffectiveDateInput
): ResolvedRepricingTiming {
  return pricingEditionUnavailable();
}

export function computePricingDecisionFingerprint(
  _input: PricingDecisionFingerprintInput
): string {
  return pricingEditionUnavailable();
}
