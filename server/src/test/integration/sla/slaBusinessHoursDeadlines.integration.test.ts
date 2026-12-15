/**
 * SLA business-hours deadline integration tests (plan
 * ee/docs/plans/2026-11-17-sla-business-hours-deadlines, T001–T003).
 *
 * Schedules are written to and read back from Postgres, so entry times arrive
 * as `HH:MM:SS` — the format that made a text comparison classify the closing
 * boundary as open. Every case runs the persisted schedule through BOTH
 * consumers and requires the same instant:
 *   - the application: startSlaForTicket -> tickets.sla_*_due_at
 *   - the SLA worker:  calculateNextWakeTime, fed the schedule exactly as the
 *     'start' backend action hands it to the workflow (JSON round-tripped)
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import type { IBusinessHoursScheduleWithEntries } from '@alga-psa/sla/types';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser, createClient } from '../../../../test-utils/testDataFactory';

// Mock external dependencies
vi.mock('server/src/lib/utils/getSecret', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: async () => '',
  })),
  secretProvider: {
    getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
  },
}));

vi.mock('@alga-psa/core/logger', () => {
  const stub = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return { default: stub, logger: stub };
});

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => {}),
  publishWorkflowEvent: vi.fn(async () => {}),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => {}),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('server/src/lib/eventBus', () => ({
  getEventBus: vi.fn(() => ({
    publish: vi.fn(async () => {}),
  })),
}));

let startSlaForTicket: typeof import('@alga-psa/sla/services').startSlaForTicket;
let handlePriorityChange: typeof import('@alga-psa/sla/services').handlePriorityChange;

type CalculateNextWakeTime = (input: {
  currentTime: string;
  targetMinutes: number;
  schedule: IBusinessHoursScheduleWithEntries;
  pauseMinutes: number;
}) => Promise<string>;

let calculateNextWakeTime: CalculateNextWakeTime;

const tenantTable = (dbOrTrx: Knex | Knex.Transaction, tenant: string, tableName: string) =>
  tenantDb(dbOrTrx, tenant).table(tableName);

interface ScheduleConfig {
  timezone?: string;
  is24x7?: boolean;
  /** Days (0 = Sunday) enabled 08:00–18:00. */
  enabledDays?: number[];
  holidays?: Array<{ date: string; recurring?: boolean }>;
}

const WEEKDAYS = [1, 2, 3, 4, 5];

