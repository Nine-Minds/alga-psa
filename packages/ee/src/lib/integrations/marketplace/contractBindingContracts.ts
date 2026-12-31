/**
 * Community Edition inert stub for marketplace contract-item binding contracts,
 * reconciliation types, and billing hold evaluators.
 *
 * Imports nothing from `ee/`.
 */
import type {
  MarketplaceEffectiveDateBasis,
  MarketplaceValueStatus,
} from './contracts';
import type {
  MarketplaceCostFinality,
  MarketplaceCostSourceKind,
  MarketplaceSubjectMappingFamily,
} from './catalogMappingContracts';

export const MARKETPLACE_QUANTITY_AUTHORITIES = [
  'cost_only',
  'contracted',
  'procured',
  'assigned',
] as const;
export type MarketplaceQuantityAuthority =
  (typeof MARKETPLACE_QUANTITY_AUTHORITIES)[number];

export const MARKETPLACE_CONTRACT_BINDING_STATUSES = [
  'active',
  'inactive',
  'archived',
] as const;
export type MarketplaceContractBindingStatus =
  (typeof MARKETPLACE_CONTRACT_BINDING_STATUSES)[number];

export const MARKETPLACE_VARIANCE_CATEGORIES = [
  'in_sync',
  'expected_unused_capacity',
  'actionable_variance',
] as const;
export type MarketplaceVarianceCategory =
  (typeof MARKETPLACE_VARIANCE_CATEGORIES)[number];

export const MARKETPLACE_VARIANCE_CODES = [
  'expected_pool_residual',
  'expected_contracted_commitment',
  'expected_cost_only_attribution',
  'over_allocated',
  'billed_quantity_variance',
  'conflicting_identity_claim',
  'unallocated_pool_assignment',
  'missing_evidence',
  'stale_evidence',
  'incomplete_coverage',
  'missing_price_evidence',
  'stale_price_evidence',
  'currency_mismatch',
  'ambiguous_cost_basis',
  'unit_mismatch',
  'overlapping_authority',
] as const;
export type MarketplaceVarianceCode = (typeof MARKETPLACE_VARIANCE_CODES)[number];

export const MARKETPLACE_BILLING_HOLD_REASON_CODES = [
  'missing_evidence',
  'stale_evidence',
  'incomplete_coverage',
  'unit_mismatch',
  'overlapping_authority',
  'conflicting_identity_claim',
  'missing_price_evidence',
  'stale_price_evidence',
  'currency_mismatch',
  'ambiguous_cost_basis',
] as const;
export type MarketplaceBillingHoldReasonCode =
  (typeof MARKETPLACE_BILLING_HOLD_REASON_CODES)[number];

export const MARKETPLACE_QUANTITY_EVIDENCE_STATUSES = [
  'available',
  'explicit_zero',
  'missing',
  'stale',
  'incomplete',
  'unsupported',
  'removed',
  'unit_mismatch',
  'not_applicable',
] as const;
export type MarketplaceQuantityEvidenceStatus =
  (typeof MARKETPLACE_QUANTITY_EVIDENCE_STATUSES)[number];

export const MARKETPLACE_PRICE_EVIDENCE_STATUSES = [
  'fixed_or_agreed',
  'resolved_derived',
  'missing_price_evidence',
  'stale_price_evidence',
  'currency_mismatch',
  'ambiguous_cost_basis',
  'unit_mismatch',
  'not_applicable',
] as const;
export type MarketplacePriceEvidenceStatus =
  (typeof MARKETPLACE_PRICE_EVIDENCE_STATUSES)[number];

export type MarketplaceContractBindingErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'invalid_quantity_authority'
  | 'invalid_status'
  | 'invalid_interval'
  | 'invalid_timestamp'
  | 'invalid_stale_after'
  | 'invalid_product'
  | 'invalid_contract_item'
  | 'invalid_subject_mapping'
  | 'invalid_offer'
  | 'unit_mismatch'
  | 'overlapping_authority'
  | 'binding_not_found'
  | 'duplicate_conflict';

export class MarketplaceContractBindingError extends Error {
  public readonly code: MarketplaceContractBindingErrorCode;

  constructor(code: MarketplaceContractBindingErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceContractBindingError';
    this.code = code;
  }
}

