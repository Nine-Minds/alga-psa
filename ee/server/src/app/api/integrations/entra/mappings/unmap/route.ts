import { badRequest, conflict, dynamic, ok, parseJsonBody, runtime } from '../../_responses';
import { requireEntraAccess } from '../../_guards';
import { createTenantKnex, runWithTenant } from '@ee/lib/db';
import { tenantDb, withTransaction } from '@alga-psa/db';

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
    const { knex: tenantKnex } = await createTenantKnex();
    return withTransaction(tenantKnex, async (knex) => {
      const db = tenantDb(knex, accessGate.tenantId);
      const now = knex.fn.now();

      // Serialize directory mutations under entra_managed_tenants FOR UPDATE so concurrent
      // sibling additions or remaps cannot race between the read and deactivation update.
      const managedTenantQuery = db
        .table('entra_managed_tenants')
        .where({ managed_tenant_id: managedTenantId });
      await (
        typeof managedTenantQuery.forUpdate === 'function'
          ? managedTenantQuery.forUpdate()
          : managedTenantQuery
      ).first(['managed_tenant_id']);

      const activeMappingsQuery = db
        .table('entra_client_tenant_mappings')
        .where({
          managed_tenant_id: managedTenantId,
          is_active: true,
        });
      if (typeof activeMappingsQuery.orderBy === 'function') {
        activeMappingsQuery.orderBy('mapping_id', 'asc');
      }
      const lockedActiveMappingsQuery =
        typeof activeMappingsQuery.forUpdate === 'function'
          ? activeMappingsQuery.forUpdate()
          : activeMappingsQuery;

      const activeMappings = (await lockedActiveMappingsQuery.select([
        'mapping_id',
        'client_id',
        'mapping_state',
      ])) as Array<{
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

      const activeMapping = activeMappedRows[0] ?? activeMappings[0];
      if (!activeMapping) {
        return false;
      }

      const activeMappingIds = activeMappings
        .map((row) => (row.mapping_id ? String(row.mapping_id) : ''))
        .filter(Boolean);

      if (activeMappingIds.length > 0) {
        await db
          .table('entra_client_tenant_mappings')
          .where({
            managed_tenant_id: managedTenantId,
            is_active: true,
          })
          .whereIn('mapping_id', activeMappingIds)
          .update({
            is_active: false,
            updated_at: now,
          });
      }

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
        await db
          .table('clients')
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
