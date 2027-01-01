import { describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { buildSlaDeadlineExplanation } from '@alga-psa/shared/lib/sla/slaDeadlineExplanation';
import { handlePolicyChange, handlePriorityChange, startSlaForTicket } from '../slaService';

/**
 * Plan pl-cffdf170 T001: the inputs a clock ran on are captured when the
 * deadline is calculated, so editing the policy's schedule afterwards cannot
 * change what the deadline explanation reports.
 */

function createMockTrx() {
  const mockData: Record<string, any> = {};
  const normalizeTable = (table: string) => table.split(' ')[0];

  const createChain = (tableName: string) => {
    const table = normalizeTable(tableName);
    const rows = () => {
      const value = mockData[table];
      if (value === undefined || value === null) return [];
      return Array.isArray(value) ? value : [value];
    };
    const chain: any = {
      where: vi.fn().mockImplementation(() => chain),
      orderBy: vi.fn().mockImplementation(() => chain),
      select: vi.fn().mockImplementation(() => chain),
      first: vi.fn().mockImplementation(() => Promise.resolve(rows()[0] ?? null)),
      update: vi.fn().mockImplementation((updates: Record<string, any>) => {
        const defined = Object.fromEntries(Object.entries(updates).filter(([, value]) => value !== undefined));
        Object.assign(rows()[0] ?? {}, defined);
        return Promise.resolve(1);
      }),
      insert: vi.fn().mockImplementation((record: any) => {
        mockData[table] = [...rows(), record];
        return Promise.resolve([1]);
      }),
      then: (resolve: any, reject: any) => Promise.resolve(rows()).then(resolve, reject),
    };
    return chain;
  };

  const trx = ((table: string) => createChain(table)) as any;
  trx.raw = vi.fn(async () => ({ rows: [] }));
  trx.setData = (table: string, data: any) => {
    mockData[table] = data;
  };
  trx.getData = (table: string) => mockData[table];
  return trx as Knex.Transaction & {
    setData: (table: string, data: any) => void;
    getData: (table: string) => any;
  };
}

const weekdayEntries = (start: string, end: string) =>
  [1, 2, 3, 4, 5].map((day) => ({
    schedule_id: 'schedule-1',
    day_of_week: day,
    start_time: start,
    end_time: end,
    is_enabled: true,
  }));

function seed() {
  const trx = createMockTrx();
  trx.setData('clients', { sla_policy_id: 'policy-1' });
  trx.setData('sla_policies', {
    sla_policy_id: 'policy-1',
    policy_name: 'Gold',
    business_hours_schedule_id: 'schedule-1',
    is_default: true,
  });
  trx.setData('sla_policy_targets', [
    { sla_policy_id: 'policy-1', priority_id: 'priority-1', response_time_minutes: 60, resolution_time_minutes: 240, is_24x7: false },
    { sla_policy_id: 'policy-1', priority_id: 'priority-2', response_time_minutes: 30, resolution_time_minutes: 120, is_24x7: false },
  ]);
  trx.setData('business_hours_schedules', {
    schedule_id: 'schedule-1',
    schedule_name: 'Sydney office',
    timezone: 'Australia/Sydney',
    is_default: true,
    is_24x7: false,
  });
  trx.setData('business_hours_entries', weekdayEntries('09:00', '17:00'));
  trx.setData('holidays', []);
  trx.setData('statuses', { is_closed: false });
  trx.setData('sla_audit_log', []);
  trx.setData('sla_notification_thresholds', []);
  trx.setData('tickets', [
    {
      ticket_id: 'ticket-1',
      tenant: 'tenant-1',
      client_id: 'client-1',
      board_id: 'board-1',
      priority_id: 'priority-1',
      status_id: 'status-open',
      due_date: null,
      sla_policy_id: null,
      sla_started_at: null,
      sla_response_due_at: null,
      sla_resolution_due_at: null,
      sla_response_at: null,
      sla_resolution_at: null,
      sla_paused_at: null,
      sla_total_pause_minutes: 0,
    },
  ]);
  return trx;
}

/** Audit rows as the read action hands them to the builder. */
function auditRows(trx: ReturnType<typeof createMockTrx>) {
  return (trx.getData('sla_audit_log') as any[]).map((record, index) => ({
    log_id: `log-${index}`,
    event_type: record.event_type,
    event_data: record.event_data,
    created_at: new Date(Date.UTC(2026, 10, 3, 0, index)),
  }));
}

// Tuesday 2026-11-03 10:00 in Sydney (UTC+11).
const CREATED_AT = new Date('2026-11-02T23:00:00.000Z');

describe('SLA deadline evidence capture', () => {
  it('records the effective inputs on sla_started and keeps reporting them after the schedule is edited', async () => {
    const trx = seed();
    const result = await startSlaForTicket(trx, 'tenant-1', 'ticket-1', 'client-1', 'board-1', 'priority-1', CREATED_AT);
    expect(result.success).toBe(true);

    const [started] = trx.getData('sla_audit_log');
    expect(started.event_type).toBe('sla_started');
    const data = JSON.parse(started.event_data);
    expect(data.effective_inputs).toMatchObject({
      version: 1,
      policy_id: 'policy-1',
      policy_name: 'Gold',
      priority_id: 'priority-1',
      response_target_minutes: 60,
      resolution_target_minutes: 240,
      calculated_from: CREATED_AT.toISOString(),
      schedule: { schedule_name: 'Sydney office', timezone: 'Australia/Sydney', is_24x7: false },
    });
    expect(data.effective_inputs.schedule.entries).toHaveLength(5);
    expect(data.effective_inputs.schedule.entries[0]).toEqual({
      day_of_week: 1,
      start_time: '09:00',
      end_time: '17:00',
      is_enabled: true,
    });

    // The policy is renamed and its schedule moved to another timezone and hours.
    trx.setData('sla_policies', {
      sla_policy_id: 'policy-1',
      policy_name: 'Gold v2',
      business_hours_schedule_id: 'schedule-1',
      is_default: true,
    });
    trx.setData('business_hours_schedules', {
      schedule_id: 'schedule-1',
      schedule_name: 'London office',
      timezone: 'Europe/London',
      is_default: true,
      is_24x7: false,
    });
    trx.setData('business_hours_entries', weekdayEntries('08:00', '12:00'));

    const ticket = trx.getData('tickets')[0];
    const explanation = buildSlaDeadlineExplanation({
      ticket,
      auditRows: auditRows(trx),
      currentPolicy: { policyId: 'policy-1', policyName: 'Gold v2' },
      now: new Date('2026-11-02T23:10:00.000Z'),
    });

    const { response, resolution } = explanation.phases;
    expect(response.inputs?.policyName).toBe('Gold');
    expect(response.inputs?.targetMinutes).toBe(60);
    expect(response.inputs?.schedule?.schedule_name).toBe('Sydney office');
    expect(response.inputs?.schedule?.timezone).toBe('Australia/Sydney');
    expect(response.inputs?.schedule?.entries[0].end_time).toBe('17:00');
    expect(response.recordedDueAt).toBe(result.sla_response_due_at!.toISOString());
    expect(resolution.recordedDueAt).toBe(result.sla_resolution_due_at!.toISOString());
    expect(response.gaps).toEqual([]);
    expect(resolution.gaps).toEqual([]);
    expect(response.discrepancies).toEqual([]);
    expect(resolution.discrepancies).toEqual([]);
    expect(explanation.discrepancies).toEqual([]);
    // Today's name is offered only as labelled context.
    expect(explanation.currentPolicy?.policyName).toBe('Gold v2');
  });

  it('records the inputs of priority and policy recalculations too', async () => {
    const trx = seed();
    await startSlaForTicket(trx, 'tenant-1', 'ticket-1', 'client-1', 'board-1', 'priority-1', CREATED_AT);

    await handlePriorityChange(trx, 'tenant-1', 'ticket-1', 'priority-2');
    trx.getData('tickets')[0].priority_id = 'priority-2';
    await handlePolicyChange(trx, 'tenant-1', 'ticket-1', 'policy-1');

    const events = (trx.getData('sla_audit_log') as any[]).map((record) => ({
      type: record.event_type,
      data: JSON.parse(record.event_data),
    }));
    expect(events.map((event) => event.type)).toEqual(['sla_started', 'priority_changed', 'sla_policy_changed']);
    for (const event of events.slice(1)) {
      expect(event.data.effective_inputs).toMatchObject({
        policy_id: 'policy-1',
        priority_id: 'priority-2',
        response_target_minutes: 30,
        resolution_target_minutes: 120,
        calculated_from: CREATED_AT.toISOString(),
        pause_minutes_applied: 0,
        schedule: { timezone: 'Australia/Sydney' },
      });
    }

    const explanation = buildSlaDeadlineExplanation({
      ticket: trx.getData('tickets')[0],
      auditRows: auditRows(trx),
      now: new Date('2026-11-02T23:10:00.000Z'),
    });
    expect(explanation.phases.resolution.inputs?.sourceEventType).toBe('sla_policy_changed');
    expect(explanation.phases.resolution.inputs?.targetMinutes).toBe(120);
    expect(explanation.phases.resolution.discrepancies).toEqual([]);
    expect(explanation.phases.response.discrepancies).toEqual([]);
    expect(explanation.discrepancies).toEqual([]);
  });
});