export interface ContractItemBindingCandidate {
  readonly binding_id: string;
  readonly client_contract_id: string;
  readonly contract_line_id: string;
  readonly service_id: string;
  readonly config_id: string | null;
  readonly subject_mapping_id: string | null;
  readonly supplier_offer_id: string | null;
  readonly cost_authority_policy: MarketplaceCostSourceKind | null;
  readonly quantity_authority: MarketplaceQuantityAuthority;
  readonly measure: string;
  readonly unit_of_measure: string;
  readonly stale_after_ms: string | number | null;
  readonly effective_start: Date | string;
  readonly effective_end: Date | string | null;
  readonly status: MarketplaceContractBindingStatus;
}

export interface OverlappingBindingPair {
  readonly scopeKey: string;
  readonly bindingIdA: string;
  readonly bindingIdB: string;
}

export interface ResolvedEffectiveBindingsResult<
  T extends ContractItemBindingCandidate = ContractItemBindingCandidate,
> {
  readonly bindings: readonly T[];
  readonly overlappingPairs: readonly OverlappingBindingPair[];
  readonly overlappingBindingIdsByBindingId: ReadonlyMap<string, readonly string[]>;
  readonly hasOverlappingAuthority: boolean;
}

export interface MarketplaceLastGoodQuantityEvidence {
  readonly observationId: string;
  readonly sourceEvidenceRef: string;
  readonly quantity: string | null;
  readonly unit: string;
  readonly effectiveAt: string | null;
  readonly effectiveStart: string | null;
  readonly effectiveEnd: string | null;
  readonly observedAt: string;
  readonly effectiveDateBasis: MarketplaceEffectiveDateBasis;
  readonly valueStatus: MarketplaceValueStatus;
  readonly sourceScope?: string | null;
}

export interface MarketplaceLastGoodPriceEvidence {
  readonly decisionId: string | null;
  readonly costEntryId: string | null;
  readonly supplierOfferId: string | null;
  readonly unitCost: string | null;
  readonly computedUnitPrice: string | null;
  readonly sellUnitRateMinorUnits: number | null;
  readonly currencyCode: string | null;
  readonly unit: string | null;
  readonly effectiveStart: string | null;
  readonly observedAt: string | null;
  readonly evidenceRef: string | null;
  readonly sourceKind: MarketplaceCostSourceKind | null;
  readonly finality: MarketplaceCostFinality | null;
}

export interface MarketplaceLastGoodEvidence {
  readonly quantity: MarketplaceLastGoodQuantityEvidence | null;
  readonly price: MarketplaceLastGoodPriceEvidence | null;
}

