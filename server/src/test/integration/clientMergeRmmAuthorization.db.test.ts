/**
 * A client merge moves the source client's RMM mappings and managed devices in bulk, so both ways to
 * run one, the web action and the REST service, ask the same RMM question before they preview or write.
 *
 * Real DB, roles, permissions, kernel and bundle resolution; only the session (withAuth), the DB handle
 * and event publishing are stood in for.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async () => {}),
}));
vi.mock('server/src/lib/eventBus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async () => {}),
}));

import { mergeClientIntoParent, previewClientMerge } from '@alga-psa/clients/actions/clientMergeActions';
import { ClientService } from '@/lib/api/services/ClientService';

const DENIED = 'Permission denied: Cannot merge RMM records';
const describeDb = await describeWithDb();

describeDb('merging a client that has RMM records', { shuffle: false }, () => {
  let db: Knex;
  let target = '';
  let source = '';
  let plainSource = '';
  const users = { unrestricted: '', clientOnly: '', narrowed: '' };
  const table = (name: string) => db(name).where({ tenant: ref.tenant });

  const grantRole = async (userId: string, permissions: string[]) => {
    const roleId = randomUUID();
    await db('roles').insert({ tenant: ref.tenant, role_id: roleId, role_name: `role-${roleId.slice(0, 8)}`, msp: true, client: false });
    for (const permission of permissions) {
      const [resource, action] = permission.split(':');
      let row = await table('permissions').where({ resource, action, msp: true }).first('permission_id');
      if (!row) {
        [row] = await db('permissions').insert({ tenant: ref.tenant, permission_id: randomUUID(), resource, action, msp: true, client: false }).returning('permission_id');
      }
      await db('role_permissions').insert({ tenant: ref.tenant, role_id: roleId, permission_id: row.permission_id });
    }
    await db('user_roles').insert({ tenant: ref.tenant, user_id: userId, role_id: roleId });
  };

  const as = async (userId: string) => {
    ref.user = await table('users').where({ user_id: userId }).first();
  };

  /** The two entry points, each reduced to an error message or null. */
  const service = () => {
    const instance = new ClientService();
    (instance as any).getKnex = async () => ({ knex: db, tenant: ref.tenant });
    return instance;
  };
  const restContext = () => ({ tenant: ref.tenant, userId: ref.user.user_id, user: ref.user }) as any;
  const thrown = async (run: () => Promise<unknown>) => {
    try { await run(); return null; } catch (error) { return error as any; }
  };
  const entryPoints = {
    web: {
      preview: async (from: string) => ((await previewClientMerge({ sourceClientId: from, targetClientId: target })) as any).permissionError ?? null,
      merge: async (from: string) => ((await mergeClientIntoParent({ sourceClientId: from, targetClientId: target } as any)) as any).permissionError ?? null,
    },
    rest: {
      preview: async (from: string) => (await thrown(() => service().previewMerge(target, from, restContext())))?.message ?? null,
      merge: async (from: string) => (await thrown(() => service().mergeClient(target, { sourceClientId: from }, restContext())))?.message ?? null,
    },
  };
  const owners = async () => ({
    device: (await table('assets').where({ rmm_device_id: `device-${source}` }).first('client_id')).client_id,
    mapping: (await table('rmm_organization_mappings').where({ external_organization_id: `org-${source}` }).first('client_id')).client_id,
    merges: (await table('client_merges').where({ source_client_id: source })).length,
  });

  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName: 'client_merge_rmm_authorization_test' });
    ref.knex = db;
    ref.tenant = await createTenant(db, `Merge RMM ${randomUUID().slice(0, 8)}`, { productCode: 'psa' });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await createUser(db, ref.tenant, { user_type: 'internal' });
    }
    const clientWork = ['client:read', 'client:update', 'client:delete', 'asset:read'];
    const everything = [...clientWork, 'asset:update', 'system_settings:update'];
    await grantRole(users.unrestricted, everything);
    await grantRole(users.narrowed, everything);
    // What the default Finance role holds.
    await grantRole(users.clientOnly, clientWork);

    const otherClient = await createClient(db, ref.tenant, `Other ${randomUUID().slice(0, 8)}`);
    const bundle = await createAuthorizationBundle(db, { tenant: ref.tenant, name: 'other client updates', actorUserId: users.unrestricted });
    await upsertBundleRule(db, { tenant: ref.tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'asset', action: 'update',
      templateKey: 'selected_clients', config: { selectedClientIds: [otherClient] }, actorUserId: users.unrestricted });
    await publishBundleRevision(db as any, { tenant: ref.tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: users.unrestricted });
    await createBundleAssignment(db, { tenant: ref.tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: users.narrowed, actorUserId: users.unrestricted });
  }, 300_000);
  afterAll(async () => { await db?.destroy(); });

  beforeEach(async () => {
    const suffix = randomUUID().slice(0, 8);
    target = await createClient(db, ref.tenant, `Target ${suffix}`);
    source = await createClient(db, ref.tenant, `Source ${suffix}`);
    plainSource = await createClient(db, ref.tenant, `Plain source ${suffix}`);
    let integration = await table('rmm_integrations').first('integration_id');
    if (!integration) {
      [integration] = await db('rmm_integrations').insert({ tenant: ref.tenant, integration_id: randomUUID(), provider: 'tacticalrmm' }).returning('integration_id');
    }
    await db('rmm_organization_mappings').insert({
      tenant: ref.tenant, integration_id: integration.integration_id, client_id: source, external_organization_id: `org-${source}`,
    });
    await db('assets').insert({
      tenant: ref.tenant, asset_id: randomUUID(), asset_tag: `TAG-${suffix}`, name: 'Managed device', status: 'active', asset_type: 'workstation',
      client_id: source, rmm_provider: 'tacticalrmm', rmm_device_id: `device-${source}`, rmm_organization_id: `org-${source}`,
    });
  });

  it.each([
    ['web', 'clientOnly'], ['web', 'narrowed'], ['rest', 'clientOnly'], ['rest', 'narrowed'],
  ] as const)('%s refuses the %s user and moves nothing', async (entry, user) => {
    await as(users[user]);
    expect(await entryPoints[entry].preview(source)).toBe(DENIED);
    expect(await entryPoints[entry].merge(source)).toBe(DENIED);
    expect(await owners()).toEqual({ device: source, mapping: source, merges: 0 });
  });

  it('answers a REST refusal as 403', async () => {
    await as(users.clientOnly);
    expect((await thrown(() => service().mergeClient(target, { sourceClientId: source }, restContext())))?.statusCode).toBe(403);
  });

  it('refuses a REST merge when the principal it acts through may not merge RMM records', async () => {
    await as(users.unrestricted);
    const error = await thrown(() => service().mergeClient(target, { sourceClientId: source }, { ...restContext(), viaPrincipalUserId: randomUUID() }));
    expect(error?.message).toBe(DENIED);
    expect(await owners()).toEqual({ device: source, mapping: source, merges: 0 });
  });

  it.each(['web', 'rest'] as const)('%s lets an unrestricted settings and asset manager merge', async (entry) => {
    await as(users.unrestricted);
    expect(await entryPoints[entry].preview(source)).toBeNull();
    expect(await entryPoints[entry].merge(source)).toBeNull();
    expect(await owners()).toEqual({ device: target, mapping: target, merges: 1 });
  });

  it.each(['web', 'rest'] as const)('%s keeps ordinary merge permissions enough for a client without RMM records', async (entry) => {
    await as(users.clientOnly);
    expect(await entryPoints[entry].merge(plainSource)).toBeNull();
    expect(await table('client_merges').where({ source_client_id: plainSource })).toHaveLength(1);
  });
});
