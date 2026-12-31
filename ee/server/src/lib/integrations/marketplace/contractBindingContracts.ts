/**
 * Contracts, strict validation primitives, overlap detection, lossless BigInt
 * period reconciliation evaluators, and dependent-only billing hold rules for
 * marketplace contract-item quantity-authority bindings
 * (plan pl-1c2265e9, slice S8, features F020, F021, F024).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 * Dark slice: pure types, validators, and read-only evaluators; zero UI,
 * routes, or writes to catalogue, contract, or billing tables.
 */
import type {
  MarketplaceEffectiveDateBasis,
  MarketplaceValueStatus,
} from './contracts';
import {
  MarketplaceMappingError,
  assertCostSourceKind,
  assertHalfOpenInterval,
  decimal6ToScaledBigInt,
  normalizeNumeric20_6,
  parseIsoTimestampMs,
  scaledBigIntToDecimal6,
  type MarketplaceCostFinality,
  type MarketplaceCostSourceKind,
  type MarketplaceSubjectMappingFamily,
} from './catalogMappingContracts';

// ── Constants & Enumerations ─────────────────────────────────────────────────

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

const VALID_QUANTITY_AUTHORITIES = new Set<string>(MARKETPLACE_QUANTITY_AUTHORITIES);
const VALID_BINDING_STATUSES = new Set<string>(MARKETPLACE_CONTRACT_BINDING_STATUSES);

// ── Strict Validators ────────────────────────────────────────────────────────

export function assertContractBindingNonEmptyString(
  value: unknown,
  fieldName: string,
  errorCode: MarketplaceContractBindingErrorCode = 'invalid_input'
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MarketplaceContractBindingError(
      errorCode,
      `${fieldName} must be a non-empty string.`
    );
  }
  return value.trim();
}

export function assertQuantityAuthority(value: unknown): MarketplaceQuantityAuthority {
  if (typeof value !== 'string' || !VALID_QUANTITY_AUTHORITIES.has(value)) {
    throw new MarketplaceContractBindingError(
      'invalid_quantity_authority',
      `Invalid quantityAuthority "${String(value)}". Expected one of: ${MARKETPLACE_QUANTITY_AUTHORITIES.join(', ')}.`
    );
  }
  return value as MarketplaceQuantityAuthority;
}

export function assertContractBindingStatus(
  value: unknown
): MarketplaceContractBindingStatus {
  if (typeof value !== 'string' || !VALID_BINDING_STATUSES.has(value)) {
    throw new MarketplaceContractBindingError(
      'invalid_status',
      `Invalid binding status "${String(value)}". Expected one of: ${MARKETPLACE_CONTRACT_BINDING_STATUSES.join(', ')}.`
    );
  }
  return value as MarketplaceContractBindingStatus;
}

export function assertContractBindingCostAuthority(
  value: unknown
): MarketplaceCostSourceKind {
  try {
    return assertCostSourceKind(value);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceContractBindingError('invalid_input', error.message);
    }
    throw error;
  }
}

export function assertStaleAfterMs(
  value: number | string | null | undefined
): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'string' ? Number(value) : value;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new MarketplaceContractBindingError(
      'invalid_stale_after',
      `staleAfterMs must be a positive safe integer (got ${JSON.stringify(value)}).`
    );
  }
  return parsed;
}

export function parseContractBindingTimestampMs(
  value: Date | string,
  fieldName: string
): { iso: string; ms: number } {
  try {
    return parseIsoTimestampMs(value, fieldName);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceContractBindingError('invalid_timestamp', error.message);
    }
    throw error;
  }
}

export function assertContractBindingInterval(
  start: Date | string,
  end: Date | string | null | undefined,
  startField = 'effectiveStart',
  endField = 'effectiveEnd'
): { startIso: string; endIso: string | null; startMs: number; endMs: number | null } {
  try {
    return assertHalfOpenInterval(start, end, startField, endField);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceContractBindingError(
        error.code === 'invalid_timestamp' ? 'invalid_timestamp' : 'invalid_interval',
        error.message
      );
    }
    throw error;
  }
}

export function assertBindingAuthoritySubjectCompatibility(
  quantityAuthority: MarketplaceQuantityAuthority,
  subjectFamily: MarketplaceSubjectMappingFamily | null | undefined
): void {
  if (quantityAuthority === 'assigned') {
    if (subjectFamily !== 'pool') {
      throw new MarketplaceContractBindingError(
        'invalid_subject_mapping',
        `quantityAuthority "assigned" requires a mapped "pool" subjectMappingId (got ${JSON.stringify(subjectFamily ?? null)}).`
      );
    }
    return;
  }
  if (quantityAuthority === 'procured') {
    if (subjectFamily !== 'pool' && subjectFamily !== 'subscription_term') {
      throw new MarketplaceContractBindingError(
        'invalid_subject_mapping',
        `quantityAuthority "procured" requires a mapped "pool" or "subscription_term" subjectMappingId (got ${JSON.stringify(subjectFamily ?? null)}).`
      );
    }
    return;
  }
  if (
    subjectFamily != null &&
    subjectFamily !== 'pool' &&
    subjectFamily !== 'subscription_term'
  ) {
    throw new MarketplaceContractBindingError(
      'invalid_subject_mapping',
      `Unsupported subject mapping family "${String(subjectFamily)}" for quantityAuthority "${quantityAuthority}".`
    );
  }
}

export function bindingIntervalsOverlap(
  aStartMs: number,
  aEndMs: number | null,
  bStartMs: number,
  bEndMs: number | null
): boolean {
  const aEnd = aEndMs ?? Number.POSITIVE_INFINITY;
  const bEnd = bEndMs ?? Number.POSITIVE_INFINITY;
  return aStartMs < bEnd && bStartMs < aEnd;
}

export function formatContractBindingItemScopeKey(scope: {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  measure: string;
}): string {
  return [
    scope.clientContractId,
    scope.contractLineId,
    scope.serviceId,
    scope.measure,
  ].join('::');
}

export function formatContractBindingScopeKey(scope: {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  measure: string;
}): string {
  return [
    scope.clientContractId,
    scope.contractLineId,
    scope.serviceId,
    scope.configId ?? '__no_config__',
    scope.measure,
  ].join('::');
}

