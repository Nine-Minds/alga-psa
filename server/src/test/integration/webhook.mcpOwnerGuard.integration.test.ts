/**
 * MCP-owned `webhooks` rows on real tables: every write path except pause, resume and delete is refused,
 * the owner columns behave, and auto-disable ignores deliveries that were not failures.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

const state = vi.hoisted(() => ({
  db: null as any,
  tenant: '',
  userId: '',
  secrets: new Map<string, string>(),
  enqueue: vi.fn(async () => undefined),
  send: vi.fn(),
  sendEmail: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: async () => '',
    getTenantSecret: async (tenant: string, name: string) => state.secrets.get(`${tenant}/${name}`) ?? null,
    setTenantSecret: async (tenant: string, name: string, value: string) => {
      state.secrets.set(`${tenant}/${name}`, value);
    },
    deleteTenantSecret: async (tenant: string, name: string) => {
      state.secrets.delete(`${tenant}/${name}`);
    },
  })),
  secretProvider: {
    getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
      (envVar && process.env[envVar]) || fallback || ''),
  },
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getConnection: async () => state.db,
}));
vi.mock('@/lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getConnection: async () => state.db,
}));
vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  runWithTenant: async (_tenant: string, cb: () => Promise<unknown>) => cb(),
}));
vi.mock('@alga-psa/validation', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  validateTenantAccess: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => async (...args: unknown[]) =>
    action({ user_id: state.userId, tenant: state.tenant, user_type: 'internal' }, { tenant: state.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/actions', () => ({ getUserRoles: async () => [{ role_name: 'Admin' }] }));
vi.mock('@alga-psa/email', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getSystemEmailService: async () => ({ sendEmail: state.sendEmail }),
}));
vi.mock('@/lib/webhooks/WebhookDeliveryQueue', () => ({
  WebhookDeliveryQueue: { getInstance: () => ({ enqueue: state.enqueue }) },
}));
vi.mock('@/lib/webhooks/transport', () => ({ sendWithValidatedRedirects: state.send }));

import {
  deleteWebhook,
  retryFailedWebhookDeliveries,
  retryWebhookDelivery,
  rotateWebhookSecret,
  sendWebhookTest,
  setWebhookActiveState,
  upsertWebhook,
} from '@/lib/actions/webhookActions';
import { ApiWebhookController } from '@/lib/api/controllers/ApiWebhookController';
import { WebhookService } from '@/lib/api/services/WebhookService';
import { maybeAutoDisable } from '@/lib/webhooks/autoDisable';
import { getPreviousSigningSecretName, webhookModel, type InsertWebhookInput } from '@/lib/webhooks/webhookModel';

const SECRET = `whsec_${Buffer.alloc(32, 1).toString('base64')}`;
const HOUR = 3_600_000;
const REFUSAL = { messageKey: 'msp/profile:errors.webhooks.managedByMcp' };

describe('MCP-owned webhook rows', () => {
  const proto: any = ApiWebhookController.prototype;
  const original = { authenticate: proto.authenticate, checkPermission: proto.checkPermission };
  const controller = new ApiWebhookController();
  let mcpId: string;
  let tenantRowId: string;
  let deliveryId: string;

  const insert = (over: Partial<InsertWebhookInput> = {}) =>
    webhookModel.insert({
      tenant: state.tenant,
      name: 'row',
      url: 'https://client.example.org/callback',
      eventTypes: ['ticket.created'],
      signingSecret: SECRET,
      createdByUserId: state.userId,
      ...over,
    });
  const insertMcp = (over: Partial<InsertWebhookInput> = {}) =>
    insert({
      name: 'mcp',
      ownerKind: 'mcp_user',
      ownerUserId: state.userId,
      ownerConnectionId: 'conn-1',
      deliveryProfile: 'mcp_events',
      payloadMode: 'ids_only',
      subscriptionKey: uuidv4(),
      subscriptionMeta: { event_name: 'ticket_created', dialect: 'spec' },
      expiresAt: new Date(Date.now() + HOUR),
      ...over,
    });
  const failedDelivery = (webhookId: string, over: Record<string, unknown> = {}) => {
    const eventId = uuidv4();
    return webhookModel.recordDelivery({
      tenant: state.tenant,
      webhookId,
      eventId,
      eventType: 'ticket.created',
      status: 'abandoned',
      requestBody: {
        event_id: eventId,
        event_type: 'ticket.created',
        occurred_at: '2026-12-21T00:00:00.000Z',
        tenant_id: state.tenant,
        data: { ticket_id: 't' },
      },
      ...over,
    });
  };
  const request = (url: string, method: string, body?: unknown) =>
    new NextRequest(`http://localhost/api/v1/webhooks${url}`, {
      method,
      headers: { 'x-api-key': 'k', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }) as any;

  beforeAll(async () => {
    state.db = await createTestDbConnection();
    state.tenant = await createTenant(state.db, 'MCP guard tenant');
    state.userId = await createUser(state.db, state.tenant, { user_type: 'internal' });
    proto.authenticate = async (req: any) => {
      req.context = { tenant: state.tenant, userId: state.userId };
      return req;
    };
    proto.checkPermission = async () => undefined;
  }, 120_000);

  afterAll(async () => {
    Object.assign(proto, original);
    await state.db?.destroy();
  });

  beforeEach(async () => {
    state.enqueue.mockClear();
    state.sendEmail.mockClear();
    state.send.mockReset();
    state.send.mockResolvedValue({ ok: true, status: 200, headers: {}, text: '' });
    mcpId = (await insertMcp()).webhookId;
    tenantRowId = (await insert()).webhookId;
    deliveryId = (await failedDelivery(mcpId)).deliveryId;
  });

  afterEach(async () => {
    for (const row of await webhookModel.listByTenant(state.tenant)) {
      await webhookModel.delete(row.webhookId, state.tenant);
    }
  });

  describe('refused operations', () => {
    afterEach(async () => {
      const row = await webhookModel.getById(mcpId, state.tenant);
      expect(row).toMatchObject({ name: 'mcp', url: 'https://client.example.org/callback', isActive: true });
      expect(await webhookModel.getSigningSecret(mcpId, state.tenant)).toBe(SECRET);
      expect(state.enqueue).not.toHaveBeenCalled();
      expect(state.send).not.toHaveBeenCalled();
    });

    it.each([
      ['PUT name', () => controller.update()(request(`/${mcpId}`, 'PUT', { name: 'x' }))],
      ['PUT event_types', () => controller.update()(request(`/${mcpId}`, 'PUT', { event_types: ['ticket.closed'] }))],
      ['PUT active flag plus another field', () => controller.update()(request(`/${mcpId}`, 'PUT', { is_active: false, name: 'x' }))],
      ['rotate secret', () => controller.rotateSecret()(request(`/${mcpId}/secret/rotate`, 'POST', {}))],
      ['test by id', () => controller.testById()(request(`/${mcpId}/test`, 'POST', {}))],
      ['test by body', () => controller.test()(request('/test', 'POST', { webhook_id: mcpId, test_event_type: 'ticket.created' }))],
      ['retry one', () => controller.retryDelivery()(request(`/${mcpId}/deliveries/${deliveryId}/retry`, 'POST'))],
      ['retry failed', () => controller.retryFailed()(request(`/${mcpId}/retry-failed`, 'POST', {}))],
    ])('REST %s answers 409', async (_label, call) => {
      const response = await call();
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe('WEBHOOK_MANAGED_BY_MCP');
    });

    it('REST bulk test reports the row as an error', async () => {
      const result = await new WebhookService().bulkWebhookOperation('test', [mcpId], state.tenant, 'ticket.created');
      expect(result.data).toMatchObject({ processed: 0, errors: [expect.stringContaining(mcpId)] });
    });

    it.each([
      ['upsertWebhook', () => upsertWebhook({ webhookId: mcpId, name: 'x', url: 'https://x.example.org', eventTypes: ['ticket.created'] })],
      ['rotateWebhookSecret', () => rotateWebhookSecret(mcpId)],
      ['sendWebhookTest', () => sendWebhookTest(mcpId)],
      ['retryWebhookDelivery', () => retryWebhookDelivery(mcpId, deliveryId)],
      ['retryFailedWebhookDeliveries', () => retryFailedWebhookDeliveries(mcpId)],
    ])('action %s returns the translated refusal', async (_label, call) => {
      await expect(call()).resolves.toMatchObject(REFUSAL);
    });
  });

  it('can be paused, resumed and deleted through REST', async () => {
    for (const is_active of [false, true]) {
      const response = await controller.update()(request(`/${mcpId}`, 'PUT', { is_active }));
      expect(response.status).toBe(200);
      expect((await webhookModel.getById(mcpId, state.tenant))!.isActive).toBe(is_active);
    }
    expect((await controller.delete()(request(`/${mcpId}`, 'DELETE'))).status).toBeLessThan(300);
    expect(await webhookModel.getById(mcpId, state.tenant)).toBeNull();
  });

  it('can be paused, resumed and deleted through actions, taking both secrets with it', async () => {
    const [{ signing_secret_vault_path: vaultPath }] = await state.db('webhooks').where({ tenant: state.tenant, webhook_id: mcpId });
    state.secrets.set(`${state.tenant}/${getPreviousSigningSecretName(vaultPath)}`, SECRET);

    await expect(setWebhookActiveState(mcpId, false)).resolves.toMatchObject({ isActive: false });
    await expect(setWebhookActiveState(mcpId, true)).resolves.toMatchObject({ isActive: true });
    await expect(deleteWebhook(mcpId)).resolves.toMatchObject({ deleted: true });
    expect([...state.secrets.keys()].filter((key) => key.includes(mcpId))).toEqual([]);
  });

  it('leaves tenant webhooks fully editable', async () => {
    const { deliveryId: ownDelivery } = await failedDelivery(tenantRowId);
    expect((await controller.update()(request(`/${tenantRowId}`, 'PUT', { name: 'renamed' }))).status).toBe(200);
    expect((await controller.testById()(request(`/${tenantRowId}/test`, 'POST', {}))).status).toBe(200);
    await expect(rotateWebhookSecret(tenantRowId)).resolves.toHaveProperty('signingSecret');
    await expect(retryWebhookDelivery(tenantRowId, ownDelivery)).resolves.toMatchObject({ queued: true });
    await expect(retryFailedWebhookDeliveries(tenantRowId)).resolves.toMatchObject({ queued: 1 });
  });

  describe('owner columns', () => {
    it('round-trips the MCP fields and defaults everything else to a tenant webhook', async () => {
      expect(await webhookModel.getById(tenantRowId, state.tenant)).toMatchObject({
        ownerKind: 'tenant', ownerUserId: null, ownerConnectionId: null, expiresAt: null,
        deliveryProfile: 'alga', payloadMode: 'full', subscriptionKey: null, subscriptionMeta: null,
      });
      expect(await webhookModel.getById(mcpId, state.tenant)).toMatchObject({
        ownerKind: 'mcp_user', ownerUserId: state.userId, ownerConnectionId: 'conn-1',
        deliveryProfile: 'mcp_events', payloadMode: 'ids_only',
        subscriptionMeta: { event_name: 'ticket_created', dialect: 'spec' },
      });
    });

    it('enforces the value lists, the owner rules and one row per subscription key', async () => {
      await expect(insert({ ownerKind: 'nobody' as any, ownerUserId: state.userId })).rejects.toThrow('webhooks_owner_kind_check');
      await expect(insert({ payloadMode: 'some' as any })).rejects.toThrow('webhooks_payload_mode_check');
      await expect(insert({ deliveryProfile: 'other' as any })).rejects.toThrow('webhooks_delivery_profile_check');
      await expect(insertMcp({ ownerUserId: null })).rejects.toThrow('ownerUserId');
      await expect(insertMcp({ subscriptionKey: null })).rejects.toThrow('subscriptionKey');

      await insertMcp({ subscriptionKey: 'same' });
      await expect(insertMcp({ subscriptionKey: 'same' })).rejects.toThrow('webhooks_tenant_subscription_key_uidx');
    });

    it('migrates down and up again without losing rows', async () => {
      const require = createRequire(import.meta.url);
      const [columns, indexes, validate] = [
        '20261221100000_add_webhook_owner_and_delivery_profile_columns',
        '20261221100100_index_webhook_owner_columns',
        '20261221100200_validate_webhook_owner_profile_checks',
      ].map((name) => require(path.resolve(__dirname, `../../../migrations/${name}.cjs`)));

      await indexes.down(state.db);
      await columns.down(state.db);
      expect(await state.db.schema.hasColumn('webhooks', 'owner_kind')).toBe(false);

      for (let run = 0; run < 2; run += 1) {
        await columns.up(state.db);
        await indexes.up(state.db);
        await validate.up(state.db);
      }
      const { rows } = await state.db.raw(
        "SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'webhooks'::regclass AND contype = 'c' AND convalidated",
      );
      expect(rows[0].n).toBe(3);
      expect(await webhookModel.getById(tenantRowId, state.tenant)).toMatchObject({ ownerKind: 'tenant', payloadMode: 'full' });
    });
  });

  describe('owner renewal', () => {
    const NEXT_SECRET = `whsec_${Buffer.alloc(32, 2).toString('base64')}`;
    const THIRD_SECRET = `whsec_${Buffer.alloc(32, 3).toString('base64')}`;
    const renew = (signingSecret = SECRET, webhookId = mcpId) => webhookModel.renewMcpSubscription({
      tenant: state.tenant,
      webhookId,
      expiresAt: new Date(Date.now() + 48 * HOUR),
      signingSecret,
      meta: { verified_at: '2026-12-21T00:00:00.000Z' },
    });
    const secretsAt = (now?: Date) => webhookModel.getSigningSecrets(mcpId, state.tenant, now);

    it('moves the expiry and touches nothing else', async () => {
      const before = (await webhookModel.getById(mcpId, state.tenant))!;
      const after = (await renew())!;
      expect(after.expiresAt!.getTime()).toBeGreaterThan(before.expiresAt!.getTime());
      expect(after.subscriptionMeta).toMatchObject({ event_name: 'ticket_created', dialect: 'spec', verified_at: '2026-12-21T00:00:00.000Z' });
      const { expiresAt: _e, subscriptionMeta: _m, updatedAt: _u, ...rest } = before;
      expect(after).toMatchObject(rest);
      expect(await secretsAt()).toEqual([SECRET]);
    });

    it('signs with both secrets for five minutes after a rotation', async () => {
      await renew(NEXT_SECRET);
      expect(await secretsAt()).toEqual([NEXT_SECRET, SECRET]);
      expect(await secretsAt(new Date(Date.now() + 6 * 60_000))).toEqual([NEXT_SECRET]);
      // Renewing with the same secret keeps the window open; another rotation starts a new one.
      await renew(NEXT_SECRET);
      expect(await secretsAt()).toEqual([NEXT_SECRET, SECRET]);
      await renew(THIRD_SECRET);
      expect(await secretsAt()).toEqual([THIRD_SECRET, NEXT_SECRET]);
    });

    it('lifts an automatic pause but keeps a manual one, also after a resumed auto-disable', async () => {
      await state.db('webhooks').where({ tenant: state.tenant, webhook_id: mcpId })
        .update({ is_active: false, auto_disabled_at: new Date() });
      expect(await renew()).toMatchObject({ isActive: true, autoDisabledAt: null });

      await state.db('webhooks').where({ tenant: state.tenant, webhook_id: mcpId })
        .update({ is_active: false, auto_disabled_at: new Date() });
      await setWebhookActiveState(mcpId, true);
      await setWebhookActiveState(mcpId, false);
      expect(await renew()).toMatchObject({ isActive: false });
    });

    it('refuses a tenant webhook and leaves the general guard as it was', async () => {
      await expect(renew(NEXT_SECRET, tenantRowId)).rejects.toThrow('MCP-owned');
      expect(await webhookModel.getSigningSecret(tenantRowId, state.tenant)).toBe(SECRET);
      await expect(webhookModel.update(mcpId, state.tenant, { signingSecret: NEXT_SECRET })).rejects.toMatchObject({ code: 'WEBHOOK_MANAGED_BY_MCP' });
    });
  });

  it('auto-disable ignores rejected and access-skipped deliveries, then disables without an email', async () => {
    const attemptedAt = new Date(Date.now() - 25 * HOUR);
    await state.db('webhook_deliveries').where({ tenant: state.tenant, webhook_id: mcpId }).del();
    await failedDelivery(mcpId, { status: 'rejected', attemptedAt });
    await failedDelivery(mcpId, { status: 'skipped_access', attemptedAt });

    await maybeAutoDisable((await webhookModel.getById(mcpId, state.tenant))!);
    expect((await webhookModel.getById(mcpId, state.tenant))!.isActive).toBe(true);

    await failedDelivery(mcpId, { attemptedAt });
    await maybeAutoDisable((await webhookModel.getById(mcpId, state.tenant))!);
    expect((await webhookModel.getById(mcpId, state.tenant))!.isActive).toBe(false);
    expect(state.sendEmail).not.toHaveBeenCalled();
  });
});
