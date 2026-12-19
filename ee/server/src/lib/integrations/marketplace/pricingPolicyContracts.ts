/**
 * Contracts, strict validation primitives, exact decimal/BigInt pricing math,
 * precedence resolution, effective-date timing resolution, and deterministic
 * decision fingerprinting for marketplace pricing policies
 * (plan pl-1c2265e9, slice S6, features F015, F016, F018).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 */
import { createHash } from 'node:crypto';
import { Temporal } from '@js-temporal/polyfill';
import { currencyFractionDigits } from '@alga-psa/core';
import type { BillingCycleType, ISO8601String } from '@alga-psa/types';
import {
  getBillingPeriodForDate,
  normalizeAnchorSettingsForCycle,
  validateAnchorSettingsForCycle,
  type BillingCycleAnchorSettingsInput,
} from '@alga-psa/billing/lib/billing/billingCycleAnchors';
import {
  assertCostSourceKind,
  assertIsoCurrencyCode,
  decimal6ToScaledBigInt,
  MarketplaceMappingError,
  normalizeNumeric20_6,
  parseIsoTimestampMs,
  scaledBigIntToDecimal6,
  type MarketplaceCostFinality,
  type MarketplaceCostSourceKind,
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

const VALID_PRICING_MODES = new Set<string>(MARKETPLACE_PRICING_MODES);
const VALID_REPRICING_TIMINGS = new Set<string>(MARKETPLACE_REPRICING_TIMINGS);
const VALID_POLICY_STATUSES = new Set<string>(MARKETPLACE_PRICING_POLICY_STATUSES);
const VALID_SCOPE_KINDS = new Set<string>(MARKETPLACE_PRICING_ASSIGNMENT_SCOPE_KINDS);
const VALID_ASSIGNMENT_STATUSES = new Set<string>(MARKETPLACE_PRICING_ASSIGNMENT_STATUSES);
const VALID_OVERRIDE_MODES = new Set<string>(MARKETPLACE_PRICING_OVERRIDE_MODES);

const SCALE_6 = 1_000_000n;
const SCALE_12 = 1_000_000_000_000n;
const PLAIN_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// ── Strict Validators ────────────────────────────────────────────────────────

export function assertPricingNonEmptyString(
  value: unknown,
  fieldName: string,
  errorCode: MarketplacePricingErrorCode = 'invalid_input'
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MarketplacePricingError(errorCode, `${fieldName} must be a non-empty string.`);
  }
  return value.trim();
}

export function assertPricingMode(value: unknown): MarketplacePricingMode {
  if (typeof value !== 'string' || !VALID_PRICING_MODES.has(value)) {
    throw new MarketplacePricingError(
      'invalid_pricing_mode',
      `Invalid pricingMode "${String(value)}". Expected one of: ${MARKETPLACE_PRICING_MODES.join(', ')}.`
    );
  }
  return value as MarketplacePricingMode;
}

export function assertRepricingTiming(value: unknown): MarketplaceRepricingTiming {
  if (typeof value !== 'string' || !VALID_REPRICING_TIMINGS.has(value)) {
    throw new MarketplacePricingError(
      'invalid_repricing_timing',
      `Invalid repricingTiming "${String(value)}". Expected one of: ${MARKETPLACE_REPRICING_TIMINGS.join(', ')}.`
    );
  }
  return value as MarketplaceRepricingTiming;
}

export function assertPricingPolicyStatus(value: unknown): MarketplacePricingPolicyStatus {
  if (typeof value !== 'string' || !VALID_POLICY_STATUSES.has(value)) {
    throw new MarketplacePricingError(
      'invalid_status',
      `Invalid policy status "${String(value)}". Expected one of: ${MARKETPLACE_PRICING_POLICY_STATUSES.join(', ')}.`
    );
  }
  return value as MarketplacePricingPolicyStatus;
}

export function assertPricingScopeKind(
  value: unknown
): MarketplacePricingAssignmentScopeKind {
  if (typeof value !== 'string' || !VALID_SCOPE_KINDS.has(value)) {
    throw new MarketplacePricingError(
      'invalid_scope_kind',
      `Invalid scopeKind "${String(value)}". Expected one of: ${MARKETPLACE_PRICING_ASSIGNMENT_SCOPE_KINDS.join(', ')}.`
    );
  }
  return value as MarketplacePricingAssignmentScopeKind;
}

