/**
 * My Activities ticket writes stamp the ticket, so each one leaves exactly one timeline entry
 * from the signed-in user (source ui), stamped at the same moment.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../../shared/workflow/runtime/actions/__tests__/_dbTestUtils';

const state = vi.hoisted(() => ({ db: null as Knex | null, tenant: '', user: null as any }));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn(state.user, { tenant: state.tenant }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, createTenantKnex: async () => ({ knex: state.db, tenant: state.tenant }) };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@alga-psa/event-bus/ticket-live-updates', () => ({ publishTicketUpdate: vi.fn(async () => undefined) }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
}));

import { ActivityType } from '@alga-psa/types';
import {
  updateActivityPriorityById,
  updateActivityStatusById,
} from './activityStatusActions';

const HOOK_TIMEOUT = 180_000;
let db: Knex;
let tenantId = '';
let userId = '';
const clientId = uuidv4();
const boardId = uuidv4();
const openStatusId = uuidv4();
const doingStatusId = uuidv4();
const createdTickets: string[] = [];
const normalPriorityId = uuidv4();
const highPriorityId = uuidv4();

async function makeTicket(): Promise<string> {
  const ticketId = uuidv4();
  await db('tickets').insert({
    tenant: tenantId, ticket_id: ticketId, ticket_number: `MA-${ticketId.slice(0, 8)}`, title: 'Activities ticket',
    board_id: boardId, client_id: clientId, status_id: openStatusId, priority_id: normalPriorityId,
    entered_by: userId, entered_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', is_closed: false,
  });
  createdTickets.push(ticketId);
  return ticketId;
}

describe('My Activities ticket writes leave one timeline entry (DB-backed)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    state.db = db;
    tenantId = String((await db('tenants').first('tenant')).tenant);
    userId = String((await db('users').where({ tenant: tenantId }).first('user_id')).user_id);
    state.tenant = tenantId;
    state.user = { user_id: userId, tenant: tenantId, first_name: 'Dana', last_name: 'Smith', user_type: 'internal' };
    await db('clients').insert({ tenant: tenantId, client_id: clientId, client_name: 'Activities Client' });
    await db('boards').insert({ tenant: tenantId, board_id: boardId, board_name: 'Activities Board' });
    await db('statuses').insert([
      { tenant: tenantId, status_id: openStatusId, board_id: boardId, name: 'New', status_type: 'ticket', is_closed: false, is_default: true, order_number: 1, created_by: userId },
      { tenant: tenantId, status_id: doingStatusId, board_id: boardId, name: 'Working', status_type: 'ticket', is_closed: false, is_default: false, order_number: 2, created_by: userId },
    ]);
    await db('priorities').insert([
      { tenant: tenantId, priority_id: normalPriorityId, priority_name: 'Normal', item_type: 'ticket', order_number: 1, color: '#888888', created_by: userId },
      { tenant: tenantId, priority_id: highPriorityId, priority_name: 'High', item_type: 'ticket', order_number: 2, color: '#ff0000', created_by: userId },
    ]);
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    try {
      await db('ticket_audit_logs').where({ tenant: tenantId }).whereIn('ticket_id', createdTickets).del();
      await db('tickets').where({ tenant: tenantId }).whereIn('ticket_id', createdTickets).del();
      await db('priorities').where({ tenant: tenantId }).whereIn('priority_id', [normalPriorityId, highPriorityId]).del();
      await db('statuses').where({ tenant: tenantId }).whereIn('status_id', [openStatusId, doingStatusId]).del();
      await db('boards').where({ tenant: tenantId, board_id: boardId }).del();
      await db('clients').where({ tenant: tenantId, client_id: clientId }).del();
    } finally {
      await db?.destroy();
    }
  }, HOOK_TIMEOUT);

  async function expectOneEntry(ticketId: string, eventType: string, field: string) {
    const rows = await db('ticket_audit_logs').where({ tenant: tenantId, ticket_id: ticketId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_type: eventType, actor_type: 'user', actor_user_id: userId, source: 'ui' });
    expect(Object.keys(rows[0].changes)).toContain(field);
    const ticket = await db('tickets').where({ tenant: tenantId, ticket_id: ticketId }).first('updated_at', 'updated_by');
    expect(ticket.updated_by).toBe(userId);
    expect(new Date(ticket.updated_at).getTime()).toBeGreaterThan(new Date('2026-01-02').getTime());
    expect(Math.abs(new Date(ticket.updated_at).getTime() - new Date(rows[0].occurred_at).getTime())).toBeLessThan(5000);
  }

  it('a status change leaves one TICKET_STATUS_CHANGED entry', async () => {
    const ticketId = await makeTicket();
    await updateActivityStatusById(ticketId, ActivityType.TICKET, doingStatusId);
    await expectOneEntry(ticketId, 'TICKET_STATUS_CHANGED', 'status_id');
  });

  it('a priority change leaves one TICKET_PRIORITY_CHANGED entry', async () => {
    const ticketId = await makeTicket();
    await updateActivityPriorityById(ticketId, ActivityType.TICKET, highPriorityId);
    await expectOneEntry(ticketId, 'TICKET_PRIORITY_CHANGED', 'priority_id');
  });
});
