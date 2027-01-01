/**
 * Who sees MCP-owned `webhooks` rows, on real tables: the admin actions, the REST list and analytics, and
 * the actions a user has for their own subscriptions.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

const state = vi.hoisted(() => ({
  db: null as any,
  tenant: '',
  userId: '',
  userType: 'internal',
  roles: [{ role_name: 'Admin' }],
  secrets: new Map<string, string>(),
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
    action({ user_id: state.userId, tenant: state.tenant, user_type: state.userType }, { tenant: state.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/actions', () => ({ getUserRoles: async () => state.roles }));
vi.mock('@/lib/webhooks/WebhookDeliveryQueue', () => ({
  WebhookDeliveryQueue: { getInstance: () => ({ enqueue: async () => undefined }) },
}));

import {
  deleteOwnMcpSubscription,
  listOwnMcpSubscriptions,
  pauseOwnMcpSubscription,
} from '@/lib/actions/mcpSubscriptionActions';
import {
  getWebhookStatsSnapshot,
  getWebhookSummary,
  listMcpSubscriptionOwners,
  listWebhooks,
} from '@/lib/actions/webhookActions';
import { ApiWebhookController } from '@/lib/api/controllers/ApiWebhookController';
import { webhookModel, type InsertWebhookInput } from '@/lib/webhooks/webhookModel';

const HOUR = 3_600_000;
const URL = 'https://client.example.org/callback';
const NOT_FOUND = { messageKey: 'msp/profile:errors.webhooks.notFound' };

describe('MCP subscription visibility', () => {
  const proto: any = ApiWebhookController.prototype;
  const original = { authenticate: proto.authenticate, checkPermission: proto.checkPermission };
  const controller = new ApiWebhookController();
  let tenant: string;
  let otherTenant: string;
  let admin: string;
  let member: string;
  let stranger: string;
  /** Row ids by what they are. */
  let rows: Record<'own' | 'adminKey' | 'memberOauth' | 'expired' | 'foreign', string>;

  const insert = async (over: Partial<InsertWebhookInput> = {}) => (await webhookModel.insert({
    tenant,
    name: 'row',
    url: URL,
    eventTypes: ['ticket.created'],
    signingSecret: 'secret',
    createdByUserId: admin,
    ...over,
  })).webhookId;
  const insertMcp = (ownerUserId: string, over: Partial<InsertWebhookInput> = {}) => insert({
    name: 'MCP: ticket.created',
    ownerKind: 'mcp_user',
    ownerUserId,
    ownerConnectionId: uuidv4(),
    deliveryProfile: 'mcp_events',
    payloadMode: 'ids_only',
    subscriptionKey: uuidv4(),
    subscriptionMeta: { event_name: 'ticket.created', dialect: 'spec' },
    expiresAt: new Date(Date.now() + HOUR),
    ...over,
  });
  const deliver = (webhookId: string, status: string, tenantId = tenant) => webhookModel.recordDelivery({
    tenant: tenantId, webhookId, eventId: uuidv4(), eventType: 'ticket.created', status,
  });
  const request = (path: string, method = 'GET', body?: unknown) =>
    new NextRequest(`http://localhost/api/v1/webhooks${path}`, {
      method,
      headers: { 'x-api-key': 'k', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }) as any;
  const listed = async (query = '') => {
    const response = await controller.list()(request(query));
    expect(response.status).toBe(200);
    return (await response.json()).data as any[];
  };
  const ids = (list: any) => list.map((row: any) => row.webhookId ?? row.webhook_id).sort();
  const signInAs = (userId: string, role = 'Technician', userType = 'internal') => {
    Object.assign(state, { userId, userType, roles: [{ role_name: role }] });
  };

  beforeAll(async () => {
    state.db = await createTestDbConnection();
    tenant = state.tenant = await createTenant(state.db, 'MCP visibility tenant');
    otherTenant = await createTenant(state.db, 'MCP visibility other tenant');
    admin = await createUser(state.db, tenant, { user_type: 'internal' });
    member = await createUser(state.db, tenant, { user_type: 'internal' });
    stranger = await createUser(state.db, otherTenant, { user_type: 'internal' });
    proto.authenticate = async (req: any) => {
      req.context = { tenant: state.tenant, userId: state.userId };
      return req;
    };
    proto.checkPermission = async () => undefined;
  }, 600_000);

  afterAll(async () => {
    Object.assign(proto, original);
    await state.db?.destroy();
  });

  beforeEach(async () => {
    for (const id of [tenant, otherTenant]) {
      for (const row of await webhookModel.listByTenant(id)) await webhookModel.delete(row.webhookId, id);
    }
    signInAs(admin, 'Admin');
    rows = {
      own: await insert(),
      adminKey: await insertMcp(admin, { ownerKind: 'mcp_api_key' }),
      memberOauth: await insertMcp(member),
      expired: await insertMcp(member, { expiresAt: new Date(Date.now() - HOUR) }),
      foreign: await insertMcp(stranger, { tenant: otherTenant, createdByUserId: stranger }),
    };
  });

  describe('admin actions', () => {
    it('list ordinary webhooks by default and subscriptions on request, never mixed', async () => {
      expect(ids(await listWebhooks())).toEqual([rows.own]);
      const subscriptions = await listWebhooks({ scope: 'mcp' }) as any[];
      expect(ids(subscriptions)).toEqual([rows.adminKey, rows.memberOauth, rows.expired].sort());
      expect(subscriptions.find((row) => row.webhookId === rows.memberOauth)).toMatchObject({
        url: URL, ownerKind: 'mcp_user', ownerUserId: member, isMcpManaged: true, deliveryProfile: 'mcp_events',
        subscriptionEvent: 'ticket.created', expiresAt: expect.any(String), accessPausedAt: null,
      });
      expect(JSON.stringify(subscriptions)).not.toMatch(/subscriptionKey|secret/i);
    });

    it('filter by owner and offer each owner once', async () => {
      expect(ids(await listWebhooks({ scope: 'mcp', ownerUserId: member }))).toEqual([rows.memberOauth, rows.expired].sort());
      expect((await listMcpSubscriptionOwners() as any[]).map((owner) => owner.ownerUserId).sort()).toEqual([admin, member].sort());
    });

    it('count each view apart and leave expired rows out of the active ones', async () => {
      await expect(getWebhookStatsSnapshot()).resolves.toEqual({ total: 1, active: 1, autoDisabled: 0 });
      await expect(getWebhookStatsSnapshot('mcp')).resolves.toEqual({ total: 3, active: 2, autoDisabled: 0 });
      await expect(getWebhookStatsSnapshot('mcp', member)).resolves.toMatchObject({ total: 2, active: 1 });
    });

    it('report the pause after lost access only until somebody resumes the row', async () => {
      const pausedAt = new Date(Date.now() - HOUR).toISOString();
      const id = await insertMcp(member, { isActive: false, subscriptionMeta: { access_paused_at: pausedAt } });
      await expect(getWebhookSummary(id)).resolves.toMatchObject({ accessPausedAt: pausedAt });
      await webhookModel.update(id, tenant, { isActive: true });
      await webhookModel.update(id, tenant, { isActive: false });
      await expect(getWebhookSummary(id)).resolves.toMatchObject({ isActive: false, accessPausedAt: null });
    });

    it('refuse a user who is not an admin', async () => {
      signInAs(member);
      const refusal = { messageKey: 'msp/profile:errors.permissions.adminRequired' };
      await expect(listWebhooks({ scope: 'mcp' })).resolves.toMatchObject(refusal);
      await expect(listMcpSubscriptionOwners()).resolves.toMatchObject(refusal);
      await expect(getWebhookStatsSnapshot('mcp')).resolves.toMatchObject(refusal);
    });
  });

  describe('REST', () => {
    it.each([
      ['', ['own']],
      ['?owner_kind=tenant', ['own']],
      ['?owner_kind=mcp', ['adminKey', 'memberOauth', 'expired']],
      ['?owner_kind=mcp_api_key', ['adminKey']],
      ['?owner_kind=all', ['own', 'adminKey', 'memberOauth', 'expired']],
    ] as const)('GET /webhooks%s', async (query, expected) => {
      expect(ids(await listed(query))).toEqual(expected.map((name) => rows[name]).sort());
    });

    it('lists the subscriptions of one user without naming a kind', async () => {
      expect(ids(await listed(`?owner_user_id=${member}`))).toEqual([rows.memberOauth, rows.expired].sort());
    });

    it.each(['?owner_user_id=nobody', '?owner_kind=nobody'])('answers 400 for %s', async (query) => {
      expect((await controller.list()(request(query))).status).toBe(400);
    });

    it('exposes the owner fields and ignores them on a write', async () => {
      const [record] = await listed('?owner_kind=mcp_api_key');
      expect(record).toMatchObject({ owner_kind: 'mcp_api_key', owner_user_id: admin, delivery_profile: 'mcp_events' });
      expect(Date.parse(record.expires_at)).toBeGreaterThan(Date.now());

      const response = await controller.update()(request(`/${rows.own}`, 'PUT', {
        name: 'renamed', owner_kind: 'mcp_user', owner_user_id: member, expires_at: new Date().toISOString(), delivery_profile: 'mcp_events',
      }));
      expect(response.status).toBe(200);
      expect((await response.json()).data).toMatchObject({
        name: 'renamed', owner_kind: 'tenant', owner_user_id: null, expires_at: null, delivery_profile: 'alga',
      });
    });

    it('keeps subscriptions out of the analytics totals unless asked', async () => {
      await deliver(rows.own, 'delivered');
      await deliver(rows.memberOauth, 'delivered');
      await deliver(rows.memberOauth, 'skipped_access');
      await deliver(rows.foreign, 'delivered', otherTenant);
      const total = async (query = '') => {
        const response = await controller.getAnalytics()(request(`/analytics${query}`));
        expect(response.status).toBe(200);
        return (await response.json()).data.metrics.total_deliveries;
      };
      expect(await total()).toBe(1);
      expect(await total('?owner_kind=mcp')).toBe(2);
      expect(await total('?owner_kind=all')).toBe(3);
      expect(await total(`?webhook_id=${rows.memberOauth}`)).toBe(2);
      expect((await controller.getAnalytics()(request('/analytics?owner_kind=nobody'))).status).toBe(400);
    });
  });

  describe("a user's own subscriptions", () => {
    beforeEach(() => signInAs(member));

    it('lists only the rows of the caller', async () => {
      const own = await listOwnMcpSubscriptions();
      expect(ids(own)).toEqual([rows.memberOauth, rows.expired].sort());
      expect(own[0]).toMatchObject({ eventName: 'ticket.created', url: URL, isActive: true });
    });

    it('pauses and stops an own row', async () => {
      await expect(pauseOwnMcpSubscription(rows.memberOauth)).resolves.toEqual({ paused: true });
      expect((await webhookModel.getById(rows.memberOauth, tenant))!.isActive).toBe(false);
      await expect(deleteOwnMcpSubscription(rows.memberOauth)).resolves.toEqual({ deleted: true });
      expect(await webhookModel.getById(rows.memberOauth, tenant)).toBeNull();
    });

    it.each(['own', 'adminKey', 'foreign'] as const)('answers "not found" for the %s row and leaves it alone', async (name) => {
      await expect(pauseOwnMcpSubscription(rows[name])).resolves.toMatchObject(NOT_FOUND);
      await expect(deleteOwnMcpSubscription(rows[name])).resolves.toMatchObject(NOT_FOUND);
      expect(await webhookModel.getById(rows[name], name === 'foreign' ? otherTenant : tenant)).toMatchObject({ isActive: true });
    });

    it('shows and changes nothing for a client portal user', async () => {
      signInAs(member, 'User', 'client');
      await expect(listOwnMcpSubscriptions()).resolves.toEqual([]);
      await expect(pauseOwnMcpSubscription(rows.memberOauth)).resolves.toMatchObject(NOT_FOUND);
    });
  });
});
