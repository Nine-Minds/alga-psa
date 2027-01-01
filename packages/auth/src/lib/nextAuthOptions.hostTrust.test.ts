import { beforeEach, describe, expect, it, vi } from 'vitest';

const cookieGetMock = vi.fn();
const cookieSetMock = vi.fn();
const cookieDeleteMock = vi.fn();
const applyOAuthAccountHintsMock = vi.fn(async (user: unknown) => user);
const updateLastLoginMock = vi.fn(async () => undefined);
const userSessionCreateMock = vi.fn(async () => 'session-1');
const parseClientPortalResolutionMock = vi.fn((..._args: unknown[]): unknown => null);
const CLIENT_PORTAL_RESOLUTION_COOKIE_NAME = 'client_portal_sso_resolution';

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
    decodeOAuthJwtPayload: vi.fn(() => null),
    findOAuthAccountLink: vi.fn(async () => undefined),
    isAutoLinkEnabledForTenant: vi.fn(async () => false),
    upsertOAuthAccountLink: vi.fn(),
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

vi.mock('@alga-psa/db/models/UserSession', () => ({
  UserSession: {
    create: (...args: unknown[]) => userSessionCreateMock(...args),
    enforceMaxSessions: vi.fn(async () => undefined),
    updateLocation: vi.fn(async () => undefined),
  },
}));

vi.mock('./sso/clientPortalSsoResolution', () => ({
  CLIENT_PORTAL_SSO_DISCOVERY_COOKIE: 'client_portal_sso_discovery',
  CLIENT_PORTAL_SSO_RESOLUTION_COOKIE: CLIENT_PORTAL_RESOLUTION_COOKIE_NAME,
  parseAndVerifyClientPortalSsoResolutionCookie: (...args: unknown[]) =>
    parseClientPortalResolutionMock(...args),
}));

// signIn re-reads the user's stored type; these tests exercise cookie/redirect behaviour only.
vi.mock('./assertInteractiveUser', () => ({ assertInteractiveUser: vi.fn(async () => true) }));
vi.mock('./ipAddress', () => ({ getClientIp: vi.fn() }));
vi.mock('./deviceFingerprint', () => ({
  generateDeviceFingerprint: vi.fn(),
  getDeviceInfo: vi.fn(),
}));
vi.mock('./geolocation', () => ({ getLocationFromIp: vi.fn() }));
vi.mock('@alga-psa/db', () => ({ getConnection: vi.fn(), tenantDb: vi.fn() }));
const rows = vi.hoisted(() => ({
  byDomain: {} as Record<string, any>,
  byCanonical: {} as Record<string, any>,
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({}) }));
vi.mock('./PortalDomainModel', () => ({
  getPortalDomain: vi.fn(),
  getPortalDomainByHostname: async (_k: unknown, host: string) => rows.byDomain[host] ?? null,
  getActivePortalDomainByCanonicalHost: async (_k: unknown, host: string) => rows.byCanonical[host] ?? null,
}));
vi.mock('@alga-psa/db/models/user', () => ({
  default: { updateLastLogin: (...args: unknown[]) => updateLastLoginMock(...args) },
}));

const { getAuthOptions, isKnownClientPortalHandoffRedirect } = await import('./nextAuthOptions');
const { resolveCustomAuthHost, clearCustomAuthHostCache } = await import('../nextauth/customHostAuth');

const BASE = 'https://algapsa.com';
const ACME = { tenant: 'tenant-acme', domain: 'portal.acme.test', status: 'active', surface: 'both' };

beforeEach(() => {
  vi.stubEnv('NEXTAUTH_URL', BASE);
  rows.byDomain = { 'portal.acme.test': ACME };
  rows.byCanonical = {
    'acme.portal.algapsa.com': { ...ACME, domain: 'portal.acme.test' },
    'acme.portal.9minds.ai': { ...ACME, domain: 'portal.acme.test' },
  };
  clearCustomAuthHostCache();
});

describe('handoff redirect allowlist', () => {
  const handoff = (host: string) => `https://${host}/auth/client-portal/handoff?ott=x`;

  it.each(['portal.acme.test', 'acme.portal.algapsa.com', 'acme.portal.9minds.ai'])('accepts %s', async (host) => {
    await expect(isKnownClientPortalHandoffRedirect(handoff(host), BASE)).resolves.toBe(true);
  });

  it.each([
    'acme.portal.9minds.ai.evil.com',
    'acme.portal.algapsa.com.evil.net',
    'evil.portal.algapsa.com',
    'www.portal.acme.test',
    'portal.acme.test.evil.com',
  ])('rejects %s', async (host) => {
    await expect(isKnownClientPortalHandoffRedirect(handoff(host), BASE)).resolves.toBe(false);
  });
});

describe('non-web destinations', () => {
  it('are refused even on a registered host', async () => {
    const url = 'custom://portal.acme.test/auth/client-portal/handoff?ott=x';
    await expect(isKnownClientPortalHandoffRedirect(url, BASE)).resolves.toBe(false);

    const { callbacks } = (await getAuthOptions()) as any;
    await expect(callbacks.redirect({ url, baseUrl: BASE })).resolves.toBe(`${BASE}/`);
  });
});

describe('custom auth host trust', () => {
  const requestFor = (host: string) =>
    new Request(`https://${host}/api/auth/session`, { headers: { host } });

  it('trusts a registered domain', async () => {
    await expect(resolveCustomAuthHost(requestFor('portal.acme.test'))).resolves.toMatchObject({
      tenant: 'tenant-acme',
    });
  });

  it.each(['www.portal.acme.test', 'acme.portal.9minds.ai.evil.com', 'acme.portal.algapsa.com.evil.net'])(
    'does not trust %s',
    async (host) => {
      await expect(resolveCustomAuthHost(requestFor(host))).resolves.toBeNull();
    }
  );

  it('agrees with the middleware surface lookup: a canonical host is not a custom auth host', async () => {
    // hostSurface -> /api/portal-domain/surface matches `domain` only.
    await expect(resolveCustomAuthHost(requestFor('acme.portal.algapsa.com'))).resolves.toBeNull();
  });
});
