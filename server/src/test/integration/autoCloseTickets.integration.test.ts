import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

const dbRef = vi.hoisted(() => ({
  knex: null as Knex | null,
  tenant: '',
}));

const userRef = vi.hoisted(() => ({
  user: null as any,
}));

const hasPermissionMock = vi.hoisted(() => vi.fn(async () => true));
const publishEventMock = vi.hoisted(() => vi.fn(async () => undefined));
const publishWorkflowEventMock = vi.hoisted(() => vi.fn(async () => undefined));
const sendNotificationMock = vi.hoisted(() => vi.fn(async () => ({ status: 'sent' })));

// The auto-close handler no longer sends the warning email itself — it emits a
// TICKET_AUTO_CLOSE_WARNING event and the server-side subscriber resolves the
// contact and sends. Capture the subscriber's handler so the mocked publisher
// can deliver events to it synchronously (no Redis in this test).
const busHandlersRef = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown) => Promise<void>>(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
}));

// The job handler resolves its connection through the server-local db module.
vi.mock('server/src/lib/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) =>
    action(userRef.user, { tenant: dbRef.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) =>
    action(userRef.user, { tenant: dbRef.tenant }, ...args),
  hasPermission: hasPermissionMock,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hasPermissionMock,
}));

vi.mock('@alga-psa/auth/actions', () => ({
  getTicketAttributes: vi.fn(async () => ({})),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: publishEventMock,
  publishWorkflowEvent: publishWorkflowEventMock,
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/event-bus', () => ({
  getEventBus: vi.fn(() => ({ publish: vi.fn() })),
  ServerEventPublisher: class {},
}));

// The warning subscriber registers itself on the server-local event bus.
vi.mock('@/lib/eventBus', () => ({
  getEventBus: () => ({
    subscribe: async (eventType: string, handler: (event: unknown) => Promise<void>) => {
      busHandlersRef.handlers.set(eventType, handler);
    },
    unsubscribe: async () => undefined,
    publish: vi.fn(),
  }),
}));

vi.mock('@alga-psa/analytics', () => ({
  captureAnalytics: vi.fn(),
  ServerAnalyticsTracker: class {},
  analytics: { capture: vi.fn() },
}));

