import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  suspended: vi.fn(),
  held: vi.fn(),
  receipt: vi.fn(async (_db: unknown, _job: unknown, deliver: () => Promise<unknown>) => deliver()),
  request: vi.fn(),
  getById: vi.fn(),
  recordDelivery: vi.fn(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  isTenantSuspended: mocks.suspended,
  createTenantKnex: async () => ({ knex: {}, tenant: 'tenant-a' }),
}));
vi.mock('@alga-psa/jobs/lib/migrations/tenantHold', () => ({ isHeldForTenantImport: mocks.held }));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) => (...args: unknown[]) => action({ user_id: 'user-1', tenant: 'tenant-a', roles: [{ role_name: 'Admin', msp: true }] }, { tenant: 'tenant-a' }, ...args),
}));
vi.mock('@alga-psa/auth/actions', () => ({ getUserRoles: async () => [{ role_name: 'Admin', msp: true }] }));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => ({}) }));
vi.mock('@/lib/webhooks/deliveryReceipt', () => ({ withWebhookDeliveryReceipt: mocks.receipt }));
vi.mock('@/lib/webhooks/delivery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webhooks/delivery')>()),
  performWebhookDeliveryRequest: mocks.request,
}));
vi.mock('@/lib/webhooks/webhookModel', () => ({
  webhookModel: { getById: mocks.getById, getSigningSecret: vi.fn(), recordDelivery: mocks.recordDelivery, updateStats: vi.fn() },
}));

import { processWebhookDeliveryJob } from '@/lib/webhooks/processWebhookDeliveryJob';
import { sendWebhookTest } from '@/lib/actions/webhookActions';

const job = {
  webhookId: 'webhook-1', eventId: 'event-1', eventType: 'ticket.assigned', occurredAt: '2026-05-06T15:00:00.000Z',
  tenantId: 'tenant-a', payload: { ticket_id: 'ticket-1' }, attempt: 1, deliverAt: 0,
} as never;

describe('outbound webhooks of a tenant on hold', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.suspended.mockResolvedValue(true);
    mocks.held.mockResolvedValue(true);
    mocks.getById.mockResolvedValue(null);
  });

  it('drops the delivery for good: no request, no receipt, no retry', async () => {
    await expect(processWebhookDeliveryJob(job)).resolves.toMatchObject({ outcome: 'abandoned' });
    expect(mocks.suspended).toHaveBeenCalledWith(expect.anything(), 'tenant-a');
    expect(mocks.receipt).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.recordDelivery).not.toHaveBeenCalled();
  });

  it('delivers again once the hold is over', async () => {
    mocks.suspended.mockResolvedValue(false);
    await processWebhookDeliveryJob(job);
    expect(mocks.receipt).toHaveBeenCalledOnce();
  });

  it('refuses the test button and says why', async () => {
    await expect(sendWebhookTest('webhook-1')).resolves.toMatchObject({ messageKey: 'msp/profile:errors.webhooks.tenantImportActive' });
    expect(mocks.request).not.toHaveBeenCalled();

    mocks.held.mockResolvedValue(false);
    await expect(sendWebhookTest('webhook-1')).resolves.toMatchObject({ messageKey: 'msp/profile:errors.webhooks.notFound' });
  });
});
