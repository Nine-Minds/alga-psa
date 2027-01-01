import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntraDirectorySnapshot } from '@ee/lib/integrations/entra/snapshot/types';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();
const getEntraProviderAdapterMock = vi.fn();
const getActiveEntraPartnerConnectionMock = vi.fn();
const executeEntraSyncMock = vi.fn();
const excludeSharedMailboxEntraIdentitiesMock = vi.fn();

vi.mock('@/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
  runWithTenant: runWithTenantMock,
}));

vi.mock('@ee/lib/integrations/entra/providers', () => ({
  getEntraProviderAdapter: getEntraProviderAdapterMock,
}));

vi.mock('@ee/lib/integrations/entra/connectionRepository', () => ({
  getActiveEntraPartnerConnection: getActiveEntraPartnerConnectionMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/syncEngine', () => ({
  executeEntraSync: executeEntraSyncMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/disableHandler', () => ({
  excludeSharedMailboxEntraIdentities: excludeSharedMailboxEntraIdentitiesMock,
}));

function buildKnexDouble(options?: {
  mappingRows?: Array<Record<string, unknown>>;
  priorLinks?: Array<Record<string, unknown>>;
  fieldSyncConfig?: Record<string, unknown>;
  userFilterConfig?: Record<string, unknown>;
  portalUsers?: Array<Record<string, unknown>>;
  portalInvitations?: Array<Record<string, unknown>>;
  portalSessions?: Array<Record<string, unknown>>;
  portalOtts?: Array<Record<string, unknown>>;
  portalResetTokens?: Array<Record<string, unknown>>;
  portalUserRoles?: Array<Record<string, unknown>>;
  portalBillingProfiles?: Array<Record<string, unknown>>;
}) {
  const insertMock = vi.fn(async () => [1]);
  const mappingRows = options?.mappingRows ?? [
    {
      mapping_id: 'mapping-1',
      managed_tenant_id: 'managed-1',
      client_id: 'client-1',
      revision: 2,
      partition_criteria: null,
      deactivate_excluded_contacts: null,
      entra_tenant_id: 'entra-1',
      display_name: 'Contoso',
      primary_domain: 'contoso.com',
    },
  ];
  const priorLinks = options?.priorLinks ?? [];

  const createChain = (rows: unknown[], firstRow?: unknown) => {
    const chain: Record<string, any> = {
      where: vi.fn(() => chain),
      whereIn: vi.fn(() => chain),
      andWhere: vi.fn(() => chain),
      andWhereRaw: vi.fn(() => chain),
      whereNotNull: vi.fn(() => chain),
      whereNull: vi.fn(() => chain),
      select: vi.fn(() => chain),
      orderBy: vi.fn(() => chain),
      orderByRaw: vi.fn(() => chain),
      join: vi.fn(() => chain),
      leftJoin: vi.fn(() => chain),
      first: vi.fn(async () => (firstRow !== undefined ? firstRow : rows[0])),
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    return chain;
  };

  const knexMock = vi.fn((table: string) => {
    if (table.startsWith('entra_client_tenant_mappings')) {
      return withTenantScope(createChain(mappingRows));
    }
    if (table === 'clients') {
      return withTenantScope(
        createChain(
          mappingRows
            .filter((row) => row.client_id && row.client_name)
            .map((row) => ({ client_id: row.client_id, client_name: row.client_name }))
        )
      );
    }
    if (table === 'entra_sync_settings') {
      return withTenantScope(
        createChain([], {
          field_sync_config: options?.fieldSyncConfig ?? { email: true },
          user_filter_config: options?.userFilterConfig ?? {},
        })
      );
    }
    if (table === 'entra_managed_tenant_user_filters') {
      return withTenantScope(createChain([], undefined));
    }
    if (table === 'tenant_settings') {
      return withTenantScope(createChain([], { settings: {} }));
    }
    if (table === 'entra_contact_links') {
      return withTenantScope(createChain(priorLinks));
    }
    if (table === 'entra_contact_reconciliation_queue') {
      return withTenantScope(createChain([]));
    }
    if (table.startsWith('users')) {
      return withTenantScope(createChain(options?.portalUsers ?? []));
    }
    if (table === 'portal_invitations') {
      return withTenantScope(createChain(options?.portalInvitations ?? []));
    }
    if (table === 'sessions') {
      return withTenantScope(createChain(options?.portalSessions ?? []));
    }
    if (table === 'portal_domain_session_otts') {
      return withTenantScope(createChain(options?.portalOtts ?? []));
    }
    if (table === 'password_reset_tokens') {
      return withTenantScope(createChain(options?.portalResetTokens ?? []));
    }
    if (table === 'user_roles') {
      return withTenantScope(createChain(options?.portalUserRoles ?? []));
    }
    if (table.startsWith('client_portal_user_billing_profiles')) {
      return withTenantScope(createChain(options?.portalBillingProfiles ?? []));
    }
    if (table === 'entra_sync_runs') {
      return withTenantScope({ insert: insertMock });
    }
    throw new Error(`Unexpected table ${table}`);
  }) as any;

  knexMock.fn = { now: vi.fn(() => 'db-now') };
  knexMock.raw = vi.fn((sql: string, args: unknown[]) => ({ sql, args }));

  return { knexMock, insertMock };
}

function buildSnapshot(overrides?: Partial<EntraDirectorySnapshot>): EntraDirectorySnapshot {
  return {
    snapshotId: 'snap-1',
    revision: 'snap_v1_abc',
    collectedAt: '2026-12-21T00:00:00.000Z',
    entraTenantId: 'entra-1',
    managedTenantId: 'managed-1',
    connectionType: 'direct',
    readMode: 'full',
    membershipMode: 'transitive',
    deltaLink: null,
    priorSnapshotRevision: null,
    requestedGroupIds: [],
    users: {
      status: 'complete',
      pages: 1,
      reasons: [],
      items: [
        {
          entraTenantId: 'entra-1',
          entraObjectId: 'o1',
          userPrincipalName: 'new@contoso.com',
          email: 'new@contoso.com',
          displayName: 'New User',
          givenName: 'New',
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
          entraTenantId: 'entra-1',
          entraObjectId: 'o2',
          userPrincipalName: 'disabled@contoso.com',
          email: 'disabled@contoso.com',
          displayName: 'Disabled User',
          givenName: 'Disabled',
          surname: 'User',
          accountEnabled: false,
          userType: 'Member',
          assignedLicenseCount: 0,
          jobTitle: null,
          mobilePhone: null,
          businessPhones: [],
          department: null,
          companyName: null,
          assignedLicenseSkuIds: [],
          directoryStatus: 'active',
          completeness: { status: 'complete' },
          raw: {},
        },
      ],
    },
    groups: { status: 'not_requested', groups: [], pages: 0 },
    groupMemberships: {},
    sharedMailboxes: { status: 'known', mailboxObjectIds: [] },
    complete: true,
    incompleteReasons: [],
    freshReadIdentityIds: [],
    ...overrides,
  };
}

describe('runEntraPreflight', () => {
  beforeEach(() => {
    vi.resetModules();
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockReset();
    getEntraProviderAdapterMock.mockReset();
    getActiveEntraPartnerConnectionMock.mockReset();
    executeEntraSyncMock.mockReset();
    excludeSharedMailboxEntraIdentitiesMock.mockReset();

    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
    getActiveEntraPartnerConnectionMock.mockResolvedValue({ connection_type: 'direct' });
  });

  it('previews through the shared snapshot planner and real engine with writes disabled, recording only the dry-run audit row', async () => {
    const { knexMock, insertMock } = buildKnexDouble();
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const collectDirectorySnapshot = vi.fn(async () => buildSnapshot());
    getEntraProviderAdapterMock.mockReturnValue({ collectDirectorySnapshot });

    executeEntraSyncMock.mockResolvedValue({
      dryRun: true,
      counters: { created: 1, linked: 0, updated: 0, ambiguous: 0, inactivated: 1, skipped: 0, failed: 0 },
      userIssues: [],
      excludedContactsOutOfScope: 0,
      preview: [
        { bucket: 'create', entraObjectId: 'o1', displayName: 'New User', email: 'new@contoso.com', userPrincipalName: 'new@contoso.com' },
        { bucket: 'mark_inactive', reason: 'disabled_upstream', entraObjectId: 'o2', displayName: 'Disabled User', email: 'disabled@contoso.com', userPrincipalName: 'disabled@contoso.com' },
      ],
    });

    const { runEntraPreflight } = await import('@ee/lib/integrations/entra/sync/preflightService');
    const result = await runEntraPreflight({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      userId: 'user-1',
    });

    expect(collectDirectorySnapshot).toHaveBeenCalledTimes(1);
    expect(executeEntraSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        clientId: 'client-1',
        managedTenantId: 'managed-1',
        mappingId: 'mapping-1',
        expectedMappingRevision: 2,
        dryRun: true,
        fieldSyncConfig: { email: true },
        users: [expect.objectContaining({ entraObjectId: 'o1' })],
        disabledIdentities: [
          expect.objectContaining({ entraObjectId: 'o2', displayName: 'Disabled User' }),
        ],
      })
    );

    expect(insertMock).toHaveBeenCalledTimes(1);
    const runRow = insertMock.mock.calls[0][0] as Record<string, unknown>;
    expect(runRow).toMatchObject({
      tenant: 'tenant-1',
      run_type: 'preflight',
      status: 'completed',
      is_dry_run: true,
      scope_managed_tenant_id: 'managed-1',
      scope_client_id: 'client-1',
      initiated_by: 'user-1',
    });

    expect(result.totalIdentities).toBe(2);
    expect(result.counters.inactivated).toBe(1);
    expect(result.excludedByReason).toEqual({ account_disabled: 1 });
    expect(result.buckets.map((bucket) => bucket.bucket)).toEqual([
      'create',
      'link',
      'needs_decision',
      'conflict',
      'dismissed',
      'no_change',
      'mark_inactive',
    ]);
  });

  it('refuses a scope that matches no confirmed mapping instead of previewing everything', async () => {
    const { knexMock } = buildKnexDouble({ mappingRows: [] });
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const { runEntraPreflight } = await import('@ee/lib/integrations/entra/sync/preflightService');

    await expect(
      runEntraPreflight({ tenantId: 'tenant-1', managedTenantId: 'missing' })
    ).rejects.toThrow('No confirmed mapping matches the requested preflight scope.');
    expect(executeEntraSyncMock).not.toHaveBeenCalled();
  });

  it('filters stored shared mailboxes from disabled identities when snapshot shared-mailbox detection is unavailable', async () => {
    const { knexMock } = buildKnexDouble();
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const collectDirectorySnapshot = vi.fn(async () =>
      buildSnapshot({
        sharedMailboxes: { status: 'unknown', reason: 'unavailable' },
        users: {
          status: 'complete',
          pages: 1,
          reasons: [],
          items: [
            {
              entraTenantId: 'entra-1',
              entraObjectId: 'shared-id',
              userPrincipalName: 'shared@contoso.com',
              email: 'shared@contoso.com',
              displayName: 'Shared Mailbox',
              givenName: null,
              surname: null,
              accountEnabled: false,
              userType: 'Member',
              assignedLicenseCount: 0,
              jobTitle: null,
              mobilePhone: null,
              businessPhones: [],
              department: null,
              companyName: null,
              assignedLicenseSkuIds: [],
              directoryStatus: 'active',
              completeness: { status: 'complete' },
              raw: {},
            },
            {
              entraTenantId: 'entra-1',
              entraObjectId: 'person-id',
              userPrincipalName: 'person@contoso.com',
              email: 'person@contoso.com',
              displayName: 'Person',
              givenName: null,
              surname: null,
              accountEnabled: false,
              userType: 'Member',
              assignedLicenseCount: 0,
              jobTitle: null,
              mobilePhone: null,
              businessPhones: [],
              department: null,
              companyName: null,
              assignedLicenseSkuIds: [],
              directoryStatus: 'active',
              completeness: { status: 'complete' },
              raw: {},
            },
          ],
        },
      })
    );
    getEntraProviderAdapterMock.mockReturnValue({ collectDirectorySnapshot });
    excludeSharedMailboxEntraIdentitiesMock.mockImplementation(
      async (_tenant: string, _clientId: string, refs: Array<{ entraObjectId: string }>) =>
        refs.filter((ref) => ref.entraObjectId !== 'shared-id')
    );
    executeEntraSyncMock.mockResolvedValue({
      dryRun: true,
      counters: { created: 0, linked: 0, updated: 0, ambiguous: 0, inactivated: 0, skipped: 0, failed: 0 },
      userIssues: [],
      excludedContactsOutOfScope: 0,
      preview: [],
    });

    const { runEntraPreflight } = await import('@ee/lib/integrations/entra/sync/preflightService');
    const result = await runEntraPreflight({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      userId: 'user-1',
    });

    expect(excludeSharedMailboxEntraIdentitiesMock).toHaveBeenCalledWith(
      'tenant-1',
      'client-1',
      expect.arrayContaining([
        expect.objectContaining({ entraObjectId: 'shared-id' }),
        expect.objectContaining({ entraObjectId: 'person-id' }),
      ])
    );
    expect(executeEntraSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        disabledIdentities: [expect.objectContaining({ entraObjectId: 'person-id' })],
      })
    );
    expect(result.warnings).toContain(
      'Shared mailbox detection is unavailable for this connection; no users were classified as shared mailboxes.'
    );
  });

  it('evaluates all active siblings in a shared directory and routes overlapping identities into heldConflicts for dry-run preview', async () => {
    const { knexMock } = buildKnexDouble({
      mappingRows: [
        {
          mapping_id: 'map-a',
          managed_tenant_id: 'managed-1',
          client_id: 'client-a',
          revision: 3,
          partition_criteria: { version: 1, emailDomains: ['shared.test'] },
          deactivate_excluded_contacts: false,
          entra_tenant_id: 'entra-1',
        },
        {
          mapping_id: 'map-b',
          managed_tenant_id: 'managed-1',
          client_id: 'client-b',
          revision: 4,
          partition_criteria: { version: 1, emailDomains: ['shared.test'] },
          deactivate_excluded_contacts: true,
          entra_tenant_id: 'entra-1',
        },
      ],
      priorLinks: [
        {
          link_id: 'link-1',
          contact_name_id: 'contact-a1',
          client_id: 'client-a',
          entra_tenant_id: 'entra-1',
          entra_object_id: 'o-overlap',
          is_active: true,
          link_status: 'active',
        },
      ],
    });
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const collectDirectorySnapshot = vi.fn(async () =>
      buildSnapshot({
        users: {
          status: 'complete',
          pages: 1,
          reasons: [],
          items: [
            {
              entraTenantId: 'entra-1',
              entraObjectId: 'o-overlap',
              userPrincipalName: 'alice@shared.test',
              email: 'alice@shared.test',
              displayName: 'Overlap Alice',
              givenName: 'Alice',
              surname: 'Overlap',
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
          ],
        },
      })
    );
    getEntraProviderAdapterMock.mockReturnValue({ collectDirectorySnapshot });

    executeEntraSyncMock.mockResolvedValue({
      dryRun: true,
      counters: { created: 0, linked: 0, updated: 0, ambiguous: 1, inactivated: 0, skipped: 0, failed: 0 },
      userIssues: [],
      excludedContactsOutOfScope: 0,
      preview: [
        {
          bucket: 'needs_decision',
          reason: 'ownership_conflict',
          entraObjectId: 'o-overlap',
          displayName: 'Overlap Alice',
          email: 'alice@shared.test',
          userPrincipalName: 'alice@shared.test',
        },
      ],
    });

    const { runEntraPreflight } = await import('@ee/lib/integrations/entra/sync/preflightService');
    const result = await runEntraPreflight({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      clientId: 'client-a',
      userId: 'user-1',
    });

    // Snapshot collected ONCE with BOTH siblings' mapped mailDomains criteria.
    expect(collectDirectorySnapshot).toHaveBeenCalledTimes(1);
    expect(collectDirectorySnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        siblingMappings: expect.arrayContaining([
          expect.objectContaining({
            mappingId: 'map-a',
            clientId: 'client-a',
            partitionCriteria: expect.objectContaining({ mailDomains: ['shared.test'] }),
          }),
          expect.objectContaining({
            mappingId: 'map-b',
            clientId: 'client-b',
            partitionCriteria: expect.objectContaining({ mailDomains: ['shared.test'] }),
          }),
        ]),
      })
    );

    expect(executeEntraSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: 'client-a',
        dryRun: true,
        users: [],
        heldConflicts: [
          expect.objectContaining({
            entraObjectId: 'o-overlap',
            competingClientIds: ['client-a', 'client-b'],
            priorClientId: 'client-a',
          }),
        ],
      })
    );
    expect(result.counters.ambiguous).toBe(1);
    expect(result.buckets.find((b) => b.bucket === 'needs_decision')?.count).toBe(1);
  });

  it('S15: forwards legacyCoManagedSeatReviews with readable client names and performs zero domain writes', async () => {
    const { knexMock, insertMock } = buildKnexDouble({
      mappingRows: [
        {
          mapping_id: 'mapping-1',
          managed_tenant_id: 'managed-1',
          client_id: 'client-1',
          client_name: 'Contoso Ltd',
          revision: 2,
          partition_criteria: null,
          deactivate_excluded_contacts: null,
          entra_tenant_id: 'entra-1',
          display_name: 'Contoso',
          primary_domain: 'contoso.com',
        },
      ],
    });
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const collectDirectorySnapshot = vi.fn(async () => buildSnapshot());
    getEntraProviderAdapterMock.mockReturnValue({ collectDirectorySnapshot });

    executeEntraSyncMock.mockResolvedValue({
      dryRun: true,
      counters: { created: 1, linked: 0, updated: 0, ambiguous: 0, inactivated: 0, skipped: 0, failed: 0 },
      userIssues: [],
      excludedContactsOutOfScope: 0,
      preview: [
        {
          bucket: 'create',
          entraObjectId: 'o1',
          displayName: 'New User',
          email: 'new@contoso.com',
          userPrincipalName: 'new@contoso.com',
        },
      ],
      legacyCoManagedSeatReviews: {
        count: 1,
        items: [
          {
            action: 'manual_review_legacy_seat',
            assignmentId: 'asgn-legacy-1',
            arrangementId: 'arr-1',
            clientId: 'client-1',
            currentState: 'active',
            triggerKind: 'join',
            matchedEmail: 'legacy@contoso.com',
            matchedSignal: 'user_email',
            entraObjectId: 'o1',
            displayName: 'New User',
            email: 'new@contoso.com',
            userPrincipalName: 'new@contoso.com',
          },
        ],
      },
    });

    const { runEntraPreflight } = await import('@ee/lib/integrations/entra/sync/preflightService');
    const result = await runEntraPreflight({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      userId: 'user-1',
    });

    expect(collectDirectorySnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ includeGroupCatalog: true })
    );
    expect(result.legacyCoManagedSeatReviews.count).toBe(1);
    expect(result.legacyCoManagedSeatReviews.items[0]).toMatchObject({
      assignmentId: 'asgn-legacy-1',
      clientId: 'client-1',
      clientName: 'Contoso Ltd',
      matchedEmail: 'legacy@contoso.com',
    });
    expect(result.directoryPreview.legacyCoManagedSeatReviews.count).toBe(1);
    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  it('S15: builds grouped multi-client directoryPreview with both transfer sides, group display names, and portal/seat consequences without domain writes', async () => {
    const { knexMock, insertMock } = buildKnexDouble({
      mappingRows: [
        {
          mapping_id: 'map-a',
          managed_tenant_id: 'managed-1',
          client_id: 'client-a',
          client_name: 'Alpha Co',
          revision: 3,
          partition_criteria: { version: 1, groupIds: ['grp-alpha'] },
          deactivate_excluded_contacts: true,
          entra_tenant_id: 'entra-1',
          display_name: 'Shared Corp',
          primary_domain: 'shared.test',
          client_portal_entra_provisioning_mode: 'built_in',
          client_portal_entitlement_group_id: 'grp-portal-a',
        },
        {
          mapping_id: 'map-b',
          managed_tenant_id: 'managed-1',
          client_id: 'client-b',
          client_name: 'Beta LLC',
          revision: 4,
          partition_criteria: { version: 1, groupIds: ['grp-beta'] },
          deactivate_excluded_contacts: false,
          entra_tenant_id: 'entra-1',
          display_name: 'Shared Corp',
          primary_domain: 'shared.test',
          client_portal_entra_provisioning_mode: 'built_in',
          client_portal_entitlement_group_id: 'grp-portal-b',
          client_portal_default_role_name: 'Portal Admin',
        },
      ],
      priorLinks: [
        {
          link_id: 'link-mover',
          contact_name_id: 'contact-mover-a',
          client_id: 'client-a',
          entra_tenant_id: 'entra-1',
          entra_object_id: 'o-mover',
          is_active: true,
          link_status: 'active',
        },
        {
          link_id: 'link-conflict',
          contact_name_id: 'contact-conflict-a',
          client_id: 'client-a',
          entra_tenant_id: 'entra-1',
          entra_object_id: 'o-conflict',
          is_active: true,
          link_status: 'active',
        },
      ],
    });
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const collectDirectorySnapshot = vi.fn(async () =>
      buildSnapshot({
        groups: {
          status: 'known',
          pages: 1,
          groups: [
            { id: 'grp-alpha', displayName: 'Alpha Staff', securityEnabled: true, groupTypes: [], kind: 'security' },
            { id: 'grp-beta', displayName: 'Beta Staff', securityEnabled: true, groupTypes: [], kind: 'security' },
            { id: 'grp-portal-b', displayName: 'Beta Portal Users', securityEnabled: true, groupTypes: [], kind: 'security' },
          ],
        },
        groupMemberships: {
          'grp-alpha': { status: 'known', groupId: 'grp-alpha', memberObjectIds: ['o-conflict'], pages: 1 },
          'grp-beta': { status: 'known', groupId: 'grp-beta', memberObjectIds: ['o-mover', 'o-conflict'], pages: 1 },
          'grp-portal-b': { status: 'known', groupId: 'grp-portal-b', memberObjectIds: ['o-mover'], pages: 1 },
        },
        users: {
          status: 'complete',
          pages: 1,
          reasons: [],
          items: [
            {
              entraTenantId: 'entra-1',
              entraObjectId: 'o-mover',
              userPrincipalName: 'mover@shared.test',
              email: 'mover@shared.test',
              displayName: 'Morgan Mover',
              givenName: 'Morgan',
              surname: 'Mover',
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
              entraTenantId: 'entra-1',
              entraObjectId: 'o-conflict',
              userPrincipalName: 'conflict@shared.test',
              email: 'conflict@shared.test',
              displayName: 'Overlap Pat',
              givenName: 'Overlap',
              surname: 'Pat',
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
          ],
        },
      })
    );
    getEntraProviderAdapterMock.mockReturnValue({ collectDirectorySnapshot });

    executeEntraSyncMock.mockImplementation(async (input: { clientId: string }) => {
      if (input.clientId === 'client-a') {
        return {
          dryRun: true,
          counters: { created: 0, linked: 0, updated: 0, ambiguous: 1, inactivated: 1, skipped: 0, failed: 0 },
          userIssues: [],
          excludedContactsOutOfScope: 0,
          preview: [
            { bucket: 'mark_inactive', reason: 'transferred_out', entraObjectId: 'o-mover', displayName: 'Morgan Mover', email: 'mover@shared.test', userPrincipalName: 'mover@shared.test' },
            { bucket: 'needs_decision', reason: 'ownership_conflict', entraObjectId: 'o-conflict', displayName: 'Overlap Pat', email: 'conflict@shared.test', userPrincipalName: 'conflict@shared.test' },
          ],
          coManagedSeatConsequences: {
            withdrawInvitationCount: 0,
            revokeSeatCount: 1,
            total: 1,
            items: [
              {
                action: 'revoke_seat',
                assignmentId: 'asgn-1',
                arrangementId: 'arr-1',
                clientId: 'client-a',
                contactNameId: 'contact-mover-a',
                currentState: 'active',
                transitionKind: 'transfer',
                reason: 'transferred_out',
                entraObjectId: 'o-mover',
                displayName: 'Morgan Mover',
                email: 'mover@shared.test',
                userPrincipalName: 'mover@shared.test',
              },
            ],
          },
        };
      }
      return {
        dryRun: true,
        counters: { created: 1, linked: 0, updated: 0, ambiguous: 1, inactivated: 0, skipped: 0, failed: 0 },
        userIssues: [],
        excludedContactsOutOfScope: 0,
        preview: [
          { bucket: 'create', entraObjectId: 'o-mover', displayName: 'Morgan Mover', email: 'mover@shared.test', userPrincipalName: 'mover@shared.test' },
          { bucket: 'needs_decision', reason: 'ownership_conflict', entraObjectId: 'o-conflict', displayName: 'Overlap Pat', email: 'conflict@shared.test', userPrincipalName: 'conflict@shared.test' },
        ],
      };
    });

    const { runEntraPreflight } = await import('@ee/lib/integrations/entra/sync/preflightService');
    const result = await runEntraPreflight({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      clientId: 'client-a',
      userId: 'user-1',
    });

    expect(executeEntraSyncMock).toHaveBeenCalledTimes(2);
    expect(result.directoryPreview.isSharedDirectory).toBe(true);
    // 2 distinct directory identities (1 transfer + 1 2-client conflict), NOT 4.
    expect(result.directoryPreview.totalDirectoryIdentities).toBe(2);
    expect(result.directoryPreview.clients.map((c) => c.clientName)).toEqual(['Alpha Co', 'Beta LLC']);

    const alphaGroup = result.directoryPreview.clients.find((c) => c.clientId === 'client-a')!;
    const betaGroup = result.directoryPreview.clients.find((c) => c.clientId === 'client-b')!;

    expect(alphaGroup.transfers.outgoingCount).toBe(1);
    expect(betaGroup.transfers.incomingCount).toBe(1);
    expect(alphaGroup.transfers.samples[0]).toMatchObject({
      fromClientName: 'Alpha Co',
      toClientName: 'Beta LLC',
      sourceOutcome: 'deactivate',
      destinationOutcome: 'create',
      coManagedSeatConsequences: ['revoke_seat'],
      portalConsequence: expect.objectContaining({
        destinationPolicyMode: 'built_in',
        destinationOutcome: 'enable',
        destinationEntitlementGroupName: 'Beta Portal Users',
        destinationDefaultRoleName: 'Portal Admin',
      }),
    });

    expect(result.directoryPreview.ownershipConflicts.count).toBe(1);
    expect(result.directoryPreview.ownershipConflicts.samples[0]).toMatchObject({
      displayName: 'Overlap Pat',
      priorOwnerClientName: 'Alpha Co',
      competingOwners: [
        expect.objectContaining({
          clientName: 'Alpha Co',
          matchedCriteria: expect.objectContaining({
            groups: [{ id: 'grp-alpha', displayName: 'Alpha Staff' }],
          }),
        }),
        expect.objectContaining({
          clientName: 'Beta LLC',
          matchedCriteria: expect.objectContaining({
            groups: [{ id: 'grp-beta', displayName: 'Beta Staff' }],
          }),
        }),
      ],
    });
    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  it('S15: reports sourcePendingInvitationsRevoked without conflating into sourceAccessRevoked for an invitation-only contact', async () => {
    const { knexMock, insertMock } = buildKnexDouble({
      mappingRows: [
        {
          mapping_id: 'map-a',
          managed_tenant_id: 'managed-1',
          client_id: 'client-a',
          client_name: 'Alpha Co',
          revision: 3,
          partition_criteria: { version: 1, groupIds: ['grp-alpha'] },
          deactivate_excluded_contacts: true,
          entra_tenant_id: 'entra-1',
          display_name: 'Shared Holding Corp',
          primary_domain: 'holding.test',
          client_portal_entra_provisioning_mode: 'built_in',
        },
        {
          mapping_id: 'map-b',
          managed_tenant_id: 'managed-1',
          client_id: 'client-b',
          client_name: 'Beta LLC',
          revision: 4,
          partition_criteria: { version: 1, groupIds: ['grp-beta'] },
          deactivate_excluded_contacts: true,
          entra_tenant_id: 'entra-1',
          display_name: 'Shared Holding Corp',
          primary_domain: 'holding.test',
          client_portal_entra_provisioning_mode: 'disabled',
        },
      ],
      priorLinks: [
        {
          link_id: 'link-inv-only',
          contact_name_id: 'contact-inv-only',
          client_id: 'client-a',
          entra_tenant_id: 'entra-1',
          entra_object_id: 'o-inv-only',
          is_active: true,
          link_status: 'active',
        },
      ],
      // No active portal user; only an unaccepted pending portal invitation exists for contact-inv-only.
      portalUsers: [],
      portalInvitations: [{ invitation_id: 'inv-pending-1' }],
    });
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const collectDirectorySnapshot = vi.fn(async () =>
      buildSnapshot({
        groups: {
          status: 'known',
          pages: 1,
          groups: [
            { id: 'grp-alpha', displayName: 'Alpha Staff', kind: 'security', securityEnabled: true, groupTypes: [] },
            { id: 'grp-beta', displayName: 'Beta Staff', kind: 'security', securityEnabled: true, groupTypes: [] },
          ],
        },
        groupMemberships: {
          'grp-alpha': { status: 'known', groupId: 'grp-alpha', memberObjectIds: [], pages: 1 },
          'grp-beta': { status: 'known', groupId: 'grp-beta', memberObjectIds: ['o-inv-only'], pages: 1 },
        },
        users: {
          status: 'complete',
          pages: 1,
          reasons: [],
          items: [
            {
              entraTenantId: 'entra-1',
              entraObjectId: 'o-inv-only',
              userPrincipalName: 'invited@holding.test',
              email: 'invited@holding.test',
              displayName: 'Ivy Invited',
              givenName: 'Ivy',
              surname: 'Invited',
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
          ],
        },
      })
    );
    getEntraProviderAdapterMock.mockReturnValue({ collectDirectorySnapshot });

    executeEntraSyncMock.mockImplementation(async (input: { clientId: string }) => ({
      dryRun: true,
      counters:
        input.clientId === 'client-a'
          ? { created: 0, linked: 0, updated: 0, ambiguous: 0, inactivated: 1, skipped: 0, failed: 0 }
          : { created: 1, linked: 0, updated: 0, ambiguous: 0, inactivated: 0, skipped: 0, failed: 0 },
      userIssues: [],
      excludedContactsOutOfScope: 0,
      preview: [
        {
          bucket: input.clientId === 'client-a' ? 'mark_inactive' : 'create',
          entraObjectId: 'o-inv-only',
          displayName: 'Ivy Invited',
          email: 'invited@holding.test',
          userPrincipalName: 'invited@holding.test',
        },
      ],
    }));

    const { runEntraPreflight } = await import('@ee/lib/integrations/entra/sync/preflightService');
    const result = await runEntraPreflight({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      clientId: 'client-a',
      userId: 'user-1',
    });

    expect(result.directoryPreview.totalDirectoryIdentities).toBe(1);
    expect(result.directoryPreview.transfers.count).toBe(1);
    expect(result.directoryPreview.transfers.samples[0].portalConsequence).toMatchObject({
      sourceAccessRevoked: false,
      sourcePendingInvitationsRevoked: 1,
    });
    expect(insertMock).toHaveBeenCalledTimes(1);
  });
});
