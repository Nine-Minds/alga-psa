import { describe, expect, it } from 'vitest';
import {
  MARKETPLACE_PROTECTED_PERIOD_ISSUE_CATEGORY,
  MarketplaceInvoiceProtectionError,
  buildProtectedPeriodCorrectionDetailsPure,
  classifyInvoiceProtectionPure,
  compareMarketplaceFinalizationVersionExpectationPure,
  computeMarketplaceBoundInvoiceVersionStampPure,
  computeProtectedPeriodCorrectionFingerprint,
  evaluateReconciliationIssueSyncPure,
  issueCodeForCorrectionKind,
  protectedPeriodCorrectionDimension,
  type ComputeBoundItemVersionInput,
  type MarketplaceContractItemReconciliationResult,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';

function makeBoundItemInput(
  overrides: Partial<ComputeBoundItemVersionInput> = {}
): ComputeBoundItemVersionInput {
  return {
    bindingId: 'binding-1',
    clientContractId: 'cc-1',
    contractLineId: 'line-1',
    serviceId: 'svc-1',
    configId: 'cfg-1',
    quantityAuthority: 'assigned',
    periodStart: '2026-01-01T00:00:00.000Z',
    periodEnd: '2026-02-01T00:00:00.000Z',
    sourceInputs: { observations: [{ id: 'obs-1', qty: '20.000000' }] },
    policyInputs: { policyVersionId: 'pv-1', versionNumber: 1 },
    draftStateInputs: { charges: [{ itemId: 'chg-1', netAmount: 200000 }] },
    contractRevisionInputs: { revisions: [{ revisionId: 'rev-1', version: 1 }] },
    ...overrides,
  };
}

describe('Marketplace invoice protection classification (S11 F025)', () => {
  it('classifies draft, issued, paid, exported, exporting, and cancelled invoices accurately', () => {
    expect(
      classifyInvoiceProtectionPure({
        status: 'draft',
        finalizedAt: null,
        hasAccountingMapping: false,
        hasExportInProgress: false,
      })
    ).toEqual({ isProtected: false, reason: null, isCancelled: false });

    expect(
      classifyInvoiceProtectionPure({
        status: 'sent',
        finalizedAt: '2026-02-01',
        hasAccountingMapping: false,
        hasExportInProgress: false,
      })
    ).toEqual({ isProtected: true, reason: 'issued', isCancelled: false });

    expect(
      classifyInvoiceProtectionPure({
        status: 'draft',
        finalizedAt: '2026-02-01T00:00:00.000Z',
        hasAccountingMapping: false,
        hasExportInProgress: false,
      })
    ).toEqual({ isProtected: true, reason: 'issued', isCancelled: false });

    expect(
      classifyInvoiceProtectionPure({
        status: 'paid',
        finalizedAt: '2026-02-01',
        hasAccountingMapping: false,
        hasExportInProgress: false,
      })
    ).toEqual({ isProtected: true, reason: 'paid', isCancelled: false });

    expect(
      classifyInvoiceProtectionPure({
        status: 'sent',
        finalizedAt: '2026-02-01',
        hasAccountingMapping: true,
        hasExportInProgress: false,
      })
    ).toEqual({ isProtected: true, reason: 'exported', isCancelled: false });

    expect(
      classifyInvoiceProtectionPure({
        status: 'draft',
        finalizedAt: null,
        hasAccountingMapping: false,
        hasExportInProgress: true,
      })
    ).toEqual({ isProtected: true, reason: 'exported', isCancelled: false });

    expect(
      classifyInvoiceProtectionPure({
        status: 'cancelled',
        finalizedAt: '2026-02-01',
        hasAccountingMapping: true,
        hasExportInProgress: false,
      })
    ).toEqual({ isProtected: false, reason: null, isCancelled: true });
  });
});

describe('4-component bound-invoice version stamp & drift comparison', () => {
  it('computes identical canonical tokens regardless of input key/item ordering', () => {
    const itemA = makeBoundItemInput({ bindingId: 'binding-a' });
    const itemB = makeBoundItemInput({ bindingId: 'binding-b' });

    const stamp1 = computeMarketplaceBoundInvoiceVersionStampPure({
      tenant: 'tenant-1',
      invoiceId: 'inv-1',
      invoiceDraftHeader: { subtotal: 10000, status: 'draft' },
      items: [itemB, itemA],
      computedAt: '2026-02-01T00:00:00.000Z',
    });
    const stamp2 = computeMarketplaceBoundInvoiceVersionStampPure({
      tenant: 'tenant-1',
      invoiceId: 'inv-1',
      invoiceDraftHeader: { status: 'draft', subtotal: 10000 },
      items: [itemA, itemB],
      computedAt: '2026-02-01T00:00:00.000Z',
    });

    expect(stamp1.versionToken).toBe(stamp2.versionToken);
    expect(stamp1.components).toEqual(stamp2.components);
    expect(stamp1.bindingIds).toEqual(['binding-a', 'binding-b']);
  });

  it('isolates drift cleanly per dimension (source, policy, draft_state, contract_revision)', () => {
    const baseHeader = { status: 'draft', total_amount: 200000 };
    const baseItem = makeBoundItemInput();
    const baseStamp = computeMarketplaceBoundInvoiceVersionStampPure({
      tenant: 'tenant-1',
      invoiceId: 'inv-1',
      invoiceDraftHeader: baseHeader,
      items: [baseItem],
    });

    // Exact match passes
    expect(
      compareMarketplaceFinalizationVersionExpectationPure(
        {
          versionToken: baseStamp.versionToken,
          ...baseStamp.components,
        },
        baseStamp
      )
    ).toEqual({ matches: true, driftedDimensions: [], drifts: [] });

    // Source drift
    const sourceChanged = computeMarketplaceBoundInvoiceVersionStampPure({
      tenant: 'tenant-1',
      invoiceId: 'inv-1',
      invoiceDraftHeader: baseHeader,
      items: [makeBoundItemInput({ sourceInputs: { observations: [{ id: 'obs-2', qty: '22.000000' }] } })],
    });
    const sourceCmp = compareMarketplaceFinalizationVersionExpectationPure(
      { versionToken: baseStamp.versionToken, ...baseStamp.components },
      sourceChanged
    );
    expect(sourceCmp.matches).toBe(false);
    expect(sourceCmp.driftedDimensions).toEqual(['source']);

    // Policy drift
    const policyChanged = computeMarketplaceBoundInvoiceVersionStampPure({
      tenant: 'tenant-1',
      invoiceId: 'inv-1',
      invoiceDraftHeader: baseHeader,
      items: [makeBoundItemInput({ policyInputs: { policyVersionId: 'pv-2', versionNumber: 2 } })],
    });
    const policyCmp = compareMarketplaceFinalizationVersionExpectationPure(
      { versionToken: baseStamp.versionToken, ...baseStamp.components },
      policyChanged
    );
    expect(policyCmp.matches).toBe(false);
    expect(policyCmp.driftedDimensions).toEqual(['policy']);

    // Draft state drift
    const draftChanged = computeMarketplaceBoundInvoiceVersionStampPure({
      tenant: 'tenant-1',
      invoiceId: 'inv-1',
      invoiceDraftHeader: { status: 'draft', total_amount: 210000 },
      items: [baseItem],
    });
    const draftCmp = compareMarketplaceFinalizationVersionExpectationPure(
      { versionToken: baseStamp.versionToken, ...baseStamp.components },
      draftChanged
    );
    expect(draftCmp.matches).toBe(false);
    expect(draftCmp.driftedDimensions).toEqual(['draft_state']);

    // Contract revision drift
    const revChanged = computeMarketplaceBoundInvoiceVersionStampPure({
      tenant: 'tenant-1',
      invoiceId: 'inv-1',
      invoiceDraftHeader: baseHeader,
      items: [makeBoundItemInput({ contractRevisionInputs: { revisions: [{ revisionId: 'rev-1', version: 2 }] } })],
    });
    const revCmp = compareMarketplaceFinalizationVersionExpectationPure(
      { versionToken: baseStamp.versionToken, ...baseStamp.components },
      revChanged
    );
    expect(revCmp.matches).toBe(false);
    expect(revCmp.driftedDimensions).toEqual(['contract_revision']);

    // Token-only mismatch
    const tokenOnlyCmp = compareMarketplaceFinalizationVersionExpectationPure(
      { versionToken: 'sha256:stale-token' },
      baseStamp
    );
    expect(tokenOnlyCmp.matches).toBe(false);
    expect(tokenOnlyCmp.driftedDimensions).toEqual(['draft_state']);
  });
});

describe('Protected-period correction issue fingerprinting, payload & S9 sync preservation', () => {
  it('builds deterministic fingerprints and structured original-charge correction payloads', () => {
    expect(issueCodeForCorrectionKind('late_quantity_change')).toBe('billed_quantity_variance');
    expect(issueCodeForCorrectionKind('stale_preview_apply')).toBe('billed_quantity_variance');
    expect(issueCodeForCorrectionKind('late_pricing_change')).toBe('stale_price_evidence');
    expect(protectedPeriodCorrectionDimension('late_quantity_change', 'inv-1')).toBe(
      `${MARKETPLACE_PROTECTED_PERIOD_ISSUE_CATEGORY}:late_quantity_change:inv-1`
    );

    const fp1 = computeProtectedPeriodCorrectionFingerprint({
      tenant: 'tenant-1',
      bindingId: 'binding-1',
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
      correctionKind: 'late_quantity_change',
      protectedInvoiceId: 'inv-1',
    });
    const fp2 = computeProtectedPeriodCorrectionFingerprint({
      tenant: 'tenant-1',
      bindingId: 'binding-1',
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
      correctionKind: 'late_quantity_change',
      protectedInvoiceId: 'inv-1',
    });
    const fpOtherInv = computeProtectedPeriodCorrectionFingerprint({
      tenant: 'tenant-1',
      bindingId: 'binding-1',
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
      correctionKind: 'late_quantity_change',
      protectedInvoiceId: 'inv-2',
    });
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fpOtherInv);

    const details = buildProtectedPeriodCorrectionDetailsPure({
      correctionKind: 'late_quantity_change',
      protectedInvoice: {
        invoiceId: 'inv-1',
        invoiceNumber: 'INV-1001',
        invoiceStatus: 'sent',
        finalizedAt: '2026-02-01T00:00:00.000Z',
        protectionReason: 'issued',
        currencyCode: 'USD',
        subtotalMinorUnits: 200000,
        taxMinorUnits: 0,
        totalAmountMinorUnits: 200000,
        billingPeriodStart: '2026-01-01',
        billingPeriodEnd: '2026-02-01',
      },
      originalCharges: [
        {
          itemId: 'item-2',
          serviceId: 'svc-1',
          clientContractId: 'cc-1',
          configId: 'cfg-1',
          chargeKind: 'contract_change',
          adjustmentSourceKind: 'contract_change',
          adjustmentSourceId: 'adj-1',
          adjustmentSourceRevision: 2,
          settledAdjustmentId: 'adj-1',
          revisionId: 'rev-1',
          revisionVersion: 2,
          segmentKey: '2026-01-12..2026-02-01',
          quantity: 1,
          unitPriceMinorUnits: 10000,
          netAmountMinorUnits: 6452,
          servicePeriodStart: '2026-01-01',
          servicePeriodEnd: '2026-02-01',
        },
        {
          itemId: 'item-1',
          serviceId: 'svc-1',
          clientContractId: 'cc-1',
          configId: 'cfg-1',
          chargeKind: 'recurring',
          adjustmentSourceKind: null,
          adjustmentSourceId: null,
          adjustmentSourceRevision: null,
          settledAdjustmentId: null,
          revisionId: null,
          revisionVersion: null,
          segmentKey: null,
          quantity: 20,
          unitPriceMinorUnits: 10000,
          netAmountMinorUnits: 200000,
          servicePeriodStart: '2026-01-01',
          servicePeriodEnd: '2026-01-31',
        },
      ],
      affectedScope: {
        bindingId: 'binding-1',
        clientId: 'client-1',
        clientContractId: 'cc-1',
        contractLineId: 'line-1',
        serviceId: 'svc-1',
        configId: 'cfg-1',
        periodStart: '2026-01-01T00:00:00.000Z',
        periodEnd: '2026-02-01T00:00:00.000Z',
        measure: 'assigned_seats',
        unitOfMeasure: 'seat',
      },
      delta: {
        originalBilledQuantity: 20,
        proposedQuantity: 22,
        quantityDelta: 2,
        originalUnitRateMinorUnits: 10000,
        proposedUnitRateMinorUnits: 10000,
        unitRateDeltaMinorUnits: 0,
        estimatedAmountDeltaMinorUnits: 20000,
        currencyCode: 'USD',
      },
      sourceEvidence: {
        observationIds: ['obs-2', 'obs-1'],
        shareIds: ['share-1'],
        costEntryId: null,
        supplierOfferId: 'offer-1',
        policyId: null,
        policyVersionId: null,
        decisionId: null,
        evidenceRefs: ['ev-late-1'],
      },
    });

    expect(details.issueCategory).toBe(MARKETPLACE_PROTECTED_PERIOD_ISSUE_CATEGORY);
    expect(details.originalCharges.map((c) => c.itemId)).toEqual(['item-1', 'item-2']);
    expect(details.settledAdjustmentIds).toEqual(['adj-1']);
    expect(details.revisionReferences).toHaveLength(1);
    expect(details.remediation.recommendedAction).toBe(
      'issue_credit_note_or_separate_adjustment'
    );
    expect(details.remediation.originalChargeItemIds).toEqual(['item-1', 'item-2']);
    expect(details.sourceEvidence.evidenceRefs).toEqual(
      expect.arrayContaining(['ev-late-1', 'invoice:inv-1', 'charge:item-1', 'charge:item-2', 'adjustment:adj-1'])
    );
  });

  it('prevents ordinary S9 reconciliation sync from auto-resolving protected-period correction issues', () => {
    const cleanReconciliation = {
      tenant: 'tenant-1',
      bindingId: 'binding-1',
      clientId: 'client-1',
      clientContractId: 'cc-1',
      contractLineId: 'line-1',
      serviceId: 'svc-1',
      configId: 'cfg-1',
      quantityAuthority: 'assigned',
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
      actionableVariances: [],
      expectedVariances: [],
      holdDecision: {
        isHeld: false,
        quantityMutationHeld: false,
        derivedChargeHeld: false,
        eligibleForBilling: true,
        holdReasons: [],
      },
      provenance: {
        subjectMappingId: null,
        supplierOfferId: null,
        observationIds: [],
        shareIds: [],
        invoiceIds: [],
        pricingAssignmentId: null,
        pricingPolicyId: null,
        pricingPolicyVersionId: null,
        pricingDecisionId: null,
        evidenceRefs: [],
      },
      lastGoodEvidence: { quantity: null, price: null },
    } as unknown as MarketplaceContractItemReconciliationResult;

    const plan = evaluateReconciliationIssueSyncPure({
      result: cleanReconciliation,
      existingIssues: [
        {
          issueId: 'issue-correction',
          issueFingerprint: 'sha256:correction-fp',
          issueCode: 'billed_quantity_variance',
          status: 'open',
          firstOccurredAt: '2026-02-01T00:00:00.000Z',
          openedAt: '2026-02-01T00:00:00.000Z',
          lastOccurredAt: '2026-02-01T00:00:00.000Z',
          occurrenceCount: 1,
          reopenCount: 0,
          isProtectedPeriodCorrection: true,
        },
        {
          issueId: 'issue-normal',
          issueFingerprint: 'sha256:normal-fp',
          issueCode: 'billed_quantity_variance',
          status: 'open',
          firstOccurredAt: '2026-01-15T00:00:00.000Z',
          openedAt: '2026-01-15T00:00:00.000Z',
          lastOccurredAt: '2026-01-15T00:00:00.000Z',
          occurrenceCount: 1,
          reopenCount: 0,
          isProtectedPeriodCorrection: false,
        },
      ],
      occurredAt: '2026-02-02T00:00:00.000Z',
    });

    // Normal variance auto-resolves; protected-period correction stays open!
    expect(plan.toResolve.map((r) => r.existingIssueId)).toEqual(['issue-normal']);
  });
});

