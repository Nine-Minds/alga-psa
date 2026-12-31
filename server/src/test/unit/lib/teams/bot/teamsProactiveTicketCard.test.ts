import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatTicketCardPayload } from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import type { ChatTicketCardContext } from '@alga-psa/ee-microsoft-teams/lib/teams/teamsPsaData';
import {
  DEFAULT_UNASSIGNED_ACKNOWLEDGMENT_HINT,
  TEAMS_ADAPTIVE_CARD_CONTENT_TYPE,
  buildProactiveTicketChannelCard,
  type TeamsAdaptiveCardShowCardAction,
} from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsAdaptiveCards';
import {
  BotConnectorRequestError,
  createBotChannelConversation,
  resetTeamsBotTokenCacheForTests,
} from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotConnector';
import { resetTeamsBotCredentialsCacheForTests } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials';

const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';
const TOKEN_URL = 'https://login.microsoftonline.com/bot-tenant-s14/oauth2/v2.0/token';

function makePayload(overrides: Partial<ChatTicketCardPayload> = {}): ChatTicketCardPayload {
  return {
    eventKind: 'ticket_created',
    tenantId: '11111111-1111-4111-8111-111111111111',
    ticket: {
      ticketId: '22222222-2222-4222-8222-222222222222',
      ticketNumber: 'T-2048',
      title: 'Firewall failover alert on HQ edge',
      descriptionExcerpt: 'Primary ISP interface dropped packets for 3 minutes.',
      url: 'https://psa.example.test/msp/tickets/22222222-2222-4222-8222-222222222222',
      boardId: '33333333-3333-4333-8333-333333333333',
      boardName: 'Service Desk',
      statusId: '44444444-4444-4444-8444-444444444444',
      statusName: 'New',
      priorityId: '55555555-5555-4555-8555-555555555555',
      priorityName: 'High',
      categoryName: 'Network',
      clientName: 'Northwind Traders',
      contactName: 'Jordan Customer',
      assignedTo: null,
      assignedToName: null,
    },
    interactiveContext: {
      boardStatuses: [
        { id: '44444444-4444-4444-8444-444444444444', name: 'New' },
        { id: '66666666-6666-4666-8666-666666666666', name: 'In Progress' },
        { id: '77777777-7777-4777-8777-777777777777', name: 'Resolved', isClosed: true },
      ],
      assignableTechnicians: [
        { id: '88888888-8888-4888-8888-888888888888', displayName: 'Alice Anderson' },
        { id: '99999999-9999-4999-8999-999999999999', displayName: 'Ben Baker' },
      ],
    },
    destination: {
      provider: 'microsoft_teams',
      channelId: '19:channel-triage@thread.tacv2',
      containerId: '19:team-sd@thread.tacv2',
      displayName: 'Service Desk / Triage',
    },
    dedupeKey: 'rule-1:ticket-2048:created',
    ...overrides,
  };
}

function makeContext(overrides: Partial<ChatTicketCardContext['ticket']> = {}): ChatTicketCardContext {
  return {
    ticket: {
      ticketId: '22222222-2222-4222-8222-222222222222',
      ticketNumber: 'T-2048',
      title: 'Firewall failover alert on HQ edge',
      description: 'Fresh live description from DB.',
      boardId: '33333333-3333-4333-8333-333333333333',
      boardName: 'Service Desk',
      statusId: '44444444-4444-4444-8444-444444444444',
      statusName: 'New',
      statusIsClosed: false,
      statusColor: '#16a34a',
      priorityId: '55555555-5555-4555-8555-555555555555',
      priorityName: 'High',
      priorityColor: '#ef4444',
      clientId: 'aaaa1111-1111-4111-8111-111111111111',
      clientName: 'Northwind Traders',
      contactId: 'bbbb2222-2222-4222-8222-222222222222',
      contactName: 'Jordan Customer',
      assignedTo: null,
      assignedToName: null,
      assignedTeamId: null,
      ticketOrigin: 'inbound_email',
      source: 'email',
      enteredAt: '2026-12-09T10:00:00.000Z',
      updatedAt: '2026-12-09T10:05:00.000Z',
      isUnassigned: true,
      ...overrides,
    },
    statuses: [
      {
        statusId: '44444444-4444-4444-8444-444444444444',
        name: 'New',
        isClosed: false,
        isDefault: true,
        color: '#16a34a',
        orderNumber: 1,
      },
      {
        statusId: '66666666-6666-4666-8666-666666666666',
        name: 'In Progress',
        isClosed: false,
        isDefault: false,
        color: '#2563eb',
        orderNumber: 2,
      },
    ],
    assignableTechnicians: [
      {
        userId: '88888888-8888-4888-8888-888888888888',
        displayName: 'Alice Anderson',
        email: 'alice@msp.example',
      },
      {
        userId: '99999999-9999-4999-8999-999999999999',
        displayName: 'Ben Baker',
        email: 'ben@msp.example',
      },
    ],
  };
}

