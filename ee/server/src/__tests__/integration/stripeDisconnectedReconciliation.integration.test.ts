import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

/**
 * A tenant may disconnect Stripe while a bank debit is still settling. The real auto-pay
 * service and the real provider run here; only Stripe and the secret store are fakes.
 */
const mocks = vi.hoisted(() => ({
  db: null as unknown,
  secrets: new Map<string, string>(),
  stripeKeys: [] as string[],
  accountId: 'acct_tenant',
  intent: null as any,
  create: vi.fn(),
  getAppSecret: vi.fn(),
}));
vi.mock('@alga-psa/db', async (importOriginal: () => Promise<typeof import('@alga-psa/db')>) => ({
  ...await importOriginal(),
  getConnection: async () => mocks.db,
}));
vi.mock('@alga-psa/core/secrets', async (importOriginal: () => Promise<typeof import('@alga-psa/core/secrets')>) => ({
  ...await importOriginal(),
  getSecretProviderInstance: async () => ({
    getTenantSecret: async (_tenant: string, name: string) => mocks.secrets.get(name) ?? null,
    getAppSecret: mocks.getAppSecret,
  }),
}));
vi.mock('../../lib/payments/stripeClient', () => ({
  createStripeClient: (key: string) => {
    mocks.stripeKeys.push(key);
    return {
      accounts: { retrieve: async () => ({ id: mocks.accountId }) },
      paymentIntents: {
        retrieve: async () => mocks.intent,
        search: () => ({ autoPagingToArray: async () => [mocks.intent] }),
        list: () => ({ autoPagingToArray: async () => [mocks.intent] }),
        create: mocks.create,
      },
    };
  },
}));
vi.mock('../../lib/temporal/invoiceAutopay', () => ({
  signalInvoiceAutopay: vi.fn(), signalProfileAutopayChanged: vi.fn(), startInvoiceAutopay: vi.fn(),
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal: () => Promise<typeof import('@alga-psa/event-bus/publishers')>) => ({
  ...await importOriginal(),
  publishWorkflowEvent: vi.fn(),
}));
vi.mock('@alga-psa/email', () => ({ getSystemEmailService: async () => ({ sendEmail: vi.fn(async () => ({ success: true })) }) }));

import { AutopayService } from '../../lib/payments/AutopayService';
import { StripePaymentProvider } from '../../lib/payments/StripePaymentProvider';

let db: Knex;
const KEY = 'sk_test_tenant_own';
const SECRET_NAME = 'stripe_payment_secret_key_rotated';

async function seed(binding: Record<string, string>) {
  const tenant = randomUUID(); const clientId = randomUUID(); const billingProfileId = randomUUID();
  const invoiceId = randomUUID(); const methodId = randomUUID(); const attemptId = randomUUID();
  await db('tenants').insert({ tenant, client_name: 'Disconnected', email: `${tenant}@example.test` });
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'ACH', default_currency_code: 'USD' });
  await db('client_billing_profiles').insert({ tenant, client_id: clientId, billing_profile_id: billingProfileId, name: 'ACH', is_default: true });
  await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: false,
    credentials_vault_path: `tenant/${tenant}/${SECRET_NAME}`,
    configuration: { publishable_key: 'pk_test', stripe_secret_key_name: SECRET_NAME, ...binding },
    settings: { autopayEnabled: true } });
  await db('payment_methods').insert({ tenant, client_id: clientId, billing_profile_id: billingProfileId, payment_method_id: methodId,
    type: 'bank_account', last4: '1234', provider_type: 'stripe', external_customer_id: 'cus_test', external_payment_method_id: 'pm_bank',
    bank_name: 'Bank', bank_account_type: 'checking', bank_verification_status: 'verified', stripe_setup_intent_id: 'seti_bank',
    stripe_mandate_id: 'mandate_bank', mandate_acceptance_type: 'online', mandate_accepted_at: new Date(), status: 'active' });
  await db('invoices').insert({ tenant, client_id: clientId, billing_profile_id: billingProfileId, invoice_id: invoiceId,
    invoice_number: `INV-${invoiceId.slice(0, 8)}`, invoice_date: new Date(), due_date: new Date(), finalized_at: new Date(),
    status: 'sent', total_amount: 10000, credit_applied: 0, currency_code: 'USD' });
  await db('invoice_autopay_attempts').insert({ tenant, attempt_id: attemptId, invoice_id: invoiceId, billing_profile_id: billingProfileId,
    payment_method_id: methodId, attempt_number: 1, scheduled_for: new Date(), status: 'processing', is_ach: true, amount: 10000,
    currency: 'USD', provider_type: 'stripe', payment_intent_id: 'pi_bank', stripe_submission_started_at: new Date(),
    idempotency_key: `autopay:${attemptId}`, created_at: new Date(), updated_at: new Date() });
  mocks.intent = { id: 'pi_bank', amount: 10000, amount_received: 10000, status: 'succeeded', currency: 'usd',
    payment_method_types: ['us_bank_account'], customer: 'cus_test', payment_method: 'pm_bank', latest_charge: 'ch_bank',
    metadata: { tenant_id: tenant, invoice_id: invoiceId, billing_profile_id: billingProfileId, autopay_attempt_id: attemptId } };
  return {
    tenant, attemptId, invoiceId,
    autopay: await AutopayService.create(tenant),
    config: () => db('payment_provider_configs').where({ tenant, provider_type: 'stripe' }).first(),
    attempt: () => db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).first(),
    invoice: () => db('invoices').where({ tenant, invoice_id: invoiceId }).first(),
  };
}

