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
  streamCheckpoints: 'marketplace_stream_checkpoints',
  ingestionRuns: 'marketplace_ingestion_runs',
  stagedPages: 'marketplace_ingestion_staged_pages',
  rowRejections: 'marketplace_ingestion_row_rejections',
  scopeCoverage: 'marketplace_scope_coverage',
  snapshotCycleSeen: 'marketplace_snapshot_cycle_seen',
} as const;

export const MARKETPLACE_INGESTION_RUN_STATUSES = [
  'running',
  'completed',
  'failed_retryable',
  'failed_auth',
  'failed_validation',
  'failed_conflict',
  'interrupted',
] as const;
export type MarketplaceIngestionRunStatus =
  (typeof MARKETPLACE_INGESTION_RUN_STATUSES)[number];

export const MARKETPLACE_STAGED_PAGE_STATUSES = [
  'staged',
  'committed',
  'aborted',
] as const;
export type MarketplaceStagedPageStatus =
  (typeof MARKETPLACE_STAGED_PAGE_STATUSES)[number];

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

export interface MarketplaceStreamCheckpointRow {
  tenant: string;
  connection_id: string;
  source_id: string;
  checkpoint: string | null;
  checkpoint_version: string | number;
  active_run_id: string | null;
  lease_owner: string | null;
  lease_acquired_at: Date | string | null;
  lease_heartbeat_at: Date | string | null;
  lease_expires_at: Date | string | null;
  last_run_id: string | null;
  last_committed_at: Date | string | null;
  last_feed_mode: MarketplaceFeedMode | null;
  last_completeness: MarketplaceCompleteness | null;
  last_coverage_scope: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceIngestionRunRow {
  tenant: string;
  connection_id: string;
  run_id: string;
  source_id: string;
  job_id: string | null;
  worker_id: string;
  status: MarketplaceIngestionRunStatus;
  feed_mode: MarketplaceFeedMode;
  starting_checkpoint: string | null;
  starting_checkpoint_version: string | number;
  committed_checkpoint: string | null;
  committed_checkpoint_version: string | number | null;
  pages_processed: number;
  records_accepted: number;
  records_deduplicated: number;
  records_rejected: number;
  attempt_count: number;
  failure_code: string | null;
  failure_message: string | null;
  superseded_by_run_id: string | null;
  started_at: Date | string;
  heartbeat_at: Date | string;
  completed_at: Date | string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceStagedPageRow {
  tenant: string;
  connection_id: string;
  staged_page_id: string;
  source_id: string;
  run_id: string;
  page_sequence: number;
  requested_checkpoint: string | null;
  expected_checkpoint_version: string | number;
  next_checkpoint: string | null;
  feed_mode: MarketplaceFeedMode;
  completeness: MarketplaceCompleteness;
  coverage_scope: Record<string, unknown>;
  record_count: number;
  accepted_count: number;
  deduplicated_count: number;
  rejected_count: number;
  status: MarketplaceStagedPageStatus;
  abort_reason: string | null;
  staged_at: Date | string;
  committed_at: Date | string | null;
  aborted_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceRowRejectionRow {
  tenant: string;
  connection_id: string;
  rejection_id: string;
  source_id: string;
  run_id: string;
  staged_page_id: string | null;
  source_evidence_ref: string;
  external_id: string | null;
  entity_family: MarketplaceEntityFamily | null;
  reason: string;
  field: string | null;
  details: Record<string, unknown>;
  created_at: Date | string;
}

export interface MarketplaceScopeCoverageRow {
  tenant: string;
  connection_id: string;
  source_id: string;
  account_scope: string;
  provider_namespace: string;
  stream_key: string;
  feed_mode: MarketplaceFeedMode;
  removal_semantics: MarketplaceRemovalSemantics;
  latest_run_id: string | null;
  latest_run_status: MarketplaceIngestionRunStatus | null;
  latest_committed_at: Date | string | null;
  latest_feed_mode: MarketplaceFeedMode | null;
  latest_completeness: MarketplaceCompleteness | null;
  latest_authoritative: boolean;
  latest_window_start: Date | string | null;
  latest_window_end: Date | string | null;
  latest_coverage_scope: Record<string, unknown>;
  latest_failure_code: string | null;
  latest_failure_at: Date | string | null;
  last_complete_run_id: string | null;
  last_complete_at: Date | string | null;
  last_complete_feed_mode: MarketplaceFeedMode | null;
  last_complete_window_start: Date | string | null;
  last_complete_window_end: Date | string | null;
  last_complete_coverage_scope: Record<string, unknown>;
  active_snapshot_cycle_id: string | null;
  active_snapshot_started_at: Date | string | null;
  active_snapshot_authoritative: boolean;
  active_snapshot_has_unknown_completeness: boolean;
  active_snapshot_has_row_rejections: boolean;
  active_snapshot_pages_committed: number;
  last_inferred_removal_count: number;
  last_inferred_removal_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceSnapshotCycleSeenRow {
  tenant: string;
  connection_id: string;
  source_id: string;
  snapshot_cycle_id: string;
  identity_id: string;
  measure: string;
  entity_family: MarketplaceEntityFamily;
  last_value_status: MarketplaceValueStatus;
  observed_at: Date | string;
  seen_in_run_id: string;
  seen_page_sequence: number;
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
  streamCheckpoints: () => Knex.QueryBuilder<
    MarketplaceStreamCheckpointRow,
    MarketplaceStreamCheckpointRow[]
  >;
  ingestionRuns: () => Knex.QueryBuilder<
    MarketplaceIngestionRunRow,
    MarketplaceIngestionRunRow[]
  >;
  stagedPages: () => Knex.QueryBuilder<
    MarketplaceStagedPageRow,
    MarketplaceStagedPageRow[]
  >;
  rowRejections: () => Knex.QueryBuilder<
    MarketplaceRowRejectionRow,
    MarketplaceRowRejectionRow[]
  >;
  scopeCoverage: () => Knex.QueryBuilder<
    MarketplaceScopeCoverageRow,
    MarketplaceScopeCoverageRow[]
  >;
  snapshotCycleSeen: () => Knex.QueryBuilder<
    MarketplaceSnapshotCycleSeenRow,
    MarketplaceSnapshotCycleSeenRow[]
  >;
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
    streamCheckpoints: () =>
      scoped.table<MarketplaceStreamCheckpointRow>(MARKETPLACE_TABLES.streamCheckpoints),
    ingestionRuns: () =>
      scoped.table<MarketplaceIngestionRunRow>(MARKETPLACE_TABLES.ingestionRuns),
    stagedPages: () =>
      scoped.table<MarketplaceStagedPageRow>(MARKETPLACE_TABLES.stagedPages),
    rowRejections: () =>
      scoped.table<MarketplaceRowRejectionRow>(MARKETPLACE_TABLES.rowRejections),
    scopeCoverage: () =>
      scoped.table<MarketplaceScopeCoverageRow>(MARKETPLACE_TABLES.scopeCoverage),
    snapshotCycleSeen: () =>
      scoped.table<MarketplaceSnapshotCycleSeenRow>(MARKETPLACE_TABLES.snapshotCycleSeen),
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

export async function getMarketplaceSource(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  sourceId: string
): Promise<MarketplaceSourceRow | null> {
  const row = await marketplaceTables(conn, tenant)
    .sources()
    .where({ connection_id: connectionId, source_id: sourceId })
    .first();
  return row ?? null;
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

function toEpochMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/**
 * Citus-safe idempotent upsert for a scoped external identity.
 *
 * Preserves monotonic observation bounds across out-of-order observations:
 * `first_observed_at` retains the earliest timestamp and `last_observed_at`
 * retains the latest timestamp (computed in JS before plain parameterized
 * UPDATE so no SQL functions/casts appear in UPDATE / DO UPDATE SET).
 * Also merges `status` when explicitly provided.
 */
export async function upsertMarketplaceExternalIdentity(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateMarketplaceExternalIdentityInput & { now?: Date }
): Promise<MarketplaceExternalIdentityRow> {
  const now = input.now ?? new Date();
  const observedAt = input.lastObservedAt ?? input.firstObservedAt ?? now;
  const incomingFirst = input.firstObservedAt ?? observedAt;

  const updateExisting = async (
    existing: MarketplaceExternalIdentityRow
  ): Promise<MarketplaceExternalIdentityRow> => {
    const existingFirstMs = toEpochMs(existing.first_observed_at);
    const existingLastMs = toEpochMs(existing.last_observed_at);
    const incomingFirstMs = toEpochMs(incomingFirst);
    const incomingLastMs = toEpochMs(observedAt);

    const nextFirst = new Date(Math.min(existingFirstMs, incomingFirstMs));
    const nextLast = new Date(Math.max(existingLastMs, incomingLastMs));

    const patch: Record<string, unknown> = {
      first_observed_at: nextFirst,
      last_observed_at: nextLast,
      updated_at: now,
    };
    if (input.displayName !== undefined) patch.display_name = input.displayName;
    if (input.externalParentId !== undefined) patch.external_parent_id = input.externalParentId;
    if (input.status !== undefined) patch.status = input.status;
    if (input.termMetadata !== undefined) {
      patch.term_metadata = JSON.stringify(input.termMetadata);
    }

    const [updated] = await marketplaceTables(conn, tenant)
      .externalIdentities()
      .where({
        connection_id: input.connectionId,
        identity_id: existing.identity_id,
      })
      .update(patch)
      .returning('*');
    return updated ?? existing;
  };

  const existing = await findMarketplaceExternalIdentity(conn, tenant, {
    connectionId: input.connectionId,
    accountScope: input.accountScope,
    providerNamespace: input.providerNamespace,
    entityFamily: input.entityFamily,
    externalId: input.externalId,
  });
  if (existing) {
    return updateExisting(existing);
  }

  const insertedRows = await marketplaceTables(conn, tenant)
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
      first_observed_at: incomingFirst,
      last_observed_at: observedAt,
      created_at: now,
      updated_at: now,
    })
    .onConflict([
      'tenant',
      'connection_id',
      'account_scope',
      'provider_namespace',
      'entity_family',
      'external_id',
    ])
    .ignore()
    .returning('*');

  if (insertedRows && insertedRows.length > 0) {
    return insertedRows[0];
  }

  const raced = await findMarketplaceExternalIdentity(conn, tenant, {
    connectionId: input.connectionId,
    accountScope: input.accountScope,
    providerNamespace: input.providerNamespace,
    entityFamily: input.entityFamily,
    externalId: input.externalId,
  });
  if (!raced) {
    throw new Error(
      `Failed to upsert marketplace external identity "${input.externalId}" (${input.entityFamily}).`
    );
  }
  return updateExisting(raced);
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

/**
 * Deduplicated observation insert backed by the structural partial unique
 * indexes on `(tenant, connection_id, source_id, identity_id, measure, source_revision)`
 * and `(tenant, connection_id, source_id, identity_id, measure, content_fingerprint)`.
 * Returns `{ inserted: false, row: null }` when an identical revision/fingerprint
 * already exists.
 */
export async function insertMarketplaceObservationDeduplicated(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateMarketplaceObservationInput
): Promise<{ inserted: boolean; row: MarketplaceObservationRow | null }> {
  const rows = await marketplaceTables(conn, tenant)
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
    .onConflict()
    .ignore()
    .returning('*');

  if (!rows || rows.length === 0) {
    return { inserted: false, row: null };
  }
  return { inserted: true, row: rows[0] };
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

// ── Stream Checkpoints & CAS Lease Persistence ─────────────────────────────

export async function ensureMarketplaceStreamCheckpoint(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  sourceId: string,
  now: Date = new Date()
): Promise<void> {
  await marketplaceTables(conn, tenant)
    .streamCheckpoints()
    .insert({
      tenant,
      connection_id: connectionId,
      source_id: sourceId,
      checkpoint: null,
      checkpoint_version: 0,
      last_coverage_scope: JSON.stringify({}) as unknown as Record<string, unknown>,
      created_at: now,
      updated_at: now,
    })
    .onConflict(['tenant', 'connection_id', 'source_id'])
    .ignore();
}

export async function getMarketplaceStreamCheckpoint(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  sourceId: string,
  options: { forUpdate?: boolean } = {}
): Promise<MarketplaceStreamCheckpointRow | null> {
  let query = marketplaceTables(conn, tenant)
    .streamCheckpoints()
    .where({ connection_id: connectionId, source_id: sourceId });
  if (options.forUpdate) {
    query = query.forUpdate();
  }
  const row = await query.first();
  return row ?? null;
}

export interface CommitMarketplaceCheckpointCasInput {
  connectionId: string;
  sourceId: string;
  runId: string;
  expectedCheckpoint: string | null;
  expectedCheckpointVersion: string;
  nextCheckpoint: string | null;
  nextCheckpointVersion: string;
  feedMode: MarketplaceFeedMode;
  completeness: MarketplaceCompleteness;
  coverageScope: Record<string, unknown>;
  now: Date;
  leaseExpiresAt: Date;
}

/**
 * Atomic compare-and-set checkpoint advance. Matches exact `(tenant, connection_id,
 * source_id, checkpoint_version, active_run_id, checkpoint)` so competing workers
 * cannot double-advance a stream. Returns the updated row on CAS win or `null`
 * on conflict.
 */
export async function tryCommitMarketplaceCheckpointCas(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CommitMarketplaceCheckpointCasInput
): Promise<MarketplaceStreamCheckpointRow | null> {
  let query = marketplaceTables(conn, tenant)
    .streamCheckpoints()
    .where({
      connection_id: input.connectionId,
      source_id: input.sourceId,
      checkpoint_version: input.expectedCheckpointVersion,
      active_run_id: input.runId,
    });

  if (input.expectedCheckpoint === null) {
    query = query.whereNull('checkpoint');
  } else {
    query = query.where('checkpoint', input.expectedCheckpoint);
  }

  const rows = await query
    .update({
      checkpoint: input.nextCheckpoint,
      checkpoint_version: input.nextCheckpointVersion,
      last_run_id: input.runId,
      last_committed_at: input.now,
      last_feed_mode: input.feedMode,
      last_completeness: input.completeness,
      last_coverage_scope: JSON.stringify(input.coverageScope) as unknown as Record<string, unknown>,
      lease_heartbeat_at: input.now,
      lease_expires_at: input.leaseExpiresAt,
      updated_at: input.now,
    })
    .returning('*');

  return rows[0] ?? null;
}

export async function releaseMarketplaceStreamLease(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  sourceId: string,
  runId: string,
  now: Date = new Date()
): Promise<boolean> {
  const updated = await marketplaceTables(conn, tenant)
    .streamCheckpoints()
    .where({
      connection_id: connectionId,
      source_id: sourceId,
      active_run_id: runId,
    })
    .update({
      active_run_id: null,
      lease_owner: null,
      lease_expires_at: null,
      lease_heartbeat_at: now,
      updated_at: now,
    });
  return updated > 0;
}

// ── Ingestion Run History Persistence ──────────────────────────────────────

export interface CreateMarketplaceIngestionRunInput {
  runId?: string;
  connectionId: string;
  sourceId: string;
  jobId?: string | null;
  workerId: string;
  status?: MarketplaceIngestionRunStatus;
  feedMode: MarketplaceFeedMode;
  startingCheckpoint: string | null;
  startingCheckpointVersion: string | number;
  committedCheckpoint?: string | null;
  committedCheckpointVersion?: string | number | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  startedAt?: Date;
  completedAt?: Date | null;
  metadata?: Record<string, unknown>;
}

export async function insertMarketplaceIngestionRun(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateMarketplaceIngestionRunInput
): Promise<MarketplaceIngestionRunRow> {
  const startedAt = input.startedAt ?? new Date();
  const [row] = await marketplaceTables(conn, tenant)
    .ingestionRuns()
    .insert({
      tenant,
      ...(input.runId ? { run_id: input.runId } : {}),
      connection_id: input.connectionId,
      source_id: input.sourceId,
      job_id: input.jobId ?? null,
      worker_id: input.workerId,
      status: input.status ?? 'running',
      feed_mode: input.feedMode,
      starting_checkpoint: input.startingCheckpoint,
      starting_checkpoint_version: String(input.startingCheckpointVersion),
      committed_checkpoint: input.committedCheckpoint ?? null,
      committed_checkpoint_version:
        input.committedCheckpointVersion !== undefined && input.committedCheckpointVersion !== null
          ? String(input.committedCheckpointVersion)
          : null,
      failure_code: input.failureCode ?? null,
      failure_message: input.failureMessage ?? null,
      started_at: startedAt,
      heartbeat_at: startedAt,
      completed_at: input.completedAt ?? null,
      metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
      created_at: startedAt,
      updated_at: startedAt,
    })
    .returning('*');
  return row;
}

export interface UpdateMarketplaceIngestionRunInput {
  status?: MarketplaceIngestionRunStatus;
  committedCheckpoint?: string | null;
  committedCheckpointVersion?: string | null;
  pagesProcessed?: number;
  recordsAccepted?: number;
  recordsDeduplicated?: number;
  recordsRejected?: number;
  attemptCount?: number;
  failureCode?: string | null;
  failureMessage?: string | null;
  supersededByRunId?: string | null;
  heartbeatAt?: Date;
  completedAt?: Date | null;
  metadata?: Record<string, unknown>;
  updatedAt?: Date;
}

export async function updateMarketplaceIngestionRun(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  runId: string,
  input: UpdateMarketplaceIngestionRunInput
): Promise<MarketplaceIngestionRunRow | null> {
  const patch: Record<string, unknown> = {
    updated_at: input.updatedAt ?? new Date(),
  };
  if (input.status !== undefined) patch.status = input.status;
  if (input.committedCheckpoint !== undefined) patch.committed_checkpoint = input.committedCheckpoint;
  if (input.committedCheckpointVersion !== undefined) {
    patch.committed_checkpoint_version = input.committedCheckpointVersion;
  }
  if (input.pagesProcessed !== undefined) patch.pages_processed = input.pagesProcessed;
  if (input.recordsAccepted !== undefined) patch.records_accepted = input.recordsAccepted;
  if (input.recordsDeduplicated !== undefined) patch.records_deduplicated = input.recordsDeduplicated;
  if (input.recordsRejected !== undefined) patch.records_rejected = input.recordsRejected;
  if (input.attemptCount !== undefined) patch.attempt_count = input.attemptCount;
  if (input.failureCode !== undefined) patch.failure_code = input.failureCode;
  if (input.failureMessage !== undefined) patch.failure_message = input.failureMessage;
  if (input.supersededByRunId !== undefined) patch.superseded_by_run_id = input.supersededByRunId;
  if (input.heartbeatAt !== undefined) patch.heartbeat_at = input.heartbeatAt;
  if (input.completedAt !== undefined) patch.completed_at = input.completedAt;
  if (input.metadata !== undefined) patch.metadata = JSON.stringify(input.metadata);

  const rows = await marketplaceTables(conn, tenant)
    .ingestionRuns()
    .where({ connection_id: connectionId, run_id: runId })
    .update(patch)
    .returning('*');
  return rows[0] ?? null;
}

export async function getMarketplaceIngestionRun(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  runId: string
): Promise<MarketplaceIngestionRunRow | null> {
  const row = await marketplaceTables(conn, tenant)
    .ingestionRuns()
    .where({ connection_id: connectionId, run_id: runId })
    .first();
  return row ?? null;
}

export async function listMarketplaceIngestionRuns(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  sourceId: string
): Promise<MarketplaceIngestionRunRow[]> {
  return marketplaceTables(conn, tenant)
    .ingestionRuns()
    .where({ connection_id: connectionId, source_id: sourceId })
    .orderBy('started_at', 'asc');
}

export async function markAbandonedMarketplaceRunsInterrupted(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  sourceId: string,
  supersededByRunId: string,
  now: Date
): Promise<string[]> {
  const rows = await marketplaceTables(conn, tenant)
    .ingestionRuns()
    .where({
      connection_id: connectionId,
      source_id: sourceId,
      status: 'running',
    })
    .andWhereNot({ run_id: supersededByRunId })
    .update({
      status: 'interrupted',
      failure_code: 'process_loss_superseded',
      failure_message: 'Run lease expired and was superseded by a recovery run.',
      superseded_by_run_id: supersededByRunId,
      completed_at: now,
      updated_at: now,
    })
    .returning('run_id');

  return rows.map((row) => row.run_id);
}

// ── Staged Pages & Row Rejections Persistence ──────────────────────────────

export interface CreateMarketplaceStagedPageInput {
  stagedPageId?: string;
  connectionId: string;
  sourceId: string;
  runId: string;
  pageSequence: number;
  requestedCheckpoint: string | null;
  expectedCheckpointVersion: string;
  nextCheckpoint: string | null;
  feedMode: MarketplaceFeedMode;
  completeness: MarketplaceCompleteness;
  coverageScope: Record<string, unknown>;
  recordCount: number;
  stagedAt?: Date;
}

export async function insertMarketplaceStagedPage(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateMarketplaceStagedPageInput
): Promise<MarketplaceStagedPageRow> {
  const stagedAt = input.stagedAt ?? new Date();
  const [row] = await marketplaceTables(conn, tenant)
    .stagedPages()
    .insert({
      tenant,
      ...(input.stagedPageId ? { staged_page_id: input.stagedPageId } : {}),
      connection_id: input.connectionId,
      source_id: input.sourceId,
      run_id: input.runId,
      page_sequence: input.pageSequence,
      requested_checkpoint: input.requestedCheckpoint,
      expected_checkpoint_version: input.expectedCheckpointVersion,
      next_checkpoint: input.nextCheckpoint,
      feed_mode: input.feedMode,
      completeness: input.completeness,
      coverage_scope: JSON.stringify(input.coverageScope) as unknown as Record<string, unknown>,
      record_count: input.recordCount,
      status: 'staged',
      staged_at: stagedAt,
      created_at: stagedAt,
      updated_at: stagedAt,
    })
    .returning('*');
  return row;
}

export async function markMarketplaceStagedPageCommitted(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  stagedPageId: string,
  counts: { acceptedCount: number; deduplicatedCount: number; rejectedCount: number },
  now: Date
): Promise<MarketplaceStagedPageRow | null> {
  const rows = await marketplaceTables(conn, tenant)
    .stagedPages()
    .where({ connection_id: connectionId, staged_page_id: stagedPageId })
    .update({
      status: 'committed',
      accepted_count: counts.acceptedCount,
      deduplicated_count: counts.deduplicatedCount,
      rejected_count: counts.rejectedCount,
      committed_at: now,
      updated_at: now,
    })
    .returning('*');
  return rows[0] ?? null;
}

export async function markMarketplaceStagedPageAborted(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  stagedPageId: string,
  abortReason: string,
  now: Date
): Promise<MarketplaceStagedPageRow | null> {
  const rows = await marketplaceTables(conn, tenant)
    .stagedPages()
    .where({ connection_id: connectionId, staged_page_id: stagedPageId })
    .update({
      status: 'aborted',
      abort_reason: abortReason,
      aborted_at: now,
      updated_at: now,
    })
    .returning('*');
  return rows[0] ?? null;
}

export async function abortUncommittedMarketplaceStagedPages(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  runIds: readonly string[],
  abortReason: string,
  now: Date
): Promise<number> {
  if (runIds.length === 0) {
    return 0;
  }
  return marketplaceTables(conn, tenant)
    .stagedPages()
    .where({ connection_id: connectionId, status: 'staged' })
    .whereIn('run_id', [...runIds])
    .update({
      status: 'aborted',
      abort_reason: abortReason,
      aborted_at: now,
      updated_at: now,
    });
}

export async function listMarketplaceStagedPages(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  runId: string
): Promise<MarketplaceStagedPageRow[]> {
  return marketplaceTables(conn, tenant)
    .stagedPages()
    .where({ connection_id: connectionId, run_id: runId })
    .orderBy('page_sequence', 'asc');
}

export interface CreateMarketplaceRowRejectionInput {
  connectionId: string;
  sourceId: string;
  runId: string;
  stagedPageId?: string | null;
  sourceEvidenceRef: string;
  externalId?: string | null;
  entityFamily?: MarketplaceEntityFamily | null;
  reason: string;
  field?: string | null;
  details?: Record<string, unknown>;
}

export async function insertMarketplaceRowRejections(
  conn: Knex | Knex.Transaction,
  tenant: string,
  inputs: readonly CreateMarketplaceRowRejectionInput[],
  now: Date = new Date()
): Promise<MarketplaceRowRejectionRow[]> {
  if (inputs.length === 0) {
    return [];
  }
  const rows = await marketplaceTables(conn, tenant)
    .rowRejections()
    .insert(
      inputs.map((input) => ({
        tenant,
        connection_id: input.connectionId,
        source_id: input.sourceId,
        run_id: input.runId,
        staged_page_id: input.stagedPageId ?? null,
        source_evidence_ref: input.sourceEvidenceRef,
        external_id: input.externalId ?? null,
        entity_family: input.entityFamily ?? null,
        reason: input.reason,
        field: input.field ?? null,
        details: JSON.stringify(input.details ?? {}) as unknown as Record<string, unknown>,
        created_at: now,
      }))
    )
    .returning('*');
  return rows;
}

export async function listMarketplaceRowRejections(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  runId: string
): Promise<MarketplaceRowRejectionRow[]> {
  return marketplaceTables(conn, tenant)
    .rowRejections()
    .where({ connection_id: connectionId, run_id: runId })
    .orderBy('created_at', 'asc');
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
