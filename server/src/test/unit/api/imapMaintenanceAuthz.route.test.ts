import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import * as resyncRoute from '../../../app/api/email/imap/resync/route';
import * as reconnectRoute from '../../../app/api/email/imap/reconnect/route';

const state = vi.hoisted(() => ({
  user: null as any,
  tenant: 'tenant-from-session',
  canUpdateSettings: false,
  productAllowed: true,
  providerLookups: 0,
  updates: [] as Array<{ table: string; values: unknown; where: unknown }>,
  permissionChecks: 0,
  tenantKnexCalls: 0,
  tenantDbCalls: [] as unknown[],
  createTenantKnex: vi.fn(),
  assertTenantProductAccess: vi.fn(),
  productAccessError: new Error('Product access denied'),
  productChecks: [] as unknown[],
  knex: Object.assign(() => undefined, { fn: { now: () => 'now' } }),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: () => state.user,
}));
vi.mock('@/lib/db', () => ({
  createTenantKnex: state.createTenantKnex,
}));
vi.mock('@/lib/productAccess', () => ({
  assertTenantProductAccess: state.assertTenantProductAccess,
  isProductAccessError: (error: unknown) => error === state.productAccessError,
  toProductAccessDeniedResponse: () => new Response(null, { status: 403 }),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) => {
    state.permissionChecks += 1;
    return resource === 'ticket_settings' && action === 'update' && state.canUpdateSettings;
  },
}));
vi.mock('@/lib/auth/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) => {
    state.permissionChecks += 1;
    return resource === 'ticket_settings' && action === 'update' && state.canUpdateSettings;
  },
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (connection: unknown, tenant: unknown) => {
    state.tenantDbCalls.push({ connection, tenant });
    return {
      table: (table: string) => {
        let where: unknown;
        const query: any = {
          where: (clause: unknown) => { where = clause; return query; },
          first: async () => {
            if (table === 'email_providers') state.providerLookups += 1;
            return table === 'email_providers'
              ? { id: 'provider-1', provider_type: 'imap' }
              : undefined;
          },
          update: async (values: unknown) => {
            state.updates.push({ table, values, where });
          },
        };
        return query;
      },
    };
  },
}));

const endpoints = [
  {
    name: 'resync',
    route: resyncRoute,
    expectedWrites: [{
      table: 'imap_email_provider_config',
      values: {
        uid_validity: null,
        last_uid: null,
        last_processed_message_id: null,
        folder_state: {},
        last_error: null,
        updated_at: 'now',
      },
    }],
  },
  {
    name: 'reconnect',
    route: reconnectRoute,
    expectedWrites: [
      {
        table: 'imap_email_provider_config',
        values: { lease_owner: null, lease_expires_at: null, updated_at: 'now' },
      },
      {
        table: 'email_providers',
        values: { status: 'disconnected', error_message: null, updated_at: 'now' },
      },
    ],
  },
] as const;