export interface MarketplaceReconciliationVariance {
  readonly category: MarketplaceVarianceCategory;
  readonly code: MarketplaceVarianceCode;
  readonly severity: 'info' | 'warning' | 'blocking';
  readonly scope: 'contract_item' | 'pool' | 'pricing';
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface MarketplaceBillingHoldReason {
  readonly code: MarketplaceBillingHoldReasonCode;
  readonly message: string;
  readonly affectsQuantityMutation: boolean;
  readonly affectsDerivedCharge: boolean;
  readonly evidenceRefs: readonly string[];
  readonly conflictingSubjectKeys?: readonly string[];
  readonly candidateClientIds?: readonly string[];
  readonly overlappingBindingIds?: readonly string[];
}

export interface MarketplaceContractItemBillingHold {
  readonly bindingId: string;
  readonly clientId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly quantityAuthority: MarketplaceQuantityAuthority;
  readonly measure: string;
  readonly unitOfMeasure: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly isHeld: boolean;
  readonly quantityMutationHeld: boolean;
  readonly derivedChargeHeld: boolean;
  readonly eligibleForBilling: boolean;
  readonly holdReasons: readonly MarketplaceBillingHoldReason[];
  readonly lastGoodEvidence: MarketplaceLastGoodEvidence;
}

export interface ProcurementEvidenceInput {
  readonly status: MarketplaceQuantityEvidenceStatus;
  readonly quantity: string | null;
  readonly unit: string | null;
  readonly knownPartialQuantity?: string | null;
  readonly observationIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly stalenessReasons: readonly string[];
  readonly incompleteCoverageReasons: readonly string[];
  readonly lastGoodQuantity: MarketplaceLastGoodQuantityEvidence | null;
}

export interface AssignmentEvidenceInput {
  readonly status: MarketplaceQuantityEvidenceStatus;
  readonly clientAllocatedQuantity: string | null;
  readonly poolTotalAssignedQuantity: string | null;
  readonly poolResidualQuantity: string | null;
  readonly poolOverAllocatedQuantity: string | null;
  readonly poolUnallocatedQuantity: string | null;
  readonly poolConflictingQuantity: string | null;
  readonly clientHeldConflictQuantity: string | null;
  readonly clientHeldConflictSubjectKeys: readonly string[];
  readonly poolConflictingSubjectKeys: readonly string[];
  readonly conflictingCandidateClientIds: readonly string[];
  readonly isOverAllocated: boolean;
  readonly hasClientHeldConflicts: boolean;
  readonly hasPoolConflicts: boolean;
  readonly hasPoolUnallocated: boolean;
  readonly unit: string | null;
  readonly shareIds: readonly string[];
  readonly observationIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly stalenessReasons: readonly string[];
  readonly incompleteCoverageReasons: readonly string[];
  readonly lastGoodQuantity: MarketplaceLastGoodQuantityEvidence | null;
}

export interface ContractedQuantityEvidenceInput {
  readonly quantity: string | null;
  readonly source: 'revision' | 'configuration' | 'none';
  readonly revisionId: string | null;
  readonly configId: string | null;
  readonly effectivePeriodStart: string | null;
}

export interface BilledQuantityEvidenceInput {
  readonly quantity: string | null;
  readonly hasBilledRecords: boolean;
  readonly invoiceIds: readonly string[];
  readonly invoiceItemDetailIds: readonly string[];
}

export interface PricingEvidenceInput {
  readonly isDerivedPricing: boolean;
  readonly pricingMode: string | null;
  readonly precedenceSource: string | null;
  readonly assignmentId: string | null;
  readonly policyId: string | null;
  readonly policyVersionId: string | null;
  readonly decisionId: string | null;
  readonly supplierOfferId: string | null;
  readonly status: MarketplacePriceEvidenceStatus;
  readonly reasonDetail: string | null;
  readonly unitCost: string | null;
  readonly computedUnitPrice: string | null;
  readonly sellUnitRateMinorUnits: number | null;
  readonly currencyCode: string | null;
  readonly unit: string | null;
  readonly stalenessReasons: readonly string[];
  readonly lastGoodPrice: MarketplaceLastGoodPriceEvidence | null;
}

export interface MarketplaceContractItemReconciliationInput {
  readonly tenant: string;
  readonly clientId: string;
  readonly binding: {
    readonly bindingId: string;
    readonly clientContractId: string;
    readonly contractLineId: string;
    readonly serviceId: string;
    readonly configId: string | null;
    readonly subjectMappingId: string | null;
    readonly supplierOfferId: string | null;
    readonly quantityAuthority: MarketplaceQuantityAuthority;
    readonly measure: string;
    readonly unitOfMeasure: string;
  };
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly overlappingBindingIds: readonly string[];
  readonly procurement: ProcurementEvidenceInput;
  readonly assignment: AssignmentEvidenceInput;
  readonly contracted: ContractedQuantityEvidenceInput;
  readonly billed: BilledQuantityEvidenceInput;
  readonly pricing: PricingEvidenceInput;
}

export interface MarketplaceReconciliationProvenance {
  readonly bindingId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly subjectMappingId: string | null;
  readonly supplierOfferId: string | null;
  readonly observationIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly shareIds: readonly string[];
  readonly invoiceIds: readonly string[];
  readonly invoiceItemDetailIds: readonly string[];
  readonly contractedRevisionId: string | null;
  readonly pricingAssignmentId: string | null;
  readonly pricingPolicyId: string | null;
  readonly pricingPolicyVersionId: string | null;
  readonly pricingDecisionId: string | null;
}

export interface MarketplaceContractItemReconciliationResult {
  readonly tenant: string;
  readonly clientId: string;
  readonly bindingId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly quantityAuthority: MarketplaceQuantityAuthority;
  readonly measure: string;
  readonly unitOfMeasure: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly authoritativeQuantity: string | null;
  readonly authoritativeQuantityStatus: MarketplaceQuantityEvidenceStatus;
  readonly contractedQuantity: string | null;
  readonly billedQuantity: string | null;
  readonly procuredQuantity: string | null;
  readonly assignedQuantity: string | null;
  readonly poolTotalAssignedQuantity: string | null;
  readonly poolResidualQuantity: string | null;
  readonly poolOverAllocatedQuantity: string | null;
  readonly poolUnallocatedQuantity: string | null;
  readonly poolConflictingQuantity: string | null;
  readonly proposedQuantity: string | null;
  readonly quantityDeltaFromContracted: string | null;
  readonly quantityDeltaFromBilled: string | null;
  readonly outcomeCategory: MarketplaceVarianceCategory;
  readonly variances: readonly MarketplaceReconciliationVariance[];
  readonly expectedVariances: readonly MarketplaceReconciliationVariance[];
  readonly actionableVariances: readonly MarketplaceReconciliationVariance[];
  readonly provenance: MarketplaceReconciliationProvenance;
  readonly lastGoodEvidence: MarketplaceLastGoodEvidence;
  readonly holdDecision: MarketplaceContractItemBillingHold;
}

const EDITION_ERROR_MESSAGE =
  'Marketplace contract-item bindings and reconciliation are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceContractBindingError('edition_unavailable', EDITION_ERROR_MESSAGE);
}

