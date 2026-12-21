import { createTenantKnex } from '@alga-psa/db';
import {
  createMarketplaceConnectionAndSources,
  listMarketplaceSyncHealthOverview,
  type CreateMarketplaceConnectionInputDto,
} from '@enterprise/lib/integrations/marketplace';
import {
  dynamic,
  handleMarketplaceRouteError,
  ok,
  parseJsonBody,
  requireMarketplaceIntegrationAccess,
  runtime,
} from '../_guards';

export { dynamic, runtime };

export async function GET(): Promise<Response> {
  const access = await requireMarketplaceIntegrationAccess('read');
  if (access instanceof Response) return access;

  try {
    const { knex } = await createTenantKnex(access.tenantId);
    const overview = await listMarketplaceSyncHealthOverview(knex, access.tenantId);
    return ok({
      providers: overview.providers,
      connections: overview.connections,
      permissions: { canRead: true, canUpdate: access.canUpdate },
    });
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}

export async function POST(request: Request): Promise<Response> {
  const access = await requireMarketplaceIntegrationAccess('update');
  if (access instanceof Response) return access;

  try {
    const body = await parseJsonBody(request);
    const { knex } = await createTenantKnex(access.tenantId);
    const created = await createMarketplaceConnectionAndSources(
      knex,
      access.tenantId,
      body as unknown as CreateMarketplaceConnectionInputDto
    );
    return ok(created, 201);
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}
