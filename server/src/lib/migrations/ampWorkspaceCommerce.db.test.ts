import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { AMP_210_COLUMNS, AMP_210_TABLES, AMP_211_COLUMNS, AMP_211_TABLES, AMP_212_COLUMNS, AMP_212_TABLES, AMP_213_TABLES, AMP_28_COLUMNS, AMP_28_TABLES, AMP_29_COLUMNS, AMP_29_TABLES, AMP_ALLOWLISTED_TABLES, type AmpTable } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader } from '@alga-psa/migration-sdk';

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

import { ampTestDatabaseName, openAmpTestDatabase } from '../../../test-utils/ampTestDatabase';
import { COMMERCE_TABLES, commerceRows, seedCommerce, type CommerceIds } from '../../../test-utils/commerceFixture';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { exportRestoreVerdict } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';
import { WORKSPACE_MAPPING } from '@alga-psa/jobs/lib/migrations/apply/workspaceMapping';
import type { WorkspaceExclusionNote } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { AmpWorkspaceImportService } from './AmpWorkspaceImportService';

beforeAll(async () => {
  db = openAmpTestDatabase(ampTestDatabaseName());
  directory = await mkdtemp(join(tmpdir(), 'amp-commerce-'));
  storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 50_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  await db?.destroy();
});

