import { beforeEach, describe, expect, it, vi } from 'vitest';

const tagMappingState = vi.hoisted(() => ({
  getByEntityMock: vi.fn(),
}));

vi.mock('@alga-psa/tags/models/tagMapping', () => ({
  default: {
    getByEntity: (...args: unknown[]) => tagMappingState.getByEntityMock(...args),
  },
}));

import {
  buildTicketWebhookPayload,
  type TicketWebhookSourceEvent,
} from '../webhookTicketPayload';
import {
  buildTicketModelChanges,
  buildTicketTeamAssignedPayload,
} from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';

const TENANT = '11111111-1111-1111-1111-111111111111';
const TICKET_ID = 'ticket-1234';

function makeTicketRow(overrides: Record<string, unknown> = {}) {
  return {
    ticket_id: TICKET_ID,
    ticket_number: 'TKT-100',
    title: 'A ticket',
    status_id: 'status-1',
    status_name: 'Open',
    priority_id: 'priority-1',
    priority_name: 'High',
    client_id: 'client-1',
    client_name: 'Acme',
    contact_name_id: 'contact-1',
    contact_name: 'Jane Doe',
    contact_email: 'jane@acme.com',
    assigned_to: 'user-1',
    assigned_to_name: 'Alice Agent',
    assigned_team_id: 'team-1',
    board_id: 'board-1',
    board_name: 'Support',
    category_id: 'category-1',
    subcategory_id: 'subcategory-1',
    is_closed: false,
    entered_at: '2026-05-06T10:00:00.000Z',
    updated_at: '2026-05-06T11:00:00.000Z',
    closed_at: null,
    due_date: '2026-05-20T00:00:00.000Z',
    ticket_origin: 'inbound_email',
    source: 'email',
    ...overrides,
  };
}

function createFakeKnex(ticketRow: ReturnType<typeof makeTicketRow>) {
  const calls = { ticketsCalls: 0, otherCalls: 0 };

  const chainable: any = {
    leftJoin: () => chainable,
    select: () => chainable,
    where: () => chainable,
    first: async () => ticketRow,
  };

  const knex: any = (table: unknown) => {
    if (typeof table === 'string' && table.startsWith('tickets')) {
      calls.ticketsCalls += 1;
    } else {
      calls.otherCalls += 1;
    }
    return chainable;
  };
  knex.raw = (sql: string) => sql;

  return { knex, calls };
}

const ASSIGNED_EVENT: TicketWebhookSourceEvent = {
  eventType: 'TICKET_ASSIGNED',
  timestamp: '2026-05-06T12:00:00.000Z',
  payload: {
    tenantId: TENANT,
    ticketId: TICKET_ID,
  },
};

