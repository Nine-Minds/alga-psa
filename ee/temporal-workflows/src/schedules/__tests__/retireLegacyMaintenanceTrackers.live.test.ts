import { randomUUID } from 'node:crypto';
import { Client, Connection, ScheduleNotFoundError, type WorkflowHandle } from '@temporalio/client';
import { expect, it, vi } from 'vitest';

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
