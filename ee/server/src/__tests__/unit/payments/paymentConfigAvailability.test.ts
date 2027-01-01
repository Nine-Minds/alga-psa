import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  first: vi.fn(),
  where: vi.fn(),
  table: vi.fn(),
  tenantDb: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: Function) => () => action({}, { tenant: 'tenant-1' }),
}));
vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: {} }) }));
vi.mock('@alga-psa/db', () => ({ tenantDb: mocks.tenantDb }));
vi.mock('@alga-psa/core/logger', () => ({ default: { error: mocks.logError } }));
vi.mock('../../../lib/payments/stripeWebhookEvents', () => ({
  getStripeBaseUrl: () => 'https://billing.example',
  stripeWebhookUrls: () => ({ tenantUrl: 'https://billing.example/webhook' }),
  STRIPE_WEBHOOK_EVENTS: [],
}));

import { getPaymentConfigAction } from '../../../lib/actions/payment-actions';

describe('Stripe payment configuration display', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.tenantDb.mockReturnValue({ table: mocks.table });
    mocks.table.mockReturnValue({ where: mocks.where });
    mocks.where.mockReturnValue({ first: mocks.first });
  });

  it('shows a disconnected configuration when there is no Stripe row or the relation is missing', async () => {
    await expect(getPaymentConfigAction()).resolves.toEqual({ success: true, data: null });
    mocks.first.mockRejectedValue(Object.assign(new Error('relation "payment_provider_configs" does not exist'), { code: '42P01' }));

    await expect(getPaymentConfigAction()).resolves.toEqual({ success: true, data: null });
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it('keeps disabled configurations visible to settings controls', async () => {
    mocks.first.mockResolvedValue({ provider_type: 'stripe', is_enabled: false, configuration: {} });

    await expect(getPaymentConfigAction()).resolves.toMatchObject({
      success: true, data: { provider_type: 'stripe', is_enabled: false },
    });
  });

  it('logs and returns a safe failure when an unrelated relation is missing', async () => {
    const error = Object.assign(new Error('relation "other_table" does not exist'), { code: '42P01' });
    mocks.first.mockRejectedValue(error);

    await expect(getPaymentConfigAction()).resolves.toEqual({ success: false, error: 'Failed to get payment configuration' });
    expect(mocks.logError).toHaveBeenCalledWith(expect.any(String), { error });
  });
});
