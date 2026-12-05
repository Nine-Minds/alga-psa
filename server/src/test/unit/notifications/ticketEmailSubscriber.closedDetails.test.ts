import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { EventSchemas } from '@alga-psa/event-schemas';
import { EmailProviderError } from '@alga-psa/types';
import { buildTicketClosedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import type { SendEmailParams } from '../../../lib/notifications/sendEventEmail';
import { sendEventEmail } from '../../../lib/notifications/sendEventEmail';
import { buildTicketAssignedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';

// Drives handleTicketClosed end-to-end over a fake tenantDb facade so the
// closed-ticket detail contract (delivery into send contexts, per-client
// hour-block memoization, non-fatal builder failures) is proven behaviorally
// rather than by grepping the subscriber source.

type DeliveryRow = {
  tenant?: string;
  event_id?: string;
  close_event_id?: string;
  comment_id?: string;
  recipient: string;
  state: 'sent' | 'sending' | 'failed';
  attempts?: number;
  requires_reconciliation?: boolean;
  error_code?: string | null;
};

const state = vi.hoisted(() => ({
  materials: [] as Record<string, unknown>[],
  materialsFail: false,
  hours: vi.fn(),
  sends: [] as any[],
  locales: {} as Record<string, 'en' | 'de' | 'fr'>,
  localeCalls: [] as Array<{ to: string; recipientUserId?: string; recipientClientId?: string }>,
  assignee: {} as Record<string, unknown>,
  team: null as { team_name: string } | null,
  seats: [] as Array<Record<string, unknown>>,
  resolution: null as Record<string, unknown> | null,
  // The latest client-visible resolution, when the latest resolution of any visibility is internal.
  clientVisibleResolution: null as Record<string, unknown> | null,
  pairedResolution: null as Record<string, unknown> | null,
  failAddress: null as string | null,
  notificationsDisabled: false,
  users: [] as Array<{ user_id: string; email: string; user_type: string; first_name: string; last_name: string }>,
  resources: [] as Array<{ user_id: string; email: string }>,
  optedOutUsers: new Set<string>(),
  skippedEmails: new Set<string>(),
  deliveries: new Map<string, DeliveryRow>(),
  commentDeliveries: new Map<string, DeliveryRow>(),
  closeDeliveries: new Map<string, DeliveryRow>(),
  commentAttachments: false,
  userBatchReads: 0,
  provider: vi.fn(),
  realMention: null as typeof import('../../../lib/notifications/mentionEmailDelivery')['deliverUserMentionEmail'] | null,
  mentions: vi.fn<typeof import('../../../lib/notifications/mentionEmailDelivery')['deliverUserMentionEmail']>(async () => true),
  enqueue: vi.fn(async (_params: SendEmailParams, _options: { retryAfterMs?: number }) => undefined),
}));

vi.mock('../../../lib/notifications/mentionEmailDelivery', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../lib/notifications/mentionEmailDelivery')>();
  state.realMention = actual.deliverUserMentionEmail;
  return { ...actual, deliverUserMentionEmail: state.mentions };
});
vi.mock('@alga-psa/email', () => ({
  TenantEmailService: {
    getInstance: () => ({
      sendEmail: state.provider,
      getAttachmentCapabilities: async () => ({ supportsAttachments: true }),
    }),
  },
  StaticTemplateProcessor: class {
    constructor(public subject: string, public html: string, public text: string) {}
  },
}));
vi.mock('../../../lib/notifications/emailTemplateLookup', () => ({
  lookupEmailTemplate: async (_db: unknown, name: string) => ({
    source: 'system',
    template: { id: 'template', subject: name, html_content: '<p>Ticket notification</p>' },
  }),
}));
vi.mock('../../../lib/notifications/replyTokenPersistence', () => ({ persistReplyToken: async () => undefined }));
vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  getUserInfoForEmail: async () => null,
  getTenantDefaultLocale: async () => 'en',
  resolveEmailLocale: async (_tenant: string, recipient: { email: string }) => state.locales[recipient.email] ?? 'en',
  resolveInternalUserEmailLocales: async (_db: Knex, _tenant: string, ids: string[]) =>
    new Map(ids.map(id => [id, 'en'])),
}));
vi.mock('../../../lib/notifications/ticketCommentAttachmentEmail', () => ({
  prepareCommentAttachmentEmail: async () => ({ html: '<p>Comment</p>', text: 'Comment', attachments: [], downloadLinks: [] }),
  recipientCanReceiveCommentFiles: async () => true,
}));
vi.mock('@shared/lib/ticketCommentAttachments', () => ({ isPublicAttachmentComment: async () => true }));
vi.mock('../../../lib/utils/notificationLinkResolver', () => ({
  resolveNotificationLinks: async () => ({ internalUrl: '/msp/tickets/ticket-master' }),
}));