export function assertPricingAssignmentStatus(
  value: unknown
): MarketplacePricingAssignmentStatus {
  if (typeof value !== 'string' || !VALID_ASSIGNMENT_STATUSES.has(value)) {
    throw new MarketplacePricingError(
      'invalid_status',
      `Invalid assignment status "${String(value)}". Expected one of: ${MARKETPLACE_PRICING_ASSIGNMENT_STATUSES.join(', ')}.`
    );
  }
  return value as MarketplacePricingAssignmentStatus;
}

export function assertPricingOverrideMode(
  value: unknown
): MarketplacePricingOverrideMode {
  if (typeof value !== 'string' || !VALID_OVERRIDE_MODES.has(value)) {
    throw new MarketplacePricingError(
      'invalid_override_mode',
      `Invalid pricingOverrideMode "${String(value)}". Expected one of: ${MARKETPLACE_PRICING_OVERRIDE_MODES.join(', ')}.`
    );
  }
  return value as MarketplacePricingOverrideMode;
}

export function assertPricingCurrencyCode(
  value: unknown,
  fieldName = 'currencyCode'
): string {
  try {
    return assertIsoCurrencyCode(value, fieldName);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplacePricingError('invalid_currency', error.message);
    }
    throw error;
  }
}

export function assertPricingCostAuthority(
  value: unknown
): MarketplaceCostSourceKind {
  try {
    return assertCostSourceKind(value);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplacePricingError('invalid_input', error.message);
    }
    throw error;
  }
}

export function getPricingCurrencyFractionDigits(currencyCode: string): number {
  const validCurrency = assertPricingCurrencyCode(currencyCode);
  return currencyFractionDigits(validCurrency);
}

/**
 * Normalize a calendar date (`YYYY-MM-DD`) from a Date, plain date string, or
 * ISO-8601 timestamp (UTC calendar day). Rejects invalid dates such as 2026-02-30.
 */
export function normalizeCalendarDate(
  value: Date | string,
  fieldName: string
): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new MarketplacePricingError(
        'invalid_date',
        `${fieldName} must be a valid date.`
      );
    }
    return value.toISOString().slice(0, 10);
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MarketplacePricingError(
      'invalid_date',
      `${fieldName} must be a valid ISO date or timestamp string.`
    );
  }
  const trimmed = value.trim();
  if (PLAIN_DATE_PATTERN.test(trimmed)) {
    try {
      return Temporal.PlainDate.from(trimmed, { overflow: 'reject' }).toString();
    } catch {
      throw new MarketplacePricingError(
        'invalid_date',
        `${fieldName} is not a valid calendar date ("${value}").`
      );
    }
  }
  try {
    const parsed = parseIsoTimestampMs(trimmed, fieldName);
    return parsed.iso.slice(0, 10);
  } catch {
    throw new MarketplacePricingError(
      'invalid_date',
      `${fieldName} must be a valid ISO date or timestamp (got "${value}").`
    );
  }
}

function normalizeNonNegativeDecimal6(
  value: string,
  fieldName: string,
  errorCode: MarketplacePricingErrorCode
): string {
  try {
    return normalizeNumeric20_6(value, fieldName, { allowNegative: false });
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplacePricingError(errorCode, error.message);
    }
    throw error;
  }
}

/**
 * Validate `rateDecimal` against `pricingMode`:
 * - `markup`: required, `>= 0`
 * - `target_margin`: required, `>= 0` and strictly `< 1` (below 100%)
 * - `fixed_rate` | `catalog_price`: must be null/undefined
 */
export function validateRateDecimalForMode(
  pricingMode: MarketplacePricingMode,
  rateDecimal: string | null | undefined
): string | null {
  assertPricingMode(pricingMode);
  if (pricingMode === 'fixed_rate' || pricingMode === 'catalog_price') {
    if (rateDecimal != null) {
      throw new MarketplacePricingError(
        'invalid_rate',
        `rateDecimal must be omitted or null when pricingMode is "${pricingMode}".`
      );
    }
    return null;
  }

  if (rateDecimal == null) {
    throw new MarketplacePricingError(
      pricingMode === 'target_margin' ? 'invalid_margin_rate' : 'invalid_rate',
      `rateDecimal is required when pricingMode is "${pricingMode}".`
    );
  }

  const errorCode: MarketplacePricingErrorCode =
    pricingMode === 'target_margin' ? 'invalid_margin_rate' : 'invalid_rate';
  const normalized = normalizeNonNegativeDecimal6(rateDecimal, 'rateDecimal', errorCode);
  const scaled = decimal6ToScaledBigInt(normalized);

  if (scaled < 0n) {
    throw new MarketplacePricingError(
      errorCode,
      `rateDecimal must be non-negative (got "${rateDecimal}").`
    );
  }
  if (pricingMode === 'target_margin' && scaled >= SCALE_6) {
    throw new MarketplacePricingError(
      'invalid_margin_rate',
      `Target gross margin rateDecimal must be strictly below 1 (100%); got "${rateDecimal}".`
    );
  }
  return normalized;
}

