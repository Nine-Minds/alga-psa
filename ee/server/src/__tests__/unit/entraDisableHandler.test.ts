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

function buildDbMocks(
  ownerClientId = 'client-1',
  options?: {
    linkStatus?: string;
    isActive?: boolean;
    hasUnfinishedEffect?: boolean;
  }
) {
  const linkStatus = options?.linkStatus ?? 'active';
  const isActive = options?.isActive ?? true;
  const hasUnfinishedEffect = options?.hasUnfinishedEffect ?? false;

  const linkUpdateWhereFilters: Array<Record<string, unknown>> = [];
  const contactWhereFilters: Array<Record<string, unknown>> = [];
  const operationOrder: string[] = [];
  const contactsUpdateMock = vi.fn(async () => {
    operationOrder.push('update_contact');
    return 1;
  });
  const linkUpdateMock = vi.fn(async () => {
    operationOrder.push('update_link');
    return 1;
  });
  const contactsDeleteMock = vi.fn(async () => 0);
  const linksDeleteMock = vi.fn(async () => 0);

  const createTrxMock = () => {
    return Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_contact_links') {
          let currentFilter: Record<string, unknown> = {};
          const query: any = {
            forUpdate: vi.fn(() => {
              operationOrder.push('lock_link');
              return query;
            }),
            first: vi.fn(async () => ({
              link_id: 'link-103',
              client_id: ownerClientId,
              contact_name_id: 'contact-103',
              is_active: isActive,
              link_status: linkStatus,
              metadata: {},
            })),
            whereIn: vi.fn(() => query),
            update: vi.fn(async (patch: Record<string, unknown>) => {
              linkUpdateWhereFilters.push(currentFilter);
              return linkUpdateMock(patch);
            }),
            del: linksDeleteMock,
            delete: linksDeleteMock,
          };
          return withTenantScope({
            where: vi.fn((filter: Record<string, unknown>) => {
              currentFilter = filter;
              return query;
            }),
          });
        }

        if (table === 'entra_transition_pending_effects') {
          const query: any = {
            where: vi.fn(() => query),
            whereIn: vi.fn(() => query),
            first: vi.fn(async () =>
              hasUnfinishedEffect
                ? {
                    effect_id: 'eff-pending-1',
                    effect_type: 'portal_block',
                    phase: 'block',
                    status: 'pending',
                    transition_id: 'tr-pending-1',
                  }
                : undefined
            ),
          };
          return withTenantScope(query);
        }

        if (table === 'contacts') {
          let currentFilter: Record<string, unknown> = {};
          const query: any = {
            whereIn: vi.fn(() => query),
            whereRaw: vi.fn(() => query),
            whereNull: vi.fn(() => query),
            first: vi.fn(async () =>
              currentFilter.client_id === ownerClientId
                ? { contact_name_id: 'contact-103' }
                : undefined
            ),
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
        isTransaction: true,
        raw: vi.fn(async (sql: string) => {
          if (sql.includes('pg_advisory_xact_lock')) {
            operationOrder.push('advisory_lock');
          }
          return { rows: [] };
        }),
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
    linkUpdateWhereFilters,
    contactWhereFilters,
    operationOrder,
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

  it('T103: disabled upstream users mark linked contacts inactive with disabled reason and client scope in strict lock order', async () => {
    const {
      createTenantKnexValue,
      contactsUpdateMock,
      linkUpdateMock,
      linkUpdateWhereFilters,
      contactWhereFilters,
      operationOrder,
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
    expect(linkUpdateWhereFilters).toHaveLength(1);
    expect(linkUpdateWhereFilters.every((filter) => filter.client_id === 'client-103')).toBe(true);
    expect(contactWhereFilters.every((filter) => filter.client_id === 'client-103')).toBe(true);
    expect(operationOrder).toEqual(['advisory_lock', 'lock_link', 'update_link', 'update_contact']);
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

  it('refuses legacy disable/exclude/delete mutations when the identity is pending reconciliation or has unfinished transition effects', async () => {
    const {
      markDisabledEntraUsersInactive,
      markExcludedEntraUsersInactive,
      markDeletedEntraUsersInactive,
    } = await import('@ee/lib/integrations/entra/sync/disableHandler');

    const pendingLinkMocks = buildDbMocks('client-a', {
      linkStatus: 'pending_reconciliation',
      isActive: false,
    });
    createTenantKnexMock.mockResolvedValue(pendingLinkMocks.createTenantKnexValue);

    await expect(
      markDisabledEntraUsersInactive('tenant-1', 'client-a', [
        { entraTenantId: 'entra-tenant-1', entraObjectId: 'entra-object-1' },
      ])
    ).rejects.toMatchObject({ code: 'PENDING_RECONCILIATION' });
    await expect(
      markExcludedEntraUsersInactive('tenant-1', 'client-a', [
        { entraTenantId: 'entra-tenant-1', entraObjectId: 'entra-object-1' },
      ])
    ).rejects.toMatchObject({ code: 'PENDING_RECONCILIATION' });
    await expect(
      markDeletedEntraUsersInactive('tenant-1', 'client-a', [
        { entraTenantId: 'entra-tenant-1', entraObjectId: 'entra-object-1' },
      ])
    ).rejects.toMatchObject({ code: 'PENDING_RECONCILIATION' });
    expect(pendingLinkMocks.linkUpdateMock).not.toHaveBeenCalled();
    expect(pendingLinkMocks.contactsUpdateMock).not.toHaveBeenCalled();

    const unfinishedEffectMocks = buildDbMocks('client-a', {
      linkStatus: 'active',
      isActive: true,
      hasUnfinishedEffect: true,
    });
    createTenantKnexMock.mockResolvedValue(unfinishedEffectMocks.createTenantKnexValue);

    await expect(
      markExcludedEntraUsersInactive('tenant-1', 'client-a', [
        { entraTenantId: 'entra-tenant-1', entraObjectId: 'entra-object-1' },
      ])
    ).rejects.toMatchObject({ code: 'PENDING_RECONCILIATION' });
    expect(unfinishedEffectMocks.linkUpdateMock).not.toHaveBeenCalled();
    expect(unfinishedEffectMocks.contactsUpdateMock).not.toHaveBeenCalled();
  });

  it('executes markExcludedEntraUsersInactive in strict lock order (advisory -> link FOR UPDATE -> link UPDATE -> contact UPDATE)', async () => {
    const {
      createTenantKnexValue,
      linkUpdateWhereFilters,
      contactWhereFilters,
      operationOrder,
    } = buildDbMocks('client-ex');
    createTenantKnexMock.mockResolvedValue(createTenantKnexValue);

    const { markExcludedEntraUsersInactive } = await import(
      '@ee/lib/integrations/entra/sync/disableHandler'
    );

    const updated = await markExcludedEntraUsersInactive('tenant-ex', 'client-ex', [
      { entraTenantId: 'entra-tenant-ex', entraObjectId: 'entra-object-ex' },
    ]);

    expect(updated).toBe(1);
    expect(operationOrder).toEqual(['advisory_lock', 'lock_link', 'update_link', 'update_contact']);
    expect(linkUpdateWhereFilters).toEqual([
      expect.objectContaining({ client_id: 'client-ex', is_active: true }),
    ]);
    expect(contactWhereFilters.every((filter) => filter.client_id === 'client-ex')).toBe(true);
  });
});
