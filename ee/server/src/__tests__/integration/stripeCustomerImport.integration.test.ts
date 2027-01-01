import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

const connection = vi.hoisted(() => ({ current: null as unknown }));
const session = vi.hoisted(() => ({ tenant: '', denied: new Set<string>() }));
const published = vi.hoisted(() => ({ events: [] as any[] }));
vi.mock('@alga-psa/auth', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/auth')>('@alga-psa/auth');
  return {
    ...actual,
    withAuth: (fn: any) => (...args: any[]) => fn({ user_id: USER_ID, user_type: 'internal' }, { tenant: session.tenant }, ...args),
    hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => !session.denied.has(`${resource}:${action}`)),
  };
});
vi.mock('@/lib/db', () => ({ createTenantKnex: vi.fn(async () => ({ knex: connection.current, tenant: session.tenant })) }));
vi.mock('@alga-psa/clients/actions', () => ({ setClientAutopay: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(async (event: any) => { published.events.push(event); }) }));
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return { ...actual, getConnection: vi.fn(async () => connection.current) };
});

import { StripePaymentProvider } from '../../lib/payments/StripePaymentProvider';
import { StripeCustomerImportService, type ReviewedImportRow, type StripeImportGateway } from '../../lib/payments/StripeCustomerImportService';
import {
  classifyImport, rowFingerprint,
  type RowTarget, type StripeCustomerSnapshot, type StripePaymentMethodSnapshot,
} from '../../lib/payments/stripeImportClassifier';
import { redactAlgaState, redactCustomer } from '../../lib/payments/stripeImportRedaction';
import {
  executeStripeImportAction, getStripeImportReviewAction, readStripeImportCustomersAction,
} from '../../lib/actions/stripe-import-actions';

const USER_ID = '7f1d8a52-3f0e-4c55-9a57-2b8f0b9f3a11';
const PERMISSIONS = { createClient: true, createProfile: true };
let db: Knex;

const to = (clientId: string, billingProfileId: string): RowTarget => ({ kind: 'profile', clientId, billingProfileId });

/** What a screen showing these rows right now would submit. */
async function reviewed(service: StripeCustomerImportService, rows: Array<{ customerId: string; target: RowTarget; attested?: boolean }>) {
  const alga = redactAlgaState(await service.loadAlgaState(PERMISSIONS));
  const customers = (await service.readCustomers(rows.map((r) => r.customerId))).flatMap((r) => (r.snapshot ? [redactCustomer(r.snapshot)] : []));
  const inputs = rows.map((r) => ({ rowId: r.customerId, ...r }));
  const plan = classifyImport({ rows: inputs, customers, alga }).rows;
  const submit: ReviewedImportRow[] = inputs.map((row, i) => ({ ...row, digest: rowFingerprint(plan[i]) }));
  return { plan, submit };
}

const run = async (service: StripeCustomerImportService, submit: ReviewedImportRow[], options: Partial<Parameters<StripeCustomerImportService['execute']>[1]> = {}) =>
  service.execute(submit, { permissions: PERMISSIONS, ...options });

const stripeCustomer = (id: string, name: string, email: string | null = null, methods: StripePaymentMethodSnapshot[] = []): StripeCustomerSnapshot =>
  ({ id, name, email, currency: null, defaultPaymentMethodId: null, metadata: {}, paymentMethods: methods });

const card = (id: string, created: number, evidence = true) => ({
  id, type: 'card', created, metadata: {} as Record<string, string>, offSessionEvidence: evidence,
  card: { brand: 'visa', last4: id.slice(-4).padStart(4, '0'), expMonth: 7, expYear: 2031, fingerprint: `fp_${id}` },
});

function bank(customerId: string): StripePaymentMethodSnapshot {
  return { id: 'pm_achimport', type: 'us_bank_account', created: 100, metadata: {}, offSessionEvidence: false,
    bank: { customerId, last4: '6789', name: 'Bank fixture', accountType: 'checking', fingerprint: 'fp_bank',
      evidence: { verification: 'verified', reason: null, setupIntentId: 'seti_ach',
        authorization: { mandateId: 'mandate_ach', acceptedAt: 1700000000, acceptanceType: 'online' } } } };
}

/** A fake Stripe account that records every write in order. */
function fakeStripe(customers: Record<string, StripeCustomerSnapshot>, events: string[]): StripeImportGateway {
  return {
    capabilities: () => ({ supportedCurrencies: ['USD', 'EUR'] }),
    getCustomerImportSnapshot: async (id) => (customers[id] ? structuredClone(customers[id]) : null),
    listCustomersForImport: async () => ({ customers: Object.values(customers), truncated: false }),
    updateCustomerMetadata: async (id, metadata) => { events.push(`customer:${id}`); customers[id].metadata = { ...customers[id].metadata, ...metadata }; return { ...customers[id].metadata }; },
    updateSavedPaymentMethodMetadata: async (id, metadata) => {
      events.push(`pm:${id}`);
      for (const c of Object.values(customers)) for (const pm of c.paymentMethods) if (pm.id === id) pm.metadata = { ...pm.metadata, ...metadata };
      for (const c of Object.values(customers)) for (const pm of c.paymentMethods) if (pm.id === id) return { ...pm.metadata };
      return {};
    },
  };
}

beforeAll(async () => {
  process.env.APP_ENV = process.env.APP_ENV || 'test';
  db = await createTestDbConnection();
}, 590_000);
afterAll(async () => { await db?.destroy().catch(() => undefined); });

