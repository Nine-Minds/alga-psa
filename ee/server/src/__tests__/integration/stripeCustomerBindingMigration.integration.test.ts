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
import { bindStripeCustomerId, StripeOwnershipError } from '../../lib/stripe/stripeCustomerOwnership';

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

async function waitForAnyOwnershipMigrationTableLock(timeoutMs = 5_000): Promise<{ query: string; mode: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await admin.raw(`
      SELECT a.query, l.mode
      FROM pg_stat_activity a
      JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
      WHERE a.application_name = 'stripe-binding-migration-regression'
        AND a.query ILIKE 'LOCK TABLE stripe_customer%'
      LIMIT 1`);
    if (rows.length > 0) return { query: String(rows[0].query), mode: String(rows[0].mode) };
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

async function bindingTriggerExists() {
  const { rows } = await db.raw(
    "SELECT 1 FROM pg_trigger WHERE tgname = ? AND tgrelid = 'stripe_customers'::regclass AND NOT tgisinternal",
    [migration.bindingTrigger]
  );
  return rows.length > 0;
}

async function waitForMigrationLock(timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await admin.raw(
      `
      SELECT l.mode
      FROM pg_stat_activity a
      JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
      WHERE a.application_name = 'stripe-binding-migration-regression'
        AND l.relation = ?::regclass
        AND a.query ILIKE 'LOCK TABLE stripe_customers%'
      LIMIT 1`,
      [`${schema}.stripe_customers`]
    );
    if (rows.length > 0) return String(rows[0].mode);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Migration did not wait on the legacy writer lock in time');
}

async function waitForBindingMigrationLock(timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await admin.raw(`
      SELECT l.mode
      FROM pg_stat_activity a
      JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
      WHERE a.application_name = 'stripe-binding-migration-regression'
        AND a.query ILIKE 'LOCK TABLE stripe_customer_bindings%'
      LIMIT 1`);
    if (rows.length > 0) return String(rows[0].mode);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Migration did not wait on the binding writer lock in time');
}

async function waitForConcurrentOwnerKeyBuild(timeoutMs = 5_000): Promise<{ pid: number; modes: string[] }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await admin.raw(
      `
      SELECT a.pid,
             array_agg(DISTINCT l.mode ORDER BY l.mode) AS modes
      FROM pg_stat_activity a
      JOIN pg_locks l ON l.pid = a.pid AND l.relation = ?::regclass AND l.granted
      WHERE a.application_name = 'stripe-binding-migration-regression'
        AND a.query ILIKE '%CREATE UNIQUE INDEX CONCURRENTLY%'
        AND a.wait_event_type = 'Lock'
      GROUP BY a.pid
      LIMIT 1`,
      [`${schema}.stripe_customer_bindings`]
    );
    if (rows.length > 0) {
      return { pid: Number(rows[0].pid), modes: rows[0].modes as string[] };
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Concurrent owner_key index build did not enter its wait phase in time');
}

function createSqlSpyKnex(target: Knex) {
  const queries: string[] = [];
  const wrapTarget = (knexLike: Knex): Knex =>
    new Proxy(knexLike, {
      get(obj, prop, receiver) {
        if (prop === 'raw') {
          return (sql: unknown, ...rest: unknown[]) => {
            if (typeof sql === 'string') queries.push(sql.replace(/\s+/g, ' ').trim());
            return (obj.raw as (...args: unknown[]) => unknown)(sql, ...rest);
          };
        }
        if (prop === 'transaction') {
          return (callback?: (trx: Knex.Transaction) => unknown, ...rest: unknown[]) => {
            if (typeof callback === 'function') {
              return (obj.transaction as (...args: unknown[]) => unknown)(
                (trx: Knex.Transaction) => callback(wrapTarget(trx) as Knex.Transaction),
                ...rest
              );
            }
            return (obj.transaction as (...args: unknown[]) => unknown)(callback, ...rest);
          };
        }
        const value = Reflect.get(obj, prop, receiver);
        return typeof value === 'function' ? value.bind(obj) : value;
      },
    });
  return { spiedDb: wrapTarget(target), queries };
}

async function assertConcurrentHijackPrevention(options: { expectTrigger: boolean }) {
  await db('stripe_customers').insert([
    { tenant: tenantA, stripe_customer_external_id: 'cus_hijack_preexisting' },
    { tenant: tenantA, stripe_customer_external_id: 'cus_hijack_other_existing' },
  ]);

  // Hold an in-flight legacy write for tenantA open so enforceOwnership completes
  // its unlocked pre-fence backfill (binding cus_hijack_preexisting) and then
  // pauses inside the atomic fenced transaction holding SHARE ROW EXCLUSIVE on
  // stripe_customer_bindings while waiting for SHARE ROW EXCLUSIVE on
  // stripe_customers before catching up cus_hijack_inflight_delta.
  const inFlightOwner = await db.transaction();
  let ownerCommitted = false;
  try {
    await inFlightOwner('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_hijack_inflight_delta',
    });

    const migrationResult = migration.enforceOwnership(db).then(
      () => ({ error: null as Error | null }),
      (error: Error) => ({ error })
    );
    expect(await waitForMigrationLock()).toBe('ShareRowExclusiveLock');

    // Launch competing cross-tenant writes (both legacy un-upgraded INSERT and
    // upgraded bindStripeCustomerId + INSERT) targeting BOTH the pre-existing
    // committed row and the in-flight unbound delta row while enforceOwnership
    // is actively in flight.
    const legacyHijackPreexisting = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_hijack_preexisting' })
      .then(() => null, (error: Error & { code?: string }) => error);
    const legacyHijackDelta = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_hijack_inflight_delta' })
      .then(() => null, (error: Error & { code?: string }) => error);
    const upgradedHijackPreexisting = db
      .transaction(async (trx) => {
        await bindStripeCustomerId(trx, tenantB, 'cus_hijack_preexisting');
        await trx('stripe_customers').insert({
          tenant: tenantB,
          stripe_customer_external_id: 'cus_hijack_preexisting',
        });
      })
      .then(() => null, (error: Error) => error);
    const upgradedHijackDelta = db
      .transaction(async (trx) => {
        await bindStripeCustomerId(trx, tenantB, 'cus_hijack_inflight_delta');
        await trx('stripe_customers').insert({
          tenant: tenantB,
          stripe_customer_external_id: 'cus_hijack_inflight_delta',
        });
      })
      .then(() => null, (error: Error) => error);
    const legitLegacyAfterFence = db('stripe_customers')
      .insert({ tenant: tenantA, stripe_customer_external_id: 'cus_legit_after_fence' })
      .then(() => null, (error: Error) => error);

    await waitForQueuedLegacyCustomerWrite();
    await inFlightOwner.commit();
    ownerCommitted = true;

    const [
      migrationOutcome,
      legacyPreErr,
      legacyDeltaErr,
      upgradedPreErr,
      upgradedDeltaErr,
      legitErr,
    ] = await Promise.all([
      migrationResult,
      legacyHijackPreexisting,
      legacyHijackDelta,
      upgradedHijackPreexisting,
      upgradedHijackDelta,
      legitLegacyAfterFence,
    ]);

    expect(migrationOutcome.error).toBeNull();
    expect(legacyPreErr).toBeInstanceOf(Error);
    expect(legacyDeltaErr).toBeInstanceOf(Error);
    expect(upgradedPreErr).toBeInstanceOf(StripeOwnershipError);
    expect((upgradedPreErr as StripeOwnershipError).code).toBe('already_bound');
    expect(upgradedDeltaErr).toBeInstanceOf(StripeOwnershipError);
    expect((upgradedDeltaErr as StripeOwnershipError).code).toBe('already_bound');

    if (options.expectTrigger) {
      expect(await bindingTriggerExists()).toBe(true);
      expect(legacyPreErr?.code).toBe('23505');
      expect(legacyDeltaErr?.code).toBe('23505');
      expect(legitErr).toBeNull();
      expect(
        await db('stripe_customer_bindings')
          .where({ stripe_customer_external_id: 'cus_legit_after_fence' })
          .first('tenant')
      ).toEqual({ tenant: tenantA });
    } else {
      expect(await bindingTriggerExists()).toBe(false);
      expect(legitErr).toBeInstanceOf(Error);
    }

    // No hijacked binding or duplicate cross-tenant row was committed; tenantA's
    // pre-existing and delta mappings & bindings remain intact.
    expect(await db('stripe_customers').where({ tenant: tenantB })).toHaveLength(0);
    expect(await db('stripe_customer_bindings').where({ tenant: tenantB })).toHaveLength(0);
    expect(
      await db('stripe_customers')
        .whereIn('stripe_customer_external_id', ['cus_hijack_preexisting', 'cus_hijack_inflight_delta'])
        .orderBy('stripe_customer_external_id')
        .select('stripe_customer_external_id', 'tenant')
    ).toEqual([
      { stripe_customer_external_id: 'cus_hijack_inflight_delta', tenant: tenantA },
      { stripe_customer_external_id: 'cus_hijack_preexisting', tenant: tenantA },
    ]);
    expect(
      await db('stripe_customer_bindings')
        .whereIn('stripe_customer_external_id', ['cus_hijack_preexisting', 'cus_hijack_inflight_delta'])
        .orderBy('stripe_customer_external_id')
        .select('stripe_customer_external_id', 'tenant')
    ).toEqual([
      { stripe_customer_external_id: 'cus_hijack_inflight_delta', tenant: tenantA },
      { stripe_customer_external_id: 'cus_hijack_preexisting', tenant: tenantA },
    ]);

    await validateMigration.up(db);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: true }]);
  } finally {
    if (!ownerCommitted) {
      await inFlightOwner.rollback().catch(() => undefined);
    }
  }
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