/**
 * Two bindings on the same `(client_contract_id, contract_line_id, service_id, measure)`
 * conflict on configuration scope whenever either is line+service-wide (`config_id IS NULL`)
 * or both target the same `config_id`. Distinct non-null `config_id`s remain independent.
 */
export function bindingConfigsConflict(
  configIdA: string | null,
  configIdB: string | null
): boolean {
  return configIdA === null || configIdB === null || configIdA === configIdB;
}

// ── Binding Candidate & Pure Overlap / Effective Resolution ──────────────────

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

/**
 * Detect overlapping active bindings that share the same contract item and measure
 * `(client_contract_id, contract_line_id, service_id, measure)` and have conflicting
 * configuration scopes (`config_id IS NULL` conflicts with any `config_id`; distinct
 * non-null `config_id`s remain independent).
 * When `[periodStart, periodEnd)` is provided, only overlaps intersecting that period
 * are reported.
 */
export function detectOverlappingActiveBindingsPure<
  T extends ContractItemBindingCandidate,
>(
  bindings: readonly T[],
  window?: { periodStart: Date | string; periodEnd: Date | string }
): {
  overlappingPairs: readonly OverlappingBindingPair[];
  overlappingBindingIdsByBindingId: ReadonlyMap<string, readonly string[]>;
} {
  const windowBounds = window
    ? assertContractBindingInterval(
        window.periodStart,
        window.periodEnd,
        'periodStart',
        'periodEnd'
      )
    : null;

  const activeByScope = new Map<
    string,
    Array<{ binding: T; startMs: number; endMs: number | null }>
  >();

  for (const binding of bindings) {
    if (binding.status !== 'active') continue;
    const interval = assertContractBindingInterval(
      binding.effective_start,
      binding.effective_end,
      'binding.effective_start',
      'binding.effective_end'
    );
    if (
      windowBounds &&
      !bindingIntervalsOverlap(
        interval.startMs,
        interval.endMs,
        windowBounds.startMs,
        windowBounds.endMs
      )
    ) {
      continue;
    }
    const scopeKey = formatContractBindingItemScopeKey({
      clientContractId: binding.client_contract_id,
      contractLineId: binding.contract_line_id,
      serviceId: binding.service_id,
      measure: binding.measure,
    });
    const list = activeByScope.get(scopeKey) ?? [];
    list.push({ binding, startMs: interval.startMs, endMs: interval.endMs });
    activeByScope.set(scopeKey, list);
  }

  const pairs: OverlappingBindingPair[] = [];
  const overlapMap = new Map<string, Set<string>>();

  for (const [scopeKey, entries] of activeByScope.entries()) {
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i];
        const b = entries[j];
        if (!bindingConfigsConflict(a.binding.config_id, b.binding.config_id)) {
          continue;
        }
        const overlapStart = Math.max(
          a.startMs,
          b.startMs,
          windowBounds ? windowBounds.startMs : Number.NEGATIVE_INFINITY
        );
        const overlapEnd = Math.min(
          a.endMs ?? Number.POSITIVE_INFINITY,
          b.endMs ?? Number.POSITIVE_INFINITY,
          windowBounds?.endMs ?? Number.POSITIVE_INFINITY
        );
        if (overlapStart < overlapEnd) {
          pairs.push({
            scopeKey,
            bindingIdA: a.binding.binding_id,
            bindingIdB: b.binding.binding_id,
          });
          const setA = overlapMap.get(a.binding.binding_id) ?? new Set<string>();
          setA.add(b.binding.binding_id);
          overlapMap.set(a.binding.binding_id, setA);
          const setB = overlapMap.get(b.binding.binding_id) ?? new Set<string>();
          setB.add(a.binding.binding_id);
          overlapMap.set(b.binding.binding_id, setB);
        }
      }
    }
  }

  const readonlyMap = new Map<string, readonly string[]>();
  for (const [id, others] of overlapMap.entries()) {
    readonlyMap.set(id, Array.from(others).sort());
  }
  return {
    overlappingPairs: pairs,
    overlappingBindingIdsByBindingId: readonlyMap,
  };
}

/**
 * Resolve active bindings covering a point-in-time `asOf` or intersecting a
 * half-open `[periodStart, periodEnd)` interval, including defensive detection
 * of overlapping active authorities.
 */
export function resolveEffectiveContractItemBindingsPure<
  T extends ContractItemBindingCandidate,
>(
  bindings: readonly T[],
  query:
    | { asOf: Date | string }
    | { periodStart: Date | string; periodEnd: Date | string }
): ResolvedEffectiveBindingsResult<T> {
  const matching: T[] = [];
  let overlapWindow: { periodStart: Date | string; periodEnd: Date | string } | undefined;

  if ('asOf' in query) {
    const asOf = parseContractBindingTimestampMs(query.asOf, 'asOf');
    for (const binding of bindings) {
      if (binding.status !== 'active') continue;
      const interval = assertContractBindingInterval(
        binding.effective_start,
        binding.effective_end,
        'binding.effective_start',
        'binding.effective_end'
      );
      if (
        asOf.ms >= interval.startMs &&
        (interval.endMs === null || asOf.ms < interval.endMs)
      ) {
        matching.push(binding);
      }
    }
    overlapWindow = {
      periodStart: asOf.iso,
      periodEnd: new Date(asOf.ms + 1).toISOString(),
    };
  } else {
    const period = assertContractBindingInterval(
      query.periodStart,
      query.periodEnd,
      'periodStart',
      'periodEnd'
    );
    for (const binding of bindings) {
      if (binding.status !== 'active') continue;
      const interval = assertContractBindingInterval(
        binding.effective_start,
        binding.effective_end,
        'binding.effective_start',
        'binding.effective_end'
      );
      if (
        bindingIntervalsOverlap(
          interval.startMs,
          interval.endMs,
          period.startMs,
          period.endMs
        )
      ) {
        matching.push(binding);
      }
    }
    overlapWindow = {
      periodStart: period.startIso,
      periodEnd: period.endIso!,
    };
  }

  matching.sort((a, b) => {
    const aStart = parseContractBindingTimestampMs(a.effective_start, 'effective_start').ms;
    const bStart = parseContractBindingTimestampMs(b.effective_start, 'effective_start').ms;
    if (aStart !== bStart) return aStart - bStart;
    return a.binding_id.localeCompare(b.binding_id);
  });

  const { overlappingPairs, overlappingBindingIdsByBindingId } =
    detectOverlappingActiveBindingsPure(matching, overlapWindow);

  return {
    bindings: matching,
    overlappingPairs,
    overlappingBindingIdsByBindingId,
    hasOverlappingAuthority: overlappingPairs.length > 0,
  };
}

