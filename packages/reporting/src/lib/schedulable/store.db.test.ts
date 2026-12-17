import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createWorkspaceTestDbConnection } from '../../../../db/test-utils/workspaceConnection';
import {
  claimDueSchedules,
  DISPATCH_GRACE_MS,
  findScheduleRow,
  insertScheduleRow,
  listRunsForSchedule,
  recordMissedDispatches,
  recordRunOutcome,
  recoverFailedScheduleEnqueue,
  setSchedulePaused,
  settleDispatch,
  updateScheduleRow,
} from './store';
import { MAX_CONSECUTIVE_FAILURES, type ReportScheduleInput } from './types';

it('claims a committed occurrence once across simultaneous PostgreSQL transactions and recovers a rejected handoff', async () => {
  const db = createWorkspaceTestDbConnection();
  const tenant = randomUUID();
  const now = new Date('2026-12-01T08:00:00Z');
  const next = new Date('2026-12-08T08:00:00Z');
  try {
    await db('tenants').insert({ tenant, client_name: 'Scheduled report claims mc13', email: 'reports-mc13@example.test' });
    const scheduleId = await insertScheduleRow(db, tenant, {
      reportId: 'ticket-workload', name: 'Claims mc13', parameters: { rangeToken: 'last7Days', filters: {} },
      recurrence: { frequency: 'weekly', weekday: 2 }, sendTime: '08:00', formats: { csv: true, pdf: false },
      includeLink: true, recipients: { userIds: [randomUUID()], contactIds: [] },
      ownerUserId: randomUUID(), createdBy: randomUUID(), nextRunAt: now, timeZone: 'UTC',
    });
    const [first, second] = await Promise.all([
      db.transaction((trx) => claimDueSchedules(trx, tenant, now, () => next, 'UTC')),
      db.transaction((trx) => claimDueSchedules(trx, tenant, now, () => next, 'UTC')),
    ]);
    const claimed = [...first, ...second];
    expect(claimed.map((row) => row.schedule_id)).toEqual([scheduleId]);
    expect((await db('report_schedules').where({ tenant, schedule_id: scheduleId }).first()).next_run_at).toEqual(next);
    await recoverFailedScheduleEnqueue(db, tenant, claimed[0], next, now, 'queue unavailable');
    const recovered = await db('report_schedules').where({ tenant, schedule_id: scheduleId }).first();
    expect(recovered.next_run_at).toEqual(new Date(now.getTime() + 60_000));
    expect(recovered.consecutive_failures).toBe(1);
    expect(recovered.last_error).toBe('queue unavailable');
    // Nothing was handed off, so the day is not spent and nothing is awaited.
    expect(recovered).toMatchObject({ last_dispatched_at: null, dispatch_pending: false });
    expect(await db('report_schedule_runs').where({ tenant, schedule_id: scheduleId }).select('status'))
      .toEqual([{ status: 'failed' }]);
  } finally {
    await db('report_schedule_runs').where({ tenant }).del();
    await db('report_schedules').where({ tenant }).del();
    await db('tenants').where({ tenant }).del();
    await db.destroy();
  }
});

/** One weekly schedule in its own tenant, claimed at `now`. */
async function withClaimedSchedule(
  run: (context: { db: ReturnType<typeof createWorkspaceTestDbConnection>; tenant: string; scheduleId: string; input: ReportScheduleInput }) => Promise<void>,
) {
  const db = createWorkspaceTestDbConnection();
  const tenant = randomUUID();
  const input: ReportScheduleInput = {
    reportId: 'ticket-workload', name: 'Dispatch trace mc13', parameters: { rangeToken: 'last7Days', filters: {} },
    recurrence: { frequency: 'weekly', weekday: 2 }, sendTime: '08:00', formats: { csv: true, pdf: false },
    includeLink: true, recipients: { userIds: [randomUUID()], contactIds: [] },
  };
  try {
    await db('tenants').insert({ tenant, client_name: 'Dispatch trace mc13', email: 'trace-mc13@example.test' });
    const scheduleId = await insertScheduleRow(db, tenant, {
      ...input, ownerUserId: randomUUID(), createdBy: randomUUID(), nextRunAt: DISPATCHED, timeZone: 'UTC',
    });
    await db.transaction((trx) => claimDueSchedules(trx, tenant, DISPATCHED, () => new Date('2026-12-08T08:00:00Z'), 'UTC'));
    await run({ db, tenant, scheduleId, input });
  } finally {
    await db('report_schedule_runs').where({ tenant }).del();
    await db('report_schedules').where({ tenant }).del();
    await db('tenants').where({ tenant }).del();
    await db.destroy();
  }
}
const DISPATCHED = new Date('2026-12-01T08:00:00Z');
const AFTER_GRACE = new Date(DISPATCHED.getTime() + DISPATCH_GRACE_MS);

