import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const findOAuthAccountLinkMock = vi.fn();
const listOAuthAccountLinksForUserMock = vi.fn();
const isAutoLinkEnabledForTenantMock = vi.fn();
const hasVerifiedCanonicalEntraContactLinkMock = vi.fn();
const upsertOAuthAccountLinkMock = vi.fn();
const decodeOAuthJwtPayloadMock = vi.fn();
const applyOAuthAccountHintsMock = vi.fn(async (user: unknown) => user);
const cookieGetMock = vi.fn();
const cookieSetMock = vi.fn();
const cookieDeleteMock = vi.fn();

vi.mock('next-auth/providers/credentials', () => ({ default: (config: unknown) => config }));
vi.mock('next-auth/providers/keycloak', () => ({ default: (config: unknown) => config }));
vi.mock('next-auth/providers/google', () => ({ default: (config: unknown) => config }));
vi.mock('next-auth/providers/azure-ad', () => ({ default: (config: unknown) => config }));

vi.mock('./session', () => ({
  getNextAuthSecret: async () => 'unit-test-secret',
  getNextAuthSecretSync: () => 'unit-test-secret',
  getSessionCookieConfig: () => ({ name: 'authjs.session-token', options: {} }),
  getSessionMaxAge: () => 60 * 60,
  isSecureCookieEnvironment: () => false,
  withDevPortSuffix: (value: string) => value,
}));

vi.mock('./PortalDomainSessionToken', () => ({ issuePortalDomainOtt: vi.fn() }));

vi.mock('@alga-psa/validation', () => ({
  buildTenantPortalSlug: () => 'tenant-slug',
  isValidTenantSlug: () => true,
}));

vi.mock('@alga-psa/core/features', () => ({ isEnterprise: true }));

vi.mock('./sso/registry', () => ({
  getSSORegistry: () => ({
    applyOAuthAccountHints: (...args: unknown[]) => applyOAuthAccountHintsMock(...args),
    mapOAuthProfileToExtendedUser: vi.fn(),
    decodeOAuthJwtPayload: (...args: unknown[]) => decodeOAuthJwtPayloadMock(...args),
    findOAuthAccountLink: (...args: unknown[]) => findOAuthAccountLinkMock(...args),
    listOAuthAccountLinksForUser: (...args: unknown[]) => listOAuthAccountLinksForUserMock(...args),
    isAutoLinkEnabledForTenant: (...args: unknown[]) => isAutoLinkEnabledForTenantMock(...args),
    hasVerifiedCanonicalEntraContactLink: (...args: unknown[]) =>
      hasVerifiedCanonicalEntraContactLinkMock(...args),
    upsertOAuthAccountLink: (...args: unknown[]) => upsertOAuthAccountLinkMock(...args),
  }),
  registerSSOProvider: vi.fn(),
}));

vi.mock('./sso/enterpriseRegistryEntry', () => ({
  loadEnterpriseSsoProviderRegistryImpl: async () => null,
}));

vi.mock('./sso/ceOAuthProfileMapper', () => ({
  mapCeOAuthProfileToExtendedUser: vi.fn(),
}));

vi.mock('next/headers.js', () => ({
  cookies: async () => ({
    get: (...args: unknown[]) => cookieGetMock(...args),
    set: (...args: unknown[]) => cookieSetMock(...args),
    delete: (...args: unknown[]) => cookieDeleteMock(...args),
  }),
}));

vi.mock('./sso/mspSsoResolution', () => ({
  MSP_SSO_DISCOVERY_TTL_SECONDS: 300,
  MSP_SSO_GENERIC_FAILURE_MESSAGE: 'generic failure',
  MSP_SSO_RESOLUTION_COOKIE: 'msp_sso_resolution',
  MSP_SSO_RESOLUTION_TTL_SECONDS: 300,
  getMspSsoSigningSecret: async () => 'unit-test-secret',
  hasAppFallbackProviderCredentials: vi.fn(async () => false),
  hasTenantProviderCredentials: vi.fn(async () => false),
  isValidClientPortalResolverCallbackUrl: vi.fn(() => true),
  normalizeResolverEmail: (value: string) => value.trim().toLowerCase(),
  parseAndVerifyMspSsoResolutionCookie: vi.fn(() => null),
  parseResolverProvider: vi.fn((value: string) => value),
}));

vi.mock('./sso/clientPortalSsoResolution', () => ({
  CLIENT_PORTAL_SSO_DISCOVERY_COOKIE: 'client_portal_sso_discovery',
  CLIENT_PORTAL_SSO_RESOLUTION_COOKIE: 'client_portal_sso_resolution',
  parseAndVerifyClientPortalSsoResolutionCookie: vi.fn(() => null),
}));

vi.mock('@alga-psa/db/models/UserSession', () => ({
  UserSession: {
    create: vi.fn(async () => 'session-1'),
    enforceMaxSessions: vi.fn(async () => undefined),
    updateLocation: vi.fn(async () => undefined),
  },
}));

