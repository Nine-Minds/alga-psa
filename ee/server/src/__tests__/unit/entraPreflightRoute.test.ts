import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntraDirectorySnapshot } from '@ee/lib/integrations/entra/snapshot/types';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const requireEntraAccessMock = vi.fn();
const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();
const getEntraProviderAdapterMock = vi.fn();
const getActiveEntraPartnerConnectionMock = vi.fn();
const executeEntraSyncMock = vi.fn();
const excludeSharedMailboxEntraIdentitiesMock = vi.fn();

vi.mock('@ee/app/api/integrations/entra/_guards', () => ({
  requireEntraAccess: requireEntraAccessMock,
}));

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

function buildKnexDouble() {
  const createChain = (rows: unknown[], firstRow?: unknown) => {
    const chain: Record<string, any> = {
      where: vi.fn(() => chain),
      andWhere: vi.fn(() => chain),
      whereNotNull: vi.fn(() => chain),
      whereNull: vi.fn(() => chain),
      select: vi.fn(() => chain),
      orderBy: vi.fn(() => chain),
      orderByRaw: vi.fn(() => chain),
      join: vi.fn(() => chain),
      first: vi.fn(async () => (firstRow !== undefined ? firstRow : rows[0])),
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    return chain;
  };

  const knexMock = vi.fn((table: string) => {
    if (table.startsWith('entra_client_tenant_mappings')) {
      return withTenantScope(
        createChain([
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
        ])
      );
    }
    if (table === 'entra_sync_settings') {
      return withTenantScope(
        createChain([], {
          field_sync_config: { email: true },
          user_filter_config: {},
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
      return withTenantScope(createChain([]));
    }
    if (table === 'entra_contact_reconciliation_queue') {
      return withTenantScope(createChain([]));
    }
    if (table === 'entra_sync_runs') {
      return withTenantScope({ insert: vi.fn(async () => [1]) });
    }
    throw new Error(`Unexpected table ${table}`);
  }) as any;

  knexMock.fn = { now: vi.fn(() => 'db-now') };
  knexMock.raw = vi.fn((sql: string, args: unknown[]) => ({ sql, args }));
  return knexMock;
}

function buildSnapshot(): EntraDirectorySnapshot {
  return {
    snapshotId: 'snap-preflight-dark',
    revision: 'snap_v1_dark',
    collectedAt: '2026-12-22T00:00:00.000Z',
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
          entraObjectId: 'obj-legacy-1',
          userPrincipalName: 'tech@contoso.com',
          email: 'tech@contoso.com',
          displayName: 'Legacy Tech',
          givenName: 'Legacy',
          surname: 'Tech',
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
    groups: { status: 'not_requested', groups: [], pages: 0 },
    groupMemberships: {},
    sharedMailboxes: { status: 'known', mailboxObjectIds: [] },
    complete: true,
    incompleteReasons: [],
    freshReadIdentityIds: [],
  };
}

describe('POST /api/integrations/entra/sync/preflight (S12 dark posture)', () => {
  beforeEach(() => {
    vi.resetModules();
    requireEntraAccessMock.mockReset();
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockReset();
    getEntraProviderAdapterMock.mockReset();
    getActiveEntraPartnerConnectionMock.mockReset();
    executeEntraSyncMock.mockReset();
    excludeSharedMailboxEntraIdentitiesMock.mockReset();

    requireEntraAccessMock.mockResolvedValue({
      tenantId: 'tenant-1',
      userId: 'user-1',
    });
    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
    getActiveEntraPartnerConnectionMock.mockResolvedValue({ connection_type: 'direct' });
    getEntraProviderAdapterMock.mockReturnValue({
      collectDirectorySnapshot: vi.fn(async () => buildSnapshot()),
    });
    createTenantKnexMock.mockResolvedValue({ knex: buildKnexDouble() });
  });

  it('omits legacyCoManagedSeatReviews and leaks no legacy seat emails or assignment IDs in HTTP JSON response', async () => {
    executeEntraSyncMock.mockResolvedValue({
      dryRun: true,
      counters: {
        created: 1,
        linked: 0,
        updated: 0,
        ambiguous: 0,
        inactivated: 0,
        skipped: 0,
        failed: 0,
      },
      userIssues: [],
      excludedContactsOutOfScope: 0,
      preview: [
        {
          bucket: 'create',
          entraObjectId: 'obj-legacy-1',
          displayName: 'Legacy Tech',
          email: 'tech@contoso.com',
          userPrincipalName: 'tech@contoso.com',
        },
      ],
      legacyCoManagedSeatReviews: {
        count: 1,
        items: [
          {
            action: 'manual_review_legacy_seat',
            assignmentId: 'asgn-legacy-dark-1',
            arrangementId: 'arr-legacy-dark-1',
            clientId: 'client-1',
            currentState: 'active',
            triggerKind: 'join',
            matchedEmail: 'legacy.hidden.seat@contoso.com',
            matchedSignal: 'user_email',
            entraObjectId: 'obj-legacy-1',
            displayName: 'Legacy Tech',
            email: 'tech@contoso.com',
            userPrincipalName: 'tech@contoso.com',
          },
        ],
      },
    });

    const { POST } = await import('@ee/app/api/integrations/entra/sync/preflight/route');
    const request = new Request('http://localhost/api/integrations/entra/sync/preflight', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ managedTenantId: 'managed-1' }),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    const rawText = await response.text();
    const payload = JSON.parse(rawText) as { success: boolean; data: Record<string, unknown> };

    expect(payload.success).toBe(true);
    expect(payload.data.managedTenantId).toBe('managed-1');
    expect(payload.data.clientId).toBe('client-1');
    expect('legacyCoManagedSeatReviews' in payload.data).toBe(false);
    expect(rawText).not.toContain('legacyCoManagedSeatReviews');
    expect(rawText).not.toContain('asgn-legacy-dark-1');
    expect(rawText).not.toContain('arr-legacy-dark-1');
    expect(rawText).not.toContain('legacy.hidden.seat@contoso.com');
  });
});
