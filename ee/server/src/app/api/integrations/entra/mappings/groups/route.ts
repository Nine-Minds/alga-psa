import { badRequest, dynamic, ok, runtime } from '../../_responses';
import { requireEntraAccess } from '../../_guards';
import { entraRouteErrorMessage } from '../../_errors';
import { createTenantKnex, runWithTenant } from '@ee/lib/db';
import { tenantDb } from '@alga-psa/db';
import { getActiveEntraPartnerConnection } from '@ee/lib/integrations/entra/connectionRepository';
import { getEntraProviderAdapter } from '@ee/lib/integrations/entra/providers';

export { dynamic, runtime };

export async function GET(request: Request): Promise<Response> {
  const accessGate = await requireEntraAccess('read');
  if (accessGate instanceof Response) {
    return accessGate;
  }

  const { searchParams } = new URL(request.url);
  const managedTenantId = String(searchParams.get('managedTenantId') || '').trim();
  if (!managedTenantId) {
    return badRequest('managedTenantId is required.');
  }

  const scopeParam = String(searchParams.get('scope') || '').trim().toLowerCase();
  const includeMicrosoft365 =
    scopeParam === 'partition' ||
    String(searchParams.get('includeMicrosoft365') || '').trim().toLowerCase() === 'true';

  try {
    const managedTenant = await runWithTenant(accessGate.tenantId, async () => {
      const { knex } = await createTenantKnex();
      return tenantDb(knex, accessGate.tenantId).table('entra_managed_tenants')
        .where({ managed_tenant_id: managedTenantId })
        .first(['entra_tenant_id']);
    });

    if (!managedTenant?.entra_tenant_id) {
      return badRequest('Managed tenant was not found.');
    }

    const activeConnection = await getActiveEntraPartnerConnection(accessGate.tenantId);
    if (!activeConnection) {
      return badRequest('No active Entra connection exists for this tenant.');
    }

    const provider = getEntraProviderAdapter(activeConnection.connection_type);
    const entraTenantId = String(managedTenant.entra_tenant_id);

    if (includeMicrosoft365 && provider.listDirectoryGroupsForTenant) {
      const groups = await provider.listDirectoryGroupsForTenant({
        tenant: accessGate.tenantId,
        managedTenantId: entraTenantId,
      });

      return ok({
        groups: groups
          .map((group) => ({
            id: group.id,
            displayName: group.displayName || null,
            kind: group.kind,
            securityEnabled: group.securityEnabled,
          }))
          .sort((a, b) => (a.displayName || a.id).localeCompare(b.displayName || b.id)),
      });
    }

    const groups = await provider.listSecurityGroupsForTenant({
      tenant: accessGate.tenantId,
      managedTenantId: entraTenantId,
    });

    return ok({
      groups: groups
        .map((group) => ({
          id: group.id,
          displayName: group.displayName || null,
        }))
        .sort((a, b) => (a.displayName || a.id).localeCompare(b.displayName || b.id)),
    });
  } catch (error: unknown) {
    return badRequest(
      entraRouteErrorMessage(error, 'Failed to load Entra directory groups.', {
        tenantId: accessGate.tenantId,
        route: '/api/integrations/entra/mappings/groups',
      })
    );
  }
}

