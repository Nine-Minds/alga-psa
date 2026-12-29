import { spreadsheetSourceSignature } from '../src/csv/signature';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { convertSpreadsheets, inferSpreadsheetMappingFromHeaders, inspectEntitySpreadsheet } from '../src/csv/index';
import { readMoneyCell, spreadsheetMappingTargets, validateSpreadsheetMapping } from '../src/csv/mappingTargets';

let workDir: string;
beforeAll(async () => { workDir = await mkdtemp(join(tmpdir(), 'amp-mapping-test-')); });
afterAll(async () => { await rm(workDir, { recursive: true, force: true }); });

const infer = inferSpreadsheetMappingFromHeaders;
const write = async (name: string, contents: string | Buffer) => {
  const path = join(workDir, name);
  await writeFile(path, contents);
  return path;
};
/** Windows-1252 bytes, as Excel saves a CSV on a German computer. */
const windows = (text: string) => Buffer.from(text, 'latin1');

async function convert(entityType: AmpEntityType, path: string, mapping: Record<string, string>) {
  const result = await convertSpreadsheets({
    outputPath: `${path}.amp`, namespace: 'mapping-test', sourceSystem: 'csv-upload', defaultCurrency: 'EUR',
    files: [{ entityType, path, mapping }],
  }, workDir);
  expect(result.valid).toBe(true);
  const reader = new AmpSqliteReader(result.outputPath);
  try {
    return { rows: reader.allRows(entityType), extraFields: reader.allRows('custom_field_values') };
  } finally {
    reader.close();
  }
}

describe('fields of a spreadsheet', () => {
  it('lists the fields of each record type and leaves out what the converter fills itself', () => {
    const required = {
      organizations: ['name'], locations: ['name', 'organization_package_record_id'],
      contacts: ['email'], tickets: ['title'], ticket_comments: ['body', 'ticket_package_record_id'],
      assets: ['name'], products: ['name'], vendor_products: ['vendor_name'],
    } as const;
    for (const entityType of Object.keys(required) as Array<keyof typeof required>) {
      const { targets, anyOf } = spreadsheetMappingTargets(entityType);
      expect(targets.map(({ value }) => value)).not.toEqual(expect.arrayContaining(['package_record_id']));
      expect(targets.map(({ value }) => value)).not.toContain('external_identifier_namespace');
      expect(targets.map(({ value }) => value)).not.toContain('extension_json');
      expect(targets.filter((target) => target.required).map((target) => target.value).sort()).toEqual([...required[entityType]].sort());
      if (entityType === 'contacts') {
        expect(targets.map(({ value }) => value)).toEqual(expect.arrayContaining(['full_name', 'client_name']));
        expect(anyOf).toEqual([['first_name', 'last_name', 'full_name']]);
      }
    }
    const money = (entityType: AmpEntityType) => spreadsheetMappingTargets(entityType).targets.filter((target) => target.money).map((target) => target.value);
    expect(money('products').sort()).toEqual(['cost_minor', 'price_minor']);
    expect(money('vendor_products')).toEqual(['unit_cost_minor']);
  });

  it('reports all four invalid mapping categories and accepts full name', () => {
    expect(validateSpreadsheetMapping('contacts', ['A', 'B'], { A: 'email', B: 'full_name' })).toEqual([]);
    expect(validateSpreadsheetMapping('contacts', ['A', 'B', 'C'], {
      A: 'phone', B: 'phone', C: 'serial_number', D: 'email',
    })).toEqual(expect.arrayContaining([
      { code: 'unknown_header', header: 'D' },
      { code: 'unknown_target', header: 'C', target: 'serial_number' },
      { code: 'duplicate_target', header: 'B', target: 'phone' },
      { code: 'missing_required', targets: ['email'] },
      { code: 'missing_required', targets: ['first_name', 'last_name', 'full_name'] },
    ]));
  });

  it('normalizes only case and surrounding space while preserving order', () => {
    const signature = spreadsheetSourceSignature(['Name', 'Email']);
    expect(signature).toBe(spreadsheetSourceSignature(['  name', 'EMAIL ']));
    expect(signature).not.toBe(spreadsheetSourceSignature(['Email', 'Name']));
    expect(signature).not.toBe(spreadsheetSourceSignature(['Name', 'Email', 'Phone']));
  });
});

