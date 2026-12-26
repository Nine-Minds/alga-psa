/**
 * Per-asset authorization for asset RMM actions (alga-2026-0003771) on real Postgres.
 *
 * Tenant-wide `asset:update` is not permission to act on every asset: each entry point has to evaluate
 * the specific asset (authorization bundles, associations, teams) before a provider adapter is resolved.
 *
 * Roles, permissions, `hasPermission`, bundles, rules and associations are all real. Only the session,
 * the connection and `resolveRmmAssetDeviceActions` are replaced; the last returns a recording adapter,
 * so nothing is sent to a real RMM.
 */
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const holder = vi.hoisted(() => ({ knex: undefined as unknown as Knex, tenant: '', user: null as any }));
const provider = vi.hoisted(() => ({ calls: [] as Array<{ op: string; deviceId?: string }> }));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  // An API-key caller resolves through the real getCurrentUser, so the action receives exactly the user
  // production gives it. Only the browser session is stood in.
  const currentUser = async () => actual.getApiKeyUserOverride() ? actual.getCurrentUser() : holder.user;
  return {
    ...actual,
    withAuth: (fn: any) => async (...args: any[]) => fn(await currentUser(), { tenant: holder.tenant }, ...args),
    getCurrentUser: currentUser,
  };
});
vi.mock('../../../lib/api/middleware/apiAuthMiddleware', async () => {
  const { buildAuthenticatedApiContext } = await import('../../../lib/api/middleware/apiMiddleware');
  return {
    // Key lookup and rate limiting are stood in (the header carries the key id); the context is the real one.
    authenticateApiKeyRequest: async (request: any) => {
      request.context = await buildAuthenticatedApiContext({
        user_id: holder.user.user_id, tenant: holder.tenant, api_key_id: request.headers.get('x-api-key'),
      });
      return request;
    },
  };
});
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: holder.knex, tenant: holder.tenant }),
  getConnection: async () => holder.knex,
}));
vi.mock('../../../lib/db/db', () => ({ getConnection: async () => holder.knex }));

vi.mock('../../../../../packages/integrations/src/lib/rmm/assetDeviceActions', () => {
  const record = (op: string, ref: { deviceId: string }) => provider.calls.push({ op, deviceId: ref.deviceId });
  return {
    resolveRmmAssetDeviceActions: async () => {
      provider.calls.push({ op: 'resolve' });
      return {
        // Writes what a real sync would, so "nothing changed" means something for a refused caller.
        refresh: async (ref: { tenant: string; assetId: string; deviceId: string }) => {
          record('refresh', ref);
          await holder.knex('assets').where({ tenant: ref.tenant, asset_id: ref.assetId }).update({ agent_status: 'offline' });
          await holder.knex('workstation_assets').where({ tenant: ref.tenant, asset_id: ref.assetId }).update({ current_user: 'synced' });
        },
        reboot: async (ref: { deviceId: string }) => { record('reboot', ref); },
        runScript: async (ref: { deviceId: string }) => { record('runScript', ref); return { jobId: 'job-1' }; },
        remoteControlTypes: async (ref: { deviceId: string }) => { record('remoteControlTypes', ref); return ['splashtop']; },
        remoteControlUrl: async (ref: { deviceId: string }) => {
          record('remoteControlUrl', ref);
          return `https://remote.example/${ref.deviceId}`;
        },
      };
    },
  };
});

