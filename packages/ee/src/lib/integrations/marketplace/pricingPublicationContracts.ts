/**
 * Community Edition inert stub for marketplace pricing publication contracts,
 * pure validators, error-to-review-issue classifiers, authorization gates,
 * and deterministic fingerprinting.
 *
 * Marketplace pricing publication exists only in Alga PSA Enterprise Edition.
 * Imports nothing from `ee/`.
 */
import type { MarketplaceCostSourceKind } from './catalogMappingContracts';
import type {
  MarketplacePricingAssignmentScopeKind,
  MarketplacePricingMode,
} from './pricingPolicyContracts';

export const MARKETPLACE_PRICING_PUBLICATION_TARGET_KINDS = [
  'catalog_price',
  'contract_item_revision',
] as const;
export type MarketplacePricingPublicationTargetKind =
  (typeof MARKETPLACE_PRICING_PUBLICATION_TARGET_KINDS)[number];

export const MARKETPLACE_PRICING_PUBLICATION_AUTH_MODES = [
  'manual_authorized',
  'auto_apply',
] as const;
export type MarketplacePricingPublicationAuthMode =
  (typeof MARKETPLACE_PRICING_PUBLICATION_AUTH_MODES)[number];

export const MARKETPLACE_PRICING_PUBLICATION_STATUSES = [
  'applied',
  'noop_fixed',
  'noop_unchanged',
] as const;
export type MarketplacePricingPublicationStatus =
  (typeof MARKETPLACE_PRICING_PUBLICATION_STATUSES)[number];

export const MARKETPLACE_PRICING_REVIEW_ISSUE_CODES = [
  'missing_cost',
  'unit_mismatch',
  'currency_mismatch',
  'invalid_margin',
  'ambiguous_authority',
  'competing_price_book',
  'pending_manual_revision',
  'concurrent_policy_edit',
  'billed_period_protected',
  'shared_template_conflict',
  'unauthorized_auto_apply',
  'ineligible_target',
] as const;
export type MarketplacePricingReviewIssueCode =
  (typeof MARKETPLACE_PRICING_REVIEW_ISSUE_CODES)[number];

export const MARKETPLACE_PRICING_REVIEW_ISSUE_STATUSES = [
  'open',
  'resolved',
  'dismissed',
] as const;
export type MarketplacePricingReviewIssueStatus =
  (typeof MARKETPLACE_PRICING_REVIEW_ISSUE_STATUSES)[number];

export const MARKETPLACE_PRICING_CONFLICT_ENTITY_TYPES = [
  'catalog_price_book',
  'service_price',
  'contract_line_unit_pricing_revision',
  'pricing_policy_version',
  'pricing_assignment',
  'client_contract',
  'service_period',
  'supplier_offer',
  'offer_cost',
] as const;
export type MarketplacePricingConflictEntityType =
  (typeof MARKETPLACE_PRICING_CONFLICT_ENTITY_TYPES)[number];

export type MarketplacePricingPublicationErrorCode =
  | 'invalid_input'
  | 'unauthorized'
  | 'issue_not_found'
  | 'publication_not_found'
  | 'edition_unavailable';

export class MarketplacePricingPublicationError extends Error {
  public readonly code: MarketplacePricingPublicationErrorCode;

  constructor(code: MarketplacePricingPublicationErrorCode, message: string) {
    super(message);
    this.name = 'MarketplacePricingPublicationError';
    this.code = code;
  }
}

const EDITION_ERROR_MESSAGE =
  'Marketplace pricing publication and conflict review are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplacePricingPublicationError('edition_unavailable', EDITION_ERROR_MESSAGE);
}

export interface PricingPublicationAuthorization {
  readonly mode: MarketplacePricingPublicationAuthMode;
  readonly authorized: boolean;
  readonly actorUserId?: string | null;
  readonly authorizationReason?: string | null;
}

export interface MarketplacePricingReviewIssueDraft {
  readonly issueCode: MarketplacePricingReviewIssueCode;
  readonly scopeKind: MarketplacePricingAssignmentScopeKind;
  readonly serviceId: string;
  readonly clientContractId: string | null;
  readonly contractLineId: string | null;
  readonly configId: string | null;
  readonly assignmentId: string | null;
  readonly policyId: string | null;
  readonly policyVersionId: string | null;
  readonly decisionId: string | null;
  readonly supplierOfferId: string | null;
  readonly costEntryId: string | null;
  readonly effectiveDate: string | null;
  readonly currencyCode: string | null;
  readonly conflictingEntityType: MarketplacePricingConflictEntityType | null;
  readonly conflictingEntityId: string | null;
  readonly summary: string;
  readonly remediationGuidance: string;
  readonly details: Record<string, unknown>;
}

