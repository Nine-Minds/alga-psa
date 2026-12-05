import { describe, expect, it } from 'vitest';
import { buildArAgingCsv, type ArAgingCsvLabels } from '../src/components/reports/arAgingCsv';
import type { ArAgingCurrencySection } from '@alga-psa/shared/billingClients/billingProfileAr';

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
};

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

describe('buildArAgingCsv', () => {
  it('writes the translated header, one row per client, and a totals row per currency', () => {
    const csv = buildArAgingCsv([section()], LABELS);
    const lines = csv.split('\n');

    expect(lines[0]).toBe('Client,Currency,Current,1–30 days,31–60 days,61–90 days,90+ days,Total outstanding,Open invoices');
    expect(lines[1]).toBe('Acme Ltd,USD,10.00,20.00,0.00,0.00,500.00,530.00,3');
    expect(lines[2]).toBe('Total,USD,10.00,20.00,0.00,0.00,500.00,530.00,3');
    expect(lines).toHaveLength(3);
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

    const lines = buildArAgingCsv([section(), eur], LABELS).split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[3]).toContain('Blume GmbH,EUR');
    expect(lines[4]).toBe('Total,EUR,0.00,0.00,9.00,0.00,0.00,9.00,1');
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

    const lines = buildArAgingCsv([hostile], LABELS).split('\n');
    expect(lines[1]).toMatch(/^"'=HYPERLINK/);
    expect(lines[2]).toMatch(/^"Smith, Jones & Co",USD/);
  });

  it('escapes a localized column name that holds a comma', () => {
    const csv = buildArAgingCsv([section()], { ...LABELS, total: 'Total, outstanding' });
    expect(csv.split('\n')[0]).toContain('"Total, outstanding"');
  });
});