vi.mock('./assertInteractiveUser', () => ({ assertInteractiveUser: vi.fn(async () => true) }));
vi.mock('./ipAddress', () => ({ getClientIp: vi.fn() }));
vi.mock('./deviceFingerprint', () => ({
  generateDeviceFingerprint: vi.fn(),
  getDeviceInfo: vi.fn(),
}));
vi.mock('./geolocation', () => ({ getLocationFromIp: vi.fn() }));
vi.mock('@alga-psa/db', () => ({ getConnection: vi.fn(), tenantDb: vi.fn() }));
vi.mock('./PortalDomainModel', () => ({
  getPortalDomain: vi.fn(async () => null),
  getPortalDomainByHostname: vi.fn(async () => null),
}));
vi.mock('@alga-psa/db/models/user', () => ({
  default: { updateLastLogin: vi.fn(async () => undefined) },
}));

const { getAuthOptions } = await import('./nextAuthOptions');

async function invokeSignIn(user: Record<string, unknown>, account: Record<string, unknown>) {
  const options = await getAuthOptions();
  const callback = options.callbacks?.signIn;
  if (!callback) {
    throw new Error('Expected signIn callback to be defined');
  }

  return callback({
    user: user as any,
    account: account as any,
    credentials: undefined,
    profile: undefined,
  } as any);
}

