import { describe, expect, it } from 'vitest';
import { deriveGeneratedChargeTaxTreatment } from './invoiceService';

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
