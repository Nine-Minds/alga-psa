/**
 * Regression (alga-2026-0002724): reconnecting Stripe must keep every saved
 * payment setting. Uses an in-memory stand-in for payment_provider_configs
 * (no DB needed) and drives the real connect/disconnect actions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

let rejectConfigWrite = false;
const endpoints = { create: vi.fn(), update: vi.fn(), del: vi.fn(), list: vi.fn(), retrieve: vi.fn() };

const store: { row: Record<string, any> | null; accountId: string; accountError: Error | null; stripeOptions: any[] } = { row: null, accountId: 'acct_1', accountError: null, stripeOptions: [] };
const vault = vi.hoisted(() => ({
  values: new Map<string, string>(),
  failValue: null as string | null,
  failDelete: false,
  fixedUuid: null as string | null,
  holdValue: null as string | null,
  onHold: null as (() => void) | null,
  gate: null as Promise<void> | null,
}));

const hasPermission = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@alga-psa/auth', () => ({
  hasPermission,
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('crypto', async (importOriginal: () => Promise<typeof import('crypto')>) => {
  const actual = await importOriginal();
  return { ...actual, default: actual, randomUUID: () => vault.fixedUuid ?? actual.randomUUID() };
});
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    setTenantSecret: vi.fn(async (_tenant: string, name: string, value: string) => {
      if (vault.failValue === value) throw new Error('injected vault write failure');
      if (vault.holdValue === value && vault.gate) { vault.onHold?.(); await vault.gate; }
      vault.values.set(name, value);
    }),
    getTenantSecret: vi.fn(async (_tenant: string, name: string) => vault.values.get(name) ?? 'sk_test_stored'),
    deleteTenantSecret: vi.fn(async (_tenant: string, name: string) => {
      if (vault.failDelete) throw new Error(`vault refused ${name}`);
      vault.values.delete(name);
    }),
  })),
}));
vi.mock('stripe', async (importOriginal: () => Promise<typeof import('stripe')>) => {
  const actual = await importOriginal();
  const StripeMock = Object.assign(vi.fn().mockImplementation(function (key: string, options: unknown) {
    store.stripeOptions.push(options);
    return {
      accounts: { retrieve: async () => {
        if (store.accountError) throw store.accountError;
        if (store.accountId === 'error') throw new Error('offline');
        return { id: key === 'sk_test_A' ? 'acct_A' : key === 'sk_test_B' ? 'acct_B' : store.accountId };
      } },
      // Read probes of the restricted-key permission check (sk_ keys skip the write probes).
      checkout: { sessions: { list: async () => ({ data: [] }) } },
      customers: { list: async () => ({ data: [] }) },
      paymentIntents: { list: async () => ({ data: [] }) },
      paymentMethods: { list: async () => ({ data: [] }) },
      setupIntents: { list: async () => ({ data: [] }) },
      charges: { list: async () => ({ data: [] }) },
      webhookEndpoints: {
        create: (params: unknown) => endpoints.create(key, params),
        list: endpoints.list,
        retrieve: endpoints.retrieve,
        update: endpoints.update,
        del: endpoints.del,
      },
    };
  }), { webhooks: actual.default.webhooks });
  return { default: StripeMock };
});

const fakeKnex: any = {
  fn: { now: () => 'NOW' },
  raw: (sql: string, binding: unknown[]) => ({ __raw: sql, binding }),
  transaction: async (fn: any) => fn(fakeKnex),
};

vi.mock('@/lib/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: fakeKnex, tenant: 'tenant-1' })),
}));
vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(async () => fakeKnex),
  tenantDb: vi.fn(() => ({
    table: () => ({
      where() { return this; },
      first: async () => (store.row ? structuredClone(store.row) : undefined),
      forUpdate() { return this; },
      update: async (patch: Record<string, any>) => {
        if (rejectConfigWrite) throw new Error('injected database failure');
        const next: Record<string, any> = { ...store.row, ...patch };
        if (patch.configuration?.__raw) {
          if (patch.configuration.__raw.startsWith('COALESCE')) {
            next.configuration = { ...store.row!.configuration, ...JSON.parse(patch.configuration.binding[0]) };
          } else {
            const { webhook_endpoint_id: _drop, ...rest } = store.row!.configuration;
            next.configuration = rest;
          }
        }
        store.row = next;
        return 1;
      },
      insert: async (row: Record<string, any>) => {
        store.row = { config_id: 'cfg-1', ...row };
      },
    }),
  })),
}));

import { STRIPE_PLATFORM_ACCOUNT_ID_MISSING_MESSAGE } from '../../../lib/payments/stripeTenantAccount';
import { connectStripeAction, disconnectStripeAction, retryStripeWebhookConfigurationAction, saveStripeWebhookSecretAction, testStripeConnectionAction } from '../../../lib/actions/payment-actions';
import { reconcileStripeWebhookEvents } from '../../../lib/payments/stripeWebhookEvents';
import { StripePaymentProvider } from '../../../lib/payments/StripePaymentProvider';
import { DEFAULT_PAYMENT_SETTINGS } from '@alga-psa/types';

const BASE_URL = 'https://app.example.com';
const TENANT_URL = `${BASE_URL}/api/webhooks/stripe/payments/tenant-1`;
const LEGACY_URL = `${BASE_URL}/api/webhooks/stripe/payments`;
const rejectedUrl = () => Object.assign(new Error('Invalid URL'), { type: 'StripeInvalidRequestError', code: 'url_invalid' });
const credentials = { secretKey: 'sk_test_x', publishableKey: 'pk_test_x' };
const originalApiBaseUrl = process.env.STRIPE_API_BASE_URL;

const customised = {
  paymentLinksInEmails: false,
  sendPaymentConfirmations: false,
  paymentLinkExpirationHours: 720,
  autopayEnabled: true,
  autopayChargeTiming: 'on_due_date',
  autopayRetryDays: [1, 2],
  autopayConsentText: 'I agree to be charged automatically.',
  autopayConsentTextVersion: '4',
  futureSetting: 'keep-me',
};

describe('connectStripeAction settings preservation', () => {
  beforeEach(() => {
    rejectConfigWrite = false;
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform');
    endpoints.create.mockReset().mockImplementation(async (key: string) => ({ id: `we_${key}`, secret: `whsec_${key}` }));
    endpoints.update.mockReset().mockResolvedValue({ enabled_events: ['checkout.session.completed'] });
    endpoints.del.mockReset().mockResolvedValue({ deleted: true });
    endpoints.list.mockReset().mockResolvedValue({ data: [] });
    endpoints.retrieve.mockReset().mockImplementation(async (id: string) => ({ id, url: 'https://old.example.com', enabled_events: [] }));
    vi.stubEnv('STRIPE_WEBHOOK_BASE_URL', BASE_URL);
    store.accountId = 'acct_1';
    store.stripeOptions = [];
    store.row = {
      config_id: 'cfg-1',
      tenant: 'tenant-1',
      provider_type: 'stripe',
      is_enabled: true,
      configuration: { publishable_key: 'pk_old', webhook_endpoint_id: 'we_old' },
      credentials_vault_path: 'tenant/tenant-1/stripe_payment_secret_key',
      webhook_secret_vault_path: null,
      settings: { ...customised },
    };
    vault.values.clear();
    vault.values.set('stripe_payment_secret_key', 'sk_test_stored');
    vault.failValue = null;
    vault.holdValue = null;
    vault.onHold = null;
    vault.gate = null;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalApiBaseUrl === undefined) delete process.env.STRIPE_API_BASE_URL;
    else process.env.STRIPE_API_BASE_URL = originalApiBaseUrl;
  });

  it('keeps all saved settings when connecting again over an existing row', async () => {
    const result = await (connectStripeAction as any)(credentials);
    expect(result.success).toBe(true);
    expect(store.row!.settings).toEqual({ ...DEFAULT_PAYMENT_SETTINGS, ...customised });
    expect(store.row!.configuration.publishable_key).toBe('pk_test_x');
    expect(store.row!.configuration.stripe_account_id).toBe('acct_1');
  });

  it('keeps all saved settings across disconnect then reconnect', async () => {
    expect((await (disconnectStripeAction as any)()).success).toBe(true);
    expect(store.row!.is_enabled).toBe(false);
    expect(store.row!.settings).toEqual(customised);

    expect((await (connectStripeAction as any)(credentials)).success).toBe(true);
    expect(store.row!.is_enabled).toBe(true);
    expect(store.row!.settings).toEqual({ ...DEFAULT_PAYMENT_SETTINGS, ...customised });
  });

  it('keeps settings that the DB driver returns as a JSON string', async () => {
    store.row!.settings = JSON.stringify(customised);
    await (connectStripeAction as any)(credentials);
    expect(store.row!.settings.paymentLinkExpirationHours).toBe(720);
    expect(store.row!.settings.autopayConsentText).toBe('I agree to be charged automatically.');
  });

  it('writes defaults on a first-time connect', async () => {
    store.row = null;
    const result = await (connectStripeAction as any)(credentials);
    expect(result.success).toBe(true);
    expect(store.row!.settings).toEqual(DEFAULT_PAYMENT_SETTINGS);
  });

  it('refuses credentials for a different account without replacing the durable binding', async () => {
    store.row!.configuration.stripe_account_id = 'acct_original';
    store.accountId = 'acct_other';
    const result = await (connectStripeAction as any)(credentials);
    expect(result.success).toBe(false);
    expect(result.code).toBe('stripe-payment/account-binding-mismatch');
    expect(store.row!.configuration.stripe_account_id).toBe('acct_original');
  });

  it('saves credentials through STRIPE_API_BASE_URL and retains the verified binding on reconnect', async () => {
    process.env.STRIPE_API_BASE_URL = 'http://127.0.0.1:4050';
    const first = await (connectStripeAction as any)(credentials);
    expect(first.success).toBe(true);
    expect(store.stripeOptions[0]).toMatchObject({ host: '127.0.0.1', port: 4050, protocol: 'http' });
    expect(store.row!.configuration.stripe_account_id).toBe('acct_1');
    await (disconnectStripeAction as any)();
    const reconnect = await (connectStripeAction as any)(credentials);
    expect(reconnect.success).toBe(true);
    expect(store.row!.configuration.stripe_account_id).toBe('acct_1');
  });

  it('does not write credentials or an account binding when account verification fails', async () => {
    store.row = null;
    store.accountId = 'error';
    const result = await (connectStripeAction as any)(credentials);
    expect(result.success).toBe(false);
    expect(store.row).toBeNull();
    const { getSecretProviderInstance } = await import('@alga-psa/core/secrets');
    expect((await getSecretProviderInstance() as any).setTenantSecret).not.toHaveBeenCalled();
  });

  it('preserves the published configuration when staging a credential fails in the vault', async () => {
    store.row!.configuration = {
      publishable_key: 'pk_old', stripe_account_id: 'acct_1',
      stripe_secret_key_name: 'stripe_payment_secret_key',
      stripe_credential_fingerprint: createHash('sha256').update('sk_test_stored').digest('hex'),
    };
    vault.failValue = 'sk_test_x';
    vault.values.set('unrelated_tenant_secret', 'keep-this-value');
    const result = await (connectStripeAction as any)(credentials);
    expect(result.success).toBe(false);
    expect(store.row!.configuration.stripe_secret_key_name).toBe('stripe_payment_secret_key');
    expect(store.row!.configuration.stripe_credential_fingerprint).toBe(createHash('sha256').update('sk_test_stored').digest('hex'));
    expect(vault.values.get('stripe_payment_secret_key')).toBe('sk_test_stored');
    expect(vault.values.get('unrelated_tenant_secret')).toBe('keep-this-value');
  });

  it.each(['new', 'legacy', 'bound', 'disconnected'])('rejects another key for the platform account during %s connect', async (state) => {
    if (state === 'new') store.row = null;
    else if (state !== 'legacy') {
      store.row!.configuration.stripe_account_id = 'acct_platform';
      store.row!.is_enabled = state === 'bound';
    }
    store.accountId = 'acct_platform';
    const original = structuredClone(store.row);
    const result = await connectStripeAction({ secretKey: 'rk_test_platform_alternate', publishableKey: 'pk_test_platform' });
    expect(result.success).toBe(false);
    expect(store.row).toEqual(original);
    expect(endpoints.create).not.toHaveBeenCalled();
    expect(endpoints.update).not.toHaveBeenCalled();
    expect(endpoints.del).not.toHaveBeenCalled();
  });

  it.each(['account', 'fingerprint'])('blocks retry, reconciliation, and remote disconnect on a %s mismatch', async (mismatch) => {
    expect((await connectStripeAction(credentials)).success).toBe(true);
    const snapshot = structuredClone(store.row!);
    if (mismatch === 'account') store.accountId = 'acct_wrong';
    else vault.values.set(snapshot.configuration.stripe_secret_key_name, 'sk_test_changed');
    const secrets = new Map(vault.values);
    endpoints.create.mockClear();
    expect((await retryStripeWebhookConfigurationAction()).success).toBe(false);
    await expect(reconcileStripeWebhookEvents('tenant-1')).rejects.toThrow();
    expect(store.row).toEqual(snapshot);
    expect(vault.values).toEqual(secrets);
    expect((await disconnectStripeAction()).success).toBe(true);
    expect(store.row!.is_enabled).toBe(false);
    expect(store.row!.configuration.stripe_account_id).toBe('acct_1');
    expect(store.row!.webhook_secret_vault_path).toBeNull();
    expect(endpoints.create).not.toHaveBeenCalled();
    expect(endpoints.update).not.toHaveBeenCalled();
    expect(endpoints.del).not.toHaveBeenCalled();
  });

  it('reconciles and replaces only the current verified endpoint', async () => {
    expect((await connectStripeAction(credentials)).success).toBe(true);
    await expect(reconcileStripeWebhookEvents('tenant-1')).resolves.toBe(true);
    expect(endpoints.update).toHaveBeenCalledWith('we_sk_test_x', expect.any(Object));
    endpoints.create.mockResolvedValueOnce({ id: 'we_recovery', secret: 'whsec_recovery' });
    expect((await retryStripeWebhookConfigurationAction()).success).toBe(true);
    expect(store.row!.configuration.webhook_endpoint_id).toBe('we_recovery');
    expect(vault.values.get(store.row!.webhook_secret_vault_path.split('/').pop())).toBe('whsec_recovery');
    expect(endpoints.del).toHaveBeenCalledWith('we_sk_test_x');
    expect((await disconnectStripeAction()).success).toBe(true);
    expect(endpoints.del).toHaveBeenCalledWith('we_recovery');
  });

  it('discards an endpoint when staging its signing secret fails and preserves the live secret', async () => {
    expect((await connectStripeAction(credentials)).success).toBe(true);
    const original = structuredClone(store.row);
    const originalSecrets = new Map(vault.values);
    endpoints.create.mockResolvedValueOnce({ id: 'we_failed', secret: 'whsec_failed' });
    vault.failValue = 'whsec_failed';
    expect((await connectStripeAction(credentials)).success).toBe(false);
    expect(store.row).toEqual(original);
    expect(vault.values).toEqual(originalSecrets);
    expect(endpoints.del.mock.calls).toEqual([['we_failed']]);
  });

  it('discards only staged resources when publishing the connection fails', async () => {
    expect((await connectStripeAction(credentials)).success).toBe(true);
    const original = structuredClone(store.row);
    const originalSecrets = new Map(vault.values);
    endpoints.create.mockResolvedValueOnce({ id: 'we_unpublished', secret: 'whsec_unpublished' });
    rejectConfigWrite = true;
    expect((await connectStripeAction(credentials)).success).toBe(false);
    expect(store.row).toEqual(original);
    expect(vault.values).toEqual(originalSecrets);
    expect(endpoints.del.mock.calls).toEqual([['we_unpublished']]);
  });

  it('keeps the winning account, API key, endpoint and signing secret paired across competing connects', async () => {
    let releaseA!: () => void;
    let didStageA!: () => void;
    const stagedA = new Promise<void>((resolve) => { didStageA = resolve; });
    vault.holdValue = 'whsec_sk_test_A';
    vault.onHold = () => didStageA();
    vault.gate = new Promise<void>((resolve) => { releaseA = resolve; });

    const saveA = connectStripeAction({ secretKey: 'sk_test_A', publishableKey: 'pk_test_A' });
    await stagedA;
    try {
      expect((await connectStripeAction({ secretKey: 'sk_test_B', publishableKey: 'pk_test_B' })).success).toBe(true);
    } finally {
      releaseA();
    }
    expect((await saveA).success).toBe(false);

    const config = store.row!.configuration;
    expect(config).toMatchObject({
      stripe_account_id: 'acct_B', webhook_endpoint_id: 'we_sk_test_B',
      stripe_credential_fingerprint: createHash('sha256').update('sk_test_B').digest('hex'),
    });
    expect(vault.values.get(config.stripe_secret_key_name)).toBe('sk_test_B');
    expect(vault.values.get(store.row!.webhook_secret_vault_path.split('/').pop())).toBe('whsec_sk_test_B');
    expect([...vault.values.values()]).not.toContain('whsec_sk_test_A');
    expect([...vault.values.values()]).not.toContain('sk_test_A');
    expect(endpoints.del.mock.calls).toEqual([['we_sk_test_A']]);

    const { default: Stripe } = await vi.importActual<typeof import('stripe')>('stripe');
    const payload = JSON.stringify({ id: 'evt_payment', type: 'checkout.session.completed' });
    const signature = (secret: string) => Stripe.webhooks.generateTestHeaderString({ payload, secret });
    const provider = new StripePaymentProvider('tenant-1');
    await expect(provider.getVerifiedAccountId()).resolves.toBe('acct_B');
    expect(provider.verifyWebhookSignature(payload, signature('whsec_sk_test_B'))).toBe(true);
    expect(provider.verifyWebhookSignature(payload, signature('whsec_sk_test_A'))).toBe(false);
  });

  it('registers the per-tenant URL on connect and retry', async () => {
    expect((await connectStripeAction(credentials)).success).toBe(true);
    expect((await retryStripeWebhookConfigurationAction()).success).toBe(true);
    expect(endpoints.create.mock.calls.map(([, params]) => params.url)).toEqual([TENANT_URL, TENANT_URL]);
  });

  it('removes only this tenant’s superseded endpoints once the replacement is published', async () => {
    endpoints.list.mockResolvedValue({ data: [
      { id: 'we_tenant_orphan', url: TENANT_URL, metadata: {} },
      { id: 'we_legacy_own', url: LEGACY_URL, metadata: { tenant_id: 'tenant-1' } },
      { id: 'we_legacy_other', url: LEGACY_URL, metadata: { tenant_id: 'tenant-2' } },
      { id: 'we_unrelated', url: 'https://elsewhere.example.com/hook', metadata: {} },
    ] });
    store.row = null;
    expect((await connectStripeAction(credentials)).success).toBe(true);
    expect(endpoints.del.mock.calls.map(([id]) => id).sort()).toEqual(['we_legacy_own', 'we_tenant_orphan']);
  });

  it('saves a first connection for manual setup when Stripe rejects the callback URL', async () => {
    store.row = null;
    endpoints.create.mockRejectedValue(rejectedUrl());
    const result = await connectStripeAction(credentials);
    expect(result).toMatchObject({ success: true, data: { webhookConfigured: false } });
    expect(store.row).toMatchObject({
      is_enabled: true,
      webhook_secret_vault_path: null,
      configuration: { stripe_account_id: 'acct_1', webhook_endpoint_id: null },
    });
    expect(vault.values.get(store.row!.configuration.stripe_secret_key_name)).toBe('sk_test_x');
    expect((await saveStripeWebhookSecretAction('whsec_manual')).success).toBe(true);
    expect(vault.values.get(store.row!.webhook_secret_vault_path.split('/').pop())).toBe('whsec_manual');
  });

  it('fails a first connection and discards staged resources when the signing secret cannot be stored', async () => {
    store.row = null;
    const before = new Map(vault.values);
    vault.failValue = 'whsec_sk_test_x';
    expect((await connectStripeAction(credentials)).success).toBe(false);
    expect(store.row).toBeNull();
    expect(vault.values).toEqual(before);
    expect(endpoints.del.mock.calls).toEqual([['we_sk_test_x']]);
  });

  it('leaves a published webhook untouched when Stripe rejects the replacement endpoint', async () => {
    expect((await connectStripeAction(credentials)).success).toBe(true);
    const original = structuredClone(store.row);
    const originalSecrets = new Map(vault.values);
    endpoints.del.mockClear();
    endpoints.create.mockRejectedValue(rejectedUrl());
    expect((await connectStripeAction(credentials)).success).toBe(false);
    expect(store.row).toEqual(original);
    expect(vault.values).toEqual(originalSecrets);
    expect(endpoints.del).not.toHaveBeenCalled();
  });
});

describe('connectStripeAction replaces a key in place', () => {
  const published = () => {
    vault.values.clear();
    vault.values.set('stripe_payment_webhook_secret_1a2b', 'whsec_live');
    store.accountId = 'acct_1';
    store.row = {
      config_id: 'cfg-1', tenant: 'tenant-1', provider_type: 'stripe', is_enabled: true, is_default: true,
      credentials_vault_path: 'tenant/tenant-1/stripe_payment_secret_key_old',
      webhook_secret_vault_path: 'tenant/tenant-1/stripe_payment_webhook_secret_1a2b',
      configuration: { publishable_key: 'pk_old', stripe_account_id: 'acct_1', stripe_secret_key_name: 'stripe_payment_secret_key_old',
        webhook_endpoint_id: 'we_live', webhook_events: ['checkout.session.completed'] },
      settings: { ...customised },
    };
    vault.values.set('stripe_payment_secret_key_old', 'sk_test_stored');
    endpoints.retrieve.mockReset().mockResolvedValue({ id: 'we_live', url: TENANT_URL, enabled_events: [] });
    endpoints.create.mockReset();
    endpoints.del.mockReset().mockResolvedValue({ deleted: true });
    endpoints.update.mockReset().mockResolvedValue({});
    endpoints.list.mockReset().mockResolvedValue({ data: [{ id: 'we_live', url: TENANT_URL, metadata: {} }, { id: 'we_orphan', url: TENANT_URL, metadata: {} }] });
  };
  beforeEach(() => {
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform');
    vi.stubEnv('STRIPE_WEBHOOK_BASE_URL', BASE_URL);
    published();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('keeps the endpoint, signing secret path and settings, and neither creates nor deletes the kept endpoint', async () => {
    const result = await connectStripeAction({ secretKey: 'sk_test_new', publishableKey: 'pk_test_new' });
    expect(result).toMatchObject({ success: true, data: { webhookConfigured: true } });
    expect(store.row).toMatchObject({
      credentials_vault_path: expect.stringContaining('stripe_payment_secret_key_'),
      webhook_secret_vault_path: 'tenant/tenant-1/stripe_payment_webhook_secret_1a2b',
      configuration: { webhook_endpoint_id: 'we_live', stripe_account_id: 'acct_1' },
    });
    expect(store.row!.credentials_vault_path).not.toBe('tenant/tenant-1/stripe_payment_secret_key_old');
    expect(store.row!.settings).toEqual({ ...DEFAULT_PAYMENT_SETTINGS, ...customised });
    expect(endpoints.create).not.toHaveBeenCalled();
    expect(endpoints.update).toHaveBeenCalledWith('we_live', { enabled_events: expect.arrayContaining(['checkout.session.completed']), disabled: false });
    expect(endpoints.del.mock.calls.flat()).not.toContain('we_live');
    expect(vault.values.get('stripe_payment_webhook_secret_1a2b')).toBe('whsec_live');
  });

  it('keeps the previous key, vault path and endpoint when the endpoint update is refused', async () => {
    endpoints.update.mockRejectedValue(Object.assign(new Error('The provided key does not have the required permissions. Missing: webhook_write'), { type: 'StripePermissionError' }));
    const before = structuredClone(store.row);
    const secrets = new Map(vault.values);
    const result = await connectStripeAction({ secretKey: 'sk_test_new', publishableKey: 'pk_test_new' });
    expect(result).toMatchObject({ success: false, code: 'stripe-payment/key-permissions', error: expect.stringContaining('webhook_write') });
    expect(store.row).toEqual(before);
    expect(vault.values).toEqual(secrets);
    expect(endpoints.create).not.toHaveBeenCalled();
    expect(endpoints.del).not.toHaveBeenCalled();
  });

  it('stages a new endpoint when the stored one is gone, or sits at another URL', async () => {
    endpoints.retrieve.mockRejectedValueOnce(Object.assign(new Error('No such webhook endpoint'), { code: 'resource_missing' }));
    endpoints.create.mockImplementation(async (key: string) => ({ id: `we_${key}`, secret: `whsec_${key}` }));
    expect((await connectStripeAction({ secretKey: 'sk_test_new', publishableKey: 'pk_test_new' })).success).toBe(true);
    expect(store.row!.configuration.webhook_endpoint_id).toBe('we_sk_test_new');
    published();
    endpoints.retrieve.mockResolvedValue({ id: 'we_live', url: 'https://other.example.com/hook', enabled_events: [] });
    endpoints.create.mockImplementation(async (key: string) => ({ id: `we_${key}`, secret: `whsec_${key}` }));
    expect((await connectStripeAction({ secretKey: 'sk_test_new', publishableKey: 'pk_test_new' })).success).toBe(true);
    expect(store.row!.configuration.webhook_endpoint_id).toBe('we_sk_test_new');
    expect(endpoints.update).not.toHaveBeenCalled();
  });

  it('stages a new endpoint when the tenant is not currently connected', async () => {
    store.row!.is_enabled = false;
    endpoints.create.mockImplementation(async (key: string) => ({ id: `we_${key}`, secret: `whsec_${key}` }));
    expect((await connectStripeAction({ secretKey: 'sk_test_new', publishableKey: 'pk_test_new' })).success).toBe(true);
    expect(endpoints.create).toHaveBeenCalledTimes(1);
  });

  it('re-enables a kept endpoint that Stripe has disabled, keeping its ID', async () => {
    endpoints.retrieve.mockResolvedValue({ id: 'we_live', url: TENANT_URL, status: 'disabled', enabled_events: [] });
    const result = await connectStripeAction({ secretKey: 'sk_test_new', publishableKey: 'pk_test_new' });
    expect(result).toMatchObject({ success: true, data: { webhookConfigured: true } });
    expect(endpoints.update).toHaveBeenCalledWith('we_live', { enabled_events: expect.arrayContaining(['checkout.session.completed']), disabled: false });
    expect(endpoints.create).not.toHaveBeenCalled();
    expect(store.row!.configuration.webhook_endpoint_id).toBe('we_live');
  });
});

describe('connectStripeAction removes the superseded API key after commit', () => {
  const OLD = 'stripe_payment_secret_key_old';
  const newKey = () => [...vault.values.keys()].find((name) => name.startsWith('stripe_payment_secret_key_') && name !== OLD);
  const connect = (extra: Record<string, unknown> = {}) => connectStripeAction({ secretKey: 'sk_test_new', publishableKey: 'pk_test_new', ...extra } as any);
  beforeEach(() => {
    rejectConfigWrite = false;
    hasPermission.mockResolvedValue(true);
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform');
    vi.stubEnv('STRIPE_WEBHOOK_BASE_URL', BASE_URL);
    vault.values.clear();
    vault.values.set('stripe_payment_webhook_secret_1a2b', 'whsec_live');
    vault.values.set(OLD, 'sk_test_stored');
    store.accountId = 'acct_1';
    store.row = {
      config_id: 'cfg-1', tenant: 'tenant-1', provider_type: 'stripe', is_enabled: true, is_default: true,
      credentials_vault_path: `tenant/tenant-1/${OLD}`,
      webhook_secret_vault_path: 'tenant/tenant-1/stripe_payment_webhook_secret_1a2b',
      configuration: { publishable_key: 'pk_old', stripe_account_id: 'acct_1', stripe_secret_key_name: OLD, webhook_endpoint_id: 'we_live', webhook_events: [] },
      settings: { ...customised },
    };
    endpoints.retrieve.mockReset().mockResolvedValue({ id: 'we_live', url: TENANT_URL, enabled_events: [] });
    endpoints.create.mockReset();
    endpoints.del.mockReset().mockResolvedValue({ deleted: true });
    endpoints.update.mockReset().mockResolvedValue({});
    endpoints.list.mockReset().mockResolvedValue({ data: [] });
  });
  afterEach(() => {
    rejectConfigWrite = false;
    hasPermission.mockResolvedValue(true);
    vi.unstubAllEnvs();
  });

  const expectUntouched = (before: unknown, secrets: Map<string, string>) => {
    expect(store.row).toEqual(before);
    expect(vault.values).toEqual(secrets);
    expect(vault.values.has(OLD)).toBe(true);
  };

  it('deletes only the old key once the new configuration is committed', async () => {
    expect((await connect()).success).toBe(true);
    expect(vault.values.has(OLD)).toBe(false);
    expect(vault.values.get('stripe_payment_webhook_secret_1a2b')).toBe('whsec_live');
    expect(newKey()).toBeDefined();
    expect(store.row!.credentials_vault_path).toBe(`tenant/tenant-1/${newKey()}`);
  });

  it('leaves the old key and configuration when permission is denied', async () => {
    hasPermission.mockResolvedValue(false);
    const before = structuredClone(store.row); const secrets = new Map(vault.values);
    expect((await connect()).success).toBe(false);
    expectUntouched(before, secrets);
  });

  it('leaves the old key and configuration when unverified writes are unconfirmed', async () => {
    const before = structuredClone(store.row); const secrets = new Map(vault.values);
    expect((await connectStripeAction({ secretKey: 'rk_test_new', publishableKey: 'pk_test_new' } as any)).success).toBe(false);
    expectUntouched(before, secrets);
  });

  it('leaves the old key and configuration when the webhook fails', async () => {
    endpoints.update.mockRejectedValue(new Error('network down'));
    const before = structuredClone(store.row); const secrets = new Map(vault.values);
    expect((await connect()).success).toBe(false);
    expectUntouched(before, secrets);
  });

  it('leaves the old key and configuration when the commit fails', async () => {
    rejectConfigWrite = true;
    const before = structuredClone(store.row); const secrets = new Map(vault.values);
    expect((await connect()).success).toBe(false);
    expectUntouched(before, secrets);
  });

  it('leaves the old key when the commit outcome is uncertain', async () => {
    const original = fakeKnex.transaction;
    fakeKnex.transaction = async (fn: any) => { await fn(fakeKnex); throw new Error('connection lost before acknowledgement'); };
    try {
      expect((await connect()).success).toBe(false);
    } finally { fakeKnex.transaction = original; }
    expect(vault.values.has(OLD)).toBe(true);
    expect(store.row!.credentials_vault_path).not.toBe(`tenant/tenant-1/${OLD}`);
    expect(newKey()).toBeDefined();
  });

  it('never deletes a key whose name equals the new one', async () => {
    vault.fixedUuid = 'old';
    try {
      expect((await connect()).success).toBe(true);
    } finally { vault.fixedUuid = null; }
    expect(vault.values.get(OLD)).toBe('sk_test_new');
  });

  it('still connects, and logs a warning without the secret name or value, when the delete fails', async () => {
    const logger = (await import('@alga-psa/core/logger')).default as any;
    logger.warn.mockClear();
    vault.failDelete = true;
    const result = await connect().finally(() => { vault.failDelete = false; });
    expect(result.success).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/stripe_payment_secret_key|sk_test/);
  });
});

describe('testStripeConnectionAction permission', () => {
  it('refuses a user without billing:update before contacting Stripe or binding the account', async () => {
    const legacy = {
      config_id: 'cfg-1', tenant: 'tenant-1', provider_type: 'stripe', is_enabled: true,
      credentials_vault_path: 'tenant/tenant-1/stripe_payment_secret_key',
      configuration: { publishable_key: 'pk_test_x' },
    };
    store.row = structuredClone(legacy);
    store.stripeOptions.length = 0;
    hasPermission.mockResolvedValueOnce(false);

    expect(await testStripeConnectionAction()).toMatchObject({ success: false, error: expect.stringContaining('Permission denied') });
    expect(hasPermission).toHaveBeenLastCalledWith(expect.objectContaining({ user_id: 'user-1' }), 'billing', 'update', fakeKnex);
    expect(store.stripeOptions).toHaveLength(0);
    expect(store.row).toEqual(legacy);
  });
});

describe('testStripeConnectionAction refusals', () => {
  beforeEach(() => {
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform');
    vault.values.clear();
    store.accountId = 'acct_1';
    store.accountError = null;
    store.row = {
      config_id: 'cfg-1', tenant: 'tenant-1', provider_type: 'stripe', is_enabled: true,
      credentials_vault_path: 'tenant/tenant-1/stripe_payment_secret_key',
      configuration: { publishable_key: 'pk_test_x' },
    };
  });
  afterEach(() => {
    store.accountError = null;
    vi.unstubAllEnvs();
  });

  it.each<[string, () => void, string, string]>([
    ['missing billing:update', () => { hasPermission.mockResolvedValueOnce(false); },
      'stripe-payment/permission-denied', 'Permission denied: Cannot test the Stripe connection'],
    ['an unavailable platform account ID', () => { vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', ''); },
      'stripe-payment/platform-identity-unavailable', STRIPE_PLATFORM_ACCOUNT_ID_MISSING_MESSAGE],
    ['a key for the platform account', () => { store.accountId = 'acct_platform'; },
      'stripe-payment/platform-account-refused', 'The platform Stripe account cannot be used for tenant payments'],
    ['an account other than the bound one', () => { store.row!.configuration.stripe_account_id = 'acct_original'; },
      'stripe-import/account-mismatch', 'The saved Stripe credentials now point to a different account than the tenant’s verified binding. Restore the bound account credentials or contact support.'],
    ['a key Stripe rejects', () => { store.accountError = Object.assign(new Error('Invalid API Key provided: sk_test_****'), { type: 'StripeAuthenticationError' }); },
      'stripe-payment/invalid-api-key', 'Invalid API key - please reconnect'],
  ])('explains %s', async (_case, arrange, code, error) => {
    arrange();
    expect(await testStripeConnectionAction()).toEqual({ success: false, code, error });
  });

  it.each([
    ['a plain error', new Error('connect ECONNREFUSED 10.0.0.4:443')],
    ['a Stripe error that has its own code', Object.assign(new Error('No such account: acct_internal'), { type: 'StripeInvalidRequestError', code: 'resource_missing' })],
  ])('keeps %s generic and uncoded', async (_case, thrown) => {
    store.accountError = thrown;
    expect(await testStripeConnectionAction()).toEqual({ success: false, error: 'Connection test failed' });
  });
});