export interface ValidatedFixedUnitPrice {
  readonly fixedUnitPrice: string;
  readonly fixedUnitRateMinorUnits: number;
  readonly currencyCode: string;
  readonly currencyFractionDigits: number;
}

/**
 * Validate a fixed unit price against its explicit currency's minor-unit exponent.
 * Refuses precision beyond the currency's fraction digits (e.g. $95.125 in USD or ¥100.5 in JPY).
 */
export function validateFixedUnitPrice(
  fixedUnitPrice: string,
  currencyCode: string
): ValidatedFixedUnitPrice {
  const validCurrency = assertPricingCurrencyCode(currencyCode, 'currencyCode');
  const normalized = normalizeNonNegativeDecimal6(
    fixedUnitPrice,
    'fixedUnitPrice',
    'invalid_fixed_price'
  );
  const digits = getPricingCurrencyFractionDigits(validCurrency);
  const [intPart, fracPart] = normalized.split('.');
  const extraDigits = fracPart.slice(digits);
  if (/[^0]/.test(extraDigits)) {
    throw new MarketplacePricingError(
      'invalid_fixed_price',
      `fixedUnitPrice "${fixedUnitPrice}" exceeds ${validCurrency} precision (${digits} fraction digits).`
    );
  }
  const minorBigInt =
    BigInt(intPart) * 10n ** BigInt(digits) +
    (digits > 0 ? BigInt(fracPart.slice(0, digits)) : 0n);
  const minorUnits = Number(minorBigInt);
  if (!Number.isSafeInteger(minorUnits)) {
    throw new MarketplacePricingError(
      'invalid_fixed_price',
      `fixedUnitPrice "${fixedUnitPrice}" exceeds safe integer minor-unit bounds.`
    );
  }
  return {
    fixedUnitPrice: normalized,
    fixedUnitRateMinorUnits: minorUnits,
    currencyCode: validCurrency,
    currencyFractionDigits: digits,
  };
}

/**
 * Lossless conversion from integer currency minor units to exact `numeric(20, 6)` string.
 */
export function minorUnitsToDecimal6(
  minorUnits: number,
  currencyCode: string
): string {
  const validCurrency = assertPricingCurrencyCode(currencyCode, 'currencyCode');
  if (!Number.isSafeInteger(minorUnits) || minorUnits < 0) {
    throw new MarketplacePricingError(
      'invalid_input',
      `minorUnits must be a non-negative safe integer (got ${String(minorUnits)}).`
    );
  }
  const digits = getPricingCurrencyFractionDigits(validCurrency);
  if (digits > 6) {
    throw new MarketplacePricingError(
      'invalid_currency',
      `Currency "${validCurrency}" has unsupported fraction digits (${digits} > 6).`
    );
  }
  const scaled = BigInt(minorUnits) * 10n ** BigInt(6 - digits);
  return scaledBigIntToDecimal6(scaled);
}

/**
 * Exact half-up integer division for nonnegative rationals: round(numerator / denominator).
 */
function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n || numerator < 0n) {
    throw new MarketplacePricingError(
      'invalid_input',
      'roundHalfUp requires a non-negative numerator and positive denominator.'
    );
  }
  return (2n * numerator + denominator) / (2n * denominator);
}

// ── F015: Pure Deterministic Sell-Price Computation ──────────────────────────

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

function assertCompatibleCurrency(
  actual: string,
  constraint: string | null | undefined,
  constraintLabel: string
): void {
  if (constraint == null) return;
  const normalizedConstraint = assertPricingCurrencyCode(constraint, constraintLabel);
  if (normalizedConstraint !== actual) {
    throw new MarketplacePricingError(
      'currency_mismatch',
      `Currency mismatch: ${constraintLabel} requires "${normalizedConstraint}", but resolved price/cost currency is "${actual}" (FX is never inferred).`
    );
  }
}

function assertCompatibleUnit(
  actual: string | null,
  constraint: string | null | undefined,
  constraintLabel: string
): void {
  if (constraint == null) return;
  const trimmedConstraint = assertPricingNonEmptyString(constraint, constraintLabel);
  if (actual === null) {
    throw new MarketplacePricingError(
      'unit_mismatch',
      `Unit mismatch: ${constraintLabel} requires "${trimmedConstraint}", but no unit of measure was provided.`
    );
  }
  if (actual !== trimmedConstraint) {
    throw new MarketplacePricingError(
      'unit_mismatch',
      `Unit mismatch: ${constraintLabel} requires "${trimmedConstraint}", but source unit is "${actual}".`
    );
  }
}

