import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  webhook: null as Record<string, unknown> | null,
  send: vi.fn(),
  recordDelivery: vi.fn(async () => undefined),
}));

vi.mock('@/lib/db/db', () => ({ getConnection: async () => ({}) }));
vi.mock('../deliveryReceipt', () => ({
  withWebhookDeliveryReceipt: async (_db: unknown, _job: unknown, deliver: () => Promise<unknown>) => deliver(),
}));
vi.mock('@alga-psa/core/rateLimit', () => ({
  TokenBucketRateLimiter: { getInstance: () => ({ tryConsumeAtomic: async () => ({ allowed: true }) }) },
}));
vi.mock('../autoDisable', () => ({ maybeAutoDisable: vi.fn(async () => undefined) }));
vi.mock('../transport', () => ({ sendWithValidatedRedirects: state.send }));
vi.mock('../webhookModel', () => ({
  webhookModel: {
    getById: async () => state.webhook,
    getSigningSecret: async () => 'shh',
    recordDelivery: state.recordDelivery,
    updateStats: async () => null,
  },
}));

import { processWebhookDeliveryJob } from '../processWebhookDeliveryJob';

const job = {
  webhookId: 'webhook-1',
  eventId: 'event-1',
  eventType: 'ticket.assigned',
  occurredAt: '2026-05-06T15:00:00.000Z',
  tenantId: 'tenant-a',
  payload: { ticket_id: 'ticket-1', title: 'Zażółć "gęślą"', tags: ['a', 'b'], nested: { n: null } },
  attempt: 2,
  deliverAt: 0,
};

// Pins what customers receive today; a refactor must not touch these literals.
const EXPECTED_BODY =
  '{"event_id":"event-1","event_type":"ticket.assigned","occurred_at":"2026-05-06T15:00:00.000Z",'
  + '"tenant_id":"tenant-a","data":{"ticket_id":"ticket-1","title":"Zażółć \\"gęślą\\"","tags":["a","b"],"nested":{"n":null}}}';
const NOW_SECONDS = 1_780_000_000;

describe('alga delivery profile wire snapshot', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW_SECONDS * 1000 });
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001');
    state.send.mockReset();
    state.recordDelivery.mockClear();
    state.webhook = {
      tenant: 'tenant-a',
      webhookId: 'webhook-1',
      url: 'https://example.org/hook',
      method: 'post',
      customHeaders: { Authorization: 'Bearer x', 'content-type': 'text/plain', 'X-Custom': '1' },
      verifySsl: false,
      isActive: true,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends the exact headers and body bytes, and records the envelope', async () => {
    state.send.mockResolvedValue({ ok: false, status: 503, headers: { a: 'b' }, text: 'busy' });

    const result = await processWebhookDeliveryJob(job);

    const expectedSignature = crypto
      .createHmac('sha256', 'shh')
      .update(`${NOW_SECONDS}.${EXPECTED_BODY}`, 'utf8')
      .digest('hex');
    const expectedHeaders = {
      Authorization: 'Bearer x',
      'content-type': 'application/json',
      'X-Custom': '1',
      'X-Alga-Signature': `t=${NOW_SECONDS},v1=${expectedSignature}`,
      'X-Alga-Webhook-Id': 'webhook-1',
      'X-Alga-Event-Id': 'event-1',
      'X-Alga-Event-Type': 'ticket.assigned',
      'X-Alga-Delivery-Id': '00000000-0000-4000-8000-000000000001',
      'X-Alga-Delivery-Attempt': '2',
    };

    const sent = state.send.mock.calls[0]![0];
    expect(sent.url).toBe('https://example.org/hook');
    expect(sent.method).toBe('POST');
    expect(sent.verifySsl).toBe(false);
    expect(sent.strictCallback ?? false).toBe(false);
    expect(sent.body).toBe(EXPECTED_BODY);
    // JSON comparison pins key order as well as values.
    expect(JSON.stringify(sent.headers)).toBe(JSON.stringify(expectedHeaders));

    expect(state.recordDelivery).toHaveBeenCalledTimes(1);
    expect((state.recordDelivery.mock.calls as unknown[][])[0]![0]).toEqual({
      tenant: 'tenant-a',
      deliveryId: '00000000-0000-4000-8000-000000000001',
      webhookId: 'webhook-1',
      eventId: 'event-1',
      eventType: 'ticket.assigned',
      requestHeaders: expectedHeaders,
      requestBody: JSON.parse(EXPECTED_BODY),
      responseStatusCode: 503,
      responseHeaders: { a: 'b' },
      responseBody: 'busy',
      status: 'retrying',
      attemptNumber: 2,
      durationMs: 0,
      errorMessage: null,
      nextRetryAt: new Date(NOW_SECONDS * 1000 + 5 * 60_000),
      isTest: false,
      attemptedAt: new Date(NOW_SECONDS * 1000),
      completedAt: new Date(NOW_SECONDS * 1000),
    });
    expect(result).toEqual({ outcome: 'retry', retryDelayMs: 5 * 60_000, errorMessage: 'Webhook delivery failed' });
  });

  it('sends no body for GET but still signs and records the envelope', async () => {
    state.webhook!.method = 'GET';
    state.send.mockResolvedValue({ ok: true, status: 200, headers: {}, text: '' });

    await expect(processWebhookDeliveryJob(job)).resolves.toEqual({ outcome: 'delivered' });

    const sent = state.send.mock.calls[0]![0];
    expect(sent.method).toBe('GET');
    expect(sent.body).toBeUndefined();
    expect(sent.headers['X-Alga-Signature']).toMatch(new RegExp(`^t=${NOW_SECONDS},v1=[0-9a-f]{64}$`));
    expect((state.recordDelivery.mock.calls as any[][])[0]![0]).toMatchObject({
      status: 'delivered',
      requestBody: JSON.parse(EXPECTED_BODY),
    });
  });

  it('keeps the five-attempt schedule, including for 410 and 413', async () => {
    for (const status of [410, 413, 429, 500]) {
      state.send.mockResolvedValue({ ok: false, status, headers: {}, text: '' });
      await expect(processWebhookDeliveryJob({ ...job, attempt: 4 })).resolves.toMatchObject({ outcome: 'retry' });
      await expect(processWebhookDeliveryJob({ ...job, attempt: 5 })).resolves.toMatchObject({ outcome: 'abandoned' });
    }
  });
});
