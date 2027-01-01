import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractZipEntry, readZipDirectory } from '@alga-psa/migration-sdk';
import type { AmpPackageRows } from '@alga-psa/migration-spec';
import { writeCsvBundle, neutralizeCsvInjection, sanitizedFileEntryName } from '@alga-psa/jobs/lib/migrations/csvBundle';

let scratch: string;

const manifest = {
  packageId: 'pkg-0001',
  formatVersion: '2.1.0',
  producerName: 'alga-export',
  producerVersion: '1.0.0',
  exportStartedAt: '2026-12-07T10:00:00.000Z',
  exportCompletedAt: '2026-12-07T10:01:00.000Z',
};

/** Read a bundle entry back as text, through the same verified extractor the importer uses. */
const entryText = async (bundlePath: string, name: string): Promise<string> => {
  const entry = readZipDirectory(bundlePath, 50_000).find(candidate => candidate.name === name);
  if (!entry) throw new Error(`${name} is not in the bundle`);
  const destination = join(scratch, `read-${createHash('sha256').update(name).digest('hex')}`);
  extractZipEntry(bundlePath, entry, destination, { maxBytes: 64 * 1024 * 1024 });
  return readFile(destination, 'utf8');
};

/** Minimal RFC 4180 parser, so the assertions read the file the way a spreadsheet does. */
const parseCsv = (content: string): string[][] => {
  const text = content.replace(/^﻿/, '');
  const rows: string[][] = [[]];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') { field += '"'; index += 1; continue; }
      if (character === '"') { quoted = false; continue; }
      field += character;
      continue;
    }
    if (character === '"') { quoted = true; continue; }
    if (character === ',') { rows[rows.length - 1].push(field); field = ''; continue; }
    if (character === '\r' && text[index + 1] === '\n') {
      rows[rows.length - 1].push(field); field = ''; rows.push([]); index += 1; continue;
    }
    field += character;
  }
  if (field.length > 0 || rows[rows.length - 1].length > 0) rows[rows.length - 1].push(field);
  return rows.filter(row => row.length > 1 || (row.length === 1 && row[0] !== ''));
};