// ── Evidence, Reconciliation & Billing Hold Data Contracts (F021, F024) ──────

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

// ── Pure Lossless Math & Evaluator Helpers ───────────────────────────────────

function normalizeOptionalDecimal6(
  value: string | null | undefined,
  fieldName: string
): string | null {
  if (value === null || value === undefined) return null;
  return normalizeNumeric20_6(value, fieldName, { allowNegative: false });
}

function subtractDecimal6(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return null;
  const diff = decimal6ToScaledBigInt(a) - decimal6ToScaledBigInt(b);
  return scaledBigIntToDecimal6(diff);
}

function isNonZeroDecimal6(value: string | null): boolean {
  if (value === null) return false;
  return decimal6ToScaledBigInt(value) !== 0n;
}

function isPositiveDecimal6(value: string | null): boolean {
  if (value === null) return false;
  return decimal6ToScaledBigInt(value) > 0n;
}

function uniqueSorted(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter((v) => v.length > 0))).sort();
}

function selectLastGoodQuantity(
  authority: MarketplaceQuantityAuthority,
  procurement: ProcurementEvidenceInput,
  assignment: AssignmentEvidenceInput
): MarketplaceLastGoodQuantityEvidence | null {
  if (authority === 'assigned') {
    return assignment.lastGoodQuantity ?? procurement.lastGoodQuantity ?? null;
  }
  return procurement.lastGoodQuantity ?? assignment.lastGoodQuantity ?? null;
}

function parseOptionalEpochMs(iso: string | null | undefined): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

function compareLastGoodRecencyDesc(
  a: MarketplaceLastGoodQuantityEvidence,
  b: MarketplaceLastGoodQuantityEvidence
): number {
  const obsDiff = parseOptionalEpochMs(b.observedAt) - parseOptionalEpochMs(a.observedAt);
  if (obsDiff !== 0) return obsDiff;
  const effA = Math.max(
    parseOptionalEpochMs(a.effectiveAt),
    parseOptionalEpochMs(a.effectiveStart)
  );
  const effB = Math.max(
    parseOptionalEpochMs(b.effectiveAt),
    parseOptionalEpochMs(b.effectiveStart)
  );
  if (effB !== effA) return effB - effA;
  const idDiff = a.observationId.localeCompare(b.observationId);
  if (idDiff !== 0) return idDiff;
  return a.sourceEvidenceRef.localeCompare(b.sourceEvidenceRef);
}

/**
 * Deterministically select the better `lastGoodQuantity` candidate for a single
 * funding subscription across candidate measures: prefers the exact observation
 * matched by S5 (`preferredObservationId`), otherwise prefers the newest
 * `observedAt` (tie-broken by effective timestamp and `observationId ASC`).
 */
export function pickPreferredLastGoodQuantityPure(
  current: MarketplaceLastGoodQuantityEvidence | null,
  candidate: MarketplaceLastGoodQuantityEvidence | null,
  preferredObservationId?: string | null
): MarketplaceLastGoodQuantityEvidence | null {
  if (!candidate) return current;
  if (!current) return candidate;
  if (preferredObservationId) {
    const curMatches = current.observationId === preferredObservationId;
    const candMatches = candidate.observationId === preferredObservationId;
    if (candMatches && !curMatches) return candidate;
    if (curMatches && !candMatches) return current;
  }
  return compareLastGoodRecencyDesc(candidate, current) < 0 ? candidate : current;
}

/**
 * Deterministically aggregate per-subscription `lastGoodQuantity` records across
 * a multi-subscription pool using exact BigInt micro-unit addition.
 *
 * - Order-independent across arbitrary subscription orderings.
 * - Never blends incompatible units: if units differ across funding subscriptions,
 *   deterministically selects the `preferredUnit` group (or the lexicographically
 *   first unit group) rather than summing across units.
 */
