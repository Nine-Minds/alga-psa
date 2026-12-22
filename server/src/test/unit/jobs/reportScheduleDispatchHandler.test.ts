import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runWithTenant: vi.fn(async (_tenant: string, callback: () => Promise<unknown>) => callback()),
  getConnection: vi.fn(),
  transaction: vi.fn(async (run: Function) => run('transaction')),
  resolveEffectiveTimeZone: vi.fn(async () => 'America/New_York'),
  enqueueImmediateJob: vi.fn(async () => ({ jobId: 'job-1', scheduledJobId: null })),
  claimDueSchedules: vi.fn(),
  recordMissedDispatches: vi.fn(async () => 0),
  recoverFailedScheduleEnqueue: vi.fn(async () => undefined),
  computeNextRunAt: vi.fn(() => new Date('2026-03-18T11:00:00Z')),
  unscoped: vi.fn(),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@alga-psa/core/jobEnqueue', () => ({ enqueueImmediateJob: mocks.enqueueImmediateJob }));
vi.mock('@alga-psa/db', () => ({ resolveEffectiveTimeZone: mocks.resolveEffectiveTimeZone }));
vi.mock('@alga-psa/jobs/fanout', () => ({}));
vi.mock('@alga-psa/reporting/lib/schedulable', () => ({
  REPORT_SCHEDULES_TABLE: 'report_schedules',
  REPORT_SCHEDULE_SEND_JOB: 'report-schedule-send',
  claimDueSchedules: (...args: unknown[]) => mocks.claimDueSchedules(...args),
  recordMissedDispatches: mocks.recordMissedDispatches,
  recoverFailedScheduleEnqueue: mocks.recoverFailedScheduleEnqueue,
  computeNextRunAt: mocks.computeNextRunAt,
}));
vi.mock('server/src/lib/db', () => ({ runWithTenant: mocks.runWithTenant }));
vi.mock('server/src/lib/db/db', () => ({ getConnection: mocks.getConnection }));

import {
  reportScheduleDispatchHandler,
  tenantsWithActiveReportSchedules,
} from '../../../lib/jobs/handlers/reportScheduleDispatchHandler';

const TENANT = 'tenant-1';

function row(scheduleId: string, overrides: Record<string, unknown> = {}) {
  return {
    schedule_id: scheduleId,
    send_time: '07:00',
    recurrence: { frequency: 'weekly', weekday: 3 },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.runWithTenant.mockImplementation(async (_tenant: string, callback: () => Promise<unknown>) => callback());
  mocks.getConnection.mockResolvedValue({ transaction: mocks.transaction });
  mocks.resolveEffectiveTimeZone.mockResolvedValue('America/New_York');
  mocks.computeNextRunAt.mockReturnValue(new Date('2026-03-18T11:00:00Z'));
});

