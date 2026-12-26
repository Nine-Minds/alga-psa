import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Drives Keycloak sign-in through the real Auth.js handler and the options built
 * by buildAuthOptions, and records what actually leaves the process.
 *
 * DNS and transport are test mocks, so no external network is used. The public
 * realm `kc.example.com` is a real loopback HTTP server: the transport mock
 * rewrites only that origin and keeps the request init. Canary servers count
 * connections and are never rewritten.
 */
const net = vi.hoisted(() => {
  const state = { realmPort: 0, internalPort: 0 };
  const route = (input: unknown): string => {
    const url = new URL(String(input));
    // Unguarded code can reach the internal name; it stands for the canary.
    const ports: Record<string, number> = {
      'kc.example.com': state.realmPort,
      'internal.example.com': state.internalPort,
    };
    const port = ports[url.hostname];
    return port ? `http://127.0.0.1:${port}${url.pathname}` : url.href;
  };
  const lookup = async (hostname: string) => {
    if (hostname === 'kc.example.com') return [{ address: '93.184.215.14', family: 4 }];
    if (hostname === 'internal.example.com') return [{ address: '10.11.12.13', family: 4 }];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
  };
  return { state, route, lookup };
});

const fixtures = vi.hoisted(() => ({
  tenantSecrets: new Map<string, string>(),
  cookies: new Map<string, string>(),
}));

vi.mock('node:dns/promises', () => ({ default: { lookup: net.lookup }, lookup: net.lookup }));
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (input: unknown, init: Record<string, unknown>) =>
      actual.fetch(net.route(input), { ...init, dispatcher: undefined }),
  };
});

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async (tenant: string, key: string) => fixtures.tenantSecrets.get(`${tenant}:${key}`),
  }),
}));
vi.mock('next/headers.js', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = fixtures.cookies.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set: () => undefined,
    delete: () => undefined,
  }),
  headers: async () => new Headers(),
}));

vi.mock('next-auth/providers/credentials', () => ({ default: (config: unknown) => ({ ...(config as object), id: 'credentials', type: 'credentials' }) }));
vi.mock('./session', () => ({
  getNextAuthSecret: async () => 'unit-test-secret',
  getNextAuthSecretSync: () => 'unit-test-secret',
  getSessionCookieConfig: () => ({ name: 'authjs.session-token', options: {} }),
  getSessionMaxAge: () => 3600,
  isSecureCookieEnvironment: () => false,
  withDevPortSuffix: (value: string) => value,
}));
vi.mock('./PortalDomainSessionToken', () => ({ issuePortalDomainOtt: vi.fn() }));
vi.mock('@alga-psa/validation', () => ({ buildTenantPortalSlug: () => 'slug', isValidTenantSlug: () => true }));
vi.mock('@alga-psa/core/features', () => ({ isEnterprise: false }));
vi.mock('@alga-psa/licensing', () => ({ getLicenseStateRow: vi.fn(), resolveSelfHostTier: vi.fn() }));
vi.mock('./sso/registry', () => ({ getSSORegistry: () => ({}), registerSSOProvider: vi.fn() }));
vi.mock('./sso/enterpriseRegistryEntry', () => ({ loadEnterpriseSsoProviderRegistryImpl: async () => null }));
vi.mock('./sso/ceOAuthProfileMapper', () => ({ mapCeOAuthProfileToExtendedUser: vi.fn() }));
vi.mock('./sso/teamsMicrosoftProviderResolution', () => ({ resolveTeamsMicrosoftProviderConfig: vi.fn() }));
vi.mock('./microsoftConsumerProfileResolution', () => ({ resolveMicrosoftConsumerProfileConfig: vi.fn() }));
vi.mock('@alga-psa/db/models/UserSession', () => ({ UserSession: {} }));
vi.mock('./ipAddress', () => ({ getClientIp: vi.fn() }));
vi.mock('./deviceFingerprint', () => ({ generateDeviceFingerprint: vi.fn(), getDeviceInfo: vi.fn() }));
vi.mock('./geolocation', () => ({ getLocationFromIp: vi.fn() }));
vi.mock('@alga-psa/db', () => ({ getConnection: vi.fn(), tenantDb: vi.fn() }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn() }));
vi.mock('./PortalDomainModel', () => ({ getPortalDomain: vi.fn() }));
vi.mock('./portalDomainTenant', () => ({ resolveActivePortalDomain: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => ({ default: { debug: vi.fn(), trace: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { Auth, skipCSRFCheck } from '@auth/core';
import { buildAuthOptions } from './nextAuthOptions';
import { createSignedMspSsoResolutionCookie, MSP_SSO_RESOLUTION_COOKIE } from './sso/mspSsoResolution';

const APP = 'http://psa.test';

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };

async function startServer(reply: (seen: Seen, res: http.ServerResponse) => void) {
  const counts = { connections: 0 };
  const requests: Seen[] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const seen = { method: req.method!, path: req.url!, headers: req.headers, body };
    requests.push(seen);
    reply(seen, res);
  });
  server.on('connection', () => { counts.connections += 1; });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const reset = () => { counts.connections = 0; requests.length = 0; };
  const close = () => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  return { port, counts, requests, reset, close };
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
  res.end(JSON.stringify(body));
}

function discovery(issuer: string, tokenEndpoint = `${issuer}/protocol/openid-connect/token`) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
    token_endpoint: tokenEndpoint,
    userinfo_endpoint: `${issuer}/protocol/openid-connect/userinfo`,
    code_challenge_methods_supported: ['S256'],
  };
}

async function handle(request: Request): Promise<Response> {
  const options = await buildAuthOptions();
  return Auth(request, {
    ...options,
    basePath: '/api/auth',
    trustHost: true,
    skipCSRFCheck,
    logger: { error: () => undefined, warn: () => undefined, debug: () => undefined },
  });
}

const startSignIn = () => handle(new Request(`${APP}/api/auth/signin/keycloak`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ callbackUrl: `${APP}/` }),
}));

