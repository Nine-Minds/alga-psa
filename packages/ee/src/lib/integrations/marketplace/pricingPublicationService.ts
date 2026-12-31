/**
 * Community Edition inert stub for marketplace pricing publication preview,
 * apply, provenance ledger, and durable conflict-review services.
 *
 * Marketplace pricing publication tables exist only in Enterprise Edition
 * migrations; mutating/preview/apply entry points fail fast with
 * `edition_unavailable`, while read entry points return inert empty/null values.
 * Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import type {
  MarketplaceIssueOpenedTransition,
  MarketplaceIssueOpenedTransitionHook,
} from './reconciliationIssueContracts';
import type { MarketplaceReconciliationIssueRow } from './reconciliationIssueService';
import type {
  MarketplaceCostEntryKind,
  MarketplaceCostSourceKind,
} from './catalogMappingContracts';
import type {
  MarketplacePricingAssignmentScopeKind,
  QuantityPolicyContext,
  RepricingScheduleContext,
} from './pricingPolicyContracts';
import type {
  CatalogFallbackPriceInput,
  EvaluateMarketplacePricingResult,
  MarketplacePricingDecisionRow,
} from './pricingPolicyRepository';
import {
  MarketplacePricingPublicationError,
  type CandidatePolicyOverride,
  type MarketplacePricingConflictEntityType,
  type MarketplacePricingPublicationAuthMode,
  type MarketplacePricingPublicationStatus,
  type MarketplacePricingPublicationTargetKind,
  type MarketplacePricingReviewIssueCode,
  type MarketplacePricingReviewIssueDraft,
  type MarketplacePricingReviewIssueStatus,
  type PricingPublicationAuthorization,
} from './pricingPublicationContracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace pricing publication and conflict review are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplacePricingPublicationError('edition_unavailable', EDITION_ERROR_MESSAGE);
}

export const MARKETPLACE_PRICING_PUBLICATION_TABLES = {
  publications: 'marketplace_pricing_publications',
  reviewIssues: 'marketplace_pricing_review_issues',
} as const;

export interface MarketplacePricingPublicationRow {
  tenant: string;
  publication_id: string;
  publication_fingerprint: string;
  decision_id: string;
  decision_fingerprint: string;
  scope_kind: MarketplacePricingAssignmentScopeKind;
  target_kind: MarketplacePricingPublicationTargetKind;
  service_id: string;
  client_contract_id: string | null;
  contract_line_id: string | null;
  config_id: string | null;
  assignment_id: string | null;
  policy_id: string | null;
  policy_version_id: string | null;
  policy_version_number: number | null;
  authorization_mode: MarketplacePricingPublicationAuthMode;
  authorized_by: string | null;
  preview_token: string | null;
  resolved_effective_date: Date | string;
  currency_code: string;
  sell_unit_rate_minor_units: string | number;
  preserved_quantity: number | null;
  price_policy: 'override' | 'catalog' | null;
  service_price_id: string | null;
  default_rate_updated: boolean;
  revision_id: string | null;
  revision_version: number | null;
  status: MarketplacePricingPublicationStatus;
  impact_summary: Record<string, unknown>;
  metadata: Record<string, unknown>;
  published_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplacePricingReviewIssueRow {
  tenant: string;
  issue_id: string;
  issue_fingerprint: string;
  issue_code: MarketplacePricingReviewIssueCode;
  status: MarketplacePricingReviewIssueStatus;
  scope_kind: MarketplacePricingAssignmentScopeKind;
  service_id: string;
  client_contract_id: string | null;
  contract_line_id: string | null;
  config_id: string | null;
  assignment_id: string | null;
  policy_id: string | null;
  policy_version_id: string | null;
  decision_id: string | null;
  supplier_offer_id: string | null;
  cost_entry_id: string | null;
  effective_date: Date | string | null;
  currency_code: string | null;
  conflicting_entity_type: MarketplacePricingConflictEntityType | null;
  conflicting_entity_id: string | null;
  summary: string;
  remediation_guidance: string;
  details: Record<string, unknown>;
  occurrence_count: number;
  first_detected_at: Date | string;
  last_detected_at: Date | string;
  resolved_at: Date | string | null;
  resolved_by: string | null;
  resolution_note: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplacePricingPublicationTableAccessors {
  publications: () => Knex.QueryBuilder<
    MarketplacePricingPublicationRow,
    MarketplacePricingPublicationRow[]
  >;
  reviewIssues: () => Knex.QueryBuilder<
    MarketplacePricingReviewIssueRow,
    MarketplacePricingReviewIssueRow[]
  >;
}

export function marketplacePricingPublicationTables(
  _conn: Knex | Knex.Transaction,
  _tenant: string
): MarketplacePricingPublicationTableAccessors {
  return editionUnavailable();
}

export async function getPricingPublication(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _publicationId: string
): Promise<MarketplacePricingPublicationRow | null> {
  return null;
}

export async function findPricingPublicationByFingerprint(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _publicationFingerprint: string
): Promise<MarketplacePricingPublicationRow | null> {
  return null;
}

export async function listPricingPublications(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: {
    scopeKind?: MarketplacePricingAssignmentScopeKind;
    serviceId?: string;
    clientContractId?: string;
    contractLineId?: string;
    policyId?: string;
    decisionId?: string;
    status?: MarketplacePricingPublicationStatus;
  }
): Promise<MarketplacePricingPublicationRow[]> {
  return [];
}

export async function getPricingReviewIssue(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _issueId: string
): Promise<MarketplacePricingReviewIssueRow | null> {
  return null;
}

export async function listPricingReviewIssues(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: {
    status?: MarketplacePricingReviewIssueStatus;
    issueCode?: MarketplacePricingReviewIssueCode;
    scopeKind?: MarketplacePricingAssignmentScopeKind;
    serviceId?: string;
    clientContractId?: string;
    contractLineId?: string;
    policyId?: string;
  }
): Promise<MarketplacePricingReviewIssueRow[]> {
  return [];
}

export async function recordPricingReviewIssue(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _draft: MarketplacePricingReviewIssueDraft
): Promise<{ issue: MarketplacePricingReviewIssueRow; created: boolean }> {
  return editionUnavailable();
}

export async function resolvePricingReviewIssue(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _issueId: string,
  _input?: {
    status?: 'resolved' | 'dismissed';
    resolvedBy?: string | null;
    resolutionNote?: string | null;
  }
): Promise<MarketplacePricingReviewIssueRow> {
  return editionUnavailable();
}

export interface PreviewCatalogPricingPublicationInput {
  serviceId: string;
  asOf?: Date | string;
  today?: string;
  supplierOfferId?: string | null;
  costAuthorityOverride?: MarketplaceCostSourceKind | null;
  costEntryKind?: MarketplaceCostEntryKind | 'any';
  preferFinalOverEstimated?: boolean;
  targetCurrencyCode?: string | null;
  expectedUnitOfMeasure?: string | null;
  schedule: RepricingScheduleContext;
  catalogFallbackPrice?: CatalogFallbackPriceInput | null;
  quantityPolicyContext?: QuantityPolicyContext | null;
  candidatePolicyOverride?: CandidatePolicyOverride | null;
  recordIssues?: boolean;
  metadata?: Record<string, unknown>;
}

export interface CatalogPricingPublicationPreview {
  readonly status: 'ready' | 'already_applied' | 'noop_no_policy' | 'blocked';
  readonly serviceId: string;
  readonly resolvedEffectiveDate: string | null;
  readonly currencyCode: string | null;
  readonly sellUnitRateMinorUnits: number | null;
  readonly wouldUpdateDefaultRate: boolean;
  readonly autoApplyEligible: boolean;
  readonly previewToken: string | null;
  readonly publicationFingerprint: string | null;
  readonly decisionFingerprint: string | null;
  readonly evaluation: EvaluateMarketplacePricingResult | null;
  readonly impact: Record<string, unknown> | null;
  readonly existingPublication: MarketplacePricingPublicationRow | null;
  readonly issues: MarketplacePricingReviewIssueDraft[];
  readonly persistedIssues: MarketplacePricingReviewIssueRow[];
}

export interface ApplyCatalogPricingPublicationInput
  extends Omit<PreviewCatalogPricingPublicationInput, 'recordIssues'> {
  authorization: PricingPublicationAuthorization;
  expectedPreviewToken?: string | null;
  expectedPolicyVersionId?: string | null;
  expectedAssignmentId?: string | null;
  expectedDecisionFingerprint?: string | null;
}

export interface ApplyCatalogPricingPublicationResult {
  readonly status: 'applied' | 'noop_no_policy' | 'blocked';
  readonly alreadyApplied: boolean;
  readonly reusedExisting: boolean;
  readonly serviceId: string;
  readonly resolvedEffectiveDate: string | null;
  readonly currencyCode: string | null;
  readonly sellUnitRateMinorUnits: number | null;
  readonly defaultRateUpdated: boolean;
  readonly previewToken: string | null;
  readonly decision: MarketplacePricingDecisionRow | null;
  readonly publication: MarketplacePricingPublicationRow | null;
  readonly writtenPrices: unknown[];
  readonly servicePatch: { default_rate?: number };
  readonly impact: Record<string, unknown> | null;
  readonly issues: MarketplacePricingReviewIssueRow[];
}

export async function previewCatalogPricingPublication(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: PreviewCatalogPricingPublicationInput
): Promise<CatalogPricingPublicationPreview> {
  return editionUnavailable();
}

export async function applyCatalogPricingPublication(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ApplyCatalogPricingPublicationInput
): Promise<ApplyCatalogPricingPublicationResult> {
  return editionUnavailable();
}

export interface PreviewContractItemPricingPublicationInput {
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  asOf?: Date | string;
  today?: string;
  supplierOfferId?: string | null;
  costAuthorityOverride?: MarketplaceCostSourceKind | null;
  costEntryKind?: MarketplaceCostEntryKind | 'any';
  preferFinalOverEstimated?: boolean;
  targetCurrencyCode?: string | null;
  expectedUnitOfMeasure?: string | null;
  schedule: RepricingScheduleContext;
  catalogFallbackPrice?: CatalogFallbackPriceInput | null;
  quantityPolicyContext?: QuantityPolicyContext | null;
  candidatePolicyOverride?: CandidatePolicyOverride | null;
  recordIssues?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ContractItemPricingPublicationPreview {
  readonly status:
    | 'ready'
    | 'already_applied'
    | 'noop_fixed'
    | 'noop_no_policy'
    | 'noop_inherited_product_policy'
    | 'blocked';
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly recurringUnitKind: 'product' | 'service' | null;
  readonly contractCurrencyCode: string | null;
  readonly resolvedEffectiveDate: string | null;
  readonly currencyCode: string | null;
  readonly sellUnitRateMinorUnits: number | null;
  readonly targetPricePolicy: 'override' | 'catalog' | null;
  readonly standingQuantity: number | null;
  readonly currentUnitRateMinorUnits: number | null;
  readonly currentPricePolicy: 'override' | 'catalog' | null;
  readonly autoApplyEligible: boolean;
  readonly previewToken: string | null;
  readonly publicationFingerprint: string | null;
  readonly decisionFingerprint: string | null;
  readonly evaluation: EvaluateMarketplacePricingResult | null;
  readonly existingPublication: MarketplacePricingPublicationRow | null;
  readonly issues: MarketplacePricingReviewIssueDraft[];
  readonly persistedIssues: MarketplacePricingReviewIssueRow[];
}

export interface ApplyContractItemPricingPublicationInput
  extends Omit<PreviewContractItemPricingPublicationInput, 'recordIssues'> {
  authorization: PricingPublicationAuthorization;
  expectedPreviewToken?: string | null;
  expectedPolicyVersionId?: string | null;
  expectedAssignmentId?: string | null;
  expectedDecisionFingerprint?: string | null;
  occurredAt?: Date | string;
  onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface ApplyContractItemPricingPublicationResult {
  readonly status:
    | 'applied'
    | 'noop_fixed'
    | 'noop_no_policy'
    | 'noop_inherited_product_policy'
    | 'blocked';
  readonly alreadyApplied: boolean;
  readonly reusedExisting: boolean;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly resolvedEffectiveDate: string | null;
  readonly currencyCode: string | null;
  readonly sellUnitRateMinorUnits: number | null;
  readonly preservedQuantity: number | null;
  readonly previewToken: string | null;
  readonly decision: MarketplacePricingDecisionRow | null;
  readonly publication: MarketplacePricingPublicationRow | null;
  readonly revision: unknown | null;
  readonly issues: MarketplacePricingReviewIssueRow[];
  readonly correctionIssue?: MarketplaceReconciliationIssueRow | null;
  readonly correctionIssueTransitions?: readonly MarketplaceIssueOpenedTransition[];
}

export async function previewContractItemPricingPublication(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: PreviewContractItemPricingPublicationInput
): Promise<ContractItemPricingPublicationPreview> {
  return editionUnavailable();
}

export async function applyContractItemPricingPublication(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ApplyContractItemPricingPublicationInput
): Promise<ApplyContractItemPricingPublicationResult> {
  return editionUnavailable();
}
