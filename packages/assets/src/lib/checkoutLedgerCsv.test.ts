import { parseCSV } from '@alga-psa/core/csvParser';
import { describe, expect, it } from 'vitest';
import { toCsv } from '@alga-psa/ui/lib/csv';
import type { CheckoutLedgerExportRow } from './checkoutLedger';
import { buildCheckoutLedgerCsv, checkoutLedgerCsvFilename, csvDate, csvDue, type CheckoutLedgerCsvLabels } from './checkoutLedgerCsv';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/i;

const labels: CheckoutLedgerCsvLabels = {
  headers: {
    item: 'Item', itemKind: 'Item kind', quantity: 'Quantity', holder: 'Holder', holderKind: 'Holder kind', client: 'Client',
    checkedOut: 'Checked out', checkedOutBy: 'Checked out by', due: 'Due', checkedIn: 'Checked in', status: 'Status',
    acceptance: 'Acceptance', source: 'Source', note: 'Note',
  },
  itemKind: (k) => ({ asset: 'Asset', license: 'License', product: 'Product' })[k],
  holderKind: (k) => k[0].toUpperCase() + k.slice(1),
  status: (state, overdue) => (state === 'closed' ? 'Closed' : overdue ? 'Overdue' : 'Open'),
  acceptance: (s) => s,
  source: (s) => s,
};

const row = (over: Partial<CheckoutLedgerExportRow> = {}): CheckoutLedgerExportRow => ({
  item_kind: 'asset', item_name: 'Laptop 14', quantity: 1, holder_kind: 'contact', holder_name: 'Ada Lovelace',
  client_name: 'Acme Corp', checked_out_at: '2026-11-01T15:30:00.000Z', checked_out_by_name: 'Dee Dispatcher',
  expected_checkin_at: '2026-11-15T00:00:00.000Z', checked_in_at: null, state: 'open', acceptance_state: 'pending',
  source: 'manual', checkout_note: 'Spare', is_overdue: true, ...over,
});

describe('buildCheckoutLedgerCsv (F069)', () => {
  it('has a readable header row, display names and formatted dates, and no id column or UUID', () => {
    const doc = buildCheckoutLedgerCsv([row(), row({ item_kind: 'license', item_name: 'Office 365', holder_kind: 'user', holder_name: 'Sam Tech', is_overdue: false, state: 'closed', checked_in_at: '2026-11-20T09:00:00.000Z' })], labels, new Date('2026-12-15T12:00:00Z'));
    expect(doc.filename).toBe('checkouts-2026-12-15');
    const text = toCsv(doc);
    const [header, first, second] = text.split('\n');
    expect(header).toBe('Item,Item kind,Quantity,Holder,Holder kind,Client,Checked out,Checked out by,Due,Checked in,Status,Acceptance,Source,Note');
    expect(header.toLowerCase()).not.toContain('_id');
    expect(first).toBe('Laptop 14,Asset,1,Ada Lovelace,Contact,Acme Corp,2026-11-01,Dee Dispatcher,2026-11-15,,Overdue,pending,manual,Spare');
    expect(second).toContain('Office 365,License,1,Sam Tech,User');
    expect(second).toContain(',Closed,');
    expect(text).not.toMatch(UUID);
  });

  it.each(['=', '+', '-', '@', '\t', '\r'])('neutralizes checkout text starting with %j', prefix => {
    const label = `${prefix}Asset, "North"`;
    const csv = toCsv(buildCheckoutLedgerCsv([row({ item_name: label, checkout_note: label, quantity: 2 })], labels));
    expect(parseCSV(csv, { header: true })).toEqual([
      expect.objectContaining({ Item: `'${label}`, Note: `'${label}`, Quantity: '2' }),
    ]);
  });

  it('leaves unresolved names empty rather than printing anything id-like', () => {
    const text = toCsv(buildCheckoutLedgerCsv([row({ item_name: null, holder_name: null, client_name: null })], labels));
    expect(text.split('\n')[1].startsWith(',Asset,1,,Contact,,')).toBe(true);
    expect(text).not.toMatch(UUID);
  });

  it('formats a timed deadline with its UTC time and a date-only deadline bare', () => {
    expect(csvDue('2026-11-15T00:00:00.000Z')).toBe('2026-11-15');
    expect(csvDue('2026-11-15T16:45:00.000Z')).toBe('2026-11-15 16:45 UTC');
    expect(csvDue(null)).toBe('');
    expect(csvDate('nope')).toBe('');
    expect(checkoutLedgerCsvFilename(new Date('2026-01-02T00:00:00Z'))).toBe('checkouts-2026-01-02');
  });
});
