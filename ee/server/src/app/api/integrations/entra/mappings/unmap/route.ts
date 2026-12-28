import { badRequest, conflict, dynamic, ok, parseJsonBody, runtime } from '../../_responses';
import { requireEntraAccess } from '../../_guards';
import { entraRouteErrorMessage } from '../../_errors';
import { createTenantKnex, runWithTenant } from '@ee/lib/db';
import { tenantDb, withTransaction } from '@alga-psa/db';
import {
  inspectEntraMappingAffectedLinks,
  unmapEntraMapping,
  type EntraUnmapLinkReconciliation,
} from '@ee/lib/integrations/entra/mapping/mappingLifecycleCommands';
import { isEntraSharedDirectoryWritesEnabled } from '@ee/lib/integrations/entra/mapping/sharedDirectoryCapability';
import {
  isEntraMappingConflictError,
  isEntraMappingReconciliationRequiredError,
  isEntraMappingValidationError,
} from '@ee/lib/integrations/entra/mapping/validation';
import { isEntraContactLinkGuardError } from '@ee/lib/integrations/entra/sync/transitionCommitGuards';

export { dynamic, runtime };

export async function POST(request: Request): Promise<Response> {
  const accessGate = await requireEntraAccess('update');
  if (accessGate instanceof Response) {
    return accessGate;
  }

  const body = await parseJsonBody(request);
  const managedTenantId =
    typeof body.managedTenantId === 'string' ? body.managedTenantId.trim() : '';
  const mappingId =
    typeof body.mappingId === 'string'
      ? body.mappingId.trim()
      : typeof body.mapping_id === 'string'
        ? body.mapping_id.trim()
        : '';
  const inspectOnly = body.inspectOnly === true || body.dryRun === true;

  if (mappingId) {
    try {
      if (inspectOnly) {
        const inspection = await inspectEntraMappingAffectedLinks({
          tenant: accessGate.tenantId,
          mappingId,
          managedTenantId: managedTenantId || null,
        });
        return ok(inspection);
      }

      const rawExpectedRevision =
        body.expectedRevision !== undefined
          ? body.expectedRevision
          : body.expected_revision !== undefined
            ? body.expected_revision
            : body.revision;

      const result = await unmapEntraMapping({
        tenant: accessGate.tenantId,
        userId: accessGate.userId,
        mappingId,
        managedTenantId: managedTenantId || null,
        expectedRevision:
          rawExpectedRevision === undefined
            ? undefined
            : (rawExpectedRevision as number | null),
        linkReconciliation:
          body.linkReconciliation === undefined
            ? undefined
            : (body.linkReconciliation as EntraUnmapLinkReconciliation | null),
        allowSharedDirectoryWrites: isEntraSharedDirectoryWritesEnabled(),
      });

      return ok(result);
    } catch (error: unknown) {
      if (isEntraMappingReconciliationRequiredError(error)) {
        return conflict(error.message, error.code, {
          mappingId: error.mappingId,
          managedTenantId: error.managedTenantId,
          clientId: error.clientId,
          affectedLinkCount: error.affectedLinkCount,
          affectedLinks: error.affectedLinks,
        });
      }
      if (isEntraMappingConflictError(error)) {
        return conflict(error.message, error.code);
      }
      if (isEntraContactLinkGuardError(error) && error.code === 'PENDING_RECONCILIATION') {
        return conflict(error.message, error.code);
      }
      if (isEntraMappingValidationError(error)) {
        if (error.code === 'SHARED_DIRECTORY_WRITES_DISABLED') {
          return conflict(error.message, error.code);
        }
        return badRequest(error.message);
      }
      return badRequest(
        entraRouteErrorMessage(error, 'Failed to unmap Entra tenant mapping.', {
          tenantId: accessGate.tenantId,
          route: '/api/integrations/entra/mappings/unmap',
        })
      );
    }
  }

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
