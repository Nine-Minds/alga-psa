/**
 * Tenant-scoped persistence repositories and domain mapping services for
 * supplier offers, dated costs, independent account/subscription/pool mappings,
 * and unmapped/ambiguous review + replay
 * (plan pl-1c2265e9, slice S4, features F010, F011, F012).
 *
 * Every query flows through `tenantDb(conn, tenant)`. Existing `service_catalog`,
 * `vendor_products`, and `product_inventory_settings` rows are never mutated.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { MarketplaceEffectiveDateBasis } from './contracts';
import {
  MARKETPLACE_TABLES,
  type MarketplaceExternalIdentityRow,
  type MarketplaceObservationRow,
} from './evidenceRepository';
import {
  MarketplaceMappingError,
  assertCostEntryKind,
  assertCostFinality,
  assertCostSourceKind,
  assertEffectiveDateBasis,
  assertHalfOpenInterval,
  assertIsoCurrencyCode,
  assertNonEmptyString,
  decimal6ToScaledBigInt,
  evaluateCandidateMatchesPure,
  normalizeNumeric20_6,
  parseIsoTimestampMs,
  resolveCostCandidatesPure,
  scaledBigIntToDecimal6,
  stripCitusShardSuffix,
  type EffectiveOfferCostResolution,
  type MarketplaceAccountScopeKind,
  type MarketplaceCostEntryKind,
  type MarketplaceCostEntryStatus,
  type MarketplaceCostFinality,
  type MarketplaceCostSourceKind,
  type MarketplaceMappingCandidate,
  type MarketplaceMappingStatus,
  type MarketplaceOfferCostCandidate,
  type MarketplaceResolvedTargetKind,
  type MarketplaceReviewStatus,
  type MarketplaceReviewSubjectKind,
  type MarketplaceSubjectMappingFamily,
} from './catalogMappingContracts';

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
  conn: Knex | Knex.Transaction,
  tenant: string
): MarketplaceCatalogTableAccessors {
  const scoped = tenantDb(conn, tenant);
  return {
    supplierOffers: () =>
      scoped.table<MarketplaceSupplierOfferRow>(MARKETPLACE_CATALOG_TABLES.supplierOffers),
    offerCosts: () =>
      scoped.table<MarketplaceOfferCostRow>(MARKETPLACE_CATALOG_TABLES.offerCosts),
    accountMappings: () =>
      scoped.table<MarketplaceAccountMappingRow>(MARKETPLACE_CATALOG_TABLES.accountMappings),
    subjectMappings: () =>
      scoped.table<MarketplaceSubjectMappingRow>(MARKETPLACE_CATALOG_TABLES.subjectMappings),
    mappingReviews: () =>
      scoped.table<MarketplaceMappingReviewRow>(MARKETPLACE_CATALOG_TABLES.mappingReviews),
  };
}

// ── Internal Validation Helpers ──────────────────────────────────────────────

async function assertCanonicalCatalogProduct(
  conn: Knex | Knex.Transaction,
  tenant: string,
  serviceId: string
): Promise<{ service_id: string; service_name: string; sku: string | null; item_kind: string }> {
  const row = await tenantDb(conn, tenant)
    .table('service_catalog')
    .where({ service_id: serviceId })
    .select('service_id', 'service_name', 'sku', 'item_kind')
    .first();
  if (!row || row.item_kind !== 'product') {
    throw new MarketplaceMappingError(
      'invalid_product',
      `Service "${serviceId}" is not an existing canonical product (item_kind = 'product') in tenant.`
    );
  }
  return row;
}

async function assertExternalIdentityFamily(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  externalIdentityId: string,
  expectedFamily: 'offer' | 'subscription_term' | 'pool'
): Promise<MarketplaceExternalIdentityRow> {
  const identity = await tenantDb(conn, tenant)
    .table<MarketplaceExternalIdentityRow>(MARKETPLACE_TABLES.externalIdentities)
    .where({ connection_id: connectionId, identity_id: externalIdentityId })
    .first();
  if (!identity) {
    throw new MarketplaceMappingError(
      'identity_not_found',
      `External identity "${externalIdentityId}" was not found under connection "${connectionId}".`
    );
  }
  if (identity.entity_family !== expectedFamily) {
    throw new MarketplaceMappingError(
      'invalid_entity_family',
      `External identity "${externalIdentityId}" has entity_family "${identity.entity_family}", expected "${expectedFamily}".`
    );
  }
  return identity;
}

async function assertTenantClientExists(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<{ client_id: string; client_name: string }> {
  const row = await tenantDb(conn, tenant)
    .table('clients')
    .where({ client_id: clientId })
    .select('client_id', 'client_name')
    .first();
  if (!row) {
    throw new MarketplaceMappingError(
      'invalid_input',
      `Client "${clientId}" was not found in tenant.`
    );
  }
  return row;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function mergeUniqueStrings(existing: readonly string[], incoming: readonly string[]): string[] {
  const set = new Set<string>(existing);
  for (const item of incoming) {
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      set.add(trimmed);
    }
  }
  return Array.from(set).sort();
}

// ── F010: Supplier Offers & Product Mapping ──────────────────────────────────

export interface UpsertSupplierOfferInput {
  supplierOfferId?: string;
  /** Stable tenant-scoped key. Optional if provider-backed (derived deterministically from identity). */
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
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: UpsertSupplierOfferInput
): Promise<MarketplaceSupplierOfferRow> {
  const offerName = assertNonEmptyString(input.offerName, 'offerName');
  const currencyCode =
    input.currencyCode != null ? assertIsoCurrencyCode(input.currencyCode) : null;
  const costAuthorityPolicy =
    input.costAuthorityPolicy != null
      ? assertCostSourceKind(input.costAuthorityPolicy)
      : null;

  if (input.externalIdentityId && !input.connectionId) {
    throw new MarketplaceMappingError(
      'invalid_input',
      'connectionId is required when externalIdentityId is provided.'
    );
  }

  let accountScope = input.accountScope?.trim() || null;
  let providerNamespace = input.providerNamespace?.trim() || null;
  let offerKey = input.offerKey?.trim() || '';

  if (input.connectionId && input.externalIdentityId) {
    const identity = await assertExternalIdentityFamily(
      conn,
      tenant,
      input.connectionId,
      input.externalIdentityId,
      'offer'
    );
    accountScope = accountScope ?? identity.account_scope;
    providerNamespace = providerNamespace ?? identity.provider_namespace;
    if (!offerKey) {
      offerKey = deriveProviderOfferKey(
        input.connectionId,
        identity.account_scope,
        identity.provider_namespace,
        identity.external_id
      );
    }
  }

  if (!offerKey) {
    throw new MarketplaceMappingError(
      'invalid_input',
      'offerKey is required for non-provider-backed supplier offers.'
    );
  }

  const tables = marketplaceCatalogTables(conn, tenant);
  const existing =
    (input.connectionId && input.externalIdentityId
      ? await tables
          .supplierOffers()
          .where({
            connection_id: input.connectionId,
            external_identity_id: input.externalIdentityId,
          })
          .first()
      : null) ??
    (await tables.supplierOffers().where({ offer_key: offerKey }).first());

  const effectiveServiceId =
    input.serviceId !== undefined ? input.serviceId : (existing?.service_id ?? null);
  const mappingStatus: MarketplaceMappingStatus =
    input.mappingStatus !== undefined
      ? input.mappingStatus
      : input.serviceId !== undefined
        ? input.serviceId
          ? 'mapped'
          : 'unmapped'
        : (existing?.mapping_status ?? (effectiveServiceId ? 'mapped' : 'unmapped'));

  if (mappingStatus === 'mapped' && !effectiveServiceId) {
    throw new MarketplaceMappingError(
      'invalid_mapping_state',
      'serviceId is required when mappingStatus is "mapped".'
    );
  }
  if ((mappingStatus === 'unmapped' || mappingStatus === 'ambiguous') && effectiveServiceId) {
    throw new MarketplaceMappingError(
      'invalid_mapping_state',
      `serviceId must be null when mappingStatus is "${mappingStatus}".`
    );
  }
  if (effectiveServiceId) {
    await assertCanonicalCatalogProduct(conn, tenant, effectiveServiceId);
  }

  const nowIso = new Date().toISOString();
  const resolvedAtIso =
    input.resolvedAt != null
      ? parseIsoTimestampMs(input.resolvedAt, 'resolvedAt').iso
      : mappingStatus === 'mapped' && input.resolvedBy
        ? nowIso
        : null;

  if (existing) {
    const [updated] = await tables
      .supplierOffers()
      .where({ supplier_offer_id: existing.supplier_offer_id })
      .update({
        offer_key: offerKey,
        vendor_id: input.vendorId !== undefined ? input.vendorId : existing.vendor_id,
        service_id: effectiveServiceId,
        connection_id:
          input.connectionId !== undefined ? input.connectionId : existing.connection_id,
        external_identity_id:
          input.externalIdentityId !== undefined
            ? input.externalIdentityId
            : existing.external_identity_id,
        account_scope: accountScope ?? existing.account_scope,
        provider_namespace: providerNamespace ?? existing.provider_namespace,
        vendor_sku:
          input.vendorSku !== undefined ? input.vendorSku?.trim() || null : existing.vendor_sku,
        offer_name: offerName,
        billing_term:
          input.billingTerm !== undefined
            ? input.billingTerm?.trim() || null
            : existing.billing_term,
        commitment_term:
          input.commitmentTerm !== undefined
            ? input.commitmentTerm?.trim() || null
            : existing.commitment_term,
        unit_of_measure:
          input.unitOfMeasure !== undefined
            ? input.unitOfMeasure?.trim() || null
            : existing.unit_of_measure,
        currency_code:
          input.currencyCode !== undefined ? currencyCode : existing.currency_code,
        mapping_status: mappingStatus,
        cost_authority_policy:
          input.costAuthorityPolicy !== undefined
            ? costAuthorityPolicy
            : existing.cost_authority_policy,
        resolved_by:
          input.resolvedBy !== undefined ? input.resolvedBy : existing.resolved_by,
        resolved_at:
          input.resolvedAt !== undefined || resolvedAtIso !== null
            ? resolvedAtIso
            : existing.resolved_at,
        resolution_note:
          input.resolutionNote !== undefined
            ? input.resolutionNote
            : existing.resolution_note,
        metadata: JSON.stringify(
          input.metadata !== undefined ? input.metadata : existing.metadata
        ) as unknown as Record<string, unknown>,
        updated_at: nowIso,
      })
      .returning('*');
    return updated;
  }

  const [created] = await tables
    .supplierOffers()
    .insert({
      tenant,
      ...(input.supplierOfferId ? { supplier_offer_id: input.supplierOfferId } : {}),
      offer_key: offerKey,
      vendor_id: input.vendorId ?? null,
      service_id: input.serviceId ?? null,
      connection_id: input.connectionId ?? null,
      external_identity_id: input.externalIdentityId ?? null,
      account_scope: accountScope,
      provider_namespace: providerNamespace,
      vendor_sku: input.vendorSku?.trim() || null,
      offer_name: offerName,
      billing_term: input.billingTerm?.trim() || null,
      commitment_term: input.commitmentTerm?.trim() || null,
      unit_of_measure: input.unitOfMeasure?.trim() || null,
      currency_code: currencyCode,
      mapping_status: mappingStatus,
      cost_authority_policy: costAuthorityPolicy,
      resolved_by: input.resolvedBy ?? null,
      resolved_at: resolvedAtIso,
      resolution_note: input.resolutionNote ?? null,
      metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .returning('*');
  return created;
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
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: MapSupplierOfferToProductInput
): Promise<MarketplaceSupplierOfferRow> {
  const resolvedBy = assertNonEmptyString(input.resolvedBy, 'resolvedBy');
  await assertCanonicalCatalogProduct(conn, tenant, input.serviceId);

  const tables = marketplaceCatalogTables(conn, tenant);
  const existing = await tables
    .supplierOffers()
    .where({ supplier_offer_id: input.supplierOfferId })
    .first();
  if (!existing) {
    throw new MarketplaceMappingError(
      'offer_not_found',
      `Supplier offer "${input.supplierOfferId}" was not found.`
    );
  }

  const nowIso = new Date().toISOString();
  const resolvedAtIso =
    input.resolvedAt != null
      ? parseIsoTimestampMs(input.resolvedAt, 'resolvedAt').iso
      : nowIso;

  const [updated] = await tables
    .supplierOffers()
    .where({ supplier_offer_id: input.supplierOfferId })
    .update({
      service_id: input.serviceId,
      vendor_id: input.vendorId !== undefined ? input.vendorId : existing.vendor_id,
      mapping_status: 'mapped',
      resolved_by: resolvedBy,
      resolved_at: resolvedAtIso,
      resolution_note: input.resolutionNote ?? null,
      updated_at: nowIso,
    })
    .returning('*');
  return updated;
}

export async function setSupplierOfferCostAuthorityPolicy(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    supplierOfferId: string;
    costAuthorityPolicy: MarketplaceCostSourceKind | null;
  }
): Promise<MarketplaceSupplierOfferRow> {
  const policy =
    input.costAuthorityPolicy === null
      ? null
      : assertCostSourceKind(input.costAuthorityPolicy);

  const tables = marketplaceCatalogTables(conn, tenant);
  const [updated] = await tables
    .supplierOffers()
    .where({ supplier_offer_id: input.supplierOfferId })
    .update({
      cost_authority_policy: policy,
      updated_at: new Date().toISOString(),
    })
    .returning('*');
  if (!updated) {
    throw new MarketplaceMappingError(
      'offer_not_found',
      `Supplier offer "${input.supplierOfferId}" was not found.`
    );
  }
  return updated;
}

export async function getSupplierOffer(
  conn: Knex | Knex.Transaction,
  tenant: string,
  supplierOfferId: string
): Promise<MarketplaceSupplierOfferRow | null> {
  const row = await marketplaceCatalogTables(conn, tenant)
    .supplierOffers()
    .where({ supplier_offer_id: supplierOfferId })
    .first();
  return row ?? null;
}

export async function findSupplierOfferByKey(
  conn: Knex | Knex.Transaction,
  tenant: string,
  offerKey: string
): Promise<MarketplaceSupplierOfferRow | null> {
  const row = await marketplaceCatalogTables(conn, tenant)
    .supplierOffers()
    .where({ offer_key: offerKey })
    .first();
  return row ?? null;
}

export async function findSupplierOfferByExternalIdentity(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  externalIdentityId: string
): Promise<MarketplaceSupplierOfferRow | null> {
  const row = await marketplaceCatalogTables(conn, tenant)
    .supplierOffers()
    .where({ connection_id: connectionId, external_identity_id: externalIdentityId })
    .first();
  return row ?? null;
}

export async function listSupplierOffersForProduct(
  conn: Knex | Knex.Transaction,
  tenant: string,
  serviceId: string,
  options: { includeArchived?: boolean; vendorId?: string } = {}
): Promise<MarketplaceSupplierOfferRow[]> {
  const query = marketplaceCatalogTables(conn, tenant)
    .supplierOffers()
    .where({ service_id: serviceId });
  if (!options.includeArchived) {
    query.andWhereNot({ mapping_status: 'archived' });
  }
  if (options.vendorId) {
    query.andWhere({ vendor_id: options.vendorId });
  }
  return query.orderBy([
    { column: 'vendor_id', order: 'asc' },
    { column: 'billing_term', order: 'asc' },
    { column: 'commitment_term', order: 'asc' },
    { column: 'offer_key', order: 'asc' },
  ]);
}

export async function listSupplierOffersForVendor(
  conn: Knex | Knex.Transaction,
  tenant: string,
  vendorId: string,
  options: { serviceId?: string; mappingStatus?: MarketplaceMappingStatus } = {}
): Promise<MarketplaceSupplierOfferRow[]> {
  const query = marketplaceCatalogTables(conn, tenant)
    .supplierOffers()
    .where({ vendor_id: vendorId });
  if (options.serviceId) {
    query.andWhere({ service_id: options.serviceId });
  }
  if (options.mappingStatus) {
    query.andWhere({ mapping_status: options.mappingStatus });
  }
  return query.orderBy('offer_key', 'asc');
}

// ── F011: Dated Supplier Costs, Statement Charges & Manual Cost ──────────────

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
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: RecordSupplierOfferCostInput
): Promise<RecordSupplierOfferCostResult> {
  const sourceKind = assertCostSourceKind(input.sourceKind);
  const finality = assertCostFinality(input.finality);
  const entryKind = assertCostEntryKind(input.entryKind ?? 'unit_cost');
  const unit = assertNonEmptyString(input.unit, 'unit', 'invalid_unit');
  const currencyCode = assertIsoCurrencyCode(input.currencyCode, 'currencyCode');
  const effectiveDateBasis = assertEffectiveDateBasis(input.effectiveDateBasis);
  const observed = parseIsoTimestampMs(input.observedAt, 'observedAt');
  const sourceEvidenceRef = assertNonEmptyString(
    input.sourceEvidenceRef,
    'sourceEvidenceRef'
  );
  const contentFingerprint = assertNonEmptyString(
    input.contentFingerprint,
    'contentFingerprint'
  );

  if (input.observationId && !input.connectionId) {
    throw new MarketplaceMappingError(
      'invalid_input',
      'connectionId is required when observationId is provided.'
    );
  }

  let attributedBy: string | null = input.attributedBy?.trim() || null;
  let attributionNote: string | null = input.attributionNote?.trim() || null;
  if (sourceKind === 'manual') {
    if (!attributedBy || !attributionNote) {
      throw new MarketplaceMappingError(
        'missing_attribution',
        'Manual supplier cost entries require non-empty attributedBy and attributionNote.'
      );
    }
  }

  const allowNegative = entryKind === 'statement_charge';
  const unitCost =
    input.unitCost != null
      ? normalizeNumeric20_6(input.unitCost, 'unitCost', { allowNegative })
      : null;
  const quantity =
    input.quantity != null
      ? normalizeNumeric20_6(input.quantity, 'quantity', { allowNegative })
      : null;
  const totalAmount =
    input.totalAmount != null
      ? normalizeNumeric20_6(input.totalAmount, 'totalAmount', { allowNegative })
      : null;

  if (entryKind === 'unit_cost' && unitCost === null) {
    throw new MarketplaceMappingError(
      'invalid_decimal',
      'unitCost is required for unit_cost entries.'
    );
  }
  if (entryKind === 'statement_charge' && unitCost === null && totalAmount === null) {
    throw new MarketplaceMappingError(
      'invalid_decimal',
      'statement_charge entries require unitCost or totalAmount.'
    );
  }

  // Never backdate unknown effective dates: `first_observed` defaults to observedAt;
  // `source_effective` requires an explicit effectiveStart.
  let effectiveStartRaw: Date | string;
  if (input.effectiveStart != null) {
    effectiveStartRaw = input.effectiveStart;
  } else if (effectiveDateBasis === 'first_observed') {
    effectiveStartRaw = observed.iso;
  } else {
    throw new MarketplaceMappingError(
      'invalid_interval',
      'effectiveStart is required when effectiveDateBasis is "source_effective".'
    );
  }

  const effectiveInterval = assertHalfOpenInterval(
    effectiveStartRaw,
    input.effectiveEnd,
    'effectiveStart',
    'effectiveEnd'
  );

  let statementPeriodStartIso: string | null = null;
  let statementPeriodEndIso: string | null = null;
  if (input.statementPeriodStart != null || input.statementPeriodEnd != null) {
    if (input.statementPeriodStart == null || input.statementPeriodEnd == null) {
      throw new MarketplaceMappingError(
        'invalid_interval',
        'Both statementPeriodStart and statementPeriodEnd must be provided together.'
      );
    }
    const stmtInterval = assertHalfOpenInterval(
      input.statementPeriodStart,
      input.statementPeriodEnd,
      'statementPeriodStart',
      'statementPeriodEnd'
    );
    statementPeriodStartIso = stmtInterval.startIso;
    statementPeriodEndIso = stmtInterval.endIso;
  }

  const tables = marketplaceCatalogTables(conn, tenant);

  // Fast-path idempotent replay check on (tenant, supplier_offer_id, source_kind, content_fingerprint).
  const existingReplay = await tables
    .offerCosts()
    .where({
      supplier_offer_id: input.supplierOfferId,
      source_kind: sourceKind,
      content_fingerprint: contentFingerprint,
    })
    .first();
  if (existingReplay) {
    return {
      entry: existingReplay,
      created: false,
      supersededEntryIds: [],
      closedEntryIds: [],
    };
  }

  // Verify offer exists in this tenant.
  const offer = await tables
    .supplierOffers()
    .where({ supplier_offer_id: input.supplierOfferId })
    .first();
  if (!offer) {
    throw new MarketplaceMappingError(
      'offer_not_found',
      `Supplier offer "${input.supplierOfferId}" was not found.`
    );
  }

  const nowIso = new Date().toISOString();
  let effectiveEndToStore = effectiveInterval.endIso;
  const toSupersede: MarketplaceOfferCostRow[] = [];
  const toClose: MarketplaceOfferCostRow[] = [];

  if (entryKind === 'unit_cost') {
    // Only consider active unit_cost entries from the SAME source_kind, finality, currency, and unit.
    // Never clobber or alter entries from another source_kind (e.g. csv_import vs provider_api).
    const sameStreamRows = await tables
      .offerCosts()
      .where({
        supplier_offer_id: input.supplierOfferId,
        source_kind: sourceKind,
        entry_kind: 'unit_cost',
        finality,
        currency_code: currencyCode,
        unit,
        status: 'active',
      })
      .orderBy('effective_start', 'asc');

    let earliestLaterStartIso: string | null = null;
    let earliestLaterStartMs = Number.POSITIVE_INFINITY;

    for (const row of sameStreamRows) {
      const rowStartMs = new Date(row.effective_start).getTime();
      const rowEndMs =
        row.effective_end != null ? new Date(row.effective_end).getTime() : null;

      if (rowStartMs === effectiveInterval.startMs) {
        toSupersede.push(row);
      } else if (rowStartMs < effectiveInterval.startMs) {
        if (rowEndMs === null || rowEndMs > effectiveInterval.startMs) {
          toClose.push(row);
        }
      } else if (rowStartMs > effectiveInterval.startMs) {
        if (rowStartMs < earliestLaterStartMs) {
          earliestLaterStartMs = rowStartMs;
          earliestLaterStartIso = new Date(row.effective_start).toISOString();
        }
      }
    }

    // If a late historical rate arrives without an explicit effectiveEnd,
    // bound it cleanly at the start of the next active rate interval.
    if (effectiveEndToStore === null && earliestLaterStartIso !== null) {
      effectiveEndToStore = earliestLaterStartIso;
    }
  }

  let inserted: MarketplaceOfferCostRow;
  try {
    const [row] = await tables
      .offerCosts()
      .insert({
        tenant,
        ...(input.costEntryId ? { cost_entry_id: input.costEntryId } : {}),
        supplier_offer_id: input.supplierOfferId,
        source_kind: sourceKind,
        finality,
        entry_kind: entryKind,
        unit,
        currency_code: currencyCode,
        unit_cost: unitCost,
        quantity,
        total_amount: totalAmount,
        effective_start: effectiveInterval.startIso,
        effective_end: effectiveEndToStore,
        effective_date_basis: effectiveDateBasis,
        observed_at: observed.iso,
        statement_period_start: statementPeriodStartIso,
        statement_period_end: statementPeriodEndIso,
        obligation_key: input.obligationKey?.trim() || null,
        connection_id: input.connectionId ?? null,
        observation_id: input.observationId ?? null,
        source_evidence_ref: sourceEvidenceRef,
        source_revision: input.sourceRevision?.trim() || null,
        content_fingerprint: contentFingerprint,
        attributed_by: attributedBy,
        attribution_note: attributionNote,
        status: 'active',
        superseded_by_cost_entry_id: null,
        metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .returning('*');
    inserted = row;
  } catch (error) {
    const dbErr = error as { code?: string; constraint?: string };
    if (
      dbErr?.code === '23505' &&
      stripCitusShardSuffix(dbErr.constraint) === 'marketplace_offer_costs_replay_ux'
    ) {
      const concurrent = await tables
        .offerCosts()
        .where({
          supplier_offer_id: input.supplierOfferId,
          source_kind: sourceKind,
          content_fingerprint: contentFingerprint,
        })
        .first();
      if (concurrent) {
        return {
          entry: concurrent,
          created: false,
          supersededEntryIds: [],
          closedEntryIds: [],
        };
      }
    }
    throw error;
  }

  const supersededEntryIds: string[] = [];
  for (const row of toSupersede) {
    await tables
      .offerCosts()
      .where({ cost_entry_id: row.cost_entry_id })
      .update({
        status: 'superseded',
        superseded_by_cost_entry_id: inserted.cost_entry_id,
        updated_at: nowIso,
      });
    supersededEntryIds.push(row.cost_entry_id);
  }

  const closedEntryIds: string[] = [];
  for (const row of toClose) {
    await tables
      .offerCosts()
      .where({ cost_entry_id: row.cost_entry_id })
      .update({
        effective_end: effectiveInterval.startIso,
        updated_at: nowIso,
      });
    closedEntryIds.push(row.cost_entry_id);
  }

  return {
    entry: inserted,
    created: true,
    supersededEntryIds,
    closedEntryIds,
  };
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
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: RecordManualSupplierCostInput
): Promise<RecordSupplierOfferCostResult> {
  const effectiveStartIso = parseIsoTimestampMs(
    input.effectiveStart,
    'effectiveStart'
  ).iso;
  const normalizedUnitCost = normalizeNumeric20_6(input.unitCost, 'unitCost', {
    allowNegative: false,
  });
  const fingerprint =
    input.contentFingerprint?.trim() ||
    `manual:${input.supplierOfferId}:${input.currencyCode}:${input.unit}:${normalizedUnitCost}:${effectiveStartIso}:${input.sourceEvidenceRef.trim()}`;

  return recordSupplierOfferCost(conn, tenant, {
    supplierOfferId: input.supplierOfferId,
    sourceKind: 'manual',
    finality: input.finality ?? 'estimated',
    entryKind: 'unit_cost',
    unit: input.unit,
    currencyCode: input.currencyCode,
    unitCost: normalizedUnitCost,
    effectiveStart: effectiveStartIso,
    effectiveEnd: input.effectiveEnd ?? null,
    effectiveDateBasis: 'source_effective',
    observedAt: input.observedAt ?? new Date().toISOString(),
    sourceEvidenceRef: input.sourceEvidenceRef,
    contentFingerprint: fingerprint,
    attributedBy: input.attributedBy,
    attributionNote: input.attributionNote,
    metadata: input.metadata,
  });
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
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: ListOfferCostEntriesFilter
): Promise<MarketplaceOfferCostRow[]> {
  const query = marketplaceCatalogTables(conn, tenant)
    .offerCosts()
    .where({ supplier_offer_id: filter.supplierOfferId });
  if (filter.sourceKind) {
    query.andWhere({ source_kind: filter.sourceKind });
  }
  if (filter.finality) {
    query.andWhere({ finality: filter.finality });
  }
  if (filter.entryKind) {
    query.andWhere({ entry_kind: filter.entryKind });
  }
  if (filter.currencyCode) {
    query.andWhere({ currency_code: assertIsoCurrencyCode(filter.currencyCode) });
  }
  if (filter.obligationKey) {
    query.andWhere({ obligation_key: filter.obligationKey });
  }
  if (!filter.includeSuperseded) {
    query.andWhere({ status: 'active' });
  }
  return query.orderBy([
    { column: 'effective_start', order: 'asc' },
    { column: 'observed_at', order: 'asc' },
    { column: 'created_at', order: 'asc' },
  ]);
}

export interface ResolveEffectiveOfferCostInput {
  supplierOfferId: string;
  asOf?: Date | string;
  currencyCode?: string;
  unit?: string;
  entryKind?: MarketplaceCostEntryKind | 'any';
  finality?: MarketplaceCostFinality | 'any';
  /** Optional explicit override; defaults to the offer's persisted `cost_authority_policy`. */
  sourceAuthorityOverride?: MarketplaceCostSourceKind | null;
  preferFinalOverEstimated?: boolean;
}

export async function resolveEffectiveOfferCost(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ResolveEffectiveOfferCostInput
): Promise<EffectiveOfferCostResolution<MarketplaceOfferCostRow>> {
  const offer = await getSupplierOffer(conn, tenant, input.supplierOfferId);
  if (!offer) {
    throw new MarketplaceMappingError(
      'offer_not_found',
      `Supplier offer "${input.supplierOfferId}" was not found.`
    );
  }

  const entries = await listOfferCostEntries(conn, tenant, {
    supplierOfferId: input.supplierOfferId,
    includeSuperseded: false,
  });

  const costAuthorityPolicy =
    input.sourceAuthorityOverride !== undefined
      ? input.sourceAuthorityOverride
      : offer.cost_authority_policy;

  return resolveCostCandidatesPure(entries, {
    asOf: input.asOf ?? new Date().toISOString(),
    costAuthorityPolicy,
    currencyCode: input.currencyCode,
    unit: input.unit,
    entryKind: input.entryKind,
    finality: input.finality,
    preferFinalOverEstimated: input.preferFinalOverEstimated ?? true,
  });
}

export interface ProductOfferEffectiveCost {
  readonly offer: MarketplaceSupplierOfferRow;
  readonly resolution: EffectiveOfferCostResolution<MarketplaceOfferCostRow>;
}

export async function resolveEffectiveCostsForProduct(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    serviceId: string;
    asOf?: Date | string;
    currencyCode?: string;
    unit?: string;
    entryKind?: MarketplaceCostEntryKind | 'any';
    preferFinalOverEstimated?: boolean;
  }
): Promise<ProductOfferEffectiveCost[]> {
  const offers = await listSupplierOffersForProduct(conn, tenant, input.serviceId);
  const asOf = input.asOf ?? new Date().toISOString();
  const results: ProductOfferEffectiveCost[] = [];
  for (const offer of offers) {
    const entries = await listOfferCostEntries(conn, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      includeSuperseded: false,
    });
    const resolution = resolveCostCandidatesPure(entries, {
      asOf,
      costAuthorityPolicy: offer.cost_authority_policy,
      currencyCode: input.currencyCode,
      unit: input.unit,
      entryKind: input.entryKind,
      preferFinalOverEstimated: input.preferFinalOverEstimated ?? true,
    });
    results.push({ offer, resolution });
  }
  return results;
}

