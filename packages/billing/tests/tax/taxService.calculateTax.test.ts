/**
 * Unit tests for TaxService.calculateTax (packages/billing/src/services/taxService.ts).
 *
 * Covers the money path: exemption / reverse-charge short circuits, region-code
 * rate lookup (composite summing, string percentages from pg numeric columns),
 * cents rounding (Math.ceil policy), zero/negative amounts, and the
 * default-rate fallback precedence when no region code is supplied.
 *
 * All knex access is faked; no database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  tenant: 'tenant-1' as string | null,
  knex: undefined as any,
}));

vi.mock('@alga-psa/db', async () => {
  const { modelBackedTenantDb } = await import('./helpers/modelBackedTenantDb');
  return {
    createTenantKnex: vi.fn(async () => ({ knex: h.knex, tenant: h.tenant })),
    tenantDb: vi.fn((knex: any) => modelBackedTenantDb(knex)),
  };
});

vi.mock('../../src/models/clientTaxSettings', () => ({
  default: {
    get: vi.fn(),
    getCompositeTaxComponents: vi.fn(),
    getTaxRateThresholds: vi.fn(),
    getTaxHolidays: vi.fn(),
  },
}));

import { TaxService } from '../../src/services/taxService';
import ClientTaxSettings from '../../src/models/clientTaxSettings';

type TableResults = Record<string, any[]>;

/**
 * Minimal chainable, thenable knex fake. Each call to knex(table) shifts the
 * next queued result for that table. `.first()` resolves the first row,
 * awaiting the builder resolves the full row set.
 */
function createFakeKnex(results: TableResults) {
  const queues: Record<string, any[]> = {};
  for (const [table, value] of Object.entries(results)) {
    queues[table] = [...value];
  }

  const knex: any = (table: string) => {
    const queue = queues[table] ?? [];
    const result = queue.length > 0 ? queue.shift() : [];
    const builder: any = {};
    const chainMethods = [
      'where',
      'andWhere',
      'andWhereNot',
      'orWhere',
      'whereIn',
      'whereNull',
      'whereNotNull',
      'orWhereNull',
      'select',
      'orderBy',
    ];
    for (const method of chainMethods) {
      builder[method] = (...args: any[]) => {
        for (const arg of args) {
          if (typeof arg === 'function') {
            arg.call(builder, builder);
          }
        }
        return builder;
      };
    }
    builder.first = () => Promise.resolve(Array.isArray(result) ? result[0] : result);
    builder.then = (onFulfilled: any, onRejected: any) =>
      Promise.resolve(Array.isArray(result) ? result : [result]).then(onFulfilled, onRejected);
    return builder;
  };
  knex.raw = (sql: string) => sql;
  return knex;
}

const DATE = '2025-03-15T00:00:00.000Z';

function setupKnex(results: TableResults) {
  h.knex = createFakeKnex(results);
}

