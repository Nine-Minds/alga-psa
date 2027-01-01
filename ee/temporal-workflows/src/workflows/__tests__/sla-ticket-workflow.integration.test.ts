import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker, type WorkerOptions } from '@temporalio/worker';
import { slaTicketWorkflow } from '../sla-ticket-workflow.js';
import { slaTicketWorkflow as slaTicketWorkflowParent } from './fixtures/sla-ticket-workflow-parent.js';

const currentWorkflowPath = path.resolve(__dirname, '../sla-ticket-workflow.ts');
// Before the configured escalation wake points; its histories have no patch markers.
const parentWorkflowPath = path.resolve(__dirname, './fixtures/sla-ticket-workflow-parent.ts');
// Before the short-history rollover.
const preShortHistoryWorkflowPath = path.resolve(__dirname, './fixtures/sla-ticket-workflow-pre-short-history.ts');

const schedule24x7 = {
  schedule_id: '24x7',
  schedule_name: '24x7',
  timezone: 'UTC',
  is_default: false,
  is_24x7: true,
  entries: [],
  holidays: [],
};

const target = {
  sla_policy_id: 'policy-1',
  priority_id: 'priority-1',
  response_time_minutes: 10,
  resolution_time_minutes: null,
  escalation_1_percent: 70,
  escalation_2_percent: 90,
  escalation_3_percent: 110,
  is_24x7: true,
};

async function setupWorkflowTest(
  activitiesOverrides: Record<string, any> = {},
  workflowsPath = currentWorkflowPath,
) {
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  const taskQueue = `test-sla-integration-${Date.now()}`;
  const notifications: Array<{
    tenantId: string;
    ticketId: string;
    phase: 'response' | 'resolution';
    thresholdPercent: number;
  }> = [];
  const escalations: Array<{
    tenantId: string;
    ticketId: string;
    phase: 'response' | 'resolution';
    thresholdPercent: number;
    escalationLevel?: 1 | 2 | 3;
  }> = [];
  const statusUpdates: Array<{
    tenantId: string;
    ticketId: string;
    phase: 'response' | 'resolution';
    breached: boolean;
  }> = [];
  const calculateCalls: Array<{ targetMinutes: number; pauseMinutes: number }> = [];

  const activities = {
    calculateNextWakeTime: async ({ currentTime, targetMinutes, pauseMinutes }: { currentTime: string; targetMinutes: number; pauseMinutes: number }) => {
      calculateCalls.push({ targetMinutes, pauseMinutes });
      return new Date(new Date(currentTime).getTime() + (targetMinutes + pauseMinutes) * 60000).toISOString();
    },
    sendSlaNotification: async (input: {
      tenantId: string;
      ticketId: string;
      phase: 'response' | 'resolution';
      thresholdPercent: number;
      escalationLevel?: 1 | 2 | 3;
    }) => {
      notifications.push(input);
    },
    checkAndEscalate: async (input: {
      tenantId: string;
      ticketId: string;
      phase: 'response' | 'resolution';
      thresholdPercent: number;
    }) => {
      escalations.push(input);
    },
    updateSlaStatus: async (input: {
      tenantId: string;
      ticketId: string;
      phase: 'response' | 'resolution';
      breached: boolean;
    }) => {
      statusUpdates.push(input);
    },
    recordSlaAuditLog: async () => {},
    completeIfTicketClosed: async () => ({
      closed: false,
      responseMet: null,
      resolutionMet: null,
    }),
    getTicketSlaPauseState: async () => ({ paused: true, reason: 'awaiting_client' }),
    ...activitiesOverrides,
  };

  const createWorker = (options: Partial<WorkerOptions> = {}) => Worker.create({
    connection: env.nativeConnection,
    taskQueue,
    workflowsPath,
    activities,
    ...options,
  });
  // Created on first use: a task queue takes one worker at a time, and handover
  // tests run an earlier revision on it first.
  const worker = {
    runUntil: async <T>(fn: () => Promise<T>) => (await createWorker()).runUntil(fn),
  };

  return { env, worker, createWorker, taskQueue, notifications, escalations, statusUpdates, calculateCalls };
}

