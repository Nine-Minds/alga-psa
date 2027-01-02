import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { validateVault, developmentSetup, logError, registerAuthEmailProvider, sendPasswordResetEmail } = vi.hoisted(() => ({
  validateVault: vi.fn(), developmentSetup: vi.fn(), logError: vi.fn(),
  registerAuthEmailProvider: vi.fn(), sendPasswordResetEmail: vi.fn(),
}));

vi.mock('@main-server/lib/features', () => ({ isEnterprise: true }));
vi.mock('@main-server/lib/eventBus/initialize', () => ({ initializeEventBus: vi.fn(), cleanupEventBus: vi.fn() }));
vi.mock('@alga-psa/core', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: logError },
  registerFeatureFlagChecker: vi.fn(),
  registerJobEnqueuer: vi.fn(),
  registerScheduledJobEnqueuer: vi.fn(),
  registerScheduledJobCanceler: vi.fn(),
}));
vi.mock('server/src/config/envConfig', () => ({ validateEnv: vi.fn() }));
vi.mock('server/src/config/criticalEnvValidation', () => ({
  validateRequiredConfiguration: vi.fn(), validateDatabaseConnectivity: vi.fn(), validateSecretUniqueness: vi.fn(),
}));
vi.mock('dotenv', () => ({ config: vi.fn() }));
vi.mock('@alga-psa/db', () => ({
  getAdminConnection: async () => ({}),
  tenantDb: () => ({
    unscoped: () => ({
      where: vi.fn().mockReturnThis(),
      first: async () => undefined,
    }),
  }),
}));
vi.mock('server/src/lib/jobs/handlers/invoiceZipHandler', () => ({}));
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({
  initializeJobRunner: async () => ({ getRunnerType: () => 'test' }),
  stopJobRunner: vi.fn(),
}));
vi.mock('server/src/lib/jobs/scheduleContractCadenceReplenishment', () => ({ registerContractCadenceReplenishmentSchedule: vi.fn() }));
vi.mock('server/src/lib/db/db', () => ({}));
vi.mock('@alga-psa/jobs/lib/migrations/tenantHold', () => ({}));
vi.mock('server/src/lib/jobs', () => ({}));
vi.mock('@main-server/lib/validation/emailConfigValidation', () => ({ validateEmailConfiguration: () => ({ warnings: [] }) }));
vi.mock('@main-server/lib/eventBus/subscribers/ticketEmailSubscriber', () => ({
  initializeNotificationAccumulator: vi.fn(),
  shutdownNotificationAccumulator: vi.fn(),
}));
vi.mock('@alga-psa/email', () => ({
  TenantEmailService: { resolveOutboundSenderForTenant: vi.fn() },
  sendPasswordResetEmail, StaticTemplateProcessor: {}, EmailProviderManager: {},
  resolveSystemEmailState: () => ({ state: 'disabled' }),
}));
vi.mock('@alga-psa/tenancy/server', () => ({ buildTenantPortalUrl: vi.fn() }));
vi.mock('@alga-psa/core/rateLimit', () => ({}));
vi.mock('@main-server/lib/notifications/EventEmailRetryQueue', () => ({}));
vi.mock('@alga-psa/auth', () => ({ registerAuthEmailProvider }));
vi.mock('@alga-psa/notifications', () => ({}));
vi.mock('@alga-psa/opportunities/lib/quoteLifecycleHooks', () => ({ onQuoteSent: vi.fn() }));
vi.mock('@alga-psa/shared/workflow/runtime', () => ({
  registerWorkflowQuotePublication: vi.fn(), registerWorkflowInAppNotificationDispatcher: vi.fn(),
}));
vi.mock('@alga-psa/workflows/runtime', () => ({
  registerWorkflowDocumentPreviewGenerator: vi.fn(), registerWorkflowEmailProvider: vi.fn(),
}));
vi.mock('@alga-psa/workflows/lib/jobRunnerProvider', () => ({ registerWorkflowScheduleJobRunner: vi.fn() }));
vi.mock('@alga-psa/core/redis', () => ({
  closeAllRedisClients: vi.fn(),
  getSharedRedisClient: vi.fn(),
}));
vi.mock('@main-server/lib/storage/registerEnterpriseStorageProviders', () => ({ registerEnterpriseStorageProviders: vi.fn() }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: () => ({ getAppSecret: vi.fn() }) }));
vi.mock('@main-server/lib/api/rateLimit/apiRateLimitConfigGetter', () => ({}));
vi.mock('@main-server/lib/webhooks/rateLimitConfig', () => ({}));
vi.mock('@main-server/lib/inboundWebhooks/rateLimitConfig', () => ({}));
vi.mock('@main-server/lib/inboundWebhooks/actions/bootstrap', () => ({ bootstrapInboundWebhookActions: vi.fn() }));
vi.mock('@main-server/lib/webhooks/WebhookDeliveryQueue', () => ({}));
vi.mock('@main-server/lib/webhooks/processWebhookDeliveryJob', () => ({}));
vi.mock('@main-server/lib/feature-flags/featureFlags', () => ({ featureFlags: {} }));
vi.mock('@main-server/lib/developmentEnvironmentSetup', () => ({ setupDevelopmentEnvironment: developmentSetup }));
vi.mock('@enterprise/lib/credentials/encryption', () => ({ assertCredentialEncryptionConfigured: validateVault }));

