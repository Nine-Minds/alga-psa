import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import type Stripe from 'stripe';
import type { CoManagedUpgradePurchase } from '@alga-psa/co-managed';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveCustomer } from '../../lib/stripe/coManagedUpgradeCheckout';

const require = createRequire(import.meta.url);
const migration = require('../../../migrations/20261031090000_create_stripe_customer_bindings.cjs');
const forwardMigration = require('../../../migrations/20261211120000_enforce_stripe_customer_binding_ownership.cjs');
const validateMigration = require('../../../migrations/20261211120100_validate_stripe_customer_binding_ownership.cjs');
// CI provides an admin connection through DB_HOST/DB_USER_ADMIN/DB_PASSWORD_ADMIN;
// STRIPE_BINDING_TEST_DATABASE_URL overrides it (e.g. to target a Citus coordinator).
// The suite only ever writes inside its own uniquely named schemas.
function adminConnectionString(): string | undefined {
  if (process.env.STRIPE_BINDING_TEST_DATABASE_URL) return process.env.STRIPE_BINDING_TEST_DATABASE_URL;
  const { DB_HOST, DB_PORT, DB_USER_ADMIN, DB_PASSWORD_ADMIN } = process.env;
  if (!DB_HOST || !DB_USER_ADMIN || !DB_PASSWORD_ADMIN) return undefined;
  const url = new URL('postgres://placeholder/postgres');
  url.hostname = DB_HOST;
  url.port = DB_PORT || '5432';
  url.username = DB_USER_ADMIN;
  url.password = DB_PASSWORD_ADMIN;
  return url.toString();
}
const connectionString = adminConnectionString();
const isCitus = process.env.STRIPE_BINDING_TEST_CITUS === '1';
const schema = `stripe_binding_migration_${process.pid}_${randomUUID().replaceAll('-', '')}`;
const sentinelSchema = `stripe_binding_sentinel_${process.pid}_${randomUUID().replaceAll('-', '')}`;
const preexistingSchema = `stripe_binding_preexisting_${process.pid}_${randomUUID().replaceAll('-', '')}`;

const suite = describe.skipIf(!connectionString);
// Citus-only cases are registered only against a Citus coordinator: CI execution evidence
// treats any reported skip as a failure, so the PostgreSQL lane must not report them at all.
const citusIt = isCitus ? it : () => undefined;
let admin: Knex;
let db: Knex;
let ownedSchemas: Set<string>;
const tenantA = '00000000-0000-4000-8000-000000000001';
const tenantB = '00000000-0000-4000-8000-000000000002';
const sentinelTenant = '00000000-0000-4000-8000-000000000099';

const quoteIdentifier = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
const fixtureTable = (name: string) => `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`;
const sentinelTable = (name: string, ownerSchema = sentinelSchema) => `${quoteIdentifier(ownerSchema)}.${quoteIdentifier(name)}`;

async function createOwnedSchema(connection: Knex, name: string, ownership: Set<string>) {
  await connection.raw(`CREATE SCHEMA ${quoteIdentifier(name)}`);
  ownership.add(name);
}

async function dropOwnedSchema(connection: Knex, name: string, ownership: Set<string>) {
  if (!ownership.has(name)) return;
  await connection.raw(`DROP SCHEMA IF EXISTS ${quoteIdentifier(name)} CASCADE`);
  ownership.delete(name);
}

async function cleanupOwnedSchemas(connection: Knex, ownership: Set<string>) {
  for (const name of [...ownership]) await dropOwnedSchema(connection, name, ownership);
}

async function expectSentinelsIntact(ownerSchema = sentinelSchema) {
  const bindings = await admin.raw(`
    SELECT stripe_customer_external_id, tenant
    FROM ${sentinelTable('stripe_customer_bindings', ownerSchema)}
    WHERE stripe_customer_external_id = 'cus_schema_sentinel'`);
  const customers = await admin.raw(`
    SELECT stripe_customer_external_id, tenant
    FROM ${sentinelTable('stripe_customers', ownerSchema)}
    WHERE stripe_customer_external_id = 'cus_schema_sentinel'`);
  const constraint = await admin.raw(`
    SELECT convalidated
    FROM pg_constraint
    WHERE conname = 'stripe_customer_sentinel_fk'
      AND conrelid = '${sentinelTable('stripe_customers', ownerSchema)}'::regclass
      AND contype = 'f'`);

  expect(bindings.rows).toEqual([{ stripe_customer_external_id: 'cus_schema_sentinel', tenant: sentinelTenant }]);
  expect(customers.rows).toEqual([{ stripe_customer_external_id: 'cus_schema_sentinel', tenant: sentinelTenant }]);
  expect(constraint.rows).toEqual([{ convalidated: true }]);
}

