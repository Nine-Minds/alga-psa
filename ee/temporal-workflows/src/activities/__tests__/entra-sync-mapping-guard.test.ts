import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  mappingRows: [] as Array<Record<string, unknown>>,
  executeInputs: [] as Array<Record<string, unknown>>,
  executeResult: {
    counters: {
      created: 0,
      linked: 0,
      updated: 0,
      ambiguous: 0,
      inactivated: 0,
      skipped: 0,
      failed: 0,
    },
    userIssues: [],
    warnings: [],
    excludedContactsOutOfScope: 0,
  },
}));

function buildQuery(table: string) {
  const chain: any = {
    where: vi.fn(() => chain),
    select: vi.fn(() => chain),
    orderBy: vi.fn(() => chain),
    andWhere: vi.fn(() => chain),
    whereIn: vi.fn(() => chain),
    first: vi.fn(async () => {
      if (table === 'entra_partner_connections') {
        return { connection_type: 'cipp' };
      }
      if (table === 'entra_sync_settings') {
        return { field_sync_config: {} };
      }
      if (table === 'tenant_settings') {
        return { settings: {} };
      }
      return undefined;
    }),
    then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(table === 'entra_client_tenant_mappings as m' ? hoisted.mappingRows : []).then(
        resolve,
        reject
      ),
  };
  return chain;
}

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (table: string) => buildQuery(table),
    tenantJoin: (query: unknown) => query,
  }),
  isTenantSuspended: vi.fn(async () => false),
  retryOnTenantReadOnly: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('@alga-psa/db/tenant', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('@alga-psa/db/admin.js', () => ({ getAdminConnection: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/workflow-streams', () => ({ buildClientCreatedPayload: vi.fn() }));
vi.mock('@ee/lib/integrations/entra/providers', () => ({
  getEntraProviderAdapter: vi.fn(() => ({
    listUsersForTenant: vi.fn(async () => []),
  })),
}));
vi.mock('@ee/lib/integrations/entra/sync/syncEngine', () => ({
  executeEntraSync: vi.fn(async (input: Record<string, unknown>) => {
    hoisted.executeInputs.push(input);
    return hoisted.executeResult;
  }),
}));
vi.mock('@ee/lib/integrations/entra/sync/clientPortalProvisioning', () => ({
  handleIneligibleClientPortalLifecycle: vi.fn(async () => ({ outcome: 'none' })),
}));
vi.mock('@ee/lib/integrations/entra/sync/workflowManagedProvisioning', () => ({
  publishWorkflowManagedPortalProvisioningEvent: vi.fn(),
}));
vi.mock('@ee/lib/integrations/entra/sync/clientProvisioningService', () => ({
  provisionEntraClientForMapping: vi.fn(),
}));
vi.mock('@ee/lib/integrations/entra/sync/completedSyncUserCountService', () => ({
  projectCompletedSyncUserCount: vi.fn(async () => false),
}));
vi.mock('@ee/lib/integrations/entra/settingsService', () => ({
  filterEntraUsersForManagedTenant: vi.fn(async () => ({
    included: [],
    excluded: [],
    sharedMailboxIds: new Set<string>(),
    deactivateExcludedContacts: false,
  })),
}));
vi.mock('@ee/lib/integrations/entra/sync/disableHandler', () => ({
  excludeSharedMailboxEntraIdentities: vi.fn(async () => []),
}));
vi.mock('@ee/lib/integrations/entra/notifications/entraSyncNotificationRules', () => ({
  decideEntraRunNotifications: vi.fn(),
}));
vi.mock('@ee/lib/integrations/entra/notifications/entraSyncNotifications', () => ({
  deliverEntraNotifications: vi.fn(),
  getEntraNotificationConfig: vi.fn(),
}));

describe('Entra sync activity mapping guard propagation', () => {
  beforeEach(() => {
    hoisted.mappingRows = [];
    hoisted.executeInputs = [];
  });

  it('loads mappingId and revision and forwards them from the mapping result into executeEntraSync', async () => {
    hoisted.mappingRows = [
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'mapping-1',
        revision: 4,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-1',
        mapping_state: 'mapped',
        display_name: 'Contoso',
        primary_domain: 'contoso.test',
        client_portal_entra_provisioning_mode: null,
        client_portal_entitlement_group_id: null,
        client_portal_entitlement_membership_mode: null,
        client_portal_default_role_name: null,
        client_portal_workflow_target: null,
        client_portal_workflow_config: null,
      },
    ];

    const { loadMappedTenantsActivity, syncTenantUsersActivity } = await import(
      '../entra-sync-activities'
    );

    const loaded = await loadMappedTenantsActivity({ tenantId: 'tenant-1' });
    expect(loaded.mappings).toHaveLength(1);
    expect(loaded.mappings[0]).toMatchObject({
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-tenant-1',
      mappingId: 'mapping-1',
      expectedMappingRevision: 4,
      clientId: 'client-1',
      mappingState: 'mapped',
    });

    await syncTenantUsersActivity({
      tenantId: 'tenant-1',
      runId: 'run-1',
      mapping: loaded.mappings[0],
    });

    expect(hoisted.executeInputs).toHaveLength(1);
    expect(hoisted.executeInputs[0]).toMatchObject({
      tenantId: 'tenant-1',
      clientId: 'client-1',
      managedTenantId: 'managed-1',
      mappingId: 'mapping-1',
      expectedMappingRevision: 4,
    });
  });
});
