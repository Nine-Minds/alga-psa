import { ApiOpenApiRegistry, zOpenApi } from '../registry';
import { rmmDeviceSyncUpdateSchema, rmmSyncTriggerSchema } from '../../schemas/rmmIntegrationSchemas';
import { DEVICE_SYNC_MAX_MINUTES, DEVICE_SYNC_MIN_MINUTES } from '@alga-psa/integrations/lib/rmm/deviceSyncBounds';

/**
 * Integration-level RMM management.
 *
 * Distinct from the per-asset RMM routes under /api/v1/assets/{id}/rmm, which
 * act on one device. These configure and drive the sync that populates those
 * devices in the first place — the piece that previously existed only in the
 * settings UI, which is awkward for anyone onboarding tenants programmatically.
 */
export function registerRmmIntegrationRoutes(registry: ApiOpenApiRegistry) {
  const tag = 'RMM Integrations';

  const RmmProviderParam = registry.registerSchema(
    'RmmProviderParam',
    zOpenApi.object({
      provider: zOpenApi
        .string()
        .describe(
          'Configured RMM provider slug, for example tacticalrmm or unifi. UniFi is available in Enterprise. Device sync requires a registered strategy for the provider.'
        ),
    })
  );

  const RmmIntegrationStatus = registry.registerSchema(
    'RmmIntegrationStatus',
    zOpenApi.object({
      provider: zOpenApi.string().describe('RMM provider slug.'),
      integrationId: zOpenApi.string().guid(),
      isActive: zOpenApi.boolean().describe('Whether the integration is connected and enabled.'),
      syncStatus: zOpenApi.string().nullable().describe("Last sync outcome: 'completed', 'error', 'syncing', or 'pending'."),
      syncError: zOpenApi.string().nullable().describe('Failure or warning detail from the last run.'),
      connectedAt: zOpenApi.string().datetime().nullable(),
      lastSyncAt: zOpenApi
        .string()
        .datetime()
        .nullable()
        .describe('Any sync, scheduled or manual. A manual full sync advances this too.'),
      lastIncrementalSyncAt: zOpenApi
        .string()
        .datetime()
        .nullable()
        .describe(
          'Last successful device sync recorded by the shared sync strategy, whether scheduled or triggered through this API. UniFi still runs a full scan.'
        ),
      deviceCount: zOpenApi.number().int().describe('Assets currently attributed to this provider.'),
      deviceSyncEnabled: zOpenApi.boolean().describe('Whether a recurring device sync is scheduled.'),
      deviceSyncIntervalMinutes: zOpenApi
        .number()
        .int()
        .describe(`Cadence in minutes, ${DEVICE_SYNC_MIN_MINUTES} to ${DEVICE_SYNC_MAX_MINUTES}. Meaningful only when deviceSyncEnabled is true.`),
    })
  );

  const DeviceSyncUpdateBody = registry.registerSchema('RmmDeviceSyncUpdateBody', rmmDeviceSyncUpdateSchema);
  const SyncTriggerBody = registry.registerSchema('RmmSyncTriggerBody', rmmSyncTriggerSchema);

  const SyncTriggerResponse = registry.registerSchema(
    'RmmSyncTriggerResponse',
    zOpenApi.object({
      provider: zOpenApi.string(),
      syncType: zOpenApi.enum(['full', 'incremental']).describe('Requested sync type. UniFi scans every mapped site for either value.'),
      devicesProcessed: zOpenApi.number().int(),
      startedAt: zOpenApi.string().datetime(),
      finishedAt: zOpenApi.string().datetime(),
    })
  );

  const StatusEnvelope = zOpenApi.object({ data: RmmIntegrationStatus });
  const syncErrorEnvelope = (codeDescription: string) => zOpenApi.object({
    error: zOpenApi.object({
      code: zOpenApi.string().describe(codeDescription),
      message: zOpenApi.string(),
      details: zOpenApi.unknown().optional(),
    }),
  });

  const errors = {
    400: { description: 'Invalid request body, provider without a device sync, or an inactive integration.' },
    401: { description: 'Missing or invalid API key.' },
    403: { description: 'API key lacks the system_settings permission.' },
    404: { description: 'No integration configured for this provider.' },
  };

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/integrations/rmm',
    summary: 'List RMM integrations',
    description:
      'Status of every configured RMM integration, including whether a recurring device sync is scheduled, its cadence, and when it last ran.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    responses: {
      200: { description: 'Configured RMM integrations.', schema: zOpenApi.object({ data: zOpenApi.array(RmmIntegrationStatus) }) },
      ...errors,
    },
    extensions: { 'x-permission': 'system_settings:read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/integrations/rmm/{provider}',
    summary: 'Get an RMM integration',
    description: 'Status of a single RMM integration.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: RmmProviderParam },
    responses: { 200: { description: 'Integration status.', schema: StatusEnvelope }, ...errors },
    extensions: { 'x-permission': 'system_settings:read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/integrations/rmm/{provider}/device-sync',
    summary: 'Configure the scheduled device sync',
    description:
      'Turns the recurring device sync on or off and sets its cadence. Writes desired state only — the scheduler reconciles the actual schedule within a few minutes, so a change is not instantaneous. Returns the integration status after the write.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: RmmProviderParam, body: { schema: DeviceSyncUpdateBody } },
    responses: { 200: { description: 'Updated integration status.', schema: StatusEnvelope }, ...errors },
    extensions: { 'x-permission': 'system_settings:update' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/integrations/rmm/{provider}/sync',
    summary: 'Run a device sync now',
    description:
      'Runs a device sync immediately, through the same code path as the scheduled job. Synchronous: the response is sent when the sync finishes, which on a large estate can take minutes. A provider failure returns an error and leaves the shared sync cursor untouched. UniFi always scans every mapped site, including when syncType is omitted or set to incremental.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: RmmProviderParam, body: { schema: SyncTriggerBody, required: false } },
    responses: {
      200: { description: 'Sync completed.', schema: zOpenApi.object({ data: SyncTriggerResponse }) },
      ...errors,
      401: {
        description: 'The PSA API key is missing or invalid, or UniFi rejected the credentials configured for the integration.',
        schema: syncErrorEnvelope('UNAUTHORIZED for PSA API key authentication. UNKNOWN_ERROR when UniFi rejects its configured credentials.'),
      },
      403: {
        description: 'The PSA caller is forbidden from triggering sync, or the UniFi Cloud Connector denied access to every mapped site.',
        schema: syncErrorEnvelope('FORBIDDEN for missing PSA permissions. UNKNOWN_ERROR when the UniFi Cloud Connector denies every mapped site. Other PSA access policies may supply their own codes.'),
      },
      500: {
        description: 'An unexpected error, an incomplete device scan, or a missing stored UniFi API key for every mapped site. A partial UniFi scan can reconcile accessible sites and still return an error. The shared sync cursor advances only after a successful scan.',
        schema: syncErrorEnvelope('INTERNAL_ERROR when the sync strategy reports a partial scan as a failure. UNKNOWN_ERROR when the stored UniFi API key is missing for every mapped site and must be replaced.'),
      },
    },
    extensions: { 'x-permission': 'system_settings:update' },
    edition: 'both',
  });
}
