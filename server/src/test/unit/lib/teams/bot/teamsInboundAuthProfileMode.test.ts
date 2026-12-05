import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

/**
 * Profile-mode inbound verification (T009-T012). With no `TEAMS_BOT_APP_*`
 * variables the accepted audience is pinned from the active Teams integrations'
 * selected Microsoft profiles before any tenant work happens, and the matched
 * tenant set then bounds which PSA tenant the activity may resolve to.
 */

const hoisted = vi.hoisted(() => {
  const state = {
    identities: [] as Array<{ tenant: string; clientId: string }>,
  };
  return {
    state,
    listActiveTeamsBotIdentitiesMock: vi.fn(async () => state.identities),
  };
});

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials', async (importOriginal) => {
  const original = await importOriginal<
    typeof import('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials')
  >();
  return {
    ...original,
    // Only the audience lookup is faked; precedence and the capability check
    // stay real so the env-mode regression below exercises the shipped path.
    listActiveTeamsBotIdentities: hoisted.listActiveTeamsBotIdentitiesMock,
  };
});

import {
  authenticateTeamsInboundRequest,
  verifyTeamsInboundActivity,
} from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsInboundAuth';
import { resetTeamsBotJwksCacheForTests } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotJwtVerifier';

const BOT_FRAMEWORK_ISSUER = 'https://api.botframework.com';
const OPENID_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
const JWKS_URL = 'https://login.botframework.com/v1/keys.json';
const TRUSTED_SERVICE_URL = 'https://smba.trafficmanager.net/amer';
const KEY_ID = 'teams-profile-mode-test-key';

const TENANT_A = '11111111-1111-1111-1111-111111111111';
const TENANT_B = '22222222-2222-2222-2222-222222222222';
const CLIENT_A = 'client-a-0001';
const CLIENT_B = 'client-b-0002';

let signingKey: Awaited<ReturnType<typeof generateKeyPair>>;
let rogueKey: Awaited<ReturnType<typeof generateKeyPair>>;
let jwksDocument: { keys: Record<string, unknown>[] };

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

async function mintToken(
  options: { audience?: string; issuer?: string; key?: unknown; claims?: Record<string, unknown> } = {}
): Promise<string> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  return new SignJWT({ serviceurl: TRUSTED_SERVICE_URL, ...(options.claims || {}) })
    .setProtectedHeader({ alg: 'RS256', kid: KEY_ID })
    .setIssuer(options.issuer ?? BOT_FRAMEWORK_ISSUER)
    .setAudience(options.audience ?? CLIENT_A)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + 3600)
    .sign((options.key ?? signingKey.privateKey) as CryptoKey);
}

function buildActivity(overrides: Record<string, unknown> = {}) {
  return {
    type: 'message',
    serviceUrl: TRUSTED_SERVICE_URL,
    from: { aadObjectId: 'aad-user-1' },
    channelData: { tenant: { id: 'entra-tenant-1' } },
    ...overrides,
  };
}