describe('German column names', () => {
  it('finds the fields of every record type a German file can fill', () => {
    expect(infer(['Firma', 'Webseite', 'Telefon', 'Branche'], 'organizations'))
      .toEqual({ Firma: 'name', Webseite: 'website', Telefon: 'phone' });
    expect(infer(['Vorname', 'Name', 'E-Mail-Adresse', 'Kunde', 'Funktion'], 'contacts'))
      .toEqual({ Vorname: 'first_name', Name: 'last_name', 'E-Mail-Adresse': 'email', Kunde: 'client_name', Funktion: 'title' });
    expect(infer(['Gerätename', 'Seriennummer', 'Garantie bis'], 'assets'))
      .toEqual({ Gerätename: 'name', Seriennummer: 'serial_number', 'Garantie bis': 'warranty_ends_on' });
    expect(infer(['Artikelnummer', 'Bezeichnung', 'Verkaufspreis', 'Einkaufspreis', 'Währung'], 'products'))
      .toEqual({ Artikelnummer: 'sku', Bezeichnung: 'name', Verkaufspreis: 'price_minor', Einkaufspreis: 'cost_minor', Währung: 'price_currency' });
    // A distributor's list has one price, and what the MSP sells for is not it.
    expect(infer(['Lieferant', 'Artikelnummer', 'Verkaufspreis', 'Preis'], 'vendor_products'))
      .toEqual({ Lieferant: 'vendor_name', Artikelnummer: 'product_sku', Preis: 'unit_cost_minor' });
    expect(infer(['Betreff', 'Beschreibung', 'Priorität', 'Erstellt am'], 'tickets'))
      .toEqual({ Betreff: 'title', Beschreibung: 'description', Priorität: 'priority_name', 'Erstellt am': 'created_at' });
  });

  it('leaves the result of English names alone', () => {
    expect(infer(['Name', 'Email', 'Telefon', 'Phone'], 'contacts')).toEqual({ Name: 'full_name', Email: 'email', Phone: 'phone' });
  });
});

describe('inspectEntitySpreadsheet', () => {
  it('returns columns, samples, format and a proposal for a German CSV', async () => {
    const path = await write('kunden.csv', windows('Firma;Webseite;Branche\nMüller GmbH;mueller.example;Handel\n'));
    expect(await inspectEntitySpreadsheet(path, 'organizations')).toMatchObject({
      headers: ['Firma', 'Webseite', 'Branche'],
      sampleRows: [{ Firma: 'Müller GmbH', Webseite: 'mueller.example', Branche: 'Handel' }],
      mapping: { Firma: 'name', Webseite: 'website' },
      format: expect.objectContaining({ encoding: 'windows-1252', delimiter: ';' }),
    });
  });

  it('answers for a workbook, and with an empty proposal when no column is known', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Tabelle1');
    sheet.addRows([['Spalte 1', 'Spalte 2'], ['Adler AG', 'adler.example']]);
    const path = join(workDir, 'unbekannt.xlsx');
    await workbook.xlsx.writeFile(path);
    expect(await inspectEntitySpreadsheet(path, 'organizations')).toMatchObject({
      headers: ['Spalte 1', 'Spalte 2'],
      sampleRows: [{ 'Spalte 1': 'Adler AG', 'Spalte 2': 'adler.example' }],
      mapping: {},
    });
  });

  it('assigns colliding workbook headers the same unique names as CSV', async () => {
    const workbook = new ExcelJS.Workbook();
    const headers = ['Name', 'Name_1', 'Name', 'Email'];
    const values = ['Alex', 'Middle', 'Sample', 'alex@example.invalid'];
    workbook.addWorksheet('Contacts').addRows([headers, values]);
    const xlsx = join(workDir, 'repeated.xlsx');
    await workbook.xlsx.writeFile(xlsx);
    const csv = await write('repeated.csv', [headers.join(','), values.join(',')].join('\n') + '\n');
    const inspection = await inspectEntitySpreadsheet(xlsx, 'contacts');
    const csvInspection = await inspectEntitySpreadsheet(csv, 'contacts');
    expect(inspection.headers).toEqual(['Name', 'Name_1', 'Name_2', 'Email']);
    expect(inspection.sampleRows).toEqual([{ Name: 'Alex', Name_1: 'Middle', Name_2: 'Sample', Email: 'alex@example.invalid' }]);
    expect(inspection.sourceSignature).toBe(csvInspection.sourceSignature);
  });

  it('refuses a file without rows', async () => {
    await expect(inspectEntitySpreadsheet(await write('leer.csv', 'Firma;Ort\n'), 'organizations'))
      .rejects.toMatchObject({ code: 'csv_empty' });
  });
});

