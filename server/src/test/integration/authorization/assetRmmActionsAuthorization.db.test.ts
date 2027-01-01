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
  const authenticateApiKeyRequest = async (request: any) => {
    request.context = await buildAuthenticatedApiContext({
      user_id: holder.user.user_id, tenant: holder.tenant, api_key_id: request.headers.get('x-api-key'),
    });
    return request;
  };
  return {
    authenticateApiKeyRequest,
    withApiKeyAuth: async (handler: (request: any) => Promise<Response>) => async (request: Request) =>
      handler(await authenticateApiKeyRequest(request)),
  };
});
const datto = vi.hoisted(() => ({ discovered: [] as string[] }));
vi.mock('../../../../../ee/server/src/lib/integrations/datto/siteSync', () => ({
  runDattoRmmSiteSync: async () => ({ success: true, created_site_uids: datto.discovered }),
}));
vi.mock('../../../../../ee/server/src/lib/integrations/datto/deviceSync', () => ({
  runDattoRmmDeviceSync: async () => ({ success: true, items_processed: 0 }),
}));
vi.mock('@alga-psa/jobs/handlers/rmmAlertPollingHandlers', async () => {
  const { dattoRmmDeviceSyncStrategy } = await import('../../../../../ee/server/src/lib/integrations/datto/deviceSyncStrategy');
  return {
    ensureRmmDeviceSyncStrategies: async () => {},
    getRmmDeviceSyncStrategy: () => dattoRmmDeviceSyncStrategy,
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

const secrets = vi.hoisted(() => {
  const stored = new Map<string, string>();
  return {
    stored,
    getTenantSecret: vi.fn(async (tenant: string) => stored.get(tenant)),
    setTenantSecret: vi.fn(async (tenant: string, _name: string, value: string) => { stored.set(tenant, value); }),
    deleteTenantSecret: vi.fn(async (tenant: string) => { stored.delete(tenant); }),
  };
});
vi.mock('@alga-psa/core/secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/secrets')>()),
  getSecretProviderInstance: async () => secrets,
}));
vi.mock('@alga-psa/integrations/lib/rmm/tacticalrmm/syncSingleAgent', () => ({
  syncTacticalSingleAgentForTenant: vi.fn(async () => undefined),
}));

