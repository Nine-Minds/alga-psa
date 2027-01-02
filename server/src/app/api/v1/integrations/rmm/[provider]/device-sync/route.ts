/**
 * RMM Device Sync Schedule API
 * PUT /api/v1/integrations/rmm/{provider}/device-sync — turn the recurring
 * device sync on or off and set its cadence.
 *
 * Writes desired state only. The reconciler converges the actual schedule on
 * its next pass (a few minutes), so it stays the single place that decides what
 * schedules exist — the same contract the settings UI writes against.
 */
import { NextRequest } from 'next/server';
import { rmmDeviceSyncUpdateSchema } from '@/lib/api/schemas/rmmIntegrationSchemas';
import { hasApiContextPermission } from '@/lib/api/middleware/apiContextPermission';
import { createTenantKnex } from '@/lib/db';
import { withApiKeyAuth } from '@/lib/api/middleware/apiAuthMiddleware';
import {
  createSuccessResponse,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@/lib/api/middleware/apiMiddleware';
import {
  readRmmIntegrationStatuses,
  writeDeviceSyncSettings,
} from '@alga-psa/integrations/lib/rmm/rmmIntegrationStatus';

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider } = await params;

  const handler = await withApiKeyAuth(async (req) => {
    if (!req.context?.user) throw new ForbiddenError('User context required');

    const { knex, tenant } = await createTenantKnex(req.context.tenant);
    if (!(await hasApiContextPermission(req.context, 'system_settings', 'update', knex))) {
      throw new ForbiddenError('Permission denied: Cannot update RMM integrations');
    }

    const parsed = rmmDeviceSyncUpdateSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      throw new ValidationError('Invalid request body', parsed.error.issues);
    }

    const result = await writeDeviceSyncSettings(knex, tenant!, {
      provider: provider as never,
      enabled: parsed.data.enabled,
      intervalMinutes: parsed.data.intervalMinutes,
    });
    if (!result.found) {
      throw new NotFoundError(`No ${provider} integration is configured for this tenant`);
    }

    const statuses = await readRmmIntegrationStatuses(knex, tenant!);
    return createSuccessResponse(statuses[provider]);
  });

  return handler(request);
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
