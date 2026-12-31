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

/**
 * Competing imports need committed data and separate pool connections, so unlike
 * the executor suite this one cannot run inside a rolled-back transaction.
 */
const PERMISSIONS = { createClient: true, createProfile: true };
let db: Knex;
const tenants: string[] = [];

beforeAll(async () => {
  process.env.APP_ENV = process.env.APP_ENV || 'test';
  db = await createTestDbConnection();
  connection.current = db;
}, 590_000);
afterAll(async () => { await db?.destroy().catch(() => undefined); });
afterEach(async () => {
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
async function importer(tenant: string, account: Record<string, StripeCustomerSnapshot>, customerId: string, target: RowTarget) {
  const writes: string[] = [];
  const service = new StripeCustomerImportService(tenant, db, fakeStripe(account, writes));
  const alga = redactAlgaState(await service.loadAlgaState(PERMISSIONS));
  const customers = (await service.readCustomers([customerId])).flatMap((r) => (r.snapshot ? [redactCustomer(r.snapshot)] : []));
  const input = { rowId: customerId, customerId, target };
  const plan = classifyImport({ rows: [input], customers, alga }).rows;
  const submit: ReviewedImportRow[] = [{ ...input, digest: rowFingerprint(plan[0]) }];
  return { writes, run: async () => (await service.execute(submit, { permissions: PERMISSIONS }))[0] };
}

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
    const importers = [];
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
    await expect(provider.getOrCreateCustomer(won.clientId, 'ap@race.test', 'A', won.profileId)).resolves.toBe('cus_race1');
    expect(stripe.customers.create).not.toHaveBeenCalled();
  });
});
