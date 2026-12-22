import { badRequest, conflict, dynamic, ok, parseJsonBody, runtime } from '../../_responses';
import { requireEntraAccess } from '../../_guards';
import { createTenantKnex, runWithTenant } from '@ee/lib/db';
import { tenantDb } from '@alga-psa/db';

export { dynamic, runtime };

export async function POST(request: Request): Promise<Response> {
  const accessGate = await requireEntraAccess('update');
  if (accessGate instanceof Response) {
    return accessGate;
  }

  const body = await parseJsonBody(request);
  const managedTenantId = typeof body.managedTenantId === 'string' ? body.managedTenantId.trim() : '';

  if (!managedTenantId) {
    return badRequest('managedTenantId is required.');
  }

  const multiSiblingRefused = await runWithTenant(accessGate.tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, accessGate.tenantId);
    const now = knex.fn.now();

    const activeMappings = (await db.table('entra_client_tenant_mappings')
      .where({
        managed_tenant_id: managedTenantId,
        is_active: true,
      })
      .select(['mapping_id', 'client_id', 'mapping_state'])) as Array<{
      mapping_id?: string;
      client_id?: string | null;
      mapping_state?: string | null;
    }>;

    const activeMappedRows = activeMappings.filter(
      (row) => row.client_id && row.mapping_state === 'mapped'
    );
    if (activeMappedRows.length > 1) {
      return true;
    }

    const activeMapping = activeMappings[0];
    if (!activeMapping) {
      return false;
    }

    await db.table('entra_client_tenant_mappings')
      .where({
        managed_tenant_id: managedTenantId,
        is_active: true,
      })
      .update({
        is_active: false,
        updated_at: now,
      });

    await db.table('entra_client_tenant_mappings').insert({
      tenant: accessGate.tenantId,
      managed_tenant_id: managedTenantId,
      client_id: null,
      mapping_state: 'unmapped',
      confidence_score: null,
      is_active: true,
      decided_by: accessGate.userId,
      decided_at: now,
      created_at: now,
      updated_at: now,
    });

    if (activeMapping.client_id) {
      await db.table('clients')
        .where({
          client_id: activeMapping.client_id,
        })
        .update({
          entra_tenant_id: null,
          entra_primary_domain: null,
          updated_at: now,
        });
    }

    return false;
  });

  if (multiSiblingRefused) {
    return conflict(
      'Directory has multiple active client mappings; unmap must target a specific mappingId.',
      'MULTIPLE_ACTIVE_MAPPINGS'
    );
  }

  return ok({
    managedTenantId,
    status: 'unmapped',
  });
}
