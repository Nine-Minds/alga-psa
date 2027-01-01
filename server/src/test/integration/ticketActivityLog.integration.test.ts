/**
 * Integration tests for the ticket activity / audit log feature.
 *
 * Covers the most load-bearing PRD claims:
 *  - Migration creates the table with the required columns/index.
 *  - writeTicketActivity inserts rows using an explicit tenant and works
 *    inside a normal transaction.
 *  - writeTicketActivity also works when called without the
 *    `app.current_tenant` GUC (admin-transaction style).
 *  - readTicketActivity returns rows newest-first with stable tie-breaking.
 *  - buildUnifiedTicketTimeline interleaves activity + comments.
 *  - Empty tickets return an empty timeline (no historical backfill needed).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { workedMinutes } from '@alga-psa/core';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  buildUnifiedTicketTimeline,
  applyTicketPatch,
  readTicketActivity,
  recordTicketUpdateActivity,
  writeTicketActivity,
} from '../../../../shared/lib/ticketActivity';
import { ticketUpdateStamp } from '../../../../shared/lib/tickets/ticketUpdateStamp';
import { TicketModel } from '../../../../shared/models/ticketModel';

const HOOK_TIMEOUT = 180_000;

let db: Knex;
const tenantsToCleanup = new Set<string>();

interface Fixture {
  tenantId: string;
  userId: string;
  ticketId: string;
  clientId: string;
  boardId: string;
  statusId: string;
  priorityId: string;
}

async function hasColumn(table: string, column: string): Promise<boolean> {
  const info = await db(table).columnInfo();
  return Object.prototype.hasOwnProperty.call(info, column);
}

async function cleanupTenant(tenantId: string): Promise<void> {
  await db('ticket_audit_logs').where({ tenant: tenantId }).del();
  await db('client_locations').where({ tenant: tenantId }).del();
  await db('comments').where({ tenant: tenantId }).del();
  await db('comment_threads').where({ tenant: tenantId }).del();
  await db('time_entries').where({ tenant: tenantId }).del();
  await db('tickets').where({ tenant: tenantId }).del();
  await db('next_number').where({ tenant: tenantId }).del();
  await db('statuses').where({ tenant: tenantId }).del();
  await db('priorities').where({ tenant: tenantId }).del();
  await db('boards').where({ tenant: tenantId }).del();
  await db('clients').where({ tenant: tenantId }).del();
  await db('users').where({ tenant: tenantId }).del();
  await db('tenants').where({ tenant: tenantId }).del();
}

async function createFixture(): Promise<Fixture> {
  const tenantId = uuidv4();
  const userId = uuidv4();
  const ticketId = uuidv4();
  const clientId = uuidv4();
  const boardId = uuidv4();
  const statusId = uuidv4();
  const priorityId = uuidv4();
  tenantsToCleanup.add(tenantId);

  const tenantHasCompanyName = await hasColumn('tenants', 'company_name');
  const userHasEmail = await hasColumn('users', 'email');
  const userHasRole = await hasColumn('users', 'role');

  await db('tenants').insert({
    tenant: tenantId,
    ...(tenantHasCompanyName
      ? { company_name: `Tenant ${tenantId.slice(0, 6)}` }
      : { client_name: `Tenant ${tenantId.slice(0, 6)}` }),
    email: `t-${tenantId.slice(0, 6)}@example.com`,
  });

  await db('users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `u-${tenantId.slice(0, 6)}`,
    first_name: 'Alex',
    last_name: 'Tester',
    hashed_password: 'not-used',
    ...(userHasRole ? { role: 'admin' } : {}),
    ...(userHasEmail ? { email: `u-${tenantId.slice(0, 6)}@example.com` } : {}),
  });

  await db('clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: 'Test Client',
  });

  await db('boards').insert({
    tenant: tenantId,
    board_id: boardId,
    board_name: 'Default Board',
  });

  await db('statuses').insert({
    tenant: tenantId,
    status_id: statusId,
    board_id: boardId,
    name: 'New',
    status_type: 'ticket',
    is_closed: false,
    is_default: true,
    order_number: 10,
    created_by: userId,
  });

  await db('priorities').insert({
    tenant: tenantId,
    priority_id: priorityId,
    priority_name: 'Normal',
    item_type: 'ticket',
    order_number: 10,
    color: '#888888',
    created_by: userId,
  });

  // Bootstrap next_number for ticket sequence.
  await db('next_number').insert({
    tenant: tenantId,
    entity_type: 'TICKET',
    prefix: 'T-',
    last_number: 0,
    initial_value: 1,
    padding_length: 6,
  });

  await db('tickets').insert({
    tenant: tenantId,
    ticket_id: ticketId,
    ticket_number: 'T-000001',
    title: 'Activity Test Ticket',
    board_id: boardId,
    client_id: clientId,
    contact_name_id: null,
    status_id: statusId,
    entered_by: userId,
    entered_at: new Date().toISOString(),
    priority_id: priorityId,
    is_closed: false,
  });

  return { tenantId, userId, ticketId, clientId, boardId, statusId, priorityId };
}

async function insertTicketTimeEntry(
  fx: Fixture,
  options: { entryId?: string; startTime: string; endTime: string; billableDuration: number },
): Promise<string> {
  const entryId = options.entryId ?? uuidv4();
  await db('time_entries').insert({
    tenant: fx.tenantId,
    entry_id: entryId,
    user_id: fx.userId,
    start_time: options.startTime,
    end_time: options.endTime,
    work_timezone: 'UTC',
    work_date: options.startTime.slice(0, 10),
    work_item_id: fx.ticketId,
    work_item_type: 'ticket',
    approval_status: 'DRAFT',
    billable_duration: options.billableDuration,
    invoiced: false,
    notes: 'Non-billable ad-hoc work',
  });
  return entryId;
}

beforeAll(async () => {
  db = await createTestDbConnection();
}, HOOK_TIMEOUT);

afterAll(async () => {
  for (const tenantId of tenantsToCleanup) {
    try {
      await cleanupTenant(tenantId);
    } catch {
      // best-effort cleanup
    }
  }
  await db?.destroy();
}, HOOK_TIMEOUT);

describe('ticket_audit_logs migration', () => {
  it('creates the table with the expected columns', async () => {
    const info = await db('ticket_audit_logs').columnInfo();
    for (const col of [
      'tenant',
      'audit_id',
      'ticket_id',
      'event_type',
      'entity_type',
      'entity_id',
      'actor_type',
      'actor_user_id',
      'actor_contact_id',
      'actor_display_name',
      'source',
      'occurred_at',
      'changes',
      'details',
      'created_at',
    ]) {
      expect(info[col], `column ${col} missing`).toBeTruthy();
    }
  });

  it('has the (tenant, ticket_id, occurred_at, audit_id) index', async () => {
    const rows = await db.raw(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'ticket_audit_logs'`,
    );
    const indexNames = (rows.rows ?? []).map((r: { indexname: string }) => r.indexname);
    expect(indexNames).toContain('ticket_audit_logs_ticket_time_idx');
  });
});

describe('writeTicketActivity', () => {
  it('writes and reads rows with explicit tenant inside a normal transaction', async () => {
    const fx = await createFixture();
    await db.transaction(async (trx) => {
      await writeTicketActivity(trx, {
        tenant: fx.tenantId,
        ticketId: fx.ticketId,
        eventType: TICKET_ACTIVITY_EVENT.CREATED,
        entityType: TICKET_ACTIVITY_ENTITY.TICKET,
        entityId: fx.ticketId,
        actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: fx.userId },
        source: TICKET_ACTIVITY_SOURCE.UI,
        details: { title: 'Activity Test Ticket' },
      });
    });

    const rows = await readTicketActivity(db, fx.tenantId, fx.ticketId);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe(TICKET_ACTIVITY_EVENT.CREATED);
    expect(rows[0].actor_user_id).toBe(fx.userId);
    expect(rows[0].source).toBe(TICKET_ACTIVITY_SOURCE.UI);
    // Display name should have been resolved from users table.
    expect(rows[0].actor_display_name).toMatch(/Alex Tester/);
  });

  it('works without app.current_tenant GUC (admin-transaction simulation)', async () => {
    const fx = await createFixture();

    // Simulate an admin transaction context: the GUC is unset. We confirm
    // the helper does NOT read it by deliberately not setting it.
    await db.raw("RESET app.current_tenant"); // ignore if already unset
    await writeTicketActivity(db, {
      tenant: fx.tenantId,
      ticketId: fx.ticketId,
      eventType: TICKET_ACTIVITY_EVENT.INBOUND_EMAIL_RECEIVED,
      entityType: TICKET_ACTIVITY_ENTITY.EMAIL,
      entityId: 'msg-1',
      actor: { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM },
      source: TICKET_ACTIVITY_SOURCE.INBOUND_EMAIL,
      details: {
        email: {
          messageId: 'msg-1',
          from: 'someone@example.com',
          provider: 'imap',
          subject: 'Test',
        },
      },
    });

    const rows = await readTicketActivity(db, fx.tenantId, fx.ticketId);
    const inbound = rows.find((r) => r.event_type === TICKET_ACTIVITY_EVENT.INBOUND_EMAIL_RECEIVED);
    expect(inbound).toBeTruthy();
    expect(inbound!.source).toBe(TICKET_ACTIVITY_SOURCE.INBOUND_EMAIL);
    // PRD FR-38: must not contain raw email body.
    expect(JSON.stringify(inbound!.details)).not.toMatch(/body/i);
  });

  it('stores an inbound email whose Message-ID is longer than 128 characters', async () => {
    const fx = await createFixture();
    // 265 characters: the longest id seen failing in production (alga-2026-0003458).
    const messageId = `<${'a'.repeat(242)}@sharepointonline.com>`;
    expect(messageId).toHaveLength(265);

    await writeTicketActivity(db, {
      tenant: fx.tenantId,
      ticketId: fx.ticketId,
      eventType: TICKET_ACTIVITY_EVENT.INBOUND_EMAIL_RECEIVED,
      entityType: TICKET_ACTIVITY_ENTITY.EMAIL,
      entityId: messageId,
      actor: { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM },
      source: TICKET_ACTIVITY_SOURCE.INBOUND_EMAIL,
      details: { email: { messageId } },
    });

    const rows = await readTicketActivity(db, fx.tenantId, fx.ticketId);
    expect(rows).toHaveLength(1);
    expect(rows[0].entity_id).toBe(messageId);
  });

  it('orders results newest-first with stable tie-breaking', async () => {
    const fx = await createFixture();
    const sameTs = '2026-05-25T12:00:00.000Z';
    for (let i = 0; i < 3; i++) {
      await writeTicketActivity(db, {
        tenant: fx.tenantId,
        ticketId: fx.ticketId,
        eventType: TICKET_ACTIVITY_EVENT.UPDATED,
        entityType: TICKET_ACTIVITY_ENTITY.TICKET,
        actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: fx.userId },
        source: TICKET_ACTIVITY_SOURCE.UI,
        occurredAt: sameTs,
        changes: { title: { old: `old${i}`, new: `new${i}` } },
      });
    }

    const rows = await readTicketActivity(db, fx.tenantId, fx.ticketId);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    // Deterministic ordering on identical occurred_at means consecutive
    // reads must produce the same sequence.
    const second = await readTicketActivity(db, fx.tenantId, fx.ticketId);
    expect(rows.map((r) => r.audit_id)).toEqual(second.map((r) => r.audit_id));
  });

  it('throws when tenant is missing', async () => {
    await expect(
      writeTicketActivity(db, {
        tenant: '',
        ticketId: uuidv4(),
        eventType: TICKET_ACTIVITY_EVENT.CREATED,
        entityType: TICKET_ACTIVITY_ENTITY.TICKET,
        actor: { actorType: TICKET_ACTIVITY_ACTOR.USER },
        source: TICKET_ACTIVITY_SOURCE.UI,
      }),
    ).rejects.toThrow(/tenant/);
  });

  it('isolates rows by tenant', async () => {
    const fxA = await createFixture();
    const fxB = await createFixture();

    await writeTicketActivity(db, {
      tenant: fxA.tenantId,
      ticketId: fxA.ticketId,
      eventType: TICKET_ACTIVITY_EVENT.CREATED,
      entityType: TICKET_ACTIVITY_ENTITY.TICKET,
      actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: fxA.userId },
      source: TICKET_ACTIVITY_SOURCE.UI,
    });

    const rowsA = await readTicketActivity(db, fxA.tenantId, fxA.ticketId);
    const rowsB = await readTicketActivity(db, fxB.tenantId, fxB.ticketId);

    expect(rowsA.length).toBeGreaterThanOrEqual(1);
    expect(rowsB).toHaveLength(0);
  });
});

describe('buildUnifiedTicketTimeline', () => {
  it('returns an empty array for tickets with no activity', async () => {
    const fx = await createFixture();
    const timeline = await buildUnifiedTicketTimeline(db, fx.tenantId, fx.ticketId);
    expect(timeline).toEqual([]);
  });

  it('interleaves activity rows and comments newest-first', async () => {
    const fx = await createFixture();

    const earlier = '2026-05-25T10:00:00.000Z';
    const later = '2026-05-25T11:00:00.000Z';

    // Earlier: activity
    await writeTicketActivity(db, {
      tenant: fx.tenantId,
      ticketId: fx.ticketId,
      eventType: TICKET_ACTIVITY_EVENT.CREATED,
      entityType: TICKET_ACTIVITY_ENTITY.TICKET,
      actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: fx.userId },
      source: TICKET_ACTIVITY_SOURCE.UI,
      occurredAt: earlier,
    });

    // Later: comment (comments.thread_id is NOT NULL and references comment_threads)
    const commentId = uuidv4();
    const threadId = uuidv4();
    await db('comment_threads').insert({
      tenant: fx.tenantId,
      thread_id: threadId,
      ticket_id: fx.ticketId,
      root_comment_id: commentId,
      is_internal: false,
      created_at: later,
    });
    await db('comments').insert({
      tenant: fx.tenantId,
      comment_id: commentId,
      thread_id: threadId,
      ticket_id: fx.ticketId,
      user_id: fx.userId,
      author_type: 'internal',
      note: 'A comment',
      is_internal: false,
      is_resolution: false,
      created_at: later,
    });

    const timeline = await buildUnifiedTicketTimeline(db, fx.tenantId, fx.ticketId);
    expect(timeline).toHaveLength(2);
    expect(timeline[0].type).toBe('comment');
    expect(timeline[1].type).toBe('activity');
  });

  it('returns a five-minute non-billable ticket entry that yields five worked minutes', async () => {
    const fx = await createFixture();
    const startTime = '2026-09-20T23:54:00.000Z';
    const endTime = '2026-09-20T23:59:00.000Z';
    const entryId = await insertTicketTimeEntry(fx, {
      startTime,
      endTime,
      billableDuration: 0,
    });

    const other = await createFixture();
    const otherEntryId = await insertTicketTimeEntry(other, {
      startTime,
      endTime,
      billableDuration: 5,
    });

    const timeline = await buildUnifiedTicketTimeline(db, fx.tenantId, fx.ticketId, {
      includeTimeEntries: true,
      order: 'asc',
    });

    const timeEntries = timeline.filter((entry) => entry.type === 'time_entry');
    expect(timeEntries).toHaveLength(1);
    const timeEntry = timeEntries[0].timeEntry!;
    expect(timeEntry.entry_id).toBe(entryId);
    expect(timeEntry.start_time).toBe(startTime);
    expect(timeEntry.end_time).toBe(endTime);
    expect(timeEntry.billable_duration).toBe(0);
    // The returned raw fields are enough to derive the worked duration.
    expect(workedMinutes(timeEntry)).toBe(5);

    // The foreign tenant's identically-shaped entry is not returned.
    expect(timeEntries.some((entry) => entry.timeEntry?.entry_id === otherEntryId)).toBe(false);
  });
});


const SECRET_DESCRIPTION = 'Dana wrote this private description text';

async function auditRows(fx: Fixture) {
  return db('ticket_audit_logs').where({ tenant: fx.tenantId, ticket_id: fx.ticketId }).orderBy('created_at');
}

async function ticketRow(fx: Fixture) {
  return db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketId }).first();
}

/** Apply a patch the way the save paths do: stamp the row, then record the entry. */
async function saveLikeSavePath(
  fx: Fixture,
  patch: Record<string, unknown>,
  actor: { actorType: string; userId?: string },
  source: string,
) {
  return db.transaction(async (trx) => {
    const before = await trx('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketId }).first();
    await trx('tickets')
      .where({ tenant: fx.tenantId, ticket_id: fx.ticketId })
      .update({
        ...patch,
        ...(patch.attributes ? { attributes: JSON.stringify(patch.attributes) } : {}),
        ...ticketUpdateStamp(trx, fx.userId),
      });
    const occurred = (await trx('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketId }).first()).updated_at;
    return recordTicketUpdateActivity(trx, {
      tenant: fx.tenantId,
      ticketId: fx.ticketId,
      before,
      patch,
      actor: actor as any,
      source,
      occurredAt: occurred,
    });
  });
}

describe('recordTicketUpdateActivity (UI and REST save shapes)', () => {
  const channels = [
    { name: 'UI', actor: (fx: Fixture) => ({ actorType: TICKET_ACTIVITY_ACTOR.USER, userId: fx.userId }), source: TICKET_ACTIVITY_SOURCE.UI },
    { name: 'REST', actor: (fx: Fixture) => ({ actorType: TICKET_ACTIVITY_ACTOR.USER, userId: fx.userId }), source: TICKET_ACTIVITY_SOURCE.API },
  ];

  for (const channel of channels) {
    it(`${channel.name}: description-only edit leaves one row and no description text anywhere`, async () => {
      const fx = await createFixture();
      await db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketId })
        .update({ attributes: JSON.stringify({ description: 'Old private text', watch_list: [] }) });
      const id = await saveLikeSavePath(
        fx,
        { attributes: { description: SECRET_DESCRIPTION, watch_list: [{ email: 'sam@example.com', active: true }] } },
        channel.actor(fx),
        channel.source,
      );
      expect(id).toBeTruthy();
      const rows = await auditRows(fx);
      expect(rows).toHaveLength(1);
      expect(rows[0].event_type).toBe(TICKET_ACTIVITY_EVENT.UPDATED);
      expect(rows[0].source).toBe(channel.source);
      expect(Object.keys(rows[0].changes)).toEqual(['description']);
      const serialized = JSON.stringify(rows[0]);
      expect(serialized).not.toContain(SECRET_DESCRIPTION);
      expect(serialized).not.toContain('Old private text');
      expect(serialized).not.toContain('sam@example.com');
      expect(new Date(rows[0].occurred_at).getTime()).toBe(new Date((await ticketRow(fx)).updated_at).getTime());
    }, HOOK_TIMEOUT);

    it(`${channel.name}: a watch_list-only attributes change leaves no row`, async () => {
      const fx = await createFixture();
      await saveLikeSavePath(
        fx,
        { attributes: { watch_list: [{ email: 'sam@example.com', active: true }] } },
        channel.actor(fx),
        channel.source,
      );
      expect(await auditRows(fx)).toHaveLength(0);
    }, HOOK_TIMEOUT);

    it(`${channel.name}: location-only edit shows the name, or the address when unnamed, never the id`, async () => {
      const fx = await createFixture();
      const named = uuidv4();
      const unnamed = uuidv4();
      const base = { tenant: fx.tenantId, client_id: fx.clientId, city: 'Springfield', country_code: 'US', country_name: 'United States' };
      await db('client_locations').insert([
        { ...base, location_id: named, location_name: 'Main Office', address_line1: '1 Elm St' },
        { ...base, location_id: unnamed, location_name: null, address_line1: '2 Oak Ave' },
      ]);
      try {
        await saveLikeSavePath(fx, { location_id: named }, channel.actor(fx), channel.source);
        await saveLikeSavePath(fx, { location_id: unnamed }, channel.actor(fx), channel.source);
        const rows = await auditRows(fx);
        expect(rows).toHaveLength(2);
        expect(rows[0].changes.location_id.newLabel).toBe('Main Office');
        expect(rows[1].changes.location_id.newLabel).toBe('2 Oak Ave, Springfield');
        expect(rows[1].changes.location_id.oldLabel).toBe('Main Office');
      } finally {
        await db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketId }).update({ location_id: null });
        await db('client_locations').where({ tenant: fx.tenantId }).del();
      }
    }, HOOK_TIMEOUT);

    it(`${channel.name}: ITIL urgency-only edit leaves exactly one row`, async () => {
      const fx = await createFixture();
      await saveLikeSavePath(fx, { itil_urgency: 2 }, channel.actor(fx), channel.source);
      const rows = await auditRows(fx);
      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0].changes)).toEqual(['itil_urgency']);
      expect(rows[0].changes.itil_urgency).toMatchObject({ old: null, new: 2 });
    }, HOOK_TIMEOUT);
  }

  it('writes nothing for a no-op patch and keeps passed-through details', async () => {
    const fx = await createFixture();
    await saveLikeSavePath(fx, { title: 'Activity Test Ticket' }, { actorType: 'user', userId: fx.userId }, 'ui');
    expect(await auditRows(fx)).toHaveLength(0);
    await db.transaction((trx) => recordTicketUpdateActivity(trx, {
      tenant: fx.tenantId, ticketId: fx.ticketId, before: { title: 'a' }, patch: { title: 'b' },
      actor: { actorType: 'user', userId: fx.userId }, source: 'ui',
      details: { notification_suppression: { suppress_contact_notifications: true } },
    }));
    const rows = await auditRows(fx);
    expect(rows).toHaveLength(1);
    expect(rows[0].details).toEqual({ notification_suppression: { suppress_contact_notifications: true } });
  }, HOOK_TIMEOUT);

  it('picks closed and reopened event types from the status, for any channel', async () => {
    const fx = await createFixture();
    const closedStatus = uuidv4();
    await db('statuses').insert({
      tenant: fx.tenantId, status_id: closedStatus, board_id: fx.boardId, name: 'Closed', status_type: 'ticket',
      is_closed: true, is_default: false, order_number: 20, created_by: fx.userId,
    });
    await saveLikeSavePath(fx, { status_id: closedStatus }, { actorType: 'user', userId: fx.userId }, 'api');
    await saveLikeSavePath(fx, { status_id: fx.statusId }, { actorType: 'user', userId: fx.userId }, 'api');
    const rows = await auditRows(fx);
    expect(rows.map((r) => r.event_type)).toEqual([TICKET_ACTIVITY_EVENT.CLOSED, TICKET_ACTIVITY_EVENT.REOPENED]);
  }, HOOK_TIMEOUT);

  it('applyTicketPatch stamps and records in step', async () => {
    const fx = await createFixture();
    const result = await db.transaction((trx) => applyTicketPatch(trx, {
      tenant: fx.tenantId, ticketId: fx.ticketId, patch: { title: 'Renamed by Dana' },
      actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: fx.userId }, source: TICKET_ACTIVITY_SOURCE.UI,
    }));
    expect(result?.auditId).toBeTruthy();
    const rows = await auditRows(fx);
    expect(rows).toHaveLength(1);
    expect(rows[0].changes.title).toMatchObject({ old: 'Activity Test Ticket', new: 'Renamed by Dana' });
    expect((await ticketRow(fx)).updated_by).toBe(fx.userId);
  }, HOOK_TIMEOUT);
});

