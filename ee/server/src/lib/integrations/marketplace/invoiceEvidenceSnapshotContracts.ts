/**
 * Pure contracts, lossless BigInt cost/margin/proration math, and strict
 * internal / client-safe read projectors for invoice-linked marketplace licence
 * evidence snapshots (plan pl-1c2265e9, slice S12, features F026, F027).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 * Dark slice: pure types and deterministic evaluators; zero HTTP routes, UI,
 * or database I/O.
 */
import { currencyFractionDigits } from '@alga-psa/core';
import {
  assertIsoCurrencyCode,
  decimal6ToScaledBigInt,
  normalizeNumeric20_6,
  scaledBigIntToDecimal6,
  type MarketplaceCostFinality,
  type MarketplaceCostSourceKind,
} from './catalogMappingContracts';
import type {
  MarketplacePricingMode,
  MarketplacePricingPrecedenceSource,
  MarketplaceRepricingTiming,
} from './pricingPolicyContracts';
import type { MarketplaceBoundInvoiceVersionComponents } from './invoiceProtectionContracts';

// ── Constants & Enumerations ─────────────────────────────────────────────────

export const MARKETPLACE_INVOICE_SNAPSHOT_STATUSES = ['draft', 'finalized'] as const;
export type MarketplaceInvoiceSnapshotStatus =
  (typeof MARKETPLACE_INVOICE_SNAPSHOT_STATUSES)[number];

export const MARKETPLACE_INVOICE_EVIDENCE_SEGMENT_KINDS = [
  'recurring',
  'contract_change',
] as const;
export type MarketplaceInvoiceEvidenceSegmentKind =
  (typeof MARKETPLACE_INVOICE_EVIDENCE_SEGMENT_KINDS)[number];

export const MARKETPLACE_INVOICE_MARGIN_STATUSES = [
  'computed',
  'missing_cost',
  'currency_mismatch',
  'not_applicable',
] as const;
export type MarketplaceInvoiceMarginStatus =
  (typeof MARKETPLACE_INVOICE_MARGIN_STATUSES)[number];

export type MarketplaceInvoiceEvidenceSnapshotErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'unauthorized'
  | 'forbidden'
  | 'not_finalized'
  | 'snapshot_immutable';

export class MarketplaceInvoiceEvidenceSnapshotError extends Error {
  public readonly code: MarketplaceInvoiceEvidenceSnapshotErrorCode;

  constructor(code: MarketplaceInvoiceEvidenceSnapshotErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceInvoiceEvidenceSnapshotError';
    this.code = code;
  }
}

export const CLIENT_SAFE_SNAPSHOT_HEADER_KEYS = [
  'invoiceId',
  'invoiceNumber',
  'currencyCode',
  'billingPeriodStart',
  'billingPeriodEnd',
  'finalizedAt',
  'segments',
] as const;

export const CLIENT_SAFE_SNAPSHOT_SEGMENT_KEYS = [
  'productName',
  'productSku',
  'unitOfMeasure',
  'lineDescription',
  'segmentStart',
  'segmentEnd',
  'quantity',
  'isProrated',
  'coveredDays',
  'periodDays',
  'segmentKind',
  'sellUnitRateMinorUnits',
  'sellNetAmountMinorUnits',
  'currencyCode',
] as const;

// ── Persisted Row Interfaces ─────────────────────────────────────────────────

