import { describe, expect, it } from 'vitest';
import { parseCSV } from '@alga-psa/core/csvParser';
import { toCsv } from '@alga-psa/ui/lib/csv';
import { buildInventoryValueCsv, type InventoryValueCsvLabels } from './inventoryValueCsv';
import type { InventoryValueDetailReport } from '../actions/inventoryReportingActions';

const LABELS: InventoryValueCsvLabels = {
  product: 'Product',
  sku: 'SKU',
  location: 'Location',
  serialized: 'Serialized',
  quantity: 'On hand',
  unitCost: 'Unit cost',
  value: 'Value at cost',
  currency: 'Currency',
  totalsRow: 'Total',
  yes: 'Yes',
  no: 'No',
  perUnit: 'Per unit',
  unassignedLocation: 'No location',
};

const report = (overrides: Partial<InventoryValueDetailReport> = {}): InventoryValueDetailReport => ({
  rows: [
    {
      service_id: 's1',
      service_name: 'Widget',
      sku: 'WDG-1',
      location_id: 'l1',
      location_name: 'Warehouse',
      is_serialized: false,
      quantity: 10,
      unit_cost: 1500,
      value_cents: 15000,
      currency_code: 'USD',
    },
    {
      service_id: 's2',
      service_name: 'Laptop',
      sku: null,
      location_id: 'unassigned',
      location_name: 'unassigned',
      is_serialized: true,
      quantity: 2,
      unit_cost: null,
      value_cents: 200000,
      currency_code: 'EUR',
    },
  ],
  totals: [
    { currency_code: 'EUR', quantity: 2, value_cents: 200000 },
    { currency_code: 'USD', quantity: 10, value_cents: 15000 },
  ],
  ...overrides,
});

describe('buildInventoryValueCsv', () => {
  it.each(['=', '+', '-', '@', '\t', '\r'])('exports product text starting with %j and preserves signed values', prefix => {
    const service_name = `${prefix}Service, "desk"`;
    const fixture = report({ rows: [{ ...report().rows[0], service_name, value_cents: -500 }] });
    const [, row] = parseCSV(toCsv(buildInventoryValueCsv(fixture, LABELS))) as string[][];
    expect(row[0]).toBe(`'${service_name}`);
    expect(row[6]).toBe('-5.00');
  });

  it.each([['JPY', 10000, '10000'], ['KWD', 1500, '1.500']] as const)(
    'uses the %s exponent for unit cost, value and totals', (currency_code, value_cents, text) => {
      const total = { currency_code, value_cents, quantity: 1 };
      const rows = [{ ...report().rows[0], ...total, unit_cost: value_cents }];
      const lines = toCsv(buildInventoryValueCsv({ rows, totals: [total] }, LABELS)).split('\n');
      expect(lines[1]).toContain(`,1,${text},${text},${currency_code}`);
      expect(lines[2]).toBe(`Total,,,,1,,${text},${currency_code}`);
    },
  );

  it('writes a row per product and location, then one totals row per currency', () => {
    const lines = toCsv(buildInventoryValueCsv(report(), LABELS)).split('\n');

    expect(lines[0]).toBe('Product,SKU,Location,Serialized,On hand,Unit cost,Value at cost,Currency');
    expect(lines[1]).toBe('Widget,WDG-1,Warehouse,No,10,15.00,150.00,USD');
    // A serialized row has no single unit cost: each unit carries its own.
    // The unlocated row is labelled the way the screen labels it, never with
    // the internal `unassigned` token.
    expect(lines[2]).toBe('Laptop,,No location,Yes,2,Per unit,2000.00,EUR');
    expect(lines[3]).toBe('Total,,,,2,,2000.00,EUR');
    expect(lines[4]).toBe('Total,,,,10,,150.00,USD');
  });

  it('neutralises a product name a spreadsheet would execute', () => {
    const hostile = report({
      rows: [
        {
          service_id: 's3',
          service_name: '@SUM(A1:A9)',
          sku: '-DROP',
          location_id: 'l1',
          location_name: 'Warehouse',
          is_serialized: false,
          quantity: 1,
          unit_cost: 100,
          value_cents: 100,
          currency_code: 'USD',
        },
      ],
      totals: [{ currency_code: 'USD', quantity: 1, value_cents: 100 }],
    });

    const lines = toCsv(buildInventoryValueCsv(hostile, LABELS)).split('\n');
    expect(lines[1].startsWith("'@SUM")).toBe(true);
    expect(lines[1]).toContain("'-DROP");
  });

  it('falls back to the service id when a product has no name, so a row is never anonymous', () => {
    const unnamed = report({
      rows: [{ ...report().rows[0], service_name: null }],
      totals: [{ currency_code: 'USD', quantity: 10, value_cents: 15000 }],
    });
    expect(toCsv(buildInventoryValueCsv(unnamed, LABELS)).split('\n')[1]).toMatch(/^s1,/);
  });
});