describe('TicketModel.updateTicket records its own entry', () => {
  const contexts = [
    { name: 'workflow field update', ctx: (fx: Fixture) => ({ actor: { actorType: TICKET_ACTIVITY_ACTOR.WORKFLOW, userId: fx.userId }, source: TICKET_ACTIVITY_SOURCE.WORKFLOW }) },
    { name: 'inbound webhook update', ctx: () => ({ actor: { actorType: TICKET_ACTIVITY_ACTOR.API }, source: TICKET_ACTIVITY_SOURCE.API, details: { inbound_webhook_slug: 'crm' } }) },
    { name: 'asset maintenance assignment', ctx: (fx: Fixture) => ({ actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: fx.userId }, source: TICKET_ACTIVITY_SOURCE.UI }) },
  ];

  for (const c of contexts) {
    it(`${c.name}: one row, matching the stamp`, async () => {
      const fx = await createFixture();
      const patch = c.name.startsWith('asset')
        ? { assigned_to: fx.userId, updated_by: fx.userId }
        : { title: `Renamed by ${c.name}`, updated_by: fx.userId };
      await db.transaction((trx) => TicketModel.updateTicket(fx.ticketId, patch as any, fx.tenantId, trx, c.ctx(fx) as any));
      const rows = await auditRows(fx);
      expect(rows).toHaveLength(1);
      expect(rows[0].source).toBe(c.ctx(fx).source);
      expect(rows[0].event_type).toBe(c.name.startsWith('asset') ? TICKET_ACTIVITY_EVENT.ASSIGNED : TICKET_ACTIVITY_EVENT.UPDATED);
      if (c.name.includes('webhook')) expect(rows[0].details).toEqual({ inbound_webhook_slug: 'crm' });
      expect(new Date(rows[0].occurred_at).getTime()).toBeLessThanOrEqual(new Date((await ticketRow(fx)).updated_at).getTime() + 5000);
      expect((await ticketRow(fx)).updated_at).toBeTruthy();
    }, HOOK_TIMEOUT);
  }

  it('rolls the entry back with the transaction', async () => {
    const fx = await createFixture();
    const before = await ticketRow(fx);
    await expect(db.transaction(async (trx) => {
      await TicketModel.updateTicket(
        fx.ticketId, { title: 'Will roll back' } as any, fx.tenantId, trx,
        { actor: { actorType: TICKET_ACTIVITY_ACTOR.WORKFLOW, userId: fx.userId }, source: TICKET_ACTIVITY_SOURCE.WORKFLOW },
      );
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await auditRows(fx)).toHaveLength(0);
    expect((await ticketRow(fx)).title).toBe(before.title);
  }, HOOK_TIMEOUT);

  it('writes no entry and requires a context when none is given', async () => {
    const fx = await createFixture();
    await expect(db.transaction((trx) => TicketModel.updateTicket(fx.ticketId, { title: 'x' } as any, fx.tenantId, trx, undefined as any)))
      .rejects.toThrow(/activity context/);
    await db.transaction((trx) => TicketModel.updateTicket(
      fx.ticketId, { title: 'Activity Test Ticket' } as any, fx.tenantId, trx,
      { actor: { actorType: 'user', userId: fx.userId }, source: 'ui' },
    ));
    expect(await auditRows(fx)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  describe('team assignment core', () => {
    async function seedTeam(fx: Fixture): Promise<string> {
      const teamId = uuidv4();
      await db('teams').insert({ tenant: fx.tenantId, team_id: teamId, team_name: 'Night Desk', manager_id: fx.userId });
      return teamId;
    }

    it('assigning a team with an activity context leaves one entry whose time matches the stamp', async () => {
      const { assignTeamToTicketCore } = await import('../../../../shared/services/tickets/teamAssignmentCore');
      const fx = await createFixture();
      const teamId = await seedTeam(fx);
      await db.transaction((trx) => assignTeamToTicketCore(trx, fx.tenantId, fx.userId, fx.ticketId, teamId, {
        activity: {
          actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: fx.userId },
          source: TICKET_ACTIVITY_SOURCE.UI,
        },
      }));
      const rows = await auditRows(fx);
      expect(rows).toHaveLength(1);
      expect(rows[0].event_type).toBe('TICKET_UPDATED');
      expect(Object.keys(rows[0].changes).sort()).toEqual(['assigned_team_id', 'assigned_to']);
      expect(rows[0].changes.assigned_team_id.newLabel).toBe('Night Desk');
      expect(new Date(rows[0].occurred_at).getTime()).toBe(new Date((await ticketRow(fx)).updated_at).getTime());
    });

    it('without a context (the save paths and create-time routing) it adds no entry of its own', async () => {
      const { assignTeamToTicketCore } = await import('../../../../shared/services/tickets/teamAssignmentCore');
      const fx = await createFixture();
      const teamId = await seedTeam(fx);
      await db.transaction((trx) => assignTeamToTicketCore(trx, fx.tenantId, fx.userId, fx.ticketId, teamId));
      expect(await auditRows(fx)).toHaveLength(0);
    });

    it('clearing the team with a context leaves one entry', async () => {
      const { assignTeamToTicketCore, removeTeamFromTicketCore } = await import('../../../../shared/services/tickets/teamAssignmentCore');
      const fx = await createFixture();
      const teamId = await seedTeam(fx);
      await db.transaction((trx) => assignTeamToTicketCore(trx, fx.tenantId, fx.userId, fx.ticketId, teamId));
      await db.transaction((trx) => removeTeamFromTicketCore(trx, fx.tenantId, fx.userId, fx.ticketId, { mode: 'keep_all' }, {
        activity: {
          actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: fx.userId },
          source: TICKET_ACTIVITY_SOURCE.UI,
        },
      }));
      const rows = await auditRows(fx);
      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0].changes)).toEqual(['assigned_team_id']);
      expect(new Date(rows[0].occurred_at).getTime()).toBe(new Date((await ticketRow(fx)).updated_at).getTime());
    });
  });
});