describe('buildTicketWebhookPayload (T020)', () => {
  beforeEach(() => {
    tagMappingState.getByEntityMock.mockReset();
  });

  it('returns the documented field set with tags as a (possibly empty) array and no undefined leaks', async () => {
    tagMappingState.getByEntityMock.mockResolvedValue([]);
    const { knex } = createFakeKnex(makeTicketRow());

    const payload = await buildTicketWebhookPayload(ASSIGNED_EVENT, knex);

    const expectedKeys = [
      'ticket_id',
      'ticket_number',
      'title',
      'status_id',
      'status_name',
      'priority_id',
      'priority_name',
      'client_id',
      'client_name',
      'contact_name_id',
      'contact_name',
      'contact_email',
      'assigned_to',
      'assigned_to_name',
      'assigned_team_id',
      'board_id',
      'board_name',
      'category_id',
      'subcategory_id',
      'is_closed',
      'response_state',
      'entered_at',
      'updated_at',
      'closed_at',
      'due_date',
      'origin',
      'ticket_origin',
      'source',
      'tags',
      'url',
      'suppress_contact_notifications',
      'suppress_internal_notifications',
    ];
    expect(Object.keys(payload).sort()).toEqual([...expectedKeys].sort());

    // No undefined leaks anywhere in the response.
    for (const value of Object.values(payload)) {
      expect(value).not.toBeUndefined();
    }

    // tags must always be an array even when no rows came back from TagMapping.
    expect(Array.isArray(payload.tags)).toBe(true);
    expect(payload.tags).toEqual([]);

    expect(payload.ticket_id).toBe(TICKET_ID);
    expect(payload.ticket_origin).toBe('inbound_email');
    expect(payload.source).toBe('email');
    expect(payload.is_closed).toBe(false);
    expect(payload.suppress_contact_notifications).toBe(false);
    expect(payload.suppress_internal_notifications).toBe(false);
    expect(payload.url.endsWith(`/msp/tickets/${TICKET_ID}`)).toBe(true);
  });

  it('normalizes missing or null ticket_origin and source columns to null without undefined leaks', async () => {
    tagMappingState.getByEntityMock.mockResolvedValue([]);
    const { knex } = createFakeKnex(makeTicketRow({ ticket_origin: undefined, source: null }));

    const payload = await buildTicketWebhookPayload(ASSIGNED_EVENT, knex);

    expect(payload.ticket_origin).toBeNull();
    expect(payload.source).toBeNull();
    for (const value of Object.values(payload)) {
      expect(value).not.toBeUndefined();
    }
  });

  it('forwards tag_text values from TagMapping.getByEntity into the payload tags array', async () => {
    tagMappingState.getByEntityMock.mockResolvedValue([
      { tag_text: 'urgent' },
      { tag_text: 'vip' },
      { tag_text: '' },
    ]);
    const { knex } = createFakeKnex(makeTicketRow());

    const payload = await buildTicketWebhookPayload(ASSIGNED_EVENT, knex);

    // Empty tag_text values are filtered out; non-empty ones are forwarded in order.
    expect(payload.tags).toEqual(['urgent', 'vip']);
  });

  it('carries tag-only TICKET_UPDATED diffs into the payload changes object', async () => {
    tagMappingState.getByEntityMock.mockResolvedValue([{ tag_text: 'urgent' }]);
    const { knex } = createFakeKnex(makeTicketRow());

    const payload = await buildTicketWebhookPayload(
      {
        eventType: 'TICKET_UPDATED',
        timestamp: '2026-05-06T12:00:00.000Z',
        payload: {
          tenantId: TENANT,
          ticketId: TICKET_ID,
          changes: {
            tags: {
              previous: [],
              new: ['urgent'],
            },
          },
        },
      },
      knex,
    );

    expect(payload.changes).toEqual({
      tags: {
        previous: [],
        new: ['urgent'],
      },
    });
  });

  it('does not expose team-assignment changes on ticket.assigned (changes.assigned_team_id is now an object); team stays the top-level assigned_team_id', async () => {
    tagMappingState.getByEntityMock.mockResolvedValue([]);
    const { knex } = createFakeKnex(makeTicketRow());

    const payload = await buildTicketWebhookPayload(
      {
        eventType: 'TICKET_ASSIGNED',
        timestamp: '2026-05-06T12:00:00.000Z',
        payload: {
          tenantId: TENANT,
          ...buildTicketTeamAssignedPayload({
            ticketId: TICKET_ID,
            assignedByUserId: 'user-1',
            teamId: 'team-1',
          }),
        },
      },
      knex,
    );

    expect(payload.changes).toBeUndefined();
    expect(payload.assigned_team_id).toBe('team-1');
  });

  it('normalizes TicketModel.updateTicket {old,new} changes to the documented {previous,new} webhook shape', async () => {
    tagMappingState.getByEntityMock.mockResolvedValue([]);
    const { knex } = createFakeKnex(makeTicketRow());

    const payload = await buildTicketWebhookPayload(
      {
        eventType: 'TICKET_UPDATED',
        timestamp: '2026-05-06T12:00:00.000Z',
        payload: {
          tenantId: TENANT,
          ticketId: TICKET_ID,
          changes: buildTicketModelChanges({ title: 'Old' }, { title: 'New' }),
        },
      },
      knex,
    );

    expect(payload.changes).toEqual({ title: { previous: 'Old', new: 'New' } });
  });

  it.each([
    ['TICKET_UPDATED', true, false],
    ['TICKET_CLOSED', true, true],
  ] as const)(
    'carries suppression flags into %s webhook payloads',
    async (eventType, suppressContactNotifications, suppressInternalNotifications) => {
      tagMappingState.getByEntityMock.mockResolvedValue([]);
      const { knex } = createFakeKnex(makeTicketRow());

      const payload = await buildTicketWebhookPayload(
        {
          eventType,
          timestamp: '2026-05-06T12:00:00.000Z',
          payload: {
            tenantId: TENANT,
            ticketId: TICKET_ID,
            suppressContactNotifications,
            suppressInternalNotifications,
          },
        },
        knex,
      );

      expect(payload.suppress_contact_notifications).toBe(suppressContactNotifications);
      expect(payload.suppress_internal_notifications).toBe(suppressInternalNotifications);
    }
  );

  it('says where this change came from, or null when the event does not', async () => {
    tagMappingState.getByEntityMock.mockResolvedValue([]);
    const { knex } = createFakeKnex(makeTicketRow());
    const origin = { kind: 'inbound_webhook', id: 'hook-1' } as const;

    const known = await buildTicketWebhookPayload({ ...ASSIGNED_EVENT, payload: { ...ASSIGNED_EVENT.payload, origin } }, knex);
    expect(known.origin).toEqual(origin);
    expect((await buildTicketWebhookPayload(ASSIGNED_EVENT, knex)).origin).toBeNull();
  });

  it('reads the ticket and its tags for every event', async () => {
    tagMappingState.getByEntityMock.mockResolvedValueOnce([]).mockResolvedValueOnce([{ tag_text: 'urgent' }]);
    const row = makeTicketRow({ response_state: 'awaiting_client' });
    const { knex, calls } = createFakeKnex(row);

    const first = await buildTicketWebhookPayload(ASSIGNED_EVENT, knex);
    Object.assign(row, { title: 'Renamed', response_state: null });
    const second = await buildTicketWebhookPayload(ASSIGNED_EVENT, knex);

    expect(calls.ticketsCalls).toBe(2);
    expect(tagMappingState.getByEntityMock).toHaveBeenCalledTimes(2);
    expect(first).toMatchObject({ title: 'A ticket', tags: [], response_state: 'awaiting_client' });
    expect(second).toMatchObject({ title: 'Renamed', tags: ['urgent'], response_state: null });
  });
});
