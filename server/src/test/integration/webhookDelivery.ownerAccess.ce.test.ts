/** Community Edition: the seam's stub refuses every MCP owner, and tenant webhooks never reach it. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  webhook: null as Record<string, unknown> | null,
  send: vi.fn(),
  recordDelivery: vi.fn(),
  updateStats: vi.fn(),
  autoDisable: vi.fn(),
  tryConsumeAtomic: vi.fn(async () => ({ allowed: true })),
}));

vi.mock('@/lib/webhooks/deliveryReceipt', () => ({
  withWebhookDeliveryReceipt: async (_db: unknown, _job: unknown, deliver: () => Promise<unknown>) => deliver(),
}));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => ({}) }));
vi.mock('@alga-psa/core/rateLimit', () => ({ TokenBucketRateLimiter: { getInstance: () => ({ tryConsumeAtomic: state.tryConsumeAtomic }) } }));
vi.mock('@/lib/webhooks/autoDisable', () => ({ maybeAutoDisable: state.autoDisable }));
vi.mock('@/lib/webhooks/transport', () => ({ sendWithValidatedRedirects: state.send }));
vi.mock('@/lib/webhooks/webhookModel', () => ({
  webhookModel: {
    getById: async () => state.webhook,
    getSigningSecret: async () => 'secret',
    recordDelivery: state.recordDelivery,
    updateStats: state.updateStats,
  },
}));

import { processWebhookDeliveryJob } from '@/lib/webhooks/processWebhookDeliveryJob';

const job = {
  webhookId: 'webhook-1',
  eventId: 'event-1',
  eventType: 'ticket.created',
  occurredAt: '2026-12-21T00:00:00.000Z',
  tenantId: 'tenant-a',
  payload: { ticket_id: 'ticket-1' },
  attempt: 1,
  deliverAt: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  state.send.mockResolvedValue({ ok: true, status: 200, headers: {}, text: '' });
  state.updateStats.mockResolvedValue(null);
  state.webhook = {
    tenant: 'tenant-a', webhookId: 'webhook-1', url: 'https://customer.example.org/hook', method: 'POST', verifySsl: true, isActive: true,
  };
});

describe('owner access without the Enterprise implementation', () => {
  it('skips an MCP-owned row before the rate limit, the secrets and the counters', async () => {
    Object.assign(state.webhook!, {
      ownerKind: 'mcp_user', ownerUserId: 'user-1', ownerConnectionId: 'grant-1', deliveryProfile: 'mcp_events',
    });
    await expect(processWebhookDeliveryJob(job)).resolves.toEqual({ outcome: 'skipped', reason: 'edition_unavailable' });
    expect(state.recordDelivery).toHaveBeenCalledTimes(1);
    expect(state.recordDelivery.mock.calls[0]![0]).toMatchObject({ status: 'skipped_access', errorMessage: 'edition_unavailable' });
    for (const untouched of [state.send, state.tryConsumeAtomic, state.updateStats, state.autoDisable]) {
      expect(untouched).not.toHaveBeenCalled();
    }
  });

  it.each([undefined, 'tenant'])('delivers a tenant webhook as before (owner_kind %s)', async (ownerKind) => {
    Object.assign(state.webhook!, { ownerKind });
    await expect(processWebhookDeliveryJob(job)).resolves.toEqual({ outcome: 'delivered' });
    expect(state.recordDelivery.mock.calls[0]![0]).toMatchObject({ status: 'delivered' });
    expect(state.updateStats).toHaveBeenCalledTimes(1);
  });
});
