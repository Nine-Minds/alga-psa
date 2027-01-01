/**
 * Regression (alga-2026-0002724): reconnecting Stripe must keep every saved
 * payment setting. Uses an in-memory stand-in for payment_provider_configs
 * (no DB needed) and drives the real connect/disconnect actions.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store: { row: Record<string, any> | null } = { row: null };
const stripeMocks = vi.hoisted(() => ({
  accountRetrieve: vi.fn(), webhookList: vi.fn(), webhookCreate: vi.fn(), webhookUpdate: vi.fn(), webhookDelete: vi.fn(),
  webhookRetrieve: vi.fn(), customerList: vi.fn(), setupIntentList: vi.fn(), paymentIntentList: vi.fn(), paymentIntentCreate: vi.fn(),
  checkoutSessionList: vi.fn(), checkoutSessionExpire: vi.fn(), paymentMethodList: vi.fn(), chargeList: vi.fn(),
}));
const vaultValues = vi.hoisted(() => new Map<string, string>());
const secretMocks = vi.hoisted(() => ({ set: vi.fn(), get: vi.fn(), delete: vi.fn() }));
const dbMocks = vi.hoisted(() => {
  let tail = Promise.resolve();
  return {
    failUpdate: false,
    failCommit: false,
    updateHandler: null as null | ((patch: Record<string, any>) => Promise<void>),
    resetLock: () => { tail = Promise.resolve(); },
    transaction: async (callback: (transaction: any) => Promise<unknown>) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const previous = tail;
      tail = previous.then(() => held);
      await previous;
      const before = store.row;
      try {
        const result = await callback(fakeKnex);
        if (dbMocks.failCommit) {
          dbMocks.failCommit = false;
          throw new Error('database rejected COMMIT');
        }
        return result;
      } catch (error) {
        store.row = before;
        throw error;
      } finally {
        release();
      }
    },
  };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    setTenantSecret: secretMocks.set,
    getTenantSecret: secretMocks.get,
    deleteTenantSecret: secretMocks.delete,
  })),
}));
vi.mock('../../../lib/payments/stripeWebhookEvents', () => ({
  STRIPE_WEBHOOK_EVENTS: ['checkout.session.completed'],
  reconcileStripeWebhookEvents: vi.fn(),
  getStripeBaseUrl: () => 'http://localhost:3000',
  stripeWebhookUrls: (base: string, t: string) => ({ legacyUrl: `${base}/api/webhooks/stripe/payments`, tenantUrl: `${base}/api/webhooks/stripe/payments/${t}` }),
}));
vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(function () { return {
    accounts: { retrieve: stripeMocks.accountRetrieve },
    webhookEndpoints: {
      list: stripeMocks.webhookList,
      create: stripeMocks.webhookCreate,
      update: stripeMocks.webhookUpdate,
      del: stripeMocks.webhookDelete,
      retrieve: stripeMocks.webhookRetrieve,
    },
    customers: { list: stripeMocks.customerList },
    setupIntents: { list: stripeMocks.setupIntentList },
    paymentIntents: { list: stripeMocks.paymentIntentList, create: stripeMocks.paymentIntentCreate },
    checkout: { sessions: { list: stripeMocks.checkoutSessionList, expire: stripeMocks.checkoutSessionExpire } },
    paymentMethods: { list: stripeMocks.paymentMethodList },
    charges: { list: stripeMocks.chargeList },
  }; }),
}));

const fakeKnex: any = {
  fn: { now: () => 'NOW' },
  raw: (sql: string) => ({ __raw: sql }),
  transaction: (callback: (transaction: any) => Promise<unknown>) => dbMocks.transaction(callback),
};

vi.mock('@/lib/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: fakeKnex, tenant: 'tenant-1' })),
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: vi.fn(() => ({
    table: () => ({
      where: () => ({
        forShare() { return this; },
        forUpdate() { return this; },
        first: async () => (store.row ? { ...store.row } : undefined),
        update: async (patch: Record<string, any>) => {
          if (dbMocks.updateHandler) await dbMocks.updateHandler(patch);
          if (dbMocks.failUpdate) throw new Error('database unavailable');
          const next: Record<string, any> = { ...store.row, ...patch };
          // disconnect strips webhook_endpoint_id with a raw jsonb expression
          if (patch.configuration && (patch.configuration as any).__raw) {
            const { webhook_endpoint_id: _drop, ...rest } = store.row!.configuration;
            next.configuration = rest;
          }
          store.row = next;
          return 1;
        },
      }),
      insert: async (row: Record<string, any>) => {
        store.row = { config_id: 'cfg-1', ...row };
      },
    }),
  })),
}));

import { connectStripeAction, disconnectStripeAction, testStripeConnectionAction } from '../../../lib/actions/payment-actions';
import { DEFAULT_PAYMENT_SETTINGS } from '@alga-psa/types';

const credentials = { secretKey: 'sk_test_x', publishableKey: 'pk_test_x' };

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

const confirmed = { confirmUnverifiedWrites: true };
const webhookMutations = () => [stripeMocks.webhookCreate, stripeMocks.webhookUpdate, stripeMocks.webhookDelete];
const snapshot = () => ({ row: structuredClone(store.row), vault: [...vaultValues.entries()].sort() });

describe('confirm-to-activate for unverified restricted-key writes', () => {
  beforeEach(() => {
    secretMocks.set.mockReset().mockImplementation(async (tenant: string, key: string, value: string) => { vaultValues.set(`${tenant}|${key}`, value); });
    secretMocks.get.mockReset().mockImplementation(async (tenant: string, key: string) => vaultValues.get(`${tenant}|${key}`) ?? null);
    secretMocks.delete.mockReset().mockImplementation(async (tenant: string, key: string) => { vaultValues.delete(`${tenant}|${key}`); });
    vaultValues.clear();
    vaultValues.set('tenant-1|stripe_payment_secret_key', 'rk_test_previous');
    vaultValues.set('tenant-1|stripe_payment_webhook_secret', 'whsec_test_stored');
    stripeMocks.accountRetrieve.mockReset().mockResolvedValue({ id: 'acct_1' });
    stripeMocks.webhookList.mockReset().mockResolvedValue({ data: [] });
    stripeMocks.webhookCreate.mockReset().mockResolvedValue({ id: 'we_1', secret: 'whsec_1' });
    stripeMocks.webhookUpdate.mockReset().mockResolvedValue({});
    stripeMocks.webhookDelete.mockReset().mockResolvedValue({});
    stripeMocks.webhookRetrieve.mockReset().mockImplementation(async (id: string) => ({ id, url: 'http://localhost:3000/api/webhooks/stripe/payments/tenant-1' }));
    for (const probe of [stripeMocks.customerList, stripeMocks.setupIntentList, stripeMocks.paymentIntentList, stripeMocks.checkoutSessionList, stripeMocks.paymentMethodList, stripeMocks.chargeList]) {
      probe.mockReset().mockResolvedValue({ data: [] });
    }
    dbMocks.failUpdate = false;
    dbMocks.failCommit = false;
    dbMocks.updateHandler = null;
    dbMocks.resetLock();
    store.row = null;
  });
  const replaceable = () => {
    store.row = { config_id: 'cfg-1', tenant: 'tenant-1', provider_type: 'stripe', is_enabled: true, configuration: { publishable_key: 'pk_old', webhook_endpoint_id: 'we_old' }, webhook_secret_vault_path: 'tenant/tenant-1/stripe_payment_webhook_secret', settings: { ...customised } };
  };

  it.each([['first setup', () => { store.row = null; }], ['replacement', () => replaceable()]])('(a) activates a fully verified key without confirmation on %s', async (_name, arrange) => {
    arrange();
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'sk_test_allverified' });
    expect(result.success).toBe(true);
    expect(result.data.activation.status).toBe('activate');
    expect(result.data.activation.requiresConfirmation).toEqual([]);
    expect(store.row!.credentials_vault_path).toMatch(/stripe_payment_secret_key/);
  });

  it('(b) activates a first setup with unverified writes once confirmed, listing them', async () => {
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_confirmed', ...confirmed });
    expect(result.success).toBe(true);
    expect(store.row!.is_enabled).toBe(true);
    expect(vaultValues.get(`tenant-1|${store.row!.credentials_vault_path.split('/').pop()}`)).toBe('rk_test_confirmed');
    expect(result.data.activation.requiresConfirmation.map((finding: any) => finding.permissionId)).toEqual(['checkout_session_write', 'customer_write']);
  });

  it('(b) makes the new key active on a confirmed replacement through the staged slot', async () => {
    replaceable();
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_replacement', ...confirmed });
    expect(result.success).toBe(true);
    expect(result.data.activation.replacing).toBe(true);
    expect(secretMocks.set).toHaveBeenCalledWith('tenant-1', 'stripe_payment_secret_key_alternate', 'rk_test_replacement');
    expect(store.row!.credentials_vault_path).toBe('tenant/tenant-1/stripe_payment_secret_key_alternate');
    expect(vaultValues.get('tenant-1|stripe_payment_secret_key_alternate')).toBe('rk_test_replacement');
    expect(store.row!.settings).toEqual({ ...DEFAULT_PAYMENT_SETTINGS, ...customised });
  });

  it.each([
    ['first setup', () => { store.row = null; }],
    ['replacement', () => replaceable()],
  ])('(c) rejects %s with unverified writes when the flag is absent, without any mutation', async (_name, arrange) => {
    arrange();
    const before = snapshot();
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_unconfirmed' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('checkout_session_write');
    expect(result.error).toContain('customer_write');
    expect(result.data.activation.status).toBe('confirm');
    expect(result.data.activation.replacing).toBe(_name === 'replacement');
    expect(snapshot()).toEqual(before);
    expect(secretMocks.set).not.toHaveBeenCalled();
    expect(secretMocks.delete).not.toHaveBeenCalled();
    for (const mutation of webhookMutations()) expect(mutation).not.toHaveBeenCalled();
  });

  it.each([[false], [undefined], [null], ['true'], [1], ['yes']])('enforces the gate on the server when the flag is %j', async (flag) => {
    replaceable();
    const before = snapshot();
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_directcall', confirmUnverifiedWrites: flag });
    expect(result.success).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(secretMocks.set).not.toHaveBeenCalled();
    for (const mutation of webhookMutations()) expect(mutation).not.toHaveBeenCalled();
  });

  it.each([
    ['first setup', () => { store.row = null; }],
    ['replacement', () => replaceable()],
  ])('(d) blocks a refused read on %s even when confirmed, and names it', async (_name, arrange) => {
    arrange();
    stripeMocks.customerList.mockRejectedValue({ type: 'StripePermissionError', statusCode: 403, message: 'Permission denied.' });
    const before = snapshot();
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_refusedread', ...confirmed });
    expect(result.success).toBe(false);
    expect(result.error).toContain('customer_read');
    expect(result.data.activation.status).toBe('blocked');
    expect(result.data.activation.blocking).toContainEqual(expect.objectContaining({ permissionId: 'customer_read', outcome: 'refused' }));
    expect(snapshot()).toEqual(before);
    expect(secretMocks.set).not.toHaveBeenCalled();
    for (const mutation of webhookMutations()) expect(mutation).not.toHaveBeenCalled();
  });

  it('(d) blocks an inconclusive required read even when confirmed, keeping the previous key', async () => {
    replaceable();
    stripeMocks.paymentIntentList.mockRejectedValue(new Error('gateway timeout'));
    const before = snapshot();
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_inconclusive', ...confirmed });
    expect(result.success).toBe(false);
    expect(result.error).toContain('payment_intent_read');
    expect(result.data.activation.blocking).toContainEqual(expect.objectContaining({ permissionId: 'payment_intent_read', outcome: 'inconclusive' }));
    expect(snapshot()).toEqual(before);
    expect(vaultValues.get('tenant-1|stripe_payment_secret_key')).toBe('rk_test_previous');
  });

  it('(d) blocks a refused optional permission even when confirmed, on first setup and replacement', async () => {
    stripeMocks.paymentMethodList.mockRejectedValue({ type: 'StripePermissionError', statusCode: 403, message: 'Permission denied.' });
    for (const arrange of [() => { store.row = null; }, () => replaceable()]) {
      arrange();
      const before = snapshot();
      const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_optionalrefused', ...confirmed });
      expect(result.success).toBe(false);
      expect(result.error).toContain('payment_method_read');
      expect(snapshot()).toEqual(before);
      expect(secretMocks.set).not.toHaveBeenCalled();
      for (const mutation of webhookMutations()) expect(mutation).not.toHaveBeenCalled();
    }
  });

  it('(d) keeps the previous key when the confirmed replacement is refused at the webhook write', async () => {
    replaceable();
    stripeMocks.webhookList.mockResolvedValue({ data: [{ id: 'we_old', url: 'http://localhost:3000/api/webhooks/stripe/payments/tenant-1' }] });
    stripeMocks.webhookUpdate.mockRejectedValue({ type: 'StripePermissionError', statusCode: 403, message: 'Permission denied.' });
    const before = snapshot();
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_webhookrefused', ...confirmed });
    expect(result.success).toBe(false);
    expect(result.error).toContain('webhook_write');
    expect(snapshot()).toEqual(before);
  });

  it('decides Test Connection with the same function: unverified writes pass with a report, refused reads fail', async () => {
    replaceable();
    const passed = await (testStripeConnectionAction as any)();
    expect(passed.success).toBe(true);
    expect(passed.data.activation.status).toBe('confirm');
    stripeMocks.chargeList.mockRejectedValue({ type: 'StripePermissionError', statusCode: 403, message: 'Permission denied.' });
    const failed = await (testStripeConnectionAction as any)();
    expect(failed.success).toBe(false);
    expect(failed.error).toContain('charge_read');
    expect(failed.data.activation.status).toBe('blocked');
  });
});

describe('connectStripeAction settings preservation', () => {
  beforeEach(() => {
    secretMocks.set.mockReset();
    secretMocks.get.mockReset();
    secretMocks.delete.mockReset();
    vaultValues.clear();
    vaultValues.set('tenant-1|stripe_payment_secret_key', 'sk_test_stored');
    vaultValues.set('tenant-1|stripe_payment_webhook_secret', 'whsec_test_stored');
    secretMocks.set.mockImplementation(async (tenant: string, key: string, value: string) => { vaultValues.set(`${tenant}|${key}`, value); });
    secretMocks.get.mockImplementation(async (tenant: string, key: string) => vaultValues.get(`${tenant}|${key}`) ?? null);
    secretMocks.delete.mockImplementation(async (tenant: string, key: string) => { vaultValues.delete(`${tenant}|${key}`); });
    stripeMocks.accountRetrieve.mockReset().mockResolvedValue({ id: 'acct_1' });
    stripeMocks.webhookList.mockReset().mockResolvedValue({ data: [] });
    stripeMocks.webhookCreate.mockReset().mockResolvedValue({ id: 'we_1', secret: 'whsec_1' });
    stripeMocks.webhookUpdate.mockReset().mockResolvedValue({});
    stripeMocks.webhookRetrieve.mockReset().mockImplementation(async (id: string) => ({ id, url: 'http://localhost:3000/api/webhooks/stripe/payments/tenant-1' }));
    stripeMocks.webhookDelete.mockReset().mockResolvedValue({});
    stripeMocks.customerList.mockReset().mockResolvedValue({ data: [] });
    stripeMocks.setupIntentList.mockReset().mockResolvedValue({ data: [] });
    stripeMocks.paymentIntentList.mockReset().mockResolvedValue({ data: [] });
    stripeMocks.checkoutSessionList.mockReset().mockResolvedValue({ data: [] });
    stripeMocks.checkoutSessionExpire.mockReset().mockRejectedValue({ type: 'StripeInvalidRequestError', code: 'resource_missing', message: 'No such checkout.session: cs_alga_permission_probe_nonexistent' });
    stripeMocks.paymentMethodList.mockReset().mockResolvedValue({ data: [] });
    stripeMocks.chargeList.mockReset().mockResolvedValue({ data: [] });
    dbMocks.failUpdate = false;
    dbMocks.failCommit = false;
    dbMocks.updateHandler = null;
    dbMocks.resetLock();
    store.row = {
      config_id: 'cfg-1',
      tenant: 'tenant-1',
      provider_type: 'stripe',
      is_enabled: true,
      configuration: { publishable_key: 'pk_old', webhook_endpoint_id: 'we_old' },
      webhook_secret_vault_path: null,
      settings: { ...customised },
    };
  });

  it('keeps all saved settings when connecting again over an existing row', async () => {
    const result = await (connectStripeAction as any)(credentials);
    expect(result.success).toBe(true);
    expect(store.row!.settings).toEqual({ ...DEFAULT_PAYMENT_SETTINGS, ...customised });
    expect(store.row!.configuration.publishable_key).toBe('pk_test_x');
  });

  it('blocks a restricted key while required core writes remain unverified', async () => {
    store.row = null;
    vaultValues.clear();
    const restrictedResult = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_x' });
    expect(restrictedResult.success).toBe(false);
    expect(restrictedResult.error).toContain('checkout_session_write');
    expect(restrictedResult.error).toContain('Off-session auto-pay is unverified');
    expect(restrictedResult.error).toContain('customer_write');
    expect(store.row).toBeNull();
    expect(vaultValues.has('tenant-1|stripe_payment_secret_key')).toBe(false);
    expect(stripeMocks.checkoutSessionExpire).not.toHaveBeenCalled();
  });

  it('does not replace sk_ with rk_ while required writes remain unverified', async () => {
    store.row!.webhook_secret_vault_path = 'tenant/tenant-1/stripe_payment_webhook_secret';
    const prior = structuredClone(store.row);
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_replacement' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('checkout_session_write');
    expect(result.error).toContain('customer_write');
    expect(store.row).toEqual(prior);
    expect(vaultValues.get('tenant-1|stripe_payment_webhook_secret')).toBe('whsec_test_stored');
    expect(vaultValues.has('tenant-1|stripe_payment_secret_key_alternate')).toBe(false);
    expect(stripeMocks.webhookUpdate).not.toHaveBeenCalled();
  });

  it('replaces the key in place while retaining the endpoint, signing secret, and settings', async () => {
    const url = 'http://localhost:3000/api/webhooks/stripe/payments/tenant-1';
    store.row!.webhook_secret_vault_path = 'tenant/tenant-1/stripe_payment_webhook_secret';
    stripeMocks.webhookList.mockResolvedValue({ data: [{ id: 'we_old', url }, { id: 'we_duplicate', url: 'http://localhost:3000/api/webhooks/stripe/payments' }] });

    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'sk_test_replacement' });

    expect(result.success).toBe(true);
    expect(store.row!.configuration.webhook_endpoint_id).toBe('we_old');
    expect(store.row!.webhook_secret_vault_path).toBe('tenant/tenant-1/stripe_payment_webhook_secret');
    expect(store.row!.settings).toEqual({ ...DEFAULT_PAYMENT_SETTINGS, ...customised });
    expect(stripeMocks.webhookUpdate).toHaveBeenCalledWith('we_old', expect.objectContaining({ enabled_events: ['checkout.session.completed'] }));
    expect(secretMocks.set).toHaveBeenCalledWith('tenant-1', 'stripe_payment_secret_key_alternate', 'sk_test_replacement');
  });

  it('rejects malformed keys before making any Stripe call', async () => {
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'pk_test_nope' });
    expect(result.success).toBe(false);
    expect(stripeMocks.webhookList).not.toHaveBeenCalled();
    expect(stripeMocks.accountRetrieve).not.toHaveBeenCalled();
  });

  it('keeps the active key, webhook, signing secret path, and settings after webhook permission denial during replacement', async () => {
    stripeMocks.webhookList.mockResolvedValue({ data: [{ id: 'we_old', url: 'http://localhost:3000/api/webhooks/stripe/payments/tenant-1' }] });
    stripeMocks.webhookUpdate.mockRejectedValue({ type: 'StripePermissionError', statusCode: 403, message: 'Permission denied.' });
    store.row!.webhook_secret_vault_path = 'tenant/tenant-1/stripe_payment_webhook_secret';
    const priorRow = {
      ...store.row!,
      configuration: { ...store.row!.configuration },
      settings: { ...store.row!.settings },
    };
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'sk_test_replacement' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('webhook_write');
    expect(result.error).toContain('webhooks');
    expect(secretMocks.set).not.toHaveBeenCalled();
    expect(store.row).toEqual(priorRow);
  });

  it('blocks connect before storing when a required core permission is denied', async () => {
    stripeMocks.customerList.mockRejectedValue({ type: 'StripeInvalidRequestError', message: 'Missing permissions: customer_read.' });
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_missingcore' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('core-payments');
    expect(result.error).toContain('customer_read');
    expect(stripeMocks.webhookCreate).not.toHaveBeenCalled();
    expect(store.row!.configuration.publishable_key).toBe('pk_old');
  });

  it('blocks initial setup and replacement when restricted core writes are unverified', async () => {
    store.row = null;
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_deferred' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('checkout_session_write');
    expect(result.error).toContain('customer_write');
    expect(result.error).toContain('unverified');
    expect(store.row).toBeNull();
    expect(secretMocks.set).not.toHaveBeenCalled();
    expect(stripeMocks.webhookCreate).not.toHaveBeenCalled();
    store.row = { config_id: 'cfg-1', tenant: 'tenant-1', provider_type: 'stripe', is_enabled: true, configuration: { publishable_key: 'pk_old' }, settings: { ...customised } };
    vaultValues.set('tenant-1|stripe_payment_secret_key', 'rk_test_stored');
    const tested = await (testStripeConnectionAction as any)();
    for (const permissionId of ['customer_write', 'checkout_session_write']) {
      expect(tested.data.permissions[permissionId]).toBe('unchecked');
    }
    // Not verified is reported, not failed: Test Connection changes nothing.
    expect(tested.success).toBe(true);
    expect(tested.data.activation.requiresConfirmation.map((finding: any) => finding.permissionId)).toEqual(expect.arrayContaining(['checkout_session_write', 'customer_write']));
    expect(tested.data.status).toContain('Not verified');
    expect(stripeMocks.checkoutSessionExpire).not.toHaveBeenCalled();
  });

  it('allows endpoint setup to verify webhook_write after core writes are verified', async () => {
    const manifest = (await import('../../../lib/payments/stripePermissionManifest')).STRIPE_PERMISSION_MANIFEST;
    const coreWrites = manifest.filter(({ id }) => id === 'checkout_session_write' || id === 'customer_write');
    const originalProbes = coreWrites.map(({ probe }) => probe);
    try {
      coreWrites.forEach((permission, index) => {
        (permission as any).probe = { kind: 'list', operation: index === 0 ? 'checkout.sessions.list' : 'customers.list' };
      });
      store.row = null;
      const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_coreverified' });
      expect(result.success).toBe(true);
      expect(result.data.webhookConfigured).toBe(true);
      expect(store.row!.is_enabled).toBe(true);
      expect(stripeMocks.webhookCreate).toHaveBeenCalledOnce();
    } finally {
      coreWrites.forEach((permission, index) => { (permission as any).probe = originalProbes[index]; });
    }
  });

  it('keeps the prior connection when actual webhook setup denies write after core verification', async () => {
    const manifest = (await import('../../../lib/payments/stripePermissionManifest')).STRIPE_PERMISSION_MANIFEST;
    const coreWrites = manifest.filter(({ id }) => id === 'checkout_session_write' || id === 'customer_write');
    const originalProbes = coreWrites.map(({ probe }) => probe);
    const prior = structuredClone(store.row);
    try {
      coreWrites.forEach((permission, index) => {
        (permission as any).probe = { kind: 'list', operation: index === 0 ? 'checkout.sessions.list' : 'customers.list' };
      });
      stripeMocks.webhookUpdate.mockRejectedValueOnce({ type: 'StripePermissionError', statusCode: 403 });
      store.row!.webhook_secret_vault_path = 'tenant/tenant-1/stripe_payment_webhook_secret';
      const priorWithSecret = structuredClone(store.row);
      const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_webhookdenied' });
      expect(result.success).toBe(false);
      expect(result.error).toContain('webhook_write');
      expect(store.row).toEqual(priorWithSecret);
      expect(secretMocks.set).not.toHaveBeenCalled();
      expect(vaultValues.get('tenant-1|stripe_payment_secret_key')).toBe('sk_test_stored');
    } finally {
      coreWrites.forEach((permission, index) => { (permission as any).probe = originalProbes[index]; });
      store.row = prior;
    }
  });

  it('preserves an existing connection when restricted core writes are unverified', async () => {
    const prior = structuredClone(store.row);
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_replacementunverified' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('checkout_session_write');
    expect(result.error).toContain('customer_write');
    expect(store.row).toEqual(prior);
    expect(secretMocks.set).not.toHaveBeenCalled();
    expect(stripeMocks.webhookUpdate).not.toHaveBeenCalled();
  });

  it('keeps the original credential usable after a standard-key replacement is denied at webhook update', async () => {
    const priorRow = structuredClone(store.row);
    stripeMocks.webhookUpdate.mockRejectedValueOnce({ type: 'StripePermissionError', statusCode: 403 });
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'sk_test_denied' });
    expect(result.error).toContain('webhook_write');
    expect(store.row).toEqual(priorRow);
    expect(vaultValues.get('tenant-1|stripe_payment_secret_key')).toBe('sk_test_stored');
    expect(vaultValues.get('tenant-1|stripe_payment_webhook_secret')).toBe('whsec_test_stored');
    expect((await (testStripeConnectionAction as any)()).success).toBe(true);
  });

  it('translates first-use denials at the customer and off-session payment write operations', async () => {
    const { withStripePermissionErrors } = await import('../../../lib/payments/stripePermissionManifest');
    const denied = vi.fn().mockRejectedValue({ type: 'StripePermissionError', statusCode: 403 });
    const client = withStripePermissionErrors({ customers: { create: denied, update: denied }, paymentIntents: { create: denied } });
    await expect(client.customers.create()).rejects.toThrow('customer_write');
    await expect(client.customers.update()).rejects.toThrow('customer_write');
    await expect(client.paymentIntents.create()).rejects.toThrow('payment_intent_write');
  });

  it('returns per-capability results from Test Connection when required permission is denied', async () => {
    stripeMocks.customerList.mockRejectedValue({ type: 'StripePermissionError', statusCode: 403, message: 'Permission denied.' });
    const result = await (testStripeConnectionAction as any)();
    expect(secretMocks.get).toHaveBeenCalledWith('tenant-1', 'stripe_payment_secret_key');
    expect(result.success).toBe(false);
    expect(result.data.capabilities).toContainEqual(expect.objectContaining({ capability: 'core-payments', status: 'denied', missingPermissions: expect.arrayContaining(['customer_read']) }));
    expect(result.data.permissions.customer_read).toBe('denied');
  });

  it('blocks a refused optional-capability permission and keeps the previous key', async () => {
    stripeMocks.setupIntentList.mockRejectedValue({ type: 'StripePermissionError', statusCode: 403, message: 'Permission denied.' });
    const prior = structuredClone(store.row);
    const result = await (connectStripeAction as any)(credentials);
    expect(result.success).toBe(false);
    expect(result.error).toContain('setup_intent_read');
    expect(result.data.activation.blocking).toContainEqual(expect.objectContaining({ permissionId: 'setup_intent_read', outcome: 'refused' }));
    expect(store.row).toEqual(prior);
    expect(vaultValues.get('tenant-1|stripe_payment_secret_key')).toBe('sk_test_stored');
    expect(secretMocks.set).not.toHaveBeenCalled();
    for (const mutation of [stripeMocks.webhookCreate, stripeMocks.webhookUpdate, stripeMocks.webhookDelete]) expect(mutation).not.toHaveBeenCalled();
  });

  it('reports payment_intent_write unchecked in Test Connection without creating a PaymentIntent', async () => {
    vaultValues.set('tenant-1|stripe_payment_secret_key', 'rk_test_stored');
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_piunverified' });
    expect(result.success).toBe(false);
    const tested = await (testStripeConnectionAction as any)();
    expect(tested.data.status).toContain('Off-session auto-pay is unverified');
    expect(tested.data.permissions.payment_intent_write).toBe('unchecked');
    expect(tested.data.capabilities.find((item: any) => item.capability === 'saved-cards-auto-pay').uncheckedPermissions).toContain('payment_intent_write');
    expect(stripeMocks.paymentIntentCreate).not.toHaveBeenCalled();
  });

  it.each(['failUpdate', 'failCommit'] as const)('keeps the old key active after %s', async (failure) => {
    const priorRow = { ...store.row!, configuration: { ...store.row!.configuration }, settings: { ...store.row!.settings } };
    dbMocks[failure] = true;
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'sk_test_replacement' });
    expect(result.success).toBe(false);
    expect(secretMocks.set).toHaveBeenCalledWith('tenant-1', 'stripe_payment_secret_key_alternate', 'sk_test_replacement');
    expect(vaultValues.get('tenant-1|stripe_payment_secret_key')).toBe('sk_test_stored');
    expect(vaultValues.has('tenant-1|stripe_payment_secret_key_alternate')).toBe(false);
    expect(store.row).toEqual(priorRow);
  });

  it('serializes overlapping replacements so a failed request cannot roll back a later success', async () => {
    let updateStarted!: () => void;
    let releaseFailedUpdate!: () => void;
    const started = new Promise<void>((resolve) => { updateStarted = resolve; });
    const hold = new Promise<void>((resolve) => { releaseFailedUpdate = resolve; });
    let firstUpdate = true;
    dbMocks.updateHandler = async () => {
      if (!firstUpdate) return;
      firstUpdate = false;
      updateStarted();
      await hold;
      throw new Error('first database update failed');
    };

    const failedRotation = (connectStripeAction as any)({ ...credentials, secretKey: 'sk_test_rotationa' });
    await started;
    const successfulRotation = (connectStripeAction as any)({ ...credentials, secretKey: 'sk_test_rotationb' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(vaultValues.get('tenant-1|stripe_payment_secret_key')).toBe('sk_test_stored');
    releaseFailedUpdate();

    const [failed, succeeded] = await Promise.all([failedRotation, successfulRotation]);
    expect(failed.success).toBe(false);
    expect(succeeded.success).toBe(true);
    expect(store.row!.credentials_vault_path).toBe('tenant/tenant-1/stripe_payment_secret_key_alternate');
    expect(vaultValues.get('tenant-1|stripe_payment_secret_key_alternate')).toBe('sk_test_rotationb');
    expect(vaultValues.has('tenant-1|stripe_payment_secret_key')).toBe(false);
    secretMocks.get.mockClear();
    const test = await (testStripeConnectionAction as any)();
    expect(test.success).toBe(true);
    expect(test.data.permissions.webhook_write).toBe('granted');
    expect(secretMocks.get).toHaveBeenCalledWith('tenant-1', 'stripe_payment_secret_key_alternate');
    expect((await (connectStripeAction as any)(credentials)).success).toBe(true);
    expect(store.row!.credentials_vault_path).toBe('tenant/tenant-1/stripe_payment_secret_key');
    expect(vaultValues.has('tenant-1|stripe_payment_secret_key_alternate')).toBe(false);
  });

  it('preserves standard-key partial success when a non-permission webhook setup error occurs initially', async () => {
    store.row = null;
    stripeMocks.webhookCreate.mockRejectedValue(new Error('stripe unavailable'));
    const result = await (connectStripeAction as any)(credentials);
    expect(result.success).toBe(true);
    expect(result.data.webhookConfigured).toBe(false);
    expect(store.row!.is_enabled).toBe(true);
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

  it.each([
    ['webhook_read', stripeMocks.webhookList],
    ['checkout_session_read', stripeMocks.checkoutSessionList],
    ['customer_read', stripeMocks.customerList],
    ['payment_intent_read', stripeMocks.paymentIntentList],
    ['charge_read', stripeMocks.chargeList],
  ])('blocks Connect and Test Connection when required probe %s fails transiently', async (permissionId, probe) => {
    probe.mockRejectedValue(new Error('temporary Stripe gateway timeout'));
    store.row = null;
    const connect = await (connectStripeAction as any)({ ...credentials, secretKey: `rk_test_transient${permissionId.replaceAll("_", "")}` });
    expect(connect.success).toBe(false);
    expect(connect.error).toContain('Could not verify');
    expect(connect.error).toContain(permissionId);
    expect(store.row).toBeNull();
    expect(secretMocks.set).not.toHaveBeenCalled();

    store.row = { config_id: 'cfg-1', tenant: 'tenant-1', provider_type: 'stripe', is_enabled: true, configuration: { webhook_endpoint_id: 'we_old' }, settings: { ...customised } };
    vaultValues.set('tenant-1|stripe_payment_secret_key', 'rk_test_stored');
    const test = await (testStripeConnectionAction as any)();
    expect(test.success).toBe(false);
    expect(test.error).toContain('Could not verify');
    expect(test.error).toContain(permissionId);
  });

  it('reports unverified webhook_write when endpoint listing works, without changing endpoints', async () => {
    vaultValues.set('tenant-1|stripe_payment_secret_key', 'rk_test_stored');
    stripeMocks.webhookList.mockResolvedValue({ data: [{ id: 'we_untouched', url: 'https://stripe.example/we_untouched' }] });
    const result = await (testStripeConnectionAction as any)();
    expect(result.success).toBe(true);
    expect(result.data.status).toContain('webhook_write');
    expect(result.data.status).toContain('Not verified');
    expect(result.data.activation.requiresConfirmation.map((finding: any) => finding.permissionId)).toContain('webhook_write');
    expect(result.data.permissions.webhook_write).toBe('unchecked');
    expect(result.data.permissions.customer_write).toBe('unchecked');
    expect(stripeMocks.webhookCreate).not.toHaveBeenCalled();
    expect(stripeMocks.webhookUpdate).not.toHaveBeenCalled();
    expect(stripeMocks.webhookDelete).not.toHaveBeenCalled();
  });

  it('reports the named permission when Stripe names one different from the associated probe', async () => {
    stripeMocks.customerList.mockRejectedValue({ type: 'StripePermissionError', statusCode: 403, message: 'Denied: webhook_write is required.' });
    const result = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_namedpermission' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('webhook_write');
    expect(result.error).toContain('webhooks');
  });

  it('keeps an explicit Checkout denial and does not send a missing-resource write probe', async () => {
    stripeMocks.webhookList.mockRejectedValue({ type: 'StripePermissionError', statusCode: 403, message: 'checkout_session_write denied' });
    store.row!.webhook_secret_vault_path = 'tenant/tenant-1/stripe_payment_webhook_secret';
    const prior = structuredClone(store.row);
    const connect = await (connectStripeAction as any)({ ...credentials, secretKey: 'rk_test_laterresource' });
    expect(connect.success).toBe(false);
    expect(connect.error).toContain('checkout_session_write');
    expect(connect.error).toContain('core-payments');
    expect(store.row).toEqual(prior);
    expect(vaultValues.get("tenant-1|stripe_payment_secret_key")).toBe("sk_test_stored");
    expect(vaultValues.get("tenant-1|stripe_payment_webhook_secret")).toBe("whsec_test_stored");
    expect(stripeMocks.webhookUpdate).not.toHaveBeenCalled();
    expect(stripeMocks.webhookDelete).not.toHaveBeenCalled();
    expect(stripeMocks.checkoutSessionExpire).not.toHaveBeenCalled();
    const test = await (testStripeConnectionAction as any)();
    expect(test.success).toBe(false);
    expect(test.error).toContain('checkout_session_write');
  });

  it('does not delete the endpoint or secret when Disconnect commit fails', async () => {
    dbMocks.failCommit = true;
    const result = await (disconnectStripeAction as any)();
    expect(result.success).toBe(false);
    expect(store.row!.is_enabled).toBe(true);
    expect(store.row!.configuration.webhook_endpoint_id).toBe('we_old');
    expect(vaultValues.get('tenant-1|stripe_payment_webhook_secret')).toBe('whsec_test_stored');
    expect(stripeMocks.webhookDelete).not.toHaveBeenCalled();
  });
});
