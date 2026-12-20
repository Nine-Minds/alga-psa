import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { tenantDb } from '@alga-psa/db';
import { checkOut } from '@alga-psa/shared/models/assetCheckoutModel';
import {
  pullAndProduceSnipeItAmp,
  type SnipeItFeedDataset,
} from '@alga-psa/migration-connectors';
import { buildSamplePackage } from '@alga-psa/migration-sdk';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { DB_SETUP_HOOK_TIMEOUT_MS } from '../../../test-utils/dbSetupHookTimeout';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { MigrationStager } from '../../lib/migrations/MigrationStager';
import { MigrationPlanner } from '../../lib/migrations/MigrationPlanner';
import { MigrationDomainApplier } from '../../lib/migrations/appliers/MigrationDomainApplier';
import { loadMigrationConfigurationOptions } from '../../lib/migrations/migrationActions';
import type { MigrationJobConfiguration } from '../../lib/migrations/types';

const HOOK_TIMEOUT = DB_SETUP_HOOK_TIMEOUT_MS;

type ColumnInfoMap = Record<string, unknown>;

interface Fixture {
  tenantId: string;
  ownerUserId: string;
  mspStaffUserId: string;
  clientAcmeId: string;
  existingLocationId: string;
  existingContactId: string;
  rmmSerialAssetId: string;
  rmmMacAssetId: string;
}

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

async function cleanupTenant(tenantId: string): Promise<void> {
  await tenantTable(tenantId, 'migration_identity_mappings').del();
  await tenantTable(tenantId, 'migration_jobs').del();
  await tenantTable(tenantId, 'checkouts').del();
  await tenantTable(tenantId, 'asset_assignments').del();
  await tenantTable(tenantId, 'asset_history').del();
  await tenantTable(tenantId, 'asset_facts').del();
  await tenantTable(tenantId, 'server_assets').del();
  await tenantTable(tenantId, 'workstation_assets').del();
  await tenantTable(tenantId, 'assets').del();
  await tenantTable(tenantId, 'asset_number_reservations').del();
  await tenantTable(tenantId, 'asset_tag_claims').del();
  await tenantTable(tenantId, 'asset_type_registry').del();
  await tenantTable(tenantId, 'asset_statuses').del();
  await tenantTable(tenantId, 'document_associations').del();
  await tenantTable(tenantId, 'document_block_content').del();
  await tenantTable(tenantId, 'documents').del();
  await tenantTable(tenantId, 'vendors').del();
  await tenantTable(tenantId, 'default_billing_settings').del();
  await tenantTable(tenantId, 'contact_phone_numbers').del();
  await tenantTable(tenantId, 'contact_locations').del();
  await tenantTable(tenantId, 'contact_additional_email_addresses').del();
  await tenantTable(tenantId, 'contacts').del();
  await tenantTable(tenantId, 'client_locations').del();
  await tenantTable(tenantId, 'clients').del();
  await tenantTable(tenantId, 'next_number').del();
  await tenantTable(tenantId, 'user_roles').del();
  await tenantTable(tenantId, 'role_permissions').del();
  await tenantTable(tenantId, 'permissions').del();
  await tenantTable(tenantId, 'roles').del();
  await tenantTable(tenantId, 'users').del();
  await tenantRows().where({ tenant: tenantId }).del();
}

