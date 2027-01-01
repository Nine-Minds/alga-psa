import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { AmpSqliteReader, extractZipEntry, readZipDirectory, validateAmpPackage } from '@alga-psa/migration-sdk';

let storage: LocalStorageProvider, db: Knex, directory: string;
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => storage },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(() => { throw new Error('event during transfer'); }), publishWorkflowEvent: vi.fn(() => { throw new Error('dispatch during transfer'); }) }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => db,
  createTenantKnex: async (tenant: string) => ({ knex: db, tenant }),
}));
vi.mock('@alga-psa/db/admin', async original => ({ ...await original<typeof import('@alga-psa/db/admin')>(), getAdminConnection: async () => db }));

import { ampTestDatabaseName, openAmpTestDatabase } from '../../../test-utils/ampTestDatabase';
import { INVOICE_PDF_NUMBERS, registerFakeInvoicePdfRenderer, seedInvoicePdfs, type InvoicePdfCase } from '../../../test-utils/invoicePdfFixture';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { buildMergedEeMigrationsDir } from '../../../test-utils/eeMigrations';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { handleTenantExportJob } from '@alga-psa/jobs/handlers/tenantExportHandler';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { countInvoicePdfsToRender } from '@alga-psa/jobs/lib/migrations/invoicePdfs';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import { exportRestoreVerdict } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';
import { AmpWorkspaceImportService } from './AmpWorkspaceImportService';
import { invoicePdfExportRenderer, registerInvoicePdfExportRenderer } from '@alga-psa/shared/lib/invoicePdfExport';

type Row = Record<string, any>;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** The day a PDF rendered at this time is marked with: its UTC date, as the export writes it. */
const day = (at: string) => at.slice(0, 10);
const RENDERED: InvoicePdfCase[] = ['neverRendered', 'creditNote', 'draftCopySameDay', 'draftCopyNoAudit', 'unsentFileOnly', 'quoteOfThatNumber'];
const STORED: InvoicePdfCase[] = ['emailed', 'downloadedAfterFinalizing', 'emailedFileOnly', 'downloadedFileOnly'];

afterAll(() => { vi.unstubAllEnvs(); });

