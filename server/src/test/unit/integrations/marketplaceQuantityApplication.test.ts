import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildDatedQuantitySegments,
  computeRecurringUnitMidPeriodAdjustment,
  computeRecurringUnitMultiSegmentAdjustments,
} from '@alga-psa/shared/billingClients/recurringUnitMidPeriodAdjustment';
import { prorateRecurringCoverageByDays } from '@alga-psa/shared/billingClients/coverageProration';
import {
  selectEffectiveRecurringUnitPricing,
  toRecurringUnitRevisionCandidate,
} from '@alga-psa/shared/billingClients/recurringUnitPricing';
import { resolveMemberRate } from '@alga-psa/shared/billingClients/resolveFixedLineRate';
import { describeContractChange } from '@alga-psa/billing/lib/billing/contractChangeDescription';
import { adjustmentSourceIdForLedgerRow } from '@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments';
import {
  MarketplaceQuantityApplicationError,
  computeQuantityApplicationFingerprint,
  normalizeQuantityPeriodBounds,
  parseWholeSeatQuantity,
  planMarketplaceQuantityApplicationPure,
  projectTimestampSegmentsToCalendarDates,
  type MarketplaceContractItemBillingHold,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';
import * as ceStubQuantityApplicationService from '@alga-psa/ee-stubs/lib/integrations/marketplace/quantityApplicationService';

function makeClearHold(
  overrides: Partial<MarketplaceContractItemBillingHold> = {},
): MarketplaceContractItemBillingHold {
  return {
    bindingId: 'binding-1',
    clientId: 'client-a',
    clientContractId: 'cc-a',
    contractLineId: 'line-1',
    serviceId: 'svc-1',
    configId: 'cfg-1',
    quantityAuthority: 'assigned',
    measure: 'assigned_seats',
    unitOfMeasure: 'seat',
    periodStart: '2026-01-01T00:00:00.000Z',
    periodEnd: '2026-02-01T00:00:00.000Z',
    isHeld: false,
    quantityMutationHeld: false,
    derivedChargeHeld: false,
    eligibleForBilling: true,
    holdReasons: [],
    lastGoodEvidence: { quantity: null, price: null },
    ...overrides,
  };
}

describe('Multi-segment mid-period recurring-unit math (CE billing primitive)', () => {
  it('computes exact covered days and amounts for two distinct mid-period increase dates without collapsing', () => {
    const calc = computeRecurringUnitMultiSegmentAdjustments({
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      baselineQuantity: 10,
      unitRateCents: 10000,
      changes: [
        { effectiveDate: '2026-01-10', quantity: 12 },
        { effectiveDate: '2026-01-20', quantity: 15 },
      ],
    });

    expect(calc.fullPeriodDays).toBe(31);
    expect(calc.standingQuantity).toBe(15);
    expect(calc.segments).toHaveLength(3);
    expect(calc.segments.reduce((sum, s) => sum + s.coveredDays, 0)).toBe(31);

    // Segment 1 [Jan 1, Jan 10): 9 days at baseline 10 -> delta 0
    expect(calc.segments[0]).toMatchObject({
      segmentStart: '2026-01-01',
      segmentEnd: '2026-01-10',
      coveredDays: 9,
      quantity: 10,
      quantityDelta: 0,
      amountCents: 0,
    });

    // Segment 2 [Jan 10, Jan 20): 10 days at 12 (+2 vs baseline 10)
    const expectedSeg2 = prorateRecurringCoverageByDays(2 * 10000, 10, 31);
    // Segment 3 [Jan 20, Feb 1): 12 days at 15 (+5 vs baseline 10)
    const expectedSeg3 = prorateRecurringCoverageByDays(5 * 10000, 12, 31);

    expect(calc.nonZeroAdjustments).toHaveLength(2);
    expect(calc.nonZeroAdjustments[0]).toMatchObject({
      segmentKey: '2026-01-10..2026-01-20',
      segmentStart: '2026-01-10',
      segmentEnd: '2026-01-20',
      coveredDays: 10,
      fullPeriodDays: 31,
      quantity: 12,
      quantityDelta: 2,
      amountCents: expectedSeg2,
    });
    expect(calc.nonZeroAdjustments[1]).toMatchObject({
      segmentKey: '2026-01-20..2026-02-01',
      segmentStart: '2026-01-20',
      segmentEnd: '2026-02-01',
      coveredDays: 12,
      fullPeriodDays: 31,
      quantity: 15,
      quantityDelta: 5,
      amountCents: expectedSeg3,
    });
    expect(calc.totalAdjustmentCents).toBe(expectedSeg2 + expectedSeg3);
  });

  it('handles two mid-period decreases as negative credits conserving exact daily coverage', () => {
    const calc = computeRecurringUnitMultiSegmentAdjustments({
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      baselineQuantity: 20,
      unitRateCents: 10000,
      changes: [
        { effectiveDate: '2026-01-10', quantity: 18 },
        { effectiveDate: '2026-01-20', quantity: 15 },
      ],
    });

    expect(calc.standingQuantity).toBe(15);
    expect(calc.nonZeroAdjustments).toHaveLength(2);
    expect(calc.nonZeroAdjustments[0].quantityDelta).toBe(-2);
    expect(calc.nonZeroAdjustments[0].amountCents).toBe(
      prorateRecurringCoverageByDays(-2 * 10000, 10, 31),
    );
    expect(calc.nonZeroAdjustments[1].quantityDelta).toBe(-5);
    expect(calc.nonZeroAdjustments[1].amountCents).toBe(
      prorateRecurringCoverageByDays(-5 * 10000, 12, 31),
    );
    expect(calc.totalAdjustmentCents).toBeLessThan(0);
  });

  it('handles increase-then-decrease net-zero return to baseline at period end', () => {
    const calc = computeRecurringUnitMultiSegmentAdjustments({
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      baselineQuantity: 10,
      unitRateCents: 10000,
      changes: [
        { effectiveDate: '2026-01-10', quantity: 15 },
        { effectiveDate: '2026-01-20', quantity: 10 },
      ],
    });

    expect(calc.standingQuantity).toBe(10);
    expect(calc.segments).toHaveLength(3);
    expect(calc.segments.reduce((s, seg) => s + seg.coveredDays, 0)).toBe(31);
    expect(calc.nonZeroAdjustments).toHaveLength(1);
    expect(calc.nonZeroAdjustments[0]).toMatchObject({
      segmentKey: '2026-01-10..2026-01-20',
      coveredDays: 10,
      quantityDelta: 5,
      amountCents: prorateRecurringCoverageByDays(5 * 10000, 10, 31),
    });
  });

  it('coalesces same-day changes (last change wins) and matches single-change math identically', () => {
    const segs = buildDatedQuantitySegments({
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      baselineQuantity: 10,
      changes: [
        { effectiveDate: '2026-01-15', quantity: 12 },
        { effectiveDate: '2026-01-15', quantity: 16 },
        { effectiveDate: '2026-01-20', quantity: 16 }, // same qty -> merges with prior segment
      ],
    });
    expect(segs).toEqual([
      { segmentStart: '2026-01-01', segmentEnd: '2026-01-15', quantity: 10 },
      { segmentStart: '2026-01-15', segmentEnd: '2026-02-01', quantity: 16 },
    ]);

    const multi = computeRecurringUnitMultiSegmentAdjustments({
      periodStart: '2026-01-01',
      periodEnd: '2026-02-01',
      baselineQuantity: 10,
      unitRateCents: 10000,
      segments: segs,
    });
    const single = computeRecurringUnitMidPeriodAdjustment({
      quantityDelta: 6,
      unitRateCents: 10000,
      coveredDays: 17,
      fullPeriodDays: 31,
    });
    expect(multi.nonZeroAdjustments).toHaveLength(1);
    expect(multi.nonZeroAdjustments[0].amountCents).toBe(single.amountCents);
  });

  it('renders accurate segment date bounds on multi-segment rows while preserving single-change descriptions', () => {
    const legacy = describeContractChange(
      'M365 E3',
      {
        adjustment_period_start: '2026-01-01',
        adjustment_period_end: '2026-02-01',
        mid_period_effective_date: '2026-01-15',
        quantity_delta: 2,
        unit_rate_cents: 10000,
        covered_days: 17,
        full_period_days: 31,
        amount_cents: 10968,
      },
      'USD',
    );
    expect(legacy).toBe(
      'M365 E3: increase (+2 units); 2026-01-15 through 2026-02-01 (end date exclusive); full-period rate USD $100.00; prorated 17/31 days',
    );

    const multiSeg = describeContractChange(
      'M365 E3',
      {
        adjustment_period_start: '2026-01-01',
        adjustment_period_end: '2026-02-01',
        mid_period_effective_date: '2026-01-10',
        segment_end_date: '2026-01-20',
        quantity_delta: 2,
        unit_rate_cents: 10000,
        covered_days: 10,
        full_period_days: 31,
        amount_cents: 6452,
      },
      'USD',
    );
    expect(multiSeg).toBe(
      'M365 E3: increase (+2 units); 2026-01-10 through 2026-01-20 (end date exclusive); full-period rate USD $100.00; prorated 10/31 days',
    );

    expect(
      adjustmentSourceIdForLedgerRow({
        adjustment_id: 'adj-1',
        revision_id: 'rev-1',
        segment_key: null,
      }),
    ).toBe('rev-1');
    expect(
      adjustmentSourceIdForLedgerRow({
        adjustment_id: 'adj-1',
        revision_id: 'rev-1',
        segment_key: '2026-01-10..2026-01-20',
      }),
    ).toBe('adj-1');
  });

  it('scopes assignment-level revisions exclusively to their client_contract_id and prioritizes them over line-wide rows', () => {
    const revisions = [
      toRecurringUnitRevisionCandidate({
        revision_id: 'rev-line',
        client_contract_id: null,
        quantity: 10,
        unit_rate_cents: 10000,
        price_policy: 'override',
        version: 1,
        effective_period_start: '2026-01-01',
      }),
      toRecurringUnitRevisionCandidate({
        revision_id: 'rev-a',
        client_contract_id: 'cc-a',
        quantity: 14,
        unit_rate_cents: 10000,
        price_policy: 'override',
        version: 1,
        effective_period_start: '2026-02-01',
      }),
      toRecurringUnitRevisionCandidate({
        revision_id: 'rev-b',
        client_contract_id: 'cc-b',
        quantity: 22,
        unit_rate_cents: 10000,
        price_policy: 'override',
        version: 1,
        effective_period_start: '2026-02-01',
      }),
    ];

    const baseline = { quantity: 5, unitRateCents: 10000 };

    // Client A gets its own revision at Feb 1, never B's.
    expect(
      selectEffectiveRecurringUnitPricing({
        boundary: '2026-02-01',
        baseline,
        revisions,
        clientContractId: 'cc-a',
      }),
    ).toMatchObject({ revisionId: 'rev-a', quantity: 14 });

    // Client B gets its own revision at Feb 1, never A's.
    expect(
      selectEffectiveRecurringUnitPricing({
        boundary: '2026-02-01',
        baseline,
        revisions,
        clientContractId: 'cc-b',
      }),
    ).toMatchObject({ revisionId: 'rev-b', quantity: 22 });

    // Client C (or line-wide caller) sees ONLY the line-wide revision.
    expect(
      selectEffectiveRecurringUnitPricing({
        boundary: '2026-02-01',
        baseline,
        revisions,
        clientContractId: 'cc-c',
      }),
    ).toMatchObject({ revisionId: 'rev-line', quantity: 10 });
    expect(
      selectEffectiveRecurringUnitPricing({
        boundary: '2026-02-01',
        baseline,
        revisions,
      }),
    ).toMatchObject({ revisionId: 'rev-line', quantity: 10 });

    // resolveMemberRate agrees on assignment isolation.
    const rateA = resolveMemberRate(
      {
        period: { start: '2026-02-01', end: '2026-03-01' },
        currency: 'USD',
        clientContractId: 'cc-a',
        revisions: [
          {
            revision_id: 'rev-line',
            client_contract_id: null,
            service_id: 'svc-1',
            config_id: 'cfg-1',
            effective_period_start: '2026-01-01',
            quantity: 10,
            unit_rate_cents: 9000,
            price_policy: 'override',
          },
          {
            revision_id: 'rev-a',
            client_contract_id: 'cc-a',
            service_id: 'svc-1',
            config_id: 'cfg-1',
            effective_period_start: '2026-02-01',
            quantity: 14,
            unit_rate_cents: 10500,
            price_policy: 'override',
          },
          {
            revision_id: 'rev-b',
            client_contract_id: 'cc-b',
            service_id: 'svc-1',
            config_id: 'cfg-1',
            effective_period_start: '2026-02-01',
            quantity: 22,
            unit_rate_cents: 12000,
            price_policy: 'override',
          },
        ],
        catalogPrices: [],
      },
      { service_id: 'svc-1', config_id: 'cfg-1' },
    );
    expect(rateA.rateCents).toBe(10500);
    expect(rateA.revisionId).toBe('rev-a');
  });

  it('orders effective_period_start DESC ahead of client_contract_id so newer line-wide revisions outrank older assignment revisions while same-date assignment revisions win', () => {
    const revisions = [
      toRecurringUnitRevisionCandidate({
        revision_id: 'rev-line-feb',
        client_contract_id: null,
        quantity: 11,
        unit_rate_cents: 10000,
        price_policy: 'override',
        version: 1,
        effective_period_start: '2026-02-01',
      }),
      toRecurringUnitRevisionCandidate({
        revision_id: 'rev-a-feb',
        client_contract_id: 'cc-a',
        quantity: 15,
        unit_rate_cents: 10000,
        price_policy: 'override',
        version: 1,
        effective_period_start: '2026-02-01',
      }),
      toRecurringUnitRevisionCandidate({
        revision_id: 'rev-line-mar',
        client_contract_id: null,
        quantity: 18,
        unit_rate_cents: 11000,
        price_policy: 'override',
        version: 1,
        effective_period_start: '2026-03-01',
      }),
    ];
    const baseline = { quantity: 10, unitRateCents: 9500 };

    // (a) Same boundary date (2026-02-01): assignment-scoped revision wins for cc-a; sibling cc-b sees line-wide.
    expect(
      selectEffectiveRecurringUnitPricing({
        boundary: '2026-02-01',
        baseline,
        revisions,
        clientContractId: 'cc-a',
      }),
    ).toMatchObject({ revisionId: 'rev-a-feb', quantity: 15, unitRateCents: 10000 });
    expect(
      selectEffectiveRecurringUnitPricing({
        boundary: '2026-02-01',
        baseline,
        revisions,
        clientContractId: 'cc-b',
      }),
    ).toMatchObject({ revisionId: 'rev-line-feb', quantity: 11, unitRateCents: 10000 });

    // (b) Later boundary date (2026-03-01): newer line-wide revision wins over older cc-a revision (2026-02-01).
    expect(
      selectEffectiveRecurringUnitPricing({
        boundary: '2026-03-01',
        baseline,
        revisions,
        clientContractId: 'cc-a',
      }),
    ).toMatchObject({ revisionId: 'rev-line-mar', quantity: 18, unitRateCents: 11000 });
    expect(
      selectEffectiveRecurringUnitPricing({
        boundary: '2026-03-01',
        baseline,
        revisions,
        clientContractId: 'cc-b',
      }),
    ).toMatchObject({ revisionId: 'rev-line-mar', quantity: 18, unitRateCents: 11000 });

    // resolveMemberRate matches the exact same precedence rule across dates.
    const rateRevisions = [
      {
        revision_id: 'rev-line-feb',
        client_contract_id: null,
        service_id: 'svc-1',
        config_id: 'cfg-1',
        effective_period_start: '2026-02-01',
        quantity: 11,
        unit_rate_cents: 10000,
        price_policy: 'override',
      },
      {
        revision_id: 'rev-a-feb',
        client_contract_id: 'cc-a',
        service_id: 'svc-1',
        config_id: 'cfg-1',
        effective_period_start: '2026-02-01',
        quantity: 15,
        unit_rate_cents: 10200,
        price_policy: 'override',
      },
      {
        revision_id: 'rev-line-mar',
        client_contract_id: null,
        service_id: 'svc-1',
        config_id: 'cfg-1',
        effective_period_start: '2026-03-01',
        quantity: 18,
        unit_rate_cents: 11000,
        price_policy: 'override',
      },
    ];
    const febRateA = resolveMemberRate(
      {
        period: { start: '2026-02-01', end: '2026-03-01' },
        currency: 'USD',
        clientContractId: 'cc-a',
        revisions: rateRevisions,
        catalogPrices: [],
      },
      { service_id: 'svc-1', config_id: 'cfg-1' },
    );
    expect(febRateA.revisionId).toBe('rev-a-feb');
    expect(febRateA.rateCents).toBe(10200);

    const marRateA = resolveMemberRate(
      {
        period: { start: '2026-03-01', end: '2026-04-01' },
        currency: 'USD',
        clientContractId: 'cc-a',
        revisions: rateRevisions,
        catalogPrices: [],
      },
      { service_id: 'svc-1', config_id: 'cfg-1' },
    );
    expect(marRateA.revisionId).toBe('rev-line-mar');
    expect(marRateA.rateCents).toBe(11000);
  });
});

describe('Marketplace quantity application pure planner (EE)', () => {
  it('plans prorated multi-segment writes vs boundary-only zero-adjustment writes and preserves boundary pricing', () => {
    const datedSegments = projectTimestampSegmentsToCalendarDates({
      periodStartDate: '2026-01-01',
      periodEndDate: '2026-02-01',
      baselineQuantity: 10,
      expectedUnit: 'seat',
      timestampSegments: [
        {
          segmentStart: '2026-01-01T00:00:00.000Z',
          segmentEnd: '2026-01-10T00:00:00.000Z',
          quantity: '10.000000',
          unit: 'seat',
        },
        {
          segmentStart: '2026-01-10T00:00:00.000Z',
          segmentEnd: '2026-01-20T00:00:00.000Z',
          quantity: '12.000000',
          unit: 'seat',
        },
        {
          segmentStart: '2026-01-20T00:00:00.000Z',
          segmentEnd: '2026-02-01T00:00:00.000Z',
          quantity: '15.000000',
          unit: 'seat',
        },
      ],
    });

    const proratedPlan = planMarketplaceQuantityApplicationPure({
      tenant: 'tenant-1',
      bindingId: 'binding-1',
      clientContractId: 'cc-a',
      contractLineId: 'line-1',
      serviceId: 'svc-1',
      configId: 'cfg-1',
      quantityAuthority: 'assigned',
      bindingStatus: 'active',
      enableProration: true,
      periodStartDate: '2026-01-01',
      periodEndDate: '2026-02-01',
      baselineQuantity: 10,
      currentBoundaryQuantity: 10,
      currentPeriodUnitRateCents: 10000,
      preservedBoundaryPricePolicy: 'override',
      preservedBoundaryUnitRateCents: 10500, // pre-scheduled Feb 1 repricing preserved!
      holdDecision: makeClearHold(),
      authoritativeQuantityStatus: 'available',
      proposedQuantity: '15.000000',
      datedSegments,
    });

    expect(proratedPlan.decision).toBe('apply');
    expect(proratedPlan.prorationMode).toBe('prorated_mid_period');
    expect(proratedPlan.standingQuantity).toBe(15);
    expect(proratedPlan.canonicalBoundary).toBe('2026-02-01');
    expect(proratedPlan.preservedPricePolicy).toBe('override');
    expect(proratedPlan.preservedUnitRateCents).toBe(10500);
    expect(proratedPlan.nonZeroAdjustments).toHaveLength(2);
    // Mid-period segments prorated at current period rate (10000), not Feb 1 repriced rate (10500).
    expect(proratedPlan.nonZeroAdjustments[0].unitRateCents).toBe(10000);
    expect(proratedPlan.nonZeroAdjustments[1].unitRateCents).toBe(10000);
    expect(proratedPlan.applicationFingerprint).toMatch(/^[0-9a-f]{64}$/);

    const boundaryOnlyPlan = planMarketplaceQuantityApplicationPure({
      tenant: 'tenant-1',
      bindingId: 'binding-1',
      clientContractId: 'cc-a',
      contractLineId: 'line-1',
      serviceId: 'svc-1',
      configId: 'cfg-1',
      quantityAuthority: 'assigned',
      bindingStatus: 'active',
      enableProration: false,
      periodStartDate: '2026-01-01',
      periodEndDate: '2026-02-01',
      baselineQuantity: 10,
      currentBoundaryQuantity: 10,
      currentPeriodUnitRateCents: 10000,
      preservedBoundaryPricePolicy: 'catalog',
      preservedBoundaryUnitRateCents: null,
      holdDecision: makeClearHold(),
      authoritativeQuantityStatus: 'available',
      proposedQuantity: '15.000000',
      datedSegments,
    });

    expect(boundaryOnlyPlan.decision).toBe('apply');
    expect(boundaryOnlyPlan.prorationMode).toBe('boundary_only');
    expect(boundaryOnlyPlan.standingQuantity).toBe(15);
    expect(boundaryOnlyPlan.nonZeroAdjustments).toHaveLength(0);
    expect(boundaryOnlyPlan.totalAdjustmentCents).toBe(0);
    expect(boundaryOnlyPlan.preservedPricePolicy).toBe('catalog');
    expect(boundaryOnlyPlan.preservedUnitRateCents).toBeNull();
    expect(boundaryOnlyPlan.applicationFingerprint).not.toBe(proratedPlan.applicationFingerprint);
  });

  it('refuses cost_only, contracted, inactive, held, missing/stale, fractional, and unit-mismatched inputs', () => {
    const baseInput = {
      tenant: 'tenant-1',
      bindingId: 'binding-1',
      clientContractId: 'cc-a',
      contractLineId: 'line-1',
      serviceId: 'svc-1',
      configId: 'cfg-1',
      bindingStatus: 'active' as const,
      enableProration: true,
      periodStartDate: '2026-01-01',
      periodEndDate: '2026-02-01',
      baselineQuantity: 10,
      currentBoundaryQuantity: 10,
      currentPeriodUnitRateCents: 10000,
      preservedBoundaryPricePolicy: 'override' as const,
      preservedBoundaryUnitRateCents: 10000,
      holdDecision: makeClearHold(),
      authoritativeQuantityStatus: 'available' as const,
      proposedQuantity: '15.000000',
    };

    expect(
      planMarketplaceQuantityApplicationPure({
        ...baseInput,
        quantityAuthority: 'cost_only',
      }).decision,
    ).toBe('noop_authority');

    expect(
      planMarketplaceQuantityApplicationPure({
        ...baseInput,
        quantityAuthority: 'contracted',
      }).decision,
    ).toBe('noop_authority');

    expect(
      planMarketplaceQuantityApplicationPure({
        ...baseInput,
        quantityAuthority: 'assigned',
        bindingStatus: 'inactive',
      }).decision,
    ).toBe('skipped_inactive');

    expect(
      planMarketplaceQuantityApplicationPure({
        ...baseInput,
        quantityAuthority: 'assigned',
        holdDecision: makeClearHold({
          isHeld: true,
          quantityMutationHeld: true,
          holdReasons: [
            {
              code: 'conflicting_identity_claim',
              message: 'Ambiguous user',
              affectsQuantityMutation: true,
              affectsDerivedCharge: true,
              evidenceRefs: ['ev-1'],
            },
          ],
        }),
      }),
    ).toMatchObject({
      decision: 'held',
      standingQuantity: null,
    });

    expect(
      planMarketplaceQuantityApplicationPure({
        ...baseInput,
        quantityAuthority: 'assigned',
        authoritativeQuantityStatus: 'stale',
        proposedQuantity: null,
      }).decision,
    ).toBe('held');

    expect(() => parseWholeSeatQuantity('12.500000', 'proposedQuantity')).toThrowError(
      MarketplaceQuantityApplicationError,
    );
    expect(() =>
      projectTimestampSegmentsToCalendarDates({
        periodStartDate: '2026-01-01',
        periodEndDate: '2026-02-01',
        baselineQuantity: 10,
        expectedUnit: 'seat',
        timestampSegments: [
          {
            segmentStart: '2026-01-10T00:00:00.000Z',
            segmentEnd: '2026-02-01T00:00:00.000Z',
            quantity: '12.000000',
            unit: 'gb_month',
          },
        ],
      }),
    ).toThrowError(MarketplaceQuantityApplicationError);

    expect(() => normalizeQuantityPeriodBounds('2026-02-01', '2026-02-01')).toThrowError(
      MarketplaceQuantityApplicationError,
    );
  });

  it('produces deterministic idempotency fingerprints that change when any segment or policy input changes', () => {
    const common = {
      tenant: 'tenant-1',
      bindingId: 'binding-1',
      clientContractId: 'cc-a',
      contractLineId: 'line-1',
      serviceId: 'svc-1',
      configId: 'cfg-1',
      quantityAuthority: 'assigned' as const,
      prorationMode: 'prorated_mid_period' as const,
      periodStartDate: '2026-01-01',
      periodEndDate: '2026-02-01',
      canonicalBoundary: '2026-02-01',
      baselineQuantity: 10,
      standingQuantity: 15,
      preservedPricePolicy: 'override' as const,
      preservedUnitRateCents: 10000,
      nonZeroAdjustments: [
        {
          segmentKey: '2026-01-10..2026-01-20',
          segmentStart: '2026-01-10',
          segmentEnd: '2026-01-20',
          quantity: 12,
          quantityDelta: 2,
          unitRateCents: 10000,
          coveredDays: 10,
          fullPeriodDays: 31,
          amountCents: 6452,
        },
      ],
    };
    const fp1 = computeQuantityApplicationFingerprint(common);
    const fp2 = computeQuantityApplicationFingerprint({ ...common });
    const fpDifferentStanding = computeQuantityApplicationFingerprint({
      ...common,
      standingQuantity: 16,
    });
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fpDifferentStanding);
  });

  it('holds instead of coercing to 0 when current-period or boundary catalog unit rate is missing', () => {
    // 1. Prorating contract with missing current-period rate (`null`) -> held with missing_price_evidence.
    const missingCurrentRatePlan = planMarketplaceQuantityApplicationPure({
      tenant: 'tenant-1',
      bindingId: 'binding-1',
      clientContractId: 'cc-a',
      contractLineId: 'line-1',
      serviceId: 'svc-1',
      configId: 'cfg-1',
      quantityAuthority: 'assigned',
      bindingStatus: 'active',
      enableProration: true,
      periodStartDate: '2026-01-01',
      periodEndDate: '2026-02-01',
      baselineQuantity: 10,
      currentBoundaryQuantity: 10,
      currentPeriodUnitRateCents: null,
      preservedBoundaryPricePolicy: 'catalog',
      preservedBoundaryUnitRateCents: null,
      nextBoundaryCatalogUnitRateCents: 10000,
      recurringUnitKind: 'product',
      currencyCode: 'USD',
      holdDecision: makeClearHold(),
      authoritativeQuantityStatus: 'available',
      proposedQuantity: '12.000000',
    });
    expect(missingCurrentRatePlan.decision).toBe('held');
    expect(missingCurrentRatePlan.holdReasons.map((r) => r.code)).toContain('missing_price_evidence');
    expect(missingCurrentRatePlan.nonZeroAdjustments).toEqual([]);

    // 2. Boundary-only catalog-priced product with missing next-boundary catalog price -> held.
    const missingBoundaryRatePlan = planMarketplaceQuantityApplicationPure({
      tenant: 'tenant-1',
      bindingId: 'binding-1',
      clientContractId: 'cc-a',
      contractLineId: 'line-1',
      serviceId: 'svc-1',
      configId: 'cfg-1',
      quantityAuthority: 'assigned',
      bindingStatus: 'active',
      enableProration: false,
      periodStartDate: '2026-01-01',
      periodEndDate: '2026-02-01',
      baselineQuantity: 10,
      currentBoundaryQuantity: 10,
      currentPeriodUnitRateCents: null,
      preservedBoundaryPricePolicy: 'catalog',
      preservedBoundaryUnitRateCents: null,
      nextBoundaryCatalogUnitRateCents: null,
      recurringUnitKind: 'product',
      currencyCode: 'USD',
      holdDecision: makeClearHold(),
      authoritativeQuantityStatus: 'available',
      proposedQuantity: '12.000000',
    });
    expect(missingBoundaryRatePlan.decision).toBe('held');
    expect(missingBoundaryRatePlan.holdReasons.map((r) => r.code)).toContain('missing_price_evidence');
  });
});

