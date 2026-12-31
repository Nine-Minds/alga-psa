import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MarketplaceContractBindingError,
  aggregatePoolLastGoodQuantitiesPure,
  assertBindingAuthoritySubjectCompatibility,
  assertContractBindingInterval,
  assertContractBindingStatus,
  assertQuantityAuthority,
  assertStaleAfterMs,
  bindingConfigsConflict,
  bindingIntervalsOverlap,
  detectOverlappingActiveBindingsPure,
  evaluateContractItemBillingHoldPure,
  evaluateContractItemReconciliationPure,
  formatContractBindingItemScopeKey,
  pickPreferredLastGoodQuantityPure,
  resolveEffectiveContractItemBindingsPure,
  type AssignmentEvidenceInput,
  type ContractItemBindingCandidate,
  type MarketplaceContractItemReconciliationInput,
  type PricingEvidenceInput,
  type ProcurementEvidenceInput,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';

const TENANT = '00000000-0000-4000-8000-000000000010';
const CLIENT_A = '00000000-0000-4000-8000-000000000101';
const CLIENT_B = '00000000-0000-4000-8000-000000000102';
const CC_A = '00000000-0000-4000-8000-000000000201';
const LINE_1 = '00000000-0000-4000-8000-000000000301';
const SVC_1 = '00000000-0000-4000-8000-000000000401';
const CFG_1 = '00000000-0000-4000-8000-000000000501';
const POOL_1 = '00000000-0000-4000-8000-000000000601';
const OFFER_1 = '00000000-0000-4000-8000-000000000701';

const PERIOD_START = '2026-01-01T00:00:00.000Z';
const PERIOD_END = '2026-02-01T00:00:00.000Z';

function makeCandidate(
  overrides: Partial<ContractItemBindingCandidate> = {}
): ContractItemBindingCandidate {
  return {
    binding_id: 'binding-1',
    client_contract_id: CC_A,
    contract_line_id: LINE_1,
    service_id: SVC_1,
    config_id: CFG_1,
    subject_mapping_id: POOL_1,
    supplier_offer_id: OFFER_1,
    cost_authority_policy: 'provider_api',
    quantity_authority: 'assigned',
    measure: 'assigned_seats',
    unit_of_measure: 'seat',
    stale_after_ms: null,
    effective_start: '2026-01-01T00:00:00.000Z',
    effective_end: null,
    status: 'active',
    ...overrides,
  };
}

function makeProcurement(
  overrides: Partial<ProcurementEvidenceInput> = {}
): ProcurementEvidenceInput {
  return {
    status: 'available',
    quantity: '40.000000',
    unit: 'seat',
    knownPartialQuantity: '40.000000',
    observationIds: ['obs-proc-1'],
    evidenceRefs: ['proc-page-1:row-1'],
    stalenessReasons: [],
    incompleteCoverageReasons: [],
    lastGoodQuantity: {
      observationId: 'obs-proc-1',
      sourceEvidenceRef: 'proc-page-1:row-1',
      quantity: '40.000000',
      unit: 'seat',
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveStart: null,
      effectiveEnd: null,
      observedAt: '2026-01-01T01:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      valueStatus: 'present',
    },
    ...overrides,
  };
}

function makeAssignment(
  overrides: Partial<AssignmentEvidenceInput> = {}
): AssignmentEvidenceInput {
  return {
    status: 'available',
    clientAllocatedQuantity: '20.000000',
    poolTotalAssignedQuantity: '36.000000',
    poolResidualQuantity: '4.000000',
    poolOverAllocatedQuantity: '0.000000',
    poolUnallocatedQuantity: '0.000000',
    poolConflictingQuantity: '0.000000',
    clientHeldConflictQuantity: '0.000000',
    clientHeldConflictSubjectKeys: [],
    poolConflictingSubjectKeys: [],
    conflictingCandidateClientIds: [],
    isOverAllocated: false,
    hasClientHeldConflicts: false,
    hasPoolConflicts: false,
    hasPoolUnallocated: false,
    unit: 'seat',
    shareIds: ['share-1'],
    observationIds: ['obs-assign-1'],
    evidenceRefs: ['assign-page-1:row-1'],
    stalenessReasons: [],
    incompleteCoverageReasons: [],
    lastGoodQuantity: {
      observationId: 'obs-assign-1',
      sourceEvidenceRef: 'assign-page-1:row-1',
      quantity: '20.000000',
      unit: 'seat',
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveStart: null,
      effectiveEnd: null,
      observedAt: '2026-01-01T01:00:00.000Z',
      effectiveDateBasis: 'source_effective',
      valueStatus: 'present',
    },
    ...overrides,
  };
}

