import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import Stripe from 'stripe';
import { EmulatorHost } from '@alga-psa/emulator-host';
import stripeEmulator from '../../../../../../packages/emulators/stripe/src/index';
import { StripePaymentProvider, StripeTenantAccountMismatchError } from '../../../lib/payments/StripePaymentProvider';
import { StripeAchSubmissionRejected } from '../../../lib/payments/stripeAchPolicy';
import { StripeTenantUnconfiguredError } from '../../../lib/payments/stripeTenantAccount';

// A tenant may disconnect while a bank debit is still settling. The real provider and verification
// code must read that debit through the tenant's own account, and do nothing else. Only the database
// row and the secret store are stand-ins; Stripe is the repository emulator over HTTP.
const { state, secrets } = vi.hoisted(() => ({
  state: { row: {} as any },
  secrets: { getTenantSecret: vi.fn(), getAppSecret: vi.fn() },
}));

vi.mock('@alga-psa/db', () => {
  const matches = (filter: Record<string, unknown>) =>
    Object.entries(filter).every(([column, value]) => state.row[column] === value);
  const query = (filter: Record<string, unknown>) => ({
    first: async () => (matches(filter) ? structuredClone(state.row) : undefined),
    forUpdate: () => query(filter),
    update: async (patch: any) => {
      if (!matches(filter)) return 0;
      Object.assign(state.row, patch);
      return 1;
    },
  });
  const knex = { transaction: async (run: any) => run({ fn: { now: () => new Date() } }) };
  return { getConnection: vi.fn(async () => knex), tenantDb: vi.fn(() => ({ table: () => ({ where: query }) })) };
});
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: vi.fn(async () => secrets) }));

const SECRET_KEY = 'sk_test_algasim';
const PLATFORM_KEY = 'sk_test_platform_must_not_be_used';
const ACCOUNT = 'acct_review_4089';
// Deliberately not the legacy name: only the row's own pointer leads here.
const SECRET_NAME = 'stripe_payment_secret_key_rotated';
const FINGERPRINT = createHash('sha256').update(SECRET_KEY).digest('hex');

let host: EmulatorHost;
let controlBase: string;
let sdk: Stripe;
let intentId: string;
const CHARGE_ID = 'ch_disconnected_debit';
const ATTEMPT_ID = 'attempt-disconnected';
const originalBaseUrl = process.env.STRIPE_API_BASE_URL;
const originalPlatformKey = process.env.STRIPE_SECRET_KEY;

