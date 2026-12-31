import { createTenantKnex } from '@alga-psa/db';
import {
  inspectMarketplaceSourceRun,
  updateMarketplaceSourceStatus,
  type MarketplaceSourceStatus,
} from '@enterprise/lib/integrations/marketplace';
import {
  badRequest,
  dynamic,
  handleMarketplaceRouteError,
  ok,
  parseJsonBody,
  requireMarketplaceIntegrationAccess,
  runtime,
} from '../../../../_guards';

export { dynamic, runtime };

const DEFAULT_MARKETPLACE_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export async function GET(
  request: Request,
  context: { params: Promise<{ connectionId: string; sourceId: string }> }
): Promise<Response> {
  const access = await requireMarketplaceIntegrationAccess('read');
  if (access instanceof Response) return access;

  try {
    const { connectionId, sourceId } = await context.params;
    const url = new URL(request.url);
    const runId = url.searchParams.get('runId');
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit ? Number(rawLimit) : undefined;
    if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
      return badRequest('limit must be a positive number.');
    }
    const staleAfterRaw = url.searchParams.get('staleAfterMs');
    const staleAfterMs =
      staleAfterRaw && Number.isFinite(Number(staleAfterRaw)) && Number(staleAfterRaw) > 0
        ? Number(staleAfterRaw)
        : DEFAULT_MARKETPLACE_STALE_AFTER_MS;

    const { knex } = await createTenantKnex(access.tenantId);
    const detail = await inspectMarketplaceSourceRun(
      knex,
      access.tenantId,
      connectionId,
      sourceId,
      { runId, limit, staleAfterMs }
    );
    return ok({
      ...detail,
      permissions: { canRead: true, canUpdate: access.canUpdate },
    });
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ connectionId: string; sourceId: string }> }
): Promise<Response> {
  const access = await requireMarketplaceIntegrationAccess('update');
  if (access instanceof Response) return access;

  try {
    const { connectionId, sourceId } = await context.params;
    const body = await parseJsonBody(request);
    if (typeof body.status !== 'string') {
      return badRequest('status is required.');
    }
    const { knex } = await createTenantKnex(access.tenantId);
    const source = await updateMarketplaceSourceStatus(
      knex,
      access.tenantId,
      connectionId,
      sourceId,
      body.status as MarketplaceSourceStatus
    );
    return ok({ source });
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}