describe('buildProactiveTicketChannelCard (F023)', () => {
  it.each([
    ['ticket_created', 'New Ticket'],
    ['status_entered', 'Status Changed'],
    ['customer_reply', 'Customer Reply'],
    ['unassigned_escalation', 'Unassigned Escalation'],
  ] as const)('renders Adaptive Card v1.5 full-width card for eventKind=%s', (eventKind, expectedBadge) => {
    const payload = makePayload({
      eventKind,
      ...(eventKind === 'unassigned_escalation'
        ? {
            escalation: {
              elapsedMinutes: 30,
              thresholdMinutes: 15,
              reminderCount: 2,
              maxReminders: 3,
            },
          }
        : {}),
      ...(eventKind === 'customer_reply'
        ? {
            comment: {
              authorDisplayName: 'Jordan Customer',
              authorType: 'client',
              body: 'Still seeing packet loss on conference calls.',
            },
          }
        : {}),
    });

    const attachment = buildProactiveTicketChannelCard({
      payload,
      allowedActions: ['assign_ticket', 'change_status', 'add_note', 'reply_to_contact'],
    });

    expect(attachment.contentType).toBe(TEAMS_ADAPTIVE_CARD_CONTENT_TYPE);
    expect(attachment.content.type).toBe('AdaptiveCard');
    expect(attachment.content.$schema).toBe('http://adaptivecards.io/schemas/adaptive-card.json');
    expect(attachment.content.version).toBe('1.5');
    expect(attachment.content.msteams).toEqual({ width: 'Full' });

    expect(attachment.content.body[0]).toMatchObject({
      type: 'TextBlock',
      text: expectedBadge,
    });
    expect(attachment.content.body[1]).toMatchObject({
      type: 'TextBlock',
      text: 'T-2048 — Firewall failover alert on HQ edge',
    });

    const bodyJson = JSON.stringify(attachment.content.body);
    expect(bodyJson).not.toContain('19:channel-triage@thread.tacv2');
    expect(bodyJson).not.toContain('22222222-2222-4222-8222-222222222222');

    if (eventKind === 'unassigned_escalation') {
      expect(bodyJson).toContain('Unassigned for 30 min (threshold: 15 min) • Reminder 2 of 3');
    }
    if (eventKind === 'customer_reply') {
      expect(bodyJson).toContain('Customer reply from Jordan Customer');
      expect(bodyJson).toContain('Still seeing packet loss on conference calls.');
    }
  });

  it('renders unassigned attention banner and all 5 inline actions when enabled', () => {
    const attachment = buildProactiveTicketChannelCard({
      payload: makePayload(),
      context: makeContext(),
      allowedActions: ['assign_ticket', 'change_status', 'add_note', 'reply_to_contact'],
      openUrl: 'https://psa.example.test/msp/tickets/22222222-2222-4222-8222-222222222222',
    });

    const banner = attachment.content.body[2] as { style: string; items: Array<{ text: string }> };
    expect(banner.style).toBe('attention');
    expect(banner.items[0].text).toBe(DEFAULT_UNASSIGNED_ACKNOWLEDGMENT_HINT);

    const actions = attachment.content.actions ?? [];
    expect(actions.map((a) => `${a.type}:${a.title}`)).toEqual([
      'Action.Submit:Claim & Acknowledge',
      'Action.ShowCard:Assign',
      'Action.ShowCard:Change Status',
      'Action.ShowCard:Add Note / Reply',
      'Action.OpenUrl:Open in AlgaPSA',
    ]);

    expect(actions[0]).toEqual({
      type: 'Action.Submit',
      title: 'Claim & Acknowledge',
      data: {
        command: 'bot_card_action',
        actionId: 'assign_ticket',
        ticketId: '22222222-2222-4222-8222-222222222222',
        onlyIfUnassigned: true,
        claimSelf: true,
        idempotencyKey: 'rule-1:ticket-2048:created:claim',
      },
    });

    const assignShowCard = actions[1] as TeamsAdaptiveCardShowCardAction;
    expect(assignShowCard.card.body[0]).toMatchObject({
      type: 'Input.ChoiceSet',
      id: 'assigneeId',
      style: 'compact',
      isRequired: true,
      choices: [
        { title: 'Alice Anderson', value: '88888888-8888-4888-8888-888888888888' },
        { title: 'Ben Baker', value: '99999999-9999-4999-8999-999999999999' },
      ],
    });
    expect(assignShowCard.card.actions?.[0]).toEqual({
      type: 'Action.Submit',
      title: 'Assign & Acknowledge',
      data: {
        command: 'bot_card_action',
        actionId: 'assign_ticket',
        ticketId: '22222222-2222-4222-8222-222222222222',
        idempotencyKey: 'rule-1:ticket-2048:created:assign',
      },
    });

    const statusShowCard = actions[2] as TeamsAdaptiveCardShowCardAction;
    expect(statusShowCard.card.body[0]).toMatchObject({
      type: 'Input.ChoiceSet',
      id: 'statusId',
      value: '44444444-4444-4444-8444-444444444444',
      choices: [
        { title: 'New', value: '44444444-4444-4444-8444-444444444444' },
        { title: 'In Progress', value: '66666666-6666-4666-8666-666666666666' },
      ],
    });
    expect(statusShowCard.card.actions?.[0]).toEqual({
      type: 'Action.Submit',
      title: 'Update Status',
      data: {
        command: 'bot_card_action',
        actionId: 'change_status',
        ticketId: '22222222-2222-4222-8222-222222222222',
        idempotencyKey: 'rule-1:ticket-2048:created:change_status',
      },
    });

    const commentShowCard = actions[3] as TeamsAdaptiveCardShowCardAction;
    expect(commentShowCard.card.body).toHaveLength(2);
    expect(commentShowCard.card.body[0]).toMatchObject({
      type: 'Input.Text',
      id: 'commentText',
      isMultiline: true,
      isRequired: true,
    });
    expect(commentShowCard.card.body[1]).toMatchObject({
      type: 'Input.ChoiceSet',
      id: 'commentVisibility',
      value: 'internal',
      choices: [
        { title: 'Internal Note', value: 'internal' },
        { title: 'Reply to Customer', value: 'public' },
      ],
    });
  });

  it('switches banner to Assigned & acknowledged and omits Claim & Acknowledge when ticket is assigned', () => {
    const attachment = buildProactiveTicketChannelCard({
      payload: makePayload(),
      context: makeContext({
        assignedTo: '88888888-8888-4888-8888-888888888888',
        assignedToName: 'Alice Anderson',
        isUnassigned: false,
      }),
      allowedActions: ['assign_ticket', 'change_status', 'add_note', 'reply_to_contact'],
      latestActivity: 'Status updated to In Progress by Alice Anderson.',
    });

    const banner = attachment.content.body[2] as { style: string; items: Array<{ text: string }> };
    expect(banner.style).toBe('good');
    expect(banner.items[0].text).toBe('Assigned & acknowledged by Alice Anderson');

    const actions = attachment.content.actions ?? [];
    expect(actions.map((a) => a.title)).toEqual([
      'Assign',
      'Change Status',
      'Add Note / Reply',
      'Open in AlgaPSA',
    ]);

    const assignShowCard = actions[0] as TeamsAdaptiveCardShowCardAction;
    expect(assignShowCard.card.body[0]).toMatchObject({
      id: 'assigneeId',
      value: '88888888-8888-4888-8888-888888888888',
    });
    expect(assignShowCard.card.actions?.[0].title).toBe('Assign');

    expect(JSON.stringify(attachment.content.body)).toContain(
      'Status updated to In Progress by Alice Anderson.'
    );
  });

  it('names the tenant\'s own app in the open button', () => {
    const card = buildProactiveTicketChannelCard({
      payload: makePayload(),
      allowedActions: [],
      brandName: 'Contoso IT Desk',
    });
    expect(card.content.actions?.map((action) => action.title)).toEqual(['Open in Contoso IT Desk']);
  });

  it('hides actions not granted in tenant allowedActions and renders only Open in AlgaPSA when allowedActions is empty', () => {
    const emptyAllowed = buildProactiveTicketChannelCard({
      payload: makePayload(),
      allowedActions: [],
    });
    expect(emptyAllowed.content.actions).toEqual([
      {
        type: 'Action.OpenUrl',
        title: 'Open in AlgaPSA',
        url: 'https://psa.example.test/msp/tickets/22222222-2222-4222-8222-222222222222',
      },
    ]);

    const onlyNote = buildProactiveTicketChannelCard({
      payload: makePayload(),
      allowedActions: ['add_note'],
    });
    const noteActions = onlyNote.content.actions ?? [];
    expect(noteActions.map((a) => a.title)).toEqual(['Add Note', 'Open in AlgaPSA']);
    const noteCard = noteActions[0] as TeamsAdaptiveCardShowCardAction;
    expect(noteCard.card.body).toHaveLength(1);
    expect(noteCard.card.actions?.[0]).toMatchObject({
      type: 'Action.Submit',
      data: {
        command: 'bot_card_action',
        actionId: 'add_note',
        commentVisibility: 'internal',
      },
    });

    const onlyReply = buildProactiveTicketChannelCard({
      payload: makePayload(),
      allowedActions: ['reply_to_contact'],
    });
    const replyActions = onlyReply.content.actions ?? [];
    expect(replyActions.map((a) => a.title)).toEqual(['Reply to Customer', 'Open in AlgaPSA']);
    const replyCard = replyActions[0] as TeamsAdaptiveCardShowCardAction;
    expect(replyCard.card.body).toHaveLength(1);
    expect(replyCard.card.actions?.[0]).toMatchObject({
      type: 'Action.Submit',
      data: {
        command: 'bot_card_action',
        actionId: 'reply_to_contact',
        commentVisibility: 'public',
      },
    });
  });
});

