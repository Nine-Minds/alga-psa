import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

(globalThis as unknown as { React?: typeof React }).React = React;

const redirectMock = vi.fn();
const getSessionMock = vi.fn();
const isRevokedMock = vi.fn();
const handoffMock = vi.fn();
const getTenantBrandingByDomainMock = vi.fn();
const getTenantLocaleByDomainMock = vi.fn();
const getTenantSlugByDomainMock = vi.fn();
const getTenantBrandingBySlugMock = vi.fn();
const getTenantLocaleBySlugMock = vi.fn();
const recordPortalDomainSeenMock = vi.fn();

const ClientPortalSignInMock = () => null;
const ClientPortalSsoFailureNoticeMock = () => null;
const ClientPortalTenantDiscoveryMock = () => null;
const PortalSwitchPromptMock = () => null;
const I18nWrapperMock = ({ children }: { children?: React.ReactNode }) => children ?? null;

const inner = (result: unknown) => (result as any)?.props?.children;

const requestLinksActionMock = vi.hoisted(() => vi.fn());
vi.mock('@/app/actions/tenantDiscoveryActions', () => ({
  requestMspSignInLinksAction: requestLinksActionMock,
  requestClientPortalLoginLinksAction: requestLinksActionMock,
}));

vi.mock('next/navigation', () => ({
  redirect: redirectMock,
}));

vi.mock('@alga-psa/auth', () => ({
  getSession: getSessionMock,
}));

vi.mock('@alga-psa/auth/nextAuthOptions', () => ({
  createClientPortalSessionHandoff: handoffMock,
}));

vi.mock('@alga-psa/db/models/UserSession', () => ({
  UserSession: {
    isRevoked: (...args: unknown[]) => isRevokedMock(...args),
  },
}));

vi.mock('@alga-psa/tenancy/actions', () => ({
  getTenantBrandingByDomain: getTenantBrandingByDomainMock,
  getTenantLocaleByDomain: getTenantLocaleByDomainMock,
  getTenantSlugByDomain: getTenantSlugByDomainMock,
  getTenantBrandingBySlug: getTenantBrandingBySlugMock,
  getTenantLocaleBySlug: getTenantLocaleBySlugMock,
}));

vi.mock('@alga-psa/tenancy/components', () => ({
  I18nWrapper: I18nWrapperMock,
}));

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerLocale: async () => 'en',
  getServerTranslation: async () => ({
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key,
  }),
}));

vi.mock('@alga-psa/auth/client', () => ({
  ClientPortalSignIn: ClientPortalSignInMock,
  ClientPortalSsoFailureNotice: ClientPortalSsoFailureNoticeMock,
  PortalSwitchPrompt: PortalSwitchPromptMock,
}));

vi.mock('@alga-psa/client-portal/components', () => ({
  ClientPortalTenantDiscovery: ClientPortalTenantDiscoveryMock,
}));

vi.mock('@/lib/portal-domains/portalDomainSeen', () => ({
  recordPortalDomainSeen: recordPortalDomainSeenMock,
}));

// The visited host, and the custom domains registered to a tenant.
vi.mock('next/headers.js', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers({ host: 'algapsa.com' }),
}));
vi.mock('@alga-psa/auth/lib/portalDomainTenant', () => ({
  resolveActivePortalDomain: async (host: string, accept: (record: { tenant: string }) => boolean) => {
    const record = { tenant: 'tenant-1' };
    return host === 'support.acme.test' && accept(record) ? record : null;
  },
}));

const { default: ClientPortalSignInPage } = await import('server/src/app/auth/client-portal/signin/page');

