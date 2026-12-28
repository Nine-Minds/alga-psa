/**
 * `getNinjaOneRemoteAccessUrl` is a second path to a remote session (alga-2026-0003771): it must make the
 * same per-asset `update` decision as the asset-page actions before a NinjaOne client exists.
 *
 * Real Postgres, roles, permissions and bundles. The session, connection, tier gate and NinjaOne client
 * are replaced; nothing is sent to NinjaOne.
 */
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const holder = vi.hoisted(() => ({ knex: undefined as unknown as Knex, tenant: '', user: null as any }));
const ninja = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (fn: any) => (...args: any[]) => fn(holder.user, { tenant: holder.tenant }, ...args),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: holder.knex, tenant: holder.tenant }),
}));
vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createTenantKnex: async () => ({ knex: holder.knex, tenant: holder.tenant }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: async () => undefined }));
vi.mock('@/lib/logging/auditLog', () => ({ auditLog: async () => undefined }));
vi.mock('../../../../../ee/server/src/lib/integrations/ninjaone', () => ({
  disconnectNinjaOne: async () => undefined,
  createNinjaOneClient: async () => {
    ninja.calls.push('create');
    return {
      getDeviceLink: async (deviceId: number) => {
        ninja.calls.push(`link:${deviceId}`);
        return { url: `https://ninja.example/${deviceId}` };
      },
    };
  },
}));

