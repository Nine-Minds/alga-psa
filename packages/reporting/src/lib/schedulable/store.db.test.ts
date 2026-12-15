import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createWorkspaceTestDbConnection } from '../../../../db/test-utils/workspaceConnection';
import { claimDueSchedules, insertScheduleRow, recoverFailedScheduleEnqueue } from './store';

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
    expect(await db('report_schedule_runs').where({ tenant, schedule_id: scheduleId }).select('status'))
      .toEqual([{ status: 'failed' }]);
  } finally {
    await db('report_schedule_runs').where({ tenant }).del();
    await db('report_schedules').where({ tenant }).del();
    await db('tenants').where({ tenant }).del();
    await db.destroy();
  }
});
