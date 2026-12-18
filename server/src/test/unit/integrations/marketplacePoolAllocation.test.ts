import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MarketplaceAllocationError,
  assertCompatibleUnitOfMeasure,
  classifyPartitionCandidates,
  createStaticIdentityPartitionResolver,
  evaluatePoolAllocationAsOfPure,
  evaluatePoolAllocationForPeriodPure,
  normalizeAllocationQuantity,
  normalizeConfidenceScore,
  normalizePartitionOutcome,
  planShareIntervalTransitionPure,
  projectClientPoolAllocationAsOfPure,
  projectClientPoolAllocationForPeriodPure,
  resolveSubscriptionCapacityAtPure,
  type PoolAllocationShareRecord,
  type PoolFundingLinkInput,
  type PoolFundingSubscriptionSnapshot,
  type PoolMetadataRef,
  type SubscriptionCapacityObservationCandidate,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';

const POOL_REF: PoolMetadataRef = {
  poolSubjectMappingId: 'pool-map-1',
  serviceId: 'svc-m365-bp',
  connectionId: 'conn-cons-1',
  externalIdentityId: 'ext-pool-1',
  unitOfMeasure: 'seat',
};

function makeShare(
  overrides: Partial<PoolAllocationShareRecord> & {
    allocationShareId: string;
    allocationSubjectKey: string;
    allocationStatus: 'unique' | 'unallocated' | 'conflicting';
    effectiveStart: string;
  }
): PoolAllocationShareRecord {
  const status = overrides.allocationStatus;
  return {
    poolSubjectMappingId: POOL_REF.poolSubjectMappingId,
    assigneeExternalId: overrides.allocationSubjectKey,
    connectionId: 'conn-cons-1',
    assignmentIdentityId: null,
    sourceObservationId: null,
    clientId: status === 'unique' ? (overrides.clientId ?? 'client-a') : null,
    candidateClientIds:
      overrides.candidateClientIds ??
      (status === 'unique'
        ? [overrides.clientId ?? 'client-a']
        : status === 'conflicting'
          ? ['client-a', 'client-b']
          : []),
    isHeld: status === 'conflicting',
    quantity: '1.000000',
    unit: 'seat',
    effectiveEnd: null,
    effectiveDateBasis: 'source_effective',
    observedAt: overrides.effectiveStart,
    confidenceScore: status === 'unique' ? '1.0000' : null,
    confidenceLevel: status === 'unique' ? 'high' : null,
    resolverKey: 'fixture-directory-partition',
    partitionRuleRef: status === 'unique' ? 'domain:alpha.example' : null,
    reasonCode:
      status === 'unallocated'
        ? 'no_matching_client_partition'
        : status === 'conflicting'
          ? 'multiple_matching_client_partitions'
          : null,
    reasonDetail: null,
    sourceEvidenceRef: 'cons-page-1:row-1',
    resolvedBy: null,
    resolvedAt: null,
    resolutionNote: null,
    ...overrides,
  };
}

function makeFundingSnapshot(
  overrides: Partial<PoolFundingSubscriptionSnapshot> & {
    fundingLinkId: string;
    subscriptionSubjectMappingId: string;
  }
): PoolFundingSubscriptionSnapshot {
  return {
    connectionId: 'conn-proc-1',
    externalIdentityId: `ext-${overrides.subscriptionSubjectMappingId}`,
    supplierOfferId: `offer-${overrides.subscriptionSubjectMappingId}`,
    billingTerm: 'monthly',
    commitmentTerm: 'P1M',
    unitOfMeasure: 'seat',
    linkEffectiveStart: '2026-11-01T00:00:00.000Z',
    linkEffectiveEnd: null,
    capacityStatus: 'available',
    fundedQuantity: '25.000000',
    unit: 'seat',
    observationId: `obs-${overrides.subscriptionSubjectMappingId}`,
    sourceEvidenceRef: `proc:${overrides.subscriptionSubjectMappingId}`,
    effectiveAt: '2026-11-01T00:00:00.000Z',
    effectiveStart: null,
    effectiveEnd: null,
    effectiveDateBasis: 'source_effective',
    observedAt: '2026-11-01T01:00:00.000Z',
    valueStatus: 'present',
    ...overrides,
  };
}

