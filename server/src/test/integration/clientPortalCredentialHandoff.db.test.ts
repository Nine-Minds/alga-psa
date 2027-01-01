import { randomUUID } from 'node:crypto';
import { Auth } from '@auth/core';
import { decode } from '@auth/core/jwt';
import { buildTenantPortalSlug } from '@alga-psa/validation';
import { hashPassword } from '@alga-psa/core/encryption';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import type { PortalDomainStatus, PortalDomainSurface } from '@/models/PortalDomainModel';

let db: Knex;
type FormProps = { callbackUrl: string; tenantSlug?: string; portalDomain?: string };
const form = vi.fn<(props: FormProps) => void>();
const canonical = 'http://canonical.example.test:3000';
const branded = 'https://appointments.example.test';
const appointments = '/client-portal/appointments';
const tenant = randomUUID();
const otherTenant = randomUUID();
const userId = randomUUID();
const clientId = randomUUID();
const contactId = randomUUID();
const email = 'appointments-user@example.test';
const password = randomUUID();
const authSecret = randomUUID();

vi.mock('next/image', () => ({ default: () => null }));
vi.mock('next/navigation', () => ({
  // The server-rendered sign-in request contains the callback. The form should
  // retain it even if the client router's search params are unavailable.
  useSearchParams: () => null,
}));
vi.mock('next/headers.js', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));
vi.mock('@alga-psa/auth/client', async () => ({
  ClientPortalSignIn: (await import('../../../../packages/auth/src/components/ClientPortalSignIn')).default,
  ClientPortalSsoFailureNotice: () => null,
  PortalSwitchPrompt: () => null,
}));
vi.mock('../../../../packages/auth/src/components/ClientLoginForm', () => ({
  default: (props: FormProps) => {
    form(props);
    return null;
  },
}));
vi.mock('@alga-psa/auth', async () => ({
  ...(await import('../../../../packages/auth/src/lib/session')),
  ...(await import('../../../../packages/auth/src/lib/PortalDomainSessionToken')),
  ...(await import('../../../../packages/auth/src/lib/ipAddress')),
  ...(await import('../../../../packages/auth/src/lib/deviceFingerprint')),
  ...(await import('../../../../packages/auth/src/lib/geolocation')),
  getSession: async () => null,
}));
vi.mock('@alga-psa/client-portal/components', () => ({ ClientPortalTenantDiscovery: () => null }));
vi.mock('@alga-psa/tenancy/components', () => ({
  I18nWrapper: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@alga-psa/tenancy/actions', () => ({
  getTenantBrandingByDomain: async () => null,
  getTenantBrandingBySlug: async () => null,
  getTenantLocaleByDomain: async () => null,
  getTenantLocaleBySlug: async () => null,
  getTenantSlugByDomain: async () => buildTenantPortalSlug(tenant),
}));
vi.mock('@/lib/portal-domains/portalDomainSeen', () => ({
  recordPortalDomainSeen: async () => {},
}));
vi.mock('@/app/actions/tenantDiscoveryActions', () => ({
  requestClientPortalLoginLinksAction: vi.fn(),
}));
vi.mock('server/src/lib/analytics/posthog', () => ({
  analytics: { capture: async () => {} },
}));
vi.mock('@alga-psa/core/features', () => ({ isEnterprise: false }));
vi.mock('@alga-psa/core/secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/secrets')>()),
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async () => undefined,
  }),
}));

const { default: SignInPage } = await import('@/app/auth/client-portal/signin/page');
const { createClientPortalSessionHandoff, getAuthOptions } = await import('../../../../packages/auth/src/lib/nextAuthOptions');
const { POST: redeem } = await import('@/app/api/client-portal/domain-session/route');

function table(name: string, tenantId = tenant) {
  return tenantDb(db, tenantId).table(name);
}

async function setDomain(surface: PortalDomainSurface, status: PortalDomainStatus = 'active', tenantId = tenant) {
  await table('portal_domains', tenantId).insert({
    id: randomUUID(),
    tenant: tenantId,
    domain: new URL(branded).hostname,
    canonical_host: `${tenantId}.portal.example.test`,
    surface,
    status,
    verification_method: 'cname',
  });
}

