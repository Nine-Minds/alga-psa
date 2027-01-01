import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const webhookModelState = vi.hoisted(() => ({
  getByIdMock: vi.fn(),
  getDeliveryByIdMock: vi.fn(),
  insertMock: vi.fn(),
  updateMock: vi.fn(),
}));

const dbState = vi.hoisted(() => ({
  runWithTenantMock: vi.fn(async (_t: string, cb: () => Promise<unknown>) => cb()),
}));

vi.mock('@/lib/webhooks/webhookModel', () => ({
  webhookModel: {
    getById: (...args: unknown[]) => webhookModelState.getByIdMock(...args),
    getDeliveryById: (...args: unknown[]) => webhookModelState.getDeliveryByIdMock(...args),
    insert: (...args: unknown[]) => webhookModelState.insertMock(...args),
    update: (...args: unknown[]) => webhookModelState.updateMock(...args),
  },
}));

vi.mock('@/lib/db', () => ({
  runWithTenant: (...args: unknown[]) => dbState.runWithTenantMock(...args),
}));

vi.mock('@alga-psa/validation', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, validateTenantAccess: vi.fn(async () => undefined) };
});

import { ApiWebhookController } from '@/lib/api/controllers/ApiWebhookController';
import { webhookEventTypeSchema } from '@/lib/api/schemas/webhookSchemas';

const TENANT = 'tenant-a';

function makeRequest(url: string) {
  return new NextRequest(url, { headers: { 'x-api-key': 'irrelevant' } }) as any;
}