/**
 * Pure deterministic sell-price engine (F015).
 *
 * Formulas (exact BigInt rational arithmetic; zero IEEE-754 float math):
 *   - `markup`:        sell = C * (1 + r),      r >= 0
 *   - `target_margin`: sell = C / (1 - r),      0 <= r < 1
 *   - `fixed_rate`:    sell = fixedUnitPrice    (independent of wholesale cost)
 *   - `catalog_price`: sell = catalogUnitRate   (explicit minor units + currency)
 *
 * Rounds final `sellUnitRateMinorUnits` directly from the exact rational using
 * `@alga-psa/core`'s `currencyFractionDigits(currencyCode)`, while retaining
 * exact unrounded `computedUnitPrice` (`numeric(20, 6)`) and original `unitCost`.
 */
export function computeSellPricePure(input: ComputeSellPriceInput): ComputedSellPrice {
  const pricingMode = assertPricingMode(input.pricingMode);

  if (pricingMode === 'fixed_rate') {
    validateRateDecimalForMode('fixed_rate', input.rateDecimal);
    if (input.fixedUnitPrice == null) {
      throw new MarketplacePricingError(
        'invalid_fixed_price',
        'fixedUnitPrice is required when pricingMode is "fixed_rate".'
      );
    }
    const fixedCurrency = assertPricingCurrencyCode(
      input.fixedCurrencyCode ?? input.policyCurrencyCode,
      'fixedCurrencyCode'
    );
    const validated = validateFixedUnitPrice(input.fixedUnitPrice, fixedCurrency);
    assertCompatibleCurrency(validated.currencyCode, input.policyCurrencyCode, 'policyCurrencyCode');
    assertCompatibleCurrency(validated.currencyCode, input.targetCurrencyCode, 'targetCurrencyCode');

    const resolvedUnit =
      input.fixedUnitOfMeasure?.trim() ||
      input.policyUnitOfMeasure?.trim() ||
      input.expectedUnitOfMeasure?.trim() ||
      null;
    assertCompatibleUnit(resolvedUnit, input.policyUnitOfMeasure, 'policyUnitOfMeasure');
    assertCompatibleUnit(resolvedUnit, input.expectedUnitOfMeasure, 'expectedUnitOfMeasure');

    return {
      pricingMode: 'fixed_rate',
      rateDecimal: null,
      unitCost: null,
      computedUnitPrice: validated.fixedUnitPrice,
      sellUnitRateMinorUnits: validated.fixedUnitRateMinorUnits,
      currencyCode: validated.currencyCode,
      currencyFractionDigits: validated.currencyFractionDigits,
      unitOfMeasure: resolvedUnit,
    };
  }

  if (pricingMode === 'catalog_price') {
    validateRateDecimalForMode('catalog_price', input.rateDecimal);
    if (input.catalogUnitRateMinorUnits == null) {
      throw new MarketplacePricingError(
        'invalid_input',
        'catalogUnitRateMinorUnits is required to compute a concrete catalog_price sell rate.'
      );
    }
    const catalogCurrency = assertPricingCurrencyCode(
      input.catalogCurrencyCode,
      'catalogCurrencyCode'
    );
    assertCompatibleCurrency(catalogCurrency, input.policyCurrencyCode, 'policyCurrencyCode');
    assertCompatibleCurrency(catalogCurrency, input.targetCurrencyCode, 'targetCurrencyCode');
    const digits = getPricingCurrencyFractionDigits(catalogCurrency);
    const decimal6 = minorUnitsToDecimal6(input.catalogUnitRateMinorUnits, catalogCurrency);
    const resolvedUnit =
      input.expectedUnitOfMeasure?.trim() || input.policyUnitOfMeasure?.trim() || null;
    assertCompatibleUnit(resolvedUnit, input.policyUnitOfMeasure, 'policyUnitOfMeasure');

    return {
      pricingMode: 'catalog_price',
      rateDecimal: null,
      unitCost: null,
      computedUnitPrice: decimal6,
      sellUnitRateMinorUnits: input.catalogUnitRateMinorUnits,
      currencyCode: catalogCurrency,
      currencyFractionDigits: digits,
      unitOfMeasure: resolvedUnit,
    };
  }

  // Cost-derived modes: `markup` and `target_margin`.
  const normalizedRate = validateRateDecimalForMode(pricingMode, input.rateDecimal)!;
  if (input.unitCost == null) {
    throw new MarketplacePricingError(
      'missing_cost',
      `Cannot compute ${pricingMode} sell price without an explicit wholesale unitCost.`
    );
  }
  const normalizedCost = normalizeNonNegativeDecimal6(
    input.unitCost,
    'unitCost',
    'invalid_input'
  );
  const costCurrency = assertPricingCurrencyCode(
    input.costCurrencyCode,
    'costCurrencyCode'
  );
  assertCompatibleCurrency(costCurrency, input.policyCurrencyCode, 'policyCurrencyCode');
  assertCompatibleCurrency(costCurrency, input.targetCurrencyCode, 'targetCurrencyCode');

  const costUnit =
    input.costUnitOfMeasure != null
      ? assertPricingNonEmptyString(input.costUnitOfMeasure, 'costUnitOfMeasure')
      : null;
  assertCompatibleUnit(costUnit, input.policyUnitOfMeasure, 'policyUnitOfMeasure');
  assertCompatibleUnit(costUnit, input.expectedUnitOfMeasure, 'expectedUnitOfMeasure');

  const costScaled = decimal6ToScaledBigInt(normalizedCost);
  const rateScaled = decimal6ToScaledBigInt(normalizedRate);

  let numerator: bigint;
  let denominator: bigint;
  if (pricingMode === 'markup') {
    // sell = C * (1 + r) = (costScaled / 10^6) * ((10^6 + rateScaled) / 10^6)
    numerator = costScaled * (SCALE_6 + rateScaled);
    denominator = SCALE_12;
  } else {
    // sell = C / (1 - r) = (costScaled / 10^6) / ((10^6 - rateScaled) / 10^6) = costScaled / (10^6 - rateScaled)
    numerator = costScaled;
    denominator = SCALE_6 - rateScaled;
  }

  const digits = getPricingCurrencyFractionDigits(costCurrency);
  const computedScaled6 = roundHalfUp(numerator * SCALE_6, denominator);
  const computedUnitPrice = scaledBigIntToDecimal6(computedScaled6);

  const minorUnitsBigInt = roundHalfUp(numerator * 10n ** BigInt(digits), denominator);
  const sellUnitRateMinorUnits = Number(minorUnitsBigInt);
  if (!Number.isSafeInteger(sellUnitRateMinorUnits)) {
    throw new MarketplacePricingError(
      'invalid_input',
      `Computed sell price "${computedUnitPrice}" exceeds safe integer minor-unit bounds.`
    );
  }

  return {
    pricingMode,
    rateDecimal: normalizedRate,
    unitCost: normalizedCost,
    computedUnitPrice,
    sellUnitRateMinorUnits,
    currencyCode: costCurrency,
    currencyFractionDigits: digits,
    unitOfMeasure: costUnit,
  };
}

