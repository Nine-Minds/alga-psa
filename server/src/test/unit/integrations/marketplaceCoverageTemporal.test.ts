import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MarketplaceReaderError,
  annotateMarketplaceObservationHistory,
  classifyObservationTemporalIngestion,
  createProcurementFixtureProvider,
  defaultMarketplaceProviderRegistry,
  evaluateAbsenceRemovalEligibility,
  evaluateScopeStaleness,
  isCompleteAuthoritativeCoverageUpdate,
  resolveMarketplaceLatestIdentityStatus,
  resolveMarketplaceObservationAsOf,
  resolveMarketplaceObservationEffectiveBounds,
  validateMarketplaceReaderResponse,
  type MarketplaceNormalizedRecord,
  type MarketplaceObservationRow,
  type MarketplaceReaderResponse,
  type MarketplaceScopeHealth,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';

const TENANT = '00000000-0000-4000-8000-000000000001';
const CONN = '00000000-0000-4000-8000-000000000010';
const SOURCE = '00000000-0000-4000-8000-000000000020';
const IDENTITY = '00000000-0000-4000-8000-000000000030';

function makeObservationRow(
  overrides: Partial<MarketplaceObservationRow> & { observation_id: string }
): MarketplaceObservationRow {
  return {
    tenant: TENANT,
    connection_id: CONN,
    source_id: SOURCE,
    identity_id: IDENTITY,
    entity_family: 'subscription_term',
    measure: 'purchased_seats',
    unit: 'seat',
    quantity_value: '40.000000',
    unit_amount: null,
    total_amount: null,
    currency_code: null,
    billing_term: null,
    commitment_term: null,
    renewal_at: null,
    cancellation_deadline_at: null,
    effective_at: '2026-12-01T00:00:00.000Z',
    effective_start: null,
    effective_end: null,
    effective_date_basis: 'source_effective',
    observed_at: '2026-12-01T08:00:00.000Z',
    source_evidence_ref: `ref:${overrides.observation_id}`,
    source_revision: null,
    content_fingerprint: `fp:${overrides.observation_id}`,
    value_status: 'present',
    completeness: 'complete',
    coverage_scope: {},
    payload_metadata: {},
    created_at: '2026-12-01T08:00:00.000Z',
    ...overrides,
  };
}

function makeScopeHealth(overrides: Partial<MarketplaceScopeHealth> = {}): MarketplaceScopeHealth {
  return {
    tenant: TENANT,
    connectionId: CONN,
    sourceId: SOURCE,
    accountScope: 'acct-alpha',
    providerNamespace: 'ns-alpha',
    streamKey: 'procurement-snapshot',
    feedMode: 'snapshot',
    removalSemantics: 'complete_snapshot_absence',
    connectionStatus: 'active',
    sourceStatus: 'active',
    latestRunId: 'run-1',
    latestRunStatus: 'completed',
    latestCommittedAt: '2026-12-18T08:00:00.000Z',
    latestFeedMode: 'snapshot',
    latestCompleteness: 'complete',
    latestAuthoritative: true,
    latestWindowStart: '2026-11-27T00:00:00.000Z',
    latestWindowEnd: '2026-12-27T00:00:00.000Z',
    latestCoverageScope: {},
    latestFailureCode: null,
    latestFailureAt: null,
    lastCompleteRunId: 'run-1',
    lastCompleteAt: '2026-12-18T08:00:00.000Z',
    lastCompleteFeedMode: 'snapshot',
    lastCompleteWindowStart: '2026-11-27T00:00:00.000Z',
    lastCompleteWindowEnd: '2026-12-27T00:00:00.000Z',
    lastCompleteCoverageScope: {},
    lastInferredRemovalCount: 0,
    lastInferredRemovalAt: null,
    isStale: false,
    stalenessReasons: [],
    ageSinceLastCompleteMs: 0,
    ...overrides,
  };
}