it('records a hand-off that never reported back, once, and only after the grace period', () =>
  withClaimedSchedule(async ({ db, tenant, scheduleId }) => {
    expect(await recordMissedDispatches(db, tenant, new Date(AFTER_GRACE.getTime() - 1), 'missed')).toBe(0);
    const counts = await Promise.all([
      db.transaction((trx) => recordMissedDispatches(trx, tenant, AFTER_GRACE, 'missed')),
      db.transaction((trx) => recordMissedDispatches(trx, tenant, AFTER_GRACE, 'missed')),
    ]);
    expect(counts.sort()).toEqual([0, 1]);
    expect(await findScheduleRow(db, tenant, scheduleId)).toMatchObject({
      dispatch_pending: false, last_dispatched_at: DISPATCHED, last_run_at: DISPATCHED,
      last_error: 'missed', consecutive_failures: 1, is_paused: false,
    });
    expect(await listRunsForSchedule(db, tenant, scheduleId)).toMatchObject([
      { status: 'failed', error: 'missed', startedAt: DISPATCHED.toISOString() },
    ]);
  }));

it('is settled by the cadence run, not by a "send now" in between', () =>
  withClaimedSchedule(async ({ db, tenant, scheduleId }) => {
    const manual = new Date(DISPATCHED.getTime() + 60_000);
    await recordRunOutcome(db, tenant, scheduleId, { ranAt: manual, error: null, settlesDispatch: false });
    expect(await recordMissedDispatches(db, tenant, AFTER_GRACE, 'missed')).toBe(1);
    // The later successful send stays the schedule's headline; history has the gap.
    expect(await findScheduleRow(db, tenant, scheduleId)).toMatchObject({
      last_run_at: manual, last_error: null, consecutive_failures: 0,
    });
    expect(await listRunsForSchedule(db, tenant, scheduleId)).toHaveLength(1);
  }));

it('expects nothing more once the send job has answered', () =>
  withClaimedSchedule(async ({ db, tenant, scheduleId }) => {
    await recordRunOutcome(db, tenant, scheduleId, { ranAt: DISPATCHED, error: null, settlesDispatch: true });
    expect(await recordMissedDispatches(db, tenant, AFTER_GRACE, 'missed')).toBe(0);
    await db('report_schedules').where({ tenant, schedule_id: scheduleId }).update({ dispatch_pending: true });
    await settleDispatch(db, tenant, scheduleId);
    expect(await recordMissedDispatches(db, tenant, AFTER_GRACE, 'missed')).toBe(0);
  }));

it('starts the failure count afresh on resume and on edit, but not on pause', () =>
  withClaimedSchedule(async ({ db, tenant, scheduleId, input }) => {
    const fail = () => db('report_schedules').where({ tenant, schedule_id: scheduleId })
      .update({ consecutive_failures: MAX_CONSECUTIVE_FAILURES });
    const failures = async () => (await findScheduleRow(db, tenant, scheduleId))!.consecutive_failures;
    await fail();
    await setSchedulePaused(db, tenant, scheduleId, { isPaused: true, reason: 'too_many_failures' });
    expect(await failures()).toBe(MAX_CONSECUTIVE_FAILURES);
    await setSchedulePaused(db, tenant, scheduleId, { isPaused: false, reason: null });
    expect(await failures()).toBe(0);

    await fail();
    const before = await findScheduleRow(db, tenant, scheduleId);
    await db.transaction(async (trx) => {
      await findScheduleRow(trx, tenant, scheduleId, { forUpdate: true });
      await updateScheduleRow(trx, tenant, scheduleId, { ...input, name: 'Renamed', updatedBy: randomUUID() });
    });
    expect(await findScheduleRow(db, tenant, scheduleId)).toMatchObject({
      name: 'Renamed', consecutive_failures: 0, next_run_at: before!.next_run_at,
    });
  }));