export interface ReviewIssueScopeContext {
  readonly scopeKind: MarketplacePricingAssignmentScopeKind;
  readonly serviceId: string;
  readonly clientContractId?: string | null;
  readonly contractLineId?: string | null;
  readonly configId?: string | null;
  readonly assignmentId?: string | null;
  readonly policyId?: string | null;
  readonly policyVersionId?: string | null;
  readonly decisionId?: string | null;
  readonly supplierOfferId?: string | null;
  readonly costEntryId?: string | null;
  readonly effectiveDate?: string | null;
  readonly currencyCode?: string | null;
}

export interface CandidatePolicyOverride {
  readonly pricingMode: MarketplacePricingMode;
  readonly rateDecimal?: string | null;
  readonly fixedUnitPrice?: string | null;
  readonly currencyCode?: string | null;
  readonly unitOfMeasure?: string | null;
  readonly costAuthorityPolicy?: MarketplaceCostSourceKind | null;
}

export interface PricingPublicationFingerprintInput {
  readonly tenant: string;
  readonly scopeKind: MarketplacePricingAssignmentScopeKind;
  readonly targetKind: MarketplacePricingPublicationTargetKind;
  readonly serviceId: string;
  readonly clientContractId: string | null;
  readonly contractLineId: string | null;
  readonly configId: string | null;
  readonly decisionFingerprint: string;
  readonly resolvedEffectiveDate: string;
  readonly currencyCode: string;
  readonly sellUnitRateMinorUnits: number;
}

export interface PricingPreviewStateSnapshot {
  readonly tenant: string;
  readonly scopeKind: MarketplacePricingAssignmentScopeKind;
  readonly serviceId: string;
  readonly clientContractId: string | null;
  readonly contractLineId: string | null;
  readonly configId: string | null;
  readonly assignmentId: string | null;
  readonly assignmentStatus: string | null;
  readonly assignmentUpdatedAt: string | null;
  readonly policyId: string | null;
  readonly policyStatus: string | null;
  readonly policyVersionId: string | null;
  readonly policyVersionNumber: number | null;
  readonly latestPolicyVersionNumber: number | null;
  readonly decisionFingerprint: string | null;
  readonly resolvedEffectiveDate: string | null;
  readonly currencyCode: string | null;
  readonly sellUnitRateMinorUnits: number | null;
  readonly boundaryState: Record<string, unknown>;
}

export interface PricingReviewIssueFingerprintInput {
  readonly tenant: string;
  readonly issueCode: MarketplacePricingReviewIssueCode;
  readonly scopeKind: MarketplacePricingAssignmentScopeKind;
  readonly serviceId: string;
  readonly clientContractId: string | null;
  readonly contractLineId: string | null;
  readonly configId: string | null;
  readonly effectiveDate: string | null;
  readonly currencyCode: string | null;
  readonly conflictingEntityType: MarketplacePricingConflictEntityType | null;
  readonly conflictingEntityId: string | null;
}

export function assertPublicationAuthMode(
  _value: unknown
): MarketplacePricingPublicationAuthMode {
  return editionUnavailable();
}

export function assertReviewIssueCode(_value: unknown): MarketplacePricingReviewIssueCode {
  return editionUnavailable();
}

export function assertReviewIssueStatus(
  _value: unknown
): MarketplacePricingReviewIssueStatus {
  return editionUnavailable();
}

export function buildReviewIssueDraft(
  _context: ReviewIssueScopeContext,
  _params: {
    issueCode: MarketplacePricingReviewIssueCode;
    summary: string;
    remediationGuidance: string;
    conflictingEntityType?: MarketplacePricingConflictEntityType | null;
    conflictingEntityId?: string | null;
    details?: Record<string, unknown>;
  }
): MarketplacePricingReviewIssueDraft {
  return editionUnavailable();
}

export function evaluatePublicationAuthorizationPure(_params: {
  authorization: PricingPublicationAuthorization | null | undefined;
  policyAutoApply: boolean;
  context: ReviewIssueScopeContext;
}): { allowed: true } | { allowed: false; issue: MarketplacePricingReviewIssueDraft } {
  return editionUnavailable();
}

export function validateCandidatePolicyOverridePure(
  _candidate: CandidatePolicyOverride,
  _context: ReviewIssueScopeContext
): MarketplacePricingReviewIssueDraft | null {
  return editionUnavailable();
}

export function classifyPricingEvaluationErrorToIssue(
  _error: unknown,
  _context: ReviewIssueScopeContext
): MarketplacePricingReviewIssueDraft {
  return editionUnavailable();
}

export function computePricingPublicationFingerprint(
  _input: PricingPublicationFingerprintInput
): string {
  return editionUnavailable();
}

export function computePricingPreviewToken(
  _snapshot: PricingPreviewStateSnapshot
): string {
  return editionUnavailable();
}

export function computePricingReviewIssueFingerprint(
  _input: PricingReviewIssueFingerprintInput
): string {
  return editionUnavailable();
}