describe('slaTicketWorkflow integration', () => {
  it('sends notifications and escalations at thresholds and marks breach at 100%', async () => {
    const { env, worker, taskQueue, notifications, escalations, statusUpdates } = await setupWorkflowTest();
    try {
      await worker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [
            {
              ticketId: 'ticket-thresholds',
              tenantId: 'tenant-thresholds',
              policyTargets: [target],
              businessHoursSchedule: schedule24x7,
            },
          ],
          taskQueue,
          workflowId: 'sla-ticket-tenant-thresholds-ticket-thresholds',
        });

        await handle.result();
      });

      const responseThresholds = notifications
        .filter((entry) => entry.phase === 'response')
        .map((entry) => entry.thresholdPercent);
      expect(responseThresholds).toEqual([50, 75, 90, 100]);

      expect(statusUpdates).toEqual([
        {
          tenantId: 'tenant-thresholds',
          ticketId: 'ticket-thresholds',
          phase: 'response',
          breached: true,
        },
      ]);

      const escalatedThresholds = escalations.map((entry) => entry.thresholdPercent);
      expect(escalatedThresholds).toEqual([70, 90, 110]);
    } finally {
      await env.teardown();
    }
  });

  it('evaluates policy escalation thresholds at 70%, 90%, and 110%, only when due', async () => {
    const { env, worker, taskQueue, escalations } = await setupWorkflowTest();
    try {
      await worker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [{
            ticketId: 'ticket-escalation-timing',
            tenantId: 'tenant-escalation-timing',
            policyTargets: [{ ...target, response_time_minutes: 10 }],
            businessHoursSchedule: schedule24x7,
          }],
          taskQueue,
          workflowId: 'sla-ticket-tenant-escalation-timing-ticket-escalation-timing',
        });

        await expect.poll(async () => (await handle.query<any>('getState')).nextWakeTime).toBeTruthy();
        await env.sleep(6 * 60 * 1000);
        expect(escalations.map((entry) => entry.thresholdPercent)).toEqual([]);
        await env.sleep(1 * 60 * 1000);
        await expect.poll(() => escalations.map((entry) => entry.thresholdPercent)).toEqual([70]);
        await env.sleep(2 * 60 * 1000);
        await expect.poll(() => escalations.map((entry) => entry.thresholdPercent)).toEqual([70, 90]);
        await env.sleep(2 * 60 * 1000);
        await handle.result();
      });

      expect(escalations.map((entry) => entry.thresholdPercent)).toEqual([70, 90, 110]);
    } finally {
      await env.teardown();
    }
  });

  it('uses configured policy thresholds, deduplicates coincident notification points, and keeps 110% reachable in resolution', async () => {
    const { env, worker, taskQueue, notifications, escalations } = await setupWorkflowTest();
    try {
      await worker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [{
            ticketId: 'ticket-policy-thresholds',
            tenantId: 'tenant-policy-thresholds',
            policyTargets: [{
              ...target,
              response_time_minutes: 4,
              resolution_time_minutes: 8,
              escalation_1_percent: 50,
              escalation_2_percent: 80,
              escalation_3_percent: 110,
            }],
            notificationThresholds: [50, 80, 100],
            businessHoursSchedule: schedule24x7,
          }],
          taskQueue,
          workflowId: 'sla-ticket-tenant-policy-thresholds-ticket-policy-thresholds',
        });
        await handle.result();
      });

      expect(notifications.filter((entry) => entry.phase === 'response').map((entry) => entry.thresholdPercent))
        .toEqual([50, 80, 100]);
      expect(escalations.filter((entry) => entry.phase === 'response').map((entry) => entry.thresholdPercent))
        .toEqual([50, 80, 110]);
      expect(escalations.filter((entry) => entry.phase === 'resolution').map((entry) => entry.thresholdPercent))
        .toEqual([50, 80, 110]);
    } finally {
      await env.teardown();
    }
  });

  it('cancels pending response escalations when response is completed before the response threshold', async () => {
    const { env, worker, taskQueue, escalations } = await setupWorkflowTest();
    try {
      await worker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [{
            ticketId: 'ticket-response-carry',
            tenantId: 'tenant-response-carry',
            policyTargets: [{ ...target, response_time_minutes: 4, resolution_time_minutes: 10 }],
            businessHoursSchedule: schedule24x7,
          }],
          taskQueue,
          workflowId: 'sla-ticket-tenant-response-carry-ticket-response-carry',
        });

        await handle.signal('completeResponse', { met: true });
        await env.sleep(12 * 60 * 1000);
        await expect.poll(async () => (await handle.query<any>('getState')).currentPhase).toBe('resolution');
        expect(escalations.filter((entry) => entry.phase === 'response')).toEqual([]);
      });
    } finally {
      await env.teardown();
    }
  });

  it('cancels deferred response escalations when response completes during resolution', async () => {
    const { env, worker, taskQueue, escalations } = await setupWorkflowTest();
    try {
      await worker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [{
            ticketId: 'ticket-response-complete-in-resolution',
            tenantId: 'tenant-response-complete-in-resolution',
            policyTargets: [{ ...target, response_time_minutes: 10, resolution_time_minutes: 30 }],
            businessHoursSchedule: schedule24x7,
          }],
          taskQueue,
          workflowId: 'sla-ticket-tenant-response-complete-in-resolution-ticket',
        });

        await env.sleep(10 * 60 * 1000);
        await expect.poll(async () => (await handle.query<any>('getState')).currentPhase).toBe('resolution');
        await handle.signal('completeResponse', { met: false });
        await env.sleep(2 * 60 * 1000);
        await expect.poll(() => escalations.filter((entry) => entry.phase === 'response').length).toBe(2);
        expect(escalations.filter((entry) => entry.phase === 'response').map((entry) => entry.thresholdPercent))
          .toEqual([70, 90]);
        await handle.signal('completeResolution', { met: true });
        await handle.result();
      });
    } finally {
      await env.teardown();
    }
  });

  it('exits a paused response escalation when response completes while resolution stays paused', async () => {
    const { env, worker, taskQueue, notifications, escalations } = await setupWorkflowTest();
    try {
      await worker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [{
            ticketId: 'ticket-response-complete-while-paused',
            tenantId: 'tenant-response-complete-while-paused',
            policyTargets: [{ ...target, response_time_minutes: 10, resolution_time_minutes: 30 }],
            businessHoursSchedule: schedule24x7,
          }],
          taskQueue,
          workflowId: 'sla-ticket-tenant-response-complete-while-paused-ticket',
        });

        await env.sleep(10 * 60 * 1000);
        await expect.poll(async () => (await handle.query<any>('getState')).currentPhase).toBe('resolution');

        await handle.signal('pause', { reason: 'status_pause' });
        await expect.poll(async () => (await handle.query<any>('getState')).pauseState.isPaused).toBe(true);
        await handle.signal('completeResponse', { met: false });

        // Queries must remain responsive after completion interrupts the paused event.
        await expect.poll(async () => {
          const state = await handle.query<any>('getState');
          return { phase: state.currentPhase, paused: state.pauseState.isPaused };
        }).toEqual({ phase: 'resolution', paused: true });

        await env.sleep(2 * 60 * 1000);
        expect(escalations.filter((entry) => entry.phase === 'response').map((entry) => entry.thresholdPercent))
          .toEqual([70, 90]);
        expect(notifications.filter((entry) => entry.phase === 'resolution')).toEqual([]);

        await handle.signal('resume');
        await expect.poll(async () => (await handle.query<any>('getState')).pauseState.isPaused).toBe(false);
        await env.sleep(6 * 60 * 1000);
        await expect.poll(() => notifications.some(
          (entry) => entry.phase === 'resolution' && entry.thresholdPercent === 50
        )).toBe(true);
        expect(escalations.filter((entry) => entry.phase === 'response').map((entry) => entry.thresholdPercent))
          .toEqual([70, 90]);

        await handle.signal('completeResolution', { met: true });
        await handle.result();
      });
    } finally {
      await env.teardown();
    }
  });

  it('evaluates coincident escalation levels independently at one shared wake point', async () => {
    const { env, worker, taskQueue, notifications, escalations } = await setupWorkflowTest();
    try {
      await worker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [{
            ticketId: 'ticket-coincident',
            tenantId: 'tenant-coincident',
            policyTargets: [{
              ...target,
              response_time_minutes: 2,
              escalation_1_percent: 80,
              escalation_2_percent: 80,
              escalation_3_percent: 80,
            }],
            notificationThresholds: [80, 100],
            businessHoursSchedule: schedule24x7,
          }],
          taskQueue,
          workflowId: 'sla-ticket-tenant-coincident-ticket-coincident',
        });
        await env.sleep(2 * 60 * 1000);
        await expect.poll(() => escalations.filter((entry) => entry.phase === 'response' && entry.thresholdPercent === 80).length)
          .toBe(3);
        await handle.result();
      });
      expect(escalations.filter((entry) => entry.phase === 'response' && entry.thresholdPercent === 80))
        .toHaveLength(3);
      expect(notifications.filter((entry) => entry.phase === 'response').map((entry) => entry.thresholdPercent))
        .toEqual([80, 100]);
    } finally {
      await env.teardown();
    }
  });

  it('keeps tracking SLA (breach at 100%, resolution phase) when checkAndEscalate always fails', async () => {
    let escalationAttempts = 0;
    const { env, worker, taskQueue, notifications, statusUpdates } = await setupWorkflowTest({
      checkAndEscalate: async () => {
        escalationAttempts += 1;
        throw new Error('SLA escalation failed for ticket ticket-esc-fail (level 1): boom');
      },
    });

    try {
      await worker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [
            {
              ticketId: 'ticket-esc-fail',
              tenantId: 'tenant-esc-fail',
              policyTargets: [{ ...target, resolution_time_minutes: 20 }],
              businessHoursSchedule: schedule24x7,
            },
          ],
          taskQueue,
          workflowId: 'sla-ticket-tenant-esc-fail-ticket-esc-fail',
        });

        await expect.poll(async () => (await handle.query<any>('getState')).nextWakeTime, { timeout: 15_000 }).toBeTruthy();
        // Let the 10-minute response phase run to its 100% threshold (time-skipping).
        await env.sleep(15 * 60 * 1000);
        await expect
          .poll(async () => (await handle.query<any>('getState')).currentPhase, { timeout: 30_000 })
          .toBe('resolution');

        await handle.signal('completeResolution', { met: true });
        await handle.result();
      });

      // Every response threshold still notified, and the 100% breach was recorded.
      expect(
        notifications.filter((entry) => entry.phase === 'response').map((entry) => entry.thresholdPercent)
      ).toEqual([50, 75, 90, 100]);
      expect(statusUpdates).toContainEqual({
        tenantId: 'tenant-esc-fail',
        ticketId: 'ticket-esc-fail',
        phase: 'response',
        breached: true,
      });
      // Retries ran (maximumAttempts: 3) for each failing threshold before the workflow moved on.
      expect(escalationAttempts).toBeGreaterThanOrEqual(3);
    } finally {
      await env.teardown();
    }
  });

  it('pauses and resumes timers without firing notifications while paused', async () => {
    let notificationResolve: (() => void) | null = null;
    const notificationPromise = new Promise<void>((resolve) => {
      notificationResolve = resolve;
    });

    const { env, worker, taskQueue, notifications, calculateCalls } = await setupWorkflowTest({
      sendSlaNotification: async (input: {
        tenantId: string;
        ticketId: string;
        phase: 'response' | 'resolution';
        thresholdPercent: number;
      }) => {
        notifications.push(input);
        if (notificationResolve) {
          notificationResolve();
        }
      },
    });

    try {
      await worker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [
            {
              ticketId: 'ticket-pause',
              tenantId: 'tenant-pause',
              policyTargets: [target],
              businessHoursSchedule: schedule24x7,
            },
          ],
          taskQueue,
          workflowId: 'sla-ticket-tenant-pause-ticket-pause',
        });

        await handle.signal('pause', { reason: 'awaiting_client' });
        await env.sleep(10 * 60 * 1000);
        expect(notifications).toHaveLength(0);

        await handle.signal('resume');
        await env.sleep(5 * 60 * 1000);
        await notificationPromise;

        expect(calculateCalls.some((call) => call.pauseMinutes > 0)).toBe(true);

        await handle.signal('cancel');
        await handle.result();
      });
    } finally {
      await env.teardown();
    }
  });

  it('runs full lifecycle with pause/resume, response completion, and resolution notification', async () => {
    let responseNotificationResolve: (() => void) | null = null;
    let resolutionNotificationResolve: (() => void) | null = null;

    const responseNotification = new Promise<void>((resolve) => {
      responseNotificationResolve = resolve;
    });
    const resolutionNotification = new Promise<void>((resolve) => {
      resolutionNotificationResolve = resolve;
    });

    const { env, worker, taskQueue, notifications } = await setupWorkflowTest({
      sendSlaNotification: async (input: {
        tenantId: string;
        ticketId: string;
        phase: 'response' | 'resolution';
        thresholdPercent: number;
      }) => {
        notifications.push(input);
        if (input.phase === 'response' && input.thresholdPercent === 50 && responseNotificationResolve) {
          responseNotificationResolve();
        }
        if (input.phase === 'resolution' && input.thresholdPercent === 50 && resolutionNotificationResolve) {
          resolutionNotificationResolve();
        }
      },
    });

    try {
      await worker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [
            {
              ticketId: 'ticket-lifecycle',
              tenantId: 'tenant-lifecycle',
              policyTargets: [
                {
                  ...target,
                  response_time_minutes: 4,
                  resolution_time_minutes: 10,
                },
              ],
              businessHoursSchedule: schedule24x7,
            },
          ],
          taskQueue,
          workflowId: 'sla-ticket-tenant-lifecycle-ticket-lifecycle',
        });

        await expect.poll(async () => (await handle.query<any>('getState')).nextWakeTime, { timeout: 15_000 }).toBeTruthy();
        await env.sleep(2 * 60 * 1000);
        await responseNotification;

        await handle.signal('pause', { reason: 'status_pause' });
        await env.sleep(5 * 60 * 1000);
        expect(
          notifications.filter((entry) => entry.phase === 'response').length
        ).toBe(1);

        await handle.signal('resume');
        await handle.signal('completeResponse', { met: true });

        // The pause sweep may be mid-activity when these signals land; give the
        // worker time to process them before asserting on the phase.
        await expect.poll(async () => (await handle.query<any>('getState')).currentPhase, { timeout: 15_000 }).toBe('resolution');

        await env.sleep(3 * 60 * 1000);
        await resolutionNotification;

        await handle.signal('completeResolution', { met: true });
        await handle.result();
      });
    } finally {
      await env.teardown();
    }
  });

  it('survives worker restart and replays deterministically', async () => {
    const env = await TestWorkflowEnvironment.createTimeSkipping();
    const taskQueue = `test-sla-replay-${Date.now()}`;
    const notifications: Array<{ thresholdPercent: number }> = [];

    const activities = {
      calculateNextWakeTime: async ({ currentTime, targetMinutes, pauseMinutes }: { currentTime: string; targetMinutes: number; pauseMinutes: number }) => {
        return new Date(new Date(currentTime).getTime() + (targetMinutes + pauseMinutes) * 60000).toISOString();
      },
      sendSlaNotification: async (input: { thresholdPercent: number }) => {
        notifications.push(input);
      },
      checkAndEscalate: async () => {},
      updateSlaStatus: async () => {},
      recordSlaAuditLog: async () => {},
      completeIfTicketClosed: async () => ({
        closed: false,
        responseMet: null,
        resolutionMet: null,
      }),
    };

    const worker1 = await Worker.create({
      maxCachedWorkflows: 0,
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath: path.resolve(__dirname, '../sla-ticket-workflow.ts'),
      activities,
    });

    const handle = await env.client.workflow.start(slaTicketWorkflow, {
      args: [
        {
          ticketId: 'ticket-restart',
          tenantId: 'tenant-restart',
          policyTargets: [target],
          businessHoursSchedule: schedule24x7,
        },
      ],
      taskQueue,
      workflowId: 'sla-ticket-tenant-restart-ticket-restart',
    });

    try {
      await worker1.runUntil(async () => {
        await expect.poll(async () => (await handle.query<any>('getState')).nextWakeTime, { timeout: 15_000 }).toBeTruthy();
      });

      const worker2 = await Worker.create({
        maxCachedWorkflows: 0,
        connection: env.nativeConnection,
        taskQueue,
        workflowsPath: path.resolve(__dirname, '../sla-ticket-workflow.ts'),
        activities,
      });

      await worker2.runUntil(async () => {
        await env.sleep(11 * 60 * 1000);
        await handle.result();
      });

      expect(notifications.map(({ thresholdPercent }) => thresholdPercent)).toEqual([50, 75, 90, 100]);
    } finally {
      await env.teardown();
    }
  });

  it('replays a completed history generated by the parent workflow revision', async () => {
    const env = await TestWorkflowEnvironment.createTimeSkipping();
    const taskQueue = `test-sla-parent-history-${Date.now()}`;
    const workflowId = `sla-ticket-legacy-history-${Date.now()}`;
    const activities = {
      calculateNextWakeTime: async ({ currentTime, targetMinutes, pauseMinutes }: {
        currentTime: string;
        targetMinutes: number;
        pauseMinutes: number;
      }) => new Date(new Date(currentTime).getTime() + (targetMinutes + pauseMinutes) * 60000).toISOString(),
      sendSlaNotification: async () => {},
      checkAndEscalate: async () => {},
      updateSlaStatus: async () => {},
      recordSlaAuditLog: async () => {},
      completeIfTicketClosed: async () => ({ closed: false, responseMet: null, resolutionMet: null }),
    };

    try {
      const parentWorker = await Worker.create({
        connection: env.nativeConnection,
        taskQueue,
        workflowsPath: parentWorkflowPath,
        activities,
      });
      let legacyHistory: unknown;
      await parentWorker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflowParent, {
          args: [{
            ticketId: 'ticket-parent-history',
            tenantId: 'tenant-parent-history',
            policyTargets: [target],
            businessHoursSchedule: schedule24x7,
          }],
          taskQueue,
          workflowId,
        });
        await handle.result();
        legacyHistory = await handle.fetchHistory();
      });

      expect(legacyHistory).toBeDefined();
      await Worker.runReplayHistory({
        workflowsPath: path.resolve(__dirname, '../sla-ticket-workflow.ts'),
      }, legacyHistory!, workflowId);
    } finally {
      await env.teardown();
    }
  });
});

