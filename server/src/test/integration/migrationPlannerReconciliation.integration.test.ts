import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { tenantDb } from '@alga-psa/db';
import {
  resolveAssetMatch,
} from '@alga-psa/assets/lib/assetMatchResolver';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { buildSamplePackage } from '@alga-psa/migration-sdk';
import {
  AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY,
  type AmpPackageRows,
} from '@alga-psa/migration-spec';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { DB_SETUP_HOOK_TIMEOUT_MS } from '../../../test-utils/dbSetupHookTimeout';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { MigrationStager } from '../../lib/migrations/MigrationStager';
import { MigrationPlanner } from '../../lib/migrations/MigrationPlanner';
import { MigrationDomainApplier } from '../../lib/migrations/appliers/MigrationDomainApplier';
import type { MigrationJobConfiguration } from '../../lib/migrations/types';

const HOOK_TIMEOUT = DB_SETUP_HOOK_TIMEOUT_MS;
const NS = 'snipeit:reconcile-test';

type ColumnInfoMap = Record<string, unknown>;

interface Fixture {
  tenantId: string;
  ownerUserId: string;
  clientAId: string;
  clientBId: string;
}

let db: Knex;
let packageDir: string;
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
  return tenantDb(db, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture creates and removes tenant rows');
}

function schemaTable(table: string) {
  return tenantDb(db, '__test_schema__')
    .unscoped(table, 'columnInfo reads schema metadata, not tenant rows');
}

async function cleanupTenant(tenantId: string): Promise<void> {
  await tenantTable(tenantId, 'migration_identity_mappings').del();
  await tenantTable(tenantId, 'migration_jobs').del();
  await tenantTable(tenantId, 'asset_facts').del();
  await tenantTable(tenantId, 'server_assets').del();
  await tenantTable(tenantId, 'workstation_assets').del();
  await tenantTable(tenantId, 'asset_history').del();
  await tenantTable(tenantId, 'assets').del();
  await tenantTable(tenantId, 'asset_tag_claims').del();
  await tenantTable(tenantId, 'stock_units').del();
  await tenantTable(tenantId, 'stock_locations').del();
  await tenantTable(tenantId, 'vendor_products').del();
  await tenantTable(tenantId, 'product_inventory_settings').del();
  await tenantTable(tenantId, 'vendors').del();
  await tenantTable(tenantId, 'service_prices').del();
  await tenantTable(tenantId, 'service_catalog').del();
  await tenantTable(tenantId, 'service_types').del();
  await tenantTable(tenantId, 'default_billing_settings').del();
  await tenantTable(tenantId, 'contact_phone_numbers').del();
  await tenantTable(tenantId, 'contact_locations').del();
  await tenantTable(tenantId, 'contact_additional_email_addresses').del();
  await tenantTable(tenantId, 'contacts').del();
  await tenantTable(tenantId, 'client_locations').del();
  await tenantTable(tenantId, 'client_tax_settings').del();
  await tenantTable(tenantId, 'client_tax_rates').del();
  await tenantTable(tenantId, 'tax_rates').del();
  await tenantTable(tenantId, 'tax_regions').del();
  await tenantTable(tenantId, 'client_contracts').del();
  await tenantTable(tenantId, 'contracts').del();
  await tenantTable(tenantId, 'client_billing_profiles').del();
  await tenantTable(tenantId, 'clients').del();
  await tenantTable(tenantId, 'user_roles').del();
  await tenantTable(tenantId, 'role_permissions').del();
  await tenantTable(tenantId, 'permissions').del();
  await tenantTable(tenantId, 'roles').del();
  await tenantTable(tenantId, 'users').del();
  await tenantRows().where({ tenant: tenantId }).del();
}

