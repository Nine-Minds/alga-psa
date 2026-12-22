// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const hoisted = vi.hoisted(() => ({
  requireEntraAccessMock: vi.fn(),
  confirmEntraMappingsMock: vi.fn(),
  createTenantKnexMock: vi.fn(),
  runWithTenantMock: vi.fn(),
  activeMappingsRows: [] as Array<Record<string, unknown>>,
  managedTenantForUpdateMock: vi.fn(),
  mappingsWhereInMock: vi.fn(),
  mappingsUpdateMock: vi.fn(async () => 1),
  mappingsInsertMock: vi.fn(async () => [1]),
  clientsUpdateMock: vi.fn(async () => 1),
}));

vi.mock('@ee/app/api/integrations/entra/_guards', () => ({
  requireEntraAccess: hoisted.requireEntraAccessMock,
}));

vi.mock('../../app/api/integrations/entra/_guards', () => ({
  requireEntraAccess: hoisted.requireEntraAccessMock,
}));

vi.mock('@ee/lib/integrations/entra/mapping/confirmMappingsService', () => ({
  confirmEntraMappings: hoisted.confirmEntraMappingsMock,
}));

vi.mock('@enterprise/lib/integrations/entra/mapping/confirmMappingsService', () => ({
  confirmEntraMappings: hoisted.confirmEntraMappingsMock,
}));

vi.mock('@ee/lib/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  runWithTenant: hoisted.runWithTenantMock,
}));

vi.mock('@enterprise/lib/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  runWithTenant: hoisted.runWithTenantMock,
}));

vi.mock('@/lib/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  runWithTenant: hoisted.runWithTenantMock,
}));

import {
  ENTRA_SHARED_DIRECTORY_WRITES_ENABLED,
  EntraMappingConflictError,
  EntraMappingReconciliationRequiredError,
  EntraMappingTransferAmbiguousError,
  EntraMappingValidationError,
  inspectEntraMappingAffectedLinks,
  inspectEntraMappingAffectedLinksWithDb,
  isEntraMappingConflictError,
  isEntraMappingReconciliationRequiredError,
  isEntraMappingTransferAmbiguousError,
  isEntraSharedDirectoryWritesEnabled,
  remapEntraMapping,
  remapEntraMappingWithDb,
  unmapEntraMapping,
  unmapEntraMappingWithDb,
} from '@ee/lib/integrations/entra';
import {
  ENTRA_OWNERSHIP_CONFLICT_REASON,
  dismissEntraQueueItemWithDb,
  resolveEntraQueueToExistingContactWithDb,
  resolveEntraQueueToNewContactWithDb,
} from '@ee/lib/integrations/entra/reconciliationQueueService';

const AUTH_GATE = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  user: { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' },
};

function makeLegacyUnmapKnex() {
  const trx = Object.assign(
    vi.fn((table: string) => {
      if (table === 'entra_managed_tenants') {
        const chain: any = {
          forUpdate: vi.fn(() => {
            hoisted.managedTenantForUpdateMock();
            return chain;
          }),
          first: vi.fn(async () => ({ managed_tenant_id: 'mt-1' })),
        };
        return withTenantScope({
          where: vi.fn(() => chain),
        });
      }
      if (table === 'entra_client_tenant_mappings') {
        const chain: any = {
          orderBy: vi.fn(() => chain),
          forUpdate: vi.fn(() => chain),
          whereIn: vi.fn((col: string, vals: unknown[]) => {
            hoisted.mappingsWhereInMock(col, vals);
            return chain;
          }),
          select: vi.fn(async () => hoisted.activeMappingsRows),
          update: hoisted.mappingsUpdateMock,
        };
        return withTenantScope({
          where: vi.fn(() => chain),
          insert: hoisted.mappingsInsertMock,
        });
      }
      if (table === 'clients') {
        return withTenantScope({
          where: vi.fn(() => ({
            update: hoisted.clientsUpdateMock,
          })),
        });
      }
      throw new Error(`Unexpected table ${table}`);
    }),
    {
      fn: { now: vi.fn(() => 'db-now') },
    }
  ) as any;

  return Object.assign(trx, {
    transaction: vi.fn(async (cb: (t: typeof trx) => Promise<unknown>) => cb(trx)),
  });
}

