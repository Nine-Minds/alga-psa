import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The connector holds one bot identity per app id + directory id. On a
 * deployment that resolves credentials from each tenant's Microsoft profile
 * that is more than one identity in a single process, so the token cache and
 * the in-flight de-duplication must be keyed by identity (T007), and a secret
 * Microsoft rejects must be re-read rather than cached forever (T008).
 */

const hoisted = vi.hoisted(() => {
  const state = {
    // tenant -> { appId, directoryId, password }
    profiles: new Map<string, { appId: string; directoryId: string; password: string }>(),
    profileReads: 0,
  };
  return {
    state,
    resolveBotCredentialsMock: vi.fn(async (tenant?: string | null) => {
      const profile = tenant ? state.profiles.get(tenant) : undefined;
      if (!profile) return null;
      state.profileReads += 1;
      return {
        appId: profile.appId,
        tenantId: profile.directoryId,
        password: profile.password,
        source: 'profile' as const,
      };
    }),
    evictProfileBotCredentialsMock: vi.fn(),
  };
});

vi.mock('../teamsBotCredentials', () => ({
  resolveBotCredentials: hoisted.resolveBotCredentialsMock,
  evictProfileBotCredentials: hoisted.evictProfileBotCredentialsMock,
}));

const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

let fetchMock: ReturnType<typeof vi.fn>;

