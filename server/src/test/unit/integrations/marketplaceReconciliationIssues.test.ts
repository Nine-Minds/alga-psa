import { describe, expect, it } from 'vitest';
import {
  MARKETPLACE_RECONCILIATION_ISSUE_CODES,
  MarketplaceReconciliationIssueError,
  assertIssueActor,
  assertIssueReason,
  assertReconciliationIssueCode,
  computeReconciliationIssueFingerprint,
  deriveReconciliationIssueDimension,
  evaluateContractItemBillingHoldPure,
  evaluateContractItemReconciliationPure,
  evaluateReconciliationIssueSyncPure,
  extractActionableIssueDraftsPure,
  isActionableReconciliationIssueCode,
  validateIssueStatusTransitionPure,
  validateMappingRepairTarget,
  type ExistingReconciliationIssueSnapshot,
  type MarketplaceContractItemReconciliationInput,
  type MarketplaceContractItemReconciliationResult,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';

const TENANT_ID = '00000000-0000-4000-8000-000000000101';
const CLIENT_ID = '00000000-0000-4000-8000-000000000201';
const BINDING_ID = '00000000-0000-4000-8000-000000000301';
const CLIENT_CONTRACT_ID = '00000000-0000-4000-8000-000000000401';
const CONTRACT_LINE_ID = '00000000-0000-4000-8000-000000000501';
const SERVICE_ID = '00000000-0000-4000-8000-000000000601';
const CONFIG_ID = '00000000-0000-4000-8000-000000000701';
const POOL_MAPPING_ID = '00000000-0000-4000-8000-000000000801';
const OFFER_ID = '00000000-0000-4000-8000-000000000901';
const PERIOD_START = '2026-01-01T00:00:00.000Z';
const PERIOD_END = '2026-02-01T00:00:00.000Z';

function makeReconciliationInput(
  overrides: Partial<MarketplaceContractItemReconciliationInput> = {}
): MarketplaceContractItemReconciliationInput {
  return {
    tenant: TENANT_ID,
    clientId: CLIENT_ID,
    binding: {
      bindingId: BINDING_ID,
      clientContractId: CLIENT_CONTRACT_ID,
      contractLineId: CONTRACT_LINE_ID,
      serviceId: SERVICE_ID,
      configId: CONFIG_ID,
      subjectMappingId: POOL_MAPPING_ID,
      supplierOfferId: OFFER_ID,
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
    },
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    overlappingBindingIds: [],
    procurement: {
      status: 'available',
      quantity: '40.000000',
      unit: 'seat',
      observationIds: ['obs-proc-1'],
      evidenceRefs: ['dist:sub1:jan'],
      stalenessReasons: [],
      incompleteCoverageReasons: [],
      lastGoodQuantity: null,
    },
    assignment: {
      status: 'available',
      clientAllocatedQuantity: '20.000000',
      poolTotalAssignedQuantity: '36.000000',
      poolResidualQuantity: '4.000000',
      poolOverAllocatedQuantity: null,
      poolUnallocatedQuantity: null,
      poolConflictingQuantity: null,
      clientHeldConflictQuantity: null,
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
      evidenceRefs: ['entra:assign-1'],
      stalenessReasons: [],
      incompleteCoverageReasons: [],
      lastGoodQuantity: null,
    },
    contracted: {
      quantity: '20.000000',
      source: 'configuration',
      revisionId: null,
      configId: CONFIG_ID,
      effectivePeriodStart: null,
    },
    billed: {
      quantity: '20.000000',
      hasBilledRecords: true,
      invoiceIds: ['inv-1'],
      invoiceItemDetailIds: ['inv-det-1'],
    },
    pricing: {
      isDerivedPricing: true,
      pricingMode: 'markup',
      precedenceSource: 'contract_item_override',
      assignmentId: 'pa-1',
      policyId: 'pol-1',
      policyVersionId: 'pv-1',
      decisionId: 'dec-1',
      supplierOfferId: OFFER_ID,
      status: 'resolved_derived',
      reasonDetail: null,
      unitCost: '80.000000',
      computedUnitPrice: '96.000000',
      sellUnitRateMinorUnits: 9600,
      currencyCode: 'USD',
      unit: 'seat',
      stalenessReasons: [],
      lastGoodPrice: {
        decisionId: 'dec-prev',
        costEntryId: 'cost-prev',
        supplierOfferId: OFFER_ID,
        unitCost: '80.000000',
        computedUnitPrice: '96.000000',
        sellUnitRateMinorUnits: 9600,
        currencyCode: 'USD',
        unit: 'seat',
        effectiveStart: '2025-12-01T00:00:00.000Z',
        observedAt: '2025-12-01T01:00:00.000Z',
        evidenceRef: 'dist:cost:dec',
        sourceKind: 'provider_api',
        finality: 'final',
      },
    },
    ...overrides,
  };
}

function makeReconciliationResult(
  overrides: Partial<MarketplaceContractItemReconciliationInput> = {}
): MarketplaceContractItemReconciliationResult {
  return evaluateContractItemReconciliationPure(makeReconciliationInput(overrides));
}

describe('Marketplace reconciliation issues — pure state machine & fingerprinting (F022)', () => {
  it('enforces the exact allowed transition table and transitionedIntoOpen flags', () => {
    expect(validateIssueStatusTransitionPure(null, 'opened')).toEqual({
      fromStatus: null,
      toStatus: 'open',
      eventType: 'opened',
      transitionedIntoOpen: true,
    });
    expect(validateIssueStatusTransitionPure('open', 'acknowledged')).toEqual({
      fromStatus: 'open',
      toStatus: 'acknowledged',
      eventType: 'acknowledged',
      transitionedIntoOpen: false,
    });
    expect(validateIssueStatusTransitionPure('open', 'resolved')).toEqual({
      fromStatus: 'open',
      toStatus: 'resolved',
      eventType: 'resolved',
      transitionedIntoOpen: false,
    });
    expect(validateIssueStatusTransitionPure('acknowledged', 'resolved')).toEqual({
      fromStatus: 'acknowledged',
      toStatus: 'resolved',
      eventType: 'resolved',
      transitionedIntoOpen: false,
    });
    expect(validateIssueStatusTransitionPure('resolved', 'reopened')).toEqual({
      fromStatus: 'resolved',
      toStatus: 'open',
      eventType: 'reopened',
      transitionedIntoOpen: true,
    });

    // Disallowed transitions fail fast with `invalid_transition`
    const disallowed: Array<[Parameters<typeof validateIssueStatusTransitionPure>[0], Parameters<typeof validateIssueStatusTransitionPure>[1]]> = [
      ['open', 'opened'],
      ['acknowledged', 'opened'],
      ['resolved', 'opened'],
      [null, 'acknowledged'],
      ['acknowledged', 'acknowledged'],
      ['resolved', 'acknowledged'],
      [null, 'resolved'],
      ['resolved', 'resolved'],
      [null, 'reopened'],
      ['open', 'reopened'],
      ['acknowledged', 'reopened'],
    ];

    for (const [fromStatus, eventType] of disallowed) {
      expect(() => validateIssueStatusTransitionPure(fromStatus, eventType)).toThrowError(
        MarketplaceReconciliationIssueError
      );
      try {
        validateIssueStatusTransitionPure(fromStatus, eventType);
      } catch (err) {
        expect((err as MarketplaceReconciliationIssueError).code).toBe(
          'invalid_transition'
        );
      }
    }
  });

  it('rejects blank actors, blank reasons, and expected-variance codes', () => {
    expect(() => assertIssueActor('')).toThrowError(MarketplaceReconciliationIssueError);
    expect(() => assertIssueActor('   ')).toThrowError(
      expect.objectContaining({ code: 'invalid_actor' })
    );
    expect(assertIssueActor('  ops-user  ')).toBe('ops-user');

    expect(() => assertIssueReason('')).toThrowError(MarketplaceReconciliationIssueError);
    expect(() => assertIssueReason('\t\n')).toThrowError(
      expect.objectContaining({ code: 'invalid_reason' })
    );
    expect(assertIssueReason('  Waiting on distributor feed  ')).toBe(
      'Waiting on distributor feed'
    );

    // Expected variances must NEVER pass issueCode validation
    for (const expectedCode of [
      'expected_pool_residual',
      'expected_contracted_commitment',
      'expected_cost_only_attribution',
    ]) {
      expect(isActionableReconciliationIssueCode(expectedCode)).toBe(false);
      expect(() => assertReconciliationIssueCode(expectedCode)).toThrowError(
        expect.objectContaining({ code: 'invalid_input' })
      );
    }

    // All 13 actionable codes pass
    expect(MARKETPLACE_RECONCILIATION_ISSUE_CODES).toHaveLength(13);
    for (const code of MARKETPLACE_RECONCILIATION_ISSUE_CODES) {
      expect(isActionableReconciliationIssueCode(code)).toBe(true);
      expect(assertReconciliationIssueCode(code)).toBe(code);
    }
  });

  it('computes deterministic fingerprints and excludes expected variances such as expected_pool_residual', () => {
    const healthyWithResidual = makeReconciliationResult();
    expect(healthyWithResidual.expectedVariances.map((v) => v.code)).toContain(
      'expected_pool_residual'
    );
    expect(healthyWithResidual.actionableVariances).toHaveLength(0);
    expect(extractActionableIssueDraftsPure(healthyWithResidual)).toEqual([]);

    // Same logical variance produces identical sha256 fingerprint across equivalent date forms
    const fp1 = computeReconciliationIssueFingerprint({
      tenant: TENANT_ID,
      bindingId: BINDING_ID,
      periodStart: '2026-01-01T00:00:00Z',
      periodEnd: '2026-02-01T00:00:00Z',
      issueCode: 'missing_price_evidence',
      dimension: 'pricing',
    });
    const fp2 = computeReconciliationIssueFingerprint({
      tenant: TENANT_ID,
      bindingId: BINDING_ID,
      periodStart: new Date('2026-01-01T00:00:00.000Z'),
      periodEnd: new Date('2026-02-01T00:00:00.000Z'),
      issueCode: 'missing_price_evidence',
      dimension: 'pricing',
    });
    expect(fp1).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);

    // Distinct evidence channels (procurement vs assignment missing_evidence) produce distinct dimensions/fingerprints
    const procDim = deriveReconciliationIssueDimension({
      code: 'missing_evidence',
      scope: 'contract_item',
      details: { evidenceKind: 'procurement' },
    });
    const assignDim = deriveReconciliationIssueDimension({
      code: 'missing_evidence',
      scope: 'contract_item',
      details: { evidenceKind: 'assignment' },
    });
    expect(procDim).toBe('procurement');
    expect(assignDim).toBe('assignment');
    expect(
      computeReconciliationIssueFingerprint({
        tenant: TENANT_ID,
        bindingId: BINDING_ID,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        issueCode: 'missing_evidence',
        dimension: procDim,
      })
    ).not.toBe(
      computeReconciliationIssueFingerprint({
        tenant: TENANT_ID,
        bindingId: BINDING_ID,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        issueCode: 'missing_evidence',
        dimension: assignDim,
      })
    );

    // conflicting_identity_claim keeps stable dimension even if scope shifts pool <-> contract_item
    expect(
      deriveReconciliationIssueDimension({
        code: 'conflicting_identity_claim',
        scope: 'pool',
        details: { affectsClient: false },
      })
    ).toBe('default');
    expect(
      deriveReconciliationIssueDimension({
        code: 'conflicting_identity_claim',
        scope: 'contract_item',
        details: { affectsClient: true },
      })
    ).toBe('default');
  });

  it('plans open, persistent refresh (open & acknowledged), auto-resolve, and reopen while preserving firstOccurredAt and billing holds', () => {
    const missingPriceInput = makeReconciliationInput({
      pricing: {
        ...makeReconciliationInput().pricing,
        status: 'missing_price_evidence',
        reasonDetail: 'No wholesale cost covering January 2026.',
        unitCost: null,
        computedUnitPrice: null,
        sellUnitRateMinorUnits: null,
      },
    });
    const missingPriceResult = evaluateContractItemReconciliationPure(missingPriceInput);

    // 1. Initial sync opens missing_price_evidence (and ignores expected_pool_residual)
    const openPlan = evaluateReconciliationIssueSyncPure({
      result: missingPriceResult,
      existingIssues: [],
      occurredAt: '2026-01-10T10:00:00.000Z',
    });
    expect(openPlan.toOpen).toHaveLength(1);
    expect(openPlan.toReopen).toHaveLength(0);
    expect(openPlan.toRefresh).toHaveLength(0);
    expect(openPlan.toResolve).toHaveLength(0);
    expect(openPlan.toOpen[0].draft.issueCode).toBe('missing_price_evidence');
    expect(openPlan.toOpen[0].draft.blocksBilling).toBe(true);
    expect(openPlan.toOpen[0].draft.affectsDerivedCharge).toBe(true);
    expect(openPlan.toOpen[0].draft.affectsQuantityMutation).toBe(false);
    expect(openPlan.toOpen[0].transition.transitionedIntoOpen).toBe(true);

    const fingerprint = openPlan.toOpen[0].draft.issueFingerprint;

    // 2. Replay while `open`: refreshes occurrenceCount without emitting opened/reopened
    const openSnapshot: ExistingReconciliationIssueSnapshot = {
      issueId: 'issue-1',
      issueFingerprint: fingerprint,
      issueCode: 'missing_price_evidence',
      status: 'open',
      firstOccurredAt: '2026-01-10T10:00:00.000Z',
      openedAt: '2026-01-10T10:00:00.000Z',
      lastOccurredAt: '2026-01-10T10:00:00.000Z',
      occurrenceCount: 1,
      reopenCount: 0,
    };
    const refreshOpenPlan = evaluateReconciliationIssueSyncPure({
      result: missingPriceResult,
      existingIssues: [openSnapshot],
      occurredAt: '2026-01-11T10:00:00.000Z',
    });
    expect(refreshOpenPlan.toOpen).toHaveLength(0);
    expect(refreshOpenPlan.toReopen).toHaveLength(0);
    expect(refreshOpenPlan.toRefresh).toHaveLength(1);
    expect(refreshOpenPlan.toRefresh[0].preservedStatus).toBe('open');
    expect(refreshOpenPlan.toRefresh[0].nextOccurrenceCount).toBe(2);

    // 3. Replay while `acknowledged`: stays `acknowledged`, does not reopen, and hold remains active
    const ackSnapshot: ExistingReconciliationIssueSnapshot = {
      ...openSnapshot,
      status: 'acknowledged',
      occurrenceCount: 2,
    };
    const refreshAckPlan = evaluateReconciliationIssueSyncPure({
      result: missingPriceResult,
      existingIssues: [ackSnapshot],
      occurredAt: '2026-01-12T10:00:00.000Z',
    });
    expect(refreshAckPlan.toOpen).toHaveLength(0);
    expect(refreshAckPlan.toReopen).toHaveLength(0);
    expect(refreshAckPlan.toRefresh).toHaveLength(1);
    expect(refreshAckPlan.toRefresh[0].preservedStatus).toBe('acknowledged');
    expect(refreshAckPlan.toRefresh[0].nextOccurrenceCount).toBe(3);
    expect(refreshAckPlan.toRefresh[0].draft.blocksBilling).toBe(true);
    // Live hold evaluator is completely independent of acknowledgement status
    const liveHold = evaluateContractItemBillingHoldPure(missingPriceInput);
    expect(liveHold.isHeld).toBe(true);
    expect(liveHold.derivedChargeHeld).toBe(true);
    expect(liveHold.eligibleForBilling).toBe(false);

    // 4. Variance clears: auto-resolves with mapping_repaired
    const clearedResult = makeReconciliationResult();
    const resolvePlan = evaluateReconciliationIssueSyncPure({
      result: clearedResult,
      existingIssues: [{ ...ackSnapshot, occurrenceCount: 3 }],
      occurredAt: '2026-01-13T10:00:00.000Z',
      resolutionKind: 'mapping_repaired',
      resolutionReason: 'Added January wholesale cost entry.',
      actor: 'billing-admin',
    });
    expect(resolvePlan.toResolve).toHaveLength(1);
    expect(resolvePlan.toResolve[0].transition).toEqual({
      fromStatus: 'acknowledged',
      toStatus: 'resolved',
      eventType: 'resolved',
      transitionedIntoOpen: false,
    });
    expect(resolvePlan.toResolve[0].resolutionKind).toBe('mapping_repaired');

    // 5. Variance recurs after resolution: reopens preserving original firstOccurredAt
    const resolvedSnapshot: ExistingReconciliationIssueSnapshot = {
      ...openSnapshot,
      status: 'resolved',
      occurrenceCount: 3,
      reopenCount: 0,
    };
    const reopenPlan = evaluateReconciliationIssueSyncPure({
      result: missingPriceResult,
      existingIssues: [resolvedSnapshot],
      occurredAt: '2026-01-14T10:00:00.000Z',
    });
    expect(reopenPlan.toOpen).toHaveLength(0);
    expect(reopenPlan.toReopen).toHaveLength(1);
    expect(reopenPlan.toReopen[0].firstOccurredAt).toBe('2026-01-10T10:00:00.000Z');
    expect(reopenPlan.toReopen[0].nextOccurrenceCount).toBe(4);
    expect(reopenPlan.toReopen[0].nextReopenCount).toBe(1);
    expect(reopenPlan.toReopen[0].transition).toEqual({
      fromStatus: 'resolved',
      toStatus: 'open',
      eventType: 'reopened',
      transitionedIntoOpen: true,
    });
  });

  it('validates all MappingRepairTarget variants and fails fast on invalid targets', () => {
    expect(
      validateMappingRepairTarget({
        kind: 'subject_mapping',
        subjectMappingId: '  sm-1  ',
      })
    ).toEqual({ kind: 'subject_mapping', subjectMappingId: 'sm-1' });

    expect(
      validateMappingRepairTarget({
        kind: 'pool_allocation',
        poolSubjectMappingId: 'pool-1',
        affectedClientIds: ['c-2', 'c-1', 'c-2'],
      })
    ).toEqual({
      kind: 'pool_allocation',
      poolSubjectMappingId: 'pool-1',
      affectedClientIds: ['c-1', 'c-2'],
    });

    expect(
      validateMappingRepairTarget({
        kind: 'supplier_offer',
        supplierOfferId: 'offer-1',
      })
    ).toEqual({ kind: 'supplier_offer', supplierOfferId: 'offer-1' });

    expect(
      validateMappingRepairTarget({
        kind: 'mapping_review',
        reviewId: 'rev-1',
      })
    ).toEqual({ kind: 'mapping_review', reviewId: 'rev-1' });

    expect(
      validateMappingRepairTarget({
        kind: 'bindings',
        bindingIds: ['b-2', 'b-1'],
      })
    ).toEqual({ kind: 'bindings', bindingIds: ['b-1', 'b-2'] });

    expect(() =>
      validateMappingRepairTarget({ kind: 'bindings', bindingIds: [] })
    ).toThrowError(expect.objectContaining({ code: 'invalid_repair_target' }));
    expect(() =>
      validateMappingRepairTarget({ kind: 'subject_mapping', subjectMappingId: '  ' })
    ).toThrowError(expect.objectContaining({ code: 'invalid_repair_target' }));
    expect(() =>
      validateMappingRepairTarget({ kind: 'unknown' } as never)
    ).toThrowError(expect.objectContaining({ code: 'invalid_repair_target' }));
  });

  it('does not attach blocking hold flags to a non-authoritative warning channel when both channels emit missing_evidence on an assigned binding', () => {
    const dualMissingResult = makeReconciliationResult({
      procurement: {
        ...makeReconciliationInput().procurement,
        status: 'missing',
        quantity: null,
        evidenceRefs: ['dist:sub1:missing'],
      },
      assignment: {
        ...makeReconciliationInput().assignment,
        status: 'missing',
        clientAllocatedQuantity: null,
        poolResidualQuantity: null,
        evidenceRefs: ['entra:assign:missing'],
      },
    });

    const drafts = extractActionableIssueDraftsPure(dualMissingResult);
    expect(drafts).toHaveLength(2);

    const assignmentDraft = drafts.find(
      (d) => d.issueCode === 'missing_evidence' && d.dimension === 'assignment'
    );
    const procurementDraft = drafts.find(
      (d) => d.issueCode === 'missing_evidence' && d.dimension === 'procurement'
    );

    expect(assignmentDraft).toBeDefined();
    expect(assignmentDraft!.severity).toBe('blocking');
    expect(assignmentDraft!.blocksBilling).toBe(true);
    expect(assignmentDraft!.affectsDerivedCharge).toBe(true);
    expect(assignmentDraft!.affectsQuantityMutation).toBe(true);

    expect(procurementDraft).toBeDefined();
    expect(procurementDraft!.severity).toBe('warning');
    expect(procurementDraft!.blocksBilling).toBe(false);
    expect(procurementDraft!.affectsDerivedCharge).toBe(false);
    expect(procurementDraft!.affectsQuantityMutation).toBe(false);
  });
});