async function invoiced() {
  const tenant = randomUUID(), user = randomUUID();
  await db('tenants').insert({ tenant, client_name: 'Care MSP', email: `owner-${tenant}@example.invalid`, product_code: 'psa' });
  await db('users').insert({ tenant, user_id: user, username: user, email: `${user}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false, first_name: 'Robin', last_name: 'Operator' });
  return { tenant, user, ...await seedInvoicePdfs(db, storage, { tenant, user }) };
}

/** An export as Settings runs it: the job, its record, and both artifacts as they are downloaded. */
async function runExport(tenant: string, user: string, includeFiles = true) {
  const repository = new TenantExportJobRepository(db, tenant);
  const { exportJobId } = await repository.create({ requestedBy: user, formats: ['amp', 'csv'], includeFiles });
  await handleTenantExportJob({ id: randomUUID(), data: { tenantId: tenant, userId: user, exportJobId } } as never);
  const record = (await repository.get(exportJobId))!;
  expect(record.state, record.error ?? '').toBe('completed');
  const [amp, csv] = await Promise.all(['amp', 'csv'].map(async kind => {
    const { storage_path } = await db('external_files').where({ tenant, file_id: record.artifacts.find(artifact => artifact.kind === kind)!.fileId }).first();
    const path = join(directory, `${randomUUID()}.${kind}`);
    await writeFile(path, await storage.download(storage_path));
    return path;
  }));
  expect(validateAmpPackage(amp)).toMatchObject({ valid: true });
  const reader = new AmpSqliteReader(amp);
  const tables = Object.fromEntries(['invoices', 'attachments', 'exclusions', 'documents'].map(table => [table, reader.allRows(table as never) as Row[]]));
  reader.close();
  return { record, amp, csv, tables, files: await contents(csv) };
}

async function contents(path: string): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>();
  for (const [index, entry] of readZipDirectory(path, 50_000).entries()) {
    const file = join(directory, `entry-${index}-${randomUUID()}`);
    extractZipEntry(path, entry, file, { maxBytes: 64 * 1024 * 1024 });
    found.set(entry.name, await readFile(file));
  }
  return found;
}
/** No value in these files holds a comma, a quote or a line break in the columns read here. */
function csvRows(content: Buffer): Row[] {
  const [header, ...lines] = content.toString('utf8').replace(/^﻿/, '').trimEnd().split('\r\n');
  const cells = (line: string) => [...line.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].map(match => match[1]);
  return lines.map(line => Object.fromEntries(cells(header).map((column, index) => [column, cells(line)[index]])));
}

describe.each(['community', 'enterprise'])('the invoice PDFs of a full export, on the %s schema', schema => {
  let migrationsDir: string | undefined;
  beforeAll(async () => {
    if (schema === 'enterprise') {
      migrationsDir = buildMergedEeMigrationsDir();
      db = await createTestDbConnection({ databaseName: 'amp_invoice_pdfs_ee_test', migrationsDir, runSeeds: false });
    } else {
      // The Citus lane has no database of its own for a suite; every suite there builds one.
      db = process.env.TEST_DB_BACKEND === 'citus' ? await createTestDbConnection({ runSeeds: false }) : openAmpTestDatabase(ampTestDatabaseName());
    }
    directory = await mkdtemp(join(tmpdir(), 'amp-invoice-pdfs-'));
    vi.stubEnv('DB_HOST_ADMIN', String(db.client.connectionSettings.host));
    vi.stubEnv('DB_PORT_ADMIN', String(db.client.connectionSettings.port));
    storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 50_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
  }, 600_000);
  afterAll(async () => {
    for (const path of [directory, migrationsDir]) if (path) await rm(path, { recursive: true, force: true });
    await db?.destroy();
  });

  it('gives every finalized invoice its stored PDF or a marked one, and says which have none', async () => {
    const { tenant, user, id, stored, fileOnly } = await invoiced();
    const { requests } = registerFakeInvoicePdfRenderer(new Set([id.failing]));
    const before = await db('external_files').where({ tenant }).orderBy('file_id');
    expect(await countInvoicePdfsToRender(db, tenant)).toBe(RENDERED.length + 1);
    // The mark names the day of the render, which is not the day the test began when an export runs over midnight.
    const startedAt = new Date().toISOString();
    const { record, tables, files } = await runExport(tenant, user);
    const finishedAt = new Date().toISOString();

    expect(requests.flatMap(request => request.invoiceIds).sort()).toEqual([...RENDERED, 'failing' as const].map(name => id[name]).sort());
    expect(requests[0]).toMatchObject({ tenant, userId: user, exportJobId: record.exportJobId, attempt: 1 });

    const invoices = new Map(csvRows(files.get('invoices.csv')!).map(row => [row.source_record_id, row]));
    const pdf = (name: InvoicePdfCase) => {
      const { pdf_path: path, pdf_origin: origin, pdf_rendered_at: renderedAt } = invoices.get(id[name])!;
      return { origin, renderedAt, path, bytes: path ? files.get(path) : undefined };
    };
    // What the client got, byte for byte, in both formats.
    for (const name of ['emailed', 'downloadedAfterFinalizing'] as const) {
      expect(pdf(name), name).toMatchObject({ origin: 'stored', renderedAt: '', bytes: stored[name].bytes });
      expect(tables.attachments).toContainEqual(expect.objectContaining({ package_record_id: `file-content:${stored[name].fileId}`, sha256: sha256(stored[name].bytes) }));
    }
    // A PDF without a document as well. It is in the ZIP once and belongs to its file record and to its invoice.
    for (const name of ['emailedFileOnly', 'downloadedFileOnly'] as const) {
      const { bytes, fileId } = fileOnly[name], { path } = pdf(name);
      expect(pdf(name), name).toMatchObject({ origin: 'stored', renderedAt: '', bytes });
      expect(tables.attachments.filter(row => row.sha256 === sha256(bytes)).map(row => [row.package_record_id, row.entity_package_record_id, row.file_name]).sort()).toEqual([
        [`file-content:${fileId}`, `files:${fileId}`, `${INVOICE_PDF_NUMBERS[name]}.pdf`],
        [`invoice-pdf-stored:${id[name]}`, `invoices:${id[name]}`, `Invoice_${INVOICE_PDF_NUMBERS[name]}.pdf`],
      ]);
      expect([...files.values()].filter(content => content.equals(bytes))).toHaveLength(1);
      expect(csvRows(files.get('attachments.csv')!).filter(row => row.path === path).map(row => row.entity_type).sort()).toEqual(['files', 'invoices']);
    }
    for (const name of RENDERED) {
      const { renderedAt } = pdf(name);
      expect(renderedAt >= startedAt && renderedAt <= finishedAt, `${name} rendered at ${renderedAt}, outside ${startedAt}..${finishedAt}`).toBe(true);
      const file = `Invoice_${INVOICE_PDF_NUMBERS[name]}_rendered-for-export_${day(renderedAt)}.pdf`;
      expect(pdf(name), name).toMatchObject({ origin: 'rendered_for_export', path: `files/${file}`, bytes: Buffer.from(`%PDF-1.7 rendered ${id[name]}`) });
      expect(tables.attachments).toContainEqual(expect.objectContaining({ package_record_id: `invoice-pdf-rendered:${id[name]}`, entity_type: 'invoices', entity_package_record_id: `invoices:${id[name]}`, file_name: file }));
    }
    // The summary dates the renders by the last of them.
    const lastRendered = day(RENDERED.map(name => pdf(name).renderedAt).sort().at(-1)!);
    expect(pdf('failing')).toEqual({ origin: 'none', renderedAt: '', path: '', bytes: undefined });
    expect(pdf('draft')).toEqual({ origin: '', renderedAt: '', path: '', bytes: undefined });
    expect(tables.attachments.some(row => row.package_record_id === `invoice-pdf-rendered:${id.draft}`)).toBe(false);

    expect(tables.exclusions.filter(row => String(row.package_record_id).startsWith('invoice-pdf'))).toEqual([
      expect.objectContaining({ package_record_id: `invoice-pdf-missing:${id.failing}`, reason: 'attachment_unreadable', entity_type: 'invoices', entity_package_record_id: `invoices:${id.failing}` }),
      expect.objectContaining({ package_record_id: 'invoice-pdfs-rendered', reason: 'deferred', detail: expect.stringMatching(new RegExp(`^For ${RENDERED.length} .*no stored PDF could be confirmed.*${lastRendered}`)) }),
    ]);
    expect(record.rowCounts).toMatchObject({ 'invoices.pdf_stored': STORED.length, 'invoices.pdf_rendered': RENDERED.length, 'invoices.pdf_missing': 1 });
    expect(record.exclusions.filter(note => note.code?.startsWith('INVOICE_PDF'))).toEqual([
      expect.objectContaining({ code: 'INVOICE_PDFS_RENDERED', count: RENDERED.length, fields: expect.stringContaining(lastRendered) }),
      expect.objectContaining({ code: 'INVOICE_PDF_MISSING', names: ['INV-6'] }),
    ]);
    expect(exportRestoreVerdict(record).reasons.filter(reason => reason.code?.startsWith('INVOICE_PDF'))).toEqual([]);
    // Nothing of the workspace changed: no document was filed, none replaced.
    expect(await db('external_files').where({ tenant }).whereNotIn('file_id', record.artifacts.map(artifact => artifact.fileId)).orderBy('file_id')).toEqual(before);
    expect(await db('documents').where({ tenant })).toHaveLength(Object.keys(stored).length);
  }, 300_000);

  it('keeps the mark over an import, and takes neither a marked PDF nor a moved draft copy for the original', async () => {
    const { tenant, user, id, stored, fileOnly } = await invoiced();
    registerFakeInvoicePdfRenderer(new Set([id.failing]));
    const { amp, files: exported } = await runExport(tenant, user);
    const renderedOn = new Map(csvRows(exported.get('invoices.csv')!).map(row => [row.source_record_id, day(row.pdf_rendered_at)]));
    const target = randomUUID(), installer = new AmpWorkspaceImportService(db);
    const { package: { sha256: digest }, state } = await preflightWorkspaceTransfer(db, amp, target);
    expect(state).toBe('ready');
    const { migrationJobId } = await installer.importPackage({ packagePath: amp, targetTenant: target, name: 'Restored', email: 'admin@example.invalid', transfer: true, acceptNotCarried: true, expectedDigest: digest });
    await installer.dispatch(target, migrationJobId, digest, async data => {
      const job = randomUUID();
      await handleMigrationApplyJob({ id: job, data } as Parameters<typeof handleMigrationApplyJob>[0]);
      return job;
    });
    const own = (table: string): any => db(table).where({ tenant: target });
    expect((await own('migration_record_outcomes').where({ action: 'failed' })).map((row: Row) => row.errors)).toEqual([]);
    const marked = await own('documents').where('document_name', 'like', '%rendered-for-export%').orderBy('document_name').pluck('document_name');
    expect(marked).toEqual(RENDERED.map(name => `Invoice_${INVOICE_PDF_NUMBERS[name]}_rendered-for-export_${renderedOn.get(id[name])}.pdf`).sort());
    expect((await installer.activate(target, migrationJobId, digest)).state).toBe('activated');

    // The finalizing times came along with the audit log, so the second export judges the copies as the first did.
    registerFakeInvoicePdfRenderer();
    const { files } = await runExport(target, (await own('users').first()).user_id);
    const origins = Object.fromEntries(csvRows(files.get('invoices.csv')!).map(row => [row.number, row.pdf_origin]));
    expect(origins).toEqual(Object.fromEntries(Object.entries(INVOICE_PDF_NUMBERS).map(([name, number]) => [number,
      name === 'draft' ? '' : STORED.includes(name as InvoicePdfCase) ? 'stored' : 'rendered_for_export'])));
    // The email job stays behind, so the PDF it had sent is known here by the document the import made of it.
    for (const [number, { bytes }] of [[INVOICE_PDF_NUMBERS.emailed, stored.emailed], [INVOICE_PDF_NUMBERS.emailedFileOnly, fileOnly.emailedFileOnly]] as const) {
      expect(files.get(csvRows(files.get('invoices.csv')!).find(row => row.number === number)!.pdf_path), number).toEqual(bytes);
    }
  }, 300_000);

  it('marks each rendered PDF with the day it was made when the export runs over midnight', async () => {
    const { tenant, user, id } = await invoiced();
    registerFakeInvoicePdfRenderer();
    // Only the clock is faked. The export starts before midnight UTC, and the day turns while the PDFs are made.
    const fake = invoicePdfExportRenderer()!;
    registerInvoicePdfExportRenderer({ render: async request => { vi.setSystemTime(new Date('2026-12-30T00:00:01.000Z')); return fake.render(request); } });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-29T23:59:00.000Z'), shouldAdvanceTime: true });
    let exported: Awaited<ReturnType<typeof runExport>>;
    try {
      exported = await runExport(tenant, user);
    } finally { vi.useRealTimers(); }
    const { record, files } = exported;
    const invoices = new Map(csvRows(files.get('invoices.csv')!).map(row => [row.source_record_id, row]));
    const renderedAt = RENDERED.map(name => invoices.get(id[name])!.pdf_rendered_at as string);
    expect(renderedAt.every(at => at.startsWith('2026-12-30')), renderedAt.join(', ')).toBe(true);
    for (const name of RENDERED) {
      expect(invoices.get(id[name])!.pdf_path).toBe(`files/Invoice_${INVOICE_PDF_NUMBERS[name]}_rendered-for-export_2026-12-30.pdf`);
    }
    expect(record.exclusions.find(note => note.code === 'INVOICE_PDFS_RENDERED')).toMatchObject({ fields: expect.stringContaining('2026-12-30') });
  }, 300_000);

  it('renders nothing for an export of records only, and leaves the co-managed export as it was', async () => {
    const { tenant, user, id } = await invoiced();
    const { requests } = registerFakeInvoicePdfRenderer();
    const { record, tables, files } = await runExport(tenant, user, false);
    expect(csvRows(files.get('invoices.csv')!)).toHaveLength(Object.keys(id).length);
    expect(Object.keys(csvRows(files.get('invoices.csv')!)[0]).filter(column => column.startsWith('pdf_'))).toEqual([]);
    expect(tables.exclusions.filter(row => String(row.package_record_id).startsWith('invoice-pdf'))).toEqual([]);
    expect(Object.keys(record.rowCounts).filter(key => key.startsWith('invoices.'))).toEqual([]);

    const shared = await new AmpExportService(db, tenant).exportWorkspace(), reader = new AmpSqliteReader(shared.path);
    try {
      // Files without a document travel there as they always have, and none is tied to an invoice.
      expect((reader.allRows('attachments') as Row[]).filter(row => row.entity_type !== 'files' || String(row.package_record_id).startsWith('invoice-pdf'))).toEqual([]);
      expect((reader.allRows('exclusions') as Row[]).filter(row => String(row.package_record_id).startsWith('invoice-pdf'))).toEqual([]);
    } finally { reader.close(); await shared.dispose(); }
    expect(requests).toEqual([]);
  }, 240_000);
});