describe('SLA deadlines across business closing time (real database)', () => {
  let db: Knex;
  let tenantId: string;
  let boardId: string;
  let statusOpenId: string;
  let priorityId: string;
  let otherPriorityId: string;
  let slaPolicyId: string;
  let scheduleId: string;
  let clientId: string;
  let contactId: string;

  const HOOK_TIMEOUT = 180_000;

  async function configureSchedule(config: ScheduleConfig): Promise<void> {
    const enabledDays = config.enabledDays ?? WEEKDAYS;
    await tenantTable(db, tenantId, 'holidays').where({ schedule_id: scheduleId }).delete();
    await tenantTable(db, tenantId, 'business_hours_entries').where({ schedule_id: scheduleId }).delete();
    await tenantTable(db, tenantId, 'business_hours_schedules')
      .where({ schedule_id: scheduleId })
      .update({ timezone: config.timezone ?? 'UTC', is_24x7: config.is24x7 ?? false });
    for (let day = 0; day <= 6; day += 1) {
      await tenantTable(db, tenantId, 'business_hours_entries').insert({
        tenant: tenantId, entry_id: uuidv4(), schedule_id: scheduleId,
        day_of_week: day, start_time: '08:00', end_time: '18:00', is_enabled: enabledDays.includes(day),
      });
    }
    for (const holiday of config.holidays ?? []) {
      await tenantTable(db, tenantId, 'holidays').insert({
        tenant: tenantId, holiday_id: uuidv4(), schedule_id: scheduleId,
        holiday_name: `Holiday ${holiday.date}`, holiday_date: holiday.date, is_recurring: holiday.recurring ?? false,
      });
    }
  }

  async function setTargets(responseMinutes: number, resolutionMinutes: number): Promise<void> {
    await tenantTable(db, tenantId, 'sla_policy_targets')
      .where({ sla_policy_id: slaPolicyId, priority_id: priorityId })
      .update({ response_time_minutes: responseMinutes, resolution_time_minutes: resolutionMinutes });
  }

  async function createTicket(): Promise<string> {
    const ticketId = uuidv4();
    await tenantTable(db, tenantId, 'tickets').insert({
      tenant: tenantId, ticket_id: ticketId, ticket_number: `SLA-${uuidv4().slice(0, 6)}`,
      title: 'Business hours deadline', client_id: clientId, contact_name_id: contactId,
      status_id: statusOpenId, priority_id: priorityId, board_id: boardId,
      entered_at: db.fn.now(), updated_at: db.fn.now(),
    });
    return ticketId;
  }

  const savedTicket = (ticketId: string) =>
    tenantTable(db, tenantId, 'tickets').where({ ticket_id: ticketId }).first();

  /** The schedule as a Temporal activity receives it: plain JSON. */
  const asWorkerInput = (schedule: unknown): IBusinessHoursScheduleWithEntries =>
    JSON.parse(JSON.stringify(schedule));

  const workerWake = (schedule: unknown, createdAt: string, targetMinutes: number) =>
    calculateNextWakeTime({
      currentTime: createdAt, targetMinutes, schedule: asWorkerInput(schedule), pauseMinutes: 0,
    });

  /**
   * Start SLA for a new ticket, then require the persisted deadlines and the
   * worker's 100% wake times to be the same instants.
   */
  async function startAndCompare(createdAt: string, responseMinutes: number, resolutionMinutes: number) {
    await setTargets(responseMinutes, resolutionMinutes);
    const ticketId = await createTicket();
    const result = await db.transaction((trx) => startSlaForTicket(
      trx, tenantId, ticketId, clientId, boardId, priorityId, new Date(createdAt),
    ));
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);

    const startAction = result.backendActions?.find((action) => action.kind === 'start');
    if (!startAction || startAction.kind !== 'start') throw new Error('expected a start backend action');
    const schedule = startAction.schedule;

    const ticket = await savedTicket(ticketId);
    const responseDue = new Date(ticket.sla_response_due_at).toISOString();
    const resolutionDue = new Date(ticket.sla_resolution_due_at).toISOString();

    expect(await workerWake(schedule, createdAt, responseMinutes)).toBe(responseDue);
    expect(await workerWake(schedule, createdAt, resolutionMinutes)).toBe(resolutionDue);

    return { ticketId, schedule, responseDue, resolutionDue };
  }

  beforeAll(async () => {
    process.env.DB_HOST = process.env.DB_HOST || 'localhost';
    process.env.DB_PORT = process.env.DB_PORT || '5432';
    process.env.DB_USER_ADMIN = process.env.DB_USER_ADMIN || 'postgres';
    process.env.DB_PASSWORD_ADMIN = process.env.DB_PASSWORD_ADMIN || 'postpass123';
    process.env.DB_USER_SERVER = process.env.DB_USER_SERVER || 'app_user';
    process.env.DB_PASSWORD_SERVER = process.env.DB_PASSWORD_SERVER || 'postpass123';

    db = await createTestDbConnection();

    ({ startSlaForTicket, handlePriorityChange } = await import('@alga-psa/sla/services'));
    // Load the separately deployed worker as a runtime test fixture, resolving
    // the path at runtime like ampMigrationPipeline.integration.test.ts. A
    // literal module specifier here makes Nx build the EE worker as a CE server
    // dependency (server -> temporal-workflows) and breaks that boundary gate.
    const workerActivitiesPath = fileURLToPath(new URL(
      '../../../../../ee/temporal-workflows/src/activities/sla-activities.ts',
      import.meta.url,
    ));
    ({ calculateNextWakeTime } = await import(workerActivitiesPath));

    tenantId = await createTenant(db, 'SLA Business Hours Deadline Tenant');
    const userId = await createUser(db, tenantId, {
      email: `sla-hours-${uuidv4().slice(0, 8)}@example.com`,
      first_name: 'SLA', last_name: 'Hours', user_type: 'internal',
    });
    clientId = await createClient(db, tenantId, 'SLA Hours Client');

    contactId = uuidv4();
    await tenantTable(db, tenantId, 'contacts').insert({
      tenant: tenantId, contact_name_id: contactId, full_name: 'SLA Hours Contact', client_id: clientId,
      email: `sla-hours-contact-${uuidv4().slice(0, 8)}@example.com`,
      created_at: db.fn.now(), updated_at: db.fn.now(),
    });

    boardId = uuidv4();
    await tenantTable(db, tenantId, 'boards').insert({
      tenant: tenantId, board_id: boardId, board_name: 'SLA Hours Board', description: 'Board for SLA hours tests',
    });

    statusOpenId = uuidv4();
    await tenantTable(db, tenantId, 'statuses').insert({
      tenant: tenantId, status_id: statusOpenId, name: 'Open', is_closed: false, status_type: 'ticket', order_number: 1,
    });

    priorityId = uuidv4();
    otherPriorityId = uuidv4();
    for (const [id, name, order] of [[priorityId, 'High', 1], [otherPriorityId, 'Low', 2]] as const) {
      await tenantTable(db, tenantId, 'priorities').insert({
        tenant: tenantId, priority_id: id, priority_name: name, color: '#808080',
        order_number: order, created_by: userId, created_at: db.fn.now(),
      });
    }

    scheduleId = uuidv4();
    await tenantTable(db, tenantId, 'business_hours_schedules').insert({
      tenant: tenantId, schedule_id: scheduleId, schedule_name: 'Weekdays 08-18', timezone: 'UTC',
      is_default: true, is_24x7: false, created_at: db.fn.now(), updated_at: db.fn.now(),
    });

    slaPolicyId = uuidv4();
    await tenantTable(db, tenantId, 'sla_policies').insert({
      tenant: tenantId, sla_policy_id: slaPolicyId, policy_name: 'Business hours SLA', description: 'Test SLA policy',
      is_default: true, business_hours_schedule_id: scheduleId, created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    for (const id of [priorityId, otherPriorityId]) {
      await tenantTable(db, tenantId, 'sla_policy_targets').insert({
        tenant: tenantId, target_id: uuidv4(), sla_policy_id: slaPolicyId, priority_id: id,
        response_time_minutes: 60, resolution_time_minutes: 480,
        escalation_1_percent: 50, escalation_2_percent: 75, escalation_3_percent: 90,
        is_24x7: false, created_at: db.fn.now(), updated_at: db.fn.now(),
      });
    }
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    await tenantTable(db, tenantId, 'sla_audit_log').where({ tenant: tenantId }).delete().catch(() => undefined);
    await tenantTable(db, tenantId, 'tickets').where({ tenant: tenantId }).delete().catch(() => undefined);
  });

  // T001 -------------------------------------------------------------------
  it('T001: a persisted 08:00–18:00 weekday schedule carries multi-day targets past the first close', async () => {
    await configureSchedule({});

    // The round trip is the point: Postgres returns the times with seconds.
    const entry = await tenantTable(db, tenantId, 'business_hours_entries')
      .where({ schedule_id: scheduleId, day_of_week: 2 }).first();
    expect(entry.start_time).toBe('08:00:00');
    expect(entry.end_time).toBe('18:00:00');

    // 2026-11-17 is a Tuesday. 8h -> Wednesday 13:00; 48h -> next Tuesday 13:00.
    const { responseDue, resolutionDue, ticketId } = await startAndCompare('2026-11-17T15:00:00.000Z', 8 * 60, 48 * 60);
    expect(responseDue).toBe('2026-11-18T13:00:00.000Z');
    expect(resolutionDue).toBe('2026-11-24T13:00:00.000Z');
    expect(new Date((await savedTicket(ticketId)).due_date).toISOString()).toBe('2026-11-24T13:00:00.000Z');
  });

  // T002 -------------------------------------------------------------------
  describe('T002: ticket creation and worker wake time agree', () => {
    it('exact close: a target exhausted at close is due at close; a ticket created at close starts at the next opening', async () => {
      await configureSchedule({});

      const exhausted = await startAndCompare('2026-11-17T15:00:00.000Z', 180, 181);
      expect(exhausted.responseDue).toBe('2026-11-17T18:00:00.000Z');
      expect(exhausted.resolutionDue).toBe('2026-11-18T08:01:00.000Z');

      const createdAtClose = await startAndCompare('2026-11-17T18:00:00.000Z', 60, 600);
      expect(createdAtClose.responseDue).toBe('2026-11-18T09:00:00.000Z');
      expect(createdAtClose.resolutionDue).toBe('2026-11-18T18:00:00.000Z');
    });

    it('after close: the timer starts at the next opening', async () => {
      await configureSchedule({});
      const { responseDue, resolutionDue } = await startAndCompare('2026-11-17T22:30:00.000Z', 60, 660);
      expect(responseDue).toBe('2026-11-18T09:00:00.000Z');
      expect(resolutionDue).toBe('2026-11-19T09:00:00.000Z');
    });

    it('a holiday followed by a weekend is skipped', async () => {
      // Friday 2026-11-20 is a holiday; Thursday 17:00 + 2h -> Monday 09:00.
      await configureSchedule({ holidays: [{ date: '2026-11-20' }] });
      const { responseDue, resolutionDue } = await startAndCompare('2026-11-19T17:00:00.000Z', 120, 660);
      expect(responseDue).toBe('2026-11-23T09:00:00.000Z');
      // 1h Thursday + all 10h of Monday: exhausted exactly at Monday's close.
      expect(resolutionDue).toBe('2026-11-23T18:00:00.000Z');
    });

    it('a DST change inside the span keeps local opening hours', async () => {
      // US spring forward is Sunday 2026-03-08. Friday 17:00 EST (22:00Z) + 2h
      // -> Monday 09:00 EDT (13:00Z, not 14:00Z).
      await configureSchedule({ timezone: 'America/New_York' });
      const { responseDue, resolutionDue } = await startAndCompare('2026-03-06T22:00:00.000Z', 120, 660);
      expect(responseDue).toBe('2026-03-09T13:00:00.000Z');
      // 1h Friday + all 10h of Monday: due at Monday's close, 18:00 EDT.
      expect(resolutionDue).toBe('2026-03-09T22:00:00.000Z');
    });

    it('a fractional threshold carries across close and stays ahead of the stored deadline', async () => {
      await configureSchedule({});
      // One business minute is left on Tuesday. 50% of a 5-minute target is 2.5 minutes.
      const createdAt = '2026-11-17T17:59:00.000Z';
      const { schedule, responseDue, resolutionDue } = await startAndCompare(createdAt, 5, 9);
      expect(responseDue).toBe('2026-11-18T08:04:00.000Z');
      expect(resolutionDue).toBe('2026-11-18T08:08:00.000Z');

      const halfResponse = await workerWake(schedule, createdAt, (5 * 50) / 100);
      expect(halfResponse).toBe('2026-11-18T08:01:30.000Z');
      expect(new Date(halfResponse).getTime()).toBeLessThan(new Date(responseDue).getTime());
      // 20% of 5 minutes is exactly the minute left before close.
      expect(await workerWake(schedule, createdAt, (5 * 20) / 100)).toBe('2026-11-17T18:00:00.000Z');
    });
  });

  // T003 -------------------------------------------------------------------
  describe('T003: 24/7 and unreachable schedules', () => {
    it('24/7 schedules use plain elapsed time', async () => {
      await configureSchedule({ is24x7: true, enabledDays: [] });
      // Saturday 22:00 + 4h / + 48h.
      const { responseDue, resolutionDue } = await startAndCompare('2026-11-21T22:00:00.000Z', 240, 48 * 60);
      expect(responseDue).toBe('2026-11-22T02:00:00.000Z');
      expect(resolutionDue).toBe('2026-11-23T22:00:00.000Z');
    });

    it('an all-disabled persisted schedule fails without persisting a deadline or scheduling a breach', async () => {
      await configureSchedule({ enabledDays: [] });
      await setTargets(60, 480);
      const ticketId = await createTicket();
      const createdAt = '2026-11-17T15:00:00.000Z';

      const result = await db.transaction((trx) => startSlaForTicket(
        trx, tenantId, ticketId, clientId, boardId, priorityId, new Date(createdAt),
      ));
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no reachable business time/);
      expect(result.sla_response_due_at).toBeNull();
      expect(result.sla_resolution_due_at).toBeNull();
      expect(result.backendActions).toBeUndefined();

      const ticket = await savedTicket(ticketId);
      expect(ticket.sla_policy_id).toBeNull();
      expect(ticket.sla_started_at).toBeNull();
      expect(ticket.sla_response_due_at).toBeNull();
      expect(ticket.sla_resolution_due_at).toBeNull();
      expect(ticket.due_date).toBeNull();
      expect(await tenantTable(db, tenantId, 'sla_audit_log').where({ ticket_id: ticketId })).toEqual([]);

      // The worker, given the same persisted schedule, fails the activity
      // non-retryably instead of returning a wake time to breach on.
      const schedule = {
        ...(await tenantTable(db, tenantId, 'business_hours_schedules').where({ schedule_id: scheduleId }).first()),
        entries: await tenantTable(db, tenantId, 'business_hours_entries').where({ schedule_id: scheduleId }),
        holidays: [],
      };
      await expect(workerWake(schedule, createdAt, 60)).rejects.toMatchObject({
        type: 'sla_schedule_unusable',
        nonRetryable: true,
        message: expect.stringMatching(/no reachable business time/),
      });
    });

    it('a priority change against a schedule that became unreachable leaves the stored deadlines untouched', async () => {
      await configureSchedule({});
      const { ticketId, responseDue, resolutionDue } = await startAndCompare('2026-11-17T15:00:00.000Z', 60, 480);

      await configureSchedule({ enabledDays: [] });
      await expect(db.transaction((trx) => handlePriorityChange(
        trx, tenantId, ticketId, otherPriorityId,
      ))).rejects.toThrow(/no reachable business time/);

      const ticket = await savedTicket(ticketId);
      expect(new Date(ticket.sla_response_due_at).toISOString()).toBe(responseDue);
      expect(new Date(ticket.sla_resolution_due_at).toISOString()).toBe(resolutionDue);
    });
  });
});
