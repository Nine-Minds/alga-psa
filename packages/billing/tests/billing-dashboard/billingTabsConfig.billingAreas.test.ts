import { describe, expect, it } from 'vitest';
import {
  billingTabDefinitions,
  isTabOutsideBillingAreas,
  type BillingTabValue,
} from '../../src/components/billing-dashboard/billingTabsConfig';

function tab(value: BillingTabValue) {
  const definition = billingTabDefinitions.find((candidate) => candidate.value === value);
  if (!definition) throw new Error(`Missing billing tab ${value}`);
  return definition;
}

describe('isTabOutsideBillingAreas', () => {
  it('keeps every tab when billing is not narrowed', () => {
    const access = { narrowed: false, permittedAreas: [] };

    expect(billingTabDefinitions.filter((definition) => isTabOutsideBillingAreas(definition, access))).toEqual([]);
  });

  it('hides tabs outside the permitted areas once narrowed', () => {
    const contractsOnly = { narrowed: true, permittedAreas: ['contracts'] as const };

    expect(isTabOutsideBillingAreas(tab('client-contracts'), contractsOnly)).toBe(false);
    expect(isTabOutsideBillingAreas(tab('contract-lines'), contractsOnly)).toBe(false);
    expect(isTabOutsideBillingAreas(tab('products'), contractsOnly)).toBe(true);
    expect(isTabOutsideBillingAreas(tab('invoicing'), contractsOnly)).toBe(true);
    expect(isTabOutsideBillingAreas(tab('tax-rates'), contractsOnly)).toBe(true);

    const pricingOnly = { narrowed: true, permittedAreas: ['pricing'] as const };
    expect(isTabOutsideBillingAreas(tab('service-catalog'), pricingOnly)).toBe(false);
    expect(isTabOutsideBillingAreas(tab('service-types'), pricingOnly)).toBe(false);
    expect(isTabOutsideBillingAreas(tab('client-contracts'), pricingOnly)).toBe(true);
  });

  it('leaves tabs gated by their own permissions to those permissions', () => {
    const narrowed = { narrowed: true, permittedAreas: ['contracts'] as const };

    expect(isTabOutsideBillingAreas(tab('payments'), narrowed)).toBe(false);
    expect(isTabOutsideBillingAreas(tab('marketplace-issues'), narrowed)).toBe(false);
    expect(isTabOutsideBillingAreas(tab('accounting-exports'), narrowed)).toBe(false);
  });
});
