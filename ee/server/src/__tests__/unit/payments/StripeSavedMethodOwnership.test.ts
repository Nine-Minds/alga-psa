import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { retrieve } = vi.hoisted(() => ({ retrieve: vi.fn() }));

vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(async () => ({})),
  tenantDb: vi.fn(() => ({ table: () => ({ where: () => ({ first: async () => ({
    config_id: 'cfg', tenant: 't1', provider_type: 'stripe', is_enabled: true, credentials_vault_path: 'tenant/t1/stripe_payment_secret_key',
    configuration: { publishable_key: 'pk_test', stripe_account_id: 'acct_own',
      stripe_credential_fingerprint: require('node:crypto').createHash('sha256').update('sk_test_tenant').digest('hex') },
  }) }) }) })),
}));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: vi.fn(async () => ({ getTenantSecret: async () => 'sk_test_tenant' })) }));
vi.mock('../../../lib/payments/stripeClient', () => ({
  createStripeClient: () => ({ accounts: { retrieve: async () => ({ id: 'acct_own' }) }, paymentMethods: { retrieve } }),
}));

import { StripePaymentProvider } from '../../../lib/payments/StripePaymentProvider';

const method = (type: 'card' | 'us_bank_account', customer: string | null, metadata: Record<string, string> = {}) =>
  ({ id: 'pm_1', type, customer, metadata, ...(type === 'card' ? { card: { last4: '4242' } } : { us_bank_account: { last4: '6789' } }) });
const standing = () => new StripePaymentProvider('t1').savedPaymentMethodStanding('pm_1', 'cus_1', 'client_1', 'profile_1');

describe.each(['card', 'us_bank_account'] as const)('saved %s ownership', (type) => {
  beforeEach(() => { retrieve.mockReset(); vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform'); });
  afterEach(() => vi.unstubAllEnvs());

  it('accepts a method on the mapped customer, stamped for this owner or not at all', async () => {
    retrieve.mockResolvedValueOnce(method(type, 'cus_1'))
      .mockResolvedValueOnce(method(type, 'cus_1', { tenant_id: 't1', client_id: 'client_1', billing_profile_id: 'profile_1', stripe_account_id: 'acct_own' }));
    expect(await standing()).toBe('attached');
    expect(await standing()).toBe('attached');
  });

  it.each(['tenant_id', 'client_id', 'billing_profile_id', 'stripe_account_id'])('refuses one stamped with another %s', async (field) => {
    retrieve.mockResolvedValue(method(type, 'cus_1', { [field]: 'other' }));
    expect(await standing()).toBe('refused');
    await expect(new StripePaymentProvider('t1').assertSavedPaymentMethodOwnership('pm_1', 'cus_1', 'client_1', 'profile_1'))
      .rejects.toThrow('not chargeable');
  });

  it('refuses one on another customer, and one the verified account does not have', async () => {
    retrieve.mockResolvedValueOnce(method(type, 'cus_other'));
    expect(await standing()).toBe('refused');
    retrieve.mockRejectedValueOnce(Object.assign(new Error('No such PaymentMethod'), { code: 'resource_missing' }));
    expect(await standing()).toBe('refused');
  });

  it('never chargeable while unattached; only a bank account may be waiting for verification', async () => {
    retrieve.mockResolvedValue(method(type, null));
    expect(await standing()).toBe(type === 'card' ? 'refused' : 'unattached');
    await expect(new StripePaymentProvider('t1').assertSavedPaymentMethodOwnership('pm_1', 'cus_1', 'client_1', 'profile_1'))
      .rejects.toThrow('not chargeable');
  });

  it('reports a failed request as a failure, not as wrong ownership', async () => {
    retrieve.mockRejectedValue(Object.assign(new Error('Stripe is unavailable'), { type: 'StripeConnectionError' }));
    await expect(standing()).rejects.toThrow('Stripe is unavailable');
  });
});