export function aggregatePoolLastGoodQuantitiesPure(
  entries: readonly MarketplaceLastGoodQuantityEvidence[],
  preferredUnit?: string | null
): MarketplaceLastGoodQuantityEvidence | null {
  if (entries.length === 0) return null;

  // Deduplicate by observationId while keeping a deterministic order
  const sortedAll = [...entries].sort(compareLastGoodRecencyDesc);
  const deduped: MarketplaceLastGoodQuantityEvidence[] = [];
  const seenObsIds = new Set<string>();
  for (const entry of sortedAll) {
    if (seenObsIds.has(entry.observationId)) continue;
    seenObsIds.add(entry.observationId);
    deduped.push(entry);
  }

  if (deduped.length === 1) {
    return deduped[0];
  }

  // Group by unit so incompatible units are never summed together
  const units = uniqueSorted(deduped.map((e) => e.unit));
  let selectedEntries = deduped;
  if (units.length > 1) {
    const targetUnit =
      preferredUnit && units.includes(preferredUnit) ? preferredUnit : units[0];
    selectedEntries = deduped.filter((e) => e.unit === targetUnit);
  }

  if (selectedEntries.length === 1) {
    return selectedEntries[0];
  }

  let totalScaled = 0n;
  let hasAnyQuantity = false;
  let anyPresent = false;
  let allExplicitZero = true;
  let allSourceEffective = true;

  let latestObservedEntry = selectedEntries[0];
  let latestEffectiveAt: string | null = null;
  let latestEffectiveAtMs = Number.NEGATIVE_INFINITY;
  let latestEffectiveStart: string | null = null;
  let latestEffectiveStartMs = Number.NEGATIVE_INFINITY;
  let earliestEffectiveEnd: string | null = null;
  let earliestEffectiveEndMs = Number.POSITIVE_INFINITY;
  let allHaveEffectiveEnd = true;

  for (const entry of selectedEntries) {
    if (entry.quantity !== null) {
      hasAnyQuantity = true;
      totalScaled += decimal6ToScaledBigInt(entry.quantity);
    } else if (entry.valueStatus === 'explicit_zero') {
      hasAnyQuantity = true;
    }

    if (entry.valueStatus === 'present') {
      anyPresent = true;
      allExplicitZero = false;
    } else if (entry.valueStatus !== 'explicit_zero') {
      allExplicitZero = false;
    }

    if (entry.effectiveDateBasis !== 'source_effective') {
      allSourceEffective = false;
    }

    if (compareLastGoodRecencyDesc(entry, latestObservedEntry) < 0) {
      latestObservedEntry = entry;
    }

    const effAtMs = parseOptionalEpochMs(entry.effectiveAt);
    if (entry.effectiveAt !== null && effAtMs > latestEffectiveAtMs) {
      latestEffectiveAtMs = effAtMs;
      latestEffectiveAt = entry.effectiveAt;
    }
    const effStartMs = parseOptionalEpochMs(entry.effectiveStart);
    if (entry.effectiveStart !== null && effStartMs > latestEffectiveStartMs) {
      latestEffectiveStartMs = effStartMs;
      latestEffectiveStart = entry.effectiveStart;
    }
    if (entry.effectiveEnd !== null) {
      const effEndMs = parseOptionalEpochMs(entry.effectiveEnd);
      if (effEndMs < earliestEffectiveEndMs) {
        earliestEffectiveEndMs = effEndMs;
        earliestEffectiveEnd = entry.effectiveEnd;
      }
    } else {
      allHaveEffectiveEnd = false;
    }
  }

  const sortedEvidenceRefs = uniqueSorted(
    selectedEntries.map((e) => e.sourceEvidenceRef)
  );
  const sortedScopes = uniqueSorted(
    selectedEntries
      .map((e) => e.sourceScope ?? '')
      .filter((s) => s.length > 0)
  );

  return {
    observationId: latestObservedEntry.observationId,
    sourceEvidenceRef: sortedEvidenceRefs.join(', '),
    quantity: hasAnyQuantity ? scaledBigIntToDecimal6(totalScaled) : null,
    unit: selectedEntries[0].unit,
    effectiveAt: latestEffectiveAt,
    effectiveStart: latestEffectiveStart,
    effectiveEnd: allHaveEffectiveEnd ? earliestEffectiveEnd : null,
    observedAt: latestObservedEntry.observedAt,
    effectiveDateBasis: allSourceEffective ? 'source_effective' : 'first_observed',
    valueStatus: allExplicitZero
      ? 'explicit_zero'
      : anyPresent
        ? 'present'
        : latestObservedEntry.valueStatus,
    sourceScope: sortedScopes.length > 0 ? sortedScopes.join(', ') : null,
  };
}

function isQuantityEvidenceHealthy(status: MarketplaceQuantityEvidenceStatus): boolean {
  return status === 'available' || status === 'explicit_zero';
}

function mapPriceFailureStatusToHoldCode(
  status: MarketplacePriceEvidenceStatus
): MarketplaceBillingHoldReasonCode | null {
  switch (status) {
    case 'missing_price_evidence':
      return 'missing_price_evidence';
    case 'stale_price_evidence':
      return 'stale_price_evidence';
    case 'currency_mismatch':
      return 'currency_mismatch';
    case 'ambiguous_cost_basis':
      return 'ambiguous_cost_basis';
    case 'unit_mismatch':
      return 'unit_mismatch';
    default:
      return null;
  }
}

/**
 * Pure deterministic dependent-only billing hold gate (F024).
 *
 * Isolation guarantees:
 * - `cost_only` bindings NEVER hold billing charges (`derivedChargeHeld = false`,
 *   `eligibleForBilling = true`, `quantityMutationHeld = false`), even if wholesale
 *   cost evidence is missing or pool claims conflict.
 * - `contracted` bindings with fixed/catalog pricing NEVER hold billing on missing
 *   procurement/assignment evidence; they only hold derived charges if a derived
 *   pricing policy (`markup`/`target_margin`) lacks valid price/cost evidence or
 *   if overlapping active authorities conflict.
 * - `procured` and `assigned` bindings hold dependent quantity mutations and
 *   derived charges when required authoritative quantity evidence is missing, stale,
 *   incomplete, unit-mismatched, has overlapping active bindings, or (for `assigned`)
 *   has duplicate/conflicting identity claims affecting this client.
 * - Derived-priced items (`markup`/`target_margin`) hold dependent derived charges
 *   when required wholesale cost/price evidence is missing, stale, ambiguous,
 *   unit-mismatched, or currency-mismatched (except `cost_only`, which is non-blocking).
 */
