import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Payment setup needs billing rights: a refusal must happen before Stripe, secrets or the database. */
const mocks = vi.hoisted(() => {
  const state = { row: undefined as any };
  const writes = vi.fn();
  const query: any = {
    where: () => query,
    forUpdate: () => query,
    first: vi.fn(async () => state.row && structuredClone(state.row)),
    update: vi.fn(async (patch: any) => { writes('update', patch); return 1; }),
    insert: vi.fn(async (row: any) => { writes('insert', row); return 1; }),
  };
  const knex: any = { fn: { now: () => 'now' }, raw: (sql: string) => sql, transaction: vi.fn(async (work: any) => work(knex)) };
  return {
    state, writes, query, knex,
    hasPermission: vi.fn(),
    tenantDb: vi.fn(() => ({ table: () => query })),
    secrets: { getTenantSecret: vi.fn(async () => 'sk_test_tenant'), setTenantSecret: vi.fn(), deleteTenantSecret: vi.fn(async () => {}), getAppSecret: vi.fn() },
    // Connect probes the key's read permissions; a standard key skips the write probes.
    createStripeClient: vi.fn(() => ({
      accounts: { retrieve: async () => ({ id: 'acct_tenant' }) },
      checkout: { sessions: { list: async () => ({ data: [] }) } },
      customers: { list: async () => ({ data: [] }) },
      paymentIntents: { list: async () => ({ data: [] }) },
      paymentMethods: { list: async () => ({ data: [] }) },
      setupIntents: { list: async () => ({ data: [] }) },
      charges: { list: async () => ({ data: [] }) },
      webhookEndpoints: { list: async () => ({ data: [] }) },
    })),
    webhooks: {
      STRIPE_WEBHOOK_EVENTS: [], reconcileStripeWebhookEvents: vi.fn(), bindLegacyStripeWebhookConfig: vi.fn(async () => {}),
      stageStripeWebhook: vi.fn(async () => ({ path: 'tenant/t1/whsec', configuration: {}, discard: vi.fn() })),
      listTenantStripeWebhookEndpointIds: vi.fn(async () => []), deleteStripeWebhookEndpoint: vi.fn(),
      verifyStripeWebhookConfig: vi.fn(async () => ({ stripe: {} })),
    },
  };
});

vi.mock('@alga-psa/auth', () => ({
  hasPermission: mocks.hasPermission,
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u1' }, { tenant: 't1' }, ...args),
}));
vi.mock('@/lib/db', () => ({ createTenantKnex: vi.fn(async () => ({ knex: mocks.knex, tenant: 't1' })) }));
vi.mock('@alga-psa/db', () => ({ tenantDb: mocks.tenantDb }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: vi.fn(async () => mocks.secrets) }));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../lib/payments/stripeClient', () => ({ createStripeClient: mocks.createStripeClient }));
vi.mock('../../../lib/payments/stripeWebhookEvents', async (importOriginal) => ({ ...await importOriginal(), ...mocks.webhooks }));

import {
  connectStripeAction, disconnectStripeAction, retryStripeWebhookConfigurationAction,
  saveStripeWebhookSecretAction, updatePaymentSettingsAction,
} from '../../../lib/actions/payment-actions';

const row = { config_id: 'cfg', is_enabled: true, settings: {}, configuration: { publishable_key: 'pk_test' } };
const actions: Array<[string, () => Promise<any>, () => void]> = [
  ['connect', () => connectStripeAction({ secretKey: 'sk_test_tenant', publishableKey: 'pk_test_tenant' }),
    () => { expect(mocks.secrets.setTenantSecret).toHaveBeenCalled(); expect(mocks.writes).toHaveBeenCalled(); }],
  ['disconnect', () => disconnectStripeAction(),
    () => expect(mocks.writes).toHaveBeenCalledWith('update', expect.objectContaining({ is_enabled: false }))],
  ['update settings', () => updatePaymentSettingsAction({ paymentLinksInEmails: false }),
    () => expect(mocks.writes).toHaveBeenCalledWith('update', expect.objectContaining({ settings: expect.objectContaining({ paymentLinksInEmails: false }) }))],
  ['save webhook secret', () => saveStripeWebhookSecretAction('whsec_manual'),
    () => expect(mocks.secrets.setTenantSecret).toHaveBeenCalledWith('t1', expect.stringContaining('webhook'), 'whsec_manual')],
  ['retry webhook', () => retryStripeWebhookConfigurationAction(),
    () => expect(mocks.webhooks.stageStripeWebhook).toHaveBeenCalled()],
];

describe.each(actions)('payment setup permission: %s', (_name, invoke, expectDone) => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform');
    vi.stubEnv('NEXTAUTH_URL', 'https://psa.example.test');
    mocks.state.row = structuredClone(row);
  });

  it('refuses without billing:update, before anything is called or written', async () => {
    mocks.hasPermission.mockResolvedValue(false);

    expect(await invoke()).toMatchObject({ success: false, code: 'stripe-payment/permission-denied',
      error: expect.stringMatching(/^Permission denied: Cannot /) });

    expect(mocks.hasPermission).toHaveBeenCalledWith({ user_id: 'u1' }, 'billing', 'update', mocks.knex);
    for (const fn of [mocks.createStripeClient, mocks.tenantDb, mocks.knex.transaction, mocks.writes,
      ...Object.values(mocks.secrets), ...Object.values(mocks.webhooks).filter((value) => typeof value === 'function')]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it('proceeds with billing:update', async () => {
    mocks.hasPermission.mockResolvedValue(true);
    expect(await invoke()).toMatchObject({ success: true });
    expectDone();
  });
});
