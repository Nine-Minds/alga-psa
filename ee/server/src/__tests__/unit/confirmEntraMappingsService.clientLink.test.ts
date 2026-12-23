import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();

vi.mock('@/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
  runWithTenant: runWithTenantMock,
}));

function buildTrxMock(options: {
  managedTenant: Record<string, unknown> | null;
  activeMappings: Array<Record<string, unknown>>;
  existingClientIds: string[];
  deactivateUpdateMock?: ReturnType<typeof vi.fn>;
  mappingInsertMock?: ReturnType<typeof vi.fn>;
  clientsUpdateMock?: ReturnType<typeof vi.fn>;
}) {
  const managedTenantFirstMock = vi.fn(async () => options.managedTenant);
  const activeMappingsSelectMock = vi.fn(async () => options.activeMappings);
  const deactivateUpdateMock = options.deactivateUpdateMock ?? vi.fn(async () => 1);
  const mappingInsertMock = options.mappingInsertMock ?? vi.fn(async () => [1]);
  const clientsUpdateMock = options.clientsUpdateMock ?? vi.fn(async () => 1);
  const clientsSelectMock = vi.fn(async () =>
    options.existingClientIds.map((client_id) => ({ client_id }))
  );

  const trxMock = vi.fn((table: string) => {
    if (table === 'entra_managed_tenants') {
      const chain = {
        forUpdate: vi.fn(),
        first: managedTenantFirstMock,
      };
      chain.forUpdate.mockReturnValue(chain);
      return withTenantScope({
        where: vi.fn(() => chain),
      });
    }

    if (table === 'entra_client_tenant_mappings') {
      const chain = {
        select: activeMappingsSelectMock,
        update: deactivateUpdateMock,
      };
      return withTenantScope({
        where: vi.fn(() => chain),
        whereIn: vi.fn(() => chain),
        insert: mappingInsertMock,
      });
    }

    if (table === 'clients') {
      const chain = {
        update: clientsUpdateMock,
        select: clientsSelectMock,
      };
      return withTenantScope({
        where: vi.fn(() => chain),
        whereIn: vi.fn(() => chain),
      });
    }

    throw new Error(`Unexpected table ${table}`);
  });

  const knexMock = {
    fn: { now: vi.fn(() => 'db-now') },
    transaction: vi.fn(async (cb: (trx: typeof trxMock) => Promise<void>) => cb(trxMock)),
  };

  return {
    knexMock,
    deactivateUpdateMock,
    mappingInsertMock,
    clientsUpdateMock,
  };
}

