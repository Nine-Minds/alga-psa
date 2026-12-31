import { createTenantKnex } from '@alga-psa/db';
import { acknowledgeMarketplaceBillingIssue } from '@enterprise/lib/integrations/marketplace';
import {
  badRequest,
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
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason) {
      return badRequest('A reason is required to acknowledge a billing issue.', 'invalid_reason');
    }

    const { knex } = await createTenantKnex(access.tenantId);
    const result = await acknowledgeMarketplaceBillingIssue(knex, access.tenantId, {
      issueId,
      actor: access.actorLabel,
      reason,
    });

    return ok(result);
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}