function makePricing(
  overrides: Partial<PricingEvidenceInput> = {}
): PricingEvidenceInput {
  return {
    isDerivedPricing: false,
    pricingMode: 'fixed_rate',
    precedenceSource: 'contract_item_fixed',
    assignmentId: null,
    policyId: null,
    policyVersionId: null,
    decisionId: null,
    supplierOfferId: OFFER_1,
    status: 'fixed_or_agreed',
    reasonDetail: null,
    unitCost: null,
    computedUnitPrice: null,
    sellUnitRateMinorUnits: null,
    currencyCode: 'USD',
    unit: 'seat',
    stalenessReasons: [],
    lastGoodPrice: null,
    ...overrides,
  };
}

function makeReconciliationInput(
  overrides: Partial<MarketplaceContractItemReconciliationInput> = {}
): MarketplaceContractItemReconciliationInput {
  return {
    tenant: TENANT,
    clientId: CLIENT_A,
    binding: {
      bindingId: 'binding-1',
      clientContractId: CC_A,
      contractLineId: LINE_1,
      serviceId: SVC_1,
      configId: CFG_1,
      subjectMappingId: POOL_1,
      supplierOfferId: OFFER_1,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
    },
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    overlappingBindingIds: [],
    procurement: makeProcurement(),
    assignment: makeAssignment(),
    contracted: {
      quantity: '20.000000',
      source: 'configuration',
      revisionId: null,
      configId: CFG_1,
      effectivePeriodStart: null,
    },
    billed: {
      quantity: '20.000000',
      hasBilledRecords: true,
      invoiceIds: ['inv-1'],
      invoiceItemDetailIds: ['det-1'],
    },
    pricing: makePricing(),
    ...overrides,
  };
}

