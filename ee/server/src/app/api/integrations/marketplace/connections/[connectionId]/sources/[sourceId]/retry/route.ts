import { createTenantKnex } from '@alga-psa/db';
import { retryMarketplaceSourceIngestion } from '@enterprise/lib/integrations/marketplace';
import {
  dynamic,
  handleMarketplaceRouteError,
  ok,
  parseJsonBody,
  requireMarketplaceIntegrationAccess,
  runtime,
} from '../../../../../_guards';

export { dynamic, runtime };

export async function POST(
  request: Request,
  context: { params: Promise<{ connectionId: string; sourceId: string }> }
): Promise<Response> {
  const access = await requireMarketplaceIntegrationAccess('update');
  if (access instanceof Response) return access;

  try {
    const { connectionId, sourceId } = await context.params;
    const body = await parseJsonBody(request);
    const { knex } = await createTenantKnex(access.tenantId);

    const result = await retryMarketplaceSourceIngestion(knex, access.tenantId, {
      connectionId,
      sourceId,
      stagedPageId: typeof body.stagedPageId === 'string' ? body.stagedPageId : null,
      runId: typeof body.runId === 'string' ? body.runId : null,
      actor: access.actorLabel,
      pageSize: typeof body.pageSize === 'number' ? body.pageSize : undefined,
      maxPages: typeof body.maxPages === 'number' ? body.maxPages : undefined,
    });

    return ok(result);
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}