describe('CE stubs for invoice protection (S11 F025)', () => {
  it('returns inert read/verify results and throws edition_unavailable on writes', async () => {
    expect(
      await ceStubMarketplace.findProtectedInvoicesForBindingPeriod({} as never, 't1', {
        clientId: 'c1',
        clientContractId: 'cc1',
        contractLineId: 'l1',
        serviceId: 's1',
        periodStartDate: '2026-01-01',
        periodEndDate: '2026-02-01',
      })
    ).toEqual([]);

    expect(
      await ceStubMarketplace.computeMarketplaceBoundInvoiceVersionStamp({} as never, 't1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ hasBoundItems: false, stamp: null });

    expect(
      await ceStubMarketplace.verifyInvoiceMarketplaceFinalization({} as never, 't1', {
        invoiceId: 'inv-1',
      })
    ).toMatchObject({ ok: true, blocked: false, hasBoundItems: false });

    expect(
      await ceStubMarketplace.listProtectedPeriodCorrectionIssues({} as never, 't1')
    ).toEqual([]);

    await expect(
      ceStubMarketplace.recordProtectedPeriodCorrectionIssue({} as never, 't1', {} as never)
    ).rejects.toThrow(ceStubMarketplace.MarketplaceInvoiceProtectionError);

    expect(() =>
      ceStubMarketplace.computeProtectedPeriodCorrectionFingerprint({
        tenant: 't1',
        bindingId: 'b1',
        periodStart: '2026-01-01T00:00:00.000Z',
        periodEnd: '2026-02-01T00:00:00.000Z',
        correctionKind: 'late_quantity_change',
        protectedInvoiceId: 'inv-1',
      })
    ).toThrow(ceStubMarketplace.MarketplaceInvoiceProtectionError);

    expect(MarketplaceInvoiceProtectionError).toBeDefined();
  });
});