describe('amounts', () => {
  const products = { Preis: 'price_minor', EK: 'cost_minor', Währung: 'price_currency' };
  const read = (row: Record<string, string>, header = 'Preis', options = {}) => readMoneyCell(row, header, products, options);

  it('shows an amount as the converter reads it', () => {
    expect(read({ Preis: '12.50', Währung: 'USD' }, 'Preis', { decimalMark: 'point' })).toEqual({ ok: true, minor: 1250, currency: 'USD' });
    expect(read({ Preis: '1.250,00', Währung: 'EUR' }, 'Preis', { decimalMark: 'comma' })).toEqual({ ok: true, minor: 125000, currency: 'EUR' });
    // The cost column has no currency of its own and takes that of the price.
    expect(read({ EK: '1250', Währung: 'JPY' }, 'EK', { defaultCurrency: 'EUR' })).toEqual({ ok: true, minor: 1250, currency: 'JPY' });
    expect(read({ Preis: '12.50', Währung: '' }, 'Preis', { defaultCurrency: 'EUR' })).toEqual({ ok: true, minor: 1250, currency: 'EUR' });
  });

  it('says why an amount is left out', () => {
    expect(read({ Preis: '1.250', Währung: 'EUR' }, 'Preis', { decimalMark: 'comma' })).toEqual({ ok: false, reason: 'ambiguous' });
    expect(read({ Preis: '12.50', Währung: 'Taler' })).toEqual({ ok: false, reason: 'currency' });
    expect(read({ Preis: '12.50', Währung: '' })).toEqual({ ok: false, reason: 'no_currency' });
    expect(read({ Preis: 'auf Anfrage', Währung: 'EUR' }).ok).toBe(false);
  });

  it('imports the same amount for a column mapped by hand, even one named after the stored field', async () => {
    const english = await write('prices.csv', 'Item,price_minor,Cur\nRouter,12.50,EUR\nTaxi,1250.00,EUR\n');
    const mapping = { Item: 'name', price_minor: 'price_minor', Cur: 'price_currency' };
    expect((await convert('products', english, mapping)).rows.map((row) => row.price_minor)).toEqual([1250, 125000]);

    const german = await write('preise.csv', windows('Ware;Betrag;Whg\nRouter;12,50;EUR\nTaxi;1.250,00;EUR\nLampe;12.50;EUR\nKabel;1.250;EUR\n'));
    const { rows } = await convert('products', german, { Ware: 'name', Betrag: 'price_minor', Whg: 'price_currency' });
    // The last one can mean either and is left out.
    expect(rows.map((row) => row.price_minor)).toEqual([1250, 125000, 1250, null]);
  });
});

it('converts a file with no known column by the mapping the user made, and keeps the rest as extra fields', async () => {
  const path = await write('spalten.csv', windows('Spalte 1;Spalte 2;Größe\nMüller GmbH;mueller.example;klein\n'));
  const { rows, extraFields } = await convert('organizations', path, { 'Spalte 1': 'name', 'Spalte 2': 'website' });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name: 'Müller GmbH', website: 'mueller.example' });
  expect(extraFields).toEqual([expect.objectContaining({ field_name: 'Größe', value_json: '"klein"' })]);
});