function makeJsonRequest(url: string, method: 'POST' | 'PUT', body: unknown) {
  return new NextRequest(url, {
    method,
    headers: { 'x-api-key': 'irrelevant', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as any;
}

function makeAuthenticatedReq(req: any) {
  req.context = { tenant: TENANT, userId: 'user-1' };
  return req;
}

describe('webhook controller endpoints (T036)', () => {
  const proto: any = ApiWebhookController.prototype;
  const originalAuthenticate = proto.authenticate;
  const originalCheckPermission = proto.checkPermission;

  beforeEach(() => {
    webhookModelState.getByIdMock.mockReset();
    webhookModelState.getDeliveryByIdMock.mockReset();
    webhookModelState.insertMock.mockReset();
    webhookModelState.updateMock.mockReset();
    dbState.runWithTenantMock.mockClear();

    proto.authenticate = async (req: any) => makeAuthenticatedReq(req);
    proto.checkPermission = async () => undefined;
  });

  afterEach(() => {
    proto.authenticate = originalAuthenticate;
    proto.checkPermission = originalCheckPermission;
  });

  it('getDelivery returns the row when webhookModel.getDeliveryById finds one', async () => {
    const delivery = {
      deliveryId: 'd-1',
      tenant: TENANT,
      webhookId: '11111111-1111-1111-1111-111111111111',
      eventId: 'event-1',
      eventType: 'ticket.assigned',
      status: 'delivered',
      attemptNumber: 1,
    };
    webhookModelState.getDeliveryByIdMock.mockResolvedValue(delivery);

    const controller = new ApiWebhookController();
    const handler = controller.getDelivery();
    const req = makeRequest('http://localhost/api/v1/webhooks/11111111-1111-1111-1111-111111111111/deliveries/d-1');
    const response = await handler(req);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toEqual(delivery);
  });

  it('getHealth derives status/success_rate from webhook stats columns', async () => {
    webhookModelState.getByIdMock.mockResolvedValue({
      tenant: TENANT,
      webhookId: '11111111-1111-1111-1111-111111111111',
      isActive: true,
      autoDisabledAt: null,
      totalDeliveries: 10,
      successfulDeliveries: 7,
      failedDeliveries: 3,
      lastDeliveryAt: new Date('2026-05-06T15:00:00Z'),
      lastSuccessAt: new Date('2026-05-06T15:00:00Z'),
      lastFailureAt: new Date('2026-05-06T14:00:00Z'),
    });

    const controller = new ApiWebhookController();
    const handler = controller.getHealth();
    const req = makeRequest('http://localhost/api/v1/webhooks/11111111-1111-1111-1111-111111111111/health');
    const response = await handler(req);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toMatchObject({
      webhook_id: '11111111-1111-1111-1111-111111111111',
      status: 'healthy',
      total_deliveries: 10,
      successful_deliveries: 7,
      failed_deliveries: 3,
      success_rate: 0.7,
    });
  });

  it('getSubscriptions echoes the webhook.event_types array', async () => {
    webhookModelState.getByIdMock.mockResolvedValue({
      webhookId: '11111111-1111-1111-1111-111111111111',
      eventTypes: ['ticket.created', 'ticket.assigned'],
    });

    const controller = new ApiWebhookController();
    const handler = controller.getSubscriptions();
    const req = makeRequest('http://localhost/api/v1/webhooks/11111111-1111-1111-1111-111111111111/subscriptions');
    const response = await handler(req);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toEqual({
      webhook_id: '11111111-1111-1111-1111-111111111111',
      event_types: ['ticket.created', 'ticket.assigned'],
    });
  });

  it('listEvents returns the public webhookEventTypeSchema enum verbatim', async () => {
    const controller = new ApiWebhookController();
    const handler = controller.listEvents();
    const req = makeRequest('http://localhost/api/v1/webhooks/events');
    const response = await handler(req);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toEqual([...webhookEventTypeSchema.options]);
  });

  describe('event_filter validation (ticket alga-2026-0003500)', () => {
    const WEBHOOK_ID = '11111111-1111-1111-1111-111111111111';
    // `metadata` is required by createWebhookSchema, unrelated to event_filter.
    const createBody = (event_filter: unknown, event_types = ['ticket.updated']) => ({
      name: 'Leap Forward sync',
      url: 'https://example.test/hook',
      event_types,
      event_filter,
      metadata: {},
    });

    const postCreate = async (body: unknown) => {
      const controller = new ApiWebhookController();
      return controller.create()(makeJsonRequest('http://localhost/api/v1/webhooks', 'POST', body));
    };

    const putUpdate = async (body: unknown) => {
      const controller = new ApiWebhookController();
      return controller.update()(
        makeJsonRequest(`http://localhost/api/v1/webhooks/${WEBHOOK_ID}`, 'PUT', body),
      );
    };

    it('rejects an unknown conditions[].field on create', async () => {
      const response = await postCreate(
        createBody({ conditions: [{ field: 'secret_notes', operator: 'equals', value: 'x' }] }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.message).toContain('secret_notes');
      expect(webhookModelState.insertMock).not.toHaveBeenCalled();
    });

    it('rejects a field that belongs to a different entity than the subscribed events', async () => {
      const response = await postCreate(
        createBody({ conditions: [{ field: 'project_name', operator: 'equals', value: 'Migration' }] }),
      );

      expect(response.status).toBe(400);
      expect(webhookModelState.insertMock).not.toHaveBeenCalled();
    });

    it('rejects a tags filter when no subscribed entity is taggable', async () => {
      const response = await postCreate(
        createBody({ tags: ['vip'] }, ['client_location.created', 'quote.sent']),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.message).toContain('taggable');
      expect(webhookModelState.insertMock).not.toHaveBeenCalled();
    });

    it('rejects an unknown entity in entity_types at the schema layer', async () => {
      const response = await postCreate(createBody({ entity_types: ['tickets'] }));

      expect(response.status).toBe(400);
      expect(webhookModelState.insertMock).not.toHaveBeenCalled();
    });

    it('rejects an entity_types entry no subscribed event type produces', async () => {
      const response = await postCreate(createBody({ entity_types: ['project'] }));

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.message).toContain('entity_types');
      expect(webhookModelState.insertMock).not.toHaveBeenCalled();
    });

    it('rejects an operator/value mismatch at the schema layer', async () => {
      const response = await postCreate(
        createBody({ conditions: [{ field: 'status_name', operator: 'in', value: 'Open' }] }),
      );

      expect(response.status).toBe(400);
      expect(webhookModelState.insertMock).not.toHaveBeenCalled();
    });

    it('accepts a condition on a dot-path into a known field group', async () => {
      webhookModelState.insertMock.mockResolvedValue({
        webhookId: WEBHOOK_ID,
        tenant: TENANT,
        name: 'Leap Forward sync',
        url: 'https://example.test/hook',
        method: 'POST',
        eventTypes: ['ticket.updated'],
        customHeaders: null,
        eventFilter: { conditions: [{ field: 'changes.status_id.new', operator: 'equals', value: 's-2' }] },
        payloadFields: null,
        retryConfig: null,
        isActive: true,
        verifySsl: true,
        totalDeliveries: 0,
        successfulDeliveries: 0,
        failedDeliveries: 0,
        createdAt: '2026-11-30T09:00:00.000Z',
        updatedAt: '2026-11-30T09:00:00.000Z',
      });

      const response = await postCreate(
        createBody({ conditions: [{ field: 'changes.status_id.new', operator: 'equals', value: 's-2' }] }),
      );

      expect(response.status).toBe(201);
      expect(webhookModelState.insertMock).toHaveBeenCalledTimes(1);
    });

    it('rejects an unknown conditions[].field on update, against the stored event types', async () => {
      webhookModelState.getByIdMock.mockResolvedValue({
        tenant: TENANT,
        webhookId: WEBHOOK_ID,
        eventTypes: ['ticket.updated'],
        eventFilter: null,
      });

      const response = await putUpdate({
        event_filter: { conditions: [{ field: 'secret_notes', operator: 'equals', value: 'x' }] },
      });

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.message).toContain('secret_notes');
      expect(webhookModelState.updateMock).not.toHaveBeenCalled();
    });

    it('rejects an update tags filter when the new event types are untaggable', async () => {
      webhookModelState.getByIdMock.mockResolvedValue({
        tenant: TENANT,
        webhookId: WEBHOOK_ID,
        eventTypes: ['ticket.updated'],
        eventFilter: null,
      });

      const response = await putUpdate({
        event_types: ['quote.sent'],
        event_filter: { tags: ['vip'] },
      });

      expect(response.status).toBe(400);
      expect(webhookModelState.updateMock).not.toHaveBeenCalled();
    });

    it('re-checks the stored filter when only event_types change', async () => {
      webhookModelState.getByIdMock.mockResolvedValue({
        tenant: TENANT,
        webhookId: WEBHOOK_ID,
        eventTypes: ['ticket.updated', 'quote.sent'],
        eventFilter: { tags: ['vip'] },
      });

      const response = await putUpdate({ event_types: ['quote.sent'] });

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.message).toContain('taggable');
      expect(webhookModelState.updateMock).not.toHaveBeenCalled();
    });

    it('leaves an unrelated update alone even when the stored filter predates enforcement', async () => {
      webhookModelState.getByIdMock.mockResolvedValue({
        tenant: TENANT,
        webhookId: WEBHOOK_ID,
        eventTypes: ['ticket.updated'],
        eventFilter: { conditions: [{ field: 'secret_notes', operator: 'equals', value: 'x' }] },
      });
      webhookModelState.updateMock.mockResolvedValue({
        webhookId: WEBHOOK_ID,
        tenant: TENANT,
        name: 'Leap Forward sync',
        url: 'https://example.test/hook',
        method: 'POST',
        eventTypes: ['ticket.updated'],
        customHeaders: null,
        eventFilter: null,
        payloadFields: null,
        retryConfig: null,
        isActive: false,
        verifySsl: true,
        totalDeliveries: 0,
        successfulDeliveries: 0,
        failedDeliveries: 0,
        createdAt: '2026-11-30T09:00:00.000Z',
        updatedAt: '2026-11-30T09:00:00.000Z',
      });

      const response = await putUpdate({ is_active: false });

      expect(response.status).toBe(200);
      expect(webhookModelState.updateMock).toHaveBeenCalledTimes(1);
    });
  });

  it('deferred routes are unregistered (their files no longer exist on disk)', () => {
    const repoRoot = path.resolve(__dirname, '../../../..');
    const deletedRoutes = [
      'server/src/app/api/v1/webhooks/transform/test/route.ts',
      'server/src/app/api/v1/webhooks/[id]/transform/test/route.ts',
      'server/src/app/api/v1/webhooks/filter/test/route.ts',
      'server/src/app/api/v1/webhooks/[id]/filter/test/route.ts',
      'server/src/app/api/v1/webhooks/validate/route.ts',
      'server/src/app/api/v1/webhooks/[id]/validate/route.ts',
      'server/src/app/api/v1/webhooks/bulk/route.ts',
      'server/src/app/api/v1/webhooks/search/route.ts',
      'server/src/app/api/v1/webhooks/export/route.ts',
      'server/src/app/api/v1/webhooks/events/trigger/route.ts',
      'server/src/app/api/v1/webhooks/health/route.ts',
      'server/src/app/api/v1/webhooks/subscriptions/route.ts',
    ];

    for (const relPath of deletedRoutes) {
      const fullPath = path.join(repoRoot, relPath);
      expect(fs.existsSync(fullPath)).toBe(false);
    }
  });
});