vi.mock('@alga-psa/shared/billingClients/hourBlockService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/shared/billingClients/hourBlockService')>()),
  getAvailableHourBlockMinutes: state.hours,
}));

const fakeKnex = {
  client: { config: { connection: { database: 'test' } } },
  raw: (sql: string) => sql,
  transaction: async (callback: (trx: Knex) => Promise<unknown>) => {
    const snapshot = new Map([...state.deliveries].map(([key, row]) => [key, { ...row }]));
    try {
      return await callback(fakeKnex);
    } catch (error) {
      state.deliveries = snapshot;
      throw error;
    }
  },
} as unknown as Knex;

const MASTER_ROW = {
  ticket_id: 'ticket-master',
  ticket_number: 101,
  title: 'Printer is down',
  attributes: {},
  email_metadata: null,
  client_id: 'client-1',
  client_name: 'Acme',
  contact_name_id: 'contact-1',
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

type InClause = { column: string; ids: string[] };

// Filters on the column the query actually named (alias prefixes like `tm.` are
// stripped), so a production query that targets the wrong column returns nothing
// here and the dedup/replay tests fail instead of passing by coincidence.
function matchesIn(row: Record<string, unknown>, inClauses: InClause[]): boolean {
  return inClauses.every(({ column, ids }) => {
    let key = column.includes('.') ? column.split('.')[1] : column;
    // The production queries filter on the source column but SELECT it under the
    // `ticket_id` alias, and the fake rows carry the aliased shape.
    if (key === 'work_item_id' || key === 'entity_id') key = 'ticket_id';
    const value = row[key];
    return typeof value === 'string' && ids.some(id => id.toLowerCase() === value.toLowerCase());
  });
}

function ledgerFor(table: string): Map<string, DeliveryRow> | undefined {
  if (table === 'ticket_email_event_deliveries') return state.deliveries;
  if (table === 'ticket_comment_email_deliveries') return state.commentDeliveries;
  if (table === 'ticket_close_email_deliveries') return state.closeDeliveries;
}

function rowsFor(table: string, criteria: unknown, inClauses: InClause[]): unknown[] {
  const where = (criteria ?? {}) as Record<string, unknown>;
  const ledger = ledgerFor(table);
  if (ledger) {
    return [...ledger.values()].filter(row =>
    (!where.event_id || row.event_id === where.event_id)
    && (!where.close_event_id || row.close_event_id === where.close_event_id)
    && (!where.comment_id || row.comment_id === where.comment_id)
    && (!where.recipient || row.recipient === where.recipient)
    && (!where.state || row.state === where.state)
    && matchesIn(row as Record<string, unknown>, inClauses),
    );
  }
  if (table === 'ticket_comment_attachments') return state.commentAttachments ? [{ comment_id: 'comment-1' }] : [];
  if (table === 'tickets as t') {
    const where = (criteria ?? {}) as Record<string, unknown>;
    if ('t.ticket_id' in where) return [{ ...MASTER_ROW, ...state.assignee }];
    if ('t.master_ticket_id' in where) return CHILD_ROWS;
    return [];
  }
  if (table === 'ticket_materials as tm') {
    if (state.materialsFail) throw new Error('Material lookup unavailable');
    return state.materials.filter((row) => matchesIn(row as Record<string, unknown>, inClauses));
  }
  if (table === 'time_entries as te') return TIME_ROWS.filter((row) => matchesIn(row as Record<string, unknown>, inClauses));
  if (table === 'co_managed_seat_assignments as sa') return state.seats;
  if (table === 'tickets') return [{ ...MASTER_ROW, ...state.assignee }];
  if (table === 'ticket_resources as tr') return state.resources;
  if (table === 'comments as cm') return [{
    comment_user_id: 'author',
    comment_author_type: 'internal',
    comment_user_email: 'author@example.com',
    comment_metadata: state.resolution?.metadata,
  }];
  if (table === 'users') {
    if (inClauses.some(clause => clause.column === 'user_id')) state.userBatchReads += 1;
    return state.users.filter(user =>
    (!where.user_id || where.user_id === user.user_id)
    && (!where.user_type || where.user_type === user.user_type)
    && matchesIn(user as unknown as Record<string, unknown>, inClauses),
    );
  }
  if (table === 'user_notification_preferences') {
    // Single-user query (`.where({ user_id }).first()`): answer only that user.
    // Batch query (`whereIn('user_id', ids)`): answer every opted-out user in the clause.
    if (where.user_id) return state.optedOutUsers.has(String(where.user_id)) ? [{ is_enabled: false }] : [];
    return [...state.optedOutUsers]
      .filter(userId => matchesIn({ user_id: userId } as Record<string, unknown>, inClauses))
      .map(userId => ({ user_id: userId, is_enabled: false }));
  }
  if (table === 'comments') {
    if (inClauses.some(clause => clause.column === 'comment_id')) {
      return [...new Set([state.clientVisibleResolution, state.pairedResolution, state.resolution])]
        .filter((row): row is Record<string, unknown> => !!row
          && matchesIn(row, inClauses)
          && (!row.publish_state || row.publish_state === where.publish_state));
    }
    if (where.comment_id) {
      return [state.pairedResolution, state.clientVisibleResolution, state.resolution].filter(row =>
        row?.comment_id === where.comment_id
        && (!where.ticket_id || row.ticket_id === where.ticket_id)
        && (!where.user_id || row.user_id === where.user_id)
        && (!where.is_resolution || row.is_resolution === true),
      );
    }
    if (where.is_internal === false) {
      const visible = state.clientVisibleResolution ?? (state.resolution?.is_internal === false ? state.resolution : null);
      return visible ? [visible] : [];
    }
    return state.resolution ? [state.resolution] : [];
  }
  if (table === 'teams') return state.team ? [state.team] : [];
  if (table === 'notification_settings' && state.notificationsDisabled) return [{ is_enabled: false }];
  if (table === 'notification_subtypes') return [{ id: 1, category_id: 1 }];
  if (table === 'notification_categories') return [{ id: Number(where.id ?? 1), is_enabled: true }];
  if (table === 'tenant_notification_subtype_settings') return [{ is_enabled: true }];
  if (table === 'tenant_notification_category_settings') return [{ is_enabled: true }];
  return [];
}

function makeBuilder(table: string) {
  let criteria: unknown = {};
  let inClauses: InClause[] = [];
  let exclusions: Array<{ column: string; value: unknown }> = [];
  let insertRows: Record<string, unknown>[] | undefined;
  const rows = () => rowsFor(table, criteria, inClauses).filter(row => exclusions.every(({ column, value }) =>
    (row as Record<string, unknown>)[column.split('.').at(-1)!] !== value));
  const insert = (merge?: string[]) => {
    const inserted: DeliveryRow[] = [];
    if (!insertRows) return rows();
    const ledger = ledgerFor(table);
    if (ledger) {
      for (const input of insertRows) {
        const row = input as DeliveryRow;
        const key = `${row.event_id ?? row.close_event_id ?? row.comment_id}:${row.recipient}`;
        const existing = ledger.get(key);
        if (!existing) {
          const stored = { attempts: 1, requires_reconciliation: false, ...row };
          ledger.set(key, stored);
          inserted.push(stored);
        } else if (merge) {
          Object.assign(existing, Object.fromEntries(merge.map(column => [column, input[column]])));
        }
      }
    }
    insertRows = undefined;
    return inserted;
  };
  const builder: any = {
    select: () => builder,
    where: (added: unknown, value?: unknown) => {
      if (typeof added === 'function') {
        added.call(builder);
        return builder;
      }
      if (typeof added === 'string') added = { [added]: value };
      criteria = { ...(criteria as object), ...(added as object) };
      return builder;
    },
    whereIn: (column: string, ids: string[]) => {
      inClauses = [...inClauses, { column, ids }];
      return builder;
    },
    whereNot: (column: string, value: unknown) => {
      exclusions.push({ column, value });
      return builder;
    },
    andWhere: (...args: unknown[]) => builder.where(...args),
    whereNull: () => builder,
    orWhereIn: (column: string, ids: string[]) => builder.whereIn(column, ids),
    // The builder is itself thenable, so it works both when awaited directly
    // and when knex-style terminators are chained after it.
    orderBy: () => builder,
    first: () => Promise.resolve(rows()[0]),
    insert: (values: Record<string, unknown> | Record<string, unknown>[]) => {
      insertRows = Array.isArray(values) ? values : [values];
      return builder;
    },
    onConflict: () => builder,
    ignore: () => builder,
    merge: (columns: string[]) => Promise.resolve(insert(columns)),
    returning: () => Promise.resolve(insert()),
    update: (values: Record<string, unknown>) => {
      const selected = rows();
      for (const value of selected) {
        const row = value as Record<string, unknown>;
        Object.assign(row, values, values.attempts === 'attempts + 1' ? { attempts: Number(row.attempts) + 1 } : {});
      }
      return Promise.resolve(selected.length);
    },
    then: (onOk: (rows: unknown[]) => unknown, onErr?: (error: unknown) => unknown) =>
      Promise.resolve(insertRows ? insert() : rows()).then(onOk, onErr),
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
vi.mock('../../../lib/notifications/sendEventEmail', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../lib/notifications/sendEventEmail')>();
  return {
  ...actual,
  sendEventEmail: vi.fn(async (params: SendEmailParams) => {
    state.sends.push(params);
    return actual.sendEventEmail(params);
  }),
  resolveEventEmailLocale: vi.fn(async (params: { to: string; locale?: 'en' | 'de' | 'fr'; recipientUserId?: string; recipientClientId?: string }) => {
    state.localeCalls.push(params);
    return params.locale ?? state.locales[params.to] ?? 'en';
  }),
  };
});
vi.mock('../../../lib/notifications/EventEmailRetryQueue', () => ({
  EventEmailRetryQueue: {
    getInstance: () => ({ isReady: () => true, enqueue: state.enqueue }),
  },
}));

let handleTicketClosed: (event: any) => Promise<void>;
let dispatchTicketEmailHandlers: (event: any) => Promise<void>;
let handleTicketAssigned: (event: any) => Promise<void>;
let handleTicketCommentMentionEmails: typeof import('../../../lib/eventBus/subscribers/ticketEmailSubscriber')['ticketEmailSubscriberTestHarness']['handleTicketCommentMentionEmails'];

// Portal link building validates the tenant is a UUID, so the fixture uses one.
const TENANT = '11111111-1111-4111-8111-111111111111';

// Comment ids are uuids in the payload: the close handler reads them straight into a uuid column.
const INTERNAL_RESOLUTION_ID = '33333333-3333-4333-8333-333333333331';
const CLIENT_RESOLUTION_ID = '33333333-3333-4333-8333-333333333332';

function closedEvent(closingCommentIds?: string[]): any {
  return {
    id: '22222222-2222-4222-8222-222222222222',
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
    ({ ticketEmailSubscriberTestHarness: { handleTicketClosed, handleTicketAssigned, dispatchTicketEmailHandlers, handleTicketCommentMentionEmails } } = await import(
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
    state.pairedResolution = null;
    state.failAddress = null;
    state.notificationsDisabled = false;
    state.users = [];
    state.resources = [];
    state.optedOutUsers.clear();
    state.skippedEmails.clear();
    state.deliveries.clear();
    state.commentDeliveries.clear();
    state.closeDeliveries.clear();
    state.commentAttachments = false;
    state.userBatchReads = 0;
    state.mentions.mockReset().mockImplementation((...args) => {
      if (!state.realMention) throw new Error('Real mention delivery has not been loaded');
      return state.realMention(...args);
    });
    state.provider.mockReset().mockImplementation(async (params: { to: string }) => {
      if (state.skippedEmails.has(params.to)) return { success: false, error: 'Email service is disabled or not configured' };
      if (state.failAddress === params.to) {
        state.failAddress = null;
        throw new EmailProviderError('Temporary provider failure', 'test', 'test', true, 'RATE_LIMITED', {
          retryAfterMs: 1200, definitelyNotSent: true,
        });
      }
      return { success: true };
    });
    state.enqueue.mockClear();
  });

  it('preserves the paired resolution through close-event validation', () => {
    const closingCommentIds = [CLIENT_RESOLUTION_ID, INTERNAL_RESOLUTION_ID];
    const occurredAt = '2026-12-04T00:00:00.000Z';
    const event = EventSchemas.TICKET_CLOSED.parse({
      id: '22222222-2222-4222-8222-222222222222',
      eventType: 'TICKET_CLOSED',
      timestamp: occurredAt,
      payload: {
        ...buildTicketClosedPayload({
          ticketId: '44444444-4444-4444-8444-444444444444',
          closedAt: occurredAt,
          closingCommentIds,
        }),
        tenantId: TENANT,
        occurredAt,
      },
    });
    expect(event.payload.closingCommentIds).toEqual(closingCommentIds);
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

  function prepareMentionPost(isInternal: boolean) {
    state.users = ['author', 'assigned', 'additional', 'watcher', 'copied', 'blind', 'unassigned'].map(user_id => ({
      user_id,
      email: `${user_id}@example.com`,
      user_type: 'internal',
      first_name: user_id,
      last_name: 'User',
    }));
    state.assignee = {
      assigned_to: 'assigned',
      assigned_to_email: 'assigned@example.com',
      attributes: { watch_list: [{ email: 'watcher@example.com', active: true }] },
    };
    state.resources = [{ user_id: 'additional', email: 'additional@example.com' }];
    const content = JSON.stringify([{
      type: 'paragraph',
      content: state.users.map(user => ({ type: 'mention', props: { userId: user.user_id } })),
    }]);
    state.resolution = {
      comment_id: 'comment-1',
      ticket_id: 'ticket-master',
      user_id: 'author',
      is_resolution: true,
      is_internal: isInternal,
      note: content,
      metadata: { email_recipients: {
        cc: [{ email: 'copied@example.com' }],
        bcc: [{ email: 'blind@example.com' }],
      } },
    };
    return {
      id: 'event-1',
      eventType: 'TICKET_COMMENT_ADDED',
      payload: {
        tenantId: TENANT,
        ticketId: 'ticket-master',
        userId: 'author',
        comment: { id: 'comment-1', content, isInternal, author: 'Author User' },
      },
    };
  }

  it.each([false, true])('deduplicates mention email against the standard post envelope (internal=%s)', async isInternal => {
    const event = prepareMentionPost(isInternal);
    await dispatchTicketEmailHandlers(event);

    const recipients = state.sends.flatMap(send => [
      send.to,
      ...(send.cc ?? []).map((address: { email: string }) => address.email),
      ...(send.bcc ?? []).map((address: { email: string }) => address.email),
    ]);
    expect(recipients).toEqual(expect.arrayContaining(['assigned@example.com', 'additional@example.com']));
    if (!isInternal) {
      expect(recipients).toEqual(expect.arrayContaining(['watcher@example.com', 'copied@example.com', 'blind@example.com']));
    }
    const mentioned = state.mentions.mock.calls.map(call => call[2]);
    expect(mentioned).toEqual(isInternal ? ['watcher', 'copied', 'blind', 'unassigned'] : ['unassigned']);
    expect(mentioned).not.toContain('author');
  });

  it('sends mentions when the standard post is opted out or skipped, but not when queued for retry', async () => {
    const event = prepareMentionPost(false);
    state.optedOutUsers.add('assigned');
    state.skippedEmails.add('requester@example.com');
    state.skippedEmails.add('watcher@example.com');
    state.failAddress = 'additional@example.com';
    await dispatchTicketEmailHandlers(event);

    expect(state.mentions.mock.calls.map(call => call[2])).toEqual(['assigned', 'watcher', 'unassigned']);
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'additional@example.com' }),
      expect.anything(),
    );
  });

  it.each([false, true])('defers close-paired post mentions until the close envelope is known (internal=%s)', async isInternal => {
    const event = prepareMentionPost(isInternal);
    state.resolution!.metadata = {
      ...(state.resolution!.metadata as Record<string, unknown>),
      closes_ticket: true,
    };
    await dispatchTicketEmailHandlers(event);
    expect(state.sends).toEqual([]);
    expect(state.mentions).not.toHaveBeenCalled();

    state.resolution!.comment_id = CLIENT_RESOLUTION_ID;
    const close = closedEvent([CLIENT_RESOLUTION_ID]);
    close.payload.suppressInternalNotifications = false;
    await handleTicketClosed(close);
    expect(state.mentions.mock.calls.map(call => call[2])).toEqual(
      isInternal ? ['copied', 'blind', 'unassigned'] : ['unassigned'],
    );
  });

  it('does not send old mentions when the ticket is re-closed without a new resolution', async () => {
    prepareMentionPost(false);
    state.resolution!.metadata = { closes_ticket: true };
    const close = closedEvent();
    close.payload.suppressInternalNotifications = false;
    await handleTicketClosed(close);
    expect(state.sends.length).toBeGreaterThan(0);
    expect(state.mentions).not.toHaveBeenCalled();
  });

  it('uses the resolution linked to the close rather than a newer resolution', async () => {
    prepareMentionPost(false);
    state.resolution!.metadata = { closes_ticket: true };
    state.pairedResolution = { ...state.resolution, comment_id: CLIENT_RESOLUTION_ID };
    state.resolution = { comment_id: 'newer-comment', note: 'Later resolution', is_internal: false };
    const close = closedEvent([CLIENT_RESOLUTION_ID]);
    close.payload.suppressInternalNotifications = false;
    await handleTicketClosed(close);
    // Exact scope: only the paired comment's non-internal mentions may go out, and
    // only to the recipients nobody else carried. The metadata rewrite above drops
    // the resolution's Cc/Bcc, so copied and blind get no close copy and must be
    // mentioned; a newer comment's mentions (or a wrong-audience pair) may not
    // sneak in. Matches the deferral test's scope for the same flow.
    expect(state.mentions.mock.calls.map(call => call[2])).toEqual(['copied', 'blind', 'unassigned']);
  });

  it('sends the close notification without mentions when the paired resolution is no longer published', async () => {
    prepareMentionPost(false);
    state.resolution = { ...state.resolution, comment_id: CLIENT_RESOLUTION_ID, publish_state: 'draft' };
    const close = closedEvent([CLIENT_RESOLUTION_ID]);
    close.payload.suppressInternalNotifications = false;
    await handleTicketClosed(close);
    expect(state.sends.length).toBeGreaterThan(0);
    expect(state.mentions).not.toHaveBeenCalled();
  });

  it.each([false, true])('does not repeat standard envelopes when a mention fails and the event is replayed (internal=%s)', async isInternal => {
    const event = prepareMentionPost(isInternal);
    state.mentions.mockRejectedValueOnce(new Error('mention transport failed'));
    await expect(dispatchTicketEmailHandlers(event)).rejects.toThrow('mention transport failed');
    const standardSends = state.provider.mock.calls.filter(([send]) => send.templateProcessor.subject !== 'user-mentioned');
    expect(standardSends.some(([send]) => send.to === 'assigned@example.com')).toBe(true);

    await dispatchTicketEmailHandlers(event);
    expect(state.provider.mock.calls.filter(([send]) => send.templateProcessor.subject !== 'user-mentioned')).toEqual(standardSends);
    expect(state.mentions.mock.calls.filter(call => call[2] === (isInternal ? 'watcher' : 'unassigned'))).toHaveLength(2);
    if (!isInternal) {
      expect(state.mentions.mock.calls.map(call => call[2])).not.toEqual(expect.arrayContaining(['copied', 'blind']));
    }
  });

  it('does not repeat successful mentions when another mentioned recipient fails', async () => {
    const event = prepareMentionPost(true);
    state.failAddress = 'unassigned@example.com';
    await expect(dispatchTicketEmailHandlers(event)).rejects.toThrow('Temporary provider failure');
    expect(state.deliveries.get(`${event.id}:unassigned@example.com`)).toMatchObject({ state: 'failed', attempts: 1 });
    await dispatchTicketEmailHandlers(event);
    expect(state.mentions.mock.calls.map(call => call[2])).toEqual(['watcher', 'copied', 'blind', 'unassigned', 'unassigned']);
    expect(state.deliveries.get(`${event.id}:unassigned@example.com`)).toMatchObject({ state: 'sent', attempts: 2 });
    expect(state.deliveries.get(`${event.id}:watcher@example.com`)).toMatchObject({ state: 'sent', attempts: 1 });
  });

  it('does not repeat file-bearing close envelopes when a resolution mention fails', async () => {
    prepareMentionPost(false);
    state.commentAttachments = true;
    state.resolution!.comment_id = CLIENT_RESOLUTION_ID;
    const event = closedEvent([CLIENT_RESOLUTION_ID]);
    event.payload.suppressInternalNotifications = false;
    state.mentions.mockRejectedValueOnce(new Error('mention transport failed'));
    await expect(handleTicketClosed(event)).rejects.toThrow('mention transport failed');
    const standardSends = state.provider.mock.calls.filter(([send]) => send.templateProcessor.subject !== 'user-mentioned');
    await handleTicketClosed(event);
    expect(state.provider.mock.calls.filter(([send]) => send.templateProcessor.subject !== 'user-mentioned')).toEqual(standardSends);
  });

  it('uses only the confirmed To from a prior comment delivery and withholds unresolved Cc/Bcc mentions', async () => {
    const event = prepareMentionPost(false);
    state.commentAttachments = true;
    state.commentDeliveries.set('comment-1:requester@example.com', {
      comment_id: 'comment-1', recipient: 'requester@example.com', state: 'sent',
    });
    await dispatchTicketEmailHandlers(event);
    expect(state.provider.mock.calls.some(([params]) => params.to === 'requester@example.com')).toBe(false);
    expect(state.mentions.mock.calls.map(call => call[2])).toEqual(['unassigned']);
    for (const recipient of ['copied@example.com', 'blind@example.com']) {
      expect(state.deliveries.get(`${event.id}:${recipient}`)).toMatchObject({
        state: 'sending', requires_reconciliation: true, attempts: 1,
      });
    }
    expect(state.deliveries.get(`${event.id}:requester@example.com`)).toMatchObject({ state: 'sent', attempts: 1 });
  });

  it('limits @everyone sends to five concurrent recipients and reads the recipient batch once', async () => {
    const event = prepareMentionPost(true);
    state.users = Array.from({ length: 13 }, (_, index) => ({
      user_id: `user-${index}`, email: `user-${index}@example.com`, user_type: 'internal', first_name: 'User', last_name: `${index}`,
    }));
    event.payload.comment.content = JSON.stringify([{ type: 'paragraph', content: [{ type: 'mention', props: { userId: '@everyone' } }] }]);
    let active = 0;
    let maximum = 0;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    state.provider.mockImplementation(async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await ready;
      active -= 1;
      return { success: true };
    });
    const delivery = handleTicketCommentMentionEmails(event.payload, { reachedEmails: new Set(), unresolvedEmails: new Set() }, event.id);
    try {
      await vi.waitFor(() => expect(state.provider).toHaveBeenCalledTimes(5));
    } finally {
      release();
      await delivery;
    }
    expect(maximum).toBe(5);
    expect(state.provider).toHaveBeenCalledTimes(13);
    expect(state.userBatchReads).toBe(1);
  });

  it('continues later mention batches before propagating a failed send', async () => {
    const event = prepareMentionPost(true);
    state.users = Array.from({ length: 8 }, (_, index) => ({
      user_id: `user-${index}`, email: `user-${index}@example.com`, user_type: 'internal', first_name: 'User', last_name: `${index}`,
    }));
    event.payload.comment.content = JSON.stringify([{ type: 'paragraph', content: [{ type: 'mention', props: { userId: '@everyone' } }] }]);
    state.failAddress = 'user-1@example.com';
    await expect(handleTicketCommentMentionEmails(event.payload, { reachedEmails: new Set(), unresolvedEmails: new Set() }, event.id))
      .rejects.toThrow('Temporary provider failure');
    expect(state.provider).toHaveBeenCalledTimes(8);
    expect(state.deliveries.get(`${event.id}:user-1@example.com`)).toMatchObject({ state: 'failed' });
    expect(state.deliveries.get(`${event.id}:user-7@example.com`)).toMatchObject({ state: 'sent' });
  });

  it('persists new copied recipients for reconciliation when the To was already sent', async () => {
    const params: SendEmailParams = {
      tenantId: TENANT, ticketEmailEventId: 'changed-envelope', mailClass: 'ticket',
      to: 'to@example.com', template: 'ticket-closed', subject: 'Ticket', context: {}, locale: 'en',
    };
    await sendEventEmail(params);
    const changed = { ...params, cc: [{ email: 'copy@example.com' }], bcc: [{ email: 'blind@example.com' }] };
    await expect(sendEventEmail(changed)).rejects.toMatchObject({ errorCode: 'TICKET_EMAIL_ENVELOPE_CHANGED' });
    for (const recipient of ['copy@example.com', 'blind@example.com']) {
      expect(state.deliveries.get(`changed-envelope:${recipient}`)).toMatchObject({
        state: 'sending', requires_reconciliation: true, error_code: 'TICKET_EMAIL_ENVELOPE_CHANGED',
      });
    }
    await expect(sendEventEmail(changed)).rejects.toMatchObject({ errorCode: 'TICKET_EMAIL_RECONCILIATION_REQUIRED' });
    expect(state.provider).toHaveBeenCalledTimes(1);
  });

  it('withholds both standard and mention resends for unknown outcomes and flags reconciliation', async () => {
    const event = prepareMentionPost(true);
    for (const recipient of ['assigned@example.com', 'copied@example.com']) {
      state.deliveries.set(`${event.id}:${recipient}`, { event_id: event.id, recipient, state: 'sending' });
    }
    const error = vi.spyOn(logger, 'error');
    try {
      await dispatchTicketEmailHandlers(event);
      const recipients = state.sends.flatMap(send => [send.to, ...(send.cc ?? []).map((address: { email: string }) => address.email)]);
      expect(state.sends.some(send => send.to === 'assigned@example.com')).toBe(false);
      expect(state.mentions.mock.calls.map(call => call[2])).not.toEqual(expect.arrayContaining(['assigned', 'copied']));
      expect(state.deliveries.get(`${event.id}:assigned@example.com`)?.requires_reconciliation).toBe(true);
      expect(state.deliveries.get(`${event.id}:copied@example.com`)).toMatchObject({ state: 'sending', requires_reconciliation: true });
      expect(error).toHaveBeenCalledWith(expect.stringContaining('automatic resend withheld'), expect.objectContaining({ eventId: event.id }));
      expect(recipients).toContain('additional@example.com');
    } finally {
      error.mockRestore();
    }
  });
});
