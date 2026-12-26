/**
 * alga-2026-0002926: getOrImportCustomer must never bind a tenant to a Stripe customer
 * (or subscriptions) it cannot prove belong to that tenant. Runs against a real Postgres
 * schema (the DB constraint is the point); Stripe is faked.
 *
 * Needs a reachable Postgres: DB_HOST/DB_PORT/DB_USER_SERVER/DB_PASSWORD_SERVER/DB_NAME_SERVER.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const dbHolder = vi.hoisted(() => ({ db: null as any }));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => dbHolder.db }));

import { StripeService } from '../../lib/stripe/StripeService';
import { StripeOwnershipError } from '../../lib/stripe/stripeCustomerOwnership';

const require_ = createRequire(import.meta.url);
const migration = require_('../../../migrations/20261031090000_create_stripe_customer_bindings.cjs');

const SCHEMA = `t0002926_${process.pid}`;
const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const MASTER = randomUUID();
const STRIPE_ACCOUNT = 'acct_test_operator';
const SHARED_EMAIL = 'billing@shared.example';

let db: Knex;

type FakeCustomer = { id: string; email: string; deleted?: boolean; metadata: Record<string, string> };

/** Stripe list fake: `data` for callers that read one response, pages of 2 via async iteration (auto-pagination). */
function listSubscriptions(subscriptions: Record<string, any[]>, { customer, status }: { customer: string; status?: string }) {
  const all = (subscriptions[customer] ?? []).filter((s) => status === 'all' || !s.status || s.status === (status ?? 'active'));
  const PAGE = 2;
  return {
    data: all,
    has_more: false,
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < all.length; i += PAGE) yield* all.slice(i, i + PAGE);
    },
  };
}

function makeService(customers: FakeCustomer[], subscriptions: Record<string, any[]> = {}) {
  const service = new StripeService() as any;
  service.config = { masterTenantId: MASTER };
  service.ensureInitialized = async () => undefined;
  service.importSubscription = vi.fn(async () => undefined);
  service.stripe = {
    accounts: { retrieve: vi.fn(async () => ({ id: STRIPE_ACCOUNT })) },
    customers: {
      list: vi.fn(async ({ email }: { email: string }) => ({
        data: customers.filter((c) => c.email === email && !c.deleted),
        has_more: false,
      })),
      retrieve: vi.fn(async (id: string) => customers.find((c) => c.id === id) ?? { id, deleted: true }),
      update: vi.fn(async (id: string, params: { metadata: Record<string, string> }) => {
        const c = customers.find((x) => x.id === id)!;
        c.metadata = { ...c.metadata, ...params.metadata };
        return c;
      }),
    },
    subscriptions: { list: vi.fn((params: { customer: string; status?: string }) => listSubscriptions(subscriptions, params)) },
  };
  return service;
}

const count = async (table: string, where: Record<string, unknown> = {}) =>
  Number((await db(table).where(where).count('* as n').first())!.n);

beforeAll(async () => {
  db = knexFactory({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      database: process.env.DB_NAME_SERVER || process.env.DB_NAME || 'server',
      user: process.env.DB_USER_SERVER || 'postgres',
      password: String(process.env.DB_PASSWORD_SERVER || ''),
    },
    pool: { min: 1, max: 1 },
  });
  dbHolder.db = db;
  await db.raw(`CREATE SCHEMA ${SCHEMA}`);
  await db.raw(`SET search_path TO ${SCHEMA}, public`);
  await db.raw(`CREATE TABLE tenants (tenant uuid PRIMARY KEY, email text, created_at timestamptz DEFAULT now())`);
  await db.raw(`
    CREATE TABLE stripe_customers (
      tenant uuid NOT NULL, stripe_customer_id uuid NOT NULL DEFAULT gen_random_uuid(),
      stripe_customer_external_id text NOT NULL, billing_tenant uuid, email text NOT NULL, name text,
      metadata jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
      PRIMARY KEY (tenant, stripe_customer_id), UNIQUE (tenant, stripe_customer_external_id))`);
  await db.raw(`CREATE TABLE stripe_subscriptions (tenant uuid NOT NULL, stripe_subscription_external_id text)`);
  await db.raw(`
    CREATE TABLE audit_logs (
      audit_id uuid PRIMARY KEY, tenant uuid NOT NULL,
      user_id uuid, operation text, table_name text, record_id text, changed_data jsonb, details jsonb, "timestamp" timestamptz)`);
});

