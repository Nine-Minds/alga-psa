/**
 * Community Edition inert stub for marketplace contract-item quantity
 * application contracts, validators, segment projection, fingerprinting, and
 * pure planner.
 *
 * Marketplace quantity application exists only in Alga PSA Enterprise Edition.
 * Imports nothing from `ee/` or `@alga-psa/billing`.
 */
import type {
  MarketplaceBillingHoldReason,
  MarketplaceContractBindingStatus,
  MarketplaceContractItemBillingHold,
  MarketplaceQuantityAuthority,
  MarketplaceQuantityEvidenceStatus,
} from './contractBindingContracts';

export const MARKETPLACE_QUANTITY_PRORATION_MODES = [
  'prorated_mid_period',
  'boundary_only',
] as const;
export type MarketplaceQuantityProrationMode =
  (typeof MARKETPLACE_QUANTITY_PRORATION_MODES)[number];

export const MARKETPLACE_QUANTITY_APPLICATION_OUTCOMES = [
  'applied',
  'already_applied',
  'noop_unchanged',
  'noop_authority',
  'held',
  'skipped_inactive',
  'conflict',
  'ineligible',
  'protected_period',
] as const;
export type MarketplaceQuantityApplicationOutcome =
  (typeof MARKETPLACE_QUANTITY_APPLICATION_OUTCOMES)[number];

export type MarketplaceQuantityApplicationErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'invalid_period'
  | 'binding_not_found'
  | 'invalid_contract_item'
  | 'ambiguous_config'
  | 'ineligible_target'
  | 'non_integer_quantity'
  | 'unit_mismatch'
  | 'conflict';

export class MarketplaceQuantityApplicationError extends Error {
  public readonly code: MarketplaceQuantityApplicationErrorCode;

  constructor(code: MarketplaceQuantityApplicationErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceQuantityApplicationError';
    this.code = code;
  }
}

const EDITION_ERROR_MESSAGE =
  'Marketplace contract quantity application is only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceQuantityApplicationError('edition_unavailable', EDITION_ERROR_MESSAGE);
}

export interface NormalizedQuantityPeriodBounds {
  readonly periodStartDate: string;
  readonly periodEndDate: string;
  readonly periodStartIso: string;
  readonly periodEndIso: string;
  readonly fullPeriodDays: number;
}

export interface TimestampedQuantitySegmentInput {
  readonly segmentStart: string;
  readonly segmentEnd: string;
  readonly quantity: string;
  readonly unit?: string | null;
}

export interface MarketplaceQuantitySegmentSpec {
  readonly segmentStart: string;
  readonly segmentEnd: string;
  readonly quantity: number;
}

export interface MarketplaceDatedSegmentCalculation {
  readonly segmentKey: string;
  readonly segmentStart: string;
  readonly segmentEnd: string;
  readonly baselineQuantity: number;
  readonly quantity: number;
  readonly quantityDelta: number;
  readonly unitRateCents: number;
  readonly coveredDays: number;
  readonly fullPeriodDays: number;
  readonly amountCents: number;
  readonly reason: string;
}

export interface PlanMarketplaceQuantityApplicationInput {
  readonly tenant: string;
  readonly bindingId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string;
  readonly quantityAuthority: MarketplaceQuantityAuthority;
  readonly bindingStatus: MarketplaceContractBindingStatus;
  readonly enableProration: boolean;
  readonly periodStartDate: string;
  readonly periodEndDate: string;
  readonly baselineQuantity: number;
  readonly currentBoundaryQuantity: number;
  readonly currentPeriodUnitRateCents: number | null;
  readonly preservedBoundaryPricePolicy: 'override' | 'catalog';
  readonly preservedBoundaryUnitRateCents: number | null;
  readonly nextBoundaryCatalogUnitRateCents?: number | null;
  readonly recurringUnitKind?: 'product' | 'service';
  readonly currencyCode?: string;
  readonly holdDecision: MarketplaceContractItemBillingHold;
  readonly authoritativeQuantityStatus: MarketplaceQuantityEvidenceStatus;
  readonly proposedQuantity: string | null;
  readonly datedSegments?: readonly MarketplaceQuantitySegmentSpec[];
  readonly hasExistingPendingAdjustmentsOnBoundaryRevision?: boolean;
}

export interface MarketplaceQuantityApplicationPlan {
  readonly decision:
    | 'apply'
    | 'noop_unchanged'
    | 'noop_authority'
    | 'held'
    | 'skipped_inactive';
  readonly reason: string;
  readonly prorationMode: MarketplaceQuantityProrationMode;
  readonly periodStartDate: string;
  readonly periodEndDate: string;
  readonly canonicalBoundary: string;
  readonly baselineQuantity: number;
  readonly standingQuantity: number | null;
  readonly preservedPricePolicy: 'override' | 'catalog';
  readonly preservedUnitRateCents: number | null;
  readonly segments: readonly MarketplaceDatedSegmentCalculation[];
  readonly nonZeroAdjustments: readonly MarketplaceDatedSegmentCalculation[];
  readonly totalAdjustmentCents: number;
  readonly holdReasons: readonly MarketplaceBillingHoldReason[];
  readonly applicationFingerprint: string | null;
  readonly multiSegmentCalculation: unknown;
}

export function assertQuantityAppNonEmptyString(
  _value: unknown,
  _fieldName: string,
): string {
  return editionUnavailable();
}

export function normalizeQuantityPeriodBounds(
  _periodStart: Date | string,
  _periodEnd: Date | string,
): NormalizedQuantityPeriodBounds {
  return editionUnavailable();
}

export function parseWholeSeatQuantity(
  _value: string | number | null | undefined,
  _fieldName?: string,
): number {
  return editionUnavailable();
}

export function projectTimestampSegmentsToCalendarDates(_params: {
  periodStartDate: string;
  periodEndDate: string;
  baselineQuantity: number;
  expectedUnit: string;
  timestampSegments: readonly TimestampedQuantitySegmentInput[];
}): MarketplaceQuantitySegmentSpec[] {
  return editionUnavailable();
}

export function computeQuantityApplicationFingerprint(_params: Record<string, unknown>): string {
  return editionUnavailable();
}

export function planMarketplaceQuantityApplicationPure(
  _input: PlanMarketplaceQuantityApplicationInput,
): MarketplaceQuantityApplicationPlan {
  return editionUnavailable();
}
