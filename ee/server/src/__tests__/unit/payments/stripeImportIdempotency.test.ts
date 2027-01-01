import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db', () => ({ getConnection: vi.fn(), tenantDb: vi.fn() }));
vi.mock('@alga-psa/billing/services/invoiceBillingRecipientService', () => ({ resolveInvoiceBillingRecipient: vi.fn() }));
vi.mock('../../../lib/payments/StripePaymentProvider', () => ({ createStripePaymentProvider: vi.fn() }));

import { customerStampIdempotencyKey, StripeCustomerImportService, type StripeImportGateway } from '../../../lib/payments/StripeCustomerImportService';
import { classifyImport, rowFingerprint, type AlgaState } from '../../../lib/payments/stripeImportClassifier';
import { redactAlgaState, redactCustomer } from '../../../lib/payments/stripeImportRedaction';

const row = (customerId = 'cus_1') => ({ customerId, clientId: 'c1', billingProfileId: 'p1' });

const PM = {
  id: 'pm_1', type: 'card', created: 1, metadata: {}, offSessionEvidence: true,
  card: { brand: 'visa', last4: '4242', expMonth: 12, expYear: 2040, fingerprint: null },
};

const ALGA: AlgaState = {
  tenantId: 't1', accountId: 'acct_test', now: new Date('2026-10-20T00:00:00Z'), supportedCurrencies: ['USD'], newClientCurrency: 'usd',
  clients: [{ clientId: 'c1', clientName: 'Acme', isInactive: false, currency: 'usd' }],
  profiles: [{ clientId: 'c1', billingProfileId: 'p1', clientName: 'Acme', profileName: 'Default', isActive: true, currency: 'usd' }],
  mappings: [], paymentMethods: [], enrolledProfileIds: [], pendingImports: [], permissions: { createClient: true, createProfile: true },
};

/** Runs one row exactly as a reviewer who saw `methods` would submit it. */
async function importRow(gateway: StripeImportGateway, knex: any, store: { metadata: Record<string, string> }, methods: any[] = []) {
  const customer = () => ({ id: 'cus_1', email: null, name: null, currency: null, defaultPaymentMethodId: null,
    metadata: { ...store.metadata }, paymentMethods: methods });
  gateway.getCustomerImportSnapshot = async () => customer();
  const service = new StripeCustomerImportService('t1', knex, gateway, 'acct_test');
  vi.spyOn(service, 'loadAlgaState').mockResolvedValue(ALGA);
  vi.spyOn(service as any, 'assertStillOwned').mockResolvedValue({ is_active: true });
  const input = { rowId: 'r1', customerId: 'cus_1', target: { kind: 'profile' as const, clientId: 'c1', billingProfileId: 'p1' } };
  const seen = classifyImport({ rows: [input], customers: [redactCustomer(customer())], alga: redactAlgaState(ALGA) }).rows[0];
  return (await service.execute([{ ...input, digest: rowFingerprint(seen) }], { permissions: ALGA.permissions }))[0];
}

/** Replays by idempotency key like Stripe: a reused key returns the first response and writes nothing. */
function replayingGateway(store: { metadata: Record<string, string> }, opts: { lands?: boolean } = {}) {
  const cache = new Map<string, Record<string, string>>();
  const keys: string[] = [];
  const gateway = {
    capabilities: () => ({ supportedCurrencies: ['USD'] }),
    getCustomerImportSnapshot: vi.fn(async () => ({
      id: 'cus_1', metadata: store.metadata,
      paymentMethods: [{ id: 'pm_1', type: 'card', card: { last4: '4242' }, metadata: {} }],
    })),
    updateCustomerMetadata: vi.fn(async (_id: string, metadata: Record<string, string>, key: string) => {
      keys.push(key);
      if (cache.has(key)) return cache.get(key)!;
      if (opts.lands !== false) store.metadata = { ...store.metadata, ...metadata };
      const out = { ...store.metadata };
      cache.set(key, out);
      return out;
    }),
    updateSavedPaymentMethodMetadata: vi.fn(),
  } as unknown as StripeImportGateway;
  return { gateway, keys };
}

// Local writes are out of scope here (covered by the DB integration test): the transaction body is not run.
// It stands in for a caller's transaction with the customer lock free, so `transaction` means a local write.
const knexStub = () => ({
  isTransaction: true,
  raw: vi.fn(async () => ({ rows: [{ locked: true }] })),
  transaction: vi.fn(async () => undefined),
}) as any;

