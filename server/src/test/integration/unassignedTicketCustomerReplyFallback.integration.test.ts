import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { runWithTenant, tenantDb } from '@alga-psa/db';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

/**
 * T004 (F010): Customer replies on unassigned open tickets fall back to active internal members of
 * ticket.assigned_team_id (strict precedence) or board.default_assigned_team_id, filtered by
 * filterRecipientsWhoCanReadTicket, on both in-app and email channels. Also verifies
 * metadata.authorType on ticket-comment-added notifications and deduplication with
 * client_reply_unassigned board notification rules.
 */
const sent: Array<{
  to: string;
  template: string;
  recipientUserId?: string;
  replyContext?: Record<string, unknown>;
}> = [];
let testDb: Knex;
const deniedRecordUserIds = new Set<string>();
const deniedPermissionUserIds = new Set<string>();

vi.mock('../../lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db/db')>()),
  getConnection: async () => testDb,
}));

vi.mock('../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db')>()),
  createTenantKnex: async (tenant?: string) => ({ knex: testDb, tenant }),
}));

vi.mock('../../lib/notifications/sendEventEmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/notifications/sendEventEmail')>()),
  sendEventEmail: vi.fn(async (params: {
    to: string;
    template: string;
    recipientUserId?: string;
    replyContext?: Record<string, unknown>;
  }) => {
    sent.push({
      to: params.to,
      template: params.template,
      recipientUserId: params.recipientUserId,
      replyContext: params.replyContext,
    });
    return [params.to];
  }),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    getUserWithRoles: async (userId: string, tenant: string) => {
      const user = await actual.tenantDb(testDb, tenant).table('users').where({ user_id: userId }).first();
      return user ? { ...user, roles: [] } : null;
    },
  };
});

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async (user: { user_id?: string }) => !deniedPermissionUserIds.has(user.user_id ?? '')),
}));

vi.mock('@alga-psa/tickets/lib/ticketRecordAuthorization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/tickets/lib/ticketRecordAuthorization')>()),
  authorizeTicketRecordAccess: vi.fn(async (input: { user: { user_id: string } }) => {
    if (deniedRecordUserIds.has(input.user.user_id)) {
      throw new Error('Permission denied: Cannot access ticket');
    }
    return {};
  }),
}));

const COMMENT_TEMPLATE = 'ticket-comment-added';
const RULE_TEMPLATE = 'ticket-board-client-reply-unassigned';
const DL_ADDRESS = 'triage-dl@msp.test';

function readMetadata(row: { metadata?: unknown }): Record<string, any> {
  if (!row.metadata) return {};
  return typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata as Record<string, any>);
}

