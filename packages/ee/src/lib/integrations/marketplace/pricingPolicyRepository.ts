/**
 * Community Edition inert stub for marketplace pricing policy storage and
 * evaluation services.
 *
 * Marketplace pricing policy tables exist only in Enterprise Edition migrations;
 * mutating/evaluation entry points fail fast with `edition_unavailable`, while
 * read entry points return inert empty/null values. Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import type {
  MarketplaceCostEntryKind,
  MarketplaceCostFinality,
  MarketplaceCostSourceKind,
} from './catalogMappingContracts';
import type {
  MarketplaceOfferCostRow,
  MarketplaceSupplierOfferRow,
} from './catalogMappingRepository';
import {
  MarketplacePricingError,
  type ComputedSellPrice,
  type MarketplacePricingAssignmentScopeKind,
  type MarketplacePricingAssignmentStatus,
  type MarketplacePricingMode,
  type MarketplacePricingOverrideMode,
  type MarketplacePricingPolicyStatus,
  type MarketplacePricingPrecedenceSource,
  type MarketplaceRepricingTiming,
  type PricingAssignmentCandidate,
  type PricingPolicyVersionCandidate,
  type QuantityPolicyContext,
  type RepricingScheduleContext,
  type ResolvedRepricingTiming,
} from './pricingPolicyContracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace pricing policies and evaluation are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplacePricingError('edition_unavailable', EDITION_ERROR_MESSAGE);
}

export const MARKETPLACE_PRICING_TABLES = {
  policies: 'marketplace_pricing_policies',
  policyVersions: 'marketplace_pricing_policy_versions',
  assignments: 'marketplace_pricing_policy_assignments',
  decisions: 'marketplace_pricing_decisions',
} as const;

export interface MarketplacePricingPolicyRow {
  tenant: string;
  policy_id: string;
  policy_key: string;
  policy_name: string;
  description: string | null;
  status: MarketplacePricingPolicyStatus;
  created_by: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplacePricingPolicyVersionRow extends PricingPolicyVersionCandidate {
  tenant: string;
  created_by: string | null;
  created_at: Date | string;
  metadata: Record<string, unknown>;
}

export interface MarketplacePricingPolicyAssignmentRow extends PricingAssignmentCandidate {
  tenant: string;
  assigned_by: string | null;
  assignment_note: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplacePricingDecisionRow {
  tenant: string;
  decision_id: string;
  decision_fingerprint: string;
  scope_kind: MarketplacePricingAssignmentScopeKind;
  service_id: string;
  client_contract_id: string | null;
  contract_line_id: string | null;
  config_id: string | null;
  assignment_id: string | null;
  policy_id: string | null;
  policy_version_id: string | null;
  policy_version_number: number | null;
  precedence_source: MarketplacePricingPrecedenceSource;
  pricing_mode: MarketplacePricingMode;
  rate_decimal: string | null;
  repricing_timing: MarketplaceRepricingTiming;
  resolved_effective_date: Date | string;
  evaluation_as_of: Date | string;
  supplier_offer_id: string | null;
  cost_entry_id: string | null;
  cost_source_kind: MarketplaceCostSourceKind | null;
  cost_finality: MarketplaceCostFinality | null;
  cost_evidence_ref: string | null;
  cost_content_fingerprint: string | null;
  cost_effective_start: Date | string | null;
  cost_observed_at: Date | string | null;
  unit_cost: string | null;
  unit_of_measure: string | null;
  currency_code: string;
  computed_unit_price: string;
  sell_unit_rate_minor_units: string | number;
  currency_fraction_digits: number;
  decision_payload: Record<string, unknown>;
  created_at: Date | string;
}

export interface MarketplacePricingTableAccessors {
  policies: () => Knex.QueryBuilder<
    MarketplacePricingPolicyRow,
    MarketplacePricingPolicyRow[]
  >;
  policyVersions: () => Knex.QueryBuilder<
    MarketplacePricingPolicyVersionRow,
    MarketplacePricingPolicyVersionRow[]
  >;
  assignments: () => Knex.QueryBuilder<
    MarketplacePricingPolicyAssignmentRow,
    MarketplacePricingPolicyAssignmentRow[]
  >;
  decisions: () => Knex.QueryBuilder<
    MarketplacePricingDecisionRow,
    MarketplacePricingDecisionRow[]
  >;
}

export function marketplacePricingTables(
  _conn: Knex | Knex.Transaction,
  _tenant: string
): MarketplacePricingTableAccessors {
  return editionUnavailable();
}

export interface CreatePricingPolicyVersionParams {
  policyVersionId?: string;
  pricingMode: MarketplacePricingMode;
  rateDecimal?: string | null;
  fixedUnitPrice?: string | null;
  currencyCode?: string | null;
  unitOfMeasure?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  repricingTiming?: MarketplaceRepricingTiming;
  autoApply?: boolean;
  effectiveStart: Date | string;
  effectiveEnd?: Date | string | null;
  createdBy?: string | null;
  metadata?: Record<string, unknown>;
}

export interface CreatePricingPolicyInput {
  policyId?: string;
  policyKey: string;
  policyName: string;
  description?: string | null;
  status?: MarketplacePricingPolicyStatus;
  createdBy?: string | null;
  metadata?: Record<string, unknown>;
  initialVersion?: CreatePricingPolicyVersionParams;
}

export interface CreatePricingPolicyResult {
  readonly policy: MarketplacePricingPolicyRow;
  readonly initialVersion: MarketplacePricingPolicyVersionRow | null;
}

export async function createPricingPolicy(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreatePricingPolicyInput
): Promise<CreatePricingPolicyResult> {
  return editionUnavailable();
}

export interface CreatePricingPolicyVersionInput extends CreatePricingPolicyVersionParams {
  policyId: string;
}

export async function createPricingPolicyVersion(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreatePricingPolicyVersionInput
): Promise<MarketplacePricingPolicyVersionRow> {
  return editionUnavailable();
}

export async function archivePricingPolicy(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _policyId: string
): Promise<MarketplacePricingPolicyRow> {
  return editionUnavailable();
}

export async function getPricingPolicy(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _policyId: string
): Promise<MarketplacePricingPolicyRow | null> {
  return null;
}

export async function findPricingPolicyByKey(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _policyKey: string
): Promise<MarketplacePricingPolicyRow | null> {
  return null;
}

export async function listPricingPolicies(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: { status?: MarketplacePricingPolicyStatus }
): Promise<MarketplacePricingPolicyRow[]> {
  return [];
}

export async function listPricingPolicyVersions(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _policyId: string
): Promise<MarketplacePricingPolicyVersionRow[]> {
  return [];
}

export async function getEffectivePolicyVersion(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _policyId: string,
  _asOf?: Date | string
): Promise<MarketplacePricingPolicyVersionRow | null> {
  return null;
}

export interface AssignProductPricingPolicyInput {
  assignmentId?: string;
  serviceId: string;
  policyId: string;
  supplierOfferId?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  repricingTimingOverride?: MarketplaceRepricingTiming | null;
  effectiveStart: Date | string;
  effectiveEnd?: Date | string | null;
  status?: MarketplacePricingAssignmentStatus;
  assignedBy?: string | null;
  assignmentNote?: string | null;
  closePriorOpenEnded?: boolean;
  metadata?: Record<string, unknown>;
}

export async function assignProductPricingPolicy(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: AssignProductPricingPolicyInput
): Promise<MarketplacePricingPolicyAssignmentRow> {
  return editionUnavailable();
}

export interface AssignContractItemPricingPolicyInput {
  assignmentId?: string;
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  pricingOverrideMode?: MarketplacePricingOverrideMode;
  policyId?: string | null;
  fixedUnitPrice?: string | null;
  fixedCurrencyCode?: string | null;
  fixedUnitOfMeasure?: string | null;
  supplierOfferId?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  repricingTimingOverride?: MarketplaceRepricingTiming | null;
  effectiveStart: Date | string;
  effectiveEnd?: Date | string | null;
  status?: MarketplacePricingAssignmentStatus;
  assignedBy?: string | null;
  assignmentNote?: string | null;
  closePriorOpenEnded?: boolean;
  metadata?: Record<string, unknown>;
}

export async function assignContractItemPricingPolicy(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: AssignContractItemPricingPolicyInput
): Promise<MarketplacePricingPolicyAssignmentRow> {
  return editionUnavailable();
}

export async function listPricingPolicyAssignments(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: {
    scopeKind?: MarketplacePricingAssignmentScopeKind;
    serviceId?: string;
    clientContractId?: string;
    contractLineId?: string;
    configId?: string;
    policyId?: string;
    status?: MarketplacePricingAssignmentStatus;
  }
): Promise<MarketplacePricingPolicyAssignmentRow[]> {
  return [];
}

export async function deactivatePricingPolicyAssignment(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _assignmentId: string,
  _nextStatus?: 'inactive' | 'archived'
): Promise<MarketplacePricingPolicyAssignmentRow> {
  return editionUnavailable();
}

export interface ResolveEffectivePricingAssignmentInput {
  scopeKind: MarketplacePricingAssignmentScopeKind;
  serviceId: string;
  clientContractId?: string | null;
  contractLineId?: string | null;
  configId?: string | null;
  asOf?: Date | string;
  quantityPolicyContext?: QuantityPolicyContext | null;
  lockForApply?: boolean;
}

export interface EffectivePricingAssignmentResult {
  readonly precedenceSource: MarketplacePricingPrecedenceSource;
  readonly assignment: MarketplacePricingPolicyAssignmentRow | null;
  readonly inheritedProductAssignment: MarketplacePricingPolicyAssignmentRow | null;
  readonly policy: MarketplacePricingPolicyRow | null;
  readonly policyVersion: MarketplacePricingPolicyVersionRow | null;
}

export async function resolveEffectivePricingAssignment(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ResolveEffectivePricingAssignmentInput
): Promise<EffectivePricingAssignmentResult> {
  return {
    precedenceSource: 'catalog_default',
    assignment: null,
    inheritedProductAssignment: null,
    policy: null,
    policyVersion: null,
  };
}

export interface CatalogFallbackPriceInput {
  readonly unitRateMinorUnits: number;
  readonly currencyCode: string;
  readonly unitOfMeasure?: string | null;
}

export interface EvaluateMarketplacePricingInput {
  scopeKind: MarketplacePricingAssignmentScopeKind;
  serviceId: string;
  clientContractId?: string | null;
  contractLineId?: string | null;
  configId?: string | null;
  asOf?: Date | string;
  supplierOfferId?: string | null;
  costAuthorityOverride?: MarketplaceCostSourceKind | null;
  costEntryKind?: MarketplaceCostEntryKind | 'any';
  preferFinalOverEstimated?: boolean;
  targetCurrencyCode?: string | null;
  expectedUnitOfMeasure?: string | null;
  schedule: RepricingScheduleContext;
  catalogFallbackPrice?: CatalogFallbackPriceInput | null;
  quantityPolicyContext?: QuantityPolicyContext | null;
  persist?: boolean;
  lockForApply?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ResolvedPricingCostBasis {
  readonly offer: MarketplaceSupplierOfferRow;
  readonly costEntry: MarketplaceOfferCostRow;
  readonly governingSource: MarketplaceCostSourceKind;
  readonly costAuthorityPolicy: MarketplaceCostSourceKind | null;
}

export interface EvaluateMarketplacePricingResult {
  readonly precedenceSource: MarketplacePricingPrecedenceSource;
  readonly pricingMode: MarketplacePricingMode;
  readonly assignment: MarketplacePricingPolicyAssignmentRow | null;
  readonly policy: MarketplacePricingPolicyRow | null;
  readonly policyVersion: MarketplacePricingPolicyVersionRow | null;
  readonly costBasis: ResolvedPricingCostBasis | null;
  readonly computation: ComputedSellPrice | null;
  readonly timing: ResolvedRepricingTiming | null;
  readonly decisionFingerprint: string | null;
  readonly decision: MarketplacePricingDecisionRow | null;
  readonly reusedExisting: boolean;
}

export interface PersistEvaluatedMarketplacePricingDecisionInput {
  scopeKind: MarketplacePricingAssignmentScopeKind;
  serviceId: string;
  clientContractId?: string | null;
  contractLineId?: string | null;
  configId?: string | null;
  asOf: Date | string;
  evaluation: EvaluateMarketplacePricingResult;
  metadata?: Record<string, unknown>;
}

export interface PersistEvaluatedMarketplacePricingDecisionResult {
  readonly decision: MarketplacePricingDecisionRow;
  readonly reusedExisting: boolean;
}

export async function persistEvaluatedMarketplacePricingDecision(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: PersistEvaluatedMarketplacePricingDecisionInput
): Promise<PersistEvaluatedMarketplacePricingDecisionResult> {
  return editionUnavailable();
}

export async function evaluateMarketplacePricing(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: EvaluateMarketplacePricingInput
): Promise<EvaluateMarketplacePricingResult> {
  return editionUnavailable();
}

export async function recordMarketplacePricingDecision(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: Omit<EvaluateMarketplacePricingInput, 'persist'>
): Promise<EvaluateMarketplacePricingResult> {
  return editionUnavailable();
}

export async function getPricingDecision(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _decisionId: string
): Promise<MarketplacePricingDecisionRow | null> {
  return null;
}

export async function findPricingDecisionByFingerprint(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _decisionFingerprint: string
): Promise<MarketplacePricingDecisionRow | null> {
  return null;
}

export async function listPricingDecisions(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: {
    scopeKind?: MarketplacePricingAssignmentScopeKind;
    serviceId?: string;
    clientContractId?: string;
    contractLineId?: string;
    policyId?: string;
    policyVersionId?: string;
    supplierOfferId?: string;
    resolvedEffectiveDate?: Date | string;
  }
): Promise<MarketplacePricingDecisionRow[]> {
  return [];
}