describe('Marketplace coverage & temporal unit behavior (S3: F007, F008)', () => {
  it('enforces the strict absence-removal eligibility matrix across all required invariants', () => {
    const eligibleBase = {
      removalSemantics: 'complete_snapshot_absence' as const,
      feedMode: 'snapshot' as const,
      responseFeedMode: 'snapshot' as const,
      scopeMatches: true,
      allPagesAuthoritative: true,
      reachedTerminalCompletion: true,
      finalPageCompleteness: 'complete' as const,
      hadUnknownCompleteness: false,
      hadRowRejections: false,
      startedFromBeginning: true,
    };

    expect(evaluateAbsenceRemovalEligibility(eligibleBase)).toEqual({
      eligible: true,
      reasons: [],
    });

    const ineligibleCases: Array<{
      label: string;
      patch: Partial<typeof eligibleBase>;
      expectedReason: string;
    }> = [
      {
        label: 'explicit_event removal semantics',
        patch: { removalSemantics: 'explicit_event' },
        expectedReason: 'removal_semantics_not_snapshot_absence',
      },
      {
        label: 'explicit_only removal semantics',
        patch: { removalSemantics: 'explicit_only' },
        expectedReason: 'removal_semantics_not_snapshot_absence',
      },
      {
        label: 'delta source feedMode',
        patch: { feedMode: 'delta' },
        expectedReason: 'feed_mode_not_snapshot',
      },
      {
        label: 'delta responseFeedMode',
        patch: { responseFeedMode: 'delta' },
        expectedReason: 'feed_mode_not_snapshot',
      },
      {
        label: 'scope mismatch',
        patch: { scopeMatches: false },
        expectedReason: 'scope_mismatch',
      },
      {
        label: 'non-authoritative page in sweep',
        patch: { allPagesAuthoritative: false },
        expectedReason: 'non_authoritative_coverage',
      },
      {
        label: 'truncated / non-terminal completion',
        patch: { reachedTerminalCompletion: false },
        expectedReason: 'not_terminal_completion',
      },
      {
        label: 'partial completeness on final page',
        patch: { finalPageCompleteness: 'partial' },
        expectedReason: 'final_page_not_complete',
      },
      {
        label: 'unknown completeness on an earlier page',
        patch: { hadUnknownCompleteness: true },
        expectedReason: 'unknown_completeness_in_sweep',
      },
      {
        label: 'unresolved row rejections in sweep',
        patch: { hadRowRejections: true },
        expectedReason: 'unresolved_row_rejections',
      },
      {
        label: 'resumed mid-stream without page-1 cycle start',
        patch: { startedFromBeginning: false },
        expectedReason: 'incomplete_sweep_start',
      },
    ];

    for (const tc of ineligibleCases) {
      const result = evaluateAbsenceRemovalEligibility({ ...eligibleBase, ...tc.patch });
      expect(result.eligible, tc.label).toBe(false);
      expect(result.reasons, tc.label).toContain(tc.expectedReason);
    }

    // Complete coverage update helper preserves last_complete_* on degraded runs.
    expect(
      isCompleteAuthoritativeCoverageUpdate({
        responseFeedMode: 'snapshot',
        scopeMatches: true,
        allPagesAuthoritative: true,
        pageAuthoritative: true,
        reachedTerminalCompletion: true,
        finalPageCompleteness: 'complete',
        hadUnknownCompleteness: false,
        hadRowRejections: false,
        startedFromBeginning: true,
      })
    ).toBe(true);
    expect(
      isCompleteAuthoritativeCoverageUpdate({
        responseFeedMode: 'snapshot',
        scopeMatches: true,
        allPagesAuthoritative: true,
        pageAuthoritative: true,
        reachedTerminalCompletion: true,
        finalPageCompleteness: 'complete',
        hadUnknownCompleteness: false,
        hadRowRejections: true,
        startedFromBeginning: true,
      })
    ).toBe(false);
    expect(
      isCompleteAuthoritativeCoverageUpdate({
        responseFeedMode: 'delta',
        scopeMatches: true,
        allPagesAuthoritative: false,
        pageAuthoritative: true,
        reachedTerminalCompletion: false,
        finalPageCompleteness: 'complete',
        hadUnknownCompleteness: false,
        hadRowRejections: false,
        startedFromBeginning: false,
      })
    ).toBe(true);
  });

  it('evaluates scope staleness for freshness window, never-completed, and disabled/error states', () => {
    const fresh = evaluateScopeStaleness({
      connectionStatus: 'active',
      sourceStatus: 'active',
      lastCompleteAt: '2026-12-18T08:00:00.000Z',
      asOfNow: '2026-12-18T08:05:00.000Z',
      staleAfterMs: 600_000,
    });
    expect(fresh).toEqual({
      isStale: false,
      reasons: [],
      ageSinceLastCompleteMs: 300_000,
    });

    const expired = evaluateScopeStaleness({
      connectionStatus: 'active',
      sourceStatus: 'active',
      lastCompleteAt: '2026-12-18T08:00:00.000Z',
      asOfNow: '2026-12-18T09:00:00.000Z',
      staleAfterMs: 600_000,
    });
    expect(expired.isStale).toBe(true);
    expect(expired.reasons).toEqual(['stale_window_exceeded']);

    const disabled = evaluateScopeStaleness({
      connectionStatus: 'disabled',
      sourceStatus: 'error',
      lastCompleteAt: null,
      asOfNow: '2026-12-18T09:00:00.000Z',
      staleAfterMs: 600_000,
    });
    expect(disabled.isStale).toBe(true);
    expect(disabled.reasons).toEqual([
      'connection_inactive',
      'source_inactive',
      'never_completed_authoritatively',
    ]);

    expect(() =>
      evaluateScopeStaleness({
        connectionStatus: 'active',
        sourceStatus: 'active',
        lastCompleteAt: null,
        asOfNow: '2026-12-18T09:00:00.000Z',
        staleAfterMs: -1,
      })
    ).toThrow(RangeError);
  });

  it('enforces half-open [start, end) interval boundaries and non-backdating first_observed reads', () => {
    const intervalObs = makeObservationRow({
      observation_id: 'obs-interval',
      entity_family: 'statement',
      measure: 'statement_charge',
      unit: 'invoice_line',
      quantity_value: '40.000000',
      unit_amount: '80.000000',
      total_amount: '3200.000000',
      currency_code: 'USD',
      effective_at: null,
      effective_start: '2026-11-27T00:00:00.000Z',
      effective_end: '2026-12-27T00:00:00.000Z',
      effective_date_basis: 'source_effective',
      observed_at: '2026-12-01T08:00:00.000Z',
    });

    // Before start -> excluded
    expect(
      resolveMarketplaceObservationAsOf({
        tenant: TENANT,
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'statement_charge',
        observations: [intervalObs],
        asOfEffectiveAt: '2026-11-26T23:59:59.999Z',
      })
    ).toMatchObject({ found: false, effectiveStatus: 'unobserved', observation: null });

    // Exactly at start -> included
    expect(
      resolveMarketplaceObservationAsOf({
        tenant: TENANT,
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'statement_charge',
        observations: [intervalObs],
        asOfEffectiveAt: '2026-11-27T00:00:00.000Z',
      })
    ).toMatchObject({
      found: true,
      effectiveStatus: 'present',
      effectiveStart: '2026-11-27T00:00:00.000Z',
      effectiveEnd: '2026-12-27T00:00:00.000Z',
      effectiveAt: null,
    });

    // Exactly at end -> excluded (half-open)
    expect(
      resolveMarketplaceObservationAsOf({
        tenant: TENANT,
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'statement_charge',
        observations: [intervalObs],
        asOfEffectiveAt: '2026-12-27T00:00:00.000Z',
      })
    ).toMatchObject({ found: false, effectiveStatus: 'unobserved', observation: null });

    // first_observed with null effective_at OR accidental backdated effective_at is
    // strictly clamped to observed_at and never backdated.
    const firstObs = makeObservationRow({
      observation_id: 'obs-first',
      effective_at: null,
      effective_date_basis: 'first_observed',
      observed_at: '2026-12-10T09:00:00.000Z',
    });
    const backdatedFirstObs = makeObservationRow({
      observation_id: 'obs-first-backdated',
      effective_at: '2026-11-27T00:00:00.000Z',
      effective_date_basis: 'first_observed',
      observed_at: '2026-12-10T09:00:00.000Z',
    });

    expect(resolveMarketplaceObservationEffectiveBounds(firstObs).anchorIso).toBe(
      '2026-12-10T09:00:00.000Z'
    );
    expect(resolveMarketplaceObservationEffectiveBounds(backdatedFirstObs).anchorIso).toBe(
      '2026-12-10T09:00:00.000Z'
    );
    expect(
      resolveMarketplaceObservationAsOf({
        tenant: TENANT,
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'purchased_seats',
        observations: [firstObs],
        asOfEffectiveAt: '2026-12-10T08:59:59.999Z',
      })
    ).toMatchObject({ found: false, effectiveStatus: 'unobserved' });
    expect(
      resolveMarketplaceObservationAsOf({
        tenant: TENANT,
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'purchased_seats',
        observations: [firstObs],
        asOfEffectiveAt: '2026-12-10T09:00:00.000Z',
      })
    ).toMatchObject({
      found: true,
      effectiveDateBasis: 'first_observed',
      effectiveAt: '2026-12-10T09:00:00.000Z',
      observedAt: '2026-12-10T09:00:00.000Z',
    });
  });

  it('resolves late arrivals, late corrections, out-of-order observations, bitemporal cuts, and deterministic tie-breaking', () => {
    const obsA = makeObservationRow({
      observation_id: '00000000-0000-4000-8000-000000000101',
      quantity_value: '42.000000',
      effective_at: '2026-12-12T00:00:00.000Z',
      observed_at: '2026-12-12T08:00:00.000Z',
      created_at: '2026-12-12T08:00:01.000Z',
    });
    const obsB = makeObservationRow({
      observation_id: '00000000-0000-4000-8000-000000000102',
      quantity_value: '40.000000',
      effective_at: '2026-12-01T00:00:00.000Z',
      observed_at: '2026-12-13T08:00:00.000Z',
      created_at: '2026-12-13T08:00:01.000Z',
    });
    const obsC = makeObservationRow({
      observation_id: '00000000-0000-4000-8000-000000000103',
      quantity_value: '38.000000',
      effective_at: '2026-12-01T00:00:00.000Z',
      observed_at: '2026-12-14T08:00:00.000Z',
      created_at: '2026-12-14T08:00:01.000Z',
    });
    const obsD = makeObservationRow({
      observation_id: '00000000-0000-4000-8000-000000000104',
      quantity_value: '35.000000',
      effective_at: '2026-11-27T00:00:00.000Z',
      observed_at: '2026-12-10T08:00:00.000Z',
      created_at: '2026-12-15T08:00:01.000Z',
    });

    // Ingestion-time classifier detects late arrival, late correction, and out-of-order observedAt.
    expect(classifyObservationTemporalIngestion(obsB, [obsA])).toMatchObject({
      isLateArrival: true,
      isOutOfOrderObservedAt: false,
      isEffectiveRevision: false,
    });
    expect(classifyObservationTemporalIngestion(obsC, [obsA, obsB])).toMatchObject({
      isLateArrival: true,
      isOutOfOrderObservedAt: false,
      isEffectiveRevision: true,
      supersededObservationIds: [obsB.observation_id],
    });
    expect(classifyObservationTemporalIngestion(obsD, [obsA, obsB, obsC])).toMatchObject({
      isLateArrival: true,
      isOutOfOrderObservedAt: true,
    });

    const all = [obsA, obsB, obsC, obsD];

    // Best current knowledge as-of T1 (Dec 01) -> late correction obsC (38) wins and supersedes obsB.
    const asOfT1Current = resolveMarketplaceObservationAsOf({
      tenant: TENANT,
      connectionId: CONN,
      identityId: IDENTITY,
      measure: 'purchased_seats',
      observations: all,
      asOfEffectiveAt: '2026-12-01T00:00:00.000Z',
    });
    expect(asOfT1Current.observation?.observation_id).toBe(obsC.observation_id);
    expect(asOfT1Current.observation?.quantity_value).toBe('38.000000');
    expect(asOfT1Current.supersededObservationIds).toEqual([obsB.observation_id]);
    expect(asOfT1Current.arrivedLate).toBe(true);

    // Bitemporal cut as-of T1 known at O2 -> obsB (40) wins; obsC not yet observed.
    const asOfT1AtO2 = resolveMarketplaceObservationAsOf({
      tenant: TENANT,
      connectionId: CONN,
      identityId: IDENTITY,
      measure: 'purchased_seats',
      observations: all,
      asOfEffectiveAt: '2026-12-01T00:00:00.000Z',
      asOfObservedAt: '2026-12-13T08:00:00.000Z',
    });
    expect(asOfT1AtO2.observation?.observation_id).toBe(obsB.observation_id);
    expect(asOfT1AtO2.observation?.quantity_value).toBe('40.000000');

    // Bitemporal cut as-of T1 known at O1 -> obsD (35) wins.
    const asOfT1AtO1 = resolveMarketplaceObservationAsOf({
      tenant: TENANT,
      connectionId: CONN,
      identityId: IDENTITY,
      measure: 'purchased_seats',
      observations: all,
      asOfEffectiveAt: '2026-12-01T00:00:00.000Z',
      asOfObservedAt: '2026-12-12T08:00:00.000Z',
    });
    expect(asOfT1AtO1.observation?.observation_id).toBe(obsD.observation_id);

    // As-of T2 (Dec 12) -> obsA (42) remains latest effective despite obsC having later observed_at.
    const asOfT2 = resolveMarketplaceObservationAsOf({
      tenant: TENANT,
      connectionId: CONN,
      identityId: IDENTITY,
      measure: 'purchased_seats',
      observations: all,
      asOfEffectiveAt: '2026-12-20T00:00:00.000Z',
    });
    expect(asOfT2.observation?.observation_id).toBe(obsA.observation_id);
    expect(asOfT2.observation?.quantity_value).toBe('42.000000');

    // History retains all 4 observations with exact supersession & late indicators.
    const history = annotateMarketplaceObservationHistory(all);
    expect(history).toHaveLength(4);
    const histB = history.find((h) => h.observation.observation_id === obsB.observation_id)!;
    const histD = history.find((h) => h.observation.observation_id === obsD.observation_id)!;
    expect(histB.isSuperseded).toBe(true);
    expect(histB.supersededByObservationId).toBe(obsC.observation_id);
    expect(histD.isOutOfOrderObservedAt).toBe(true);

    // Tie-breaking on identical effective_at, observed_at, and created_at uses observation_id DESC.
    const tie1 = makeObservationRow({
      observation_id: '00000000-0000-4000-8000-000000000201',
      quantity_value: '10.000000',
    });
    const tie2 = makeObservationRow({
      observation_id: '00000000-0000-4000-8000-000000000202',
      quantity_value: '20.000000',
    });
    const tieWin = resolveMarketplaceObservationAsOf({
      tenant: TENANT,
      connectionId: CONN,
      identityId: IDENTITY,
      measure: 'purchased_seats',
      observations: [tie1, tie2],
      asOfEffectiveAt: '2026-12-01T00:00:00.000Z',
    });
    expect(tieWin.observation?.observation_id).toBe(tie2.observation_id);
  });

  it('distinguishes all six MarketplaceValueStatus values and preserves lastGoodObservation when stale', () => {
    const presentObs = makeObservationRow({
      observation_id: 'obs-present',
      quantity_value: '25.000000',
      value_status: 'present',
      effective_at: '2026-12-01T00:00:00.000Z',
      observed_at: '2026-12-01T08:00:00.000Z',
    });
    const explicitZeroObs = makeObservationRow({
      observation_id: 'obs-zero',
      quantity_value: '0.000000',
      value_status: 'explicit_zero',
      effective_at: '2026-12-05T00:00:00.000Z',
      observed_at: '2026-12-05T08:00:00.000Z',
    });
    const missingObs = makeObservationRow({
      observation_id: 'obs-missing',
      quantity_value: null,
      value_status: 'missing',
      effective_at: '2026-12-06T00:00:00.000Z',
      observed_at: '2026-12-06T08:00:00.000Z',
    });
    const unsupportedObs = makeObservationRow({
      observation_id: 'obs-unsupported',
      quantity_value: null,
      value_status: 'unsupported',
      effective_at: '2026-12-07T00:00:00.000Z',
      observed_at: '2026-12-07T08:00:00.000Z',
    });
    const explicitStaleObs = makeObservationRow({
      observation_id: 'obs-stale',
      quantity_value: null,
      value_status: 'stale',
      effective_at: '2026-12-08T00:00:00.000Z',
      observed_at: '2026-12-08T08:00:00.000Z',
    });
    const removedObs = makeObservationRow({
      observation_id: 'obs-removed',
      quantity_value: null,
      value_status: 'removed',
      effective_at: '2026-12-09T00:00:00.000Z',
      observed_at: '2026-12-09T08:00:00.000Z',
      payload_metadata: {
        _marketplace: { provenance: 'inferred_complete_snapshot_absence' },
      },
    });

    const freshHealth = makeScopeHealth();
    const staleHealth = makeScopeHealth({
      sourceStatus: 'disabled',
      isStale: true,
      stalenessReasons: ['source_inactive'],
    });

    expect(
      resolveMarketplaceObservationAsOf({
        tenant: TENANT,
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'purchased_seats',
        observations: [presentObs, explicitZeroObs],
        asOfEffectiveAt: '2026-12-05T00:00:00.000Z',
        scopeHealth: freshHealth,
      })
    ).toMatchObject({
      observedStatus: 'explicit_zero',
      effectiveStatus: 'explicit_zero',
      isStale: false,
      observation: { quantity_value: '0.000000' },
      lastGoodObservation: { observation_id: 'obs-zero', quantity_value: '0.000000' },
    });

    expect(
      resolveMarketplaceObservationAsOf({
        tenant: TENANT,
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'purchased_seats',
        observations: [presentObs, missingObs],
        asOfEffectiveAt: '2026-12-06T00:00:00.000Z',
        scopeHealth: freshHealth,
      })
    ).toMatchObject({
      observedStatus: 'missing',
      effectiveStatus: 'missing',
      lastGoodObservation: { observation_id: 'obs-present', quantity_value: '25.000000' },
    });

    expect(
      resolveMarketplaceObservationAsOf({
        tenant: TENANT,
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'purchased_seats',
        observations: [unsupportedObs],
        asOfEffectiveAt: '2026-12-07T00:00:00.000Z',
        scopeHealth: freshHealth,
      })
    ).toMatchObject({
      observedStatus: 'unsupported',
      effectiveStatus: 'unsupported',
      lastGoodObservation: null,
    });

    expect(
      resolveMarketplaceObservationAsOf({
        tenant: TENANT,
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'purchased_seats',
        observations: [presentObs, explicitStaleObs],
        asOfEffectiveAt: '2026-12-08T00:00:00.000Z',
        scopeHealth: freshHealth,
      })
    ).toMatchObject({
      observedStatus: 'stale',
      effectiveStatus: 'stale',
      isStale: true,
      stalenessReasons: ['explicit_stale_observation'],
      lastGoodObservation: { observation_id: 'obs-present', quantity_value: '25.000000' },
    });

    // Disabled source surfaces effectiveStatus 'stale' while preserving retained last-good observation.
    expect(
      resolveMarketplaceObservationAsOf({
        tenant: TENANT,
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'purchased_seats',
        observations: [presentObs],
        asOfEffectiveAt: '2026-12-08T00:00:00.000Z',
        scopeHealth: staleHealth,
      })
    ).toMatchObject({
      observedStatus: 'present',
      effectiveStatus: 'stale',
      isStale: true,
      stalenessReasons: ['source_inactive'],
      lastGoodObservation: { observation_id: 'obs-present', quantity_value: '25.000000' },
    });

    expect(
      resolveMarketplaceObservationAsOf({
        tenant: TENANT,
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'purchased_seats',
        observations: [presentObs, removedObs],
        asOfEffectiveAt: '2026-12-09T00:00:00.000Z',
        scopeHealth: freshHealth,
      })
    ).toMatchObject({
      observedStatus: 'removed',
      effectiveStatus: 'removed',
      removalProvenance: 'inferred_complete_snapshot_absence',
      lastGoodObservation: { observation_id: 'obs-present' },
    });
  });

  it('validates non-value monetary statuses, explicit_zero normalization, and effectiveDateBasis rules in runner validation', () => {
    const provider = createProcurementFixtureProvider();
    const stream = provider.streams[0];
    const source = {
      account_scope: 'acct-1',
      provider_namespace: 'ns-1',
      stream_key: stream.streamKey,
    };

    const makeOffer = (
      overrides: Partial<MarketplaceNormalizedRecord>
    ): MarketplaceNormalizedRecord =>
      ({
        entityFamily: 'offer',
        subject: {
          accountScope: 'acct-1',
          providerNamespace: 'ns-1',
          entityFamily: 'offer',
          externalId: 'offer-status-test',
        },
        measure: 'unit_wholesale_cost',
        unit: 'seat_month',
        unitAmount: null,
        totalAmount: null,
        currencyCode: null,
        effective: {
          effectiveAt: '2026-12-01T00:00:00.000Z',
          effectiveDateBasis: 'source_effective',
        },
        observedAt: '2026-12-18T08:00:00.000Z',
        sourceEvidenceRef: 'ref-status',
        contentFingerprint: 'fp-status',
        valueStatus: 'missing',
        ...overrides,
      }) as MarketplaceNormalizedRecord;

    const page: MarketplaceReaderResponse = {
      records: [
        makeOffer({ valueStatus: 'missing', sourceEvidenceRef: 'ref-missing' }),
        makeOffer({ valueStatus: 'unsupported', sourceEvidenceRef: 'ref-unsupported' }),
        makeOffer({ valueStatus: 'stale', sourceEvidenceRef: 'ref-stale' }),
        makeOffer({ valueStatus: 'removed', sourceEvidenceRef: 'ref-removed' }),
        makeOffer({
          valueStatus: 'explicit_zero',
          unitAmount: null,
          currencyCode: 'USD',
          sourceEvidenceRef: 'ref-zero',
        }),
        makeOffer({
          valueStatus: 'present',
          unitAmount: '50',
          currencyCode: 'USD',
          effective: {
            effectiveAt: null,
            effectiveStart: null,
            effectiveDateBasis: 'first_observed',
          },
          observedAt: '2026-12-18T08:00:00.000Z',
          sourceEvidenceRef: 'ref-first-obs-anchor',
        }),
        // Rejections:
        makeOffer({
          valueStatus: 'stale',
          unitAmount: '50',
          currencyCode: null, // stale with monetary value requires currency
          sourceEvidenceRef: 'ref-bad-stale-no-currency',
        }),
        makeOffer({
          valueStatus: 'present',
          unitAmount: '50',
          currencyCode: 'USD',
          effective: {
            effectiveAt: null,
            effectiveStart: null,
            effectiveDateBasis: 'source_effective', // requires effectiveAt or effectiveStart
          },
          sourceEvidenceRef: 'ref-bad-source-eff-missing-date',
        }),
        makeOffer({
          valueStatus: 'present',
          unitAmount: '50',
          currencyCode: 'USD',
          effective: {
            effectiveAt: '2026-11-27T00:00:00.000Z', // backdated before observedAt
            effectiveDateBasis: 'first_observed',
          },
          observedAt: '2026-12-18T08:00:00.000Z',
          sourceEvidenceRef: 'ref-bad-backdated-first-obs',
        }),
      ],
      nextCheckpoint: null,
      coverage: {
        accountScope: 'acct-1',
        providerNamespace: 'ns-1',
        streamKey: stream.streamKey,
        authoritative: true,
      },
      mode: 'snapshot',
      completeness: 'complete',
      rowRejections: [],
    };

    const validated = validateMarketplaceReaderResponse(page, {
      source,
      provider,
      stream,
      pageSize: 20,
    });

    expect(validated.validRecords.map((r) => r.sourceEvidenceRef)).toEqual([
      'ref-missing',
      'ref-unsupported',
      'ref-stale',
      'ref-removed',
      'ref-zero',
      'ref-first-obs-anchor',
    ]);
    const zeroRec = validated.validRecords.find((r) => r.sourceEvidenceRef === 'ref-zero')!;
    expect(zeroRec.unitAmount).toBe('0.000000');
    const anchoredRec = validated.validRecords.find(
      (r) => r.sourceEvidenceRef === 'ref-first-obs-anchor'
    )!;
    expect(anchoredRec.effective.effectiveDateBasis).toBe('first_observed');
    expect(anchoredRec.effective.effectiveAt).toBe('2026-12-18T08:00:00.000Z');

    expect(validated.rowRejections.map((r) => r.sourceEvidenceRef)).toEqual([
      'ref-bad-stale-no-currency',
      'ref-bad-source-eff-missing-date',
      'ref-bad-backdated-first-obs',
    ]);

    // Undeclared measure still throws explicit unsupported_measure error.
    expect(() =>
      validateMarketplaceReaderResponse(
        {
          ...page,
          records: [makeOffer({ measure: 'undeclared_metric', valueStatus: 'unsupported' })],
        },
        { source, provider, stream, pageSize: 10 }
      )
    ).toThrowError(MarketplaceReaderError);
  });

  it('computes identity active/removed status cleanly across multi-measure and late-historical observations', () => {
    const activeA = makeObservationRow({
      observation_id: 'id-1',
      measure: 'purchased_seats',
      value_status: 'present',
      effective_at: '2026-12-01T00:00:00.000Z',
    });
    const removedA = makeObservationRow({
      observation_id: 'id-2',
      measure: 'purchased_seats',
      value_status: 'removed',
      effective_at: '2026-12-10T00:00:00.000Z',
    });
    const activeB = makeObservationRow({
      observation_id: 'id-3',
      measure: 'unit_wholesale_cost',
      value_status: 'present',
      effective_at: '2026-12-01T00:00:00.000Z',
    });
    const lateHistoricalA = makeObservationRow({
      observation_id: 'id-4',
      measure: 'purchased_seats',
      value_status: 'present',
      effective_at: '2026-11-28T00:00:00.000Z',
      observed_at: '2026-12-15T00:00:00.000Z',
    });
    const reactivatedA = makeObservationRow({
      observation_id: 'id-5',
      measure: 'purchased_seats',
      value_status: 'present',
      effective_at: '2026-12-20T00:00:00.000Z',
    });

    // Only one measure removed while sibling measure is active -> stays active.
    expect(resolveMarketplaceLatestIdentityStatus('active', [activeA, removedA, activeB])).toBe(
      'active'
    );
    // All tracked measures removed -> transitions to removed.
    expect(resolveMarketplaceLatestIdentityStatus('active', [activeA, removedA])).toBe('removed');
    // Late historical observation earlier than removal does NOT reactivate.
    expect(
      resolveMarketplaceLatestIdentityStatus('removed', [activeA, removedA, lateHistoricalA])
    ).toBe('removed');
    // Later non-removed observation reactivates identity.
    expect(
      resolveMarketplaceLatestIdentityStatus('removed', [activeA, removedA, reactivatedA])
    ).toBe('active');
    // Archived identity stays archived.
    expect(resolveMarketplaceLatestIdentityStatus('archived', [activeA])).toBe('archived');
  });

  it('keeps defaultMarketplaceProviderRegistry empty and enforces inert CE stubs with zero ee/ imports', async () => {
    expect(defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);

    expect(() =>
      ceStubMarketplace.evaluateAbsenceRemovalEligibility({
        removalSemantics: 'complete_snapshot_absence',
        feedMode: 'snapshot',
        responseFeedMode: 'snapshot',
        scopeMatches: true,
        allPagesAuthoritative: true,
        reachedTerminalCompletion: true,
        finalPageCompleteness: 'complete',
        hadUnknownCompleteness: false,
        hadRowRejections: false,
        startedFromBeginning: true,
      })
    ).toThrowError(ceStubMarketplace.MarketplaceProviderRegistryError);

    await expect(
      ceStubMarketplace.runMarketplaceCoverageTemporalConformance({} as never)
    ).rejects.toThrowError(ceStubMarketplace.MarketplaceProviderRegistryError);

    expect(
      await ceStubMarketplace.getMarketplaceScopeHealth({} as never, TENANT, CONN, SOURCE)
    ).toBeNull();
    expect(await ceStubMarketplace.listMarketplaceScopeHealth({} as never, TENANT)).toEqual([]);
    expect(
      await ceStubMarketplace.readAsOfMarketplaceScopeEvidence({} as never, TENANT, {
        connectionId: CONN,
        asOfEffectiveAt: '2026-12-18T00:00:00.000Z',
      })
    ).toEqual([]);
    expect(
      await ceStubMarketplace.readLatestMarketplaceEvidence({} as never, TENANT, {
        connectionId: CONN,
        identityId: IDENTITY,
        measure: 'purchased_seats',
      })
    ).toMatchObject({ found: false, effectiveStatus: 'unobserved', observation: null });
    expect(
      await ceStubMarketplace.readMarketplaceObservationHistory({} as never, TENANT, {
        connectionId: CONN,
      })
    ).toEqual([]);

    const stubFile = path.resolve(
      __dirname,
      '../../../../../packages/ee/src/lib/integrations/marketplace/coverageTemporal.ts'
    );
    const content = fs.readFileSync(stubFile, 'utf8');
    expect(content).not.toMatch(/from\s+['"](?:\.\.\/)*ee\//);
    expect(content).not.toMatch(/from\s+['"]@ee\//);
  });
});
