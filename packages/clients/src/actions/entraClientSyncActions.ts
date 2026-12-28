'use server';

import { withAuth } from '@alga-psa/auth';
import { authorizeRecordMutation, RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { hasMspPermission, isClientPortalUser } from '../lib/authHelpers';

/**
 * Start an Entra sync for a single client.
 *
 * This is a thin action that lives in @alga-psa/clients so that
 * ClientDetails.tsx can trigger a sync without importing from
 * @alga-psa/integrations (which would create a circular dependency).
 */
export const startClientEntraSync = withAuth(async (
  user,
  { tenant },
  input: { clientId: string }
) => {
  const canUpdate = await hasMspPermission(user, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  const clientId = String(input.clientId || '').trim();
  if (!clientId) {
    return { success: false, error: 'clientId is required for single-client sync.' } as const;
  }

  const { knex } = await createTenantKnex();
  const mapping = await withTransaction(knex, async (trx) => {
    try {
      await authorizeRecordMutation(trx, {
        tenant, user, resourceType: 'client', action: 'update', recordId: clientId,
      });
    } catch (error) {
      if (error instanceof RecordMutationNotFoundError) return undefined;
      throw error;
    }
    const db = tenantDb(trx, tenant);
    const query = db.table('entra_client_tenant_mappings as m');
    db.tenantJoin(query, 'entra_managed_tenants as t', 'm.managed_tenant_id', 't.managed_tenant_id');

    return query
      .where({
        'm.client_id': clientId,
        'm.is_active': true,
        'm.mapping_state': 'mapped',
      })
      .first(['m.managed_tenant_id']);
  });

  if (!mapping?.managed_tenant_id) {
    return { success: false, error: 'No active Entra mapping exists for this client.' } as const;
  }

  const isEnterpriseEdition =
    (process.env.EDITION ?? '').toLowerCase() === 'ee' ||
    (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise';

  if (!isEnterpriseEdition) {
    return { success: false, error: 'Microsoft Entra integration is only available in Enterprise Edition.' } as const;
  }

  const workflowClient = await import('@enterprise/lib/integrations/entra/entraWorkflowClient');
  const workflowStart = await workflowClient.startEntraTenantSyncWorkflow({
    tenantId: tenant,
    managedTenantId: String(mapping.managed_tenant_id),
    clientId,
    inputVersion: 2,
    actor: { userId: (user as { user_id?: string } | undefined)?.user_id },
  });

  return {
    success: true,
    data: {
      accepted: workflowStart.available,
      scope: 'single-client' as const,
      runId: workflowStart.runId || null,
      workflowId: workflowStart.workflowId || null,
      error: workflowStart.error || null,
    },
  } as const;
});


/**
 * Whether this user may manage the Entra integration.
 *
 * A local mirror of canManageEntraIntegration rather than an import of it, for
 * the same reason startClientEntraSync exists here: @alga-psa/clients importing
 * @alga-psa/integrations closes a package cycle. The predicate is one
 * permission check, so a copy costs less than the edge.
 */
export const canManageEntraSync = withAuth(async (user, _ctx) => {
  if (isClientPortalUser(user)) {
    return false;
  }

  return hasMspPermission(user, 'system_settings', 'update');
});

/**
 * The tenant's Entra field-sync rules, for surfaces that only need to know
 * which contact fields the sync may overwrite. Read directly rather than
 * through the integration's status action, which pulls in the whole connection
 * record and the package edge with it.
 */
export const getEntraFieldSyncRules = withAuth(async (user, { tenant }) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canRead = await hasMspPermission(user, 'system_settings', 'read');
  if (!canRead) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const { knex } = await createTenantKnex();
  const row = await tenantDb(knex, tenant)
    .table('entra_sync_settings')
    .first(['field_sync_config']);

  const raw = row?.field_sync_config;
  const fieldSyncConfig =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;

  return { success: true, data: { fieldSyncConfig } } as const;
});