describe('ClientPortalSignInPage', () => {
  const originalNextAuthUrl = process.env.NEXTAUTH_URL;

  beforeEach(() => {
    vi.clearAllMocks();
    redirectMock.mockReset();
    getSessionMock.mockReset();
    isRevokedMock.mockReset();
    handoffMock.mockReset().mockResolvedValue(null);
    getTenantBrandingByDomainMock.mockReset();
    getTenantLocaleByDomainMock.mockReset();
    getTenantSlugByDomainMock.mockReset();
    getTenantBrandingBySlugMock.mockReset();
    getTenantLocaleBySlugMock.mockReset();
    recordPortalDomainSeenMock.mockReset();

    if (typeof originalNextAuthUrl === 'undefined') {
      delete process.env.NEXTAUTH_URL;
    } else {
      process.env.NEXTAUTH_URL = originalNextAuthUrl;
    }

    getTenantBrandingByDomainMock.mockResolvedValue(null);
    getTenantLocaleByDomainMock.mockResolvedValue('es');
    getTenantSlugByDomainMock.mockResolvedValue('abc123def456');
    getTenantBrandingBySlugMock.mockResolvedValue(null);
    getTenantLocaleBySlugMock.mockResolvedValue('en');
  });

  afterEach(() => {
    if (typeof originalNextAuthUrl === 'undefined') {
      delete process.env.NEXTAUTH_URL;
    } else {
      process.env.NEXTAUTH_URL = originalNextAuthUrl;
    }
  });

  it('renders tenant discovery inside the i18n provider when no tenant hint is present', async () => {
    getSessionMock.mockResolvedValue(null);

    const result = await ClientPortalSignInPage({ searchParams: Promise.resolve({}) });

    expect(redirectMock).not.toHaveBeenCalled();
    // Discovery has no tenant to resolve a locale from, so it must still be
    // wrapped: unwrapped it renders English whatever the visitor's locale is.
    expect((result as any)?.type).toBe(I18nWrapperMock);
    expect(inner(result)?.type).toBe(ClientPortalTenantDiscoveryMock);
    expect(inner(result)?.props.requestLoginLinks).toBe(requestLinksActionMock);
    // An SSO mapping failure can redirect here with no tenant; discovery shows
    // no error of its own, so the notice has to travel with it.
    expect(inner(result)?.props?.notice?.type).toBe(ClientPortalSsoFailureNoticeMock);
  });

  it('redirects authenticated client portal users to the provided callback when already authenticated', async () => {
    isRevokedMock.mockResolvedValue(false);
    getSessionMock.mockResolvedValue({
      user: { id: 'user-2', user_type: 'client', tenant: 'tenant-1' },
      session_id: 'session-1',
    });

    await ClientPortalSignInPage({ searchParams: Promise.resolve({ callbackUrl: '/client-portal/tickets' }) });

    expect(redirectMock).toHaveBeenCalledWith('/client-portal/tickets');
  });

  it.each([
    ['https://support.acme.test/client-portal/tickets', 'https://support.acme.test/client-portal/tickets'],
    ['https://unregistered.test/client-portal/tickets', '/client-portal/dashboard'],
    ['//unregistered.test/client-portal', '/client-portal/dashboard'],
  ])('sends an authenticated client user with callback %s to %s', async (callbackUrl, expected) => {
    isRevokedMock.mockResolvedValue(false);
    getSessionMock.mockResolvedValue({
      user: { id: 'user-2', user_type: 'client', tenant: 'tenant-1' },
      session_id: 'session-1',
    });

    await ClientPortalSignInPage({ searchParams: Promise.resolve({ callbackUrl }) });

    expect(redirectMock).toHaveBeenCalledTimes(1);
    expect(redirectMock).toHaveBeenCalledWith(expected);
  });

  it('hands an existing session off when the callback is on the tenant domain', async () => {
    const callbackUrl = 'https://support.acme.test/client-portal/tickets';
    const handoff = 'https://support.acme.test/auth/client-portal/handoff?ott=one-time';
    const session = {
      user: { id: 'user-2', user_type: 'client', tenant: 'tenant-1' },
      session_id: 'session-1',
    };
    isRevokedMock.mockResolvedValue(false);
    getSessionMock.mockResolvedValue(session);
    handoffMock.mockResolvedValue(handoff);

    await ClientPortalSignInPage({ searchParams: Promise.resolve({ callbackUrl }) });

    expect(handoffMock).toHaveBeenCalledWith(callbackUrl, session);
    expect(redirectMock).toHaveBeenCalledTimes(1);
    expect(redirectMock).toHaveBeenCalledWith(handoff);
  });

  it('renders a portal switch prompt for authenticated MSP users', async () => {
    isRevokedMock.mockResolvedValue(false);
    getSessionMock.mockResolvedValue({
      user: { id: 'user-3', user_type: 'internal', tenant: 'tenant-1', email: 'user@example.com' },
      session_id: 'session-1',
    });

    const result = await ClientPortalSignInPage({ searchParams: Promise.resolve({}) });

    expect(redirectMock).not.toHaveBeenCalled();
    // Same requirement as discovery above: unwrapped, this interstitial
    // rendered English at every locale.
    expect((result as any)?.type).toBe(I18nWrapperMock);
    expect(inner(result)?.type).toBe(PortalSwitchPromptMock);
  });

  it('passes portal branding context to the client sign-in UI', async () => {
    const branding = {
      logoUrl: 'https://portal.example.com/logo.png',
      primaryColor: '#112233',
      secondaryColor: '#445566',
      clientName: 'Example',
    };
    getSessionMock.mockResolvedValue(null);
    getTenantBrandingByDomainMock.mockResolvedValue(branding);

    const result = await ClientPortalSignInPage({
      searchParams: Promise.resolve({ portalDomain: 'portal.example.com' }),
    });
    const children = (result as any).props.children as Array<React.ReactElement<{
      branding?: unknown;
      portalDomain?: string;
    }>>;
    const signIn = children.find((child) => child.type === ClientPortalSignInMock);

    expect(recordPortalDomainSeenMock).toHaveBeenCalledWith('portal.example.com');
    expect(getTenantBrandingByDomainMock).toHaveBeenCalledWith('portal.example.com');
    expect(signIn?.props).toMatchObject({
      branding,
      portalDomain: 'portal.example.com',
      // The vanity host names the tenant; without this the credentials call runs
      // unscoped and an email in two portals signs in to an arbitrary one.
      tenantSlug: 'abc123def456',
    });
  });

  it('falls back to tenant discovery when the vanity host has no active portal domain', async () => {
    getSessionMock.mockResolvedValue(null);
    getTenantSlugByDomainMock.mockResolvedValue(null);

    const result = await ClientPortalSignInPage({
      searchParams: Promise.resolve({ portalDomain: 'portal.example.com' }),
    });

    expect(getTenantSlugByDomainMock).toHaveBeenCalledWith('portal.example.com');
    expect(inner(result)?.type).toBe(ClientPortalTenantDiscoveryMock);
  });

  it('prefers an explicit tenant slug over resolving the vanity host', async () => {
    getSessionMock.mockResolvedValue(null);

    const result = await ClientPortalSignInPage({
      searchParams: Promise.resolve({ tenant: 'FEDCBA987654' }),
    });
    const children = (result as any).props.children as Array<React.ReactElement<{ tenantSlug?: string }>>;
    const signIn = children.find((child) => child.type === ClientPortalSignInMock);

    expect(getTenantSlugByDomainMock).not.toHaveBeenCalled();
    expect(signIn?.props.tenantSlug).toBe('fedcba987654');
  });
});