// ── Pure Policy Version Resolution ───────────────────────────────────────────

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

/**
 * Pure append-only effective policy version resolver.
 * Selects the covering version `[effective_start, effective_end)` with latest
 * `effective_start`, breaking ties by highest `version_number`.
 */
export function resolveEffectivePolicyVersionPure<
  TVersion extends PricingPolicyVersionCandidate,
>(versions: readonly TVersion[], asOf: Date | string): TVersion | null {
  let asOfMs: number;
  try {
    asOfMs = parseIsoTimestampMs(asOf, 'asOf').ms;
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplacePricingError('invalid_date', error.message);
    }
    throw error;
  }

  const covering = versions.filter((version) => {
    const startMs = new Date(version.effective_start).getTime();
    if (asOfMs < startMs) return false;
    if (version.effective_end != null) {
      const endMs = new Date(version.effective_end).getTime();
      if (asOfMs >= endMs) return false;
    }
    return true;
  });

  if (covering.length === 0) return null;

  covering.sort((a, b) => {
    const startDiff =
      new Date(b.effective_start).getTime() - new Date(a.effective_start).getTime();
    if (startDiff !== 0) return startDiff;
    return b.version_number - a.version_number;
  });

  return covering[0];
}

// ── F016: Pure Precedence Resolution (Independent of Quantity Policy) ────────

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
  /** Explicitly ignored by price precedence resolution (F016: quantity and price are independent). */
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
  /** Accepted for caller ergonomics; never alters price precedence or unit price. */
  readonly quantityPolicyContext?: QuantityPolicyContext | null;
}

export interface PricingPrecedenceResolution<
  TAssignment extends PricingAssignmentCandidate = PricingAssignmentCandidate,
> {
  readonly precedenceSource: MarketplacePricingPrecedenceSource;
  readonly winningAssignment: TAssignment | null;
  readonly inheritedProductAssignment: TAssignment | null;
}