export interface MarketplaceInvoiceEvidenceSnapshotRow {
  readonly tenant: string;
  readonly snapshot_id: string;
  readonly invoice_id: string;
  readonly client_id: string;
  readonly invoice_number: string | null;
  readonly invoice_status: string;
  readonly snapshot_status: MarketplaceInvoiceSnapshotStatus;
  readonly currency_code: string;
  readonly currency_fraction_digits: number;
  readonly billing_period_start: Date | string | null;
  readonly billing_period_end: Date | string | null;
  readonly subtotal_minor_units: string | number;
  readonly tax_minor_units: string | number;
  readonly total_amount_minor_units: string | number;
  readonly version_token: string;
  readonly source_version: string;
  readonly policy_version: string;
  readonly draft_state_version: string;
  readonly contract_revision_version: string;
  readonly binding_ids: readonly string[] | string;
  readonly segment_count: number;
  readonly captured_at: Date | string;
  readonly captured_by: string | null;
  readonly finalized_at: Date | string | null;
  readonly finalized_by: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

export interface MarketplaceInvoiceEvidenceSnapshotSegmentRow {
  readonly tenant: string;
  readonly segment_id: string;
  readonly snapshot_id: string;
  readonly invoice_id: string;
  readonly segment_ordinal: number;
  readonly segment_kind: MarketplaceInvoiceEvidenceSegmentKind;
  readonly segment_start: Date | string;
  readonly segment_end: Date | string;
  readonly quantity: string | number;
  readonly prior_quantity: string | number | null;
  readonly quantity_delta: string | number | null;
  readonly service_id: string;
  readonly product_name: string;
  readonly product_sku: string | null;
  readonly unit_of_measure: string;
  readonly line_description: string;
  readonly client_id: string;
  readonly client_contract_id: string;
  readonly contract_line_id: string;
  readonly config_id: string | null;
  readonly binding_id: string;
  readonly quantity_authority: string;
  readonly measure: string;
  readonly invoice_charge_item_id: string | null;
  readonly invoice_charge_detail_id: string | null;
  readonly settled_adjustment_id: string | null;
  readonly sell_currency_code: string;
  readonly sell_unit_rate_minor_units: string | number;
  readonly sell_unit_rate_decimal: string | number;
  readonly sell_net_amount_minor_units: string | number;
  readonly sell_tax_amount_minor_units: string | number;
  readonly pricing_mode: MarketplacePricingMode;
  readonly precedence_source: MarketplacePricingPrecedenceSource;
  readonly policy_id: string | null;
  readonly policy_version_id: string | null;
  readonly policy_version_number: number | null;
  readonly rate_decimal: string | number | null;
  readonly repricing_timing: MarketplaceRepricingTiming | null;
  readonly pricing_decision_id: string | null;
  readonly pricing_publication_id: string | null;
  readonly revision_id: string | null;
  readonly revision_version: number | null;
  readonly segment_key: string | null;
  readonly subject_mapping_id: string | null;
  readonly observation_ids: readonly string[] | string;
  readonly share_ids: readonly string[] | string;
  readonly evidence_refs: readonly string[] | string;
  readonly supplier_offer_id: string | null;
  readonly cost_entry_id: string | null;
  readonly cost_source_kind: MarketplaceCostSourceKind | null;
  readonly cost_finality: MarketplaceCostFinality | null;
  readonly cost_currency_code: string | null;
  readonly cost_unit_rate: string | number | null;
  readonly cost_total_amount: string | number | null;
  readonly cost_effective_start: Date | string | null;
  readonly cost_observed_at: Date | string | null;
  readonly margin_amount_minor_units: string | number | null;
  readonly margin_rate_decimal: string | number | null;
  readonly margin_status: MarketplaceInvoiceMarginStatus;
  readonly is_prorated: boolean;
  readonly covered_days: number | null;
  readonly period_days: number | null;
  readonly proration_factor: string | number;
  readonly proration_basis: string | null;
  readonly created_at: Date | string;
}

// ── Internal & Client-Safe Projection Types ──────────────────────────────────

export interface MarketplaceInvoiceEvidenceVersionStampSummary
  extends MarketplaceBoundInvoiceVersionComponents {
  readonly versionToken: string;
}

export interface MarketplaceInternalInvoiceEvidenceSegment {
  readonly segmentId: string;
  readonly segmentOrdinal: number;
  readonly segmentKind: MarketplaceInvoiceEvidenceSegmentKind;
  readonly segmentStart: string;
  readonly segmentEnd: string;
  readonly quantity: string;
  readonly priorQuantity: string | null;
  readonly quantityDelta: string | null;
  readonly serviceId: string;
  readonly productName: string;
  readonly productSku: string | null;
  readonly unitOfMeasure: string;
  readonly lineDescription: string;
  readonly clientId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly configId: string | null;
  readonly bindingId: string;
  readonly quantityAuthority: string;
  readonly measure: string;
  readonly invoiceChargeItemId: string | null;
  readonly invoiceChargeDetailId: string | null;
  readonly settledAdjustmentId: string | null;
  readonly sellCurrencyCode: string;
  readonly sellUnitRateMinorUnits: number;
  readonly sellUnitRateDecimal: string;
  readonly sellNetAmountMinorUnits: number;
  readonly sellTaxAmountMinorUnits: number;
  readonly pricingMode: MarketplacePricingMode;
  readonly precedenceSource: MarketplacePricingPrecedenceSource;
  readonly policyId: string | null;
  readonly policyVersionId: string | null;
  readonly policyVersionNumber: number | null;
  readonly rateDecimal: string | null;
  readonly repricingTiming: MarketplaceRepricingTiming | null;
  readonly pricingDecisionId: string | null;
  readonly pricingPublicationId: string | null;
  readonly revisionId: string | null;
  readonly revisionVersion: number | null;
  readonly segmentKey: string | null;
  readonly subjectMappingId: string | null;
  readonly observationIds: readonly string[];
  readonly shareIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly supplierOfferId: string | null;
  readonly costEntryId: string | null;
  readonly costSourceKind: MarketplaceCostSourceKind | null;
  readonly costFinality: MarketplaceCostFinality | null;
  readonly costCurrencyCode: string | null;
  readonly costUnitRate: string | null;
  readonly costTotalAmount: string | null;
  readonly costEffectiveStart: string | null;
  readonly costObservedAt: string | null;
  readonly marginAmountMinorUnits: number | null;
  readonly marginRateDecimal: string | null;
  readonly marginStatus: MarketplaceInvoiceMarginStatus;
  readonly isProrated: boolean;
  readonly coveredDays: number | null;
  readonly periodDays: number | null;
  readonly prorationFactor: string;
  readonly prorationBasis: string | null;
}

export interface MarketplaceInternalInvoiceEvidenceSnapshot {
  readonly snapshotId: string;
  readonly tenant: string;
  readonly invoiceId: string;
  readonly clientId: string;
  readonly invoiceNumber: string | null;
  readonly invoiceStatus: string;
  readonly snapshotStatus: MarketplaceInvoiceSnapshotStatus;
  readonly currencyCode: string;
  readonly currencyFractionDigits: number;
  readonly billingPeriodStart: string | null;
  readonly billingPeriodEnd: string | null;
  readonly subtotalMinorUnits: number;
  readonly taxMinorUnits: number;
  readonly totalAmountMinorUnits: number;
  readonly versionStamp: MarketplaceInvoiceEvidenceVersionStampSummary;
  readonly bindingIds: readonly string[];
  readonly segmentCount: number;
  readonly capturedAt: string;
  readonly capturedBy: string | null;
  readonly finalizedAt: string | null;
  readonly finalizedBy: string | null;
  readonly segments: readonly MarketplaceInternalInvoiceEvidenceSegment[];
}

/**
 * Strict allowlist customer-safe segment projection.
 * Contains ONLY customer-safe sell-side fields. Wholesale costs, supplier
 * offers, margins, pricing policies, internal IDs, version tokens, and pool
 * residuals are structurally excluded.
 */
export interface MarketplaceClientSafeInvoiceEvidenceSegment {
  readonly productName: string;
  readonly productSku: string | null;
  readonly unitOfMeasure: string;
  readonly lineDescription: string;
  readonly segmentStart: string;
  readonly segmentEnd: string;
  readonly quantity: string;
  readonly isProrated: boolean;
  readonly coveredDays: number | null;
  readonly periodDays: number | null;
  readonly segmentKind: MarketplaceInvoiceEvidenceSegmentKind;
  readonly sellUnitRateMinorUnits: number;
  readonly sellNetAmountMinorUnits: number;
  readonly currencyCode: string;
}

/**
 * Strict allowlist customer-safe invoice evidence snapshot projection.
 */
export interface MarketplaceClientSafeInvoiceEvidenceSnapshot {
  readonly invoiceId: string;
  readonly invoiceNumber: string | null;
  readonly currencyCode: string;
  readonly billingPeriodStart: string | null;
  readonly billingPeriodEnd: string | null;
  readonly finalizedAt: string | null;
  readonly segments: readonly MarketplaceClientSafeInvoiceEvidenceSegment[];
}

// ── Lossless BigInt Arithmetic Helpers ───────────────────────────────────────

const SCALE_6 = 1_000_000n;

function divRoundHalfUpSigned(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) {
    throw new MarketplaceInvoiceEvidenceSnapshotError(
      'invalid_input',
      'Denominator must be non-zero for exact rational division.'
    );
  }
  const sign = (numerator < 0n) !== (denominator < 0n) ? -1n : 1n;
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;
  const quotient = (absNum * 2n + absDen) / (absDen * 2n);
  return sign < 0n ? -quotient : quotient;
}