async function authenticate(destination?: string, attemptedPassword = password) {
  const page = await SignInPage({
    searchParams: Promise.resolve({
      tenant: buildTenantPortalSlug(tenant),
      ...(destination ? { callbackUrl: destination } : {}),
    }),
  });
  form.mockClear();
  renderToStaticMarkup(page);
  const fields = form.mock.lastCall?.[0];
  if (!fields) throw new Error('Expected the credential sign-in form');

  const config = { ...(await getAuthOptions()), basePath: '/api/auth', trustHost: true };
  const csrf = await Auth(new Request(`${canonical}/api/auth/csrf`), config);
  const { csrfToken } = await csrf.json();
  const csrfCookie = csrf.headers.getSetCookie().find((cookie) => cookie.includes('csrf-token='));
  if (!csrfCookie) throw new Error('Expected the CSRF cookie');

  const response = await Auth(new Request(`${canonical}/api/auth/callback/credentials`, {
    method: 'POST',
    headers: {
      cookie: csrfCookie.split(';')[0],
      'content-type': 'application/x-www-form-urlencoded',
      'X-Auth-Return-Redirect': '1',
    },
    body: new URLSearchParams({
      csrfToken,
      email,
      password: attemptedPassword,
      tenant: fields.tenantSlug ?? '',
      userType: 'client',
      callbackUrl: fields.callbackUrl,
      ...(fields.portalDomain ? { portalDomain: fields.portalDomain } : {}),
    }),
  }), config);

  expect(response.status).toBe(200);
  return new URL((await response.json()).url);
}

