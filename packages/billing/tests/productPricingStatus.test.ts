// @vitest-environment node

import { describe, expect, it } from 'vitest';
import {
  evaluateProductPricingLines,
  getProductPricingStatus,
  hasBlockingProductLineIssues,
  isProductMissingPrice,
} from '../src/lib/productPricingStatus';
import type { ProductCatalogRates } from '../src/hooks/useProductCatalogRates';

const makeRates = (overrides: Partial<ProductCatalogRates> = {}): ProductCatalogRates => ({
  currency_rate: null,
  default_rate: null,
  cost: null,
  cost_currency: null,
  ...overrides,
});

describe('productPricingStatus', () => {
  describe('getProductPricingStatus', () => {
    it('classifies lines with no service_id as unselected', () => {
      expect(getProductPricingStatus({ service_id: '' }, undefined)).toBe('unselected');
      expect(getProductPricingStatus({ service_id: null }, makeRates({ currency_rate: 5000 }))).toBe('unselected');
      expect(getProductPricingStatus({ custom_rate: 1000 }, makeRates({ currency_rate: 5000 }))).toBe('unselected');
    });

    it('classifies lines with an explicit custom_rate (including 0) as override', () => {
      expect(
        getProductPricingStatus({ service_id: 'svc-1', custom_rate: 4250 }, makeRates({ currency_rate: null })),
      ).toBe('override');
      expect(
        getProductPricingStatus({ service_id: 'svc-1', custom_rate: 0 }, makeRates({ currency_rate: null })),
      ).toBe('override');
      // An explicit override resolves pricing even while the catalog lookup is in flight / failed.
      expect(getProductPricingStatus({ service_id: 'svc-1', custom_rate: 0 }, undefined)).toBe('override');
      expect(
        getProductPricingStatus({ service_id: 'svc-1', custom_rate: 2500 }, makeRates({ currency_rate: 10000 })),
      ).toBe('override');
    });

    it('classifies lines with a positive catalog currency_rate and no override as catalog', () => {
      expect(
        getProductPricingStatus({ service_id: 'svc-1', custom_rate: undefined }, makeRates({ currency_rate: 10000 })),
      ).toBe('catalog');
      expect(
        getProductPricingStatus({ service_id: 'svc-1', custom_rate: null }, makeRates({ currency_rate: 1 })),
      ).toBe('catalog');
    });

    it('classifies lines with an unresolved lookup and no override as unknown', () => {
      expect(getProductPricingStatus({ service_id: 'svc-1', custom_rate: undefined }, undefined)).toBe('unknown');
      expect(getProductPricingStatus({ service_id: 'svc-1', custom_rate: null }, undefined)).toBe('unknown');
    });

    it('classifies lines with a resolved null or non-positive currency_rate and no override as missing', () => {
      expect(
        getProductPricingStatus(
          { service_id: 'svc-1', custom_rate: undefined },
          makeRates({ currency_rate: null, default_rate: 9900 }),
        ),
      ).toBe('missing');
      expect(
        getProductPricingStatus(
          { service_id: 'svc-1', custom_rate: null },
          makeRates({ currency_rate: 0 }),
        ),
      ).toBe('missing');
      expect(
        getProductPricingStatus(
          { service_id: 'svc-1' },
          makeRates({ currency_rate: -100 }),
        ),
      ).toBe('missing');
    });
  });

  describe('isProductMissingPrice', () => {
    it('returns true only when status is missing', () => {
      expect(isProductMissingPrice({ service_id: '' }, makeRates({ currency_rate: null }))).toBe(false);
      expect(isProductMissingPrice({ service_id: 'svc-1' }, undefined)).toBe(false);
      expect(isProductMissingPrice({ service_id: 'svc-1' }, makeRates({ currency_rate: 5000 }))).toBe(false);
      expect(isProductMissingPrice({ service_id: 'svc-1', custom_rate: 0 }, makeRates({ currency_rate: null }))).toBe(false);
      expect(isProductMissingPrice({ service_id: 'svc-1' }, makeRates({ currency_rate: null }))).toBe(true);
      expect(isProductMissingPrice({ service_id: 'svc-1' }, makeRates({ currency_rate: 0 }))).toBe(true);
    });
  });

  describe('evaluateProductPricingLines and hasBlockingProductLineIssues', () => {
    it('reports no issues for empty lists or lists where every product is catalog-priced or overridden', () => {
      const rates: Record<string, ProductCatalogRates | undefined> = {
        'svc-catalog': makeRates({ currency_rate: 10000 }),
        'svc-missing': makeRates({ currency_rate: null }),
      };

      expect(evaluateProductPricingLines([], rates)).toEqual({
        unselected: [],
        missing: [],
        unknown: [],
      });
      expect(hasBlockingProductLineIssues([], rates)).toBe(false);

      const validLines = [
        { service_id: 'svc-catalog', service_name: 'Catalog Product' },
        { service_id: 'svc-missing', service_name: 'Overridden Product', custom_rate: 0 },
        { service_id: 'svc-unfetched', service_name: 'Overridden Unfetched', custom_rate: 2500 },
      ];
      expect(evaluateProductPricingLines(validLines, rates)).toEqual({
        unselected: [],
        missing: [],
        unknown: [],
      });
      expect(hasBlockingProductLineIssues(validLines, rates)).toBe(false);
    });

    it('partitions unselected, missing, and unknown lines and flags blocking issues', () => {
      const rates: Record<string, ProductCatalogRates | undefined> = {
        'svc-catalog': makeRates({ currency_rate: 10000 }),
        'svc-missing-null': makeRates({ currency_rate: null }),
        'svc-missing-zero': makeRates({ currency_rate: 0 }),
      };

      const unselectedLine = { service_id: '', service_name: '' };
      const catalogLine = { service_id: 'svc-catalog', service_name: 'Catalog' };
      const missingNullLine = { service_id: 'svc-missing-null', service_name: 'Missing Null' };
      const missingZeroLine = { service_id: 'svc-missing-zero', service_name: 'Missing Zero' };
      const unknownLine = { service_id: 'svc-unknown', service_name: 'Unknown' };

      const result = evaluateProductPricingLines(
        [unselectedLine, catalogLine, missingNullLine, missingZeroLine, unknownLine],
        rates,
      );

      expect(result.unselected).toEqual([unselectedLine]);
      expect(result.missing).toEqual([missingNullLine, missingZeroLine]);
      expect(result.unknown).toEqual([unknownLine]);

      expect(hasBlockingProductLineIssues([unselectedLine], rates)).toBe(true);
      expect(hasBlockingProductLineIssues([missingNullLine], rates)).toBe(true);
      expect(hasBlockingProductLineIssues([unknownLine], rates)).toBe(true);
    });
  });
});
