/**
 * The Salesbuildr migration and every query the sync and the mapping manager
 * run, on plain PostgreSQL and (TEST_DB_BACKEND=citus) on real Citus, with the
 * tables distributed the way hosted production has them: `client_locations` is
 * local to the coordinator while `clients` is distributed.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { knex, type Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import salesbuildr, { SALESBUILDR_DEFAULT_API_KEY, type SalesbuildrEmulatorCore } from '@alga-psa/emulator-salesbuildr';
import { SalesbuildrClient, overrideTransport } from '@alga-psa/ee-salesbuildr/lib/client';
import { confirmSingleMatches, decideRecord, listRecords, settingsChoices, validateSettings } from '@alga-psa/ee-salesbuildr/lib/admin';
import { countLinks } from '@alga-psa/ee-salesbuildr/lib/links';
import {
  activateSalesbuildr, claimSalesbuildrRun, completeSalesbuildrSetup, deactivateSalesbuildr, finishSalesbuildrRun, getSalesbuildrIntegration,
  heartbeatSalesbuildrRun, listSalesbuildrScheduleStates, releaseSalesbuildrRun, saveSalesbuildrConnection, saveSalesbuildrSettings,
} from '@alga-psa/ee-salesbuildr/lib/repository';
import { SalesbuildrSyncRun } from '@alga-psa/ee-salesbuildr/lib/sync';
import { wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const migration = createRequire(import.meta.url)(
  '../../../ee/server/migrations/20261217130000_create_salesbuildr_integrations.cjs'
) as { up: (db: Knex) => Promise<void>; down: (db: Knex) => Promise<void> };
const inboundMigration = createRequire(import.meta.url)(
  '../../../ee/server/migrations/20261224180000_create_salesbuildr_inbound_records.cjs'
) as typeof migration;

const citus = process.env.TEST_DB_BACKEND === 'citus';
const database = `salesbuildr_test_${randomUUID().replaceAll('-', '')}`;
const tenant = randomUUID();
const otherTenant = randomUUID();
const HOST = 'https://acme.salesbuildr.com';
const scope = { tenant, realm: HOST };

const DISTRIBUTED = ['clients', 'contacts', 'contact_phone_numbers', 'service_catalog', 'service_prices', 'catalog_price_books', 'service_categories',
  'product_inventory_settings', 'stock_levels', 'stock_locations', 'migration_identity_mappings', 'migration_jobs', 'migration_record_outcomes',
  'default_billing_settings', 'tenant_external_entity_mappings'];

let admin: Knex;
let db: Knex;
let host: EmulatorHost;
let core: SalesbuildrEmulatorCore;
let base: string;
const appUser = process.env.DB_USER_SERVER;

const client = () => new SalesbuildrClient({ base, apiKey: SALESBUILDR_DEFAULT_API_KEY, transport: overrideTransport });
async function run() {
  const integration = (await getSalesbuildrIntegration(db, tenant))!;
  core.requests.length = 0;
  return new SalesbuildrSyncRun({ knex: db, integration, client: client(), deadline: Date.now() + 60_000 }).run();
}
/** The knex handle of a process that dies as it distributes the table. */
const stopsBeforeDistribute = () => new Proxy(db, {
  get: (target, key) => key === 'raw'
    ? (sql: string, ...rest: any[]) => {
      if (sql.includes('create_distributed_table')) throw new Error('worker lost');
      return (target.raw as any)(sql, ...rest);
    }
    : (target as any)[key],
});
const constraints = async (table: string) => (await db.raw(
  'SELECT conname FROM pg_constraint WHERE conrelid = ?::regclass ORDER BY conname', [table],
)).rows.map((row: { conname: string }) => row.conname);
const distributed = async (table: string) => citus
  && (await db.raw('SELECT 1 FROM pg_dist_partition WHERE logicalrelid = ?::regclass', [table])).rows.length === 1;