export function evaluateContractItemBillingHoldPure(
  input: MarketplaceContractItemReconciliationInput
): MarketplaceContractItemBillingHold {
  const { binding, procurement, assignment, pricing, overlappingBindingIds } = input;
  const authority = binding.quantityAuthority;
  const lastGoodEvidence: MarketplaceLastGoodEvidence = {
    quantity: selectLastGoodQuantity(authority, procurement, assignment),
    price: pricing.lastGoodPrice ?? null,
  };

  // Strict dependency isolation: `cost_only` bindings are strictly non-blocking
  // for both quantity mutations and billing charge emission.
  if (authority === 'cost_only') {
    return {
      bindingId: binding.bindingId,
      clientId: input.clientId,
      clientContractId: binding.clientContractId,
      contractLineId: binding.contractLineId,
      serviceId: binding.serviceId,
      configId: binding.configId,
      quantityAuthority: authority,
      measure: binding.measure,
      unitOfMeasure: binding.unitOfMeasure,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      isHeld: false,
      quantityMutationHeld: false,
      derivedChargeHeld: false,
      eligibleForBilling: true,
      holdReasons: [],
      lastGoodEvidence,
    };
  }

  const holdReasons: MarketplaceBillingHoldReason[] = [];
  let quantityMutationHeld = false;
  let derivedChargeHeld = false;

  const pushHoldReason = (reason: MarketplaceBillingHoldReason) => {
    holdReasons.push(reason);
    if (reason.affectsQuantityMutation) quantityMutationHeld = true;
    if (reason.affectsDerivedCharge) derivedChargeHeld = true;
  };

  const allEvidenceRefs = uniqueSorted([
    ...procurement.evidenceRefs,
    ...assignment.evidenceRefs,
    ...(pricing.lastGoodPrice?.evidenceRef ? [pricing.lastGoodPrice.evidenceRef] : []),
  ]);

  // 1. Overlapping active authority bindings for the same contract item & measure
  if (overlappingBindingIds.length > 0) {
    const affectsQty = authority === 'procured' || authority === 'assigned';
    pushHoldReason({
      code: 'overlapping_authority',
      message: `Overlapping active marketplace bindings (${overlappingBindingIds.join(', ')}) conflict on measure "${binding.measure}" for contract line "${binding.contractLineId}".`,
      affectsQuantityMutation: affectsQty,
      affectsDerivedCharge: true,
      evidenceRefs: allEvidenceRefs,
      overlappingBindingIds: [...overlappingBindingIds].sort(),
    });
  }

  // 2. Quantity-authority evidence dependency checks (`procured` and `assigned` only;
  //    `contracted` retains committed contract quantity and never holds on absent feed data).
  if (authority === 'procured') {
    if (
      procurement.unit !== null &&
      procurement.unit !== binding.unitOfMeasure
    ) {
      pushHoldReason({
        code: 'unit_mismatch',
        message: `Procurement evidence unit "${procurement.unit}" does not match bound unit "${binding.unitOfMeasure}".`,
        affectsQuantityMutation: true,
        affectsDerivedCharge: true,
        evidenceRefs: uniqueSorted(procurement.evidenceRefs),
      });
    } else if (procurement.status === 'unit_mismatch') {
      pushHoldReason({
        code: 'unit_mismatch',
        message: `Procurement funding sources have incompatible units for bound unit "${binding.unitOfMeasure}".`,
        affectsQuantityMutation: true,
        affectsDerivedCharge: true,
        evidenceRefs: uniqueSorted(procurement.evidenceRefs),
      });
    } else if (procurement.status === 'stale') {
      pushHoldReason({
        code: 'stale_evidence',
        message: `Procurement evidence is stale (${procurement.stalenessReasons.join(', ') || 'stale_window_exceeded'}); holding dependent quantity updates and billing while preserving last-good evidence.`,
        affectsQuantityMutation: true,
        affectsDerivedCharge: true,
        evidenceRefs: uniqueSorted(procurement.evidenceRefs),
      });
    } else if (procurement.status === 'incomplete') {
      pushHoldReason({
        code: 'incomplete_coverage',
        message: `Procurement coverage is incomplete (${procurement.incompleteCoverageReasons.join(', ') || 'partial_funding'}); holding dependent quantity updates and billing.`,
        affectsQuantityMutation: true,
        affectsDerivedCharge: true,
        evidenceRefs: uniqueSorted(procurement.evidenceRefs),
      });
    } else if (!isQuantityEvidenceHealthy(procurement.status)) {
      pushHoldReason({
        code: 'missing_evidence',
        message: `Authoritative procurement evidence is unavailable (status="${procurement.status}"); cannot silently lower quantity to 0.`,
        affectsQuantityMutation: true,
        affectsDerivedCharge: true,
        evidenceRefs: uniqueSorted(procurement.evidenceRefs),
      });
    }
  } else if (authority === 'assigned') {
    if (assignment.hasClientHeldConflicts) {
      pushHoldReason({
        code: 'conflicting_identity_claim',
        message: `Duplicate/conflicting identity claims (${assignment.clientHeldConflictSubjectKeys.join(', ') || 'conflicting_share'}) affect client "${input.clientId}" in the bound pool; holding dependent quantity updates and billing.`,
        affectsQuantityMutation: true,
        affectsDerivedCharge: true,
        evidenceRefs: uniqueSorted(assignment.evidenceRefs),
        conflictingSubjectKeys: [...assignment.clientHeldConflictSubjectKeys].sort(),
        candidateClientIds: [...assignment.conflictingCandidateClientIds].sort(),
      });
    }

    if (
      assignment.unit !== null &&
      assignment.unit !== binding.unitOfMeasure
    ) {
      pushHoldReason({
        code: 'unit_mismatch',
        message: `Assignment evidence unit "${assignment.unit}" does not match bound unit "${binding.unitOfMeasure}".`,
        affectsQuantityMutation: true,
        affectsDerivedCharge: true,
        evidenceRefs: uniqueSorted(assignment.evidenceRefs),
      });
    } else if (assignment.status === 'unit_mismatch') {
      pushHoldReason({
        code: 'unit_mismatch',
        message: `Pool assignment evidence has unit mismatch against bound unit "${binding.unitOfMeasure}".`,
        affectsQuantityMutation: true,
        affectsDerivedCharge: true,
        evidenceRefs: uniqueSorted(assignment.evidenceRefs),
      });
    } else if (assignment.status === 'stale') {
      pushHoldReason({
        code: 'stale_evidence',
        message: `Assignment evidence is stale (${assignment.stalenessReasons.join(', ') || 'stale_window_exceeded'}); holding dependent quantity updates and billing while preserving last-good evidence.`,
        affectsQuantityMutation: true,
        affectsDerivedCharge: true,
        evidenceRefs: uniqueSorted(assignment.evidenceRefs),
      });
    } else if (assignment.status === 'incomplete') {
      pushHoldReason({
        code: 'incomplete_coverage',
        message: `Assignment coverage is incomplete (${assignment.incompleteCoverageReasons.join(', ') || 'incomplete_scope'}); holding dependent quantity updates and billing.`,
        affectsQuantityMutation: true,
        affectsDerivedCharge: true,
        evidenceRefs: uniqueSorted(assignment.evidenceRefs),
      });
    } else if (!isQuantityEvidenceHealthy(assignment.status)) {
      pushHoldReason({
        code: 'missing_evidence',
        message: `Authoritative assignment evidence is unavailable (status="${assignment.status}"); cannot silently lower quantity to 0.`,
        affectsQuantityMutation: true,
        affectsDerivedCharge: true,
        evidenceRefs: uniqueSorted(assignment.evidenceRefs),
      });
    }
  }

  // 3. Derived-pricing evidence dependency checks (`markup` / `target_margin`)
  if (pricing.isDerivedPricing) {
    const priceHoldCode = mapPriceFailureStatusToHoldCode(pricing.status);
    if (priceHoldCode !== null) {
      pushHoldReason({
        code: priceHoldCode,
        message:
          pricing.reasonDetail ??
          `Derived pricing (${pricing.pricingMode ?? 'derived'}) cannot resolve required wholesale cost evidence (status="${pricing.status}").`,
        affectsQuantityMutation: false,
        affectsDerivedCharge: true,
        evidenceRefs: pricing.lastGoodPrice?.evidenceRef
          ? [pricing.lastGoodPrice.evidenceRef]
          : [],
      });
    }
  }

  const isHeld = quantityMutationHeld || derivedChargeHeld;

  return {
    bindingId: binding.bindingId,
    clientId: input.clientId,
    clientContractId: binding.clientContractId,
    contractLineId: binding.contractLineId,
    serviceId: binding.serviceId,
    configId: binding.configId,
    quantityAuthority: authority,
    measure: binding.measure,
    unitOfMeasure: binding.unitOfMeasure,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    isHeld,
    quantityMutationHeld,
    derivedChargeHeld,
    eligibleForBilling: !derivedChargeHeld,
    holdReasons,
    lastGoodEvidence,
  };
}