const baseRows = (): AmpPackageRows => ({
  organizations: [
    { package_record_id: 'org-1', source_record_id: '1', external_identifier_namespace: 'alga:t', name: 'Wonderland Ltd', created_at: '2026-01-01T00:00:00.000Z', updated_at: null },
  ],
  contacts: [
    {
      package_record_id: 'contact-1', source_record_id: 'c1', external_identifier_namespace: 'alga:t',
      organization_package_record_id: 'org-1', first_name: 'Alice', last_name: 'Liddell',
      email: 'alice@example.invalid', created_at: '2026-01-02T03:04:05.000Z', updated_at: null,
    },
  ],
  exclusions: [
    { package_record_id: 'secret-1', reason: 'secret', detail: 'Credential vault material is never exported.' },
  ],
});

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'csv-bundle-test-'));
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('CSV bundle layout', () => {
  it.each([false, true])('preserves business paths when includeFiles is %s', async (includeFiles) => {
    const entities = ['document_folders', 'document_folder_rules', 'software_installations'] as const;
    const rows = Object.fromEntries(entities.map(entity => [entity, [
      { package_record_id: `${entity}:1`, path: '/Customers/Archive' },
    ]])) as unknown as AmpPackageRows;
    const bundle = await writeCsvBundle({ rows, attachments: [], includeFiles, manifest });
    try {
      for (const entity of entities) {
        const [header, record] = parseCsv(await entryText(bundle.path, `${entity}.csv`));
        expect(record[header.indexOf('path')]).toBe('/Customers/Archive');
      }
    } finally {
      await bundle.dispose();
    }
  });

  it('writes one CSV per non-empty entity and none for empty ones', async () => {
    const bundle = await writeCsvBundle({ rows: baseRows(), attachments: [], includeFiles: false, manifest });
    try {
      const names = readZipDirectory(bundle.path, 50_000).map(entry => entry.name).sort();
      expect(names).toEqual(['README.txt', 'contacts.csv', 'exclusions.csv', 'manifest.json', 'organizations.csv']);
      expect(names).not.toContain('tickets.csv');
    } finally {
      await bundle.dispose();
    }
  });

  it('agrees with the manifest and the snapshot on per-entity counts', async () => {
    const rows = baseRows();
    const bundle = await writeCsvBundle({ rows, attachments: [], includeFiles: false, manifest });
    try {
      const manifestJson = JSON.parse(await entryText(bundle.path, 'manifest.json'));
      expect(manifestJson.package_id).toBe('pkg-0001');
      expect(manifestJson.export_started_at).toBe(manifest.exportStartedAt);
      expect(manifestJson.row_counts).toEqual({ organizations: 1, contacts: 1 });
      expect(bundle.rowCounts.contacts).toBe((rows.contacts ?? []).length);
      expect(parseCsv(await entryText(bundle.path, 'contacts.csv')).length - 1).toBe(1);
    } finally {
      await bundle.dispose();
    }
  });

  /**
   * A declared inventory attribute is the tenant's own data, and the counts the
   * Exports screen shows come from the same snapshot: an auxiliary table with
   * rows and no file in the bundle made the screen name records the artifact
   * did not contain.
   */
  it('writes a record type that waits on disk like any other, line breaks and all', async () => {
    const path = join(scratch, 'audit_entries.ndjson');
    // A JSON text may hold these separators, which some line readers split at.
    const note = 'one\u2028two\u2029three\nfour';
    const entries = Array.from({ length: 1_201 }, (_unused, index) => ({ package_record_id: `audit-${index}`, source_record_id: String(index), occurred_at: '2026-01-02T03:04:05.123456Z',
      operation: index ? 'invoice_finalized' : '=cmd()', record_type: 'invoices', record_source_id: `gone-${index}`, actor_name: null, changes: JSON.stringify({ note }) }));
    await writeFile(path, entries.map(entry => `${JSON.stringify(entry)}\n`).join(''));
    const bundle = await writeCsvBundle({ rows: baseRows(), attachments: [], includeFiles: false, manifest,
      streamed: [{ table: 'audit_entries', path, count: entries.length }] });
    try {
      const [header, ...rows] = parseCsv(await entryText(bundle.path, 'audit_entries.csv'));
      const cell = (row: string[], column: string) => row[header.indexOf(column)];
      expect(rows.map(row => cell(row, 'package_record_id'))).toEqual(entries.map(entry => entry.package_record_id));
      expect(cell(rows[0], 'operation')).toBe("'=cmd()");
      expect(cell(rows[7], 'occurred_at')).toBe('2026-01-02T03:04:05.123456Z');
      expect(JSON.parse(cell(rows[1_200], 'changes'))).toEqual({ note });
      expect(await entryText(bundle.path, 'README.txt')).toContain('audit_entries.csv');
    } finally { await bundle.dispose(); }
  });

  it('writes a CSV for every auxiliary table that has rows', async () => {
    const rows = {
      ...baseRows(),
      custom_field_values: [
        { package_record_id: 'asset-field:0', entity_type: 'assets', entity_package_record_id: 'asset-1', field_name: 'warranty_vendor', value_json: '"Tweedledum Supplies"' },
      ],
      package_diagnostics: [
        { package_record_id: 'diagnostic-0', code: 'TEXT_TRUNCATED', severity: 'warning', message: 'A comment body was truncated to the AMP text limit.', entity_type: 'ticket_comments', entity_package_record_id: 'comment-1' },
      ],
    } as AmpPackageRows;
    const bundle = await writeCsvBundle({ rows, attachments: [], includeFiles: false, manifest });
    try {
      const names = readZipDirectory(bundle.path, 50_000).map(entry => entry.name);
      expect(names).toContain('custom_field_values.csv');
      expect(names).toContain('package_diagnostics.csv');
      // Auxiliary tables with a shape of their own keep their own files.
      expect(names).not.toContain('exclusions_table.csv');

      const values = parseCsv(await entryText(bundle.path, 'custom_field_values.csv'));
      expect(values[0]).toEqual(['package_record_id', 'entity_type', 'entity_package_record_id', 'field_name', 'value_json']);
      expect(values[1]).toEqual(['asset-field:0', 'assets', 'asset-1', 'warranty_vendor', '"Tweedledum Supplies"']);
      expect(bundle.rowCounts.custom_field_values).toBe(1);
      expect(JSON.parse(await entryText(bundle.path, 'manifest.json')).row_counts).toMatchObject({
        custom_field_values: 1,
        package_diagnostics: 1,
      });
      expect(await entryText(bundle.path, 'README.txt')).toContain('custom_field_values.csv');
    } finally {
      await bundle.dispose();
    }
  });

  it('lists every exclusion with its reason, and explains the layout', async () => {
    const bundle = await writeCsvBundle({ rows: baseRows(), attachments: [], includeFiles: false, manifest });
    try {
      const exclusions = parseCsv(await entryText(bundle.path, 'exclusions.csv'));
      expect(exclusions[0]).toEqual(['reason', 'detail', 'entity_type', 'entity_package_record_id']);
      expect(exclusions[1][0]).toBe('secret');
      expect(exclusions[1][1]).toContain('Credential vault');
      expect(await entryText(bundle.path, 'README.txt')).toContain('exclusions.csv');
    } finally {
      await bundle.dispose();
    }
  });

  it('carries the referenced id and its display name side by side', async () => {
    const bundle = await writeCsvBundle({ rows: baseRows(), attachments: [], includeFiles: false, manifest });
    try {
      const [header, contact] = parseCsv(await entryText(bundle.path, 'contacts.csv'));
      expect(header[header.indexOf('organization_package_record_id') + 1]).toBe('organization_name');
      expect(contact[header.indexOf('organization_package_record_id')]).toBe('org-1');
      expect(contact[header.indexOf('organization_name')]).toBe('Wonderland Ltd');
    } finally {
      await bundle.dispose();
    }
  });

  it('round-trips non-ASCII text, quotes, commas and newlines, and leaves nulls empty', async () => {
    const rows = baseRows();
    rows.organizations = [
      {
        package_record_id: 'org-1', source_record_id: '1', external_identifier_namespace: 'alga:t',
        name: 'Grüße, "Mad Hatter"\nTea Room — 日本', website: null,
        created_at: '2026-01-01T00:00:00.000Z', updated_at: null,
      },
    ];
    const bundle = await writeCsvBundle({ rows, attachments: [], includeFiles: false, manifest });
    try {
      const content = await entryText(bundle.path, 'organizations.csv');
      expect(content.startsWith('﻿')).toBe(true);
      const [header, organization] = parseCsv(content);
      expect(organization[header.indexOf('name')]).toBe('Grüße, "Mad Hatter"\nTea Room — 日本');
      expect(organization[header.indexOf('website')]).toBe('');
      expect(organization[header.indexOf('created_at')]).toBe('2026-01-01T00:00:00.000Z');
    } finally {
      await bundle.dispose();
    }
  });

  it('neutralises formula cells and keeps ordinary numbers intact', async () => {
    const rows = baseRows();
    rows.tickets = [
      {
        package_record_id: 'ticket-1', source_record_id: 't1', external_identifier_namespace: 'alga:t',
        title: '=cmd|/c calc', description: '@SUM(A1)', status_name: '\there', priority_name: '-5 degrees',
        created_at: '2026-02-01T00:00:00.000Z', updated_at: null,
      },
    ];
    rows.products = [
      {
        package_record_id: 'product-1', source_record_id: 'p1', external_identifier_namespace: 'alga:t',
        name: 'Credit note', price_minor: -500, price_currency: 'USD', created_at: null, updated_at: null,
      },
    ];
    const bundle = await writeCsvBundle({ rows, attachments: [], includeFiles: false, manifest });
    try {
      const [ticketHeader, ticket] = parseCsv(await entryText(bundle.path, 'tickets.csv'));
      expect(ticket[ticketHeader.indexOf('title')]).toBe("'=cmd|/c calc");
      expect(ticket[ticketHeader.indexOf('description')]).toBe("'@SUM(A1)");
      expect(ticket[ticketHeader.indexOf('status_name')]).toBe("'\there");
      expect(ticket[ticketHeader.indexOf('priority_name')]).toBe("'-5 degrees");
      const [productHeader, product] = parseCsv(await entryText(bundle.path, 'products.csv'));
      expect(product[productHeader.indexOf('price_minor')]).toBe('-500');
    } finally {
      await bundle.dispose();
    }
  });
});