async function control(path: string, body: unknown = {}) {
  const response = await fetch(`${controlBase}/control/stripe/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json() as any;
  if (!response.ok || !result.ok) throw new Error(`${path}: ${JSON.stringify(result)}`);
  return result.result;
}

/** Vendor API requests received so far, as "METHOD /path". */
async function vendorRequests(): Promise<string[]> {
  const body = await (await fetch(`${controlBase}/control/stripe/requests`)).json() as any;
  expect(body.result.complete).toBe(true);
  return body.result.requests.map((request: any) => `${request.method} ${request.path}`);
}

async function requestsDuring(run: () => Promise<unknown>): Promise<string[]> {
  const before = (await vendorRequests()).length;
  await run();
  return (await vendorRequests()).slice(before);
}

const reads: Array<[string, (provider: StripePaymentProvider) => Promise<any>, () => string]> = [
  ['getAutopayIntent', (provider) => provider.getAutopayIntent(intentId), () => intentId],
  ['getAutopayCharge', (provider) => provider.getAutopayCharge(CHARGE_ID), () => CHARGE_ID],
  ['retrieveAchAttemptPaymentIntent', (provider) => provider.retrieveAchAttemptPaymentIntent(ATTEMPT_ID), () => intentId],
];

describe('reconciling a submitted bank debit on a disconnected connection', () => {
  beforeAll(async () => {
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform');
    host = new EmulatorHost({ emulators: [stripeEmulator], controlPort: 0, ports: { stripe: 0 }, log() {} });
    const addresses = await host.start();
    controlBase = `http://127.0.0.1:${addresses.controlPort}`;
    process.env.STRIPE_API_BASE_URL = `http://127.0.0.1:${addresses.ports.stripe}`;
    process.env.STRIPE_SECRET_KEY = PLATFORM_KEY;
    sdk = new Stripe(SECRET_KEY, { host: '127.0.0.1', port: addresses.ports.stripe, protocol: 'http' });
    await control('seed/config', { secretKey: SECRET_KEY, accountId: ACCOUNT });
    await control('seed/customer', { id: 'cus_disconnected', email: 'debit@example.invalid', name: 'Debit customer' });
    await control('seed/payment-method', { id: 'pm_disconnected', type: 'card', customer: 'cus_disconnected', card: { last4: '4242' } });
    intentId = (await sdk.paymentIntents.create({
      amount: 12500, currency: 'usd', customer: 'cus_disconnected', payment_method: 'pm_disconnected',
      confirm: true, off_session: true, metadata: { autopay_attempt_id: ATTEMPT_ID },
    })).id;
    await control('seed/charge', { id: CHARGE_ID, method: 'us_bank_account', amount: 12500, paymentIntentId: intentId });
  });

  beforeEach(() => {
    state.row = {
      config_id: 'cfg-debit', tenant: 'tenant_debit', provider_type: 'stripe', is_enabled: false,
      credentials_vault_path: `tenant/tenant_debit/${SECRET_NAME}`,
      configuration: {
        publishable_key: 'pk_test_algasim', stripe_secret_key_name: SECRET_NAME,
        stripe_account_id: ACCOUNT, stripe_credential_fingerprint: FINGERPRINT,
      },
    };
    secrets.getTenantSecret.mockReset().mockImplementation(async (_tenant: string, name: string) =>
      name === SECRET_NAME ? SECRET_KEY : null);
    secrets.getAppSecret.mockReset().mockResolvedValue(PLATFORM_KEY);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await host?.stop();
    if (originalBaseUrl === undefined) delete process.env.STRIPE_API_BASE_URL;
    else process.env.STRIPE_API_BASE_URL = originalBaseUrl;
    if (originalPlatformKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = originalPlatformKey;
  });

  it.each(reads)('%s works for a bound connection using the secret the row points at', async (_name, read, expectedId) => {
    await expect(read(new StripePaymentProvider('tenant_debit'))).resolves.toMatchObject({ id: expectedId() });
    expect(secrets.getTenantSecret.mock.calls).toEqual([['tenant_debit', SECRET_NAME]]);
    expect(secrets.getAppSecret).not.toHaveBeenCalled();
  });

  it.each(reads)('%s verifies and binds an unbound connection, leaving it disabled', async (_name, read, expectedId) => {
    delete state.row.configuration.stripe_account_id;
    delete state.row.configuration.stripe_credential_fingerprint;

    await expect(read(new StripePaymentProvider('tenant_debit'))).resolves.toMatchObject({ id: expectedId() });

    expect(state.row.configuration).toMatchObject({ stripe_account_id: ACCOUNT, stripe_credential_fingerprint: FINGERPRINT });
    expect(state.row.is_enabled).toBe(false);
    expect(secrets.getAppSecret).not.toHaveBeenCalled();
  });

  it.each(reads)('%s refuses another account before reading any payment', async (_name, read) => {
    state.row.configuration.stripe_account_id = 'acct_previously_bound';
    const requests = await requestsDuring(() => expect(read(new StripePaymentProvider('tenant_debit')))
      .rejects.toBeInstanceOf(StripeTenantAccountMismatchError));
    expect(requests).toEqual(['GET /v1/account']);
  });

  it.each(reads)('%s refuses missing tenant credentials even though a platform key exists', async (_name, read) => {
    const withoutSecret = () => { secrets.getTenantSecret.mockResolvedValue(null); };
    const withoutPointer = () => { state.row.credentials_vault_path = null; };
    for (const remove of [withoutSecret, withoutPointer]) {
      remove();
      const requests = await requestsDuring(() => expect(read(new StripePaymentProvider('tenant_debit')))
        .rejects.toThrow('Restore the Stripe connection to reconcile the submitted bank debit'));
      expect(requests).toEqual([]);
    }
    expect(secrets.getAppSecret).not.toHaveBeenCalled();
  });

  it('still refuses to charge, set up or import on the instance that reconciled', async () => {
    const provider = new StripePaymentProvider('tenant_debit');
    await provider.getAutopayIntent(intentId);
    const charge = {
      amount: 12500, currency: 'USD', customerId: 'cus_disconnected', paymentMethodId: 'pm_disconnected',
      invoiceId: 'inv_1', clientId: 'client_1', billingProfileId: 'profile_1',
      attemptId: 'attempt-new', idempotencyKey: 'autopay:attempt-new', description: 'Invoice',
    };

    const requests = await requestsDuring(async () => {
      await expect(provider.chargeSavedPaymentMethod(charge))
        .rejects.toMatchObject({ cause: expect.any(StripeTenantUnconfiguredError) });
      await expect(provider.chargeSavedPaymentMethod({ ...charge, achMandateId: 'mandate_1' }))
        .rejects.toBeInstanceOf(StripeAchSubmissionRejected);
      await expect(provider.createPaymentMethodSetupSession({
        customerId: 'cus_disconnected', clientId: 'client_1', billingProfileId: 'profile_1', currency: 'USD',
        successUrl: 'https://example.invalid/ok', cancelUrl: 'https://example.invalid/no',
      })).rejects.toBeInstanceOf(StripeTenantUnconfiguredError);
      await expect(provider.listCustomersForImport()).rejects.toBeInstanceOf(StripeTenantUnconfiguredError);
    });

    expect(requests).toEqual([]);
  });
});
