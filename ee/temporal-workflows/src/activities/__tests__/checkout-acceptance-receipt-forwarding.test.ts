import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const mocks = vi.hoisted(() => ({
  publish: vi.fn(),
  receipt: vi.fn(),
  serverRequestHandler: undefined as undefined | ((event: unknown) => Promise<void>),
  pending: new Map<string, { resolve: () => void; reject: (error: Error) => void }>(),
  results: new Map<string, { success: true } | { success: false; error: string }>(),
}));

const eventBus = {
  beginRequest: vi.fn(async (requestId: string) => {
    mocks.results.delete(requestId);
  }),
  waitForRequest: vi.fn((requestId: string, timeoutMs: number) => new Promise<void>((resolve, reject) => {
    const completion = mocks.results.get(requestId);
    if (completion) {
      if (completion.success) resolve();
      else reject(new Error(completion.error));
      return;
    }
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for server execution request ${requestId}`)), timeoutMs);
    mocks.pending.set(requestId, {
      resolve: () => { clearTimeout(timer); resolve(); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
  })),
  completeRequest: vi.fn(async (requestId: string, result: { success: true } | { success: false; error: string }) => {
    mocks.results.set(requestId, result);
    const waiting = mocks.pending.get(requestId);
    if (!waiting) return;
    mocks.pending.delete(requestId);
    if (result.success) waiting.resolve();
    else waiting.reject(new Error(result.error));
  }),
  clearRequest: vi.fn(async (requestId: string) => {
    mocks.results.delete(requestId);
  }),
  subscribe: vi.fn(async (_eventType: string, handler: (event: unknown) => Promise<void>) => {
    mocks.serverRequestHandler = handler;
  }),
  unsubscribe: vi.fn(async () => undefined),
};

vi.mock('@alga-psa/event-bus', () => ({ getEventBus: () => eventBus }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: mocks.publish,
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/jobs/fanout', () => ({ isKnownMaintenanceJob: () => false }));
vi.mock('@alga-psa/jobs/handlers/workflowScheduledRunHandlers', () => ({
  workflowOneTimeScheduledRunHandler: vi.fn(),
  workflowRecurringScheduledRunHandler: vi.fn(),
}));
vi.mock('@alga-psa/jobs/handlers/extensionScheduledInvocationHandler', () => ({ extensionScheduledInvocationHandler: vi.fn() }));
vi.mock('@alga-psa/jobs/handlers/kbArticleImportHandler', () => ({
  KB_ARTICLE_IMPORT_JOB: 'kb-article-import',
  kbArticleImportHandler: vi.fn(),
}));
vi.mock('@alga-psa/jobs/runners/TemporalJobRunner', () => ({ TemporalJobRunner: { create: vi.fn() } }));
vi.mock('@alga-psa/workflows/lib/workflowScheduleLifecycle', () => ({
  WORKFLOW_ONE_TIME_TRIGGER_JOB: 'workflow-one-time-trigger',
  WORKFLOW_RECURRING_TRIGGER_JOB: 'workflow-recurring-trigger',
}));
vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: vi.fn(),
  withAdminTransactionRetryReadOnly: (fn: any) => fn({ raw: vi.fn() }),
}));
vi.mock('@alga-psa/db', async original => ({
  ...await original<any>(),
  isTenantSuspended: async () => false,
  getAdminConnection: vi.fn(),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@alga-psa/billing/services', () => ({
  storeCheckoutAcceptanceReceipt: mocks.receipt,
}));
vi.mock('../../../../../server/src/lib/jobs/runMaintenanceJobExclusive', () => ({
  prepareMaintenanceRegistry: vi.fn(async () => undefined),
  runMaintenanceJobExclusive: vi.fn(),
}));

import { EventSchemas } from '@alga-psa/event-schemas';
import { JobHandlerRegistry } from '../../../../../server/src/lib/jobs/jobHandlerRegistry';
import { storeCheckoutAcceptanceReceiptHandler } from '../../../../../server/src/lib/jobs/handlers/storeCheckoutAcceptanceReceiptHandler';
import {
  registerMaintenanceJobSubscriber,
  unregisterMaintenanceJobSubscriber,
} from '../../../../../server/src/lib/eventBus/subscribers/maintenanceJobSubscriber';
import { executeJobHandler, initializeJobHandlersForWorker } from '../job-activities';

const JOB = 'store-checkout-acceptance-receipt';

describe('checkout acceptance receipt Temporal forwarding', () => {
  afterEach(async () => {
    await unregisterMaintenanceJobSubscriber();
    JobHandlerRegistry.clear();
    vi.clearAllMocks();
    mocks.pending.clear();
    mocks.results.clear();
    mocks.serverRequestHandler = undefined;
  });

  it('is forwarded to the server, rethrows a failed filing so the activity retries, then succeeds without a duplicate', async () => {
    await initializeJobHandlersForWorker();
    JobHandlerRegistry.register({
      name: JOB,
      handler: async (_jobId, data) => storeCheckoutAcceptanceReceiptHandler(data as any),
    } as any);
    await registerMaintenanceJobSubscriber();

    const tenantId = randomUUID();
    const decisionId = randomUUID();
    const jobId = randomUUID();
    const jobExecutionId = randomUUID();
    const data = { tenantId, decisionId };
    let attempts = 0;
    let filed = 0;
    mocks.receipt.mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) return { status: 'failed', error: 'browser pool unavailable' };
      filed += 1;
      return { status: 'stored', documentId: 'doc-1' };
    });

    const publishActivity = () => executeJobHandler({ jobName: JOB, jobId, tenantId, jobExecutionId, data });
    const validate = (request: unknown) => EventSchemas.MAINTENANCE_JOB_REQUESTED.parse({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      ...(request as object),
    });

    // Registered and forwarded: the worker publishes a server execution request and waits on it.
    let firstSettled = false;
    const firstAttempt = publishActivity().finally(() => { firstSettled = true; });
    await vi.waitFor(() => expect(mocks.publish).toHaveBeenCalledTimes(1));
    const first = validate(mocks.publish.mock.calls[0][0]);
    expect(first.payload).toMatchObject({ tenantId, jobName: JOB, jobId, requestId: expect.any(String), data });
    expect(firstSettled).toBe(false);

    // The server handler's throw is rethrown out of the activity (not returned as { success: false }).
    await expect(mocks.serverRequestHandler!(first)).rejects.toThrow('browser pool unavailable');
    await expect(firstAttempt).rejects.toThrow('browser pool unavailable');
    expect(filed).toBe(0);

    mocks.publish.mockClear();
    const retryAttempt = publishActivity();
    await vi.waitFor(() => expect(mocks.publish).toHaveBeenCalledTimes(1));
    const retry = validate(mocks.publish.mock.calls[0][0]);
    expect(retry.payload.requestId).not.toBe(first.payload.requestId);
    await mocks.serverRequestHandler!(retry);
    await expect(retryAttempt).resolves.toEqual({ success: true });
    expect(filed).toBe(1);
    expect(mocks.receipt).toHaveBeenNthCalledWith(1, tenantId, decisionId);
    expect(mocks.receipt).toHaveBeenNthCalledWith(2, tenantId, decisionId);
  });
});
