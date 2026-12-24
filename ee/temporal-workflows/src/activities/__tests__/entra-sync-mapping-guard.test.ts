import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntraDirectorySnapshot } from '@ee/lib/integrations/entra/snapshot/types';
import { DEFAULT_ENTRA_MAX_SNAPSHOT_AGE_MS } from '@ee/lib/integrations/entra/sync/transitionCommitGuards';

const hoisted = vi.hoisted(() => ({
  mappingRows: [] as Array<Record<string, unknown>>,
  priorLinks: [] as Array<Record<string, unknown>>,
  executeInputs: [] as Array<Record<string, unknown>>,
  transferOptions: [] as Array<Record<string, unknown>>,
  reconcileConflictsMock: vi.fn(async () => ({ inserted: 0, updated: 0, resolved: 0, queueItemIds: [] })),
  collectDirectorySnapshotMock: vi.fn(),
  listSecurityGroupMemberIdsMock: vi.fn(async () => new Set<string>()),
  executeResult: {
    dryRun: false,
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
  const rows =
    table === 'entra_client_tenant_mappings as m'
      ? hoisted.mappingRows
      : table === 'entra_contact_links'
        ? hoisted.priorLinks
        : [];
  const chain: any = {
    where: vi.fn(() => chain),
    select: vi.fn(() => chain),
    orderBy: vi.fn(() => chain),
    andWhere: vi.fn(() => chain),
    whereIn: vi.fn(() => chain),
    whereNotNull: vi.fn(() => chain),
    whereNull: vi.fn(() => chain),
    first: vi.fn(async () => {
      if (table === 'entra_partner_connections') {
        return { connection_type: 'cipp' };
      }
      if (table === 'entra_sync_settings') {
        return { field_sync_config: {}, user_filter_config: {} };
      }
      if (table === 'tenant_settings') {
        return { settings: {} };
      }
      return undefined;
    }),
    then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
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
  createTenantKnex: vi.fn(async () => ({ knex: { fn: { now: () => 'now' }, raw: vi.fn() } })),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('@alga-psa/db/admin.js', () => ({ getAdminConnection: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/workflow-streams', () => ({ buildClientCreatedPayload: vi.fn() }));
vi.mock('@ee/lib/integrations/entra/providers', () => ({
  getEntraProviderAdapter: vi.fn(() => ({
    collectDirectorySnapshot: hoisted.collectDirectorySnapshotMock,
    listSecurityGroupMemberIds: hoisted.listSecurityGroupMemberIdsMock,
  })),
}));
vi.mock('@ee/lib/integrations/entra/sync/syncEngine', () => ({
  executeEntraSync: vi.fn(async (input: Record<string, unknown>) => {
    hoisted.executeInputs.push(input);
    return hoisted.executeResult;
  }),
}));
vi.mock('@ee/lib/integrations/entra/reconciliationQueueService', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    reconcileEntraOwnershipConflictQueueWithDb: hoisted.reconcileConflictsMock,
  };
});
vi.mock('@ee/lib/integrations/entra/sync/contactLifecycleTransitions', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    reconcilePlannedDirectoryTransfersWithDb: vi.fn(
      async (_knex: unknown, _plan: unknown, options?: Record<string, unknown>) => {
        hoisted.transferOptions.push(options ?? {});
        return {
          applied: 0,
          ambiguous: 0,
          failed: 0,
          outcomes: [],
          contributionsByClientId: {},
        };
      }
    ),
  };
});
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

function makeSnapshot(users: EntraDirectorySnapshot['users']['items'] = []): EntraDirectorySnapshot {
  return {
    snapshotId: 'snap-1',
    revision: 'snap_v1_rev1',
    collectedAt: '2026-12-21T00:00:00.000Z',
    entraTenantId: 'entra-tenant-1',
    managedTenantId: 'managed-1',
    connectionType: 'cipp',
    readMode: 'full',
    membershipMode: 'transitive',
    deltaLink: null,
    priorSnapshotRevision: null,
    requestedGroupIds: [],
    users: {
      status: 'complete',
      pages: 1,
      reasons: [],
      items: users,
    },
    groups: { status: 'not_requested', groups: [], pages: 0 },
    groupMemberships: {},
    sharedMailboxes: { status: 'known', mailboxObjectIds: [] },
    complete: true,
    incompleteReasons: [],
    freshReadIdentityIds: [],
  };
}

describe('Entra sync activity mapping guard propagation and directory planning', () => {
  beforeEach(() => {
    hoisted.mappingRows = [];
    hoisted.priorLinks = [];
    hoisted.executeInputs = [];
    hoisted.transferOptions = [];
    hoisted.reconcileConflictsMock.mockReset();
    hoisted.reconcileConflictsMock.mockResolvedValue({
      inserted: 0,
      updated: 0,
      resolved: 0,
      queueItemIds: [],
    });
    hoisted.collectDirectorySnapshotMock.mockReset();
    hoisted.collectDirectorySnapshotMock.mockResolvedValue(makeSnapshot());
    hoisted.listSecurityGroupMemberIdsMock.mockReset();
    hoisted.listSecurityGroupMemberIdsMock.mockResolvedValue(new Set<string>());
  });

  it('loads mappingId, revision, partitionCriteria, and directories and forwards guard fields into executeEntraSync', async () => {
    hoisted.mappingRows = [
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'mapping-1',
        revision: 4,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-1',
        mapping_state: 'mapped',
        partition_criteria: null,
        deactivate_excluded_contacts: false,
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
    expect(loaded.directories).toHaveLength(1);
    expect(loaded.mappings[0]).toMatchObject({
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-tenant-1',
      mappingId: 'mapping-1',
      expectedMappingRevision: 4,
      clientId: 'client-1',
      mappingState: 'mapped',
      deactivateExcludedContacts: false,
    });

    await syncTenantUsersActivity({
      tenantId: 'tenant-1',
      runId: 'run-1',
      mapping: loaded.mappings[0],
    });

    expect(hoisted.collectDirectorySnapshotMock).toHaveBeenCalledTimes(1);
    expect(hoisted.executeInputs).toHaveLength(1);
    expect(hoisted.executeInputs[0]).toMatchObject({
      tenantId: 'tenant-1',
      clientId: 'client-1',
      managedTenantId: 'managed-1',
      mappingId: 'mapping-1',
      expectedMappingRevision: 4,
      maxSnapshotAgeMs: DEFAULT_ENTRA_MAX_SNAPSHOT_AGE_MS,
    });
    expect(hoisted.transferOptions).toHaveLength(1);
    expect(hoisted.transferOptions[0].maxSnapshotAgeMs).toBe(DEFAULT_ENTRA_MAX_SNAPSHOT_AGE_MS);
  });

  it('collects ONE directory snapshot across multiple siblings, reconciles conflict queue once, and fans out only each client slice', async () => {
    hoisted.mappingRows = [
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'map-a',
        revision: 2,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-a',
        mapping_state: 'mapped',
        partition_criteria: { version: 1, emailDomains: ['alpha.test'] },
        deactivate_excluded_contacts: true,
        display_name: 'Shared Corp',
        primary_domain: 'shared.test',
        client_portal_entra_provisioning_mode: null,
        client_portal_entitlement_group_id: null,
        client_portal_entitlement_membership_mode: null,
        client_portal_default_role_name: null,
        client_portal_workflow_target: null,
        client_portal_workflow_config: null,
      },
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'map-b',
        revision: 3,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-b',
        mapping_state: 'mapped',
        partition_criteria: { version: 1, emailDomains: ['beta.test'] },
        deactivate_excluded_contacts: false,
        display_name: 'Shared Corp',
        primary_domain: 'shared.test',
        client_portal_entra_provisioning_mode: null,
        client_portal_entitlement_group_id: null,
        client_portal_entitlement_membership_mode: null,
        client_portal_default_role_name: null,
        client_portal_workflow_target: null,
        client_portal_workflow_config: null,
      },
    ];

    hoisted.collectDirectorySnapshotMock.mockResolvedValue(
      makeSnapshot([
        {
          entraTenantId: 'entra-tenant-1',
          entraObjectId: 'obj-a',
          userPrincipalName: 'a@alpha.test',
          email: 'a@alpha.test',
          displayName: 'Alpha User',
          givenName: 'Alpha',
          surname: 'User',
          accountEnabled: true,
          userType: 'Member',
          assignedLicenseCount: 1,
          jobTitle: null,
          mobilePhone: null,
          businessPhones: [],
          department: null,
          companyName: null,
          assignedLicenseSkuIds: ['sku-1'],
          directoryStatus: 'active',
          completeness: { status: 'complete' },
          raw: {},
        },
        {
          entraTenantId: 'entra-tenant-1',
          entraObjectId: 'obj-b',
          userPrincipalName: 'b@beta.test',
          email: 'b@beta.test',
          displayName: 'Beta User',
          givenName: 'Beta',
          surname: 'User',
          accountEnabled: true,
          userType: 'Member',
          assignedLicenseCount: 1,
          jobTitle: null,
          mobilePhone: null,
          businessPhones: [],
          department: null,
          companyName: null,
          assignedLicenseSkuIds: ['sku-1'],
          directoryStatus: 'active',
          completeness: { status: 'complete' },
          raw: {},
        },
      ])
    );

    const { loadMappedTenantsActivity, syncManagedDirectoryActivity } = await import(
      '../entra-sync-activities'
    );

    const loaded = await loadMappedTenantsActivity({ tenantId: 'tenant-1' });
    expect(loaded.directories).toHaveLength(1);
    expect(loaded.directories![0].mappings).toHaveLength(2);

    const output = await syncManagedDirectoryActivity({
      tenantId: 'tenant-1',
      runId: 'run-shared',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-tenant-1',
      mappings: loaded.directories![0].mappings,
    });

    expect(hoisted.collectDirectorySnapshotMock).toHaveBeenCalledTimes(1);
    expect(hoisted.reconcileConflictsMock).toHaveBeenCalledTimes(1);
    expect(output.tenantResults).toHaveLength(2);
    expect(hoisted.executeInputs).toHaveLength(2);

    const inputA = hoisted.executeInputs.find((i) => i.clientId === 'client-a');
    const inputB = hoisted.executeInputs.find((i) => i.clientId === 'client-b');
    expect((inputA?.users as Array<{ entraObjectId: string }>).map((u) => u.entraObjectId)).toEqual(['obj-a']);
    expect((inputB?.users as Array<{ entraObjectId: string }>).map((u) => u.entraObjectId)).toEqual(['obj-b']);
    expect(inputA?.deactivateExcludedContacts).toBe(true);
    expect(inputB?.deactivateExcludedContacts).toBe(false);
  });

  it('skips conflict queue writes on dryRun=true and executes only targetClientId when scoped', async () => {
    hoisted.mappingRows = [
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'map-a',
        revision: 1,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-a',
        mapping_state: 'mapped',
        partition_criteria: { version: 1, emailDomains: ['alpha.test'] },
        deactivate_excluded_contacts: null,
        display_name: 'Shared Corp',
        primary_domain: 'shared.test',
        client_portal_entra_provisioning_mode: null,
        client_portal_entitlement_group_id: null,
        client_portal_entitlement_membership_mode: null,
        client_portal_default_role_name: null,
        client_portal_workflow_target: null,
        client_portal_workflow_config: null,
      },
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'map-b',
        revision: 1,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-b',
        mapping_state: 'mapped',
        partition_criteria: { version: 1, emailDomains: ['beta.test'] },
        deactivate_excluded_contacts: null,
        display_name: 'Shared Corp',
        primary_domain: 'shared.test',
        client_portal_entra_provisioning_mode: null,
        client_portal_entitlement_group_id: null,
        client_portal_entitlement_membership_mode: null,
        client_portal_default_role_name: null,
        client_portal_workflow_target: null,
        client_portal_workflow_config: null,
      },
    ];

    const { loadMappedTenantsActivity, syncManagedDirectoryActivity } = await import(
      '../entra-sync-activities'
    );
    const loaded = await loadMappedTenantsActivity({ tenantId: 'tenant-1' });
    const output = await syncManagedDirectoryActivity({
      tenantId: 'tenant-1',
      runId: 'run-targeted',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-tenant-1',
      mappings: loaded.mappings,
      targetClientId: 'client-b',
      dryRun: true,
    });

    expect(hoisted.reconcileConflictsMock).not.toHaveBeenCalled();
    expect(output.tenantResults).toHaveLength(1);
    expect(output.tenantResults[0].clientId).toBe('client-b');
    expect(hoisted.executeInputs).toHaveLength(1);
    expect(hoisted.executeInputs[0].clientId).toBe('client-b');
    expect(hoisted.executeInputs[0].dryRun).toBe(true);
  });

  it('F032: isolates per-sibling portal policy and entitlement group membership and ignores stale cross-sibling callerRef overrides', async () => {
    hoisted.mappingRows = [
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'map-a',
        revision: 2,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-a',
        mapping_state: 'mapped',
        partition_criteria: { version: 1, emailDomains: ['alpha.test'] },
        deactivate_excluded_contacts: true,
        display_name: 'Shared Corp',
        primary_domain: 'shared.test',
        client_portal_entra_provisioning_mode: 'built_in',
        client_portal_entitlement_group_id: 'GROUP-PORTAL-A',
        client_portal_entitlement_membership_mode: 'transitive',
        client_portal_default_role_name: 'Alpha Admin',
        client_portal_workflow_target: null,
        client_portal_workflow_config: null,
      },
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'map-b',
        revision: 3,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-b',
        mapping_state: 'mapped',
        partition_criteria: { version: 1, emailDomains: ['beta.test'] },
        deactivate_excluded_contacts: false,
        display_name: 'Shared Corp',
        primary_domain: 'shared.test',
        client_portal_entra_provisioning_mode: 'workflow_managed',
        client_portal_entitlement_group_id: 'group-portal-b',
        client_portal_entitlement_membership_mode: 'transitive',
        client_portal_default_role_name: 'Beta User',
        client_portal_workflow_target: 'wf-beta-target',
        client_portal_workflow_config: { route: 'beta' },
      },
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'map-c',
        revision: 1,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-c',
        mapping_state: 'mapped',
        partition_criteria: { version: 1, emailDomains: ['gamma.test'] },
        deactivate_excluded_contacts: false,
        display_name: 'Shared Corp',
        primary_domain: 'shared.test',
        client_portal_entra_provisioning_mode: 'disabled',
        client_portal_entitlement_group_id: null,
        client_portal_entitlement_membership_mode: null,
        client_portal_default_role_name: null,
        client_portal_workflow_target: null,
        client_portal_workflow_config: null,
      },
    ];

    hoisted.listSecurityGroupMemberIdsMock.mockImplementation(async ({ groupId }: { groupId: string }) => {
      const key = groupId.trim().toLowerCase();
      if (key === 'group-portal-a') {
        return new Set(['OBJ-A']);
      }
      if (key === 'group-portal-b') {
        return new Set(['obj-b']);
      }
      return new Set<string>();
    });

    hoisted.collectDirectorySnapshotMock.mockResolvedValue(
      makeSnapshot([
        {
          entraTenantId: 'entra-tenant-1',
          entraObjectId: 'obj-a',
          userPrincipalName: 'a@alpha.test',
          email: 'a@alpha.test',
          displayName: 'Alpha User',
          givenName: 'Alpha',
          surname: 'User',
          accountEnabled: true,
          userType: 'Member',
          assignedLicenseCount: 1,
          jobTitle: null,
          mobilePhone: null,
          businessPhones: [],
          department: null,
          companyName: null,
          assignedLicenseSkuIds: ['sku-1'],
          directoryStatus: 'active',
          completeness: { status: 'complete' },
          raw: {},
        },
        {
          entraTenantId: 'entra-tenant-1',
          entraObjectId: 'obj-b',
          userPrincipalName: 'b@beta.test',
          email: 'b@beta.test',
          displayName: 'Beta User',
          givenName: 'Beta',
          surname: 'User',
          accountEnabled: true,
          userType: 'Member',
          assignedLicenseCount: 1,
          jobTitle: null,
          mobilePhone: null,
          businessPhones: [],
          department: null,
          companyName: null,
          assignedLicenseSkuIds: ['sku-1'],
          directoryStatus: 'active',
          completeness: { status: 'complete' },
          raw: {},
        },
        {
          entraTenantId: 'entra-tenant-1',
          entraObjectId: 'obj-c',
          userPrincipalName: 'c@gamma.test',
          email: 'c@gamma.test',
          displayName: 'Gamma User',
          givenName: 'Gamma',
          surname: 'User',
          accountEnabled: true,
          userType: 'Member',
          assignedLicenseCount: 1,
          jobTitle: null,
          mobilePhone: null,
          businessPhones: [],
          department: null,
          companyName: null,
          assignedLicenseSkuIds: ['sku-1'],
          directoryStatus: 'active',
          completeness: { status: 'complete' },
          raw: {},
        },
      ])
    );

    const { syncManagedDirectoryActivity } = await import('../entra-sync-activities');
    // Pass stale/mismatched callerRefs to prove slice.mapping stays authoritative.
    await syncManagedDirectoryActivity({
      tenantId: 'tenant-1',
      runId: 'run-portal-isolation',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-tenant-1',
      mappings: [
        {
          managedTenantId: 'managed-1',
          entraTenantId: 'entra-tenant-1',
          mappingId: 'stale-other-mapping',
          expectedMappingRevision: 99,
          clientId: 'client-a',
          clientPortalEntraProvisioningMode: 'disabled',
          clientPortalEntitlementGroupId: 'wrong-group',
          clientPortalDefaultRoleName: 'Wrong Role',
        },
        {
          managedTenantId: 'managed-1',
          entraTenantId: 'entra-tenant-1',
          mappingId: 'map-b',
          expectedMappingRevision: 3,
          clientId: 'client-b',
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: 'stale-group',
          clientPortalDefaultRoleName: 'Stale Role',
        },
      ],
    });

    expect(hoisted.executeInputs).toHaveLength(3);
    const inputA = hoisted.executeInputs.find((i) => i.clientId === 'client-a');
    const inputB = hoisted.executeInputs.find((i) => i.clientId === 'client-b');
    const inputC = hoisted.executeInputs.find((i) => i.clientId === 'client-c');

    expect(inputA).toMatchObject({
      mappingId: 'map-a',
      expectedMappingRevision: 2,
      portalEntitlement: {
        provisioningMode: 'built_in',
        groupId: 'GROUP-PORTAL-A',
        membershipMode: 'transitive',
        defaultRoleName: 'Alpha Admin',
        workflowTarget: null,
        workflowConfig: null,
      },
    });
    expect((inputA?.users as Array<any>)[0].clientPortalEntitlement).toEqual({
      groupId: 'GROUP-PORTAL-A',
      membershipMode: 'transitive',
      isMember: true,
    });

    expect(inputB).toMatchObject({
      mappingId: 'map-b',
      expectedMappingRevision: 3,
      portalEntitlement: {
        provisioningMode: 'workflow_managed',
        groupId: 'group-portal-b',
        membershipMode: 'transitive',
        defaultRoleName: 'Beta User',
        workflowTarget: 'wf-beta-target',
        workflowConfig: { route: 'beta' },
      },
    });
    expect((inputB?.users as Array<any>)[0].clientPortalEntitlement).toEqual({
      groupId: 'group-portal-b',
      membershipMode: 'transitive',
      isMember: true,
    });

    expect(inputC).toMatchObject({
      mappingId: 'map-c',
      expectedMappingRevision: 1,
      portalEntitlement: {
        provisioningMode: 'disabled',
        groupId: null,
        membershipMode: 'transitive',
        defaultRoleName: 'User',
        workflowTarget: null,
        workflowConfig: null,
      },
    });
    expect((inputC?.users as Array<any>)[0].clientPortalEntitlement).toEqual({
      groupId: null,
      membershipMode: 'transitive',
      isMember: null,
    });
  });

  it('S9: direct-only portal entitlement mapping never reuses transitive snapshot group membership and excludes nested-only members', async () => {
    hoisted.mappingRows = [
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'map-direct',
        revision: 1,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-direct',
        mapping_state: 'mapped',
        partition_criteria: null,
        deactivate_excluded_contacts: false,
        display_name: 'Direct Corp',
        primary_domain: 'direct.test',
        client_portal_entra_provisioning_mode: 'built_in',
        client_portal_entitlement_group_id: 'grp-portal-direct',
        client_portal_entitlement_membership_mode: 'direct',
        client_portal_default_role_name: 'User',
        client_portal_workflow_target: null,
        client_portal_workflow_config: null,
      },
    ];

    const transitiveSnapshot: EntraDirectorySnapshot = {
      ...makeSnapshot([
        {
          entraTenantId: 'entra-tenant-1',
          entraObjectId: 'obj-direct-member',
          userPrincipalName: 'direct@direct.test',
          email: 'direct@direct.test',
          displayName: 'Direct Member',
          givenName: 'Direct',
          surname: 'Member',
          accountEnabled: true,
          userType: 'Member',
          assignedLicenseCount: 1,
          jobTitle: null,
          mobilePhone: null,
          businessPhones: [],
          department: null,
          companyName: null,
          assignedLicenseSkuIds: ['sku-1'],
          directoryStatus: 'active',
          completeness: { status: 'complete' },
          raw: {},
        },
        {
          entraTenantId: 'entra-tenant-1',
          entraObjectId: 'obj-nested-only',
          userPrincipalName: 'nested@direct.test',
          email: 'nested@direct.test',
          displayName: 'Nested Only Member',
          givenName: 'Nested',
          surname: 'Only',
          accountEnabled: true,
          userType: 'Member',
          assignedLicenseCount: 1,
          jobTitle: null,
          mobilePhone: null,
          businessPhones: [],
          department: null,
          companyName: null,
          assignedLicenseSkuIds: ['sku-1'],
          directoryStatus: 'active',
          completeness: { status: 'complete' },
          raw: {},
        },
      ]),
      membershipMode: 'transitive',
      groupMemberships: {
        'grp-portal-direct': {
          status: 'known',
          groupId: 'grp-portal-direct',
          memberObjectIds: ['obj-direct-member', 'obj-nested-only'],
          pages: 1,
        },
      },
    };
    hoisted.collectDirectorySnapshotMock.mockResolvedValue(transitiveSnapshot);

    hoisted.listSecurityGroupMemberIdsMock.mockImplementation(
      async ({ membershipMode }: { membershipMode: 'direct' | 'transitive' }) => {
        if (membershipMode === 'direct') {
          return new Set(['obj-direct-member']);
        }
        return new Set(['obj-direct-member', 'obj-nested-only']);
      }
    );

    const { syncManagedDirectoryActivity } = await import('../entra-sync-activities');
    await syncManagedDirectoryActivity({
      tenantId: 'tenant-1',
      runId: 'run-direct-entitlement',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-tenant-1',
      mappings: [
        {
          managedTenantId: 'managed-1',
          entraTenantId: 'entra-tenant-1',
          mappingId: 'map-direct',
          expectedMappingRevision: 1,
          clientId: 'client-direct',
        },
      ],
    });

    expect(hoisted.listSecurityGroupMemberIdsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: 'grp-portal-direct',
        membershipMode: 'direct',
      })
    );
    expect(hoisted.executeInputs).toHaveLength(1);
    const execInput = hoisted.executeInputs[0];
    expect(execInput.portalEntitlement).toMatchObject({
      groupId: 'grp-portal-direct',
      membershipMode: 'direct',
    });

    const users = execInput.users as Array<{
      entraObjectId: string;
      clientPortalEntitlement: { groupId: string | null; membershipMode: string; isMember: boolean | null };
    }>;
    const directUser = users.find((u) => u.entraObjectId === 'obj-direct-member');
    const nestedUser = users.find((u) => u.entraObjectId === 'obj-nested-only');
    expect(directUser?.clientPortalEntitlement).toEqual({
      groupId: 'grp-portal-direct',
      membershipMode: 'direct',
      isMember: true,
    });
    expect(nestedUser?.clientPortalEntitlement).toEqual({
      groupId: 'grp-portal-direct',
      membershipMode: 'direct',
      isMember: false,
    });
  });

  it('honors an explicit maxSnapshotAgeMs override on syncManagedDirectoryActivity for both transfers and client slices', async () => {
    hoisted.mappingRows = [
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'map-a',
        revision: 1,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-a',
        mapping_state: 'mapped',
        partition_criteria: null,
        deactivate_excluded_contacts: null,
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

    const { loadMappedTenantsActivity, syncManagedDirectoryActivity } = await import(
      '../entra-sync-activities'
    );
    const loaded = await loadMappedTenantsActivity({ tenantId: 'tenant-1' });
    await syncManagedDirectoryActivity({
      tenantId: 'tenant-1',
      runId: 'run-override',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-tenant-1',
      mappings: loaded.mappings,
      maxSnapshotAgeMs: 90_000,
    });

    expect(hoisted.transferOptions).toHaveLength(1);
    expect(hoisted.transferOptions[0].maxSnapshotAgeMs).toBe(90_000);
    expect(hoisted.executeInputs).toHaveLength(1);
    expect(hoisted.executeInputs[0].maxSnapshotAgeMs).toBe(90_000);
  });

  it('forwards dryRunDirectoryClientIds across all directory slices on multi-client dry runs so ambiguous transfers are counted once', async () => {
    hoisted.mappingRows = [
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'map-a',
        revision: 1,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-a',
        mapping_state: 'mapped',
        partition_criteria: { version: 1, emailDomains: ['alpha.test'] },
        deactivate_excluded_contacts: true,
        display_name: 'Shared Corp',
        primary_domain: 'shared.test',
        client_portal_entra_provisioning_mode: null,
        client_portal_entitlement_group_id: null,
        client_portal_entitlement_membership_mode: null,
        client_portal_default_role_name: null,
        client_portal_workflow_target: null,
        client_portal_workflow_config: null,
      },
      {
        managed_tenant_id: 'managed-1',
        mapping_id: 'map-b',
        revision: 1,
        entra_tenant_id: 'entra-tenant-1',
        client_id: 'client-b',
        mapping_state: 'mapped',
        partition_criteria: { version: 1, emailDomains: ['beta.test'] },
        deactivate_excluded_contacts: false,
        display_name: 'Shared Corp',
        primary_domain: 'shared.test',
        client_portal_entra_provisioning_mode: null,
        client_portal_entitlement_group_id: null,
        client_portal_entitlement_membership_mode: null,
        client_portal_default_role_name: null,
        client_portal_workflow_target: null,
        client_portal_workflow_config: null,
      },
    ];

    const { loadMappedTenantsActivity, syncManagedDirectoryActivity } = await import(
      '../entra-sync-activities'
    );
    const loaded = await loadMappedTenantsActivity({ tenantId: 'tenant-1' });
    await syncManagedDirectoryActivity({
      tenantId: 'tenant-1',
      runId: 'run-dir-dry',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-tenant-1',
      mappings: loaded.mappings,
      dryRun: true,
    });

    expect(hoisted.executeInputs).toHaveLength(2);
    for (const call of hoisted.executeInputs) {
      expect(call.dryRun).toBe(true);
      expect(call.dryRunDirectoryClientIds).toEqual(['client-a', 'client-b']);
    }
  });
});
