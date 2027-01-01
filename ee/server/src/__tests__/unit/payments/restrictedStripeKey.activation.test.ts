/**
 * Restricted Stripe keys (rk_) activate through one decision, decideStripeActivation:
 * a refused permission blocks whatever its capability, an unverified required write
 * needs the administrator's confirmation (enforced on the server), and nothing is
 * staged at Stripe or in the vault unless the connection can be published.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  refused: new Set<string>(),
  broken: new Set<string>(),
  vault: new Map<string, string>(),
  row: null as Record<string, any> | null,
  wording: null as null | ((operationPermission: string) => string),
  createEndpoint: vi.fn(),
  constructed: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  hasPermission: vi.fn(async () => true),
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    setTenantSecret: vi.fn(async (_t: string, name: string, value: string) => { hoisted.vault.set(name, value); }),
    getTenantSecret: vi.fn(async (_t: string, name: string) => hoisted.vault.get(name)),
    deleteTenantSecret: vi.fn(async (_t: string, name: string) => { hoisted.vault.delete(name); }),
  })),
}));

const denial = (permissionId: string) => Object.assign(new Error(hoisted.wording?.(permissionId) ?? `The provided key does not have the required permissions. Missing: ${permissionId}`), {
  type: 'StripePermissionError', code: 'permission_error',
});
const probe = (operation: string, permissionId: string) => async () => {
  if (hoisted.refused.has(permissionId)) throw denial(permissionId);
  if (hoisted.broken.has(permissionId)) throw new Error(`network trouble on ${operation}`);
  return { data: [] };
};

vi.mock('stripe', async (importOriginal: () => Promise<typeof import('stripe')>) => {
  const actual = await importOriginal();
  const StripeMock = Object.assign(vi.fn().mockImplementation(function (key: string) {
    hoisted.constructed(key);
    return {
      accounts: { retrieve: async () => ({ id: 'acct_tenant' }) },
      checkout: { sessions: { list: probe('checkout.sessions.list', 'checkout_session_read') } },
      customers: { list: probe('customers.list', 'customer_read') },
      paymentIntents: { list: probe('paymentIntents.list', 'payment_intent_read') },
      paymentMethods: { list: probe('paymentMethods.list', 'payment_method_read') },
      setupIntents: { list: probe('setupIntents.list', 'setup_intent_read') },
      charges: { list: probe('charges.list', 'charge_read') },
      webhookEndpoints: {
        list: probe('webhookEndpoints.list', 'webhook_read'),
        create: async (params: unknown) => {
          hoisted.createEndpoint(params);
          if (hoisted.refused.has('webhook_write')) throw denial('webhook_write');
          return { id: 'we_1', secret: 'whsec_1' };
        },
        del: async () => ({ deleted: true }),
      },
    };
  }), { webhooks: actual.default.webhooks });
  return { default: StripeMock };
});

const knex: any = { fn: { now: () => 'NOW' }, raw: (sql: string) => sql, transaction: async (fn: any) => fn(knex) };
vi.mock('@/lib/db', () => ({ createTenantKnex: vi.fn(async () => ({ knex, tenant: 'tenant-1' })) }));
vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(async () => knex),
  tenantDb: vi.fn(() => ({
    table: () => ({
      where() { return this; },
      forUpdate() { return this; },
      first: async () => (hoisted.row ? structuredClone(hoisted.row) : undefined),
      update: async (patch: Record<string, any>) => { hoisted.row = { ...hoisted.row, ...patch }; return 1; },
      insert: async (row: Record<string, any>) => { hoisted.row = { config_id: 'cfg-1', ...row }; },
    }),
  })),
}));

import { connectStripeAction, testStripeConnectionAction } from '../../../lib/actions/payment-actions';

const rk = { secretKey: 'rk_test_abc123', publishableKey: 'pk_test_abc123' };

describe('restricted Stripe key activation', () => {
  beforeEach(() => {
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform');
    vi.stubEnv('STRIPE_WEBHOOK_BASE_URL', 'https://app.example.com');
    hoisted.refused.clear();
    hoisted.wording = null;
    hoisted.broken.clear();
    hoisted.vault.clear();
    hoisted.row = null;
    hoisted.createEndpoint.mockClear();
    hoisted.constructed.mockClear();
  });

  it('rejects malformed keys before any Stripe call', async () => {
    const result = await connectStripeAction({ secretKey: 'pk_test_nope', publishableKey: 'pk_test_abc123' });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('rk_live_') });
    expect(hoisted.constructed).not.toHaveBeenCalled();
  });

  it('does not activate unverified writes without confirmation, and stages nothing', async () => {
    const result = await connectStripeAction(rk);
    expect(result).toMatchObject({ success: false, code: 'stripe-payment/key-permissions', data: { activation: { status: 'confirm' } } });
    expect(hoisted.createEndpoint).not.toHaveBeenCalled();
    expect(hoisted.vault.size).toBe(0);
    expect(hoisted.row).toBeNull();
  });

  it('activates once the administrator confirms, listing the unverified writes', async () => {
    const result = await connectStripeAction({ ...rk, confirmUnverifiedWrites: true });
    expect(result).toMatchObject({ success: true, data: { webhookConfigured: true, activation: { status: 'confirm', replacing: false } } });
    expect(result.data!.activation.requiresConfirmation.map(({ permissionId }) => permissionId)).toContain('customer_write');
    expect(hoisted.row).toMatchObject({ is_enabled: true });
  });

  it('counts only a literal true as confirmation', async () => {
    const result = await connectStripeAction({ ...rk, confirmUnverifiedWrites: 'true' as unknown as boolean });
    expect(result.success).toBe(false);
    expect(hoisted.row).toBeNull();
  });

  it('blocks a refused required permission even when confirmed', async () => {
    hoisted.refused.add('customer_read');
    const result = await connectStripeAction({ ...rk, confirmUnverifiedWrites: true });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('customer_read') });
    expect(hoisted.createEndpoint).not.toHaveBeenCalled();
    expect(hoisted.row).toBeNull();
  });

  it('blocks a refused optional-capability permission even when confirmed', async () => {
    hoisted.refused.add('setup_intent_read');
    const result = await connectStripeAction({ ...rk, confirmUnverifiedWrites: true });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('setup_intent_read') });
    expect(hoisted.row).toBeNull();
  });

  it.each([
    ['enabling', (id: string) => `Enabling one of the following permissions ('${id}') would allow this request to continue.`],
    ['having', (id: string) => `Having the 'rak_${id}' permission would allow this request to continue.`],
  ])('blocks and changes nothing when an optional read is refused with the "%s" wording', async (_name, wording) => {
    hoisted.wording = wording;
    hoisted.refused.add('setup_intent_read');
    const result = await connectStripeAction({ ...rk, confirmUnverifiedWrites: true });
    expect(result).toMatchObject({ success: false, code: 'stripe-payment/key-permissions', error: expect.stringContaining('setup_intent_read') });
    expect(hoisted.createEndpoint).not.toHaveBeenCalled();
    expect(hoisted.vault.size).toBe(0);
    expect(hoisted.row).toBeNull();
  });

  it('blocks an inconclusive required read even when confirmed', async () => {
    hoisted.broken.add('charge_read');
    const result = await connectStripeAction({ ...rk, confirmUnverifiedWrites: true });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('charge_read') });
    expect(hoisted.row).toBeNull();
  });

  it('names webhook_write and saves nothing when the endpoint write is refused', async () => {
    hoisted.refused.add('webhook_write');
    const result = await connectStripeAction({ ...rk, confirmUnverifiedWrites: true });
    expect(result).toMatchObject({ success: false, code: 'stripe-payment/key-permissions', error: expect.stringContaining('webhook_write') });
    expect(hoisted.row).toBeNull();
    expect(hoisted.vault.size).toBe(0);
  });

  it('decides Test Connection with the same function', async () => {
    hoisted.row = { config_id: 'cfg-1', tenant: 'tenant-1', provider_type: 'stripe', is_enabled: true,
      credentials_vault_path: 'tenant/tenant-1/k', configuration: { publishable_key: 'pk_test_abc123', stripe_secret_key_name: 'k' } };
    hoisted.vault.set('k', rk.secretKey);
    const passing = await testStripeConnectionAction();
    expect(passing).toMatchObject({ success: true, data: { status: expect.stringContaining('Not verified'), activation: { status: 'confirm' } } });
    hoisted.refused.add('charge_read');
    const failing = await testStripeConnectionAction();
    expect(failing).toMatchObject({ success: false, error: expect.stringContaining('charge_read'), data: { status: 'Permission check failed' } });
  });
});
