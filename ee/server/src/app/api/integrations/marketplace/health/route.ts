import { createTenantKnex } from '@alga-psa/db';
import { listMarketplaceSyncHealthOverview } from '@enterprise/lib/integrations/marketplace';
import {
  dynamic,
  handleMarketplaceRouteError,
  ok,
  requireMarketplaceIntegrationAccess,
  runtime,
} from '../_guards';

export { dynamic, runtime };

export async function GET(request: Request): Promise<Response> {
  const access = await requireMarketplaceIntegrationAccess('read');
  if (access instanceof Response) return access;

  try {
    const url = new URL(request.url);
    const staleAfterRaw = url.searchParams.get('staleAfterMs');
    const staleAfterMs =
      staleAfterRaw && Number.isFinite(Number(staleAfterRaw)) && Number(staleAfterRaw) > 0
        ? Number(staleAfterRaw)
        : undefined;

    const { knex } = await createTenantKnex(access.tenantId);
    const overview = await listMarketplaceSyncHealthOverview(knex, access.tenantId, {
      staleAfterMs,
    });

    return ok({
      ...overview,
      permissions: {
        canRead: true,
        canUpdate: access.canUpdate,
      },
    });
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}
