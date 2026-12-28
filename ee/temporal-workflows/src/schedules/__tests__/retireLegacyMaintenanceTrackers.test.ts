import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Client, Connection, ScheduleNotFoundError, WorkflowNotFoundError, type WorkflowHandle } from '@temporalio/client';
import knexFactory, { type Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteLegacyMaintenanceSchedules,
  isLegacyMaintenanceSchedule,
  processLegacyMaintenanceScheduleDeletions,
  reconcileLegacyMaintenanceTrackers,
} from '../retireLegacyMaintenanceTrackers';

const jobName = 'opportunity-discipline';
const tenant = randomUUID();
const otherTenant = randomUUID();
const scheduleId = `${jobName}:${tenant}`;
const notFound = () => new ScheduleNotFoundError('schedule not found', scheduleId);
const oldScheduler = () => ({ status: { name: 'TERMINATED' }, closeTime: new Date(Date.now() - 4 * 60 * 60 * 1000) });
const activeRun = 'active-execution';
const namespaceId = 'fixture-namespace';
const deletionTable = 'legacy_maintenance_schedule_deletions';

function temporalFixture() {
  const present = new Set<string>();
  const running = new Set<string>();
  const describeSchedule = vi.fn(async (id: string) => {
    if (!present.has(id)) throw notFound();
  });
  const deleteSchedule = vi.fn(async (id: string) => {
    if (!present.delete(id)) throw notFound();
  });
  const describeWorkflow = vi.fn(async (_id: string) => oldScheduler());
  const describeNamespace = vi.fn(async () => ({
    namespaceInfo: { id: namespaceId },
    config: { workflowExecutionRetentionTtl: { seconds: 86400 } },
  }));
  const client = {
    options: { namespace: 'test' },
    connection: { workflowService: { describeNamespace } },
    withDeadline: (_deadline: number, call: () => unknown) => call(),
    schedule: {
      getHandle: (id: string) => ({ describe: () => describeSchedule(id), delete: () => deleteSchedule(id) }),
      async *list() {
        for (const id of present) yield { scheduleId: id };
      },
    },
    workflow: {
      getHandle: (id: string) => ({ describe: () => describeWorkflow(id) }),
      async *list({ query }: { query: string }) {
        for (const id of running) {
          if (query.includes(`'${id}'`)) yield { workflowId: activeRun };
        }
      },
    },
  } as unknown as Client;
  return { client, present, running, describeSchedule, deleteSchedule, describeWorkflow, describeNamespace };
}

it('recognizes only an allowlisted legacy job with one canonical tenant UUID', () => {
  expect(isLegacyMaintenanceSchedule(scheduleId)).toBe(true);
  for (const id of [`${jobName}:some-tenant`, `${scheduleId}:extra`, `other:${tenant}`, `maintenance-fanout:${jobName}`]) {
    expect(isLegacyMaintenanceSchedule(id)).toBe(false);
  }
});

const temporalAddress = process.env.LEGACY_TRACKER_TEST_TEMPORAL_ADDRESS;
it.skipIf(!temporalAddress)('observes an active scheduled execution after deletion on local Temporal', async () => {
  const connection = await Connection.connect({ address: temporalAddress });
  const client = new Client({ connection, namespace: process.env.LEGACY_TRACKER_TEST_TEMPORAL_NAMESPACE ?? 'default' });
  const id = `retirement-test-${randomUUID()}`;
  let created = false;
  let execution: WorkflowHandle | undefined;
  try {
    const description = await connection.workflowService.describeNamespace({ namespace: client.options.namespace });
    expect(Number(description.config?.workflowExecutionRetentionTtl?.seconds)).toBeGreaterThan(3 * 3600);
    const handle = await client.schedule.create({
      scheduleId: id,
      spec: { intervals: [{ every: '1d' }] },
      state: { paused: true },
      action: { type: 'startWorkflow', workflowType: 'retirementProbe', taskQueue: id, workflowExecutionTimeout: '30s' },
    });
    created = true;
    await handle.trigger();
    await vi.waitFor(async () => {
      const query = `TemporalScheduledById = '${id}' AND ExecutionStatus = 'Running'`;
      for await (const entry of client.workflow.list({ query })) {
        execution = client.workflow.getHandle(entry.workflowId, entry.runId);
      }
      expect(execution).toBeDefined();
    }, { timeout: 10_000, interval: 250 });
    await handle.delete();
    await expect(handle.describe()).rejects.toThrow(ScheduleNotFoundError);
    const scheduler = await client.workflow.getHandle(`temporal-sys-scheduler:${id}`).describe();
    expect(scheduler.status.name).toBe('TERMINATED');
    expect(scheduler.closeTime).toBeInstanceOf(Date);
    expect((await execution?.describe())?.status.name).toBe('RUNNING');
  } finally {
    await Promise.allSettled([
      created && client.schedule.getHandle(id).delete(),
      execution?.terminate('Disposable retirement test fixture'),
    ]);
    await connection.close();
  }
});

