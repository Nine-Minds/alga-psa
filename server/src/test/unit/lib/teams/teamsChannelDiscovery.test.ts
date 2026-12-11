import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamsConversationReferenceRecord } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences';

const hoisted = vi.hoisted(() => {
  const state = {
    resolution: {
      status: 'ready',
      tenantId: 'tenant-t012',
      profileId: 'profile-1',
      clientId: 'client-1',
      clientSecret: 'client-secret-1',
      microsoftTenantId: 'aad-tenant-1',
    } as Record<string, unknown>,
    references: [] as TeamsConversationReferenceRecord[],
    integrationRow: {
      install_status: 'active',
      enabled_capabilities: ['personal_bot', 'channel_bot'],
    } as Record<string, unknown> | undefined,
    botConnectorConfigured: true,
  };

  const integrationQuery: any = {
    where: () => integrationQuery,
    first: async () => state.integrationRow,
  };
  const knexMock: any = (table: string) => {
    if (table === 'teams_integrations') {
      return integrationQuery;
    }
    throw new Error(`Unexpected table: ${table}`);
  };

  return {
    state,
    knexMock,
    loggerWarnMock: vi.fn(),
    resolveProviderConfigMock: vi.fn(async () => state.resolution),
    listChannelRefsMock: vi.fn(async () => state.references),
    isBotConnectorConfiguredMock: vi.fn(async () => state.botConnectorConfigured),
    createTenantKnexMock: vi.fn(async (tenant?: string) => ({
      knex: knexMock,
      tenant: tenant ?? 'tenant-t012',
    })),
  };
});

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    warn: hoisted.loggerWarnMock,
    info: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  tenantDb: (conn: any) => ({
    table: (table: string) => conn(table),
  }),
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/auth/teamsMicrosoftProviderResolution', () => ({
  resolveTeamsMicrosoftProviderConfigImpl: hoisted.resolveProviderConfigMock,
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences', async (importOriginal) => {
  const original = await importOriginal<
    typeof import('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences')
  >();
  return {
    ...original,
    listTeamsChannelConversationReferences: hoisted.listChannelRefsMock,
  };
});

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials', async (importOriginal) => {
  const original = await importOriginal<
    typeof import('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials')
  >();
  return {
    ...original,
    isBotConnectorConfigured: hoisted.isBotConnectorConfiguredMock,
  };
});

import {
  TEAMS_CHANNEL_DISCOVERY_GRAPH_PERMISSIONS,
  discoverTeamsChannels,
} from '@alga-psa/ee-microsoft-teams/lib/teams/teamsChannelDiscovery';
import {
  MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
  microsoftTeamsChatChannelProvider,
} from '@alga-psa/ee-microsoft-teams/lib/notifications/teamsChatChannelProvider';
import { TEAMS_CHANNEL_BOT_USER_ID } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences';

const TENANT = 'tenant-t012';
const TRUSTED_SERVICE_URL = 'https://smba.trafficmanager.net/amer/';

function mintJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeBotRef(
  overrides: Partial<TeamsConversationReferenceRecord> = {}
): TeamsConversationReferenceRecord {
  const channelId = overrides.channelId ?? '19:chan-bot@thread.tacv2';
  return {
    tenant: TENANT,
    microsoftUserId: TEAMS_CHANNEL_BOT_USER_ID,
    conversationId: overrides.conversationId ?? channelId,
    conversationType: 'channel',
    serviceUrl: TRUSTED_SERVICE_URL,
    tenantIdAad: 'aad-tenant-1',
    channelIdBotFramework: 'msteams',
    teamId: 'team-1',
    teamAadGroupId: 'team-1',
    teamName: 'Stored Team Name',
    channelId,
    channelName: 'Stored Channel Name',
    channelMetadata: null,
    lastActivityAt: '2026-12-09T12:00:00.000Z',
    createdAt: '2026-12-09T12:00:00.000Z',
    updatedAt: '2026-12-09T12:00:00.000Z',
    ...overrides,
  };
}