describe('CSV bundle files', () => {
  it('maps every file to an entry under files/ whose digest matches', async () => {
    const bytes = Buffer.from('the white rabbit was here');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const staged = join(scratch, 'staged-1');
    await writeFile(staged, bytes);
    const rows = baseRows();
    rows.files = [
      { package_record_id: 'files:1', source_record_id: '1', external_identifier_namespace: 'alga:t', name: 'notes.txt', media_type: 'text/plain' },
    ];
    rows.attachments = [
      { package_record_id: 'file-content:1', entity_type: 'files', entity_package_record_id: 'files:1', sha256, size: bytes.length, file_name: 'notes.txt', media_type: 'text/plain' },
    ];

    const bundle = await writeCsvBundle({
      rows,
      attachments: [{ sha256, size: bytes.length, filePath: staged }],
      includeFiles: true,
      manifest,
    });
    try {
      const [header, file] = parseCsv(await entryText(bundle.path, 'attachments.csv'));
      const path = file[header.indexOf('path')];
      expect(path).toBe('files/notes.txt');
      expect(file[header.indexOf('sha256')]).toBe(sha256);
      const entry = readZipDirectory(bundle.path, 50_000).find(candidate => candidate.name === path);
      expect(entry).toBeDefined();
      const extracted = extractZipEntry(bundle.path, entry!, join(scratch, 'out-1'), { maxBytes: 1024 });
      expect(extracted.sha256).toBe(sha256);
      // files.csv is the record view of the same byte: same path, same digest.
      const [fileHeader, fileRecord] = parseCsv(await entryText(bundle.path, 'files.csv'));
      expect(fileRecord[fileHeader.indexOf('path')]).toBe(path);
      expect(fileRecord[fileHeader.indexOf('sha256')]).toBe(sha256);
      expect(fileRecord[fileHeader.indexOf('byte_size')]).toBe(String(bytes.length));
    } finally {
      await bundle.dispose();
    }
  });

  it.each([true, false])('lists named-conversation files apart, with their bytes under protected-files/ (files %s)', async (includeFiles) => {
    const bytes = Buffer.from('for the conversation only');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const staged = join(scratch, 'staged-protected');
    await writeFile(staged, bytes);
    const rows = baseRows();
    rows.protected_files = [{ package_record_id: 'protected-file:f1', file_id: 'f1', conversation_id: 'c1', audience: 'organization_private',
      ticket_source_record_id: 't1', ticket_package_record_id: null, message_source_record_id: 'm1', file_name: '../quote.txt',
      media_type: 'text/plain', sha256, size: bytes.length }];

    const bundle = await writeCsvBundle({ rows, attachments: includeFiles ? [{ sha256, size: bytes.length, filePath: staged }] : [], includeFiles, manifest });
    try {
      const [header, file] = parseCsv(await entryText(bundle.path, 'protected_files.csv'));
      const path = file[header.indexOf('path')];
      expect(file[header.indexOf('audience')]).toBe('organization_private');
      expect(file[header.indexOf('conversation_id')]).toBe('c1');
      const entries = readZipDirectory(bundle.path, 50_000).map(entry => entry.name);
      expect(entries.filter(name => name.startsWith('files/'))).toEqual([]);
      if (includeFiles) {
        expect(path).toMatch(/^protected-files\/[^/]*quote\.txt$/);
        const entry = readZipDirectory(bundle.path, 50_000).find(candidate => candidate.name === path)!;
        expect(extractZipEntry(bundle.path, entry, join(scratch, 'out-protected'), { maxBytes: 1024 }).sha256).toBe(sha256);
      } else {
        expect(path).toBe('');
      }
      expect(JSON.parse(await entryText(bundle.path, 'manifest.json'))).toMatchObject({
        file_count: includeFiles ? 1 : 0, row_counts: { protected_files: 1 } });
      expect(await entryText(bundle.path, 'README.txt')).toContain('protected_files.csv');
    } finally {
      await bundle.dispose();
    }
  });

  it('confines hostile and duplicate names to distinct entries inside files/', () => {
    const taken = new Set<string>();
    expect(sanitizedFileEntryName('../../etc/passwd', 'fallback', taken)).toBe('files/passwd');
    expect(sanitizedFileEntryName('..\\..\\windows\\system32\\cmd.exe', 'fallback', taken)).toBe('files/cmd.exe');
    expect(sanitizedFileEntryName('notes.txt', 'fallback', taken)).toBe('files/notes.txt');
    expect(sanitizedFileEntryName('notes.txt', 'fallback', taken)).toBe('files/notes-2.txt');
    expect(sanitizedFileEntryName('notes.txt', 'fallback', taken)).toBe('files/notes-3.txt');
    expect(sanitizedFileEntryName('..', 'digest-abc', taken)).toBe('files/digest-abc');
    expect(sanitizedFileEntryName('', 'digest-def', taken)).toBe('files/digest-def');
    expect([...taken].every(name => name.startsWith('files/') && !name.includes('..'))).toBe(true);
  });

  it('prefixes only what a spreadsheet would execute', () => {
    expect(neutralizeCsvInjection('=1+1')).toBe("'=1+1");
    expect(neutralizeCsvInjection('+1')).toBe("'+1");
    expect(neutralizeCsvInjection('-1')).toBe("'-1");
    expect(neutralizeCsvInjection('@x')).toBe("'@x");
    expect(neutralizeCsvInjection('\rx')).toBe("'\rx");
    expect(neutralizeCsvInjection('Alice')).toBe('Alice');
    expect(neutralizeCsvInjection('1-2')).toBe('1-2');
  });
});