function tokenResponse(token: string): Response {
  return new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function activityResponse(status: number): Response {
  return new Response('{}', { status, statusText: status === 401 ? 'Unauthorized' : 'OK' });
}

function tokenCalls(): Array<{ clientId: string | null; secret: string | null; url: string }> {
  return fetchMock.mock.calls
    .map(([url, init]) => ({ url: String(url), init: (init ?? {}) as RequestInit }))
    .filter((call) => call.url.includes('/oauth2/v2.0/token'))
    .map((call) => {
      const body = new URLSearchParams(String(call.init.body));
      return { clientId: body.get('client_id'), secret: body.get('client_secret'), url: call.url };
    });
}

function activityBearers(): string[] {
  return fetchMock.mock.calls
    .map(([url, init]) => ({ url: String(url), init: (init ?? {}) as RequestInit }))
    .filter((call) => !call.url.includes('/oauth2/v2.0/token'))
    .map((call) => String((call.init.headers as Record<string, string>).Authorization));
}

async function loadConnector(): Promise<typeof import('../teamsBotConnector')> {
  return import('../teamsBotConnector');
}

beforeEach(() => {
  vi.resetModules();
  hoisted.state.profiles = new Map([
    [TENANT_A, { appId: 'app-a', directoryId: 'directory-a', password: 'secret-a' }],
    [TENANT_B, { appId: 'app-b', directoryId: 'directory-b', password: 'secret-b' }],
  ]);
  hoisted.state.profileReads = 0;
  hoisted.resolveBotCredentialsMock.mockClear();
  hoisted.evictProfileBotCredentialsMock.mockClear();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('bot connector identity isolation', () => {
  it('T007: mints and caches a separate token per identity', async () => {
    const connector = await loadConnector();
    fetchMock
      .mockResolvedValueOnce(tokenResponse('token-a'))
      .mockResolvedValueOnce(activityResponse(200))
      .mockResolvedValueOnce(tokenResponse('token-b'))
      .mockResolvedValueOnce(activityResponse(200))
      // Tenant A again: served from its own cache entry, no third token call.
      .mockResolvedValueOnce(activityResponse(200));

    const send = (tenant: string) =>
      connector.sendBotActivity({
        tenant,
        serviceUrl: SERVICE_URL,
        conversationId: `conversation-${tenant}`,
        activity: { type: 'message', text: 'hello' },
      });

    await expect(send(TENANT_A)).resolves.toEqual({ status: 'sent' });
    await expect(send(TENANT_B)).resolves.toEqual({ status: 'sent' });
    await expect(send(TENANT_A)).resolves.toEqual({ status: 'sent' });

    expect(tokenCalls().map((call) => call.clientId)).toEqual(['app-a', 'app-b']);
    expect(tokenCalls().map((call) => call.url)).toEqual([
      'https://login.microsoftonline.com/directory-a/oauth2/v2.0/token',
      'https://login.microsoftonline.com/directory-b/oauth2/v2.0/token',
    ]);
    // Tenant A never sends tenant B's token and vice versa.
    expect(activityBearers()).toEqual(['Bearer token-a', 'Bearer token-b', 'Bearer token-a']);
  });

  it('T007: concurrent sends for one identity share a single token request', async () => {
    const connector = await loadConnector();
    let releaseToken: (value: Response) => void = () => {};
    const pendingToken = new Promise<Response>((resolve) => {
      releaseToken = resolve;
    });
    fetchMock.mockImplementation((url: unknown) =>
      String(url).includes('/oauth2/v2.0/token')
        ? pendingToken
        : Promise.resolve(activityResponse(200))
    );

    const sends = Promise.all([
      connector.sendBotActivity({
        tenant: TENANT_A,
        serviceUrl: SERVICE_URL,
        conversationId: 'conversation-1',
        activity: { type: 'message', text: 'one' },
      }),
      connector.sendBotActivity({
        tenant: TENANT_A,
        serviceUrl: SERVICE_URL,
        conversationId: 'conversation-2',
        activity: { type: 'message', text: 'two' },
      }),
    ]);

    releaseToken(tokenResponse('token-a'));
    await expect(sends).resolves.toEqual([{ status: 'sent' }, { status: 'sent' }]);

    expect(tokenCalls()).toHaveLength(1);
    expect(activityBearers()).toEqual(['Bearer token-a', 'Bearer token-a']);
  });

  it('T008: a token endpoint rejection evicts the cached profile so the next send re-reads the rotated secret', async () => {
    const connector = await loadConnector();
    fetchMock
      // First send: Microsoft rejects the stale secret at the token endpoint.
      .mockResolvedValueOnce(new Response('AADSTS7000215', { status: 401, statusText: 'Unauthorized' }))
      // Second send, after the admin rotated the profile secret.
      .mockResolvedValueOnce(tokenResponse('token-after-rotation'))
      .mockResolvedValueOnce(activityResponse(200));

    const send = () =>
      connector.sendBotActivity({
        tenant: TENANT_A,
        serviceUrl: SERVICE_URL,
        conversationId: 'conversation-1',
        activity: { type: 'message', text: 'hello' },
      });

    await expect(send()).rejects.toThrow(/Failed to acquire Bot Framework token/);
    expect(hoisted.evictProfileBotCredentialsMock).toHaveBeenCalledWith(TENANT_A);

    hoisted.state.profiles.set(TENANT_A, {
      appId: 'app-a',
      directoryId: 'directory-a',
      password: 'rotated-secret-a',
    });

    await expect(send()).resolves.toEqual({ status: 'sent' });
    expect(tokenCalls().map((call) => call.secret)).toEqual(['secret-a', 'rotated-secret-a']);
  });

  it('T008: a second activity 401 drops both the token and the cached profile credentials', async () => {
    const connector = await loadConnector();
    fetchMock
      .mockResolvedValueOnce(tokenResponse('token-a'))
      .mockResolvedValueOnce(activityResponse(401))
      .mockResolvedValueOnce(tokenResponse('token-a-again'))
      .mockResolvedValueOnce(activityResponse(401));

    await expect(
      connector.sendBotActivity({
        tenant: TENANT_A,
        serviceUrl: SERVICE_URL,
        conversationId: 'conversation-1',
        activity: { type: 'message', text: 'hello' },
      })
    ).rejects.toMatchObject({ name: 'BotConnectorRequestError', status: 401 });

    expect(hoisted.evictProfileBotCredentialsMock).toHaveBeenCalledWith(TENANT_A);
  });

  it('skips the send with the unconfigured reason when nothing resolves for the tenant', async () => {
    const connector = await loadConnector();

    await expect(
      connector.sendBotActivity({
        tenant: 'tenant-without-profile',
        serviceUrl: SERVICE_URL,
        conversationId: 'conversation-1',
        activity: { type: 'message', text: 'hello' },
      })
    ).resolves.toEqual({ status: 'skipped', reason: 'teams_bot_credentials_not_configured' });

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
