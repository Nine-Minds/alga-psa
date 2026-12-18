/**
 * Tenant-scoped persistence helpers for the marketplace evidence core tables
 * (plan pl-1c2265e9, slice S1, features F002, F003, F004).
 *
 * Every query flows through `tenantDb(conn, tenant)`. Secret references stored
 * in `marketplace_connections.credential_secret_refs` are resolved through the
 * tenant secret provider (`getSecretProviderInstance().getTenantSecret`).
 */
import type { Knex } from 'knex';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { tenantDb } from '@alga-psa/db';
import type {
  MarketplaceCompleteness,
  MarketplaceConnectionStatus,
  MarketplaceContractVersion,
  MarketplaceEffectiveDateBasis,
  MarketplaceEntityFamily,
  MarketplaceFeedMode,
  MarketplaceIdentityStatus,
  MarketplaceReaderKind,
  MarketplaceRemovalSemantics,
  MarketplaceSourceStatus,
  MarketplaceValueStatus,
} from './contracts';

export const MARKETPLACE_TABLES = {
  connections: 'marketplace_connections',
  sources: 'marketplace_sources',
  externalIdentities: 'marketplace_external_identities',
  observations: 'marketplace_observations',
} as const;

export interface MarketplaceConnectionRow {
  tenant: string;
  connection_id: string;
  provider_key: string;
  contract_version: MarketplaceContractVersion | string;
  display_name: string;
  status: MarketplaceConnectionStatus;
  credential_secret_refs: Record<string, string>;
  config: Record<string, unknown>;
  metadata: Record<string, unknown>;
  disabled_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceSourceRow {
  tenant: string;
  connection_id: string;
  source_id: string;
  account_scope: string;
  provider_namespace: string;
  reader_kind: MarketplaceReaderKind;
  stream_key: string;
  feed_mode: MarketplaceFeedMode;
  removal_semantics: MarketplaceRemovalSemantics;
  status: MarketplaceSourceStatus;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceExternalIdentityRow {
  tenant: string;
  connection_id: string;
  identity_id: string;
  account_scope: string;
  provider_namespace: string;
  entity_family: MarketplaceEntityFamily;
  external_id: string;
  display_name: string | null;
  external_parent_id: string | null;
  status: MarketplaceIdentityStatus;
  term_metadata: Record<string, unknown>;
  first_observed_at: Date | string;
  last_observed_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceObservationRow {
  tenant: string;
  connection_id: string;
  observation_id: string;
  source_id: string;
  identity_id: string;
  entity_family: MarketplaceEntityFamily;
  measure: string;
  unit: string;
  quantity_value: string | null;
  unit_amount: string | null;
  total_amount: string | null;
  currency_code: string | null;
  billing_term: string | null;
  commitment_term: string | null;
  renewal_at: Date | string | null;
  cancellation_deadline_at: Date | string | null;
  effective_at: Date | string | null;
  effective_start: Date | string | null;
  effective_end: Date | string | null;
  effective_date_basis: MarketplaceEffectiveDateBasis;
  observed_at: Date | string;
  source_evidence_ref: string;
  source_revision: string | null;
  content_fingerprint: string;
  value_status: MarketplaceValueStatus;
  completeness: MarketplaceCompleteness;
  coverage_scope: Record<string, unknown>;
  payload_metadata: Record<string, unknown>;
  created_at: Date | string;
}

export interface MarketplaceTableAccessors {
  connections: () => Knex.QueryBuilder<MarketplaceConnectionRow, MarketplaceConnectionRow[]>;
  sources: () => Knex.QueryBuilder<MarketplaceSourceRow, MarketplaceSourceRow[]>;
  externalIdentities: () => Knex.QueryBuilder<
    MarketplaceExternalIdentityRow,
    MarketplaceExternalIdentityRow[]
  >;
  observations: () => Knex.QueryBuilder<MarketplaceObservationRow, MarketplaceObservationRow[]>;
}

export function marketplaceTables(
  conn: Knex | Knex.Transaction,
  tenant: string
): MarketplaceTableAccessors {
  const scoped = tenantDb(conn, tenant);
  return {
    connections: () =>
      scoped.table<MarketplaceConnectionRow>(MARKETPLACE_TABLES.connections),
    sources: () => scoped.table<MarketplaceSourceRow>(MARKETPLACE_TABLES.sources),
    externalIdentities: () =>
      scoped.table<MarketplaceExternalIdentityRow>(MARKETPLACE_TABLES.externalIdentities),
    observations: () =>
      scoped.table<MarketplaceObservationRow>(MARKETPLACE_TABLES.observations),
  };
}

export interface CreateMarketplaceConnectionInput {
  connectionId?: string;
  providerKey: string;
  contractVersion: string;
  displayName: string;
  status?: MarketplaceConnectionStatus;
  credentialSecretRefs?: Record<string, string>;
  config?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  disabledAt?: Date | string | null;
}

export async function insertMarketplaceConnection(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateMarketplaceConnectionInput
): Promise<MarketplaceConnectionRow> {
  const [row] = await marketplaceTables(conn, tenant)
    .connections()
    .insert({
      tenant,
      ...(input.connectionId ? { connection_id: input.connectionId } : {}),
      provider_key: input.providerKey,
      contract_version: input.contractVersion,
      display_name: input.displayName,
      status: input.status ?? 'active',
      credential_secret_refs: JSON.stringify(input.credentialSecretRefs ?? {}) as unknown as Record<string, string>,
      config: JSON.stringify(input.config ?? {}) as unknown as Record<string, unknown>,
      metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
      disabled_at: input.disabledAt ?? null,
    })
    .returning('*');
  return row;
}

export async function getMarketplaceConnection(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string
): Promise<MarketplaceConnectionRow | null> {
  const row = await marketplaceTables(conn, tenant)
    .connections()
    .where({ connection_id: connectionId })
    .first();
  return row ?? null;
}

export interface CreateMarketplaceSourceInput {
  sourceId?: string;
  connectionId: string;
  accountScope: string;
  providerNamespace: string;
  readerKind: MarketplaceReaderKind;
  streamKey: string;
  feedMode: MarketplaceFeedMode;
  removalSemantics?: MarketplaceRemovalSemantics;
  status?: MarketplaceSourceStatus;
  metadata?: Record<string, unknown>;
}

export async function insertMarketplaceSource(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateMarketplaceSourceInput
): Promise<MarketplaceSourceRow> {
  const [row] = await marketplaceTables(conn, tenant)
    .sources()
    .insert({
      tenant,
      ...(input.sourceId ? { source_id: input.sourceId } : {}),
      connection_id: input.connectionId,
      account_scope: input.accountScope,
      provider_namespace: input.providerNamespace,
      reader_kind: input.readerKind,
      stream_key: input.streamKey,
      feed_mode: input.feedMode,
      removal_semantics: input.removalSemantics ?? 'explicit_only',
      status: input.status ?? 'active',
      metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
    })
    .returning('*');
  return row;
}

export interface CreateMarketplaceExternalIdentityInput {
  identityId?: string;
  connectionId: string;
  accountScope: string;
  providerNamespace: string;
  entityFamily: MarketplaceEntityFamily;
  externalId: string;
  displayName?: string | null;
  externalParentId?: string | null;
  status?: MarketplaceIdentityStatus;
  termMetadata?: Record<string, unknown>;
  firstObservedAt?: Date | string;
  lastObservedAt?: Date | string;
}

export async function insertMarketplaceExternalIdentity(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateMarketplaceExternalIdentityInput
): Promise<MarketplaceExternalIdentityRow> {
  const [row] = await marketplaceTables(conn, tenant)
    .externalIdentities()
    .insert({
      tenant,
      ...(input.identityId ? { identity_id: input.identityId } : {}),
      connection_id: input.connectionId,
      account_scope: input.accountScope,
      provider_namespace: input.providerNamespace,
      entity_family: input.entityFamily,
      external_id: input.externalId,
      display_name: input.displayName ?? null,
      external_parent_id: input.externalParentId ?? null,
      status: input.status ?? 'active',
      term_metadata: JSON.stringify(input.termMetadata ?? {}) as unknown as Record<string, unknown>,
      ...(input.firstObservedAt ? { first_observed_at: input.firstObservedAt } : {}),
      ...(input.lastObservedAt ? { last_observed_at: input.lastObservedAt } : {}),
    })
    .returning('*');
  return row;
}

export interface LookupMarketplaceExternalIdentityInput {
  connectionId: string;
  accountScope: string;
  providerNamespace: string;
  entityFamily: MarketplaceEntityFamily;
  externalId: string;
}

export async function findMarketplaceExternalIdentity(
  conn: Knex | Knex.Transaction,
  tenant: string,
  lookup: LookupMarketplaceExternalIdentityInput
): Promise<MarketplaceExternalIdentityRow | null> {
  const row = await marketplaceTables(conn, tenant)
    .externalIdentities()
    .where({
      connection_id: lookup.connectionId,
      account_scope: lookup.accountScope,
      provider_namespace: lookup.providerNamespace,
      entity_family: lookup.entityFamily,
      external_id: lookup.externalId,
    })
    .first();
  return row ?? null;
}

export interface CreateMarketplaceObservationInput {
  observationId?: string;
  connectionId: string;
  sourceId: string;
  identityId: string;
  entityFamily: MarketplaceEntityFamily;
  measure: string;
  unit: string;
  quantityValue?: string | null;
  unitAmount?: string | null;
  totalAmount?: string | null;
  currencyCode?: string | null;
  billingTerm?: string | null;
  commitmentTerm?: string | null;
  renewalAt?: Date | string | null;
  cancellationDeadlineAt?: Date | string | null;
  effectiveAt?: Date | string | null;
  effectiveStart?: Date | string | null;
  effectiveEnd?: Date | string | null;
  effectiveDateBasis: MarketplaceEffectiveDateBasis;
  observedAt: Date | string;
  sourceEvidenceRef: string;
  sourceRevision?: string | null;
  contentFingerprint: string;
  valueStatus: MarketplaceValueStatus;
  completeness: MarketplaceCompleteness;
  coverageScope?: Record<string, unknown>;
  payloadMetadata?: Record<string, unknown>;
}

export async function insertMarketplaceObservation(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateMarketplaceObservationInput
): Promise<MarketplaceObservationRow> {
  const [row] = await marketplaceTables(conn, tenant)
    .observations()
    .insert({
      tenant,
      ...(input.observationId ? { observation_id: input.observationId } : {}),
      connection_id: input.connectionId,
      source_id: input.sourceId,
      identity_id: input.identityId,
      entity_family: input.entityFamily,
      measure: input.measure,
      unit: input.unit,
      quantity_value: input.quantityValue ?? null,
      unit_amount: input.unitAmount ?? null,
      total_amount: input.totalAmount ?? null,
      currency_code: input.currencyCode ?? null,
      billing_term: input.billingTerm ?? null,
      commitment_term: input.commitmentTerm ?? null,
      renewal_at: input.renewalAt ?? null,
      cancellation_deadline_at: input.cancellationDeadlineAt ?? null,
      effective_at: input.effectiveAt ?? null,
      effective_start: input.effectiveStart ?? null,
      effective_end: input.effectiveEnd ?? null,
      effective_date_basis: input.effectiveDateBasis,
      observed_at: input.observedAt,
      source_evidence_ref: input.sourceEvidenceRef,
      source_revision: input.sourceRevision ?? null,
      content_fingerprint: input.contentFingerprint,
      value_status: input.valueStatus,
      completeness: input.completeness,
      coverage_scope: JSON.stringify(input.coverageScope ?? {}) as unknown as Record<string, unknown>,
      payload_metadata: JSON.stringify(input.payloadMetadata ?? {}) as unknown as Record<string, unknown>,
    })
    .returning('*');
  return row;
}

export async function listMarketplaceObservationsForIdentity(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  identityId: string
): Promise<MarketplaceObservationRow[]> {
  return marketplaceTables(conn, tenant)
    .observations()
    .where({ connection_id: connectionId, identity_id: identityId })
    .orderBy('observed_at', 'asc');
}

/**
 * Resolve one secret slot for a marketplace connection through the tenant secret
 * provider. Fails fast if the slot has no configured reference or if the secret
 * is absent/blank.
 */
export async function resolveMarketplaceConnectionSecret(
  tenant: string,
  credentialSecretRefs: Readonly<Record<string, string>>,
  credentialKey: string
): Promise<string> {
  const secretRef = credentialSecretRefs[credentialKey];
  if (typeof secretRef !== 'string' || secretRef.trim().length === 0) {
    throw new Error(
      `Marketplace connection is missing a tenant secret reference for credential key "${credentialKey}".`
    );
  }
  const secretProvider = await getSecretProviderInstance();
  const value = await secretProvider.getTenantSecret(tenant, secretRef.trim());
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(
      `Tenant secret reference "${secretRef.trim()}" for marketplace credential key "${credentialKey}" resolved to an empty value.`
    );
  }
  return value.trim();
}