vi.mock('@alga-psa/notifications', () => ({
  getEmailNotificationService: () => ({ sendNotification: sendNotificationMock }),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('../../../../packages/tickets/src/lib/liveUpdates', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishTicketUpdate: vi.fn(),
}));

import { autoCloseTicketsHandler } from '@alga-psa/jobs/handlers/autoCloseTicketsHandler';
import { tenantDb } from '@alga-psa/db';
import {
  createCloseRulesFixture,
  createSecondaryTenant,
  insertTicket,
  setBoardCloseRules,
  type CloseRulesFixture,
} from './helpers/closeRulesFixture';

const HOOK_TIMEOUT = 240_000;
const DAY_MS = 24 * 60 * 60 * 1000;

let db: Knex;
let fixture: CloseRulesFixture;

function scopedDbFor(tenantId: string) {
  return tenantDb(db, tenantId);
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

async function insertAutoCloseRule(
  targetFixture: CloseRulesFixture,
  overrides: Partial<Record<string, unknown>> = {}
): Promise<string> {
  const ruleId = uuidv4();
  await scopedDbFor(targetFixture.tenantId).table('board_auto_close_rules').insert({
    tenant: targetFixture.tenantId,
    rule_id: ruleId,
    board_id: targetFixture.boardId,
    trigger_status_id: targetFixture.waitingStatusId,
    inactivity_days: 5,
    warning_days_before: null,
    close_to_status_id: targetFixture.closedStatusId,
    is_enabled: true,
    ...overrides,
  });
  return ruleId;
}

async function insertStaleTicket(
  targetFixture: CloseRulesFixture,
  idleDays: number,
  overrides: Partial<Record<string, unknown>> = {}
): Promise<string> {
  return insertTicket(db, targetFixture, {
    status_id: targetFixture.waitingStatusId,
    entered_at: daysAgo(idleDays),
    updated_at: daysAgo(idleDays),
    ...overrides,
  });
}

function getState(targetFixture: CloseRulesFixture, ticketId: string) {
  return scopedDbFor(targetFixture.tenantId).table('ticket_auto_close_state')
    .where({ ticket_id: ticketId })
    .first();
}

describe('auto-close engine', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    dbRef.knex = db;

    const seededUser = await tenantDb(db, '__test_discovery__')
      .unscoped('users', 'test discovery of seeded internal user for auto-close integration')
      .where({ user_type: 'internal' })
      .first();
    expect(seededUser).toBeTruthy();
    dbRef.tenant = seededUser.tenant;
    userRef.user = {
      user_id: seededUser.user_id,
      user_type: 'internal',
      first_name: seededUser.first_name ?? 'Test',
      last_name: seededUser.last_name ?? 'User',
      username: seededUser.username,
    };

    fixture = await createCloseRulesFixture(db, seededUser.tenant, seededUser.user_id);

    // Run the real server-side warning subscriber against the mocked bus so the
    // handler's TICKET_AUTO_CLOSE_WARNING event still produces the actual email
    // send (through the mocked notification service).
    const { registerTicketAutoCloseWarningSubscriber } = await import(
      '@/lib/eventBus/subscribers/ticketAutoCloseWarningSubscriber'
    );
    await registerTicketAutoCloseWarningSubscriber();
    publishEventMock.mockImplementation(async (params: any) => {
      const handler = busHandlersRef.handlers.get(params?.eventType);
      if (handler) {
        await handler({ id: uuidv4(), timestamp: new Date().toISOString(), ...params });
      }
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  beforeEach(async () => {
    sendNotificationMock.mockClear();
    publishWorkflowEventMock.mockClear();
    const scopedDb = scopedDbFor(fixture.tenantId);
    // Each test installs its own rules/tickets on the shared board.
    await scopedDb.table('ticket_auto_close_state').del();
    // Park tickets left in the trigger status by earlier tests (suite order is
    // shuffled) so each test's match set is exactly its own.
    await scopedDb.table('tickets')
      .where({ board_id: fixture.boardId, status_id: fixture.waitingStatusId })
      .update({ status_id: fixture.openStatusId });
    await scopedDb.table('board_auto_close_rules').where({ board_id: fixture.boardId }).del();
    await scopedDb.table('board_close_rules').where({ board_id: fixture.boardId }).del();
  });

  it('T030: the scan tracks, recomputes, and clears pending closes from current state', async () => {
    const ruleId = await insertAutoCloseRule(fixture);
    const ticketId = await insertStaleTicket(fixture, 3); // idle 3d of 5d

    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });

    let state = await getState(fixture, ticketId);
    expect(state).toBeTruthy();
    expect(state.rule_id).toBe(ruleId);
    const initialScheduled = new Date(state.scheduled_close_at).getTime();
    expect(initialScheduled).toBeGreaterThan(Date.now());
    expect(initialScheduled).toBeLessThan(Date.now() + 3 * DAY_MS);

    // The record of an email round to the contact group is not activity
    await scopedDbFor(fixture.tenantId).table('ticket_audit_logs').insert({
      tenant: fixture.tenantId,
      ticket_id: ticketId,
      event_type: 'TICKET_CONTACT_GROUP_NOTIFIED',
      entity_type: 'ticket',
      actor_type: 'system',
      source: 'system',
      occurred_at: db.fn.now(),
      changes: '{}',
      details: '{}',
    });
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    expect(new Date((await getState(fixture, ticketId)).scheduled_close_at).getTime()).toBe(initialScheduled);

    // New activity (a fresh audit row) pushes the schedule back
    await scopedDbFor(fixture.tenantId).table('ticket_audit_logs').insert({
      tenant: fixture.tenantId,
      ticket_id: ticketId,
      event_type: 'TICKET_COMMENT_ADDED',
      entity_type: 'comment',
      actor_type: 'contact',
      source: 'client_portal',
      occurred_at: db.fn.now(),
      changes: '{}',
      details: '{}',
    });
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    state = await getState(fixture, ticketId);
    expect(new Date(state.scheduled_close_at).getTime()).toBeGreaterThan(initialScheduled);

    // Moving out of the trigger status clears the pending close
    await scopedDbFor(fixture.tenantId).table('tickets')
      .where({ ticket_id: ticketId })
      .update({ status_id: fixture.openStatusId });
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    expect(await getState(fixture, ticketId)).toBeUndefined();

    // Back in the trigger status but with the rule disabled: still clear
    await scopedDbFor(fixture.tenantId).table('tickets')
      .where({ ticket_id: ticketId })
      .update({ status_id: fixture.waitingStatusId });
    await scopedDbFor(fixture.tenantId).table('board_auto_close_rules')
      .where({ rule_id: ruleId })
      .update({ is_enabled: false });
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    expect(await getState(fixture, ticketId)).toBeUndefined();
  });

  it('T030c: watcher events do not push the close back; a description edit does', async () => {
    await insertAutoCloseRule(fixture);
    const ticketId = await insertStaleTicket(fixture, 3); // idle 3d of 5d
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    const initial = new Date((await getState(fixture, ticketId)).scheduled_close_at).getTime();

    const audit = (eventType: string, changes: Record<string, unknown> = {}) =>
      scopedDbFor(fixture.tenantId).table('ticket_audit_logs').insert({
        tenant: fixture.tenantId,
        ticket_id: ticketId,
        event_type: eventType,
        entity_type: 'ticket',
        actor_type: 'user',
        source: 'ui',
        occurred_at: db.fn.now(),
        changes: JSON.stringify(changes),
        details: '{}',
      });

    for (const eventType of ['TICKET_WATCHER_ADDED', 'TICKET_WATCHER_PAUSED', 'TICKET_WATCHER_RESUMED', 'TICKET_WATCHER_REMOVED']) {
      await audit(eventType);
    }
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    expect(new Date((await getState(fixture, ticketId)).scheduled_close_at).getTime()).toBe(initial);

    await audit('TICKET_UPDATED', { description: { old: null, new: null, redacted: true } });
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    expect(new Date((await getState(fixture, ticketId)).scheduled_close_at).getTime()).toBeGreaterThan(initial);
  });

  describe('automated timeline entries are not inactivity-clock activity', () => {
    type Row = { actor: string; source: string; details?: Record<string, unknown> };
    const writeRow = (ticketId: string, row: Row) =>
      scopedDbFor(fixture.tenantId).table('ticket_audit_logs').insert({
        tenant: fixture.tenantId,
        ticket_id: ticketId,
        event_type: 'TICKET_UPDATED',
        entity_type: 'ticket',
        actor_type: row.actor,
        source: row.source,
        occurred_at: db.fn.now(),
        changes: JSON.stringify({ description: { old: null, new: null, redacted: true } }),
        details: JSON.stringify(row.details ?? {}),
      });
    const scheduledAt = async (ticketId: string) =>
      new Date((await getState(fixture, ticketId)).scheduled_close_at).getTime();

    const automated: Array<[string, Row]> = [
      ['system actor', { actor: 'system', source: 'system' }],
      ['workflow actor', { actor: 'workflow', source: 'workflow' }],
      ['workflow source', { actor: 'user', source: 'workflow' }],
      ['inbound webhook', { actor: 'api', source: 'api', details: { inbound_webhook_slug: 'crm' } }],
      ['bundle propagation', { actor: 'user', source: 'ui', details: { bundle_propagation: true } }],
      ['time-entry auto-assign', { actor: 'user', source: 'ui', details: { trigger: 'time_entry_auto_assign' } }],
    ];
    const human: Array<[string, Row]> = [
      ['UI edit by a person', { actor: 'user', source: 'ui' }],
      ['REST edit by a person', { actor: 'api', source: 'api' }],
      ['other trigger tag', { actor: 'user', source: 'ui', details: { trigger: 'something_else' } }],
    ];

    it.each(automated)('%s does not move scheduled_close_at', async (_name, row) => {
      await insertAutoCloseRule(fixture);
      const ticketId = await insertStaleTicket(fixture, 3);
      await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
      const initial = await scheduledAt(ticketId);
      await writeRow(ticketId, row);
      await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
      expect(await scheduledAt(ticketId)).toBe(initial);
    });

    it.each(human)('%s still pushes the clock back', async (_name, row) => {
      await insertAutoCloseRule(fixture);
      const ticketId = await insertStaleTicket(fixture, 3);
      await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
      const initial = await scheduledAt(ticketId);
      await writeRow(ticketId, row);
      await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
      expect(await scheduledAt(ticketId)).toBeGreaterThan(initial);
    });

    it.each(automated)('a due close still happens after a %s row', async (_name, row) => {
      await insertAutoCloseRule(fixture);
      const ticketId = await insertStaleTicket(fixture, 10);
      await writeRow(ticketId, row);
      await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
      const ticket = await scopedDbFor(fixture.tenantId).table('tickets').where({ ticket_id: ticketId }).first();
      expect(ticket.is_closed).toBe(true);
    });

    it('the in-transaction recheck ignores an automated row written after the scan, but a person row cancels', async () => {
      const ruleId = await insertAutoCloseRule(fixture);
      const autoTicket = await insertStaleTicket(fixture, 10);
      const personTicket = await insertStaleTicket(fixture, 10);
      // Snapshot rows claiming both are overdue, then fresh activity lands.
      for (const id of [autoTicket, personTicket]) {
        await scopedDbFor(fixture.tenantId).table('ticket_auto_close_state').insert({
          tenant: fixture.tenantId, ticket_id: id, rule_id: ruleId, scheduled_close_at: daysAgo(1),
        });
      }
      await writeRow(autoTicket, { actor: 'api', source: 'api', details: { inbound_webhook_slug: 'crm' } });
      await writeRow(personTicket, { actor: 'api', source: 'api' });
      await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
      const tickets = scopedDbFor(fixture.tenantId).table('tickets');
      expect((await tickets.where({ ticket_id: autoTicket }).first()).is_closed).toBe(true);
      expect((await scopedDbFor(fixture.tenantId).table('tickets').where({ ticket_id: personTicket }).first()).is_closed).toBe(false);
    });
  });

  it('T031: the warning sends once inside the window with audit and stamp', async () => {
    await insertAutoCloseRule(fixture, { warning_days_before: 2 });
    const warnTicket = await insertStaleTicket(fixture, 4); // closes in ~1d → inside 2d warning window
    const earlyTicket = await insertStaleTicket(fixture, 1); // closes in ~4d → outside window

    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });

    expect(sendNotificationMock).toHaveBeenCalledTimes(1);
    const sendArgs = sendNotificationMock.mock.calls[0][0];
    expect(sendArgs.templateName).toBe('ticket-auto-close-warning');
    expect(sendArgs.emailAddress).toContain('@example.com');
    expect(sendArgs.data.ticket.scheduledCloseDate).toBeTruthy();

    const warnState = await getState(fixture, warnTicket);
    expect(warnState.warning_sent_at).not.toBeNull();
    const earlyState = await getState(fixture, earlyTicket);
    expect(earlyState.warning_sent_at).toBeNull();

    const audit = await scopedDbFor(fixture.tenantId).table('ticket_audit_logs')
      .where({ ticket_id: warnTicket, event_type: 'TICKET_AUTO_CLOSE_WARNING_SENT' })
      .first();
    expect(audit).toBeTruthy();

    // Second run: not resent
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    expect(sendNotificationMock).toHaveBeenCalledTimes(1);
  });

  it('T031c: the contact group is warned with the requester, and a silent rule warns neither', async () => {
    const scopedDb = scopedDbFor(fixture.tenantId);
    const [group_id, contact_name_id] = [uuidv4(), uuidv4()];
    await scopedDb.table('contacts').insert({
      tenant: fixture.tenantId, contact_name_id, client_id: fixture.clientId, full_name: 'Group member', email: 'group.member@example.com',
    });
    await scopedDb.table('client_portal_visibility_groups').insert({
      tenant: fixture.tenantId, group_id, client_id: fixture.clientId, name: 'Approvers', limits_portal_visibility: false,
    });
    await setContactGroups(db, fixture.tenantId, contact_name_id, group_id);
    const rounds = (ticketId: string) => scopedDb.table('ticket_audit_logs')
      .where({ ticket_id: ticketId, event_type: 'TICKET_CONTACT_GROUP_NOTIFIED' });

    const ruleId = await insertAutoCloseRule(fixture, { warning_days_before: 2, suppress_contact_notifications: true });
    const silent = await insertStaleTicket(fixture, 4, { contact_group_id: group_id });
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    expect((await getState(fixture, silent)).warning_sent_at).not.toBeNull();
    expect(sendNotificationMock).not.toHaveBeenCalled();
    expect(await rounds(silent)).toEqual([]);

    await scopedDb.table('board_auto_close_rules').where({ rule_id: ruleId }).update({ suppress_contact_notifications: false });
    const warned = await insertStaleTicket(fixture, 4, { contact_group_id: group_id });
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    expect(sendNotificationMock.mock.calls.map(([args]: any[]) => args.emailAddress))
      .toEqual([expect.stringContaining('close-rules-'), 'group.member@example.com']);
    expect(await rounds(warned)).toHaveLength(1);
  });

  it('T031b: no warning configured means no send', async () => {
    await insertAutoCloseRule(fixture, { warning_days_before: null });
    await insertStaleTicket(fixture, 4);

    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    expect(sendNotificationMock).not.toHaveBeenCalled();
  });

  it('T032+T034: a due ticket closes through the normal path with system attribution and gated bypass audit', async () => {
    await insertAutoCloseRule(fixture);
    // Board has gates the abandoned ticket can't satisfy — the engine bypasses them.
    await setBoardCloseRules(db, fixture, { require_time_entry: true });
    // Last edited by a human: the system close must clear, not keep, that name.
    const ticketId = await insertStaleTicket(fixture, 10, { updated_by: fixture.userId }); // due

    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });

    const ticket = await scopedDbFor(fixture.tenantId).table('tickets').where({ ticket_id: ticketId }).first();
    expect(ticket.status_id).toBe(fixture.closedStatusId);
    expect(ticket.updated_by).toBeNull();
    expect(ticket.is_closed).toBe(true);
    expect(ticket.closed_at).not.toBeNull();
    expect(ticket.closed_by).toBeNull();

    // TicketModel maps the system author onto the 'internal' enum value; the
    // auto-close provenance lives in the comment metadata.
    const comment = await scopedDbFor(fixture.tenantId).table('comments')
      .where({ ticket_id: ticketId })
      .whereRaw("metadata->>'source' = 'auto_close'")
      .first();
    expect(comment).toBeTruthy();
    expect(comment.note).toContain('Closed automatically after 5 days of inactivity');
    expect(comment.metadata.closes_ticket).toBe(true);

    const closedEvents = publishWorkflowEventMock.mock.calls.filter(
      ([params]: any[]) => params.eventType === 'TICKET_CLOSED'
    );
    expect(closedEvents.length).toBe(1);
    expect(closedEvents[0][0].ctx.actor.actorType).toBe('SYSTEM');
    expect(closedEvents[0][0].payload.closedByUserId).toBeUndefined();
    // The close email is the only message that note gets, so the event names it: its files and
    // images travel with this close, and no earlier resolution's do.
    expect(closedEvents[0][0].payload.closingCommentIds).toEqual([comment.comment_id]);

    const bypassAudit = await scopedDbFor(fixture.tenantId).table('ticket_audit_logs')
      .where({ ticket_id: ticketId, event_type: 'TICKET_CLOSE_RULES_BYPASSED' })
      .first();
    expect(bypassAudit).toBeTruthy();
    expect(bypassAudit.details.bypass_source).toBe('auto_close');

    const closedAudit = await scopedDbFor(fixture.tenantId).table('ticket_audit_logs')
      .where({ ticket_id: ticketId, event_type: 'TICKET_CLOSED' })
      .first();
    expect(closedAudit.actor_type).toBe('system');
    expect(closedAudit.source).toBe('system');

    expect(await getState(fixture, ticketId)).toBeUndefined();
  });

  it('T033: activity racing the scan prevents the close, and re-runs are idempotent', async () => {
    const ruleId = await insertAutoCloseRule(fixture);
    const ticketId = await insertStaleTicket(fixture, 1); // NOT actually due

    // Simulate a stale snapshot: a state row that claims the close is overdue
    // even though the ticket has fresh activity.
    await scopedDbFor(fixture.tenantId).table('ticket_auto_close_state').insert({
      tenant: fixture.tenantId,
      ticket_id: ticketId,
      rule_id: ruleId,
      scheduled_close_at: daysAgo(1),
    });

    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });

    const ticket = await scopedDbFor(fixture.tenantId).table('tickets').where({ ticket_id: ticketId }).first();
    expect(ticket.is_closed).toBe(false);
    const state = await getState(fixture, ticketId);
    expect(new Date(state.scheduled_close_at).getTime()).toBeGreaterThan(Date.now());

    // Idempotency after a real close: run the sweep twice, one close only.
    const dueTicket = await insertStaleTicket(fixture, 10);
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });
    const comments = await scopedDbFor(fixture.tenantId).table('comments')
      .where({ ticket_id: dueTicket })
      .whereRaw("metadata->>'source' = 'auto_close'")
      .select('comment_id');
    expect(comments.length).toBe(1);
  });

  it('T035: one failing ticket never stalls the sweep', async () => {
    // Board A: rule whose target status gets corrupted (no longer closed)
    const boardA = await createCloseRulesFixture(db, fixture.tenantId, fixture.userId);
    await insertAutoCloseRule(boardA);
    const failingTicket = await insertStaleTicket(boardA, 10);
    await scopedDbFor(boardA.tenantId).table('statuses')
      .where({ status_id: boardA.closedStatusId })
      .update({ is_closed: false });

    // Board B: healthy rule
    const boardB = await createCloseRulesFixture(db, fixture.tenantId, fixture.userId);
    await insertAutoCloseRule(boardB);
    const healthyTicket = await insertStaleTicket(boardB, 10);

    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });

    const failing = await scopedDbFor(boardA.tenantId).table('tickets').where({ ticket_id: failingTicket }).first();
    expect(failing.is_closed).toBe(false);

    const healthy = await scopedDbFor(boardB.tenantId).table('tickets').where({ ticket_id: healthyTicket }).first();
    expect(healthy.is_closed).toBe(true);
  });

  it('T037: the scan is strictly tenant-scoped', async () => {
    const secondary = await createSecondaryTenant(db);
    const secondaryFixture = await createCloseRulesFixture(db, secondary.tenantId, secondary.userId);

    // Rule only in the PRIMARY tenant; stale tickets in both.
    await insertAutoCloseRule(fixture);
    const primaryTicket = await insertStaleTicket(fixture, 10);
    const secondaryTicket = await insertStaleTicket(secondaryFixture, 10);

    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });

    const primary = await scopedDbFor(fixture.tenantId).table('tickets').where({ ticket_id: primaryTicket }).first();
    expect(primary.is_closed).toBe(true);

    const other = await scopedDbFor(secondary.tenantId).table('tickets').where({ ticket_id: secondaryTicket }).first();
    expect(other.is_closed).toBe(false);
    expect(await scopedDbFor(secondary.tenantId).table('ticket_auto_close_state').first()).toBeUndefined();

    // Running for the secondary tenant (no rules) changes nothing.
    await autoCloseTicketsHandler({ tenantId: secondary.tenantId });
    const otherAfter = await scopedDbFor(secondary.tenantId).table('tickets').where({ ticket_id: secondaryTicket }).first();
    expect(otherAfter.is_closed).toBe(false);
  });

  it('T038: auto-close propagates a sync master close to open children via the ledger', async () => {
    await insertAutoCloseRule(fixture);
    const scopedDb = scopedDbFor(fixture.tenantId);

    // Master is due: trigger status, idle well past the rule deadline.
    const masterId = await insertStaleTicket(fixture, 10);

    // One open child (propagated close) and one child closed independently
    // before this sweep (must be left untouched).
    const openChildId = await insertTicket(db, fixture, { status_id: fixture.openStatusId });
    const closedChildId = await insertTicket(db, fixture, { status_id: fixture.closedStatusId });
    await scopedDb.table('tickets')
      .where({ ticket_id: closedChildId })
      .update({ is_closed: true, closed_at: db.fn.now(), closed_by: null });
    const closedChildBefore = await scopedDb.table('tickets').where({ ticket_id: closedChildId }).first();

    await scopedDb.table('tickets')
      .whereIn('ticket_id', [openChildId, closedChildId])
      .update({ master_ticket_id: masterId });

    await scopedDb.table('ticket_bundle_settings').insert({
      tenant: fixture.tenantId,
      master_ticket_id: masterId,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });

    await autoCloseTicketsHandler({ tenantId: fixture.tenantId });

    const master = await scopedDb.table('tickets').where({ ticket_id: masterId }).first();
    expect(master.status_id).toBe(fixture.closedStatusId);
    expect(master.is_closed).toBe(true);
    expect(master.closed_by).toBeNull();

    const openChild = await scopedDb.table('tickets').where({ ticket_id: openChildId }).first();
    expect(openChild.status_id).toBe(fixture.closedStatusId);
    expect(openChild.is_closed).toBe(true);
    expect(openChild.closed_by).toBeNull();

    const closedChildAfter = await scopedDb.table('tickets').where({ ticket_id: closedChildId }).first();
    expect(closedChildAfter.status_id).toBe(fixture.closedStatusId);
    expect(closedChildAfter.closed_at).toEqual(closedChildBefore.closed_at);
    expect(closedChildAfter.closed_by).toEqual(closedChildBefore.closed_by);

    const activeRows = await scopedDb.table('ticket_bundle_status_propagations')
      .where({ master_ticket_id: masterId })
      .whereNull('reverted_at');
    expect(activeRows.length).toBe(1);
    expect(activeRows[0].child_ticket_id).toBe(openChildId);
    expect(activeRows[0].action).toBe('close');
    expect(activeRows[0].propagated_by).toBeNull();

    const audit = await scopedDb.table('ticket_audit_logs')
      .where({ ticket_id: masterId, event_type: 'TICKET_BUNDLE_STATUS_PROPAGATED' })
      .first();
    expect(audit).toBeTruthy();
    expect(audit.actor_type).toBe('system');
    expect(audit.source).toBe('system');
    expect(audit.details.propagated).toBe(true);

    // State cleared inside the closing transaction: the sweep does not retry.
    expect(await getState(fixture, masterId)).toBeUndefined();
  });
});
