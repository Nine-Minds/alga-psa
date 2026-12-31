import { createTenantKnex } from '@alga-psa/db';
import {
  listMarketplaceBillingIssueQueue,
  type MarketplaceReconciliationIssueCode,
  type MarketplaceReconciliationIssueSeverity,
  type MarketplaceReconciliationIssueStatus,
} from '@enterprise/lib/integrations/marketplace';
import {
  badRequest,
  dynamic,
  handleMarketplaceRouteError,
  ok,
  requireMarketplaceBillingAccess,
  runtime,
} from '../../../integrations/marketplace/_guards';

export { dynamic, runtime };

const VALID_ISSUE_STATUS_FILTERS = new Set<string>(['open', 'acknowledged', 'resolved', 'all']);

export async function GET(request: Request): Promise<Response> {
  const access = await requireMarketplaceBillingAccess('read');
  if (access instanceof Response) return access;

  try {
    const url = new URL(request.url);
    const rawStatusParam = url.searchParams.get('status');
    if (rawStatusParam !== null && rawStatusParam !== '' && !VALID_ISSUE_STATUS_FILTERS.has(rawStatusParam)) {
      return badRequest(
        'status must be one of "open", "acknowledged", "resolved", or "all".',
        'invalid_input'
      );
    }
    const statusParam = (rawStatusParam || null) as
      | MarketplaceReconciliationIssueStatus
      | 'all'
      | null;
    const severityParam = url.searchParams.get('severity') as
      | MarketplaceReconciliationIssueSeverity
      | null;
    const clientIdParam = url.searchParams.get('clientId');
    const issueCodeParam = url.searchParams.get('issueCode') as
      | MarketplaceReconciliationIssueCode
      | null;
    const includeResolved = url.searchParams.get('includeResolved') === 'true';

    const { knex } = await createTenantKnex(access.tenantId);
    const queue = await listMarketplaceBillingIssueQueue(knex, access.tenantId, {
      ...(statusParam ? { status: statusParam } : {}),
      ...(severityParam ? { severity: severityParam } : {}),
      ...(clientIdParam ? { clientId: clientIdParam } : {}),
      ...(issueCodeParam ? { issueCode: issueCodeParam } : {}),
      includeResolved,
    });

    return ok({
      ...queue,
      permissions: {
        canRead: true,
        canMutate: access.canMutate,
      },
    });
  } catch (error) {
    return handleMarketplaceRouteError(error);
  }
}
