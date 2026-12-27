import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MARKETING_EXPIRE_STALE_TARGETS_JOB,
  MARKETING_FLIP_DUE_POSTS_JOB,
  MARKETING_SEND_SEQUENCE_STEPS_JOB,
} from '@alga-psa/marketing/lib/marketingJobContract';

const scheduleCreateMock = vi.fn();
const scheduleUpdateMock = vi.fn();
const scheduleDeleteMock = vi.fn();
const scheduleTriggerMock = vi.fn();
const scheduleListMock = vi.fn();
const connectMock = vi.fn(async () => ({}));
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

vi.mock('@temporalio/client', () => ({
  Connection: {
    connect: connectMock,
  },
  Client: vi.fn(function () { return ({
    withDeadline: (_deadline: number, fn: () => unknown) => fn(),
    schedule: {
      create: scheduleCreateMock,
      getHandle: vi.fn((scheduleId: string) => ({
        update: (updater: (previous: Record<string, unknown>) => unknown) => {
          scheduleUpdateMock(scheduleId, updater({}));
          events.push(`update:${scheduleId}`);
        },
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

const reconcileMock = vi.fn(async () => {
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
  getAdminConnection: vi.fn(async () => ({ schema: { hasTable: vi.fn(async () => false) } })),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: vi.fn((_knex: unknown, context: string) => {
    const rows = context.includes('entra') ? [] : [];
    const query = {
      where: vi.fn(() => query),
      join: vi.fn(() => query),
      whereNull: vi.fn(() => query),
      select: vi.fn(async () => rows),
    };
    return {
      unscoped: vi.fn(() => query),
      tenantJoin: vi.fn(),
    };
  }),
}));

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

    await setupSchedules();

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

  it('reconciles trackers after the maintenance deletion path when enabled', async () => {
    const { setupSchedules } = await import('../setupSchedules');
    vi.stubEnv('ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS', 'true');
    try {
      await setupSchedules();
      expect(reconcileMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        apply: true,
        failedDeletions: new Set(),
        warn: expect.any(Function),
      });
      const deleteEvent = events.indexOf('delete:opportunity-discipline:00000000-0000-4000-8000-000000000001');
      expect(deleteEvent).toBeGreaterThan(-1);
      expect(events.indexOf('reconcile-trackers')).toBeGreaterThan(deleteEvent);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
