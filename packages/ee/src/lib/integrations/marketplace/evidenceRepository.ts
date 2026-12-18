/**
 * Community Edition inert stub for marketplace evidence core persistence.
 *
 * Marketplace evidence tables exist only in Enterprise Edition migrations;
 * callers reaching this stub in CE fail fast with a clear edition error.
 * Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import {
  MarketplaceProviderRegistryError,
  type MarketplaceCompleteness,
  type MarketplaceConnectionStatus,
  type MarketplaceContractVersion,
  type MarketplaceEffectiveDateBasis,
  type MarketplaceEntityFamily,
  type MarketplaceFeedMode,
  type MarketplaceIdentityStatus,
  type MarketplaceReaderKind,
  type MarketplaceRemovalSemantics,
  type MarketplaceSourceStatus,
  type MarketplaceValueStatus,
} from './contracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace evidence storage is only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceProviderRegistryError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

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
  _conn: Knex | Knex.Transaction,
  _tenant: string
): MarketplaceTableAccessors {
  return editionUnavailable();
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
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreateMarketplaceConnectionInput
): Promise<MarketplaceConnectionRow> {
  return editionUnavailable();
}

export async function getMarketplaceConnection(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string
): Promise<MarketplaceConnectionRow | null> {
  return null;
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
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreateMarketplaceSourceInput
): Promise<MarketplaceSourceRow> {
  return editionUnavailable();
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
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreateMarketplaceExternalIdentityInput
): Promise<MarketplaceExternalIdentityRow> {
  return editionUnavailable();
}

export interface LookupMarketplaceExternalIdentityInput {
  connectionId: string;
  accountScope: string;
  providerNamespace: string;
  entityFamily: MarketplaceEntityFamily;
  externalId: string;
}

export async function findMarketplaceExternalIdentity(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _lookup: LookupMarketplaceExternalIdentityInput
): Promise<MarketplaceExternalIdentityRow | null> {
  return null;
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
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreateMarketplaceObservationInput
): Promise<MarketplaceObservationRow> {
  return editionUnavailable();
}

export async function listMarketplaceObservationsForIdentity(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _identityId: string
): Promise<MarketplaceObservationRow[]> {
  return [];
}

export async function resolveMarketplaceConnectionSecret(
  _tenant: string,
  _credentialSecretRefs: Readonly<Record<string, string>>,
  _credentialKey: string
): Promise<string> {
  return editionUnavailable();
}
