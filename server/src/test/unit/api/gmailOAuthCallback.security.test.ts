/**
 * Behavioral tests for the Gmail mailbox OAuth callback (alga-2026-0003790).
 *
 * State always comes from the real HTTP initiate route, so these cases exercise
 * the same initiate -> callback contract a browser does. Google, the session,
 * permissions and the database are fakes; `redis` is unavailable, so the nonce
 * store runs on its in-memory fallback.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  user: null as any,
  axiosPost: vi.fn(),
  resolveClient: vi.fn(),
  hasPermission: vi.fn(),
  configureGmail: vi.fn(),
  rows: {} as Record<string, any[]>,
  writes: [] as Array<{ table: string; values: any }>,
  tokenUpdate: 'ok' as 'ok' | 'throw' | 'zero',
}));

vi.mock('redis', () => ({
  createClient: () => {
    throw new Error('redis unavailable in gmail callback tests');
  },
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => mocks.user }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: (...args: any[]) => mocks.hasPermission(...args) }));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: (...args: any[]) => mocks.hasPermission(...args) }));
vi.mock('@/lib/productAccess', () => ({
  assertTenantProductAccess: async () => undefined,
  isProductAccessError: () => false,
  toProductAccessDeniedResponse: () => null,
}));
vi.mock('axios', () => ({ default: { post: (...args: any[]) => mocks.axiosPost(...args) } }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getAppSecret: async () => undefined }),
}));
vi.mock('@alga-psa/shared/services/email/providers/googleMailboxOAuthClient', () => ({
  resolveGoogleMailboxOAuthClient: (...args: any[]) => mocks.resolveClient(...args),
}));
vi.mock('@alga-psa/integrations/actions/email-actions/configureGmailProvider', () => ({
  configureGmailProvider: (...args: any[]) => mocks.configureGmail(...args),
}));
vi.mock('@/lib/db', () => ({
  createTenantKnex: async (tenant?: string) => ({ knex: { fn: { now: () => new Date() } }, tenant: tenant ?? 't1' }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (_knex: unknown, tenant: string) => ({
    table: (name: string) => {
      const predicates: Array<(row: any) => boolean> = [(row) => row.tenant === tenant];
      const matching = () => (mocks.rows[name] ?? []).filter((row) => predicates.every((p) => p(row)));
      const query: any = {
        where(column: any, value?: unknown) {
          if (typeof column === 'object') {
            predicates.push((row) => Object.entries(column).every(([k, v]) => row[k] === v));
          } else {
            predicates.push((row) => row[column] === value);
          }
          return query;
        },
        whereNot(column: string, value: unknown) {
          predicates.push((row) => row[column] !== value);
          return query;
        },
        whereNotNull(column: string) {
          predicates.push((row) => row[column] != null);
          return query;
        },
        select: () => query,
        first: async () => matching()[0],
        update: async (values: any) => {
          if (name === 'google_email_provider_config') {
            if (mocks.tokenUpdate === 'throw') {
              // Knex interpolates bound values into the error message.
              throw Object.assign(
                new Error(`update "google_email_provider_config" set "access_token" = '${values.access_token}', "refresh_token" = '${values.refresh_token}' - connection terminated`),
                { code: '08006' }
              );
            }
            if (mocks.tokenUpdate === 'zero') return 0;
          }
          const rows = matching();
          if (rows.length) mocks.writes.push({ table: name, values });
          rows.forEach((row) => Object.assign(row, values));
          return rows.length;
        },
      };
      return query;
    },
  }),
}));

import { POST as initiate } from '../../../app/api/email/oauth/initiate/route';
import { GET as callback } from '../../../app/api/auth/google/callback/route';
import { issueGoogleEmailOAuthState } from '@alga-psa/integrations/utils/email/googleEmailOAuthState';

const ORIGIN = 'https://psa.example.test';
const REDIRECT = `${ORIGIN}/api/auth/google/callback`;
const CODE = 'AUTH-CODE-value';

async function initiateRequest(body: Record<string, unknown> = {}) {
  const response = await initiate(
    new NextRequest(`${ORIGIN}/api/email/oauth/initiate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google', providerId: 'prov1', redirectUri: REDIRECT, ...body }),
    })
  );
  return { status: response.status, body: await response.json() };
}

async function issuedState(body: Record<string, unknown> = {}): Promise<string> {
  const result = await initiateRequest(body);
  expect(result.status).toBe(200);
  return result.body.state;
}

async function complete(state: string) {
  const response = await callback(
    new NextRequest(`${REDIRECT}?code=${CODE}&state=${encodeURIComponent(state)}`)
  );
  const html = await response.text();
  const encoded = /atob\('([^']+)'\)/.exec(html)![1];
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  return { html, decoded, payload: JSON.parse(decoded) };
}

const config = () => mocks.rows.google_email_provider_config[0];

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'gmail-oauth-test-secret';
  process.env.NEXT_PUBLIC_BASE_URL = ORIGIN;
  mocks.user = { tenant: 't1', user_id: 'u1', user_type: 'internal' };
  mocks.tokenUpdate = 'ok';
  mocks.writes.length = 0;
  mocks.rows = {
    email_providers: [{ id: 'prov1', tenant: 't1', provider_type: 'google', status: 'disconnected' }],
    google_email_provider_config: [{
      email_provider_id: 'prov1', tenant: 't1', project_id: 'project', client_id: 'client-1',
      access_token: 'stored-access', refresh_token: 'stored-refresh',
    }],
  };
  mocks.hasPermission.mockReset().mockResolvedValue(true);
  mocks.resolveClient.mockReset().mockResolvedValue({ clientId: 'client-1', clientSecret: 'client-secret' });
  mocks.configureGmail.mockReset().mockResolvedValue({});
  mocks.axiosPost.mockReset().mockResolvedValue({
    data: { access_token: 'AT-SECRET-value', refresh_token: 'RT-SECRET-value', expires_in: 3600 },
  });
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
});

function expectNoExchangeAndNoWrite() {
  expect(mocks.axiosPost).not.toHaveBeenCalled();
  expect(mocks.writes).toEqual([]);
}

describe('Gmail OAuth callback security', () => {
  it('case 1: the success page carries status only and posts to no wildcard origin', async () => {
    const state = await issuedState();
    const { html, decoded, payload } = await complete(state);

    expect(payload.success).toBe(true);
    expect(config().access_token).toBe('AT-SECRET-value');
    for (const secret of ['AT-SECRET-value', 'RT-SECRET-value', CODE, state]) {
      expect(decoded).not.toContain(secret);
      expect(html).not.toContain(secret);
    }
    expect(html).not.toContain("'*'");
  });

  it('case 2: hand-written base64 state is rejected before exchange or write', async () => {
    const forged = Buffer.from(
      JSON.stringify({ tenant: 't1', providerId: 'prov1', redirectUri: REDIRECT })
    ).toString('base64');

    const { payload } = await complete(forged);

    expectNoExchangeAndNoWrite();
    expect(payload.success).toBe(false);
  });

  it('case 3: another user in the same tenant cannot complete the flow', async () => {
    const state = await issuedState();
    mocks.user = { tenant: 't1', user_id: 'u2', user_type: 'internal' };

    const { payload } = await complete(state);

    expectNoExchangeAndNoWrite();
    expect(payload.success).toBe(false);
  });

  it('case 4: a state works only once', async () => {
    const state = await issuedState();
    expect((await complete(state)).payload.success).toBe(true);
    mocks.axiosPost.mockClear();
    mocks.writes.length = 0;

    const { payload } = await complete(state);

    expectNoExchangeAndNoWrite();
    expect(payload.success).toBe(false);
  });

  it('case 5: a flow without a provider ID never reaches the token exchange', async () => {
    const { body } = await initiateRequest({ providerId: undefined });
    // Either initiate refuses to issue state, or the callback refuses to use it.
    if (body.state) await complete(body.state);

    expectNoExchangeAndNoWrite();
  });

  it('case 6: a token update that throws is not reported as success', async () => {
    const state = await issuedState();
    mocks.tokenUpdate = 'throw';

    const { payload } = await complete(state);

    expect(payload.success).toBe(false);
    expect(mocks.configureGmail).not.toHaveBeenCalled();
    expect(mocks.rows.email_providers[0].status).toBe('disconnected');
  });

  it('case 6: a token update that changes zero rows is not reported as success', async () => {
    const state = await issuedState();
    mocks.tokenUpdate = 'zero';

    const { payload } = await complete(state);

    expect(payload.success).toBe(false);
    expect(mocks.configureGmail).not.toHaveBeenCalled();
    expect(mocks.rows.email_providers[0].status).toBe('disconnected');
  });

  it('case 7: a response without a refresh token keeps the one issued to the same client', async () => {
    mocks.axiosPost.mockResolvedValue({ data: { access_token: 'AT-SECRET-value', expires_in: 3600 } });
    const state = await issuedState();

    const { payload } = await complete(state);

    expect(config().refresh_token).toBe('stored-refresh');
    expect(config().access_token).toBe('AT-SECRET-value');
    expect(payload.success).toBe(true);
  });
});

/** Only the listed permission is granted. */
const grantOnly = (granted: string) =>
  mocks.hasPermission.mockImplementation(async (_user: unknown, resource: string, action: string) =>
    `${resource}:${action}` === granted
  );

