import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

const mocks = vi.hoisted(() => ({
  revisions: [] as Record<string, any>[],
  loadFixedLineRateInputs: vi.fn(),
}));

/** Just the query the resolver issues: equality, one `>`, order, select. */
function makeBuilder(rows: Row[]) {
  let matching = [...rows];
  const builder: any = {
    where: (criteria: Row | string, operator?: string, value?: string) => {
      matching = typeof criteria === 'string'
        ? matching.filter((row) => operator === '>' && row[criteria] > value!)
        : matching.filter((row) => Object.entries(criteria).every(([k, v]) => row[k] === v));
      return builder;
    },
    orderBy: (column: string) => {
      matching.sort((a, b) => String(a[column]).localeCompare(String(b[column])));
      return builder;
    },
    select: async () => matching,
  };
  return builder;
}

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: () => makeBuilder(mocks.revisions) }),
}));
vi.mock('../src/lib/billing/pricing/loadFixedLineRateInputs', () => ({
  loadFixedLineRateInputs: mocks.loadFixedLineRateInputs,
}));

import { resolveUpcomingUnitRate } from '../src/lib/billing/seatRevisions';

const VIEW_DATE = '2026-12-15';

const revision = (start: string, rate: number | null, extra: Row = {}): Row => ({
  revision_id: `rev-${start}`,
  contract_line_id: 'line-1',
  service_id: 'svc-1',
  config_id: 'config-1',
  effective_period_start: start,
  quantity: 3,
  unit_rate_cents: rate,
  price_policy: rate === null ? 'catalog' : 'override',
  version: 1,
  ...extra,
});

const price = (rate: number, currency: string, effectiveDate = '2026-01-01'): Row => ({
  price_id: `price-${currency}-${effectiveDate}`,
  service_id: 'svc-1',
  currency_code: currency,
  rate,
  effective_date: effectiveDate,
});

function seed(options: {
  revisions?: Row[];
  member?: Row;
  currency?: string;
  catalogPrices?: Row[];
}) {
  mocks.revisions = options.revisions ?? [];
  const member = {
    service_id: 'svc-1',
    config_id: 'config-1',
    configuration_quantity: 3,
    service_base_rate: 5000,
    base_rate_provenance: 'custom',
    pricing_basis: 'unit',
    item_kind: 'service',
    ...options.member,
  };
  mocks.loadFixedLineRateInputs.mockResolvedValue(new Map([['line-1', {
    currency: options.currency ?? 'USD',
    tenantDefaultCurrency: 'USD',
    planServices: [member],
    revisions: mocks.revisions,
    catalogPrices: options.catalogPrices ?? [],
  }]]));
}

const resolve = (kind: 'service' | 'product' = 'service') => resolveUpcomingUnitRate({
  trx: {} as any,
  tenant: 'tenant-1',
  contractLineId: 'line-1',
  serviceId: 'svc-1',
  configId: 'config-1',
  kind,
  viewDate: VIEW_DATE,
});

describe('resolveUpcomingUnitRate', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns a later override with its start date', async () => {
    seed({ revisions: [revision('2027-01-01', 7500)] });
    expect(await resolve()).toEqual({ rateCents: 7500, effectiveDate: '2027-01-01' });
  });

  it('looks past a quantity-only revision to the rate change after it', async () => {
    seed({ revisions: [
      revision('2027-02-01', 7500),
      revision('2027-01-01', 5000, { quantity: 9 }),
    ] });
    expect(await resolve()).toEqual({ rateCents: 7500, effectiveDate: '2027-02-01' });
  });

  it('ignores revisions already in effect, without loading rate inputs', async () => {
    seed({ revisions: [revision('2026-11-01', 6000), revision(VIEW_DATE, 7000)] });
    expect(await resolve()).toBeNull();
    expect(mocks.loadFixedLineRateInputs).not.toHaveBeenCalled();
  });

  it('compares with the revision in force, not the baseline', async () => {
    seed({ revisions: [revision('2026-11-01', 7500), revision('2027-01-01', 7500)] });
    expect(await resolve()).toBeNull();
  });

  it('ignores catalog price movements while the policy stays catalog', async () => {
    seed({
      member: { service_base_rate: null },
      revisions: [revision('2027-01-01', null)],
      catalogPrices: [price(5000, 'USD'), price(8000, 'USD', '2027-01-01')],
    });
    expect(await resolve()).toBeNull();
  });

  it('shows the contract-currency catalog price for an override-to-catalog switch', async () => {
    seed({
      currency: 'AUD',
      revisions: [revision('2027-01-01', null)],
      catalogPrices: [price(9000, 'USD'), price(8000, 'AUD'), price(8800, 'AUD', '2027-01-01')],
    });
    expect(await resolve()).toEqual({ rateCents: 8800, effectiveDate: '2027-01-01' });
  });

  it('returns null rather than a foreign-currency amount when the catalog has no price', async () => {
    seed({
      currency: 'AUD',
      member: { default_rate: 9900 },
      revisions: [revision('2027-01-01', null)],
      catalogPrices: [price(9000, 'USD')],
    });
    expect(await resolve()).toBeNull();
  });

  it('never prices a catalog-policy product from the legacy default_rate', async () => {
    seed({
      member: { item_kind: 'product', configuration_custom_rate: 4500, default_rate: 9900 },
      revisions: [revision('2027-01-01', null)],
    });
    expect(await resolve('product')).toBeNull();
  });

  it('reports a rate of 0', async () => {
    seed({ revisions: [revision('2027-01-01', 0)] });
    expect(await resolve()).toEqual({ rateCents: 0, effectiveDate: '2027-01-01' });
  });

  describe('when the current rate cannot be priced', () => {
    const seedUnpricedProduct = (revisions: Row[]) => seed({
      currency: 'AUD',
      member: { item_kind: 'product', service_base_rate: null },
      catalogPrices: [price(9000, 'USD')],
      revisions,
    });

    it('returns a later override', async () => {
      seedUnpricedProduct([revision('2027-01-01', 7500)]);
      expect(await resolve('product')).toEqual({ rateCents: 7500, effectiveDate: '2027-01-01' });
    });

    it('returns a later override of 0', async () => {
      seedUnpricedProduct([revision('2027-01-01', 0)]);
      expect(await resolve('product')).toEqual({ rateCents: 0, effectiveDate: '2027-01-01' });
    });

    it('looks past a still-unpriced catalog revision to the override after it', async () => {
      seedUnpricedProduct([revision('2027-01-01', null), revision('2027-02-01', 7500)]);
      expect(await resolve('product')).toEqual({ rateCents: 7500, effectiveDate: '2027-02-01' });
    });

    it('returns null when only a catalog revision follows', async () => {
      seedUnpricedProduct([revision('2027-01-01', null)]);
      expect(await resolve('product')).toBeNull();
    });
  });

  it('returns null without revisions', async () => {
    seed({});
    expect(await resolve()).toBeNull();
  });
});