function isAssignmentActiveAt(
  assignment: PricingAssignmentCandidate,
  asOfMs: number
): boolean {
  if (assignment.status !== 'active') return false;
  const startMs = new Date(assignment.effective_start).getTime();
  if (asOfMs < startMs) return false;
  if (assignment.effective_end != null) {
    const endMs = new Date(assignment.effective_end).getTime();
    if (asOfMs >= endMs) return false;
  }
  return true;
}

function pickMostSpecificAssignment<TAssignment extends PricingAssignmentCandidate>(
  candidates: readonly TAssignment[],
  requestedConfigId: string | null
): TAssignment | null {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const aExactConfig = requestedConfigId !== null && a.config_id === requestedConfigId ? 1 : 0;
    const bExactConfig = requestedConfigId !== null && b.config_id === requestedConfigId ? 1 : 0;
    if (bExactConfig !== aExactConfig) return bExactConfig - aExactConfig;
    const startDiff =
      new Date(b.effective_start).getTime() - new Date(a.effective_start).getTime();
    if (startDiff !== 0) return startDiff;
    const createdA = a.created_at ? new Date(a.created_at).getTime() : 0;
    const createdB = b.created_at ? new Date(b.created_at).getTime() : 0;
    if (createdB !== createdA) return createdB - createdA;
    return b.assignment_id.localeCompare(a.assignment_id);
  });
  return sorted[0];
}

/**
 * Pure strict precedence resolver (F016):
 *   1. `contract_item_fixed`    — client contract-item fixed-rate agreement override
 *   2. `contract_item_override` — client contract-item pricing policy override
 *   3. `product_policy`         — inherited canonical product-level pricing policy
 *   4. `catalog_default`        — no active marketplace policy bound (dark fallback)
 *
 * Strictly scoped to the client contract assignment (`client_contract_id`,
 * `contract_line_id`, `service_id`, optional `config_id`) so reused contract
 * templates/lines never leak across clients. Independent of quantity policy.
 */
export function resolvePricingPrecedencePure<
  TAssignment extends PricingAssignmentCandidate,
>(
  input: ResolvePricingPrecedenceInput<TAssignment>
): PricingPrecedenceResolution<TAssignment> {
  const scopeKind = assertPricingScopeKind(input.scopeKind);
  let asOfMs: number;
  try {
    asOfMs = parseIsoTimestampMs(input.asOf, 'asOf').ms;
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplacePricingError('invalid_date', error.message);
    }
    throw error;
  }

  if (scopeKind === 'contract_item') {
    if (!input.clientContractId || !input.contractLineId) {
      throw new MarketplacePricingError(
        'invalid_contract_item',
        'clientContractId and contractLineId are required when scopeKind is "contract_item".'
      );
    }
  }

  const productCandidates = input.assignments.filter(
    (a) =>
      a.scope_kind === 'product' &&
      a.service_id === input.serviceId &&
      isAssignmentActiveAt(a, asOfMs)
  );
  const productWinner = pickMostSpecificAssignment(productCandidates, null);

  if (scopeKind === 'product') {
    if (productWinner) {
      return {
        precedenceSource: 'product_policy',
        winningAssignment: productWinner,
        inheritedProductAssignment: productWinner,
      };
    }
    return {
      precedenceSource: 'catalog_default',
      winningAssignment: null,
      inheritedProductAssignment: null,
    };
  }

  const requestedConfigId = input.configId ?? null;
  const contractItemCandidates = input.assignments.filter(
    (a) =>
      a.scope_kind === 'contract_item' &&
      a.service_id === input.serviceId &&
      a.client_contract_id === input.clientContractId &&
      a.contract_line_id === input.contractLineId &&
      (a.config_id === null || (requestedConfigId !== null && a.config_id === requestedConfigId)) &&
      isAssignmentActiveAt(a, asOfMs)
  );

  // 1. Contract-item fixed-rate override
  const fixedWinner = pickMostSpecificAssignment(
    contractItemCandidates.filter((a) => a.pricing_override_mode === 'fixed_rate'),
    requestedConfigId
  );
  if (fixedWinner) {
    return {
      precedenceSource: 'contract_item_fixed',
      winningAssignment: fixedWinner,
      inheritedProductAssignment: productWinner,
    };
  }

  // 2. Contract-item pricing policy override
  const policyOverrideWinner = pickMostSpecificAssignment(
    contractItemCandidates.filter((a) => a.pricing_override_mode === 'policy'),
    requestedConfigId
  );
  if (policyOverrideWinner) {
    return {
      precedenceSource: 'contract_item_override',
      winningAssignment: policyOverrideWinner,
      inheritedProductAssignment: productWinner,
    };
  }

  // 3. Inherited product-level pricing policy
  if (productWinner) {
    return {
      precedenceSource: 'product_policy',
      winningAssignment: productWinner,
      inheritedProductAssignment: productWinner,
    };
  }

  // 4. Catalogue default (dark fallback)
  return {
    precedenceSource: 'catalog_default',
    winningAssignment: null,
    inheritedProductAssignment: null,
  };
}

