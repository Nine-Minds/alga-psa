import { createTenantKnex } from '@alga-psa/db';
import {
  mapAndReEvaluateMarketplaceIssue,
  type MapAndReEvaluateInput,
} from '@enterprise/lib/integrations/marketplace';
import {
  badRequest,
  dynamic,
  handleMarketplaceRouteError,
  ok,
  parseJsonBody,
  requireMarketplaceBillingAccess,
  runtime,
} from '../../../../integrations/marketplace/_guards';

export { dynamic, runtime };

export async function POST(request: Request): Promise<Response> {
  const access = await requireMarketplaceBillingAccess('update');
  if (access instanceof Response) return access;

  try {
    const body = await parseJsonBody(request);
    const mode = body.mode;
    if (mode !== 'mapping_review' && mode !== 'subject_mapping' && mode !== 'supplier_offer') {
      return badRequest(
        'mode must be one of "mapping_review", "subject_mapping", or "supplier_offer".'
      );
    }

    const { knex } = await createTenantKnex(access.tenantId);
    const result = await mapAndReEvaluateMarketplaceIssue(knex, access.tenantId, {
      ...(body as unknown as Omit<MapAndReEvaluateInput, 'actor'>),
      mode,
      actor: access.actorLabel,
    });

    return ok(result);
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}
