/**
 * Community Edition inert stub for marketplace catalog mapping, supplier offers,
 * dated costs, and mapping review persistence.
 *
 * Marketplace catalog mapping tables exist only in Enterprise Edition migrations;
 * mutating/storage entry points fail fast with `edition_unavailable`, while
 * read entry points return inert empty/null values. Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import {
  MarketplaceProviderRegistryError,
  type MarketplaceEffectiveDateBasis,
} from './contracts';
import type {
  EffectiveOfferCostResolution,
  MarketplaceAccountScopeKind,
  MarketplaceCostEntryKind,
  MarketplaceCostFinality,
  MarketplaceCostSourceKind,
  MarketplaceMappingCandidate,
  MarketplaceMappingStatus,
  MarketplaceOfferCostCandidate,
  MarketplaceResolvedTargetKind,
  MarketplaceReviewStatus,
  MarketplaceReviewSubjectKind,
  MarketplaceSubjectMappingFamily,
} from './catalogMappingContracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace supplier offer and catalog mapping storage is only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceProviderRegistryError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

export const MARKETPLACE_CATALOG_TABLES = {
  supplierOffers: 'marketplace_supplier_offers',
  offerCosts: 'marketplace_offer_costs',
  accountMappings: 'marketplace_account_mappings',
  subjectMappings: 'marketplace_subject_mappings',
  mappingReviews: 'marketplace_mapping_reviews',
} as const;

export interface MarketplaceSupplierOfferRow {
  tenant: string;
  supplier_offer_id: string;
  offer_key: string;
  vendor_id: string | null;
  service_id: string | null;
  connection_id: string | null;
  external_identity_id: string | null;
  account_scope: string | null;
  provider_namespace: string | null;
  vendor_sku: string | null;
  offer_name: string;
  billing_term: string | null;
  commitment_term: string | null;
  unit_of_measure: string | null;
  currency_code: string | null;
  mapping_status: MarketplaceMappingStatus;
  cost_authority_policy: MarketplaceCostSourceKind | null;
  resolved_by: string | null;
  resolved_at: Date | string | null;
  resolution_note: string | null;
  last_replayed_at: Date | string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceOfferCostRow extends MarketplaceOfferCostCandidate {
  tenant: string;
  connection_id: string | null;
  observation_id: string | null;
  superseded_by_cost_entry_id: string | null;
  metadata: Record<string, unknown>;
  updated_at: Date | string;
}

export interface MarketplaceAccountMappingRow {
  tenant: string;
  account_mapping_id: string;
  connection_id: string;
  account_scope: string;
  provider_namespace: string;
  scope_kind: MarketplaceAccountScopeKind;
  client_id: string | null;
  vendor_id: string | null;
  mapping_status: MarketplaceMappingStatus;
  resolved_by: string | null;
  resolved_at: Date | string | null;
  resolution_note: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceSubjectMappingRow {
  tenant: string;
  subject_mapping_id: string;
  connection_id: string;
  external_identity_id: string;
  subject_family: MarketplaceSubjectMappingFamily;
  service_id: string | null;
  supplier_offer_id: string | null;
  unit_of_measure: string | null;
  billing_term: string | null;
  commitment_term: string | null;
  mapping_status: MarketplaceMappingStatus;
  resolved_by: string | null;
  resolved_at: Date | string | null;
  resolution_note: string | null;
  last_replayed_at: Date | string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceMappingReviewRow {
  tenant: string;
  review_id: string;
  subject_kind: MarketplaceReviewSubjectKind;
  subject_key: string;
  review_status: MarketplaceReviewStatus;
  connection_id: string | null;
  external_identity_id: string | null;
  supplier_offer_id: string | null;
  account_mapping_id: string | null;
  subject_mapping_id: string | null;
  account_scope: string | null;
  provider_namespace: string | null;
  external_id: string | null;
  external_sku: string | null;
  display_name: string | null;
  reason_code: string;
  reason_detail: string;
  candidate_ids: string[];
  candidates: MarketplaceMappingCandidate[];
  retained_evidence_refs: string[];
  occurrence_count: number;
  first_seen_at: Date | string;
  last_seen_at: Date | string;
  resolved_target_kind: MarketplaceResolvedTargetKind | null;
  resolved_target_id: string | null;
  resolved_by: string | null;
  resolved_at: Date | string | null;
  resolution_note: string | null;
  last_replayed_at: Date | string | null;
  replay_count: number;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceCatalogTableAccessors {
  supplierOffers: () => Knex.QueryBuilder<
    MarketplaceSupplierOfferRow,
    MarketplaceSupplierOfferRow[]
  >;
  offerCosts: () => Knex.QueryBuilder<MarketplaceOfferCostRow, MarketplaceOfferCostRow[]>;
  accountMappings: () => Knex.QueryBuilder<
    MarketplaceAccountMappingRow,
    MarketplaceAccountMappingRow[]
  >;
  subjectMappings: () => Knex.QueryBuilder<
    MarketplaceSubjectMappingRow,
    MarketplaceSubjectMappingRow[]
  >;
  mappingReviews: () => Knex.QueryBuilder<
    MarketplaceMappingReviewRow,
    MarketplaceMappingReviewRow[]
  >;
}

export function marketplaceCatalogTables(
  _conn: Knex | Knex.Transaction,
  _tenant: string
): MarketplaceCatalogTableAccessors {
  return editionUnavailable();
}

export interface UpsertSupplierOfferInput {
  supplierOfferId?: string;
  offerKey?: string;
  vendorId?: string | null;
  serviceId?: string | null;
  connectionId?: string | null;
  externalIdentityId?: string | null;
  accountScope?: string | null;
  providerNamespace?: string | null;
  vendorSku?: string | null;
  offerName: string;
  billingTerm?: string | null;
  commitmentTerm?: string | null;
  unitOfMeasure?: string | null;
  currencyCode?: string | null;
  mappingStatus?: MarketplaceMappingStatus;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  resolvedBy?: string | null;
  resolvedAt?: Date | string | null;
  resolutionNote?: string | null;
  metadata?: Record<string, unknown>;
}

export function deriveProviderOfferKey(
  connectionId: string,
  accountScope: string,
  providerNamespace: string,
  externalId: string
): string {
  return `provider:${connectionId}:${accountScope}:${providerNamespace}:${externalId}`;
}

export async function upsertSupplierOffer(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: UpsertSupplierOfferInput
): Promise<MarketplaceSupplierOfferRow> {
  return editionUnavailable();
}

export interface MapSupplierOfferToProductInput {
  supplierOfferId: string;
  serviceId: string;
  vendorId?: string | null;
  resolvedBy: string;
  resolutionNote?: string | null;
  resolvedAt?: Date | string;
}

export async function mapSupplierOfferToProduct(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: MapSupplierOfferToProductInput
): Promise<MarketplaceSupplierOfferRow> {
  return editionUnavailable();
}

export async function setSupplierOfferCostAuthorityPolicy(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: {
    supplierOfferId: string;
    costAuthorityPolicy: MarketplaceCostSourceKind | null;
  }
): Promise<MarketplaceSupplierOfferRow> {
  return editionUnavailable();
}

export async function getSupplierOffer(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _supplierOfferId: string
): Promise<MarketplaceSupplierOfferRow | null> {
  return null;
}

export async function findSupplierOfferByKey(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _offerKey: string
): Promise<MarketplaceSupplierOfferRow | null> {
  return null;
}

export async function findSupplierOfferByExternalIdentity(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _externalIdentityId: string
): Promise<MarketplaceSupplierOfferRow | null> {
  return null;
}

export async function listSupplierOffersForProduct(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _serviceId: string,
  _options?: { includeArchived?: boolean; vendorId?: string }
): Promise<MarketplaceSupplierOfferRow[]> {
  return [];
}

export async function listSupplierOffersForVendor(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _vendorId: string,
  _options?: { serviceId?: string; mappingStatus?: MarketplaceMappingStatus }
): Promise<MarketplaceSupplierOfferRow[]> {
  return [];
}

export interface RecordSupplierOfferCostInput {
  costEntryId?: string;
  supplierOfferId: string;
  sourceKind: MarketplaceCostSourceKind;
  finality: MarketplaceCostFinality;
  entryKind?: MarketplaceCostEntryKind;
  unit: string;
  currencyCode: string;
  unitCost?: string | null;
  quantity?: string | null;
  totalAmount?: string | null;
  effectiveStart?: Date | string | null;
  effectiveEnd?: Date | string | null;
  effectiveDateBasis: MarketplaceEffectiveDateBasis;
  observedAt: Date | string;
  statementPeriodStart?: Date | string | null;
  statementPeriodEnd?: Date | string | null;
  obligationKey?: string | null;
  connectionId?: string | null;
  observationId?: string | null;
  sourceEvidenceRef: string;
  sourceRevision?: string | null;
  contentFingerprint: string;
  attributedBy?: string | null;
  attributionNote?: string | null;
  metadata?: Record<string, unknown>;
}

export interface RecordSupplierOfferCostResult {
  readonly entry: MarketplaceOfferCostRow;
  readonly created: boolean;
  readonly supersededEntryIds: readonly string[];
  readonly closedEntryIds: readonly string[];
}

export async function recordSupplierOfferCost(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: RecordSupplierOfferCostInput
): Promise<RecordSupplierOfferCostResult> {
  return editionUnavailable();
}

export interface RecordManualSupplierCostInput {
  supplierOfferId: string;
  unit: string;
  currencyCode: string;
  unitCost: string;
  effectiveStart: Date | string;
  effectiveEnd?: Date | string | null;
  observedAt?: Date | string;
  finality?: MarketplaceCostFinality;
  attributedBy: string;
  attributionNote: string;
  sourceEvidenceRef: string;
  contentFingerprint?: string;
  metadata?: Record<string, unknown>;
}

export async function recordManualSupplierCost(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: RecordManualSupplierCostInput
): Promise<RecordSupplierOfferCostResult> {
  return editionUnavailable();
}

export interface ListOfferCostEntriesFilter {
  supplierOfferId: string;
  sourceKind?: MarketplaceCostSourceKind;
  finality?: MarketplaceCostFinality;
  entryKind?: MarketplaceCostEntryKind;
  currencyCode?: string;
  includeSuperseded?: boolean;
  obligationKey?: string;
}

export async function listOfferCostEntries(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter: ListOfferCostEntriesFilter
): Promise<MarketplaceOfferCostRow[]> {
  return [];
}

export interface ResolveEffectiveOfferCostInput {
  supplierOfferId: string;
  asOf?: Date | string;
  currencyCode?: string;
  unit?: string;
  entryKind?: MarketplaceCostEntryKind | 'any';
  finality?: MarketplaceCostFinality | 'any';
  sourceAuthorityOverride?: MarketplaceCostSourceKind | null;
  preferFinalOverEstimated?: boolean;
}

export async function resolveEffectiveOfferCost(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ResolveEffectiveOfferCostInput
): Promise<EffectiveOfferCostResolution<MarketplaceOfferCostRow>> {
  return editionUnavailable();
}

export interface ProductOfferEffectiveCost {
  readonly offer: MarketplaceSupplierOfferRow;
  readonly resolution: EffectiveOfferCostResolution<MarketplaceOfferCostRow>;
}

export async function resolveEffectiveCostsForProduct(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: {
    serviceId: string;
    asOf?: Date | string;
    currencyCode?: string;
    unit?: string;
    entryKind?: MarketplaceCostEntryKind | 'any';
    preferFinalOverEstimated?: boolean;
  }
): Promise<ProductOfferEffectiveCost[]> {
  return [];
}

export interface ObligationCostSummary {
  readonly supplierOfferId: string;
  readonly obligationKey: string | null;
  readonly finalEntries: readonly MarketplaceOfferCostRow[];
  readonly uncoveredEstimatedEntries: readonly MarketplaceOfferCostRow[];
  readonly coveredEstimatedEntries: readonly MarketplaceOfferCostRow[];
  readonly effectiveEntries: readonly MarketplaceOfferCostRow[];
  readonly effectiveTotalByCurrency: Readonly<Record<string, string>>;
}

export async function summarizeObligationCosts(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: {
    supplierOfferId: string;
    obligationKey?: string;
    periodStart?: Date | string;
    periodEnd?: Date | string;
  }
): Promise<ObligationCostSummary> {
  return editionUnavailable();
}

export interface UpsertAccountMappingInput {
  accountMappingId?: string;
  connectionId: string;
  accountScope: string;
  providerNamespace: string;
  scopeKind: MarketplaceAccountScopeKind;
  clientId?: string | null;
  vendorId?: string | null;
  mappingStatus?: MarketplaceMappingStatus;
  resolvedBy?: string | null;
  resolvedAt?: Date | string | null;
  resolutionNote?: string | null;
  metadata?: Record<string, unknown>;
}

export async function upsertAccountMapping(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: UpsertAccountMappingInput
): Promise<MarketplaceAccountMappingRow> {
  return editionUnavailable();
}

export async function getAccountMapping(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _lookup: {
    connectionId: string;
    accountScope: string;
    providerNamespace: string;
  }
): Promise<MarketplaceAccountMappingRow | null> {
  return null;
}

export async function listAccountMappings(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: {
    connectionId?: string;
    clientId?: string;
    scopeKind?: MarketplaceAccountScopeKind;
    mappingStatus?: MarketplaceMappingStatus;
  }
): Promise<MarketplaceAccountMappingRow[]> {
  return [];
}

export interface UpsertSubscriptionMappingInput {
  subjectMappingId?: string;
  connectionId: string;
  externalIdentityId: string;
  serviceId?: string | null;
  supplierOfferId?: string | null;
  unitOfMeasure?: string | null;
  billingTerm?: string | null;
  commitmentTerm?: string | null;
  mappingStatus?: MarketplaceMappingStatus;
  resolvedBy?: string | null;
  resolvedAt?: Date | string | null;
  resolutionNote?: string | null;
  metadata?: Record<string, unknown>;
}

export async function upsertSubscriptionMapping(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: UpsertSubscriptionMappingInput
): Promise<MarketplaceSubjectMappingRow> {
  return editionUnavailable();
}

export interface UpsertPoolMappingInput {
  subjectMappingId?: string;
  connectionId: string;
  externalIdentityId: string;
  serviceId?: string | null;
  unitOfMeasure?: string | null;
  billingTerm?: string | null;
  commitmentTerm?: string | null;
  mappingStatus?: MarketplaceMappingStatus;
  resolvedBy?: string | null;
  resolvedAt?: Date | string | null;
  resolutionNote?: string | null;
  metadata?: Record<string, unknown>;
}

export async function upsertPoolMapping(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: UpsertPoolMappingInput
): Promise<MarketplaceSubjectMappingRow> {
  return editionUnavailable();
}

export async function getSubjectMapping(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _externalIdentityId: string
): Promise<MarketplaceSubjectMappingRow | null> {
  return null;
}

export async function listSubjectMappings(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: {
    subjectFamily?: MarketplaceSubjectMappingFamily;
    connectionId?: string;
    serviceId?: string;
    supplierOfferId?: string;
    mappingStatus?: MarketplaceMappingStatus;
  }
): Promise<MarketplaceSubjectMappingRow[]> {
  return [];
}

export interface RecordMappingReviewInput {
  subjectKind: MarketplaceReviewSubjectKind;
  subjectKey: string;
  reviewStatus: 'unmapped' | 'ambiguous';
  connectionId?: string | null;
  externalIdentityId?: string | null;
  supplierOfferId?: string | null;
  accountMappingId?: string | null;
  subjectMappingId?: string | null;
  accountScope?: string | null;
  providerNamespace?: string | null;
  externalId?: string | null;
  externalSku?: string | null;
  displayName?: string | null;
  reasonCode: string;
  reasonDetail: string;
  candidates?: readonly MarketplaceMappingCandidate[];
  retainedEvidenceRefs?: readonly string[];
  seenAt?: Date | string;
  metadata?: Record<string, unknown>;
}

export async function recordMappingReview(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: RecordMappingReviewInput
): Promise<MarketplaceMappingReviewRow> {
  return editionUnavailable();
}

export async function getMappingReview(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _reviewId: string
): Promise<MarketplaceMappingReviewRow | null> {
  return null;
}

export async function listMappingReviews(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: {
    reviewStatus?: MarketplaceReviewStatus | readonly MarketplaceReviewStatus[];
    subjectKind?: MarketplaceReviewSubjectKind;
    connectionId?: string;
    externalSku?: string;
  }
): Promise<MarketplaceMappingReviewRow[]> {
  return [];
}

export interface AutoMatchOfferResult {
  readonly outcome: 'mapped' | 'unmapped' | 'ambiguous';
  readonly offer: MarketplaceSupplierOfferRow;
  readonly review: MarketplaceMappingReviewRow | null;
  readonly candidates: readonly MarketplaceMappingCandidate[];
}

export async function autoMatchOfferToProduct(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: {
    supplierOfferId: string;
    matchSku?: string | null;
    matchName?: string | null;
    explicitCandidates?: readonly MarketplaceMappingCandidate[];
    retainedEvidenceRefs?: readonly string[];
    actor?: string;
  }
): Promise<AutoMatchOfferResult> {
  return editionUnavailable();
}

export interface AutoMatchSubjectResult {
  readonly outcome: 'mapped' | 'unmapped' | 'ambiguous';
  readonly mapping: MarketplaceSubjectMappingRow;
  readonly review: MarketplaceMappingReviewRow | null;
  readonly candidates: readonly MarketplaceMappingCandidate[];
}

export async function autoMatchSubjectToProduct(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: {
    connectionId: string;
    externalIdentityId: string;
    subjectFamily: MarketplaceSubjectMappingFamily;
    matchSku?: string | null;
    matchName?: string | null;
    unitOfMeasure?: string | null;
    billingTerm?: string | null;
    commitmentTerm?: string | null;
    explicitCandidates?: readonly MarketplaceMappingCandidate[];
    retainedEvidenceRefs?: readonly string[];
    actor?: string;
  }
): Promise<AutoMatchSubjectResult> {
  return editionUnavailable();
}

export interface AutoMatchAccountResult {
  readonly outcome: 'mapped' | 'unmapped' | 'ambiguous';
  readonly mapping: MarketplaceAccountMappingRow;
  readonly review: MarketplaceMappingReviewRow | null;
  readonly candidates: readonly MarketplaceMappingCandidate[];
}

export async function autoMatchAccountToClient(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: {
    connectionId: string;
    accountScope: string;
    providerNamespace: string;
    vendorId?: string | null;
    matchClientName?: string | null;
    matchEntraTenantId?: string | null;
    explicitCandidates?: readonly MarketplaceMappingCandidate[];
    retainedEvidenceRefs?: readonly string[];
    actor?: string;
  }
): Promise<AutoMatchAccountResult> {
  return editionUnavailable();
}

export interface ResolveMappingReviewInput {
  reviewId: string;
  targetKind: MarketplaceResolvedTargetKind;
  targetId?: string | null;
  resolvedBy: string;
  resolutionNote?: string | null;
  resolvedAt?: Date | string;
  vendorId?: string | null;
  unitOfMeasure?: string | null;
  billingTerm?: string | null;
  commitmentTerm?: string | null;
}

export interface ResolveMappingReviewResult {
  readonly review: MarketplaceMappingReviewRow;
  readonly offer?: MarketplaceSupplierOfferRow;
  readonly accountMapping?: MarketplaceAccountMappingRow;
  readonly subjectMapping?: MarketplaceSubjectMappingRow;
}

export async function resolveMappingReview(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ResolveMappingReviewInput
): Promise<ResolveMappingReviewResult> {
  return editionUnavailable();
}

export interface ReplayRetainedObservationsInput {
  subjectKind: 'offer' | 'subscription_term' | 'pool';
  mappingId: string;
  reviewId?: string;
  replayedAt?: Date | string;
}

export interface ReplayRetainedObservationsResult {
  readonly subjectKind: 'offer' | 'subscription_term' | 'pool';
  readonly mappingId: string;
  readonly observationsEvaluated: number;
  readonly createdCostEntries: number;
  readonly deduplicatedCostEntries: number;
  readonly skippedObservations: number;
  readonly replayedObservationIds: readonly string[];
  readonly replayedAt: string;
}

export async function replayRetainedObservationsForMappedSubject(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReplayRetainedObservationsInput
): Promise<ReplayRetainedObservationsResult> {
  return editionUnavailable();
}
