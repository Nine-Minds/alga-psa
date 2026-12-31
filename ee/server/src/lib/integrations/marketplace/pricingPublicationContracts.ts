/**
 * Contracts, pure validators, error-to-review-issue classifiers, authorization
 * gates, and deterministic preview/publication/issue fingerprinting for
 * marketplace pricing publication and conflict review
 * (plan pl-1c2265e9, slice S7, features F017, F019).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 */
import { createHash } from 'node:crypto';
import {
  MarketplaceMappingError,
  type MarketplaceCostSourceKind,
} from './catalogMappingContracts';
import {
  MarketplacePricingError,
  validateFixedUnitPrice,
  validateRateDecimalForMode,
  type MarketplacePricingAssignmentScopeKind,
  type MarketplacePricingMode,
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

const VALID_AUTH_MODES = new Set<string>(MARKETPLACE_PRICING_PUBLICATION_AUTH_MODES);
const VALID_ISSUE_CODES = new Set<string>(MARKETPLACE_PRICING_REVIEW_ISSUE_CODES);
const VALID_ISSUE_STATUSES = new Set<string>(MARKETPLACE_PRICING_REVIEW_ISSUE_STATUSES);

export function assertPublicationAuthMode(
  value: unknown
): MarketplacePricingPublicationAuthMode {
  if (typeof value !== 'string' || !VALID_AUTH_MODES.has(value)) {
    throw new MarketplacePricingPublicationError(
      'invalid_input',
      `Invalid authorization mode "${String(value)}". Expected one of: ${MARKETPLACE_PRICING_PUBLICATION_AUTH_MODES.join(', ')}.`
    );
  }
  return value as MarketplacePricingPublicationAuthMode;
}

export function assertReviewIssueCode(
  value: unknown
): MarketplacePricingReviewIssueCode {
  if (typeof value !== 'string' || !VALID_ISSUE_CODES.has(value)) {
    throw new MarketplacePricingPublicationError(
      'invalid_input',
      `Invalid review issue code "${String(value)}". Expected one of: ${MARKETPLACE_PRICING_REVIEW_ISSUE_CODES.join(', ')}.`
    );
  }
  return value as MarketplacePricingReviewIssueCode;
}

export function assertReviewIssueStatus(
  value: unknown
): MarketplacePricingReviewIssueStatus {
  if (typeof value !== 'string' || !VALID_ISSUE_STATUSES.has(value)) {
    throw new MarketplacePricingPublicationError(
      'invalid_input',
      `Invalid review issue status "${String(value)}". Expected one of: ${MARKETPLACE_PRICING_REVIEW_ISSUE_STATUSES.join(', ')}.`
    );
  }
  return value as MarketplacePricingReviewIssueStatus;
}

// ── Authorization Contract (F017, F018) ──────────────────────────────────────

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

export function buildReviewIssueDraft(
  context: ReviewIssueScopeContext,
  params: {
    issueCode: MarketplacePricingReviewIssueCode;
    summary: string;
    remediationGuidance: string;
    conflictingEntityType?: MarketplacePricingConflictEntityType | null;
    conflictingEntityId?: string | null;
    details?: Record<string, unknown>;
  }
): MarketplacePricingReviewIssueDraft {
  return {
    issueCode: assertReviewIssueCode(params.issueCode),
    scopeKind: context.scopeKind,
    serviceId: context.serviceId,
    clientContractId: context.clientContractId ?? null,
    contractLineId: context.contractLineId ?? null,
    configId: context.configId ?? null,
    assignmentId: context.assignmentId ?? null,
    policyId: context.policyId ?? null,
    policyVersionId: context.policyVersionId ?? null,
    decisionId: context.decisionId ?? null,
    supplierOfferId: context.supplierOfferId ?? null,
    costEntryId: context.costEntryId ?? null,
    effectiveDate: context.effectiveDate ?? null,
    currencyCode: context.currencyCode ?? null,
    conflictingEntityType: params.conflictingEntityType ?? null,
    conflictingEntityId: params.conflictingEntityId ?? null,
    summary: params.summary.trim(),
    remediationGuidance: params.remediationGuidance.trim(),
    details: params.details ?? {},
  };
}

/**
 * Pure authorization check shared by catalogue and contract-item apply paths.
 * Automated (`auto_apply`) publication requires both explicit caller authorization
 * AND `policyAutoApply === true` on the effective policy version.
 */
export function evaluatePublicationAuthorizationPure(params: {
  authorization: PricingPublicationAuthorization | null | undefined;
  policyAutoApply: boolean;
  context: ReviewIssueScopeContext;
}): { allowed: true } | { allowed: false; issue: MarketplacePricingReviewIssueDraft } {
  const { authorization, policyAutoApply, context } = params;
  if (!authorization) {
    return {
      allowed: false,
      issue: buildReviewIssueDraft(context, {
        issueCode: 'unauthorized_auto_apply',
        summary: 'Pricing publication requires explicit authorization.',
        remediationGuidance:
          'Supply an explicit manual_authorized or auto_apply authorization grant before publishing pricing changes.',
        conflictingEntityType: context.policyVersionId ? 'pricing_policy_version' : null,
        conflictingEntityId: context.policyVersionId ?? null,
        details: {
          reason: 'missing_authorization',
          policyAutoApply,
        },
      }),
    };
  }

  const mode = assertPublicationAuthMode(authorization.mode);
  if (authorization.authorized !== true) {
    return {
      allowed: false,
      issue: buildReviewIssueDraft(context, {
        issueCode: 'unauthorized_auto_apply',
        summary: `Pricing publication (${mode}) was not explicitly authorized.`,
        remediationGuidance:
          'Obtain explicit operator approval or an authorized auto-apply grant before publishing pricing changes.',
        conflictingEntityType: context.policyVersionId ? 'pricing_policy_version' : null,
        conflictingEntityId: context.policyVersionId ?? null,
        details: {
          reason: 'authorization_not_granted',
          mode,
          policyAutoApply,
        },
      }),
    };
  }

  if (mode === 'auto_apply' && !policyAutoApply) {
    return {
      allowed: false,
      issue: buildReviewIssueDraft(context, {
        issueCode: 'unauthorized_auto_apply',
        summary:
          'Automated pricing publication blocked because the effective policy version does not enable auto_apply.',
        remediationGuidance:
          'Review and publish manually with manual_authorized approval, or create a new policy version with autoApply=true.',
        conflictingEntityType: context.policyVersionId ? 'pricing_policy_version' : null,
        conflictingEntityId: context.policyVersionId ?? null,
        details: {
          reason: 'policy_auto_apply_disabled',
          mode,
          policyAutoApply,
        },
      }),
    };
  }

  return { allowed: true };
}

// ── Candidate Policy Validation (for invalid_margin / 100% margin) ───────────

export interface CandidatePolicyOverride {
  readonly pricingMode: MarketplacePricingMode;
  readonly rateDecimal?: string | null;
  readonly fixedUnitPrice?: string | null;
  readonly currencyCode?: string | null;
  readonly unitOfMeasure?: string | null;
  readonly costAuthorityPolicy?: MarketplaceCostSourceKind | null;
}

/**
 * Pure validation of a candidate policy override before evaluation/publication.
 * Surfaces `invalid_margin` (including target margin >= 100% or negative rate)
 * and `currency_mismatch` as actionable review issue drafts rather than silently
 * rounding or mutating billing state.
 */
export function validateCandidatePolicyOverridePure(
  candidate: CandidatePolicyOverride,
  context: ReviewIssueScopeContext
): MarketplacePricingReviewIssueDraft | null {
  try {
    validateRateDecimalForMode(candidate.pricingMode, candidate.rateDecimal);
    if (candidate.pricingMode === 'fixed_rate') {
      if (candidate.fixedUnitPrice == null || candidate.currencyCode == null) {
        return buildReviewIssueDraft(context, {
          issueCode: 'invalid_margin',
          summary: 'Fixed-rate pricing override requires both fixedUnitPrice and currencyCode.',
          remediationGuidance:
            'Provide a non-negative fixedUnitPrice and an explicit ISO-4217 currencyCode.',
          details: {
            pricingMode: candidate.pricingMode,
            fixedUnitPrice: candidate.fixedUnitPrice ?? null,
            currencyCode: candidate.currencyCode ?? null,
          },
        });
      }
      validateFixedUnitPrice(candidate.fixedUnitPrice, candidate.currencyCode);
    }
    return null;
  } catch (error) {
    return classifyPricingEvaluationErrorToIssue(error, {
      ...context,
      currencyCode: context.currencyCode ?? candidate.currencyCode ?? null,
    });
  }
}

// ── Pure S6/S4 Error -> Actionable Review Issue Classifier (F019) ────────────

export function classifyPricingEvaluationErrorToIssue(
  error: unknown,
  context: ReviewIssueScopeContext
): MarketplacePricingReviewIssueDraft {
  const rawMessage =
    error instanceof Error ? error.message : 'Pricing evaluation failed due to an unknown error.';

  if (error instanceof MarketplacePricingError) {
    switch (error.code) {
      case 'missing_cost':
        return buildReviewIssueDraft(context, {
          issueCode: 'missing_cost',
          summary: rawMessage,
          remediationGuidance:
            'Map a supplier offer to the product and record an effective dated wholesale cost observation (or attributed manual cost) covering the evaluation date.',
          conflictingEntityType: context.supplierOfferId ? 'supplier_offer' : null,
          conflictingEntityId: context.supplierOfferId ?? null,
          details: { sourceErrorCode: error.code },
        });

      case 'unit_mismatch':
        return buildReviewIssueDraft(context, {
          issueCode: 'unit_mismatch',
          summary: rawMessage,
          remediationGuidance:
            'Align the unit of measure across the supplier offer cost observation, pricing policy version, and target product/contract item before publishing.',
          conflictingEntityType: context.costEntryId ? 'offer_cost' : null,
          conflictingEntityId: context.costEntryId ?? null,
          details: { sourceErrorCode: error.code },
        });

      case 'currency_mismatch':
      case 'invalid_currency':
        return buildReviewIssueDraft(context, {
          issueCode: 'currency_mismatch',
          summary: rawMessage,
          remediationGuidance:
            'Supply a cost observation and pricing policy in the exact target/contract ISO-4217 currency (FX conversion is never inferred).',
          conflictingEntityType: context.costEntryId ? 'offer_cost' : null,
          conflictingEntityId: context.costEntryId ?? null,
          details: { sourceErrorCode: error.code },
        });

      case 'invalid_margin_rate':
      case 'invalid_rate':
      case 'invalid_fixed_price':
        return buildReviewIssueDraft(context, {
          issueCode: 'invalid_margin',
          summary: rawMessage,
          remediationGuidance:
            'Configure a non-negative markup rate or a target gross margin strictly below 100% (rateDecimal < 1.0), or a valid non-negative fixed price.',
          conflictingEntityType: context.policyVersionId ? 'pricing_policy_version' : null,
          conflictingEntityId: context.policyVersionId ?? null,
          details: { sourceErrorCode: error.code },
        });

      case 'ambiguous_cost_basis':
      case 'ambiguous_cost_authority':
      case 'cost_basis_conflict':
        return buildReviewIssueDraft(context, {
          issueCode: 'ambiguous_authority',
          summary: rawMessage,
          remediationGuidance:
            error.code === 'ambiguous_cost_authority'
              ? 'Configure an explicit costAuthorityPolicy (provider_api, csv_import, statement, or manual) on the offer, policy version, or assignment.'
              : 'Select an explicit supplierOfferId cost basis on the pricing assignment so multi-offer costs are unambiguous.',
          conflictingEntityType: context.supplierOfferId
            ? 'supplier_offer'
            : context.assignmentId
              ? 'pricing_assignment'
              : null,
          conflictingEntityId: context.supplierOfferId ?? context.assignmentId ?? null,
          details: { sourceErrorCode: error.code },
        });

      case 'missing_effective_boundary':
      case 'missing_renewal_date':
        return buildReviewIssueDraft(context, {
          issueCode: 'billed_period_protected',
          summary: rawMessage,
          remediationGuidance:
            error.code === 'missing_renewal_date'
              ? 'Set an upcoming contract renewal date on or after the cost effective date before publishing renewal-only repricing.'
              : 'Provide an upcoming unbilled service-period boundary on or after the cost effective date; billed or past periods cannot be back-dated.',
          conflictingEntityType: 'service_period',
          conflictingEntityId: context.effectiveDate ?? null,
          details: { sourceErrorCode: error.code },
        });

      default:
        return buildReviewIssueDraft(context, {
          issueCode: 'ineligible_target',
          summary: rawMessage,
          remediationGuidance:
            'Verify the target product, contract line configuration, active pricing policy assignment, and billing schedule context before retrying.',
          details: { sourceErrorCode: error.code },
        });
    }
  }

  if (error instanceof MarketplaceMappingError) {
    if (error.code === 'authority_policy_required') {
      return buildReviewIssueDraft(context, {
        issueCode: 'ambiguous_authority',
        summary: rawMessage,
        remediationGuidance:
          'Configure an explicit costAuthorityPolicy on the supplier offer, policy version, or assignment to disambiguate competing cost sources.',
        conflictingEntityType: context.supplierOfferId ? 'supplier_offer' : null,
        conflictingEntityId: context.supplierOfferId ?? null,
        details: { sourceErrorCode: error.code },
      });
    }
    if (error.code === 'invalid_currency') {
      return buildReviewIssueDraft(context, {
        issueCode: 'currency_mismatch',
        summary: rawMessage,
        remediationGuidance: 'Provide a valid 3-letter ISO-4217 currency code.',
        details: { sourceErrorCode: error.code },
      });
    }
    if (error.code === 'invalid_unit') {
      return buildReviewIssueDraft(context, {
        issueCode: 'unit_mismatch',
        summary: rawMessage,
        remediationGuidance: 'Provide a valid compatible unit of measure.',
        details: { sourceErrorCode: error.code },
      });
    }
  }

  return buildReviewIssueDraft(context, {
    issueCode: 'ineligible_target',
    summary: rawMessage,
    remediationGuidance: 'Inspect the underlying pricing configuration and retry preview/apply.',
    details: { sourceErrorName: error instanceof Error ? error.name : 'unknown' },
  });
}

// ── Deterministic SHA-256 Fingerprints & Preview Tokens ──────────────────────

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

export function computePricingPublicationFingerprint(
  input: PricingPublicationFingerprintInput
): string {
  const canonical = JSON.stringify({
    v: 1,
    tenant: input.tenant,
    scopeKind: input.scopeKind,
    targetKind: input.targetKind,
    serviceId: input.serviceId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    configId: input.configId,
    decisionFingerprint: input.decisionFingerprint,
    resolvedEffectiveDate: input.resolvedEffectiveDate,
    currencyCode: input.currencyCode,
    sellUnitRateMinorUnits: input.sellUnitRateMinorUnits,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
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
  /** Snapshot of existing billing rows at the target boundary so concurrent writes invalidate the token. */
  readonly boundaryState: Record<string, unknown>;
}

export function computePricingPreviewToken(
  snapshot: PricingPreviewStateSnapshot
): string {
  const canonical = JSON.stringify({
    v: 1,
    tenant: snapshot.tenant,
    scopeKind: snapshot.scopeKind,
    serviceId: snapshot.serviceId,
    clientContractId: snapshot.clientContractId,
    contractLineId: snapshot.contractLineId,
    configId: snapshot.configId,
    assignmentId: snapshot.assignmentId,
    assignmentStatus: snapshot.assignmentStatus,
    assignmentUpdatedAt: snapshot.assignmentUpdatedAt,
    policyId: snapshot.policyId,
    policyStatus: snapshot.policyStatus,
    policyVersionId: snapshot.policyVersionId,
    policyVersionNumber: snapshot.policyVersionNumber,
    latestPolicyVersionNumber: snapshot.latestPolicyVersionNumber,
    decisionFingerprint: snapshot.decisionFingerprint,
    resolvedEffectiveDate: snapshot.resolvedEffectiveDate,
    currencyCode: snapshot.currencyCode,
    sellUnitRateMinorUnits: snapshot.sellUnitRateMinorUnits,
    boundaryState: snapshot.boundaryState,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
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

export function computePricingReviewIssueFingerprint(
  input: PricingReviewIssueFingerprintInput
): string {
  const canonical = JSON.stringify({
    v: 1,
    tenant: input.tenant,
    issueCode: input.issueCode,
    scopeKind: input.scopeKind,
    serviceId: input.serviceId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    configId: input.configId,
    effectiveDate: input.effectiveDate,
    currencyCode: input.currencyCode,
    conflictingEntityType: input.conflictingEntityType,
    conflictingEntityId: input.conflictingEntityId,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}
