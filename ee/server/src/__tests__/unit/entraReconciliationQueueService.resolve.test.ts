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

  it('T116: resolving queue to existing contact links identity and marks queue item resolved', async () => {
    const queueFirstMock = vi.fn(async () => ({
      queue_item_id: 'queue-116',
      managed_tenant_id: 'managed-116',
      client_id: 'client-116',
      entra_tenant_id: 'entra-tenant-116',
      entra_object_id: 'entra-object-116',
      user_principal_name: 'user116@example.com',
      display_name: 'User 116',
      email: 'user116@example.com',
      status: 'open',
    }));
    const queueUpdateMock = vi.fn(async () => 1);
    const contactFirstMock = vi.fn(async () => ({
      contact_name_id: 'contact-116',
      client_id: 'client-116',
    }));

    const trxMock = Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_contact_reconciliation_queue') {
          return withTenantScope({
            where: vi.fn(() => ({
              first: queueFirstMock,
              update: queueUpdateMock,
            })),
          });
        }

        if (table === 'contacts') {
          return withTenantScope({
            where: vi.fn(() => ({
              first: contactFirstMock,
            })),
          });
        }

        throw new Error(`Unexpected table ${table}`);
      }),
      {
        fn: {
          now: vi.fn(() => 'db-now'),
        },
      }
    ) as any;

    createTenantKnexMock.mockResolvedValue({
      knex: {
        transaction: vi.fn(async (cb: (trx: typeof trxMock) => Promise<unknown>) => cb(trxMock)),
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

  it('T117: resolving queue to new contact creates contact, links identity, and resolves queue', async () => {
    const queueFirstMock = vi.fn(async () => ({
      queue_item_id: 'queue-117',
      managed_tenant_id: 'managed-117',
      client_id: 'client-117',
      entra_tenant_id: 'entra-tenant-117',
      entra_object_id: 'entra-object-117',
      user_principal_name: 'user117@example.com',
      display_name: 'User 117',
      email: 'USER117@EXAMPLE.COM',
      status: 'open',
    }));
    const queueUpdateMock = vi.fn(async () => 1);
    createContactMock.mockResolvedValue({ contact_name_id: 'contact-117' });

    const trxMock = Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_contact_reconciliation_queue') {
          return withTenantScope({
            where: vi.fn(() => ({
              first: queueFirstMock,
              update: queueUpdateMock,
            })),
          });
        }

        throw new Error(`Unexpected table ${table}`);
      }),
      {
        fn: {
          now: vi.fn(() => 'db-now'),
        },
      }
    ) as any;

    createTenantKnexMock.mockResolvedValue({
      knex: {
        transaction: vi.fn(async (cb: (trx: typeof trxMock) => Promise<unknown>) => cb(trxMock)),
      },
    });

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
    const queueFirstMock = vi.fn(async () => ({
      queue_item_id: 'queue-119',
      managed_tenant_id: 'managed-119',
      client_id: 'client-119',
      entra_tenant_id: 'entra-tenant-119',
      entra_object_id: 'entra-object-119',
      user_principal_name: 'user119@example.com',
      display_name: 'User 119',
      email: 'user119@example.com',
      status: 'open',
    }));
    const queueUpdateMock = vi.fn(async () => 1);
    createContactMock.mockRejectedValue(new Error('Permission denied: Cannot create contacts'));

    const trxMock = Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_contact_reconciliation_queue') {
          return withTenantScope({
            where: vi.fn(() => ({ first: queueFirstMock, update: queueUpdateMock })),
          });
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      { fn: { now: vi.fn(() => 'db-now') } }
    ) as any;

    createTenantKnexMock.mockResolvedValue({
      knex: {
        transaction: vi.fn(async (cb: (trx: typeof trxMock) => Promise<unknown>) => cb(trxMock)),
      },
    });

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
    const queueFirstCrossClientMock = vi.fn(async () => ({
      queue_item_id: 'queue-118-a',
      managed_tenant_id: 'managed-118',
      client_id: 'client-a',
      entra_tenant_id: 'entra-tenant-118',
      entra_object_id: 'entra-object-118',
      user_principal_name: 'user118@example.com',
      display_name: 'User 118',
      email: 'user118@example.com',
      status: 'open',
    }));
    const contactFirstCrossClientMock = vi.fn(async () => ({
      contact_name_id: 'contact-118',
      client_id: 'client-b',
    }));

    const crossClientTrxMock = Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_contact_reconciliation_queue') {
          return withTenantScope({
            where: vi.fn(() => ({
              first: queueFirstCrossClientMock,
              update: vi.fn(async () => 1),
            })),
          });
        }

        if (table === 'contacts') {
          return withTenantScope({
            where: vi.fn(() => ({
              first: contactFirstCrossClientMock,
            })),
          });
        }

        throw new Error(`Unexpected table ${table}`);
      }),
      {
        fn: {
          now: vi.fn(() => 'db-now'),
        },
      }
    ) as any;

    createTenantKnexMock.mockResolvedValue({
      knex: {
        transaction: vi.fn(async (cb: (trx: typeof crossClientTrxMock) => Promise<unknown>) =>
          cb(crossClientTrxMock)
        ),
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

    const queueFirstCrossTenantMock = vi.fn(async () => ({
      queue_item_id: 'queue-118-b',
      managed_tenant_id: 'managed-118',
      client_id: 'client-118',
      entra_tenant_id: 'entra-tenant-118',
      entra_object_id: 'entra-object-118',
      user_principal_name: 'user118@example.com',
      display_name: 'User 118',
      email: 'user118@example.com',
      status: 'open',
    }));
    const contactFirstCrossTenantMock = vi.fn(async () => null);

    const crossTenantTrxMock = Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_contact_reconciliation_queue') {
          return withTenantScope({
            where: vi.fn(() => ({
              first: queueFirstCrossTenantMock,
              update: vi.fn(async () => 1),
            })),
          });
        }

        if (table === 'contacts') {
          return withTenantScope({
            where: vi.fn(() => ({
              first: contactFirstCrossTenantMock,
            })),
          });
        }

        throw new Error(`Unexpected table ${table}`);
      }),
      {
        fn: {
          now: vi.fn(() => 'db-now'),
        },
      }
    ) as any;

    createTenantKnexMock.mockResolvedValue({
      knex: {
        transaction: vi.fn(async (cb: (trx: typeof crossTenantTrxMock) => Promise<unknown>) =>
          cb(crossTenantTrxMock)
        ),
      },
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
});
