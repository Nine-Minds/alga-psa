import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const state = {
    integration: {
      selected_profile_id: 'profile-1',
      install_status: 'active',
      enabled_capabilities: ['activity_notifications'],
      notification_categories: ['assignment'],
      notification_channels: null as Record<string, unknown> | string | null,
      app_id: 'teams-app-1',
      package_metadata: { baseUrl: 'https://psa.example.com' },
    } as Record<string, unknown> | null,
    profile: {
      profile_id: 'profile-1',
      client_id: 'client-1',
      tenant_id: 'aad-tenant-1',
      client_secret_ref: 'secret-ref',
      is_archived: false,
    } as Record<string, unknown> | null,
    accountLinks: [{ provider: 'microsoft', provider_account_id: 'aad-user-1' }] as Array<Record<string, string>>,
    conversationReference: {
      tenant: '22222222-2222-2222-2222-222222222222',
      microsoftUserId: 'aad-user-1',
      conversationId: 'conversation-1',
      conversationType: 'personal',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      tenantIdAad: 'aad-tenant-1',
      channelIdBotFramework: 'msteams',
      lastActivityAt: '2026-07-01T00:00:00.000Z',
      createdAt: '2026-07-01T00:00:00.000Z',
      updatedAt: '2026-07-01T00:00:00.000Z',
    } as Record<string, unknown> | null,
    deliveryRows: [] as Array<Record<string, unknown>>,
  };

  function query(table: string) {
    return {
      where() {
        return this;
      },
      andWhere(callback?: (builder: any) => void) {
        if (callback) {
          callback({
            whereNull() {
              return this;
            },
            orWhere() {
              return this;
            },
          });
        }
        return this;
      },
      async first() {
        if (table === 'teams_integrations') {
          return state.integration ?? undefined;
        }
        if (table === 'microsoft_profiles') {
          return state.profile ?? undefined;
        }
        throw new Error(`Unexpected table: ${table}`);
      },
    };
  }

  const knex = Object.assign((table: string) => query(table), {
    fn: {
      now: vi.fn(() => new Date('2026-07-06T10:00:00.000Z')),
    },
  });

  return {
    state,
    createTenantKnexMock: vi.fn(async () => ({ knex, tenant: '22222222-2222-2222-2222-222222222222' })),
    writeTeamsDeliveryRowMock: vi.fn(async (row: Record<string, unknown>) => {
      state.deliveryRows.push(row);
      return { inserted: true, idempotencyKey: `key-${state.deliveryRows.length}`, deliveryId: `delivery-${state.deliveryRows.length}` };
    }),
    fetchMicrosoftGraphAppTokenMock: vi.fn(async () => 'graph-token'),
    publishWorkflowEventMock: vi.fn(async () => undefined),
    sendBotActivityMock: vi.fn(async () => ({ status: 'sent' as const })),
    getLatestConversationReferenceMock: vi.fn(async () => state.conversationReference),
    getUserWithRolesMock: vi.fn(async () => null as Record<string, unknown> | null),
    loadChatTicketCardContextMock: vi.fn(async () => null as Record<string, unknown> | null),
    warnMock: vi.fn(),
  };
});

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  getUserWithRoles: (...args: unknown[]) => hoisted.getUserWithRolesMock(...args),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
  }),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    warn: hoisted.warnMock,
  },
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getTenantSecret: vi.fn(async () => 'client-secret'),
  })),
}));

vi.mock('@alga-psa/auth', () => ({
  getSSORegistry: () => ({
    listOAuthAccountLinksForUser: vi.fn(async () => hoisted.state.accountLinks),
  }),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: (...args: unknown[]) => hoisted.publishWorkflowEventMock(...args),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  buildNotificationDeliveredPayload: (value: unknown) => value,
  buildNotificationFailedPayload: (value: unknown) => value,
  buildNotificationSentPayload: (value: unknown) => value,
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/graphAuth', () => ({
  fetchMicrosoftGraphAppToken: (...args: unknown[]) => hoisted.fetchMicrosoftGraphAppTokenMock(...args),
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/notifications/teamsDeliveryRecorder', () => ({
  writeTeamsDeliveryRow: (...args: unknown[]) => hoisted.writeTeamsDeliveryRowMock(...args),
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotConnector', () => ({
  sendBotActivity: (...args: unknown[]) => hoisted.sendBotActivityMock(...args),
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences', () => ({
  getLatestTeamsConversationReferenceImpl: (...args: unknown[]) => hoisted.getLatestConversationReferenceMock(...args),
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/teamsPsaData', () => ({
  loadChatTicketCardContext: (...args: unknown[]) => hoisted.loadChatTicketCardContextMock(...args),
}));