describe('Gmail OAuth callback: authorization and bindings', () => {
  it('needs ticket_settings:update and no system_settings permission', async () => {
    grantOnly('ticket_settings:update');
    expect((await complete(await issuedState())).payload).toEqual({
      type: 'oauth-callback', provider: 'google', success: true, providerId: 'prov1',
    });
  });

  it('re-checks the permission at callback time', async () => {
    const state = await issuedState();
    grantOnly('system_settings:update');
    expect((await complete(state)).payload).toMatchObject({ success: false, error: 'forbidden' });
    expectNoExchangeAndNoWrite();
  });

  it('denies a client-portal user even when the permission check passes', async () => {
    const state = await issuedState();
    mocks.user = { ...mocks.user, user_type: 'client' };
    expect((await complete(state)).payload).toMatchObject({ success: false, error: 'forbidden' });
    expectNoExchangeAndNoWrite();
  });

  it('rejects a session in another tenant', async () => {
    const state = await issuedState();
    mocks.user = { ...mocks.user, tenant: 't2' };
    expect((await complete(state)).payload).toMatchObject({ success: false, error: 'tenant_mismatch' });
    expectNoExchangeAndNoWrite();
  });

  it('rejects an expired state', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const state = await issuedState();
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      expect((await complete(state)).payload).toMatchObject({ success: false, error: 'invalid_state' });
      expectNoExchangeAndNoWrite();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a signed state that names no provider', async () => {
    const state = await issueGoogleEmailOAuthState({
      tenant: 't1', userId: 'u1', clientId: 'client-1', redirectUri: REDIRECT,
    });
    expect((await complete(state)).payload).toMatchObject({ success: false, error: 'provider_mismatch' });
    expectNoExchangeAndNoWrite();
  });

  it('rejects a changed OAuth client', async () => {
    const state = await issuedState();
    mocks.resolveClient.mockResolvedValue({ clientId: 'client-2', clientSecret: 'client-secret' });
    expect((await complete(state)).payload).toMatchObject({ success: false, error: 'client_mismatch' });
    expectNoExchangeAndNoWrite();
  });

  it.each([
    ['was deleted', () => { mocks.rows.email_providers = []; }],
    ['is not a Google provider', () => { mocks.rows.email_providers[0].provider_type = 'microsoft'; }],
    ['belongs to another tenant', () => { mocks.rows.email_providers[0].tenant = 't2'; }],
  ])('rejects a provider that %s', async (_label, mutate) => {
    const state = await issuedState();
    mutate();
    expect((await complete(state)).payload).toMatchObject({ success: false, error: 'provider_mismatch' });
    expectNoExchangeAndNoWrite();
  });

  it('rejects a redirect URI that is no longer the canonical one', async () => {
    const state = await issuedState();
    process.env.NEXT_PUBLIC_BASE_URL = 'https://moved.example.test';
    expect((await complete(state)).payload).toMatchObject({ success: false, error: 'redirect_mismatch' });
    expectNoExchangeAndNoWrite();
  });

  it.each([
    ['another client', { client_id: 'client-old' }],
    ['an unknown client', { client_id: null }],
    ['no client, having no token', { refresh_token: null }],
  ])('asks for a reconnect when the stored refresh token is from %s', async (_label, stored) => {
    Object.assign(config(), stored);
    const before = { ...config() };
    mocks.axiosPost.mockResolvedValue({ data: { access_token: 'AT-SECRET-value', expires_in: 3600 } });

    const { payload } = await complete(await issuedState());

    expect(payload).toMatchObject({ success: false, error: 'reconnect_required' });
    expect(config()).toEqual(before);
    expect(mocks.writes).toEqual([]);
    expect(mocks.configureGmail).not.toHaveBeenCalled();
  });

  it('logs no token when the save fails', async () => {
    const state = await issuedState();
    mocks.tokenUpdate = 'throw';

    const { payload, decoded } = await complete(state);

    expect(payload).toMatchObject({ success: false, error: 'persistence_failed' });
    const logged = (['log', 'warn', 'error'] as const)
      .flatMap((method) => vi.mocked(console[method]).mock.calls)
      .flat()
      .map((value) => (value instanceof Error ? `${value.message} ${value.stack}` : JSON.stringify(value)))
      .join('\n');
    expect(logged).toContain('08006');
    for (const text of [logged, decoded]) {
      expect(text).not.toContain('AT-SECRET-value');
      expect(text).not.toContain('RT-SECRET-value');
    }
  });
});

