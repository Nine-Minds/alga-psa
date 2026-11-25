import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../test-utils/itilSqliteKnex';
import { registerSlaPauseCondition, resetSlaPauseConditionsForTests } from '@alga-psa/shared/lib/sla/slaPauseConditions';
import { TemporalSlaBackend } from '../../../../../ee/server/src/lib/sla/TemporalSlaBackend';

const mocks = vi.hoisted(() => ({
  db: undefined as any,
  publish: vi.fn(),
  backend: undefined as any,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: mocks.db }),
  getConnection: async () => mocks.db,
  runWithTenant: async (_tenant: string, effect: () => Promise<unknown>) => effect(),
  withTransaction: (db: any, effect: any) => db.transaction(effect),
  withTenantTransactionRetryReadOnly: vi.fn(),
  tenantDb: (db: any, tenant: string) => ({
    table: (table: string) => db(table).where({ tenant }),
    unscoped: (table: string) => db(table),
  }),
}));
// SQLite executes the real service DML and transactions; advisory locks require Postgres.
vi.mock('../../../../../packages/sla/src/services/slaLock', () => ({
  acquireTicketSlaLock: vi.fn(async () => undefined),
}));
vi.mock('../../../../../packages/sla/src/services/backends/SlaBackendFactory', () => ({
  SlaBackendFactory: { getBackend: async () => mocks.backend },
}));
vi.mock('@alga-psa/sla', async () => ({
  ...await import('../../../../../packages/sla/src/services/slaService'),
  ...await import('../../../../../packages/sla/src/services/slaPauseService'),
  ...await import('../../../../../packages/sla/src/services/slaBackendActions'),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: (...args: unknown[]) => mocks.publish(...args),
}));

import { __testHooks } from '../../../lib/eventBus/subscribers/slaSubscriber';

describe('T278: committed creation pause survives publication recovery', () => {
  const tenant = randomUUID(), ticketId = randomUUID(), policyId = randomUUID();
  const statusId = randomUUID(), priorityId = randomUUID();
  let fixture: ReturnType<typeof itilSqliteKnex>;
  const event = {
    id: randomUUID(), eventType: 'TICKET_CREATED', timestamp: '2026-04-28T22:00:01Z',
    payload: { tenantId: tenant, ticketId, userId: randomUUID() },
  };

  beforeEach(async () => {
    mocks.publish.mockReset();
    resetSlaPauseConditionsForTests();
    fixture = itilSqliteKnex();
    mocks.db = fixture.db;
    fixture.sqlite.exec(`
      CREATE TABLE tickets (tenant text, ticket_id text, client_id text, board_id text,
        priority_id text, entered_at text, due_date text, status_id text, response_state text,
        sla_policy_id text, sla_started_at text, sla_response_due_at text,
        sla_resolution_due_at text, sla_paused_at text, sla_total_pause_minutes integer);
      CREATE TABLE statuses (tenant text, status_id text, is_closed boolean);
      CREATE TABLE sla_policies (tenant text, sla_policy_id text, policy_name text, is_default boolean);
      CREATE TABLE sla_policy_targets (tenant text, sla_policy_id text, priority_id text,
        response_time_minutes integer, resolution_time_minutes integer, is_24x7 boolean);
      CREATE TABLE sla_notification_thresholds (tenant text, sla_policy_id text, threshold_percent integer);
      CREATE TABLE sla_settings (tenant text, pause_on_awaiting_client boolean);
      CREATE TABLE tenant_settings (tenant text, ticket_display_settings text);
      CREATE TABLE status_sla_pause_config (tenant text, status_id text, pauses_sla boolean);
      CREATE TABLE sla_audit_log (tenant text, ticket_id text, event_type text, event_data text, triggered_by text);
    `);
    await fixture.db('tickets').insert({
      tenant, ticket_id: ticketId, priority_id: priorityId, status_id: statusId,
      entered_at: '2026-04-28T22:00:00Z', response_state: 'awaiting_internal',
      sla_total_pause_minutes: 0,
    });
    await fixture.db('statuses').insert({ tenant, status_id: statusId, is_closed: false });
    await fixture.db('sla_policies').insert({ tenant, sla_policy_id: policyId, policy_name: 'Test policy', is_default: true });
    await fixture.db('sla_policy_targets').insert({
      tenant, sla_policy_id: policyId, priority_id: priorityId,
      response_time_minutes: 60, resolution_time_minutes: 120, is_24x7: true,
    });
  });

  afterEach(async () => {
    resetSlaPauseConditionsForTests();
    vi.restoreAllMocks();
    await fixture.close();
  });

  it.each(['status_pause', 'awaiting_client', 'client_it_responsibility'] as const)(
    'redelivers the committed %s pause after starting the Temporal backend', async reason => {
      if (reason === 'status_pause') {
        await fixture.db('status_sla_pause_config').insert({ tenant, status_id: statusId, pauses_sla: true });
      } else if (reason === 'awaiting_client') {
        await fixture.db('tickets').where({ tenant, ticket_id: ticketId }).update({ response_state: 'awaiting_client' });
      } else {
        registerSlaPauseCondition('test-creation-recovery', async () => reason);
      }

      // Exercise the real dispatcher and Temporal adapter, stopping at its network client.
      const calls: string[] = [];
      const start = vi.fn(async () => { calls.push('start'); });
      const signal = vi.fn(async () => { calls.push('pause'); });
      const getHandle = vi.fn(() => ({ signal }));
      mocks.backend = new TemporalSlaBackend();
      vi.spyOn(mocks.backend, 'getClient').mockResolvedValue({ workflow: { start, getHandle } });
      mocks.publish.mockRejectedValueOnce(new Error('stage publication unavailable')).mockResolvedValue(undefined);

      const readTicket = () => fixture.db('tickets').where({ tenant, ticket_id: ticketId }).first();
      await expect(__testHooks.handleTicketCreatedEvent(event)).rejects.toThrow('stage publication unavailable');
      const committed = await readTicket();
      expect(committed.sla_policy_id).toBe(policyId);
      expect(committed.sla_paused_at).toBeTruthy();
      expect(start).not.toHaveBeenCalled();
      expect(signal).not.toHaveBeenCalled();

      await __testHooks.handleTicketCreatedEvent(event);
      expect(start).toHaveBeenCalledOnce();
      expect(start).toHaveBeenCalledWith('slaTicketWorkflow', expect.objectContaining({
        workflowId: `sla-ticket-${tenant}-${ticketId}`,
      }));
      expect(getHandle).toHaveBeenCalledWith(`sla-ticket-${tenant}-${ticketId}`);
      expect(signal).toHaveBeenCalledExactlyOnceWith('pause', { reason });
      expect(calls).toEqual(['start', 'pause']);
      expect(mocks.publish).toHaveBeenCalledTimes(2);
      expect(mocks.publish.mock.calls[1]).toEqual(mocks.publish.mock.calls[0]);
      expect(await readTicket()).toEqual(committed);
      const pauses = await fixture.db('sla_audit_log').where({ tenant, ticket_id: ticketId, event_type: 'sla_paused' });
      expect(pauses).toHaveLength(1);
      expect(JSON.parse(pauses[0].event_data).reason).toBe(reason);
    },
  );
});
