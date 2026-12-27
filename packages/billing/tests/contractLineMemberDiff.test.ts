import { describe, expect, it } from 'vitest';
import { planExistingMemberWrite } from '../src/lib/billing/contractLineMemberDiff';
import {
  parseProductRateInput,
  rateInputValue,
  resolveInitialRecurringProductRate,
} from '../src/lib/billing/contractLineRateInput';

describe('planExistingMemberWrite for Fixed members', () => {
  const baseCurrent = (baseRate: number | null, customRate: number | null = null) => ({
    baseConfig: { quantity: 3, custom_rate: customRate },
    typeConfig: { pricing_basis: 'unit', base_rate: baseRate },
  });

  const storedUnit = {
    pricing_basis: 'unit',
    base_rate_basis: null as 'per_unit' | 'share' | null,
  };

  it('returns null (no-op) when rate remains null (catalog-priced)', () => {
    const plan = planExistingMemberWrite({
      configurationType: 'Fixed',
      member: { config_id: 'cfg-1', service_id: 'svc-1', quantity: 3, custom_rate: null, base_rate: null },
      current: baseCurrent(null, null),
      storedFixed: storedUnit,
    });
    expect(plan).toBeNull();
  });

  it('plans { base_rate: 4500, base_rate_basis: "per_unit" } when changing null -> 4500', () => {
    const plan = planExistingMemberWrite({
      configurationType: 'Fixed',
      member: { config_id: 'cfg-1', service_id: 'svc-1', quantity: 3, custom_rate: 4500, base_rate: 4500 },
      current: baseCurrent(null, null),
      storedFixed: storedUnit,
    });
    expect(plan).toEqual({
      base: { custom_rate: 4500 },
      type: { base_rate: 4500, base_rate_basis: 'per_unit' },
    });
  });

  it('plans { base_rate: 0, base_rate_basis: "per_unit" } when changing null -> 0 (explicit zero override)', () => {
    const plan = planExistingMemberWrite({
      configurationType: 'Fixed',
      member: { config_id: 'cfg-1', service_id: 'svc-1', quantity: 3, custom_rate: 0, base_rate: 0 },
      current: baseCurrent(null, null),
      storedFixed: storedUnit,
    });
    expect(plan).toEqual({
      base: { custom_rate: 0 },
      type: { base_rate: 0, base_rate_basis: 'per_unit' },
    });
  });

  it('plans { base_rate: null, base_rate_basis: null } when clearing 4500 -> null (revert to catalog)', () => {
    const plan = planExistingMemberWrite({
      configurationType: 'Fixed',
      member: { config_id: 'cfg-1', service_id: 'svc-1', quantity: 3, custom_rate: null, base_rate: null },
      current: baseCurrent(4500, 4500),
      storedFixed: { pricing_basis: 'unit', base_rate_basis: 'per_unit' },
    });
    expect(plan).toEqual({
      base: { custom_rate: null },
      type: { base_rate: null, base_rate_basis: null },
    });
  });

  it('returns null (no-op) when explicit 0 override remains 0', () => {
    const plan = planExistingMemberWrite({
      configurationType: 'Fixed',
      member: { config_id: 'cfg-1', service_id: 'svc-1', quantity: 3, custom_rate: 0, base_rate: 0 },
      current: baseCurrent(0, 0),
      storedFixed: { pricing_basis: 'unit', base_rate_basis: 'per_unit' },
    });
    expect(plan).toBeNull();
  });
});

describe('planExistingMemberWrite for Hourly members', () => {
  it.each([
    { rate: null, expected: { base: { custom_rate: null }, type: { hourly_rate: null } } },
    { rate: 0, expected: { base: {}, type: { hourly_rate: 0 } } },
    { rate: undefined, expected: null },
  ])('distinguishes an hourly rate draft of $rate', ({ rate, expected }) => {
    expect(planExistingMemberWrite({
      configurationType: 'Hourly',
      member: { config_id: 'cfg-1', service_id: 'svc-1', hourly_rate: rate, custom_rate: 8500 },
      current: { baseConfig: { custom_rate: 8500 }, typeConfig: { hourly_rate: 9000 } },
    })).toEqual(expected);
  });
});

