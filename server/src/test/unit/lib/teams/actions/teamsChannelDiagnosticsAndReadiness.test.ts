import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamsConversationReferenceRecord } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences';
import type { ChatChannelDeliveryResult } from '@alga-psa/shared/lib/notifications/chatChannelProvider';

const hoisted = vi.hoisted(() => {
  const state = {
    hasPermission: true,
    availability: {
      enabled: true as boolean,
      reason: 'enabled',
      message: undefined as string | undefined,
    },
    resolution: {
      status: 'ready',
      tenantId: 'tenant-t012',
      profileId: 'profile-1',
      clientId: 'client-1',
      clientSecret: 'client-secret-1',
      microsoftTenantId: 'aad-tenant-1',
    } as Record<string, unknown>,
    integrationRow: {
      install_status: 'active',
      enabled_capabilities: ['personal_bot', 'channel_bot'],
    } as Record<string, unknown> | undefined,
    botCredentials: {
      appId: 'bot-app-1',
      tenantId: 'bot-tenant-1',
      password: 'bot-password-1',
      source: 'env' as const,
    } as { appId: string; tenantId: string; password: string; source: 'env' | 'profile' } | null,
    channelReferences: [] as TeamsConversationReferenceRecord[],
    sendTicketCardResult: {
      status: 'delivered',
      providerMessageId: 'msg-123',
    } as ChatChannelDeliveryResult,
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
    hasPermissionMock: vi.fn(async () => state.hasPermission),
    getTeamsAvailabilityMock: vi.fn(async () =>
      state.availability.enabled
        ? { enabled: true, reason: 'enabled' }
        : {
            enabled: false,
            reason: state.availability.reason,
            message: state.availability.message ?? 'Microsoft Teams integration is not enabled for this tenant.',
          }
    ),
    resolveProviderConfigMock: vi.fn(async () => state.resolution),
    resolveBotCredentialsMock: vi.fn(async () => state.botCredentials),
    listChannelRefsMock: vi.fn(async () => state.channelReferences),
    sendTicketCardMock: vi.fn(async () => state.sendTicketCardResult),
    createTenantKnexMock: vi.fn(async (tenant?: string) => ({
      knex: knexMock,
      tenant: tenant ?? 'tenant-t012',
    })),
  };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hoisted.hasPermissionMock,
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (fn: unknown) => fn,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  tenantDb: (conn: any) => ({
    table: (table: string) => conn(table),
  }),
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/teamsAvailability', () => ({
  getTeamsAvailability: hoisted.getTeamsAvailabilityMock,
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/auth/teamsMicrosoftProviderResolution', () => ({
  resolveTeamsMicrosoftProviderConfigImpl: hoisted.resolveProviderConfigMock,
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials', async (importOriginal) => {
  const original = await importOriginal<
    typeof import('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials')
  >();
  return {
    ...original,
    resolveBotCredentials: hoisted.resolveBotCredentialsMock,
  };
});

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences', async (importOriginal) => {
  const original = await importOriginal<
    typeof import('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences')
  >();
  return {
    ...original,
    listTeamsChannelConversationReferences: hoisted.listChannelRefsMock,
  };
});

vi.mock('@alga-psa/ee-microsoft-teams/lib/notifications/teamsChatChannelProvider', () => ({
  MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID: 'microsoft_teams',
  microsoftTeamsChatChannelProvider: {
    id: 'microsoft_teams',
    displayName: 'Microsoft Teams',
    sendTicketCard: hoisted.sendTicketCardMock,
  },
}));

import {
  probeTeamsGraphPermissionsImpl,
  validateTeamsChannelBotReadinessImpl,
} from '@alga-psa/ee-microsoft-teams/lib/actions/integrations/teamsSetupValidationActions';
import {
  listTeamsDiagnosticChannelsImpl,
  sendTeamsTestChannelCardImpl,
} from '@alga-psa/ee-microsoft-teams/lib/actions/integrations/teamsDiagnosticsActions';
import { TEAMS_CHANNEL_BOT_USER_ID } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences';

const TENANT = 'tenant-t012';
const ADMIN_USER = { user_id: 'admin-1', user_type: 'internal' };
const CLIENT_USER = { user_id: 'client-1', user_type: 'client' };