export function assertContractBindingNonEmptyString(
  _value: unknown,
  _fieldName: string,
  _errorCode?: MarketplaceContractBindingErrorCode
): string {
  editionUnavailable();
}

export function assertQuantityAuthority(_value: unknown): MarketplaceQuantityAuthority {
  editionUnavailable();
}

export function assertContractBindingStatus(
  _value: unknown
): MarketplaceContractBindingStatus {
  editionUnavailable();
}

export function assertContractBindingCostAuthority(
  _value: unknown
): MarketplaceCostSourceKind {
  editionUnavailable();
}

export function assertStaleAfterMs(_value: number | string | null | undefined): number | null {
  editionUnavailable();
}

export function parseContractBindingTimestampMs(
  _value: Date | string,
  _fieldName: string
): { iso: string; ms: number } {
  editionUnavailable();
}

export function assertContractBindingInterval(
  _start: Date | string,
  _end: Date | string | null | undefined,
  _startField?: string,
  _endField?: string
): { startIso: string; endIso: string | null; startMs: number; endMs: number | null } {
  editionUnavailable();
}

export function assertBindingAuthoritySubjectCompatibility(
  _quantityAuthority: MarketplaceQuantityAuthority,
  _subjectFamily: MarketplaceSubjectMappingFamily | null | undefined
): void {
  editionUnavailable();
}

export function bindingIntervalsOverlap(
  _aStartMs: number,
  _aEndMs: number | null,
  _bStartMs: number,
  _bEndMs: number | null
): boolean {
  return false;
}

export function formatContractBindingItemScopeKey(_scope: {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  measure: string;
}): string {
  return '';
}

export function formatContractBindingScopeKey(_scope: {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  measure: string;
}): string {
  return '';
}

export function bindingConfigsConflict(
  _configIdA: string | null,
  _configIdB: string | null
): boolean {
  return false;
}

export function detectOverlappingActiveBindingsPure<
  T extends ContractItemBindingCandidate,
>(
  _bindings: readonly T[],
  _window?: { periodStart: Date | string; periodEnd: Date | string }
): {
  overlappingPairs: readonly OverlappingBindingPair[];
  overlappingBindingIdsByBindingId: ReadonlyMap<string, readonly string[]>;
} {
  return {
    overlappingPairs: [],
    overlappingBindingIdsByBindingId: new Map(),
  };
}

export function resolveEffectiveContractItemBindingsPure<
  T extends ContractItemBindingCandidate,
>(
  _bindings: readonly T[],
  _query:
    | { asOf: Date | string }
    | { periodStart: Date | string; periodEnd: Date | string }
): ResolvedEffectiveBindingsResult<T> {
  return {
    bindings: [],
    overlappingPairs: [],
    overlappingBindingIdsByBindingId: new Map(),
    hasOverlappingAuthority: false,
  };
}

export function pickPreferredLastGoodQuantityPure(
  _current: MarketplaceLastGoodQuantityEvidence | null,
  _candidate: MarketplaceLastGoodQuantityEvidence | null,
  _preferredObservationId?: string | null
): MarketplaceLastGoodQuantityEvidence | null {
  return null;
}

export function aggregatePoolLastGoodQuantitiesPure(
  _entries: readonly MarketplaceLastGoodQuantityEvidence[],
  _preferredUnit?: string | null
): MarketplaceLastGoodQuantityEvidence | null {
  return null;
}

export function evaluateContractItemBillingHoldPure(
  _input: MarketplaceContractItemReconciliationInput
): MarketplaceContractItemBillingHold {
  editionUnavailable();
}

export function evaluateContractItemReconciliationPure(
  _input: MarketplaceContractItemReconciliationInput
): MarketplaceContractItemReconciliationResult {
  editionUnavailable();
}
