import { badRequest, dynamic, ok, runtime } from '../_responses';
import { requireEntraAccess } from '../_guards';
import { entraRouteErrorMessage } from '../_errors';
import { listConfirmedEntraMappings } from '@ee/lib/integrations/entra/mapping/confirmedMappingsService';

export { dynamic, runtime };

/**
 * The confirmed mappings, named. Everything downstream of setup — the pilot
 * control, the clients list, run history that says "Contoso only" — needs
 * tenant-to-client pairs with the client's actual name, which the mapping
 * *preview* (a matching proposal) does not provide.
 */
export async function GET(request?: Request): Promise<Response> {
  const accessGate = await requireEntraAccess('read');
  if (accessGate instanceof Response) {
    return accessGate;
  }

  let filter: { managedTenantId?: string; mappingId?: string; clientId?: string } | undefined;
  if (request?.url) {
    const { searchParams } = new URL(request.url);
    const managedTenantId = searchParams.get('managedTenantId')?.trim() || undefined;
    const mappingId = searchParams.get('mappingId')?.trim() || undefined;
    const clientId = searchParams.get('clientId')?.trim() || undefined;
    if (managedTenantId || mappingId || clientId) {
      filter = { managedTenantId, mappingId, clientId };
    }
  }

  try {
    const mappings = filter
      ? await listConfirmedEntraMappings(accessGate.tenantId, filter)
      : await listConfirmedEntraMappings(accessGate.tenantId);
    return ok({ mappings });
  } catch (error: unknown) {
    return badRequest(
      entraRouteErrorMessage(error, 'Failed to load Entra tenant mappings.', {
        tenantId: accessGate.tenantId,
        route: '/api/integrations/entra/mappings',
      })
    );
  }
}