export interface ObligationCostSummary {
  readonly supplierOfferId: string;
  readonly obligationKey: string | null;
  readonly finalEntries: readonly MarketplaceOfferCostRow[];
  readonly uncoveredEstimatedEntries: readonly MarketplaceOfferCostRow[];
  readonly coveredEstimatedEntries: readonly MarketplaceOfferCostRow[];
  /** Effective entries without double-counting estimates covered by a final statement. */
  readonly effectiveEntries: readonly MarketplaceOfferCostRow[];
  /** Lossless numeric(20, 6) totals grouped distinctly by ISO-4217 currency code. */
  readonly effectiveTotalByCurrency: Readonly<Record<string, string>>;
}

/**
 * Reconcile estimated offer costs and finalized statement charges for an offer
 * and optional obligation/period without double-counting covered estimates.
 */
export async function summarizeObligationCosts(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    supplierOfferId: string;
    obligationKey?: string;
    periodStart?: Date | string;
    periodEnd?: Date | string;
  }
): Promise<ObligationCostSummary> {
  let periodStartMs: number | null = null;
  let periodEndMs: number | null = null;
  if (input.periodStart != null || input.periodEnd != null) {
    if (input.periodStart == null || input.periodEnd == null) {
      throw new MarketplaceMappingError(
        'invalid_interval',
        'Both periodStart and periodEnd must be provided together.'
      );
    }
    const interval = assertHalfOpenInterval(
      input.periodStart,
      input.periodEnd,
      'periodStart',
      'periodEnd'
    );
    periodStartMs = interval.startMs;
    periodEndMs = interval.endMs;
  }

  const allEntries = await listOfferCostEntries(conn, tenant, {
    supplierOfferId: input.supplierOfferId,
    obligationKey: input.obligationKey,
    includeSuperseded: false,
  });

  const matchingEntries = allEntries.filter((entry) => {
    if (periodStartMs === null || periodEndMs === null) return true;
    const startMs = new Date(
      entry.statement_period_start ?? entry.effective_start
    ).getTime();
    const endRaw = entry.statement_period_end ?? entry.effective_end;
    const endMs = endRaw != null ? new Date(endRaw).getTime() : Number.POSITIVE_INFINITY;
    return startMs < periodEndMs && endMs > periodStartMs;
  });

  const finalEntries = matchingEntries.filter((e) => e.finality === 'final');
  const estimatedEntries = matchingEntries.filter((e) => e.finality === 'estimated');

  const coveredEstimatedEntries: MarketplaceOfferCostRow[] = [];
  const uncoveredEstimatedEntries: MarketplaceOfferCostRow[] = [];

  for (const estimate of estimatedEntries) {
    const estStart = new Date(
      estimate.statement_period_start ?? estimate.effective_start
    ).getTime();
    const estEndRaw = estimate.statement_period_end ?? estimate.effective_end;
    const estEnd = estEndRaw != null ? new Date(estEndRaw).getTime() : Number.POSITIVE_INFINITY;

    const isCovered = finalEntries.some((fin) => {
      if (fin.currency_code !== estimate.currency_code) return false;
      if (
        estimate.obligation_key &&
        fin.obligation_key &&
        estimate.obligation_key === fin.obligation_key
      ) {
        return true;
      }
      const finStart = new Date(
        fin.statement_period_start ?? fin.effective_start
      ).getTime();
      const finEndRaw = fin.statement_period_end ?? fin.effective_end;
      const finEnd = finEndRaw != null ? new Date(finEndRaw).getTime() : Number.POSITIVE_INFINITY;
      return finStart < estEnd && finEnd > estStart;
    });

    if (isCovered) {
      coveredEstimatedEntries.push(estimate);
    } else {
      uncoveredEstimatedEntries.push(estimate);
    }
  }

  const effectiveEntries = [...finalEntries, ...uncoveredEstimatedEntries];
  const sums = new Map<string, bigint>();
  for (const entry of effectiveEntries) {
    const amount = entry.total_amount ?? entry.unit_cost;
    if (amount === null) continue;
    const prev = sums.get(entry.currency_code) ?? 0n;
    sums.set(entry.currency_code, prev + decimal6ToScaledBigInt(amount));
  }

  const effectiveTotalByCurrency: Record<string, string> = {};
  for (const [currency, scaled] of Array.from(sums.entries()).sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    effectiveTotalByCurrency[currency] = scaledBigIntToDecimal6(scaled);
  }

  return {
    supplierOfferId: input.supplierOfferId,
    obligationKey: input.obligationKey ?? null,
    finalEntries,
    uncoveredEstimatedEntries,
    coveredEstimatedEntries,
    effectiveEntries,
    effectiveTotalByCurrency,
  };
}

