import type { YeastarRouteDeps } from '@alga-psa/ee-yeastar/lib';
import { getTelephonyProviderAvailability } from '@alga-psa/integrations/lib/telephonyAvailability';
import { resolveInboundWebhookTenantSlug } from '@/lib/inboundWebhooks/tenantResolver';
import { checkInboundWebhookRateLimit } from '@/lib/inboundWebhooks/rateLimitConfig';
import { getJobRunner } from '@/lib/jobs/JobRunnerFactory';

const YEASTAR_RATE_LIMIT_KEY = 'telephony-yeastar';

/**
 * Real server-side wiring for the EE Yeastar webhook handler: the
 * inbound-webhook tenant resolver and rate limiter, the provider-availability
 * helper, and the three job enqueues the handler needs.
 */
export function buildYeastarRouteDeps(): YeastarRouteDeps {
  return {
    resolveTenantSlug: (slug) => resolveInboundWebhookTenantSlug(slug),
    checkRateLimit: async (tenantId) => {
      const result = await checkInboundWebhookRateLimit(tenantId, YEASTAR_RATE_LIMIT_KEY);
      return result.allowed;
    },
    getProviderAvailability: async (tenantId) => {
      const availability = await getTelephonyProviderAvailability('yeastar', { tenantId });
      return availability.enabled
        ? { enabled: true }
        : { enabled: false, message: availability.message };
    },
    enqueueCanonicalCall: async ({ tenantId, record }) => {
      const runner = await getJobRunner();
      await runner.scheduleJob('process-telephony-canonical-call', { tenantId, record });
    },
    enqueueCallEvent: async ({ tenantId, event }) => {
      const runner = await getJobRunner();
      await runner.scheduleJob('process-yeastar-call-event', { tenantId, event });
    },
    enqueueExtensionRefresh: async ({ tenantId }) => {
      const runner = await getJobRunner();
      await runner.scheduleJob('refresh-yeastar-extensions', { tenantId });
    },
  };
}
