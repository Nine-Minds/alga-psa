import { describe, expect, it } from 'vitest';
import { selectEffectiveCatalogRate, type EffectiveCatalogRateInput } from '../../src/lib/catalog/effectiveCatalogRate';
import type { EffectivePriceRow } from '../../src/lib/catalog/publishedPriceBookRows';

type PriceRow = EffectivePriceRow & { rate: number | string };

const price: PriceRow = {
  service_id: 'product',
  currency_code: 'AUD',
  rate: '0',
  effective_date: '2026-12-01',
  display_order: 0,
  is_retired: false,
};

function resolve(overrides: Partial<EffectiveCatalogRateInput<PriceRow>>) {
  return selectEffectiveCatalogRate<PriceRow>({
    serviceId: price.service_id,
    priceRows: [],
    currencyCode: price.currency_code,
    tenantCurrency: price.currency_code,
    defaultRate: 0,
    createdByPriceBook: false,
    today: '2026-12-27',
    ...overrides,
  });
}

describe('selectEffectiveCatalogRate', () => {
  it.each([0, '0', '0.00'])('requires a price when the only source is legacy %j', (defaultRate) => {
    expect(resolve({ defaultRate })).toBeNull();
  });

  it('returns zero for an applicable published currency price', () => {
    expect(resolve({ priceRows: [price] })).toBe(0);
  });

  it('uses a scheduled published zero starting on its effective date', () => {
    const priceRows = [{ ...price, rate: '1250' }, { ...price, effective_date: '2026-12-28' }];
    expect(resolve({ priceRows })).toBe(1250);
    expect(resolve({ priceRows, today: '2026-12-28' })).toBe(0);
  });

  it('uses an eligible nonzero legacy default', () => {
    expect(resolve({ defaultRate: '1250' })).toBe(1250);
  });

  it.each([
    ['retired', { ...price, is_retired: true }],
    ['future', { ...price, effective_date: '2026-12-28' }],
    ['wrong currency', { ...price, currency_code: 'NZD' }],
  ] as const)('requires a price when the only zero row is %s', (_reason, row) => {
    expect(resolve({ priceRows: [row] })).toBeNull();
  });
});
