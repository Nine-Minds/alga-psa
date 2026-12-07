import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Knex } from 'knex';
import {
  calculateNextWakeTime,
  sendSlaNotification,
  checkAndEscalate,
  updateSlaStatus,
  recordSlaAuditLog,
  getTicketSlaPauseState,
} from '../sla-activities';

const { publishToStream, checkEscalationNeeded, escalateTicket, withTransaction } = vi.hoisted(() => ({
  publishToStream: vi.fn(), checkEscalationNeeded: vi.fn(), escalateTicket: vi.fn(), withTransaction: vi.fn(),
}));
vi.mock('@temporalio/activity', async (importOriginal) => ({ ...((await importOriginal()) as any), Context: { current: () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }) } }));
vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({ ...((await importOriginal()) as any), getRedisStreamClient: () => ({ publishToStream }) }));
vi.mock('@alga-psa/sla/services/escalationService', () => ({ checkEscalationNeeded, escalateTicket }));
vi.mock('@alga-psa/db', () => ({
  withTenantTransactionRetryReadOnly: withTransaction,
  tenantDb: (trx: any) => ({ table: (table: string) => trx(table) }),
}));
let lastTrx: any;

function createMockTrx() {
  const chains: Record<string, any> = {};
  const makeChain = (table: string) => {
    if (chains[table]) return chains[table];
    const chain: any = {
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      first: vi.fn().mockResolvedValue({
        ticket_id: 'ticket-1',
        ticket_number: 'T-100',
        title: 'Test ticket',
        assigned_to: 'user-1',
        board_id: 'board-1',
        sla_policy_id: 'policy-1',
        sla_response_due_at: new Date(Date.now() + 60 * 60000).toISOString(),
        sla_resolution_due_at: new Date(Date.now() + 120 * 60000).toISOString(),
        client_name: 'Client',
        priority_name: 'P1',
      }),
      update: vi.fn().mockResolvedValue(1),
      insert: vi.fn().mockResolvedValue([1]),
    };
    chains[table] = chain;
    return chain;
  };

  return ((table: string) => makeChain(table)) as unknown as Knex.Transaction;
}

const scheduleWeekdays = {
  schedule_id: 'schedule-1',
  schedule_name: 'Weekdays',
  timezone: 'UTC',
  is_default: false,
  is_24x7: false,
  entries: [
    { entry_id: 'e1', schedule_id: 'schedule-1', day_of_week: 1, start_time: '08:00', end_time: '17:00', is_enabled: true },
    { entry_id: 'e2', schedule_id: 'schedule-1', day_of_week: 2, start_time: '08:00', end_time: '17:00', is_enabled: true },
    { entry_id: 'e3', schedule_id: 'schedule-1', day_of_week: 3, start_time: '08:00', end_time: '17:00', is_enabled: true },
    { entry_id: 'e4', schedule_id: 'schedule-1', day_of_week: 4, start_time: '08:00', end_time: '17:00', is_enabled: true },
    { entry_id: 'e5', schedule_id: 'schedule-1', day_of_week: 5, start_time: '08:00', end_time: '17:00', is_enabled: true },
  ],
  holidays: [],
};