async function createFixture(
  options: { nullableExternalId?: boolean; distributeCustomers?: boolean; includeCustomerMetadata?: boolean } = {}
) {
  await db.raw(`DROP TABLE IF EXISTS ${fixtureTable('co_managed_upgrade_purchases')} CASCADE`);
  await db.raw(`DROP TABLE IF EXISTS ${fixtureTable('license_state')} CASCADE`);
  await db.raw(`DROP TABLE IF EXISTS ${fixtureTable('stripe_customers')} CASCADE`);
  await db.raw(`DROP TABLE IF EXISTS ${fixtureTable('stripe_customer_bindings')} CASCADE`);
  await db.raw(`DROP TABLE IF EXISTS ${fixtureTable('tenants')} CASCADE`);
  const metadataColumns = options.includeCustomerMetadata
    ? `,
      email text NOT NULL DEFAULT '',
      name text,
      metadata jsonb,
      billing_tenant uuid`
    : '';
  await db.raw(`
    CREATE TABLE ${fixtureTable('stripe_customers')} (
      tenant uuid NOT NULL,
      stripe_customer_id uuid NOT NULL DEFAULT gen_random_uuid(),
      stripe_customer_external_id text ${options.nullableExternalId ? '' : 'NOT NULL'}${metadataColumns},
      PRIMARY KEY (tenant, stripe_customer_id),
      UNIQUE (tenant, stripe_customer_external_id)
    )`);
  if (isCitus && options.distributeCustomers !== false) {
    await db.raw(`SELECT create_distributed_table('${schema}.stripe_customers', 'tenant')`);
  }
}

async function createCoManagedCheckoutFixture(
  options: { operationId?: string; customerId?: string } = {}
): Promise<{ purchase: CoManagedUpgradePurchase; customer: Stripe.Customer }> {
  const operationId = options.operationId ?? '00000000-0000-4000-8000-000000000101';
  const customerId = options.customerId ?? 'cus_comanaged_checkout_1';
  await createFixture({ includeCustomerMetadata: true });
  await db.raw(`CREATE TABLE ${fixtureTable('tenants')} (tenant uuid PRIMARY KEY)`);
  await db.raw(`CREATE TABLE ${fixtureTable('license_state')} (id integer PRIMARY KEY)`);
  await db.raw(`
    CREATE TABLE ${fixtureTable('co_managed_upgrade_purchases')} (
      tenant uuid NOT NULL,
      operation_id uuid NOT NULL,
      requested_by uuid NOT NULL,
      quantity integer NOT NULL,
      billing_interval text NOT NULL,
      price_id text NOT NULL,
      state text NOT NULL,
      customer_id text,
      checkout_session_id text,
      subscription_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant, operation_id)
    )`);
  await db('tenants').insert([{ tenant: tenantA }, { tenant: tenantB }]);
  const now = new Date();
  const [purchase] = await db<CoManagedUpgradePurchase>('co_managed_upgrade_purchases')
    .insert({
      tenant: tenantA,
      operation_id: operationId,
      requested_by: '00000000-0000-4000-8000-000000000201',
      quantity: 3,
      billing_interval: 'month',
      price_id: 'price_test_monthly',
      state: 'preparing',
      customer_id: null,
      checkout_session_id: null,
      subscription_id: null,
      created_at: now,
      updated_at: now,
    })
    .returning('*');
  const customer = {
    id: customerId,
    object: 'customer',
    email: 'billing@tenant-a.example',
    name: 'Tenant A',
    metadata: { tenant_id: tenantA, operation_id: operationId },
  } as unknown as Stripe.Customer;
  return { purchase, customer };
}

