import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * T016: the workflow runtime resolves bot credentials by the same rules as the
 * Teams package — environment variables first, then (only where the deployment
 * capability allows it) the Microsoft profile the workflow's tenant selected
 * for Teams. `createChannelConversation` must post as the resolved app id.
 */

const hoisted = vi.hoisted(() => {
  const state = { secrets: new Map<string, string>(), secretReads: 0 };
  return {
    state,
    getTenantSecretMock: vi.fn(async (tenant: string, ref: string) => {
      state.secretReads += 1;
      return state.secrets.get(`${tenant}:${ref}`) ?? null;
    }),
  };
});

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getTenantSecret: hoisted.getTenantSecretMock }),
}));

const TENANT = 'tenant-1';
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';
const CONTEXT = {
  appId: 'teams-app-guid',
  baseUrl: 'https://psa.example.com',
  profile: {
    clientId: 'profile-client-1',
    tenantAuthority: 'profile-directory-1',
    clientSecretRef: 'teams_profile_secret',
  },
};

let fetchMock: ReturnType<typeof vi.fn>;

function tokenResponse(token: string): Response {
  return new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function calls() {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    init: (init ?? {}) as RequestInit,
  }));
}

function tokenRequests() {
  return calls()
    .filter((call) => call.url.includes('/oauth2/v2.0/token'))
    .map((call) => {
      const body = new URLSearchParams(String(call.init.body));
      return { url: call.url, clientId: body.get('client_id'), secret: body.get('client_secret') };
    });
}

async function loadSupport(): Promise<typeof import('../teamsWorkflowRuntimeSupport')> {
  return import('../teamsWorkflowRuntimeSupport');
}

beforeEach(() => {
  vi.resetModules();
  hoisted.state.secrets = new Map([[`${TENANT}:teams_profile_secret`, 'profile-secret-1']]);
  hoisted.state.secretReads = 0;
  hoisted.getTenantSecretMock.mockClear();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('TEAMS_BOT_APP_ID', '');
  vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', '');
  vi.stubEnv('TEAMS_BOT_APP_PASSWORD', '');
  vi.stubEnv('DEPLOYMENT_PROFILE', 'appliance');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Teams workflow runtime bot credentials', () => {
  it('T016: resolves the workflow tenant profile and posts channel conversations as that app id', async () => {
    const support = await loadSupport();
    fetchMock
      .mockResolvedValueOnce(tokenResponse('profile-token'))
      .mockResolvedValueOnce(jsonResponse({ id: '19:abc;messageid=1', activityId: 'act-1' }));

    await expect(
      support.createChannelConversation({
        tenantId: TENANT,
        context: CONTEXT,
        serviceUrl: SERVICE_URL,
        channelId: '19:abc@thread.tacv2',
        text: 'New critical alert',
      })
    ).resolves.toEqual({ conversationId: '19:abc;messageid=1', activityId: 'act-1' });

    expect(tokenRequests()).toEqual([
      {
        url: 'https://login.microsoftonline.com/profile-directory-1/oauth2/v2.0/token',
        clientId: 'profile-client-1',
        secret: 'profile-secret-1',
      },
    ]);

    const conversationCall = calls().find((call) => call.url.endsWith('/v3/conversations'));
    expect(JSON.parse(String(conversationCall?.init.body))).toMatchObject({
      bot: { id: '28:profile-client-1' },
      channelData: { channel: { id: '19:abc@thread.tacv2' } },
    });
  });

  it('T016: the environment variables win over the profile and cost no secret read', async () => {
    vi.stubEnv('TEAMS_BOT_APP_ID', 'env-bot-app');
    vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', 'env-bot-directory');
    vi.stubEnv('TEAMS_BOT_APP_PASSWORD', 'env-bot-secret');

    const support = await loadSupport();
    fetchMock
      .mockResolvedValueOnce(tokenResponse('env-token'))
      .mockResolvedValueOnce(jsonResponse({ id: 'activity-1' }));

    await expect(
      support.sendConversationMessage({
        tenantId: TENANT,
        context: CONTEXT,
        serviceUrl: SERVICE_URL,
        conversationId: 'conv-1',
        text: 'Ticket #42 escalated',
      })
    ).resolves.toEqual({ activityId: 'activity-1' });

    expect(tokenRequests()[0]).toMatchObject({ clientId: 'env-bot-app', secret: 'env-bot-secret' });
    expect(hoisted.state.secretReads).toBe(0);
  });

  it('T016: a hosted deployment with the variables unset throws the not-configured error', async () => {
    vi.stubEnv('DEPLOYMENT_PROFILE', '');

    const support = await loadSupport();

    await expect(
      support.sendConversationMessage({
        tenantId: TENANT,
        context: CONTEXT,
        serviceUrl: SERVICE_URL,
        conversationId: 'conv-1',
        text: 'hi',
      })
    ).rejects.toThrow(/Teams bot credentials are not configured/);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(hoisted.state.secretReads).toBe(0);
  });

  it('T016: a profile with no stored client secret throws instead of sending anonymously', async () => {
    hoisted.state.secrets.clear();
    const support = await loadSupport();

    await expect(
      support.createChannelConversation({
        tenantId: TENANT,
        context: CONTEXT,
        serviceUrl: SERVICE_URL,
        channelId: '19:abc@thread.tacv2',
        text: 'hi',
      })
    ).rejects.toThrow(/Teams bot credentials are not configured/);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('T016: tokens are cached per identity, so two tenants never share one', async () => {
    const support = await loadSupport();
    hoisted.state.secrets.set('tenant-2:teams_profile_secret', 'profile-secret-2');
    fetchMock.mockImplementation((url: unknown) =>
      Promise.resolve(
        String(url).includes('/oauth2/v2.0/token')
          ? tokenResponse(`token-${tokenRequests().length + 1}`)
          : jsonResponse({ id: 'activity-1' })
      )
    );

    const send = (tenantId: string, clientId: string) =>
      support.sendConversationMessage({
        tenantId,
        context: { ...CONTEXT, profile: { ...CONTEXT.profile, clientId } },
        serviceUrl: SERVICE_URL,
        conversationId: 'conv-1',
        text: 'hi',
      });

    await send(TENANT, 'profile-client-1');
    await send('tenant-2', 'profile-client-2');
    await send(TENANT, 'profile-client-1');

    expect(tokenRequests().map((call) => call.clientId)).toEqual([
      'profile-client-1',
      'profile-client-2',
    ]);
  });
});