describe('Stripe customer import stamp idempotency and verification', () => {
  it('re-stamps after drift with a fresh key per attempt', async () => {
    const store = { metadata: {} as Record<string, string> };
    const { gateway, keys } = replayingGateway(store);

    expect((await importRow(gateway, knexStub(), store)).status).toBe('imported');
    expect(store.metadata).toMatchObject({ tenant_id: 't1', client_id: 'c1', billing_profile_id: 'p1', stripe_account_id: 'acct_test', source: 'alga_import' });

    store.metadata = {}; // drift
    expect((await importRow(gateway, knexStub(), store)).status).toBe('imported');
    expect(keys[1]).not.toBe(keys[0]);
    expect(store.metadata.client_id).toBe('c1');
  });

  it('fails the row, before any local write, when the returned metadata is not stamped', async () => {
    const store = { metadata: {} as Record<string, string> };
    const { gateway } = replayingGateway(store, { lands: false });
    const knex = knexStub();
    const result = await importRow(gateway, knex, store);
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/did not persist/);
    expect(knex.transaction).not.toHaveBeenCalled();
  });

  it('fails the row when a card stamp does not land', async () => {
    const store = { metadata: { tenant_id: 't1', client_id: 'c1', billing_profile_id: 'p1' } };
    const { gateway } = replayingGateway(store);
    (gateway.updateSavedPaymentMethodMetadata as any).mockResolvedValue({});
    const knex = knexStub();
    const result = await importRow(gateway, knex, store, [PM]);
    expect(result.status).toBe('failed');
    expect(gateway.updateSavedPaymentMethodMetadata).toHaveBeenCalled();
    expect(knex.transaction).not.toHaveBeenCalled();
  });

  // The review digest catches a claim made before the recheck; the ownership read catches one made after it.
  it.each(['tenant_id', 'client_id', 'billing_profile_id', 'stripe_account_id'].flatMap((field) => [
    [field, 1], [field, 2],
  ] as const))(
    'does not stamp, write, or enroll a reviewed card after a conflicting %s stamp appears (read %i)',
    async (field, claimedAtRead) => {
      const { gateway } = replayingGateway({ metadata: {} });
      let reads = 0;
      let claimed = false;
      const customer = () => ({
        id: 'cus_1', metadata: {}, email: null, name: null, currency: null, defaultPaymentMethodId: null,
        paymentMethods: [{ ...PM, metadata: claimed ? { [field]: 'other' } : {} }],
      });
      gateway.getCustomerImportSnapshot = async () => { claimed = ++reads >= claimedAtRead; return customer(); };
      const knex = knexStub();
      const service = new StripeCustomerImportService('t1', knex, gateway, 'acct_test');
      vi.spyOn(service, 'loadAlgaState').mockResolvedValue(ALGA);
      vi.spyOn(service as any, 'assertStillOwned').mockResolvedValue({ is_active: true });
      const input = { rowId: 'r1', customerId: 'cus_1', attested: true, target: { kind: 'profile' as const, clientId: 'c1', billingProfileId: 'p1' } };
      const seen = classifyImport({ rows: [input], customers: [redactCustomer(customer())], alga: redactAlgaState(ALGA) }).rows[0];
      const enroll = vi.fn();

      const [result] = await service.execute([{ ...input, digest: rowFingerprint(seen) }], { permissions: ALGA.permissions, enroll });

      expect(result).toMatchObject({ status: 'changed', methodsImported: 0 });
      expect(gateway.updateCustomerMetadata).not.toHaveBeenCalled();
      expect(gateway.updateSavedPaymentMethodMetadata).not.toHaveBeenCalled();
      expect(knex.transaction).not.toHaveBeenCalled();
      expect(enroll).not.toHaveBeenCalled();
    },
  );

  it('keeps retries within one attempt stable and the key under 255 chars', () => {
    const stamp = { tenant_id: 't', source: 'alga_import' };
    const a = customerStampIdempotencyKey('t', row(), 'att-1', stamp);
    expect(customerStampIdempotencyKey('t', row(), 'att-1', stamp)).toBe(a);
    expect(customerStampIdempotencyKey('t', row(), 'att-2', stamp)).not.toBe(a);
    const uuid = '00000000-0000-0000-0000-000000000000';
    expect(customerStampIdempotencyKey(uuid, { customerId: 'cus_' + 'x'.repeat(24), clientId: uuid, billingProfileId: uuid }, uuid, stamp).length).toBeLessThan(255);
  });
});
