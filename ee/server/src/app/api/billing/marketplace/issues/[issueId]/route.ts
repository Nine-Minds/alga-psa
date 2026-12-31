import { createTenantKnex } from '@alga-psa/db';
import { getMarketplaceBillingIssueDetail } from '@enterprise/lib/integrations/marketplace';
import {
  dynamic,
  handleMarketplaceRouteError,
  ok,
  requireMarketplaceBillingAccess,
  runtime,
} from '../../../../integrations/marketplace/_guards';

export { dynamic, runtime };

export async function GET(
  _request: Request,
  context: { params: Promise<{ issueId: string }> }
): Promise<Response> {
  const access = await requireMarketplaceBillingAccess('read');
  if (access instanceof Response) return access;

  try {
    const { issueId } = await context.params;
    const { knex } = await createTenantKnex(access.tenantId);
    const detail = await getMarketplaceBillingIssueDetail(knex, access.tenantId, issueId);

    return ok({
      ...detail,
      permissions: {
        canRead: true,
        canMutate: access.canMutate,
      },
    });
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}