/**
 * Pure lossless BigInt period reconciliation evaluator (F021 + F024).
 *
 * Compares procurement, consumption/assignment, contracted, and billed quantities
 * over `[periodStart, periodEnd)`, separates normal expected unused capacity (e.g.
 * pool-scope residual seats or `cost_only`/`contracted` commitments) from actionable
 * variances, never silently coerces missing/stale/unsupported values to `0`, and
 * computes the dependent-only billing hold decision.
 */
export function evaluateContractItemReconciliationPure(
  input: MarketplaceContractItemReconciliationInput
): MarketplaceContractItemReconciliationResult {
  const { binding, procurement, assignment, contracted, billed, pricing } = input;
  const authority = binding.quantityAuthority;

  const procuredQty = isQuantityEvidenceHealthy(procurement.status)
    ? normalizeOptionalDecimal6(procurement.quantity, 'procurement.quantity')
    : null;
  const assignedQty = isQuantityEvidenceHealthy(assignment.status)
    ? normalizeOptionalDecimal6(
        assignment.clientAllocatedQuantity,
        'assignment.clientAllocatedQuantity'
      )
    : null;
  const poolTotalAssignedQty = normalizeOptionalDecimal6(
    assignment.poolTotalAssignedQuantity,
    'assignment.poolTotalAssignedQuantity'
  );
  const poolResidualQty = normalizeOptionalDecimal6(
    assignment.poolResidualQuantity,
    'assignment.poolResidualQuantity'
  );
  const poolOverAllocatedQty = normalizeOptionalDecimal6(
    assignment.poolOverAllocatedQuantity,
    'assignment.poolOverAllocatedQuantity'
  );
  const poolUnallocatedQty = normalizeOptionalDecimal6(
    assignment.poolUnallocatedQuantity,
    'assignment.poolUnallocatedQuantity'
  );
  const poolConflictingQty = normalizeOptionalDecimal6(
    assignment.poolConflictingQuantity,
    'assignment.poolConflictingQuantity'
  );
  const contractedQty = normalizeOptionalDecimal6(
    contracted.quantity,
    'contracted.quantity'
  );
  const billedQty = billed.hasBilledRecords
    ? normalizeOptionalDecimal6(billed.quantity, 'billed.quantity')
    : null;

  // Determine authoritative quantity & status according to the binding's authority
  let authoritativeQuantity: string | null = null;
  let authoritativeQuantityStatus: MarketplaceQuantityEvidenceStatus = 'not_applicable';

  if (authority === 'procured') {
    authoritativeQuantityStatus = procurement.status;
    if (
      isQuantityEvidenceHealthy(procurement.status) &&
      (procurement.unit === null || procurement.unit === binding.unitOfMeasure)
    ) {
      authoritativeQuantity = procuredQty;
    } else if (
      procurement.unit !== null &&
      procurement.unit !== binding.unitOfMeasure
    ) {
      authoritativeQuantityStatus = 'unit_mismatch';
    }
  } else if (authority === 'assigned') {
    authoritativeQuantityStatus = assignment.status;
    if (
      isQuantityEvidenceHealthy(assignment.status) &&
      !assignment.hasClientHeldConflicts &&
      (assignment.unit === null || assignment.unit === binding.unitOfMeasure)
    ) {
      authoritativeQuantity = assignedQty;
    } else if (
      assignment.unit !== null &&
      assignment.unit !== binding.unitOfMeasure
    ) {
      authoritativeQuantityStatus = 'unit_mismatch';
    }
  } else {
    // `cost_only` and `contracted` retain the contracted quantity as the billing commitment.
    if (contractedQty !== null) {
      authoritativeQuantity = contractedQty;
      authoritativeQuantityStatus =
        decimal6ToScaledBigInt(contractedQty) === 0n ? 'explicit_zero' : 'available';
    } else {
      authoritativeQuantityStatus = 'not_applicable';
    }
  }

  const holdDecision = evaluateContractItemBillingHoldPure(input);
  const variances: MarketplaceReconciliationVariance[] = [];

  // 1. Overlapping active bindings
  if (input.overlappingBindingIds.length > 0) {
    variances.push({
      category: 'actionable_variance',
      code: 'overlapping_authority',
      severity: 'blocking',
      scope: 'contract_item',
      message: `Overlapping active bindings (${input.overlappingBindingIds.join(', ')}) exist for measure "${binding.measure}".`,
      details: {
        overlappingBindingIds: [...input.overlappingBindingIds].sort(),
        measure: binding.measure,
      },
    });
  }

  // 2. Pool-level expected unused capacity vs over-allocation vs unallocated/conflicting shares
  if (isPositiveDecimal6(poolResidualQty)) {
    variances.push({
      category: 'expected_unused_capacity',
      code: 'expected_pool_residual',
      severity: 'info',
      scope: 'pool',
      message: `Pool retains ${poolResidualQty} ${binding.unitOfMeasure} of unused capacity at pool scope (procured=${procuredQty ?? 'unknown'}, poolAssigned=${poolTotalAssignedQty ?? '0.000000'}).`,
      details: {
        poolResidualQuantity: poolResidualQty,
        procuredQuantity: procuredQty,
        poolTotalAssignedQuantity: poolTotalAssignedQty,
        unit: binding.unitOfMeasure,
      },
    });
  }

  if (assignment.isOverAllocated && isPositiveDecimal6(poolOverAllocatedQty)) {
    variances.push({
      category: 'actionable_variance',
      code: 'over_allocated',
      severity: 'warning',
      scope: 'pool',
      message: `Pool assignments (${poolTotalAssignedQty}) exceed funded procurement capacity (${procuredQty}) by ${poolOverAllocatedQty} ${binding.unitOfMeasure}.`,
      details: {
        poolOverAllocatedQuantity: poolOverAllocatedQty,
        procuredQuantity: procuredQty,
        poolTotalAssignedQuantity: poolTotalAssignedQty,
        unit: binding.unitOfMeasure,
      },
    });
  }

  if (assignment.hasPoolUnallocated && isPositiveDecimal6(poolUnallocatedQty)) {
    variances.push({
      category: 'actionable_variance',
      code: 'unallocated_pool_assignment',
      severity: 'warning',
      scope: 'pool',
      message: `Pool has ${poolUnallocatedQty} ${binding.unitOfMeasure} in unallocated shares requiring partition mapping.`,
      details: {
        poolUnallocatedQuantity: poolUnallocatedQty,
        unit: binding.unitOfMeasure,
      },
    });
  }

  if (assignment.hasClientHeldConflicts || assignment.hasPoolConflicts) {
    variances.push({
      category: 'actionable_variance',
      code: 'conflicting_identity_claim',
      severity:
        authority === 'assigned' && assignment.hasClientHeldConflicts
          ? 'blocking'
          : 'warning',
      scope: assignment.hasClientHeldConflicts ? 'contract_item' : 'pool',
      message: assignment.hasClientHeldConflicts
        ? `Conflicting identity claims (${assignment.clientHeldConflictSubjectKeys.join(', ')}) affect client "${input.clientId}".`
        : `Pool has conflicting identity claims (${assignment.poolConflictingSubjectKeys.join(', ')}) totaling ${poolConflictingQty ?? 'unknown'} ${binding.unitOfMeasure}.`,
      details: {
        affectsClient: assignment.hasClientHeldConflicts,
        clientHeldConflictQuantity: assignment.clientHeldConflictQuantity,
        poolConflictingQuantity: poolConflictingQty,
        clientHeldConflictSubjectKeys: [...assignment.clientHeldConflictSubjectKeys].sort(),
        poolConflictingSubjectKeys: [...assignment.poolConflictingSubjectKeys].sort(),
        candidateClientIds: [...assignment.conflictingCandidateClientIds].sort(),
      },
    });
  }

  // 3. Evidence health / staleness / completeness / unit-mismatch checks
  const pushQuantityEvidenceVariance = (
    evidenceKind: 'procurement' | 'assignment',
    status: MarketplaceQuantityEvidenceStatus,
    unit: string | null,
    stalenessReasons: readonly string[],
    incompleteReasons: readonly string[],
    isAuthoritative: boolean
  ) => {
    if (status === 'not_applicable') return;
    const blockingSeverity = isAuthoritative && authority !== 'cost_only' ? 'blocking' : 'warning';
    if (unit !== null && unit !== binding.unitOfMeasure) {
      variances.push({
        category: 'actionable_variance',
        code: 'unit_mismatch',
        severity: blockingSeverity,
        scope: evidenceKind === 'assignment' ? 'pool' : 'contract_item',
        message: `${evidenceKind} unit "${unit}" does not match bound unit "${binding.unitOfMeasure}".`,
        details: {
          evidenceKind,
          observedUnit: unit,
          boundUnit: binding.unitOfMeasure,
        },
      });
      return;
    }
    if (status === 'unit_mismatch') {
      variances.push({
        category: 'actionable_variance',
        code: 'unit_mismatch',
        severity: blockingSeverity,
        scope: evidenceKind === 'assignment' ? 'pool' : 'contract_item',
        message: `${evidenceKind} sources report incompatible units against bound unit "${binding.unitOfMeasure}".`,
        details: { evidenceKind, boundUnit: binding.unitOfMeasure },
      });
    } else if (status === 'stale') {
      variances.push({
        category: 'actionable_variance',
        code: 'stale_evidence',
        severity: blockingSeverity,
        scope: 'contract_item',
        message: `${evidenceKind} evidence is stale (${stalenessReasons.join(', ') || 'stale_window_exceeded'}).`,
        details: { evidenceKind, stalenessReasons: [...stalenessReasons] },
      });
    } else if (status === 'incomplete') {
      variances.push({
        category: 'actionable_variance',
        code: 'incomplete_coverage',
        severity: blockingSeverity,
        scope: 'contract_item',
        message: `${evidenceKind} coverage is incomplete (${incompleteReasons.join(', ') || 'partial_coverage'}).`,
        details: { evidenceKind, incompleteCoverageReasons: [...incompleteReasons] },
      });
    } else if (
      status === 'missing' ||
      status === 'unsupported' ||
      status === 'removed'
    ) {
      variances.push({
        category: 'actionable_variance',
        code: 'missing_evidence',
        severity: blockingSeverity,
        scope: 'contract_item',
        message: `${evidenceKind} evidence is unavailable (status="${status}").`,
        details: { evidenceKind, status },
      });
    }
  };

  pushQuantityEvidenceVariance(
    'procurement',
    procurement.status,
    procurement.unit,
    procurement.stalenessReasons,
    procurement.incompleteCoverageReasons,
    authority === 'procured'
  );
  pushQuantityEvidenceVariance(
    'assignment',
    assignment.status,
    assignment.unit,
    assignment.stalenessReasons,
    assignment.incompleteCoverageReasons,
    authority === 'assigned'
  );

  // 4. Pricing / cost evidence checks (surface even for `cost_only` so operators see cost gaps)
  const priceIssueCode = mapPriceFailureStatusToHoldCode(pricing.status);
  if (priceIssueCode !== null) {
    variances.push({
      category: 'actionable_variance',
      code: priceIssueCode,
      severity:
        pricing.isDerivedPricing && authority !== 'cost_only'
          ? 'blocking'
          : 'warning',
      scope: 'pricing',
      message:
        pricing.reasonDetail ??
        `Pricing/cost evidence issue detected (status="${pricing.status}").`,
      details: {
        isDerivedPricing: pricing.isDerivedPricing,
        pricingMode: pricing.pricingMode,
        pricingStatus: pricing.status,
        currencyCode: pricing.currencyCode,
        unit: pricing.unit,
        stalenessReasons: [...pricing.stalenessReasons],
      },
    });
  }

  // 5. Compare authoritative quantity against contracted & billed quantities
  const quantityDeltaFromContracted = subtractDecimal6(
    authoritativeQuantity,
    contractedQty
  );
  const quantityDeltaFromBilled = subtractDecimal6(
    authoritativeQuantity,
    billedQty
  );

  let proposedQuantity: string | null = null;
  if (
    (authority === 'procured' || authority === 'assigned') &&
    authoritativeQuantity !== null &&
    !holdDecision.quantityMutationHeld
  ) {
    proposedQuantity = authoritativeQuantity;

    if (
      isNonZeroDecimal6(quantityDeltaFromContracted) ||
      isNonZeroDecimal6(quantityDeltaFromBilled)
    ) {
      variances.push({
        category: 'actionable_variance',
        code: 'billed_quantity_variance',
        severity: 'warning',
        scope: 'contract_item',
        message: `Authoritative ${authority} quantity (${authoritativeQuantity} ${binding.unitOfMeasure}) differs from contracted (${contractedQty ?? 'none'}) / billed (${billedQty ?? 'unbilled'}) quantity.`,
        details: {
          quantityAuthority: authority,
          authoritativeQuantity,
          contractedQuantity: contractedQty,
          billedQuantity: billedQty,
          proposedQuantity,
          quantityDeltaFromContracted,
          quantityDeltaFromBilled,
          unit: binding.unitOfMeasure,
        },
      });
    }
  } else if (authority === 'cost_only' || authority === 'contracted') {
    // If procured or assigned quantity differs from contracted/billed commitment,
    // record it explicitly as expected (not an actionable quantity variance).
    const observedComparisonQty = assignedQty ?? procuredQty;
    if (
      observedComparisonQty !== null &&
      contractedQty !== null &&
      isNonZeroDecimal6(subtractDecimal6(observedComparisonQty, contractedQty))
    ) {
      variances.push({
        category: 'expected_unused_capacity',
        code:
          authority === 'cost_only'
            ? 'expected_cost_only_attribution'
            : 'expected_contracted_commitment',
        severity: 'info',
        scope: 'contract_item',
        message: `Item uses "${authority}" authority; committed quantity (${contractedQty}) intentionally differs from observed quantity (${observedComparisonQty}).`,
        details: {
          quantityAuthority: authority,
          contractedQuantity: contractedQty,
          billedQuantity: billedQty,
          observedQuantity: observedComparisonQty,
          unit: binding.unitOfMeasure,
        },
      });
    }
  }

  const expectedVariances = variances.filter(
    (v) => v.category === 'expected_unused_capacity'
  );
  const actionableVariances = variances.filter(
    (v) => v.category === 'actionable_variance'
  );

  const outcomeCategory: MarketplaceVarianceCategory =
    actionableVariances.length > 0
      ? 'actionable_variance'
      : expectedVariances.length > 0
        ? 'expected_unused_capacity'
        : 'in_sync';

  const provenance: MarketplaceReconciliationProvenance = {
    bindingId: binding.bindingId,
    clientContractId: binding.clientContractId,
    contractLineId: binding.contractLineId,
    serviceId: binding.serviceId,
    configId: binding.configId,
    subjectMappingId: binding.subjectMappingId,
    supplierOfferId: binding.supplierOfferId ?? pricing.supplierOfferId ?? null,
    observationIds: uniqueSorted([
      ...procurement.observationIds,
      ...assignment.observationIds,
    ]),
    evidenceRefs: uniqueSorted([
      ...procurement.evidenceRefs,
      ...assignment.evidenceRefs,
      ...(pricing.lastGoodPrice?.evidenceRef ? [pricing.lastGoodPrice.evidenceRef] : []),
    ]),
    shareIds: uniqueSorted(assignment.shareIds),
    invoiceIds: uniqueSorted(billed.invoiceIds),
    invoiceItemDetailIds: uniqueSorted(billed.invoiceItemDetailIds),
    contractedRevisionId: contracted.revisionId,
    pricingAssignmentId: pricing.assignmentId,
    pricingPolicyId: pricing.policyId,
    pricingPolicyVersionId: pricing.policyVersionId,
    pricingDecisionId: pricing.decisionId,
  };

  return {
    tenant: input.tenant,
    clientId: input.clientId,
    bindingId: binding.bindingId,
    clientContractId: binding.clientContractId,
    contractLineId: binding.contractLineId,
    serviceId: binding.serviceId,
    configId: binding.configId,
    quantityAuthority: authority,
    measure: binding.measure,
    unitOfMeasure: binding.unitOfMeasure,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    authoritativeQuantity,
    authoritativeQuantityStatus,
    contractedQuantity: contractedQty,
    billedQuantity: billedQty,
    procuredQuantity: procuredQty,
    assignedQuantity: assignedQty,
    poolTotalAssignedQuantity: poolTotalAssignedQty,
    poolResidualQuantity: poolResidualQty,
    poolOverAllocatedQuantity: poolOverAllocatedQty,
    poolUnallocatedQuantity: poolUnallocatedQty,
    poolConflictingQuantity: poolConflictingQty,
    proposedQuantity,
    quantityDeltaFromContracted,
    quantityDeltaFromBilled,
    outcomeCategory,
    variances,
    expectedVariances,
    actionableVariances,
    provenance,
    lastGoodEvidence: holdDecision.lastGoodEvidence,
    holdDecision,
  };
}