import { runWithApiKeyUser } from '@alga-psa/auth';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import {
  getAssetRemoteControlTypes,
  getAssetRemoteControlUrl,
  getAssetRmmData,
  refreshAssetRmmData,
  triggerRmmReboot,
  triggerRmmScript,
} from '@alga-psa/integrations/actions/integrations/assetRmmActions';
import { getAssetRmmDataForApi, refreshAssetRmmDataForApi } from '@alga-psa/integrations/lib/rmm/assetRmmApi';
import { POST as rebootRoute } from '../../../app/api/v1/assets/[id]/rmm/reboot/route';
import { POST as refreshRoute } from '../../../app/api/v1/assets/[id]/rmm/refresh/route';
import { buildAuthenticatedApiContext } from '../../../lib/api/middleware/apiMiddleware';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../../../../../packages/inventory/src/test-utils/inventoryTestDatabase';
import { wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';

const NOT_FOUND = { error: 'Asset not found' };
const UPDATE_DENIED = { error: 'Permission denied: Cannot update assets' };

type ActionName = 'getAssetRmmData' | 'refreshAssetRmmData' | 'triggerRmmReboot' | 'triggerRmmScript'
  | 'getAssetRemoteControlTypes' | 'getAssetRemoteControlUrl';

const ACTIONS: Record<ActionName, (assetId: string) => Promise<unknown>> = {
  getAssetRmmData: (id) => getAssetRmmData(id),
  refreshAssetRmmData: (id) => refreshAssetRmmData(id),
  triggerRmmReboot: (id) => triggerRmmReboot(id),
  triggerRmmScript: (id) => triggerRmmScript(id, 'script-1'),
  getAssetRemoteControlTypes: (id) => getAssetRemoteControlTypes(id),
  getAssetRemoteControlUrl: (id) => getAssetRemoteControlUrl(id, 'splashtop'),
};
const ACTION_NAMES = Object.keys(ACTIONS) as ActionName[];

/** How each action answers for an asset that is missing, or that the caller may not read. */
const AS_MISSING: Record<ActionName, unknown> = {
  getAssetRmmData: { value: null },
  refreshAssetRmmData: NOT_FOUND,
  triggerRmmReboot: NOT_FOUND,
  triggerRmmScript: NOT_FOUND,
  getAssetRemoteControlTypes: { value: [] },
  getAssetRemoteControlUrl: NOT_FOUND,
};

const outcome = async (run: () => Promise<unknown>): Promise<{ value?: unknown; error?: string }> => {
  try {
    return { value: await run() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
};

describe('asset RMM actions: per-asset authorization', () => {
  let clientA: string;
  let clientB: string;
  let teamId: string;
  let assetA: string;
  let assetB: string;
  let teamAsset: string;
  let restricted: any;
  let unrestricted: any;
  let teamTech: any;
  let portalUser: any;

  const db = () => tenantDb(holder.knex, holder.tenant);

  async function createUserWithPermissions(userType: 'internal' | 'client', extra: Record<string, unknown> = {}): Promise<any> {
    const userId = randomUUID();
    await db().table('users').insert({
      tenant: holder.tenant, user_id: userId, username: `rmm-authz-${userId}`, email: `${userId}@example.invalid`,
      hashed_password: 'not-a-login-credential', user_type: userType, first_name: 'Rmm', last_name: 'Operator', ...extra,
    });
    const roleId = randomUUID();
    await db().table('roles').insert({
      tenant: holder.tenant, role_id: roleId, role_name: `rmm-${roleId.slice(0, 8)}`,
      msp: userType === 'internal', client: userType === 'client',
    });
    // The catalog's asset permissions are MSP-only; the portal user holds them too, as a misassigned role would.
    for (const action of ['read', 'update']) {
      let permission = await db().table('permissions').where({ resource: 'asset', action, msp: true }).first('permission_id');
      if (!permission) {
        permission = { permission_id: randomUUID() };
        await db().table('permissions').insert({
          tenant: holder.tenant, permission_id: permission.permission_id, resource: 'asset', action, msp: true, client: false,
        });
      }
      await db().table('role_permissions').insert({ tenant: holder.tenant, role_id: roleId, permission_id: permission.permission_id });
    }
    await db().table('user_roles').insert({ tenant: holder.tenant, user_id: userId, role_id: roleId });
    return db().table('users').where({ user_id: userId }).first();
  }

  async function assignBundle(
    target: { type: 'user' | 'api_key'; id: string },
    rules: Array<{ action: 'read' | 'update'; templateKey: string; config?: Record<string, unknown> }>,
  ): Promise<void> {
    const actorUserId = unrestricted.user_id;
    const { bundleId, revisionId } = await createAuthorizationBundle(holder.knex, {
      tenant: holder.tenant, name: `rmm-authz-${randomUUID()}`, actorUserId,
    });
    for (const rule of rules) {
      await upsertBundleRule(holder.knex, {
        tenant: holder.tenant, bundleId, revisionId, resourceType: 'asset', action: rule.action,
        templateKey: rule.templateKey, config: rule.config ?? {}, actorUserId,
      });
    }
    await publishBundleRevision(holder.knex as any, { tenant: holder.tenant, bundleId, revisionId, actorUserId });
    await createBundleAssignment(holder.knex, {
      tenant: holder.tenant, bundleId, targetType: target.type, targetId: target.id, actorUserId,
    });
  }

  const onlyClientA = () => (['read', 'update'] as const).map((action) => ({
    action, templateKey: 'selected_clients', config: { selectedClientIds: [clientA] },
  }));

  async function createAsset(clientId: string, deviceId: string): Promise<string> {
    const assetId = randomUUID();
    const now = new Date().toISOString();
    await insertTestAssets(holder.knex, {
      tenant: holder.tenant, asset_id: assetId, asset_type: 'workstation', client_id: clientId,
      asset_tag: `RMM-${assetId.slice(0, 8)}`, name: `pc-${deviceId}`, serial_number: `S-${assetId.slice(0, 8)}`,
      status: 'active', created_at: now, updated_at: now,
      rmm_provider: 'tacticalrmm', rmm_device_id: deviceId, agent_status: 'online', last_seen_at: now, last_rmm_sync_at: now,
    });
    await db().table('workstation_assets').insert({
      tenant: holder.tenant, asset_id: assetId, current_user: `user-of-${deviceId}`, lan_ip: '10.0.0.21', uptime_seconds: 60,
    });
    return assetId;
  }

  const rows = async (assetId: string) => ({
    asset: await db().table('assets').where({ asset_id: assetId }).first(),
    extension: await db().table('workstation_assets').where({ asset_id: assetId }).first(),
  });

  /** What the caller got, and everything that reached the provider layer while they got it. */
  async function observe(run: () => Promise<unknown>) {
    provider.calls.length = 0;
    const result = await outcome(run);
    return { result, providerCalls: [...provider.calls] };
  }
  const refused = (result: unknown) => ({ result, providerCalls: [] });

  async function expectAllSucceed(assetId: string, deviceId: string): Promise<void> {
    const vitals = expect.objectContaining({ provider: 'tacticalrmm', lan_ip: '10.0.0.21' });
    const reached = (op: string) => [{ op: 'resolve' }, { op, deviceId }];
    const expected: Record<ActionName, unknown> = {
      getAssetRmmData: { result: { value: vitals }, providerCalls: [] },
      refreshAssetRmmData: { result: { value: vitals }, providerCalls: reached('refresh') },
      triggerRmmReboot: { result: { value: expect.objectContaining({ success: true }) }, providerCalls: reached('reboot') },
      triggerRmmScript: { result: { value: expect.objectContaining({ success: true, jobId: 'job-1' }) }, providerCalls: reached('runScript') },
      getAssetRemoteControlTypes: { result: { value: ['splashtop'] }, providerCalls: reached('remoteControlTypes') },
      getAssetRemoteControlUrl: { result: { value: `https://remote.example/${deviceId}` }, providerCalls: reached('remoteControlUrl') },
    };
    for (const name of ACTION_NAMES) {
      expect(await observe(() => ACTIONS[name](assetId)), name).toEqual(expected[name]);
    }
  }

  beforeAll(async () => {
    wireLocalTestDbEnv();
    holder.knex = knexLib({ client: 'pg', connection: getInventoryTestDatabaseConnection(), pool: { min: 1, max: 4 } });
    holder.tenant = await createInventoryTestTenant(holder.knex);

    clientA = (await db().table('clients').first('client_id')).client_id;
    clientB = randomUUID();
    await db().table('clients').insert({ tenant: holder.tenant, client_id: clientB, client_name: 'Excluded client' });

    unrestricted = await createUserWithPermissions('internal');
    restricted = await createUserWithPermissions('internal');
    teamTech = await createUserWithPermissions('internal');
    const contactId = randomUUID();
    await db().table('contacts').insert({
      tenant: holder.tenant, contact_name_id: contactId, client_id: clientA, full_name: 'Portal Person',
      contact_kind: 'person', email: `${contactId}@example.invalid`,
    });
    portalUser = await createUserWithPermissions('client', { contact_id: contactId });

    teamId = randomUUID();
    await db().table('teams').insert({ tenant: holder.tenant, team_id: teamId, team_name: 'Asset team', manager_id: unrestricted.user_id });
    await db().table('team_members').insert({ tenant: holder.tenant, team_id: teamId, user_id: teamTech.user_id });

    await assignBundle({ type: 'user', id: restricted.user_id }, onlyClientA());
    await assignBundle({ type: 'user', id: teamTech.user_id }, [{ action: 'update', templateKey: 'same_team' }]);

    assetA = await createAsset(clientA, 'agent-a');
    assetB = await createAsset(clientB, 'agent-b');
    teamAsset = await createAsset(clientA, 'agent-team');
  }, 300_000);

  afterAll(async () => { await holder.knex?.destroy(); }, 180_000);

  beforeEach(() => { holder.user = restricted; });

  describe('restricted technician, asset of an excluded client', () => {
    it.each(ACTION_NAMES)('%s answers as for a missing asset and never reaches the provider', async (name) => {
      const before = await rows(assetB);
      expect(await observe(() => ACTIONS[name](assetB))).toEqual(refused(AS_MISSING[name]));
      expect(await rows(assetB)).toEqual(before);
    });

    it.each(ACTION_NAMES)('%s gives the same answer for a random asset id', async (name) => {
      const excluded = await observe(() => ACTIONS[name](assetB));
      const missing = await observe(() => ACTIONS[name](randomUUID()));
      expect(missing).toEqual(refused(AS_MISSING[name]));
      expect(excluded).toEqual(missing);
    });

    it('getAssetRmmDataForApi refuses without relying on the route gate', async () => {
      expect(await observe(() => getAssetRmmDataForApi(assetB))).toEqual(refused({ value: null }));
    });

    it('refreshAssetRmmDataForApi refuses without relying on the route gate', async () => {
      const before = await rows(assetB);
      expect(await observe(() => refreshAssetRmmDataForApi(assetB))).toEqual(refused(NOT_FOUND));
      expect(await rows(assetB)).toEqual(before);
    });
  });

  it('allows the restricted technician every action on an in-scope asset', async () => {
    await expectAllSucceed(assetA, 'agent-a');
  });

  it('allows an unrestricted technician the excluded asset, so the bundle is what refuses it', async () => {
    holder.user = unrestricted;
    await expectAllSucceed(assetB, 'agent-b');
  });

  describe('read allowed, update narrowed to the same team', () => {
    beforeEach(() => { holder.user = teamTech; });

    it('loads vitals but refuses every update action until the asset belongs to the team', async () => {
      const before = await rows(teamAsset);
      expect(await observe(() => getAssetRmmData(teamAsset))).toEqual({
        result: { value: expect.objectContaining({ current_user: 'user-of-agent-team' }) }, providerCalls: [],
      });
      const denied: Array<[ActionName, unknown]> = [
        ['refreshAssetRmmData', UPDATE_DENIED],
        ['triggerRmmReboot', UPDATE_DENIED],
        ['triggerRmmScript', UPDATE_DENIED],
        ['getAssetRemoteControlTypes', { value: [] }],
        ['getAssetRemoteControlUrl', UPDATE_DENIED],
      ];
      for (const [name, result] of denied) {
        expect(await observe(() => ACTIONS[name](teamAsset)), name).toEqual(refused(result));
      }
      expect(await rows(teamAsset)).toEqual(before);

      await db().table('asset_associations').insert({
        tenant: holder.tenant, asset_id: teamAsset, entity_type: 'team', entity_id: teamId, created_by: unrestricted.user_id,
      });
      try {
        await expectAllSucceed(teamAsset, 'agent-team');
      } finally {
        await db().table('asset_associations').where({ asset_id: teamAsset }).del();
      }
    });

    it('answers 403 on REST reboot', async () => {
      provider.calls.length = 0;
      const response = await rebootRoute(
        new Request(`http://localhost/api/v1/assets/${teamAsset}/rmm/reboot`, { method: 'POST' }),
        { params: Promise.resolve({ id: teamAsset }) },
      );
      expect({ status: response.status, providerCalls: provider.calls }).toEqual({ status: 403, providerCalls: [] });
    });
  });

  it('refuses a client-portal user their own client\'s asset', async () => {
    holder.user = portalUser;
    const before = await rows(assetA);
    for (const name of ACTION_NAMES) {
      const { result, providerCalls } = await observe(() => ACTIONS[name](assetA));
      expect(result.error, name).toMatch(/^Permission denied/);
      expect(providerCalls, name).toEqual([]);
    }
    expect(await rows(assetA)).toEqual(before);
  });

  describe('API key with its own bundle, owned by an unrestricted technician', () => {
    beforeEach(() => { holder.user = unrestricted; });

    async function createApiKey(rules: Parameters<typeof assignBundle>[1]): Promise<string> {
      const apiKeyId = randomUUID();
      await db().table('api_keys').insert({
        tenant: holder.tenant, api_key_id: apiKeyId, api_key: `test-${randomUUID()}`, user_id: unrestricted.user_id,
        active: true, description: 'client A only',
      });
      await assignBundle({ type: 'api_key', id: apiKeyId }, rules);
      return apiKeyId;
    }

    /** Runs `fn` the way `runWithApiKeyOrSession` does: as the key's owner, stamped by REST authentication. */
    async function asApiKey<T>(apiKeyId: string, fn: () => Promise<T>): Promise<T> {
      const context = await buildAuthenticatedApiContext({ user_id: unrestricted.user_id, tenant: holder.tenant, api_key_id: apiKeyId });
      return runWithApiKeyUser(context.user as any, fn);
    }

    it('refuses every action on a client the key excludes', async () => {
      const apiKeyId = await createApiKey(onlyClientA());
      const before = await rows(assetB);
      for (const name of ACTION_NAMES) {
        expect(await asApiKey(apiKeyId, () => observe(() => ACTIONS[name](assetB))), name).toEqual(refused(AS_MISSING[name]));
      }
      expect(await rows(assetB)).toEqual(before);
      expect((await asApiKey(apiKeyId, () => observe(() => getAssetRemoteControlUrl(assetA, 'splashtop')))).result)
        .toEqual({ value: 'https://remote.example/agent-a' });
    });

    it.each([
      ['reboot', rebootRoute],
      ['refresh', refreshRoute],
    ] as const)('answers 403 on REST %s when the key only narrows update', async (command, route) => {
      const apiKeyId = await createApiKey([
        { action: 'update', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
      ]);
      const post = (assetId: string) => route(
        new Request(`http://localhost/api/v1/assets/${assetId}/rmm/${command}`, { method: 'POST', headers: { 'x-api-key': apiKeyId } }),
        { params: Promise.resolve({ id: assetId }) },
      );
      provider.calls.length = 0;
      const response = await post(assetB);
      expect({ status: response.status, providerCalls: provider.calls }).toEqual({ status: 403, providerCalls: [] });
      expect((await post(assetA)).status).toBe(200);
    });
  });
});
