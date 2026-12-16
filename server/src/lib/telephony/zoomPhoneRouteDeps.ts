import type { ZoomRouteDeps } from '@alga-psa/ee-zoom-phone';
import { getTelephonyProviderAvailability } from '@alga-psa/integrations/lib/telephonyAvailability';
import { resolveInboundWebhookTenantSlug } from '@/lib/inboundWebhooks/tenantResolver';
import { checkInboundWebhookRateLimit } from '@/lib/inboundWebhooks/rateLimitConfig';
import { getJobRunner } from '@/lib/jobs/JobRunnerFactory';

export function buildZoomPhoneRouteDeps(): ZoomRouteDeps {
  return {
    resolveTenantSlug: resolveInboundWebhookTenantSlug,
    checkRateLimit: async tenantId =>
      (await checkInboundWebhookRateLimit(tenantId, 'telephony-zoom-phone')).allowed,
    secret: async tenantId => (await import('@alga-psa/ee-zoom-phone')).zoomWebhookSecret(tenantId),
    activeAccount: async tenantId => {
      const availability = await getTelephonyProviderAvailability('zoom-phone', { tenantId });
      if (!availability.enabled) return null;
      const loaded = await (await import('@alga-psa/ee-zoom-phone')).zoomProvider(tenantId);
      return loaded?.row.status === 'active' ? loaded.config.account_id : null;
    },
    enqueue: async (tenantId, event) => {
      const runner = await getJobRunner();
      await runner.scheduleJob('process-zoom-phone-event', { tenantId, event });
    },
  };
}
