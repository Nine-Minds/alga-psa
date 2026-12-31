import { describe, expect, it } from 'vitest';
import {
  blockPriceFromHourlyRate,
  resolvePrepaidBlockPrice,
  tryResolvePrepaidBlockPrice,
  type PrepaidBlockPriceTerms,
} from '../prepaidBlockPrice';

// A 40 h block sold as a service whose USD catalog price rises on 2027-01-01.
function terms(overrides: Partial<PrepaidBlockPriceTerms> = {}): PrepaidBlockPriceTerms {
  return {
    contractLineId: 'line-1',
    blockMinutes: 2400,
    storedPrice: null,
    provenance: 'inherited',
    soldAsServiceId: 'svc-support',
    contractCurrency: 'USD',
    tenantDefaultCurrency: 'USD',
    catalogPrices: [
      { price_id: 'p-2026', service_id: 'svc-support', currency_code: 'USD', rate: 11000, effective_date: '2026-01-01' },
      { price_id: 'p-2027', service_id: 'svc-support', currency_code: 'USD', rate: 12000, effective_date: '2027-01-01' },
    ],
    schedules: [],
    ...overrides,
  };
}

describe('resolvePrepaidBlockPrice', () => {
  it('prices a catalog-following block at the catalog price on its issue date', () => {
    expect(resolvePrepaidBlockPrice(terms(), { asOf: '2026-12-31' })).toEqual({
      priceCents: 440000,
      source: 'catalog',
      sourceId: 'p-2026',
      provenance: 'inherited',
    });
    expect(resolvePrepaidBlockPrice(terms(), { asOf: '2027-01-01' })).toMatchObject({
      priceCents: 480000,
      sourceId: 'p-2027',
    });
  });

  it('keeps a custom block price when the catalog changes', () => {
    const custom = terms({ storedPrice: 400000, provenance: 'custom' });
    expect(resolvePrepaidBlockPrice(custom, { asOf: '2027-01-01' })).toEqual({
      priceCents: 400000,
      source: 'block_price',
      sourceId: null,
      provenance: 'custom',
    });
  });

  it('keeps an unlabelled stored price as unreviewed, as the fixed chain does', () => {
    const legacy = terms({ storedPrice: 440000, provenance: null as never });
    expect(resolvePrepaidBlockPrice(legacy, { asOf: '2027-01-01' })).toMatchObject({
      priceCents: 440000,
      source: 'block_price',
      provenance: 'unreviewed',
    });
  });

  it('lets a schedule on the line price blocks issued while it is active', () => {
    const scheduled = terms({
      storedPrice: 400000,
      provenance: 'custom',
      schedules: [
        { schedule_id: 's-1', contract_line_id: 'line-1', effective_date: '2027-01-01', end_date: '2027-02-01', custom_rate: 390000 },
      ],
    });
    expect(resolvePrepaidBlockPrice(scheduled, { asOf: '2027-01-15' })).toEqual({
      priceCents: 390000,
      source: 'pricing_schedule',
      sourceId: 's-1',
      provenance: 'custom',
    });
    expect(resolvePrepaidBlockPrice(scheduled, { asOf: '2026-12-31' }).source).toBe('block_price');
    // [effective_date, end_date): the end date itself is past the schedule.
    expect(resolvePrepaidBlockPrice(scheduled, { asOf: '2027-02-01' }).source).toBe('block_price');
  });

  it('ignores whole-contract schedules and schedules on other lines', () => {
    const foreign = terms({
      schedules: [
        { schedule_id: 's-contract', contract_line_id: null, effective_date: '2026-01-01', custom_rate: 1 },
        { schedule_id: 's-other', contract_line_id: 'line-2', effective_date: '2026-01-01', custom_rate: 2 },
      ],
    });
    expect(resolvePrepaidBlockPrice(foreign, { asOf: '2026-06-01' }).source).toBe('catalog');
  });

  it('lets a newer schedule without a rate block an older one and fall through', () => {
    const chained = terms({
      schedules: [
        { schedule_id: 's-old', contract_line_id: 'line-1', effective_date: '2026-01-01', custom_rate: 300000 },
        { schedule_id: 's-new', contract_line_id: 'line-1', effective_date: '2026-06-01', custom_rate: null },
      ],
    });
    expect(resolvePrepaidBlockPrice(chained, { asOf: '2026-05-31' }).priceCents).toBe(300000);
    expect(resolvePrepaidBlockPrice(chained, { asOf: '2026-06-01' })).toMatchObject({
      priceCents: 440000,
      source: 'catalog',
    });
  });

  it('uses the caller currency, else the contract currency, else the tenant default', () => {
    const eur = { price_id: 'p-eur', service_id: 'svc-support', currency_code: 'EUR', rate: 10000, effective_date: '2026-01-01' };
    const multi = terms({ catalogPrices: [...terms().catalogPrices, eur] });
    expect(resolvePrepaidBlockPrice(multi, { asOf: '2026-06-01', currencyCode: 'EUR' }).sourceId).toBe('p-eur');
    expect(resolvePrepaidBlockPrice({ ...multi, contractCurrency: 'EUR' }, { asOf: '2026-06-01' }).sourceId).toBe('p-eur');
    expect(resolvePrepaidBlockPrice({ ...multi, contractCurrency: null }, { asOf: '2026-06-01' }).sourceId).toBe('p-2026');
  });

  it('falls back to the legacy default rate only where the fixed chain would', () => {
    const legacyOnly = terms({ catalogPrices: [], soldAsDefaultRate: 9000, legacyCatalogRateEligible: true });
    expect(resolvePrepaidBlockPrice(legacyOnly, { asOf: '2026-06-01' })).toMatchObject({
      priceCents: 360000,
      source: 'catalog_legacy',
    });
    // Pricebook-created items only mirror their price into default_rate.
    expect(() =>
      resolvePrepaidBlockPrice({ ...legacyOnly, legacyCatalogRateEligible: false }, { asOf: '2026-06-01' }),
    ).toThrow(/no catalog price in USD on 2026-06-01/);
    // The legacy rate is untagged, so it only stands in for the tenant default currency.
    expect(() =>
      resolvePrepaidBlockPrice(legacyOnly, { asOf: '2026-06-01', currencyCode: 'EUR' }),
    ).toThrow(/no catalog price in EUR/);
  });

  it('refuses to price a catalog-following block from a retired price', () => {
    const retired = terms({
      catalogPrices: [
        { price_id: 'p-retired', service_id: 'svc-support', currency_code: 'USD', rate: 11000, effective_date: '2026-01-01', is_retired: true },
      ],
      soldAsDefaultRate: 9000,
      legacyCatalogRateEligible: true,
    });
    expect(() => resolvePrepaidBlockPrice(retired, { asOf: '2026-06-01' })).toThrow(/no catalog price/);
    expect(tryResolvePrepaidBlockPrice(retired, { asOf: '2026-06-01' })).toBeNull();
  });

  it('fails fast without a sold-as service, a currency or a calendar date', () => {
    expect(() => resolvePrepaidBlockPrice(terms({ soldAsServiceId: null }), { asOf: '2026-06-01' })).toThrow(
      /no sold-as service/,
    );
    expect(() =>
      resolvePrepaidBlockPrice(terms({ contractCurrency: null, tenantDefaultCurrency: null }), { asOf: '2026-06-01' }),
    ).toThrow(/no contract or tenant default currency/);
    expect(() => resolvePrepaidBlockPrice(terms(), { asOf: 'soon' })).toThrow(/not a calendar date/);
  });
});

describe('blockPriceFromHourlyRate', () => {
  it('rounds hours x rate once, in minor units', () => {
    expect(blockPriceFromHourlyRate(25, 10001)).toBe(4167);
    expect(blockPriceFromHourlyRate(2400, 11000)).toBe(440000);
  });
});
