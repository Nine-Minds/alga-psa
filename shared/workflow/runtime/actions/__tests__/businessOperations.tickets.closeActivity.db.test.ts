import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from './_dbTestUtils';
import { useNativeCoManagedVerdict } from './helpers/nativeCoManagedVerdict';

/**
 * tickets.close stamps the ticket, so it leaves exactly one timeline entry from the workflow, with the same
 * moment on both. Real tickets and statuses; only the tenant transaction, permissions, run-audit capture and
 * event publishing are stubbed.
 */
const runtimeState = vi.hoisted(() => ({
  db: null as Knex | null,
  tenantId: '',
  actorUserId: '',
  audits: [] as Array<Record<string, any>>,
}));

vi.mock('../businessOperations/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../businessOperations/shared')>();
  return {
    ...actual,
    withTenantTransaction: async (_ctx: any, fn: any) => {
      if (!runtimeState.db) throw new Error('DB unavailable for test runtime state');
      return runtimeState.db.transaction(async (trx) => {
        await trx.raw(`select set_config('app.current_tenant', ?, true)`, [runtimeState.tenantId]);
        return fn({ tenantId: runtimeState.tenantId, actorUserId: runtimeState.actorUserId, trx });
      });
    },
    requirePermission: async () => undefined,
    writeRunAudit: async (_ctx: any, _tx: any, entry: Record<string, any>) => { runtimeState.audits.push(entry); },
  };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { getActionRegistryV2 } from '../../registries/actionRegistry';
import { registerTicketActions } from '../businessOperations/tickets';

function ctx() {
  return {
    runId: uuidv4(), stepPath: 'steps.ticket-action', idempotencyKey: uuidv4(), attempt: 1,
    nowIso: () => new Date().toISOString(), env: {}, tenantId: runtimeState.tenantId,
  } as any;
}

async function invoke(actionId: string, input: Record<string, unknown>) {
  const action = getActionRegistryV2().get(actionId, 1);
  if (!action) throw new Error(`Missing action ${actionId}@1`);
  return action.handler(action.inputSchema.parse(input), ctx());
}

describe('tickets.close timeline entry (DB-backed)', () => {
  let db: Knex;
  let clientId: string;
  let boardId: string;
  let openStatusId: string;
  let closedStatusId: string;

  useNativeCoManagedVerdict();

  beforeAll(async () => {
    db = await createTestDbConnection();
    runtimeState.db = db;
    const tenantRow = await db('tenants').first('tenant');
    runtimeState.tenantId = String(tenantRow.tenant);
    const user = await db('users').where({ tenant: runtimeState.tenantId }).first('user_id');
    runtimeState.actorUserId = String(user.user_id);
    registerTicketActions();

    const tenant = runtimeState.tenantId;
    clientId = uuidv4();
    await db('clients').insert({ tenant, client_id: clientId, client_name: 'Close entry client', created_at: '2020-01-01T00:00:00Z', updated_at: '2020-01-01T00:00:00Z' });
    boardId = uuidv4();
    await db('boards').insert({ tenant, board_id: boardId, board_name: 'Close entry board', display_order: 0 });
    openStatusId = uuidv4();
    closedStatusId = uuidv4();
    await db('statuses').insert([
      { tenant, status_id: openStatusId, board_id: boardId, name: 'Open', status_type: 'ticket', order_number: 1, is_closed: false },
      { tenant, status_id: closedStatusId, board_id: boardId, name: 'Done', status_type: 'ticket', order_number: 2, is_closed: true, is_default: true },
    ]);
  }, 900_000);

  afterAll(async () => { await db?.destroy(); });

  it('leaves exactly one TICKET_CLOSED entry from the workflow, stamped at the same moment', async () => {
    const tenant = runtimeState.tenantId;
    const ticketId = uuidv4();
    await db('tickets').insert({
      tenant, ticket_id: ticketId, ticket_number: `CLS-${ticketId.slice(0, 8)}`, title: 'Close entry ticket',
      board_id: boardId, status_id: openStatusId, client_id: clientId, entered_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    });

    await invoke('tickets.close', { ticket_id: ticketId, resolution: { code: 'resolved' } });

    const rows = await db('ticket_audit_logs').where({ tenant, ticket_id: ticketId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_type: 'TICKET_CLOSED', actor_type: 'workflow', source: 'workflow' });
    expect(rows[0].changes.status_id).toMatchObject({ old: openStatusId, new: closedStatusId, newLabel: 'Done' });
    const ticket = await db('tickets').where({ tenant, ticket_id: ticketId }).first('updated_at', 'updated_by', 'is_closed');
    expect(ticket.is_closed).toBe(true);
    expect(ticket.updated_by).toBe(runtimeState.actorUserId);
    expect(new Date(ticket.updated_at).getTime()).toBeGreaterThan(new Date('2026-01-02').getTime());
    expect(Math.abs(new Date(ticket.updated_at).getTime() - new Date(rows[0].occurred_at).getTime())).toBeLessThan(5000);
  });
});
