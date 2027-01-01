// @vitest-environment node

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { stockUnitCsvHeaders } from './stockUnitsCsv';
import { toCsv } from '@alga-psa/ui/lib/csv';
import type { MarginReport, WriteOffReportData } from '../actions';

/**
 * The three inventory reports are mounted in the reports hub now, which means its Export CSV button
 * needs a document from each — these are the documents. Money stays in cents and percents stay
 * numbers: a spreadsheet can add those up, where "R 1 234,50" cannot.
 *
 * Only the pure builders are exercised, so the action module is stubbed the way
 * MarginReport.hosted.test.tsx stubs it — importing it for real pulls withAuth, and with it
 * next-auth's `import "next/server"`, into a package whose test lane does not alias it.
 */
vi.mock('../actions', () => ({
  marginReport: vi.fn(),
  writeOffReport: vi.fn(),
  getGhostUsageReport: vi.fn(),
  setGhostUsageDisposition: vi.fn(),
}));

const { buildMarginCsv } = await import('./MarginReport');
const { buildWriteOffsCsv } = await import('./WriteOffsReport');
const { buildGhostUsageCsv } = await import('./GhostUsageReport');

const t = ((key: string, fallback?: string) => fallback ?? key) as never;

const marginReport = {
  currency_code: 'USD',
  total_revenue_cents: 150_00,
  total_cogs_cents: 90_00,
  total_margin_cents: 60_00,
  total_margin_pct: 40,
  rows: [
    {
      service_id: 'svc-1',
      service_name: 'Laptop dock',
      sku: 'DOCK-1',
      qty_sold: 3,
      revenue_cents: 150_00,
      cogs_cents: 90_00,
      margin_cents: 60_00,
      margin_pct: 40,
    },
  ],
} as unknown as MarginReport;

const writeOffs = {
  from: '2026-03-01T00:00:00.000Z',
  to: '2026-03-31T00:00:00.000Z',
  currency_code: 'USD',
  total_losses_cents: -5_000,
  total_gains_cents: 1_000,
  net_cents: -4_000,
  truncated: false,
  by_user: [
    { user_id: 'u-1', name: 'Dorothy Gale', events: 2, losses_cents: -5_000, gains_cents: 1_000, net_cents: -4_000 },
  ],
  rows: [
    {
      movement_id: 'm-1',
      created_at: '2026-03-04T10:00:00.000Z',
      service_name: 'Ruby slipper',
      serial_number: 'RS-7',
      location_name: 'Emerald store',
      movement_type: 'retire',
      count_session_id: null,
      quantity_delta: -1,
      value_cents: -5_000,
      reason: 'Damaged in transit',
      performed_by: 'u-1',
      performed_by_name: 'Dorothy Gale',
    },
  ],
} as unknown as WriteOffReportData;

const ghostUsage = {
  funnel: { closed_in_scope: 40, hardware_scoped: 12, with_consumption: 9, candidates: 3 },
  candidates: [
    {
      ticket_id: 'tk-1',
      ticket_number: '1042',
      title: 'Replace failed drive',
      board_name: 'Hardware',
      category_name: 'Storage',
      client_name: 'Munchkin Co',
      closed_at: '2026-03-10T09:00:00.000Z',
      closed_by_name: 'Tin Man',
      assigned_to_name: 'Scarecrow',
      ai_classification: 'hardware_missing',
      ai_confidence: 0.82,
      review_id: 'rev-1',
    },
  ],
  worklist: [],
  candidate_cap: 100,
  boards: [],
  categories: [],
} as never;

describe('inventory report CSVs', () => {
  it('exports the margin totals and a row per product', () => {
    const csv = toCsv(buildMarginCsv(marginReport, { from: '2026-03-01', to: '2026-03-31' }, t));

    expect(buildMarginCsv(marginReport, { from: '2026-03-01', to: '2026-03-31' }, t).filename).toBe(
      'margin-report-2026-03-01-2026-03-31',
    );
    expect(csv).toContain('Revenue,COGS,Margin,Margin %');
    expect(csv).toContain('15000,9000,6000,40');
    // The product cell carries the SKU the same way the printed table does.
    expect(csv).toContain('Laptop dock · DOCK-1,3,15000,9000,6000,40');
  });

  it('exports the write-off totals, the per-user split and every event', () => {
    const document = buildWriteOffsCsv(writeOffs, t);
    const csv = toCsv(document);

    expect(document.filename).toBe('write-offs-2026-03-01-2026-03-31');
    expect(csv).toContain('-5000,1000,-4000');
    expect(csv).toContain('Dorothy Gale,2,-5000,1000,-4000');
    // A reason with no comma still quotes nothing; the type is the label, not the raw enum.
    expect(csv).toContain('Ruby slipper · RS-7,Emerald store,Retired,-1,-5000,Damaged in transit,Dorothy Gale');
  });

  /**
   * `from`/`to` are tenant-local boundaries expressed in UTC: a New York
   * November 30 end is 2026-12-01T04:59:59.999Z, so slicing it named the file
   * after December. The payload's calendar dates are the window.
   */
  it('names the file after the tenant calendar window, not the UTC instants', () => {
    const newYork = {
      ...writeOffs,
      from: '2026-11-01T04:00:00.000Z',
      to: '2026-12-01T04:59:59.999Z',
      from_date: '2026-11-01',
      to_date: '2026-11-30',
    } as unknown as WriteOffReportData;

    expect(buildWriteOffsCsv(newYork, t).filename).toBe('write-offs-2026-11-01-2026-11-30');
  });

  it('exports the ghost-usage funnel and the candidates behind it', () => {
    const csv = toCsv(buildGhostUsageCsv(ghostUsage, { from: '2026-03-01', to: '2026-03-31' }, t, (iso) => iso ?? ''));

    expect(csv).toContain('Closed in window,In hardware scope,Has materials,Ghost candidates');
    expect(csv).toContain('40,12,9,3');
    expect(csv).toContain('1042,Replace failed drive,Hardware,Storage,Munchkin Co');
    expect(csv).toContain('Hardware missing');
    expect(csv).not.toContain('hardware_missing');
    // An empty worklist still gets its heading, so a reader can tell it was empty rather than missing.
    expect(csv).toContain('Confirmed — record the material');
  });
});

it.each([
  ['en', 'Serial Number,Product,MAC Address,Status,Location,Client,Warranty Expires,Unit Cost'],
  ['pt', 'Número de Série,Produto,Endereço MAC,Status,Localização,Cliente,Garantia Expira,Custo unitário'],
])('preserves the original %s stock unit CSV headers independently of table casing', (locale, expected) => {
  const file = new URL(`../../../../server/public/locales/${locale}/features/inventory.json`, import.meta.url);
  const messages = JSON.parse(readFileSync(file, 'utf8'));
  const headers = stockUnitCsvHeaders((key) => key.split('.').reduce((value, part) => value[part], messages));
  expect(headers.join(',')).toBe(expected);
});
