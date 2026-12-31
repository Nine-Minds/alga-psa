/**
 * The recovery this covers only exists in the enterprise edition: the committed SLA is replayed
 * through the EE Temporal backend and the worker's own workflow runs it. The test therefore lives
 * in the EE app, which may depend on the CE app and on the worker. The reverse — a `server` test
 * importing the worker — would make the community image build the separately deployed worker
 * (`tools/nx-tests/nxWorkspace.test.ts` holds that boundary).
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../../shared/test-utils/itilSqliteKnex';
import { registerSlaPauseCondition, resetSlaPauseConditionsForTests } from '@alga-psa/shared/lib/sla/slaPauseConditions';
import { TemporalSlaBackend } from '../../../lib/sla/TemporalSlaBackend';

const mocks = vi.hoisted(() => ({
  db: undefined as any,
  publish: vi.fn(),
  backend: undefined as any,
  handlers: new Map<string, (...args: any[]) => any>(),
  workflowStartup: undefined as undefined | (() => void),
  notifications: [] as Array<{ phase: string; thresholdPercent: number; at: string }>,
  escalations: [] as Array<{ phase: string; thresholdPercent: number; at: string }>,
  rollOver: false,
}));

// Execute the actual worker without a Temporal server. Activities use the real
// business-hours calculator; only Temporal scheduling and the network are faked.
vi.mock('@temporalio/workflow', () => ({
  defineSignal: (name: string) => name,
  defineQuery: (name: string) => name,
  setHandler: (name: string, handler: (...args: any[]) => any) => mocks.handlers.set(name, handler),
  patched: () => true,
  workflowInfo: () => ({ workflowId: 'sla-recovery-mc15', historyLength: 0, continueAsNewSuggested: mocks.rollOver }),
  allHandlersFinished: () => true,
  condition: (predicate: () => boolean) => predicate() ? Promise.resolve() : new Promise(() => {}),
  continueAsNew: async (input: unknown) => { throw { continuedInput: input }; },
  sleep: async (ms: number) => { vi.setSystemTime(Date.now() + ms); },
  log: { info: vi.fn(), warn: vi.fn() },
  proxyActivities: () => ({
    calculateNextWakeTime: async ({ currentTime, targetMinutes, schedule, pauseMinutes }: any) => {
      const { calculateDeadline } = await import('../../../../../../packages/sla/src/services/businessHoursCalculator');
      return new Date(calculateDeadline(schedule, new Date(currentTime), targetMinutes).getTime() + pauseMinutes * 60_000).toISOString();
    },
    completeIfTicketClosed: async () => {
      const startup = mocks.workflowStartup;
      mocks.workflowStartup = undefined;
      startup?.();
      return { closed: false };
    },
    sendSlaNotification: async (input: any) => { mocks.notifications.push({ ...input, at: new Date().toISOString() }); },
    checkAndEscalate: async (input: any) => { mocks.escalations.push({ ...input, at: new Date().toISOString() }); },
    updateSlaStatus: vi.fn(),
    recordSlaAuditLog: vi.fn(),
  }),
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
vi.mock('../../../../../../packages/sla/src/services/slaLock', () => ({
  acquireTicketSlaLock: vi.fn(async () => undefined),
}));
vi.mock('../../../../../../packages/sla/src/services/backends/SlaBackendFactory', () => ({
  SlaBackendFactory: { getBackend: async () => mocks.backend },
}));
vi.mock('@alga-psa/sla', async () => ({
  ...await import('../../../../../../packages/sla/src/services/slaService'),
  ...await import('../../../../../../packages/sla/src/services/slaPauseService'),
  ...await import('../../../../../../packages/sla/src/services/slaBackendActions'),
}));
// The adapter reads the clock of a ticket without a workflow through this entry.
vi.mock('@alga-psa/sla/services', async () => ({ ...await import('../../../../../../packages/sla/src/services/slaService') }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: (...args: unknown[]) => mocks.publish(...args),
}));

import { __testHooks } from '../../../../../../server/src/lib/eventBus/subscribers/slaSubscriber';
import { handleStatusChange, pauseSla, resumeSla } from '../../../../../../packages/sla/src/services/slaPauseService';
import { dispatchSlaBackendActions } from '../../../../../../packages/sla/src/services/slaBackendActions';
import { recordFirstResponse, recordResolution } from '../../../../../../packages/sla/src/services/slaService';
import { slaTicketWorkflow } from '../../../../../temporal-workflows/src/workflows/sla-ticket-workflow';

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
    mocks.handlers.clear();
    mocks.notifications = [];
    mocks.escalations = [];
    mocks.rollOver = false;
    mocks.workflowStartup = undefined;
    resetSlaPauseConditionsForTests();
    fixture = itilSqliteKnex();
    mocks.db = fixture.db;
    fixture.sqlite.exec(`
      CREATE TABLE tickets (tenant text, ticket_id text, client_id text, board_id text,
        priority_id text, entered_at text, due_date text, status_id text, response_state text,
        sla_policy_id text, sla_started_at text, sla_response_due_at text,
        sla_resolution_due_at text, sla_paused_at text, sla_total_pause_minutes integer,
        sla_response_at text, sla_response_met boolean, sla_resolution_at text, sla_resolution_met boolean);
      CREATE TABLE statuses (tenant text, status_id text, is_closed boolean);
      CREATE TABLE sla_policies (tenant text, sla_policy_id text, policy_name text, is_default boolean);
      CREATE TABLE sla_policy_targets (tenant text, sla_policy_id text, priority_id text,
        response_time_minutes integer, resolution_time_minutes integer, is_24x7 boolean,
        escalation_1_percent integer, escalation_2_percent integer, escalation_3_percent integer);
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
      escalation_1_percent: 70, escalation_2_percent: 90, escalation_3_percent: 110,
    });
  });

  afterEach(async () => {
    resetSlaPauseConditionsForTests();
    vi.restoreAllMocks();
    vi.useRealTimers();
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
      // The SLA is committed, so the adapter starts it and signals the pause even though the stage
      // event could not be published (F155); the publish failure is raised afterwards, so delivery
      // recovery still redelivers the event below.
      expect(calls).toEqual(['start', 'pause']);
      expect(start).toHaveBeenCalledWith('slaTicketWorkflow', expect.objectContaining({
        workflowId: `sla-ticket-${tenant}-${ticketId}`,
      }));
      expect(signal).toHaveBeenCalledExactlyOnceWith('pause', { reason });

      await __testHooks.handleTicketCreatedEvent(event);
      // The redelivery repeats the same start and the same pause for the same ticket. A real
      // Temporal server answers the repeated start with WorkflowExecutionAlreadyStartedError, which
      // TemporalSlaBackend.startSlaTracking treats as started, so nothing runs twice; the committed
      // pause timestamp and its single audit entry below are untouched either way.
      expect(calls).toEqual(['start', 'pause', 'start', 'pause']);
      expect(start).toHaveBeenCalledTimes(2);
      expect(start.mock.calls[1][0]).toBe(start.mock.calls[0][0]);
      expect(start.mock.calls[1][1].workflowId).toBe(start.mock.calls[0][1].workflowId);
      // The failed delivery starts the clock it just created, so it carries no recovery timing; the
      // redelivery rebuilds it from the committed snapshot, keeping the pause timestamp and the
      // deadlines that transaction wrote rather than a fresh clock.
      expect(start.mock.calls[0][1].args[0].recoveryTiming).toBeUndefined();
      expect(start.mock.calls[1][1].args[0].recoveryTiming).toEqual({
        startedAt: new Date(committed.sla_started_at).toISOString(),
        responseDeadline: new Date(committed.sla_response_due_at).toISOString(),
        resolutionDeadline: new Date(committed.sla_resolution_due_at).toISOString(),
        totalPauseMinutes: 0,
        pausedAt: new Date(committed.sla_paused_at).toISOString(),
        responseCompleted: false,
      });
      expect(getHandle).toHaveBeenCalledWith(`sla-ticket-${tenant}-${ticketId}`);
      expect(signal).toHaveBeenCalledTimes(2);
      expect(signal.mock.calls[1]).toEqual(signal.mock.calls[0]);
      expect(mocks.publish).toHaveBeenCalledTimes(2);
      expect(mocks.publish.mock.calls[1]).toEqual(mocks.publish.mock.calls[0]);
      expect(await readTicket()).toEqual(committed);
      const pauses = await fixture.db('sla_audit_log').where({ tenant, ticket_id: ticketId, event_type: 'sla_paused' });
      expect(pauses).toHaveLength(1);
      expect(JSON.parse(pauses[0].event_data).reason).toBe(reason);
      expect(await fixture.db('sla_audit_log').where({ tenant, ticket_id: ticketId, event_type: 'sla_started' })).toHaveLength(1);
    },
  );

  it.each(['active', 'paused', 'resolved', 'continued'] as const)(
    'preserves a resumed deadline when publication recovery finds the ticket %s', async state => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-04-28T22:00:00Z'));
      const start = vi.fn(async (_name: string, _options: any) => undefined);
      const signal = vi.fn();
      mocks.backend = new TemporalSlaBackend();
      vi.spyOn(mocks.backend, 'getClient').mockResolvedValue({ workflow: {
        start, getHandle: () => ({ signal }),
      } });
      mocks.publish.mockRejectedValueOnce(new Error('stage publication unavailable')).mockResolvedValue(undefined);
      const provenance = { workflowRunId: randomUUID(), workflowLineage: [randomUUID(), randomUUID()] };
      const workflowEvent = { ...event, payload: { ...event.payload, ...provenance } };
      await expect(__testHooks.handleTicketCreatedEvent(workflowEvent)).rejects.toThrow('stage publication unavailable');
      // The committed SLA is started despite the failed publish (F155); the pause and resume below
      // then move the stored deadlines, and the redelivery has to start from those, not from this
      // first dispatch's clock.
      expect(start).toHaveBeenCalledOnce();
      const firstPublication = mocks.publish.mock.calls[0][0];

      vi.setSystemTime(new Date('2026-04-28T22:10:00Z'));
      expect((await fixture.db.transaction(trx => pauseSla(trx, tenant, ticketId, 'status_pause'))).success).toBe(true);
      vi.setSystemTime(new Date('2026-04-28T22:20:00Z'));
      expect((await fixture.db.transaction(trx => resumeSla(trx, tenant, ticketId))).success).toBe(true);
      if (state === 'paused') {
        await fixture.db('status_sla_pause_config').insert({ tenant, status_id: statusId, pauses_sla: true });
        expect((await fixture.db.transaction(trx => pauseSla(trx, tenant, ticketId, 'status_pause'))).success).toBe(true);
      } else if (state === 'resolved') {
        expect((await fixture.db.transaction(trx => recordResolution(trx, tenant, ticketId))).success).toBe(true);
      }
      const readTicket = () => fixture.db('tickets').where({ tenant, ticket_id: ticketId }).first();
      const committed = await readTicket();
      const audit = await fixture.db('sla_audit_log').where({ tenant, ticket_id: ticketId });
      expect(committed.sla_total_pause_minutes).toBe(10);
      expect(new Date(committed.sla_response_due_at).toISOString()).toBe('2026-04-28T23:10:00.000Z');
      expect(new Date(committed.sla_resolution_due_at).toISOString()).toBe('2026-04-29T00:10:00.000Z');
      expect(committed.due_date).toBe(committed.sla_resolution_due_at);

      // Changed defaults/targets must not cause creation recovery to resolve or recalculate SLA.
      await fixture.db('sla_policies').where({ tenant, sla_policy_id: policyId }).update({ is_default: false });
      await fixture.db('sla_policy_targets').where({ tenant, sla_policy_id: policyId }).update({ resolution_time_minutes: 30 });
      await __testHooks.handleTicketCreatedEvent(workflowEvent);
      expect(await readTicket()).toEqual(committed);
      expect(await fixture.db('sla_audit_log').where({ tenant, ticket_id: ticketId })).toEqual(audit);
      // One start from the failed delivery, plus the recovery's own start unless the ticket is
      // resolved by then — a resolved timer is never restarted.
      expect(start).toHaveBeenCalledTimes(state === 'resolved' ? 1 : 2);
      expect(signal).toHaveBeenCalledTimes(state === 'paused' ? 1 : 0);
      if (state === 'paused') expect(signal).toHaveBeenCalledWith('pause', { reason: 'status_pause' });
      expect(mocks.publish.mock.calls[1][0]).toMatchObject({
        idempotencyKey: firstPublication.idempotencyKey,
        payload: {
          ...provenance,
          slaPolicyId: policyId,
          enteredAt: firstPublication.payload.enteredAt,
          targetAt: '2026-04-29T00:10:00.000Z',
        },
      });

      if (state !== 'resolved') {
        // The recovery's start, not the failed delivery's.
        const input = start.mock.calls.at(-1)![1].args[0];
        expect(input.recoveryTiming).toEqual({
          startedAt: '2026-04-28T22:00:00.000Z',
          responseDeadline: '2026-04-28T23:10:00.000Z',
          resolutionDeadline: '2026-04-29T00:10:00.000Z',
          totalPauseMinutes: 10,
          pausedAt: state === 'paused' ? '2026-04-28T22:20:00.000Z' : null,
          responseCompleted: false,
        });
        expect(input.policyTargets[0]).toMatchObject({ response_time_minutes: 60, resolution_time_minutes: 120 });
        let beforeResume: any;
        mocks.workflowStartup = () => {
          if (state !== 'paused') return;
          // Publication recovery is delayed; replay must not reset the pause to now.
          vi.setSystemTime(new Date('2026-04-28T22:30:00Z'));
          mocks.handlers.get('pause')!({ reason: 'status_pause' });
          beforeResume = structuredClone(mocks.handlers.get('getState')!());
          mocks.handlers.get('resume')!();
        };
        if (state === 'continued') {
          mocks.rollOver = true;
          const rollover = await slaTicketWorkflow(input).catch(error => error);
          expect(rollover.continuedInput.carried).toMatchObject({
            startedAt: input.recoveryTiming.startedAt,
            state: { pauseState: { totalPauseMinutes: 10 }, notifiedThresholds: { response: [50] } },
          });
          mocks.rollOver = false;
          await slaTicketWorkflow(rollover.continuedInput);
        } else {
          await slaTicketWorkflow(input);
        }
        const workerState = mocks.handlers.get('getState')!();
        if (state === 'paused') {
          expect(beforeResume.pauseState).toMatchObject({
            isPaused: true, pauseStartedAt: '2026-04-28T22:20:00.000Z', totalPauseMinutes: 10, reason: 'status_pause',
          });
          // Compare the worker's resumed clock with the real service's resume too.
          vi.setSystemTime(new Date('2026-04-28T22:30:00Z'));
          expect((await fixture.db.transaction(trx => resumeSla(trx, tenant, ticketId))).success).toBe(true);
        }
        const finalTicket = await readTicket();
        expect(workerState.responseDeadline).toBe(new Date(finalTicket.sla_response_due_at).toISOString());
        expect(workerState.resolutionDeadline).toBe(new Date(finalTicket.sla_resolution_due_at).toISOString());
        expect(workerState.pauseState.totalPauseMinutes).toBe(finalTicket.sla_total_pause_minutes);
        for (const phase of ['response', 'resolution']) {
          expect(mocks.notifications.find(n => n.phase === phase && n.thresholdPercent === 100)?.at)
            .toBe(new Date(finalTicket[`sla_${phase}_due_at`]).toISOString());
        }
        expect(mocks.notifications.find(n => n.phase === 'response' && n.thresholdPercent === 50)?.at)
          .toBe(state === 'paused' ? '2026-04-28T22:50:00.000Z' : '2026-04-28T22:40:00.000Z');
        expect(mocks.notifications.find(n => n.phase === 'resolution' && n.thresholdPercent === 75)?.at)
          .toBe(state === 'paused' ? '2026-04-28T23:50:00.000Z' : '2026-04-28T23:40:00.000Z');
        expect(mocks.escalations.find(n => n.phase === 'response' && n.thresholdPercent === 110)?.at)
          .toBe(state === 'paused' ? '2026-04-28T23:26:00.000Z' : '2026-04-28T23:16:00.000Z');
        expect(mocks.escalations.find(n => n.phase === 'resolution' && n.thresholdPercent === 110)?.at)
          .toBe(state === 'paused' ? '2026-04-29T00:32:00.000Z' : '2026-04-29T00:22:00.000Z');
        expect(mocks.notifications.filter(n => n.phase === 'response' && n.thresholdPercent === 50)).toHaveLength(1);
      }
    },
  );

  it.each(['responded', 'no-response-deadline'] as const)(
    'does not restart response notifications when recovery finds %s', async state => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-04-28T22:00:00Z'));
      const start = vi.fn(async (_name: string, _options: any) => undefined);
      mocks.backend = new TemporalSlaBackend();
      vi.spyOn(mocks.backend, 'getClient').mockResolvedValue({ workflow: { start } });
      if (state === 'no-response-deadline') {
        await fixture.db('sla_policy_targets').where({ tenant, sla_policy_id: policyId }).update({ response_time_minutes: null });
      }
      mocks.publish.mockRejectedValueOnce(new Error('publication unavailable')).mockResolvedValue(undefined);
      await expect(__testHooks.handleTicketCreatedEvent(event)).rejects.toThrow('publication unavailable');
      vi.setSystemTime(new Date('2026-04-28T22:20:00Z'));
      if (state === 'responded') {
        expect((await fixture.db.transaction(trx => recordFirstResponse(trx, tenant, ticketId))).success).toBe(true);
      }
      await fixture.db('sla_policy_targets').where({ tenant, sla_policy_id: policyId })
        .update({ response_time_minutes: 5, resolution_time_minutes: 30 });
      await __testHooks.handleTicketCreatedEvent(event);
      // The failed delivery started the committed SLA (F155); the recovery starts from the stored
      // snapshot, and its input is the one the worker replays.
      expect(start).toHaveBeenCalledTimes(2);
      await slaTicketWorkflow(start.mock.calls.at(-1)![1].args[0]);
      expect(mocks.notifications.filter(n => n.phase === 'response')).toEqual([]);
      expect(mocks.escalations.filter(n => n.phase === 'response')).toEqual([]);
      expect(mocks.handlers.get('getState')!()).toMatchObject({
        responseDeadline: state === 'responded' ? '2026-04-28T23:00:00.000Z' : null,
        resolutionDeadline: '2026-04-29T00:00:00.000Z',
      });
    },
  );

  it('recovers business-hour durations across a weekend without counting the pause twice', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-01T16:30:00Z'));
    fixture.sqlite.exec(`
      CREATE TABLE business_hours_schedules (tenant text, schedule_id text, timezone text,
        is_default boolean, is_24x7 boolean);
      CREATE TABLE business_hours_entries (tenant text, schedule_id text, day_of_week integer,
        start_time text, end_time text, is_enabled boolean);
      CREATE TABLE holidays (tenant text, schedule_id text);
    `);
    const scheduleId = randomUUID();
    await fixture.db('business_hours_schedules').insert({
      tenant, schedule_id: scheduleId, timezone: 'UTC', is_default: true, is_24x7: false,
    });
    for (const day of [1, 2, 3, 4, 5]) {
      await fixture.db('business_hours_entries').insert({
        tenant, schedule_id: scheduleId, day_of_week: day, start_time: '09:00', end_time: '17:00', is_enabled: true,
      });
    }
    await fixture.db('sla_policy_targets').where({ tenant, sla_policy_id: policyId }).update({ is_24x7: false });
    await fixture.db('tickets').where({ tenant, ticket_id: ticketId }).update({ entered_at: new Date().toISOString() });
    const start = vi.fn(async (_name: string, _options: any) => undefined);
    mocks.backend = new TemporalSlaBackend();
    vi.spyOn(mocks.backend, 'getClient').mockResolvedValue({ workflow: { start } });
    mocks.publish.mockRejectedValueOnce(new Error('publication unavailable')).mockResolvedValue(undefined);
    await expect(__testHooks.handleTicketCreatedEvent(event)).rejects.toThrow('publication unavailable');
    vi.setSystemTime(new Date('2026-05-01T16:40:00Z'));
    expect((await fixture.db.transaction(trx => pauseSla(trx, tenant, ticketId, 'status_pause'))).success).toBe(true);
    vi.setSystemTime(new Date('2026-05-01T16:50:00Z'));
    expect((await fixture.db.transaction(trx => resumeSla(trx, tenant, ticketId))).success).toBe(true);
    await fixture.db('sla_policy_targets').where({ tenant, sla_policy_id: policyId })
      .update({ response_time_minutes: 15, resolution_time_minutes: 30 });
    vi.setSystemTime(new Date('2026-05-04T08:30:00Z'));
    await __testHooks.handleTicketCreatedEvent(event);
    // The recovery's start, three days after the failed delivery's own start (F155).
    expect(start).toHaveBeenCalledTimes(2);
    const input = start.mock.calls.at(-1)![1].args[0];
    expect(input.policyTargets[0]).toMatchObject({ response_time_minutes: 60, resolution_time_minutes: 120 });
    await slaTicketWorkflow(input);
    expect(mocks.handlers.get('getState')!()).toMatchObject({
      responseDeadline: '2026-05-04T09:40:00.000Z',
      resolutionDeadline: '2026-05-04T10:40:00.000Z',
      pauseState: { totalPauseMinutes: 10 },
    });
    expect(mocks.notifications.find(n => n.phase === 'resolution' && n.thresholdPercent === 75)?.at)
      .toBe('2026-05-04T10:10:00.000Z');
    expect(mocks.escalations.find(n => n.phase === 'resolution' && n.thresholdPercent === 110)?.at)
      .toBe('2026-05-04T10:52:00.000Z');
  });

  describe('a ticket restored by a tenant import, whose paused clock has no workflow here', () => {
    const activeStatusId = randomUUID();
    const missing = () => Object.assign(new Error('workflow not found'), { name: 'WorkflowNotFoundError' });
    const start = vi.fn(async (_name: string, _options: any) => undefined);
    const signal = vi.fn();

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-04-28T23:50:00Z'));
      start.mockClear();
      signal.mockReset().mockRejectedValue(missing());
      mocks.backend = new TemporalSlaBackend();
      vi.spyOn(mocks.backend, 'getClient').mockResolvedValue({ workflow: { start, getHandle: () => ({ signal }) } });
      await fixture.db('statuses').insert({ tenant, status_id: activeStatusId, is_closed: false });
      await fixture.db('tickets').where({ tenant, ticket_id: ticketId }).update({
        sla_policy_id: policyId, sla_started_at: '2026-04-28T22:00:00.000Z', sla_paused_at: '2026-04-28T22:50:00.000Z',
        sla_response_due_at: '2026-04-28T23:00:00.000Z', sla_resolution_due_at: '2026-04-29T00:00:00.000Z',
      });
    });

    const changeStatus = async () => {
      const result = await fixture.db.transaction(trx => handleStatusChange(trx, tenant, ticketId, statusId, activeStatusId));
      expect(result).toMatchObject({ success: true, was_paused: true, is_now_paused: false });
      await dispatchSlaBackendActions(result.backendActions);
    };

    it('starts one with the time that is left, and repeats no warning of the time before', async () => {
      await changeStatus();
      expect(start).toHaveBeenCalledExactlyOnceWith('slaTicketWorkflow', expect.objectContaining({ workflowId: `sla-ticket-${tenant}-${ticketId}` }));
      await slaTicketWorkflow(start.mock.calls[0][1].args[0]);

      expect(mocks.notifications.filter(n => n.phase === 'response').map(n => [n.thresholdPercent, n.at])).toEqual([
        [90, '2026-04-28T23:54:00.000Z'], [100, '2026-04-29T00:00:00.000Z'],
      ]);
      expect(mocks.escalations.filter(n => n.phase === 'response').map(n => [n.thresholdPercent, n.at])).toEqual([
        [90, '2026-04-28T23:54:00.000Z'], [110, '2026-04-29T00:06:00.000Z'],
      ]);
      expect(mocks.notifications.find(n => n.phase === 'resolution' && n.thresholdPercent === 100)?.at).toBe('2026-04-29T01:00:00.000Z');
      const ticket = await fixture.db('tickets').where({ tenant, ticket_id: ticketId }).first();
      expect(mocks.handlers.get('getState')!()).toMatchObject({
        responseDeadline: new Date(ticket.sla_response_due_at).toISOString(),
        resolutionDeadline: new Date(ticket.sla_resolution_due_at).toISOString(),
      });
    });

    it('says nothing more about a clock that had already run out', async () => {
      await fixture.db('tickets').where({ tenant, ticket_id: ticketId }).update({ sla_paused_at: '2026-04-29T00:20:00.000Z' });
      vi.setSystemTime(new Date('2026-04-29T09:00:00Z'));
      await changeStatus();
      await slaTicketWorkflow(start.mock.calls[0][1].args[0]);
      expect(mocks.notifications).toEqual([]);
      expect(mocks.escalations).toEqual([]);
    });

    it('starts none for any other failure of the backend', async () => {
      signal.mockReset().mockRejectedValue(new Error('unavailable'));
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await changeStatus();
      expect(start).not.toHaveBeenCalled();
    });
  });
});