async function completeSignIn() {
  const signIn = await startSignIn();
  const authorization = new URL(signIn.headers.get('location')!);
  expect(authorization.pathname).toContain('/protocol/openid-connect/auth');
  const cookie = signIn.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  return handle(new Request(`${APP}/api/auth/callback/keycloak?code=the-code`, { headers: { cookie } }));
}

function useTenantRealm(url: string) {
  for (const [key, value] of Object.entries({
    keycloak_url: url,
    keycloak_realm: 'acme',
    keycloak_client_id: 'algapsa',
    keycloak_client_secret: 'tenant-s3cret',
  })) fixtures.tenantSecrets.set(`tenant-1:${key}`, value);
  fixtures.cookies.set(MSP_SSO_RESOLUTION_COOKIE, createSignedMspSsoResolutionCookie({
    provider: 'keycloak',
    source: 'tenant',
    tenantId: 'tenant-1',
    secret: 'unit-test-secret',
  }).value);
}

describe('Keycloak sign-in SSRF guard', () => {
  const realFetch = globalThis.fetch;
  const issuer = 'https://kc.example.com/realms/acme';
  let tokenEndpoint: string | undefined;
  let realm: Awaited<ReturnType<typeof startServer>>;
  let canary: Awaited<ReturnType<typeof startServer>>;

  beforeAll(async () => {
    realm = await startServer((seen, res) => {
      if (seen.method === 'GET') return json(res, 200, discovery(issuer, tokenEndpoint));
      return json(res, 400, { error: 'invalid_grant' });
    });
    canary = await startServer((seen, res) => {
      if (seen.method === 'GET') return json(res, 200, discovery(`http://127.0.0.1:${canary.port}/realms/acme`));
      return json(res, 400, { error: 'invalid_grant' });
    });
    net.state.realmPort = realm.port;
    net.state.internalPort = canary.port;
    vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) => realFetch(net.route(input), init));
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await Promise.all([realm.close(), canary.close()]);
  });

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('NEXTAUTH_SECRET', 'unit-test-secret');
    for (const name of ['KEYCLOAK_URL', 'KEYCLOAK_REALM', 'KEYCLOAK_CLIENT_ID', 'KEYCLOAK_CLIENT_SECRET']) {
      vi.stubEnv(name, '');
    }
    fixtures.tenantSecrets.clear();
    fixtures.cookies.clear();
    tokenEndpoint = undefined;
    realm.reset();
    canary.reset();
  });

  it.each(['http', 'https'])('5: sends nothing to a tenant %s realm on loopback', async (scheme) => {
    useTenantRealm(`${scheme}://127.0.0.1:${canary.port}`);

    await startSignIn();

    expect(canary.counts).toEqual({ connections: 0 });
    expect(canary.requests).toEqual([]);
  });

  it.each([
    ['http on loopback', () => `http://127.0.0.1:${canary.port}/token`],
    ['https on loopback', () => `https://127.0.0.1:${canary.port}/token`],
    ['https resolving private', () => 'https://internal.example.com/token'],
  ])('6: never sends the client secret to a token_endpoint that is %s', async (_name, endpoint) => {
    useTenantRealm('https://kc.example.com');
    tokenEndpoint = endpoint();

    const response = await completeSignIn();

    expect(canary.requests).toEqual([]);
    expect(canary.counts).toEqual({ connections: 0 });
    expect(realm.requests.map((seen) => seen.method)).toEqual(['GET', 'GET']);
    expect(response.headers.get('location')).toContain('error=');
  });

  it('14: completes discovery and sends the token POST intact through the guard', async () => {
    useTenantRealm('https://kc.example.com');

    await completeSignIn();

    expect(realm.requests.map((seen) => `${seen.method} ${seen.path}`)).toEqual([
      'GET /realms/acme/.well-known/openid-configuration',
      'GET /realms/acme/.well-known/openid-configuration',
      'POST /realms/acme/protocol/openid-connect/token',
    ]);
    const post = realm.requests[2]!;
    expect(post.headers.authorization).toBe(`Basic ${btoa('algapsa:tenant-s3cret')}`);
    expect(post.headers['content-type']).toContain('application/x-www-form-urlencoded');
    const form = new URLSearchParams(post.body);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('the-code');
    expect(form.get('code_verifier')).toBeTruthy();
  });

  it('15: still reaches an internal HTTP realm configured by the deployment', async () => {
    vi.stubEnv('KEYCLOAK_URL', `http://127.0.0.1:${canary.port}`);
    vi.stubEnv('KEYCLOAK_REALM', 'acme');
    vi.stubEnv('KEYCLOAK_CLIENT_ID', 'algapsa');
    vi.stubEnv('KEYCLOAK_CLIENT_SECRET', 'deployment-secret');

    await completeSignIn();

    expect(canary.requests.map((seen) => seen.method)).toEqual(['GET', 'GET', 'POST']);
  });
});