describe('Google initiate route', () => {
  async function expectRefused(body: Record<string, unknown>, status: number) {
    const result = await initiateRequest(body);
    expect(result.status).toBe(status);
    expect(result.body).not.toHaveProperty('state');
    expect(result.body).not.toHaveProperty('authUrl');
  }

  it('returns a signed state and sends the same value to Google', async () => {
    const { body } = await initiateRequest();
    expect(body.state.split('.')).toHaveLength(2);
    expect(new URL(body.authUrl).searchParams.get('state')).toBe(body.state);
    expect(new URL(body.authUrl).searchParams.get('redirect_uri')).toBe(REDIRECT);
  });

  it('uses the canonical redirect URI when none is given', async () => {
    const { body } = await initiateRequest({ redirectUri: undefined });
    expect(new URL(body.authUrl).searchParams.get('redirect_uri')).toBe(REDIRECT);
  });

  it('requires a provider ID', async () => {
    await expectRefused({ providerId: undefined }, 400);
  });

  it('refuses a Microsoft provider ID', async () => {
    mocks.rows.email_providers[0].provider_type = 'microsoft';
    await expectRefused({}, 400);
  });

  it('refuses a provider ID from another tenant', async () => {
    mocks.rows.email_providers[0].tenant = 't2';
    await expectRefused({}, 400);
  });

  it('refuses a foreign redirect URI', async () => {
    await expectRefused({ redirectUri: 'https://evil.example/api/auth/google/callback' }, 400);
  });

  it('refuses a client-portal user and a user without ticket_settings:update', async () => {
    mocks.user = { ...mocks.user, user_type: 'client' };
    await expectRefused({}, 403);
    mocks.user = { ...mocks.user, user_type: 'internal' };
    grantOnly('system_settings:update');
    await expectRefused({}, 403);
  });

  it('fails instead of issuing unsigned state when there is no signing secret', async () => {
    delete process.env.NEXTAUTH_SECRET;
    await expectRefused({}, 500);
  });
});
