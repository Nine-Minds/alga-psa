import { createTenantKnex } from '@alga-psa/db';
import {
  updateMarketplaceConnectionConfig,
  type UpdateMarketplaceConnectionInputDto,
} from '@enterprise/lib/integrations/marketplace';
import {
  dynamic,
  handleMarketplaceRouteError,
  ok,
  parseJsonBody,
  requireMarketplaceIntegrationAccess,
  runtime,
} from '../../_guards';

export { dynamic, runtime };

export async function PATCH(
  request: Request,
  context: { params: Promise<{ connectionId: string }> }
): Promise<Response> {
  const access = await requireMarketplaceIntegrationAccess('update');
  if (access instanceof Response) return access;

  try {
    const { connectionId } = await context.params;
    const body = await parseJsonBody(request);
    const { knex } = await createTenantKnex(access.tenantId);
    const updated = await updateMarketplaceConnectionConfig(
      knex,
      access.tenantId,
      connectionId,
      body as unknown as UpdateMarketplaceConnectionInputDto
    );
    return ok({ connection: updated });
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}