function pow10BigInt(exp: number): bigint {
  let out = 1n;
  for (let i = 0; i < exp; i++) {
    out *= 10n;
  }
  return out;
}

/**
 * Convert an integer amount in ISO-4217 minor units (e.g., 10000 cents in USD,
 * 500 yen in JPY, 1250 fils in KWD) to a canonical 6-decimal string using
 * `@alga-psa/core` `currencyFractionDigits`.
 */
export function minorUnitsToDecimal6Pure(
  minorUnits: number | bigint,
  currencyCode: string
): {
  readonly decimal6: string;
  readonly fractionDigits: number;
} {
  const normalizedCurrency = assertIsoCurrencyCode(currencyCode, 'currencyCode');
  const fractionDigits = currencyFractionDigits(normalizedCurrency);
  const minorBig = typeof minorUnits === 'bigint' ? minorUnits : BigInt(Math.round(minorUnits));
  const minorScale = pow10BigInt(fractionDigits);
  const scaled6 =
    fractionDigits <= 6
      ? minorBig * pow10BigInt(6 - fractionDigits)
      : divRoundHalfUpSigned(minorBig * SCALE_6, minorScale);
  return {
    decimal6: scaledBigIntToDecimal6(scaled6),
    fractionDigits,
  };
}

/**
 * Compute deterministic proration factor (`numeric(20, 6)`) from covered days
 * and period days using exact BigInt half-up rounding.
 */