describe('initializeApp credential vault validation', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    const registerListener = process.on.bind(process);
    vi.spyOn(process, 'on').mockImplementation((event, callback) =>
      event === 'SIGINT' || event === 'SIGTERM' ? process : registerListener(event, callback));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    globalThis.__algaCredentialEncryptionState = undefined;
  });

  it.each(['valid', 'missing', 'incorrect', 'unavailable'])('runs later initialization when credential validation is %s', async (configuration) => {
    const diagnostic = new Error('test diagnostic containing a sensitive value');
    if (configuration === 'valid') validateVault.mockResolvedValue(undefined);
    else validateVault.mockRejectedValue(diagnostic);

    const { initializeApp } = await import('../../../../../../server/src/lib/initializeApp');
    await expect(initializeApp()).resolves.toBeNull();
    expect(validateVault).toHaveBeenCalledOnce();
    expect(developmentSetup).toHaveBeenCalledOnce();
    expect(registerAuthEmailProvider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sendPasswordResetEmail,
      getTenantEmailService: expect.any(Function),
    }));
    expect(validateVault.mock.invocationCallOrder[0]).toBeLessThan(developmentSetup.mock.invocationCallOrder[0]);

    const vaultLogs = logError.mock.calls.filter(([message]) => String(message).includes('Credential vault encryption'));
    if (configuration === 'valid') expect(vaultLogs).toHaveLength(0);
    else {
      expect(vaultLogs).toEqual([[expect.stringContaining('Check the configured key')]]);
      expect(JSON.stringify(vaultLogs)).not.toContain(diagnostic.message);
    }
  });

  it.each(['encrypt', 'decrypt'])('continues startup and cancels a stalled Transit %s response body', async (stallAt) => {
    const operations: string[] = [];
    let mode: 'stall' | 'unavailable' | 'ready' = 'stall';
    let cancelled = false;
    const endpoint = createServer((request, response) => {
      request.resume();
      const operation = request.url?.split('/')[3] ?? '';
      operations.push(operation);
      if (mode === 'stall' && operation === stallAt) {
        response.on('close', () => { cancelled = !response.writableEnded; });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"data":');
        return;
      }
      if (mode === 'unavailable') {
        response.writeHead(503).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        data: operation === 'encrypt'
          ? { ciphertext: 'vault:v1:synthetic' }
          : { plaintext: Buffer.from('credential vault startup validation').toString('base64') },
      }));
    });
    endpoint.listen(0, '127.0.0.1');
    try {
      await once(endpoint, 'listening');
      const address = endpoint.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture HTTP port');
      vi.stubEnv('ALGA_VAULT_ADDR', `http://127.0.0.1:${address.port}`);
      vi.stubEnv('ALGA_VAULT_TOKEN', 'synthetic-test-token');
      vi.stubEnv('VAULT_TOKEN_FILE', undefined);
      vi.stubEnv('ALGA_VAULT_TRANSIT_MOUNT', 'transit');
      const startup = await import('@ee/lib/credentials/encryption');
      validateVault.mockImplementation(startup.assertCredentialEncryptionConfigured);
      const { initializeApp } = await import('../../../../../../server/src/lib/initializeApp');
      const init = initializeApp();
      const started = performance.now();
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          init,
          new Promise<'deadline'>(resolve => { watchdog = setTimeout(() => resolve('deadline'), 7_000); }),
        ]);
        expect(operations).toEqual(stallAt === 'encrypt' ? ['encrypt'] : ['encrypt', 'decrypt']);
        expect(result).toBeNull();
        expect(performance.now() - started).toBeLessThan(7_000);
      } finally {
        clearTimeout(watchdog);
        // Release the fixture even on the pre-fix implementation.
        if (!developmentSetup.mock.calls.length) endpoint.closeAllConnections();
        await init;
      }
      await vi.waitFor(() => expect(cancelled).toBe(true));
      expect(developmentSetup).toHaveBeenCalledOnce();
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('Credential vault encryption validation failed'));

      vi.resetModules();
      const action = await import('@ee/lib/credentials/encryption');
      expect(action.ensureCredentialEncryptionAvailable).not.toBe(startup.ensureCredentialEncryptionAvailable);
      const save = () => action.encryptCredentialValues({ password: 'synthetic value', otpSecret: null });
      mode = 'unavailable';
      await expect(save()).rejects.toThrow(/vault encryption is unavailable/);
      mode = 'ready';
      await expect(save()).resolves.toMatchObject({ passwordCiphertext: 'vault:v1:synthetic' });
      expect(operations.slice(-4)).toEqual(['encrypt', 'encrypt', 'decrypt', 'encrypt']);
    } finally {
      const closed = once(endpoint, 'close');
      endpoint.close();
      endpoint.closeAllConnections();
      await closed;
    }
  }, 12_000);
});
