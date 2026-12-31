/**
 * Exact-scope coverage & completeness tracking, complete-snapshot absence
 * removal inference, and bitemporal as-of / latest / history reads
 * (plan pl-1c2265e9, slice S3, features F007, F008).
 *
 * Dark posture: interprets and queries stored evidence only; zero routes,
 * menus, UI, schedules, or default registered providers.
 * All DB queries flow through `tenantDb(conn, tenant)`.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type {
  MarketplaceCompleteness,
  MarketplaceConnectionStatus,
  MarketplaceEffectiveDateBasis,
  MarketplaceEntityFamily,
  MarketplaceFeedMode,
  MarketplaceIdentityStatus,
  MarketplaceReaderResponse,
  MarketplaceRemovalSemantics,
  MarketplaceSourceStatus,
  MarketplaceStreamDescriptor,
  MarketplaceValueStatus,
} from './contracts';
import {
  MARKETPLACE_TABLES,
  getMarketplaceConnection,
  getMarketplaceSource,
  insertMarketplaceObservationDeduplicated,
  marketplaceTables,
  type MarketplaceConnectionRow,
  type MarketplaceExternalIdentityRow,
  type MarketplaceIngestionRunStatus,
  type MarketplaceObservationRow,
  type MarketplaceScopeCoverageRow,
  type MarketplaceSourceRow,
} from './evidenceRepository';
import { computeMarketplaceContentFingerprint } from './fingerprint';

// ── Types & Constants ────────────────────────────────────────────────────────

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

// ── Internal Time & Metadata Helpers ─────────────────────────────────────────

function toMs(value: Date | string): number {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new RangeError(`Invalid timestamp "${String(value)}".`);
  }
  return ms;
}

function toOptionalIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return new Date(toMs(value)).toISOString();
}

function toOptionalDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  return new Date(toMs(value));
}

function isGoodObservationStatus(status: MarketplaceValueStatus): boolean {
  return status === 'present' || status === 'explicit_zero';
}

interface StoredMarketplaceObservationMeta {
  provenance?: MarketplaceObservationProvenance;
  removalReason?: MarketplaceRemovalProvenance | null;
  isLateArrival?: boolean;
  isOutOfOrderObservedAt?: boolean;
  isEffectiveRevision?: boolean;
  supersededObservationIds?: string[];
  snapshotCycleId?: string | null;
  runId?: string | null;
}

function extractStoredMarketplaceMeta(
  obs: Pick<MarketplaceObservationRow, 'payload_metadata'>
): StoredMarketplaceObservationMeta {
  const meta = obs.payload_metadata;
  if (!meta || typeof meta !== 'object') return {};
  const inner = (meta as Record<string, unknown>)._marketplace;
  if (!inner || typeof inner !== 'object') return {};
  return inner as StoredMarketplaceObservationMeta;
}

// ── Pure Eligibility & Coverage Functions ────────────────────────────────────

/**
 * Pure strict-eligibility check for complete-snapshot absence removal inference.
 * Returns every unmet condition so callers and conformance suites can assert
 * exact reasons why absence inference was allowed or blocked.
 */
export function evaluateAbsenceRemovalEligibility(
  input: EvaluateAbsenceRemovalEligibilityInput
): AbsenceRemovalEligibilityResult {
  const reasons: AbsenceRemovalIneligibilityReason[] = [];

  if (input.removalSemantics !== 'complete_snapshot_absence') {
    reasons.push('removal_semantics_not_snapshot_absence');
  }
  if (input.feedMode !== 'snapshot' || input.responseFeedMode !== 'snapshot') {
    reasons.push('feed_mode_not_snapshot');
  }
  if (!input.scopeMatches) {
    reasons.push('scope_mismatch');
  }
  if (!input.allPagesAuthoritative) {
    reasons.push('non_authoritative_coverage');
  }
  if (!input.reachedTerminalCompletion) {
    reasons.push('not_terminal_completion');
  }
  if (input.finalPageCompleteness !== 'complete') {
    reasons.push('final_page_not_complete');
  }
  if (input.hadUnknownCompleteness) {
    reasons.push('unknown_completeness_in_sweep');
  }
  if (input.hadRowRejections) {
    reasons.push('unresolved_row_rejections');
  }
  if (!input.startedFromBeginning) {
    reasons.push('incomplete_sweep_start');
  }

  return {
    eligible: reasons.length === 0,
    reasons,
  };
}

/**
 * Pure check determining whether the committed page completes an authoritative,
 * clean scope coverage update that may advance `last_complete_*` metadata.
 * Partial, unknown, non-authoritative, truncated, or row-rejected sweeps never
 * overwrite last-known complete authoritative coverage.
 */
export function isCompleteAuthoritativeCoverageUpdate(
  input: EvaluateCompleteCoverageUpdateInput
): boolean {
  if (!input.scopeMatches || input.finalPageCompleteness !== 'complete') {
    return false;
  }
  if (input.responseFeedMode === 'snapshot') {
    return (
      input.reachedTerminalCompletion &&
      input.startedFromBeginning &&
      input.allPagesAuthoritative &&
      !input.hadUnknownCompleteness &&
      !input.hadRowRejections
    );
  }
  // Delta stream: must be authoritative, complete, and without row rejections on this page.
  return input.pageAuthoritative && !input.hadRowRejections;
}

/**
 * Pure staleness evaluator for a scope coverage snapshot combined with
 * connection/source status and optional freshness threshold.
 */
