import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import knexFactory from 'knex';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MARKETING_EXPIRE_STALE_TARGETS_JOB,
  MARKETING_FLIP_DUE_POSTS_JOB,
  MARKETING_SEND_SEQUENCE_STEPS_JOB,
} from '@alga-psa/marketing/lib/marketingJobContract';

const delayMock = vi.hoisted(() => vi.fn());
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: delayMock,
}));

const describeScheduleMock = vi.fn();
const describeWorkflowMock = vi.fn();
const describeNamespaceMock = vi.fn();
const adminConnectionMock = vi.fn<() => Promise<unknown>>(async () => ({
  schema: { hasTable: vi.fn(async () => false) },
}));
const runningExecutions = new Set<string>();
const scheduleCreateMock = vi.fn();
const scheduleUpdateMock = vi.fn();
const scheduleDeleteMock = vi.fn();
const scheduleTriggerMock = vi.fn();
const scheduleListMock = vi.fn();
const connectMock = vi.fn(async () => ({ close: vi.fn() }));
const events: string[] = [];
const knownScheduleIds = new Set<string>();

const listedScheduleIds = [
  `${MARKETING_FLIP_DUE_POSTS_JOB}:tenant-1`,
  `${MARKETING_EXPIRE_STALE_TARGETS_JOB}:tenant-2`,
  `${MARKETING_SEND_SEQUENCE_STEPS_JOB}:tenant-missing`,
  'marketing-fanout:flip-due-posts',
  'unrelated:schedule',
  'opportunity-discipline:00000000-0000-4000-8000-000000000001',
  'accounting-sync-cycle:00000000-0000-4000-8000-000000000002',
  'recover-comment-publications:00000000-0000-4000-8000-000000000001',
  'maintenance-fanout:opportunity-discipline',
  'maintenance-fanout:accounting-sync-cycle',
];

vi.mock('@temporalio/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('@temporalio/client')>(),
  Connection: {
    connect: connectMock,
  },
  Client: vi.fn(function () { return ({
    withAbortSignal: (_signal: AbortSignal, fn: () => unknown) => fn(),
    withDeadline: (_deadline: number, fn: () => unknown) => fn(),
    options: { namespace: 'fixture' },
    connection: { workflowService: { describeNamespace: describeNamespaceMock } },
    workflow: {
      getHandle: (id: string) => ({ describe: () => describeWorkflowMock(id) }),
      list: async function* ({ query }: { query: string }) {
        for (const id of runningExecutions) {
          if (query.includes(`'${id}'`)) yield { workflowId: 'active-run' };
        }
      },
    },
    schedule: {
      create: scheduleCreateMock,
      getHandle: vi.fn((scheduleId: string) => ({
        update: (updater: (previous: Record<string, unknown>) => unknown) => {
          scheduleUpdateMock(scheduleId, updater({}));
          events.push(`update:${scheduleId}`);
        },
        describe: () => describeScheduleMock(scheduleId),
        delete: () => scheduleDeleteMock(scheduleId),
        trigger: scheduleTriggerMock,
      })),
      list: scheduleListMock,
    },
  }); }),
  ScheduleOverlapPolicy: {
    SKIP: 'SKIP',
  },
}));

const reconcileMock = vi.fn(async (..._args: unknown[]) => {
  events.push('reconcile-trackers');
  return { eligible: 0, retired: 0, present: 0, undrained: 0, failed: 0, changed: 0 };
});

const processDeletionsMock = vi.fn<(
  ...args: Parameters<typeof import('../retireLegacyMaintenanceTrackers.js').processLegacyMaintenanceScheduleDeletions>
) => ReturnType<typeof import('../retireLegacyMaintenanceTrackers.js').processLegacyMaintenanceScheduleDeletions>>();

vi.mock('../retireLegacyMaintenanceTrackers.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../retireLegacyMaintenanceTrackers.js')>(),
  reconcileLegacyMaintenanceTrackers: reconcileMock,
  processLegacyMaintenanceScheduleDeletions: processDeletionsMock,
}));

vi.mock('@ee/lib/integrations/ninjaone/proactiveRefresh', () => ({
  seedNinjaOneProactiveRefreshFromStoredCredentials: vi.fn(),
}));

vi.mock('@alga-psa/db/admin.js', () => ({
  getAdminConnection: adminConnectionMock,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const { tenantDb } = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    tenantDb: vi.fn((knex: Parameters<typeof tenantDb>[0], context: string) => {
      if (typeof knex === 'function' && (!context.startsWith('__') || context === '__legacy_maintenance_trackers__')) return tenantDb(knex, context);
      const query = {
        where: vi.fn(() => query),
        join: vi.fn(() => query),
        whereNull: vi.fn(() => query),
        select: vi.fn(async () => []),
      };
      return {
        unscoped: vi.fn(() => query),
        tenantJoin: vi.fn(),
      };
    }),
  };
});

