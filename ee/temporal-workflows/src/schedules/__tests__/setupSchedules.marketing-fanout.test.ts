import { randomUUID } from 'node:crypto';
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
const adminConnectionMock = vi.fn<() => Promise<unknown>>(async () => ({
  schema: { hasTable: vi.fn(async () => false) },
}));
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
    workflow: {
      getHandle: (id: string) => ({ describe: () => describeWorkflowMock(id) }),
      list: async function* () {},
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

vi.mock('../retireLegacyMaintenanceTrackers.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../retireLegacyMaintenanceTrackers.js')>(),
  reconcileLegacyMaintenanceTrackers: reconcileMock,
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

  it('replaces server-upserted per-tenant schedules with global fan-outs, deleting them only afterwards', async () => {
    const { setupSchedules } = await import('../setupSchedules');

    const controller = new AbortController();
    vi.stubEnv('ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS', 'true');
    reconcileMock.mockImplementationOnce(async () => {
      controller.abort();
      return { eligible: 0, retired: 0, present: 0, undrained: 0, failed: 0, changed: 0 };
    });
    try {
      await setupSchedules(controller.signal);
    } finally {
      vi.unstubAllEnvs();
    }

    const deleted = scheduleDeleteMock.mock.calls.map(([scheduleId]) => scheduleId as string);
    expect(deleted).toEqual(expect.arrayContaining([
      'opportunity-discipline:00000000-0000-4000-8000-000000000001',
      'accounting-sync-cycle:00000000-0000-4000-8000-000000000002',
      'recover-comment-publications:00000000-0000-4000-8000-000000000001',
    ]));
    expect(deleted.filter((scheduleId) => scheduleId.startsWith('maintenance-fanout:'))).toEqual([
      'maintenance-fanout:portable-restore-upload-cleanup',
    ]);
    expect(deleted).not.toContain('unrelated:schedule');

    const firstLegacyDelete = events.indexOf('delete:opportunity-discipline:00000000-0000-4000-8000-000000000001');
    for (const jobName of ['opportunity-discipline', 'accounting-sync-cycle', 'recover-comment-publications']) {
      const upsert = events.indexOf(`upsert:maintenance-fanout:${jobName}`);
      expect(upsert).toBeGreaterThan(-1);
      expect(upsert).toBeLessThan(firstLegacyDelete);
    }
  });

  it('deletes legacy schedules after fan-out convergence with tracker writes disabled', async () => {
    const { setupSchedules } = await import('../setupSchedules');
    vi.stubEnv('ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS', 'false');
    try {
      await setupSchedules();
      expect(scheduleDeleteMock).toHaveBeenCalledWith(listedScheduleIds[5]);
      for (const scheduleId of listedScheduleIds.filter((id) => id.startsWith('maintenance-fanout:'))) {
        expect(events).toContain(`upsert:${scheduleId}`);
        expect(events.indexOf(`upsert:${scheduleId}`)).toBeLessThan(events.indexOf(`delete:${listedScheduleIds[5]}`));
        expect(scheduleDeleteMock).not.toHaveBeenCalledWith(scheduleId);
      }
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
    'reconciles schedules deleted before activation and newly deleted schedules once drained',
    async () => {
      const { setupSchedules } = await import('../setupSchedules');
      const { ScheduleNotFoundError } = await import('@temporalio/client');
      const { reconcileLegacyMaintenanceTrackers } = await vi.importActual<typeof import('../retireLegacyMaintenanceTrackers.js')>(
        '../retireLegacyMaintenanceTrackers.js',
      );
      const controller = new AbortController();
      const schema = `schedule_setup_${randomUUID().replaceAll('-', '')}`;
      const connection = process.env.LEGACY_TRACKER_TEST_DATABASE_URL;
      const admin = knexFactory({ client: 'pg', connection });
      const db = knexFactory({ client: 'pg', connection, searchPath: [schema] });
      const existingSchedule = listedScheduleIds[5];
      const historicalSchedule = `accounting-sync-cycle:${randomUUID()}`;
      const schedules = new Set([historicalSchedule]);
      try {
        await admin.raw('CREATE SCHEMA ??', [schema]);
        await db.raw(`CREATE TABLE jobs (
          tenant uuid, job_id uuid, type text, status text, runner_type text,
          metadata jsonb, external_id text, external_run_id text, updated_at timestamptz,
          PRIMARY KEY (tenant, job_id)
        )`);
        await db('jobs').insert([existingSchedule, historicalSchedule].map((scheduleId) => {
          const [type, tenant] = scheduleId.split(':');
          return {
            tenant, job_id: randomUUID(), type, external_id: scheduleId, status: 'queued',
            runner_type: 'temporal', metadata: { recurring: true, singletonKey: scheduleId },
          };
        }));
        adminConnectionMock.mockResolvedValue(db);
        scheduleListMock.mockImplementation(async function* () {
          for (const scheduleId of schedules) yield { scheduleId };
        });
        scheduleDeleteMock.mockImplementation(async (scheduleId: string) => {
          schedules.delete(scheduleId);
        });
        describeScheduleMock.mockImplementation(async (scheduleId: string) => {
          if (!schedules.has(scheduleId)) throw new ScheduleNotFoundError('absent', scheduleId);
        });
        vi.stubEnv('ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS', 'false');
        await setupSchedules();
        expect(scheduleDeleteMock).toHaveBeenCalledWith(historicalSchedule);
        expect(await db('jobs').pluck('status')).toEqual(['queued', 'queued']);
        schedules.add(existingSchedule);

        let passes = 0;
        describeWorkflowMock.mockImplementation(async (id: string) => ({
          status: { name: 'TERMINATED' },
          closeTime: new Date(Date.now() - (passes || !id.endsWith(existingSchedule) ? 4 * 3600_000 : 0)),
        }));
        const outcomes: Array<{ retired: number; undrained: number }> = [];
        reconcileMock.mockImplementation(async (...args) => {
          const result = await reconcileLegacyMaintenanceTrackers(...args as Parameters<typeof reconcileLegacyMaintenanceTrackers>);
          outcomes.push(result);
          if (++passes === 2) controller.abort();
          return result;
        });
        delayMock.mockResolvedValueOnce(undefined).mockImplementation(async () => controller.abort());
        vi.stubEnv('ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS', 'true');

        await setupSchedules(controller.signal);

        expect(scheduleDeleteMock).toHaveBeenCalledWith(existingSchedule);
        expect(outcomes).toMatchObject([{ retired: 1, undrained: 1 }, { retired: 1, undrained: 0 }]);
        expect(await db('jobs').pluck('status')).toEqual(['completed', 'completed']);
      } finally {
        controller.abort();
        adminConnectionMock.mockReset();
        delayMock.mockReset();
        reconcileMock.mockReset();
        vi.unstubAllEnvs();
        await db.destroy();
        await admin.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
        await admin.destroy();
      }
    },
  );

});