function exchange(handoff: URL, returnPath = handoff.searchParams.get('return')) {
  return redeem(new Request(new URL('/api/client-portal/domain-session', handoff), {
    method: 'POST',
    headers: { host: handoff.host, 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.1' },
    body: JSON.stringify({
      ott: handoff.searchParams.get('ott'),
      returnPath,
    }),
  }));
}

describe('client credentials and appointment-domain handoff', () => {
  beforeAll(async () => {
    // The password hash is keyed by this secret, so hash with the one sign-in verifies against.
    vi.stubEnv('NEXTAUTH_SECRET', authSecret);
    db = await createTestDbConnection({ recreate: false });
    await db('tenants').insert([
      { tenant, client_name: 'Appointment handoff fixture', email },
      { tenant: otherTenant, client_name: 'Separate tenant fixture', email: 'other-tenant@example.test' },
    ]);
    await table('clients').insert({ tenant, client_id: clientId, client_name: 'Appointment client' });
    await table('contacts').insert({ tenant, contact_name_id: contactId, client_id: clientId, full_name: 'Appointment Requester', email });
    await table('users').insert({
      tenant,
      user_id: userId,
      username: email,
      email,
      hashed_password: await hashPassword(password),
      first_name: 'Appointment',
      last_name: 'Requester',
      user_type: 'client',
      contact_id: contactId,
      is_inactive: false,
    });
  });

  afterAll(async () => {
    if (!db) return;
    try {
      await table('portal_domain_session_otts').delete();
      await table('sessions').delete();
      await table('portal_domains').delete();
      await table('portal_domains', otherTenant).delete();
      await table('users').delete();
      await table('contacts').delete();
      await table('clients').delete();
      await db('tenants').whereIn('tenant', [tenant, otherTenant]).delete();
    } finally {
      await db.destroy();
    }
  });

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('NEXTAUTH_URL', canonical);
    vi.stubEnv('NEXTAUTH_SECRET', authSecret);
    await table('portal_domain_session_otts').delete();
    await table('portal_domains').delete();
    await table('portal_domains', otherTenant).delete();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    ['both', branded, appointments],
    ['both', `${branded}:8443`, `${appointments}?q=a%2Fb%2Bc+%2520&filter=open&filter=upcoming`],
    ['client_portal', branded, appointments],
  ] as const)('authenticates and redeems on %s domain at %s', async (surface, origin, returnPath) => {
    await setDomain(surface);
    const target = await authenticate(origin + returnPath);
    expect(target.pathname).toBe('/auth/client-portal/handoff');
    const result = await exchange(target);
    expect(result.status).toBe(200);
    expect(target.origin).toBe(origin);
    expect(target.searchParams.get('return')).toBe(returnPath);
    const { redirectTo } = await result.json();
    expect(new URL(redirectTo, target).href).toBe(origin + returnPath);
    const sessionCookie = result.headers.getSetCookie().find((cookie) => cookie.includes('.session-token='));
    expect(Boolean(sessionCookie?.includes('HttpOnly'))).toBe(true);
    const [name, token] = sessionCookie!.split(';')[0].split('=');
    const session = await decode({ token, secret: authSecret, salt: name });
    expect(session).toMatchObject({ sub: userId, tenant, user_type: 'client', clientId, contactId });
    expect(Boolean(await table('sessions').where({
      session_id: session?.session_id,
      user_id: userId,
      login_method: 'credentials',
    }).first())).toBe(true);
    const reused = await exchange(target);
    expect(reused.status).toBe(400);
    expect((await reused.json()).error).toBe('invalid_or_expired');
    expect(reused.headers.has('set-cookie')).toBe(false);
  });

  it.each(['msp', 'inactive', 'absent'] as const)('keeps the canonical appointment path for a %s domain', async (domain) => {
    if (domain === 'msp') await setDomain('msp');
    if (domain === 'inactive') await setDomain('both', 'disabled');
    const target = await authenticate(canonical + appointments);
    expect(target.origin + target.pathname).toBe(canonical + appointments);
    expect(await table('portal_domain_session_otts').count('*').first()).toEqual({ count: '0' });
  });

  it.each(['foreign tenant', 'untrusted origin', 'msp', 'inactive'] as const)('rejects a branded callback from a %s domain', async (domain) => {
    if (domain === 'foreign tenant') await setDomain('both', 'active', otherTenant);
    if (domain === 'msp') await setDomain('msp');
    if (domain === 'inactive') await setDomain('both', 'disabled');
    const target = await authenticate(branded + appointments);
    expect(target.origin + target.pathname).toBe(canonical + '/');
    expect(await table('portal_domain_session_otts').count('*').first()).toEqual({ count: '0' });
  });

  it('carries an existing canonical session to the branded appointment page', async () => {
    await setDomain('both');
    const sessionId = randomUUID();
    const session = {
      user: { id: userId, email, tenant, user_type: 'client', clientId, contactId },
      session_id: sessionId,
      login_method: 'credentials',
    };
    const handoff = await createClientPortalSessionHandoff(`${branded}${appointments}?x=1`, session);
    const target = new URL(handoff!);
    expect(target.origin + target.pathname).toBe(`${branded}/auth/client-portal/handoff`);
    const result = await exchange(target);
    expect(result.status).toBe(200);
    expect((await result.json()).redirectTo).toBe(`${appointments}?x=1`);
    const [name, token] = result.headers.getSetCookie()
      .find((cookie) => cookie.includes('.session-token='))!.split(';')[0].split('=');
    // The same tracked session, so revoking it signs the client out on both hosts.
    expect(await decode({ token, secret: authSecret, salt: name })).toMatchObject({ sub: userId, session_id: sessionId });
  });

  it.each([
    ['canonical page', 'client', canonical + appointments],
    ['relative page', 'client', appointments],
    ['staff session', 'internal', branded + appointments],
    ['another tenant’s domain', 'client', branded + appointments],
  ])('issues no handoff from an existing session for a %s', async (reason, userType, destination) => {
    await setDomain('both', 'active', reason.startsWith('another') ? otherTenant : tenant);
    const session = { user: { id: userId, tenant, user_type: userType }, session_id: randomUUID() };
    expect(await createClientPortalSessionHandoff(destination, session)).toBeNull();
    expect(await table('portal_domain_session_otts').count('*').first()).toEqual({ count: '0' });
  });

  it('retains the dashboard default when no destination is supplied', async () => {
    const target = await authenticate();
    expect(target.origin + target.pathname).toBe(canonical + '/client-portal/dashboard');
  });

  it('uses the tenant’s HTTPS origin for the dashboard default when a client domain exists', async () => {
    await setDomain('both');
    const target = await authenticate();
    expect(target.origin).toBe(branded);
    const result = await exchange(target);
    expect(result.status).toBe(200);
    expect((await result.json()).redirectTo).toBe('/client-portal/dashboard');
  });

  it('retains the issued destination if the exchange submits a different return path', async () => {
    await setDomain('both');
    const target = await authenticate(branded + appointments);
    const result = await exchange(target, '/client-portal/dashboard');
    expect(result.status).toBe(200);
    expect((await result.json()).redirectTo).toBe(appointments);
  });

  it('refuses to redeem after a domain changes to MSP-only', async () => {
    await setDomain('both');
    const target = await authenticate(branded + appointments);
    await table('portal_domains').update({ surface: 'msp' });
    const result = await exchange(target);
    expect(result.status).toBe(403);
    expect(result.headers.has('set-cookie')).toBe(false);
  });

  it('rejects expired handoffs without minting a session cookie', async () => {
    await setDomain('both');
    const target = await authenticate(branded + appointments);
    expect(target.pathname).toBe('/auth/client-portal/handoff');
    await table('portal_domain_session_otts').update({ expires_at: new Date(Date.now() - 1000) });

    const expired = await exchange(target);
    expect(expired.status).toBe(400);
    expect((await expired.json()).error).toBe('invalid_or_expired');
    expect(expired.headers.has('set-cookie')).toBe(false);
  });

  it('requires the correct password to issue a handoff', async () => {
    await setDomain('both');
    const target = await authenticate(branded + appointments, randomUUID());
    expect(target.searchParams.get('error')).toBe('CredentialsSignin');
    expect(await table('portal_domain_session_otts').count('*').first()).toEqual({ count: '0' });
  });
});