describe('slaTicketWorkflow history rollover', () => {
  const longTarget = { ...target, response_time_minutes: 100, resolution_time_minutes: 200 };
  const allThresholds = [50, 75, 90, 100];
  const MINUTE = 60_000;

  const input = (ticketId: string, overrides: Record<string, unknown> = {}) => ({
    ticketId,
    tenantId: 'tenant-rollover',
    policyTargets: [longTarget],
    businessHoursSchedule: schedule24x7,
    ...overrides,
  });

  const sent = (notifications: Array<{ phase: string; thresholdPercent: number }>) =>
    notifications.map((entry) => `${entry.phase}:${entry.thresholdPercent}`);
  const every = (phase: 'response' | 'resolution') => allThresholds.map((threshold) => `${phase}:${threshold}`);

  /** Status and history length of every run of a workflow, oldest first. */
  async function runChain(env: TestWorkflowEnvironment, workflowId: string, firstRunId: string) {
    const runs: Array<{ status: string; events: number }> = [];
    let runId: string | undefined = firstRunId;
    while (runId) {
      const run = env.client.workflow.getHandle(workflowId, runId);
      const { status } = await run.describe();
      const events = (await run.fetchHistory()).events ?? [];
      runs.push({ status: status.name, events: events.length });
      runId = events.at(-1)?.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId ?? undefined;
    }
    return runs;
  }

  function expectShortRuns(runs: Array<{ status: string; events: number }>) {
    expect(runs.length).toBeGreaterThanOrEqual(4);
    for (const run of runs.slice(0, -1)) {
      expect(run.status).toBe('CONTINUED_AS_NEW');
      expect(run.events).toBeGreaterThanOrEqual(400);
      expect(run.events).toBeLessThan(440);
    }
  }

  it('keeps the clock, pause and notifications across repeated rollovers on the default limit', async () => {
    let startedAt: string | undefined;
    const audits: string[] = [];
    const { env, worker, taskQueue, notifications } = await setupWorkflowTest({
      calculateNextWakeTime: async ({ currentTime, targetMinutes, pauseMinutes }: { currentTime: string; targetMinutes: number; pauseMinutes: number }) => {
        startedAt ??= currentTime;
        return new Date(new Date(currentTime).getTime() + (targetMinutes + pauseMinutes) * MINUTE).toISOString();
      },
      recordSlaAuditLog: async ({ eventType }: { eventType: string }) => {
        audits.push(eventType);
      },
    });
    try {
      await worker.runUntil(async () => {
        const workflowId = 'sla-rollover-long-pause';
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [input('ticket-long-pause')], taskQueue, workflowId,
        });
        const latest = env.client.workflow.getHandle(workflowId);

        await env.sleep(80 * MINUTE);
        await latest.signal('completeResponse', { met: true });
        await env.sleep(30 * MINUTE);
        const beforePause = ['response:50', 'response:75', 'resolution:50'];
        expect(sent(notifications)).toEqual(beforePause);

        await latest.signal('pause', { reason: 'awaiting_client' });
        const paused = await latest.query<any>('getState');
        const pauseStartedAt = paused.pauseState.pauseStartedAt;
        expect(pauseStartedAt).toBeTruthy();

        await env.sleep(8 * 60 * MINUTE);
        expect((await runChain(env, workflowId, handle.firstExecutionRunId)).length).toBeGreaterThanOrEqual(4);
        const carried = await latest.query<any>('getState');
        expect(carried.pauseState.pauseStartedAt).toBe(pauseStartedAt);
        expect(carried.pauseState.totalPauseMinutes).toBe(0);
        expect(sent(notifications)).toEqual(beforePause);

        const resumedAt = await env.currentTimeMs();
        await latest.signal('resume');
        await handle.result();

        const final = await latest.query<any>('getState');
        const pauseMinutes = final.pauseState.totalPauseMinutes;
        const expectedPause = Math.floor((resumedAt - new Date(pauseStartedAt).getTime()) / MINUTE);
        expect(pauseMinutes).toBeGreaterThanOrEqual(expectedPause);
        expect(pauseMinutes).toBeLessThanOrEqual(expectedPause + 1);
        expect(final.resolutionDeadline)
          .toBe(new Date(new Date(startedAt!).getTime() + (200 + pauseMinutes) * MINUTE).toISOString());
        expectShortRuns(await runChain(env, workflowId, handle.firstExecutionRunId));
      });

      expect(sent(notifications)).toEqual(['response:50', 'response:75', ...every('resolution')]);
      expect(audits).toEqual(['sla_response_completed']);
    } finally {
      await env.teardown();
    }
  });

  it('shifts recovered deadlines once for a pause that spans several rollovers', async () => {
    const { env, worker, taskQueue, notifications } = await setupWorkflowTest();
    try {
      await worker.runUntil(async () => {
        const workflowId = 'sla-rollover-recovered';
        const now = await env.currentTimeMs();
        const startedAtMs = now - 60 * MINUTE;
        const at = (minutes: number) => new Date(startedAtMs + minutes * MINUTE).toISOString();
        const pausedAtMs = now - 10 * MINUTE;
        const recoveryTiming = {
          startedAt: at(0),
          responseDeadline: at(120),
          resolutionDeadline: at(220),
          totalPauseMinutes: 20,
          pausedAt: new Date(pausedAtMs).toISOString(),
          responseCompleted: false,
        };
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [input('ticket-recovered', { recoveryTiming })], taskQueue, workflowId,
        });

        await env.sleep(8 * 60 * MINUTE);
        expect(notifications).toEqual([]);
        const resumedAt = await env.currentTimeMs();
        await handle.signal('resume');
        await handle.result();

        const final = await env.client.workflow.getHandle(workflowId).query<any>('getState');
        const thisPause = final.pauseState.totalPauseMinutes - 20;
        const expectedPause = Math.floor((resumedAt - pausedAtMs) / MINUTE);
        expect(thisPause).toBeGreaterThanOrEqual(expectedPause);
        expect(thisPause).toBeLessThanOrEqual(expectedPause + 1);
        expect(final.responseDeadline).toBe(at(120 + thisPause));
        expect(final.resolutionDeadline).toBe(at(220 + thisPause));
        expectShortRuns(await runChain(env, workflowId, handle.firstExecutionRunId));
      });

      expect(sent(notifications)).toEqual([...every('response'), ...every('resolution')]);
    } finally {
      await env.teardown();
    }
  });

  // A limit of one event makes every rollover check due, so a signal sent from
  // inside the preceding activity lands just before the decision.
  async function signalBeforeRollover(
    ticketId: string,
    signal: 'cancel' | 'completeResolution' | 'completeResponse' | 'resume',
    activityOverrides: (send: () => Promise<void>) => Record<string, any> = () => ({}),
    workflowsPath = currentWorkflowPath,
  ) {
    let pauseChecks = 0;
    const audits: string[] = [];
    let workflowId = '';
    let env!: TestWorkflowEnvironment;
    const send = () => env.client.workflow.getHandle(workflowId)
      .signal(signal, ...(signal.startsWith('complete') ? [{ met: true }] : []));
    const setup = await setupWorkflowTest({
      getTicketSlaPauseState: async () => {
        pauseChecks += 1;
        if (pauseChecks === 1) {
          await send();
          return { paused: true, reason: 'awaiting_client' };
        }
        // Lets a run that was not ended by the signal resume and finish.
        return { paused: false, reason: null };
      },
      recordSlaAuditLog: async ({ eventType }: { eventType: string }) => {
        audits.push(eventType);
      },
      ...activityOverrides(send),
    }, workflowsPath);
    env = setup.env;
    workflowId = `sla-rollover-${ticketId}`;
    const start = () => env.client.workflow.start(slaTicketWorkflow, {
      args: [input(ticketId, { continueAsNewAfterEvents: 1 })], taskQueue: setup.taskQueue, workflowId,
    });
    return { ...setup, workflowId, start, audits, pauseChecks: () => pauseChecks };
  }

  for (const [signal, audit] of [
    ['cancel', []],
    ['completeResolution', ['sla_resolution_completed']],
  ] as const) {
    it(`finishes instead of rolling over when ${signal} arrives during a paused sweep`, async () => {
      const test = await signalBeforeRollover(`paused-${signal}`, signal);
      try {
        await test.worker.runUntil(async () => {
          const handle = await test.start();
          await handle.signal('pause', { reason: 'awaiting_client' });
          await handle.result();
          expect((await runChain(test.env, test.workflowId, handle.firstExecutionRunId)).map((run) => run.status))
            .toEqual(['COMPLETED']);
        });
        expect(test.pauseChecks()).toBe(1);
        expect(test.notifications).toEqual([]);
        expect(test.audits).toEqual(audit);
      } finally {
        await test.env.teardown();
      }
    });
  }

  it('carries a response completion that arrives during a paused sweep into the next run', async () => {
    const test = await signalBeforeRollover('paused-completeResponse', 'completeResponse');
    try {
      await test.worker.runUntil(async () => {
        const handle = await test.start();
        await handle.signal('pause', { reason: 'awaiting_client' });
        await handle.result();
        const runs = await runChain(test.env, test.workflowId, handle.firstExecutionRunId);
        expect(runs.length).toBeGreaterThan(1);
      });
      expect(test.audits).toEqual(['sla_response_completed']);
      expect(sent(test.notifications)).toEqual(every('resolution'));
    } finally {
      await test.env.teardown();
    }
  });

  it('keeps tracking across rollovers when resume arrives during a paused sweep', async () => {
    const test = await signalBeforeRollover('paused-resume', 'resume');
    try {
      await test.worker.runUntil(async () => {
        const handle = await test.start();
        await handle.signal('pause', { reason: 'awaiting_client' });
        await handle.result();
        const runs = await runChain(test.env, test.workflowId, handle.firstExecutionRunId);
        expect(runs.length).toBeGreaterThan(1);
        const final = await test.env.client.workflow.getHandle(test.workflowId).query<any>('getState');
        expect(final.pauseState.isPaused).toBe(false);
        expect(final.pauseState.totalPauseMinutes).toBeGreaterThanOrEqual(5);
      });
      expect(test.pauseChecks()).toBe(1);
      expect(sent(test.notifications)).toEqual([...every('response'), ...every('resolution')]);
    } finally {
      await test.env.teardown();
    }
  });

  it('finishes instead of rolling over when cancel arrives during an active wake point', async () => {
    const notified: number[] = [];
    const test = await signalBeforeRollover('active-cancel', 'cancel', (send) => ({
      sendSlaNotification: async ({ thresholdPercent }: { thresholdPercent: number }) => {
        notified.push(thresholdPercent);
        await send();
      },
    }));
    try {
      await test.worker.runUntil(async () => {
        const handle = await test.start();
        await handle.result();
        expect((await runChain(test.env, test.workflowId, handle.firstExecutionRunId)).map((run) => run.status))
          .toEqual(['COMPLETED']);
      });
      expect(notified).toEqual([50]);
    } finally {
      await test.env.teardown();
    }
  });

  it('finishes when cancel arrives while the rollover is draining another handler', async () => {
    const audits: string[] = [];
    let ticketWorkflowId = '';
    let env!: TestWorkflowEnvironment;
    const workflow = () => env.client.workflow.getHandle(ticketWorkflowId);
    // True once the workflow has run past the sweep's last activity, which
    // leaves it waiting in the rollover for the audit handler to finish.
    const sweepProcessed = async () => {
      const events = (await workflow().fetchHistory()).events ?? [];
      const scheduled = events.find((event) =>
        event.activityTaskScheduledEventAttributes?.activityType?.name === 'getTicketSlaPauseState');
      const completed = events.findIndex((event) =>
        String(event.activityTaskCompletedEventAttributes?.scheduledEventId) === String(scheduled?.eventId));
      return completed >= 0 && events.slice(completed).some((event) => event.workflowTaskCompletedEventAttributes);
    };
    const test = await signalBeforeRollover('draining-cancel', 'completeResponse', () => ({
      recordSlaAuditLog: async ({ eventType }: { eventType: string }) => {
        await expect.poll(sweepProcessed, { timeout: 15_000 }).toBe(true);
        await workflow().signal('cancel');
        audits.push(eventType);
      },
    }));
    env = test.env;
    ticketWorkflowId = test.workflowId;
    try {
      await test.worker.runUntil(async () => {
        const handle = await test.start();
        await handle.signal('pause', { reason: 'awaiting_client' });
        await handle.result();
        expect((await runChain(env, ticketWorkflowId, handle.firstExecutionRunId)).map((run) => run.status))
          .toEqual(['COMPLETED']);
      });
      expect(audits).toEqual(['sla_response_completed']);
      expect(test.notifications).toEqual([]);
    } finally {
      await env.teardown();
    }
  });

  it('accepts a cancel sent by workflow ID just after a rollover', async () => {
    let closeChecks = 0;
    let env!: TestWorkflowEnvironment;
    const workflowId = 'sla-rollover-signal-after';
    const setup = await setupWorkflowTest({
      completeIfTicketClosed: async () => {
        closeChecks += 1;
        // Active run: startup, first wake point, then the new run's startup.
        if (closeChecks === 3) {
          await env.client.workflow.getHandle(workflowId).signal('cancel');
        }
        return { closed: false, responseMet: null, resolutionMet: null };
      },
    });
    env = setup.env;
    try {
      await setup.worker.runUntil(async () => {
        const handle = await env.client.workflow.start(slaTicketWorkflow, {
          args: [input('ticket-signal-after', { continueAsNewAfterEvents: 1 })],
          taskQueue: setup.taskQueue,
          workflowId,
        });
        await handle.result();
        expect((await runChain(env, workflowId, handle.firstExecutionRunId)).map((run) => run.status))
          .toEqual(['CONTINUED_AS_NEW', 'COMPLETED']);
      });
      expect(closeChecks).toBe(3);
      expect(sent(setup.notifications)).toEqual(['response:50']);
    } finally {
      await env.teardown();
    }
  });

  async function historyEvents(env: TestWorkflowEnvironment, workflowId: string, runId?: string) {
    return (await env.client.workflow.getHandle(workflowId, runId).fetchHistory()).events ?? [];
  }

  async function patchMarkers(env: TestWorkflowEnvironment, workflowId: string) {
    return (await historyEvents(env, workflowId)).flatMap((event) => {
      const data = event.markerRecordedEventAttributes?.details?.['patch-data']?.payloads?.[0]?.data;
      return data ? [JSON.parse(Buffer.from(data).toString()).id as string] : [];
    });
  }

  /**
   * Runs a worker for an older workflow revision until the history satisfies
   * `reached`. No cache, so the next worker replays the run from the start.
   */
  async function runOnEarlierRevision(
    env: TestWorkflowEnvironment,
    workflowId: string,
    worker: Worker,
    reached: (events: Awaited<ReturnType<typeof historyEvents>>) => boolean,
  ) {
    await worker.runUntil(async () => {
      await expect.poll(async () => reached(await historyEvents(env, workflowId)), { timeout: 15_000 })
        .toBe(true);
    });
  }

  for (const [signal, audit] of [
    ['cancel', []],
    ['completeResolution', ['sla_resolution_completed']],
  ] as const) {
    it(`finishes a run started before the short-history patch when ${signal} arrives before its first rollover`, async () => {
      const test = await signalBeforeRollover(`handover-${signal}`, signal);
      try {
        const handle = await test.start();
        // No activities, so the old revision stops after its first workflow task.
        await runOnEarlierRevision(
          test.env,
          test.workflowId,
          await test.createWorker({
            workflowsPath: preShortHistoryWorkflowPath, activities: undefined, maxCachedWorkflows: 0,
          }),
          (events) => events.some((event) => event.workflowTaskCompletedEventAttributes),
        );
        await test.worker.runUntil(async () => {
          await handle.signal('pause', { reason: 'awaiting_client' });
          await handle.result();
          expect((await runChain(test.env, test.workflowId, handle.firstExecutionRunId)).map((run) => run.status))
            .toEqual(['COMPLETED']);
        });

        const markers = await patchMarkers(test.env, test.workflowId);
        expect(markers).not.toContain('sla-short-history-rollover-v1');
        expect(markers).toContain('sla-finish-earlier-runs-v1');
        expect(test.pauseChecks()).toBe(1);
        expect(test.notifications).toEqual([]);
        expect(test.audits).toEqual(audit);
        await Worker.runReplayHistory(
          { workflowsPath: currentWorkflowPath },
          await test.env.client.workflow.getHandle(test.workflowId).fetchHistory(),
          test.workflowId,
        );
      } finally {
        await test.env.teardown();
      }
    });

    it(`replays an earlier history that continued as new despite ${signal}`, async () => {
      const test = await signalBeforeRollover(`lost-${signal}`, signal, () => ({}), preShortHistoryWorkflowPath);
      try {
        let handle!: Awaited<ReturnType<typeof test.start>>;
        await test.worker.runUntil(async () => {
          handle = await test.start();
          await handle.signal('pause', { reason: 'awaiting_client' });
          await handle.result();
        });

        const events = await historyEvents(test.env, test.workflowId, handle.firstExecutionRunId);
        expect(events.map((event) => event.workflowExecutionSignaledEventAttributes?.signalName)).toContain(signal);
        expect(events.at(-1)?.workflowExecutionContinuedAsNewEventAttributes).toBeTruthy();
        await Worker.runReplayHistory(
          { workflowsPath: currentWorkflowPath },
          { events },
          test.workflowId,
        );
      } finally {
        await test.env.teardown();
      }
    });
  }

  it('schedules nothing more when a run without escalation markers is cancelled at the pre-wake rollover', async () => {
    let env!: TestWorkflowEnvironment;
    const workflowId = 'sla-rollover-pre-wake-cancel';
    const workflow = () => env.client.workflow.getHandle(workflowId);
    const audits: string[] = [];
    // True once the workflow has run past the escalation that precedes the
    // pre-wake check, leaving it waiting there for the audit handler.
    const escalationProcessed = async () => {
      const events = await historyEvents(env, workflowId);
      const scheduled = events.find((event) =>
        event.activityTaskScheduledEventAttributes?.activityType?.name === 'checkAndEscalate');
      const completed = events.findIndex((event) =>
        scheduled && String(event.activityTaskCompletedEventAttributes?.scheduledEventId) === String(scheduled.eventId));
      return completed >= 0 && events.slice(completed).some((event) => event.workflowTaskCompletedEventAttributes);
    };
    let wakeCalculations = 0;
    const activities = {
      calculateNextWakeTime: async ({ currentTime, targetMinutes }: { currentTime: string; targetMinutes: number }) => {
        wakeCalculations += 1;
        return new Date(new Date(currentTime).getTime() + targetMinutes * MINUTE).toISOString();
      },
      sendSlaNotification: async () => {
        await workflow().signal('completeResponse', { met: true });
      },
      recordSlaAuditLog: async ({ eventType }: { eventType: string }) => {
        await expect.poll(escalationProcessed, { timeout: 15_000 }).toBe(true);
        await workflow().signal('cancel');
        audits.push(eventType);
      },
      checkAndEscalate: async () => {},
      completeIfTicketClosed: async () => ({ closed: false, responseMet: null, resolutionMet: null }),
    };
    const setup = await setupWorkflowTest(activities);
    env = setup.env;
    try {
      const handle = await env.client.workflow.start(slaTicketWorkflow, {
        args: [input('ticket-pre-wake', {
          // No response target, so the old revision goes straight to resolution.
          policyTargets: [{ ...longTarget, response_time_minutes: null }],
          // Above the history at the first pre-wake check, below the second.
          continueAsNewAfterEvents: 20,
        })],
        taskQueue: setup.taskQueue,
        workflowId,
      });
      await runOnEarlierRevision(
        env,
        workflowId,
        await setup.createWorker({ workflowsPath: parentWorkflowPath, maxCachedWorkflows: 0 }),
        (events) => events.some((event) => event.timerStartedEventAttributes),
      );
      await setup.worker.runUntil(async () => {
        await handle.result();
        expect((await runChain(env, workflowId, handle.firstExecutionRunId)).map((run) => run.status))
          .toEqual(['COMPLETED']);
      });

      expect(await patchMarkers(env, workflowId)).toEqual(['sla-finish-earlier-runs-v1']);
      expect(audits).toEqual(['sla_response_completed']);
      expect(wakeCalculations).toBe(1);
    } finally {
      await env.teardown();
    }
  });
});
