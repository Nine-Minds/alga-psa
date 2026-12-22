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

interface MockLinkSpec {
  linkId: string;
  clientId: string;
  contactNameId: string;
  isActive: boolean;
  linkStatus: string;
  hasUnfinishedEffect?: boolean;
  throwOnLinkUpdate?: Error;
}

interface MockMappingSpec {
  mapping_id: string;
  managed_tenant_id: string;
  client_id: string;
  revision: number;
  deactivate_excluded_contacts?: boolean | null;
}

function buildDbMocks(
  ownerClientId = 'client-1',
  options?: {
    linkStatus?: string;
    isActive?: boolean;
    hasUnfinishedEffect?: boolean;
    managedTenantRow?: { managed_tenant_id: string; entra_tenant_id: string } | null;
    activeMappings?: MockMappingSpec[];
    linksByObjectId?: Record<string, MockLinkSpec>;
  }
) {
  const linkStatus = options?.linkStatus ?? 'active';
  const isActive = options?.isActive ?? true;
  const hasUnfinishedEffect = options?.hasUnfinishedEffect ?? false;
  const managedTenantRow =
    options?.managedTenantRow === undefined
      ? { managed_tenant_id: 'managed-1', entra_tenant_id: 'entra-tenant-1' }
      : options.managedTenantRow;
  const activeMappings: MockMappingSpec[] = options?.activeMappings ?? [
    {
      mapping_id: 'mapping-1',
      managed_tenant_id: managedTenantRow?.managed_tenant_id ?? 'managed-1',
      client_id: ownerClientId,
      revision: 1,
      deactivate_excluded_contacts: null,
    },
  ];

  const linkUpdateWhereFilters: Array<Record<string, unknown>> = [];
  const contactWhereFilters: Array<Record<string, unknown>> = [];
  const contactUpdateWhereFilters: Array<Record<string, unknown>> = [];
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

  const resolveLinkSpec = (objectId: string | undefined): MockLinkSpec => {
    if (objectId && options?.linksByObjectId?.[objectId]) {
      return options.linksByObjectId[objectId];
    }
    return {
      linkId: 'link-103',
      clientId: ownerClientId,
      contactNameId: 'contact-103',
      isActive,
      linkStatus,
      hasUnfinishedEffect,
    };
  };

  const createTrxMock = () => {
    return Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_managed_tenants') {
          let currentFilter: Record<string, unknown> = {};
          const query: any = {
            forShare: vi.fn(() => {
              operationOrder.push('lock_managed_tenant');
              return query;
            }),
            first: vi.fn(async () => {
              if (!managedTenantRow) {
                return undefined;
              }
              return {
                managed_tenant_id: managedTenantRow.managed_tenant_id,
                entra_tenant_id:
                  typeof currentFilter.entra_tenant_id === 'string'
                    ? currentFilter.entra_tenant_id
                    : managedTenantRow.entra_tenant_id,
              };
            }),
          };
          return withTenantScope({
            where: vi.fn((filter: Record<string, unknown>) => {
              currentFilter = filter;
              return query;
            }),
          });
        }

        if (table === 'entra_client_tenant_mappings') {
          let orderedAsc = false;
          const query: any = {
            whereNotNull: vi.fn(() => query),
            orderBy: vi.fn((col: string, dir: string) => {
              if (col === 'mapping_id' && String(dir).toLowerCase() === 'asc') {
                orderedAsc = true;
              }
              return query;
            }),
            forShare: vi.fn(() => {
              operationOrder.push(orderedAsc ? 'lock_mappings_sorted' : 'lock_mappings_unsorted');
              return query;
            }),
            select: vi.fn(async () => activeMappings),
          };
          return withTenantScope({
            where: vi.fn(() => query),
          });
        }

        if (table === 'entra_contact_links') {
          let currentFilter: Record<string, unknown> = {};
          const query: any = {
            forUpdate: vi.fn(() => {
              operationOrder.push('lock_link');
              return query;
            }),
            first: vi.fn(async () => {
              const spec = resolveLinkSpec(
                typeof currentFilter.entra_object_id === 'string'
                  ? currentFilter.entra_object_id
                  : undefined
              );
              return {
                link_id: spec.linkId,
                client_id: spec.clientId,
                contact_name_id: spec.contactNameId,
                is_active: spec.isActive,
                link_status: spec.linkStatus,
                metadata: {},
              };
            }),
            whereIn: vi.fn(() => query),
            update: vi.fn(async (patch: Record<string, unknown>) => {
              const spec = resolveLinkSpec(
                typeof currentFilter.entra_object_id === 'string'
                  ? currentFilter.entra_object_id
                  : undefined
              );
              if (spec.throwOnLinkUpdate) {
                throw spec.throwOnLinkUpdate;
              }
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
          let currentFilter: Record<string, unknown> = {};
          const query: any = {
            where: vi.fn((filter: Record<string, unknown>) => {
              currentFilter = { ...currentFilter, ...filter };
              return query;
            }),
            whereIn: vi.fn(() => query),
            first: vi.fn(async () => {
              const spec = resolveLinkSpec(
                typeof currentFilter.entra_object_id === 'string'
                  ? currentFilter.entra_object_id
                  : undefined
              );
              return spec.hasUnfinishedEffect
                ? {
                    effect_id: 'eff-pending-1',
                    effect_type: 'portal_block',
                    phase: 'block',
                    status: 'pending',
                    transition_id: 'tr-pending-1',
                  }
                : undefined;
            }),
          };
          return withTenantScope(query);
        }

        if (table === 'contacts') {
          let currentFilter: Record<string, unknown> = {};
          const query: any = {
            whereIn: vi.fn(() => query),
            whereRaw: vi.fn(() => query),
            whereNull: vi.fn(() => query),
            first: vi.fn(async () => {
              const requestedContactId =
                typeof currentFilter.contact_name_id === 'string'
                  ? currentFilter.contact_name_id
                  : 'contact-103';
              return currentFilter.client_id === ownerClientId
                ? { contact_name_id: requestedContactId }
                : undefined;
            }),
            select: vi.fn(async () =>
              currentFilter.client_id === ownerClientId
                ? [{ contact_name_id: 'contact-103' }]
                : []
            ),
            update: vi.fn(async (patch: Record<string, unknown>) => {
              contactUpdateWhereFilters.push(currentFilter);
              return contactsUpdateMock(patch);
            }),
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
    contactUpdateWhereFilters,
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

  it('T103: disabled upstream users mark linked contacts inactive with disabled reason and client scope in full strict lock order (Steps 1–4)', async () => {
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
    expect(operationOrder).toEqual([
      'lock_managed_tenant',
      'lock_mappings_sorted',
      'advisory_lock',
      'lock_link',
      'update_link',
      'update_contact',
    ]);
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

  it('T104: deleted upstream users mark linked contacts inactive with deleted reason in full strict lock order (Steps 1–4)', async () => {
    const { createTenantKnexValue, contactsUpdateMock, operationOrder } = buildDbMocks('client-104');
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
    expect(operationOrder).toEqual([
      'lock_managed_tenant',
      'lock_mappings_sorted',
      'advisory_lock',
      'lock_link',
      'update_link',
      'update_contact',
    ]);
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

  it('does not touch sibling-client contacts or links when called for another actively mapped clientId', async () => {
    const { createTenantKnexValue, contactsUpdateMock, linkUpdateMock } = buildDbMocks('client-a', {
      activeMappings: [
        {
          mapping_id: 'mapping-a',
          managed_tenant_id: 'managed-1',
          client_id: 'client-a',
          revision: 1,
        },
        {
          mapping_id: 'mapping-b',
          managed_tenant_id: 'managed-1',
          client_id: 'client-b',
          revision: 1,
        },
      ],
    });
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

  it('rejects INACTIVE_MAPPING, STALE_MAPPING_REVISION, and STALE_SIBLING_MAPPINGS with zero link/contact writes across all legacy fallbacks', async () => {
    const {
      markDisabledEntraUsersInactive,
      markDeletedEntraUsersInactive,
      markExcludedEntraUsersInactive,
    } = await import('@ee/lib/integrations/entra/sync/disableHandler');

    const ref = { entraTenantId: 'entra-tenant-1', entraObjectId: 'entra-object-1' };
    const handlers = [
      markDisabledEntraUsersInactive,
      markDeletedEntraUsersInactive,
      markExcludedEntraUsersInactive,
    ];

    // 1. INACTIVE_MAPPING: scoped client has no active mapping
    const inactiveMocks = buildDbMocks('client-a', { activeMappings: [] });
    createTenantKnexMock.mockResolvedValue(inactiveMocks.createTenantKnexValue);
    for (const handler of handlers) {
      await expect(
        handler('tenant-1', 'client-a', [ref], { managedTenantId: 'managed-1' })
      ).rejects.toMatchObject({ code: 'INACTIVE_MAPPING' });
    }
    expect(inactiveMocks.linkUpdateMock).not.toHaveBeenCalled();
    expect(inactiveMocks.contactsUpdateMock).not.toHaveBeenCalled();

    // 2. INACTIVE_MAPPING: invalid revision (< 1)
    const invalidRevMocks = buildDbMocks('client-a', {
      activeMappings: [
        { mapping_id: 'mapping-a', managed_tenant_id: 'managed-1', client_id: 'client-a', revision: 0 },
      ],
    });
    createTenantKnexMock.mockResolvedValue(invalidRevMocks.createTenantKnexValue);
    for (const handler of handlers) {
      await expect(handler('tenant-1', 'client-a', [ref])).rejects.toMatchObject({
        code: 'INACTIVE_MAPPING',
      });
    }
    expect(invalidRevMocks.linkUpdateMock).not.toHaveBeenCalled();
    expect(invalidRevMocks.contactsUpdateMock).not.toHaveBeenCalled();

    // 3. STALE_MAPPING_REVISION: expectedMappingRevision mismatches live revision
    const staleRevMocks = buildDbMocks('client-a', {
      activeMappings: [
        { mapping_id: 'mapping-a', managed_tenant_id: 'managed-1', client_id: 'client-a', revision: 4 },
      ],
    });
    createTenantKnexMock.mockResolvedValue(staleRevMocks.createTenantKnexValue);
    for (const handler of handlers) {
      await expect(
        handler('tenant-1', 'client-a', [ref], {
          managedTenantId: 'managed-1',
          mappingId: 'mapping-a',
          expectedMappingRevision: 3,
        })
      ).rejects.toMatchObject({ code: 'STALE_MAPPING_REVISION' });
    }
    expect(staleRevMocks.linkUpdateMock).not.toHaveBeenCalled();
    expect(staleRevMocks.contactsUpdateMock).not.toHaveBeenCalled();

    // 4. STALE_SIBLING_MAPPINGS: live sibling set differs from expectedSiblingMappings
    const staleSiblingsMocks = buildDbMocks('client-a', {
      activeMappings: [
        { mapping_id: 'mapping-a', managed_tenant_id: 'managed-1', client_id: 'client-a', revision: 1 },
        { mapping_id: 'mapping-b', managed_tenant_id: 'managed-1', client_id: 'client-b', revision: 2 },
      ],
    });
    createTenantKnexMock.mockResolvedValue(staleSiblingsMocks.createTenantKnexValue);
    for (const handler of handlers) {
      await expect(
        handler('tenant-1', 'client-a', [ref], {
          managedTenantId: 'managed-1',
          mappingId: 'mapping-a',
          expectedMappingRevision: 1,
          expectedSiblingMappings: [
            { mappingId: 'mapping-a', clientId: 'client-a', revision: 1 },
            { mappingId: 'mapping-b', clientId: 'client-b', revision: 1 },
          ],
        })
      ).rejects.toMatchObject({ code: 'STALE_SIBLING_MAPPINGS' });
    }
    expect(staleSiblingsMocks.linkUpdateMock).not.toHaveBeenCalled();
    expect(staleSiblingsMocks.contactsUpdateMock).not.toHaveBeenCalled();
  });

  it('isolates PENDING_RECONCILIATION per identity across [pendingIdentity, healthySibling] for all three legacy entry points without aborting the batch', async () => {
    const {
      markDisabledEntraUsersInactive,
      markExcludedEntraUsersInactive,
      markDeletedEntraUsersInactive,
    } = await import('@ee/lib/integrations/entra/sync/disableHandler');

    const pendingIdentity = { entraTenantId: 'entra-tenant-1', entraObjectId: 'obj-pending' };
    const healthySibling = { entraTenantId: 'entra-tenant-1', entraObjectId: 'obj-healthy' };

    const entryPoints = [
      { name: 'disabled', fn: markDisabledEntraUsersInactive },
      { name: 'excluded', fn: markExcludedEntraUsersInactive },
      { name: 'deleted', fn: markDeletedEntraUsersInactive },
    ] as const;

    for (const { fn } of entryPoints) {
      // Case A: pending_reconciliation link_status on first identity, healthy second identity
      const pendingLinkMocks = buildDbMocks('client-a', {
        linksByObjectId: {
          'obj-pending': {
            linkId: 'link-pending',
            clientId: 'client-a',
            contactNameId: 'contact-pending',
            isActive: false,
            linkStatus: 'pending_reconciliation',
          },
          'obj-healthy': {
            linkId: 'link-healthy',
            clientId: 'client-a',
            contactNameId: 'contact-healthy',
            isActive: true,
            linkStatus: 'active',
          },
        },
      });
      createTenantKnexMock.mockResolvedValue(pendingLinkMocks.createTenantKnexValue);

      const collectedIssues: Array<{ identity: { entraObjectId: string }; code: string }> = [];
      const callbackIssues: Array<{ identity: { entraObjectId: string }; code: string }> = [];
      const updated = await fn('tenant-1', 'client-a', [pendingIdentity, healthySibling], {
        issues: collectedIssues as any,
        onPendingReconciliation: (issue) => callbackIssues.push(issue),
      });

      expect(updated).toBe(1);
      expect(collectedIssues).toHaveLength(1);
      expect(collectedIssues[0]).toMatchObject({
        identity: pendingIdentity,
        code: 'PENDING_RECONCILIATION',
      });
      expect(callbackIssues).toHaveLength(1);
      expect(callbackIssues[0]).toMatchObject({
        identity: pendingIdentity,
        code: 'PENDING_RECONCILIATION',
      });
      // Only the healthy sibling's link and contact were updated; pending identity remained untouched.
      expect(pendingLinkMocks.linkUpdateWhereFilters).toEqual([
        expect.objectContaining({
          link_id: 'link-healthy',
          entra_object_id: 'obj-healthy',
          contact_name_id: 'contact-healthy',
        }),
      ]);
      expect(pendingLinkMocks.contactUpdateWhereFilters).toEqual([
        expect.objectContaining({
          client_id: 'client-a',
          contact_name_id: 'contact-healthy',
        }),
      ]);

      // Case B: unfinished transition effect on first identity, healthy second identity
      const unfinishedEffectMocks = buildDbMocks('client-a', {
        linksByObjectId: {
          'obj-pending': {
            linkId: 'link-effect',
            clientId: 'client-a',
            contactNameId: 'contact-effect',
            isActive: true,
            linkStatus: 'active',
            hasUnfinishedEffect: true,
          },
          'obj-healthy': {
            linkId: 'link-healthy-2',
            clientId: 'client-a',
            contactNameId: 'contact-healthy-2',
            isActive: true,
            linkStatus: 'active',
          },
        },
      });
      createTenantKnexMock.mockResolvedValue(unfinishedEffectMocks.createTenantKnexValue);

      const effectIssues: Array<{ identity: { entraObjectId: string }; code: string }> = [];
      const effectUpdated = await fn('tenant-1', 'client-a', [pendingIdentity, healthySibling], {
        issues: effectIssues as any,
      });

      expect(effectUpdated).toBe(1);
      expect(effectIssues).toHaveLength(1);
      expect(effectIssues[0]).toMatchObject({
        identity: pendingIdentity,
        code: 'PENDING_RECONCILIATION',
      });
      expect(unfinishedEffectMocks.linkUpdateWhereFilters).toEqual([
        expect.objectContaining({
          link_id: 'link-healthy-2',
          entra_object_id: 'obj-healthy',
          contact_name_id: 'contact-healthy-2',
        }),
      ]);
    }
  });

  it('executes markExcludedEntraUsersInactive in full strict lock order (Steps 1–4 -> link UPDATE -> contact UPDATE)', async () => {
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
    expect(operationOrder).toEqual([
      'lock_managed_tenant',
      'lock_mappings_sorted',
      'advisory_lock',
      'lock_link',
      'update_link',
      'update_contact',
    ]);
    expect(linkUpdateWhereFilters).toEqual([
      expect.objectContaining({ client_id: 'client-ex', is_active: true }),
    ]);
    expect(contactWhereFilters.every((filter) => filter.client_id === 'client-ex')).toBe(true);
  });

  it('isolates mid-batch non-pending errors via onIdentityError across disabled, deleted, and excluded without dropping committed counts, and preserves abort/reject semantics', async () => {
    const {
      markDisabledEntraUsersInactive,
      markDeletedEntraUsersInactive,
      markExcludedEntraUsersInactive,
    } = await import('@ee/lib/integrations/entra/sync/disableHandler');

    const identity1 = { entraTenantId: 'entra-tenant-1', entraObjectId: 'obj-first' };
    const identity2 = { entraTenantId: 'entra-tenant-1', entraObjectId: 'obj-boom' };
    const identity3 = { entraTenantId: 'entra-tenant-1', entraObjectId: 'obj-third' };

    const entryPoints = [
      { name: 'disabled', fn: markDisabledEntraUsersInactive },
      { name: 'deleted', fn: markDeletedEntraUsersInactive },
      { name: 'excluded', fn: markExcludedEntraUsersInactive },
    ] as const;

    for (const { name, fn } of entryPoints) {
      const boomError = new Error(`generic db write error during ${name}`);
      const makeBatchMocks = () =>
        buildDbMocks('client-a', {
          linksByObjectId: {
            'obj-first': {
              linkId: 'link-first',
              clientId: 'client-a',
              contactNameId: 'contact-first',
              isActive: true,
              linkStatus: 'active',
            },
            'obj-boom': {
              linkId: 'link-boom',
              clientId: 'client-a',
              contactNameId: 'contact-boom',
              isActive: true,
              linkStatus: 'active',
              throwOnLinkUpdate: boomError,
            },
            'obj-third': {
              linkId: 'link-third',
              clientId: 'client-a',
              contactNameId: 'contact-third',
              isActive: true,
              linkStatus: 'active',
            },
          },
        });

      // 1. With onIdentityError returning normally: identity #1's commit is preserved,
      //    identity #2 is reported with exact identity + error, and healthy identity #3 continues.
      const isolatedMocks = makeBatchMocks();
      createTenantKnexMock.mockResolvedValue(isolatedMocks.createTenantKnexValue);
      const failures: Array<{
        identity: { entraTenantId: string; entraObjectId: string };
        operation: string;
        error: unknown;
      }> = [];

      const updated = await fn('tenant-1', 'client-a', [identity1, identity2, identity3], {
        onIdentityError: (failure) => {
          failures.push(failure);
        },
      });

      expect(updated).toBe(2);
      expect(failures).toEqual([
        {
          identity: identity2,
          operation: name,
          error: boomError,
        },
      ]);
      expect(isolatedMocks.linkUpdateWhereFilters).toEqual([
        expect.objectContaining({ link_id: 'link-first', entra_object_id: 'obj-first' }),
        expect.objectContaining({ link_id: 'link-third', entra_object_id: 'obj-third' }),
      ]);
      expect(isolatedMocks.contactUpdateWhereFilters).toEqual([
        expect.objectContaining({ client_id: 'client-a', contact_name_id: 'contact-first' }),
        expect.objectContaining({ client_id: 'client-a', contact_name_id: 'contact-third' }),
      ]);

      // 2. Rethrowing from onIdentityError aborts the batch immediately before identity #3.
      const abortMocks = makeBatchMocks();
      createTenantKnexMock.mockResolvedValue(abortMocks.createTenantKnexValue);
      const seenBeforeAbort: string[] = [];

      await expect(
        fn('tenant-1', 'client-a', [identity1, identity2, identity3], {
          onIdentityError: ({ identity, error }) => {
            seenBeforeAbort.push(identity.entraObjectId);
            throw error;
          },
        })
      ).rejects.toBe(boomError);
      expect(seenBeforeAbort).toEqual(['obj-boom']);
      expect(abortMocks.contactUpdateWhereFilters).toEqual([
        expect.objectContaining({ client_id: 'client-a', contact_name_id: 'contact-first' }),
      ]);

      // 3. Omitting onIdentityError preserves direct-caller rejection semantics.
      const directMocks = makeBatchMocks();
      createTenantKnexMock.mockResolvedValue(directMocks.createTenantKnexValue);

      await expect(
        fn('tenant-1', 'client-a', [identity1, identity2, identity3])
      ).rejects.toBe(boomError);
      expect(directMocks.contactUpdateWhereFilters).toEqual([
        expect.objectContaining({ client_id: 'client-a', contact_name_id: 'contact-first' }),
      ]);
    }
  });
});
