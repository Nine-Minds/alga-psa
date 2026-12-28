import { describe, expect, it, vi } from 'vitest';
import {
  MARKETING_EXPIRE_STALE_TARGETS_JOB,
  MARKETING_FLIP_DUE_POSTS_JOB,
  MARKETING_SEND_SEQUENCE_STEPS_JOB,
} from '@alga-psa/marketing/lib/marketingJobContract';

import {
  delayMock,
  events,
  listedScheduleIds,
  processDeletionsMock,
  reconcileMock,
  resetScheduleMocksBeforeEach,
  scheduleCreateMock,
  scheduleDeleteMock,
  scheduleUpdateMock,
} from './setupSchedules.fixture';

describe('setupSchedules marketing fan-out cutover', () => {
  resetScheduleMocksBeforeEach();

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

});