function buildRequest(token: string | null, body: unknown): Request {
  return new Request('https://example.test/api/teams/bot/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('Teams inbound verification in Microsoft-profile mode', () => {
  beforeAll(async () => {
    signingKey = await generateKeyPair('RS256');
    rogueKey = await generateKeyPair('RS256');
    const publicJwk = await exportJWK(signingKey.publicKey);
    jwksDocument = { keys: [{ ...publicJwk, kid: KEY_ID, alg: 'RS256', use: 'sig' }] };
  });

  beforeEach(() => {
    hoisted.state.identities = [{ tenant: TENANT_A, clientId: CLIENT_A }];
    hoisted.listActiveTeamsBotIdentitiesMock.mockClear();
    resetTeamsBotJwksCacheForTests();
    vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
    vi.stubEnv('TEAMS_BOT_APP_ID', '');
    vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', '');
    vi.stubEnv('TEAMS_BOT_APP_PASSWORD', '');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) => {
        const href = String(url);
        if (href === OPENID_URL) {
          return jsonResponse({ jwks_uri: JWKS_URL, issuer: BOT_FRAMEWORK_ISSUER });
        }
        if (href === JWKS_URL) {
          return jsonResponse(jwksDocument);
        }
        throw new Error(`Unexpected fetch during test: ${href}`);
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('T009: env mode is unchanged and performs no audience lookup', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', '');
    vi.stubEnv('TEAMS_BOT_APP_ID', CLIENT_B);
    vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', 'env-directory');
    vi.stubEnv('TEAMS_BOT_APP_PASSWORD', 'env-secret');

    const verified = await verifyTeamsInboundActivity({
      authorizationHeader: `Bearer ${await mintToken({ audience: CLIENT_B })}`,
      activity: buildActivity(),
    });
    expect(verified.status).toBe('verified');
    if (verified.status === 'verified') {
      // No per-tenant restriction when the deployment has a single identity.
      expect(verified.identity.allowedPsaTenants).toBeNull();
    }

    // A token for some other audience is still rejected, and the profile
    // audience lookup is never consulted in either case.
    const rejected = await verifyTeamsInboundActivity({
      authorizationHeader: `Bearer ${await mintToken({ audience: CLIENT_A })}`,
      activity: buildActivity(),
    });
    expect(rejected.status).toBe('rejected');
    expect(hoisted.listActiveTeamsBotIdentitiesMock).not.toHaveBeenCalled();
  });

  it('T009: hosted with the variables unset stays unconfigured without an audience lookup', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', '');

    const result = await verifyTeamsInboundActivity({
      authorizationHeader: `Bearer ${await mintToken()}`,
      activity: buildActivity(),
    });
    expect(result).toEqual({ status: 'unconfigured', reason: 'bot_credentials_not_configured' });
    expect(hoisted.listActiveTeamsBotIdentitiesMock).not.toHaveBeenCalled();
  });

  it('T010: a correctly signed token for a selected profile client id verifies and carries the matched tenant', async () => {
    const result = await verifyTeamsInboundActivity({
      authorizationHeader: `Bearer ${await mintToken({ audience: CLIENT_A, claims: { oid: 'aad-user-1', tid: 'entra-tenant-1' } })}`,
      activity: buildActivity(),
    });

    expect(result.status).toBe('verified');
    if (result.status === 'verified') {
      expect(result.identity.allowedPsaTenants).toEqual([TENANT_A]);
      expect(result.identity.payload.aud).toBe(CLIENT_A);
      expect(result.identity.microsoftUserId).toBe('aad-user-1');
    }
  });

  it('T010: the signature is still verified against the Bot Framework keys in profile mode', async () => {
    const result = await verifyTeamsInboundActivity({
      authorizationHeader: `Bearer ${await mintToken({ audience: CLIENT_A, key: rogueKey.privateKey })}`,
      activity: buildActivity(),
    });
    expect(result.status).toBe('rejected');

    const wrongIssuer = await verifyTeamsInboundActivity({
      authorizationHeader: `Bearer ${await mintToken({ audience: CLIENT_A, issuer: 'https://evil.example.com' })}`,
      activity: buildActivity(),
    });
    expect(wrongIssuer.status).toBe('rejected');
  });

  it('T011: a token for an audience no active integration selects is rejected', async () => {
    const result = await verifyTeamsInboundActivity({
      authorizationHeader: `Bearer ${await mintToken({ audience: 'some-other-bot-app' })}`,
      activity: buildActivity(),
    });
    expect(result).toEqual({ status: 'rejected', reason: 'bot_audience_not_recognized' });
  });

  it('T011: with no active integrations at all the route fails closed with 403', async () => {
    hoisted.state.identities = [];

    const result = await authenticateTeamsInboundRequest(
      buildRequest(await mintToken(), buildActivity()),
      'bot'
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
      const body = await result.response.json();
      expect(body).toMatchObject({ error: 'bot_connector_not_configured' });
      // Appliance guidance names the profile, not variables the admin cannot set.
      expect(body.message).toContain('Microsoft profile');
      expect(body.message).not.toContain('TEAMS_BOT_APP_ID');
    }
  });

  it('T012: the matched tenant set bounds the activity, so tenant B is unreachable with tenant A\'s token', async () => {
    hoisted.state.identities = [
      { tenant: TENANT_A, clientId: CLIENT_A },
      { tenant: TENANT_B, clientId: CLIENT_B },
    ];

    const result = await authenticateTeamsInboundRequest(
      buildRequest(await mintToken({ audience: CLIENT_A }), buildActivity()),
      'bot'
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.identity.allowedPsaTenants).toEqual([TENANT_A]);
      expect(result.identity.allowedPsaTenants).not.toContain(TENANT_B);
    }
  });

  it('T023: a case-different audience matches the profile and verifies against the token\'s own audience', async () => {
    const result = await verifyTeamsInboundActivity({
      authorizationHeader: `Bearer ${await mintToken({ audience: CLIENT_A.toUpperCase() })}`,
      activity: buildActivity(),
    });
    // App ids are case-insensitive GUIDs and the identity match treats them so.
    // jose compares the audience exactly, so the signature is verified against
    // the token's own claim — otherwise a client id stored in a different
    // casing would give green diagnostics and a bot that rejects everything.
    expect(result.status).toBe('verified');
    if (result.status === 'verified') {
      expect(result.identity.allowedPsaTenants).toEqual([TENANT_A]);
    }
  });

  it('rejects a request with no bearer token before any audience lookup', async () => {
    const result = await verifyTeamsInboundActivity({
      authorizationHeader: null,
      activity: buildActivity(),
    });
    expect(result).toEqual({ status: 'rejected', reason: 'missing_bearer_token' });
    expect(hoisted.listActiveTeamsBotIdentitiesMock).not.toHaveBeenCalled();
  });
});