export function computeProrationFactorPure(
  coveredDays: number | null | undefined,
  periodDays: number | null | undefined
): {
  readonly isProrated: boolean;
  readonly coveredDays: number | null;
  readonly periodDays: number | null;
  readonly prorationFactor: string;
} {
  if (
    coveredDays == null ||
    periodDays == null ||
    !Number.isFinite(coveredDays) ||
    !Number.isFinite(periodDays) ||
    periodDays <= 0
  ) {
    return {
      isProrated: false,
      coveredDays: coveredDays != null && Number.isFinite(coveredDays) ? Math.trunc(coveredDays) : null,
      periodDays: periodDays != null && Number.isFinite(periodDays) && periodDays > 0 ? Math.trunc(periodDays) : null,
      prorationFactor: '1.000000',
    };
  }
  const c = Math.max(0, Math.trunc(coveredDays));
  const p = Math.trunc(periodDays);
  const factorMicro = divRoundHalfUpSigned(BigInt(c) * SCALE_6, BigInt(p));
  return {
    isProrated: c !== p,
    coveredDays: c,
    periodDays: p,
    prorationFactor: scaledBigIntToDecimal6(factorMicro),
  };
}

export interface ComputeSegmentCostAndMarginInput {
  readonly segmentKind: MarketplaceInvoiceEvidenceSegmentKind;
  /** Effective quantity in segment (positive/non-negative). */
  readonly quantity: string | number;
  /** For `contract_change` segments, the signed delta quantity billed by this adjustment. */
  readonly quantityDelta?: string | number | null;
  readonly sellCurrencyCode: string;
  readonly sellUnitRateMinorUnits: number;
  readonly sellNetAmountMinorUnits: number;
  readonly costCurrencyCode?: string | null;
  readonly costUnitRate?: string | number | null;
  readonly coveredDays?: number | null;
  readonly periodDays?: number | null;
}

