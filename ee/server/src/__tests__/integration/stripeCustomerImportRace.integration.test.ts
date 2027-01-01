import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

const connection = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return { ...actual, getConnection: vi.fn(async () => connection.current) };
});

import { StripePaymentProvider } from '../../lib/payments/StripePaymentProvider';
import { StripeCustomerImportService, type ReviewedImportRow, type StripeImportGateway } from '../../lib/payments/StripeCustomerImportService';
import {
  classifyImport, rowFingerprint,
  type RowTarget, type StripeCustomerSnapshot,
} from '../../lib/payments/stripeImportClassifier';
import { redactAlgaState, redactCustomer } from '../../lib/payments/stripeImportRedaction';
import { PAYMENT_CUSTOMER_LINK_INDEX } from '../../lib/payments/paymentCustomerLink';

/**
 * Competing imports need committed data and separate pool connections, so unlike
 * the executor suite this one cannot run inside a rolled-back transaction.
 */
const PERMISSIONS = { createClient: true, createProfile: true };
/** The tenant's verified Stripe account. */
const ACCOUNT_ID = 'acct_test';
const PROVIDER_CONFIG = { secretKey: 'sk_test_tenant', webhookSecret: '', publishableKey: 'pk_test', accountId: ACCOUNT_ID };
let db: Knex;
const tenants: string[] = [];

beforeAll(async () => {
  process.env.APP_ENV = process.env.APP_ENV || 'test';
  db = await createTestDbConnection();
  connection.current = db;
}, 590_000);
afterAll(async () => { await db?.destroy().catch(() => undefined); });
afterEach(async () => {
  connection.current = db;
  for (const tenant of tenants.splice(0)) {
    for (const table of ['payment_methods', 'client_payment_customers', 'client_billing_profiles', 'clients', 'tenants']) {
      await db(table).where({ tenant }).del();
    }
  }
});

async function seedTenant() {
  const tenant = randomUUID();
  tenants.push(tenant);
  await db('tenants').insert({ tenant, client_name: 'Race Tenant', email: `race-${tenant}@example.test` });
  return tenant;
}

async function seedProfile(tenant: string, name: string) {
  const clientId = randomUUID(); const profileId = randomUUID();
  await db('clients').insert({ tenant, client_id: clientId, client_name: name, default_currency_code: 'USD' });
  await db('client_billing_profiles').insert({ tenant, billing_profile_id: profileId, client_id: clientId, name: 'Default', is_default: true });
  return { clientId, profileId };
}

const to = (clientId: string, billingProfileId: string): RowTarget => ({ kind: 'profile', clientId, billingProfileId });

const stripeCustomer = (id: string): StripeCustomerSnapshot => ({
  id, name: 'Race Customer', email: 'ap@race.test', currency: null, defaultPaymentMethodId: null, metadata: {},
  paymentMethods: [{ id: `pm_${id.slice(4)}`, type: 'card', created: 1, metadata: {}, offSessionEvidence: true,
    card: { brand: 'visa', last4: '4242', expMonth: 7, expYear: 2031, fingerprint: `fp_${id}` } }],
});

/** A fake Stripe account; `writes` records what this one importer changed in it. */
function fakeStripe(account: Record<string, StripeCustomerSnapshot>, writes: string[]): StripeImportGateway {
  const methods = () => Object.values(account).flatMap((c) => c.paymentMethods);
  return {
    capabilities: () => ({ supportedCurrencies: ['USD'] }),
    getCustomerImportSnapshot: async (id) => (account[id] ? structuredClone(account[id]) : null),
    listCustomersForImport: async () => ({ customers: Object.values(account), truncated: false }),
    updateCustomerMetadata: async (id, metadata) => {
      writes.push(`customer:${id}`);
      account[id].metadata = { ...account[id].metadata, ...metadata };
      return { ...account[id].metadata };
    },
    updateSavedPaymentMethodMetadata: async (id, metadata) => {
      writes.push(`pm:${id}`);
      const method = methods().find((m) => m.id === id)!;
      method.metadata = { ...method.metadata, ...metadata };
      return { ...method.metadata };
    },
  };
}

