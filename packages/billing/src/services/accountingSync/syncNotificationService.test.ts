import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

const world = {
  roles: [] as Row[],
  users: [] as Row[],
  user_roles: [] as Row[],
};

function makeBuilder(table: string) {
  const joins: string[] = [];
  const filters: Array<(row: Row) => boolean> = [];
  let distinctCol: string | null = null;

  const unqualify = (column: string) => column.replace(/^[^.]+\./, '');

  const evaluate = (): Row[] => {
    let rows: Row[] =
      table === 'roles' ? [...world.roles]
      : table === 'users' ? [...world.users]
      : [...world.user_roles];

    for (const other of joins) {
      if (other !== 'user_roles') throw new Error(`Unexpected join to ${other}`);
      const joined: Row[] = [];
      for (const user of rows) {
        for (const ur of world.user_roles) {
          if (ur.user_id === user.user_id) {
            joined.push({ ...user, ...ur });
          }
        }
      }
      rows = joined;
    }

    for (const fn of filters) {
      rows = rows.filter(fn);
    }

    if (distinctCol) {
      const col = distinctCol;
      const seen = new Set<unknown>();
      const deduped: Row[] = [];
      for (const row of rows) {
        if (!seen.has(row[col])) {
          seen.add(row[col]);
          deduped.push({ [col]: row[col] });
        }
      }
      rows = deduped;
    }

    return rows;
  };

  const builder: any = {
    join(other: string) {
      joins.push(other);
      return builder;
    },
    where(criteria: Row | string, value?: unknown) {
      if (typeof criteria === 'string') {
        const col = unqualify(criteria);
        filters.push((row) => row[col] === value);
        return builder;
      }
      filters.push((row) =>
        Object.entries(criteria).every(([col, expected]) => row[unqualify(col)] === expected)
      );
      return builder;
    },
    whereNot(column: string, value: unknown) {
      const col = unqualify(column);
      filters.push((row) => row[col] !== value);
      return builder;
    },
    distinct(column: string) {
      distinctCol = unqualify(column);
      return builder;
    },
    async first() {
      return evaluate()[0];
    },
    then(onFulfilled: any, onRejected?: any) {
      return Promise.resolve(evaluate()).then(onFulfilled, onRejected);
    },
  };

  return builder;
}

vi.mock('@alga-psa/db', () => ({
  tenantDb: (_conn: any, _tenant: string) => ({
    table: (name: string) => makeBuilder(name),
    tenantJoin: (builder: any, table: string) => builder.join(table),
  }),
  resolveMspAdminRoleId: async (_conn: any, _tenant: string) => {
    const match = world.roles.find((role) => role.system_role_key === 'msp_admin');
    return match ? match.role_id : null;
  },
}));

vi.mock('@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions', () => ({
  createNotificationFromTemplateInternal: vi.fn(async () => undefined),
}));

import { findAdminUserIds } from './syncNotificationService';

describe('findAdminUserIds', () => {
  beforeEach(() => {
    world.roles = [
      { role_id: 'role-portal-admin', role_name: 'Admin', msp: false, client: true, system_role_key: null },
      { role_id: 'role-fake-msp-admin', role_name: 'Admin', msp: true, client: false, system_role_key: null },
      { role_id: 'role-keyed-admin', role_name: 'Admin', msp: true, client: false, system_role_key: 'msp_admin' },
    ];
    world.users = [
      { user_id: 'active-admin', user_type: 'internal', is_inactive: false },
      { user_id: 'inactive-admin', user_type: 'internal', is_inactive: true },
      { user_id: 'client-on-admin', user_type: 'client', is_inactive: false },
      { user_id: 'fake-admin-holder', user_type: 'internal', is_inactive: false },
      { user_id: 'portal-admin-holder', user_type: 'internal', is_inactive: false },
    ];
    world.user_roles = [
      { user_id: 'active-admin', role_id: 'role-keyed-admin' },
      { user_id: 'inactive-admin', role_id: 'role-keyed-admin' },
      { user_id: 'client-on-admin', role_id: 'role-keyed-admin' },
      { user_id: 'fake-admin-holder', role_id: 'role-fake-msp-admin' },
      { user_id: 'portal-admin-holder', role_id: 'role-portal-admin' },
    ];
  });

  it('returns only active internal holders of the keyed MSP Admin role', async () => {
    const ids = await findAdminUserIds({} as any, 'tenant-1');
    expect(ids).toEqual(['active-admin']);
  });

  it('continues to target holders when the keyed MSP Admin role is renamed', async () => {
    world.roles = world.roles.map((role) =>
      role.role_id === 'role-keyed-admin' ? { ...role, role_name: 'Platform Owners' } : role
    );

    const ids = await findAdminUserIds({} as any, 'tenant-1');
    expect(ids).toEqual(['active-admin']);
  });

  it('returns an empty list when no role in the tenant has system_role_key=msp_admin', async () => {
    world.roles = world.roles.map((role) => ({ ...role, system_role_key: null }));

    const ids = await findAdminUserIds({} as any, 'tenant-1');
    expect(ids).toEqual([]);
  });
});
