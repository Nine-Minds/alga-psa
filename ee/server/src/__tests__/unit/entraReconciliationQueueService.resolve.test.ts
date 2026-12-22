import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();
const upsertEntraContactLinkActiveMock = vi.fn();
const createContactMock = vi.fn();

vi.mock('@/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
  runWithTenant: runWithTenantMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/contactLinkRepository', () => ({
  upsertEntraContactLinkActive: upsertEntraContactLinkActiveMock,
}));

vi.mock('@alga-psa/shared/models/contactCreateCommand', () => ({
  createContactAs: createContactMock,
}));

const actor = { user_id: 'resolver-117', user_type: 'internal', tenant: 'tenant-117' } as any;

interface QueueHarnessConfig {
  queueRow: Record<string, unknown> | null;
  mappingRow?: Record<string, unknown> | null;
  managedTenantRow?: Record<string, unknown> | null;
  identityLinkRow?: Record<string, unknown> | null;
  contactRow?: Record<string, unknown> | null;
  contactActiveLinkRow?: Record<string, unknown> | null;
}

function buildQueueTrxHarness(config: QueueHarnessConfig & {
  lockedQueueRow?: Record<string, unknown> | null;
}) {
  const queueUpdateMock = vi.fn(async () => 1);
  const lockOrder: string[] = [];
  let queueReadCount = 0;
  const mappingRow =
    config.mappingRow === undefined && config.queueRow
      ? {
          mapping_id: 'mapping-default',
          managed_tenant_id: config.queueRow.managed_tenant_id ?? 'managed-default',
          client_id: config.queueRow.client_id,
          revision: 1,
          deactivate_excluded_contacts: null,
        }
      : config.mappingRow;
  const managedTenantRow =
    config.managedTenantRow === undefined && config.queueRow
      ? {
          managed_tenant_id: config.queueRow.managed_tenant_id ?? 'managed-default',
          entra_tenant_id: config.queueRow.entra_tenant_id,
        }
      : config.managedTenantRow;

  const trxMock = Object.assign(
    vi.fn((table: string) => {
      if (table === 'entra_contact_reconciliation_queue') {
        let isForUpdate = false;
        const chain: any = {
          forUpdate: vi.fn(() => {
            isForUpdate = true;
            lockOrder.push('entra_contact_reconciliation_queue:FOR_UPDATE');
            return chain;
          }),
          first: vi.fn(async () => {
            queueReadCount += 1;
            if (isForUpdate && config.lockedQueueRow !== undefined) {
              return config.lockedQueueRow ?? undefined;
            }
            return config.queueRow ?? undefined;
          }),
          update: queueUpdateMock,
        };
        return withTenantScope({
          where: vi.fn(() => chain),
        });
      }

      if (table.startsWith('entra_client_tenant_mappings')) {
        const query: any = {
          whereNotNull: vi.fn(() => query),
          orderBy: vi.fn((col: string, dir: string) => {
            lockOrder.push(`entra_client_tenant_mappings:ORDER_BY_${col}_${dir}`);
            return query;
          }),
          forShare: vi.fn(() => {
            lockOrder.push('entra_client_tenant_mappings:FOR_SHARE');
            return query;
          }),
          forUpdate: vi.fn(() => {
            lockOrder.push('entra_client_tenant_mappings:FOR_UPDATE');
            return query;
          }),
          select: vi.fn(async () => (mappingRow ? [mappingRow] : [])),
          join: vi.fn(() => query),
          andWhere: vi.fn(() => query),
          first: vi.fn(async () => mappingRow ?? undefined),
        };
        return withTenantScope({
          where: vi.fn(() => query),
        });
      }

      if (table === 'entra_managed_tenants') {
        const query: any = {
          forShare: vi.fn(() => {
            lockOrder.push('entra_managed_tenants:FOR_SHARE');
            return query;
          }),
          forUpdate: vi.fn(() => {
            lockOrder.push('entra_managed_tenants:FOR_UPDATE');
            return query;
          }),
          first: vi.fn(async () => managedTenantRow ?? undefined),
        };
        return withTenantScope({
          where: vi.fn(() => query),
        });
      }

      if (table === 'entra_contact_links') {
        return withTenantScope({
          where: vi.fn((filter: Record<string, unknown>) => {
            const chain: any = {
              forUpdate: vi.fn(() => {
                lockOrder.push('entra_contact_links:FOR_UPDATE');
                return chain;
              }),
              first: vi.fn(async () => {
                if ('contact_name_id' in filter) {
                  return config.contactActiveLinkRow ?? undefined;
                }
                return config.identityLinkRow ?? undefined;
              }),
            };
            return chain;
          }),
        });
      }

      if (table === 'contacts') {
        return withTenantScope({
          where: vi.fn(() => ({
            first: vi.fn(async () => config.contactRow ?? undefined),
          })),
        });
      }

      throw new Error(`Unexpected table ${table}`);
    }),
    {
      fn: { now: vi.fn(() => 'db-now') },
      raw: vi.fn((sql: string, args: unknown[]) => {
        if (sql.includes('pg_advisory_xact_lock')) {
          lockOrder.push('pg_advisory_xact_lock');
        }
        return { sql, args };
      }),
    }
  ) as any;

  createTenantKnexMock.mockResolvedValue({
    knex: {
      transaction: vi.fn(async (cb: (trx: typeof trxMock) => Promise<unknown>) => cb(trxMock)),
    },
  });

  return { trxMock, queueUpdateMock, lockOrder, getQueueReadCount: () => queueReadCount };
}