async function emptyTenant(): Promise<{ tenant: string; user: string }> {
  const tenant = randomUUID(), user = randomUUID();
  await db('tenants').insert({ tenant, client_name: 'Hardware MSP', email: `owner-${tenant}@example.invalid`, product_code: 'psa' });
  await db('users').insert({ tenant, user_id: user, username: user, email: `${user}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false, first_name: 'Robin', last_name: 'Operator' });
  await db('asset_type_registry').insert({ tenant, type_id: randomUUID(), slug: 'workstation', name: 'Workstation', fields_schema: '[]', is_builtin: true });
  return { tenant, user };
}
const stocked = async () => {
  const owner = await emptyTenant();
  return { ...owner, id: await seedCommerce(db, { ...owner, store: (path, bytes) => storage.upload(bytes, path, { mime_type: 'image/png' }) }) };
};

async function exportPackage(tenant: string, name: string) {
  const path = join(directory, `${name}.amp`), notes: WorkspaceExclusionNote[] = [];
  const service = new AmpExportService(db, tenant);
  let rowCounts: Record<string, number> = {};
  await service.withTenantOwnerSnapshot({ includeFiles: true, signals: { onExclusion: note => { notes.push(note); } } }, async snapshot => {
    const result = await service.writeAmpPackage(snapshot);
    rowCounts = result.rowCounts;
    try { await copyFile(result.path, path); } finally { await result.dispose(); }
  });
  return { path, notes, rowCounts };
}

async function transfer(path: string) {
  const target = randomUUID(), installer = new AmpWorkspaceImportService(db);
  const digest = (await preflightWorkspaceTransfer(db, path, target)).package.sha256;
  const { migrationJobId } = await installer.importPackage({ packagePath: path, targetTenant: target, name: 'Restored', email: 'admin@example.invalid', transfer: true, acceptNotCarried: true, expectedDigest: digest });
  vi.stubEnv('DB_HOST_ADMIN', String(db.client.connectionSettings.host));
  vi.stubEnv('DB_PORT_ADMIN', String(db.client.connectionSettings.port));
  try {
    await installer.dispatch(target, migrationJobId, digest, async data => {
      const id = randomUUID();
      await handleMigrationApplyJob({ id, data } as Parameters<typeof handleMigrationApplyJob>[0]);
      return id;
    });
  } finally { vi.unstubAllEnvs(); }
  const own = (table: string) => db(table).where({ tenant: target });
  expect((await own('migration_record_outcomes').where({ action: 'failed' })).map(row => row.errors)).toEqual([]);
  const job = await own('migration_jobs').first();
  expect(job.state, job.error).toBe('completed');
  return { target, own, activate: () => installer.activate(target, migrationJobId, digest),
    report: async () => (await own('migration_reports').where({ report_type: 'transfer' }).first()).summary };
}

/** Links whose record is gone or belongs to a later card. Everything else has to be equal. */
function withoutDroppedLinks(rows: Record<string, any[]>, id: CommerceIds) {
  for (const movement of rows.stock_movements) if ([id.checkout, id.deletedMaterial].includes(movement.source_doc_id)) movement.source_doc_id = null;
  for (const rma of rows.rma_cases) rma.custody_id = null;
  for (const item of rows.quote_items) if (item.image_file_id) item.image_document_id = null;
  return rows;
}
/** Who wrote a record of an earlier minor is the import's actor, as it was before. */
const ofEarlierMinors = ['service_catalog', 'quote_items', 'quotes', 'invoices', 'invoice_charges', 'client_billing_profiles'];
function withoutActor(rows: Record<string, any[]>) {
  for (const table of ofEarlierMinors) for (const row of rows[table]) { delete row.created_by; delete row.updated_by; }
  return rows;
}
const sorted = (rows: Record<string, any[]>) => Object.fromEntries(Object.entries(rows).map(([table, records]) =>
  [table, [...records].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))]));

describe('products, stock, orders, materials and layouts of a full transfer', () => {
  it('restores every row of every table, and what they add up to', async () => {
    const { tenant: source, id } = await stocked();
    for (const table of COMMERCE_TABLES) expect((await db(table).where({ tenant: source })).length, table).toBeGreaterThan(0);
    const { path, notes, rowCounts } = await exportPackage(source, 'commerce');
    // Nothing is left out but the links to check-outs and custody records, which have no money in them.
    expect(notes.filter(note => note.code !== 'DETAILS_NOT_CARRIED').map(note => [note.code, note.entity])).toEqual([['RECORDS_NOT_CARRIED', 'asset_tracking']]);
    for (const entity of ['inventory_movements', 'returns']) expect(notes).toContainEqual(expect.objectContaining({ code: 'DETAILS_NOT_CARRIED', entity, fields: 'check_out' }));
    expect(exportRestoreVerdict({ formats: ['amp'], rowCounts, exclusions: notes }).reasons.filter(reason => reason.category === 'money')).toEqual([]);
    const preflight = await preflightWorkspaceTransfer(db, path, randomUUID());
    expect(preflight).toMatchObject({ state: 'ready', issues: [] });
    expect(preflight.gaps.filter(gap => gap.category !== 'records')).toEqual([]);

    const { target, own, activate, report } = await transfer(path);
    for (const entity of AMP_28_TABLES) {
      const { table } = WORKSPACE_MAPPING[entity];
      expect(rowCounts[entity], entity).toBe((await db(table).where({ tenant: source })).length);
      expect((await own(table)).length, table).toBe(rowCounts[entity]);
    }
    const restored = await commerceRows(db, target, true);
    expect(sorted(withoutActor(restored))).toEqual(sorted(withoutActor(withoutDroppedLinks(await commerceRows(db, source, false), id))));

    // What an asset came from, what a client's invoices look like, and the papers of a product and an order.
    const named = async (table: string, key: string, value: unknown, column: string) => (await own(table).where({ [key]: value }).first())?.[column];
    const asset = await own('assets').first();
    expect([await named('vendors', 'vendor_id', asset.vendor_id, 'vendor_name'), await named('service_catalog', 'service_id', asset.service_id, 'service_name'), await named('stock_units', 'unit_id', asset.stock_unit_id, 'serial_number')])
      .toEqual(['Distributor', 'Laptop 14', 'SN-3']);
    const harbor = await own('clients').where({ client_name: 'Harbor Dental' }).first(), lakeside = await own('clients').where({ client_name: 'Lakeside Clinic' }).first();
    expect(await named('invoice_templates', 'template_id', harbor.invoice_template_id, 'name')).toBe('Our invoice');
    expect(lakeside.invoice_template_id).toBe((await db('clients').where({ tenant: source, client_name: 'Lakeside Clinic' }).first()).invoice_template_id);
    const firewall = await own('service_catalog').where({ service_name: 'Firewall 9000' }).first(), order = await own('sales_orders').first();
    for (const [name, entity_type, entity_id] of [['Datasheet', 'product', firewall.service_id], ['Pick list', 'sales_order', order.so_id]]) {
      const document = await own('documents').where({ document_name: name }).first();
      expect(await own('document_associations').where({ document_id: document.document_id }), name).toEqual([expect.objectContaining({ entity_type, entity_id })]);
    }
    expect(await own('document_folders').where({ folder_path: '/Datasheets' })).toEqual([expect.objectContaining({ entity_type: 'product', entity_id: firewall.service_id })]);
    // The logo in a layout is this tenant's own copy, with the same bytes.
    const logo = await own('external_files').where({ original_name: 'logo.png' }).first();
    expect(logo.file_id).not.toBe(id.logoFile);
    expect(JSON.stringify((await own('invoice_templates').where({ name: 'Our invoice' }).first()).templateAst)).toContain(`/api/documents/view/${logo.file_id}`);
    const hash = createHash('sha256');
    for await (const chunk of await storage.getReadStream(logo.storage_path)) hash.update(chunk);
    expect(hash.digest('hex')).toBe(createHash('sha256').update('bytes of logo.png').digest('hex'));
    // The picture of a quote still outlives the document it came from.
    expect((await own('external_files').where({ original_name: 'firewall-preview.png' }).first()).metadata).toMatchObject({ kept_for_quotes: true });

    expect((await report()).commerce).toEqual({
      stock: { onHand: '95', reserved: '2', held: '0', levelsOffLedger: { source: 0, restored: 0 } },
      money: {
        USD: { ordered: String(10 * 5000 + 3 * 90000), received: String(6 * 5000 + 3 * 90000), landedCosts: '1200', billed: '301200', sold: String(3 * 9900 + 12000), soldInvoiced: '9900',
          materialsBilled: '9900', materialsUnbilled: String(2 * 400 + 5 * 400) },
        EUR: { ordered: '7000', received: '0', landedCosts: '0', billed: '7000', sold: '0', soldInvoiced: '0', materialsBilled: '0', materialsUnbilled: '150000' },
      },
    });
    // Nothing was replayed: no movement, invoice, event or message beyond what the package holds.
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    for (const table of ['internal_notifications', 'notification_logs', 'email_sending_logs']) expect(await own(table), table).toEqual([]);
    expect(await own('invoices')).toHaveLength(1);

    // Reconciliation reads the rows as they are: a changed quantity, amount or link stops the activation.
    const spoiled: Array<[string, Record<string, unknown>, Record<string, unknown>, RegExp]> = [
      ['stock_levels', { quantity_on_hand: 91 }, { quantity_on_hand: 90 }, /inventory_levels\.on_hand/],
      ['purchase_order_lines', { quantity_received: 6 }, { quantity_received: 7 }, /purchase_order_lines\.quantity_received/],
      ['vendor_bills', { status: 'paid' }, { total_amount: 1 }, /supplier_bills\.total_minor/],
      ['ticket_materials', { description: 'New firewall' }, { is_billed: false }, /ticket_materials\.billed/],
      ['clients', { client_name: 'Lakeside Clinic' }, { invoice_template_id: null }, /Client invoice layout/],
    ];
    for (const [table, where, change, message] of spoiled) {
      const row = await own(table).where(where).first();
      await own(table).where(where).update(change);
      await expect(activate(), table).rejects.toThrow(message);
      await own(table).where({ ...where, ...change }).update(Object.fromEntries(Object.keys(change).map(column => [column, row[column]])));
    }
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('copies a level that disagrees with its ledger, and says how many do', async () => {
    const { tenant: source, id } = await stocked();
    await db('stock_levels').where({ tenant: source, service_id: id.cable }).update({ quantity_on_hand: 80 });
    await db('stock_levels').where({ tenant: source, service_id: id.laptop }).delete();
    const { path } = await exportPackage(source, 'drifted');
    const { own, report, activate } = await transfer(path);
    expect((await report()).commerce.stock).toEqual({ onHand: '83', reserved: '2', held: '0', levelsOffLedger: { source: 2, restored: 2 } });
    expect(await own('stock_levels')).toHaveLength(3);
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('leaves a tenant without any of this as it was', async () => {
    const { tenant: source } = await emptyTenant();
    await db('clients').insert({ tenant: source, client_id: randomUUID(), client_name: 'Only client', default_currency_code: 'USD' });
    const { path, notes, rowCounts } = await exportPackage(source, 'plain');
    expect(notes).toEqual([]);
    for (const entity of AMP_28_TABLES) expect(rowCounts[entity], entity).toBe(0);
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.allRows('exclusions').map(row => row.package_record_id)).toEqual(['credential-vault-excluded', 'cross-tenant-stores-excluded', 'provider-state-excluded']);
    } finally { reader.close(); }
    const { report, activate } = await transfer(path);
    expect(await report()).not.toHaveProperty('commerce');
    expect((await activate()).state).toBe('activated');
  }, 120_000);

  it('still restores a package written before products and stock travelled', async () => {
    const { tenant: source } = await emptyTenant();
    const type = randomUUID(), service = randomUUID(), client = randomUUID();
    await db('clients').insert({ tenant: source, client_id: client, client_name: 'Only client', default_currency_code: 'USD' });
    await db('service_types').insert({ tenant: source, id: type, name: `Support ${type}`, is_active: true });
    await db('service_catalog').insert({ tenant: source, service_id: service, service_name: 'Support hour', custom_service_type_id: type, billing_method: 'hourly' });
    await db('quotes').insert({ tenant: source, quote_id: randomUUID(), quote_number: 'Q-1', title: 'Support', client_id: client, currency_code: 'USD', status: 'draft' });
    const { path } = await exportPackage(source, 'current');

    // The same records as 2.7 wrote them: without the tables, columns and fields that came later.
    const older = join(directory, 'older.amp'), reader = new AmpSqliteReader(path);
    try {
      const { content_sha256: _content, ...manifest } = reader.manifestRows()[0], rows: Record<string, Record<string, unknown>[]> = {};
      for (const table of AMP_ALLOWLISTED_TABLES) {
        if (table === 'amp_manifest' || table === 'protected_files' || ([...AMP_28_TABLES, ...AMP_29_TABLES, ...AMP_210_TABLES, ...AMP_211_TABLES, ...AMP_212_TABLES, ...AMP_213_TABLES] as string[]).includes(table)) continue;
        rows[table] = reader.allRows(table as AmpTable).map(row => Object.fromEntries(Object.entries(row).filter(([column]) => ![AMP_28_COLUMNS, AMP_29_COLUMNS, AMP_210_COLUMNS, AMP_211_COLUMNS, AMP_212_COLUMNS].some(added => added[table]?.includes(column)))));
      }
      for (const row of rows.organizations) {
        const extension = JSON.parse(String(row.extension_json));
        delete extension.billing.invoice_layout_package_record_id; delete extension.billing.standard_invoice_layout_code;
        row.extension_json = JSON.stringify(extension);
      }
      rows.exclusions.push({ package_record_id: 'not-carried:records:suppliers', reason: 'deferred', detail: 'Vendors and stock locations: these records are not part of this export.' });
      new AmpPackageBuilder(older).write({ ...manifest, format_version: '2.7.0' }, rows);
    } finally { reader.close(); }

    const preflight = await preflightWorkspaceTransfer(db, older, randomUUID());
    expect(preflight).toMatchObject({ state: 'ready', issues: [], package: { manifest: { format_version: '2.7.0' } }, capabilities: { fullBillingRestore: true } });
    expect(preflight.gaps).toEqual([expect.objectContaining({ category: 'records', code: 'RECORDS_NOT_CARRIED', entity: 'suppliers' })]);
    const { own, activate } = await transfer(older);
    expect(await own('service_catalog')).toEqual([expect.objectContaining({ service_name: 'Support hour', item_kind: 'service', is_license: false })]);
    expect(await own('quotes')).toEqual([expect.objectContaining({ quote_number: 'Q-1', template_id: null })]);
    expect((await activate()).state).toBe('activated');
  }, 120_000);

  it('leaves out the layouts of clients that were deleted since', async () => {
    const { tenant: source, id } = await stocked();
    await db('invoice_template_assignments').insert({ tenant: source, assignment_id: randomUUID(), scope_type: 'company', scope_id: randomUUID(), template_source: 'custom', invoice_template_id: id.invoiceLayout });
    await db('quote_document_template_assignments').insert({ tenant: source, assignment_id: randomUUID(), scope_type: 'company', scope_id: randomUUID(), template_source: 'custom', quote_document_template_id: id.quoteLayout });
    const { path, rowCounts } = await exportPackage(source, 'deleted-clients');
    expect(rowCounts).toMatchObject({ invoice_layout_assignments: 2, quote_layout_assignments: 1 });
    expect(await preflightWorkspaceTransfer(db, path, randomUUID())).toMatchObject({ state: 'ready', issues: [] });

    const { own, activate } = await transfer(path);
    // The workspace's own choices and the one of a client that is still there.
    const client = await own('clients').where({ client_name: 'Harbor Dental' }).first();
    expect((await own('invoice_template_assignments').orderBy('scope_type')).map(row => [row.scope_type, row.scope_id])).toEqual([['company', client.client_id], ['tenant', null]]);
    expect((await own('quote_document_template_assignments')).map(row => [row.scope_type, row.scope_id])).toEqual([['tenant', null]]);
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('is refused before anything is written when a layout it uses, or the client of one, is missing', async () => {
    const { tenant: source } = await stocked();
    const { path } = await exportPackage(source, 'layouts');
    const reader = new AmpSqliteReader(path);
    const { content_sha256: _content, ...manifest } = reader.manifestRows()[0];
    const files = await Promise.all(reader.attachmentDigests().map(async sha256 => {
      const filePath = join(directory, sha256);
      await copyFile(reader.attachmentPath(sha256)!, filePath);
      return { sha256, size: reader.attachmentSize(sha256)!, filePath };
    }));
    const unknown = { source: 'standard', standard_layout_code: 'standard-of-tomorrow', layout_package_record_id: null };
    const orphan = { scope: 'company', organization_package_record_id: null };
    const cases: Array<[AmpTable, Record<string, unknown>, string]> = [
      ['quotes', { standard_layout_code: 'standard-of-tomorrow', layout_package_record_id: null }, 'TRANSFER_LAYOUT_MISSING'],
      ['invoice_layout_assignments', unknown, 'TRANSFER_LAYOUT_MISSING'], ['quote_layout_assignments', unknown, 'TRANSFER_LAYOUT_MISSING'],
      ['invoice_layout_assignments', orphan, 'TRANSFER_OWNER_MISSING'], ['quote_layout_assignments', orphan, 'TRANSFER_OWNER_MISSING'],
    ];
    try {
      for (const [entity, change, code] of cases) {
        const changed = join(directory, `${entity}-${code}.amp`), rows: Record<string, Record<string, unknown>[]> = {};
        for (const table of AMP_ALLOWLISTED_TABLES) if (table !== 'amp_manifest' && table !== 'protected_files') rows[table] = reader.allRows(table as AmpTable);
        Object.assign(rows[entity][0], change);
        new AmpPackageBuilder(changed).write(manifest, rows, files);
        expect((await preflightWorkspaceTransfer(db, changed, randomUUID())).issues, `${entity} ${code}`).toEqual([expect.objectContaining({ code, entity })]);
      }
    } finally { reader.close(); }
  }, 120_000);

  it('keeps the co-managed export as it was', async () => {
    const { tenant: source } = await stocked();
    const shared = await new AmpExportService(db, source).exportWorkspace(), reader = new AmpSqliteReader(shared.path);
    try {
      for (const entity of AMP_28_TABLES) expect(reader.allRows(entity), entity).toEqual([]);
      const firewall = reader.allRows('services').find(row => row.name === 'Firewall 9000')!;
      for (const column of [...AMP_28_COLUMNS.services, 'sku', 'default_rate', 'cost_minor']) expect(firewall[column], column).toBeNull();
      expect(reader.allRows('exclusions')).toContainEqual(expect.objectContaining({ package_record_id: 'commercial-catalog-excluded', reason: 'commercial' }));
      // A document filed with a product or an order stays behind, and so does a picture kept for a quote.
      expect(reader.allRows('documents').map(row => row.name)).not.toEqual(expect.arrayContaining(['Datasheet']));
      expect(reader.allRows('documents').map(row => row.name)).not.toEqual(expect.arrayContaining(['Pick list']));
      expect(reader.allRows('files').map(row => row.name)).not.toEqual(expect.arrayContaining(['firewall-preview.png']));
      expect(reader.allRows('assets').every(row => row.extension_json === null)).toBe(true);
    } finally { reader.close(); await shared.dispose(); }
  }, 120_000);
});
