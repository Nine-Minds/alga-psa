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
  metadata?: Record<string, unknown>;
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
    liveSeatAssignments?: Array<{
      assignment_id: string;
      arrangement_id: string;
      client_id: string;
      contact_id: string;
      state: 'invited' | 'active';
      user_id?: string | null;
      invitation_id?: string | null;
    }>;
    priorReplayTransitions?: Array<{
      transition_id?: string;
      entra_tenant_id: string;
      entra_object_id: string;
      transition_kind: 'departure' | 'exclusion';
      from_client_id: string;
      from_contact_name_id: string;
      sync_run_id?: string | null;
      legacyInactivationReplayKey?: string | null;
    }>;
    priorReplayEffects?: Array<{
      effect_id?: string;
      dedupe_key?: string;
      entra_tenant_id?: string;
      entra_object_id?: string;
      transition_kind?: 'departure' | 'exclusion';
      source_client_id?: string;
      source_contact_name_id?: string;
      sync_run_id?: string | null;
    }>;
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
  const insertedPendingEffects: Array<Record<string, unknown>> = [];
  const insertedTransitions: Array<Record<string, unknown>> = [];
  const coManagedRowLockAttempts: string[] = [];
  const replayReadRowLockAttempts: string[] = [];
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
                metadata: spec.metadata ?? {},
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

        if (table === 'users as u') {
          const query: any = {
            where: vi.fn(() => query),
            andWhereRaw: vi.fn(() => query),
            join: vi.fn(() => query),
            select: vi.fn(() => query),
            forUpdate: vi.fn(() => {
              coManagedRowLockAttempts.push('users:forUpdate');
              return query;
            }),
            forShare: vi.fn(() => {
              coManagedRowLockAttempts.push('users:forShare');
              return query;
            }),
            then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) =>
              Promise.resolve([]).then(resolve, reject),
          };
          return withTenantScope(query);
        }

        if (table === 'portal_invitations') {
          const query: any = {
            where: vi.fn(() => query),
            whereNull: vi.fn(() => query),
            first: vi.fn(async () => undefined),
            select: vi.fn(async () => []),
            forUpdate: vi.fn(() => {
              coManagedRowLockAttempts.push('portal_invitations:forUpdate');
              return query;
            }),
            forShare: vi.fn(() => {
              coManagedRowLockAttempts.push('portal_invitations:forShare');
              return query;
            }),
          };
          return withTenantScope(query);
        }

        if (table === 'co_managed_seat_assignments as a') {
          let contactFilter: string | undefined;
          let clientFilter: string | undefined;
          const query: any = {
            where: vi.fn((colOrObj: string | Record<string, unknown>, value?: unknown) => {
              if (typeof colOrObj === 'string') {
                if (colOrObj === 'a.contact_id' && typeof value === 'string') {
                  contactFilter = value;
                } else if (colOrObj === 'arr.client_id' && typeof value === 'string') {
                  clientFilter = value;
                }
              } else if (colOrObj && typeof colOrObj === 'object') {
                if (typeof colOrObj['a.contact_id'] === 'string') {
                  contactFilter = String(colOrObj['a.contact_id']);
                }
                if (typeof colOrObj['arr.client_id'] === 'string') {
                  clientFilter = String(colOrObj['arr.client_id']);
                }
              }
              return query;
            }),
            whereNot: vi.fn(() => query),
            whereNotNull: vi.fn(() => query),
            join: vi.fn(() => query),
            select: vi.fn(() => query),
            orderBy: vi.fn(() => query),
            forUpdate: vi.fn(() => {
              coManagedRowLockAttempts.push('forUpdate');
              return query;
            }),
            forShare: vi.fn(() => {
              coManagedRowLockAttempts.push('forShare');
              return query;
            }),
            then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
              const rows = (options?.liveSeatAssignments ?? []).filter((row) => {
                if (contactFilter && row.contact_id !== contactFilter) return false;
                if (clientFilter && row.client_id !== clientFilter) return false;
                return true;
              });
              return Promise.resolve(rows).then(resolve, reject);
            },
          };
          return withTenantScope(query);
        }

        if (table === 'entra_contact_link_transitions') {
          let currentFilter: Record<string, unknown> = {};
          let replayKeyFilter: string | undefined;
          let orSyncRunIdFilter: string | undefined;
          const query: any = {
            where: vi.fn((filter: Record<string, unknown>) => {
              currentFilter = { ...currentFilter, ...filter };
              return query;
            }),
            andWhere: vi.fn((cb: (qb: any) => void) => {
              if (typeof cb === 'function') {
                const sub: any = {
                  whereRaw: vi.fn((_sql: string, bindings?: unknown[]) => {
                    if (Array.isArray(bindings) && typeof bindings[0] === 'string') {
                      replayKeyFilter = bindings[0];
                    }
                    return sub;
                  }),
                  orWhere: vi.fn((col: string, val: unknown) => {
                    if (col === 'sync_run_id' && typeof val === 'string') {
                      orSyncRunIdFilter = val;
                    }
                    return sub;
                  }),
                };
                cb(sub);
              }
              return query;
            }),
            forUpdate: vi.fn(() => {
              replayReadRowLockAttempts.push('entra_contact_link_transitions:forUpdate');
              return query;
            }),
            forShare: vi.fn(() => {
              replayReadRowLockAttempts.push('entra_contact_link_transitions:forShare');
              return query;
            }),
            insert: vi.fn(async (row: Record<string, unknown>) => {
              insertedTransitions.push(row);
              return [1];
            }),
            first: vi.fn(async () => {
              const matched = (options?.priorReplayTransitions ?? []).find((row) => {
                if (
                  currentFilter.entra_tenant_id !== undefined &&
                  row.entra_tenant_id !== currentFilter.entra_tenant_id
                ) {
                  return false;
                }
                if (
                  currentFilter.entra_object_id !== undefined &&
                  row.entra_object_id !== currentFilter.entra_object_id
                ) {
                  return false;
                }
                if (
                  currentFilter.transition_kind !== undefined &&
                  row.transition_kind !== currentFilter.transition_kind
                ) {
                  return false;
                }
                if (
                  currentFilter.from_client_id !== undefined &&
                  row.from_client_id !== currentFilter.from_client_id
                ) {
                  return false;
                }
                if (
                  currentFilter.from_contact_name_id !== undefined &&
                  row.from_contact_name_id !== currentFilter.from_contact_name_id
                ) {
                  return false;
                }
                const keyMatches =
                  replayKeyFilter !== undefined &&
                  row.legacyInactivationReplayKey === replayKeyFilter;
                const syncRunMatches =
                  orSyncRunIdFilter !== undefined && row.sync_run_id === orSyncRunIdFilter;
                return keyMatches || syncRunMatches;
              });
              return matched
                ? { transition_id: matched.transition_id ?? 'tr-prior-replay-1' }
                : undefined;
            }),
          };
          return withTenantScope(query);
        }

        if (table === 'entra_transition_pending_effects') {
          let currentFilter: Record<string, unknown> = {};
          let statusFilterApplied = false;
          const query: any = {
            where: vi.fn((filter: Record<string, unknown>) => {
              currentFilter = { ...currentFilter, ...filter };
              return query;
            }),
            whereIn: vi.fn((col?: string) => {
              if (col === 'status') {
                statusFilterApplied = true;
              }
              return query;
            }),
            forUpdate: vi.fn(() => {
              replayReadRowLockAttempts.push('entra_transition_pending_effects:forUpdate');
              return query;
            }),
            forShare: vi.fn(() => {
              replayReadRowLockAttempts.push('entra_transition_pending_effects:forShare');
              return query;
            }),
            insert: vi.fn((row: Record<string, unknown>) => {
              insertedPendingEffects.push(row);
              return {
                onConflict: vi.fn(() => ({
                  ignore: vi.fn(() => ({
                    returning: vi.fn(async () => [{ effect_id: row.effect_id }]),
                  })),
                })),
              };
            }),
            first: vi.fn(async () => {
              if (statusFilterApplied) {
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
              }
              if (typeof currentFilter.dedupe_key === 'string') {
                const matched = (options?.priorReplayEffects ?? []).find(
                  (row) => row.dedupe_key === currentFilter.dedupe_key
                );
                return matched
                  ? { effect_id: matched.effect_id ?? 'eff-prior-dedupe-1' }
                  : undefined;
              }
              if (typeof currentFilter.sync_run_id === 'string') {
                const matched = (options?.priorReplayEffects ?? []).find(
                  (row) =>
                    row.sync_run_id === currentFilter.sync_run_id &&
                    row.entra_tenant_id === currentFilter.entra_tenant_id &&
                    row.entra_object_id === currentFilter.entra_object_id &&
                    row.transition_kind === currentFilter.transition_kind &&
                    row.source_client_id === currentFilter.source_client_id &&
                    row.source_contact_name_id === currentFilter.source_contact_name_id
                );
                return matched
                  ? { effect_id: matched.effect_id ?? 'eff-prior-syncrun-1' }
                  : undefined;
              }
              return undefined;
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
        raw: vi.fn((sql: string, bindings?: unknown[]) => {
          if (sql.includes('pg_advisory_xact_lock')) {
            operationOrder.push('advisory_lock');
            return Promise.resolve({ rows: [] });
          }
          return { sql, bindings };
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
    insertedPendingEffects,
    insertedTransitions,
    coManagedRowLockAttempts,
    replayReadRowLockAttempts,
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

  it('S11 legacy inactivation parity: plans and persists block-phase co-managed seat effects for disabled, deleted, and excluded deactivations without row locks, and honors custom effectRegistry', async () => {
    const {
      markDisabledEntraUsersInactive,
      markDeletedEntraUsersInactive,
      markExcludedEntraUsersInactive,
    } = await import('@ee/lib/integrations/entra/sync/disableHandler');
    const { ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE } = await import(
      '@ee/lib/integrations/entra/sync/coManagedSeatTransitionEffect'
    );
    const { EntraTransitionEffectRegistry } = await import(
      '@ee/lib/integrations/entra/sync/transitionEffectsLedger'
    );

    const cases = [
      {
        name: 'disabled',
        fn: markDisabledEntraUsersInactive,
        expectedKind: 'departure',
        expectedReason: 'disabled_upstream',
        state: 'active' as const,
      },
      {
        name: 'deleted',
        fn: markDeletedEntraUsersInactive,
        expectedKind: 'departure',
        expectedReason: 'deleted_upstream',
        state: 'invited' as const,
      },
      {
        name: 'excluded',
        fn: markExcludedEntraUsersInactive,
        expectedKind: 'exclusion',
        expectedReason: 'excluded_by_filter',
        state: 'active' as const,
      },
    ] as const;

    for (const tc of cases) {
      // 1. Live co-managed seat exists -> persists block-phase effect via defaultEntraTransitionEffectRegistry
      const seatMocks = buildDbMocks('client-seat', {
        liveSeatAssignments: [
          {
            assignment_id: `asgn-${tc.name}`,
            arrangement_id: 'arr-seat',
            client_id: 'client-seat',
            contact_id: 'contact-103',
            state: tc.state,
            user_id: tc.state === 'active' ? 'user-seat' : null,
            invitation_id: 'inv-seat',
          },
        ],
      });
      createTenantKnexMock.mockResolvedValue(seatMocks.createTenantKnexValue);

      const updatedWithSeat = await tc.fn(
        'tenant-1',
        'client-seat',
        [{ entraTenantId: 'entra-tenant-1', entraObjectId: `obj-${tc.name}` }],
        { syncRunId: `run-${tc.name}` }
      );

      expect(updatedWithSeat).toBe(1);
      expect(seatMocks.coManagedRowLockAttempts).toEqual([]);
      expect(seatMocks.operationOrder).toEqual([
        'lock_managed_tenant',
        'lock_mappings_sorted',
        'advisory_lock',
        'lock_link',
        'update_link',
        'update_contact',
      ]);
      expect(seatMocks.insertedPendingEffects).toHaveLength(1);
      const firstTransitionId = String(seatMocks.insertedPendingEffects[0].transition_id ?? '');
      expect(firstTransitionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );
      const expectedFirstDedupeKey = `${ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE}:legacy_sync_run:run-${tc.name}:${tc.expectedKind}:entra-tenant-1:obj-${tc.name}:client-seat:contact-103`;
      expect(seatMocks.insertedPendingEffects[0]).toMatchObject({
        tenant: 'tenant-1',
        transition_id: firstTransitionId,
        dedupe_key: expectedFirstDedupeKey,
        link_id: 'link-103',
        managed_tenant_id: 'managed-1',
        entra_tenant_id: 'entra-tenant-1',
        entra_object_id: `obj-${tc.name}`,
        transition_kind: tc.expectedKind,
        effect_type: ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
        phase: 'block',
        source_client_id: 'client-seat',
        source_contact_name_id: 'contact-103',
        source_mapping_id: 'mapping-1',
        sync_run_id: null,
        status: 'pending',
      });

      // Valid UUID syncRunId on a seated contact still persists sync_run_id verbatim alongside
      // the deterministic legacy_sync_run dedupe_key.
      const validUuidSyncRunId = '11111111-2222-4333-8444-555555555555';
      const uuidSeatMocks = buildDbMocks('client-seat', {
        liveSeatAssignments: [
          {
            assignment_id: `asgn-uuid-${tc.name}`,
            arrangement_id: 'arr-seat',
            client_id: 'client-seat',
            contact_id: 'contact-103',
            state: tc.state,
            user_id: tc.state === 'active' ? 'user-seat-uuid' : null,
            invitation_id: 'inv-seat-uuid',
          },
        ],
      });
      createTenantKnexMock.mockResolvedValue(uuidSeatMocks.createTenantKnexValue);
      expect(
        await tc.fn(
          'tenant-1',
          'client-seat',
          [{ entraTenantId: 'entra-tenant-1', entraObjectId: `obj-uuid-${tc.name}` }],
          { syncRunId: validUuidSyncRunId }
        )
      ).toBe(1);
      expect(uuidSeatMocks.insertedPendingEffects).toHaveLength(1);
      expect(uuidSeatMocks.insertedPendingEffects[0]).toMatchObject({
        dedupe_key: `${ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE}:legacy_sync_run:${validUuidSyncRunId}:${tc.expectedKind}:entra-tenant-1:obj-uuid-${tc.name}:client-seat:contact-103`,
        sync_run_id: validUuidSyncRunId,
        phase: 'block',
        status: 'pending',
      });

      // Delayed replay of the exact same syncRunId after return is a strict no-op:
      // returns 0, never deactivates link/contact, and enqueues zero effects.
      const replayKey = `run-${tc.name}:${tc.expectedKind}:entra-tenant-1:obj-${tc.name}:client-seat:contact-103`;
      const replaySeatMocks = buildDbMocks('client-seat', {
        linksByObjectId: {
          [`obj-${tc.name}`]: {
            linkId: 'link-103',
            clientId: 'client-seat',
            contactNameId: 'contact-103',
            isActive: true,
            linkStatus: 'active',
            metadata: { legacyInactivationReplayKeys: [replayKey] },
          },
        },
        liveSeatAssignments: [
          {
            assignment_id: `asgn-${tc.name}-post-return`,
            arrangement_id: 'arr-seat',
            client_id: 'client-seat',
            contact_id: 'contact-103',
            state: tc.state,
            user_id: tc.state === 'active' ? 'user-seat-2' : null,
            invitation_id: 'inv-seat-2',
          },
        ],
      });
      createTenantKnexMock.mockResolvedValue(replaySeatMocks.createTenantKnexValue);
      const replayedCount = await tc.fn(
        'tenant-1',
        'client-seat',
        [{ entraTenantId: 'entra-tenant-1', entraObjectId: `obj-${tc.name}` }],
        { syncRunId: `run-${tc.name}` }
      );
      expect(replayedCount).toBe(0);
      expect(replaySeatMocks.linkUpdateWhereFilters).toEqual([]);
      expect(replaySeatMocks.contactUpdateWhereFilters).toEqual([]);
      expect(replaySeatMocks.insertedPendingEffects).toEqual([]);

      // Repeat occurrence with a NEW syncRunId gets a distinct UUID transition_id and dedupe_key
      // so a later departure/exclusion after return + re-invite is never suppressed by ON CONFLICT.
      const repeatSeatMocks = buildDbMocks('client-seat', {
        linksByObjectId: {
          [`obj-${tc.name}`]: {
            linkId: 'link-103',
            clientId: 'client-seat',
            contactNameId: 'contact-103',
            isActive: true,
            linkStatus: 'active',
            metadata: { legacyInactivationReplayKeys: [replayKey] },
          },
        },
        liveSeatAssignments: [
          {
            assignment_id: `asgn-${tc.name}-2`,
            arrangement_id: 'arr-seat',
            client_id: 'client-seat',
            contact_id: 'contact-103',
            state: tc.state,
            user_id: tc.state === 'active' ? 'user-seat-2' : null,
            invitation_id: 'inv-seat-2',
          },
        ],
      });
      createTenantKnexMock.mockResolvedValue(repeatSeatMocks.createTenantKnexValue);
      await tc.fn(
        'tenant-1',
        'client-seat',
        [{ entraTenantId: 'entra-tenant-1', entraObjectId: `obj-${tc.name}` }],
        { syncRunId: `run-${tc.name}-2` }
      );
      expect(repeatSeatMocks.insertedPendingEffects).toHaveLength(1);
      const secondTransitionId = String(
        repeatSeatMocks.insertedPendingEffects[0].transition_id ?? ''
      );
      expect(secondTransitionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );
      expect(secondTransitionId).not.toBe(firstTransitionId);
      expect(repeatSeatMocks.insertedPendingEffects[0].dedupe_key).toBe(
        `${ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE}:legacy_sync_run:run-${tc.name}-2:${tc.expectedKind}:entra-tenant-1:obj-${tc.name}:client-seat:contact-103`
      );
      expect(repeatSeatMocks.insertedPendingEffects[0].dedupe_key).not.toBe(
        seatMocks.insertedPendingEffects[0].dedupe_key
      );
      expect(
        JSON.parse(
          String(
            (seatMocks.insertedPendingEffects[0].payload as { bindings?: string[] }).bindings?.[0]
          )
        )
      ).toMatchObject({
        transitionKind: tc.expectedKind,
        sourceClientId: 'client-seat',
        sourceContactNameId: 'contact-103',
        sourceDeactivated: true,
        reason: tc.expectedReason,
      });

      // 2. Contact without a live co-managed seat -> persists 0 ledger rows
      const noSeatMocks = buildDbMocks('client-seat', { liveSeatAssignments: [] });
      createTenantKnexMock.mockResolvedValue(noSeatMocks.createTenantKnexValue);

      const updatedWithoutSeat = await tc.fn('tenant-1', 'client-seat', [
        { entraTenantId: 'entra-tenant-1', entraObjectId: `obj-noseat-${tc.name}` },
      ]);
      expect(updatedWithoutSeat).toBe(1);
      expect(noSeatMocks.insertedPendingEffects).toEqual([]);

      // 3. Custom effectRegistry option is honored
      const customPlanInTrx = vi.fn(async () => [
        {
          effectType: 'custom_legacy_effect',
          phase: 'block' as const,
          dedupeKey: `custom:${tc.name}`,
          payload: { custom: true },
        },
      ]);
      const customRegistry = new EntraTransitionEffectRegistry();
      customRegistry.register({
        effectType: 'custom_legacy_effect',
        plan: () => [],
        planInTrx: customPlanInTrx,
        execute: async () => {},
      });
      const customMocks = buildDbMocks('client-seat');
      createTenantKnexMock.mockResolvedValue(customMocks.createTenantKnexValue);

      await tc.fn(
        'tenant-1',
        'client-seat',
        [{ entraTenantId: 'entra-tenant-1', entraObjectId: `obj-custom-${tc.name}` }],
        { effectRegistry: customRegistry, syncRunId: `run-custom-${tc.name}` }
      );
      expect(customPlanInTrx).toHaveBeenCalledTimes(1);
      expect(customPlanInTrx).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          syncRunId: `run-custom-${tc.name}`,
        })
      );
      expect(customMocks.insertedPendingEffects).toHaveLength(1);
      expect(customMocks.insertedPendingEffects[0]).toMatchObject({
        effect_type: 'custom_legacy_effect',
        dedupe_key: `custom:${tc.name}`,
        transition_kind: tc.expectedKind,
        sync_run_id: null,
      });
    }
  });

  it('Turn-3 Gap 2: detects legacy syncRunId replays durably via entra_contact_link_transitions and entra_transition_pending_effects after JSON metadata marker eviction (zero row locks) and records transition history even without live seats', async () => {
    const {
      markDisabledEntraUsersInactive,
      markDeletedEntraUsersInactive,
      markExcludedEntraUsersInactive,
    } = await import('@ee/lib/integrations/entra/sync/disableHandler');
    const { buildEntraCoManagedSeatEffectDedupeKey } = await import(
      '@ee/lib/integrations/entra/sync/coManagedSeatTransitionEffect'
    );

    const uuidSyncRunId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const nonUuidSyncRunId = 'legacy-run-non-uuid-1';

    const cases = [
      {
        name: 'disabled',
        fn: markDisabledEntraUsersInactive,
        expectedKind: 'departure' as const,
        expectedReason: 'disabled_upstream',
      },
      {
        name: 'deleted',
        fn: markDeletedEntraUsersInactive,
        expectedKind: 'departure' as const,
        expectedReason: 'deleted_upstream',
      },
      {
        name: 'excluded',
        fn: markExcludedEntraUsersInactive,
        expectedKind: 'exclusion' as const,
        expectedReason: 'excluded_by_filter',
      },
    ];

    for (const tc of cases) {
      const entraObjectId = `obj-durable-${tc.name}`;

      // 1. Applying inactivation with NO live seat still inserts a durable transition history row
      //    (validates UUID sync_run_id vs null for non-UUID syncRunId).
      const noSeatUuidMocks = buildDbMocks('client-durable', { liveSeatAssignments: [] });
      createTenantKnexMock.mockResolvedValue(noSeatUuidMocks.createTenantKnexValue);
      expect(
        await tc.fn(
          'tenant-1',
          'client-durable',
          [{ entraTenantId: 'entra-tenant-1', entraObjectId }],
          { syncRunId: uuidSyncRunId }
        )
      ).toBe(1);
      expect(noSeatUuidMocks.insertedPendingEffects).toEqual([]);
      expect(noSeatUuidMocks.insertedTransitions).toHaveLength(1);
      expect(noSeatUuidMocks.insertedTransitions[0]).toMatchObject({
        tenant: 'tenant-1',
        entra_tenant_id: 'entra-tenant-1',
        entra_object_id: entraObjectId,
        transition_kind: tc.expectedKind,
        reason: tc.expectedReason,
        from_client_id: 'client-durable',
        from_contact_name_id: 'contact-103',
        from_mapping_id: 'mapping-1',
        to_client_id: null,
        to_contact_name_id: null,
        source_deactivated: true,
        discrepancy_surfaced: false,
        sync_run_id: uuidSyncRunId,
      });
      const uuidTransitionMeta = JSON.parse(
        String(
          (noSeatUuidMocks.insertedTransitions[0].metadata as { bindings?: string[] }).bindings?.[0]
        )
      );
      expect(uuidTransitionMeta).toMatchObject({
        legacyDisableHandler: true,
        legacySyncRunId: uuidSyncRunId,
        legacyInactivationReplayKey: `${uuidSyncRunId}:${tc.expectedKind}:entra-tenant-1:${entraObjectId}:client-durable:contact-103`,
      });

      const noSeatNonUuidMocks = buildDbMocks('client-durable', { liveSeatAssignments: [] });
      createTenantKnexMock.mockResolvedValue(noSeatNonUuidMocks.createTenantKnexValue);
      expect(
        await tc.fn(
          'tenant-1',
          'client-durable',
          [{ entraTenantId: 'entra-tenant-1', entraObjectId }],
          { syncRunId: nonUuidSyncRunId }
        )
      ).toBe(1);
      expect(noSeatNonUuidMocks.insertedTransitions).toHaveLength(1);
      expect(noSeatNonUuidMocks.insertedTransitions[0].sync_run_id).toBeNull();

      // 2. Durable replay hit via entra_contact_link_transitions (JSON metadata marker absent/evicted)
      const replayKey = `${nonUuidSyncRunId}:${tc.expectedKind}:entra-tenant-1:${entraObjectId}:client-durable:contact-103`;
      const historyReplayMocks = buildDbMocks('client-durable', {
        linksByObjectId: {
          [entraObjectId]: {
            linkId: 'link-103',
            clientId: 'client-durable',
            contactNameId: 'contact-103',
            isActive: true,
            linkStatus: 'active',
            metadata: { legacyInactivationReplayKeys: ['evicted-by-newer-run'] },
          },
        },
        priorReplayTransitions: [
          {
            transition_id: 'tr-hist-1',
            entra_tenant_id: 'entra-tenant-1',
            entra_object_id: entraObjectId,
            transition_kind: tc.expectedKind,
            from_client_id: 'client-durable',
            from_contact_name_id: 'contact-103',
            legacyInactivationReplayKey: replayKey,
          },
        ],
      });
      createTenantKnexMock.mockResolvedValue(historyReplayMocks.createTenantKnexValue);
      expect(
        await tc.fn(
          'tenant-1',
          'client-durable',
          [{ entraTenantId: 'entra-tenant-1', entraObjectId }],
          { syncRunId: nonUuidSyncRunId }
        )
      ).toBe(0);
      expect(historyReplayMocks.linkUpdateWhereFilters).toEqual([]);
      expect(historyReplayMocks.contactUpdateWhereFilters).toEqual([]);
      expect(historyReplayMocks.insertedTransitions).toEqual([]);
      expect(historyReplayMocks.insertedPendingEffects).toEqual([]);
      expect(historyReplayMocks.replayReadRowLockAttempts).toEqual([]);

      // 3. Durable replay hit via entra_transition_pending_effects dedupe_key (metadata & history empty)
      const expectedDedupeKey = buildEntraCoManagedSeatEffectDedupeKey({
        transitionId: null,
        transitionKind: tc.expectedKind,
        entraTenantId: 'entra-tenant-1',
        entraObjectId,
        sourceClientId: 'client-durable',
        sourceContactNameId: 'contact-103',
        syncRunId: nonUuidSyncRunId,
        metadata: { legacySyncRunReplay: true },
      });
      const effectDedupeReplayMocks = buildDbMocks('client-durable', {
        linksByObjectId: {
          [entraObjectId]: {
            linkId: 'link-103',
            clientId: 'client-durable',
            contactNameId: 'contact-103',
            isActive: true,
            linkStatus: 'active',
            metadata: {},
          },
        },
        priorReplayEffects: [
          {
            effect_id: 'eff-hist-dedupe-1',
            dedupe_key: expectedDedupeKey,
          },
        ],
      });
      createTenantKnexMock.mockResolvedValue(effectDedupeReplayMocks.createTenantKnexValue);
      expect(
        await tc.fn(
          'tenant-1',
          'client-durable',
          [{ entraTenantId: 'entra-tenant-1', entraObjectId }],
          { syncRunId: nonUuidSyncRunId }
        )
      ).toBe(0);
      expect(effectDedupeReplayMocks.linkUpdateWhereFilters).toEqual([]);
      expect(effectDedupeReplayMocks.contactUpdateWhereFilters).toEqual([]);
      expect(effectDedupeReplayMocks.insertedTransitions).toEqual([]);
      expect(effectDedupeReplayMocks.insertedPendingEffects).toEqual([]);
      expect(effectDedupeReplayMocks.replayReadRowLockAttempts).toEqual([]);

      // 4. Durable replay hit via entra_transition_pending_effects UUID sync_run_id fallback
      const effectSyncRunReplayMocks = buildDbMocks('client-durable', {
        linksByObjectId: {
          [entraObjectId]: {
            linkId: 'link-103',
            clientId: 'client-durable',
            contactNameId: 'contact-103',
            isActive: true,
            linkStatus: 'active',
            metadata: {},
          },
        },
        priorReplayEffects: [
          {
            effect_id: 'eff-hist-syncrun-1',
            dedupe_key: 'other-dedupe-key',
            entra_tenant_id: 'entra-tenant-1',
            entra_object_id: entraObjectId,
            transition_kind: tc.expectedKind,
            source_client_id: 'client-durable',
            source_contact_name_id: 'contact-103',
            sync_run_id: uuidSyncRunId,
          },
        ],
      });
      createTenantKnexMock.mockResolvedValue(effectSyncRunReplayMocks.createTenantKnexValue);
      expect(
        await tc.fn(
          'tenant-1',
          'client-durable',
          [{ entraTenantId: 'entra-tenant-1', entraObjectId }],
          { syncRunId: uuidSyncRunId }
        )
      ).toBe(0);
      expect(effectSyncRunReplayMocks.linkUpdateWhereFilters).toEqual([]);
      expect(effectSyncRunReplayMocks.contactUpdateWhereFilters).toEqual([]);
      expect(effectSyncRunReplayMocks.insertedTransitions).toEqual([]);
      expect(effectSyncRunReplayMocks.insertedPendingEffects).toEqual([]);
      expect(effectSyncRunReplayMocks.replayReadRowLockAttempts).toEqual([]);
    }
  });

  it('S12 (F038): markDisabledEntraUsersInactive records suspect legacy seat review for unlinked identity without mutating contacts/links, and records nothing when canonically linked to another client', async () => {
    const { markDisabledEntraUsersInactive } = await import(
      '@ee/lib/integrations/entra/sync/disableHandler'
    );

    const legacyUpsertCalls: Array<{ sql: string; bindings: unknown[] }> = [];
    const contactUpdates: unknown[] = [];
    const linkUpdates: unknown[] = [];
    const clientSingleId = '33333333-3333-4333-8333-333333333333';
    const managedSingleId = '22222222-2222-4222-8222-222222222222';

    const makeTrx = (existingLinkRow: Record<string, unknown> | undefined) =>
      Object.assign(
        vi.fn((table: string) => {
          if (table === 'entra_managed_tenants') {
            const chain: any = {
              forShare: vi.fn(() => chain),
              first: vi.fn(async () => ({
                managed_tenant_id: managedSingleId,
                entra_tenant_id: 'entra-dir-single',
              })),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'entra_client_tenant_mappings') {
            const chain: any = {
              whereNotNull: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              forShare: vi.fn(() => chain),
              select: vi.fn(async () => [
                {
                  mapping_id: 'map-single',
                  managed_tenant_id: managedSingleId,
                  client_id: clientSingleId,
                  revision: 1,
                  deactivate_excluded_contacts: null,
                },
              ]),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'entra_contact_links') {
            const chain: any = {
              forUpdate: vi.fn(() => chain),
              first: vi.fn(async () => existingLinkRow),
              update: vi.fn(async (patch: unknown) => {
                linkUpdates.push(patch);
                return 1;
              }),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'entra_transition_pending_effects') {
            const chain: any = {
              whereIn: vi.fn(() => chain),
              first: vi.fn(async () => undefined),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'users as u') {
            const query: any = {
              where: vi.fn(() => query),
              andWhereRaw: vi.fn(() => query),
              join: vi.fn(() => query),
              select: vi.fn(() => query),
              then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) =>
                Promise.resolve([]).then(resolve, reject),
            };
            return withTenantScope(query);
          }

          if (table === 'portal_invitations') {
            const query: any = {
              where: vi.fn(() => query),
              whereNull: vi.fn(() => query),
              first: vi.fn(async () => undefined),
              select: vi.fn(async () => []),
            };
            return withTenantScope(query);
          }

        if (table === 'co_managed_seat_assignments as a') {
            const chain: any = {
              where: vi.fn(() => chain),
              whereNot: vi.fn(() => chain),
              whereNull: vi.fn(() => chain),
              whereIn: vi.fn(() => chain),
              andWhere: vi.fn(() => chain),
              whereRaw: vi.fn(() => chain),
              orWhereRaw: vi.fn(() => chain),
              join: vi.fn(() => chain),
              leftJoin: vi.fn(() => chain),
              select: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              then: (resolve: (v: unknown) => unknown) =>
                Promise.resolve([
                  {
                    assignment_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                    arrangement_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                    client_id: clientSingleId,
                    contact_id: null,
                    state: 'active',
                    user_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
                    invitation_id: null,
                    user_email: 'unlinked.legacy@single.test',
                    invitation_email: null,
                    invitation_email_normalized: null,
                  },
                ]).then(resolve),
            };
            return withTenantScope(chain);
          }
          if (table === 'contacts') {
            const chain: any = {
              update: vi.fn(async (patch: unknown) => {
                contactUpdates.push(patch);
                return 1;
              }),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          throw new Error(`Unexpected table ${table}`);
        }),
        {
          isTransaction: true,
          fn: { now: vi.fn(() => 'db-now') },
          raw: vi.fn(async (sql: string, bindings: unknown[] = []) => {
            if (sql.includes('INSERT INTO entra_legacy_co_managed_seat_reviews')) {
              legacyUpsertCalls.push({ sql, bindings });
              return { rows: [{ review_id: 'rev-legacy-dis-1', inserted: true }] };
            }
            return { rows: [] };
          }),
        }
      );

    // 1. Unlinked identity (!existingLink?.link_id) -> returns 0 AND records legacy seat review
    createTenantKnexMock.mockResolvedValueOnce({
      knex: {
        transaction: vi.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(makeTrx(undefined))),
      },
    });
    const unlinkedCount = await markDisabledEntraUsersInactive(
      '11111111-1111-4111-8111-111111111111',
      clientSingleId,
      [
        {
          entraTenantId: 'entra-dir-single',
          entraObjectId: 'obj-unlinked-dis',
          displayName: 'Unlinked Legacy Tech',
          email: 'unlinked.legacy@single.test',
          userPrincipalName: 'unlinked.legacy@single.test',
        },
      ],
      { managedTenantId: managedSingleId, syncRunId: 'legacy-unlinked-run-1' }
    );

    expect(unlinkedCount).toBe(0);
    expect(contactUpdates).toEqual([]);
    expect(linkUpdates).toEqual([]);
    expect(legacyUpsertCalls).toHaveLength(1);
    expect(legacyUpsertCalls[0].bindings[3]).toBe(clientSingleId);
    expect(legacyUpsertCalls[0].bindings[5]).toBe('obj-unlinked-dis');
    expect(legacyUpsertCalls[0].bindings[11]).toBe('departure');
    expect(legacyUpsertCalls[0].bindings[13]).toBeNull(); // link_id
    expect(legacyUpsertCalls[0].bindings[14]).toBe(clientSingleId); // source_client_id
    expect(legacyUpsertCalls[0].bindings[15]).toBeNull(); // source_contact_name_id
    expect(legacyUpsertCalls[0].bindings[18]).toBe('unlinked.legacy@single.test');

    // 2. Identity canonically linked to a DIFFERENT client -> returns 0 and records NO review
    createTenantKnexMock.mockResolvedValueOnce({
      knex: {
        transaction: vi.fn(async (cb: (t: unknown) => Promise<unknown>) =>
          cb(
            makeTrx({
              link_id: 'link-other-client',
              client_id: '44444444-4444-4444-8444-444444444444',
              contact_name_id: 'contact-other',
              is_active: true,
              link_status: 'active',
              metadata: {},
            })
          )
        ),
      },
    });
    const foreignCount = await markDisabledEntraUsersInactive(
      '11111111-1111-4111-8111-111111111111',
      clientSingleId,
      [
        {
          entraTenantId: 'entra-dir-single',
          entraObjectId: 'obj-other-client',
          email: 'unlinked.legacy@single.test',
          userPrincipalName: 'unlinked.legacy@single.test',
        },
      ],
      { managedTenantId: managedSingleId }
    );

    expect(foreignCount).toBe(0);
    expect(legacyUpsertCalls).toHaveLength(1); // unchanged — NO review written for foreign-owned link
  });
});
