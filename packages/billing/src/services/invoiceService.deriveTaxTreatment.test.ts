import { describe, expect, it } from 'vitest';
import { deriveGeneratedChargeTaxTreatment, resolveGeneratedChargeTaxRegion } from './invoiceService';

describe('deriveGeneratedChargeTaxTreatment', () => {
  it('treats a delegated null-rate line as taxable', () => {
    expect(deriveGeneratedChargeTaxTreatment({ invoiceDelegatesTax: true, isTaxable: false })).toBe('taxable');
  });

  it('keeps a tax-exempt client non_taxable under delegation', () => {
    expect(
      deriveGeneratedChargeTaxTreatment({ invoiceDelegatesTax: true, isTaxable: false, clientIsTaxExempt: true }),
    ).toBe('non_taxable');
  });

  it('keeps an explicitly non-taxable configuration non_taxable under delegation', () => {
    expect(
      deriveGeneratedChargeTaxTreatment({ invoiceDelegatesTax: true, isTaxable: false, explicitlyNonTaxable: true }),
    ).toBe('non_taxable');
  });

  it('keeps discounts non_taxable and follows is_taxable without delegation', () => {
    expect(deriveGeneratedChargeTaxTreatment({ invoiceDelegatesTax: true, isDiscount: true })).toBe('non_taxable');
    expect(deriveGeneratedChargeTaxTreatment({ invoiceDelegatesTax: false, isTaxable: true })).toBe('taxable');
    expect(deriveGeneratedChargeTaxTreatment({ invoiceDelegatesTax: false, isTaxable: false })).toBe('non_taxable');
  });
});

describe('resolveGeneratedChargeTaxRegion (T011f: project-schedule and recurring region rule)', () => {
  const client = { region_code: 'US-CA', tax_region: 'US-NY' };

  it('keeps the base `||` rule on a non-delegated invoice: client.tax_region, never region_code', () => {
    expect(resolveGeneratedChargeTaxRegion({ invoiceDelegatesTax: false, chargeTaxRegion: null, client })).toBe('US-NY');
    expect(resolveGeneratedChargeTaxRegion({ invoiceDelegatesTax: false, chargeTaxRegion: '', client })).toBe('US-NY');
    expect(resolveGeneratedChargeTaxRegion({ invoiceDelegatesTax: false, chargeTaxRegion: 'US-TX', client })).toBe('US-TX');
  });

  it('prefers the client region_code only when the invoice delegates tax', () => {
    expect(resolveGeneratedChargeTaxRegion({ invoiceDelegatesTax: true, chargeTaxRegion: null, client })).toBe('US-CA');
    expect(resolveGeneratedChargeTaxRegion({ invoiceDelegatesTax: true, chargeTaxRegion: 'US-TX', client })).toBe('US-TX');
    expect(resolveGeneratedChargeTaxRegion({ invoiceDelegatesTax: true, chargeTaxRegion: null, client: { tax_region: 'US-NY' } })).toBe('US-NY');
  });
});
