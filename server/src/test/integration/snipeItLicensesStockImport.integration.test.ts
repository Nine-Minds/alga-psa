/**
 * T036 — Snipe-IT connector against a recorded API fixture (plan
 * 2026-11-09-asset-checkout-parity, FR-J J1/J4/J6/J7; F077-F084).
 *
 * Runs one recorded Snipe-IT instance through the real puller, the AMP package
 * builder, staging, the dry-run preview (planner) and apply, against the local
 * Postgres, and proves:
 *
 * 1. Hardware, users, locations, statuses, licenses with seats, accessories,
 *    consumables, components and open checkouts all land, with Snipe-IT dates preserved.
 * 2. Licenses land in `software_licenses`; seat holders are checked out through the
 *    checkout engine and resolve through the staged contacts/assets/MSP users, never raw ids.
 * 3. One stock location per Snipe-IT location (client-owned when the location has a company,
 *    an MSP warehouse when it has none); stock levels end where Snipe-IT says they are and
 *    never go negative; accessories are checked out, consumables issued, components installed.
 * 4. A license and a stock location that already exist are matched (and enriched), not duplicated,
 *    and the preview says so.
 * 5. Product keys never reach the package, staged payloads, or any table.
 * 6. A second full run plans zero creations and writes nothing.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { tenantDb } from '@alga-psa/db';
import {
  pullAndProduceSnipeItAmp,
  type SnipeItFeedDataset,
} from '@alga-psa/migration-connectors';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { MigrationStager } from '../../lib/migrations/MigrationStager';
import { MigrationPlanner } from '../../lib/migrations/MigrationPlanner';
import { MigrationDomainApplier } from '../../lib/migrations/appliers/MigrationDomainApplier';
import { loadMigrationPreflightRecords } from '../../lib/migrations/migrationPreflightService';
import type { MigrationJobConfiguration } from '../../lib/migrations/types';
import { MIGRATION_PHASE_ORDER } from '../../lib/migrations/types';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';

const HOOK_TIMEOUT = 180_000;
const NAMESPACE = 't036';
const PRODUCT_KEY_SECRET = 'T036-SECRET-KEY-AAAAA-BBBBB';

type ColumnInfoMap = Record<string, unknown>;

let db: Knex;
let workDir: string;
const tenantsToCleanup = new Set<string>();
let tenantColumns: ColumnInfoMap;
let userColumns: ColumnInfoMap;
let clientColumns: ColumnInfoMap;

function hasColumn(columns: ColumnInfoMap, columnName: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns, columnName);
}

function tenantTable(tenantId: string, table: string) {
  return tenantDb(db, tenantId).table(table);
}

function tenantRows() {
  return tenantDb(db, '__test_tenant_fixture__').unscoped(
    'tenants',
    'test fixture creates and removes tenant rows',
  );
}

function schemaTable(table: string) {
  return tenantDb(db, '__test_schema__').unscoped(
    table,
    'columnInfo reads schema metadata, not tenant rows',
  );
}

const CLEANUP_ORDER = [
  'checkouts',
  'stock_movements',
  'stock_levels',
  'product_inventory_settings',
  'stock_locations',
  'software_licenses',
  'migration_identity_mappings',
  'migration_jobs',
  'asset_assignments',
  'asset_history',
  'asset_facts',
  'server_assets',
  'workstation_assets',
  'assets',
  'asset_number_reservations',
  'asset_tag_claims',
  'asset_type_registry',
  'asset_statuses',
  'document_associations',
  'document_block_content',
  'documents',
  'vendor_products',
  'service_prices',
  'service_catalog',
  'service_types',
  'vendors',
  'default_billing_settings',
  'contact_phone_numbers',
  'contact_locations',
  'contact_additional_email_addresses',
  'contacts',
  'client_locations',
  'tenant_companies',
  'clients',
  'next_number',
  'user_roles',
  'role_permissions',
  'permissions',
  'roles',
  'users',
] as const;

async function cleanupTenant(tenantId: string): Promise<void> {
  // The stock ledger is append-only by trigger; only a superuser can relax it. The test DB is
  // throwaway, so a failed best-effort cleanup (ledger FKs pin parents) is tolerated.
  await db
    .transaction(async (trx) => {
      await trx.raw("SET LOCAL session_replication_role = 'replica'");
      await tenantDb(trx, tenantId).table('stock_movements').del();
    })
    .catch(() => undefined);
  for (const table of CLEANUP_ORDER) {
    if (table === 'stock_movements') continue;
    await tenantTable(tenantId, table).del().catch(() => undefined);
  }
  await tenantRows().where({ tenant: tenantId }).del().catch(() => undefined);
}

/** Tables a re-run must leave exactly as the first run did. */
const COUNTED_TABLES = [
  'clients',
  'client_locations',
  'contacts',
  'assets',
  'vendors',
  'software_licenses',
  'stock_locations',
  'service_catalog',
  'product_inventory_settings',
  'stock_levels',
  'stock_movements',
  'checkouts',
  'asset_history',
  'migration_identity_mappings',
] as const;

async function snapshotRowCounts(tenantId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of COUNTED_TABLES) {
    const row = await tenantTable(tenantId, table).count({ count: '*' }).first();
    counts[table] = Number(row?.count ?? 0);
  }
  return counts;
}

interface Fixture {
  tenantId: string;
  ownerUserId: string;
  mspStaffUserId: string;
  clientAcmeId: string;
  mspClientId: string;
  existingLocationId: string;
  existingContactId: string;
  rmmAssetId: string;
  existingLicenseId: string;
  existingStockLocationId: string;
  serviceTypeId: string;
}