import {
  getTacticalRmmWebhookInfo,
  listTacticalRmmOrganizationMappings,
  rotateTacticalRmmWebhookSecret,
  updateTacticalRmmOrganizationMapping,
} from '@alga-psa/integrations/actions/integrations/tacticalRmmActions';
import {
  countRmmOrganizationAssets,
  listRmmSignedInUsers,
  mapRmmSignedInUserToContact,
} from '@alga-psa/integrations/actions/integrations/rmmUserMappingActions';
import { listSignedInUsersForOrganization } from '@alga-psa/shared/rmm/signedInUserMappings';
import { POST as tacticalWebhook } from '../../../app/api/webhooks/tacticalrmm/route';
import { rotateTacticalWebhookSecrets } from '../../../../../scripts/rotate-tactical-webhook-secrets';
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
  canUseAssetRmmOperation,
  triggerRmmReboot,
  triggerRmmScript,
} from '@alga-psa/integrations/actions/integrations/assetRmmActions';
import { getAssetRmmDataForApi, refreshAssetRmmDataForApi } from '@alga-psa/integrations/lib/rmm/assetRmmApi';
import { dattoRmmDeviceSyncStrategy } from '../../../../../ee/server/src/lib/integrations/datto/deviceSyncStrategy';
import { POST as syncRoute } from '../../../app/api/v1/integrations/rmm/[provider]/sync/route';
import { POST as scriptRoute } from '../../../app/api/v1/assets/[id]/rmm/script/route';
import { GET as remoteRoute } from '../../../app/api/v1/assets/[id]/rmm/remote-control/route';
import { POST as rebootRoute } from '../../../app/api/v1/assets/[id]/rmm/reboot/route';
import { POST as refreshRoute } from '../../../app/api/v1/assets/[id]/rmm/refresh/route';
import { buildAuthenticatedApiContext } from '../../../lib/api/middleware/apiMiddleware';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../../../../../packages/inventory/src/test-utils/inventoryTestDatabase';
import { wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';

const NOT_FOUND = { error: 'Asset not found' };
const FORBIDDEN = { success: false, error: 'Forbidden', code: 'forbidden' };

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
  let scopedSettings: any;
  let clientScopedSettings: any;
  let settingsReader: any;
  let settingsWithoutAssetRead: any;
  let mappingId: string;
  let hiddenMappingId: string;
  let integrationId: string;
  let contactId: string;
  let clientB: string;
  let teamId: string;
  let assetA: string;
  let assetB: string;
  let teamAsset: string;
  let restricted: any;
  let unrestricted: any;
  let clientUpdateOnly: any;
  let teamTech: any;
  let portalUser: any;

  const db = () => tenantDb(holder.knex, holder.tenant);

  async function createUserWithPermissions(userType: 'internal' | 'client', extra: Record<string, unknown> = {}, settingsWrite = true, assetRead = true, contactRead = false): Promise<any> {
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
    for (const [resource, action] of [['asset', 'read'], ['asset', 'update'], ['rmm', 'execute_command'], ['system_settings', 'read'], ['system_settings', 'update'], ['contact', 'read']]) {
      if (resource === 'system_settings' && action === 'update' && !settingsWrite) continue;
      if (resource === 'asset' && action === 'read' && !assetRead) continue;
      if (resource === 'contact' && !contactRead) continue;
      let permission = await db().table('permissions').where({ resource, action, msp: true }).first('permission_id');
      if (!permission) {
        permission = { permission_id: randomUUID() };
        await db().table('permissions').insert({
          tenant: holder.tenant, permission_id: permission.permission_id, resource, action, msp: true, client: false,
        });
      }
      await db().table('role_permissions').insert({ tenant: holder.tenant, role_id: roleId, permission_id: permission.permission_id });
    }
    await db().table('user_roles').insert({ tenant: holder.tenant, user_id: userId, role_id: roleId });
    return db().table('users').where({ user_id: userId }).first();
  }

  async function assignBundle(
    target: { type: 'user' | 'api_key'; id: string },
    rules: Array<{ action: 'read' | 'update'; templateKey: string; resourceType?: string; config?: Record<string, unknown> }>,
  ): Promise<void> {
    const actorUserId = unrestricted.user_id;
    const { bundleId, revisionId } = await createAuthorizationBundle(holder.knex, {
      tenant: holder.tenant, name: `rmm-authz-${randomUUID()}`, actorUserId,
    });
    for (const rule of rules) {
      await upsertBundleRule(holder.knex, {
        tenant: holder.tenant, bundleId, revisionId, resourceType: rule.resourceType ?? 'asset', action: rule.action,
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

    unrestricted = await createUserWithPermissions('internal', {}, true, true, true);
    restricted = await createUserWithPermissions('internal');
    teamTech = await createUserWithPermissions('internal');
    clientUpdateOnly = await createUserWithPermissions('internal');
    scopedSettings = await createUserWithPermissions('internal');
    clientScopedSettings = await createUserWithPermissions('internal');
    settingsReader = await createUserWithPermissions('internal', {}, false);
    settingsWithoutAssetRead = await createUserWithPermissions('internal', {}, false, false);
    contactId = randomUUID();
    await db().table('contacts').insert({
      tenant: holder.tenant, contact_name_id: contactId, client_id: clientA, full_name: 'Portal Person',
      contact_kind: 'person', email: 'portal.fixture@example.invalid',
    });
    portalUser = await createUserWithPermissions('client', { contact_id: contactId });

    teamId = randomUUID();
    await db().table('teams').insert({ tenant: holder.tenant, team_id: teamId, team_name: 'Asset team', manager_id: unrestricted.user_id });
    await db().table('team_members').insert({ tenant: holder.tenant, team_id: teamId, user_id: teamTech.user_id });

    await assignBundle({ type: 'user', id: restricted.user_id }, onlyClientA());
    await assignBundle({ type: 'user', id: teamTech.user_id }, [{ action: 'update', templateKey: 'same_team' }]);

    await assignBundle({ type: 'user', id: clientUpdateOnly.user_id }, [
      { action: 'update', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);

    assetA = await createAsset(clientA, 'agent-a');
    assetB = await createAsset(clientB, 'agent-b');
    teamAsset = await createAsset(clientA, 'agent-team');
    await assignBundle({ type: 'user', id: scopedSettings.user_id }, onlyClientA().flatMap((rule) => [
      rule, { ...rule, resourceType: 'rmm_integration' },
    ]));
    await assignBundle({ type: 'user', id: clientScopedSettings.user_id }, [{
      action: 'read', resourceType: 'client', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] },
    }]);
    integrationId = randomUUID();
    mappingId = randomUUID();
    hiddenMappingId = randomUUID();
    await db().table('rmm_integrations').insert({
      tenant: holder.tenant, integration_id: integrationId, provider: 'tacticalrmm', is_active: true,
    });
    await db().table('rmm_organization_mappings').insert([
      { tenant: holder.tenant, integration_id: integrationId, mapping_id: mappingId, client_id: clientA, external_organization_id: 'visible' },
      { tenant: holder.tenant, integration_id: integrationId, mapping_id: hiddenMappingId, client_id: clientB, external_organization_id: 'hidden' },
    ]);
    await db().table('assets').whereIn('asset_id', [assetA, assetB]).update({ rmm_organization_id: 'visible' });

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

  it('allows cached telemetry for a client excluded only from asset updates', async () => {
    holder.user = clientUpdateOnly;
    const before = await rows(assetB);
    expect(await observe(() => getAssetRmmData(assetB))).toEqual({
      result: { value: expect.objectContaining({ provider: 'tacticalrmm' }) }, providerCalls: [],
    });
    for (const name of ACTION_NAMES.filter((action) => action !== 'getAssetRmmData')) {
      expect(await observe(() => ACTIONS[name](assetB))).toEqual(refused(AS_MISSING[name]));
    }
    expect(await rows(assetB)).toEqual(before);
    for (const operation of ['rmm_command', 'rmm_refresh'] as const) {
      expect(await observe(() => canUseAssetRmmOperation(assetB, operation))).toEqual(refused({ value: false }));
      expect(await observe(() => canUseAssetRmmOperation(assetA, operation))).toEqual(refused({ value: true }));
    }
    await expectAllSucceed(assetA, 'agent-a');
  });

  describe('read allowed, update narrowed to the same team', () => {
    beforeEach(() => { holder.user = teamTech; });

    it('loads vitals but refuses every update action until the asset belongs to the team', async () => {
      const before = await rows(teamAsset);
      expect(await observe(() => getAssetRmmData(teamAsset))).toEqual({
        result: { value: expect.objectContaining({ current_user: 'user-of-agent-team' }) }, providerCalls: [],
      });
      const denied: Array<[ActionName, unknown]> = [
        ['refreshAssetRmmData', NOT_FOUND],
        ['triggerRmmReboot', NOT_FOUND],
        ['triggerRmmScript', NOT_FOUND],
        ['getAssetRemoteControlTypes', { value: [] }],
        ['getAssetRemoteControlUrl', NOT_FOUND],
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

    it('denies REST reboot', async () => {
      provider.calls.length = 0;
      const response = await rebootRoute(
        new Request(`http://localhost/api/v1/assets/${teamAsset}/rmm/reboot`, { method: 'POST' }),
        { params: Promise.resolve({ id: teamAsset }) },
      );
      expect(response.status).toBe(404);
      expect(provider.calls).toEqual([]);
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

  it('T004 leaves mapping and assets unchanged when an organization contains an excluded device', async () => {
    const profile = randomUUID();
    const group = randomUUID();
    await db().table('client_billing_profiles').insert({
      tenant: holder.tenant, billing_profile_id: profile, client_id: clientA, name: 'RMM fixture profile', is_default: true,
    });
    await db().table('assets').where({ asset_id: assetA }).update({
      billing_profile_id: profile, contact_name_id: contactId, location: 'Fixture cabinet',
    });
    await db().table('asset_groups').insert({
      tenant: holder.tenant, group_id: group, client_id: clientA, name: 'RMM fixture group',
    });
    await db().table('asset_group_members').insert({ tenant: holder.tenant, group_id: group, asset_id: assetA });
    const members = await db().table('asset_group_members').where({ group_id: group }).select();
    holder.user = clientUpdateOnly;
    const before = await Promise.all([rows(assetA), rows(assetB)]);
    const row = await db().table('rmm_organization_mappings').where({ mapping_id: mappingId }).first();
    const history = await db().table('asset_history').whereIn('asset_id', [assetA, assetB]).select();
    const result = await updateTacticalRmmOrganizationMapping({ mappingId, clientId: clientB });
    expect(result.success).toBe(false);
    expect(await Promise.all([rows(assetA), rows(assetB)])).toEqual(before);
    expect(await db().table('rmm_organization_mappings').where({ mapping_id: mappingId }).first()).toEqual(row);
    expect(await db().table('asset_history').whereIn('asset_id', [assetA, assetB]).select()).toEqual(history);
    holder.user = unrestricted;
    expect((await updateTacticalRmmOrganizationMapping({ mappingId, clientId: clientB, defaultContactId: contactId })).success).toBe(false);
    expect((await updateTacticalRmmOrganizationMapping({ mappingId, clientId: clientB, billingProfileId: profile })).success).toBe(false);
    expect(await db().table('rmm_organization_mappings').where({ mapping_id: mappingId }).first()).toEqual(row);
    expect(await db().table('asset_group_members').where({ group_id: group }).select()).toEqual(members);
    expect(await Promise.all([rows(assetA), rows(assetB)])).toEqual(before);
  });

  it('T004 refuses a narrowed integration at either end of a mapping change and allows an authorized move', async () => {
    holder.user = scopedSettings;
    const missing = await updateTacticalRmmOrganizationMapping({ mappingId: randomUUID(), clientId: clientA });
    expect(missing).toEqual({ success: false, error: 'Mapping not found' });
    expect(await updateTacticalRmmOrganizationMapping({ mappingId: hiddenMappingId, clientId: clientA })).toEqual(missing);
    expect(await updateTacticalRmmOrganizationMapping({ mappingId, clientId: clientB })).toEqual(missing);

    holder.user = unrestricted;
    const isolatedMapping = randomUUID();
    const isolatedAsset = await createAsset(clientA, 'isolated-move');
    await db().table('assets').where({ asset_id: isolatedAsset }).update({ rmm_organization_id: 'isolated' });
    await db().table('rmm_organization_mappings').insert({
      tenant: holder.tenant, integration_id: integrationId, mapping_id: isolatedMapping,
      client_id: clientA, external_organization_id: 'isolated',
    });
    expect(await updateTacticalRmmOrganizationMapping({ mappingId: isolatedMapping, clientId: clientB })).toEqual({ success: true });
    expect((await rows(isolatedAsset)).asset.client_id).toBe(clientB);
    expect(await db().table('asset_history').where({ asset_id: isolatedAsset }).first('change_type'))
      .toEqual({ change_type: 'updated' });
  });

  it('T006 filters organization mapping ids, telemetry and counts by the authorized records', async () => {
    holder.user = scopedSettings;
    expect((await listTacticalRmmOrganizationMappings()).mappings?.map((row) => row.mapping_id)).toEqual([mappingId]);
    expect(await countRmmOrganizationAssets({ mappingId: hiddenMappingId })).toEqual({ success: false, error: 'Mapping not found' });
    expect(await listRmmSignedInUsers({ mappingId: hiddenMappingId })).toEqual({ success: false, error: 'Mapping not found' });
    expect(await countRmmOrganizationAssets({ mappingId })).toMatchObject({ success: true, count: 1 });
    await db().table('workstation_assets').where({ asset_id: assetA }).update({ current_user: 'portal.fixture@example.invalid' });
    const result = await listRmmSignedInUsers({ mappingId });
    expect(result.users).toEqual([expect.objectContaining({ deviceCount: 1, contactId: null, contactName: null })]);
    holder.user = unrestricted;
    expect((await listRmmSignedInUsers({ mappingId })).users).toContainEqual(
      expect.objectContaining({ contactId, contactName: 'Portal Person' }),
    );
    holder.user = settingsWithoutAssetRead;
    expect(await listRmmSignedInUsers({ mappingId })).toEqual({ success: false, error: 'Forbidden' });
    expect(await countRmmOrganizationAssets({ mappingId })).toEqual({ success: false, error: 'Forbidden' });
    const refusal = new Error('Listing scope refused');
    const queries: string[] = [];
    const observeQuery = (query: { sql: string }) => queries.push(query.sql);
    holder.knex.on('query', observeQuery);
    try {
      await expect(listSignedInUsersForOrganization(holder.knex, holder.tenant, {
        integrationId, externalOrganizationId: 'visible', authorize: async () => { throw refusal; },
      })).rejects.toBe(refusal);
      // @ts-expect-error A caller cannot omit listing authorization.
      await expect(listSignedInUsersForOrganization(holder.knex, holder.tenant, { integrationId, externalOrganizationId: 'visible' }))
        .rejects.toThrow('Permission denied');
    } finally {
      holder.knex.off('query', observeQuery);
    }
    expect(queries.join(' ')).not.toContain('current_user');
  });

  async function webhook(secret: string, tenant = holder.tenant) {
    return tacticalWebhook(new Request(`http://localhost/api/webhooks/tacticalrmm?tenant=${tenant}`, {
      method: 'POST',
      headers: { 'X-Alga-Webhook-Secret': secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: 'fixture-agent', event: 'resolve', alert_id: randomUUID() }),
    }));
  }

  it('T007 requires settings update and global authorization before touching secret storage', async () => {
    secrets.stored.set(holder.tenant, 'old-test-value');
    secrets.getTenantSecret.mockClear();
    secrets.setTenantSecret.mockClear();
    for (const user of [settingsReader, scopedSettings, clientScopedSettings, portalUser]) {
      holder.user = user;
      expect(await getTacticalRmmWebhookInfo()).toEqual(FORBIDDEN);
      expect(await rotateTacticalRmmWebhookSecret()).toEqual(FORBIDDEN);
    }
    expect(secrets.getTenantSecret).not.toHaveBeenCalled();
    expect(secrets.setTenantSecret).not.toHaveBeenCalled();
    holder.user = unrestricted;
    expect((await getTacticalRmmWebhookInfo()).webhook?.secret).toBe('old-test-value');
    const rotated = (await rotateTacticalRmmWebhookSecret()).webhook?.secret;
    expect(rotated).toBeTruthy();
    expect((await webhook('old-test-value')).status).toBe(401);
    expect((await webhook(rotated!)).status).toBe(200);
  });

  it('T007 answers not-configured only to a caller who could manage the secret', async () => {
    const configuredTenant = holder.tenant;
    const row = await db().table('rmm_integrations').where({ integration_id: integrationId }).first();
    const mappings = await db().table('rmm_organization_mappings').where({ integration_id: integrationId });
    await db().table('rmm_organization_mappings').where({ integration_id: integrationId }).del();
    await db().table('rmm_integrations').where({ integration_id: integrationId }).del();
    secrets.stored.set(configuredTenant, 'leftover-test-value');
    secrets.getTenantSecret.mockClear();
    secrets.setTenantSecret.mockClear();
    try {
      for (const user of [settingsReader, scopedSettings, clientScopedSettings, portalUser]) {
        holder.user = user;
        expect(await getTacticalRmmWebhookInfo()).toEqual(FORBIDDEN);
        expect(await rotateTacticalRmmWebhookSecret()).toEqual(FORBIDDEN);
      }
      holder.user = unrestricted;
      const notConfigured = { success: false, error: 'Tactical RMM is not configured.', code: 'not_configured' };
      expect(await getTacticalRmmWebhookInfo()).toEqual(notConfigured);
      expect(await rotateTacticalRmmWebhookSecret()).toEqual(notConfigured);
      expect(secrets.getTenantSecret).not.toHaveBeenCalled();
      expect(secrets.setTenantSecret).not.toHaveBeenCalled();
    } finally {
      await db().table('rmm_integrations').insert(row);
      await db().table('rmm_organization_mappings').insert(mappings);
    }
  });

  it('T013 previews, rotates idempotently, isolates failures and invalidates through the secret provider', async () => {
    const second = await createInventoryTestTenant(holder.knex);
    const empty = await createInventoryTestTenant(holder.knex);
    await holder.knex('rmm_integrations').insert([
      { tenant: second, provider: 'tacticalrmm' },
      { tenant: empty, provider: 'tacticalrmm' },
    ]);
    const tenants = [holder.tenant, second, empty, randomUUID()];
    secrets.stored.clear();
    secrets.stored.set(holder.tenant, 'legacy-fixture-a');
    secrets.stored.set(second, 'legacy-fixture-b');
    secrets.setTenantSecret.mockClear();
    const lines: string[] = [];
    const report = (message: string) => lines.push(message);
    expect(await rotateTacticalWebhookSecrets(tenants, secrets, { apply: false, mode: 'rotate' }, report)).toBe(0);
    expect(lines).toHaveLength(2);
    expect(secrets.setTenantSecret).not.toHaveBeenCalled();

    secrets.setTenantSecret.mockRejectedValueOnce(new Error('legacy-fixture-a'));
    expect(await rotateTacticalWebhookSecrets(tenants, secrets, { apply: true, mode: 'rotate' }, report)).toBe(1);
    expect(secrets.stored.get(second)).not.toBe('legacy-fixture-b');
    expect(await rotateTacticalWebhookSecrets(tenants, secrets, { apply: true, mode: 'rotate' }, report)).toBe(0);
    const a = secrets.stored.get(holder.tenant)!;
    const b = secrets.stored.get(second)!;
    expect(a).not.toBe(b);
    expect((await webhook('legacy-fixture-a')).status).toBe(401);
    expect((await webhook(a)).status).toBe(200);
    expect((await webhook('legacy-fixture-b', second)).status).toBe(401);
    expect((await webhook(b, second)).status).toBe(200);
    const calls = secrets.setTenantSecret.mock.calls.length;
    await rotateTacticalWebhookSecrets(tenants, secrets, { apply: true, mode: 'rotate' }, report);
    expect(secrets.setTenantSecret).toHaveBeenCalledTimes(calls);
    expect(await rotateTacticalWebhookSecrets(tenants, secrets, { apply: true, mode: 'invalidate' }, report)).toBe(0);
    expect((await webhook(a)).status).toBe(401);
    expect((await webhook(b, second)).status).toBe(401);
    expect(secrets.stored.size).toBe(0);
    for (const value of ['legacy-fixture-a', 'legacy-fixture-b', a, b]) expect(lines.join(' ')).not.toContain(value);
    const runbook = await import('node:fs/promises').then((fs) => fs.readFile(
      new URL('../../../../../docs/runbooks/tactical-rmm-webhook-secret-rotation.md', import.meta.url), 'utf8',
    ));
    for (const text of ['scripts/rotate-tactical-webhook-secrets.ts', '--apply', 're-paste', 'Verification', 'Rollback']) {
      expect(runbook).toContain(text);
    }
  });

  describe('API key with its own bundle, owned by an unrestricted technician', () => {
    beforeEach(() => { holder.user = unrestricted; });

    async function createApiKey(rules: Parameters<typeof assignBundle>[1]): Promise<string> {
      const apiKeyId = randomUUID();
      await db().table('api_keys').insert({
        tenant: holder.tenant, api_key_id: apiKeyId, api_key: `test-${randomUUID()}`, user_id: unrestricted.user_id,
        active: true, description: 'client A only',
      });
      if (rules.length) await assignBundle({ type: 'api_key', id: apiKeyId }, rules);
      return apiKeyId;
    }

    /** Runs `fn` the way `runWithApiKeyOrSession` does: as the key's owner, stamped by REST authentication. */
    async function asApiKey<T>(apiKeyId: string, fn: () => Promise<T>): Promise<T> {
      const context = await buildAuthenticatedApiContext({ user_id: unrestricted.user_id, tenant: holder.tenant, api_key_id: apiKeyId });
      return runWithApiKeyUser(context.user as any, fn);
    }

    it('T005 preserves Datto site and asset records for scoped API keys and allows authorized or scheduled moves', async () => {
      const dattoId = randomUUID();
      await db().table('rmm_integrations').insert({
        tenant: holder.tenant, integration_id: dattoId, provider: 'datto', is_active: true,
        settings: { autoCreateClientsForNewSites: true },
      });
      const targetClient = await db().table('clients').where({ client_id: clientA }).first('client_name');
      async function seedSite() {
        const siteId = randomUUID();
        const assetId = await createAsset(clientB, siteId);
        await db().table('rmm_organization_mappings').insert({
          tenant: holder.tenant, integration_id: dattoId, mapping_id: siteId,
          external_organization_id: siteId, external_organization_name: targetClient.client_name,
          client_id: null,
        });
        await db().table('assets').where({ asset_id: assetId }).update({
          rmm_provider: 'datto', rmm_organization_id: siteId, location: 'Datto fixture location',
        });
        return { siteId, assetId };
      }
      const apiSite = await seedSite();
      const scheduledSite = await seedSite();
      const mapping = (siteId: string) => db().table('rmm_organization_mappings').where({ mapping_id: siteId }).first();
      const history = (assetId: string) => db().table('asset_history').where({ asset_id: assetId }).select();
      const scopedKey = await createApiKey(onlyClientA());
      const allowedKey = await createApiKey([]);
      const trigger = (key: string) => syncRoute(
        new Request('http://localhost/api/v1/integrations/rmm/datto/sync', {
          method: 'POST', headers: { 'x-api-key': key },
        }) as Parameters<typeof syncRoute>[0],
        { params: Promise.resolve({ provider: 'datto' }) },
      );

      datto.discovered = [apiSite.siteId];
      const original = await Promise.all([mapping(apiSite.siteId), rows(apiSite.assetId), history(apiSite.assetId)]);
      expect((await trigger(scopedKey)).status).toBe(200);
      expect(await Promise.all([mapping(apiSite.siteId), rows(apiSite.assetId), history(apiSite.assetId)])).toEqual(original);

      expect((await trigger(allowedKey)).status).toBe(200);
      expect(await mapping(apiSite.siteId)).toMatchObject({ client_id: clientA });
      expect((await rows(apiSite.assetId)).asset).toMatchObject({ client_id: clientA, location: '' });
      expect(await history(apiSite.assetId)).toContainEqual(expect.objectContaining({ changed_by: unrestricted.user_id }));

      datto.discovered = [scheduledSite.siteId];
      await dattoRmmDeviceSyncStrategy.syncDevicesIncremental({
        tenantId: holder.tenant, integrationId: dattoId, since: new Date(0), execution: { kind: 'scheduled' },
      });
      expect(await mapping(scheduledSite.siteId)).toMatchObject({ client_id: clientA });
      expect((await rows(scheduledSite.assetId)).asset.client_id).toBe(clientA);
      expect(await history(scheduledSite.assetId)).toContainEqual(expect.objectContaining({ changed_by: null }));
    });

    it('reuses mapping authorization for signed-in-user writes under API key narrowing', async () => {
      const organization = randomUUID();
      const target = await createAsset(clientA, organization);
      await db().table('assets').where({ asset_id: target }).update({ rmm_organization_id: organization });
      await db().table('rmm_organization_mappings').insert({
        tenant: holder.tenant, integration_id: integrationId, mapping_id: organization,
        external_organization_id: organization, client_id: clientA,
      });
      const input = { mappingId: organization, rawUser: `fixture-${organization}`, contactId, assignAssetId: target };
      const countContactMappings = async () =>
        db().table('tenant_external_entity_mappings').where({ external_realm_id: integrationId, alga_entity_type: 'contact' }).count('*');
      const before = await Promise.all([rows(target), countContactMappings()]);
      for (const resourceType of ['asset', 'contact', 'rmm_integration']) {
        const key = await createApiKey([{
          resourceType, action: resourceType === 'contact' ? 'read' : 'update',
          templateKey: 'selected_clients', config: { selectedClientIds: [clientB] },
        }]);
        expect((await asApiKey(key, () => mapRmmSignedInUserToContact(input))).success, resourceType).toBe(false);
        expect(await Promise.all([rows(target), countContactMappings()])).toEqual(before);
      }

      const allowed = await createApiKey([]);
      expect(await asApiKey(allowed, () => mapRmmSignedInUserToContact(input))).toEqual({ success: true, assignedCount: 1 });
      expect((await rows(target)).asset.contact_name_id).toBe(contactId);
    });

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
      ['script', scriptRoute],
      ['remote-control', remoteRoute],
    ] as const)('denies REST %s when the key only narrows update', async (command, route) => {
      const apiKeyId = await createApiKey([
        { action: 'update', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
      ]);
      const post = (assetId: string) => route(
        new Request(`http://localhost/api/v1/assets/${assetId}/rmm/${command}`, {
          method: command === 'remote-control' ? 'GET' : 'POST',
          headers: { 'x-api-key': apiKeyId },
          ...(command === 'script' ? { body: JSON.stringify({ scriptId: 'script-1' }) } : {}),
        }),
        { params: Promise.resolve({ id: assetId }) },
      );
      provider.calls.length = 0;
      const response = await post(assetB);
      expect(response.status).toBe(404);
      expect(provider.calls).toEqual([]);
      expect((await post(assetA)).status).toBe(200);
    });
  });
});
