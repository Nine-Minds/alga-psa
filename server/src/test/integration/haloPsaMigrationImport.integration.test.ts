/**
 * A HaloPSA import on a real database, from the part files a pull stores to the
 * Alga records: prepare in the worker's own handler, then plan and apply.
 * Permissions are real roles, so a missing grant is the product's own refusal.
 *
 * The files are the connector's fixtures, built from HaloPSA's published
 * shapes. This does not show how a real account behaves.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import { runWithTenant, tenantDb } from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';
import { handleMigrationPrepareJob } from '@alga-psa/jobs/handlers/migrationPrepareHandler';
import { mspManagerImportNamespace } from '@alga-psa/jobs/lib/migrations/mspManagerUpload';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { MigrationPlanner } from '../../lib/migrations/MigrationPlanner';
import { MigrationDomainApplier } from '../../lib/migrations/appliers/MigrationDomainApplier';
import type { MigrationJobConfiguration } from '../../lib/migrations/types';

// Citus cannot clone the schema template and runs every migration.
const HOOK_TIMEOUT = process.env.TEST_DB_BACKEND === 'citus' ? 900_000 : 180_000;
const FIXTURES = path.resolve(__dirname, '../../../../packages/migration-connectors/fixtures/halopsa');
const REQUIRED = ['Clients.csv', 'Sites.csv', 'Users.csv', 'Agents.csv', 'Tickets.csv', 'Actions.csv', 'Assets.csv'];
const ALL_FILES = fs.readdirSync(FIXTURES);
const ALL_GRANTS = ['import_export:manage', 'contact:create', 'service:create', 'billing:create', 'time_entry:create',
  'time_sheet:approve', 'time_sheet:read_all', 'ticket:read', 'ticket:update', 'vendor:update', 'vendor:create'];

interface Fixture {
  tenant: string;
  owner: string;
  technician: string;
  configuration: MigrationJobConfiguration;
}

let db: Knex;
const tenants = new Set<string>();
const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const tenantRows = () => tenantDb(db, '__test_tenant_fixture__').unscoped('tenants', 'test fixture creates and removes tenant rows');

async function createFixture(grants: string[] = ALL_GRANTS): Promise<Fixture> {
  const tenant = uuidv4(), owner = uuidv4(), technician = uuidv4();
  const board = uuidv4(), open = uuidv4(), closed = uuidv4(), priority = uuidv4(), fallbackClient = uuidv4(), serviceType = uuidv4();
  tenants.add(tenant);
  await tenantRows().insert({ tenant, client_name: `Halo import ${tenant.slice(0, 8)}`, email: `halo-${tenant.slice(0, 8)}@example.com` });
  await table(tenant, 'users').insert([
    { tenant, user_id: owner, username: `owner-${tenant}`, email: `owner-${tenant}@example.com`, hashed_password: 'not-used', user_type: 'internal' },
    { tenant, user_id: technician, username: `tess-${tenant}`, email: `tess-${tenant}@example.com`, hashed_password: 'not-used', user_type: 'internal',
      timezone: 'America/New_York' },
  ]);
  await grantUserPermissions(db, tenant, owner, grants.map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] })));
  await table(tenant, 'tax_regions').insert({ tenant, region_code: 'US-TEST', region_name: 'Test Region', is_active: true });
  await table(tenant, 'tax_rates').insert({
    tenant, tax_rate_id: uuidv4(), tax_percentage: 0, region_code: 'US-TEST', description: 'Test rate', start_date: '2020-01-01', is_active: true,
  });
  await table(tenant, 'default_billing_settings').insert({ tenant, default_currency_code: 'USD' });
  await table(tenant, 'service_types').insert({ tenant, id: serviceType, name: 'Hardware', is_active: true });
  await table(tenant, 'clients').insert({ tenant, client_id: fallbackClient, client_name: 'Unplaced records' });
  await table(tenant, 'boards').insert({
    tenant, board_id: board, board_name: 'Imported', display_order: 10, is_default: true, is_inactive: false, category_type: 'custom', priority_type: 'custom',
  });
  await table(tenant, 'priorities').insert({
    tenant, priority_id: priority, priority_name: 'Normal', item_type: 'ticket', order_number: 10, color: '#3B82F6', created_by: owner,
  });
  await table(tenant, 'statuses').insert([
    { tenant, status_id: open, board_id: board, name: 'Open', status_type: 'ticket', item_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: owner },
    { tenant, status_id: closed, board_id: board, name: 'Closed', status_type: 'ticket', item_type: 'ticket', is_closed: true, is_default: false, order_number: 90, created_by: owner },
  ]);
  await table(tenant, 'asset_statuses').insert([
    { tenant, slug: 'active', label: 'Active', kind: 'deployable', is_builtin: true, is_active: true, display_order: 0 },
    { tenant, slug: 'retired', label: 'Retired', kind: 'archived', is_builtin: true, is_active: true, display_order: 4 },
  ]);
  return {
    tenant, owner, technician,
    configuration: {
      defaultClientId: fallbackClient,
      tickets: {
        boardId: board, defaultRequesterClientId: fallbackClient,
        statusMapping: { New: open, 'In Progress': open, Closed: closed },
        priorityMapping: { Low: priority, Medium: priority, High: priority },
      },
      assets: { assetTypeMapping: { Laptop: 'workstation', Printer: 'printer' } },
      products: { serviceTypeId: serviceType },
      // Omar is left out, so his time has nobody to belong to.
      technicians: { userMapping: { 'tess@msp.example': technician } },
    },
  };
}

async function cleanup(tenant: string): Promise<void> {
  // The objects go first: their rows name them.
  await runWithTenant(tenant, async () => {
    for (const file of await table(tenant, 'external_files').where({ is_deleted: false }).select('file_id', 'uploaded_by_id')) {
      await table(tenant, 'migration_jobs').where({ source_file_id: file.file_id }).update({ source_file_id: null });
      await StorageService.deleteFile(file.file_id, file.uploaded_by_id);
    }
  });
  for (const name of [
    'migration_identity_mappings', 'migration_jobs', 'vendor_products', 'product_inventory_settings', 'vendors', 'service_prices', 'service_catalog',
    'service_types', 'default_billing_settings', 'asset_history', 'asset_facts', 'workstation_assets', 'printer_assets', 'assets',
    'asset_number_reservations', 'asset_tag_claims', 'asset_statuses', 'comments', 'comment_threads', 'collaboration_actor_references',
    'external_entity_links', 'ticket_audit_logs', 'time_entries', 'tickets', 'next_number', 'contact_phone_numbers', 'contact_locations',
    'contact_additional_email_addresses', 'contacts', 'client_locations', 'statuses', 'priorities', 'board_close_rules', 'boards',
    'client_tax_settings', 'client_tax_rates', 'tax_rates', 'tax_regions', 'client_contracts', 'contracts', 'client_billing_profiles', 'clients',
    'user_roles', 'role_permissions', 'permissions', 'roles', 'external_files', 'users',
  ]) await table(tenant, name).del();
  await tenantRows().where({ tenant }).del();
}

/** Store the files as a pull does: ordered parts, the header in the first only. */
async function storeParts(fixture: Fixture, files: string[], extraActions: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const file of files) {
    let content = fs.readFileSync(path.join(FIXTURES, file), 'utf8');
    if (file === 'Actions.csv' && extraActions.length) content += `${extraActions.join('\n')}\n`;
    const lines = content.trimEnd().split('\n');
    const parts = file === 'Actions.csv' ? [lines.slice(0, 3), lines.slice(3)] : [lines];
    for (const [index, part] of parts.entries()) {
      const bytes = Buffer.from(`${part.join('\n')}\n`);
      const stored = await StorageService.uploadStream(fixture.tenant, Readable.from(bytes), `${file}.part${String(index + 1).padStart(4, '0')}`, {
        mime_type: 'text/csv', uploaded_by_id: fixture.owner, size: bytes.byteLength, origin: 'system-artifact',
      });
      ids.push(stored.file_id);
    }
  }
  return ids;
}

