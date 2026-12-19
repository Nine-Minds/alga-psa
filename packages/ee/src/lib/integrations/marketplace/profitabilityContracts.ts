/**
 * Community Edition inert stub for marketplace profitability dated cost &
 * allocation contracts and pure evaluators.
 *
 * Imports nothing from `ee/`.
 */
import type { MarketplaceEffectiveDateBasis } from './contracts';
import type {
  MarketplaceCostEntryKind,
  MarketplaceCostFinality,
  MarketplaceCostSourceKind,
  MarketplaceOfferCostCandidate,
} from './catalogMappingContracts';
import type { MarketplacePoolFundingAggregateStatus } from './poolAllocationContracts';
import type { MarketplaceQuantityAuthority } from './contractBindingContracts';

export const MARKETPLACE_PROFITABILITY_SCOPE_KINDS = [
  'client',
  'contract',
  'pool',
] as const;
export type MarketplaceProfitabilityScopeKind =
  (typeof MARKETPLACE_PROFITABILITY_SCOPE_KINDS)[number];

export const MARKETPLACE_PROFITABILITY_QUERY_MODES = ['as_of', 'period'] as const;
export type MarketplaceProfitabilityQueryMode =
  (typeof MARKETPLACE_PROFITABILITY_QUERY_MODES)[number];

export const MARKETPLACE_PROFITABILITY_ATTRIBUTION_KINDS = [
  'client_contract_binding',
  'pool_client_share',
  'direct_client_account',
  'unattributed_pool_unused',
  'unattributed_pool_unallocated',
  'unattributed_pool_conflicting',
  'unmatched_statement',
] as const;
export type MarketplaceProfitabilityAttributionKind =
  (typeof MARKETPLACE_PROFITABILITY_ATTRIBUTION_KINDS)[number];

export const MARKETPLACE_PROFITABILITY_COST_STATUSES = [
  'resolved',
  'explicit_zero',
  'missing_cost',
  'ambiguous_cost_basis',
  'unit_mismatch',
  'currency_mismatch',
  'missing_quantity',
] as const;
export type MarketplaceProfitabilityCostStatus =
  (typeof MARKETPLACE_PROFITABILITY_COST_STATUSES)[number];

export const MARKETPLACE_PROFITABILITY_REVIEW_FLAG_CODES = [
  'statement_amount_variance',
  'statement_quantity_variance',
  'unmatched_final_statement',
  'statement_currency_mismatch',
  'ambiguous_cost_basis',
  'missing_cost',
  'unit_mismatch',
  'missing_quantity',
  'held_allocation_conflict',
] as const;
export type MarketplaceProfitabilityReviewFlagCode =
  (typeof MARKETPLACE_PROFITABILITY_REVIEW_FLAG_CODES)[number];

export type MarketplaceProfitabilityErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'invalid_scope'
  | 'invalid_timestamp'
  | 'invalid_interval'
  | 'invalid_currency'
  | 'invalid_decimal'
  | 'client_not_found'
  | 'contract_not_found'
  | 'pool_not_found';

export class MarketplaceProfitabilityError extends Error {
  public readonly code: MarketplaceProfitabilityErrorCode;

  constructor(code: MarketplaceProfitabilityErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceProfitabilityError';
    this.code = code;
  }
}

export type MarketplaceProfitabilityScope =
  | {
      readonly kind: 'client';
      readonly clientId: string;
    }
  | {
      readonly kind: 'contract';
      readonly clientContractId: string;
      readonly contractLineId?: string;
      readonly serviceId?: string;
      readonly configId?: string | null;
    }
  | {
      readonly kind: 'pool';
      readonly poolSubjectMappingId: string;
    };

export interface ReadMarketplaceProfitabilityOptions {
  readonly asOf?: Date | string;
  readonly periodStart?: Date | string;
  readonly periodEnd?: Date | string;
  readonly observedAsOf?: Date | string;
  readonly currencyCode?: string;
  readonly supplierOfferId?: string;
  readonly fundingMeasures?: readonly string[];
}

export type ReadMarketplaceProfitabilityCostsInput = ReadMarketplaceProfitabilityOptions & {
  readonly scope: MarketplaceProfitabilityScope;
};

export interface NormalizedProfitabilityTimeWindow {
  readonly queryMode: MarketplaceProfitabilityQueryMode;
  readonly asOf: string | null;
  readonly asOfMs: number | null;
  readonly periodStart: string | null;
  readonly periodStartMs: number | null;
  readonly periodEnd: string | null;
  readonly periodEndMs: number | null;
  readonly observedAsOf: string | null;
  readonly observedAsOfMs: number | null;
}