// ── F018: Pure Effective-Date Timing Resolution ──────────────────────────────

export interface RepricingScheduleContext {
  /** Explicit candidate service-period boundary start dates (`YYYY-MM-DD` or ISO). */
  readonly servicePeriodBoundaries?: readonly (Date | string)[];
  /** Recurring billing cycle aligned with `packages/billing/src/lib/billing/billingCycleAnchors.ts`. */
  readonly billingCycle?: BillingCycleType | null;
  /** Billing cycle anchor settings (e.g. `{ dayOfMonth: 27 }` for 27th–26th cycles). */
  readonly billingAnchor?: BillingCycleAnchorSettingsInput | null;
  /** Explicit earliest eligible boundary date (prevents backdating into open/closed periods). */
  readonly earliestEligibleBoundary?: Date | string | null;
  /** Next contract renewal date (required when `repricingTiming === 'renewal_only'`). */
  readonly renewalDate?: Date | string | null;
  /** Optional list of upcoming contract renewal dates (`YYYY-MM-DD` or ISO). */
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
  readonly resolvedEffectiveDate: string; // YYYY-MM-DD
  readonly floorDate: string; // max(costEffectiveDate, earliestEligibleDate)
  readonly costEffectiveDate: string;
  readonly earliestEligibleDate: string;
  readonly basis: RepricingEffectiveDateBasis;
}

function maxCalendarDate(a: string, b: string): string {
  return Temporal.PlainDate.compare(Temporal.PlainDate.from(a), Temporal.PlainDate.from(b)) >= 0
    ? a
    : b;
}

/**
 * Pure effective-date timing resolver (F018).
 *
 * Never backdates into an already-started or closed period:
 *   floor = max(costEffectiveDate, earliestEligibleBoundary ?? asOfDate)
 *
 * - `next_service_period_boundary`: picks the earliest service-period boundary `>= floor`,
 *   using explicit `servicePeriodBoundaries` when supplied or `billingCycle` + `billingAnchor`
 *   aligned with `packages/billing/src/lib/billing/billingCycleAnchors.ts`.
 * - `renewal_only`: defers price change to the earliest contract renewal date `>= floor`,
 *   failing fast with `missing_renewal_date` if no eligible renewal date is known.
 */