describe('NextAuth S9 Microsoft client-portal OAuth linking guards and scope', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    applyOAuthAccountHintsMock.mockImplementation(async (user: unknown) => user);
    decodeOAuthJwtPayloadMock.mockReturnValue(undefined);
    findOAuthAccountLinkMock.mockResolvedValue(undefined);
    listOAuthAccountLinksForUserMock.mockResolvedValue([]);
    isAutoLinkEnabledForTenantMock.mockResolvedValue(false);
    hasVerifiedCanonicalEntraContactLinkMock.mockResolvedValue(false);
    upsertOAuthAccountLinkMock.mockResolvedValue(undefined);
    cookieGetMock.mockReturnValue(undefined);
  });

  it('S9/SECURITY: denies unbound Microsoft client-portal sign-in when client auto-linking is disabled', async () => {
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-unbound', tid: 'entra-tid-1' });

    const result = await invokeSignIn(
      {
        id: 'portal-user-1',
        email: 'alice@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
        clientId: 'client-a',
        contactId: 'contact-a',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-user-1',
        id_token: 'mock-id-token',
      }
    );

    expect(result).toBe(false);
    expect(isAutoLinkEnabledForTenantMock).toHaveBeenCalledWith('tenant-1', 'client');
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9/SECURITY: fails closed when Microsoft client-portal callback is missing providerAccountId', async () => {
    const result = await invokeSignIn(
      {
        id: 'portal-user-1',
        email: 'alice@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
      }
    );

    expect(result).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9: allows Microsoft client-portal sign-in when auto-linking is enabled and upserts the link', async () => {
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-autolink', tid: 'entra-tid-1' });
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(true);

    const result = await invokeSignIn(
      {
        id: 'portal-user-1',
        email: 'alice@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-user-1',
        id_token: 'mock-id-token',
      }
    );

    expect(result).toBe(true);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        userId: 'portal-user-1',
        provider: 'microsoft',
        providerAccountId: 'oid-autolink',
      })
    );
  });

  it('S9: preserves existing OAuth ownership metadata (clientId, mappingId, etc.) on subsequent Microsoft sign-in', async () => {
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-alice', tid: 'entra-tid-1' });
    findOAuthAccountLinkMock.mockResolvedValueOnce({
      tenant: 'tenant-1',
      user_id: 'portal-user-1',
      provider: 'microsoft',
      provider_account_id: 'oid-alice',
      provider_email: 'alice@alpha.test',
      metadata: {
        source: 'entra_sync',
        clientId: 'client-alpha',
        mappingId: 'mapping-alpha',
        managedTenantId: 'managed-1',
        entraTenantId: 'entra-tid-1',
        entitlementGroupId: 'grp-alpha',
        entitlementMembershipMode: 'direct',
      },
    });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'portal-user-1',
        provider: 'microsoft',
        provider_account_id: 'oid-alice',
      },
    ]);

    const result = await invokeSignIn(
      {
        id: 'portal-user-1',
        email: 'alice@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
        clientId: 'client-alpha',
        contactId: 'contact-alpha',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-user-1',
        id_token: 'mock-id-token',
      }
    );

    expect(result).toBe(true);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        userId: 'portal-user-1',
        provider: 'microsoft',
        providerAccountId: 'oid-alice',
        metadata: expect.objectContaining({
          source: 'entra_sync',
          clientId: 'client-alpha',
          mappingId: 'mapping-alpha',
          managedTenantId: 'managed-1',
          entraTenantId: 'entra-tid-1',
          entitlementGroupId: 'grp-alpha',
          entitlementMembershipMode: 'direct',
          linkMode: 'login',
        }),
      })
    );
  });

  it('S9/scope: leaves Google link updates unaffected by Microsoft-only forward guard while blocking Microsoft forward conflicts', async () => {
    // Google: user already has a different Google link, auto-linking enabled -> allowed, listOAuthAccountLinksForUser not invoked.
    decodeOAuthJwtPayloadMock.mockReturnValue({ sub: 'google-sub-new' });
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(true);
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'user-1',
        provider: 'google',
        provider_account_id: 'google-sub-old',
      },
    ]);

    const googleResult = await invokeSignIn(
      {
        id: 'user-1',
        email: 'user@example.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'google',
        providerAccountId: 'user-1',
        id_token: 'mock-google-id-token',
      }
    );

    expect(googleResult).toBe(true);
    expect(listOAuthAccountLinksForUserMock).not.toHaveBeenCalled();
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'google',
        providerAccountId: 'google-sub-new',
      })
    );

    // Microsoft: user already linked to a different Microsoft OID -> blocked.
    upsertOAuthAccountLinkMock.mockClear();
    listOAuthAccountLinksForUserMock.mockReset();
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-different', tid: 'entra-tid-1' });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'user-1',
        provider: 'microsoft',
        provider_account_id: 'oid-original',
      },
    ]);

    const microsoftConflict = await invokeSignIn(
      {
        id: 'user-1',
        email: 'user@example.com',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'user-1',
        id_token: 'mock-ms-id-token',
      }
    );

    expect(microsoftConflict).toBe(false);
    expect(listOAuthAccountLinksForUserMock).toHaveBeenCalledWith('tenant-1', 'user-1');
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9: accepts canonical active entra_contact_links with autoLinkClient disabled without silently creating an OAuth link', async () => {
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-canonical', tid: 'entra-tid-1' });
    hasVerifiedCanonicalEntraContactLinkMock.mockResolvedValueOnce(true);

    const result = await invokeSignIn(
      {
        id: 'portal-user-canonical',
        email: 'canonical@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
        clientId: 'client-alpha',
        contactId: 'contact-alpha',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-user-canonical',
        id_token: 'mock-id-token',
      }
    );

    expect(result).toBe(true);
    expect(hasVerifiedCanonicalEntraContactLinkMock).toHaveBeenCalledWith({
      tenant: 'tenant-1',
      userId: 'portal-user-canonical',
      microsoftObjectId: 'oid-canonical',
      microsoftTenantId: 'entra-tid-1',
    });
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9: allows unbound Microsoft client-portal user when explicit signed link authorization is present even with autoLinkClient disabled', async () => {
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-signed-link', tid: 'entra-tid-1' });
    const issuedAt = Date.now();
    const nonce = 'signed-nonce-123';
    const signature = createHmac('sha256', 'unit-test-secret')
      .update(`portal-user-signed:${nonce}:${issuedAt}`)
      .digest('hex');

    const signedState = Buffer.from(
      JSON.stringify({
        mode: 'link',
        nonce,
        nonceIssuedAt: issuedAt,
        nonceSignature: signature,
      }),
      'utf8'
    ).toString('base64url');

    const result = await invokeSignIn(
      {
        id: 'portal-user-signed',
        email: 'signed@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
        clientId: 'client-alpha',
        contactId: 'contact-alpha',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-user-signed',
        id_token: 'mock-id-token',
        state: signedState,
      }
    );

    expect(result).toBe(true);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        userId: 'portal-user-signed',
        provider: 'microsoft',
        providerAccountId: 'oid-signed-link',
        metadata: expect.objectContaining({
          linkMode: 'link',
          linkNonce: nonce,
        }),
      })
    );
  });

  it('S9/SECURITY: fails closed when autoLinkClient is enabled and writing the first Microsoft OAuth link throws a non-conflict error', async () => {
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-db-failure', tid: 'entra-tid-1' });
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(true);
    upsertOAuthAccountLinkMock.mockRejectedValueOnce(new Error('transient postgres write error'));

    const result = await invokeSignIn(
      {
        id: 'portal-user-first-link',
        email: 'first-link@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-user-first-link',
        id_token: 'mock-id-token',
      }
    );

    expect(result).toBe(false);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledTimes(1);
  });

  it('S9/SECURITY: fails closed when Microsoft client-portal id_token is missing oid even when sub and providerAccountId are present', async () => {
    decodeOAuthJwtPayloadMock.mockReturnValue({ sub: 'pairwise-sub-only', tid: 'entra-tid-1' });
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(true);

    const result = await invokeSignIn(
      {
        id: 'portal-user-no-oid',
        email: 'no-oid@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-user-no-oid',
        id_token: 'mock-id-token-without-oid',
      }
    );

    expect(result).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('CE boundary: default SSO registry hasVerifiedCanonicalEntraContactLink fails closed to false', async () => {
    const actualRegistry = await vi.importActual<typeof import('./sso/registry')>('./sso/registry');
    actualRegistry.resetSSORegistry();
    await expect(
      actualRegistry.getSSORegistry().hasVerifiedCanonicalEntraContactLink({
        tenant: 'tenant-1',
        userId: 'portal-user-1',
        microsoftObjectId: 'oid-1',
        microsoftTenantId: 'tid-1',
      })
    ).resolves.toBe(false);
  });
});