async function createFixture(): Promise<Fixture> {
  const tenantId = uuidv4();
  const ownerUserId = uuidv4();
  const mspStaffUserId = uuidv4();
  const clientAcmeId = uuidv4();
  const existingLocationId = uuidv4();
  const existingContactId = uuidv4();
  const rmmSerialAssetId = uuidv4();
  const rmmMacAssetId = uuidv4();

  tenantsToCleanup.add(tenantId);

  await tenantRows().insert({
    tenant: tenantId,
    ...(hasColumn(tenantColumns, 'company_name')
      ? { company_name: `SnipeIT T050 ${tenantId.slice(0, 8)}` }
      : { client_name: `SnipeIT T050 ${tenantId.slice(0, 8)}` }),
    email: `snipeit-t050-${tenantId.slice(0, 8)}@example.com`,
    ...(hasColumn(tenantColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(tenantColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await tenantTable(tenantId, 'users').insert([
    {
      tenant: tenantId,
      user_id: ownerUserId,
      username: `owner-${tenantId.slice(0, 8)}`,
      hashed_password: 'not-used',
      first_name: 'Import',
      last_name: 'Owner',
      user_type: 'internal',
      is_inactive: false,
      ...(hasColumn(userColumns, 'role') ? { role: 'admin' } : {}),
      ...(hasColumn(userColumns, 'email') ? { email: `owner-${tenantId.slice(0, 8)}@msp.example` } : {}),
      ...(hasColumn(userColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn(userColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
    },
    {
      tenant: tenantId,
      user_id: mspStaffUserId,
      username: 'aadmin',
      hashed_password: 'not-used',
      first_name: 'Alex',
      last_name: 'Admin',
      user_type: 'internal',
      is_inactive: false,
      ...(hasColumn(userColumns, 'role') ? { role: 'technician' } : {}),
      ...(hasColumn(userColumns, 'email') ? { email: 'alex@msp.example' } : {}),
      ...(hasColumn(userColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn(userColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
    },
  ]);

  await grantUserPermissions(db, tenantId, ownerUserId, [{ resource: 'contact', action: 'create' }]);

  // Configure EUR as tenant billing currency to prove no hardcoded USD.
  await tenantTable(tenantId, 'default_billing_settings').insert({
    tenant: tenantId,
    default_currency_code: 'EUR',
  });

  await tenantTable(tenantId, 'asset_statuses').insert([
    { tenant: tenantId, slug: 'active', label: 'Active', kind: 'deployable', display_order: 1, is_active: true, is_builtin: true },
    { tenant: tenantId, slug: 'maintenance', label: 'Maintenance', kind: 'pending', display_order: 2, is_active: true, is_builtin: true },
    { tenant: tenantId, slug: 'inactive', label: 'Inactive', kind: 'undeployable', display_order: 3, is_active: true, is_builtin: true },
    { tenant: tenantId, slug: 'retired', label: 'Retired', kind: 'archived', display_order: 4, is_active: true, is_builtin: true },
  ]);

  await tenantTable(tenantId, 'asset_type_registry').insert([
    {
      tenant: tenantId,
      slug: 'managed_laptop',
      name: 'Managed Laptop',
      is_builtin: false,
      fields_schema: JSON.stringify([
        { key: 'cost_center', label: 'Cost Center', kind: 'text', required: false },
        { key: 'insured', label: 'Insured', kind: 'boolean', required: false },
      ]),
    },
    {
      tenant: tenantId,
      slug: 'workstation',
      name: 'Workstation',
      is_builtin: true,
      fields_schema: JSON.stringify([]),
    },
  ]);

  await tenantTable(tenantId, 'clients').insert({
    tenant: tenantId,
    client_id: clientAcmeId,
    client_name: 'Acme Corp',
    properties: JSON.stringify({}),
    ...(hasColumn(clientColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(clientColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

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

  // Pre-seed RMM-synced asset #1 (matched by serial number)
  await tenantTable(tenantId, 'assets').insert({
    tenant: tenantId,
    asset_id: rmmSerialAssetId,
    client_id: clientAcmeId,
    asset_type: 'managed_laptop',
    asset_tag: 'AST-RMM-001',
    name: 'ACME-WIN11-RMM',
    serial_number: 'SN-RMM-100',
    manufacturer: 'Dell Inc.',
    model: 'Latitude 7440 RMM',
    status: 'active',
    rmm_provider: 'ninjaone',
    rmm_device_id: 'ninja-dev-100',
    attributes: JSON.stringify({ existing_note: 'keep-me' }),
  });

  // Pre-seed RMM-synced asset #2 (matched by MAC address stored in workstation_assets)
  await tenantTable(tenantId, 'assets').insert({
    tenant: tenantId,
    asset_id: rmmMacAssetId,
    client_id: clientAcmeId,
    asset_type: 'workstation',
    asset_tag: 'AST-RMM-002',
    name: 'ACME-MAC-RMM',
    serial_number: 'SN-OTHER-999',
    manufacturer: 'Lenovo',
    model: 'ThinkPad X1 RMM',
    status: 'active',
    rmm_provider: 'datto',
    rmm_device_id: 'datto-dev-200',
    attributes: JSON.stringify({}),
  });
  await tenantTable(tenantId, 'workstation_assets').insert({
    tenant: tenantId,
    asset_id: rmmMacAssetId,
    system_info: JSON.stringify({
      primary_mac: 'AA:BB:CC:44:55:66',
    }),
  });

  return {
    tenantId,
    ownerUserId,
    mspStaffUserId,
    clientAcmeId,
    existingLocationId,
    existingContactId,
    rmmSerialAssetId,
    rmmMacAssetId,
  };
}

function buildSnipeItFixture(): SnipeItFeedDataset {
  return {
    companies: [{ id: 10, name: 'Acme Corp', phone: '+1-555-0100' }],
    locations: [
      {
        id: 20,
        name: 'Acme HQ',
        address: '100 Main St',
        city: 'Austin',
        state: 'TX',
        zip: '78701',
        country: 'United States',
        company: { id: 10, name: 'Acme Corp' },
      },
    ],
    users: [
      {
        id: 30,
        first_name: 'Jane',
        last_name: 'Doe',
        name: 'Jane Doe',
        email: 'jane.doe@acme.example',
        jobtitle: 'IT Director',
        company: { id: 10, name: 'Acme Corp' },
        location: { id: 20, name: 'Acme HQ' },
        permissions: { superuser: '0' },
      },
      {
        id: 31,
        first_name: 'Alex',
        last_name: 'Admin',
        name: 'Alex Admin',
        username: 'aadmin',
        email: 'alex@msp.example',
        permissions: { superuser: '1' },
      },
    ],
    categories: [
      { id: 40, name: 'Laptop', category_type: 'asset' },
      { id: 41, name: 'Dock', category_type: 'asset' },
      { id: 42, name: 'Display', category_type: 'asset' },
    ],
    manufacturers: [
      { id: 50, name: 'Dell' },
      { id: 51, name: 'Lenovo' },
      { id: 52, name: 'LG' },
    ],
    models: [
      { id: 60, name: 'Latitude 7440', category: { id: 40, name: 'Laptop' }, manufacturer: { id: 50, name: 'Dell' } },
      { id: 61, name: 'WD22TB4 Dock', category: { id: 41, name: 'Dock' }, manufacturer: { id: 50, name: 'Dell' } },
      { id: 62, name: 'UltraFine 32', category: { id: 42, name: 'Display' }, manufacturer: { id: 52, name: 'LG' } },
      { id: 63, name: 'ThinkPad X1', category: { id: 40, name: 'Laptop' }, manufacturer: { id: 51, name: 'Lenovo' } },
    ],
    statuslabels: [
      { id: 70, name: 'Ready to Deploy', type: 'deployable' },
      { id: 71, name: 'Bench Repair', type: 'pending' },
    ],
    suppliers: [{ id: 80, name: 'CDW Corporation' }],
    hardware: [
      // 1. Matches RMM device #1 by serial number -> enriched, open checkout to contact Jane
      {
        id: 100,
        name: 'Snipe-IT Laptop Name',
        asset_tag: 'SNIPE-TAG-100',
        serial: 'SN-RMM-100',
        model: { id: 60, name: 'Latitude 7440' },
        category: { id: 40, name: 'Laptop' },
        manufacturer: { id: 50, name: 'Dell' },
        status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployed' },
        supplier: { id: 80, name: 'CDW Corporation' },
        company: { id: 10, name: 'Acme Corp' },
        location: { id: 20, name: 'Acme HQ' },
        purchase_date: { date: '2025-03-15' },
        purchase_cost: '1,499.00',
        order_number: 'PO-SNIPE-100',
        warranty_months: 36,
        notes: 'Enriched from Snipe-IT\nIncludes 90W charger',
        assigned_to: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane.doe@acme.example' },
        last_checkout: { datetime: '2025-04-01 10:30:00' },
        expected_checkin: { date: '2027-04-01' },
        custom_fields: {
          'Cost Center': { field: '_snipeit_cc', value: 'ENG-42' },
          Insured: { field: '_snipeit_ins', value: 'true' },
        },
      },
      // 2. Unmatched dock -> new asset, open checkout to matched laptop #100 (asset holder!)
      {
        id: 101,
        name: 'USB-C Dock 01',
        asset_tag: 'SNIPE-TAG-101',
        serial: 'SN-DOCK-101',
        model: { id: 61, name: 'WD22TB4 Dock' },
        category: { id: 41, name: 'Dock' },
        manufacturer: { id: 50, name: 'Dell' },
        status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployed' },
        supplier: { id: 80, name: 'CDW Corporation' },
        company: { id: 10, name: 'Acme Corp' },
        purchase_date: { date: '2025-03-15' },
        purchase_cost: '249.99',
        order_number: 'PO-SNIPE-101',
        notes: 'Paired with Jane laptop',
        assigned_to: { id: 100, name: 'Snipe-IT Laptop Name', type: 'asset' },
        last_checkout: { datetime: '2025-04-02 11:00:00' },
      },
      // 3. Unmatched display -> new asset with pending-kind status -> open checkout to location Acme HQ
      {
        id: 102,
        name: 'Boardroom Display',
        asset_tag: 'SNIPE-TAG-102',
        serial: 'SN-DISP-102',
        model: { id: 62, name: 'UltraFine 32' },
        category: { id: 42, name: 'Display' },
        manufacturer: { id: 52, name: 'LG' },
        status_label: { id: 71, name: 'Bench Repair', status_meta: 'pending' },
        company: { id: 10, name: 'Acme Corp' },
        assigned_to: { id: 20, name: 'Acme HQ', type: 'location' },
        last_checkout: { datetime: '2025-05-01 09:00:00' },
      },
      // 4. Unmatched loaner -> new asset, open checkout to MSP staff user Alex Admin
      {
        id: 103,
        name: 'Staff Loaner Laptop',
        asset_tag: 'SNIPE-TAG-103',
        serial: 'SN-LOAN-103',
        model: { id: 60, name: 'Latitude 7440' },
        category: { id: 40, name: 'Laptop' },
        manufacturer: { id: 50, name: 'Dell' },
        status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployed' },
        company: { id: 10, name: 'Acme Corp' },
        assigned_to: { id: 31, name: 'Alex Admin', type: 'user', email: 'alex@msp.example', username: 'aadmin' },
        last_checkout: { datetime: '2025-05-10 08:15:00' },
        expected_checkin: { date: '2026-12-31' },
      },
      // 5. Matches RMM device #2 by MAC address custom field (different serial) -> enriched!
      {
        id: 104,
        name: 'Snipe-IT ThinkPad',
        asset_tag: 'SNIPE-TAG-104',
        serial: null,
        model: { id: 63, name: 'ThinkPad X1' },
        category: { id: 40, name: 'Laptop' },
        manufacturer: { id: 51, name: 'Lenovo' },
        status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployable' },
        company: { id: 10, name: 'Acme Corp' },
        custom_fields: {
          'MAC Address': { field: '_snipeit_mac', value: 'aa-bb-cc-44-55-66' },
        },
      },
    ],
    activity: [
      // Closed historical checkout stay (F099) — pulled in part 1, cleanly skipped on S11 apply
      {
        id: 500,
        action_type: 'checkout',
        action_date: { datetime: '2025-03-16 09:00:00' },
        note: 'Initial bench prep',
        item: { id: 100, name: 'Snipe-IT Laptop Name', type: 'asset' },
        target: { id: 31, name: 'Alex Admin', type: 'user', email: 'alex@msp.example' },
      },
      {
        id: 501,
        action_type: 'checkin from',
        action_date: { datetime: '2025-03-18 16:00:00' },
        note: 'Prep complete',
        item: { id: 100, name: 'Snipe-IT Laptop Name', type: 'asset' },
        target: { id: 31, name: 'Alex Admin', type: 'user', email: 'alex@msp.example' },
      },
      // Active checkout activity row enriching open checkout note for asset 100
      {
        id: 502,
        action_type: 'checkout',
        action_date: { datetime: '2025-04-01 10:30:00' },
        note: 'Issued to Jane for Q2 rollout',
        item: { id: 100, name: 'Snipe-IT Laptop Name', type: 'asset' },
        target: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane.doe@acme.example' },
      },
    ],
  };
}

function createFixtureFetch(dataset: SnipeItFeedDataset): typeof fetch {
  return (async (input: string | URL | Request) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const p = url.pathname;
    const rows = p.endsWith('/companies')
      ? dataset.companies
      : p.endsWith('/locations')
        ? dataset.locations
        : p.endsWith('/users')
          ? dataset.users
          : p.endsWith('/categories')
            ? dataset.categories
            : p.endsWith('/manufacturers')
              ? dataset.manufacturers
              : p.endsWith('/models')
                ? dataset.models
                : p.endsWith('/statuslabels')
                  ? dataset.statuslabels
                  : p.endsWith('/suppliers')
                    ? dataset.suppliers
                    : p.endsWith('/hardware')
                      ? dataset.hardware
                      : p.endsWith('/reports/activity')
                        ? dataset.activity
                        : [];
    return new Response(JSON.stringify({ total: rows.length, rows }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

describe('T050 — Snipe-IT hardware, holders, and open checkouts import with RMM reconciliation', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snipeit-t050-'));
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

  it('enriches matched RMM devices without duplicates, creates unmatched hardware, applies open checkouts across all holder kinds, and imports closed checkout history as closed ledger rows', async () => {
    const fixture = await createFixture();
    const dataset = buildSnipeItFixture();
    const packagePath = path.join(workDir, `snipeit-${uuidv4().slice(0, 8)}.amp`);

    // 1. Pull recorded Snipe-IT API fixture & build validated AMP package
    const { produced } = await pullAndProduceSnipeItAmp(
      {
        baseUrl: 'https://snipeit.t050.test',
        apiToken: 'test-token-t050',
        fetchImpl: createFixtureFetch(dataset),
      },
      {
        outputPath: packagePath,
        namespace: 't050',
        defaultCurrency: 'EUR',
      },
    );
    expect(produced.manifest.source_system).toBe('snipe-it');

    // 2. Stage AMP package
    const migrationJobId = uuidv4();
    await tenantTable(fixture.tenantId, 'migration_jobs').insert({
      tenant: fixture.tenantId,
      migration_job_id: migrationJobId,
      owner_user_id: fixture.ownerUserId,
      source_file_name: 'Snipe-IT',
      source_type: 'snipeit',
      package_sha256: 't050-sha',
      state: 'inspecting',
    });

    const staging = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, packagePath);
    expect(staging.rejected).toBe(false);
    expect(staging.stagedCounts.assets).toBe(5);
    expect(staging.stagedCounts.checkouts).toBe(5); // 4 open + 1 closed history

    // 3. Verify Configure options surface statuses (with kind), suppliers, and MSP staff checkout holders
    const configOptions = await loadMigrationConfigurationOptions(
      tenantDb(db, fixture.tenantId),
      db,
      migrationJobId,
      fixture.tenantId,
    );
    expect(configOptions.packageAssetStatuses).toEqual([
      { name: 'Bench Repair', statusKind: 'pending' },
      { name: 'Ready to Deploy', statusKind: 'deployable' },
    ]);
    expect(configOptions.packageAssetVendorNames).toEqual(['CDW Corporation']);
    expect(configOptions.packageCheckoutUsers).toEqual([
      { key: 'alex@msp.example', email: 'alex@msp.example', name: 'Alex Admin' },
    ]);

    // 4. Configure and run preflight
    const configuration: MigrationJobConfiguration = {
      assets: {
        assetTypeMapping: {
          Laptop: 'managed_laptop',
          Dock: 'workstation',
          Display: 'workstation',
        },
        statusMapping: {
          'Ready to Deploy': 'active',
          'Bench Repair': 'maintenance',
        },
        customFieldMapping: {
          managed_laptop: {
            'Cost Center': 'cost_center',
            Insured: 'insured',
          },
        },
      },
    };
    await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .update({ configuration: JSON.stringify(configuration) });

    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(preflight.state).toBe('ready');
    expect(preflight.issues.filter((i) => i.severity === 'blocking')).toEqual([]);

    expect(preflight.plan.find((p) => p.entityType === 'assets')).toEqual({
      entityType: 'assets',
      stagedCount: 5,
      toCreate: 3,
      matched: 2,
      toSkipIdentityMapped: 0,
      conflicts: 0,
      blocked: 0,
    });
    expect(preflight.plan.find((p) => p.entityType === 'checkouts')).toEqual({
      entityType: 'checkouts',
      stagedCount: 5,
      toCreate: 5,
      matched: 0,
      toSkipIdentityMapped: 0, // 4 open + 1 closed history stay all planned for import
      conflicts: 0,
      blocked: 0,
    });

    // Verify match keys on staged RMM assets
    const stagedAssets = await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'assets' });
    const stagedBySrc = new Map(stagedAssets.map((r: any) => [r.source_record_id, r]));
    expect(stagedBySrc.get('100')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'serial',
      planned_target_entity_id: fixture.rmmSerialAssetId,
    });
    expect(stagedBySrc.get('104')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'mac',
      planned_target_entity_id: fixture.rmmMacAssetId,
    });

    // 5. Apply migration job
    const applyResult = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId,
    );
    expect(applyResult.failed).toBe(0);
    expect(applyResult.cancelled).toBe(false);

    // 6. Verify ZERO duplicate assets (2 enriched + 3 new = 5 total)
    const allAssets = await tenantTable(fixture.tenantId, 'assets').select('*');
    expect(allAssets).toHaveLength(5);

    // 7. Verify matched RMM asset #1 enriched while preserving RMM-owned fields
    const enrichedRmm1 = allAssets.find((a: any) => a.asset_id === fixture.rmmSerialAssetId);
    expect(enrichedRmm1).toBeDefined();
    expect(enrichedRmm1.name).toBe('ACME-WIN11-RMM');
    expect(enrichedRmm1.serial_number).toBe('SN-RMM-100');
    expect(enrichedRmm1.manufacturer).toBe('Dell Inc.');
    expect(enrichedRmm1.model).toBe('Latitude 7440 RMM');
    expect(enrichedRmm1.asset_tag).toBe('SNIPE-TAG-100');
    expect(enrichedRmm1.asset_tag_normalized).toBe('SNIPE-TAG-100');
    expect(new Date(enrichedRmm1.purchase_date).toISOString().slice(0, 10)).toBe('2025-03-15');
    expect(new Date(enrichedRmm1.warranty_end_date).toISOString().slice(0, 10)).toBe('2028-03-15');
    expect(Number(enrichedRmm1.purchase_cost)).toBe(149900);
    expect(enrichedRmm1.purchase_cost_currency).toBe('EUR');
    expect(enrichedRmm1.order_number).toBe('PO-SNIPE-100');
    expect(enrichedRmm1.vendor_id).toBeTruthy();
    expect(enrichedRmm1.notes_document_id).toBeTruthy();
    expect(enrichedRmm1.attributes).toEqual({
      existing_note: 'keep-me',
      cost_center: 'ENG-42',
      insured: true,
    });

    // Verify vendor was created from Snipe-IT supplier
    const cdwVendor = await tenantTable(fixture.tenantId, 'vendors')
      .where({ vendor_id: enrichedRmm1.vendor_id })
      .first();
    expect(cdwVendor?.vendor_name).toBe('CDW Corporation');

    // Verify BlockNote notes document persisted and linked
    const notesBlock = await tenantTable(fixture.tenantId, 'document_block_content')
      .where({ document_id: enrichedRmm1.notes_document_id })
      .first();
    expect(notesBlock).toBeDefined();
    const parsedBlocks = typeof notesBlock.block_data === 'string'
      ? JSON.parse(notesBlock.block_data)
      : notesBlock.block_data;
    expect(parsedBlocks).toHaveLength(2);
    expect(parsedBlocks[0].content[0].text).toBe('Enriched from Snipe-IT');
    expect(parsedBlocks[1].content[0].text).toBe('Includes 90W charger');

    // Verify matched RMM asset #2 enriched via MAC match
    const enrichedRmm2 = allAssets.find((a: any) => a.asset_id === fixture.rmmMacAssetId);
    expect(enrichedRmm2.asset_tag).toBe('SNIPE-TAG-104');
    expect(enrichedRmm2.name).toBe('ACME-MAC-RMM');

    // Verify unmatched hardware created with verbatim tags, status mapping, vendor, and notes
    const dockAsset = allAssets.find((a: any) => a.asset_tag === 'SNIPE-TAG-101');
    const displayAsset = allAssets.find((a: any) => a.asset_tag === 'SNIPE-TAG-102');
    const loanerAsset = allAssets.find((a: any) => a.asset_tag === 'SNIPE-TAG-103');
    expect(dockAsset).toBeDefined();
    expect(dockAsset.vendor_id).toBe(enrichedRmm1.vendor_id);
    expect(Number(dockAsset.purchase_cost)).toBe(24999);
    expect(dockAsset.purchase_cost_currency).toBe('EUR');
    expect(dockAsset.notes_document_id).toBeTruthy();
    expect(displayAsset).toBeDefined();
    expect(displayAsset.status).toBe('maintenance');
    expect(loanerAsset).toBeDefined();

    // 8. Verify open checkouts applied across ALL 4 holder kinds + closed history row imported
    const checkoutRows = await tenantTable(fixture.tenantId, 'checkouts').select('*');
    expect(checkoutRows).toHaveLength(5); // 4 open + 1 closed history stay
    const openCheckoutRows = checkoutRows.filter((row: any) => row.state === 'open');
    const closedCheckoutRows = checkoutRows.filter((row: any) => row.state === 'closed');
    expect(openCheckoutRows).toHaveLength(4);
    expect(closedCheckoutRows).toHaveLength(1);
    for (const row of openCheckoutRows) {
      expect(row.source).toBe('import');
      expect(row.state).toBe('open');
      expect(row.checked_in_at).toBeNull();
    }

    const closedHistoryRow = closedCheckoutRows[0];
    expect(closedHistoryRow).toMatchObject({
      item_kind: 'asset',
      item_id: fixture.rmmSerialAssetId,
      holder_kind: 'user',
      holder_id: fixture.mspStaffUserId,
      checkout_note: 'Initial bench prep',
      checkin_note: 'Prep complete',
      source: 'import',
      state: 'closed',
      acceptance_state: 'not_required',
    });
    expect(new Date(closedHistoryRow.checked_out_at).toISOString()).toBe('2025-03-16T09:00:00.000Z');
    expect(new Date(closedHistoryRow.checked_in_at).toISOString()).toBe('2025-03-18T16:00:00.000Z');

    const laptopCheckout = openCheckoutRows.find((c: any) => c.item_id === fixture.rmmSerialAssetId);
    expect(laptopCheckout).toMatchObject({
      item_kind: 'asset',
      holder_kind: 'contact',
      holder_id: fixture.existingContactId,
      checkout_note: 'Issued to Jane for Q2 rollout',
    });
    expect(new Date(laptopCheckout.checked_out_at).toISOString()).toBe('2025-04-01T10:30:00.000Z');
    expect(new Date(laptopCheckout.expected_checkin_at).toISOString()).toBe('2027-04-01T00:00:00.000Z');

    const dockCheckout = openCheckoutRows.find((c: any) => c.item_id === dockAsset.asset_id);
    expect(dockCheckout).toMatchObject({
      item_kind: 'asset',
      holder_kind: 'asset',
      holder_id: fixture.rmmSerialAssetId,
    });
    // Effective contact cascaded from laptop -> dock!
    const refreshedDock = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_id: dockAsset.asset_id })
      .first();
    expect(refreshedDock.holder_kind).toBe('asset');
    expect(refreshedDock.holder_id).toBe(fixture.rmmSerialAssetId);
    expect(refreshedDock.contact_name_id).toBe(fixture.existingContactId);

    const displayCheckout = openCheckoutRows.find((c: any) => c.item_id === displayAsset.asset_id);
    expect(displayCheckout).toMatchObject({
      item_kind: 'asset',
      holder_kind: 'location',
      holder_id: fixture.existingLocationId,
    });

    const loanerCheckout = openCheckoutRows.find((c: any) => c.item_id === loanerAsset.asset_id);
    expect(loanerCheckout).toMatchObject({
      item_kind: 'asset',
      holder_kind: 'user',
      holder_id: fixture.mspStaffUserId,
    });
    expect(new Date(loanerCheckout.expected_checkin_at).toISOString()).toBe('2026-12-31T00:00:00.000Z');

    // 9. Verify migration_identity_mappings provenance (Snipe-IT IDs recorded for assets, open & closed checkouts)
    const assetMappings = await tenantTable(fixture.tenantId, 'migration_identity_mappings')
      .where({ entity_type: 'assets' });
    expect(assetMappings).toHaveLength(5);
    expect(assetMappings.find((m: any) => m.source_record_id === '100')).toMatchObject({
      namespace: 'snipeit:t050',
      target_entity_type: 'asset',
      target_entity_id: fixture.rmmSerialAssetId,
    });

    const checkoutMappings = await tenantTable(fixture.tenantId, 'migration_identity_mappings')
      .where({ entity_type: 'checkouts' });
    expect(checkoutMappings).toHaveLength(5);
    expect(checkoutMappings.find((m: any) => m.source_record_id === 'history:500')).toMatchObject({
      namespace: 'snipeit:t050',
      target_entity_type: 'checkout',
      target_entity_id: closedHistoryRow.checkout_id,
    });
  }, HOOK_TIMEOUT);

  it('enriches an existing RMM open checkout for the same holder, supports client holders, and honors operator vendorMapping overrides', async () => {
    const fixture = await createFixture();

    // Seed an existing RMM auto-assign open checkout for Jane on RMM asset #1
    // (lacks expected_checkin_at and checkout_note, with a later RMM-detected date).
    const rmmCheckout = await checkOut(
      db,
      fixture.tenantId,
      { kind: 'asset', id: fixture.rmmSerialAssetId },
      { kind: 'contact', id: fixture.existingContactId },
      {
        actorUserId: fixture.ownerUserId,
        source: 'rmm',
        checkedOutAt: '2026-01-15T12:00:00Z',
        expectedCheckinAt: null,
        note: null,
      },
    );

    // Pre-seed a tenant vendor that the operator explicitly maps Snipe-IT's supplier to.
    const mappedVendorId = uuidv4();
    await tenantTable(fixture.tenantId, 'vendors').insert({
      tenant: fixture.tenantId,
      vendor_id: mappedVendorId,
      vendor_name: 'CDW Preferred Partner',
    });

    const dataset: SnipeItFeedDataset = {
      companies: [{ id: 10, name: 'Acme Corp' }],
      locations: [],
      users: [
        {
          id: 30,
          first_name: 'Jane',
          last_name: 'Doe',
          name: 'Jane Doe',
          email: 'jane.doe@acme.example',
          company: { id: 10, name: 'Acme Corp' },
          permissions: { superuser: '0' },
        },
      ],
      categories: [{ id: 40, name: 'Laptop', category_type: 'asset' }],
      manufacturers: [{ id: 50, name: 'Dell' }],
      models: [{ id: 60, name: 'Latitude 7440', category: { id: 40, name: 'Laptop' }, manufacturer: { id: 50, name: 'Dell' } }],
      statuslabels: [{ id: 70, name: 'Ready to Deploy', type: 'deployable' }],
      suppliers: [{ id: 80, name: 'CDW Corporation' }],
      hardware: [
        {
          id: 100,
          name: 'Snipe-IT Laptop Name',
          asset_tag: 'SNIPE-ENRICH-100',
          serial: 'SN-RMM-100',
          model: { id: 60, name: 'Latitude 7440' },
          category: { id: 40, name: 'Laptop' },
          manufacturer: { id: 50, name: 'Dell' },
          status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployed' },
          supplier: { id: 80, name: 'CDW Corporation' },
          company: { id: 10, name: 'Acme Corp' },
          purchase_cost: '999.00',
          assigned_to: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane.doe@acme.example' },
          last_checkout: { datetime: '2025-04-01 10:30:00' },
          expected_checkin: { date: '2027-04-01' },
        },
        {
          id: 105,
          name: 'Company Loaner Kit',
          asset_tag: 'SNIPE-CLIENT-105',
          serial: 'SN-CL-105',
          model: { id: 60, name: 'Latitude 7440' },
          category: { id: 40, name: 'Laptop' },
          manufacturer: { id: 50, name: 'Dell' },
          status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployed' },
          supplier: { id: 80, name: 'CDW Corporation' },
          company: { id: 10, name: 'Acme Corp' },
          assigned_to: { id: 10, name: 'Acme Corp', type: 'company' },
          last_checkout: { datetime: '2025-07-01 09:00:00' },
          expected_checkin: { date: '2026-12-31' },
        },
      ],
      activity: [
        {
          id: 601,
          action_type: 'checkout',
          action_date: { datetime: '2025-04-01 10:30:00' },
          note: 'Snipe-IT checkout note preserved over RMM',
          item: { id: 100, name: 'Snipe-IT Laptop Name', type: 'asset' },
          target: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane.doe@acme.example' },
        },
      ],
    };

    const packagePath = path.join(workDir, `snipeit-rmm-enrich-${uuidv4().slice(0, 8)}.amp`);
    await pullAndProduceSnipeItAmp(
      {
        baseUrl: 'https://snipeit.t050.test',
        apiToken: 'test-token-t050-rmm',
        fetchImpl: createFixtureFetch(dataset),
      },
      { outputPath: packagePath, namespace: 't050-rmm', defaultCurrency: 'EUR' },
    );

    const migrationJobId = uuidv4();
    await tenantTable(fixture.tenantId, 'migration_jobs').insert({
      tenant: fixture.tenantId,
      migration_job_id: migrationJobId,
      owner_user_id: fixture.ownerUserId,
      source_file_name: 'Snipe-IT',
      source_type: 'snipeit',
      package_sha256: 't050-rmm-sha',
      state: 'inspecting',
    });

    const staging = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, packagePath);
    expect(staging.rejected).toBe(false);

    const configuration: MigrationJobConfiguration = {
      assets: {
        assetTypeMapping: { Laptop: 'managed_laptop' },
        vendorMapping: { 'CDW Corporation': mappedVendorId },
      },
    };
    await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .update({ configuration: JSON.stringify(configuration) });

    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(preflight.state).toBe('ready');

    const applyResult = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId,
    );
    expect(applyResult.failed).toBe(0);

    // Operator vendorMapping override used instead of creating a duplicate 'CDW Corporation' vendor
    const allVendors = await tenantTable(fixture.tenantId, 'vendors').select('*');
    expect(allVendors).toHaveLength(1);
    expect(allVendors[0].vendor_id).toBe(mappedVendorId);

    const enrichedAsset = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_id: fixture.rmmSerialAssetId })
      .first();
    expect(enrichedAsset.vendor_id).toBe(mappedVendorId);

    // Single open checkout row for RMM asset #1, enriched with Snipe-IT dates & note (no duplicate / no closed churn)
    const rmmAssetCheckouts = await tenantTable(fixture.tenantId, 'checkouts')
      .where({ item_id: fixture.rmmSerialAssetId });
    expect(rmmAssetCheckouts).toHaveLength(1);
    expect(rmmAssetCheckouts[0]).toMatchObject({
      checkout_id: rmmCheckout.checkout.checkout_id,
      state: 'open',
      checked_in_at: null,
      holder_kind: 'contact',
      holder_id: fixture.existingContactId,
      checkout_note: 'Snipe-IT checkout note preserved over RMM',
    });
    expect(new Date(rmmAssetCheckouts[0].checked_out_at).toISOString()).toBe('2025-04-01T10:30:00.000Z');
    expect(new Date(rmmAssetCheckouts[0].expected_checkin_at).toISOString()).toBe('2027-04-01T00:00:00.000Z');

    // Client-holder open checkout applied cleanly through the checkout engine
    const clientAsset = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_tag: 'SNIPE-CLIENT-105' })
      .first();
    expect(clientAsset).toBeDefined();
    expect(clientAsset.vendor_id).toBe(mappedVendorId);
    const clientCheckout = await tenantTable(fixture.tenantId, 'checkouts')
      .where({ item_id: clientAsset.asset_id })
      .first();
    expect(clientCheckout).toMatchObject({
      item_kind: 'asset',
      holder_kind: 'client',
      holder_id: fixture.clientAcmeId,
      source: 'import',
      state: 'open',
    });
    expect(new Date(clientCheckout.checked_out_at).toISOString()).toBe('2025-07-01T09:00:00.000Z');
    expect(new Date(clientCheckout.expected_checkin_at).toISOString()).toBe('2026-12-31T00:00:00.000Z');
  }, HOOK_TIMEOUT);

  it('resolves holder_name-only MSP staff checkouts consistently across Configure, preflight, and apply', async () => {
    const fixture = await createFixture();
    const packagePath = path.join(workDir, `snipeit-holder-name-${uuidv4().slice(0, 8)}.amp`);

    buildSamplePackage(
      packagePath,
      {
        package_id: `snipeit-holder-name-${uuidv4().slice(0, 8)}`,
        source_system: 'snipeit',
        source_instance_id: 'holder-name-test',
      },
      {
        organizations: [
          {
            package_record_id: 'org-acme',
            source_record_id: '10',
            external_identifier_namespace: 'snipeit:holder-name',
            name: 'Acme Corp',
          },
        ],
        assets: [
          {
            package_record_id: 'asset-staff-1',
            source_record_id: '201',
            external_identifier_namespace: 'snipeit:holder-name',
            organization_package_record_id: 'org-acme',
            name: 'Field Laptop 01',
            asset_type_name: 'Laptop',
            asset_tag: 'SNIPE-STAFF-201',
            serial_number: 'SN-STAFF-201',
          },
        ],
        checkouts: [
          {
            package_record_id: 'checkout-staff-1',
            source_record_id: 'open:201',
            external_identifier_namespace: 'snipeit:holder-name',
            item_kind: 'asset',
            item_package_record_id: 'asset-staff-1',
            holder_kind: 'user',
            holder_user_email: null,
            holder_external_identifier: null,
            holder_name: 'Field Ops Lead',
            checked_out_at: '2025-08-15T14:00:00Z',
            expected_checkin_at: '2026-12-31T00:00:00Z',
            checkout_note: 'Mapped by holder_name only',
            is_open: 1,
          },
        ],
      },
    );

    const migrationJobId = uuidv4();
    await tenantTable(fixture.tenantId, 'migration_jobs').insert({
      tenant: fixture.tenantId,
      migration_job_id: migrationJobId,
      owner_user_id: fixture.ownerUserId,
      source_file_name: 'Snipe-IT',
      source_type: 'snipeit',
      package_sha256: 't050-holder-name-sha',
      state: 'inspecting',
    });

    const staging = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, packagePath);
    expect(staging.rejected).toBe(false);

    // 1. Configure surfaces the holder_name as the packageCheckoutUsers key.
    const configOptions = await loadMigrationConfigurationOptions(
      tenantDb(db, fixture.tenantId),
      db,
      migrationJobId,
      fixture.tenantId,
    );
    expect(configOptions.packageCheckoutUsers).toEqual([
      { key: 'Field Ops Lead', email: null, name: 'Field Ops Lead' },
    ]);

    // 2. Without mapping, preflight blocks with CHECKOUT_USER_UNMAPPED.
    const unmappedConfig: MigrationJobConfiguration = {
      assets: { assetTypeMapping: { Laptop: 'managed_laptop' } },
    };
    await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .update({ configuration: JSON.stringify(unmappedConfig) });

    const blockedPreflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(blockedPreflight.state).toBe('blocked');
    expect(blockedPreflight.issues.some((issue) => issue.code === 'CHECKOUT_USER_UNMAPPED')).toBe(true);

    // 3. Mapping the key surfaced by Configure (`Field Ops Lead`) unblocks preflight and applies cleanly.
    const mappedConfig: MigrationJobConfiguration = {
      assets: { assetTypeMapping: { Laptop: 'managed_laptop' } },
      checkouts: { userMapping: { 'Field Ops Lead': fixture.mspStaffUserId } },
    };
    await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .update({ configuration: JSON.stringify(mappedConfig) });

    const readyPreflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(readyPreflight.state).toBe('ready');
    expect(readyPreflight.issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);

    const applyResult = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId,
    );
    expect(applyResult.failed).toBe(0);

    const staffAsset = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_tag: 'SNIPE-STAFF-201' })
      .first();
    expect(staffAsset).toBeDefined();

    const staffCheckout = await tenantTable(fixture.tenantId, 'checkouts')
      .where({ item_id: staffAsset.asset_id })
      .first();
    expect(staffCheckout).toMatchObject({
      item_kind: 'asset',
      holder_kind: 'user',
      holder_id: fixture.mspStaffUserId,
      source: 'import',
      state: 'open',
      checkout_note: 'Mapped by holder_name only',
    });
    expect(new Date(staffCheckout.checked_out_at).toISOString()).toBe('2025-08-15T14:00:00.000Z');
    expect(new Date(staffCheckout.expected_checkin_at).toISOString()).toBe('2026-12-31T00:00:00.000Z');
  }, HOOK_TIMEOUT);
});