import { tenantDb } from '@alga-psa/db';
import { registerBuiltinRuleResolver, unregisterBuiltinRuleResolver } from '@alga-psa/authorization/kernel';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { getNinjaOneRemoteAccessUrl } from '../../../../../ee/server/src/lib/actions/integrations/ninjaoneActions';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../../../../../packages/inventory/src/test-utils/inventoryTestDatabase';
import { wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';

const MISSING = { success: false, error: 'Asset not found. It may have been deleted or moved.' };
const NOT_PERMITTED = { success: false, error: 'You do not have permission to perform this NinjaOne action.' };

describe('NinjaOne remote access: per-asset authorization', () => {
  let clientA: string;
  let assetA: string;
  let assetB: string;
  let restricted: any;
  let unrestricted: any;
  let readOnly: any;
  let narrowed: any;
  let withoutExecute: any;

  const db = () => tenantDb(holder.knex, holder.tenant);

  async function createTechnician(actions: Array<'read' | 'update'>, canExecute = true): Promise<any> {
    const userId = randomUUID();
    await db().table('users').insert({
      tenant: holder.tenant, user_id: userId, username: `ninja-authz-${userId}`, email: `${userId}@example.invalid`,
      hashed_password: 'not-a-login-credential', user_type: 'internal', first_name: 'Ninja', last_name: 'Operator',
    });
    const roleId = randomUUID();
    await db().table('roles').insert({ tenant: holder.tenant, role_id: roleId, role_name: `ninja-${roleId.slice(0, 8)}`, msp: true, client: false });
    const grants = [
      ...actions.map((action) => ({ resource: 'asset', action })),
      ...(canExecute ? [{ resource: 'rmm', action: 'execute_command' }] : []),
    ];
    for (const { resource, action } of grants) {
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

  async function assignBundle(userId: string, action: 'read' | 'update', templateKey: string, config: Record<string, unknown> = {}) {
    const actorUserId = unrestricted.user_id;
    const { bundleId, revisionId } = await createAuthorizationBundle(holder.knex, {
      tenant: holder.tenant, name: `ninja-authz-${randomUUID()}`, actorUserId,
    });
    await upsertBundleRule(holder.knex, {
      tenant: holder.tenant, bundleId, revisionId, resourceType: 'asset', action, templateKey, config, actorUserId,
    });
    await publishBundleRevision(holder.knex as any, { tenant: holder.tenant, bundleId, revisionId, actorUserId });
    await createBundleAssignment(holder.knex, { tenant: holder.tenant, bundleId, targetType: 'user', targetId: userId, actorUserId });
  }

  async function createAsset(clientId: string, deviceId: string): Promise<string> {
    const assetId = randomUUID();
    const now = new Date().toISOString();
    await insertTestAssets(holder.knex, {
      tenant: holder.tenant, asset_id: assetId, asset_type: 'workstation', client_id: clientId,
      asset_tag: `NJ-${assetId.slice(0, 8)}`, name: `pc-${deviceId}`, serial_number: `S-${assetId.slice(0, 8)}`,
      status: 'active', created_at: now, updated_at: now, rmm_provider: 'ninjaone', rmm_device_id: deviceId,
    });
    return assetId;
  }

  async function observe(assetId: string) {
    ninja.calls.length = 0;
    const result = await getNinjaOneRemoteAccessUrl(assetId);
    return { result, ninjaCalls: [...ninja.calls] };
  }
  const refused = (result: unknown) => ({ result, ninjaCalls: [] });
  const opened = (deviceId: number) => ({
    result: { success: true, url: `https://ninja.example/${deviceId}` }, ninjaCalls: ['create', `link:${deviceId}`],
  });

  beforeAll(async () => {
    wireLocalTestDbEnv();
    holder.knex = knexLib({ client: 'pg', connection: getInventoryTestDatabaseConnection(), pool: { min: 1, max: 4 } });
    holder.tenant = await createInventoryTestTenant(holder.knex);
    clientA = (await db().table('clients').first('client_id')).client_id;
    const clientB = randomUUID();
    await db().table('clients').insert({ tenant: holder.tenant, client_id: clientB, client_name: 'Excluded client' });

    unrestricted = await createTechnician(['read', 'update']);
    restricted = await createTechnician(['read', 'update']);
    readOnly = await createTechnician(['read']);
    narrowed = await createTechnician(['read', 'update']);
    withoutExecute = await createTechnician(['read', 'update'], false);
    await assignBundle(restricted.user_id, 'read', 'selected_clients', { selectedClientIds: [clientA] });
    await assignBundle(narrowed.user_id, 'update', 'same_team');

    assetA = await createAsset(clientA, '101');
    assetB = await createAsset(clientB, '202');
  }, 300_000);

  afterAll(async () => { await holder.knex?.destroy(); }, 180_000);

  beforeEach(() => { holder.user = restricted; });

  it('answers an excluded client\'s asset like a missing one and never creates a NinjaOne client', async () => {
    expect(await observe(assetB)).toEqual(refused(MISSING));
    expect(await observe(randomUUID())).toEqual(refused(MISSING));
  });

  it('opens an in-scope asset, and the excluded one for an unrestricted technician', async () => {
    expect(await observe(assetA)).toEqual(opened(101));
    holder.user = unrestricted;
    expect(await observe(assetB)).toEqual(opened(202));
  });

  it('requires asset:update', async () => {
    holder.user = readOnly;
    expect(await observe(assetA)).toEqual(refused(NOT_PERMITTED));
  });

  it('requires rmm:execute_command and says so', async () => {
    holder.user = withoutExecute;
    expect(await observe(assetA)).toEqual(refused(NOT_PERMITTED));
  });

  it('answers a readable asset that update is narrowed away from like a missing one', async () => {
    holder.user = narrowed;
    expect(await observe(assetA)).toEqual(refused(MISSING));
  });

  it('honours the seat closure on remote access', async () => {
    holder.user = unrestricted;
    registerBuiltinRuleResolver({
      id: 'test-closes-remote-access',
      appliesTo: (input) => input.subject.userId === unrestricted.user_id,
      resolveRules: () => [],
      closedOperations: () => ['remote_access'],
    });
    try {
      expect(await observe(assetA)).toEqual(refused({
        success: false, error: 'Permission denied: Cannot run remote or RMM actions on assets',
      }));
    } finally {
      unregisterBuiltinRuleResolver('test-closes-remote-access');
    }
  });
});
