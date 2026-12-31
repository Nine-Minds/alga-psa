import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { convertSpreadsheets, inferSpreadsheetMappingFromHeaders, inspectEntitySpreadsheet, parseXlsxSheets, parseSpreadsheet, streamSpreadsheet, fileRowOf } from '../src/csv/index';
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
    const values = (entityType: AmpEntityType) => spreadsheetMappingTargets(entityType).map((target) => target.value);
    expect(values('contacts')).toEqual(expect.arrayContaining(['full_name', 'client_name', 'first_name', 'email']));
    expect(values('organizations')).not.toContain('full_name');
    for (const entityType of ['assets', 'organizations', 'contacts', 'products'] as const) {
      expect(values(entityType)).not.toContain('package_record_id');
      expect(values(entityType)).not.toContain('extension_json');
    }
    const money = (entityType: AmpEntityType) => spreadsheetMappingTargets(entityType).filter((target) => target.money).map((target) => target.value);
    expect(money('products').sort()).toEqual(['cost_minor', 'price_minor']);
    expect(money('vendor_products')).toEqual(['unit_cost_minor']);
    expect(spreadsheetMappingTargets('locations').filter((target) => target.link).map((target) => target.value))
      .toEqual(['organization_package_record_id']);
  });

  it('names what is not a field and which required fields have no column', () => {
    expect(validateSpreadsheetMapping('contacts', { A: 'email', B: 'full_name' }))
      .toEqual({ invalidTargets: [], missingRequired: { allOf: [], anyOf: [] } });
    expect(validateSpreadsheetMapping('contacts', { A: 'phone', B: 'serial_number', C: 'package_record_id' })).toEqual({
      invalidTargets: ['serial_number', 'package_record_id'],
      missingRequired: { allOf: ['email'], anyOf: ['full_name', 'first_name', 'last_name'] },
    });
    expect(validateSpreadsheetMapping('organizations', {}).missingRequired).toEqual({ allOf: ['name'], anyOf: [] });
    expect(validateSpreadsheetMapping('vendor_products', { A: 'vendor_name', B: 'product_sku' }).missingRequired)
      .toEqual({ allOf: [], anyOf: [] });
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
    expect(await inspectEntitySpreadsheet(path, 'organizations')).toEqual({
      headers: ['Firma', 'Webseite', 'Branche'],
      sourceHeaders: ['Firma', 'Webseite', 'Branche'],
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
    expect(await inspectEntitySpreadsheet(path, 'organizations')).toEqual({
      headers: ['Spalte 1', 'Spalte 2'],
      sourceHeaders: ['Spalte 1', 'Spalte 2'],
      sampleRows: [{ 'Spalte 1': 'Adler AG', 'Spalte 2': 'adler.example' }],
      mapping: {},
    });
  });

  it('shares CSV suffix collision handling and keeps physical columns and row numbers in workbooks', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Contacts');
    sheet.getRow(1).values = ['Name', 'Name_1', '', 'Name', 'Name', 'Email', '__proto__'];
    sheet.getRow(3).values = ['Ada', 'Lovelace', 'ignored', 'Augusta', 'Byron', 'ada@example.com', '555'];
    const path = join(workDir, 'repeated.xlsx');
    await workbook.xlsx.writeFile(path);
    const csv = await write('repeated.csv', 'Name,Name_1,,Name,Name,Email,__proto__\n\nAda,Lovelace,ignored,Augusta,Byron,ada@example.com,555\n');
    const expected = {
      headers: ['Name', 'Name_1', 'Name_2', 'Name_3', 'Email', '__proto__'],
      sourceHeaders: ['Name', 'Name_1', '', 'Name', 'Name', 'Email', '__proto__'],
      sampleRows: [{ Name: 'Ada', Name_1: 'Lovelace', Name_2: 'Augusta', Name_3: 'Byron', Email: 'ada@example.com', ['__proto__']: '555' }],
    };
    expect(await inspectEntitySpreadsheet(csv, 'contacts')).toMatchObject(expected);
    expect(await inspectEntitySpreadsheet(path, 'contacts')).toMatchObject(expected);
    const [parsed] = await parseXlsxSheets(path);
    expect(parsed.name).toBe('Contacts');
    const streamed = await streamSpreadsheet(path);
    for (const { headers, sourceHeaders, rows } of [parsed, await parseSpreadsheet(path), streamed]) {
      expect(headers).toEqual(expected.headers);
      expect(sourceHeaders).toEqual(expected.sourceHeaders);
      const records = [];
      for await (const row of rows) records.push(row);
      expect(records).toEqual(expected.sampleRows);
      expect(fileRowOf(records[0])).toBe(3);
    }
    const { rows } = await convert('contacts', path, { Name: 'first_name', Name_1: 'last_name', Name_2: 'title', Email: 'email', ['__proto__']: 'phone' });
    expect(rows).toEqual([expect.objectContaining({
      first_name: 'Ada', last_name: 'Lovelace', title: 'Augusta', email: 'ada@example.com', phone: '555',
    })]);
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

it('keeps a column named after a field the converter fills itself as an extra field', async () => {
  const path = await write('ids.csv', 'package_record_id,Extension JSON,External Identifier Namespace,Name\nr-1,{},old-psa,Acme\n');
  for (const entityType of ['organizations', 'contacts', 'products'] as const) {
    const { mapping } = await inspectEntitySpreadsheet(path, entityType);
    expect(Object.keys(mapping)).toEqual(['Name']);
    expect(validateSpreadsheetMapping(entityType, mapping).invalidTargets).toEqual([]);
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
