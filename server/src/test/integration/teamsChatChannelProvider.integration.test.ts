import { rm } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { destroyTenantConnection, runWithTenant, tenantDb } from '@alga-psa/db';
import {
  clearChatChannelProvidersForTest,
  listChatChannelProviders,
  type ChatTicketCardPayload,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import {
  MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
  microsoftTeamsChatChannelProvider,
} from '@alga-psa/ee-microsoft-teams/lib/notifications/teamsChatChannelProvider';
import {
  TEAMS_CHANNEL_BOT_USER_ID,
  upsertTeamsChannelConversationReference,
} from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences';
import { resetTeamsBotTokenCacheForTests } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotConnector';
import { resetTeamsBotCredentialsCacheForTests } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials';
import {
  TEAMS_ADAPTIVE_CARD_CONTENT_TYPE,
  type TeamsAdaptiveCardShowCardAction,
} from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsAdaptiveCards';
import { computeTeamsDeliveryIdempotencyKey } from '@alga-psa/ee-microsoft-teams/lib/notifications/teamsDeliveryRecorder';
import { sendTeamsTestChannelCardImpl } from '@alga-psa/ee-microsoft-teams/lib/actions/integrations/teamsDiagnosticsActions';
import * as eeSeam from '../../../../ee/server/src/lib/notifications/chatChannelProviders';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { buildMergedEeMigrationsDir } from '../../../test-utils/eeMigrations';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

/**
 * T013 (F023, F025):
 * - MicrosoftTeamsChatChannelProvider registers into the EE chat channel seam,
 *   lists bot-installed channels from teams_conversation_references with human-readable
 *   "Team / Channel" display names and structured remediation states.
 * - sendTicketCard loads live board statuses & authorized technicians via S9
 *   loadChatTicketCardContext, builds Adaptive Card v1.5 honoring tenant allowed_actions,
 *   posts proactively via Bot Framework POST {serviceUrl}/v3/conversations, records
 *   destination_type = 'channel' rows idempotently in teams_notification_deliveries,
 *   and returns actionable remediation (while respecting DB error_code CHECK constraint)
 *   when the bot is not installed in the target team or returns 403/404.
 */
const TEAMS_CHAT_PROVIDER_TEST_DB = 'test_database_teams_chat_channel_provider';
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';
const TOKEN_URL = 'https://login.microsoftonline.com/bot-tenant-t013/oauth2/v2.0/token';
const CHANNEL_TRIAGE_ID = '19:channel-triage-t013@thread.tacv2';
const CHANNEL_ESCALATIONS_ID = '19:channel-escalations-t013@thread.tacv2';
const CHANNEL_UNINSTALLED_ID = '19:channel-uninstalled-t013@thread.tacv2';

describe('T013: MicrosoftTeamsChatChannelProvider & proactive channel ticket cards (integration)', () => {
  let db: Knex;
  let migrationsDir: string;
  let previousEdition: string | undefined;
  let previousDbNameServer: string | undefined;

  let tenant: string;
  let otherTenant: string;
  let scoped: ReturnType<typeof tenantDb>;
  let otherScoped: ReturnType<typeof tenantDb>;

  let clientA: string;
  let contactA: string;
  let boardA: string;
  let statusNew: string;
  let statusInProgress: string;
  let priorityHigh: string;
  let techAlphaId: string;
  let techBravoId: string;

  let fetchMock: ReturnType<typeof vi.fn>;

  async function createRoleWithPermissions(
    conn: Knex,
    tenantId: string,
    roleName: string,
    permPairs: Array<[string, string]>
  ): Promise<string> {
    const t = tenantDb(conn, tenantId);
    const roleId = uuidv4();
    await t.table('roles').insert({
      tenant: tenantId,
      role_id: roleId,
      role_name: roleName,
      description: `Test role ${roleName}`,
    });

    for (const [resource, action] of permPairs) {
      let perm = (await t
        .table('permissions')
        .where({ resource, action })
        .first('permission_id')) as { permission_id?: string } | undefined;

      if (!perm?.permission_id) {
        const permissionId = uuidv4();
        await t.table('permissions').insert({
          tenant: tenantId,
          permission_id: permissionId,
          resource,
          action,
          description: `${resource}:${action}`,
        });
        perm = { permission_id: permissionId };
      }

      await t.table('role_permissions').insert({
        tenant: tenantId,
        role_id: roleId,
        permission_id: perm.permission_id,
      });
    }

    return roleId;
  }

  async function seedIntegration(
    tenantId: string,
    overrides: Partial<{
      install_status: string;
      enabled_capabilities: string[];
      allowed_actions: string[];
      package_metadata: Record<string, unknown>;
    }> = {}
  ): Promise<void> {
    const t = tenantDb(db, tenantId);
    await t.table('teams_integrations').delete();
    await t.table('teams_integrations').insert({
      tenant: tenantId,
      install_status: overrides.install_status ?? 'active',
      enabled_capabilities: JSON.stringify(
        overrides.enabled_capabilities ?? ['personal_bot', 'channel_bot']
      ),
      notification_categories: JSON.stringify(['assignment', 'customer_reply', 'escalation']),
      allowed_actions: JSON.stringify(
        overrides.allowed_actions ?? [
          'assign_ticket',
          'change_status',
          'add_note',
          'reply_to_contact',
        ]
      ),
      app_id: 'teams-app-t013',
      package_metadata: JSON.stringify(
        overrides.package_metadata ?? { baseUrl: 'https://psa.t013.example.test' }
      ),
    });
  }

  async function createTicket(extra: Record<string, unknown> = {}): Promise<{
    ticketId: string;
    ticketNumber: string;
  }> {
    const ticketId = uuidv4();
    const ticketNumber = `T-${uuidv4().slice(0, 6).toUpperCase()}`;
    await scoped.table('tickets').insert({
      tenant,
      ticket_id: ticketId,
      ticket_number: ticketNumber,
      title: 'Exchange mail flow delayed',
      client_id: clientA,
      contact_name_id: contactA,
      board_id: boardA,
      status_id: statusNew,
      priority_id: priorityHigh,
      ticket_origin: 'inbound_email',
      source: 'email',
      attributes: JSON.stringify({
        description: 'Outbound messages have been queued for 15 minutes.',
      }),
      entered_by: techAlphaId,
      entered_at: new Date(),
      updated_at: new Date(),
      ...extra,
    });
    return { ticketId, ticketNumber };
  }

  function makePayload(
    ticketId: string,
    ticketNumber: string,
    overrides: Partial<ChatTicketCardPayload> = {}
  ): ChatTicketCardPayload {
    return {
      eventKind: 'ticket_created',
      tenantId: tenant,
      ticket: {
        ticketId,
        ticketNumber,
        title: 'Exchange mail flow delayed',
        boardId: boardA,
        boardName: 'Service Desk',
        statusId: statusNew,
        statusName: 'New',
        priorityName: 'High',
        clientName: 'Northwind Traders',
        contactName: 'Jordan Customer',
        assignedTo: null,
        assignedToName: null,
      },
      destination: {
        provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
        channelId: CHANNEL_TRIAGE_ID,
        containerId: '19:team-sd@thread.tacv2',
        displayName: 'Service Desk / Customer Triage',
      },
      dedupeKey: `rule-t013:${ticketId}:created`,
      ...overrides,
    };
  }

  function tokenResponse(token = 'bot-token-t013'): Response {
    return new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  beforeAll(async () => {
    previousEdition = process.env.EDITION;
    previousDbNameServer = process.env.DB_NAME_SERVER;
    process.env.EDITION = 'enterprise';

    migrationsDir = buildMergedEeMigrationsDir();
    db = await createTestDbConnection({
      databaseName: TEAMS_CHAT_PROVIDER_TEST_DB,
      migrationsDir,
    });
    process.env.DB_NAME_SERVER = TEAMS_CHAT_PROVIDER_TEST_DB;
    await destroyTenantConnection();

    tenant = await createTenant(db, `TeamsChannelProvider ${uuidv4().slice(0, 6)}`);
    otherTenant = await createTenant(db, `TeamsChannelProviderOther ${uuidv4().slice(0, 6)}`);
    scoped = tenantDb(db, tenant);
    otherScoped = tenantDb(db, otherTenant);

    clientA = await createClient(db, tenant, 'Northwind Traders');
    contactA = uuidv4();
    await scoped.table('contacts').insert({
      tenant,
      contact_name_id: contactA,
      full_name: 'Jordan Customer',
      email: 'jordan@northwind.example',
      client_id: clientA,
    });

    const techRole = await createRoleWithPermissions(db, tenant, 'Tech Role', [
      ['ticket', 'read'],
      ['ticket', 'update'],
      ['system_settings', 'update'],
    ]);

    techAlphaId = await createUser(db, tenant, {
      email: 'alice@msp.example',
      first_name: 'Alice',
      last_name: 'Anderson',
      user_type: 'internal',
    });
    techBravoId = await createUser(db, tenant, {
      email: 'ben@msp.example',
      first_name: 'Ben',
      last_name: 'Baker',
      user_type: 'internal',
    });
    await scoped.table('user_roles').insert([
      { tenant, user_id: techAlphaId, role_id: techRole },
      { tenant, user_id: techBravoId, role_id: techRole },
    ]);

    boardA = uuidv4();
    await scoped.table('boards').insert({
      tenant,
      board_id: boardA,
      board_name: 'Service Desk',
      is_default: true,
    });

    statusNew = uuidv4();
    statusInProgress = uuidv4();
    await scoped.table('statuses').insert([
      {
        tenant,
        status_id: statusNew,
        board_id: boardA,
        name: 'New',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 1,
        is_default: true,
        is_closed: false,
      },
      {
        tenant,
        status_id: statusInProgress,
        board_id: boardA,
        name: 'In Progress',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 2,
        is_default: false,
        is_closed: false,
      },
    ]);

    priorityHigh = uuidv4();
    await scoped.table('priorities').insert({
      tenant,
      priority_id: priorityHigh,
      priority_name: 'High',
      item_type: 'ticket',
      order_number: 1,
      color: '#ef4444',
      created_by: techAlphaId,
    });
  }, 900_000);

  afterAll(async () => {
    if (previousEdition === undefined) {
      delete process.env.EDITION;
    } else {
      process.env.EDITION = previousEdition;
    }
    if (previousDbNameServer === undefined) {
      delete process.env.DB_NAME_SERVER;
    } else {
      process.env.DB_NAME_SERVER = previousDbNameServer;
    }
    await destroyTenantConnection().catch(() => undefined);
    await db?.destroy().catch(() => undefined);
    if (migrationsDir) {
      await rm(migrationsDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    clearChatChannelProvidersForTest();
    resetTeamsBotTokenCacheForTests();
    resetTeamsBotCredentialsCacheForTests();

    vi.stubEnv('TEAMS_BOT_APP_ID', 'bot-app-t013');
    vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', 'bot-tenant-t013');
    vi.stubEnv('TEAMS_BOT_APP_PASSWORD', 'bot-secret-t013');

    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await scoped.table('teams_notification_deliveries').delete();
    await scoped.table('teams_conversation_references').delete();
    await otherScoped.table('teams_conversation_references').delete();
    await seedIntegration(tenant);
  });

  afterEach(() => {
    clearChatChannelProvidersForTest();
    resetTeamsBotTokenCacheForTests();
    resetTeamsBotCredentialsCacheForTests();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('registers into the EE seam and lists tenant-isolated bot-installed channels with human-readable names and remediation hints', async () => {
    await eeSeam.ensureChatChannelProvidersRegistered();
    expect(listChatChannelProviders().map((p) => p.id)).toEqual([
      MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
    ]);

    // 1. No channels installed yet -> available with bot_not_installed_in_team remediation
    let listed = await runWithTenant(tenant, () => eeSeam.listChatChannelProvidersImpl(tenant));
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
      displayName: 'Microsoft Teams',
      configured: true,
      available: true,
      channels: [],
      remediationHint: {
        code: 'bot_not_installed_in_team',
        settingsPath: '/msp/settings/integrations',
      },
    });

    // 2. Seed two channels for this tenant + one channel for another tenant
    await upsertTeamsChannelConversationReference({
      tenantId: tenant,
      activity: {
        serviceUrl: SERVICE_URL,
        channelId: 'msteams',
        conversation: { id: CHANNEL_TRIAGE_ID, conversationType: 'channel' },
        channelData: {
          tenant: { id: 'aad-tenant-1' },
          team: { id: '19:team-sd@thread.tacv2', name: 'Service Desk' },
          channel: { id: CHANNEL_TRIAGE_ID, name: 'Customer Triage' },
        },
      },
    });
    await upsertTeamsChannelConversationReference({
      tenantId: tenant,
      activity: {
        serviceUrl: SERVICE_URL,
        channelId: 'msteams',
        conversation: { id: CHANNEL_ESCALATIONS_ID, conversationType: 'channel' },
        channelData: {
          tenant: { id: 'aad-tenant-1' },
          team: { id: '19:team-sd@thread.tacv2', name: 'Service Desk' },
          channel: { id: CHANNEL_ESCALATIONS_ID, name: 'Escalations' },
        },
      },
    });
    // Also insert a second user-scoped channel ref for CHANNEL_TRIAGE_ID to confirm deduping
    await scoped.table('teams_conversation_references').insert({
      tenant,
      microsoft_user_id: 'aad-user-dup',
      conversation_id: `${CHANNEL_TRIAGE_ID};messageid=999`,
      conversation_type: 'channel',
      service_url: SERVICE_URL,
      tenant_id_aad: 'aad-tenant-1',
      channel_id_bot_framework: 'msteams',
      context: JSON.stringify({
        channelMetadata: {
          teamId: '19:team-sd@thread.tacv2',
          channelId: CHANNEL_TRIAGE_ID,
        },
      }),
      last_activity_at: new Date(),
      updated_at: new Date(),
    });
    // Another tenant's channel must not leak
    await upsertTeamsChannelConversationReference({
      tenantId: otherTenant,
      activity: {
        serviceUrl: SERVICE_URL,
        channelId: 'msteams',
        conversation: { id: '19:other-tenant@thread.tacv2', conversationType: 'channel' },
        channelData: {
          tenant: { id: 'aad-tenant-other' },
          team: { id: '19:team-other@thread.tacv2', name: 'Other MSP' },
          channel: { id: '19:other-tenant@thread.tacv2', name: 'Secret Channel' },
        },
      },
    });

    listed = await runWithTenant(tenant, () => eeSeam.listChatChannelProvidersImpl(tenant));
    expect(listed[0]).toMatchObject({
      provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
      configured: true,
      available: true,
      remediationHint: null,
    });
    expect(listed[0].channels).toEqual([
      {
        provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
        channelId: CHANNEL_TRIAGE_ID,
        containerId: '19:team-sd@thread.tacv2',
        containerName: 'Service Desk',
        channelName: 'Customer Triage',
        displayName: 'Service Desk / Customer Triage',
        ready: true,
        readinessStatus: 'ready',
      },
      {
        provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
        channelId: CHANNEL_ESCALATIONS_ID,
        containerId: '19:team-sd@thread.tacv2',
        containerName: 'Service Desk',
        channelName: 'Escalations',
        displayName: 'Service Desk / Escalations',
        ready: true,
        readinessStatus: 'ready',
      },
    ]);
    // Confirm canonical bot ref exists
    const canonicalRef = await scoped
      .table('teams_conversation_references')
      .where({ microsoft_user_id: TEAMS_CHANNEL_BOT_USER_ID, conversation_id: CHANNEL_TRIAGE_ID })
      .first();
    expect(canonicalRef).toBeDefined();

    // 3. Disabled channel_bot -> channel_bot_disabled remediation
    await seedIntegration(tenant, { enabled_capabilities: ['personal_bot'] });
    const disabledCaps = await runWithTenant(tenant, () =>
      microsoftTeamsChatChannelProvider.listChannels(tenant)
    );
    expect(disabledCaps).toMatchObject({
      configured: true,
      available: false,
      channels: [],
      remediationHint: { code: 'channel_bot_disabled', settingsPath: '/msp/settings/integrations' },
    });

    // 4. Inactive integration -> integration_inactive remediation
    await seedIntegration(tenant, { install_status: 'not_configured' });
    const inactive = await runWithTenant(tenant, () =>
      microsoftTeamsChatChannelProvider.listChannels(tenant)
    );
    expect(inactive).toMatchObject({
      configured: false,
      available: false,
      channels: [],
      remediationHint: { code: 'integration_inactive', settingsPath: '/msp/settings/integrations' },
    });
  });

  it('loads live ticket card context, posts Adaptive Card v1.5 to Bot Framework, records delivery idempotently, and prevents duplicate sends', async () => {
    await upsertTeamsChannelConversationReference({
      tenantId: tenant,
      activity: {
        serviceUrl: SERVICE_URL,
        channelId: 'msteams',
        conversation: { id: CHANNEL_TRIAGE_ID, conversationType: 'channel' },
        channelData: {
          tenant: { id: 'aad-tenant-1' },
          team: { id: '19:team-sd@thread.tacv2', name: 'Service Desk' },
          channel: { id: CHANNEL_TRIAGE_ID, name: 'Customer Triage' },
        },
      },
    });

    // Restrict tenant allowed_actions to verify card respects DB config (omit reply_to_contact)
    await seedIntegration(tenant, {
      allowed_actions: ['assign_ticket', 'change_status', 'add_note'],
    });

    const { ticketId, ticketNumber } = await createTicket({ assigned_to: null });
    const payload = makePayload(ticketId, ticketNumber);

    fetchMock
      .mockResolvedValueOnce(tokenResponse('token-t013-1'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: `${CHANNEL_TRIAGE_ID};messageid=1733741111111`,
            activityId: '1733741111111',
          }),
          {
            status: 201,
            headers: {
              'Content-Type': 'application/json',
              'request-id': 'req-t013-ok',
            },
          }
        )
      );

    const firstResult = await runWithTenant(tenant, () =>
      eeSeam.deliverChatTicketCardImpl(payload)
    );
    expect(firstResult).toEqual({
      status: 'delivered',
      providerMessageId: '1733741111111',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toBe(TOKEN_URL);
    expect(String(fetchMock.mock.calls[1][0])).toBe(
      'https://smba.trafficmanager.net/amer/v3/conversations'
    );

    const sentBody = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    expect(sentBody.isGroup).toBe(true);
    expect(sentBody.channelData).toEqual({
      channel: { id: CHANNEL_TRIAGE_ID },
      tenant: { id: 'aad-tenant-1' },
    });
    expect(sentBody.bot).toEqual({ id: '28:bot-app-t013' });

    const cardAttachment = sentBody.activity.attachments[0];
    expect(cardAttachment.contentType).toBe(TEAMS_ADAPTIVE_CARD_CONTENT_TYPE);
    expect(cardAttachment.content.version).toBe('1.5');
    expect(cardAttachment.content.msteams).toEqual({ width: 'Full' });

    // Live DB board statuses & authorized technicians populated from S9 loadChatTicketCardContext
    const actions = cardAttachment.content.actions;
    expect(actions.map((a: any) => a.title)).toEqual([
      'Claim & Acknowledge',
      'Assign',
      'Change Status',
      'Add Note',
      'Open in AlgaPSA',
    ]);
    const assignCard = actions[1] as TeamsAdaptiveCardShowCardAction;
    expect((assignCard.card.body[0] as any).choices).toEqual([
      { title: 'Alice Anderson', value: techAlphaId },
      { title: 'Ben Baker', value: techBravoId },
    ]);
    const statusCard = actions[2] as TeamsAdaptiveCardShowCardAction;
    expect((statusCard.card.body[0] as any).choices).toEqual([
      { title: 'New', value: statusNew },
      { title: 'In Progress', value: statusInProgress },
    ]);
    expect(actions[4]).toEqual({
      type: 'Action.OpenUrl',
      title: 'Open in AlgaPSA',
      url: `https://psa.t013.example.test/msp/tickets/${ticketId}`,
    });

    const expectedKey = computeTeamsDeliveryIdempotencyKey({
      tenant,
      destinationType: 'channel',
      destinationId: CHANNEL_TRIAGE_ID,
      attemptNumber: 1,
      idempotencyNonce: payload.dedupeKey,
    });

    const rows = await scoped.table('teams_notification_deliveries').select('*');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenant,
      category: 'new_ticket',
      destination_type: 'channel',
      destination_id: CHANNEL_TRIAGE_ID,
      idempotency_key: expectedKey,
      provider_message_id: '1733741111111',
      provider_request_id: 'req-t013-ok',
      status: 'delivered',
      error_code: null,
    });
    expect(rows[0].sent_at).not.toBeNull();
    expect(rows[0].delivered_at).not.toBeNull();

    // Replay with the same dedupeKey must NOT call fetch again and must NOT insert a duplicate row
    const duplicateResult = await runWithTenant(tenant, () =>
      eeSeam.deliverChatTicketCardImpl(payload)
    );
    expect(duplicateResult).toEqual({
      status: 'skipped',
      reason: 'duplicate_delivery',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const rowsAfterReplay = await scoped.table('teams_notification_deliveries').select('*');
    expect(rowsAfterReplay).toHaveLength(1);
  });

  it('returns actionable bot_not_installed_in_team failure and persists valid DB error_code when channel reference is missing or Bot Framework returns 403/404', async () => {
    const { ticketId, ticketNumber } = await createTicket();

    // Case 1: No channel conversation reference in DB (bot not installed in target team)
    const missingRefPayload = makePayload(ticketId, ticketNumber, {
      destination: {
        provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
        channelId: CHANNEL_UNINSTALLED_ID,
        displayName: 'Uninstalled Team / General',
      },
      dedupeKey: `rule-t013:${ticketId}:missing-ref`,
    });

    const missingRefResult = await runWithTenant(tenant, () =>
      microsoftTeamsChatChannelProvider.sendTicketCard(missingRefPayload)
    );
    expect(missingRefResult).toMatchObject({
      status: 'failed',
      errorCode: 'bot_not_installed_in_team',
      retryable: false,
    });
    if (missingRefResult.status === 'failed') {
      expect(missingRefResult.errorMessage).toContain('not installed');
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const missingRefRow = await scoped
      .table('teams_notification_deliveries')
      .where({ destination_id: CHANNEL_UNINSTALLED_ID })
      .first();
    expect(missingRefRow).toMatchObject({
      destination_type: 'channel',
      status: 'failed',
      error_code: 'package_misconfigured',
      retryable: false,
    });

    // Case 2 & 3: Channel reference exists, but Bot Framework rejects with 403 and 404
    await upsertTeamsChannelConversationReference({
      tenantId: tenant,
      activity: {
        serviceUrl: SERVICE_URL,
        channelId: 'msteams',
        conversation: { id: CHANNEL_TRIAGE_ID, conversationType: 'channel' },
        channelData: {
          tenant: { id: 'aad-tenant-1' },
          team: { id: '19:team-sd@thread.tacv2', name: 'Service Desk' },
          channel: { id: CHANNEL_TRIAGE_ID, name: 'Customer Triage' },
        },
      },
    });

    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response('BotNotInConversationRoster', { status: 403, statusText: 'Forbidden' }))
      .mockResolvedValueOnce(new Response('ConversationNotFound', { status: 404, statusText: 'Not Found' }));

    const result403 = await runWithTenant(tenant, () =>
      microsoftTeamsChatChannelProvider.sendTicketCard(
        makePayload(ticketId, ticketNumber, { dedupeKey: `rule-t013:${ticketId}:bf-403` })
      )
    );
    expect(result403).toMatchObject({
      status: 'failed',
      errorCode: 'bot_not_installed_in_team',
      retryable: false,
    });

    const result404 = await runWithTenant(tenant, () =>
      microsoftTeamsChatChannelProvider.sendTicketCard(
        makePayload(ticketId, ticketNumber, { dedupeKey: `rule-t013:${ticketId}:bf-404` })
      )
    );
    expect(result404).toMatchObject({
      status: 'failed',
      errorCode: 'bot_not_installed_in_team',
      retryable: false,
    });

    const failedRows = await scoped
      .table('teams_notification_deliveries')
      .where({ destination_id: CHANNEL_TRIAGE_ID })
      .orderBy('created_at', 'asc');
    expect(failedRows).toHaveLength(2);
    expect(failedRows[0]).toMatchObject({
      destination_type: 'channel',
      status: 'failed',
      error_code: 'graph_unauthorized',
      retryable: false,
    });
    expect(failedRows[1]).toMatchObject({
      destination_type: 'channel',
      status: 'failed',
      error_code: 'graph_not_found',
      retryable: false,
    });
  });

  it('records skipped delivery rows and does not post when integration is inactive or channel_bot is disabled', async () => {
    const { ticketId, ticketNumber } = await createTicket();

    // 1. channel_bot disabled
    await seedIntegration(tenant, { enabled_capabilities: ['personal_bot'] });
    const capDisabledResult = await runWithTenant(tenant, () =>
      microsoftTeamsChatChannelProvider.sendTicketCard(
        makePayload(ticketId, ticketNumber, { dedupeKey: `rule-t013:${ticketId}:cap-off` })
      )
    );
    expect(capDisabledResult).toEqual({
      status: 'skipped',
      reason: 'capability_disabled',
    });

    // 2. Integration inactive
    await seedIntegration(tenant, { install_status: 'not_configured' });
    const inactiveResult = await runWithTenant(tenant, () =>
      microsoftTeamsChatChannelProvider.sendTicketCard(
        makePayload(ticketId, ticketNumber, { dedupeKey: `rule-t013:${ticketId}:inactive` })
      )
    );
    expect(inactiveResult).toEqual({
      status: 'skipped',
      reason: 'integration_inactive',
    });

    expect(fetchMock).not.toHaveBeenCalled();

    const rows = await scoped
      .table('teams_notification_deliveries')
      .orderBy('created_at', 'asc');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      destination_type: 'channel',
      status: 'skipped',
      error_code: 'feature_disabled',
    });
    expect(rows[1]).toMatchObject({
      destination_type: 'channel',
      status: 'skipped',
      error_code: 'integration_inactive',
    });
  });

  it('T012/F026: sendTeamsTestChannelCardImpl runs end-to-end through MicrosoftTeamsChatChannelProvider with the nil UUID without DB or card errors', async () => {
    await upsertTeamsChannelConversationReference({
      tenantId: tenant,
      activity: {
        serviceUrl: SERVICE_URL,
        channelId: 'msteams',
        conversation: { id: CHANNEL_TRIAGE_ID, conversationType: 'channel' },
        channelData: {
          tenant: { id: 'aad-tenant-1' },
          team: { id: '19:team-sd@thread.tacv2', name: 'Service Desk' },
          channel: { id: CHANNEL_TRIAGE_ID, name: 'Customer Triage' },
        },
      },
    });

    const adminUser = {
      user_id: techAlphaId,
      user_type: 'internal',
      tenant,
      roles: [],
    };

    fetchMock
      .mockResolvedValueOnce(tokenResponse('token-t012-test-card'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: `${CHANNEL_TRIAGE_ID};messageid=1733742222222`,
            activityId: '1733742222222',
          }),
          {
            status: 201,
            headers: {
              'Content-Type': 'application/json',
              'request-id': 'req-t012-1',
            },
          }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: `${CHANNEL_TRIAGE_ID};messageid=1733743333333`,
            activityId: '1733743333333',
          }),
          {
            status: 201,
            headers: {
              'Content-Type': 'application/json',
              'request-id': 'req-t012-2',
            },
          }
        )
      );

    const first = await runWithTenant(tenant, () =>
      sendTeamsTestChannelCardImpl(
        adminUser,
        { tenant },
        {
          channelId: CHANNEL_TRIAGE_ID,
          containerId: '19:team-sd@thread.tacv2',
          displayName: 'Service Desk / Customer Triage',
        }
      )
    );
    expect(first).toEqual({
      status: 'sent',
      detail: 'Teams test ticket card sent to Service Desk / Customer Triage.',
      providerMessageId: '1733742222222',
    });

    const sentBody = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    const cardAttachment = sentBody.activity.attachments[0];
    expect(cardAttachment.contentType).toBe(TEAMS_ADAPTIVE_CARD_CONTENT_TYPE);
    expect(cardAttachment.content.version).toBe('1.5');
    expect(cardAttachment.content.body[1].text).toBe('TEST-0001 — AlgaPSA Teams channel test card');
    // Nil UUID has no DB ticket context, so Assign/Change Status pickers (which require choices) are cleanly omitted
    expect(cardAttachment.content.actions.map((a: any) => a.title)).toEqual([
      'Claim & Acknowledge',
      'Add Note / Reply',
      'Open in AlgaPSA',
    ]);
    expect(cardAttachment.content.actions[2]).toEqual({
      type: 'Action.OpenUrl',
      title: 'Open in AlgaPSA',
      url: 'https://psa.t013.example.test/msp/tickets/00000000-0000-0000-0000-000000000000',
    });

    // Second test card uses a unique dedupeKey so it is not skipped as a duplicate
    const second = await runWithTenant(tenant, () =>
      sendTeamsTestChannelCardImpl(
        adminUser,
        { tenant },
        {
          channelId: CHANNEL_TRIAGE_ID,
          displayName: 'Service Desk / Customer Triage',
        }
      )
    );
    expect(second).toEqual({
      status: 'sent',
      detail: 'Teams test ticket card sent to Service Desk / Customer Triage.',
      providerMessageId: '1733743333333',
    });

    const rows = await scoped
      .table('teams_notification_deliveries')
      .where({ destination_type: 'channel', destination_id: CHANNEL_TRIAGE_ID })
      .orderBy('created_at', 'asc');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ status: 'delivered', provider_message_id: '1733742222222' });
    expect(rows[1]).toMatchObject({ status: 'delivered', provider_message_id: '1733743333333' });
  });
});
