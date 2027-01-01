import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { validateVault, developmentSetup, logError } = vi.hoisted(() => ({
  validateVault: vi.fn(), developmentSetup: vi.fn(), logError: vi.fn(),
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
vi.mock('@alga-psa/db', () => ({}));
vi.mock('server/src/lib/jobs/handlers/invoiceZipHandler', () => ({}));
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: async () => ({ getRunnerType: () => 'test' }) }));
vi.mock('server/src/lib/jobs/scheduleContractCadenceReplenishment', () => ({ registerContractCadenceReplenishmentSchedule: vi.fn() }));
vi.mock('server/src/lib/db/db', () => ({}));
vi.mock('@alga-psa/jobs/lib/migrations/tenantHold', () => ({}));
vi.mock('server/src/lib/jobs', () => ({}));
vi.mock('@main-server/lib/validation/emailConfigValidation', () => ({ validateEmailConfiguration: () => ({ warnings: [] }) }));
vi.mock('@main-server/lib/eventBus/subscribers/ticketEmailSubscriber', () => ({ initializeNotificationAccumulator: vi.fn() }));
vi.mock('@alga-psa/email', () => ({
  TenantEmailService: { resolveOutboundSenderForTenant: vi.fn() },
  sendPasswordResetEmail: vi.fn(), StaticTemplateProcessor: {}, EmailProviderManager: {},
}));
vi.mock('@alga-psa/tenancy/server', () => ({ buildTenantPortalUrl: vi.fn() }));
vi.mock('@alga-psa/core/rateLimit', () => ({}));
vi.mock('@main-server/lib/notifications/EventEmailRetryQueue', () => ({}));
vi.mock('@alga-psa/auth', () => ({ registerAuthEmailProvider: vi.fn() }));
vi.mock('@alga-psa/notifications', () => ({}));
vi.mock('@alga-psa/opportunities/lib/quoteLifecycleHooks', () => ({ onQuoteSent: vi.fn() }));
vi.mock('@alga-psa/shared/workflow/runtime', () => ({
  registerWorkflowQuotePublication: vi.fn(), registerWorkflowInAppNotificationDispatcher: vi.fn(),
}));
vi.mock('@alga-psa/workflows/runtime', () => ({
  registerWorkflowDocumentPreviewGenerator: vi.fn(), registerWorkflowEmailProvider: vi.fn(),
}));
vi.mock('@alga-psa/workflows/lib/jobRunnerProvider', () => ({ registerWorkflowScheduleJobRunner: vi.fn() }));
vi.mock('@main-server/config/redisConfig', () => ({}));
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

  afterEach(() => vi.restoreAllMocks());

  it.each(['valid', 'missing', 'incorrect', 'unavailable'])('runs later initialization when credential validation is %s', async (configuration) => {
    const diagnostic = new Error('test diagnostic containing a sensitive value');
    if (configuration === 'valid') validateVault.mockResolvedValue(undefined);
    else validateVault.mockRejectedValue(diagnostic);

    const { initializeApp } = await import('../../../../../../server/src/lib/initializeApp');
    await expect(initializeApp()).resolves.toBeNull();
    expect(validateVault).toHaveBeenCalledOnce();
    expect(developmentSetup).toHaveBeenCalledOnce();
    expect(validateVault.mock.invocationCallOrder[0]).toBeLessThan(developmentSetup.mock.invocationCallOrder[0]);

    const vaultLogs = logError.mock.calls.filter(([message]) => String(message).includes('Credential vault encryption'));
    if (configuration === 'valid') expect(vaultLogs).toHaveLength(0);
    else {
      expect(vaultLogs).toEqual([[expect.stringContaining('Check the configured key')]]);
      expect(JSON.stringify(vaultLogs)).not.toContain(diagnostic.message);
    }
  });
});
