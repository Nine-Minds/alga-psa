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
import { reserveAssetNumber } from '@alga-psa/shared/services/assetNumbering';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { DB_SETUP_HOOK_TIMEOUT_MS } from '../../../test-utils/dbSetupHookTimeout';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { MigrationStager } from '../../lib/migrations/MigrationStager';
import { MigrationPlanner } from '../../lib/migrations/MigrationPlanner';
import { MigrationLedger } from '../../lib/migrations/MigrationLedger';
import { MigrationDomainApplier } from '../../lib/migrations/appliers/MigrationDomainApplier';
import { ApplierContext } from '../../lib/migrations/appliers/context';
import { AssetMigrationApplier } from '../../lib/migrations/appliers/entityAppliers';
import type { MigrationJobConfiguration } from '../../lib/migrations/types';

const HOOK_TIMEOUT = DB_SETUP_HOOK_TIMEOUT_MS;
const NS = 'snipeit:enrich-test';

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

async function createFixture(label = 'enrich'): Promise<Fixture> {
  const tenantId = uuidv4();
  const ownerUserId = uuidv4();
  const clientAId = uuidv4();
  const clientBId = uuidv4();

  tenantsToCleanup.add(tenantId);

  await tenantRows().insert({
    tenant: tenantId,
    ...(hasColumn(tenantColumns, 'company_name')
      ? { company_name: `Enrich ${label} ${tenantId.slice(0, 8)}` }
      : { client_name: `Enrich ${label} ${tenantId.slice(0, 8)}` }),
    email: `enrich-${label}-${tenantId.slice(0, 8)}@example.com`,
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
    {
      tenant: tenantId,
      slug: 'retired',
      label: 'Retired',
      kind: 'archived',
      display_order: 2,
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
      properties: JSON.stringify({ tier: 'gold' }),
      ...(hasColumn(clientColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn(clientColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
  }

  return { tenantId, ownerUserId, clientAId, clientBId };
}

async function createMigrationJob(fixture: Fixture, fileName = 'enrich.amp'): Promise<string> {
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
    customFields?: Array<{
      entity_type: 'assets' | 'organizations' | 'locations' | 'contacts' | 'products';
      entity_package_record_id: string;
      field_name: string;
      value_json: string;
    }>;
  }
): Promise<string> {
  const migrationJobId = await createMigrationJob(fixture);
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
    manufacturer?: string | null;
    model?: string | null;
    rmmProvider?: string | null;
    rmmDeviceId?: string | null;
    attributes?: Record<string, unknown>;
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
    manufacturer: input.manufacturer ?? null,
    model: input.model ?? null,
    rmm_provider: input.rmmProvider ?? null,
    rmm_device_id: input.rmmDeviceId ?? null,
    attributes: JSON.stringify(input.attributes ?? {}),
  });
  return assetId;
}

async function stagedMap(tenantId: string, migrationJobId: string) {
  const rows = await tenantTable(tenantId, 'migration_staged_records')
    .where({ migration_job_id: migrationJobId })
    .select(
      'migration_staged_record_id',
      'entity_type',
      'package_record_id',
      'validation_state',
      'validation_errors',
      'planned_outcome',
      'planned_match_key',
      'planned_target_entity_type',
      'planned_target_entity_id',
      'planned_conflict_candidates',
      'planned_field_differences',
      'importer_wins_fields'
    );
  const byKey = new Map<string, any>();
  for (const row of rows) {
    byKey.set(`${row.entity_type}:${row.package_record_id}`, row);
  }
  return { rows, byKey };
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  process.env.APP_ENV = process.env.APP_ENV || 'test';
  db = await createTestDbConnection({ runSeeds: false });
  packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-enrich-test-'));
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

describe('Migration enrichment apply & AMP asset_tag (T047)', () => {
  it('enriches a matched RMM asset in place without duplicating, preserving RMM-owned fields and setting importer-owned & empty fields', async () => {
    const fixture = await createFixture('rmm-enrich');

    // Register a custom asset type with custom fields so attribute merging is exercised.
    await tenantTable(fixture.tenantId, 'asset_type_registry').insert({
      tenant: fixture.tenantId,
      slug: 'managed_laptop',
      name: 'Managed Laptop',
      is_builtin: false,
      fields_schema: JSON.stringify([
        { key: 'cost_center', label: 'Cost Center', kind: 'text', required: false },
        { key: 'insured', label: 'Insured', kind: 'boolean', required: false },
      ]),
    });

    // Seed existing location and contact for Acme Corp so fill-empty targets resolve cleanly.
    const existingLocationId = uuidv4();
    await tenantTable(fixture.tenantId, 'client_locations').insert({
      tenant: fixture.tenantId,
      location_id: existingLocationId,
      client_id: fixture.clientAId,
      location_name: 'HQ Office',
      address_line1: '100 Main St',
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
      full_name: 'Jane Doe',
      email: 'jane@acme.com',
      contact_kind: 'person',
    });

    const rmmAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'RMM-LAPTOP-01',
      assetTag: 'OLD-AUTO-001',
      assetType: 'managed_laptop',
      serialNumber: 'SN-RMM-100',
      manufacturer: 'Dell Inc.',
      model: 'Latitude 7440',
      rmmProvider: 'ninjarmm',
      rmmDeviceId: 'ninja-dev-42',
      attributes: {
        hudu_fields: { rack: 'R1' },
        existing_note: 'keep-me',
      },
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
          name: 'HQ Office',
          address_line1: '100 Main St',
          city: 'Seattle',
          country_code: 'US',
        },
      ],
      contacts: [
        {
          package_record_id: 'c-jane',
          source_record_id: 'src-c-jane',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          first_name: 'Jane',
          last_name: 'Doe',
          email: 'jane@acme.com',
        },
      ],
      assets: [
        {
          package_record_id: 'a-rmm',
          source_record_id: 'src-a-rmm',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          location_package_record_id: 'loc-hq',
          assignee_package_record_id: 'c-jane',
          name: 'Snipe-IT Laptop Name',
          asset_type_name: 'Laptop',
          asset_tag: 'SNIPE-0042',
          serial_number: 'SN-RMM-100',
          manufacturer: 'Dell',
          model: 'Lat 7440',
          purchase_date: '2025-03-15',
          warranty_ends_on: '2028-03-15',
          extension_json: JSON.stringify({
            purchase_cost: 149900,
            purchase_cost_currency: 'USD',
            order_number: 'PO-9001',
          }),
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(
      fixture,
      rows,
      {
        assets: {
          assetTypeMapping: { Laptop: 'managed_laptop' },
          customFieldMapping: {
            managed_laptop: {
              'Cost Center': 'cost_center',
              Insured: 'insured',
            },
          },
        },
      },
      {
        customFields: [
          {
            entity_type: 'assets',
            entity_package_record_id: 'a-rmm',
            field_name: 'Cost Center',
            value_json: JSON.stringify('ENG-42'),
          },
          {
            entity_type: 'assets',
            entity_package_record_id: 'a-rmm',
            field_name: 'Insured',
            value_json: JSON.stringify('true'),
          },
        ],
      }
    );

    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(preflight.state).toBe('ready');
    expect(preflight.plan.find((p) => p.entityType === 'assets')).toEqual({
      entityType: 'assets',
      stagedCount: 1,
      toCreate: 0,
      matched: 1,
      toSkipIdentityMapped: 0,
      conflicts: 0,
      blocked: 0,
    });

    const beforeApply = (await stagedMap(fixture.tenantId, migrationJobId)).byKey.get('assets:a-rmm');
    expect(beforeApply.planned_outcome).toBe('matched');
    expect(beforeApply.planned_match_key).toBe('serial');
    expect(beforeApply.planned_target_entity_id).toBe(rmmAssetId);

    // Structured field differences recorded on migration_staged_records
    const diffByField = new Map<string, any>(
      beforeApply.planned_field_differences.map((d: any) => [d.field, d])
    );
    expect(diffByField.get('name')).toEqual({
      field: 'name',
      existingValue: 'RMM-LAPTOP-01',
      incomingValue: 'Snipe-IT Laptop Name',
      ownership: 'rmm_owned',
      resolution: 'keep_existing',
    });
    expect(diffByField.get('manufacturer')).toMatchObject({
      ownership: 'rmm_owned',
      resolution: 'keep_existing',
    });
    expect(diffByField.get('model')).toMatchObject({
      ownership: 'rmm_owned',
      resolution: 'keep_existing',
    });
    expect(diffByField.get('asset_tag')).toEqual({
      field: 'asset_tag',
      existingValue: 'OLD-AUTO-001',
      incomingValue: 'SNIPE-0042',
      ownership: 'importer_owned',
      resolution: 'apply_incoming',
    });
    expect(diffByField.get('purchase_date')).toMatchObject({
      ownership: 'importer_owned',
      resolution: 'apply_incoming',
    });
    expect(diffByField.get('warranty_end_date')).toMatchObject({
      ownership: 'importer_owned',
      resolution: 'apply_incoming',
    });
    expect(diffByField.get('attributes.cost_center')).toEqual({
      field: 'attributes.cost_center',
      existingValue: null,
      incomingValue: 'ENG-42',
      ownership: 'importer_owned',
      resolution: 'apply_incoming',
    });
    expect(diffByField.get('location_id')).toEqual({
      field: 'location_id',
      existingValue: null,
      incomingValue: existingLocationId,
      ownership: 'fill_empty',
      resolution: 'apply_incoming',
    });
    expect(diffByField.get('contact_name_id')).toEqual({
      field: 'contact_name_id',
      existingValue: null,
      incomingValue: existingContactId,
      ownership: 'fill_empty',
      resolution: 'apply_incoming',
    });

    const applyResult = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(applyResult).toEqual({ cancelled: false, created: 4, skipped: 0, failed: 0 });

    // Zero duplicate asset rows!
    const allAssets = await tenantTable(fixture.tenantId, 'assets').select('*');
    expect(allAssets).toHaveLength(1);
    const enriched = allAssets[0];
    expect(enriched.asset_id).toBe(rmmAssetId);

    // RMM-owned fields preserved untouched
    expect(enriched.name).toBe('RMM-LAPTOP-01');
    expect(enriched.serial_number).toBe('SN-RMM-100');
    expect(enriched.manufacturer).toBe('Dell Inc.');
    expect(enriched.model).toBe('Latitude 7440');
    expect(enriched.rmm_provider).toBe('ninjarmm');
    expect(enriched.rmm_device_id).toBe('ninja-dev-42');

    // Importer-owned fields applied
    expect(enriched.asset_tag).toBe('SNIPE-0042');
    expect(enriched.asset_tag_normalized).toBe('SNIPE-0042');
    expect(new Date(enriched.purchase_date).toISOString().slice(0, 10)).toBe('2025-03-15');
    expect(new Date(enriched.warranty_end_date).toISOString().slice(0, 10)).toBe('2028-03-15');
    expect(Number(enriched.purchase_cost)).toBe(149900);
    expect(enriched.purchase_cost_currency).toBe('USD');
    expect(enriched.order_number).toBe('PO-9001');

    // Custom attributes merged without clobbering existing keys / sibling namespaces
    expect(enriched.attributes).toEqual({
      hudu_fields: { rack: 'R1' },
      existing_note: 'keep-me',
      cost_center: 'ENG-42',
      insured: true,
    });

    // Empty fields filled
    expect(enriched.location_id).toBe(existingLocationId);
    expect(enriched.contact_name_id).toBe(existingContactId);

    const openAssignment = await tenantTable(fixture.tenantId, 'asset_assignments')
      .where({ asset_id: rmmAssetId })
      .whereNull('unassigned_at')
      .first();
    expect(openAssignment).toMatchObject({
      contact_name_id: existingContactId,
      source: 'import',
    });

    // Tag claim persisted for the matched asset
    const claim = await tenantTable(fixture.tenantId, 'asset_tag_claims')
      .where({ normalized_tag: 'SNIPE-0042' })
      .first();
    expect(claim).toMatchObject({ owner_kind: 'asset', owner_id: rmmAssetId });

    const openCheckout = await tenantTable(fixture.tenantId, 'checkouts')
      .where({ item_kind: 'asset', item_id: rmmAssetId })
      .whereNull('checked_in_at')
      .first();
    expect(openCheckout).toMatchObject({
      holder_kind: 'contact',
      holder_id: existingContactId,
      source: 'import',
      state: 'open',
    });

    // Audit trail written
    const history = await tenantTable(fixture.tenantId, 'asset_history')
      .where({ asset_id: rmmAssetId })
      .select('change_type', 'changed_by');
    expect(history.map((h: any) => h.change_type)).toEqual(
      expect.arrayContaining(['updated', 'checked_out'])
    );

    // Identity mapping written so re-runs skip cleanly without duplicating
    const mapping = await tenantTable(fixture.tenantId, 'migration_identity_mappings')
      .where({ namespace: NS, entity_type: 'assets', source_record_id: 'src-a-rmm' })
      .first();
    expect(mapping).toMatchObject({
      target_entity_type: 'asset',
      target_entity_id: rmmAssetId,
    });

    const rerunResult = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(rerunResult).toEqual({ cancelled: false, created: 0, skipped: 4, failed: 0 });
    expect(await tenantTable(fixture.tenantId, 'assets')).toHaveLength(1);

    // Verify notes_document_id enrichment via context.resolveReference(trx, 'documents', ...)
    const docId = uuidv4();
    await tenantTable(fixture.tenantId, 'documents').insert({
      tenant: fixture.tenantId,
      document_id: docId,
      document_name: 'Asset Migration Notes',
      user_id: fixture.ownerUserId,
      created_by: fixture.ownerUserId,
    });
    const docJobId = await createMigrationJob(fixture, 'notes.amp');
    const docStagedId = uuidv4();
    await tenantTable(fixture.tenantId, 'migration_staged_records').insert({
      tenant: fixture.tenantId,
      migration_staged_record_id: docStagedId,
      migration_job_id: docJobId,
      entity_type: 'documents',
      package_record_id: 'doc-notes-1',
      source_record_id: 'src-doc-1',
      namespace: NS,
      payload: JSON.stringify({ package_record_id: 'doc-notes-1', name: 'Asset Migration Notes' }),
      validation_state: 'valid',
    });
    await tenantTable(fixture.tenantId, 'migration_identity_mappings').insert({
      tenant: fixture.tenantId,
      namespace: NS,
      entity_type: 'documents',
      source_record_id: 'src-doc-1',
      target_entity_type: 'documents',
      target_entity_id: docId,
      migration_job_id: docJobId,
    });

    const notesContext = new ApplierContext(
      fixture.tenantId,
      docJobId,
      1,
      fixture.ownerUserId,
      { assets: { assetTypeMapping: { Laptop: 'managed_laptop' } } },
      new MigrationLedger(fixture.tenantId)
    );
    await withTransaction(db, async (trx) => {
      await new AssetMigrationApplier().apply(
        trx,
        notesContext,
        {
          package_record_id: 'a-rmm-notes',
          source_record_id: 'src-a-rmm-notes',
          external_identifier_namespace: NS,
          name: 'RMM-LAPTOP-01',
          asset_type_name: 'Laptop',
          notes_document_package_record_id: 'doc-notes-1',
        },
        {
          customFieldValues: {},
          plannedOutcome: 'matched',
          plannedMatchKey: 'serial',
          plannedTargetEntityType: 'asset',
          plannedTargetEntityId: rmmAssetId,
        }
      );
    });
    const afterNotes = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_id: rmmAssetId })
      .first('notes_document_id');
    expect(afterNotes.notes_document_id).toBe(docId);
  }, HOOK_TIMEOUT);

  it('honours importer_wins_fields on an RMM-managed asset for only the opted-in field', async () => {
    const fixture = await createFixture('importer-wins');

    const rmmAssetId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'RMM-ORIGINAL-NAME',
      assetTag: 'OLD-WIN-01',
      serialNumber: 'SN-WIN-1',
      manufacturer: 'Lenovo',
      model: 'ThinkPad T14',
      rmmProvider: 'datto',
      rmmDeviceId: 'datto-999',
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
          package_record_id: 'a-win',
          source_record_id: 'src-a-win',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Snipe-IT Chosen Name',
          asset_type_name: 'Workstation',
          serial_number: 'SN-WIN-1',
          manufacturer: 'Different Mfg',
          model: 'Different Model',
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(fixture, rows, {
      assets: { assetTypeMapping: { Workstation: 'workstation' } },
    });

    // Mark only `name` as importer-wins on the staged record (the S9 persistence seam).
    await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'assets', package_record_id: 'a-win' })
      .update({ importer_wins_fields: JSON.stringify(['name']) });

    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(preflight.state).toBe('ready');

    const stagedRow = (await stagedMap(fixture.tenantId, migrationJobId)).byKey.get('assets:a-win');
    const diffByField = new Map<string, any>(
      stagedRow.planned_field_differences.map((d: any) => [d.field, d])
    );
    expect(diffByField.get('name')).toEqual({
      field: 'name',
      existingValue: 'RMM-ORIGINAL-NAME',
      incomingValue: 'Snipe-IT Chosen Name',
      ownership: 'rmm_owned',
      resolution: 'apply_incoming',
    });
    expect(diffByField.get('manufacturer')).toEqual({
      field: 'manufacturer',
      existingValue: 'Lenovo',
      incomingValue: 'Different Mfg',
      ownership: 'rmm_owned',
      resolution: 'keep_existing',
    });

    const applyResult = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(applyResult).toEqual({ cancelled: false, created: 2, skipped: 0, failed: 0 });

    const updated = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_id: rmmAssetId })
      .first();
    expect(updated.name).toBe('Snipe-IT Chosen Name');
    expect(updated.manufacturer).toBe('Lenovo');
    expect(updated.model).toBe('ThinkPad T14');
  }, HOOK_TIMEOUT);

  it('preserves supplied AMP asset_tag (and legacy tag) verbatim on new assets and allocates sequence tag when omitted', async () => {
    const fixture = await createFixture('asset-tag-new');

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
          package_record_id: 'a-with-tag',
          source_record_id: 'src-a-with-tag',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Tagged New Laptop',
          asset_type_name: 'Workstation',
          asset_tag: 'SNIPE-9001',
          serial_number: 'SN-NEW-1',
        },
        {
          package_record_id: 'a-legacy-tag',
          source_record_id: 'src-a-legacy-tag',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Legacy Tagged Laptop',
          asset_type_name: 'Workstation',
          tag: 'LEGACY-7001',
          serial_number: 'SN-NEW-2',
        },
        {
          package_record_id: 'a-no-tag',
          source_record_id: 'src-a-no-tag',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Untagged New Laptop',
          asset_type_name: 'Workstation',
          serial_number: 'SN-NEW-3',
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(fixture, rows, {
      assets: { assetTypeMapping: { Workstation: 'workstation' } },
    });

    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(preflight.state).toBe('ready');
    expect(preflight.plan.find((p) => p.entityType === 'assets')).toEqual({
      entityType: 'assets',
      stagedCount: 3,
      toCreate: 3,
      matched: 0,
      toSkipIdentityMapped: 0,
      conflicts: 0,
      blocked: 0,
    });

    const applyResult = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(applyResult).toEqual({ cancelled: false, created: 4, skipped: 0, failed: 0 });

    const createdAssets = await tenantTable(fixture.tenantId, 'assets').select('name', 'asset_tag');
    const byName = new Map(createdAssets.map((a: any) => [a.name, a.asset_tag]));
    expect(byName.get('Tagged New Laptop')).toBe('SNIPE-9001');
    expect(byName.get('Legacy Tagged Laptop')).toBe('LEGACY-7001');
    const autoTag = byName.get('Untagged New Laptop');
    expect(typeof autoTag).toBe('string');
    expect(autoTag.trim().length).toBeGreaterThan(0);
    expect(autoTag).not.toBe('SNIPE-9001');
    expect(autoTag).not.toBe('LEGACY-7001');
  }, HOOK_TIMEOUT);

  it('classifies external, reservation, and intra-batch asset_tag collisions as blocking conflicts and prevents apply', async () => {
    const fixture = await createFixture('tag-collisions');

    // Asset A and Asset B already exist
    const assetAId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Existing Asset A',
      assetTag: 'TAG-A',
      serialNumber: 'SN-ASSET-A',
      managedTag: true,
    });
    const assetBId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Existing Asset B',
      assetTag: 'TAG-B',
      serialNumber: 'SN-ASSET-B',
      managedTag: true,
    });
    const assetOkId = await seedAsset(fixture.tenantId, fixture.clientAId, {
      name: 'Clean Match Asset',
      assetTag: 'TAG-CLEAN',
      serialNumber: 'SN-CLEAN',
      managedTag: true,
    });

    // Reserve a tag in asset_tag_claims with no assets row (collides with a `new` staged asset)
    const reservation = await withTransaction(db, (trx) =>
      reserveAssetNumber(trx, {
        tenant: fixture.tenantId,
        clientId: fixture.clientAId,
        createdBy: fixture.ownerUserId,
      })
    );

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
        // 1. Matched by serial to Asset A, but carries Asset B's tag -> conflict
        {
          package_record_id: 'a-match-tag-collide',
          source_record_id: 'src-match-tag-collide',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Serial A With Tag B',
          asset_type_name: 'Workstation',
          serial_number: 'SN-ASSET-A',
          asset_tag: '  tag-b  ',
        },
        // 2. New staged asset claiming a reserved tag from asset_tag_claims -> conflict
        {
          package_record_id: 'a-new-claim-collide',
          source_record_id: 'src-new-claim-collide',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'New With Reserved Tag',
          asset_type_name: 'Workstation',
          serial_number: 'SN-RES-NEW',
          asset_tag: reservation.assetTag.toLowerCase(),
        },
        // 3 & 4. Intra-batch collision between two new staged assets claiming the same tag
        {
          package_record_id: 'a-batch-1',
          source_record_id: 'src-batch-1',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Batch Asset One',
          asset_type_name: 'Workstation',
          serial_number: 'SN-BATCH-1',
          asset_tag: 'DUP-TAG-1',
        },
        {
          package_record_id: 'a-batch-2',
          source_record_id: 'src-batch-2',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Batch Asset Two',
          asset_type_name: 'Workstation',
          serial_number: 'SN-BATCH-2',
          asset_tag: '  dup-tag-1 ',
        },
        // 5. Clean matched asset
        {
          package_record_id: 'a-clean-match',
          source_record_id: 'src-clean-match',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Clean Match Asset',
          asset_type_name: 'Workstation',
          serial_number: 'SN-CLEAN',
          asset_tag: 'TAG-CLEAN-NEW',
        },
        // 6. Clean new asset
        {
          package_record_id: 'a-clean-new',
          source_record_id: 'src-clean-new',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Clean New Asset',
          asset_type_name: 'Workstation',
          serial_number: 'SN-FRESH-NEW',
          asset_tag: 'TAG-FRESH-NEW',
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(fixture, rows, {
      assets: { assetTypeMapping: { Workstation: 'workstation' } },
    });

    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(preflight.state).toBe('blocked');

    const tagIssue = preflight.issues.find((i) => i.code === 'ASSET_TAG_CONFLICT');
    expect(tagIssue).toMatchObject({
      severity: 'blocking',
      code: 'ASSET_TAG_CONFLICT',
      entityType: 'assets',
      recordCount: 4,
    });
    expect(tagIssue?.sampleRecordIds?.sort()).toEqual([
      'a-batch-1',
      'a-batch-2',
      'a-match-tag-collide',
      'a-new-claim-collide',
    ]);

    expect(preflight.plan.find((p) => p.entityType === 'assets')).toEqual({
      entityType: 'assets',
      stagedCount: 6,
      toCreate: 1,
      matched: 1,
      toSkipIdentityMapped: 0,
      conflicts: 4,
      blocked: 4,
    });

    const { byKey } = await stagedMap(fixture.tenantId, migrationJobId);

    // 1. Matched-by-serial + colliding tag -> conflict on asset_tag with A & B candidates
    expect(byKey.get('assets:a-match-tag-collide')).toMatchObject({
      validation_state: 'blocked',
      planned_outcome: 'conflict',
      planned_match_key: 'asset_tag',
      planned_target_entity_id: null,
    });
    expect(
      byKey.get('assets:a-match-tag-collide').planned_conflict_candidates.map((c: any) => c.entityId).sort()
    ).toEqual([assetAId, assetBId].sort());

    // 2. New + reserved tag claim -> conflict on asset_tag
    expect(byKey.get('assets:a-new-claim-collide')).toMatchObject({
      validation_state: 'blocked',
      planned_outcome: 'conflict',
      planned_match_key: 'asset_tag',
      planned_target_entity_id: null,
    });
    expect(
      byKey.get('assets:a-new-claim-collide').planned_conflict_candidates.map((c: any) => c.entityId)
    ).toEqual([reservation.reservationId]);

    // 3 & 4. Intra-batch tag collision -> both blocked as conflict
    for (const id of ['assets:a-batch-1', 'assets:a-batch-2']) {
      expect(byKey.get(id)).toMatchObject({
        validation_state: 'blocked',
        planned_outcome: 'conflict',
        planned_match_key: 'asset_tag',
        planned_target_entity_id: null,
      });
    }

    // 5. Clean matched asset
    expect(byKey.get('assets:a-clean-match')).toMatchObject({
      validation_state: 'valid',
      planned_outcome: 'matched',
      planned_target_entity_id: assetOkId,
    });

    // Job persisted in blocked state (so executeMigrationJob / handleMigrationApplyJob refuse to apply)
    const job = await tenantTable(fixture.tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .first('state');
    expect(job.state).toBe('blocked');

    // Defense in depth: even if a conflict row is forced to validation_state='valid' and
    // MigrationDomainApplier is called directly, apply fails fast without creating or mutating assets.
    await tenantTable(fixture.tenantId, 'migration_staged_records')
      .where({
        migration_job_id: migrationJobId,
        entity_type: 'assets',
        package_record_id: 'a-match-tag-collide',
      })
      .update({ validation_state: 'valid' });

    const directApply = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(directApply.failed).toBe(1);

    // Asset A and Asset B tags remain completely untouched!
    const afterA = await tenantTable(fixture.tenantId, 'assets').where({ asset_id: assetAId }).first();
    const afterB = await tenantTable(fixture.tenantId, 'assets').where({ asset_id: assetBId }).first();
    expect(afterA.asset_tag).toBe('TAG-A');
    expect(afterB.asset_tag).toBe('TAG-B');
  }, HOOK_TIMEOUT);

  it('enriches matched organizations, locations, and contacts without duplicating, resolves downstream references, and keeps product SKU skip behavior unchanged', async () => {
    const fixture = await createFixture('other-entities');

    // Existing location missing optional fields
    const existingLocationId = uuidv4();
    await tenantTable(fixture.tenantId, 'client_locations').insert({
      tenant: fixture.tenantId,
      location_id: existingLocationId,
      client_id: fixture.clientAId,
      location_name: 'Main Campus',
      address_line1: '500 Pine St',
      city: 'Seattle',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
    });

    // Existing contact missing role, phones, and location
    const existingContactId = uuidv4();
    await tenantTable(fixture.tenantId, 'contacts').insert({
      tenant: fixture.tenantId,
      contact_name_id: existingContactId,
      client_id: fixture.clientAId,
      full_name: 'Bob Smith',
      email: 'bob@acme.com',
      contact_kind: 'person',
    });

    // Existing product for SKU-match preservation
    const serviceTypeId = uuidv4();
    await tenantTable(fixture.tenantId, 'service_types').insert({
      tenant: fixture.tenantId,
      id: serviceTypeId,
      name: 'Products',
      is_active: true,
    });
    await tenantTable(fixture.tenantId, 'default_billing_settings').insert({
      tenant: fixture.tenantId,
      default_currency_code: 'USD',
    });
    const existingProduct = await withTransaction(db, (trx) =>
      createProductCore(trx, fixture.tenantId, {
        service_name: 'Original Firewall Name',
        custom_service_type_id: serviceTypeId,
        sku: 'SKU-KEEP-1',
        cost_currency: 'USD',
        default_rate: 0,
      })
    );

    const rows: AmpPackageRows = {
      organizations: [
        {
          package_record_id: 'org-acme',
          source_record_id: 'src-org-acme',
          external_identifier_namespace: NS,
          name: '  acme corp  ',
          website: 'https://acme.example.com',
          phone: '+1-206-555-0100',
          created_at: '2021-06-01T00:00:00Z',
        },
      ],
      locations: [
        {
          package_record_id: 'loc-main',
          source_record_id: 'src-loc-main',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          name: 'Main Campus',
          address_line1: '500 Pine St',
          address_line2: 'Suite 400',
          city: 'Seattle',
          region: 'WA',
          postal_code: '98101',
          country_code: 'US',
          phone: '+1-206-555-0199',
        },
      ],
      contacts: [
        {
          package_record_id: 'c-bob',
          source_record_id: 'src-c-bob',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          location_package_record_id: 'loc-main',
          first_name: 'Bob',
          last_name: 'Smith',
          email: 'BOB@ACME.COM',
          phone: '+1-206-555-0111',
          title: 'IT Director',
        },
      ],
      assets: [
        {
          package_record_id: 'a-downstream',
          source_record_id: 'src-a-downstream',
          external_identifier_namespace: NS,
          organization_package_record_id: 'org-acme',
          location_package_record_id: 'loc-main',
          assignee_package_record_id: 'c-bob',
          name: 'Downstream Linked Laptop',
          asset_type_name: 'Workstation',
          asset_tag: 'DS-001',
          serial_number: 'SN-DS-1',
        },
      ],
      products: [
        {
          package_record_id: 'p-sku',
          source_record_id: 'src-p-sku',
          external_identifier_namespace: NS,
          name: 'Imported Different Name',
          sku: 'SKU-KEEP-1',
          cost_minor: 9900,
          cost_currency: 'USD',
        },
      ],
    };

    const migrationJobId = await stageAndConfigure(
      fixture,
      rows,
      {
        assets: { assetTypeMapping: { Workstation: 'workstation' } },
        products: { serviceTypeId },
      },
      {
        customFields: [
          {
            entity_type: 'contacts',
            entity_package_record_id: 'c-bob',
            field_name: 'Mobile Phone',
            value_json: JSON.stringify('+1-206-555-0222'),
          },
        ],
      }
    );

    const preflight = await new MigrationPlanner(db, fixture.tenantId).preflight(migrationJobId);
    expect(preflight.state).toBe('ready');
    expect(preflight.plan.find((p) => p.entityType === 'organizations')).toEqual({
      entityType: 'organizations',
      stagedCount: 1,
      toCreate: 0,
      matched: 1,
      toSkipIdentityMapped: 0,
      conflicts: 0,
      blocked: 0,
    });
    expect(preflight.plan.find((p) => p.entityType === 'locations')).toEqual({
      entityType: 'locations',
      stagedCount: 1,
      toCreate: 0,
      matched: 1,
      toSkipIdentityMapped: 0,
      conflicts: 0,
      blocked: 0,
    });
    expect(preflight.plan.find((p) => p.entityType === 'contacts')).toEqual({
      entityType: 'contacts',
      stagedCount: 1,
      toCreate: 0,
      matched: 1,
      toSkipIdentityMapped: 0,
      conflicts: 0,
      blocked: 0,
    });
    expect(preflight.plan.find((p) => p.entityType === 'products')).toEqual({
      entityType: 'products',
      stagedCount: 1,
      toCreate: 0,
      matched: 0,
      toSkipIdentityMapped: 1,
      conflicts: 0,
      blocked: 0,
    });

    const applyResult = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    // 4 applied (org, loc, contact, asset) + 1 skipped (product SKU match)
    expect(applyResult).toEqual({ cancelled: false, created: 4, skipped: 1, failed: 0 });

    // No duplicate clients, locations, contacts, or products
    expect(await tenantTable(fixture.tenantId, 'clients')).toHaveLength(2); // clientA + clientB
    expect(await tenantTable(fixture.tenantId, 'client_locations')).toHaveLength(1);
    expect(await tenantTable(fixture.tenantId, 'contacts')).toHaveLength(1);
    expect(
      await tenantTable(fixture.tenantId, 'service_catalog').where({ item_kind: 'product' })
    ).toHaveLength(1);

    // Enriched client
    const clientA = await tenantTable(fixture.tenantId, 'clients')
      .where({ client_id: fixture.clientAId })
      .first();
    expect(clientA.url).toBe('https://acme.example.com');
    expect(new Date(clientA.client_since).toISOString().slice(0, 10)).toBe('2021-06-01');
    expect(clientA.properties).toEqual({
      tier: 'gold',
      website: 'https://acme.example.com',
      phone: '+1-206-555-0100',
    });

    // Enriched location
    const location = await tenantTable(fixture.tenantId, 'client_locations')
      .where({ location_id: existingLocationId })
      .first();
    expect(location).toMatchObject({
      address_line2: 'Suite 400',
      state_province: 'WA',
      postal_code: '98101',
      phone: '+1-206-555-0199',
    });

    // Enriched contact
    const contact = await tenantTable(fixture.tenantId, 'contacts')
      .where({ contact_name_id: existingContactId })
      .first();
    expect(contact.role).toBe('IT Director');
    const phones = await tenantTable(fixture.tenantId, 'contact_phone_numbers')
      .where({ contact_name_id: existingContactId })
      .select('canonical_type', 'phone_number', 'is_default');
    expect(phones).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ canonical_type: 'work', phone_number: '+1-206-555-0111', is_default: true }),
        expect.objectContaining({ canonical_type: 'mobile', phone_number: '+1-206-555-0222', is_default: false }),
      ])
    );
    const contactLocs = await tenantTable(fixture.tenantId, 'contact_locations')
      .where({ contact_name_id: existingContactId })
      .select('location_id', 'is_primary');
    expect(contactLocs).toEqual([{ location_id: existingLocationId, is_primary: true }]);

    // Product left unchanged (SKU match behavior preserved)
    const product = await tenantTable(fixture.tenantId, 'service_catalog')
      .where({ service_id: existingProduct.serviceId })
      .first();
    expect(product.service_name).toBe('Original Firewall Name');

    // Downstream asset resolved to enriched org, location, and contact
    const asset = await tenantTable(fixture.tenantId, 'assets').where({ asset_tag: 'DS-001' }).first();
    expect(asset).toMatchObject({
      client_id: fixture.clientAId,
      location_id: existingLocationId,
      contact_name_id: existingContactId,
    });

    // Re-run skips everything cleanly
    const rerun = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      migrationJobId,
      fixture.ownerUserId
    );
    expect(rerun).toEqual({ cancelled: false, created: 0, skipped: 5, failed: 0 });
  }, HOOK_TIMEOUT);
});
