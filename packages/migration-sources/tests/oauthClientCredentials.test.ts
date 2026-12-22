/**
 * T023 — the OAuth 2.0 client-credentials grant (FR50).
 *
 * It exists so that adding a source which authenticates that way — HaloPSA is
 * the worked example in `docs/reference/amp/adding-a-source.md` — needs no new
 * transport. What has to hold: the token request is the *only* non-GET a pull
 * makes, it goes through the same outbound policy as everything else, the token
 * is attached to the paged requests as a bearer, it is fetched once and reused,
 * and a refused client secret reads as refused credentials rather than as an
 * unreachable source.
 */
import { describe, expect, it } from 'vitest';
import { PullError } from '../src/framework';
import { PullHttpClient } from '../src/http';
import type { PullRequestFn } from '../src/transport';
import type { SafeResponse } from '@alga-psa/core/net/safeFetch';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

const reply = (status: number, body: unknown): SafeResponse => ({
  status,
  headers: {},
  body: (async function* stream() {
    yield new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body));
  })(),
  destroy: () => undefined,
});

/** A source that issues a token at its token endpoint and serves one page. */
function fakeOAuthSource(options: {
  tokenStatus?: number;
  token?: unknown;
  expiresIn?: number;
} = {}): { request: PullRequestFn; calls: Call[] } {
  const calls: Call[] = [];
  const request: PullRequestFn = async ({ url, method = 'GET', headers, body }) => {
    calls.push({
      url: url.toString(),
      method,
      headers: (headers ?? {}) as Record<string, string>,
      ...(typeof body === 'string' ? { body } : {}),
    });
    if (url.toString().includes('/token')) {
      if (options.tokenStatus && options.tokenStatus !== 200) return reply(options.tokenStatus, { error: 'invalid_client' });
      return reply(200, options.token ?? {
        access_token: 'halo-access-token-value',
        expires_in: options.expiresIn ?? 3600,
        token_type: 'Bearer',
      });
    }
    return reply(200, { value: [{ id: 1 }] });
  };
  return { request, calls };
}

const lookup = async () => [{ address: '93.184.216.34', family: 4 }];

const client = (request: PullRequestFn, overrides: Record<string, unknown> = {}) => new PullHttpClient({
  baseUrl: 'https://halo.example.com/api',
  auth: {
    kind: 'oauth-cc',
    tokenUrl: 'https://halo.example.com/auth/token',
    clientId: 'alga-import',
    clientSecret: 'client-secret-value-abcdef',
    scope: 'all:read',
  },
  request,
  lookup,
  ...overrides,
});

describe('the client-credentials grant', () => {
  it('fetches a token and attaches it to the paged requests', async () => {
    const source = fakeOAuthSource();
    const page = await client(source.request)
      .getJson<{ value: unknown[] }>('https://halo.example.com/api/Tickets?page=1', new AbortController().signal);

    expect(page.value).toHaveLength(1);
    expect(source.calls).toHaveLength(2);

    // The token request: the one non-GET a pull makes, form-encoded, carrying
    // the grant and the scope.
    const [token, data] = source.calls;
    expect(token.method).toBe('POST');
    expect(token.url).toBe('https://halo.example.com/auth/token');
    expect(token.headers['content-type']).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(token.body ?? '');
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.get('client_id')).toBe('alga-import');
    expect(form.get('client_secret')).toBe('client-secret-value-abcdef');
    expect(form.get('scope')).toBe('all:read');

    // The data request: a GET, with the token as a bearer and no credential of
    // its own.
    expect(data.method).toBe('GET');
    expect(data.headers.authorization).toBe('Bearer halo-access-token-value');
    expect(JSON.stringify(data)).not.toContain('client-secret-value-abcdef');
  });

  it('reuses one token across pages rather than re-authenticating', async () => {
    const source = fakeOAuthSource();
    const http = client(source.request);
    const signal = new AbortController().signal;
    await http.getJson('https://halo.example.com/api/Tickets?page=1', signal);
    await http.getJson('https://halo.example.com/api/Tickets?page=2', signal);
    await http.getJson('https://halo.example.com/api/Clients', signal);

    expect(source.calls.filter((call) => call.url.includes('/token'))).toHaveLength(1);
    expect(source.calls.filter((call) => call.method === 'GET')).toHaveLength(3);
  });

  it('asks again when the token it was given has nearly expired', async () => {
    // A token that lives less than the minute of slack the client keeps is
    // fetched again rather than sent after it has lapsed.
    const source = fakeOAuthSource({ expiresIn: 30 });
    const http = client(source.request);
    const signal = new AbortController().signal;
    await http.getJson('https://halo.example.com/api/Tickets?page=1', signal);
    await http.getJson('https://halo.example.com/api/Tickets?page=2', signal);

    expect(source.calls.filter((call) => call.url.includes('/token'))).toHaveLength(2);
  });

  it('holds the token request to the same outbound policy as everything else', async () => {
    const source = fakeOAuthSource();
    // Not HTTPS: refused before the request is made, like any other pull URL.
    const insecure = client(source.request, {
      auth: {
        kind: 'oauth-cc',
        tokenUrl: 'http://halo.example.com/auth/token',
        clientId: 'alga-import',
        clientSecret: 'client-secret-value-abcdef',
      },
    });
    const error = await insecure.getJson('https://halo.example.com/api/Tickets', new AbortController().signal)
      .catch((thrown) => thrown) as PullError;
    expect(error).toBeInstanceOf(PullError);
    expect(error.code).toBe('source_address_refused');
    expect(source.calls).toEqual([]);

    // A private address is refused the same way, and the secret is not in the
    // message either.
    const privateToken = client(source.request, {
      auth: {
        kind: 'oauth-cc',
        tokenUrl: 'https://halo.internal/auth/token',
        clientId: 'alga-import',
        clientSecret: 'client-secret-value-abcdef',
      },
      lookup: async () => [{ address: '10.0.0.8', family: 4 }],
    });
    const refused = await privateToken.getJson('https://halo.example.com/api/Tickets', new AbortController().signal)
      .catch((thrown) => thrown) as PullError;
    expect(refused.code).toBe('source_address_refused');
    expect(refused.message).not.toContain('client-secret-value-abcdef');
  });

  it('reports a refused client secret as refused credentials', async () => {
    for (const [status, code] of [[401, 'source_auth_failed'], [400, 'source_auth_failed'], [403, 'source_permission_missing']] as const) {
      const source = fakeOAuthSource({ tokenStatus: status });
      const error = await client(source.request)
        .getJson('https://halo.example.com/api/Tickets', new AbortController().signal)
        .catch((thrown) => thrown) as PullError;
      expect(error.code, String(status)).toBe(code);
      // Never "the source could not be reached": the fix is the credential.
      expect(error.code, String(status)).not.toBe('source_unreachable');
    }
  });

  it('refuses an answer that carries no token', async () => {
    const source = fakeOAuthSource({ token: { token_type: 'Bearer' } });
    const error = await client(source.request)
      .getJson('https://halo.example.com/api/Tickets', new AbortController().signal)
      .catch((thrown) => thrown) as PullError;
    expect(error.code).toBe('source_auth_failed');
    expect(error.message).toMatch(/no access token/i);
  });
});
