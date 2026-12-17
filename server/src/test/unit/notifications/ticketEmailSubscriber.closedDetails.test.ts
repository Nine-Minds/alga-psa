import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import type { SendEmailParams } from '../../../lib/notifications/sendEventEmail';
import { buildTicketAssignedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';

// Drives handleTicketClosed end-to-end over a fake tenantDb facade so the
// closed-ticket detail contract (delivery into send contexts, per-client
// hour-block memoization, non-fatal builder failures) is proven behaviorally
// rather than by grepping the subscriber source.

const state = vi.hoisted(() => ({
  materials: [] as Record<string, unknown>[],
  materialsFail: false,
  hours: vi.fn(),
  sends: [] as any[],
  locales: {} as Record<string, 'en' | 'de' | 'fr'>,
  localeCalls: [] as Array<{ to: string; recipientUserId?: string; recipientClientId?: string }>,
  assignee: {} as Record<string, string>,
  team: null as { team_name: string } | null,
  seats: [] as Array<Record<string, unknown>>,
  resolution: null as Record<string, unknown> | null,
  // The latest client-visible resolution, when the latest resolution of any visibility is internal.
  clientVisibleResolution: null as Record<string, unknown> | null,
  contactGroupRecipients: [] as Array<{ contact_name_id: string; full_name: string; email: string }>,
  failAddress: null as string | null,
  notificationsDisabled: false,
  enqueue: vi.fn(async (_params: SendEmailParams, _options: { retryAfterMs?: number }) => undefined),
}));

vi.mock('@alga-psa/shared/billingClients/hourBlockService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/shared/billingClients/hourBlockService')>()),
  getAvailableHourBlockMinutes: state.hours,
}));

const fakeKnex = { raw: (sql: string) => sql } as unknown as Knex;

const MASTER_ROW = {
  ticket_id: 'ticket-master',
  ticket_number: 101,
  title: 'Printer is down',
  attributes: {},
  email_metadata: null,
  client_id: 'client-1',
  client_name: 'Acme',
  contact_name_id: 'contact-1',
  contact_group_id: null,
  contact_name: 'Rosa',
  contact_email: 'requester@example.com',
  contact_phone: null,
  assigned_to: null,
};
const CHILD_ROWS = [{
  ticket_id: 'ticket-child-1',
  ticket_number: 102,
  client_id: 'client-1',
  client_name: 'Acme',
  contact_name_id: 'contact-2',
  contact_name: 'Kim',
  contact_email: 'child1@example.com',
  contact_phone: null,
  email_metadata: null,
}];
// Detail rows are keyed by ticket ID so a child send can only show its own rows.
const TIME_ROWS = [{
  ticket_id: 'ticket-master',
  entry_id: 'entry-1',
  start_time: '2025-06-10T09:00:00Z',
  end_time: '2025-06-10T10:30:00Z',
  billable_duration: 90,
  technician_name: 'Jane Smith',
}, {
  ticket_id: 'ticket-child-1',
  entry_id: 'entry-2',
  start_time: '2025-06-11T13:00:00Z',
  end_time: '2025-06-11T13:45:00Z',
  billable_duration: 30,
  technician_name: 'Alex Doe',
}];

function rowsFor(table: string, criteria: unknown, ticketIds: string[], commentIds: string[]): unknown[] {
  const where = (criteria ?? {}) as Record<string, unknown>;
  if (table === 'tickets as t') {
    const where = (criteria ?? {}) as Record<string, unknown>;
    if ('t.ticket_id' in where) return [{ ...MASTER_ROW, ...state.assignee }];
    if ('t.master_ticket_id' in where) return CHILD_ROWS;
    return [];
  }
  if (table === 'ticket_materials as tm') {
    if (state.materialsFail) throw new Error('Material lookup unavailable');
    return state.materials.filter((row) => ticketIds.includes(row.ticket_id as string));
  }
  if (table === 'time_entries as te') return TIME_ROWS.filter((row) => ticketIds.includes(row.ticket_id));
  if (table === 'co_managed_seat_assignments as sa') return state.seats;
  if (table === 'comments') {
    // Two different reads. `whereIn('comment_id', …)` is the close handler asking for the comments
    // THIS close wrote, in created order; the others are the fallback to the resolution already on
    // the ticket, where `.where('is_internal', false)` asks for the client-visible one.
    if (commentIds.length > 0) {
      return [state.clientVisibleResolution, state.resolution]
        .filter((row): row is Record<string, unknown> => !!row && commentIds.includes(String(row.comment_id)));
    }
    if (where.is_internal === false) return state.clientVisibleResolution ? [state.clientVisibleResolution] : [];
    return state.resolution ? [state.resolution] : [];
  }
  if (table === 'teams') return state.team ? [state.team] : [];
  if (table === 'notification_settings' && state.notificationsDisabled) return [{ is_enabled: false }];
  if (table === 'notification_subtypes') return [{ id: 1, category_id: 1 }];
  return [];
}