export interface MarketplaceProfitabilityCostLine {
  readonly lineKey: string;
  readonly attributionKind: MarketplaceProfitabilityAttributionKind;
  readonly isAttributed: boolean;
  readonly costStatus: MarketplaceProfitabilityCostStatus;
  readonly clientId: string | null;
  readonly clientContractId: string | null;
  readonly contractLineId: string | null;
  readonly serviceId: string | null;
  readonly configId: string | null;
  readonly bindingId: string | null;
  readonly quantityAuthority: MarketplaceQuantityAuthority | null;
  readonly poolSubjectMappingId: string | null;
  readonly subscriptionSubjectMappingId: string | null;
  readonly supplierOfferId: string | null;
  readonly obligationKey: string | null;
  readonly costEntryId: string | null;
  readonly sourceKind: MarketplaceCostSourceKind | null;
  readonly finality: MarketplaceCostFinality | null;
  readonly entryKind: MarketplaceCostEntryKind | null;
  readonly currencyCode: string | null;
  readonly unit: string | null;
  readonly quantity: string | null;
  readonly unitCost: string | null;
  readonly totalCost: string | null;
  readonly allocationShareNumerator: string | null;
  readonly allocationShareDenominator: string | null;
  readonly windowStart: string;
  readonly windowEnd: string | null;
  readonly effectiveStart: string | null;
  readonly effectiveEnd: string | null;
  readonly effectiveDateBasis: MarketplaceEffectiveDateBasis | null;
  readonly observedAt: string | null;
  readonly statementPeriodStart: string | null;
  readonly statementPeriodEnd: string | null;
  readonly sourceEvidenceRef: string | null;
  readonly replacedEstimatedCostEntryIds: readonly string[];
  readonly coveredEstimatedAmount: string | null;
  readonly shareIds: readonly string[];
  readonly subjectCount: number | null;
}

export interface MarketplaceReplacedEstimateRecord {
  readonly estimatedCostEntryId: string;
  readonly replacedByFinalCostEntryId: string;
  readonly supplierOfferId: string;
  readonly obligationKey: string | null;
  readonly currencyCode: string;
  readonly unit: string;
  readonly estimatedUnitCost: string | null;
  readonly estimatedQuantity: string | null;
  readonly estimatedTotalAmount: string | null;
  readonly effectiveStart: string;
  readonly effectiveEnd: string | null;
  readonly effectiveDateBasis: MarketplaceEffectiveDateBasis;
  readonly observedAt: string;
  readonly sourceEvidenceRef: string;
}

export interface MarketplacePoolResidualSummary {
  readonly poolSubjectMappingId: string;
  readonly serviceId: string;
  readonly unit: string | null;
  readonly windowStart: string;
  readonly windowEnd: string | null;
  readonly totalFundedQuantity: string | null;
  readonly totalAssignedQuantity: string;
  readonly unusedCapacityQuantity: string | null;
  readonly unallocatedQuantity: string;
  readonly conflictingQuantity: string;
  readonly overAllocatedQuantity: string | null;
  readonly totalResidualQuantity: string | null;
  readonly hasUnattributedResidual: boolean;
  readonly hasHeldConflicts: boolean;
  readonly fundingStatus: MarketplacePoolFundingAggregateStatus;
}

export interface MarketplaceProfitabilityCurrencyTotals {
  readonly currencyCode: string;
  readonly attributedTotal: string;
  readonly unattributedResidualTotal: string;
  readonly unmatchedStatementTotal: string;
  readonly effectiveTotal: string;
  readonly finalTotal: string;
  readonly estimatedTotal: string;
  readonly replacedEstimatedTotal: string;
}

export interface MarketplaceProfitabilityReviewFlag {
  readonly code: MarketplaceProfitabilityReviewFlagCode;
  readonly severity: 'info' | 'warning' | 'action_required';
  readonly message: string;
  readonly supplierOfferId: string | null;
  readonly obligationKey: string | null;
  readonly clientId: string | null;
  readonly clientContractId: string | null;
  readonly bindingId: string | null;
  readonly poolSubjectMappingId: string | null;
  readonly currencyCode: string | null;
  readonly unit: string | null;
  readonly estimatedAmount: string | null;
  readonly finalAmount: string | null;
  readonly deltaAmount: string | null;
  readonly expectedQuantity: string | null;
  readonly statementQuantity: string | null;
  readonly deltaQuantity: string | null;
  readonly costEntryIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly details: Readonly<Record<string, unknown>>;
}

