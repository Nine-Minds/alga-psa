import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { AMP_216_COLUMNS, packageFormatVersion, type AmpTable } from '@alga-psa/migration-spec';
import { AmpSqliteReader, extractZipEntry, readZipDirectory, validateAmpPackage } from '@alga-psa/migration-sdk';

/** A workspace's tax provider settings travel with it; its credentials and the provider's records do not. */
let storage: LocalStorageProvider, db: Knex, directory: string;
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => storage },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(() => { throw new Error('dispatch during transfer'); }) }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => db,
  createTenantKnex: async (tenant: string) => ({ knex: db, tenant }),
}));

import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { ampTestDatabaseName, openAmpTestDatabase } from '../../../test-utils/ampTestDatabase';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { writeCsvBundle } from '@alga-psa/jobs/lib/migrations/csvBundle';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';
import { restoreTenantSettings } from '@alga-psa/jobs/lib/migrations/workspaceSettings';
import type { WorkspaceExclusionNote } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { AmpWorkspaceImportService } from './AmpWorkspaceImportService';

const CREDENTIAL = `avalara-license-key-${randomUUID()}`;
const PROVIDER_TABLES = ['tax_provider_documents', 'tax_provider_operations', 'tax_provider_line_results'] as const;
const NEW_COLUMNS = Object.entries(AMP_216_COLUMNS).flatMap(([table, columns]) => columns.map(column => [table as AmpTable, column] as const));

beforeAll(async () => {
  db = openAmpTestDatabase(ampTestDatabaseName());
  directory = await mkdtemp(join(tmpdir(), 'amp-tax-provider-'));
  storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 50_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
  // Never the secrets of the checkout.
  vi.stubEnv('SECRET_FS_BASE_PATH', join(directory, 'secrets'));
  vi.stubEnv('SECRET_WRITE_PROVIDER', 'filesystem');
});
afterAll(async () => {
  vi.unstubAllEnvs();
  if (directory) await rm(directory, { recursive: true, force: true });
  await db?.destroy();
});

