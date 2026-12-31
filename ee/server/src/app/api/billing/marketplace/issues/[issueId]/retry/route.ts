import { createTenantKnex } from '@alga-psa/db';
import { retryMarketplaceBillingIssue } from '@enterprise/lib/integrations/marketplace';
import {
  dynamic,
  handleMarketplaceRouteError,
  ok,
  parseJsonBody,
  requireMarketplaceBillingAccess,
  runtime,
} from '../../../../../integrations/marketplace/_guards';

export { dynamic, runtime };

export async function POST(
  request: Request,
  context: { params: Promise<{ issueId: string }> }
): Promise<Response> {
  const access = await requireMarketplaceBillingAccess('update');
  if (access instanceof Response) return access;

  try {
    const { issueId } = await context.params;
    const body = await parseJsonBody(request);
    const { knex } = await createTenantKnex(access.tenantId);

    const result = await retryMarketplaceBillingIssue(knex, access.tenantId, {
      issueId,
      actor: access.actorLabel,
      retrySource: typeof body.retrySource === 'boolean' ? body.retrySource : true,
    });

    return ok(result);
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}
