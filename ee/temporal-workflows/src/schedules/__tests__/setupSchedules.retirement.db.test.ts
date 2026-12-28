import { randomUUID } from 'node:crypto';
import knexFactory from 'knex';
import { describe, expect, it, vi } from 'vitest';
import {
  adminConnectionMock,
  delayMock,
  describeNamespaceMock,
  describeScheduleMock,
  describeWorkflowMock,
  listedScheduleIds,
  processDeletionsMock,
  reconcileMock,
  resetScheduleMocksBeforeEach,
  runningExecutions,
  scheduleDeleteMock,
  scheduleListMock,
} from './setupSchedules.fixture';
import { migrateTrackerJournal, trackerTestDatabaseConnection } from './trackerDatabaseFixture';

describe('setupSchedules legacy tracker retirement', () => {
  resetScheduleMocksBeforeEach();

  it(
    'retries verified deletions with default settings, including after restart, and gates historical cleanup',
    async () => {
      const { setupSchedules } = await import('../setupSchedules');
      const { ScheduleNotFoundError, WorkflowNotFoundError } = await import('@temporalio/client');
      const retirement = await vi.importActual<typeof import('../retireLegacyMaintenanceTrackers.js')>(
        '../retireLegacyMaintenanceTrackers.js',
      );
      const schema = `schedule_setup_${randomUUID().replaceAll('-', '')}`;
      const connection = trackerTestDatabaseConnection();
      const admin = knexFactory({ client: 'pg', connection });
      const db = knexFactory({ client: 'pg', connection, searchPath: [schema] });
      const scheduleId = listedScheduleIds[5];
      const historicalId = `accounting-sync-cycle:${randomUUID()}`;
      const lostDeleteId = listedScheduleIds[7];
      const schedules = new Set([scheduleId, lostDeleteId]);
      const initialTime = Date.now();
      const closeTimes = new Map([[historicalId, new Date(initialTime - 4 * 3600_000)]]);
      const originalAdminMock = adminConnectionMock.getMockImplementation();
      const originalReconcileMock = reconcileMock.getMockImplementation();
      const firstWorker = new AbortController();
      const restartedWorker = new AbortController();
      const historicalWorker = new AbortController();

      function tracker(id: string, status: 'queued' | 'pending', externalId: string | null = id) {
        const [type, tenant] = id.split(':');
        return {
          tenant, job_id: randomUUID(), type, external_id: externalId, status,
          runner_type: 'temporal', metadata: { recurring: true, singletonKey: id },
        };
      }
      const queued = tracker(scheduleId, 'queued');
      const pending = tracker(scheduleId, 'pending', null);
      const orphan = tracker(historicalId, 'queued');
      const unresolved = tracker(lostDeleteId, 'queued');
      const statuses = () => db('jobs').orderBy('status').pluck('status');
      const unresolvedRow = () => db('jobs').where('job_id', unresolved.job_id).first();
      try {
        await admin.raw('CREATE SCHEMA ??', [schema]);
        await db.raw(`CREATE TABLE jobs (
          tenant uuid, job_id uuid, type text, status text, runner_type text,
          metadata jsonb, external_id text, external_run_id text, updated_at timestamptz,
          PRIMARY KEY (tenant, job_id)
        )`);
        await migrateTrackerJournal(db);
        await db('jobs').insert([queued, pending, orphan, unresolved]);
        const unresolvedBefore = await unresolvedRow();
        adminConnectionMock.mockResolvedValue(db);
        scheduleListMock.mockImplementation(async function* () {
          for (const id of schedules) yield { scheduleId: id };
        });
        scheduleDeleteMock.mockImplementation(async (id: string) => {
          if (!schedules.delete(id)) throw new ScheduleNotFoundError('absent', id);
          if (id === lostDeleteId) throw new Error('delete response lost');
          closeTimes.set(id, new Date());
        });
        describeScheduleMock.mockImplementation(async (id: string) => {
          if (!schedules.has(id)) throw new ScheduleNotFoundError('absent', id);
        });
        describeWorkflowMock.mockImplementation(async (id: string) => {
          const closeTime = closeTimes.get(id.replace('temporal-sys-scheduler:', ''));
          if (!closeTime) throw new WorkflowNotFoundError('missing history', id, undefined);
          return { status: { name: 'TERMINATED' }, closeTime };
        });
        processDeletionsMock.mockImplementation(retirement.processLegacyMaintenanceScheduleDeletions);
        vi.stubEnv('ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS', undefined);
        runningExecutions.add(scheduleId);
        delayMock.mockImplementationOnce(async () => firstWorker.abort());

        await setupSchedules(firstWorker.signal);
        expect(scheduleDeleteMock).toHaveBeenCalledWith(scheduleId);
        expect(schedules.size).toBe(0);
        expect(await statuses()).toEqual(['pending', 'queued', 'queued', 'queued']);
        expect(await db('legacy_maintenance_schedule_deletions').where({ schedule_id: scheduleId }).first()).toMatchObject({
          schedule_id: scheduleId,
          deleted_at: expect.any(Date),
        });

        // Move past the grace window but leave the schedule-linked execution active.
        vi.spyOn(Date, 'now').mockReturnValue(initialTime + 4 * 3600_000);
        delayMock.mockImplementationOnce(async () => {
          expect(await statuses()).toEqual(['pending', 'queued', 'queued', 'queued']);
          runningExecutions.clear();
        }).mockImplementationOnce(async () => restartedWorker.abort());
        await setupSchedules(restartedWorker.signal);
        expect(await statuses()).toEqual(['completed', 'completed', 'queued', 'queued']);
        expect(await db('jobs').where('job_id', orphan.job_id).first()).toMatchObject({ status: 'queued' });
        expect(await db('legacy_maintenance_schedule_deletions')).toMatchObject([
          { schedule_id: lostDeleteId, deleted_at: null },
        ]);
        expect(reconcileMock).not.toHaveBeenCalled();
        expect(scheduleDeleteMock.mock.calls.filter(([id]) => id === scheduleId)).toHaveLength(1);

        vi.stubEnv('ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS', 'true');
        reconcileMock.mockImplementation((...args) =>
          retirement.reconcileLegacyMaintenanceTrackers(...args as Parameters<typeof retirement.reconcileLegacyMaintenanceTrackers>));
        delayMock.mockImplementationOnce(async () => {
          expect(await unresolvedRow()).toEqual(unresolvedBefore);
          // A different namespace cannot process the old receipt, and the
          // hourly fallback has no in-memory deletion failure for this ID.
          describeNamespaceMock.mockResolvedValue({
            namespaceInfo: { id: 'replacement-namespace' },
            config: { workflowExecutionRetentionTtl: { seconds: 259200 } },
          });
        }).mockImplementationOnce(async () => historicalWorker.abort());
        await setupSchedules(historicalWorker.signal);
        expect(reconcileMock).toHaveBeenCalledTimes(2);
        expect(reconcileMock.mock.calls[1][2]).toEqual(expect.objectContaining({ failedDeletions: new Set() }));
        expect(await statuses()).toEqual(['completed', 'completed', 'completed', 'queued']);
        expect(await unresolvedRow()).toEqual(unresolvedBefore);
      } finally {
        firstWorker.abort();
        restartedWorker.abort();
        historicalWorker.abort();
        runningExecutions.clear();
        if (originalAdminMock) adminConnectionMock.mockImplementation(originalAdminMock);
        if (originalReconcileMock) reconcileMock.mockImplementation(originalReconcileMock);
        vi.restoreAllMocks();
        delayMock.mockReset();
        vi.unstubAllEnvs();
        await db.destroy();
        await admin.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
        await admin.destroy();
      }
    },
  );
});
