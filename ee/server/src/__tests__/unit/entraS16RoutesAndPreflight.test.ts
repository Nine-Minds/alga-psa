// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const hoisted = vi.hoisted(() => ({
  requireEntraAccessMock: vi.fn(),
  getActiveConnectionMock: vi.fn(),
  getProviderAdapterMock: vi.fn(),
  inspectAffectedLinksMock: vi.fn(),
  unmapEntraMappingMock: vi.fn(),
  remapEntraMappingMock: vi.fn(),
  runEntraPreflightMock: vi.fn(),
  isSharedWritesEnabledMock: vi.fn(),
  createTenantKnexMock: vi.fn(),
  runWithTenantMock: vi.fn(),
  roleRows: [] as Array<{ role_name: string }>,
  managedTenantRows: [] as Array<{ managed_tenant_id: string; entra_tenant_id: string }>,
  clientRows: [] as Array<{ client_id: string; client_name: string }>,
  mappingRows: [] as Array<Record<string, unknown>>,
  tenantSettingsRow: null as Record<string, unknown> | null,
}));

vi.mock('@ee/app/api/integrations/entra/_guards', () => ({
  requireEntraAccess: hoisted.requireEntraAccessMock,
}));

vi.mock('../../app/api/integrations/entra/_guards', () => ({
  requireEntraAccess: hoisted.requireEntraAccessMock,
}));

vi.mock('@ee/lib/integrations/entra/connectionRepository', () => ({
  getActiveEntraPartnerConnection: hoisted.getActiveConnectionMock,
}));

vi.mock('@ee/lib/integrations/entra/providers', () => ({
  getEntraProviderAdapter: hoisted.getProviderAdapterMock,
}));

vi.mock('@ee/lib/integrations/entra/mapping/sharedDirectoryCapability', () => ({
  ENTRA_SHARED_DIRECTORY_WRITES_ENABLED: false,
  isEntraSharedDirectoryWritesEnabled: hoisted.isSharedWritesEnabledMock,
}));

vi.mock('@ee/lib/integrations/entra/mapping/mappingLifecycleCommands', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@ee/lib/integrations/entra/mapping/mappingLifecycleCommands');
  return {
    ...actual,
    inspectEntraMappingAffectedLinks: hoisted.inspectAffectedLinksMock,
    unmapEntraMapping: hoisted.unmapEntraMappingMock,
    remapEntraMapping: hoisted.remapEntraMappingMock,
  };
});

vi.mock('@ee/lib/integrations/entra/sync/preflightService', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@ee/lib/integrations/entra/sync/preflightService');
  return {
    ...actual,
    runEntraPreflight: hoisted.runEntraPreflightMock,
  };
});

vi.mock('@ee/lib/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  runWithTenant: hoisted.runWithTenantMock,
}));

vi.mock('@/lib/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  runWithTenant: hoisted.runWithTenantMock,
}));

function createFakeKnex() {
  return {
    __fake: true,
  };
}

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  tenantDb: (_knex: unknown, _tenant: string) => ({
    table: (tableName: string) => {
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];
      const getRows = () => {
        if (tableName === 'roles') return hoisted.roleRows;
        if (tableName === 'entra_managed_tenants') return hoisted.managedTenantRows;
        if (tableName === 'clients') return hoisted.clientRows;
        if (tableName === 'entra_client_tenant_mappings') return hoisted.mappingRows;
        if (tableName === 'tenant_settings') {
          return hoisted.tenantSettingsRow ? [hoisted.tenantSettingsRow] : [];
        }
        return [];
      };
      const applyFilters = () =>
        getRows().filter((row) => filters.every((fn) => fn(row as Record<string, unknown>)));

      const builder: Record<string, unknown> = {
        where(arg1: unknown, arg2?: unknown) {
          if (typeof arg1 === 'object' && arg1 !== null) {
            const crit = arg1 as Record<string, unknown>;
            filters.push((row) => Object.entries(crit).every(([k, v]) => row[k] === v));
          } else if (typeof arg1 === 'string' && arg2 !== undefined) {
            filters.push((row) => row[arg1] === arg2);
          }
          return builder;
        },
        whereIn(col: string, values: unknown[]) {
          const set = new Set(values);
          filters.push((row) => set.has(row[col]));
          return builder;
        },
        whereRaw(_sql: string, bindings?: unknown[]) {
          if (Array.isArray(bindings) && typeof bindings[0] === 'string') {
            const needle = bindings[0].toLowerCase();
            filters.push((row) => String(row.role_name || '').toLowerCase() === needle);
          }
          return builder;
        },
        orderBy() {
          return builder;
        },
        select: async () => applyFilters(),
        first: async () => applyFilters()[0] ?? null,
        update: async () => 1,
        insert: async () => [],
      };
      return builder;
    },
  }),
}));