async function createFixture(label = 'main'): Promise<Fixture> {
  const tenantId = uuidv4();
  const ownerUserId = uuidv4();
  const clientAId = uuidv4();
  const clientBId = uuidv4();

  tenantsToCleanup.add(tenantId);

  await tenantRows().insert({
    tenant: tenantId,
    ...(hasColumn(tenantColumns, 'company_name')
      ? { company_name: `Reconcile ${label} ${tenantId.slice(0, 8)}` }
      : { client_name: `Reconcile ${label} ${tenantId.slice(0, 8)}` }),
    email: `reconcile-${label}-${tenantId.slice(0, 8)}@example.com`,
    ...(hasColumn(tenantColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(tenantColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await tenantTable(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: ownerUserId,
    username: `owner-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used',
    ...(hasColumn(userColumns, 'role') ? { role: 'admin' } : {}),
    ...(hasColumn(userColumns, 'email') ? { email: `owner-${tenantId.slice(0, 8)}@example.com` } : {}),
    ...(hasColumn(userColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(userColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await grantUserPermissions(db, tenantId, ownerUserId, [
    { resource: 'contact', action: 'create' },
    { resource: 'import_export', action: 'manage' },
    { resource: 'service', action: 'create' },
  ]);

  for (const [id, name] of [
    [clientAId, 'Acme Corp'],
    [clientBId, 'Beta LLC'],
  ] as const) {
    await tenantTable(tenantId, 'clients').insert({
      tenant: tenantId,
      client_id: id,
      client_name: name,
      ...(hasColumn(clientColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn(clientColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
  }

  return { tenantId, ownerUserId, clientAId, clientBId };
}

async function createMigrationJob(fixture: Fixture, fileName = 'reconcile.amp'): Promise<string> {
  const migrationJobId = uuidv4();
  await tenantTable(fixture.tenantId, 'migration_jobs').insert({
    tenant: fixture.tenantId,
    migration_job_id: migrationJobId,
    owner_user_id: fixture.ownerUserId,
    source_file_name: fileName,
    package_sha256: 'test',
    state: 'inspecting',
  });
  return migrationJobId;
}

async function stageAndConfigure(
  fixture: Fixture,
  rows: AmpPackageRows,
  configuration: MigrationJobConfiguration,
  options?: {
    existingJobId?: string;
    customFields?: Array<{
      entity_type: 'assets' | 'organizations' | 'locations' | 'contacts' | 'products';
      entity_package_record_id: string;
      field_name: string;
      value_json: string;
    }>;
  }
): Promise<string> {
  const migrationJobId = options?.existingJobId ?? (await createMigrationJob(fixture));
  const pkgPath = path.join(packageDir, `pkg-${uuidv4()}.amp`);
  const packageRows: AmpPackageRows = {
    ...rows,
    ...(options?.customFields
      ? {
          custom_field_values: options.customFields.map((cf, index) => ({
            package_record_id: `cf-${index + 1}`,
            ...cf,
          })),
        }
      : {}),
  };
  buildSamplePackage(
    pkgPath,
    {
      package_id: `pkg-${uuidv4()}`,
      source_system: 'snipeit',
    },
    packageRows
  );

  const staging = await new MigrationStager(db, fixture.tenantId).stage(migrationJobId, pkgPath);
  expect(staging.rejected).toBe(false);

  await tenantTable(fixture.tenantId, 'migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .update({ configuration: JSON.stringify(configuration) });

  return migrationJobId;
}

async function seedAsset(
  tenantId: string,
  clientId: string,
  input: {
    name: string;
    assetTag: string;
    assetType?: string;
    serialNumber?: string | null;
    attributes?: Record<string, unknown>;
    stockUnitId?: string | null;
    managedTag?: boolean;
  }
): Promise<string> {
  const assetId = uuidv4();
  const normalizedTag = input.assetTag.replace(/^ +| +$/g, '').toUpperCase();
  if (input.managedTag) {
    await tenantTable(tenantId, 'asset_tag_claims').insert({
      tenant: tenantId,
      normalized_tag: normalizedTag,
      asset_tag: input.assetTag,
      owner_kind: 'asset',
      owner_id: assetId,
      reservation_id: null,
    });
  }
  await tenantTable(tenantId, 'assets').insert({
    tenant: tenantId,
    asset_id: assetId,
    client_id: clientId,
    name: input.name,
    asset_tag: input.assetTag,
    asset_tag_normalized: input.managedTag ? normalizedTag : null,
    asset_tag_managed: input.managedTag ?? false,
    asset_type: input.assetType ?? 'workstation',
    status: 'active',
    serial_number: input.serialNumber ?? null,
    attributes: JSON.stringify(input.attributes ?? {}),
    stock_unit_id: input.stockUnitId ?? null,
  });
  return assetId;
}

async function seedStockUnit(
  tenantId: string,
  serviceId: string,
  input: { serialNumber: string; macAddress: string }
): Promise<string> {
  const unitId = uuidv4();
  await tenantTable(tenantId, 'stock_units').insert({
    tenant: tenantId,
    unit_id: unitId,
    service_id: serviceId,
    serial_number: input.serialNumber,
    mac_address: input.macAddress,
    cost_currency: 'USD',
  });
  return unitId;
}

async function seedProductCatalogSetup(
  fixture: Fixture,
  currencyCode: string | null = 'USD'
): Promise<string> {
  const serviceTypeId = uuidv4();
  await tenantTable(fixture.tenantId, 'service_types').insert({
    tenant: fixture.tenantId,
    id: serviceTypeId,
    name: 'Hardware Products',
    is_active: true,
  });
  if (currencyCode) {
    await tenantTable(fixture.tenantId, 'default_billing_settings').insert({
      tenant: fixture.tenantId,
      default_currency_code: currencyCode,
    });
  }
  return serviceTypeId;
}

async function stagedMap(tenantId: string, migrationJobId: string) {
  const rows = await tenantTable(tenantId, 'migration_staged_records')
    .where({ migration_job_id: migrationJobId })
    .select(
      'migration_staged_record_id',
      'entity_type',
      'package_record_id',
      'validation_state',
      'planned_outcome',
      'planned_match_key',
      'planned_target_entity_type',
      'planned_target_entity_id',
      'planned_conflict_candidates'
    );
  const byKey = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    byKey.set(`${row.entity_type}:${row.package_record_id}`, row);
  }
  return { rows, byKey };
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  process.env.APP_ENV = process.env.APP_ENV || 'test';
  db = await createTestDbConnection({ runSeeds: false });
  packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alga-reconcile-'));
  [tenantColumns, userColumns, clientColumns] = await Promise.all([
    schemaTable('tenants').columnInfo(),
    schemaTable('users').columnInfo(),
    schemaTable('clients').columnInfo(),
  ]);
}, HOOK_TIMEOUT);

afterEach(async () => {
  for (const tenantId of [...tenantsToCleanup]) {
    await cleanupTenant(tenantId);
    tenantsToCleanup.delete(tenantId);
  }
}, HOOK_TIMEOUT);

afterAll(async () => {
  if (packageDir) {
    fs.rmSync(packageDir, { recursive: true, force: true });
  }
  if (db) {
    await db.destroy().catch(() => undefined);
  }
}, HOOK_TIMEOUT);

describe('MigrationPlanner reconciliation (S7 / T046)', () => {
  it('preserves reconciliation and asset-tag conflicts across bounded payload pages', async () => {
    const fixture = await createFixture('pages');
    await tenantTable(fixture.tenantId, 'clients').insert({
      tenant: fixture.tenantId, client_id: uuidv4(), client_name: 'ACME CORP',
    });
    const rows: AmpPackageRows = {
      organizations: Array.from({ length: 1001 }, (_, index) => ({
        package_record_id: `org-${String(index).padStart(4, '0')}`,
        source_record_id: `org-${index}`, external_identifier_namespace: NS,
        name: index === 0 || index === 1000 ? 'Acme Corp' : index === 500 ? 'Beta LLC' : `New org ${index}`,
        website: 'https://example.com',
      })),
      assets: Array.from({ length: 501 }, (_, index) => ({
        package_record_id: `asset-${String(index).padStart(4, '0')}`,
        source_record_id: `asset-${index}`, external_identifier_namespace: NS,
        name: `New asset ${index}`, asset_type_name: 'Workstation',
        asset_tag: index === 0 || index === 500 ? 'PAGE-TAG' : `PAGE-${index}`,
      })),
    };
    const jobId = await stageAndConfigure(fixture, rows, {
      defaultClientId: fixture.clientAId, assets: { assetTypeMapping: { Workstation: 'workstation' } },
    });
    await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({ migration_job_id: jobId, package_record_id: 'org-0501' })
      .update({ conflict_resolution: JSON.stringify({ action: 'skip' }) });

    const payloadReads: Array<{ sql: string; bindings: unknown[] }> = [];
    const onQuery = (query: { sql: string; bindings?: unknown[] }) => {
      if (/^select \* from "migration_staged_records"/.test(query.sql)) {
        payloadReads.push({ sql: query.sql, bindings: query.bindings ?? [] });
      }
    };
    db.on('query', onQuery);
    let plan;
    try {
      plan = await new MigrationPlanner(db, fixture.tenantId).preflight(jobId);
    } finally {
      db.off('query', onQuery);
    }
    expect(payloadReads.length).toBeGreaterThan(4);
    for (const query of payloadReads) {
      expect(query.sql).toMatch(/limit \$\d+$/);
      expect(Number(query.bindings.at(-1))).toBeLessThanOrEqual(500);
      expect(query.bindings).toContain(fixture.tenantId);
      expect(query.bindings).toContain(jobId);
    }
    expect(plan.plan.find(row => row.entityType === 'organizations')).toMatchObject({
      stagedCount: 1001, toCreate: 997, matched: 1, toSkipIdentityMapped: 1, conflicts: 2, blocked: 2,
    });
    expect(plan.plan.find(row => row.entityType === 'assets')).toMatchObject({
      stagedCount: 501, toCreate: 499, matched: 0, conflicts: 2, blocked: 2,
    });
    expect(plan.issues.find(issue => issue.code === 'ASSET_TAG_CONFLICT')).toMatchObject({
      recordCount: 2, sampleRecordIds: ['asset-0000', 'asset-0500'],
    });
    const matched = await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({ migration_job_id: jobId, entity_type: 'organizations', package_record_id: 'org-0500' })
      .first('planned_field_differences');
    expect(matched.planned_field_differences).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'url' })])
    );

    await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({ migration_job_id: jobId, entity_type: 'organizations', planned_outcome: 'conflict' })
      .update({ conflict_resolution: JSON.stringify({ action: 'skip' }) });
    await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({ migration_job_id: jobId, package_record_id: 'asset-0000' })
      .update({ conflict_resolution: JSON.stringify({ action: 'create_new' }) });
    const rerun = await new MigrationPlanner(db, fixture.tenantId).preflight(jobId);
    expect(rerun.state).toBe('ready');
    expect(rerun.plan.find(row => row.entityType === 'assets')).toMatchObject({
      toCreate: 501, conflicts: 0, blocked: 0,
    });
    expect(rerun.plan.find(row => row.entityType === 'organizations')).toMatchObject({
      toCreate: 997, matched: 1, toSkipIdentityMapped: 3, conflicts: 0, blocked: 0,
    });
  });

  it('reconciles staged assets across identity mapping, serial, all 5 MAC sources, asset tag, hostname/name, conflicts, and new', async () => {
    const fixture = await createFixture();
    const serviceTypeId = await seedProductCatalogSetup(fixture);

    // Seed a product + stock_unit for MAC source #5
    const stockProduct = await db.transaction((trx) =>
      createProductCore(trx, fixture.tenantId, {
        service_name: 'Switch Hardware',
        custom_service_type_id: serviceTypeId,
        sku: 'SW-STOCK-1',
        cost_currency: 'USD',
      })
    );
    const stockUnitId = await seedStockUnit(fixture.tenantId, stockProduct.serviceId, {
      serialNumber: 'SU-SN-001',
      macAddress: 'AA:BB:CC:DD:EE:55',
    });

    // Seed existing assets covering every match source
    const identityAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Previously Imported Asset',
      assetTag: 'AST-IDENT',
      serialNumber: 'SN-IDENT',
    });
    const serialAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Serial Match Device',
      assetTag: 'AST-SER',
      serialNumber: '  SN-UNIQ-100  ',
    });
    const attrMacAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Attr MAC Device',
      assetTag: 'AST-MAC-ATTR',
      attributes: {
        network_interfaces: [{ macAddress: 'AA-BB-CC-DD-EE-11' }],
      },
    });
    const serverMacAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Server MAC Device',
      assetTag: 'AST-MAC-SRV',
      assetType: 'server',
    });
    await tenantTable(fixture.tenantId, 'server_assets').insert({
      tenant: fixture.tenantId,
      asset_id: serverMacAssetId,
      network_interfaces: JSON.stringify([{ mac: 'aabb.ccdd.ee22' }]),
      system_info: JSON.stringify({ hostname: 'srv-prod-01.acme.local' }),
    });

    const wsMacAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Workstation MAC Device',
      assetTag: 'AST-MAC-WS',
      assetType: 'workstation',
    });
    await tenantTable(fixture.tenantId, 'workstation_assets').insert({
      tenant: fixture.tenantId,
      asset_id: wsMacAssetId,
      system_info: JSON.stringify({
        primary_mac: 'AA:BB:CC:DD:EE:33',
        hostname: 'ws-fin-09.acme.local',
      }),
    });

    const factMacAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Fact MAC Device',
      assetTag: 'AST-MAC-FACT',
    });
    await tenantTable(fixture.tenantId, 'asset_facts').insert([
      {
        tenant: fixture.tenantId,
        asset_id: factMacAssetId,
        source_type: 'rmm',
        namespace: 'ninja',
        fact_key: 'mac_addresses',
        label: 'MAC Addresses',
        value_text: null,
        value_json: JSON.stringify(['AA:BB:CC:DD:EE:44']),
        source: 'ninja',
        is_available: true,
      },
      {
        // Unavailable fact must be ignored!
        tenant: fixture.tenantId,
        asset_id: factMacAssetId,
        source_type: 'rmm',
        namespace: 'stale',
        fact_key: 'mac_address',
        label: 'Stale MAC',
        value_text: 'AA:BB:CC:DD:EE:99',
        value_json: JSON.stringify('AA:BB:CC:DD:EE:99'),
        source: 'stale',
        is_available: false,
      },
    ]);

    const stockMacAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Stock Unit MAC Device',
      assetTag: 'AST-MAC-SU',
      stockUnitId,
    });

    const tagAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Tag Match Device',
      assetTag: '  ACME-TAG-77  ',
      managedTag: true,
    });

    const hostNameAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: '  Boardroom   Display  ',
      assetTag: 'AST-HOST-1',
    });

    const otherClientHostAssetId = await seedAsset(fixture.tenantId, fixture.clientBId, {
      name: 'ClientB Only Host',
      assetTag: 'AST-CLIENTB',
    });
    expect(otherClientHostAssetId).toBeTruthy();

    // Two assets sharing the same serial (case-insensitively) -> conflict on serial,
    // even though conflictAsset1 also has a unique asset_tag AST-CONFLICT-1!
    const conflictAsset1Id = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Conflict Device One',
      assetTag: 'AST-CONFLICT-1',
      serialNumber: 'SN-COLLIDE',
    });
    const conflictAsset2Id = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Conflict Device Two',
      assetTag: 'AST-CONFLICT-2',
      serialNumber: 'sn-collide',
    });

    // Seed prior identity mapping for `a-identity`
    const priorJobId = await createMigrationJob(fixture, 'prior.amp');
    await tenantTable(fixture.tenantId, 'migration_identity_mappings').insert({
      tenant: fixture.tenantId,
      namespace: NS,
      entity_type: 'assets',
      source_record_id: 'src-a-identity',
      target_entity_type: 'asset',
      target_entity_id: identityAssetId,
      migration_job_id: priorJobId,
    });

    const rows: AmpPackageRows = {
      organizations: [
        {
          package_record_id: 'org-acme',
          source_record_id: 'src-org-acme',
          external_identifier_namespace: NS,
          name: '  acme corp  ',
        },
      ],
      assets: [
        {
          package_record_id: 'a-identity',
          source_record_id: 'src-a-identity',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Renamed Previously Imported',
          asset_type_name: 'Workstation',
        },
        {
          package_record_id: 'a-serial',
          source_record_id: 'src-a-serial',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Serial Staged',
          asset_type_name: 'Workstation',
          serial_number: 'sn-uniq-100',
        },
        {
          package_record_id: 'a-mac-attr',
          source_record_id: 'src-a-mac-attr',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Attr MAC Staged',
          asset_type_name: 'Workstation',
          extension_json: JSON.stringify({ mac_address: 'aa:bb:cc:dd:ee:11' }),
        },
        {
          package_record_id: 'a-mac-server',
          source_record_id: 'src-a-mac-server',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Server MAC Staged',
          asset_type_name: 'Server',
          extension_json: JSON.stringify({ primary_mac: 'AA-BB-CC-DD-EE-22' }),
        },
        {
          package_record_id: 'a-mac-ws',
          source_record_id: 'src-a-mac-ws',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'WS MAC Staged',
          asset_type_name: 'Workstation',
        },
        {
          package_record_id: 'a-mac-fact',
          source_record_id: 'src-a-mac-fact',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Fact MAC Staged',
          asset_type_name: 'Workstation',
          extension_json: JSON.stringify({ network_interfaces: [{ mac: 'aa.bb.cc.dd.ee.44' }] }),
        },
        {
          package_record_id: 'a-mac-stock',
          source_record_id: 'src-a-mac-stock',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Stock Unit MAC Staged',
          asset_type_name: 'Workstation',
          extension_json: JSON.stringify({ mac_addresses: ['aa-bb-cc-dd-ee-55'] }),
        },
        {
          package_record_id: 'a-mac-stale-fact',
          source_record_id: 'src-a-mac-stale-fact',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Unavailable Fact Staged',
          asset_type_name: 'Workstation',
          extension_json: JSON.stringify({ mac_address: 'AA:BB:CC:DD:EE:99' }),
        },
        {
          package_record_id: 'a-tag',
          source_record_id: 'src-a-tag',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Tag Staged',
          asset_type_name: 'Workstation',
        },
        {
          package_record_id: 'a-host-name',
          source_record_id: 'src-a-host-name',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'boardroom display.',
          asset_type_name: 'Workstation',
        },
        {
          package_record_id: 'a-host-ws-sysinfo',
          source_record_id: 'src-a-host-ws-sysinfo',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Different Display Name',
          asset_type_name: 'Workstation',
          extension_json: JSON.stringify({ hostname: 'WS-FIN-09.ACME.LOCAL.' }),
        },
        {
          package_record_id: 'a-host-other-client',
          source_record_id: 'src-a-host-other-client',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'ClientB Only Host',
          asset_type_name: 'Workstation',
        },
        {
          package_record_id: 'a-conflict-serial',
          source_record_id: 'src-a-conflict-serial',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Conflict Staged',
          asset_type_name: 'Workstation',
          serial_number: 'SN-COLLIDE',
        },
        {
          package_record_id: 'a-new',
          source_record_id: 'src-a-new',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Brand New Laptop',
          asset_type_name: 'Workstation',
          serial_number: 'SN-BRAND-NEW',
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(
      fixture,
      rows,
      {
        assets: {
          assetTypeMapping: {
            Workstation: 'workstation',
            Server: 'server',
          },
        },
      },
      {
        customFields: [
          {
            entity_type: 'assets',
            entity_package_record_id: 'a-mac-ws',
            field_name: 'MAC Address',
            value_json: JSON.stringify('aa:bb:cc:dd:ee:33'),
          },
        ],
      }
    );

    // Inject `asset_tag` and `tag` into staged payloads directly (AMP spec does not have asset_tag until S8)
    await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'assets', package_record_id: 'a-tag' })
      .update({
        payload: db.raw(`payload || ?::jsonb`, [JSON.stringify({ asset_tag: '  acme-tag-77  ' })]),
      });
    await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'assets', package_record_id: 'a-conflict-serial' })
      .update({
        payload: db.raw(`payload || ?::jsonb`, [JSON.stringify({ asset_tag: 'AST-CONFLICT-1' })]),
      });

    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);

    // S8 complete posture: conflicts block preflight and PreflightEntityPlan reports matched & conflicts.
    expect(preflight.state).toBe('blocked');
    expect(preflight.issues).toContainEqual(
      expect.objectContaining({
        severity: 'blocking',
        code: 'RECONCILIATION_CONFLICT',
        entityType: 'assets',
        recordCount: 1,
        sampleRecordIds: ['a-conflict-serial'],
      })
    );
    const assetPlan = preflight.plan.find((p) => p.entityType === 'assets');
    expect(assetPlan).toEqual({
      entityType: 'assets',
      stagedCount: 14,
      toCreate: 3,
      matched: 9,
      toSkipIdentityMapped: 1,
      conflicts: 1,
      blocked: 1,
    });

    const { byKey } = await stagedMap(fixture.tenantId, migrationJobId);

    // Org matched existing clientA and propagated clientAId to all assets
    expect(byKey.get('organizations:org-acme')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'name',
      planned_target_entity_type: 'client',
      planned_target_entity_id: fixture.clientAId,
      planned_conflict_candidates: [],
    });

    // 1. Identity mapping -> skipped
    expect(byKey.get('assets:a-identity')).toMatchObject({
      planned_outcome: 'skipped',
      planned_match_key: 'identity_mapping',
      planned_target_entity_type: 'asset',
      planned_target_entity_id: identityAssetId,
      planned_conflict_candidates: [],
    });

    // 2. Serial match
    expect(byKey.get('assets:a-serial')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'serial',
      planned_target_entity_type: 'asset',
      planned_target_entity_id: serialAssetId,
      planned_conflict_candidates: [],
    });

    // 3. All 5 MAC sources
    expect(byKey.get('assets:a-mac-attr')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'mac',
      planned_target_entity_type: 'asset',
      planned_target_entity_id: attrMacAssetId,
    });
    expect(byKey.get('assets:a-mac-server')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'mac',
      planned_target_entity_type: 'asset',
      planned_target_entity_id: serverMacAssetId,
    });
    expect(byKey.get('assets:a-mac-ws')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'mac',
      planned_target_entity_type: 'asset',
      planned_target_entity_id: wsMacAssetId,
    });
    expect(byKey.get('assets:a-mac-fact')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'mac',
      planned_target_entity_type: 'asset',
      planned_target_entity_id: factMacAssetId,
    });
    expect(byKey.get('assets:a-mac-stock')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'mac',
      planned_target_entity_type: 'asset',
      planned_target_entity_id: stockMacAssetId,
    });
    // Unavailable asset_fact must NOT match
    expect(byKey.get('assets:a-mac-stale-fact')).toMatchObject({
      planned_outcome: 'new',
      planned_match_key: null,
      planned_target_entity_id: null,
    });

    // 4. Asset tag match
    expect(byKey.get('assets:a-tag')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'asset_tag',
      planned_target_entity_type: 'asset',
      planned_target_entity_id: tagAssetId,
    });

    // 5. Hostname/name match within client, non-match for other client
    expect(byKey.get('assets:a-host-name')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'hostname_or_name',
      planned_target_entity_type: 'asset',
      planned_target_entity_id: hostNameAssetId,
    });
    expect(byKey.get('assets:a-host-ws-sysinfo')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'hostname_or_name',
      planned_target_entity_type: 'asset',
      planned_target_entity_id: wsMacAssetId,
    });
    expect(byKey.get('assets:a-host-other-client')).toMatchObject({
      planned_outcome: 'new',
      planned_match_key: null,
      planned_target_entity_id: null,
    });

    // 6. Multi-row conflict on serial -> no fallthrough to unique asset_tag; validation_state is 'blocked'
    const conflictRow = byKey.get('assets:a-conflict-serial');
    expect(conflictRow).toMatchObject({
      validation_state: 'blocked',
      planned_outcome: 'conflict',
      planned_match_key: 'serial',
      planned_target_entity_type: null,
      planned_target_entity_id: null,
    });
    const expectedConflictIds = [conflictAsset1Id, conflictAsset2Id].sort();
    expect(conflictRow.planned_conflict_candidates.map((c: any) => c.entityId)).toEqual(expectedConflictIds);
    expect(conflictRow.planned_conflict_candidates.every((c: any) => c.entityType === 'asset' && Boolean(c.displayName))).toBe(true);

    // 7. Brand new asset
    expect(byKey.get('assets:a-new')).toMatchObject({
      planned_outcome: 'new',
      planned_match_key: null,
      planned_target_entity_type: null,
      planned_target_entity_id: null,
      planned_conflict_candidates: [],
    });

    // 8. Job-level planned_outcome_counts matches per-row totals and byEntity
    const jobRow = await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .first('planned_outcome_counts');
    expect(jobRow.planned_outcome_counts).toEqual({
      matched: 10, // 1 org + 9 assets (serial, 5 macs, tag, 2 hostname/name)
      new: 3, // stale-fact, other-client, brand-new
      skipped: 1, // a-identity
      conflict: 1, // a-conflict-serial
      byEntity: {
        organizations: { matched: 1, new: 0, skipped: 0, conflict: 0 },
        assets: { matched: 9, new: 3, skipped: 1, conflict: 1 },
      },
    });
  }, HOOK_TIMEOUT);

  it('reconciles organizations, locations, and contacts with org-to-child clientId propagation and conflict detection', async () => {
    const fixture = await createFixture();

    // Add a merged client with same case-insensitive name as Acme Corp (must be ignored!)
    const mergedClientId = uuidv4();
    await tenantTable(fixture.tenantId, 'clients').insert({
      tenant: fixture.tenantId,
      client_id: mergedClientId,
      client_name: 'ACME CORP',
      merged_into_client_id: fixture.clientAId,
    });

    // Add two unmerged clients with identical case-insensitive name -> org conflict
    const dupClient1Id = uuidv4();
    const dupClient2Id = uuidv4();
    await tenantTable(fixture.tenantId, 'clients').insert([
      { tenant: fixture.tenantId, client_id: dupClient1Id, client_name: 'Duplicate Co' },
      { tenant: fixture.tenantId, client_id: dupClient2Id, client_name: 'duplicate co' },
    ]);

    // Seed locations under clientA
    const locMatchId = uuidv4();
    const locConflict1Id = uuidv4();
    const locConflict2Id = uuidv4();
    await tenantTable(fixture.tenantId, 'client_locations').insert([
      {
        tenant: fixture.tenantId,
        location_id: locMatchId,
        client_id: fixture.clientAId,
        location_name: 'HQ Office',
        address_line1: '100 Main St',
        city: 'Austin',
        postal_code: '78701',
        country_code: 'US',
        country_name: 'United States',
      },
      {
        tenant: fixture.tenantId,
        location_id: locConflict1Id,
        client_id: fixture.clientAId,
        location_name: 'Branch Office',
        address_line1: '200 Oak Ave',
        city: 'Austin',
        country_code: 'US',
        country_name: 'United States',
      },
      {
        tenant: fixture.tenantId,
        location_id: locConflict2Id,
        client_id: fixture.clientAId,
        location_name: 'branch office',
        address_line1: '200 oak ave',
        city: 'Austin',
        country_code: 'US',
        country_name: 'United States',
      },
    ]);

    // Seed contacts: primary email, additional email, other client email, duplicate email conflict, identity-mapped
    const contactPrimaryId = uuidv4();
    const contactAdditionalId = uuidv4();
    const contactOtherClientId = uuidv4();
    const contactDup1Id = uuidv4();
    const contactDup2Id = uuidv4();
    const contactIdentityId = uuidv4();
    await tenantTable(fixture.tenantId, 'contacts').insert([
      {
        tenant: fixture.tenantId,
        contact_name_id: contactPrimaryId,
        client_id: fixture.clientAId,
        full_name: 'Alice Primary',
        email: 'Alice@Acme.com',
      },
      {
        tenant: fixture.tenantId,
        contact_name_id: contactAdditionalId,
        client_id: fixture.clientAId,
        full_name: 'Bob Alias',
        email: 'bob.primary@acme.com',
      },
      {
        tenant: fixture.tenantId,
        contact_name_id: contactOtherClientId,
        client_id: fixture.clientBId,
        full_name: 'Charlie Beta',
        email: 'charlie@beta.com',
      },
      {
        tenant: fixture.tenantId,
        contact_name_id: contactDup1Id,
        client_id: fixture.clientAId,
        full_name: 'Dup One',
        email: 'dup@acme.com',
      },
      {
        tenant: fixture.tenantId,
        contact_name_id: contactDup2Id,
        client_id: fixture.clientAId,
        full_name: 'Dup Two',
        email: 'DUP@acme.com',
      },
      {
        tenant: fixture.tenantId,
        contact_name_id: contactIdentityId,
        client_id: fixture.clientAId,
        full_name: 'Existing Identity Contact',
        email: 'ident@acme.com',
      },
    ]);
    await tenantTable(fixture.tenantId, 'contact_additional_email_addresses').insert({
      tenant: fixture.tenantId,
      contact_name_id: contactAdditionalId,
      email_address: 'Bob.Alias@Acme.com',
      canonical_type: 'work',
    });

    // Prior identity mappings for org-ident and c-ident
    const priorJobId = await createMigrationJob(fixture, 'prior-org-contact.amp');
    await tenantTable(fixture.tenantId, 'migration_identity_mappings').insert([
      {
        tenant: fixture.tenantId,
        namespace: NS,
        entity_type: 'organizations',
        source_record_id: 'src-org-ident',
        target_entity_type: 'client',
        target_entity_id: fixture.clientBId,
        migration_job_id: priorJobId,
      },
      {
        tenant: fixture.tenantId,
        namespace: NS,
        entity_type: 'contacts',
        source_record_id: 'src-c-ident',
        target_entity_type: 'contact',
        target_entity_id: contactIdentityId,
        migration_job_id: priorJobId,
      },
    ]);

    const rows: AmpPackageRows = {
      organizations: [
        {
          package_record_id: 'org-acme',
          source_record_id: 'src-org-acme',
          external_identifier_namespace: NS,
          name: 'ACME CORP',
        },
        {
          package_record_id: 'org-ident',
          source_record_id: 'src-org-ident',
          external_identifier_namespace: NS,
          name: 'Beta Renamed',
        },
        {
          package_record_id: 'org-conflict',
          source_record_id: 'src-org-conflict',
          external_identifier_namespace: NS,
          name: 'Duplicate Co',
        },
        {
          package_record_id: 'org-new',
          source_record_id: 'src-org-new',
          external_identifier_namespace: NS,
          name: 'Brand New Org',
        },
      ],
      locations: [
        {
          package_record_id: 'loc-match',
          source_record_id: 'src-loc-match',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: '  hq  office ',
          address_line1: '100 MAIN ST',
          city: 'austin',
          postal_code: '78701',
          country_code: 'us',
        },
        {
          package_record_id: 'loc-diff-addr',
          source_record_id: 'src-loc-diff-addr',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'HQ Office',
          address_line1: '999 Different Blvd',
          city: 'Austin',
          country_code: 'US',
        },
        {
          package_record_id: 'loc-conflict',
          source_record_id: 'src-loc-conflict',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Branch Office',
          address_line1: '200 Oak Ave',
          city: 'Austin',
          country_code: 'US',
        },
      ],
      contacts: [
        {
          package_record_id: 'c-primary',
          source_record_id: 'src-c-primary',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          first_name: 'Alice',
          last_name: 'Primary',
          email: 'alice@acme.com',
        },
        {
          package_record_id: 'c-additional',
          source_record_id: 'src-c-additional',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          first_name: 'Bob',
          last_name: 'Alias',
          email: 'bob.alias@acme.com',
        },
        {
          package_record_id: 'c-wrong-client',
          source_record_id: 'src-c-wrong-client',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          first_name: 'Charlie',
          last_name: 'WrongClient',
          email: 'charlie@beta.com',
        },
        {
          // Uses identity-mapped org-ident (clientB) propagation to match Charlie!
          package_record_id: 'c-via-ident-org',
          source_record_id: 'src-c-via-ident-org',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-ident',
          first_name: 'Charlie',
          last_name: 'Beta',
          email: 'CHARLIE@BETA.COM',
        },
        {
          package_record_id: 'c-conflict',
          source_record_id: 'src-c-conflict',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          first_name: 'Dup',
          last_name: 'Contact',
          email: 'Dup@Acme.com',
        },
        {
          package_record_id: 'c-ident',
          source_record_id: 'src-c-ident',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          first_name: 'Ident',
          last_name: 'Contact',
          email: 'ident@acme.com',
        },
        {
          // Single-sheet contact with carried client name in extension_json
          package_record_id: 'c-carried-name',
          source_record_id: 'src-c-carried-name',
          external_identifier_namespace: NS,
          first_name: 'Alice',
          last_name: 'Carried',
          email: 'ALICE@ACME.COM',
          extension_json: JSON.stringify({
            [AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY]: 'acme corp',
          }),
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(fixture, rows, {
      defaultClientId: fixture.clientBId,
    });

    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(preflight.state).toBe('blocked');
    expect(preflight.issues.filter((issue) => issue.code === 'RECONCILIATION_CONFLICT')).toHaveLength(3);

    const { byKey } = await stagedMap(fixture.tenantId, migrationJobId);

    // Organizations
    expect(byKey.get('organizations:org-acme')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'name',
      planned_target_entity_type: 'client',
      planned_target_entity_id: fixture.clientAId,
    });
    expect(byKey.get('organizations:org-ident')).toMatchObject({
      planned_outcome: 'skipped',
      planned_match_key: 'identity_mapping',
      planned_target_entity_type: 'client',
      planned_target_entity_id: fixture.clientBId,
    });
    expect(byKey.get('organizations:org-conflict')).toMatchObject({
      planned_outcome: 'conflict',
      planned_match_key: 'name',
      planned_target_entity_id: null,
    });
    expect(
      byKey.get('organizations:org-conflict').planned_conflict_candidates.map((c: any) => c.entityId)
    ).toEqual([dupClient1Id, dupClient2Id].sort());
    expect(byKey.get('organizations:org-new')).toMatchObject({
      planned_outcome: 'new',
      planned_match_key: null,
    });

    // Locations
    expect(byKey.get('locations:loc-match')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'name_and_address',
      planned_target_entity_type: 'client_location',
      planned_target_entity_id: locMatchId,
    });
    expect(byKey.get('locations:loc-diff-addr')).toMatchObject({
      planned_outcome: 'new',
      planned_match_key: null,
    });
    expect(byKey.get('locations:loc-conflict')).toMatchObject({
      planned_outcome: 'conflict',
      planned_match_key: 'name_and_address',
      planned_target_entity_id: null,
    });
    expect(
      byKey.get('locations:loc-conflict').planned_conflict_candidates.map((c: any) => c.entityId)
    ).toEqual([locConflict1Id, locConflict2Id].sort());

    // Contacts
    expect(byKey.get('contacts:c-primary')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'email',
      planned_target_entity_type: 'contact',
      planned_target_entity_id: contactPrimaryId,
    });
    expect(byKey.get('contacts:c-additional')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'email',
      planned_target_entity_type: 'contact',
      planned_target_entity_id: contactAdditionalId,
    });
    expect(byKey.get('contacts:c-wrong-client')).toMatchObject({
      planned_outcome: 'new',
      planned_match_key: null,
    });
    expect(byKey.get('contacts:c-via-ident-org')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'email',
      planned_target_entity_type: 'contact',
      planned_target_entity_id: contactOtherClientId,
    });
    expect(byKey.get('contacts:c-conflict')).toMatchObject({
      planned_outcome: 'conflict',
      planned_match_key: 'email',
      planned_target_entity_id: null,
    });
    expect(
      byKey.get('contacts:c-conflict').planned_conflict_candidates.map((c: any) => c.entityId)
    ).toEqual([contactDup1Id, contactDup2Id].sort());
    expect(byKey.get('contacts:c-ident')).toMatchObject({
      planned_outcome: 'skipped',
      planned_match_key: 'identity_mapping',
      planned_target_entity_type: 'contact',
      planned_target_entity_id: contactIdentityId,
    });
    expect(byKey.get('contacts:c-carried-name')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'email',
      planned_target_entity_type: 'contact',
      planned_target_entity_id: contactPrimaryId,
    });
  }, HOOK_TIMEOUT);

  it('moves product SKU matching onto reconciliation unchanged and transitions to identity-mapped skipped after apply', async () => {
    const fixture = await createFixture();
    const serviceTypeId = await seedProductCatalogSetup(fixture, 'USD');

    const existing = await db.transaction((trx) =>
      createProductCore(trx, fixture.tenantId, {
        service_name: 'Existing Router',
        custom_service_type_id: serviceTypeId,
        sku: 'SKU-EXIST-1',
        cost_currency: 'USD',
      })
    );

    const rows: AmpPackageRows = {
      products: [
        {
          package_record_id: 'p-exist',
          source_record_id: 'src-p-exist',
          external_identifier_namespace: NS,
          name: 'Existing Router Copy',
          sku: '  SKU-EXIST-1  ',
        },
        {
          package_record_id: 'p-new',
          source_record_id: 'src-p-new',
          external_identifier_namespace: NS,
          name: 'New Switch',
          sku: 'SKU-NEW-1',
          cost_minor: 5000,
          price_minor: 8000,
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(fixture, rows, {
      products: { serviceTypeId },
    });

    const firstPreflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(firstPreflight.state).toBe('ready');
    expect(firstPreflight.issues.map((i) => i.code)).toEqual(['PRODUCT_SKU_MATCHES_EXISTING']);
    expect(firstPreflight.issues[0].sampleRecordIds).toEqual(['p-exist']);
    expect(firstPreflight.plan).toEqual([
      {
        entityType: 'products',
        stagedCount: 2,
        toCreate: 1,
        matched: 0,
        toSkipIdentityMapped: 1,
        conflicts: 0,
        blocked: 0,
      },
    ]);

    const firstRows = (await stagedMap(fixture.tenantId, migrationJobId)).byKey;
    expect(firstRows.get('products:p-exist')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'sku',
      planned_target_entity_type: 'product',
      planned_target_entity_id: existing.serviceId,
    });
    expect(firstRows.get('products:p-new')).toMatchObject({
      planned_outcome: 'new',
      planned_match_key: null,
      planned_target_entity_id: null,
    });

    const applyResult = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(applyResult).toEqual({ cancelled: false, created: 1, skipped: 1, failed: 0 });

    // Re-preflight after apply: both products are now identity-mapped -> skipped, no warning, no double count
    const secondPreflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(secondPreflight.state).toBe('ready');
    expect(secondPreflight.issues).toEqual([]);
    expect(secondPreflight.plan).toEqual([
      {
        entityType: 'products',
        stagedCount: 2,
        toCreate: 0,
        matched: 0,
        toSkipIdentityMapped: 2,
        conflicts: 0,
        blocked: 0,
      },
    ]);

    const secondRows = (await stagedMap(fixture.tenantId, migrationJobId)).byKey;
    expect(secondRows.get('products:p-exist')).toMatchObject({
      planned_outcome: 'skipped',
      planned_match_key: 'identity_mapping',
      planned_target_entity_type: 'product',
      planned_target_entity_id: existing.serviceId,
    });
    expect(secondRows.get('products:p-new')).toMatchObject({
      planned_outcome: 'skipped',
      planned_match_key: 'identity_mapping',
      planned_target_entity_type: 'product',
    });

    const jobAfterSecond = await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .first('planned_outcome_counts');
    expect(jobAfterSecond.planned_outcome_counts).toEqual({
      matched: 0,
      new: 0,
      skipped: 2,
      conflict: 0,
      byEntity: {
        products: { matched: 0, new: 0, skipped: 2, conflict: 0 },
      },
    });
  }, HOOK_TIMEOUT);

  it('overwrites planned outcomes cleanly on re-preflight and clears planned_outcome_counts on re-stage', async () => {
    const fixture = await createFixture();
    const rows: AmpPackageRows = {
      assets: [
        {
          package_record_id: 'a-1',
          source_record_id: 'src-a-1',
          external_identifier_namespace: NS,
          name: 'Laptop One',
          asset_type_name: 'Workstation',
          serial_number: 'SN-DYNAMIC-1',
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(fixture, rows, {
      defaultClientId: fixture.clientAId,
      assets: { assetTypeMapping: { Workstation: 'workstation' } },
    });

    // Run 1: no existing asset -> new
    await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect((await stagedMap(fixture.tenantId, migrationJobId)).byKey.get('assets:a-1')).toMatchObject({
      planned_outcome: 'new',
      planned_match_key: null,
      planned_target_entity_id: null,
    });

    // Seed matching asset -> Run 2: matched
    const asset1Id = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Dynamic Asset 1',
      assetTag: 'AST-DYN-1',
      serialNumber: 'SN-DYNAMIC-1',
    });
    await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect((await stagedMap(fixture.tenantId, migrationJobId)).byKey.get('assets:a-1')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'serial',
      planned_target_entity_id: asset1Id,
      planned_conflict_candidates: [],
    });

    // Seed second asset with same serial -> Run 3: conflict
    const asset2Id = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Dynamic Asset 2',
      assetTag: 'AST-DYN-2',
      serialNumber: 'sn-dynamic-1',
    });
    await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    const conflictRow = (await stagedMap(fixture.tenantId, migrationJobId)).byKey.get('assets:a-1');
    expect(conflictRow).toMatchObject({
      planned_outcome: 'conflict',
      planned_match_key: 'serial',
      planned_target_entity_id: null,
    });
    expect(conflictRow.planned_conflict_candidates.map((c: any) => c.entityId)).toEqual(
      [asset1Id, asset2Id].sort()
    );

    // Re-staging must clear stale planned_outcome_counts on migration_jobs
    await stageAndConfigure(
      fixture,
      rows,
      {
        defaultClientId: fixture.clientAId,
        assets: { assetTypeMapping: { Workstation: 'workstation' } },
      },
      { existingJobId: migrationJobId }
    );
    const jobAfterRestage = await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .first('planned_outcome_counts');
    expect(jobAfterRestage.planned_outcome_counts).toBeNull();
  }, HOOK_TIMEOUT);

  it('supports direct resolveAssetMatch DB lookups including S44 subset keys and enforces tenant isolation', async () => {
    const tenantA = await createFixture('tenantA');
    const tenantB = await createFixture('tenantB');

    const assetA1Id = await seedAsset(tenantA.tenantId, tenantA.clientAId, {
      name: 'Shared Device Name',
      assetTag: 'TAG-SHARED-1',
      serialNumber: 'SN-S44-1',
      attributes: { mac_address: 'AA:11:22:33:44:55', hostname: 'host-s44.local' },
    });
    const assetA2Id = await seedAsset(tenantA.tenantId, tenantA.clientAId, {
      name: 'Second Device',
      assetTag: 'TAG-S44-2',
      serialNumber: 'SN-S44-DUP',
    });
    const assetA3Id = await seedAsset(tenantA.tenantId, tenantA.clientAId, {
      name: 'Third Device',
      assetTag: 'TAG-S44-3',
      serialNumber: 'sn-s44-dup',
    });

    // Seed identical records in tenantB — must NEVER match or conflict in tenantA!
    await seedAsset(tenantB.tenantId, tenantB.clientAId, {
      name: 'Shared Device Name',
      assetTag: 'TAG-SHARED-1',
      serialNumber: 'SN-S44-1',
      attributes: { mac_address: 'AA:11:22:33:44:55', hostname: 'host-s44.local' },
    });
    await tenantTable(tenantB.tenantId, 'contacts').insert({
      tenant: tenantB.tenantId,
      contact_name_id: uuidv4(),
      client_id: tenantB.clientAId,
      full_name: 'Cross Tenant Contact',
      email: 'cross@acme.com',
    });

    // S44 contract: ['serial', 'asset_tag'] matches serial, falls back to asset_tag, ignores MAC/hostname
    await expect(
      resolveAssetMatch(
        db,
        tenantA.tenantId,
        { serialNumber: '  sn-s44-1 ', assetTag: 'TAG-S44-2' },
        { keys: ['serial', 'asset_tag'] }
      )
    ).resolves.toMatchObject({
      outcome: 'matched',
      matchKey: 'serial',
      assetId: assetA1Id,
    });

    await expect(
      resolveAssetMatch(
        db,
        tenantA.tenantId,
        { serialNumber: 'SN-MISSING', assetTag: '  tag-shared-1  ' },
        { keys: ['serial', 'asset_tag'] }
      )
    ).resolves.toMatchObject({
      outcome: 'matched',
      matchKey: 'asset_tag',
      assetId: assetA1Id,
    });

    await expect(
      resolveAssetMatch(
        db,
        tenantA.tenantId,
        {
          clientId: tenantA.clientAId,
          macAddresses: 'aa-11-22-33-44-55',
          hostname: 'host-s44.local',
          name: 'Shared Device Name',
        },
        { keys: ['serial', 'asset_tag'] }
      )
    ).resolves.toEqual({
      outcome: 'new',
      matchKey: null,
      assetId: null,
      candidates: [],
    });

    // Conflict on serial must NOT fall through to unique asset_tag
    const conflict = await resolveAssetMatch(
      db,
      tenantA.tenantId,
      { serialNumber: 'SN-S44-DUP', assetTag: 'TAG-S44-2' },
      { keys: ['serial', 'asset_tag'] }
    );
    expect(conflict.outcome).toBe('conflict');
    expect(conflict.matchKey).toBe('serial');
    expect(conflict.assetId).toBeNull();
    expect(conflict.candidates.map((c) => c.entityId)).toEqual([assetA2Id, assetA3Id].sort());

    // Default keys resolve MAC and hostname_or_name directly via DB
    await expect(
      resolveAssetMatch(db, tenantA.tenantId, { macAddresses: 'aa11.2233.4455' })
    ).resolves.toMatchObject({
      outcome: 'matched',
      matchKey: 'mac',
      assetId: assetA1Id,
    });
    await expect(
      resolveAssetMatch(db, tenantA.tenantId, {
        clientId: tenantA.clientAId,
        hostname: 'HOST-S44.LOCAL.',
      })
    ).resolves.toMatchObject({
      outcome: 'matched',
      matchKey: 'hostname_or_name',
      assetId: assetA1Id,
    });

    // Tenant isolation in MigrationPlanner: tenantB's contact and asset never match inside tenantA
    const tenantOnlyJobId = await stageAndConfigure(
      tenantA,
      {
        organizations: [
          {
            package_record_id: 'org-1',
            source_record_id: 'src-org-1',
            external_identifier_namespace: NS,
            name: 'Acme Corp',
          },
        ],
        contacts: [
          {
            package_record_id: 'c-cross',
            source_record_id: 'src-c-cross',
            external_identifier_namespace: NS,
            organization_package_record_id: 'org-1',
            first_name: 'Cross',
            last_name: 'Tenant',
            email: 'cross@acme.com',
          },
        ],
        assets: [
          {
            package_record_id: 'a-isolated',
            source_record_id: 'src-a-isolated',
            external_identifier_namespace: NS,
            organization_package_record_id: 'org-1',
            name: 'Shared Device Name',
            asset_type_name: 'Workstation',
            serial_number: 'SN-S44-1',
          },
        ],
      },
      {
        assets: { assetTypeMapping: { Workstation: 'workstation' } },
      }
    );

    await new MigrationPlanner(db, tenantA.tenantId).preflight(tenantOnlyJobId);
    const { byKey } = await stagedMap(tenantA.tenantId, tenantOnlyJobId);
    // Cross-tenant contact in tenantB does NOT match in tenantA
    expect(byKey.get('contacts:c-cross')).toMatchObject({
      planned_outcome: 'new',
      planned_match_key: null,
    });
    // Asset in tenantA matches ONLY tenantA's assetA1Id (NOT a conflict with tenantB's identical serial!)
    expect(byKey.get('assets:a-isolated')).toMatchObject({
      planned_outcome: 'matched',
      planned_match_key: 'serial',
      planned_target_entity_id: assetA1Id,
    });
  }, HOOK_TIMEOUT);
});
