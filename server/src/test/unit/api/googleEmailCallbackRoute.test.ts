import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { SECRET, nonces, getCurrentUserMock, hasPermissionMock, axiosPostMock, resolveClientMock, providerRows, updates } = vi.hoisted(() => ({
  SECRET: 'google-state-secret',
  nonces: new Set<string>(),
  getCurrentUserMock: vi.fn(),
  hasPermissionMock: vi.fn(),
  axiosPostMock: vi.fn(),
  resolveClientMock: vi.fn(),
  providerRows: {} as Record<string, any>,
  updates: [] as any[],
}));

vi.mock('@alga-psa/integrations/utils/oauth/oauthNonceStore', () => ({
  getOAuthStateSigningSecret: async () => SECRET,
  storeOAuthNonce: async (_ns: string, n: string) => void nonces.add(n),
  consumeOAuthNonce: async (_ns: string, n: string) => nonces.delete(n),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: hasPermissionMock }));
// The shared provider-mutation gate (internal user + ticket_settings:update) reads the same permission mock.
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: hasPermissionMock }));
vi.mock('axios', () => ({ default: { post: axiosPostMock } }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({ getAppSecret: async () => null }) }));
vi.mock('@alga-psa/shared/services/email/providers/googleMailboxOAuthClient', () => ({
  resolveGoogleMailboxOAuthClient: resolveClientMock,
}));
vi.mock('@alga-psa/integrations/actions/email-actions/configureGmailProvider', () => ({
  configureGmailProvider: vi.fn(async () => ({})),
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (name: string) => {
      const chain: any = {
        _where: null,
        where(w: any) { this._where = w; return this; },
        select() { return this; },
        async first() { return name === 'email_providers' ? providerRows[this._where?.id] ?? null : { project_id: null }; },
        async update(v: any) { updates.push({ name, v }); return 1; },
      };
      return chain;
    },
  }),
}));
vi.mock('../../../lib/db', () => ({
  createTenantKnex: async () => ({ knex: { fn: { now: () => 'now' } } }),
  runWithTenant: async (_t: string, fn: () => Promise<unknown>) => fn(),
}));

import { GET } from '../../../app/api/auth/google/callback/route';
import { issueGoogleEmailOAuthState } from '@alga-psa/integrations/utils/email/googleEmailOAuthState';

const REDIRECT = 'https://psa.example/api/auth/google/callback';

function payloadOf(html: string): Record<string, any> {
  const m = /atob\('([^']+)'\)/.exec(html)!;
  return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
}

async function run(state: string) {
  const res = await GET(new NextRequest(`https://psa.example/api/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`));
  const html = await res.text();
  return { html, payload: payloadOf(html) };
}

async function issue(overrides: Record<string, string | undefined> = {}) {
  return issueGoogleEmailOAuthState({
    tenant: 't1', userId: 'u1', providerId: 'prov1', clientId: 'client-1', redirectUri: REDIRECT, ...overrides,
  } as any);
}