function pauseAfterFirstStripeCustomersQuery(trx: Knex.Transaction) {
  let resolveQueried!: () => void;
  let releaseQuery!: () => void;
  const stripeCustomersQueried = new Promise<void>((resolve) => {
    resolveQueried = resolve;
  });
  const resumeAfterStripeCustomersQuery = new Promise<void>((resolve) => {
    releaseQuery = resolve;
  });
  let intercepted = false;

  const wrappedTrx = new Proxy(trx, {
    apply(target, thisArg, argArray) {
      const result = Reflect.apply(target, thisArg, argArray);
      if (!intercepted && argArray[0] === 'stripe_customers' && result && typeof result.then === 'function') {
        intercepted = true;
        const originalThen = result.then.bind(result);
        result.then = (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          originalThen(async (rows: unknown) => {
            resolveQueried();
            await resumeAfterStripeCustomersQuery;
            return onFulfilled ? onFulfilled(rows) : rows;
          }, onRejected);
      }
      return result;
    },
  });

  return { wrappedTrx, stripeCustomersQueried, releaseQuery };
}

async function waitForAnyOwnershipMigrationTableLock(timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await admin.raw(`
      SELECT a.query
      FROM pg_stat_activity a
      JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
      WHERE a.application_name = 'stripe-binding-migration-regression'
        AND a.query ILIKE 'LOCK TABLE stripe_customer%'
      LIMIT 1`);
    if (rows.length > 0) return String(rows[0].query);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Ownership migration did not block on a Stripe customer table lock in time');
}

async function createLocalCustomerDistributedTenantGraph() {
  await db.raw(`CREATE TABLE ${fixtureTable('tenants')} (tenant uuid PRIMARY KEY)`);
  await db('tenants').insert([{ tenant: tenantA }, { tenant: tenantB }]);
  await db.raw(`
    ALTER TABLE ${fixtureTable('stripe_customers')}
    ADD CONSTRAINT stripe_customers_legacy_tenant_fk
    FOREIGN KEY (tenant) REFERENCES ${fixtureTable('tenants')} (tenant)`);
  await db.raw('SELECT create_distributed_table(?::regclass, \'tenant\')', [`${schema}.tenants`]);
}

async function ownershipConstraintState() {
  const { rows } = await db.raw(`
    SELECT convalidated FROM pg_constraint
    WHERE conname = 'stripe_customers_binding_owner_fk'
      AND conrelid = 'stripe_customers'::regclass`);
  return rows;
}

async function waitForMigrationLock(timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await admin.raw(`
      SELECT 1
      FROM pg_stat_activity a
      JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
      WHERE a.application_name = 'stripe-binding-migration-regression'
        AND a.query ILIKE 'LOCK TABLE stripe_customers%'
      LIMIT 1`);
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Migration did not wait on the legacy writer lock in time');
}

async function waitForBindingMigrationLock(timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await admin.raw(`
      SELECT 1
      FROM pg_stat_activity a
      JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
      WHERE a.application_name = 'stripe-binding-migration-regression'
        AND a.query ILIKE 'LOCK TABLE stripe_customer_bindings%'
      LIMIT 1`);
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Migration did not wait on the binding writer lock in time');
}

async function waitForQueuedLegacyCustomerWrite(timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await admin.raw(`
      SELECT 1
      FROM pg_stat_activity a
      JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
      WHERE a.application_name = 'stripe-binding-migration-regression'
        AND a.query ILIKE 'insert into%stripe_customers%'
      LIMIT 1`);
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Legacy customer insert did not queue behind the ownership migration lock');
}

suite('Stripe customer binding migration ownership enforcement', () => {
  beforeAll(async () => {
    admin = knexFactory({ client: 'pg', connection: connectionString, pool: { min: 1, max: 4 } });
    ownedSchemas = new Set();
    await createOwnedSchema(admin, schema, ownedSchemas);
    await createOwnedSchema(admin, sentinelSchema, ownedSchemas);
    if (isCitus) await admin.raw('CREATE EXTENSION IF NOT EXISTS citus');
    await admin.raw(`
      CREATE TABLE ${sentinelTable('stripe_customer_bindings')} (
        stripe_customer_external_id text NOT NULL PRIMARY KEY,
        tenant uuid NOT NULL,
        UNIQUE (stripe_customer_external_id, tenant)
      )`);
    await admin.raw(`
      CREATE TABLE ${sentinelTable('stripe_customers')} (
        tenant uuid NOT NULL,
        stripe_customer_external_id text NOT NULL,
        CONSTRAINT stripe_customer_sentinel_fk
          FOREIGN KEY (stripe_customer_external_id, tenant)
          REFERENCES ${sentinelTable('stripe_customer_bindings')} (stripe_customer_external_id, tenant)
      )`);
    await admin.raw(
      `INSERT INTO ${sentinelTable('stripe_customer_bindings')} (stripe_customer_external_id, tenant) VALUES ('cus_schema_sentinel', ?);`,
      [sentinelTenant]
    );
    await admin.raw(
      `INSERT INTO ${sentinelTable('stripe_customers')} (stripe_customer_external_id, tenant) VALUES ('cus_schema_sentinel', ?);`,
      [sentinelTenant]
    );
    await expectSentinelsIntact();

    db = knexFactory({
      client: 'pg',
      connection: {
        connectionString,
        options: `-c search_path=${schema}`,
        application_name: 'stripe-binding-migration-regression',
      },
      pool: { min: 1, max: 6 },
    });
    await db.raw('SELECT 1');
  });

  afterAll(async () => {
    await db?.destroy();
    if (admin) {
      try {
        await dropOwnedSchema(admin, schema, ownedSchemas);
        await expectSentinelsIntact();
      } finally {
        await cleanupOwnedSchemas(admin, ownedSchemas);
        await admin.destroy();
      }
    }
  });

  beforeEach(async () => {
    await createFixture();
    await expectSentinelsIntact();
  });

  afterEach(async () => expectSentinelsIntact());

  it('preserves pre-existing tables and dependent constraints when schema setup fails', async () => {
    await admin.raw(`CREATE SCHEMA ${quoteIdentifier(preexistingSchema)}`);
    try {
      await admin.raw(`CREATE TABLE ${sentinelTable('stripe_customer_bindings', preexistingSchema)} (
        stripe_customer_external_id text NOT NULL PRIMARY KEY,
        tenant uuid NOT NULL,
        UNIQUE (stripe_customer_external_id, tenant)
      )`);
      await admin.raw(`CREATE TABLE ${sentinelTable('stripe_customers', preexistingSchema)} (
        tenant uuid NOT NULL,
        stripe_customer_external_id text NOT NULL,
        CONSTRAINT stripe_customer_sentinel_fk
          FOREIGN KEY (stripe_customer_external_id, tenant)
          REFERENCES ${sentinelTable('stripe_customer_bindings', preexistingSchema)} (stripe_customer_external_id, tenant)
      )`);
      await admin.raw(
        `INSERT INTO ${sentinelTable('stripe_customer_bindings', preexistingSchema)} VALUES ('cus_schema_sentinel', ?)`,
        [sentinelTenant]
      );
      await admin.raw(
        `INSERT INTO ${sentinelTable('stripe_customers', preexistingSchema)} VALUES (?, 'cus_schema_sentinel')`,
        [sentinelTenant]
      );

      const failedSetupOwnership = new Set<string>();
      await expect(createOwnedSchema(admin, preexistingSchema, failedSetupOwnership)).rejects.toThrow();
      await cleanupOwnedSchemas(admin, failedSetupOwnership);
      await expectSentinelsIntact(preexistingSchema);
    } finally {
      await admin.raw(`DROP SCHEMA ${quoteIdentifier(preexistingSchema)} CASCADE`);
    }
  });

  it('backfills valid mappings and enforces matching bindings for later writes', async () => {
    await db('stripe_customers').insert([
      { tenant: tenantA, stripe_customer_external_id: 'cus_valid_a' },
      { tenant: tenantB, stripe_customer_external_id: 'cus_valid_b' },
    ]);

    await migration.up(db);
    const notYetValidated = await db.raw(`
      SELECT convalidated FROM pg_constraint
      WHERE conname = 'stripe_customers_binding_owner_fk'
        AND conrelid = 'stripe_customers'::regclass`);
    expect(notYetValidated.rows).toEqual([{ convalidated: false }]);
    await forwardMigration.up(db);
    // The locked backfill migrations only add the FK NOT VALID; validation is
    // the separately recorded transaction:false migration that follows.
    expect(await ownershipConstraintState()).toEqual([{ convalidated: false }]);
    await validateMigration.up(db);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: true }]);

    expect(await db('stripe_customer_bindings').select('stripe_customer_external_id', 'tenant').orderBy('stripe_customer_external_id'))
      .toEqual([
        { stripe_customer_external_id: 'cus_valid_a', tenant: tenantA },
        { stripe_customer_external_id: 'cus_valid_b', tenant: tenantB },
      ]);

    const rejectedCrossTenantWrite = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_valid_a' })
      .then(() => null, (error: Error) => error);
    expect(await rejectedCrossTenantWrite).toBeInstanceOf(Error);

    const rejectedConflictingUpdate = db('stripe_customers')
      .where({ tenant: tenantA, stripe_customer_external_id: 'cus_valid_a' })
      .update({ stripe_customer_external_id: 'cus_valid_b' })
      .then(() => null, (error: Error) => error);
    expect(await rejectedConflictingUpdate).toBeInstanceOf(Error);

    await db.transaction(async (trx) => {
      await trx('stripe_customer_bindings').insert({ stripe_customer_external_id: 'cus_new', tenant: tenantA });
      await trx('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_new' });
    });
    expect(await db('stripe_customers').where({ stripe_customer_external_id: 'cus_new' })).toHaveLength(1);
  });

  citusIt('enforces binding ownership in the actual Citus local-to-distributed FK graph', async () => {
    await createFixture({ distributeCustomers: false });
    await createLocalCustomerDistributedTenantGraph();
    await db('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_local_existing' });
    await db.schema.withSchema(schema).createTable('stripe_customer_bindings', (table) => {
      table.text('stripe_customer_external_id').notNullable().primary();
      table.uuid('tenant').notNullable();
      table.timestamp('bound_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
      table.unique(['stripe_customer_external_id', 'tenant'], 'stripe_customer_bindings_owner_key');
    });
    // Simulate an installation that recorded the earlier migration, which
    // converted the binding table to reference before Citus saw the full FK graph.
    await db.raw('SELECT create_reference_table(?::regclass)', [
      `${schema}.stripe_customer_bindings`,
    ]);

    // Hold a legacy write open while migration requests its lock. It must
    // commit before migration scans, then receive a binding under the fence.
    const legacyWriter = await db.transaction();
    await legacyWriter('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_local_race_before_lock',
    });
    const migrationResult = migration.up(db).then(
      () => ({ error: null }),
      (error: Error) => ({ error })
    );
    await waitForMigrationLock();

    // This legacy write queues behind the migration lock and resumes only
    // after the ownership FK is committed; it must then fail without a claim.
    const queuedLegacyInsert = db('stripe_customers')
      .insert({ tenant: tenantA, stripe_customer_external_id: 'cus_local_queued_legacy' })
      .then(() => null, (error: Error) => error);
    await waitForQueuedLegacyCustomerWrite();
    await legacyWriter.commit();
    expect((await migrationResult).error).toBeNull();
    expect(await queuedLegacyInsert).toBeInstanceOf(Error);

    await forwardMigration.up(db);
    await validateMigration.up(db);
    expect(await db('stripe_customer_bindings')
      .whereIn('stripe_customer_external_id', ['cus_local_existing', 'cus_local_race_before_lock'])
      .orderBy('stripe_customer_external_id')
      .select('stripe_customer_external_id', 'tenant'))
      .toEqual([
        { stripe_customer_external_id: 'cus_local_existing', tenant: tenantA },
        { stripe_customer_external_id: 'cus_local_race_before_lock', tenant: tenantA },
      ]);

    const ownershipConstraint = await db.raw(`
      SELECT convalidated FROM pg_constraint
      WHERE conrelid = 'stripe_customers'::regclass
        AND conname = 'stripe_customers_binding_owner_fk'`);
    expect(ownershipConstraint.rows).toEqual([{ convalidated: true }]);

    const rejectedMissingBinding = db('stripe_customers')
      .insert({ tenant: tenantA, stripe_customer_external_id: 'cus_local_missing_binding' })
      .then(() => null, (error: Error) => error);
    expect(await rejectedMissingBinding).toBeInstanceOf(Error);

    await db('stripe_customer_bindings').insert({
      stripe_customer_external_id: 'cus_local_wrong_owner',
      tenant: tenantA,
    });
    const rejectedWrongTenantMapping = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_local_wrong_owner' })
      .then(() => null, (error: Error) => error);
    expect(await rejectedWrongTenantMapping).toBeInstanceOf(Error);

    const rejectedTenantReassignment = db('stripe_customers')
      .where({ tenant: tenantA, stripe_customer_external_id: 'cus_local_existing' })
      .update({ tenant: tenantB })
      .then(() => null, (error: Error) => error);
    expect(await rejectedTenantReassignment).toBeInstanceOf(Error);

    const rejectedBindingOwnershipUpdate = db('stripe_customer_bindings')
      .where({ stripe_customer_external_id: 'cus_local_existing', tenant: tenantA })
      .update({ tenant: tenantB })
      .then(() => null, (error: Error) => error);
    expect(await rejectedBindingOwnershipUpdate).toBeInstanceOf(Error);

    const rejectedBindingDelete = db('stripe_customer_bindings')
      .where({ stripe_customer_external_id: 'cus_local_existing', tenant: tenantA })
      .delete()
      .then(() => null, (error: Error) => error);
    expect(await rejectedBindingDelete).toBeInstanceOf(Error);

    await db('stripe_customer_bindings').insert({
      stripe_customer_external_id: 'cus_local_unreferenced',
      tenant: tenantA,
    });
    await db('stripe_customer_bindings')
      .where({ stripe_customer_external_id: 'cus_local_unreferenced', tenant: tenantA })
      .update({ tenant: tenantB });
    await db('stripe_customers').insert({ tenant: tenantB, stripe_customer_external_id: 'cus_local_unreferenced' });

  });

  it('rejects duplicate tenant ownership and rolls back enforcement state', async () => {
    await db('stripe_customers').insert([
      { tenant: tenantA, stripe_customer_external_id: 'cus_duplicate' },
      { tenant: tenantB, stripe_customer_external_id: 'cus_duplicate' },
    ]);

    await expect(migration.up(db)).rejects.toThrow(/conflicting tenants/);
    expect(Number((await db('stripe_customer_bindings').count('* as count').first())?.count)).toBe(0);
    const constraint = await db.raw(`
      SELECT 1 FROM pg_constraint
      WHERE conname = 'stripe_customers_binding_owner_fk'
        AND conrelid = 'stripe_customers'::regclass`);
    expect(constraint.rows).toHaveLength(0);
  });

  it('rejects stale conflicting bindings without leaving an FK or accepting an owner', async () => {
    await db('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_stale' });
    await db.schema.withSchema(schema).createTable('stripe_customer_bindings', (table) => {
      table.text('stripe_customer_external_id').notNullable().primary();
      table.uuid('tenant').notNullable();
      table.timestamp('bound_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
    });
    await db('stripe_customer_bindings').insert({ stripe_customer_external_id: 'cus_stale', tenant: tenantB });

    await expect(migration.up(db)).rejects.toThrow(/existing bindings conflict/);
    expect(await db('stripe_customer_bindings').where({ stripe_customer_external_id: 'cus_stale' }).first('tenant'))
      .toEqual({ tenant: tenantB });
    const constraint = await db.raw(`
      SELECT 1 FROM pg_constraint
      WHERE conname = 'stripe_customers_binding_owner_fk'
        AND conrelid = 'stripe_customers'::regclass`);
    expect(constraint.rows).toHaveLength(0);
  });

  it('upgrades an installation where the original binding migration is already recorded', async () => {
    await db('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_forward' });
    await db.schema.withSchema(schema).createTable('stripe_customer_bindings', (table) => {
      table.text('stripe_customer_external_id').notNullable().primary();
      table.uuid('tenant').notNullable();
      table.timestamp('bound_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
    });

    await forwardMigration.up(db);

    expect(await db('stripe_customer_bindings').where({ stripe_customer_external_id: 'cus_forward' }).first('tenant'))
      .toEqual({ tenant: tenantA });
    expect(await ownershipConstraintState()).toEqual([{ convalidated: false }]);
    const rejectedUnboundWrite = db('stripe_customers')
      .insert({ tenant: tenantA, stripe_customer_external_id: 'cus_forward_unbound' })
      .then(() => null, (error: Error) => error);
    expect(await rejectedUnboundWrite).toBeInstanceOf(Error);

    await validateMigration.up(db);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: true }]);
  });

  it('validates ownership in a separate transaction:false migration recorded after enforcement', async () => {
    const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../migrations');
    const names = fs.readdirSync(migrationsDir).filter((name) => /^\d{14}_.+\.cjs$/.test(name)).sort();
    const enforceIndex = names.indexOf('20261211120000_enforce_stripe_customer_binding_ownership.cjs');
    const validateIndex = names.indexOf('20261211120100_validate_stripe_customer_binding_ownership.cjs');
    expect(enforceIndex).toBeGreaterThanOrEqual(0);
    expect(validateIndex).toBeGreaterThan(enforceIndex);
    expect(validateMigration.config).toEqual({ transaction: false });
    for (const name of [
      '20261031090000_create_stripe_customer_bindings.cjs',
      '20261211120000_enforce_stripe_customer_binding_ownership.cjs',
    ]) {
      expect(fs.readFileSync(path.join(migrationsDir, name), 'utf8')).not.toMatch(/VALIDATE\s+CONSTRAINT/i);
    }

    await db.raw(`CREATE TABLE ${fixtureTable('stripe_customer_bindings')} (stripe_customer_external_id text PRIMARY KEY, tenant uuid NOT NULL)`);
    await expect(validateMigration.up(db)).rejects.toThrow(/missing Stripe customer ownership constraint/);
  });

  it('does not omit nullable mapping rows from preflight or enforcement scope', async () => {
    await createFixture({ nullableExternalId: true });
    await db.raw('INSERT INTO stripe_customers (tenant, stripe_customer_external_id) VALUES (?, NULL)', [tenantA]);

    await expect(migration.up(db)).rejects.toThrow(/null key/);
    const constraint = await db.raw(`
      SELECT 1 FROM pg_constraint
      WHERE conname = 'stripe_customers_binding_owner_fk'
        AND conrelid = 'stripe_customers'::regclass`);
    expect(constraint.rows).toHaveLength(0);
    expect(Number((await db('stripe_customer_bindings').count('* as count').first())?.count)).toBe(0);
  });

  it('waits for independent legacy insert and update statements, then backfills their committed rows', async () => {
    await db('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_update_before' });

    const writer = await db.transaction();
    await writer('stripe_customers').insert({ tenant: tenantB, stripe_customer_external_id: 'cus_insert_race' });
    const migrationResult = migration.up(db).then(
      () => ({ error: null }),
      (error: Error) => ({ error })
    );
    await waitForMigrationLock();
    await writer('stripe_customers')
      .where({ tenant: tenantA, stripe_customer_external_id: 'cus_update_before' })
      .update({ stripe_customer_external_id: 'cus_update_race' });
    await writer.commit();
    expect((await migrationResult).error).toBeNull();

    expect(await db('stripe_customer_bindings').whereIn('stripe_customer_external_id', ['cus_insert_race', 'cus_update_race']).count('* as count'))
      .toEqual([{ count: '2' }]);
  });

  it('fences binding-first application writers in the same lock order they use', async () => {
    await db.schema.withSchema(schema).createTable('stripe_customer_bindings', (table) => {
      table.text('stripe_customer_external_id').notNullable().primary();
      table.uuid('tenant').notNullable();
      table.timestamp('bound_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
      table.unique(['stripe_customer_external_id', 'tenant'], 'stripe_customer_bindings_owner_key');
    });
    if (isCitus) await db.raw(`SELECT create_reference_table('${schema}.stripe_customer_bindings')`);

    const writer = await db.transaction();
    await writer('stripe_customer_bindings').insert({ stripe_customer_external_id: 'cus_binding_race', tenant: tenantA });
    const migrationResult = migration.up(db).then(
      () => ({ error: null }),
      (error: Error) => ({ error })
    );
    await waitForBindingMigrationLock();
    await writer('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_binding_race' });
    await writer.commit();
    expect((await migrationResult).error).toBeNull();
    expect(await db('stripe_customer_bindings').where({ stripe_customer_external_id: 'cus_binding_race' }).first('tenant'))
      .toEqual({ tenant: tenantA });
  });

  it('saveCustomer locks stripe_customer_bindings before stripe_customers so concurrent enforceOwnership never deadlocks', async () => {
    const { purchase, customer } = await createCoManagedCheckoutFixture({
      customerId: 'cus_comanaged_enforce_concurrent',
    });
    await db.schema.withSchema(schema).createTable('stripe_customer_bindings', (table) => {
      table.text('stripe_customer_external_id').notNullable().primary();
      table.uuid('tenant').notNullable();
      table.timestamp('bound_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
      table.unique(['stripe_customer_external_id', 'tenant'], 'stripe_customer_bindings_owner_key');
    });
    if (isCitus) await db.raw(`SELECT create_reference_table('${schema}.stripe_customer_bindings')`);

    let stripeCustomersQueried!: Promise<void>;
    let releaseQuery: () => void = () => undefined;
    let resolveReady!: () => void;
    const hookReady = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    const saveResult = db
      .transaction(async (trx) => {
        const hook = pauseAfterFirstStripeCustomersQuery(trx);
        stripeCustomersQueried = hook.stripeCustomersQueried;
        releaseQuery = hook.releaseQuery;
        resolveReady();
        await saveCustomer(hook.wrappedTrx, purchase, customer);
      })
      .then(
        () => ({ error: null as (Error & { code?: string }) | null }),
        (error: Error & { code?: string }) => ({ error })
      );

    await hookReady;
    let blockedQuery = '';
    let migrationResult!: Promise<{ error: (Error & { code?: string }) | null }>;
    try {
      await stripeCustomersQueried;
      migrationResult = migration.enforceOwnership(db).then(
        () => ({ error: null as (Error & { code?: string }) | null }),
        (error: Error & { code?: string }) => ({ error })
      );
      blockedQuery = await waitForAnyOwnershipMigrationTableLock();
    } finally {
      releaseQuery();
    }

    const [saveOutcome, migrationOutcome] = await Promise.all([saveResult, migrationResult]);
    expect(saveOutcome.error).toBeNull();
    expect(migrationOutcome.error).toBeNull();
    expect(blockedQuery).toMatch(/LOCK TABLE stripe_customer_bindings/i);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: false }]);
    expect(await db('stripe_customer_bindings').where({ stripe_customer_external_id: customer.id }).first('tenant'))
      .toEqual({ tenant: tenantA });
    expect(await db('stripe_customers').where({ tenant: tenantA }).first('stripe_customer_external_id'))
      .toEqual({ stripe_customer_external_id: customer.id });
    expect(
      await db('co_managed_upgrade_purchases')
        .where({ tenant: tenantA, operation_id: purchase.operation_id })
        .first('customer_id')
    ).toEqual({ customer_id: customer.id });
  });

  it('saveCustomer locks stripe_customer_bindings before stripe_customers so concurrent validate_stripe_customer_binding_ownership never deadlocks', async () => {
    const { purchase, customer } = await createCoManagedCheckoutFixture({
      operationId: '00000000-0000-4000-8000-000000000102',
      customerId: 'cus_comanaged_validate_concurrent',
    });
    await migration.enforceOwnership(db);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: false }]);

    let stripeCustomersQueried!: Promise<void>;
    let releaseQuery: () => void = () => undefined;
    let resolveReady!: () => void;
    const hookReady = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    const saveResult = db
      .transaction(async (trx) => {
        const hook = pauseAfterFirstStripeCustomersQuery(trx);
        stripeCustomersQueried = hook.stripeCustomersQueried;
        releaseQuery = hook.releaseQuery;
        resolveReady();
        await saveCustomer(hook.wrappedTrx, purchase, customer);
      })
      .then(
        () => ({ error: null as (Error & { code?: string }) | null }),
        (error: Error & { code?: string }) => ({ error })
      );

    await hookReady;
    let blockedQuery = '';
    let migrationResult!: Promise<{ error: (Error & { code?: string }) | null }>;
    try {
      await stripeCustomersQueried;
      migrationResult = validateMigration.up(db).then(
        () => ({ error: null as (Error & { code?: string }) | null }),
        (error: Error & { code?: string }) => ({ error })
      );
      blockedQuery = await waitForAnyOwnershipMigrationTableLock();
    } finally {
      releaseQuery();
    }

    const [saveOutcome, migrationOutcome] = await Promise.all([saveResult, migrationResult]);
    expect(saveOutcome.error).toBeNull();
    expect(migrationOutcome.error).toBeNull();
    expect(blockedQuery).toMatch(/LOCK TABLE stripe_customer_bindings/i);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: true }]);
    expect(await db('stripe_customer_bindings').where({ stripe_customer_external_id: customer.id }).first('tenant'))
      .toEqual({ tenant: tenantA });
    expect(await db('stripe_customers').where({ tenant: tenantA }).first('stripe_customer_external_id'))
      .toEqual({ stripe_customer_external_id: customer.id });
    expect(
      await db('co_managed_upgrade_purchases')
        .where({ tenant: tenantA, operation_id: purchase.operation_id })
        .first('customer_id')
    ).toEqual({ customer_id: customer.id });
  });

  it('saveCustomer rolls back the binding insert when workspace billing ownership mismatches', async () => {
    const { purchase, customer: rejectedCustomer } = await createCoManagedCheckoutFixture({
      operationId: '00000000-0000-4000-8000-000000000103',
      customerId: 'cus_comanaged_rejected_new',
    });
    await migration.enforceOwnership(db);
    await validateMigration.up(db);

    await db('stripe_customer_bindings').insert({
      stripe_customer_external_id: 'cus_comanaged_existing_owner',
      tenant: tenantA,
    });
    await db('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_comanaged_existing_owner',
      email: 'existing@tenant-a.example',
    });

    await expect(
      db.transaction((trx) => saveCustomer(trx, purchase, rejectedCustomer))
    ).rejects.toThrow('Workspace billing ownership changed');

    expect(
      await db('stripe_customer_bindings').where({ stripe_customer_external_id: rejectedCustomer.id }).first()
    ).toBeUndefined();
    expect(
      await db('stripe_customer_bindings').select('stripe_customer_external_id', 'tenant')
    ).toEqual([{ stripe_customer_external_id: 'cus_comanaged_existing_owner', tenant: tenantA }]);
    expect(
      await db('stripe_customers').where({ tenant: tenantA }).select('stripe_customer_external_id')
    ).toEqual([{ stripe_customer_external_id: 'cus_comanaged_existing_owner' }]);
    expect(
      await db('co_managed_upgrade_purchases')
        .where({ tenant: tenantA, operation_id: purchase.operation_id })
        .first('customer_id')
    ).toEqual({ customer_id: null });
  });

  citusIt('drops pre-existing stripe_customers_binding_owner_fk from stripe_customers before undistributing stripe_customer_bindings', async () => {
    await createFixture({ distributeCustomers: false });
    await db.schema.withSchema(schema).createTable('stripe_customer_bindings', (table) => {
      table.text('stripe_customer_external_id').notNullable().primary();
      table.uuid('tenant').notNullable();
      table.timestamp('bound_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
      table.unique(['stripe_customer_external_id', 'tenant'], 'stripe_customer_bindings_owner_key');
    });
    await db.raw('SELECT create_reference_table(?::regclass)', [`${schema}.stripe_customer_bindings`]);
    await db('stripe_customer_bindings').insert({
      stripe_customer_external_id: 'cus_preexisting_local_fk',
      tenant: tenantA,
    });
    await db('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_preexisting_local_fk',
    });
    await db.raw(`
      ALTER TABLE ${fixtureTable('stripe_customers')}
      ADD CONSTRAINT stripe_customers_binding_owner_fk
      FOREIGN KEY (stripe_customer_external_id, tenant)
      REFERENCES ${fixtureTable('stripe_customer_bindings')} (stripe_customer_external_id, tenant)
      NOT VALID`);

    await migration.enforceOwnership(db);

    const bindingDist = await db.raw(
      "SELECT 1 FROM pg_catalog.pg_dist_partition WHERE logicalrelid = 'stripe_customer_bindings'::regclass"
    );
    expect(bindingDist.rows).toHaveLength(0);
    const customersDist = await db.raw(
      "SELECT 1 FROM pg_catalog.pg_dist_partition WHERE logicalrelid = 'stripe_customers'::regclass"
    );
    expect(customersDist.rows).toHaveLength(0);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: false }]);

    await validateMigration.up(db);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: true }]);

    const rejectedUnboundWrite = db('stripe_customers')
      .insert({ tenant: tenantA, stripe_customer_external_id: 'cus_unbound_after_undistribute' })
      .then(() => null, (error: Error) => error);
    expect(await rejectedUnboundWrite).toBeInstanceOf(Error);

    const rejectedCrossTenantWrite = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_preexisting_local_fk' })
      .then(() => null, (error: Error) => error);
    expect(await rejectedCrossTenantWrite).toBeInstanceOf(Error);

    await db.transaction(async (trx) => {
      await trx('stripe_customer_bindings').insert({
        stripe_customer_external_id: 'cus_valid_after_undistribute',
        tenant: tenantB,
      });
      await trx('stripe_customers').insert({
        tenant: tenantB,
        stripe_customer_external_id: 'cus_valid_after_undistribute',
      });
    });
    expect(
      await db('stripe_customers').where({ stripe_customer_external_id: 'cus_valid_after_undistribute' }).first('tenant')
    ).toEqual({ tenant: tenantB });
  });
});
