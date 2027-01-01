import { describe, expect, it } from 'vitest';
import {
  MarketplaceProfitabilityError,
  aggregateProfitabilityTotalsByCurrencyPure,
  allocateAmountProportionallyPure,
  buildProfitabilityReadResultPure,
  computeCoveredEstimatedTotalMicro,
  divRoundHalfAwayFromZeroBigInt,
  evaluateStatementVarianceFlagsPure,
  isIntervalFullyCoveredByIntervalsPure,
  multiplyMicroUnits,
  normalizeProfitabilityScope,
  normalizeProfitabilityTimeWindow,
  reconcileOfferCostEntriesPure,
  resolveStatementTotalMicro,
  scaleMicroUnitsByRatio,
  type MarketplaceOfferCostCandidate,
  type MarketplaceProfitabilityCostLine,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '../../../../../packages/ee/src/lib/integrations/marketplace';

/**
 * Unit & CE boundary tests for Slice S13 (F028):
 * Marketplace Profitability Dated Cost & Allocation Query Layer.
 */

function makeCostEntry(
  overrides: Partial<MarketplaceOfferCostCandidate>
): MarketplaceOfferCostCandidate {
  return {
    cost_entry_id: 'cost-1',
    supplier_offer_id: 'offer-1',
    source_kind: 'provider_api',
    finality: 'estimated',
    entry_kind: 'unit_cost',
    unit: 'seat',
    currency_code: 'USD',
    unit_cost: '80.000000',
    quantity: null,
    total_amount: null,
    effective_start: '2026-01-01T00:00:00.000Z',
    effective_end: '2026-02-01T00:00:00.000Z',
    effective_date_basis: 'source_effective',
    observed_at: '2026-01-01T01:00:00.000Z',
    statement_period_start: null,
    statement_period_end: null,
    obligation_key: 'obl-2026-01',
    source_evidence_ref: 'ev-est-1',
    source_revision: 'rev-1',
    content_fingerprint: 'fp-1',
    attributed_by: null,
    attribution_note: null,
    status: 'active',
    created_at: '2026-01-01T01:00:00.000Z',
    ...overrides,
  };
}

function makeCostLine(
  overrides: Partial<MarketplaceProfitabilityCostLine>
): MarketplaceProfitabilityCostLine {
  return {
    lineKey: 'line-1',
    attributionKind: 'pool_client_share',
    isAttributed: true,
    costStatus: 'resolved',
    clientId: 'client-a',
    clientContractId: null,
    contractLineId: null,
    serviceId: 'svc-1',
    configId: null,
    bindingId: null,
    quantityAuthority: null,
    poolSubjectMappingId: 'pool-1',
    subscriptionSubjectMappingId: null,
    supplierOfferId: 'offer-1',
    obligationKey: 'obl-2026-01',
    costEntryId: 'cost-1',
    sourceKind: 'statement',
    finality: 'final',
    entryKind: 'statement_charge',
    currencyCode: 'USD',
    unit: 'seat',
    quantity: '20.000000',
    unitCost: '84.000000',
    totalCost: '1680.000000',
    allocationShareNumerator: '20000000',
    allocationShareDenominator: '40000000',
    windowStart: '2026-01-01T00:00:00.000Z',
    windowEnd: '2026-02-01T00:00:00.000Z',
    effectiveStart: '2026-01-01T00:00:00.000Z',
    effectiveEnd: '2026-02-01T00:00:00.000Z',
    effectiveDateBasis: 'source_effective',
    observedAt: '2026-02-03T00:00:00.000Z',
    statementPeriodStart: '2026-01-01T00:00:00.000Z',
    statementPeriodEnd: '2026-02-01T00:00:00.000Z',
    sourceEvidenceRef: 'stmt-2026-01',
    replacedEstimatedCostEntryIds: [],
    coveredEstimatedAmount: null,
    shareIds: [],
    subjectCount: 20,
    ...overrides,
  };
}

describe('S13 profitability contracts — strict validation & BigInt micro-unit arithmetic', () => {
  it('validates mutually exclusive asOf vs period intervals and strict scopes', () => {
    expect(() => normalizeProfitabilityTimeWindow({})).toThrowError(
      MarketplaceProfitabilityError
    );
    expect(() =>
      normalizeProfitabilityTimeWindow({
        asOf: '2026-01-15T00:00:00Z',
        periodStart: '2026-01-01T00:00:00Z',
        periodEnd: '2026-02-01T00:00:00Z',
      })
    ).toThrowError(/Specify either asOf or/);
    expect(() =>
      normalizeProfitabilityTimeWindow({
        periodStart: '2026-02-01T00:00:00Z',
        periodEnd: '2026-01-01T00:00:00Z',
      })
    ).toThrowError(MarketplaceProfitabilityError);
    expect(() =>
      normalizeProfitabilityTimeWindow({ asOf: 'not-a-date' })
    ).toThrowError(MarketplaceProfitabilityError);

    expect(() =>
      normalizeProfitabilityScope({ kind: 'client', clientId: '   ' })
    ).toThrowError(MarketplaceProfitabilityError);
    expect(() =>
      normalizeProfitabilityScope({ kind: 'pool', poolSubjectMappingId: '' })
    ).toThrowError(MarketplaceProfitabilityError);
    expect(() =>
      normalizeProfitabilityScope({ kind: 'contract', clientContractId: 'cc-1', serviceId: '  ' })
    ).toThrowError(MarketplaceProfitabilityError);

    const asOfWin = normalizeProfitabilityTimeWindow({
      asOf: '2026-01-15T12:00:00Z',
      observedAsOf: '2026-01-20T00:00:00Z',
    });
    expect(asOfWin.queryMode).toBe('as_of');
    expect(asOfWin.asOf).toBe('2026-01-15T12:00:00.000Z');
    expect(asOfWin.observedAsOf).toBe('2026-01-20T00:00:00.000Z');
  });

  it('performs lossless BigInt micro-unit multiplication, scaling, and proportional remainder conservation', () => {
    // 12.345000 * 0.125000 = 1.543125 exact
    expect(multiplyMicroUnits(12_345_000n, 125_000n)).toBe(1_543_125n);
    // Half-away-from-zero for both positive and negative values
    expect(divRoundHalfAwayFromZeroBigInt(5n, 2n)).toBe(3n);
    expect(divRoundHalfAwayFromZeroBigInt(-5n, 2n)).toBe(-3n);
    expect(scaleMicroUnitsByRatio(300_000_000n, 12n, 30n)).toBe(120_000_000n);

    // Prime denominator allocation: $100.000000 across 3 equal weights + 1 residual
    // 100 / 3 = 33.333333... with 1 micro-unit remainder -> deterministic conservation!
    const primeSplit = allocateAmountProportionallyPure(100_000_000n, [
      { key: 'client-a', weight: 1_000_000n },
      { key: 'client-b', weight: 1_000_000n },
      { key: 'residual', weight: 1_000_000n, isResidualBucket: true },
    ]);
    const sumPrime = primeSplit.reduce((acc, r) => acc + r.allocatedMicro, 0n);
    expect(sumPrime).toBe(100_000_000n);
    // Residual bucket wins tie-break so sub-micro dust stays off clients when tied.
    expect(primeSplit.find((r) => r.key === 'residual')?.allocatedDecimal6).toBe('33.333334');
    expect(primeSplit.find((r) => r.key === 'client-a')?.allocatedDecimal6).toBe('33.333333');
    expect(primeSplit.find((r) => r.key === 'client-b')?.allocatedDecimal6).toBe('33.333333');

    // Negative credit statement conservation (-$10.000000 across 3 buckets)
    const creditSplit = allocateAmountProportionallyPure(-10_000_000n, [
      { key: 'client-a', weight: 1_000_000n },
      { key: 'client-b', weight: 1_000_000n },
      { key: 'residual', weight: 1_000_000n, isResidualBucket: true },
    ]);
    expect(creditSplit.reduce((acc, r) => acc + r.allocatedMicro, 0n)).toBe(-10_000_000n);
    expect(creditSplit.find((r) => r.key === 'residual')?.allocatedDecimal6).toBe('-3.333334');
  });
});

describe('S13 pure reconciliation — final statements replace covered estimates without double counting', () => {
  it('replaces covered same-currency estimates, retains uncovered obligations, and flags variances', () => {
    const window = normalizeProfitabilityTimeWindow({
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });

    const estCovered = makeCostEntry({
      cost_entry_id: 'est-jan',
      obligation_key: 'obl-jan',
      unit_cost: '80.000000',
      currency_code: 'USD',
    });
    const estUncovered = makeCostEntry({
      cost_entry_id: 'est-other-obl',
      obligation_key: 'obl-addon',
      unit_cost: '15.000000',
      currency_code: 'USD',
    });
    const finalStmt = makeCostEntry({
      cost_entry_id: 'stmt-jan',
      source_kind: 'statement',
      finality: 'final',
      entry_kind: 'statement_charge',
      obligation_key: 'obl-jan',
      currency_code: 'USD',
      unit_cost: '84.000000',
      quantity: '42.000000',
      total_amount: '3528.000000',
      statement_period_start: '2026-01-01T00:00:00.000Z',
      statement_period_end: '2026-02-01T00:00:00.000Z',
      observed_at: '2026-02-02T00:00:00.000Z',
      source_evidence_ref: 'stmt-ref-jan',
    });

    const reconciled = reconcileOfferCostEntriesPure({
      supplierOfferId: 'offer-1',
      offerCurrencyCode: 'USD',
      entries: [estCovered, estUncovered, finalStmt],
      window,
    });

    expect(reconciled.finalGroups).toHaveLength(1);
    expect(reconciled.finalGroups[0].coveredEstimates.map((e) => e.cost_entry_id)).toEqual([
      'est-jan',
    ]);
    expect(reconciled.coveredEstimates.map((e) => e.estimatedCostEntryId)).toEqual(['est-jan']);
    expect(reconciled.uncoveredEstimates.map((e) => e.cost_entry_id)).toEqual([
      'est-other-obl',
    ]);
    expect(reconciled.currencyMismatchFlags).toEqual([]);

    const { totalMicro: finalTotalMicro } = resolveStatementTotalMicro(finalStmt, 40_000_000n);
    expect(finalTotalMicro).toBe(3_528_000_000n);

    const coveredEstMicro = computeCoveredEstimatedTotalMicro(
      reconciled.finalGroups[0].coveredEstimates,
      40_000_000n,
      null,
      window.periodStart!
    );
    expect(coveredEstMicro).toBe(3_200_000_000n);

    const flags = evaluateStatementVarianceFlagsPure({
      finalEntry: finalStmt,
      finalTotalMicro,
      coveredEstimates: reconciled.finalGroups[0].coveredEstimates,
      coveredEstimatedTotalMicro: coveredEstMicro,
      expectedQuantityMicro: 40_000_000n,
      expectedUnit: 'seat',
    });

    const amountFlag = flags.find((f) => f.code === 'statement_amount_variance');
    expect(amountFlag).toBeDefined();
    expect(amountFlag?.estimatedAmount).toBe('3200.000000');
    expect(amountFlag?.finalAmount).toBe('3528.000000');
    expect(amountFlag?.deltaAmount).toBe('328.000000');

    const qtyFlag = flags.find((f) => f.code === 'statement_quantity_variance');
    expect(qtyFlag).toBeDefined();
    expect(qtyFlag?.expectedQuantity).toBe('40.000000');
    expect(qtyFlag?.statementQuantity).toBe('42.000000');
    expect(qtyFlag?.deltaQuantity).toBe('2.000000');
  });

  it('honors observedAsOf cutoff so late statements are excluded when querying as of an earlier observation time', () => {
    const earlierWindow = normalizeProfitabilityTimeWindow({
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
      observedAsOf: '2026-01-20T00:00:00.000Z',
    });

    const est = makeCostEntry({
      cost_entry_id: 'est-jan',
      observed_at: '2026-01-02T00:00:00.000Z',
    });
    const lateStmt = makeCostEntry({
      cost_entry_id: 'stmt-jan',
      source_kind: 'statement',
      finality: 'final',
      entry_kind: 'statement_charge',
      total_amount: '3360.000000',
      observed_at: '2026-02-03T00:00:00.000Z',
    });

    const reconciled = reconcileOfferCostEntriesPure({
      supplierOfferId: 'offer-1',
      offerCurrencyCode: 'USD',
      entries: [est, lateStmt],
      window: earlierWindow,
    });

    expect(reconciled.finalGroups).toHaveLength(0);
    expect(reconciled.uncoveredEstimates.map((e) => e.cost_entry_id)).toEqual(['est-jan']);
  });

  it('retains a partially-covered null-key estimate in uncoveredEstimates while excluding a fully-covered one', () => {
    const window = normalizeProfitabilityTimeWindow({
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-01-31T00:00:00.000Z',
    });

    const estFullMonth = makeCostEntry({
      cost_entry_id: 'est-jan-null-key',
      obligation_key: null,
      unit_cost: '80.000000',
      effective_start: '2026-01-01T00:00:00.000Z',
      effective_end: '2026-02-01T00:00:00.000Z',
    });
    const partialFinal = makeCostEntry({
      cost_entry_id: 'stmt-jan-first-half',
      source_kind: 'statement',
      finality: 'final',
      entry_kind: 'statement_charge',
      obligation_key: null,
      total_amount: '1680.000000',
      effective_start: '2026-01-01T00:00:00.000Z',
      effective_end: '2026-01-16T00:00:00.000Z',
      statement_period_start: '2026-01-01T00:00:00.000Z',
      statement_period_end: '2026-01-16T00:00:00.000Z',
      source_evidence_ref: 'stmt-h1',
    });

    const partial = reconcileOfferCostEntriesPure({
      supplierOfferId: 'offer-1',
      offerCurrencyCode: 'USD',
      entries: [estFullMonth, partialFinal],
      window,
    });

    expect(partial.finalGroups).toHaveLength(1);
    expect(partial.finalGroups[0].coveredEstimates.map((e) => e.cost_entry_id)).toEqual([
      'est-jan-null-key',
    ]);
    // Uncovered sub-window [Jan 16, Jan 31) still needs the estimate!
    expect(partial.uncoveredEstimates.map((e) => e.cost_entry_id)).toEqual([
      'est-jan-null-key',
    ]);

    const secondHalfFinal = makeCostEntry({
      cost_entry_id: 'stmt-jan-second-half',
      source_kind: 'statement',
      finality: 'final',
      entry_kind: 'statement_charge',
      obligation_key: null,
      total_amount: '1680.000000',
      effective_start: '2026-01-16T00:00:00.000Z',
      effective_end: '2026-01-31T00:00:00.000Z',
      statement_period_start: '2026-01-16T00:00:00.000Z',
      statement_period_end: '2026-01-31T00:00:00.000Z',
      source_evidence_ref: 'stmt-h2',
    });

    const fullyCovered = reconcileOfferCostEntriesPure({
      supplierOfferId: 'offer-1',
      offerCurrencyCode: 'USD',
      entries: [estFullMonth, partialFinal, secondHalfFinal],
      window,
    });
    expect(fullyCovered.uncoveredEstimates).toEqual([]);

    expect(
      isIntervalFullyCoveredByIntervalsPure(0, 30, [
        { startMs: 0, endMs: 15 },
      ])
    ).toBe(false);
    expect(
      isIntervalFullyCoveredByIntervalsPure(0, 30, [
        { startMs: 0, endMs: 15 },
        { startMs: 15, endMs: 30 },
      ])
    ).toBe(true);
    expect(
      isIntervalFullyCoveredByIntervalsPure(0, 30, [
        { startMs: 0, endMs: 10 },
        { startMs: 12, endMs: 30 },
      ])
    ).toBe(false);
  });

  it('flags statement_currency_mismatch and never overwrites or blends distinct currencies', () => {
    const window = normalizeProfitabilityTimeWindow({
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });

    const usdEstimate = makeCostEntry({
      cost_entry_id: 'est-usd',
      currency_code: 'USD',
      unit_cost: '80.000000',
      obligation_key: 'obl-jan',
    });
    const eurStatement = makeCostEntry({
      cost_entry_id: 'stmt-eur',
      source_kind: 'statement',
      finality: 'final',
      entry_kind: 'statement_charge',
      currency_code: 'EUR',
      unit_cost: null,
      total_amount: '2950.000000',
      obligation_key: 'obl-jan',
      statement_period_start: '2026-01-01T00:00:00.000Z',
      statement_period_end: '2026-02-01T00:00:00.000Z',
      source_evidence_ref: 'stmt-eur-jan',
    });

    const reconciled = reconcileOfferCostEntriesPure({
      supplierOfferId: 'offer-1',
      offerCurrencyCode: 'USD',
      entries: [usdEstimate, eurStatement],
      window,
    });

    // EUR statement MUST NOT replace the USD estimate.
    expect(reconciled.coveredEstimates).toHaveLength(0);
    expect(reconciled.uncoveredEstimates.map((e) => e.cost_entry_id)).toEqual(['est-usd']);
    expect(reconciled.finalGroups[0].hasCurrencyMismatchWithEstimates).toBe(true);
    expect(reconciled.currencyMismatchFlags).toHaveLength(1);
    expect(reconciled.currencyMismatchFlags[0].code).toBe('statement_currency_mismatch');
    expect(reconciled.currencyMismatchFlags[0].currencyCode).toBe('EUR');
    expect(reconciled.currencyMismatchFlags[0].details).toMatchObject({
      statementCurrencyCode: 'EUR',
      conflictingCurrencies: ['USD'],
    });
  });

  it('flags unit_mismatch when final statement unit differs from expected pool/binding unit', () => {
    const stmt = makeCostEntry({
      cost_entry_id: 'stmt-gb',
      source_kind: 'statement',
      finality: 'final',
      entry_kind: 'statement_charge',
      unit: 'gb_month',
      total_amount: '500.000000',
    });
    const flags = evaluateStatementVarianceFlagsPure({
      finalEntry: stmt,
      finalTotalMicro: 500_000_000n,
      coveredEstimates: [],
      coveredEstimatedTotalMicro: null,
      expectedQuantityMicro: 40_000_000n,
      expectedUnit: 'seat',
    });
    expect(flags.some((f) => f.code === 'unit_mismatch')).toBe(true);
  });

  it('aggregates distinct currencies separately with exact attributed, residual, unmatched, final, estimated, and replaced totals', () => {
    const window = normalizeProfitabilityTimeWindow({
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });

    const lines: MarketplaceProfitabilityCostLine[] = [
      makeCostLine({
        lineKey: '1-usd-client-a',
        attributionKind: 'pool_client_share',
        isAttributed: true,
        currencyCode: 'USD',
        finality: 'final',
        totalCost: '1680.000000',
      }),
      makeCostLine({
        lineKey: '2-usd-residual-unused',
        attributionKind: 'unattributed_pool_unused',
        isAttributed: false,
        clientId: null,
        currencyCode: 'USD',
        finality: 'final',
        totalCost: '336.000000',
      }),
      makeCostLine({
        lineKey: '3-usd-unmatched',
        attributionKind: 'unmatched_statement',
        isAttributed: false,
        clientId: null,
        currencyCode: 'USD',
        finality: 'final',
        totalCost: '125.500000',
      }),
      makeCostLine({
        lineKey: '4-eur-client-a',
        attributionKind: 'client_contract_binding',
        isAttributed: true,
        currencyCode: 'EUR',
        finality: 'estimated',
        totalCost: '450.250000',
      }),
    ];

    const replaced = [
      {
        estimatedCostEntryId: 'est-usd-1',
        replacedByFinalCostEntryId: 'stmt-usd-1',
        supplierOfferId: 'offer-1',
        obligationKey: 'obl-jan',
        currencyCode: 'USD',
        unit: 'seat',
        estimatedUnitCost: '80.000000',
        estimatedQuantity: null,
        estimatedTotalAmount: null,
        effectiveStart: '2026-01-01T00:00:00.000Z',
        effectiveEnd: '2026-02-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective' as const,
        observedAt: '2026-01-01T00:00:00.000Z',
        sourceEvidenceRef: 'ev-1',
      },
    ];

    const result = buildProfitabilityReadResultPure({
      tenant: 'tenant-1',
      scope: { kind: 'pool', poolSubjectMappingId: 'pool-1' },
      window,
      lines,
      replacedEstimates: replaced,
      replacedEstimateComputedAmounts: new Map([['est-usd-1', 1_920_000_000n]]),
      poolResiduals: [],
      reviewFlags: [],
    });

    expect(result.currencies).toEqual(['EUR', 'USD']);
    expect(result.totalsByCurrency.USD).toEqual({
      currencyCode: 'USD',
      attributedTotal: '1680.000000',
      unattributedResidualTotal: '336.000000',
      unmatchedStatementTotal: '125.500000',
      effectiveTotal: '2141.500000',
      finalTotal: '2141.500000',
      estimatedTotal: '0.000000',
      replacedEstimatedTotal: '1920.000000',
    });
    expect(result.totalsByCurrency.EUR).toEqual({
      currencyCode: 'EUR',
      attributedTotal: '450.250000',
      unattributedResidualTotal: '0.000000',
      unmatchedStatementTotal: '0.000000',
      effectiveTotal: '450.250000',
      finalTotal: '0.000000',
      estimatedTotal: '450.250000',
      replacedEstimatedTotal: '0.000000',
    });
    expect(result.attributedLines).toHaveLength(2);
    expect(result.unattributedResidualLines).toHaveLength(1);
    expect(result.unmatchedStatementLines).toHaveLength(1);
    expect(result.hasFinalStatements).toBe(true);
    expect(result.hasEstimatedCosts).toBe(true);
    expect(result.hasUnattributedResidual).toBe(true);

    // Direct call check
    const directAgg = aggregateProfitabilityTotalsByCurrencyPure(lines, []);
    expect(directAgg.currencies).toEqual(['EUR', 'USD']);
  });
});

describe('S13 CE stubs — inert reads & edition_unavailable pure evaluators', () => {
  it('refuses pure contract evaluators with edition_unavailable and returns inert empty results on CE reads', async () => {
    expect(() => ceStubMarketplace.allocateAmountProportionallyPure()).toThrowError(
      ceStubMarketplace.MarketplaceProfitabilityError
    );
    try {
      ceStubMarketplace.reconcileOfferCostEntriesPure();
    } catch (err) {
      expect(err).toBeInstanceOf(ceStubMarketplace.MarketplaceProfitabilityError);
      expect((err as ceStubMarketplace.MarketplaceProfitabilityError).code).toBe(
        'edition_unavailable'
      );
    }

    const fakeConn = {} as never;
    const byClient = await ceStubMarketplace.readProfitabilityCostsByClient(
      fakeConn,
      'tenant-ce',
      {
        clientId: 'client-1',
        asOf: '2026-01-15T00:00:00.000Z',
      }
    );
    expect(byClient.lines).toEqual([]);
    expect(byClient.currencies).toEqual([]);
    expect(byClient.totalsByCurrency).toEqual({});
    expect(byClient.queryMode).toBe('as_of');

    const byContract = await ceStubMarketplace.readProfitabilityCostsByContract(
      fakeConn,
      'tenant-ce',
      {
        clientContractId: 'cc-1',
        periodStart: '2026-01-01T00:00:00.000Z',
        periodEnd: '2026-02-01T00:00:00.000Z',
      }
    );
    expect(byContract.lines).toEqual([]);
    expect(byContract.queryMode).toBe('period');

    const byPool = await ceStubMarketplace.readProfitabilityCostsByPool(
      fakeConn,
      'tenant-ce',
      {
        poolSubjectMappingId: 'pool-1',
        periodStart: '2026-01-01T00:00:00.000Z',
        periodEnd: '2026-02-01T00:00:00.000Z',
      }
    );
    expect(byPool.lines).toEqual([]);
    expect(byPool.poolResiduals).toEqual([]);
    expect(byPool.reviewFlags).toEqual([]);
  });
});
