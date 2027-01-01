import { beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();

vi.mock('@/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
  runWithTenant: runWithTenantMock,
}));

type DiscoveryFixture = {
  managedTenants: Array<Record<string, unknown>>;
  clients: Array<Record<string, unknown>>;
  inboundDomains?: Array<Record<string, unknown>>;
  activeMappings?: Array<Record<string, unknown>>;
};

function createManagedTenantRow(overrides: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    tenant: 'tenant-preview',
    managed_tenant_id: 'managed-default',
    entra_tenant_id: 'entra-default',
    display_name: 'Default Tenant',
    primary_domain: 'default.example.com',
    source_user_count: 10,
    discovered_at: '2026-02-20T00:00:00.000Z',
    last_seen_at: '2026-02-20T00:00:00.000Z',
    metadata: {},
    created_at: '2026-02-20T00:00:00.000Z',
    updated_at: '2026-02-20T00:00:00.000Z',
    ...overrides,
  };
}

function mockDiscoveryQueries(fixture: DiscoveryFixture) {
  const managedTenantsTable = {
    where: vi.fn(),
    orderByRaw: vi.fn(),
    select: vi.fn(async () => fixture.managedTenants),
  };
  managedTenantsTable.where.mockReturnValue(managedTenantsTable);
  managedTenantsTable.orderByRaw.mockReturnValue(managedTenantsTable);

  const clientsTable = {
    where: vi.fn(),
    select: vi.fn(async () => fixture.clients),
  };
  clientsTable.where.mockReturnValue(clientsTable);

  const inboundDomainTable = {
    where: vi.fn(),
    select: vi.fn(async () => fixture.inboundDomains || []),
  };
  inboundDomainTable.where.mockReturnValue(inboundDomainTable);

  const activeMappingsTable = {
    where: vi.fn(),
    select: vi.fn(async () => fixture.activeMappings || []),
  };
  activeMappingsTable.where.mockReturnValue(activeMappingsTable);

  const knexMock = vi.fn((table: string) => {
    if (table === 'entra_managed_tenants') {
      return managedTenantsTable;
    }
    if (table === 'clients') {
      return clientsTable;
    }
    if (table === 'client_inbound_email_domains') {
      return inboundDomainTable;
    }
    if (table === 'entra_client_tenant_mappings') {
      return activeMappingsTable;
    }
    throw new Error(`Unexpected table: ${table}`);
  });

  createTenantKnexMock.mockResolvedValue({ knex: knexMock });
}

