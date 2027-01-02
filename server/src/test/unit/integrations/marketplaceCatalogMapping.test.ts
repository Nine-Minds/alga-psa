import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MarketplaceMappingError,
  assertHalfOpenInterval,
  assertIsoCurrencyCode,
  decimal6ToScaledBigInt,
  evaluateCandidateMatchesPure,
  normalizeNumeric20_6,
  resolveCostCandidatesPure,
  scaledBigIntToDecimal6,
  stripCitusShardSuffix,
  type MarketplaceOfferCostCandidate,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';

function makeCostEntry(
  overrides: Partial<MarketplaceOfferCostCandidate> = {}
): MarketplaceOfferCostCandidate {
  return {
    cost_entry_id: '00000000-0000-4000-8000-000000000101',
    supplier_offer_id: '00000000-0000-4000-8000-000000000201',
    source_kind: 'provider_api',
    finality: 'estimated',
    entry_kind: 'unit_cost',
    unit: 'seat_month',
    currency_code: 'USD',
    unit_cost: '80.125000',
    quantity: null,
    total_amount: null,
    effective_start: '2026-11-01T00:00:00.000Z',
    effective_end: '2026-12-01T00:00:00.000Z',
    effective_date_basis: 'source_effective',
    observed_at: '2026-11-01T01:00:00.000Z',
    statement_period_start: null,
    statement_period_end: null,
    obligation_key: null,
    source_evidence_ref: 'api:page-1:row-1',
    source_revision: 'rev-1',
    content_fingerprint: 'fp-1',
    attributed_by: null,
    attribution_note: null,
    status: 'active',
    created_at: '2026-11-01T01:00:00.000Z',
    ...overrides,
  };
}