describe('CSV bundle invoice PDFs', () => {
  const invoice = (id: string) => ({ package_record_id: `invoices:${id}`, source_record_id: id, external_identifier_namespace: 'alga:t', number: `INV-${id}` });
  const read = async (includeFiles: boolean) => {
    const attachments = await Promise.all(['stored', 'rendered'].map(async content => {
      const filePath = join(scratch, `${content}.pdf`);
      await writeFile(filePath, content);
      return { sha256: createHash('sha256').update(content).digest('hex'), size: content.length, filePath };
    }));
    // Both files have one name, as two invoices with one number would give them.
    const rows = { ...baseRows(), invoices: ['1', '2', '3', '4'].map(invoice), attachments: [
      { package_record_id: 'file-content:f1', entity_type: 'files', entity_package_record_id: 'files:f1', file_name: 'Invoice.pdf', media_type: 'application/pdf', sha256: attachments[0].sha256, size: 6 },
      { package_record_id: 'invoice-pdf-rendered:2', entity_type: 'invoices', entity_package_record_id: 'invoices:2', file_name: 'Invoice.pdf', media_type: 'application/pdf', sha256: attachments[1].sha256, size: 8 },
    ] } as unknown as AmpPackageRows;
    const bundle = await writeCsvBundle({ rows, attachments, includeFiles, manifest, invoicePdfs: includeFiles ? new Map([
      ['invoices:1', { origin: 'stored', attachmentId: 'file-content:f1' }],
      ['invoices:2', { origin: 'rendered_for_export', attachmentId: 'invoice-pdf-rendered:2', renderedAt: '2026-12-07T10:00:30.000Z' }],
      ['invoices:3', { origin: 'none' }],
    ]) : undefined });
    try {
      const [header, ...records] = parseCsv(await entryText(bundle.path, 'invoices.csv'));
      const columns = header.filter(column => column.startsWith('pdf_'));
      const cells = records.map(record => columns.map(column => record[header.indexOf(column)]));
      return { columns, cells, files: await Promise.all(cells.map(([path]) => path ? entryText(bundle.path, path) : null)), readme: await entryText(bundle.path, 'README.txt') };
    } finally { await bundle.dispose(); }
  };

  it('names the PDF of each invoice and where it came from', async () => {
    const { columns, cells, files, readme } = await read(true);
    expect(columns).toEqual(['pdf_path', 'pdf_origin', 'pdf_rendered_at']);
    expect(cells).toEqual([
      ['files/Invoice.pdf', 'stored', ''],
      ['files/Invoice-2.pdf', 'rendered_for_export', '2026-12-07T10:00:30.000Z'],
      ['', 'none', ''],
      // A draft.
      ['', '', ''],
    ]);
    expect(files).toEqual(['stored', 'rendered', null, null]);
    expect(readme).toContain('rendered_for_export');
  });

  it('has none of these columns without files', async () => {
    expect((await read(false)).columns).toEqual([]);
  });
});