describe('Community Edition quantity application stub boundary', () => {
  it('refuses mutating/preview calls with edition_unavailable, returns empty reads, and imports nothing from ee/ or @alga-psa/billing', async () => {
    const tenantId = '00000000-0000-4000-8000-000000000001';

    expect(
      await ceStubQuantityApplicationService.getMarketplaceQuantityApplication(
        {} as never,
        tenantId,
        '00000000-0000-4000-8000-000000000002',
      ),
    ).toBeNull();
    expect(
      await ceStubQuantityApplicationService.findMarketplaceQuantityApplicationByFingerprint(
        {} as never,
        tenantId,
        'fp-1',
      ),
    ).toBeNull();
    expect(
      await ceStubQuantityApplicationService.listMarketplaceQuantityApplications({} as never, tenantId),
    ).toEqual([]);

    for (const invoke of [
      () =>
        ceStubQuantityApplicationService.applyMarketplaceContractItemQuantity({} as never, tenantId, {
          bindingId: 'b-1',
          periodStart: '2026-01-01',
          periodEnd: '2026-02-01',
        }),
      () =>
        ceStubQuantityApplicationService.previewMarketplaceContractItemQuantity({} as never, tenantId, {
          bindingId: 'b-1',
          periodStart: '2026-01-01',
          periodEnd: '2026-02-01',
        }),
      () =>
        ceStubQuantityApplicationService.applyMarketplaceClientQuantitiesForPeriod({} as never, tenantId, {
          clientId: 'c-1',
          periodStart: '2026-01-01',
          periodEnd: '2026-02-01',
        }),
    ]) {
      await expect(invoke()).rejects.toMatchObject({
        name: 'MarketplaceQuantityApplicationError',
        code: 'edition_unavailable',
      });
    }

    expect(() =>
      ceStubMarketplace.parseWholeSeatQuantity('5.000000'),
    ).toThrowError(ceStubMarketplace.MarketplaceQuantityApplicationError);

    const stubDir = path.resolve(
      __dirname,
      '../../../../../packages/ee/src/lib/integrations/marketplace',
    );
    for (const file of ['quantityApplicationContracts.ts', 'quantityApplicationService.ts']) {
      const content = fs.readFileSync(path.join(stubDir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"](?:\.\.\/)*ee\//);
      expect(content).not.toMatch(/from\s+['"]@ee\//);
      expect(content).not.toMatch(/from\s+['"]@alga-psa\/billing/);
    }
  });
});
