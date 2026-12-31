import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const findOAuthAccountLinkMock = vi.fn();
const listOAuthAccountLinksForUserMock = vi.fn();
const isAutoLinkEnabledForTenantMock = vi.fn();
const hasVerifiedCanonicalEntraContactLinkMock = vi.fn();
const canUseUnmappedMicrosoftClientPortalContinuityMock = vi.fn();
const upsertOAuthAccountLinkMock = vi.fn();
let includeUnmappedContinuityHelper = true;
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
    ...(includeUnmappedContinuityHelper
      ? {
          canUseUnmappedMicrosoftClientPortalContinuity: (...args: unknown[]) =>
            canUseUnmappedMicrosoftClientPortalContinuityMock(...args),
        }
      : {}),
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
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValue(false);
    includeUnmappedContinuityHelper = true;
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
    const aliceOid = 'a11ce000-1111-4222-8333-444444444444';
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: aliceOid, tid: 'entra-tid-1' });
    findOAuthAccountLinkMock.mockResolvedValueOnce({
      tenant: 'tenant-1',
      user_id: 'portal-user-1',
      provider: 'microsoft',
      provider_account_id: aliceOid,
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
        provider_account_id: aliceOid,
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
        providerAccountId: aliceOid,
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

    // Microsoft: user already linked to a different genuine Microsoft GUID OID -> blocked even with auto-link enabled.
    upsertOAuthAccountLinkMock.mockClear();
    listOAuthAccountLinksForUserMock.mockReset();
    decodeOAuthJwtPayloadMock.mockReturnValue({
      oid: '22222222-2222-4222-8222-222222222222',
      tid: 'entra-tid-1',
    });
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(true);
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'user-1',
        provider: 'microsoft',
        provider_account_id: '11111111-1111-4111-8111-111111111111',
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

  it('CE boundary: default SSO registry hasVerifiedCanonicalEntraContactLink and canUseUnmappedMicrosoftClientPortalContinuity fail closed to false', async () => {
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
    await expect(
      actualRegistry.getSSORegistry().canUseUnmappedMicrosoftClientPortalContinuity({
        tenant: 'tenant-1',
        userId: 'portal-user-1',
      })
    ).resolves.toBe(false);
  });

  it('S9/Option B: allows unbound Microsoft client-portal sign-in for unmapped clients when autoLinkClient is disabled without writing user_auth_accounts', async () => {
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-unmapped', tid: 'entra-tid-ext' });
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(true);

    const result = await invokeSignIn(
      {
        id: 'portal-unmapped-1',
        email: 'unmapped@standalone.test',
        tenant: 'tenant-1',
        user_type: 'client',
        clientId: 'client-unmapped',
        contactId: 'contact-unmapped',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-unmapped-1',
        id_token: 'mock-id-token',
      }
    );

    expect(result).toBe(true);
    expect(canUseUnmappedMicrosoftClientPortalContinuityMock).toHaveBeenCalledWith({
      tenant: 'tenant-1',
      userId: 'portal-unmapped-1',
    });
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9/Option B: fails closed when unmapped-client continuity helper throws, canonical verifier throws, or helper is missing from registry', async () => {
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-err', tid: 'entra-tid-1' });
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockRejectedValueOnce(new Error('db unavailable'));

    const continuityThrowResult = await invokeSignIn(
      {
        id: 'portal-err-1',
        email: 'err@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-err-1',
        id_token: 'mock-id-token',
      }
    );
    expect(continuityThrowResult).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // Canonical link verifier throw must fail closed immediately without falling through to unmapped continuity.
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockClear();
    hasVerifiedCanonicalEntraContactLinkMock.mockRejectedValueOnce(new Error('canonical db error'));
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(true);
    const canonicalThrowResult = await invokeSignIn(
      {
        id: 'portal-err-2',
        email: 'err2@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-err-2',
        id_token: 'mock-id-token',
      }
    );
    expect(canonicalThrowResult).toBe(false);
    expect(canUseUnmappedMicrosoftClientPortalContinuityMock).not.toHaveBeenCalled();
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // Missing/undefined registry helper fails closed.
    includeUnmappedContinuityHelper = false;
    const missingHelperResult = await invokeSignIn(
      {
        id: 'portal-err-3',
        email: 'err3@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-err-3',
        id_token: 'mock-id-token',
      }
    );
    expect(missingHelperResult).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9/Option B: missing oid / providerAccountId allows read-only continuity only for unmapped unlinked non-linking flows and never writes user_auth_accounts', async () => {
    // 1. Unmapped, unlinked, autoLinkClient=false, non-linking, id_token has pairwise sub only (no oid) -> ALLOWED without upsert.
    decodeOAuthJwtPayloadMock.mockReturnValue({ sub: 'pairwise-sub-only', tid: 'entra-tid-ext' });
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(true);

    const unmappedSubOnly = await invokeSignIn(
      {
        id: 'portal-unmapped-no-oid',
        email: 'no-oid@standalone.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-unmapped-no-oid',
        id_token: 'mock-id-token-sub-only',
      }
    );
    expect(unmappedSubOnly).toBe(true);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 2. Unmapped, unlinked, autoLinkClient=false, missing both id_token and providerAccountId -> ALLOWED without upsert.
    decodeOAuthJwtPayloadMock.mockReturnValue(undefined);
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(true);

    const unmappedNoAccountId = await invokeSignIn(
      {
        id: 'portal-unmapped-no-id',
        email: 'no-id@standalone.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
      }
    );
    expect(unmappedNoAccountId).toBe(true);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 3. Explicit signed link flow without oid -> DENIED even if unmapped continuity helper would return true.
    const issuedAt = Date.now();
    const nonce = 'missing-oid-link-nonce';
    const signature = createHmac('sha256', 'unit-test-secret')
      .update(`portal-unmapped-link:${nonce}:${issuedAt}`)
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
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(true);

    const signedLinkMissingOid = await invokeSignIn(
      {
        id: 'portal-unmapped-link',
        email: 'link@standalone.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-unmapped-link',
        id_token: 'mock-id-token-sub-only',
        state: signedState,
      }
    );
    expect(signedLinkMissingOid).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 4. Existing Microsoft user_auth_accounts link with sub-only id_token (no oid) -> DENIED even if continuity helper were mocked true.
    findOAuthAccountLinkMock.mockClear();
    decodeOAuthJwtPayloadMock.mockReturnValue({ sub: 'pairwise-sub-only', tid: 'entra-tid-ext' });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'portal-linked-no-oid',
        provider: 'microsoft',
        provider_account_id: '33333333-3333-4333-8333-333333333333',
      },
    ]);
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(true);

    const linkedMissingOid = await invokeSignIn(
      {
        id: 'portal-linked-no-oid',
        email: 'linked@standalone.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-linked-no-oid',
        id_token: 'mock-id-token-sub-only',
      }
    );
    expect(linkedMissingOid).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
    expect(findOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 5a. No id_token at all with a real existing Microsoft link -> DENIED before extractProviderAccountId (never calls findOAuthAccountLink or upsertOAuthAccountLink).
    findOAuthAccountLinkMock.mockClear();
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockReset();
    decodeOAuthJwtPayloadMock.mockReturnValue(undefined);
    findOAuthAccountLinkMock.mockResolvedValueOnce({
      tenant: 'tenant-1',
      user_id: 'portal-linked-no-id-token',
      provider: 'microsoft',
      provider_account_id: '44444444-4444-4444-8444-444444444444',
    });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'portal-linked-no-id-token',
        provider: 'microsoft',
        provider_account_id: '44444444-4444-4444-8444-444444444444',
      },
    ]);
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(true);

    const linkedNoIdToken = await invokeSignIn(
      {
        id: 'portal-linked-no-id-token',
        email: 'linked-no-id-token@standalone.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-linked-no-id-token',
      }
    );
    expect(linkedNoIdToken).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
    expect(findOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 5b. No id_token at all with a legacy placeholder (provider_account_id === user.id) on a MAPPED client -> DENIED before extractProviderAccountId.
    findOAuthAccountLinkMock.mockClear();
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockReset();
    decodeOAuthJwtPayloadMock.mockReturnValue(undefined);
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'portal-mapped-placeholder-no-id-token',
        provider: 'microsoft',
        provider_account_id: 'PORTAL-MAPPED-PLACEHOLDER-NO-ID-TOKEN',
      },
    ]);
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(false);

    const mappedPlaceholderNoIdToken = await invokeSignIn(
      {
        id: 'portal-mapped-placeholder-no-id-token',
        email: 'mapped-placeholder@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-mapped-placeholder-no-id-token',
      }
    );
    expect(mappedPlaceholderNoIdToken).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
    expect(findOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 5c. No id_token at all with a legacy placeholder (provider_account_id === user.id) on an UNMAPPED client -> ALLOWED read-only without calling findOAuthAccountLink or upsertOAuthAccountLink.
    findOAuthAccountLinkMock.mockClear();
    decodeOAuthJwtPayloadMock.mockReturnValue(undefined);
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'portal-unmapped-placeholder-no-id-token',
        provider: 'microsoft',
        provider_account_id: '  PORTAL-UNMAPPED-PLACEHOLDER-NO-ID-TOKEN  ',
      },
    ]);
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(true);

    const unmappedPlaceholderNoIdToken = await invokeSignIn(
      {
        id: 'portal-unmapped-placeholder-no-id-token',
        email: 'unmapped-placeholder@standalone.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-unmapped-placeholder-no-id-token',
      }
    );
    expect(unmappedPlaceholderNoIdToken).toBe(true);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
    expect(findOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9/legacy-placeholder: treats legacy Microsoft placeholder rows as unlinked across internal auto-link off/on, explicit link, and client Option B flows while blocking real conflicts', async () => {
    // 1. Internal user with legacy placeholder (mixed-case) + auto-link OFF -> succeeds without upsert.
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-internal-real', tid: 'entra-tid-1' });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'internal-legacy-1',
        provider: 'microsoft',
        provider_account_id: 'INTERNAL-LEGACY-1',
      },
    ]);
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(false);

    const internalAutoLinkOff = await invokeSignIn(
      {
        id: 'internal-legacy-1',
        email: 'tech@example.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-legacy-1',
        id_token: 'mock-id-token',
      }
    );
    expect(internalAutoLinkOff).toBe(true);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 2. Internal user with legacy placeholder + auto-link ON -> succeeds and upgrades provider_account_id to real oid.
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'internal-legacy-2',
        provider: 'microsoft',
        provider_account_id: '  Internal-Legacy-2 ',
      },
    ]);
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(true);

    const internalAutoLinkOn = await invokeSignIn(
      {
        id: 'internal-legacy-2',
        email: 'tech2@example.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-legacy-2',
        id_token: 'mock-id-token',
      }
    );
    expect(internalAutoLinkOn).toBe(true);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        userId: 'internal-legacy-2',
        provider: 'microsoft',
        providerAccountId: 'oid-internal-real',
      })
    );

    // 3. Explicit signed link with legacy placeholder (SSO_LINK_STATE_COOKIE) + auto-link OFF -> succeeds and upgrades to real oid.
    upsertOAuthAccountLinkMock.mockClear();
    const issuedAt = Date.now();
    const nonce = 'legacy-relink-nonce';
    const signature = createHmac('sha256', 'unit-test-secret')
      .update(`portal-legacy-relink:${nonce}:${issuedAt}`)
      .digest('hex');
    const encodedCookie = Buffer.from(
      JSON.stringify({
        userId: 'portal-legacy-relink',
        nonce,
        issuedAt,
        signature,
      }),
      'utf8'
    ).toString('base64url');
    cookieGetMock.mockImplementation((name: string) =>
      name === 'sso-link-state' ? { value: encodedCookie } : undefined
    );
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-relinked-real', tid: 'entra-tid-1' });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'portal-legacy-relink',
        provider: 'microsoft',
        provider_account_id: 'PORTAL-LEGACY-RELINK',
      },
    ]);

    const explicitRelink = await invokeSignIn(
      {
        id: 'portal-legacy-relink',
        email: 'relink@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-legacy-relink',
        id_token: 'mock-id-token',
      }
    );
    cookieGetMock.mockReset();
    cookieGetMock.mockReturnValue(undefined);
    expect(explicitRelink).toBe(true);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        userId: 'portal-legacy-relink',
        provider: 'microsoft',
        providerAccountId: 'oid-relinked-real',
        metadata: expect.objectContaining({
          linkMode: 'link',
          linkNonce: nonce,
        }),
      })
    );

    // 4. Mapped-client portal user with legacy placeholder (auto-link OFF, no canonical link, no explicit link) -> refused fail-closed, no upsert.
    upsertOAuthAccountLinkMock.mockClear();
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-mapped-client', tid: 'entra-tid-1' });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'portal-mapped-legacy',
        provider: 'microsoft',
        provider_account_id: 'portal-mapped-legacy',
      },
    ]);
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(false);
    hasVerifiedCanonicalEntraContactLinkMock.mockResolvedValueOnce(false);
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(false);

    const mappedLegacyRefused = await invokeSignIn(
      {
        id: 'portal-mapped-legacy',
        email: 'mapped-legacy@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-mapped-legacy',
        id_token: 'mock-id-token',
      }
    );
    expect(mappedLegacyRefused).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 5. Unmapped-client portal user with legacy placeholder + oid (Option B, auto-link OFF) -> continues read-only without upsert.
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-unmapped-client', tid: 'entra-tid-ext' });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'portal-unmapped-legacy',
        provider: 'microsoft',
        provider_account_id: 'PORTAL-UNMAPPED-LEGACY',
      },
    ]);
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(false);
    hasVerifiedCanonicalEntraContactLinkMock.mockResolvedValueOnce(false);
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(true);

    const unmappedLegacyWithOid = await invokeSignIn(
      {
        id: 'portal-unmapped-legacy',
        email: 'unmapped-legacy@standalone.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-unmapped-legacy',
        id_token: 'mock-id-token',
      }
    );
    expect(unmappedLegacyWithOid).toBe(true);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 6. Presenting oid already linked to another user -> still refused even when current user holds a legacy placeholder.
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: 'oid-belongs-to-other', tid: 'entra-tid-1' });
    findOAuthAccountLinkMock.mockResolvedValueOnce({
      tenant: 'tenant-1',
      user_id: 'other-user-id',
      provider: 'microsoft',
      provider_account_id: 'oid-belongs-to-other',
    });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'internal-legacy-3',
        provider: 'microsoft',
        provider_account_id: 'internal-legacy-3',
      },
    ]);

    const reverseConflict = await invokeSignIn(
      {
        id: 'internal-legacy-3',
        email: 'tech3@example.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-legacy-3',
        id_token: 'mock-id-token',
      }
    );
    expect(reverseConflict).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9/raw-placeholder-match: does not authorize a callback write when an internal Microsoft callback lacks oid and matches a same-user placeholder row, while still blocking other-owner conflicts', async () => {
    // 1. Pairwise `sub` fallback matching the user's own stored placeholder row (auto-link OFF, no explicit link) -> succeeds with 0 writes.
    decodeOAuthJwtPayloadMock.mockReturnValue({
      sub: 'pairwise-sub-internal-1',
      tid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    });
    findOAuthAccountLinkMock.mockResolvedValueOnce({
      tenant: 'tenant-1',
      user_id: 'internal-sub-placeholder',
      provider: 'microsoft',
      provider_account_id: 'pairwise-sub-internal-1',
    });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'internal-sub-placeholder',
        provider: 'microsoft',
        provider_account_id: 'pairwise-sub-internal-1',
      },
    ]);
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(false);

    const sameUserSubFallback = await invokeSignIn(
      {
        id: 'internal-sub-placeholder',
        email: 'sub-user@contoso.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-sub-placeholder',
        id_token: 'mock-id-token-sub-only',
      }
    );
    expect(sameUserSubFallback).toBe(true);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 2. NextAuth `account.providerAccountId` (`user.id`) fallback matching the user's own stored legacy placeholder row (auto-link OFF) -> succeeds with 0 writes.
    decodeOAuthJwtPayloadMock.mockReturnValue(undefined);
    findOAuthAccountLinkMock.mockResolvedValueOnce({
      tenant: 'tenant-1',
      user_id: 'internal-userid-placeholder',
      provider: 'microsoft',
      provider_account_id: 'internal-userid-placeholder',
    });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'internal-userid-placeholder',
        provider: 'microsoft',
        provider_account_id: 'internal-userid-placeholder',
      },
    ]);
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(false);

    const sameUserIdFallback = await invokeSignIn(
      {
        id: 'internal-userid-placeholder',
        email: 'legacy-user@contoso.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-userid-placeholder',
      }
    );
    expect(sameUserIdFallback).toBe(true);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 3. Same non-OID identifier owned by a DIFFERENT user -> still rejected (`false`) with 0 writes.
    decodeOAuthJwtPayloadMock.mockReturnValue({
      sub: 'pairwise-sub-internal-1',
      tid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    });
    findOAuthAccountLinkMock.mockResolvedValueOnce({
      tenant: 'tenant-1',
      user_id: 'different-internal-owner',
      provider: 'microsoft',
      provider_account_id: 'pairwise-sub-internal-1',
    });

    const otherOwnerSubConflict = await invokeSignIn(
      {
        id: 'internal-sub-placeholder',
        email: 'sub-user@contoso.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-sub-placeholder',
        id_token: 'mock-id-token-sub-only',
      }
    );
    expect(otherOwnerSubConflict).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9/bulk-sso-placeholder: allows internal user with bulk-SSO email placeholder to sign in when auto-link is off without mutating the row', async () => {
    decodeOAuthJwtPayloadMock.mockReturnValue({
      oid: '11111111-2222-4333-8444-555555555555',
      tid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'internal-bulk-alice',
        provider: 'microsoft',
        provider_account_id: 'alice@contoso.com',
      },
    ]);
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(false);

    const result = await invokeSignIn(
      {
        id: 'internal-bulk-alice',
        email: 'alice@contoso.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-bulk-alice',
        id_token: 'mock-id-token',
      }
    );

    expect(result).toBe(true);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });

  it('S9/bulk-sso-placeholder: upgrades email placeholder in place when auto-link is on or explicit signed re-link runs, preserves Option B fail-closed for mapped clients, and still blocks genuine GUID and reverse conflicts', async () => {
    const presentingOid = '11111111-2222-4333-8444-555555555555';
    const otherGenuineOid = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const takenOid = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const entraTid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    // 1. Internal user with email placeholder + auto-link ON -> succeeds and upgrades provider_account_id in place to presenting GUID oid.
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: presentingOid, tid: entraTid });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'internal-bulk-autolink',
        provider: 'microsoft',
        provider_account_id: 'alice@contoso.com',
      },
    ]);
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(true);

    const internalAutoLinkOn = await invokeSignIn(
      {
        id: 'internal-bulk-autolink',
        email: 'alice@contoso.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-bulk-autolink',
        id_token: 'mock-id-token',
      }
    );
    expect(internalAutoLinkOn).toBe(true);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        userId: 'internal-bulk-autolink',
        provider: 'microsoft',
        providerAccountId: presentingOid,
      })
    );

    // 2. Explicit signed re-link on an account with an email placeholder (auto-link OFF) -> upgrades in place to presenting GUID oid.
    upsertOAuthAccountLinkMock.mockClear();
    const issuedAt = Date.now();
    const nonce = 'bulk-email-relink-nonce';
    const signature = createHmac('sha256', 'unit-test-secret')
      .update(`internal-bulk-relink:${nonce}:${issuedAt}`)
      .digest('hex');
    const encodedCookie = Buffer.from(
      JSON.stringify({
        userId: 'internal-bulk-relink',
        nonce,
        issuedAt,
        signature,
      }),
      'utf8'
    ).toString('base64url');
    cookieGetMock.mockImplementation((name: string) =>
      name === 'sso-link-state' ? { value: encodedCookie } : undefined
    );
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'internal-bulk-relink',
        provider: 'microsoft',
        provider_account_id: 'alice@contoso.com',
      },
    ]);

    const explicitRelink = await invokeSignIn(
      {
        id: 'internal-bulk-relink',
        email: 'alice@contoso.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-bulk-relink',
        id_token: 'mock-id-token',
      }
    );
    cookieGetMock.mockReset();
    cookieGetMock.mockReturnValue(undefined);
    expect(explicitRelink).toBe(true);
    expect(upsertOAuthAccountLinkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        userId: 'internal-bulk-relink',
        provider: 'microsoft',
        providerAccountId: presentingOid,
        metadata: expect.objectContaining({
          linkMode: 'link',
          linkNonce: nonce,
        }),
      })
    );

    // 3. Stored email placeholder belonging to a different email than the presenting account:
    //    - internal + auto-link OFF -> succeeds without mutating row (matches origin/main);
    //    - presenting oid already owned by another user -> still refused.
    upsertOAuthAccountLinkMock.mockClear();
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'internal-mismatched-email',
        provider: 'microsoft',
        provider_account_id: 'old-alias@contoso.com',
      },
    ]);
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(false);

    const mismatchedEmailInternal = await invokeSignIn(
      {
        id: 'internal-mismatched-email',
        email: 'alice@contoso.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-mismatched-email',
        id_token: 'mock-id-token',
      }
    );
    expect(mismatchedEmailInternal).toBe(true);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: takenOid, tid: entraTid });
    findOAuthAccountLinkMock.mockResolvedValueOnce({
      tenant: 'tenant-1',
      user_id: 'another-owner-user',
      provider: 'microsoft',
      provider_account_id: takenOid,
    });

    const mismatchedEmailReverseConflict = await invokeSignIn(
      {
        id: 'internal-mismatched-email',
        email: 'alice@contoso.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-mismatched-email',
        id_token: 'mock-id-token',
      }
    );
    expect(mismatchedEmailReverseConflict).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 4. Mapped-client portal user with email placeholder (auto-link OFF, no canonical link, no explicit link) -> refused (Option B preserved).
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: presentingOid, tid: entraTid });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'portal-mapped-email-placeholder',
        provider: 'microsoft',
        provider_account_id: 'client@alpha.test',
      },
    ]);
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(false);
    hasVerifiedCanonicalEntraContactLinkMock.mockResolvedValueOnce(false);
    canUseUnmappedMicrosoftClientPortalContinuityMock.mockResolvedValueOnce(false);

    const mappedClientRefused = await invokeSignIn(
      {
        id: 'portal-mapped-email-placeholder',
        email: 'client@alpha.test',
        tenant: 'tenant-1',
        user_type: 'client',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'portal-mapped-email-placeholder',
        id_token: 'mock-id-token',
      }
    );
    expect(mappedClientRefused).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();

    // 5. Internal user with a genuine different GUID oid -> still refused even when auto-link is ON.
    decodeOAuthJwtPayloadMock.mockReturnValue({ oid: presentingOid, tid: entraTid });
    listOAuthAccountLinksForUserMock.mockResolvedValueOnce([
      {
        tenant: 'tenant-1',
        user_id: 'internal-genuine-guid',
        provider: 'microsoft',
        provider_account_id: otherGenuineOid,
      },
    ]);
    isAutoLinkEnabledForTenantMock.mockResolvedValueOnce(true);

    const internalGenuineConflict = await invokeSignIn(
      {
        id: 'internal-genuine-guid',
        email: 'alice@contoso.com',
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      {
        provider: 'azure-ad',
        providerAccountId: 'internal-genuine-guid',
        id_token: 'mock-id-token',
      }
    );
    expect(internalGenuineConflict).toBe(false);
    expect(upsertOAuthAccountLinkMock).not.toHaveBeenCalled();
  });
});