describe('confirmEntraMappings client linkage updates', () => {
  beforeEach(() => {
    vi.resetModules();
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockReset();
    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
  });

  it('T063: confirm mappings updates mapped client rows with Entra tenant and primary domain', async () => {
    const { knexMock, mappingInsertMock, clientsUpdateMock } = buildTrxMock({
      managedTenant: {
        managed_tenant_id: 'managed-63',
        entra_tenant_id: 'entra-tenant-63',
        primary_domain: 'client63.example.com',
      },
      activeMappings: [],
      existingClientIds: ['client-63'],
    });
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const { confirmEntraMappings } = await import(
      '@ee/lib/integrations/entra/mapping/confirmMappingsService'
    );
    const result = await confirmEntraMappings({
      tenant: 'tenant-63',
      userId: 'user-63',
      mappings: [
        {
          managedTenantId: 'managed-63',
          clientId: 'client-63',
          mappingState: 'mapped',
          clientPortalEntraProvisioningMode: 'workflow_managed',
          clientPortalEntitlementGroupId: 'group-63',
          clientPortalWorkflowTarget: 'workflow-63',
          clientPortalWorkflowConfig: { strategy: 'manual_review' },
        },
      ],
    });

    expect(result).toMatchObject({ confirmedMappings: 1 });

    expect(clientsUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        entra_tenant_id: 'entra-tenant-63',
        entra_primary_domain: 'client63.example.com',
      })
    );
    expect(mappingInsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        managed_tenant_id: 'managed-63',
        client_id: 'client-63',
        mapping_state: 'mapped',
        revision: 1,
        client_portal_entra_provisioning_mode: 'workflow_managed',
        client_portal_entitlement_group_id: 'group-63',
        client_portal_entitlement_membership_mode: 'transitive',
        client_portal_default_role_name: null,
        client_portal_workflow_target: 'workflow-63',
        client_portal_workflow_config: { strategy: 'manual_review' },
      })
    );
  });

  it('T064: remap deactivates prior active mapping and keeps a single active mapped row', async () => {
    const { knexMock, deactivateUpdateMock, mappingInsertMock } = buildTrxMock({
      managedTenant: {
        managed_tenant_id: 'managed-64',
        entra_tenant_id: 'entra-tenant-64',
        primary_domain: 'client64.example.com',
      },
      activeMappings: [
        {
          mapping_id: 'mapping-old-64',
          client_id: 'client-old-64',
          mapping_state: 'mapped',
          revision: 1,
          client_portal_entra_provisioning_mode: 'workflow_managed',
          client_portal_entitlement_group_id: 'group-64',
          client_portal_entitlement_membership_mode: 'transitive',
          client_portal_default_role_name: 'Finance',
          client_portal_workflow_target: 'workflow-64',
          client_portal_workflow_config: { strategy: 'approval' },
        },
      ],
      existingClientIds: ['client-new-64'],
    });
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const { confirmEntraMappings } = await import(
      '@ee/lib/integrations/entra/mapping/confirmMappingsService'
    );
    const result = await confirmEntraMappings({
      tenant: 'tenant-64',
      userId: 'user-64',
      mappings: [
        {
          managedTenantId: 'managed-64',
          clientId: 'client-new-64',
          mappingState: 'mapped',
        },
      ],
    });

    expect(result).toMatchObject({ confirmedMappings: 1 });
    expect(deactivateUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        is_active: false,
      })
    );
    expect(mappingInsertMock).toHaveBeenCalledTimes(1);
    expect(mappingInsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        managed_tenant_id: 'managed-64',
        client_id: 'client-new-64',
        mapping_state: 'mapped',
        revision: 2,
        client_portal_entra_provisioning_mode: 'workflow_managed',
        client_portal_entitlement_group_id: 'group-64',
        client_portal_default_role_name: 'Finance',
        client_portal_workflow_target: 'workflow-64',
        client_portal_workflow_config: { strategy: 'approval' },
        is_active: true,
      })
    );
  });

  it('T065/T030: defaults per-mapping provisioning mode to inherit when confirm payload omits mode', async () => {
    const { knexMock, mappingInsertMock } = buildTrxMock({
      managedTenant: {
        managed_tenant_id: 'managed-65',
        entra_tenant_id: 'entra-tenant-65',
        primary_domain: 'client65.example.com',
      },
      activeMappings: [],
      existingClientIds: ['client-65'],
    });
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const { confirmEntraMappings } = await import(
      '@ee/lib/integrations/entra/mapping/confirmMappingsService'
    );
    await confirmEntraMappings({
      tenant: 'tenant-65',
      userId: 'user-65',
      mappings: [
        {
          managedTenantId: 'managed-65',
          clientId: 'client-65',
          mappingState: 'mapped',
        },
      ],
    });

    expect(mappingInsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        client_portal_entra_provisioning_mode: 'inherit',
        client_portal_entitlement_membership_mode: 'transitive',
        client_portal_default_role_name: null,
      })
    );
  });

  it('preserves an explicit per-client disabled provisioning override', async () => {
    const { knexMock, mappingInsertMock } = buildTrxMock({
      managedTenant: {
        managed_tenant_id: 'managed-disabled',
        entra_tenant_id: 'entra-tenant-disabled',
        primary_domain: 'disabled.example.com',
      },
      activeMappings: [],
      existingClientIds: ['client-disabled'],
    });
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const { confirmEntraMappings } = await import(
      '@ee/lib/integrations/entra/mapping/confirmMappingsService'
    );
    await confirmEntraMappings({
      tenant: 'tenant-disabled',
      userId: 'user-disabled',
      mappings: [
        {
          managedTenantId: 'managed-disabled',
          clientId: 'client-disabled',
          mappingState: 'mapped',
          clientPortalEntraProvisioningMode: 'disabled',
        },
      ],
    });

    expect(mappingInsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        client_portal_entra_provisioning_mode: 'disabled',
      })
    );
  });

  it('S13: preserves existing confidence_score when omitted on untouched row updates and rejects invalid enum/config values', async () => {
    const updateMock = vi.fn(async () => 1);
    const { knexMock } = buildTrxMock({
      managedTenant: {
        managed_tenant_id: 'managed-keep-score',
        entra_tenant_id: 'entra-keep-score',
        primary_domain: 'keep-score.example.test',
      },
      activeMappings: [
        {
          mapping_id: 'map-keep-score',
          client_id: 'client-keep-score',
          mapping_state: 'mapped',
          confidence_score: 0.92,
          revision: 2,
          client_portal_entra_provisioning_mode: 'built_in',
        },
      ],
      existingClientIds: ['client-keep-score'],
      deactivateUpdateMock: updateMock,
    });
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const { confirmEntraMappings } = await import(
      '@ee/lib/integrations/entra/mapping/confirmMappingsService'
    );
    await confirmEntraMappings({
      tenant: 'tenant-keep-score',
      userId: 'user-keep-score',
      mappings: [
        {
          mappingId: 'map-keep-score',
          managedTenantId: 'managed-keep-score',
          clientId: 'client-keep-score',
          mappingState: 'mapped',
          expectedRevision: 2,
        },
      ],
    });

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        confidence_score: 0.92,
        revision: 3,
      })
    );

    await expect(
      confirmEntraMappings({
        tenant: 'tenant-keep-score',
        userId: 'user-keep-score',
        mappings: [
          {
            managedTenantId: 'managed-keep-score',
            clientId: 'client-keep-score',
            mappingState: 'mapped',
            clientPortalEntraProvisioningMode: 'bogus_mode' as never,
          },
        ],
      })
    ).rejects.toThrow(/Unsupported clientPortalEntraProvisioningMode/i);

    await expect(
      confirmEntraMappings({
        tenant: 'tenant-keep-score',
        userId: 'user-keep-score',
        mappings: [
          {
            managedTenantId: 'managed-keep-score',
            clientId: 'client-keep-score',
            mappingState: 'mapped',
            clientPortalEntitlementMembershipMode: 'nested_only' as never,
          },
        ],
      })
    ).rejects.toMatchObject({
      code: 'INVALID_ENTITLEMENT_MEMBERSHIP_MODE',
      message: expect.stringMatching(/Unsupported clientPortalEntitlementMembershipMode/i),
    });

    await expect(
      confirmEntraMappings({
        tenant: 'tenant-keep-score',
        userId: 'user-keep-score',
        mappings: [
          {
            managedTenantId: 'managed-keep-score',
            clientId: 'client-keep-score',
            mappingState: 'mapped',
            clientPortalWorkflowConfig: ['bad'] as never,
          },
        ],
      })
    ).rejects.toThrow(/clientPortalWorkflowConfig must be a plain object or null/i);
  });

  it('S9: persists clientPortalEntitlementMembershipMode="direct" on confirm and preserves it when omitted on subsequent updates', async () => {
    const insertMock = vi.fn(async () => [1]);
    const { knexMock: insertKnex } = buildTrxMock({
      managedTenant: {
        managed_tenant_id: 'managed-direct',
        entra_tenant_id: 'entra-direct',
        primary_domain: 'direct.example.test',
      },
      activeMappings: [],
      existingClientIds: ['client-direct'],
      mappingInsertMock: insertMock,
    });
    createTenantKnexMock.mockResolvedValueOnce({ knex: insertKnex });

    const { confirmEntraMappings } = await import(
      '@ee/lib/integrations/entra/mapping/confirmMappingsService'
    );
    await confirmEntraMappings({
      tenant: 'tenant-direct',
      userId: 'user-direct',
      mappings: [
        {
          managedTenantId: 'managed-direct',
          clientId: 'client-direct',
          mappingState: 'mapped',
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: 'grp-direct',
          clientPortalEntitlementMembershipMode: 'direct',
        },
      ],
    });

    expect(insertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        client_id: 'client-direct',
        client_portal_entitlement_group_id: 'grp-direct',
        client_portal_entitlement_membership_mode: 'direct',
      })
    );

    // Re-confirming without specifying clientPortalEntitlementMembershipMode must retain 'direct'.
    const updateMock = vi.fn(async () => 1);
    const { knexMock: updateKnex } = buildTrxMock({
      managedTenant: {
        managed_tenant_id: 'managed-direct',
        entra_tenant_id: 'entra-direct',
        primary_domain: 'direct.example.test',
      },
      activeMappings: [
        {
          mapping_id: 'map-direct-1',
          client_id: 'client-direct',
          mapping_state: 'mapped',
          revision: 1,
          client_portal_entra_provisioning_mode: 'built_in',
          client_portal_entitlement_group_id: 'grp-direct',
          client_portal_entitlement_membership_mode: 'direct',
        },
      ],
      existingClientIds: ['client-direct'],
      deactivateUpdateMock: updateMock,
    });
    createTenantKnexMock.mockResolvedValueOnce({ knex: updateKnex });

    await confirmEntraMappings({
      tenant: 'tenant-direct',
      userId: 'user-direct',
      mappings: [
        {
          mappingId: 'map-direct-1',
          managedTenantId: 'managed-direct',
          clientId: 'client-direct',
          mappingState: 'mapped',
          expectedRevision: 1,
        },
      ],
    });

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        revision: 2,
        client_portal_entitlement_membership_mode: 'direct',
      })
    );
  });
});