afterAll(async () => {
  await db.raw(`DROP SCHEMA ${SCHEMA} CASCADE`);
  await db.destroy();
});

beforeEach(async () => {
  await db.raw('TRUNCATE tenants, stripe_customers, stripe_subscriptions, audit_logs');
  // Qualify fixture DDL: until the migration recreates it, an unqualified
  // stripe_customer_bindings would resolve through search_path to public's.
  await db.raw(`DROP TRIGGER IF EXISTS ${migration.bindingTrigger} ON ${SCHEMA}.stripe_customers`);
  await db.raw(`ALTER TABLE ${SCHEMA}.stripe_customers DROP CONSTRAINT IF EXISTS stripe_customers_binding_owner_fk`);
  await db.raw(`DROP TABLE IF EXISTS ${SCHEMA}.stripe_customer_bindings`);
  await db('tenants').insert([
    { tenant: TENANT_A, email: SHARED_EMAIL },
    { tenant: TENANT_B, email: SHARED_EMAIL },
  ]);
  await migration.up(db);
});

describe('migration: global uniqueness of stripe_customer_external_id', () => {
  it('pre-flight fails listing cross-tenant duplicates, changes nothing, and does not auto-resolve', async () => {
    await db.raw(`DROP TRIGGER IF EXISTS ${migration.bindingTrigger} ON ${SCHEMA}.stripe_customers`);
    await db.raw('ALTER TABLE stripe_customers DROP CONSTRAINT stripe_customers_binding_owner_fk');
    await db.raw('DROP TABLE stripe_customer_bindings');
    await db('stripe_customers').insert([
      { tenant: TENANT_A, stripe_customer_external_id: 'cus_dup', email: 'x' },
      { tenant: TENANT_B, stripe_customer_external_id: 'cus_dup', email: 'x' },
    ]);
    await expect(migration.up(db)).rejects.toThrow(/cus_dup.*\[.*\]/s);
    expect((await db.schema.hasTable('stripe_customer_bindings'))).toBe(true);
    expect(await db('stripe_customer_bindings')).toHaveLength(0);
    expect(await count('stripe_customers')).toBe(2);
  });

  it('backfills bindings from existing rows when there are no duplicates', async () => {
    await db.raw(`DROP TRIGGER IF EXISTS ${migration.bindingTrigger} ON ${SCHEMA}.stripe_customers`);
    await db.raw('ALTER TABLE stripe_customers DROP CONSTRAINT stripe_customers_binding_owner_fk');
    await db.raw('DROP TABLE stripe_customer_bindings');
    await db('stripe_customers').insert({ tenant: TENANT_A, stripe_customer_external_id: 'cus_old', email: 'x' });
    await migration.up(db);
    expect(await db('stripe_customer_bindings').select('*')).toMatchObject([{ stripe_customer_external_id: 'cus_old', tenant: TENANT_A }]);
  });

  it('the binding blocks one external id being bound to a second tenant, and writes nothing for it', async () => {
    const customers: FakeCustomer[] = [{ id: 'cus_shared', email: SHARED_EMAIL, metadata: {
      tenant_id: TENANT_A, stripe_account_id: STRIPE_ACCOUNT, purpose: 'saas_billing',
    } }];
    await makeService(customers).getOrImportCustomer(TENANT_A);

    // Tenant B's customer metadata (wrongly) also names B: the DB must still refuse the second binding.
    customers[0].metadata = { tenant_id: TENANT_B, stripe_account_id: STRIPE_ACCOUNT, purpose: 'saas_billing' };
    await expect(makeService(customers).getOrImportCustomer(TENANT_B)).rejects.toMatchObject({ code: 'already_bound' });
    expect(await count('stripe_customers', { tenant: TENANT_B })).toBe(0);
    expect(await db('stripe_customer_bindings').select('tenant')).toEqual([{ tenant: TENANT_A }]);
  });

  it('raw inserts of the same id for a second tenant violate the primary key', async () => {
    await db('stripe_customer_bindings').insert({ stripe_customer_external_id: 'cus_raw', tenant: TENANT_A });
    await expect(
      db('stripe_customer_bindings').insert({ stripe_customer_external_id: 'cus_raw', tenant: TENANT_B }),
    ).rejects.toThrow(/duplicate key|unique/i);
  });
});