describe('Google email OAuth callback (F028/F029, T014/T023)', () => {
  beforeEach(() => {
    nonces.clear();
    updates.length = 0;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const k of Object.keys(providerRows)) delete providerRows[k];
    providerRows.prov1 = { id: 'prov1', tenant: 't1', provider_type: 'google' };
    getCurrentUserMock.mockReset().mockResolvedValue({ user_id: 'u1', tenant: 't1', user_type: 'internal' });
    hasPermissionMock.mockReset().mockResolvedValue(true);
    resolveClientMock.mockReset().mockResolvedValue({ clientId: 'client-1', clientSecret: 'secret-1' });
    axiosPostMock.mockReset().mockResolvedValue({ data: { access_token: 'AT-SECRET', refresh_token: 'RT-SECRET', expires_in: 3600 } });
  });

  function expectNothingHappened() {
    expect(axiosPostMock).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  }

  it('a valid signed flow persists tokens and tells the opener only status, to an exact origin', async () => {
    const { html, payload } = await run(await issue());
    expect(payload).toEqual({ type: 'oauth-callback', provider: 'google', success: true, providerId: 'prov1' });
    expect(html).not.toContain("'*'");
    expect(html).not.toContain('AT-SECRET');
    expect(html).not.toContain('RT-SECRET');
    expect(html).toContain('window.location.origin');
    expect(updates.some((u) => u.name === 'google_email_provider_config' && u.v.access_token === 'AT-SECRET')).toBe(true);
    expect(axiosPostMock.mock.calls[0][1]).toContain(`redirect_uri=${encodeURIComponent(REDIRECT)}`);
  });

  it('rejects forged unsigned base64 state', async () => {
    const forged = Buffer.from(JSON.stringify({ tenant: 't1', providerId: 'prov1', redirectUri: REDIRECT })).toString('base64');
    const { payload } = await run(forged);
    expect(payload).toMatchObject({ success: false, error: 'invalid_state' });
    expectNothingHappened();
  });

  it('rejects a replayed state', async () => {
    const state = await issue();
    expect((await run(state)).payload.success).toBe(true);
    axiosPostMock.mockClear();
    updates.length = 0;
    const second = await run(state);
    expect(second.payload).toMatchObject({ success: false, error: 'replayed_state' });
    expectNothingHappened();
  });

  it('rejects state bound to a different user than the session user', async () => {
    getCurrentUserMock.mockResolvedValue({ user_id: 'other', tenant: 't1', user_type: 'internal' });
    expect((await run(await issue())).payload).toMatchObject({ success: false, error: 'user_mismatch' });
    expectNothingHappened();
  });

  it('rejects a session in another tenant', async () => {
    getCurrentUserMock.mockResolvedValue({ user_id: 'u1', tenant: 't2', user_type: 'internal' });
    expect((await run(await issue())).payload).toMatchObject({ success: false, error: 'tenant_mismatch' });
    expectNothingHappened();
  });

  it('rejects a caller without system_settings update at callback time', async () => {
    hasPermissionMock.mockResolvedValue(false);
    expect((await run(await issue())).payload).toMatchObject({ success: false, error: 'forbidden' });
    expect(hasPermissionMock).toHaveBeenCalledWith(expect.anything(), 'system_settings', 'update');
    expectNothingHappened();
  });

  it('rejects a client-portal user even with a valid signed state', async () => {
    getCurrentUserMock.mockResolvedValue({ user_id: 'u1', tenant: 't1', user_type: 'client' });
    expect((await run(await issue())).payload).toMatchObject({ success: false, error: 'forbidden' });
    expectNothingHappened();
  });

  it('rejects an internal user who lacks ticket_settings update (provider mutation authority)', async () => {
    hasPermissionMock.mockImplementation(async (_u: unknown, resource: string) => resource !== 'ticket_settings');
    expect((await run(await issue())).payload).toMatchObject({ success: false, error: 'forbidden' });
    expect(hasPermissionMock).toHaveBeenCalledWith(expect.anything(), 'ticket_settings', 'update', expect.anything());
    expectNothingHappened();
  });

  it('refuses when the permission lookup itself fails', async () => {
    hasPermissionMock.mockImplementation(async (_u: unknown, resource: string) => {
      if (resource === 'ticket_settings') throw new Error('lookup failed');
      return true;
    });
    expect((await run(await issue())).payload).toMatchObject({ success: false, error: 'forbidden' });
    expectNothingHappened();
  });

  it('rejects state signed for a different client id before any token exchange (T023)', async () => {
    const state = await issue({ clientId: 'old-client' });
    expect((await run(state)).payload).toMatchObject({ success: false, error: 'client_mismatch' });
    expectNothingHappened();
  });

  it('rejects a provider that is another type or no longer exists', async () => {
    providerRows.prov1 = { id: 'prov1', tenant: 't1', provider_type: 'microsoft' };
    expect((await run(await issue())).payload).toMatchObject({ success: false, error: 'provider_mismatch' });
    delete providerRows.prov1;
    expect((await run(await issue())).payload).toMatchObject({ success: false, error: 'provider_mismatch' });
    expectNothingHappened();
  });

  it('rejects an expired state', async () => {
    vi.useFakeTimers();
    try {
      const state = await issue();
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      expect((await run(state)).payload).toMatchObject({ success: false, error: 'invalid_state' });
      expectNothingHappened();
    } finally {
      vi.useRealTimers();
    }
  });
});