export interface ComputeSegmentCostAndMarginResult {
  readonly sellCurrencyCode: string;
  readonly sellFractionDigits: number;
  readonly sellUnitRateDecimal: string;
  readonly costCurrencyCode: string | null;
  readonly costUnitRate: string | null;
  readonly costTotalAmount: string | null;
  readonly marginAmountMinorUnits: number | null;
  readonly marginRateDecimal: string | null;
  readonly marginStatus: MarketplaceInvoiceMarginStatus;
  readonly isProrated: boolean;
  readonly coveredDays: number | null;
  readonly periodDays: number | null;
  readonly prorationFactor: string;
}

/**
 * Pure lossless BigInt cost, proration, and gross-margin calculator.
 *
 * Guarantees:
 *   - Uses `@alga-psa/core` `currencyFractionDigits` for minor-unit conversion.
 *   - Never infers exchange rates: when `costCurrencyCode !== sellCurrencyCode`,
 *     `costTotalAmount` is computed in `costCurrencyCode` while `marginStatus`
 *     is `'currency_mismatch'` and margin fields are `null`.
 *   - For `contract_change` segments, wholesale cost is computed over the
 *     signed `quantityDelta` scaled by `coveredDays / periodDays` so mid-period
 *     additions and reductions align with the true-up charge's signed net sell
 *     amount.
 */
export function computeSegmentCostAndMarginPure(
  input: ComputeSegmentCostAndMarginInput
): ComputeSegmentCostAndMarginResult {
  const sellCurrency = assertIsoCurrencyCode(input.sellCurrencyCode, 'sellCurrencyCode');
  const { decimal6: sellUnitRateDecimal, fractionDigits: sellFractionDigits } =
    minorUnitsToDecimal6Pure(input.sellUnitRateMinorUnits, sellCurrency);

  const proration = computeProrationFactorPure(input.coveredDays, input.periodDays);

  const normalizedQuantity = normalizeNumeric20_6(String(input.quantity), 'quantity', {
    allowNegative: false,
  });
  const effectiveBillableQtyStr =
    input.segmentKind === 'contract_change' && input.quantityDelta != null
      ? normalizeNumeric20_6(String(input.quantityDelta), 'quantityDelta', { allowNegative: true })
      : normalizedQuantity;
  const effectiveQtyMicro = decimal6ToScaledBigInt(effectiveBillableQtyStr);

  const normalizedCostCurrency =
    input.costCurrencyCode != null && String(input.costCurrencyCode).trim().length > 0
      ? assertIsoCurrencyCode(input.costCurrencyCode, 'costCurrencyCode')
      : null;

  const normalizedCostUnitRate =
    input.costUnitRate != null && String(input.costUnitRate).trim().length > 0
      ? normalizeNumeric20_6(String(input.costUnitRate), 'costUnitRate', { allowNegative: false })
      : null;

  if (normalizedCostUnitRate === null || normalizedCostCurrency === null) {
    return {
      sellCurrencyCode: sellCurrency,
      sellFractionDigits,
      sellUnitRateDecimal,
      costCurrencyCode: normalizedCostCurrency,
      costUnitRate: normalizedCostUnitRate,
      costTotalAmount: null,
      marginAmountMinorUnits: null,
      marginRateDecimal: null,
      marginStatus: 'missing_cost',
      ...proration,
    };
  }

  const costUnitMicro = decimal6ToScaledBigInt(normalizedCostUnitRate);
  const daysNum =
    proration.coveredDays != null && proration.periodDays != null
      ? BigInt(proration.coveredDays)
      : 1n;
  const daysDen =
    proration.coveredDays != null && proration.periodDays != null
      ? BigInt(proration.periodDays)
      : 1n;

  // Exact rational total cost in currency major units:
  //   (costUnitMicro / 10^6) * (effectiveQtyMicro / 10^6) * (daysNum / daysDen)
  // Scaled to 10^-6 (micro-units of major currency):
  //   (costUnitMicro * effectiveQtyMicro * daysNum) / (10^6 * daysDen)
  const costTotalNumerator = costUnitMicro * effectiveQtyMicro * daysNum;
  const costTotalMicroDen = SCALE_6 * daysDen;
  const costTotalMicro = divRoundHalfUpSigned(costTotalNumerator, costTotalMicroDen);
  const costTotalAmount = scaledBigIntToDecimal6(costTotalMicro);

  // Never infer FX when cost and sell currencies differ.
  if (normalizedCostCurrency !== sellCurrency) {
    return {
      sellCurrencyCode: sellCurrency,
      sellFractionDigits,
      sellUnitRateDecimal,
      costCurrencyCode: normalizedCostCurrency,
      costUnitRate: normalizedCostUnitRate,
      costTotalAmount,
      marginAmountMinorUnits: null,
      marginRateDecimal: null,
      marginStatus: 'currency_mismatch',
      ...proration,
    };
  }

  const sellNetBig = BigInt(Math.round(input.sellNetAmountMinorUnits));

  // If both billable quantity and sell net are zero, margin is not applicable.
  if (effectiveQtyMicro === 0n && sellNetBig === 0n) {
    return {
      sellCurrencyCode: sellCurrency,
      sellFractionDigits,
      sellUnitRateDecimal,
      costCurrencyCode: normalizedCostCurrency,
      costUnitRate: normalizedCostUnitRate,
      costTotalAmount,
      marginAmountMinorUnits: 0,
      marginRateDecimal: null,
      marginStatus: 'not_applicable',
      ...proration,
    };
  }

  // Convert exact unrounded rational cost total directly to sell currency minor units
  // to avoid double-rounding:
  //   costMinor = (costUnitMicro * effectiveQtyMicro * daysNum * 10^fractionDigits) / (10^12 * daysDen)
  const minorScale = pow10BigInt(sellFractionDigits);
  const costMinorUnits = divRoundHalfUpSigned(
    costTotalNumerator * minorScale,
    SCALE_6 * SCALE_6 * daysDen
  );
  const marginMinorBig = sellNetBig - costMinorUnits;

  let marginRateDecimal: string | null = null;
  if (sellNetBig !== 0n) {
    const marginRateMicro = divRoundHalfUpSigned(marginMinorBig * SCALE_6, sellNetBig);
    marginRateDecimal = scaledBigIntToDecimal6(marginRateMicro);
  }

  return {
    sellCurrencyCode: sellCurrency,
    sellFractionDigits,
    sellUnitRateDecimal,
    costCurrencyCode: normalizedCostCurrency,
    costUnitRate: normalizedCostUnitRate,
    costTotalAmount,
    marginAmountMinorUnits: Number(marginMinorBig),
    marginRateDecimal,
    marginStatus: 'computed',
    ...proration,
  };
}