describe('createBotChannelConversation (teamsBotConnector)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetTeamsBotTokenCacheForTests();
    resetTeamsBotCredentialsCacheForTests();
    vi.stubEnv('TEAMS_BOT_APP_ID', 'bot-app-s14');
    vi.stubEnv('TEAMS_BOT_APP_TENANT_ID', 'bot-tenant-s14');
    vi.stubEnv('TEAMS_BOT_APP_PASSWORD', 'bot-secret-s14');
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    resetTeamsBotTokenCacheForTests();
    resetTeamsBotCredentialsCacheForTests();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function tokenResponse(token: string): Response {
    return new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('posts POST {serviceUrl}/v3/conversations with isGroup, channelData, bot.id, and attachment', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse('token-1'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: '19:channel-triage@thread.tacv2;messageid=1733740000001',
            activityId: '1733740000001',
          }),
          {
            status: 201,
            headers: {
              'Content-Type': 'application/json',
              'request-id': 'bf-req-123',
            },
          }
        )
      );

    const card = buildProactiveTicketChannelCard({
      payload: makePayload(),
      allowedActions: ['assign_ticket'],
    });

    const result = await createBotChannelConversation({
      tenant: 'tenant-1',
      serviceUrl: SERVICE_URL,
      channelId: '19:channel-triage@thread.tacv2',
      tenantIdAad: 'aad-tenant-1',
      activity: {
        type: 'message',
        summary: 'T-2048 — Firewall failover alert on HQ edge',
        attachments: [card],
      },
    });

    expect(result).toEqual({
      status: 'sent',
      conversationId: '19:channel-triage@thread.tacv2;messageid=1733740000001',
      activityId: '1733740000001',
      providerRequestId: 'bf-req-123',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toBe(TOKEN_URL);
    expect(String(fetchMock.mock.calls[1][0])).toBe('https://smba.trafficmanager.net/amer/v3/conversations');

    const requestInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect(requestInit.method).toBe('POST');
    expect((requestInit.headers as Record<string, string>).Authorization).toBe('Bearer token-1');
    const body = JSON.parse(String(requestInit.body));
    expect(body).toMatchObject({
      isGroup: true,
      channelData: {
        channel: { id: '19:channel-triage@thread.tacv2' },
        tenant: { id: 'aad-tenant-1' },
      },
      bot: { id: '28:bot-app-s14' },
      activity: {
        type: 'message',
        attachments: [card],
      },
    });
  });

  it('retries once with a fresh token on 401', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse('stale-token'))
      .mockResolvedValueOnce(new Response('expired', { status: 401, statusText: 'Unauthorized' }))
      .mockResolvedValueOnce(tokenResponse('fresh-token'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'conv-2', activityId: 'act-2' }), {
          status: 201,
          headers: { 'x-ms-request-id': 'ms-req-456' },
        })
      );

    const result = await createBotChannelConversation({
      tenant: 'tenant-1',
      serviceUrl: SERVICE_URL,
      channelId: '19:channel-triage@thread.tacv2',
      activity: { type: 'message', text: 'hello' },
    });

    expect(result).toEqual({
      status: 'sent',
      conversationId: 'conv-2',
      activityId: 'act-2',
      providerRequestId: 'ms-req-456',
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('skips untrusted serviceUrl without sending any network request', async () => {
    const result = await createBotChannelConversation({
      tenant: 'tenant-1',
      serviceUrl: 'https://evil.example.com/',
      channelId: '19:channel-triage@thread.tacv2',
      activity: { type: 'message', text: 'hello' },
    });

    expect(result).toEqual({
      status: 'skipped',
      reason: 'untrusted_service_url',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([403, 404])('throws BotConnectorRequestError carrying status %d on Bot Framework rejection', async (status) => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse('token-1'))
      .mockResolvedValueOnce(new Response('Bot is not installed', { status, statusText: 'Error' }));

    let caught: unknown;
    try {
      await createBotChannelConversation({
        tenant: 'tenant-1',
        serviceUrl: SERVICE_URL,
        channelId: '19:channel-triage@thread.tacv2',
        activity: { type: 'message', text: 'hello' },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BotConnectorRequestError);
    expect((caught as BotConnectorRequestError).status).toBe(status);
  });
});
