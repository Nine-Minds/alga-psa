/**
 * T035 / F075 / F076 (plan 2026-11-09-asset-checkout-parity, FR-I I5 + I6):
 * the CSV asset import checks assets out to holders resolved from optional
 * holder columns (through the checkout engine, source='import'), and the asset
 * export carries holder_kind / holder_name / checkout_due_date.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const HOOK_TIMEOUT = 180_000;

const state = vi.hoisted(() => ({
  tenant: '',
  userId: '',
  csv: '',
  db: null as unknown as Knex,
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    hasPermission: vi.fn().mockResolvedValue(true),
    withAuth: (action: any) => async (...args: unknown[]) =>
      action({ user_id: state.userId }, { tenant: state.tenant }, ...args),
  };
});
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: state.db, tenant: state.tenant }),
    withTransaction: async (knex: Knex, cb: (trx: Knex.Transaction) => Promise<unknown>) =>
      knex.transaction(cb),
  };
});
vi.mock('@/lib/db/db', () => ({ getConnection: async () => state.db }));
vi.mock('@/lib/db', () => ({
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('server/src/services/job.service', () => ({
  JobService: { create: async () => ({ updateJobStatus: vi.fn().mockResolvedValue(undefined) }) },
}));
vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: { downloadFile: async () => ({ buffer: Buffer.from(state.csv, 'utf8') }) },
}));

let db: Knex;
const cleanupTenants = new Set<string>();

const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const unscoped = (name: string) =>
  tenantDb(db, '__asset_csv_holder_fixture__').unscoped(name, 'asset csv holder integration fixture');

interface Fixture {
  tenantId: string;
  userId: string;
  clientId: string;
  contactId: string;
  staffUserId: string;
  locationId: string;
}

async function seed(): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);
  await unscoped('tenants').insert({
    tenant: tenantId,
    client_name: `CSV Holder ${tenantId.slice(0, 6)}`,
    email: `${tenantId}@example.com`,
  });
  const mkUser = async (username: string, first: string, last: string, email: string) => {
    const id = randomUUID();
    await table(tenantId, 'users').insert({
      tenant: tenantId, user_id: id, username, hashed_password: 'x', first_name: first,
      last_name: last, email, user_type: 'internal', is_inactive: false,
    });
    return id;
  };
  const userId = await mkUser('importer', 'Maya', 'Importer', 'importer@example.com');
  const staffUserId = await mkUser('tech.sam', 'Sam', 'Tech', 'sam.tech@example.com');
  const clientId = randomUUID();
  await table(tenantId, 'clients').insert({ tenant: tenantId, client_id: clientId, client_name: 'Acme' });
  const contactId = randomUUID();
  await table(tenantId, 'contacts').insert({
    tenant: tenantId, contact_name_id: contactId, full_name: 'Jane Doe', email: 'jane.doe@acme.test', client_id: clientId,
  });
  const locationId = randomUUID();
  await table(tenantId, 'client_locations').insert({
    tenant: tenantId, location_id: locationId, client_id: clientId, location_name: 'NYC Office',
    address_line1: '1 Main St', city: 'New York', country_code: 'US', country_name: 'United States', is_active: true,
  });
  await table(tenantId, 'asset_statuses').insert([
    { tenant: tenantId, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true },
  ]);
  state.tenant = tenantId;
  state.userId = userId;
  return { tenantId, userId, clientId, contactId, staffUserId, locationId };
}

async function runImport(fx: Fixture, csv: string, columns: string[]) {
  state.csv = csv;
  const { ImportRegistry } = await import('@/lib/imports/ImportRegistry');
  const { registerDefaultImporters } = await import('@/lib/imports/registerDefaultImporters');
  const { ImportManager } = await import('@/lib/imports/ImportManager');
  const { handleAssetImportJob } = await import('@/lib/jobs/handlers/assetImportHandler');
  const registry = ImportRegistry.getInstance();
  registerDefaultImporters(registry);
  const manager = new ImportManager(registry);
  const sources = await manager.getAvailableSources(fx.tenantId);
  const source = sources.find((s) => s.sourceType === 'csv_upload')!;
  const fieldMapping = columns.map((c) => ({ sourceField: c, targetField: c, required: false }));
  const job = await manager.initiateImport(fx.tenantId, source.id, {
    createdBy: fx.userId,
    file: { fileName: 'a.csv', originalName: 'a.csv', size: csv.length, mimeType: 'text/csv' },
    totalRows: csv.trim().split('\n').length - 1,
    context: { storageFileId: randomUUID(), fieldMapping, associatedClientId: fx.clientId } as any,
  });
  await handleAssetImportJob({
    id: randomUUID(),
    data: { tenantId: fx.tenantId, userId: fx.userId, importJobId: job.import_job_id, jobServiceId: randomUUID() },
  } as any);
  const items = await table(fx.tenantId, 'import_job_items').where({ import_job_id: job.import_job_id }).select('*');
  const jobRow = await table(fx.tenantId, 'import_jobs').where({ import_job_id: job.import_job_id }).first();
  return { items, jobRow, job, manager, fieldMapping };
}

async function assetByName(fx: Fixture, name: string) {
  return table(fx.tenantId, 'assets').where({ name }).first();
}
async function openCheckout(fx: Fixture, assetId: string) {
  return table(fx.tenantId, 'checkouts').where({ item_kind: 'asset', item_id: assetId }).whereNull('checked_in_at').first();
}

describe('asset CSV holder import/export (T035)', () => {
  beforeAll(async () => {
    await wireLocalTestDbEnv();
    db = await createTestDbConnection();
    state.db = db;
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) {
      for (const name of ['import_job_items', 'import_jobs', 'import_sources', 'external_entity_mappings', 'checkouts', 'asset_history', 'assets', 'asset_statuses', 'client_locations', 'contacts', 'clients', 'users']) {
        await table(tenant, name).del().catch(() => undefined);
      }
      await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
    }
    await db?.destroy();
  }, HOOK_TIMEOUT);

  it('imports holder rows through the engine and reports bad rows without blocking the rest', async () => {
    const fx = await seed();
    const columns = ['name', 'asset_type', 'holder_email', 'holder_username', 'holder_location', 'expected_checkin_date'];
    const csv = [
      columns.join(','),
      'A-contact,workstation,JANE.DOE@acme.test ,,,',
      'A-user,workstation,,Tech.Sam,,',
      'A-location,workstation,,,nyc office,2030-06-30',
      'A-none,workstation,,,,',
      'E-unknown,workstation,nobody@acme.test,,,',
      'E-two,workstation,jane.doe@acme.test,tech.sam,,',
      'E-due,workstation,,,,2030-01-01',
    ].join('\n');

    const { items, jobRow } = await runImport(fx, csv, columns);

    const contactAsset = await assetByName(fx, 'A-contact');
    const co = await openCheckout(fx, contactAsset.asset_id);
    expect(co).toMatchObject({ holder_kind: 'contact', holder_id: fx.contactId, source: 'import' });
    expect(contactAsset.contact_name_id).toBe(fx.contactId);

    const userAsset = await assetByName(fx, 'A-user');
    expect(await openCheckout(fx, userAsset.asset_id)).toMatchObject({ holder_kind: 'user', holder_id: fx.staffUserId, source: 'import' });

    const locAsset = await assetByName(fx, 'A-location');
    const locCo = await openCheckout(fx, locAsset.asset_id);
    expect(locCo).toMatchObject({ holder_kind: 'location', holder_id: fx.locationId, source: 'import' });
    expect(new Date(locCo.expected_checkin_at).toISOString().slice(0, 10)).toBe('2030-06-30');

    const noneAsset = await assetByName(fx, 'A-none');
    expect(noneAsset).toBeTruthy();
    expect(await openCheckout(fx, noneAsset.asset_id)).toBeUndefined();

    for (const name of ['E-unknown', 'E-two', 'E-due']) {
      expect(await assetByName(fx, name)).toBeUndefined();
    }
    const errors = items.filter((i: any) => i.status === 'error').map((i: any) => i.error_message as string);
    expect(errors).toHaveLength(3);
    expect(errors.some((m) => /does not match/i.test(m))).toBe(true);
    expect(errors.some((m) => /Only one holder column/i.test(m))).toBe(true);
    expect(errors.some((m) => /requires a holder/i.test(m))).toBe(true);
    expect(jobRow.created_rows).toBe(4);
    expect(jobRow.error_rows).toBe(3);

    // Export: display names only, empty for the unheld asset.
    const { loadAssetExportHolders } = await import('@/lib/api/services/assetExportHolders');
    const holders = await loadAssetExportHolders(db, fx.tenantId, [
      contactAsset.asset_id, userAsset.asset_id, locAsset.asset_id, noneAsset.asset_id,
    ]);
    expect(holders.get(contactAsset.asset_id)).toEqual({ holder_kind: 'contact', holder_name: 'Jane Doe', checkout_due_date: '' });
    expect(holders.get(userAsset.asset_id)).toMatchObject({ holder_kind: 'user', holder_name: 'Sam Tech' });
    expect(holders.get(locAsset.asset_id)).toMatchObject({ holder_kind: 'location', holder_name: 'NYC Office' });
    expect(holders.get(locAsset.asset_id)!.checkout_due_date).toMatch(/^2030-06-30/);
    expect(holders.has(noneAsset.asset_id)).toBe(false);

    const { ApiAssetController } = await import('@/lib/api/controllers/ApiAssetController');
    const controller = new ApiAssetController() as any;
    const allRows = await table(fx.tenantId, 'assets').select('*');
    controller.authorize = async () => ({ context: { tenant: fx.tenantId, user: { user_id: fx.userId } }, denied: null });
    controller.assetService = { list: async () => ({ data: allRows, total: allRows.length }) };
    controller.projectAssetRows = async (_c: unknown, rows: any[]) => rows;
    const csvRes = await controller.export(new Request('http://x/api/v1/assets/export?format=csv'));
    const csvText = await csvRes.text();
    const [header, ...lines] = csvText.split('\n');
    const cols = header.split(',');
    for (const c of ['holder_kind', 'holder_name', 'checkout_due_date']) expect(cols).toContain(c);
    const kindIdx = cols.indexOf('holder_kind');
    const nameIdx = cols.indexOf('holder_name');
    expect(lines.length).toBe(4);
    const noneLine = lines.find((l: string) => l.includes('A-none'))!.split(',');
    expect(noneLine[kindIdx]).toBe('');
    expect(noneLine[nameIdx]).toBe('');

    const jsonRes = await controller.export(new Request('http://x/api/v1/assets/export?format=json&fields=name,holder_name,checkout_due_date'));
    const json = await jsonRes.json();
    const byName = Object.fromEntries(json.data.map((r: any) => [r.name, r]));
    expect(byName['A-contact']).toEqual({ name: 'A-contact', holder_name: 'Jane Doe', checkout_due_date: '' });
    expect(byName['A-none']).toEqual({ name: 'A-none', holder_name: '', checkout_due_date: '' });
  }, HOOK_TIMEOUT);

  it('imports a legacy CSV (old columns only) exactly as before', async () => {
    const fx = await seed();
    const columns = ['name', 'asset_type', 'serial_number'];
    const csv = [columns.join(','), 'L-1,workstation,SN-1', 'L-2,server,SN-2'].join('\n');
    const { jobRow } = await runImport(fx, csv, columns);
    expect(jobRow.created_rows).toBe(2);
    expect(jobRow.error_rows).toBe(0);
    const asset = await assetByName(fx, 'L-1');
    expect(asset.holder_kind ?? null).toBeNull();
    const count = await table(fx.tenantId, 'checkouts').count<{ count: string }[]>('* as count');
    expect(Number(count[0].count)).toBe(0);
  }, HOOK_TIMEOUT);
});