/** A pulled job, prepared and configured, as it stands before the operator applies it. */
async function prepareImport(fixture: Fixture, files = ALL_FILES, extraActions: string[] = [], excludeRecordTypes: string[] = []): Promise<string> {
  const job = uuidv4();
  await runWithTenant(fixture.tenant, async () => {
    const ids = await storeParts(fixture, files, extraActions);
    await table(fixture.tenant, 'migration_jobs').insert({
      tenant: fixture.tenant, migration_job_id: job, owner_user_id: fixture.owner, source_file_name: 'HaloPSA', source_type: 'halopsa-rest',
      source_account_key: 'main', source_origin: 'pull', source_file_ids: JSON.stringify(ids), state: 'uploaded',
      ...(excludeRecordTypes.length ? { pull_options: JSON.stringify({ excludeRecordTypes }) } : {}),
    });
    await handleMigrationPrepareJob(uuidv4(), { tenantId: fixture.tenant, userId: fixture.owner, migrationJobId: job });
  });
  const row = await table(fixture.tenant, 'migration_jobs').where({ migration_job_id: job }).first();
  expect(row.state, row.error ?? '').toBe('needs_configuration');
  expect(row.source_system).toBe('halopsa');
  await table(fixture.tenant, 'migration_jobs').where({ migration_job_id: job }).update({ configuration: JSON.stringify(fixture.configuration) });
  return job;
}