function makeBuilder(table: string) {
  let criteria: unknown = {};
  let ticketIds: string[] = [];
  let commentIds: string[] = [];
  const rows = () => rowsFor(table, criteria, ticketIds, commentIds);
  const builder: any = {
    select: () => builder,
    where: (added: unknown, value?: unknown) => {
      criteria = typeof added === 'string'
        ? { ...(criteria as object), [added]: value }
        : { ...(criteria as object), ...(added as object) };
      return builder;
    },
    whereIn: (column: string, ids: string[]) => {
      if (column === 'comment_id') commentIds = ids;
      else ticketIds = ids;
      return builder;
    },
    whereNot: () => builder,
    whereNull: () => builder,
    andWhere: () => builder,
    // The builder is itself thenable, so it works both when awaited directly
    // and when knex-style terminators are chained after it.
    orderBy: () => builder,
    first: () => Promise.resolve(rows()[0]),
    insert: () => Promise.resolve(),
    then: (onOk: (rows: unknown[]) => unknown, onErr?: (error: unknown) => unknown) =>
      Promise.resolve(rows()).then(onOk, onErr),
  };
  return builder;
}

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  tenantDb: () => ({
    table: (table: string) => makeBuilder(table),
    unscoped: (table: string) => makeBuilder(table),
    tenantJoin: () => undefined,
  }),
  // The zone resolver lives inside @alga-psa/db and reads through the package's own tenantDb,
  // which the override above cannot reach; these doubles have no profile or tenant zone.
  resolveEffectiveTimeZone: async () => 'UTC',
  getConnection: async () => fakeKnex,
  createTenantKnex: async (tenant?: string) => ({ knex: fakeKnex, tenant }),
}));
vi.mock('../../../lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/db/db')>()),
  getConnection: async () => fakeKnex,
}));
vi.mock('../../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/db')>()),
  createTenantKnex: async (tenant?: string) => ({ knex: fakeKnex, tenant }),
}));
vi.mock('../../../lib/notifications/sendEventEmail', () => ({
  sendEventEmail: vi.fn(async (params: any) => {
    if (state.failAddress === params.to) {
      state.failAddress = null;
      state.notificationsDisabled = false;
      throw Object.assign(new Error('Temporary provider failure'), {
        name: 'EmailProviderError', isRetryable: true, metadata: { retryAfterMs: 1200 },
      });
    }
    state.sends.push(params);
    return true;
  }),
  resolveEventEmailLocale: vi.fn(async (params: { to: string; locale?: 'en' | 'de' | 'fr'; recipientUserId?: string; recipientClientId?: string }) => {
    state.localeCalls.push(params);
    return params.locale ?? state.locales[params.to] ?? 'en';
  }),
}));
vi.mock('../../../lib/notifications/EventEmailRetryQueue', () => ({
  EventEmailRetryQueue: {
    getInstance: () => ({ isReady: () => true, enqueue: state.enqueue }),
  },
}));
vi.mock('@shared/models/contactGroups', () => ({
  resolveActiveContactGroupRecipients: async () => state.contactGroupRecipients,
}));

let handleTicketClosed: (event: any) => Promise<void>;
let handleTicketAssigned: (event: any) => Promise<void>;
let handleTicketCreated: (event: any) => Promise<void>;