export function resolveRepricingEffectiveDatePure(
  input: ResolveRepricingEffectiveDateInput
): ResolvedRepricingTiming {
  const repricingTiming = assertRepricingTiming(input.repricingTiming);
  const costEffectiveDate = normalizeCalendarDate(
    input.costEffectiveAt,
    'costEffectiveAt'
  );
  const asOfDate = normalizeCalendarDate(input.asOf, 'asOf');
  const earliestEligibleDate =
    input.schedule.earliestEligibleBoundary != null
      ? maxCalendarDate(
          asOfDate,
          normalizeCalendarDate(
            input.schedule.earliestEligibleBoundary,
            'earliestEligibleBoundary'
          )
        )
      : asOfDate;
  const floorDate = maxCalendarDate(costEffectiveDate, earliestEligibleDate);
  const floorPlain = Temporal.PlainDate.from(floorDate);

  if (repricingTiming === 'renewal_only') {
    const rawRenewalCandidates: (Date | string)[] = [];
    if (input.schedule.renewalDates && input.schedule.renewalDates.length > 0) {
      rawRenewalCandidates.push(...input.schedule.renewalDates);
    }
    if (input.schedule.renewalDate != null) {
      rawRenewalCandidates.push(input.schedule.renewalDate);
    }
    if (rawRenewalCandidates.length === 0) {
      throw new MarketplacePricingError(
        'missing_renewal_date',
        'repricingTiming "renewal_only" requires an explicit renewalDate or renewalDates.'
      );
    }

    const sortedRenewals = Array.from(
      new Set(
        rawRenewalCandidates.map((d, idx) =>
          normalizeCalendarDate(d, `renewalDate[${idx}]`)
        )
      )
    ).sort((a, b) =>
      Temporal.PlainDate.compare(Temporal.PlainDate.from(a), Temporal.PlainDate.from(b))
    );

    const eligible = sortedRenewals.find(
      (candidate) =>
        Temporal.PlainDate.compare(Temporal.PlainDate.from(candidate), floorPlain) >= 0
    );
    if (!eligible) {
      throw new MarketplacePricingError(
        'missing_renewal_date',
        `No eligible contract renewal date exists on or after ${floorDate} (candidates: ${sortedRenewals.join(', ')}); refusing to backdate.`
      );
    }

    return {
      repricingTiming,
      resolvedEffectiveDate: eligible,
      floorDate,
      costEffectiveDate,
      earliestEligibleDate,
      basis: 'explicit_renewal_date',
    };
  }

  // `next_service_period_boundary`
  if (
    input.schedule.servicePeriodBoundaries &&
    input.schedule.servicePeriodBoundaries.length > 0
  ) {
    const sortedBoundaries = Array.from(
      new Set(
        input.schedule.servicePeriodBoundaries.map((d, idx) =>
          normalizeCalendarDate(d, `servicePeriodBoundaries[${idx}]`)
        )
      )
    ).sort((a, b) =>
      Temporal.PlainDate.compare(Temporal.PlainDate.from(a), Temporal.PlainDate.from(b))
    );

    const eligible = sortedBoundaries.find(
      (boundary) =>
        Temporal.PlainDate.compare(Temporal.PlainDate.from(boundary), floorPlain) >= 0
    );
    if (!eligible) {
      throw new MarketplacePricingError(
        'missing_effective_boundary',
        `No eligible service-period boundary exists on or after ${floorDate} in provided schedule.`
      );
    }

    return {
      repricingTiming,
      resolvedEffectiveDate: eligible,
      floorDate,
      costEffectiveDate,
      earliestEligibleDate,
      basis: 'explicit_service_period_boundary',
    };
  }

  if (input.schedule.billingCycle) {
    const cycle = input.schedule.billingCycle;
    const anchorInput = input.schedule.billingAnchor ?? {};
    try {
      validateAnchorSettingsForCycle(cycle, anchorInput);
    } catch (error) {
      throw new MarketplacePricingError(
        'invalid_input',
        error instanceof Error ? error.message : 'Invalid billing cycle anchor settings.'
      );
    }
    const normalizedAnchor = normalizeAnchorSettingsForCycle(cycle, anchorInput);
    const floorIso = `${floorDate}T00:00:00Z` as ISO8601String;
    const period = getBillingPeriodForDate(floorIso, cycle, normalizedAnchor);
    const periodStart = period.periodStartDate.slice(0, 10);
    const periodEnd = period.periodEndDate.slice(0, 10);
    const resolvedEffectiveDate = periodStart === floorDate ? periodStart : periodEnd;

    return {
      repricingTiming,
      resolvedEffectiveDate,
      floorDate,
      costEffectiveDate,
      earliestEligibleDate,
      basis: 'billing_cycle_anchor_boundary',
    };
  }

  throw new MarketplacePricingError(
    'missing_schedule_context',
    'repricingTiming "next_service_period_boundary" requires either servicePeriodBoundaries or billingCycle.'
  );
}

// ── Deterministic Decision Fingerprint (F018) ────────────────────────────────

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

/**
 * Canonical SHA-256 fingerprint over normalized pricing inputs so replaying an
 * identical observation + policy version always yields the identical decision.
 */
export function computePricingDecisionFingerprint(
  input: PricingDecisionFingerprintInput
): string {
  const canonical = JSON.stringify({
    v: 1,
    tenant: input.tenant,
    scopeKind: input.scopeKind,
    serviceId: input.serviceId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    configId: input.configId,
    assignmentId: input.assignmentId,
    policyId: input.policyId,
    policyVersionId: input.policyVersionId,
    policyVersionNumber: input.policyVersionNumber,
    precedenceSource: input.precedenceSource,
    pricingMode: input.pricingMode,
    rateDecimal: input.rateDecimal,
    repricingTiming: input.repricingTiming,
    resolvedEffectiveDate: input.resolvedEffectiveDate,
    supplierOfferId: input.supplierOfferId,
    costEntryId: input.costEntryId,
    costSourceKind: input.costSourceKind,
    costFinality: input.costFinality,
    costContentFingerprint: input.costContentFingerprint,
    unitCost: input.unitCost,
    unitOfMeasure: input.unitOfMeasure,
    currencyCode: input.currencyCode,
    computedUnitPrice: input.computedUnitPrice,
    sellUnitRateMinorUnits: input.sellUnitRateMinorUnits,
    currencyFractionDigits: input.currencyFractionDigits,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}
