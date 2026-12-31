import axios, { AxiosError, type AxiosResponse } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntraDirectorySnapshot } from '@ee/lib/integrations/entra/snapshot/types';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

vi.mock('@ee/lib/integrations/entra/providers/cipp/cippSecretStore', () => ({
  getEntraCippCredentials: vi.fn(),
}));

vi.mock('@ee/lib/integrations/entra/auth/microsoftCredentialResolver', () => ({
  resolveMicrosoftCredentialsForTenant: vi.fn(async () => ({
    clientId: 'test-client',
    clientSecret: 'test-client-secret',
  })),
}));

vi.mock('@ee/lib/integrations/entra/auth/tokenStore', () => ({
  getEntraDirectRefreshToken: vi.fn(async () => 'test-refresh-token'),
  saveEntraDirectRefreshToken: vi.fn(),
  saveEntraDirectTokenSet: vi.fn(),
}));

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

function buildKnexDouble({ hasConfirmedMapping = true } = {}) {
  const insertMock = vi.fn(async () => [1]);
  const createChain = (rows: unknown[], firstRow?: unknown) => {
    const chain: Record<string, any> = {
      where: vi.fn(() => chain),
      whereIn: vi.fn(() => chain),
      andWhere: vi.fn(() => chain),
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
      return withTenantScope(
        createChain(hasConfirmedMapping ? [
          {
            mapping_id: 'mapping-1',
            managed_tenant_id: 'managed-1',
            client_id: 'client-1',
            client_name: 'Contoso Client',
            revision: 2,
            partition_criteria: null,
            deactivate_excluded_contacts: null,
            entra_tenant_id: 'entra-1',
            display_name: 'Contoso',
            primary_domain: 'contoso.com',
          },
        ] : [])
      );
    }
    if (table === 'clients') {
      return withTenantScope(
        createChain([{ client_id: 'client-1', client_name: 'Contoso Client' }])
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
      return withTenantScope({ insert: insertMock });
    }
    throw new Error(`Unexpected table ${table}`);
  }) as any;

  knexMock.fn = { now: vi.fn(() => 'db-now') };
  knexMock.raw = vi.fn((sql: string, args: unknown[]) => ({ sql, args }));
  return { knexMock, insertMock };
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

describe('POST /api/integrations/entra/sync/preflight (S15 preview contract)', () => {
  let insertMock: ReturnType<typeof vi.fn>;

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
    const dbDouble = buildKnexDouble();
    insertMock = dbDouble.insertMock;
    createTenantKnexMock.mockResolvedValue({ knex: dbDouble.knexMock });
  });

  afterEach(() => vi.restoreAllMocks());

  it('returns a bad request when no confirmed mapping matches the preview scope', async () => {
    const dbDouble = buildKnexDouble({ hasConfirmedMapping: false });
    createTenantKnexMock.mockResolvedValue({ knex: dbDouble.knexMock });
    const { POST } = await import('@ee/app/api/integrations/entra/sync/preflight/route');
    const response = await POST(new Request('http://localhost/api/integrations/entra/sync/preflight', {
      method: 'POST',
      body: JSON.stringify({ managedTenantId: 'unmapped-directory' }),
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      success: false,
      error: 'No confirmed mapping matches the requested preflight scope.',
    });
    expect(dbDouble.insertMock).not.toHaveBeenCalled();
  });

  async function previewError(): Promise<string> {
    const { POST } = await import('@ee/app/api/integrations/entra/sync/preflight/route');
    const response = await POST(new Request('http://localhost/api/integrations/entra/sync/preflight', {
      method: 'POST',
      body: JSON.stringify({ managedTenantId: 'managed-1' }),
    }));
    expect(response.status).toBe(502);
    expect(insertMock).not.toHaveBeenCalled();
    const payload = await response.json();
    expect(payload).toEqual({ success: false, error: expect.any(String) });
    return payload.error;
  }

  describe('CIPP preview failures', () => {
    const baseUrl = 'https://cipp.example.test';

    beforeEach(async () => {
      const { CippProviderAdapter } = await import('@ee/lib/integrations/entra/providers/cipp/cippProviderAdapter');
      const { getEntraCippCredentials } = await import('@ee/lib/integrations/entra/providers/cipp/cippSecretStore');
      vi.mocked(getEntraCippCredentials).mockResolvedValue({
        authType: 'legacy_api_token',
        baseUrl,
        apiToken: 'stored-api-key',
      });
      getActiveEntraPartnerConnectionMock.mockResolvedValue({ connection_type: 'cipp' });
      getEntraProviderAdapterMock.mockReturnValue(new CippProviderAdapter());
    });

    it('gives a first-time operator a remedy when CIPP rejects the legacy API credential', async () => {
      vi.spyOn(axios, 'get').mockRejectedValue(new AxiosError(
        'provider-only detail', 'ERR_BAD_REQUEST', undefined, undefined,
        { status: 403 } as AxiosResponse
      ));

      expect(await previewError()).toBe(
        'CIPP rejected the stored API credential. Reconnect CIPP in the Entra integration with a valid credential.'
      );
    });

    it('gives an API client role remedy when CIPP rejects a freshly minted token twice', async () => {
      const { getEntraCippCredentials } = await import('@ee/lib/integrations/entra/providers/cipp/cippSecretStore');
      vi.mocked(getEntraCippCredentials).mockResolvedValue({
        authType: 'api_client',
        baseUrl,
        clientId: 'client-1',
        clientSecret: 'stored-client-secret',
        directoryId: 'directory-1',
      });
      const mint = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        Response.json({ access_token: 'cipp-bearer-token', expires_in: 3600 })
      );
      vi.spyOn(axios, 'get').mockRejectedValue(new AxiosError(
        'provider-only detail', 'ERR_BAD_REQUEST', undefined, undefined,
        { status: 401 } as AxiosResponse
      ));

      expect(await previewError()).toBe(
        'CIPP rejected a freshly issued access token for this API client. In CIPP > Integrations > CIPP-API, confirm the client is enabled and its Role allows API access, then reconnect CIPP in the Entra integration.'
      );
      expect(mint).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['CERT_HAS_EXPIRED', undefined, 'the TLS certificate was not accepted'],
      ['ERR_NETWORK', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'the TLS certificate was not accepted'],
      ['EAI_NONAME', undefined, 'the host name does not resolve (DNS)'],
      ['ESOCKETTIMEDOUT', undefined, 'the request timed out'],
    ])('explains CIPP transport failure %s (cause %s) without exposing provider details', async (code, cause, expected) => {
      const failure = new AxiosError('provider-only detail with stored-api-key', code);
      if (cause) failure.cause = Object.assign(new Error('private network detail'), { code: cause });
      vi.spyOn(axios, 'get').mockRejectedValue(failure);

      const message = await previewError();
      expect(message).toContain(expected);
      expect(message).not.toMatch(/provider-only detail|stored-api-key|private network detail/);
    });
  });

  describe.each([
    ['Microsoft Graph', 'get'],
    ['Microsoft sign-in', 'post'],
  ] as const)('%s preflight failures', (endpoint, method) => {
    beforeEach(async () => {
      const { DirectProviderAdapter } = await import('@ee/lib/integrations/entra/providers/direct/directProviderAdapter');
      getEntraProviderAdapterMock.mockReturnValue(new DirectProviderAdapter());
      if (method === 'get') {
        vi.spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 'test-token', expires_in: 3600 } });
      }
    });

    it.each([
      ['ESOCKETTIMEDOUT', undefined, /did not answer within 20 seconds|timed out while refreshing/],
      ['CERT_HAS_EXPIRED', undefined, /TLS certificate and trusted certificate chain/],
      ['ERR_NETWORK', 'ENOTFOUND', /Check DNS resolution/],
    ])('surfaces safe guidance for %s (cause %s)', async (code, cause, guidance) => {
      const failure = new AxiosError('Private provider detail with Bearer hidden-token', code);
      if (cause) failure.cause = Object.assign(new Error('Private socket detail'), { code: cause });
      const request = vi.spyOn(axios, method).mockRejectedValue(failure);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});

      const message = await previewError();
      expect(message).toContain(endpoint);
      expect(message).toMatch(guidance);
      expect(message).not.toMatch(/hidden-token|Private provider detail|Private socket detail/);
      expect(request).toHaveBeenCalledOnce();
      expect(log).not.toHaveBeenCalled();
    });

    it('uses and logs the protected fallback for an unrecognized transport code', async () => {
      const failure = new AxiosError('Transport failed with Bearer hidden-token', 'UNKNOWN_TRANSPORT');
      failure.cause = Object.assign(new Error('Private socket detail'), { code: 'UNKNOWN_CAUSE' });
      vi.spyOn(axios, method).mockRejectedValue(failure);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});

      expect(await previewError()).toBe('Entra preflight failed.');
      expect(log).toHaveBeenCalledExactlyOnceWith('[integrations/entra] Route failed', {
        tenantId: 'tenant-1',
        route: '/api/integrations/entra/sync/preflight',
        fallback: 'Entra preflight failed.',
        name: 'AxiosError',
        message: 'Transport failed with Bearer <redacted>',
        stack: expect.stringContaining('AxiosError: Transport failed with Bearer <redacted>'),
      });
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/hidden-token|Private socket detail/);
    });
  });

  it('T005 surfaces a Graph 403 through the real adapter, service and route', async () => {
    const { DirectProviderAdapter } = await import('@ee/lib/integrations/entra/providers/direct/directProviderAdapter');
    getEntraProviderAdapterMock.mockReturnValue(new DirectProviderAdapter());
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 'test-token', expires_in: 3600 } });
    const graph = vi.spyOn(axios, 'get').mockRejectedValue(new AxiosError(
      'Graph refused the request', 'ERR_BAD_REQUEST', undefined, undefined,
      { status: 403, data: { error: { message: 'provider-only detail' } } } as AxiosResponse
    ));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { POST } = await import('@ee/app/api/integrations/entra/sync/preflight/route');
    const response = await POST(new Request('http://localhost/api/integrations/entra/sync/preflight', {
      method: 'POST',
      body: JSON.stringify({ managedTenantId: 'managed-1' }),
    }));
    expect(graph).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      success: false,
      error: 'Microsoft Graph denied access (HTTP 403). Verify the app permissions and grant admin consent in the managed tenant, then retry.',
    });
    expect(log).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('T004 logs an unexpected Graph failure without returning its details', async () => {
    const { DirectProviderAdapter } = await import('@ee/lib/integrations/entra/providers/direct/directProviderAdapter');
    getEntraProviderAdapterMock.mockReturnValue(new DirectProviderAdapter());
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 'test-token', expires_in: 3600 } });
    vi.spyOn(axios, 'get').mockRejectedValue(new AxiosError(
      'Graph failed with Bearer hidden-token', 'ERR_BAD_RESPONSE', undefined, undefined,
      { status: 500, data: { error: { message: 'provider-only detail' } } } as AxiosResponse
    ));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { POST } = await import('@ee/app/api/integrations/entra/sync/preflight/route');
    const response = await POST(new Request('http://localhost/api/integrations/entra/sync/preflight', {
      method: 'POST',
      body: JSON.stringify({ managedTenantId: 'managed-1' }),
    }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ success: false, error: 'Entra preflight failed.' });
    expect(log).toHaveBeenCalledExactlyOnceWith('[integrations/entra] Route failed', expect.objectContaining({
      tenantId: 'tenant-1',
      route: '/api/integrations/entra/sync/preflight',
      name: 'AxiosError',
      message: 'Graph failed with Bearer <redacted>',
    }));
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/hidden-token|provider-only detail/);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('forwards legacyCoManagedSeatReviews and grouped directoryPreview with readable client names and zero domain writes', async () => {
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
    expect(payload.data.legacyCoManagedSeatReviews).toEqual({
      count: 1,
      items: [
        expect.objectContaining({
          action: 'manual_review_legacy_seat',
          clientId: 'client-1',
          clientName: 'Contoso Client',
          currentState: 'active',
          triggerKind: 'join',
          matchedEmail: 'legacy.hidden.seat@contoso.com',
        }),
      ],
    });
    expect(payload.data.directoryPreview).toMatchObject({
      managedTenantId: 'managed-1',
      directoryDisplayName: 'Contoso',
      primaryDomain: 'contoso.com',
      isSharedDirectory: false,
      totalDirectoryIdentities: 1,
      clients: [
        expect.objectContaining({
          clientId: 'client-1',
          clientName: 'Contoso Client',
          totalIdentities: 1,
        }),
      ],
      legacyCoManagedSeatReviews: {
        count: 1,
        items: [
          expect.objectContaining({
            clientName: 'Contoso Client',
            matchedEmail: 'legacy.hidden.seat@contoso.com',
          }),
        ],
      },
    });
    expect(executeEntraSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        dryRun: true,
        clientId: 'client-1',
      })
    );
    // Only the preflight audit row in entra_sync_runs is inserted; zero domain/queue/review writes.
    expect(insertMock).toHaveBeenCalledTimes(1);
    void rawText;
  });
});
