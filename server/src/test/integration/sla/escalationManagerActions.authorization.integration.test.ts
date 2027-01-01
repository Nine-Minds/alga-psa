/**
 * Escalation manager action authorization (alga-2026-0003761)
 *
 * Real database, real default role grants and the real hasPermission; only the
 * session behind withAuth is stubbed.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createRequire } from 'node:module';
import { runWithTenant, tenantDb } from '@alga-psa/db';

import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { slaPermissionError } from '../../../../../packages/sla/src/actions/slaActionErrors';

const session = vi.hoisted(() => ({
  user: null as null | { user_id: string; user_type: string; tenant: string },
  database: null as unknown,
}));

vi.mock('@alga-psa/auth', async () => {
  const { hasPermission } = await vi.importActual<typeof import('../../../../../packages/auth/src/lib/rbac')>(
    '../../../../../packages/auth/src/lib/rbac',
  );
  const { runWithTenant } = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    hasPermission,
    withAuth: (action: (...args: any[]) => Promise<unknown>) => (...args: unknown[]) => {
      const user = session.user!;
      return runWithTenant(user.tenant, () => action(user, { tenant: user.tenant }, ...args));
    },
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: session.database }),
}));

vi.mock('@alga-psa/core/logger', () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: stub, logger: stub };
});

const require = createRequire(import.meta.url);
const { syncPermissionCatalog } = require('../../../../migrations/utils/permissions/syncPermissionCatalog.cjs');
const { getDefaultRoles } = require('../../../../migrations/utils/permissions/roleGrants.cjs');

type Actions = typeof import('../../../../../packages/sla/src/actions/escalationManagerActions');
type Caller = NonNullable<typeof session.user>;

const VIEW_DENIED = slaPermissionError('view');
const UPDATE_DENIED = slaPermissionError('update');
const USER_NOT_FOUND = { actionError: expect.stringContaining('user not found') };

let db: Knex;
let actions: Actions;

interface Fixture {
  tenant: string;
  boardId: string;
  roles: Map<string, string>;
  admin: Caller;
  technician: Caller;
  clientUser: Caller;
  managerA: string;
  managerB: string;
}

let home: Fixture;
let other: Fixture;

const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);

async function createCaller(
  tenant: string,
  userType: 'internal' | 'client',
  roleId?: string,
): Promise<Caller> {
  const userId = await createUser(db, tenant, { user_type: userType });
  if (roleId) {
    await table(tenant, 'user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  }
  return { user_id: userId, user_type: userType, tenant };
}

async function createBoard(tenant: string): Promise<string> {
  const boardId = uuidv4();
  await table(tenant, 'boards').insert({ tenant, board_id: boardId, board_name: `Board ${boardId.slice(0, 8)}` });
  return boardId;
}

async function createFixture(name: string): Promise<Fixture> {
  const tenant = await createTenant(db, name);
  const roles = new Map<string, string>();
  for (const role of getDefaultRoles('psa')) {
    const roleId = uuidv4();
    await table(tenant, 'roles').insert({
      tenant,
      role_id: roleId,
      role_name: role.roleName,
      msp: role.msp,
      client: role.client,
    });
    roles.set(role.key, roleId);
  }
  await syncPermissionCatalog(db, tenant, 'psa');

  return {
    tenant,
    roles,
    boardId: await createBoard(tenant),
    admin: await createCaller(tenant, 'internal', roles.get('msp:Admin')),
    technician: await createCaller(tenant, 'internal', roles.get('msp:Technician')),
    clientUser: await createCaller(tenant, 'client', roles.get('client:Admin')),
    managerA: await createUser(db, tenant, { user_type: 'internal' }),
    managerB: await createUser(db, tenant, { user_type: 'internal' }),
  };
}

async function seedConfig(fixture: Fixture, level: 1 | 2 | 3, managerId = fixture.managerA): Promise<string> {
  const configId = uuidv4();
  await table(fixture.tenant, 'escalation_managers').insert({
    tenant: fixture.tenant,
    config_id: configId,
    board_id: fixture.boardId,
    escalation_level: level,
    manager_user_id: managerId,
  });
  return configId;
}

const configs = (fixture: Fixture) =>
  table(fixture.tenant, 'escalation_managers').select('*').orderBy(['board_id', 'escalation_level']);

const getters = () => [
  () => actions.getEscalationManagers(),
  () => actions.getEscalationManagersForBoard(home.boardId),
  () => actions.getEscalationManagerForLevel(home.boardId, 1),
  () => actions.getBoardEscalationConfigs(),
];

const writers = (configId: string) => [
  () => actions.setEscalationManager({ board_id: home.boardId, escalation_level: 1, manager_user_id: home.managerB }),
  () => actions.setBoardEscalationManagers(home.boardId, { level_2: { user_id: home.managerB } }),
  () => actions.deleteEscalationManager(configId),
];

describe('escalation manager action authorization with PostgreSQL', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    session.database = db;
    actions = await import('../../../../../packages/sla/src/actions/escalationManagerActions');
    home = await createFixture('Escalation Authz Home');
    other = await createFixture('Escalation Authz Other');
  }, 600_000);

  beforeEach(async () => {
    await table(home.tenant, 'escalation_managers').delete();
    await table(other.tenant, 'escalation_managers').delete();
    session.user = home.admin;
  });

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  it('lets an internal user with sla_policy:update set, change and clear a manager', async () => {
    const input = { board_id: home.boardId, escalation_level: 1 as const };

    await actions.setEscalationManager({ ...input, manager_user_id: home.managerA });
    expect(await configs(home)).toMatchObject([{ manager_user_id: home.managerA }]);

    await actions.setEscalationManager({ ...input, manager_user_id: home.managerB });
    expect(await configs(home)).toMatchObject([{ manager_user_id: home.managerB }]);

    await actions.setEscalationManager({ ...input, manager_user_id: null });
    expect(await configs(home)).toEqual([]);
  });

  it('lets the same user call the bulk setter and delete by ID', async () => {
    await actions.setBoardEscalationManagers(home.boardId, {
      level_1: { user_id: home.managerA },
      level_2: { user_id: home.managerB },
    });
    const rows = await configs(home);
    expect(rows).toMatchObject([{ manager_user_id: home.managerA }, { manager_user_id: home.managerB }]);

    await expect(actions.deleteEscalationManager(rows[0].config_id)).resolves.toBeUndefined();
    expect(await configs(home)).toMatchObject([{ manager_user_id: home.managerB }]);
  });

  it('denies a client-portal user all seven actions', async () => {
    const configId = await seedConfig(home, 1);
    const before = await configs(home);
    session.user = home.clientUser;

    for (const call of getters()) {
      await expect(call()).resolves.toEqual(VIEW_DENIED);
    }
    for (const call of writers(configId)) {
      await expect(call()).resolves.toEqual(UPDATE_DENIED);
      expect(await configs(home)).toEqual(before);
    }
  });

  it('does not let a client-portal user name themselves as manager', async () => {
    session.user = home.clientUser;

    await expect(actions.setEscalationManager({
      board_id: home.boardId,
      escalation_level: 1,
      manager_user_id: home.clientUser.user_id,
    })).resolves.toEqual(UPDATE_DENIED);
    expect(await configs(home)).toEqual([]);
  });

  it('denies a client-portal user whose role and permission rows are wrongly marked client', async () => {
    const roleId = uuidv4();
    await table(home.tenant, 'roles').insert({
      tenant: home.tenant, role_id: roleId, role_name: 'Misconfigured', msp: false, client: true,
    });
    for (const action of ['read', 'update']) {
      const permissionId = uuidv4();
      await table(home.tenant, 'permissions').insert({
        tenant: home.tenant, permission_id: permissionId, resource: 'sla_policy', action, msp: false, client: true,
      });
      await table(home.tenant, 'role_permissions').insert({
        tenant: home.tenant, role_id: roleId, permission_id: permissionId,
      });
    }
    const caller = await createCaller(home.tenant, 'client', roleId);
    const configId = await seedConfig(home, 1);
    const before = await configs(home);

    // Control: the rows really do get past hasPermission.
    const { hasPermission } = await import('@alga-psa/auth');
    await expect(runWithTenant(home.tenant, () => hasPermission(caller as any, 'sla_policy', 'update', db)))
      .resolves.toBe(true);

    session.user = caller;
    for (const call of getters()) {
      await expect(call()).resolves.toEqual(VIEW_DENIED);
    }
    for (const call of writers(configId)) {
      await expect(call()).resolves.toEqual(UPDATE_DENIED);
      expect(await configs(home)).toEqual(before);
    }
  });

  it('lets a Technician, who has read only, call the four getters', async () => {
    await seedConfig(home, 1);
    session.user = home.technician;

    const [all, forBoard, forLevel, boards] = await Promise.all(getters().map((call) => call())) as any[];
    expect(all).toMatchObject([{ manager_user_id: home.managerA }]);
    expect(forBoard).toMatchObject([{ manager_user_id: home.managerA }]);
    expect(forLevel).toMatchObject({ manager_user_id: home.managerA });
    expect(boards).toMatchObject([{ board_id: home.boardId, level_1: { manager_user_id: home.managerA } }]);
  });

  it('denies a Technician, who has read only, the three writers', async () => {
    const configId = await seedConfig(home, 1);
    const before = await configs(home);
    session.user = home.technician;

    for (const call of writers(configId)) {
      await expect(call()).resolves.toEqual(UPDATE_DENIED);
      expect(await configs(home)).toEqual(before);
    }
  });

  it.each(['msp:Dispatcher', 'msp:Finance'])(
    'denies %s, which has no sla_policy permission, the getters',
    async (roleKey) => {
      session.user = await createCaller(home.tenant, 'internal', home.roles.get(roleKey));

      for (const call of getters()) {
        await expect(call()).resolves.toEqual(VIEW_DENIED);
      }
    },
  );

  it('rejects a board ID from another tenant', async () => {
    await seedConfig(other, 1);
    const before = await configs(other);
    const notFound = { actionError: expect.stringContaining('Board not found') };

    await expect(actions.setEscalationManager({
      board_id: other.boardId, escalation_level: 1, manager_user_id: home.managerA,
    })).resolves.toMatchObject(notFound);
    await expect(actions.setBoardEscalationManagers(other.boardId, { level_1: { user_id: home.managerA } }))
      .resolves.toMatchObject(notFound);

    expect(await configs(home)).toEqual([]);
    expect(await configs(other)).toEqual(before);
  });

  it('rejects a manager ID from another tenant', async () => {
    await expect(actions.setEscalationManager({
      board_id: home.boardId, escalation_level: 1, manager_user_id: other.managerA,
    })).resolves.toMatchObject(USER_NOT_FOUND);
    await expect(actions.setBoardEscalationManagers(home.boardId, { level_1: { user_id: other.managerA } }))
      .resolves.toMatchObject(USER_NOT_FOUND);

    expect(await configs(home)).toEqual([]);
  });

  it('rejects a config ID from another tenant passed to delete', async () => {
    const configId = await seedConfig(other, 1);

    await expect(actions.deleteEscalationManager(configId)).resolves.toMatchObject({
      actionError: expect.stringContaining('configuration not found'),
    });
    expect(await configs(other)).toMatchObject([{ config_id: configId }]);
  });

  it.each([
    ['client', () => Promise.resolve(home.clientUser.user_id)],
    ['inactive', () => createUser(db, home.tenant, { user_type: 'internal', is_inactive: true })],
  ])('rejects a %s user as manager in both setters', async (_label, createManager) => {
    const managerId = await createManager();

    await expect(actions.setEscalationManager({
      board_id: home.boardId, escalation_level: 1, manager_user_id: managerId,
    })).resolves.toMatchObject(USER_NOT_FOUND);
    await expect(actions.setBoardEscalationManagers(home.boardId, { level_1: { user_id: managerId } }))
      .resolves.toMatchObject(USER_NOT_FOUND);

    expect(await configs(home)).toEqual([]);
  });

  it('saves no level of a bulk set when one manager is ineligible', async () => {
    await expect(actions.setBoardEscalationManagers(home.boardId, {
      level_1: { user_id: home.managerA },
      level_2: { user_id: home.clientUser.user_id },
    })).resolves.toMatchObject(USER_NOT_FOUND);

    expect(await configs(home)).toEqual([]);
  });

  it('leaves existing levels unchanged when a later level of a bulk set is ineligible', async () => {
    await seedConfig(home, 1);
    const before = await configs(home);

    await expect(actions.setBoardEscalationManagers(home.boardId, {
      level_1: { user_id: null },
      level_2: { user_id: home.clientUser.user_id },
    })).resolves.toMatchObject(USER_NOT_FOUND);

    expect(await configs(home)).toEqual(before);
  });
});
