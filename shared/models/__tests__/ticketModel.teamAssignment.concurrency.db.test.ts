import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';

// Real PostgreSQL transactions, model, team cores and resource reassignment.
// The minimal schema isolates locking from authorization/seat infrastructure.
vi.mock('@alga-psa/db', async () => ({
  ...await import('../../../packages/db/src/lib/tenantDb'),
  recordTicketAssigneeChange: vi.fn(),
  recordSeatTicketCreated: vi.fn(),
  releaseSeatTicketOnMove: vi.fn(async () => ({ assigneeCleared: false })),
}));
vi.mock('../../../packages/db/src/lib/tenantDb', () => ({
  tenantDb: (conn: Knex.Transaction, tenant: string) => ({
    table: (table: string) => conn(table).where(`${table}.tenant`, tenant),
    tenantJoin: (query: Knex.QueryBuilder, table: string, left: string, right: string) =>
      query.join(table, left, right).where(`${table}.tenant`, tenant),
  }),
}));
vi.mock('../../lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn() }));
vi.mock('../../lib/humanWork/seatAssigneeAudience', () => ({ assertActorMayAssign: vi.fn() }));
vi.mock('../../services/numberingService', () => ({ SharedNumberingService: {} }));
vi.mock('../../lib/tickets/boardDefaultWatchers', () => ({ applyBoardDefaultWatchers: vi.fn() }));
vi.mock('../../lib/ticketChecklists', () => ({ applyMatchingChecklistTemplates: vi.fn() }));

import { TicketModel } from '../ticketModel';
import { assignTeamToTicketCore } from '../../services/tickets/teamAssignmentCore';

const tenant = randomUUID(), ticketId = randomUUID(), teamId = randomUUID();
const lead = randomUUID(), member = randomUUID(), actor = randomUUID();
const schema = `ticket_race_${process.env.TEST_RESOURCE_SUFFIX || randomUUID().replaceAll('-', '')}`;
let db: Knex;

beforeAll(async () => {
  db = knex({
    client: 'pg',
    connection: process.env.TICKET_ASSIGNMENT_TEST_DATABASE_URL || {
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: process.env.DB_PASSWORD_ADMIN || 'postgres',
      database: process.env.TEST_DB_NAME || 'test_database',
    },
    searchPath: [schema],
    pool: { min: 0, max: 4 },
  });
  await db.schema.createSchema(schema);
  await db.schema.createTable('tickets', table => {
    table.uuid('tenant').notNullable();
    table.uuid('ticket_id').notNullable();
    table.uuid('assigned_to');
    table.uuid('assigned_team_id');
    table.uuid('updated_by');
    table.timestamp('updated_at');
    table.text('title');
    table.primary(['tenant', 'ticket_id']);
    table.unique(['tenant', 'ticket_id', 'assigned_to']);
  });
  await db.schema.createTable('teams', table => {
    table.uuid('tenant').notNullable();
    table.uuid('team_id').notNullable();
    table.uuid('manager_id');
    table.text('team_name');
    table.primary(['tenant', 'team_id']);
  });
  await db.schema.createTable('users', table => {
    table.uuid('tenant').notNullable();
    table.uuid('user_id').notNullable();
    table.boolean('is_inactive').notNullable().defaultTo(false);
    table.text('first_name');
    table.text('last_name');
    table.primary(['tenant', 'user_id']);
  });
  await db.schema.createTable('team_members', table => {
    table.uuid('tenant').notNullable();
    table.uuid('team_id').notNullable();
    table.uuid('user_id').notNullable();
  });
  await db.schema.createTable('ticket_resources', table => {
    table.uuid('tenant').notNullable();
    table.uuid('ticket_id').notNullable();
    table.uuid('assigned_to').notNullable();
    table.uuid('additional_user_id').notNullable();
    table.text('role').notNullable();
    table.timestamp('assigned_at');
    table.foreign(['tenant', 'ticket_id', 'assigned_to'])
      .references(['tenant', 'ticket_id', 'assigned_to']).inTable('tickets');
    table.check('assigned_to <> additional_user_id');
  });
  // The model records one timeline entry for a real assignee change (ticket timeline coverage).
  await db.schema.createTable('ticket_audit_logs', table => {
    table.uuid('tenant').notNullable();
    table.uuid('audit_id').notNullable();
    table.uuid('ticket_id').notNullable();
    table.text('entity_type');
    table.uuid('entity_id');
    table.text('event_type').notNullable();
    table.text('actor_type');
    table.uuid('actor_user_id');
    table.uuid('actor_contact_id');
    table.text('actor_display_name');
    table.text('source');
    table.jsonb('changes');
    table.jsonb('details');
    table.timestamp('occurred_at', { useTz: true });
    table.timestamp('created_at', { useTz: true });
    table.primary(['tenant', 'audit_id']);
  });
  await db('teams').insert({ tenant, team_id: teamId, manager_id: lead });
  await db('users').insert([lead, member].map(user_id => ({ tenant, user_id })));
});

beforeEach(async () => {
  await db('ticket_resources').delete();
  await db('ticket_audit_logs').delete();
  await db('tickets').delete();
  await db('team_members').delete();
  await db('tickets').insert({ tenant, ticket_id: ticketId, title: 'Concurrent assignment' });
});

afterAll(async () => {
  if (db) {
    try { await db.schema.dropSchemaIfExists(schema, true); }
    finally { await db.destroy(); }
  }
});

// Observe a real lock wait rather than relying on a sleep to order the writers.
async function waitForLock(pid: number) {
  await expect.poll(async () => {
    const result = await db.raw('SELECT wait_event_type FROM pg_stat_activity WHERE pid = ?', [pid]);
    return result.rows[0]?.wait_event_type;
  }, { timeout: 5000, interval: 10 }).toBe('Lock');
}

describe('concurrent ticket team assignment and unassignment', () => {
  it.each([false, true])('clears the committed lead and team after waiting (resources: %s)', async withMember => {
    if (withMember) await db('team_members').insert({ tenant, team_id: teamId, user_id: member });
    const assigning = await db.transaction();
    const clearing = await db.transaction();
    // Turn accidental deadlocks into bounded failures, including in the pre-fix run.
    await clearing.raw("SET LOCAL statement_timeout = '10s'");
    const { rows: [{ pid }] } = await clearing.raw('SELECT pg_backend_pid() AS pid');
    const publishTicketUpdated = vi.fn();
    let pending: Promise<unknown> | undefined;
    try {
      await assignTeamToTicketCore(assigning, tenant, actor, ticketId, teamId);
      pending = TicketModel.updateTicket(ticketId, { assigned_to: null }, tenant, clearing, TEST_ACTIVITY,
        {}, { publishTicketUpdated } as any, undefined, actor);
      // Attach a handler immediately so a failed control run cannot leak a rejection.
      void pending.catch(() => undefined);
      await waitForLock(pid);
      await assigning.commit();
      await pending;
      await clearing.commit();
      expect(await db('tickets').where({ tenant, ticket_id: ticketId }).first())
        .toMatchObject({ assigned_to: null, assigned_team_id: null });
      expect(await db('ticket_resources').where({ tenant, ticket_id: ticketId })).toEqual([]);
      expect(publishTicketUpdated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        changes: expect.objectContaining({
          assigned_to: { old: lead, new: null },
          assigned_team_id: { old: teamId, new: null },
        }),
      }));
    } finally {
      await assigning.rollback();
      await clearing.rollback();
      await pending?.catch(() => undefined);
    }
  });

  it('allows a team assignment waiting behind an unassignment to establish its lead', async () => {
    await db('team_members').insert({ tenant, team_id: teamId, user_id: member });
    const clearing = await db.transaction();
    const assigning = await db.transaction();
    await assigning.raw("SET LOCAL statement_timeout = '10s'");
    const { rows: [{ pid }] } = await assigning.raw('SELECT pg_backend_pid() AS pid');
    let pending: Promise<unknown> | undefined;
    try {
      await TicketModel.updateTicket(ticketId, { assigned_to: null }, tenant, clearing, TEST_ACTIVITY);
      pending = assignTeamToTicketCore(assigning, tenant, actor, ticketId, teamId);
      void pending.catch(() => undefined);
      await waitForLock(pid);
      await clearing.commit();
      await pending;
      await assigning.commit();
      expect(await db('tickets').where({ tenant, ticket_id: ticketId }).first())
        .toMatchObject({ assigned_to: lead, assigned_team_id: teamId });
      expect(await db('ticket_resources').where({ tenant, ticket_id: ticketId }))
        .toEqual([expect.objectContaining({ assigned_to: lead, additional_user_id: member, role: 'team_member' })]);
    } finally {
      await clearing.rollback();
      await assigning.rollback();
      await pending?.catch(() => undefined);
    }
  });
});


const TEST_ACTIVITY = { actor: { actorType: 'system' as const }, source: 'system' as const };
