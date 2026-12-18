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

export async function getMarketplaceSource(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _sourceId: string
): Promise<MarketplaceSourceRow | null> {
  return null;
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

export async function upsertMarketplaceExternalIdentity(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreateMarketplaceExternalIdentityInput & { now?: Date }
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

export async function insertMarketplaceObservationDeduplicated(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreateMarketplaceObservationInput
): Promise<{ inserted: boolean; row: MarketplaceObservationRow | null }> {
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

export async function ensureMarketplaceStreamCheckpoint(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _sourceId: string,
  _now?: Date
): Promise<void> {
  return editionUnavailable();
}

export async function getMarketplaceStreamCheckpoint(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _sourceId: string,
  _options?: { forUpdate?: boolean }
): Promise<MarketplaceStreamCheckpointRow | null> {
  return null;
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

export async function tryCommitMarketplaceCheckpointCas(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CommitMarketplaceCheckpointCasInput
): Promise<MarketplaceStreamCheckpointRow | null> {
  return editionUnavailable();
}

export async function releaseMarketplaceStreamLease(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _sourceId: string,
  _runId: string,
  _now?: Date
): Promise<boolean> {
  return editionUnavailable();
}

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
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreateMarketplaceIngestionRunInput
): Promise<MarketplaceIngestionRunRow> {
  return editionUnavailable();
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
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _runId: string,
  _input: UpdateMarketplaceIngestionRunInput
): Promise<MarketplaceIngestionRunRow | null> {
  return editionUnavailable();
}

export async function getMarketplaceIngestionRun(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _runId: string
): Promise<MarketplaceIngestionRunRow | null> {
  return null;
}

export async function listMarketplaceIngestionRuns(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _sourceId: string
): Promise<MarketplaceIngestionRunRow[]> {
  return [];
}

export async function markAbandonedMarketplaceRunsInterrupted(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _sourceId: string,
  _supersededByRunId: string,
  _now: Date
): Promise<string[]> {
  return editionUnavailable();
}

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
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: CreateMarketplaceStagedPageInput
): Promise<MarketplaceStagedPageRow> {
  return editionUnavailable();
}

export async function markMarketplaceStagedPageCommitted(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _stagedPageId: string,
  _counts: { acceptedCount: number; deduplicatedCount: number; rejectedCount: number },
  _now: Date
): Promise<MarketplaceStagedPageRow | null> {
  return editionUnavailable();
}

export async function markMarketplaceStagedPageAborted(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _stagedPageId: string,
  _abortReason: string,
  _now: Date
): Promise<MarketplaceStagedPageRow | null> {
  return editionUnavailable();
}

export async function abortUncommittedMarketplaceStagedPages(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _runIds: readonly string[],
  _abortReason: string,
  _now: Date
): Promise<number> {
  return editionUnavailable();
}

export async function listMarketplaceStagedPages(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _runId: string
): Promise<MarketplaceStagedPageRow[]> {
  return [];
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
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _inputs: readonly CreateMarketplaceRowRejectionInput[],
  _now?: Date
): Promise<MarketplaceRowRejectionRow[]> {
  return editionUnavailable();
}

export async function listMarketplaceRowRejections(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _runId: string
): Promise<MarketplaceRowRejectionRow[]> {
  return [];
}

export async function resolveMarketplaceConnectionSecret(
  _tenant: string,
  _credentialSecretRefs: Readonly<Record<string, string>>,
  _credentialKey: string
): Promise<string> {
  return editionUnavailable();
}