beforeAll(async () => {
  wireLocalTestDbEnv();
  const connection = {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER_ADMIN || 'postgres',
    password: process.env.DB_PASSWORD_ADMIN || 'postpass123',
  };
  // The throwaway server has no application role for the migration's GRANT.
  process.env.DB_USER_SERVER = connection.user;
  admin = knex({ client: 'pg', connection: { ...connection, database: 'postgres' } });
  await admin.raw('CREATE DATABASE ??', [database]);
  db = knex({ client: 'pg', connection: { ...connection, database } });
  await db.raw(`
    CREATE TABLE tenants (tenant uuid PRIMARY KEY, suspended_at timestamptz);
    CREATE TABLE clients (tenant uuid, client_id uuid, client_name text, url text, tax_id_number text, lifecycle_status text DEFAULT 'active',
      default_currency_code text, is_inactive boolean DEFAULT false, merged_into_client_id uuid, PRIMARY KEY (tenant, client_id));
    CREATE TABLE client_locations (tenant uuid, location_id uuid, client_id uuid, location_name text, address_line1 text, address_line2 text,
      address_line3 text, city text, state_province text, postal_code text, country_code text, phone text, is_billing_address boolean,
      is_default boolean, is_active boolean DEFAULT true, PRIMARY KEY (location_id, tenant));
    CREATE TABLE contacts (tenant uuid, contact_name_id uuid, client_id uuid, full_name text, email text, is_inactive boolean, PRIMARY KEY (tenant, contact_name_id));
    CREATE TABLE contact_phone_numbers (tenant uuid, contact_phone_number_id uuid, contact_name_id uuid, phone_number text, canonical_type text,
      is_default boolean, display_order integer, PRIMARY KEY (tenant, contact_phone_number_id));
    CREATE TABLE service_catalog (tenant uuid, service_id uuid, service_name text, description text, sku text, item_kind text, is_active boolean,
      category_id uuid, default_rate bigint, unit_of_measure text, billing_method text, cost bigint, cost_currency text, vendor text, manufacturer text,
      is_license boolean DEFAULT false, license_term text, license_billing_cadence text, PRIMARY KEY (tenant, service_id));
    CREATE TABLE service_prices (tenant uuid, price_id uuid, service_id uuid, currency_code text, rate integer, effective_date date,
      display_order smallint DEFAULT 0, is_retired boolean DEFAULT false, price_book_id uuid, PRIMARY KEY (tenant, price_id));
    CREATE TABLE catalog_price_books (tenant uuid, price_book_id uuid, status text, PRIMARY KEY (tenant, price_book_id));
    CREATE TABLE service_categories (tenant uuid, category_id uuid, category_name text, is_active boolean DEFAULT true, display_order integer DEFAULT 0, PRIMARY KEY (tenant, category_id));
    CREATE TABLE product_inventory_settings (tenant uuid, service_id uuid, track_stock boolean, is_serialized boolean DEFAULT false, is_kit boolean DEFAULT false,
      average_cost bigint, cost_currency text, PRIMARY KEY (tenant, service_id));
    CREATE TABLE stock_levels (tenant uuid, service_id uuid, location_id uuid, quantity_on_hand integer, reserved_quantity integer, held_quantity integer,
      PRIMARY KEY (tenant, service_id, location_id));
    CREATE TABLE stock_locations (tenant uuid, location_id uuid, name text, is_active boolean, client_id uuid, PRIMARY KEY (tenant, location_id));
    CREATE TABLE migration_identity_mappings (tenant uuid, migration_identity_mapping_id uuid, namespace text, source_record_id text, target_entity_type text,
      target_entity_id uuid, PRIMARY KEY (tenant, migration_identity_mapping_id));
    CREATE TABLE migration_jobs (tenant uuid, migration_job_id uuid, price_book_id uuid, PRIMARY KEY (tenant, migration_job_id));
    CREATE TABLE migration_record_outcomes (tenant uuid, migration_record_outcome_id uuid, migration_job_id uuid, action text, target_entity_type text,
      target_entity_id uuid, PRIMARY KEY (tenant, migration_record_outcome_id));
    CREATE TABLE default_billing_settings (tenant uuid PRIMARY KEY, default_currency_code text);
    CREATE TABLE tenant_external_entity_mappings (id uuid DEFAULT gen_random_uuid(), tenant uuid, integration_type varchar(50) NOT NULL, alga_entity_type varchar(50) NOT NULL,
      alga_entity_id varchar(255) NOT NULL, external_entity_id varchar(255) NOT NULL, external_realm_id varchar(255), sync_status varchar(20), last_synced_at timestamptz,
      metadata jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz, PRIMARY KEY (id, tenant));
  `);
  if (citus) {
    await db.raw('CREATE EXTENSION IF NOT EXISTS citus');
    await db.raw("SELECT create_distributed_table('tenants', 'tenant')");
    for (const table of DISTRIBUTED) await db.raw(`SELECT create_distributed_table('${table}', 'tenant', colocate_with => 'tenants')`);
  }
  await db.raw(`CREATE UNIQUE INDEX idx_unique_alga_mapping ON tenant_external_entity_mappings
    (tenant, integration_type, alga_entity_type, alga_entity_id, COALESCE(external_realm_id, ''::character varying))`);
  await db.raw(`CREATE UNIQUE INDEX idx_unique_external_mapping ON tenant_external_entity_mappings
    (tenant, integration_type, alga_entity_type, external_entity_id, COALESCE(external_realm_id, ''::character varying)) WHERE deleted_at IS NULL`);
  for (const id of [tenant, otherTenant]) await db('tenants').insert({ tenant: id });

  host = new EmulatorHost({ emulators: [salesbuildr], controlPort: 0, ports: { salesbuildr: 0 } });
  const { ports } = await host.start();
  base = `http://127.0.0.1:${ports.salesbuildr}/public-api`;
  core = host.instance('salesbuildr').core as SalesbuildrEmulatorCore;
  core.clear();
}, 120_000);