export function evaluateScopeStaleness(params: {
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
  const reasons: MarketplaceStalenessReason[] = [];
  if (params.connectionStatus !== 'active') {
    reasons.push('connection_inactive');
  }
  if (params.sourceStatus !== 'active') {
    reasons.push('source_inactive');
  }

  const nowMs = toMs(params.asOfNow);
  const lastCompleteMs = params.lastCompleteAt !== null ? toMs(params.lastCompleteAt) : null;
  const ageSinceLastCompleteMs = lastCompleteMs !== null ? Math.max(0, nowMs - lastCompleteMs) : null;

  if (params.staleAfterMs !== undefined) {
    if (!Number.isFinite(params.staleAfterMs) || params.staleAfterMs < 0) {
      throw new RangeError(
        `staleAfterMs must be a non-negative finite number; received ${String(params.staleAfterMs)}.`
      );
    }
    if (lastCompleteMs === null) {
      reasons.push('never_completed_authoritatively');
    } else if (nowMs - lastCompleteMs > params.staleAfterMs) {
      reasons.push('stale_window_exceeded');
    }
  }

  return {
    isStale: reasons.length > 0,
    reasons,
    ageSinceLastCompleteMs,
  };
}

// ── Pure Bitemporal Resolution & History Functions ───────────────────────────

/**
 * Compute normalized effective bounds for an observation.
 * Enforces non-backdating for `first_observed` observations: even if an external
 * caller inserted an earlier effective date, `first_observed` can never become
 * active before its `observed_at` timestamp.
 */
export function resolveMarketplaceObservationEffectiveBounds(
  obs: Pick<
    MarketplaceObservationRow,
    'effective_at' | 'effective_start' | 'effective_end' | 'effective_date_basis' | 'observed_at'
  >
): MarketplaceObservationEffectiveBounds {
  const observedMs = toMs(obs.observed_at);

  if (obs.effective_start !== null) {
    const rawStartMs = toMs(obs.effective_start);
    const anchorMs =
      obs.effective_date_basis === 'first_observed'
        ? Math.max(rawStartMs, observedMs)
        : rawStartMs;
    const endMs = obs.effective_end !== null ? toMs(obs.effective_end) : null;
    const anchorIso = new Date(anchorMs).toISOString();
    const endIso = endMs !== null ? new Date(endMs).toISOString() : null;
    return {
      isInterval: true,
      anchorMs,
      anchorIso,
      effectiveStartIso: anchorIso,
      effectiveEndMs: endMs,
      effectiveEndIso: endIso,
      effectiveKey: `interval:${anchorMs}:${endMs ?? 'open'}`,
    };
  }

  if (obs.effective_at !== null) {
    const rawPointMs = toMs(obs.effective_at);
    const anchorMs =
      obs.effective_date_basis === 'first_observed'
        ? Math.max(rawPointMs, observedMs)
        : rawPointMs;
    const anchorIso = new Date(anchorMs).toISOString();
    return {
      isInterval: false,
      anchorMs,
      anchorIso,
      effectiveStartIso: null,
      effectiveEndMs: null,
      effectiveEndIso: null,
      effectiveKey: `point:${anchorMs}`,
    };
  }

  // Neither effective_start nor effective_at provided -> anchor at observed_at without backdating.
  const anchorIso = new Date(observedMs).toISOString();
  return {
    isInterval: false,
    anchorMs: observedMs,
    anchorIso,
    effectiveStartIso: null,
    effectiveEndMs: null,
    effectiveEndIso: null,
    effectiveKey: `point:${observedMs}`,
  };
}

function observationMatchesEffectiveAt(
  bounds: MarketplaceObservationEffectiveBounds,
  asOfEffectiveMs: number
): boolean {
  if (bounds.isInterval) {
    if (bounds.effectiveEndMs !== null && bounds.anchorMs >= bounds.effectiveEndMs) {
      return false;
    }
    return (
      asOfEffectiveMs >= bounds.anchorMs &&
      (bounds.effectiveEndMs === null || asOfEffectiveMs < bounds.effectiveEndMs)
    );
  }
  return bounds.anchorMs <= asOfEffectiveMs;
}

/**
 * Deterministic descending precedence comparator:
 *   1. Latest effective anchor timestamp DESC
 *   2. Latest observed_at DESC (late correction / revision wins for same effective instant/interval)
 *   3. Latest created_at DESC
 *   4. Lexicographically largest observation_id DESC
 */
export function compareMarketplaceObservationsByPrecedence(
  a: MarketplaceObservationRow,
  b: MarketplaceObservationRow
): number {
  const aBounds = resolveMarketplaceObservationEffectiveBounds(a);
  const bBounds = resolveMarketplaceObservationEffectiveBounds(b);
  if (bBounds.anchorMs !== aBounds.anchorMs) {
    return bBounds.anchorMs - aBounds.anchorMs;
  }
  const aObserved = toMs(a.observed_at);
  const bObserved = toMs(b.observed_at);
  if (bObserved !== aObserved) {
    return bObserved - aObserved;
  }
  const aCreated = toMs(a.created_at);
  const bCreated = toMs(b.created_at);
  if (bCreated !== aCreated) {
    return bCreated - aCreated;
  }
  return b.observation_id.localeCompare(a.observation_id);
}

/**
 * Ingestion-time classifier that compares an incoming observation against
 * already-stored observations for the same `(identity_id, measure)`.
 */
export function classifyObservationTemporalIngestion(
  incoming: Pick<
    MarketplaceObservationRow,
    | 'effective_at'
    | 'effective_start'
    | 'effective_end'
    | 'effective_date_basis'
    | 'observed_at'
    | 'value_status'
  >,
  existingForMeasure: readonly MarketplaceObservationRow[]
): MarketplaceTemporalIngestionClassification {
  const incomingBounds = resolveMarketplaceObservationEffectiveBounds(incoming);
  const incomingObservedMs = toMs(incoming.observed_at);

  let maxExistingAnchorMs = -Infinity;
  let maxExistingObservedMs = -Infinity;
  let isEffectiveRevision = false;
  const supersededObservationIds: string[] = [];

  for (const existing of existingForMeasure) {
    const existingBounds = resolveMarketplaceObservationEffectiveBounds(existing);
    const existingObservedMs = toMs(existing.observed_at);

    if (existingBounds.anchorMs > maxExistingAnchorMs) {
      maxExistingAnchorMs = existingBounds.anchorMs;
    }
    if (existingObservedMs > maxExistingObservedMs) {
      maxExistingObservedMs = existingObservedMs;
    }

    if (existingBounds.effectiveKey === incomingBounds.effectiveKey) {
      isEffectiveRevision = true;
      if (incomingObservedMs >= existingObservedMs) {
        supersededObservationIds.push(existing.observation_id);
      }
    }
  }

  const isLateHistorical =
    existingForMeasure.length > 0 && incomingBounds.anchorMs < maxExistingAnchorMs;
  const isLateCorrection = supersededObservationIds.length > 0;
  const isLateArrival = isLateHistorical || isLateCorrection;
  const isOutOfOrderObservedAt =
    existingForMeasure.length > 0 && incomingObservedMs < maxExistingObservedMs;

  const provenance: MarketplaceObservationProvenance =
    incoming.value_status === 'removed' ? 'explicit_event' : 'source_record';
  const removalReason: MarketplaceRemovalProvenance | null =
    incoming.value_status === 'removed' ? 'explicit_event' : null;

  return {
    isLateArrival,
    isOutOfOrderObservedAt,
    isEffectiveRevision,
    supersededObservationIds,
    provenance,
    removalReason,
  };
}

/**
 * Annotate all retained observations for a `(identity_id, measure)` with
 * supersession chains, late-arrival flags, out-of-order flags, and provenance.
 * Returned ordered by `(effectiveAnchor ASC, observed_at ASC, created_at ASC, observation_id ASC)`.
 */
export function annotateMarketplaceObservationHistory(
  observations: readonly MarketplaceObservationRow[]
): MarketplaceAnnotatedObservation[] {
  if (observations.length === 0) {
    return [];
  }

  // Group by effectiveKey to compute exact same-effective supersession chains.
  const byEffectiveKey = new Map<string, MarketplaceObservationRow[]>();
  const boundsById = new Map<string, MarketplaceObservationEffectiveBounds>();
  for (const obs of observations) {
    const bounds = resolveMarketplaceObservationEffectiveBounds(obs);
    boundsById.set(obs.observation_id, bounds);
    const bucket = byEffectiveKey.get(bounds.effectiveKey) ?? [];
    bucket.push(obs);
    byEffectiveKey.set(bounds.effectiveKey, bucket);
  }

  const winnerByEffectiveKey = new Map<string, MarketplaceObservationRow>();
  const supersededIdsByObsId = new Map<string, string[]>();
  for (const [key, group] of byEffectiveKey.entries()) {
    const sortedDesc = [...group].sort(compareMarketplaceObservationsByPrecedence);
    winnerByEffectiveKey.set(key, sortedDesc[0]);
    for (let i = 0; i < sortedDesc.length; i += 1) {
      const current = sortedDesc[i];
      const lowerIds = sortedDesc.slice(i + 1).map((row) => row.observation_id);
      supersededIdsByObsId.set(current.observation_id, lowerIds);
    }
  }

  // Compute arrival-order late / out-of-order indicators across the full history.
  const byArrivalOrder = [...observations].sort((a, b) => {
    const aCreated = toMs(a.created_at);
    const bCreated = toMs(b.created_at);
    if (aCreated !== bCreated) return aCreated - bCreated;
    return a.observation_id.localeCompare(b.observation_id);
  });

  const derivedLateById = new Map<string, boolean>();
  const derivedOutOfOrderById = new Map<string, boolean>();
  let seenMaxAnchorMs = -Infinity;
  let seenMaxObservedMs = -Infinity;
  const seenByEffectiveKey = new Map<string, number>();

  for (let i = 0; i < byArrivalOrder.length; i += 1) {
    const obs = byArrivalOrder[i];
    const bounds = boundsById.get(obs.observation_id)!;
    const obsMs = toMs(obs.observed_at);

    const priorMaxObsForKey = seenByEffectiveKey.get(bounds.effectiveKey);
    const arrivedAsHistoricalLate = i > 0 && bounds.anchorMs < seenMaxAnchorMs;
    const arrivedAsCorrection = priorMaxObsForKey !== undefined && obsMs >= priorMaxObsForKey;
    const arrivedOutOfOrder = i > 0 && obsMs < seenMaxObservedMs;

    derivedLateById.set(obs.observation_id, arrivedAsHistoricalLate || arrivedAsCorrection);
    derivedOutOfOrderById.set(obs.observation_id, arrivedOutOfOrder);

    if (bounds.anchorMs > seenMaxAnchorMs) seenMaxAnchorMs = bounds.anchorMs;
    if (obsMs > seenMaxObservedMs) seenMaxObservedMs = obsMs;
    if (priorMaxObsForKey === undefined || obsMs > priorMaxObsForKey) {
      seenByEffectiveKey.set(bounds.effectiveKey, obsMs);
    }
  }

  const annotated: MarketplaceAnnotatedObservation[] = observations.map((obs) => {
    const bounds = boundsById.get(obs.observation_id)!;
    const winner = winnerByEffectiveKey.get(bounds.effectiveKey)!;
    const storedMeta = extractStoredMarketplaceMeta(obs);
    const provenance: MarketplaceObservationProvenance =
      storedMeta.provenance ??
      (obs.value_status === 'removed' ? 'explicit_event' : 'source_record');
    const removalProvenance: MarketplaceRemovalProvenance | null =
      provenance === 'inferred_complete_snapshot_absence'
        ? 'inferred_complete_snapshot_absence'
        : obs.value_status === 'removed'
          ? 'explicit_event'
          : null;

    const isSuperseded = winner.observation_id !== obs.observation_id;
    const supersededObservationIds = supersededIdsByObsId.get(obs.observation_id) ?? [];

    return {
      observation: obs,
      bounds,
      observedAtIso: new Date(toMs(obs.observed_at)).toISOString(),
      provenance,
      removalProvenance,
      isSuperseded,
      supersededByObservationId: isSuperseded ? winner.observation_id : null,
      supersededObservationIds,
      isLateArrival:
        storedMeta.isLateArrival === true || derivedLateById.get(obs.observation_id) === true,
      isOutOfOrderObservedAt:
        storedMeta.isOutOfOrderObservedAt === true ||
        derivedOutOfOrderById.get(obs.observation_id) === true,
    };
  });

  annotated.sort((a, b) => {
    if (a.bounds.anchorMs !== b.bounds.anchorMs) {
      return a.bounds.anchorMs - b.bounds.anchorMs;
    }
    const aObs = toMs(a.observation.observed_at);
    const bObs = toMs(b.observation.observed_at);
    if (aObs !== bObs) return aObs - bObs;
    const aCreated = toMs(a.observation.created_at);
    const bCreated = toMs(b.observation.created_at);
    if (aCreated !== bCreated) return aCreated - bCreated;
    return a.observation.observation_id.localeCompare(b.observation.observation_id);
  });

  return annotated;
}

/**
 * Pure bitemporal resolution for a single `(identityId, measure)` over a set of
 * observations. Handles:
 *   - half-open intervals `[effective_start, effective_end)` (`start <= asOf < end`),
 *   - point-in-time observations (`effective_at <= asOf`),
 *   - `first_observed` non-backdating (unobserved prior to anchored timestamp),
 *   - optional `asOfObservedAt` bitemporal knowledge cutoff,
 *   - deterministic tie-breaking (latest effective -> latest observed -> latest created -> id),
 *   - distinct 6 statuses (`present`, `explicit_zero`, `missing`, `unsupported`, `stale`, `removed`)
 *     plus `unobserved`,
 *   - read-time staleness & retained `lastGoodObservation`.
 */
export function resolveMarketplaceObservationAsOf(params: {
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
  const asOfEffectiveMs = toMs(params.asOfEffectiveAt);
  const asOfEffectiveIso = new Date(asOfEffectiveMs).toISOString();
  const asOfObservedMs =
    params.asOfObservedAt !== undefined && params.asOfObservedAt !== null
      ? toMs(params.asOfObservedAt)
      : null;
  const asOfObservedIso = asOfObservedMs !== null ? new Date(asOfObservedMs).toISOString() : null;

  const scopeHealth = params.scopeHealth ?? null;
  const baseStalenessReasons: MarketplaceStalenessReason[] = scopeHealth
    ? [...scopeHealth.stalenessReasons]
    : [];

  // Filter by bitemporal knowledge cutoff first so supersession counts reflect
  // only observations known at `asOfObservedAt`.
  const knownObservations =
    asOfObservedMs !== null
      ? params.observations.filter((obs) => toMs(obs.observed_at) <= asOfObservedMs)
      : [...params.observations];

  const matchingObservations = knownObservations.filter((obs) =>
    observationMatchesEffectiveAt(
      resolveMarketplaceObservationEffectiveBounds(obs),
      asOfEffectiveMs
    )
  );

  if (matchingObservations.length === 0) {
    return {
      found: false,
      tenant: params.tenant,
      connectionId: params.connectionId,
      identityId: params.identityId,
      identity: params.identity ?? null,
      measure: params.measure,
      asOfEffectiveAt: asOfEffectiveIso,
      asOfObservedAt: asOfObservedIso,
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
      isStale: baseStalenessReasons.length > 0,
      stalenessReasons: baseStalenessReasons,
      supersededEarlierCount: 0,
      supersededObservationIds: [],
      arrivedLate: false,
      outOfOrderObservedAt: false,
      scopeHealth,
    };
  }

  const ranked = [...matchingObservations].sort(compareMarketplaceObservationsByPrecedence);
  const winner = ranked[0];
  const winnerBounds = resolveMarketplaceObservationEffectiveBounds(winner);

  // Retain the highest-precedence good observation (`present` or `explicit_zero`)
  // matching at or before `asOfEffectiveAt` so stale/missing states never drop
  // the last-good quantity or price.
  const lastGoodObservation =
    ranked.find((obs) => isGoodObservationStatus(obs.value_status)) ??
    knownObservations
      .filter((obs) => {
        const b = resolveMarketplaceObservationEffectiveBounds(obs);
        return isGoodObservationStatus(obs.value_status) && b.anchorMs <= asOfEffectiveMs;
      })
      .sort(compareMarketplaceObservationsByPrecedence)[0] ??
    null;

  // Annotate within the known observation set for accurate supersession/late indicators.
  const annotatedKnown = annotateMarketplaceObservationHistory(knownObservations);
  const winnerAnnotated = annotatedKnown.find(
    (item) => item.observation.observation_id === winner.observation_id
  )!;

  const stalenessReasons: MarketplaceStalenessReason[] = [...baseStalenessReasons];
  if (
    winner.value_status === 'stale' &&
    !stalenessReasons.includes('explicit_stale_observation')
  ) {
    stalenessReasons.push('explicit_stale_observation');
  }

  const scopeIsStale = scopeHealth?.isStale === true;
  let effectiveStatus: MarketplaceEffectiveEvidenceStatus = winner.value_status;
  if (winner.value_status === 'stale') {
    effectiveStatus = 'stale';
  } else if (scopeIsStale && isGoodObservationStatus(winner.value_status)) {
    effectiveStatus = 'stale';
  }

  const isStale = effectiveStatus === 'stale' || scopeIsStale;

  return {
    found: true,
    tenant: params.tenant,
    connectionId: params.connectionId,
    identityId: params.identityId,
    identity: params.identity ?? null,
    measure: params.measure,
    asOfEffectiveAt: asOfEffectiveIso,
    asOfObservedAt: asOfObservedIso,
    observation: winner,
    lastGoodObservation,
    observedStatus: winner.value_status,
    effectiveStatus,
    effectiveDateBasis: winner.effective_date_basis,
    effectiveAt: winnerBounds.isInterval ? null : winnerBounds.anchorIso,
    effectiveStart: winnerBounds.effectiveStartIso,
    effectiveEnd: winnerBounds.effectiveEndIso,
    observedAt: winnerAnnotated.observedAtIso,
    provenance: winnerAnnotated.provenance,
    removalProvenance: winnerAnnotated.removalProvenance,
    isStale,
    stalenessReasons,
    supersededEarlierCount: winnerAnnotated.supersededObservationIds.length,
    supersededObservationIds: winnerAnnotated.supersededObservationIds,
    arrivedLate: winnerAnnotated.isLateArrival,
    outOfOrderObservedAt: winnerAnnotated.isOutOfOrderObservedAt,
    scopeHealth,
  };
}

/**
 * Pure helper to determine whether an external identity's status should be
 * `'removed'` or `'active'` given all its stored observations across tracked
 * measures. Archived identities are preserved as `'archived'`.
 */
export function resolveMarketplaceLatestIdentityStatus(
  currentStatus: MarketplaceIdentityStatus,
  observationsForIdentity: readonly MarketplaceObservationRow[]
): MarketplaceIdentityStatus {
  if (currentStatus === 'archived') {
    return 'archived';
  }
  if (observationsForIdentity.length === 0) {
    return currentStatus;
  }
  const byMeasure = new Map<string, MarketplaceObservationRow[]>();
  for (const obs of observationsForIdentity) {
    const list = byMeasure.get(obs.measure) ?? [];
    list.push(obs);
    byMeasure.set(obs.measure, list);
  }
  let allMeasuresRemoved = true;
  for (const measureObs of byMeasure.values()) {
    const latest = [...measureObs].sort(compareMarketplaceObservationsByPrecedence)[0];
    if (latest.value_status !== 'removed') {
      allMeasuresRemoved = false;
      break;
    }
  }
  return allMeasuresRemoved ? 'removed' : 'active';
}

// ── Scope Coverage Persistence & Health Queries ──────────────────────────────

function buildScopeHealthProjection(params: {
  connection: MarketplaceConnectionRow;
  source: MarketplaceSourceRow;
  coverage: MarketplaceScopeCoverageRow | null;
  asOfNow: Date | string;
  staleAfterMs?: number;
}): MarketplaceScopeHealth {
  const { connection, source, coverage } = params;
  const lastCompleteAt = toOptionalIso(coverage?.last_complete_at ?? null);
  const staleness = evaluateScopeStaleness({
    connectionStatus: connection.status,
    sourceStatus: source.status,
    lastCompleteAt,
    asOfNow: params.asOfNow,
    staleAfterMs: params.staleAfterMs,
  });

  return {
    tenant: source.tenant,
    connectionId: source.connection_id,
    sourceId: source.source_id,
    accountScope: source.account_scope,
    providerNamespace: source.provider_namespace,
    streamKey: source.stream_key,
    feedMode: source.feed_mode,
    removalSemantics: source.removal_semantics,
    connectionStatus: connection.status,
    sourceStatus: source.status,
    latestRunId: coverage?.latest_run_id ?? null,
    latestRunStatus: coverage?.latest_run_status ?? null,
    latestCommittedAt: toOptionalIso(coverage?.latest_committed_at ?? null),
    latestFeedMode: coverage?.latest_feed_mode ?? null,
    latestCompleteness: coverage?.latest_completeness ?? null,
    latestAuthoritative: coverage?.latest_authoritative ?? false,
    latestWindowStart: toOptionalIso(coverage?.latest_window_start ?? null),
    latestWindowEnd: toOptionalIso(coverage?.latest_window_end ?? null),
    latestCoverageScope: (coverage?.latest_coverage_scope ?? {}) as Readonly<
      Record<string, unknown>
    >,
    latestFailureCode: coverage?.latest_failure_code ?? null,
    latestFailureAt: toOptionalIso(coverage?.latest_failure_at ?? null),
    lastCompleteRunId: coverage?.last_complete_run_id ?? null,
    lastCompleteAt,
    lastCompleteFeedMode: coverage?.last_complete_feed_mode ?? null,
    lastCompleteWindowStart: toOptionalIso(coverage?.last_complete_window_start ?? null),
    lastCompleteWindowEnd: toOptionalIso(coverage?.last_complete_window_end ?? null),
    lastCompleteCoverageScope: (coverage?.last_complete_coverage_scope ?? {}) as Readonly<
      Record<string, unknown>
    >,
    lastInferredRemovalCount: coverage?.last_inferred_removal_count ?? 0,
    lastInferredRemovalAt: toOptionalIso(coverage?.last_inferred_removal_at ?? null),
    isStale: staleness.isStale,
    stalenessReasons: staleness.reasons,
    ageSinceLastCompleteMs: staleness.ageSinceLastCompleteMs,
  };
}

export async function ensureMarketplaceScopeCoverage(
  conn: Knex | Knex.Transaction,
  tenant: string,
  source: MarketplaceSourceRow,
  now: Date = new Date()
): Promise<void> {
  await marketplaceTables(conn, tenant)
    .scopeCoverage()
    .insert({
      tenant,
      connection_id: source.connection_id,
      source_id: source.source_id,
      account_scope: source.account_scope,
      provider_namespace: source.provider_namespace,
      stream_key: source.stream_key,
      feed_mode: source.feed_mode,
      removal_semantics: source.removal_semantics,
      latest_authoritative: false,
      latest_coverage_scope: JSON.stringify({}) as unknown as Record<string, unknown>,
      last_complete_coverage_scope: JSON.stringify({}) as unknown as Record<string, unknown>,
      active_snapshot_authoritative: true,
      active_snapshot_has_unknown_completeness: false,
      active_snapshot_has_row_rejections: false,
      active_snapshot_pages_committed: 0,
      last_inferred_removal_count: 0,
      created_at: now,
      updated_at: now,
    })
    .onConflict(['tenant', 'connection_id', 'source_id'])
    .ignore();
}

export async function getMarketplaceScopeCoverage(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  sourceId: string,
  options: { forUpdate?: boolean } = {}
): Promise<MarketplaceScopeCoverageRow | null> {
  let query = marketplaceTables(conn, tenant)
    .scopeCoverage()
    .where({ connection_id: connectionId, source_id: sourceId });
  if (options.forUpdate) {
    query = query.forUpdate();
  }
  const row = await query.first();
  return row ?? null;
}

/**
 * Record terminal run status (completion or failure) on `marketplace_scope_coverage`
 * without ever erasing `last_complete_*` authoritative coverage fields.
 */
export async function recordMarketplaceScopeRunStatus(
  conn: Knex | Knex.Transaction,
  tenant: string,
  source: MarketplaceSourceRow,
  input: {
    runId: string;
    runStatus: MarketplaceIngestionRunStatus;
    failureCode?: string | null;
    now: Date;
  }
): Promise<void> {
  await ensureMarketplaceScopeCoverage(conn, tenant, source, input.now);
  const patch: Record<string, unknown> = {
    latest_run_id: input.runId,
    latest_run_status: input.runStatus,
    updated_at: input.now,
  };
  if (input.runStatus === 'completed') {
    patch.latest_failure_code = null;
    patch.latest_failure_at = null;
  } else if (input.runStatus !== 'running') {
    patch.latest_failure_code = input.failureCode ?? input.runStatus;
    patch.latest_failure_at = input.now;
  }

  await marketplaceTables(conn, tenant)
    .scopeCoverage()
    .where({ connection_id: source.connection_id, source_id: source.source_id })
    .update(patch);
}

/**
 * Tenant-scoped read helper returning exact-scope coverage health for one source
 * (last sync, last complete authoritative sync, completeness, authoritative flag,
 * and staleness evaluation) for downstream S8 (reconciliation) and S16 (sync health).
 */
export async function getMarketplaceScopeHealth(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  sourceId: string,
  options: GetMarketplaceScopeHealthOptions = {}
): Promise<MarketplaceScopeHealth | null> {
  const [connection, source, coverage] = await Promise.all([
    getMarketplaceConnection(conn, tenant, connectionId),
    getMarketplaceSource(conn, tenant, connectionId, sourceId),
    getMarketplaceScopeCoverage(conn, tenant, connectionId, sourceId),
  ]);
  if (!connection || !source) {
    return null;
  }
  return buildScopeHealthProjection({
    connection,
    source,
    coverage,
    asOfNow: options.asOfNow ?? new Date(),
    staleAfterMs: options.staleAfterMs,
  });
}

/**
 * Tenant-scoped list helper returning exact-scope coverage health across matching
 * sources/scopes.
 */
export async function listMarketplaceScopeHealth(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: ListMarketplaceScopeHealthFilter = {}
): Promise<MarketplaceScopeHealth[]> {
  let sourcesQuery = marketplaceTables(conn, tenant).sources();
  if (filter.connectionId) {
    sourcesQuery = sourcesQuery.where('connection_id', filter.connectionId);
  }
  if (filter.accountScope) {
    sourcesQuery = sourcesQuery.where('account_scope', filter.accountScope);
  }
  if (filter.providerNamespace) {
    sourcesQuery = sourcesQuery.where('provider_namespace', filter.providerNamespace);
  }
  if (filter.streamKey) {
    sourcesQuery = sourcesQuery.where('stream_key', filter.streamKey);
  }

  const sources = await sourcesQuery.orderBy([
    { column: 'account_scope', order: 'asc' },
    { column: 'provider_namespace', order: 'asc' },
    { column: 'stream_key', order: 'asc' },
  ]);
  if (sources.length === 0) {
    return [];
  }

  const connectionIds = [...new Set(sources.map((s) => s.connection_id))];
  const sourceIds = sources.map((s) => s.source_id);

  const [connections, coverages] = await Promise.all([
    marketplaceTables(conn, tenant).connections().whereIn('connection_id', connectionIds),
    marketplaceTables(conn, tenant).scopeCoverage().whereIn('source_id', sourceIds),
  ]);

  const connectionById = new Map(connections.map((c) => [c.connection_id, c] as const));
  const coverageByKey = new Map(
    coverages.map((cov) => [`${cov.connection_id}:${cov.source_id}`, cov] as const)
  );

  const asOfNow = filter.asOfNow ?? new Date();
  const results: MarketplaceScopeHealth[] = [];
  for (const source of sources) {
    const connection = connectionById.get(source.connection_id);
    if (!connection) continue;
    results.push(
      buildScopeHealthProjection({
        connection,
        source,
        coverage: coverageByKey.get(`${source.connection_id}:${source.source_id}`) ?? null,
        asOfNow,
        staleAfterMs: filter.staleAfterMs,
      })
    );
  }
  return results;
}

// ── Atomic Runner Page-Commit Integration (F007, F008) ───────────────────────

/**
 * Executed inside the runner's atomic page-commit transaction after CAS checkpoint
 * advance and observation inserts.
 *
 * Responsibilities:
 *   1. Tracks durable multi-page & crash-resume seen `(identity_id, measure)` rows
 *      in `marketplace_snapshot_cycle_seen` (including deduplicated valid records!).
 *   2. Enforces strict eligibility for absence-based removal inference on complete
 *      authoritative snapshot sweeps scoped strictly to `(tenant, connection_id,
 *      source_id, account_scope, provider_namespace, stream.entityFamilies, stream.measures)`.
 *   3. Appends idempotent, provenance-tagged `value_status: 'removed'` observations
 *      for newly absent subjects without ever deleting history.
 *   4. Reconciles `marketplace_external_identities.status` (`'removed'` iff all
 *      tracked measures are removed, `'active'` on reactivation).
 *   5. Updates `marketplace_scope_coverage` separating latest run state from
 *      `last_complete_*` authoritative coverage.
 */
export async function commitMarketplacePageCoverageAndRemovals(
  trx: Knex.Transaction,
  tenant: string,
  input: CommitMarketplacePageCoverageInput
): Promise<CommitMarketplacePageCoverageResult> {
  const {
    connection,
    source,
    stream,
    runId,
    pageSequence,
    requestedCheckpoint,
    response,
    observedEntries,
    rowRejectionCount,
    willTruncateByMaxPages,
    now,
  } = input;

  await ensureMarketplaceScopeCoverage(trx, tenant, source, now);
  const existingCoverage = await getMarketplaceScopeCoverage(
    trx,
    tenant,
    connection.connection_id,
    source.source_id,
    { forUpdate: true }
  );
  if (!existingCoverage) {
    throw new Error('Failed to initialize marketplace_scope_coverage row.');
  }

  const scopeMatches =
    response.coverage.accountScope === source.account_scope &&
    response.coverage.providerNamespace === source.provider_namespace &&
    response.coverage.streamKey === source.stream_key;
  const pageAuthoritative = response.coverage.authoritative === true;

  let snapshotCycleId: string | null = existingCoverage.active_snapshot_cycle_id;
  let cycleStartedAt: Date | null = existingCoverage.active_snapshot_started_at
    ? new Date(toMs(existingCoverage.active_snapshot_started_at))
    : null;
  let cycleAuthoritative = existingCoverage.active_snapshot_authoritative;
  let cycleHasUnknownCompleteness = existingCoverage.active_snapshot_has_unknown_completeness;
  let cycleHasRowRejections = existingCoverage.active_snapshot_has_row_rejections;
  let cyclePagesCommitted = existingCoverage.active_snapshot_pages_committed;

  const isSnapshotMode = response.mode === 'snapshot';
  const reachedTerminalCompletion =
    isSnapshotMode && response.nextCheckpoint === null && !willTruncateByMaxPages;

  if (isSnapshotMode) {
    if (requestedCheckpoint === null) {
      // Starting a brand-new snapshot sweep from page 1: clear any abandoned prior cycle seen rows.
      await marketplaceTables(trx, tenant)
        .snapshotCycleSeen()
        .where({
          connection_id: connection.connection_id,
          source_id: source.source_id,
        })
        .delete();

      snapshotCycleId = randomUUID();
      cycleStartedAt = now;
      cycleAuthoritative = pageAuthoritative;
      cycleHasUnknownCompleteness = response.completeness === 'unknown';
      cycleHasRowRejections = rowRejectionCount > 0;
      cyclePagesCommitted = 1;
    } else {
      // Continuing a multi-page snapshot sweep (either next page in same run or resume after crash).
      if (snapshotCycleId !== null) {
        cycleAuthoritative = cycleAuthoritative && pageAuthoritative;
        cycleHasUnknownCompleteness =
          cycleHasUnknownCompleteness || response.completeness === 'unknown';
        cycleHasRowRejections = cycleHasRowRejections || rowRejectionCount > 0;
        cyclePagesCommitted += 1;
      } else {
        // Resumed from a non-null checkpoint without an active cycle from page 1 -> cannot infer removals.
        cycleAuthoritative = false;
        cycleHasUnknownCompleteness =
          cycleHasUnknownCompleteness || response.completeness === 'unknown';
        cycleHasRowRejections = cycleHasRowRejections || rowRejectionCount > 0;
        cyclePagesCommitted = 1;
      }
    }

    // Record EVERY valid record observed on this page — INCLUDING deduplicated ones!
    if (snapshotCycleId !== null && observedEntries.length > 0) {
      // Deduplicate in-memory within the page to avoid ON CONFLICT affecting the same row twice in one INSERT.
      const dedupedSeenByKey = new Map<string, MarketplaceObservedPageEntry>();
      for (const entry of observedEntries) {
        const key = `${entry.identity.identity_id}::${entry.measure}`;
        const prev = dedupedSeenByKey.get(key);
        if (!prev || toMs(entry.observedAt) >= toMs(prev.observedAt)) {
          dedupedSeenByKey.set(key, entry);
        }
      }

      const seenRows = [...dedupedSeenByKey.values()].map((entry) => ({
        tenant,
        connection_id: connection.connection_id,
        source_id: source.source_id,
        snapshot_cycle_id: snapshotCycleId!,
        identity_id: entry.identity.identity_id,
        measure: entry.measure,
        entity_family: entry.entityFamily,
        last_value_status: entry.valueStatus,
        observed_at: new Date(toMs(entry.observedAt)),
        seen_in_run_id: runId,
        seen_page_sequence: pageSequence,
        created_at: now,
      }));

      await marketplaceTables(trx, tenant)
        .snapshotCycleSeen()
        .insert(seenRows)
        .onConflict([
          'tenant',
          'connection_id',
          'source_id',
          'snapshot_cycle_id',
          'identity_id',
          'measure',
        ])
        .merge(['last_value_status', 'observed_at', 'seen_in_run_id', 'seen_page_sequence']);
    }
  }

  // Track every identity touched on this page (and any inferred removals) so we
  // reconcile `marketplace_external_identities.status` accurately at the end.
  const touchedIdentityIds = new Set<string>(
    observedEntries.map((entry) => entry.identity.identity_id)
  );

  let removalEligibility: AbsenceRemovalEligibilityResult | null = null;
  const inferredRemovals: MarketplaceObservationRow[] = [];

  if (isSnapshotMode && reachedTerminalCompletion) {
    removalEligibility = evaluateAbsenceRemovalEligibility({
      removalSemantics: source.removal_semantics,
      feedMode: source.feed_mode,
      responseFeedMode: response.mode,
      scopeMatches,
      allPagesAuthoritative: cycleAuthoritative,
      reachedTerminalCompletion,
      finalPageCompleteness: response.completeness,
      hadUnknownCompleteness: cycleHasUnknownCompleteness,
      hadRowRejections: cycleHasRowRejections,
      startedFromBeginning: snapshotCycleId !== null,
    });

    if (removalEligibility.eligible && snapshotCycleId !== null) {
      const seenRows = await marketplaceTables(trx, tenant)
        .snapshotCycleSeen()
        .where({
          connection_id: connection.connection_id,
          source_id: source.source_id,
          snapshot_cycle_id: snapshotCycleId,
        })
        .select('identity_id', 'measure', 'observed_at');

      const seenKeys = new Set<string>();
      let maxCycleObservedMs = now.getTime();
      for (const row of seenRows) {
        seenKeys.add(`${row.identity_id}::${row.measure}`);
        const rowObsMs = toMs(row.observed_at);
        if (rowObsMs > maxCycleObservedMs) {
          maxCycleObservedMs = rowObsMs;
        }
      }
      const removalAt = new Date(maxCycleObservedMs);
      const removalAtIso = removalAt.toISOString();

      // Load candidate observations strictly scoped to this exact source, account_scope,
      // provider_namespace, and stream's declared entityFamilies & measures.
      const scoped = tenantDb(trx, tenant);
      const obsQuery = scoped
        .table<MarketplaceObservationRow>(`${MARKETPLACE_TABLES.observations} as o`)
        .where('o.connection_id', connection.connection_id)
        .andWhere('o.source_id', source.source_id)
        .whereIn('o.entity_family', [...stream.entityFamilies])
        .whereIn('o.measure', [...stream.measures]);
      scoped.tenantJoin(
        obsQuery,
        `${MARKETPLACE_TABLES.externalIdentities} as i`,
        'i.identity_id',
        'o.identity_id',
        {
          on: (join) => {
            join.andOn('i.connection_id', '=', 'o.connection_id');
          },
        }
      );
      const candidateRows = (await obsQuery
        .andWhere('i.account_scope', source.account_scope)
        .andWhere('i.provider_namespace', source.provider_namespace)
        .select('o.*', 'i.external_id as _external_id', 'i.external_parent_id as _external_parent_id')) as Array<
        MarketplaceObservationRow & {
          _external_id: string;
          _external_parent_id: string | null;
        }
      >;

      const candidatesByKey = new Map<
        string,
        {
          identityId: string;
          externalId: string;
          externalParentId: string | null;
          entityFamily: MarketplaceEntityFamily;
          measure: string;
          observations: MarketplaceObservationRow[];
        }
      >();

      for (const row of candidateRows) {
        const key = `${row.identity_id}::${row.measure}`;
        const existing = candidatesByKey.get(key);
        if (existing) {
          existing.observations.push(row);
        } else {
          candidatesByKey.set(key, {
            identityId: row.identity_id,
            externalId: row._external_id,
            externalParentId: row._external_parent_id,
            entityFamily: row.entity_family,
            measure: row.measure,
            observations: [row],
          });
        }
      }

      for (const [key, candidate] of candidatesByKey.entries()) {
        if (seenKeys.has(key)) {
          continue;
        }
        const latestPrior = [...candidate.observations].sort(
          compareMarketplaceObservationsByPrecedence
        )[0];
        // Idempotent: if already removed, do NOT emit duplicate removal rows on subsequent polls.
        if (!latestPrior || latestPrior.value_status === 'removed') {
          continue;
        }

        const sourceEvidenceRef = `inferred-removal:${source.stream_key}:${snapshotCycleId}:${candidate.externalId}:${candidate.measure}`;
        const contentFingerprint = computeMarketplaceContentFingerprint({
          entityFamily: candidate.entityFamily,
          subject: {
            accountScope: source.account_scope,
            providerNamespace: source.provider_namespace,
            entityFamily: candidate.entityFamily,
            externalId: candidate.externalId,
            externalParentId: candidate.externalParentId,
          },
          measure: candidate.measure,
          unit: latestPrior.unit,
          quantityValue: null,
          unitAmount: null,
          totalAmount: null,
          currencyCode: null,
          effective: {
            effectiveAt: removalAtIso,
            effectiveDateBasis: 'first_observed',
          },
          sourceEvidenceRef,
          sourceRevision: null,
          valueStatus: 'removed',
        });

        const inserted = await insertMarketplaceObservationDeduplicated(trx, tenant, {
          connectionId: connection.connection_id,
          sourceId: source.source_id,
          identityId: candidate.identityId,
          entityFamily: candidate.entityFamily,
          measure: candidate.measure,
          unit: latestPrior.unit,
          quantityValue: null,
          unitAmount: null,
          totalAmount: null,
          currencyCode: null,
          effectiveAt: removalAtIso,
          effectiveStart: null,
          effectiveEnd: null,
          effectiveDateBasis: 'first_observed',
          observedAt: removalAtIso,
          sourceEvidenceRef,
          sourceRevision: null,
          contentFingerprint,
          valueStatus: 'removed',
          completeness: 'complete',
          coverageScope: response.coverage as unknown as Record<string, unknown>,
          payloadMetadata: {
            _marketplace: {
              provenance: 'inferred_complete_snapshot_absence',
              removalReason: 'inferred_complete_snapshot_absence',
              snapshotCycleId,
              runId,
              inferredAt: removalAtIso,
              priorObservationId: latestPrior.observation_id,
            },
          },
        });

        if (inserted.inserted && inserted.row) {
          inferredRemovals.push(inserted.row);
          touchedIdentityIds.add(candidate.identityId);
        }
      }
    }

    // Sweep reached terminal completion -> clean up seen rows for this cycle.
    if (snapshotCycleId !== null) {
      await marketplaceTables(trx, tenant)
        .snapshotCycleSeen()
        .where({
          connection_id: connection.connection_id,
          source_id: source.source_id,
          snapshot_cycle_id: snapshotCycleId,
        })
        .delete();
    }
  }

  // Reconcile `marketplace_external_identities.status` for all touched identities.
  if (touchedIdentityIds.size > 0) {
    const idList = [...touchedIdentityIds];
    const [identities, allObsForTouched] = await Promise.all([
      marketplaceTables(trx, tenant)
        .externalIdentities()
        .where({ connection_id: connection.connection_id })
        .whereIn('identity_id', idList),
      marketplaceTables(trx, tenant)
        .observations()
        .where({ connection_id: connection.connection_id })
        .whereIn('identity_id', idList),
    ]);

    const obsByIdentityId = new Map<string, MarketplaceObservationRow[]>();
    for (const obs of allObsForTouched) {
      const list = obsByIdentityId.get(obs.identity_id) ?? [];
      list.push(obs);
      obsByIdentityId.set(obs.identity_id, list);
    }

    for (const identity of identities) {
      const nextStatus = resolveMarketplaceLatestIdentityStatus(
        identity.status,
        obsByIdentityId.get(identity.identity_id) ?? []
      );
      if (nextStatus !== identity.status) {
        await marketplaceTables(trx, tenant)
          .externalIdentities()
          .where({
            connection_id: connection.connection_id,
            identity_id: identity.identity_id,
          })
          .update({
            status: nextStatus,
            updated_at: now,
          });
      }
    }
  }

  // Determine whether `last_complete_*` authoritative coverage should advance.
  const completeCoverageUpdated = isCompleteAuthoritativeCoverageUpdate({
    responseFeedMode: response.mode,
    scopeMatches,
    allPagesAuthoritative: isSnapshotMode ? cycleAuthoritative : pageAuthoritative,
    pageAuthoritative,
    reachedTerminalCompletion: isSnapshotMode ? reachedTerminalCompletion : true,
    finalPageCompleteness: response.completeness,
    hadUnknownCompleteness: isSnapshotMode
      ? cycleHasUnknownCompleteness
      : response.completeness === 'unknown',
    hadRowRejections: isSnapshotMode ? cycleHasRowRejections : rowRejectionCount > 0,
    startedFromBeginning: isSnapshotMode ? snapshotCycleId !== null : true,
  });

  const windowStart = toOptionalDate(response.coverage.windowStart ?? null);
  const windowEnd = toOptionalDate(response.coverage.windowEnd ?? null);
  const coverageScopeJson = JSON.stringify(response.coverage);

  const patch: Record<string, unknown> = {
    account_scope: source.account_scope,
    provider_namespace: source.provider_namespace,
    stream_key: source.stream_key,
    feed_mode: source.feed_mode,
    removal_semantics: source.removal_semantics,
    latest_run_id: runId,
    latest_run_status: 'running',
    latest_committed_at: now,
    latest_feed_mode: response.mode,
    latest_completeness: response.completeness,
    latest_authoritative: pageAuthoritative,
    latest_window_start: windowStart,
    latest_window_end: windowEnd,
    latest_coverage_scope: coverageScopeJson,
    latest_failure_code: null,
    latest_failure_at: null,
    updated_at: now,
  };

  if (isSnapshotMode) {
    if (reachedTerminalCompletion) {
      patch.active_snapshot_cycle_id = null;
      patch.active_snapshot_started_at = null;
      patch.active_snapshot_authoritative = true;
      patch.active_snapshot_has_unknown_completeness = false;
      patch.active_snapshot_has_row_rejections = false;
      patch.active_snapshot_pages_committed = 0;
    } else {
      patch.active_snapshot_cycle_id = snapshotCycleId;
      patch.active_snapshot_started_at = cycleStartedAt;
      patch.active_snapshot_authoritative = cycleAuthoritative;
      patch.active_snapshot_has_unknown_completeness = cycleHasUnknownCompleteness;
      patch.active_snapshot_has_row_rejections = cycleHasRowRejections;
      patch.active_snapshot_pages_committed = cyclePagesCommitted;
    }
  }

  if (completeCoverageUpdated) {
    patch.last_complete_run_id = runId;
    patch.last_complete_at = now;
    patch.last_complete_feed_mode = response.mode;
    patch.last_complete_window_start = windowStart;
    patch.last_complete_window_end = windowEnd;
    patch.last_complete_coverage_scope = coverageScopeJson;
  }

  if (inferredRemovals.length > 0) {
    patch.last_inferred_removal_count = inferredRemovals.length;
    patch.last_inferred_removal_at = now;
  }

  const [updatedCoverage] = await marketplaceTables(trx, tenant)
    .scopeCoverage()
    .where({
      connection_id: connection.connection_id,
      source_id: source.source_id,
    })
    .update(patch)
    .returning('*');

  return {
    coverage: updatedCoverage,
    snapshotCycleId,
    removalEligibility,
    inferredRemovals,
    completeCoverageUpdated,
  };
}

// ── Tenant-Scoped As-Of, Latest, and Audit History Read APIs (F008, T003) ────

async function loadScopeHealthMapForSources(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  sourceIds: readonly string[],
  options: { asOfNow: Date | string; staleAfterMs?: number }
): Promise<Map<string, MarketplaceScopeHealth>> {
  const uniqueSourceIds = [...new Set(sourceIds)];
  const map = new Map<string, MarketplaceScopeHealth>();
  if (uniqueSourceIds.length === 0) return map;

  const [connection, sources, coverages] = await Promise.all([
    getMarketplaceConnection(conn, tenant, connectionId),
    marketplaceTables(conn, tenant)
      .sources()
      .where({ connection_id: connectionId })
      .whereIn('source_id', uniqueSourceIds),
    marketplaceTables(conn, tenant)
      .scopeCoverage()
      .where({ connection_id: connectionId })
      .whereIn('source_id', uniqueSourceIds),
  ]);
  if (!connection) return map;

  const coverageBySourceId = new Map(coverages.map((c) => [c.source_id, c] as const));
  for (const source of sources) {
    map.set(
      source.source_id,
      buildScopeHealthProjection({
        connection,
        source,
        coverage: coverageBySourceId.get(source.source_id) ?? null,
        asOfNow: options.asOfNow,
        staleAfterMs: options.staleAfterMs,
      })
    );
  }
  return map;
}

/**
 * Bitemporal as-of historical read for a single `(identityId, measure)`.
 */
export async function readAsOfMarketplaceEvidence(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadAsOfMarketplaceEvidenceInput
): Promise<MarketplaceResolvedEvidence> {
  const identity =
    (await marketplaceTables(conn, tenant)
      .externalIdentities()
      .where({ connection_id: input.connectionId, identity_id: input.identityId })
      .first()) ?? null;

  let obsQuery = marketplaceTables(conn, tenant)
    .observations()
    .where({
      connection_id: input.connectionId,
      identity_id: input.identityId,
      measure: input.measure,
    });
  if (input.sourceId) {
    obsQuery = obsQuery.andWhere('source_id', input.sourceId);
  }
  const observations = await obsQuery.orderBy('observed_at', 'asc');

  const sourceIdsToLoad: string[] = [];
  if (input.sourceId) {
    sourceIdsToLoad.push(input.sourceId);
  } else {
    for (const obs of observations) {
      sourceIdsToLoad.push(obs.source_id);
    }
  }

  const healthAsOf = input.asOfNow ?? input.asOfEffectiveAt;
  const scopeHealthMap = await loadScopeHealthMapForSources(
    conn,
    tenant,
    input.connectionId,
    sourceIdsToLoad,
    { asOfNow: healthAsOf, staleAfterMs: input.staleAfterMs }
  );

  // First resolve without scopeHealth to find the winning source_id, then attach
  // that source's exact scopeHealth (or input.sourceId's scopeHealth when unobserved).
  const provisional = resolveMarketplaceObservationAsOf({
    tenant,
    connectionId: input.connectionId,
    identityId: input.identityId,
    identity,
    measure: input.measure,
    observations,
    asOfEffectiveAt: input.asOfEffectiveAt,
    asOfObservedAt: input.asOfObservedAt,
    scopeHealth: null,
  });

  const targetSourceId = provisional.observation?.source_id ?? input.sourceId ?? null;
  const scopeHealth = targetSourceId ? scopeHealthMap.get(targetSourceId) ?? null : null;

  return resolveMarketplaceObservationAsOf({
    tenant,
    connectionId: input.connectionId,
    identityId: input.identityId,
    identity,
    measure: input.measure,
    observations,
    asOfEffectiveAt: input.asOfEffectiveAt,
    asOfObservedAt: input.asOfObservedAt,
    scopeHealth,
  });
}

/**
 * Exact-scope batch bitemporal as-of historical read across matching identities
 * and measures.
 */
export async function readAsOfMarketplaceScopeEvidence(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadAsOfMarketplaceScopeEvidenceInput
): Promise<MarketplaceResolvedEvidence[]> {
  const scoped = tenantDb(conn, tenant);
  const query = scoped
    .table<MarketplaceObservationRow>(`${MARKETPLACE_TABLES.observations} as o`)
    .where('o.connection_id', input.connectionId);
  scoped.tenantJoin(
    query,
    `${MARKETPLACE_TABLES.externalIdentities} as i`,
    'i.identity_id',
    'o.identity_id',
    {
      on: (join) => {
        join.andOn('i.connection_id', '=', 'o.connection_id');
      },
    }
  );

  if (input.sourceId) {
    query.andWhere('o.source_id', input.sourceId);
  }
  if (input.accountScope) {
    query.andWhere('i.account_scope', input.accountScope);
  }
  if (input.providerNamespace) {
    query.andWhere('i.provider_namespace', input.providerNamespace);
  }
  if (input.entityFamily) {
    query.andWhere('o.entity_family', input.entityFamily);
  }
  if (input.measure) {
    query.andWhere('o.measure', input.measure);
  }

  const rows = (await query.select('o.*')) as MarketplaceObservationRow[];
  if (rows.length === 0) {
    return [];
  }

  const identityIds = [...new Set(rows.map((r) => r.identity_id))];
  const sourceIds = [...new Set(rows.map((r) => r.source_id))];
  const healthAsOf = input.asOfNow ?? input.asOfEffectiveAt;

  const [identities, scopeHealthMap] = await Promise.all([
    marketplaceTables(conn, tenant)
      .externalIdentities()
      .where({ connection_id: input.connectionId })
      .whereIn('identity_id', identityIds),
    loadScopeHealthMapForSources(conn, tenant, input.connectionId, sourceIds, {
      asOfNow: healthAsOf,
      staleAfterMs: input.staleAfterMs,
    }),
  ]);

  const identityById = new Map(identities.map((id) => [id.identity_id, id] as const));
  const grouped = new Map<
    string,
    { identityId: string; measure: string; observations: MarketplaceObservationRow[] }
  >();

  for (const row of rows) {
    const key = `${row.identity_id}::${row.measure}`;
    const bucket = grouped.get(key);
    if (bucket) {
      bucket.observations.push(row);
    } else {
      grouped.set(key, {
        identityId: row.identity_id,
        measure: row.measure,
        observations: [row],
      });
    }
  }

  const results: MarketplaceResolvedEvidence[] = [];
  for (const group of grouped.values()) {
    const identity = identityById.get(group.identityId) ?? null;
    const provisional = resolveMarketplaceObservationAsOf({
      tenant,
      connectionId: input.connectionId,
      identityId: group.identityId,
      identity,
      measure: group.measure,
      observations: group.observations,
      asOfEffectiveAt: input.asOfEffectiveAt,
      asOfObservedAt: input.asOfObservedAt,
      scopeHealth: null,
    });
    const targetSourceId =
      provisional.observation?.source_id ?? input.sourceId ?? group.observations[0]?.source_id ?? null;
    const scopeHealth = targetSourceId ? scopeHealthMap.get(targetSourceId) ?? null : null;
    results.push(
      resolveMarketplaceObservationAsOf({
        tenant,
        connectionId: input.connectionId,
        identityId: group.identityId,
        identity,
        measure: group.measure,
        observations: group.observations,
        asOfEffectiveAt: input.asOfEffectiveAt,
        asOfObservedAt: input.asOfObservedAt,
        scopeHealth,
      })
    );
  }

  results.sort((a, b) => {
    const aScope = a.identity?.account_scope ?? '';
    const bScope = b.identity?.account_scope ?? '';
    if (aScope !== bScope) return aScope.localeCompare(bScope);
    const aNs = a.identity?.provider_namespace ?? '';
    const bNs = b.identity?.provider_namespace ?? '';
    if (aNs !== bNs) return aNs.localeCompare(bNs);
    const aFam = a.identity?.entity_family ?? '';
    const bFam = b.identity?.entity_family ?? '';
    if (aFam !== bFam) return aFam.localeCompare(bFam);
    const aExt = a.identity?.external_id ?? a.identityId;
    const bExt = b.identity?.external_id ?? b.identityId;
    if (aExt !== bExt) return aExt.localeCompare(bExt);
    return a.measure.localeCompare(b.measure);
  });

  return results;
}

/**
 * Latest state read for a single `(identityId, measure)` at `asOfNow` (defaults to `now`).
 */
export async function readLatestMarketplaceEvidence(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadLatestMarketplaceEvidenceInput
): Promise<MarketplaceResolvedEvidence> {
  const asOfNow = input.asOfNow ?? new Date();
  return readAsOfMarketplaceEvidence(conn, tenant, {
    connectionId: input.connectionId,
    identityId: input.identityId,
    measure: input.measure,
    asOfEffectiveAt: asOfNow,
    asOfObservedAt: input.asOfObservedAt,
    asOfNow,
    staleAfterMs: input.staleAfterMs,
    sourceId: input.sourceId,
  });
}

/**
 * Latest state read across all matching `(identityId, measure)` pairs in a scope
 * at `asOfNow` (defaults to `now`).
 */
export async function readLatestMarketplaceScopeEvidence(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadLatestMarketplaceScopeEvidenceInput
): Promise<MarketplaceResolvedEvidence[]> {
  const asOfNow = input.asOfNow ?? new Date();
  return readAsOfMarketplaceScopeEvidence(conn, tenant, {
    connectionId: input.connectionId,
    asOfEffectiveAt: asOfNow,
    asOfObservedAt: input.asOfObservedAt,
    asOfNow,
    staleAfterMs: input.staleAfterMs,
    sourceId: input.sourceId,
    accountScope: input.accountScope,
    providerNamespace: input.providerNamespace,
    entityFamily: input.entityFamily,
    measure: input.measure,
  });
}

/**
 * Observation audit history read returning all retained observations for an
 * identity/measure or exact scope with supersession and late/out-of-order indicators.
 */
export async function readMarketplaceObservationHistory(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadMarketplaceObservationHistoryInput
): Promise<MarketplaceAnnotatedObservation[]> {
  const scoped = tenantDb(conn, tenant);
  const query = scoped
    .table<MarketplaceObservationRow>(`${MARKETPLACE_TABLES.observations} as o`)
    .where('o.connection_id', input.connectionId);
  scoped.tenantJoin(
    query,
    `${MARKETPLACE_TABLES.externalIdentities} as i`,
    'i.identity_id',
    'o.identity_id',
    {
      on: (join) => {
        join.andOn('i.connection_id', '=', 'o.connection_id');
      },
    }
  );

  if (input.identityId) {
    query.andWhere('o.identity_id', input.identityId);
  }
  if (input.measure) {
    query.andWhere('o.measure', input.measure);
  }
  if (input.sourceId) {
    query.andWhere('o.source_id', input.sourceId);
  }
  if (input.accountScope) {
    query.andWhere('i.account_scope', input.accountScope);
  }
  if (input.providerNamespace) {
    query.andWhere('i.provider_namespace', input.providerNamespace);
  }
  if (input.entityFamily) {
    query.andWhere('o.entity_family', input.entityFamily);
  }

  const rows = (await query.select('o.*')) as MarketplaceObservationRow[];
  if (rows.length === 0) {
    return [];
  }

  // Group by `(identity_id, measure)` so supersession/late indicators are scoped
  // strictly per subject-measure history, then flatten in deterministic order.
  const grouped = new Map<string, MarketplaceObservationRow[]>();
  for (const row of rows) {
    const key = `${row.identity_id}::${row.measure}`;
    const bucket = grouped.get(key) ?? [];
    bucket.push(row);
    grouped.set(key, bucket);
  }

  const results: MarketplaceAnnotatedObservation[] = [];
  for (const group of grouped.values()) {
    results.push(...annotateMarketplaceObservationHistory(group));
  }

  results.sort((a, b) => {
    if (a.observation.identity_id !== b.observation.identity_id) {
      return a.observation.identity_id.localeCompare(b.observation.identity_id);
    }
    if (a.observation.measure !== b.observation.measure) {
      return a.observation.measure.localeCompare(b.observation.measure);
    }
    if (a.bounds.anchorMs !== b.bounds.anchorMs) {
      return a.bounds.anchorMs - b.bounds.anchorMs;
    }
    const aObs = toMs(a.observation.observed_at);
    const bObs = toMs(b.observation.observed_at);
    if (aObs !== bObs) return aObs - bObs;
    return a.observation.observation_id.localeCompare(b.observation.observation_id);
  });

  return results;
}
