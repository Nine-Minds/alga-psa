/**
 * Community Edition inert stubs for invoice-linked marketplace licence evidence
 * snapshot contracts and projectors (plan pl-1c2265e9, slice S12, features F026, F027).
 *
 * Imports nothing from `ee/` or `@alga-psa/billing`.
 */
import type {
  MarketplaceCostFinality,
  MarketplaceCostSourceKind,
} from './catalogMappingContracts';
import type {
  MarketplacePricingMode,
  MarketplacePricingPrecedenceSource,
  MarketplaceRepricingTiming,
} from './pricingPolicyContracts';
import type { MarketplaceBoundInvoiceVersionComponents } from './invoiceProtectionContracts';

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

export interface MarketplaceClientSafeInvoiceEvidenceSnapshot {
  readonly invoiceId: string;
  readonly invoiceNumber: string | null;
  readonly currencyCode: string;
  readonly billingPeriodStart: string | null;
  readonly billingPeriodEnd: string | null;
  readonly finalizedAt: string | null;
  readonly segments: readonly MarketplaceClientSafeInvoiceEvidenceSegment[];
}

export interface ComputeSegmentCostAndMarginInput {
  readonly segmentKind: MarketplaceInvoiceEvidenceSegmentKind;
  readonly quantity: string | number;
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

export function minorUnitsToDecimal6Pure(
  _minorUnits: number | bigint,
  _currencyCode: string
): { readonly decimal6: string; readonly fractionDigits: number } {
  throw new MarketplaceInvoiceEvidenceSnapshotError(
    'edition_unavailable',
    'minorUnitsToDecimal6Pure requires Alga PSA Enterprise Edition.'
  );
}

export function computeProrationFactorPure(
  _coveredDays: number | null | undefined,
  _periodDays: number | null | undefined
): {
  readonly isProrated: boolean;
  readonly coveredDays: number | null;
  readonly periodDays: number | null;
  readonly prorationFactor: string;
} {
  throw new MarketplaceInvoiceEvidenceSnapshotError(
    'edition_unavailable',
    'computeProrationFactorPure requires Alga PSA Enterprise Edition.'
  );
}

export function computeSegmentCostAndMarginPure(
  _input: ComputeSegmentCostAndMarginInput
): ComputeSegmentCostAndMarginResult {
  throw new MarketplaceInvoiceEvidenceSnapshotError(
    'edition_unavailable',
    'computeSegmentCostAndMarginPure requires Alga PSA Enterprise Edition.'
  );
}

export function projectInternalInvoiceEvidenceSnapshotPure(
  _header: MarketplaceInvoiceEvidenceSnapshotRow,
  _segments: readonly MarketplaceInvoiceEvidenceSnapshotSegmentRow[]
): MarketplaceInternalInvoiceEvidenceSnapshot {
  throw new MarketplaceInvoiceEvidenceSnapshotError(
    'edition_unavailable',
    'projectInternalInvoiceEvidenceSnapshotPure requires Alga PSA Enterprise Edition.'
  );
}

export function projectClientSafeInvoiceEvidenceSnapshotPure(
  _header: MarketplaceInvoiceEvidenceSnapshotRow,
  _segments: readonly MarketplaceInvoiceEvidenceSnapshotSegmentRow[]
): MarketplaceClientSafeInvoiceEvidenceSnapshot {
  throw new MarketplaceInvoiceEvidenceSnapshotError(
    'edition_unavailable',
    'projectClientSafeInvoiceEvidenceSnapshotPure requires Alga PSA Enterprise Edition.'
  );
}