it('uses the validator and engine for the same literal source header and target catalogue', async () => {
  const path = await write('literal-header.csv', '__proto__,Adresse\nAlex Sample,alex@example.invalid\n');
  const headers = ['__proto__', 'Adresse'];
  const mapping = { ['__proto__']: 'full_name', Adresse: 'email' };
  expect(validateSpreadsheetMapping('contacts', headers, mapping)).toEqual([]);
  expect((await convert('contacts', path, mapping)).rows).toEqual([
    expect.objectContaining({ first_name: 'Alex', last_name: 'Sample', email: 'alex@example.invalid' }),
  ]);
  const invalid = { ...mapping, Adresse: 'obsolete' };
  expect(validateSpreadsheetMapping('contacts', headers, invalid)).toContainEqual({
    code: 'unknown_target', header: 'Adresse', target: 'obsolete',
  });
  await expect(convert('contacts', path, invalid)).rejects.toThrow('mapping target "obsolete"');
});

it('keeps a column named after a field the converter fills itself as an extra field', async () => {
  const path = await write('ids.csv', 'package_record_id,Extension JSON,External Identifier Namespace,Name\nr-1,{},old-psa,Acme\n');
  for (const entityType of ['organizations', 'contacts', 'products'] as const) {
    const { mapping } = await inspectEntitySpreadsheet(path, entityType);
    expect(Object.keys(mapping)).toEqual(['Name']);
    expect(validateSpreadsheetMapping(entityType, Object.keys(mapping), mapping).filter(({ code }) => code === 'unknown_target')).toEqual([]);
  }
  const { rows, extraFields } = await convert('organizations', path, (await inspectEntitySpreadsheet(path, 'organizations')).mapping);
  expect(rows).toEqual([expect.objectContaining({ name: 'Acme' })]);
  expect(extraFields.map((field) => field.field_name).sort())
    .toEqual(['Extension JSON', 'External Identifier Namespace', 'package_record_id']);
});

it('reads a German date in the warranty column', async () => {
  const path = await write('geraete.csv', windows('Gerätename;Garantie bis;Kaufdatum\nPC-1;31.12.2026;01.02.2024\nPC-2;unbekannt;\n'));
  const { rows } = await convert('assets', path, infer(['Gerätename', 'Garantie bis', 'Kaufdatum'], 'assets'));
  expect(rows[0]).toMatchObject({ name: 'PC-1', warranty_ends_on: '2026-12-31', purchase_date: '2024-02-01' });
  expect(rows[1].warranty_ends_on ?? null).toBeNull();
});

it('keeps the date cells of a German workbook by the mapping it proposes', async () => {
  const day = (year: number, month: number, date: number) => new Date(Date.UTC(year, month - 1, date));
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Geräte');
  sheet.addRow(['Asset Name', 'Seriennummer', 'Kaufdatum', 'Garantie bis', 'Geprüft']);
  sheet.addRow(['PC-1', 'SN-1', day(2024, 2, 1), day(2026, 12, 31), day(2025, 5, 6)]);
  // A warranty end is often computed from the purchase date.
  const computed = { formula: 'EDATE(C3,36)', result: day(2027, 3, 15) };
  sheet.addRow(['PC-2', 'SN-2', day(2024, 3, 15), computed, computed]);
  for (const cell of ['D3', 'E3']) sheet.getCell(cell).numFmt = 'dd.mm.yyyy';
  const path = join(workDir, 'geraete.xlsx');
  await workbook.xlsx.writeFile(path);

  const { mapping } = await inspectEntitySpreadsheet(path, 'assets');
  expect(mapping).toEqual({ 'Asset Name': 'name', Seriennummer: 'serial_number', Kaufdatum: 'purchase_date', 'Garantie bis': 'warranty_ends_on' });
  const { rows, extraFields } = await convert('assets', path, mapping);
  expect(rows).toEqual([
    expect.objectContaining({ name: 'PC-1', purchase_date: '2024-02-01', warranty_ends_on: '2026-12-31' }),
    expect.objectContaining({ name: 'PC-2', purchase_date: '2024-03-15', warranty_ends_on: '2027-03-15' }),
  ]);
  expect(extraFields.map((field) => field.value_json)).toEqual(['"2025-05-06T00:00:00Z"', '"2027-03-15T00:00:00Z"']);
});