describe('reportScheduleDispatchHandler', () => {
  it('enqueues exactly one send per claimed schedule', async () => {
    mocks.claimDueSchedules.mockResolvedValue([row('s-1'), row('s-2')]);

    const summary = await reportScheduleDispatchHandler({ tenantId: TENANT });

    expect(summary).toEqual({ tenantId: TENANT, claimed: 2 });
    expect(mocks.enqueueImmediateJob).toHaveBeenCalledTimes(2);
    expect(mocks.enqueueImmediateJob).toHaveBeenNthCalledWith(1, 'report-schedule-send', {
      tenantId: TENANT,
      scheduleId: 's-1',
      reason: 'schedule',
    });
    expect(mocks.enqueueImmediateJob).toHaveBeenNthCalledWith(2, 'report-schedule-send', {
      tenantId: TENANT,
      scheduleId: 's-2',
      reason: 'schedule',
    });
  });

  it('computes the next occurrence in the TENANT timezone, not the server one', async () => {
    mocks.claimDueSchedules.mockImplementation(
      async (_knex: unknown, _tenant: string, now: Date, nextRunFor: (r: unknown) => Date) => {
        // The claim's advance callback is what the handler hands over; call it
        // the way the store would.
        nextRunFor(row('s-1'));
        expect(now).toBeInstanceOf(Date);
        return [row('s-1')];
      },
    );

    await reportScheduleDispatchHandler({ tenantId: TENANT });

    expect(mocks.computeNextRunAt).toHaveBeenCalledWith(
      { frequency: 'weekly', weekday: 3 },
      '07:00',
      'America/New_York',
      expect.any(Date),
    );
    expect(mocks.claimDueSchedules).toHaveBeenCalledWith(
      expect.anything(), TENANT, expect.any(Date), expect.any(Function), 'America/New_York',
    );
  });

  it('reads a recurrence the driver handed over as text', async () => {
    mocks.claimDueSchedules.mockImplementation(
      async (_knex: unknown, _tenant: string, _now: Date, nextRunFor: (r: unknown) => Date) => {
        nextRunFor(row('s-1', { recurrence: JSON.stringify({ frequency: 'monthly', day: 'last' }) }));
        return [];
      },
    );

    await reportScheduleDispatchHandler({ tenantId: TENANT });

    expect(mocks.computeNextRunAt).toHaveBeenCalledWith(
      { frequency: 'monthly', day: 'last' },
      '07:00',
      'America/New_York',
      expect.any(Date),
    );
  });

  it('enqueues nothing when nothing is due', async () => {
    mocks.claimDueSchedules.mockResolvedValue([]);

    expect(await reportScheduleDispatchHandler({ tenantId: TENANT })).toEqual({ tenantId: TENANT, claimed: 0 });
    expect(mocks.enqueueImmediateJob).not.toHaveBeenCalled();
  });

  it('refuses to run without a tenant', async () => {
    await expect(reportScheduleDispatchHandler({ tenantId: '' })).rejects.toThrow(/Tenant ID is required/);
  });
});

/**
 * The two names have to agree or the enqueue lands on a queue nobody serves —
 * a silent "no handler for job" at every send. Read as source text because
 * registerAllHandlers pulls the whole handler graph.
 */
describe('job name wiring', () => {
  it('registers a handler under the exact name the dispatcher enqueues', async () => {
    const { readFileSync } = await import('node:fs');
    const { REPORT_SCHEDULE_SEND_JOB, REPORT_SCHEDULE_DISPATCH_JOB } = await import(
      '../../../../../packages/reporting/src/lib/schedulable/jobNames'
    );
    const handlers = readFileSync(
      new URL('../../../lib/jobs/registerAllHandlers.ts', import.meta.url),
      'utf8',
    );
    expect(handlers).toContain(`name: '${REPORT_SCHEDULE_SEND_JOB}',`);

    const names = readFileSync(
      new URL('../../../lib/jobs/serverMaintenanceJobNames.ts', import.meta.url),
      'utf8',
    );
    expect(names).toContain(`reportScheduleDispatch: '${REPORT_SCHEDULE_DISPATCH_JOB}',`);
  });

  it('registers the send with the Temporal worker too, or EE never delivers', async () => {
    const { readFileSync } = await import('node:fs');
    const { REPORT_SCHEDULE_SEND_JOB } = await import(
      '../../../../../packages/reporting/src/lib/schedulable/jobNames'
    );
    // registerAllHandlers is the CE half. On EE the runner is Temporal, which
    // resolves handlers from its own map: without a registration there the
    // dispatcher claims the schedule, advances next_run_at, and the send job
    // fails with "No handler registered for job type" — no run row, no error on
    // the schedule, no mail, and a "Next run" that keeps marching forward.
    const worker = readFileSync(
      new URL('../../../../../ee/temporal-workflows/src/activities/job-activities.ts', import.meta.url),
      'utf8',
    );
    expect(worker).toContain(`registerForwardedJobHandler('${REPORT_SCHEDULE_SEND_JOB}')`);
  });
});

