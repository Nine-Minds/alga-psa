import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** F009 (T004): the signed consent request is bound to the session that was shown the consent page. */
const getSession = vi.fn();
const upsertGrant = vi.fn(async () => 'grant-1');
const issueAuthCode = vi.fn(async () => 'code-1');
vi.mock('@alga-psa/auth', () => ({ getSession: (...a: unknown[]) => getSession(...a) }));
vi.mock('@ee/lib/mcp/oauth/clients', () => ({
  resolveClient: vi.fn(async () => ({ clientId: 'https://c.example/meta', clientName: 'C', redirectUris: ['https://c.example/cb'] })),
  validateRedirectUri: vi.fn(() => true),
  ClientResolutionError: class extends Error {},
}));
vi.mock('@ee/lib/mcp/oauth/grants', async (orig) => ({
  ...(await orig<typeof import('@ee/lib/mcp/oauth/grants')>()),
  upsertGrant: (...a: unknown[]) => upsertGrant(...(a as [])),
  issueAuthCode: (...a: unknown[]) => issueAuthCode(...(a as [])),
}));

import { completeAuthorize, signAuthRequest, type AuthorizeParams } from '@ee/lib/mcp/oauth/authServer';

const params: AuthorizeParams = {
  responseType: 'code', clientId: 'https://c.example/meta', redirectUri: 'https://c.example/cb', state: 's',
  codeChallenge: 'x', codeChallengeMethod: 'S256', scope: 'mcp', resource: null,
};
const session = (id: string, tenant = 't1') => getSession.mockResolvedValue({ user: { id, tenant } });

beforeAll(() => { process.env.NEXTAUTH_SECRET = 'test-secret-for-mcp-oauth'; });
beforeEach(() => { vi.clearAllMocks(); });

describe('consent request session binding', () => {
  it('rejects an unbound or other-user signed request and issues no code', async () => {
    session('victim');
    for (const blob of [signAuthRequest(params), signAuthRequest(params, { userId: 'attacker', tenant: 't1' }), signAuthRequest(params, { userId: 'victim', tenant: 't2' })]) {
      const r = await completeAuthorize('https://psa.example', blob, true);
      expect(r.kind).toBe('error');
    }
    expect(issueAuthCode).not.toHaveBeenCalled();
    expect(upsertGrant).not.toHaveBeenCalled();
  });

  it('accepts the request minted for the same session', async () => {
    session('victim');
    const r = await completeAuthorize('https://psa.example', signAuthRequest(params, { userId: 'victim', tenant: 't1' }), true);
    expect(r.kind).toBe('redirect');
    expect(issueAuthCode).toHaveBeenCalledTimes(1);
  });
});
