/**
 * Plan test T008 (F017, F018, F020; DB-backed). Drives the two server actions that change a
 * user's roles, policyActions.assignRoleToUser and roleActions.assignRoleToUser, and both getRoles
 * actions against real tables with the real authorizeRoleAssignment / filterRolesVisibleToUser
 * policy and the real hasPermission check. Only the session lookup (withAuth) is replaced, so the
 * caller can be chosen per case. UserService.assignRoles and the REST replaceRoles handler have
 * their own DB suites (roleAssignmentPolicy.db.test.ts, apiUserReplaceRoles.db.test.ts).
 *
 * Also covers the delegated paths the plan must not break: an MSP user who holds client:update but
 * not security_settings managing a pure client-portal role, and a client-portal admin managing
 * client roles from portal user management (both call policyActions.assignRoleToUser/getRoles).
 *
 * Known red at d51f2115 (review defect, for Draft Implementation): the MSP-caller cases that manage
 * pure client-portal roles fail. loadHolder gives an MSP caller only MSP-flagged keys, and those
 * are compared with the client-flagged keys of the client role being assigned or listed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig.ts';

const fixture = vi.hoisted(() => ({ db: null as Knex | null, tenant: '', caller: null as any }));

const withAuthStub = (fn: any) => async (...args: any[]) => {
  const { runWithTenant } = await import('@alga-psa/db');
  return runWithTenant(fixture.tenant, () => fn(fixture.caller, { tenant: fixture.tenant }, ...args));
};

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: fixture.db, tenant: fixture.tenant }),
}));
vi.mock('../../../../packages/auth/src/lib/withAuth', async (importOriginal) => ({
  ...await importOriginal<any>(),
  withAuth: withAuthStub,
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<any>(),
  withAuth: withAuthStub,
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, revalidateTag: () => undefined }));

const policyActions = await import('../../../../packages/auth/src/actions/policyActions');
const roleActions = await import('../../../../packages/users/src/lib/roleActions');

const actions = [
  ['policyActions', policyActions],
  ['roleActions', roleActions],
] as const;

const isPermissionError = (r: any) =>
  r && typeof r === 'object' && !('role_id' in r && 'user_id' in r) && /permission/i.test(JSON.stringify(r));
const assigned = (r: any) => r && typeof r === 'object' && r.role_id && r.user_id;

describe('T008: role assignment server actions use the real role policy', () => {
  const tenant = uuidv4();
  const clientId = uuidv4();
  let db: Knex;
  const ids = {
    perm: {} as Record<string, string>,
    role: {} as Record<string, string>,
    user: {} as Record<string, any>,
    contact: {} as Record<string, string>,
  };

  // MSP permission rows and client-portal permission rows are separate, as in the shipped catalog.
  const MSP_KEYS = ['user:read', 'user:update', 'security_settings:read', 'security_settings:update',
    'client:read', 'client:update', 'ticket:read', 'ticket:create'];
  const CLIENT_KEYS = ['user:read', 'user:update', 'client:read', 'client:update', 'ticket:read', 'ticket:create'];

  const ROLES: Record<string, { msp: boolean; client: boolean; keys: string[] }> = {
    'MSP Admin': { msp: true, client: false, keys: MSP_KEYS },
    'User Manager': { msp: true, client: false, keys: ['user:read', 'user:update'] },
    Viewer: { msp: true, client: false, keys: ['user:read'] },
    'Client Manager': { msp: true, client: false, keys: ['client:read', 'client:update'] },
    'Portal Admin': { msp: false, client: true, keys: CLIENT_KEYS },
    'Portal User': { msp: false, client: true, keys: ['client:read', 'ticket:read', 'ticket:create'] },
  };

  const t = (table: string) => db(table).where({ tenant });
  async function rolesOf(userId: string) {
    const rows = await db('user_roles').join('roles', function () {
      this.on('roles.role_id', 'user_roles.role_id').andOn('roles.tenant', 'user_roles.tenant');
    }).where({ 'user_roles.tenant': tenant, 'user_roles.user_id': userId }).select('roles.role_name');
    return rows.map((r) => r.role_name).sort();
  }
  async function setRoles(userId: string, roleNames: string[]) {
    await t('user_roles').where({ user_id: userId }).del();
    if (roleNames.length) {
      await db('user_roles').insert(roleNames.map((n) => ({ tenant, user_id: userId, role_id: ids.role[n] })));
    }
  }
  const as = (key: string) => { fixture.caller = ids.user[key]; };

  beforeAll(async () => {
    db = await createTestDbConnection({ recreate: false });
    fixture.db = db;
    fixture.tenant = tenant;
    await db('tenants').insert({ tenant, client_name: 'T008 role actions', email: `${tenant}@example.test`, created_at: new Date(), updated_at: new Date() });
    await db('clients').insert({ tenant, client_id: clientId, client_name: 'T008 Client Co' });

    for (const [scope, keys] of [['msp', MSP_KEYS], ['client', CLIENT_KEYS]] as const) {
      for (const key of keys) {
        const [resource, action] = key.split(':');
        const id = uuidv4();
        ids.perm[`${scope}:${key}`] = id;
        await db('permissions').insert({ tenant, permission_id: id, resource, action, msp: scope === 'msp', client: scope === 'client' });
      }
    }
    for (const [name, def] of Object.entries(ROLES)) {
      const id = uuidv4();
      ids.role[name] = id;
      await db('roles').insert({ tenant, role_id: id, role_name: name, msp: def.msp, client: def.client });
      await db('role_permissions').insert(def.keys.map((k) => ({
        tenant, role_id: id, permission_id: ids.perm[`${def.client ? 'client' : 'msp'}:${k}`],
      })));
    }
    for (const key of ['portalAdmin', 'portalUser']) {
      const id = uuidv4();
      ids.contact[key] = id;
      await db('contacts').insert({ tenant, contact_name_id: id, client_id: clientId, full_name: key, email: `${key}-${id.slice(0, 6)}@example.test`, is_client_admin: key === 'portalAdmin' });
    }
    const users: Array<[string, 'internal' | 'client']> = [
      ['admin', 'internal'], ['manager', 'internal'], ['target', 'internal'], ['clientManager', 'internal'], ['nobody', 'internal'],
      ['portalAdmin', 'client'], ['portalUser', 'client'],
    ];
    for (const [key, user_type] of users) {
      const user_id = uuidv4();
      const row = { tenant, user_id, username: `${key}-${user_id.slice(0, 6)}`, email: `${key}-${user_id.slice(0, 6)}@example.test`,
        hashed_password: 'not-used', user_type, contact_id: ids.contact[key] ?? null };
      await db('users').insert(row);
      ids.user[key] = { ...row, roles: [] };
    }
  });

  beforeEach(async () => {
    await setRoles(ids.user.admin.user_id, ['MSP Admin']);
    await setRoles(ids.user.manager.user_id, ['User Manager']);
    await setRoles(ids.user.target.user_id, ['Viewer']);
    await setRoles(ids.user.clientManager.user_id, ['Client Manager']);
    await setRoles(ids.user.portalAdmin.user_id, ['Portal Admin']);
    await setRoles(ids.user.portalUser.user_id, []);
  });

  afterAll(async () => {
    if (!db) return;
    for (const table of ['user_roles', 'role_permissions', 'roles', 'permissions', 'users', 'contacts', 'clients']) {
      await t(table).del();
    }
    await db('tenants').where({ tenant }).del();
    await db.destroy();
  });

  describe.each(actions)('%s.assignRoleToUser', (_name, mod) => {
    it('rejects a user:update-only caller assigning MSP Admin to themselves', async () => {
      as('manager');
      const result = await mod.assignRoleToUser(ids.user.manager.user_id, ids.role['MSP Admin']);
      expect(isPermissionError(result), JSON.stringify(result)).toBe(true);
      expect(await rolesOf(ids.user.manager.user_id)).toEqual(['User Manager']);
    });

    it('rejects a user:update-only caller assigning MSP Admin to another user', async () => {
      as('manager');
      const result = await mod.assignRoleToUser(ids.user.target.user_id, ids.role['MSP Admin']);
      expect(isPermissionError(result), JSON.stringify(result)).toBe(true);
      expect(await rolesOf(ids.user.target.user_id)).toEqual(['Viewer']);
    });

    it('lets the same caller assign a role inside their own authority', async () => {
      as('manager');
      await setRoles(ids.user.target.user_id, []);
      const result = await mod.assignRoleToUser(ids.user.target.user_id, ids.role.Viewer);
      expect(assigned(result), JSON.stringify(result)).toBeTruthy();
      expect(await rolesOf(ids.user.target.user_id)).toEqual(['Viewer']);
    });

    it('lets a security_settings:update holder assign MSP Admin', async () => {
      as('admin');
      const result = await mod.assignRoleToUser(ids.user.target.user_id, ids.role['MSP Admin']);
      expect(assigned(result), JSON.stringify(result)).toBeTruthy();
      expect(await rolesOf(ids.user.target.user_id)).toEqual(['MSP Admin', 'Viewer']);
    });

    it('MSP user with client:update (no security_settings) assigns a pure client-portal role to a portal user', async () => {
      as('clientManager');
      const result = await mod.assignRoleToUser(ids.user.portalUser.user_id, ids.role['Portal User']);
      expect(assigned(result), JSON.stringify(result)).toBeTruthy();
      expect(await rolesOf(ids.user.portalUser.user_id)).toEqual(['Portal User']);
    });

    it('MSP user with user:update (no security_settings) assigns the client-portal admin role to a portal user', async () => {
      // Allowed before this change: client-portal roles grant no MSP access, so their client-namespace
      // keys are not comparable with the caller's MSP keys.
      as('manager');
      const result = await mod.assignRoleToUser(ids.user.portalUser.user_id, ids.role['Portal Admin']);
      expect(assigned(result), JSON.stringify(result)).toBeTruthy();
      expect(await rolesOf(ids.user.portalUser.user_id)).toEqual(['Portal Admin']);
    });
  });

  it('client-portal admin assigns a client role to a portal user of their own company (portal user management)', async () => {
    as('portalAdmin');
    const result = await policyActions.assignRoleToUser(ids.user.portalUser.user_id, ids.role['Portal User']);
    expect(assigned(result), JSON.stringify(result)).toBeTruthy();
    expect(await rolesOf(ids.user.portalUser.user_id)).toEqual(['Portal User']);
  });

  describe.each(actions)('%s.getRoles', (_name, mod) => {
    it('hides MSP Admin from a user:update-only caller but lists roles inside their authority', async () => {
      as('manager');
      const names = (await mod.getRoles()).map((r: any) => r.role_name);
      expect(names).not.toContain('MSP Admin');
      expect(names).toContain('Viewer');
      expect(names).toContain('User Manager');
    });

    it('lists every role to a security_settings holder', async () => {
      as('admin');
      const names = (await mod.getRoles()).map((r: any) => r.role_name).sort();
      expect(names).toEqual(Object.keys(ROLES).sort());
    });

    it('lists the pure client-portal roles to an MSP user with client:update', async () => {
      as('clientManager');
      const names = (await mod.getRoles()).map((r: any) => r.role_name);
      expect(names).toContain('Portal User');
      expect(names).not.toContain('MSP Admin');
    });

    it('lists only pure client-portal roles to an MSP user with client:update but not user:read', async () => {
      as('clientManager');
      const names = (await mod.getRoles()).map((r: any) => r.role_name).sort();
      expect(names).toEqual(['Portal Admin', 'Portal User']);
    });

    it('lists no role to an MSP user with neither user:read nor client:update', async () => {
      as('nobody');
      expect(await mod.getRoles()).toEqual([]);
    });
  });

  it('lists client roles to a client-portal admin (portal user management picker)', async () => {
    as('portalAdmin');
    const names = (await policyActions.getRoles()).map((r: any) => r.role_name);
    expect(names).toEqual(expect.arrayContaining(['Portal Admin', 'Portal User']));
    expect(names).not.toContain('MSP Admin');
  });
});
