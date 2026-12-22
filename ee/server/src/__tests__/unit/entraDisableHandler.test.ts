import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();

vi.mock('@/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
  runWithTenant: runWithTenantMock,
}));

// trackContactUpdates reads each contact before and after the mutation through the model.
const getContactByIdMock = vi.fn();
vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: { getContactById: getContactByIdMock },
}));

function buildDbMocks(ownerClientId = 'client-1') {
  const linkWhereFilters: Array<Record<string, unknown>> = [];
  const contactWhereFilters: Array<Record<string, unknown>> = [];
  const contactsUpdateMock = vi.fn(async () => 1);
  const linkUpdateMock = vi.fn(async () => 1);
  const contactsDeleteMock = vi.fn(async () => 0);
  const linksDeleteMock = vi.fn(async () => 0);

  const createTrxMock = () => {
    let linkTableCalls = 0;
    return Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_contact_links') {
          return withTenantScope({
            where: vi.fn((filter: Record<string, unknown>) => {
              linkWhereFilters.push(filter);
              linkTableCalls += 1;
              const matchesClient = filter.client_id === ownerClientId;
              return linkTableCalls === 1
                ? {
                    select: vi.fn(async () =>
                      matchesClient ? [{ contact_name_id: 'contact-103' }] : []
                    ),
                    del: linksDeleteMock,
                    delete: linksDeleteMock,
                  }
                : {
                    whereIn: vi.fn(function (this: any) {
                      return this;
                    }),
                    update: linkUpdateMock,
                    del: linksDeleteMock,
                    delete: linksDeleteMock,
                  };
            }),
          });
        }

        if (table === 'contacts') {
          let currentFilter: Record<string, unknown> = {};
          const query: any = {
            whereIn: vi.fn(() => query),
            whereRaw: vi.fn(() => query),
            select: vi.fn(async () =>
              currentFilter.client_id === ownerClientId
                ? [{ contact_name_id: 'contact-103' }]
                : []
            ),
            update: contactsUpdateMock,
          };
          return withTenantScope({
            where: vi.fn((filter: Record<string, unknown>) => {
              currentFilter = filter;
              contactWhereFilters.push(filter);
              return query;
            }),
            whereIn: vi.fn(() => query),
            del: contactsDeleteMock,
            delete: contactsDeleteMock,
          });
        }

        throw new Error(`Unexpected table ${table}`);
      }),
      {
        fn: {
          now: vi.fn(() => 'db-now'),
        },
      }
    );
  };

  const knexMock = {
    transaction: vi.fn(async (callback: (trx: ReturnType<typeof createTrxMock>) => Promise<unknown>) =>
      callback(createTrxMock())
    ),
  };

  return {
    createTenantKnexValue: { knex: knexMock },
    contactsUpdateMock,
    linkUpdateMock,
    contactsDeleteMock,
    linksDeleteMock,
    linkWhereFilters,
    contactWhereFilters,
  };
}

describe('disableHandler', () => {
  beforeEach(() => {
    vi.resetModules();
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockReset();
    getContactByIdMock.mockReset();
    getContactByIdMock
      .mockResolvedValueOnce({ contact_name_id: 'contact-103', client_id: 'client-1', is_inactive: false })
      .mockResolvedValue({ contact_name_id: 'contact-103', client_id: 'client-1', is_inactive: true });
    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
  });

  it('T103: disabled upstream users mark linked contacts inactive with disabled reason and client scope', async () => {
    const {
      createTenantKnexValue,
      contactsUpdateMock,
      linkUpdateMock,
      linkWhereFilters,
      contactWhereFilters,
    } = buildDbMocks('client-103');
    createTenantKnexMock.mockResolvedValue(createTenantKnexValue);

    const { markDisabledEntraUsersInactive } = await import(
      '@ee/lib/integrations/entra/sync/disableHandler'
    );

    const updated = await markDisabledEntraUsersInactive('tenant-103', 'client-103', [
      {
        entraTenantId: 'entra-tenant-103',
        entraObjectId: 'entra-object-103',
      },
    ]);

    expect(updated).toBe(1);
    expect(linkWhereFilters.every((filter) => filter.client_id === 'client-103')).toBe(true);
    expect(contactWhereFilters.every((filter) => filter.client_id === 'client-103')).toBe(true);
    expect(contactsUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        is_inactive: true,
        entra_account_enabled: false,
        entra_sync_status: 'inactive',
        entra_sync_status_reason: 'disabled_upstream',
        last_entra_sync_at: 'db-now',
      })
    );
    expect(linkUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        is_active: false,
        link_status: 'inactive',
      })
    );
  });

  it('T104: deleted upstream users mark linked contacts inactive with deleted reason', async () => {
    const { createTenantKnexValue, contactsUpdateMock } = buildDbMocks('client-104');
    createTenantKnexMock.mockResolvedValue(createTenantKnexValue);

    const { markDeletedEntraUsersInactive } = await import(
      '@ee/lib/integrations/entra/sync/disableHandler'
    );

    const updated = await markDeletedEntraUsersInactive('tenant-104', 'client-104', [
      {
        entraTenantId: 'entra-tenant-104',
        entraObjectId: 'entra-object-104',
      },
    ]);

    expect(updated).toBe(1);
    expect(contactsUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        is_inactive: true,
        entra_sync_status_reason: 'deleted_upstream',
        entra_sync_status: 'inactive',
      })
    );
  });

  it('T105: disabled/deleted handlers never delete contacts or contact-link rows', async () => {
    const { createTenantKnexValue, contactsDeleteMock, linksDeleteMock } = buildDbMocks('client-105');
    createTenantKnexMock.mockResolvedValue(createTenantKnexValue);

    const { markDisabledEntraUsersInactive, markDeletedEntraUsersInactive } = await import(
      '@ee/lib/integrations/entra/sync/disableHandler'
    );

    await markDisabledEntraUsersInactive('tenant-105', 'client-105', [
      {
        entraTenantId: 'entra-tenant-105',
        entraObjectId: 'entra-object-105-a',
      },
    ]);
    await markDeletedEntraUsersInactive('tenant-105', 'client-105', [
      {
        entraTenantId: 'entra-tenant-105',
        entraObjectId: 'entra-object-105-b',
      },
    ]);

    expect(contactsDeleteMock).not.toHaveBeenCalled();
    expect(linksDeleteMock).not.toHaveBeenCalled();
  });

  it('does not touch sibling-client contacts or links when called for another clientId', async () => {
    const { createTenantKnexValue, contactsUpdateMock, linkUpdateMock } = buildDbMocks('client-a');
    createTenantKnexMock.mockResolvedValue(createTenantKnexValue);

    const { markDisabledEntraUsersInactive, markDeletedEntraUsersInactive } = await import(
      '@ee/lib/integrations/entra/sync/disableHandler'
    );

    expect(
      await markDisabledEntraUsersInactive('tenant-1', 'client-b', [
        { entraTenantId: 'entra-tenant-1', entraObjectId: 'entra-object-1' },
      ])
    ).toBe(0);
    expect(
      await markDeletedEntraUsersInactive('tenant-1', 'client-b', [
        { entraTenantId: 'entra-tenant-1', entraObjectId: 'entra-object-1' },
      ])
    ).toBe(0);

    expect(contactsUpdateMock).not.toHaveBeenCalled();
    expect(linkUpdateMock).not.toHaveBeenCalled();
  });
});