async function waitForBlockedBindingWrite(timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await admin.raw(`
      SELECT 1
      FROM pg_stat_activity a
      WHERE a.application_name = 'stripe-binding-migration-regression'
        AND a.wait_event_type = 'Lock'
        AND (a.query ILIKE 'insert into%stripe_customers%' OR a.query ILIKE 'insert into%stripe_customer_bindings%')
      LIMIT 1`);
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Competing writer did not block on the binding lock in time');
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
      pool: { min: 1, max: 12 },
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

    const rejectedTenantReassignment = db('stripe_customers')
      .where({ tenant: tenantA, stripe_customer_external_id: 'cus_valid_a' })
      .update({ tenant: tenantB })
      .then(() => null, (error: Error) => error);
    expect(await rejectedTenantReassignment).toBeInstanceOf(Error);

    const rejectedBindingMutation = db('stripe_customer_bindings')
      .where({ stripe_customer_external_id: 'cus_valid_a', tenant: tenantA })
      .update({ tenant: tenantB })
      .then(() => null, (error: Error) => error);
    expect(await rejectedBindingMutation).toBeInstanceOf(Error);

    const rejectedBindingDelete = db('stripe_customer_bindings')
      .where({ stripe_customer_external_id: 'cus_valid_a', tenant: tenantA })
      .delete()
      .then(() => null, (error: Error) => error);
    expect(await rejectedBindingDelete).toBeInstanceOf(Error);

    if (!isCitus) {
      // On PostgreSQL (trigger-capable), un-upgraded legacy INSERT and UPDATE
      // to unbound IDs succeed during rolling deploy and populate bindings.
      expect(await bindingTriggerExists()).toBe(true);
      await db('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_legacy_unbound' });
      expect(
        await db('stripe_customer_bindings').where({ stripe_customer_external_id: 'cus_legacy_unbound' }).first('tenant')
      ).toEqual({ tenant: tenantA });

      await db('stripe_customers')
        .where({ tenant: tenantA, stripe_customer_external_id: 'cus_legacy_unbound' })
        .update({ stripe_customer_external_id: 'cus_legacy_updated_unbound' });
      expect(
        await db('stripe_customer_bindings')
          .where({ stripe_customer_external_id: 'cus_legacy_updated_unbound' })
          .first('tenant')
      ).toEqual({ tenant: tenantA });
    } else {
      // On Citus distributed stripe_customers, triggers are unsupported so the
      // composite FK remains authoritative and rejects unbound writes.
      expect(await bindingTriggerExists()).toBe(false);
      const rejectedUnboundDistributedWrite = db('stripe_customers')
        .insert({ tenant: tenantA, stripe_customer_external_id: 'cus_distributed_unbound' })
        .then(() => null, (error: Error) => error);
      expect(await rejectedUnboundDistributedWrite).toBeInstanceOf(Error);
    }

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

    // Hold a legacy write open while migration requests its trigger-install lock.
    // It must commit before migration scans, then receive a binding under the fence.
    const legacyWriter = await db.transaction();
    await legacyWriter('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_local_race_before_lock',
    });
    const migrationResult = migration.up(db).then(
      () => ({ error: null }),
      (error: Error) => ({ error })
    );
    const migrationLockMode = await waitForMigrationLock();
    expect(migrationLockMode).toBe('ShareRowExclusiveLock');

    // This legacy write queues behind the trigger install and resumes once the
    // trigger is committed; during rolling deploy it succeeds and claims its
    // binding atomically.
    const queuedLegacyInsert = db('stripe_customers')
      .insert({ tenant: tenantA, stripe_customer_external_id: 'cus_local_queued_legacy' })
      .then(() => null, (error: Error) => error);
    await waitForQueuedLegacyCustomerWrite();
    await legacyWriter.commit();
    expect((await migrationResult).error).toBeNull();
    expect(await queuedLegacyInsert).toBeNull();

    await forwardMigration.up(db);
    await validateMigration.up(db);
    expect(await bindingTriggerExists()).toBe(true);
    expect(await db('stripe_customer_bindings')
      .whereIn('stripe_customer_external_id', [
        'cus_local_existing',
        'cus_local_queued_legacy',
        'cus_local_race_before_lock',
      ])
      .orderBy('stripe_customer_external_id')
      .select('stripe_customer_external_id', 'tenant'))
      .toEqual([
        { stripe_customer_external_id: 'cus_local_existing', tenant: tenantA },
        { stripe_customer_external_id: 'cus_local_queued_legacy', tenant: tenantA },
        { stripe_customer_external_id: 'cus_local_race_before_lock', tenant: tenantA },
      ]);

    const ownershipConstraint = await db.raw(`
      SELECT convalidated FROM pg_constraint
      WHERE conrelid = 'stripe_customers'::regclass
        AND conname = 'stripe_customers_binding_owner_fk'`);
    expect(ownershipConstraint.rows).toEqual([{ convalidated: true }]);

    // Legacy unbound INSERT and UPDATE succeed on coordinator-local Citus
    // stripe_customers and populate stripe_customer_bindings via the trigger.
    await db('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_local_unbound_legacy',
    });
    expect(
      await db('stripe_customer_bindings')
        .where({ stripe_customer_external_id: 'cus_local_unbound_legacy' })
        .first('tenant')
    ).toEqual({ tenant: tenantA });

    await db('stripe_customers')
      .where({ tenant: tenantA, stripe_customer_external_id: 'cus_local_unbound_legacy' })
      .update({ stripe_customer_external_id: 'cus_local_unbound_legacy_updated' });
    expect(
      await db('stripe_customer_bindings')
        .where({ stripe_customer_external_id: 'cus_local_unbound_legacy_updated' })
        .first('tenant')
    ).toEqual({ tenant: tenantA });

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
    expect(await bindingTriggerExists()).toBe(false);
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
    expect(await bindingTriggerExists()).toBe(false);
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
    const rejectedCrossTenant = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_forward' })
      .then(() => null, (error: Error) => error);
    expect(await rejectedCrossTenant).toBeInstanceOf(Error);

    if (!isCitus) {
      await db('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_forward_unbound' });
      expect(
        await db('stripe_customer_bindings').where({ stripe_customer_external_id: 'cus_forward_unbound' }).first('tenant')
      ).toEqual({ tenant: tenantA });
    } else {
      const rejectedUnboundWrite = db('stripe_customers')
        .insert({ tenant: tenantA, stripe_customer_external_id: 'cus_forward_unbound' })
        .then(() => null, (error: Error) => error);
      expect(await rejectedUnboundWrite).toBeInstanceOf(Error);
    }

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
    expect(await bindingTriggerExists()).toBe(false);
    expect(Number((await db('stripe_customer_bindings').count('* as count').first())?.count)).toBe(0);
  });

  it('waits for independent legacy insert and update statements, then backfills their committed rows', async () => {
    await db('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_update_before' });

    const writer = await db.transaction();
    let committed = false;
    try {
      await writer('stripe_customers').insert({ tenant: tenantB, stripe_customer_external_id: 'cus_insert_race' });
      const migrationResult = migration.up(db).then(
        () => ({ error: null }),
        (error: Error) => ({ error })
      );
      const lockMode = await waitForMigrationLock();
      expect(lockMode).toBe('ShareRowExclusiveLock');
      await writer('stripe_customers')
        .where({ tenant: tenantA, stripe_customer_external_id: 'cus_update_before' })
        .update({ stripe_customer_external_id: 'cus_update_race' });
      await writer.commit();
      committed = true;
      expect((await migrationResult).error).toBeNull();
    } finally {
      if (!committed) await writer.rollback().catch(() => undefined);
    }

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
    const bindingLockMode = await waitForBindingMigrationLock();
    expect(bindingLockMode).toBe('ShareRowExclusiveLock');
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
    let blockedLock = { query: '', mode: '' };
    let migrationResult!: Promise<{ error: (Error & { code?: string }) | null }>;
    try {
      await stripeCustomersQueried;
      migrationResult = migration.enforceOwnership(db).then(
        () => ({ error: null as (Error & { code?: string }) | null }),
        (error: Error & { code?: string }) => ({ error })
      );
      blockedLock = await waitForAnyOwnershipMigrationTableLock();
    } finally {
      releaseQuery();
    }

    const [saveOutcome, migrationOutcome] = await Promise.all([saveResult, migrationResult]);
    expect(saveOutcome.error).toBeNull();
    expect(migrationOutcome.error).toBeNull();
    expect(blockedLock.query).toMatch(/LOCK TABLE stripe_customer_bindings IN SHARE ROW EXCLUSIVE MODE/i);
    expect(blockedLock.mode).toBe('ShareRowExclusiveLock');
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

  it('validate_stripe_customer_binding_ownership completes concurrently without blocking on saveCustomer or taking ACCESS EXCLUSIVE', async () => {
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
    let validateOutcome!: { error: (Error & { code?: string }) | null };
    try {
      await stripeCustomersQueried;
      // Because VALIDATE CONSTRAINT uses SHARE UPDATE EXCLUSIVE on stripe_customers
      // and ROW SHARE on stripe_customer_bindings, it must finish while saveCustomer
      // is still paused holding ROW EXCLUSIVE on stripe_customer_bindings and
      // ACCESS SHARE on stripe_customers.
      validateOutcome = await validateMigration.up(db).then(
        () => ({ error: null as (Error & { code?: string }) | null }),
        (error: Error & { code?: string }) => ({ error })
      );
    } finally {
      releaseQuery();
    }

    const saveOutcome = await saveResult;
    expect(validateOutcome.error).toBeNull();
    expect(saveOutcome.error).toBeNull();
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

    // On coordinator-local Citus stripe_customers, the rolling-deploy trigger
    // claims unbound legacy writes atomically while still blocking cross-tenant conflicts.
    expect(await bindingTriggerExists()).toBe(true);
    await db('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_unbound_after_undistribute',
    });
    expect(
      await db('stripe_customer_bindings')
        .where({ stripe_customer_external_id: 'cus_unbound_after_undistribute' })
        .first('tenant')
    ).toEqual({ tenant: tenantA });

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

  it('serializes concurrent legacy vs legacy and legacy vs upgraded writers on the same external id without deadlocking', async () => {
    // Coordinator-local fixture exercises the trigger path on both PostgreSQL and Citus.
    await createFixture({ distributeCustomers: false, includeCustomerMetadata: true });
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
    await migration.up(db);
    await validateMigration.up(db);
    expect(await bindingTriggerExists()).toBe(true);

    // 1. Legacy vs legacy cross-tenant race: first committer wins, second fails with 23505 (no deadlock).
    const legacy1 = await db.transaction();
    await legacy1('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_race_legacy_vs_legacy',
    });
    const legacy2Result = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_race_legacy_vs_legacy' })
      .then(() => null, (error: Error & { code?: string }) => error);
    await waitForBlockedBindingWrite();
    await legacy1.commit();
    const legacy2Error = await legacy2Result;
    expect(legacy2Error).toBeInstanceOf(Error);
    expect(legacy2Error?.code).toBe('23505');
    expect(
      await db('stripe_customer_bindings').where({ stripe_customer_external_id: 'cus_race_legacy_vs_legacy' }).first('tenant')
    ).toEqual({ tenant: tenantA });

    // 2. Legacy vs legacy when first writer rolls back: second writer succeeds cleanly.
    const legacyAbort = await db.transaction();
    await legacyAbort('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_race_legacy_abort',
    });
    const legacyWinner = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_race_legacy_abort' })
      .then(() => null, (error: Error) => error);
    await waitForBlockedBindingWrite();
    await legacyAbort.rollback();
    expect(await legacyWinner).toBeNull();
    expect(
      await db('stripe_customer_bindings').where({ stripe_customer_external_id: 'cus_race_legacy_abort' }).first('tenant')
    ).toEqual({ tenant: tenantB });

    // 3. Upgraded (bindStripeCustomerId) starts first vs legacy racing cross-tenant: no deadlock.
    const upgradedFirst = await db.transaction();
    await bindStripeCustomerId(upgradedFirst, tenantA, 'cus_race_upgraded_first');
    const legacySecondResult = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_race_upgraded_first' })
      .then(() => null, (error: Error & { code?: string }) => error);
    await waitForBlockedBindingWrite();
    await upgradedFirst('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_race_upgraded_first',
    });
    await upgradedFirst.commit();
    const legacySecondError = await legacySecondResult;
    expect(legacySecondError).toBeInstanceOf(Error);
    expect(legacySecondError?.code).toBe('23505');
    expect(
      await db('stripe_customer_bindings').where({ stripe_customer_external_id: 'cus_race_upgraded_first' }).first('tenant')
    ).toEqual({ tenant: tenantA });

    // 4. Legacy starts first vs upgraded (saveCustomer) racing cross-tenant: no deadlock.
    const opId = '00000000-0000-4000-8000-000000000199';
    const now = new Date();
    const [purchase] = await db<CoManagedUpgradePurchase>('co_managed_upgrade_purchases')
      .insert({
        tenant: tenantA,
        operation_id: opId,
        requested_by: '00000000-0000-4000-8000-000000000201',
        quantity: 1,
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
    const racedCustomer = {
      id: 'cus_race_legacy_first',
      object: 'customer',
      email: 'billing@tenant-a.example',
      name: 'Tenant A',
      metadata: { tenant_id: tenantA, operation_id: opId },
    } as unknown as Stripe.Customer;

    const legacyFirst = await db.transaction();
    await legacyFirst('stripe_customers').insert({
      tenant: tenantB,
      stripe_customer_external_id: 'cus_race_legacy_first',
    });
    const saveRaceResult = db
      .transaction((trx) => saveCustomer(trx, purchase, racedCustomer))
      .then(() => null, (error: Error) => error);
    await waitForBlockedBindingWrite();
    await legacyFirst.commit();
    const saveRaceError = await saveRaceResult;
    expect(saveRaceError).toBeInstanceOf(StripeOwnershipError);
    expect((saveRaceError as StripeOwnershipError).code).toBe('already_bound');
    expect(
      await db('stripe_customer_bindings').where({ stripe_customer_external_id: 'cus_race_legacy_first' }).first('tenant')
    ).toEqual({ tenant: tenantB });

    // 5. Parallel burst of mixed legacy and upgraded writers across shared & distinct IDs: zero deadlocks.
    const burstOutcomes = await Promise.all(
      Array.from({ length: 16 }, (_, idx) => {
        const externalId = `cus_burst_${idx % 6}`;
        const tenant = idx % 2 === 0 ? tenantA : tenantB;
        const isUpgraded = idx % 3 === 0;
        const op = isUpgraded
          ? db.transaction(async (trx) => {
              await bindStripeCustomerId(trx, tenant, externalId);
              await trx('stripe_customers')
                .insert({ tenant, stripe_customer_external_id: externalId })
                .onConflict(['tenant', 'stripe_customer_external_id'])
                .ignore();
            })
          : db('stripe_customers')
              .insert({ tenant, stripe_customer_external_id: externalId })
              .onConflict(['tenant', 'stripe_customer_external_id'])
              .ignore();
        return op.then(
          () => ({ ok: true as const, code: undefined as string | undefined }),
          (error: Error & { code?: string }) => ({ ok: false as const, code: error.code })
        );
      })
    );
    expect(burstOutcomes.filter((o) => o.code === '40P01')).toHaveLength(0);
    const burstMismatches = await db.raw(`
      SELECT sc.stripe_customer_external_id
      FROM stripe_customers sc
      LEFT JOIN stripe_customer_bindings b USING (stripe_customer_external_id)
      WHERE sc.stripe_customer_external_id LIKE 'cus_burst_%'
        AND (b.tenant IS NULL OR b.tenant <> sc.tenant)`);
    expect(burstMismatches.rows).toHaveLength(0);
  });

  it('rolls back newly installed fence when an in-flight legacy writer commits a duplicate before the fence', async () => {
    await db('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_race_dup' });

    const conflictingWriter = await db.transaction();
    let committed = false;
    try {
      await conflictingWriter('stripe_customers').insert({
        tenant: tenantB,
        stripe_customer_external_id: 'cus_race_dup',
      });

      const migrationResult = migration.up(db).then(
        () => ({ error: null as Error | null }),
        (error: Error) => ({ error })
      );
      await waitForMigrationLock();
      await conflictingWriter.commit();
      committed = true;

      const { error } = await migrationResult;
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toMatch(/conflicting tenants/);
      expect(await bindingTriggerExists()).toBe(false);
      expect(await ownershipConstraintState()).toHaveLength(0);
      // Pre-fence backfill may bind only the original pre-existing tenantA row;
      // the fenced transaction aborts before binding tenantB or installing any fence.
      expect(await db('stripe_customer_bindings').select('stripe_customer_external_id', 'tenant')).toEqual([
        { stripe_customer_external_id: 'cus_race_dup', tenant: tenantA },
      ]);
    } finally {
      if (!committed) await conflictingWriter.rollback().catch(() => undefined);
    }
  });

  it('prevents concurrent cross-tenant hijacks of pre-existing and in-flight unbound rows while enforceOwnership runs', async () => {
    await assertConcurrentHijackPrevention({ expectTrigger: !isCitus });
  });

  citusIt('prevents concurrent cross-tenant hijacks on Citus coordinator-local stripe_customers while allowing unbound legacy writes once fenced', async () => {
    await createFixture({ distributeCustomers: false });
    await assertConcurrentHijackPrevention({ expectTrigger: true });
  });

  it('atomically rolls back trigger, FK constraint, and delta bindings if the fenced transaction fails after installing them', async () => {
    await db('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_rollback_preexisting' });

    const inFlightOwner = await db.transaction();
    let committed = false;
    try {
      await inFlightOwner('stripe_customers').insert({
        tenant: tenantA,
        stripe_customer_external_id: 'cus_rollback_delta',
      });

      // Inject a mismatch response on the final in-transaction verification query
      // (after CREATE TRIGGER, ADD CONSTRAINT NOT VALID, and delta backfill have
      // executed inside the fenced transaction) to prove atomic rollback.
      const failingDb = new Proxy(db, {
        get(obj, prop, receiver) {
          if (prop === 'transaction') {
            return (callback?: (trx: Knex.Transaction) => unknown, ...rest: unknown[]) => {
              if (typeof callback === 'function') {
                return (obj.transaction as (...args: unknown[]) => unknown)((trx: Knex.Transaction) => {
                  const wrappedTrx = new Proxy(trx, {
                    get(tObj, tProp, tRec) {
                      if (tProp === 'raw') {
                        return (sql: unknown, ...r: unknown[]) => {
                          if (typeof sql === 'string' && sql.includes('WHERE b.tenant IS NULL OR b.tenant <> sc.tenant')) {
                            return Promise.resolve({
                              rows: [
                                {
                                  external_id: 'cus_rollback_delta',
                                  mapping_tenant: tenantA,
                                  binding_tenant: tenantB,
                                },
                              ],
                            });
                          }
                          return (tObj.raw as (...args: unknown[]) => unknown)(sql, ...r);
                        };
                      }
                      const v = Reflect.get(tObj, tProp, tRec);
                      return typeof v === 'function' ? v.bind(tObj) : v;
                    },
                  });
                  return callback(wrappedTrx as Knex.Transaction);
                }, ...rest);
              }
              return (obj.transaction as (...args: unknown[]) => unknown)(callback, ...rest);
            };
          }
          const value = Reflect.get(obj, prop, receiver);
          return typeof value === 'function' ? value.bind(obj) : value;
        },
      });

      const migrationResult = migration.enforceOwnership(failingDb).then(
        () => ({ error: null as Error | null }),
        (error: Error) => ({ error })
      );
      await waitForMigrationLock();
      await inFlightOwner.commit();
      committed = true;

      const { error } = await migrationResult;
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toMatch(/backfill mismatch/);
      expect(await bindingTriggerExists()).toBe(false);
      expect(await ownershipConstraintState()).toHaveLength(0);
      expect(
        await db('stripe_customer_bindings').where({ stripe_customer_external_id: 'cus_rollback_delta' })
      ).toHaveLength(0);
    } finally {
      if (!committed) await inFlightOwner.rollback().catch(() => undefined);
    }

    // Re-running cleanly after the aborted attempt installs both trigger (where
    // supported) and FK constraint and validates cleanly.
    await migration.enforceOwnership(db);
    await validateMigration.up(db);
    expect(await bindingTriggerExists()).toBe(!isCitus);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: true }]);
  });

  it('upgrades a pre-populated stripe_customer_bindings table without owner_key via concurrent index build without blocking reads or writes', async () => {
    await createFixture({ distributeCustomers: false });
    await db.schema.withSchema(schema).createTable('stripe_customer_bindings', (table) => {
      table.text('stripe_customer_external_id').notNullable().primary();
      table.uuid('tenant').notNullable();
      table.timestamp('bound_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
    });
    await db('stripe_customer_bindings').insert([
      { stripe_customer_external_id: 'cus_upgrade_bound_a', tenant: tenantA },
      { stripe_customer_external_id: 'cus_upgrade_bound_b', tenant: tenantB },
    ]);
    await db('stripe_customers').insert([
      { tenant: tenantA, stripe_customer_external_id: 'cus_upgrade_bound_a' },
      { tenant: tenantB, stripe_customer_external_id: 'cus_upgrade_bound_b' },
      { tenant: tenantA, stripe_customer_external_id: 'cus_upgrade_unbound_a' },
      { tenant: tenantB, stripe_customer_external_id: 'cus_upgrade_unbound_b' },
    ]);

    // Hold ROW EXCLUSIVE on stripe_customer_bindings so CREATE UNIQUE INDEX
    // CONCURRENTLY pauses in its wait phase under SHARE UPDATE EXCLUSIVE (never
    // ACCESS EXCLUSIVE), proving concurrent reads and writes keep flowing.
    const openWriter = await db.transaction();
    let committed = false;
    const { spiedDb, queries } = createSqlSpyKnex(db);
    try {
      await openWriter('stripe_customer_bindings').insert({
        stripe_customer_external_id: 'cus_upgrade_inflight_binding',
        tenant: tenantA,
      });

      const upgradeResult = forwardMigration.up(spiedDb).then(
        () => ({ error: null as Error | null }),
        (error: Error) => ({ error })
      );

      const buildLock = await waitForConcurrentOwnerKeyBuild();
      expect(buildLock.modes).toContain('ShareUpdateExclusiveLock');
      expect(buildLock.modes).not.toContain('AccessExclusiveLock');

      const anyAccessExclusive = await admin.raw(
        `
        SELECT l.mode, l.granted
        FROM pg_locks l
        WHERE l.relation = ?::regclass
          AND l.mode = 'AccessExclusiveLock'`,
        [`${schema}.stripe_customer_bindings`]
      );
      expect(anyAccessExclusive.rows).toHaveLength(0);

      // Concurrent SELECT and INSERT against stripe_customer_bindings must
      // succeed without blocking while the concurrent index build is active.
      const concurrentRead = await db('stripe_customer_bindings')
        .where({ stripe_customer_external_id: 'cus_upgrade_bound_a' })
        .first('tenant');
      expect(concurrentRead).toEqual({ tenant: tenantA });

      await db('stripe_customer_bindings').insert({
        stripe_customer_external_id: 'cus_upgrade_during_build',
        tenant: tenantB,
      });

      await openWriter.commit();
      committed = true;

      expect((await upgradeResult).error).toBeNull();
    } finally {
      if (!committed) await openWriter.rollback().catch(() => undefined);
    }

    await validateMigration.up(db);

    const createIndexPos = queries.findIndex((q) =>
      /CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS stripe_customer_bindings_owner_key/i.test(q)
    );
    const attachConstraintPos = queries.findIndex((q) =>
      /ALTER TABLE stripe_customer_bindings ADD CONSTRAINT stripe_customer_bindings_owner_key UNIQUE USING INDEX stripe_customer_bindings_owner_key/i.test(q)
    );
    const inlineUniquePos = queries.findIndex((q) =>
      /ADD CONSTRAINT stripe_customer_bindings_owner_key UNIQUE\s*\(/i.test(q)
    );
    expect(createIndexPos).toBeGreaterThanOrEqual(0);
    expect(attachConstraintPos).toBeGreaterThan(createIndexPos);
    expect(inlineUniquePos).toBe(-1);

    const ownerKeyInfo = await db.raw(`
      SELECT c.conname, c.contype, idx.relname AS index_name, i.indisvalid, i.indisunique
      FROM pg_constraint c
      JOIN pg_class idx ON idx.oid = c.conindid
      JOIN pg_index i ON i.indexrelid = idx.oid
      WHERE c.conrelid = 'stripe_customer_bindings'::regclass
        AND c.conname = 'stripe_customer_bindings_owner_key'`);
    expect(ownerKeyInfo.rows).toEqual([
      {
        conname: 'stripe_customer_bindings_owner_key',
        contype: 'u',
        index_name: 'stripe_customer_bindings_owner_key',
        indisvalid: true,
        indisunique: true,
      },
    ]);

    expect(await ownershipConstraintState()).toEqual([{ convalidated: true }]);
    expect(await bindingTriggerExists()).toBe(true);

    // Cross-tenant write is rejected while unbound legacy write succeeds.
    const rejectedCrossTenant = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_upgrade_unbound_a' })
      .then(() => null, (error: Error & { code?: string }) => error);
    expect((await rejectedCrossTenant)?.code).toBe('23505');

    await db('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_upgrade_post_legacy',
    });
    expect(
      await db('stripe_customer_bindings')
        .where({ stripe_customer_external_id: 'cus_upgrade_post_legacy' })
        .first('tenant')
    ).toEqual({ tenant: tenantA });
  });

  it('rebuilds an invalid leftover stripe_customer_bindings_owner_key index cleanly on upgrade retry', async () => {
    await createFixture({ distributeCustomers: false });
    await db.schema.withSchema(schema).createTable('stripe_customer_bindings', (table) => {
      table.text('stripe_customer_external_id').notNullable().primary();
      table.uuid('tenant').notNullable();
      table.timestamp('bound_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
    });
    await db('stripe_customer_bindings').insert({
      stripe_customer_external_id: 'cus_invalid_idx_seed',
      tenant: tenantA,
    });
    await db('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_invalid_idx_seed',
    });

    // Produce a genuine invalid index by cancelling a CREATE UNIQUE INDEX
    // CONCURRENTLY while it waits on an open writer transaction.
    const blocker = await db.transaction();
    let blockerClosed = false;
    try {
      await blocker('stripe_customer_bindings').insert({
        stripe_customer_external_id: 'cus_invalid_idx_blocker',
        tenant: tenantB,
      });
      const abortedBuild = db
        .raw(
          'CREATE UNIQUE INDEX CONCURRENTLY stripe_customer_bindings_owner_key ON stripe_customer_bindings (stripe_customer_external_id, tenant)'
        )
        .then(() => null, (error: Error) => error);
      const { pid } = await waitForConcurrentOwnerKeyBuild();
      await admin.raw('SELECT pg_catalog.pg_cancel_backend(?::integer)', [pid]);
      expect(await abortedBuild).toBeInstanceOf(Error);
      await blocker.rollback();
      blockerClosed = true;
    } finally {
      if (!blockerClosed) await blocker.rollback().catch(() => undefined);
    }

    const invalidBefore = await db.raw(`
      SELECT i.indisvalid
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      WHERE i.indrelid = 'stripe_customer_bindings'::regclass
        AND c.relname = 'stripe_customer_bindings_owner_key'`);
    expect(invalidBefore.rows).toEqual([{ indisvalid: false }]);

    await forwardMigration.up(db);
    await validateMigration.up(db);

    const validAfter = await db.raw(`
      SELECT c.conname, i.indisvalid
      FROM pg_constraint c
      JOIN pg_index i ON i.indexrelid = c.conindid
      WHERE c.conrelid = 'stripe_customer_bindings'::regclass
        AND c.conname = 'stripe_customer_bindings_owner_key'`);
    expect(validAfter.rows).toEqual([
      { conname: 'stripe_customer_bindings_owner_key', indisvalid: true },
    ]);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: true }]);
  });

  citusIt('undistributes a pre-replicated reference stripe_customer_bindings table before building owner_key on Citus coordinator-local', async () => {
    await createFixture({ distributeCustomers: false });
    await createLocalCustomerDistributedTenantGraph();
    await db.schema.withSchema(schema).createTable('stripe_customer_bindings', (table) => {
      table.text('stripe_customer_external_id').notNullable().primary();
      table.uuid('tenant').notNullable();
      table.timestamp('bound_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
    });
    // Simulate a PR #4026 Citus coordinator-local database where the binding
    // table was replicated as a reference table without owner_key.
    await db.raw('SELECT create_reference_table(?::regclass)', [`${schema}.stripe_customer_bindings`]);
    await db('stripe_customer_bindings').insert({
      stripe_customer_external_id: 'cus_ref_upgrade_bound',
      tenant: tenantA,
    });
    await db('stripe_customers').insert([
      { tenant: tenantA, stripe_customer_external_id: 'cus_ref_upgrade_bound' },
      { tenant: tenantB, stripe_customer_external_id: 'cus_ref_upgrade_unbound' },
    ]);

    const { spiedDb, queries } = createSqlSpyKnex(db);
    await forwardMigration.up(spiedDb);
    await validateMigration.up(db);

    const undistributePos = queries.findIndex((q) => /pg_catalog\.undistribute_table/i.test(q));
    const createIndexPos = queries.findIndex((q) =>
      /CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS stripe_customer_bindings_owner_key/i.test(q)
    );
    const attachConstraintPos = queries.findIndex((q) =>
      /ALTER TABLE stripe_customer_bindings ADD CONSTRAINT stripe_customer_bindings_owner_key UNIQUE USING INDEX stripe_customer_bindings_owner_key/i.test(q)
    );
    const inlineUniquePos = queries.findIndex((q) =>
      /ADD CONSTRAINT stripe_customer_bindings_owner_key UNIQUE\s*\(/i.test(q)
    );
    expect(undistributePos).toBeGreaterThanOrEqual(0);
    expect(createIndexPos).toBeGreaterThan(undistributePos);
    expect(attachConstraintPos).toBeGreaterThan(createIndexPos);
    expect(inlineUniquePos).toBe(-1);

    const bindingDist = await db.raw(
      "SELECT 1 FROM pg_catalog.pg_dist_partition WHERE logicalrelid = 'stripe_customer_bindings'::regclass"
    );
    expect(bindingDist.rows).toHaveLength(0);
    const customersDist = await db.raw(
      "SELECT 1 FROM pg_catalog.pg_dist_partition WHERE logicalrelid = 'stripe_customers'::regclass"
    );
    expect(customersDist.rows).toHaveLength(0);

    const ownerKeyInfo = await db.raw(`
      SELECT c.conname, i.indisvalid
      FROM pg_constraint c
      JOIN pg_index i ON i.indexrelid = c.conindid
      WHERE c.conrelid = 'stripe_customer_bindings'::regclass
        AND c.conname = 'stripe_customer_bindings_owner_key'`);
    expect(ownerKeyInfo.rows).toEqual([
      { conname: 'stripe_customer_bindings_owner_key', indisvalid: true },
    ]);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: true }]);
    expect(await bindingTriggerExists()).toBe(true);

    // Cross-tenant writes are blocked while unbound legacy writes succeed.
    const rejectedCrossTenant = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_ref_upgrade_bound' })
      .then(() => null, (error: Error & { code?: string }) => error);
    expect((await rejectedCrossTenant)?.code).toBe('23505');

    await db('stripe_customers').insert({
      tenant: tenantA,
      stripe_customer_external_id: 'cus_ref_upgrade_new_legacy',
    });
    expect(
      await db('stripe_customer_bindings')
        .where({ stripe_customer_external_id: 'cus_ref_upgrade_new_legacy' })
        .first('tenant')
    ).toEqual({ tenant: tenantA });
  });

  citusIt('upgrades a pre-replicated reference stripe_customer_bindings table without owner_key on Citus distributed stripe_customers idempotently', async () => {
    await createFixture({ distributeCustomers: true });
    await db.schema.withSchema(schema).createTable('stripe_customer_bindings', (table) => {
      table.text('stripe_customer_external_id').notNullable().primary();
      table.uuid('tenant').notNullable();
      table.timestamp('bound_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
    });
    await db.raw('SELECT create_reference_table(?::regclass)', [`${schema}.stripe_customer_bindings`]);
    await db('stripe_customer_bindings').insert({
      stripe_customer_external_id: 'cus_dist_ref_bound',
      tenant: tenantA,
    });
    await db('stripe_customers').insert([
      { tenant: tenantA, stripe_customer_external_id: 'cus_dist_ref_bound' },
      { tenant: tenantB, stripe_customer_external_id: 'cus_dist_ref_unbound' },
    ]);

    await forwardMigration.up(db);
    // Re-running forwardMigration must remain idempotent and never trigger
    // Citus 12.1's CREATE INDEX CONCURRENTLY IF NOT EXISTS invalidation bug.
    await forwardMigration.up(db);
    await validateMigration.up(db);

    const ownerKeyInfo = await db.raw(`
      SELECT c.conname, i.indisvalid
      FROM pg_constraint c
      JOIN pg_index i ON i.indexrelid = c.conindid
      WHERE c.conrelid = 'stripe_customer_bindings'::regclass
        AND c.conname = 'stripe_customer_bindings_owner_key'`);
    expect(ownerKeyInfo.rows).toEqual([
      { conname: 'stripe_customer_bindings_owner_key', indisvalid: true },
    ]);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: true }]);
    expect(await bindingTriggerExists()).toBe(false);
    expect(
      await db('stripe_customer_bindings')
        .where({ stripe_customer_external_id: 'cus_dist_ref_unbound' })
        .first('tenant')
    ).toEqual({ tenant: tenantB });
  });

  citusIt('skips trigger creation on Citus distributed stripe_customers where Citus rejects triggers, keeping the composite FK authoritative', async () => {
    await createFixture({ distributeCustomers: true });
    await db('stripe_customers').insert({ tenant: tenantA, stripe_customer_external_id: 'cus_dist_existing' });

    await migration.up(db);
    await validateMigration.up(db);

    expect(await bindingTriggerExists()).toBe(false);
    expect(await ownershipConstraintState()).toEqual([{ convalidated: true }]);

    // Confirm the Citus platform boundary directly: Citus rejects CREATE TRIGGER
    // on distributed tables unless unsafe triggers are enabled.
    await db.raw(`
      CREATE OR REPLACE FUNCTION ${fixtureTable('citus_trigger_probe')}()
      RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$`);
    const triggerCreationError = await db
      .raw(
        `CREATE TRIGGER citus_trigger_probe_trg BEFORE INSERT ON ${fixtureTable('stripe_customers')}
         FOR EACH ROW EXECUTE FUNCTION ${fixtureTable('citus_trigger_probe')}()`
      )
      .then(() => null, (error: Error) => error);
    expect(triggerCreationError).toBeInstanceOf(Error);
    expect(triggerCreationError?.message).toMatch(/triggers on distributed tables|not supported/i);

    const rejectedUnbound = db('stripe_customers')
      .insert({ tenant: tenantA, stripe_customer_external_id: 'cus_dist_unbound' })
      .then(() => null, (error: Error) => error);
    expect(await rejectedUnbound).toBeInstanceOf(Error);

    const rejectedCrossTenant = db('stripe_customers')
      .insert({ tenant: tenantB, stripe_customer_external_id: 'cus_dist_existing' })
      .then(() => null, (error: Error) => error);
    expect(await rejectedCrossTenant).toBeInstanceOf(Error);
  });

  it('down migrations drop trigger, function, FK, and table idempotently', async () => {
    await migration.up(db);
    await validateMigration.up(db);

    await forwardMigration.down(db);
    await forwardMigration.down(db);
    expect(await bindingTriggerExists()).toBe(false);
    expect(await ownershipConstraintState()).toHaveLength(0);
    expect(await db.schema.hasTable('stripe_customer_bindings')).toBe(true);

    await migration.up(db);
    await migration.down(db);
    await migration.down(db);
    expect(await bindingTriggerExists()).toBe(false);
    expect(await ownershipConstraintState()).toHaveLength(0);
    expect(await db.schema.hasTable('stripe_customer_bindings')).toBe(false);
  });
});