describe('rateInputValue', () => {
  it('returns empty string for null, undefined, and non-finite values', () => {
    expect(rateInputValue(null)).toBe('');
    expect(rateInputValue(undefined)).toBe('');
    expect(rateInputValue(Number.NaN)).toBe('');
    expect(rateInputValue(Number.POSITIVE_INFINITY)).toBe('');
  });

  it('formats 0 cents as "0.00" and positive minor units to 2 decimals', () => {
    expect(rateInputValue(0)).toBe('0.00');
    expect(rateInputValue(5)).toBe('0.05');
    expect(rateInputValue(4500)).toBe('45.00');
    expect(rateInputValue(4550)).toBe('45.50');
    expect(rateInputValue(12345)).toBe('123.45');
  });
});

describe('parseProductRateInput', () => {
  it('returns null for empty and whitespace-only strings', () => {
    expect(parseProductRateInput('')).toBeNull();
    expect(parseProductRateInput('   ')).toBeNull();
    expect(parseProductRateInput('\t\n')).toBeNull();
  });

  it('returns 0 (positive zero, not null or -0) for explicit zero inputs', () => {
    expect(parseProductRateInput('0')).toBe(0);
    expect(parseProductRateInput('0.00')).toBe(0);
    expect(parseProductRateInput(' 0.0 ')).toBe(0);
    expect(Object.is(parseProductRateInput('0.00'), 0)).toBe(true);
  });

  it('parses positive whole and decimal amounts into integer minor units', () => {
    expect(parseProductRateInput('45')).toBe(4500);
    expect(parseProductRateInput('45.')).toBe(4500);
    expect(parseProductRateInput('45.5')).toBe(4550);
    expect(parseProductRateInput('45.50')).toBe(4550);
    expect(parseProductRateInput(' 19.99 ')).toBe(1999);
    expect(parseProductRateInput('.50')).toBe(50);
  });

  it('returns null for negative or non-numeric strings', () => {
    expect(parseProductRateInput('-5')).toBeNull();
    expect(parseProductRateInput('-0.01')).toBeNull();
    expect(parseProductRateInput('abc')).toBeNull();
    expect(parseProductRateInput('12abc')).toBeNull();
  });
});

describe('resolveInitialRecurringProductRate', () => {
  it('returns null when effective boundary policy is catalog', () => {
    expect(
      resolveInitialRecurringProductRate({
        configuration: { custom_rate: 4500 },
        typeConfig: { price_policy: 'catalog', base_rate: null },
        service_line_custom_rate: 5000,
      }),
    ).toBeNull();
  });

  it('uses effective override rate (including explicit 0) when policy is override', () => {
    expect(
      resolveInitialRecurringProductRate({
        configuration: { custom_rate: null },
        typeConfig: { price_policy: 'override', base_rate: 4500 },
      }),
    ).toBe(4500);

    expect(
      resolveInitialRecurringProductRate({
        configuration: { custom_rate: 4500 },
        typeConfig: { price_policy: 'override', base_rate: 0 },
      }),
    ).toBe(0);
  });

  it('uses configuration.custom_rate then service_line_custom_rate when no policy is set, ignoring legacy base_rate', () => {
    expect(
      resolveInitialRecurringProductRate({
        configuration: { custom_rate: null },
        typeConfig: { base_rate: 7777 },
        service_line_custom_rate: null,
      }),
    ).toBeNull();

    expect(
      resolveInitialRecurringProductRate({
        configuration: { custom_rate: 4500 },
        typeConfig: { base_rate: null },
      }),
    ).toBe(4500);

    expect(
      resolveInitialRecurringProductRate({
        configuration: { custom_rate: 0 },
        typeConfig: { base_rate: null },
      }),
    ).toBe(0);

    expect(
      resolveInitialRecurringProductRate({
        configuration: { custom_rate: null },
        typeConfig: { base_rate: 7777 },
        service_line_custom_rate: 5000,
      }),
    ).toBe(5000);
  });
});