async function post(path: string, apiKey?: string) {
  const name = path as 'resync' | 'reconnect';
  const route = endpoints.find((endpoint) => endpoint.name === name)!.route;
  return route.POST(new NextRequest(`http://localhost/api/email/imap/${name}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { 'x-api-key': apiKey } : {}),
    },
    body: JSON.stringify({ providerId: 'provider-1' }),
  }));
}

describe('IMAP maintenance route authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.user = { user_id: 'staff-1', tenant: 'tenant-from-session', user_type: 'internal' };
    state.tenant = 'tenant-from-session';
    state.canUpdateSettings = false;
    state.productAllowed = true;
    state.providerLookups = 0;
    state.updates = [];
    state.permissionChecks = 0;
    state.tenantKnexCalls = 0;
    state.tenantDbCalls = [];
    state.productChecks = [];
    state.createTenantKnex.mockImplementation(async () => {
      state.tenantKnexCalls += 1;
      return { knex: state.knex, tenant: state.tenant };
    });
    state.assertTenantProductAccess.mockImplementation(async (input: unknown) => {
      state.productChecks.push(input);
      if (!state.productAllowed) throw state.productAccessError;
    });
  });

  for (const endpoint of endpoints) {
    it(`${endpoint.name}: rejects missing sessions before reading or changing provider state`, async () => {
      state.user = null;
      const response = await post(endpoint.name, 'arbitrary-nonempty-key');

      expect(response.status).toBe(401);
      expect(state.permissionChecks).toBe(0);
      expect(state.providerLookups).toBe(0);
      expect(state.updates).toEqual([]);
    });

    it(`${endpoint.name}: rejects unauthorized staff even with an arbitrary API key`, async () => {
      const response = await post(endpoint.name, 'arbitrary-nonempty-key');

      expect(response.status).toBe(403);
      expect(state.permissionChecks).toBe(1);
      expect(state.providerLookups).toBe(0);
      expect(state.updates).toEqual([]);
    });

    it(`${endpoint.name}: rejects client users before permission or provider access`, async () => {
      state.user = { user_id: 'client-1', tenant: 'tenant-from-session', user_type: 'client' };
      const response = await post(endpoint.name, 'arbitrary-nonempty-key');

      expect(response.status).toBe(403);
      expect(state.permissionChecks).toBe(0);
      expect(state.providerLookups).toBe(0);
      expect(state.updates).toEqual([]);
    });

    it(`${endpoint.name}: rejects a session tenant mismatch before permission or provider access`, async () => {
      state.user = { ...state.user, tenant: 'another-tenant' };
      state.canUpdateSettings = true;
      const response = await post(endpoint.name);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'Tenant mismatch' });
      expect(state.permissionChecks).toBe(0);
      expect(state.productChecks).toEqual([]);
      expect(state.tenantDbCalls).toEqual([]);
      expect(state.updates).toEqual([]);
    });

    it(`${endpoint.name}: rejects a mismatched database tenant before permission or provider access`, async () => {
      state.tenant = 'another-tenant';
      state.canUpdateSettings = true;
      const response = await post(endpoint.name);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'Tenant mismatch' });
      expect(state.permissionChecks).toBe(0);
      expect(state.productChecks).toEqual([]);
      expect(state.tenantDbCalls).toEqual([]);
      expect(state.updates).toEqual([]);
    });

    it(`${endpoint.name}: rejects an administrator without product access before reading or changing provider state`, async () => {
      state.canUpdateSettings = true;
      state.productAllowed = false;
      const response = await post(endpoint.name);

      expect(response.status).toBe(403);
      expect(state.permissionChecks).toBe(1);
      expect(state.productChecks).toHaveLength(1);
      expect(state.tenantDbCalls).toEqual([]);
      expect(state.updates).toEqual([]);
    });

    it(`${endpoint.name}: permits an authorized administrator and scopes reads to the session tenant`, async () => {
      state.canUpdateSettings = true;
      const response = await post(endpoint.name, 'arbitrary-nonempty-key');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true });
      expect(state.createTenantKnex).toHaveBeenCalledTimes(1);
      expect(state.permissionChecks).toBe(1);
      expect(state.assertTenantProductAccess).toHaveBeenCalledWith({
        tenantId: 'tenant-from-session',
        userId: 'staff-1',
        capability: 'email_to_ticket',
        allowedProducts: ['psa', 'algadesk'],
      });
      expect(state.productChecks).toEqual([{
        tenantId: 'tenant-from-session',
        userId: 'staff-1',
        capability: 'email_to_ticket',
        allowedProducts: ['psa', 'algadesk'],
      }]);
      expect(state.providerLookups).toBe(1);
      expect(state.tenantKnexCalls).toBe(1);
      expect(state.updates.map(({ table, values }) => ({ table, values }))).toEqual(endpoint.expectedWrites);
      expect(state.tenantDbCalls).toEqual([{ connection: state.knex, tenant: 'tenant-from-session' }]);
    });

    it(`${endpoint.name}: rejects product access denial before reading or changing provider state`, async () => {
      state.canUpdateSettings = true;
      state.assertTenantProductAccess.mockRejectedValue(state.productAccessError);

      const response = await post(endpoint.name);

      expect(response.status).toBe(403);
      expect(state.permissionChecks).toBe(1);
      expect(state.tenantDbCalls).toEqual([]);
      expect(state.updates).toEqual([]);
    });
  }
});