describe('StripeCustomerImportService executor (DB integration)', () => {
  async function seed(trx: Knex.Transaction, currency = 'USD') {
    const tenant = randomUUID(); const clientId = randomUUID(); const profileId = randomUUID();
    await trx('tenants').insert({ tenant, client_name: 'Import Tenant', email: `imp-${tenant}@example.test` });
    await trx('clients').insert({ tenant, client_id: clientId, client_name: 'Import Client', default_currency_code: currency });
    await trx('client_billing_profiles').insert({ tenant, billing_profile_id: profileId, client_id: clientId, name: 'Default', is_default: true });
    return { tenant, clientId, profileId };
  }

  it('stamps Stripe metadata before writing the mapping, matches the SavedPaymentMethodService row shape, sets default in a second pass, and is idempotent', async () => {
    const trx = await db.transaction();
    try {
      const { tenant, clientId, profileId } = await seed(trx);
      const events: string[] = [];
      const customers: Record<string, StripeCustomerSnapshot> = {
        cus_import1: { id: 'cus_import1', email: 'ap@x.test', name: 'X', currency: null, defaultPaymentMethodId: 'pm_aaaa1111', metadata: {},
          paymentMethods: [card('pm_aaaa1111', 100), card('pm_bbbb2222', 200, false), { id: 'pm_bank', type: 'us_bank_account', created: 1, metadata: {}, offSessionEvidence: false }] },
      };
      connection.current = trx;

      // Observe the mapping write relative to the Stripe stamp.
      const mappingAtStamp: boolean[] = [];
      const gateway = fakeStripe(customers, events);
      const original = gateway.updateCustomerMetadata;
      gateway.updateCustomerMetadata = async (...args) => {
        mappingAtStamp.push(!!(await trx('client_payment_customers').where({ tenant, client_id: clientId }).first()));
        return original(...args);
      };
      const svc = new StripeCustomerImportService(tenant, trx as unknown as Knex, gateway, 'acct_test');

      const input = [{ customerId: 'cus_import1', target: to(clientId, profileId) }];
      const { plan, submit } = await reviewed(svc, input);
      expect(plan[0].action).toBe('adopt');
      expect(plan[0].methods.find((c) => c.externalPaymentMethodId === 'pm_bank')).toMatchObject({ action: 'skip', reason: 'bank-verification-unproven' });
      expect(await trx('client_payment_customers').where({ tenant })).toHaveLength(0); // reviewing writes nothing
      expect(events).toEqual([]);

      const enroll = vi.fn();
      const results = await run(svc, submit, { enroll });
      expect(results[0]).toMatchObject({ status: 'imported', methodsImported: 2, enrollment: 'not-requested' });
      expect(enroll).not.toHaveBeenCalled(); // import alone never enrolls
      expect(mappingAtStamp).toEqual([false]); // metadata stamped while no mapping existed yet
      expect(events[0]).toBe('customer:cus_import1');

      const mapping = await trx('client_payment_customers').where({ tenant, client_id: clientId, billing_profile_id: profileId }).first();
      expect(mapping.external_customer_id).toBe('cus_import1');
      expect(mapping.metadata).toMatchObject({ stripe_account_id: 'acct_test' });
      expect(customers.cus_import1.metadata).toMatchObject({ stripe_account_id: 'acct_test' });
      expect(customers.cus_import1.paymentMethods.filter((m) => m.id !== 'pm_bank').every((m) => m.metadata.stripe_account_id === 'acct_test')).toBe(true);
      expect(customers.cus_import1.paymentMethods.find((m) => m.id === 'pm_bank')?.metadata).toEqual({});
      const methods = await trx('payment_methods').where({ tenant }).orderBy('external_payment_method_id');
      expect(methods).toHaveLength(2);
      expect(methods[0]).toMatchObject({
        client_id: clientId, billing_profile_id: profileId, type: 'credit_card', last4: '1111', exp_month: '7', exp_year: '2031',
        provider_type: 'stripe', external_payment_method_id: 'pm_aaaa1111', external_customer_id: 'cus_import1', brand: 'visa',
        fingerprint: 'fp_pm_aaaa1111', status: 'active', is_deleted: false, is_default: true,
      });
      expect(methods.filter((m: any) => m.is_default)).toHaveLength(1); // customer's own default won

      // Re-run: nothing new, no Stripe writes.
      const writesBefore = events.length;
      const again = await reviewed(svc, input);
      expect(again.plan[0].action).toBe('already-imported');
      expect((await run(svc, again.submit))[0]).toMatchObject({ status: 'unchanged', methodsImported: 0 });
      expect(events.length).toBe(writesBefore);
      expect(await trx('payment_methods').where({ tenant })).toHaveLength(2);
      expect(await trx('client_payment_customers').where({ tenant })).toHaveLength(1);
    } finally { await trx.rollback(); }
  });

  it('enrolls only attested rows, through the enroll callback with the default card', async () => {
    const trx = await db.transaction();
    try {
      const { tenant, clientId, profileId } = await seed(trx, 'EUR');
      connection.current = trx;
      const customers: Record<string, StripeCustomerSnapshot> = {
        cus_import2: { id: 'cus_import2', email: null, name: null, currency: 'eur', defaultPaymentMethodId: null, metadata: {}, paymentMethods: [card('pm_cccc3333', 100)] },
      };
      const svc = new StripeCustomerImportService(tenant, trx as unknown as Knex, fakeStripe(customers, []), 'acct_test');
      const input = [{ customerId: 'cus_import2', target: to(clientId, profileId) }];
      const enroll = vi.fn().mockResolvedValue(undefined);

      const unattested = await run(svc, (await reviewed(svc, input)).submit, { enroll });
      expect(unattested[0].enrollment).toBe('not-requested');
      expect(enroll).not.toHaveBeenCalled();

      // Attestation on a later (already-imported) run enrolls with the internal id of the default card.
      const later = await reviewed(svc, [{ ...input[0], attested: true }]);
      expect(later.plan[0]).toMatchObject({ action: 'already-imported', enrollable: true, currency: 'eur' });
      const attested = await run(svc, later.submit, { enroll });
      expect(attested[0].enrollment).toBe('enrolled');
      const pm = await trx('payment_methods').where({ tenant, external_payment_method_id: 'pm_cccc3333' }).first();
      expect(enroll).toHaveBeenCalledWith(expect.objectContaining({ clientId, billingProfileId: profileId }), pm.payment_method_id);
    } finally { await trx.rollback(); }
  });

  it('leaves conflicting cards and banks untouched even when an active local default already exists', async () => {
    const trx = await db.transaction();
    try {
      const { tenant, clientId, profileId } = await seed(trx);
      const existing = card('pm_existing', 200);
      const customer: StripeCustomerSnapshot = {
        id: 'cus_conflictCards', email: null, name: null, currency: null, defaultPaymentMethodId: existing.id,
        metadata: {}, paymentMethods: [existing],
      };
      const writes: string[] = [];
      const svc = new StripeCustomerImportService(tenant, trx, fakeStripe({ [customer.id]: customer }, writes), 'acct_test');
      const input = [{ customerId: customer.id, target: to(clientId, profileId), attested: true }];
      expect((await run(svc, (await reviewed(svc, input)).submit))[0].methodsImported).toBe(1);
      const defaultRow = await trx('payment_methods').where({ tenant, is_default: true }).first();

      existing.metadata = { tenant_id: 'other' };
      for (const field of ['client_id', 'billing_profile_id', 'stripe_account_id']) {
        const conflicting = card(`pm_${field}`, 100);
        conflicting.metadata[field] = 'other';
        customer.paymentMethods.push(conflicting);
      }
      const foreignBank = bank(customer.id);
      foreignBank.metadata = { tenant_id: tenant, stripe_account_id: 'acct_other' };
      customer.paymentMethods.push(foreignBank, card('pm_unclaimed', 99));

      writes.length = 0;
      const again = await reviewed(svc, input);
      expect(again.plan[0].methods.filter((method) => method.action === 'conflict')).toHaveLength(5);
      expect(again.plan[0].enrollable).toBe(false);
      const enroll = vi.fn();
      const [result] = await run(svc, again.submit, { enroll });
      expect(result).toMatchObject({ status: 'imported', methodsImported: 1, enrollment: 'not-eligible' });
      expect(writes).toEqual(['pm:pm_unclaimed']);
      expect(enroll).not.toHaveBeenCalled();
      const methods = await trx('payment_methods').where({ tenant }).orderBy('external_payment_method_id');
      expect(methods).toEqual([defaultRow, expect.objectContaining({ external_payment_method_id: 'pm_unclaimed', is_default: false })]);
    } finally { await trx.rollback(); }
  });

  it('getOrCreateCustomer reuses an imported cus_ instead of creating or listing customers', async () => {
    const trx = await db.transaction();
    try {
      const { tenant, clientId, profileId } = await seed(trx);
      connection.current = trx;
      const customers: Record<string, StripeCustomerSnapshot> = {
        cus_import3: { id: 'cus_import3', email: 'a@x.test', name: 'A', currency: null, defaultPaymentMethodId: null,
          metadata: { tenant_id: tenant, stripe_account_id: 'acct_test' }, paymentMethods: [card('pm_dddd4444', 1)] },
      };
      const svc = new StripeCustomerImportService(tenant, trx as unknown as Knex, fakeStripe(customers, []), 'acct_test');
      const partial = await reviewed(svc, [{ customerId: 'cus_import3', target: to(clientId, profileId) }]);
      expect(partial.plan[0].needsCustomerStamp).toBe(true);
      await run(svc, partial.submit);
      expect(customers.cus_import3.metadata).toMatchObject({ tenant_id: tenant, client_id: clientId, billing_profile_id: profileId, stripe_account_id: 'acct_test' });

      const stripe = {
        customers: {
          retrieve: vi.fn(async () => ({ id: 'cus_import3', metadata: customers.cus_import3.metadata })),
          update: vi.fn(), list: vi.fn(), create: vi.fn(),
        },
      };
      const provider = new StripePaymentProvider(tenant);
      (provider as any).stripe = stripe;
      (provider as any).config = { secretKey: 'sk_test_tenant', webhookSecret: '', publishableKey: 'pk_test', accountId: 'acct_test' };
      await expect(provider.getOrCreateCustomer(clientId, 'a@x.test', 'A', profileId)).resolves.toBe('cus_import3');
      expect(stripe.customers.create).not.toHaveBeenCalled();
      expect(stripe.customers.list).not.toHaveBeenCalled();
      expect(await trx('client_payment_customers').where({ tenant })).toHaveLength(1);
    } finally { await trx.rollback(); }
  });

  it('re-stamps after Stripe metadata drift despite idempotency replay, and fails the row (no mapping) when the stamp does not land', async () => {
    const trx = await db.transaction();
    try {
      const { tenant, clientId, profileId } = await seed(trx);
      connection.current = trx;
      const customers: Record<string, StripeCustomerSnapshot> = {
        cus_drift1: { id: 'cus_drift1', email: 'a@x.test', name: 'A', currency: null, defaultPaymentMethodId: null, metadata: {}, paymentMethods: [card('pm_eeee5555', 1)] },
      };
      // Stripe-like replay: a reused key returns the first response and writes nothing.
      const cache = new Map<string, Record<string, string>>();
      const keys: string[] = [];
      const base = fakeStripe(customers, []);
      let landStamp = true;
      const gateway: StripeImportGateway = {
        ...base,
        updateCustomerMetadata: async (id, metadata, key) => {
          keys.push(key);
          if (cache.has(key)) return cache.get(key)!;
          const out = landStamp ? await base.updateCustomerMetadata(id, metadata, key) : { ...customers[id].metadata };
          cache.set(key, out);
          return out;
        },
      };
      const svc = new StripeCustomerImportService(tenant, trx as unknown as Knex, gateway, 'acct_test');
      const input = [{ customerId: 'cus_drift1', target: to(clientId, profileId) }];

      expect((await run(svc, (await reviewed(svc, input)).submit))[0].status).toBe('imported');
      expect(customers.cus_drift1.metadata.client_id).toBe(clientId);

      customers.cus_drift1.metadata = {}; // drift
      const drifted = await reviewed(svc, input);
      expect(drifted.plan[0].needsCustomerStamp).toBe(true);
      expect((await run(svc, drifted.submit))[0].status).toBe('imported');
      expect(keys[1]).not.toBe(keys[0]);
      expect(customers.cus_drift1.metadata).toMatchObject({ tenant_id: tenant, client_id: clientId, billing_profile_id: profileId, source: 'alga_import' });
      expect(await trx('client_payment_customers').where({ tenant })).toHaveLength(1);

      // A gateway that reports unstamped metadata fails the row and writes no mapping.
      const other = await seed(trx);
      customers.cus_drift2 = { id: 'cus_drift2', email: null, name: null, currency: null, defaultPaymentMethodId: null, metadata: {}, paymentMethods: [] };
      landStamp = false;
      const svc2 = new StripeCustomerImportService(other.tenant, trx as unknown as Knex, gateway, 'acct_test');
      const res = await run(svc2, (await reviewed(svc2, [{ customerId: 'cus_drift2', target: to(other.clientId, other.profileId) }])).submit);
      expect(res[0].status).toBe('failed');
      expect(res[0].error).toMatch(/did not persist/);
      expect(await trx('client_payment_customers').where({ tenant: other.tenant })).toHaveLength(0);
    } finally { await trx.rollback(); }
  });
  it.each(['USD', 'EUR'])('imports an ACH-only %s customer and preserves the method on rerun', async (currency) => {
    const trx = await db.transaction();
    try {
      const { tenant, clientId, profileId } = await seed(trx, currency);
      const id = 'cus_achimport';
      const customers: Record<string, StripeCustomerSnapshot> = {
        [id]: { id, email: null, name: null, currency: null, defaultPaymentMethodId: 'pm_achimport', metadata: {}, paymentMethods: [bank(id)] },
      };
      const events: string[] = [];
      const svc = new StripeCustomerImportService(tenant, trx, fakeStripe(customers, events), 'acct_test');
      const rows = [{ customerId: id, target: to(clientId, profileId), attested: true }];
      const enroll = vi.fn(async () => undefined);
      const first = await reviewed(svc, rows);
      expect(first.plan[0].warnings).toEqual([]);
      expect(first.plan[0].enrollable).toBe(currency === 'USD');
      const results = await run(svc, first.submit, { enroll });
      expect(results[0]).toMatchObject({ status: 'imported', methodsImported: 1, enrollment: currency === 'USD' ? 'enrolled' : 'not-eligible' });
      expect(events).toEqual(['customer:cus_achimport', 'pm:pm_achimport']);
      const stored = await trx('payment_methods').where({ tenant, external_payment_method_id: 'pm_achimport' }).first();
      expect(stored).toMatchObject({ type: 'bank_account', last4: '6789', brand: null, exp_month: null, exp_year: null,
        bank_name: 'Bank fixture', bank_account_type: 'checking', bank_verification_status: 'verified',
        stripe_setup_intent_id: 'seti_ach', stripe_mandate_id: 'mandate_ach', is_default: currency === 'USD' });
      expect(enroll).toHaveBeenCalledTimes(currency === 'USD' ? 1 : 0);
      const rerun = await reviewed(svc, [{ ...rows[0], attested: false }]);
      expect(rerun.plan[0].methods[0].action).toBe('already-imported');
      expect((await run(svc, rerun.submit))[0]).toMatchObject({ status: 'unchanged', methodsImported: 0 });
      expect(await trx('payment_methods').where({ tenant })).toHaveLength(1);
    } finally { await trx.rollback(); }
  });

  it.each(['before the recheck', 'while rows are being applied'])('refuses to apply an ACH row whose mandate is revoked %s', async (when) => {
    const trx = await db.transaction();
    try {
      const { tenant, clientId, profileId } = await seed(trx);
      connection.current = trx;
      const id = 'cus_revoked';
      const method = bank(id);
      const customers: Record<string, StripeCustomerSnapshot> = {
        [id]: { id, email: null, name: null, currency: null, defaultPaymentMethodId: null, metadata: {}, paymentMethods: [method] },
      };
      const events: string[] = [];
      const gateway = fakeStripe(customers, events);
      const svc = new StripeCustomerImportService(tenant, trx, gateway, 'acct_test');
      const { submit } = await reviewed(svc, [{ customerId: id, target: to(clientId, profileId), attested: true }]);
      const revoke = () => {
        method.bank!.evidence.authorization = null;
        method.bank!.evidence.reason = 'bank-mandate-unusable';
      };
      const read = gateway.getCustomerImportSnapshot;
      let reads = 0;
      if (when === 'before the recheck') revoke();
      else gateway.getCustomerImportSnapshot = async (customerId) => { if (++reads === 2) revoke(); return read(customerId); };
      const enroll = vi.fn();
      expect((await run(svc, submit, { enroll }))[0]).toMatchObject({ status: 'changed', methodsImported: 0 });
      expect(events).toEqual([]);
      expect(enroll).not.toHaveBeenCalled();
      expect(await trx('payment_methods').where({ tenant })).toEqual([]);
    } finally { await trx.rollback(); }
  });
});