export interface MarketplaceProfitabilityReadResult {
  readonly tenant: string;
  readonly scope: MarketplaceProfitabilityScope;
  readonly queryMode: MarketplaceProfitabilityQueryMode;
  readonly asOf: string | null;
  readonly periodStart: string | null;
  readonly periodEnd: string | null;
  readonly observedAsOf: string | null;
  readonly lines: readonly MarketplaceProfitabilityCostLine[];
  readonly attributedLines: readonly MarketplaceProfitabilityCostLine[];
  readonly unattributedResidualLines: readonly MarketplaceProfitabilityCostLine[];
  readonly unmatchedStatementLines: readonly MarketplaceProfitabilityCostLine[];
  readonly replacedEstimates: readonly MarketplaceReplacedEstimateRecord[];
  readonly poolResiduals: readonly MarketplacePoolResidualSummary[];
  readonly currencies: readonly string[];
  readonly totalsByCurrency: Readonly<
    Record<string, MarketplaceProfitabilityCurrencyTotals>
  >;
  readonly reviewFlags: readonly MarketplaceProfitabilityReviewFlag[];
  readonly hasFinalStatements: boolean;
  readonly hasEstimatedCosts: boolean;
  readonly hasUnattributedResidual: boolean;
  readonly hasReviewFlags: boolean;
}

export interface ProportionalAllocationBucketInput {
  readonly key: string;
  readonly weight: bigint;
  readonly isResidualBucket?: boolean;
}

export interface ProportionalAllocationBucketOutput {
  readonly key: string;
  readonly weight: bigint;
  readonly allocatedMicro: bigint;
  readonly allocatedDecimal6: string;
}

export interface ReconciledFinalStatementGroup<
  TEntry extends MarketplaceOfferCostCandidate = MarketplaceOfferCostCandidate,
> {
  readonly finalEntry: TEntry;
  readonly coveredEstimates: readonly TEntry[];
  readonly hasCurrencyMismatchWithEstimates: boolean;
  readonly mismatchedEstimateCurrencies: readonly string[];
}

export interface OfferCostReconciliationPureResult<
  TEntry extends MarketplaceOfferCostCandidate = MarketplaceOfferCostCandidate,
> {
  readonly supplierOfferId: string;
  readonly matchingEntries: readonly TEntry[];
  readonly finalGroups: readonly ReconciledFinalStatementGroup<TEntry>[];
  readonly uncoveredEstimates: readonly TEntry[];
  readonly coveredEstimates: readonly MarketplaceReplacedEstimateRecord[];
  readonly currencyMismatchFlags: readonly MarketplaceProfitabilityReviewFlag[];
}

export const MICRO_SCALE = 1_000_000n;

const EDITION_ERROR_MESSAGE =
  'Marketplace profitability cost queries are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceProfitabilityError('edition_unavailable', EDITION_ERROR_MESSAGE);
}

export function assertProfitabilityNonEmptyString(): never {
  editionUnavailable();
}

export function assertProfitabilityCurrencyCode(): never {
  editionUnavailable();
}

export function parseProfitabilityTimestampMs(): never {
  editionUnavailable();
}

export function normalizeProfitabilityTimeWindow(): never {
  editionUnavailable();
}

export function normalizeProfitabilityScope(): never {
  editionUnavailable();
}

export function divRoundHalfAwayFromZeroBigInt(): never {
  editionUnavailable();
}

export function multiplyMicroUnits(): never {
  editionUnavailable();
}

export function scaleMicroUnitsByRatio(): never {
  editionUnavailable();
}

export function allocateAmountProportionallyPure(): never {
  editionUnavailable();
}

export function getCostEntryWindowMs(): never {
  editionUnavailable();
}

export function doesCostEntryMatchWindow(): never {
  editionUnavailable();
}

export function doesFinalCoverEstimatePure(): never {
  editionUnavailable();
}

export function isIntervalFullyCoveredByIntervalsPure(): never {
  editionUnavailable();
}

export function reconcileOfferCostEntriesPure(): never {
  editionUnavailable();
}

export function computeCoveredEstimatedTotalMicro(): never {
  editionUnavailable();
}

export function resolveStatementTotalMicro(): never {
  editionUnavailable();
}

export function evaluateStatementVarianceFlagsPure(): never {
  editionUnavailable();
}

export function aggregateProfitabilityTotalsByCurrencyPure(): never {
  editionUnavailable();
}

export function buildProfitabilityReadResultPure(): never {
  editionUnavailable();
}

export function assertProfitabilityCostSourceKind(): never {
  editionUnavailable();
}