describe('sla activities', () => {
  beforeEach(() => {
    publishToStream.mockReset();
    withTransaction.mockReset();
    withTransaction.mockImplementation(async (_tenant, fn) => {
      lastTrx = createMockTrx();
      return fn(lastTrx);
    });
    checkEscalationNeeded.mockClear();
    escalateTicket.mockClear();
  });

  it('calculateNextWakeTime returns correct wall-clock time for weekday schedule', async () => {
    const result = await calculateNextWakeTime({
      currentTime: '2024-01-01T09:00:00.000Z',
      targetMinutes: 120,
      schedule: scheduleWeekdays,
      pauseMinutes: 0,
    });
    expect(result).toBe('2024-01-01T11:00:00.000Z');
  });

  it('calculateNextWakeTime advances to Monday when start is Friday 4pm and target is 2 hours', async () => {
    const result = await calculateNextWakeTime({
      currentTime: '2024-01-05T16:00:00.000Z',
      targetMinutes: 120,
      schedule: scheduleWeekdays,
      pauseMinutes: 0,
    });
    expect(result).toBe('2024-01-08T09:00:00.000Z');
  });

  it('calculateNextWakeTime skips holidays in calculation', async () => {
    const result = await calculateNextWakeTime({
      currentTime: '2024-01-05T16:00:00.000Z',
      targetMinutes: 120,
      schedule: {
        ...scheduleWeekdays,
        holidays: [{ holiday_id: 'h1', holiday_date: '2024-01-08', is_recurring: false }],
      },
      pauseMinutes: 0,
    });
    expect(result).toBe('2024-01-09T09:00:00.000Z');
  });

  it('calculateNextWakeTime handles recurring holidays correctly', async () => {
    const result = await calculateNextWakeTime({
      currentTime: '2025-01-08T16:00:00.000Z',
      targetMinutes: 120,
      schedule: {
        ...scheduleWeekdays,
        holidays: [{ holiday_id: 'h2', holiday_date: '2024-01-09', is_recurring: true }],
      },
      pauseMinutes: 0,
    });
    expect(result).toBe('2025-01-10T09:00:00.000Z');
  });

  describe('calculateNextWakeTime with schedule times as stored by Postgres (HH:MM:SS)', () => {
    // 2024-01-16 is a Tuesday; 08:00–18:00 Monday–Friday.
    const scheduleFromDb = {
      ...scheduleWeekdays,
      entries: [0, 1, 2, 3, 4, 5, 6].map((day) => ({
        entry_id: `db-${day}`, schedule_id: 'schedule-1', day_of_week: day,
        start_time: '08:00:00', end_time: '18:00:00', is_enabled: day >= 1 && day <= 5,
      })),
    };
    const wake = (currentTime: string, targetMinutes: number, schedule: typeof scheduleFromDb = scheduleFromDb) =>
      calculateNextWakeTime({ currentTime, targetMinutes, schedule, pauseMinutes: 0 });

    it('does not wake a multi-day target at the first closing time', async () => {
      expect(await wake('2024-01-16T15:00:00.000Z', 8 * 60)).toBe('2024-01-17T13:00:00.000Z');
      expect(await wake('2024-01-16T15:00:00.000Z', 48 * 60)).toBe('2024-01-23T13:00:00.000Z');
    });

    it('wakes at close when the target is exhausted exactly at close, and at the next opening when started at close', async () => {
      expect(await wake('2024-01-16T15:00:00.000Z', 180)).toBe('2024-01-16T18:00:00.000Z');
      expect(await wake('2024-01-16T18:00:00.000Z', 60)).toBe('2024-01-17T09:00:00.000Z');
    });

    it('carries a fractional threshold across close', async () => {
      expect(await wake('2024-01-16T17:59:00.000Z', 2.5)).toBe('2024-01-17T08:01:30.000Z');
    });

    it('fails non-retryably instead of returning a wake time when no business time is reachable', async () => {
      const allDisabled = {
        ...scheduleFromDb,
        entries: scheduleFromDb.entries.map((entry) => ({ ...entry, is_enabled: false })),
      };
      await expect(wake('2024-01-16T15:00:00.000Z', 60, allDisabled)).rejects.toMatchObject({
        type: 'sla_schedule_unusable',
        nonRetryable: true,
      });
    });

    it('fails non-retryably on a malformed stored time', async () => {
      const malformed = {
        ...scheduleFromDb,
        entries: scheduleFromDb.entries.map((entry) => ({ ...entry, end_time: '6pm' })),
      };
      await expect(wake('2024-01-16T15:00:00.000Z', 60, malformed)).rejects.toMatchObject({
        type: 'sla_schedule_unusable',
        nonRetryable: true,
      });
    });
  });

  it('calculateNextWakeTime subtracts pause minutes from elapsed time', async () => {
    const result = await calculateNextWakeTime({
      currentTime: '2024-01-01T09:00:00.000Z',
      targetMinutes: 60,
      schedule: scheduleWeekdays,
      pauseMinutes: 30,
    });
    expect(result).toBe('2024-01-01T10:30:00.000Z');
  });

  it('calculateNextWakeTime returns immediate time for 24x7 schedule', async () => {
    const result = await calculateNextWakeTime({
      currentTime: '2024-01-01T09:00:00.000Z',
      targetMinutes: 60,
      schedule: { ...scheduleWeekdays, is_24x7: true, entries: [] },
      pauseMinutes: 0,
    });
    expect(result).toBe('2024-01-01T10:00:00.000Z');
  });

  it('calculateNextWakeTime preserves fractional business minutes and pause time', async () => {
    const result = await calculateNextWakeTime({
      currentTime: '2024-01-01T09:00:00.000Z',
      targetMinutes: 1.4,
      schedule: { ...scheduleWeekdays, is_24x7: true, entries: [] },
      pauseMinutes: 0.1,
    });
    expect(result).toBe('2024-01-01T09:01:30.000Z');
  });

  it('calculateNextWakeTime handles timezone correctly for America/New_York', async () => {
    const result = await calculateNextWakeTime({
      currentTime: '2024-01-01T14:00:00.000Z',
      targetMinutes: 60,
      schedule: { ...scheduleWeekdays, timezone: 'America/New_York' },
      pauseMinutes: 0,
    });
    expect(result).toBe('2024-01-01T15:00:00.000Z');
  });

  it('calculateNextWakeTime handles timezone correctly for Europe/London', async () => {
    const result = await calculateNextWakeTime({
      currentTime: '2024-01-01T09:00:00.000Z',
      targetMinutes: 60,
      schedule: { ...scheduleWeekdays, timezone: 'Europe/London' },
      pauseMinutes: 0,
    });
    expect(result).toBe('2024-01-01T10:00:00.000Z');
  });

  it('calculateNextWakeTime handles DST transition correctly', async () => {
    const result = await calculateNextWakeTime({
      currentTime: '2024-03-11T13:00:00.000Z',
      targetMinutes: 60,
      schedule: { ...scheduleWeekdays, timezone: 'America/New_York' },
      pauseMinutes: 0,
    });
    expect(result).toBe('2024-03-11T14:00:00.000Z');
  });

  it('sendSlaNotification publishes the tenant ticket threshold event', async () => {
    await sendSlaNotification({
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      phase: 'response',
      thresholdPercent: 50,
    });
    expect(publishToStream).toHaveBeenCalledTimes(1);
    const [stream, message] = publishToStream.mock.calls[0];
    expect(stream).toBe(`${process.env.REDIS_PREFIX || 'alga-psa:'}${process.env.REDIS_EVENT_STREAM_PREFIX || 'event-stream:'}global:TICKET_SLA_THRESHOLD_REACHED`);
    expect(message.channel).toBe('global');
    expect(JSON.parse(message.event)).toMatchObject({
      eventType: 'TICKET_SLA_THRESHOLD_REACHED',
      payload: { tenantId: 'tenant-1', ticketId: 'ticket-1', phase: 'response', thresholdPercent: 50 },
    });
  });

  it('checkAndEscalate activity calls escalationService.checkEscalationNeeded()', async () => {
    checkEscalationNeeded.mockResolvedValue(null);
    await checkAndEscalate({
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      phase: 'response',
      thresholdPercent: 75,
    });
    expect(checkEscalationNeeded).toHaveBeenCalledTimes(1);
  });

  it('checkAndEscalate activity calls escalationService.escalateTicket() when needed', async () => {
    checkEscalationNeeded.mockResolvedValue(2);
    escalateTicket.mockResolvedValue({ success: true, escalationLevel: 2, managerId: 'm-1', resourceAdded: true, notificationsSent: { inApp: true, email: true } });
    await checkAndEscalate({
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      phase: 'resolution',
      thresholdPercent: 90,
    });
    expect(escalateTicket).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'ticket-1', 2);
  });

  it('checkAndEscalate rejects when escalateTicket returns success: false', async () => {
    checkEscalationNeeded.mockResolvedValue(1);
    escalateTicket.mockResolvedValue({ success: false, escalationLevel: 1, error: 'boom' });
    await expect(
      checkAndEscalate({ tenantId: 'tenant-1', ticketId: 'ticket-1', phase: 'response', thresholdPercent: 75 })
    ).rejects.toThrow('SLA escalation failed for ticket ticket-1 (level 1): boom');
  });

  it('checkAndEscalate resolves for the "already at or above" no-op', async () => {
    checkEscalationNeeded.mockResolvedValue(1);
    escalateTicket.mockResolvedValue({
      success: true,
      escalationLevel: 1,
      error: 'Ticket already at or above this escalation level',
    });
    await expect(
      checkAndEscalate({ tenantId: 'tenant-1', ticketId: 'ticket-1', phase: 'response', thresholdPercent: 75 })
    ).resolves.toBeUndefined();
  });

  it('updateSlaStatus activity updates ticket sla_response_met field', async () => {
    await updateSlaStatus({
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      phase: 'response',
      breached: true,
    });
    expect(lastTrx('tickets').update).toHaveBeenCalledWith(
      expect.objectContaining({ sla_response_met: false })
    );
  });

  it('updateSlaStatus activity updates ticket sla_resolution_met field', async () => {
    await updateSlaStatus({
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      phase: 'resolution',
      breached: true,
    });
    expect(lastTrx('tickets').update).toHaveBeenCalledWith(
      expect.objectContaining({ sla_resolution_met: false })
    );
  });

  it('recordSlaAuditLog activity inserts entry with correct event type', async () => {
    await recordSlaAuditLog({
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      eventType: 'sla_test_event',
      eventData: { foo: 'bar' },
    });
    expect(withTransaction).toHaveBeenCalledWith('tenant-1', expect.any(Function));
    expect(lastTrx('sla_audit_log').insert).toHaveBeenCalledWith(expect.objectContaining({
      tenant: 'tenant-1', ticket_id: 'ticket-1', event_type: 'sla_test_event', event_data: JSON.stringify({ foo: 'bar' }),
    }));
  });
  describe('getTicketSlaPauseState', () => {
    const run = async (opts: { ticket: any; settings?: any; statusConfig?: any }) => {
      withTransaction.mockImplementation(async (_tenant, fn) => {
        lastTrx = createMockTrx();
        lastTrx('tickets').first.mockResolvedValue(opts.ticket);
        lastTrx('sla_settings').first.mockResolvedValue(opts.settings ?? null);
        lastTrx('status_sla_pause_config').first.mockResolvedValue(opts.statusConfig ?? null);
        return fn(lastTrx);
      });
      return getTicketSlaPauseState({ tenantId: 'tenant-1', ticketId: 'ticket-1' });
    };

    it('reports awaiting_client when the tenant pauses on awaiting client (default)', async () => {
      await expect(run({ ticket: { status_id: 's1', response_state: 'awaiting_client' } }))
        .resolves.toEqual({ paused: true, reason: 'awaiting_client' });
    });

    it('ignores awaiting_client when the tenant disabled that pause', async () => {
      await expect(run({
        ticket: { status_id: 's1', response_state: 'awaiting_client' },
        settings: { pause_on_awaiting_client: false },
      })).resolves.toEqual({ paused: false, reason: null });
    });

    it('reports status_pause when the current status pauses SLA', async () => {
      await expect(run({
        ticket: { status_id: 's1', response_state: 'awaiting_internal' },
        statusConfig: { pauses_sla: true },
      })).resolves.toEqual({ paused: true, reason: 'status_pause' });
      expect(lastTrx('status_sla_pause_config').where).toHaveBeenCalledWith({ status_id: 's1' });
    });

    it('reports not paused when nothing pauses the ticket', async () => {
      await expect(run({ ticket: { status_id: 's1', response_state: 'awaiting_internal' } }))
        .resolves.toEqual({ paused: false, reason: null });
    });

    it('stays paused when the ticket row is gone', async () => {
      await expect(run({ ticket: undefined })).resolves.toEqual({ paused: true, reason: null });
    });
  });
});