describe('tenantsWithActiveReportSchedules', () => {
  it('includes active future schedules so timezone changes are reconciled before their old due time', async () => {
    const seen: Array<[string, unknown]> = [];
    const builder: any = {
      where(column: string | Function, operatorOrValue?: unknown, maybeValue?: unknown) {
        if (typeof column === 'function') { column(builder); return builder; }
        seen.push([column, maybeValue ?? operatorOrValue]);
        return builder;
      },
      orWhere(column: string, value: unknown) {
        seen.push([`or ${column}`, value]);
        return builder;
      },
      whereNotNull(column: string) {
        seen.push(['whereNotNull', column]);
        return builder;
      },
      distinct(column: string) {
        seen.push(['distinct', column]);
        return Promise.resolve([{ tenant: TENANT }]);
      },
    };
    const db = {
      unscoped: (table: string, reason: string) => {
        expect(table).toBe('report_schedules');
        // The unscoped read needs a stated reason; this is the fan-out's.
        expect(reason).toContain('scheduled-report dispatch');
        return builder;
      },
    };

    await expect(tenantsWithActiveReportSchedules(db as never)).resolves.toEqual([{ tenant: TENANT }]);
    expect(seen).toEqual([
      ['is_paused', false],
      ['whereNotNull', 'next_run_at'],
      // A lost send must surface even when its schedule is paused by now.
      ['or dispatch_pending', true],
      ['distinct', 'tenant'],
    ]);
  });
});


it('recovers rejected enqueues and still hands off every other claimed schedule', async () => {
  mocks.claimDueSchedules.mockResolvedValue([row('s-1'), row('s-2'), row('s-3')]);
  mocks.enqueueImmediateJob.mockRejectedValueOnce(new Error('queue unavailable'));
  await reportScheduleDispatchHandler({ tenantId: TENANT });
  expect(mocks.enqueueImmediateJob).toHaveBeenCalledTimes(3);
  expect(mocks.recoverFailedScheduleEnqueue).toHaveBeenCalledWith(
    expect.anything(), TENANT, expect.objectContaining({ schedule_id: 's-1' }),
    new Date('2026-03-18T11:00:00Z'), expect.any(Date), expect.stringContaining('enqueueFailed'),
  );
});

it('keeps the batch in a transaction and does not enqueue on a later claim error', async () => {
  mocks.claimDueSchedules.mockImplementationOnce(async (connection) => {
    expect(connection).toBe('transaction');
    throw new Error('second advance failed');
  });
  await expect(reportScheduleDispatchHandler({ tenantId: TENANT })).rejects.toThrow('second advance failed');
  expect(mocks.enqueueImmediateJob).not.toHaveBeenCalled();
});

it('continues handing off claims even if recovery itself fails', async () => {
  mocks.claimDueSchedules.mockResolvedValueOnce([row('gone'), row('next')]);
  mocks.enqueueImmediateJob.mockRejectedValueOnce(new Error('queue unavailable'));
  mocks.recoverFailedScheduleEnqueue.mockRejectedValueOnce(new Error('history write failed'));
  await expect(reportScheduleDispatchHandler({ tenantId: TENANT })).resolves.toMatchObject({ claimed: 2 });
  expect(mocks.enqueueImmediateJob).toHaveBeenLastCalledWith('report-schedule-send', {
    tenantId: TENANT, scheduleId: 'next', reason: 'schedule',
  });
});

it('records sends that never reported back, and dispatches even if that fails', async () => {
  mocks.claimDueSchedules.mockResolvedValue([row('s-1')]);
  mocks.recordMissedDispatches.mockRejectedValueOnce(new Error('history write failed'));
  await expect(reportScheduleDispatchHandler({ tenantId: TENANT })).resolves.toMatchObject({ claimed: 1 });
  expect(mocks.recordMissedDispatches).toHaveBeenCalledWith(
    'transaction', TENANT, expect.any(Date), expect.stringContaining('scheduledReports.runError.runMissing'),
  );
  expect(mocks.enqueueImmediateJob).toHaveBeenCalledTimes(1);
});