describe('TaxService.calculateTax', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.tenant = 'tenant-1';
    vi.mocked(ClientTaxSettings.get).mockResolvedValue({
      client_id: 'client-1',
      tenant: 'tenant-1',
      is_reverse_charge_applicable: false,
    } as any);
  });

  it('throws when tenant context is missing', async () => {
    h.tenant = null;
    setupKnex({});

    await expect(new TaxService().calculateTax('client-1', 1000, DATE)).rejects.toThrow(
      'Tenant context is required for tax calculation'
    );
  });

  it('throws when the client does not exist in the tenant', async () => {
    setupKnex({ clients: [[]] });

    await expect(new TaxService().calculateTax('ghost-client', 1000, DATE)).rejects.toThrow(
      'Client ghost-client not found in tenant tenant-1'
    );
  });

  it('returns zero tax for tax-exempt clients', async () => {
    setupKnex({ clients: [[{ is_tax_exempt: true }]] });

    const result = await new TaxService().calculateTax('client-1', 100000, DATE, 'US-NY');

    expect(result).toEqual({ taxAmount: 0, taxRate: 0 });
  });

  it('returns zero tax for non-taxable charges', async () => {
    setupKnex({ clients: [[{ is_tax_exempt: false }]] });

    const result = await new TaxService().calculateTax('client-1', 100000, DATE, 'US-NY', false);

    expect(result).toEqual({ taxAmount: 0, taxRate: 0 });
  });

  it('returns zero tax when reverse charge applies (B2B liability shift)', async () => {
    vi.mocked(ClientTaxSettings.get).mockResolvedValue({
      client_id: 'client-1',
      tenant: 'tenant-1',
      is_reverse_charge_applicable: true,
    } as any);
    setupKnex({ clients: [[{ is_tax_exempt: false }]] });

    const result = await new TaxService().calculateTax('client-1', 100000, DATE, 'US-NY');

    expect(result).toEqual({ taxAmount: 0, taxRate: 0 });
  });

  describe('region-code rate lookup', () => {
    it('applies a single active rate and rounds fractional cents up (never undercharges)', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[{ tax_percentage: 8.875 }]],
      });

      // 10000 cents * 8.875% = 887.5 cents -> ceil -> 888
      const result = await new TaxService().calculateTax('client-1', 10000, DATE, 'US-NY');

      expect(result).toEqual({ taxAmount: 888, taxRate: 8.875 });
    });

    it('sums all applicable rates for composite regional taxes', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[{ tax_percentage: 5 }, { tax_percentage: 2.5 }]],
      });

      const result = await new TaxService().calculateTax('client-1', 10000, DATE, 'CA-QC');

      expect(result).toEqual({ taxAmount: 750, taxRate: 7.5 });
    });

    it('caps a single regional rate at its configured cap', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[{ tax_percentage: 8.875, cap_amount: 500 }]],
      });

      // 10000 * 8.875% = 887.5, capped at 500.
      const result = await new TaxService().calculateTax('client-1', 10000, DATE, 'US-NY');

      expect(result).toEqual({ taxAmount: 500, taxRate: 8.875 });
    });

    it('caps each regional rate independently and leaves uncapped rates whole', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[{ tax_percentage: 5, cap_amount: 200 }, { tax_percentage: 2.5, cap_amount: null }]],
      });

      // 500 capped to 200 + 250 uncapped = 450; the reported rate stays 7.5%.
      const result = await new TaxService().calculateTax('client-1', 10000, DATE, 'CA-QC');

      expect(result).toEqual({ taxAmount: 450, taxRate: 7.5 });
    });

    it('preserves the uncapped combined-rate rounding when no cap is set', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[{ tax_percentage: 5 }, { tax_percentage: 2.5 }]],
      });

      // 333 * 7.5% = 24.975 -> a single ceil -> 25.
      const result = await new TaxService().calculateTax('client-1', 333, DATE, 'CA-QC');

      expect(result).toEqual({ taxAmount: 25, taxRate: 7.5 });
    });

    it('preserves combined-rate rounding when no cap binds (325 at 1.1% + 2.9%)', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[{ tax_percentage: 1.1 }, { tax_percentage: 2.9 }]],
      });

      // Summing per-rate contributions floats to 13.000000000000002; the
      // combined-rate expression must still charge 13.
      const result = await new TaxService().calculateTax('client-1', 325, DATE, 'US-NY');

      expect(result).toEqual({ taxAmount: 13, taxRate: 4 });
    });

    it('keeps combined-rate rounding when configured caps do not bind', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[{ tax_percentage: 1.1, cap_amount: 1000 }, { tax_percentage: 2.9, cap_amount: 1000 }]],
      });

      const result = await new TaxService().calculateTax('client-1', 325, DATE, 'US-NY');

      expect(result).toEqual({ taxAmount: 13, taxRate: 4 });
    });

    it('uses exact arithmetic when a regional cap binds (325 at 1.1% cap 3 + 2.9%)', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[{ tax_percentage: 1.1, cap_amount: 3 }, { tax_percentage: 2.9 }]],
      });

      // 3.575 -> 3, plus 9.425 = 12.425 -> 13.
      const result = await new TaxService().calculateTax('client-1', 325, DATE, 'US-NY');

      expect(result).toEqual({ taxAmount: 13, taxRate: 4 });
    });

    it('parses a regional cap hydrated as a bigint string', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[{ tax_percentage: 5, cap_amount: '150' }]],
      });

      const result = await new TaxService().calculateTax('client-1', 10000, DATE, 'US-NY');

      expect(result).toEqual({ taxAmount: 150, taxRate: 5 });
    });

    it('parses string percentages from numeric columns and ignores unparseable rates', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[{ tax_percentage: '6.25' }, { tax_percentage: 'not-a-number' }]],
      });

      const result = await new TaxService().calculateTax('client-1', 10000, DATE, 'US-TX');

      expect(result).toEqual({ taxAmount: 625, taxRate: 6.25 });
    });

    it('charges no tax on zero or negative (credit) amounts but still reports the rate', async () => {
      setupKnex({
        clients: [
          [{ is_tax_exempt: false }],
          [{ is_tax_exempt: false }],
        ],
        tax_rates: [[{ tax_percentage: 10 }], [{ tax_percentage: 10 }]],
      });
      const service = new TaxService();

      expect(await service.calculateTax('client-1', 0, DATE, 'US-NY')).toEqual({
        taxAmount: 0,
        taxRate: 10,
      });
      expect(await service.calculateTax('client-1', -5000, DATE, 'US-NY')).toEqual({
        taxAmount: 0,
        taxRate: 10,
      });
    });

    it('rounds each call independently with ceil (one extra cent on a 333-cent line at 10%)', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[{ tax_percentage: 10 }]],
      });

      const result = await new TaxService().calculateTax('client-1', 333, DATE, 'US-NY');

      // ceil(33.3) = 34: per-line ceiling policy.
      expect(result.taxAmount).toBe(34);
    });

    it('throws when no active rate exists for the region/date', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        tax_rates: [[]],
      });

      await expect(
        new TaxService().calculateTax('client-1', 10000, DATE, 'XX-ZZ')
      ).rejects.toMatchObject({
        code: 'NO_TAX_RATE',
        params: { region: 'XX-ZZ', date: DATE },
        message: `No active tax rate(s) found for region XX-ZZ on date ${DATE}`,
      });
    });
  });

  describe('default-rate fallback (no region code)', () => {
    it('returns zero tax when the client has no default tax rate association', async () => {
      // No association and no tenant default to plan one from: no rates at all.
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        client_tax_rates: [[], []],
        tenant_settings: [[]],
        tax_rates: [[], []],
      });

      const result = await new TaxService().calculateTax('client-1', 10000, DATE);

      expect(result).toEqual({ taxAmount: 0, taxRate: 0 });
    });

    it('refuses and names the default rate when it is inactive and its region has no other', async () => {
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        client_tax_rates: [[{ tax_rate_id: 'rate-1' }]],
        // The charging query, the description of the rate, then its region's rates.
        tax_rates: [
          [],
          [{
            tax_rate_id: 'rate-1', description: 'New York Tax', tax_percentage: '8.8750',
            region_code: 'US-NY', start_date: '2020-01-01', is_active: false,
          }],
          [],
        ],
        tax_regions: [[{ region_name: 'New York', is_active: true }]],
      });

      await expect(new TaxService().calculateTax('client-1', 10000, DATE)).rejects.toMatchObject({
        code: 'INVALID_DEFAULT_TAX_RATE',
        params: { rate: 'New York Tax 8.875% (US-NY)', rateProblem: 'inactive' },
      });
    });

    it('calculates simple tax from the default rate with ceil rounding', async () => {
      vi.mocked(ClientTaxSettings.getTaxRateThresholds).mockResolvedValue([]);
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        client_tax_rates: [[{ tax_rate_id: 'rate-1' }]],
        tax_rates: [
          [{ tax_rate_id: 'rate-1', tax_percentage: 7.25, is_composite: false }],
        ],
      });

      // 9999 * 7.25% = 724.9275 -> ceil -> 725
      const result = await new TaxService().calculateTax('client-1', 9999, DATE);

      expect(result).toEqual({ taxAmount: 725, taxRate: 7.25 });
    });

    it('returns zero tax (but the configured rate) for non-positive amounts on the simple path', async () => {
      vi.mocked(ClientTaxSettings.getTaxRateThresholds).mockResolvedValue([]);
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        client_tax_rates: [[{ tax_rate_id: 'rate-1' }]],
        tax_rates: [
          [{ tax_rate_id: 'rate-1', tax_percentage: 7.25, is_composite: false }],
        ],
      });

      const result = await new TaxService().calculateTax('client-1', 0, DATE);

      expect(result).toEqual({ taxAmount: 0, taxRate: 7.25 });
    });
  });

  describe('rate caps (default-rate simple path)', () => {
    function setupCappedRate(cap: number | null) {
      vi.mocked(ClientTaxSettings.getTaxRateThresholds).mockResolvedValue([]);
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        client_tax_rates: [[{ tax_rate_id: 'rate-1' }]],
        tax_rates: [
          [{ tax_rate_id: 'rate-1', tax_percentage: 10, is_composite: false, cap_amount: cap }],
        ],
      });
    }

    it('charges no tax when the cap is zero (a zero cap is a supplied value)', async () => {
      setupCappedRate(0);

      const result = await new TaxService().calculateTax('client-1', 10000, DATE);

      expect(result).toEqual({ taxAmount: 0, taxRate: 10 });
    });

    it('leaves tax unchanged when it is below the cap', async () => {
      // 10000 * 10% = 1000, below a 2500 cap.
      setupCappedRate(2500);

      const result = await new TaxService().calculateTax('client-1', 10000, DATE);

      expect(result).toEqual({ taxAmount: 1000, taxRate: 10 });
    });

    it('leaves tax unchanged when it exactly equals the cap', async () => {
      setupCappedRate(1000);

      const result = await new TaxService().calculateTax('client-1', 10000, DATE);

      expect(result).toEqual({ taxAmount: 1000, taxRate: 10 });
    });

    it('clamps tax that exceeds the cap', async () => {
      // 10000 * 10% = 1000, clamped to 400.
      setupCappedRate(400);

      const result = await new TaxService().calculateTax('client-1', 10000, DATE);

      expect(result).toEqual({ taxAmount: 400, taxRate: 10 });
    });

    it('preserves uncapped behavior when cap_amount is null', async () => {
      setupCappedRate(null);

      const result = await new TaxService().calculateTax('client-1', 10000, DATE);

      expect(result).toEqual({ taxAmount: 1000, taxRate: 10 });
    });

    it('parses a bigint cap hydrated as a string', async () => {
      vi.mocked(ClientTaxSettings.getTaxRateThresholds).mockResolvedValue([]);
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        client_tax_rates: [[{ tax_rate_id: 'rate-1' }]],
        tax_rates: [
          [{ tax_rate_id: 'rate-1', tax_percentage: 10, is_composite: false, cap_amount: '350' }],
        ],
      });

      const result = await new TaxService().calculateTax('client-1', 10000, DATE);

      expect(result).toEqual({ taxAmount: 350, taxRate: 10 });
    });

    it('rejects a negative cap instead of producing negative tax', async () => {
      setupCappedRate(-1);

      await expect(new TaxService().calculateTax('client-1', 10000, DATE))
        .rejects.toThrow('Tax rate cap amount must be a non-negative whole number.');
    });

    it('rejects a fractional cap', async () => {
      setupCappedRate(10.5);

      await expect(new TaxService().calculateTax('client-1', 10000, DATE))
        .rejects.toThrow('Tax rate cap amount must be a non-negative whole number.');
    });

    it('rejects a non-numeric cap hydrated from the database', async () => {
      vi.mocked(ClientTaxSettings.getTaxRateThresholds).mockResolvedValue([]);
      setupKnex({
        clients: [[{ is_tax_exempt: false }]],
        client_tax_rates: [[{ tax_rate_id: 'rate-1' }]],
        tax_rates: [
          [{ tax_rate_id: 'rate-1', tax_percentage: 10, is_composite: false, cap_amount: 'not-a-number' }],
        ],
      });

      await expect(new TaxService().calculateTax('client-1', 10000, DATE))
        .rejects.toThrow('Tax rate cap amount must be a non-negative whole number.');
    });

    it('rejects an unsafe integer cap', async () => {
      setupCappedRate(Number.MAX_SAFE_INTEGER + 1);

      await expect(new TaxService().calculateTax('client-1', 10000, DATE))
        .rejects.toThrow('Tax rate cap amount must be a non-negative whole number.');
    });
  });
});