describe('Marketplace shared-pool allocation contracts & pure evaluators (S5 — F013, F014)', () => {
  it('classifies and normalizes resolver seam outcomes (unique, unallocated, conflicting/held)', async () => {
    const resolver = createStaticIdentityPartitionResolver(
      'entra-partition-fixture',
      (subject) => {
        if (subject.allocationSubjectKey === 'user-a') {
          return classifyPartitionCandidates({
            allocationSubjectKey: subject.allocationSubjectKey,
            candidateClientIds: ['client-a'],
            confidence: { score: 0.985, level: 'high' },
            partitionRuleRef: 'upn-domain:alpha.example',
          });
        }
        if (subject.allocationSubjectKey === 'user-ambig') {
          return classifyPartitionCandidates({
            allocationSubjectKey: subject.allocationSubjectKey,
            candidateClientIds: ['client-b', 'client-a', 'client-a'],
            partitionRuleRef: 'group-overlap:shared-exec',
          });
        }
        return classifyPartitionCandidates({
          allocationSubjectKey: subject.allocationSubjectKey,
          candidateClientIds: [],
          unallocatedReasonCode: 'external_guest_account',
        });
      }
    );

    const outcomes = await resolver.resolvePartition({
      tenant: 'tenant-1',
      poolSubjectMappingId: POOL_REF.poolSubjectMappingId,
      serviceId: POOL_REF.serviceId,
      effectiveAt: '2026-11-27T00:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-11-27T00:05:00.000Z',
      subjects: [
        { allocationSubjectKey: 'user-a', quantity: '1', unit: 'seat' },
        { allocationSubjectKey: 'user-ambig', quantity: '1', unit: 'seat' },
        { allocationSubjectKey: 'user-unmatched', quantity: '1', unit: 'seat' },
      ],
    });

    const [uniqueOut, conflictingOut, unallocatedOut] = outcomes.map(normalizePartitionOutcome);

    expect(uniqueOut).toMatchObject({
      allocationSubjectKey: 'user-a',
      allocationStatus: 'unique',
      clientId: 'client-a',
      candidateClientIds: ['client-a'],
      isHeld: false,
      confidenceScore: '0.9850',
      confidenceLevel: 'high',
      partitionRuleRef: 'upn-domain:alpha.example',
    });

    expect(conflictingOut).toMatchObject({
      allocationSubjectKey: 'user-ambig',
      allocationStatus: 'conflicting',
      clientId: null,
      candidateClientIds: ['client-a', 'client-b'],
      isHeld: true,
      reasonCode: 'multiple_matching_client_partitions',
    });

    expect(unallocatedOut).toMatchObject({
      allocationSubjectKey: 'user-unmatched',
      allocationStatus: 'unallocated',
      clientId: null,
      candidateClientIds: [],
      isHeld: false,
      reasonCode: 'external_guest_account',
    });
  });

  it('enforces exact half-open transfer boundary semantics at T (T-1ms -> Client A, T -> Client B, zero gap/overlap)', () => {
    const t0 = '2026-11-27T00:00:00.000Z';
    const tTransfer = '2026-12-12T00:00:00.000Z';
    const tBeforeMs = new Date(new Date(tTransfer).getTime() - 1).toISOString();

    const initialShare = makeShare({
      allocationShareId: 'share-1',
      allocationSubjectKey: 'user-transfer',
      allocationStatus: 'unique',
      clientId: 'client-a',
      effectiveStart: t0,
      effectiveEnd: null,
    });

    // Replay at T0 is idempotent.
    expect(
      planShareIntervalTransitionPure([initialShare], {
        allocationStatus: 'unique',
        clientId: 'client-a',
        candidateClientIds: ['client-a'],
        isHeld: false,
        quantity: '1',
        unit: 'seat',
        effectiveStart: t0,
      })
    ).toMatchObject({ action: 'unchanged' });

    // Re-syncing unchanged state at a later instant keeps [T0, null) without splitting.
    expect(
      planShareIntervalTransitionPure([initialShare], {
        allocationStatus: 'unique',
        clientId: 'client-a',
        candidateClientIds: ['client-a'],
        isHeld: false,
        quantity: '1',
        unit: 'seat',
        effectiveStart: '2026-12-05T00:00:00.000Z',
      })
    ).toMatchObject({ action: 'unchanged' });

    // Transfer from Client A -> Client B at tTransfer closes [t0, tTransfer) and opens [tTransfer, null).
    const transferPlan = planShareIntervalTransitionPure([initialShare], {
      allocationStatus: 'unique',
      clientId: 'client-b',
      candidateClientIds: ['client-b'],
      isHeld: false,
      quantity: '1',
      unit: 'seat',
      effectiveStart: tTransfer,
    });
    expect(transferPlan).toEqual({
      action: 'transition',
      closeShare: initialShare,
      closeAtIso: tTransfer,
    });

    const postTransferShares: PoolAllocationShareRecord[] = [
      { ...initialShare, effectiveEnd: tTransfer },
      makeShare({
        allocationShareId: 'share-2',
        allocationSubjectKey: 'user-transfer',
        allocationStatus: 'unique',
        clientId: 'client-b',
        effectiveStart: tTransfer,
        effectiveEnd: null,
      }),
    ];

    const funding = [
      makeFundingSnapshot({
        fundingLinkId: 'link-1',
        subscriptionSubjectMappingId: 'sub-1',
        fundedQuantity: '5.000000',
      }),
    ];

    const viewJustBefore = evaluatePoolAllocationAsOfPure({
      pool: POOL_REF,
      asOf: tBeforeMs,
      fundingSnapshots: funding,
      shares: postTransferShares,
    });
    expect(viewJustBefore.totalAssignedQuantity).toBe('1.000000');
    expect(viewJustBefore.clientAllocations.map((c) => [c.clientId, c.allocatedQuantity])).toEqual([
      ['client-a', '1.000000'],
    ]);

    const viewAtBoundary = evaluatePoolAllocationAsOfPure({
      pool: POOL_REF,
      asOf: tTransfer,
      fundingSnapshots: funding,
      shares: postTransferShares,
    });
    expect(viewAtBoundary.totalAssignedQuantity).toBe('1.000000');
    expect(viewAtBoundary.clientAllocations.map((c) => [c.clientId, c.allocatedQuantity])).toEqual([
      ['client-b', '1.000000'],
    ]);

    // Attempting to insert an overlapping share inside closed [t0, tTransfer) fails fast.
    expect(() =>
      planShareIntervalTransitionPure(postTransferShares, {
        allocationStatus: 'unique',
        clientId: 'client-b',
        candidateClientIds: ['client-b'],
        isHeld: false,
        quantity: '1',
        unit: 'seat',
        effectiveStart: '2026-12-01T00:00:00.000Z',
      })
    ).toThrowError(MarketplaceAllocationError);
    try {
      planShareIntervalTransitionPure(postTransferShares, {
        allocationStatus: 'unique',
        clientId: 'client-b',
        candidateClientIds: ['client-b'],
        isHeld: false,
        quantity: '1',
        unit: 'seat',
        effectiveStart: '2026-12-01T00:00:00.000Z',
      });
    } catch (error) {
      expect((error as MarketplaceAllocationError).code).toBe('overlap_conflict');
    }
  });

  it('handles conflict lifecycle: held while conflicting, transitions cleanly to unique at T2 without altering T < T2', () => {
    const t0 = '2026-11-27T00:00:00.000Z';
    const t2 = '2026-12-18T00:00:00.000Z';

    const heldShare = makeShare({
      allocationShareId: 'share-c1',
      allocationSubjectKey: 'user-ambig',
      allocationStatus: 'conflicting',
      candidateClientIds: ['client-a', 'client-b'],
      effectiveStart: t0,
      effectiveEnd: t2,
    });
    const resolvedShare = makeShare({
      allocationShareId: 'share-c2',
      allocationSubjectKey: 'user-ambig',
      allocationStatus: 'unique',
      clientId: 'client-a',
      effectiveStart: t2,
      effectiveEnd: null,
      confidenceLevel: 'manual',
      resolverKey: 'operator_resolution',
      resolvedBy: 'admin-1',
      resolvedAt: t2,
    });

    const funding = [
      makeFundingSnapshot({
        fundingLinkId: 'link-1',
        subscriptionSubjectMappingId: 'sub-1',
        fundedQuantity: '10.000000',
      }),
    ];

    const beforeResolve = evaluatePoolAllocationAsOfPure({
      pool: POOL_REF,
      asOf: '2026-12-17T23:59:59.999Z',
      fundingSnapshots: funding,
      shares: [heldShare, resolvedShare],
    });
    expect(beforeResolve.hasConflicts).toBe(true);
    expect(beforeResolve.hasHeldChanges).toBe(true);
    expect(beforeResolve.conflicting.totalQuantity).toBe('1.000000');
    expect(beforeResolve.clientAllocations).toEqual([]);
    expect(beforeResolve.residualQuantity).toBe('9.000000');

    const atResolve = evaluatePoolAllocationAsOfPure({
      pool: POOL_REF,
      asOf: t2,
      fundingSnapshots: funding,
      shares: [heldShare, resolvedShare],
    });
    expect(atResolve.hasConflicts).toBe(false);
    expect(atResolve.hasHeldChanges).toBe(false);
    expect(atResolve.conflicting.totalQuantity).toBe('0.000000');
    expect(atResolve.clientAllocations.map((c) => [c.clientId, c.allocatedQuantity])).toEqual([
      ['client-a', '1.000000'],
    ]);
    expect(atResolve.residualQuantity).toBe('9.000000');
  });

  it('aggregates multiple funding subscriptions (different terms/suppliers) into 1 pool counted once, with distinct residual, over-allocation, explicit_zero, partial, and missing states', () => {
    const shares = [
      makeShare({
        allocationShareId: 's-a',
        allocationSubjectKey: 'user-a',
        allocationStatus: 'unique',
        clientId: 'client-a',
        quantity: '20.000000',
        effectiveStart: '2026-11-27T00:00:00.000Z',
      }),
      makeShare({
        allocationShareId: 's-b',
        allocationSubjectKey: 'user-b',
        allocationStatus: 'unique',
        clientId: 'client-b',
        quantity: '14.000000',
        effectiveStart: '2026-11-27T00:00:00.000Z',
      }),
      makeShare({
        allocationShareId: 's-c',
        allocationSubjectKey: 'user-c',
        allocationStatus: 'conflicting',
        candidateClientIds: ['client-a', 'client-b'],
        quantity: '1.000000',
        effectiveStart: '2026-11-27T00:00:00.000Z',
      }),
      makeShare({
        allocationShareId: 's-u',
        allocationSubjectKey: 'user-u',
        allocationStatus: 'unallocated',
        quantity: '1.000000',
        effectiveStart: '2026-11-27T00:00:00.000Z',
      }),
    ];

    // 1. Multi-supplier normal residual: 25 (annual) + 15 (monthly) = 40 funded, 36 assigned (NOT 72), 4 residual at pool scope.
    const normal = evaluatePoolAllocationAsOfPure({
      pool: POOL_REF,
      asOf: '2026-12-01T00:00:00.000Z',
      fundingSnapshots: [
        makeFundingSnapshot({
          fundingLinkId: 'link-annual',
          subscriptionSubjectMappingId: 'sub-annual',
          billingTerm: 'annual',
          commitmentTerm: 'P1Y',
          fundedQuantity: '25.000000',
        }),
        makeFundingSnapshot({
          fundingLinkId: 'link-monthly',
          subscriptionSubjectMappingId: 'sub-monthly',
          billingTerm: 'monthly',
          commitmentTerm: 'P1M',
          fundedQuantity: '15.000000',
        }),
      ],
      shares,
    });
    expect(normal.fundingStatus).toBe('available');
    expect(normal.fundingSubscriptionCount).toBe(2);
    expect(normal.totalFundedQuantity).toBe('40.000000');
    expect(normal.totalAssignedQuantity).toBe('36.000000');
    expect(normal.totalUniqueAllocatedQuantity).toBe('34.000000');
    expect(normal.conflicting.totalQuantity).toBe('1.000000');
    expect(normal.unallocated.totalQuantity).toBe('1.000000');
    expect(normal.residualQuantity).toBe('4.000000');
    expect(normal.overAllocatedQuantity).toBe('0.000000');
    expect(normal.isOverAllocated).toBe(false);

    // Client-scoped projection excludes other clients AND excludes pool-scope residual.
    const clientAView = projectClientPoolAllocationAsOfPure(normal, 'client-a');
    expect(clientAView.allocatedQuantity).toBe('20.000000');
    expect(clientAView.subjectCount).toBe(1);
    expect(clientAView.hasHeldConflictsForClient).toBe(true);
    expect(clientAView.heldConflictQuantityForClient).toBe('1.000000');
    expect(clientAView.heldConflictSubjectKeys).toEqual(['user-c']);
    expect(JSON.stringify(clientAView)).not.toContain('client-b');

    // 2. Over-allocation: 30 funded < 36 assigned -> residual = 0, overAllocated = 6.
    const over = evaluatePoolAllocationAsOfPure({
      pool: POOL_REF,
      asOf: '2026-12-01T00:00:00.000Z',
      fundingSnapshots: [
        makeFundingSnapshot({
          fundingLinkId: 'link-1',
          subscriptionSubjectMappingId: 'sub-1',
          fundedQuantity: '30.000000',
        }),
      ],
      shares,
    });
    expect(over.fundingStatus).toBe('available');
    expect(over.residualQuantity).toBe('0.000000');
    expect(over.overAllocatedQuantity).toBe('6.000000');
    expect(over.isOverAllocated).toBe(true);

    // 3. Explicit zero funded capacity -> distinct from missing; assigned 36 -> overAllocated = 36.
    const explicitZero = evaluatePoolAllocationAsOfPure({
      pool: POOL_REF,
      asOf: '2026-12-01T00:00:00.000Z',
      fundingSnapshots: [
        makeFundingSnapshot({
          fundingLinkId: 'link-1',
          subscriptionSubjectMappingId: 'sub-1',
          capacityStatus: 'explicit_zero',
          fundedQuantity: '0.000000',
          valueStatus: 'explicit_zero',
        }),
      ],
      shares,
    });
    expect(explicitZero.fundingStatus).toBe('explicit_zero');
    expect(explicitZero.totalFundedQuantity).toBe('0.000000');
    expect(explicitZero.overAllocatedQuantity).toBe('36.000000');
    expect(explicitZero.isOverAllocated).toBe(true);

    // 4. Missing funding evidence -> NEVER treated as 0.
    const missing = evaluatePoolAllocationAsOfPure({
      pool: POOL_REF,
      asOf: '2026-12-01T00:00:00.000Z',
      fundingSnapshots: [
        makeFundingSnapshot({
          fundingLinkId: 'link-1',
          subscriptionSubjectMappingId: 'sub-1',
          capacityStatus: 'missing',
          fundedQuantity: null,
          valueStatus: 'missing',
        }),
      ],
      shares,
    });
    expect(missing.fundingStatus).toBe('missing');
    expect(missing.totalFundedQuantity).toBeNull();
    expect(missing.knownFundedQuantity).toBeNull();
    expect(missing.residualQuantity).toBeNull();
    expect(missing.overAllocatedQuantity).toBeNull();
    expect(missing.isOverAllocated).toBe(false);
    expect(missing.hasMissingFunding).toBe(true);
    expect(missing.missingFundingSubscriptionIds).toEqual(['sub-1']);

    // 5. Partial funding (one supplier available, second supplier missing) -> totalFunded = null, knownFunded = 25.
    const partial = evaluatePoolAllocationAsOfPure({
      pool: POOL_REF,
      asOf: '2026-12-01T00:00:00.000Z',
      fundingSnapshots: [
        makeFundingSnapshot({
          fundingLinkId: 'link-1',
          subscriptionSubjectMappingId: 'sub-1',
          capacityStatus: 'available',
          fundedQuantity: '25.000000',
        }),
        makeFundingSnapshot({
          fundingLinkId: 'link-2',
          subscriptionSubjectMappingId: 'sub-2',
          capacityStatus: 'stale',
          fundedQuantity: null,
          valueStatus: 'stale',
        }),
      ],
      shares,
    });
    expect(partial.fundingStatus).toBe('partial');
    expect(partial.totalFundedQuantity).toBeNull();
    expect(partial.knownFundedQuantity).toBe('25.000000');
    expect(partial.residualQuantity).toBeNull();
    expect(partial.hasMissingFunding).toBe(true);
    expect(partial.missingFundingSubscriptionIds).toEqual(['sub-2']);
  });

  it('splits a 27th–26th billing cycle with a day-12 transfer into exact contiguous half-open segments', () => {
    const cycleStart = '2026-11-27T00:00:00.000Z';
    const day12 = '2026-12-12T00:00:00.000Z';
    const cycleEnd = '2026-12-26T00:00:00.000Z';

    const link1: PoolFundingLinkInput = {
      fundingLinkId: 'link-1',
      subscriptionSubjectMappingId: 'sub-1',
      connectionId: 'conn-1',
      externalIdentityId: 'ext-sub-1',
      serviceId: POOL_REF.serviceId,
      supplierOfferId: 'offer-1',
      billingTerm: 'annual',
      commitmentTerm: 'P1Y',
      unitOfMeasure: 'seat',
      status: 'active',
      effectiveStart: '2026-11-01T00:00:00.000Z',
      effectiveEnd: null,
    };
    const obs1: SubscriptionCapacityObservationCandidate = {
      observation_id: 'obs-1',
      entity_family: 'subscription_term',
      measure: 'purchased_seats',
      unit: 'seat',
      quantity_value: '40.000000',
      unit_amount: null,
      currency_code: null,
      effective_at: '2026-11-01T00:00:00.000Z',
      effective_start: null,
      effective_end: null,
      effective_date_basis: 'source_effective',
      observed_at: '2026-11-01T01:00:00.000Z',
      source_evidence_ref: 'proc:1',
      value_status: 'present',
      created_at: '2026-11-01T01:00:00.000Z',
    };

    expect(resolveSubscriptionCapacityAtPure(link1, [obs1], cycleStart).fundedQuantity).toBe(
      '40.000000'
    );

    const shares: PoolAllocationShareRecord[] = [
      makeShare({
        allocationShareId: 's-static-a',
        allocationSubjectKey: 'user-a-1',
        allocationStatus: 'unique',
        clientId: 'client-a',
        quantity: '18.000000',
        effectiveStart: cycleStart,
      }),
      makeShare({
        allocationShareId: 's-static-b',
        allocationSubjectKey: 'user-b-1',
        allocationStatus: 'unique',
        clientId: 'client-b',
        quantity: '15.000000',
        effectiveStart: cycleStart,
      }),
      makeShare({
        allocationShareId: 's-transfer-before',
        allocationSubjectKey: 'user-transfer',
        allocationStatus: 'unique',
        clientId: 'client-a',
        quantity: '1.000000',
        effectiveStart: cycleStart,
        effectiveEnd: day12,
      }),
      makeShare({
        allocationShareId: 's-transfer-after',
        allocationSubjectKey: 'user-transfer',
        allocationStatus: 'unique',
        clientId: 'client-b',
        quantity: '1.000000',
        effectiveStart: day12,
        effectiveEnd: null,
      }),
      makeShare({
        allocationShareId: 's-conflict',
        allocationSubjectKey: 'user-ambig',
        allocationStatus: 'conflicting',
        candidateClientIds: ['client-a', 'client-b'],
        quantity: '1.000000',
        effectiveStart: cycleStart,
      }),
    ];

    const period = evaluatePoolAllocationForPeriodPure({
      pool: POOL_REF,
      periodStart: cycleStart,
      periodEnd: cycleEnd,
      fundingLinks: [link1],
      observationsBySubscriptionMappingId: new Map([['sub-1', [obs1]]]),
      shares,
    });

    expect(period.segments).toHaveLength(2);
    expect(period.segments[0].segmentStart).toBe(cycleStart);
    expect(period.segments[0].segmentEnd).toBe(day12);
    expect(period.segments[1].segmentStart).toBe(day12);
    expect(period.segments[1].segmentEnd).toBe(cycleEnd);

    expect(
      period.segments[0].snapshot.clientAllocations.map((c) => [c.clientId, c.allocatedQuantity])
    ).toEqual([
      ['client-a', '19.000000'],
      ['client-b', '15.000000'],
    ]);
    expect(
      period.segments[1].snapshot.clientAllocations.map((c) => [c.clientId, c.allocatedQuantity])
    ).toEqual([
      ['client-a', '18.000000'],
      ['client-b', '16.000000'],
    ]);

    const clientBPeriod = projectClientPoolAllocationForPeriodPure(period, 'client-b');
    expect(clientBPeriod.segments).toHaveLength(2);
    expect(clientBPeriod.segments[0].allocation.allocatedQuantity).toBe('15.000000');
    expect(clientBPeriod.segments[1].allocation.allocatedQuantity).toBe('16.000000');
  });

  it('rejects invalid intervals, negative quantities, unit mismatches, invalid confidence, and conflicting outcomes with < 2 clients', () => {
    expect(() => normalizeAllocationQuantity('-1.000000')).toThrowError(MarketplaceAllocationError);
    expect(() => assertCompatibleUnitOfMeasure('seat', 'gb_month')).toThrowError(
      MarketplaceAllocationError
    );
    expect(() => normalizeConfidenceScore('1.25')).toThrowError(MarketplaceAllocationError);
    expect(() => normalizeConfidenceScore('-0.1')).toThrowError(MarketplaceAllocationError);

    expect(() =>
      evaluatePoolAllocationForPeriodPure({
        pool: POOL_REF,
        periodStart: '2026-12-26T00:00:00.000Z',
        periodEnd: '2026-11-27T00:00:00.000Z',
        fundingLinks: [],
        observationsBySubscriptionMappingId: new Map(),
        shares: [],
      })
    ).toThrowError(MarketplaceAllocationError);

    expect(() =>
      normalizePartitionOutcome({
        allocationSubjectKey: 'user-bad',
        status: 'conflicting',
        clientId: null,
        candidateClientIds: ['client-a', 'client-a'],
        reasonCode: 'ambiguous',
      })
    ).toThrowError(MarketplaceAllocationError);

    try {
      normalizePartitionOutcome({
        allocationSubjectKey: 'user-bad',
        status: 'conflicting',
        clientId: null,
        candidateClientIds: ['client-a'],
        reasonCode: 'ambiguous',
      });
    } catch (error) {
      expect((error as MarketplaceAllocationError).code).toBe('invalid_allocation_state');
    }
  });

  it('keeps Community Edition stubs inert (writes fail with edition_unavailable, reads return empty, zero ee/ imports)', async () => {
    const dummyConn = {} as never;
    const tenant = '00000000-0000-4000-8000-000000000001';

    expect(() => ceStubMarketplace.marketplacePoolAllocationTables(dummyConn, tenant)).toThrowError(
      ceStubMarketplace.MarketplaceProviderRegistryError
    );

    const writeCalls: Array<() => Promise<unknown>> = [
      () =>
        ceStubMarketplace.linkSubscriptionToPool(dummyConn, tenant, {
          poolSubjectMappingId: 'pool-1',
          subscriptionSubjectMappingId: 'sub-1',
        }),
      () =>
        ceStubMarketplace.unlinkSubscriptionFromPool(dummyConn, tenant, {
          poolSubjectMappingId: 'pool-1',
          subscriptionSubjectMappingId: 'sub-1',
        }),
      () =>
        ceStubMarketplace.recordPoolAllocationOutcomes(dummyConn, tenant, {
          poolSubjectMappingId: 'pool-1',
          resolverKey: 'fixture',
          effectiveAt: '2026-12-01T00:00:00.000Z',
          effectiveDateBasis: 'source_effective',
          observedAt: '2026-12-01T00:00:00.000Z',
          subjects: [],
          outcomes: [],
        }),
      () =>
        ceStubMarketplace.applyIdentityPartitionResolver(dummyConn, tenant, {
          poolSubjectMappingId: 'pool-1',
          resolver: { resolverKey: 'fixture', resolvePartition: () => [] },
          effectiveAt: '2026-12-01T00:00:00.000Z',
          effectiveDateBasis: 'source_effective',
          observedAt: '2026-12-01T00:00:00.000Z',
          subjects: [],
        }),
      () =>
        ceStubMarketplace.resolvePoolAllocationConflict(dummyConn, tenant, {
          poolSubjectMappingId: 'pool-1',
          allocationSubjectKey: 'u1',
          clientId: 'c1',
          effectiveAt: '2026-12-01T00:00:00.000Z',
          resolvedBy: 'admin',
        }),
      () =>
        ceStubMarketplace.closePoolAllocationShare(dummyConn, tenant, {
          poolSubjectMappingId: 'pool-1',
          allocationSubjectKey: 'u1',
          effectiveEnd: '2026-12-01T00:00:00.000Z',
        }),
    ];

    for (const invoke of writeCalls) {
      await expect(invoke()).rejects.toThrowError(
        ceStubMarketplace.MarketplaceProviderRegistryError
      );
      try {
        await invoke();
      } catch (error) {
        expect((error as ceStubMarketplace.MarketplaceProviderRegistryError).code).toBe(
          'edition_unavailable'
        );
      }
    }

    expect(await ceStubMarketplace.listPoolFundingLinks(dummyConn, tenant, 'pool-1')).toEqual([]);
    expect(
      await ceStubMarketplace.listPoolsFundedBySubscription(dummyConn, tenant, 'sub-1')
    ).toEqual([]);
    expect(await ceStubMarketplace.listPoolAllocationShares(dummyConn, tenant, 'pool-1')).toEqual(
      []
    );
    expect(
      await ceStubMarketplace.readClientPoolAllocationsAsOf(dummyConn, tenant, {
        clientId: 'c1',
        asOf: '2026-12-01T00:00:00.000Z',
      })
    ).toEqual([]);
    expect(
      await ceStubMarketplace.readClientPoolAllocationsForPeriod(dummyConn, tenant, {
        clientId: 'c1',
        periodStart: '2026-11-27T00:00:00.000Z',
        periodEnd: '2026-12-26T00:00:00.000Z',
      })
    ).toEqual([]);
    const inertAsOf = await ceStubMarketplace.readPoolAllocationAsOf(dummyConn, tenant, {
      poolSubjectMappingId: 'pool-1',
      asOf: '2026-12-01T00:00:00.000Z',
    });
    expect(inertAsOf.totalAssignedQuantity).toBe('0.000000');
    expect(inertAsOf.totalFundedQuantity).toBeNull();
    const inertPeriod = await ceStubMarketplace.readPoolAllocationForPeriod(dummyConn, tenant, {
      poolSubjectMappingId: 'pool-1',
      periodStart: '2026-11-27T00:00:00.000Z',
      periodEnd: '2026-12-26T00:00:00.000Z',
    });
    expect(inertPeriod.segments).toEqual([]);

    // Confirm zero ee/ or @ee/ imports in packages/ee/src/lib/integrations/marketplace.
    const stubDir = path.resolve(
      __dirname,
      '../../../../../packages/ee/src/lib/integrations/marketplace'
    );
    for (const file of fs.readdirSync(stubDir).filter((f) => f.endsWith('.ts'))) {
      const content = fs.readFileSync(path.join(stubDir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"](?:\.\.\/)*ee\//);
      expect(content).not.toMatch(/from\s+['"]@ee\//);
    }
  });
});