// ── Row Normalization Helpers ────────────────────────────────────────────────

function dateOnlyOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const str = String(value).trim();
  if (!str) return null;
  return str.length >= 10 ? str.slice(0, 10) : str;
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const str = String(value).trim();
  if (!str) return null;
  const ms = Date.parse(str);
  return Number.isNaN(ms) ? str : new Date(ms).toISOString();
}

function parseStringArray(value: readonly string[] | string | null | undefined): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === 'string');
      }
    } catch {
      return [];
    }
  }
  return [];
}

function decimalStringOrNull(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  return str.length > 0 ? str : null;
}

function numberOrNull(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// ── Pure Deterministic Projectors (F027) ─────────────────────────────────────

/**
 * Project persisted snapshot header + ordered segment rows into the full
 * internal operator view (including wholesale cost, gross margin, pricing
 * policy provenance, version stamps, and source evidence links).
 */
export function projectInternalInvoiceEvidenceSnapshotPure(
  header: MarketplaceInvoiceEvidenceSnapshotRow,
  segments: readonly MarketplaceInvoiceEvidenceSnapshotSegmentRow[]
): MarketplaceInternalInvoiceEvidenceSnapshot {
  const orderedSegments = [...segments].sort(
    (a, b) => Number(a.segment_ordinal) - Number(b.segment_ordinal)
  );

  return {
    snapshotId: String(header.snapshot_id),
    tenant: String(header.tenant),
    invoiceId: String(header.invoice_id),
    clientId: String(header.client_id),
    invoiceNumber: header.invoice_number != null ? String(header.invoice_number) : null,
    invoiceStatus: String(header.invoice_status),
    snapshotStatus: header.snapshot_status,
    currencyCode: String(header.currency_code),
    currencyFractionDigits: Number(header.currency_fraction_digits),
    billingPeriodStart: dateOnlyOrNull(header.billing_period_start),
    billingPeriodEnd: dateOnlyOrNull(header.billing_period_end),
    subtotalMinorUnits: Math.round(Number(header.subtotal_minor_units ?? 0)),
    taxMinorUnits: Math.round(Number(header.tax_minor_units ?? 0)),
    totalAmountMinorUnits: Math.round(Number(header.total_amount_minor_units ?? 0)),
    versionStamp: {
      versionToken: String(header.version_token),
      sourceVersion: String(header.source_version),
      policyVersion: String(header.policy_version),
      draftStateVersion: String(header.draft_state_version),
      contractRevisionVersion: String(header.contract_revision_version),
    },
    bindingIds: parseStringArray(header.binding_ids),
    segmentCount: orderedSegments.length,
    capturedAt: isoOrNull(header.captured_at) ?? '',
    capturedBy: header.captured_by != null ? String(header.captured_by) : null,
    finalizedAt: isoOrNull(header.finalized_at),
    finalizedBy: header.finalized_by != null ? String(header.finalized_by) : null,
    segments: orderedSegments.map((seg) => ({
      segmentId: String(seg.segment_id),
      segmentOrdinal: Number(seg.segment_ordinal),
      segmentKind: seg.segment_kind,
      segmentStart: dateOnlyOrNull(seg.segment_start) ?? '',
      segmentEnd: dateOnlyOrNull(seg.segment_end) ?? '',
      quantity: String(seg.quantity),
      priorQuantity: decimalStringOrNull(seg.prior_quantity),
      quantityDelta: decimalStringOrNull(seg.quantity_delta),
      serviceId: String(seg.service_id),
      productName: String(seg.product_name),
      productSku: seg.product_sku != null ? String(seg.product_sku) : null,
      unitOfMeasure: String(seg.unit_of_measure),
      lineDescription: String(seg.line_description),
      clientId: String(seg.client_id),
      clientContractId: String(seg.client_contract_id),
      contractLineId: String(seg.contract_line_id),
      configId: seg.config_id != null ? String(seg.config_id) : null,
      bindingId: String(seg.binding_id),
      quantityAuthority: String(seg.quantity_authority),
      measure: String(seg.measure),
      invoiceChargeItemId:
        seg.invoice_charge_item_id != null ? String(seg.invoice_charge_item_id) : null,
      invoiceChargeDetailId:
        seg.invoice_charge_detail_id != null ? String(seg.invoice_charge_detail_id) : null,
      settledAdjustmentId:
        seg.settled_adjustment_id != null ? String(seg.settled_adjustment_id) : null,
      sellCurrencyCode: String(seg.sell_currency_code),
      sellUnitRateMinorUnits: Math.round(Number(seg.sell_unit_rate_minor_units ?? 0)),
      sellUnitRateDecimal: String(seg.sell_unit_rate_decimal),
      sellNetAmountMinorUnits: Math.round(Number(seg.sell_net_amount_minor_units ?? 0)),
      sellTaxAmountMinorUnits: Math.round(Number(seg.sell_tax_amount_minor_units ?? 0)),
      pricingMode: seg.pricing_mode,
      precedenceSource: seg.precedence_source,
      policyId: seg.policy_id != null ? String(seg.policy_id) : null,
      policyVersionId: seg.policy_version_id != null ? String(seg.policy_version_id) : null,
      policyVersionNumber: numberOrNull(seg.policy_version_number),
      rateDecimal: decimalStringOrNull(seg.rate_decimal),
      repricingTiming: seg.repricing_timing ?? null,
      pricingDecisionId: seg.pricing_decision_id != null ? String(seg.pricing_decision_id) : null,
      pricingPublicationId:
        seg.pricing_publication_id != null ? String(seg.pricing_publication_id) : null,
      revisionId: seg.revision_id != null ? String(seg.revision_id) : null,
      revisionVersion: numberOrNull(seg.revision_version),
      segmentKey: seg.segment_key != null ? String(seg.segment_key) : null,
      subjectMappingId: seg.subject_mapping_id != null ? String(seg.subject_mapping_id) : null,
      observationIds: parseStringArray(seg.observation_ids),
      shareIds: parseStringArray(seg.share_ids),
      evidenceRefs: parseStringArray(seg.evidence_refs),
      supplierOfferId: seg.supplier_offer_id != null ? String(seg.supplier_offer_id) : null,
      costEntryId: seg.cost_entry_id != null ? String(seg.cost_entry_id) : null,
      costSourceKind: seg.cost_source_kind ?? null,
      costFinality: seg.cost_finality ?? null,
      costCurrencyCode: seg.cost_currency_code != null ? String(seg.cost_currency_code) : null,
      costUnitRate: decimalStringOrNull(seg.cost_unit_rate),
      costTotalAmount: decimalStringOrNull(seg.cost_total_amount),
      costEffectiveStart: isoOrNull(seg.cost_effective_start),
      costObservedAt: isoOrNull(seg.cost_observed_at),
      marginAmountMinorUnits:
        seg.margin_amount_minor_units != null
          ? Math.round(Number(seg.margin_amount_minor_units))
          : null,
      marginRateDecimal: decimalStringOrNull(seg.margin_rate_decimal),
      marginStatus: seg.margin_status,
      isProrated: Boolean(seg.is_prorated),
      coveredDays: numberOrNull(seg.covered_days),
      periodDays: numberOrNull(seg.period_days),
      prorationFactor: String(seg.proration_factor),
      prorationBasis: seg.proration_basis != null ? String(seg.proration_basis) : null,
    })),
  };
}

/**
 * Strict allowlist customer-safe projector.
 *
 * Explicitly constructs brand-new objects containing ONLY the customer-safe
 * allowlist keys (never spreads or strips a denylist), guaranteeing that no
 * wholesale cost, supplier offer, margin, policy, version token, or internal
 * identifier can ever appear in the returned object or its JSON serialization.
 */
export function projectClientSafeInvoiceEvidenceSnapshotPure(
  header: MarketplaceInvoiceEvidenceSnapshotRow,
  segments: readonly MarketplaceInvoiceEvidenceSnapshotSegmentRow[]
): MarketplaceClientSafeInvoiceEvidenceSnapshot {
  const orderedSegments = [...segments].sort(
    (a, b) => Number(a.segment_ordinal) - Number(b.segment_ordinal)
  );

  const clientSafeSegments: MarketplaceClientSafeInvoiceEvidenceSegment[] = orderedSegments.map(
    (seg) => ({
      productName: String(seg.product_name),
      productSku: seg.product_sku != null ? String(seg.product_sku) : null,
      unitOfMeasure: String(seg.unit_of_measure),
      lineDescription: String(seg.line_description),
      segmentStart: dateOnlyOrNull(seg.segment_start) ?? '',
      segmentEnd: dateOnlyOrNull(seg.segment_end) ?? '',
      quantity: String(seg.quantity),
      isProrated: Boolean(seg.is_prorated),
      coveredDays: numberOrNull(seg.covered_days),
      periodDays: numberOrNull(seg.period_days),
      segmentKind: seg.segment_kind,
      sellUnitRateMinorUnits: Math.round(Number(seg.sell_unit_rate_minor_units ?? 0)),
      sellNetAmountMinorUnits: Math.round(Number(seg.sell_net_amount_minor_units ?? 0)),
      currencyCode: String(seg.sell_currency_code),
    })
  );

  return {
    invoiceId: String(header.invoice_id),
    invoiceNumber: header.invoice_number != null ? String(header.invoice_number) : null,
    currencyCode: String(header.currency_code),
    billingPeriodStart: dateOnlyOrNull(header.billing_period_start),
    billingPeriodEnd: dateOnlyOrNull(header.billing_period_end),
    finalizedAt: isoOrNull(header.finalized_at),
    segments: clientSafeSegments,
  };
}