const preflight = (fixture: Fixture, job: string) =>
  runWithTenant(fixture.tenant, () => new MigrationPlanner(db, fixture.tenant).preflight(job));
const apply = (fixture: Fixture, job: string) =>
  runWithTenant(fixture.tenant, () => new MigrationDomainApplier(db, fixture.tenant).applyJob(job, fixture.owner));

async function stagedCounts(fixture: Fixture, job: string): Promise<Record<string, number>> {
  const rows = await table(fixture.tenant, 'migration_staged_records').where({ migration_job_id: job })
    .groupBy('entity_type').select('entity_type').count({ count: '*' });
  return Object.fromEntries(rows.map((row: any) => [row.entity_type, Number(row.count)]));
}

async function outcomes(fixture: Fixture, job: string, action: string) {
  return table(fixture.tenant, 'migration_record_outcomes').where({ migration_job_id: job, action });
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  process.env.APP_ENV = process.env.APP_ENV || 'test';
  db = await createTestDbConnection({ runSeeds: false });
}, HOOK_TIMEOUT);

afterEach(async () => {
  for (const tenant of [...tenants]) {
    await cleanup(tenant);
    tenants.delete(tenant);
  }
}, HOOK_TIMEOUT);

afterAll(async () => { await db?.destroy().catch(() => undefined); }, HOOK_TIMEOUT);

