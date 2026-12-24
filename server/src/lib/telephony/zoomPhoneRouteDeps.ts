import { v5 as uuidv5 } from 'uuid';
import type { ZoomRouteDeps } from '@alga-psa/ee-zoom-phone';
import { getTelephonyProviderAvailability } from '@alga-psa/integrations/lib/telephonyAvailability';
import { resolveInboundWebhookTenantSlug } from '@/lib/inboundWebhooks/tenantResolver';
import { checkInboundWebhookRateLimit } from '@/lib/inboundWebhooks/rateLimitConfig';
import { getJobRunner } from '@/lib/jobs/JobRunnerFactory';

// The rate limiter looks up a UUID in inbound_webhooks. A stable provider
// subject gets the default limit without sharing another webhook's bucket.
const zoomRateLimitId = uuidv5('https://zoom.us/phone', uuidv5.URL);
// Not a UUID, so refusing an unsigned request needs no limit lookup.
const unverifiedRateLimitId = 'zoom-phone-unverified';

export function buildZoomPhoneRouteDeps(): ZoomRouteDeps {
  return {
    resolveTenantSlug: resolveInboundWebhookTenantSlug,
    checkRateLimit: (tenantId, verified) =>
      checkInboundWebhookRateLimit(tenantId, verified ? zoomRateLimitId : unverifiedRateLimitId),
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
