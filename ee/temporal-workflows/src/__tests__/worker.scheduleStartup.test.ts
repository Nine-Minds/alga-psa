import { expect, it, vi } from 'vitest';

const { run, configure, registerInbound, warnEmail } = vi.hoisted(() => ({
  warnEmail: vi.fn(),
  run: vi.fn<() => Promise<void>>(),
  configure: vi.fn<(signal: AbortSignal) => Promise<void>>(),
  registerInbound: vi.fn(async () => {}),
}));

vi.mock('../conversationInboundBoot.js', () => ({ registerConversationInboundAtBoot: registerInbound }));
vi.mock('@temporalio/worker', () => ({
  Runtime: { install: vi.fn() },
  NativeConnection: { connect: vi.fn() },
  bundleWorkflowCode: vi.fn(),
  Worker: { create: async () => ({ getState: () => 'RUNNING', run }) },
}));
vi.mock('../schedules/setupSchedules.js', () => ({ setupSchedules: configure }));
vi.mock('../activities/non-authored-index.js', () => ({}));
vi.mock('../activities/job-activities.js', () => ({ initializeJobHandlersForWorker: vi.fn() }));
vi.mock('../config/startupValidation.js', () => ({ validateStartup: vi.fn(), logConfiguration: vi.fn() }));
vi.mock('../workerHealth.js', () => ({ startWorkerFailureWatchdog: vi.fn() }));
vi.mock('@alga-psa/email', () => ({ warnOnceIfSystemEmailIntendedButMissing: warnEmail }));
vi.mock('@alga-psa/licensing/co-managed-write-admission', () => ({ installCoManagedWriteAdmission: vi.fn() }));
vi.mock('@ee/lib/stripe/offerCatalog/workerRegistration', () => ({}));
vi.mock('@ee/lib/integrations/marketplace/spreadsheetImportWorkerRegistration', () => ({}));

it('runs pollers while Temporal schedule setup is still pending and aborts it when polling ends', async () => {
  const polling = Promise.withResolvers<void>();
  const scheduleRpc = Promise.withResolvers<void>();
  run.mockReturnValue(polling.promise);
  configure.mockReturnValue(scheduleRpc.promise);
  vi.stubEnv('ENABLE_HEALTH_CHECK', 'false');
  const listeners = vi.spyOn(process, 'on');
  const { startWorker } = await import('../worker.js');
  const started = startWorker();

  try {
    await vi.waitFor(() => expect(configure).toHaveBeenCalledOnce());
    expect(warnEmail).toHaveBeenCalledOnce(); // temporal-worker boot reaches the system-email intent warning
    expect(run.mock.calls.length).toBeGreaterThan(0);
    expect(registerInbound).toHaveBeenCalledOnce();
    expect(registerInbound.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]);
    expect(run.mock.invocationCallOrder.at(-1)!).toBeLessThan(configure.mock.invocationCallOrder[0]);
    polling.resolve();
    await started;
    expect(configure.mock.calls[0][0].aborted).toBe(true);
  } finally {
    scheduleRpc.resolve();
    polling.resolve();
    await started;
    for (const [event, listener] of listeners.mock.calls) process.removeListener(event, listener);
    listeners.mockRestore();
    vi.unstubAllEnvs();
  }
});
