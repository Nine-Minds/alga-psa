import { beforeEach, describe, expect, it, vi } from 'vitest';

const createNotificationMock = vi.hoisted(() =>
  vi.fn<(_knex: unknown, payload: Record<string, unknown>) => Promise<{ internal_notification_id: string }>>(
    async () => ({ internal_notification_id: 'n1' })
  )
);
const tenantDbMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions', () => ({
  createNotificationFromTemplateInternal: createNotificationMock,
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: tenantDbMock,
}));

import { DefaultSyncNotificationService } from './syncNotificationService';

interface RecordedQuery {
  table: string;
  wheres: Array<unknown>;
  whereRaws: Array<{ sql: string; bindings: unknown }>;
  joins: Array<string>;
}

function makeFakeTenantDb(adminRows: Array<{ user_id: string }>) {
  const queries: RecordedQuery[] = [];
  const api = {
    table: (table: string) => {
      const record: RecordedQuery = { table, wheres: [], whereRaws: [], joins: [] };
      queries.push(record);
      const q: any = {
        where: (...args: unknown[]) => {
          record.wheres.push(args);
          return q;
        },
        whereRaw: (sql: string, bindings?: unknown) => {
          record.whereRaws.push({ sql, bindings });
          return q;
        },
        whereNot: (...args: unknown[]) => {
          record.wheres.push({ not: args });
          return q;
        },
        distinct: () => q,
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(adminRows).then(resolve),
      };
      return q;
    },
    tenantJoin: (_query: any, table: string) => {
      queries[queries.length - 1]?.joins.push(table);
      return _query;
    },
  };
  return { api, queries };
}

describe('DefaultSyncNotificationService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('scopes admin recipients to MSP Admin roles (roles.msp = true) and emits localized QBO exception link', async () => {
    const { api, queries } = makeFakeTenantDb([{ user_id: 'msp-admin-1' }]);
    tenantDbMock.mockReturnValue(api);

    const service = new DefaultSyncNotificationService({} as any, 'tenant-1');
    await service.notifyNewExceptions('realm-qbo-1', 4, {
      adapterType: 'quickbooks_online',
      organisationName: 'Acme QBO Co',
    });

    const userQuery = queries.find((q) => q.table === 'users');
    expect(userQuery?.wheres).toContainEqual(['users.user_type', 'internal']);
    expect(userQuery?.wheres).toContainEqual(['roles.msp', true]);

    expect(createNotificationMock).toHaveBeenCalledTimes(1);
    expect(createNotificationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenant: 'tenant-1',
        user_id: 'msp-admin-1',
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
    const { api } = makeFakeTenantDb([{ user_id: 'msp-admin-2' }]);
    tenantDbMock.mockReturnValue(api);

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
