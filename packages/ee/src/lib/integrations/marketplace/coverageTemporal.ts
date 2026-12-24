/**
 * Community Edition inert stub for marketplace exact-scope coverage tracking
 * and temporal evidence reads. Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import {
  MarketplaceProviderRegistryError,
  type MarketplaceCompleteness,
  type MarketplaceConnectionStatus,
  type MarketplaceEffectiveDateBasis,
  type MarketplaceEntityFamily,
  type MarketplaceFeedMode,
  type MarketplaceIdentityStatus,
  type MarketplaceReaderResponse,
  type MarketplaceRemovalSemantics,
  type MarketplaceSourceStatus,
  type MarketplaceStreamDescriptor,
  type MarketplaceValueStatus,
} from './contracts';
import type {
  MarketplaceConnectionRow,
  MarketplaceExternalIdentityRow,
  MarketplaceIngestionRunStatus,
  MarketplaceObservationRow,
  MarketplaceScopeCoverageRow,
  MarketplaceSourceRow,
} from './evidenceRepository';

const EDITION_ERROR_MESSAGE =
  'Marketplace coverage and temporal evidence services are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceProviderRegistryError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

export type MarketplaceEffectiveEvidenceStatus = MarketplaceValueStatus | 'unobserved';

export type MarketplaceRemovalProvenance =
  | 'explicit_event'
  | 'inferred_complete_snapshot_absence';

export type MarketplaceObservationProvenance =
  | 'source_record'
  | 'explicit_event'
  | 'inferred_complete_snapshot_absence';

export type MarketplaceStalenessReason =
  | 'connection_inactive'
  | 'source_inactive'
  | 'never_completed_authoritatively'
  | 'stale_window_exceeded'
  | 'explicit_stale_observation';

export type AbsenceRemovalIneligibilityReason =
  | 'removal_semantics_not_snapshot_absence'
  | 'feed_mode_not_snapshot'
  | 'scope_mismatch'
  | 'non_authoritative_coverage'
  | 'not_terminal_completion'
  | 'final_page_not_complete'
  | 'unknown_completeness_in_sweep'
  | 'unresolved_row_rejections'
  | 'incomplete_sweep_start';

export interface EvaluateAbsenceRemovalEligibilityInput {
  readonly removalSemantics: MarketplaceRemovalSemantics;
  readonly feedMode: MarketplaceFeedMode;
  readonly responseFeedMode: MarketplaceFeedMode;
  readonly scopeMatches: boolean;
  readonly allPagesAuthoritative: boolean;
  readonly reachedTerminalCompletion: boolean;
  readonly finalPageCompleteness: MarketplaceCompleteness;
  readonly hadUnknownCompleteness: boolean;
  readonly hadRowRejections: boolean;
  readonly startedFromBeginning: boolean;
}

export interface AbsenceRemovalEligibilityResult {
  readonly eligible: boolean;
  readonly reasons: readonly AbsenceRemovalIneligibilityReason[];
}

export interface EvaluateCompleteCoverageUpdateInput {
  readonly responseFeedMode: MarketplaceFeedMode;
  readonly scopeMatches: boolean;
  readonly allPagesAuthoritative: boolean;
  readonly pageAuthoritative: boolean;
  readonly reachedTerminalCompletion: boolean;
  readonly finalPageCompleteness: MarketplaceCompleteness;
  readonly hadUnknownCompleteness: boolean;
  readonly hadRowRejections: boolean;
  readonly startedFromBeginning: boolean;
}

export interface MarketplaceScopeHealth {
  readonly tenant: string;
  readonly connectionId: string;
  readonly sourceId: string;
  readonly accountScope: string;
  readonly providerNamespace: string;
  readonly streamKey: string;
  readonly feedMode: MarketplaceFeedMode;
  readonly removalSemantics: MarketplaceRemovalSemantics;
  readonly connectionStatus: MarketplaceConnectionStatus;
  readonly sourceStatus: MarketplaceSourceStatus;
  readonly latestRunId: string | null;
  readonly latestRunStatus: MarketplaceIngestionRunStatus | null;
  readonly latestCommittedAt: string | null;
  readonly latestFeedMode: MarketplaceFeedMode | null;
  readonly latestCompleteness: MarketplaceCompleteness | null;
  readonly latestAuthoritative: boolean;
  readonly latestWindowStart: string | null;
  readonly latestWindowEnd: string | null;
  readonly latestCoverageScope: Readonly<Record<string, unknown>>;
  readonly latestFailureCode: string | null;
  readonly latestFailureAt: string | null;
  readonly lastCompleteRunId: string | null;
  readonly lastCompleteAt: string | null;
  readonly lastCompleteFeedMode: MarketplaceFeedMode | null;
  readonly lastCompleteWindowStart: string | null;
  readonly lastCompleteWindowEnd: string | null;
  readonly lastCompleteCoverageScope: Readonly<Record<string, unknown>>;
  readonly lastInferredRemovalCount: number;
  readonly lastInferredRemovalAt: string | null;
  readonly isStale: boolean;
  readonly stalenessReasons: readonly MarketplaceStalenessReason[];
  readonly ageSinceLastCompleteMs: number | null;
}

export interface MarketplaceObservationEffectiveBounds {
  readonly isInterval: boolean;
  readonly anchorMs: number;
  readonly anchorIso: string;
  readonly effectiveStartIso: string | null;
  readonly effectiveEndMs: number | null;
  readonly effectiveEndIso: string | null;
  readonly effectiveKey: string;
}

export interface MarketplaceTemporalIngestionClassification {
  readonly isLateArrival: boolean;
  readonly isOutOfOrderObservedAt: boolean;
  readonly isEffectiveRevision: boolean;
  readonly supersededObservationIds: readonly string[];
  readonly provenance: MarketplaceObservationProvenance;
  readonly removalReason: MarketplaceRemovalProvenance | null;
}

export interface MarketplaceAnnotatedObservation {
  readonly observation: MarketplaceObservationRow;
  readonly bounds: MarketplaceObservationEffectiveBounds;
  readonly observedAtIso: string;
  readonly provenance: MarketplaceObservationProvenance;
  readonly removalProvenance: MarketplaceRemovalProvenance | null;
  readonly isSuperseded: boolean;
  readonly supersededByObservationId: string | null;
  readonly supersededObservationIds: readonly string[];
  readonly isLateArrival: boolean;
  readonly isOutOfOrderObservedAt: boolean;
}

export interface MarketplaceResolvedEvidence {
  readonly found: boolean;
  readonly tenant: string;
  readonly connectionId: string;
  readonly identityId: string;
  readonly identity: MarketplaceExternalIdentityRow | null;
  readonly measure: string;
  readonly asOfEffectiveAt: string;
  readonly asOfObservedAt: string | null;
  readonly observation: MarketplaceObservationRow | null;
  readonly lastGoodObservation: MarketplaceObservationRow | null;
  readonly observedStatus: MarketplaceValueStatus | null;
  readonly effectiveStatus: MarketplaceEffectiveEvidenceStatus;
  readonly effectiveDateBasis: MarketplaceEffectiveDateBasis | null;
  readonly effectiveAt: string | null;
  readonly effectiveStart: string | null;
  readonly effectiveEnd: string | null;
  readonly observedAt: string | null;
  readonly provenance: MarketplaceObservationProvenance | null;
  readonly removalProvenance: MarketplaceRemovalProvenance | null;
  readonly isStale: boolean;
  readonly stalenessReasons: readonly MarketplaceStalenessReason[];
  readonly supersededEarlierCount: number;
  readonly supersededObservationIds: readonly string[];
  readonly arrivedLate: boolean;
  readonly outOfOrderObservedAt: boolean;
  readonly scopeHealth: MarketplaceScopeHealth | null;
}

export interface MarketplaceObservedPageEntry {
  readonly identity: MarketplaceExternalIdentityRow;
  readonly entityFamily: MarketplaceEntityFamily;
  readonly measure: string;
  readonly valueStatus: MarketplaceValueStatus;
  readonly observedAt: string;
  readonly inserted: boolean;
  readonly observation: MarketplaceObservationRow | null;
}

export interface CommitMarketplacePageCoverageInput {
  readonly connection: MarketplaceConnectionRow;
  readonly source: MarketplaceSourceRow;
  readonly stream: MarketplaceStreamDescriptor;
  readonly runId: string;
  readonly pageSequence: number;
  readonly requestedCheckpoint: string | null;
  readonly response: MarketplaceReaderResponse;
  readonly observedEntries: readonly MarketplaceObservedPageEntry[];
  readonly rowRejectionCount: number;
  readonly willTruncateByMaxPages: boolean;
  readonly now: Date;
}

export interface CommitMarketplacePageCoverageResult {
  readonly coverage: MarketplaceScopeCoverageRow;
  readonly snapshotCycleId: string | null;
  readonly removalEligibility: AbsenceRemovalEligibilityResult | null;
  readonly inferredRemovals: readonly MarketplaceObservationRow[];
  readonly completeCoverageUpdated: boolean;
}

export interface GetMarketplaceScopeHealthOptions {
  readonly asOfNow?: Date | string;
  readonly staleAfterMs?: number;
}

export interface ListMarketplaceScopeHealthFilter extends GetMarketplaceScopeHealthOptions {
  readonly connectionId?: string;
  readonly accountScope?: string;
  readonly providerNamespace?: string;
  readonly streamKey?: string;
}

export interface ReadAsOfMarketplaceEvidenceInput {
  readonly connectionId: string;
  readonly identityId: string;
  readonly measure: string;
  readonly asOfEffectiveAt: Date | string;
  readonly asOfObservedAt?: Date | string | null;
  readonly asOfNow?: Date | string | null;
  readonly staleAfterMs?: number;
  readonly sourceId?: string;
}

export interface ReadAsOfMarketplaceScopeEvidenceInput {
  readonly connectionId: string;
  readonly asOfEffectiveAt: Date | string;
  readonly asOfObservedAt?: Date | string | null;
  readonly asOfNow?: Date | string | null;
  readonly staleAfterMs?: number;
  readonly sourceId?: string;
  readonly accountScope?: string;
  readonly providerNamespace?: string;
  readonly entityFamily?: MarketplaceEntityFamily;
  readonly measure?: string;
}

export interface ReadLatestMarketplaceEvidenceInput {
  readonly connectionId: string;
  readonly identityId: string;
  readonly measure: string;
  readonly asOfNow?: Date | string;
  readonly asOfObservedAt?: Date | string | null;
  readonly staleAfterMs?: number;
  readonly sourceId?: string;
}

export interface ReadLatestMarketplaceScopeEvidenceInput {
  readonly connectionId: string;
  readonly asOfNow?: Date | string;
  readonly asOfObservedAt?: Date | string | null;
  readonly staleAfterMs?: number;
  readonly sourceId?: string;
  readonly accountScope?: string;
  readonly providerNamespace?: string;
  readonly entityFamily?: MarketplaceEntityFamily;
  readonly measure?: string;
}

export interface ReadMarketplaceObservationHistoryInput {
  readonly connectionId: string;
  readonly identityId?: string;
  readonly measure?: string;
  readonly sourceId?: string;
  readonly accountScope?: string;
  readonly providerNamespace?: string;
  readonly entityFamily?: MarketplaceEntityFamily;
}

function emptyResolvedEvidence(
  tenant: string,
  connectionId: string,
  identityId: string,
  measure: string,
  asOfEffectiveAt: Date | string,
  asOfObservedAt?: Date | string | null
): MarketplaceResolvedEvidence {
  return {
    found: false,
    tenant,
    connectionId,
    identityId,
    identity: null,
    measure,
    asOfEffectiveAt:
      asOfEffectiveAt instanceof Date ? asOfEffectiveAt.toISOString() : String(asOfEffectiveAt),
    asOfObservedAt:
      asOfObservedAt instanceof Date
        ? asOfObservedAt.toISOString()
        : (asOfObservedAt ?? null),
    observation: null,
    lastGoodObservation: null,
    observedStatus: null,
    effectiveStatus: 'unobserved',
    effectiveDateBasis: null,
    effectiveAt: null,
    effectiveStart: null,
    effectiveEnd: null,
    observedAt: null,
    provenance: null,
    removalProvenance: null,
    isStale: false,
    stalenessReasons: [],
    supersededEarlierCount: 0,
    supersededObservationIds: [],
    arrivedLate: false,
    outOfOrderObservedAt: false,
    scopeHealth: null,
  };
}

export function evaluateAbsenceRemovalEligibility(
  _input: EvaluateAbsenceRemovalEligibilityInput
): AbsenceRemovalEligibilityResult {
  return editionUnavailable();
}

export function isCompleteAuthoritativeCoverageUpdate(
  _input: EvaluateCompleteCoverageUpdateInput
): boolean {
  return editionUnavailable();
}

export function evaluateScopeStaleness(_params: {
  connectionStatus: MarketplaceConnectionStatus;
  sourceStatus: MarketplaceSourceStatus;
  lastCompleteAt: Date | string | null;
  asOfNow: Date | string;
  staleAfterMs?: number;
}): {
  isStale: boolean;
  reasons: readonly MarketplaceStalenessReason[];
  ageSinceLastCompleteMs: number | null;
} {
  return editionUnavailable();
}

export function resolveMarketplaceObservationEffectiveBounds(
  _obs: Pick<
    MarketplaceObservationRow,
    'effective_at' | 'effective_start' | 'effective_end' | 'effective_date_basis' | 'observed_at'
  >
): MarketplaceObservationEffectiveBounds {
  return editionUnavailable();
}

export function compareMarketplaceObservationsByPrecedence(
  _a: MarketplaceObservationRow,
  _b: MarketplaceObservationRow
): number {
  return editionUnavailable();
}

export function classifyObservationTemporalIngestion(
  _incoming: Pick<
    MarketplaceObservationRow,
    | 'effective_at'
    | 'effective_start'
    | 'effective_end'
    | 'effective_date_basis'
    | 'observed_at'
    | 'value_status'
  >,
  _existingForMeasure: readonly MarketplaceObservationRow[]
): MarketplaceTemporalIngestionClassification {
  return editionUnavailable();
}

export function annotateMarketplaceObservationHistory(
  _observations: readonly MarketplaceObservationRow[]
): MarketplaceAnnotatedObservation[] {
  return [];
}

export function resolveMarketplaceObservationAsOf(_params: {
  tenant: string;
  connectionId: string;
  identityId: string;
  identity?: MarketplaceExternalIdentityRow | null;
  measure: string;
  observations: readonly MarketplaceObservationRow[];
  asOfEffectiveAt: Date | string;
  asOfObservedAt?: Date | string | null;
  scopeHealth?: MarketplaceScopeHealth | null;
}): MarketplaceResolvedEvidence {
  return editionUnavailable();
}

export function resolveMarketplaceLatestIdentityStatus(
  _currentStatus: MarketplaceIdentityStatus,
  _observationsForIdentity: readonly MarketplaceObservationRow[]
): MarketplaceIdentityStatus {
  return editionUnavailable();
}

export async function ensureMarketplaceScopeCoverage(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _source: MarketplaceSourceRow,
  _now?: Date
): Promise<void> {
  return editionUnavailable();
}

export async function getMarketplaceScopeCoverage(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _sourceId: string,
  _options?: { forUpdate?: boolean }
): Promise<MarketplaceScopeCoverageRow | null> {
  return null;
}

export async function recordMarketplaceScopeRunStatus(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _source: MarketplaceSourceRow,
  _input: {
    runId: string;
    runStatus: MarketplaceIngestionRunStatus;
    failureCode?: string | null;
    now: Date;
  }
): Promise<void> {
  return editionUnavailable();
}

export async function getMarketplaceScopeHealth(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _connectionId: string,
  _sourceId: string,
  _options?: GetMarketplaceScopeHealthOptions
): Promise<MarketplaceScopeHealth | null> {
  return null;
}

export async function listMarketplaceScopeHealth(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _filter?: ListMarketplaceScopeHealthFilter
): Promise<MarketplaceScopeHealth[]> {
  return [];
}

export async function commitMarketplacePageCoverageAndRemovals(
  _trx: Knex.Transaction,
  _tenant: string,
  _input: CommitMarketplacePageCoverageInput
): Promise<CommitMarketplacePageCoverageResult> {
  return editionUnavailable();
}

export async function readAsOfMarketplaceEvidence(
  _conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadAsOfMarketplaceEvidenceInput
): Promise<MarketplaceResolvedEvidence> {
  return emptyResolvedEvidence(
    tenant,
    input.connectionId,
    input.identityId,
    input.measure,
    input.asOfEffectiveAt,
    input.asOfObservedAt
  );
}

export async function readAsOfMarketplaceScopeEvidence(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReadAsOfMarketplaceScopeEvidenceInput
): Promise<MarketplaceResolvedEvidence[]> {
  return [];
}

export async function readLatestMarketplaceEvidence(
  _conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadLatestMarketplaceEvidenceInput
): Promise<MarketplaceResolvedEvidence> {
  return emptyResolvedEvidence(
    tenant,
    input.connectionId,
    input.identityId,
    input.measure,
    input.asOfNow ?? new Date(),
    input.asOfObservedAt
  );
}

export async function readLatestMarketplaceScopeEvidence(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReadLatestMarketplaceScopeEvidenceInput
): Promise<MarketplaceResolvedEvidence[]> {
  return [];
}

export async function readMarketplaceObservationHistory(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReadMarketplaceObservationHistoryInput
): Promise<MarketplaceAnnotatedObservation[]> {
  return [];
}