describe('buildEntraMappingPreview', () => {
  beforeEach(() => {
    vi.resetModules();
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockReset();
    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
  });

  it('T055: places exact-domain matches in autoMatched preview group', async () => {
    mockDiscoveryQueries({
      managedTenants: [
        createManagedTenantRow({
          managed_tenant_id: 'managed-055',
          entra_tenant_id: 'entra-055',
          display_name: 'Contoso Tenant',
          primary_domain: 'contoso.example.com',
        }),
      ],
      clients: [
        {
          client_id: 'client-055',
          client_name: 'Contoso Client',
          url: 'https://contoso.example.com',
          properties: null,
          billing_email: null,
        },
      ],
    });

    const { buildEntraMappingPreview } = await import('@ee/lib/integrations/entra/mapping/mappingPreviewService');
    const result = await buildEntraMappingPreview('tenant-preview');

    expect(result.autoMatched).toHaveLength(1);
    expect(result.autoMatched[0]).toMatchObject({
      managedTenantId: 'managed-055',
      entraTenantId: 'entra-055',
      match: {
        clientId: 'client-055',
        reason: 'exact_domain',
        matchedDomain: 'contoso.example.com',
        confidenceScore: 1,
      },
    });
    expect(result.fuzzyCandidates).toHaveLength(0);
    expect(result.unmatched).toHaveLength(0);
  });

  it('T056: includes secondary-domain matches with expected confidence in candidates', async () => {
    mockDiscoveryQueries({
      managedTenants: [
        createManagedTenantRow({
          managed_tenant_id: 'managed-056',
          entra_tenant_id: 'entra-056',
          display_name: 'Acme Secondary',
          primary_domain: 'billing.acme.example.com',
        }),
      ],
      clients: [
        {
          client_id: 'client-056',
          client_name: 'Acme Client',
          url: 'https://acme.example.com',
          properties: null,
          billing_email: 'ops@billing.acme.example.com',
        },
      ],
    });

    const { buildEntraMappingPreview } = await import('@ee/lib/integrations/entra/mapping/mappingPreviewService');
    const result = await buildEntraMappingPreview('tenant-preview');

    expect(result.autoMatched).toHaveLength(0);
    expect(result.fuzzyCandidates).toHaveLength(1);
    expect(result.fuzzyCandidates[0].candidates[0]).toMatchObject({
      clientId: 'client-056',
      reason: 'secondary_domain',
      matchedDomain: 'billing.acme.example.com',
      confidenceScore: 0.88,
    });
    expect(result.unmatched).toHaveLength(0);
  });

  it('T057: returns fuzzy candidates sorted by score and never auto-confirms them', async () => {
    mockDiscoveryQueries({
      managedTenants: [
        createManagedTenantRow({
          managed_tenant_id: 'managed-057',
          entra_tenant_id: 'entra-057',
          display_name: 'Northwind Managed Services',
          primary_domain: null,
        }),
      ],
      clients: [
        {
          client_id: 'client-057-a',
          client_name: 'Northwind Managed',
          url: null,
          properties: null,
          billing_email: null,
        },
        {
          client_id: 'client-057-b',
          client_name: 'Northwind Services',
          url: null,
          properties: null,
          billing_email: null,
        },
      ],
    });

    const { buildEntraMappingPreview } = await import('@ee/lib/integrations/entra/mapping/mappingPreviewService');
    const result = await buildEntraMappingPreview('tenant-preview');

    expect(result.autoMatched).toHaveLength(0);
    expect(result.fuzzyCandidates).toHaveLength(1);
    const [first, second] = result.fuzzyCandidates[0].candidates;

    expect(first.confidenceScore).toBeGreaterThanOrEqual(second.confidenceScore);
    expect(result.fuzzyCandidates[0].candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'fuzzy_name', autoMatch: false }),
      ])
    );
  });

  it('T058: returns unmatched tenants when no candidate crosses matching thresholds', async () => {
    mockDiscoveryQueries({
      managedTenants: [
        createManagedTenantRow({
          managed_tenant_id: 'managed-058',
          entra_tenant_id: 'entra-058',
          display_name: 'Globex Rare Entity',
          primary_domain: 'globex.rare.example.com',
        }),
      ],
      clients: [
        {
          client_id: 'client-058',
          client_name: 'Initech',
          url: 'https://initech.example.com',
          properties: null,
          billing_email: null,
        },
      ],
    });

    const { buildEntraMappingPreview } = await import('@ee/lib/integrations/entra/mapping/mappingPreviewService');
    const result = await buildEntraMappingPreview('tenant-preview');

    expect(result.autoMatched).toHaveLength(0);
    expect(result.fuzzyCandidates).toHaveLength(0);
    expect(result.unmatched).toHaveLength(1);
    expect(result.unmatched[0]).toMatchObject({
      managedTenantId: 'managed-058',
      entraTenantId: 'entra-058',
      displayName: 'Globex Rare Entity',
    });
  });

  it('T144: returns persisted create-new decisions without creating a client', async () => {
    mockDiscoveryQueries({
      managedTenants: [
        createManagedTenantRow({
          managed_tenant_id: 'managed-create-new',
          entra_tenant_id: 'entra-create-new',
          display_name: 'Create Later Tenant',
          primary_domain: 'create-later.example.com',
        }),
      ],
      clients: [],
      activeMappings: [
        {
          managed_tenant_id: 'managed-create-new',
          client_id: null,
          mapping_state: 'create_new',
        },
      ],
    });

    const { buildEntraMappingPreview } = await import('@ee/lib/integrations/entra/mapping/mappingPreviewService');
    const result = await buildEntraMappingPreview('tenant-preview');

    expect(result.unmatched[0]).toMatchObject({
      managedTenantId: 'managed-create-new',
      mappingState: 'create_new',
      mappedClientId: null,
    });
  });

  it('S13 (F007): preserves all active sibling mappings for a shared directory without collapsing by managed_tenant_id', async () => {
    mockDiscoveryQueries({
      managedTenants: [
        createManagedTenantRow({
          managed_tenant_id: 'managed-shared',
          entra_tenant_id: 'entra-shared',
          display_name: 'Shared Holding Corp',
          primary_domain: 'shared.example.test',
        }),
      ],
      clients: [
        {
          client_id: 'client-b',
          client_name: 'Beta Division',
          url: null,
          properties: null,
          billing_email: null,
        },
        {
          client_id: 'client-a',
          client_name: 'Alpha Division',
          url: null,
          properties: null,
          billing_email: null,
        },
      ],
      activeMappings: [
        {
          mapping_id: 'map-b',
          managed_tenant_id: 'managed-shared',
          client_id: 'client-b',
          mapping_state: 'mapped',
          partition_criteria: {
            version: 1,
            groupIds: [],
            emailDomains: ['beta.example.test'],
            upnSuffixes: [],
            departments: [],
            companyNames: [],
          },
          deactivate_excluded_contacts: true,
          revision: 3,
          client_portal_entra_provisioning_mode: 'workflow_managed',
          client_portal_entitlement_group_id: 'grp-beta',
          client_portal_entitlement_membership_mode: 'transitive',
          client_portal_default_role_name: 'Beta User',
          client_portal_workflow_target: 'wf-beta',
          client_portal_workflow_config: { tier: 'pro' },
        },
        {
          mapping_id: 'map-a',
          managed_tenant_id: 'managed-shared',
          client_id: 'client-a',
          mapping_state: 'mapped',
          partition_criteria: {
            version: 1,
            groupIds: ['grp-alpha-part'],
            emailDomains: [],
            upnSuffixes: [],
            departments: ['ops'],
            companyNames: [],
          },
          deactivate_excluded_contacts: false,
          revision: 3,
          client_portal_entra_provisioning_mode: 'built_in',
          client_portal_entitlement_group_id: 'grp-alpha',
          client_portal_entitlement_membership_mode: 'transitive',
          client_portal_default_role_name: 'Alpha User',
          client_portal_workflow_target: null,
          client_portal_workflow_config: null,
        },
      ],
    });

    const { buildEntraMappingPreview } = await import('@ee/lib/integrations/entra/mapping/mappingPreviewService');
    const result = await buildEntraMappingPreview('tenant-preview');

    expect(result.unmatched).toHaveLength(1);
    const tenantPreview = result.unmatched[0];
    expect(tenantPreview.existingMappings).toHaveLength(2);
    expect(tenantPreview.existingMappings[0]).toMatchObject({
      mappingId: 'map-a',
      clientId: 'client-a',
      clientName: 'Alpha Division',
      mappingState: 'mapped',
      deactivateExcludedContacts: false,
      revision: 3,
      partitionCriteria: {
        version: 1,
        groupIds: ['grp-alpha-part'],
        emailDomains: [],
        upnSuffixes: [],
        departments: ['ops'],
        companyNames: [],
      },
      clientPortalEntraProvisioningMode: 'built_in',
      clientPortalEntitlementGroupId: 'grp-alpha',
      clientPortalDefaultRoleName: 'Alpha User',
    });
    expect(tenantPreview.existingMappings[1]).toMatchObject({
      mappingId: 'map-b',
      clientId: 'client-b',
      clientName: 'Beta Division',
      mappingState: 'mapped',
      deactivateExcludedContacts: true,
      revision: 3,
      partitionCriteria: {
        version: 1,
        groupIds: [],
        emailDomains: ['beta.example.test'],
        upnSuffixes: [],
        departments: [],
        companyNames: [],
      },
      clientPortalEntraProvisioningMode: 'workflow_managed',
      clientPortalEntitlementGroupId: 'grp-beta',
      clientPortalDefaultRoleName: 'Beta User',
      clientPortalWorkflowTarget: 'wf-beta',
      clientPortalWorkflowConfig: { tier: 'pro' },
    });
  });
});