// Portal link building validates the tenant is a UUID, so the fixture uses one.
const TENANT = '11111111-1111-4111-8111-111111111111';

// Comment ids are uuids in the payload: the close handler reads them straight into a uuid column.
const INTERNAL_RESOLUTION_ID = '33333333-3333-4333-8333-333333333331';
const CLIENT_RESOLUTION_ID = '33333333-3333-4333-8333-333333333332';

function closedEvent(closingCommentIds?: string[]): any {
  return {
    id: 'event-1',
    eventType: 'TICKET_CLOSED',
    payload: {
      tenantId: TENANT,
      ticketId: 'ticket-master',
      suppressInternalNotifications: true,
      ...(closingCommentIds ? { closingCommentIds } : {}),
    },
  };
}

describe('ticket closed details and team assignment email delivery', () => {
  beforeAll(async () => {
    ({ ticketEmailSubscriberTestHarness: { handleTicketClosed, handleTicketAssigned, handleTicketCreated } } = await import(
      '../../../lib/eventBus/subscribers/ticketEmailSubscriber'
    ));
  });

  beforeEach(() => {
    state.materials = [
      { ticket_id: 'ticket-master', item_name: 'Toner', description: 'Black', quantity: 2, rate: 4500, currency_code: 'USD', is_billed: true },
      { ticket_id: 'ticket-child-1', item_name: 'Cable', description: 'USB-C', quantity: 1, rate: 1500, currency_code: 'USD', is_billed: false },
    ];
    state.materialsFail = false;
    state.hours.mockClear();
    state.hours.mockResolvedValue(765);
    state.sends.length = 0;
    state.locales = {};
    state.localeCalls.length = 0;
    state.assignee = {};
    state.team = null;
    state.seats = [];
    state.resolution = null;
    state.clientVisibleResolution = null;
    state.contactGroupRecipients = [];
    state.failAddress = null;
    state.notificationsDisabled = false;
    state.enqueue.mockClear();
  });

  it('selects the client team-assigned template for a team-aware creation assignment', async () => {
    state.team = { team_name: 'Support' };
    state.assignee = { assigned_to: 'lead', assigned_to_name: 'Team Lead', assigned_to_email: 'lead@example.com' };
    await handleTicketAssigned({
      id: 'team-assignment',
      eventType: 'TICKET_ASSIGNED',
      payload: {
        ...buildTicketAssignedPayload({ ticketId: 'ticket-master', userId: 'lead', assignedByUserId: 'creator', assignedTeamId: 'team' }),
        tenantId: TENANT,
      },
    });
    expect(state.sends.filter(send => send.to === 'requester@example.com')).toEqual([
      expect.objectContaining({ template: 'ticket-team-assigned', context: expect.objectContaining({ ticket: expect.objectContaining({ teamName: 'Support' }) }) }),
    ]);
    expect(state.sends.filter(send => send.to === 'lead@example.com')).toHaveLength(1);
  });

  // The surfaces that only announce the team they applied (REST update, inbound
  // webhook update) rely on this: staff keep their mail, the client gets none.
  it('sends the staff copies and no client copy when the assignment suppresses contacts', async () => {
    state.team = { team_name: 'Support' };
    state.assignee = { assigned_to: 'lead', assigned_to_name: 'Team Lead', assigned_to_email: 'lead@example.com' };
    await handleTicketAssigned({
      id: 'suppressed-team-assignment',
      eventType: 'TICKET_ASSIGNED',
      payload: {
        ...buildTicketAssignedPayload({
          ticketId: 'ticket-master', userId: 'lead', assignedByUserId: 'creator', assignedTeamId: 'team',
          suppressContactNotifications: true,
        }),
        tenantId: TENANT,
      },
    });
    expect(state.sends.filter(send => send.to === 'requester@example.com')).toEqual([]);
    expect(state.sends.filter(send => send.to === 'lead@example.com')).toHaveLength(1);
  });

  it('sends ticket-created mail to the contact group when no primary or internal recipient exists', async () => {
    state.assignee = {
      contact_email: null,
      client_email: null,
      contact_group_id: 'group-1',
      assigned_to_email: null,
      attributes: {},
    };
    state.contactGroupRecipients = [
      { contact_name_id: 'group-contact', full_name: 'Group Member', email: 'group@example.com' },
    ];

    await handleTicketCreated({
      id: 'group-only-created',
      eventType: 'TICKET_CREATED',
      payload: { tenantId: TENANT, ticketId: 'ticket-master' },
    });

    expect(state.sends.filter((send) => send.to === 'group@example.com')).toEqual([
      expect.objectContaining({ template: 'ticket-created-client', contactId: 'group-contact' }),
    ]);
  });

  it('sends team-assignment mail to the contact group when there is no primary email', async () => {
    state.team = { team_name: 'Support' };
    state.assignee = {
      contact_email: null,
      client_email: null,
      contact_group_id: 'group-1',
      assigned_to: 'lead',
      assigned_to_name: 'Team Lead',
      assigned_to_email: 'lead@example.com',
    };
    state.contactGroupRecipients = [
      { contact_name_id: 'group-contact', full_name: 'Group Member', email: 'group@example.com' },
    ];

    await handleTicketAssigned({
      id: 'group-only-assignment',
      eventType: 'TICKET_ASSIGNED',
      payload: {
        ...buildTicketAssignedPayload({ ticketId: 'ticket-master', userId: 'lead', assignedByUserId: 'creator', assignedTeamId: 'team' }),
        tenantId: TENANT,
      },
    });

    expect(state.sends.filter((send) => send.to === 'group@example.com')).toEqual([
      expect.objectContaining({ template: 'ticket-team-assigned', contactId: 'group-contact' }),
    ]);
  });

  it('sends first-agent-assignment mail to the contact group when there is no primary email', async () => {
    state.assignee = {
      contact_email: null,
      client_email: null,
      contact_group_id: 'group-1',
      assigned_to: 'lead',
      assigned_to_name: 'Team Lead',
      assigned_to_email: 'lead@example.com',
    };
    state.contactGroupRecipients = [
      { contact_name_id: 'group-contact', full_name: 'Group Member', email: 'group@example.com' },
    ];

    await handleTicketAssigned({
      id: 'group-only-agent-assignment',
      eventType: 'TICKET_ASSIGNED',
      payload: {
        ...buildTicketAssignedPayload({ ticketId: 'ticket-master', userId: 'lead', assignedByUserId: 'creator' }),
        tenantId: TENANT,
      },
    });

    expect(state.sends.filter((send) => send.to === 'group@example.com')).toEqual([
      expect.objectContaining({ template: 'ticket-agent-assigned-client', contactId: 'group-contact' }),
    ]);
  });

  it('formats master, child and internal sends for each actual recipient without exposing materials to clients', async () => {
    state.locales = {
      'requester@example.com': 'de',
      'child1@example.com': 'fr',
      'tech@example.com': 'de',
    };
    state.assignee = {
      assigned_to: 'user-tech',
      assigned_to_name: 'Jane Smith',
      assigned_to_email: 'tech@example.com',
    };
    const event = closedEvent();
    event.payload.suppressInternalNotifications = false;
    await handleTicketClosed(event);

    const master = state.sends.find((send) => send.to === 'requester@example.com');
    const child = state.sends.find((send) => send.to === 'child1@example.com');
    const staff = state.sends.find((send) => send.to === 'tech@example.com');
    expect(master).toMatchObject({ locale: 'de', recipientClientId: 'client-1', template: 'ticket-closed-client' });
    expect(child).toMatchObject({ locale: 'fr', recipientClientId: 'client-1', template: 'ticket-closed-client' });
    expect(staff).toMatchObject({ locale: 'de', recipientUserId: 'user-tech', template: 'ticket-closed' });
    expect(master.context.ticket.timeEntries[0]).toMatchObject({ date: '10.06.2025', worked: '1 Std., 30 Min.' });
    expect(child.context.ticket.timeEntries[0].date).toBe('11/06/2025');
    expect(child.context.ticket.timeEntries[0].worked.replace(/\s/g, ' ')).toBe('0 h et 45 min');
    expect(master.context.ticket).not.toHaveProperty('materials');
    expect(child.context.ticket).not.toHaveProperty('materials');
    expect(staff.context.ticket.materials[0].rate.replace(/\s/g, ' ')).toBe('45,00 $');
    expect(staff).not.toHaveProperty('detailBlocksForLocale');
    expect(state.localeCalls).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: 'requester@example.com', recipientClientId: 'client-1' }),
      expect.objectContaining({ to: 'child1@example.com', recipientClientId: 'client-1' }),
      expect.objectContaining({ to: 'tech@example.com', recipientUserId: 'user-tech' }),
    ]));
    expect(state.hours).toHaveBeenCalledTimes(1);
  });

  // An out-of-scope seat technician is swapped to the client-safe rendering, so what rides with it
  // must be the client-visible resolution and its files — never the internal resolution's.
  it('quotes the client-visible resolution for a swapped seat recipient and the internal one for staff', async () => {
    state.assignee = { assigned_to: 'lead', assigned_to_name: 'Team Lead', assigned_to_email: 'lead@example.com' };
    state.seats = [{
      user_id: 'seat-user', email: 'seat@example.com', assignment_state: 'active',
      arrangement_id: 'arrangement-1', arrangement_state: 'active', client_id: 'another-client',
    }];
    // Both notes were written by this close, so both are named on its event.
    state.resolution = { comment_id: INTERNAL_RESOLUTION_ID, is_internal: true, note: 'Internal only diagnosis', metadata: {} };
    state.clientVisibleResolution = {
      comment_id: CLIENT_RESOLUTION_ID, is_internal: false, note: 'Replaced the fuser unit',
      metadata: { closes_ticket: true, email_recipients: { bcc: [{ email: 'seat@example.com' }] } },
    };

    await handleTicketClosed({
      id: 'event-swap',
      eventType: 'TICKET_CLOSED',
      payload: {
        tenantId: TENANT, ticketId: 'ticket-master',
        closingCommentIds: [CLIENT_RESOLUTION_ID, INTERNAL_RESOLUTION_ID],
      },
    });

    const seat = state.sends.find((send) => send.to === 'seat@example.com');
    const staff = state.sends.find((send) => send.to === 'lead@example.com');
    const requester = state.sends.find((send) => send.to === 'requester@example.com');
    expect(seat.quotedComment).toEqual({ ticketId: 'ticket-master', commentId: CLIENT_RESOLUTION_ID, contextTarget: 'ticket.resolution' });
    expect(seat.context.ticket.resolution).toContain('Replaced the fuser unit');
    expect(seat.context.ticket.resolution).not.toContain('Internal only diagnosis');
    expect(requester.quotedComment.commentId).toBe(CLIENT_RESOLUTION_ID);
    expect(staff.quotedComment.commentId).toBe(INTERNAL_RESOLUTION_ID);
    expect(staff.context.ticket.resolution).toContain('Internal only diagnosis');
  });

  // An internal-only close must not reach back to a public resolution that was posted (and
  // emailed) earlier: its text is kept where it is safe to show, its files are not sent again.
  it('keeps an earlier public resolution unquoted when this close wrote only an internal note', async () => {
    state.assignee = { assigned_to: 'lead', assigned_to_name: 'Team Lead', assigned_to_email: 'lead@example.com' };
    state.resolution = { comment_id: INTERNAL_RESOLUTION_ID, is_internal: true, note: 'Internal only diagnosis', metadata: {} };
    state.clientVisibleResolution = {
      comment_id: CLIENT_RESOLUTION_ID, is_internal: false, note: 'Replaced the fuser unit',
      metadata: { closes_ticket: true, email_recipients: { bcc: [{ email: 'copied@example.com' }] } },
    };

    await handleTicketClosed(closedEvent([INTERNAL_RESOLUTION_ID]));

    const requester = state.sends.find((send) => send.to === 'requester@example.com');
    expect(requester.quotedComment).toBeUndefined();
    expect(requester.attachments ?? []).toEqual([]);
    // The earlier resolution's own copied recipients belong to its own email, not to this close.
    expect(requester.bcc ?? []).toEqual([]);
    expect(requester.context.ticket.resolution).toContain('Replaced the fuser unit');
  });

  it('sends group members only the public closing resolution and skips members already copied', async () => {
    state.assignee = { contact_group_id: 'group-1' };
    state.contactGroupRecipients = [
      { contact_name_id: 'group-contact-1', full_name: 'Group Member', email: 'group-member@example.com' },
      { contact_name_id: 'group-contact-2', full_name: 'Copied Member', email: 'copied@example.com' },
    ];
    state.resolution = { comment_id: INTERNAL_RESOLUTION_ID, is_internal: true, note: 'Internal only diagnosis', metadata: {} };
    state.clientVisibleResolution = {
      comment_id: CLIENT_RESOLUTION_ID, is_internal: false, note: 'Replaced the fuser unit',
      metadata: { closes_ticket: true, email_recipients: { bcc: [{ email: 'copied@example.com' }] } },
    };

    await handleTicketClosed(closedEvent([CLIENT_RESOLUTION_ID, INTERNAL_RESOLUTION_ID]));

    expect(state.sends.filter((send) => send.to === 'copied@example.com')).toEqual([]);
    expect(state.sends.find((send) => send.to === 'requester@example.com')?.bcc)
      .toContainEqual({ email: 'copied@example.com' });
    const member = state.sends.find((send) => send.to === 'group-member@example.com');
    expect(member).toMatchObject({
      template: 'ticket-closed-client',
      quotedComment: { ticketId: 'ticket-master', commentId: CLIENT_RESOLUTION_ID },
    });
    expect(member.context.ticket.resolution).toContain('Replaced the fuser unit');
    expect(member.context.ticket.resolution).not.toContain('Internal only diagnosis');
  });

  it('formats a split out-of-scope seat recipient in their own locale and applies the client projection', async () => {
    state.locales = { 'requester@example.com': 'en', 'seat@example.com': 'de' };
    state.seats = [{
      user_id: 'seat-user', email: 'seat@example.com', assignment_state: 'active',
      arrangement_id: 'arrangement-1', arrangement_state: 'active', client_id: 'another-client',
    }];
    state.resolution = {
      comment_id: CLIENT_RESOLUTION_ID,
      is_internal: false,
      note: 'Resolved',
      metadata: { closes_ticket: true, email_recipients: { bcc: [{ email: 'seat@example.com' }] } },
    };

    await handleTicketClosed(closedEvent([CLIENT_RESOLUTION_ID]));

    const requester = state.sends.find((send) => send.to === 'requester@example.com');
    const seat = state.sends.find((send) => send.to === 'seat@example.com');
    expect(requester.locale).toBe('en');
    expect(requester.bcc ?? []).not.toContainEqual({ email: 'seat@example.com' });
    expect(seat).toMatchObject({
      locale: 'de', recipientUserId: 'seat-user', template: 'ticket-closed-client',
      context: { recipient: { isInternal: false } },
    });
    expect(seat).not.toHaveProperty('contactId');
    expect(seat.context.ticket).not.toHaveProperty('materials');
    expect(seat.context.ticket.timeEntries[0]).toMatchObject({ date: '10.06.2025', worked: '1 Std., 30 Min.' });
    expect(seat.context.ticket.url).toContain('/client-portal/tickets/');
    expect(seat.replyContext.tokenMetadata.notificationAudience).toBe('requester');
  });

  it('logs a formatting failure and keeps other ticket emails with localized empty details', async () => {
    state.materials[0].currency_code = 'INVALID';
    state.locales = { 'requester@example.com': 'de', 'child1@example.com': 'fr' };
    const warning = vi.spyOn(logger, 'warn');
    try {
      await handleTicketClosed(closedEvent());
      const master = state.sends.find((send) => send.to === 'requester@example.com');
      const child = state.sends.find((send) => send.to === 'child1@example.com');
      expect(master.context.ticket.timeEntries).toEqual([]);
      expect(master.context.ticket.totalTimeWorked).toBe('0 Std.');
      expect(child.context.ticket.timeEntries[0].date).toBe('11/06/2025');
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('Failed to build ticket email detail blocks'),
        expect.objectContaining({ ticketId: 'ticket-master', tenantId: TENANT }),
      );
    } finally {
      warning.mockRestore();
    }
  });

  it('sends close emails to the requester and bundled child sends with client-safe details kept and MSP-only details projected out, looking up hour blocks once per client', async () => {
    await handleTicketClosed(closedEvent());

    // Client-addressed sends render under the client template variant. The
    // work-history blocks (time entries and their totals) are client-facing,
    // while material rates and billed state stay MSP-only and are projected
    // out of the client rendering.
    const contactSends = state.sends.filter((send) => send.template === 'ticket-closed-client');
    expect(contactSends.map((send) => send.to)).toEqual([
      'requester@example.com',
      'child1@example.com',
    ]);

    for (const send of contactSends) {
      expect(send.context.ticket).toHaveProperty('timeEntries');
      expect(send.context.ticket).toHaveProperty('totalTimeWorked');
      expect(send.context.ticket).toHaveProperty('totalTimeBillable');
      expect(send.context.ticket).not.toHaveProperty('materials');
      expect(send.context.ticket).not.toHaveProperty('materialsTotal');
    }
    expect(contactSends[1].context.ticket.id).toBe(102);

    // The blocks are still built per client: master and child share client-1,
    // so the memoized hour-block resolver runs once.
    expect(state.hours).toHaveBeenCalledTimes(1);
    expect(state.hours).toHaveBeenCalledWith(expect.anything(), TENANT, 'client-1');
  });

  it('queues a retry with localized, client-projected and serializable details', async () => {
    state.locales = { 'requester@example.com': 'de', 'child1@example.com': 'fr' };
    state.failAddress = 'requester@example.com';
    await handleTicketClosed(closedEvent());

    expect(state.enqueue).toHaveBeenCalledTimes(1);
    const [queued, options] = state.enqueue.mock.calls[0];
    expect(options).toEqual({ retryAfterMs: 1200 });
    expect(queued).toMatchObject({
      to: 'requester@example.com', locale: 'de', template: 'ticket-closed-client',
      context: { recipient: { isInternal: false } },
    });
    expect(queued).not.toHaveProperty('detailBlocksForLocale');
    expect(queued).not.toHaveProperty('audienceContent');
    expect(queued.context.ticket).not.toHaveProperty('materials');
    expect(queued.context.ticket).toMatchObject({
      timeEntries: [expect.objectContaining({ date: '10.06.2025', worked: '1 Std., 30 Min.' })],
    });
    expect(JSON.parse(JSON.stringify(queued))).toEqual(queued);
    expect(state.sends.find((send) => send.to === 'child1@example.com').locale).toBe('fr');
  });

  it('does not send or queue when notifications are disabled', async () => {
    state.notificationsDisabled = true;
    const event = closedEvent();
    event.payload.tenantId = '22222222-2222-4222-8222-222222222222';
    await handleTicketClosed(event);
    expect(state.sends).toEqual([]);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('still sends the close emails when the detail build fails', async () => {
    state.materialsFail = true;
    state.locales = { 'requester@example.com': 'de' };
    const warning = vi.spyOn(logger, 'warn');
    try {
      await handleTicketClosed(closedEvent());

      const contactSends = state.sends.filter((send) => send.template === 'ticket-closed-client');
      expect(contactSends.map((send) => send.to)).toEqual([
        'requester@example.com',
        'child1@example.com',
      ]);
      for (const send of contactSends) {
        expect(send.context.ticket).not.toHaveProperty('materials');
        expect(send.context.ticket.timeEntries).toEqual([]);
      }
      expect(contactSends[0].context.ticket.totalTimeWorked).toBe('0 Std.');
      expect(contactSends[1].context.ticket.totalTimeWorked).toBe('0 hr');
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('Failed to fetch ticket email detail rows'),
        expect.objectContaining({ ticketId: 'ticket-master', tenantId: TENANT }),
      );
    } finally {
      warning.mockRestore();
    }
  });
});
