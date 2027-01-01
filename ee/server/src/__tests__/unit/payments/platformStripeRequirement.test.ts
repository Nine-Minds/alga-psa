import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { selfHosted, getAppSecret, configRow } = vi.hoisted(() => ({
  selfHosted: vi.fn(),
  getAppSecret: vi.fn(),
  configRow: { value: null as any },
}));

vi.mock('@alga-psa/licensing', () => ({ isSelfHostLicensing: selfHosted }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret, getTenantSecret: async () => 'sk_test_tenant' })),
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: vi.fn(() => ({ table: () => ({ where: () => ({ forUpdate: () => ({ first: async () => configRow.value }),
    update: async (patch: any) => { Object.assign(configRow.value, patch); return 1; } }) }) })),
}));

import { isPlatformStripeAccountIdRequired } from '../../../lib/payments/platformStripeRequirement';
import { verifyNonPlatformStripeAccount, verifyStripeTenantConfiguration } from '../../../lib/payments/stripeTenantAccount';

const originalKey = process.env.STRIPE_SECRET_KEY;
const stripeFor = (id: string) => ({ accounts: { retrieve: vi.fn(async () => ({ id })) } }) as any;

describe('when STRIPE_PLATFORM_ACCOUNT_ID is required', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.STRIPE_SECRET_KEY;
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', '');
    getAppSecret.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = originalKey;
  });

  const platformKeys = {
    'no platform key': () => {},
    'a platform key in the app secret': () => getAppSecret.mockResolvedValue('sk_live_platform'),
    'a platform key in the environment': () => { process.env.STRIPE_SECRET_KEY = 'sk_live_platform'; },
  };

  it.each(Object.entries(platformKeys))('is required on a hosted installation with %s', async (_name, arrange) => {
    selfHosted.mockResolvedValue(false);
    arrange();
    expect(await isPlatformStripeAccountIdRequired()).toBe(true);
    await expect(verifyNonPlatformStripeAccount(stripeFor('acct_tenant'))).rejects.toMatchObject({
      code: 'stripe-payment/platform-identity-unavailable', message: expect.stringContaining('STRIPE_PLATFORM_ACCOUNT_ID') });
  });

  it.each(Object.entries(platformKeys).slice(1))('is required on a self-hosted installation with %s', async (_name, arrange) => {
    selfHosted.mockResolvedValue(true);
    arrange();
    await expect(verifyNonPlatformStripeAccount(stripeFor('acct_tenant'))).rejects.toMatchObject({
      code: 'stripe-payment/platform-identity-unavailable' });
  });

  it('is not required on a self-hosted installation with no platform key', async () => {
    selfHosted.mockResolvedValue(true);
    expect(await isPlatformStripeAccountIdRequired()).toBe(false);
    expect(await verifyNonPlatformStripeAccount(stripeFor('acct_tenant'))).toBe('acct_tenant');
    expect(getAppSecret).toHaveBeenCalledWith('stripe_secret_key', { strict: true });
  });

  it('still binds the account and refuses a different one when the comparison is waived', async () => {
    selfHosted.mockResolvedValue(true);
    const config = () => ({ config_id: 'cfg', tenant: 't1', is_enabled: true, credentials_vault_path: 'tenant/t1/stripe_payment_secret_key',
      configuration: { publishable_key: 'pk_test' } as Record<string, string> });
    const knex = { transaction: async (work: any) => work({ fn: { now: () => 'now' } }) } as any;
    configRow.value = config();
    const stripeClient = await import('../../../lib/payments/stripeClient');
    const create = vi.spyOn(stripeClient, 'createStripeClient').mockReturnValue(stripeFor('acct_tenant'));

    expect((await verifyStripeTenantConfiguration(knex, 't1', configRow.value)).accountId).toBe('acct_tenant');
    expect(configRow.value.configuration.stripe_account_id).toBe('acct_tenant');

    create.mockReturnValue(stripeFor('acct_other'));
    await expect(verifyStripeTenantConfiguration(knex, 't1', configRow.value)).rejects.toMatchObject({ code: 'stripe-import/account-mismatch' });
    create.mockRestore();
  });

  it('refuses when the platform key lookup fails', async () => {
    selfHosted.mockResolvedValue(true);
    getAppSecret.mockRejectedValue(new Error('secret store unreachable'));
    expect(await isPlatformStripeAccountIdRequired()).toBe(true);
    await expect(verifyNonPlatformStripeAccount(stripeFor('acct_tenant'))).rejects.toMatchObject({
      code: 'stripe-payment/platform-identity-unavailable' });
  });

  it('is always enforced when set, whatever the installation looks like', async () => {
    selfHosted.mockResolvedValue(true);
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform');
    await expect(verifyNonPlatformStripeAccount(stripeFor('acct_platform'))).rejects.toMatchObject({
      code: 'stripe-payment/platform-account-refused' });
    expect(getAppSecret).not.toHaveBeenCalled();

    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'not-an-account');
    await expect(verifyNonPlatformStripeAccount(stripeFor('acct_tenant'))).rejects.toMatchObject({
      code: 'stripe-payment/platform-identity-unavailable' });
  });
});