describe('getOrImportCustomer ownership proof', () => {
  const seedExistingMapping = async (tenant = TENANT_A, externalId = 'cus_existing') => {
    await db('stripe_customer_bindings').insert({ stripe_customer_external_id: externalId, tenant });
    await db('stripe_customers').insert({
      tenant, stripe_customer_external_id: externalId, billing_tenant: MASTER,
      email: SHARED_EMAIL, name: 'Existing customer',
    });
  };

  it('accepts an existing mapping only after retrieving matching binding and remote ownership', async () => {
    await seedExistingMapping();
    const customer: FakeCustomer = { id: 'cus_existing', email: SHARED_EMAIL, metadata: { tenant_id: TENANT_A } };
    const service = makeService([customer]);

    const row = await service.getOrImportCustomer(TENANT_A);

    expect(row.stripe_customer_external_id).toBe('cus_existing');
    expect(service.stripe.customers.retrieve).toHaveBeenCalledWith('cus_existing');
    expect(service.stripe.customers.list).not.toHaveBeenCalled();
    expect(service.stripe.subscriptions.list).not.toHaveBeenCalled();
    expect(service.importSubscription).not.toHaveBeenCalled();
  });

  it.each([
    ['missing binding', 'none' as const, { id: 'cus_existing', email: SHARED_EMAIL, metadata: { tenant_id: TENANT_A } } as FakeCustomer, 'already_bound'],
    ['binding names another tenant', 'foreign' as const, { id: 'cus_existing', email: SHARED_EMAIL, metadata: { tenant_id: TENANT_A } } as FakeCustomer, 'already_bound'],
    ['remote metadata is missing', 'matching' as const, { id: 'cus_existing', email: SHARED_EMAIL, metadata: {} } as FakeCustomer, 'unstamped'],
    ['remote metadata names another tenant', 'matching' as const, { id: 'cus_existing', email: SHARED_EMAIL, metadata: { tenant_id: TENANT_B } } as FakeCustomer, 'not_owned'],
    ['remote ownership metadata conflicts', 'matching' as const, { id: 'cus_existing', email: SHARED_EMAIL, metadata: { tenant_id: TENANT_A, alga_tenant_id: TENANT_B } } as FakeCustomer, 'not_owned'],
    ['remote customer is deleted', 'matching' as const, { id: 'cus_existing', email: SHARED_EMAIL, metadata: {}, deleted: true } as FakeCustomer, 'customer_deleted'],
  ])('refuses an existing mapping when %s before downstream work', async (_name, bindingMode, remote, code) => {
    if (bindingMode === 'matching') await seedExistingMapping();
    if (bindingMode === 'none') {
      await db.raw(`DROP TRIGGER IF EXISTS ${migration.bindingTrigger} ON ${SCHEMA}.stripe_customers`);
      await db.raw('ALTER TABLE stripe_customers DROP CONSTRAINT stripe_customers_binding_owner_fk');
      await db('stripe_customers').insert({
        tenant: TENANT_A, stripe_customer_external_id: 'cus_existing', billing_tenant: MASTER,
        email: SHARED_EMAIL, name: 'Existing customer',
      });
    }
    if (bindingMode === 'foreign') {
      await db.raw(`DROP TRIGGER IF EXISTS ${migration.bindingTrigger} ON ${SCHEMA}.stripe_customers`);
      await db.raw('ALTER TABLE stripe_customers DROP CONSTRAINT stripe_customers_binding_owner_fk');
      await db('stripe_customer_bindings').insert({ stripe_customer_external_id: 'cus_existing', tenant: TENANT_B });
      await db('stripe_customers').insert({
        tenant: TENANT_A, stripe_customer_external_id: 'cus_existing', billing_tenant: MASTER,
        email: SHARED_EMAIL, name: 'Existing customer',
      });
    }
    const service = makeService([remote]);

    await expect(service.getOrImportCustomer(TENANT_A)).rejects.toMatchObject({ code });

    expect(service.stripe.customers.list).not.toHaveBeenCalled();
    expect(service.stripe.subscriptions.list).not.toHaveBeenCalled();
    expect(service.importSubscription).not.toHaveBeenCalled();
  });

  it('refuses when remote ownership lookup fails before downstream work', async () => {
    await seedExistingMapping();
    const service = makeService([]);
    service.stripe.customers.retrieve.mockRejectedValue(new Error('Stripe unavailable'));

    await expect(service.getOrImportCustomer(TENANT_A)).rejects.toMatchObject({ code: 'not_owned' });

    expect(service.stripe.customers.retrieve).toHaveBeenCalledWith('cus_existing');
    expect(service.stripe.subscriptions.list).not.toHaveBeenCalled();
    expect(service.importSubscription).not.toHaveBeenCalled();
  });

  it('two tenants share an email: tenant A imports only the customer whose metadata names A', async () => {
    const customers: FakeCustomer[] = [
      { id: 'cus_other', email: SHARED_EMAIL, metadata: {
        tenant_id: TENANT_B, stripe_account_id: STRIPE_ACCOUNT, purpose: 'saas_billing',
      } },
      { id: 'cus_mine', email: SHARED_EMAIL, metadata: {
        alga_tenant_id: TENANT_A, stripe_account_id: STRIPE_ACCOUNT, purpose: 'saas_billing',
      } },
    ];
    const row = await makeService(customers).getOrImportCustomer(TENANT_A);
    expect(row.stripe_customer_external_id).toBe('cus_mine');
    expect(await db('stripe_customers').select('tenant', 'stripe_customer_external_id')).toEqual([
      { tenant: TENANT_A, stripe_customer_external_id: 'cus_mine' },
    ]);
  });

  it('refuses when the only candidate carries foreign metadata, writing zero rows', async () => {
    const service = makeService([{ id: 'cus_foreign', email: SHARED_EMAIL, metadata: { tenant_id: TENANT_B } }]);
    const err = await service.getOrImportCustomer(TENANT_A).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StripeOwnershipError);
    expect(err.message).not.toContain('cus_foreign');
    expect(err.message).not.toContain(TENANT_B);
    expect(err.detail).toContain('cus_foreign');
    expect(await count('stripe_customers')).toBe(0);
    expect(await count('stripe_subscriptions')).toBe(0);
    expect(await count('stripe_customer_bindings')).toBe(0);
    expect(service.stripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it('refuses ambiguous owned candidates and lists the ids for the operator', async () => {
    const service = makeService([
      { id: 'cus_one', email: SHARED_EMAIL, metadata: {
        tenant_id: TENANT_A, stripe_account_id: STRIPE_ACCOUNT, purpose: 'saas_billing',
      } },
      { id: 'cus_two', email: SHARED_EMAIL, metadata: {
        alga_tenant_id: TENANT_A, stripe_account_id: STRIPE_ACCOUNT, purpose: 'saas_billing',
      } },
    ]);
    const err = await service.getOrImportCustomer(TENANT_A).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'ambiguous_owned_candidates', candidateIds: ['cus_one', 'cus_two'] });
    expect(err.detail).toMatch(/cus_one.*cus_two/);
    expect(await count('stripe_customers')).toBe(0);
  });

  it.each([
    ['no candidates', [] as FakeCustomer[], 'no_candidates'],
    ['candidates with no metadata', [{ id: 'cus_bare', email: SHARED_EMAIL, metadata: {} }], 'no_owned_candidate'],
    ['candidate with conflicting keys', [{ id: 'cus_conf', email: SHARED_EMAIL, metadata: { tenant_id: TENANT_A, alga_tenant_id: TENANT_B } }], 'no_owned_candidate'],
  ])('fails closed: %s', async (_name, customers, code) => {
    await expect(makeService(customers).getOrImportCustomer(TENANT_A)).rejects.toMatchObject({ code });
    expect(await count('stripe_customers')).toBe(0);
    expect(await count('stripe_customer_bindings')).toBe(0);
  });

  it('refuses to search Stripe at all when the tenant has no email', async () => {
    await db('tenants').where({ tenant: TENANT_A }).update({ email: null });
    const service = makeService([{ id: 'cus_any', email: SHARED_EMAIL, metadata: { tenant_id: TENANT_A } }]);
    await expect(service.getOrImportCustomer(TENANT_A)).rejects.toMatchObject({ code: 'no_candidates' });
    expect(service.stripe.customers.list).not.toHaveBeenCalled();
  });

  it('importer re-verifies ownership on the retrieved customer (every import path is gated)', async () => {
    const service = makeService([{ id: 'cus_f', email: SHARED_EMAIL, metadata: { tenant_id: TENANT_B } }]);
    await expect(service.importStripeCustomer(TENANT_A, 'cus_f', db)).rejects.toMatchObject({ code: 'not_owned' });
    expect(await count('stripe_customers')).toBe(0);
  });

  it('skips a subscription stamped with another tenant while its siblings import; unstamped ones import', async () => {
    const service = makeService(
      [{ id: 'cus_mine', email: SHARED_EMAIL, metadata: {
        tenant_id: TENANT_A, stripe_account_id: STRIPE_ACCOUNT, purpose: 'saas_billing',
      } }],
      {
        cus_mine: [
          { id: 'sub_ok', metadata: { tenant_id: TENANT_A } },
          { id: 'sub_foreign', metadata: { tenant_id: TENANT_B } },
          { id: 'sub_conflict', metadata: { tenant_id: TENANT_A, alga_tenant_id: TENANT_B } },
          { id: 'sub_unstamped', metadata: {} },
        ],
      },
    );
    await service.getOrImportCustomer(TENANT_A);
    const imported = service.importSubscription.mock.calls.map((c: any[]) => c[2].id);
    expect(imported).toEqual(['sub_ok', 'sub_unstamped']);
  });
});