const CORE_GRAPH_ROLES = [
  'Calendars.ReadWrite',
  'OnlineMeetings.ReadWrite.All',
  'OnlineMeetingRecording.Read.All',
  'OnlineMeetingTranscript.Read.All',
  'TeamsActivity.Send',
  'User.Read.All',
  'CallRecords.Read.All',
];

function mintJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function tokenResponse(accessToken: string): Response {
  return new Response(JSON.stringify({ access_token: accessToken, expires_in: 3600 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeTrustedChannelRef(
  channelId: string,
  overrides: Partial<TeamsConversationReferenceRecord> = {}
): TeamsConversationReferenceRecord {
  return {
    tenant: TENANT,
    microsoftUserId: TEAMS_CHANNEL_BOT_USER_ID,
    conversationId: channelId,
    conversationType: 'channel',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    tenantIdAad: 'aad-tenant-1',
    channelIdBotFramework: 'msteams',
    teamId: 'team-1',
    teamAadGroupId: 'team-1',
    teamName: 'Service Desk',
    channelId,
    channelName: 'Triage',
    channelMetadata: null,
    lastActivityAt: '2026-12-09T12:00:00.000Z',
    createdAt: '2026-12-09T12:00:00.000Z',
    updatedAt: '2026-12-09T12:00:00.000Z',
    ...overrides,
  };
}

describe('T012: Teams channel_bot readiness validation & test channel card action (F026)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    hoisted.state.hasPermission = true;
    hoisted.state.availability = { enabled: true, reason: 'enabled', message: undefined };
    hoisted.state.resolution = {
      status: 'ready',
      tenantId: TENANT,
      profileId: 'profile-1',
      clientId: 'client-1',
      clientSecret: 'client-secret-1',
      microsoftTenantId: 'aad-tenant-1',
    };
    hoisted.state.integrationRow = {
      install_status: 'active',
      enabled_capabilities: ['personal_bot', 'channel_bot'],
    };
    hoisted.state.botCredentials = {
      appId: 'bot-app-1',
      tenantId: 'bot-tenant-1',
      password: 'bot-password-1',
      source: 'env',
    };
    hoisted.state.channelReferences = [makeTrustedChannelRef('19:chan-1@thread.tacv2')];
    hoisted.state.sendTicketCardResult = {
      status: 'delivered',
      providerMessageId: 'msg-123',
    };

    hoisted.hasPermissionMock.mockClear();
    hoisted.getTeamsAvailabilityMock.mockClear();
    hoisted.resolveProviderConfigMock.mockClear();
    hoisted.resolveBotCredentialsMock.mockClear();
    hoisted.listChannelRefsMock.mockClear();
    hoisted.sendTicketCardMock.mockClear();

    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('probeTeamsGraphPermissions channel-discovery fields', () => {
    it('attaches non-breaking channelDiscoveryPermissions while keeping core status backward-compatible', async () => {
      fetchMock.mockResolvedValueOnce(
        tokenResponse(mintJwt({ roles: [...CORE_GRAPH_ROLES, 'Team.ReadBasic.All'] }))
      );

      const result = await probeTeamsGraphPermissionsImpl(ADMIN_USER, { tenant: TENANT });
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error('expected ok');
      expect(result.channelDiscoveryPermissions).toEqual([
        { permission: 'Team.ReadBasic.All', granted: true },
        { permission: 'Channel.ReadBasic.All', granted: false },
      ]);
      expect(result.missingChannelDiscoveryPermissions).toEqual(['Channel.ReadBasic.All']);
    });

    it('also attaches channelDiscoveryPermissions when core permissions are missing', async () => {
      fetchMock.mockResolvedValueOnce(
        tokenResponse(
          mintJwt({
            roles: ['User.Read.All', 'Team.ReadBasic.All', 'Channel.ReadBasic.All'],
          })
        )
      );

      const result = await probeTeamsGraphPermissionsImpl(ADMIN_USER, { tenant: TENANT });
      expect(result.status).toBe('missing_permissions');
      if (result.status !== 'missing_permissions') throw new Error('expected missing_permissions');
      expect(result.missingPermissions).toContain('Calendars.ReadWrite');
      expect(result.channelDiscoveryPermissions).toEqual([
        { permission: 'Team.ReadBasic.All', granted: true },
        { permission: 'Channel.ReadBasic.All', granted: true },
      ]);
      expect(result.missingChannelDiscoveryPermissions).toEqual([]);
    });
  });

  describe('validateTeamsChannelBotReadinessImpl', () => {
    it('rejects unauthorized and client-portal callers with Forbidden', async () => {
      hoisted.state.hasPermission = false;
      await expect(
        validateTeamsChannelBotReadinessImpl(ADMIN_USER, { tenant: TENANT })
      ).rejects.toThrow('Forbidden');

      hoisted.state.hasPermission = true;
      await expect(
        validateTeamsChannelBotReadinessImpl(CLIENT_USER, { tenant: TENANT })
      ).rejects.toThrow('Forbidden');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns failed/feature_disabled when Teams is unavailable', async () => {
      hoisted.state.availability = {
        enabled: false,
        reason: 'feature_disabled',
        message: 'Microsoft Teams integration is not enabled for this tenant.',
      };

      const result = await validateTeamsChannelBotReadinessImpl(ADMIN_USER, { tenant: TENANT });
      expect(result).toMatchObject({
        status: 'failed',
        reason: 'feature_disabled',
        installedChannelCount: 0,
        checks: {
          integrationActive: false,
          channelBotEnabled: false,
          botConnectorConfigured: false,
          graphChannelDiscoveryGranted: false,
          hasInstalledChannels: false,
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns ok when active, channel_bot enabled, bot configured, Graph permissions granted, and counts deduplicated trusted channels', async () => {
      hoisted.state.channelReferences = [
        makeTrustedChannelRef('19:chan-1@thread.tacv2'),
        makeTrustedChannelRef('19:chan-1@thread.tacv2', {
          microsoftUserId: 'aad-user-dup',
          conversationId: '19:chan-1@thread.tacv2;messageid=999',
        }),
        makeTrustedChannelRef('19:chan-2@thread.tacv2'),
        makeTrustedChannelRef('19:chan-untrusted@thread.tacv2', {
          serviceUrl: 'https://untrusted.example.invalid/',
        }),
      ];
      fetchMock.mockResolvedValueOnce(
        tokenResponse(mintJwt({ roles: ['Team.ReadBasic.All', 'Channel.ReadBasic.All'] }))
      );

      const result = await validateTeamsChannelBotReadinessImpl(ADMIN_USER, { tenant: TENANT });
      expect(result).toEqual({
        status: 'ok',
        message: 'Teams channel bot is ready (2 installed channels).',
        checks: {
          integrationActive: true,
          channelBotEnabled: true,
          botConnectorConfigured: true,
          graphChannelDiscoveryGranted: true,
          hasInstalledChannels: true,
        },
        permissions: [
          { permission: 'Team.ReadBasic.All', granted: true },
          { permission: 'Channel.ReadBasic.All', granted: true },
        ],
        missingPermissions: [],
        installedChannelCount: 2,
        remediationMessages: [],
      });
      expect(hoisted.resolveBotCredentialsMock).toHaveBeenCalledWith(TENANT, {
        fresh: true,
        includeUnconfigured: true,
      });
    });

    it('reports setup_required for inactive integration, disabled channel_bot, unconfigured bot, and missing Graph permissions', async () => {
      // 1. Inactive integration
      hoisted.state.integrationRow = {
        install_status: 'not_configured',
        enabled_capabilities: ['personal_bot', 'channel_bot'],
      };
      fetchMock.mockResolvedValueOnce(
        tokenResponse(mintJwt({ roles: ['Team.ReadBasic.All', 'Channel.ReadBasic.All'] }))
      );
      const inactive = await validateTeamsChannelBotReadinessImpl(ADMIN_USER, { tenant: TENANT });
      expect(inactive).toMatchObject({
        status: 'setup_required',
        reason: 'integration_inactive',
        checks: { integrationActive: false, channelBotEnabled: true },
      });

      // 2. channel_bot disabled
      hoisted.state.integrationRow = {
        install_status: 'active',
        enabled_capabilities: ['personal_bot'],
      };
      fetchMock.mockResolvedValueOnce(
        tokenResponse(mintJwt({ roles: ['Team.ReadBasic.All', 'Channel.ReadBasic.All'] }))
      );
      const capDisabled = await validateTeamsChannelBotReadinessImpl(ADMIN_USER, { tenant: TENANT });
      expect(capDisabled).toMatchObject({
        status: 'setup_required',
        reason: 'channel_bot_disabled',
        checks: { integrationActive: true, channelBotEnabled: false },
      });

      // 3. Bot credentials not configured
      hoisted.state.integrationRow = {
        install_status: 'active',
        enabled_capabilities: ['personal_bot', 'channel_bot'],
      };
      hoisted.state.botCredentials = null;
      fetchMock.mockResolvedValueOnce(
        tokenResponse(mintJwt({ roles: ['Team.ReadBasic.All', 'Channel.ReadBasic.All'] }))
      );
      const botMissing = await validateTeamsChannelBotReadinessImpl(ADMIN_USER, { tenant: TENANT });
      expect(botMissing).toMatchObject({
        status: 'setup_required',
        reason: 'bot_not_configured',
        checks: { botConnectorConfigured: false, graphChannelDiscoveryGranted: true },
      });

      // 4. Missing Graph channel-discovery permissions
      hoisted.state.botCredentials = {
        appId: 'bot-app-1',
        tenantId: 'bot-tenant-1',
        password: 'bot-password-1',
        source: 'env',
      };
      fetchMock.mockResolvedValueOnce(
        tokenResponse(mintJwt({ roles: ['Team.ReadBasic.All'] }))
      );
      const missingPerms = await validateTeamsChannelBotReadinessImpl(ADMIN_USER, { tenant: TENANT });
      expect(missingPerms).toMatchObject({
        status: 'setup_required',
        reason: 'missing_permissions',
        missingPermissions: ['Channel.ReadBasic.All'],
        checks: {
          integrationActive: true,
          channelBotEnabled: true,
          botConnectorConfigured: true,
          graphChannelDiscoveryGranted: false,
        },
      });
      expect(missingPerms.remediationMessages[0]).toContain('Channel.ReadBasic.All');
    });

    it('returns ok with install guidance when zero channels are installed, setup_required on profile_not_ready, and failed on Graph credential errors', async () => {
      // 1. Zero installed channels -> status ok with hasInstalledChannels: false and install guidance
      hoisted.state.channelReferences = [];
      fetchMock.mockResolvedValueOnce(
        tokenResponse(mintJwt({ roles: ['Team.ReadBasic.All', 'Channel.ReadBasic.All'] }))
      );
      const zeroChannels = await validateTeamsChannelBotReadinessImpl(ADMIN_USER, { tenant: TENANT });
      expect(zeroChannels).toMatchObject({
        status: 'ok',
        installedChannelCount: 0,
        checks: {
          integrationActive: true,
          channelBotEnabled: true,
          botConnectorConfigured: true,
          graphChannelDiscoveryGranted: true,
          hasInstalledChannels: false,
        },
        remediationMessages: [],
      });
      expect(zeroChannels.message).toContain('Install the AlgaPSA app in at least one team');

      // 2. profile_not_ready -> setup_required
      hoisted.state.resolution = {
        status: 'not_configured',
        tenantId: TENANT,
        message: 'Teams is not configured for this tenant',
      };
      const profileNotReady = await validateTeamsChannelBotReadinessImpl(ADMIN_USER, { tenant: TENANT });
      expect(profileNotReady).toMatchObject({
        status: 'setup_required',
        reason: 'profile_not_ready',
        checks: {
          integrationActive: true,
          channelBotEnabled: true,
          botConnectorConfigured: true,
          graphChannelDiscoveryGranted: false,
        },
      });

      // 3. Invalid client secret -> failed
      hoisted.state.resolution = {
        status: 'ready',
        tenantId: TENANT,
        profileId: 'profile-1',
        clientId: 'client-1',
        clientSecret: 'bad-secret',
        microsoftTenantId: 'aad-tenant-1',
      };
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'invalid_client',
            error_description: 'AADSTS7000215: Invalid client secret provided.',
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const badSecret = await validateTeamsChannelBotReadinessImpl(ADMIN_USER, { tenant: TENANT });
      expect(badSecret).toMatchObject({
        status: 'failed',
        reason: 'invalid_client_secret',
        checks: {
          graphChannelDiscoveryGranted: false,
        },
      });
    });
  });

  describe('sendTeamsTestChannelCardImpl', () => {
    it('enforces Teams settings permissions and blocks client-portal users', async () => {
      hoisted.state.hasPermission = false;
      await expect(
        sendTeamsTestChannelCardImpl(ADMIN_USER, { tenant: TENANT }, { channelId: '19:c@thread.tacv2' })
      ).rejects.toThrow('Forbidden');

      hoisted.state.hasPermission = true;
      await expect(
        sendTeamsTestChannelCardImpl(CLIENT_USER, { tenant: TENANT }, { channelId: '19:c@thread.tacv2' })
      ).rejects.toThrow('Forbidden');
      expect(hoisted.sendTicketCardMock).not.toHaveBeenCalled();
    });

    it('validates non-empty channelId without calling the channel provider', async () => {
      const result = await sendTeamsTestChannelCardImpl(
        ADMIN_USER,
        { tenant: TENANT },
        { channelId: '   ' }
      );
      expect(result).toMatchObject({
        status: 'failed',
        errorCode: 'invalid_channel_id',
        providerMessageId: null,
        retryable: false,
      });
      expect(hoisted.sendTicketCardMock).not.toHaveBeenCalled();
    });

    it('sends a safe synthetic ticket card with nil UUID and unique dedupeKey through MicrosoftTeamsChatChannelProvider', async () => {
      hoisted.state.sendTicketCardResult = {
        status: 'delivered',
        providerMessageId: 'activity-456',
      };

      const first = await sendTeamsTestChannelCardImpl(
        ADMIN_USER,
        { tenant: TENANT },
        {
          channelId: ' 19:chan-1@thread.tacv2 ',
          containerId: '19:team-1@thread.tacv2',
          displayName: 'Service Desk / Triage',
        }
      );
      const second = await sendTeamsTestChannelCardImpl(
        ADMIN_USER,
        { tenant: TENANT },
        {
          channelId: '19:chan-1@thread.tacv2',
          displayName: 'Service Desk / Triage',
        }
      );

      expect(first).toEqual({
        status: 'sent',
        detail: 'Teams test ticket card sent to Service Desk / Triage.',
        providerMessageId: 'activity-456',
      });
      expect(second.status).toBe('sent');
      expect(hoisted.sendTicketCardMock).toHaveBeenCalledTimes(2);

      const firstPayload = hoisted.sendTicketCardMock.mock.calls[0][0];
      const secondPayload = hoisted.sendTicketCardMock.mock.calls[1][0];
      expect(firstPayload).toMatchObject({
        eventKind: 'ticket_created',
        tenantId: TENANT,
        ticket: {
          ticketId: '00000000-0000-0000-0000-000000000000',
          ticketNumber: 'TEST-0001',
          title: 'AlgaPSA Teams channel test card',
          statusName: 'New',
          priorityName: 'Normal',
          clientName: 'Diagnostic Test',
          assignedTo: null,
        },
        destination: {
          provider: 'microsoft_teams',
          channelId: '19:chan-1@thread.tacv2',
          containerId: '19:team-1@thread.tacv2',
          displayName: 'Service Desk / Triage',
        },
      });
      expect(firstPayload.dedupeKey).toMatch(/^teams-test-channel-card:/);
      expect(secondPayload.dedupeKey).not.toBe(firstPayload.dedupeKey);
    });

    it('sanitizes raw Teams thread IDs passed as displayName so they never surface in card metadata or status copy', async () => {
      hoisted.state.sendTicketCardResult = {
        status: 'delivered',
        providerMessageId: 'activity-raw-label',
      };

      const rawLabelResult = await sendTeamsTestChannelCardImpl(
        ADMIN_USER,
        { tenant: TENANT },
        {
          channelId: '19:chan-1@thread.tacv2',
          displayName: '19:chan-1@thread.tacv2',
        }
      );

      expect(rawLabelResult).toEqual({
        status: 'sent',
        detail: 'Teams test ticket card sent.',
        providerMessageId: 'activity-raw-label',
      });
      expect(hoisted.sendTicketCardMock).toHaveBeenCalledWith(
        expect.objectContaining({
          destination: expect.objectContaining({
            channelId: '19:chan-1@thread.tacv2',
            displayName: null,
          }),
        })
      );
    });

    it('maps skipped and failed (bot_not_installed_in_team) provider outcomes cleanly', async () => {
      hoisted.state.sendTicketCardResult = {
        status: 'skipped',
        reason: 'capability_disabled',
      };
      const skipped = await sendTeamsTestChannelCardImpl(
        ADMIN_USER,
        { tenant: TENANT },
        { channelId: '19:chan-1@thread.tacv2' }
      );
      expect(skipped).toEqual({
        status: 'skipped',
        reason: 'capability_disabled',
        detail:
          'Enable the Channel Bot capability in Microsoft Teams integration settings before sending a test ticket card.',
        providerMessageId: null,
      });

      hoisted.state.sendTicketCardResult = {
        status: 'failed',
        errorCode: 'bot_not_installed_in_team',
        errorMessage: 'The AlgaPSA Teams app is not installed in the target team.',
        retryable: false,
      };
      const failed = await sendTeamsTestChannelCardImpl(
        ADMIN_USER,
        { tenant: TENANT },
        { channelId: '19:chan-missing@thread.tacv2' }
      );
      expect(failed).toEqual({
        status: 'failed',
        detail: 'The AlgaPSA Teams app is not installed in the target team.',
        providerMessageId: null,
        errorCode: 'bot_not_installed_in_team',
        errorMessage: 'The AlgaPSA Teams app is not installed in the target team.',
        retryable: false,
      });
    });

    it('returns skipped when Teams availability is disabled', async () => {
      hoisted.state.availability = {
        enabled: false,
        reason: 'ce_unavailable',
        message: 'Microsoft Teams integration is only available in Enterprise Edition.',
      };

      const result = await sendTeamsTestChannelCardImpl(
        ADMIN_USER,
        { tenant: TENANT },
        { channelId: '19:chan-1@thread.tacv2' }
      );
      expect(result).toEqual({
        status: 'skipped',
        reason: 'ce_unavailable',
        detail: 'Microsoft Teams integration is only available in Enterprise Edition.',
        providerMessageId: null,
      });
      expect(hoisted.sendTicketCardMock).not.toHaveBeenCalled();
    });
  });

  describe('listTeamsDiagnosticChannelsImpl', () => {
    it('enforces Teams settings permissions and blocks client-portal users', async () => {
      hoisted.state.hasPermission = false;
      await expect(
        listTeamsDiagnosticChannelsImpl(ADMIN_USER, { tenant: TENANT })
      ).rejects.toThrow('Forbidden');

      hoisted.state.hasPermission = true;
      await expect(
        listTeamsDiagnosticChannelsImpl(CLIENT_USER, { tenant: TENANT })
      ).rejects.toThrow('Forbidden');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns an inert profile_not_ready result with empty channels when Teams availability is disabled', async () => {
      hoisted.state.availability = {
        enabled: false,
        reason: 'ce_unavailable',
        message: 'Microsoft Teams integration is only available in Enterprise Edition.',
      };

      const result = await listTeamsDiagnosticChannelsImpl(ADMIN_USER, { tenant: TENANT });
      expect(result).toEqual({
        status: 'profile_not_ready',
        channels: [],
        remediation: null,
        errorMessage: 'Microsoft Teams integration is only available in Enterprise Edition.',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('delegates to discoverTeamsChannels and merges Graph channels with bot-installed channel references', async () => {
      hoisted.state.channelReferences = [makeTrustedChannelRef('19:chan-1@thread.tacv2')];
      fetchMock
        .mockResolvedValueOnce(
          tokenResponse(mintJwt({ roles: ['Team.ReadBasic.All', 'Channel.ReadBasic.All'] }))
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ value: [{ id: 'team-1', displayName: 'Service Desk' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              value: [
                { id: '19:chan-1@thread.tacv2', displayName: 'Triage', membershipType: 'standard' },
                { id: '19:chan-2@thread.tacv2', displayName: 'Escalations', membershipType: 'standard' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );

      const result = await listTeamsDiagnosticChannelsImpl(ADMIN_USER, { tenant: TENANT });
      expect(result).toEqual({
        status: 'ok',
        channels: [
          {
            channelId: '19:chan-2@thread.tacv2',
            teamId: 'team-1',
            teamName: 'Service Desk',
            channelName: 'Escalations',
            displayName: 'Service Desk / Escalations',
            membershipType: 'standard',
            botInstalled: false,
            source: 'graph',
          },
          {
            channelId: '19:chan-1@thread.tacv2',
            teamId: 'team-1',
            teamName: 'Service Desk',
            channelName: 'Triage',
            displayName: 'Service Desk / Triage',
            membershipType: 'standard',
            botInstalled: true,
            source: 'graph_and_bot',
          },
        ],
        remediation: null,
        errorMessage: null,
      });
    });
  });
});