describe('Marketplace contract-item binding validators & overlap detection (F020)', () => {
  it('validates all four quantity authorities, statuses, staleAfterMs, and half-open intervals', () => {
    expect(assertQuantityAuthority('cost_only')).toBe('cost_only');
    expect(assertQuantityAuthority('contracted')).toBe('contracted');
    expect(assertQuantityAuthority('procured')).toBe('procured');
    expect(assertQuantityAuthority('assigned')).toBe('assigned');
    expect(() => assertQuantityAuthority('manual')).toThrowError(
      MarketplaceContractBindingError
    );

    expect(assertContractBindingStatus('active')).toBe('active');
    expect(assertContractBindingStatus('inactive')).toBe('inactive');
    expect(assertContractBindingStatus('archived')).toBe('archived');
    expect(() => assertContractBindingStatus('deleted')).toThrowError(
      MarketplaceContractBindingError
    );

    expect(assertStaleAfterMs(null)).toBeNull();
    expect(assertStaleAfterMs(3_600_000)).toBe(3_600_000);
    expect(() => assertStaleAfterMs(0)).toThrowError(MarketplaceContractBindingError);
    expect(() => assertStaleAfterMs(-100)).toThrowError(MarketplaceContractBindingError);

    const interval = assertContractBindingInterval(PERIOD_START, PERIOD_END);
    expect(interval.startIso).toBe(PERIOD_START);
    expect(interval.endIso).toBe(PERIOD_END);
    expect(() => assertContractBindingInterval(PERIOD_START, PERIOD_START)).toThrowError(
      MarketplaceContractBindingError
    );
    expect(() => assertContractBindingInterval(PERIOD_END, PERIOD_START)).toThrowError(
      MarketplaceContractBindingError
    );
  });

  it('enforces subject-mapping family compatibility per quantity authority', () => {
    expect(() =>
      assertBindingAuthoritySubjectCompatibility('assigned', 'pool')
    ).not.toThrow();
    expect(() =>
      assertBindingAuthoritySubjectCompatibility('assigned', 'subscription_term')
    ).toThrowError(MarketplaceContractBindingError);
    expect(() =>
      assertBindingAuthoritySubjectCompatibility('assigned', null)
    ).toThrowError(MarketplaceContractBindingError);

    expect(() =>
      assertBindingAuthoritySubjectCompatibility('procured', 'pool')
    ).not.toThrow();
    expect(() =>
      assertBindingAuthoritySubjectCompatibility('procured', 'subscription_term')
    ).not.toThrow();
    expect(() =>
      assertBindingAuthoritySubjectCompatibility('procured', null)
    ).toThrowError(MarketplaceContractBindingError);

    expect(() =>
      assertBindingAuthoritySubjectCompatibility('cost_only', null)
    ).not.toThrow();
    expect(() =>
      assertBindingAuthoritySubjectCompatibility('contracted', null)
    ).not.toThrow();
  });

  it('allows contiguous half-open handoffs [t0, T) and [T, t2) while detecting overlaps', () => {
    const t0 = Date.parse('2026-01-01T00:00:00.000Z');
    const t1 = Date.parse('2026-01-15T00:00:00.000Z');
    const t2 = Date.parse('2026-02-01T00:00:00.000Z');

    expect(bindingIntervalsOverlap(t0, t1, t1, t2)).toBe(false);
    expect(bindingIntervalsOverlap(t0, t1 + 1, t1, t2)).toBe(true);
    expect(bindingIntervalsOverlap(t0, null, t1, t2)).toBe(true);

    const handoff = [
      makeCandidate({
        binding_id: 'b-early',
        effective_start: '2026-01-01T00:00:00.000Z',
        effective_end: '2026-01-15T00:00:00.000Z',
      }),
      makeCandidate({
        binding_id: 'b-late',
        effective_start: '2026-01-15T00:00:00.000Z',
        effective_end: null,
      }),
    ];
    const handoffResolved = resolveEffectiveContractItemBindingsPure(handoff, {
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    expect(handoffResolved.bindings.map((b) => b.binding_id)).toEqual([
      'b-early',
      'b-late',
    ]);
    expect(handoffResolved.hasOverlappingAuthority).toBe(false);
    expect(handoffResolved.overlappingPairs).toEqual([]);

    const overlapping = [
      makeCandidate({
        binding_id: 'b-1',
        effective_start: '2026-01-01T00:00:00.000Z',
        effective_end: '2026-01-20T00:00:00.000Z',
      }),
      makeCandidate({
        binding_id: 'b-2',
        effective_start: '2026-01-10T00:00:00.000Z',
        effective_end: null,
      }),
    ];
    const overlapCheck = detectOverlappingActiveBindingsPure(overlapping, {
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    expect(overlapCheck.overlappingPairs).toHaveLength(1);
    expect(overlapCheck.overlappingBindingIdsByBindingId.get('b-1')).toEqual(['b-2']);
    expect(overlapCheck.overlappingBindingIdsByBindingId.get('b-2')).toEqual(['b-1']);
  });

  it('flags config_id IS NULL overlapping with config_id = <uuid> while keeping distinct non-null config_ids independent', () => {
    const cfg2 = '00000000-0000-4000-8000-000000000502';
    expect(bindingConfigsConflict(null, CFG_1)).toBe(true);
    expect(bindingConfigsConflict(CFG_1, null)).toBe(true);
    expect(bindingConfigsConflict(null, null)).toBe(true);
    expect(bindingConfigsConflict(CFG_1, CFG_1)).toBe(true);
    expect(bindingConfigsConflict(CFG_1, cfg2)).toBe(false);
    expect(
      formatContractBindingItemScopeKey({
        clientContractId: CC_A,
        contractLineId: LINE_1,
        serviceId: SVC_1,
        measure: 'assigned_seats',
      })
    ).toBe(`${CC_A}::${LINE_1}::${SVC_1}::assigned_seats`);

    const mixedNullAndSpecific = [
      makeCandidate({
        binding_id: 'b-wide',
        config_id: null,
        effective_start: '2026-01-01T00:00:00.000Z',
        effective_end: null,
      }),
      makeCandidate({
        binding_id: 'b-cfg1',
        config_id: CFG_1,
        effective_start: '2026-01-10T00:00:00.000Z',
        effective_end: '2026-02-01T00:00:00.000Z',
      }),
    ];
    const mixedResolved = resolveEffectiveContractItemBindingsPure(
      mixedNullAndSpecific,
      { periodStart: PERIOD_START, periodEnd: PERIOD_END }
    );
    expect(mixedResolved.hasOverlappingAuthority).toBe(true);
    expect(mixedResolved.overlappingPairs).toHaveLength(1);
    expect(mixedResolved.overlappingBindingIdsByBindingId.get('b-wide')).toEqual([
      'b-cfg1',
    ]);
    expect(mixedResolved.overlappingBindingIdsByBindingId.get('b-cfg1')).toEqual([
      'b-wide',
    ]);

    const distinctConfigs = [
      makeCandidate({
        binding_id: 'b-cfg1',
        config_id: CFG_1,
        effective_start: '2026-01-01T00:00:00.000Z',
        effective_end: null,
      }),
      makeCandidate({
        binding_id: 'b-cfg2',
        config_id: cfg2,
        effective_start: '2026-01-01T00:00:00.000Z',
        effective_end: null,
      }),
    ];
    const distinctResolved = resolveEffectiveContractItemBindingsPure(distinctConfigs, {
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    expect(distinctResolved.hasOverlappingAuthority).toBe(false);
    expect(distinctResolved.overlappingPairs).toEqual([]);
  });
});

describe('Lossless BigInt period reconciliation & variance classification (F021)', () => {
  it('classifies pool residual (40 procured, 36 assigned -> 4 residual) as expected_unused_capacity without actionable variance', () => {
    const result = evaluateContractItemReconciliationPure(makeReconciliationInput());

    expect(result.authoritativeQuantity).toBe('20.000000');
    expect(result.procuredQuantity).toBe('40.000000');
    expect(result.assignedQuantity).toBe('20.000000');
    expect(result.poolTotalAssignedQuantity).toBe('36.000000');
    expect(result.poolResidualQuantity).toBe('4.000000');
    expect(result.quantityDeltaFromContracted).toBe('0.000000');
    expect(result.quantityDeltaFromBilled).toBe('0.000000');
    expect(result.outcomeCategory).toBe('expected_unused_capacity');
    expect(result.actionableVariances).toEqual([]);
    expect(result.expectedVariances.map((v) => v.code)).toEqual([
      'expected_pool_residual',
    ]);
    expect(result.holdDecision.isHeld).toBe(false);
    expect(result.holdDecision.eligibleForBilling).toBe(true);
  });

  it('classifies pool over-allocation and billed-vs-authoritative variance with exact signed BigInt deltas', () => {
    const result = evaluateContractItemReconciliationPure(
      makeReconciliationInput({
        procurement: makeProcurement({ quantity: '30.000000' }),
        assignment: makeAssignment({
          clientAllocatedQuantity: '22.500000',
          poolTotalAssignedQuantity: '34.500000',
          poolResidualQuantity: '0.000000',
          poolOverAllocatedQuantity: '4.500000',
          isOverAllocated: true,
        }),
        contracted: {
          quantity: '20.000000',
          source: 'revision',
          revisionId: 'rev-1',
          configId: CFG_1,
          effectivePeriodStart: '2026-01-01',
        },
        billed: {
          quantity: '26.000000',
          hasBilledRecords: true,
          invoiceIds: ['inv-1'],
          invoiceItemDetailIds: ['det-1'],
        },
      })
    );

    expect(result.outcomeCategory).toBe('actionable_variance');
    expect(result.proposedQuantity).toBe('22.500000');
    expect(result.quantityDeltaFromContracted).toBe('2.500000');
    expect(result.quantityDeltaFromBilled).toBe('-3.500000');
    expect(result.actionableVariances.map((v) => v.code)).toEqual(
      expect.arrayContaining(['over_allocated', 'billed_quantity_variance'])
    );
    expect(result.provenance.contractedRevisionId).toBe('rev-1');
  });

  it('keeps explicit_zero distinct from missing/stale/unsupported and never coerces missing to 0', () => {
    const explicitZero = evaluateContractItemReconciliationPure(
      makeReconciliationInput({
        binding: {
          bindingId: 'b-zero',
          clientContractId: CC_A,
          contractLineId: LINE_1,
          serviceId: SVC_1,
          configId: CFG_1,
          subjectMappingId: POOL_1,
          supplierOfferId: null,
          quantityAuthority: 'procured',
          measure: 'purchased_seats',
          unitOfMeasure: 'seat',
        },
        procurement: makeProcurement({
          status: 'explicit_zero',
          quantity: '0.000000',
        }),
        assignment: makeAssignment({
          status: 'not_applicable',
          clientAllocatedQuantity: null,
          poolTotalAssignedQuantity: null,
          poolResidualQuantity: null,
        }),
        contracted: {
          quantity: '0.000000',
          source: 'configuration',
          revisionId: null,
          configId: CFG_1,
          effectivePeriodStart: null,
        },
        billed: {
          quantity: '0.000000',
          hasBilledRecords: true,
          invoiceIds: ['inv-z'],
          invoiceItemDetailIds: ['det-z'],
        },
      })
    );
    expect(explicitZero.authoritativeQuantity).toBe('0.000000');
    expect(explicitZero.authoritativeQuantityStatus).toBe('explicit_zero');
    expect(explicitZero.holdDecision.isHeld).toBe(false);
    expect(explicitZero.outcomeCategory).toBe('in_sync');

    const missing = evaluateContractItemReconciliationPure(
      makeReconciliationInput({
        binding: {
          bindingId: 'b-miss',
          clientContractId: CC_A,
          contractLineId: LINE_1,
          serviceId: SVC_1,
          configId: CFG_1,
          subjectMappingId: POOL_1,
          supplierOfferId: null,
          quantityAuthority: 'procured',
          measure: 'purchased_seats',
          unitOfMeasure: 'seat',
        },
        procurement: makeProcurement({
          status: 'missing',
          quantity: null,
        }),
        assignment: makeAssignment({
          status: 'not_applicable',
          clientAllocatedQuantity: null,
          poolTotalAssignedQuantity: null,
          poolResidualQuantity: null,
        }),
      })
    );
    expect(missing.authoritativeQuantity).toBeNull();
    expect(missing.proposedQuantity).toBeNull();
    expect(missing.holdDecision.isHeld).toBe(true);
    expect(missing.holdDecision.quantityMutationHeld).toBe(true);
    expect(missing.holdDecision.derivedChargeHeld).toBe(true);
    expect(missing.holdDecision.holdReasons.map((r) => r.code)).toEqual([
      'missing_evidence',
    ]);
    expect(missing.lastGoodEvidence.quantity?.quantity).toBe('40.000000');
  });

  it('deterministically aggregates multi-subscription pool lastGoodQuantity with exact BigInt math independent of subscription order and never blends incompatible units', () => {
    const subA = {
      observationId: 'obs-sub-a',
      sourceEvidenceRef: 'dist-a:row-1',
      quantity: '25.000000',
      unit: 'seat',
      effectiveAt: '2026-01-01T00:00:00.000Z',
      effectiveStart: null,
      effectiveEnd: null,
      observedAt: '2026-01-01T01:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
      valueStatus: 'present' as const,
      sourceScope: 'acct-a',
    };
    const subB = {
      observationId: 'obs-sub-b',
      sourceEvidenceRef: 'dist-b:row-2',
      quantity: '15.000000',
      unit: 'seat',
      effectiveAt: '2026-01-02T00:00:00.000Z',
      effectiveStart: null,
      effectiveEnd: null,
      observedAt: '2026-01-02T03:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
      valueStatus: 'present' as const,
      sourceScope: 'acct-b',
    };
    const subC = {
      observationId: 'obs-sub-c',
      sourceEvidenceRef: 'dist-c:row-3',
      quantity: '0.250000',
      unit: 'seat',
      effectiveAt: '2026-01-01T12:00:00.000Z',
      effectiveStart: null,
      effectiveEnd: null,
      observedAt: '2026-01-01T12:00:00.000Z',
      effectiveDateBasis: 'source_effective' as const,
      valueStatus: 'present' as const,
      sourceScope: 'acct-a',
    };

    const forward = aggregatePoolLastGoodQuantitiesPure([subA, subB], 'seat');
    const reversed = aggregatePoolLastGoodQuantitiesPure([subB, subA], 'seat');
    expect(forward).toEqual(reversed);
    expect(forward?.quantity).toBe('40.000000');
    expect(forward?.observedAt).toBe('2026-01-02T03:00:00.000Z');
    expect(forward?.effectiveAt).toBe('2026-01-02T00:00:00.000Z');
    expect(forward?.observationId).toBe('obs-sub-b');
    expect(forward?.sourceEvidenceRef).toBe('dist-a:row-1, dist-b:row-2');
    expect(forward?.sourceScope).toBe('acct-a, acct-b');

    // Fractional BigInt addition and deduplication across permutations
    const perm1 = aggregatePoolLastGoodQuantitiesPure([subA, subB, subC, subA], 'seat');
    const perm2 = aggregatePoolLastGoodQuantitiesPure([subC, subA, subB], 'seat');
    expect(perm1).toEqual(perm2);
    expect(perm1?.quantity).toBe('40.250000');

    // Incompatible units are never mixed; preferredUnit selects deterministically regardless of order
    const subGb = {
      ...subB,
      observationId: 'obs-sub-gb',
      sourceEvidenceRef: 'dist-gb:row-9',
      quantity: '100.000000',
      unit: 'gb_month',
    };
    const mixed1 = aggregatePoolLastGoodQuantitiesPure([subA, subGb], 'seat');
    const mixed2 = aggregatePoolLastGoodQuantitiesPure([subGb, subA], 'seat');
    expect(mixed1).toEqual(mixed2);
    expect(mixed1?.unit).toBe('seat');
    expect(mixed1?.quantity).toBe('25.000000');

    // Per-subscription selector prefers exact matched observationId over newer unrelated measure
    expect(pickPreferredLastGoodQuantityPure(subB, subA, 'obs-sub-a')).toEqual(subA);
    expect(pickPreferredLastGoodQuantityPure(subA, subB, 'obs-sub-a')).toEqual(subA);
    expect(pickPreferredLastGoodQuantityPure(subA, subB, null)).toEqual(subB);
  });
});

describe('Dependent-only billing hold matrix across authorities & failure modes (F024)', () => {
  it('cost_only binding NEVER holds billing even when cost is missing and pool conflicts exist', () => {
    const result = evaluateContractItemReconciliationPure(
      makeReconciliationInput({
        binding: {
          bindingId: 'b-cost-only',
          clientContractId: CC_A,
          contractLineId: LINE_1,
          serviceId: SVC_1,
          configId: CFG_1,
          subjectMappingId: POOL_1,
          supplierOfferId: OFFER_1,
          quantityAuthority: 'cost_only',
          measure: 'assigned_seats',
          unitOfMeasure: 'seat',
        },
        assignment: makeAssignment({
          hasClientHeldConflicts: true,
          hasPoolConflicts: true,
          clientHeldConflictSubjectKeys: ['user-dup@example.com'],
          poolConflictingSubjectKeys: ['user-dup@example.com'],
          conflictingCandidateClientIds: [CLIENT_A, CLIENT_B],
        }),
        pricing: makePricing({
          isDerivedPricing: false,
          status: 'missing_price_evidence',
          reasonDetail: 'No wholesale unit cost recorded for offer.',
        }),
      })
    );

    expect(result.holdDecision.isHeld).toBe(false);
    expect(result.holdDecision.quantityMutationHeld).toBe(false);
    expect(result.holdDecision.derivedChargeHeld).toBe(false);
    expect(result.holdDecision.eligibleForBilling).toBe(true);
    expect(result.holdDecision.holdReasons).toEqual([]);
    // Reconciliation still surfaces actionable findings for operator review
    expect(result.actionableVariances.map((v) => v.code)).toEqual(
      expect.arrayContaining(['conflicting_identity_claim', 'missing_price_evidence'])
    );
  });

  it('contracted binding with fixed price does not hold on missing procurement/assignment evidence, but holds if derived pricing lacks cost', () => {
    const fixedContracted = evaluateContractItemBillingHoldPure(
      makeReconciliationInput({
        binding: {
          bindingId: 'b-contracted-fixed',
          clientContractId: CC_A,
          contractLineId: LINE_1,
          serviceId: SVC_1,
          configId: CFG_1,
          subjectMappingId: POOL_1,
          supplierOfferId: null,
          quantityAuthority: 'contracted',
          measure: 'assigned_seats',
          unitOfMeasure: 'seat',
        },
        procurement: makeProcurement({ status: 'missing', quantity: null }),
        assignment: makeAssignment({ status: 'stale', clientAllocatedQuantity: null }),
        pricing: makePricing({ isDerivedPricing: false, status: 'fixed_or_agreed' }),
      })
    );
    expect(fixedContracted.isHeld).toBe(false);
    expect(fixedContracted.eligibleForBilling).toBe(true);

    const derivedContracted = evaluateContractItemBillingHoldPure(
      makeReconciliationInput({
        binding: {
          bindingId: 'b-contracted-derived',
          clientContractId: CC_A,
          contractLineId: LINE_1,
          serviceId: SVC_1,
          configId: CFG_1,
          subjectMappingId: null,
          supplierOfferId: OFFER_1,
          quantityAuthority: 'contracted',
          measure: 'assigned_seats',
          unitOfMeasure: 'seat',
        },
        pricing: makePricing({
          isDerivedPricing: true,
          pricingMode: 'target_margin',
          status: 'missing_price_evidence',
          reasonDetail: 'No active unit cost covers period.',
          lastGoodPrice: {
            decisionId: 'dec-prev',
            costEntryId: 'cost-prev',
            supplierOfferId: OFFER_1,
            unitCost: '80.000000',
            computedUnitPrice: '100.000000',
            sellUnitRateMinorUnits: 10000,
            currencyCode: 'USD',
            unit: 'seat',
            effectiveStart: '2025-12-01T00:00:00.000Z',
            observedAt: '2025-12-01T00:00:00.000Z',
            evidenceRef: 'csv:row-1',
            sourceKind: 'csv_import',
            finality: 'final',
          },
        }),
      })
    );
    expect(derivedContracted.isHeld).toBe(true);
    expect(derivedContracted.quantityMutationHeld).toBe(false);
    expect(derivedContracted.derivedChargeHeld).toBe(true);
    expect(derivedContracted.eligibleForBilling).toBe(false);
    expect(derivedContracted.holdReasons.map((r) => r.code)).toEqual([
      'missing_price_evidence',
    ]);
    expect(derivedContracted.lastGoodEvidence.price?.unitCost).toBe('80.000000');
  });

  it('assigned binding holds on conflicting identity claims, stale evidence, incomplete coverage, overlapping authority, unit mismatch, and derived price failures while isolating unaffected clients', () => {
    const affectedClientHold = evaluateContractItemBillingHoldPure(
      makeReconciliationInput({
        overlappingBindingIds: ['binding-other'],
        assignment: makeAssignment({
          status: 'stale',
          stalenessReasons: ['stale_window_exceeded'],
          hasClientHeldConflicts: true,
          hasPoolConflicts: true,
          clientHeldConflictSubjectKeys: ['dup-user@tenant.test'],
          poolConflictingSubjectKeys: ['dup-user@tenant.test'],
          conflictingCandidateClientIds: [CLIENT_A, CLIENT_B],
        }),
        pricing: makePricing({
          isDerivedPricing: true,
          pricingMode: 'markup',
          status: 'currency_mismatch',
          reasonDetail: 'Offer cost in EUR cannot price USD contract.',
        }),
      })
    );

    expect(affectedClientHold.isHeld).toBe(true);
    expect(affectedClientHold.quantityMutationHeld).toBe(true);
    expect(affectedClientHold.derivedChargeHeld).toBe(true);
    expect(affectedClientHold.eligibleForBilling).toBe(false);
    expect(affectedClientHold.holdReasons.map((r) => r.code)).toEqual(
      expect.arrayContaining([
        'overlapping_authority',
        'conflicting_identity_claim',
        'stale_evidence',
        'currency_mismatch',
      ])
    );
    expect(affectedClientHold.lastGoodEvidence.quantity?.quantity).toBe('20.000000');

    // Unaffected client in the same pool (hasClientHeldConflicts = false, hasPoolConflicts = true)
    const unaffectedClientHold = evaluateContractItemBillingHoldPure(
      makeReconciliationInput({
        clientId: '00000000-0000-4000-8000-000000000199',
        assignment: makeAssignment({
          hasClientHeldConflicts: false,
          hasPoolConflicts: true,
          poolConflictingSubjectKeys: ['dup-user@tenant.test'],
          conflictingCandidateClientIds: [CLIENT_A, CLIENT_B],
        }),
      })
    );
    expect(unaffectedClientHold.isHeld).toBe(false);
    expect(unaffectedClientHold.eligibleForBilling).toBe(true);

    // Unit mismatch + incomplete coverage
    const unitMismatchHold = evaluateContractItemBillingHoldPure(
      makeReconciliationInput({
        assignment: makeAssignment({
          status: 'available',
          unit: 'gb_month',
        }),
      })
    );
    expect(unitMismatchHold.isHeld).toBe(true);
    expect(unitMismatchHold.holdReasons.map((r) => r.code)).toEqual(['unit_mismatch']);

    const incompleteHold = evaluateContractItemBillingHoldPure(
      makeReconciliationInput({
        assignment: makeAssignment({
          status: 'incomplete',
          incompleteCoverageReasons: ['latest_completeness:partial'],
        }),
      })
    );
    expect(incompleteHold.isHeld).toBe(true);
    expect(incompleteHold.holdReasons.map((r) => r.code)).toEqual([
      'incomplete_coverage',
    ]);
  });
});

describe('Community Edition contract-binding stubs', () => {
  it('refuses writes with edition_unavailable and returns inert empty/null reads', async () => {
    expect(() =>
      ceStubMarketplace.marketplaceContractBindingTables({} as never, TENANT)
    ).toThrowError(ceStubMarketplace.MarketplaceContractBindingError);

    await expect(
      ceStubMarketplace.createContractItemBinding({} as never, TENANT, {
        clientContractId: CC_A,
        contractLineId: LINE_1,
        serviceId: SVC_1,
        quantityAuthority: 'cost_only',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
        effectiveStart: PERIOD_START,
      })
    ).rejects.toMatchObject({ code: 'edition_unavailable' });

    await expect(
      ceStubMarketplace.reconcileContractItemBindingForPeriod({} as never, TENANT, {
        bindingId: 'b-1',
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      })
    ).rejects.toMatchObject({ code: 'edition_unavailable' });

    expect(
      ceStubMarketplace.bindingConfigsConflict(null, CFG_1)
    ).toBe(false);
    expect(
      ceStubMarketplace.formatContractBindingItemScopeKey({
        clientContractId: CC_A,
        contractLineId: LINE_1,
        serviceId: SVC_1,
        measure: 'assigned_seats',
      })
    ).toBe('');
    expect(
      ceStubMarketplace.aggregatePoolLastGoodQuantitiesPure([], 'seat')
    ).toBeNull();
    expect(
      ceStubMarketplace.pickPreferredLastGoodQuantityPure(null, null, null)
    ).toBeNull();
    expect(
      await ceStubMarketplace.getContractItemBinding({} as never, TENANT, 'b-1')
    ).toBeNull();
    expect(
      await ceStubMarketplace.listContractItemBindings({} as never, TENANT)
    ).toEqual([]);
    expect(
      await ceStubMarketplace.resolveEffectiveContractItemBindings({} as never, TENANT, {
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      })
    ).toMatchObject({
      bindings: [],
      overlappingPairs: [],
      hasOverlappingAuthority: false,
    });
    expect(
      await ceStubMarketplace.reconcileClientBindingsForPeriod({} as never, TENANT, {
        clientId: CLIENT_A,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      })
    ).toMatchObject({
      bindingCount: 0,
      heldCount: 0,
      results: [],
      holds: [],
    });
    expect(
      await ceStubMarketplace.evaluateClientBillingHoldsForPeriod({} as never, TENANT, {
        clientId: CLIENT_A,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      })
    ).toMatchObject({
      bindingCount: 0,
      heldCount: 0,
      holds: [],
      heldBindings: [],
    });
  });
});

describe('Contract binding repository lock-order invariant', () => {
  it('acquires the scope advisory lock before any FOR UPDATE in create, close, and status update', () => {
    const source = readFileSync(
      path.resolve(
        __dirname,
        '../../../../../ee/server/src/lib/integrations/marketplace/contractBindingRepository.ts'
      ),
      'utf8'
    );

    for (const fnName of [
      'createContractItemBinding',
      'closeContractItemBinding',
      'updateContractItemBindingStatus',
    ]) {
      const start = source.indexOf(`export async function ${fnName}(`);
      expect(start).toBeGreaterThan(-1);
      const nextExport = source.indexOf('\nexport ', start + 1);
      const body = source.slice(start, nextExport === -1 ? undefined : nextExport);
      const advisoryIndex = body.indexOf('acquireContractBindingScopeLock(trx');
      const directRowLockIndex = body.search(/\.forUpdate\(\)/);
      const helperRowLockIndex = body.indexOf('lockActiveBindingsInScope(trx');
      const rowLockIndexes = [directRowLockIndex, helperRowLockIndex].filter(
        (index) => index >= 0
      );
      expect(advisoryIndex).toBeGreaterThan(-1);
      expect(rowLockIndexes.length).toBeGreaterThan(0);
      expect(advisoryIndex).toBeLessThan(Math.min(...rowLockIndexes));
    }
  });
});
