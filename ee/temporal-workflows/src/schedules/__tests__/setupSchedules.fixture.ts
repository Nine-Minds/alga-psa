import { beforeEach, vi } from 'vitest';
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

export function resetScheduleMocksBeforeEach() {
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

}

export {
  adminConnectionMock,
  delayMock,
  describeNamespaceMock,
  describeScheduleMock,
  describeWorkflowMock,
  events,
  listedScheduleIds,
  processDeletionsMock,
  reconcileMock,
  runningExecutions,
  scheduleCreateMock,
  scheduleDeleteMock,
  scheduleListMock,
  scheduleTriggerMock,
  scheduleUpdateMock,
};