/** One person's screen: their own service and the rows they reviewed. */
async function importer(tenant: string, account: Record<string, StripeCustomerSnapshot>, customerId: string, target: RowTarget,
  gateway?: StripeImportGateway) {
  const writes: string[] = [];
  const service = new StripeCustomerImportService(tenant, db, gateway ?? fakeStripe(account, writes), ACCOUNT_ID);
  const alga = redactAlgaState(await service.loadAlgaState(PERMISSIONS));
  const customers = (await service.readCustomers([customerId])).flatMap((r) => (r.snapshot ? [redactCustomer(r.snapshot)] : []));
  const input = { rowId: customerId, customerId, target };
  const plan = classifyImport({ rows: [input], customers, alga }).rows;
  const submit: ReviewedImportRow[] = [{ ...input, digest: rowFingerprint(plan[0]) }];
  return { writes, run: async () => (await service.execute(submit, { permissions: PERMISSIONS }))[0] };
}

type Importer = Awaited<ReturnType<typeof importer>>;

/**
 * Holds every insert into the link table (reads continue) until each importer has
 * either reached its insert or finished, which makes their checks overlap.
 */
async function race<T>(runs: Array<() => Promise<T>>): Promise<T[]> {
  const gate = await db.transaction();
  let settled = 0;
  let pending: Promise<T>[] = [];
  try {
    await gate.raw('LOCK TABLE client_payment_customers IN SHARE MODE');
    pending = runs.map((run) => run().finally(() => { settled += 1; }));
    const deadline = Date.now() + 20_000;
    for (;;) {
      const { rows } = await db.raw(
        `SELECT count(*)::int AS waiting FROM pg_locks
          WHERE NOT granted AND relation = 'client_payment_customers'::regclass`,
      );
      if (rows[0].waiting + settled >= runs.length) break;
      if (Date.now() > deadline) throw new Error('Importers never reached the link table');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await gate.rollback();
  }
  return Promise.all(pending);
}

describe('Competing Stripe customer imports (DB integration)', () => {
  it('links one customer to one profile when two people import it at once', async () => {
    const tenant = await seedTenant();
    const targets = [await seedProfile(tenant, 'Race Client A'), await seedProfile(tenant, 'Race Client B')];
    const account = { cus_race1: stripeCustomer('cus_race1') };
    const importers: Importer[] = [];
    for (const t of targets) importers.push(await importer(tenant, account, 'cus_race1', to(t.clientId, t.profileId)));

    const results = await race(importers.map((i) => i.run));

    // Soft, so a regression reports both the outcomes and the links they left behind.
    expect.soft(results.map((r) => r.status).sort()).toEqual(['changed', 'imported']);
    const links = await db('client_payment_customers').where({ tenant, external_customer_id: 'cus_race1' });
    expect.soft(links).toHaveLength(1);
    const winner = results.findIndex((r) => r.status === 'imported');
    const won = targets[winner];
    expect(links[0]).toMatchObject({ client_id: won.clientId, billing_profile_id: won.profileId });
    expect(account.cus_race1.metadata).toMatchObject({ client_id: won.clientId, billing_profile_id: won.profileId });
    expect(results[1 - winner]).toMatchObject({ reason: 'customer-import-in-progress', methodsImported: 0 });
    expect(importers[1 - winner].writes).toEqual([]);
    expect(await db('payment_methods').where({ tenant }).select('billing_profile_id')).toEqual([{ billing_profile_id: won.profileId }]);

    const stripe = {
      customers: {
        retrieve: vi.fn(async () => ({ id: 'cus_race1', metadata: account.cus_race1.metadata })),
        update: vi.fn(), list: vi.fn(), create: vi.fn(),
      },
    };
    const provider = new StripePaymentProvider(tenant);
    (provider as any).stripe = stripe;
    (provider as any).config = PROVIDER_CONFIG;
    await expect(provider.getOrCreateCustomer(won.clientId, 'ap@race.test', 'A', won.profileId)).resolves.toBe('cus_race1');
    expect(stripe.customers.create).not.toHaveBeenCalled();
  });

  it('creates one new client when both people import the customer as a new client', async () => {
    const tenant = await seedTenant();
    const account = { cus_race2: stripeCustomer('cus_race2') };
    const importers: Importer[] = [];
    for (const name of ['New Client A', 'New Client B']) {
      importers.push(await importer(tenant, account, 'cus_race2', { kind: 'new-client', name, billingEmail: 'ap@race.test', profileName: '' }));
    }

    const results = await race(importers.map((i) => i.run));

    expect(results.map((r) => r.status).sort()).toEqual(['changed', 'imported']);
    const winner = results.findIndex((r) => r.status === 'imported');
    expect(results[1 - winner]).toMatchObject({ reason: 'customer-import-in-progress' });
    expect(results[1 - winner].createdClient).toBeUndefined();
    expect(importers[1 - winner].writes).toEqual([]);
    expect((await db('clients').where({ tenant })).map((c: any) => c.client_id)).toEqual([results[winner].clientId]);
    expect(await db('client_payment_customers').where({ tenant })).toHaveLength(1);
  });

  it('links one of two billing profiles of the same client', async () => {
    const tenant = await seedTenant();
    const { clientId, profileId } = await seedProfile(tenant, 'Two Profiles');
    const second = randomUUID();
    await db('client_billing_profiles').insert({ tenant, billing_profile_id: second, client_id: clientId, name: 'Second', is_default: false });
    const account = { cus_race3: stripeCustomer('cus_race3') };
    const importers: Importer[] = [];
    for (const id of [profileId, second]) importers.push(await importer(tenant, account, 'cus_race3', to(clientId, id)));

    const results = await race(importers.map((i) => i.run));

    expect(results.map((r) => r.status).sort()).toEqual(['changed', 'imported']);
    const winner = results.findIndex((r) => r.status === 'imported');
    expect(importers[1 - winner].writes).toEqual([]);
    expect((await db('client_payment_customers').where({ tenant })).map((l: any) => l.billing_profile_id))
      .toEqual([[profileId, second][winner]]);
  });

  it('does not make imports of different customers wait for each other', async () => {
    const tenant = await seedTenant();
    const account = { cus_race4: stripeCustomer('cus_race4'), cus_race5: stripeCustomer('cus_race5') };
    const importers: Importer[] = [];
    for (const id of ['cus_race4', 'cus_race5']) {
      const target = await seedProfile(tenant, `Client ${id}`);
      importers.push(await importer(tenant, account, id, to(target.clientId, target.profileId)));
    }

    const results = await race(importers.map((i) => i.run));

    expect(results.map((r) => r.status)).toEqual(['imported', 'imported']);
    expect(await db('client_payment_customers').where({ tenant })).toHaveLength(2);
  });

  it('releases the customer after a Stripe failure, then tells a later importer who has it', async () => {
    const tenant = await seedTenant();
    const first = await seedProfile(tenant, 'Retry Client');
    const later = await seedProfile(tenant, 'Later Client');
    const account = { cus_race6: stripeCustomer('cus_race6') };
    const writes: string[] = [];
    const gateway = fakeStripe(account, writes);
    const stamp = gateway.updateCustomerMetadata;
    gateway.updateCustomerMetadata = async () => { throw new Error('Stripe is down'); };
    const slow = await importer(tenant, account, 'cus_race6', to(later.clientId, later.profileId));
    const retry = await importer(tenant, account, 'cus_race6', to(first.clientId, first.profileId), gateway);

    expect(await retry.run()).toMatchObject({ status: 'failed', error: 'Stripe is down' });
    gateway.updateCustomerMetadata = stamp;
    expect(await retry.run()).toMatchObject({ status: 'imported' });

    expect(await slow.run()).toMatchObject({ status: 'changed', reason: 'customer-claimed-by-other' });
    expect(slow.writes).toEqual([]);
  });

  it('saves nothing when a link that takes no lock commits first', async () => {
    const tenant = await seedTenant();
    const mine = await seedProfile(tenant, 'Import Client');
    const theirs = await seedProfile(tenant, 'Payment Link Client');
    const account = { cus_race7: stripeCustomer('cus_race7') };
    const loser = await importer(tenant, account, 'cus_race7', to(mine.clientId, mine.profileId));

    const other = await db.transaction();
    let result: Awaited<ReturnType<typeof loser.run>>;
    try {
      await other('client_payment_customers').insert(linkRow(tenant, theirs, 'cus_race7'));
      const running = loser.run();
      await vi.waitFor(async () => {
        const { rows } = await db.raw("SELECT 1 FROM pg_locks WHERE NOT granted AND locktype = 'transactionid'");
        expect(rows.length).toBeGreaterThan(0);
      }, { timeout: 20_000, interval: 25 });
      await other.commit();
      result = await running;
    } finally {
      if (!other.isCompleted()) await other.rollback();
    }

    expect(result).toMatchObject({ status: 'changed', reason: 'customer-claimed-by-other', methodsImported: 0 });
    expect((await db('client_payment_customers').where({ tenant })).map((l: any) => l.billing_profile_id)).toEqual([theirs.profileId]);
    expect(await db('payment_methods').where({ tenant })).toEqual([]);
  });
});

const linkRow = (tenant: string, target: { clientId: string; profileId: string }, customerId: string) => ({
  tenant, client_id: target.clientId, billing_profile_id: target.profileId, provider_type: 'stripe', external_customer_id: customerId,
});

describe('Payment links and the one-customer rule (DB integration)', () => {
  /** Stripe finds `customerId` by email, and its metadata names `target`. */
  function providerFinding(tenant: string, customerId: string, target: { clientId: string; profileId: string }) {
    const stripe = {
      customers: {
        retrieve: vi.fn(), update: vi.fn(),
        list: vi.fn(async () => ({ data: [{ id: customerId,
          metadata: { tenant_id: tenant, client_id: target.clientId, billing_profile_id: target.profileId,
            stripe_account_id: ACCOUNT_ID } }] })),
        create: vi.fn(async () => ({ id: 'cus_fresh' })),
      },
    };
    const provider = new StripePaymentProvider(tenant);
    (provider as any).stripe = stripe;
    (provider as any).config = PROVIDER_CONFIG;
    return { stripe, link: () => provider.getOrCreateCustomer(target.clientId, 'ap@race.test', 'A', target.profileId) };
  }

  /** The pool, with the first link write failing as `error`. */
  const failingFirstWrite = (error: object) => {
    let failed = false;
    return new Proxy(db, {
      get: (target, property) => {
        if (property !== 'transaction' || failed) return Reflect.get(target, property);
        return async () => { failed = true; throw error; };
      },
    });
  };
  const violation = { code: '23505', constraint: `${PAYMENT_CUSTOMER_LINK_INDEX}_102045` };

  it('creates a new customer when the email match is linked to another profile', async () => {
    const tenant = await seedTenant();
    const owner = await seedProfile(tenant, 'Owner Client');
    const mine = await seedProfile(tenant, 'My Client');
    await db('client_payment_customers').insert(linkRow(tenant, owner, 'cus_taken'));
    const { stripe, link } = providerFinding(tenant, 'cus_taken', mine);

    await expect(link()).resolves.toBe('cus_fresh');

    expect(stripe.customers.create).toHaveBeenCalledTimes(1);
    const links = await db('client_payment_customers').where({ tenant }).select('billing_profile_id', 'external_customer_id');
    expect(links).toHaveLength(2);
    expect(links).toEqual(expect.arrayContaining([
      { billing_profile_id: owner.profileId, external_customer_id: 'cus_taken' },
      { billing_profile_id: mine.profileId, external_customer_id: 'cus_fresh' },
    ]));
  });

  it('keeps the customer when a simultaneous request for the same profile saved it first', async () => {
    const tenant = await seedTenant();
    const mine = await seedProfile(tenant, 'My Client');
    await db('client_payment_customers').insert(linkRow(tenant, mine, 'cus_mine'));
    const { stripe, link } = providerFinding(tenant, 'cus_mine', mine);
    // The stored link fails verification, so the email search runs as it would for a first link.
    stripe.customers.retrieve.mockRejectedValue(new Error('not yet visible'));
    connection.current = failingFirstWrite(violation);

    await expect(link()).resolves.toBe('cus_mine');
    expect(stripe.customers.create).not.toHaveBeenCalled();
  });

  it('rethrows any other write failure', async () => {
    const tenant = await seedTenant();
    const mine = await seedProfile(tenant, 'My Client');
    const { stripe, link } = providerFinding(tenant, 'cus_mine', mine);
    connection.current = failingFirstWrite({ code: '23505', constraint: 'client_payment_customers_profile_unique' });

    await expect(link()).rejects.toMatchObject({ constraint: 'client_payment_customers_profile_unique' });
    expect(stripe.customers.create).not.toHaveBeenCalled();
  });
});
