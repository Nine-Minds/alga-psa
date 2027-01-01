import { createTenantKnex } from '@alga-psa/db';
import {
  createMarketplaceSourceForConnection,
  type CreateMarketplaceSourceInputDto,
} from '@enterprise/lib/integrations/marketplace';
import {
  dynamic,
  handleMarketplaceRouteError,
  ok,
  parseJsonBody,
  requireMarketplaceIntegrationAccess,
  runtime,
} from '../../../_guards';

export { dynamic, runtime };

export async function POST(
  request: Request,
  context: { params: Promise<{ connectionId: string }> }
): Promise<Response> {
  const access = await requireMarketplaceIntegrationAccess('update');
  if (access instanceof Response) return access;

  try {
    const { connectionId } = await context.params;
    const body = await parseJsonBody(request);
    const { knex } = await createTenantKnex(access.tenantId);
    const source = await createMarketplaceSourceForConnection(knex, access.tenantId, {
      ...(body as unknown as Omit<CreateMarketplaceSourceInputDto, 'connectionId'>),
      connectionId,
    });
    return ok({ source }, 201);
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}