describe('S14: Mapping lifecycle commands, validation contracts, obsolete conflict dismissal, and legacy route parity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.requireEntraAccessMock.mockResolvedValue(AUTH_GATE);
    hoisted.runWithTenantMock.mockImplementation(async (_t: string, fn: () => Promise<unknown>) =>
      fn()
    );
    hoisted.activeMappingsRows = [];
    hoisted.createTenantKnexMock.mockResolvedValue({ knex: makeLegacyUnmapKnex() });
  });

  describe('Exports, dark posture, and error contracts', () => {
    it('keeps shared directory writes closed (false) and re-exports all S14 lifecycle commands and error guards', () => {
      expect(ENTRA_SHARED_DIRECTORY_WRITES_ENABLED).toBe(false);
      expect(isEntraSharedDirectoryWritesEnabled()).toBe(false);
      expect(typeof inspectEntraMappingAffectedLinks).toBe('function');
      expect(typeof inspectEntraMappingAffectedLinksWithDb).toBe('function');
      expect(typeof unmapEntraMapping).toBe('function');
      expect(typeof unmapEntraMappingWithDb).toBe('function');
      expect(typeof remapEntraMapping).toBe('function');
      expect(typeof remapEntraMappingWithDb).toBe('function');
    });

    it('constructs EntraMappingReconciliationRequiredError as a 409 conflict with affectedLinks payload', () => {
      const error = new EntraMappingReconciliationRequiredError({
        mappingId: 'map-a',
        managedTenantId: 'mt-1',
        clientId: 'client-a',
        affectedLinks: [
          {
            linkId: 'link-1',
            contactNameId: 'contact-1',
            clientId: 'client-a',
            entraTenantId: 'entra-1',
            entraObjectId: 'obj-1',
            fullName: 'Alice Example',
            email: 'alice@example.test',
            linkStatus: 'active',
          },
        ],
      });

      expect(error).toBeInstanceOf(EntraMappingConflictError);
      expect(error.status).toBe(409);
      expect(error.code).toBe('ORPHANED_LINKS_RECONCILIATION_REQUIRED');
      expect(error.affectedLinkCount).toBe(1);
      expect(error.affectedLinks).toHaveLength(1);
      expect(isEntraMappingConflictError(error)).toBe(true);
      expect(isEntraMappingReconciliationRequiredError(error)).toBe(true);
      expect(isEntraMappingReconciliationRequiredError(new Error('other'))).toBe(false);
    });

    it('constructs EntraMappingTransferAmbiguousError as a 409 conflict with structured ambiguousLinks payload', () => {
      const error = new EntraMappingTransferAmbiguousError({
        mappingId: 'map-c',
        managedTenantId: 'mt-1',
        sourceClientId: 'client-c',
        targetClientId: 'client-d',
        ambiguousLinks: [
          {
            linkId: 'link-ambig',
            contactNameId: 'contact-c',
            entraTenantId: 'entra-1',
            entraObjectId: 'obj-ambig',
            fullName: 'Dup Person',
            email: 'dup@example.test',
            candidates: [
              {
                contactNameId: 'cand-1',
                clientId: 'client-d',
                email: 'dup@example.test',
                fullName: 'Dup One',
                isInactive: false,
              },
              {
                contactNameId: 'cand-2',
                clientId: 'client-d',
                email: 'DUP@example.test',
                fullName: 'Dup Two',
                isInactive: false,
              },
            ],
          },
        ],
      });

      expect(error).toBeInstanceOf(EntraMappingConflictError);
      expect(error.status).toBe(409);
      expect(error.code).toBe('REMAP_TRANSFER_AMBIGUOUS_DESTINATION');
      expect(error.ambiguousCount).toBe(1);
      expect(error.ambiguousLinks).toHaveLength(1);
      expect(error.ambiguousLinks[0].candidates).toHaveLength(2);
      expect(isEntraMappingConflictError(error)).toBe(true);
      expect(isEntraMappingTransferAmbiguousError(error)).toBe(true);
      expect(isEntraMappingTransferAmbiguousError(new Error('other'))).toBe(false);
    });
  });

  describe('Upfront input validation', () => {
    const unusedKnex = {} as any;

    it('rejects missing mappingId on inspect, unmap, and remap', async () => {
      await expect(
        inspectEntraMappingAffectedLinksWithDb(unusedKnex, {
          tenant: 'tenant-1',
          mappingId: '   ',
        })
      ).rejects.toMatchObject({ code: 'MISSING_MAPPING_ID', status: 400 });

      await expect(
        unmapEntraMappingWithDb(unusedKnex, {
          tenant: 'tenant-1',
          userId: 'user-1',
          mappingId: '',
        })
      ).rejects.toMatchObject({ code: 'MISSING_MAPPING_ID', status: 400 });

      await expect(
        remapEntraMappingWithDb(unusedKnex, {
          tenant: 'tenant-1',
          userId: 'user-1',
          mappingId: '',
          targetClientId: 'client-b',
        })
      ).rejects.toMatchObject({ code: 'MISSING_MAPPING_ID', status: 400 });
    });

    it('rejects invalid revision and invalid linkReconciliation modes before touching the database', async () => {
      await expect(
        unmapEntraMappingWithDb(unusedKnex, {
          tenant: 'tenant-1',
          userId: 'user-1',
          mappingId: 'map-1',
          expectedRevision: 0,
        })
      ).rejects.toMatchObject({ code: 'INVALID_REVISION', status: 400 });

      await expect(
        unmapEntraMappingWithDb(unusedKnex, {
          tenant: 'tenant-1',
          userId: 'user-1',
          mappingId: 'map-1',
          linkReconciliation: 'transfer_to_target' as any,
        })
      ).rejects.toMatchObject({ code: 'INVALID_LINK_RECONCILIATION', status: 400 });

      await expect(
        remapEntraMappingWithDb(unusedKnex, {
          tenant: 'tenant-1',
          userId: 'user-1',
          mappingId: 'map-1',
          targetClientId: '   ',
        })
      ).rejects.toMatchObject({ code: 'MISSING_CLIENT_ID', status: 400 });

      await expect(
        remapEntraMappingWithDb(unusedKnex, {
          tenant: 'tenant-1',
          userId: 'user-1',
          mappingId: 'map-1',
          targetClientId: 'client-b',
          linkReconciliation: 'bogus_mode' as any,
        })
      ).rejects.toMatchObject({ code: 'INVALID_LINK_RECONCILIATION', status: 400 });

      await expect(
        remapEntraMappingWithDb(unusedKnex, {
          tenant: 'tenant-1',
          userId: 'user-1',
          mappingId: 'map-1',
          targetClientId: 'client-b',
          deactivateExcludedContacts: 'false' as any,
        })
      ).rejects.toMatchObject({ code: 'INVALID_DEACTIVATE_EXCLUDED_CONTACTS', status: 400 });

      await expect(
        remapEntraMappingWithDb(unusedKnex, {
          tenant: 'tenant-1',
          userId: 'user-1',
          mappingId: 'map-1',
          targetClientId: 'client-b',
          clientPortalEntraProvisioningMode: 'invalid' as any,
        })
      ).rejects.toMatchObject({ code: 'INVALID_PROVISIONING_MODE', status: 400 });

      await expect(
        remapEntraMappingWithDb(unusedKnex, {
          tenant: 'tenant-1',
          userId: 'user-1',
          mappingId: 'map-1',
          targetClientId: 'client-b',
          clientPortalEntitlementMembershipMode: 'direct' as any,
        })
      ).rejects.toMatchObject({ code: 'INVALID_ENTITLEMENT_MEMBERSHIP_MODE', status: 400 });

      await expect(
        remapEntraMappingWithDb(unusedKnex, {
          tenant: 'tenant-1',
          userId: 'user-1',
          mappingId: 'map-1',
          targetClientId: 'client-b',
          clientPortalWorkflowConfig: ['not-an-object'] as any,
        })
      ).rejects.toMatchObject({ code: 'INVALID_WORKFLOW_CONFIG', status: 400 });

      expect(new EntraMappingValidationError('x')).toBeInstanceOf(Error);
    });
  });

  describe('Obsolete ownership_conflict dismissal guard', () => {
    function buildOwnershipConflictDismissDb(activeMappings: Array<{ mapping_id: string; client_id: string }>) {
      const queueUpdateMock = vi.fn(async () => 1);
      const trx = Object.assign(
        vi.fn((table: string) => {
          if (table === 'entra_contact_reconciliation_queue') {
            const chain: any = {
              forUpdate: vi.fn(() => chain),
              first: vi.fn(async () => ({
                queue_item_id: 'q-conflict-1',
                managed_tenant_id: 'mt-1',
                client_id: null,
                entra_tenant_id: 'entra-1',
                entra_object_id: 'obj-1',
                status: 'open',
                payload: {
                  reason: ENTRA_OWNERSHIP_CONFLICT_REASON,
                  competingOwners: [
                    { mappingId: 'map-a', clientId: 'client-a' },
                    { mappingId: 'map-b', clientId: 'client-b' },
                  ],
                },
              })),
              update: queueUpdateMock,
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'entra_managed_tenants') {
            const chain: any = {
              forUpdate: vi.fn(() => chain),
              first: vi.fn(async () => ({
                managed_tenant_id: 'mt-1',
                entra_tenant_id: 'entra-1',
              })),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'entra_client_tenant_mappings') {
            return withTenantScope({
              where: vi.fn(() => ({
                whereIn: vi.fn(() => ({
                  select: vi.fn(async () => activeMappings),
                })),
              })),
            });
          }
          throw new Error(`Unexpected table ${table}`);
        }),
        {
          fn: { now: vi.fn(() => 'db-now') },
          raw: vi.fn((sql: string, args: unknown[]) => ({ sql, args })),
        }
      ) as any;

      const knex = {
        transaction: vi.fn(async (cb: (t: typeof trx) => Promise<unknown>) => cb(trx)),
      } as any;

      return { knex, queueUpdateMock };
    }

    it('rejects dismissing, resolve-existing, and resolve-new on an ownership_conflict item with 409 OBSOLETE_MAPPING when a competing mappingId was retired', async () => {
      const { knex, queueUpdateMock } = buildOwnershipConflictDismissDb([
        { mapping_id: 'map-b', client_id: 'client-b' },
      ]);
      const actor = { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' } as any;

      await expect(
        dismissEntraQueueItemWithDb(knex, {
          tenantId: 'tenant-1',
          queueItemId: 'q-conflict-1',
          userId: 'user-1',
        })
      ).rejects.toMatchObject({
        code: 'OBSOLETE_MAPPING',
        httpStatus: 409,
      });

      await expect(
        resolveEntraQueueToExistingContactWithDb(knex, {
          tenantId: 'tenant-1',
          queueItemId: 'q-conflict-1',
          contactNameId: 'contact-b',
          resolvedBy: 'user-1',
        })
      ).rejects.toMatchObject({
        code: 'OBSOLETE_MAPPING',
        httpStatus: 409,
      });

      await expect(
        resolveEntraQueueToNewContactWithDb(knex, {
          tenantId: 'tenant-1',
          queueItemId: 'q-conflict-1',
          actor,
          resolvedBy: 'user-1',
        })
      ).rejects.toMatchObject({
        code: 'OBSOLETE_MAPPING',
        httpStatus: 409,
      });

      expect(queueUpdateMock).not.toHaveBeenCalled();
    });

    it('permits dismissing an ownership_conflict item and rejects resolve-existing/resolve-new with 409 UNSUPPORTED_QUEUE_ITEM_REASON when all competing mappings remain active', async () => {
      const { knex, queueUpdateMock } = buildOwnershipConflictDismissDb([
        { mapping_id: 'map-a', client_id: 'client-a' },
        { mapping_id: 'map-b', client_id: 'client-b' },
      ]);
      const actor = { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' } as any;

      await expect(
        resolveEntraQueueToExistingContactWithDb(knex, {
          tenantId: 'tenant-1',
          queueItemId: 'q-conflict-1',
          contactNameId: 'contact-b',
          resolvedBy: 'user-1',
        })
      ).rejects.toMatchObject({
        code: 'UNSUPPORTED_QUEUE_ITEM_REASON',
        httpStatus: 409,
      });

      await expect(
        resolveEntraQueueToNewContactWithDb(knex, {
          tenantId: 'tenant-1',
          queueItemId: 'q-conflict-1',
          actor,
          resolvedBy: 'user-1',
        })
      ).rejects.toMatchObject({
        code: 'UNSUPPORTED_QUEUE_ITEM_REASON',
        httpStatus: 409,
      });

      const result = await dismissEntraQueueItemWithDb(knex, {
        tenantId: 'tenant-1',
        queueItemId: 'q-conflict-1',
        userId: 'user-1',
        reason: 'reviewed overlap',
      });

      expect(result).toEqual({ queueItemId: 'q-conflict-1', status: 'dismissed' });
      expect(queueUpdateMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('Legacy directory-addressed unmap and remap route parity', () => {
    it('legacy unmap route preserves single-mapping unmap behavior', async () => {
      hoisted.activeMappingsRows = [
        { mapping_id: 'map-single', client_id: 'client-1', mapping_state: 'mapped' },
      ];

      const { POST } = await import('../../app/api/integrations/entra/mappings/unmap/route');
      const res = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/unmap', {
          method: 'POST',
          body: JSON.stringify({ managedTenantId: 'mt-1' }),
        })
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({
        success: true,
        data: { managedTenantId: 'mt-1', status: 'unmapped' },
      });
      expect(hoisted.managedTenantForUpdateMock).toHaveBeenCalledTimes(1);
      expect(hoisted.mappingsWhereInMock).toHaveBeenCalledWith('mapping_id', ['map-single']);
      expect(hoisted.mappingsUpdateMock).toHaveBeenCalledWith(
        expect.objectContaining({ is_active: false })
      );
      expect(hoisted.mappingsInsertMock).toHaveBeenCalledWith(
        expect.objectContaining({
          managed_tenant_id: 'mt-1',
          client_id: null,
          mapping_state: 'unmapped',
          is_active: true,
        })
      );
      expect(hoisted.clientsUpdateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          entra_tenant_id: null,
          entra_primary_domain: null,
        })
      );
    });

    it('legacy unmap route refuses to wipe multiple active sibling mappings with 409', async () => {
      hoisted.activeMappingsRows = [
        { mapping_id: 'map-a', client_id: 'client-a', mapping_state: 'mapped' },
        { mapping_id: 'map-b', client_id: 'client-b', mapping_state: 'mapped' },
      ];

      const { POST } = await import('../../app/api/integrations/entra/mappings/unmap/route');
      const res = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/unmap', {
          method: 'POST',
          body: JSON.stringify({ managedTenantId: 'mt-shared' }),
        })
      );

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body).toMatchObject({
        success: false,
        code: 'MULTIPLE_ACTIVE_MAPPINGS',
      });
      expect(hoisted.mappingsUpdateMock).not.toHaveBeenCalled();
      expect(hoisted.mappingsInsertMock).not.toHaveBeenCalled();
      expect(hoisted.clientsUpdateMock).not.toHaveBeenCalled();
    });

    it('legacy remap route delegates single-mapping remap to confirmEntraMappings unchanged', async () => {
      hoisted.confirmEntraMappingsMock.mockResolvedValueOnce({ confirmedMappings: 1 });

      const { POST } = await import('../../app/api/integrations/entra/mappings/remap/route');
      const res = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/remap', {
          method: 'POST',
          body: JSON.stringify({ managedTenantId: 'mt-1', targetClientId: 'client-2' }),
        })
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({
        success: true,
        data: {
          managedTenantId: 'mt-1',
          targetClientId: 'client-2',
          status: 'remapped',
          confirmedMappings: 1,
        },
      });
      expect(hoisted.confirmEntraMappingsMock).toHaveBeenCalledWith({
        tenant: 'tenant-1',
        userId: 'user-1',
        mappings: [
          {
            managedTenantId: 'mt-1',
            clientId: 'client-2',
            mappingState: 'mapped',
          },
        ],
      });
    });

    it('legacy remap route maps shared-directory refusals and mapping conflicts to explicit 409 JSON responses', async () => {
      const { POST } = await import('../../app/api/integrations/entra/mappings/remap/route');

      hoisted.confirmEntraMappingsMock.mockRejectedValueOnce(
        new EntraMappingValidationError(
          'Shared multi-client Entra directory mappings are not enabled.',
          'SHARED_DIRECTORY_WRITES_DISABLED'
        )
      );
      const sharedRefusedRes = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/remap', {
          method: 'POST',
          body: JSON.stringify({ managedTenantId: 'mt-shared', targetClientId: 'client-3' }),
        })
      );
      expect(sharedRefusedRes.status).toBe(409);
      expect(await sharedRefusedRes.json()).toEqual({
        success: false,
        error: 'Shared multi-client Entra directory mappings are not enabled.',
        code: 'SHARED_DIRECTORY_WRITES_DISABLED',
      });

      hoisted.confirmEntraMappingsMock.mockRejectedValueOnce(
        new EntraMappingConflictError('Stale mapping revision.', 'STALE_REVISION')
      );
      const conflictRes = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/remap', {
          method: 'POST',
          body: JSON.stringify({ managedTenantId: 'mt-1', targetClientId: 'client-2' }),
        })
      );
      expect(conflictRes.status).toBe(409);
      expect(await conflictRes.json()).toEqual({
        success: false,
        error: 'Stale mapping revision.',
        code: 'STALE_REVISION',
      });

      hoisted.confirmEntraMappingsMock.mockRejectedValueOnce(
        new EntraMappingValidationError('Selected client was not found.', 'CLIENT_NOT_FOUND')
      );
      const validationRes = await POST(
        new Request('http://localhost/api/integrations/entra/mappings/remap', {
          method: 'POST',
          body: JSON.stringify({ managedTenantId: 'mt-1', targetClientId: 'client-missing' }),
        })
      );
      expect(validationRes.status).toBe(400);
      expect(await validationRes.json()).toEqual({
        success: false,
        error: 'Selected client was not found.',
      });
    });
  });
});