/** The screen's own path: the server actions, with verdicts computed from their redacted replies. */
describe('Stripe import review list (server actions, DB integration)', () => {
  /** One transaction per test: a tenant with one client, its default profile, and a fake Stripe account. */
  async function world(
    customers: StripeCustomerSnapshot[],
    body: (w: {
      trx: Knex.Transaction; tenant: string; clientId: string; profileId: string; events: string[];
      account: Record<string, StripeCustomerSnapshot>; gateway: StripeImportGateway;
    }) => Promise<void>,
  ) {
    const trx = await db.transaction();
    const tenant = randomUUID(); const clientId = randomUUID(); const profileId = randomUUID();
    await trx('tenants').insert({ tenant, client_name: 'Import Tenant', email: `imp-${tenant}@example.test` });
    await trx('default_billing_settings').insert({ tenant, default_currency_code: 'EUR' });
    await trx('clients').insert({ tenant, client_id: clientId, client_name: 'Acme', default_currency_code: 'EUR' });
    await trx('client_billing_profiles').insert({ tenant, billing_profile_id: profileId, client_id: clientId, name: 'Acme', is_default: true });
    const events: string[] = [];
    const account = Object.fromEntries(customers.map((c) => [c.id, c]));
    const gateway = fakeStripe(account, events);
    connection.current = trx;
    session.tenant = tenant;
    session.denied.clear();
    published.events.length = 0;
    const create = vi.spyOn(StripeCustomerImportService, 'create')
      .mockImplementation(async (id) => new StripeCustomerImportService(id, trx as unknown as Knex, gateway, 'acct_test'));
    try {
      await body({ trx, tenant, clientId, profileId, events, account, gateway });
    } finally {
      create.mockRestore();
      await trx.rollback();
    }
  }

  async function screen(choices: Record<string, RowTarget>) {
    const review = (await getStripeImportReviewAction()).data!;
    const ids = Object.keys(choices);
    const reads = (await readStripeImportCustomersAction({ customerIds: ids })).data!.customers;
    const rows = ids.map((id) => ({ rowId: id, customerId: id, target: choices[id] }));
    const plan = classifyImport({ rows, customers: reads.flatMap((r) => (r.snapshot ? [r.snapshot] : [])), alga: review.alga }).rows;
    return { review, plan, submit: rows.map((row, i) => ({ ...row, digest: rowFingerprint(plan[i]) })) };
  }
  const submitRows = async (rows: ReviewedImportRow[]) => (await executeStripeImportAction({ rows })).data!.results;

  const fresh = (name: string, billingEmail: string, profileName = ''): RowTarget => ({ kind: 'new-client', name, billingEmail, profileName });
  const count = async (trx: Knex.Transaction, tenant: string) => ({
    clients: (await trx('clients').where({ tenant })).length,
    profiles: (await trx('client_billing_profiles').where({ tenant })).length,
    mappings: (await trx('client_payment_customers').where({ tenant })).length,
    methods: (await trx('payment_methods').where({ tenant })).length,
  });
  const BEFORE = { clients: 1, profiles: 1, mappings: 0, methods: 0 };

  it('creates a new client with its defaults and billing email, stamps Stripe, links it, and payment links reuse it', async () => {
    await world([stripeCustomer('cus_new', 'Initech', 'ap@initech.test', [card('pm_init1111', 5)])], async ({ trx, tenant, account }) => {
      const { review, plan, submit } = await screen({ cus_new: fresh('Initech', 'billing@initech.test') });
      expect(review.matches.cus_new).toEqual({ kind: 'none' });
      expect(plan[0]).toMatchObject({ action: 'adopt', currency: 'eur' });
      expect(await count(trx, tenant)).toEqual(BEFORE);

      const [result] = await submitRows(submit);
      expect(result).toMatchObject({ status: 'imported', methodsImported: 1, clientName: 'Initech', createdClient: { name: 'Initech' } });

      const client = await trx('clients').where({ tenant, client_name: 'Initech' }).first();
      expect(client).toMatchObject({ billing_email: 'billing@initech.test', default_currency_code: 'EUR', is_inactive: false });
      expect(client.properties?.stripe_import).toBeUndefined(); // the mapping is the record now
      const profile = await trx('client_billing_profiles').where({ tenant, client_id: client.client_id }).first();
      expect(profile).toMatchObject({ is_default: true, name: 'Initech' });
      expect(account.cus_new.metadata).toMatchObject({ tenant_id: tenant, client_id: client.client_id, billing_profile_id: profile.billing_profile_id });
      expect(await trx('client_payment_customers').where({ tenant }).first())
        .toMatchObject({ client_id: client.client_id, billing_profile_id: profile.billing_profile_id, external_customer_id: 'cus_new' });
      expect(await trx('payment_methods').where({ tenant }).first())
        .toMatchObject({ client_id: client.client_id, external_payment_method_id: 'pm_init1111', is_default: true });
      expect(published.events).toMatchObject([{ eventType: 'CLIENT_CREATED', ctx: { tenantId: tenant }, idempotencyKey: `client_created:${client.client_id}` }]);

      const stripe = { customers: { retrieve: vi.fn(async () => ({ id: 'cus_new', metadata: account.cus_new.metadata })), update: vi.fn(), list: vi.fn(), create: vi.fn() } };
      const provider = new StripePaymentProvider(tenant);
      (provider as any).stripe = stripe;
      (provider as any).config = { secretKey: 'sk_test_tenant', webhookSecret: '', publishableKey: 'pk_test', accountId: 'acct_test' };
      await expect(provider.getOrCreateCustomer(client.client_id, 'billing@initech.test', 'Initech')).resolves.toBe('cus_new');
      expect(stripe.customers.create).not.toHaveBeenCalled();
    });
  });

  it('puts two rows on one new client with separate profiles and adds a profile to an existing client', async () => {
    const customers = [stripeCustomer('cus_hq', 'Umbrella'), stripeCustomer('cus_west', 'Umbrella West'), stripeCustomer('cus_site', 'Acme Site')];
    await world(customers, async ({ trx, tenant, clientId }) => {
      const { submit } = await screen({
        cus_hq: fresh('Umbrella', 'hq@umbrella.test'),
        cus_west: fresh('Umbrella', 'ignored@umbrella.test', 'West'),
        cus_site: { kind: 'new-profile', clientId, profileName: 'Warehouse' },
      });
      const results = await submitRows(submit);
      expect(results.map((r) => r.status)).toEqual(['imported', 'imported', 'imported']);
      expect(results[1]).toMatchObject({ clientName: 'Umbrella', profileName: 'West', createdProfile: { name: 'West' } });
      expect(results[1].createdClient).toBeUndefined();

      const umbrella = await trx('clients').where({ tenant, client_name: 'Umbrella' });
      expect(umbrella).toHaveLength(1);
      expect(umbrella[0].billing_email).toBe('hq@umbrella.test');
      const mapped = await trx('client_payment_customers as m')
        .join('client_billing_profiles as p', function () { this.on('p.tenant', 'm.tenant').andOn('p.billing_profile_id', 'm.billing_profile_id'); })
        .where('m.tenant', tenant).orderBy('m.external_customer_id').select('m.external_customer_id', 'p.name', 'p.is_default', 'p.client_id');
      expect(mapped).toEqual([
        { external_customer_id: 'cus_hq', name: 'Umbrella', is_default: true, client_id: umbrella[0].client_id },
        { external_customer_id: 'cus_site', name: 'Warehouse', is_default: false, client_id: clientId },
        { external_customer_id: 'cus_west', name: 'West', is_default: false, client_id: umbrella[0].client_id },
      ]);
      expect(published.events).toHaveLength(1);
    });
  });

  it('names what a failed stamp left behind and finds it again, even after name and email were edited', async () => {
    const customers = [stripeCustomer('cus_fail', 'Stripe Name', 'stripe@old.test'), stripeCustomer('cus_site', 'Another', 'another@old.test')];
    await world(customers, async ({ trx, tenant, clientId, gateway }) => {
      const stamp = gateway.updateCustomerMetadata;
      gateway.updateCustomerMetadata = async () => { throw new Error('Stripe is unavailable'); };
      const first = await screen({
        cus_fail: fresh('Edited Name', 'edited@new.test'),
        cus_site: { kind: 'new-profile', clientId, profileName: 'Typed Site' },
      });
      const failed = await submitRows(first.submit);
      expect(failed).toMatchObject([
        { status: 'failed', error: 'Stripe is unavailable', createdClient: { name: 'Edited Name' }, clientName: 'Edited Name' },
        { status: 'failed', createdProfile: { name: 'Typed Site' } },
      ]);
      const after = { clients: 2, profiles: 3, mappings: 0, methods: 0 };
      expect(await count(trx, tenant)).toEqual(after);

      // Reopened later: neither name nor email matches Stripe, the record of the attempt does.
      gateway.updateCustomerMetadata = stamp;
      const review = (await getStripeImportReviewAction()).data!;
      expect(review.matches.cus_fail).toMatchObject({ kind: 'match', matchedBy: 'earlier-import', clientId: failed[0].clientId, billingProfileId: failed[0].billingProfileId });
      expect(review.matches.cus_site).toMatchObject({ kind: 'match', matchedBy: 'earlier-import', clientId, billingProfileId: failed[1].billingProfileId });

      const second = await screen(Object.fromEntries(failed.map((r) => [r.customerId, to(r.clientId!, r.billingProfileId!)])));
      expect((await submitRows(second.submit)).map((r) => r.status)).toEqual(['imported', 'imported']);
      expect(await count(trx, tenant)).toEqual({ ...after, mappings: 2 });
      const clients = await trx('clients').where({ tenant });
      expect(clients.every((c: any) => c.properties?.stripe_import === undefined)).toBe(true);
    });
  });

  it('gives the second row of a shared new client the client the first one made before failing', async () => {
    await world([stripeCustomer('cus_one', 'Hooli'), stripeCustomer('cus_two', 'Hooli')], async ({ trx, tenant, gateway }) => {
      const stamp = gateway.updateCustomerMetadata;
      gateway.updateCustomerMetadata = async (id, ...rest) => {
        if (id === 'cus_one') throw new Error('nope');
        return stamp(id, ...rest);
      };
      const { submit } = await screen({ cus_one: fresh('Hooli', ''), cus_two: fresh('Hooli', '', 'Second') });
      const results = await submitRows(submit);
      expect(results.map((r) => r.status)).toEqual(['failed', 'imported']);
      expect(results[1].clientId).toBe(results[0].clientId);
      expect(await count(trx, tenant)).toEqual({ clients: 2, profiles: 3, mappings: 1, methods: 0 });
    });
  });

  it('matches a stamped customer by its metadata when the local writes never happened', async () => {
    await world([stripeCustomer('cus_half', 'Unrelated', null, [card('pm_half9999', 1)])], async ({ trx, tenant, gateway }) => {
      const stampMethod = gateway.updateSavedPaymentMethodMetadata;
      gateway.updateSavedPaymentMethodMetadata = async () => ({});
      const [failed] = await submitRows((await screen({ cus_half: fresh('Renamed', '') })).submit);
      expect(failed).toMatchObject({ status: 'failed', createdClient: { name: 'Renamed' } });

      gateway.updateSavedPaymentMethodMetadata = stampMethod;
      const review = (await getStripeImportReviewAction()).data!;
      expect(review.matches.cus_half).toMatchObject({ kind: 'match', matchedBy: 'metadata', clientId: failed.clientId });
      const [done] = await submitRows((await screen({ cus_half: to(failed.clientId!, failed.billingProfileId!) })).submit);
      expect(done.status).toBe('imported');
      expect(await count(trx, tenant)).toEqual({ clients: 2, profiles: 2, mappings: 1, methods: 1 });
    });
  });

  it('reports the one row that changed since the review and imports the others', async () => {
    const customers = [stripeCustomer('cus_moved', 'Moved'), stripeCustomer('cus_kept', 'Kept'), stripeCustomer('cus_name', 'Globex')];
    await world(customers, async ({ trx, tenant, clientId, profileId }) => {
      const { submit } = await screen({
        cus_moved: to(clientId, profileId), cus_kept: fresh('Kept', ''), cus_name: fresh('Globex', ''),
      });
      // Someone else links the profile and takes the name in the meantime.
      await trx('client_payment_customers').insert({ tenant, client_id: clientId, billing_profile_id: profileId, provider_type: 'stripe', external_customer_id: 'cus_other', email: 'x@y.test' });
      await trx('clients').insert({ tenant, client_id: randomUUID(), client_name: 'globex' });

      const results = await submitRows(submit);
      expect(results.map((r) => [r.status, r.reason])).toEqual([
        ['changed', 'profile-mapped-to-other-customer'], ['imported', undefined], ['changed', 'client-name-taken'],
      ]);
      expect((await trx('client_payment_customers').where({ tenant }).select('external_customer_id')).map((m: any) => m.external_customer_id).sort())
        .toEqual(['cus_kept', 'cus_other']);
    });
  });

  it.each([
    ['names another client in its metadata', { metadata: { client_id: 'someone-else' } }],
    ['is deleted in Stripe', { deleted: true }],
  ])('imports the second row of a shared new client when the first %s', async (_name, blocked) => {
    const customers = [{ ...stripeCustomer('cus_a', 'Hooli'), ...blocked }, stripeCustomer('cus_b', 'Hooli Site')];
    await world(customers, async ({ trx, tenant }) => {
      const { plan, submit } = await screen({ cus_a: fresh('Hooli', 'a@hooli.test'), cus_b: fresh('Hooli', 'b@hooli.test', 'Site B') });
      expect(plan.map((r) => r.action)).toEqual(['blocked', 'adopt']);

      const [result] = await submitRows(submit.slice(1));
      expect(result).toMatchObject({ status: 'imported', createdClient: { name: 'Hooli' }, profileName: 'Hooli' });
      expect(await trx('clients').where({ tenant, client_name: 'Hooli' }).first()).toMatchObject({ billing_email: 'b@hooli.test' });
      expect(await count(trx, tenant)).toEqual({ clients: 2, profiles: 2, mappings: 1, methods: 0 });
    });
  });

  /** Runs `claim` once, while the named customer is being stamped. */
  function duringStamp(gateway: StripeImportGateway, customerId: string, claim: () => Promise<unknown>) {
    const stamp = gateway.updateCustomerMetadata;
    gateway.updateCustomerMetadata = async (id, ...rest) => {
      if (id === customerId) await claim();
      return stamp(id, ...rest);
    };
  }
  /** What an invoice payment link does: links a profile to a customer of its own. */
  const paymentLink = (trx: Knex.Transaction, tenant: string, clientId: string, billingProfileId: string, customerId: string) =>
    trx('client_payment_customers').insert({ tenant, client_id: clientId, billing_profile_id: billingProfileId,
      provider_type: 'stripe', external_customer_id: customerId, email: 'link@acme.test' });

  it.each([
    ['before its stamp', 'cus_first', [] as string[]],
    ['during its own stamp', 'cus_late', ['customer:cus_late']],
  ])('leaves a link made %s alone, reports that card row as changed and imports the rest', async (_when, trigger, lateStamps) => {
    const customers = [
      stripeCustomer('cus_first', 'First'), stripeCustomer('cus_late', 'Acme', null, [card('pm_late1111', 1)]), stripeCustomer('cus_after', 'After'),
    ];
    await world(customers, async ({ trx, tenant, clientId, profileId, events, gateway }) => {
      const { submit } = await screen({ cus_first: fresh('First', ''), cus_late: to(clientId, profileId), cus_after: fresh('After', '') });
      duringStamp(gateway, trigger, () => paymentLink(trx, tenant, clientId, profileId, 'cus_payment_link'));

      const results = await submitRows(submit);
      expect(results.map((r) => [r.status, r.reason])).toEqual([
        ['imported', undefined], ['changed', 'profile-mapped-to-other-customer'], ['imported', undefined],
      ]);
      expect(await trx('client_payment_customers').where({ tenant, billing_profile_id: profileId }))
        .toMatchObject([{ external_customer_id: 'cus_payment_link', email: 'link@acme.test' }]);
      expect(await trx('payment_methods').where({ tenant })).toEqual([]);
      // The card's own metadata is stamped after the customer, so only a customer stamp can have happened.
      expect(events.filter((e) => e === 'customer:cus_late' || e === 'pm:pm_late1111'))
        .toEqual(lateStamps.length ? ['customer:cus_late', 'pm:pm_late1111'] : []);
    });
  });

  it('creates nothing for a customer linked while earlier rows were applied', async () => {
    await world([stripeCustomer('cus_first', 'First'), stripeCustomer('cus_late', 'Late')], async ({ trx, tenant, clientId, profileId, gateway }) => {
      const { submit } = await screen({ cus_first: fresh('First', ''), cus_late: fresh('Late', '') });
      duringStamp(gateway, 'cus_first', () => paymentLink(trx, tenant, clientId, profileId, 'cus_late'));

      const results = await submitRows(submit);
      expect(results.map((r) => [r.status, r.reason])).toEqual([['imported', undefined], ['changed', 'customer-claimed-by-other']]);
      expect(await trx('clients').where({ tenant, client_name: 'Late' })).toEqual([]);
    });
  });

  it('still updates an existing link whose client is archived', async () => {
    await world([stripeCustomer('cus_old', 'Acme', null, [card('pm_old11111', 1)])], async ({ trx, tenant, clientId, profileId }) => {
      await paymentLink(trx, tenant, clientId, profileId, 'cus_old');
      await trx('clients').where({ tenant, client_id: clientId }).update({ is_inactive: true });

      const [result] = await submitRows((await screen({ cus_old: to(clientId, profileId) })).submit);
      expect(result).toMatchObject({ status: 'imported', methodsImported: 1 });
    });
  });

  it('refuses to create without the permission for it, and to import at all without billing:update', async () => {
    const customers = [stripeCustomer('cus_c', 'Wayne'), stripeCustomer('cus_p', 'Site')];
    await world(customers, async ({ trx, tenant, clientId, events }) => {
      // Submitted by a screen that still believed it was allowed.
      const { submit } = await screen({ cus_c: fresh('Wayne', ''), cus_p: { kind: 'new-profile', clientId, profileName: 'North' } });
      session.denied.add('client:create').add('client:update');
      expect((await getStripeImportReviewAction()).data!.alga.permissions).toEqual({ createClient: false, createProfile: false });

      expect((await submitRows(submit)).map((r) => [r.status, r.reason])).toEqual([
        ['skipped', 'permission-create-client'], ['skipped', 'permission-create-profile'],
      ]);
      expect(await count(trx, tenant)).toEqual(BEFORE);
      expect(events).toEqual([]);

      session.denied.add('billing:update');
      expect(await executeStripeImportAction({ rows: submit })).toMatchObject({ success: false, error: expect.stringMatching(/Permission denied/) });
      expect(await getStripeImportReviewAction()).toMatchObject({ success: false });
      expect(await readStripeImportCustomersAction({ customerIds: ['cus_c'] })).toMatchObject({ success: false });
    });
  });

  it('reports where there is no billing email, by id only', async () => {
    await world([stripeCustomer('cus_a', 'Acme')], async ({ trx, tenant, clientId, profileId }) => {
      const withEmail = randomUUID(); const bare = randomUUID(); const retired = randomUUID();
      await trx('clients').insert([
        { tenant, client_id: withEmail, client_name: 'Has Email', billing_email: 'ap@has.test' },
        // No profiles at all.
        { tenant, client_id: bare, client_name: 'Bare' },
        { tenant, client_id: retired, client_name: 'Retired', billing_email: 'ap@retired.test' },
      ]);
      const [inherits, ownOnBare, ownOnEmail, inactive] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await trx('client_billing_profiles').insert([
        { tenant, billing_profile_id: inherits, client_id: withEmail, name: 'Inherits', is_default: true },
        { tenant, billing_profile_id: ownOnEmail, client_id: withEmail, name: 'Own', is_default: false, billing_email: 'own@has.test' },
        { tenant, billing_profile_id: ownOnBare, client_id: clientId, name: 'Own', is_default: false, billing_email: 'own@acme.test' },
        { tenant, billing_profile_id: inactive, client_id: retired, name: 'Old', is_default: true, is_active: false },
      ]);

      // Acme has no email of its own: its default profile is a gap, the profile with an email is not.
      const gaps = (await getStripeImportReviewAction()).data!.billingEmailGaps;
      expect(gaps.billingProfileIds).toEqual([profileId]);
      expect([...gaps.clientIds].sort()).toEqual([clientId, bare].sort());
      expect(JSON.stringify(gaps)).not.toContain('@');

      // Every active profile has its own email, so the client itself still has to be looked at.
      await trx('client_billing_profiles').where({ tenant, billing_profile_id: profileId }).update({ billing_email: 'default@acme.test' });
      const after = (await getStripeImportReviewAction()).data!.billingEmailGaps;
      expect(after.billingProfileIds).toEqual([]);
      expect([...after.clientIds].sort()).toEqual([clientId, bare].sort());
    });
  });

  it('does not treat a billing email edited after the review as a change, and returns fresh gaps', async () => {
    await world([stripeCustomer('cus_a', 'Acme')], async ({ trx, tenant, clientId, profileId }) => {
      const { review, submit } = await screen({ cus_a: to(clientId, profileId) });
      expect(review.billingEmailGaps).toEqual({ billingProfileIds: [profileId], clientIds: [clientId] });
      await trx('clients').where({ tenant, client_id: clientId }).update({ billing_email: 'ap@acme.test' });

      const { data } = await executeStripeImportAction({ rows: submit });
      expect(data!.results).toMatchObject([{ status: 'imported' }]);
      expect(data!.billingEmailGaps).toEqual({ billingProfileIds: [], clientIds: [] });
    });
  });

  it('still returns the import results when the billing email check fails afterwards', async () => {
    await world([stripeCustomer('cus_a', 'Acme')], async ({ clientId, profileId }) => {
      const { submit } = await screen({ cus_a: to(clientId, profileId) });
      const check = vi.spyOn(StripeCustomerImportService.prototype, 'billingEmailGaps').mockRejectedValue(new Error('lookup failed'));
      try {
        const response = await executeStripeImportAction({ rows: submit });
        expect(check).toHaveBeenCalled();
        expect(response).toMatchObject({ success: true, data: { results: [{ status: 'imported' }] } });
        expect(response.data!.billingEmailGaps).toBeUndefined();
      } finally { check.mockRestore(); }
    });
  });

  it('refuses client and billing profile ids from another tenant, writing nothing anywhere', async () => {
    const customers = [stripeCustomer('cus_x', 'X'), stripeCustomer('cus_y', 'Y')];
    await world(customers, async ({ trx, tenant, events }) => {
      const otherTenant = randomUUID(); const otherClient = randomUUID(); const otherProfile = randomUUID();
      await trx('tenants').insert({ tenant: otherTenant, client_name: 'Other', email: `o-${otherTenant}@example.test` });
      await trx('clients').insert({ tenant: otherTenant, client_id: otherClient, client_name: 'Theirs' });
      await trx('client_billing_profiles').insert({ tenant: otherTenant, billing_profile_id: otherProfile, client_id: otherClient, name: 'Theirs', is_default: true });

      const { plan, submit } = await screen({ cus_x: to(otherClient, otherProfile), cus_y: { kind: 'new-profile', clientId: otherClient, profileName: 'Mine' } });
      expect(plan.map((r) => r.reason)).toEqual(['profile-not-found', 'client-not-found']);
      expect((await submitRows(submit)).map((r) => r.status)).toEqual(['skipped', 'skipped']);
      expect(await count(trx, tenant)).toEqual(BEFORE);
      expect(await count(trx, otherTenant)).toEqual({ clients: 1, profiles: 1, mappings: 0, methods: 0 });
      expect(events).toEqual([]);
    });
  });
});
