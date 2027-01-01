import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MarketplacePricingError,
  computePricingDecisionFingerprint,
  computeSellPricePure,
  getPricingCurrencyFractionDigits,
  minorUnitsToDecimal6,
  normalizeCalendarDate,
  resolveEffectivePolicyVersionPure,
  resolvePricingPrecedencePure,
  resolveRepricingEffectiveDatePure,
  validateFixedUnitPrice,
  validateRateDecimalForMode,
  type PricingAssignmentCandidate,
  type PricingPolicyVersionCandidate,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';

function expectPricingError(
  fn: () => unknown,
  code: MarketplacePricingError['code']
): void {
  try {
    fn();
    expect.unreachable(`Expected MarketplacePricingError(${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(MarketplacePricingError);
    expect((error as MarketplacePricingError).code).toBe(code);
  }
}

function makeAssignment(
  overrides: Partial<PricingAssignmentCandidate>
): PricingAssignmentCandidate {
  return {
    assignment_id: '00000000-0000-4000-8000-000000000010',
    scope_kind: 'product',
    service_id: '00000000-0000-4000-8000-000000000100',
    client_contract_id: null,
    contract_line_id: null,
    config_id: null,
    pricing_override_mode: 'policy',
    policy_id: '00000000-0000-4000-8000-000000000200',
    fixed_unit_price: null,
    fixed_unit_rate_minor_units: null,
    fixed_currency_code: null,
    fixed_unit_of_measure: null,
    supplier_offer_id: null,
    cost_authority_policy: null,
    repricing_timing_override: null,
    effective_start: '2026-01-01T00:00:00.000Z',
    effective_end: null,
    status: 'active',
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('Marketplace pricing policy pure math (F015, T006)', () => {
  it('computes exact T006 markup and target gross margin sell prices for $80 -> $84 at 20%', () => {
    // 20% markup: $80 -> $96.00 (9600), $84 -> $100.80 (10080)
    const markup80 = computeSellPricePure({
      pricingMode: 'markup',
      rateDecimal: '0.20',
      unitCost: '80.000000',
      costCurrencyCode: 'USD',
      costUnitOfMeasure: 'seat_month',
    });
    expect(markup80).toEqual({
      pricingMode: 'markup',
      rateDecimal: '0.200000',
      unitCost: '80.000000',
      computedUnitPrice: '96.000000',
      sellUnitRateMinorUnits: 9600,
      currencyCode: 'USD',
      currencyFractionDigits: 2,
      unitOfMeasure: 'seat_month',
    });

    const markup84 = computeSellPricePure({
      pricingMode: 'markup',
      rateDecimal: '0.2',
      unitCost: '84',
      costCurrencyCode: 'USD',
      costUnitOfMeasure: 'seat_month',
    });
    expect(markup84.computedUnitPrice).toBe('100.800000');
    expect(markup84.sellUnitRateMinorUnits).toBe(10080);

    // 20% target margin: $80 -> $100.00 (10000), $84 -> $105.00 (10500)
    const margin80 = computeSellPricePure({
      pricingMode: 'target_margin',
      rateDecimal: '0.200000',
      unitCost: '80.00',
      costCurrencyCode: 'USD',
      costUnitOfMeasure: 'seat_month',
    });
    expect(margin80).toEqual({
      pricingMode: 'target_margin',
      rateDecimal: '0.200000',
      unitCost: '80.000000',
      computedUnitPrice: '100.000000',
      sellUnitRateMinorUnits: 10000,
      currencyCode: 'USD',
      currencyFractionDigits: 2,
      unitOfMeasure: 'seat_month',
    });

    const margin84 = computeSellPricePure({
      pricingMode: 'target_margin',
      rateDecimal: '0.20',
      unitCost: '84.000000',
      costCurrencyCode: 'USD',
      costUnitOfMeasure: 'seat_month',
    });
    expect(margin84.computedUnitPrice).toBe('105.000000');
    expect(margin84.sellUnitRateMinorUnits).toBe(10500);
  });

  it('preserves numeric(20, 6) fractional precision and handles 0% rates without IEEE-754 drift', () => {
    // Classic IEEE-754 trap: 0.1 + 0.2 or 19.99 * 1.15 -> exact BigInt math
    const exactMarkup = computeSellPricePure({
      pricingMode: 'markup',
      rateDecimal: '0.15',
      unitCost: '19.99',
      costCurrencyCode: 'USD',
    });
    // 19.99 * 1.15 = 22.9885 exact -> 2299 cents half-up
    expect(exactMarkup.computedUnitPrice).toBe('22.988500');
    expect(exactMarkup.sellUnitRateMinorUnits).toBe(2299);

    // 0% markup and 0% target margin return cost unchanged
    const zeroMarkup = computeSellPricePure({
      pricingMode: 'markup',
      rateDecimal: '0',
      unitCost: '80.125500',
      costCurrencyCode: 'USD',
    });
    expect(zeroMarkup.computedUnitPrice).toBe('80.125500');
    expect(zeroMarkup.sellUnitRateMinorUnits).toBe(8013);

    const zeroMargin = computeSellPricePure({
      pricingMode: 'target_margin',
      rateDecimal: '0.000000',
      unitCost: '80.125000',
      costCurrencyCode: 'USD',
    });
    expect(zeroMargin.computedUnitPrice).toBe('80.125000');
    expect(zeroMargin.sellUnitRateMinorUnits).toBe(8013);

    // Repeating rational target margin (10 / (1 - 0.3) = 14.2857142857...)
    const repeatingMargin = computeSellPricePure({
      pricingMode: 'target_margin',
      rateDecimal: '0.30',
      unitCost: '10.000000',
      costCurrencyCode: 'USD',
    });
    expect(repeatingMargin.computedUnitPrice).toBe('14.285714');
    expect(repeatingMargin.sellUnitRateMinorUnits).toBe(1429);

    // Boundary half-up rounding directly from exact rational (avoids double rounding):
    // 1.005 * 1.00 = 1.005000 -> 101 cents
    const halfUp = computeSellPricePure({
      pricingMode: 'markup',
      rateDecimal: '0',
      unitCost: '1.005000',
      costCurrencyCode: 'USD',
    });
    expect(halfUp.sellUnitRateMinorUnits).toBe(101);
  });

  it('rounds final sellUnitRateMinorUnits according to explicit ISO-4217 currency exponents (USD=2, JPY=0, BHD/KWD=3)', () => {
    expect(getPricingCurrencyFractionDigits('USD')).toBe(2);
    expect(getPricingCurrencyFractionDigits('JPY')).toBe(0);
    expect(getPricingCurrencyFractionDigits('BHD')).toBe(3);
    expect(getPricingCurrencyFractionDigits('KWD')).toBe(3);

    const jpy = computeSellPricePure({
      pricingMode: 'markup',
      rateDecimal: '0.15',
      unitCost: '1000.000000',
      costCurrencyCode: 'JPY',
    });
    expect(jpy.computedUnitPrice).toBe('1150.000000');
    expect(jpy.sellUnitRateMinorUnits).toBe(1150);
    expect(jpy.currencyFractionDigits).toBe(0);

    const jpyHalf = computeSellPricePure({
      pricingMode: 'markup',
      rateDecimal: '0.005',
      unitCost: '100',
      costCurrencyCode: 'JPY',
    });
    expect(jpyHalf.computedUnitPrice).toBe('100.500000');
    expect(jpyHalf.sellUnitRateMinorUnits).toBe(101);

    const bhd = computeSellPricePure({
      pricingMode: 'markup',
      rateDecimal: '0.20',
      unitCost: '80.125000',
      costCurrencyCode: 'BHD',
    });
    expect(bhd.computedUnitPrice).toBe('96.150000');
    expect(bhd.sellUnitRateMinorUnits).toBe(96150);
    expect(bhd.currencyFractionDigits).toBe(3);

    const kwd = computeSellPricePure({
      pricingMode: 'target_margin',
      rateDecimal: '0.20',
      unitCost: '10.000000',
      costCurrencyCode: 'KWD',
    });
    expect(kwd.computedUnitPrice).toBe('12.500000');
    expect(kwd.sellUnitRateMinorUnits).toBe(12500);
    expect(kwd.currencyFractionDigits).toBe(3);

    // Fixed rate validation respects currency exponent
    expect(validateFixedUnitPrice('95.50', 'USD').fixedUnitRateMinorUnits).toBe(9550);
    expect(validateFixedUnitPrice('95.500000', 'USD').fixedUnitRateMinorUnits).toBe(9550);
    expect(validateFixedUnitPrice('12000', 'JPY').fixedUnitRateMinorUnits).toBe(12000);
    expect(validateFixedUnitPrice('12.345', 'BHD').fixedUnitRateMinorUnits).toBe(12345);
    expect(minorUnitsToDecimal6(9600, 'USD')).toBe('96.000000');
    expect(minorUnitsToDecimal6(12000, 'JPY')).toBe('12000.000000');
    expect(minorUnitsToDecimal6(12345, 'BHD')).toBe('12.345000');

    expectPricingError(() => validateFixedUnitPrice('95.125', 'USD'), 'invalid_fixed_price');
    expectPricingError(() => validateFixedUnitPrice('100.5', 'JPY'), 'invalid_fixed_price');
  });

  it('rejects negative rates, target margin >= 100%, missing/invalid currency, currency mismatch, unit mismatch, and missing cost', () => {
    expectPricingError(() => validateRateDecimalForMode('markup', '-0.05'), 'invalid_rate');
    expectPricingError(
      () => validateRateDecimalForMode('target_margin', '-0.01'),
      'invalid_margin_rate'
    );
    expectPricingError(
      () => validateRateDecimalForMode('target_margin', '1'),
      'invalid_margin_rate'
    );
    expectPricingError(
      () => validateRateDecimalForMode('target_margin', '1.000000'),
      'invalid_margin_rate'
    );
    expectPricingError(
      () => validateRateDecimalForMode('target_margin', '1.25'),
      'invalid_margin_rate'
    );
    expectPricingError(
      () =>
        computeSellPricePure({
          pricingMode: 'target_margin',
          rateDecimal: '1.00',
          unitCost: '80',
          costCurrencyCode: 'USD',
        }),
      'invalid_margin_rate'
    );

    // Missing or invalid currency (never defaults)
    expectPricingError(
      () =>
        computeSellPricePure({
          pricingMode: 'markup',
          rateDecimal: '0.20',
          unitCost: '80',
          costCurrencyCode: null,
        }),
      'invalid_currency'
    );
    expectPricingError(
      () =>
        computeSellPricePure({
          pricingMode: 'markup',
          rateDecimal: '0.20',
          unitCost: '80',
          costCurrencyCode: 'usd',
        }),
      'invalid_currency'
    );

    // Currency mismatch (never infers FX)
    expectPricingError(
      () =>
        computeSellPricePure({
          pricingMode: 'markup',
          rateDecimal: '0.20',
          unitCost: '80',
          costCurrencyCode: 'EUR',
          policyCurrencyCode: 'USD',
        }),
      'currency_mismatch'
    );
    expectPricingError(
      () =>
        computeSellPricePure({
          pricingMode: 'markup',
          rateDecimal: '0.20',
          unitCost: '80',
          costCurrencyCode: 'USD',
          targetCurrencyCode: 'GBP',
        }),
      'currency_mismatch'
    );

    // Unit mismatch
    expectPricingError(
      () =>
        computeSellPricePure({
          pricingMode: 'markup',
          rateDecimal: '0.20',
          unitCost: '80',
          costCurrencyCode: 'USD',
          costUnitOfMeasure: 'gb_month',
          policyUnitOfMeasure: 'seat_month',
        }),
      'unit_mismatch'
    );
    expectPricingError(
      () =>
        computeSellPricePure({
          pricingMode: 'markup',
          rateDecimal: '0.20',
          unitCost: '80',
          costCurrencyCode: 'USD',
          costUnitOfMeasure: null,
          expectedUnitOfMeasure: 'seat_month',
        }),
      'unit_mismatch'
    );

    // Missing wholesale cost for markup/target_margin
    expectPricingError(
      () =>
        computeSellPricePure({
          pricingMode: 'markup',
          rateDecimal: '0.20',
          unitCost: null,
          costCurrencyCode: 'USD',
        }),
      'missing_cost'
    );
  });
});

describe('Marketplace pricing policy precedence & version resolution (F016)', () => {
  const serviceId = '00000000-0000-4000-8000-000000000100';
  const clientContractA = '00000000-0000-4000-8000-000000000301';
  const clientContractB = '00000000-0000-4000-8000-000000000302';
  const sharedLineId = '00000000-0000-4000-8000-000000000401';
  const configId = '00000000-0000-4000-8000-000000000501';

  it('enforces strict precedence: contract_item_fixed > contract_item_override > product_policy > catalog_default, independent of quantity policy', () => {
    const productAssignment = makeAssignment({
      assignment_id: '00000000-0000-4000-8000-000000000001',
      scope_kind: 'product',
      service_id: serviceId,
      pricing_override_mode: 'policy',
      policy_id: '00000000-0000-4000-8000-000000000201',
    });
    const contractPolicyOverride = makeAssignment({
      assignment_id: '00000000-0000-4000-8000-000000000002',
      scope_kind: 'contract_item',
      service_id: serviceId,
      client_contract_id: clientContractA,
      contract_line_id: sharedLineId,
      pricing_override_mode: 'policy',
      policy_id: '00000000-0000-4000-8000-000000000202',
    });
    const contractFixedOverride = makeAssignment({
      assignment_id: '00000000-0000-4000-8000-000000000003',
      scope_kind: 'contract_item',
      service_id: serviceId,
      client_contract_id: clientContractA,
      contract_line_id: sharedLineId,
      config_id: configId,
      pricing_override_mode: 'fixed_rate',
      policy_id: null,
      fixed_unit_price: '92.000000',
      fixed_unit_rate_minor_units: 9200,
      fixed_currency_code: 'USD',
    });

    const asOf = '2026-11-15T00:00:00.000Z';

    // Level 4: catalog_default when no assignments exist
    expect(
      resolvePricingPrecedencePure({
        scopeKind: 'contract_item',
        serviceId,
        clientContractId: clientContractA,
        contractLineId: sharedLineId,
        configId,
        asOf,
        assignments: [],
      })
    ).toEqual({
      precedenceSource: 'catalog_default',
      winningAssignment: null,
      inheritedProductAssignment: null,
    });

    // Level 3: product_policy inherited by clientContractB (clientContractA overrides do NOT leak across clients even on the same shared contract_line_id!)
    const clientBRes = resolvePricingPrecedencePure({
      scopeKind: 'contract_item',
      serviceId,
      clientContractId: clientContractB,
      contractLineId: sharedLineId,
      asOf,
      assignments: [productAssignment, contractPolicyOverride, contractFixedOverride],
    });
    expect(clientBRes.precedenceSource).toBe('product_policy');
    expect(clientBRes.winningAssignment?.assignment_id).toBe(productAssignment.assignment_id);

    // Level 2: contract_item_override beats product_policy
    const overrideRes = resolvePricingPrecedencePure({
      scopeKind: 'contract_item',
      serviceId,
      clientContractId: clientContractA,
      contractLineId: sharedLineId,
      asOf,
      assignments: [productAssignment, contractPolicyOverride],
    });
    expect(overrideRes.precedenceSource).toBe('contract_item_override');
    expect(overrideRes.winningAssignment?.assignment_id).toBe(
      contractPolicyOverride.assignment_id
    );
    expect(overrideRes.inheritedProductAssignment?.assignment_id).toBe(
      productAssignment.assignment_id
    );

    // Level 1: contract_item_fixed beats contract_item_override and product_policy
    const quantityModes = [
      undefined,
      null,
      { quantityAuthority: 'cost_only' },
      { quantityAuthority: 'contracted' },
      { quantityAuthority: 'procured' },
      { quantityAuthority: 'assigned', quantityBasis: 'shared_pool' },
    ] as const;

    for (const quantityPolicyContext of quantityModes) {
      const fixedRes = resolvePricingPrecedencePure({
        scopeKind: 'contract_item',
        serviceId,
        clientContractId: clientContractA,
        contractLineId: sharedLineId,
        configId,
        asOf,
        assignments: [productAssignment, contractPolicyOverride, contractFixedOverride],
        quantityPolicyContext,
      });
      expect(fixedRes.precedenceSource).toBe('contract_item_fixed');
      expect(fixedRes.winningAssignment?.assignment_id).toBe(
        contractFixedOverride.assignment_id
      );
    }
  });

  it('resolves append-only effective policy versions by [effective_start, effective_end) and highest version_number', () => {
    const v1: PricingPolicyVersionCandidate = {
      policy_version_id: 'v1',
      policy_id: 'p1',
      version_number: 1,
      pricing_mode: 'markup',
      rate_decimal: '0.200000',
      fixed_unit_price: null,
      fixed_unit_rate_minor_units: null,
      currency_code: 'USD',
      unit_of_measure: 'seat_month',
      cost_authority_policy: null,
      repricing_timing: 'next_service_period_boundary',
      auto_apply: false,
      effective_start: '2026-10-01T00:00:00.000Z',
      effective_end: null,
    };
    const v2: PricingPolicyVersionCandidate = {
      ...v1,
      policy_version_id: 'v2',
      version_number: 2,
      rate_decimal: '0.250000',
      effective_start: '2026-12-01T00:00:00.000Z',
    };
    const v3: PricingPolicyVersionCandidate = {
      ...v2,
      policy_version_id: 'v3',
      version_number: 3,
      rate_decimal: '0.300000',
      effective_start: '2026-12-01T00:00:00.000Z',
    };

    expect(resolveEffectivePolicyVersionPure([v1, v2, v3], '2026-09-30T23:59:59.000Z')).toBeNull();
    expect(resolveEffectivePolicyVersionPure([v1, v2, v3], '2026-11-15T00:00:00.000Z')?.policy_version_id).toBe('v1');
    expect(resolveEffectivePolicyVersionPure([v1, v2, v3], '2026-12-01T00:00:00.000Z')?.policy_version_id).toBe('v3');
  });
});

describe('Marketplace effective-date timing resolution & fingerprint determinism (F018)', () => {
  it('resolves next_service_period_boundary on a 27th–26th cycle without silent backdating', () => {
    const cycle27 = {
      billingCycle: 'monthly' as const,
      billingAnchor: { dayOfMonth: 27 },
    };

    // Mid-period cost change on Nov 12 -> next boundary Nov 27
    const midPeriod = resolveRepricingEffectiveDatePure({
      repricingTiming: 'next_service_period_boundary',
      costEffectiveAt: '2026-11-12T00:00:00.000Z',
      asOf: '2026-11-12T10:00:00.000Z',
      schedule: cycle27,
    });
    expect(midPeriod.resolvedEffectiveDate).toBe('2026-11-27');
    expect(midPeriod.basis).toBe('billing_cycle_anchor_boundary');

    // Late-arriving Oct 1 cost evaluated on Nov 12 -> MUST NOT backdate to Oct 27; picks Nov 27
    const lateCost = resolveRepricingEffectiveDatePure({
      repricingTiming: 'next_service_period_boundary',
      costEffectiveAt: '2026-10-01T00:00:00.000Z',
      asOf: '2026-11-12T10:00:00.000Z',
      schedule: cycle27,
    });
    expect(lateCost.resolvedEffectiveDate).toBe('2026-11-27');
    expect(lateCost.floorDate).toBe('2026-11-12');

    // Future-announced Dec 1 cost evaluated on Nov 12 -> picks Dec 27 (not Nov 27)
    const futureCost = resolveRepricingEffectiveDatePure({
      repricingTiming: 'next_service_period_boundary',
      costEffectiveAt: '2026-12-01T00:00:00.000Z',
      asOf: '2026-11-12T10:00:00.000Z',
      schedule: cycle27,
    });
    expect(futureCost.resolvedEffectiveDate).toBe('2026-12-27');

    // Evaluating on Nov 28 (after Nov 27 started) for Nov 27 cost -> picks Dec 27 (no backdating)
    const afterStart = resolveRepricingEffectiveDatePure({
      repricingTiming: 'next_service_period_boundary',
      costEffectiveAt: '2026-11-27T00:00:00.000Z',
      asOf: '2026-11-28T00:00:00.000Z',
      schedule: cycle27,
    });
    expect(afterStart.resolvedEffectiveDate).toBe('2026-12-27');

    // Explicit earliestEligibleBoundary (e.g. Nov 27 period already locked) -> Dec 27
    const lockedPeriod = resolveRepricingEffectiveDatePure({
      repricingTiming: 'next_service_period_boundary',
      costEffectiveAt: '2026-11-12T00:00:00.000Z',
      asOf: '2026-11-12T00:00:00.000Z',
      schedule: {
        ...cycle27,
        earliestEligibleBoundary: '2026-12-01',
      },
    });
    expect(lockedPeriod.resolvedEffectiveDate).toBe('2026-12-27');

    // Explicit servicePeriodBoundaries list
    const explicit = resolveRepricingEffectiveDatePure({
      repricingTiming: 'next_service_period_boundary',
      costEffectiveAt: '2026-11-12T00:00:00.000Z',
      asOf: '2026-11-12T00:00:00.000Z',
      schedule: {
        servicePeriodBoundaries: ['2026-10-27', '2026-11-27', '2026-12-27'],
      },
    });
    expect(explicit.resolvedEffectiveDate).toBe('2026-11-27');
    expect(explicit.basis).toBe('explicit_service_period_boundary');

    // Reject invalid calendar dates
    expectPricingError(() => normalizeCalendarDate('2026-02-30', 'date'), 'invalid_date');
  });

  it('defers renewal_only repricing to the next eligible renewal date and rejects missing/past renewals', () => {
    const deferred = resolveRepricingEffectiveDatePure({
      repricingTiming: 'renewal_only',
      costEffectiveAt: '2026-11-12T00:00:00.000Z',
      asOf: '2026-11-12T00:00:00.000Z',
      schedule: {
        billingCycle: 'monthly',
        billingAnchor: { dayOfMonth: 27 },
        renewalDate: '2027-06-01',
      },
    });
    expect(deferred.resolvedEffectiveDate).toBe('2027-06-01');
    expect(deferred.basis).toBe('explicit_renewal_date');

    expectPricingError(
      () =>
        resolveRepricingEffectiveDatePure({
          repricingTiming: 'renewal_only',
          costEffectiveAt: '2026-11-12T00:00:00.000Z',
          asOf: '2026-11-12T00:00:00.000Z',
          schedule: {
            billingCycle: 'monthly',
            billingAnchor: { dayOfMonth: 27 },
          },
        }),
      'missing_renewal_date'
    );

    expectPricingError(
      () =>
        resolveRepricingEffectiveDatePure({
          repricingTiming: 'renewal_only',
          costEffectiveAt: '2026-11-12T00:00:00.000Z',
          asOf: '2026-11-12T00:00:00.000Z',
          schedule: {
            renewalDate: '2026-10-01',
          },
        }),
      'missing_renewal_date'
    );
  });

  it('produces identical decision fingerprints for identical observations and distinct fingerprints when any input changes', () => {
    const baseInput = {
      tenant: '00000000-0000-4000-8000-000000000001',
      scopeKind: 'product' as const,
      serviceId: '00000000-0000-4000-8000-000000000100',
      clientContractId: null,
      contractLineId: null,
      configId: null,
      assignmentId: '00000000-0000-4000-8000-000000000010',
      policyId: '00000000-0000-4000-8000-000000000200',
      policyVersionId: '00000000-0000-4000-8000-000000000201',
      policyVersionNumber: 1,
      precedenceSource: 'product_policy' as const,
      pricingMode: 'markup' as const,
      rateDecimal: '0.200000',
      repricingTiming: 'next_service_period_boundary' as const,
      resolvedEffectiveDate: '2026-11-27',
      supplierOfferId: '00000000-0000-4000-8000-000000000300',
      costEntryId: '00000000-0000-4000-8000-000000000400',
      costSourceKind: 'provider_api' as const,
      costFinality: 'estimated' as const,
      costContentFingerprint: 'fp-cost-80',
      unitCost: '80.000000',
      unitOfMeasure: 'seat_month',
      currencyCode: 'USD',
      computedUnitPrice: '96.000000',
      sellUnitRateMinorUnits: 9600,
      currencyFractionDigits: 2,
    };

    const fp1 = computePricingDecisionFingerprint(baseInput);
    const fp2 = computePricingDecisionFingerprint({ ...baseInput });
    expect(fp1).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);

    const fpDifferentCost = computePricingDecisionFingerprint({
      ...baseInput,
      unitCost: '84.000000',
      computedUnitPrice: '100.800000',
      sellUnitRateMinorUnits: 10080,
    });
    expect(fpDifferentCost).not.toBe(fp1);

    const fpDifferentVersion = computePricingDecisionFingerprint({
      ...baseInput,
      policyVersionNumber: 2,
    });
    expect(fpDifferentVersion).not.toBe(fp1);
  });
});

describe('Community Edition marketplace pricing policy stubs', () => {
  it('refuses pricing evaluation and writes with edition_unavailable while returning inert read values', async () => {
    expect(() =>
      ceStubMarketplace.computeSellPricePure({
        pricingMode: 'markup',
        rateDecimal: '0.20',
        unitCost: '80',
        costCurrencyCode: 'USD',
      })
    ).toThrowError(ceStubMarketplace.MarketplacePricingError);

    try {
      ceStubMarketplace.computeSellPricePure({
        pricingMode: 'markup',
        rateDecimal: '0.20',
        unitCost: '80',
        costCurrencyCode: 'USD',
      });
      expect.unreachable('Expected CE stub to throw');
    } catch (error) {
      expect((error as ceStubMarketplace.MarketplacePricingError).code).toBe(
        'edition_unavailable'
      );
    }

    expect(
      ceStubMarketplace.resolvePricingPrecedencePure({
        scopeKind: 'product',
        serviceId: '00000000-0000-4000-8000-000000000100',
        asOf: '2026-11-15T00:00:00.000Z',
        assignments: [],
      })
    ).toEqual({
      precedenceSource: 'catalog_default',
      winningAssignment: null,
      inheritedProductAssignment: null,
    });

    await expect(
      ceStubMarketplace.createPricingPolicy(
        {} as never,
        '00000000-0000-4000-8000-000000000001',
        { policyKey: 'k', policyName: 'Name' }
      )
    ).rejects.toMatchObject({
      name: 'MarketplacePricingError',
      code: 'edition_unavailable',
    });

    await expect(
      ceStubMarketplace.evaluateMarketplacePricing(
        {} as never,
        '00000000-0000-4000-8000-000000000001',
        {
          scopeKind: 'product',
          serviceId: '00000000-0000-4000-8000-000000000100',
          schedule: { billingCycle: 'monthly' },
        }
      )
    ).rejects.toMatchObject({
      name: 'MarketplacePricingError',
      code: 'edition_unavailable',
    });

    await expect(
      ceStubMarketplace.persistEvaluatedMarketplacePricingDecision(
        {} as never,
        '00000000-0000-4000-8000-000000000001',
        {
          scopeKind: 'product',
          serviceId: '00000000-0000-4000-8000-000000000100',
          asOf: '2026-06-15T00:00:00.000Z',
          evaluation: {} as never,
        }
      )
    ).rejects.toMatchObject({
      name: 'MarketplacePricingError',
      code: 'edition_unavailable',
    });

    expect(
      await ceStubMarketplace.getPricingPolicy(
        {} as never,
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000200'
      )
    ).toBeNull();
    expect(
      await ceStubMarketplace.listPricingPolicies(
        {} as never,
        '00000000-0000-4000-8000-000000000001'
      )
    ).toEqual([]);
    expect(
      await ceStubMarketplace.listPricingDecisions(
        {} as never,
        '00000000-0000-4000-8000-000000000001'
      )
    ).toEqual([]);
    expect(
      await ceStubMarketplace.resolveEffectivePricingAssignment(
        {} as never,
        '00000000-0000-4000-8000-000000000001',
        {
          scopeKind: 'product',
          serviceId: '00000000-0000-4000-8000-000000000100',
        }
      )
    ).toEqual({
      precedenceSource: 'catalog_default',
      assignment: null,
      inheritedProductAssignment: null,
      policy: null,
      policyVersion: null,
    });
  });

  it('imports nothing from ee/ in pricingPolicy CE stubs', () => {
    const stubDir = path.resolve(
      __dirname,
      '../../../../../packages/ee/src/lib/integrations/marketplace'
    );
    for (const file of ['pricingPolicyContracts.ts', 'pricingPolicyRepository.ts']) {
      const content = fs.readFileSync(path.join(stubDir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"](?:\.\.\/)*ee\//);
      expect(content).not.toMatch(/from\s+['"]@ee\//);
    }
  });

  it('resolves @ee/lib/integrations/marketplace through vite.marketplace-conformance.config.mjs and evaluates anchored repricing dates', async () => {
    const { createServer } = await import('vite');
    const { ViteNodeServer } = await import('vite-node/server');
    const { ViteNodeRunner } = await import('vite-node/client');
    const repoRoot = path.resolve(__dirname, '../../../../..');
    const conformanceConfigPath = path.join(
      repoRoot,
      'ee/scripts/vite.marketplace-conformance.config.mjs'
    );

    const viteServer = await createServer({
      configFile: conformanceConfigPath,
      root: repoRoot,
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, hmr: false },
      logLevel: 'silent',
    });

    try {
      await viteServer.pluginContainer.buildStart({});
      const node = new ViteNodeServer(viteServer);
      const runner = new ViteNodeRunner({
        root: viteServer.config.root,
        base: viteServer.config.base,
        fetchModule: (id) => node.fetchModule(id),
        resolveId: (id, importer) => node.resolveId(id, importer),
      });

      const marketplace = (await runner.executeId(
        '@ee/lib/integrations/marketplace'
      )) as typeof import('@ee/lib/integrations/marketplace');

      const timing = marketplace.resolveRepricingEffectiveDatePure({
        repricingTiming: 'next_service_period_boundary',
        costEffectiveAt: '2026-11-12T00:00:00.000Z',
        asOf: '2026-11-12T10:00:00.000Z',
        schedule: { billingCycle: 'monthly', billingAnchor: { dayOfMonth: 27 } },
      });
      expect(timing.resolvedEffectiveDate).toBe('2026-11-27');
      expect(timing.basis).toBe('billing_cycle_anchor_boundary');
    } finally {
      await viteServer.close();
    }
  }, 120_000);
});
