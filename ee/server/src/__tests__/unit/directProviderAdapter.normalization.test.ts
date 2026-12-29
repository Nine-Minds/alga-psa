import { beforeEach, describe, expect, it, vi } from 'vitest';

const axiosGetMock = vi.fn();
const axiosPostMock = vi.fn();
const getSecretProviderInstanceMock = vi.fn();
const refreshEntraDirectTokenMock = vi.fn();
const refreshEntraDirectAccessTokenForTenantMock = vi.fn();

vi.mock('axios', () => ({
  default: {
    get: axiosGetMock,
    post: axiosPostMock,
    isAxiosError: (error: unknown) => Boolean((error as { isAxiosError?: boolean } | null)?.isAxiosError),
  },
  get: axiosGetMock,
  post: axiosPostMock,
  isAxiosError: (error: unknown) => Boolean((error as { isAxiosError?: boolean } | null)?.isAxiosError),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: getSecretProviderInstanceMock,
}));

vi.mock('@ee/lib/integrations/entra/auth/refreshDirectToken', () => ({
  refreshEntraDirectAccessTokenForTenant: refreshEntraDirectAccessTokenForTenantMock,
  refreshEntraDirectToken: refreshEntraDirectTokenMock,
}));

describe('DirectProviderAdapter normalization', () => {
  beforeEach(() => {
    vi.resetModules();
    axiosGetMock.mockReset();
    axiosPostMock.mockReset();
    getSecretProviderInstanceMock.mockReset();
    refreshEntraDirectAccessTokenForTenantMock.mockReset();
    refreshEntraDirectTokenMock.mockReset();
    refreshEntraDirectAccessTokenForTenantMock.mockResolvedValue({
      accessToken: 'access-token-customer',
      refreshToken: 'refresh-token-customer',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      scope: null,
    });

    const expiresFuture = new Date(Date.now() + 3600_000).toISOString();
    getSecretProviderInstanceMock.mockResolvedValue({
      getTenantSecret: vi.fn(async (_tenant: string, key: string) => {
        if (key === 'entra_direct_access_token') return 'access-token-direct';
        if (key === 'entra_direct_token_expires_at') return expiresFuture;
        return null;
      }),
    });
  });

  it.each([
    ['ESOCKETTIMEDOUT', undefined, 'timeout', 'did not answer within 20 seconds'],
    ['CERT_HAS_EXPIRED', undefined, 'unreachable', 'trusted certificate chain'],
    ['ERR_NETWORK', 'ENOTFOUND', 'unreachable', 'Check DNS resolution'],
  ])('classifies a Graph read failure %s (cause %s)', async (code, cause, operatorCode, guidance) => {
    axiosGetMock.mockRejectedValue(Object.assign(new Error('Bearer private-graph-token'), {
      isAxiosError: true,
      code,
      cause: cause && Object.assign(new Error('Private socket details'), { code: cause }),
    }));
    const { DirectProviderAdapter } = await import('@ee/lib/integrations/entra/providers/direct/directProviderAdapter');
    const failure = await new DirectProviderAdapter().collectDirectorySnapshot({
      tenant: 'tenant-1',
      managedTenantId: 'managed-1',
      entraTenantId: 'entra-1',
      throwOnUserReadFailure: true,
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: 'EntraOperatorError',
      code: operatorCode,
      message: expect.stringContaining(guidance),
    });
    expect(String(failure)).not.toMatch(/private-graph-token|Private socket details/);
  });

  it('T048: normalizes direct tenant responses into managed-tenant DTO fields', async () => {
    axiosGetMock.mockResolvedValue({
      data: {
        value: [
          {
            id: 'managed-tenant-1',
            displayName: ' Acme Tenant ',
            defaultDomainName: 'acme.example.com',
            userCount: '42',
          },
        ],
      },
    });

    const { createDirectProviderAdapter } = await import(
      '@ee/lib/integrations/entra/providers/direct/directProviderAdapter'
    );
    const adapter = createDirectProviderAdapter();
    const tenants = await adapter.listManagedTenants({ tenant: 'tenant-48' });

    expect(tenants).toHaveLength(1);
    expect(tenants[0]).toMatchObject({
      entraTenantId: 'managed-tenant-1',
      displayName: 'Acme Tenant',
      primaryDomain: 'acme.example.com',
      sourceUserCount: 42,
    });
    expect(axiosGetMock).toHaveBeenCalledWith(
      'https://graph.microsoft.com/beta/tenantRelationships/managedTenants/tenants?$top=999',
      expect.objectContaining({
        headers: { Authorization: 'Bearer access-token-direct' },
      })
    );
    expect(refreshEntraDirectTokenMock).not.toHaveBeenCalled();
  });

  it('T049: normalizes direct user responses into canonical sync-user DTO fields', async () => {
    axiosGetMock.mockResolvedValue({
      data: {
        value: [
          {
            id: 'user-49',
            tenantId: 'managed-tenant-49',
            displayName: ' User Forty Nine ',
            givenName: ' User ',
            surname: ' Forty Nine ',
            mail: null,
            userPrincipalName: 'user49@acme.example.com',
            accountEnabled: 'false',
            jobTitle: ' Engineer ',
            mobilePhone: ' +1 555 0000 ',
            businessPhones: [' +1 555 0001 ', '', '   '],
          },
        ],
      },
    });

    const { createDirectProviderAdapter } = await import(
      '@ee/lib/integrations/entra/providers/direct/directProviderAdapter'
    );
    const adapter = createDirectProviderAdapter();
    const users = await adapter.listUsersForTenant({
      tenant: 'tenant-49',
      managedTenantId: 'managed-tenant-49',
    });

    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      entraTenantId: 'managed-tenant-49',
      entraObjectId: 'user-49',
      userPrincipalName: 'user49@acme.example.com',
      email: 'user49@acme.example.com',
      displayName: 'User Forty Nine',
      givenName: 'User',
      surname: 'Forty Nine',
      accountEnabled: false,
      jobTitle: 'Engineer',
      mobilePhone: '+1 555 0000',
      businessPhones: ['+1 555 0001'],
    });
    // The managed tenant's directory, read with a customer-authority token —
    // never the invented /tenantRelationships/managedTenants/users endpoint
    // (real Graph answers 400 for it; it shipped once and broke every sync).
    expect(axiosGetMock).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/graph\.microsoft\.com\/v1\.0\/users\?\$select=/),
      expect.objectContaining({
        headers: { Authorization: 'Bearer access-token-customer' },
      })
    );
    expect(refreshEntraDirectAccessTokenForTenantMock).toHaveBeenCalledWith(
      'tenant-49',
      'managed-tenant-49'
    );
    expect(refreshEntraDirectTokenMock).not.toHaveBeenCalled();
  });

  it('T113: checks transitive group membership for a managed-tenant user', async () => {
    axiosPostMock.mockResolvedValue({
      data: { value: ['group-113'] },
    });

    const { createDirectProviderAdapter } = await import(
      '@ee/lib/integrations/entra/providers/direct/directProviderAdapter'
    );
    const adapter = createDirectProviderAdapter();
    const isMember = await adapter.isUserInSecurityGroup({
      tenant: 'tenant-113',
      managedTenantId: 'managed-tenant-113',
      userEntraObjectId: 'user-113',
      groupId: 'group-113',
      membershipMode: 'transitive',
    });

    expect(isMember).toBe(true);
    expect(axiosPostMock).toHaveBeenCalledWith(
      'https://graph.microsoft.com/v1.0/users/user-113/checkMemberGroups',
      { groupIds: ['group-113'] },
      expect.objectContaining({
        headers: { Authorization: 'Bearer access-token-customer' },
      })
    );
    expect(refreshEntraDirectAccessTokenForTenantMock).toHaveBeenCalledWith(
      'tenant-113',
      'managed-tenant-113'
    );
  });

  it('reuses a managed-tenant access token across repeated group membership checks', async () => {
    axiosPostMock.mockResolvedValue({
      data: { value: ['group-cache'] },
    });

    const { createDirectProviderAdapter } = await import(
      '@ee/lib/integrations/entra/providers/direct/directProviderAdapter'
    );
    const adapter = createDirectProviderAdapter();

    await Promise.all([
      adapter.isUserInSecurityGroup({
        tenant: 'tenant-cache',
        managedTenantId: 'managed-tenant-cache',
        userEntraObjectId: 'user-one',
        groupId: 'group-cache',
        membershipMode: 'transitive',
      }),
      adapter.isUserInSecurityGroup({
        tenant: 'tenant-cache',
        managedTenantId: 'managed-tenant-cache',
        userEntraObjectId: 'user-two',
        groupId: 'group-cache',
        membershipMode: 'transitive',
      }),
    ]);

    expect(refreshEntraDirectAccessTokenForTenantMock).toHaveBeenCalledTimes(1);
    expect(axiosPostMock).toHaveBeenCalledTimes(2);
    expect(axiosPostMock.mock.calls[1]?.[2]).toEqual(
      expect.objectContaining({
        headers: { Authorization: 'Bearer access-token-customer' },
      })
    );
  });
});