import { deliverTeamsNotificationImpl } from '@alga-psa/ee-microsoft-teams/lib/notifications/teamsNotificationDelivery';

function notification(overrides: Record<string, unknown> = {}) {
  return {
    tenant: '22222222-2222-2222-2222-222222222222',
    internal_notification_id: '11111111-1111-1111-1111-111111111111',
    user_id: '33333333-3333-3333-3333-333333333333',
    template_name: 'ticket-assigned',
    title: 'Ticket assigned',
    message: 'A ticket was assigned to you',
    link: '/msp/tickets/ticket-1',
    metadata: { attempt_number: 1 },
    ...overrides,
  };
}

function graphResponse(status: number, requestId = 'request-1') {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? 'OK' : 'Error',
    headers: {
      get: (name: string) => (name === 'request-id' ? requestId : null),
    },
    text: vi.fn(async () => ''),
  } as unknown as Response;
}

describe('deliverTeamsNotificationImpl per-category channel routing (F044/F045)', () => {
  beforeEach(() => {
    hoisted.state.integration = {
      selected_profile_id: 'profile-1',
      install_status: 'active',
      enabled_capabilities: ['activity_notifications'],
      notification_categories: ['assignment'],
      notification_channels: null,
      app_id: 'teams-app-1',
      package_metadata: { baseUrl: 'https://psa.example.com' },
    };
    hoisted.state.profile = {
      profile_id: 'profile-1',
      client_id: 'client-1',
      tenant_id: 'aad-tenant-1',
      client_secret_ref: 'secret-ref',
      is_archived: false,
    };
    hoisted.state.accountLinks = [{ provider: 'microsoft', provider_account_id: 'aad-user-1' }];
    hoisted.state.conversationReference = {
      tenant: '22222222-2222-2222-2222-222222222222',
      microsoftUserId: 'aad-user-1',
      conversationId: 'conversation-1',
      conversationType: 'personal',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      tenantIdAad: 'aad-tenant-1',
      channelIdBotFramework: 'msteams',
      lastActivityAt: '2026-07-01T00:00:00.000Z',
      createdAt: '2026-07-01T00:00:00.000Z',
      updatedAt: '2026-07-01T00:00:00.000Z',
    };
    hoisted.state.deliveryRows.length = 0;
    hoisted.writeTeamsDeliveryRowMock.mockClear();
    hoisted.fetchMicrosoftGraphAppTokenMock.mockClear();
    hoisted.publishWorkflowEventMock.mockClear();
    hoisted.sendBotActivityMock.mockReset();
    hoisted.sendBotActivityMock.mockResolvedValue({ status: 'sent' as const });
    hoisted.getLatestConversationReferenceMock.mockReset();
    hoisted.getLatestConversationReferenceMock.mockImplementation(async () => hoisted.state.conversationReference);
    hoisted.getUserWithRolesMock.mockReset();
    hoisted.getUserWithRolesMock.mockResolvedValue(null);
    hoisted.loadChatTicketCardContextMock.mockReset();
    hoisted.loadChatTicketCardContextMock.mockResolvedValue(null);
    hoisted.warnMock.mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => graphResponse(200, 'request-200')));
  });

  it('T076: bot_dm preference sends a proactive Adaptive Card DM and records a bot_dm delivered row', async () => {
    hoisted.state.integration = {
      ...hoisted.state.integration,
      notification_channels: { assignment: 'bot_dm' },
    };

    const result = await deliverTeamsNotificationImpl(notification());

    expect(result).toEqual({
      status: 'delivered',
      category: 'assignment',
      providerMessageId: null,
    });

    expect(hoisted.getLatestConversationReferenceMock).toHaveBeenCalledWith({
      tenant: '22222222-2222-2222-2222-222222222222',
      microsoftUserId: 'aad-user-1',
    });

    expect(hoisted.sendBotActivityMock).toHaveBeenCalledTimes(1);
    const sendInput = hoisted.sendBotActivityMock.mock.calls[0][0] as {
      serviceUrl: string;
      conversationId: string;
      activity: {
        type: string;
        text: string;
        attachments: Array<{ contentType: string; content: Record<string, any> }>;
      };
    };
    expect(sendInput.serviceUrl).toBe('https://smba.trafficmanager.net/amer/');
    expect(sendInput.conversationId).toBe('conversation-1');
    expect(sendInput.activity.type).toBe('message');
    expect(sendInput.activity.attachments).toHaveLength(1);
    const attachment = sendInput.activity.attachments[0];
    expect(attachment.contentType).toBe('application/vnd.microsoft.card.adaptive');
    expect(attachment.content.type).toBe('AdaptiveCard');
    expect(attachment.content.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'TextBlock', text: 'Ticket assigned' }),
        expect.objectContaining({ type: 'TextBlock', text: 'A ticket was assigned to you' }),
      ])
    );
    const actions = attachment.content.actions as Array<{ type: string; title: string; url: string }>;
    expect(actions[0]).toMatchObject({ type: 'Action.OpenUrl', title: 'Open in AlgaPSA' });
    expect(actions[0].url).toContain('https://teams.microsoft.com/l/entity/');
    expect(actions[1]).toMatchObject({
      type: 'Action.OpenUrl',
      url: 'https://psa.example.com/msp/tickets/ticket-1',
    });

    expect(hoisted.state.deliveryRows).toHaveLength(1);
    expect(hoisted.state.deliveryRows[0]).toMatchObject({
      status: 'delivered',
      destinationType: 'bot_dm',
      destinationId: 'aad-user-1',
      providerMessageId: null,
      category: 'assignment',
    });
  });

  it('names the tenant\'s own app in the DM card and in the fallback title', async () => {
    hoisted.state.integration = {
      ...hoisted.state.integration,
      notification_channels: { assignment: 'both' },
      branding_enabled: true,
      branding: { appName: 'Contoso IT Desk', accentColor: '#123ABC', iconFileId: null },
    };

    await deliverTeamsNotificationImpl({ ...notification(), title: '' });

    const { activity } = (hoisted.sendBotActivityMock.mock.calls[0] as any)[0];
    expect(activity.attachments[0].content.actions[0].title).toBe('Open in Contoso IT Desk');
    expect(JSON.stringify(activity)).not.toContain('AlgaPSA');
    const graphBody = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    expect(graphBody.topic.value).toBe('Contoso IT Desk notification');
  });

  it('T077: bot_dm preference without a conversation reference records a typed skipped row and sends nothing', async () => {
    hoisted.state.integration = {
      ...hoisted.state.integration,
      notification_channels: { assignment: 'bot_dm' },
    };
    hoisted.state.conversationReference = null;
    hoisted.getLatestConversationReferenceMock.mockResolvedValue(null);

    const result = await deliverTeamsNotificationImpl(notification());

    expect(result).toEqual({ status: 'skipped', reason: 'missing_conversation_reference' });
    expect(hoisted.sendBotActivityMock).not.toHaveBeenCalled();
    // No Graph activity-feed call either.
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(hoisted.fetchMicrosoftGraphAppTokenMock).not.toHaveBeenCalled();

    expect(hoisted.state.deliveryRows).toHaveLength(1);
    expect(hoisted.state.deliveryRows[0]).toMatchObject({
      status: 'skipped',
      destinationType: 'bot_dm',
      destinationId: 'aad-user-1',
      errorCode: 'user_not_mapped',
      errorMessage: 'missing_conversation_reference',
      retryable: false,
    });
  });

  it('T078: bot_dm preference never calls the Graph activity-feed endpoint', async () => {
    hoisted.state.integration = {
      ...hoisted.state.integration,
      notification_channels: { assignment: 'bot_dm' },
    };

    await deliverTeamsNotificationImpl(notification());

    expect(hoisted.sendBotActivityMock).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(hoisted.fetchMicrosoftGraphAppTokenMock).not.toHaveBeenCalled();
  });

  it('T078: activity_feed preference (explicit) never calls the bot connector', async () => {
    hoisted.state.integration = {
      ...hoisted.state.integration,
      notification_channels: { assignment: 'activity_feed' },
    };

    const result = await deliverTeamsNotificationImpl(notification());

    expect(result).toMatchObject({ status: 'delivered', providerMessageId: 'request-200' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(String((globalThis.fetch as any).mock.calls[0][0])).toContain('/teamwork/sendActivityNotification');
    expect(hoisted.sendBotActivityMock).not.toHaveBeenCalled();
    expect(hoisted.getLatestConversationReferenceMock).not.toHaveBeenCalled();
    expect(hoisted.state.deliveryRows).toHaveLength(1);
    expect(hoisted.state.deliveryRows[0]).toMatchObject({
      status: 'delivered',
      destinationType: 'user_activity',
    });
  });

  it('T078: absent channel preference defaults to activity feed only', async () => {
    const result = await deliverTeamsNotificationImpl(notification());

    expect(result).toMatchObject({ status: 'delivered', providerMessageId: 'request-200' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(hoisted.sendBotActivityMock).not.toHaveBeenCalled();
    expect(hoisted.state.deliveryRows).toHaveLength(1);
    expect(hoisted.state.deliveryRows[0]).toMatchObject({ destinationType: 'user_activity' });
  });

  it('T079: both preference delivers on both channels and records two rows with distinct destination types', async () => {
    hoisted.state.integration = {
      ...hoisted.state.integration,
      notification_channels: { assignment: 'both' },
    };

    const result = await deliverTeamsNotificationImpl(notification());

    expect(result).toMatchObject({ status: 'delivered', providerMessageId: 'request-200' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(hoisted.sendBotActivityMock).toHaveBeenCalledTimes(1);

    expect(hoisted.state.deliveryRows).toHaveLength(2);
    const destinationTypes = hoisted.state.deliveryRows.map((row) => row.destinationType).sort();
    expect(destinationTypes).toEqual(['bot_dm', 'user_activity']);
    expect(hoisted.state.deliveryRows.every((row) => row.status === 'delivered')).toBe(true);
  });

  it('T079: both preference still returns the activity-feed result when the bot DM fails, with both rows written', async () => {
    hoisted.state.integration = {
      ...hoisted.state.integration,
      notification_channels: { assignment: 'both' },
    };
    hoisted.sendBotActivityMock.mockRejectedValue(new Error('bot framework unavailable'));

    const result = await deliverTeamsNotificationImpl(notification());

    expect(result).toMatchObject({ status: 'delivered', providerMessageId: 'request-200' });
    expect(hoisted.state.deliveryRows).toHaveLength(2);
    expect(hoisted.state.deliveryRows.find((row) => row.destinationType === 'user_activity')).toMatchObject({
      status: 'delivered',
    });
    expect(hoisted.state.deliveryRows.find((row) => row.destinationType === 'bot_dm')).toMatchObject({
      status: 'failed',
      errorCode: 'transient',
      errorMessage: 'bot framework unavailable',
      retryable: true,
    });
  });

  it('records a failed retryable bot_dm row and returns a typed failure when the DM send throws in bot_dm-only mode', async () => {
    hoisted.state.integration = {
      ...hoisted.state.integration,
      notification_channels: { assignment: 'bot_dm' },
    };
    hoisted.sendBotActivityMock.mockRejectedValue(new Error('bot framework unavailable'));

    const result = await deliverTeamsNotificationImpl(notification());

    expect(result).toEqual({
      status: 'failed',
      category: 'assignment',
      errorCode: 'teams_bot_delivery_failed',
      errorMessage: 'bot framework unavailable',
      retryable: true,
    });
    expect(hoisted.state.deliveryRows).toHaveLength(1);
    expect(hoisted.state.deliveryRows[0]).toMatchObject({
      status: 'failed',
      destinationType: 'bot_dm',
      errorCode: 'transient',
      retryable: true,
    });
  });

  it('records a skipped bot_dm row when the bot connector reports it cannot send', async () => {
    hoisted.state.integration = {
      ...hoisted.state.integration,
      notification_channels: { assignment: 'bot_dm' },
    };
    hoisted.sendBotActivityMock.mockResolvedValue({
      status: 'skipped' as const,
      reason: 'teams_bot_credentials_not_configured',
    });

    const result = await deliverTeamsNotificationImpl(notification());

    expect(result).toEqual({ status: 'skipped', reason: 'teams_bot_credentials_not_configured' });
    expect(hoisted.state.deliveryRows).toHaveLength(1);
    expect(hoisted.state.deliveryRows[0]).toMatchObject({
      status: 'skipped',
      destinationType: 'bot_dm',
      errorCode: 'package_misconfigured',
      errorMessage: 'teams_bot_credentials_not_configured',
      retryable: false,
    });
  });

  describe('actionable ticket cards in proactive Bot DMs (F024 / S17)', () => {
    const TICKET_UUID = '44444444-4444-4444-8444-444444444444';

    function buildTicketContext(overrides: Partial<{
      assignedTo: string | null;
      assignedToName: string | null;
    }> = {}) {
      const assignedTo = overrides.assignedTo !== undefined ? overrides.assignedTo : null;
      const assignedToName = overrides.assignedToName !== undefined ? overrides.assignedToName : null;
      return {
        ticket: {
          ticketId: TICKET_UUID,
          ticketNumber: 'T-777',
          title: 'Outlook failing to sync',
          description: 'Mailbox authentication keeps prompting.',
          boardId: '55555555-5555-4555-8555-555555555555',
          boardName: 'Service Desk',
          statusId: '66666666-6666-4666-8666-666666666666',
          statusName: 'New',
          statusIsClosed: false,
          statusColor: '#2563eb',
          priorityId: '77777777-7777-4777-8777-777777777777',
          priorityName: 'High',
          priorityColor: '#dc2626',
          clientId: '88888888-8888-4888-8888-888888888888',
          clientName: 'Contoso Ltd',
          contactId: '99999999-9999-4999-8999-999999999999',
          contactName: 'Taylor Client',
          assignedTo,
          assignedToName,
          assignedTeamId: null,
          ticketOrigin: 'inbound_email',
          source: 'email',
          enteredAt: '2026-12-09T10:00:00.000Z',
          updatedAt: '2026-12-09T10:05:00.000Z',
          isUnassigned: !assignedTo,
        },
        statuses: [
          { statusId: '66666666-6666-4666-8666-666666666666', name: 'New', isClosed: false, isDefault: true, color: '#2563eb', orderNumber: 1 },
          { statusId: '66666666-6666-4666-8666-666666666667', name: 'In Progress', isClosed: false, isDefault: false, color: '#f59e0b', orderNumber: 2 },
        ],
        assignableTechnicians: [
          { userId: '33333333-3333-3333-3333-333333333333', displayName: 'Alice Anderson', email: 'alice@msp.example' },
          { userId: '33333333-3333-3333-3333-333333333334', displayName: 'Ben Baker', email: 'ben@msp.example' },
        ],
      };
    }

    it('renders actionable Adaptive Card v1.5 for ticket-linked Bot DMs when personal_bot and allowed_actions are enabled', async () => {
      const recipientUser = {
        user_id: '33333333-3333-3333-3333-333333333333',
        tenant: '22222222-2222-2222-2222-222222222222',
        user_type: 'internal',
        roles: [],
        permissions: [],
      };
      hoisted.getUserWithRolesMock.mockResolvedValue(recipientUser);
      hoisted.loadChatTicketCardContextMock.mockResolvedValue(buildTicketContext());
      hoisted.state.integration = {
        ...hoisted.state.integration,
        enabled_capabilities: ['activity_notifications', 'personal_bot'],
        notification_categories: ['assignment', 'new_ticket', 'customer_reply', 'escalation'],
        notification_channels: { new_ticket: 'bot_dm' },
        allowed_actions: ['assign_ticket', 'change_status', 'add_note', 'reply_to_contact'],
      };

      const result = await deliverTeamsNotificationImpl(
        notification({
          template_name: 'ticket-created',
          title: 'New Ticket T-777',
          message: 'Mailbox authentication keeps prompting.',
          link: `/msp/tickets/${TICKET_UUID}`,
          metadata: { attempt_number: 1, ticketId: TICKET_UUID },
        })
      );

      expect(result).toEqual({
        status: 'delivered',
        category: 'new_ticket',
        providerMessageId: null,
      });
      expect(hoisted.getUserWithRolesMock).toHaveBeenCalledWith(
        '33333333-3333-3333-3333-333333333333',
        '22222222-2222-2222-2222-222222222222'
      );
      expect(hoisted.loadChatTicketCardContextMock).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: '22222222-2222-2222-2222-222222222222',
          ticketId: TICKET_UUID,
          actorUser: recipientUser,
        })
      );

      const sendInput = hoisted.sendBotActivityMock.mock.calls[0][0] as {
        activity: { attachments: Array<{ contentType: string; content: Record<string, any> }> };
      };
      const card = sendInput.activity.attachments[0].content;
      expect(card.version).toBe('1.5');
      expect(card.msteams).toEqual({ width: 'Full' });

      const actionTitles = (card.actions as Array<{ title: string }>).map((a) => a.title);
      expect(actionTitles).toEqual([
        'Claim & Acknowledge',
        'Assign',
        'Change Status',
        'Add Note / Reply',
        'Open in AlgaPSA',
      ]);
      const cardJson = JSON.stringify(card);
      expect(cardJson).toContain('T-777 — Outlook failing to sync');
      expect(cardJson).toContain('dm:11111111-1111-1111-1111-111111111111:claim');
      expect(cardJson).toContain('https://teams.microsoft.com/l/entity/');
    });

    it('renders customer reply excerpt on customer_reply Bot DMs and respects allowed_actions subsets', async () => {
      hoisted.loadChatTicketCardContextMock.mockResolvedValue(
        buildTicketContext({ assignedTo: '33333333-3333-3333-3333-333333333333', assignedToName: 'Alice Anderson' })
      );
      hoisted.state.integration = {
        ...hoisted.state.integration,
        enabled_capabilities: ['activity_notifications', 'personal_bot'],
        notification_categories: ['customer_reply'],
        notification_channels: { customer_reply: 'bot_dm' },
        allowed_actions: JSON.stringify(['add_note', 'change_status']),
      };

      const result = await deliverTeamsNotificationImpl(
        notification({
          template_name: 'ticket-comment-added',
          title: 'Customer replied on T-777',
          message: 'Still seeing the MFA prompt after reboot.',
          link: `/msp/tickets/${TICKET_UUID}?tab=comments`,
          metadata: { authorType: 'client', ticket_id: TICKET_UUID },
        })
      );

      expect(result.status).toBe('delivered');
      const card = (hoisted.sendBotActivityMock.mock.calls[0][0] as any).activity.attachments[0].content;
      expect(card.version).toBe('1.5');
      const cardJson = JSON.stringify(card);
      expect(cardJson).toContain('Customer Reply');
      expect(cardJson).toContain('Still seeing the MFA prompt after reboot.');
      const actionTitles = (card.actions as Array<{ title: string }>).map((a) => a.title);
      expect(actionTitles).toEqual(['Change Status', 'Add Note', 'Open in AlgaPSA']);
    });

    it('strips all inline mutation actions from Bot DM ticket cards when personal_bot capability is disabled', async () => {
      hoisted.loadChatTicketCardContextMock.mockResolvedValue(buildTicketContext());
      hoisted.state.integration = {
        ...hoisted.state.integration,
        enabled_capabilities: ['activity_notifications'],
        notification_categories: ['assignment'],
        notification_channels: { assignment: 'bot_dm' },
        allowed_actions: ['assign_ticket', 'change_status', 'add_note', 'reply_to_contact'],
      };

      await deliverTeamsNotificationImpl(
        notification({
          link: `/msp/tickets/${TICKET_UUID}`,
          metadata: { attempt_number: 1 },
        })
      );

      const card = (hoisted.sendBotActivityMock.mock.calls[0][0] as any).activity.attachments[0].content;
      expect(card.version).toBe('1.5');
      const actionTitles = (card.actions as Array<{ title: string }>).map((a) => a.title);
      expect(actionTitles).toEqual(['Open in AlgaPSA']);
    });

    it('falls back cleanly to the two-link v1.4 card when ticket context lookup fails or returns null', async () => {
      hoisted.loadChatTicketCardContextMock.mockRejectedValueOnce(new Error('db unavailable'));
      hoisted.state.integration = {
        ...hoisted.state.integration,
        enabled_capabilities: ['activity_notifications', 'personal_bot'],
        notification_categories: ['assignment'],
        notification_channels: { assignment: 'bot_dm' },
        allowed_actions: ['assign_ticket', 'change_status'],
      };

      const result = await deliverTeamsNotificationImpl(
        notification({
          link: `/msp/tickets/${TICKET_UUID}`,
          metadata: { attempt_number: 1 },
        })
      );

      expect(result.status).toBe('delivered');
      const card = (hoisted.sendBotActivityMock.mock.calls[0][0] as any).activity.attachments[0].content;
      expect(card.version).toBe('1.4');
      expect((card.actions as Array<{ title: string }>).map((a) => a.title)).toEqual([
        'Open in AlgaPSA',
        'Open in browser',
      ]);
      expect(hoisted.warnMock).toHaveBeenCalled();
    });

    it('retains the two-link v1.4 card without querying ticket context for non-ticket Bot DMs such as approvals', async () => {
      hoisted.state.integration = {
        ...hoisted.state.integration,
        enabled_capabilities: ['activity_notifications', 'personal_bot'],
        notification_categories: ['approval_request'],
        notification_channels: { approval_request: 'bot_dm' },
        allowed_actions: ['assign_ticket', 'change_status', 'add_note', 'reply_to_contact'],
      };

      const result = await deliverTeamsNotificationImpl(
        notification({
          template_name: 'time-sheet-approval-requested',
          title: 'Timesheet approval needed',
          message: 'Please review Ben Baker timesheet.',
          link: '/msp/time-sheet-approvals/approval-1',
          metadata: { attempt_number: 1 },
        })
      );

      expect(result.status).toBe('delivered');
      expect(hoisted.loadChatTicketCardContextMock).not.toHaveBeenCalled();
      const card = (hoisted.sendBotActivityMock.mock.calls[0][0] as any).activity.attachments[0].content;
      expect(card.version).toBe('1.4');
      expect((card.actions as Array<{ title: string }>).map((a) => a.title)).toEqual([
        'Open in AlgaPSA',
        'Open in browser',
      ]);
    });

    it('falls through to UUID in notification.link when metadata.ticketId holds a non-UUID ticket number', async () => {
      hoisted.loadChatTicketCardContextMock.mockResolvedValue(buildTicketContext());
      hoisted.state.integration = {
        ...hoisted.state.integration,
        enabled_capabilities: ['activity_notifications', 'personal_bot'],
        notification_categories: ['assignment'],
        notification_channels: { assignment: 'bot_dm' },
        allowed_actions: ['assign_ticket', 'change_status', 'add_note', 'reply_to_contact'],
      };

      const result = await deliverTeamsNotificationImpl(
        notification({
          template_name: 'ticket-assigned',
          title: 'Ticket T-777 assigned',
          message: 'Outlook failing to sync was assigned to you.',
          link: `/msp/tickets/${TICKET_UUID}`,
          metadata: { attempt_number: 1, ticketId: 'T-777' },
        })
      );

      expect(result).toEqual({
        status: 'delivered',
        category: 'assignment',
        providerMessageId: null,
      });
      expect(hoisted.loadChatTicketCardContextMock).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: '22222222-2222-2222-2222-222222222222',
          ticketId: TICKET_UUID,
        })
      );

      const card = (hoisted.sendBotActivityMock.mock.calls[0][0] as any).activity.attachments[0].content;
      expect(card.version).toBe('1.5');
      expect((card.actions as Array<{ title: string }>).map((a) => a.title)).toEqual([
        'Claim & Acknowledge',
        'Assign',
        'Change Status',
        'Add Note / Reply',
        'Open in AlgaPSA',
      ]);
    });

    it('renders the escalation warning banner on unassigned escalation Bot DM cards when escalation metadata is present', async () => {
      hoisted.loadChatTicketCardContextMock.mockResolvedValue(buildTicketContext());
      hoisted.state.integration = {
        ...hoisted.state.integration,
        enabled_capabilities: ['activity_notifications', 'personal_bot'],
        notification_categories: ['escalation'],
        notification_channels: { escalation: 'bot_dm' },
        allowed_actions: ['assign_ticket', 'change_status', 'add_note'],
      };

      const result = await deliverTeamsNotificationImpl(
        notification({
          template_name: 'ticket-board-unassigned-escalation',
          title: 'Unassigned escalation: T-777',
          message: 'Ticket T-777 has been unassigned for 30 minutes.',
          link: `/msp/tickets/${TICKET_UUID}`,
          metadata: {
            ticketId: TICKET_UUID,
            ticketNumber: 'T-777',
            elapsedMinutes: 30,
            thresholdMinutes: 15,
            reminderCount: 2,
            maxReminders: 3,
          },
        })
      );

      expect(result).toEqual({
        status: 'delivered',
        category: 'escalation',
        providerMessageId: null,
      });

      const card = (hoisted.sendBotActivityMock.mock.calls[0][0] as any).activity.attachments[0].content;
      expect(card.version).toBe('1.5');
      const cardJson = JSON.stringify(card);
      expect(cardJson).toContain('Unassigned Escalation');
      expect(cardJson).toContain('Unassigned for 30 min (threshold: 15 min) • Reminder 2 of 3');
      const warningContainer = (card.body as Array<Record<string, unknown>>).find(
        (block) => block.type === 'Container' && block.style === 'warning'
      );
      expect(warningContainer).toBeDefined();
    });
  });
});