describe('linkStripeCustomerToTenant (operator recovery)', () => {
  it('stamps an unstamped customer, writes the mapping, binding and an audit record', async () => {
    const customers: FakeCustomer[] = [{ id: 'cus_nm', email: 'nm@store.example', metadata: {} }];
    const service = makeService(customers, { cus_nm: [{ id: 'sub_foreign', metadata: { tenant_id: TENANT_B } }, { id: 'sub_x', metadata: {} }] });
    const row = await service.linkStripeCustomerToTenant(TENANT_A, 'cus_nm', { actor: 'op@nineminds.com', reason: 'ticket alga-2026-0002926' });

    expect(row.stripe_customer_external_id).toBe('cus_nm');
    expect(customers[0].metadata.tenant_id).toBe(TENANT_A);
    expect(await db('stripe_customer_bindings').select('tenant')).toEqual([{ tenant: TENANT_A }]);
    expect(service.importSubscription.mock.calls.map((c: any[]) => c[2].id)).toEqual(['sub_x']);
    const audit = await db('audit_logs').select('*');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ operation: 'stripe_customer_link', table_name: 'stripe_customers', tenant: TENANT_A });
    expect(audit[0].details).toMatchObject({ actor: 'op@nineminds.com', reason: 'ticket alga-2026-0002926', stripe_customer_external_id: 'cus_nm' });
  });

  it('refuses an already-bound customer, a foreign-stamped customer, a deleted customer, and a missing actor/reason', async () => {
    await db('stripe_customer_bindings').insert({ stripe_customer_external_id: 'cus_taken', tenant: TENANT_B });
    const customers: FakeCustomer[] = [
      { id: 'cus_taken', email: 'x', metadata: {} },
      { id: 'cus_foreign', email: 'x', metadata: { tenant_id: TENANT_B } },
      { id: 'cus_gone', email: 'x', metadata: {}, deleted: true },
    ];
    const service = makeService(customers);
    const link = (id: string, o = { actor: 'op', reason: 'r' }) => service.linkStripeCustomerToTenant(TENANT_A, id, o);
    await expect(link('cus_taken')).rejects.toMatchObject({ code: 'already_bound' });
    await expect(link('cus_foreign')).rejects.toMatchObject({ code: 'not_owned' });
    await expect(link('cus_gone')).rejects.toMatchObject({ code: 'customer_deleted' });
    await expect(link('cus_taken', { actor: '', reason: 'r' })).rejects.toThrow(/actor and reason/);
    expect(customers[0].metadata).toEqual({}); // refused before stamping
    expect(await count('stripe_customers')).toBe(0);
    expect(await count('audit_logs')).toBe(0);
  });
});