describe('reconciliationQueueService resolve flows', () => {
  beforeEach(() => {
    vi.resetModules();
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockReset();
    upsertEntraContactLinkActiveMock.mockReset();
    createContactMock.mockReset();
    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
    upsertEntraContactLinkActiveMock.mockResolvedValue(undefined);
  });

  it('T116: resolving queue to existing contact links identity with validated mapping context and resolves queue item', async () => {
    const { queueUpdateMock } = buildQueueTrxHarness({
      queueRow: {
        queue_item_id: 'queue-116',
        managed_tenant_id: 'managed-116',
        client_id: 'client-116',
        entra_tenant_id: 'entra-tenant-116',
        entra_object_id: 'entra-object-116',
        user_principal_name: 'user116@example.com',
        display_name: 'User 116',
        email: 'user116@example.com',
        status: 'open',
      },
      mappingRow: {
        mapping_id: 'mapping-116',
        managed_tenant_id: 'managed-116',
        client_id: 'client-116',
        revision: 3,
      },
      contactRow: {
        contact_name_id: 'contact-116',
        client_id: 'client-116',
      },
    });

    const { resolveEntraQueueToExistingContact } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );
    const result = await resolveEntraQueueToExistingContact({
      tenantId: 'tenant-116',
      queueItemId: 'queue-116',
      contactNameId: 'contact-116',
      resolvedBy: 'resolver-116',
    });

    expect(result).toEqual({
      queueItemId: 'queue-116',
      contactNameId: 'contact-116',
    });
    expect(upsertEntraContactLinkActiveMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-116',
        clientId: 'client-116',
        contactNameId: 'contact-116',
        managedTenantId: 'managed-116',
        mappingId: 'mapping-116',
        expectedMappingRevision: 3,
        expectedPriorClientId: null,
        user: expect.objectContaining({
          entraTenantId: 'entra-tenant-116',
          entraObjectId: 'entra-object-116',
          email: 'user116@example.com',
        }),
      })
    );
    expect(queueUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'resolved',
        resolution_action: 'link_existing',
        resolved_contact_id: 'contact-116',
        resolved_by: 'resolver-116',
      })
    );
  });

  it('T117: resolving queue to new contact creates contact, links identity with mapping guard, and resolves queue', async () => {
    const { queueUpdateMock } = buildQueueTrxHarness({
      queueRow: {
        queue_item_id: 'queue-117',
        managed_tenant_id: 'managed-117',
        client_id: 'client-117',
        entra_tenant_id: 'entra-tenant-117',
        entra_object_id: 'entra-object-117',
        user_principal_name: 'user117@example.com',
        display_name: 'User 117',
        email: 'USER117@EXAMPLE.COM',
        status: 'open',
      },
      mappingRow: {
        mapping_id: 'mapping-117',
        managed_tenant_id: 'managed-117',
        client_id: 'client-117',
        revision: 2,
      },
    });
    createContactMock.mockResolvedValue({ contact_name_id: 'contact-117' });

    const { resolveEntraQueueToNewContact } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );
    const result = await resolveEntraQueueToNewContact({
      tenantId: 'tenant-117',
      queueItemId: 'queue-117',
      actor,
      resolvedBy: 'resolver-117',
    });

    expect(result).toEqual({
      queueItemId: 'queue-117',
      contactNameId: 'contact-117',
    });
    expect(createContactMock).toHaveBeenCalledTimes(1);
    expect(createContactMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenant: 'tenant-117',
        actor,
        input: expect.objectContaining({
          full_name: 'User 117',
          email: 'user117@example.com',
          client_id: 'client-117',
        }),
      })
    );
    expect(upsertEntraContactLinkActiveMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-117',
        clientId: 'client-117',
        contactNameId: 'contact-117',
        managedTenantId: 'managed-117',
        mappingId: 'mapping-117',
        expectedMappingRevision: 2,
        user: expect.objectContaining({
          entraTenantId: 'entra-tenant-117',
          entraObjectId: 'entra-object-117',
          email: 'USER117@EXAMPLE.COM',
        }),
      })
    );
    expect(queueUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'resolved',
        resolution_action: 'create_new',
        resolved_contact_id: 'contact-117',
        resolved_by: 'resolver-117',
      })
    );
  });

  it('resolve-new: a refused create (no contact:create, or client out of scope) writes no link and resolves no queue item', async () => {
    const { queueUpdateMock } = buildQueueTrxHarness({
      queueRow: {
        queue_item_id: 'queue-119',
        managed_tenant_id: 'managed-119',
        client_id: 'client-119',
        entra_tenant_id: 'entra-tenant-119',
        entra_object_id: 'entra-object-119',
        user_principal_name: 'user119@example.com',
        display_name: 'User 119',
        email: 'user119@example.com',
        status: 'open',
      },
    });
    createContactMock.mockRejectedValue(new Error('Permission denied: Cannot create contacts'));

    const { resolveEntraQueueToNewContact } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );

    await expect(
      resolveEntraQueueToNewContact({
        tenantId: 'tenant-119',
        queueItemId: 'queue-119',
        actor: { user_id: 'no-create', user_type: 'internal', tenant: 'tenant-119' } as any,
        resolvedBy: 'no-create',
      })
    ).rejects.toThrow('Permission denied: Cannot create contacts');

    expect(createContactMock).toHaveBeenCalledTimes(1);
    expect(upsertEntraContactLinkActiveMock).not.toHaveBeenCalled();
    expect(queueUpdateMock).not.toHaveBeenCalled();
  });

  it('T118: resolve-to-existing rejects cross-client and cross-tenant contact targets', async () => {
    buildQueueTrxHarness({
      queueRow: {
        queue_item_id: 'queue-118-a',
        managed_tenant_id: 'managed-118',
        client_id: 'client-a',
        entra_tenant_id: 'entra-tenant-118',
        entra_object_id: 'entra-object-118',
        user_principal_name: 'user118@example.com',
        display_name: 'User 118',
        email: 'user118@example.com',
        status: 'open',
      },
      contactRow: {
        contact_name_id: 'contact-118',
        client_id: 'client-b',
      },
    });

    const { resolveEntraQueueToExistingContact } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );

    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: 'tenant-118',
        queueItemId: 'queue-118-a',
        contactNameId: 'contact-118',
      })
    ).rejects.toThrow('Queue item and contact belong to different clients.');

    buildQueueTrxHarness({
      queueRow: {
        queue_item_id: 'queue-118-b',
        managed_tenant_id: 'managed-118',
        client_id: 'client-118',
        entra_tenant_id: 'entra-tenant-118',
        entra_object_id: 'entra-object-118',
        user_principal_name: 'user118@example.com',
        display_name: 'User 118',
        email: 'user118@example.com',
        status: 'open',
      },
      contactRow: null,
    });

    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: 'tenant-118',
        queueItemId: 'queue-118-b',
        contactNameId: 'contact-other-tenant',
      })
    ).rejects.toThrow('Contact does not exist for this tenant.');

    expect(upsertEntraContactLinkActiveMock).not.toHaveBeenCalled();
  });

  it('F030: rejects resolve-existing when mapping is obsolete, revision is stale, owner is foreign, or target contact is linked elsewhere', async () => {
    const { resolveEntraQueueToExistingContact } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );

    const baseQueueRow = {
      queue_item_id: 'queue-f30',
      managed_tenant_id: 'managed-1',
      client_id: 'client-a',
      entra_tenant_id: 'entra-tenant-1',
      entra_object_id: 'entra-object-1',
      user_principal_name: 'user@example.com',
      display_name: 'User',
      email: 'user@example.com',
      status: 'open',
      payload: { reason: 'multiple_email_matches', mappingRevision: 2 },
    };

    // 1. Missing/inactive mapping -> OBSOLETE_MAPPING
    buildQueueTrxHarness({ queueRow: baseQueueRow, mappingRow: null });
    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: 'tenant-1',
        queueItemId: 'queue-f30',
        contactNameId: 'contact-a',
      })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING' });

    // 2. Stale mapping revision -> STALE_MAPPING_REVISION
    buildQueueTrxHarness({
      queueRow: baseQueueRow,
      mappingRow: { mapping_id: 'm1', managed_tenant_id: 'managed-1', client_id: 'client-a', revision: 5 },
    });
    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: 'tenant-1',
        queueItemId: 'queue-f30',
        contactNameId: 'contact-a',
      })
    ).rejects.toMatchObject({ code: 'STALE_MAPPING_REVISION' });

    // 3. Identity owned by sibling client -> FOREIGN_OWNER
    buildQueueTrxHarness({
      queueRow: baseQueueRow,
      mappingRow: { mapping_id: 'm1', managed_tenant_id: 'managed-1', client_id: 'client-a', revision: 2 },
      identityLinkRow: {
        link_id: 'l-foreign',
        client_id: 'client-b',
        contact_name_id: 'contact-b',
        is_active: true,
        link_status: 'active',
      },
    });
    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: 'tenant-1',
        queueItemId: 'queue-f30',
        contactNameId: 'contact-a',
      })
    ).rejects.toMatchObject({ code: 'FOREIGN_OWNER' });

    // 4. Target contact already actively linked to a different Entra identity -> CONTACT_ALREADY_LINKED
    buildQueueTrxHarness({
      queueRow: baseQueueRow,
      mappingRow: { mapping_id: 'm1', managed_tenant_id: 'managed-1', client_id: 'client-a', revision: 2 },
      contactRow: { contact_name_id: 'contact-a', client_id: 'client-a' },
      contactActiveLinkRow: {
        link_id: 'l-other',
        entra_tenant_id: 'entra-tenant-1',
        entra_object_id: 'other-entra-object',
      },
    });
    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: 'tenant-1',
        queueItemId: 'queue-f30',
        contactNameId: 'contact-a',
      })
    ).rejects.toMatchObject({ code: 'CONTACT_ALREADY_LINKED' });

    expect(upsertEntraContactLinkActiveMock).not.toHaveBeenCalled();
  });

  it('F030: rejects resolve-new when identity is already actively linked or owned by another client before calling createContactAs', async () => {
    const { resolveEntraQueueToNewContact } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );

    const baseQueueRow = {
      queue_item_id: 'queue-new-f30',
      managed_tenant_id: 'managed-1',
      client_id: 'client-a',
      entra_tenant_id: 'entra-tenant-1',
      entra_object_id: 'entra-object-1',
      user_principal_name: 'user@example.com',
      display_name: 'User',
      email: 'user@example.com',
      status: 'open',
    };

    buildQueueTrxHarness({
      queueRow: baseQueueRow,
      identityLinkRow: {
        link_id: 'l-existing',
        client_id: 'client-a',
        contact_name_id: 'contact-existing',
        is_active: true,
        link_status: 'active',
      },
    });

    await expect(
      resolveEntraQueueToNewContact({
        tenantId: 'tenant-1',
        queueItemId: 'queue-new-f30',
        actor,
      })
    ).rejects.toMatchObject({ code: 'IDENTITY_ALREADY_LINKED' });

    buildQueueTrxHarness({
      queueRow: baseQueueRow,
      identityLinkRow: {
        link_id: 'l-foreign',
        client_id: 'client-b',
        contact_name_id: 'contact-b',
        is_active: true,
        link_status: 'active',
      },
    });

    await expect(
      resolveEntraQueueToNewContact({
        tenantId: 'tenant-1',
        queueItemId: 'queue-new-f30',
        actor,
      })
    ).rejects.toMatchObject({ code: 'FOREIGN_OWNER' });

    expect(createContactMock).not.toHaveBeenCalled();
    expect(upsertEntraContactLinkActiveMock).not.toHaveBeenCalled();
  });

  it('F030: dismissEntraQueueItem preserves missing-item error, re-checks mapping/owner, and rejects obsolete items', async () => {
    const { dismissEntraQueueItem } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );

    buildQueueTrxHarness({ queueRow: null });
    await expect(
      dismissEntraQueueItem({ tenantId: 'tenant-1', queueItemId: 'missing' })
    ).rejects.toThrow('Queue item does not exist for this tenant.');

    const openQueueRow = {
      queue_item_id: 'queue-dismiss',
      managed_tenant_id: 'managed-1',
      client_id: 'client-a',
      entra_tenant_id: 'entra-tenant-1',
      entra_object_id: 'entra-object-1',
      status: 'open',
      payload: { mappingRevision: 1 },
    };

    // Obsolete mapping rejected without mutating queue item.
    const obsoleteHarness = buildQueueTrxHarness({ queueRow: openQueueRow, mappingRow: null });
    await expect(
      dismissEntraQueueItem({ tenantId: 'tenant-1', queueItemId: 'queue-dismiss' })
    ).rejects.toMatchObject({ code: 'OBSOLETE_MAPPING' });
    expect(obsoleteHarness.queueUpdateMock).not.toHaveBeenCalled();

    // Foreign owner rejected without mutating queue item.
    const foreignHarness = buildQueueTrxHarness({
      queueRow: openQueueRow,
      identityLinkRow: {
        link_id: 'l-b',
        client_id: 'client-b',
        contact_name_id: 'contact-b',
        is_active: true,
        link_status: 'active',
      },
    });
    await expect(
      dismissEntraQueueItem({ tenantId: 'tenant-1', queueItemId: 'queue-dismiss' })
    ).rejects.toMatchObject({ code: 'FOREIGN_OWNER' });
    expect(foreignHarness.queueUpdateMock).not.toHaveBeenCalled();

    // ClientId mismatch rejected without mutating queue item.
    const mismatchHarness = buildQueueTrxHarness({ queueRow: openQueueRow });
    await expect(
      dismissEntraQueueItem({
        tenantId: 'tenant-1',
        queueItemId: 'queue-dismiss',
        clientId: 'client-b',
      })
    ).rejects.toMatchObject({ code: 'CLIENT_MISMATCH' });
    expect(mismatchHarness.queueUpdateMock).not.toHaveBeenCalled();

    // Valid open item is dismissed.
    const validHarness = buildQueueTrxHarness({ queueRow: openQueueRow });
    const dismissed = await dismissEntraQueueItem({
      tenantId: 'tenant-1',
      queueItemId: 'queue-dismiss',
      userId: 'user-1',
      reason: 'duplicate mailbox',
    });
    expect(dismissed).toEqual({ queueItemId: 'queue-dismiss', status: 'dismissed' });
    expect(validHarness.queueUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'dismissed',
        resolution_action: 'dismissed',
        resolved_by: 'user-1',
      })
    );
  });

  it('rejects link/create manual resolution on excluded_contact_retained and ownership_conflict items with 409 while allowing operator dismissal', async () => {
    const {
      ENTRA_EXCLUDED_CONTACT_RETAINED_REASON,
      ENTRA_OWNERSHIP_CONFLICT_REASON,
      dismissEntraQueueItem,
      resolveEntraQueueToExistingContact,
      resolveEntraQueueToNewContact,
    } = await import('@ee/lib/integrations/entra/reconciliationQueueService');

    const retainedExclusionRow = {
      queue_item_id: 'queue-retained-1',
      managed_tenant_id: 'managed-1',
      client_id: 'client-a',
      entra_tenant_id: 'entra-1',
      entra_object_id: 'obj-excluded-1',
      user_principal_name: 'excl@example.com',
      display_name: 'Excluded Retained',
      email: 'excl@example.com',
      status: 'open',
      payload: {
        reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON,
        mappingId: 'mapping-default',
        mappingRevision: 1,
      },
    };

    const existingHarness = buildQueueTrxHarness({
      queueRow: retainedExclusionRow,
      contactRow: { contact_name_id: 'contact-a', client_id: 'client-a' },
    });
    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: 'tenant-1',
        queueItemId: 'queue-retained-1',
        contactNameId: 'contact-a',
      })
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_QUEUE_ITEM_REASON',
      httpStatus: 409,
    });
    expect(upsertEntraContactLinkActiveMock).not.toHaveBeenCalled();
    expect(existingHarness.queueUpdateMock).not.toHaveBeenCalled();

    const newHarness = buildQueueTrxHarness({ queueRow: retainedExclusionRow });
    await expect(
      resolveEntraQueueToNewContact({
        tenantId: 'tenant-1',
        queueItemId: 'queue-retained-1',
        actor,
      })
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_QUEUE_ITEM_REASON',
      httpStatus: 409,
    });
    expect(createContactMock).not.toHaveBeenCalled();
    expect(newHarness.queueUpdateMock).not.toHaveBeenCalled();

    const conflictRow = {
      ...retainedExclusionRow,
      queue_item_id: 'queue-conflict-1',
      client_id: null,
      payload: { reason: ENTRA_OWNERSHIP_CONFLICT_REASON },
    };
    buildQueueTrxHarness({ queueRow: conflictRow });
    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: 'tenant-1',
        queueItemId: 'queue-conflict-1',
        contactNameId: 'contact-a',
      })
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_QUEUE_ITEM_REASON',
      httpStatus: 409,
    });
    buildQueueTrxHarness({ queueRow: conflictRow });
    await expect(
      resolveEntraQueueToNewContact({
        tenantId: 'tenant-1',
        queueItemId: 'queue-conflict-1',
        actor,
      })
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_QUEUE_ITEM_REASON',
      httpStatus: 409,
    });

    // Operator dismissal remains permitted for excluded_contact_retained discrepancies.
    const dismissHarness = buildQueueTrxHarness({ queueRow: retainedExclusionRow });
    const dismissed = await dismissEntraQueueItem({
      tenantId: 'tenant-1',
      queueItemId: 'queue-retained-1',
      userId: 'operator-1',
      reason: 'intentional exception',
    });
    expect(dismissed).toEqual({ queueItemId: 'queue-retained-1', status: 'dismissed' });
    expect(dismissHarness.queueUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'dismissed',
        resolution_action: 'dismissed',
      })
    );

    // Directory-scoped ownership_conflict (client_id: null) CAN be dismissed without a clientId.
    const conflictDismissHarness = buildQueueTrxHarness({ queueRow: conflictRow });
    const conflictDismissed = await dismissEntraQueueItem({
      tenantId: 'tenant-1',
      queueItemId: 'queue-conflict-1',
      userId: 'operator-1',
      reason: 'reviewed conflict',
    });
    expect(conflictDismissed).toEqual({ queueItemId: 'queue-conflict-1', status: 'dismissed' });
    expect(conflictDismissHarness.queueUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'dismissed',
        resolution_action: 'dismissed',
        resolved_by: 'operator-1',
      })
    );

    // Passing a mismatched clientId when dismissing a directory-scoped ownership_conflict rejects with 409 CLIENT_MISMATCH.
    const conflictMismatchHarness = buildQueueTrxHarness({ queueRow: conflictRow });
    await expect(
      dismissEntraQueueItem({
        tenantId: 'tenant-1',
        queueItemId: 'queue-conflict-1',
        clientId: 'client-a',
        userId: 'operator-1',
      })
    ).rejects.toMatchObject({
      code: 'CLIENT_MISMATCH',
      httpStatus: 409,
    });
    expect(conflictMismatchHarness.queueUpdateMock).not.toHaveBeenCalled();

    // Missing/obsolete managed directory on ownership_conflict dismissal rejects with 409 OBSOLETE_MAPPING.
    const conflictObsoleteHarness = buildQueueTrxHarness({
      queueRow: conflictRow,
      managedTenantRow: null,
    });
    await expect(
      dismissEntraQueueItem({
        tenantId: 'tenant-1',
        queueItemId: 'queue-conflict-1',
        userId: 'operator-1',
      })
    ).rejects.toMatchObject({
      code: 'OBSOLETE_MAPPING',
      httpStatus: 409,
    });
    expect(conflictObsoleteHarness.queueUpdateMock).not.toHaveBeenCalled();

    // Non-ownership_conflict rows with client_id: null STILL fail with 400 MISSING_CLIENT_ID.
    const nonConflictNullClientRow = {
      ...retainedExclusionRow,
      queue_item_id: 'queue-null-client-1',
      client_id: null,
      payload: { reason: 'multiple_email_matches' },
    };
    const missingClientHarness = buildQueueTrxHarness({ queueRow: nonConflictNullClientRow });
    await expect(
      dismissEntraQueueItem({
        tenantId: 'tenant-1',
        queueItemId: 'queue-null-client-1',
        userId: 'operator-1',
      })
    ).rejects.toMatchObject({
      code: 'MISSING_CLIENT_ID',
      httpStatus: 400,
    });
    expect(missingClientHarness.queueUpdateMock).not.toHaveBeenCalled();
  });

  it('S8 lock order: acquires directory FOR SHARE -> sorted mappings FOR SHARE -> advisory lock -> link FOR UPDATE -> queue FOR UPDATE last, and re-verifies open status under lock', async () => {
    const {
      dismissEntraQueueItem,
      resolveEntraQueueToExistingContact,
      resolveEntraQueueToNewContact,
    } = await import('@ee/lib/integrations/entra/reconciliationQueueService');

    const baseQueueRow = {
      queue_item_id: 'queue-lock-order',
      managed_tenant_id: 'managed-1',
      client_id: 'client-a',
      entra_tenant_id: 'entra-tenant-1',
      entra_object_id: 'entra-object-1',
      user_principal_name: 'user@example.com',
      display_name: 'User',
      email: 'user@example.com',
      status: 'open',
    };

    const expectedOrder = [
      'entra_managed_tenants:FOR_SHARE',
      'entra_client_tenant_mappings:ORDER_BY_mapping_id_asc',
      'entra_client_tenant_mappings:FOR_SHARE',
      'pg_advisory_xact_lock',
      'entra_contact_links:FOR_UPDATE',
      'entra_contact_reconciliation_queue:FOR_UPDATE',
    ];

    const resolveExistingHarness = buildQueueTrxHarness({
      queueRow: baseQueueRow,
      contactRow: { contact_name_id: 'contact-a', client_id: 'client-a' },
    });
    await resolveEntraQueueToExistingContact({
      tenantId: 'tenant-1',
      queueItemId: 'queue-lock-order',
      contactNameId: 'contact-a',
    });
    expect(resolveExistingHarness.lockOrder).toEqual(expectedOrder);

    createContactMock.mockResolvedValue({ contact_name_id: 'contact-new' });
    const resolveNewHarness = buildQueueTrxHarness({ queueRow: baseQueueRow });
    await resolveEntraQueueToNewContact({
      tenantId: 'tenant-1',
      queueItemId: 'queue-lock-order',
      actor,
    });
    expect(resolveNewHarness.lockOrder).toEqual(expectedOrder);

    const dismissHarness = buildQueueTrxHarness({ queueRow: baseQueueRow });
    await dismissEntraQueueItem({
      tenantId: 'tenant-1',
      queueItemId: 'queue-lock-order',
      userId: 'op-1',
    });
    expect(dismissHarness.lockOrder).toEqual(expectedOrder);

    // If a concurrent writer closed the queue row before Step 5 FOR UPDATE, resolve throws QUEUE_ITEM_NOT_FOUND
    // (rolling back the transaction) and dismiss returns the already-closed status without mutating.
    const racedResolveHarness = buildQueueTrxHarness({
      queueRow: baseQueueRow,
      lockedQueueRow: { ...baseQueueRow, status: 'resolved' },
      contactRow: { contact_name_id: 'contact-a', client_id: 'client-a' },
    });
    await expect(
      resolveEntraQueueToExistingContact({
        tenantId: 'tenant-1',
        queueItemId: 'queue-lock-order',
        contactNameId: 'contact-a',
      })
    ).rejects.toMatchObject({ code: 'QUEUE_ITEM_NOT_FOUND' });
    expect(racedResolveHarness.queueUpdateMock).not.toHaveBeenCalled();

    const racedDismissHarness = buildQueueTrxHarness({
      queueRow: baseQueueRow,
      lockedQueueRow: { ...baseQueueRow, status: 'resolved' },
    });
    const dismissRes = await dismissEntraQueueItem({
      tenantId: 'tenant-1',
      queueItemId: 'queue-lock-order',
      userId: 'op-1',
    });
    expect(dismissRes).toEqual({ queueItemId: 'queue-lock-order', status: 'resolved' });
    expect(racedDismissHarness.queueUpdateMock).not.toHaveBeenCalled();
  });
});
