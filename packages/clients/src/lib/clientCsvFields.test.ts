import { describe, expect, it } from 'vitest';
import { buildClientImportRow, parseClientCsvBoolean } from './clientCsvFields';

/**
 * Drives is_inactive, is_tax_exempt and auto_invoice on the client CSV import.
 * A misread here is silent: the row imports successfully with the wrong flag.
 */
describe('parseClientCsvBoolean', () => {
  it('accepts the spellings spreadsheets actually produce', () => {
    for (const value of ['true', 'TRUE', 'True', 'yes', 'YES', 'Yes', 'y', 'Y', '1', 't', 'T']) {
      expect(parseClientCsvBoolean(value), `value: ${value}`).toBe(true);
    }
  });

  it('ignores padding around the value', () => {
    for (const value of ['  true  ', '\tYes', 'y\n']) {
      expect(parseClientCsvBoolean(value), `value: ${JSON.stringify(value)}`).toBe(true);
    }
  });

  it('reads a real boolean directly', () => {
    expect(parseClientCsvBoolean(true)).toBe(true);
    expect(parseClientCsvBoolean(false)).toBe(false);
  });

  it('treats numeric 1 as true and 0 as false', () => {
    expect(parseClientCsvBoolean(1)).toBe(true);
    expect(parseClientCsvBoolean(0)).toBe(false);
  });

  it('treats the negative spellings as false', () => {
    for (const value of ['false', 'FALSE', 'no', 'N', '0', 'f']) {
      expect(parseClientCsvBoolean(value), `value: ${value}`).toBe(false);
    }
  });

  it('treats a blank or absent cell as false', () => {
    for (const value of ['', '   ', null, undefined]) {
      expect(parseClientCsvBoolean(value), `value: ${JSON.stringify(value)}`).toBe(false);
    }
  });

  it('treats unrecognised text as false rather than guessing', () => {
    for (const value of ['maybe', 'exempt', 'x', '2']) {
      expect(parseClientCsvBoolean(value), `value: ${value}`).toBe(false);
    }
  });
});

describe('buildClientImportRow', () => {
  it('leaves auto_invoice out when the CSV does not map it, so an update keeps the stored value', () => {
    const row = buildClientImportRow({ client_name: 'Contoso', notes: 'Reviewed' });
    expect(row).not.toHaveProperty('auto_invoice');
    expect(row.notes).toBe('Reviewed');
    expect(row.credit_limit).toBeUndefined();
  });

  it('treats a blank auto_invoice cell as unmapped', () => {
    expect(buildClientImportRow({ client_name: 'Contoso', auto_invoice: '' })).not.toHaveProperty('auto_invoice');
  });

  it('sends a mapped auto_invoice value', () => {
    expect(buildClientImportRow({ client_name: 'Contoso', auto_invoice: 'TRUE' }).auto_invoice).toBe(true);
    expect(buildClientImportRow({ client_name: 'Contoso', auto_invoice: 'false' }).auto_invoice).toBe(false);
  });

  it('keeps the existing is_inactive / is_tax_exempt / credit_limit shaping', () => {
    const row = buildClientImportRow({ client_name: 'Contoso', is_inactive: 'TRUE', credit_limit: '250' });
    expect(row.is_inactive).toBe(true);
    expect(row.is_tax_exempt).toBe(false);
    expect(row.credit_limit).toBe(250);
  });
});
