import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import type { IQuoteItem } from '@alga-psa/types';

const { writes } = vi.hoisted(() => ({ writes: new Map<string, Record<string, any>[]>() }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (table: string) => ({
      insert: async (rows: Record<string, any>[]) => { writes.set(table, rows); },
    }),
  }),
}));

import { insertQuoteContractLines } from '../quoteToContractLines';
import { resolveFixedLineRate } from '../resolveFixedLineRate';

// Catalog reads and schema discovery only; all inserted records are retained so
// the engine rate resolver can consume exactly what the shared builder writes.
const db = (() => {
  const query: any = {};
  query.where = query.whereIn = () => query;
  query.select = async () => [];
  query.columnInfo = async () => Object.fromEntries([
    'tenant', 'contract_line_id', 'service_id', 'quantity', 'custom_rate', 'created_at', 'updated_at',
  ].map((key) => [key, {}]));
  return query;
}) as unknown as Knex;

function item(frequency: string, overrides: Partial<IQuoteItem> = {}): IQuoteItem {
  return {
    quote_item_id: `item-${frequency}`,
    service_id: `service-${frequency}`,
    description: frequency,
    billing_method: 'fixed',
    billing_frequency: frequency,
    quantity: 3,
    unit_price: 30000,
    is_recurring: true,
    ...overrides,
  } as IQuoteItem;
}

async function convert(items: IQuoteItem[], cycle = 'monthly') {
  return insertQuoteContractLines(db, 'tenant-1', {
    recurringItems: items,
    contractId: 'contract-1',
    billingFrequency: 'monthly',
    clientBillingCycle: cycle,
    nowIso: '2026-11-25T00:00:00.000Z',
  });
}

describe('shared quote builder preserves cadence and quantity together', () => {
  beforeEach(() => writes.clear());

  it('keeps matching siblings on client cadence and bills the divergent quantity at its quoted frequency', async () => {
    await convert([item('monthly'), item('quarterly'), item('annually')]);
    const lines = writes.get('contract_lines')!;
    expect(lines.map(({ cadence_owner, billing_frequency, custom_rate }) => ({
      cadence_owner, billing_frequency, custom_rate,
    }))).toEqual([
      { cadence_owner: 'client', billing_frequency: 'monthly', custom_rate: null },
      { cadence_owner: 'contract', billing_frequency: 'quarterly', custom_rate: null },
      { cadence_owner: 'contract', billing_frequency: 'annually', custom_rate: null },
    ]);

    for (const line of lines) {
      const config = writes.get('contract_line_service_configuration')!
        .find((row) => row.contract_line_id === line.contract_line_id)!;
      const fixed = writes.get('contract_line_service_fixed_config')!
        .find((row) => row.config_id === config.config_id)!;
      expect(fixed).toMatchObject({ base_rate: 30000, pricing_basis: 'unit', base_rate_basis: 'per_unit' });
      expect(config.quantity).toBe(3);
      const resolved = resolveFixedLineRate({
        line: { contract_line_id: line.contract_line_id, custom_rate: line.custom_rate },
        planServices: [{
          service_id: config.service_id,
          config_id: config.config_id,
          configuration_quantity: config.quantity,
          service_base_rate: fixed.base_rate,
          base_rate_basis: fixed.base_rate_basis,
          pricing_basis: fixed.pricing_basis,
          base_rate_provenance: fixed.rate_provenance,
        }],
        schedules: [], revisions: [], catalogPrices: [],
        period: { start: '2026-11-01', end: '2026-12-01' }, currency: 'USD',
      });
      expect(resolved.line.rateCents).toBe(90000);
    }
  });

  it('retains the quoted bundle amount and metered rates on their own schedules', async () => {
    await convert([
      item('quarterly', { quantity: 2.5 }),
      item('annually', { billing_method: 'hourly', unit_price: 15000 }),
      item('semi-annually', { billing_method: 'usage', unit_price: 250 }),
    ]);
    expect(writes.get('contract_lines')!.map((line) => [
      line.cadence_owner, line.billing_frequency, line.custom_rate, line.billing_timing,
    ])).toEqual([
      ['contract', 'quarterly', 75000, 'advance'],
      ['contract', 'annually', null, 'arrears'],
      ['contract', 'semi-annually', null, 'arrears'],
    ]);
    expect(writes.get('contract_line_service_hourly_configs')![0].hourly_rate).toBe(15000);
    expect(writes.get('contract_line_service_usage_config')![0].base_rate).toBe(250);
  });

  it.each(['weekly', 'bi-weekly'])('permits a matching %s client cycle', async (cycle) => {
    await convert([item(cycle)], cycle);
    expect(writes.get('contract_lines')![0]).toMatchObject({ cadence_owner: 'client', billing_frequency: cycle });
  });

  it.each(['weekly', 'bi-weekly'])('refuses divergent %s before writing any sibling', async (cycle) => {
    await expect(convert([item('monthly'), item(cycle)]))
      .rejects.toThrow(/monthly.*monthly, quarterly, semi-annually, and annual/);
    expect(writes.size).toBe(0);
  });
});