describe('CSV bundle money columns', () => {
  const invoiceRows = (currency: string, totalMinor: number): AmpPackageRows => ({
    ...baseRows(),
    invoices: [
      {
        package_record_id: 'invoices-1', source_record_id: 'i1', external_identifier_namespace: 'alga:t',
        organization_package_record_id: 'org-1', number: 'INV-1', currency_code: currency,
        subtotal_minor: totalMinor, tax_minor: 0, total_minor: totalMinor, created_at: null, updated_at: null,
      },
    ],
    invoice_charge_details: [{
      package_record_id: 'detail-1', source_record_id: 'd1', external_identifier_namespace: 'alga:t',
      charge_package_record_id: 'invoice_charges-1', rate_minor: totalMinor,
      service_period_start: '2026-11-01', service_period_end: '2026-12-01', billing_timing: 'arrears',
    }],
    invoice_charges: [
      {
        package_record_id: 'invoice_charges-1', source_record_id: 'c1', external_identifier_namespace: 'alga:t',
        invoice_package_record_id: 'invoices-1', description: 'Managed services',
        quantity: 1, unit_price_minor: totalMinor, total_minor: totalMinor, tax_minor: 0, net_minor: totalMinor,
        created_at: null, updated_at: null,
      },
    ],
  });

  it('writes a CSV for each non-empty billing entity', async () => {
    const bundle = await writeCsvBundle({ rows: invoiceRows('USD', 1050), attachments: [], includeFiles: false, manifest });
    try {
      const names = readZipDirectory(bundle.path, 50_000).map(entry => entry.name);
      expect(names).toContain('invoices.csv');
      expect(names).toContain('invoice_charges.csv');
      expect(bundle.rowCounts.invoices).toBe(1);
      expect(bundle.rowCounts.invoice_charges).toBe(1);
    } finally {
      await bundle.dispose();
    }
  });

  it('renders payment, allocation, transaction and credit money through the shared currency catalog', async () => {
    const rows = invoiceRows('USD', 1050);
    const identity = { source_record_id: 'history', external_identifier_namespace: 'alga:t' };
    rows.invoice_payments = [{ ...identity, package_record_id: 'payment', invoice_package_record_id: 'invoices-1', amount_minor: 150 }];
    rows.credit_allocations = [{ ...identity, package_record_id: 'allocation', invoice_package_record_id: 'invoices-1', amount_minor: 250 }];
    rows.financial_transactions = [{ ...identity, package_record_id: 'transaction', amount_minor: -200, currency_code: 'USD' }];
    rows.credits = [{ ...identity, package_record_id: 'credit', remaining_minor: 350, currency_code: 'JPY' }];
    const bundle = await writeCsvBundle({ rows, attachments: [], includeFiles: false, manifest });
    try {
      for (const [entity, column, decimal] of [
        ['invoice_payments', 'amount', '1.50'], ['credit_allocations', 'amount', '2.50'],
        ['financial_transactions', 'amount', '-2.00'], ['credits', 'remaining', '350'],
      ]) {
        const [header, record] = parseCsv(await entryText(bundle.path, `${entity}.csv`));
        expect(record[header.indexOf(column)], entity).toBe(decimal);
      }
    } finally { await bundle.dispose(); }
  });

  it('writes stock, orders and bills in their own currency, or the one of their order or bill', async () => {
    const identity = { source_record_id: 'x', external_identifier_namespace: 'alga:t' };
    const bundle = await writeCsvBundle({ attachments: [], includeFiles: false, manifest, rows: { ...baseRows(),
      suppliers: [{ ...identity, package_record_id: 'vendor', name: 'Distributor' }],
      supplier_bills: [{ ...identity, package_record_id: 'bill', supplier_package_record_id: 'vendor', number: 'B-1', currency_code: 'JPY', total_minor: 7000 }],
      supplier_bill_lines: [{ ...identity, package_record_id: 'bill-line', bill_package_record_id: 'bill', quantity: 2, unit_cost_minor: 3500, amount_minor: 7000 }],
      sales_orders: [{ ...identity, package_record_id: 'order', organization_package_record_id: 'org-1', number: 'SO-1', currency_code: 'USD' }],
      sales_order_lines: [{ ...identity, package_record_id: 'order-line', sales_order_package_record_id: 'order', unit_price_minor: 9900, cost_minor: 5120 }],
      inventory_movements: [{ ...identity, package_record_id: 'movement', kind: 'consume', quantity: 1, cost_of_goods_minor: 5120, currency_code: 'EUR' }],
      ticket_materials: [{ ...identity, package_record_id: 'material', quantity: 1, rate_minor: 400, currency_code: 'USD', billed: 0 }] } as unknown as AmpPackageRows });
    const read: Record<string, string[][]> = {};
    try {
      for (const [entity, column, value] of [
        ['supplier_bills', 'total', '7000'], ['supplier_bills', 'supplier_name', 'Distributor'], ['supplier_bill_lines', 'amount', '7000'], ['sales_order_lines', 'unit_price', '99.00'],
        ['sales_order_lines', 'cost_minor', '5120'], ['inventory_movements', 'cost_of_goods', '51.20'], ['ticket_materials', 'rate', '4.00'],
      ]) {
        const [header, record] = read[entity] ??= parseCsv(await entryText(bundle.path, `${entity}.csv`));
        expect(record[header.indexOf(column)], `${entity}.${column}`).toBe(value);
        // The product's cost currency is not in the line, so no amount is made up for it.
        expect(header).not.toContain('cost');
      }
    } finally { await bundle.dispose(); }
  });

  // The decimal column divides by the currency's own exponent, so JPY is not
  // silently reported as a hundredth of itself.
  // A discount or operator credit is stored as a negative amount, and the
  // decimal column must stay a number a spreadsheet can add up: an apostrophe
  // would turn -5.00 into text.
  it.each([
    ['USD', 1050, '10.50'],
    ['JPY', 10_000, '10000'],
    ['BHD', 1050, '1.050'],
    ['USD', -500, '-5.00'],
    ['JPY', -10_000, '-10000'],
  ])('renders %s minor units beside the integer column', async (currency, minor, expected) => {
    const bundle = await writeCsvBundle({ rows: invoiceRows(currency, minor), attachments: [], includeFiles: false, manifest });
    try {
      const [header, invoice] = parseCsv(await entryText(bundle.path, 'invoices.csv'));
      expect(header[header.indexOf('total_minor') + 1]).toBe('total');
      expect(invoice[header.indexOf('total_minor')]).toBe(String(minor));
      expect(invoice[header.indexOf('total')]).toBe(expected);
      // A charge inherits the currency of its invoice.
      const [chargeHeader, charge] = parseCsv(await entryText(bundle.path, 'invoice_charges.csv'));
      expect(charge[chargeHeader.indexOf('net')]).toBe(expected);
      const [detailHeader, detail] = parseCsv(await entryText(bundle.path, 'invoice_charge_details.csv'));
      expect(detail[detailHeader.indexOf('rate')]).toBe(expected);
      expect(detail[detailHeader.indexOf('service_period_start')]).toBe('2026-11-01');
    } finally {
      await bundle.dispose();
    }
  });
});