const connectionString = process.env.LEGACY_TRACKER_TEST_DATABASE_URL;
describe.skipIf(!connectionString)('legacy tracker data migration on PostgreSQL', () => {
  const schema = `retire_tracker_${randomUUID().replaceAll('-', '')}`;
  const jobMigrations = [
    '20250122213222_create_generic_job_tables.cjs',
    '20250124225833_add_job_status_values.cjs',
    '20251130000000_add_job_runner_metadata.cjs',
  ];
  let admin: Knex;
  let db: Knex;
  let temporal: ReturnType<typeof temporalFixture>;
  const warn = vi.fn();

  beforeAll(async () => {
    admin = knexFactory({ client: 'pg', connection: connectionString });
    await admin.raw('CREATE SCHEMA ??', [schema]);
    db = knexFactory({ client: 'pg', connection: connectionString, searchPath: [schema] });
    await db.raw('CREATE TABLE users (tenant uuid, user_id uuid, PRIMARY KEY (tenant, user_id))');
    const require = createRequire(import.meta.url);
    for (const migration of jobMigrations) {
      await require(`../../../../../server/migrations/${migration}`).up(db);
    }
    const deletionMigration = require('../../../../server/migrations/20261228000000_create_legacy_maintenance_schedule_deletions.cjs');
    await deletionMigration.up(db);
    await deletionMigration.up(db);
  });

  afterAll(async () => {
    await db?.destroy();
    if (admin) {
      await admin.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
      await admin.destroy();
    }
  });

  beforeEach(async () => {
    await db(deletionTable).delete();
    await db('job_details').delete();
    await db('jobs').delete();
    temporal = temporalFixture();
    warn.mockClear();
  });

  async function insert(overrides: Record<string, unknown> = {}) {
    const rowTenant = (overrides.tenant ?? tenant) as string;
    const userId = randomUUID();
    const jobId = randomUUID();
    await db('users').insert({ tenant: rowTenant, user_id: userId });
    await db('jobs').insert({
      tenant: rowTenant,
      user_id: userId,
      job_id: jobId,
      status: 'queued',
      type: jobName,
      external_id: `${jobName}:${rowTenant}`,
      runner_type: 'temporal',
      metadata: { recurring: true, singletonKey: `${jobName}:${rowTenant}`, interval: '0 7 * * *' },
      ...overrides,
    });
    return jobId;
  }

  const read = (id: string) => db('jobs').where('job_id', id).first();
  const reconcile = (apply = true, failedDeletions?: ReadonlySet<string>) =>
    reconcileLegacyMaintenanceTrackers(db, temporal.client, { apply, failedDeletions, warn });

  it('previews, retires across tenants, preserves metadata and details, and replays without changes', async () => {
    const queued = await insert();
    const pending = await insert({ tenant: otherTenant, status: 'pending', external_id: null });
    await db('job_details').insert({
      tenant, job_id: queued, step_name: 'execution_completed', status: 'completed',
    });
    expect(await reconcile(false)).toMatchObject({ eligible: 2, retired: 0 });
    expect((await read(queued)).status).toBe('queued');

    expect(await reconcile()).toMatchObject({ retired: 2 });
    const completed = await read(queued);
    expect(completed).toMatchObject({
      status: 'completed',
      external_id: null,
      metadata: {
        recurring: true,
        singletonKey: scheduleId,
        interval: '0 7 * * *',
        retiredLegacyMaintenanceTracker: {
          reason: 'legacy-temporal-maintenance-schedule-retired',
          retiredAt: expect.any(String),
        },
      },
    });
    expect((await read(pending)).status).toBe('completed');
    expect(await db('job_details').where({ tenant, job_id: queued })).toHaveLength(1);
    expect(await reconcile()).toMatchObject({ eligible: 0, retired: 0 });
    expect(await read(queued)).toEqual(completed);
  });

  it('preserves a present schedule during historical reconciliation', async () => {
    const id = await insert();
    temporal.present.add(scheduleId);
    expect(await reconcile()).toMatchObject({ present: 1, retired: 0 });
    expect((await read(id)).status).toBe('queued');
  });

  it('preserves trackers after an ambiguous delete and retries even when the schedule is already absent', async () => {
    const id = await insert();
    temporal.present.add(scheduleId);
    temporal.deleteSchedule.mockImplementationOnce(async () => {
      temporal.present.delete(scheduleId);
      throw new Error('deadline exceeded');
    });
    const failures = await deleteLegacyMaintenanceSchedules(db, temporal.client, namespaceId, warn);
    expect(await reconcile(true, failures)).toMatchObject({ retired: 0, failed: 1 });
    expect((await read(id)).status).toBe('queued');
    temporal.describeSchedule.mockRejectedValueOnce(new Error('permission denied'));
    expect(await reconcile()).toMatchObject({ retired: 0, undrained: 1 });
    expect((await processDeletions()).counts).toMatchObject({ retired: 0, failed: 1 });
  });

  it('preserves indexed running work, known workflow IDs and forwarded work', async () => {
    const id = await insert({ metadata: { recurring: true, singletonKey: scheduleId, workflowId: activeRun } });
    const forwarded = await insert({
      metadata: { recurring: true, singletonKey: scheduleId, serverExecution: { status: 'queued' } },
    });
    temporal.running.add(scheduleId);
    expect(await reconcile()).toMatchObject({ undrained: 2, retired: 0 });
    temporal.running.clear();
    temporal.describeWorkflow.mockImplementation(async (workflowId) => workflowId === activeRun
      ? { ...oldScheduler(), status: { name: 'RUNNING' } }
      : oldScheduler());
    expect(await reconcile()).toMatchObject({ undrained: 2, retired: 0 });
    expect((await read(id)).status).toBe('queued');
    expect((await read(forwarded)).status).toBe('queued');
  });

  it('requires adequate retention to interpret a scheduler history that was not found', async () => {
    await insert();
    temporal.describeWorkflow.mockRejectedValue(new WorkflowNotFoundError('not found', scheduleId, undefined));
    temporal.describeNamespace.mockResolvedValueOnce({
      config: { workflowExecutionRetentionTtl: { seconds: 60 } },
    });
    expect(await reconcile()).toMatchObject({ undrained: 1, retired: 0 });
    expect(await reconcile()).toMatchObject({ retired: 1 });
  });

  it('leaves different job identities, one-offs, non-Temporal and terminal trackers unchanged', async () => {
    const ids = await Promise.all([
      insert({ tenant: otherTenant, external_id: scheduleId, metadata: { recurring: true, singletonKey: scheduleId } }),
      insert({ metadata: { recurring: true, singletonKey: `${scheduleId}:suffix` } }),
      insert({ type: 'unrelated', external_id: `unrelated:${tenant}`, metadata: { recurring: true, singletonKey: `unrelated:${tenant}` } }),
      insert({ external_id: `maintenance-fanout:${jobName}` }),
      insert({ metadata: { recurring: 'true', singletonKey: scheduleId } }),
      insert({ metadata: { singletonKey: scheduleId } }),
      insert({ runner_type: 'pgboss' }),
      insert({ external_run_id: randomUUID() }),
      insert({ status: 'completed' }),
      insert({ status: 'active' }),
      insert({ status: 'processing' }),
      insert({ external_id: null }),
    ]);
    const before = await Promise.all(ids.map(read));
    expect(await reconcile()).toMatchObject({ eligible: 0, retired: 0 });
    expect(await Promise.all(ids.map(read))).toEqual(before);
  });

  it('retries historical retirement after a database failure', async () => {
    const id = await insert();
    // Reject this transaction without changing the row or the schedule state.
    const transaction = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('connection lost'));
    try {
      expect(await reconcile()).toMatchObject({ retired: 0, failed: 1 });
    } finally {
      transaction.mockRestore();
    }
    expect((await read(id)).status).toBe('queued');
    expect(await reconcile()).toMatchObject({ retired: 1 });
  });

  const processDeletions = () => processLegacyMaintenanceScheduleDeletions(db, temporal.client, {
    signal: new AbortController().signal,
    warn,
  });

  it('leaves jobs and the schedule in place when deletion fails or the pre-delete write fails', async () => {
    const id = await insert();
    temporal.present.add(scheduleId);
    temporal.deleteSchedule.mockRejectedValueOnce(new Error('permission denied'));
    expect((await processDeletions()).counts).toMatchObject({ retired: 0, failed: 1 });
    expect(await db(deletionTable).first()).toMatchObject({ deleted_at: null });
    expect((await read(id)).status).toBe('queued');

    // A failed INSERT must never allow the schedule to be deleted.
    temporal.deleteSchedule.mockClear();
    await db.schema.renameTable(deletionTable, 'unavailable_journal');
    try {
      await expect(processDeletions()).rejects.toThrow(deletionTable);
      expect(temporal.deleteSchedule).not.toHaveBeenCalled();
      expect(temporal.present.has(scheduleId)).toBe(true);
      expect((await read(id)).status).toBe('queued');
    } finally {
      await db.schema.renameTable('unavailable_journal', deletionTable);
    }
  });

  it('recovers a lost delete response only when history confirms the live schedule closed', async () => {
    const queued = await insert();
    const pending = await insert({ status: 'pending', external_id: null });
    const other = await insert({ tenant: otherTenant });
    const global = `maintenance-fanout:${jobName}`;
    temporal.present.add(scheduleId);
    temporal.present.add(global);
    temporal.deleteSchedule.mockImplementationOnce(async () => {
      temporal.present.delete(scheduleId);
      throw new Error('delete committed, connection lost before acknowledgment');
    });
    expect((await processDeletions()).counts).toMatchObject({ retired: 0, failed: 1 });
    const observation = await db(deletionTable).first();
    expect(observation).toMatchObject({ schedule_id: scheduleId, deleted_at: null });
    expect(temporal.present.has(global)).toBe(true);

    // The absent scheduler history is inside a namespace with 24-hour retention.
    temporal.describeWorkflow.mockRejectedValue(new WorkflowNotFoundError('not found', scheduleId, undefined));
    expect((await processDeletions()).counts).toMatchObject({ retired: 0, failed: 1 });
    const before = await Promise.all([read(queued), read(pending)]);
    expect(await reconcile(false)).toMatchObject({ eligible: 1, retired: 0, undrained: 2 });
    expect(await reconcile()).toMatchObject({ eligible: 1, retired: 1, undrained: 2 });
    expect(await Promise.all([read(queued), read(pending)])).toEqual(before);
    expect((await read(other)).status).toBe('completed');

    // Stale closure and a replacement namespace also fail closed.
    temporal.describeWorkflow.mockImplementation(async () => oldScheduler());
    expect((await processDeletions()).counts).toMatchObject({ retired: 0, failed: 1 });
    temporal.describeNamespace.mockResolvedValueOnce({
      namespaceInfo: { id: 'replacement-namespace' },
      config: { workflowExecutionRetentionTtl: { seconds: 86400 } },
    });
    expect((await processDeletions()).counts).toMatchObject({ retired: 0 });

    const closeTime = new Date(observation.observed_at.getTime() + 100);
    temporal.describeWorkflow.mockResolvedValue({ ...oldScheduler(), closeTime });
    expect((await processDeletions()).counts).toMatchObject({ retired: 0, deferred: 1 });
    expect(await db(deletionTable).first()).toMatchObject({ deleted_at: closeTime });
    expect((await read(queued)).status).toBe('queued');
    expect(await reconcile()).toMatchObject({ eligible: 0, retired: 0, undrained: 2 });

    const clock = vi.spyOn(Date, 'now').mockReturnValue(closeTime.getTime() + 4 * 3600_000);
    try {
      // Both workers may read the same record. The row comparison makes updates idempotent.
      const passes = await Promise.all([processDeletions(), processDeletions()]);
      expect(passes.reduce((total, { counts }) => total + counts.retired, 0)).toBe(2);
      expect(await db(deletionTable)).toHaveLength(0);
      expect((await read(queued)).status).toBe('completed');
      expect((await read(pending)).status).toBe('completed');
      expect(await reconcile()).toMatchObject({ eligible: 0, retired: 0 });
    } finally {
      clock.mockRestore();
    }
  });

  it('rechecks preview eligibility when a journal record arrives during Temporal verification', async () => {
    const id = await insert();
    temporal.describeWorkflow.mockImplementationOnce(async () => {
      await db(deletionTable).insert({ namespace_id: namespaceId, schedule_id: scheduleId, observed_at: new Date() });
      return oldScheduler();
    });
    expect(await reconcile(false)).toMatchObject({ eligible: 0, retired: 0, undrained: 1 });
    expect((await read(id)).status).toBe('queued');
  });

  it('waits for a concurrent journal insert before finalizing historical retirement', async () => {
    const id = await insert();
    const before = await read(id);
    const writer = await db.transaction();
    temporal.describeWorkflow.mockImplementationOnce(async () => {
      await writer(deletionTable).insert({ namespace_id: namespaceId, schedule_id: scheduleId, observed_at: new Date() });
      return oldScheduler();
    });

    const applying = reconcile();
    try {
      await vi.waitFor(async () => {
        const { rows } = await db.raw(`
          SELECT 1 FROM pg_locks
          WHERE relation = to_regclass(?) AND mode = 'ShareLock' AND NOT granted
        `, [deletionTable]);
        expect(rows).toHaveLength(1);
      });
      expect(await read(id)).toEqual(before);
      await writer.commit();
      expect(await applying).toMatchObject({ eligible: 0, retired: 0, undrained: 1 });
      expect(await read(id)).toEqual(before);
    } finally {
      if (!writer.isCompleted()) await writer.rollback();
      await applying;
    }
  });

  it('invalidates an old receipt when the same schedule is observed live again', async () => {
    const id = await insert();
    const oldReceipt = new Date(Date.now() - 25 * 3600_000);
    await db(deletionTable).insert({
      namespace_id: namespaceId, schedule_id: scheduleId, observed_at: oldReceipt, deleted_at: oldReceipt,
    });
    temporal.present.add(scheduleId);
    temporal.deleteSchedule.mockImplementationOnce(async () => {
      temporal.present.delete(scheduleId);
      throw new Error('new delete response lost');
    });
    temporal.describeWorkflow.mockRejectedValue(new WorkflowNotFoundError('not found', scheduleId, undefined));

    expect((await processDeletions()).counts).toMatchObject({ retired: 0, failed: 1 });
    expect(await db(deletionTable).first()).toMatchObject({ deleted_at: null });
    expect((await processDeletions()).counts).toMatchObject({ retired: 0, failed: 1 });
    expect((await read(id)).status).toBe('queued');
  });

  it('uses a durable receipt after normal retention expires and still checks running visibility', async () => {
    const id = await insert();
    temporal.present.add(scheduleId);
    temporal.describeWorkflow.mockRejectedValue(new WorkflowNotFoundError('not found', scheduleId, undefined));
    expect((await processDeletions()).counts).toMatchObject({ retired: 0, failed: 1 });
    const { deleted_at: deletedAt } = await db(deletionTable).first();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deletedAt.getTime() + 25 * 3600_000);
    try {
      temporal.running.add(scheduleId);
      expect((await processDeletions()).counts).toMatchObject({ retired: 0, deferred: 1 });
      temporal.running.clear();
      expect((await processDeletions()).counts).toMatchObject({ retired: 1 });
      expect((await read(id)).status).toBe('completed');
    } finally {
      clock.mockRestore();
    }
  });

  it('leaves a row changed by bookkeeping during Temporal verification', async () => {
    const id = await insert();
    temporal.describeSchedule.mockImplementationOnce(async () => {
      await db('jobs').where({ tenant, job_id: id }).update({ status: 'processing' });
      throw notFound();
    });
    expect(await reconcile()).toMatchObject({ retired: 0, changed: 1 });
    expect((await read(id)).status).toBe('processing');
  });
});