/** Three clients, one per kind of choice, each with an invoice; with a provider, what S1 can store of it. */
async function seed(tenant: string, withProvider: boolean) {
  const user = randomUUID(), serviceType = randomUUID(), service = randomUUID();
  const provider = <T>(value: T) => withProvider ? value : null;
  const insert = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
  await db('tenants').insert({ tenant, client_name: 'Provider desk', email: `owner-${tenant}@example.invalid`, product_code: 'psa' });
  await insert('users', { user_id: user, username: user, email: `${user}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false });
  // No settings document: the provider defaults are all this row has to restore.
  await insert('tenant_settings', { default_tax_source: 'internal', default_tax_provider: provider('avalara'), default_provider_tax_code: provider('SW050000') });
  await insert('service_types', { id: serviceType, name: 'Support' });
  await insert('service_catalog', { service_id: service, service_name: 'Support hour', custom_service_type_id: serviceType, billing_method: 'hourly',
    unit_code: 'hour', provider_tax_code: provider('SC157000') });
  const invoices: Record<string, { invoice: string; charge: string }> = {};
  for (const [name, choice] of [['Own provider', 'avalara'], ['Opted out', 'none'], ['Inherits', null]] as const) {
    const client = randomUUID(), profile = randomUUID(), invoice = randomUUID(), charge = randomUUID();
    await insert('clients', { client_id: client, client_name: name, default_currency_code: 'USD' });
    await insert('client_billing_profiles', { billing_profile_id: profile, client_id: client, name: 'Head office', is_default: true });
    await insert('client_tax_settings', { client_id: client, billing_profile_id: profile, tax_provider_override: provider(choice) });
    await insert('invoices', { invoice_id: invoice, invoice_number: `INV-${name}`, client_id: client, billing_profile_id: profile, invoice_date: '2026-10-20',
      due_date: '2026-11-15', subtotal: 10000, tax: 0, total_amount: 10000, status: 'draft', currency_code: 'USD', tax_provider: name === 'Own provider' ? provider('avalara') : null });
    await insert('invoice_charges', { item_id: charge, invoice_id: invoice, service_id: service, description: 'Support', quantity: 1, unit_price: 10000,
      net_amount: 10000, tax_amount: 0, total_price: 10000 });
    invoices[name] = { invoice, charge };
  }
  if (withProvider) {
    const { invoice, charge } = invoices['Own provider'];
    await insert('tax_provider_documents', { invoice_id: invoice, provider: 'avalara', document_code: 'DOC-1', status: 'committed' });
    await insert('tax_provider_line_results', { invoice_id: invoice, item_id: charge, tax_amount: 0 });
    // The second belongs to an invoice that has since been deleted.
    for (const invoice_id of [invoice, randomUUID()]) {
      await insert('tax_provider_operations', { invoice_id, provider: 'avalara', document_code: 'DOC-1', operation: 'commit', sequence_number: 1 });
    }
    await (await getSecretProviderInstance()).setTenantSecret(tenant, 'avalara_license_key', CREDENTIAL);
  }
}

async function exportWorkspace(tenant: string) {
  const path = join(directory, `${tenant}.amp`), notes: WorkspaceExclusionNote[] = [], csv: Record<string, string> = {};
  const service = new AmpExportService(db, tenant);
  await service.withTenantOwnerSnapshot({ includeFiles: true, signals: { onExclusion: note => { notes.push(note); } } }, async snapshot => {
    const result = await service.writeAmpPackage(snapshot);
    try { await copyFile(result.path, path); } finally { await result.dispose(); }
    const bundle = await writeCsvBundle({ rows: snapshot.rows, attachments: snapshot.attachments, streamed: snapshot.streamed, includeFiles: true,
      manifest: { packageId: randomUUID(), formatVersion: packageFormatVersion(snapshot.rows), producerName: 'alga-export', producerVersion: '1.0.0',
        exportStartedAt: snapshot.window.startedAt, exportCompletedAt: snapshot.window.completedAt } });
    try {
      for (const entry of readZipDirectory(bundle.path, 50_000)) {
        const target = join(directory, `${randomUUID()}.csv`);
        extractZipEntry(bundle.path, entry, target, { maxBytes: 64 * 1024 * 1024 });
        csv[entry.name] = await readFile(target, 'utf8');
      }
    } finally { await bundle.dispose(); }
  });
  const reader = new AmpSqliteReader(path);
  try {
    const columns = Object.fromEntries(NEW_COLUMNS.map(([table, column]) => [`${table}.${column}`, reader.columnNames(table).includes(column)]));
    return { path, notes, csv, columns, version: String(reader.manifestRows()[0].format_version) };
  } finally { reader.close(); }
}

/** Whether the header of each new column is in the CSV file of its record type. */
const headers = (csv: Record<string, string>) => NEW_COLUMNS.map(([table, column]) =>
  [`${table}.${column}`, csv[`${table}.csv`].split('\r\n')[0].replace(/^\uFEFF/, '').split(',').includes(column)]);

async function transfer(path: string) {
  const target = randomUUID(), installer = new AmpWorkspaceImportService(db);
  const preflight = await preflightWorkspaceTransfer(db, path, target);
  expect(preflight.issues).toEqual([]);
  // A package without the 2.16 columns is still a whole one.
  expect(preflight.capabilities.fullBillingRestore).toBe(true);
  const digest = preflight.package.sha256;
  const { migrationJobId } = await installer.importPackage({ packagePath: path, targetTenant: target, name: 'Restored', email: 'admin@example.invalid', transfer: true, acceptNotCarried: true, expectedDigest: digest });
  vi.stubEnv('DB_HOST_ADMIN', String(db.client.connectionSettings.host));
  vi.stubEnv('DB_PORT_ADMIN', String(db.client.connectionSettings.port));
  await installer.dispatch(target, migrationJobId, digest, async data => {
    const id = randomUUID();
    await handleMigrationApplyJob({ id, data } as Parameters<typeof handleMigrationApplyJob>[0]);
    return id;
  });
  const job = await db('migration_jobs').where({ tenant: target }).first();
  expect(job.state, job.error).toBe('completed');
  return { target, activate: () => installer.activate(target, migrationJobId, digest) };
}

/** The five settings of a tenant, by the names of the records that hold them. */
async function settings(tenant: string) {
  const own = (table: string) => db(table).where({ [`${table}.tenant`]: tenant });
  const byClient = async (table: string, column: string) => Object.fromEntries((await own(table)
    .join('clients', function () { this.on('clients.tenant', `${table}.tenant`).andOn('clients.client_id', `${table}.client_id`); })
    .select('clients.client_name', `${table}.${column} as value`)).map(row => [row.client_name, row.value]));
  return {
    defaults: await own('tenant_settings').first('default_tax_provider', 'default_provider_tax_code'),
    clients: await byClient('client_tax_settings', 'tax_provider_override'),
    invoices: await byClient('invoices', 'tax_provider'),
    services: (await own('service_catalog').select('provider_tax_code')).map(row => row.provider_tax_code),
  };
}

describe('tax provider settings of a workspace transfer', () => {
  it('arrive with the workspace, without its credentials or the provider records', async () => {
    const source = randomUUID();
    await seed(source, true);
    const { path, notes, csv, columns, version } = await exportWorkspace(source);
    expect(version).toBe('2.16.0');
    expect(Object.values(columns)).not.toContain(false);
    expect(headers(csv).filter(([, present]) => !present)).toEqual([]);
    // Said, and not in the way of a complete transfer.
    expect(notes).toEqual([expect.objectContaining({ code: 'RECORDS_NOT_CARRIED', entity: 'tax_provider_records' })]);
    // `data.sqlite` is stored uncompressed, so the bytes of the package can be searched.
    expect((await readFile(path)).includes(CREDENTIAL)).toBe(false);
    expect(Object.values(csv).join('\n')).not.toContain(CREDENTIAL);

    const { target, activate } = await transfer(path);
    expect(await settings(target)).toEqual(await settings(source));
    expect(await settings(target)).toEqual({
      defaults: { default_tax_provider: 'avalara', default_provider_tax_code: 'SW050000' },
      clients: { 'Own provider': 'avalara', 'Opted out': 'none', Inherits: null },
      invoices: { 'Own provider': 'avalara', 'Opted out': null, Inherits: null },
      services: ['SC157000'],
    });
    for (const table of PROVIDER_TABLES) expect(await db(table).where({ tenant: target }), table).toEqual([]);
    const tables: string[] = (await db.raw(`select table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
      where table_schema = 'public' and column_name = 'tenant' and table_type = 'BASE TABLE'`)).rows.map((row: { table_name: string }) => row.table_name);
    for (const table of tables) {
      expect(await db(table).whereRaw('??::text = ?', ['tenant', target]).whereRaw('to_jsonb(??)::text like ?', [table, `%${CREDENTIAL}%`]).first(), table).toBeUndefined();
    }
    expect(await (await getSecretProviderInstance()).getTenantSecret(target, 'avalara_license_key')).toBeFalsy();

    // Reconciliation, which activation runs again, misses none of the five.
    for (const [table, column, where] of [
      ['tenant_settings', 'default_tax_provider', {}], ['tenant_settings', 'default_provider_tax_code', {}],
      ['client_tax_settings', 'tax_provider_override', { tax_provider_override: 'none' }],
      ['invoices', 'tax_provider', { tax_provider: 'avalara' }], ['service_catalog', 'provider_tax_code', {}],
    ] as const) {
      const rows = () => db(table).where({ tenant: target });
      const found = await rows().where(where).first();
      const key = table === 'tenant_settings' ? {} : table === 'invoices' ? { invoice_id: found.invoice_id }
        : table === 'service_catalog' ? { service_id: found.service_id } : { billing_profile_id: found.billing_profile_id };
      await rows().where(key).update({ [column]: null });
      await expect(activate(), `${table}.${column}`).rejects.toThrow(/mismatch|reconciliation failed/);
      await rows().where(key).update({ [column]: found[column] });
    }
    await activate();
  }, 180_000);

  it('leave the export of a workspace without a provider as it was', async () => {
    const source = randomUUID();
    await seed(source, false);
    const { path, notes, csv, columns, version } = await exportWorkspace(source);
    expect(version).toBe('2.13.0');
    expect(validateAmpPackage(path).diagnostics).toEqual([]);
    expect(Object.values(columns)).not.toContain(true);
    expect(headers(csv).filter(([, present]) => present)).toEqual([]);
    expect(notes).toEqual([]);

    const { target, activate } = await transfer(path);
    await activate();
    expect(await settings(target)).toEqual(await settings(source));
  }, 180_000);

  it('keep the provider defaults of a destination where the package names none', async () => {
    const tenant = randomUUID();
    await db('tenants').insert({ tenant, client_name: 'Destination', email: `owner-${tenant}@example.invalid`, product_code: 'psa' });
    await db('tenant_settings').insert({ tenant, default_tax_provider: 'avalara', default_provider_tax_code: 'KEPT' });
    const restore = (payload: Record<string, unknown>) => db.transaction(trx => restoreTenantSettings(trx, { tenant } as never, payload));
    const stored = () => db('tenant_settings').where({ tenant }).first('default_tax_provider', 'default_provider_tax_code');

    await restore({ settings: null, ticket_display: null });
    expect(await stored()).toEqual({ default_tax_provider: 'avalara', default_provider_tax_code: 'KEPT' });
    await restore({ default_provider_tax_code: 'ARRIVED' });
    expect(await stored()).toEqual({ default_tax_provider: 'avalara', default_provider_tax_code: 'ARRIVED' });
  });
});