describe('Community Edition reconciliation issues stub counterpart', () => {
  it('throws edition_unavailable on writes and returns inert empty/null values on reads', async () => {
    const fakeConn = {} as never;

    expect(ceStubMarketplace.isActionableReconciliationIssueCode('missing_price_evidence')).toBe(
      false
    );
    expect(
      ceStubMarketplace.extractActionableIssueDraftsPure(makeReconciliationResult())
    ).toEqual([]);

    expect(() =>
      ceStubMarketplace.marketplaceReconciliationIssueTables(fakeConn, TENANT_ID)
    ).toThrowError(
      expect.objectContaining({
        name: 'MarketplaceReconciliationIssueError',
        code: 'edition_unavailable',
      })
    );

    await expect(
      ceStubMarketplace.syncReconciliationIssuesForBinding(fakeConn, TENANT_ID, {
        bindingId: BINDING_ID,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      })
    ).rejects.toMatchObject({ code: 'edition_unavailable' });

    await expect(
      ceStubMarketplace.acknowledgeReconciliationIssue(fakeConn, TENANT_ID, {
        issueId: 'issue-1',
        actor: 'ops',
        reason: 'acknowledged',
      })
    ).rejects.toMatchObject({ code: 'edition_unavailable' });

    await expect(
      ceStubMarketplace.resolveReconciliationIssue(fakeConn, TENANT_ID, {
        issueId: 'issue-1',
        actor: 'ops',
        reason: 'resolved',
      })
    ).rejects.toMatchObject({ code: 'edition_unavailable' });

    await expect(
      ceStubMarketplace.reopenReconciliationIssue(fakeConn, TENANT_ID, {
        issueId: 'issue-1',
        reason: 'reopened',
      })
    ).rejects.toMatchObject({ code: 'edition_unavailable' });

    await expect(
      ceStubMarketplace.reEvaluateAffectedBindingsAfterMappingRepair(fakeConn, TENANT_ID, {
        target: { kind: 'supplier_offer', supplierOfferId: OFFER_ID },
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      })
    ).rejects.toMatchObject({ code: 'edition_unavailable' });

    // Reads return inert null/empty values
    expect(
      await ceStubMarketplace.getReconciliationIssue(fakeConn, TENANT_ID, 'issue-1')
    ).toBeNull();
    expect(
      await ceStubMarketplace.getReconciliationIssueWithHistory(
        fakeConn,
        TENANT_ID,
        'issue-1'
      )
    ).toBeNull();
    expect(
      await ceStubMarketplace.listReconciliationIssues(fakeConn, TENANT_ID, {})
    ).toEqual([]);
    expect(
      await ceStubMarketplace.listReconciliationIssueHistory(
        fakeConn,
        TENANT_ID,
        'issue-1'
      )
    ).toEqual([]);
    expect(
      await ceStubMarketplace.findAffectedBindingsForMappingRepair(fakeConn, TENANT_ID, {
        target: { kind: 'supplier_offer', supplierOfferId: OFFER_ID },
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      })
    ).toEqual([]);
  });
});
