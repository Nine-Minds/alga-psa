import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { knex, type Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { wireLocalTestDbEnv } from '../../test-utils/dbConfig';
import { loadPublishedCatalogRates } from "../../../packages/billing/src/lib/catalog/publishedPriceBookRows";
import { loadContractLineServiceRoster } from '../../../packages/billing/src/lib/billing/contractLineServiceRoster';
import { ensureContractLineServiceConfiguration } from '../../../shared/billingClients/ensureContractLineServiceConfiguration';

const migration = createRequire(import.meta.url)('../20270101000000_repair_contract_line_service_configurations.cjs') as {
  up: (knex: Knex) => Promise<void>;
  repairTenant: (knex: Knex, tenant: string, options?: { today?: string }) => Promise<unknown>;
};
const forward = createRequire(import.meta.url)('../20270101010000_persist_usage_pool_only_configurations.cjs') as typeof migration;
const bucketRepair = createRequire(import.meta.url)('../20270101020000_repair_legacy_bucket_memberships.cjs') as Pick<typeof migration, 'up'> & {
  repairLiveTenant: (knex: Knex, tenant: string, options?: { today?: string }) => Promise<unknown>;
};
const citus = process.env.TEST_DB_BACKEND === 'citus';
const database = `line_roster_test_${randomUUID().replaceAll('-', '')}`;
const tenant = randomUUID();
const neighbor = randomUUID();
const lineId = randomUUID();
const contractId = randomUUID();
const orphan = randomUUID();
const configured = randomUUID();
const unresolved = randomUUID();
const nonHourlyLines = (['Fixed', 'Usage'] as const).map((type) => ({ type, id: randomUUID() }));
const usageLine = nonHourlyLines[1].id;
const catchAllUsageLine = randomUUID();
const poolOnly = { tenant, contract_line_id: usageLine, service_id: configured };
const catchAllOrphan = { tenant, contract_line_id: catchAllUsageLine, service_id: orphan };
let admin: Knex;
let db: Knex;

beforeAll(async () => {
  wireLocalTestDbEnv();
  const connection = {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER_ADMIN || 'postgres',
    password: process.env.DB_PASSWORD_ADMIN || 'postpass123',
  };
  admin = knex({ client: 'pg', connection: { ...connection, database: 'postgres' } });
  await admin.raw('CREATE DATABASE ??', [database]);
  db = knex({ client: 'pg', connection: { ...connection, database } });
  await db.raw(`
    CREATE TABLE tenants (tenant uuid PRIMARY KEY);
    CREATE TABLE billing_semantics_locks (tenant uuid PRIMARY KEY);
    CREATE TABLE contracts (tenant uuid, contract_id uuid, currency_code text NOT NULL,
      is_system_managed_default boolean DEFAULT false, PRIMARY KEY (tenant, contract_id));
    CREATE TABLE contract_lines (tenant uuid, contract_line_id uuid, contract_id uuid,
      contract_line_type text NOT NULL, PRIMARY KEY (tenant, contract_line_id));
    CREATE TABLE service_catalog (tenant uuid, service_id uuid, service_name text, item_kind text,
      custom_service_type_id uuid, default_rate numeric, PRIMARY KEY (tenant, service_id));
    CREATE TABLE service_types (tenant uuid, id uuid, name text, PRIMARY KEY (tenant, id));
    CREATE TABLE contract_line_services (tenant uuid, contract_line_id uuid, service_id uuid,
      custom_rate numeric, quantity integer, PRIMARY KEY (tenant, contract_line_id, service_id));
    CREATE TABLE contract_line_service_configuration (tenant uuid, config_id uuid DEFAULT gen_random_uuid(),
      contract_line_id uuid NOT NULL, service_id uuid NOT NULL, configuration_type text NOT NULL,
      custom_rate numeric, quantity integer, PRIMARY KEY (tenant, config_id));
    CREATE TABLE contract_line_service_hourly_configs (tenant uuid, config_id uuid, hourly_rate numeric NOT NULL,
      hourly_rate_explicit_zero boolean NOT NULL DEFAULT false,
      minimum_billable_time integer NOT NULL, round_up_to_nearest integer NOT NULL, PRIMARY KEY (tenant, config_id));
    CREATE TABLE contract_template_lines (tenant uuid, template_line_id uuid, line_type text, PRIMARY KEY (tenant, template_line_id));
    CREATE TABLE contract_template_line_services (tenant uuid, template_line_id uuid, service_id uuid,
      PRIMARY KEY (tenant, template_line_id, service_id));
    CREATE TABLE contract_template_line_service_configuration (tenant uuid, config_id uuid DEFAULT gen_random_uuid(),
      template_line_id uuid, service_id uuid, configuration_type text, custom_rate numeric, quantity integer,
      PRIMARY KEY (tenant, config_id));
    CREATE TABLE contract_template_line_service_hourly_config (tenant uuid, config_id uuid, hourly_rate numeric, PRIMARY KEY (tenant, config_id));
    CREATE TABLE contract_line_service_fixed_config (tenant uuid, config_id uuid, pricing_basis text,
      base_rate numeric, PRIMARY KEY (tenant, config_id));
    CREATE TABLE contract_line_service_usage_config (tenant uuid, config_id uuid,
      measurement_mode text DEFAULT 'additive', PRIMARY KEY (tenant, config_id));
    CREATE TABLE contract_line_buckets (tenant uuid, bucket_id uuid, contract_line_id uuid,
      covers_all_services boolean NOT NULL DEFAULT false, PRIMARY KEY (tenant, bucket_id));
    CREATE TABLE contract_line_bucket_services (tenant uuid, bucket_id uuid, contract_line_id uuid,
      service_id uuid, PRIMARY KEY (tenant, bucket_id, service_id));
    CREATE TABLE catalog_price_books (tenant uuid, price_book_id uuid, status text, PRIMARY KEY (tenant, price_book_id));
    CREATE TABLE service_prices (tenant uuid, service_id uuid, currency_code text, effective_date date,
      rate integer, is_retired boolean DEFAULT false, price_book_id uuid, display_order integer DEFAULT 0,
      PRIMARY KEY (tenant, service_id, currency_code, effective_date));
  `);
  if (citus) {
    await db.raw('CREATE EXTENSION IF NOT EXISTS citus');
    await db.raw("SET citus.shard_count = 4");
    for (const table of [
      'tenants', 'billing_semantics_locks', 'contracts', 'contract_lines', 'service_catalog', 'service_types',
      'contract_line_services', 'contract_line_service_configuration', 'contract_line_service_hourly_configs',
      'contract_line_buckets', 'contract_line_bucket_services',
      'contract_line_service_fixed_config', 'contract_line_service_usage_config', 'catalog_price_books', 'service_prices',
    ]) {
      await db.raw("SELECT create_distributed_table(?, 'tenant')", [table]);
    }
  }
  for (const id of [tenant, neighbor]) {
    await db('tenants').insert({ tenant: id });
    await db('contracts').insert({ tenant: id, contract_id: contractId, currency_code: 'CAD' });
    await db('contract_lines').insert({ tenant: id, contract_line_id: lineId, contract_id: contractId, contract_line_type: 'Hourly' });
    await db('service_catalog').insert([orphan, configured, unresolved].map((service_id) => ({
      tenant: id, service_id, service_name: service_id, item_kind: 'service', default_rate: 99999,
    })));
  }
  await db('contract_line_services').insert([orphan, configured, unresolved].map((service_id) => ({
    tenant, contract_line_id: lineId, service_id,
  })));
  for (const { id, type } of nonHourlyLines) {
    await db('contract_lines').insert({ tenant, contract_line_id: id, contract_id: contractId, contract_line_type: type });
    await db('contract_line_services').insert({ tenant, contract_line_id: id, service_id: orphan });
  }
  await db('contract_lines').insert([
    { tenant, contract_id: contractId, contract_line_id: catchAllUsageLine, contract_line_type: 'Usage' },
    { tenant: neighbor, contract_id: contractId, contract_line_id: usageLine, contract_line_type: 'Usage' },
  ]);
  await db('contract_line_services').insert([poolOnly, catchAllOrphan]);
  const poolId = randomUUID();
  await db('contract_line_buckets').insert([
    { tenant, bucket_id: poolId, contract_line_id: usageLine },
    { tenant, bucket_id: randomUUID(), contract_line_id: catchAllUsageLine, covers_all_services: true },
    { tenant: neighbor, bucket_id: poolId, contract_line_id: usageLine, covers_all_services: true },
  ]);
  await db('contract_line_bucket_services').insert({ ...poolOnly, bucket_id: poolId });
  await db('service_prices').insert([
    { tenant, service_id: orphan, currency_code: 'CAD', effective_date: '2020-01-01', rate: 13700 },
    { tenant, service_id: orphan, currency_code: 'USD', effective_date: '2020-01-01', rate: 10200 },
    { tenant: neighbor, service_id: orphan, currency_code: 'CAD', effective_date: '2020-01-01', rate: 7500 },
  ]);
  const config = { tenant, config_id: randomUUID(), contract_line_id: lineId, service_id: configured, configuration_type: 'Hourly' };
  await db('contract_line_service_configuration').insert([
    config,
    { ...config, config_id: randomUUID(), configuration_type: 'Bucket' },
    { ...config, tenant: neighbor, service_id: orphan },
  ]);
  await db('contract_line_service_hourly_configs').insert({
    tenant, config_id: config.config_id, hourly_rate: 0, hourly_rate_explicit_zero: true, minimum_billable_time: 15, round_up_to_nearest: 15,
  });
}, 60_000);

afterAll(async () => {
  await db?.destroy();
  await admin?.raw('DROP DATABASE IF EXISTS ??', [database]);
  await admin?.destroy();
});

const roster = () => loadContractLineServiceRoster(db, tenant, lineId, 'Hourly', 'CAD', '2026-12-26');

describe('contract line service membership repair', () => {
  it('completes newly attached legacy Bucket members without creating pools', async () => {
    await bucketRepair.up(db);
    const id = randomUUID();
    const identity = { tenant, contract_line_id: id, service_id: orphan };
    await db('contract_lines').insert({ tenant, contract_line_id: id, contract_id: contractId, contract_line_type: 'Bucket' });
    try {
      await db.transaction(async (trx) => {
        await trx('contract_line_services').insert({ ...identity, quantity: 3 });
        await ensureContractLineServiceConfiguration(trx, tenant, id, orphan);
        await ensureContractLineServiceConfiguration(trx, tenant, id, orphan);
      });
      expect(await db('contract_line_service_configuration').where(identity)).toEqual([
        expect.objectContaining({ configuration_type: 'Bucket', bucket_membership_only: true, custom_rate: null }),
      ]);
      expect(await db('contract_line_buckets').where({ tenant, contract_line_id: id })).toEqual([]);
    } finally {
      await db('contract_line_service_configuration').where(identity).delete();
      await db('contract_line_services').where(identity).delete();
      await db('contract_lines').where({ tenant, contract_line_id: id }).delete();
    }
  });

  it('repairs legacy live and template Bucket members by tenant and is a no-op on rerun', async () => {
    await bucketRepair.up(db);
    const id = randomUUID();
    const missingCatalog = randomUUID();
    const authored = { tenant, config_id: randomUUID(), configuration_type: 'Usage', custom_rate: 812, quantity: 3 };
    for (const idTenant of [tenant, neighbor]) {
      await db('contract_lines').insert({ tenant: idTenant, contract_line_id: id, contract_id: contractId, contract_line_type: 'Bucket' });
      await db('contract_template_lines').insert({ tenant: idTenant, template_line_id: id, line_type: 'Bucket' });
    }
    for (const [lineIdColumn, membershipTable, configTable] of [
      ['contract_line_id', 'contract_line_services', 'contract_line_service_configuration'],
      ['template_line_id', 'contract_template_line_services', 'contract_template_line_service_configuration'],
    ]) {
      await db(membershipTable).insert([
        { tenant, [lineIdColumn]: id, service_id: orphan },
        { tenant, [lineIdColumn]: id, service_id: configured },
        { tenant, [lineIdColumn]: id, service_id: missingCatalog },
        { tenant: neighbor, [lineIdColumn]: id, service_id: orphan },
      ]);
      await db(configTable).insert([
        { ...authored, [lineIdColumn]: id, service_id: configured },
        { ...authored, tenant: neighbor, [lineIdColumn]: id, service_id: orphan },
      ]);
    }

    // A rejected batch must leave the orphan available for a clean retry.
    await db.raw('ALTER TABLE contract_line_service_configuration ADD CONSTRAINT refuse_bucket_repair CHECK (NOT bucket_membership_only) NOT VALID');
    try {
      await expect(bucketRepair.up(db)).rejects.toThrow(/refuse_bucket_repair/);
      expect(await db('contract_line_service_configuration').where({ tenant, contract_line_id: id, service_id: orphan })).toEqual([]);
    } finally {
      await db.raw('ALTER TABLE contract_line_service_configuration DROP CONSTRAINT refuse_bucket_repair');
    }

    const log = vi.spyOn(console, 'log');
    const read = () => Promise.all([
      db('contract_line_service_configuration').where({ contract_line_id: id }).orderBy(['tenant', 'config_id']),
      db('contract_template_line_service_configuration').where({ template_line_id: id }).orderBy(['tenant', 'config_id']),
    ]);
    try {
      await bucketRepair.up(db);
      expect(log).toHaveBeenNthCalledWith(1, expect.stringContaining('1 repaired, 2 skipped (already configured), 1 unresolved'));
      expect(log).toHaveBeenNthCalledWith(2, expect.stringContaining('1 repaired, 2 skipped (already configured), 1 unresolved'));
      const rows = await read();
      for (const configs of rows) {
        expect(configs).toHaveLength(3);
        expect(configs).toContainEqual(expect.objectContaining({
          tenant, service_id: orphan, configuration_type: 'Bucket', bucket_membership_only: true, custom_rate: null,
        }));
        expect(configs).toContainEqual(expect.objectContaining({
          tenant: neighbor, service_id: orphan, configuration_type: 'Usage', bucket_membership_only: false, custom_rate: '812',
        }));
      }
      await bucketRepair.up(db);
      expect(log).toHaveBeenNthCalledWith(3, expect.stringContaining('0 repaired, 3 skipped (already configured), 1 unresolved'));
      expect(log).toHaveBeenNthCalledWith(4, expect.stringContaining('0 repaired, 3 skipped (already configured), 1 unresolved'));
      expect(await read()).toEqual(rows);
    } finally {
      log.mockRestore();
      await db('contract_line_service_configuration').where({ contract_line_id: id }).delete();
      await db('contract_template_line_service_configuration').where({ template_line_id: id }).delete();
      await db('contract_line_services').where({ contract_line_id: id }).delete();
      await db('contract_template_line_services').where({ template_line_id: id }).delete();
      await db('contract_lines').where({ contract_line_id: id }).delete();
      await db('contract_template_lines').where({ template_line_id: id }).delete();
    }
  });

  it('preserves the roster, repairs within each tenant and rolls back a failed typed insert', async () => {
    const before = await roster();
    expect(before.map((row) => row.service.service_id).sort()).toEqual([orphan, configured, unresolved].sort());
    expect(before.find((row) => row.service.service_id === orphan)).toMatchObject({
      configuration: null, effectiveHourlyRate: 13700,
    });
    expect(before.find((row) => row.service.service_id === configured)).toMatchObject({
      effectiveHourlyRate: 0,
      configuration: { configuration_type: 'Hourly' },
      bucketConfiguration: { configuration_type: 'Bucket' },
    });

    const currentRates = await loadPublishedCatalogRates(db, tenant, [orphan, unresolved], 'CAD', '2026-12-26');
    expect([...currentRates]).toEqual([[orphan, 13700]]);

    const log = vi.spyOn(console, 'log');
    try {
      await migration.up(db);
      expect(log).toHaveBeenLastCalledWith(expect.stringContaining('4 repaired, 1 repaired hourly memberships without a current catalog rate, 2 Usage memberships skipped for pool coverage'));
      // Simulate a database that already recorded the original migration.
      await forward.up(db);
      expect(log).toHaveBeenLastCalledWith(expect.stringContaining('2 repaired (2 pool-only Usage)'));
      const poolConfigs = await db('contract_line_service_configuration')
        .where({ tenant, usage_pool_only: true }).orderBy('config_id');
      await forward.up(db);
      expect(log).toHaveBeenLastCalledWith(expect.stringContaining('0 repaired (0 pool-only Usage)'));
      expect(await db('contract_line_service_configuration')
        .where({ tenant, usage_pool_only: true }).orderBy('config_id')).toEqual(poolConfigs);
    } finally {
      log.mockRestore();
    }
    for (const identity of [poolOnly, catchAllOrphan]) {
      const configs = await db('contract_line_service_configuration').where(identity);
      expect(configs).toEqual([
        expect.objectContaining({ configuration_type: 'Usage', usage_pool_only: true, custom_rate: null }),
      ]);
      expect(await db('contract_line_service_usage_config').where({ tenant, config_id: configs[0].config_id }))
        .toEqual([expect.objectContaining({ measurement_mode: 'additive' })]);
      const usageRoster = await loadContractLineServiceRoster(db, tenant, identity.contract_line_id, 'Usage', 'CAD', '2026-12-26');
      expect(usageRoster).toContainEqual(expect.objectContaining({
        service: expect.objectContaining({ service_id: identity.service_id }),
        configuration: expect.objectContaining({ usage_pool_only: true }),
        bucketConfiguration: null,
      }));
    }

    const after = await roster();
    const repaired = after.find((row) => row.service.service_id === orphan);
    expect(repaired).toMatchObject({ configuration: { configuration_type: 'Hourly' }, effectiveHourlyRate: 13700 });
    expect(await db('contract_line_service_hourly_configs').where({ tenant, config_id: repaired?.configuration?.config_id }).first())
      .toMatchObject({ hourly_rate: null, minimum_billable_time: 0, round_up_to_nearest: 0 });
    expect(after.find((row) => row.service.service_id === unresolved)).toMatchObject({
      configuration: { configuration_type: 'Hourly' }, effectiveHourlyRate: null,
    });
    expect(await loadContractLineServiceRoster(db, neighbor, lineId, 'Hourly', 'CAD', '2026-12-26')).toEqual([]);

    for (const { id, type } of nonHourlyLines) {
      const configs = await db('contract_line_service_configuration').where({ tenant, contract_line_id: id, service_id: orphan });
      expect(configs).toEqual([expect.objectContaining({ configuration_type: type, custom_rate: null })]);
      const typedTable = type === 'Fixed' ? 'contract_line_service_fixed_config' : 'contract_line_service_usage_config';
      expect(await db(typedTable).where({ tenant, config_id: configs[0].config_id }).first())
        .toMatchObject(type === 'Fixed' ? { pricing_basis: 'bundle' } : { measurement_mode: 'additive' });
    }
    expect(await db('contract_line_service_configuration').where({ tenant: neighbor }))
      .toEqual([expect.objectContaining({ service_id: orphan, configuration_type: 'Hourly' })]);

    // Verify the same schema can author catalog-inherited memberships atomically.
    const serviceId = randomUUID();
    await db('service_catalog').insert({ tenant, service_id: serviceId, item_kind: 'service' });
    const identity = { tenant, contract_line_id: lineId, service_id: serviceId };
    const attach = async (trx: Knex.Transaction) => {
      await trx('contract_line_services').insert(identity);
      await ensureContractLineServiceConfiguration(trx, tenant, lineId, serviceId);
    };
    // Force the typed insert to fail after the membership and base inserts.
    await expect(db.transaction(async (trx) => {
      await trx.raw('ALTER TABLE contract_line_service_hourly_configs ADD CONSTRAINT no_new_catalog_rates CHECK (hourly_rate IS NOT NULL) NOT VALID');
      await attach(trx);
    })).rejects.toThrow(/hourly_rate|no_new_catalog_rates/);
    expect(await db('contract_line_services').where(identity).first()).toBeUndefined();
    expect(await db('contract_line_service_configuration').where(identity).first()).toBeUndefined();

    // The repair batch must also roll back its base insert if the typed insert fails.
    await db('contract_line_services').insert(identity);
    await db.raw('ALTER TABLE contract_line_service_hourly_configs ADD CONSTRAINT no_repaired_catalog_rates CHECK (hourly_rate IS NOT NULL) NOT VALID');
    try {
      await expect(forward.repairTenant(db, tenant)).rejects.toThrow(/hourly_rate|no_repaired_catalog_rates/);
      expect(await db('contract_line_service_configuration').where(identity).first()).toBeUndefined();
    } finally {
      await db.raw('ALTER TABLE contract_line_service_hourly_configs DROP CONSTRAINT no_repaired_catalog_rates');
      await db('contract_line_services').where(identity).delete();
    }

    // A failed pool-only typed insert must also leave zero base rows.
    const poolOnlyRetry = { tenant, contract_line_id: catchAllUsageLine, service_id: serviceId };
    await db('contract_line_services').insert(poolOnlyRetry);
    await db.raw('ALTER TABLE contract_line_service_usage_config ADD CONSTRAINT refuse_new_usage CHECK (measurement_mode IS NULL) NOT VALID');
    try {
      await expect(forward.repairTenant(db, tenant)).rejects.toThrow(/refuse_new_usage/);
      expect(await db('contract_line_service_configuration').where(poolOnlyRetry).first()).toBeUndefined();
    } finally {
      await db.raw('ALTER TABLE contract_line_service_usage_config DROP CONSTRAINT refuse_new_usage');
    }
    expect(await forward.repairTenant(db, tenant)).toMatchObject({ repaired: 1, repairedPoolUsage: 1 });
    expect(await db('contract_line_service_configuration').where(poolOnlyRetry).first())
      .toMatchObject({ usage_pool_only: true });

    await db.transaction(attach);
    const config = await db('contract_line_service_configuration').where(identity).first();
    expect(config).toMatchObject({ configuration_type: 'Hourly', custom_rate: null });
    expect(await db('contract_line_service_hourly_configs').where({ tenant, config_id: config.config_id }).first())
      .toMatchObject({ hourly_rate: null });
  });
  it('records the repair start day on each repaired row and never moves it on a rerun', async () => {
    await bucketRepair.up(db);
    // What the first repair migration does to the table before it inserts.
    await db.raw('ALTER TABLE contract_line_service_hourly_configs ALTER COLUMN hourly_rate DROP NOT NULL');
    // Its own tenant, so the repair cannot touch the fixture the other tests share.
    const owner = randomUUID();
    const service = randomUUID();
    const authoredService = randomUUID();
    try {
      await db('tenants').insert({ tenant: owner });
      await db('contracts').insert({ tenant: owner, contract_id: contractId, currency_code: 'CAD' });
      await db('service_catalog').insert([service, authoredService].map((service_id) => ({
        tenant: owner, service_id, service_name: service_id, item_kind: 'service', default_rate: 100,
      })));
      const lines = (['Fixed', 'Hourly', 'Usage', 'Bucket'] as const).map((type) => ({ type, id: randomUUID() }));
      for (const { id, type } of lines) {
        await db('contract_lines').insert({ tenant: owner, contract_line_id: id, contract_id: contractId, contract_line_type: type });
        await db('contract_line_services').insert({ tenant: owner, contract_line_id: id, service_id: service });
      }
      const authored = { tenant: owner, contract_line_id: lines[0].id, service_id: authoredService };
      await db('contract_line_services').insert(authored);
      await db('contract_line_service_configuration').insert({ ...authored, configuration_type: 'Fixed' });
      const markers = async () => Object.fromEntries((await db('contract_line_service_configuration')
        .where({ tenant: owner }).select('contract_line_id', 'service_id', db.raw("to_char(repair_effective_from, 'YYYY-MM-DD') as repair_effective_from")))
        .map((row) => [`${row.contract_line_id}/${row.service_id}`, row.repair_effective_from]));
      expect(await migration.repairTenant(db, owner, { today: '2027-03-15' })).toMatchObject({ repaired: 3 });
      await bucketRepair.repairLiveTenant(db, owner, { today: '2027-03-15' });
      const first = await markers();
      expect(first).toEqual({
        [`${lines[0].id}/${service}`]: '2027-03-15',
        [`${lines[0].id}/${authoredService}`]: null,
        [`${lines[1].id}/${service}`]: '2027-03-15',
        [`${lines[2].id}/${service}`]: '2027-03-15',
        [`${lines[3].id}/${service}`]: '2027-03-15',
      });
      // A later run finds nothing to repair, so it inserts nothing and moves no marker.
      expect(await migration.repairTenant(db, owner, { today: '2027-04-01' })).toMatchObject({ repaired: 0 });
      await bucketRepair.repairLiveTenant(db, owner, { today: '2027-04-01' });
      expect(await markers()).toEqual(first);
      // The roster carries the marker for the screens.
      const hourly = await loadContractLineServiceRoster(db, owner, lines[1].id, 'Hourly', 'CAD', '2027-03-15');
      expect(hourly[0].configuration).toMatchObject({ repair_effective_from: '2027-03-15' });
    } finally {
      for (const table of [
        'contract_line_service_usage_config', 'contract_line_service_fixed_config', 'contract_line_service_hourly_configs',
        'contract_line_service_configuration', 'contract_line_services', 'contract_lines', 'service_catalog', 'contracts', 'tenants',
      ]) {
        await db(table).where({ tenant: owner }).delete();
      }
    }
  });
  it('takes the full billing lock, including the tenant lock row, before it looks for missing configurations', async () => {
    await bucketRepair.up(db);
    await db.raw('ALTER TABLE contract_line_service_hourly_configs ALTER COLUMN hourly_rate DROP NOT NULL');
    const owner = randomUUID();
    const service = randomUUID();
    const fixedLine = randomUUID();
    const bucketLine = randomUUID();
    const holders: Array<() => void> = [];
    const settled = async (work: Promise<unknown>, ms: number) => Promise.race([
      work.then(() => true, () => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);
    try {
      await db('tenants').insert({ tenant: owner });
      await db('contracts').insert({ tenant: owner, contract_id: contractId, currency_code: 'CAD' });
      await db('service_catalog').insert({ tenant: owner, service_id: service, service_name: 'x', item_kind: 'service', default_rate: 100 });
      for (const [id, type] of [[fixedLine, 'Fixed'], [bucketLine, 'Bucket']] as const) {
        await db('contract_lines').insert({ tenant: owner, contract_line_id: id, contract_id: contractId, contract_line_type: type });
        await db('contract_line_services').insert({ tenant: owner, contract_line_id: id, service_id: service });
      }
      // A writer that holds only the tenant lock row, as the Citus-side trigger lock would.
      // A repair that takes only the coordinator advisory lock would not wait for it.
      const holdRow = async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let locked!: () => void;
        const ready = new Promise<void>((resolve) => { locked = resolve; });
        const holder = db.transaction(async (trx) => {
          await trx.raw('insert into billing_semantics_locks (tenant) values (?) on conflict (tenant) do update set tenant = excluded.tenant', [owner]);
          locked();
          await gate;
        });
        await ready;
        holders.push(release);
        return { release, holder };
      };

      const first = await holdRow();
      const blocked = migration.repairTenant(db, owner, { today: '2027-03-15' });
      expect(await settled(blocked, 1500)).toBe(false);
      first.release();
      await first.holder;
      expect(await blocked).toMatchObject({ repaired: 1 });
      expect(await db('billing_semantics_locks').where({ tenant: owner }).count<{ count: string }[]>('* as count')).toEqual([{ count: '1' }]);

      const second = await holdRow();
      const blockedBucket = bucketRepair.repairLiveTenant(db, owner, { today: '2027-03-15' });
      expect(await settled(blockedBucket, 1500)).toBe(false);
      second.release();
      await second.holder;
      await blockedBucket;
    } finally {
      holders.forEach((release) => release());
      for (const table of [
        'contract_line_service_usage_config', 'contract_line_service_fixed_config', 'contract_line_service_hourly_configs',
        'contract_line_service_configuration', 'contract_line_services', 'contract_lines', 'service_catalog', 'contracts',
        'billing_semantics_locks', 'tenants',
      ]) {
        await db(table).where({ tenant: owner }).delete();
      }
    }
  }, 30_000);
});