afterAll(async () => {
  if (appUser === undefined) delete process.env.DB_USER_SERVER;
  else process.env.DB_USER_SERVER = appUser;
  await host?.stop();
  await db?.destroy();
  try {
    await admin?.raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [database]);
  } finally {
    await admin?.destroy();
  }
});

// The sync tests need the table the migration test creates.
describe('salesbuildr', { shuffle: false }, () => {
describe('migration', () => {
  it('finishes on the next run after stopping between create and distribute', async () => {
    const stopped = stopsBeforeDistribute();
    if (citus) await expect(migration.up(stopped)).rejects.toThrow('worker lost');
    else await migration.up(stopped);
    expect(await db.schema.hasTable('salesbuildr_integrations')).toBe(true);
    expect(await distributed('salesbuildr_integrations')).toBe(false);

    await migration.up(db);
    await migration.up(db);
    expect(await distributed('salesbuildr_integrations')).toBe(citus);
    expect(await constraints('salesbuildr_integrations')).toEqual([
      'salesbuildr_integrations_pkey', 'salesbuildr_integrations_tenant_foreign', 'salesbuildr_integrations_tenant_unique',
    ]);
  });

  it('adds the inbound records and the webhook state, and finishes after a stop', async () => {
    const stopped = stopsBeforeDistribute();
    if (citus) await expect(inboundMigration.up(stopped)).rejects.toThrow('worker lost');
    else await inboundMigration.up(stopped);
    expect(await distributed('salesbuildr_inbound_records')).toBe(false);

    await inboundMigration.up(db);
    await inboundMigration.up(db);
    expect(await distributed('salesbuildr_inbound_records')).toBe(citus);
    expect(await constraints('salesbuildr_inbound_records')).toEqual([
      'salesbuildr_inbound_records_pkey', 'salesbuildr_inbound_records_tenant_foreign',
    ]);
    expect(await db.schema.hasColumn('salesbuildr_integrations', 'webhook_last_received_at')).toBe(true);

    await inboundMigration.down(db);
    expect(await db.schema.hasTable('salesbuildr_inbound_records')).toBe(false);
    expect(await db.schema.hasColumn('salesbuildr_integrations', 'webhook_last_event')).toBe(false);
    await inboundMigration.up(db);
    expect(await distributed('salesbuildr_inbound_records')).toBe(citus);
  });
});

describe('sync and mapping queries', { shuffle: false }, () => {
  it('upserts one connection per tenant and claims one run', async () => {
    for (const id of [tenant, otherTenant]) await db.transaction((trx) => saveSalesbuildrConnection(trx, id, HOST));
    const saved = await db.transaction((trx) => saveSalesbuildrConnection(trx, tenant, HOST));
    expect(await activateSalesbuildr(db, { ...saved, updated_at: new Date(0) })).toBe(false);
    expect(await activateSalesbuildr(db, saved)).toBe(true);
    const { integration_id } = saved;
    expect(await claimSalesbuildrRun(db, tenant, integration_id, 'a', 'a:1')).toBe(true);
    expect(await claimSalesbuildrRun(db, tenant, integration_id, 'b', 'b:1')).toBe(false);
    expect(await claimSalesbuildrRun(db, tenant, integration_id, 'a', 'a:2')).toBe(true);
    expect(await heartbeatSalesbuildrRun(db, tenant, 'a:1', null)).toBe(false);
    expect(await heartbeatSalesbuildrRun(db, tenant, 'a:2', { phase: 'client', afterId: null })).toBe(true);
    await releaseSalesbuildrRun(db, tenant, 'a:2', null);
    expect((await listSalesbuildrScheduleStates(db)).map((state) => [state.tenant, state.is_active]).sort()).toEqual([[tenant, true], [otherTenant, false]].sort());
  });

  it('runs a full first sync, a full compare and every screen query', async () => {
    const category = core.createCategory({ name: 'Hardware' });
    const categoryId = randomUUID();
    const locationId = randomUUID();
    const clientId = randomUUID();
    const matchedId = randomUUID();
    const contactId = randomUUID();
    const products = Array.from({ length: 6 }, () => randomUUID());
    const draft = randomUUID();
    const live = randomUUID();
    await db('clients').insert([
      { tenant, client_id: clientId, client_name: 'Fresh', default_currency_code: 'USD' },
      { tenant, client_id: matchedId, client_name: 'Known', default_currency_code: 'USD' },
      { tenant: otherTenant, client_id: randomUUID(), client_name: 'Other tenant', default_currency_code: 'USD' },
    ]);
    await db('client_locations').insert({ tenant, location_id: randomUUID(), client_id: clientId, address_line1: '1 St', city: 'Oz', country_code: 'US', is_default: true });
    await db('migration_identity_mappings').insert({ tenant, migration_identity_mapping_id: randomUUID(), namespace: 'halopsa:x', source_record_id: '7', target_entity_type: 'client', target_entity_id: matchedId });
    await db('contacts').insert({ tenant, contact_name_id: contactId, client_id: clientId, full_name: 'Alice Liddell', email: 'a@oz.test', is_inactive: false });
    await db('contact_phone_numbers').insert({ tenant, contact_phone_number_id: randomUUID(), contact_name_id: contactId, phone_number: '1', canonical_type: 'work', is_default: true, display_order: 0 });
    await db('service_categories').insert({ tenant, category_id: categoryId, category_name: 'Hardware' });
    await db('service_catalog').insert(products.map((service_id, index) => ({
      tenant, service_id, service_name: `P${index}`, sku: `S-${index}`, item_kind: 'product', is_active: true, category_id: categoryId, default_rate: 1000,
      cost: 500, cost_currency: 'USD', billing_method: 'usage',
    })));
    await db('catalog_price_books').insert([{ tenant, price_book_id: draft, status: 'draft' }, { tenant, price_book_id: live, status: 'scheduled' }]);
    await db('service_prices').insert([
      { tenant, price_id: randomUUID(), service_id: products[0], currency_code: 'USD', rate: 1500, effective_date: '2020-01-01', price_book_id: live },
      { tenant, price_id: randomUUID(), service_id: products[0], currency_code: 'USD', rate: 9999, effective_date: '2021-01-01', price_book_id: draft },
    ]);
    await db('stock_locations').insert({ tenant, location_id: locationId, name: 'Main', is_active: true });
    await db('product_inventory_settings').insert({ tenant, service_id: products[0], track_stock: true, average_cost: 400, cost_currency: 'USD' });
    await db('stock_levels').insert({ tenant, service_id: products[0], location_id: locationId, quantity_on_hand: 9, reserved_quantity: 1, held_quantity: 1 });
    const known = core.seed('company', { name: 'Renamed', externalIdentifiers: { halo: '7' } });

    expect((await settingsChoices(db, tenant, { locations: true })).locations).toEqual([{ id: locationId, name: 'Main' }]);
    const settings = await validateSettings(db, tenant, { categoryMap: { [categoryId]: category.id }, stock: { locationIds: [locationId] } });
    await saveSalesbuildrSettings(db, tenant, settings);

    expect(await run()).toMatchObject({ status: 'completed' });
    expect((await listRecords(db, scope, 'client', { filter: 'review', page: 1, pageSize: 10, onlyIds: null })).rows).toEqual([expect.objectContaining({ algaId: matchedId })]);
    expect(await confirmSingleMatches(db, scope, 'client', [matchedId])).toEqual({ confirmed: 1, remaining: false });
    expect(await completeSalesbuildrSetup(db, tenant)).toBe(true);

    expect(await run()).toMatchObject({ status: 'completed' });
    expect(core.records.company.get(known.id)!.externalIdentifier).toBe(`alga-${matchedId}`);
    expect(core.findByExt('contact', `alga-${contactId}`)).toMatchObject({ phone: '1' });
    expect(core.findByExt('product', `alga-${products[0]}`)).toMatchObject({ price: 15 });
    expect(core.findByExt('product', `alga-${products[1]}`)).toMatchObject({ price: 10 });
    expect(core.inventories.get(core.findByExt('product', `alga-${products[0]}`)!.id)).toEqual([{ costPrice: 4, quantity: 7 }]);
    expect(await countLinks(db, scope)).toMatchObject({ client: { linked: 2 }, contact: { linked: 1 }, service: { linked: 6 } });

    expect(await run()).toMatchObject({ status: 'completed' });
    expect(core.requests).toEqual([]);

    await db('contacts').where({ tenant, contact_name_id: contactId }).delete();
    await decideRecord(db, scope, 'service', products[5], { type: 'exclude' });
    expect(await run()).toMatchObject({ status: 'completed' });
    expect(core.findByExt('contact', `alga-${contactId}`)!.isActive).toBe(false);
    for (const filter of ['all', 'review', 'pending', 'linked', 'attention', 'excluded'] as const) {
      await listRecords(db, scope, 'service', { filter, page: 1, pageSize: 10, onlyIds: null });
      await listRecords(db, scope, 'contact', { filter, page: 1, pageSize: 10, onlyIds: [contactId] });
    }
    const integration = (await getSalesbuildrIntegration(db, tenant))!;
    await claimSalesbuildrRun(db, tenant, integration.integration_id, 'z', 'z:1');
    expect(await finishSalesbuildrRun(db, tenant, 'z:1', { status: 'completed', errorCode: null, resume: null, results: {} })).toBe(true);
    await deactivateSalesbuildr(db, tenant);
    expect((await getSalesbuildrIntegration(db, otherTenant))!.host).toBe(HOST);
  }, 60_000);
});
});