// ── F012: Independent Account, Subscription & Pool Mappings ──────────────────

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
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: UpsertAccountMappingInput
): Promise<MarketplaceAccountMappingRow> {
  const accountScope = assertNonEmptyString(input.accountScope, 'accountScope');
  const providerNamespace = assertNonEmptyString(
    input.providerNamespace,
    'providerNamespace'
  );

  if (input.scopeKind === 'client' && !input.clientId) {
    throw new MarketplaceMappingError(
      'invalid_mapping_state',
      'clientId is required when scopeKind is "client".'
    );
  }
  if (input.scopeKind !== 'client' && input.clientId) {
    throw new MarketplaceMappingError(
      'invalid_mapping_state',
      `clientId must be null when scopeKind is "${input.scopeKind}".`
    );
  }

  const mappingStatus: MarketplaceMappingStatus =
    input.mappingStatus ?? (input.scopeKind === 'unassigned' ? 'unmapped' : 'mapped');

  if (mappingStatus === 'mapped' && input.scopeKind === 'unassigned') {
    throw new MarketplaceMappingError(
      'invalid_mapping_state',
      'scopeKind must be "client" or "shared_pool" when mappingStatus is "mapped".'
    );
  }
  if (
    (mappingStatus === 'unmapped' || mappingStatus === 'ambiguous') &&
    input.scopeKind !== 'unassigned'
  ) {
    throw new MarketplaceMappingError(
      'invalid_mapping_state',
      `scopeKind must be "unassigned" when mappingStatus is "${mappingStatus}".`
    );
  }

  if (input.clientId) {
    await assertTenantClientExists(conn, tenant, input.clientId);
  }

  const nowIso = new Date().toISOString();
  const resolvedAtIso =
    input.resolvedAt != null
      ? parseIsoTimestampMs(input.resolvedAt, 'resolvedAt').iso
      : mappingStatus === 'mapped' && input.resolvedBy
        ? nowIso
        : null;

  const tables = marketplaceCatalogTables(conn, tenant);
  const existing = await tables
    .accountMappings()
    .where({
      connection_id: input.connectionId,
      account_scope: accountScope,
      provider_namespace: providerNamespace,
    })
    .first();

  if (existing) {
    const [updated] = await tables
      .accountMappings()
      .where({ account_mapping_id: existing.account_mapping_id })
      .update({
        scope_kind: input.scopeKind,
        client_id: input.clientId ?? null,
        vendor_id: input.vendorId !== undefined ? input.vendorId : existing.vendor_id,
        mapping_status: mappingStatus,
        resolved_by:
          input.resolvedBy !== undefined ? input.resolvedBy : existing.resolved_by,
        resolved_at:
          input.resolvedAt !== undefined || resolvedAtIso !== null
            ? resolvedAtIso
            : existing.resolved_at,
        resolution_note:
          input.resolutionNote !== undefined
            ? input.resolutionNote
            : existing.resolution_note,
        metadata: JSON.stringify(
          input.metadata !== undefined ? input.metadata : existing.metadata
        ) as unknown as Record<string, unknown>,
        updated_at: nowIso,
      })
      .returning('*');
    return updated;
  }

  const [created] = await tables
    .accountMappings()
    .insert({
      tenant,
      ...(input.accountMappingId ? { account_mapping_id: input.accountMappingId } : {}),
      connection_id: input.connectionId,
      account_scope: accountScope,
      provider_namespace: providerNamespace,
      scope_kind: input.scopeKind,
      client_id: input.clientId ?? null,
      vendor_id: input.vendorId ?? null,
      mapping_status: mappingStatus,
      resolved_by: input.resolvedBy ?? null,
      resolved_at: resolvedAtIso,
      resolution_note: input.resolutionNote ?? null,
      metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .returning('*');
  return created;
}

export async function getAccountMapping(
  conn: Knex | Knex.Transaction,
  tenant: string,
  lookup: {
    connectionId: string;
    accountScope: string;
    providerNamespace: string;
  }
): Promise<MarketplaceAccountMappingRow | null> {
  const row = await marketplaceCatalogTables(conn, tenant)
    .accountMappings()
    .where({
      connection_id: lookup.connectionId,
      account_scope: lookup.accountScope,
      provider_namespace: lookup.providerNamespace,
    })
    .first();
  return row ?? null;
}

export async function listAccountMappings(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: {
    connectionId?: string;
    clientId?: string;
    scopeKind?: MarketplaceAccountScopeKind;
    mappingStatus?: MarketplaceMappingStatus;
  } = {}
): Promise<MarketplaceAccountMappingRow[]> {
  const query = marketplaceCatalogTables(conn, tenant).accountMappings();
  if (filter.connectionId) query.andWhere({ connection_id: filter.connectionId });
  if (filter.clientId) query.andWhere({ client_id: filter.clientId });
  if (filter.scopeKind) query.andWhere({ scope_kind: filter.scopeKind });
  if (filter.mappingStatus) query.andWhere({ mapping_status: filter.mappingStatus });
  return query.orderBy([
    { column: 'account_scope', order: 'asc' },
    { column: 'provider_namespace', order: 'asc' },
  ]);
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
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: UpsertSubscriptionMappingInput
): Promise<MarketplaceSubjectMappingRow> {
  await assertExternalIdentityFamily(
    conn,
    tenant,
    input.connectionId,
    input.externalIdentityId,
    'subscription_term'
  );

  let serviceId = input.serviceId ?? null;
  const supplierOfferId = input.supplierOfferId ?? null;

  if (supplierOfferId) {
    const offer = await getSupplierOffer(conn, tenant, supplierOfferId);
    if (!offer) {
      throw new MarketplaceMappingError(
        'offer_not_found',
        `Supplier offer "${supplierOfferId}" was not found.`
      );
    }
    if (serviceId && offer.service_id && offer.service_id !== serviceId) {
      throw new MarketplaceMappingError(
        'invalid_mapping_state',
        `Subscription serviceId "${serviceId}" conflicts with supplier offer's mapped service_id "${offer.service_id}".`
      );
    }
    if (!serviceId && offer.service_id) {
      serviceId = offer.service_id;
    }
  }

  if (serviceId) {
    await assertCanonicalCatalogProduct(conn, tenant, serviceId);
  }

  const mappingStatus: MarketplaceMappingStatus =
    input.mappingStatus ?? (serviceId || supplierOfferId ? 'mapped' : 'unmapped');

  return upsertSubjectMappingInternal(conn, tenant, {
    subjectMappingId: input.subjectMappingId,
    connectionId: input.connectionId,
    externalIdentityId: input.externalIdentityId,
    subjectFamily: 'subscription_term',
    serviceId,
    supplierOfferId,
    unitOfMeasure: input.unitOfMeasure ?? null,
    billingTerm: input.billingTerm ?? null,
    commitmentTerm: input.commitmentTerm ?? null,
    mappingStatus,
    resolvedBy: input.resolvedBy ?? null,
    resolvedAt: input.resolvedAt ?? null,
    resolutionNote: input.resolutionNote ?? null,
    metadata: input.metadata,
  });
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
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: UpsertPoolMappingInput
): Promise<MarketplaceSubjectMappingRow> {
  await assertExternalIdentityFamily(
    conn,
    tenant,
    input.connectionId,
    input.externalIdentityId,
    'pool'
  );

  const serviceId = input.serviceId ?? null;
  if (serviceId) {
    await assertCanonicalCatalogProduct(conn, tenant, serviceId);
  }

  const mappingStatus: MarketplaceMappingStatus =
    input.mappingStatus ?? (serviceId ? 'mapped' : 'unmapped');

  return upsertSubjectMappingInternal(conn, tenant, {
    subjectMappingId: input.subjectMappingId,
    connectionId: input.connectionId,
    externalIdentityId: input.externalIdentityId,
    subjectFamily: 'pool',
    serviceId,
    supplierOfferId: null,
    unitOfMeasure: input.unitOfMeasure ?? null,
    billingTerm: input.billingTerm ?? null,
    commitmentTerm: input.commitmentTerm ?? null,
    mappingStatus,
    resolvedBy: input.resolvedBy ?? null,
    resolvedAt: input.resolvedAt ?? null,
    resolutionNote: input.resolutionNote ?? null,
    metadata: input.metadata,
  });
}

async function upsertSubjectMappingInternal(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    subjectMappingId?: string;
    connectionId: string;
    externalIdentityId: string;
    subjectFamily: MarketplaceSubjectMappingFamily;
    serviceId: string | null;
    supplierOfferId: string | null;
    unitOfMeasure: string | null;
    billingTerm: string | null;
    commitmentTerm: string | null;
    mappingStatus: MarketplaceMappingStatus;
    resolvedBy: string | null;
    resolvedAt: Date | string | null;
    resolutionNote: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<MarketplaceSubjectMappingRow> {
  if (input.mappingStatus === 'mapped' && !input.serviceId && !input.supplierOfferId) {
    throw new MarketplaceMappingError(
      'invalid_mapping_state',
      'Mapped subject requires serviceId or supplierOfferId.'
    );
  }
  if (
    (input.mappingStatus === 'unmapped' || input.mappingStatus === 'ambiguous') &&
    (input.serviceId || input.supplierOfferId)
  ) {
    throw new MarketplaceMappingError(
      'invalid_mapping_state',
      `Subject with status "${input.mappingStatus}" cannot set serviceId or supplierOfferId.`
    );
  }

  const nowIso = new Date().toISOString();
  const resolvedAtIso =
    input.resolvedAt != null
      ? parseIsoTimestampMs(input.resolvedAt, 'resolvedAt').iso
      : input.mappingStatus === 'mapped' && input.resolvedBy
        ? nowIso
        : null;

  const tables = marketplaceCatalogTables(conn, tenant);
  const existing = await tables
    .subjectMappings()
    .where({
      connection_id: input.connectionId,
      external_identity_id: input.externalIdentityId,
    })
    .first();

  if (existing) {
    const [updated] = await tables
      .subjectMappings()
      .where({ subject_mapping_id: existing.subject_mapping_id })
      .update({
        service_id: input.serviceId,
        supplier_offer_id: input.supplierOfferId,
        unit_of_measure: input.unitOfMeasure?.trim() || existing.unit_of_measure,
        billing_term: input.billingTerm?.trim() || existing.billing_term,
        commitment_term: input.commitmentTerm?.trim() || existing.commitment_term,
        mapping_status: input.mappingStatus,
        resolved_by: input.resolvedBy ?? existing.resolved_by,
        resolved_at: resolvedAtIso ?? existing.resolved_at,
        resolution_note: input.resolutionNote ?? existing.resolution_note,
        metadata: JSON.stringify(
          input.metadata !== undefined ? input.metadata : existing.metadata
        ) as unknown as Record<string, unknown>,
        updated_at: nowIso,
      })
      .returning('*');
    return updated;
  }

  const [created] = await tables
    .subjectMappings()
    .insert({
      tenant,
      ...(input.subjectMappingId ? { subject_mapping_id: input.subjectMappingId } : {}),
      connection_id: input.connectionId,
      external_identity_id: input.externalIdentityId,
      subject_family: input.subjectFamily,
      service_id: input.serviceId,
      supplier_offer_id: input.supplierOfferId,
      unit_of_measure: input.unitOfMeasure?.trim() || null,
      billing_term: input.billingTerm?.trim() || null,
      commitment_term: input.commitmentTerm?.trim() || null,
      mapping_status: input.mappingStatus,
      resolved_by: input.resolvedBy,
      resolved_at: resolvedAtIso,
      resolution_note: input.resolutionNote,
      metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .returning('*');
  return created;
}

export async function getSubjectMapping(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  externalIdentityId: string
): Promise<MarketplaceSubjectMappingRow | null> {
  const row = await marketplaceCatalogTables(conn, tenant)
    .subjectMappings()
    .where({ connection_id: connectionId, external_identity_id: externalIdentityId })
    .first();
  return row ?? null;
}

export async function listSubjectMappings(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: {
    subjectFamily?: MarketplaceSubjectMappingFamily;
    connectionId?: string;
    serviceId?: string;
    supplierOfferId?: string;
    mappingStatus?: MarketplaceMappingStatus;
  } = {}
): Promise<MarketplaceSubjectMappingRow[]> {
  const query = marketplaceCatalogTables(conn, tenant).subjectMappings();
  if (filter.subjectFamily) query.andWhere({ subject_family: filter.subjectFamily });
  if (filter.connectionId) query.andWhere({ connection_id: filter.connectionId });
  if (filter.serviceId) query.andWhere({ service_id: filter.serviceId });
  if (filter.supplierOfferId) query.andWhere({ supplier_offer_id: filter.supplierOfferId });
  if (filter.mappingStatus) query.andWhere({ mapping_status: filter.mappingStatus });
  return query.orderBy('created_at', 'asc');
}

// ── F012: Unmapped & Ambiguous Review Queue, Auto-Match & Replay ─────────────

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
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: RecordMappingReviewInput
): Promise<MarketplaceMappingReviewRow> {
  const subjectKey = assertNonEmptyString(input.subjectKey, 'subjectKey');
  const reasonCode = assertNonEmptyString(input.reasonCode, 'reasonCode');
  const reasonDetail = assertNonEmptyString(input.reasonDetail, 'reasonDetail');
  const seenAtIso =
    input.seenAt != null
      ? parseIsoTimestampMs(input.seenAt, 'seenAt').iso
      : new Date().toISOString();
  const candidates = [...(input.candidates ?? [])];
  const candidateIds = Array.from(new Set(candidates.map((c) => c.targetId))).sort();
  const incomingRefs = mergeUniqueStrings([], input.retainedEvidenceRefs ?? []);

  const tables = marketplaceCatalogTables(conn, tenant);
  const existing = await tables
    .mappingReviews()
    .where({ subject_kind: input.subjectKind, subject_key: subjectKey })
    .first();

  if (existing) {
    const mergedRefs = mergeUniqueStrings(
      asStringArray(existing.retained_evidence_refs),
      incomingRefs
    );
    const [updated] = await tables
      .mappingReviews()
      .where({ review_id: existing.review_id })
      .update({
        review_status: input.reviewStatus,
        connection_id:
          input.connectionId !== undefined ? input.connectionId : existing.connection_id,
        external_identity_id:
          input.externalIdentityId !== undefined
            ? input.externalIdentityId
            : existing.external_identity_id,
        supplier_offer_id:
          input.supplierOfferId !== undefined
            ? input.supplierOfferId
            : existing.supplier_offer_id,
        account_mapping_id:
          input.accountMappingId !== undefined
            ? input.accountMappingId
            : existing.account_mapping_id,
        subject_mapping_id:
          input.subjectMappingId !== undefined
            ? input.subjectMappingId
            : existing.subject_mapping_id,
        account_scope: input.accountScope ?? existing.account_scope,
        provider_namespace: input.providerNamespace ?? existing.provider_namespace,
        external_id: input.externalId ?? existing.external_id,
        external_sku: input.externalSku ?? existing.external_sku,
        display_name: input.displayName ?? existing.display_name,
        reason_code: reasonCode,
        reason_detail: reasonDetail,
        candidate_ids: JSON.stringify(candidateIds) as unknown as string[],
        candidates: JSON.stringify(candidates) as unknown as MarketplaceMappingCandidate[],
        retained_evidence_refs: JSON.stringify(mergedRefs) as unknown as string[],
        occurrence_count: existing.occurrence_count + 1,
        last_seen_at: seenAtIso,
        resolved_target_kind: null,
        resolved_target_id: null,
        resolved_by: null,
        resolved_at: null,
        resolution_note: null,
        metadata: JSON.stringify(
          input.metadata !== undefined ? input.metadata : existing.metadata
        ) as unknown as Record<string, unknown>,
        updated_at: seenAtIso,
      })
      .returning('*');
    return updated;
  }

  const [created] = await tables
    .mappingReviews()
    .insert({
      tenant,
      subject_kind: input.subjectKind,
      subject_key: subjectKey,
      review_status: input.reviewStatus,
      connection_id: input.connectionId ?? null,
      external_identity_id: input.externalIdentityId ?? null,
      supplier_offer_id: input.supplierOfferId ?? null,
      account_mapping_id: input.accountMappingId ?? null,
      subject_mapping_id: input.subjectMappingId ?? null,
      account_scope: input.accountScope ?? null,
      provider_namespace: input.providerNamespace ?? null,
      external_id: input.externalId ?? null,
      external_sku: input.externalSku ?? null,
      display_name: input.displayName ?? null,
      reason_code: reasonCode,
      reason_detail: reasonDetail,
      candidate_ids: JSON.stringify(candidateIds) as unknown as string[],
      candidates: JSON.stringify(candidates) as unknown as MarketplaceMappingCandidate[],
      retained_evidence_refs: JSON.stringify(incomingRefs) as unknown as string[],
      occurrence_count: 1,
      first_seen_at: seenAtIso,
      last_seen_at: seenAtIso,
      metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
      created_at: seenAtIso,
      updated_at: seenAtIso,
    })
    .returning('*');
  return created;
}

export async function getMappingReview(
  conn: Knex | Knex.Transaction,
  tenant: string,
  reviewId: string
): Promise<MarketplaceMappingReviewRow | null> {
  const row = await marketplaceCatalogTables(conn, tenant)
    .mappingReviews()
    .where({ review_id: reviewId })
    .first();
  return row ?? null;
}

export async function listMappingReviews(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: {
    reviewStatus?: MarketplaceReviewStatus | readonly MarketplaceReviewStatus[];
    subjectKind?: MarketplaceReviewSubjectKind;
    connectionId?: string;
    externalSku?: string;
  } = {}
): Promise<MarketplaceMappingReviewRow[]> {
  const query = marketplaceCatalogTables(conn, tenant).mappingReviews();
  if (filter.reviewStatus) {
    if (typeof filter.reviewStatus === 'string') {
      query.andWhere({ review_status: filter.reviewStatus });
    } else {
      query.whereIn('review_status', [...filter.reviewStatus]);
    }
  }
  if (filter.subjectKind) {
    query.andWhere({ subject_kind: filter.subjectKind });
  }
  if (filter.connectionId) {
    query.andWhere({ connection_id: filter.connectionId });
  }
  if (filter.externalSku) {
    query.andWhere({ external_sku: filter.externalSku });
  }
  return query.orderBy([
    { column: 'last_seen_at', order: 'desc' },
    { column: 'review_id', order: 'asc' },
  ]);
}

async function findProductCandidatesForMatch(
  conn: Knex | Knex.Transaction,
  tenant: string,
  criteria: {
    sku?: string | null;
    name?: string | null;
    explicitCandidates?: readonly MarketplaceMappingCandidate[];
  }
): Promise<MarketplaceMappingCandidate[]> {
  if (criteria.explicitCandidates) {
    return [...criteria.explicitCandidates];
  }

  const candidates: MarketplaceMappingCandidate[] = [];
  const trimmedSku = criteria.sku?.trim();
  if (trimmedSku) {
    const skuRows = await tenantDb(conn, tenant)
      .table('service_catalog')
      .where({ item_kind: 'product' })
      .whereRaw('lower(btrim(sku)) = lower(?)', [trimmedSku])
      .select('service_id', 'service_name', 'sku')
      .orderBy('service_id', 'asc');
    for (const row of skuRows) {
      candidates.push({
        targetId: row.service_id,
        targetKind: 'product',
        label: row.service_name,
        matchedOn: 'sku',
      });
    }
  }

  // Only fall back to name matching when SKU produced zero matches.
  if (candidates.length === 0 && criteria.name?.trim()) {
    const nameRows = await tenantDb(conn, tenant)
      .table('service_catalog')
      .where({ item_kind: 'product' })
      .whereRaw('lower(btrim(service_name)) = lower(?)', [criteria.name.trim()])
      .select('service_id', 'service_name', 'sku')
      .orderBy('service_id', 'asc');
    for (const row of nameRows) {
      candidates.push({
        targetId: row.service_id,
        targetKind: 'product',
        label: row.service_name,
        matchedOn: 'service_name',
      });
    }
  }

  return candidates;
}

async function resolveOpenMappingReviewOnAutoMatch(
  tables: MarketplaceCatalogTableAccessors,
  input: {
    subjectKind: MarketplaceReviewSubjectKind;
    subjectKey: string;
    targetKind: MarketplaceResolvedTargetKind;
    targetId: string;
    actor: string;
    nowIso: string;
    resolutionNote: string;
  }
): Promise<MarketplaceMappingReviewRow | null> {
  const existingReview = await tables
    .mappingReviews()
    .where({ subject_kind: input.subjectKind, subject_key: input.subjectKey })
    .first();
  if (!existingReview || existingReview.review_status === 'resolved') {
    return null;
  }
  const [row] = await tables
    .mappingReviews()
    .where({ review_id: existingReview.review_id })
    .update({
      review_status: 'resolved',
      resolved_target_kind: input.targetKind,
      resolved_target_id: input.targetId,
      resolved_by: input.actor,
      resolved_at: input.nowIso,
      resolution_note: input.resolutionNote,
      updated_at: input.nowIso,
    })
    .returning('*');
  return row ?? null;
}

export interface AutoMatchOfferResult {
  readonly outcome: 'mapped' | 'unmapped' | 'ambiguous';
  readonly offer: MarketplaceSupplierOfferRow;
  readonly review: MarketplaceMappingReviewRow | null;
  readonly candidates: readonly MarketplaceMappingCandidate[];
}

/**
 * Attempt to match a supplier offer to an existing canonical Alga product.
 *   - 0 matches -> retains offer as `unmapped` + records review item (never creates a product)
 *   - >1 matches -> retains offer as `ambiguous` + records review item with candidate IDs
 *   - 1 match -> maps offer to the product with provenance
 */
export async function autoMatchOfferToProduct(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    supplierOfferId: string;
    matchSku?: string | null;
    matchName?: string | null;
    explicitCandidates?: readonly MarketplaceMappingCandidate[];
    retainedEvidenceRefs?: readonly string[];
    actor?: string;
  }
): Promise<AutoMatchOfferResult> {
  const offer = await getSupplierOffer(conn, tenant, input.supplierOfferId);
  if (!offer) {
    throw new MarketplaceMappingError(
      'offer_not_found',
      `Supplier offer "${input.supplierOfferId}" was not found.`
    );
  }

  const rawCandidates = await findProductCandidatesForMatch(conn, tenant, {
    sku: input.matchSku ?? offer.vendor_sku,
    name: input.matchName ?? offer.offer_name,
    explicitCandidates: input.explicitCandidates,
  });

  const evaluation = evaluateCandidateMatchesPure(rawCandidates);
  const nowIso = new Date().toISOString();
  const tables = marketplaceCatalogTables(conn, tenant);

  if (evaluation.outcome === 'mapped' && evaluation.matchedTargetId) {
    const mappedOffer = await mapSupplierOfferToProduct(conn, tenant, {
      supplierOfferId: offer.supplier_offer_id,
      serviceId: evaluation.matchedTargetId,
      resolvedBy: input.actor ?? 'auto_match',
      resolutionNote: `Unambiguous product match (${evaluation.candidates[0]?.matchedOn ?? 'candidate'}).`,
      resolvedAt: nowIso,
    });

    const updatedReview = await resolveOpenMappingReviewOnAutoMatch(tables, {
      subjectKind: 'offer',
      subjectKey: offer.offer_key,
      targetKind: 'product',
      targetId: evaluation.matchedTargetId,
      actor: input.actor ?? 'auto_match',
      nowIso,
      resolutionNote: 'Resolved automatically via unambiguous product match.',
    });

    return {
      outcome: 'mapped',
      offer: mappedOffer,
      review: updatedReview,
      candidates: evaluation.candidates,
    };
  }

  const unresolvedStatus: 'unmapped' | 'ambiguous' =
    evaluation.outcome === 'ambiguous' ? 'ambiguous' : 'unmapped';

  const [updatedOffer] = await tables
    .supplierOffers()
    .where({ supplier_offer_id: offer.supplier_offer_id })
    .update({
      service_id: null,
      mapping_status: unresolvedStatus,
      resolved_by: null,
      resolved_at: null,
      resolution_note: null,
      updated_at: nowIso,
    })
    .returning('*');

  const review = await recordMappingReview(conn, tenant, {
    subjectKind: 'offer',
    subjectKey: offer.offer_key,
    reviewStatus: unresolvedStatus,
    connectionId: offer.connection_id,
    externalIdentityId: offer.external_identity_id,
    supplierOfferId: offer.supplier_offer_id,
    accountScope: offer.account_scope,
    providerNamespace: offer.provider_namespace,
    externalSku: input.matchSku ?? offer.vendor_sku,
    displayName: offer.offer_name,
    reasonCode:
      unresolvedStatus === 'unmapped'
        ? 'no_product_match'
        : 'multiple_product_matches',
    reasonDetail:
      unresolvedStatus === 'unmapped'
        ? `No canonical Alga product matched SKU "${input.matchSku ?? offer.vendor_sku ?? ''}" or offer "${offer.offer_name}".`
        : `Multiple canonical Alga products (${evaluation.candidates.length}) matched offer "${offer.offer_name}"; operator decision required.`,
    candidates: evaluation.candidates,
    retainedEvidenceRefs: input.retainedEvidenceRefs,
    seenAt: nowIso,
  });

  return {
    outcome: unresolvedStatus,
    offer: updatedOffer,
    review,
    candidates: evaluation.candidates,
  };
}

export interface AutoMatchSubjectResult {
  readonly outcome: 'mapped' | 'unmapped' | 'ambiguous';
  readonly mapping: MarketplaceSubjectMappingRow;
  readonly review: MarketplaceMappingReviewRow | null;
  readonly candidates: readonly MarketplaceMappingCandidate[];
}

/**
 * Auto-match a procurement subscription (`subscription_term`) or consumption
 * pool (`pool`) external identity to a canonical Alga product.
 */
export async function autoMatchSubjectToProduct(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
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
  const identity = await assertExternalIdentityFamily(
    conn,
    tenant,
    input.connectionId,
    input.externalIdentityId,
    input.subjectFamily
  );

  const rawCandidates = await findProductCandidatesForMatch(conn, tenant, {
    sku: input.matchSku,
    name: input.matchName ?? identity.display_name,
    explicitCandidates: input.explicitCandidates,
  });
  const evaluation = evaluateCandidateMatchesPure(rawCandidates);
  const nowIso = new Date().toISOString();
  const subjectKey = `${input.subjectFamily}:${input.connectionId}:${input.externalIdentityId}`;

  if (evaluation.outcome === 'mapped' && evaluation.matchedTargetId) {
    const mapping =
      input.subjectFamily === 'subscription_term'
        ? await upsertSubscriptionMapping(conn, tenant, {
            connectionId: input.connectionId,
            externalIdentityId: input.externalIdentityId,
            serviceId: evaluation.matchedTargetId,
            unitOfMeasure: input.unitOfMeasure,
            billingTerm: input.billingTerm,
            commitmentTerm: input.commitmentTerm,
            mappingStatus: 'mapped',
            resolvedBy: input.actor ?? 'auto_match',
            resolvedAt: nowIso,
            resolutionNote: 'Unambiguous product match.',
          })
        : await upsertPoolMapping(conn, tenant, {
            connectionId: input.connectionId,
            externalIdentityId: input.externalIdentityId,
            serviceId: evaluation.matchedTargetId,
            unitOfMeasure: input.unitOfMeasure,
            billingTerm: input.billingTerm,
            commitmentTerm: input.commitmentTerm,
            mappingStatus: 'mapped',
            resolvedBy: input.actor ?? 'auto_match',
            resolvedAt: nowIso,
            resolutionNote: 'Unambiguous product match.',
          });

    const updatedReview = await resolveOpenMappingReviewOnAutoMatch(
      marketplaceCatalogTables(conn, tenant),
      {
        subjectKind: input.subjectFamily,
        subjectKey,
        targetKind: 'product',
        targetId: evaluation.matchedTargetId,
        actor: input.actor ?? 'auto_match',
        nowIso,
        resolutionNote: 'Resolved automatically via unambiguous product match.',
      }
    );

    return {
      outcome: 'mapped',
      mapping,
      review: updatedReview,
      candidates: evaluation.candidates,
    };
  }

  const unresolvedStatus: 'unmapped' | 'ambiguous' =
    evaluation.outcome === 'ambiguous' ? 'ambiguous' : 'unmapped';

  const mapping =
    input.subjectFamily === 'subscription_term'
      ? await upsertSubscriptionMapping(conn, tenant, {
          connectionId: input.connectionId,
          externalIdentityId: input.externalIdentityId,
          serviceId: null,
          supplierOfferId: null,
          unitOfMeasure: input.unitOfMeasure,
          billingTerm: input.billingTerm,
          commitmentTerm: input.commitmentTerm,
          mappingStatus: unresolvedStatus,
        })
      : await upsertPoolMapping(conn, tenant, {
          connectionId: input.connectionId,
          externalIdentityId: input.externalIdentityId,
          serviceId: null,
          unitOfMeasure: input.unitOfMeasure,
          billingTerm: input.billingTerm,
          commitmentTerm: input.commitmentTerm,
          mappingStatus: unresolvedStatus,
        });

  const review = await recordMappingReview(conn, tenant, {
    subjectKind: input.subjectFamily,
    subjectKey,
    reviewStatus: unresolvedStatus,
    connectionId: input.connectionId,
    externalIdentityId: input.externalIdentityId,
    subjectMappingId: mapping.subject_mapping_id,
    accountScope: identity.account_scope,
    providerNamespace: identity.provider_namespace,
    externalId: identity.external_id,
    externalSku: input.matchSku ?? null,
    displayName: identity.display_name,
    reasonCode:
      unresolvedStatus === 'unmapped'
        ? 'no_product_match'
        : 'multiple_product_matches',
    reasonDetail:
      unresolvedStatus === 'unmapped'
        ? `No canonical Alga product matched ${input.subjectFamily} "${identity.external_id}".`
        : `Multiple canonical Alga products (${evaluation.candidates.length}) matched ${input.subjectFamily} "${identity.external_id}"; operator decision required.`,
    candidates: evaluation.candidates,
    retainedEvidenceRefs: input.retainedEvidenceRefs,
    seenAt: nowIso,
  });

  return {
    outcome: unresolvedStatus,
    mapping,
    review,
    candidates: evaluation.candidates,
  };
}

export interface AutoMatchAccountResult {
  readonly outcome: 'mapped' | 'unmapped' | 'ambiguous';
  readonly mapping: MarketplaceAccountMappingRow;
  readonly review: MarketplaceMappingReviewRow | null;
  readonly candidates: readonly MarketplaceMappingCandidate[];
}

export async function autoMatchAccountToClient(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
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
  let rawCandidates: MarketplaceMappingCandidate[];
  if (input.explicitCandidates) {
    rawCandidates = [...input.explicitCandidates];
  } else {
    rawCandidates = [];
    if (input.matchEntraTenantId?.trim()) {
      const rows = await tenantDb(conn, tenant)
        .table('clients')
        .where({ entra_tenant_id: input.matchEntraTenantId.trim() })
        .select('client_id', 'client_name')
        .orderBy('client_id', 'asc');
      for (const row of rows) {
        rawCandidates.push({
          targetId: row.client_id,
          targetKind: 'client',
          label: row.client_name,
          matchedOn: 'entra_tenant_id',
        });
      }
    }
    if (rawCandidates.length === 0 && input.matchClientName?.trim()) {
      const rows = await tenantDb(conn, tenant)
        .table('clients')
        .whereRaw('lower(btrim(client_name)) = lower(?)', [input.matchClientName.trim()])
        .select('client_id', 'client_name')
        .orderBy('client_id', 'asc');
      for (const row of rows) {
        rawCandidates.push({
          targetId: row.client_id,
          targetKind: 'client',
          label: row.client_name,
          matchedOn: 'client_name',
        });
      }
    }
  }

  const evaluation = evaluateCandidateMatchesPure(rawCandidates);
  const nowIso = new Date().toISOString();
  const subjectKey = `account:${input.connectionId}:${input.accountScope}:${input.providerNamespace}`;

  if (evaluation.outcome === 'mapped' && evaluation.matchedTargetId) {
    const mapping = await upsertAccountMapping(conn, tenant, {
      connectionId: input.connectionId,
      accountScope: input.accountScope,
      providerNamespace: input.providerNamespace,
      scopeKind: 'client',
      clientId: evaluation.matchedTargetId,
      vendorId: input.vendorId,
      mappingStatus: 'mapped',
      resolvedBy: input.actor ?? 'auto_match',
      resolvedAt: nowIso,
      resolutionNote: 'Unambiguous client match.',
    });

    const updatedReview = await resolveOpenMappingReviewOnAutoMatch(
      marketplaceCatalogTables(conn, tenant),
      {
        subjectKind: 'account',
        subjectKey,
        targetKind: 'client',
        targetId: evaluation.matchedTargetId,
        actor: input.actor ?? 'auto_match',
        nowIso,
        resolutionNote: 'Resolved automatically via unambiguous client match.',
      }
    );

    return {
      outcome: 'mapped',
      mapping,
      review: updatedReview,
      candidates: evaluation.candidates,
    };
  }

  const unresolvedStatus: 'unmapped' | 'ambiguous' =
    evaluation.outcome === 'ambiguous' ? 'ambiguous' : 'unmapped';

  const mapping = await upsertAccountMapping(conn, tenant, {
    connectionId: input.connectionId,
    accountScope: input.accountScope,
    providerNamespace: input.providerNamespace,
    scopeKind: 'unassigned',
    clientId: null,
    vendorId: input.vendorId,
    mappingStatus: unresolvedStatus,
  });

  const review = await recordMappingReview(conn, tenant, {
    subjectKind: 'account',
    subjectKey,
    reviewStatus: unresolvedStatus,
    connectionId: input.connectionId,
    accountMappingId: mapping.account_mapping_id,
    accountScope: input.accountScope,
    providerNamespace: input.providerNamespace,
    displayName: input.matchClientName ?? input.accountScope,
    reasonCode:
      unresolvedStatus === 'unmapped'
        ? 'no_client_match'
        : 'multiple_client_matches',
    reasonDetail:
      unresolvedStatus === 'unmapped'
        ? `No Alga client matched supplier account "${input.accountScope}".`
        : `Multiple Alga clients (${evaluation.candidates.length}) matched supplier account "${input.accountScope}"; operator decision required.`,
    candidates: evaluation.candidates,
    retainedEvidenceRefs: input.retainedEvidenceRefs,
    seenAt: nowIso,
  });

  return {
    outcome: unresolvedStatus,
    mapping,
    review,
    candidates: evaluation.candidates,
  };
}

export interface ResolveMappingReviewInput {
  reviewId: string;
  targetKind: MarketplaceResolvedTargetKind;
  /** Target service_id / supplier_offer_id / client_id; null when targetKind is 'shared_pool'. */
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

/**
 * Apply an explicit operator mapping/resolution decision to an unmapped or
 * ambiguous review record and update the underlying offer, account,
 * subscription, or pool mapping atomically.
 */
export async function resolveMappingReview(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ResolveMappingReviewInput
): Promise<ResolveMappingReviewResult> {
  const resolvedBy = assertNonEmptyString(input.resolvedBy, 'resolvedBy');
  const tables = marketplaceCatalogTables(conn, tenant);
  const review = await tables
    .mappingReviews()
    .where({ review_id: input.reviewId })
    .first();
  if (!review) {
    throw new MarketplaceMappingError(
      'review_not_found',
      `Mapping review "${input.reviewId}" was not found.`
    );
  }

  const nowIso = new Date().toISOString();
  const resolvedAtIso =
    input.resolvedAt != null
      ? parseIsoTimestampMs(input.resolvedAt, 'resolvedAt').iso
      : nowIso;
  const targetId = input.targetId ?? null;

  let offer: MarketplaceSupplierOfferRow | undefined;
  let accountMapping: MarketplaceAccountMappingRow | undefined;
  let subjectMapping: MarketplaceSubjectMappingRow | undefined;

  if (review.subject_kind === 'offer') {
    if (input.targetKind !== 'product' || !targetId) {
      throw new MarketplaceMappingError(
        'invalid_mapping_state',
        'Offer review resolution requires targetKind "product" and a valid serviceId targetId.'
      );
    }
    if (!review.supplier_offer_id) {
      throw new MarketplaceMappingError(
        'offer_not_found',
        `Review "${review.review_id}" has no linked supplier_offer_id.`
      );
    }
    offer = await mapSupplierOfferToProduct(conn, tenant, {
      supplierOfferId: review.supplier_offer_id,
      serviceId: targetId,
      vendorId: input.vendorId,
      resolvedBy,
      resolutionNote: input.resolutionNote ?? null,
      resolvedAt: resolvedAtIso,
    });
  } else if (review.subject_kind === 'account') {
    if (!review.connection_id || !review.account_scope || !review.provider_namespace) {
      throw new MarketplaceMappingError(
        'mapping_not_found',
        `Account review "${review.review_id}" is missing connection/account scope metadata.`
      );
    }
    if (input.targetKind === 'client') {
      if (!targetId) {
        throw new MarketplaceMappingError(
          'invalid_mapping_state',
          'Account resolution with targetKind "client" requires clientId targetId.'
        );
      }
      accountMapping = await upsertAccountMapping(conn, tenant, {
        connectionId: review.connection_id,
        accountScope: review.account_scope,
        providerNamespace: review.provider_namespace,
        scopeKind: 'client',
        clientId: targetId,
        vendorId: input.vendorId,
        mappingStatus: 'mapped',
        resolvedBy,
        resolvedAt: resolvedAtIso,
        resolutionNote: input.resolutionNote ?? null,
      });
    } else if (input.targetKind === 'shared_pool') {
      accountMapping = await upsertAccountMapping(conn, tenant, {
        connectionId: review.connection_id,
        accountScope: review.account_scope,
        providerNamespace: review.provider_namespace,
        scopeKind: 'shared_pool',
        clientId: null,
        vendorId: input.vendorId,
        mappingStatus: 'mapped',
        resolvedBy,
        resolvedAt: resolvedAtIso,
        resolutionNote: input.resolutionNote ?? null,
      });
    } else {
      throw new MarketplaceMappingError(
        'invalid_mapping_state',
        `Account review resolution requires targetKind "client" or "shared_pool" (got "${input.targetKind}").`
      );
    }
  } else if (review.subject_kind === 'subscription_term') {
    if (!review.connection_id || !review.external_identity_id) {
      throw new MarketplaceMappingError(
        'mapping_not_found',
        `Subscription review "${review.review_id}" is missing external identity reference.`
      );
    }
    if (input.targetKind === 'product') {
      if (!targetId) {
        throw new MarketplaceMappingError(
          'invalid_mapping_state',
          'Subscription resolution with targetKind "product" requires serviceId targetId.'
        );
      }
      subjectMapping = await upsertSubscriptionMapping(conn, tenant, {
        connectionId: review.connection_id,
        externalIdentityId: review.external_identity_id,
        serviceId: targetId,
        unitOfMeasure: input.unitOfMeasure,
        billingTerm: input.billingTerm,
        commitmentTerm: input.commitmentTerm,
        mappingStatus: 'mapped',
        resolvedBy,
        resolvedAt: resolvedAtIso,
        resolutionNote: input.resolutionNote ?? null,
      });
    } else if (input.targetKind === 'supplier_offer') {
      if (!targetId) {
        throw new MarketplaceMappingError(
          'invalid_mapping_state',
          'Subscription resolution with targetKind "supplier_offer" requires supplierOfferId targetId.'
        );
      }
      subjectMapping = await upsertSubscriptionMapping(conn, tenant, {
        connectionId: review.connection_id,
        externalIdentityId: review.external_identity_id,
        supplierOfferId: targetId,
        unitOfMeasure: input.unitOfMeasure,
        billingTerm: input.billingTerm,
        commitmentTerm: input.commitmentTerm,
        mappingStatus: 'mapped',
        resolvedBy,
        resolvedAt: resolvedAtIso,
        resolutionNote: input.resolutionNote ?? null,
      });
    } else {
      throw new MarketplaceMappingError(
        'invalid_mapping_state',
        `Subscription review resolution requires targetKind "product" or "supplier_offer" (got "${input.targetKind}").`
      );
    }
  } else if (review.subject_kind === 'pool') {
    if (!review.connection_id || !review.external_identity_id) {
      throw new MarketplaceMappingError(
        'mapping_not_found',
        `Pool review "${review.review_id}" is missing external identity reference.`
      );
    }
    if (input.targetKind !== 'product' || !targetId) {
      throw new MarketplaceMappingError(
        'invalid_mapping_state',
        'Pool review resolution requires targetKind "product" and a valid serviceId targetId.'
      );
    }
    subjectMapping = await upsertPoolMapping(conn, tenant, {
      connectionId: review.connection_id,
      externalIdentityId: review.external_identity_id,
      serviceId: targetId,
      unitOfMeasure: input.unitOfMeasure,
      billingTerm: input.billingTerm,
      commitmentTerm: input.commitmentTerm,
      mappingStatus: 'mapped',
      resolvedBy,
      resolvedAt: resolvedAtIso,
      resolutionNote: input.resolutionNote ?? null,
    });
  }

  const [updatedReview] = await tables
    .mappingReviews()
    .where({ review_id: review.review_id })
    .update({
      review_status: 'resolved',
      resolved_target_kind: input.targetKind,
      resolved_target_id: targetId,
      resolved_by: resolvedBy,
      resolved_at: resolvedAtIso,
      resolution_note: input.resolutionNote ?? null,
      updated_at: nowIso,
    })
    .returning('*');

  return {
    review: updatedReview,
    ...(offer ? { offer } : {}),
    ...(accountMapping ? { accountMapping } : {}),
    ...(subjectMapping ? { subjectMapping } : {}),
  };
}

export interface ReplayRetainedObservationsInput {
  subjectKind: 'offer' | 'subscription_term' | 'pool';
  /** `supplierOfferId` when subjectKind is `'offer'`; `subjectMappingId` for `'subscription_term' | 'pool'`. */
  mappingId: string;
  /** Optional explicit reviewId to stamp `last_replayed_at` / `replay_count`. */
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

function inferObservationCostMetadata(obs: MarketplaceObservationRow): {
  sourceKind: MarketplaceCostSourceKind;
  finality: MarketplaceCostFinality;
  entryKind: MarketplaceCostEntryKind;
  statementPeriodStart: string | null;
  statementPeriodEnd: string | null;
  obligationKey: string | null;
} {
  const meta = (obs.payload_metadata ?? {}) as Record<string, unknown>;
  const rawSourceKind = meta.sourceKind;
  let sourceKind: MarketplaceCostSourceKind;
  if (
    rawSourceKind === 'provider_api' ||
    rawSourceKind === 'csv_import' ||
    rawSourceKind === 'statement' ||
    rawSourceKind === 'manual'
  ) {
    sourceKind = rawSourceKind;
  } else if (obs.entity_family === 'statement') {
    sourceKind = 'statement';
  } else {
    sourceKind = 'provider_api';
  }

  const entryKind: MarketplaceCostEntryKind =
    obs.entity_family === 'statement' || meta.entryKind === 'statement_charge'
      ? 'statement_charge'
      : 'unit_cost';

  let finality: MarketplaceCostFinality;
  if (meta.finality === 'final' || meta.finality === 'estimated') {
    finality = meta.finality;
  } else if (obs.entity_family === 'statement') {
    finality = meta.isFinal === false ? 'estimated' : 'final';
  } else {
    finality = 'estimated';
  }

  const statementPeriodStart =
    typeof meta.statementPeriodStart === 'string'
      ? meta.statementPeriodStart
      : obs.entity_family === 'statement' && obs.effective_start != null
        ? new Date(obs.effective_start).toISOString()
        : null;
  const statementPeriodEnd =
    typeof meta.statementPeriodEnd === 'string'
      ? meta.statementPeriodEnd
      : obs.entity_family === 'statement' && obs.effective_end != null
        ? new Date(obs.effective_end).toISOString()
        : null;
  const obligationKey =
    typeof meta.obligationKey === 'string' && meta.obligationKey.trim().length > 0
      ? meta.obligationKey.trim()
      : null;

  return {
    sourceKind,
    finality,
    entryKind,
    statementPeriodStart,
    statementPeriodEnd,
    obligationKey,
  };
}

/**
 * Deterministically and idempotently replay retained `marketplace_observations`
 * for a newly mapped offer, subscription, or pool.
 *
 * - For mapped offers (or offer-linked subscriptions), monetary cost/statement
 *   observations are projected into `marketplace_offer_costs` via
 *   `recordSupplierOfferCost`, deduplicating cleanly by `(supplier_offer_id, source_kind, content_fingerprint)`.
 * - Replaying multiple times produces zero duplicate cost entries.
 */
export async function replayRetainedObservationsForMappedSubject(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReplayRetainedObservationsInput
): Promise<ReplayRetainedObservationsResult> {
  const replayedAtIso =
    input.replayedAt != null
      ? parseIsoTimestampMs(input.replayedAt, 'replayedAt').iso
      : new Date().toISOString();
  const tables = marketplaceCatalogTables(conn, tenant);
  const scoped = tenantDb(conn, tenant);

  let connectionId: string | null = null;
  let externalIdentityId: string | null = null;
  let targetOfferId: string | null = null;
  let reviewSubjectKey: string | null = null;

  if (input.subjectKind === 'offer') {
    const offer = await tables
      .supplierOffers()
      .where({ supplier_offer_id: input.mappingId })
      .first();
    if (!offer) {
      throw new MarketplaceMappingError(
        'offer_not_found',
        `Supplier offer "${input.mappingId}" was not found.`
      );
    }
    if (offer.mapping_status !== 'mapped') {
      throw new MarketplaceMappingError(
        'invalid_mapping_state',
        `Cannot replay observations for offer "${offer.supplier_offer_id}" with mapping_status "${offer.mapping_status}".`
      );
    }
    connectionId = offer.connection_id;
    externalIdentityId = offer.external_identity_id;
    targetOfferId = offer.supplier_offer_id;
    reviewSubjectKey = offer.offer_key;
  } else {
    const mapping = await tables
      .subjectMappings()
      .where({ subject_mapping_id: input.mappingId, subject_family: input.subjectKind })
      .first();
    if (!mapping) {
      throw new MarketplaceMappingError(
        'mapping_not_found',
        `Subject mapping "${input.mappingId}" (${input.subjectKind}) was not found.`
      );
    }
    if (mapping.mapping_status !== 'mapped') {
      throw new MarketplaceMappingError(
        'invalid_mapping_state',
        `Cannot replay observations for ${input.subjectKind} mapping "${mapping.subject_mapping_id}" with mapping_status "${mapping.mapping_status}".`
      );
    }
    connectionId = mapping.connection_id;
    externalIdentityId = mapping.external_identity_id;
    targetOfferId = mapping.supplier_offer_id;
    reviewSubjectKey = `${input.subjectKind}:${mapping.connection_id}:${mapping.external_identity_id}`;
  }

  const observations: MarketplaceObservationRow[] =
    connectionId && externalIdentityId
      ? await scoped
          .table<MarketplaceObservationRow>(MARKETPLACE_TABLES.observations)
          .where({ connection_id: connectionId, identity_id: externalIdentityId })
          .orderBy([
            { column: 'observed_at', order: 'asc' },
            { column: 'created_at', order: 'asc' },
            { column: 'observation_id', order: 'asc' },
          ])
      : [];

  let createdCostEntries = 0;
  let deduplicatedCostEntries = 0;
  let skippedObservations = 0;
  const replayedObservationIds: string[] = [];

  for (const obs of observations) {
    replayedObservationIds.push(obs.observation_id);

    const hasMonetaryCost =
      (obs.value_status === 'present' || obs.value_status === 'explicit_zero') &&
      obs.currency_code !== null &&
      (obs.unit_amount !== null || obs.total_amount !== null);

    if (!targetOfferId || !hasMonetaryCost) {
      skippedObservations += 1;
      continue;
    }

    const inferred = inferObservationCostMetadata(obs);
    const effectiveStart =
      obs.effective_start ?? obs.effective_at ?? obs.observed_at;

    const result = await recordSupplierOfferCost(conn, tenant, {
      supplierOfferId: targetOfferId,
      sourceKind: inferred.sourceKind,
      finality: inferred.finality,
      entryKind: inferred.entryKind,
      unit: obs.unit,
      currencyCode: obs.currency_code!,
      unitCost: obs.unit_amount,
      quantity: obs.quantity_value,
      totalAmount: obs.total_amount,
      effectiveStart,
      effectiveEnd: obs.effective_end ?? null,
      effectiveDateBasis: obs.effective_date_basis,
      observedAt: obs.observed_at,
      statementPeriodStart: inferred.statementPeriodStart,
      statementPeriodEnd: inferred.statementPeriodEnd,
      obligationKey: inferred.obligationKey,
      connectionId: obs.connection_id,
      observationId: obs.observation_id,
      sourceEvidenceRef: obs.source_evidence_ref,
      sourceRevision: obs.source_revision,
      contentFingerprint: obs.content_fingerprint,
      metadata: {
        replayedFromObservationId: obs.observation_id,
        entityFamily: obs.entity_family,
        measure: obs.measure,
        valueStatus: obs.value_status,
      },
    });

    if (result.created) {
      createdCostEntries += 1;
    } else {
      deduplicatedCostEntries += 1;
    }
  }

  if (input.subjectKind === 'offer') {
    await tables
      .supplierOffers()
      .where({ supplier_offer_id: input.mappingId })
      .update({ last_replayed_at: replayedAtIso, updated_at: replayedAtIso });
  } else {
    await tables
      .subjectMappings()
      .where({ subject_mapping_id: input.mappingId })
      .update({ last_replayed_at: replayedAtIso, updated_at: replayedAtIso });
  }

  // Stamp replay metadata on the associated review row if one exists.
  const reviewRow = input.reviewId
    ? await tables.mappingReviews().where({ review_id: input.reviewId }).first()
    : reviewSubjectKey
      ? await tables
          .mappingReviews()
          .where({ subject_kind: input.subjectKind, subject_key: reviewSubjectKey })
          .first()
      : null;

  if (reviewRow) {
    await tables
      .mappingReviews()
      .where({ review_id: reviewRow.review_id })
      .update({
        last_replayed_at: replayedAtIso,
        replay_count: reviewRow.replay_count + 1,
        updated_at: replayedAtIso,
      });
  }

  return {
    subjectKind: input.subjectKind,
    mappingId: input.mappingId,
    observationsEvaluated: observations.length,
    createdCostEntries,
    deduplicatedCostEntries,
    skippedObservations,
    replayedObservationIds,
    replayedAt: replayedAtIso,
  };
}