async function createFixture(): Promise<Fixture> {
  const tenantId = uuidv4();
  const ownerUserId = uuidv4();
  const mspStaffUserId = uuidv4();
  const clientAcmeId = uuidv4();
  const mspClientId = uuidv4();
  const existingLocationId = uuidv4();
  const existingContactId = uuidv4();
  const rmmAssetId = uuidv4();
  const existingLicenseId = uuidv4();
  const existingStockLocationId = uuidv4();
  const serviceTypeId = uuidv4();

  tenantsToCleanup.add(tenantId);

  await tenantRows().insert({
    tenant: tenantId,
    ...(hasColumn(tenantColumns, 'company_name')
      ? { company_name: `SnipeIT T036 ${tenantId.slice(0, 8)}` }
      : { client_name: `SnipeIT T036 ${tenantId.slice(0, 8)}` }),
    email: `snipeit-t036-${tenantId.slice(0, 8)}@example.com`,
    ...(hasColumn(tenantColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(tenantColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const userRow = (userId: string, username: string, first: string, last: string, email: string, role: string) => ({
    tenant: tenantId,
    user_id: userId,
    username,
    hashed_password: 'not-used',
    first_name: first,
    last_name: last,
    user_type: 'internal',
    is_inactive: false,
    ...(hasColumn(userColumns, 'role') ? { role } : {}),
    ...(hasColumn(userColumns, 'email') ? { email } : {}),
    ...(hasColumn(userColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(userColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });
  await tenantTable(tenantId, 'users').insert([
    userRow(ownerUserId, `owner-${tenantId.slice(0, 8)}`, 'Import', 'Owner', `owner-${tenantId.slice(0, 8)}@msp.example`, 'admin'),
    userRow(mspStaffUserId, 'aadmin', 'Alex', 'Admin', 'alex@msp.example', 'technician'),
  ]);
  await grantUserPermissions(db, tenantId, ownerUserId, [
    { resource: 'contact', action: 'create' },
    { resource: 'import_export', action: 'manage' },
    { resource: 'service', action: 'create' },
  ]);

  await tenantTable(tenantId, 'default_billing_settings').insert({
    tenant: tenantId,
    default_currency_code: 'EUR',
  });

  await tenantTable(tenantId, 'asset_statuses').insert([
    { tenant: tenantId, slug: 'active', label: 'Active', kind: 'deployable', display_order: 1, is_active: true, is_builtin: true },
    { tenant: tenantId, slug: 'maintenance', label: 'Maintenance', kind: 'pending', display_order: 2, is_active: true, is_builtin: true },
  ]);
  await tenantTable(tenantId, 'asset_type_registry').insert([
    { tenant: tenantId, slug: 'workstation', name: 'Workstation', is_builtin: true, fields_schema: JSON.stringify([]) },
    { tenant: tenantId, slug: 'server', name: 'Server', is_builtin: true, fields_schema: JSON.stringify([]) },
  ]);

  const clientRow = (clientId: string, name: string) => ({
    tenant: tenantId,
    client_id: clientId,
    client_name: name,
    properties: JSON.stringify({}),
    ...(hasColumn(clientColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(clientColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });
  await tenantTable(tenantId, 'clients').insert([clientRow(clientAcmeId, 'Acme Corp'), clientRow(mspClientId, 'Our MSP Inc')]);
  // MSP-owned stock locations resolve their owner through the tenant's own client record.
  await tenantTable(tenantId, 'tenant_companies').insert({ tenant: tenantId, client_id: mspClientId, is_default: true });

  await tenantTable(tenantId, 'client_locations').insert({
    tenant: tenantId,
    location_id: existingLocationId,
    client_id: clientAcmeId,
    location_name: 'Acme HQ',
    address_line1: '100 Main St',
    city: 'Austin',
    postal_code: '78701',
    country_code: 'US',
    country_name: 'United States',
    is_active: true,
  });
  await tenantTable(tenantId, 'contacts').insert({
    tenant: tenantId,
    contact_name_id: existingContactId,
    client_id: clientAcmeId,
    full_name: 'Jane Doe',
    email: 'jane.doe@acme.example',
  });

  // An RMM-synced laptop the Snipe-IT laptop matches by serial.
  await tenantTable(tenantId, 'assets').insert({
    tenant: tenantId,
    asset_id: rmmAssetId,
    client_id: clientAcmeId,
    asset_type: 'workstation',
    asset_tag: 'AST-RMM-001',
    name: 'ACME-WIN11-RMM',
    serial_number: 'SN-LAP-100',
    status: 'active',
    rmm_provider: 'ninjaone',
    rmm_device_id: 'ninja-dev-100',
    attributes: JSON.stringify({}),
  });

  // A license and a stock location the import must match instead of duplicating.
  await tenantTable(tenantId, 'software_licenses').insert({
    tenant: tenantId,
    license_id: existingLicenseId,
    name: 'Adobe Acrobat',
    client_id: clientAcmeId,
    seats: 1,
  });
  await tenantTable(tenantId, 'stock_locations').insert({
    tenant: tenantId,
    location_id: existingStockLocationId,
    name: 'Acme HQ',
    location_type: 'client_site',
    client_id: clientAcmeId,
    is_active: true,
  });

  await tenantTable(tenantId, 'service_types').insert({
    tenant: tenantId,
    id: serviceTypeId,
    name: 'Hardware',
    is_active: true,
  });

  return {
    tenantId,
    ownerUserId,
    mspStaffUserId,
    clientAcmeId,
    mspClientId,
    existingLocationId,
    existingContactId,
    rmmAssetId,
    existingLicenseId,
    existingStockLocationId,
    serviceTypeId,
  };
}

/** A recorded Snipe-IT instance: reference data, hardware, licenses, accessories, consumables, components. */
function recordedSnipeItInstance(): SnipeItFeedDataset {
  const acme = { id: 10, name: 'Acme Corp' };
  const beta = { id: 11, name: 'Beta Corp' };
  return {
    companies: [
      { id: 10, name: 'Acme Corp', phone: '+1-555-0100' },
      { id: 11, name: 'Beta Corp' },
    ],
    locations: [
      { id: 20, name: 'Acme HQ', address: '100 Main St', city: 'Austin', state: 'TX', zip: '78701', country: 'United States', company: acme },
      { id: 21, name: 'Beta Lab', address: '9 Lab Rd', city: 'Denver', state: 'CO', zip: '80202', country: 'United States', company: beta },
    ],
    users: [
      { id: 30, first_name: 'Jane', last_name: 'Doe', name: 'Jane Doe', username: 'jdoe', email: 'jane.doe@acme.example', company: acme, location: { id: 20, name: 'Acme HQ' }, permissions: { superuser: '0' } },
      { id: 31, first_name: 'Alex', last_name: 'Admin', name: 'Alex Admin', username: 'aadmin', email: 'alex@msp.example', permissions: { superuser: '1' } },
      { id: 32, first_name: 'Bob', last_name: 'Beta', name: 'Bob Beta', username: 'bbeta', email: 'bob@beta.example', company: beta, permissions: { superuser: '0' } },
    ],
    categories: [
      { id: 40, name: 'Laptop', category_type: 'asset' },
      { id: 41, name: 'Server', category_type: 'asset' },
    ],
    manufacturers: [{ id: 50, name: 'Dell' }],
    models: [
      { id: 60, name: 'Latitude 7440', category: { id: 40, name: 'Laptop' }, manufacturer: { id: 50, name: 'Dell' } },
      { id: 61, name: 'PowerEdge T40', category: { id: 41, name: 'Server' }, manufacturer: { id: 50, name: 'Dell' } },
    ],
    statuslabels: [
      { id: 70, name: 'Ready to Deploy', type: 'deployable' },
      { id: 71, name: 'Bench Repair', type: 'pending' },
    ],
    suppliers: [{ id: 80, name: 'CDW Corporation' }],
    hardware: [
      {
        id: 100,
        name: 'Snipe-IT Laptop',
        asset_tag: 'SNIPE-T036-100',
        serial: 'SN-LAP-100',
        model: { id: 60, name: 'Latitude 7440' },
        category: { id: 40, name: 'Laptop' },
        manufacturer: { id: 50, name: 'Dell' },
        status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployed' },
        company: acme,
        location: { id: 20, name: 'Acme HQ' },
        purchase_date: { date: '2025-03-15' },
        purchase_cost: '1,499.00',
        assigned_to: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane.doe@acme.example' },
        last_checkout: { datetime: '2025-04-01 10:30:00' },
        expected_checkin: { date: '2027-04-01' },
      },
      {
        id: 102,
        name: 'Beta Lab Server',
        asset_tag: 'SNIPE-T036-102',
        serial: 'SN-SRV-102',
        model: { id: 61, name: 'PowerEdge T40' },
        category: { id: 41, name: 'Server' },
        manufacturer: { id: 50, name: 'Dell' },
        status_label: { id: 71, name: 'Bench Repair', status_meta: 'pending' },
        company: beta,
        location: { id: 21, name: 'Beta Lab' },
      },
    ],
    activity: [
      { id: 900, action_type: 'checkout', action_date: { datetime: '2025-04-01 10:30:00' }, note: 'Q2 rollout', item: { id: 100, name: 'Snipe-IT Laptop', type: 'asset' }, target: { id: 30, name: 'Jane Doe', type: 'user' } },
    ],
    licenses: [
      {
        id: 300,
        name: 'Office Suite',
        product_key: PRODUCT_KEY_SECRET,
        company: acme,
        manufacturer: { id: 1, name: 'Microsoft' },
        supplier: { id: 80, name: 'CDW Corporation' },
        seats: 4,
        purchase_date: { date: '2025-01-15' },
        purchase_cost: '300.00',
        order_number: 'PO-LIC-300',
        expiration_date: { date: '2026-01-14' },
        reassignable: true,
        notes: 'Annual renewal',
      },
      { id: 301, name: 'Adobe Acrobat', company: acme, manufacturer: { id: 2, name: 'Adobe' }, seats: 2, expiration_date: { date: '2026-06-30' } },
      { id: 302, name: 'Beta CAD', company: beta, seats: 1, purchase_date: { date: '2025-02-20' } },
    ],
    license_seats: [
      { id: 3001, license_id: 300, assigned_user: { id: 30, name: 'Jane Doe', email: 'jane.doe@acme.example' }, last_checkout: { datetime: '2025-02-01 08:00:00' } },
      { id: 3002, license_id: 300, assigned_asset: { id: 100, name: 'Snipe-IT Laptop', type: 'asset' }, last_checkout: { datetime: '2025-02-02 08:00:00' } },
      { id: 3003, license_id: 300, assigned_user: { id: 31, name: 'Alex Admin', email: 'alex@msp.example', username: 'aadmin' }, last_checkout: { datetime: '2025-02-03 08:00:00' } },
      { id: 3004, license_id: 300 },
      { id: 3010, license_id: 301 },
      { id: 3011, license_id: 301 },
      { id: 3020, license_id: 302, assigned_user: { id: 32, name: 'Bob Beta', email: 'bob@beta.example' }, last_checkout: { datetime: '2025-03-03 12:00:00' } },
    ],
    accessories: [
      { id: 400, name: 'USB-C Charger', company: acme, category: { id: 49, name: 'Power' }, location: { id: 20, name: 'Acme HQ' }, model_number: 'CHG-90', qty: 10, remaining_qty: 8, purchase_cost: '45.00' },
    ],
    accessory_checkouts: [
      { id: 4001, accessory_id: 400, assigned_to: { id: 30, name: 'Jane Doe', type: 'user' }, last_checkout: { datetime: '2025-03-05 10:00:00' }, note: 'Spare charger' },
      { id: 4002, accessory_id: 400, assigned_to: { id: 20, name: 'Acme HQ', type: 'location' }, created_at: { datetime: '2025-03-06 10:00:00' } },
    ],
    consumables: [
      // Location 77 is not in the locations feed and has no company: it becomes an MSP-owned stock location.
      { id: 500, name: 'Toner Black', location: { id: 77, name: 'Supply Cage' }, item_no: 'TN-BLK', qty: 20, remaining: 17, purchase_cost: '60.00' },
    ],
    consumable_checkouts: [
      { id: 5001, consumable_id: 500, assigned_to: { id: 31, name: 'Alex Admin', type: 'user', username: 'aadmin', email: 'alex@msp.example' }, created_at: { datetime: '2025-04-01 09:00:00' } },
      { id: 5002, consumable_id: 500, username: 'aadmin', name: 'Alex Admin', qty: 2, created_at: { datetime: '2025-04-02 09:00:00' } },
    ],
    components: [
      { id: 600, name: '16GB SODIMM', company: beta, location: { id: 21, name: 'Beta Lab' }, qty: 5, remaining: 4, purchase_cost: '30.00' },
    ],
    component_assets: [
      { id: 6001, component_id: 600, asset: { id: 102, name: 'Beta Lab Server' }, qty: 1, created_at: { datetime: '2025-05-01 09:00:00' }, note: 'Memory upgrade' },
    ],
  };
}

/** A Snipe-IT API stand-in: top-level lists and parent-scoped child lists, as recorded. */
function createRecordedSnipeItFetch(dataset: SnipeItFeedDataset): typeof fetch {
  const topLevel: Record<string, unknown[]> = {
    companies: dataset.companies,
    locations: dataset.locations,
    users: dataset.users,
    categories: dataset.categories,
    manufacturers: dataset.manufacturers,
    models: dataset.models,
    statuslabels: dataset.statuslabels,
    suppliers: dataset.suppliers,
    hardware: dataset.hardware,
    'reports/activity': dataset.activity,
    licenses: dataset.licenses ?? [],
    accessories: dataset.accessories ?? [],
    consumables: dataset.consumables ?? [],
    components: dataset.components ?? [],
  };
  const children: Record<string, { rows: Array<Record<string, unknown>>; key: string }> = {
    'licenses/seats': { rows: (dataset.license_seats ?? []) as never, key: 'license_id' },
    'accessories/checkedout': { rows: (dataset.accessory_checkouts ?? []) as never, key: 'accessory_id' },
    'consumables/users': { rows: (dataset.consumable_checkouts ?? []) as never, key: 'consumable_id' },
    'components/assets': { rows: (dataset.component_assets ?? []) as never, key: 'component_id' },
  };

  return (async (input: string | URL | Request) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const relative = url.pathname.replace(/^.*\/api\/v1\//, '');
    let rows: unknown[] = topLevel[relative] ?? [];
    const child = /^(licenses|accessories|consumables|components)\/([^/]+)\/(seats|checkedout|users|assets)$/.exec(relative);
    if (child) {
      const spec = children[`${child[1]}/${child[3]}`];
      // A real API does not echo the parent id on child rows; the puller stamps it.
      rows = spec.rows
        .filter((row) => String(row[spec.key]) === child[2])
        .map((row) => {
          const { [spec.key]: _parent, ...rest } = row;
          return rest;
        });
    }
    const limit = Number(url.searchParams.get('limit') ?? '500');
    const offset = Number(url.searchParams.get('offset') ?? '0');
    return new Response(JSON.stringify({ total: rows.length, rows: rows.slice(offset, offset + limit) }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

async function pullStageAndPrepareJobFor(
  fixture: Fixture,
  dataset: SnipeItFeedDataset,
  label: string,
  configuration?: MigrationJobConfiguration,
) {
  const packagePath = path.join(workDir, `snipeit-${label}-${uuidv4().slice(0, 8)}.amp`);
  await pullAndProduceSnipeItAmp(
    {
      baseUrl: 'https://snipeit.t036.test',
      apiToken: 'test-token-t036',
      fetchImpl: createRecordedSnipeItFetch(dataset),
    },
    { outputPath: packagePath, namespace: NAMESPACE, defaultCurrency: 'EUR' },
  );

  const migrationJobId = uuidv4();
  await tenantTable(fixture.tenantId, 'migration_jobs').insert({
    tenant: fixture.tenantId,
    migration_job_id: migrationJobId,
    owner_user_id: fixture.ownerUserId,
    source_file_name: 'Snipe-IT',
    source_type: 'snipeit',
    package_sha256: `sha-${label}`,
    state: 'inspecting',
  });
  const staging = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, packagePath);
  expect(staging.rejected).toBe(false);
  if (configuration) {
    await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .update({ configuration: JSON.stringify(configuration) });
  }
  return { migrationJobId, staging, packagePath };
}

describe('T036 — Snipe-IT licenses, accessories, consumables and components import', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snipeit-t036-'));
    tenantColumns = await schemaTable('tenants').columnInfo();
    userColumns = await schemaTable('users').columnInfo();
    clientColumns = await schemaTable('clients').columnInfo();
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    for (const tenantId of tenantsToCleanup) {
      await cleanupTenant(tenantId);
      tenantsToCleanup.delete(tenantId);
    }
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
    await db?.destroy().catch(() => undefined);
  });

  it('previews and applies hardware, users, locations, statuses, licenses, stock and open checkouts with dates preserved, matches existing rows, protects product keys, and is idempotent on re-run', async () => {
    const fixture = await createFixture();
    const dataset = recordedSnipeItInstance();

    const pullStageAndPrepareJob = (label: string, configuration?: MigrationJobConfiguration) =>
      pullStageAndPrepareJobFor(fixture, dataset, label, configuration);

    // ==================== RUN 1: preview ====================
    const configuration: MigrationJobConfiguration = {
      assets: {
        assetTypeMapping: { Laptop: 'workstation', Server: 'server' },
        statusMapping: { 'Ready to Deploy': 'active', 'Bench Repair': 'maintenance' },
      },
      products: { serviceTypeId: fixture.serviceTypeId },
    };
    const { migrationJobId: job1, staging, packagePath } = await pullStageAndPrepareJob('run1', configuration);
    expect(staging.stagedCounts).toMatchObject({
      organizations: 2,
      locations: 2,
      contacts: 2,
      assets: 2,
      licenses: 3,
      stock_locations: 3,
      products: 3,
      product_stock: 3,
    });
    // 1 open laptop checkout + 4 license seats held (Jane, laptop, Alex, Bob) + 2 accessory + 2 consumable + 1 component.
    expect(staging.stagedCounts.checkouts).toBe(1 + 4 + 2 + 2 + 1);

    // The product key never reaches the package or the staged payloads.
    expect(fs.readFileSync(packagePath).toString('latin1')).not.toContain(PRODUCT_KEY_SECRET);
    const stagedPayloads = await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({ migration_job_id: job1 })
      .select('payload');
    expect(JSON.stringify(stagedPayloads)).not.toContain(PRODUCT_KEY_SECRET);

    // Licenses and stock apply before the checkouts that depend on them.
    const phase = (entity: (typeof MIGRATION_PHASE_ORDER)[number]) => MIGRATION_PHASE_ORDER.indexOf(entity);
    for (const dependency of ['assets', 'licenses', 'products', 'stock_locations', 'product_stock'] as const) {
      expect(phase('checkouts')).toBeGreaterThan(phase(dependency));
    }

    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(job1);
    expect(preflight.state).toBe('ready');
    expect(preflight.issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);

    const plan = (entityType: string) => preflight.plan.find((entry) => entry.entityType === entityType);
    expect(plan('licenses')).toMatchObject({ stagedCount: 3, toCreate: 2, matched: 1, conflicts: 0 });
    expect(plan('stock_locations')).toMatchObject({ stagedCount: 3, toCreate: 2, matched: 1, conflicts: 0 });
    expect(plan('product_stock')).toMatchObject({ stagedCount: 3, toCreate: 3, matched: 0 });
    expect(plan('assets')).toMatchObject({ stagedCount: 2, toCreate: 1, matched: 1 });

    // The preview names the existing license and stock location instead of a raw id.
    const licensePreview = await loadMigrationPreflightRecords(db, fixture.tenantId, job1, {
      entityType: 'licenses',
      limit: 20,
    });
    const adobePreview = licensePreview.records.find((record) => record.sourceRecordId === '301');
    expect(adobePreview).toMatchObject({
      plannedOutcome: 'matched',
      plannedMatchKey: 'name',
      plannedTargetEntityId: fixture.existingLicenseId,
      targetDisplayName: 'Adobe Acrobat',
    });
    const stockLocationPreview = await loadMigrationPreflightRecords(db, fixture.tenantId, job1, {
      entityType: 'stock_locations',
      limit: 20,
    });
    expect(stockLocationPreview.records.find((record) => record.sourceRecordId === 'location:20')).toMatchObject({
      plannedOutcome: 'matched',
      plannedTargetEntityId: fixture.existingStockLocationId,
      targetDisplayName: 'Acme HQ',
    });

    // ==================== RUN 1: apply ====================
    const apply1 = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(job1, fixture.ownerUserId);
    expect(apply1.failed).toBe(0);
    expect(apply1.cancelled).toBe(false);

    const clientBeta = await tenantTable(fixture.tenantId, 'clients').where({ client_name: 'Beta Corp' }).first();
    const contactBob = await tenantTable(fixture.tenantId, 'contacts').where({ email: 'bob@beta.example' }).first();
    expect(clientBeta).toBeDefined();
    expect(contactBob).toBeDefined();
    const betaServer = await tenantTable(fixture.tenantId, 'assets').where({ asset_tag: 'SNIPE-T036-102' }).first();
    expect(betaServer.client_id).toBe(clientBeta.client_id);

    // ---- Licenses ----
    const licenses = await tenantTable(fixture.tenantId, 'software_licenses').select('*');
    expect(licenses).toHaveLength(3); // existing Adobe matched, not duplicated
    const office = licenses.find((row: any) => row.name === 'Office Suite');
    expect(office).toMatchObject({
      client_id: fixture.clientAcmeId,
      manufacturer: 'Microsoft',
      seats: 4,
      order_number: 'PO-LIC-300',
      notes: 'Annual renewal',
      reassignable: true,
      purchase_cost_currency: 'EUR',
    });
    expect(Number(office.purchase_cost)).toBe(30000);
    expect(new Date(office.purchase_date).toISOString().slice(0, 10)).toBe('2025-01-15');
    expect(new Date(office.expiration_date).toISOString().slice(0, 10)).toBe('2026-01-14');
    const cdw = await tenantTable(fixture.tenantId, 'vendors').where({ vendor_id: office.vendor_id }).first();
    expect(cdw?.vendor_name).toBe('CDW Corporation');

    const adobe = licenses.find((row: any) => row.license_id === fixture.existingLicenseId);
    expect(adobe).toMatchObject({ name: 'Adobe Acrobat', manufacturer: 'Adobe', seats: 2 });
    expect(new Date(adobe.expiration_date).toISOString().slice(0, 10)).toBe('2026-06-30');
    const betaCad = licenses.find((row: any) => row.name === 'Beta CAD');
    expect(betaCad.client_id).toBe(clientBeta.client_id);

    // Product keys were never written anywhere in the tenant's rows.
    expect(JSON.stringify(licenses)).not.toContain(PRODUCT_KEY_SECRET);

    // ---- Seat holders (through the checkout engine, resolved via the identity mappings) ----
    const seatCheckouts = await tenantTable(fixture.tenantId, 'checkouts').where({ item_kind: 'license' }).select('*');
    expect(seatCheckouts).toHaveLength(4);
    for (const seat of seatCheckouts) {
      expect(seat).toMatchObject({ state: 'open', source: 'import', checked_in_at: null });
    }
    const officeSeats = seatCheckouts.filter((row: any) => row.item_id === office.license_id);
    expect(officeSeats.map((row: any) => `${row.holder_kind}:${row.holder_id}`).sort()).toEqual(
      [
        `contact:${fixture.existingContactId}`,
        `asset:${fixture.rmmAssetId}`,
        `user:${fixture.mspStaffUserId}`,
      ].sort(),
    );
    const janeSeat = officeSeats.find((row: any) => row.holder_kind === 'contact');
    expect(new Date(janeSeat.checked_out_at).toISOString()).toBe('2025-02-01T08:00:00.000Z');
    expect(seatCheckouts.find((row: any) => row.item_id === betaCad.license_id)).toMatchObject({
      holder_kind: 'contact',
      holder_id: contactBob.contact_name_id,
    });
    expect(new Date(seatCheckouts.find((row: any) => row.item_id === betaCad.license_id).checked_out_at).toISOString())
      .toBe('2025-03-03T12:00:00.000Z');

    // ---- Stock locations: one per Snipe-IT location ----
    const stockLocations = await tenantTable(fixture.tenantId, 'stock_locations').select('*');
    expect(stockLocations).toHaveLength(3);
    const acmeStock = stockLocations.find((row: any) => row.location_id === fixture.existingStockLocationId);
    expect(acmeStock).toMatchObject({ name: 'Acme HQ', client_id: fixture.clientAcmeId, location_type: 'client_site' });
    const betaStock = stockLocations.find((row: any) => row.name === 'Beta Lab');
    expect(betaStock).toMatchObject({ client_id: clientBeta.client_id, location_type: 'client_site' });
    const cage = stockLocations.find((row: any) => row.name === 'Supply Cage');
    expect(cage).toMatchObject({ client_id: null, location_type: 'warehouse' });

    // ---- Products, roles and stock levels (never negative) ----
    const products = await tenantTable(fixture.tenantId, 'service_catalog').where({ item_kind: 'product' }).select('*');
    expect(products.map((row: any) => row.service_name).sort()).toEqual(['16GB SODIMM', 'Toner Black', 'USB-C Charger']);
    const charger = products.find((row: any) => row.service_name === 'USB-C Charger');
    const toner = products.find((row: any) => row.service_name === 'Toner Black');
    const ram = products.find((row: any) => row.service_name === '16GB SODIMM');
    expect(charger.sku).toBe('CHG-90');

    const settings = await tenantTable(fixture.tenantId, 'product_inventory_settings').select('*');
    const roleOf = (product: any) => settings.find((row: any) => row.service_id === product.service_id);
    expect(roleOf(charger)).toMatchObject({ asset_role: 'accessory', track_stock: true, is_serialized: false });
    expect(roleOf(toner)).toMatchObject({ asset_role: 'consumable', track_stock: true });
    expect(roleOf(ram)).toMatchObject({ asset_role: 'component', track_stock: true });

    const levels = await tenantTable(fixture.tenantId, 'stock_levels').select('*');
    const onHand = (product: any, location: any) =>
      Number(levels.find((row: any) => row.service_id === product.service_id && row.location_id === location.location_id)?.quantity_on_hand);
    expect(onHand(charger, acmeStock)).toBe(8); // 10 opening - 2 checked out = Snipe-IT remaining
    expect(onHand(toner, cage)).toBe(17); // 20 opening - 3 issued
    expect(onHand(ram, betaStock)).toBe(4); // 5 opening - 1 installed
    for (const level of levels) expect(Number(level.quantity_on_hand)).toBeGreaterThanOrEqual(0);

    // ---- Accessory checkouts, consumable issues, component installs ----
    const productCheckouts = await tenantTable(fixture.tenantId, 'checkouts').where({ item_kind: 'product' }).select('*');
    expect(productCheckouts).toHaveLength(5);
    const accessoryRows = productCheckouts.filter((row: any) => row.item_id === charger.service_id);
    expect(accessoryRows).toHaveLength(2);
    const janeCharger = accessoryRows.find((row: any) => row.holder_kind === 'contact');
    expect(janeCharger).toMatchObject({
      holder_id: fixture.existingContactId,
      state: 'open',
      source: 'import',
      quantity: 1,
      origin_stock_location_id: fixture.existingStockLocationId,
      checkout_note: 'Spare charger',
    });
    expect(new Date(janeCharger.checked_out_at).toISOString()).toBe('2025-03-05T10:00:00.000Z');
    const hqCharger = accessoryRows.find((row: any) => row.holder_kind === 'location');
    expect(hqCharger).toMatchObject({ holder_id: fixture.existingLocationId, state: 'open' });
    expect(new Date(hqCharger.checked_out_at).toISOString()).toBe('2025-03-06T10:00:00.000Z');

    const issues = productCheckouts.filter((row: any) => row.item_id === toner.service_id);
    expect(issues).toHaveLength(2);
    for (const issue of issues) {
      expect(issue).toMatchObject({ holder_kind: 'user', holder_id: fixture.mspStaffUserId, state: 'closed', source: 'import' });
      expect(new Date(issue.checked_in_at).toISOString()).toBe(new Date(issue.checked_out_at).toISOString());
    }
    expect(issues.map((row: any) => Number(row.quantity)).sort()).toEqual([1, 2]);
    expect(issues.map((row: any) => new Date(row.checked_out_at).toISOString()).sort()).toEqual([
      '2025-04-01T09:00:00.000Z',
      '2025-04-02T09:00:00.000Z',
    ]);

    const installs = productCheckouts.filter((row: any) => row.item_id === ram.service_id);
    expect(installs).toHaveLength(1);
    expect(installs[0]).toMatchObject({
      holder_kind: 'asset',
      holder_id: betaServer.asset_id,
      state: 'open',
      origin_stock_location_id: betaStock.location_id,
      checkout_note: 'Memory upgrade',
    });
    expect(new Date(installs[0].checked_out_at).toISOString()).toBe('2025-05-01T09:00:00.000Z');

    const issueMovements = await tenantTable(fixture.tenantId, 'stock_movements').where({ movement_type: 'issue_out' });
    expect(issueMovements).toHaveLength(5);

    // ---- Hardware, users, statuses and the open asset checkout still land with dates preserved ----
    const laptop = await tenantTable(fixture.tenantId, 'assets').where({ asset_id: fixture.rmmAssetId }).first();
    expect(laptop.asset_tag).toBe('SNIPE-T036-100');
    expect(new Date(laptop.purchase_date).toISOString().slice(0, 10)).toBe('2025-03-15');
    expect(betaServer.status).toBe('maintenance');
    const laptopCheckout = await tenantTable(fixture.tenantId, 'checkouts')
      .where({ item_kind: 'asset', item_id: fixture.rmmAssetId, state: 'open' })
      .first();
    expect(laptopCheckout).toMatchObject({ holder_kind: 'contact', holder_id: fixture.existingContactId });
    expect(new Date(laptopCheckout.checked_out_at).toISOString()).toBe('2025-04-01T10:30:00.000Z');
    expect(new Date(laptopCheckout.expected_checkin_at).toISOString()).toBe('2027-04-01T00:00:00.000Z');

    // ---- External identifiers recorded for every new entity type ----
    const mappings = await tenantTable(fixture.tenantId, 'migration_identity_mappings').select('*');
    const mappingCount = (entityType: string) => mappings.filter((row: any) => row.entity_type === entityType).length;
    expect(mappingCount('licenses')).toBe(3);
    expect(mappingCount('stock_locations')).toBe(3);
    expect(mappingCount('products')).toBe(3);
    expect(mappingCount('product_stock')).toBe(3);
    expect(mappings.find((row: any) => row.entity_type === 'licenses' && row.source_record_id === '301')).toMatchObject({
      namespace: `snipeit:${NAMESPACE}`,
      target_entity_type: 'license',
      target_entity_id: fixture.existingLicenseId,
    });
    expect(mappings.find((row: any) => row.entity_type === 'stock_locations' && row.source_record_id === 'location:20')).toMatchObject({
      target_entity_type: 'stock_location',
      target_entity_id: fixture.existingStockLocationId,
    });

    const countsAfterRun1 = await snapshotRowCounts(fixture.tenantId);

    // ==================== RUN 2: nothing new ====================
    const { migrationJobId: job2 } = await pullStageAndPrepareJob('run2');
    const preflight2 = await new MigrationPlanner(db, fixture.tenantId).preflight(job2);
    expect(preflight2.state).toBe('ready');
    expect(preflight2.issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);
    for (const entityPlan of preflight2.plan) {
      expect(entityPlan.toCreate, `${entityPlan.entityType}.toCreate`).toBe(0);
      expect(entityPlan.conflicts, `${entityPlan.entityType}.conflicts`).toBe(0);
      expect(entityPlan.toSkipIdentityMapped, `${entityPlan.entityType}.toSkipIdentityMapped`).toBe(entityPlan.stagedCount);
    }

    const apply2 = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(job2, fixture.ownerUserId);
    expect(apply2.created).toBe(0);
    expect(apply2.failed).toBe(0);
    expect(await snapshotRowCounts(fixture.tenantId)).toEqual(countsAfterRun1);
    const levelsAfterRun2 = await tenantTable(fixture.tenantId, 'stock_levels').select('service_id', 'location_id', 'quantity_on_hand');
    expect(levelsAfterRun2.map((row: any) => Number(row.quantity_on_hand)).sort()).toEqual(
      levels.map((row: any) => Number(row.quantity_on_hand)).sort(),
    );
  }, HOOK_TIMEOUT);

  it('sets existing stock to Snipe-IT\'s quantity, reports the inventory-settings change, and writes nothing on re-run', async () => {
    const fixture = await createFixture();
    const dataset = recordedSnipeItInstance();
    const configuration: MigrationJobConfiguration = {
      assets: {
        assetTypeMapping: { Laptop: 'workstation', Server: 'server' },
        statusMapping: { 'Ready to Deploy': 'active', 'Bench Repair': 'maintenance' },
      },
      products: { serviceTypeId: fixture.serviceTypeId },
    };

    // An existing catalog product the Snipe-IT charger matches by SKU: no inventory role, one with
    // role "none", and 5 on hand at the stock location the import matches (Acme HQ).
    const existing = await db.transaction((trx) =>
      createProductCore(trx, fixture.tenantId, {
        service_name: 'Existing Charger',
        custom_service_type_id: fixture.serviceTypeId,
        sku: 'CHG-90',
        cost_currency: 'EUR',
        default_rate: 0,
      }),
    );
    await tenantTable(fixture.tenantId, 'product_inventory_settings').insert({
      tenant: fixture.tenantId,
      service_id: existing.serviceId,
      track_stock: false,
      is_serialized: false,
      asset_role: 'none',
      cost_currency: 'EUR',
    });
    await tenantTable(fixture.tenantId, 'stock_levels').insert({
      tenant: fixture.tenantId,
      service_id: existing.serviceId,
      location_id: fixture.existingStockLocationId,
      quantity_on_hand: 5,
      reserved_quantity: 0,
      held_quantity: 0,
    });

    const { migrationJobId: job1 } = await pullStageAndPrepareJobFor(fixture, dataset, 'existing-stock', configuration);
    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(job1);
    expect(preflight.state).toBe('ready');
    expect(preflight.issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);
    // The preview names the product whose inventory settings will change.
    expect(preflight.issues.find((issue) => issue.code === 'PRODUCT_INVENTORY_SETTINGS_CHANGE')).toMatchObject({
      severity: 'warning',
      entityType: 'product_stock',
      recordCount: 1,
    });

    const apply1 = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(job1, fixture.ownerUserId);
    expect(apply1.failed).toBe(0);

    // The product matched (not duplicated); its settings now carry the Snipe-IT role.
    const chargers = await tenantTable(fixture.tenantId, 'service_catalog').where({ sku: 'CHG-90' }).select('service_id');
    expect(chargers).toEqual([{ service_id: existing.serviceId }]);
    expect(
      await tenantTable(fixture.tenantId, 'product_inventory_settings').where({ service_id: existing.serviceId }).first(),
    ).toMatchObject({ asset_role: 'accessory', track_stock: true });

    // 5 existing + 10 opening would be wrong: the level is set to 10, then the two checkouts draw it to 8.
    const level = await tenantTable(fixture.tenantId, 'stock_levels')
      .where({ service_id: existing.serviceId, location_id: fixture.existingStockLocationId })
      .first();
    expect(Number(level.quantity_on_hand)).toBe(8);

    // The result reports both the settings change and the level reset.
    const outcomes = await tenantTable(fixture.tenantId, 'migration_record_outcomes')
      .where({ migration_job_id: job1, target_entity_type: 'product_stock' })
      .select('warnings');
    const warningText = JSON.stringify(outcomes.map((row: any) => row.warnings));
    expect(warningText).toContain('inventory settings changed');
    expect(warningText).toContain('Existing stock of 5');

    const countsAfterRun1 = await snapshotRowCounts(fixture.tenantId);
    const { migrationJobId: job2 } = await pullStageAndPrepareJobFor(fixture, dataset, 'existing-stock-rerun');
    const preflight2 = await new MigrationPlanner(db, fixture.tenantId).preflight(job2);
    for (const entityPlan of preflight2.plan) expect(entityPlan.toCreate, entityPlan.entityType).toBe(0);
    const apply2 = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(job2, fixture.ownerUserId);
    expect(apply2.created).toBe(0);
    expect(apply2.failed).toBe(0);
    expect(await snapshotRowCounts(fixture.tenantId)).toEqual(countsAfterRun1);
    const levelAfterRerun = await tenantTable(fixture.tenantId, 'stock_levels')
      .where({ service_id: existing.serviceId, location_id: fixture.existingStockLocationId })
      .first();
    expect(Number(levelAfterRerun.quantity_on_hand)).toBe(8);
  }, HOOK_TIMEOUT);

  it('lands a location with no company in an MSP warehouse (client_id NULL) even when Snipe-IT has a single company', async () => {
    const fixture = await createFixture();
    const dataset = recordedSnipeItInstance();
    // One company only; the consumable's location (77) has no company and no inferred company.
    const acme = { id: 10, name: 'Acme Corp' };
    dataset.companies = [{ id: 10, name: 'Acme Corp', phone: '+1-555-0100' }];
    dataset.locations = [dataset.locations[0]];
    dataset.users = dataset.users.filter((user) => user.id !== 32);
    dataset.hardware = dataset.hardware.filter((row) => row.id === 100);
    dataset.licenses = (dataset.licenses ?? []).filter((row) => row.id !== 302);
    dataset.license_seats = (dataset.license_seats ?? []).filter((row) => row.license_id !== 302);
    dataset.components = [];
    dataset.component_assets = [];
    expect(acme.id).toBe(10);

    const { migrationJobId } = await pullStageAndPrepareJobFor(fixture, dataset, 'single-company', {
      assets: {
        assetTypeMapping: { Laptop: 'workstation', Server: 'server' },
        statusMapping: { 'Ready to Deploy': 'active', 'Bench Repair': 'maintenance' },
      },
      products: { serviceTypeId: fixture.serviceTypeId },
    });
    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(preflight.issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);
    const apply = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(migrationJobId, fixture.ownerUserId);
    expect(apply.failed).toBe(0);

    const cage = await tenantTable(fixture.tenantId, 'stock_locations').where({ name: 'Supply Cage' }).first();
    expect(cage).toBeDefined();
    expect(cage.client_id).toBeNull();
    expect(cage.location_type).toBe('warehouse');
    const toner = await tenantTable(fixture.tenantId, 'service_catalog').where({ service_name: 'Toner Black' }).first();
    const level = await tenantTable(fixture.tenantId, 'stock_levels')
      .where({ service_id: toner.service_id, location_id: cage.location_id })
      .first();
    expect(Number(level.quantity_on_hand)).toBe(17);
  }, HOOK_TIMEOUT);
});