describe('T012: teamsChannelDiscovery & MicrosoftTeamsChatChannelProvider.listChannels', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    hoisted.state.resolution = {
      status: 'ready',
      tenantId: TENANT,
      profileId: 'profile-1',
      clientId: 'client-1',
      clientSecret: 'client-secret-1',
      microsoftTenantId: 'aad-tenant-1',
    };
    hoisted.state.references = [];
    hoisted.state.integrationRow = {
      install_status: 'active',
      enabled_capabilities: ['personal_bot', 'channel_bot'],
    };
    hoisted.state.botConnectorConfigured = true;
    hoisted.loggerWarnMock.mockClear();
    hoisted.resolveProviderConfigMock.mockClear();
    hoisted.listChannelRefsMock.mockClear();
    hoisted.isBotConnectorConfiguredMock.mockClear();

    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('exports the required Graph channel-discovery permissions constant', () => {
    expect(TEAMS_CHANNEL_DISCOVERY_GRAPH_PERMISSIONS).toEqual([
      'Team.ReadBasic.All',
      'Channel.ReadBasic.All',
    ]);
  });

  it('paginates Graph teams and channels via @odata.nextLink and merges with trusted bot-installed references', async () => {
    const channelTriage = '19:chan-triage@thread.tacv2';
    const channelAlerts = '19:chan-alerts@thread.tacv2';
    const channelPrivateBotOnly = '19:chan-private@thread.tacv2';
    const channelUntrusted = '19:chan-evil@thread.tacv2';

    hoisted.state.references = [
      // Duplicate user-scoped reference with ;messageid suffix — canonical bot ref should win
      makeBotRef({
        microsoftUserId: 'aad-user-123',
        conversationId: `${channelTriage};messageid=1700001`,
        channelId: `${channelTriage};messageid=1700001`,
        teamName: 'Old User Ref Team',
        channelName: 'Old User Ref Channel',
        lastActivityAt: '2026-12-09T13:00:00.000Z',
      }),
      makeBotRef({
        microsoftUserId: TEAMS_CHANNEL_BOT_USER_ID,
        conversationId: channelTriage,
        channelId: channelTriage,
        teamId: 'team-1',
        teamName: 'Fallback Team Name',
        channelName: 'Fallback Channel Name',
        lastActivityAt: '2026-12-09T11:00:00.000Z',
      }),
      // Bot-only private channel absent from Graph response
      makeBotRef({
        conversationId: channelPrivateBotOnly,
        channelId: channelPrivateBotOnly,
        teamId: 'team-private',
        teamName: 'Executive Desk',
        channelName: 'VIP Escalations',
      }),
      // Untrusted service URL must be dropped
      makeBotRef({
        conversationId: channelUntrusted,
        channelId: channelUntrusted,
        serviceUrl: 'https://evil.example.invalid/',
        teamName: 'Untrusted',
        channelName: 'Should Be Dropped',
      }),
    ];

    const token = mintJwt({ roles: ['Team.ReadBasic.All', 'Channel.ReadBasic.All'] });
    fetchMock.mockImplementation(async (rawUrl: string) => {
      const url = String(rawUrl);
      if (url.endsWith('/oauth2/v2.0/token')) {
        return jsonResponse({ access_token: token });
      }
      if (url === "https://graph.microsoft.com/v1.0/groups?$filter=resourceProvisioningOptions/Any(x:x eq 'Team')&$select=id,displayName") {
        return jsonResponse({
          value: [{ id: 'team-1', displayName: 'Service Desk' }],
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/groups?$skiptoken=page2',
        });
      }
      if (url === 'https://graph.microsoft.com/v1.0/groups?$skiptoken=page2') {
        return jsonResponse({
          value: [{ id: 'team-2', displayName: 'NOC Operations' }],
        });
      }
      if (url === 'https://graph.microsoft.com/v1.0/teams/team-1/channels?$select=id,displayName,membershipType') {
        return jsonResponse({
          value: [
            { id: channelTriage, displayName: 'Customer Triage', membershipType: 'standard' },
          ],
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/teams/team-1/channels?$skiptoken=c2',
        });
      }
      if (url === 'https://graph.microsoft.com/v1.0/teams/team-1/channels?$skiptoken=c2') {
        return jsonResponse({
          value: [
            { id: channelAlerts, displayName: 'Uninstalled Alerts', membershipType: 'standard' },
          ],
        });
      }
      if (url === 'https://graph.microsoft.com/v1.0/teams/team-2/channels?$select=id,displayName,membershipType') {
        return jsonResponse({
          value: [{ id: '19:chan-noc@thread.tacv2', displayName: 'General', membershipType: 'standard' }],
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const result = await discoverTeamsChannels({ tenantId: TENANT });
    expect(result.status).toBe('ok');
    expect(result.remediation).toBeNull();
    expect(result.channels).toEqual([
      {
        channelId: channelPrivateBotOnly,
        teamId: 'team-private',
        teamName: 'Executive Desk',
        channelName: 'VIP Escalations',
        displayName: 'Executive Desk / VIP Escalations',
        membershipType: null,
        botInstalled: true,
        source: 'bot_reference',
      },
      {
        channelId: '19:chan-noc@thread.tacv2',
        teamId: 'team-2',
        teamName: 'NOC Operations',
        channelName: 'General',
        displayName: 'NOC Operations / General',
        membershipType: 'standard',
        botInstalled: false,
        source: 'graph',
      },
      {
        channelId: channelTriage,
        teamId: 'team-1',
        teamName: 'Service Desk',
        channelName: 'Customer Triage',
        displayName: 'Service Desk / Customer Triage',
        membershipType: 'standard',
        botInstalled: true,
        source: 'graph_and_bot',
      },
      {
        channelId: channelAlerts,
        teamId: 'team-1',
        teamName: 'Service Desk',
        channelName: 'Uninstalled Alerts',
        displayName: 'Service Desk / Uninstalled Alerts',
        membershipType: 'standard',
        botInstalled: false,
        source: 'graph',
      },
    ]);
  });

  it('surfaces structured 403 consent remediation on /groups while returning bot-installed fallback channels', async () => {
    const fallbackChannelId = '19:chan-fallback@thread.tacv2';
    hoisted.state.references = [
      makeBotRef({
        conversationId: fallbackChannelId,
        channelId: fallbackChannelId,
        teamId: 'team-1',
        teamName: 'Helpdesk',
        channelName: 'Dispatch',
      }),
    ];

    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'opaque-token' }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 'Authorization_RequestDenied' } }, 403));

    const result = await discoverTeamsChannels({ tenantId: TENANT });
    expect(result.status).toBe('missing_permissions');
    expect(result.remediation).toEqual({
      code: 'graph_channel_permissions_missing',
      missingPermissions: ['Team.ReadBasic.All', 'Channel.ReadBasic.All'],
      message: expect.stringContaining('Team.ReadBasic.All and Channel.ReadBasic.All'),
      settingsPath: '/msp/settings/integrations',
    });
    expect(result.remediation?.message).toContain('admin consent');
    expect(result.channels).toEqual([
      expect.objectContaining({
        channelId: fallbackChannelId,
        displayName: 'Helpdesk / Dispatch',
        botInstalled: true,
        source: 'bot_reference',
      }),
    ]);
  });

  it('narrows missingPermissions from JWT roles claim when /teams/{teamId}/channels returns 403', async () => {
    const fallbackChannelId = '19:chan-fallback-2@thread.tacv2';
    hoisted.state.references = [
      makeBotRef({
        conversationId: fallbackChannelId,
        channelId: fallbackChannelId,
        teamName: null,
        channelName: null,
      }),
    ];

    const tokenWithOnlyTeamRead = mintJwt({ roles: ['Team.ReadBasic.All'] });
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: tokenWithOnlyTeamRead }))
      .mockResolvedValueOnce(jsonResponse({ value: [{ id: 'team-1', displayName: 'Support' }] }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 'Forbidden' } }, 403));

    const result = await discoverTeamsChannels({ tenantId: TENANT });
    expect(result.status).toBe('missing_permissions');
    expect(result.remediation).toEqual({
      code: 'graph_channel_permissions_missing',
      missingPermissions: ['Channel.ReadBasic.All'],
      message: expect.stringContaining('Team.ReadBasic.All and Channel.ReadBasic.All'),
      settingsPath: '/msp/settings/integrations',
    });
    // Fallback label never exposes raw channel ID when team/channel names are unknown
    expect(result.channels).toEqual([
      expect.objectContaining({
        channelId: fallbackChannelId,
        displayName: 'Teams channel',
        botInstalled: true,
        source: 'bot_reference',
      }),
    ]);
  });

  it('falls back to bot-installed channels without throwing on profile_not_ready and transient Graph errors', async () => {
    const fallbackChannelId = '19:chan-safe@thread.tacv2';
    hoisted.state.references = [
      makeBotRef({
        conversationId: fallbackChannelId,
        channelId: fallbackChannelId,
        teamName: 'Field Ops',
        channelName: 'Triage',
      }),
    ];

    // 1. profile_not_ready
    hoisted.state.resolution = {
      status: 'not_configured',
      tenantId: TENANT,
      message: 'Teams is not configured for this tenant',
    };
    const notReadyResult = await discoverTeamsChannels({ tenantId: TENANT });
    expect(notReadyResult.status).toBe('profile_not_ready');
    expect(notReadyResult.remediation).toBeNull();
    expect(notReadyResult.channels).toHaveLength(1);
    expect(notReadyResult.channels[0].displayName).toBe('Field Ops / Triage');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(hoisted.loggerWarnMock).toHaveBeenCalled();

    // 2. Transient 503 error
    hoisted.loggerWarnMock.mockClear();
    hoisted.state.resolution = {
      status: 'ready',
      tenantId: TENANT,
      profileId: 'profile-1',
      clientId: 'client-1',
      clientSecret: 'client-secret-1',
      microsoftTenantId: 'aad-tenant-1',
    };
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'graph-token' }))
      .mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }));

    const errorResult = await discoverTeamsChannels({ tenantId: TENANT });
    expect(errorResult.status).toBe('graph_error');
    expect(errorResult.remediation).toBeNull();
    expect(errorResult.channels).toHaveLength(1);
    expect(errorResult.channels[0].channelId).toBe(fallbackChannelId);
    expect(hoisted.loggerWarnMock).toHaveBeenCalled();
  });

  it('uses MICROSOFT_GRAPH_BASE_URL when TEAMS_EMULATOR_MODE is enabled', async () => {
    vi.stubEnv('TEAMS_EMULATOR_MODE', 'true');
    vi.stubEnv('MICROSOFT_LOGIN_BASE_URL', 'http://127.0.0.1:4010');
    vi.stubEnv('MICROSOFT_GRAPH_BASE_URL', 'http://127.0.0.1:4010/v1.0');

    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'emu-token' }))
      .mockResolvedValueOnce(jsonResponse({ value: [{ id: 'team-emu', displayName: 'Emu Team' }] }))
      .mockResolvedValueOnce(
        jsonResponse({
          value: [{ id: '19:emu-chan@thread.tacv2', displayName: 'General', membershipType: 'standard' }],
        })
      );

    const result = await discoverTeamsChannels({ tenantId: TENANT });
    expect(result.status).toBe('ok');
    expect(result.channels).toEqual([
      expect.objectContaining({
        channelId: '19:emu-chan@thread.tacv2',
        displayName: 'Emu Team / General',
        botInstalled: false,
        source: 'graph',
      }),
    ]);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'http://127.0.0.1:4010/aad-tenant-1/oauth2/v2.0/token',
      "http://127.0.0.1:4010/v1.0/groups?$filter=resourceProvisioningOptions/Any(x:x eq 'Team')&$select=id,displayName",
      'http://127.0.0.1:4010/v1.0/teams/team-emu/channels?$select=id,displayName,membershipType',
    ]);
  });

  it('maps Graph-discovered ready and setup_required channels plus 403 remediation in MicrosoftTeamsChatChannelProvider.listChannels', async () => {
    const installedChannelId = '19:chan-installed@thread.tacv2';
    const uninstalledChannelId = '19:chan-uninstalled@thread.tacv2';

    hoisted.state.references = [
      makeBotRef({
        conversationId: installedChannelId,
        channelId: installedChannelId,
        teamId: 'team-1',
        teamName: 'Service Desk',
        channelName: 'Triage',
      }),
    ];

    // 1. Successful Graph discovery with one installed + one uninstalled channel
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: mintJwt({ roles: ['Team.ReadBasic.All', 'Channel.ReadBasic.All'] }) }))
      .mockResolvedValueOnce(jsonResponse({ value: [{ id: 'team-1', displayName: 'Service Desk' }] }))
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            { id: installedChannelId, displayName: 'Triage', membershipType: 'standard' },
            { id: uninstalledChannelId, displayName: 'Alerts', membershipType: 'standard' },
          ],
        })
      );

    const listed = await microsoftTeamsChatChannelProvider.listChannels(TENANT);
    expect(listed).toEqual({
      provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
      displayName: 'Microsoft Teams',
      configured: true,
      available: true,
      remediationHint: null,
      channels: [
        {
          provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
          channelId: uninstalledChannelId,
          containerId: 'team-1',
          containerName: 'Service Desk',
          channelName: 'Alerts',
          displayName: 'Service Desk / Alerts',
          ready: false,
          readinessStatus: 'setup_required',
          readinessHint: expect.stringContaining('Install the AlgaPSA app'),
        },
        {
          provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
          channelId: installedChannelId,
          containerId: 'team-1',
          containerName: 'Service Desk',
          channelName: 'Triage',
          displayName: 'Service Desk / Triage',
          ready: true,
          readinessStatus: 'ready',
        },
      ],
    });
    expect('readinessHint' in listed.channels[1]).toBe(false);

    // 2. Graph 403 surfaces remediationHint.missingPermissions while keeping bot-installed fallback channel
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: mintJwt({ roles: ['Team.ReadBasic.All'] }) }))
      .mockResolvedValueOnce(jsonResponse({ value: [{ id: 'team-1', displayName: 'Service Desk' }] }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 'Forbidden' } }, 403));

    const fallbackListed = await microsoftTeamsChatChannelProvider.listChannels(TENANT);
    expect(fallbackListed).toMatchObject({
      provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
      configured: true,
      available: true,
      remediationHint: {
        code: 'graph_channel_permissions_missing',
        settingsPath: '/msp/settings/integrations',
        missingPermissions: ['Channel.ReadBasic.All'],
      },
      channels: [
        {
          channelId: installedChannelId,
          displayName: 'Service Desk / Triage',
          ready: true,
          readinessStatus: 'ready',
        },
      ],
    });
  });

  it('surfaces graph_error remediation in listChannels when Graph fails with zero fallback channels, while keeping bot-installed fallback channels and profile_not_ready behavior intact', async () => {
    // 1. Graph 503 with zero bot-installed channels -> graph_error remediation
    hoisted.state.references = [];
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'graph-token' }))
      .mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }));

    const graphErrorEmpty = await microsoftTeamsChatChannelProvider.listChannels(TENANT);
    expect(graphErrorEmpty).toEqual({
      provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
      displayName: 'Microsoft Teams',
      configured: true,
      available: true,
      channels: [],
      remediationHint: {
        code: 'graph_error',
        message: expect.stringContaining('Microsoft Graph'),
        settingsPath: '/msp/settings/integrations',
      },
    });

    // 2. Graph 503 with a bot-installed channel -> returns ready fallback channel cleanly
    const fallbackChannelId = '19:chan-fallback-err@thread.tacv2';
    hoisted.state.references = [
      makeBotRef({
        conversationId: fallbackChannelId,
        channelId: fallbackChannelId,
        teamId: 'team-1',
        teamName: 'Service Desk',
        channelName: 'Triage',
      }),
    ];
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'graph-token' }))
      .mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }));

    const graphErrorWithFallback = await microsoftTeamsChatChannelProvider.listChannels(TENANT);
    expect(graphErrorWithFallback).toMatchObject({
      provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
      configured: true,
      available: true,
      remediationHint: null,
      channels: [
        {
          channelId: fallbackChannelId,
          displayName: 'Service Desk / Triage',
          ready: true,
          readinessStatus: 'ready',
        },
      ],
    });

    // 3. profile_not_ready with zero channels -> bot_not_installed_in_team (matches hosted-bot/T013 contract)
    hoisted.state.references = [];
    hoisted.state.resolution = {
      status: 'not_configured',
      tenantId: TENANT,
      message: 'Teams is not configured for this tenant',
    };
    fetchMock.mockReset();

    const profileNotReadyEmpty = await microsoftTeamsChatChannelProvider.listChannels(TENANT);
    expect(profileNotReadyEmpty).toMatchObject({
      provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
      configured: true,
      available: true,
      channels: [],
      remediationHint: {
        code: 'bot_not_installed_in_team',
        settingsPath: '/msp/settings/integrations',
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('tolerates per-team 404 responses, rejects cross-origin @odata.nextLink URLs, bounds concurrency, and never surfaces raw thread IDs as display labels', async () => {
    const survivingChannelId = '19:chan-live@thread.tacv2';
    const rawIdChannel = '19:chan-rawid@thread.tacv2';

    hoisted.state.references = [
      makeBotRef({
        conversationId: rawIdChannel,
        channelId: rawIdChannel,
        teamId: 'team-raw',
        teamName: '19:team-raw@thread.tacv2',
        channelName: rawIdChannel,
      }),
    ];

    let activeChannelFetches = 0;
    let peakChannelFetches = 0;

    fetchMock.mockImplementation(async (rawUrl: string) => {
      const url = String(rawUrl);
      if (url.endsWith('/oauth2/v2.0/token')) {
        return jsonResponse({ access_token: 'secret-bearer-token' });
      }
      if (url.includes('/groups?')) {
        return jsonResponse({
          value: [
            { id: 'team-404', displayName: 'Deleted Team' },
            { id: 'team-1', displayName: 'Ops Team 1' },
            { id: 'team-2', displayName: 'Ops Team 2' },
            { id: 'team-3', displayName: 'Ops Team 3' },
            { id: 'team-4', displayName: 'Ops Team 4' },
          ],
          // Untrusted origin must be ignored so bearer token is never leaked
          '@odata.nextLink': 'https://evil.example.invalid/v1.0/groups?$skiptoken=steal',
        });
      }
      if (url.includes('/teams/')) {
        activeChannelFetches += 1;
        peakChannelFetches = Math.max(peakChannelFetches, activeChannelFetches);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeChannelFetches -= 1;

        if (url.includes('/teams/team-404/channels')) {
          return new Response('Team Not Found', { status: 404 });
        }
        if (url.includes('/teams/team-1/channels')) {
          return jsonResponse({
            value: [{ id: survivingChannelId, displayName: 'Alerts', membershipType: 'standard' }],
          });
        }
        return jsonResponse({ value: [] });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const result = await discoverTeamsChannels({
      tenantId: TENANT,
      teamConcurrency: 2,
    });

    expect(result.status).toBe('ok');
    expect(peakChannelFetches).toBeLessThanOrEqual(2);
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('evil.example.invalid'))
    ).toBe(false);
    expect(hoisted.loggerWarnMock).toHaveBeenCalledWith(
      expect.stringContaining('@odata.nextLink'),
      expect.objectContaining({
        expectedOrigin: 'https://graph.microsoft.com',
        receivedOrigin: 'https://evil.example.invalid',
      })
    );
    expect(result.channels).toEqual([
      expect.objectContaining({
        channelId: survivingChannelId,
        displayName: 'Ops Team 1 / Alerts',
        botInstalled: false,
      }),
      expect.objectContaining({
        channelId: rawIdChannel,
        teamName: null,
        channelName: null,
        displayName: 'Teams channel',
        botInstalled: true,
      }),
    ]);
  });

  it('does not let a raw thread ID on a canonical reference shadow a human-readable name from a secondary reference', async () => {
    const channelId = '19:chan-merged@thread.tacv2';
    hoisted.state.references = [
      makeBotRef({
        microsoftUserId: TEAMS_CHANNEL_BOT_USER_ID,
        conversationId: channelId,
        channelId,
        teamName: '19:team-raw@thread.tacv2',
        channelName: channelId,
      }),
      makeBotRef({
        microsoftUserId: 'aad-user-secondary',
        conversationId: `${channelId};messageid=42`,
        channelId,
        teamName: 'Service Desk',
        channelName: 'Escalations',
      }),
    ];

    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'graph-token' }))
      .mockResolvedValueOnce(
        jsonResponse({
          value: [],
          // Embedded credentials on same origin must also be ignored
          '@odata.nextLink': 'https://user:pass@graph.microsoft.com/v1.0/groups?$skiptoken=bad',
        })
      );

    const result = await discoverTeamsChannels({ tenantId: TENANT });
    expect(result.status).toBe('ok');
    expect(result.channels).toEqual([
      expect.objectContaining({
        channelId,
        teamName: 'Service Desk',
        channelName: 'Escalations',
        displayName: 'Service Desk / Escalations',
        botInstalled: true,
        source: 'bot_reference',
      }),
    ]);
  });
});