describe('T004: unassigned open ticket customer-reply team fallback & authorType metadata (integration)', () => {
  let tenant: string;
  let clientId: string;
  let contactId: string;
  let boardId: string;
  let statusId: string;
  let closedStatusId: string;
  let priorityId: string;
  let scoped: ReturnType<typeof tenantDb>;
  let users: Record<string, string>;
  let ticketTeamId: string;
  let boardDefaultTeamId: string;
  let emailHandler: (event: any) => Promise<void>;
  let inAppHandler: (event: any, opts?: any) => Promise<void>;
  let TicketModel: typeof import('../../../../shared/models/ticketModel')['TicketModel'];

  beforeAll(async () => {
    testDb = await createTestDbConnection();
    ({ ticketEmailSubscriberTestHarness: { handleTicketCommentAdded: emailHandler } } = await import(
      '../../lib/eventBus/subscribers/ticketEmailSubscriber'
    ));
    ({ internalNotificationSubscriberTestHarness: { handleTicketCommentAdded: inAppHandler } } = await import(
      '../../lib/eventBus/subscribers/internalNotificationSubscriber'
    ));
    ({ TicketModel } = await import('../../../../shared/models/ticketModel'));

    tenant = await createTenant(testDb, `UnassignedFallback ${uuidv4().slice(0, 6)}`);
    scoped = tenantDb(testDb, tenant);
    clientId = await createClient(testDb, tenant, 'Northwind');
    contactId = uuidv4();
    await scoped.table('contacts').insert({
      tenant,
      contact_name_id: contactId,
      full_name: 'Jordan Customer',
      email: 'jordan@northwind.example',
      client_id: clientId,
    });

    users = {
      assignee: await createUser(testDb, tenant, { email: 'assignee@msp.example' }),
      otherAgent: await createUser(testDb, tenant, { email: 'other-agent@msp.example' }),
      ticketTeam1: await createUser(testDb, tenant, { email: 'tt1@msp.example' }),
      ticketTeam2: await createUser(testDb, tenant, { email: 'tt2@msp.example' }),
      ticketTeamInactive: await createUser(testDb, tenant, { email: 'tt-inactive@msp.example', is_inactive: true }),
      ticketTeamClient: await createUser(testDb, tenant, { email: 'tt-client@msp.example', user_type: 'client' }),
      boardTeam1: await createUser(testDb, tenant, { email: 'bt1@msp.example' }),
      boardTeam2: await createUser(testDb, tenant, { email: 'bt2@msp.example' }),
      boardTeamInactive: await createUser(testDb, tenant, { email: 'bt-inactive@msp.example', is_inactive: true }),
      ruleOnlyTech: await createUser(testDb, tenant, { email: 'rule-only@msp.example' }),
      portal: await createUser(testDb, tenant, {
        email: 'jordan@northwind.example',
        user_type: 'client',
        contact_id: contactId,
        first_name: 'Jordan',
        last_name: 'Customer',
      }),
    };

    ticketTeamId = uuidv4();
    boardDefaultTeamId = uuidv4();
    await scoped.table('teams').insert([
      { tenant, team_id: ticketTeamId, team_name: 'Ticket Assigned Team', manager_id: users.ticketTeam1 },
      { tenant, team_id: boardDefaultTeamId, team_name: 'Board Default Team', manager_id: users.boardTeam1 },
    ]);
    await scoped.table('team_members').insert([
      { tenant, team_id: ticketTeamId, user_id: users.ticketTeam1 },
      { tenant, team_id: ticketTeamId, user_id: users.ticketTeam2 },
      { tenant, team_id: ticketTeamId, user_id: users.ticketTeamInactive },
      { tenant, team_id: ticketTeamId, user_id: users.ticketTeamClient },
      { tenant, team_id: boardDefaultTeamId, user_id: users.boardTeam1 },
      { tenant, team_id: boardDefaultTeamId, user_id: users.boardTeam2 },
      { tenant, team_id: boardDefaultTeamId, user_id: users.boardTeamInactive },
    ]);

    boardId = uuidv4();
    statusId = uuidv4();
    closedStatusId = uuidv4();
    priorityId = uuidv4();
    await scoped.table('boards').insert({
      tenant,
      board_id: boardId,
      board_name: 'Support Desk',
      is_default: true,
      default_assigned_team_id: boardDefaultTeamId,
    });
    await scoped.table('statuses').insert([
      {
        tenant,
        status_id: statusId,
        board_id: boardId,
        name: 'New',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 1,
        is_default: true,
        is_closed: false,
      },
      {
        tenant,
        status_id: closedStatusId,
        board_id: boardId,
        name: 'Closed',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 2,
        is_default: false,
        is_closed: true,
      },
    ]);
    await scoped.table('priorities').insert({
      tenant,
      priority_id: priorityId,
      priority_name: 'High',
      item_type: 'ticket',
      order_number: 1,
      color: '#f00',
      created_by: users.ticketTeam1,
    });
  }, 900_000);

  afterAll(async () => {
    await testDb?.destroy();
  });

  beforeEach(async () => {
    sent.length = 0;
    deniedRecordUserIds.clear();
    deniedPermissionUserIds.clear();
    await scoped.table('internal_notifications').delete();
    await scoped.table('board_notification_rules').delete();
  });

  async function createTicketRow(extra: Record<string, unknown> = {}): Promise<string> {
    const ticketId = uuidv4();
    await scoped.table('tickets').insert({
      tenant,
      ticket_id: ticketId,
      ticket_number: `T-${uuidv4().slice(0, 6)}`,
      title: 'VPN down for office',
      client_id: clientId,
      contact_name_id: contactId,
      board_id: boardId,
      status_id: statusId,
      priority_id: priorityId,
      ticket_origin: 'inbound_email',
      entered_at: new Date(),
      ...extra,
    });
    return ticketId;
  }

  const note = (text: string) =>
    JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]);

  async function createCommentEvent(
    ticketId: string,
    text: string,
    fields: {
      author_type: 'contact' | 'internal';
      author_id?: string;
      contact_id?: string;
      is_internal?: boolean;
      suppressInternalNotifications?: boolean;
    }
  ): Promise<any> {
    const content = note(text);
    const created = await testDb.transaction((trx) =>
      TicketModel.createComment(
        {
          ticket_id: ticketId,
          content,
          is_internal: fields.is_internal ?? false,
          is_resolution: false,
          author_type: fields.author_type,
          author_id: fields.author_id,
          contact_id: fields.contact_id,
        } as any,
        tenant,
        trx
      )
    );
    return {
      id: uuidv4(),
      eventType: 'TICKET_COMMENT_ADDED',
      timestamp: new Date().toISOString(),
      payload: {
        tenantId: tenant,
        ticketId,
        ...(fields.author_id
          ? { userId: fields.author_id, actorUserId: fields.author_id, actorType: 'USER' }
          : { actorType: 'SYSTEM' }),
        ...(fields.suppressInternalNotifications ? { suppressInternalNotifications: true } : {}),
        comment: {
          id: created.comment_id,
          content,
          author: fields.author_type === 'contact' ? 'Jordan Customer' : 'MSP Technician',
          isInternal: fields.is_internal ?? false,
        },
      },
    };
  }

  async function deliver(event: any) {
    await runWithTenant(tenant, () => emailHandler(event));
    await runWithTenant(tenant, () => inAppHandler(event, { propagateErrors: true }));
  }

  async function inAppCommentRows() {
    return scoped.table('internal_notifications').where({ template_name: COMMENT_TEMPLATE });
  }

  function mspCommentEmails() {
    return sent.filter((email) => email.template === COMMENT_TEMPLATE);
  }

  it('portal customer reply on unassigned open ticket notifies ticket.assigned_team_id only (not board.default_assigned_team_id)', async () => {
    const ticketId = await createTicketRow({ assigned_team_id: ticketTeamId });
    await deliver(
      await createCommentEvent(ticketId, 'Still cannot connect to VPN.', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
      })
    );

    const rows = await inAppCommentRows();
    expect(rows.map((r: any) => r.user_id).sort()).toEqual([users.ticketTeam1, users.ticketTeam2].sort());
    for (const row of rows) {
      expect(readMetadata(row)).toMatchObject({
        ticketId,
        authorType: 'client',
      });
    }

    const emails = mspCommentEmails();
    expect(emails.map((e) => e.to).sort()).toEqual(['tt1@msp.example', 'tt2@msp.example']);
    expect(emails.map((e) => e.recipientUserId).sort()).toEqual([users.ticketTeam1, users.ticketTeam2].sort());
    expect(emails.every((e) => e.template === COMMENT_TEMPLATE)).toBe(true);
    expect(emails.every((e) => e.replyContext?.ticketId === ticketId)).toBe(true);
    // Board default team members must NOT be notified when ticket.assigned_team_id is set
    expect(sent.filter((e) => e.to === 'bt1@msp.example' || e.to === 'bt2@msp.example')).toHaveLength(0);
  });

  it('inbound email customer reply on unassigned open ticket notifies ticket.assigned_team_id on both channels with metadata.authorType === client', async () => {
    const ticketId = await createTicketRow({ assigned_team_id: ticketTeamId });
    await deliver(
      await createCommentEvent(ticketId, 'Replying via email about VPN outage.', {
        author_type: 'contact',
        contact_id: contactId,
      })
    );

    const rows = await inAppCommentRows();
    expect(rows.map((r: any) => r.user_id).sort()).toEqual([users.ticketTeam1, users.ticketTeam2].sort());
    for (const row of rows) {
      expect(readMetadata(row)).toMatchObject({
        ticketId,
        authorType: 'client',
      });
    }

    const emails = mspCommentEmails();
    expect(emails.map((e) => e.to).sort()).toEqual(['tt1@msp.example', 'tt2@msp.example']);
    expect(emails.map((e) => e.recipientUserId).sort()).toEqual([users.ticketTeam1, users.ticketTeam2].sort());
  });

  it('falls back to board.default_assigned_team_id when ticket.assigned_team_id is null', async () => {
    const ticketId = await createTicketRow({ assigned_team_id: null });
    await deliver(
      await createCommentEvent(ticketId, 'Anyone looking at this?', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
      })
    );

    const rows = await inAppCommentRows();
    expect(rows.map((r: any) => r.user_id).sort()).toEqual([users.boardTeam1, users.boardTeam2].sort());
    for (const row of rows) {
      expect(readMetadata(row)).toMatchObject({
        ticketId,
        authorType: 'client',
      });
    }

    const emails = mspCommentEmails();
    expect(emails.map((e) => e.to).sort()).toEqual(['bt1@msp.example', 'bt2@msp.example']);
    expect(emails.map((e) => e.recipientUserId).sort()).toEqual([users.boardTeam1, users.boardTeam2].sort());
  });

  it('skips inactive/non-internal members and users denied by hasPermission or authorizeTicketRecordAccess on both channels', async () => {
    deniedRecordUserIds.add(users.ticketTeam1);
    deniedPermissionUserIds.add(users.boardTeam1);

    // 1. Denied via authorizeTicketRecordAccess on ticket team (also verifies inactive & client users stay excluded)
    const ticketWithTeam = await createTicketRow({ assigned_team_id: ticketTeamId });
    await deliver(
      await createCommentEvent(ticketWithTeam, 'Follow up on ticket team.', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
      })
    );

    expect((await inAppCommentRows()).map((r: any) => r.user_id)).toEqual([users.ticketTeam2]);
    expect(mspCommentEmails().map((e) => e.to)).toEqual(['tt2@msp.example']);

    // 2. Denied via hasPermission('ticket', 'read') on board default team
    sent.length = 0;
    await scoped.table('internal_notifications').delete();
    const ticketWithBoardTeam = await createTicketRow({ assigned_team_id: null });
    await deliver(
      await createCommentEvent(ticketWithBoardTeam, 'Follow up on board default team.', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
      })
    );

    expect((await inAppCommentRows()).map((r: any) => r.user_id)).toEqual([users.boardTeam2]);
    expect(mspCommentEmails().map((e) => e.to)).toEqual(['bt2@msp.example']);
  });

  it('never triggers fallback for internal notes, MSP-authored public comments, assigned tickets, closed tickets, or suppressed notifications', async () => {
    // Internal note on unassigned open ticket
    const t1 = await createTicketRow({ assigned_team_id: ticketTeamId });
    await deliver(
      await createCommentEvent(t1, 'Internal triage note', {
        author_type: 'internal',
        author_id: users.otherAgent,
        is_internal: true,
      })
    );
    expect(await inAppCommentRows()).toHaveLength(0);
    expect(mspCommentEmails()).toHaveLength(0);

    // MSP-authored public comment on unassigned open ticket
    const t2 = await createTicketRow({ assigned_team_id: ticketTeamId });
    await deliver(
      await createCommentEvent(t2, 'We received your request.', {
        author_type: 'internal',
        author_id: users.otherAgent,
        is_internal: false,
      })
    );
    expect(await inAppCommentRows()).toHaveLength(0);
    expect(sent.filter((e) => e.to === 'tt1@msp.example' || e.to === 'tt2@msp.example')).toHaveLength(0);

    // Assigned open ticket with assigned_team_id: only assignee notified, not team fallback
    sent.length = 0;
    await scoped.table('internal_notifications').delete();
    const t3 = await createTicketRow({ assigned_to: users.assignee, assigned_team_id: ticketTeamId });
    await deliver(
      await createCommentEvent(t3, 'Customer reply on assigned ticket.', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
      })
    );
    expect((await inAppCommentRows()).map((r: any) => r.user_id)).toEqual([users.assignee]);
    expect(mspCommentEmails().map((e) => e.to)).toEqual(['assignee@msp.example']);

    // Closed unassigned ticket
    sent.length = 0;
    await scoped.table('internal_notifications').delete();
    const t4 = await createTicketRow({
      assigned_team_id: ticketTeamId,
      status_id: closedStatusId,
      is_closed: true,
    });
    await deliver(
      await createCommentEvent(t4, 'Thanks, issue resolved.', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
      })
    );
    expect(await inAppCommentRows()).toHaveLength(0);
    expect(mspCommentEmails()).toHaveLength(0);

    // suppressInternalNotifications: true
    sent.length = 0;
    await scoped.table('internal_notifications').delete();
    const t5 = await createTicketRow({ assigned_team_id: ticketTeamId });
    await deliver(
      await createCommentEvent(t5, 'Suppressed customer reply.', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
        suppressInternalNotifications: true,
      })
    );
    expect(await inAppCommentRows()).toHaveLength(0);
    expect(mspCommentEmails()).toHaveLength(0);
  });

  it('sets metadata.authorType === client for customer replies and internal for MSP comments on assigned tickets', async () => {
    const ticketId = await createTicketRow({ assigned_to: users.assignee });

    // Customer portal reply
    await deliver(
      await createCommentEvent(ticketId, 'Customer question on assigned ticket.', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
      })
    );
    let rows = await inAppCommentRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(users.assignee);
    expect(readMetadata(rows[0])).toMatchObject({ ticketId, authorType: 'client' });

    // Inbound email customer reply (no user_id)
    await scoped.table('internal_notifications').delete();
    await deliver(
      await createCommentEvent(ticketId, 'Customer inbound email reply.', {
        author_type: 'contact',
        contact_id: contactId,
      })
    );
    rows = await inAppCommentRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(users.assignee);
    expect(readMetadata(rows[0])).toMatchObject({ ticketId, authorType: 'client' });

    // MSP-authored public comment from another agent
    await scoped.table('internal_notifications').delete();
    await deliver(
      await createCommentEvent(ticketId, 'Another technician chimed in.', {
        author_type: 'internal',
        author_id: users.otherAgent,
        is_internal: false,
      })
    );
    rows = await inAppCommentRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(users.assignee);
    expect(readMetadata(rows[0])).toMatchObject({ ticketId, authorType: 'internal' });
  });

  it('does not double-notify a fallback team member who is also in a client_reply_unassigned board notification rule', async () => {
    const ruleId = uuidv4();
    await scoped.table('board_notification_rules').insert({
      tenant,
      rule_id: ruleId,
      board_id: boardId,
      notify_on_create: false,
      notify_on_unassigned_client_reply: true,
    });
    await scoped.table('board_notification_rule_recipients').insert([
      { tenant, rule_id: ruleId, recipient_type: 'user', user_id: users.ticketTeam1 },
      { tenant, rule_id: ruleId, recipient_type: 'team', team_id: ticketTeamId },
      { tenant, rule_id: ruleId, recipient_type: 'user', user_id: users.ruleOnlyTech },
      { tenant, rule_id: ruleId, recipient_type: 'email', email: DL_ADDRESS },
    ]);

    const ticketId = await createTicketRow({ assigned_team_id: ticketTeamId });
    await deliver(
      await createCommentEvent(ticketId, 'Customer reply hitting both fallback team and board rule.', {
        author_type: 'contact',
        author_id: users.portal,
        contact_id: contactId,
      })
    );

    // In-app: ticketTeam1 & ticketTeam2 get exactly 1 notification (ticket-comment-added),
    // ruleOnlyTech gets exactly 1 notification (ticket-board-client-reply-unassigned).
    const allInApp = await scoped.table('internal_notifications');
    expect(allInApp.filter((r: any) => r.user_id === users.ticketTeam1)).toHaveLength(1);
    expect(allInApp.filter((r: any) => r.user_id === users.ticketTeam2)).toHaveLength(1);
    expect(allInApp.find((r: any) => r.user_id === users.ticketTeam1)?.template_name).toBe(COMMENT_TEMPLATE);
    expect(allInApp.find((r: any) => r.user_id === users.ticketTeam2)?.template_name).toBe(COMMENT_TEMPLATE);

    const ruleOnlyInApp = allInApp.filter((r: any) => r.user_id === users.ruleOnlyTech);
    expect(ruleOnlyInApp).toHaveLength(1);
    expect(ruleOnlyInApp[0].template_name).toBe(RULE_TEMPLATE);

    // Email: ticketTeam1 & ticketTeam2 get exactly 1 email (ticket-comment-added),
    // ruleOnlyTech and DL_ADDRESS get exactly 1 email (ticket-board-client-reply-unassigned).
    expect(sent.filter((e) => e.to === 'tt1@msp.example')).toHaveLength(1);
    expect(sent.filter((e) => e.to === 'tt2@msp.example')).toHaveLength(1);
    expect(sent.find((e) => e.to === 'tt1@msp.example')?.template).toBe(COMMENT_TEMPLATE);
    expect(sent.find((e) => e.to === 'tt2@msp.example')?.template).toBe(COMMENT_TEMPLATE);

    expect(sent.filter((e) => e.to === 'rule-only@msp.example')).toHaveLength(1);
    expect(sent.find((e) => e.to === 'rule-only@msp.example')?.template).toBe(RULE_TEMPLATE);
    expect(sent.filter((e) => e.to === DL_ADDRESS)).toHaveLength(1);
    expect(sent.find((e) => e.to === DL_ADDRESS)?.template).toBe(RULE_TEMPLATE);
  });
});
