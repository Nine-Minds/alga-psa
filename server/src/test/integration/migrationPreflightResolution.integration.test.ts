import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { tenantDb, withTransaction } from '@alga-psa/db';
import { createProductCore } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { buildSamplePackage } from '@alga-psa/migration-sdk';
import type { AmpPackageRows } from '@alga-psa/migration-spec';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { DB_SETUP_HOOK_TIMEOUT_MS } from '../../../test-utils/dbSetupHookTimeout';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { MigrationStager } from '../../lib/migrations/MigrationStager';
import { MigrationPlanner } from '../../lib/migrations/MigrationPlanner';
import { MigrationDomainApplier } from '../../lib/migrations/appliers/MigrationDomainApplier';
import {
  loadMigrationPreflightRecords,
  saveMigrationConflictResolution,
  saveMigrationRecordImporterWinsFields,
} from '../../lib/migrations/migrationPreflightService';
import type { MigrationJobConfiguration } from '../../lib/migrations/types';

const HOOK_TIMEOUT = DB_SETUP_HOOK_TIMEOUT_MS;
const NS = 'snipeit:s9-preview-test';
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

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
  return tenantDb(db, '__test_tenant_fixture__').unscoped(
    'tenants',
    'test fixture creates and removes tenant rows'
  );
}

function schemaTable(table: string) {
  return tenantDb(db, '__test_schema__').unscoped(
    table,
    'columnInfo reads schema metadata, not tenant rows'
  );
}

async function cleanupTenant(tenantId: string): Promise<void> {
  await tenantTable(tenantId, 'migration_identity_mappings').del();
  await tenantTable(tenantId, 'migration_jobs').del();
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
  await tenantTable(tenantId, 'documents').del();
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
  await tenantTable(tenantId, 'next_number').del();
  await tenantTable(tenantId, 'user_roles').del();
  await tenantTable(tenantId, 'role_permissions').del();
  await tenantTable(tenantId, 'permissions').del();
  await tenantTable(tenantId, 'roles').del();
  await tenantTable(tenantId, 'users').del();
  await tenantRows().where({ tenant: tenantId }).del();
}

