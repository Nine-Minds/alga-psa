import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Behavioural SSRF coverage for saving Keycloak settings.
 *
 * DNS and transport are test mocks, so no external network is used. The public
 * realm `kc.example.com` is served by a real loopback HTTP server: the transport
 * mock rewrites only that origin and keeps the caller's request init, so status
 * codes and redirects behave as they would on the wire. Canary servers count
 * connections and are never rewritten.
 */
const GENERIC_MESSAGE =
  'AlgaPSA could not verify this realm. Check that the server URL is a public HTTPS address and the realm name is correct.';

const net = vi.hoisted(() => {
  const state = { realmPort: 0, closedPort: 0 };
  const route = (input: unknown): string => {
    const url = new URL(String(input));
    if (url.hostname !== 'kc.example.com') return url.href;
    if (url.pathname.startsWith('/realms/slow/')) {
      throw new DOMException('This operation was aborted', 'AbortError');
    }
    const port = url.pathname.startsWith('/realms/refused/') ? state.closedPort : state.realmPort;
    return `http://127.0.0.1:${port}${url.pathname}`;
  };
  const lookup = async (hostname: string) => {
    if (hostname === 'kc.example.com') return [{ address: '93.184.215.14', family: 4 }];
    if (hostname === 'internal.example.com') return [{ address: '10.11.12.13', family: 4 }];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
  };
  return { state, route, lookup };
});

vi.mock('node:dns/promises', () => ({ default: { lookup: net.lookup }, lookup: net.lookup }));
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (input: unknown, init: Record<string, unknown>) =>
      actual.fetch(net.route(input), { ...init, dispatcher: undefined }),
  };
});

const tenantSecrets = new Map<string, string>();

vi.mock('@alga-psa/auth', () => ({
  withAuth: (handler: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => handler({ user_id: 'u1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getTenantSecret: async (tenant: string, key: string) => tenantSecrets.get(`${tenant}:${key}`),
    setTenantSecret: async (tenant: string, key: string, value: string) => {
      tenantSecrets.set(`${tenant}:${key}`, value);
    },
    deleteTenantSecret: async () => undefined,
    getAppSecret: async () => undefined,
  }),
}));

import { saveKeycloakSsoSettings } from './keycloakSsoActions';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

async function startServer(handler: Handler) {
  const counts = { connections: 0, requests: 0 };
  const server = http.createServer((req, res) => {
    counts.requests += 1;
    handler(req, res);
  });
  server.on('connection', () => { counts.connections += 1; });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const close = () => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  return { port, counts, close };
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function discovery(realm: string, overrides: Record<string, unknown> = {}) {
  const issuer = `https://kc.example.com/realms/${realm}`;
  return { issuer, token_endpoint: `${issuer}/protocol/openid-connect/token`, ...overrides };
}

const save = (url: string, realm = 'acme') =>
  saveKeycloakSsoSettings({ url, realm, clientId: 'algapsa', clientSecret: 's3cret' });

describe('saveKeycloakSsoSettings SSRF guard', () => {
  const realFetch = globalThis.fetch;
  let realmHandler: Handler;
  let realmServer: Awaited<ReturnType<typeof startServer>>;
  let canary: Awaited<ReturnType<typeof startServer>>;

  beforeAll(async () => {
    realmServer = await startServer((req, res) => realmHandler(req, res));
    canary = await startServer((req, res) => {
      json(res, 200, { issuer: `http://127.0.0.1:${canary.port}/realms/acme` });
    });
    const closed = await startServer(() => undefined);
    await closed.close();
    net.state.realmPort = realmServer.port;
    net.state.closedPort = closed.port;
    vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) => realFetch(net.route(input), init));
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await Promise.all([realmServer.close(), canary.close()]);
  });

  beforeEach(() => {
    tenantSecrets.clear();
    canary.counts.connections = 0;
    canary.counts.requests = 0;
    realmHandler = (_req, res) => json(res, 200, discovery('acme'));
  });

  it.each(['http', 'https'])('1: never connects to a loopback %s server URL', async (scheme) => {
    const result = await save(`${scheme}://127.0.0.1:${canary.port}`);

    expect(canary.counts).toEqual({ connections: 0, requests: 0 });
    expect(result.success).toBe(false);
    expect(tenantSecrets.size).toBe(0);
  });

  it('2: returns one message for every discovery failure, so it is not an oracle', async () => {
    const replies: Record<string, [number, unknown]> = {
      acme: [200, { unexpected: true }],
      missing: [404, {}],
      broken: [500, {}],
      garbled: [200, 'not json'],
    };
    realmHandler = (req, res) => {
      const [status, body] = replies[req.url!.split('/')[2]!]!;
      json(res, status, body);
    };

    const errors: Record<string, string | undefined> = {};
    for (const realm of [...Object.keys(replies), 'refused', 'slow']) {
      errors[realm] = (await save('https://kc.example.com', realm)).error;
    }

    expect(errors).toEqual(Object.fromEntries(Object.keys(errors).map((realm) => [realm, GENERIC_MESSAGE])));
    expect(tenantSecrets.size).toBe(0);
  });

  it('3: does not follow a discovery redirect', async () => {
    realmHandler = (_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${canary.port}/realms/acme`, connection: 'close' });
      res.end();
    };

    const result = await save('https://kc.example.com');

    expect(canary.counts).toEqual({ connections: 0, requests: 0 });
    expect(result).toEqual({ success: false, error: GENERIC_MESSAGE });
    expect(tenantSecrets.size).toBe(0);
  });

  it.each([
    'http://127.0.0.1:8080/token',
    'https://127.0.0.1/token',
    'https://169.254.169.254/latest/meta-data',
    'https://internal.example.com/token',
  ])('4: refuses a public issuer that names token_endpoint %s', async (tokenEndpoint) => {
    realmHandler = (_req, res) => json(res, 200, discovery('acme', { token_endpoint: tokenEndpoint }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await save('https://kc.example.com');

    expect(result).toEqual({ success: false, error: GENERIC_MESSAGE });
    expect(tenantSecrets.size).toBe(0);
    // Neither the caller nor the log learns what an internal name resolves to.
    expect(JSON.stringify([result, warn.mock.calls])).not.toContain('10.11.12.13');
    warn.mockRestore();
  });

  it('does not show the issuer value the remote server reported', async () => {
    realmHandler = (_req, res) => json(res, 200, discovery('acme', { issuer: 'http://secret-host:8080/realms/acme' }));

    const result = await save('https://kc.example.com');

    expect(result).toEqual({
      success: false,
      error: 'The realm reports a different issuer than https://kc.example.com/realms/acme.',
    });
  });

  it('rejects a plain HTTP server URL before any request', async () => {
    const before = realmServer.counts.requests;

    const result = await save('http://kc.example.com');

    expect(result.success).toBe(false);
    expect(result.error).toContain('https://');
    expect(realmServer.counts.requests).toBe(before);
    expect(tenantSecrets.size).toBe(0);
  });

  it('13: saves a valid public HTTPS realm', async () => {
    await expect(save('https://kc.example.com')).resolves.toEqual({
      success: true,
      issuer: 'https://kc.example.com/realms/acme',
    });
    expect(tenantSecrets.get('tenant-1:keycloak_client_secret')).toBe('s3cret');
  });
});
