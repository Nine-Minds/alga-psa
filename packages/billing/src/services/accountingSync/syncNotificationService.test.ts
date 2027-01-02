import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

interface RecordedQuery {
  table: string;
  wheres: Array<unknown>;
  joins: Array<string>;
}

const createNotificationMock = vi.hoisted(() =>
  vi.fn<(_knex: unknown, payload: Record<string, unknown>) => Promise<{ internal_notification_id: string }>>(
    async () => ({ internal_notification_id: 'n1' })
  )
);

const world = {
  roles: [] as Row[],
  users: [] as Row[],
  user_roles: [] as Row[],
  queries: [] as RecordedQuery[],
};

function makeBuilder(table: string) {
  const joins: string[] = [];
  const filters: Array<(row: Row) => boolean> = [];
  const record: RecordedQuery = { table, wheres: [], joins };
  world.queries.push(record);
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
        record.wheres.push([criteria, value]);
        const col = unqualify(criteria);
        filters.push((row) => row[col] === value);
        return builder;
      }
      record.wheres.push([criteria]);
      filters.push((row) =>
        Object.entries(criteria).every(([col, expected]) => row[unqualify(col)] === expected)
      );
      return builder;
    },
    whereNot(column: string, value: unknown) {
      record.wheres.push({ not: [column, value] });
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
  createNotificationFromTemplateInternal: createNotificationMock,
}));

import { DefaultSyncNotificationService, findAdminUserIds } from './syncNotificationService';

function resetWorld() {
  world.queries = [];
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
}

describe('findAdminUserIds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWorld();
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

describe('DefaultSyncNotificationService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWorld();
  });

  it('scopes admin recipients to the resolved keyed MSP Admin role and emits localized QBO exception link', async () => {
    const service = new DefaultSyncNotificationService({} as any, 'tenant-1');
    await service.notifyNewExceptions('realm-qbo-1', 4, {
      adapterType: 'quickbooks_online',
      organisationName: 'Acme QBO Co',
    });

    const userQuery = world.queries.find((q) => q.table === 'users');
    expect(userQuery?.wheres).toContainEqual(['users.user_type', 'internal']);
    expect(userQuery?.wheres).toContainEqual(['user_roles.role_id', 'role-keyed-admin']);
    expect(userQuery?.joins).toEqual(['user_roles']);

    expect(createNotificationMock).toHaveBeenCalledTimes(1);
    expect(createNotificationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenant: 'tenant-1',
        user_id: 'active-admin',
        template_name: 'accounting-sync-new-exceptions',
        type: 'warning',
        data: {
          providerName: 'QuickBooks',
          organisation: 'Acme QBO Co',
          count: '4',
        },
        link: '/msp/user-activities?scope=accounting-exceptions&provider=quickbooks_online&realm=realm-qbo-1',
        metadata: expect.objectContaining({
          adapterType: 'quickbooks_online',
          providerName: 'QuickBooks',
          realm: 'realm-qbo-1',
          organisationName: 'Acme QBO Co',
          count: 4,
        }),
      })
    );
  });

  it('labels Xero notifications as Xero with Xero deep-link and never hardcodes QuickBooks', async () => {
    const service = new DefaultSyncNotificationService({} as any, 'tenant-1');
    await service.notifyNewExceptions('xero-conn-3', 2, {
      adapterType: 'xero',
      organisationName: 'Northwind Xero',
    });
    await service.notifyConnectionExpired('xero-conn-3', 'refresh token expired', {
      adapterType: 'xero',
      organisationName: 'Northwind Xero',
    });
    await service.notifyTokenExpiring('xero-conn-3', 5, 7, {
      adapterType: 'xero',
      organisationName: 'Northwind Xero',
    });

    expect(createNotificationMock).toHaveBeenCalledTimes(3);
    expect(createNotificationMock.mock.calls[0]?.[1]).toMatchObject({
      template_name: 'accounting-sync-new-exceptions',
      data: { providerName: 'Xero', organisation: 'Northwind Xero', count: '2' },
      link: '/msp/user-activities?scope=accounting-exceptions&provider=xero&realm=xero-conn-3',
    });
    expect(createNotificationMock.mock.calls[1]?.[1]).toMatchObject({
      template_name: 'accounting-sync-connection-expired',
      data: { providerName: 'Xero', organisation: 'Northwind Xero', detail: 'refresh token expired' },
      link: '/msp/settings?tab=integrations&category=accounting&accounting_integration=xero',
    });
    expect(createNotificationMock.mock.calls[2]?.[1]).toMatchObject({
      template_name: 'accounting-sync-token-expiring',
      data: { providerName: 'Xero', organisation: 'Northwind Xero', daysLeft: '5', thresholdDays: '7' },
      link: '/msp/settings?tab=integrations&category=accounting&accounting_integration=xero',
    });
    expect(JSON.stringify(createNotificationMock.mock.calls)).not.toContain('QuickBooks');
  });
});