async function createFixture(label = 's9'): Promise<Fixture> {
  const tenantId = uuidv4();
  const ownerUserId = uuidv4();
  const clientAId = uuidv4();
  const clientBId = uuidv4();

  tenantsToCleanup.add(tenantId);

  await tenantRows().insert({
    tenant: tenantId,
    ...(hasColumn(tenantColumns, 'company_name')
      ? { company_name: `Preflight ${label} ${tenantId.slice(0, 8)}` }
      : { client_name: `Preflight ${label} ${tenantId.slice(0, 8)}` }),
    email: `s9-${label}-${tenantId.slice(0, 8)}@example.com`,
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

  await tenantTable(tenantId, 'asset_statuses').insert([
    {
      tenant: tenantId,
      slug: 'active',
      label: 'Active',
      kind: 'deployable',
      display_order: 1,
      is_active: true,
      is_builtin: true,
    },
  ]);

  for (const [id, name] of [
    [clientAId, 'Acme Corp'],
    [clientBId, 'Beta LLC'],
  ] as const) {
    await tenantTable(tenantId, 'clients').insert({
      tenant: tenantId,
      client_id: id,
      client_name: name,
      properties: JSON.stringify({}),
      ...(hasColumn(clientColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn(clientColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
  }

  return { tenantId, ownerUserId, clientAId, clientBId };
}

async function stageAndConfigure(
  fixture: Fixture,
  rows: AmpPackageRows,
  configuration: MigrationJobConfiguration
): Promise<string> {
  const migrationJobId = uuidv4();
  await tenantTable(fixture.tenantId, 'migration_jobs').insert({
    tenant: fixture.tenantId,
    migration_job_id: migrationJobId,
    owner_user_id: fixture.ownerUserId,
    source_file_name: 's9-preview.amp',
    package_sha256: 'test',
    state: 'inspecting',
  });

  const pkgPath = path.join(packageDir, `pkg-${uuidv4()}.amp`);
  buildSamplePackage(
    pkgPath,
    {
      package_id: `pkg-${uuidv4()}`,
      source_system: 'snipeit',
    },
    rows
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
    serialNumber?: string | null;
    manufacturer?: string | null;
    model?: string | null;
    rmmProvider?: string | null;
    rmmDeviceId?: string | null;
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
    asset_type: 'workstation',
    status: 'active',
    serial_number: input.serialNumber ?? null,
    manufacturer: input.manufacturer ?? null,
    model: input.model ?? null,
    rmm_provider: input.rmmProvider ?? null,
    rmm_device_id: input.rmmDeviceId ?? null,
    attributes: JSON.stringify({}),
  });
  return assetId;
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  process.env.APP_ENV = process.env.APP_ENV || 'test';
  db = await createTestDbConnection({ runSeeds: false });
  packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-s9-test-'));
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

describe('Migration preflight preview, conflict resolution & importer-wins (S9 / F104)', () => {
  it('blocks a draft when its organization is skipped, but accepts a match or ledger target', async () => {
    const fixture = await createFixture('contract');
    const { tenantId, clientAId } = fixture;
    await tenantTable(tenantId, 'clients').insert({ tenant: tenantId, client_id: uuidv4(), client_name: 'ACME CORP' });
    const identity = { external_identifier_namespace: NS };
    const job = await stageAndConfigure(fixture, {
      organizations: [{ ...identity, package_record_id: 'org', source_record_id: 'o1', name: 'Acme Corp' }],
      contracts: [{ ...identity, package_record_id: 'draft', source_record_id: 'c1', name: 'Support',
        organization_package_record_id: 'org' }],
    }, { defaultClientId: fixture.clientBId });
    const planner = new MigrationPlanner(db, tenantId);
    expect((await planner.preflight(job)).state).toBe('blocked');
    const page = await loadMigrationPreflightRecords(db, tenantId, job, { outcome: 'conflict' });
    const id = page.records[0].migrationStagedRecordId;
    const skipped = await saveMigrationConflictResolution(db, tenantId, job, id, { action: 'skip' });
    expect(skipped.state).toBe('blocked');
    expect(skipped.plan).toContainEqual(expect.objectContaining({ entityType: 'contracts', toCreate: 0, blocked: 1 }));
    expect(skipped.issues).toContainEqual(expect.objectContaining({
      code: 'CONTRACT_OWNER_UNAVAILABLE', severity: 'blocking', sampleRecordIds: ['draft'],
    }));
    expect(skipped.issues.map(issue => issue.code)).not.toContain('CONTRACTS_IMPORTED_AS_DRAFTS');

    const matched = await saveMigrationConflictResolution(db, tenantId, job, id,
      { action: 'match', targetEntityType: 'client', targetEntityId: clientAId });
    expect(matched.state).toBe('ready');
    expect(matched.plan).toContainEqual(expect.objectContaining({ entityType: 'contracts', toCreate: 1 }));
    await tenantTable(tenantId, 'migration_identity_mappings').insert({
      tenant: tenantId, namespace: NS, entity_type: 'organizations', source_record_id: 'o1',
      target_entity_type: 'client', target_entity_id: clientAId, migration_job_id: job,
    });
    const replay = await planner.preflight(job);
    expect(replay.state).toBe('ready');
    expect(replay.plan).toContainEqual(expect.objectContaining({ entityType: 'organizations', toSkipIdentityMapped: 1 }));
    expect(replay.plan).toContainEqual(expect.objectContaining({ entityType: 'contracts', toCreate: 1 }));
  }, HOOK_TIMEOUT);

  it('hydrates grouped preview records without raw UUIDs, persists resolutions and importer-wins across re-preflight, and applies cleanly', async () => {
    const fixture = await createFixture('full-flow');

    // Seed location and contact so field-diff display hydration exercises UUID -> display name resolution.
    const existingLocationId = uuidv4();
    await tenantTable(fixture.tenantId, 'client_locations').insert({
      tenant: fixture.tenantId,
      location_id: existingLocationId,
      client_id: fixture.clientAId,
      location_name: 'Seattle HQ',
      address_line1: '100 Pine St',
      city: 'Seattle',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
    });

    const existingContactId = uuidv4();
    await tenantTable(fixture.tenantId, 'contacts').insert({
      tenant: fixture.tenantId,
      contact_name_id: existingContactId,
      client_id: fixture.clientAId,
      full_name: 'Alice Admin',
      email: 'alice@acme.com',
      contact_kind: 'person',
    });

    // Matched RMM asset (unique serial)
    const matchedRmmAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'RMM-HOST-01',
      assetTag: 'OLD-RMM-1',
      serialNumber: 'SN-MATCH-1',
      manufacturer: 'Dell Inc.',
      model: 'Latitude 7440',
      rmmProvider: 'ninjarmm',
      rmmDeviceId: 'ninja-1',
    });

    // Competing assets sharing serial SN-DUP-SERIAL -> serial conflict
    const dupSerialAsset1 = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'RMM Dup Laptop A',
      assetTag: 'AST-DUP-A',
      serialNumber: 'SN-DUP-SERIAL',
      rmmProvider: 'datto',
      rmmDeviceId: 'datto-a',
    });
    const dupSerialAsset2 = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'RMM Dup Laptop B',
      assetTag: 'AST-DUP-B',
      serialNumber: 'SN-DUP-SERIAL',
    });

    // Existing asset owning tag COLLIDE-TAG + another asset matched by serial SN-DIFFERENT-DEVICE
    // -> external asset_tag conflict when staged asset matches by serial yet supplies COLLIDE-TAG
    const tagOwnerAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Existing Tag Owner',
      assetTag: 'COLLIDE-TAG',
      serialNumber: 'SN-TAG-OWNER',
      managedTag: true,
    });
    await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Other Existing Laptop',
      assetTag: 'OTHER-TAG-1',
      serialNumber: 'SN-DIFFERENT-DEVICE',
      managedTag: true,
    });

    // Already-migrated asset -> identity_mapping skip
    const alreadyMigratedAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Previously Imported Server',
      assetTag: 'IMP-PREV-1',
      serialNumber: 'SN-PREV-1',
    });
    const priorJobId = uuidv4();
    await tenantTable(fixture.tenantId, 'migration_jobs').insert({
      tenant: fixture.tenantId,
      migration_job_id: priorJobId,
      owner_user_id: fixture.ownerUserId,
      source_file_name: 'prior.amp',
      package_sha256: 'prior',
      state: 'completed',
    });
    await tenantTable(fixture.tenantId, 'migration_identity_mappings').insert({
      tenant: fixture.tenantId,
      namespace: NS,
      entity_type: 'assets',
      source_record_id: 'src-a-skip',
      target_entity_type: 'asset',
      target_entity_id: alreadyMigratedAssetId,
      migration_job_id: priorJobId,
    });

    const rows: AmpPackageRows = {
      organizations: [
        {
          package_record_id: 'org-acme',
          source_record_id: 'src-org-acme',
          external_identifier_namespace: NS,
          name: 'Acme Corp',
        },
      ],
      locations: [
        {
          package_record_id: 'loc-hq',
          source_record_id: 'src-loc-hq',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Seattle HQ',
          address_line1: '100 Pine St',
          city: 'Seattle',
          country_code: 'US',
        },
      ],
      contacts: [
        {
          package_record_id: 'c-alice',
          source_record_id: 'src-c-alice',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          first_name: 'Alice',
          last_name: 'Admin',
          email: 'alice@acme.com',
        },
      ],
      assets: [
        {
          package_record_id: 'a-matched',
          source_record_id: 'src-a-matched',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          location_package_record_id: 'loc-hq',
          assignee_package_record_id: 'c-alice',
          name: 'Snipe-IT Preferred Name',
          asset_type_name: 'Workstation',
          asset_tag: 'SNIPE-1001',
          serial_number: 'SN-MATCH-1',
          manufacturer: 'Dell',
          model: 'Lat 7440',
        },
        {
          package_record_id: 'a-conflict-serial',
          source_record_id: 'src-a-conflict-serial',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Snipe-IT Serial Conflict',
          asset_type_name: 'Workstation',
          asset_tag: 'SNIPE-CONFLICT-1',
          serial_number: 'SN-DUP-SERIAL',
        },
        {
          package_record_id: 'a-conflict-tag-create-new',
          source_record_id: 'src-a-conflict-tag-new',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Snipe-IT Tag Collision New',
          asset_type_name: 'Workstation',
          asset_tag: 'COLLIDE-TAG',
          serial_number: 'SN-DIFFERENT-DEVICE',
        },
        {
          package_record_id: 'a-conflict-skip',
          source_record_id: 'src-a-conflict-skip',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Snipe-IT Duplicate To Skip',
          asset_type_name: 'Workstation',
          serial_number: 'SN-DUP-SERIAL',
        },
        {
          package_record_id: 'a-new',
          source_record_id: 'src-a-new',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Fresh New Laptop',
          asset_type_name: 'Workstation',
          asset_tag: 'SNIPE-NEW-1',
          serial_number: 'SN-BRAND-NEW',
        },
        {
          package_record_id: 'a-skip',
          source_record_id: 'src-a-skip',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Previously Imported Server',
          asset_type_name: 'Workstation',
          serial_number: 'SN-PREV-1',
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(fixture, rows, {
      assets: { assetTypeMapping: { Workstation: 'workstation' } },
    });

    const planner = new MigrationPlanner(db, fixture.tenantId);
    const initialPreflight = await planner.preflight(migrationJobId);
    expect(initialPreflight.state).toBe('blocked');

    // 1. Load grouped preflight records & verify display-name hydration (no raw UUIDs!)
    const conflictPage = await loadMigrationPreflightRecords(db, fixture.tenantId, migrationJobId, {
      outcome: 'conflict',
    });
    expect(conflictPage.jobOutcomeCounts.conflict).toBe(3);
    expect(conflictPage.records).toHaveLength(3);

    const serialConflictRec = conflictPage.records.find(
      (r) => r.packageRecordId === 'a-conflict-serial'
    )!;
    expect(serialConflictRec.plannedMatchKey).toBe('serial');
    expect(serialConflictRec.conflictCandidates).toHaveLength(2);
    expect(serialConflictRec.conflictCandidates.map((c) => c.displayName).sort()).toEqual([
      'RMM Dup Laptop A',
      'RMM Dup Laptop B',
    ]);
    expect(serialConflictRec.conflictCandidates.every((c) => c.selectable)).toBe(true);
    for (const candidate of serialConflictRec.conflictCandidates) {
      expect(candidate.displayName).not.toMatch(UUID_PATTERN);
      if (candidate.subtitle) expect(candidate.subtitle).not.toMatch(UUID_PATTERN);
    }

    const matchedPage = await loadMigrationPreflightRecords(db, fixture.tenantId, migrationJobId, {
      outcome: 'matched',
      entityType: 'assets',
    });
    expect(matchedPage.records).toHaveLength(1);
    const matchedRec = matchedPage.records[0];
    expect(matchedRec.targetDisplayName).toBe('RMM-HOST-01');
    expect(matchedRec.targetSubtitle).toContain('Acme Corp');
    expect(matchedRec.targetDisplayName).not.toMatch(UUID_PATTERN);

    // Location & contact references inside fieldDifferences are hydrated to display names, never UUIDs.
    const locDiff = matchedRec.fieldDifferences.find((d) => d.field === 'location_id')!;
    expect(locDiff.incomingValue).toBe(existingLocationId);
    expect(locDiff.incomingDisplayValue).toBe('Seattle HQ');
    expect(locDiff.incomingDisplayValue).not.toMatch(UUID_PATTERN);

    const contactDiff = matchedRec.fieldDifferences.find((d) => d.field === 'contact_name_id')!;
    expect(contactDiff.incomingValue).toBe(existingContactId);
    expect(contactDiff.incomingDisplayValue).toBe('Alice Admin');
    expect(contactDiff.incomingDisplayValue).not.toMatch(UUID_PATTERN);

    const nameDiff = matchedRec.fieldDifferences.find((d) => d.field === 'name')!;
    expect(nameDiff.ownership).toBe('rmm_owned');
    expect(nameDiff.resolution).toBe('keep_existing');

    // 2. Toggle importer-wins for `name` on matched record and verify immediate update.
    const overrideRes = await saveMigrationRecordImporterWinsFields(
      db,
      fixture.tenantId,
      migrationJobId,
      matchedRec.migrationStagedRecordId,
      ['name']
    );
    expect(overrideRes.importerWinsFields).toEqual(['name']);
    expect(overrideRes.fieldDifferences.find((d) => d.field === 'name')?.resolution).toBe(
      'apply_incoming'
    );
    expect(overrideRes.fieldDifferences.find((d) => d.field === 'manufacturer')?.resolution).toBe(
      'keep_existing'
    );

    // 3. Resolve conflict 1 via `match` -> still blocked (2 remaining)
    const afterMatch = await saveMigrationConflictResolution(
      db,
      fixture.tenantId,
      migrationJobId,
      serialConflictRec.migrationStagedRecordId,
      { action: 'match', targetEntityType: 'asset', targetEntityId: dupSerialAsset1 }
    );
    expect(afterMatch.state).toBe('blocked');

    // 4. Resolve conflict 2 (asset_tag collision) via `create_new` -> still blocked (1 remaining)
    const tagConflictRec = conflictPage.records.find(
      (r) => r.packageRecordId === 'a-conflict-tag-create-new'
    )!;
    const afterCreateNew = await saveMigrationConflictResolution(
      db,
      fixture.tenantId,
      migrationJobId,
      tagConflictRec.migrationStagedRecordId,
      { action: 'create_new' }
    );
    expect(afterCreateNew.state).toBe('blocked');

    // 5. Resolve conflict 3 via `skip` -> ZERO conflicts remain -> transitions to `ready`!
    const skipConflictRec = conflictPage.records.find(
      (r) => r.packageRecordId === 'a-conflict-skip'
    )!;
    const afterSkip = await saveMigrationConflictResolution(
      db,
      fixture.tenantId,
      migrationJobId,
      skipConflictRec.migrationStagedRecordId,
      { action: 'skip' }
    );
    expect(afterSkip.state).toBe('ready');

    // Verify reset (clearing a resolution) flips back to `blocked`, then re-resolve as `skip`.
    const afterReset = await saveMigrationConflictResolution(
      db,
      fixture.tenantId,
      migrationJobId,
      skipConflictRec.migrationStagedRecordId,
      null
    );
    expect(afterReset.state).toBe('blocked');
    const reResolved = await saveMigrationConflictResolution(
      db,
      fixture.tenantId,
      migrationJobId,
      skipConflictRec.migrationStagedRecordId,
      { action: 'skip' }
    );
    expect(reResolved.state).toBe('ready');

    // 6. Simulate migrationJobHandler's apply-time re-preflight: resolutions & importer_wins MUST survive!
    const applyingPreflight = await planner.preflight(migrationJobId, { applying: true });
    expect(applyingPreflight.state).toBe('ready');
    expect(applyingPreflight.issues.filter((i) => i.severity === 'blocking')).toHaveLength(0);

    const postRePreflightMatched = await loadMigrationPreflightRecords(
      db,
      fixture.tenantId,
      migrationJobId,
      { outcome: 'matched', entityType: 'assets' }
    );
    expect(postRePreflightMatched.records).toHaveLength(2);
    const recheckedMatched = postRePreflightMatched.records.find(
      (r) => r.packageRecordId === 'a-matched'
    )!;
    expect(recheckedMatched.importerWinsFields).toEqual(['name']);
    expect(recheckedMatched.fieldDifferences.find((d) => d.field === 'name')?.resolution).toBe(
      'apply_incoming'
    );

    // 7. Apply the job and verify every outcome!
    const applyResult = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(applyResult.failed).toBe(0);
    expect(applyResult.cancelled).toBe(false);

    // Matched RMM asset: `name` overwritten (importer_wins), `manufacturer` kept (RMM-owned)
    const enrichedRmm = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_id: matchedRmmAssetId })
      .first();
    expect(enrichedRmm.name).toBe('Snipe-IT Preferred Name');
    expect(enrichedRmm.manufacturer).toBe('Dell Inc.');
    expect(enrichedRmm.asset_tag).toBe('SNIPE-1001');

    // Conflict 1 resolved as `match` to dupSerialAsset1 -> enriched dupSerialAsset1, untouched dupSerialAsset2
    const resolvedDup1 = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_id: dupSerialAsset1 })
      .first();
    expect(resolvedDup1.asset_tag).toBe('SNIPE-CONFLICT-1');
    const untouchedDup2 = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_id: dupSerialAsset2 })
      .first();
    expect(untouchedDup2.asset_tag).toBe('AST-DUP-B');

    // Conflict 2 (asset_tag collision) resolved as `create_new` -> created with fresh tenant tag (not COLLIDE-TAG)
    const createdFromTagConflict = await tenantTable(fixture.tenantId, 'assets')
      .where({ name: 'Snipe-IT Tag Collision New' })
      .first();
    expect(createdFromTagConflict).toBeDefined();
    expect(createdFromTagConflict.asset_tag).not.toBe('COLLIDE-TAG');
    // Original tag owner kept COLLIDE-TAG untouched
    const origTagOwner = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_id: tagOwnerAssetId })
      .first();
    expect(origTagOwner.asset_tag).toBe('COLLIDE-TAG');

    // Outcome recorded warning about fresh tag allocation
    const tagConflictOutcome = await tenantTable(fixture.tenantId, 'migration_record_outcomes')
      .where({ migration_staged_record_id: tagConflictRec.migrationStagedRecordId })
      .first();
    expect(tagConflictOutcome.action).toBe('created');
    expect(JSON.stringify(tagConflictOutcome.warnings)).toContain('fresh tenant asset tag');

    // Conflict 3 resolved as `skip` -> recorded as skipped, no new asset created
    const skipOutcome = await tenantTable(fixture.tenantId, 'migration_record_outcomes')
      .where({ migration_staged_record_id: skipConflictRec.migrationStagedRecordId })
      .first();
    expect(skipOutcome.action).toBe('skipped');
  }, HOOK_TIMEOUT);

  it('fails fast back to conflict when a matched target is deleted before re-preflight, and guards wrong-owner asset_tag match', async () => {
    const fixture = await createFixture('edge-cases');

    const assetA = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Tag Owner Alpha',
      assetTag: 'TAG-OWNED',
      serialNumber: 'SN-A',
      managedTag: true,
    });
    const assetB = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Other Device Beta',
      assetTag: 'TAG-OTHER',
      serialNumber: 'SN-B',
      managedTag: true,
    });

    const rows: AmpPackageRows = {
      organizations: [
        {
          package_record_id: 'org-acme',
          source_record_id: 'src-org-acme',
          external_identifier_namespace: NS,
          name: 'Acme Corp',
        },
      ],
      assets: [
        {
          package_record_id: 'a-tag-conflict',
          source_record_id: 'src-a-tag-conflict',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Incoming Asset',
          asset_type_name: 'Workstation',
          asset_tag: 'TAG-OWNED',
          serial_number: 'SN-B',
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(fixture, rows, {
      assets: { assetTypeMapping: { Workstation: 'workstation' } },
    });

    const planner = new MigrationPlanner(db, fixture.tenantId);
    expect((await planner.preflight(migrationJobId)).state).toBe('blocked');

    const conflicts = await loadMigrationPreflightRecords(db, fixture.tenantId, migrationJobId, {
      outcome: 'conflict',
    });
    const stagedId = conflicts.records[0].migrationStagedRecordId;

    // Matching to assetB (which does NOT own TAG-OWNED) keeps the tag collision surfaced as blocked.
    const wrongOwnerResult = await saveMigrationConflictResolution(
      db,
      fixture.tenantId,
      migrationJobId,
      stagedId,
      { action: 'match', targetEntityType: 'asset', targetEntityId: assetB }
    );
    expect(wrongOwnerResult.state).toBe('blocked');

    // Matching to assetA (which OWNS TAG-OWNED) clears the collision cleanly!
    const rightOwnerResult = await saveMigrationConflictResolution(
      db,
      fixture.tenantId,
      migrationJobId,
      stagedId,
      { action: 'match', targetEntityType: 'asset', targetEntityId: assetA }
    );
    expect(rightOwnerResult.state).toBe('ready');

    // Deleting assetA before apply-time re-preflight fails fast back to `blocked`/`conflict`.
    await tenantTable(fixture.tenantId, 'assets').where({ asset_id: assetA }).del();
    await tenantTable(fixture.tenantId, 'asset_tag_claims').where({ owner_id: assetA }).del();

    const afterDeletePreflight = await planner.preflight(migrationJobId, { applying: true });
    expect(afterDeletePreflight.state).toBe('blocked');
  }, HOOK_TIMEOUT);

  it('honours operator match and create_new resolutions in ProductMigrationApplier and rejects edits on non-editable jobs', async () => {
    const fixture = await createFixture('products');

    await tenantTable(fixture.tenantId, 'default_billing_settings').insert({
      tenant: fixture.tenantId,
      default_currency_code: 'USD',
    });

    const serviceTypeId = uuidv4();
    await tenantTable(fixture.tenantId, 'service_types').insert({
      tenant: fixture.tenantId,
      id: serviceTypeId,
      name: 'Hardware',
      is_active: true,
    });

    const prod1 = await withTransaction(db, (trx) =>
      createProductCore(trx, fixture.tenantId, {
        service_name: 'Dock Model A',
        custom_service_type_id: serviceTypeId,
        sku: 'DUP-SKU-1',
        cost: 10000,
        cost_currency: 'USD',
      })
    );
    // Legacy/padded SKU in Postgres satisfies service_catalog_product_sku_unique while trimming to the same SKU.
    const prod2Id = uuidv4();
    await tenantTable(fixture.tenantId, 'service_catalog').insert({
      tenant: fixture.tenantId,
      service_id: prod2Id,
      service_name: 'Dock Model B',
      custom_service_type_id: serviceTypeId,
      item_kind: 'product',
      billing_method: 'fixed',
      sku: ' DUP-SKU-1 ',
      cost: 12000,
      cost_currency: 'USD',
      is_active: true,
    });
    const prod2 = { serviceId: prod2Id };

    const rows: AmpPackageRows = {
      products: [
        {
          package_record_id: 'p-match',
          source_record_id: 'src-p-match',
          external_identifier_namespace: NS,
          name: 'Imported Dock Match',
          sku: 'DUP-SKU-1',
          cost_minor: 11000,
          cost_currency: 'USD',
        },
        {
          package_record_id: 'p-new',
          source_record_id: 'src-p-new',
          external_identifier_namespace: NS,
          name: 'Imported Dock New',
          sku: 'DUP-SKU-1',
          cost_minor: 15000,
          cost_currency: 'USD',
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(fixture, rows, {
      products: { serviceTypeId },
    });

    const planner = new MigrationPlanner(db, fixture.tenantId);
    expect((await planner.preflight(migrationJobId)).state).toBe('blocked');

    const conflicts = await loadMigrationPreflightRecords(db, fixture.tenantId, migrationJobId, {
      outcome: 'conflict',
    });
    expect(conflicts.records).toHaveLength(2);

    const pMatchRec = conflicts.records.find((r) => r.packageRecordId === 'p-match')!;
    const pNewRec = conflicts.records.find((r) => r.packageRecordId === 'p-new')!;

    await saveMigrationConflictResolution(
      db,
      fixture.tenantId,
      migrationJobId,
      pMatchRec.migrationStagedRecordId,
      { action: 'match', targetEntityType: 'product', targetEntityId: prod2.serviceId }
    );
    const readyResult = await saveMigrationConflictResolution(
      db,
      fixture.tenantId,
      migrationJobId,
      pNewRec.migrationStagedRecordId,
      { action: 'create_new' }
    );
    expect(readyResult.state).toBe('ready');

    const applyResult = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(applyResult).toEqual({ cancelled: false, created: 1, skipped: 1, failed: 0 });

    // p-match mapped specifically to prod2 (NOT prod1)
    const matchMapping = await tenantTable(fixture.tenantId, 'migration_identity_mappings')
      .where({ namespace: NS, entity_type: 'products', source_record_id: 'src-p-match' })
      .first();
    expect(matchMapping.target_entity_id).toBe(prod2.serviceId);

    // p-new created a brand new 3rd product rather than matching prod1/prod2
    const allProducts = await tenantTable(fixture.tenantId, 'service_catalog')
      .where({ item_kind: 'product' })
      .select('service_id', 'service_name');
    expect(allProducts).toHaveLength(3);
    expect(allProducts.map((p: any) => p.service_name)).toContain('Imported Dock New');
    expect(prod1.serviceId).not.toBe(prod2.serviceId);

    // Non-editable state rejects conflict resolution & importer-wins updates
    await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .update({ state: 'completed' });
    await expect(
      saveMigrationConflictResolution(
        db,
        fixture.tenantId,
        migrationJobId,
        pMatchRec.migrationStagedRecordId,
        null
      )
    ).rejects.toThrow('Conflict resolutions cannot change while the job is completed.');
    await expect(
      saveMigrationRecordImporterWinsFields(
        db,
        fixture.tenantId,
        migrationJobId,
        pMatchRec.migrationStagedRecordId,
        ['name']
      )
    ).rejects.toThrow('Field overrides cannot change while the job is completed.');
  }, HOOK_TIMEOUT);
});
