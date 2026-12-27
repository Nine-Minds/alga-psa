import { describe, expect, it } from 'vitest';
import { parseCSV } from '@alga-psa/core/csvParser';
import { toCsv } from '@alga-psa/ui/lib/csv';
import { buildArAgingCsv, type ArAgingCsvLabels } from '../src/components/reports/arAgingCsv';
import type { ArAgingCurrencySection } from '@alga-psa/shared/billingClients/arAgingReport';

const LABELS: ArAgingCsvLabels = {
  client: 'Client',
  currency: 'Currency',
  current: 'Current',
  d1To30: '1–30 days',
  d31To60: '31–60 days',
  d61To90: '61–90 days',
  d90Plus: '90+ days',
  total: 'Total outstanding',
  invoices: 'Open invoices',
  totalsRow: 'Total',
  sectionTitle: (currencyCode: string) => `AR aging (${currencyCode})`,
};

const HEADER = 'Client,Currency,Current,1–30 days,31–60 days,61–90 days,90+ days,Total outstanding,Open invoices';

const section = (overrides: Partial<ArAgingCurrencySection> = {}): ArAgingCurrencySection => ({
  currencyCode: 'USD',
  clients: [
    {
      clientId: 'c1',
      clientName: 'Acme Ltd',
      currencyCode: 'USD',
      buckets: { current: 1000, d1To30: 2000, d31To60: 0, d61To90: 0, d90Plus: 50000 },
      total: 53000,
      invoiceCount: 3,
      invoices: [],
    },
  ],
  totals: { current: 1000, d1To30: 2000, d31To60: 0, d61To90: 0, d90Plus: 50000 },
  total: 53000,
  invoiceCount: 3,
  ...overrides,
});

const linesOf = (sections: ArAgingCurrencySection[], labels: ArAgingCsvLabels = LABELS, asOf = '2026-12-15') =>
  toCsv(buildArAgingCsv(sections, asOf, labels)).split('\n');

describe('buildArAgingCsv', () => {
  it.each(['=', '+', '-', '@', '\t', '\r'])('exports client text starting with %j and preserves signed amounts', prefix => {
    const clientName = `${prefix}Service, "desk"`;
    const fixture = section();
    fixture.clients[0] = { ...fixture.clients[0], clientName, total: -500 };
    const [, , row] = parseCSV(toCsv(buildArAgingCsv([fixture], '2026-12-15', LABELS))) as string[][];
    expect(row[0]).toBe(`'${clientName}`);
    expect(row[7]).toBe('-5.00');
  });

  it.each([['JPY', 10000, '10000'], ['KWD', 1500, '1.500']] as const)(
    'uses the %s exponent for both clients and totals', (currencyCode, total, text) => {
      const buckets = { current: total, d1To30: 0, d31To60: 0, d61To90: 0, d90Plus: 0 };
      const client = { ...section().clients[0], currencyCode, buckets, total };
      const lines = linesOf([section({ currencyCode, clients: [client], totals: buckets, total })]);
      for (const line of lines.slice(2)) {
        expect(line.split(',')[2]).toBe(text);
        expect(line.split(',')[7]).toBe(text);
      }
    },
  );

  it('writes the translated header, one row per client, and a totals row per currency', () => {
    const lines = linesOf([section()]);

    expect(lines[0]).toBe('AR aging (USD)');
    expect(lines[1]).toBe(HEADER);
    expect(lines[2]).toBe('Acme Ltd,USD,10.00,20.00,0.00,0.00,500.00,530.00,3');
    expect(lines[3]).toBe('Total,USD,10.00,20.00,0.00,0.00,500.00,530.00,3');
    expect(lines).toHaveLength(4);
  });

  it('names the file for the day the balances were struck at', () => {
    expect(buildArAgingCsv([section()], '2026-11-09', LABELS).filename).toBe('ar-aging-2026-11-09');
  });

  it('keeps each currency in its own block with its own totals row', () => {
    const eur = section({
      currencyCode: 'EUR',
      clients: [
        {
          clientId: 'c2',
          clientName: 'Blume GmbH',
          currencyCode: 'EUR',
          buckets: { current: 0, d1To30: 0, d31To60: 900, d61To90: 0, d90Plus: 0 },
          total: 900,
          invoiceCount: 1,
          invoices: [],
        },
      ],
      totals: { current: 0, d1To30: 0, d31To60: 900, d61To90: 0, d90Plus: 0 },
      total: 900,
      invoiceCount: 1,
    });

    const lines = linesOf([section(), eur]);
    // A blank line separates the blocks, so the two currencies read as two tables rather than one
    // column of figures that could be summed.
    expect(lines[4]).toBe('');
    expect(lines[5]).toBe('AR aging (EUR)');
    expect(lines[7]).toContain('Blume GmbH,EUR');
    expect(lines[8]).toBe('Total,EUR,0.00,0.00,9.00,0.00,0.00,9.00,1');
  });

  it('neutralises a client name a spreadsheet would execute, and quotes one holding a comma', () => {
    const hostile = section({
      clients: [
        {
          clientId: 'c3',
          clientName: '=HYPERLINK("http://evil","pay here")',
          currencyCode: 'USD',
          buckets: { current: 100, d1To30: 0, d31To60: 0, d61To90: 0, d90Plus: 0 },
          total: 100,
          invoiceCount: 1,
          invoices: [],
        },
        {
          clientId: 'c4',
          clientName: 'Smith, Jones & Co',
          currencyCode: 'USD',
          buckets: { current: 200, d1To30: 0, d31To60: 0, d61To90: 0, d90Plus: 0 },
          total: 200,
          invoiceCount: 1,
          invoices: [],
        },
      ],
    });

    const lines = linesOf([hostile]);
    expect(lines[2]).toMatch(/^"'=HYPERLINK/);
    expect(lines[3]).toMatch(/^"Smith, Jones & Co",USD/);
  });

  it('escapes a localized column name that holds a comma', () => {
    expect(linesOf([section()], { ...LABELS, total: 'Total, outstanding' })[1]).toContain('"Total, outstanding"');
  });
});