describe('Marketplace catalog mapping contracts & validation (S4)', () => {
  it('enforces explicit ISO-4217 currency codes without defaulting', () => {
    expect(assertIsoCurrencyCode('USD')).toBe('USD');
    expect(assertIsoCurrencyCode('EUR')).toBe('EUR');
    expect(assertIsoCurrencyCode('GBP')).toBe('GBP');

    for (const invalid of ['', 'usd', 'US', 'USDD', '123', null, undefined]) {
      expect(() => assertIsoCurrencyCode(invalid)).toThrowError(MarketplaceMappingError);
      try {
        assertIsoCurrencyCode(invalid);
      } catch (error) {
        expect((error as MarketplaceMappingError).code).toBe('invalid_currency');
      }
    }
  });

  it('preserves full numeric(20, 6) decimal precision and refuses silent rounding', () => {
    expect(normalizeNumeric20_6('80', 'unitCost')).toBe('80.000000');
    expect(normalizeNumeric20_6('84.125', 'unitCost')).toBe('84.125000');
    expect(normalizeNumeric20_6('0.000125', 'unitCost')).toBe('0.000125');
    expect(normalizeNumeric20_6('00042.5', 'unitCost')).toBe('42.500000');
    expect(normalizeNumeric20_6('-0.000000', 'unitCost')).toBe('0.000000');
    expect(
      normalizeNumeric20_6('-12.345678', 'totalAmount', { allowNegative: true })
    ).toBe('-12.345678');

    // Refuse >6 fractional digits (never round at storage/ingestion).
    expect(() => normalizeNumeric20_6('84.1234567', 'unitCost')).toThrowError(
      MarketplaceMappingError
    );
    // Refuse negative unit costs when allowNegative is false.
    expect(() => normalizeNumeric20_6('-1.00', 'unitCost')).toThrowError(
      MarketplaceMappingError
    );
    // Refuse scientific notation / malformed strings.
    expect(() => normalizeNumeric20_6('1e-4', 'unitCost')).toThrowError(
      MarketplaceMappingError
    );
    expect(() => normalizeNumeric20_6('NaN', 'unitCost')).toThrowError(
      MarketplaceMappingError
    );

    // Lossless scaled BigInt arithmetic avoids IEEE-754 float drift.
    const sum =
      decimal6ToScaledBigInt('0.100000') +
      decimal6ToScaledBigInt('0.200000') +
      decimal6ToScaledBigInt('84.125001');
    expect(scaledBigIntToDecimal6(sum)).toBe('84.425001');
  });

  it('validates half-open effective intervals and strips Citus shard suffixes', () => {
    const valid = assertHalfOpenInterval(
      '2026-11-01T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z'
    );
    expect(valid.startIso).toBe('2026-11-01T00:00:00.000Z');
    expect(valid.endIso).toBe('2026-12-01T00:00:00.000Z');

    expect(() =>
      assertHalfOpenInterval('2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
    ).toThrowError(MarketplaceMappingError);
    expect(() =>
      assertHalfOpenInterval('2026-12-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')
    ).toThrowError(MarketplaceMappingError);

    expect(stripCitusShardSuffix('marketplace_offer_costs_replay_ux_107581')).toBe(
      'marketplace_offer_costs_replay_ux'
    );
    expect(stripCitusShardSuffix('marketplace_offer_costs_replay_ux')).toBe(
      'marketplace_offer_costs_replay_ux'
    );
  });

  it('resolves as-of effective costs, enforces explicit source-of-authority policy, and prevents estimated/final double-counting', () => {
    const novApi = makeCostEntry({
      cost_entry_id: '00000000-0000-4000-8000-000000000001',
      unit_cost: '80.125000',
      effective_start: '2026-11-01T00:00:00.000Z',
      effective_end: '2026-12-01T00:00:00.000Z',
    });
    const decApi = makeCostEntry({
      cost_entry_id: '00000000-0000-4000-8000-000000000002',
      unit_cost: '84.375500',
      effective_start: '2026-12-01T00:00:00.000Z',
      effective_end: null,
      observed_at: '2026-12-01T01:00:00.000Z',
    });
    const decCsv = makeCostEntry({
      cost_entry_id: '00000000-0000-4000-8000-000000000003',
      source_kind: 'csv_import',
      unit_cost: '83.500000',
      effective_start: '2026-12-01T00:00:00.000Z',
      effective_end: null,
      observed_at: '2026-12-02T01:00:00.000Z',
    });
    const decSuperseded = makeCostEntry({
      cost_entry_id: '00000000-0000-4000-8000-000000000004',
      unit_cost: '99.999999',
      effective_start: '2026-12-01T00:00:00.000Z',
      effective_end: null,
      status: 'superseded',
    });

    // Historical as-of lookup hits Nov rate strictly within [Nov 1, Dec 1).
    const novResult = resolveCostCandidatesPure([novApi, decApi, decCsv, decSuperseded], {
      asOf: '2026-11-15T12:00:00.000Z',
    });
    expect(novResult.status).toBe('resolved');
    expect(novResult.effectiveCost?.unit_cost).toBe('80.125000');

    // Half-open boundary: at exact Dec 1 start, Nov rate no longer applies;
    // both API and CSV apply -> requires explicit authority policy!
    const conflictResult = resolveCostCandidatesPure([novApi, decApi, decCsv, decSuperseded], {
      asOf: '2026-12-01T00:00:00.000Z',
      costAuthorityPolicy: null,
    });
    expect(conflictResult.status).toBe('authority_conflict');
    expect(conflictResult.effectiveCost).toBeNull();
    expect(conflictResult.competingSources).toEqual(['csv_import', 'provider_api']);
    expect(conflictResult.candidates).toHaveLength(2);

    // Explicit provider_api policy resolves API and preserves CSV in alternateEntries.
    const apiGoverned = resolveCostCandidatesPure([novApi, decApi, decCsv], {
      asOf: '2026-12-15T00:00:00.000Z',
      costAuthorityPolicy: 'provider_api',
    });
    expect(apiGoverned.status).toBe('resolved');
    expect(apiGoverned.effectiveCost?.cost_entry_id).toBe(decApi.cost_entry_id);
    expect(apiGoverned.governingSource).toBe('provider_api');
    expect(apiGoverned.alternateEntries.map((e) => e.source_kind)).toEqual(['csv_import']);

    // Explicit csv_import policy resolves CSV and preserves API in alternateEntries.
    const csvGoverned = resolveCostCandidatesPure([novApi, decApi, decCsv], {
      asOf: '2026-12-15T00:00:00.000Z',
      costAuthorityPolicy: 'csv_import',
    });
    expect(csvGoverned.status).toBe('resolved');
    expect(csvGoverned.effectiveCost?.cost_entry_id).toBe(decCsv.cost_entry_id);
    expect(csvGoverned.governingSource).toBe('csv_import');
    expect(csvGoverned.alternateEntries.map((e) => e.source_kind)).toEqual(['provider_api']);

    // Final statement supersedes estimated offer costs without double-counting.
    const decFinalStatement = makeCostEntry({
      cost_entry_id: '00000000-0000-4000-8000-000000000005',
      source_kind: 'statement',
      finality: 'final',
      entry_kind: 'statement_charge',
      unit_cost: '84.500000',
      quantity: '40.000000',
      total_amount: '3380.000000',
      effective_start: '2026-12-01T00:00:00.000Z',
      effective_end: '2027-01-01T00:00:00.000Z',
      statement_period_start: '2026-12-01T00:00:00.000Z',
      statement_period_end: '2027-01-01T00:00:00.000Z',
      obligation_key: 'sub-1:2026-12',
    });
    const finalResult = resolveCostCandidatesPure([decApi, decCsv, decFinalStatement], {
      asOf: '2026-12-15T00:00:00.000Z',
      costAuthorityPolicy: 'provider_api',
      preferFinalOverEstimated: true,
    });
    expect(finalResult.status).toBe('resolved');
    expect(finalResult.effectiveCost?.cost_entry_id).toBe(decFinalStatement.cost_entry_id);
    expect(finalResult.governingSource).toBe('statement');
    expect(finalResult.coveredEstimatedEntries).toHaveLength(2);

    // Monotonicity: a standalone final statement (no estimated entries for that period)
    // still resolves when costAuthorityPolicy is 'provider_api' and preferFinalOverEstimated is true.
    const standaloneFinalResult = resolveCostCandidatesPure([decFinalStatement], {
      asOf: '2026-12-15T00:00:00.000Z',
      costAuthorityPolicy: 'provider_api',
      preferFinalOverEstimated: true,
    });
    expect(standaloneFinalResult.status).toBe('resolved');
    expect(standaloneFinalResult.effectiveCost?.cost_entry_id).toBe(
      decFinalStatement.cost_entry_id
    );
    expect(standaloneFinalResult.governingSource).toBe('statement');
    expect(standaloneFinalResult.coveredEstimatedEntries).toHaveLength(0);

    // Strict policy mode (preferFinalOverEstimated: false) still enforces costAuthorityPolicy.
    const strictPolicyWithoutApi = resolveCostCandidatesPure([decFinalStatement], {
      asOf: '2026-12-15T00:00:00.000Z',
      costAuthorityPolicy: 'provider_api',
      preferFinalOverEstimated: false,
    });
    expect(strictPolicyWithoutApi.status).toBe('missing');

    // A non-statement final entry from a non-authoritative source (e.g. csv_import)
    // does NOT override an explicit provider_api authority policy.
    const finalCsvOnly = makeCostEntry({
      cost_entry_id: '00000000-0000-4000-8000-000000000007',
      source_kind: 'csv_import',
      finality: 'final',
      unit_cost: '82.000000',
      effective_start: '2026-12-01T00:00:00.000Z',
      effective_end: null,
    });
    const nonAuthFinalCsv = resolveCostCandidatesPure([finalCsvOnly], {
      asOf: '2026-12-15T00:00:00.000Z',
      costAuthorityPolicy: 'provider_api',
      preferFinalOverEstimated: true,
    });
    expect(nonAuthFinalCsv.status).toBe('missing');

    // Mixed currencies without currency filter produce explicit currency_conflict (no FX).
    const decEur = makeCostEntry({
      cost_entry_id: '00000000-0000-4000-8000-000000000006',
      currency_code: 'EUR',
      unit_cost: '78.000000',
      effective_start: '2026-12-01T00:00:00.000Z',
      effective_end: null,
    });
    const currencyConflict = resolveCostCandidatesPure([decApi, decEur], {
      asOf: '2026-12-15T00:00:00.000Z',
    });
    expect(currencyConflict.status).toBe('currency_conflict');
    expect(currencyConflict.competingCurrencies).toEqual(['EUR', 'USD']);
  });

  it('classifies auto-match outcomes into unmapped (0), mapped (1), and ambiguous (>1)', () => {
    expect(evaluateCandidateMatchesPure([])).toEqual({
      outcome: 'unmapped',
      matchedTargetId: null,
      candidates: [],
    });

    const single = evaluateCandidateMatchesPure([
      {
        targetId: '00000000-0000-4000-8000-000000000010',
        targetKind: 'product',
        label: 'M365 Business Premium',
        matchedOn: 'sku',
      },
      // Duplicate targetId collapses to a single match.
      {
        targetId: '00000000-0000-4000-8000-000000000010',
        targetKind: 'product',
        label: 'M365 Business Premium',
        matchedOn: 'service_name',
      },
    ]);
    expect(single.outcome).toBe('mapped');
    expect(single.matchedTargetId).toBe('00000000-0000-4000-8000-000000000010');

    const ambiguous = evaluateCandidateMatchesPure([
      {
        targetId: '00000000-0000-4000-8000-000000000020',
        targetKind: 'product',
        label: 'M365 Business Premium (Monthly)',
        matchedOn: 'service_name',
      },
      {
        targetId: '00000000-0000-4000-8000-000000000010',
        targetKind: 'product',
        label: 'M365 Business Premium (Annual)',
        matchedOn: 'service_name',
      },
    ]);
    expect(ambiguous.outcome).toBe('ambiguous');
    expect(ambiguous.matchedTargetId).toBeNull();
    expect(ambiguous.candidates.map((c) => c.targetId)).toEqual([
      '00000000-0000-4000-8000-000000000010',
      '00000000-0000-4000-8000-000000000020',
    ]);
  });
});

describe('Community Edition catalog mapping stub counterpart (S4)', () => {
  const dummyConn = {} as never;
  const tenant = '00000000-0000-4000-8000-000000000001';
  const id = '00000000-0000-4000-8000-000000000002';

  it('fails fast with edition_unavailable on mutating/storage calls and returns inert empty/null on reads', async () => {
    const expectEditionUnavailable = async (promiseOrFn: Promise<unknown> | (() => unknown)) => {
      try {
        if (typeof promiseOrFn === 'function') {
          promiseOrFn();
        } else {
          await promiseOrFn;
        }
        expect.unreachable('Expected CE stub to throw edition_unavailable');
      } catch (error) {
        expect(error).toBeInstanceOf(ceStubMarketplace.MarketplaceProviderRegistryError);
        expect((error as ceStubMarketplace.MarketplaceProviderRegistryError).code).toBe(
          'edition_unavailable'
        );
      }
    };

    await expectEditionUnavailable(() =>
      ceStubMarketplace.marketplaceCatalogTables(dummyConn, tenant)
    );
    await expectEditionUnavailable(
      ceStubMarketplace.upsertSupplierOffer(dummyConn, tenant, {
        offerKey: 'k1',
        offerName: 'Offer 1',
      })
    );
    await expectEditionUnavailable(
      ceStubMarketplace.recordSupplierOfferCost(dummyConn, tenant, {
        supplierOfferId: id,
        sourceKind: 'provider_api',
        finality: 'estimated',
        unit: 'seat_month',
        currencyCode: 'USD',
        unitCost: '10.000000',
        effectiveStart: '2026-12-01T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-12-01T00:00:00.000Z',
        sourceEvidenceRef: 'ref',
        contentFingerprint: 'fp',
      })
    );
    await expectEditionUnavailable(
      ceStubMarketplace.recordManualSupplierCost(dummyConn, tenant, {
        supplierOfferId: id,
        unit: 'seat_month',
        currencyCode: 'USD',
        unitCost: '10.000000',
        effectiveStart: '2026-12-01T00:00:00.000Z',
        attributedBy: 'ops',
        attributionNote: 'manual quote',
        sourceEvidenceRef: 'quote-1',
      })
    );
    await expectEditionUnavailable(
      ceStubMarketplace.resolveEffectiveOfferCost(dummyConn, tenant, {
        supplierOfferId: id,
      })
    );
    await expectEditionUnavailable(
      ceStubMarketplace.upsertAccountMapping(dummyConn, tenant, {
        connectionId: id,
        accountScope: 'acct-1',
        providerNamespace: 'ns',
        scopeKind: 'shared_pool',
      })
    );
    await expectEditionUnavailable(
      ceStubMarketplace.upsertSubscriptionMapping(dummyConn, tenant, {
        connectionId: id,
        externalIdentityId: id,
        serviceId: id,
      })
    );
    await expectEditionUnavailable(
      ceStubMarketplace.upsertPoolMapping(dummyConn, tenant, {
        connectionId: id,
        externalIdentityId: id,
        serviceId: id,
      })
    );
    await expectEditionUnavailable(
      ceStubMarketplace.resolveMappingReview(dummyConn, tenant, {
        reviewId: id,
        targetKind: 'product',
        targetId: id,
        resolvedBy: 'ops',
      })
    );
    await expectEditionUnavailable(
      ceStubMarketplace.replayRetainedObservationsForMappedSubject(dummyConn, tenant, {
        subjectKind: 'offer',
        mappingId: id,
      })
    );

    // Inert reads return null / empty arrays without touching DB.
    expect(await ceStubMarketplace.getSupplierOffer(dummyConn, tenant, id)).toBeNull();
    expect(await ceStubMarketplace.findSupplierOfferByKey(dummyConn, tenant, 'k1')).toBeNull();
    expect(
      await ceStubMarketplace.listSupplierOffersForProduct(dummyConn, tenant, id)
    ).toEqual([]);
    expect(
      await ceStubMarketplace.listOfferCostEntries(dummyConn, tenant, { supplierOfferId: id })
    ).toEqual([]);
    expect(
      await ceStubMarketplace.resolveEffectiveCostsForProduct(dummyConn, tenant, {
        serviceId: id,
      })
    ).toEqual([]);
    expect(
      await ceStubMarketplace.getAccountMapping(dummyConn, tenant, {
        connectionId: id,
        accountScope: 'acct-1',
        providerNamespace: 'ns',
      })
    ).toBeNull();
    expect(await ceStubMarketplace.listAccountMappings(dummyConn, tenant)).toEqual([]);
    expect(await ceStubMarketplace.getSubjectMapping(dummyConn, tenant, id, id)).toBeNull();
    expect(await ceStubMarketplace.listSubjectMappings(dummyConn, tenant)).toEqual([]);
    expect(await ceStubMarketplace.getMappingReview(dummyConn, tenant, id)).toBeNull();
    expect(await ceStubMarketplace.listMappingReviews(dummyConn, tenant)).toEqual([]);
  });

  it('imports nothing from ee/ in the new CE stub modules', () => {
    const stubDir = path.resolve(
      __dirname,
      '../../../../../packages/ee/src/lib/integrations/marketplace'
    );
    for (const file of ['catalogMappingContracts.ts', 'catalogMappingRepository.ts']) {
      const content = fs.readFileSync(path.join(stubDir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"](?:\.\.\/)*ee\//);
      expect(content).not.toMatch(/from\s+['"]@ee\//);
    }
  });
});