describe('CSV bundle contract lines', () => {
  const contractRows = (): AmpPackageRows => ({
    ...baseRows(),
    billing_contracts: [
      { package_record_id: 'contracts-1', source_record_id: 'k1', external_identifier_namespace: 'alga:t', name: 'Managed Services', currency_code: 'USD', created_at: null, updated_at: null },
    ],
    contract_lines: [
      { package_record_id: 'lines-1', source_record_id: 'l1', external_identifier_namespace: 'alga:t', contract_package_record_id: 'contracts-1', name: 'Support block', created_at: null, updated_at: null },
      { package_record_id: 'lines-2', source_record_id: 'l2', external_identifier_namespace: 'alga:t', contract_package_record_id: null, name: 'Template line', created_at: null, updated_at: null },
    ],
    contract_line_services: [
      { package_record_id: 'cls-1', source_record_id: 's1', external_identifier_namespace: 'alga:t', contract_line_package_record_id: 'lines-1', service_package_record_id: null, quantity: 10, custom_rate_minor: 15000, created_at: null, updated_at: null },
    ],
  });

  // A spreadsheet of line names and rates is of no use if it cannot say which
  // contract each line belongs to.
  it('names the contract a line belongs to, and leaves a template empty', async () => {
    const bundle = await writeCsvBundle({ rows: contractRows(), attachments: [], includeFiles: false, manifest });
    try {
      const [header, line, template] = parseCsv(await entryText(bundle.path, 'contract_lines.csv'));
      expect(header).toContain('contract_package_record_id');
      expect(line[header.indexOf('contract_package_record_id')]).toBe('contracts-1');
      expect(line[header.indexOf('contract_name')]).toBe('Managed Services');
      expect(template[header.indexOf('contract_package_record_id')]).toBe('');
      expect(template[header.indexOf('contract_name')]).toBe('');
    } finally {
      await bundle.dispose();
    }
  });

  it('denominates the service rate through its line and contract', async () => {
    const bundle = await writeCsvBundle({ rows: contractRows(), attachments: [], includeFiles: false, manifest });
    try {
      const [header, service] = parseCsv(await entryText(bundle.path, 'contract_line_services.csv'));
      expect(header).toContain('custom_rate_minor');
      expect(service[header.indexOf('custom_rate')]).toBe('150.00');
      expect(service[header.indexOf('custom_rate_minor')]).toBe('15000');
    } finally {
      await bundle.dispose();
    }
  });
});