import {
  EntraMappingReconciliationRequiredError,
  EntraMappingRevisionConflictError,
  EntraMappingTransferAmbiguousError,
  EntraMappingValidationError,
} from '@ee/lib/integrations/entra/mapping/validation';
import { POST as unmapPost } from '@ee/app/api/integrations/entra/mappings/unmap/route';
import { POST as remapPost } from '@ee/app/api/integrations/entra/mappings/remap/route';
import { POST as preflightPost } from '@ee/app/api/integrations/entra/sync/preflight/route';
import { loadProposedDirectorySyncContextWithDb } from '@ee/lib/integrations/entra/sync/preflightService';

function jsonRequest(body: Record<string, unknown>): Request {
  return new Request('https://localhost/api/integrations/entra/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('S16 routes & proposedMappings preflight contracts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.requireEntraAccessMock.mockResolvedValue({
      tenantId: 'tenant-1',
      userId: 'user-1',
    });
    hoisted.isSharedWritesEnabledMock.mockReturnValue(false);
    hoisted.createTenantKnexMock.mockResolvedValue({ knex: createFakeKnex() });
    hoisted.runWithTenantMock.mockImplementation(
      async (_tenant: string, fn: () => Promise<unknown>) => fn()
    );
    hoisted.roleRows = [
      { role_name: 'User', client: true } as any,
      { role_name: 'Approver', client: true } as any,
    ];
    hoisted.managedTenantRows = [
      { managed_tenant_id: 'mt-1', entra_tenant_id: 'entra-dir-1' },
    ];
    hoisted.clientRows = [
      { client_id: 'client-1', client_name: 'Alpha Corp' },
      { client_id: 'client-2', client_name: 'Beta LLC' },
    ];
    hoisted.mappingRows = [];
    hoisted.tenantSettingsRow = {
      settings: {
        sso: {
          clientPortalEntraProvisioningMode: 'disabled',
          clientPortalDefaultRoleName: 'User',
        },
      },
    };
    hoisted.getActiveConnectionMock.mockResolvedValue({
      connection_id: 'conn-1',
      connection_type: 'direct',
    });
    hoisted.getProviderAdapterMock.mockReturnValue({
      listSecurityGroupsForTenant: vi.fn().mockResolvedValue([
        { id: 'grp-entitlement', displayName: 'Portal Users', kind: 'security' },
      ]),
      listDirectoryGroupsForTenant: vi.fn().mockResolvedValue([
        { id: 'grp-part-1', displayName: 'Alpha Users', kind: 'microsoft365' },
      ]),
      listSecurityGroupMemberIds: vi.fn().mockResolvedValue(new Set(['obj-1'])),
    });
  });

  it.each([
    { action: 'remap', post: remapPost, command: hoisted.remapEntraMappingMock },
    { action: 'unmap', post: unmapPost, command: hoisted.unmapEntraMappingMock },
  ])('returns a safe fallback and logs a redacted unexpected $action error', async ({ action, post, command }) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      command.mockRejectedValueOnce(new Error('Mapping command failed with Bearer fixture-token'));
      const response = await post(jsonRequest({
        mappingId: 'map-1',
        targetClientId: 'client-2',
      }));

      const fallback = `Failed to ${action} Entra tenant mapping.`;
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ success: false, error: fallback });
      expect(log).toHaveBeenCalledExactlyOnceWith(
        '[integrations/entra] Route failed',
        expect.objectContaining({
          tenantId: 'tenant-1',
          route: `/api/integrations/entra/mappings/${action}`,
          fallback,
          message: 'Mapping command failed with Bearer <redacted>',
          stack: expect.stringContaining('Mapping command failed with Bearer <redacted>'),
        })
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('fixture-token');
    } finally {
      log.mockRestore();
    }
  });

  describe('/api/integrations/entra/mappings/unmap', () => {
    it('supports inspectOnly mode via S14 inspectEntraMappingAffectedLinks', async () => {
      hoisted.inspectAffectedLinksMock.mockResolvedValueOnce({
        mappingId: 'map-1',
        managedTenantId: 'mt-1',
        clientId: 'client-1',
        entraTenantId: 'entra-dir-1',
        affectedLinkCount: 1,
        affectedLinks: [
          {
            linkId: 'link-1',
            contactNameId: 'contact-1',
            clientId: 'client-1',
            entraTenantId: 'entra-dir-1',
            entraObjectId: 'obj-1',
            fullName: 'Alice Example',
            email: 'alice@example.com',
            linkStatus: 'active',
          },
        ],
      });

      const response = await unmapPost(
        jsonRequest({ mappingId: 'map-1', managedTenantId: 'mt-1', inspectOnly: true })
      );
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload).toMatchObject({
        success: true,
        data: {
          mappingId: 'map-1',
          affectedLinkCount: 1,
          affectedLinks: [{ fullName: 'Alice Example', email: 'alice@example.com' }],
        },
      });
      expect(hoisted.inspectAffectedLinksMock).toHaveBeenCalledWith({
        tenant: 'tenant-1',
        mappingId: 'map-1',
        managedTenantId: 'mt-1',
      });
    });

    it('delegates mappingId unmap to S14 command and maps reconciliation/revision/capability errors to 409 with structured data', async () => {
      hoisted.unmapEntraMappingMock.mockRejectedValueOnce(
        new EntraMappingReconciliationRequiredError({
          mappingId: 'map-1',
          managedTenantId: 'mt-1',
          clientId: 'client-1',
          affectedLinks: [
            {
              linkId: 'link-1',
              contactNameId: 'contact-1',
              clientId: 'client-1',
              entraTenantId: 'entra-dir-1',
              entraObjectId: 'obj-1',
              fullName: 'Alice Example',
              email: 'alice@example.com',
              linkStatus: 'active',
            },
          ],
          message: 'Choose how to handle linked contacts.',
        })
      );

      const conflictRes = await unmapPost(
        jsonRequest({ mappingId: 'map-1', expectedRevision: 2 })
      );
      expect(conflictRes.status).toBe(409);
      const conflictPayload = await conflictRes.json();
      expect(conflictPayload).toMatchObject({
        success: false,
        code: 'ORPHANED_LINKS_RECONCILIATION_REQUIRED',
        data: {
          mappingId: 'map-1',
          affectedLinkCount: 1,
          affectedLinks: [{ fullName: 'Alice Example' }],
        },
      });
      expect(hoisted.unmapEntraMappingMock).toHaveBeenCalledWith(
        expect.objectContaining({
          tenant: 'tenant-1',
          mappingId: 'map-1',
          expectedRevision: 2,
          allowSharedDirectoryWrites: false,
        })
      );

      hoisted.unmapEntraMappingMock.mockRejectedValueOnce(
        new EntraMappingRevisionConflictError('Mapping changed.')
      );
      const staleRes = await unmapPost(
        jsonRequest({
          mappingId: 'map-1',
          expectedRevision: 2,
          linkReconciliation: 'retain_contacts_release_links',
        })
      );
      expect(staleRes.status).toBe(409);
      expect(await staleRes.json()).toMatchObject({
        success: false,
        code: 'STALE_REVISION',
      });

      hoisted.unmapEntraMappingMock.mockRejectedValueOnce(
        new EntraMappingValidationError(
          'Shared multi-client Entra directory mappings are not enabled.',
          'SHARED_DIRECTORY_WRITES_DISABLED'
        )
      );
      const gatedRes = await unmapPost(
        jsonRequest({
          mappingId: 'map-1',
          expectedRevision: 3,
          linkReconciliation: 'retain_contacts_release_links',
        })
      );
      expect(gatedRes.status).toBe(409);
      expect(await gatedRes.json()).toMatchObject({
        success: false,
        code: 'SHARED_DIRECTORY_WRITES_DISABLED',
      });
    });
  });

  describe('/api/integrations/entra/mappings/remap', () => {
    it('wires S14 remap with destination entitlement resolver callback and maps ambiguous destination to 409', async () => {
      hoisted.isSharedWritesEnabledMock.mockReturnValue(true);
      hoisted.remapEntraMappingMock.mockImplementationOnce(async (params) => {
        const entitlement = await params.resolveDestinationPortalEntitlement({
          tenant: 'tenant-1',
          managedTenantId: 'mt-1',
          entraTenantId: 'entra-dir-1',
          entitlementGroupId: 'grp-entitlement',
          membershipMode: 'transitive',
          entraObjectIds: ['obj-1', 'obj-2'],
        });
        expect(entitlement.has('obj-1')).toBe(true);
        expect(entitlement.has('obj-2')).toBe(false);
        return {
          status: 'remapped',
          retiredMappingId: 'map-1',
          newMappingId: 'map-2',
          managedTenantId: 'mt-1',
          entraTenantId: 'entra-dir-1',
          previousClientId: 'client-1',
          targetClientId: 'client-2',
          revision: 1,
          reconciledLinks: {
            strategy: 'transfer_to_target',
            affectedLinkCount: 2,
            transferredCount: 2,
            deactivatedLinks: 0,
            deactivatedContacts: 0,
            releasedLinks: 0,
            transitionIds: ['tr-1', 'tr-2'],
          },
        };
      });

      const okRes = await remapPost(
        jsonRequest({
          mappingId: 'map-1',
          managedTenantId: 'mt-1',
          targetClientId: 'client-2',
          expectedRevision: 4,
          linkReconciliation: 'transfer_to_target',
          clientPortalDefaultRoleName: 'Approver',
          clientPortalEntitlementGroupId: 'grp-entitlement',
        })
      );
      const okJson = await okRes.json();
      expect(okRes.status, JSON.stringify(okJson)).toBe(200);
      expect(okJson).toMatchObject({
        success: true,
        data: { status: 'remapped', newMappingId: 'map-2', targetClientId: 'client-2' },
      });

      hoisted.remapEntraMappingMock.mockRejectedValueOnce(
        new EntraMappingTransferAmbiguousError({
          mappingId: 'map-1',
          managedTenantId: 'mt-1',
          sourceClientId: 'client-1',
          targetClientId: 'client-2',
          ambiguousLinks: [
            {
              linkId: 'link-1',
              contactNameId: 'contact-1',
              entraTenantId: 'entra-dir-1',
              entraObjectId: 'obj-1',
              fullName: 'Alice Example',
              email: 'alice@example.com',
              candidates: [
                {
                  contactNameId: 'c1',
                  clientId: 'client-2',
                  fullName: 'Alice A',
                  email: 'alice@example.com',
                  isInactive: false,
                },
                {
                  contactNameId: 'c2',
                  clientId: 'client-2',
                  fullName: 'Alice B',
                  email: 'alice@example.com',
                  isInactive: true,
                },
              ],
            },
          ],
          message: 'Ambiguous destination contact.',
        })
      );
      const ambigRes = await remapPost(
        jsonRequest({
          mappingId: 'map-1',
          managedTenantId: 'mt-1',
          targetClientId: 'client-2',
          expectedRevision: 4,
          linkReconciliation: 'transfer_to_target',
        })
      );
      expect(ambigRes.status).toBe(409);
      expect(await ambigRes.json()).toMatchObject({
        success: false,
        code: 'REMAP_TRANSFER_AMBIGUOUS_DESTINATION',
        data: {
          ambiguousLinks: [
            {
              fullName: 'Alice Example',
              candidates: [{ fullName: 'Alice A' }, { fullName: 'Alice B' }],
            },
          ],
        },
      });
    });

    it('accepts and forwards clientPortalEntitlementMembershipMode: "direct" to remapEntraMapping and listSecurityGroupMemberIds', async () => {
      hoisted.isSharedWritesEnabledMock.mockReturnValue(true);
      const listSecurityGroupMemberIds = vi.fn().mockResolvedValue(new Set(['obj-1']));
      hoisted.getProviderAdapterMock.mockReturnValue({
        listSecurityGroupsForTenant: vi.fn().mockResolvedValue([
          { id: 'grp-entitlement', displayName: 'Portal Users', kind: 'security' },
        ]),
        listDirectoryGroupsForTenant: vi.fn().mockResolvedValue([]),
        listSecurityGroupMemberIds,
      });

      hoisted.remapEntraMappingMock.mockImplementationOnce(async (params) => {
        expect(params.clientPortalEntitlementMembershipMode).toBe('direct');
        await params.resolveDestinationPortalEntitlement({
          tenant: 'tenant-1',
          managedTenantId: 'mt-1',
          entraTenantId: 'entra-dir-1',
          entitlementGroupId: 'grp-entitlement',
          membershipMode: 'direct',
          entraObjectIds: ['obj-1'],
        });
        return {
          status: 'remapped',
          retiredMappingId: 'map-1',
          mappingId: 'map-2',
          managedTenantId: 'mt-1',
          entraTenantId: 'entra-dir-1',
          sourceClientId: 'client-1',
          targetClientId: 'client-2',
          revision: 2,
          reconciledLinks: {
            affectedLinkCount: 1,
            transferredCount: 1,
            transferredItems: [],
            ambiguousCount: 0,
            ambiguousItems: [],
            deactivatedLinks: 0,
            deactivatedContacts: 0,
            retainedContacts: 0,
            preservedManualInactivityCount: 0,
            transitionIds: [],
          },
        };
      });

      const res = await remapPost(
        jsonRequest({
          mappingId: 'map-1',
          managedTenantId: 'mt-1',
          targetClientId: 'client-2',
          expectedRevision: 1,
          linkReconciliation: 'transfer_to_target',
          clientPortalEntitlementGroupId: 'grp-entitlement',
          clientPortalEntitlementMembershipMode: 'direct',
        })
      );
      expect(res.status).toBe(200);
      expect(listSecurityGroupMemberIds).toHaveBeenCalledWith({
        tenant: 'tenant-1',
        managedTenantId: 'entra-dir-1',
        groupId: 'grp-entitlement',
        membershipMode: 'direct',
      });
    });
  });

  describe('/api/integrations/entra/sync/preflight (proposedMappings)', () => {
    it('enforces update access and maps SHARED_DIRECTORY_WRITES_DISABLED to 409', async () => {
      hoisted.requireEntraAccessMock.mockResolvedValueOnce(
        NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
      );
      const forbiddenRes = await preflightPost(
        jsonRequest({ managedTenantId: 'mt-1', proposedMappings: [{ clientId: 'client-1' }] })
      );
      expect(forbiddenRes.status).toBe(403);

      hoisted.runEntraPreflightMock.mockRejectedValueOnce(
        new EntraMappingValidationError(
          'Shared multi-client Entra directory mappings are not enabled.',
          'SHARED_DIRECTORY_WRITES_DISABLED'
        )
      );
      const gatedRes = await preflightPost(
        jsonRequest({
          managedTenantId: 'mt-1',
          proposedMappings: [
            { clientId: 'client-1', partitionCriteria: { version: 1, emailDomains: ['a.test'] } },
            { clientId: 'client-2', partitionCriteria: { version: 1, emailDomains: ['b.test'] } },
          ],
        })
      );
      expect(gatedRes.status).toBe(409);
      expect(await gatedRes.json()).toMatchObject({
        success: false,
        code: 'SHARED_DIRECTORY_WRITES_DISABLED',
      });
    });

    it('validates proposedMappings in memory with zero DB writes, rejecting closed capability, duplicate clients, and missing positive selectors', async () => {
      const db = createFakeKnex() as any;

      await expect(
        loadProposedDirectorySyncContextWithDb(db, {
          tenantId: 'tenant-1',
          managedTenantId: 'mt-1',
          allowSharedDirectoryWrites: false,
          proposedMappings: [
            { clientId: 'client-1', partitionCriteria: { version: 1, emailDomains: ['a.test'] } },
            { clientId: 'client-2', partitionCriteria: { version: 1, emailDomains: ['b.test'] } },
          ],
        })
      ).rejects.toMatchObject({ code: 'SHARED_DIRECTORY_WRITES_DISABLED' });

      await expect(
        loadProposedDirectorySyncContextWithDb(db, {
          tenantId: 'tenant-1',
          managedTenantId: 'mt-1',
          allowSharedDirectoryWrites: true,
          proposedMappings: [
            { clientId: 'client-1', partitionCriteria: { version: 1, emailDomains: ['a.test'] } },
            { clientId: 'client-1', partitionCriteria: { version: 1, emailDomains: ['b.test'] } },
          ],
        })
      ).rejects.toMatchObject({ code: 'DUPLICATE_CLIENT' });

      await expect(
        loadProposedDirectorySyncContextWithDb(db, {
          tenantId: 'tenant-1',
          managedTenantId: 'mt-1',
          allowSharedDirectoryWrites: true,
          proposedMappings: [
            { clientId: 'client-1', partitionCriteria: { version: 1, emailDomains: ['a.test'] } },
            { clientId: 'client-2', partitionCriteria: { version: 1, departments: ['Sales'] } },
          ],
        })
      ).rejects.toMatchObject({ code: 'MISSING_POSITIVE_SELECTOR' });

      const planned = await loadProposedDirectorySyncContextWithDb(db, {
        tenantId: 'tenant-1',
        managedTenantId: 'mt-1',
        allowSharedDirectoryWrites: true,
        proposedMappings: [
          {
            clientId: 'client-1',
            partitionCriteria: { version: 1, emailDomains: ['alpha.test'] },
            deactivateExcludedContacts: false,
            clientPortalEntraProvisioningMode: 'built_in',
            clientPortalEntitlementGroupId: 'grp-entitlement',
            clientPortalEntitlementMembershipMode: 'direct',
            clientPortalDefaultRoleName: 'Approver',
          },
          {
            clientId: 'client-2',
            partitionCriteria: { version: 1, upnSuffixes: ['beta.test'] },
            deactivateExcludedContacts: true,
            clientPortalEntraProvisioningMode: 'disabled',
          },
        ],
      });

      expect(planned.managedTenantId).toBe('mt-1');
      expect(planned.entraTenantId).toBe('entra-dir-1');
      expect(planned.mappings).toHaveLength(2);
      expect(planned.mappings[0]).toMatchObject({
        clientId: 'client-1',
        clientName: 'Alpha Corp',
        deactivateExcludedContactsOverride: false,
        effectiveDeactivateExcludedContacts: false,
        clientPortalEntraProvisioningMode: 'built_in',
        clientPortalEntitlementGroupId: 'grp-entitlement',
        clientPortalEntitlementMembershipMode: 'direct',
        clientPortalDefaultRoleName: 'Approver',
      });
      expect(planned.mappings[1]).toMatchObject({
        clientId: 'client-2',
        clientName: 'Beta LLC',
        deactivateExcludedContactsOverride: true,
        effectiveDeactivateExcludedContacts: true,
        clientPortalEntraProvisioningMode: 'disabled',
      });
    });
  });
});
