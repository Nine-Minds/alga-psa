/**
 * Plan 2026-11-09-asset-checkout-parity — Slice S12 (F083, F084, T037).
 *
 * Real-Postgres integration tests proving:
 * 1. Multi-stay Snipe-IT checkout history across all 5 holder kinds (contact,
 *    MSP user including inactive licensed MSP user & historical-only MSP user,
 *    location, asset, client) imports as closed `checkouts` ledger rows with
 *    preserved timestamps, notes, and `source: 'import'`, without mutating open
 *    checkouts or current `assets` holder columns, and renders cleanly through
 *    `getAssetCheckouts`.
 * 2. Historical checkouts with unresolvable/deleted holders (deleted Snipe-IT
 *    user, skipped incomplete location, unmapped historical MSP user) emit a
 *    non-blocking `CHECKOUT_HISTORY_HOLDER_UNRESOLVED` warning and skip cleanly
 *    without failing the job.
 * 3. `migration_identity_mappings` records external identifiers for every entity
 *    written (organizations, locations, contacts, assets including matched RMM
 *    assets, open checkouts, and closed history checkouts).
 * 4. A second full preview + apply of the same Snipe-IT instance plans 0 creations,
 *    0 matches, 0 conflicts, 0 blocked (100% skipped), hydrates skipped checkout
 *    preview targets with display names and zero raw UUIDs, applies with
 *    `created: 0, failed: 0`, and leaves row counts strictly identical across all
 *    12 domain and migration tables.
 * 5. An incremental third run adding a single new historical stay imports only
 *    that stay and duplicates nothing else.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const authHolder = vi.hoisted(() => ({
  knex: undefined as unknown as Knex,
  tenant: '',
  userId: '',
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) =>
      fn(
        { user_id: authHolder.userId, tenant: authHolder.tenant, user_type: 'internal' },
        { tenant: authHolder.tenant },
        ...args,
      ),
    hasPermission: async () => true,
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: authHolder.knex, tenant: authHolder.tenant }),
    withTransaction: (conn: Knex | Knex.Transaction, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      actual.withTransaction(conn as Knex, callback),
  };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { tenantDb } from '@alga-psa/db';
import {
  pullAndProduceSnipeItAmp,
  type SnipeItFeedDataset,
} from '@alga-psa/migration-connectors';
import { getAssetCheckouts } from '../../../../packages/assets/src/actions/assetCheckoutActions';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { MigrationStager } from '../../lib/migrations/MigrationStager';
import { MigrationPlanner } from '../../lib/migrations/MigrationPlanner';
import { MigrationDomainApplier } from '../../lib/migrations/appliers/MigrationDomainApplier';
import { loadMigrationConfigurationOptions } from '../../lib/migrations/migrationActions';
import { loadMigrationPreflightRecords } from '../../lib/migrations/migrationPreflightService';
import type { MigrationJobConfiguration } from '../../lib/migrations/types';

const HOOK_TIMEOUT = 120_000;
const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

type ColumnInfoMap = Record<string, unknown>;

interface Fixture {
  tenantId: string;
  ownerUserId: string;
  activeMspUserId: string;
  inactiveMspUserId: string;
  clientAcmeId: string;
  existingLocationId: string;
  existingContactId: string;
  rmmAssetId: string;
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

async function createFixture(): Promise<Fixture> {
  const tenantId = uuidv4();
  const ownerUserId = uuidv4();
  const activeMspUserId = uuidv4();
  const inactiveMspUserId = uuidv4();
  const clientAcmeId = uuidv4();
  const existingLocationId = uuidv4();
  const existingContactId = uuidv4();
  const rmmAssetId = uuidv4();

  tenantsToCleanup.add(tenantId);
  authHolder.knex = db;
  authHolder.tenant = tenantId;
  authHolder.userId = ownerUserId;

  await tenantRows().insert({
    tenant: tenantId,
    ...(hasColumn(tenantColumns, 'company_name')
      ? { company_name: `SnipeIT T037 ${tenantId.slice(0, 8)}` }
      : { client_name: `SnipeIT T037 ${tenantId.slice(0, 8)}` }),
    email: `snipeit-t037-${tenantId.slice(0, 8)}@example.com`,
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
      user_id: activeMspUserId,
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
    {
      // Inactive licensed MSP user — must be accepted for closed historical stays!
      tenant: tenantId,
      user_id: inactiveMspUserId,
      username: 'sformer',
      hashed_password: 'not-used',
      first_name: 'Sam',
      last_name: 'Former',
      user_type: 'internal',
      is_inactive: true,
      ...(hasColumn(userColumns, 'role') ? { role: 'technician' } : {}),
      ...(hasColumn(userColumns, 'email') ? { email: 'sam.former@msp.example' } : {}),
      ...(hasColumn(userColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn(userColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
    },
  ]);

  await grantUserPermissions(db, tenantId, ownerUserId, [
    { resource: 'contact', action: 'create' },
    { resource: 'asset', action: 'read' },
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

  // Pre-seed RMM-synced asset matched by serial number
  await tenantTable(tenantId, 'assets').insert({
    tenant: tenantId,
    asset_id: rmmAssetId,
    client_id: clientAcmeId,
    asset_type: 'workstation',
    asset_tag: 'AST-RMM-T037',
    name: 'ACME-LAPTOP-RMM',
    serial_number: 'SN-T037-100',
    manufacturer: 'Dell',
    model: 'Latitude 7440',
    status: 'active',
    rmm_provider: 'ninjaone',
    rmm_device_id: 'ninja-t037-100',
    attributes: JSON.stringify({}),
  });

  return {
    tenantId,
    ownerUserId,
    activeMspUserId,
    inactiveMspUserId,
    clientAcmeId,
    existingLocationId,
    existingContactId,
    rmmAssetId,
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

const COUNTED_TABLES = [
  'clients',
  'client_locations',
  'contacts',
  'vendors',
  'assets',
  'documents',
  'document_associations',
  'checkouts',
  'asset_assignments',
  'asset_history',
  'asset_tag_claims',
  'migration_identity_mappings',
] as const;

async function snapshotRowCounts(tenantId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const tbl of COUNTED_TABLES) {
    const row = await tenantTable(tenantId, tbl).count({ count: '*' }).first();
    counts[tbl] = Number(row?.count ?? 0);
  }
  return counts;
}

function buildT037Dataset(): SnipeItFeedDataset {
  return {
    companies: [
      { id: 10, name: 'Acme Corp', phone: '+1-555-0100' },
      { id: 11, name: 'Beta Industries', phone: '+1-555-0200' },
    ],
    locations: [
      {
        id: 20,
        name: 'Acme HQ',
        address: '100 Main St',
        city: 'Austin',
        state: 'TX',
        zip: '78701',
        country: 'US',
        company: { id: 10, name: 'Acme Corp' },
      },
      {
        id: 21,
        name: 'Beta Annex',
        address: '200 Oak Ave',
        city: 'Denver',
        state: 'CO',
        zip: '80202',
        country: 'US',
        company: { id: 11, name: 'Beta Industries' },
      },
      {
        // Incomplete address -> skipped by connector -> null location ref in historical stay
        id: 22,
        name: 'Closet No Address',
        address: null,
        city: null,
        country: null,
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
        company: { id: 10, name: 'Acme Corp' },
        location: { id: 20, name: 'Acme HQ' },
        permissions: { superuser: '0' },
      },
      {
        id: 31,
        first_name: 'Bob',
        last_name: 'Builder',
        name: 'Bob Builder',
        email: 'bob.builder@acme.example',
        company: { id: 10, name: 'Acme Corp' },
        permissions: { superuser: '0' },
      },
      {
        // Inactive licensed MSP staff user referenced ONLY in historical activity
        id: 32,
        first_name: 'Sam',
        last_name: 'Former',
        name: 'Sam Former',
        username: 'sformer',
        email: 'sam.former@msp.example',
        permissions: { admin: '1' },
      },
      {
        // Departed MSP staff user NOT in Alga PSA -> warned and skipped cleanly in closed history
        id: 33,
        first_name: 'Ghost',
        last_name: 'Admin',
        name: 'Ghost Admin',
        username: 'gadmin',
        email: 'ghost.admin@msp.example',
        permissions: { superuser: '1' },
      },
    ],
    categories: [
      { id: 40, name: 'Laptop', category_type: 'asset' },
      { id: 41, name: 'Dock', category_type: 'asset' },
    ],
    manufacturers: [{ id: 50, name: 'Dell' }],
    models: [
      { id: 60, name: 'Latitude 7440', category: { id: 40, name: 'Laptop' }, manufacturer: { id: 50, name: 'Dell' } },
      { id: 61, name: 'WD22TB4 Dock', category: { id: 41, name: 'Dock' }, manufacturer: { id: 50, name: 'Dell' } },
    ],
    statuslabels: [{ id: 70, name: 'Ready to Deploy', type: 'deployable' }],
    suppliers: [{ id: 80, name: 'CDW Corporation' }],
    hardware: [
      // Asset 100: matches pre-seeded RMM asset -> open checkout to Jane + 5 historical stays across all holder kinds
      {
        id: 100,
        name: 'Snipe Laptop 100',
        asset_tag: 'SNIPE-T037-100',
        serial: 'SN-T037-100',
        model: { id: 60, name: 'Latitude 7440' },
        category: { id: 40, name: 'Laptop' },
        manufacturer: { id: 50, name: 'Dell' },
        status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployed' },
        supplier: { id: 80, name: 'CDW Corporation' },
        company: { id: 10, name: 'Acme Corp' },
        location: { id: 20, name: 'Acme HQ' },
        purchase_cost: '1299.00',
        notes: 'Primary laptop for T037',
        assigned_to: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane.doe@acme.example' },
        last_checkout: { datetime: '2025-07-01 10:00:00' },
        expected_checkin: { date: '2027-07-01' },
      },
      // Asset 101: new dock -> held by Asset 100 historically and open to Bob
      {
        id: 101,
        name: 'Snipe Dock 101',
        asset_tag: 'SNIPE-T037-101',
        serial: 'SN-T037-101',
        model: { id: 61, name: 'WD22TB4 Dock' },
        category: { id: 41, name: 'Dock' },
        manufacturer: { id: 50, name: 'Dell' },
        status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployed' },
        supplier: { id: 80, name: 'CDW Corporation' },
        company: { id: 10, name: 'Acme Corp' },
        assigned_to: { id: 31, name: 'Bob Builder', type: 'user', email: 'bob.builder@acme.example' },
        last_checkout: { datetime: '2025-08-01 09:00:00' },
      },
    ],
    activity: [
      // Stay 1 (user - inactive licensed MSP staff user Sam Former): 2025-01-10 -> 2025-01-15
      {
        id: 700,
        action_type: 'checkout',
        action_date: { datetime: '2025-01-10 08:00:00' },
        note: 'Initial imaging by Sam',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 32, name: 'Sam Former', type: 'user', email: 'sam.former@msp.example' },
      },
      {
        id: 701,
        action_type: 'checkin from',
        action_date: { datetime: '2025-01-15 16:30:00' },
        note: 'Imaging signed off',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 32, name: 'Sam Former', type: 'user', email: 'sam.former@msp.example' },
      },
      // Stay 2 (location - Acme HQ): 2025-02-01 -> 2025-02-20
      {
        id: 702,
        action_type: 'checkout',
        action_date: { datetime: '2025-02-01 09:00:00' },
        note: 'Placed in HQ staging',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 20, name: 'Acme HQ', type: 'location' },
      },
      {
        id: 703,
        action_type: 'checkin from',
        action_date: { datetime: '2025-02-20 17:00:00' },
        note: 'Pulled from HQ staging',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 20, name: 'Acme HQ', type: 'location' },
      },
      // Stay 3 (contact - Bob Builder): consecutive checkout -> closed by Stay 4 timestamp!
      {
        id: 704,
        action_type: 'checkout',
        action_date: { datetime: '2025-03-01 10:00:00' },
        note: 'Issued to Bob for field visit',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 31, name: 'Bob Builder', type: 'user', email: 'bob.builder@acme.example' },
      },
      // Stay 4 (client - Acme Corp): 2025-04-01 -> 2025-04-15
      {
        id: 705,
        action_type: 'checkout',
        action_date: { datetime: '2025-04-01 11:00:00' },
        note: 'Held in Acme company pool',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 10, name: 'Acme Corp', type: 'company' },
      },
      {
        id: 706,
        action_type: 'checkin from',
        action_date: { datetime: '2025-04-15 14:00:00' },
        note: 'Returned from company pool',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 10, name: 'Acme Corp', type: 'company' },
      },
      // Stay 5 (asset - Dock 101 held by Laptop 100): 2025-05-01 -> 2025-05-20
      {
        id: 707,
        action_type: 'checkout',
        action_date: { datetime: '2025-05-01 09:30:00' },
        note: 'Dock attached to Laptop 100',
        item: { id: 101, name: 'Snipe Dock 101', type: 'asset' },
        target: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
      },
      {
        id: 708,
        action_type: 'checkin from',
        action_date: { datetime: '2025-05-20 18:00:00' },
        note: 'Dock detached from Laptop 100',
        item: { id: 101, name: 'Snipe Dock 101', type: 'asset' },
        target: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
      },
      // Unresolvable historical stay #1: deleted Snipe-IT user (#999) not in users feed -> warned & skipped
      {
        id: 709,
        action_type: 'checkout',
        action_date: { datetime: '2025-05-22 09:00:00' },
        note: 'Deleted user stay',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 999, name: 'Deleted User', type: 'user' },
      },
      {
        id: 710,
        action_type: 'checkin from',
        action_date: { datetime: '2025-05-25 09:00:00' },
        note: 'Deleted user return',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 999, name: 'Deleted User', type: 'user' },
      },
      // Unresolvable historical stay #2: skipped incomplete location (#22) -> warned & skipped
      {
        id: 711,
        action_type: 'checkout',
        action_date: { datetime: '2025-05-26 09:00:00' },
        note: 'Closet stay',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 22, name: 'Closet No Address', type: 'location' },
      },
      {
        id: 712,
        action_type: 'checkin from',
        action_date: { datetime: '2025-05-28 09:00:00' },
        note: 'Closet return',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 22, name: 'Closet No Address', type: 'location' },
      },
      // Unresolvable historical stay #3: departed MSP user (#33) not in Alga & unmapped -> warned & skipped
      {
        id: 713,
        action_type: 'checkout',
        action_date: { datetime: '2025-06-01 09:00:00' },
        note: 'Ghost admin bench check',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 33, name: 'Ghost Admin', type: 'user', email: 'ghost.admin@msp.example' },
      },
      {
        id: 714,
        action_type: 'checkin from',
        action_date: { datetime: '2025-06-05 17:00:00' },
        note: 'Ghost admin return',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 33, name: 'Ghost Admin', type: 'user', email: 'ghost.admin@msp.example' },
      },
      // Open checkout activity for Laptop 100 -> enriches open checkout, NOT duplicated as closed
      {
        id: 715,
        action_type: 'checkout',
        action_date: { datetime: '2025-07-01 10:00:00' },
        note: 'Current checkout to Jane',
        item: { id: 100, name: 'Snipe Laptop 100', type: 'asset' },
        target: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane.doe@acme.example' },
      },
    ],
  };
}

describe('T037 — Snipe-IT closed checkout history import & end-to-end re-run idempotency', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snipeit-t037-'));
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

  it('imports multi-stay closed history across all 5 holder kinds, warns & skips unresolvable holders, renders via getAssetCheckouts, and is 100% idempotent on full and incremental re-runs', async () => {
    const fixture = await createFixture();
    const namespace = `t037-${fixture.tenantId.slice(0, 8)}`;

    async function pullStageAndPrepareJob(
      dataset: SnipeItFeedDataset,
      label: string,
      configuration?: MigrationJobConfiguration,
    ) {
      const packagePath = path.join(workDir, `snipeit-${label}-${uuidv4().slice(0, 8)}.amp`);
      await pullAndProduceSnipeItAmp(
        {
          baseUrl: 'https://snipeit.t037.test',
          apiToken: 'test-token-t037',
          fetchImpl: createFixtureFetch(dataset),
        },
        {
          outputPath: packagePath,
          namespace,
          defaultCurrency: 'EUR',
        },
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

      return { migrationJobId, staging };
    }

    // ==================== RUN 1: Initial full import ====================
    const dataset1 = buildT037Dataset();
    const run1Config: MigrationJobConfiguration = {
      assets: {
        assetTypeMapping: { Laptop: 'workstation', Dock: 'workstation' },
      },
    };
    const { migrationJobId: job1Id, staging: staging1 } = await pullStageAndPrepareJob(
      dataset1,
      'run1',
      run1Config,
    );
    // 2 open + 5 resolvable closed + 3 unresolvable closed = 10 staged checkouts
    expect(staging1.stagedCounts.checkouts).toBe(10);

    // Configure surfaces historical-only MSP users (Sam Former + Ghost Admin)
    const configOptions1 = await loadMigrationConfigurationOptions(
      tenantDb(db, fixture.tenantId),
      db,
      job1Id,
      fixture.tenantId,
    );
    expect(configOptions1.packageCheckoutUsers.map((u) => u.key)).toEqual([
      'ghost.admin@msp.example',
      'sam.former@msp.example',
    ]);

    const preflight1 = await new MigrationPlanner(db, fixture.tenantId).preflight(job1Id);
    expect(preflight1.state).toBe('ready');
    expect(preflight1.issues.filter((i) => i.severity === 'blocking')).toEqual([]);

    // Unresolvable historical holders (deleted user #999, skipped location #22, unmapped MSP user #33) warned & skipped
    const historyWarning1 = preflight1.issues.find(
      (i) => i.code === 'CHECKOUT_HISTORY_HOLDER_UNRESOLVED',
    );
    expect(historyWarning1).toMatchObject({
      severity: 'warning',
      entityType: 'checkouts',
      recordCount: 3,
    });
    expect(preflight1.plan.find((p) => p.entityType === 'checkouts')).toEqual({
      entityType: 'checkouts',
      stagedCount: 10,
      toCreate: 7, // 2 open + 5 resolvable closed history stays
      matched: 0,
      toSkipIdentityMapped: 3, // 3 unresolvable historical stays skipped cleanly
      conflicts: 0,
      blocked: 0,
    });

    // Preview formatting includes `History (closed)` and `In YYYY-MM-DD` with zero raw UUIDs
    const preview1 = await loadMigrationPreflightRecords(db, fixture.tenantId, job1Id, {
      entityType: 'checkouts',
      limit: 50,
    });
    const samPreview = preview1.records.find((r) => r.sourceRecordId === 'history:700');
    expect(samPreview).toMatchObject({
      plannedOutcome: 'new',
      recordLabel: 'History (closed) → Sam Former',
      recordSubtitle: 'user · Out 2025-01-10 · In 2025-01-15',
    });
    expect(samPreview?.recordLabel).not.toMatch(UUID_REGEX);
    expect(samPreview?.recordSubtitle ?? '').not.toMatch(UUID_REGEX);

    const apply1 = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      job1Id,
      fixture.ownerUserId,
    );
    expect(apply1.failed).toBe(0);
    expect(apply1.cancelled).toBe(false);

    // Verify all 7 checkouts landed: 2 open + 5 closed across all 5 holder kinds
    const allCheckouts = await tenantTable(fixture.tenantId, 'checkouts').select('*');
    expect(allCheckouts).toHaveLength(7);

    const dockAsset = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_tag: 'SNIPE-T037-101' })
      .first();
    const bobContact = await tenantTable(fixture.tenantId, 'contacts')
      .where({ email: 'bob.builder@acme.example' })
      .first();
    expect(dockAsset).toBeDefined();
    expect(bobContact).toBeDefined();

    // Verify RMM asset #100 has 1 open checkout (Jane) + 4 closed stays (inactive user, location, contact, client)
    const laptopCheckouts = allCheckouts.filter((c: any) => c.item_id === fixture.rmmAssetId);
    expect(laptopCheckouts).toHaveLength(5);
    const laptopOpen = laptopCheckouts.filter((c: any) => c.state === 'open');
    const laptopClosed = laptopCheckouts.filter((c: any) => c.state === 'closed');
    expect(laptopOpen).toHaveLength(1);
    expect(laptopClosed).toHaveLength(4);

    // Current asset holder columns on RMM asset #100 reflect ONLY the open checkout (Jane)
    const refreshedLaptop = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_id: fixture.rmmAssetId })
      .first();
    expect(refreshedLaptop).toMatchObject({
      holder_kind: 'contact',
      holder_id: fixture.existingContactId,
      contact_name_id: fixture.existingContactId,
      status: 'active',
    });

    // Exact closed stay metadata check across all 5 holder kinds
    expect(
      laptopClosed.find((c: any) => c.holder_kind === 'user'),
    ).toMatchObject({
      holder_id: fixture.inactiveMspUserId,
      checkout_note: 'Initial imaging by Sam',
      checkin_note: 'Imaging signed off',
      source: 'import',
      state: 'closed',
      acceptance_state: 'not_required',
    });
    expect(
      new Date(laptopClosed.find((c: any) => c.holder_kind === 'user').checked_out_at).toISOString(),
    ).toBe('2025-01-10T08:00:00.000Z');
    expect(
      new Date(laptopClosed.find((c: any) => c.holder_kind === 'user').checked_in_at).toISOString(),
    ).toBe('2025-01-15T16:30:00.000Z');

    expect(
      laptopClosed.find((c: any) => c.holder_kind === 'location'),
    ).toMatchObject({
      holder_id: fixture.existingLocationId,
      checkout_note: 'Placed in HQ staging',
      checkin_note: 'Pulled from HQ staging',
      source: 'import',
      state: 'closed',
    });

    const bobStay = laptopClosed.find((c: any) => c.holder_kind === 'contact');
    expect(bobStay).toMatchObject({
      holder_id: bobContact.contact_name_id,
      checkout_note: 'Issued to Bob for field visit',
      checkin_note: null, // closed by consecutive checkout Stay 4
      source: 'import',
      state: 'closed',
    });
    expect(new Date(bobStay.checked_out_at).toISOString()).toBe('2025-03-01T10:00:00.000Z');
    expect(new Date(bobStay.checked_in_at).toISOString()).toBe('2025-04-01T11:00:00.000Z');

    expect(
      laptopClosed.find((c: any) => c.holder_kind === 'client'),
    ).toMatchObject({
      holder_id: fixture.clientAcmeId,
      checkout_note: 'Held in Acme company pool',
      checkin_note: 'Returned from company pool',
      source: 'import',
      state: 'closed',
    });

    // Stay 5: asset-holder closed stay on Dock 101 without altering Dock's open checkout (Bob)
    const dockCheckouts = allCheckouts.filter((c: any) => c.item_id === dockAsset.asset_id);
    expect(dockCheckouts).toHaveLength(2);
    expect(dockCheckouts.find((c: any) => c.state === 'closed')).toMatchObject({
      holder_kind: 'asset',
      holder_id: fixture.rmmAssetId,
      checkout_note: 'Dock attached to Laptop 100',
      checkin_note: 'Dock detached from Laptop 100',
      source: 'import',
      state: 'closed',
    });
    const refreshedDock = await tenantTable(fixture.tenantId, 'assets')
      .where({ asset_id: dockAsset.asset_id })
      .first();
    expect(refreshedDock).toMatchObject({
      holder_kind: 'contact',
      holder_id: bobContact.contact_name_id,
      contact_name_id: bobContact.contact_name_id,
    });

    // Verify `getAssetCheckouts` renders open + all 4 closed stays newest-first with display names!
    const ledgerView = await getAssetCheckouts(fixture.rmmAssetId);
    expect('checkouts' in ledgerView).toBe(true);
    if ('checkouts' in ledgerView) {
      expect(ledgerView.open_checkout).toMatchObject({
        holder_kind: 'contact',
        holder_name: 'Jane Doe',
        state: 'open',
      });
      expect(ledgerView.checkouts).toHaveLength(5);
      expect(ledgerView.checkouts.map((c) => c.holder_name)).toEqual([
        'Jane Doe',
        'Acme Corp',
        'Bob Builder',
        'Acme HQ',
        'Sam Former',
      ]);
      expect(ledgerView.checkouts.map((c) => c.state)).toEqual([
        'open',
        'closed',
        'closed',
        'closed',
        'closed',
      ]);
    }

    // Verify migration_identity_mappings recorded EVERY written entity type
    const allMappings = await tenantTable(fixture.tenantId, 'migration_identity_mappings').select('*');
    const mappingsByEntity = new Map<string, any[]>();
    for (const m of allMappings) {
      const list = mappingsByEntity.get(m.entity_type) ?? [];
      list.push(m);
      mappingsByEntity.set(m.entity_type, list);
    }
    expect(mappingsByEntity.get('organizations')?.map((m) => m.source_record_id).sort()).toEqual(['10', '11']);
    expect(mappingsByEntity.get('locations')?.map((m) => m.source_record_id).sort()).toEqual(['20', '21']);
    expect(mappingsByEntity.get('contacts')?.map((m) => m.source_record_id).sort()).toEqual(['30', '31']);
    expect(mappingsByEntity.get('assets')?.map((m) => m.source_record_id).sort()).toEqual(['100', '101']);
    // Matched RMM asset #100 recorded its Snipe-IT external identity mapping
    expect(mappingsByEntity.get('assets')?.find((m) => m.source_record_id === '100')).toMatchObject({
      target_entity_type: 'asset',
      target_entity_id: fixture.rmmAssetId,
    });
    expect(mappingsByEntity.get('checkouts')?.map((m) => m.source_record_id).sort()).toEqual([
      'history:700',
      'history:702',
      'history:704',
      'history:705',
      'history:707',
      'open:asset:100',
      'open:asset:101',
    ]);

    const countsAfterRun1 = await snapshotRowCounts(fixture.tenantId);

    // ==================== RUN 2: Full re-run idempotency (F084) ====================
    // Run WITHOUT supplying asset configuration to prove already-mapped assets never spuriously block!
    const { migrationJobId: job2Id } = await pullStageAndPrepareJob(dataset1, 'run2');

    const preflight2 = await new MigrationPlanner(db, fixture.tenantId).preflight(job2Id);
    expect(preflight2.state).toBe('ready');
    expect(preflight2.issues.filter((i) => i.severity === 'blocking')).toEqual([]);

    for (const entityPlan of preflight2.plan) {
      expect(entityPlan.toCreate, `${entityPlan.entityType}.toCreate`).toBe(0);
      expect(entityPlan.matched, `${entityPlan.entityType}.matched`).toBe(0);
      expect(entityPlan.conflicts, `${entityPlan.entityType}.conflicts`).toBe(0);
      expect(entityPlan.blocked, `${entityPlan.entityType}.blocked`).toBe(0);
      expect(entityPlan.toSkipIdentityMapped, `${entityPlan.entityType}.toSkipIdentityMapped`).toBe(
        entityPlan.stagedCount,
      );
    }

    // Preview on Run 2 hydrates skipped identity-mapped checkout targets cleanly with zero raw UUIDs
    const preview2 = await loadMigrationPreflightRecords(db, fixture.tenantId, job2Id, {
      entityType: 'checkouts',
      outcome: 'skipped',
      limit: 50,
    });
    const skippedOpenLaptop = preview2.records.find((r) => r.sourceRecordId === 'open:asset:100');
    expect(skippedOpenLaptop?.plannedMatchKey).toBe('identity_mapping');
    expect(skippedOpenLaptop?.plannedTargetEntityType).toBe('checkout');
    expect(skippedOpenLaptop?.targetDisplayName).toBe('Open checkout → Jane Doe');
    expect(skippedOpenLaptop?.targetDisplayName).not.toMatch(UUID_REGEX);
    expect(skippedOpenLaptop?.targetSubtitle ?? '').not.toMatch(UUID_REGEX);

    const skippedClosedSam = preview2.records.find((r) => r.sourceRecordId === 'history:700');
    expect(skippedClosedSam?.plannedMatchKey).toBe('identity_mapping');
    expect(skippedClosedSam?.plannedTargetEntityType).toBe('checkout');
    expect(skippedClosedSam?.targetDisplayName).toBe('History (closed) → Sam Former');
    expect(skippedClosedSam?.targetSubtitle).toContain('Out 2025-01-10');
    expect(skippedClosedSam?.targetSubtitle).toContain('In 2025-01-15');

    const apply2 = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      job2Id,
      fixture.ownerUserId,
    );
    expect(apply2.created).toBe(0);
    expect(apply2.failed).toBe(0);
    expect(apply2.cancelled).toBe(false);

    // Strictly zero new rows across EVERY single table
    const countsAfterRun2 = await snapshotRowCounts(fixture.tenantId);
    expect(countsAfterRun2).toEqual(countsAfterRun1);

    // ==================== RUN 3: Incremental re-run (+1 new closed stay) ====================
    const dataset3: SnipeItFeedDataset = {
      ...dataset1,
      activity: [
        ...dataset1.activity,
        {
          id: 720,
          action_type: 'checkout',
          action_date: { datetime: '2025-06-10 08:30:00' },
          note: 'Incremental historical stay for Jane',
          item: { id: 101, name: 'Snipe Dock 101', type: 'asset' },
          target: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane.doe@acme.example' },
        },
        {
          id: 721,
          action_type: 'checkin from',
          action_date: { datetime: '2025-06-15 17:45:00' },
          note: 'Returned dock after incremental stay',
          item: { id: 101, name: 'Snipe Dock 101', type: 'asset' },
          target: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane.doe@acme.example' },
        },
      ],
    };

    const { migrationJobId: job3Id } = await pullStageAndPrepareJob(dataset3, 'run3');
    const preflight3 = await new MigrationPlanner(db, fixture.tenantId).preflight(job3Id);
    expect(preflight3.state).toBe('ready');
    expect(preflight3.issues.filter((i) => i.severity === 'blocking')).toEqual([]);

    for (const entityPlan of preflight3.plan) {
      if (entityPlan.entityType === 'checkouts') {
        expect(entityPlan.toCreate).toBe(1);
        expect(entityPlan.toSkipIdentityMapped).toBe(10);
      } else {
        expect(entityPlan.toCreate).toBe(0);
        expect(entityPlan.toSkipIdentityMapped).toBe(entityPlan.stagedCount);
      }
    }

    const apply3 = await new MigrationDomainApplier(db, fixture.tenantId).applyJob(
      job3Id,
      fixture.ownerUserId,
    );
    expect(apply3.created).toBe(1);
    expect(apply3.failed).toBe(0);
    expect(apply3.cancelled).toBe(false);

    const countsAfterRun3 = await snapshotRowCounts(fixture.tenantId);
    expect(countsAfterRun3).toEqual({
      ...countsAfterRun1,
      checkouts: countsAfterRun1.checkouts + 1,
      migration_identity_mappings: countsAfterRun1.migration_identity_mappings + 1,
    });

    const incrementalCheckout = await tenantTable(fixture.tenantId, 'checkouts')
      .where({ item_id: dockAsset.asset_id, checkout_note: 'Incremental historical stay for Jane' })
      .first();
    expect(incrementalCheckout).toMatchObject({
      holder_kind: 'contact',
      holder_id: fixture.existingContactId,
      checkin_note: 'Returned dock after incremental stay',
      source: 'import',
      state: 'closed',
    });
    expect(new Date(incrementalCheckout.checked_out_at).toISOString()).toBe('2025-06-10T08:30:00.000Z');
    expect(new Date(incrementalCheckout.checked_in_at).toISOString()).toBe('2025-06-15T17:45:00.000Z');
  }, HOOK_TIMEOUT);
});