describe('repairStripeCustomerMetadata', () => {
  const OPTS = { actor: 'op@example.test', reason: 'ownership verified' };
  const TENANT_CREATED = new Date('2026-06-01T12:00:00Z');

  /** Mapping as tenant creation writes it: same timestamp as the tenant, matching binding, recorded subscription. */
  const seedCreationMapping = async (opts: { mappingCreatedAt?: Date; bindingTenant?: string; recordSubs?: string[] } = {}) => {
    await db('tenants').where({ tenant: TENANT_A }).update({ created_at: TENANT_CREATED });
    if (opts.bindingTenant && opts.bindingTenant !== TENANT_A) {
      await db.raw(`DROP TRIGGER IF EXISTS ${migration.bindingTrigger} ON ${SCHEMA}.stripe_customers`);
      await db.raw('ALTER TABLE stripe_customers DROP CONSTRAINT stripe_customers_binding_owner_fk');
    }
    await db('stripe_customer_bindings').insert({ stripe_customer_external_id: 'cus_signup', tenant: opts.bindingTenant ?? TENANT_A });
    await db('stripe_customers').insert({
      tenant: TENANT_A, stripe_customer_external_id: 'cus_signup', billing_tenant: MASTER,
      email: SHARED_EMAIL, name: 'Signup customer', created_at: opts.mappingCreatedAt ?? TENANT_CREATED,
    });
    for (const id of opts.recordSubs ?? ['sub_signup']) {
      await db('stripe_subscriptions').insert({ tenant: TENANT_A, stripe_subscription_external_id: id });
    }
  };

  const signupCustomer = (metadata: Record<string, string> = {}): FakeCustomer =>
    ({ id: 'cus_signup', email: SHARED_EMAIL, metadata });

  it('stamps and audits when provenance and the subscription proof both hold; getOrImportCustomer then accepts', async () => {
    await seedCreationMapping();
    const customers = [signupCustomer()];
    const service = makeService(customers, {
      cus_signup: [
        { id: 'sub_old', status: 'canceled', metadata: {} },
        { id: 'sub_x', status: 'canceled', metadata: {} },
        { id: 'sub_signup', status: 'active', metadata: { tenant_id: TENANT_A } },
      ],
    });

    await expect(service.getOrImportCustomer(TENANT_A)).rejects.toMatchObject({ code: 'unstamped' });

    const result = await service.repairStripeCustomerMetadata(TENANT_A, OPTS);

    expect(result).toMatchObject({ outcome: 'stamped', stripeCustomerId: 'cus_signup' });
    expect(service.stripe.subscriptions.list).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_signup', status: 'all' }));
    expect(customers[0].metadata).toEqual({ tenant_id: TENANT_A, repaired_by_operator: OPTS.actor });
    const audit = await db('audit_logs').select('*');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ operation: 'stripe_customer_metadata_repair', table_name: 'stripe_customers', tenant: TENANT_A });
    expect(audit[0].details).toMatchObject({
      actor: OPTS.actor, reason: OPTS.reason, stripe_customer_external_id: 'cus_signup',
      proof: { recorded_stamped_subscriptions: ['sub_signup'], binding_tenant: TENANT_A },
    });

    const row = await service.getOrImportCustomer(TENANT_A);
    expect(row.stripe_customer_external_id).toBe('cus_signup');
    expect(await service.repairStripeCustomerMetadata(TENANT_A, OPTS)).toMatchObject({ outcome: 'already_stamped' });
  });

  it('the unstamped refusal points the operator at the repair method', async () => {
    await seedCreationMapping();
    const err = await makeService([signupCustomer()]).getOrImportCustomer(TENANT_A).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StripeOwnershipError);
    expect(err.detail).toContain('repairStripeCustomerMetadata');
    expect(err.detail).not.toContain('linkStripeCustomerToTenant');
  });

  it.each([
    ['legacy_mapping', { mappingCreatedAt: new Date(TENANT_CREATED.getTime() + 10 * 60_000) }, {}, [{ id: 'sub_signup', metadata: { tenant_id: TENANT_A } }]],
    ['customer_names_other_tenant', {}, { tenant_id: TENANT_B }, [{ id: 'sub_signup', metadata: { tenant_id: TENANT_A } }]],
    ['binding_mismatch', { bindingTenant: TENANT_B }, {}, [{ id: 'sub_signup', metadata: { tenant_id: TENANT_A } }]],
    ['subscription_names_other_tenant', {}, {}, [{ id: 'sub_signup', metadata: { tenant_id: TENANT_A } }, { id: 'sub_foreign', status: 'canceled', metadata: { tenant_id: TENANT_B } }]],
    ['no_subscriptions', {}, {}, []],
    ['no_stamped_subscription', { recordSubs: [] as string[] }, {}, [{ id: 'sub_signup', metadata: { tenant_id: TENANT_A } }]],
  ] as const)('refuses with %s and writes nothing', async (refusal, seed, metadata, subs) => {
    await seedCreationMapping(seed as any);
    const customers = [signupCustomer({ ...metadata })];
    const service = makeService(customers, { cus_signup: [...subs] });

    const result = await service.repairStripeCustomerMetadata(TENANT_A, OPTS);

    expect(result).toMatchObject({ outcome: 'refused', refusal });
    expect(service.stripe.customers.update).not.toHaveBeenCalled();
    expect(customers[0].metadata).toEqual(metadata);
    expect(await count('audit_logs')).toBe(0);
  });

  it('legacy mapping refusal tells the operator to verify by hand', async () => {
    await seedCreationMapping({ mappingCreatedAt: new Date(TENANT_CREATED.getTime() + 10 * 60_000) });
    const result = await makeService([signupCustomer()]).repairStripeCustomerMetadata(TENANT_A, OPTS);
    expect(result.detail).toMatch(/legacy mapping: verify by hand/);
  });

  it('dry-run reads only: no Stripe update, no audit row', async () => {
    await seedCreationMapping();
    const customers = [signupCustomer()];
    const service = makeService(customers, { cus_signup: [{ id: 'sub_signup', metadata: { tenant_id: TENANT_A } }] });

    const result = await service.repairStripeCustomerMetadata(TENANT_A, { actor: '', reason: '', dryRun: true });

    expect(result).toMatchObject({ outcome: 'would_stamp' });
    expect(service.stripe.customers.update).not.toHaveBeenCalled();
    expect(customers[0].metadata).toEqual({});
    expect(await count('audit_logs')).toBe(0);
  });

  it('a write requires a non-empty actor and reason', async () => {
    await seedCreationMapping();
    const service = makeService([signupCustomer()], { cus_signup: [{ id: 'sub_signup', metadata: { tenant_id: TENANT_A } }] });
    await expect(service.repairStripeCustomerMetadata(TENANT_A, { actor: ' ', reason: 'r' })).rejects.toThrow(/actor and reason/);
    expect(service.stripe.customers.update).not.toHaveBeenCalled();
  });

  it('refuses a tenant with no mapping', async () => {
    const result = await makeService([]).repairStripeCustomerMetadata(TENANT_A, OPTS);
    expect(result).toMatchObject({ outcome: 'refused', refusal: 'no_mapping' });
  });
});