describe('bank debits submitted before a disconnect', () => {
  // Keep the seeds: later files in this run share the database, and some need a seeded tenant.
  beforeAll(async () => { mocks.db = db = await createTestDbConnection(); }, 590_000);
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform');
    mocks.secrets.clear();
    mocks.secrets.set(SECRET_NAME, KEY);
    mocks.stripeKeys.length = 0;
    mocks.accountId = 'acct_tenant';
  });
  afterAll(async () => { vi.unstubAllEnvs(); await db?.destroy(); });

  it.each([
    ['a stored binding', { stripe_account_id: 'acct_tenant', stripe_credential_fingerprint: createHash('sha256').update(KEY).digest('hex') }],
    ['no stored binding yet', {}],
  ])('settles through the tenant key with %s, leaving the connection disabled', async (_name, binding) => {
    const fixture = await seed(binding);

    expect(await fixture.autopay.reconcileAttempt(fixture.attemptId)).toMatchObject({ status: 'succeeded' });

    expect(await fixture.invoice()).toMatchObject({ status: 'paid' });
    expect(await fixture.config()).toMatchObject({ is_enabled: false,
      configuration: { stripe_account_id: 'acct_tenant', stripe_secret_key_name: SECRET_NAME } });
    expect(new Set(mocks.stripeKeys)).toEqual(new Set([KEY]));
    expect(mocks.getAppSecret).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([
    ['the key now reaches another account', () => { mocks.accountId = 'acct_other'; }, 'account-mismatch'],
    ['the key reaches the platform account', () => { mocks.accountId = 'acct_platform'; }, 'platform Stripe account'],
    ['the tenant key is gone', () => { mocks.secrets.clear(); }, 'Restore the Stripe connection'],
  ])('leaves the debit pending when %s', async (_name, arrange, message) => {
    const fixture = await seed({ stripe_account_id: 'acct_tenant' });
    arrange();

    await expect(fixture.autopay.reconcileAttempt(fixture.attemptId)).rejects.toThrow(message);

    expect(await fixture.attempt()).toMatchObject({ status: 'processing' });
    expect(await fixture.invoice()).toMatchObject({ status: 'sent' });
    expect(mocks.getAppSecret).not.toHaveBeenCalled();
  });

  it('starts no charge, setup or import while disconnected', async () => {
    const { tenant } = await seed({ stripe_account_id: 'acct_tenant' });
    const provider = new StripePaymentProvider(tenant);
    const refused = 'stripe-import/no-tenant-stripe-account';

    await expect(provider.chargeSavedPaymentMethod({ amount: 1, currency: 'usd', customerId: 'cus_test', paymentMethodId: 'pm_bank',
      invoiceId: 'i', clientId: 'c', billingProfileId: 'b', attemptId: 'a', idempotencyKey: 'k', description: 'd' }))
      .rejects.toThrow(refused);
    await expect(provider.createPaymentMethodSetupSession({ clientId: 'c', billingProfileId: 'b', bankAccount: true } as any))
      .rejects.toThrow(refused);
    await expect(provider.listCustomersForImport()).rejects.toThrow(refused);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.stripeKeys).toEqual([]);
  });
});
