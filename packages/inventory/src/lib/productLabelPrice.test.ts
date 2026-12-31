/**
 * The price a product label prints is the price the catalog itself calls current: per currency the newest
 * row already in effect, then the primary currency. These cases pin that rule against the catalog reader
 * (`splitServicePricesByEffectiveDate` + `prices[0]`, packages/billing/src/models/service.ts), which this
 * provider mirrors rather than imports.
 */

import { describe, expect, it } from 'vitest';

import { primaryCurrentPrice, productPriceLine, type ProductPriceRow } from './productLabelViewModelProvider';

const TODAY = '2026-12-03';
const row = (over: Partial<ProductPriceRow>): ProductPriceRow => ({
  service_id: 'p1',
  rate: 10000,
  currency_code: 'USD',
  effective_date: '2020-01-01',
  display_order: 0,
  ...over,
});

describe('primaryCurrentPrice', () => {
  it('takes the only row in effect', () => {
    expect(primaryCurrentPrice([row({})], TODAY)?.rate).toBe(10000);
  });

  it('never prints a scheduled increase: a future-dated row is not today’s price', () => {
    const rows = [row({ rate: 99900, effective_date: '2099-01-01' }), row({ rate: 12500, effective_date: '2026-11-01' })];
    expect(primaryCurrentPrice(rows, TODAY)?.rate).toBe(12500);
  });

  it('a rise that took effect supersedes its own currency, even with a higher display_order', () => {
    // The ordering trap: sorting by display_order before the date would print the 2020 rate for ever.
    const rows = [
      row({ currency_code: 'USD', rate: 10000, effective_date: '2020-01-01', display_order: 0 }),
      row({ currency_code: 'USD', rate: 12500, effective_date: '2026-11-01', display_order: 5 }),
      row({ currency_code: 'EUR', rate: 9500, effective_date: '2020-01-01', display_order: 9 }),
    ];
    const price = primaryCurrentPrice(rows, TODAY);
    expect(price?.currency_code).toBe('USD');
    expect(price?.rate).toBe(12500);
    expect(productPriceLine({ price_rate: price!.rate, price_currency: price!.currency_code, default_rate: null }, null))
      .toBe('USD 125.00');
  });

  it('the primary currency is the lowest display_order among the rows that are current', () => {
    const rows = [
      row({ currency_code: 'USD', rate: 10000, display_order: 3 }),
      row({ currency_code: 'EUR', rate: 9500, display_order: 1 }),
      // Not in effect, so its display_order 0 does not make AUD the primary price.
      row({ currency_code: 'AUD', rate: 99900, effective_date: '2099-01-01', display_order: 0 }),
    ];
    expect(primaryCurrentPrice(rows, TODAY)?.currency_code).toBe('EUR');
  });

  it('breaks an equal display_order on the currency code, like the catalog', () => {
    const rows = [row({ currency_code: 'USD', display_order: 2 }), row({ currency_code: 'EUR', display_order: 2 })];
    expect(primaryCurrentPrice(rows, TODAY)?.currency_code).toBe('EUR');
  });

  it('is null when there is nothing current, and ignores a row with no currency', () => {
    expect(primaryCurrentPrice([], TODAY)).toBeNull();
    expect(primaryCurrentPrice([row({ effective_date: '2099-01-01' })], TODAY)).toBeNull();
    expect(primaryCurrentPrice([row({ currency_code: '  ' })], TODAY)).toBeNull();
  });

  it('reads a timestamp or a Date effective_date as its calendar day', () => {
    const rows = [
      row({ rate: 10000, effective_date: new Date('2026-11-01T00:00:00.000Z') }),
      row({ rate: 12500, effective_date: '2026-12-01T00:00:00.000Z' }),
    ];
    expect(primaryCurrentPrice(rows, TODAY)?.rate).toBe(12500);
  });
});

/**
 * A rate is stored in its own currency's minor units, so the label has to scale it by that currency's
 * exponent — the catalog screen and the invoice both do. A fixed hundredths divisor is wrong on every
 * currency that is not two-decimal, and it is wrong in the direction that understates the price.
 */
describe('productPriceLine', () => {
  const priceLine = (rate: number | string | null, currency: string | null, fallback: string | null = null) =>
    productPriceLine({ price_rate: rate, price_currency: currency, default_rate: null }, fallback);

  it('scales a two-decimal currency by hundredths', () => {
    expect(priceLine(12900, 'USD')).toBe('USD 129.00');
    expect(priceLine(9500, 'EUR')).toBe('EUR 95.00');
  });

  it('prints a zero-decimal currency whole: ¥5,000 is 5000 minor units, not 50.00', () => {
    expect(priceLine(5000, 'JPY')).toBe('JPY 5000');
  });

  it('prints a three-decimal currency to its own precision', () => {
    expect(priceLine(1500, 'KWD')).toBe('KWD 1.500');
    expect(priceLine(12345, 'BHD')).toBe('BHD 12.345');
  });

  it('falls back to the tenant default currency when the row has none', () => {
    expect(priceLine(5000, null, 'JPY')).toBe('JPY 5000');
  });

  it('prints nothing without a rate or without any currency to name it in', () => {
    expect(priceLine(null, 'USD')).toBeNull();
    expect(priceLine(12900, null, null)).toBeNull();
    expect(priceLine(12900, '   ', '  ')).toBeNull();
  });

  it('reads a numeric rate that arrives as text, like the driver returns it', () => {
    expect(priceLine('12900', 'USD')).toBe('USD 129.00');
  });

  it('keeps printing when the stored currency code is one Intl cannot resolve', () => {
    // `currency_code` is a bare varchar(3): bad data must not turn a print job into a 500.
    expect(priceLine(12900, '123')).toBe('123 129.00');
  });
});