describe('HaloPSA import', () => {
  it('imports pulled parts once, keeps the Halo ids in the ledger, and adds only what is new later', async () => {
    const fixture = await createFixture();
    const { tenant, technician } = fixture;
    // 02:00 UTC is still the evening before in New York.
    const late = '1001,4,2026-01-07T02:00:00Z,Checked again,Private Note,true,Tess Tech,0,7,7,0.5,true,,';
    const first = await prepareImport(fixture, REQUIRED, [late]);
    expect(await stagedCounts(fixture, first)).toEqual({
      organizations: 2, locations: 2, contacts: 2, tickets: 3, ticket_comments: 6, time_entries: 4, assets: 2,
    });
    const plan = await preflight(fixture, first);
    expect(plan.issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);
    expect(plan.issues).toContainEqual(expect.objectContaining({ code: 'TIME_ENTRY_TECHNICIAN_UNMAPPED', recordCount: 1 }));
    const applied = await apply(fixture, first);
    expect((await outcomes(fixture, first, 'failed')).map((row) => row.errors)).toEqual([]);
    expect(applied).toMatchObject({ failed: 0, created: 20, skipped: 1 });

    // The lookup another integration uses: a Halo client id to the Alga client.
    const mapping = await table(tenant, 'migration_identity_mappings').where({ entity_type: 'organizations', source_record_id: '12' }).first();
    expect(mapping.namespace).toBe(`halopsa:${mspManagerImportNamespace(tenant, 'main')}`);
    const client = await table(tenant, 'clients').where({ client_id: mapping.target_entity_id }).first();
    expect(client.client_name).toBe('Northwind Example');

    // Halo names both "Active", and the second is inactive there.
    expect(await table(tenant, 'assets').orderBy('asset_tag').select('asset_tag', 'status')).toEqual([
      { asset_tag: 'AT-041', status: 'active' }, { asset_tag: 'AT-042', status: 'retired' },
    ]);

    const ticketId = async (id: string) => (await table(tenant, 'migration_identity_mappings').where({ entity_type: 'tickets', source_record_id: id }).first()).target_entity_id;
    const jam = await ticketId('1001');
    const ticket = await table(tenant, 'tickets').where({ ticket_id: jam }).first();
    expect(ticket).toMatchObject({ client_id: client.client_id, title: 'Printer jam', is_closed: true });
    expect(new Date(ticket.entered_at).toISOString()).toBe('2026-01-05T09:00:00.000Z');
    expect(await table(tenant, 'external_entity_links').where({ entity_id: jam }).first('external_id', 'realm')).toEqual({ external_id: '1001', realm: 'halopsa' });

    const comments = await table(tenant, 'comments').where({ ticket_id: jam }).orderBy('created_at').select('note', 'is_internal');
    const visibility = (words: string) => comments.find((row) => JSON.stringify(row.note).includes(words))?.is_internal;
    expect(visibility('Looking at it')).toBe(false);
    expect(visibility('Roller is worn')).toBe(true);
    const reply = await table(tenant, 'comments').where({ ticket_id: await ticketId('1002') }).first();
    expect(reply.contact_id).toBeTruthy();
    expect(reply.is_internal).toBe(false);

    const work = await table(tenant, 'time_entries').where({ work_item_id: jam }).orderBy('start_time');
    expect(work).toHaveLength(3);
    expect(work.every((row) => row.user_id === technician && Number(row.billable_duration) === 0)).toBe(true);
    const evening = work[2];
    expect(new Date(evening.start_time).toISOString()).toBe('2026-01-07T02:00:00.000Z');
    expect(evening.work_timezone).toBe('America/New_York');
    expect(evening.work_date instanceof Date ? evening.work_date.toISOString().slice(0, 10) : String(evening.work_date).slice(0, 10)).toBe('2026-01-06');

    // The same files again, under the same account key.
    const again = await prepareImport(fixture, REQUIRED, [late]);
    await preflight(fixture, again);
    expect(await apply(fixture, again)).toMatchObject({ created: 0, failed: 0 });

    // A later pull that also holds the catalog and the contracts.
    const later = await prepareImport(fixture, ALL_FILES, [late]);
    const fuller = await preflight(fixture, later);
    expect(fuller.issues).toContainEqual(expect.objectContaining({ code: 'ATTACHMENT_FILES_EXCLUDED', recordCount: 1 }));
    expect(fuller.issues).toContainEqual(expect.objectContaining({ code: 'CATALOG_PRICES_DEFERRED', recordCount: 2 }));
    // Two products, two supplier offers and two contracts.
    expect(await apply(fixture, later)).toMatchObject({ created: 6, failed: 0 });
    expect(await table(tenant, 'tickets')).toHaveLength(3);
    const contracts = await table(tenant, 'contracts').orderBy('contract_name');
    expect(contracts).toMatchObject([
      { contract_name: 'Backup only', status: 'draft', is_active: false, billing_frequency: 'monthly', currency_code: 'USD' },
      { contract_name: 'NW-SUPPORT', status: 'draft', is_active: false, billing_frequency: 'monthly', owner_client_id: client.client_id },
    ]);
    expect(await table(tenant, 'client_contracts').where({ is_active: true })).toHaveLength(0);
    expect((await table(tenant, 'vendors').orderBy('vendor_name')).map((row) => row.vendor_name)).toEqual(['Example Distribution', 'Second Source Example']);
    // No Halo sales price was published: it waits for review in Price Books.
    expect((await table(tenant, 'service_prices')).map((row) => Number(row.rate)).filter((rate) => rate === 19999 || rate === 800)).toEqual([]);
  }, HOOK_TIMEOUT);

  it('imports without the excluded types, repeats without duplicates, and adds them when they are included later', async () => {
    const fixture = await createFixture();
    const { tenant } = fixture;
    const excluded = ['assets', 'contracts', 'products'];
    const dropped = ['Assets.csv', 'Contracts.csv', 'Items.csv', 'ItemSuppliers.csv'];
    const files = ALL_FILES.filter((file) => !dropped.includes(file));
    const first = await prepareImport(fixture, files, [], excluded);
    const staged = { organizations: 2, locations: 2, contacts: 2, tickets: 3, ticket_comments: 5, time_entries: 3 };
    expect(await stagedCounts(fixture, first)).toEqual(staged);
    const plan = await preflight(fixture, first);
    expect(plan.issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);
    expect(plan.excludedRecordTypes?.map((entry) => entry.type).sort()).toEqual(excluded);
    expect(await apply(fixture, first)).toMatchObject({ failed: 0 });

    const names = ['clients', 'client_locations', 'contacts', 'tickets', 'comments', 'time_entries', 'assets', 'contracts', 'vendors', 'vendor_products', 'migration_identity_mappings'];
    const totals = async () => Object.fromEntries(await Promise.all(names.map(async (name) =>
      [name, Number((await table(tenant, name).count({ count: '*' }).first())!.count)])));
    const before = await totals();
    expect(before).toMatchObject({ tickets: 3, assets: 0, contracts: 0, vendors: 0, vendor_products: 0 });

    // The same exclusions again, this time with the excluded files present.
    const again = await prepareImport(fixture, ALL_FILES, [], excluded);
    expect(await stagedCounts(fixture, again)).toEqual(staged);
    await preflight(fixture, again);
    expect(await apply(fixture, again)).toMatchObject({ created: 0, failed: 0 });
    expect(await totals()).toEqual(before);

    const later = await prepareImport(fixture, ALL_FILES);
    await preflight(fixture, later);
    // Two assets, two products, two supplier offers and two contracts.
    expect(await apply(fixture, later)).toMatchObject({ created: 8, failed: 0 });
    expect(await totals()).toMatchObject({ tickets: 3, assets: 2, contracts: 2, vendor_products: 2 });
  }, HOOK_TIMEOUT);

  it.each([
    ['billing:create', 'contracts'],
    ['time_entry:create', 'time_entries'],
  ])('writes nothing without %s', async (missing, target) => {
    const fixture = await createFixture(ALL_GRANTS.filter((grant) => grant !== missing));
    const job = await prepareImport(fixture);
    await preflight(fixture, job);
    await expect(apply(fixture, job)).rejects.toThrow(`AMP_PERMISSION_DENIED:${missing}`);
    expect(await table(fixture.tenant, target)).toHaveLength(0);
    expect(await table(fixture.tenant, 'tickets')).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it.each(['vendor:update', 'vendor:create'])('refuses supplier offers without %s and imports the rest', async (missing) => {
    const fixture = await createFixture(ALL_GRANTS.filter((grant) => grant !== missing));
    const job = await prepareImport(fixture);
    await preflight(fixture, job);
    expect(await apply(fixture, job)).toMatchObject({ failed: 2 });
    const failed = await outcomes(fixture, job, 'failed');
    expect(JSON.stringify(failed)).toContain(`AMP_PERMISSION_DENIED:${missing}`);
    expect(await table(fixture.tenant, 'vendors')).toHaveLength(0);
    expect(await table(fixture.tenant, 'vendor_products')).toHaveLength(0);
    expect(await table(fixture.tenant, 'tickets')).toHaveLength(3);
  }, HOOK_TIMEOUT);
});