describe('setupSchedules marketing fan-out cutover', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    describeNamespaceMock.mockResolvedValue({
      namespaceInfo: { id: 'fixture-namespace' },
      config: { workflowExecutionRetentionTtl: { seconds: 259200 } },
    });
    processDeletionsMock.mockImplementation(async () => {
      events.push('process-legacy-deletions');
      return { counts: { retired: 0, deferred: 0, failed: 0 }, failedDeletions: new Set() };
    });
    events.length = 0;
    knownScheduleIds.clear();

    scheduleCreateMock.mockImplementation(async ({ scheduleId }) => {
      events.push(`upsert:${scheduleId}`);
      if (knownScheduleIds.has(scheduleId)) {
        throw { code: 6 };
      }
      knownScheduleIds.add(scheduleId);
    });
    scheduleDeleteMock.mockImplementation(async (scheduleId: string) => {
      events.push(`delete:${scheduleId}`);
      if (scheduleId.endsWith('tenant-missing')) {
        throw { code: 5 };
      }
    });
    scheduleListMock.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        events.push('list');
        for (const scheduleId of listedScheduleIds) {
          yield { scheduleId };
        }
      },
    }));
  });

  it('upserts the exact global schedules before deleting only legacy tenant schedules', async () => {
    const { setupSchedules } = await import('../setupSchedules');

    await setupSchedules();

    expect(scheduleCreateMock.mock.calls.map(([input]) => input).find(({ scheduleId }) => scheduleId === 'maintenance-fanout:date-trigger-scan')).toEqual(expect.objectContaining({
      scheduleId: 'maintenance-fanout:date-trigger-scan',
      spec: { cronExpressions: ['5 * * * *'] },
      action: expect.objectContaining({
        workflowType: expect.any(Function),
        args: [{ jobName: 'date-trigger-scan' }],
        taskQueue: 'tenant-workflows',
      }),
    }));

    const autopaySchedule = scheduleCreateMock.mock.calls
      .map(([input]) => input)
      .find(({ scheduleId }) => scheduleId === 'autopay-reconcile');
    expect(autopaySchedule).toEqual(expect.objectContaining({
      scheduleId: 'autopay-reconcile',
      spec: { cronExpressions: ['0 * * * *'] },
      action: expect.objectContaining({ workflowType: 'autopayReconcileWorkflow', args: [], taskQueue: 'tenant-workflows' }),
    }));
    const marketingCreates = scheduleCreateMock.mock.calls
      .map(([input]) => input)
      .filter(({ scheduleId }) => scheduleId.startsWith('marketing-fanout:'));
    expect(marketingCreates).toEqual([
      expect.objectContaining({
        scheduleId: 'marketing-fanout:flip-due-posts',
        spec: { cronExpressions: ['*/5 * * * *'] },
        action: expect.objectContaining({
          workflowType: expect.any(Function),
          args: [{ jobName: MARKETING_FLIP_DUE_POSTS_JOB }],
          taskQueue: 'tenant-workflows',
          workflowExecutionTimeout: '1h',
        }),
        policies: { overlap: 'SKIP', catchupWindow: '1m' },
      }),
      expect.objectContaining({
        scheduleId: 'marketing-fanout:send-sequence-steps',
        spec: { cronExpressions: ['*/5 * * * *'] },
        action: expect.objectContaining({
          workflowType: expect.any(Function),
          args: [{ jobName: MARKETING_SEND_SEQUENCE_STEPS_JOB }],
          taskQueue: 'tenant-workflows',
          workflowExecutionTimeout: '1h',
        }),
        policies: { overlap: 'SKIP', catchupWindow: '1m' },
      }),
      expect.objectContaining({
        scheduleId: 'marketing-fanout:expire-stale-targets',
        spec: { cronExpressions: ['11 * * * *'] },
        action: expect.objectContaining({
          workflowType: expect.any(Function),
          args: [{ jobName: MARKETING_EXPIRE_STALE_TARGETS_JOB }],
          taskQueue: 'tenant-workflows',
          workflowExecutionTimeout: '1h',
        }),
        policies: { overlap: 'SKIP', catchupWindow: '1m' },
      }),
    ]);

    const firstDelete = events.findIndex((event) => event.startsWith('delete:marketing:'));
    for (const scheduleId of [
      'marketing-fanout:flip-due-posts',
      'marketing-fanout:send-sequence-steps',
      'marketing-fanout:expire-stale-targets',
    ]) {
      expect(events.indexOf(`upsert:${scheduleId}`)).toBeLessThan(firstDelete);
    }
    // Scoped to marketing: setupSchedules also sweeps unrelated retired
    // schedules (premium-trial-expiry), which this cutover test does not own.
    const deletedMarketingScheduleIds = scheduleDeleteMock.mock.calls
      .map(([scheduleId]) => scheduleId)
      .filter((scheduleId: string) => scheduleId.startsWith('marketing'));
    expect(deletedMarketingScheduleIds).toEqual([
      `${MARKETING_FLIP_DUE_POSTS_JOB}:tenant-1`,
      `${MARKETING_EXPIRE_STALE_TARGETS_JOB}:tenant-2`,
      `${MARKETING_SEND_SEQUENCE_STEPS_JOB}:tenant-missing`,
    ]);
  });

  it('updates the same global IDs on repeat setup and tolerates not-found cleanup races', async () => {
    const { setupSchedules } = await import('../setupSchedules');

    await expect(setupSchedules()).resolves.toBeUndefined();
    await expect(setupSchedules()).resolves.toBeUndefined();

    expect(scheduleUpdateMock.mock.calls
      .map(([scheduleId]) => scheduleId)
      .filter((scheduleId) => scheduleId.startsWith('marketing-fanout:')))
      .toEqual([
        'marketing-fanout:flip-due-posts',
        'marketing-fanout:send-sequence-steps',
        'marketing-fanout:expire-stale-targets',
      ]);
    expect(scheduleDeleteMock).toHaveBeenCalledWith(
      `${MARKETING_SEND_SEQUENCE_STEPS_JOB}:tenant-missing`,
    );
  });

  it('converges maintenance fan-outs before starting retirement and the historical sweep', async () => {
    const { setupSchedules } = await import('../setupSchedules');

    const controller = new AbortController();
    vi.stubEnv('ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS', 'true');
    reconcileMock.mockImplementationOnce(async () => {
      events.push('reconcile-trackers');
      controller.abort();
      return { eligible: 0, retired: 0, present: 0, undrained: 0, failed: 0, changed: 0 };
    });
    try {
      await setupSchedules(controller.signal);
    } finally {
      vi.unstubAllEnvs();
    }

    const retirement = events.indexOf('process-legacy-deletions');
    for (const jobName of ['opportunity-discipline', 'accounting-sync-cycle', 'recover-comment-publications']) {
      const upsert = events.indexOf(`upsert:maintenance-fanout:${jobName}`);
      expect(upsert).toBeGreaterThan(-1);
      expect(upsert).toBeLessThan(retirement);
    }
    expect(retirement).toBeLessThan(events.indexOf('reconcile-trackers'));
    expect(scheduleDeleteMock).not.toHaveBeenCalledWith('unrelated:schedule');
  });

  it('runs automatic cutover after fan-out convergence with historical cleanup disabled', async () => {
    const { setupSchedules } = await import('../setupSchedules');
    vi.stubEnv('ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS', 'false');
    try {
      await setupSchedules();
      for (const scheduleId of listedScheduleIds.filter((id) => id.startsWith('maintenance-fanout:'))) {
        expect(events).toContain(`upsert:${scheduleId}`);
        expect(events.indexOf(`upsert:${scheduleId}`)).toBeLessThan(events.indexOf('process-legacy-deletions'));
        expect(scheduleDeleteMock).not.toHaveBeenCalledWith(scheduleId);
      }
      expect(processDeletionsMock).toHaveBeenCalledOnce();
      expect(reconcileMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('retries deferred retirement and sweeps again after a clean pass', async () => {
    const { setupSchedules } = await import('../setupSchedules');
    const controller = new AbortController();
    const drained = { eligible: 2, retired: 2, present: 0, undrained: 0, failed: 0, changed: 0 };
    reconcileMock
      .mockResolvedValueOnce({ ...drained, eligible: 1, retired: 1, undrained: 1 })
      .mockResolvedValueOnce(drained)
      .mockImplementationOnce(async () => {
        controller.abort();
        return drained;
      });
    delayMock.mockResolvedValue(undefined);

    vi.stubEnv('ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS', 'true');
    try {
      await setupSchedules(controller.signal);
      expect(reconcileMock).toHaveBeenCalledTimes(3);
      expect(reconcileMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        apply: true,
        failedDeletions: new Set(),
        signal: controller.signal,
        warn: expect.any(Function),
      });
      expect(delayMock).toHaveBeenNthCalledWith(1, 3_600_000, undefined, { signal: controller.signal, ref: false });
      expect(delayMock).toHaveBeenNthCalledWith(2, 3_600_000, undefined, { signal: controller.signal, ref: false });
    } finally {
      delayMock.mockReset();
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(!process.env.LEGACY_TRACKER_TEST_DATABASE_URL)(
    'retries verified deletions with default settings, including after restart, and gates historical cleanup',
    async () => {
      const { setupSchedules } = await import('../setupSchedules');
      const { ScheduleNotFoundError, WorkflowNotFoundError } = await import('@temporalio/client');
      const retirement = await vi.importActual<typeof import('../retireLegacyMaintenanceTrackers.js')>(
        '../retireLegacyMaintenanceTrackers.js',
      );
      const schema = `schedule_setup_${randomUUID().replaceAll('-', '')}`;
      const connection = process.env.LEGACY_TRACKER_TEST_DATABASE_URL;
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
        const require = createRequire(import.meta.url);
        await require('../../../../server/migrations/20261228000000_create_legacy_maintenance_schedule_deletions.cjs').up(db);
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
