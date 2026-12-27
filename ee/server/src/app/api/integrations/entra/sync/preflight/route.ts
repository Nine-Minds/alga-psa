import { isEntraOperatorError } from '@ee/lib/integrations/entra/entraOperatorError';
import { badRequest, dynamic, ok, parseJsonBody, runtime } from '../../_responses';
import { requireEntraAccess } from '../../_guards';
import { runEntraPreflight } from '@ee/lib/integrations/entra/sync/preflightService';
import { entraRouteErrorMessage } from '../../_errors';
import { parseEntraUserFilterConfig, validateEntraUserFilterConfig } from '@ee/lib/integrations/entra/sync/userFilterConfig';

export { dynamic, runtime };

export async function POST(request: Request): Promise<Response> {
  // A preflight reads the directory and writes only its own audit row, but it
  // is still an operator action against the integration, so it takes the same
  // update gate as running a sync.
  const accessGate = await requireEntraAccess('update');
  if (accessGate instanceof Response) {
    return accessGate;
  }

  const body = await parseJsonBody(request);
  const managedTenantId = typeof body.managedTenantId === 'string' ? body.managedTenantId.trim() : '';
  const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';

  if (!managedTenantId && !clientId) {
    return badRequest('preflight requires managedTenantId or clientId');
  }

  const sampleLimit =
    typeof body.sampleLimit === 'number' && Number.isFinite(body.sampleLimit)
      ? Math.min(Math.max(Math.trunc(body.sampleLimit), 1), 100)
      : undefined;

  try {
    const fieldSyncConfigOverride =
      body.fieldSyncConfig && typeof body.fieldSyncConfig === 'object' && !Array.isArray(body.fieldSyncConfig)
        ? (body.fieldSyncConfig as Record<string, unknown>)
        : null;
    const userFilterConfigOverride = body.userFilterConfig
      ? validateEntraUserFilterConfig(body.userFilterConfig).config
      : null;
    if (body.userFilterConfig && !userFilterConfigOverride) return badRequest('Invalid user filter configuration.');

    const result = await runEntraPreflight({
      tenantId: accessGate.tenantId,
      managedTenantId: managedTenantId || null,
      clientId: clientId || null,
      userId: accessGate.userId,
      sampleLimit,
      fieldSyncConfigOverride,
      userFilterConfigOverride: userFilterConfigOverride ? parseEntraUserFilterConfig(userFilterConfigOverride) : null,
    });

    return ok(result);
  } catch (error: unknown) {
    if (isEntraOperatorError(error) && error.code === 'mapping-missing') {
      return badRequest(error.message);
    }

    return new Response(
      JSON.stringify({
        success: false,
        error: entraRouteErrorMessage(error, 'Entra preflight failed.', {
          tenantId: accessGate.tenantId,
          route: '/api/integrations/entra/sync/preflight',
        }),
      }),
      {
        status: 502,
        headers: { 'content-type': 'application/json' },
      }
    );
  }
}
