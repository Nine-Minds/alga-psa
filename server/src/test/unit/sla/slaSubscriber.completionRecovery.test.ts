import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const mocks = vi.hoisted(() => ({ db: undefined as any, publish: vi.fn(), complete: vi.fn(), rollback: false }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: mocks.db }),
  runWithTenant: async (_tenant: string, effect: () => Promise<unknown>) => effect(),
  withTransaction: (db: any, effect: any) => db.transaction(effect),
  withTenantTransactionRetryReadOnly: (_tenant: string, effect: any) => mocks.db.transaction(async (trx: any) => {
    const result = await effect(trx);
    if (mocks.rollback) throw new Error('commit failed');
    return result;
  }),
  tenantDb: (db: any, tenant: string) => ({ table: (table: string) => db(table).where({ tenant }) }),
}));
// Execute the service, audit persistence and commit; only Postgres locks and transport are mocked.
vi.mock('../../../../../packages/sla/src/services/slaLock', () => ({ acquireTicketSlaLock: vi.fn() }));
vi.mock('../../../../../packages/sla/src/services/backends/SlaBackendFactory', () => ({
  SlaBackendFactory: { getBackend: async () => ({ completeSla: mocks.complete }) },
}));
vi.mock('@alga-psa/sla', async () => ({
  ...await import('../../../../../packages/sla/src/services/slaService'),
  ...await import('../../../../../packages/sla/src/services/slaPauseService'),
  ...await import('../../../../../packages/sla/src/services/slaBackendActions'),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: (...args: unknown[]) => mocks.publish(...args) }));

import { __testHooks } from '../../../lib/eventBus/subscribers/slaSubscriber';

const tenant = randomUUID(), ticketId = randomUUID(), policyId = randomUUID();
const event = { id: randomUUID(), eventType: 'TICKET_CLOSED', timestamp: '2026-04-28T11:00:01Z',
  payload: { tenantId: tenant, ticketId, userId: randomUUID() } };
let fixture: ReturnType<typeof itilSqliteKnex>;
const readTicket = () => fixture.db('tickets').where({ tenant, ticket_id: ticketId }).first();
const readAudits = () => fixture.db('sla_audit_log').where({ tenant, ticket_id: ticketId });

beforeEach(async () => {
  mocks.publish.mockReset();
  mocks.complete.mockReset();
  mocks.rollback = false;
  fixture = itilSqliteKnex();
  mocks.db = fixture.db;
  fixture.sqlite.exec(`
    CREATE TABLE tickets (tenant text, ticket_id text, closed_at text, entered_at text,
      sla_policy_id text, sla_started_at text, sla_resolution_due_at text,
      sla_resolution_at text, sla_resolution_met boolean, sla_total_pause_minutes integer);
    CREATE TABLE sla_audit_log (tenant text, ticket_id text, event_type text, event_data text, triggered_by text);
  `);
  await fixture.db('tickets').insert({ tenant, ticket_id: ticketId, closed_at: '2026-04-28T11:00:00.000Z',
    entered_at: '2026-04-28T09:00:00.000Z', sla_started_at: '2026-04-28T09:00:00.000Z',
    sla_policy_id: policyId, sla_resolution_due_at: '2026-04-28T12:00:00.000Z', sla_total_pause_minutes: 0 });
});
afterEach(async () => {
  vi.useRealTimers();
  await fixture.close();
});

it.each(['met', 'breached'] as const)('retries the original %s completion after reopening without overwriting resolution or auditing twice', async outcome => {
  const closedAt = outcome === 'met' ? '2026-04-28T11:00:00.000Z' : '2026-04-28T13:00:00.000Z';
  await fixture.db('tickets').where({ tenant }).update({ closed_at: closedAt });
  // Foreign rows, even with this event and ticket id, cannot supply recovery data.
  await fixture.db('sla_audit_log').insert({ tenant: randomUUID(), ticket_id: ticketId, event_type: 'resolution_recorded',
    event_data: JSON.stringify({ source_event_id: event.id, completion_result: { success: false, recorded_at: closedAt } }) });
  mocks.publish.mockImplementationOnce(async () => {
    expect((await readTicket()).sla_resolution_at).toBe(closedAt);
    expect(await readAudits()).toHaveLength(1);
    throw new Error('transport unavailable');
  });
  await expect(__testHooks.handleTicketClosedEvent(event)).rejects.toThrow('transport unavailable');
  const committedAudit = await readAudits();
  expect((await readTicket()).sla_resolution_met).toBe(outcome === 'met' ? 1 : 0);
  // The resolution is committed, so the clock is completed even though the publish failed (F155);
  // the same completion is signalled again on the redelivery below, which is idempotent.
  expect(mocks.complete).toHaveBeenCalledExactlyOnceWith(ticketId, 'resolution', outcome === 'met');

  // Reopen as the product does (closed_at becomes null), then change the live policy/deadline.
  // Recovery must use neither those values nor the retry clock to rebuild the event.
  await fixture.db('tickets').where({ tenant }).update({ closed_at: null,
    sla_policy_id: randomUUID(), sla_resolution_due_at: '2026-04-28T10:00:00.000Z' });
  const reopened = await readTicket();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-04-28T15:00:00Z'));
  await __testHooks.handleTicketClosedEvent(event);
  expect(await readTicket()).toEqual(reopened);
  expect(await readAudits()).toEqual(committedAudit);
  expect(mocks.publish).toHaveBeenCalledTimes(2);
  expect(mocks.publish.mock.calls[1]).toEqual(mocks.publish.mock.calls[0]);
  expect(mocks.publish.mock.calls[1][0]).toMatchObject({
    eventType: outcome === 'met' ? 'TICKET_SLA_STAGE_MET' : 'TICKET_SLA_STAGE_BREACHED',
    idempotencyKey: `ticket:${ticketId}:sla:resolution:${outcome}:${closedAt}`,
    payload: { slaPolicyId: policyId, targetAt: '2026-04-28T12:00:00.000Z' },
    ctx: { occurredAt: closedAt },
  });
  expect(mocks.complete).toHaveBeenCalledTimes(2);
  expect(mocks.complete.mock.calls[1]).toEqual(mocks.complete.mock.calls[0]);
});

it('keeps separate snapshots for distinct close events, and recovers an earlier delivery after another close', async () => {
  await __testHooks.handleTicketClosedEvent(event);
  const original = mocks.publish.mock.calls[0];
  await fixture.db('tickets').where({ tenant }).update({ closed_at: '2026-04-28T13:00:00.000Z' });
  await __testHooks.handleTicketClosedEvent({ ...event, id: randomUUID() });
  const later = await readTicket();
  expect(later.sla_resolution_met).toBe(0);
  await __testHooks.handleTicketClosedEvent(event);
  expect(mocks.publish.mock.calls[2]).toEqual(original);
  expect(await readTicket()).toEqual(later);
  expect(await readAudits()).toHaveLength(2);
});

it('rolls the completion snapshot back with resolution and publishes nothing when commit fails', async () => {
  mocks.rollback = true;
  await expect(__testHooks.handleTicketClosedEvent(event)).rejects.toThrow('commit failed');
  expect(await readAudits()).toEqual([]);
  expect((await readTicket()).sla_resolution_at).toBeNull();
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(mocks.complete).not.toHaveBeenCalled();
  mocks.rollback = false;
  await __testHooks.handleTicketClosedEvent(event);
  expect(await readAudits()).toHaveLength(1);
  expect(mocks.publish).toHaveBeenCalledOnce();
});
